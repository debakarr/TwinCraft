import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { getView, type ViewKind } from "@/lib/views";
import { LOCKED_TOOLTIP } from "@/lib/sessions";
import {
  BOTTOM_PANEL_DEFAULT,
  getEffectivePreset,
  getResponsiveMode,
  SIDE_PANEL_DEFAULT,
  type BottomPanelTab,
  type LayoutViewId,
  type PanelSlotConfig,
} from "@/lib/layout";
import { useLayoutStore, useViewLayout } from "@/stores/layoutStore";
import {
  FocusModeRestoreBar,
  LayoutMenuButton,
  PanelSlot,
  ResponsiveToolbar,
  useElementSize,
  useF6RegionCycle,
} from "@/components/layout";
import { ViewIcon } from "@/components/ViewIcon";
import { PathPicker } from "@/components/PathPicker";
import { TabBar } from "@/components/TabBar";
import { ThemeToggle } from "@/components/ThemeToggle";
import { isMac } from "@/lib/platform";
import { useWorkerPoolStatus, type JobProgress } from "@/lib/jobs";
import {
  Home as HomeIcon,
  RefreshCw,
  ArrowLeft,
  ArrowRight,
  ArrowLeftRight,
  Command,
  FileOutput,
  FilePlus2,
  Info,
  Lock,
  Settings,
  TriangleAlert,
  X,
} from "lucide-react";
import { CommandMenuBar, CommandToolbar, useCommandHandlers } from "@/components/commands";
import { ActivityBadge } from "@/components/feedback";
import type { CommandView } from "@/lib/commands";
import { executeAppCommand } from "@/stores/commandStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { formatPercent, useT } from "@/lib/i18n";
import { clsx } from "clsx";
import { useCallback, useEffect, useId, useRef, useState } from "react";

interface ComparisonShellProps {
  type: ViewKind;
  /** Optional session ID for per-session layout persistence (defaults to active session). */
  sessionId?: string;
  /** Optional layout view key override (defaults to `type`). */
  layoutView?: LayoutViewId;
  leftPath?: string;
  rightPath?: string;
  onLeftPathChange?: (v: string) => void;
  onRightPathChange?: (v: string) => void;
  /** Optional custom swap-sides handler; defaults to swapping Left and Right pickers + active session inputs. */
  onSwapSides?: () => void;
  onRefresh?: () => void;
  /** Optional custom command bar slot replacing the default top bar. */
  commandBar?: React.ReactNode;
  toolbar?: React.ReactNode;
  /** Optional command-registry toolbar view id (rendered via `<CommandToolbar />`). */
  toolbarView?: CommandView;
  basePath?: string;
  onBasePathChange?: (v: string) => void;
  /** Extra buttons rendered between the Left and Right pickers (e.g. full-file transfer arrows). */
  centerActions?: React.ReactNode;
  /** Optional left dockable/collapsible side panel slot. */
  leftPanel?: PanelSlotConfig;
  /** Optional right dockable/collapsible side panel slot. */
  rightPanel?: PanelSlotConfig;
  /** Optional bottom dockable/collapsible panel slot. */
  bottomPanel?: PanelSlotConfig;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** Alias for `footer` (status bar slot). */
  statusBar?: React.ReactNode;
  /** Show the top-bar layout preset / focus-mode / reset menu (default true). */
  showLayoutControls?: boolean;
  /** Optional hook invoked when Reset Layout is triggered from the shell. */
  onResetLayout?: () => void;
  loading?: boolean;
  readOnly?: boolean;
  /** Visible only for long-running jobs (> 200 ms). */
  progress?: JobProgress | null;
  /** Cancel the active comparison job. */
  onCancel?: () => void;
  /** True when the visible comparison result is stale after cancellation. */
  stale?: boolean;
  /** Called before Home/Back/Forward; return false to stay (e.g. unsaved changes). */
  confirmLeave?: () => boolean;
}

export function ComparisonShell({
  type,
  sessionId,
  layoutView,
  leftPath,
  rightPath,
  onLeftPathChange,
  onRightPathChange,
  onSwapSides,
  onRefresh,
  commandBar,
  toolbar,
  toolbarView,
  basePath,
  onBasePathChange,
  centerActions,
  leftPanel,
  rightPanel,
  bottomPanel,
  children,
  footer,
  statusBar,
  showLayoutControls = true,
  onResetLayout,
  loading,
  readOnly,
  progress,
  onCancel,
  stale,
  confirmLeave,
}: ComparisonShellProps) {
  const tr = useT();
  const { goHome, goBack, goForward, navigation, tabs } = useAppStore();
  const workerStatus = useWorkerPoolStatus();
  const [dismissedCrashNotice, setDismissedCrashNotice] = useState(false);
  const [panelFocusTokens, setPanelFocusTokens] = useState({ left: 0, right: 0, bottom: 0 });
  const shellRef = useRef<HTMLDivElement>(null);
  const shellSize = useElementSize(shellRef);

  const effectiveView: LayoutViewId = layoutView ?? type;
  const effectiveSessionId = sessionId ?? activeSessionOf(navigation)?.id;
  const layout = useViewLayout(effectiveView, effectiveSessionId, shellSize);
  const responsiveMode = getResponsiveMode(shellSize.width);
  const isNarrow = responsiveMode !== "normal";
  const isCompact = responsiveMode === "compact";
  const effectivePresetInfo = getEffectivePreset(layout, shellSize.width);

  const setPreset = useLayoutStore((s) => s.setPreset);
  const setRegionState = useLayoutStore((s) => s.setRegionState);
  const toggleRegion = useLayoutStore((s) => s.toggleRegion);
  const toggleRegionCollapsed = useLayoutStore((s) => s.toggleRegionCollapsed);
  const setBottomTab = useLayoutStore((s) => s.setBottomTab);
  const setSidePanelTab = useLayoutStore((s) => s.setSidePanelTab);
  const setFocusMode = useLayoutStore((s) => s.setFocusMode);
  const toggleFocusMode = useLayoutStore((s) => s.toggleFocusMode);
  const resetLayoutStore = useLayoutStore((s) => s.resetLayout);

  useF6RegionCycle(shellRef);

  const viewDef = getView(type, { includeDisabled: true });
  const label = viewDef?.label ?? type;
  const iconName = viewDef?.icon ?? "FileText";
  const color = viewDef?.color ?? "text-bc-blue";
  const isFolder = type === "folder" || type === "folder-merge" || type === "sync";
  const pickerType = isFolder ? "folder" : "file";
  const statusContent = statusBar ?? footer;

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.max(0, Math.round((progress.done / progress.total) * 100)))
      : 0;

  const showWorkerBanner =
    workerStatus.fallbackReason !== null ||
    (workerStatus.crashCount > 0 && !dismissedCrashNotice);

  const handleHome = useCallback(() => {
    goHome();
  }, [goHome]);

  const handleBack = useCallback(() => {
    if (confirmLeave && !confirmLeave()) return;
    goBack();
  }, [goBack, confirmLeave]);

  const handleForward = useCallback(() => {
    if (confirmLeave && !confirmLeave()) return;
    goForward();
  }, [goForward, confirmLeave]);

  const handleResetLayout = useCallback(() => {
    resetLayoutStore(effectiveView, effectiveSessionId);
    onResetLayout?.();
  }, [effectiveSessionId, effectiveView, onResetLayout, resetLayoutStore]);

  const canSwapSides = Boolean(onSwapSides || (onLeftPathChange && onRightPathChange));
  const [swapSpin, setSwapSpin] = useState(false);

  const handleSwapSides = useCallback(() => {
    if (!canSwapSides) return;
    if (onSwapSides) {
      onSwapSides();
    } else if (onLeftPathChange && onRightPathChange) {
      const prevLeft = leftPath ?? "";
      const prevRight = rightPath ?? "";
      if (!prevLeft && !prevRight) return;
      const active = activeSessionOf(useAppStore.getState().navigation);
      onLeftPathChange(prevRight);
      onRightPathChange(prevLeft);
      if (active) {
        const nextInputs = { ...active.inputs };
        if (active.inputs.right) {
          nextInputs.left = { ...active.inputs.right, slot: "left" };
        } else {
          delete nextInputs.left;
        }
        if (active.inputs.left) {
          nextInputs.right = { ...active.inputs.left, slot: "right" };
        } else {
          delete nextInputs.right;
        }
        useAppStore.getState().updateActiveSession({ inputs: nextInputs });
      }
    }
    const reducedSetting = useSettingsStore.getState().get("appearance.reducedMotion");
    const reduced =
      reducedSetting === "on" ||
      (reducedSetting === "system" &&
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    if (!reduced) {
      setSwapSpin(true);
      setTimeout(() => setSwapSpin(false), 180);
    }
  }, [canSwapSides, leftPath, onLeftPathChange, onRightPathChange, onSwapSides, rightPath]);

  const handleOpenFileInfo = useCallback(() => {
    const active = activeSessionOf(useAppStore.getState().navigation);
    const l = leftPath || active?.inputs.left?.path || null;
    const r = rightPath || active?.inputs.right?.path || null;
    if (!l && !r) return;
    useLauncherStore.getState().openFileInfo(l, r);
  }, [leftPath, rightPath]);

  const canGoBack = navigation.index > 0;
  const canGoForward = navigation.index >= 0 && navigation.index < navigation.stack.length - 1;
  const mac = isMac();

  useCommandHandlers(
    {
      "nav.back": {
        enabled: () => (canGoBack ? true : "commands.reason.cannotGoBack"),
        run: handleBack,
      },
      "nav.forward": {
        enabled: () => (canGoForward ? true : "commands.reason.cannotGoForward"),
        run: handleForward,
      },
      "nav.home": {
        run: handleHome,
      },
      ...(onRefresh
        ? {
            "session.refresh": {
              enabled: () => (loading ? "commands.reason.jobRunning" : true),
              run: onRefresh,
            },
          }
        : {}),
    },
    { priority: 5 }
  );

  // Focus mode toggle (Mod+Alt+Z) and Escape exit from #37 workspace layout.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "z" &&
        !e.defaultPrevented
      ) {
        e.preventDefault();
        toggleFocusMode(effectiveView);
      } else if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "s" &&
        canSwapSides &&
        !e.defaultPrevented &&
        !document.querySelector('[role="dialog"]')
      ) {
        e.preventDefault();
        handleSwapSides();
      } else if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        layout.focusMode &&
        !document.querySelector('[role="dialog"]')
      ) {
        e.preventDefault();
        setFocusMode(effectiveView, false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canSwapSides, effectiveView, handleSwapSides, layout.focusMode, setFocusMode, toggleFocusMode]);

  const leftVisible = leftPanel
    ? leftPanel.open !== undefined
      ? leftPanel.open
      : layout.regions.leftPanel.visible
    : false;
  const rightVisible = rightPanel
    ? rightPanel.open !== undefined
      ? rightPanel.open
      : layout.regions.rightPanel.visible
    : false;
  const bottomVisible = bottomPanel
    ? bottomPanel.open !== undefined
      ? bottomPanel.open
      : layout.regions.bottomPanel.visible
    : false;

  const statusVisible = layout.regions.statusBar.visible;

  return (
    <div
      ref={shellRef}
      data-responsive-mode={responsiveMode}
      data-focus-mode={layout.focusMode ? "true" : undefined}
      data-layout-preset={effectivePresetInfo.preset}
      className="relative flex flex-col h-full bg-bc-bg text-bc-text overflow-x-hidden"
    >
      <div className="skip-links">
        <a href="#shell-main" onClick={(e) => skipTo(e, "shell-main")}>
          {tr("a11y.skip.content")}
        </a>
        <a href="#shell-status" onClick={(e) => skipTo(e, "shell-status")}>
          {tr("a11y.skip.status")}
        </a>
      </div>
      {layout.focusMode && (
        <FocusModeRestoreBar onExit={() => setFocusMode(effectiveView, false)} />
      )}

      {/* Command bar — drag region. NOTE: no backdrop-filter here — it breaks
          -webkit-app-region: drag hit-testing in Electron. */}
      {!layout.focusMode && layout.regions.commandBar.visible && (
        <div data-layout-region="commandBar">
          {commandBar ?? (
            <div
              className={clsx(
                "app-drag flex flex-wrap items-center gap-2 border-b border-bc-border bg-bc-panel px-3 py-1.5 select-none",
                mac && "ps-[76px]",
                isCompact && "px-2 gap-1.5"
              )}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <CommandMenuBar />
                {canGoBack && (
                  <button
                    onClick={handleBack}
                    className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
                    title={tr("shell.nav.backTitle", { shortcut: "Alt+←" })}
                    aria-label={tr("shell.nav.backTitle", { shortcut: "Alt+←" })}
                  >
                    <ArrowLeft size={16} className="rtl-flip" />
                  </button>
                )}
                {canGoForward && (
                  <button
                    onClick={handleForward}
                    className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
                    title={tr("shell.nav.forwardTitle", { shortcut: "Alt+→" })}
                    aria-label={tr("shell.nav.forwardTitle", { shortcut: "Alt+→" })}
                  >
                    <ArrowRight size={16} className="rtl-flip" />
                  </button>
                )}
                <button
                  onClick={handleHome}
                  className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted"
                  title={tr("shell.nav.home")}
                  aria-label={tr("shell.nav.home")}
                >
                  <HomeIcon size={16} />
                </button>
                <div className="flex items-center gap-1.5 rounded-full border border-bc-border bg-bc-panel px-2.5 py-0.5 shadow-sm">
                  <ViewIcon name={iconName} size={14} className={color} />
                  <span className="truncate text-xs font-semibold tracking-tight">{label}</span>
                  {readOnly && (
                    <span
                      data-testid="locked-session-badge"
                      className="ms-0.5 inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700 dark:text-amber-300"
                      title={LOCKED_TOOLTIP}
                    >
                      <Lock size={10} /> {tr("shell.badge.locked")}
                    </span>
                  )}
                </div>
              </div>

              {!isCompact && <div className="h-4 w-px bg-bc-border" />}

              <div
                className={clsx(
                  "app-no-drag flex min-w-0 gap-2",
                  isCompact ? "order-last w-full flex-col gap-1.5" : "flex-1"
                )}
              >
                {onLeftPathChange && (
                  <PathPicker
                    label={tr("common.side.left")}
                    value={leftPath ?? ""}
                    onChange={onLeftPathChange}
                    type={pickerType}
                  />
                )}
                {onBasePathChange && (
                  <PathPicker
                    label={tr("common.side.base")}
                    value={basePath ?? ""}
                    onChange={onBasePathChange}
                    type={pickerType}
                  />
                )}
                {(canSwapSides || centerActions) && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    {canSwapSides && (
                      <button
                        type="button"
                        data-testid="shell-swap-sides-btn"
                        onClick={handleSwapSides}
                        disabled={!leftPath && !rightPath}
                        aria-label={tr("shell.action.swapSidesAria")}
                        title={tr("shell.action.swapSidesTitle", { shortcut: "Alt+S" })}
                        className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ArrowLeftRight
                          size={15}
                          className={clsx(swapSpin && "transition-transform duration-150 rotate-180")}
                        />
                      </button>
                    )}
                    {centerActions}
                  </div>
                )}
                {onRightPathChange && (
                  <PathPicker
                    label={tr("common.side.right")}
                    value={rightPath ?? ""}
                    onChange={onRightPathChange}
                    type={pickerType}
                  />
                )}
              </div>

              <div className="app-no-drag ms-auto flex shrink-0 items-center gap-0.5">
                {!statusVisible && progress && (
                  <span
                    data-testid="topbar-activity-badge"
                    className="me-1 rounded bg-bc-blue/10 px-1.5 py-0.5 text-[11px] font-mono text-bc-blue tabular-nums"
                  >
                    {formatPercent(progressPct / 100)}
                  </span>
                )}
                {!statusVisible && !progress && stale && (
                  <span
                    data-testid="topbar-stale-badge"
                    className="me-1 rounded border border-amber-400/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                  >
                    {tr("shell.badge.stale")}
                  </span>
                )}
                {(leftPath || rightPath) && (
                  <button
                    type="button"
                    data-testid="shell-file-info-btn"
                    onClick={handleOpenFileInfo}
                    aria-label={tr("shell.action.fileInfo")}
                    title={tr("shell.action.fileInfoTitle", { shortcut: "Cmd/Ctrl+I" })}
                    className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
                  >
                    <Info size={16} />
                  </button>
                )}
                <button
                  type="button"
                  data-testid="shell-report-btn"
                  onClick={() => void executeAppCommand("file.exportReport")}
                  aria-label={tr("shell.action.report")}
                  title={tr("shell.action.reportTitle", {
                    shortcut: mac ? "⌘⇧E" : "Ctrl+Shift+E",
                  })}
                  className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
                >
                  <FileOutput size={16} />
                </button>
                <button
                  type="button"
                  data-testid="shell-new-compare-btn"
                  onClick={() => useLauncherStore.getState().openCompareDialog()}
                  aria-label={tr("shell.action.newComparison")}
                  title={tr("home.topBar.compareTitle", { shortcut: "Cmd/Ctrl+N" })}
                  className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
                >
                  <FilePlus2 size={16} />
                </button>
                {!statusVisible && <ActivityBadge compact className="mr-0.5" />}
                {onRefresh && (
                  <button
                    onClick={onRefresh}
                    disabled={loading}
                    className="toolbar-btn rounded-md p-1.5 text-bc-text-muted disabled:opacity-50"
                    title={tr("shell.action.refresh")}
                    aria-label={tr("shell.action.refresh")}
                  >
                    <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
                  </button>
                )}
                {showLayoutControls && (
                  <LayoutMenuButton
                    view={effectiveView}
                    sessionId={effectiveSessionId}
                    activePreset={effectivePresetInfo.preset}
                    autoSwitchedReason={effectivePresetInfo.reason}
                    focusMode={layout.focusMode}
                    hasLeftPanel={Boolean(leftPanel)}
                    hasRightPanel={Boolean(rightPanel)}
                    hasBottomPanel={Boolean(bottomPanel)}
                    leftPanelOpen={leftVisible}
                    rightPanelOpen={rightVisible}
                    bottomPanelOpen={bottomVisible}
                    onSelectPreset={(preset) => setPreset(effectiveView, preset, effectiveSessionId)}
                    onToggleLeftPanel={(byKb) => {
                      if (!leftVisible && byKb) {
                        setPanelFocusTokens((t) => ({ ...t, left: t.left + 1 }));
                      }
                      toggleRegion(effectiveView, "leftPanel", effectiveSessionId);
                    }}
                    onToggleRightPanel={(byKb) => {
                      if (!rightVisible && byKb) {
                        setPanelFocusTokens((t) => ({ ...t, right: t.right + 1 }));
                      }
                      toggleRegion(effectiveView, "rightPanel", effectiveSessionId);
                    }}
                    onToggleBottomPanel={(byKb) => {
                      if (!bottomVisible && byKb) {
                        setPanelFocusTokens((t) => ({ ...t, bottom: t.bottom + 1 }));
                      }
                      toggleRegion(effectiveView, "bottomPanel", effectiveSessionId);
                    }}
                    onToggleFocusMode={() => toggleFocusMode(effectiveView)}
                    onResetLayout={handleResetLayout}
                  />
                )}
                <button
                  type="button"
                  onClick={() => void executeAppCommand("palette.open")}
                  data-testid="shell-palette-btn"
                  aria-label={tr("home.topBar.commandPaletteAria")}
                  title={tr("home.topBar.commandPaletteTitle", {
                    shortcut: mac ? "⌘⇧P" : "Ctrl+Shift+P",
                  })}
                  className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
                >
                  <Command size={16} />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    useSettingsStore.getState().openSettings({ view: type, scope: "session" })
                  }
                  data-testid="shell-settings-btn"
                  aria-label={tr("common.action.openSettings")}
                  title={tr("home.topBar.settingsTitle", { shortcut: "Cmd/Ctrl+," })}
                  className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
                >
                  <Settings size={16} />
                </button>
                <ThemeToggle size={16} />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab strip below title bar */}
      {!layout.focusMode && tabs.length > 0 && layout.regions.tabStrip.visible && (
        <div
          data-layout-region="tabStrip"
          style={{ minHeight: layout.regions.tabStrip.size }}
          className="shrink-0"
        >
          <TabBar />
        </div>
      )}

      {/* Toolbar */}
      {!layout.focusMode && (toolbar || toolbarView) && (
        <ResponsiveToolbar narrow={isNarrow}>
          {toolbarView ? <CommandToolbar view={toolbarView} extra={toolbar} /> : toolbar}
        </ResponsiveToolbar>
      )}

      {/* Worker fallback / recovery banner */}
      {showWorkerBanner && (
        <div
          role="status"
          data-testid="worker-status-banner"
          className="flex items-center justify-between gap-2 border-b border-amber-300/60 bg-amber-50 px-4 py-1.5 text-xs text-amber-900 dark:border-amber-700/40 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <span className="flex items-center gap-2">
            <TriangleAlert size={14} className="shrink-0" />
            {workerStatus.fallbackReason ?? tr("shell.worker.restarted")}
          </span>
          {workerStatus.fallbackReason === null && (
            <button
              onClick={() => setDismissedCrashNotice(true)}
              aria-label={tr("shell.worker.dismissNotice")}
              className="rounded p-0.5 hover:bg-amber-200/50 dark:hover:bg-amber-800/40"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* Workspace body: left panel + (main + bottom panel) + right panel */}
      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        {!layout.focusMode && leftPanel && (
          <PanelSlot
            side="left"
            config={{
              ...leftPanel,
              activeTabId: leftPanel.activeTabId ?? layout.leftPanelTab,
            }}
            visible={leftVisible}
            collapsed={layout.regions.leftPanel.collapsed}
            size={layout.regions.leftPanel.size}
            min={layout.regions.leftPanel.min}
            max={layout.regions.leftPanel.max}
            defaultSize={SIDE_PANEL_DEFAULT}
            overlay={isNarrow}
            focusToken={panelFocusTokens.left}
            onSizeChange={() => {}}
            onSizeCommit={(next) =>
              setRegionState(effectiveView, "leftPanel", { size: next }, effectiveSessionId)
            }
            onToggleCollapsed={() =>
              toggleRegionCollapsed(effectiveView, "leftPanel", effectiveSessionId)
            }
            onClose={() => {
              if (leftPanel.onClose) leftPanel.onClose();
              else setRegionState(effectiveView, "leftPanel", { visible: false }, effectiveSessionId);
            }}
            onSelectTab={(tabId) => {
              if (leftPanel.onTabChange) leftPanel.onTabChange(tabId);
              setSidePanelTab(effectiveView, "leftPanel", tabId, effectiveSessionId);
            }}
          />
        )}

        <div className="flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden">
          {/* Main comparison content (never unmounted when panels toggle so scroll persists) */}
          <div id="shell-main" tabIndex={-1} data-layout-region="main" className="relative flex-1 min-h-0 overflow-hidden outline-none">
            {children}
          </div>

          {!layout.focusMode && bottomPanel && (
            <PanelSlot
              side="bottom"
              config={{
                ...bottomPanel,
                activeTabId: bottomPanel.activeTabId ?? layout.bottomTab,
              }}
              visible={bottomVisible}
              collapsed={layout.regions.bottomPanel.collapsed}
              size={layout.regions.bottomPanel.size}
              min={layout.regions.bottomPanel.min}
              max={layout.regions.bottomPanel.max}
              defaultSize={BOTTOM_PANEL_DEFAULT}
              focusToken={panelFocusTokens.bottom}
              onSizeChange={() => {}}
              onSizeCommit={(next) =>
                setRegionState(effectiveView, "bottomPanel", { size: next }, effectiveSessionId)
              }
              onClose={() => {
                if (bottomPanel.onClose) bottomPanel.onClose();
                else
                  setRegionState(
                    effectiveView,
                    "bottomPanel",
                    { visible: false },
                    effectiveSessionId
                  );
              }}
              onSelectTab={(tabId) => {
                if (bottomPanel.onTabChange) bottomPanel.onTabChange(tabId);
                if (
                  tabId === "details" ||
                  tabId === "log" ||
                  tabId === "activity" ||
                  tabId === "problems"
                ) {
                  setBottomTab(effectiveView, tabId as BottomPanelTab, effectiveSessionId);
                }
              }}
            />
          )}
        </div>

        {!layout.focusMode && rightPanel && (
          <PanelSlot
            side="right"
            config={{
              ...rightPanel,
              activeTabId: rightPanel.activeTabId ?? layout.rightPanelTab,
            }}
            visible={rightVisible}
            collapsed={layout.regions.rightPanel.collapsed}
            size={layout.regions.rightPanel.size}
            min={layout.regions.rightPanel.min}
            max={layout.regions.rightPanel.max}
            defaultSize={SIDE_PANEL_DEFAULT}
            overlay={isNarrow}
            focusToken={panelFocusTokens.right}
            onSizeChange={() => {}}
            onSizeCommit={(next) =>
              setRegionState(effectiveView, "rightPanel", { size: next }, effectiveSessionId)
            }
            onToggleCollapsed={() =>
              toggleRegionCollapsed(effectiveView, "rightPanel", effectiveSessionId)
            }
            onClose={() => {
              if (rightPanel.onClose) rightPanel.onClose();
              else
                setRegionState(effectiveView, "rightPanel", { visible: false }, effectiveSessionId);
            }}
            onSelectTab={(tabId) => {
              if (rightPanel.onTabChange) rightPanel.onTabChange(tabId);
              setSidePanelTab(effectiveView, "rightPanel", tabId, effectiveSessionId);
            }}
          />
        )}
      </div>

      {/* Footer / Status bar */}
      {!layout.focusMode && statusVisible && (
        <div
          id="shell-status"
          tabIndex={-1}
          data-layout-region="statusBar"
          className={clsx(
            "flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-bc-border bg-bc-panel/60 px-3 py-1 text-xs text-bc-text-muted backdrop-blur-sm",
            isCompact && "px-2"
          )}
        >
          {/* Polite live region: comparison finished, copy/save results and errors are announced. */}
          <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid="status-bar-live"
            className="min-w-0 flex-1"
          >
            {statusContent}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {progress && (
              <div
                role="status"
                aria-live="polite"
                data-testid="job-progress"
                className="flex items-center gap-2"
              >
                <span className="capitalize">{progress.phase}</span>
                <span className="font-mono tabular-nums">{formatPercent(progressPct / 100)}</span>
                {onCancel && (
                  <button
                    onClick={onCancel}
                    aria-label={tr("shell.action.cancelComparison")}
                    className="toolbar-btn rounded border border-bc-border px-1.5 py-0.5 text-xs text-bc-text hover:border-bc-diff hover:text-bc-diff"
                  >
                    {tr("common.action.cancel")}
                  </button>
                )}
              </div>
            )}
            {!progress && stale && (
              <span
                role="status"
                data-testid="stale-indicator"
                className="rounded border border-amber-400/50 bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:text-amber-300"
              >
                {tr("shell.badge.staleCancelled")}
              </span>
            )}
            {(leftPath || rightPath) && (
              <button
                type="button"
                data-testid="statusbar-file-info-btn"
                onClick={handleOpenFileInfo}
                title={tr("shell.action.fileInfoTitle", { shortcut: "Cmd/Ctrl+I" })}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-bc-text-muted hover:bg-bc-bg hover:text-bc-text"
              >
                <Info size={12} aria-hidden="true" />
                <span>{tr("shell.action.infoShort")}</span>
              </button>
            )}
            <ActivityBadge />
          </div>
        </div>
      )}
    </div>
  );
}

interface ToolButtonProps {
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  title: string;
  /**
   * Why the button is disabled (#34). The button then stays focusable with
   * `aria-disabled`, shows the reason as a tooltip on hover and focus, and
   * exposes it to assistive technology via `aria-describedby`.
   */
  disabledReason?: string;
  children: React.ReactNode;
  "data-testid"?: string;
}

/** Move focus to a skip-link target without changing the URL hash. */
function skipTo(e: React.MouseEvent, id: string) {
  e.preventDefault();
  document.getElementById(id)?.focus();
}

/** True when the children include visible text (which then names the button). */
function hasTextChild(node: React.ReactNode): boolean {
  if (typeof node === "string") return node.trim().length > 0;
  if (typeof node === "number") return true;
  if (Array.isArray(node)) return node.some(hasTextChild);
  if (node && typeof node === "object" && "props" in node) {
    return hasTextChild((node as { props?: { children?: React.ReactNode } }).props?.children);
  }
  return false;
}

export function ToolButton({
  onClick,
  disabled,
  active,
  title,
  disabledReason,
  children,
  "data-testid": testId,
}: ToolButtonProps) {
  const reasonId = useId();
  const explained = Boolean(disabled && disabledReason);
  return (
    <button
      data-testid={testId}
      onClick={explained ? undefined : onClick}
      disabled={disabled && !explained}
      aria-disabled={explained ? true : undefined}
      aria-describedby={explained ? reasonId : undefined}
      // Icon-only buttons need a real name; `title` alone is not reliably exposed.
      aria-label={hasTextChild(children) ? undefined : title}
      aria-pressed={active === undefined ? undefined : active}
      title={explained ? `${title} — ${disabledReason}` : title}
      className={clsx(
        "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-sm font-medium",
        active
          ? "bg-bc-blue/10 text-bc-blue shadow-sm shadow-bc-blue/10 ring-1 ring-bc-blue/20"
          : "text-bc-text-muted hover:text-bc-text",
        disabled && "cursor-not-allowed opacity-40"
      )}
    >
      {children}
      {explained && (
        <span id={reasonId} className="sr-only">
          {disabledReason}
        </span>
      )}
    </button>
  );
}

export function ToolSeparator() {
  return <div className="mx-1 h-5 w-px bg-bc-border" />;
}
