/**
 * Core types for TwinCraft's Table Compare engine (CSV, TSV, XLSX).
 *
 * Pure data definitions: zero React, DOM, or Node-only imports.
 */
import type { LineEnding } from "@/lib/text";

export type TableColumnType = "text" | "number" | "date" | "boolean";

export type ColumnImportance = "important" | "unimportant" | "ignore";

export type CsvEscapeMode = "double" | "backslash";

export interface CsvParseOptions {
  /** Field delimiter. Omit to sniff among `,`, `;`, `\t`, `|`. */
  delimiter?: string;
  /** Quote character (default `"`). */
  quote: string;
  /** Escaping inside quoted fields (default `"double"` per RFC 4180). */
  escape: CsvEscapeMode;
  /** Whether the first record is a header row, or `"auto"` to detect. */
  hasHeader: boolean | "auto";
  /** Trim unquoted leading/trailing whitespace from fields. */
  trimFields: boolean;
  /** Skip completely empty lines. */
  skipEmptyLines: boolean;
  /** Maximum field size before truncating for display (parse retains full up to hard cap). */
  maxFieldChars?: number;
  /** Safety cap on total parsed data rows (default 1,000,000). */
  maxRows?: number;
  /** Safety cap on column count (default 1,024). */
  maxColumns?: number;
  /** Optional encoding hint passed to `@/lib/text`. */
  encoding?: string;
  /** Force explicit encoding hint even if BOM is present. */
  forceEncoding?: boolean;
}

export const DEFAULT_CSV_PARSE_OPTIONS: CsvParseOptions = {
  quote: '"',
  escape: "double",
  hasHeader: "auto",
  trimFields: false,
  skipEmptyLines: true,
  maxFieldChars: 4096,
  maxRows: 1_000_000,
  maxColumns: 1_024,
};

export const TABLE_SAFETY_LIMITS = {
  maxRows: 1_000_000,
  maxColumns: 1_024,
  maxFieldCharsHard: 1_000_000,
  maxDiagnostics: 100,
  maxXlsxSheets: 64,
  maxXlsxRowsPerSheet: 200_000,
} as const;

export interface TableColumn {
  /** Stable header name or generated `"col1"`. */
  key: string;
  /** Display label. */
  label: string;
  /** 0-based column index in the source table. */
  index: number;
  type: TableColumnType;
  /** True when `type` was inferred from sample values rather than overridden. */
  inferred: boolean;
}

export interface TableCellMeta {
  /** Raw formula expression (e.g. `"=SUM(A1:A5)"`), never evaluated. */
  formula?: string;
  /** Original XLSX cell type tag (`n`, `s`, `b`, `d`, `e`, `str`). */
  rawType?: "n" | "s" | "b" | "d" | "e" | "str";
  /** Merge range covering this cell (e.g. `"A1:C1"`). */
  mergedWith?: string;
  /** True when this cell is the top-left anchor of a merged range. */
  isMergeOrigin?: boolean;
}

export interface TableRow {
  /** Stable identity for alignment; derived from key columns or row index. */
  key: string;
  cells: string[];
  /** 1-based line (CSV/TSV) or row number (XLSX) in the original file. */
  sourceLine: number;
  /** Sparse per-column metadata (formulas, merge ranges). Omitted when empty. */
  cellMeta?: Record<number, TableCellMeta>;
}

export interface ParseDiagnostic {
  line: number;
  message: string;
  severity: "warning" | "error";
}

export type TableSourceFormat = "csv" | "tsv" | "xlsx";

export interface TableDocument {
  columns: TableColumn[];
  rows: TableRow[];
  delimiter: string;
  quote: string;
  escape: CsvEscapeMode;
  hasHeader: boolean;
  encoding: string;
  bom: boolean;
  lineEnding: LineEnding;
  finalNewline: boolean;
  /** True when parsing hit a row, column, or byte safety limit. */
  truncated: boolean;
  truncatedReason?: string;
  diagnostics: ParseDiagnostic[];
  warnings: string[];
  sourceFormat: TableSourceFormat;
  sheetName?: string;
  merges?: string[];
}

export interface TableDocumentMeta {
  columns: TableColumn[];
  rowCount: number;
  delimiter: string;
  quote: string;
  escape: CsvEscapeMode;
  hasHeader: boolean;
  encoding: string;
  bom: boolean;
  lineEnding: LineEnding;
  finalNewline: boolean;
  truncated: boolean;
  truncatedReason?: string;
  diagnostics: ParseDiagnostic[];
  warnings: string[];
  sourceFormat: TableSourceFormat;
  sheetName?: string;
  merges?: string[];
}

export interface WorkbookSheet {
  name: string;
  table: TableDocument;
}

export interface WorkbookDocument {
  sheets: WorkbookSheet[];
  warnings: string[];
  truncated: boolean;
}

export interface TableColumnRule {
  type?: TableColumnType;
  importance?: ColumnImportance;
  /** Numeric absolute tolerance, or date tolerance in milliseconds. */
  tolerance?: number;
  /** Allow explicit thousands grouping separators (e.g. `1,234.5`) for numbers. */
  allowGrouping?: boolean;
  caseSensitive?: boolean;
  trim?: boolean;
  /** Explicit date formats to accept in addition to ISO 8601 (e.g. `"MM/DD/YYYY"`). */
  dateFormats?: string[];
  /** Optional regex normalization applied to text before comparison. */
  regexNormalize?: { pattern: string; replacement: string };
}

export type ColumnAlignmentMode = "by-name" | "by-index" | "custom";
export type RowAlignmentMode = "position" | "myers" | "patience";

export interface CustomColumnMapping {
  leftKey?: string;
  rightKey?: string;
}

export interface TableRules {
  /** Compare columns by header name, index, or explicit mapping. */
  alignColumns: ColumnAlignmentMode;
  /** Case sensitivity when aligning columns by header name (default false). */
  alignColumnsCaseSensitive?: boolean;
  columnOrder: string[];
  customColumnMap?: CustomColumnMapping[];
  /** Columns that identify a row. If empty, rows align by position or full-row key. */
  keyColumns: string[];
  /** Per-column overrides keyed by aligned column key (lowercase header or key). */
  columns: Record<string, TableColumnRule>;
  rowAlignment: RowAlignmentMode;
  /** Sort rows by keys before aligning (visibly indicated in UI). */
  sortBeforeAlign: boolean;
  ignoreEmptyRows: boolean;
}

export const DEFAULT_TABLE_RULES: TableRules = {
  alignColumns: "by-name",
  alignColumnsCaseSensitive: false,
  columnOrder: [],
  keyColumns: [],
  columns: {},
  rowAlignment: "position",
  sortBeforeAlign: false,
  ignoreEmptyRows: false,
};

export type CellChange = "equal" | "modified" | "left-only" | "right-only" | "unimportant";

export interface AlignedColumn {
  key: string;
  label: string;
  left?: TableColumn;
  right?: TableColumn;
  type: TableColumnType;
  importance: ColumnImportance;
  change: "equal" | "modified" | "left-only" | "right-only";
}

export interface TableDiffRow {
  kind: "equal" | "modified" | "left-only" | "right-only";
  left?: TableRow;
  right?: TableRow;
  cells: CellChange[];
  /** Present only when at least one cell in this row matched within tolerance. */
  withinTolerance?: boolean[];
  /** Composite key string used when aligning by key columns. */
  rowKey?: string;
}

export interface TableDiffStats {
  equal: number;
  modified: number;
  leftOnly: number;
  rightOnly: number;
  cellsChanged: number;
  unimportantCells: number;
  withinToleranceCells: number;
}

export interface DuplicateKeyReport {
  key: string;
  count: number;
}

export interface TableSchemaSummary {
  summaryText: string;
  rowsAdded: number;
  rowsRemoved: number;
  rowsModified: number;
  columnsAdded: string[];
  columnsRemoved: string[];
  topChangedColumns: Array<{ key: string; label: string; count: number }>;
}

export interface TableDiffResult {
  columns: AlignedColumn[];
  rows: TableDiffRow[];
  stats: TableDiffStats;
  leftMeta: TableDocumentMeta;
  rightMeta: TableDocumentMeta;
  duplicateKeys: {
    left: DuplicateKeyReport[];
    right: DuplicateKeyReport[];
  };
  suggestedKeyColumns: string[];
  summary: TableSchemaSummary;
  sortedByKeys: boolean;
  degraded: boolean;
  warnings: string[];
  sheetInfo?: {
    leftSheets: string[];
    rightSheets: string[];
    activeLeftSheet: string;
    activeRightSheet: string;
  };
}

export type TableFilterOperator = "contains" | "equals" | "regex" | "range";

export interface ColumnFilter {
  operator: TableFilterOperator;
  value: string;
  /** Optional upper bound for numeric `"range"` operator. */
  max?: string;
}

export type TableDisplayMode = "all" | "diffs" | "equal";

export interface TableSortSpec {
  colIndex: number;
  direction: "asc" | "desc";
}

export interface TableSearchMatch {
  /** Index into the visible (filtered/sorted) row array. */
  viewRowIndex: number;
  /** Index into `TableDiffResult.rows`. */
  diffRowIndex: number;
  colIndex: number;
  side: "left" | "right" | "both";
}

export type TableCopyFormat = "tsv" | "csv" | "json";
