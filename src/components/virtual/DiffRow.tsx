import { memo } from "react";
import { clsx } from "clsx";
import { ArrowLeft, ArrowRight } from "lucide-react";
import type { LineRangeSelection } from "@/components/DiffStrategyControls";
import { tokenKindToClass } from "@/lib/compare/streamAdapter";
import type { BookmarkDecoration } from "@/lib/editor/types";
import type { LineMatchHighlight } from "@/lib/search/types";
import type { CopyDirection } from "@/lib/textOps";
import type { TextLayout } from "@/lib/views/textDisplay";
import {
  eolGlyph,
  hasRenderableWhitespace,
  tokenizeWhitespace,
  type LineEndingKind,
} from "@/lib/views/whitespace";
import type { TextRow } from "./textRows";
import { buildRenderedSegments } from "./tokenSegments";

export interface DiffRowProps {
  row: TextRow;
  /** Original 0-based index in `CompareResult.lines` (used for copy/edit callbacks). */
  index: number;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  inCurrentGroup: boolean;
  isActive: boolean;
  /** Layout mode: side-by-side (default) or stacked over-under. */
  layout?: TextLayout;
  /** Show line-number gutter (default: true). */
  showLineNumbers?: boolean;
  /** Render visible whitespace glyphs without changing copied text (default: false). */
  showWhitespace?: boolean;
  /** Tab width for CSS `tab-size` (default: 4). */
  tabWidth?: number;
  /** Line ending kind for left side (used when `showWhitespace` is true). */
  leftEol?: LineEndingKind;
  /** Line ending kind for right side (used when `showWhitespace` is true). */
  rightEol?: LineEndingKind;
  /** Enable syntax token foreground colors (default: true). */
  syntaxHighlighting?: boolean;
  /** Highlight syntax tokens on changed diff lines as well as equal lines (default: true). */
  highlightChangedLines?: boolean;
  /** Hide unimportant-only diff styling when "ignore unimportant differences" is enabled. */
  ignoreUnimportant?: boolean;
  /** Show moved-block badge and accent tint (default: true). */
  showMoved?: boolean;
  /** Optional column guide at N characters (e.g. 80/100/120). */
  columnLine?: number | null;
  /** Dim the non-active pane (default: false). */
  dimInactivePane?: boolean;
  /** Which pane is currently active when `dimInactivePane` is enabled. */
  activeSide?: "left" | "right";
  /** Render crosshatch shading on EOF/spacer cells past the shorter side (default: true). */
  crosshatchBeyondEof?: boolean;
  /** True when this row is past the last real line of the left file. */
  isLeftBeyondEof?: boolean;
  /** True when this row is past the last real line of the right file. */
  isRightBeyondEof?: boolean;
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
const OVER_UNDER_GUTTER_WIDTH = 72;

function renderTextWithWhitespace(text: string, showWhitespace: boolean, keyPrefix: string): React.ReactNode {
  if (!showWhitespace || !hasRenderableWhitespace(text)) {
    return text;
  }
  const pieces = tokenizeWhitespace(text);
  const out: React.ReactNode[] = new Array(pieces.length);
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (p.kind === "text") {
      out[i] = p.text;
    } else if (p.kind === "space") {
      out[i] = (
        <span key={`${keyPrefix}w${i}`} className="ws-space" data-ws="space">
          {p.text}
        </span>
      );
    } else if (p.kind === "tab") {
      out[i] = (
        <span key={`${keyPrefix}w${i}`} className="ws-tab" data-ws="tab">
          {p.text}
        </span>
      );
    } else if (p.kind === "nbsp") {
      out[i] = (
        <span key={`${keyPrefix}w${i}`} className="ws-nbsp" data-ws="nbsp">
          {p.text}
        </span>
      );
    } else {
      out[i] = (
        <span
          key={`${keyPrefix}w${i}`}
          className="ws-zw"
          data-ws="zw"
          title={`Zero-width U+${p.text.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`}
        >
          {p.text}
        </span>
      );
    }
  }
  return out;
}

function renderLineContent(
  content: string,
  row: TextRow,
  side: "left" | "right",
  syntaxHighlighting: boolean,
  highlightChangedLines: boolean,
  ignoreUnimportant: boolean,
  showWhitespace: boolean,
  eolKind?: LineEndingKind,
  searchRanges?: LineMatchHighlight[]
): React.ReactNode {
  const eolNode =
    showWhitespace && eolKind && eolKind !== "none" ? (
      <span
        key="eol"
        aria-hidden="true"
        data-ws-eol={eolKind}
        className="ws-eol"
        title={eolKind.toUpperCase()}
      >
        {eolGlyph(eolKind)}
      </span>
    ) : null;

  if (content === "") {
    return eolNode ? (
      <>
        {eolNode}
      </>
    ) : (
      "\u00a0"
    );
  }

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
    const body = renderTextWithWhitespace(content, showWhitespace, "p");
    return eolNode ? (
      <>
        {body}
        {eolNode}
      </>
    ) : (
      body
    );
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
    const inner = renderTextWithWhitespace(text, showWhitespace, key);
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
          {inner}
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
          {inner}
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
          {inner}
        </span>
      );
    } else {
      nodes.push(
        typeof inner === "string" ? inner : <span key={`t${key}`}>{inner}</span>
      );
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
  if (eolNode) nodes.push(eolNode);
  return <>{nodes}</>;
}

function resolveBgClass(
  side: "left" | "right",
  row: TextRow,
  ignoreUnimportant: boolean,
  showMoved: boolean
): string {
  if (row.moved && showMoved) {
    return side === "left" ? "diff-moved-left" : "diff-moved-right";
  }
  if (row.unimportant) {
    if (!ignoreUnimportant) {
      return side === "left" ? "diff-unimportant-left" : "diff-unimportant-right";
    }
    return "";
  }
  if (row.kind === "modified") {
    return side === "left" ? "diff-modified-left" : "diff-modified-right";
  }
  if (row.kind === "inserted") {
    return "diff-added-right";
  }
  if (row.kind === "deleted") {
    return "diff-deleted-left";
  }
  return "";
}

interface PaneCellProps {
  side: "left" | "right";
  row: TextRow;
  index: number;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  inCurrentGroup: boolean;
  showLineNumbers: boolean;
  showWhitespace: boolean;
  tabWidth: number;
  eolKind?: LineEndingKind;
  syntaxHighlighting: boolean;
  highlightChangedLines: boolean;
  ignoreUnimportant: boolean;
  showMoved: boolean;
  columnLine: number | null;
  dimmed: boolean;
  crosshatch: boolean;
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
  showLineNumbers,
  showWhitespace,
  tabWidth,
  eolKind,
  syntaxHighlighting,
  highlightChangedLines,
  ignoreUnimportant,
  showMoved,
  columnLine,
  dimmed,
  crosshatch,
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
        data-eof-hatch={crosshatch ? "true" : undefined}
        data-dimmed={dimmed ? "true" : undefined}
        className={clsx(
          "flex min-w-0 items-center bg-bc-bg/60 h-full",
          side === "left" ? "diff-pane-left" : "diff-pane-right",
          crosshatch && "diff-eof-crosshatch",
          dimmed && "pane-dimmed"
        )}
        style={{ minHeight: lineHeight }}
      >
        {showLineNumbers && (
          <div
            className="shrink-0 text-right pr-2 text-bc-text-muted/30 select-none border-r border-bc-border h-full"
            style={{ width: GUTTER_LINE_WIDTH, fontSize: fontSize * 0.8, lineHeight: `${lineHeight}px` }}
          >
            ·
          </div>
        )}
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

  const bgClass = resolveBgClass(side, row, ignoreUnimportant, showMoved);
  const scrollVar = side === "left" ? "var(--left-scroll-x, 0px)" : "var(--right-scroll-x, 0px)";

  return (
    <div
      role="gridcell"
      data-pane={side}
      data-moved={row.moved && showMoved ? String(row.moveGroupId ?? "true") : undefined}
      data-manual={row.manual ? "true" : undefined}
      data-unimportant={
        row.unimportant ? (ignoreUnimportant ? "ignored" : "true") : undefined
      }
      data-dimmed={dimmed ? "true" : undefined}
      className={clsx(
        "flex min-w-0 items-start h-full",
        side === "left" ? "diff-pane-left" : "diff-pane-right",
        bgClass,
        row.moved && showMoved && "border-l-2 border-bc-accent",
        inCurrentGroup && "ring-1 ring-inset ring-bc-blue/50",
        dimmed && "pane-dimmed"
      )}
      style={{ minHeight: lineHeight }}
    >
      {showLineNumbers && (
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
              : row.moved && showMoved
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
          {row.moved && showMoved && (
            <span className="mr-0.5 text-[10px] font-semibold text-bc-accent" aria-label="Moved">
              M
            </span>
          )}
          <span>{lineNo ?? ""}</span>
        </div>
      )}
      <div
        className="relative flex-1 min-w-0 overflow-hidden px-2 cursor-text h-full"
        onClick={(e) => {
          if (lineNo !== null && onStartEdit) {
            e.stopPropagation();
            onStartEdit(side, index, lineNo);
          }
        }}
      >
        <div
          className={clsx(
            "relative whitespace-pre",
            wordWrap && "whitespace-pre-wrap break-all"
          )}
          style={{
            fontSize,
            lineHeight: `${lineHeight}px`,
            tabSize: tabWidth,
            ...(wordWrap ? undefined : { transform: `translate3d(${scrollVar}, 0, 0)` }),
          }}
        >
          {columnLine !== null && (
            <span
              aria-hidden="true"
              data-column-guide={columnLine}
              className="pointer-events-none absolute top-0 bottom-0 border-l border-bc-border/80"
              style={{ left: `${columnLine}ch` }}
            />
          )}
          {content === null
            ? "\u00a0"
            : renderLineContent(
                content,
                row,
                side,
                syntaxHighlighting,
                highlightChangedLines,
                ignoreUnimportant,
                showWhitespace,
                eolKind,
                searchRanges
              )}
        </div>
      </div>
    </div>
  );
}

/**
 * Pure, memoized text diff row supporting both Side-by-Side and Over-Under layouts,
 * visible whitespace, column guides, dim inactive pane, and crosshatch beyond EOF.
 */
export const DiffRow = memo(function DiffRow({
  row,
  index,
  fontSize,
  lineHeight,
  wordWrap,
  inCurrentGroup,
  isActive,
  layout = "side-by-side",
  showLineNumbers = true,
  showWhitespace = false,
  tabWidth = 4,
  leftEol,
  rightEol,
  syntaxHighlighting = true,
  highlightChangedLines = true,
  ignoreUnimportant = false,
  showMoved = true,
  columnLine = null,
  dimInactivePane = false,
  activeSide = "left",
  crosshatchBeyondEof = true,
  isLeftBeyondEof = false,
  isRightBeyondEof = false,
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
  const leftDimmed = dimInactivePane && activeSide !== "left";
  const rightDimmed = dimInactivePane && activeSide !== "right";
  const leftHatch = crosshatchBeyondEof && (isLeftBeyondEof || row.kind === "inserted");
  const rightHatch = crosshatchBeyondEof && (isRightBeyondEof || row.kind === "deleted");

  if (layout === "over-under") {
    const renderHalf = (side: "left" | "right") => {
      const isLeft = side === "left";
      const lineNo = isLeft ? row.leftLineNo : row.rightLineNo;
      const content = isLeft ? row.left : row.right;
      const isSpacer =
        row.kind === "spacer" || (isLeft ? row.kind === "inserted" : row.kind === "deleted");
      const dimmed = isLeft ? leftDimmed : rightDimmed;
      const hatch = isLeft ? leftHatch : rightHatch;
      const bgClass = isSpacer ? "bg-bc-bg/60" : resolveBgClass(side, row, ignoreUnimportant, showMoved);
      const scrollVar = isLeft ? "var(--left-scroll-x, 0px)" : "var(--right-scroll-x, 0px)";
      const sel = isLeft ? leftSelection : rightSelection;
      const isSelected =
        lineNo !== null && sel !== null && sel !== undefined && lineNo >= sel.start && lineNo <= sel.end;
      const eol = isLeft ? leftEol : rightEol;
      const halfSearchRanges = isLeft ? leftSearchRanges : rightSearchRanges;
      const halfBookmark = isLeft ? leftBookmark : rightBookmark;

      return (
        <div
          role="gridcell"
          data-pane={side}
          data-layout="over-under"
          data-moved={row.moved && showMoved ? String(row.moveGroupId ?? "true") : undefined}
          data-manual={row.manual ? "true" : undefined}
          data-unimportant={
            row.unimportant ? (ignoreUnimportant ? "ignored" : "true") : undefined
          }
          data-eof-hatch={isSpacer && hatch ? "true" : undefined}
          data-dimmed={dimmed ? "true" : undefined}
          className={clsx(
            "flex w-full items-start min-w-0",
            bgClass,
            isSpacer && hatch && "diff-eof-crosshatch",
            row.moved && showMoved && "border-l-2 border-bc-accent",
            inCurrentGroup && "ring-1 ring-inset ring-bc-blue/50",
            dimmed && "pane-dimmed",
            isLeft ? "border-b border-bc-border/30" : "border-b border-bc-border/70"
          )}
          style={{ minHeight: lineHeight }}
        >
          {showLineNumbers && (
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
              className={clsx(
                "shrink-0 flex items-center justify-between px-1.5 select-none border-r border-bc-border h-full",
                lineNo !== null && onSelectLine && "cursor-pointer hover:text-bc-blue",
                isSelected ? "bg-bc-blue/20 text-bc-blue font-semibold" : "text-bc-text-muted"
              )}
              style={{
                width: OVER_UNDER_GUTTER_WIDTH,
                fontSize: fontSize * 0.78,
                lineHeight: `${lineHeight}px`,
              }}
            >
              <span
                className={clsx(
                  "text-[10px] font-semibold uppercase",
                  isLeft ? "text-bc-left" : "text-bc-right"
                )}
              >
                {isLeft ? "L" : "R"}
              </span>
              {halfBookmark && (
                <span
                  data-bookmark={
                    halfBookmark.slot !== undefined ? String(halfBookmark.slot) : "unnumbered"
                  }
                  data-bookmark-moved={halfBookmark.moved ? "true" : undefined}
                  className={clsx(
                    "inline-flex h-3.5 min-w-[14px] items-center justify-center rounded px-0.5 text-[9px] font-bold leading-none",
                    halfBookmark.moved ? "bg-amber-500/80 text-white" : "bg-bc-blue text-white"
                  )}
                >
                  {halfBookmark.slot !== undefined ? halfBookmark.slot : "•"}
                </span>
              )}
              <span>{lineNo ?? "·"}</span>
            </div>
          )}

          <div
            role="gridcell"
            className="w-7 shrink-0 flex items-center justify-center border-r border-bc-border/40 bg-bc-panel/40 h-full"
            style={{ minHeight: lineHeight }}
          >
            {isLeft && canL2R && (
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
                <ArrowRight size={11} />
              </button>
            )}
            {!isLeft && canR2L && (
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
                <ArrowLeft size={11} />
              </button>
            )}
          </div>

          <div
            className="relative flex-1 min-w-0 overflow-hidden px-2 cursor-text h-full"
            onClick={(e) => {
              if (!isSpacer && lineNo !== null && onStartEdit) {
                e.stopPropagation();
                onStartEdit(side, index, lineNo);
              }
            }}
          >
            {isSpacer ? (
              <div
                className="text-bc-text-muted/20 select-none"
                style={{ fontSize, lineHeight: `${lineHeight}px` }}
              >
                ·
              </div>
            ) : (
              <div
                className={clsx(
                  "relative whitespace-pre",
                  wordWrap && "whitespace-pre-wrap break-all"
                )}
                style={{
                  fontSize,
                  lineHeight: `${lineHeight}px`,
                  tabSize: tabWidth,
                  ...(wordWrap ? undefined : { transform: `translate3d(${scrollVar}, 0, 0)` }),
                }}
              >
                {columnLine !== null && (
                  <span
                    aria-hidden="true"
                    data-column-guide={columnLine}
                    className="pointer-events-none absolute top-0 bottom-0 border-l border-bc-border/80"
                    style={{ left: `${columnLine}ch` }}
                  />
                )}
                {content === null
                  ? "\u00a0"
                  : renderLineContent(
                      content,
                      row,
                      side,
                      syntaxHighlighting,
                      highlightChangedLines,
                      ignoreUnimportant,
                      showWhitespace,
                      eol,
                      halfSearchRanges
                    )}
              </div>
            )}
          </div>
        </div>
      );
    };

    return (
      <div
        data-layout="over-under"
        onMouseDown={() => onSelectRow(index)}
        className={clsx(
          "flex flex-col w-full h-full bg-bc-bg",
          isActive && "outline-1 -outline-offset-1 outline-bc-blue/70"
        )}
        style={{ minHeight: lineHeight * 2 }}
      >
        {renderHalf("left")}
        {renderHalf("right")}
      </div>
    );
  }

  return (
    <div
      data-layout="side-by-side"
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
        showLineNumbers={showLineNumbers}
        showWhitespace={showWhitespace}
        tabWidth={tabWidth}
        eolKind={leftEol}
        syntaxHighlighting={syntaxHighlighting}
        highlightChangedLines={highlightChangedLines}
        ignoreUnimportant={ignoreUnimportant}
        showMoved={showMoved}
        columnLine={columnLine}
        dimmed={leftDimmed}
        crosshatch={leftHatch}
        selection={leftSelection}
        searchRanges={leftSearchRanges}
        bookmark={leftBookmark}
        onSelectLine={onSelectLine}
        onStartEdit={onStartEdit}
      />

      <div
        role="gridcell"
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
        showLineNumbers={showLineNumbers}
        showWhitespace={showWhitespace}
        tabWidth={tabWidth}
        eolKind={rightEol}
        syntaxHighlighting={syntaxHighlighting}
        highlightChangedLines={highlightChangedLines}
        ignoreUnimportant={ignoreUnimportant}
        showMoved={showMoved}
        columnLine={columnLine}
        dimmed={rightDimmed}
        crosshatch={rightHatch}
        selection={rightSelection}
        searchRanges={rightSearchRanges}
        bookmark={rightBookmark}
        onSelectLine={onSelectLine}
        onStartEdit={onStartEdit}
      />
    </div>
  );
});
