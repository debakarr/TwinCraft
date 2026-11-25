import { useEffect, useState } from "react";
import { Copy, Download, TriangleAlert, X } from "lucide-react";
import type { RejectFile } from "@/lib/patch";

interface PatchConfirmDialogProps {
  filesToCreate: string[];
  filesToDelete: string[];
  dirtyTabs: string[];
  onConfirm: () => void;
  onCancel: () => void;
}

export function PatchConfirmDialog({
  filesToCreate,
  filesToDelete,
  dirtyTabs,
  onConfirm,
  onCancel,
}: PatchConfirmDialogProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="patch-confirm-title"
      data-testid="patch-confirm-dialog"
    >
      <div className="w-full max-w-lg rounded-xl border border-bc-border bg-bc-panel p-5 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <TriangleAlert size={18} className="shrink-0 text-amber-500" />
            <h2 id="patch-confirm-title" className="text-sm font-semibold text-bc-text">
              Confirm patch application
            </h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close confirmation"
            className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text"
          >
            <X size={15} />
          </button>
        </div>

        <div className="mt-3 space-y-3 text-xs text-bc-text">
          {dirtyTabs.length > 0 && (
            <div className="rounded-lg border border-amber-400/50 bg-amber-500/10 p-3">
              <div className="font-semibold text-amber-800 dark:text-amber-200">
                Unsaved editor changes may be overwritten ({dirtyTabs.length})
              </div>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 font-mono text-[11px]">
                {dirtyTabs.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            </div>
          )}

          {filesToCreate.length > 0 && (
            <div className="rounded-lg border border-bc-equal/40 bg-bc-equal/5 p-3">
              <div className="font-semibold text-bc-equal">
                New files to create ({filesToCreate.length})
              </div>
              <ul className="mt-1 max-h-28 overflow-auto list-disc space-y-0.5 pl-4 font-mono text-[11px]">
                {filesToCreate.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </div>
          )}

          {filesToDelete.length > 0 && (
            <div className="rounded-lg border border-bc-diff/40 bg-bc-diff/5 p-3">
              <div className="font-semibold text-bc-diff">
                Files to delete ({filesToDelete.length})
              </div>
              <ul className="mt-1 max-h-28 overflow-auto list-disc space-y-0.5 pl-4 font-mono text-[11px]">
                {filesToDelete.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            data-testid="patch-confirm-cancel"
            onClick={onCancel}
            className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-xs font-medium text-bc-text"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="patch-confirm-proceed"
            onClick={onConfirm}
            className="btn-primary rounded-md px-3 py-1.5 text-xs font-semibold text-white"
          >
            Confirm &amp; Apply
          </button>
        </div>
      </div>
    </div>
  );
}

interface PatchRejectsModalProps {
  rejects: RejectFile;
  onCopy: () => void;
  onSave: () => Promise<void>;
  onClose: () => void;
}

export function PatchRejectsModal({ rejects, onCopy, onSave, onClose }: PatchRejectsModalProps) {
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const handleCopy = () => {
    onCopy();
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(null);
    try {
      await onSave();
      setSavedMsg("Saved reject file.");
    } catch (e) {
      setSavedMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="patch-rejects-title"
      data-testid="patch-rejects-modal"
    >
      <div className="flex max-h-[80vh] w-full max-w-3xl flex-col rounded-xl border border-bc-border bg-bc-panel p-5 shadow-xl">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 id="patch-rejects-title" className="text-sm font-semibold text-bc-text">
              Rejected hunks ({rejects.hunks.length})
            </h2>
            <p className="text-xs text-bc-text-muted font-mono">{rejects.path}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close rejects dialog"
            className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text"
          >
            <X size={15} />
          </button>
        </div>

        <pre
          data-testid="patch-rejects-text"
          className="mt-3 flex-1 overflow-auto rounded-lg border border-bc-border bg-bc-bg p-3 font-mono text-xs leading-5 text-bc-text"
        >
          {rejects.text}
        </pre>

        <div className="mt-4 flex items-center justify-between gap-2">
          <div className="text-xs text-bc-text-muted">{savedMsg ?? ""}</div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="patch-rejects-copy"
              onClick={handleCopy}
              className="toolbar-btn flex items-center gap-1.5 rounded-md border border-bc-border px-3 py-1.5 text-xs font-medium text-bc-text"
            >
              <Copy size={13} /> {copied ? "Copied" : "Copy .rej"}
            </button>
            <button
              type="button"
              data-testid="patch-rejects-save"
              disabled={saving}
              onClick={() => void handleSave()}
              className="btn-primary flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold text-white"
            >
              <Download size={13} /> {saving ? "Saving…" : "Save .rej"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
