import { memo } from "react";
import { clsx } from "clsx";
import { ArrowLeft, ArrowRight } from "lucide-react";
import type { LineRangeSelection } from "@/components/DiffStrategyControls";
import { tokenKindToClass } from "@/lib/compare/streamAdapter";
import type { BookmarkDecoration } from "@/lib/editor/types";
import type { LineMatchHighlight } from "@/lib/search/types";
import type { CopyDirection } from "@/lib/textOps";
import type { TextRow } from "./textRows";
import { buildRenderedSegments } from "./tokenSegments";

export interface DiffRowProps {
  row: TextRow;
  index: number;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  inCurrentGroup: boolean;
  isActive: boolean;
  /** Enable syntax token foreground colors (default: true). */
  syntaxHighlighting?: boolean;
  /** Highlight syntax tokens on changed diff lines as well as equal lines (default: true). */
  highlightChangedLines?: boolean;
  /** Hide unimportant-only diff styling when "ignore unimportant differences" is enabled. */
  ignoreUnimportant?: boolean;
  leftSelection?: LineRangeSelection | null;
  rightSelection?: LineRangeSelection | null;
  leftSearchRanges?: LineMatchHighlight[];
  rightSearchRanges?: LineMatchHighlight[];
  leftBookmark?: BookmarkDecoration;
  rightBookmark?: BookmarkDecoration;
  onSelectLine?: (side: "left" | "right", lineNo: number, extend: boolean) => void;
  onCopyRow: (dir: CopyDirection, rowIndex: number) => void;
  onSelectRow: (rowIndex: number) => void;
  onStartEdit?: (side: "left" | "right", rowIndex: number, lineNo: number) => void;
}

const GUTTER_LINE_WIDTH = 48;

function renderLineContent(
  content: string,
  row: TextRow,
  side: "left" | "right",
  syntaxHighlighting: boolean,
  highlightChangedLines: boolean,
  ignoreUnimportant: boolean,
  searchRanges?: LineMatchHighlight[]
): React.ReactNode {
  if (content === "") return "\u00a0";

  const isChanged = row.kind !== "equal" && row.kind !== "spacer";
  const tokens = side === "left" ? row.leftTokens : row.rightTokens;
  const unimportantSpans = side === "left" ? row.leftUnimportant : row.rightUnimportant;
  const enableSyntax = syntaxHighlighting && (!isChanged || highlightChangedLines);
  const inlineDiffs =
    row.kind === "modified" && !(ignoreUnimportant && row.unimportant) ? row.inlineDiffs : [];

  const hasTokens = enableSyntax && tokens !== undefined && tokens.length > 0;
  const hasInline = inlineDiffs.length > 0;
  const hasUnimportant =
    isChanged &&
    !ignoreUnimportant &&
    (Boolean(row.unimportant) || (unimportantSpans !== undefined && unimportantSpans.length > 0));
  const hasSearch = searchRanges !== undefined && searchRanges.length > 0;

  if (!hasTokens && !hasInline && !hasUnimportant && !hasSearch) {
    return content;
  }

  const segments = buildRenderedSegments(content, {
    side,
    tokens: hasTokens ? tokens : undefined,
    inlineDiffs,
    unimportantSpans: isChanged && !ignoreUnimportant ? unimportantSpans : undefined,
    syntaxHighlighting: enableSyntax,
    rowUnimportant: isChanged && !ignoreUnimportant && Boolean(row.unimportant),
  });

  const nodes: React.ReactNode[] = [];
  const pushSpan = (
    key: string,
    text: string,
    seg: (typeof segments)[number],
    matchKind: "active" | "match" | null
  ) => {
    const tokClass = seg.tokenKind ? tokenKindToClass(seg.tokenKind) : null;
    const unimpClass =
      isChanged && !ignoreUnimportant && seg.isUnimportant && !seg.isInlineDiff
        ? "tok-unimportant"
        : null;

    if (matchKind) {
      nodes.push(
        <mark
          key={key}
          data-search-match={matchKind}
          data-token={seg.tokenKind ?? undefined}
          className={clsx(
            matchKind === "active" ? "search-match-active" : "search-match",
            matchKind === "match" && tokClass
          )}
        >
          {text}
        </mark>
      );
    } else if (seg.isInlineDiff) {
      nodes.push(
        <mark
          key={key}
          data-token={seg.tokenKind ?? undefined}
          data-unimportant={seg.isUnimportant ? "true" : undefined}
          className={clsx(
            seg.isUnimportant ? "diff-inline-unimportant" : "diff-inline-highlight",
            tokClass
          )}
        >
          {text}
        </mark>
      );
    } else if (tokClass || unimpClass) {
      nodes.push(
        <span
          key={key}
          data-token={seg.tokenKind ?? undefined}
          data-unimportant={seg.isUnimportant && isChanged && !ignoreUnimportant ? "true" : undefined}
          className={clsx(tokClass, unimpClass)}
        >
          {text}
        </span>
      );
    } else {
      nodes.push(text);
    }
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!hasSearch) {
      pushSpan(`s${i}`, content.slice(seg.start, seg.end), seg, null);
      continue;
    }
    const cuts = new Set<number>([seg.start, seg.end]);
    const overlapping: LineMatchHighlight[] = [];
    for (let j = 0; j < searchRanges!.length; j++) {
      const m = searchRanges![j];
      const s = Math.max(seg.start, m.start);
      const e = Math.min(seg.end, m.end);
      if (e > s) {
        overlapping.push({ start: s, end: e, active: m.active });
        cuts.add(s);
        cuts.add(e);
      }
    }
    if (overlapping.length === 0) {
      pushSpan(`s${i}`, content.slice(seg.start, seg.end), seg, null);
      continue;
    }
    const pts = [...cuts].sort((a, b) => a - b);
    for (let k = 0; k + 1 < pts.length; k++) {
      const a = pts[k];
      const b = pts[k + 1];
      if (b <= a) continue;
      let kind: "active" | "match" | null = null;
      for (let j = 0; j < overlapping.length; j++) {
        const m = overlapping[j];
        if (m.start <= a && m.end >= b) {
          if (m.active) {
            kind = "active";
            break;
          }
          kind = "match";
        }
      }
      pushSpan(`s${i}_${k}`, content.slice(a, b), seg, kind);
    }
  }
  return <>{nodes}</>;
}

interface PaneCellProps {
  side: "left" | "right";
  row: TextRow;
  index: number;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  inCurrentGroup: boolean;
  syntaxHighlighting: boolean;
  highlightChangedLines: boolean;
  ignoreUnimportant: boolean;
  selection?: LineRangeSelection | null;
  searchRanges?: LineMatchHighlight[];
  bookmark?: BookmarkDecoration;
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
  syntaxHighlighting,
  highlightChangedLines,
  ignoreUnimportant,
  selection,
  searchRanges,
  bookmark,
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
  if (row.unimportant) {
    if (!ignoreUnimportant) {
      bgClass = side === "left" ? "diff-unimportant-left" : "diff-unimportant-right";
    }
  } else if (row.kind === "modified") {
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
      data-unimportant={
        row.unimportant ? (ignoreUnimportant ? "ignored" : "true") : undefined
      }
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
          bookmark
            ? `Bookmark${bookmark.slot !== undefined ? ` #${bookmark.slot}` : ""}${bookmark.moved ? " (moved)" : ""}: ${bookmark.preview ?? content ?? ""}`
            : row.moved
              ? `Moved block #${row.moveGroupId ?? ""} (click to select for alignment)`
              : lineNo !== null && onSelectLine
                ? "Click line number (Shift+click for range) to select for alignment"
                : undefined
        }
        className={clsx(
          "shrink-0 text-right pr-2 select-none border-r border-bc-border h-full flex items-center justify-end gap-0.5",
          lineNo !== null && onSelectLine && "cursor-pointer hover:text-bc-blue",
          isSelected ? "bg-bc-blue/20 text-bc-blue font-semibold" : "text-bc-text-muted"
        )}
        style={{
          width: GUTTER_LINE_WIDTH,
          fontSize: fontSize * 0.8,
          lineHeight: `${lineHeight}px`,
        }}
      >
        {bookmark && (
          <span
            data-bookmark={bookmark.slot !== undefined ? String(bookmark.slot) : "unnumbered"}
            data-bookmark-moved={bookmark.moved ? "true" : undefined}
            className={clsx(
              "inline-flex h-3.5 min-w-[14px] items-center justify-center rounded px-0.5 text-[9px] font-bold leading-none",
              bookmark.moved ? "bg-amber-500/80 text-white" : "bg-bc-blue text-white"
            )}
          >
            {bookmark.slot !== undefined ? bookmark.slot : "•"}
          </span>
        )}
        {row.moved && (
          <span className="mr-0.5 text-[10px] font-semibold text-bc-accent" aria-label="Moved">
            M
          </span>
        )}
        <span>{lineNo ?? ""}</span>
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
            : renderLineContent(
                content,
                row,
                side,
                syntaxHighlighting,
                highlightChangedLines,
                ignoreUnimportant,
                searchRanges
              )}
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
  syntaxHighlighting = true,
  highlightChangedLines = true,
  ignoreUnimportant = false,
  leftSelection,
  rightSelection,
  leftSearchRanges,
  rightSearchRanges,
  leftBookmark,
  rightBookmark,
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
        syntaxHighlighting={syntaxHighlighting}
        highlightChangedLines={highlightChangedLines}
        ignoreUnimportant={ignoreUnimportant}
        selection={leftSelection}
        searchRanges={leftSearchRanges}
        bookmark={leftBookmark}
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
        syntaxHighlighting={syntaxHighlighting}
        highlightChangedLines={highlightChangedLines}
        ignoreUnimportant={ignoreUnimportant}
        selection={rightSelection}
        searchRanges={rightSearchRanges}
        bookmark={rightBookmark}
        onSelectLine={onSelectLine}
        onStartEdit={onStartEdit}
      />
    </div>
  );
});
