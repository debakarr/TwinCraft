import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { clsx } from "clsx";
import { ArrowDown, ArrowUp, KeyRound, SlidersHorizontal } from "lucide-react";
import { VirtualRows, type VirtualRowsHandle, type VirtualRowItem } from "@/components/virtual";
import {
  computeCellInlineDiff,
  type AlignedColumn,
  type ColumnFilter,
  type TableColumnType,
  type TableDiffResult,
  type TableDiffRow,
  type TableFilterOperator,
  type TableSearchMatch,
  type TableSide,
  type TableSortSpec,
} from "@/lib/table";

export interface TableCellCoord {
  viewRowIndex: number;
  colIndex: number;
}

export interface TableSelectionRange {
  start: TableCellCoord;
  end: TableCellCoord;
}

export interface TableGridHandle {
  scrollToRow(viewRowIndex: number, align?: "start" | "center" | "nearest"): void;
}

export interface TableGridProps {
  ref?: React.Ref<TableGridHandle>;
  result: TableDiffResult;
  visibleRowIndices: number[];
  visibleColIndices: number[];
  keyColumns: string[];
  freezeKeyColumns: boolean;
  showFilterRow: boolean;
  columnFilters: Record<number, ColumnFilter>;
  onColumnFilterChange: (colIndex: number, filter: ColumnFilter | null) => void;
  sort: TableSortSpec | null;
  onToggleSort: (colIndex: number) => void;
  onConfigureColumn: (colIndex: number) => void;
  selectedCell: TableCellCoord | null;
  selectionRange: TableSelectionRange | null;
  onSelectCell: (coord: TableCellCoord, extendRange: boolean) => void;
  searchMatchSet: ReadonlySet<string>;
  currentMatch: TableSearchMatch | null;
  canEdit: boolean;
  editSide: TableSide;
  onCommitCellEdit: (
    diffRowIndex: number,
    colIndex: number,
    side: TableSide,
    newValue: string
  ) => void;
  maxFieldDisplayChars?: number;
}

interface GridRowItem extends VirtualRowItem {
  diffRowIndex: number;
}

const ROW_HEIGHT = 30;
const GUTTER_WIDTH = 56;
const DEFAULT_COL_WIDTH = 176;
const HORIZ_OVERSCAN_COLS = 2;

const TYPE_BADGE: Record<TableColumnType, string> = {
  text: "Aa",
  number: "#",
  date: "Date",
  boolean: "T/F",
};

function truncateDisplay(value: string, maxChars: number): string {
  const oneLine = value.includes("\n") ? value.replace(/\r?\n/g, " ↵ ") : value;
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars)}…`;
}

function renderInlineHighlighted(
  text: string,
  segments: ReadonlyArray<{ start: number; end: number }>,
  highlightClass: string
): React.ReactNode {
  if (segments.length === 0) return text;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.start > cursor) {
      nodes.push(<span key={`t-${i}`}>{text.slice(cursor, seg.start)}</span>);
    }
    if (seg.end > seg.start) {
      nodes.push(
        <mark key={`m-${i}`} className={clsx("rounded-xs px-px text-inherit", highlightClass)}>
          {text.slice(seg.start, seg.end)}
        </mark>
      );
    }
    cursor = Math.max(cursor, seg.end);
  }
  if (cursor < text.length) {
    nodes.push(<span key="tail">{text.slice(cursor)}</span>);
  }
  return nodes;
}

function isInSelection(
  viewRowIndex: number,
  colPos: number,
  range: TableSelectionRange | null,
  colPosByIndex: ReadonlyMap<number, number>
): boolean {
  if (!range) return false;
  const r0 = Math.min(range.start.viewRowIndex, range.end.viewRowIndex);
  const r1 = Math.max(range.start.viewRowIndex, range.end.viewRowIndex);
  if (viewRowIndex < r0 || viewRowIndex > r1) return false;
  const c0Pos = colPosByIndex.get(range.start.colIndex);
  const c1Pos = colPosByIndex.get(range.end.colIndex);
  if (c0Pos === undefined || c1Pos === undefined) return false;
  return colPos >= Math.min(c0Pos, c1Pos) && colPos <= Math.max(c0Pos, c1Pos);
}

export function TableGrid({
  ref,
  result,
  visibleRowIndices,
  visibleColIndices,
  keyColumns,
  freezeKeyColumns,
  showFilterRow,
  columnFilters,
  onColumnFilterChange,
  sort,
  onToggleSort,
  onConfigureColumn,
  selectedCell,
  selectionRange,
  onSelectCell,
  searchMatchSet,
  currentMatch,
  canEdit,
  editSide,
  onCommitCellEdit,
  maxFieldDisplayChars = 160,
}: TableGridProps) {
  const virtualRef = useRef<VirtualRowsHandle>(null);
  const hScrollRef = useRef<HTMLDivElement>(null);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(1200);

  // Active inline editor state
  const [editing, setEditing] = useState<{
    viewRowIndex: number;
    diffRowIndex: number;
    colIndex: number;
    side: TableSide;
    draft: string;
  } | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      scrollToRow(viewRowIndex: number, align: "start" | "center" | "nearest" = "nearest") {
        virtualRef.current?.scrollToIndex(viewRowIndex, align);
      },
    }),
    []
  );

  // Track horizontal viewport width for column virtualization.
  useEffect(() => {
    const el = hScrollRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setViewportWidth(el.clientWidth);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const keyColLower = useMemo(
    () => new Set(keyColumns.map((k) => k.trim().toLowerCase())),
    [keyColumns]
  );

  // Split visible columns into frozen (left-pinned) vs scrollable columns.
  const { frozenCols, scrollableCols, orderedColIndices, colPosByIndex } = useMemo(() => {
    const frozen: number[] = [];
    const scrollable: number[] = [];
    for (const colIdx of visibleColIndices) {
      const col = result.columns[colIdx];
      const isKey =
        col &&
        (keyColLower.has(col.key.toLowerCase()) || keyColLower.has(col.label.toLowerCase()));
      if (freezeKeyColumns && isKey) {
        frozen.push(colIdx);
      } else {
        scrollable.push(colIdx);
      }
    }
    const ordered = [...frozen, ...scrollable];
    const map = new Map<number, number>();
    ordered.forEach((cIdx, pos) => map.set(cIdx, pos));
    return {
      frozenCols: frozen,
      scrollableCols: scrollable,
      orderedColIndices: ordered,
      colPosByIndex: map,
    };
  }, [visibleColIndices, result.columns, keyColLower, freezeKeyColumns]);

  const frozenWidth = GUTTER_WIDTH + frozenCols.length * DEFAULT_COL_WIDTH;
  const scrollableTotalWidth = scrollableCols.length * DEFAULT_COL_WIDTH;
  const totalWidth = frozenWidth + scrollableTotalWidth;

  // Compute horizontal virtual slice over `scrollableCols`.
  const availScrollWidth = Math.max(200, viewportWidth - frozenWidth);
  const startColPos = Math.max(0, Math.floor(scrollLeft / DEFAULT_COL_WIDTH) - HORIZ_OVERSCAN_COLS);
  const endColPos = Math.min(
    scrollableCols.length,
    Math.ceil((scrollLeft + availScrollWidth) / DEFAULT_COL_WIDTH) + HORIZ_OVERSCAN_COLS
  );
  const visibleScrollableCols = scrollableCols.slice(startColPos, endColPos);
  const leftPadWidth = startColPos * DEFAULT_COL_WIDTH;
  const rightPadWidth = Math.max(0, (scrollableCols.length - endColPos) * DEFAULT_COL_WIDTH);

  const rowItems: GridRowItem[] = useMemo(
    () =>
      visibleRowIndices.map((diffRowIndex) => ({
        key: `r-${diffRowIndex}`,
        diffRowIndex,
      })),
    [visibleRowIndices]
  );

  const startEditingCell = useCallback(
    (viewRowIndex: number, colIndex: number) => {
      if (!canEdit) return;
      const diffRowIndex = visibleRowIndices[viewRowIndex];
      if (diffRowIndex === undefined) return;
      const diffRow = result.rows[diffRowIndex];
      const col = result.columns[colIndex];
      if (!diffRow || !col) return;

      // Pick preferred editable side (fallback to whichever side exists on this row/col).
      let side: TableSide = editSide;
      if (side === "left" && (!diffRow.left || !col.left)) {
        if (diffRow.right && col.right) side = "right";
        else return;
      } else if (side === "right" && (!diffRow.right || !col.right)) {
        if (diffRow.left && col.left) side = "left";
        else return;
      }

      const initial =
        side === "left"
          ? diffRow.left?.cells[col.left!.index] ?? ""
          : diffRow.right?.cells[col.right!.index] ?? "";

      setEditing({ viewRowIndex, diffRowIndex, colIndex, side, draft: initial });
    },
    [canEdit, editSide, result.columns, result.rows, visibleRowIndices]
  );

  const commitEditing = useCallback(() => {
    if (!editing) return;
    onCommitCellEdit(editing.diffRowIndex, editing.colIndex, editing.side, editing.draft);
    setEditing(null);
  }, [editing, onCommitCellEdit]);

  const handleGridKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA")
      ) {
        return;
      }
      if (orderedColIndices.length === 0 || visibleRowIndices.length === 0) return;

      const curRow = selectedCell?.viewRowIndex ?? 0;
      const curColIdx = selectedCell?.colIndex ?? orderedColIndices[0];
      const curColPos = colPosByIndex.get(curColIdx) ?? 0;

      if (e.key === "ArrowRight") {
        e.preventDefault();
        const nextPos = Math.min(orderedColIndices.length - 1, curColPos + 1);
        onSelectCell({ viewRowIndex: curRow, colIndex: orderedColIndices[nextPos] }, e.shiftKey);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        const nextPos = Math.max(0, curColPos - 1);
        onSelectCell({ viewRowIndex: curRow, colIndex: orderedColIndices[nextPos] }, e.shiftKey);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const nextRow = Math.min(visibleRowIndices.length - 1, curRow + 1);
        onSelectCell({ viewRowIndex: nextRow, colIndex: curColIdx }, e.shiftKey);
        virtualRef.current?.scrollToIndex(nextRow, "nearest");
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const nextRow = Math.max(0, curRow - 1);
        onSelectCell({ viewRowIndex: nextRow, colIndex: curColIdx }, e.shiftKey);
        virtualRef.current?.scrollToIndex(nextRow, "nearest");
      } else if ((e.key === "Enter" || e.key === "F2") && canEdit) {
        e.preventDefault();
        startEditingCell(curRow, curColIdx);
      }
    },
    [
      canEdit,
      colPosByIndex,
      onSelectCell,
      orderedColIndices,
      selectedCell,
      startEditingCell,
      visibleRowIndices.length,
    ]
  );

  const renderCell = (
    diffRow: TableDiffRow,
    diffRowIndex: number,
    viewRowIndex: number,
    colIndex: number,
    col: AlignedColumn,
    stickyLeftPx: number | null
  ) => {
    const change = diffRow.cells[colIndex] ?? "equal";
    const withinTol = Boolean(diffRow.withinTolerance?.[colIndex]);
    const leftVal = diffRow.left && col.left ? diffRow.left.cells[col.left.index] ?? "" : undefined;
    const rightVal =
      diffRow.right && col.right ? diffRow.right.cells[col.right.index] ?? "" : undefined;
    const leftMeta = diffRow.left && col.left ? diffRow.left.cellMeta?.[col.left.index] : undefined;
    const rightMeta =
      diffRow.right && col.right ? diffRow.right.cellMeta?.[col.right.index] : undefined;
    const formula = leftMeta?.formula ?? rightMeta?.formula;
    const mergedWith = leftMeta?.mergedWith ?? rightMeta?.mergedWith;

    const isSelected =
      selectedCell?.viewRowIndex === viewRowIndex && selectedCell?.colIndex === colIndex;
    const colPos = colPosByIndex.get(colIndex) ?? 0;
    const inRange = isInSelection(viewRowIndex, colPos, selectionRange, colPosByIndex);
    const matchKey = `${diffRowIndex}:${colIndex}`;
    const isMatch = searchMatchSet.has(matchKey);
    const isCurMatch =
      currentMatch?.diffRowIndex === diffRowIndex && currentMatch?.colIndex === colIndex;
    const isEditingThis =
      editing?.viewRowIndex === viewRowIndex && editing?.colIndex === colIndex;

    let cellBg = "";
    if (change === "modified") {
      cellBg = "bg-amber-500/15 dark:bg-amber-500/20";
    } else if (change === "left-only") {
      cellBg = "bg-rose-500/10 dark:bg-rose-500/15";
    } else if (change === "right-only") {
      cellBg = "bg-emerald-500/10 dark:bg-emerald-500/15";
    } else if (change === "unimportant") {
      cellBg = "bg-dv-panel/40 text-dv-text-muted";
    }

    const renderContent = () => {
      if (isEditingThis && editing) {
        return (
          <input
            type="text"
            autoFocus
            data-testid="table-cell-editor"
            aria-label={`Edit ${editing.side} cell ${col.label} row ${viewRowIndex + 1}`}
            value={editing.draft}
            onChange={(e) => setEditing({ ...editing, draft: e.target.value })}
            onBlur={commitEditing}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                commitEditing();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setEditing(null);
              }
            }}
            className="h-full w-full bg-dv-bg px-1.5 font-mono text-xs text-dv-text outline-none ring-2 ring-dv-blue"
          />
        );
      }

      if (change === "modified" && leftVal !== undefined && rightVal !== undefined) {
        const lDisp = truncateDisplay(leftVal, Math.min(maxFieldDisplayChars, 80));
        const rDisp = truncateDisplay(rightVal, Math.min(maxFieldDisplayChars, 80));
        const segs = computeCellInlineDiff(lDisp, rDisp, 400);
        const lSegs = segs
          .filter((s) => s.left_end > s.left_start)
          .map((s) => ({ start: s.left_start, end: s.left_end }));
        const rSegs = segs
          .filter((s) => s.right_end > s.right_start)
          .map((s) => ({ start: s.right_start, end: s.right_end }));
        return (
          <div className="flex min-w-0 items-center gap-1 truncate font-mono text-xs">
            <span className="truncate text-rose-700 dark:text-rose-300">
              {renderInlineHighlighted(
                lDisp,
                lSegs,
                "bg-rose-500/30 font-semibold"
              )}
            </span>
            <span className="shrink-0 text-[10px] text-dv-text-muted">/</span>
            <span className="truncate text-emerald-700 dark:text-emerald-300">
              {renderInlineHighlighted(
                rDisp,
                rSegs,
                "bg-emerald-500/30 font-semibold"
              )}
            </span>
          </div>
        );
      }

      const displayRaw = leftVal ?? rightVal ?? "";
      return (
        <span className="truncate font-mono text-xs">
          {truncateDisplay(displayRaw, maxFieldDisplayChars)}
        </span>
      );
    };

    const tooltipParts: string[] = [];
    if (withinTol) tooltipParts.push("Within tolerance");
    if (formula) tooltipParts.push(`Formula: ${formula}`);
    if (mergedWith) tooltipParts.push(`Merged: ${mergedWith}`);
    if (change === "modified") {
      tooltipParts.push(`Left: ${leftVal ?? ""}\nRight: ${rightVal ?? ""}`);
    } else if (change === "unimportant") {
      tooltipParts.push("Unimportant difference");
    }

    return (
      <div
        key={colIndex}
        role="gridcell"
        data-testid={`table-cell-${viewRowIndex}-${colIndex}`}
        data-change={change}
        data-within-tolerance={withinTol ? "true" : undefined}
        title={tooltipParts.length > 0 ? tooltipParts.join(" · ") : undefined}
        onClick={(e) => onSelectCell({ viewRowIndex, colIndex }, e.shiftKey)}
        onDoubleClick={() => startEditingCell(viewRowIndex, colIndex)}
        className={clsx(
          "flex h-full shrink-0 items-center justify-between gap-1 overflow-hidden border-r border-dv-border/50 px-2 select-none",
          cellBg,
          stickyLeftPx !== null && "sticky z-10 bg-dv-bg shadow-[1px_0_0_var(--color-dv-border)]",
          inRange && "bg-dv-blue/10",
          isMatch && "ring-1 ring-inset ring-amber-500/70",
          isCurMatch && "ring-2 ring-inset ring-amber-500",
          isSelected && "ring-2 ring-inset ring-dv-blue"
        )}
        style={{
          width: DEFAULT_COL_WIDTH,
          ...(stickyLeftPx !== null ? { left: stickyLeftPx } : undefined),
        }}
      >
        <div className="min-w-0 flex-1 overflow-hidden">{renderContent()}</div>
        {withinTol && (
          <span
            className="shrink-0 rounded bg-sky-500/15 px-1 text-[10px] font-medium text-sky-700 dark:text-sky-300"
            title="Within tolerance"
          >
            ~
          </span>
        )}
        {formula && (
          <span
            className="shrink-0 rounded bg-violet-500/15 px-1 font-mono text-[10px] text-violet-700 dark:text-violet-300"
            title={`Formula: ${formula}`}
          >
            fx
          </span>
        )}
      </div>
    );
  };

  const renderHeaderCell = (colIndex: number, stickyLeftPx: number | null) => {
    const col = result.columns[colIndex];
    if (!col) return null;
    const isKey =
      keyColLower.has(col.key.toLowerCase()) || keyColLower.has(col.label.toLowerCase());
    const isSorted = sort?.colIndex === colIndex;
    return (
      <div
        key={colIndex}
        role="columnheader"
        data-testid={`table-col-header-${colIndex}`}
        aria-sort={
          isSorted ? (sort.direction === "asc" ? "ascending" : "descending") : "none"
        }
        className={clsx(
          "flex h-8 shrink-0 items-center justify-between gap-1 border-r border-dv-border bg-dv-panel px-2 text-xs font-semibold",
          stickyLeftPx !== null && "sticky z-30 shadow-[1px_0_0_var(--color-dv-border)]",
          col.change === "left-only" && "bg-rose-500/10",
          col.change === "right-only" && "bg-emerald-500/10",
          col.importance === "unimportant" && "text-dv-text-muted"
        )}
        style={{
          width: DEFAULT_COL_WIDTH,
          ...(stickyLeftPx !== null ? { left: stickyLeftPx } : undefined),
        }}
      >
        <button
          type="button"
          onClick={() => onToggleSort(colIndex)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left hover:text-dv-blue"
          title={`${col.label} (${col.type}, ${col.importance}) — Click to sort`}
        >
          {isKey && <KeyRound size={11} className="shrink-0 text-dv-blue" aria-label="Key column" />}
          <span className="truncate">{col.label}</span>
          {isSorted &&
            (sort.direction === "asc" ? (
              <ArrowUp size={11} className="shrink-0 text-dv-blue" />
            ) : (
              <ArrowDown size={11} className="shrink-0 text-dv-blue" />
            ))}
        </button>
        <div className="flex shrink-0 items-center gap-1">
          {col.change === "left-only" && (
            <span className="rounded bg-rose-500/20 px-1 text-[9px] text-rose-700 dark:text-rose-300">
              L
            </span>
          )}
          {col.change === "right-only" && (
            <span className="rounded bg-emerald-500/20 px-1 text-[9px] text-emerald-700 dark:text-emerald-300">
              R
            </span>
          )}
          <span className="rounded bg-dv-bg/80 px-1 font-mono text-[10px] font-normal text-dv-text-muted">
            {TYPE_BADGE[col.type]}
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onConfigureColumn(colIndex);
            }}
            aria-label={`Configure column ${col.label}`}
            title={`Configure column ${col.label}`}
            data-testid={`table-col-config-${colIndex}`}
            className="rounded p-0.5 text-dv-text-muted hover:bg-dv-bg hover:text-dv-text"
          >
            <SlidersHorizontal size={11} />
          </button>
        </div>
      </div>
    );
  };

  const renderFilterCell = (colIndex: number, stickyLeftPx: number | null) => {
    const col = result.columns[colIndex];
    if (!col) return null;
    const current = columnFilters[colIndex] ?? { operator: "contains" as TableFilterOperator, value: "" };
    return (
      <div
        key={`f-${colIndex}`}
        className={clsx(
          "flex h-7 shrink-0 items-center gap-1 border-r border-dv-border bg-dv-panel/80 px-1",
          stickyLeftPx !== null && "sticky z-30 shadow-[1px_0_0_var(--color-dv-border)]"
        )}
        style={{
          width: DEFAULT_COL_WIDTH,
          ...(stickyLeftPx !== null ? { left: stickyLeftPx } : undefined),
        }}
      >
        <select
          aria-label={`Filter operator for ${col.label}`}
          value={current.operator}
          onChange={(e) =>
            onColumnFilterChange(colIndex, {
              ...current,
              operator: e.target.value as TableFilterOperator,
            })
          }
          className="h-5 rounded border border-dv-border bg-dv-bg px-0.5 text-[10px] text-dv-text"
        >
          <option value="contains">~</option>
          <option value="equals">=</option>
          <option value="regex">/.*</option>
          <option value="range">#</option>
        </select>
        <input
          type="text"
          aria-label={`Filter ${col.label}`}
          data-testid={`table-col-filter-${colIndex}`}
          placeholder={current.operator === "range" ? "10..50 or >10" : "Filter..."}
          value={current.value}
          onChange={(e) => {
            const val = e.target.value;
            onColumnFilterChange(colIndex, val ? { ...current, value: val } : null);
          }}
          className="h-5 min-w-0 flex-1 rounded border border-dv-border bg-dv-bg px-1 font-mono text-[11px] text-dv-text outline-none focus:border-dv-blue"
        />
      </div>
    );
  };

  return (
    <div
      ref={hScrollRef}
      onScroll={(e) => setScrollLeft(e.currentTarget.scrollLeft)}
      onKeyDown={handleGridKeyDown}
      className="flex min-h-0 flex-1 flex-col overflow-x-auto overflow-y-hidden"
    >
      <div className="flex min-h-0 flex-1 flex-col" style={{ minWidth: totalWidth }}>
        {/* Sticky column header row */}
        <div
          role="row"
          className="flex shrink-0 border-b border-dv-border bg-dv-panel select-none"
        >
          <div
            role="columnheader"
            className="sticky left-0 z-30 flex h-8 shrink-0 items-center justify-end border-r border-dv-border bg-dv-panel px-2 font-mono text-[11px] font-semibold text-dv-text-muted"
            style={{ width: GUTTER_WIDTH }}
          >
            #
          </div>
          {frozenCols.map((cIdx, pos) =>
            renderHeaderCell(cIdx, GUTTER_WIDTH + pos * DEFAULT_COL_WIDTH)
          )}
          {leftPadWidth > 0 && <div className="shrink-0" style={{ width: leftPadWidth }} />}
          {visibleScrollableCols.map((cIdx) => renderHeaderCell(cIdx, null))}
          {rightPadWidth > 0 && <div className="shrink-0" style={{ width: rightPadWidth }} />}
        </div>

        {/* Optional per-column filter row */}
        {showFilterRow && (
          <div
            role="row"
            data-testid="table-filter-row"
            className="flex shrink-0 border-b border-dv-border bg-dv-panel/80"
          >
            <div
              className="sticky left-0 z-30 flex h-7 shrink-0 items-center justify-end border-r border-dv-border bg-dv-panel/80 px-2 text-[10px] text-dv-text-muted"
              style={{ width: GUTTER_WIDTH }}
            >
              Filter
            </div>
            {frozenCols.map((cIdx, pos) =>
              renderFilterCell(cIdx, GUTTER_WIDTH + pos * DEFAULT_COL_WIDTH)
            )}
            {leftPadWidth > 0 && <div className="shrink-0" style={{ width: leftPadWidth }} />}
            {visibleScrollableCols.map((cIdx) => renderFilterCell(cIdx, null))}
            {rightPadWidth > 0 && <div className="shrink-0" style={{ width: rightPadWidth }} />}
          </div>
        )}

        {/* Vertically virtualized data rows */}
        <div className="min-h-0 flex-1">
          <VirtualRows
            ref={virtualRef}
            rows={rowItems}
            rowHeight={ROW_HEIGHT}
            overscan={10}
            role="grid"
            colCount={orderedColIndices.length + 1}
            ariaLabel="Table comparison grid"
            testId="table-virtual-rows"
            activeIndex={selectedCell?.viewRowIndex ?? -1}
            onActiveIndexChange={(idx) =>
              onSelectCell(
                { viewRowIndex: idx, colIndex: selectedCell?.colIndex ?? orderedColIndices[0] ?? 0 },
                false
              )
            }
            emptyState={
              <div className="flex h-full items-center justify-center p-8 text-sm text-dv-text-muted">
                No matching rows to display.
              </div>
            }
            renderRow={(item, viewRowIndex) => {
              const diffRow = result.rows[item.diffRowIndex];
              if (!diffRow) return null;
              const rowTint =
                diffRow.kind === "left-only"
                  ? "bg-rose-500/5"
                  : diffRow.kind === "right-only"
                    ? "bg-emerald-500/5"
                    : diffRow.kind === "modified"
                      ? "bg-amber-500/5"
                      : "";
              const gutterLabel =
                diffRow.left && diffRow.right
                  ? diffRow.left.sourceLine === diffRow.right.sourceLine
                    ? String(diffRow.left.sourceLine)
                    : `${diffRow.left.sourceLine}/${diffRow.right.sourceLine}`
                  : diffRow.left
                    ? `L${diffRow.left.sourceLine}`
                    : diffRow.right
                      ? `R${diffRow.right.sourceLine}`
                      : String(viewRowIndex + 1);

              return (
                <div
                  data-testid={`table-row-${viewRowIndex}`}
                  data-row-kind={diffRow.kind}
                  className={clsx(
                    "flex h-full items-center border-b border-dv-border/40 hover:bg-dv-panel/40",
                    rowTint
                  )}
                >
                  <div
                    role="rowheader"
                    className="sticky left-0 z-20 flex h-full shrink-0 items-center justify-end border-r border-dv-border bg-dv-panel/90 px-2 font-mono text-[11px] tabular-nums text-dv-text-muted select-none"
                    style={{ width: GUTTER_WIDTH }}
                  >
                    {gutterLabel}
                  </div>
                  {frozenCols.map((cIdx, pos) =>
                    renderCell(
                      diffRow,
                      item.diffRowIndex,
                      viewRowIndex,
                      cIdx,
                      result.columns[cIdx],
                      GUTTER_WIDTH + pos * DEFAULT_COL_WIDTH
                    )
                  )}
                  {leftPadWidth > 0 && <div className="shrink-0" style={{ width: leftPadWidth }} />}
                  {visibleScrollableCols.map((cIdx) =>
                    renderCell(
                      diffRow,
                      item.diffRowIndex,
                      viewRowIndex,
                      cIdx,
                      result.columns[cIdx],
                      null
                    )
                  )}
                  {rightPadWidth > 0 && <div className="shrink-0" style={{ width: rightPadWidth }} />}
                </div>
              );
            }}
          />
        </div>
      </div>
    </div>
  );
}
