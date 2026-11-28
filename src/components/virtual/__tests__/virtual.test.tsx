import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { DiffLine, MergeSegment } from "@/types";
import {
  buildDiffGroups,
  buildMergeRows,
  buildRows,
  buildRowsWithMetrics,
  computeScrollMetrics,
  computeScrollTarget,
  DiffRow,
  domToVirtualScrollTop,
  findDiffGroupIndex,
  LruHeightCache,
  MAX_VIRTUAL_SCROLL_HEIGHT,
  MergeRowView,
  rowKeyForDiffLine,
  VirtualHeightModel,
  VirtualRows,
  virtualToDomScrollTop,
  type TextRow,
} from "@/components/virtual";
import { perfBudget } from "@/test/perfBudget";

function makeDiffLines(count: number): DiffLine[] {
  const lines = new Array<DiffLine>(count);
  for (let i = 0; i < count; i++) {
    const isMod = i % 100 === 50;
    lines[i] = {
      line_number_left: i + 1,
      line_number_right: i + 1,
      left_content: `left line ${i + 1}`,
      right_content: isMod ? `right modified ${i + 1}` : `left line ${i + 1}`,
      content: `left line ${i + 1}`,
      change_type: isMod ? "modified" : "equal",
      inline_diffs: [],
    };
  }
  return lines;
}

describe("VirtualHeightModel", () => {
  it("uses O(1) uniform fast path when all rows share defaultRowHeight", () => {
    const model = new VirtualHeightModel(1_000_000, 21);
    expect(model.isUniform).toBe(true);
    expect(model.totalHeight()).toBe(21_000_000);
    expect(model.offsetForIndex(0)).toBe(0);
    expect(model.offsetForIndex(500_000)).toBe(10_500_000);
    expect(model.offsetForIndex(1_000_000)).toBe(21_000_000);
    expect(model.indexForOffset(0)).toBe(0);
    expect(model.indexForOffset(20)).toBe(0);
    expect(model.indexForOffset(21)).toBe(1);
    expect(model.indexForOffset(10_500_000)).toBe(500_000);
    expect(model.indexForOffset(99_999_999)).toBe(999_999);
  });

  it("matches exact brute-force prefix sums for variable-height rows and boundary offsets", () => {
    const n = 200;
    const base = 20;
    const heights = new Array<number>(n).fill(base);
    const model = new VirtualHeightModel(n, base);

    // Mutate a mix of rows (grow, shrink, revert)
    const edits: Array<[number, number]> = [
      [0, 60],
      [1, 40],
      [7, 100],
      [50, 80],
      [51, 35],
      [199, 120],
      [7, 20], // revert back to default
      [100, 45],
    ];
    for (const [idx, h] of edits) {
      const expectedDiff = h - heights[idx];
      const actualDiff = model.setHeight(idx, h);
      expect(actualDiff).toBe(expectedDiff);
      heights[idx] = h;
    }

    // Build ground-truth prefix sums
    const prefix = new Array<number>(n + 1).fill(0);
    for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + heights[i];

    expect(model.totalHeight()).toBe(prefix[n]);
    for (let i = 0; i <= n; i++) {
      expect(model.offsetForIndex(i)).toBe(prefix[i]);
    }

    // Verify boundary offsets: start of row, middle of row, 1px before next row
    for (let i = 0; i < n; i++) {
      expect(model.indexForOffset(prefix[i])).toBe(i);
      expect(model.indexForOffset(prefix[i] + Math.floor(heights[i] / 2))).toBe(i);
      expect(model.indexForOffset(prefix[i + 1] - 1)).toBe(i);
    }
    expect(model.indexForOffset(-50)).toBe(0);
    expect(model.indexForOffset(prefix[n] + 500)).toBe(n - 1);
  });

  it("handles resetHeight and resetAll cleanly", () => {
    const model = new VirtualHeightModel(10, 20);
    expect(model.setHeight(3, 80)).toBe(60);
    expect(model.totalHeight()).toBe(260);
    expect(model.isUniform).toBe(false);

    expect(model.resetHeight(3)).toBe(-60);
    expect(model.totalHeight()).toBe(200);

    model.setHeight(5, 50);
    model.resetAll();
    expect(model.isUniform).toBe(true);
    expect(model.totalHeight()).toBe(200);
    expect(model.offsetForIndex(6)).toBe(120);
  });

  it("computes bounded visible + overscan ranges", () => {
    const model = new VirtualHeightModel(100_000, 20);
    const top = model.getRange(0, 600, 8);
    expect(top).toEqual({ visibleStart: 0, visibleEnd: 29, start: 0, end: 38 });

    const mid = model.getRange(1_000_000, 600, 8);
    expect(mid.visibleStart).toBe(50_000);
    expect(mid.visibleEnd).toBe(50_029);
    expect(mid.start).toBe(49_992);
    expect(mid.end).toBe(50_038);

    const end = model.getRange(1_999_400, 600, 8);
    expect(end.visibleEnd).toBe(99_999);
    expect(end.end).toBe(100_000);
  });

  it("computes scroll targets accurately for start, center, nearest, and end", () => {
    const model = new VirtualHeightModel(1000, 20);
    expect(computeScrollTarget(model, 500, 400, 0, "start")).toBe(10_000);
    expect(computeScrollTarget(model, 500, 400, 0, "center")).toBe(9_810);
    expect(computeScrollTarget(model, 999, 400, 0, "center")).toBe(19_600);
    expect(computeScrollTarget(model, 999, 400, 0, "end")).toBe(19_600);
    // Already visible row stays put under "nearest"
    expect(computeScrollTarget(model, 5, 400, 0, "nearest")).toBe(0);
    // Below viewport scrolls just enough to show bottom
    expect(computeScrollTarget(model, 25, 400, 0, "nearest")).toBe(120);
  });

  it("compresses logical scroll height cleanly above MAX_VIRTUAL_SCROLL_HEIGHT", () => {
    const metrics = computeScrollMetrics(21_000_000, 800);
    expect(metrics.compressed).toBe(true);
    expect(metrics.domHeight).toBe(MAX_VIRTUAL_SCROLL_HEIGHT);

    const maxLogical = 21_000_000 - 800;
    const domAtEnd = virtualToDomScrollTop(maxLogical, metrics);
    expect(domAtEnd).toBeCloseTo(MAX_VIRTUAL_SCROLL_HEIGHT - 800, 4);
    expect(domToVirtualScrollTop(domAtEnd, metrics)).toBeCloseTo(maxLogical, 4);
  });
});

describe("LruHeightCache", () => {
  it("evicts least-recently-used keys when capacity is exceeded and supports invalidation", () => {
    const cache = new LruHeightCache(3);
    expect(cache.set("a", 40)).toBeNull();
    expect(cache.set("b", 60)).toBeNull();
    expect(cache.set("c", 80)).toBeNull();
    expect(cache.hasEvicted).toBe(false);

    // Touch "a" so "b" becomes LRU
    expect(cache.get("a")).toBe(40);
    expect(cache.set("d", 100)).toBe("b");
    expect(cache.hasEvicted).toBe(true);
    expect(cache.has("b")).toBe(false);
    expect(cache.get("a")).toBe(40);
    expect(cache.get("c")).toBe(80);
    expect(cache.get("d")).toBe(100);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.hasEvicted).toBe(false);
  });
});

describe("Row models (buildRows, buildDiffGroups, buildMergeRows)", () => {
  it("produces stable keys and disambiguates duplicate adjacent keys", () => {
    const lines: DiffLine[] = [
      {
        line_number_left: 1,
        line_number_right: 1,
        left_content: "a",
        right_content: "a",
        content: "a",
        change_type: "equal",
        inline_diffs: [],
      },
      {
        line_number_left: 1,
        line_number_right: 1,
        left_content: "b",
        right_content: "b",
        content: "b",
        change_type: "equal",
        inline_diffs: [],
      },
      {
        line_number_left: 2,
        line_number_right: null,
        left_content: "del",
        right_content: null,
        content: "del",
        change_type: "deleted",
        inline_diffs: [],
      },
      {
        line_number_left: null,
        line_number_right: 2,
        left_content: null,
        right_content: "ins",
        content: "ins",
        change_type: "inserted",
        inline_diffs: [],
      },
    ];
    expect(rowKeyForDiffLine(lines[0])).toBe("equal:1:1");
    expect(rowKeyForDiffLine(lines[2])).toBe("deleted:2:null");
    expect(rowKeyForDiffLine(lines[3])).toBe("inserted:null:2");

    const rows = buildRows(lines, 21);
    expect(rows.map((r) => r.key)).toEqual([
      "equal:1:1",
      "equal:1:1#1",
      "deleted:2:null",
      "inserted:null:2",
    ]);
    expect(rows.every((r) => r.height === 21)).toBe(true);
  });

  it("tracks maxLeftChars and maxRightChars in buildRowsWithMetrics", () => {
    const lines: DiffLine[] = [
      {
        line_number_left: 1,
        line_number_right: 1,
        left_content: "short",
        right_content: "much longer right line",
        content: "short",
        change_type: "modified",
        inline_diffs: [],
      },
    ];
    const bundle = buildRowsWithMetrics(lines, 21);
    expect(bundle.maxLeftChars).toBe(5);
    expect(bundle.maxRightChars).toBe(22);
  });

  it("builds compact diff groups and locates groups in O(log G)", () => {
    const lines = makeDiffLines(300);
    // Lines 50, 150, 250 are modified
    const groups = buildDiffGroups(lines);
    expect(groups).toEqual([
      { start: 50, end: 50 },
      { start: 150, end: 150 },
      { start: 250, end: 250 },
    ]);
    expect(findDiffGroupIndex(groups, 0)).toBe(-1);
    expect(findDiffGroupIndex(groups, 50)).toBe(0);
    expect(findDiffGroupIndex(groups, 150)).toBe(1);
    expect(findDiffGroupIndex(groups, 250)).toBe(2);
    expect(findDiffGroupIndex(groups, 299)).toBe(-1);
  });

  it("flattens MergeSegment[] into line-granularity MergeRow[] with conflict bars and segment index map", () => {
    const segments: MergeSegment[] = [
      {
        change_type: "stable",
        base_start: 0,
        base_end: 1000,
        left_start: 0,
        left_end: 1000,
        right_start: 0,
        right_end: 1000,
        base_lines: Array.from({ length: 1000 }, (_, i) => `line ${i}`),
        left_lines: Array.from({ length: 1000 }, (_, i) => `line ${i}`),
        right_lines: Array.from({ length: 1000 }, (_, i) => `line ${i}`),
        resolved: true,
        output: Array.from({ length: 1000 }, (_, i) => `line ${i}`),
      },
      {
        change_type: "conflict",
        base_start: 1000,
        base_end: 1001,
        left_start: 1000,
        left_end: 1001,
        right_start: 1000,
        right_end: 1001,
        base_lines: ["base"],
        left_lines: ["left"],
        right_lines: ["right"],
        resolved: false,
        output: [],
      },
    ];
    const { rows, segmentFirstRow } = buildMergeRows(segments, 21);
    expect(segmentFirstRow).toEqual([0, 1000]);
    // 1000 stable lines + 1 conflict-controls bar + 1 conflict content line
    expect(rows.length).toBe(1002);
    expect(rows[1000].kind).toBe("conflict-controls");
    expect(rows[1000].height).toBe(36);
    expect(rows[1001].kind).toBe("line");
    expect(rows[1001].left).toBe("left");
    expect(rows[1001].right).toBe("right");
  });
});

describe("VirtualRows component rendering", () => {
  it("renders 100,000 TextRows with bounded DOM and ARIA grid semantics well under 500 ms", () => {
    const diffLines = makeDiffLines(100_000);
    const rows = buildRows(diffLines, 21);

    const start = performance.now();
    const html = renderToStaticMarkup(
      <VirtualRows
        rows={rows}
        rowHeight={21}
        height={600}
        overscan={8}
        colCount={2}
        ariaLabel="Text comparison"
        renderRow={(row: TextRow, index: number, meta) => (
          <DiffRow
            row={row}
            index={index}
            fontSize={14}
            lineHeight={21}
            wordWrap={false}
            inCurrentGroup={false}
            isActive={meta.isActive}
            onCopyRow={() => {}}
            onSelectRow={() => {}}
          />
        )}
      />
    );
    const elapsed = performance.now() - start;

    const mountedRows = (html.match(/role="row"/g) ?? []).length;
    expect(elapsed).toBeLessThan(perfBudget(500));
    expect(mountedRows).toBeGreaterThan(20);
    expect(mountedRows).toBeLessThan(60);
    expect(html).toContain('role="grid"');
    expect(html).toContain('aria-rowcount="100000"');
    expect(html).toContain('aria-colcount="2"');
    expect(html).toContain("left line 1");
    expect(html).not.toContain("left line 100000");
  });

  it("renders 100,000 MergeRows across all 4 panes with bounded DOM", () => {
    const seg: MergeSegment = {
      change_type: "stable",
      base_start: 0,
      base_end: 100_000,
      left_start: 0,
      left_end: 100_000,
      right_start: 0,
      right_end: 100_000,
      base_lines: Array.from({ length: 100_000 }, (_, i) => `merge line ${i + 1}`),
      left_lines: Array.from({ length: 100_000 }, (_, i) => `merge line ${i + 1}`),
      right_lines: Array.from({ length: 100_000 }, (_, i) => `merge line ${i + 1}`),
      resolved: true,
      output: Array.from({ length: 100_000 }, (_, i) => `merge line ${i + 1}`),
    };
    const { rows } = buildMergeRows([seg], 21);

    const html = renderToStaticMarkup(
      <VirtualRows
        rows={rows}
        rowHeight={21}
        height={600}
        overscan={8}
        colCount={4}
        ariaLabel="Three-way text merge"
        renderRow={(row, index, meta) => (
          <MergeRowView
            row={row}
            index={index}
            fontSize={14}
            lineHeight={21}
            wordWrap={false}
            isCurrentConflict={false}
            isActive={meta.isActive}
            onResolve={() => {}}
            onSelectRow={() => {}}
          />
        )}
      />
    );

    const mountedRows = (html.match(/role="row"/g) ?? []).length;
    expect(mountedRows).toBeGreaterThan(20);
    expect(mountedRows).toBeLessThan(60);
    expect(html).toContain('aria-rowcount="100000"');
    expect(html).toContain('aria-colcount="4"');
    expect(html).toContain("merge line 1");
    expect(html).not.toContain("merge line 100000");
  });
});
