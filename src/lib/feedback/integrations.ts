/**
 * Wiring between Activity Center (#35) and application seams:
 * - Global window error / unhandledrejection handlers
 * - Command system (#31) `commandRegistry.onAudit` + Activity commands (`Mod+Shift+A`, View menu)
 * - Layout system (#37) `onLayoutWarning`
 * - Settings (#30) & Session (#5) storage warnings / quota / backup export
 * - Job system (#3) `subscribeJobEvents` & `subscribeWorkerPoolStatus`
 * - Cross-window sync (`storage` event + BroadcastChannel)
 */

import { asCommandId, commandRegistry, type CommandDefinition } from "@/lib/commands";
import { fsRegistry } from "@/lib/fs";
import {
  subscribeJobEvents,
  subscribeWorkerPoolStatus,
  type JobKind,
  type JobLifecycleEvent,
} from "@/lib/jobs";
import { LAYOUT_BACKUP_KEY } from "@/lib/layout";
import { BACKUP_KEY as APP_BACKUP_KEY, getRawStorage } from "@/lib/sessions/persistence";
import { SETTINGS_BACKUP_KEY, type SettingsCategoryId } from "@/lib/settings";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { ensureAppCommandsWired, executeAppCommand } from "@/stores/commandStore";
import { onLayoutWarning, useLayoutStore } from "@/stores/layoutStore";
import { useSettingsStore } from "@/stores/settingsStore";
import {
  ACTIVITY_BACKUP_KEY,
  activityStore,
} from "./activityStore";
import { appErrorToEventInput, toAppError } from "./errors";
import {
  appLogger,
  buildActivityExportJson,
  formatDiagnosticsMarkdown,
} from "./logger";
import { setGlobalRecoveryHandlers } from "./recovery";
import type { EventAction, EventCategory, LogLevel } from "./types";

const JOB_LABELS: Readonly<Record<JobKind, string>> = {
  "text-diff": "Text comparison",
  merge3: "Three-way merge",
  "folder-scan": "Folder scan",
  "folder-filter": "Folder filter",
  search: "Search",
  "hex-diff": "Hex comparison",
  "picture-diff": "Picture comparison",
  "extract-text": "Document extraction",
  "table-diff": "Table comparison",
  report: "Report generation",
};

function categoryForJobKind(kind: JobKind): EventCategory {
  if (kind === "folder-scan" || kind === "folder-filter") return "scan";
  if (kind === "merge3") return "merge";
  return "comparison";
}

function downloadTextFile(filename: string, content: string, mime = "application/json"): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type SaveFilePickerWindow = Window & {
  showSaveFilePicker?: (opts?: {
    suggestedName?: string;
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
  }) => Promise<{
    createWritable: () => Promise<{
      write: (data: string | Blob) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
};

async function saveTextWithProviderOrDownload(
  suggestedName: string,
  content: string
): Promise<boolean> {
  const pickerWin = typeof window !== "undefined" ? (window as SaveFilePickerWindow) : undefined;
  if (pickerWin && typeof pickerWin.showSaveFilePicker === "function") {
    try {
      const handle = await pickerWin.showSaveFilePicker({
        suggestedName,
        types: [
          {
            description: "JSON file",
            accept: { "application/json": [".json"] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      return true;
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      if (name === "AbortError") {
        // Cancelled by user — never an error.
        return false;
      }
      // Fall back to download if picker fails.
    }
  }
  downloadTextFile(suggestedName, content);
  return true;
}

export function exportBrokenStateBackup(backupKey: string, filename: string): void {
  try {
    const raw = getRawStorage().getItem(backupKey);
    const content =
      typeof raw === "string" && raw.length > 0
        ? raw
        : JSON.stringify({ note: "No backup payload found for key", key: backupKey }, null, 2);
    void saveTextWithProviderOrDownload(filename, content);
  } catch {
    // Ignore storage read errors during export
  }
}

function collectDiagnosticsContext(includeFullPathsOverride?: boolean) {
  const app = useAppStore.getState();
  const activeSession = activeSessionOf(app.navigation);
  const settings = useSettingsStore.getState();
  const redactSetting = settings.get<boolean>("privacy.redactDiagnostics");
  const includeFullPaths =
    includeFullPathsOverride !== undefined ? includeFullPathsOverride : !redactSetting;

  const activePaths: string[] = [];
  if (activeSession?.inputs) {
    for (const slot of ["left", "right", "base"] as const) {
      const p = activeSession.inputs[slot]?.path;
      if (p) activePaths.push(p);
    }
  }

  const providerKinds = fsRegistry
    .list()
    .map((p) => p.id)
    .filter((v, i, arr) => arr.indexOf(v) === i);

  return {
    activeView: activeSession?.view ?? "home",
    providerKinds,
    events: activityStore.events,
    logs: appLogger.getEntries(),
    includeFullPaths,
    activePaths,
  };
}

/** Build diagnostics markdown for the current app state (redacted by default). */
export function buildCurrentDiagnosticsMarkdown(opts?: { includeFullPaths?: boolean }): string {
  return formatDiagnosticsMarkdown(collectDiagnosticsContext(opts?.includeFullPaths));
}

/** Copy redacted diagnostics block to clipboard (never makes network calls). */
export async function copyAppDiagnostics(opts?: {
  includeFullPaths?: boolean;
}): Promise<boolean> {
  const markdown = buildCurrentDiagnosticsMarkdown(opts);
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(markdown);
      appLogger.info("diagnostics.copy", {
        message: opts?.includeFullPaths ? "Copied with full paths opt-in" : "Copied redacted",
      });
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  if (typeof document !== "undefined") {
    try {
      const ta = document.createElement("textarea");
      ta.value = markdown;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

/** Export validated, redacted activity history as a JSON file through the save provider. */
export async function exportActivityToFile(opts?: {
  includeFullPaths?: boolean;
}): Promise<boolean> {
  const settings = useSettingsStore.getState();
  const redactSetting = settings.get<boolean>("privacy.redactDiagnostics");
  const includeFullPaths =
    opts?.includeFullPaths !== undefined ? opts.includeFullPaths : !redactSetting;

  const json = buildActivityExportJson(activityStore.events, { includeFullPaths });
  const ok = await saveTextWithProviderOrDownload("twincraft-activity.json", json);
  if (ok) {
    appLogger.info("activity.export", {
      message: `Exported ${activityStore.events.length} events`,
    });
  }
  return ok;
}

function registerActivityCommands(): Array<() => void> {
  ensureAppCommandsWired();
  const defs: CommandDefinition[] = [
    {
      id: asCommandId("activity.toggle"),
      titleKey: "commands.activity.toggle.title",
      descriptionKey: "commands.activity.toggle.description",
      category: "view",
      icon: "Bell",
      keywords: ["activity", "notifications", "errors", "jobs", "log", "history"],
      defaultKeybindings: { default: ["Mod+Shift+A"] },
      allowInTextInput: true,
      allowRepeat: false,
      mutates: "none",
      menu: { menuId: "view", order: 15 },
      checked: () => activityStore.panelOpen,
      run: () => {
        activityStore.togglePanel();
      },
    },
    {
      id: asCommandId("activity.clear"),
      titleKey: "commands.activity.clear.title",
      descriptionKey: "commands.activity.clear.description",
      category: "view",
      icon: "X",
      keywords: ["activity", "clear", "notifications", "dismiss"],
      mutates: "none",
      run: () => {
        activityStore.clear();
      },
    },
    {
      id: asCommandId("activity.copyDiagnostics"),
      titleKey: "commands.activity.copyDiagnostics.title",
      descriptionKey: "commands.activity.copyDiagnostics.description",
      category: "help",
      icon: "Copy",
      keywords: ["diagnostics", "bug report", "logs", "support", "copy"],
      mutates: "none",
      menu: { menuId: "help", order: 25 },
      run: async () => {
        const ok = await copyAppDiagnostics({ includeFullPaths: false });
        if (ok) {
          activityStore.push({
            severity: "success",
            category: "system",
            titleKey: "feedback.panel.diagnosticsCopied",
            dedupeKey: "diagnostics:copied",
            toast: true,
          });
        }
      },
    },
    {
      id: asCommandId("activity.export"),
      titleKey: "commands.activity.export.title",
      descriptionKey: "commands.activity.export.description",
      category: "help",
      icon: "Save",
      keywords: ["export", "activity", "json", "diagnostics"],
      mutates: "none",
      menu: { menuId: "help", order: 30 },
      run: async () => {
        await exportActivityToFile({ includeFullPaths: false });
      },
    },
  ];

  const disposers: Array<() => void> = [];
  for (const def of defs) {
    if (!commandRegistry.has(def.id)) {
      disposers.push(commandRegistry.register(def));
    }
  }
  return disposers;
}

let integrationsAttached = false;
let activeCleanup: (() => void) | null = null;

/**
 * Attach all Activity Center integrations once at app startup (`src/main.tsx`).
 * Idempotent; returns a disposer for tests/HMR.
 */
export function attachFeedbackIntegrations(): () => void {
  if (integrationsAttached && activeCleanup) {
    return activeCleanup;
  }
  integrationsAttached = true;

  const disposers: Array<() => void> = [];

  // 1. Wire global recovery handlers
  setGlobalRecoveryHandlers({
    openSettings: (section) => {
      const activeSess = activeSessionOf(useAppStore.getState().navigation);
      useSettingsStore.getState().openSettings({
        section: (section as SettingsCategoryId | undefined) ?? "privacy-storage",
        view: activeSess?.view ?? null,
      });
    },
    resetActiveLayout: () => {
      const activeSess = activeSessionOf(useAppStore.getState().navigation);
      const view = activeSess?.view ?? "home";
      useLayoutStore.getState().resetLayout(view, activeSess?.id);
    },
    executeCommand: (cmdId, args) => executeAppCommand(cmdId, args),
    copyDiagnostics: (includeFullPaths) => copyAppDiagnostics({ includeFullPaths }),
    focusSession: (sessionId) => {
      const app = useAppStore.getState();
      const matchingTab = app.tabs.find(
        (t) => t.sessionId === sessionId || t.navigation?.stack.some((s) => s.id === sessionId)
      );
      if (matchingTab) {
        app.activateTab(matchingTab.id);
      }
    },
  });

  // 2. Register activity commands (`Mod+Shift+A` in View menu, diagnostics in Help menu)
  disposers.push(...registerActivityCommands());

  // 3. Sync log verbosity from settings
  const applyVerbosity = (val: unknown) => {
    if (val === "debug" || val === "info" || val === "warn" || val === "error") {
      appLogger.setMinLevel(val as LogLevel);
    }
  };
  applyVerbosity(useSettingsStore.getState().get("advanced.logVerbosity"));
  disposers.push(useSettingsStore.getState().subscribeSetting("advanced.logVerbosity", applyVerbosity));

  // 4. Cross-window sync & persistence flush lifecycle
  disposers.push(activityStore.attachCrossWindowSync());

  // If activity store booted in safe mode, attach export backup action
  if (activityStore.corruptedOnBoot) {
    const first = activityStore.events.find((e) => e.code === "ERR_ACTIVITY_CORRUPT");
    if (first) {
      activityStore.update(first.id, {
        actions: [
          {
            id: "export-broken-activity",
            labelKey: "feedback.action.exportBrokenState",
            kind: "primary",
            handler: () => exportBrokenStateBackup(ACTIVITY_BACKUP_KEY, "twincraft-activity-backup.json"),
          },
          {
            id: "recovery:open-settings",
            labelKey: "feedback.action.openSettings",
            kind: "secondary",
            recoveryKind: "open-settings",
          },
        ],
      });
    }
  }

  // 5. Global unhandled errors & promise rejections
  if (typeof window !== "undefined") {
    const onWindowError = (ev: ErrorEvent) => {
      const raw = ev.error ?? new Error(ev.message || "Unhandled script error");
      const appErr = toAppError(raw, { operation: "window.error" });
      appLogger.error("window.error", {
        code: appErr.code,
        message: appErr.detail ?? appErr.message,
      });
      activityStore.push({
        ...appErrorToEventInput(appErr, {
          category: "system",
          severity: "error",
          titleKey: "feedback.unhandled.error",
          dedupeKey: `window-error:${appErr.code}:${appErr.detail ?? ""}`,
          toast: true,
          extraActions: [
            {
              id: "copy-diagnostics",
              labelKey: "feedback.action.copyDiagnostics",
              kind: "secondary",
              recoveryKind: "contact-support",
            },
          ],
        }),
      });
    };

    const onUnhandledRejection = (ev: PromiseRejectionEvent) => {
      const appErr = toAppError(ev.reason, { operation: "unhandledrejection" });
      if (appErr.kind === "cancelled") {
        // Never surface cancellations as errors.
        appLogger.info("unhandledrejection.cancelled", { code: appErr.code });
        return;
      }
      appLogger.error("unhandledrejection", {
        code: appErr.code,
        message: appErr.detail ?? appErr.message,
      });
      activityStore.push({
        ...appErrorToEventInput(appErr, {
          category: "system",
          severity: "error",
          titleKey: "feedback.unhandled.rejection",
          dedupeKey: `unhandled-rejection:${appErr.code}:${appErr.detail ?? ""}`,
          toast: true,
          extraActions: [
            {
              id: "copy-diagnostics",
              labelKey: "feedback.action.copyDiagnostics",
              kind: "secondary",
              recoveryKind: "contact-support",
            },
          ],
        }),
      });
    };

    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    disposers.push(() => {
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    });
  }

  // 6. Command audit seam (#31)
  disposers.push(
    commandRegistry.onAudit((audit) => {
      if (audit.result.ok) {
        appLogger.debug(`command:${audit.commandId}`, {
          durationMs: audit.durationMs,
        });
        return;
      }

      if (audit.result.reason === "cancelled") {
        appLogger.info("command.cancelled", {
          code: "ERR_CANCELLED",
          durationMs: audit.durationMs,
          message: audit.commandId,
        });
        return;
      }

      if (audit.result.reason === "disabled") {
        appLogger.warn("command.disabled", {
          code: "ERR_COMMAND_DISABLED",
          durationMs: audit.durationMs,
          message: `${audit.commandId}: ${audit.result.message ?? "unavailable"}`,
        });
        activityStore.push({
          severity: "warning",
          category: "system",
          titleKey: "feedback.command.disabled",
          messageKey: "feedback.raw",
          values: {
            commandId: audit.commandId,
            text: audit.result.message ?? "Command is disabled in this context.",
          },
          code: "ERR_COMMAND_DISABLED",
          dedupeKey: `cmd-disabled:${audit.commandId}`,
          toast: false,
        });
        return;
      }

      // Failed or unknown command
      const appErr = toAppError(audit.result.message ?? "Command failed", {
        operation: `command:${audit.commandId}`,
      });
      appLogger.error("command.failed", {
        code: appErr.code,
        durationMs: audit.durationMs,
        message: `${audit.commandId}: ${appErr.detail ?? appErr.message}`,
      });
      const actions: EventAction[] = [
        {
          id: `retry-cmd:${audit.commandId}`,
          labelKey: "feedback.action.retry",
          kind: "primary",
          commandId: audit.commandId,
          dismissOnSuccess: true,
        },
        {
          id: "copy-diagnostics",
          labelKey: "feedback.action.copyDiagnostics",
          kind: "secondary",
          recoveryKind: "contact-support",
        },
      ];
      activityStore.push({
        severity: "error",
        category: "system",
        titleKey: "feedback.command.failed",
        messageKey: appErr.messageKey,
        values: { ...appErr.values, commandId: audit.commandId },
        detail: appErr.detail,
        code: `ERR_CMD_${appErr.code}`,
        dedupeKey: `cmd-failed:${audit.commandId}`,
        sticky: true,
        toast: true,
        actions,
      });
    })
  );

  // 7. Layout warnings seam (#37)
  const reportLayoutWarning = (w: { code: string; message: string }) => {
    appLogger.warn("layout.warning", { code: `LAYOUT_${w.code}`, message: w.message });
    activityStore.push({
      severity: "warning",
      category: "settings",
      titleKey: "feedback.layout.warning",
      messageKey: "feedback.raw",
      values: { text: w.message },
      detail: `${w.code}: ${w.message}`,
      code: `LAYOUT_${w.code.toUpperCase()}`,
      dedupeKey: `layout:${w.code}`,
      toast: true,
      actions: [
        {
          id: "layout-reset",
          labelKey: "feedback.action.resetView",
          kind: "primary",
          recoveryKind: "reset-view",
          dismissOnSuccess: true,
        },
        {
          id: "layout-export-backup",
          labelKey: "feedback.action.exportBrokenState",
          kind: "secondary",
          handler: () => exportBrokenStateBackup(LAYOUT_BACKUP_KEY, "twincraft-layout-backup.json"),
        },
      ],
    });
  };
  for (const w of useLayoutStore.getState().warnings) {
    reportLayoutWarning(w);
  }
  disposers.push(onLayoutWarning(reportLayoutWarning));

  // 8. Settings & Session storage health seams (#30, #5)
  const seenSettingsNotices = new Set<string>();
  const syncSettingsHealth = () => {
    const s = useSettingsStore.getState();
    if (s.quotaError && !seenSettingsNotices.has(`quota:${s.quotaError}`)) {
      seenSettingsNotices.add(`quota:${s.quotaError}`);
      activityStore.push({
        severity: "error",
        category: "settings",
        titleKey: "feedback.settings.quota",
        messageKey: "feedback.raw",
        values: { text: s.quotaError },
        code: "ERR_SETTINGS_QUOTA",
        dedupeKey: "settings:quota",
        sticky: true,
        toast: true,
        actions: [
          {
            id: "settings-open",
            labelKey: "feedback.action.openSettings",
            kind: "primary",
            recoveryKind: "open-settings",
          },
        ],
      });
    }
    for (const w of s.warnings) {
      const key = `warn:${w.code}:${w.settingId ?? ""}`;
      if (seenSettingsNotices.has(key)) continue;
      seenSettingsNotices.add(key);
      const actions: EventAction[] = [
        {
          id: "settings-open",
          labelKey: "feedback.action.openSettings",
          kind: "primary",
          recoveryKind: "open-settings",
        },
      ];
      if (s.hasBackup) {
        actions.unshift({
          id: "settings-restore-backup",
          labelKey: "feedback.action.restoreBackup",
          kind: "primary",
          handler: () => {
            useSettingsStore.getState().restoreBackup();
          },
          dismissOnSuccess: true,
        });
        actions.push({
          id: "settings-export-backup",
          labelKey: "feedback.action.exportBrokenState",
          kind: "secondary",
          handler: () =>
            exportBrokenStateBackup(SETTINGS_BACKUP_KEY, "twincraft-settings-backup.json"),
        });
      }
      activityStore.push({
        severity: "warning",
        category: "settings",
        titleKey: "feedback.settings.warning",
        messageKey: "feedback.raw",
        values: { text: w.detail ?? w.messageKey },
        code: `SETTINGS_${w.code.toUpperCase()}`,
        dedupeKey: `settings:${key}`,
        toast: true,
        actions,
      });
    }
  };
  syncSettingsHealth();
  disposers.push(useSettingsStore.subscribe(syncSettingsHealth));

  let lastQuotaMsg: string | null = null;
  let lastMigrationMsg: string | null = null;
  const syncAppStorageHealth = () => {
    const health = useAppStore.getState().storageHealth;
    if (health.quotaError && health.quotaError !== lastQuotaMsg) {
      lastQuotaMsg = health.quotaError;
      activityStore.push({
        severity: "error",
        category: "session",
        titleKey: "feedback.session.quota",
        messageKey: "feedback.raw",
        values: { text: health.quotaError },
        code: "ERR_QUOTA_EXCEEDED",
        dedupeKey: "session:quota",
        sticky: true,
        toast: true,
        actions: [
          {
            id: "session-quota-settings",
            labelKey: "feedback.action.openSettings",
            kind: "primary",
            recoveryKind: "open-settings",
          },
        ],
      });
    }
    if (health.migrationNotice && health.migrationNotice !== lastMigrationMsg) {
      lastMigrationMsg = health.migrationNotice;
      activityStore.push({
        severity: "warning",
        category: "session",
        titleKey: "feedback.session.corrupt",
        messageKey: "feedback.raw",
        values: { text: health.migrationNotice },
        code: "WARN_SESSION_RECOVERY",
        dedupeKey: "session:recovery",
        toast: true,
        actions: [
          {
            id: "session-export-backup",
            labelKey: "feedback.action.exportBrokenState",
            kind: "secondary",
            handler: () => exportBrokenStateBackup(APP_BACKUP_KEY, "twincraft-session-backup.json"),
          },
          {
            id: "session-open-settings",
            labelKey: "feedback.action.openSettings",
            kind: "secondary",
            recoveryKind: "open-settings",
          },
        ],
      });
    }
  };
  syncAppStorageHealth();
  disposers.push(useAppStore.subscribe(syncAppStorageHealth));

  // 9. Job lifecycle & worker pool seams (#3)
  const jobEventIds = new Map<string, { eventId: string; startedAt: number; cancel?: () => void }>();

  const onJobEvent = (ev: JobLifecycleEvent) => {
    const kindLabel = JOB_LABELS[ev.kind] ?? ev.kind;
    const category = categoryForJobKind(ev.kind);
    const activeSessId = activeSessionOf(useAppStore.getState().navigation)?.id;

    if (ev.type === "started") {
      const startedAt = Date.now();
      const eventId = activityStore.push({
        severity: "info",
        category,
        titleKey: "feedback.job.running",
        values: { kind: kindLabel },
        sessionId: activeSessId,
        progress: {
          value: null,
          phase: "starting",
          startedAt,
          jobId: ev.jobId,
          cancellable: Boolean(ev.cancel),
        },
        toast: false,
        actions: ev.cancel
          ? [
              {
                id: `cancel-job:${ev.jobId}`,
                labelKey: "feedback.action.cancel",
                kind: "secondary",
                handler: ev.cancel,
              },
            ]
          : undefined,
      });
      jobEventIds.set(ev.jobId, { eventId, startedAt, cancel: ev.cancel });
      return;
    }

    const tracked = jobEventIds.get(ev.jobId);

    if (ev.type === "progress" && tracked && ev.progress) {
      const fraction =
        ev.progress.total > 0
          ? Math.max(0, Math.min(1, ev.progress.done / ev.progress.total))
          : null;
      activityStore.update(tracked.eventId, {
        progress: {
          value: fraction,
          phase: ev.progress.phase,
          startedAt: tracked.startedAt,
          jobId: ev.jobId,
          cancellable: Boolean(tracked.cancel),
        },
      });
      return;
    }

    if (ev.type === "completed") {
      jobEventIds.delete(ev.jobId);
      appLogger.debug(`job:${ev.kind}`, {
        durationMs: ev.elapsedMs,
        sessionId: activeSessId,
      });
      if (tracked) {
        // Keep history tidy: only move non-trivial jobs (> 200ms) into history; dismiss quick ephemeral ones.
        if ((ev.elapsedMs ?? 0) >= 200) {
          activityStore.update(tracked.eventId, {
            severity: "success",
            titleKey: "feedback.job.completed",
            values: { kind: kindLabel },
            progress: undefined,
            actions: undefined,
            read: true,
            toast: false,
          });
        } else {
          activityStore.dismiss(tracked.eventId);
        }
      }
      return;
    }

    if (ev.type === "cancelled") {
      jobEventIds.delete(ev.jobId);
      const isSuperseded = ev.error?.message?.toLowerCase().includes("superseded");
      appLogger.info(`job:${ev.kind}`, {
        code: "ERR_CANCELLED",
        durationMs: ev.elapsedMs,
        sessionId: activeSessId,
      });
      if (tracked) {
        if (isSuperseded) {
          // Automatic debounce/supersede: remove ephemeral progress cleanly.
          activityStore.dismiss(tracked.eventId);
        } else {
          // User cancellation is ALWAYS info, NEVER an error.
          activityStore.update(tracked.eventId, {
            severity: "info",
            titleKey: "feedback.job.cancelled",
            messageKey: "feedback.error.cancelled.message",
            code: "ERR_CANCELLED",
            values: { kind: kindLabel },
            progress: undefined,
            actions: undefined,
            sticky: false,
            read: true,
            toast: false,
          });
        }
      }
      return;
    }

    if (ev.type === "failed") {
      jobEventIds.delete(ev.jobId);
      const appErr = toAppError(ev.error ?? new Error("Job failed"), {
        operation: `job:${ev.kind}`,
        sessionId: activeSessId,
      });
      appLogger.error(`job:${ev.kind}`, {
        code: appErr.code,
        durationMs: ev.elapsedMs,
        sessionId: activeSessId,
        message: appErr.detail ?? appErr.message,
      });
      if (tracked) {
        activityStore.dismiss(tracked.eventId);
      }
      activityStore.push(
        appErrorToEventInput(appErr, {
          category,
          sessionId: activeSessId,
          dedupeKey: `job-failed:${ev.kind}:${appErr.code}:${activeSessId ?? "global"}`,
          toast: true,
        })
      );
    }
  };
  disposers.push(subscribeJobEvents(onJobEvent));

  let lastFallbackReason: string | null = null;
  disposers.push(
    subscribeWorkerPoolStatus((status) => {
      if (status.fallbackReason && status.fallbackReason !== lastFallbackReason) {
        lastFallbackReason = status.fallbackReason;
        appLogger.warn("worker.fallback", {
          code: "WARN_WORKER_FALLBACK",
          message: status.fallbackReason,
        });
        activityStore.push({
          severity: "warning",
          category: "system",
          titleKey: "feedback.job.workerFallback",
          messageKey: "feedback.raw",
          values: { text: status.fallbackReason },
          code: "WARN_WORKER_FALLBACK",
          dedupeKey: "worker:fallback",
          toast: true,
        });
      }
    })
  );

  activeCleanup = () => {
    for (const d of disposers) {
      try {
        d();
      } catch {
        // Ignore teardown errors
      }
    }
    integrationsAttached = false;
    activeCleanup = null;
  };

  return activeCleanup;
}
