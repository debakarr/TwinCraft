import { describe, expect, it } from "vitest";
import { mergeThreeWay } from "@/lib/merge3";
import {
  applyBulkMarkReviewed,
  applyBulkResolution,
  applyResetAllResolutions,
  applySingleResolution,
  computeCounters,
  countManualResolutions,
  createMergeReviewState,
  deriveOutputText,
  deriveResolvedSegments,
  filterQueueSegments,
  getSegmentStatusLabel,
  isResolutionDisabled,
  MAX_REVIEW_UNDO,
  navigateSegments,
  planBulkResolution,
  redoReview,
  resetSegmentResolution,
  setLayoutPreset,
  setSegmentNote,
  toggleManualResolved,
  toggleSegmentReviewed,
  undoReview,
} from "@/lib/merge/review";
import { projectMergeRows } from "@/components/virtual/textRows";
import type { MergeResult, MergeSegment } from "@/types";
import { perfBudget } from "@/test/perfBudget";

function makeSampleMerge(): MergeResult {
  const base = [
    "line 1",
    "line 2",
    "line 3",
    "auto left base",
    "line 5",
    "conflict 1 base",
    "line 7",
    "auto right base",
    "line 9",
    "conflict 2 base",
    "line 11",
  ].join("\n") + "\n";

  const left = [
    "line 1",
    "line 2",
    "line 3",
    "auto left edited",
    "line 5",
    "conflict 1 left",
    "line 7",
    "auto right base",
    "line 9",
    "conflict 2 left",
    "line 11",
  ].join("\n") + "\n";

  const right = [
    "line 1",
    "line 2",
    "line 3",
    "auto left base",
    "line 5",
    "conflict 1 right",
    "line 7",
    "auto right edited",
    "line 9",
    "conflict 2 right",
    "line 11",
  ].join("\n") + "\n";

  return mergeThreeWay(base, left, right);
}

describe("merge review model (src/lib/merge/review.ts)", () => {
  it("initializes review state without mutating MergeResult and computes exact non-placeholder counters", () => {
    const result = makeSampleMerge();
    const frozenSnapshot = JSON.stringify(result);
    const state = createMergeReviewState(result);

    const counters = computeCounters(state);
    expect(counters.totalConflicts).toBe(2);
    expect(counters.unresolvedCount).toBe(2);
    expect(counters.autoResolvedCount).toBe(2);
    expect(counters.userResolvedCount).toBe(0);
    expect(counters.currentConflictNumber).toBe(1);
    expect(counters.currentSegmentNumber).toBeGreaterThanOrEqual(1);
    expect(counters.currentSegmentNumber).toBeLessThanOrEqual(counters.totalSegments);

    // Move cursor to segment 0 (stable): counter must NEVER return 0 or placeholder while conflicts exist.
    const movedCounters = computeCounters({ ...state, cursor: 0 });
    expect(movedCounters.currentSegmentNumber).toBe(1);
    expect(movedCounters.currentConflictNumber).toBe(1);

    // Move cursor past all conflicts (last stable segment): still resolves to a valid 1-based conflict number.
    const endCounters = computeCounters({ ...state, cursor: state.segments.length - 1 });
    expect(endCounters.currentSegmentNumber).toBe(state.segments.length);
    expect(endCounters.currentConflictNumber).toBe(1);

    // Engine result must remain strictly immutable.
    expect(JSON.stringify(result)).toBe(frozenSnapshot);
  });

  it("supports Take Left, Right, Base, Both (L+R and R+L), Custom, Reset, and undo/redo", () => {
    const result = makeSampleMerge();
    let state = createMergeReviewState(result);
    const conflictIdxs = state.segments
      .filter((s) => s.changeType === "conflict")
      .map((s) => s.index);
    expect(conflictIdxs.length).toBe(2);
    const [c1, c2] = conflictIdxs;

    // Take Left on c1
    state = applySingleResolution(state, result, c1, { kind: "left" });
    expect(getSegmentStatusLabel(state.segments[c1])).toBe("Taken left");
    expect(deriveOutputText(result, state.segments)).toContain("conflict 1 left");
    expect(computeCounters(state).unresolvedCount).toBe(1);

    // Take Both (right-left) on c2
    state = applySingleResolution(state, result, c2, { kind: "both", order: "right-left" });
    expect(getSegmentStatusLabel(state.segments[c2])).toBe("Taken both (R+L)");
    expect(deriveOutputText(result, state.segments)).toContain("conflict 2 right\nconflict 2 left");
    expect(computeCounters(state).unresolvedCount).toBe(0);

    // Take Both (left-right) on c2
    state = applySingleResolution(state, result, c2, { kind: "both", order: "left-right" });
    expect(deriveOutputText(result, state.segments)).toContain("conflict 2 left\nconflict 2 right");

    // Take Base on c1
    state = applySingleResolution(state, result, c1, { kind: "base" });
    expect(deriveOutputText(result, state.segments)).toContain("conflict 1 base");

    // Custom edit on c1
    state = applySingleResolution(state, result, c1, { kind: "custom", lines: ["manual line"] });
    expect(getSegmentStatusLabel(state.segments[c1])).toBe("Edited");
    expect(deriveOutputText(result, state.segments)).toContain("manual line");

    // Reset conflict returns to unresolved
    state = resetSegmentResolution(state, result, c1);
    expect(state.segments[c1].resolution.kind).toBe("unresolved");
    expect(computeCounters(state).unresolvedCount).toBe(1);

    // Undo restores custom edit; redo re-applies reset
    state = undoReview(state, result);
    expect(state.segments[c1].resolution).toEqual({ kind: "custom", lines: ["manual line"] });
    state = redoReview(state, result);
    expect(state.segments[c1].resolution.kind).toBe("unresolved");

    // Auto-resolved segment override -> Edited / Taken right, then Reset restores Auto
    const autoIdx = state.segments.find((s) => s.auto)!.index;
    state = applySingleResolution(state, result, autoIdx, { kind: "base" });
    expect(state.segments[autoIdx].auto).toBe(false);
    state = resetSegmentResolution(state, result, autoIdx);
    expect(state.segments[autoIdx].auto).toBe(true);
    expect(state.segments[autoIdx].resolution.kind).toBe("left");
  });

  it("keeps reviewed marker independent of resolved and does not alter output", () => {
    const result = makeSampleMerge();
    let state = createMergeReviewState(result);
    const conflictIdx = state.segments.find((s) => s.changeType === "conflict")!.index;
    const outputBefore = deriveOutputText(result, state.segments);

    state = toggleSegmentReviewed(state, conflictIdx);
    expect(state.segments[conflictIdx].reviewed).toBe(true);
    expect(state.segments[conflictIdx].resolution.kind).toBe("unresolved");
    expect(deriveOutputText(result, state.segments)).toBe(outputBefore);

    // Manual resolved override toggles unresolved -> custom([]) and back
    state = toggleManualResolved(state, result, conflictIdx);
    expect(state.segments[conflictIdx].resolution.kind).toBe("custom");
    state = toggleManualResolved(state, result, conflictIdx);
    expect(state.segments[conflictIdx].resolution.kind).toBe("unresolved");
  });

  it("disables impossible choices on pure insertions with explicit reasons while allowing modify-vs-delete", () => {
    const pureRightInsert: MergeSegment = {
      change_type: "right_changed",
      base_start: 0,
      base_end: 0,
      left_start: 0,
      left_end: 0,
      right_start: 0,
      right_end: 1,
      base_lines: [],
      left_lines: [],
      right_lines: ["added on right"],
      resolved: true,
      output: ["added on right"],
    };
    expect(isResolutionDisabled(pureRightInsert, "both").disabled).toBe(true);
    expect(isResolutionDisabled(pureRightInsert, "both").reason).toMatch(/empty/i);
    expect(isResolutionDisabled(pureRightInsert, "left").disabled).toBe(true);
    expect(isResolutionDisabled(pureRightInsert, "right").disabled).toBe(false);
    expect(isResolutionDisabled(pureRightInsert, "base").disabled).toBe(false);

    // Modify vs Delete conflict: left deleted base, right modified base -> Take Left MUST be allowed!
    const modifyVsDelete: MergeSegment = {
      change_type: "conflict",
      base_start: 0,
      base_end: 1,
      left_start: 0,
      left_end: 0,
      right_start: 0,
      right_end: 1,
      base_lines: ["old"],
      left_lines: [],
      right_lines: ["new"],
      resolved: false,
      output: [],
    };
    expect(isResolutionDisabled(modifyVsDelete, "left").disabled).toBe(false);
    expect(isResolutionDisabled(modifyVsDelete, "right").disabled).toBe(false);
    expect(isResolutionDisabled(modifyVsDelete, "base").disabled).toBe(false);
    expect(isResolutionDisabled(modifyVsDelete, "both").disabled).toBe(true);
  });

  it("filters queue segments, searches text/notes, and scopes bulk actions strictly to active filter or selection", () => {
    const result = makeSampleMerge();
    let state = createMergeReviewState(result);

    expect(filterQueueSegments(result, { ...state, filter: "all" }).length).toBe(4);
    expect(filterQueueSegments(result, { ...state, filter: "unresolved" }).length).toBe(2);
    expect(filterQueueSegments(result, { ...state, filter: "conflicts" }).length).toBe(2);
    expect(filterQueueSegments(result, { ...state, filter: "resolved" }).length).toBe(2);
    expect(filterQueueSegments(result, { ...state, filter: "auto" }).length).toBe(2);

    // Search by text inside a segment
    expect(filterQueueSegments(result, { ...state, searchQuery: "conflict 2" }).length).toBe(1);

    // Search by note
    const firstConflict = state.segments.find((s) => s.changeType === "conflict")!.index;
    state = setSegmentNote(state, firstConflict, "approved by security");
    expect(filterQueueSegments(result, { ...state, searchQuery: "security" }).length).toBe(1);

    // Custom edit detection in bulk plan
    state = applySingleResolution(state, result, firstConflict, {
      kind: "custom",
      lines: ["custom value"],
    });
    const planAll = planBulkResolution(result, { ...state, filter: "conflicts" }, "filter");
    expect(planAll.totalCount).toBe(2);
    expect(planAll.customEditCount).toBe(1);
    expect(planAll.previews.length).toBe(2);

    // Bulk resolve strictly on selectedIndices
    const selectedState = { ...state, selectedIndices: [firstConflict], filter: "all" as const };
    const selectedPlan = planBulkResolution(result, selectedState, "selected");
    expect(selectedPlan.targetIndices).toEqual([firstConflict]);
    expect(selectedPlan.customEditCount).toBe(1);

    // Apply bulk resolution -> 1 undo step, filter and cursor preserved
    const cursorBefore = selectedState.cursor;
    const afterBulk = applyBulkResolution(
      selectedState,
      result,
      selectedPlan.targetIndices,
      { kind: "right" }
    );
    expect(afterBulk.filter).toBe("all");
    expect(afterBulk.cursor).toBe(cursorBefore);
    expect(afterBulk.segments[firstConflict].resolution).toEqual({ kind: "right" });

    // Undo restores custom edit in one step
    const undone = undoReview(afterBulk, result);
    expect(undone.segments[firstConflict].resolution).toEqual({
      kind: "custom",
      lines: ["custom value"],
    });

    // Bulk mark reviewed + Reset all
    const reviewed = applyBulkMarkReviewed(afterBulk, [firstConflict], true);
    expect(reviewed.segments[firstConflict].reviewed).toBe(true);
    expect(countManualResolutions(reviewed).manualCount).toBe(1);

    const resetAll = applyResetAllResolutions(reviewed, result);
    expect(computeCounters(resetAll).unresolvedCount).toBe(2);
    expect(resetAll.segments[firstConflict].reviewed).toBe(false);
    // One undo restores pre-reset state
    expect(undoReview(resetAll, result).segments[firstConflict].reviewed).toBe(true);
  });

  it("caps undo stack at MAX_REVIEW_UNDO and navigates deterministically with wrap-around", () => {
    const result = makeSampleMerge();
    let state = createMergeReviewState(result);
    const c1 = state.segments.find((s) => s.changeType === "conflict")!.index;

    for (let i = 0; i < MAX_REVIEW_UNDO + 25; i++) {
      state = applySingleResolution(
        state,
        result,
        c1,
        i % 2 === 0 ? { kind: "left" } : { kind: "right" }
      );
    }
    expect(state.undoStack.length).toBe(MAX_REVIEW_UNDO);

    // Navigation wrap-around across auto-resolved segments
    const fresh = createMergeReviewState(result);
    const firstAuto = navigateSegments(result, { ...fresh, cursor: -1 }, "next", "auto");
    const secondAuto = navigateSegments(result, { ...fresh, cursor: firstAuto }, "next", "auto");
    const wrapAuto = navigateSegments(result, { ...fresh, cursor: secondAuto }, "next", "auto");
    expect(firstAuto).toBeGreaterThanOrEqual(0);
    expect(secondAuto).toBeGreaterThan(firstAuto);
    expect(wrapAuto).toBe(firstAuto);

    // Layout presets
    const threePane = setLayoutPreset(fresh, "three-pane");
    expect(threePane.showBase).toBe(false);
    expect(threePane.layoutPreset).toBe("three-pane");
    const reviewMode = setLayoutPreset(threePane, "review");
    expect(reviewMode.showBase).toBe(true);
    expect(reviewMode.layoutPreset).toBe("review");
  });

  it("never emits conflict markers in derived output unless explicitly requested", () => {
    const result = makeSampleMerge();
    const state = createMergeReviewState(result);
    const clean = deriveOutputText(result, state.segments);
    expect(clean).not.toContain("<<<<<<<");
    expect(clean).not.toContain(">>>>>>>");

    const withMarkers = deriveOutputText(result, state.segments, { includeConflictMarkers: true });
    expect(withMarkers).toContain("<<<<<<< LEFT");
    expect(withMarkers).toContain(">>>>>>> RIGHT");
  });

  it("handles 10,000 segments with collapsed stable projection and undo under 16 ms", () => {
    const segments: MergeSegment[] = [];
    let line = 0;
    for (let i = 0; i < 5_000; i++) {
      segments.push({
        change_type: "stable",
        base_start: line,
        base_end: line + 10,
        left_start: line,
        left_end: line + 10,
        right_start: line,
        right_end: line + 10,
        base_lines: Array.from({ length: 10 }, (_, k) => `stable ${i}_${k}`),
        left_lines: Array.from({ length: 10 }, (_, k) => `stable ${i}_${k}`),
        right_lines: Array.from({ length: 10 }, (_, k) => `stable ${i}_${k}`),
        resolved: true,
        output: Array.from({ length: 10 }, (_, k) => `stable ${i}_${k}`),
      });
      line += 10;
      segments.push({
        change_type: i % 2 === 0 ? "conflict" : "left_changed",
        base_start: line,
        base_end: line + 1,
        left_start: line,
        left_end: line + 1,
        right_start: line,
        right_end: line + 1,
        base_lines: [`base ${i}`],
        left_lines: [`left ${i}`],
        right_lines: i % 2 === 0 ? [`right ${i}`] : [`base ${i}`],
        resolved: i % 2 !== 0,
        output: i % 2 === 0 ? [] : [`left ${i}`],
      });
      line += 1;
    }

    const result: MergeResult = {
      segments,
      conflict_count: 2500,
      total_output_lines: 52_500,
      trailing_newline: true,
    };

    const tInit = performance.now();
    const state0 = createMergeReviewState(result);
    const initMs = performance.now() - tInit;

    const tResolve = performance.now();
    const state1 = applySingleResolution(state0, result, 1, { kind: "left" });
    const resolveMs = performance.now() - tResolve;

    // Warm up JIT once, then measure undo time on 10,000 segments.
    undoReview(state1, result);
    const t0 = performance.now();
    const undone = undoReview(state1, result);
    const undoMs = performance.now() - t0;

    expect(undone.segments[1].resolution.kind).toBe("unresolved");
    expect(undoMs).toBeLessThan(perfBudget(16));

    // Collapsed stable projection collapses 10-line stable segments with contextLines=2.
    const tProj = performance.now();
    const derived = deriveResolvedSegments(result, state0.segments);
    const collapsed = projectMergeRows(derived, "all", 21, 36, {
      collapseStable: true,
      contextLines: 2,
      reviews: state0.segments,
    });
    const projMs = performance.now() - tProj;
    console.log(
      `[bench] 10k merge segments: init=${initMs.toFixed(2)}ms resolve=${resolveMs.toFixed(2)}ms undo=${undoMs.toFixed(2)}ms projectCollapsed=${projMs.toFixed(2)}ms (${collapsed.rows.length} rows)`
    );
    expect(collapsed.rows.some((r) => r.kind === "collapsed-stable")).toBe(true);
    expect(collapsed.rows.length).toBeLessThan(65_000);
  });
});
