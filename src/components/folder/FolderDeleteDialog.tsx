import { useState, useEffect } from "react";
import { Trash2, AlertTriangle } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { PERMANENT_DELETE_TYPED_THRESHOLD } from "@/lib/folder";

export interface DeleteTargetSummary {
  side: "left" | "right";
  paths: string[];
  files: number;
  dirs: number;
  bytes: number;
  canTrash: boolean;
  defaultToTrash: boolean;
  skipped?: readonly { relativePath: string; reason: string }[];
}

export interface FolderDeleteDialogProps {
  target: DeleteTargetSummary;
  onConfirm: (opts: { toTrash: boolean }) => void;
  onCancel: () => void;
}

export function FolderDeleteDialog({
  target,
  onConfirm,
  onCancel,
}: FolderDeleteDialogProps) {
  const [toTrash, setToTrash] = useState(target.canTrash && target.defaultToTrash);
  const [typedConfirm, setTypedConfirm] = useState("");
  const [showAll, setShowAll] = useState(false);

  const requiresTypedConfirm =
    !toTrash && (target.dirs > 0 || target.files > PERMANENT_DELETE_TYPED_THRESHOLD);
  const canSubmit = !requiresTypedConfirm || typedConfirm.trim().toUpperCase() === "DELETE";
  const compactLimit = target.paths.length > 20 ? 20 : 6;
  const visiblePaths = showAll ? target.paths : target.paths.slice(0, compactLimit);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-delete-dialog-title"
        data-testid="folder-delete-dialog"
        className="w-full max-w-md rounded-lg border border-bc-border bg-bc-panel p-4 shadow-xl"
      >
        <div className="mb-2 flex items-center gap-2">
          {toTrash ? (
            <Trash2 size={16} className="text-bc-blue" />
          ) : (
            <AlertTriangle size={16} className="text-red-500" />
          )}
          <h3 id="folder-delete-dialog-title" className="font-semibold text-sm">
            {toTrash ? "Move to Trash?" : "Permanently delete?"}
          </h3>
        </div>

        <p className="mb-2 text-sm text-bc-text-muted">
          {toTrash ? "Move" : "Permanently delete"} from{" "}
          <span className="font-mono text-bc-text">{target.side.toUpperCase()}</span>:
        </p>

        <div
          data-testid="folder-delete-totals"
          className="mb-3 rounded border border-bc-border/60 bg-bc-bg/50 px-3 py-2 text-xs font-mono tabular-nums"
        >
          <div>
            Files: <span className="text-bc-text font-semibold">{target.files}</span>
            {target.dirs > 0 && (
              <>
                {" · "}Folders: <span className="text-bc-text font-semibold">{target.dirs}</span>
              </>
            )}
            {" · "}Total size:{" "}
            <span className="text-bc-text font-semibold">{formatBytes(target.bytes)}</span>
          </div>
          <ul className="mt-1.5 max-h-28 list-disc overflow-auto pl-4 text-bc-text-muted">
            {visiblePaths.map((p) => (
              <li key={p} className="truncate">
                {p}
              </li>
            ))}
          </ul>
          {target.paths.length > compactLimit && (
            <button
              type="button"
              data-testid="delete-show-all"
              onClick={() => setShowAll((v) => !v)}
              className="mt-1 text-[11px] font-sans text-bc-blue hover:underline"
            >
              {showAll ? "Show fewer" : `Show all (${target.paths.length})`}
            </button>
          )}
        </div>

        {target.skipped && target.skipped.length > 0 && (
          <div className="mb-3 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-200">
            Skipped {target.skipped.length} item(s) not present on {target.side}
          </div>
        )}

        {target.canTrash && (
          <div className="mb-3 space-y-1.5 text-xs">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="radio"
                name="delete-mode"
                checked={toTrash}
                onChange={() => setToTrash(true)}
                data-testid="delete-mode-trash"
              />
              <span>
                Move to reversible Trash <span className="text-bc-text-muted">(can Undo)</span>
              </span>
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="radio"
                name="delete-mode"
                checked={!toTrash}
                onChange={() => setToTrash(false)}
                data-testid="delete-mode-permanent"
              />
              <span className="text-bc-diff">Permanently delete (cannot be undone)</span>
            </label>
          </div>
        )}

        {requiresTypedConfirm && (
          <div className="mb-3 rounded border border-red-500/40 bg-red-500/10 p-2.5 text-xs">
            <label className="block mb-1 text-red-700 dark:text-red-300">
              Type <span className="font-mono font-bold">DELETE</span> to permanently delete{" "}
              {target.dirs > 0 ? "folder(s)" : `${target.files} files`}:
            </label>
            <input
              type="text"
              value={typedConfirm}
              onChange={(e) => setTypedConfirm(e.target.value)}
              placeholder="DELETE"
              autoFocus
              data-testid="delete-typed-confirm"
              className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-xs outline-none focus:border-red-500"
            />
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            data-testid="delete-confirm-button"
            onClick={() => onConfirm({ toTrash })}
            className={`rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40 ${
              toTrash
                ? "bg-bc-blue hover:bg-bc-blue/90"
                : "bg-red-600 hover:bg-red-700"
            }`}
          >
            {toTrash ? "Move to Trash" : "Delete permanently"}
          </button>
        </div>
      </div>
    </div>
  );
}
