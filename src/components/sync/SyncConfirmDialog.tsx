import { useEffect, useState } from "react";
import { AlertTriangle, ExternalLink, ShieldAlert, Trash2, ChevronDown, ChevronRight } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { PERMANENT_DELETE_TYPED_THRESHOLD } from "@/lib/folder";
import { isCopyAction, isDeleteAction, isMkdirAction, type SyncPlan } from "@/lib/sync";
import { useT } from "@/lib/i18n";

export interface SyncConfirmDialogProps {
  plan: SyncPlan;
  /** When true, uses `"Confirm mirror"` wording expected by mirror flow. */
  mirrorMode?: boolean;
  canTrashLeft: boolean;
  canTrashRight: boolean;
  defaultToTrash?: boolean;
  onConfirm: (opts: { toTrash: boolean; confirmPermanentDelete: boolean }) => void;
  onOpenSyncView?: () => void;
  onCancel: () => void;
}

export function SyncConfirmDialog({
  plan,
  mirrorMode = false,
  canTrashLeft,
  canTrashRight,
  defaultToTrash = true,
  onConfirm,
  onOpenSyncView,
  onCancel,
}: SyncConfirmDialogProps) {
  const tr = useT();
  const deleteItems = plan.items.filter((it) => isDeleteAction(it.action));
  const copyItems = plan.items.filter((it) => isCopyAction(it.action));
  const mkdirItems = plan.items.filter((it) => isMkdirAction(it.action));
  const overwriteCount = copyItems.filter(
    (it) => it.status !== "left-only" && it.status !== "right-only"
  ).length;

  const hasDeleteLeft = deleteItems.some((it) => it.action === "delete-left");
  const hasDeleteRight = deleteItems.some((it) => it.action === "delete-right");
  const canTrash =
    (!hasDeleteLeft || canTrashLeft) && (!hasDeleteRight || canTrashRight);

  const [toTrash, setToTrash] = useState(canTrash && defaultToTrash);
  const [typedConfirm, setTypedConfirm] = useState("");
  const [showAllDeletes, setShowAllDeletes] = useState(deleteItems.length <= 8);
  const [showAllCopies, setShowAllCopies] = useState(false);

  const deleteDirCount = deleteItems.filter((it) => it.kind === "dir").length;
  const deleteFileCount = deleteItems.length - deleteDirCount;

  const requiresTypedConfirm =
    deleteItems.length > 0 &&
    !toTrash &&
    (deleteDirCount > 0 || deleteFileCount > PERMANENT_DELETE_TYPED_THRESHOLD);

  const canSubmit =
    copyItems.length + deleteItems.length + mkdirItems.length > 0 &&
    (!requiresTypedConfirm || typedConfirm.trim().toUpperCase() === "DELETE");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const title = mirrorMode ? tr("sync.confirm.mirrorTitle") : tr("sync.confirm.title");

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-confirm-dialog-title"
        data-testid="sync-confirm-dialog"
        className="flex max-h-[84vh] w-full max-w-xl flex-col rounded-lg border border-bc-border bg-bc-panel shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-bc-border px-4 py-3">
          <div className="flex items-center gap-2">
            {deleteItems.length > 0 && !toTrash ? (
              <ShieldAlert size={16} className="text-red-500" />
            ) : (
              <AlertTriangle size={16} className="text-bc-blue" />
            )}
            <h3 id="sync-confirm-dialog-title" className="text-sm font-semibold">
              {title}
            </h3>
          </div>
          {onOpenSyncView && (
            <button
              type="button"
              onClick={onOpenSyncView}
              data-testid="sync-confirm-open-workspace"
              className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 text-xs font-medium text-bc-blue hover:bg-bc-blue/10"
            >
              <ExternalLink size={12} /> Open in Sync View
            </button>
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-sm">
          {mirrorMode && (
            <p className="text-bc-text-muted">
              Make the RIGHT folder identical to the LEFT folder:
            </p>
          )}

          <ul className="list-disc space-y-1 pl-5 text-xs">
            <li>
              Copy <span className="font-mono font-semibold text-bc-text">{copyItems.length}</span>{" "}
              file(s) ({formatBytes(plan.bytesToCopy)})
              {mirrorMode ? " to the right" : ""}
              {overwriteCount > 0 ? `, overwriting ${overwriteCount} existing` : ""}
            </li>
            {mkdirItems.length > 0 && (
              <li>
                Create <span className="font-mono font-semibold text-bc-text">{mkdirItems.length}</span>{" "}
                empty folder(s)
              </li>
            )}
            {deleteItems.length > 0 && (
              <li className="text-bc-diff">
                {toTrash ? "Trash / delete" : "Permanently delete"}{" "}
                <span className="font-mono font-semibold">{deleteItems.length}</span>{" "}
                {mirrorMode ? "right-only " : ""}item(s)
              </li>
            )}
            {plan.conflicts > 0 && (
              <li className="text-amber-600 dark:text-amber-400">
                Leave <span className="font-mono font-semibold">{plan.conflicts}</span> unresolved conflict(s) untouched
              </li>
            )}
          </ul>

          {copyItems.length > 0 && (
            <div className="rounded border border-bc-border/60 bg-bc-bg/40 p-2 text-xs">
              <button
                type="button"
                onClick={() => setShowAllCopies((s) => !s)}
                className="flex w-full items-center justify-between font-medium text-bc-text"
              >
                <span>Planned copies ({copyItems.length})</span>
                {showAllCopies ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </button>
              {showAllCopies && (
                <ul className="mt-1.5 max-h-32 space-y-0.5 overflow-auto font-mono text-[11px] text-bc-text-muted">
                  {copyItems.map((it) => (
                    <li key={it.path} className="truncate">
                      {it.action === "copy-lr" ? "L→R" : "R→L"} {it.path}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {deleteItems.length > 0 && (
            <div
              data-testid="sync-confirm-delete-list"
              className="rounded border border-red-500/30 bg-red-500/5 p-2.5 text-xs"
            >
              <div className="flex items-center justify-between gap-2 font-medium text-bc-text">
                <span className="inline-flex items-center gap-1.5">
                  <Trash2 size={13} className="text-red-500" />
                  {tr("sync.confirm.deleteWarning")} ({deleteItems.length})
                </span>
                {deleteItems.length > 8 && (
                  <button
                    type="button"
                    onClick={() => setShowAllDeletes((s) => !s)}
                    className="text-[11px] text-bc-blue hover:underline"
                  >
                    {showAllDeletes ? "Collapse" : `Show all ${deleteItems.length}`}
                  </button>
                )}
              </div>
              <ul className="mt-1.5 max-h-36 list-disc space-y-0.5 overflow-auto pl-4 font-mono text-[11px] text-bc-text-muted">
                {(showAllDeletes ? deleteItems : deleteItems.slice(0, 8)).map((it) => (
                  <li key={`${it.action}:${it.path}`} className="truncate">
                    [{it.action === "delete-left" ? "L" : "R"}] {it.path}
                  </li>
                ))}
                {!showAllDeletes && deleteItems.length > 8 && (
                  <li className="italic">…and {deleteItems.length - 8} more</li>
                )}
              </ul>

              {canTrash ? (
                <div className="mt-2.5 space-y-1 border-t border-bc-border/50 pt-2">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="radio"
                      name="sync-delete-mode"
                      checked={toTrash}
                      onChange={() => setToTrash(true)}
                      data-testid="sync-delete-mode-trash"
                    />
                    <span>
                      Move to reversible Trash <span className="text-bc-text-muted">(supports Undo Sync)</span>
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="radio"
                      name="sync-delete-mode"
                      checked={!toTrash}
                      onChange={() => setToTrash(false)}
                      data-testid="sync-delete-mode-permanent"
                    />
                    <span className="text-bc-diff">Permanently delete (cannot be undone)</span>
                  </label>
                </div>
              ) : (
                <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-300">
                  Provider does not support reversible Trash; deletions will be permanent.
                </p>
              )}
            </div>
          )}

          {requiresTypedConfirm && (
            <div className="rounded border border-red-500/40 bg-red-500/10 p-2.5 text-xs">
              <label className="mb-1 block text-red-700 dark:text-red-300">
                {tr("sync.confirm.typedPrompt")}
              </label>
              <input
                type="text"
                value={typedConfirm}
                onChange={(e) => setTypedConfirm(e.target.value)}
                placeholder="DELETE"
                autoFocus
                data-testid="sync-delete-typed-confirm"
                className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-xs outline-none focus:border-red-500"
              />
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-bc-border px-4 py-3">
          <button
            type="button"
            onClick={onCancel}
            data-testid="sync-confirm-cancel"
            className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            data-testid="sync-confirm-submit"
            onClick={() =>
              onConfirm({
                toTrash,
                confirmPermanentDelete: !toTrash && deleteItems.length > 0,
              })
            }
            className={`rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40 ${
              deleteItems.length > 0 && !toTrash
                ? "bg-red-600 hover:bg-red-700"
                : "bg-bc-blue hover:bg-bc-blue/90"
            }`}
          >
            {mirrorMode ? "Mirror" : "Confirm Sync"}
          </button>
        </div>
      </div>
    </div>
  );
}
