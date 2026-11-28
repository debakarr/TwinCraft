import { useEffect, useState } from "react";
import { AlertTriangle, Camera, ShieldAlert, Trash2 } from "lucide-react";
import { formatBytes } from "@/lib/format";
import {
  PERMANENT_DELETE_TYPED_THRESHOLD,
  type FolderMergeOutputMode,
  type FolderMergePlan,
} from "@/lib/folder";
import { FormattedMessage, useT } from "@/lib/i18n";

export interface FolderMergeConfirmDialogProps {
  plan: FolderMergePlan;
  outputMode: FolderMergeOutputMode;
  outputRoot: string;
  writeWithConflicts: boolean;
  mirrorOutput: boolean;
  canTrashOutput: boolean;
  defaultToTrash?: boolean;
  createBackupSnapshot: boolean;
  onConfirm: (opts: {
    toTrash: boolean;
    confirmPermanentDelete: boolean;
    confirmInPlace: boolean;
  }) => void;
  onCancel: () => void;
}

const CODE = {
  code: (chunk: string) => <span className="font-mono font-semibold text-bc-text">{chunk}</span>,
};

export function FolderMergeConfirmDialog({
  plan,
  outputMode,
  outputRoot,
  writeWithConflicts,
  mirrorOutput,
  canTrashOutput,
  defaultToTrash = true,
  createBackupSnapshot,
  onConfirm,
  onCancel,
}: FolderMergeConfirmDialogProps) {
  const tr = useT();
  const actionable = plan.entries.filter((e) => !e.isContainerDir);
  const copyCount = actionable.filter(
    (e) =>
      e.resolution === "take-left" ||
      e.resolution === "take-right" ||
      (e.resolution === "take-base" && e.state !== "unchanged")
  ).length;
  const mergeContentCount = actionable.filter((e) => e.resolution === "merge-content").length;
  const deleteItems = actionable.filter((e) => e.resolution === "delete");
  const conflictMarkerCount = writeWithConflicts
    ? actionable.filter((e) => e.resolution === "unresolved" && e.contentMergeable && e.kind === "file").length
    : 0;
  const skippedConflictCount = writeWithConflicts
    ? actionable.filter((e) => e.resolution === "unresolved" && (!e.contentMergeable || e.kind !== "file")).length
    : 0;

  const isInPlace = outputMode === "left" || outputMode === "right";
  const [toTrash, setToTrash] = useState(canTrashOutput && defaultToTrash);
  const [inPlaceAck, setInPlaceAck] = useState(!isInPlace);
  const [typedConfirm, setTypedConfirm] = useState("");

  const deleteDirCount = deleteItems.filter((e) => e.kind === "dir").length;
  const deleteFileCount = deleteItems.length - deleteDirCount;
  const requiresTypedConfirm =
    deleteItems.length > 0 &&
    !toTrash &&
    (deleteDirCount > 0 || deleteFileCount > PERMANENT_DELETE_TYPED_THRESHOLD);

  const canSubmit =
    inPlaceAck &&
    (!requiresTypedConfirm || typedConfirm.trim().toUpperCase() === "DELETE");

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
        aria-labelledby="folder-merge-confirm-title"
        data-testid="folder-merge-confirm-dialog"
        className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-lg border border-bc-border bg-bc-panel shadow-xl"
      >
        <div className="flex items-center gap-2 border-b border-bc-border px-4 py-3">
          {isInPlace || (deleteItems.length > 0 && !toTrash) ? (
            <ShieldAlert size={16} className="text-amber-500" />
          ) : (
            <AlertTriangle size={16} className="text-bc-blue" />
          )}
          <h3 id="folder-merge-confirm-title" className="text-sm font-semibold">
            {tr("folderMerge.confirm.title")}
          </h3>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs">
          <div className="rounded border border-bc-border/70 bg-bc-bg/50 p-2.5">
            <div className="font-medium text-bc-text">
              {outputMode === "separate"
                ? tr("folderMerge.output.modeSeparate")
                : outputMode === "left"
                  ? tr("folderMerge.output.modeLeft")
                  : tr("folderMerge.output.modeRight")}
            </div>
            <div className="mt-1 truncate font-mono text-[11px] text-bc-text-muted">{outputRoot}</div>
          </div>

          <ul className="list-disc space-y-1 pl-5">
            <li>
              <FormattedMessage
                id="folder.mergeConfirm.copyWrite"
                values={{ count: copyCount, size: formatBytes(plan.bytesToWrite) }}
                components={CODE}
              />
            </li>
            {mergeContentCount > 0 && (
              <li>
                <FormattedMessage
                  id="folder.mergeConfirm.contentMerged"
                  values={{ count: mergeContentCount }}
                  components={CODE}
                />
              </li>
            )}
            {deleteItems.length > 0 && (
              <li className="text-bc-diff">
                <FormattedMessage
                  id={toTrash ? "folder.mergeConfirm.deleteTrash" : "folder.mergeConfirm.deletePermanent"}
                  values={{ count: deleteItems.length }}
                  components={CODE}
                />
              </li>
            )}
            {conflictMarkerCount > 0 && (
              <li className="text-amber-600 dark:text-amber-400">
                <FormattedMessage
                  id="folder.mergeConfirm.withMarkers"
                  values={{ count: conflictMarkerCount }}
                  components={CODE}
                />
              </li>
            )}
            {skippedConflictCount > 0 && (
              <li className="text-amber-600 dark:text-amber-400">
                <FormattedMessage
                  id="folder.mergeConfirm.skipUnresolved"
                  values={{ count: skippedConflictCount }}
                  components={CODE}
                />
              </li>
            )}
            {mirrorOutput && (
              <li className="text-bc-diff">{tr("folder.mergeConfirm.mirror")}</li>
            )}
          </ul>

          {isInPlace && (
            <div
              data-testid="folder-merge-inplace-warning"
              className="rounded border border-amber-500/40 bg-amber-500/10 p-2.5 space-y-2"
            >
              <div className="flex items-start gap-2 text-amber-800 dark:text-amber-200">
                <Camera size={14} className="mt-0.5 shrink-0" />
                <span>
                  {tr("folderMerge.confirm.inPlaceWarning", {
                    side: outputMode === "left" ? tr("common.side.left") : tr("common.side.right"),
                  })}
                  {createBackupSnapshot ? ` ${tr("folder.mergeConfirm.backupNote")}` : ""}
                </span>
              </div>
              <label className="flex cursor-pointer items-center gap-2 font-medium text-bc-text">
                <input
                  type="checkbox"
                  checked={inPlaceAck}
                  onChange={(e) => setInPlaceAck(e.target.checked)}
                  data-testid="folder-merge-inplace-ack"
                />
                <span>{tr("folderMerge.confirm.inPlaceAck")}</span>
              </label>
            </div>
          )}

          {deleteItems.length > 0 && (
            <div className="rounded border border-red-500/30 bg-red-500/5 p-2.5">
              <div className="flex items-center gap-1.5 font-medium text-bc-text">
                <Trash2 size={13} className="text-red-500" />
                {tr("sync.confirm.deleteWarning")} ({deleteItems.length})
              </div>
              <ul className="mt-1.5 max-h-28 list-disc space-y-0.5 overflow-auto pl-4 font-mono text-[11px] text-bc-text-muted">
                {deleteItems.slice(0, 8).map((it) => (
                  <li key={it.path} className="truncate">
                    {it.path}
                  </li>
                ))}
                {deleteItems.length > 8 && <li className="italic">{tr("folder.mergeConfirm.andMore", { count: deleteItems.length - 8 })}</li>}
              </ul>
              {canTrashOutput && (
                <div className="mt-2 space-y-1 border-t border-bc-border/50 pt-2">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="radio"
                      name="merge-delete-mode"
                      checked={toTrash}
                      onChange={() => setToTrash(true)}
                    />
                    <span>{tr("folder.mergeConfirm.modeTrash")}</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="radio"
                      name="merge-delete-mode"
                      checked={!toTrash}
                      onChange={() => setToTrash(false)}
                    />
                    <span className="text-bc-diff">{tr("folder.mergeConfirm.modePermanent")}</span>
                  </label>
                </div>
              )}
            </div>
          )}

          {requiresTypedConfirm && (
            <div className="rounded border border-red-500/40 bg-red-500/10 p-2.5">
              <label className="mb-1 block text-red-700 dark:text-red-300">
                {tr("sync.confirm.typedPrompt")}
              </label>
              <input
                type="text"
                value={typedConfirm}
                onChange={(e) => setTypedConfirm(e.target.value)}
                placeholder="DELETE"
                data-testid="folder-merge-typed-confirm"
                className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-xs outline-none focus:border-red-500"
              />
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-bc-border px-4 py-3">
          <button
            type="button"
            onClick={onCancel}
            data-testid="folder-merge-confirm-cancel"
            className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
          >
            {tr("common.action.cancel")}
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            data-testid="folder-merge-confirm-submit"
            onClick={() =>
              onConfirm({
                toTrash,
                confirmPermanentDelete: !toTrash && deleteItems.length > 0,
                confirmInPlace: isInPlace ? inPlaceAck : false,
              })
            }
            className="rounded-md bg-bc-blue px-3 py-1.5 text-sm font-medium text-white hover:bg-bc-blue/90 disabled:opacity-40"
          >
            {tr("folderMerge.action.execute")}
          </button>
        </div>
      </div>
    </div>
  );
}
