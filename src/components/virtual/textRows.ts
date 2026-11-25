import type { TokenSpan } from "@/lib/compare/grammar";
import {
  formatSegmentRangeSummary,
  getSegmentStatusLabel,
  isResolutionDisabled,
  type SegmentReview,
} from "@/lib/merge/review";
import {
  collapsedKey,
  filterMergeSegments,
  type DisplayRow,
  type MergeVisibility,
} from "@/lib/views/textDisplay";
import type { DiffLine, InlineDiff, MergeChangeType, MergeSegment } from "@/types";

export type TextRowKind = "equal" | "inserted" | "deleted" | "modified" | "spacer";

export interface TextRow {
  /** Stable key: `${changeType}:${leftLineNo}:${rightLineNo}` (disambiguated only on collision). */
  key: string;
  kind: TextRowKind;
  leftLineNo: number | null;
  rightLineNo: number | null;
  left: string | null;
  right: string | null;
  inlineDiffs: InlineDiff[];
  /** Height in px; equal to lineHeight unless word wrap measured otherwise. */
  height: number;
  /** True when this row belongs to a detected moved block. */
  moved?: boolean;
  /** Shared group ID linking moved delete and insert blocks. */
  moveGroupId?: number;
  /** True when paired via manual alignment command. */
  manual?: boolean;
  /** Syntax token spans for `left` (omitted for plain text or very long lines). */
  leftTokens?: TokenSpan[];
  /** Syntax token spans for `right` (omitted for plain text or very long lines). */
  rightTokens?: TokenSpan[];
  /** True when this changed row differs solely in unimportant tokens. */
  unimportant?: boolean;
  /** Unimportant token spans on the left side. */
  leftUnimportant?: TokenSpan[];
  /** Unimportant token spans on the right side. */
  rightUnimportant?: TokenSpan[];
}

export interface TextRowsBundle {
  rows: TextRow[];
  /** Longest line character count on the left pane (for horizontal scrollbar extent). */
  maxLeftChars: number;
  /** Longest line character count on the right pane (for horizontal scrollbar extent). */
  maxRightChars: number;
}

/**
 * Pure row key for a diff line: `${changeType}:${leftLineNo}:${rightLineNo}`.
 */
export function rowKeyForDiffLine(line: DiffLine): string {
  return `${line.change_type}:${line.line_number_left}:${line.line_number_right}`;
}

/**
 * Pure conversion from `DiffLine[]` to virtualizable `TextRow[]`.
 * Runs in a single linear pass with pre-allocated storage so 1,000,000 rows
 * stay well inside the first-paint budget.
 */
export function buildRows(lines: DiffLine[], lineHeight: number): TextRow[] {
  const n = lines.length;
  const rows = new Array<TextRow>(n);
  let prevKey = "";
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    const baseKey = `${line.change_type}:${line.line_number_left}:${line.line_number_right}`;
    const key = baseKey === prevKey ? `${baseKey}#${i}` : baseKey;
    prevKey = baseKey;
    rows[i] = {
      key,
      kind: line.change_type,
      leftLineNo: line.line_number_left,
      rightLineNo: line.line_number_right,
      left: line.left_content,
      right: line.right_content,
      inlineDiffs: line.inline_diffs,
      height: lineHeight,
      ...(line.moved ? { moved: true } : undefined),
      ...(line.move_group_id !== undefined ? { moveGroupId: line.move_group_id } : undefined),
      ...(line.manual ? { manual: true } : undefined),
      ...(line.left_tokens ? { leftTokens: line.left_tokens } : undefined),
      ...(line.right_tokens ? { rightTokens: line.right_tokens } : undefined),
      ...(line.unimportant ? { unimportant: true } : undefined),
      ...(line.left_unimportant ? { leftUnimportant: line.left_unimportant } : undefined),
      ...(line.right_unimportant ? { rightUnimportant: line.right_unimportant } : undefined),
    };
  }
  return rows;
}

/**
 * Same as `buildRows`, also computing max line lengths per side in the same pass
 * to size horizontal scrollbars without a second O(N) traversal.
 */
export function buildRowsWithMetrics(lines: DiffLine[], lineHeight: number): TextRowsBundle {
  const n = lines.length;
  const rows = new Array<TextRow>(n);
  let maxLeftChars = 0;
  let maxRightChars = 0;
  let prevKey = "";
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    const baseKey = `${line.change_type}:${line.line_number_left}:${line.line_number_right}`;
    const key = baseKey === prevKey ? `${baseKey}#${i}` : baseKey;
    prevKey = baseKey;
    const left = line.left_content;
    const right = line.right_content;
    if (left !== null && left.length > maxLeftChars) maxLeftChars = left.length;
    if (right !== null && right.length > maxRightChars) maxRightChars = right.length;
    rows[i] = {
      key,
      kind: line.change_type,
      leftLineNo: line.line_number_left,
      rightLineNo: line.line_number_right,
      left,
      right,
      inlineDiffs: line.inline_diffs,
      height: lineHeight,
      ...(line.moved ? { moved: true } : undefined),
      ...(line.move_group_id !== undefined ? { moveGroupId: line.move_group_id } : undefined),
      ...(line.manual ? { manual: true } : undefined),
      ...(line.left_tokens ? { leftTokens: line.left_tokens } : undefined),
      ...(line.right_tokens ? { rightTokens: line.right_tokens } : undefined),
      ...(line.unimportant ? { unimportant: true } : undefined),
      ...(line.left_unimportant ? { leftUnimportant: line.left_unimportant } : undefined),
      ...(line.right_unimportant ? { rightUnimportant: line.right_unimportant } : undefined),
    };
  }
  return { rows, maxLeftChars, maxRightChars };
}

/** Contiguous range `[start, end]` (inclusive) of non-equal rows. */
export interface DiffGroup {
  start: number;
  end: number;
}

export interface BuildDiffGroupsOptions {
  /** When true, rows marked `unimportant` are excluded from diff groups & counts. */
  ignoreUnimportant?: boolean;
}

/**
 * Group contiguous changed rows into compact `[start, end]` ranges.
 * O(N) time and O(groups) memory (avoids allocating per-row arrays on huge diffs).
 */
export function buildDiffGroups(
  lines: DiffLine[],
  options?: BuildDiffGroupsOptions
): DiffGroup[] {
  const ignoreUnimportant = Boolean(options?.ignoreUnimportant);
  const groups: DiffGroup[] = [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isDiff = line.change_type !== "equal" && !(ignoreUnimportant && line.unimportant);
    if (isDiff) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      groups.push({ start, end: i - 1 });
      start = -1;
    }
  }
  if (start !== -1) {
    groups.push({ start, end: lines.length - 1 });
  }
  return groups;
}

/**
 * Binary search for the diff group containing `rowIndex`, or `-1` if none.
 */
export function findDiffGroupIndex(groups: DiffGroup[], rowIndex: number): number {
  if (rowIndex < 0 || groups.length === 0) return -1;
  let lo = 0;
  let hi = groups.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const g = groups[mid];
    if (rowIndex < g.start) {
      hi = mid - 1;
    } else if (rowIndex > g.end) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

export type MergeRowKind =
  | "line"
  | "conflict-controls"
  | "resolved-footer"
  | "empty"
  | "collapsed-stable";

export interface MergeRow {
  key: string;
  kind: MergeRowKind;
  segIdx: number;
  changeType: MergeChangeType;
  resolved: boolean;
  isFirstInSegment: boolean;
  isLastInSegment: boolean;
  leftLineNo: number | null;
  baseLineNo: number | null;
  rightLineNo: number | null;
  outputLineNo?: number | null;
  left: string | null;
  base: string | null;
  right: string | null;
  output: string | null;
  outputCount: number;
  height: number;
  /** Number of unchanged lines hidden inside a `collapsed-stable` summary row. */
  collapsedCount?: number;
  /** Review metadata for non-stable segment headers/footers. */
  auto?: boolean;
  reviewed?: boolean;
  statusLabel?: string;
  rangeSummary?: string;
  disabledLeft?: string;
  disabledRight?: string;
  disabledBase?: string;
  disabledBoth?: string;
  leftPreviewLines?: string[];
  rightPreviewLines?: string[];
}

export interface MergeRowsBundle {
  rows: MergeRow[];
  /** Maps `segIdx` -> index of its first row in `rows` (for O(1) conflict jumps). */
  segmentFirstRow: number[];
  /** Longest line character count across visible merge panes (for synced H-scroll). */
  maxPaneChars?: number;
}

export interface ProjectMergeRowsOptions {
  collapseStable?: boolean;
  contextLines?: number;
  expandedStable?: Readonly<Record<number, boolean>>;
  reviews?: readonly SegmentReview[];
}

/**
 * Flatten `MergeSegment[]` into line-granularity `MergeRow[]` so large stable or
 * changed segments are fully virtualized across all four panes.
 */
export function buildMergeRows(
  segments: MergeSegment[],
  lineHeight: number,
  conflictBarHeight: number = Math.max(lineHeight, 36)
): MergeRowsBundle {
  const rows: MergeRow[] = [];
  const segmentFirstRow = new Array<number>(segments.length);

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    segmentFirstRow[segIdx] = rows.length;

    const lLen = seg.left_lines.length;
    const bLen = seg.base_lines.length;
    const rLen = seg.right_lines.length;
    const oLen = seg.output.length;
    const lineCount = Math.max(lLen, bLen, rLen, oLen);
    const startIdx = rows.length;

    if (!seg.resolved) {
      rows.push({
        key: `merge:${segIdx}:controls`,
        kind: "conflict-controls",
        segIdx,
        changeType: seg.change_type,
        resolved: false,
        isFirstInSegment: true,
        isLastInSegment: lineCount === 0,
        leftLineNo: null,
        baseLineNo: null,
        rightLineNo: null,
        left: null,
        base: null,
        right: null,
        output: null,
        outputCount: 0,
        height: conflictBarHeight,
      });
    }

    if (lineCount === 0 && seg.resolved) {
      rows.push({
        key: `merge:${segIdx}:empty`,
        kind: "empty",
        segIdx,
        changeType: seg.change_type,
        resolved: true,
        isFirstInSegment: rows.length === startIdx,
        isLastInSegment: seg.change_type === "stable",
        leftLineNo: null,
        baseLineNo: null,
        rightLineNo: null,
        left: null,
        base: null,
        right: null,
        output: null,
        outputCount: 0,
        height: lineHeight,
      });
    } else {
      for (let k = 0; k < lineCount; k++) {
        rows.push({
          key: `merge:${segIdx}:line:${k}`,
          kind: "line",
          segIdx,
          changeType: seg.change_type,
          resolved: seg.resolved,
          isFirstInSegment: rows.length === startIdx,
          isLastInSegment: false,
          leftLineNo: k < lLen && seg.left_start !== null ? seg.left_start + k + 1 : null,
          baseLineNo: k < bLen && seg.base_start !== null ? seg.base_start + k + 1 : null,
          rightLineNo: k < rLen && seg.right_start !== null ? seg.right_start + k + 1 : null,
          left: k < lLen ? seg.left_lines[k] : null,
          base: k < bLen ? seg.base_lines[k] : null,
          right: k < rLen ? seg.right_lines[k] : null,
          output: k < oLen ? seg.output[k] : null,
          outputCount: oLen,
          height: lineHeight,
        });
      }
    }

    if (seg.resolved && seg.change_type !== "stable") {
      rows.push({
        key: `merge:${segIdx}:resolved`,
        kind: "resolved-footer",
        segIdx,
        changeType: seg.change_type,
        resolved: true,
        isFirstInSegment: rows.length === startIdx,
        isLastInSegment: true,
        leftLineNo: null,
        baseLineNo: null,
        rightLineNo: null,
        left: null,
        base: null,
        right: null,
        output: null,
        outputCount: oLen,
        height: lineHeight,
      });
    } else if (rows.length > startIdx) {
      rows[rows.length - 1].isLastInSegment = true;
    }
  }

  return { rows, segmentFirstRow };
}

export interface ProjectedLineRow extends TextRow {
  rowKind: "line";
  /** Original 0-based index in `CompareResult.lines`. */
  origIndex: number;
}

export interface ProjectedCollapsedRow {
  rowKind: "collapsed";
  key: string;
  count: number;
  from: number;
  to: number;
  direction: "before" | "after" | "between";
  height: number;
}

export type ProjectedRow = ProjectedLineRow | ProjectedCollapsedRow;

export interface ProjectedRowsBundle {
  rows: ProjectedRow[];
  maxLeftChars: number;
  maxRightChars: number;
  /** Last original row index that has non-null left content (for EOF crosshatch). */
  lastLeftRowIndex: number;
  /** Last original row index that has non-null right content (for EOF crosshatch). */
  lastRightRowIndex: number;
}

/**
 * Convert `DisplayRow[]` from `projectRows()` into virtualizer-ready `ProjectedRow[]`
 * with horizontal scrollbar metrics and EOF boundaries in a single linear pass.
 */
export function buildProjectedRowsWithMetrics(
  displayRows: readonly DisplayRow[],
  lineHeight: number,
  overUnder = false
): ProjectedRowsBundle {
  const n = displayRows.length;
  const rows = new Array<ProjectedRow>(n);
  const rowHeight = overUnder ? lineHeight * 2 : lineHeight;
  const collapsedHeight = Math.max(26, lineHeight + 6);
  let maxLeftChars = 0;
  let maxRightChars = 0;
  let lastLeftRowIndex = -1;
  let lastRightRowIndex = -1;
  let prevKey = "";

  for (let i = 0; i < n; i++) {
    const d = displayRows[i];
    if (d.kind === "collapsed") {
      const key = collapsedKey(d.from, d.to);
      rows[i] = {
        rowKind: "collapsed",
        key,
        count: d.count,
        from: d.from,
        to: d.to,
        direction: d.direction,
        height: collapsedHeight,
      };
      prevKey = key;
      continue;
    }

    if (d.kind === "spacer") {
      const key = `spacer:${i}`;
      rows[i] = {
        rowKind: "line",
        origIndex: -1,
        key,
        kind: "spacer",
        leftLineNo: null,
        rightLineNo: null,
        left: null,
        right: null,
        inlineDiffs: [],
        height: d.height,
      };
      prevKey = key;
      continue;
    }

    const line = d.left ?? d.right;
    if (!line) {
      const key = `empty:${d.index}`;
      rows[i] = {
        rowKind: "line",
        origIndex: d.index,
        key,
        kind: "spacer",
        leftLineNo: null,
        rightLineNo: null,
        left: null,
        right: null,
        inlineDiffs: [],
        height: rowHeight,
      };
      prevKey = key;
      continue;
    }

    const baseKey = `${line.change_type}:${line.line_number_left}:${line.line_number_right}`;
    const key = baseKey === prevKey ? `${baseKey}#${d.index}` : baseKey;
    prevKey = baseKey;

    const left = line.left_content;
    const right = line.right_content;
    if (left !== null) {
      if (left.length > maxLeftChars) maxLeftChars = left.length;
      if (d.index > lastLeftRowIndex) lastLeftRowIndex = d.index;
    }
    if (right !== null) {
      if (right.length > maxRightChars) maxRightChars = right.length;
      if (d.index > lastRightRowIndex) lastRightRowIndex = d.index;
    }

    rows[i] = {
      rowKind: "line",
      origIndex: d.index,
      key,
      kind: line.change_type,
      leftLineNo: line.line_number_left,
      rightLineNo: line.line_number_right,
      left,
      right,
      inlineDiffs: line.inline_diffs,
      height: rowHeight,
      ...(line.moved ? { moved: true } : undefined),
      ...(line.move_group_id !== undefined ? { moveGroupId: line.move_group_id } : undefined),
      ...(line.manual ? { manual: true } : undefined),
      ...(line.left_tokens ? { leftTokens: line.left_tokens } : undefined),
      ...(line.right_tokens ? { rightTokens: line.right_tokens } : undefined),
      ...(line.unimportant ? { unimportant: true } : undefined),
      ...(line.left_unimportant ? { leftUnimportant: line.left_unimportant } : undefined),
      ...(line.right_unimportant ? { rightUnimportant: line.right_unimportant } : undefined),
    };
  }

  return { rows, maxLeftChars, maxRightChars, lastLeftRowIndex, lastRightRowIndex };
}

export interface ProjectedMergeRowsBundle extends MergeRowsBundle {
  visibleSegmentIndices: number[];
  hiddenSegmentCount: number;
  hiddenUnresolvedConflicts: number;
}

function appendSegmentRows(
  rows: MergeRow[],
  seg: MergeSegment,
  segIdx: number,
  totalSegments: number,
  outputBaseLine: number,
  lineHeight: number,
  conflictBarHeight: number,
  options?: ProjectMergeRowsOptions
): number {
  const lLen = seg.left_lines.length;
  const bLen = seg.base_lines.length;
  const rLen = seg.right_lines.length;
  const oLen = seg.output.length;
  const lineCount = Math.max(lLen, bLen, rLen, oLen);
  const startIdx = rows.length;
  let maxChars = 0;

  const review = options?.reviews?.[segIdx];
  const isCollapsedStable =
    Boolean(options?.collapseStable) &&
    seg.change_type === "stable" &&
    !options?.expandedStable?.[segIdx];

  if (isCollapsedStable && lineCount > 0) {
    const ctx = Math.max(0, Math.floor(options?.contextLines ?? 3));
    const hasPrevChange = segIdx > 0;
    const hasNextChange = segIdx < totalSegments - 1;
    const topKeep = hasPrevChange ? Math.min(ctx, lineCount) : 0;
    const bottomKeep = hasNextChange ? Math.min(ctx, Math.max(0, lineCount - topKeep)) : 0;
    const hiddenCount = lineCount - topKeep - bottomKeep;

    if (hiddenCount > 1) {
      for (let k = 0; k < topKeep; k++) {
        const l = k < lLen ? seg.left_lines[k] : null;
        const b = k < bLen ? seg.base_lines[k] : null;
        const r = k < rLen ? seg.right_lines[k] : null;
        const o = k < oLen ? seg.output[k] : null;
        if (l && l.length > maxChars) maxChars = l.length;
        if (b && b.length > maxChars) maxChars = b.length;
        if (r && r.length > maxChars) maxChars = r.length;
        if (o && o.length > maxChars) maxChars = o.length;
        rows.push({
          key: `merge:${segIdx}:line:${k}`,
          kind: "line",
          segIdx,
          changeType: seg.change_type,
          resolved: seg.resolved,
          isFirstInSegment: rows.length === startIdx,
          isLastInSegment: false,
          leftLineNo: k < lLen && seg.left_start !== null ? seg.left_start + k + 1 : null,
          baseLineNo: k < bLen && seg.base_start !== null ? seg.base_start + k + 1 : null,
          rightLineNo: k < rLen && seg.right_start !== null ? seg.right_start + k + 1 : null,
          outputLineNo: k < oLen ? outputBaseLine + k + 1 : null,
          left: l,
          base: b,
          right: r,
          output: o,
          outputCount: oLen,
          height: lineHeight,
        });
      }

      rows.push({
        key: `merge:${segIdx}:collapsed`,
        kind: "collapsed-stable",
        segIdx,
        changeType: "stable",
        resolved: true,
        isFirstInSegment: rows.length === startIdx,
        isLastInSegment: bottomKeep === 0,
        leftLineNo: null,
        baseLineNo: null,
        rightLineNo: null,
        outputLineNo: null,
        left: null,
        base: null,
        right: null,
        output: null,
        outputCount: oLen,
        collapsedCount: hiddenCount,
        height: Math.max(26, lineHeight + 4),
      });

      for (let k = lineCount - bottomKeep; k < lineCount; k++) {
        const l = k < lLen ? seg.left_lines[k] : null;
        const b = k < bLen ? seg.base_lines[k] : null;
        const r = k < rLen ? seg.right_lines[k] : null;
        const o = k < oLen ? seg.output[k] : null;
        if (l && l.length > maxChars) maxChars = l.length;
        if (b && b.length > maxChars) maxChars = b.length;
        if (r && r.length > maxChars) maxChars = r.length;
        if (o && o.length > maxChars) maxChars = o.length;
        rows.push({
          key: `merge:${segIdx}:line:${k}`,
          kind: "line",
          segIdx,
          changeType: seg.change_type,
          resolved: seg.resolved,
          isFirstInSegment: rows.length === startIdx,
          isLastInSegment: k === lineCount - 1,
          leftLineNo: k < lLen && seg.left_start !== null ? seg.left_start + k + 1 : null,
          baseLineNo: k < bLen && seg.base_start !== null ? seg.base_start + k + 1 : null,
          rightLineNo: k < rLen && seg.right_start !== null ? seg.right_start + k + 1 : null,
          outputLineNo: k < oLen ? outputBaseLine + k + 1 : null,
          left: l,
          base: b,
          right: r,
          output: o,
          outputCount: oLen,
          height: lineHeight,
        });
      }
      return maxChars;
    }
  }

  const leftAvail = seg.change_type !== "stable" ? isResolutionDisabled(seg, "left") : { disabled: false };
  const rightAvail = seg.change_type !== "stable" ? isResolutionDisabled(seg, "right") : { disabled: false };
  const baseAvail = seg.change_type !== "stable" ? isResolutionDisabled(seg, "base") : { disabled: false };
  const bothAvail = seg.change_type !== "stable" ? isResolutionDisabled(seg, "both") : { disabled: false };
  const statusLabel = review ? getSegmentStatusLabel(review) : undefined;
  const rangeSummary = review ? formatSegmentRangeSummary(review.ranges) : undefined;

  if (!seg.resolved) {
    rows.push({
      key: `merge:${segIdx}:controls`,
      kind: "conflict-controls",
      segIdx,
      changeType: seg.change_type,
      resolved: false,
      isFirstInSegment: true,
      isLastInSegment: lineCount === 0,
      leftLineNo: null,
      baseLineNo: null,
      rightLineNo: null,
      outputLineNo: null,
      left: null,
      base: null,
      right: null,
      output: null,
      outputCount: 0,
      height: conflictBarHeight,
      auto: review?.auto ?? false,
      reviewed: review?.reviewed ?? false,
      statusLabel: statusLabel ?? "Unresolved",
      rangeSummary,
      disabledLeft: leftAvail.disabled ? leftAvail.reason : undefined,
      disabledRight: rightAvail.disabled ? rightAvail.reason : undefined,
      disabledBase: baseAvail.disabled ? baseAvail.reason : undefined,
      disabledBoth: bothAvail.disabled ? bothAvail.reason : undefined,
      leftPreviewLines: seg.left_lines,
      rightPreviewLines: seg.right_lines,
    });
  }

  if (lineCount === 0 && seg.resolved) {
    rows.push({
      key: `merge:${segIdx}:empty`,
      kind: "empty",
      segIdx,
      changeType: seg.change_type,
      resolved: true,
      isFirstInSegment: rows.length === startIdx,
      isLastInSegment: seg.change_type === "stable",
      leftLineNo: null,
      baseLineNo: null,
      rightLineNo: null,
      outputLineNo: null,
      left: null,
      base: null,
      right: null,
      output: null,
      outputCount: 0,
      height: lineHeight,
    });
  } else {
    for (let k = 0; k < lineCount; k++) {
      const l = k < lLen ? seg.left_lines[k] : null;
      const b = k < bLen ? seg.base_lines[k] : null;
      const r = k < rLen ? seg.right_lines[k] : null;
      const o = k < oLen ? seg.output[k] : null;
      if (l && l.length > maxChars) maxChars = l.length;
      if (b && b.length > maxChars) maxChars = b.length;
      if (r && r.length > maxChars) maxChars = r.length;
      if (o && o.length > maxChars) maxChars = o.length;
      rows.push({
        key: `merge:${segIdx}:line:${k}`,
        kind: "line",
        segIdx,
        changeType: seg.change_type,
        resolved: seg.resolved,
        isFirstInSegment: rows.length === startIdx,
        isLastInSegment: false,
        leftLineNo: k < lLen && seg.left_start !== null ? seg.left_start + k + 1 : null,
        baseLineNo: k < bLen && seg.base_start !== null ? seg.base_start + k + 1 : null,
        rightLineNo: k < rLen && seg.right_start !== null ? seg.right_start + k + 1 : null,
        outputLineNo: k < oLen ? outputBaseLine + k + 1 : null,
        left: l,
        base: b,
        right: r,
        output: o,
        outputCount: oLen,
        height: lineHeight,
      });
    }
  }

  if (seg.resolved && seg.change_type !== "stable") {
    rows.push({
      key: `merge:${segIdx}:resolved`,
      kind: "resolved-footer",
      segIdx,
      changeType: seg.change_type,
      resolved: true,
      isFirstInSegment: rows.length === startIdx,
      isLastInSegment: true,
      leftLineNo: null,
      baseLineNo: null,
      rightLineNo: null,
      outputLineNo: null,
      left: null,
      base: null,
      right: null,
      output: null,
      outputCount: oLen,
      height: Math.max(lineHeight + 6, 28),
      auto: review?.auto ?? (seg.change_type !== "conflict"),
      reviewed: review?.reviewed ?? false,
      statusLabel,
      rangeSummary,
      disabledLeft: leftAvail.disabled ? leftAvail.reason : undefined,
      disabledRight: rightAvail.disabled ? rightAvail.reason : undefined,
      disabledBase: baseAvail.disabled ? baseAvail.reason : undefined,
      disabledBoth: bothAvail.disabled ? bothAvail.reason : undefined,
      leftPreviewLines: seg.left_lines,
      rightPreviewLines: seg.right_lines,
    });
  } else if (rows.length > startIdx) {
    rows[rows.length - 1].isLastInSegment = true;
  }

  return maxChars;
}

/**
 * Filter merge segments by `MergeVisibility` while preserving original `segIdx`
 * on every row so conflict resolution and Output Editor line alignment remain exact.
 */
export function projectMergeRows(
  segments: MergeSegment[],
  visibility: MergeVisibility,
  lineHeight: number,
  conflictBarHeight: number = Math.max(lineHeight, 36),
  options?: ProjectMergeRowsOptions
): ProjectedMergeRowsBundle {
  const filter = filterMergeSegments(segments, visibility);
  const rows: MergeRow[] = [];
  const segmentFirstRow = new Array<number>(segments.length).fill(-1);
  let maxPaneChars = 0;

  // Precompute 0-based output start lines for every segment so output line numbers stay exact.
  const outputStarts = new Array<number>(segments.length);
  let outCursor = 0;
  for (let i = 0; i < segments.length; i++) {
    outputStarts[i] = outCursor;
    outCursor += segments[i].output.length;
  }

  for (let vi = 0; vi < filter.visibleIndices.length; vi++) {
    const segIdx = filter.visibleIndices[vi];
    const seg = segments[segIdx];
    segmentFirstRow[segIdx] = rows.length;
    const segMax = appendSegmentRows(
      rows,
      seg,
      segIdx,
      segments.length,
      outputStarts[segIdx],
      lineHeight,
      conflictBarHeight,
      options
    );
    if (segMax > maxPaneChars) maxPaneChars = segMax;
  }

  return {
    rows,
    segmentFirstRow,
    maxPaneChars,
    visibleSegmentIndices: filter.visibleIndices,
    hiddenSegmentCount: filter.hiddenSegmentCount,
    hiddenUnresolvedConflicts: filter.hiddenUnresolvedConflicts,
  };
}
