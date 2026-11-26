/**
 * Non-mutating display projection (display mode, per-column filters, sort,
 * and cross-cell search) over a `TableDiffResult`.
 *
 * Filters and sorting affect displayed row indices only — they never mutate
 * `TableDiffResult` or its diff stats.
 */
import { parseNumberValue } from "./compare";
import type {
  AlignedColumn,
  ColumnFilter,
  TableDiffResult,
  TableDiffRow,
  TableDisplayMode,
  TableSearchMatch,
  TableSortSpec,
} from "./types";

function getCellDisplayValue(row: TableDiffRow, col: AlignedColumn): { left: string; right: string } {
  const left = row.left && col.left ? row.left.cells[col.left.index] ?? "" : "";
  const right = row.right && col.right ? row.right.cells[col.right.index] ?? "" : "";
  return { left, right };
}

function matchesColumnFilter(
  value: string,
  filter: ColumnFilter,
  compiledRegex: RegExp | null
): boolean {
  const q = filter.value.trim();
  if (filter.operator === "range") {
    const minStr = q;
    const maxStr = (filter.max ?? "").trim();
    if (!minStr && !maxStr) return true;
    // Support compact syntax like `10..50`, `>=10`, `<=50`, `>10`, `<50` in `value`.
    const n = parseNumberValue(value, true);
    if (n === null || Number.isNaN(n)) return false;

    if (!maxStr && minStr.includes("..")) {
      const [loS, hiS] = minStr.split("..");
      const lo = loS.trim() ? parseNumberValue(loS, true) : null;
      const hi = hiS.trim() ? parseNumberValue(hiS, true) : null;
      if (lo !== null && n < lo) return false;
      if (hi !== null && n > hi) return false;
      return true;
    }
    if (!maxStr && /^>=/.test(minStr)) {
      const lo = parseNumberValue(minStr.slice(2), true);
      return lo === null ? true : n >= lo;
    }
    if (!maxStr && /^<=/.test(minStr)) {
      const hi = parseNumberValue(minStr.slice(2), true);
      return hi === null ? true : n <= hi;
    }
    if (!maxStr && /^>/.test(minStr)) {
      const lo = parseNumberValue(minStr.slice(1), true);
      return lo === null ? true : n > lo;
    }
    if (!maxStr && /^</.test(minStr)) {
      const hi = parseNumberValue(minStr.slice(1), true);
      return hi === null ? true : n < hi;
    }
    const lo = minStr ? parseNumberValue(minStr, true) : null;
    const hi = maxStr ? parseNumberValue(maxStr, true) : null;
    if (lo !== null && n < lo) return false;
    if (hi !== null && n > hi) return false;
    return true;
  }

  if (!q) return true;
  if (filter.operator === "equals") {
    return value.toLowerCase() === q.toLowerCase();
  }
  if (filter.operator === "regex") {
    return compiledRegex ? compiledRegex.test(value) : false;
  }
  // default: contains (case-insensitive)
  return value.toLowerCase().includes(q.toLowerCase());
}

export interface ProjectTableRowsOptions {
  displayMode: TableDisplayMode;
  columnFilters: Record<number, ColumnFilter>;
  sort: TableSortSpec | null;
  hideUnimportant?: boolean;
}

/**
 * Compute visible row indices into `result.rows` without mutating `result`.
 */
export function projectTableRowIndices(
  result: TableDiffResult,
  options: ProjectTableRowsOptions
): number[] {
  const { displayMode, columnFilters, sort } = options;
  const activeFilters: Array<{
    colIndex: number;
    col: AlignedColumn;
    filter: ColumnFilter;
    regex: RegExp | null;
  }> = [];

  for (const [k, filter] of Object.entries(columnFilters)) {
    const colIndex = Number(k);
    const col = result.columns[colIndex];
    if (!col) continue;
    const hasVal = filter.value.trim().length > 0 || (filter.max ?? "").trim().length > 0;
    if (!hasVal) continue;
    let regex: RegExp | null = null;
    if (filter.operator === "regex") {
      try {
        regex = new RegExp(filter.value, "i");
      } catch {
        regex = null;
      }
    }
    activeFilters.push({ colIndex, col, filter, regex });
  }

  const indices: number[] = [];
  const rows = result.rows;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (displayMode === "diffs" && row.kind === "equal") continue;
    if (displayMode === "equal" && row.kind !== "equal") continue;

    let passes = true;
    for (let f = 0; f < activeFilters.length; f++) {
      const af = activeFilters[f];
      const { left, right } = getCellDisplayValue(row, af.col);
      const lMatch = row.left && af.col.left ? matchesColumnFilter(left, af.filter, af.regex) : false;
      const rMatch = row.right && af.col.right ? matchesColumnFilter(right, af.filter, af.regex) : false;
      if (!lMatch && !rMatch) {
        passes = false;
        break;
      }
    }
    if (passes) indices.push(i);
  }

  if (sort && sort.colIndex >= 0 && sort.colIndex < result.columns.length) {
    const col = result.columns[sort.colIndex];
    const dir = sort.direction === "asc" ? 1 : -1;
    const isNum = col.type === "number";

    const keyFor = (rowIdx: number): string => {
      const row = rows[rowIdx];
      if (row.left && col.left) return row.left.cells[col.left.index] ?? "";
      if (row.right && col.right) return row.right.cells[col.right.index] ?? "";
      return "";
    };

    indices.sort((ia, ib) => {
      const a = keyFor(ia);
      const b = keyFor(ib);
      if (isNum) {
        const na = parseNumberValue(a, true);
        const nb = parseNumberValue(b, true);
        if (na !== null && nb !== null && !Number.isNaN(na) && !Number.isNaN(nb)) {
          return (na - nb) * dir;
        }
      }
      return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }) * dir;
    });
  }

  return indices;
}

export interface TableSearchOptions {
  query: string;
  caseSensitive?: boolean;
  regex?: boolean;
  maxMatches?: number;
}

/**
 * Search across visible cells without mutating the document.
 */
export function searchTableCells(
  result: TableDiffResult,
  visibleRowIndices: readonly number[],
  visibleColIndices: readonly number[],
  options: TableSearchOptions
): { matches: TableSearchMatch[]; truncated: boolean; error?: string } {
  const q = options.query;
  if (!q) return { matches: [], truncated: false };

  const maxMatches = options.maxMatches ?? 5_000;
  let re: RegExp | null = null;
  if (options.regex) {
    try {
      re = new RegExp(q, options.caseSensitive ? "" : "i");
    } catch (err) {
      return {
        matches: [],
        truncated: false,
        error: err instanceof Error ? err.message : "Invalid regex",
      };
    }
  }
  const needle = options.caseSensitive ? q : q.toLowerCase();

  const matches: TableSearchMatch[] = [];
  let truncated = false;

  const testStr = (s: string): boolean => {
    if (!s) return false;
    if (re) return re.test(s);
    return options.caseSensitive ? s.includes(needle) : s.toLowerCase().includes(needle);
  };

  for (let vi = 0; vi < visibleRowIndices.length; vi++) {
    const diffRowIndex = visibleRowIndices[vi];
    const row = result.rows[diffRowIndex];
    for (let ci = 0; ci < visibleColIndices.length; ci++) {
      const colIndex = visibleColIndices[ci];
      const col = result.columns[colIndex];
      const lHit = row.left && col.left ? testStr(row.left.cells[col.left.index] ?? "") : false;
      const rHit = row.right && col.right ? testStr(row.right.cells[col.right.index] ?? "") : false;
      if (lHit || rHit) {
        matches.push({
          viewRowIndex: vi,
          diffRowIndex,
          colIndex,
          side: lHit && rHit ? "both" : lHit ? "left" : "right",
        });
        if (matches.length >= maxMatches) {
          truncated = true;
          return { matches, truncated };
        }
      }
    }
  }

  return { matches, truncated };
}
