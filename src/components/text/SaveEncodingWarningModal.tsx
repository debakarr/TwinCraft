import { AlertTriangle, X } from "lucide-react";
import type { UnrepresentableCharSample } from "@/lib/text";

export interface SaveEncodingWarningState {
  side: "left" | "right";
  fileName: string;
  encoding: string;
  reason: "unrepresentable" | "read-only";
  message: string;
  totalCount?: number;
  samples?: readonly UnrepresentableCharSample[];
}

export interface SaveEncodingWarningModalProps {
  warning: SaveEncodingWarningState;
  onSaveAsUtf8: () => void;
  onCancel: () => void;
}

export function SaveEncodingWarningModal({
  warning,
  onSaveAsUtf8,
  onCancel,
}: SaveEncodingWarningModalProps) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Encoding save warning"
      data-testid="save-encoding-warning-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="w-full max-w-md rounded-lg border border-tc-border bg-tc-panel p-4 text-xs text-tc-text shadow-xl space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 font-semibold text-amber-600 dark:text-amber-400">
            <AlertTriangle size={16} />
            <span>Cannot Save in {warning.encoding.toUpperCase()}</span>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onCancel}
            className="rounded p-0.5 text-tc-text-muted hover:text-tc-text"
          >
            <X size={14} />
          </button>
        </div>

        <p className="text-tc-text">{warning.message}</p>

        {warning.samples && warning.samples.length > 0 && (
          <div className="rounded border border-tc-border bg-tc-bg p-2 font-mono text-[11px] space-y-0.5 max-h-32 overflow-auto">
            {warning.samples.map((s, idx) => (
              <div key={idx}>
                Line {s.line}, Col {s.column}: &quot;{s.char}&quot; (U+
                {s.codePoint.toString(16).toUpperCase().padStart(4, "0")})
              </div>
            ))}
            {warning.totalCount && warning.totalCount > warning.samples.length && (
              <div className="text-tc-text-muted">
                ...and {warning.totalCount - warning.samples.length} more
              </div>
            )}
          </div>
        )}

        <p className="text-tc-text-muted">
          TwinCraft will never silently drop or replace characters with &quot;?&quot;. Choose whether
          to save <strong>{warning.fileName}</strong> as UTF-8 instead, or cancel and edit the file.
        </p>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="encoding-warning-cancel"
            onClick={onCancel}
            className="rounded border border-tc-border px-3 py-1.5 text-xs font-medium hover:bg-tc-bg"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="encoding-warning-save-utf8"
            onClick={onSaveAsUtf8}
            className="btn-primary rounded px-3 py-1.5 text-xs font-medium text-white"
          >
            Save as UTF-8
          </button>
        </div>
      </div>
    </div>
  );
}
