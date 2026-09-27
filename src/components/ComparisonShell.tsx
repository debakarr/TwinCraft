import { useAppStore } from "@/stores/appStore";
import { getComparisonTypeInfo } from "@/components/comparisonTypes";
import { PathPicker } from "@/components/PathPicker";
import { ThemeToggle } from "@/components/ThemeToggle";
import { isMac } from "@/lib/platform";
import { Home as HomeIcon, RefreshCw, ArrowLeft } from "lucide-react";
import type { ComparisonType } from "@/types";
import { clsx } from "clsx";
import { useCallback, useEffect } from "react";

interface ComparisonShellProps {
  type: ComparisonType;
  leftPath: string;
  rightPath: string;
  onLeftPathChange: (v: string) => void;
  onRightPathChange: (v: string) => void;
  onRefresh: () => void;
  toolbar?: React.ReactNode;
  basePath?: string;
  onBasePathChange?: (v: string) => void;
  /** Extra buttons rendered between the Left and Right pickers (e.g. full-file transfer arrows). */
  centerActions?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  loading?: boolean;
  /** Called before Home/Back; return false to stay (e.g. unsaved changes). */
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
  confirmLeave,
}: ComparisonShellProps) {
  const { closeComparison, goBack, comparisonStack } = useAppStore();
  const info = getComparisonTypeInfo(type);
  const Icon = info.icon;
  const isFolder = type === "folder";
  const pickerType = isFolder ? "folder" : "file";

  const handleHome = useCallback(() => {
    if (confirmLeave && !confirmLeave()) return;
    closeComparison();
  }, [closeComparison, confirmLeave]);

  const handleBack = useCallback(() => {
    if (confirmLeave && !confirmLeave()) return;
    goBack();
  }, [goBack, confirmLeave]);

  const canGoBack = comparisonStack.length > 0;
  const mac = isMac();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowLeft" && canGoBack) {
        e.preventDefault();
        handleBack();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canGoBack, handleBack]);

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
        <button
          onClick={handleHome}
          className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted"
          title="Home"
        >
          <HomeIcon size={16} />
        </button>
        <div className="flex items-center gap-1.5 rounded-full border border-bc-border bg-bc-panel px-2.5 py-0.5 shadow-sm">
          <Icon size={14} className={info.color} />
          <span className="text-xs font-semibold tracking-tight">{info.label}</span>
        </div>
        <div className="h-4 w-px bg-bc-border" />
        <div className="app-no-drag flex-1 flex gap-2 min-w-0">
          <PathPicker
            label="Left"
            value={leftPath}
            onChange={onLeftPathChange}
            type={pickerType}
          />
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
          <PathPicker
            label="Right"
            value={rightPath}
            onChange={onRightPathChange}
            type={pickerType}
          />
        </div>
        <button
          onClick={onRefresh}
          disabled={loading}
          className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted disabled:opacity-50"
          title="Refresh comparison"
        >
          <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
        </button>
        <ThemeToggle size={16} />
      </div>

      {/* Toolbar */}
      {toolbar && (
        <div className="flex items-center gap-1 border-b border-bc-border bg-bc-panel/50 px-3 py-1 backdrop-blur-sm">
          {toolbar}
        </div>
      )}

      {/* Content */}
      <div className="flex-1 overflow-hidden relative">{children}</div>

      {/* Footer */}
      {footer && (
        <div className="border-t border-bc-border bg-bc-panel/60 px-3 py-1 text-xs text-bc-text-muted backdrop-blur-sm">
          {footer}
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
