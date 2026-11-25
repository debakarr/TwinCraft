import { memo } from "react";
import { clsx } from "clsx";
import { ArrowLeft, ArrowRight } from "lucide-react";
import type { LineRangeSelection } from "@/components/DiffStrategyControls";
import type { CopyDirection } from "@/lib/textOps";
import type { InlineDiff } from "@/types";
import type { TextRow } from "./textRows";

export interface DiffRowProps {
  row: TextRow;
  index: number;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  inCurrentGroup: boolean;
  isActive: boolean;
  leftSelection?: LineRangeSelection | null;
  rightSelection?: LineRangeSelection | null;
  onSelectLine?: (side: "left" | "right", lineNo: number, extend: boolean) => void;
  onCopyRow: (dir: CopyDirection, rowIndex: number) => void;
  onSelectRow: (rowIndex: number) => void;
  onStartEdit?: (side: "left" | "right", rowIndex: number, lineNo: number) => void;
}

const GUTTER_LINE_WIDTH = 48;

function renderInline(
  content: string,
  diffs: InlineDiff[],
  side: "left" | "right"
): React.ReactNode {
  const startKey = side === "left" ? "left_start" : "right_start";
  const endKey = side === "left" ? "left_end" : "right_end";
  const pieces: React.ReactNode[] = [];
  let pos = 0;
  diffs.forEach((d, di) => {
    const s = d[startKey];
    const e = d[endKey];
    if (s > pos) pieces.push(<span key={`t${di}`}>{content.slice(pos, s)}</span>);
    if (e > s) {
      pieces.push(
        <mark key={`d${di}`} className="diff-inline-highlight">
          {content.slice(s, e)}
        </mark>
      );
    }
    pos = Math.max(pos, e);
  });
  if (pos < content.length) pieces.push(<span key="tail">{content.slice(pos)}</span>);
  return <>{pieces}</>;
}

interface PaneCellProps {
  side: "left" | "right";
  row: TextRow;
  index: number;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  inCurrentGroup: boolean;
  selection?: LineRangeSelection | null;
  onSelectLine?: (side: "left" | "right", lineNo: number, extend: boolean) => void;
  onStartEdit?: (side: "left" | "right", rowIndex: number, lineNo: number) => void;
}

function PaneCell({
  side,
  row,
  index,
  fontSize,
  lineHeight,
  wordWrap,
  inCurrentGroup,
  selection,
  onSelectLine,
  onStartEdit,
}: PaneCellProps) {
  const isSpacer =
    row.kind === "spacer" ||
    (side === "left" ? row.kind === "inserted" : row.kind === "deleted");

  if (isSpacer) {
    return (
      <div
        role="gridcell"
        data-pane={side}
        className="flex flex-1 min-w-0 items-center bg-bc-bg/60 h-full"
        style={{ minHeight: lineHeight }}
      >
        <div
          className="shrink-0 text-right pr-2 text-bc-text-muted/30 select-none border-r border-bc-border h-full"
          style={{ width: GUTTER_LINE_WIDTH, fontSize: fontSize * 0.8, lineHeight: `${lineHeight}px` }}
        >
          ·
        </div>
        <div
          className="flex-1 min-w-0 px-2 text-bc-text-muted/20 select-none overflow-hidden"
          style={{ fontSize, lineHeight: `${lineHeight}px` }}
        >
          ·
        </div>
      </div>
    );
  }

  const lineNo = side === "left" ? row.leftLineNo : row.rightLineNo;
  const content = side === "left" ? row.left : row.right;
  const isSelected =
    lineNo !== null &&
    selection !== null &&
    selection !== undefined &&
    lineNo >= selection.start &&
    lineNo <= selection.end;

  let bgClass = "";
  if (row.kind === "modified") {
    bgClass = side === "left" ? "diff-modified-left" : "diff-modified-right";
  } else if (row.kind === "inserted") {
    bgClass = "diff-added-right";
  } else if (row.kind === "deleted") {
    bgClass = "diff-deleted-left";
  }

  const scrollVar = side === "left" ? "var(--left-scroll-x, 0px)" : "var(--right-scroll-x, 0px)";

  return (
    <div
      role="gridcell"
      data-pane={side}
      data-moved={row.moved ? String(row.moveGroupId ?? "true") : undefined}
      data-manual={row.manual ? "true" : undefined}
      className={clsx(
        "flex flex-1 min-w-0 items-start h-full",
        bgClass,
        row.moved && "border-l-2 border-bc-accent",
        inCurrentGroup && "ring-1 ring-inset ring-bc-blue/50"
      )}
      style={{ minHeight: lineHeight }}
    >
      <div
        data-line-gutter={lineNo !== null ? `${side}-${lineNo}` : undefined}
        onClick={
          lineNo !== null && onSelectLine
            ? (e) => {
                e.stopPropagation();
                onSelectLine(side, lineNo, e.shiftKey);
              }
            : undefined
        }
        title={
          row.moved
            ? `Moved block #${row.moveGroupId ?? ""} (click to select for alignment)`
            : lineNo !== null && onSelectLine
              ? "Click line number (Shift+click for range) to select for alignment"
              : undefined
        }
        className={clsx(
          "shrink-0 text-right pr-2 select-none border-r border-bc-border h-full",
          lineNo !== null && onSelectLine && "cursor-pointer hover:text-bc-blue",
          isSelected ? "bg-bc-blue/20 text-bc-blue font-semibold" : "text-bc-text-muted"
        )}
        style={{
          width: GUTTER_LINE_WIDTH,
          fontSize: fontSize * 0.8,
          lineHeight: `${lineHeight}px`,
        }}
      >
        {row.moved && (
          <span className="mr-0.5 text-[10px] font-semibold text-bc-accent" aria-label="Moved">
            M
          </span>
        )}
        {lineNo ?? ""}
      </div>
      <div
        className="flex-1 min-w-0 overflow-hidden px-2 cursor-text"
        onClick={(e) => {
          if (lineNo !== null && onStartEdit) {
            e.stopPropagation();
            onStartEdit(side, index, lineNo);
          }
        }}
      >
        <div
          className={clsx(
            "whitespace-pre",
            wordWrap && "whitespace-pre-wrap break-all"
          )}
          style={{
            fontSize,
            lineHeight: `${lineHeight}px`,
            ...(wordWrap ? undefined : { transform: `translate3d(${scrollVar}, 0, 0)` }),
          }}
        >
          {content === null
            ? "\u00a0"
            : row.inlineDiffs.length > 0 && row.kind === "modified"
              ? renderInline(content, row.inlineDiffs, side)
              : content === ""
                ? "\u00a0"
                : content}
        </div>
      </div>
    </div>
  );
}

/**
 * Pure, memoized side-by-side text diff row with inline center copy gutter.
 * Left pane, center gutter, and right pane live inside one row so heights
 * always stay aligned (including wrapped variable-height lines).
 */
export const DiffRow = memo(function DiffRow({
  row,
  index,
  fontSize,
  lineHeight,
  wordWrap,
  inCurrentGroup,
  isActive,
  leftSelection,
  rightSelection,
  onSelectLine,
  onCopyRow,
  onSelectRow,
  onStartEdit,
}: DiffRowProps) {
  const changed = row.kind !== "equal" && row.kind !== "spacer";
  const canL2R = changed && row.left !== null;
  const canR2L = changed && row.right !== null;

  return (
    <div
      onMouseDown={() => onSelectRow(index)}
      className={clsx(
        "flex w-full items-stretch h-full bg-bc-bg",
        isActive && "outline-1 -outline-offset-1 outline-bc-blue/70"
      )}
      style={{ minHeight: lineHeight }}
    >
      <PaneCell
        side="left"
        row={row}
        index={index}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        inCurrentGroup={inCurrentGroup}
        selection={leftSelection}
        onSelectLine={onSelectLine}
        onStartEdit={onStartEdit}
      />

      <div
        className={clsx(
          "w-11 shrink-0 flex items-center justify-center gap-0.5 border-l border-bc-border/40 bg-bc-panel/40",
          inCurrentGroup && "bg-bc-blue/10"
        )}
        style={{ minHeight: lineHeight }}
      >
        {canL2R && (
          <button
            type="button"
            tabIndex={-1}
            title="Copy this line left to right"
            onClick={(e) => {
              e.stopPropagation();
              onCopyRow("left-to-right", index);
            }}
            className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-right"
          >
            <ArrowRight size={12} />
          </button>
        )}
        {canR2L && (
          <button
            type="button"
            tabIndex={-1}
            title="Copy this line right to left"
            onClick={(e) => {
              e.stopPropagation();
              onCopyRow("right-to-left", index);
            }}
            className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-left"
          >
            <ArrowLeft size={12} />
          </button>
        )}
      </div>

      <div className="w-1 bg-bc-border shrink-0" />

      <PaneCell
        side="right"
        row={row}
        index={index}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        inCurrentGroup={inCurrentGroup}
        selection={rightSelection}
        onSelectLine={onSelectLine}
        onStartEdit={onStartEdit}
      />
    </div>
  );
});
