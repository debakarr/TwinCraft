import { useState } from "react";
import { RotateCcw, ChevronRight, ChevronDown, Trash2 } from "lucide-react";
import { basenameFsPath } from "@/lib/fs";
import { formatTimestamp } from "@/lib/format";
import type { FolderOperation, JournalBatch } from "@/lib/folder";

export interface FolderUndoHistoryPanelProps {
  batches: readonly JournalBatch[];
  readOnly: boolean;
  onUndoBatch: (batchId: string) => void;
  onUndoEntry: (entryId: string) => void;
  onClearHistory: () => void;
}

function describeOperation(op: FolderOperation): string {
  switch (op.kind) {
    case "copy":
      return `Copy ${basenameFsPath(op.from)} → ${basenameFsPath(op.to)}`;
    case "move":
      return `Move ${basenameFsPath(op.from)} → ${basenameFsPath(op.to)}`;
    case "delete":
      return `${op.toTrash ? "Trash" : "Delete"} ${basenameFsPath(op.path)}`;
    case "mkdir":
      return `New folder ${basenameFsPath(op.path)}`;
    case "rename":
      return `Rename ${basenameFsPath(op.from)} → ${basenameFsPath(op.to)}`;
    case "touch":
      return `Touch ${basenameFsPath(op.path)}`;
    case "chmod":
      return `Chmod ${basenameFsPath(op.path)} (${(op.mode & 0o7777).toString(8).padStart(4, "0")})`;
    case "duplicate":
      return `Duplicate ${basenameFsPath(op.path)}`;
    case "write":
      return `Write ${basenameFsPath(op.path)}`;
  }
}

export function FolderUndoHistoryPanel({
  batches,
  readOnly,
  onUndoBatch,
  onUndoEntry,
  onClearHistory,
}: FolderUndoHistoryPanelProps) {
  const [expandedBatches, setExpandedBatches] = useState<Set<string>>(() => new Set());

  const toggle = (id: string) => {
    setExpandedBatches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (batches.length === 0) {
    return (
      <div
        data-testid="folder-undo-history-empty"
        className="flex h-full items-center justify-center p-4 text-xs text-bc-text-muted"
      >
        No folder operations recorded in this session yet.
      </div>
    );
  }

  const ordered = [...batches].reverse();

  return (
    <div data-testid="folder-undo-history-panel" className="flex h-full flex-col text-xs">
      <div className="flex items-center justify-between border-b border-bc-border/60 px-3 py-1.5">
        <span className="text-bc-text-muted">
          {batches.length} batch{batches.length === 1 ? "" : "es"} recorded (bounded, metadata only)
        </span>
        <button
          type="button"
          onClick={onClearHistory}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
        >
          <Trash2 size={11} /> Clear
        </button>
      </div>
      <div className="flex-1 overflow-auto divide-y divide-bc-border/40">
        {ordered.map((batch) => {
          const isOpen = expandedBatches.has(batch.batchId);
          const hasReversible =
            !batch.undone && batch.entries.some((e) => e.status === "done" && e.inverse !== null);
          return (
            <div key={batch.batchId} data-testid={`undo-batch-${batch.batchId}`} className="px-3 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => toggle(batch.batchId)}
                  className="flex min-w-0 items-center gap-1.5 text-left font-medium text-bc-text hover:text-bc-blue"
                >
                  {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span className="truncate">{batch.label}</span>
                  <span className="shrink-0 font-mono text-[10px] text-bc-text-muted">
                    ({batch.entries.length} item{batch.entries.length === 1 ? "" : "s"})
                  </span>
                  {batch.undone && (
                    <span className="shrink-0 rounded bg-bc-border/50 px-1 py-px text-[10px] text-bc-text-muted">
                      Undone
                    </span>
                  )}
                </button>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-[10px] text-bc-text-muted tabular-nums">
                    {formatTimestamp(batch.at)}
                  </span>
                  <button
                    type="button"
                    disabled={readOnly || !hasReversible}
                    onClick={() => onUndoBatch(batch.batchId)}
                    data-testid={`undo-batch-btn-${batch.batchId}`}
                    className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-0.5 text-[11px] font-medium hover:bg-bc-border/40 disabled:opacity-40"
                  >
                    <RotateCcw size={11} /> Undo batch
                  </button>
                </div>
              </div>
              {isOpen && (
                <ul className="mt-1.5 space-y-1 pl-5">
                  {batch.entries.map((entry) => {
                    const canUndoItem = !batch.undone && entry.status === "done" && entry.inverse !== null;
                    return (
                      <li
                        key={entry.id}
                        className="flex items-center justify-between gap-2 rounded bg-bc-bg/40 px-2 py-1"
                      >
                        <span className="truncate font-mono text-[11px]">
                          {describeOperation(entry.operation)}
                          {entry.status === "failed" && (
                            <span className="ml-1.5 text-bc-diff">[failed]</span>
                          )}
                          {entry.status === "done" && entry.inverse === null && (
                            <span className="ml-1.5 text-bc-text-muted">[non-reversible]</span>
                          )}
                        </span>
                        {canUndoItem && (
                          <button
                            type="button"
                            disabled={readOnly}
                            onClick={() => onUndoEntry(entry.id)}
                            className="shrink-0 rounded border border-bc-border px-1.5 py-px text-[10px] hover:bg-bc-border/40 disabled:opacity-40"
                          >
                            Undo item
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
