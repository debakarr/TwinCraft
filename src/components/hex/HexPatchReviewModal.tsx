import { byteToChar, byteToHexUpper, formatOffset, type BytePatch } from "@/lib/hex";
import { AlertTriangle, Save, Trash2, X } from "lucide-react";

export interface HexPatchReviewModalProps {
  side: "left" | "right";
  fileName: string;
  patches: readonly BytePatch[];
  hasDirectHandle: boolean;
  saving: boolean;
  error?: string | null;
  onConfirmSave: () => void;
  onDiscardAll: () => void;
  onClose: () => void;
}

export function HexPatchReviewModal({
  side,
  fileName,
  patches,
  hasDirectHandle,
  saving,
  error,
  onConfirmSave,
  onDiscardAll,
  onClose,
}: HexPatchReviewModalProps) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Review pending byte edits"
      data-testid="hex-patch-review-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-xl border border-bc-border bg-bc-panel shadow-2xl">
        <div className="flex items-center justify-between border-b border-bc-border px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold">
              Review Pending Byte Edits ({side === "left" ? "Left" : "Right"})
            </h2>
            <p className="text-xs text-bc-text-muted">
              {fileName} · {patches.length} modified {patches.length === 1 ? "byte" : "bytes"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close review dialog"
            className="rounded p-1 text-bc-text-muted hover:text-bc-text"
          >
            <X size={16} />
          </button>
        </div>

        {!hasDirectHandle && (
          <div className="flex items-start gap-2 border-b border-amber-400/40 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-300">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>
              No direct writable file handle is attached. Saving will prompt for a save location or
              download a modified copy (non-atomic).
            </span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="border-b border-bc-diff/40 bg-bc-diff-bg px-4 py-2 text-xs text-bc-diff"
          >
            {error}
          </div>
        )}

        <div className="flex-1 overflow-auto p-3">
          <table className="w-full border-collapse font-mono text-xs">
            <thead>
              <tr className="border-b border-bc-border text-left text-[11px] text-bc-text-muted">
                <th className="py-1 pr-3">Offset</th>
                <th className="py-1 pr-3">Original</th>
                <th className="py-1">New</th>
              </tr>
            </thead>
            <tbody>
              {patches.slice(0, 500).map((p) => (
                <tr key={p.offset} className="border-b border-bc-border/40">
                  <td className="py-1 pr-3 text-bc-text-muted">
                    0x{formatOffset(p.offset, 8, "hex")}
                  </td>
                  <td className="py-1 pr-3 text-bc-diff">
                    {byteToHexUpper(p.oldByte)} ({byteToChar(p.oldByte, false)})
                  </td>
                  <td className="py-1 font-semibold text-bc-equal">
                    {byteToHexUpper(p.newByte)} ({byteToChar(p.newByte, false)})
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {patches.length > 500 && (
            <p className="mt-2 text-xs text-bc-text-muted">
              Showing first 500 of {patches.length} modified bytes.
            </p>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-bc-border px-4 py-3">
          <button
            type="button"
            onClick={onDiscardAll}
            disabled={saving}
            className="flex items-center gap-1.5 rounded-md border border-bc-border px-2.5 py-1.5 text-xs text-bc-diff hover:bg-bc-diff-bg disabled:opacity-50"
          >
            <Trash2 size={13} /> Discard edits
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="rounded-md border border-bc-border px-3 py-1.5 text-xs text-bc-text-muted hover:text-bc-text"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onConfirmSave}
              disabled={saving}
              data-testid="hex-confirm-save-btn"
              className="btn-primary flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold text-white"
            >
              <Save size={13} /> {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
