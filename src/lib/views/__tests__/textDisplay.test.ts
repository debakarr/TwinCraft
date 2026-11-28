import { describe, it, expect } from "vitest";
import {
  DEFAULT_TEXT_DISPLAY_SETTINGS,
  collapsedKey,
  effectiveFontSize,
  effectiveLineHeight,
  expandCollapsedRange,
  filterMergeSegments,
  findProjectedIndexForOriginalLine,
  projectRows,
  readPersistedDisplaySettings,
  readPersistedMergeVisibility,
  serializeDisplaySettings,
  type TextDisplaySettings,
} from "../textDisplay";
import type { DiffLine, MergeSegment } from "@/types";
import { perfBudget } from "@/test/perfBudget";

function makeLine(
  idx: number,
  changeType: DiffLine["change_type"] = "equal",
  extra?: Partial<DiffLine>
): DiffLine {
  return {
    line_number_left: changeType === "inserted" ? null : idx + 1,
    line_number_right: changeType === "deleted" ? null : idx + 1,
    left_content: changeType === "inserted" ? null : `left ${idx + 1}`,
    right_content: changeType === "deleted" ? null : `right ${idx + 1}`,
    content: `line ${idx + 1}`,
    change_type: changeType,
    inline_diffs: [],
    ...extra,
  };
}

function withSettings(patch: Partial<TextDisplaySettings>): TextDisplaySettings {
  return { ...DEFAULT_TEXT_DISPLAY_SETTINGS, ...patch };
}

describe("projectRows", () => {
  it("handles empty file", () => {
    for (const visibility of ["all", "differences", "context", "same", "none"] as const) {
      expect(projectRows([], withSettings({ visibility }), new Set())).toEqual([]);
    }
  });

  it("handles single-line equal and changed files", () => {
    const eq = [makeLine(0, "equal")];
    expect(projectRows(eq, withSettings({ visibility: "all" }), new Set())).toHaveLength(1);
    expect(projectRows(eq, withSettings({ visibility: "same" }), new Set())).toHaveLength(1);
    expect(projectRows(eq, withSettings({ visibility: "differences" }), new Set())).toEqual([
      { kind: "collapsed", count: 1, from: 0, to: 0, direction: "between" },
    ]);
    expect(projectRows(eq, withSettings({ visibility: "none" }), new Set())).toEqual([
      { kind: "collapsed", count: 1, from: 0, to: 0, direction: "between" },
    ]);

    const ch = [makeLine(0, "modified")];
    expect(projectRows(ch, withSettings({ visibility: "differences" }), new Set())).toMatchObject([
      { kind: "line", index: 0 },
    ]);
    expect(projectRows(ch, withSettings({ visibility: "same" }), new Set())).toEqual([
      { kind: "collapsed", count: 1, from: 0, to: 0, direction: "between" },
    ]);
  });

  it("handles all-equal and all-different files", () => {
    const allEqual = Array.from({ length: 10 }, (_, i) => makeLine(i, "equal"));
    expect(projectRows(allEqual, withSettings({ visibility: "differences" }), new Set())).toEqual([
      { kind: "collapsed", count: 10, from: 0, to: 9, direction: "between" },
    ]);
    expect(projectRows(allEqual, withSettings({ visibility: "same" }), new Set())).toHaveLength(10);
    expect(projectRows(allEqual, withSettings({ visibility: "context" }), new Set())).toEqual([
      { kind: "collapsed", count: 10, from: 0, to: 9, direction: "between" },
    ]);

    const allDiff = Array.from({ length: 10 }, (_, i) => makeLine(i, "modified"));
    expect(projectRows(allDiff, withSettings({ visibility: "differences" }), new Set())).toHaveLength(10);
    expect(projectRows(allDiff, withSettings({ visibility: "same" }), new Set())).toEqual([
      { kind: "collapsed", count: 10, from: 0, to: 9, direction: "between" },
    ]);
  });

  it("projects differences mode with contextLines and boundary directions", () => {
    // 20 lines, diffs at index 0 (start), 10 (middle), 19 (end)
    const lines = Array.from({ length: 20 }, (_, i) =>
      makeLine(i, i === 0 || i === 10 || i === 19 ? "modified" : "equal")
    );
    const rows = projectRows(
      lines,
      withSettings({ visibility: "differences", contextLines: 2 }),
      new Set()
    );
    // Visible: 0,1,2 | collapsed 3..7 | 8,9,10,11,12 | collapsed 13..16 | 17,18,19
    expect(rows.filter((r) => r.kind === "collapsed")).toEqual([
      { kind: "collapsed", count: 5, from: 3, to: 7, direction: "between" },
      { kind: "collapsed", count: 4, from: 13, to: 16, direction: "between" },
    ]);
    const visibleIndices = rows.filter((r) => r.kind === "line").map((r) => r.index);
    expect(visibleIndices).toEqual([0, 1, 2, 8, 9, 10, 11, 12, 17, 18, 19]);
  });

  it("sets before and after directions when diffs are not at file boundaries", () => {
    const lines = Array.from({ length: 15 }, (_, i) =>
      makeLine(i, i === 7 ? "modified" : "equal")
    );
    const rows = projectRows(
      lines,
      withSettings({ visibility: "differences", contextLines: 1 }),
      new Set()
    );
    expect(rows[0]).toEqual({ kind: "collapsed", count: 6, from: 0, to: 5, direction: "before" });
    expect(rows[rows.length - 1]).toEqual({
      kind: "collapsed",
      count: 6,
      from: 9,
      to: 14,
      direction: "after",
    });
  });

  it("context mode shows only contextLines around active diff and updates on navigation", () => {
    const lines = Array.from({ length: 30 }, (_, i) =>
      makeLine(i, i === 5 || i === 22 ? "modified" : "equal")
    );
    const first = projectRows(
      lines,
      withSettings({ visibility: "context", contextLines: 2 }),
      new Set(),
      5
    );
    expect(first.filter((r) => r.kind === "line").map((r) => r.index)).toEqual([3, 4, 5, 6, 7]);

    const second = projectRows(
      lines,
      withSettings({ visibility: "context", contextLines: 2 }),
      new Set(),
      22
    );
    expect(second.filter((r) => r.kind === "line").map((r) => r.index)).toEqual([
      20, 21, 22, 23, 24,
    ]);
  });

  it("same mode keeps equal lines and collapses changed runs", () => {
    const lines = [
      makeLine(0, "equal"),
      makeLine(1, "modified"),
      makeLine(2, "deleted"),
      makeLine(3, "equal"),
    ];
    const rows = projectRows(lines, withSettings({ visibility: "same" }), new Set());
    expect(rows).toMatchObject([
      { kind: "line", index: 0 },
      { kind: "collapsed", count: 2, from: 1, to: 2, direction: "between" },
      { kind: "line", index: 3 },
    ]);
  });

  it("respects showUnimportant=false when classifying diffs", () => {
    const lines = [
      makeLine(0, "equal"),
      makeLine(1, "modified", { unimportant: true }),
      makeLine(2, "equal"),
    ];
    const rows = projectRows(
      lines,
      withSettings({ visibility: "differences", showUnimportant: false, contextLines: 0 }),
      new Set()
    );
    expect(rows).toEqual([{ kind: "collapsed", count: 3, from: 0, to: 2, direction: "between" }]);
  });

  it("supports expand-up, expand-down, and expand-all on collapsed markers", () => {
    const lines = Array.from({ length: 30 }, (_, i) => makeLine(i, "equal"));
    let expanded = new Set<string>();
    const initial = projectRows(lines, withSettings({ visibility: "none" }), expanded);
    expect(initial).toEqual([{ kind: "collapsed", count: 30, from: 0, to: 29, direction: "between" }]);

    // Expand down 5 lines from top (0..4)
    expanded = expandCollapsedRange(expanded, 0, 29, "down", 5);
    const afterDown = projectRows(lines, withSettings({ visibility: "none" }), expanded);
    expect(afterDown.slice(0, 5).map((r) => (r.kind === "line" ? r.index : -1))).toEqual([
      0, 1, 2, 3, 4,
    ]);
    expect(afterDown[5]).toEqual({ kind: "collapsed", count: 25, from: 5, to: 29, direction: "after" });

    // Expand up 5 lines from bottom (25..29)
    expanded = expandCollapsedRange(expanded, 5, 29, "up", 5);
    const afterUp = projectRows(lines, withSettings({ visibility: "none" }), expanded);
    expect(afterUp[5]).toEqual({ kind: "collapsed", count: 20, from: 5, to: 24, direction: "between" });
    expect(afterUp.slice(6).map((r) => (r.kind === "line" ? r.index : -1))).toEqual([
      25, 26, 27, 28, 29,
    ]);

    // Expand all remaining (5..24) using collapsedKey
    expanded = expandCollapsedRange(expanded, 5, 24, "all");
    expect(expanded.has(collapsedKey(5, 24))).toBe(true);
    const afterAll = projectRows(lines, withSettings({ visibility: "none" }), expanded);
    expect(afterAll).toHaveLength(30);
    expect(afterAll.every((r) => r.kind === "line")).toBe(true);
  });

  it("maps original lines to projected indices in O(log N)", () => {
    const lines = Array.from({ length: 20 }, (_, i) =>
      makeLine(i, i === 10 ? "modified" : "equal")
    );
    const rows = projectRows(
      lines,
      withSettings({ visibility: "differences", contextLines: 1 }),
      new Set()
    );
    // rows: [collapsed 0..8, line 9, line 10, line 11, collapsed 12..19]
    expect(findProjectedIndexForOriginalLine(rows, 0)).toBe(0);
    expect(findProjectedIndexForOriginalLine(rows, 5)).toBe(0);
    expect(findProjectedIndexForOriginalLine(rows, 9)).toBe(1);
    expect(findProjectedIndexForOriginalLine(rows, 10)).toBe(2);
    expect(findProjectedIndexForOriginalLine(rows, 15)).toBe(4);
  });

  it("projects 100,000 rows under the 16 ms frame budget", () => {
    const n = 100_000;
    const lines = new Array<DiffLine>(n);
    for (let i = 0; i < n; i++) {
      lines[i] = makeLine(i, i % 500 === 0 ? "modified" : "equal");
    }
    const settings = withSettings({ visibility: "differences", contextLines: 3 });
    const expanded = new Set<string>();
    // Warm up JIT once
    projectRows(lines, settings, expanded);

    const start = performance.now();
    const projected = projectRows(lines, settings, expanded);
    const elapsed = performance.now() - start;

    expect(projected.length).toBeGreaterThan(200);
    expect(projected.length).toBeLessThan(2000);
    expect(elapsed).toBeLessThan(perfBudget(16));
  });
});

describe("display settings persistence", () => {
  it("round-trips display settings and falls back to legacy top-level flags", () => {
    const legacy = readPersistedDisplaySettings({
      wordWrap: true,
      syntaxHighlighting: false,
      highlightChangedLines: false,
      ignoreUnimportant: true,
    });
    expect(legacy.wordWrap).toBe(true);
    expect(legacy.syntaxHighlighting).toBe(false);
    expect(legacy.highlightTokensOnChanges).toBe(false);
    expect(legacy.showUnimportant).toBe(false);

    const custom = withSettings({
      layout: "over-under",
      visibility: "differences",
      contextLines: 5,
      showWhitespace: true,
      columnLine: 100,
      extraLineSpacing: 4,
      dimInactivePane: true,
      crosshatchBeyondEof: false,
      fontSize: 16,
      zoom: 125,
    });
    const serialized = serializeDisplaySettings(custom);
    const restored = readPersistedDisplaySettings(serialized);
    expect(restored).toEqual(custom);
    expect(effectiveFontSize(restored)).toBe(20);
    expect(effectiveLineHeight(restored)).toBe(34);
  });
});

describe("merge display filters", () => {
  const seg = (
    change_type: MergeSegment["change_type"],
    resolved: boolean
  ): MergeSegment => ({
    change_type,
    base_start: 0,
    base_end: 1,
    left_start: 0,
    left_end: 1,
    right_start: 0,
    right_end: 1,
    base_lines: ["a"],
    left_lines: ["a"],
    right_lines: ["a"],
    resolved,
    output: ["a"],
  });

  const segments: MergeSegment[] = [
    seg("stable", true),
    seg("left_changed", true),
    seg("right_changed", true),
    seg("both_same", true),
    seg("conflict", false),
    seg("conflict", true),
  ];

  it("filters every MergeVisibility mode accurately and counts hidden unresolved conflicts", () => {
    expect(filterMergeSegments(segments, "all")).toEqual({
      visibleIndices: [0, 1, 2, 3, 4, 5],
      hiddenSegmentCount: 0,
      hiddenUnresolvedConflicts: 0,
    });
    expect(filterMergeSegments(segments, "changes")).toEqual({
      visibleIndices: [1, 2, 3, 4, 5],
      hiddenSegmentCount: 1,
      hiddenUnresolvedConflicts: 0,
    });
    expect(filterMergeSegments(segments, "conflicts")).toEqual({
      visibleIndices: [4, 5],
      hiddenSegmentCount: 4,
      hiddenUnresolvedConflicts: 0,
    });
    expect(filterMergeSegments(segments, "left")).toEqual({
      visibleIndices: [1, 3, 4, 5],
      hiddenSegmentCount: 2,
      hiddenUnresolvedConflicts: 0,
    });
    expect(filterMergeSegments(segments, "right")).toEqual({
      visibleIndices: [2, 3, 4, 5],
      hiddenSegmentCount: 2,
      hiddenUnresolvedConflicts: 0,
    });
    expect(filterMergeSegments(segments, "mergeable")).toEqual({
      visibleIndices: [1, 2, 3, 5],
      hiddenSegmentCount: 2,
      hiddenUnresolvedConflicts: 1,
    });
    expect(filterMergeSegments(segments, "unchanged")).toEqual({
      visibleIndices: [0],
      hiddenSegmentCount: 5,
      hiddenUnresolvedConflicts: 1,
    });
  });

  it("reads persisted mergeVisibility safely", () => {
    expect(readPersistedMergeVisibility(undefined)).toBe("all");
    expect(readPersistedMergeVisibility({ mergeVisibility: "conflicts" })).toBe("conflicts");
    expect(readPersistedMergeVisibility({ mergeVisibility: "bogus" })).toBe("all");
  });
});
