import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { mergeThreeWay } from "@/lib/merge3";
import {
  computeCounters,
  createMergeReviewState,
  deriveResolvedSegments,
  filterQueueSegments,
} from "@/lib/merge";
import { ConflictQueuePanel, ReviewCardView } from "@/components/merge";
import { MergeRowView, projectMergeRows, VirtualRows } from "@/components/virtual";
import type { MergeResult, MergeSegment } from "@/types";
import { perfBudget } from "@/test/perfBudget";

const noop = () => {};

describe("Merge review components (SSR & virtualization)", () => {
  it("renders ConflictQueuePanel with ARIA grid roles, exact counters, filters, and auto badges", () => {
    const result = mergeThreeWay(
      "h\nauto base\nmid\nconflict base\nf\n",
      "h\nauto left\nmid\nconflict left\nf\n",
      "h\nauto base\nmid\nconflict right\nf\n"
    );
    const state = createMergeReviewState(result);
    const items = filterQueueSegments(result, state);
    const counters = computeCounters(state);

    const html = renderToStaticMarkup(
      <ConflictQueuePanel
        result={result}
        items={items}
        counters={counters}
        cursor={state.cursor}
        filter={state.filter}
        searchQuery=""
        selectedIndices={[]}
        dock="left"
        readOnly={false}
        onFilterChange={noop}
        onSearchChange={noop}
        onSelectSegment={noop}
        onToggleMultiSelect={noop}
        onClearSelection={noop}
        onToggleReviewed={noop}
        onQuickResolve={noop}
        onRequestBulkResolve={noop}
        onBulkMarkReviewed={noop}
        onRequestResetAll={noop}
        onToggleDock={noop}
        onClose={noop}
      />
    );

    expect(html).toContain('role="grid"');
    expect(html).toContain('role="row"');
    expect(html).toContain('role="gridcell"');
    expect(html).toContain("Conflict 1 of 1");
    expect(html).toContain("Segment 4 of 5");
    expect(html).toContain("Auto");
    expect(html).toContain("Unresolved");
  });

  it("renders MergeRowView in 3-pane mode, collapsed stable rows, and word-level highlights", () => {
    const baseLines = Array.from({ length: 20 }, (_, i) => `common ${i + 1}`);
    const result = mergeThreeWay(
      [...baseLines, "const val = oldName;"].join("\n"),
      [...baseLines, "const val = leftName;"].join("\n"),
      [...baseLines, "const val = rightName;"].join("\n")
    );
    const state = createMergeReviewState(result);
    const derived = deriveResolvedSegments(result, state.segments);
    const projected = projectMergeRows(derived, "all", 21, 36, {
      collapseStable: true,
      contextLines: 2,
      reviews: state.segments,
    });

    const collapsedRow = projected.rows.find((r) => r.kind === "collapsed-stable");
    expect(collapsedRow).toBeDefined();
    const collapsedHtml = renderToStaticMarkup(
      <MergeRowView
        row={collapsedRow!}
        index={0}
        fontSize={14}
        lineHeight={21}
        wordWrap={false}
        showBase={false}
        isCurrentConflict={false}
        isActive={false}
        onResolve={noop}
        onSelectRow={noop}
        onExpandStable={noop}
      />
    );
    expect(collapsedHtml).toContain("18 unchanged lines");
    expect(collapsedHtml).toContain("Expand");

    const conflictLine = projected.rows.find(
      (r) => r.kind === "line" && r.changeType === "conflict"
    );
    expect(conflictLine).toBeDefined();
    const threePaneHtml = renderToStaticMarkup(
      <MergeRowView
        row={conflictLine!}
        index={1}
        fontSize={14}
        lineHeight={21}
        wordWrap={false}
        showBase={false}
        isCurrentConflict={true}
        isCurrentSegment={true}
        isActive={true}
        onResolve={noop}
        onSelectRow={noop}
      />
    );
    // 3-pane hides Base cell (3 gridcells instead of 4) and highlights changed words with <mark>
    expect((threePaneHtml.match(/role="gridcell"/g) ?? []).length).toBe(3);
    expect(threePaneHtml).toContain("<mark");
    expect(threePaneHtml).toContain("leftName");
    expect(threePaneHtml).toContain("rightName");
  });

  it("renders ReviewCardView with stacked Base/Left/Right panes and report note input", () => {
    const result = mergeThreeWay("base line", "left line", "right line");
    const state = createMergeReviewState(result);
    const counters = computeCounters(state);

    const html = renderToStaticMarkup(
      <ReviewCardView
        result={result}
        review={state.segments[0]}
        counters={counters}
        readOnly={false}
        onResolve={noop}
        onEditOutput={noop}
        onToggleReviewed={noop}
        onReset={noop}
        onNoteChange={noop}
        onPrev={noop}
        onNext={noop}
      />
    );
    expect(html).toContain('data-testid="review-card-view"');
    expect(html).toContain("Take Left");
    expect(html).toContain("Take Right");
    expect(html).toContain("Take Base");
    expect(html).toContain("Take Both");
    expect(html).toContain('data-testid="review-card-note"');
  });

  it("virtualizes 10,000 merge segments with bounded mounted DOM under 500 ms", () => {
    const segments: MergeSegment[] = [];
    let ln = 0;
    for (let i = 0; i < 5_000; i++) {
      segments.push({
        change_type: "stable",
        base_start: ln,
        base_end: ln + 2,
        left_start: ln,
        left_end: ln + 2,
        right_start: ln,
        right_end: ln + 2,
        base_lines: [`s${i}a`, `s${i}b`],
        left_lines: [`s${i}a`, `s${i}b`],
        right_lines: [`s${i}a`, `s${i}b`],
        resolved: true,
        output: [`s${i}a`, `s${i}b`],
      });
      ln += 2;
      segments.push({
        change_type: "conflict",
        base_start: ln,
        base_end: ln + 1,
        left_start: ln,
        left_end: ln + 1,
        right_start: ln,
        right_end: ln + 1,
        base_lines: [`b${i}`],
        left_lines: [`l${i}`],
        right_lines: [`r${i}`],
        resolved: false,
        output: [],
      });
      ln += 1;
    }
    const result: MergeResult = {
      segments,
      conflict_count: 5000,
      total_output_lines: 10_000,
      trailing_newline: true,
    };
    const state = createMergeReviewState(result);
    const derived = deriveResolvedSegments(result, state.segments);

    const t0 = performance.now();
    const { rows } = projectMergeRows(derived, "all", 21, 36, { reviews: state.segments });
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
            onResolve={noop}
            onSelectRow={noop}
          />
        )}
      />
    );
    const elapsed = performance.now() - t0;

    const mountedRows = (html.match(/role="row"/g) ?? []).length;
    expect(rows.length).toBe(20_000);
    expect(mountedRows).toBeLessThan(60);
    expect(elapsed).toBeLessThan(perfBudget(500));
  });
});
