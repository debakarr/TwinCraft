import { useEffect } from "react";
import {
  asCommandId,
  buildMenuModel,
  commandRegistry,
  resolveKeybindingDispatch,
} from "@/lib/commands";
import { useLocale } from "@/lib/i18n";
import { deriveSessionName } from "@/lib/sessions";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import {
  buildCurrentCommandContext,
  ensureAppCommandsWired,
  executeAppCommand,
  getEffectiveKeybindingOverrides,
  useCommandStore,
} from "@/stores/commandStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { CommandPalette } from "./CommandPalette";
import { ConfirmDialog } from "./ConfirmDialog";
import { useCommandRegistryRevision, useKeybindingOverrides } from "./hooks";

function isTextInputElement(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return Boolean(
    el.tagName === "TEXTAREA" ||
      el.tagName === "INPUT" ||
      el.tagName === "SELECT" ||
      el.isContentEditable
  );
}

const LEGACY_MENU_ACTION_TO_COMMAND: Readonly<Record<string, string>> = {
  find: "search.find",
  goto: "search.goto",
  "compare-clipboard": "file.compareClipboard",
  "open-settings": "settings.open",
};

/**
 * Mounted once at the root of `App.tsx`.
 *
 * - Installs the single global keyboard shortcut dispatcher backed by `commandRegistry`.
 * - Bridges Electron preload `onMenuAction` and `onMenuCommand` directly into `commandRegistry`.
 * - Syncs the serialized platform `MenuBarModel` to Electron main process whenever context or registry changes.
 * - Renders `<CommandPalette />` and `<ConfirmDialog />`.
 */
export function CommandRuntime() {
  const revision = useCommandRegistryRevision();
  const overrides = useKeybindingOverrides();
  const { locale } = useLocale();
  const viewContextPatch = useCommandStore((s) => s.viewContextPatch);
  const navigation = useAppStore((s) => s.navigation);
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const sessions = useAppStore((s) => s.sessions);

  // Wire built-in commands & global keyboard / Electron menu listeners once
  useEffect(() => {
    ensureAppCommandsWired();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;

      const cmdState = useCommandStore.getState();
      const settingsState = useSettingsStore.getState();
      const appState = useAppStore.getState();

      // Do not fire app shortcuts while modal dialogs or confirmation prompts are active
      if (
        cmdState.confirmState ||
        settingsState.dialogOpen ||
        appState.activeModal ||
        appState.pendingDirtyClose
      ) {
        return;
      }

      // While palette is open, only allow palette toggle shortcut or let palette handle keys
      if (cmdState.paletteOpen) {
        return;
      }

      const ctx = buildCurrentCommandContext();
      const currentOverrides = getEffectiveKeybindingOverrides();
      const textInputFocused = isTextInputElement(e.target);

      // Preserve Cmd/Ctrl+1..9 tab jump shortcut from TabBar
      const mod = e.metaKey || e.ctrlKey;
      if (
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        e.key >= "1" &&
        e.key <= "9" &&
        appState.tabs.length > 0
      ) {
        e.preventDefault();
        appState.activateTabByIndex(Number(e.key));
        return;
      }

      // Avoid hijacking Space/Enter when focus is on a button or link
      const targetEl = e.target as HTMLElement | null;
      const isInteractiveButton =
        targetEl?.tagName === "BUTTON" || targetEl?.tagName === "A";
      if (isInteractiveButton && !mod && !e.altKey && (e.key === " " || e.key === "Enter")) {
        return;
      }

      const matched = resolveKeybindingDispatch(
        e,
        ctx,
        commandRegistry.list(),
        currentOverrides,
        {
          textInputFocused,
          isVisible: (cmd, c) => commandRegistry.isVisible(cmd.id, c),
          isEnabled: (cmd, c) => commandRegistry.getEnabledState(cmd.id, c) === true,
        }
      );

      if (!matched) return;

      e.preventDefault();
      e.stopPropagation();
      void executeAppCommand(matched.id);
    };

    // Capture phase ensures global command dispatch takes precedence cleanly over stale listeners
    // while still respecting `defaultPrevented` for modal/local handlers that ran earlier.
    window.addEventListener("keydown", onKeyDown);

    const offMenuAction = window.twincraftDesktop?.onMenuAction?.((action) => {
      const mapped = LEGACY_MENU_ACTION_TO_COMMAND[action];
      if (mapped) {
        void executeAppCommand(asCommandId(mapped));
      }
    });

    const offMenuCommand = window.twincraftDesktop?.onMenuCommand?.((payload) => {
      if (payload && typeof payload.commandId === "string") {
        void executeAppCommand(asCommandId(payload.commandId), payload.args);
      }
    });

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      offMenuAction?.();
      offMenuCommand?.();
    };
  }, []);

  // Push live MenuBarModel to Electron main process whenever context, registry, or overrides change
  useEffect(() => {
    const syncMenu = window.twincraftDesktop?.syncMenu;
    if (!syncMenu) return;

    const ctx = buildCurrentCommandContext();
    const model = buildMenuModel(commandRegistry, ctx, overrides, {
      recentSessions: sessions.slice(0, 8).map((s) => ({
        id: s.id,
        label: s.name || deriveSessionName(s.descriptor),
      })),
      openTabs: tabs.map((t) => {
        const desc = t.navigation ? activeSessionOf(t.navigation) : null;
        return {
          id: t.id,
          label: t.title ?? (desc ? deriveSessionName(desc) : "Session"),
          active: t.id === activeTabId,
          dirty: t.dirty,
        };
      }),
    });
    syncMenu(model);
  }, [revision, overrides, viewContextPatch, navigation, tabs, activeTabId, sessions, locale]);

  return (
    <>
      <CommandPalette />
      <ConfirmDialog />
    </>
  );
}
