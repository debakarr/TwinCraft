import { RotateCcw, X, XCircle, CheckCircle2, AlertTriangle } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { basenameFsPath } from "@/lib/fs";
import type { BatchExecutionResult, BatchProgress } from "@/lib/folder";
import { useT } from "@/lib/i18n";

export interface FolderProgressPanelProps {
  runningLabel?: string | null;
  progress: BatchProgress | null;
  lastResult: BatchExecutionResult | null;
  lastResultLabel?: string | null;
  canUndoLast: boolean;
  onCancel?: () => void;
  onUndoLast?: () => void;
  onDismissSummary: () => void;
}

export function FolderProgressPanel({
  runningLabel,
  progress,
  lastResult,
  lastResultLabel,
  canUndoLast,
  onCancel,
  onUndoLast,
  onDismissSummary,
}: FolderProgressPanelProps) {
  const tr = useT();
  if (runningLabel && progress) {
    const pct =
      progress.totalOps > 0
        ? Math.min(100, Math.round((progress.completedOps / progress.totalOps) * 100))
        : 0;
    const elapsedSec = (progress.elapsedMs / 1000).toFixed(1);
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="folder-ops-progress"
        className="flex items-center gap-3 border-b border-dv-blue/30 bg-dv-blue/10 px-3 py-1.5 text-xs"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-dv-text truncate">
              {runningLabel}
              {progress.currentPath ? `: ${basenameFsPath(progress.currentPath)}` : ""}
            </span>
            <span className="shrink-0 font-mono tabular-nums text-dv-text-muted">
              {tr("folder.progress.count", {
                done: progress.completedOps,
                total: progress.totalOps,
                size: formatBytes(progress.bytesTransferred),
                seconds: elapsedSec,
              })}
            </span>
          </div>
          <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-dv-border/60">
            <div
              className="h-full bg-dv-blue transition-all duration-150"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            data-testid="folder-ops-cancel"
            className="inline-flex shrink-0 items-center gap-1 rounded border border-dv-border bg-dv-panel px-2 py-1 text-xs font-medium text-dv-text hover:bg-dv-border/40"
          >
            <XCircle size={13} /> {tr("folder.progress.cancel")}
          </button>
        )}
      </div>
    );
  }

  if (!lastResult) return null;

  const { summary, cancelled } = lastResult;
  const hasFailures = summary.failed > 0;
  const parts: string[] = [];
  if (summary.done > 0) parts.push(tr("folder.progress.completed", { count: summary.done }));
  if (summary.skipped > 0) parts.push(tr("folder.progress.skipped", { count: summary.skipped }));
  if (summary.failed > 0) parts.push(tr("folder.progress.failed", { count: summary.failed }));
  if (summary.cancelled > 0) parts.push(tr("folder.progress.cancelled", { count: summary.cancelled }));

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="folder-ops-summary"
      className={`flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs ${
        hasFailures || cancelled
          ? "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200"
          : "border-dv-equal/30 bg-dv-equal/10 text-dv-text"
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        {hasFailures || cancelled ? (
          <AlertTriangle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
        ) : (
          <CheckCircle2 size={14} className="shrink-0 text-dv-equal" />
        )}
        <span className="font-medium truncate">
          {lastResultLabel ?? tr("folder.progress.complete")}:{" "}
          {parts.join(", ") || tr("folder.progress.noChanges")}
        </span>
        {summary.bytesTransferred > 0 && (
          <span className="font-mono tabular-nums text-dv-text-muted">
            {tr("folder.progress.transferred", {
              size: formatBytes(summary.bytesTransferred),
              seconds: (summary.elapsedMs / 1000).toFixed(2),
            })}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        {canUndoLast && onUndoLast && (
          <button
            type="button"
            onClick={onUndoLast}
            data-testid="folder-ops-summary-undo"
            className="inline-flex items-center gap-1 rounded border border-dv-border bg-dv-panel px-2 py-0.5 text-xs font-medium text-dv-text hover:bg-dv-border/40"
          >
            <RotateCcw size={12} /> {tr("folder.progress.undo")}
          </button>
        )}
        <button
          type="button"
          onClick={onDismissSummary}
          aria-label={tr("folder.progress.dismiss")}
          className="rounded p-0.5 text-dv-text-muted hover:bg-dv-border/40 hover:text-dv-text"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
