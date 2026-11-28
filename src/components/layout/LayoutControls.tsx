import { clsx } from "clsx";
import {
  LayoutGrid,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelBottom,
  PanelLeft,
  PanelRight,
  RotateCcw,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  getPresetLabel,
  getPresetsForView,
  type LayoutPreset,
  type LayoutViewId,
} from "@/lib/layout";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { resetLayout, useLayoutStore } from "@/stores/layoutStore";

const REGION_ORDER = [
  "commandBar",
  "tabStrip",
  "leftPanel",
  "main",
  "rightPanel",
  "bottomPanel",
  "statusBar",
] as const;

/**
 * `F6` / `Shift+F6` cycles keyboard focus across visible layout regions inside `rootRef`.
 */
export function useF6RegionCycle(rootRef: React.RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key !== "F6" || e.ctrlKey || e.metaKey || e.altKey) return;
      const root = rootRef.current;
      if (!root) return;

      const regions: HTMLElement[] = [];
      for (const name of REGION_ORDER) {
        const el = root.querySelector<HTMLElement>(`[data-layout-region="${name}"]`);
        if (el && el.offsetParent !== null) {
          regions.push(el);
        }
      }
      if (regions.length === 0) return;

      e.preventDefault();
      const activeEl = document.activeElement as HTMLElement | null;
      const currentIdx = regions.findIndex((r) => activeEl && (r === activeEl || r.contains(activeEl)));
      const dir = e.shiftKey ? -1 : 1;
      const nextIdx =
        currentIdx < 0
          ? dir === 1
            ? 0
            : regions.length - 1
          : (currentIdx + dir + regions.length) % regions.length;
      const target = regions[nextIdx];
      const focusable = target.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable) {
        focusable.focus();
      } else {
        if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
        target.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rootRef]);
}

/**
 * App-level layout entry points:
 * - Tracks `lastView` in `layoutStore`
 * - Wires Electron `View` menu actions (`toggle-focus-mode`, `reset-layout`)
 */
export function useLayoutEntryPoints(): void {
  const navigation = useAppStore((s) => s.navigation);
  const activeSession = activeSessionOf(navigation);
  const activeView: LayoutViewId = activeSession ? activeSession.view : "home";

  useEffect(() => {
    useLayoutStore.getState().setLastView(activeView);
  }, [activeView]);

  useEffect(() => {
    const off = window.twincraftDesktop?.onMenuAction?.((action) => {
      const currentSession = activeSessionOf(useAppStore.getState().navigation);
      const currentView: LayoutViewId = currentSession ? currentSession.view : "home";
      if (action === "toggle-focus-mode") {
        useLayoutStore.getState().toggleFocusMode(currentView);
      } else if (action === "reset-layout") {
        resetLayout(currentView, currentSession?.id);
      }
    });
    return () => {
      off?.();
    };
  }, []);
}

export interface LayoutMenuProps {
  view: LayoutViewId;
  sessionId?: string;
  activePreset: LayoutPreset;
  autoSwitchedReason?: string | null;
  focusMode: boolean;
  hasLeftPanel?: boolean;
  hasRightPanel?: boolean;
  hasBottomPanel?: boolean;
  leftPanelOpen?: boolean;
  rightPanelOpen?: boolean;
  bottomPanelOpen?: boolean;
  onSelectPreset: (preset: LayoutPreset) => void;
  onToggleLeftPanel?: (byKeyboard: boolean) => void;
  onToggleRightPanel?: (byKeyboard: boolean) => void;
  onToggleBottomPanel?: (byKeyboard: boolean) => void;
  onToggleFocusMode: () => void;
  onResetLayout: () => void;
}

/**
 * Compact layout popover in the shell top bar for switching presets, toggling panel slots,
 * entering Focus Mode, and resetting layout (does not duplicate the #31 command palette).
 */
export function LayoutMenuButton({
  view,
  activePreset,
  autoSwitchedReason,
  focusMode,
  hasLeftPanel,
  hasRightPanel,
  hasBottomPanel,
  leftPanelOpen,
  rightPanelOpen,
  bottomPanelOpen,
  onSelectPreset,
  onToggleLeftPanel,
  onToggleRightPanel,
  onToggleBottomPanel,
  onToggleFocusMode,
  onResetLayout,
}: LayoutMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const presets = getPresetsForView(view);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="app-no-drag relative flex items-center gap-0.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Workspace layout options"
        data-testid="shell-layout-menu-btn"
        title="Workspace layout & presets"
        className={clsx(
          "toolbar-btn rounded-md p-1.5 text-tc-text-muted hover:text-tc-text",
          open && "bg-tc-blue/10 text-tc-blue"
        )}
      >
        <LayoutGrid size={16} />
      </button>
      <button
        type="button"
        onClick={onToggleFocusMode}
        aria-pressed={focusMode}
        aria-label={focusMode ? "Exit Focus Mode" : "Enter Focus Mode"}
        data-testid="shell-focus-mode-btn"
        title="Focus Mode (Ctrl/Cmd+Alt+Z)"
        className={clsx(
          "toolbar-btn rounded-md p-1.5 text-tc-text-muted hover:text-tc-text",
          focusMode && "bg-tc-blue/10 text-tc-blue"
        )}
      >
        {focusMode ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Workspace layout menu"
          data-testid="shell-layout-menu"
          className="absolute right-0 top-full z-40 mt-1 w-56 rounded-lg border border-tc-border bg-tc-panel p-1.5 text-xs text-tc-text shadow-xl"
        >
          {presets.length > 1 && (
            <>
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-tc-text-muted">
                Layout Preset
              </div>
              {presets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  role="menuitemradio"
                  aria-checked={activePreset === preset}
                  data-testid={`layout-preset-${preset}`}
                  onClick={() => {
                    onSelectPreset(preset);
                    setOpen(false);
                  }}
                  className={clsx(
                    "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-tc-bg",
                    activePreset === preset && "bg-tc-blue/10 font-medium text-tc-blue"
                  )}
                >
                  <span>{getPresetLabel(preset)}</span>
                  {activePreset === preset && <span aria-hidden="true">✓</span>}
                </button>
              ))}
              {autoSwitchedReason && (
                <p
                  data-testid="layout-auto-reason"
                  className="px-2 py-1 text-[11px] text-tc-text-muted"
                >
                  {autoSwitchedReason}
                </p>
              )}
              <div className="my-1 border-t border-tc-border" />
            </>
          )}

          {(hasLeftPanel || hasRightPanel || hasBottomPanel) && (
            <>
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-tc-text-muted">
                Panels
              </div>
              {hasLeftPanel && onToggleLeftPanel && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={Boolean(leftPanelOpen)}
                  data-testid="layout-toggle-left-panel"
                  onClick={(e) => {
                    onToggleLeftPanel(e.detail === 0);
                    setOpen(false);
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-tc-bg"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <PanelLeft size={13} /> Left Panel
                  </span>
                  {leftPanelOpen && <span aria-hidden="true">✓</span>}
                </button>
              )}
              {hasRightPanel && onToggleRightPanel && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={Boolean(rightPanelOpen)}
                  data-testid="layout-toggle-right-panel"
                  onClick={(e) => {
                    onToggleRightPanel(e.detail === 0);
                    setOpen(false);
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-tc-bg"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <PanelRight size={13} /> Right Panel
                  </span>
                  {rightPanelOpen && <span aria-hidden="true">✓</span>}
                </button>
              )}
              {hasBottomPanel && onToggleBottomPanel && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={Boolean(bottomPanelOpen)}
                  data-testid="layout-toggle-bottom-panel"
                  onClick={(e) => {
                    onToggleBottomPanel(e.detail === 0);
                    setOpen(false);
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-tc-bg"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <PanelBottom size={13} /> Bottom Panel
                  </span>
                  {bottomPanelOpen && <span aria-hidden="true">✓</span>}
                </button>
              )}
              <div className="my-1 border-t border-tc-border" />
            </>
          )}

          <button
            type="button"
            role="menuitem"
            data-testid="layout-menu-focus-mode"
            onClick={() => {
              onToggleFocusMode();
              setOpen(false);
            }}
            className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-tc-bg"
          >
            <span className="inline-flex items-center gap-1.5">
              <Maximize2 size={13} /> {focusMode ? "Exit Focus Mode" : "Focus Mode"}
            </span>
            <span className="text-[10px] text-tc-text-muted">Esc</span>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="layout-reset-btn"
            onClick={() => {
              onResetLayout();
              setOpen(false);
            }}
            className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-tc-text hover:bg-tc-bg"
          >
            <RotateCcw size={13} /> Reset Layout
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Floating restore affordance rendered in Focus Mode so the user is never trapped
 * without a visible way to restore chrome.
 */
export function FocusModeRestoreBar({ onExit }: { onExit: () => void }) {
  return (
    <div
      data-testid="focus-mode-restore-bar"
      className="pointer-events-auto absolute right-3 top-2 z-40 flex items-center gap-1.5 rounded-full border border-tc-border bg-tc-panel/90 px-2.5 py-1 text-xs text-tc-text shadow-lg backdrop-blur-sm"
    >
      <button
        type="button"
        onClick={onExit}
        data-testid="exit-focus-mode-btn"
        aria-label="Exit Focus Mode"
        className="inline-flex items-center gap-1 font-medium text-tc-blue hover:underline"
      >
        <Minimize2 size={12} /> Exit Focus Mode (Esc)
      </button>
    </div>
  );
}

/**
 * Responsive toolbar wrapper:
 * - At normal widths (>= 900 px), renders toolbar items inline as before.
 * - Below 900 px (`narrow`), collapses overflowing controls behind a single toggle button
 *   so chrome never creates horizontal page scroll.
 */
export function ResponsiveToolbar({
  narrow,
  children,
}: {
  narrow: boolean;
  children: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!narrow) {
    return (
      <div
        data-testid="shell-toolbar"
        className="relative z-20 flex flex-wrap items-center gap-1 border-b border-tc-border bg-tc-panel/50 px-3 py-1 backdrop-blur-sm"
      >
        {children}
      </div>
    );
  }

  return (
    <div
      data-testid="shell-toolbar"
      data-narrow="true"
      className="relative z-20 border-b border-tc-border bg-tc-panel/50 px-2 py-1 backdrop-blur-sm"
    >
      <div className="flex items-center justify-between gap-1">
        <div
          className={clsx(
            "flex min-w-0 flex-1 items-center gap-1",
            expanded ? "flex-wrap" : "overflow-hidden max-h-8"
          )}
        >
          {children}
        </div>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={expanded ? "Collapse toolbar overflow" : "Show more toolbar actions"}
          data-testid="toolbar-overflow-btn"
          className={clsx(
            "toolbar-btn shrink-0 rounded-md border border-tc-border px-1.5 py-1 text-xs text-tc-text-muted hover:text-tc-text",
            expanded && "bg-tc-blue/10 text-tc-blue border-tc-blue/30"
          )}
        >
          <MoreHorizontal size={14} />
        </button>
      </div>
    </div>
  );
}
