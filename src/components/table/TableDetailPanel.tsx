import { useMemo } from "react";
import { clsx } from "clsx";
import { ArrowLeft, ArrowRight, X } from "lucide-react";
import {
  computeCellInlineDiff,
  type AlignedColumn,
  type TableDiffRow,
  type TableSide,
} from "@/lib/table";

export interface TableDetailPanelProps {
  row: TableDiffRow;
  column: AlignedColumn;
  colIndex: number;
  canEdit: boolean;
  onCopyCell?: (targetSide: TableSide, value: string) => void;
  onClose: () => void;
}

function renderFullInline(
  text: string,
  segments: ReadonlyArray<{ start: number; end: number }>,
  markClass: string
): React.ReactNode {
  if (segments.length === 0) return text || <span className="italic text-dv-text-muted">(empty)</span>;
  const out: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (s.start > cursor) out.push(<span key={`t-${i}`}>{text.slice(cursor, s.start)}</span>);
    if (s.end > s.start) {
      out.push(
        <mark key={`m-${i}`} className={clsx("rounded-xs px-0.5 text-inherit", markClass)}>
          {text.slice(s.start, s.end)}
        </mark>
      );
    }
    cursor = Math.max(cursor, s.end);
  }
  if (cursor < text.length) out.push(<span key="tail">{text.slice(cursor)}</span>);
  return out;
}

export function TableDetailPanel({
  row,
  column,
  colIndex,
  canEdit,
  onCopyCell,
  onClose,
}: TableDetailPanelProps) {
  const leftVal = row.left && column.left ? row.left.cells[column.left.index] ?? "" : undefined;
  const rightVal = row.right && column.right ? row.right.cells[column.right.index] ?? "" : undefined;
  const leftMeta = row.left && column.left ? row.left.cellMeta?.[column.left.index] : undefined;
  const rightMeta = row.right && column.right ? row.right.cellMeta?.[column.right.index] : undefined;
  const change = row.cells[colIndex] ?? "equal";
  const withinTol = Boolean(row.withinTolerance?.[colIndex]);

  const inline = useMemo(() => {
    if (leftVal === undefined || rightVal === undefined || leftVal === rightVal) {
      return { left: [], right: [] };
    }
    const segs = computeCellInlineDiff(leftVal, rightVal);
    return {
      left: segs
        .filter((s) => s.left_end > s.left_start)
        .map((s) => ({ start: s.left_start, end: s.left_end })),
      right: segs
        .filter((s) => s.right_end > s.right_start)
        .map((s) => ({ start: s.right_start, end: s.right_end })),
    };
  }, [leftVal, rightVal]);

  return (
    <div
      data-testid="table-detail-panel"
      aria-label="Cell and row detail panel"
      className="flex shrink-0 flex-col border-t border-dv-border bg-dv-panel/90 text-xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-dv-border/60 px-3 py-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-dv-text">{column.label}</span>
          <span className="rounded bg-dv-bg px-1.5 py-0.5 font-mono text-[10px] text-dv-text-muted">
            {column.type}
          </span>
          <span className="text-dv-text-muted">
            {row.left ? `Left L${row.left.sourceLine}` : "Left —"} ·{" "}
            {row.right ? `Right L${row.right.sourceLine}` : "Right —"}
          </span>
          {row.rowKey && (
            <span className="rounded bg-dv-bg px-1.5 py-0.5 font-mono text-[10px] text-dv-text-muted">
              Key: {row.rowKey}
            </span>
          )}
          <span
            className={clsx(
              "rounded px-1.5 py-0.5 text-[10px] font-medium capitalize",
              change === "modified" && "bg-amber-500/20 text-amber-800 dark:text-amber-300",
              change === "left-only" && "bg-rose-500/20 text-rose-800 dark:text-rose-300",
              change === "right-only" && "bg-emerald-500/20 text-emerald-800 dark:text-emerald-300",
              change === "equal" && "bg-dv-bg text-dv-text-muted",
              change === "unimportant" && "bg-dv-bg text-dv-text-muted"
            )}
          >
            {withinTol ? "Equal (within tolerance)" : change}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {canEdit && onCopyCell && leftVal !== undefined && row.right && column.right && (
            <button
              type="button"
              onClick={() => onCopyCell("right", leftVal)}
              className="toolbar-btn flex items-center gap-1 rounded border border-dv-border px-1.5 py-0.5 text-[11px] text-dv-text hover:border-dv-blue"
              title="Copy Left cell to Right"
            >
              Copy <ArrowRight size={11} />
            </button>
          )}
          {canEdit && onCopyCell && rightVal !== undefined && row.left && column.left && (
            <button
              type="button"
              onClick={() => onCopyCell("left", rightVal)}
              className="toolbar-btn flex items-center gap-1 rounded border border-dv-border px-1.5 py-0.5 text-[11px] text-dv-text hover:border-dv-blue"
              title="Copy Right cell to Left"
            >
              <ArrowLeft size={11} /> Copy
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close detail panel"
            className="rounded p-0.5 text-dv-text-muted hover:text-dv-text"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <div className="grid max-h-36 grid-cols-2 divide-x divide-dv-border overflow-auto">
        <div className="p-2">
          <div className="mb-1 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-wide text-dv-text-muted">
            <span>Left</span>
            {leftMeta?.formula && (
              <span className="rounded bg-violet-500/15 px-1 font-mono normal-case text-violet-700 dark:text-violet-300">
                Formula: {leftMeta.formula}
              </span>
            )}
            {leftMeta?.mergedWith && (
              <span className="rounded bg-dv-bg px-1 font-mono normal-case">
                Merged: {leftMeta.mergedWith}
              </span>
            )}
          </div>
          <pre className="whitespace-pre-wrap break-all font-mono text-xs text-dv-text">
            {leftVal === undefined ? (
              <span className="italic text-dv-text-muted">(absent)</span>
            ) : (
              renderFullInline(leftVal, inline.left, "bg-rose-500/30 font-semibold")
            )}
          </pre>
        </div>
        <div className="p-2">
          <div className="mb-1 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-wide text-dv-text-muted">
            <span>Right</span>
            {rightMeta?.formula && (
              <span className="rounded bg-violet-500/15 px-1 font-mono normal-case text-violet-700 dark:text-violet-300">
                Formula: {rightMeta.formula}
              </span>
            )}
            {rightMeta?.mergedWith && (
              <span className="rounded bg-dv-bg px-1 font-mono normal-case">
                Merged: {rightMeta.mergedWith}
              </span>
            )}
          </div>
          <pre className="whitespace-pre-wrap break-all font-mono text-xs text-dv-text">
            {rightVal === undefined ? (
              <span className="italic text-dv-text-muted">(absent)</span>
            ) : (
              renderFullInline(rightVal, inline.right, "bg-emerald-500/30 font-semibold")
            )}
          </pre>
        </div>
      </div>
    </div>
  );
}
