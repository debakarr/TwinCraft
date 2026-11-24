import { memo } from "react";
import { clsx } from "clsx";
import { CornerDownLeft } from "lucide-react";
import type { MergeChangeType } from "@/types";
import type { MergeRow } from "./textRows";

export type MergeResolveChoice = "left" | "right" | "base" | "both";

export interface MergeRowViewProps {
  row: MergeRow;
  index: number;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  isCurrentConflict: boolean;
  isActive: boolean;
  onResolve: (segIdx: number, choice: MergeResolveChoice) => void;
  onSelectRow: (rowIndex: number) => void;
}

function segmentColor(t: MergeChangeType): string {
  switch (t) {
    case "stable":
      return "";
    case "left_changed":
      return "diff-modified-left";
    case "right_changed":
      return "diff-added-right";
    case "both_same":
      return "bg-emerald-50 dark:bg-emerald-950/20";
    case "conflict":
      return "conflict-line";
  }
}

interface MergeCellProps {
  text: string | null;
  lineNo: number | null;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  className: string;
}

function MergeCell({ text, lineNo, fontSize, lineHeight, wordWrap, className }: MergeCellProps) {
  return (
    <div
      role="gridcell"
      className={clsx("px-2 overflow-hidden", className)}
      style={{ fontSize, lineHeight: `${lineHeight}px`, minHeight: lineHeight }}
    >
      {text === null ? (
        <span className="select-none text-bc-text-muted/25">·</span>
      ) : (
        <div className={clsx(wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre truncate")}>
          <span className="select-none text-bc-text-muted/50 inline-block w-7 text-right pr-1.5 text-[0.72em] align-top">
            {lineNo !== null ? lineNo : ""}
          </span>
          {text === "" ? "\u00a0" : text}
        </div>
      )}
    </div>
  );
}

/**
 * Pure, memoized four-pane merge row rendered inside `VirtualRows`.
 */
export const MergeRowView = memo(function MergeRowView({
  row,
  index,
  fontSize,
  lineHeight,
  wordWrap,
  isCurrentConflict,
  isActive,
  onResolve,
  onSelectRow,
}: MergeRowViewProps) {
  const bg = segmentColor(row.changeType);

  if (row.kind === "conflict-controls") {
    return (
      <div
        onMouseDown={() => onSelectRow(index)}
        data-testid={row.isFirstInSegment ? `segment-${row.changeType}` : undefined}
        className={clsx(
          "flex w-full h-full items-center",
          bg,
          row.isLastInSegment && "border-b border-bc-border/30",
          isCurrentConflict && "ring-1 ring-inset ring-bc-blue/50",
          isActive && "outline-1 -outline-offset-1 outline-bc-blue/70"
        )}
      >
        <div role="gridcell" className="w-1/4 shrink-0 border-r border-bc-border/40 px-2 text-[11px] font-medium text-bc-conflict">
          Conflict
        </div>
        <div role="gridcell" className="w-1/5 shrink-0 border-r border-bc-border/40 px-2 text-[11px] text-bc-text-muted">
          Base
        </div>
        <div role="gridcell" className="w-1/4 shrink-0 border-r border-bc-border/40 px-2 text-[11px] text-bc-text-muted">
          Right
        </div>
        <div role="gridcell" className="flex-1 min-w-0 px-2 py-1 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-bc-conflict font-medium">CONFLICT</span>
          {(["left", "base", "right", "both"] as const).map((choice) => (
            <button
              key={choice}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onResolve(row.segIdx, choice);
              }}
              className="toolbar-btn rounded px-2 py-0.5 text-xs border border-bc-border hover:border-bc-blue"
            >
              Take {choice === "base" ? "Base" : choice === "both" ? "Both" : choice === "left" ? "Left" : "Right"}
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (row.kind === "resolved-footer") {
    return (
      <div
        onMouseDown={() => onSelectRow(index)}
        data-testid={row.isFirstInSegment ? `segment-${row.changeType}` : undefined}
        className={clsx(
          "flex w-full h-full items-center border-b border-bc-border/30",
          bg,
          isActive && "outline-1 -outline-offset-1 outline-bc-blue/70"
        )}
      >
        <div role="gridcell" className="w-1/4 shrink-0 border-r border-bc-border/40 h-full" />
        <div role="gridcell" className="w-1/5 shrink-0 border-r border-bc-border/40 h-full" />
        <div role="gridcell" className="w-1/4 shrink-0 border-r border-bc-border/40 h-full" />
        <div role="gridcell" className="flex-1 min-w-0 px-2 text-[10px] text-bc-equal flex items-center gap-1">
          <CornerDownLeft size={10} /> resolved ({row.outputCount} lines)
        </div>
      </div>
    );
  }

  if (row.kind === "empty") {
    return (
      <div
        onMouseDown={() => onSelectRow(index)}
        data-testid={row.isFirstInSegment ? `segment-${row.changeType}` : undefined}
        className={clsx(
          "flex w-full h-full items-center",
          bg,
          row.isLastInSegment && "border-b border-bc-border/30",
          isActive && "outline-1 -outline-offset-1 outline-bc-blue/70"
        )}
      >
        <MergeCell text={null} lineNo={null} fontSize={fontSize} lineHeight={lineHeight} wordWrap={wordWrap} className="w-1/4 shrink-0 border-r border-bc-border/40" />
        <MergeCell text={null} lineNo={null} fontSize={fontSize} lineHeight={lineHeight} wordWrap={wordWrap} className="w-1/5 shrink-0 border-r border-bc-border/40" />
        <MergeCell text={null} lineNo={null} fontSize={fontSize} lineHeight={lineHeight} wordWrap={wordWrap} className="w-1/4 shrink-0 border-r border-bc-border/40" />
        <div role="gridcell" className="flex-1 min-w-0 px-2 text-xs text-bc-text-muted italic">
          empty
        </div>
      </div>
    );
  }

  return (
    <div
      onMouseDown={() => onSelectRow(index)}
      data-testid={row.isFirstInSegment ? `segment-${row.changeType}` : undefined}
      className={clsx(
        "flex w-full h-full items-stretch",
        bg,
        row.isLastInSegment && "border-b border-bc-border/30",
        isCurrentConflict && "ring-1 ring-inset ring-bc-blue/50",
        isActive && "outline-1 -outline-offset-1 outline-bc-blue/70"
      )}
    >
      <MergeCell
        text={row.left}
        lineNo={row.leftLineNo}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        className="w-1/4 shrink-0 border-r border-bc-border/40"
      />
      <MergeCell
        text={row.base}
        lineNo={row.baseLineNo}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        className="w-1/5 shrink-0 border-r border-bc-border/40"
      />
      <MergeCell
        text={row.right}
        lineNo={row.rightLineNo}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        className="w-1/4 shrink-0 border-r border-bc-border/40"
      />
      <MergeCell
        text={row.output}
        lineNo={null}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        className="flex-1 min-w-0"
      />
    </div>
  );
});
