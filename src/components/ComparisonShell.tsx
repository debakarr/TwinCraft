import { useAppStore } from "@/stores/appStore";
import { getComparisonTypeInfo } from "@/components/comparisonTypes";
import { PathPicker } from "@/components/PathPicker";
import { isMac } from "@/lib/platform";
import { Home as HomeIcon, Moon, Sun, RefreshCw, ArrowLeft } from "lucide-react";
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
  children: React.ReactNode;
  footer?: React.ReactNode;
  loading?: boolean;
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
  children,
  footer,
  loading,
}: ComparisonShellProps) {
  const { theme, toggleTheme, closeComparison, goBack, comparisonStack } = useAppStore();
  const info = getComparisonTypeInfo(type);
  const Icon = info.icon;
  const isFolder = type === "folder";
  const pickerType = isFolder ? "folder" : "file";

  const handleHome = useCallback(() => {
    closeComparison();
  }, [closeComparison]);

  const handleBack = useCallback(() => {
    goBack();
  }, [goBack]);

  const canGoBack = comparisonStack.length > 0;
  const mac = isMac();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowLeft" && canGoBack) {
        e.preventDefault();
        goBack();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canGoBack, goBack]);

  return (
    <div className="flex flex-col h-full bg-bc-bg text-bc-text">
      {/* Top bar — whole bar is a drag region; only interactive controls opt out */}
      <div
        className={clsx(
          "app-drag flex items-center gap-2 px-3 py-1.5 border-b border-bc-border bg-bc-panel select-none",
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
        <div className="flex items-center gap-1.5 px-2">
          <Icon size={16} className={info.color} />
          <span className="text-sm font-medium">{info.label}</span>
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
        <button
          onClick={toggleTheme}
          className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted"
          title="Toggle theme"
        >
          {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
        </button>
      </div>

      {/* Toolbar */}
      {toolbar && (
        <div className="flex items-center gap-1 px-3 py-1 border-b border-bc-border bg-bc-panel">
          {toolbar}
        </div>
      )}

      {/* Content */}
      <div className="flex-1 overflow-hidden relative">{children}</div>

      {/* Footer */}
      {footer && (
        <div className="border-t border-bc-border bg-bc-panel px-3 py-1 text-xs text-bc-text-muted">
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
        "toolbar-btn rounded px-2 py-1 text-sm flex items-center gap-1",
        active ? "text-bc-blue bg-blue-50 dark:bg-blue-950/30" : "text-bc-text-muted",
        disabled && "opacity-40 cursor-not-allowed"
      )}
    >
      {children}
    </button>
  );
}

export function ToolSeparator() {
  return <div className="h-5 w-px bg-bc-border mx-1" />;
}
