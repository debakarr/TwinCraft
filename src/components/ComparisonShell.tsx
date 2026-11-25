import { useAppStore } from "@/stores/appStore";
import { getView, type ViewKind } from "@/lib/views";
import { LOCKED_TOOLTIP } from "@/lib/sessions";
import { ViewIcon } from "@/components/ViewIcon";
import { PathPicker } from "@/components/PathPicker";
import { TabBar } from "@/components/TabBar";
import { ThemeToggle } from "@/components/ThemeToggle";
import { isMac } from "@/lib/platform";
import { useWorkerPoolStatus, type JobProgress } from "@/lib/jobs";
import { Home as HomeIcon, RefreshCw, ArrowLeft, ArrowRight, Lock, Settings, TriangleAlert, X } from "lucide-react";
import { useSettingsStore } from "@/stores/settingsStore";
import { clsx } from "clsx";
import { useCallback, useEffect, useState } from "react";

interface ComparisonShellProps {
  type: ViewKind;
  leftPath?: string;
  rightPath?: string;
  onLeftPathChange?: (v: string) => void;
  onRightPathChange?: (v: string) => void;
  onRefresh?: () => void;
  toolbar?: React.ReactNode;
  basePath?: string;
  onBasePathChange?: (v: string) => void;
  /** Extra buttons rendered between the Left and Right pickers (e.g. full-file transfer arrows). */
  centerActions?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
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
  leftPath,
  rightPath,
  onLeftPathChange,
  onRightPathChange,
  onRefresh,
  toolbar,
  basePath,
  onBasePathChange,
  centerActions,
  children,
  footer,
  loading,
  readOnly,
  progress,
  onCancel,
  stale,
  confirmLeave,
}: ComparisonShellProps) {
  const { goHome, goBack, goForward, navigation, tabs } = useAppStore();
  const workerStatus = useWorkerPoolStatus();
  const [dismissedCrashNotice, setDismissedCrashNotice] = useState(false);
  const viewDef = getView(type, { includeDisabled: true });
  const label = viewDef?.label ?? type;
  const iconName = viewDef?.icon ?? "FileText";
  const color = viewDef?.color ?? "text-bc-blue";
  const isFolder = type === "folder" || type === "folder-merge" || type === "sync";
  const pickerType = isFolder ? "folder" : "file";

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

  const canGoBack = navigation.index > 0;
  const canGoForward = navigation.index >= 0 && navigation.index < navigation.stack.length - 1;
  const mac = isMac();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowLeft" && canGoBack) {
        e.preventDefault();
        handleBack();
      } else if (e.altKey && e.key === "ArrowRight" && canGoForward) {
        e.preventDefault();
        handleForward();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canGoBack, canGoForward, handleBack, handleForward]);

  return (
    <div className="flex flex-col h-full bg-bc-bg text-bc-text">
      {/* Top bar — drag region. NOTE: no backdrop-filter here — it breaks
          -webkit-app-region: drag hit-testing in Electron. */}
      <div
        className={clsx(
          "app-drag flex items-center gap-2 border-b border-bc-border bg-bc-panel px-3 py-1.5 select-none",
          mac && "pl-[76px]"
        )}
      >
        {canGoBack && (
          <button
            onClick={handleBack}
            className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
            title="Back to previous comparison (Alt+←)"
          >
            <ArrowLeft size={16} />
          </button>
        )}
        {canGoForward && (
          <button
            onClick={handleForward}
            className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
            title="Forward to next comparison (Alt+→)"
          >
            <ArrowRight size={16} />
          </button>
        )}
        <button
          onClick={handleHome}
          className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted"
          title="Home"
        >
          <HomeIcon size={16} />
        </button>
        <div className="flex items-center gap-1.5 rounded-full border border-bc-border bg-bc-panel px-2.5 py-0.5 shadow-sm">
          <ViewIcon name={iconName} size={14} className={color} />
          <span className="text-xs font-semibold tracking-tight">{label}</span>
          {readOnly && (
            <span
              data-testid="locked-session-badge"
              className="ml-0.5 inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700 dark:text-amber-300"
              title={LOCKED_TOOLTIP}
            >
              <Lock size={10} /> Locked
            </span>
          )}
        </div>
        <div className="h-4 w-px bg-bc-border" />
        <div className="app-no-drag flex-1 flex gap-2 min-w-0">
          {onLeftPathChange && (
            <PathPicker
              label="Left"
              value={leftPath ?? ""}
              onChange={onLeftPathChange}
              type={pickerType}
            />
          )}
          {onBasePathChange && (
            <PathPicker
              label="Base"
              value={basePath ?? ""}
              onChange={onBasePathChange}
              type={pickerType}
            />
          )}
          {centerActions && (
            <div className="flex shrink-0 items-center gap-0.5">{centerActions}</div>
          )}
          {onRightPathChange && (
            <PathPicker
              label="Right"
              value={rightPath ?? ""}
              onChange={onRightPathChange}
              type={pickerType}
            />
          )}
        </div>
        {onRefresh && (
          <button
            onClick={onRefresh}
            disabled={loading}
            className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted disabled:opacity-50"
            title="Refresh comparison"
          >
            <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
          </button>
        )}
        <button
          type="button"
          onClick={() => useSettingsStore.getState().openSettings({ view: type, scope: "session" })}
          data-testid="shell-settings-btn"
          aria-label="Open Settings"
          title="Settings (Cmd/Ctrl+,)"
          className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
        >
          <Settings size={16} />
        </button>
        <ThemeToggle size={16} />
      </div>

      {/* Tab strip below title bar */}
      {tabs.length > 0 && <TabBar />}

      {/* Toolbar */}
      {toolbar && (
        <div className="relative z-20 flex flex-wrap items-center gap-1 border-b border-bc-border bg-bc-panel/50 px-3 py-1 backdrop-blur-sm">
          {toolbar}
        </div>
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
            {workerStatus.fallbackReason ??
              "Comparison worker restarted after an unexpected error."}
          </span>
          {workerStatus.fallbackReason === null && (
            <button
              onClick={() => setDismissedCrashNotice(true)}
              aria-label="Dismiss worker notice"
              className="rounded p-0.5 hover:bg-amber-200/50 dark:hover:bg-amber-800/40"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* Content */}
      <div className="flex-1 overflow-hidden relative">{children}</div>

      {/* Footer */}
      {(footer || progress || stale) && (
        <div className="flex items-center justify-between gap-4 border-t border-bc-border bg-bc-panel/60 px-3 py-1 text-xs text-bc-text-muted backdrop-blur-sm">
          <div className="min-w-0 flex-1">{footer}</div>
          <div className="flex shrink-0 items-center gap-2">
            {progress && (
              <div
                role="status"
                aria-live="polite"
                data-testid="job-progress"
                className="flex items-center gap-2"
              >
                <span className="capitalize">{progress.phase}</span>
                <span className="font-mono tabular-nums">{progressPct}%</span>
                {onCancel && (
                  <button
                    onClick={onCancel}
                    aria-label="Cancel comparison"
                    className="toolbar-btn rounded border border-bc-border px-1.5 py-0.5 text-xs text-bc-text hover:border-bc-diff hover:text-bc-diff"
                  >
                    Cancel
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
                Stale (cancelled)
              </span>
            )}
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
  children: React.ReactNode;
}

export function ToolButton({ onClick, disabled, active, title, children }: ToolButtonProps) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={clsx(
        "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-sm font-medium",
        active
          ? "bg-bc-blue/10 text-bc-blue shadow-sm shadow-bc-blue/10 ring-1 ring-bc-blue/20"
          : "text-bc-text-muted hover:text-bc-text",
        disabled && "cursor-not-allowed opacity-40"
      )}
    >
      {children}
    </button>
  );
}

export function ToolSeparator() {
  return <div className="mx-1 h-5 w-px bg-bc-border" />;
}
