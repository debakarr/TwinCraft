import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Download,
  Eye,
  FileDiff,
  Folder,
  FolderPlus,
  Link2,
  Minus,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  XCircle,
} from "lucide-react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { useCommandHandlers } from "@/components/commands";
import { useSessionFeedback } from "@/components/feedback";
import { FolderCriteriaModal } from "@/components/folder/FolderCriteriaModal";
import { FolderLogPanel } from "@/components/folder/FolderLogPanel";
import { FolderUndoHistoryPanel } from "@/components/folder/FolderUndoHistoryPanel";
import { RestoreBanner } from "@/components/RestoreBanner";
import { StatusIcon } from "@/components/StatusIcon";
import { SyncConfirmDialog, SyncPreviewDiffModal } from "@/components/sync";
import { computeScrollMetrics, VirtualHeightModel, virtualToDomScrollTop, domToVirtualScrollTop } from "@/components/virtual";
import { canWrite, pickFolder, reloadFromDisk } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { fsRegistry, isArchivePath, isFsError, type FsPath } from "@/lib/fs";
import {
  DEFAULT_FOLDER_CRITERIA,
  FolderLogBuffer,
  UndoJournal,
  buildScanLogEntries,
  defaultFolderCriteriaCache,
  getStatusDefinition,
  mergeFolderCriteria,
  sanitizeFolderCriteria,
  undoJournalBatch,
  type FolderCriteria,
  type LogEntry,
} from "@/lib/folder";
import { defaultFolderOptions } from "@/lib/folderOps";
import { useT } from "@/lib/i18n";
import { startFolderScanJob, useJobRunner } from "@/lib/jobs";
import type { PanelSlotConfig } from "@/lib/layout";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { isSnapshotPath } from "@/lib/snapshot";
import {
  ALL_SYNC_PRESETS,
  SyncStalePlanError,
  applyOverrideForStatus,
  buildSyncPlan,
  buildSyncReportData,
  emptyActionCounts,
  executeSyncPlan,
  getValidSyncActions,
  isCopyAction,
  isDeleteAction,
  renderSyncReport,
  type SyncAction,
  type SyncExecutionProgress,
  type SyncExecutionResult,
  type SyncItem,
  type SyncPlan,
  type SyncPreset,
  type SyncReportFormat,
} from "@/lib/sync";
import { makeSessionInput, type ViewProps } from "@/lib/views";
import { useLayoutStore } from "@/stores/layoutStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { FolderCompareOptions, FolderCompareResult } from "@/types";

const ROW_HEIGHT = 30;
const OVERSCAN = 12;

type SyncRowFilter = "all" | "changes" | "conflicts";
type SyncDisplayMode = "actions" | "status";

const VALID_PRESETS = new Set<SyncPreset>([
  "update-left",
  "update-right",
  "update-both",
  "mirror-left",
  "mirror-right",
]);

const VALID_ACTIONS = new Set<SyncAction>([
  "leave",
  "copy-lr",
  "copy-rl",
  "delete-left",
  "delete-right",
  "mkdir-left",
  "mkdir-right",
]);

function sanitizeOverridesOption(raw: unknown): Map<string, SyncAction> {
  const out = new Map<string, SyncAction>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && VALID_ACTIONS.has(v as SyncAction)) {
      out.set(k, v as SyncAction);
    }
  }
  return out;
}

function serializeOverrides(map: ReadonlyMap<string, SyncAction>): Record<string, SyncAction> {
  const obj: Record<string, SyncAction> = {};
  for (const [k, v] of map) obj[k] = v;
  return obj;
}

const ACTION_LABEL_KEYS = {
  leave: "sync.action.leave",
  "copy-lr": "sync.action.copyLr",
  "copy-rl": "sync.action.copyRl",
  "delete-left": "sync.action.deleteLeft",
  "delete-right": "sync.action.deleteRight",
  "mkdir-left": "sync.action.mkdirLeft",
  "mkdir-right": "sync.action.mkdirRight",
} as const satisfies Record<SyncAction, Parameters<ReturnType<typeof useT>>[0]>;

function actionLabel(action: SyncAction, tr: ReturnType<typeof useT>): string {
  return tr(ACTION_LABEL_KEYS[action]);
}

function ActionIcon({ item }: { item: SyncItem }) {
  if (item.conflict) {
    return <AlertTriangle size={14} className="shrink-0 text-amber-500" aria-label="Conflict" />;
  }
  switch (item.action) {
    case "copy-lr":
      return <ArrowRight size={14} className="shrink-0 text-bc-blue" aria-label="Copy left to right" />;
    case "copy-rl":
      return <ArrowLeft size={14} className="shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="Copy right to left" />;
    case "delete-left":
      return <Trash2 size={14} className="shrink-0 text-red-500" aria-label="Delete left" />;
    case "delete-right":
      return <Trash2 size={14} className="shrink-0 text-red-500" aria-label="Delete right" />;
    case "mkdir-left":
    case "mkdir-right":
      return <FolderPlus size={14} className="shrink-0 text-bc-blue" aria-label="Create folder" />;
    case "leave":
      return <Minus size={14} className="shrink-0 text-bc-text-muted/60" aria-label="Leave" />;
  }
}

function triggerReportDownload(filename: string, content: string, mime: string): void {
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

export function SyncView({ session, onUpdateSession }: ViewProps) {
  const tr = useT();
  const initialLeft = session.inputs.left?.path;
  const initialRight = session.inputs.right?.path;
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [unrestorable, setUnrestorable] = useState(() => deadDisplayNames([initialLeft, initialRight]));

  const rawOpts = (session.options ?? {}) as Record<string, unknown>;
  const [preset, setPreset] = useState<SyncPreset>(() =>
    typeof rawOpts.syncPreset === "string" && VALID_PRESETS.has(rawOpts.syncPreset as SyncPreset)
      ? (rawOpts.syncPreset as SyncPreset)
      : "update-right"
  );
  const [overrides, setOverrides] = useState<Map<string, SyncAction>>(() =>
    sanitizeOverridesOption(rawOpts.syncOverrides)
  );
  const defaultEmptyDirsSetting = useSettingsStore((s) =>
    s.get<boolean>("fileOps.syncEmptyDirs", "sync")
  );
  const defaultDeleteMode = useSettingsStore((s) => s.get<string>("fileOps.deleteMode"));
  const defaultPreserveTimestamps = useSettingsStore((s) =>
    s.get<boolean>("fileOps.preserveTimestamps", "sync")
  );
  const defaultPreservePermissions = useSettingsStore((s) =>
    s.get<boolean>("fileOps.preservePermissions", "sync")
  );

  const [syncEmptyDirs, setSyncEmptyDirs] = useState<boolean>(() =>
    typeof rawOpts.syncEmptyDirs === "boolean" ? rawOpts.syncEmptyDirs : defaultEmptyDirsSetting
  );
  const [verifyAfterSync, setVerifyAfterSync] = useState<boolean>(() =>
    typeof rawOpts.verifyAfterSync === "boolean" ? rawOpts.verifyAfterSync : true
  );
  const [stopOnError, setStopOnError] = useState<boolean>(() => Boolean(rawOpts.stopOnError));
  const [showMode, setShowMode] = useState<SyncDisplayMode>(() =>
    rawOpts.syncShowMode === "status" ? "status" : "actions"
  );
  const [rowFilter, setRowFilter] = useState<SyncRowFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [showCriteriaModal, setShowCriteriaModal] = useState(false);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  const [previewDiffItem, setPreviewDiffItem] = useState<SyncItem | null>(null);
  const [runningProgress, setRunningProgress] = useState<SyncExecutionProgress | null>(null);
  const [busySync, setBusySync] = useState(false);
  const [lastExecResult, setLastExecResult] = useState<SyncExecutionResult | null>(null);
  const [activeBottomTab, setActiveBottomTab] = useState<"report" | "log" | "history">("report");

  const sessionCriteria = useMemo(
    () => (rawOpts.criteria ? sanitizeFolderCriteria(rawOpts.criteria) : null),
    [rawOpts.criteria]
  );
  const effectiveCriteria: FolderCriteria = useMemo(
    () => sessionCriteria ?? DEFAULT_FOLDER_CRITERIA,
    [sessionCriteria]
  );

  const sessionKey = useId();
  const job = useJobRunner();
  const [result, setResult] = useState<FolderCompareResult | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);
  const undoJournalRef = useRef<UndoJournal>(new UndoJournal());
  const [journalVersion, setJournalVersion] = useState(0);
  const logBufferRef = useRef<FolderLogBuffer>(new FolderLogBuffer());
  const [logVersion, setLogVersion] = useState(0);

  const pushLog = useCallback(
    (entries: Omit<LogEntry, "id" | "at"> | Array<Omit<LogEntry, "id" | "at">>) => {
      const list = Array.isArray(entries) ? entries : [entries];
      for (const e of list) logBufferRef.current.push(e);
      setLogVersion((v) => v + 1);
    },
    []
  );

  const recoveryRef = useRef<{
    retry?: () => void | Promise<void>;
    reload?: () => void | Promise<void>;
    repick?: () => void | Promise<void>;
  }>({});

  const { error, setError, setStatusMsg, reportSyncOutcome } = useSessionFeedback({
    sessionId: session.id,
    category: "sync",
    operation: "folder.sync",
    onRetry: () => recoveryRef.current.retry?.(),
    onReload: () => recoveryRef.current.reload?.(),
    onRepick: () => recoveryRef.current.repick?.(),
  });

  const patchSyncOptions = useCallback(
    (patch: Record<string, unknown>) => {
      onUpdateSession({
        options: {
          ...(session.options ?? {}),
          ...patch,
        },
      });
    },
    [onUpdateSession, session.options]
  );

  const updateLeftPath = useCallback(
    (p: string) => {
      setLeftPath(p);
      setLastExecResult(null);
      onUpdateSession({
        inputs: {
          ...session.inputs,
          left: makeSessionInput("left", p, displayName(p), "folder"),
        },
        title: `${displayName(p)} ↔ ${displayName(rightPath)}`,
      });
    },
    [onUpdateSession, rightPath, session.inputs]
  );

  const updateRightPath = useCallback(
    (p: string) => {
      setRightPath(p);
      setLastExecResult(null);
      onUpdateSession({
        inputs: {
          ...session.inputs,
          right: makeSessionInput("right", p, displayName(p), "folder"),
        },
        title: `${displayName(leftPath)} ↔ ${displayName(p)}`,
      });
    },
    [leftPath, onUpdateSession, session.inputs]
  );

  const compareOptions: FolderCompareOptions = useMemo(
    () => ({
      ...defaultFolderOptions,
      criteria: effectiveCriteria,
      compare_contents: effectiveCriteria.content !== "none",
      content: effectiveCriteria.content,
      respect_case: effectiveCriteria.quick.caseSensitiveNames,
      include_hidden: Boolean(rawOpts.includeHidden),
      respect_gitignore: rawOpts.respectGitignore !== false,
    }),
    [effectiveCriteria, rawOpts.includeHidden, rawOpts.respectGitignore]
  );

  const runCompare = useCallback(
    async (bypassCache = false) => {
      if (!leftPath || !rightPath) {
        setResult(null);
        return;
      }
      setError(null);
      try {
        const res = await job.track(
          startFolderScanJob({
            leftKey: leftPath,
            rightKey: rightPath,
            options: compareOptions,
            sessionKey,
            bypassCache,
            criteriaCache: defaultFolderCriteriaCache,
          }),
          result !== null
        );
        if (res) {
          setResult(res);
          pushLog(buildScanLogEntries(res));
        }
      } catch (e) {
        setError(e, {
          operation: "folder.compare",
          category: "scan",
          onRetry: () => void runCompare(true),
        });
      }
    },
    [compareOptions, job, leftPath, pushLog, result, rightPath, sessionKey, setError]
  );

  const handleRefresh = useCallback(async () => {
    setBusySync(true);
    try {
      await Promise.all([reloadFromDisk(leftPath), reloadFromDisk(rightPath)]);
    } finally {
      setBusySync(false);
    }
    await runCompare(true);
  }, [leftPath, rightPath, runCompare]);

  useEffect(() => {
    if (leftPath && rightPath) {
      void runCompare(false);
    }
  }, [leftPath, rightPath, compareOptions]);

  const handleRepickMissing = useCallback(async () => {
    if (!leftPath) {
      const picked = await pickFolder("Select Left Folder");
      if (picked) updateLeftPath(picked);
    }
    if (!rightPath) {
      const picked = await pickFolder("Select Right Folder");
      if (picked) updateRightPath(picked);
    }
    setUnrestorable([]);
  }, [leftPath, rightPath, updateLeftPath, updateRightPath]);

  recoveryRef.current = {
    retry: () => runCompare(true),
    reload: () => handleRefresh(),
    repick: handleRepickMissing,
  };

  // Pure plan derived from result + preset + overrides + syncEmptyDirs (never persisted).
  const plan: SyncPlan | null = useMemo(() => {
    if (!result) return null;
    return buildSyncPlan(result, preset, overrides, {
      syncEmptyDirs,
      symlinkPolicy: effectiveCriteria.followSymlinks,
    });
  }, [effectiveCriteria.followSymlinks, overrides, preset, result, syncEmptyDirs]);

  const filteredItems = useMemo(() => {
    if (!plan) return [] as SyncItem[];
    const q = searchQuery.trim().toLowerCase();
    return plan.items.filter((it) => {
      if (rowFilter === "changes" && it.action === "leave" && !it.conflict) return false;
      if (rowFilter === "conflicts" && !it.conflict) return false;
      if (q && !it.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [plan, rowFilter, searchQuery]);

  const conflictIndices = useMemo(() => {
    const indices: number[] = [];
    for (let i = 0; i < filteredItems.length; i++) {
      if (filteredItems[i].conflict) indices.push(i);
    }
    return indices;
  }, [filteredItems]);

  const hasReadOnlySide =
    isArchivePath(leftPath) ||
    isArchivePath(rightPath) ||
    isSnapshotPath(leftPath) ||
    isSnapshotPath(rightPath);

  const writable = Boolean(
    leftPath &&
      rightPath &&
      !hasReadOnlySide &&
      canWrite(leftPath, rightPath)
  );

  const canTrashFor = useCallback((root: FsPath) => {
    if (!root) return false;
    try {
      const { provider } = fsRegistry.resolve(root);
      return provider.capabilities.has("move") || provider.capabilities.has("trash");
    } catch {
      return false;
    }
  }, []);

  const canTrashLeft = canTrashFor(leftPath);
  const canTrashRight = canTrashFor(rightPath);

  // Virtualizer for preview list
  const listBodyRef = useRef<HTMLDivElement>(null);
  const [viewportHeight, setViewportHeight] = useState(420);
  const virtualTopRef = useRef(0);
  const [, setScrollTick] = useState(0);

  useLayoutEffect(() => {
    const el = listBodyRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [filteredItems.length]);

  const model = useMemo(
    () => new VirtualHeightModel(filteredItems.length, ROW_HEIGHT),
    [filteredItems.length]
  );
  const totalHeight = model.totalHeight();
  const scrollMetrics = computeScrollMetrics(totalHeight, viewportHeight);
  const clampedTop = Math.max(
    0,
    Math.min(Math.max(0, totalHeight - viewportHeight), virtualTopRef.current)
  );
  const range = model.getRange(clampedTop, viewportHeight, OVERSCAN);

  const scrollToIndex = useCallback(
    (index: number) => {
      if (index < 0 || index >= filteredItems.length) return;
      const top = Math.max(0, index * ROW_HEIGHT - Math.floor(viewportHeight / 3));
      const maxTop = Math.max(0, model.totalHeight() - viewportHeight);
      const next = Math.min(maxTop, top);
      virtualTopRef.current = next;
      const el = listBodyRef.current;
      if (el) el.scrollTop = virtualToDomScrollTop(next, computeScrollMetrics(model.totalHeight(), viewportHeight));
      setScrollTick((t) => t + 1);
    },
    [filteredItems.length, model, viewportHeight]
  );

  const jumpConflict = useCallback(
    (dir: 1 | -1) => {
      if (conflictIndices.length === 0) return;
      const curIdx = selectedPath
        ? filteredItems.findIndex((it) => it.path === selectedPath)
        : -1;
      let targetIdx: number;
      if (dir === 1) {
        targetIdx =
          conflictIndices.find((idx) => idx > curIdx) ?? conflictIndices[0];
      } else {
        const prev = [...conflictIndices].reverse().find((idx) => idx < curIdx);
        targetIdx = prev ?? conflictIndices[conflictIndices.length - 1];
      }
      const target = filteredItems[targetIdx];
      if (target) {
        setSelectedPath(target.path);
        scrollToIndex(targetIdx);
      }
    },
    [conflictIndices, filteredItems, scrollToIndex, selectedPath]
  );

  const handleChangePreset = useCallback(
    (next: SyncPreset) => {
      setPreset(next);
      patchSyncOptions({ syncPreset: next });
    },
    [patchSyncOptions]
  );

  const setItemOverride = useCallback(
    (item: SyncItem, nextAction: SyncAction) => {
      const next = new Map(overrides);
      if (nextAction === item.defaultAction) {
        next.delete(item.path);
      } else {
        next.set(item.path, nextAction);
      }
      setOverrides(next);
      patchSyncOptions({ syncOverrides: serializeOverrides(next) });
    },
    [overrides, patchSyncOptions]
  );

  const resetItemOverride = useCallback(
    (path: string) => {
      if (!overrides.has(path)) return;
      const next = new Map(overrides);
      next.delete(path);
      setOverrides(next);
      patchSyncOptions({ syncOverrides: serializeOverrides(next) });
    },
    [overrides, patchSyncOptions]
  );

  const applyToStatus = useCallback(
    (item: SyncItem, action: SyncAction) => {
      if (!plan) return;
      const next = applyOverrideForStatus(plan, item.status, action, overrides);
      setOverrides(next);
      patchSyncOptions({ syncOverrides: serializeOverrides(next) });
      setStatusMsg(`Applied "${actionLabel(action, tr)}" to all ${item.status} items`);
    },
    [overrides, patchSyncOptions, plan, setStatusMsg, tr]
  );

  const runExecution = useCallback(
    async (execOpts: { dryRun: boolean; toTrash: boolean; confirmPermanentDelete: boolean }) => {
      if (!plan || !result) return;
      if (!execOpts.dryRun) {
        try {
          assertSessionUnlocked(session.readOnly);
        } catch (err) {
          setError(err, { operation: "folder.sync", category: "sync" });
          return;
        }
      }

      const controller = new AbortController();
      syncAbortRef.current = controller;
      setBusySync(true);
      setError(null);
      setRunningProgress({
        phase: "preflight",
        completedItems: 0,
        totalItems: plan.items.filter((i) => i.action !== "leave").length,
        bytesTransferred: 0,
        totalBytes: plan.bytesToCopy,
        currentPath: "",
        elapsedMs: 0,
      });

      try {
        const outcome = await executeSyncPlan(plan, leftPath, rightPath, {
          locked: Boolean(session.readOnly),
          caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
          criteria: effectiveCriteria,
          currentResult: result,
          confirmPreviewed: !execOpts.dryRun,
          dryRun: execOpts.dryRun,
          toTrash: execOpts.toTrash,
          confirmPermanentDelete: execOpts.confirmPermanentDelete,
          stopOnError,
          verify: verifyAfterSync,
          preserveTimestamps: defaultPreserveTimestamps,
          preservePermissions: defaultPreservePermissions,
          journal: execOpts.dryRun ? undefined : undoJournalRef.current,
          signal: controller.signal,
          onProgress: (p) => setRunningProgress(p),
        });

        setLastExecResult(outcome);
        setJournalVersion((v) => v + 1);
        setActiveBottomTab("report");
        useLayoutStore
          .getState()
          .setRegionState("sync", "bottomPanel", { visible: true, collapsed: false }, session.id);

        const summaryParts = [
          `copied ${outcome.executed.copied}`,
          `deleted ${outcome.executed.deleted}`,
        ];
        if (outcome.executed.mkdir > 0) summaryParts.push(`mkdir ${outcome.executed.mkdir}`);
        if (outcome.executed.skipped > 0) summaryParts.push(`skipped ${outcome.executed.skipped}`);
        if (outcome.failedItems.length > 0) summaryParts.push(`failed ${outcome.failedItems.length}`);
        if (outcome.cancelled) summaryParts.push("cancelled");

        const prefix = outcome.dryRun ? "Dry run complete" : "Sync complete";
        pushLog({
          level: outcome.failedItems.length > 0 ? "warn" : "info",
          scope: "sync",
          message: `${prefix} (${outcome.preset}): ${summaryParts.join(", ")}`,
        });

        if (outcome.failedItems.length > 0) {
          pushLog(
            outcome.failedItems.map((f) => ({
              level: "error" as const,
              scope: "sync" as const,
              path: f.item.path,
              message: f.error?.message ?? "Sync error",
            }))
          );
        }

        reportSyncOutcome({
          summary: `${prefix}: ${summaryParts.join(", ")}`,
          errors: outcome.failedItems.map(
            (f) => `${f.item.path}: ${f.error?.message ?? "Sync failed"}`
          ),
          onRetry: () => void runExecution(execOpts),
        });

        if (!execOpts.dryRun) {
          await runCompare(true);
        }
      } catch (err) {
        if (err instanceof SyncStalePlanError) {
          setError(err, {
            operation: "folder.sync",
            category: "sync",
            onRetry: () => void runCompare(true),
          });
          pushLog({
            level: "warn",
            scope: "sync",
            message: err.message,
          });
        } else {
          setError(err, {
            operation: "folder.sync",
            category: "sync",
            onRetry: () => void runExecution(execOpts),
          });
          pushLog({
            level: "error",
            scope: "sync",
            message: isFsError(err) ? `${err.code}: ${err.message}` : String(err),
          });
        }
      } finally {
        syncAbortRef.current = null;
        setRunningProgress(null);
        setBusySync(false);
      }
    },
    [
      defaultPreservePermissions,
      defaultPreserveTimestamps,
      effectiveCriteria,
      leftPath,
      plan,
      pushLog,
      reportSyncOutcome,
      result,
      rightPath,
      runCompare,
      session.id,
      session.readOnly,
      setError,
      stopOnError,
      verifyAfterSync,
    ]
  );

  const handleUndo = useCallback(
    async (opts?: { batchId?: string; entryId?: string }) => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (err) {
        setError(err, { operation: "folder.undo", category: "sync" });
        return;
      }
      setBusySync(true);
      try {
        const outcome = await undoJournalBatch(undoJournalRef.current, {
          batchId: opts?.batchId,
          entryId: opts?.entryId,
          locked: Boolean(session.readOnly),
          roots: [leftPath, rightPath].filter(Boolean),
          caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
        });
        setJournalVersion((v) => v + 1);
        if (outcome) {
          const msg = outcome.completed
            ? `Undid ${outcome.undone.length} sync operation(s)`
            : `Partial undo: ${outcome.undone.length} reversed, ${outcome.remaining.length} remaining`;
          setStatusMsg(msg);
          pushLog({
            level: outcome.completed ? "info" : "warn",
            scope: "sync",
            message: msg,
          });
          await runCompare(true);
        }
      } catch (err) {
        setError(err, { operation: "folder.undo", category: "sync" });
      } finally {
        setBusySync(false);
      }
    },
    [
      effectiveCriteria.quick.caseSensitiveNames,
      leftPath,
      pushLog,
      rightPath,
      runCompare,
      session.readOnly,
      setError,
      setStatusMsg,
    ]
  );

  const handleExportReport = useCallback(
    (format: SyncReportFormat) => {
      if (!plan) return;
      const data = buildSyncReportData({
        plan,
        result: lastExecResult,
        leftPath,
        rightPath,
      });
      const content = renderSyncReport(data, format);
      const ext = format === "text" ? "txt" : format;
      const mime =
        format === "html"
          ? "text/html;charset=utf-8"
          : format === "json"
            ? "application/json;charset=utf-8"
            : "text/plain;charset=utf-8";
      triggerReportDownload(`sync-report.${ext}`, content, mime);
      setStatusMsg(`Exported sync report (${format.toUpperCase()})`);
    },
    [lastExecResult, leftPath, plan, rightPath, setStatusMsg]
  );

  const requestRunSync = useCallback(() => {
    if (!plan || !writable || session.readOnly || busySync) return;
    setConfirmModalOpen(true);
  }, [busySync, plan, session.readOnly, writable]);

  const canUndo = useMemo(() => {
    void journalVersion;
    return undoJournalRef.current.canUndo();
  }, [journalVersion]);

  const undoableCount = useMemo(() => {
    void journalVersion;
    return undoJournalRef.current
      .listBatches()
      .filter((b) => !b.undone && b.entries.some((e) => e.status === "done" && e.inverse !== null))
      .length;
  }, [journalVersion]);

  useCommandHandlers(
    {
      "sync.run": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (!plan || busySync) return "commands.reason.jobRunning";
          return true;
        },
        run: requestRunSync,
      },
      "sync.dryRun": {
        enabled: () => (!plan || busySync ? "commands.reason.jobRunning" : true),
        run: () => void runExecution({ dryRun: true, toTrash: true, confirmPermanentDelete: false }),
      },
      "sync.nextConflict": {
        run: () => jumpConflict(1),
      },
      "sync.prevConflict": {
        run: () => jumpConflict(-1),
      },
      "sync.undo": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!canUndo) return "commands.reason.noChanges";
          return true;
        },
        run: () => void handleUndo(),
      },
    },
    { view: "sync" }
  );

  const counts = plan?.counts ?? emptyActionCounts();
  const copyCount = counts["copy-lr"] + counts["copy-rl"];
  const deleteCount = counts["delete-left"] + counts["delete-right"];
  const mkdirCount = counts["mkdir-left"] + counts["mkdir-right"];
  const conflictCount = plan?.conflicts ?? 0;
  const leaveCount = counts.leave;

  const logEntries = useMemo(() => {
    void logVersion;
    return logBufferRef.current.toArray();
  }, [logVersion]);

  const journalBatches = useMemo(() => {
    void journalVersion;
    return [...undoJournalRef.current.listBatches()];
  }, [journalVersion]);

  const bottomPanelConfig: PanelSlotConfig = useMemo(
    () => ({
      title: "Sync Report & Log",
      activeTabId: activeBottomTab,
      onTabChange: (id) => {
        if (id === "report" || id === "log" || id === "history") {
          setActiveBottomTab(id);
        }
      },
      tabs: [
        {
          id: "report",
          label: "Summary & Verification",
          badge: lastExecResult?.failedItems.length ? lastExecResult.failedItems.length : undefined,
          content: (
            <div data-testid="sync-report-panel" className="flex h-full flex-col overflow-auto p-3 text-xs">
              {!lastExecResult ? (
                <div className="flex flex-1 items-center justify-between gap-2 text-bc-text-muted">
                  <span>Run Dry Run or Sync Now to inspect execution and verification results.</span>
                  {plan && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleExportReport("html")}
                        data-testid="sync-export-html"
                        className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                      >
                        <Download size={12} /> Export HTML
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportReport("text")}
                        data-testid="sync-export-text"
                        className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                      >
                        <Download size={12} /> Export Text
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportReport("json")}
                        data-testid="sync-export-json"
                        className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                      >
                        <Download size={12} /> Export JSON
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {lastExecResult.failedItems.length > 0 || lastExecResult.cancelled ? (
                        <AlertTriangle size={15} className="text-amber-500" />
                      ) : (
                        <CheckCircle2 size={15} className="text-bc-equal" />
                      )}
                      <span className="font-semibold text-bc-text">
                        {lastExecResult.dryRun
                          ? tr("sync.summary.dryRunTitle")
                          : tr("sync.summary.title")}
                      </span>
                      <span className="font-mono text-bc-text-muted">
                        Copied {lastExecResult.executed.copied} ({formatBytes(lastExecResult.bytesTransferred)}) · Deleted {lastExecResult.executed.deleted} · Mkdir {lastExecResult.executed.mkdir} · Failed {lastExecResult.executed.failed} · {(lastExecResult.elapsedMs / 1000).toFixed(2)}s
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {!lastExecResult.dryRun && canUndo && !session.readOnly && (
                        <button
                          type="button"
                          onClick={() => void handleUndo({ batchId: lastExecResult.journalBatchId })}
                          data-testid="sync-summary-undo-btn"
                          className="inline-flex items-center gap-1 rounded border border-bc-border bg-bc-panel px-2 py-1 font-medium hover:bg-bc-border/40"
                        >
                          <RotateCcw size={12} /> {tr("sync.action.undo")}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleExportReport("html")}
                        data-testid="sync-export-html"
                        className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                      >
                        <Download size={12} /> HTML
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportReport("text")}
                        data-testid="sync-export-text"
                        className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                      >
                        <Download size={12} /> Text
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportReport("json")}
                        data-testid="sync-export-json"
                        className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                      >
                        <Download size={12} /> JSON
                      </button>
                    </div>
                  </div>

                  {lastExecResult.failedItems.length > 0 && (
                    <div data-testid="sync-failed-items-list" className="rounded border border-red-500/40 bg-red-500/5 p-2">
                      <div className="mb-1 font-semibold text-red-700 dark:text-red-300">
                        Failed items ({lastExecResult.failedItems.length}):
                      </div>
                      <ul className="space-y-1 font-mono text-[11px]">
                        {lastExecResult.failedItems.map((f) => (
                          <li key={f.item.path} data-testid="sync-failed-item">
                            <span className="font-semibold">{f.item.path}</span>: {f.error?.code} — {f.error?.message}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {lastExecResult.verification && (
                    <div
                      data-testid="sync-verification-summary"
                      className={clsx(
                        "rounded border p-2",
                        lastExecResult.verification.remainingDifferences.length > 0
                          ? "border-amber-500/40 bg-amber-500/10"
                          : "border-bc-equal/30 bg-bc-equal/10"
                      )}
                    >
                      <div className="font-medium">
                        {lastExecResult.verification.remainingDifferences.length === 0
                          ? tr("sync.verification.passed", {
                              count: lastExecResult.verification.checked,
                            })
                          : tr("sync.verification.diffs", {
                              count: lastExecResult.verification.remainingDifferences.length,
                            })}
                      </div>
                      {lastExecResult.verification.remainingDifferences.length > 0 && (
                        <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-bc-text-muted">
                          {lastExecResult.verification.remainingDifferences.map((d) => (
                            <li key={d.path}>
                              {d.path}: {d.actualStatus} ({d.reason})
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ),
        },
        {
          id: "log",
          label: "Log",
          badge: logEntries.filter((e) => e.level === "error").length || undefined,
          content: (
            <FolderLogPanel
              entries={logEntries}
              droppedCount={logBufferRef.current.dropped}
              onClear={() => {
                logBufferRef.current.clear();
                setLogVersion((v) => v + 1);
              }}
              onSelectPath={(p) => setSelectedPath(p)}
            />
          ),
        },
        {
          id: "history",
          label: "History",
          badge: undoableCount > 0 ? undoableCount : undefined,
          content: (
            <FolderUndoHistoryPanel
              batches={journalBatches}
              readOnly={Boolean(session.readOnly)}
              onUndoBatch={(batchId) => void handleUndo({ batchId })}
              onUndoEntry={(entryId) => void handleUndo({ entryId })}
              onClearHistory={() => {
                undoJournalRef.current.clear();
                setJournalVersion((v) => v + 1);
              }}
            />
          ),
        },
      ],
    }),
    [
      activeBottomTab,
      canUndo,
      handleExportReport,
      handleUndo,
      journalBatches,
      lastExecResult,
      logEntries,
      plan,
      session.readOnly,
      tr,
      undoableCount,
    ]
  );

  return (
    <ComparisonShell
      type="sync"
      sessionId={session.id}
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={updateLeftPath}
      onRightPathChange={updateRightPath}
      onRefresh={handleRefresh}
      loading={job.running || busySync}
      readOnly={session.readOnly}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale}
      bottomPanel={bottomPanelConfig}
      toolbar={
        <>
          <label className="flex items-center gap-1.5 text-xs">
            <span className="text-bc-text-muted font-medium">Preset:</span>
            <select
              aria-label="Sync preset"
              data-testid="sync-preset-select"
              value={preset}
              onChange={(e) => handleChangePreset(e.target.value as SyncPreset)}
              className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs font-medium text-bc-text outline-none focus:border-bc-blue"
            >
              {ALL_SYNC_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <ToolSeparator />
          <ToolButton
            title="Configure folder comparison criteria"
            onClick={() => setShowCriteriaModal(true)}
          >
            <SlidersHorizontal size={14} /> Criteria
          </ToolButton>
          <ToolButton
            title={tr("sync.action.emptyDirs")}
            active={syncEmptyDirs}
            onClick={() => {
              const next = !syncEmptyDirs;
              setSyncEmptyDirs(next);
              patchSyncOptions({ syncEmptyDirs: next });
            }}
          >
            <FolderPlus size={14} /> {tr("sync.action.emptyDirs")}
          </ToolButton>
          <ToolButton
            title={tr("sync.action.verify")}
            active={verifyAfterSync}
            onClick={() => {
              const next = !verifyAfterSync;
              setVerifyAfterSync(next);
              patchSyncOptions({ verifyAfterSync: next });
            }}
          >
            <ShieldCheck size={14} /> Verify
          </ToolButton>
          <ToolButton
            title={tr("sync.action.stopOnError")}
            active={stopOnError}
            onClick={() => {
              const next = !stopOnError;
              setStopOnError(next);
              patchSyncOptions({ stopOnError: next });
            }}
          >
            {tr("sync.action.stopOnError")}
          </ToolButton>
          <ToolSeparator />
          <div className="segmented">
            <ToolButton
              title={tr("sync.toggle.showActions")}
              active={showMode === "actions"}
              onClick={() => {
                setShowMode("actions");
                patchSyncOptions({ syncShowMode: "actions" });
              }}
            >
              {tr("sync.toggle.showActions")}
            </ToolButton>
            <ToolButton
              title={tr("sync.toggle.showStatus")}
              active={showMode === "status"}
              onClick={() => {
                setShowMode("status");
                patchSyncOptions({ syncShowMode: "status" });
              }}
            >
              {tr("sync.toggle.showStatus")}
            </ToolButton>
          </div>
          <ToolSeparator />
          <ToolButton
            title={tr("sync.action.prevConflict")}
            disabled={conflictIndices.length === 0}
            onClick={() => jumpConflict(-1)}
          >
            <ArrowUp size={14} /> {tr("sync.action.prevConflict")}
          </ToolButton>
          <ToolButton
            title={tr("sync.action.nextConflict")}
            disabled={conflictIndices.length === 0}
            onClick={() => jumpConflict(1)}
          >
            <ArrowDown size={14} /> {tr("sync.action.nextConflict")}
          </ToolButton>
          <ToolSeparator />
          <button
            type="button"
            data-testid="sync-dry-run-btn"
            disabled={!plan || busySync}
            onClick={() =>
              void runExecution({ dryRun: true, toTrash: true, confirmPermanentDelete: false })
            }
            className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-bc-border px-2.5 py-1 text-xs font-medium text-bc-text hover:border-bc-blue disabled:opacity-40"
          >
            <Eye size={13} /> {tr("sync.action.dryRun")}
          </button>
          <button
            type="button"
            data-testid="sync-run-btn"
            disabled={!plan || !writable || Boolean(session.readOnly) || busySync || copyCount + deleteCount + mkdirCount === 0}
            onClick={requestRunSync}
            className="inline-flex items-center gap-1 rounded-md bg-bc-blue px-3 py-1 text-xs font-medium text-white hover:bg-bc-blue/90 disabled:opacity-40"
          >
            <Play size={13} /> {tr("sync.action.execute")}
          </button>
          <button
            type="button"
            data-testid="sync-undo-btn"
            disabled={!canUndo || Boolean(session.readOnly) || busySync}
            onClick={() => void handleUndo()}
            className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-bc-border px-2.5 py-1 text-xs font-medium text-bc-text hover:text-bc-blue disabled:opacity-40"
          >
            <RotateCcw size={13} /> {tr("sync.action.undo")}
            {undoableCount > 0 && (
              <span
                data-testid="sync-undo-count"
                className="rounded-full bg-bc-blue/15 px-1.5 py-px font-mono text-[10px] font-semibold text-bc-blue tabular-nums"
              >
                {undoableCount}
              </span>
            )}
          </button>
          <ToolButton
            title="Toggle Sync Report & Log panel"
            onClick={() =>
              useLayoutStore.getState().toggleRegion("sync", "bottomPanel", session.id)
            }
          >
            <ScrollText size={14} /> Report
          </ToolButton>
        </>
      }
      footer={
        plan ? (
          <div data-testid="sync-counts-footer" className="flex flex-wrap items-center gap-3">
            <span>
              Copy {copyCount} ({formatBytes(plan.bytesToCopy)})
            </span>
            <span>Delete {deleteCount}</span>
            {mkdirCount > 0 && <span>Mkdir {mkdirCount}</span>}
            <span className={conflictCount > 0 ? "text-amber-600 dark:text-amber-400 font-medium" : ""}>
              Conflicts {conflictCount}
            </span>
            <span>Leave {leaveCount}</span>
          </div>
        ) : (
          <span>{tr("sync.view.title")}</span>
        )
      }
    >
      <div data-view-kind="sync" className="relative flex h-full min-h-0 flex-col">
        {unrestorable.length > 0 && (
          <RestoreBanner
            names={unrestorable}
            sessionId={session.id}
            onRepick={handleRepickMissing}
          />
        )}

        {error && (
          <div
            role="alert"
            data-testid="sync-error-banner"
            className="flex items-center justify-between gap-2 border-b border-bc-error/40 bg-bc-error/10 px-3 py-1.5 text-xs text-bc-error"
          >
            <span className="truncate">{error}</span>
            <button
              type="button"
              onClick={() => void handleRefresh()}
              className="shrink-0 rounded border border-bc-error/40 px-2 py-0.5 font-medium hover:bg-bc-error/15"
            >
              <RefreshCw size={11} className="inline mr-1" /> Refresh
            </button>
          </div>
        )}

        {runningProgress && (
          <div
            role="status"
            aria-live="polite"
            data-testid="sync-progress-bar"
            className="flex items-center justify-between gap-3 border-b border-bc-blue/30 bg-bc-blue/10 px-3 py-1.5 text-xs"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium truncate">
                  Phase: {runningProgress.phase}
                  {runningProgress.currentPath ? ` · ${runningProgress.currentPath}` : ""}
                </span>
                <span className="shrink-0 font-mono tabular-nums text-bc-text-muted">
                  {runningProgress.completedItems}/{runningProgress.totalItems} ·{" "}
                  {formatBytes(runningProgress.bytesTransferred)} ·{" "}
                  {(runningProgress.elapsedMs / 1000).toFixed(1)}s
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-bc-border/60">
                <div
                  className="h-full bg-bc-blue transition-all duration-150"
                  style={{
                    width: `${
                      runningProgress.totalItems > 0
                        ? Math.min(100, Math.round((runningProgress.completedItems / runningProgress.totalItems) * 100))
                        : 0
                    }%`,
                  }}
                />
              </div>
            </div>
            <button
              type="button"
              data-testid="sync-cancel-btn"
              onClick={() => syncAbortRef.current?.abort()}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-bc-border bg-bc-panel px-2 py-1 text-xs font-medium hover:bg-bc-border/40"
            >
              <XCircle size={13} /> Cancel
            </button>
          </div>
        )}

        {/* Counts header + filter bar */}
        {plan && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bc-border bg-bc-panel/70 px-3 py-1.5 text-xs">
            <div data-testid="sync-counts-header" className="font-medium text-bc-text">
              Copy {copyCount} ({formatBytes(plan.bytesToCopy)}), Delete {deleteCount}, Conflicts{" "}
              <span className={conflictCount > 0 ? "text-amber-600 dark:text-amber-400 font-semibold" : ""}>
                {conflictCount}
              </span>
              , Leave {leaveCount}
              {mkdirCount > 0 ? `, Mkdir ${mkdirCount}` : ""}
            </div>
            <div className="flex items-center gap-2">
              <div className="segmented">
                <button
                  type="button"
                  data-testid="sync-filter-all"
                  onClick={() => setRowFilter("all")}
                  className={clsx(
                    "px-2 py-0.5 text-xs rounded",
                    rowFilter === "all" ? "bg-bc-blue/15 text-bc-blue font-medium" : "text-bc-text-muted"
                  )}
                >
                  {tr("sync.filter.all")} ({plan.items.length})
                </button>
                <button
                  type="button"
                  data-testid="sync-filter-changes"
                  onClick={() => setRowFilter("changes")}
                  className={clsx(
                    "px-2 py-0.5 text-xs rounded",
                    rowFilter === "changes" ? "bg-bc-blue/15 text-bc-blue font-medium" : "text-bc-text-muted"
                  )}
                >
                  {tr("sync.filter.changes")} ({plan.items.length - leaveCount + conflictCount})
                </button>
                <button
                  type="button"
                  data-testid="sync-filter-conflicts"
                  onClick={() => setRowFilter("conflicts")}
                  className={clsx(
                    "px-2 py-0.5 text-xs rounded",
                    rowFilter === "conflicts" ? "bg-amber-500/20 text-amber-700 dark:text-amber-300 font-medium" : "text-bc-text-muted"
                  )}
                >
                  {tr("sync.filter.conflicts")} ({conflictCount})
                </button>
              </div>
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter paths…"
                aria-label="Filter sync paths"
                data-testid="sync-path-filter"
                className="w-40 rounded border border-bc-border bg-bc-bg px-2 py-0.5 text-xs outline-none focus:border-bc-blue"
              />
            </div>
          </div>
        )}

        {/* Table Header */}
        {plan && (
          <div className="grid grid-cols-[minmax(0,2fr)_110px_110px_140px_180px_110px] items-center gap-2 border-b border-bc-border bg-bc-panel px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-bc-text-muted">
            <span>Path</span>
            <span className="text-right">Left Size</span>
            <span className="text-right">Right Size</span>
            <span>{showMode === "actions" ? "Action" : "Status"}</span>
            <span>Override</span>
            <span className="text-right">Tools</span>
          </div>
        )}

        {/* Virtualized Preview Rows */}
        {!leftPath || !rightPath ? (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-bc-text-muted">
            {tr("sync.emptyState")}
          </div>
        ) : !plan ? (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-bc-text-muted">
            Scanning folders…
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-bc-text-muted">
            No items match the current filter.
          </div>
        ) : (
          <div
            ref={listBodyRef}
            data-testid="sync-preview-list"
            role="listbox"
            aria-label="Synchronization preview items"
            tabIndex={0}
            onKeyDown={(e) => {
              if (filteredItems.length === 0) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                const cur = selectedPath ? filteredItems.findIndex((it) => it.path === selectedPath) : -1;
                const nextIdx = Math.min(filteredItems.length - 1, cur + 1);
                setSelectedPath(filteredItems[nextIdx].path);
                scrollToIndex(nextIdx);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                const cur = selectedPath ? filteredItems.findIndex((it) => it.path === selectedPath) : 1;
                const nextIdx = Math.max(0, cur - 1);
                setSelectedPath(filteredItems[nextIdx].path);
                scrollToIndex(nextIdx);
              } else if (e.key === "F8") {
                e.preventDefault();
                jumpConflict(e.shiftKey ? -1 : 1);
              }
            }}
            onScroll={(e) => {
              virtualTopRef.current = domToVirtualScrollTop(
                e.currentTarget.scrollTop,
                scrollMetrics
              );
              setScrollTick((t) => t + 1);
            }}
            className="min-h-0 flex-1 overflow-auto bg-bc-bg outline-none"
          >
            <div style={{ height: scrollMetrics.domHeight, position: "relative" }}>
              {filteredItems.slice(range.start, range.end).map((item, offsetIdx) => {
                const idx = range.start + offsetIdx;
                const top = idx * ROW_HEIGHT;
                const isSelected = selectedPath === item.path;
                const validActions = getValidSyncActions(item);
                const statusDef = getStatusDefinition(item.rawStatus);

                return (
                  <div
                    key={item.path}
                    role="option"
                    aria-selected={isSelected}
                    data-testid={`sync-row-${item.path}`}
                    data-sync-path={item.path}
                    data-sync-action={item.action}
                    data-sync-conflict={item.conflict ? "true" : undefined}
                    onClick={() => setSelectedPath(item.path)}
                    style={{
                      position: "absolute",
                      top,
                      left: 0,
                      right: 0,
                      height: ROW_HEIGHT,
                    }}
                    className={clsx(
                      "grid grid-cols-[minmax(0,2fr)_110px_110px_140px_180px_110px] items-center gap-2 border-b border-bc-border/40 px-3 text-xs",
                      item.conflict && "bg-amber-500/10",
                      isSelected && "ring-1 ring-inset ring-bc-blue bg-bc-blue/10"
                    )}
                  >
                    <div
                      className="flex min-w-0 items-center gap-1.5"
                      style={{ paddingLeft: `${item.depth * 14}px` }}
                      title={item.reason}
                    >
                      <ActionIcon item={item} />
                      {item.kind === "dir" ? (
                        <Folder size={13} className="shrink-0 text-bc-text-muted" />
                      ) : item.kind === "symlink" ? (
                        <Link2 size={13} className="shrink-0 text-bc-link" />
                      ) : null}
                      <span className="truncate font-mono">{item.path}</span>
                      {item.overridden && (
                        <span
                          data-testid={`sync-override-badge-${item.path}`}
                          className="shrink-0 rounded bg-bc-blue/15 px-1 py-px text-[10px] font-medium text-bc-blue"
                        >
                          Override
                        </span>
                      )}
                    </div>

                    <div className="truncate text-right font-mono text-[11px] text-bc-text-muted tabular-nums">
                      {item.leftSize !== null ? formatBytes(item.leftSize) : "—"}
                    </div>

                    <div className="truncate text-right font-mono text-[11px] text-bc-text-muted tabular-nums">
                      {item.rightSize !== null ? formatBytes(item.rightSize) : "—"}
                    </div>

                    <div className="flex min-w-0 items-center gap-1">
                      {showMode === "actions" ? (
                        <span
                          className={clsx(
                            "truncate text-[11px] font-medium",
                            item.conflict
                              ? "text-amber-700 dark:text-amber-300"
                              : isDeleteAction(item.action)
                                ? "text-red-600 dark:text-red-400"
                                : isCopyAction(item.action)
                                  ? "text-bc-blue"
                                  : "text-bc-text-muted"
                          )}
                        >
                          {actionLabel(item.action, tr)}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 truncate text-[11px]">
                          <StatusIcon status={item.rawStatus} size={13} />
                          <span className={statusDef.colorClass}>{statusDef.shortLabel}</span>
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <select
                        aria-label={`Action for ${item.path}`}
                        data-testid={`sync-action-select-${item.path}`}
                        value={item.action}
                        onChange={(e) => setItemOverride(item, e.target.value as SyncAction)}
                        className="w-full rounded border border-bc-border bg-bc-panel px-1.5 py-0.5 text-[11px] outline-none focus:border-bc-blue"
                      >
                        {validActions.map((act) => (
                          <option key={act} value={act}>
                            {actionLabel(act, tr)}
                          </option>
                        ))}
                      </select>
                      {item.overridden && (
                        <button
                          type="button"
                          title={tr("sync.action.resetToPreset")}
                          data-testid={`sync-reset-item-${item.path}`}
                          onClick={() => resetItemOverride(item.path)}
                          className="shrink-0 rounded p-0.5 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
                        >
                          <RotateCcw size={12} />
                        </button>
                      )}
                    </div>

                    <div className="flex items-center justify-end gap-1">
                      {item.kind === "file" && item.status !== "equal" && (
                        <button
                          type="button"
                          title="Preview diff"
                          data-testid={`sync-diff-btn-${item.path}`}
                          onClick={() => setPreviewDiffItem(item)}
                          className="rounded p-1 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
                        >
                          <FileDiff size={13} />
                        </button>
                      )}
                      {item.action !== "leave" && (
                        <button
                          type="button"
                          title={`Apply "${actionLabel(item.action, tr)}" to all ${statusDef.shortLabel}`}
                          data-testid={`sync-apply-status-${item.path}`}
                          onClick={() => applyToStatus(item, item.action)}
                          className="rounded border border-bc-border px-1.5 py-0.5 text-[10px] text-bc-text-muted hover:border-bc-blue hover:text-bc-text"
                        >
                          All {statusDef.shortLabel}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {showCriteriaModal && (
          <FolderCriteriaModal
            criteria={effectiveCriteria}
            onApply={(nextCriteria: FolderCriteria) => {
              setShowCriteriaModal(false);
              patchSyncOptions({ criteria: mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, nextCriteria) });
            }}
            onClose={() => setShowCriteriaModal(false)}
          />
        )}

        {confirmModalOpen && plan && (
          <SyncConfirmDialog
            plan={plan}
            canTrashLeft={canTrashLeft}
            canTrashRight={canTrashRight}
            defaultToTrash={defaultDeleteMode !== "permanent"}
            onCancel={() => setConfirmModalOpen(false)}
            onConfirm={(opts) => {
              setConfirmModalOpen(false);
              void runExecution({
                dryRun: false,
                toTrash: opts.toTrash,
                confirmPermanentDelete: opts.confirmPermanentDelete,
              });
            }}
          />
        )}

        {previewDiffItem && (
          <SyncPreviewDiffModal
            item={previewDiffItem}
            leftRoot={leftPath}
            rightRoot={rightPath}
            onSetAction={(act) => setItemOverride(previewDiffItem, act)}
            onClose={() => setPreviewDiffItem(null)}
          />
        )}
      </div>
    </ComparisonShell>
  );
}

export default SyncView;
