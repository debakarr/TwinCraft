import { useEffect, useState } from "react";
import { ArrowRight, Scissors, X } from "lucide-react";
import { formatBytes } from "@/lib/format";
import type { OverwritePolicy } from "@/lib/folder";
import { useT } from "@/lib/i18n";

export interface BatchConfirmItem {
  relativePath: string;
  name: string;
  isDir: boolean;
  bytes: number;
}

export interface BatchConfirmSkippedItem {
  relativePath: string;
  reason: string;
}

export interface BatchConfirmSummary {
  action: "copy" | "move";
  directionLabel: string;
  destinationLabel: string;
  items: readonly BatchConfirmItem[];
  skipped: readonly BatchConfirmSkippedItem[];
  totalBytes: number;
  defaultPolicy: OverwritePolicy;
}

export interface FolderBatchConfirmDialogProps {
  summary: BatchConfirmSummary;
  onConfirm: (policy: OverwritePolicy) => void;
  onCancel: () => void;
}

const COMPACT_LIMIT = 20;

export function FolderBatchConfirmDialog({
  summary,
  onConfirm,
  onCancel,
}: FolderBatchConfirmDialogProps) {
  const tr = useT();
  const [policy, setPolicy] = useState<OverwritePolicy>(summary.defaultPolicy);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const fileCount = summary.items.filter((i) => !i.isDir).length;
  const dirCount = summary.items.length - fileCount;
  const visibleItems = showAll ? summary.items : summary.items.slice(0, COMPACT_LIMIT);

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-batch-confirm-title"
        data-testid="folder-batch-confirm-dialog"
        className="w-full max-w-lg rounded-lg border border-tc-border bg-tc-panel p-4 shadow-xl"
      >
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            {summary.action === "move" ? (
              <Scissors size={16} className="text-tc-blue" />
            ) : (
              <ArrowRight size={16} className="text-tc-blue" />
            )}
            <h3 id="folder-batch-confirm-title" className="text-sm font-semibold">
              {summary.action === "move"
                ? tr("folder.ops.batchMoveTitle")
                : tr("folder.ops.batchCopyTitle")}
            </h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label={tr("common.action.cancel")}
            className="rounded p-1 text-tc-text-muted hover:bg-tc-border/40 hover:text-tc-text"
          >
            <X size={15} />
          </button>
        </div>

        <p className="mb-2 text-xs text-tc-text-muted">
          {summary.directionLabel} · {tr("folder.ops.destination")}:{" "}
          <span className="font-mono text-tc-text">{summary.destinationLabel}</span>
        </p>

        <div
          data-testid="folder-batch-confirm-totals"
          className="mb-3 rounded border border-tc-border/60 bg-tc-bg/50 px-3 py-2 text-xs font-mono tabular-nums"
        >
          <div>
            {tr("folder.delete.files")} <span className="font-semibold text-tc-text">{fileCount}</span>
            {dirCount > 0 && (
              <>
                {" · "}{tr("folder.delete.folders")} <span className="font-semibold text-tc-text">{dirCount}</span>
              </>
            )}
            {" · "}{tr("folder.delete.totalSize")}{" "}
            <span className="font-semibold text-tc-text">{formatBytes(summary.totalBytes)}</span>
          </div>
          <ul className="mt-1.5 max-h-36 list-disc overflow-auto pl-4 text-tc-text-muted">
            {visibleItems.map((item) => (
              <li key={item.relativePath} className="truncate">
                {item.relativePath}
              </li>
            ))}
          </ul>
          {summary.items.length > COMPACT_LIMIT && (
            <button
              type="button"
              data-testid="batch-confirm-show-all"
              onClick={() => setShowAll((v) => !v)}
              className="mt-1 text-[11px] font-sans text-tc-blue hover:underline"
            >
              {showAll
                ? tr("folder.ops.showLess")
                : tr("folder.ops.showAll", { count: summary.items.length })}
            </button>
          )}
        </div>

        {summary.skipped.length > 0 && (
          <div
            data-testid="folder-batch-confirm-skipped"
            className="mb-3 rounded border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <div className="font-medium">
              {tr("folder.ops.skippedItems", { count: summary.skipped.length })}
            </div>
            <ul className="mt-1 max-h-20 list-disc overflow-auto pl-4 font-mono text-[11px]">
              {summary.skipped.slice(0, 10).map((s) => (
                <li key={s.relativePath} className="truncate">
                  {s.relativePath} — {s.reason}
                </li>
              ))}
            </ul>
          </div>
        )}

        <label className="mb-4 flex items-center justify-between gap-2 text-xs">
          <span className="text-tc-text-muted">{tr("folder.ops.overwritePolicy")}:</span>
          <select
            value={policy}
            data-testid="batch-confirm-policy"
            onChange={(e) => setPolicy(e.target.value as OverwritePolicy)}
            className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text outline-none focus:border-tc-blue"
          >
            <option value="ask">{tr("folder.batch.policyAsk")}</option>
            <option value="replace">{tr("folder.batch.policyReplace")}</option>
            <option value="skip">{tr("folder.batch.policySkip")}</option>
            <option value="if-newer">{tr("folder.batch.policyIfNewer")}</option>
            <option value="if-different">{tr("folder.batch.policyIfDifferent")}</option>
          </select>
        </label>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
          >
            {tr("common.action.cancel")}
          </button>
          <button
            type="button"
            disabled={summary.items.length === 0}
            data-testid="batch-confirm-submit"
            onClick={() => onConfirm(policy)}
            className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40"
          >
            {tr(summary.action === "move" ? "folder.batch.confirmMove" : "folder.batch.confirmCopy", {
              count: summary.items.length,
            })}
          </button>
        </div>
      </div>
    </div>
  );
}
