import { useEffect, useState } from "react";
import { clsx } from "clsx";
import { ArrowDown, ArrowUp, GripVertical, RotateCcw, Save, X } from "lucide-react";
import {
  COLUMN_DEFINITION_MAP,
  isColumnSupported,
  moveColumnByOffset,
  reorderColumns,
  toggleColumnVisibility,
  type ColumnId,
  type ColumnRequirement,
  type ColumnState,
} from "@/lib/folder/columns";

export type StatusLabelMode = "icon" | "icon-text";

export interface FolderColumnChooserProps {
  columns: ColumnState[];
  supportedRequirements: ReadonlySet<ColumnRequirement>;
  directoriesFirst: boolean;
  statusLabelMode: StatusLabelMode;
  onChangeColumns: (next: ColumnState[]) => void;
  onResetColumns: () => void;
  onSaveAsDefault: () => void;
  onToggleDirectoriesFirst: (next: boolean) => void;
  onChangeStatusLabelMode: (mode: StatusLabelMode) => void;
  onClose: () => void;
}

export function FolderColumnChooser({
  columns,
  supportedRequirements,
  directoriesFirst,
  statusLabelMode,
  onChangeColumns,
  onResetColumns,
  onSaveAsDefault,
  onToggleDirectoriesFirst,
  onChangeStatusLabelMode,
  onClose,
}: FolderColumnChooserProps) {
  const [draggingId, setDraggingId] = useState<ColumnId | null>(null);
  const [dragOverId, setDragOverId] = useState<ColumnId | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const ordered = [...columns].sort((a, b) => a.order - b.order);

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Configure folder columns"
        data-testid="folder-columns-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-md flex-col rounded-lg border border-tc-border bg-tc-panel shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-tc-border px-4 py-3">
          <div>
            <h3 className="text-sm font-semibold text-tc-text">Columns &amp; Display</h3>
            <p className="text-xs text-tc-text-muted">
              Show, hide, or drag to reorder columns. Unsupported columns stay hidden automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close column chooser"
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
          <div className="space-y-1" role="list" aria-label="Folder columns">
            {ordered.map((col, idx) => {
              const def = COLUMN_DEFINITION_MAP[col.id];
              if (!def) return null;
              const isName = col.id === "name";
              const supported = isColumnSupported(def, supportedRequirements);
              const isDragTarget = dragOverId === col.id && draggingId !== col.id && !isName;

              return (
                <div
                  key={col.id}
                  role="listitem"
                  data-testid={`column-chooser-item-${col.id}`}
                  draggable={!isName}
                  onDragStart={() => {
                    if (!isName) setDraggingId(col.id);
                  }}
                  onDragOver={(e) => {
                    if (!isName && draggingId && draggingId !== col.id) {
                      e.preventDefault();
                      setDragOverId(col.id);
                    }
                  }}
                  onDragLeave={() => {
                    if (dragOverId === col.id) setDragOverId(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (draggingId && draggingId !== col.id && !isName) {
                      onChangeColumns(reorderColumns(ordered, draggingId, col.id));
                    }
                    setDraggingId(null);
                    setDragOverId(null);
                  }}
                  onDragEnd={() => {
                    setDraggingId(null);
                    setDragOverId(null);
                  }}
                  className={clsx(
                    "flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors",
                    isDragTarget
                      ? "border-tc-blue bg-tc-blue/10"
                      : "border-tc-border/60 bg-tc-bg/40",
                    !supported && "opacity-60"
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={clsx(
                        "text-tc-text-muted",
                        isName ? "opacity-30" : "cursor-grab"
                      )}
                      aria-hidden="true"
                    >
                      <GripVertical size={13} />
                    </span>
                    <label className="flex min-w-0 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isName ? true : col.visible && supported}
                        disabled={isName || !supported}
                        data-testid={`column-toggle-${col.id}`}
                        onChange={() => onChangeColumns(toggleColumnVisibility(ordered, col.id))}
                        className="rounded border-tc-border"
                      />
                      <span className="truncate font-medium text-tc-text">{def.label}</span>
                    </label>
                    {isName && (
                      <span className="rounded bg-tc-border/70 px-1.5 py-px text-[10px] text-tc-text-muted">
                        Sticky
                      </span>
                    )}
                    {!supported && (
                      <span
                        data-testid={`column-unsupported-${col.id}`}
                        className="rounded border border-tc-border px-1.5 py-px text-[10px] text-tc-text-muted"
                        title="Not available from this provider or comparison mode"
                      >
                        Unavailable
                      </span>
                    )}
                  </div>

                  {!isName && (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={idx <= 1}
                        aria-label={`Move ${def.label} up`}
                        data-testid={`column-move-up-${col.id}`}
                        onClick={() => onChangeColumns(moveColumnByOffset(ordered, col.id, -1))}
                        className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text disabled:opacity-30"
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        disabled={idx >= ordered.length - 1}
                        aria-label={`Move ${def.label} down`}
                        data-testid={`column-move-down-${col.id}`}
                        onClick={() => onChangeColumns(moveColumnByOffset(ordered, col.id, 1))}
                        className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text disabled:opacity-30"
                      >
                        <ArrowDown size={12} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="space-y-2 border-t border-tc-border pt-3 text-xs">
            <label className="flex cursor-pointer items-center justify-between gap-2">
              <span className="text-tc-text">Sort directories before files</span>
              <input
                type="checkbox"
                checked={directoriesFirst}
                data-testid="folder-directories-first-toggle"
                onChange={(e) => onToggleDirectoriesFirst(e.target.checked)}
              />
            </label>

            <div className="flex items-center justify-between gap-2">
              <span className="text-tc-text">Status gutter display</span>
              <select
                value={statusLabelMode}
                data-testid="folder-status-label-mode-select"
                onChange={(e) => onChangeStatusLabelMode(e.target.value as StatusLabelMode)}
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text outline-none focus:border-tc-blue"
              >
                <option value="icon">Icon only</option>
                <option value="icon-text">Icon + label</option>
              </select>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-tc-border px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="column-reset-btn"
              onClick={onResetColumns}
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-tc-border px-2.5 py-1 text-xs text-tc-text"
            >
              <RotateCcw size={12} /> Reset
            </button>
            <button
              type="button"
              data-testid="column-save-default-btn"
              onClick={() => {
                onSaveAsDefault();
                setSavedNotice(true);
                setTimeout(() => setSavedNotice(false), 1800);
              }}
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-tc-border px-2.5 py-1 text-xs text-tc-text"
            >
              <Save size={12} /> {savedNotice ? "Saved!" : "Save as default"}
            </button>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-primary rounded-md px-3 py-1 text-xs font-medium text-white"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
