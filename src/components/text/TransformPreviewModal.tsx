import { AlertTriangle, X } from "lucide-react";
import type { TextTransformPreview } from "@/lib/text";

export interface TransformPreviewModalProps {
  title: string;
  side: "left" | "right";
  preview: TextTransformPreview;
  onApply: () => void;
  onCancel: () => void;
}

export function TransformPreviewModal({
  title,
  side,
  preview,
  onApply,
  onCancel,
}: TransformPreviewModalProps) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${title}`}
      data-testid="transform-preview-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="w-full max-w-xl rounded-lg border border-bc-border bg-bc-panel p-4 text-xs text-bc-text shadow-xl space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="font-semibold text-sm">{title}</h3>
            <p className="text-bc-text-muted">
              Target: <span className="font-mono">{side}</span> pane ·{" "}
              {preview.changed
                ? `${preview.changedLines} of ${preview.totalLines} lines changed`
                : "No changes required"}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onCancel}
            className="rounded p-0.5 text-bc-text-muted hover:text-bc-text"
          >
            <X size={14} />
          </button>
        </div>

        {preview.warning && (
          <div className="flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-300">
            <AlertTriangle size={13} className="shrink-0" />
            <span>{preview.warning}</span>
          </div>
        )}

        {preview.previewLines.length > 0 ? (
          <div className="max-h-64 overflow-auto rounded border border-bc-border bg-bc-bg font-mono text-[11px] divide-y divide-bc-border/50">
            {preview.previewLines.map((row) => (
              <div key={row.line} className="p-1.5 space-y-0.5">
                <div className="text-[10px] text-bc-text-muted">Line {row.line}</div>
                <div className="whitespace-pre bg-red-500/10 px-1 text-red-700 dark:text-red-300 overflow-x-auto">
                  - {row.before.replace(/\t/g, "→   ")}
                </div>
                <div className="whitespace-pre bg-emerald-500/10 px-1 text-emerald-700 dark:text-emerald-300 overflow-x-auto">
                  + {row.after.replace(/\t/g, "→   ")}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded border border-bc-border bg-bc-bg p-3 text-bc-text-muted">
            {preview.changed
              ? "Line endings or trailing newline metadata will be updated."
              : "Document already matches this transform."}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="transform-preview-cancel"
            onClick={onCancel}
            className="rounded border border-bc-border px-3 py-1.5 text-xs font-medium hover:bg-bc-bg"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="transform-preview-apply"
            onClick={onApply}
            className="btn-primary rounded px-3 py-1.5 text-xs font-medium text-white"
          >
            Apply Transform
          </button>
        </div>
      </div>
    </div>
  );
}
