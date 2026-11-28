import { useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { ChevronDown, RotateCcw, Sliders } from "lucide-react";
import {
  commandRegistry,
  parseToolbarOverrides,
  resolveToolbarItems,
  serializeToolbarOverrides,
  tc,
  type CommandView,
  type ResolvedToolbarItem,
  type ToolbarLayout,
} from "@/lib/commands";
import {
  buildCurrentCommandContext,
  ensureAppCommandsWired,
  executeAppCommand,
  useCommandStore,
} from "@/stores/commandStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { CommandIcon } from "./CommandIcon";
import { useCommandRegistryRevision, useKeybindingOverrides } from "./hooks";

export interface CommandToolbarProps {
  view: CommandView;
  /** Optional explicit layout override (otherwise uses DEFAULT_TOOLBAR_LAYOUTS[view]). */
  layout?: ToolbarLayout;
  /** Optional custom non-command controls rendered alongside command buttons (e.g. diff counter). */
  extra?: React.ReactNode;
  /** Optional deterministic visible count limit (for tests or compact containers). */
  maxVisible?: number;
  className?: string;
}

/**
 * Registry-driven toolbar with:
 * - `aria-pressed` derived from command `checked` state
 * - `disabled` + `aria-description` / tooltip reason derived from `enabled`
 * - Shortcut hints from the resolved keybinding table
 * - Responsive overflow measurement moving clipped buttons into a reachable chevron menu
 * - Large-button mode driven by `#30` setting `commands.largeButtons`
 * - Right-click menu offering "Customize toolbar…" and "Reset toolbar to default"
 */
export function CommandToolbar({
  view,
  layout,
  extra,
  maxVisible,
  className,
}: CommandToolbarProps) {
  const revision = useCommandRegistryRevision();
  const overrides = useKeybindingOverrides();
  const viewContextPatch = useCommandStore((s) => s.viewContextPatch);
  const globalSettings = useSettingsStore((s) => s.global);

  const largeButtons = useMemo(() => {
    try {
      return useSettingsStore.getState().get<boolean>("commands.largeButtons");
    } catch {
      return false;
    }
  }, [globalSettings]);

  const toolbarOverridesMap = useMemo(() => {
    try {
      return parseToolbarOverrides(
        useSettingsStore.getState().get<string>("commands.toolbarLayouts")
      );
    } catch {
      return {};
    }
  }, [globalSettings]);

  useEffect(() => {
    ensureAppCommandsWired();
  }, []);

  const items = useMemo<ResolvedToolbarItem[]>(() => {
    const ctx = buildCurrentCommandContext();
    return resolveToolbarItems(
      view,
      commandRegistry,
      ctx,
      overrides,
      toolbarOverridesMap[view],
      layout
    );
  }, [view, revision, overrides, viewContextPatch, toolbarOverridesMap, layout]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [measuredLimit, setMeasuredLimit] = useState<number | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [customizeMenu, setCustomizeMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (maxVisible !== undefined) {
      setMeasuredLimit(maxVisible);
      return;
    }
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      setMeasuredLimit(null);
      return;
    }

    const computeLimit = () => {
      const width = el.clientWidth;
      if (width <= 0) {
        setMeasuredLimit(null);
        return;
      }
      const approxItemWidth = largeButtons ? 104 : 84;
      const reservedForOverflow = 48;
      const capacity = Math.max(1, Math.floor((width - reservedForOverflow) / approxItemWidth));
      setMeasuredLimit(capacity < items.length ? capacity : null);
    };

    computeLimit();
    const ro = new ResizeObserver(computeLimit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [items.length, largeButtons, maxVisible]);

  useEffect(() => {
    if (!overflowOpen && !customizeMenu) return;
    const close = () => {
      setOverflowOpen(false);
      setCustomizeMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [overflowOpen, customizeMenu]);

  const effectiveLimit =
    maxVisible !== undefined
      ? Math.min(maxVisible, items.length)
      : measuredLimit !== null && measuredLimit < items.length
        ? measuredLimit
        : items.length;
  const visibleItems = items.slice(0, effectiveLimit);
  const overflowItems = items.slice(effectiveLimit);

  const handleResetToolbar = () => {
    const next = { ...toolbarOverridesMap };
    delete next[view];
    useSettingsStore.getState().set("commands.toolbarLayouts", serializeToolbarOverrides(next));
    setCustomizeMenu(null);
  };

  return (
    <div
      ref={containerRef}
      role="toolbar"
      aria-label={`${view} toolbar`}
      data-testid={`command-toolbar-${view}`}
      onContextMenu={(e) => {
        e.preventDefault();
        setCustomizeMenu({ x: e.clientX, y: e.clientY });
      }}
      className={clsx("flex min-w-0 flex-1 items-center gap-1", className)}
    >
      {visibleItems.map((item, idx) => {
        const showLabel =
          item.showLabel === "always" || (item.showLabel === "auto" && !largeButtons);
        return (
          <div key={item.commandId} className="flex shrink-0 items-center gap-1">
            {item.separatorBefore && idx > 0 && (
              <div className="mx-1 h-5 w-px bg-tc-border" role="separator" />
            )}
            <button
              type="button"
              disabled={!item.enabled}
              aria-pressed={item.checked !== undefined ? item.checked : undefined}
              aria-label={
                item.shortcutScreenReader
                  ? `${item.label} (${item.shortcutScreenReader})`
                  : item.label
              }
              aria-description={item.disabledReason}
              data-testid={`toolbar-cmd-${item.commandId}`}
              title={item.tooltip}
              onClick={() => void executeAppCommand(item.commandId)}
              className={clsx(
                "toolbar-btn flex items-center gap-1.5 rounded-md font-medium transition-colors",
                largeButtons ? "px-3 py-1.5 text-sm" : "px-2 py-1 text-xs",
                item.checked
                  ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/25"
                  : "text-tc-text-muted hover:text-tc-text",
                !item.enabled && "cursor-not-allowed opacity-40"
              )}
            >
              <CommandIcon name={item.icon} size={largeButtons ? 17 : 14} />
              {(showLabel || largeButtons) && item.showLabel !== "never" && (
                <span>{item.label}</span>
              )}
            </button>
          </div>
        );
      })}

      {overflowItems.length > 0 && (
        <div className="relative shrink-0">
          <button
            type="button"
            aria-label={tc("commands.toolbar.overflow", "More toolbar actions")}
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
            data-testid="toolbar-overflow-btn"
            title={tc("commands.toolbar.overflow", "More toolbar actions")}
            onClick={(e) => {
              e.stopPropagation();
              setOverflowOpen((o) => !o);
            }}
            className={clsx(
              "toolbar-btn flex items-center gap-0.5 rounded-md border border-tc-border text-tc-text-muted hover:text-tc-text",
              largeButtons ? "px-2 py-1.5 text-sm" : "px-1.5 py-1 text-xs"
            )}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>

          {overflowOpen && (
            <div
              role="menu"
              data-testid="toolbar-overflow-menu"
              onClick={(e) => e.stopPropagation()}
              className="absolute right-0 top-full z-50 mt-1 min-w-[210px] rounded-lg border border-tc-border bg-tc-panel py-1 text-xs shadow-xl"
            >
              {overflowItems.map((item) => (
                <button
                  key={item.commandId}
                  type="button"
                  role={item.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
                  aria-checked={item.checked}
                  aria-disabled={!item.enabled || undefined}
                  aria-description={item.disabledReason}
                  disabled={!item.enabled}
                  data-testid={`toolbar-overflow-item-${item.commandId}`}
                  title={item.tooltip}
                  onClick={() => {
                    setOverflowOpen(false);
                    void executeAppCommand(item.commandId);
                  }}
                  className={clsx(
                    "flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-tc-bg",
                    item.enabled ? "text-tc-text" : "cursor-not-allowed text-tc-text-muted opacity-55"
                  )}
                >
                  <span className="flex items-center gap-2">
                    <CommandIcon name={item.icon} size={13} />
                    <span>{item.label}</span>
                  </span>
                  {item.shortcutDisplay && (
                    <kbd
                      aria-label={item.shortcutScreenReader}
                      className="font-mono text-[10px] text-tc-text-muted"
                    >
                      {item.shortcutDisplay}
                    </kbd>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {extra && <div className="flex items-center gap-1">{extra}</div>}

      {customizeMenu && (
        <div
          role="menu"
          data-testid="toolbar-customize-menu"
          style={{ left: customizeMenu.x, top: customizeMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 min-w-[190px] rounded-lg border border-tc-border bg-tc-panel py-1 text-xs shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setCustomizeMenu(null);
              useSettingsStore.getState().openSettings({ section: "commands" });
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-tc-text hover:bg-tc-bg"
          >
            <Sliders size={12} aria-hidden="true" />
            {tc("commands.toolbar.customize", "Customize toolbar…")}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={handleResetToolbar}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-tc-text hover:bg-tc-bg"
          >
            <RotateCcw size={12} aria-hidden="true" />
            {tc("commands.toolbar.reset", "Reset toolbar to default")}
          </button>
        </div>
      )}
    </div>
  );
}
