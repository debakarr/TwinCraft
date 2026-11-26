/**
 * Pure table comparison engine: column alignment, typed cell comparison,
 * row alignment (positional, Myers, Patience via `@/lib/diff`), natural key
 * detection, duplicate key reporting, inline word diff, and schema-aware summary.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import type { InlineDiff } from "@/types";
import {
  computeWordInlineDiff,
  diffMyersRange,
  diffPatienceRange,
} from "@/lib/diff";
import { createBudgetContext } from "@/lib/diff/strategy";
import { extractDocumentMeta } from "./csv";
import {
  DEFAULT_TABLE_RULES,
  type AlignedColumn,
  type CellChange,
  type ColumnImportance,
  type DuplicateKeyReport,
  type TableColumn,
  type TableColumnRule,
  type TableColumnType,
  type TableDiffResult,
  type TableDiffRow,
  type TableDiffStats,
  type TableDocument,
  type TableRow,
  type TableRules,
  type TableSchemaSummary,
} from "./types";

const DEFAULT_TABLE_TIMEOUT_MS = 5_000;
const KEY_SEP = "\x1f";
const YIELD_INTERVAL = 4096;

/* ---------------- Typed value parsing & comparison ---------------- */

const GROUPED_NUMBER_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const PLAIN_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseNumberValue(raw: string, allowGrouping = false): number | null {
  const s = raw.trim();
  if (s.length === 0) return null;
  const lower = s.toLowerCase();
  if (lower === "nan") return Number.NaN;
  if (lower === "infinity" || lower === "+infinity" || lower === "inf" || lower === "+inf") {
    return Number.POSITIVE_INFINITY;
  }
  if (lower === "-infinity" || lower === "-inf") {
    return Number.NEGATIVE_INFINITY;
  }
  if (allowGrouping && s.includes(",")) {
    if (!GROUPED_NUMBER_RE.test(s)) return null;
    const n = Number(s.replace(/,/g, ""));
    return Number.isNaN(n) ? null : n;
  }
  if (!PLAIN_NUMBER_RE.test(s)) return null;
  const n = Number(s);
  return Number.isNaN(n) ? null : n;
}

const MONTH_NAMES: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function validUtcDate(year: number, month0: number, day: number, hh = 0, mm = 0, ss = 0): number | null {
  if (month0 < 0 || month0 > 11 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month0, day, hh, mm, ss);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month0 || d.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

function parseDateWithFormat(s: string, fmt: string): number | null {
  const upper = fmt.trim().toUpperCase();
  if (upper === "MM/DD/YYYY" || upper === "M/D/YYYY") {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (!m) return null;
    return validUtcDate(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
  }
  if (upper === "DD/MM/YYYY" || upper === "D/M/YYYY") {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (!m) return null;
    return validUtcDate(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  }
  if (upper === "YYYY/MM/DD") {
    const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(s);
    if (!m) return null;
    return validUtcDate(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  if (upper === "DD-MM-YYYY") {
    const m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(s);
    if (!m) return null;
    return validUtcDate(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  }
  if (upper === "DD-MMM-YYYY") {
    const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s);
    if (!m) return null;
    const mon = MONTH_NAMES[m[2].toLowerCase()];
    if (mon === undefined) return null;
    return validUtcDate(Number(m[3]), mon, Number(m[1]));
  }
  return null;
}

const ISO_DATE_STRICT_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Parse ISO 8601 date/datetime or an explicit configured format list (no per-cell ambiguous guessing).
 */
export function parseDateValue(raw: string, formats?: readonly string[]): number | null {
  const s = raw.trim();
  if (s.length === 0) return null;

  const iso = ISO_DATE_STRICT_RE.exec(s);
  if (iso) {
    const year = Number(iso[1]);
    const month0 = Number(iso[2]) - 1;
    const day = Number(iso[3]);
    if (validUtcDate(year, month0, day) === null) return null;
    // Normalize space separator to T and default missing timezone to UTC for determinism.
    const normalized = iso[4]
      ? `${iso[1]}-${iso[2]}-${iso[3]}T${iso[4]}:${iso[5]}:${iso[6] ?? "00"}${iso[7] ? `.${iso[7]}` : ""}${iso[8] ?? "Z"}`
      : `${iso[1]}-${iso[2]}-${iso[3]}T00:00:00Z`;
    const parsed = Date.parse(normalized);
    return Number.isNaN(parsed) ? null : parsed;
  }

  if (formats && formats.length > 0) {
    for (const fmt of formats) {
      const ms = parseDateWithFormat(s, fmt);
      if (ms !== null) return ms;
    }
  }
  return null;
}

export function parseBooleanValue(raw: string): boolean | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;
  return null;
}

function normalizeTextValue(raw: string, rule?: TableColumnRule): string {
  let out = raw;
  if (rule?.trim) out = out.trim();
  if (rule?.regexNormalize && rule.regexNormalize.pattern) {
    try {
      const re = new RegExp(rule.regexNormalize.pattern, "g");
      out = out.replace(re, rule.regexNormalize.replacement);
    } catch {
      // Invalid regex pattern ignored safely.
    }
  }
  if (rule?.caseSensitive === false) {
    out = out.toLowerCase();
  }
  return out;
}

export interface CellCompareOutcome {
  change: CellChange;
  withinTolerance: boolean;
}

export function compareCells(
  leftRaw: string | undefined,
  rightRaw: string | undefined,
  type: TableColumnType,
  rule?: TableColumnRule
): CellCompareOutcome {
  const importance: ColumnImportance = rule?.importance ?? "important";
  if (importance === "ignore") {
    return { change: "equal", withinTolerance: false };
  }

  if (leftRaw === undefined && rightRaw === undefined) {
    return { change: "equal", withinTolerance: false };
  }
  if (leftRaw === undefined) {
    return {
      change: importance === "unimportant" ? "unimportant" : "right-only",
      withinTolerance: false,
    };
  }
  if (rightRaw === undefined) {
    return {
      change: importance === "unimportant" ? "unimportant" : "left-only",
      withinTolerance: false,
    };
  }

  let equal = false;
  let withinTolerance = false;

  if (leftRaw === rightRaw) {
    equal = true;
  } else if (type === "number") {
    const allowGrouping = Boolean(rule?.allowGrouping);
    const lNum = parseNumberValue(leftRaw, allowGrouping);
    const rNum = parseNumberValue(rightRaw, allowGrouping);
    if (lNum !== null && rNum !== null) {
      if (Number.isNaN(lNum) && Number.isNaN(rNum)) {
        equal = true;
      } else if (lNum === rNum) {
        equal = true;
      } else if (
        Number.isFinite(lNum) &&
        Number.isFinite(rNum) &&
        typeof rule?.tolerance === "number" &&
        rule.tolerance >= 0 &&
        Math.abs(lNum - rNum) <= rule.tolerance
      ) {
        equal = true;
        withinTolerance = true;
      }
    } else {
      equal = normalizeTextValue(leftRaw, rule) === normalizeTextValue(rightRaw, rule);
    }
  } else if (type === "date") {
    const lMs = parseDateValue(leftRaw, rule?.dateFormats);
    const rMs = parseDateValue(rightRaw, rule?.dateFormats);
    if (lMs !== null && rMs !== null) {
      const tol = typeof rule?.tolerance === "number" && rule.tolerance >= 0 ? rule.tolerance : 0;
      const diff = Math.abs(lMs - rMs);
      if (diff === 0) {
        equal = true;
      } else if (diff <= tol) {
        equal = true;
        withinTolerance = true;
      }
    } else {
      equal = normalizeTextValue(leftRaw, rule) === normalizeTextValue(rightRaw, rule);
    }
  } else if (type === "boolean") {
    const lBool = parseBooleanValue(leftRaw);
    const rBool = parseBooleanValue(rightRaw);
    if (lBool !== null && rBool !== null) {
      equal = lBool === rBool;
    } else {
      equal = normalizeTextValue(leftRaw, rule) === normalizeTextValue(rightRaw, rule);
    }
  } else {
    equal = normalizeTextValue(leftRaw, rule) === normalizeTextValue(rightRaw, rule);
  }

  if (equal) {
    return { change: "equal", withinTolerance };
  }
  return {
    change: importance === "unimportant" ? "unimportant" : "modified",
    withinTolerance: false,
  };
}

/**
 * Compute inline substring/word diff segments for a modified text cell,
 * reusing `#9`'s `computeWordInlineDiff`.
 */
export function computeCellInlineDiff(
  left: string,
  right: string,
  maxChars = 4_000
): InlineDiff[] {
  if (left === right) return [];
  return computeWordInlineDiff(left, right, maxChars, "whitespace").segments;
}

/* ---------------- Column alignment ---------------- */

function lookupColumnRule(rules: TableRules, colKey: string, label: string): TableColumnRule | undefined {
  return (
    rules.columns[colKey] ??
    rules.columns[label] ??
    rules.columns[colKey.toLowerCase()] ??
    rules.columns[label.toLowerCase()]
  );
}

function resolveColumnType(
  left: TableColumn | undefined,
  right: TableColumn | undefined,
  rule?: TableColumnRule
): TableColumnType {
  if (rule?.type) return rule.type;
  if (left && right) {
    return left.type === right.type ? left.type : "text";
  }
  return left?.type ?? right?.type ?? "text";
}

export function alignColumns(
  leftCols: readonly TableColumn[],
  rightCols: readonly TableColumn[],
  rules: TableRules
): AlignedColumn[] {
  const mode = rules.alignColumns ?? "by-name";
  const caseSensitive = Boolean(rules.alignColumnsCaseSensitive);
  const norm = (s: string) => (caseSensitive ? s.trim() : s.trim().toLowerCase());

  const pairs: Array<{ left?: TableColumn; right?: TableColumn }> = [];

  if (mode === "by-index") {
    const maxLen = Math.max(leftCols.length, rightCols.length);
    for (let i = 0; i < maxLen; i++) {
      pairs.push({ left: leftCols[i], right: rightCols[i] });
    }
  } else if (mode === "custom" && rules.customColumnMap && rules.customColumnMap.length > 0) {
    const leftByKey = new Map(leftCols.map((c) => [c.key, c]));
    const rightByKey = new Map(rightCols.map((c) => [c.key, c]));
    const usedLeft = new Set<string>();
    const usedRight = new Set<string>();

    for (const m of rules.customColumnMap) {
      const l = m.leftKey ? leftByKey.get(m.leftKey) : undefined;
      const r = m.rightKey ? rightByKey.get(m.rightKey) : undefined;
      if (l) usedLeft.add(l.key);
      if (r) usedRight.add(r.key);
      if (l || r) pairs.push({ left: l, right: r });
    }
    for (const l of leftCols) {
      if (!usedLeft.has(l.key)) pairs.push({ left: l });
    }
    for (const r of rightCols) {
      if (!usedRight.has(r.key)) pairs.push({ right: r });
    }
  } else {
    // `by-name`: match headers (case-insensitively by default), keeping unmatched as left-only/right-only.
    const rightBuckets = new Map<string, TableColumn[]>();
    for (const r of rightCols) {
      const k = norm(r.label);
      const list = rightBuckets.get(k);
      if (list) list.push(r);
      else rightBuckets.set(k, [r]);
    }

    const usedRightIdx = new Set<number>();
    for (const l of leftCols) {
      const k = norm(l.label);
      const bucket = rightBuckets.get(k);
      const match = bucket?.shift();
      if (match) {
        usedRightIdx.add(match.index);
        pairs.push({ left: l, right: match });
      } else {
        pairs.push({ left: l });
      }
    }
    for (const r of rightCols) {
      if (!usedRightIdx.has(r.index)) {
        pairs.push({ right: r });
      }
    }
  }

  let aligned: AlignedColumn[] = pairs.map(({ left, right }) => {
    const key = left?.key ?? right?.key ?? "col";
    const label = left?.label ?? right?.label ?? key;
    const rule = lookupColumnRule(rules, key, label);
    const type = resolveColumnType(left, right, rule);
    const importance: ColumnImportance = rule?.importance ?? "important";
    let change: AlignedColumn["change"] = "equal";
    if (left && !right) change = "left-only";
    else if (!left && right) change = "right-only";
    else if (left && right && (left.label !== right.label || left.index !== right.index)) {
      change = "modified";
    }
    return { key, label, left, right, type, importance, change };
  });

  if (rules.columnOrder && rules.columnOrder.length > 0) {
    const rank = new Map<string, number>();
    rules.columnOrder.forEach((k, idx) => rank.set(norm(k), idx));
    aligned = [...aligned].sort((a, b) => {
      const ra = rank.get(norm(a.key)) ?? rank.get(norm(a.label)) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(norm(b.key)) ?? rank.get(norm(b.label)) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }

  return aligned;
}

/* ---------------- Natural key heuristic ---------------- */

const PREFERRED_KEY_NAME_RE =
  /^(?:id|uuid|guid|key|code|sku|slug|email|username|user_id|account_id|order_id|record_id|.*_id)$/i;

/**
 * Heuristic that detects natural unique key column(s) present on both sides
 * (e.g. `id`, `email`, `sku`) so users can opt in with one click.
 */
export function detectNaturalKeyColumns(
  columns: readonly AlignedColumn[],
  leftRows: readonly TableRow[],
  rightRows: readonly TableRow[]
): string[] {
  const sampleLimit = 5_000;
  if (leftRows.length === 0 || rightRows.length === 0) return [];
  if (leftRows.length > sampleLimit || rightRows.length > sampleLimit) {
    // Only check preferred key names on huge files for O(sample) speed.
    return columns
      .filter((c) => c.left && c.right && PREFERRED_KEY_NAME_RE.test(c.label))
      .slice(0, 1)
      .map((c) => c.key);
  }

  const candidates: Array<{ key: string; score: number }> = [];

  for (const col of columns) {
    if (!col.left || !col.right || col.importance === "ignore") continue;
    const lIdx = col.left.index;
    const rIdx = col.right.index;

    const lSet = new Set<string>();
    let lValid = true;
    for (let i = 0; i < leftRows.length; i++) {
      const v = (leftRows[i].cells[lIdx] ?? "").trim();
      if (!v || lSet.has(v)) {
        lValid = false;
        break;
      }
      lSet.add(v);
    }
    if (!lValid) continue;

    const rSet = new Set<string>();
    let rValid = true;
    let overlap = 0;
    for (let i = 0; i < rightRows.length; i++) {
      const v = (rightRows[i].cells[rIdx] ?? "").trim();
      if (!v || rSet.has(v)) {
        rValid = false;
        break;
      }
      rSet.add(v);
      if (lSet.has(v)) overlap++;
    }
    if (!rValid) continue;

    const overlapRatio = overlap / Math.max(1, Math.min(lSet.size, rSet.size));
    if (overlapRatio < 0.2 && Math.min(lSet.size, rSet.size) > 2) continue;

    let score = overlapRatio * 50;
    if (PREFERRED_KEY_NAME_RE.test(col.label)) score += 100;
    if (col.left.index === 0) score += 15;
    candidates.push({ key: col.key, score });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.length > 0 ? [candidates[0].key] : [];
}

/* ---------------- Row alignment & diffing ---------------- */

function isRowEmpty(row: TableRow): boolean {
  for (let i = 0; i < row.cells.length; i++) {
    if (row.cells[i].trim().length > 0) return false;
  }
  return true;
}

function buildCompositeKey(
  row: TableRow,
  colIndices: readonly number[],
  caseSensitive = true
): string {
  if (colIndices.length === 1) {
    const v = (row.cells[colIndices[0]] ?? "").trim();
    return caseSensitive ? v : v.toLowerCase();
  }
  const parts = new Array<string>(colIndices.length);
  for (let i = 0; i < colIndices.length; i++) {
    const v = (row.cells[colIndices[i]] ?? "").trim();
    parts[i] = caseSensitive ? v : v.toLowerCase();
  }
  return parts.join(KEY_SEP);
}

function buildFullRowKey(
  row: TableRow,
  columns: readonly AlignedColumn[],
  side: "left" | "right"
): string {
  const parts: string[] = [];
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    if (col.importance === "ignore") continue;
    const idx = side === "left" ? col.left?.index : col.right?.index;
    parts.push(idx !== undefined ? row.cells[idx] ?? "" : "");
  }
  return parts.join(KEY_SEP);
}

function disambiguateKeys(rawKeys: readonly string[]): {
  uniqueKeys: string[];
  duplicates: DuplicateKeyReport[];
} {
  const counts = new Map<string, number>();
  const uniqueKeys = new Array<string>(rawKeys.length);

  for (let i = 0; i < rawKeys.length; i++) {
    const k = rawKeys[i];
    const n = (counts.get(k) ?? 0) + 1;
    counts.set(k, n);
    uniqueKeys[i] = n === 1 ? k : `${k}#${n}`;
  }

  const duplicates: DuplicateKeyReport[] = [];
  for (const [key, count] of counts) {
    if (count > 1) {
      duplicates.push({ key: key || "(empty)", count });
    }
  }
  return { uniqueKeys, duplicates };
}

function buildDiffRow(
  leftRow: TableRow | undefined,
  rightRow: TableRow | undefined,
  columns: readonly AlignedColumn[],
  colRules: ReadonlyArray<TableColumnRule | undefined>,
  rowKey?: string
): {
  row: TableDiffRow;
  cellsChanged: number;
  unimportantCells: number;
  withinToleranceCells: number;
} {
  const colCount = columns.length;
  const cells = new Array<CellChange>(colCount);
  let withinTol: boolean[] | undefined;
  let hasModified = false;
  let cellsChanged = 0;
  let unimportantCells = 0;
  let withinToleranceCells = 0;

  if (!leftRow && rightRow) {
    for (let c = 0; c < colCount; c++) {
      const col = columns[c];
      if (col.importance === "ignore") {
        cells[c] = "equal";
      } else if (col.right !== undefined) {
        cells[c] = col.importance === "unimportant" ? "unimportant" : "right-only";
        if (col.importance === "unimportant") unimportantCells++;
      } else {
        cells[c] = "equal";
      }
    }
    return {
      row: { kind: "right-only", right: rightRow, cells, ...(rowKey !== undefined ? { rowKey } : {}) },
      cellsChanged,
      unimportantCells,
      withinToleranceCells,
    };
  }

  if (leftRow && !rightRow) {
    for (let c = 0; c < colCount; c++) {
      const col = columns[c];
      if (col.importance === "ignore") {
        cells[c] = "equal";
      } else if (col.left !== undefined) {
        cells[c] = col.importance === "unimportant" ? "unimportant" : "left-only";
        if (col.importance === "unimportant") unimportantCells++;
      } else {
        cells[c] = "equal";
      }
    }
    return {
      row: { kind: "left-only", left: leftRow, cells, ...(rowKey !== undefined ? { rowKey } : {}) },
      cellsChanged,
      unimportantCells,
      withinToleranceCells,
    };
  }

  for (let c = 0; c < colCount; c++) {
    const col = columns[c];
    const lVal = col.left !== undefined ? leftRow!.cells[col.left.index] ?? "" : undefined;
    const rVal = col.right !== undefined ? rightRow!.cells[col.right.index] ?? "" : undefined;
    const outcome = compareCells(lVal, rVal, col.type, colRules[c]);
    cells[c] = outcome.change;
    if (outcome.withinTolerance) {
      withinTol ??= new Array<boolean>(colCount).fill(false);
      withinTol[c] = true;
      withinToleranceCells++;
    }
    if (outcome.change === "modified" || outcome.change === "left-only" || outcome.change === "right-only") {
      hasModified = true;
      cellsChanged++;
    } else if (outcome.change === "unimportant") {
      unimportantCells++;
    }
  }

  return {
    row: {
      kind: hasModified ? "modified" : "equal",
      left: leftRow,
      right: rightRow,
      cells,
      ...(withinTol ? { withinTolerance: withinTol } : {}),
      ...(rowKey !== undefined ? { rowKey } : {}),
    },
    cellsChanged,
    unimportantCells,
    withinToleranceCells,
  };
}

export function buildTableSummary(
  columns: readonly AlignedColumn[],
  rows: readonly TableDiffRow[],
  stats: TableDiffStats
): TableSchemaSummary {
  const columnsAdded = columns.filter((c) => c.change === "right-only").map((c) => c.label);
  const columnsRemoved = columns.filter((c) => c.change === "left-only").map((c) => c.label);

  const changedPerCol = new Int32Array(columns.length);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (row.kind !== "modified") continue;
    for (let c = 0; c < columns.length; c++) {
      if (row.cells[c] === "modified") changedPerCol[c]++;
    }
  }

  const topChangedColumns: TableSchemaSummary["topChangedColumns"] = [];
  for (let c = 0; c < columns.length; c++) {
    if (changedPerCol[c] > 0) {
      topChangedColumns.push({
        key: columns[c].key,
        label: columns[c].label,
        count: changedPerCol[c],
      });
    }
  }
  topChangedColumns.sort((a, b) => b.count - a.count);

  const parts: string[] = [];
  if (stats.rightOnly > 0) {
    parts.push(`${stats.rightOnly} row${stats.rightOnly === 1 ? "" : "s"} added`);
  }
  if (stats.leftOnly > 0) {
    parts.push(`${stats.leftOnly} row${stats.leftOnly === 1 ? "" : "s"} removed`);
  }
  if (topChangedColumns.length > 0) {
    const top = topChangedColumns.slice(0, 2);
    for (const tc of top) {
      parts.push(`${tc.count} ${tc.label} changed`);
    }
    if (topChangedColumns.length > 2) {
      parts.push(`+${topChangedColumns.length - 2} more columns`);
    }
  } else if (stats.modified > 0) {
    parts.push(`${stats.modified} row${stats.modified === 1 ? "" : "s"} modified`);
  }
  if (columnsAdded.length > 0) {
    parts.push(`${columnsAdded.length} column${columnsAdded.length === 1 ? "" : "s"} added`);
  }
  if (columnsRemoved.length > 0) {
    parts.push(`${columnsRemoved.length} column${columnsRemoved.length === 1 ? "" : "s"} removed`);
  }

  return {
    summaryText: parts.length > 0 ? parts.join(", ") : "Tables are identical",
    rowsAdded: stats.rightOnly,
    rowsRemoved: stats.leftOnly,
    rowsModified: stats.modified,
    columnsAdded,
    columnsRemoved,
    topChangedColumns: topChangedColumns.slice(0, 5),
  };
}

export interface DiffTablesHooks {
  checkCancelled?: () => void;
  onProgress?: (done: number, total: number, phase: string) => void;
  timeoutMs?: number;
}

/**
 * Compare two `TableDocument`s synchronously (for tests and small tables).
 */
export function diffTables(
  leftDoc: TableDocument,
  rightDoc: TableDocument,
  rulesInput?: Partial<TableRules>,
  hooks?: DiffTablesHooks
): TableDiffResult {
  const rules: TableRules = { ...DEFAULT_TABLE_RULES, ...rulesInput };
  const warnings: string[] = [...leftDoc.warnings, ...rightDoc.warnings];
  const columns = alignColumns(leftDoc.columns, rightDoc.columns, rules);
  const colRules = columns.map((c) => lookupColumnRule(rules, c.key, c.label));

  let leftRows = rules.ignoreEmptyRows ? leftDoc.rows.filter((r) => !isRowEmpty(r)) : leftDoc.rows;
  let rightRows = rules.ignoreEmptyRows ? rightDoc.rows.filter((r) => !isRowEmpty(r)) : rightDoc.rows;

  const suggestedKeyColumns = detectNaturalKeyColumns(columns, leftRows, rightRows);

  // Resolve key column indices on both sides.
  const activeKeyCols: Array<{ leftIdx: number; rightIdx: number; label: string }> = [];
  for (const keyName of rules.keyColumns) {
    const norm = keyName.trim().toLowerCase();
    const match = columns.find(
      (c) => c.key.toLowerCase() === norm || c.label.toLowerCase() === norm
    );
    if (match && match.left && match.right) {
      activeKeyCols.push({ leftIdx: match.left.index, rightIdx: match.right.index, label: match.label });
    } else if (match) {
      warnings.push(`Key column "${match.label}" exists on only one side and was skipped.`);
    }
  }

  let duplicateLeft: DuplicateKeyReport[] = [];
  let duplicateRight: DuplicateKeyReport[] = [];
  let sortedByKeys = false;
  let degraded = false;

  const diffRows: TableDiffRow[] = [];
  const stats: TableDiffStats = {
    equal: 0,
    modified: 0,
    leftOnly: 0,
    rightOnly: 0,
    cellsChanged: 0,
    unimportantCells: 0,
    withinToleranceCells: 0,
  };

  const pushPair = (lRow: TableRow | undefined, rRow: TableRow | undefined, rowKey?: string) => {
    const built = buildDiffRow(lRow, rRow, columns, colRules, rowKey);
    diffRows.push(built.row);
    if (built.row.kind === "equal") stats.equal++;
    else if (built.row.kind === "modified") stats.modified++;
    else if (built.row.kind === "left-only") stats.leftOnly++;
    else stats.rightOnly++;
    stats.cellsChanged += built.cellsChanged;
    stats.unimportantCells += built.unimportantCells;
    stats.withinToleranceCells += built.withinToleranceCells;
  };

  const hasKeyColumns = activeKeyCols.length > 0;
  const effectiveAlignment =
    hasKeyColumns && rules.rowAlignment === "position" ? "patience" : rules.rowAlignment;

  if (effectiveAlignment === "position" && !hasKeyColumns) {
    const maxLen = Math.max(leftRows.length, rightRows.length);
    for (let i = 0; i < maxLen; i++) {
      if ((i & 4095) === 0) {
        hooks?.checkCancelled?.();
        hooks?.onProgress?.(i, Math.max(1, maxLen), "comparing");
      }
      pushPair(leftRows[i], rightRows[i]);
    }
  } else {
    const leftKeyIndices = activeKeyCols.map((k) => k.leftIdx);
    const rightKeyIndices = activeKeyCols.map((k) => k.rightIdx);

    if (rules.sortBeforeAlign && hasKeyColumns) {
      sortedByKeys = true;
      leftRows = [...leftRows].sort((a, b) =>
        buildCompositeKey(a, leftKeyIndices).localeCompare(buildCompositeKey(b, leftKeyIndices))
      );
      rightRows = [...rightRows].sort((a, b) =>
        buildCompositeKey(a, rightKeyIndices).localeCompare(buildCompositeKey(b, rightKeyIndices))
      );
    }

    const leftRawKeys = hasKeyColumns
      ? leftRows.map((r) => buildCompositeKey(r, leftKeyIndices))
      : leftRows.map((r) => buildFullRowKey(r, columns, "left"));
    const rightRawKeys = hasKeyColumns
      ? rightRows.map((r) => buildCompositeKey(r, rightKeyIndices))
      : rightRows.map((r) => buildFullRowKey(r, columns, "right"));

    let leftKeys: string[];
    let rightKeys: string[];
    if (hasKeyColumns) {
      const ld = disambiguateKeys(leftRawKeys);
      const rd = disambiguateKeys(rightRawKeys);
      leftKeys = ld.uniqueKeys;
      rightKeys = rd.uniqueKeys;
      duplicateLeft = ld.duplicates;
      duplicateRight = rd.duplicates;
      if (duplicateLeft.length > 0 || duplicateRight.length > 0) {
        warnings.push(
          `Duplicate key values detected (left: ${duplicateLeft.length}, right: ${duplicateRight.length}); disambiguated by occurrence order.`
        );
      }
    } else {
      leftKeys = leftRawKeys;
      rightKeys = rightRawKeys;
    }

    hooks?.checkCancelled?.();
    const ctx = createBudgetContext(hooks?.timeoutMs ?? DEFAULT_TABLE_TIMEOUT_MS);
    const ops =
      effectiveAlignment === "myers"
        ? diffMyersRange(leftKeys, 0, leftKeys.length, rightKeys, 0, rightKeys.length, ctx)
        : diffPatienceRange(leftKeys, 0, leftKeys.length, rightKeys, 0, rightKeys.length, ctx);
    degraded = ctx.degraded;
    if (degraded) {
      warnings.push("Row alignment reached time budget and fell back to coarse alignment.");
    }

    const totalOps = Math.max(1, ops.length);
    for (let oi = 0; oi < ops.length; oi++) {
      if ((oi & 255) === 0) {
        hooks?.checkCancelled?.();
        hooks?.onProgress?.(oi, totalOps, "aligning");
      }
      const op = ops[oi];
      if (op.type === "equal") {
        const len = op.leftEnd - op.leftStart;
        for (let k = 0; k < len; k++) {
          const li = op.leftStart + k;
          const ri = op.rightStart + k;
          pushPair(leftRows[li], rightRows[ri], hasKeyColumns ? leftKeys[li] : undefined);
        }
      } else if (op.type === "delete") {
        for (let li = op.leftStart; li < op.leftEnd; li++) {
          pushPair(leftRows[li], undefined, hasKeyColumns ? leftKeys[li] : undefined);
        }
      } else if (op.type === "insert") {
        for (let ri = op.rightStart; ri < op.rightEnd; ri++) {
          pushPair(undefined, rightRows[ri], hasKeyColumns ? rightKeys[ri] : undefined);
        }
      } else {
        // `replace`: when keyed, rows with different keys are separate left-only / right-only rows;
        // when keyless (full-row diff), pair up changed rows side-by-side.
        if (hasKeyColumns) {
          for (let li = op.leftStart; li < op.leftEnd; li++) {
            pushPair(leftRows[li], undefined, leftKeys[li]);
          }
          for (let ri = op.rightStart; ri < op.rightEnd; ri++) {
            pushPair(undefined, rightRows[ri], rightKeys[ri]);
          }
        } else {
          const lCount = op.leftEnd - op.leftStart;
          const rCount = op.rightEnd - op.rightStart;
          const paired = Math.min(lCount, rCount);
          for (let k = 0; k < paired; k++) {
            pushPair(leftRows[op.leftStart + k], rightRows[op.rightStart + k]);
          }
          for (let k = paired; k < lCount; k++) {
            pushPair(leftRows[op.leftStart + k], undefined);
          }
          for (let k = paired; k < rCount; k++) {
            pushPair(undefined, rightRows[op.rightStart + k]);
          }
        }
      }
    }
  }

  hooks?.onProgress?.(100, 100, "done");

  const summary = buildTableSummary(columns, diffRows, stats);

  return {
    columns,
    rows: diffRows,
    stats,
    leftMeta: extractDocumentMeta(leftDoc),
    rightMeta: extractDocumentMeta(rightDoc),
    duplicateKeys: { left: duplicateLeft, right: duplicateRight },
    suggestedKeyColumns,
    summary,
    sortedByKeys,
    degraded,
    warnings,
  };
}

/**
 * Cooperative async wrapper for worker execution so cancellation checks can
 * interleave cleanly on large inputs.
 */
export async function diffTablesAsync(
  leftDoc: TableDocument,
  rightDoc: TableDocument,
  rulesInput?: Partial<TableRules>,
  hooks?: DiffTablesHooks
): Promise<TableDiffResult> {
  hooks?.checkCancelled?.();
  // Yield once before heavy work so pending cancel messages flush.
  if (leftDoc.rows.length + rightDoc.rows.length >= YIELD_INTERVAL) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    hooks?.checkCancelled?.();
  }
  return diffTables(leftDoc, rightDoc, rulesInput, hooks);
}
