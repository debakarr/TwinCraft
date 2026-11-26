import { memo, useMemo } from "react";
import { clsx } from "clsx";
import {
  Check,
  ChevronRight,
  CornerDownLeft,
  Pencil,
  RotateCcw,
  Sparkles,
  UnfoldVertical,
} from "lucide-react";
import { computeWordInlineDiff } from "@/lib/diff/wordDiff";
import { TakeBothMenu } from "@/components/merge/TakeBothMenu";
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
  isCurrentSegment?: boolean;
  isActive: boolean;
  showBase?: boolean;
  readOnly?: boolean;
  horizontalScrollLeft?: number;
  onResolve: (segIdx: number, choice: MergeResolveChoice, bothOrder?: "left-right" | "right-left") => void;
  onSelectRow: (rowIndex: number) => void;
  onEditSegmentOutput?: (segIdx: number) => void;
  onToggleReviewed?: (segIdx: number) => void;
  onToggleManualResolved?: (segIdx: number) => void;
  onResetSegment?: (segIdx: number) => void;
  onExpandStable?: (segIdx: number) => void;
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

interface HighlightSpan {
  start: number;
  end: number;
}

function renderHighlightedText(text: string, spans: readonly HighlightSpan[], highlightClass: string) {
  if (text === "") return "\u00a0";
  if (spans.length === 0) return text;
  const parts: React.ReactNode[] = [];
  let pos = 0;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    if (s.start > pos) parts.push(text.slice(pos, s.start));
    if (s.end > s.start) {
      parts.push(
        <mark key={i} className={highlightClass}>
          {text.slice(s.start, s.end)}
        </mark>
      );
    }
    pos = Math.max(pos, s.end);
  }
  if (pos < text.length) parts.push(text.slice(pos));
  return parts;
}

interface MergeCellProps {
  text: string | null;
  lineNo: number | null;
  dimLineNo?: boolean;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  horizontalScrollLeft: number;
  highlightSpans?: readonly HighlightSpan[];
  highlightClass?: string;
  className: string;
}

function MergeCell({
  text,
  lineNo,
  dimLineNo = false,
  fontSize,
  lineHeight,
  wordWrap,
  horizontalScrollLeft,
  highlightSpans = [],
  highlightClass = "",
  className,
}: MergeCellProps) {
  return (
    <div
      role="gridcell"
      className={clsx("px-2 overflow-hidden flex items-start", className)}
      style={{ fontSize, lineHeight: `${lineHeight}px`, minHeight: lineHeight }}
    >
      <span
        className={clsx(
          "select-none shrink-0 inline-block w-7 text-right pr-1.5 text-[0.72em] align-top tabular-nums",
          dimLineNo ? "text-bc-text-muted/25" : "text-bc-text-muted/50"
        )}
      >
        {lineNo !== null ? lineNo : ""}
      </span>
      {text === null ? (
        <span className="select-none text-bc-text-muted/25">·</span>
      ) : (
        <div className="min-w-0 flex-1 overflow-hidden">
          <div
            className={clsx(wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre")}
            style={
              !wordWrap && horizontalScrollLeft > 0
                ? { transform: `translateX(-${horizontalScrollLeft}px)` }
                : undefined
            }
          >
            {renderHighlightedText(text, highlightSpans, highlightClass)}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Pure, memoized three- or four-pane merge row rendered inside `VirtualRows`.
 */
export const MergeRowView = memo(function MergeRowView({
  row,
  index,
  fontSize,
  lineHeight,
  wordWrap,
  isCurrentConflict,
  isCurrentSegment = false,
  isActive,
  showBase = true,
  readOnly = false,
  horizontalScrollLeft = 0,
  onResolve,
  onSelectRow,
  onEditSegmentOutput,
  onToggleReviewed,
  onToggleManualResolved,
  onResetSegment,
  onExpandStable,
}: MergeRowViewProps) {
  const bg = segmentColor(row.changeType);

  const leftColClass = showBase
    ? "merge-col-left-4 shrink-0 border-r border-bc-border/40"
    : "merge-col-left-3 shrink-0 border-r border-bc-border/40";
  const baseColClass = "merge-col-base-4 shrink-0 border-r border-bc-border/40";
  const rightColClass = showBase
    ? "merge-col-right-4 shrink-0 border-r border-bc-border/40"
    : "merge-col-right-3 shrink-0 border-r border-bc-border/40";

  // Word-level inline highlights computed lazily only for mounted non-stable line rows.
  const wordDiffs = useMemo(() => {
    if (row.kind !== "line" || row.changeType === "stable") {
      return { leftSpans: [] as HighlightSpan[], rightSpans: [] as HighlightSpan[] };
    }
    const leftSpans: HighlightSpan[] = [];
    const rightSpans: HighlightSpan[] = [];
    if (row.base !== null && row.left !== null && row.base !== row.left && row.base.length + row.left.length <= 2000) {
      const res = computeWordInlineDiff(row.base, row.left, 2000);
      for (const seg of res.segments) {
        if (seg.right_end > seg.right_start) {
          leftSpans.push({ start: seg.right_start, end: seg.right_end });
        }
      }
    }
    if (row.base !== null && row.right !== null && row.base !== row.right && row.base.length + row.right.length <= 2000) {
      const res = computeWordInlineDiff(row.base, row.right, 2000);
      for (const seg of res.segments) {
        if (seg.right_end > seg.right_start) {
          rightSpans.push({ start: seg.right_start, end: seg.right_end });
        }
      }
    } else if (row.base === null && row.left !== null && row.right !== null && row.left !== row.right && row.left.length + row.right.length <= 2000) {
      const res = computeWordInlineDiff(row.left, row.right, 2000);
      for (const seg of res.segments) {
        if (seg.left_end > seg.left_start) leftSpans.push({ start: seg.left_start, end: seg.left_end });
        if (seg.right_end > seg.right_start) rightSpans.push({ start: seg.right_start, end: seg.right_end });
      }
    }
    return { leftSpans, rightSpans };
  }, [row.kind, row.changeType, row.base, row.left, row.right]);

  const currentHighlightClass = clsx(
    (isCurrentConflict || isCurrentSegment) &&
      "ring-1 ring-inset ring-bc-blue/60 border-l-2 border-l-bc-blue",
    isActive && "outline-1 -outline-offset-1 outline-bc-blue/70"
  );

  if (row.kind === "collapsed-stable") {
    return (
      <div
        onMouseDown={() => onSelectRow(index)}
        data-testid={`collapsed-stable-${row.segIdx}`}
        className={clsx(
          "flex w-full h-full items-center justify-between bg-bc-panel/70 border-y border-bc-border/40 px-3 text-xs text-bc-text-muted",
          isActive && "outline-1 -outline-offset-1 outline-bc-blue/70"
        )}
      >
        <span className="flex items-center gap-1.5">
          <UnfoldVertical size={12} />
          <span>{row.collapsedCount ?? 0} unchanged lines</span>
        </span>
        <button
          type="button"
          data-testid={`expand-stable-${row.segIdx}`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onExpandStable?.(row.segIdx);
          }}
          className="toolbar-btn rounded border border-bc-border px-2 py-0.5 text-[11px] text-bc-text hover:border-bc-blue"
        >
          Expand
        </button>
      </div>
    );
  }

  if (row.kind === "conflict-controls") {
    return (
      <div
        onMouseDown={() => onSelectRow(index)}
        data-testid={row.isFirstInSegment ? `segment-${row.changeType}` : undefined}
        data-seg-idx={row.segIdx}
        data-current-segment={isCurrentSegment ? "true" : undefined}
        className={clsx(
          "flex w-full h-full items-center",
          bg,
          row.isLastInSegment && "border-b border-bc-border/30",
          currentHighlightClass
        )}
      >
        <div
          role="gridcell"
          className={clsx(
            leftColClass,
            "px-2 text-[11px] font-medium text-bc-conflict flex items-center gap-1 truncate"
          )}
        >
          {isCurrentSegment && <ChevronRight size={12} className="shrink-0 text-bc-blue" aria-hidden="true" />}
          <span>Conflict #{row.segIdx + 1}</span>
          {row.rangeSummary && (
            <span className="text-[10px] font-normal text-bc-text-muted truncate">
              ({row.rangeSummary})
            </span>
          )}
        </div>
        {showBase && (
          <div role="gridcell" className={clsx(baseColClass, "px-2 text-[11px] text-bc-text-muted")}>
            Base
          </div>
        )}
        <div role="gridcell" className={clsx(rightColClass, "px-2 text-[11px] text-bc-text-muted")}>
          Right
        </div>
        <div role="gridcell" className="flex-1 min-w-0 h-full overflow-hidden px-2 py-0.5 flex flex-wrap content-center items-center gap-1">
          <span className="text-[11px] text-bc-conflict font-semibold">CONFLICT</span>
          <button
            type="button"
            disabled={readOnly || Boolean(row.disabledLeft)}
            title={readOnly ? "Session is locked" : row.disabledLeft ?? "Take Left (Alt+←)"}
            onClick={(e) => {
              e.stopPropagation();
              onResolve(row.segIdx, "left");
            }}
            className="toolbar-btn whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] border border-bc-border hover:border-bc-blue disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Take Left
          </button>
          <button
            type="button"
            disabled={readOnly || Boolean(row.disabledBase)}
            title={readOnly ? "Session is locked" : row.disabledBase ?? "Take Base (Alt+B)"}
            onClick={(e) => {
              e.stopPropagation();
              onResolve(row.segIdx, "base");
            }}
            className="toolbar-btn whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] border border-bc-border hover:border-bc-blue disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Take Base
          </button>
          <button
            type="button"
            disabled={readOnly || Boolean(row.disabledRight)}
            title={readOnly ? "Session is locked" : row.disabledRight ?? "Take Right (Alt+→)"}
            onClick={(e) => {
              e.stopPropagation();
              onResolve(row.segIdx, "right");
            }}
            className="toolbar-btn whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] border border-bc-border hover:border-bc-blue disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Take Right
          </button>
          <TakeBothMenu
            leftLines={row.leftPreviewLines ?? []}
            rightLines={row.rightPreviewLines ?? []}
            disabled={readOnly || Boolean(row.disabledBoth)}
            disabledReason={readOnly ? "Session is locked" : row.disabledBoth}
            label="Take Both"
            buttonClassName="whitespace-nowrap px-1.5 py-0.5 text-[11px]"
            onSelect={(order) => onResolve(row.segIdx, "both", order)}
          />
          {onEditSegmentOutput && (
            <button
              type="button"
              disabled={readOnly}
              title={readOnly ? "Session is locked" : "Edit segment in output editor (Enter)"}
              onClick={(e) => {
                e.stopPropagation();
                onEditSegmentOutput(row.segIdx);
              }}
              className="toolbar-btn whitespace-nowrap inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] border border-bc-border hover:border-bc-blue disabled:opacity-40"
            >
              <Pencil size={10} /> Edit
            </button>
          )}
          {onToggleReviewed && (
            <button
              type="button"
              aria-pressed={Boolean(row.reviewed)}
              title="Toggle reviewed marker (Space)"
              onClick={(e) => {
                e.stopPropagation();
                onToggleReviewed(row.segIdx);
              }}
              className={clsx(
                "toolbar-btn whitespace-nowrap inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] border",
                row.reviewed
                  ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "border-bc-border text-bc-text-muted hover:border-bc-blue"
              )}
            >
              <Check size={10} /> {row.reviewed ? "Reviewed" : "Review"}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (row.kind === "resolved-footer") {
    return (
      <div
        onMouseDown={() => onSelectRow(index)}
        data-testid={row.isFirstInSegment ? `segment-${row.changeType}` : undefined}
        data-seg-idx={row.segIdx}
        data-current-segment={isCurrentSegment ? "true" : undefined}
        className={clsx(
          "flex w-full h-full items-center border-b border-bc-border/30",
          bg,
          currentHighlightClass
        )}
      >
        <div role="gridcell" className={clsx(leftColClass, "h-full px-2 flex items-center gap-1.5 text-[10px] text-bc-text-muted truncate")}>
          {isCurrentSegment && <ChevronRight size={11} className="shrink-0 text-bc-blue" aria-hidden="true" />}
          {row.auto && (
            <span
              data-testid={`auto-badge-${row.segIdx}`}
              className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-1.5 py-px font-medium text-sky-700 dark:text-sky-300"
            >
              <Sparkles size={9} /> Auto
            </span>
          )}
          <span className="truncate">{row.statusLabel ?? "Resolved"}</span>
          {row.rangeSummary && <span className="opacity-70 truncate">({row.rangeSummary})</span>}
        </div>
        {showBase && <div role="gridcell" className={clsx(baseColClass, "h-full")} />}
        <div role="gridcell" className={clsx(rightColClass, "h-full")} />
        <div role="gridcell" className="flex-1 min-w-0 px-2 text-[10px] text-bc-equal flex items-center justify-between gap-1.5">
          <span className="flex items-center gap-1 shrink-0">
            <CornerDownLeft size={10} />
            <span>resolved ({row.outputCount} {row.outputCount === 1 ? "line" : "lines"})</span>
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={readOnly || Boolean(row.disabledLeft)}
              title={readOnly ? "Session is locked" : row.disabledLeft ?? "Override with Left"}
              onClick={(e) => {
                e.stopPropagation();
                onResolve(row.segIdx, "left");
              }}
              className="toolbar-btn rounded px-1.5 py-px text-[10px] text-bc-text border border-bc-border/80 hover:border-bc-blue disabled:opacity-40"
            >
              Left
            </button>
            <button
              type="button"
              disabled={readOnly || Boolean(row.disabledBase)}
              title={readOnly ? "Session is locked" : row.disabledBase ?? "Override with Base"}
              onClick={(e) => {
                e.stopPropagation();
                onResolve(row.segIdx, "base");
              }}
              className="toolbar-btn rounded px-1.5 py-px text-[10px] text-bc-text border border-bc-border/80 hover:border-bc-blue disabled:opacity-40"
            >
              Base
            </button>
            <button
              type="button"
              disabled={readOnly || Boolean(row.disabledRight)}
              title={readOnly ? "Session is locked" : row.disabledRight ?? "Override with Right"}
              onClick={(e) => {
                e.stopPropagation();
                onResolve(row.segIdx, "right");
              }}
              className="toolbar-btn rounded px-1.5 py-px text-[10px] text-bc-text border border-bc-border/80 hover:border-bc-blue disabled:opacity-40"
            >
              Right
            </button>
            <TakeBothMenu
              leftLines={row.leftPreviewLines ?? []}
              rightLines={row.rightPreviewLines ?? []}
              disabled={readOnly || Boolean(row.disabledBoth)}
              disabledReason={readOnly ? "Session is locked" : row.disabledBoth}
              label="Both"
              buttonClassName="px-1.5 py-px text-[10px] text-bc-text border-bc-border/80"
              onSelect={(order) => onResolve(row.segIdx, "both", order)}
            />
            {onEditSegmentOutput && (
              <button
                type="button"
                disabled={readOnly}
                title={readOnly ? "Session is locked" : "Edit output segment"}
                onClick={(e) => {
                  e.stopPropagation();
                  onEditSegmentOutput(row.segIdx);
                }}
                className="toolbar-btn rounded px-1.5 py-px text-[10px] text-bc-text border border-bc-border/80 hover:border-bc-blue disabled:opacity-40"
              >
                Edit
              </button>
            )}
            {onToggleReviewed && (
              <button
                type="button"
                aria-pressed={Boolean(row.reviewed)}
                title="Toggle reviewed marker"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleReviewed(row.segIdx);
                }}
                className={clsx(
                  "toolbar-btn inline-flex items-center gap-0.5 rounded px-1.5 py-px text-[10px] border",
                  row.reviewed
                    ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "border-bc-border/80 text-bc-text-muted hover:border-bc-blue"
                )}
              >
                <Check size={9} /> {row.reviewed ? "Reviewed" : "Review"}
              </button>
            )}
            {onResetSegment && (
              <button
                type="button"
                disabled={readOnly}
                title={readOnly ? "Session is locked" : "Reset segment to engine default"}
                onClick={(e) => {
                  e.stopPropagation();
                  onResetSegment(row.segIdx);
                }}
                className="toolbar-btn inline-flex items-center gap-0.5 rounded px-1.5 py-px text-[10px] text-bc-text-muted border border-bc-border/80 hover:border-bc-blue disabled:opacity-40"
              >
                <RotateCcw size={9} /> Reset
              </button>
            )}
            {onToggleManualResolved && row.changeType === "conflict" && (
              <button
                type="button"
                disabled={readOnly}
                title={readOnly ? "Session is locked" : "Mark conflict unresolved"}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleManualResolved(row.segIdx);
                }}
                className="toolbar-btn rounded px-1.5 py-px text-[10px] text-amber-700 dark:text-amber-300 border border-amber-400/50 hover:border-amber-500 disabled:opacity-40"
              >
                Unresolve
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (row.kind === "empty") {
    return (
      <div
        onMouseDown={() => onSelectRow(index)}
        data-testid={row.isFirstInSegment ? `segment-${row.changeType}` : undefined}
        data-seg-idx={row.segIdx}
        className={clsx(
          "flex w-full h-full items-center",
          bg,
          row.isLastInSegment && "border-b border-bc-border/30",
          currentHighlightClass
        )}
      >
        <MergeCell
          text={null}
          lineNo={null}
          fontSize={fontSize}
          lineHeight={lineHeight}
          wordWrap={wordWrap}
          horizontalScrollLeft={horizontalScrollLeft}
          className={leftColClass}
        />
        {showBase && (
          <MergeCell
            text={null}
            lineNo={null}
            fontSize={fontSize}
            lineHeight={lineHeight}
            wordWrap={wordWrap}
            horizontalScrollLeft={horizontalScrollLeft}
            className={baseColClass}
          />
        )}
        <MergeCell
          text={null}
          lineNo={null}
          fontSize={fontSize}
          lineHeight={lineHeight}
          wordWrap={wordWrap}
          horizontalScrollLeft={horizontalScrollLeft}
          className={rightColClass}
        />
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
      data-seg-idx={row.segIdx}
      data-current-segment={isCurrentSegment ? "true" : undefined}
      className={clsx(
        "flex w-full h-full items-stretch",
        bg,
        row.isLastInSegment && "border-b border-bc-border/30",
        currentHighlightClass
      )}
    >
      <MergeCell
        text={row.left}
        lineNo={row.leftLineNo}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        horizontalScrollLeft={horizontalScrollLeft}
        highlightSpans={wordDiffs.leftSpans}
        highlightClass="rounded-xs bg-amber-400/35 dark:bg-amber-500/35 text-inherit px-px"
        className={leftColClass}
      />
      {showBase && (
        <MergeCell
          text={row.base}
          lineNo={row.baseLineNo}
          fontSize={fontSize}
          lineHeight={lineHeight}
          wordWrap={wordWrap}
          horizontalScrollLeft={horizontalScrollLeft}
          className={baseColClass}
        />
      )}
      <MergeCell
        text={row.right}
        lineNo={row.rightLineNo}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        horizontalScrollLeft={horizontalScrollLeft}
        highlightSpans={wordDiffs.rightSpans}
        highlightClass="rounded-xs bg-emerald-400/35 dark:bg-emerald-500/35 text-inherit px-px"
        className={rightColClass}
      />
      <MergeCell
        text={row.output}
        lineNo={row.outputLineNo ?? null}
        dimLineNo={row.output === null}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        horizontalScrollLeft={horizontalScrollLeft}
        className="flex-1 min-w-0"
      />
    </div>
  );
});
