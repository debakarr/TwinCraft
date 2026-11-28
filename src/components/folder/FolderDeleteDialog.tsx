import { useState, useEffect } from "react";
import { Trash2, AlertTriangle } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { PERMANENT_DELETE_TYPED_THRESHOLD } from "@/lib/folder";
import { FormattedMessage, useT } from "@/lib/i18n";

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
  const tr = useT();
  const sideLabel = tr(target.side === "left" ? "folder.side.left" : "folder.side.right");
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
        className="w-full max-w-md rounded-lg border border-tc-border bg-tc-panel p-4 shadow-xl"
      >
        <div className="mb-2 flex items-center gap-2">
          {toTrash ? (
            <Trash2 size={16} className="text-tc-blue" />
          ) : (
            <AlertTriangle size={16} className="text-red-500" />
          )}
          <h3 id="folder-delete-dialog-title" className="font-semibold text-sm">
            {toTrash ? tr("folder.delete.titleTrash") : tr("folder.delete.titlePermanent")}
          </h3>
        </div>

        <p className="mb-2 text-sm text-tc-text-muted">
          {tr(toTrash ? "folder.delete.introTrash" : "folder.delete.introPermanent", {
            side: sideLabel,
          })}
        </p>

        <div
          data-testid="folder-delete-totals"
          className="mb-3 rounded border border-tc-border/60 bg-tc-bg/50 px-3 py-2 text-xs font-mono tabular-nums"
        >
          <div>
            {tr("folder.delete.files")} <span className="text-tc-text font-semibold">{target.files}</span>
            {target.dirs > 0 && (
              <>
                {" · "}{tr("folder.delete.folders")} <span className="text-tc-text font-semibold">{target.dirs}</span>
              </>
            )}
            {" · "}{tr("folder.delete.totalSize")}{" "}
            <span className="text-tc-text font-semibold">{formatBytes(target.bytes)}</span>
          </div>
          <ul className="mt-1.5 max-h-28 list-disc overflow-auto pl-4 text-tc-text-muted">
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
              className="mt-1 text-[11px] font-sans text-tc-blue hover:underline"
            >
              {showAll
                ? tr("folder.delete.showFewer")
                : tr("folder.delete.showAll", { count: target.paths.length })}
            </button>
          )}
        </div>

        {target.skipped && target.skipped.length > 0 && (
          <div className="mb-3 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-200">
            {tr("folder.delete.skipped", { count: target.skipped.length, side: sideLabel })}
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
                {tr("folder.delete.modeTrash")}{" "}
                <span className="text-tc-text-muted">{tr("folder.delete.modeTrashHint")}</span>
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
              <span className="text-tc-diff">{tr("folder.delete.modePermanent")}</span>
            </label>
          </div>
        )}

        {requiresTypedConfirm && (
          <div className="mb-3 rounded border border-red-500/40 bg-red-500/10 p-2.5 text-xs">
            <label className="block mb-1 text-red-700 dark:text-red-300">
              <FormattedMessage
                id="folder.delete.typeToConfirm"
                values={{
                  target:
                    target.dirs > 0
                      ? tr("folder.delete.targetFolders")
                      : tr("folder.delete.targetFiles", { count: target.files }),
                }}
                components={{ code: (c) => <span className="font-mono font-bold">{c}</span> }}
              />
            </label>
            <input
              type="text"
              value={typedConfirm}
              onChange={(e) => setTypedConfirm(e.target.value)}
              placeholder="DELETE"
              autoFocus
              data-testid="delete-typed-confirm"
              className="w-full rounded border border-tc-border bg-tc-bg px-2 py-1 font-mono text-xs outline-none focus:border-red-500"
            />
          </div>
        )}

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
            disabled={!canSubmit}
            data-testid="delete-confirm-button"
            onClick={() => onConfirm({ toTrash })}
            className={`rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40 ${
              toTrash
                ? "bg-tc-blue hover:bg-tc-blue/90"
                : "bg-red-600 hover:bg-red-700"
            }`}
          >
            {toTrash ? tr("folder.delete.confirmTrash") : tr("folder.delete.confirmPermanent")}
          </button>
        </div>
      </div>
    </div>
  );
}
