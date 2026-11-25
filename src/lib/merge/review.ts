/**
 * Pure merge review workflow state model, reducer, undo/redo, filtering,
 * bulk planning, counter computation, and output derivation (issue #40).
 *
 * Pure and worker/Node-safe: no DOM, React, Zustand, or Electron dependencies.
 * The merge engine's `MergeResult` is treated as strictly immutable.
 */
import type { MergeChangeType, MergeResult, MergeSegment } from "@/types";

export type Resolution =
  | { kind: "left" }
  | { kind: "right" }
  | { kind: "base" }
  | { kind: "both"; order: "left-right" | "right-left" }
  | { kind: "custom"; lines: string[] }
  | { kind: "unresolved" };

export type QueueFilter = "all" | "unresolved" | "resolved" | "conflicts" | "auto";

export type MergeLayoutPreset = "four-pane" | "three-pane" | "focus-output" | "review";

export interface SegmentRanges {
  /** 1-based inclusive `[start, end]`, or `null` when that side has 0 lines. */
  base: [number, number] | null;
  left: [number, number] | null;
  right: [number, number] | null;
  output: [number, number] | null;
}

export interface SegmentReview {
  index: number;
  changeType: MergeChangeType;
  /** 1-based inclusive line ranges for display. */
  ranges: SegmentRanges;
  resolution: Resolution;
  /** True when the segment was auto-resolved by the merge engine and not overridden. */
  auto: boolean;
  /** True when the user explicitly marked it reviewed. */
  reviewed: boolean;
  /** Optional note for the merge report. */
  note?: string;
}

export interface ResolutionSnapshot {
  resolutions: Resolution[];
  autoFlags: boolean[];
  reviewedFlags: boolean[];
  label: string;
}

export interface MergeReviewState {
  segments: SegmentReview[];
  /** Active segment index (0..segments.length-1, or -1 if empty). */
  cursor: number;
  filter: QueueFilter;
  searchQuery: string;
  /** Multi-selected segment indices in the queue. */
  selectedIndices: number[];
  layoutPreset: MergeLayoutPreset;
  showBase: boolean;
  showOutput: boolean;
  collapseStable: boolean;
  contextLines: number;
  /** Per-segment expand override for collapsed stable segments. */
  expandedStable: Record<number, boolean>;
  undoStack: ResolutionSnapshot[];
  redoStack: ResolutionSnapshot[];
}

export interface MergeCounters {
  totalSegments: number;
  nonStableCount: number;
  stableCount: number;
  totalConflicts: number;
  unresolvedCount: number;
  resolvedCount: number;
  autoResolvedCount: number;
  userResolvedCount: number;
  reviewedCount: number;
  /** Always 1-based within `1..totalSegments` (0 only if there are 0 segments). Never a placeholder. */
  currentSegmentNumber: number;
  /**
   * Always 1-based within `1..unresolvedCount` when `unresolvedCount > 0` (0 when none remain).
   * Never returns a placeholder like `-1` when conflicts exist.
   */
  currentConflictNumber: number;
}

export interface ResolutionAvailability {
  disabled: boolean;
  reason?: string;
}

export interface BulkPlanPreview {
  segIdx: number;
  lineSummary: string;
  preview: string;
  hasCustomEdit: boolean;
}

export interface BulkResolutionPlan {
  targetIndices: number[];
  totalCount: number;
  customEditCount: number;
  previews: BulkPlanPreview[];
}

export const MAX_REVIEW_UNDO = 100;
export const DEFAULT_MERGE_CONTEXT_LINES = 3;

function oneBasedRange(startZero: number | null, length: number): [number, number] | null {
  if (length <= 0 || startZero === null) return null;
  return [startZero + 1, startZero + length];
}

export function initialResolutionForSegment(seg: MergeSegment): {
  resolution: Resolution;
  auto: boolean;
} {
  switch (seg.change_type) {
    case "stable":
      return { resolution: { kind: "base" }, auto: false };
    case "left_changed":
      return { resolution: { kind: "left" }, auto: true };
    case "right_changed":
      return { resolution: { kind: "right" }, auto: true };
    case "both_same":
      return { resolution: { kind: "left" }, auto: true };
    case "conflict":
      return seg.resolved
        ? { resolution: { kind: "custom", lines: seg.output.slice() }, auto: false }
        : { resolution: { kind: "unresolved" }, auto: false };
  }
}

export function resolutionLines(segment: MergeSegment, resolution: Resolution): string[] {
  switch (resolution.kind) {
    case "left":
      return segment.left_lines;
    case "right":
      return segment.right_lines;
    case "base":
      return segment.base_lines;
    case "both":
      return resolution.order === "left-right"
        ? [...segment.left_lines, ...segment.right_lines]
        : [...segment.right_lines, ...segment.left_lines];
    case "custom":
      return resolution.lines;
    case "unresolved":
      return [];
  }
}

export function recomputeOutputRanges(
  result: MergeResult,
  segments: SegmentReview[]
): SegmentReview[] {
  let outLine = 0;
  let changed = false;
  const next = new Array<SegmentReview>(segments.length);

  for (let i = 0; i < segments.length; i++) {
    const rev = segments[i];
    const seg = result.segments[i];
    const lines = seg ? resolutionLines(seg, rev.resolution) : [];
    const nextRange: [number, number] | null =
      lines.length > 0 ? [outLine + 1, outLine + lines.length] : null;
    outLine += lines.length;

    const prevRange = rev.ranges.output;
    const same =
      (prevRange === null && nextRange === null) ||
      (prevRange !== null &&
        nextRange !== null &&
        prevRange[0] === nextRange[0] &&
        prevRange[1] === nextRange[1]);

    if (same) {
      next[i] = rev;
    } else {
      changed = true;
      next[i] = {
        ...rev,
        ranges: {
          ...rev.ranges,
          output: nextRange,
        },
      };
    }
  }

  return changed ? next : segments;
}

export function createMergeReviewState(
  result: MergeResult,
  opts?: {
    layoutPreset?: MergeLayoutPreset;
    collapseStable?: boolean;
    contextLines?: number;
    filter?: QueueFilter;
  }
): MergeReviewState {
  const n = result.segments.length;
  const segments = new Array<SegmentReview>(n);
  let outLine = 0;
  let firstUnresolved = -1;
  let firstNonStable = -1;

  for (let i = 0; i < n; i++) {
    const seg = result.segments[i];
    const { resolution, auto } = initialResolutionForSegment(seg);
    const outLines = resolutionLines(seg, resolution);
    const outRange: [number, number] | null =
      outLines.length > 0 ? [outLine + 1, outLine + outLines.length] : null;
    outLine += outLines.length;

    if (firstUnresolved === -1 && resolution.kind === "unresolved") {
      firstUnresolved = i;
    }
    if (firstNonStable === -1 && seg.change_type !== "stable") {
      firstNonStable = i;
    }

    segments[i] = {
      index: i,
      changeType: seg.change_type,
      ranges: {
        base: oneBasedRange(seg.base_start, seg.base_lines.length),
        left: oneBasedRange(seg.left_start, seg.left_lines.length),
        right: oneBasedRange(seg.right_start, seg.right_lines.length),
        output: outRange,
      },
      resolution,
      auto,
      reviewed: false,
    };
  }

  const preset: MergeLayoutPreset = opts?.layoutPreset ?? "four-pane";
  const showBase = preset === "four-pane" || preset === "review";
  const showOutput = true;

  return {
    segments,
    cursor: firstUnresolved >= 0 ? firstUnresolved : firstNonStable >= 0 ? firstNonStable : n > 0 ? 0 : -1,
    filter: opts?.filter ?? "all",
    searchQuery: "",
    selectedIndices: [],
    layoutPreset: preset,
    showBase,
    showOutput,
    collapseStable: opts?.collapseStable ?? false,
    contextLines: Math.max(0, Math.min(50, Math.round(opts?.contextLines ?? DEFAULT_MERGE_CONTEXT_LINES))),
    expandedStable: {},
    undoStack: [],
    redoStack: [],
  };
}

/**
 * Derive effective `MergeSegment[]` from immutable `MergeResult` + review resolutions.
 */
export function deriveResolvedSegments(
  result: MergeResult,
  reviews: readonly SegmentReview[]
): MergeSegment[] {
  const n = result.segments.length;
  const derived = new Array<MergeSegment>(n);
  for (let i = 0; i < n; i++) {
    const seg = result.segments[i];
    const rev = reviews[i];
    if (!rev) {
      derived[i] = seg;
      continue;
    }
    const resolved = rev.resolution.kind !== "unresolved";
    const output = resolutionLines(seg, rev.resolution);
    if (seg.resolved === resolved && seg.output === output) {
      derived[i] = seg;
    } else {
      derived[i] = {
        ...seg,
        resolved,
        output,
      };
    }
  }
  return derived;
}

/**
 * Derive the full output text from immutable `MergeResult` and review state.
 * Never includes conflict markers unless `includeConflictMarkers` is explicitly true.
 */
export function deriveOutputText(
  result: MergeResult,
  reviews: readonly SegmentReview[],
  opts?: {
    includeConflictMarkers?: boolean;
    formatMarkers?: (seg: MergeSegment) => string[];
  }
): string {
  const lines: string[] = [];
  const includeMarkers = Boolean(opts?.includeConflictMarkers);

  for (let i = 0; i < result.segments.length; i++) {
    const seg = result.segments[i];
    const rev = reviews[i];
    const res = rev?.resolution ?? initialResolutionForSegment(seg).resolution;

    let segLines: string[];
    if (res.kind === "unresolved" && includeMarkers) {
      segLines = opts?.formatMarkers
        ? opts.formatMarkers(seg)
        : ["<<<<<<< LEFT", ...seg.left_lines, "=======", ...seg.right_lines, ">>>>>>> RIGHT"];
    } else {
      segLines = resolutionLines(seg, res);
    }

    for (let k = 0; k < segLines.length; k++) {
      lines.push(segLines[k]);
    }
  }

  return lines.join("\n") + (result.trailing_newline && lines.length > 0 ? "\n" : "");
}

export function isResolutionDisabled(
  segment: MergeSegment,
  choice: "left" | "right" | "base" | "both"
): ResolutionAvailability {
  const hasLeft = segment.left_lines.length > 0;
  const hasRight = segment.right_lines.length > 0;
  const hasBase = segment.base_lines.length > 0;

  switch (choice) {
    case "both":
      if (!hasLeft && !hasRight) {
        return { disabled: true, reason: "Neither left nor right has content to combine." };
      }
      if (!hasLeft) {
        return { disabled: true, reason: "Left side is empty; Take Both requires content on both sides." };
      }
      if (!hasRight) {
        return { disabled: true, reason: "Right side is empty; Take Both requires content on both sides." };
      }
      return { disabled: false };
    case "left":
      if (!hasLeft && !hasBase && hasRight) {
        return {
          disabled: true,
          reason: "No left content (pure right insertion); use Take Base to discard.",
        };
      }
      return { disabled: false };
    case "right":
      if (!hasRight && !hasBase && hasLeft) {
        return {
          disabled: true,
          reason: "No right content (pure left insertion); use Take Base to discard.",
        };
      }
      return { disabled: false };
    case "base":
      if (!hasBase && !hasLeft && !hasRight) {
        return { disabled: true, reason: "Base segment is empty." };
      }
      return { disabled: false };
  }
}

export function getSegmentStatusLabel(review: SegmentReview): string {
  if (review.changeType === "stable") return "Unchanged";
  if (review.resolution.kind === "unresolved") return "Unresolved";
  if (review.auto) {
    if (review.changeType === "left_changed") return "Auto (Left)";
    if (review.changeType === "right_changed") return "Auto (Right)";
    if (review.changeType === "both_same") return "Auto (Both)";
    return "Auto";
  }
  switch (review.resolution.kind) {
    case "left":
      return "Taken left";
    case "right":
      return "Taken right";
    case "base":
      return "Taken base";
    case "both":
      return review.resolution.order === "left-right" ? "Taken both (L+R)" : "Taken both (R+L)";
    case "custom":
      return "Edited";
  }
}

export function getChangeTypeLabel(changeType: MergeChangeType): string {
  switch (changeType) {
    case "stable":
      return "Unchanged";
    case "left_changed":
      return "Left change";
    case "right_changed":
      return "Right change";
    case "both_same":
      return "Both same";
    case "conflict":
      return "Conflict";
  }
}

export function formatLineRange(range: [number, number] | null): string {
  if (!range) return "—";
  return range[0] === range[1] ? `${range[0]}` : `${range[0]}–${range[1]}`;
}

export function formatSegmentRangeSummary(ranges: SegmentRanges): string {
  const parts: string[] = [];
  if (ranges.left) parts.push(`L:${formatLineRange(ranges.left)}`);
  if (ranges.base) parts.push(`B:${formatLineRange(ranges.base)}`);
  if (ranges.right) parts.push(`R:${formatLineRange(ranges.right)}`);
  if (parts.length === 0) return "empty";
  return parts.join(" · ");
}

export function getSegmentPreviewText(seg: MergeSegment, maxChars = 72): string {
  const candidate =
    seg.left_lines.find((l) => l.trim().length > 0) ??
    seg.right_lines.find((l) => l.trim().length > 0) ??
    seg.base_lines.find((l) => l.trim().length > 0) ??
    seg.left_lines[0] ??
    seg.right_lines[0] ??
    seg.base_lines[0] ??
    "(empty)";
  const trimmed = candidate.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

export function matchesQueueFilter(review: SegmentReview, filter: QueueFilter): boolean {
  if (review.changeType === "stable") return false;
  switch (filter) {
    case "all":
      return true;
    case "unresolved":
      return review.resolution.kind === "unresolved";
    case "conflicts":
      return review.changeType === "conflict" || review.resolution.kind === "unresolved";
    case "resolved":
      return review.resolution.kind !== "unresolved";
    case "auto":
      return review.auto && review.resolution.kind !== "unresolved";
  }
}

function matchesSearch(seg: MergeSegment, review: SegmentReview, needleLower: string): boolean {
  if (!needleLower) return true;
  if (getSegmentStatusLabel(review).toLowerCase().includes(needleLower)) return true;
  if (getChangeTypeLabel(review.changeType).toLowerCase().includes(needleLower)) return true;
  if (review.note && review.note.toLowerCase().includes(needleLower)) return true;
  if (formatSegmentRangeSummary(review.ranges).toLowerCase().includes(needleLower)) return true;
  for (let i = 0; i < seg.left_lines.length; i++) {
    if (seg.left_lines[i].toLowerCase().includes(needleLower)) return true;
  }
  for (let i = 0; i < seg.right_lines.length; i++) {
    if (seg.right_lines[i].toLowerCase().includes(needleLower)) return true;
  }
  for (let i = 0; i < seg.base_lines.length; i++) {
    if (seg.base_lines[i].toLowerCase().includes(needleLower)) return true;
  }
  if (review.resolution.kind === "custom") {
    for (let i = 0; i < review.resolution.lines.length; i++) {
      if (review.resolution.lines[i].toLowerCase().includes(needleLower)) return true;
    }
  }
  return false;
}

/**
 * Filter non-stable segments for the conflict/segment queue using `state.filter` and `state.searchQuery`.
 */
export function filterQueueSegments(
  result: MergeResult,
  state: Pick<MergeReviewState, "segments" | "filter" | "searchQuery">
): SegmentReview[] {
  const needle = state.searchQuery.trim().toLowerCase();
  const out: SegmentReview[] = [];
  for (let i = 0; i < state.segments.length; i++) {
    const rev = state.segments[i];
    if (!matchesQueueFilter(rev, state.filter)) continue;
    const seg = result.segments[i];
    if (needle && seg && !matchesSearch(seg, rev, needle)) continue;
    out.push(rev);
  }
  return out;
}

/**
 * Compute exact merge counters and 1-based conflict/segment numbers.
 * Never returns a placeholder value while segments or conflicts exist.
 */
export function computeCounters(state: Pick<MergeReviewState, "segments" | "cursor">): MergeCounters {
  const totalSegments = state.segments.length;
  let stableCount = 0;
  let totalConflicts = 0;
  let unresolvedCount = 0;
  let resolvedCount = 0;
  let autoResolvedCount = 0;
  let userResolvedCount = 0;
  let reviewedCount = 0;
  let currentConflictNumber = 0;
  let firstAtOrAfterCursor = 0;

  for (let i = 0; i < totalSegments; i++) {
    const rev = state.segments[i];
    if (rev.changeType === "stable") {
      stableCount++;
      continue;
    }
    if (rev.changeType === "conflict") totalConflicts++;
    if (rev.reviewed) reviewedCount++;

    if (rev.resolution.kind === "unresolved") {
      unresolvedCount++;
      if (i === state.cursor) {
        currentConflictNumber = unresolvedCount;
      } else if (firstAtOrAfterCursor === 0 && i >= state.cursor) {
        firstAtOrAfterCursor = unresolvedCount;
      }
    } else {
      resolvedCount++;
      if (rev.auto) autoResolvedCount++;
      else userResolvedCount++;
    }
  }

  if (unresolvedCount > 0 && currentConflictNumber === 0) {
    currentConflictNumber = firstAtOrAfterCursor > 0 ? firstAtOrAfterCursor : 1;
  }

  const currentSegmentNumber =
    totalSegments === 0
      ? 0
      : state.cursor >= 0 && state.cursor < totalSegments
        ? state.cursor + 1
        : 1;

  return {
    totalSegments,
    nonStableCount: totalSegments - stableCount,
    stableCount,
    totalConflicts,
    unresolvedCount,
    resolvedCount,
    autoResolvedCount,
    userResolvedCount,
    reviewedCount,
    currentSegmentNumber,
    currentConflictNumber,
  };
}

function captureSnapshot(segments: readonly SegmentReview[], label: string): ResolutionSnapshot {
  const n = segments.length;
  const resolutions = new Array<Resolution>(n);
  const autoFlags = new Array<boolean>(n);
  const reviewedFlags = new Array<boolean>(n);
  for (let i = 0; i < n; i++) {
    resolutions[i] = segments[i].resolution;
    autoFlags[i] = segments[i].auto;
    reviewedFlags[i] = segments[i].reviewed;
  }
  return { resolutions, autoFlags, reviewedFlags, label };
}

function pushUndo(
  stack: readonly ResolutionSnapshot[],
  snapshot: ResolutionSnapshot
): ResolutionSnapshot[] {
  const next = stack.length >= MAX_REVIEW_UNDO
    ? stack.slice(stack.length - MAX_REVIEW_UNDO + 1)
    : stack.slice();
  next.push(snapshot);
  return next;
}

function applySnapshot(
  segments: readonly SegmentReview[],
  snapshot: ResolutionSnapshot,
  result: MergeResult
): SegmentReview[] {
  const next = new Array<SegmentReview>(segments.length);
  for (let i = 0; i < segments.length; i++) {
    const rev = segments[i];
    const res = snapshot.resolutions[i] ?? rev.resolution;
    const auto = snapshot.autoFlags[i] ?? rev.auto;
    const reviewed = snapshot.reviewedFlags[i] ?? rev.reviewed;
    if (rev.resolution === res && rev.auto === auto && rev.reviewed === reviewed) {
      next[i] = rev;
    } else {
      next[i] = { ...rev, resolution: res, auto, reviewed };
    }
  }
  return recomputeOutputRanges(result, next);
}

/**
 * Apply a single-segment resolution as one undoable action.
 */
export function applySingleResolution(
  state: MergeReviewState,
  result: MergeResult,
  segIdx: number,
  resolution: Resolution,
  label = "Resolve segment"
): MergeReviewState {
  if (segIdx < 0 || segIdx >= state.segments.length) return state;
  const snapshot = captureSnapshot(state.segments, label);
  const nextSegments = state.segments.slice();
  nextSegments[segIdx] = {
    ...nextSegments[segIdx],
    resolution,
    auto: false,
  };
  return {
    ...state,
    segments: recomputeOutputRanges(result, nextSegments),
    cursor: segIdx,
    undoStack: pushUndo(state.undoStack, snapshot),
    redoStack: [],
  };
}

/**
 * Reset a single segment back to `unresolved` (if conflict) or engine auto-resolution.
 */
export function resetSegmentResolution(
  state: MergeReviewState,
  result: MergeResult,
  segIdx: number
): MergeReviewState {
  const seg = result.segments[segIdx];
  if (!seg || segIdx < 0 || segIdx >= state.segments.length) return state;
  const initial = initialResolutionForSegment(seg);
  const snapshot = captureSnapshot(state.segments, "Reset segment");
  const nextSegments = state.segments.slice();
  nextSegments[segIdx] = {
    ...nextSegments[segIdx],
    resolution: initial.resolution,
    auto: initial.auto,
  };
  return {
    ...state,
    segments: recomputeOutputRanges(result, nextSegments),
    cursor: segIdx,
    undoStack: pushUndo(state.undoStack, snapshot),
    redoStack: [],
  };
}

/**
 * Manual resolved/unresolved override for a segment:
 * - If currently unresolved, marks resolved (empty custom output unless user edits).
 * - If currently resolved conflict, marks back to unresolved.
 */
export function toggleManualResolved(
  state: MergeReviewState,
  result: MergeResult,
  segIdx: number
): MergeReviewState {
  const rev = state.segments[segIdx];
  if (!rev || rev.changeType === "stable") return state;
  if (rev.resolution.kind === "unresolved") {
    return applySingleResolution(state, result, segIdx, { kind: "custom", lines: [] }, "Mark resolved");
  }
  return applySingleResolution(state, result, segIdx, { kind: "unresolved" }, "Mark unresolved");
}

/**
 * Toggle the independent `reviewed` user marker without altering output text.
 */
export function toggleSegmentReviewed(
  state: MergeReviewState,
  segIdx: number,
  explicitValue?: boolean
): MergeReviewState {
  if (segIdx < 0 || segIdx >= state.segments.length) return state;
  const cur = state.segments[segIdx];
  const nextVal = explicitValue !== undefined ? explicitValue : !cur.reviewed;
  if (cur.reviewed === nextVal) return state;
  const snapshot = captureSnapshot(state.segments, nextVal ? "Mark reviewed" : "Unmark reviewed");
  const nextSegments = state.segments.slice();
  nextSegments[segIdx] = { ...cur, reviewed: nextVal };
  return {
    ...state,
    segments: nextSegments,
    undoStack: pushUndo(state.undoStack, snapshot),
    redoStack: [],
  };
}

export function setSegmentNote(
  state: MergeReviewState,
  segIdx: number,
  note: string
): MergeReviewState {
  if (segIdx < 0 || segIdx >= state.segments.length) return state;
  const trimmed = note.trim();
  const cur = state.segments[segIdx];
  const nextNote = trimmed.length > 0 ? trimmed : undefined;
  if (cur.note === nextNote) return state;
  const nextSegments = state.segments.slice();
  nextSegments[segIdx] = { ...cur, note: nextNote };
  return {
    ...state,
    segments: nextSegments,
  };
}

/**
 * Plan a bulk resolution strictly over the current filter or explicit queue selection,
 * returning counts, custom-edit collision count, and up to 3 previews.
 */
export function planBulkResolution(
  result: MergeResult,
  state: MergeReviewState,
  scope: "filter" | "selected" | "filter-unresolved"
): BulkResolutionPlan {
  let candidates: SegmentReview[];
  if (scope === "selected") {
    const selectedSet = new Set(state.selectedIndices);
    candidates = state.segments.filter((s) => s.changeType !== "stable" && selectedSet.has(s.index));
  } else if (scope === "filter-unresolved") {
    candidates = filterQueueSegments(result, state).filter((s) => s.resolution.kind === "unresolved");
  } else {
    candidates = filterQueueSegments(result, state);
  }

  const targetIndices: number[] = [];
  const previews: BulkPlanPreview[] = [];
  let customEditCount = 0;

  for (let i = 0; i < candidates.length; i++) {
    const rev = candidates[i];
    const hasCustomEdit = rev.resolution.kind === "custom";
    if (hasCustomEdit) customEditCount++;
    targetIndices.push(rev.index);
    if (previews.length < 3) {
      const seg = result.segments[rev.index];
      previews.push({
        segIdx: rev.index,
        lineSummary: formatSegmentRangeSummary(rev.ranges),
        preview: seg ? getSegmentPreviewText(seg, 60) : "",
        hasCustomEdit,
      });
    }
  }

  return {
    targetIndices,
    totalCount: targetIndices.length,
    customEditCount,
    previews,
  };
}

/**
 * Apply one resolution choice to a batch of segments as a single undoable action.
 * Preserves current filter and cursor.
 */
export function applyBulkResolution(
  state: MergeReviewState,
  result: MergeResult,
  targetIndices: readonly number[],
  resolution: Resolution,
  label = "Bulk resolve"
): MergeReviewState {
  if (targetIndices.length === 0) return state;
  const snapshot = captureSnapshot(state.segments, label);
  const nextSegments = state.segments.slice();
  let modified = false;

  for (let i = 0; i < targetIndices.length; i++) {
    const idx = targetIndices[i];
    if (idx < 0 || idx >= nextSegments.length) continue;
    if (nextSegments[idx].changeType === "stable") continue;
    nextSegments[idx] = {
      ...nextSegments[idx],
      resolution,
      auto: false,
    };
    modified = true;
  }

  if (!modified) return state;
  return {
    ...state,
    segments: recomputeOutputRanges(result, nextSegments),
    undoStack: pushUndo(state.undoStack, snapshot),
    redoStack: [],
  };
}

/**
 * Mark a set of segments reviewed without changing any resolutions or output.
 */
export function applyBulkMarkReviewed(
  state: MergeReviewState,
  targetIndices: readonly number[],
  reviewed = true
): MergeReviewState {
  if (targetIndices.length === 0) return state;
  const snapshot = captureSnapshot(state.segments, reviewed ? "Mark all reviewed" : "Unmark all reviewed");
  const nextSegments = state.segments.slice();
  let modified = false;

  for (let i = 0; i < targetIndices.length; i++) {
    const idx = targetIndices[i];
    if (idx < 0 || idx >= nextSegments.length) continue;
    if (nextSegments[idx].changeType === "stable") continue;
    if (nextSegments[idx].reviewed !== reviewed) {
      nextSegments[idx] = { ...nextSegments[idx], reviewed };
      modified = true;
    }
  }

  if (!modified) return state;
  return {
    ...state,
    segments: nextSegments,
    undoStack: pushUndo(state.undoStack, snapshot),
    redoStack: [],
  };
}

/**
 * Reset all non-stable segments back to engine defaults as a single undoable action.
 */
export function applyResetAllResolutions(
  state: MergeReviewState,
  result: MergeResult
): MergeReviewState {
  const snapshot = captureSnapshot(state.segments, "Reset all resolutions");
  const nextSegments = new Array<SegmentReview>(state.segments.length);
  let modified = false;

  for (let i = 0; i < state.segments.length; i++) {
    const rev = state.segments[i];
    const seg = result.segments[i];
    if (!seg || rev.changeType === "stable") {
      nextSegments[i] = rev;
      continue;
    }
    const initial = initialResolutionForSegment(seg);
    if (
      rev.resolution.kind !== initial.resolution.kind ||
      rev.auto !== initial.auto ||
      rev.reviewed
    ) {
      modified = true;
    }
    nextSegments[i] = {
      ...rev,
      resolution: initial.resolution,
      auto: initial.auto,
      reviewed: false,
    };
  }

  if (!modified) return state;
  return {
    ...state,
    segments: recomputeOutputRanges(result, nextSegments),
    undoStack: pushUndo(state.undoStack, snapshot),
    redoStack: [],
  };
}

/**
 * Undo one review snapshot in O(N) without storing full output strings.
 */
export function undoReview(state: MergeReviewState, result: MergeResult): MergeReviewState {
  if (state.undoStack.length === 0) return state;
  const prevSnapshot = state.undoStack[state.undoStack.length - 1];
  const currentSnapshot = captureSnapshot(state.segments, prevSnapshot.label);
  const nextSegments = applySnapshot(state.segments, prevSnapshot, result);

  return {
    ...state,
    segments: nextSegments,
    undoStack: state.undoStack.slice(0, -1),
    redoStack: pushUndo(state.redoStack, currentSnapshot),
  };
}

/**
 * Redo one review snapshot.
 */
export function redoReview(state: MergeReviewState, result: MergeResult): MergeReviewState {
  if (state.redoStack.length === 0) return state;
  const nextSnapshot = state.redoStack[state.redoStack.length - 1];
  const currentSnapshot = captureSnapshot(state.segments, nextSnapshot.label);
  const nextSegments = applySnapshot(state.segments, nextSnapshot, result);

  return {
    ...state,
    segments: nextSegments,
    undoStack: pushUndo(state.undoStack, currentSnapshot),
    redoStack: state.redoStack.slice(0, -1),
  };
}

/**
 * Navigate deterministically to the next or previous matching segment index with wrap-around.
 */
export function navigateSegments(
  result: MergeResult,
  state: MergeReviewState,
  dir: "next" | "prev",
  mode: "unresolved" | "filtered" | "auto"
): number {
  let indices: number[];
  if (mode === "unresolved") {
    indices = [];
    for (let i = 0; i < state.segments.length; i++) {
      if (state.segments[i].resolution.kind === "unresolved") indices.push(i);
    }
  } else if (mode === "auto") {
    indices = [];
    for (let i = 0; i < state.segments.length; i++) {
      const s = state.segments[i];
      if (s.changeType !== "stable" && s.auto && s.resolution.kind !== "unresolved") {
        indices.push(i);
      }
    }
  } else {
    indices = filterQueueSegments(result, state).map((s) => s.index);
  }

  if (indices.length === 0) return -1;
  const cur = state.cursor;
  if (dir === "next") {
    for (let i = 0; i < indices.length; i++) {
      if (indices[i] > cur) return indices[i];
    }
    return indices[0];
  } else {
    for (let i = indices.length - 1; i >= 0; i--) {
      if (indices[i] < cur) return indices[i];
    }
    return indices[indices.length - 1];
  }
}

export function setLayoutPreset(
  state: MergeReviewState,
  preset: MergeLayoutPreset
): MergeReviewState {
  let cursor = state.cursor;
  if (preset === "review") {
    const cur = cursor >= 0 ? state.segments[cursor] : undefined;
    if (!cur || cur.changeType === "stable") {
      const firstUnresolved = state.segments.findIndex((s) => s.resolution.kind === "unresolved");
      const firstNonStable = state.segments.findIndex((s) => s.changeType !== "stable");
      if (firstUnresolved >= 0) cursor = firstUnresolved;
      else if (firstNonStable >= 0) cursor = firstNonStable;
    }
  }
  return {
    ...state,
    cursor,
    layoutPreset: preset,
    showBase: preset === "four-pane" || preset === "review",
    showOutput: true,
  };
}

export function countManualResolutions(state: Pick<MergeReviewState, "segments">): {
  manualCount: number;
  customCount: number;
} {
  let manualCount = 0;
  let customCount = 0;
  for (let i = 0; i < state.segments.length; i++) {
    const s = state.segments[i];
    if (s.changeType === "stable") continue;
    if (!s.auto && s.resolution.kind !== "unresolved") {
      manualCount++;
      if (s.resolution.kind === "custom") customCount++;
    }
  }
  return { manualCount, customCount };
}
