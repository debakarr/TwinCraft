import { useState } from "react";
import { RotateCcw, ChevronRight, ChevronDown, Trash2 } from "lucide-react";
import { basenameFsPath } from "@/lib/fs";
import { formatTimestamp } from "@/lib/format";
import type { FolderOperation, JournalBatch } from "@/lib/folder";
import { useT } from "@/lib/i18n";

export interface FolderUndoHistoryPanelProps {
  batches: readonly JournalBatch[];
  readOnly: boolean;
  onUndoBatch: (batchId: string) => void;
  onUndoEntry: (entryId: string) => void;
  onClearHistory: () => void;
}

function describeOperation(op: FolderOperation, tr: ReturnType<typeof useT>): string {
  const name = (p: string) => basenameFsPath(p);
  switch (op.kind) {
    case "copy":
      return tr("folder.history.op.copy", { from: name(op.from), to: name(op.to) });
    case "move":
      return tr("folder.history.op.move", { from: name(op.from), to: name(op.to) });
    case "delete":
      return tr(op.toTrash ? "folder.history.op.trash" : "folder.history.op.delete", {
        name: name(op.path),
      });
    case "mkdir":
      return tr("folder.history.op.mkdir", { name: name(op.path) });
    case "rename":
      return tr("folder.history.op.rename", { from: name(op.from), to: name(op.to) });
    case "touch":
      return tr("folder.history.op.touch", { name: name(op.path) });
    case "chmod":
      return tr("folder.history.op.chmod", {
        name: name(op.path),
        mode: (op.mode & 0o7777).toString(8).padStart(4, "0"),
      });
    case "duplicate":
      return tr("folder.history.op.duplicate", { name: name(op.path) });
    case "write":
      return tr("folder.history.op.write", { name: name(op.path) });
  }
}

export function FolderUndoHistoryPanel({
  batches,
  readOnly,
  onUndoBatch,
  onUndoEntry,
  onClearHistory,
}: FolderUndoHistoryPanelProps) {
  const tr = useT();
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
        className="flex h-full items-center justify-center p-4 text-xs text-tc-text-muted"
      >
        {tr("folder.history.empty")}
      </div>
    );
  }

  const ordered = [...batches].reverse();

  return (
    <div data-testid="folder-undo-history-panel" className="flex h-full flex-col text-xs">
      <div className="flex items-center justify-between border-b border-tc-border/60 px-3 py-1.5">
        <span className="text-tc-text-muted">
          {tr("folder.history.batches", { count: batches.length })}
        </span>
        <button
          type="button"
          onClick={onClearHistory}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-tc-text-muted hover:bg-tc-border/40 hover:text-tc-text"
        >
          <Trash2 size={11} /> {tr("folder.history.clear")}
        </button>
      </div>
      <div className="flex-1 overflow-auto divide-y divide-tc-border/40">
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
                  className="flex min-w-0 items-center gap-1.5 text-left font-medium text-tc-text hover:text-tc-blue"
                >
                  {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span className="truncate">{batch.label}</span>
                  <span className="shrink-0 font-mono text-[10px] text-tc-text-muted">
                    {tr("folder.history.items", { count: batch.entries.length })}
                  </span>
                  {batch.undone && (
                    <span className="shrink-0 rounded bg-tc-border/50 px-1 py-px text-[10px] text-tc-text-muted">
                      {tr("folder.history.undone")}
                    </span>
                  )}
                </button>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-[10px] text-tc-text-muted tabular-nums">
                    {formatTimestamp(batch.at)}
                  </span>
                  <button
                    type="button"
                    disabled={readOnly || !hasReversible}
                    onClick={() => onUndoBatch(batch.batchId)}
                    data-testid={`undo-batch-btn-${batch.batchId}`}
                    className="inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-[11px] font-medium hover:bg-tc-border/40 disabled:opacity-40"
                  >
                    <RotateCcw size={11} /> {tr("folder.history.undoBatch")}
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
                        className="flex items-center justify-between gap-2 rounded bg-tc-bg/40 px-2 py-1"
                      >
                        <span className="truncate font-mono text-[11px]">
                          {describeOperation(entry.operation, tr)}
                          {entry.status === "failed" && (
                            <span className="ml-1.5 text-tc-diff">{tr("folder.history.failed")}</span>
                          )}
                          {entry.status === "done" && entry.inverse === null && (
                            <span className="ml-1.5 text-tc-text-muted">{tr("folder.history.nonReversible")}</span>
                          )}
                        </span>
                        {canUndoItem && (
                          <button
                            type="button"
                            disabled={readOnly}
                            onClick={() => onUndoEntry(entry.id)}
                            className="shrink-0 rounded border border-tc-border px-1.5 py-px text-[10px] hover:bg-tc-border/40 disabled:opacity-40"
                          >
                            {tr("folder.history.undoItem")}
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
