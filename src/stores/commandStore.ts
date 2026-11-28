import { create } from "zustand";
import {
  asCommandId,
  buildKeybindingOverrideMapFromSettings,
  COMMAND_ID_TO_SHORTCUT_SETTING,
  commandRegistry,
  ensureBuiltinCommandsRegistered,
  parseKeybindingOverridesJson,
  serializeKeybindingOverridesJson,
  setBuiltinSettingsHandlersGetter,
  setConfirmHandler,
  type CommandContext,
  type CommandId,
  type CommandPlatform,
  type CommandResult,
  type ConfirmRequest,
  type KeybindingOverrideMap,
} from "@/lib/commands";
import { getParentFolderPair } from "@/lib/folder/navigation";
import { settingsRegistry } from "@/lib/settings";
import { createSession, makeSessionInput } from "@/lib/views";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { useSettingsStore } from "@/stores/settingsStore";

const RECENT_STORAGE_KEY = "twincraft.commands.recent";
const MAX_RECENT = 12;
const SAFE_COMMAND_ID_RE = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9_-]+)+$/;

export function detectCommandPlatform(): CommandPlatform {
  if (typeof window === "undefined") return "web";
  const desktopPlatform = window.twincraftDesktop?.platform;
  if (desktopPlatform === "darwin") return "mac";
  if (desktopPlatform === "win32") return "win";
  if (desktopPlatform === "linux") return "linux";
  if (typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac")) {
    return "mac";
  }
  return "web";
}

function loadRecentCommands(): CommandId[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && SAFE_COMMAND_ID_RE.test(item))
      .slice(0, MAX_RECENT)
      .map(asCommandId);
  } catch {
    return [];
  }
}

function saveRecentCommands(ids: readonly CommandId[]): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(ids.slice(0, MAX_RECENT)));
  } catch {
    // Ignore storage quota or private-mode errors for transient recents.
  }
}

export interface ConfirmDialogState {
  request: ConfirmRequest;
  resolve: (confirmed: boolean) => void;
}

interface CommandStoreState {
  paletteOpen: boolean;
  recentCommandIds: CommandId[];
  viewContextPatch: Partial<CommandContext>;
  confirmState: ConfirmDialogState | null;
  registryRevision: number;

  openPalette: () => void;
  closePalette: () => void;
  togglePalette: () => void;
  recordRecentCommand: (id: CommandId) => void;
  setViewContextPatch: (patch: Partial<CommandContext>) => void;
  clearViewContextPatch: () => void;
  setConfirmState: (state: ConfirmDialogState | null) => void;
  bumpRegistryRevision: () => void;
}

export const useCommandStore = create<CommandStoreState>()((set) => ({
  paletteOpen: false,
  recentCommandIds: loadRecentCommands(),
  viewContextPatch: {},
  confirmState: null,
  registryRevision: 0,

  openPalette: () => set({ paletteOpen: true }),
  closePalette: () => set({ paletteOpen: false }),
  togglePalette: () => set((s) => ({ paletteOpen: !s.paletteOpen })),
  recordRecentCommand: (id) =>
    set((s) => {
      if (id === "palette.open") return s;
      const next = [id, ...s.recentCommandIds.filter((x) => x !== id)].slice(0, MAX_RECENT);
      saveRecentCommands(next);
      return { recentCommandIds: next };
    }),
  setViewContextPatch: (patch) =>
    set((s) => ({ viewContextPatch: { ...s.viewContextPatch, ...patch } })),
  clearViewContextPatch: () => set({ viewContextPatch: {} }),
  setConfirmState: (confirmState) => set({ confirmState }),
  bumpRegistryRevision: () => set((s) => ({ registryRevision: s.registryRevision + 1 })),
}));

/** Build a fresh CommandContext snapshot from app, settings, and active view state. */
export function buildCurrentCommandContext(
  extraArgs?: Record<string, unknown>
): CommandContext {
  const app = useAppStore.getState();
  const cmdState = useCommandStore.getState();
  const activeSession = activeSessionOf(app.navigation);
  const activeTab = app.tabs.find((t) => t.id === app.activeTabId);
  const canGoBack = app.navigation.index > 0;
  const canGoForward =
    app.navigation.index >= 0 && app.navigation.index < app.navigation.stack.length - 1;

  const base: CommandContext = {
    view: activeSession ? activeSession.view : "home",
    sessionId: activeSession?.id,
    readOnly: Boolean(activeSession?.readOnly),
    dirty: Boolean(activeTab?.dirty),
    selectionCount: 0,
    hasLeft: Boolean(activeSession?.inputs.left),
    hasRight: Boolean(activeSession?.inputs.right),
    hasBase: Boolean(activeSession?.inputs.base),
    focusedPane: null,
    job: { running: false, cancellable: false },
    platform: detectCommandPlatform(),
    canGoBack,
    canGoForward,
    hasActiveTab: Boolean(app.activeTabId),
    tabCount: app.tabs.length,
    closedTabCount: app.closedTabs.length,
  };

  return {
    ...base,
    ...cmdState.viewContextPatch,
    // Always preserve canonical shell values for navigation & platform unless explicitly overridden
    platform: cmdState.viewContextPatch.platform ?? base.platform,
    ...(extraArgs ? { args: extraArgs } : {}),
  };
}

/** Read effective keybinding overrides from #30 settingsStore. */
export function getEffectiveKeybindingOverrides(): KeybindingOverrideMap {
  const settings = useSettingsStore.getState();
  return buildKeybindingOverrideMapFromSettings(
    (id) => settings.get(id),
    (id) => settingsRegistry.get(id)?.defaultValue
  );
}

/** Persist a keybinding override (or `null` to unbind) through #30 settingsStore. */
export function setCommandKeybindingOverride(commandId: string, chord: string | null): void {
  const settings = useSettingsStore.getState();
  const linkedSettingId = COMMAND_ID_TO_SHORTCUT_SETTING[commandId];
  const rawJson = settings.get<string>("commands.keybindingOverrides");
  const map = parseKeybindingOverridesJson(rawJson);

  if (linkedSettingId) {
    settings.set(linkedSettingId, chord ?? "");
  }

  map[commandId] = chord === "" ? null : chord;
  settings.set("commands.keybindingOverrides", serializeKeybindingOverridesJson(map));
}

/** Remove a user override for a single command, restoring its default shortcut. */
export function resetCommandKeybindingOverride(commandId: string): void {
  const settings = useSettingsStore.getState();
  const linkedSettingId = COMMAND_ID_TO_SHORTCUT_SETTING[commandId];
  if (linkedSettingId) {
    settings.reset(linkedSettingId);
  }
  const rawJson = settings.get<string>("commands.keybindingOverrides");
  const map = parseKeybindingOverridesJson(rawJson);
  if (commandId in map) {
    delete map[commandId];
    settings.set("commands.keybindingOverrides", serializeKeybindingOverridesJson(map));
  }
}

/** Reset all custom keybinding overrides back to defaults. */
export function resetAllCommandKeybindings(): void {
  const settings = useSettingsStore.getState();
  settings.reset("commands.keybindingOverrides");
  for (const settingId of Object.values(COMMAND_ID_TO_SHORTCUT_SETTING)) {
    settings.reset(settingId);
  }
}

/** Execute a command by id through the shared registry and record it in recents if successful. */
export async function executeAppCommand(
  id: CommandId | string,
  extraArgs?: Record<string, unknown>
): Promise<CommandResult> {
  ensureAppCommandsWired();
  const commandId = typeof id === "string" ? asCommandId(id) : id;
  const result = await commandRegistry.execute(commandId, () =>
    buildCurrentCommandContext(extraArgs)
  );
  if (result.ok) {
    useCommandStore.getState().recordRecentCommand(commandId);
  }
  return result;
}

let appCommandsWired = false;

/**
 * Wire built-in commands and default app-level handlers once.
 * Safe to call repeatedly (idempotent).
 */
function lastSegment(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/** Parent folders of the active session's left and right inputs, when both have one. */
function activeParentPair(): { left: string; right: string } | null {
  const session = activeSessionOf(useAppStore.getState().navigation);
  return getParentFolderPair(session?.inputs.left?.path, session?.inputs.right?.path);
}

export function ensureAppCommandsWired(): void {
  if (appCommandsWired) return;
  appCommandsWired = true;

  setBuiltinSettingsHandlersGetter(() => ({
    openSettings: (opts) => {
      const activeSess = activeSessionOf(useAppStore.getState().navigation);
      useSettingsStore.getState().openSettings({
        section: opts?.section,
        view: activeSess?.view ?? null,
      });
    },
    resetAll: () => {
      useSettingsStore.getState().resetAll();
    },
  }));

  ensureBuiltinCommandsRegistered(commandRegistry);

  // Wire global confirmation dialog service to our themed modal store
  setConfirmHandler(
    (request) =>
      new Promise<boolean>((resolve) => {
        const prev = useCommandStore.getState().confirmState;
        if (prev) prev.resolve(false);
        useCommandStore.getState().setConfirmState({ request, resolve });
      })
  );

  // Subscribe to registry updates so UI components refresh on late registration / handler bindings
  commandRegistry.subscribe(() => {
    useCommandStore.getState().bumpRegistryRevision();
  });

  // Bind app-level command handlers
  commandRegistry.bindHandler(asCommandId("palette.open"), {
    run: () => {
      useCommandStore.getState().togglePalette();
    },
  });

  commandRegistry.bindHandler(asCommandId("nav.home"), {
    run: () => {
      useAppStore.getState().goHome();
    },
  });

  commandRegistry.bindHandler(asCommandId("nav.back"), {
    run: () => {
      useAppStore.getState().goBack();
    },
  });

  commandRegistry.bindHandler(asCommandId("nav.forward"), {
    run: () => {
      useAppStore.getState().goForward();
    },
  });

  commandRegistry.bindHandler(asCommandId("session.compareParents"), {
    enabled: () => (activeParentPair() ? true : "commands.reason.noParents"),
    run: () => {
      const pair = activeParentPair();
      if (!pair) return;
      useAppStore.getState().openTab(
        createSession(
          {
            left: makeSessionInput("left", pair.left, lastSegment(pair.left), "folder"),
            right: makeSessionInput("right", pair.right, lastSegment(pair.right), "folder"),
          },
          { view: "folder", title: `${lastSegment(pair.left)} ↔ ${lastSegment(pair.right)}` }
        )
      );
    },
  });

  commandRegistry.bindHandler(asCommandId("session.save"), {
    run: () => {
      useAppStore.getState().saveCurrentAsSession();
    },
  });

  commandRegistry.bindHandler(asCommandId("session.toggleLock"), {
    run: () => {
      useAppStore.getState().toggleActiveSessionLock();
    },
  });

  commandRegistry.bindHandler(asCommandId("session.manage"), {
    run: () => {
      useAppStore.getState().setActiveModal("sessions");
    },
  });

  commandRegistry.bindHandler(asCommandId("workspace.manage"), {
    run: () => {
      useAppStore.getState().setActiveModal("workspaces");
    },
  });

  commandRegistry.bindHandler(asCommandId("session.openRecent"), {
    run: (ctx) => {
      const sessionId = typeof ctx.args?.sessionId === "string" ? ctx.args.sessionId : null;
      if (!sessionId) return;
      const app = useAppStore.getState();
      const rec = app.sessions.find((s) => s.id === sessionId);
      if (rec) {
        app.openTab(rec.descriptor, { sessionId: rec.id, title: rec.name });
      }
    },
  });

  commandRegistry.bindHandler(asCommandId("tab.close"), {
    run: () => {
      const app = useAppStore.getState();
      if (app.activeTabId) {
        app.requestCloseTab(app.activeTabId);
      }
    },
  });

  commandRegistry.bindHandler(asCommandId("tab.reopenClosed"), {
    run: () => {
      const app = useAppStore.getState();
      if (app.closedTabs.length > 0) {
        app.reopenClosedTab();
      }
    },
  });

  commandRegistry.bindHandler(asCommandId("tab.next"), {
    run: () => {
      const app = useAppStore.getState();
      if (app.tabs.length > 1) {
        app.cycleTab(1);
      }
    },
  });

  commandRegistry.bindHandler(asCommandId("tab.prev"), {
    run: () => {
      const app = useAppStore.getState();
      if (app.tabs.length > 1) {
        app.cycleTab(-1);
      }
    },
  });

  commandRegistry.bindHandler(asCommandId("tab.pin"), {
    run: () => {
      const app = useAppStore.getState();
      if (app.activeTabId) {
        app.togglePinTab(app.activeTabId);
      }
    },
  });

  commandRegistry.bindHandler(asCommandId("tab.activate"), {
    run: (ctx) => {
      const tabId = typeof ctx.args?.tabId === "string" ? ctx.args.tabId : null;
      if (tabId) {
        useAppStore.getState().activateTab(tabId);
      }
    },
  });

  commandRegistry.bindHandler(asCommandId("view.toggleTheme"), {
    run: () => {
      const settings = useSettingsStore.getState();
      const current = settings.get<string>("appearance.theme");
      const next = current === "dark" ? "light" : "dark";
      settings.set("appearance.theme", next);
      useAppStore.getState().setTheme(next);
    },
  });
}
