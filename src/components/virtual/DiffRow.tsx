import { memo } from "react";
import { clsx } from "clsx";
import { ArrowLeft, ArrowRight } from "lucide-react";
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
  onCopyRow: (dir: CopyDirection, rowIndex: number) => void;
  onSelectRow: (rowIndex: number) => void;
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
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  inCurrentGroup: boolean;
}

function PaneCell({
  side,
  row,
  fontSize,
  lineHeight,
  wordWrap,
  inCurrentGroup,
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
      className={clsx(
        "flex flex-1 min-w-0 items-start h-full",
        bgClass,
        inCurrentGroup && "ring-1 ring-inset ring-bc-blue/50"
      )}
      style={{ minHeight: lineHeight }}
    >
      <div
        className="shrink-0 text-right pr-2 text-bc-text-muted select-none border-r border-bc-border h-full"
        style={{
          width: GUTTER_LINE_WIDTH,
          fontSize: fontSize * 0.8,
          lineHeight: `${lineHeight}px`,
        }}
      >
        {lineNo ?? ""}
      </div>
      <div className="flex-1 min-w-0 overflow-hidden px-2">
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
  onCopyRow,
  onSelectRow,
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
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        inCurrentGroup={inCurrentGroup}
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
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        inCurrentGroup={inCurrentGroup}
      />
    </div>
  );
});
