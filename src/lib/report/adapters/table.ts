/**
 * Table comparison report adapter (#25).
 */
import type { TableDiffResult, TableDiffRow, TableRules } from "@/lib/table/types";
import { capSectionRows, resolveAppVersion, resolveTimestamp } from "../escape";
import {
  REPORT_VERSION,
  resolveReportOptions,
  type ReportAdapter,
  type ReportColumn,
  type ReportDocument,
  type ReportOptions,
  type ReportRow,
  type ReportSection,
} from "../types";

export interface TableReportInput {
  result: TableDiffResult;
  leftPath?: string;
  rightPath?: string;
  leftName?: string;
  rightName?: string;
  rules?: Partial<TableRules>;
  sessionName?: string;
  appVersion?: string;
}

function shouldIncludeTableRow(row: TableDiffRow, opts: ReportOptions): boolean {
  const hasImportantChange = row.cells.some((c) => c !== "equal" && c !== "unimportant");
  const hasUnimportantChange = row.cells.some((c) => c === "unimportant");
  const isPurelyEqual = row.kind === "equal" && !hasImportantChange && !hasUnimportantChange;
  const isUnimportantOnly = row.kind === "equal" && !hasImportantChange && hasUnimportantChange;

  if (opts.include === "all") return true;
  if (opts.include === "same") {
    return isPurelyEqual || (isUnimportantOnly && !opts.includeUnimportant);
  }
  // differences
  if (row.kind !== "equal" || hasImportantChange) return true;
  return Boolean(opts.includeUnimportant && hasUnimportantChange);
}

function formatCellDiff(leftVal: string | undefined, rightVal: string | undefined, change: string): string {
  const l = leftVal ?? "";
  const r = rightVal ?? "";
  if (change === "equal") return l;
  if (change === "left-only") return `${l} → (missing)`;
  if (change === "right-only") return `(missing) → ${r}`;
  if (change === "unimportant") return `${l} ≈ ${r}`;
  return `${l} → ${r}`;
}

export function buildTableReport(
  input: TableReportInput,
  optsInput?: Partial<ReportOptions>
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;
  const { result } = input;

  const rulesSummary: string[] = [];
  if (input.rules?.alignColumns) rulesSummary.push(`column alignment: ${input.rules.alignColumns}`);
  if (input.rules?.rowAlignment) rulesSummary.push(`row alignment: ${input.rules.rowAlignment}`);
  if (input.rules?.keyColumns && input.rules.keyColumns.length > 0) {
    rulesSummary.push(`keys: ${input.rules.keyColumns.join(", ")}`);
  }
  if (input.rules?.sortBeforeAlign) rulesSummary.push("sorted by keys");
  if (result.degraded) rulesSummary.push("degraded: fallback alignment");

  const columns: ReportColumn[] = [
    { id: "rowKey", label: "Row Key", align: "left" },
    { id: "status", label: "Status", align: "left" },
    { id: "changedCells", label: "Changed Cells", align: "right" },
    ...result.columns.map((c) => ({
      id: `col_${c.key}`,
      label: c.label || c.key,
      align: (c.type === "number" ? "right" : "left") as ReportColumn["align"],
    })),
  ];

  const rows: ReportRow[] = [];
  let totalMatched = 0;
  for (let i = 0; i < result.rows.length; i++) {
    const r = result.rows[i];
    if (!shouldIncludeTableRow(r, opts)) continue;
    totalMatched++;
    if (rows.length >= maxRows) continue;

    let changedInRow = 0;
    const cells: ReportRow["cells"] = {
      rowKey: r.rowKey ?? `#${r.left?.sourceLine ?? r.right?.sourceLine ?? i + 1}`,
      status: r.kind,
    };

    for (let ci = 0; ci < result.columns.length; ci++) {
      const col = result.columns[ci];
      const change = r.cells[ci] ?? "equal";
      if (change !== "equal" && (change !== "unimportant" || opts.includeUnimportant)) {
        changedInRow++;
      }
      const lVal = col.left ? r.left?.cells[col.left.index] : undefined;
      const rVal = col.right ? r.right?.cells[col.right.index] : undefined;
      cells[`col_${col.key}`] = formatCellDiff(lVal, rVal, change);
    }
    cells.changedCells = changedInRow;

    rows.push({
      id: `row-${i}`,
      status: r.kind === "left-only" ? "removed" : r.kind === "right-only" ? "added" : r.kind,
      cells,
    });
  }

  const sections: ReportSection[] = [];
  if (
    result.summary.columnsAdded.length > 0 ||
    result.summary.columnsRemoved.length > 0 ||
    result.duplicateKeys.left.length > 0 ||
    result.duplicateKeys.right.length > 0 ||
    result.warnings.length > 0
  ) {
    const schemaLines: string[] = [result.summary.summaryText];
    if (result.summary.columnsAdded.length > 0) {
      schemaLines.push(`Columns added: ${result.summary.columnsAdded.join(", ")}`);
    }
    if (result.summary.columnsRemoved.length > 0) {
      schemaLines.push(`Columns removed: ${result.summary.columnsRemoved.join(", ")}`);
    }
    if (result.duplicateKeys.left.length > 0 || result.duplicateKeys.right.length > 0) {
      schemaLines.push(
        `Duplicate keys: left=${result.duplicateKeys.left.length}, right=${result.duplicateKeys.right.length}`
      );
    }
    for (const w of result.warnings) schemaLines.push(`Warning: ${w}`);
    sections.push({
      id: "table-schema",
      title: "Schema & Diagnostics",
      riskLevel: result.warnings.length > 0 ? "warning" : "info",
      blocks: [{ kind: "notice", text: schemaLines.join("\n") }],
      collapsible: true,
    });
  }

  const capped = capSectionRows(rows, maxRows);
  sections.push({
    id: "table-rows",
    title: "Table Rows",
    columns,
    rows: capped.rows,
    truncated: totalMatched > capped.rows.length,
    totalRowsBeforeCap: totalMatched > capped.rows.length ? totalMatched : undefined,
    collapsible: true,
  });

  const s = result.stats;
  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Table Comparison Report",
      generatedAt: resolveTimestamp(opts.generatedAt),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "table",
      left: input.leftPath ?? input.leftName,
      right: input.rightPath ?? input.rightName,
      rulesSummary: rulesSummary.length > 0 ? rulesSummary : ["default table rules"],
    },
    summary: {
      equal: s.equal,
      different: s.modified + s.leftOnly + s.rightOnly,
      added: s.rightOnly,
      removed: s.leftOnly,
      modified: s.modified,
      errors: 0,
      unimportant: s.unimportantCells,
      extras: {
        cellsChanged: s.cellsChanged,
        withinToleranceCells: s.withinToleranceCells,
        columnsCount: result.columns.length,
      },
    },
    sections,
  };
}

export const tableReportAdapter: ReportAdapter<TableReportInput> = {
  id: "table",
  view: "table",
  build: buildTableReport,
};
