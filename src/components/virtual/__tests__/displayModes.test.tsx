import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DiffRow } from "../DiffRow";
import { CollapsedRow } from "../CollapsedRow";
import { buildProjectedRowsWithMetrics, projectMergeRows, type TextRow } from "../textRows";
import { buildOverviewBuckets } from "@/components/OverviewMap";
import { DEFAULT_TEXT_DISPLAY_SETTINGS, projectRows } from "@/lib/views/textDisplay";
import type { DiffLine, MergeSegment } from "@/types";
import { perfBudget } from "@/test/perfBudget";

const noop = () => {};

function sampleRow(overrides?: Partial<TextRow>): TextRow {
  return {
    key: "modified:1:1",
    kind: "modified",
    leftLineNo: 1,
    rightLineNo: 1,
    left: "const a\t=\u00a01; // left",
    right: "const a\t=\u00a02; // right",
    inlineDiffs: [],
    height: 21,
    ...overrides,
  };
}

describe("DiffRow display modes & whitespace rendering", () => {
  it("renders over-under layout with both left and right halves aligned", () => {
    const html = renderToStaticMarkup(
      <DiffRow
        row={sampleRow()}
        index={0}
        fontSize={14}
        lineHeight={21}
        wordWrap={false}
        layout="over-under"
        inCurrentGroup={true}
        isActive={true}
        onCopyRow={noop}
        onSelectRow={noop}
      />
    );
    expect(html).toContain('data-layout="over-under"');
    expect(html).toContain('data-pane="left"');
    expect(html).toContain('data-pane="right"');
    expect(html).toContain("ring-dv-blue/50");
  });

  it("renders visible whitespace spans keeping authentic whitespace chars inside DOM text", () => {
    const html = renderToStaticMarkup(
      <DiffRow
        row={sampleRow()}
        index={0}
        fontSize={14}
        lineHeight={21}
        wordWrap={false}
        showWhitespace={true}
        leftEol="crlf"
        rightEol="lf"
        inCurrentGroup={false}
        isActive={false}
        onCopyRow={noop}
        onSelectRow={noop}
      />
    );
    expect(html).toContain('data-ws="space"');
    expect(html).toContain('data-ws="tab"');
    expect(html).toContain('data-ws="nbsp"');
    expect(html).toContain('data-ws-eol="crlf"');
    expect(html).toContain('data-ws-eol="lf"');
    // Authentic space & tab live inside the span (pseudo-elements supply the glyph so copy is clean)
    expect(html).toContain('<span class="ws-space" data-ws="space"> </span>');
    expect(html).toContain('<span class="ws-tab" data-ws="tab">\t</span>');
  });

  it("renders column guide, dimmed inactive pane, and crosshatch beyond EOF", () => {
    const html = renderToStaticMarkup(
      <DiffRow
        row={sampleRow({ kind: "deleted", right: null, rightLineNo: null })}
        index={5}
        fontSize={14}
        lineHeight={21}
        wordWrap={false}
        columnLine={100}
        dimInactivePane={true}
        activeSide="left"
        crosshatchBeyondEof={true}
        isRightBeyondEof={true}
        inCurrentGroup={false}
        isActive={false}
        onCopyRow={noop}
        onSelectRow={noop}
      />
    );
    expect(html).toContain('data-column-guide="100"');
    expect(html).toContain('data-dimmed="true"');
    expect(html).toContain('data-eof-hatch="true"');
  });

  it("renders CollapsedRow with directional and expand-all actions", () => {
    const html = renderToStaticMarkup(
      <CollapsedRow
        from={10}
        to={59}
        count={50}
        direction="between"
        height={28}
        isActive={false}
        index={1}
        onExpand={noop}
        onSelectRow={noop}
      />
    );
    expect(html).toContain("50 hidden lines (rows 11–60)");
    expect(html).toContain('data-testid="expand-down-10-59"');
    expect(html).toContain('data-testid="expand-up-10-59"');
    expect(html).toContain('data-testid="expand-all-10-59"');
  });
});

describe("buildProjectedRowsWithMetrics & projectMergeRows & OverviewMap performance", () => {
  it("builds 100k overview buckets well under 16 ms", () => {
    const n = 100_000;
    const lines = new Array<DiffLine>(n);
    for (let i = 0; i < n; i++) {
      lines[i] = {
        line_number_left: i + 1,
        line_number_right: i + 1,
        left_content: `line ${i}`,
        right_content: i % 1000 === 0 ? `changed ${i}` : `line ${i}`,
        content: `line ${i}`,
        change_type: i % 1000 === 0 ? "modified" : "equal",
        inline_diffs: [],
      };
    }

    // Warm up JIT
    buildOverviewBuckets(lines, 600, true, true);
    const t0 = performance.now();
    const buckets = buildOverviewBuckets(lines, 600, true, true);
    const elapsed = performance.now() - t0;

    expect(buckets.length).toBe(600);
    expect(buckets[0]).toBe(5);
    expect(elapsed).toBeLessThan(perfBudget(16));

    const projected = projectRows(
      lines,
      { ...DEFAULT_TEXT_DISPLAY_SETTINGS, visibility: "differences", contextLines: 2 },
      new Set()
    );
    const bundle = buildProjectedRowsWithMetrics(projected, 21, false);
    expect(bundle.rows.length).toBe(projected.length);
  });

  it("projects filtered merge segments while preserving original segIdx and counting hidden conflicts", () => {
    const segments: MergeSegment[] = [
      {
        change_type: "stable",
        base_start: 0,
        base_end: 2,
        left_start: 0,
        left_end: 2,
        right_start: 0,
        right_end: 2,
        base_lines: ["a", "b"],
        left_lines: ["a", "b"],
        right_lines: ["a", "b"],
        resolved: true,
        output: ["a", "b"],
      },
      {
        change_type: "conflict",
        base_start: 2,
        base_end: 3,
        left_start: 2,
        left_end: 3,
        right_start: 2,
        right_end: 3,
        base_lines: ["x"],
        left_lines: ["L"],
        right_lines: ["R"],
        resolved: false,
        output: [],
      },
    ];

    const unchanged = projectMergeRows(segments, "unchanged", 21);
    expect(unchanged.hiddenUnresolvedConflicts).toBe(1);
    expect(unchanged.segmentFirstRow[0]).toBe(0);
    expect(unchanged.segmentFirstRow[1]).toBe(-1);

    const conflicts = projectMergeRows(segments, "conflicts", 21);
    expect(conflicts.hiddenUnresolvedConflicts).toBe(0);
    expect(conflicts.segmentFirstRow[1]).toBe(0);
    expect(conflicts.rows[0].segIdx).toBe(1);
  });
});
