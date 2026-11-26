/**
 * Pure, worker-safe folder sorting engine (issue #19).
 *
 * - Click cycles asc -> desc -> default (name asc).
 * - Multi-key sort via Shift-click with deterministic priority.
 * - Directories-first option (default true).
 * - Locale-aware, numeric-aware stable comparator (`Intl.Collator` with `numeric: true`).
 * - Never mutates source `FolderEntry` or `children` arrays.
 * - Async chunked sort helper when sorting exceeds the 10 ms frame budget on 100k rows.
 */
import type { FolderEntry } from "@/types";
import { COLUMN_DEFINITION_MAP, isValidColumnId, type ColumnId } from "./columns";

export type SortDirection = "asc" | "desc";

export interface SortKeySpec {
  columnId: ColumnId;
  side?: "left" | "right";
  direction: SortDirection;
}

export interface FolderSortState {
  keys: SortKeySpec[];
  directoriesFirst: boolean;
}

export const DEFAULT_SORT_KEY: SortKeySpec = Object.freeze({
  columnId: "name",
  direction: "asc",
});

export const DEFAULT_FOLDER_SORT_STATE: FolderSortState = Object.freeze({
  keys: [DEFAULT_SORT_KEY],
  directoriesFirst: true,
});

const DEFAULT_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function createFolderCollator(locale?: string): Intl.Collator {
  if (!locale) return DEFAULT_COLLATOR;
  return new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
}

export function sanitizeFolderSortState(raw: unknown): FolderSortState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { keys: [{ ...DEFAULT_SORT_KEY }], directoriesFirst: true };
  }
  const r = raw as Record<string, unknown>;
  const directoriesFirst = typeof r.directoriesFirst === "boolean" ? r.directoriesFirst : true;
  const keys: SortKeySpec[] = [];
  if (Array.isArray(r.keys)) {
    for (const item of r.keys) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const k = item as Record<string, unknown>;
      if (!isValidColumnId(k.columnId)) continue;
      const direction: SortDirection = k.direction === "desc" ? "desc" : "asc";
      const side: "left" | "right" | undefined =
        k.side === "left" || k.side === "right" ? k.side : undefined;
      if (keys.some((existing) => existing.columnId === k.columnId && existing.side === side)) {
        continue;
      }
      keys.push({ columnId: k.columnId, ...(side ? { side } : {}), direction });
      if (keys.length >= 4) break;
    }
  }
  if (keys.length === 0) {
    keys.push({ ...DEFAULT_SORT_KEY });
  }
  return { keys, directoriesFirst };
}

function isSideSpecificColumn(id: ColumnId): boolean {
  return (
    id === "size" ||
    id === "modified" ||
    id === "crc32" ||
    id === "attributes" ||
    id === "mode" ||
    id === "owner" ||
    id === "group" ||
    id === "version"
  );
}

function sameSortTarget(a: SortKeySpec, columnId: ColumnId, side?: "left" | "right"): boolean {
  if (a.columnId !== columnId) return false;
  if (!isSideSpecificColumn(columnId)) return true;
  return (a.side ?? "left") === (side ?? "left");
}

/**
 * Compute next sort state on header click:
 * - Normal click: cycles asc -> desc -> default (name asc).
 * - Shift-click: adds/cycles multi-key sort (asc -> desc -> remove).
 */
export function cycleSortState(
  current: FolderSortState,
  columnId: ColumnId,
  side: "left" | "right" | undefined,
  shiftKey: boolean
): FolderSortState {
  const effectiveSide = isSideSpecificColumn(columnId) ? (side ?? "left") : undefined;

  if (!shiftKey) {
    const isSingleSame =
      current.keys.length === 1 && sameSortTarget(current.keys[0], columnId, effectiveSide);
    if (!isSingleSame) {
      return {
        ...current,
        keys: [
          {
            columnId,
            ...(effectiveSide ? { side: effectiveSide } : {}),
            direction: "asc",
          },
        ],
      };
    }
    const existing = current.keys[0];
    if (existing.direction === "asc") {
      return {
        ...current,
        keys: [
          {
            columnId,
            ...(effectiveSide ? { side: effectiveSide } : {}),
            direction: "desc",
          },
        ],
      };
    }
    // desc -> default (name asc)
    return {
      ...current,
      keys: [{ columnId: "name", direction: "asc" }],
    };
  }

  // Multi-key Shift-click
  const idx = current.keys.findIndex((k) => sameSortTarget(k, columnId, effectiveSide));
  const nextKeys = current.keys.map((k) => ({ ...k }));
  if (idx < 0) {
    nextKeys.push({
      columnId,
      ...(effectiveSide ? { side: effectiveSide } : {}),
      direction: "asc",
    });
  } else if (nextKeys[idx].direction === "asc") {
    nextKeys[idx].direction = "desc";
  } else {
    nextKeys.splice(idx, 1);
  }
  if (nextKeys.length === 0) {
    nextKeys.push({ columnId: "name", direction: "asc" });
  }
  return { ...current, keys: nextKeys };
}

function compareValues(
  va: string | number | null,
  vb: string | number | null,
  collator: Intl.Collator
): number {
  if (va === vb) return 0;
  // Null / missing values always sort after populated values in ascending order.
  if (va === null) return 1;
  if (vb === null) return -1;
  if (typeof va === "number" && typeof vb === "number") {
    return va < vb ? -1 : va > vb ? 1 : 0;
  }
  return collator.compare(String(va), String(vb));
}

/**
 * Pure comparator for two `FolderEntry` siblings under `sortState`.
 */
export function compareFolderEntries(
  a: FolderEntry,
  b: FolderEntry,
  sortState: FolderSortState,
  collator: Intl.Collator = DEFAULT_COLLATOR
): number {
  if (sortState.directoriesFirst && a.is_directory !== b.is_directory) {
    return a.is_directory ? -1 : 1;
  }

  const keys = sortState.keys.length > 0 ? sortState.keys : [DEFAULT_SORT_KEY];
  for (let i = 0; i < keys.length; i++) {
    const spec = keys[i];
    const def = COLUMN_DEFINITION_MAP[spec.columnId];
    if (!def || !def.sortable) continue;
    const side = spec.side ?? "left";
    const va = def.accessor(a, side);
    const vb = def.accessor(b, side);
    // Keep missing values at the bottom even in descending sort for numeric/nullable columns.
    if (va === null && vb === null) continue;
    if (va === null) return 1;
    if (vb === null) return -1;
    const cmp = compareValues(va, vb, collator);
    if (cmp !== 0) {
      return spec.direction === "asc" ? cmp : -cmp;
    }
  }

  // Deterministic tie-breaker by name (locale/numeric), then relative_path.
  const nameCmp = collator.compare(a.name, b.name);
  if (nameCmp !== 0) return nameCmp;
  return a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0;
}

/**
 * Return a new sorted array of sibling entries WITHOUT mutating the input array.
 */
export function sortFolderEntriesImmutable(
  entries: readonly FolderEntry[],
  sortState: FolderSortState,
  collator: Intl.Collator = DEFAULT_COLLATOR
): FolderEntry[] {
  if (entries.length <= 1) return entries.slice();
  return entries.slice().sort((a, b) => compareFolderEntries(a, b, sortState, collator));
}

/**
 * Sort a flat list of entries asynchronously with time-sliced yielding when sorting
 * large sibling lists (> 5,000 items) so typing is never blocked past a frame budget.
 * Never mutates the source array.
 */
export async function sortFolderEntriesAsync(
  entries: readonly FolderEntry[],
  sortState: FolderSortState,
  opts?: { collator?: Intl.Collator; signal?: AbortSignal; frameBudgetMs?: number }
): Promise<FolderEntry[]> {
  const collator = opts?.collator ?? DEFAULT_COLLATOR;
  if (entries.length <= 5_000) {
    return sortFolderEntriesImmutable(entries, sortState, collator);
  }

  // Bottom-up merge sort yielding between runs when exceeding `frameBudgetMs` (default 8 ms).
  const budgetMs = opts?.frameBudgetMs ?? 8;
  const n = entries.length;
  let src = entries.slice();
  let dst = new Array<FolderEntry>(n);
  let lastYield = Date.now();

  const maybeYield = async () => {
    if (opts?.signal?.aborted) throw new Error("Sort cancelled");
    if (Date.now() - lastYield >= budgetMs) {
      await new Promise<void>((r) => setTimeout(r, 0));
      lastYield = Date.now();
      if (opts?.signal?.aborted) throw new Error("Sort cancelled");
    }
  };

  // Pre-sort small runs of 64 synchronously for fast constant factors.
  const RUN = 64;
  for (let start = 0; start < n; start += RUN) {
    const end = Math.min(n, start + RUN);
    const slice = src.slice(start, end);
    slice.sort((a, b) => compareFolderEntries(a, b, sortState, collator));
    for (let k = 0; k < slice.length; k++) src[start + k] = slice[k];
    if ((start & 2047) === 0) await maybeYield();
  }

  for (let width = RUN; width < n; width *= 2) {
    for (let left = 0; left < n; left += 2 * width) {
      const mid = Math.min(left + width, n);
      const right = Math.min(left + 2 * width, n);
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        if (compareFolderEntries(src[i], src[j], sortState, collator) <= 0) {
          dst[k++] = src[i++];
        } else {
          dst[k++] = src[j++];
        }
      }
      while (i < mid) dst[k++] = src[i++];
      while (j < right) dst[k++] = src[j++];
      await maybeYield();
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }

  return src;
}
