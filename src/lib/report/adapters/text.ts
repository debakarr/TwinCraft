/**
 * Text diff report adapter (#25).
 */
import type { ComparisonRules } from "@/lib/compare/rules";
import type { CompareResult, DiffLine } from "@/types";
import {
  capSectionBlocks,
  resolveAppVersion,
  resolveTimestamp,
  summarizeComparisonRules,
} from "../escape";
import {
  REPORT_VERSION,
  resolveReportOptions,
  type ReportAdapter,
  type ReportBlock,
  type ReportDocument,
  type ReportOptions,
  type ReportSection,
  type ReportTextLine,
} from "../types";

export interface TextReportInput {
  result: CompareResult;
  leftPath?: string;
  rightPath?: string;
  leftName?: string;
  rightName?: string;
  rules?: Partial<ComparisonRules>;
  formatLabel?: string;
  sessionName?: string;
  appVersion?: string;
}

function isLineDifferent(line: DiffLine, includeUnimportant: boolean): boolean {
  if (line.change_type === "equal") return false;
  if (line.unimportant && !includeUnimportant) return false;
  return true;
}

function toMarker(line: DiffLine): ReportTextLine["marker"] {
  switch (line.change_type) {
    case "inserted":
      return "+";
    case "deleted":
      return "-";
    case "modified":
      return "~";
    default:
      return " ";
  }
}

function toLineStatus(line: DiffLine): ReportTextLine["status"] {
  if (line.change_type === "equal") return "equal";
  if (line.unimportant) return "unimportant";
  if (line.change_type === "inserted") return "added";
  if (line.change_type === "deleted") return "removed";
  return "modified";
}

function mapDiffLine(line: DiffLine, layout: "side-by-side" | "unified"): ReportTextLine[] {
  const status = toLineStatus(line);
  if (layout === "side-by-side") {
    return [
      {
        leftNum: line.line_number_left,
        rightNum: line.line_number_right,
        marker: toMarker(line),
        leftText: line.left_content ?? "",
        rightText: line.right_content ?? "",
        status,
        moved: line.moved,
        unimportant: line.unimportant,
      },
    ];
  }

  if (line.change_type === "modified") {
    const out: ReportTextLine[] = [];
    if (line.left_content !== null) {
      out.push({
        leftNum: line.line_number_left,
        rightNum: null,
        marker: "-",
        text: line.left_content,
        status: line.unimportant ? "unimportant" : "removed",
        moved: line.moved,
        unimportant: line.unimportant,
      });
    }
    if (line.right_content !== null) {
      out.push({
        leftNum: null,
        rightNum: line.line_number_right,
        marker: "+",
        text: line.right_content,
        status: line.unimportant ? "unimportant" : "added",
        moved: line.moved,
        unimportant: line.unimportant,
      });
    }
    return out;
  }

  const text =
    line.change_type === "inserted"
      ? (line.right_content ?? line.content)
      : (line.left_content ?? line.content);

  return [
    {
      leftNum: line.line_number_left,
      rightNum: line.line_number_right,
      marker: toMarker(line),
      text,
      status,
      moved: line.moved,
      unimportant: line.unimportant,
    },
  ];
}

function buildHunkBlocks(
  lines: readonly DiffLine[],
  opts: ReportOptions
): { blocks: ReportBlock[]; totalLines: number; truncated: boolean } {
  const layout = opts.layout === "side-by-side" ? "side-by-side" : "unified";
  const blockKind: ReportBlock["kind"] =
    layout === "side-by-side" ? "text-side-by-side" : "text-unified";
  const maxLines = opts.maxRowsPerSection ?? 50_000;

  if (opts.include === "all" || opts.include === "same") {
    const mapped: ReportTextLine[] = [];
    let total = 0;
    for (const line of lines) {
      if (opts.include === "same") {
        const isSame =
          line.change_type === "equal" || (Boolean(line.unimportant) && !opts.includeUnimportant);
        if (!isSame) continue;
      }
      const items = mapDiffLine(line, layout);
      total += items.length;
      if (mapped.length < maxLines) {
        for (const it of items) {
          if (mapped.length < maxLines) mapped.push(it);
        }
      }
    }
    const block: ReportBlock = {
      id: "text-all",
      title: opts.include === "same" ? "Matching lines" : "Full comparison",
      kind: blockKind,
      lines: mapped,
    };
    return {
      blocks: mapped.length > 0 ? [block] : [],
      totalLines: total,
      truncated: total > mapped.length,
    };
  }

  // include === "differences": group into hunks with contextLines
  const changeIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (isLineDifferent(lines[i], opts.includeUnimportant)) {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) {
    return { blocks: [], totalLines: 0, truncated: false };
  }

  const ctx = opts.contextLines;
  const ranges: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(lines.length - 1, idx + ctx);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const rawBlocks: ReportBlock[] = [];
  for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
    const [start, end] = ranges[rIdx];
    const slice = lines.slice(start, end + 1);
    const firstLeft = slice.find((l) => l.line_number_left !== null)?.line_number_left ?? start + 1;
    const firstRight =
      slice.find((l) => l.line_number_right !== null)?.line_number_right ?? start + 1;
    const leftCount = slice.filter((l) => l.line_number_left !== null).length;
    const rightCount = slice.filter((l) => l.line_number_right !== null).length;

    const hunkHeader: ReportTextLine = {
      leftNum: null,
      rightNum: null,
      marker: " ",
      text: `@@ -${firstLeft},${leftCount} +${firstRight},${rightCount} @@`,
      leftText: `@@ -${firstLeft},${leftCount} @@`,
      rightText: `@@ +${firstRight},${rightCount} @@`,
      status: "hunk",
    };

    const blockLines: ReportTextLine[] = [hunkHeader];
    for (const line of slice) {
      blockLines.push(...mapDiffLine(line, layout));
    }
    rawBlocks.push({
      id: `hunk-${rIdx + 1}`,
      kind: blockKind,
      lines: blockLines,
    });
  }

  const capped = capSectionBlocks(rawBlocks, maxLines);
  return {
    blocks: capped.blocks,
    totalLines: capped.totalLinesBeforeCap,
    truncated: capped.truncated,
  };
}

export function buildTextReport(
  input: TextReportInput,
  optsInput?: Partial<ReportOptions>
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const { result } = input;
  const stats = result.stats;
  const rulesSummary = summarizeComparisonRules(input.rules);
  if (input.formatLabel) rulesSummary.unshift(`format: ${input.formatLabel}`);
  if (result.meta?.algorithmUsed) rulesSummary.push(`algorithm: ${result.meta.algorithmUsed}`);
  if (result.degraded) rulesSummary.push("degraded: prefix/suffix fallback");

  const { blocks, totalLines, truncated } = buildHunkBlocks(result.lines, opts);

  const sections: ReportSection[] = [];
  if (result.degraded) {
    sections.push({
      id: "degraded-notice",
      title: "Comparison Notice",
      riskLevel: "warning",
      blocks: [
        {
          kind: "notice",
          text: result.meta?.reason
            ? `Precise line alignment degraded (${result.meta.reason}); showing coarse prefix/suffix diff.`
            : "Precise line alignment timed out; showing coarse prefix/suffix diff.",
        },
      ],
    });
  }

  sections.push({
    id: "text-diff",
    title:
      opts.include === "differences"
        ? "Differences"
        : opts.include === "same"
          ? "Matching Lines"
          : "Line Comparison",
    description:
      blocks.length === 0
        ? "No matching lines for the selected report filter."
        : undefined,
    blocks,
    truncated,
    totalRowsBeforeCap: truncated ? totalLines : undefined,
    collapsible: true,
  });

  const unimportant = stats.unimportant_lines ?? 0;
  const diffTotal = stats.inserted_lines + stats.deleted_lines + stats.modified_lines;

  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Text Comparison Report",
      generatedAt: resolveTimestamp(opts.generatedAt),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "text",
      left: input.leftPath ?? input.leftName,
      right: input.rightPath ?? input.rightName,
      rulesSummary,
    },
    summary: {
      equal: stats.equal_lines,
      different: diffTotal,
      added: stats.inserted_lines,
      removed: stats.deleted_lines,
      modified: stats.modified_lines,
      errors: 0,
      ...(unimportant > 0 ? { unimportant } : {}),
      extras: {
        totalLeftLines: stats.total_left,
        totalRightLines: stats.total_right,
        ...(result.degraded ? { degraded: true } : {}),
      },
    },
    sections,
  };
}

export const textReportAdapter: ReportAdapter<TextReportInput> = {
  id: "text",
  view: "text",
  build: buildTextReport,
};
