/**
 * Pure, worker-safe virtualized folder tree view-model (issue #19).
 *
 * Key performance guarantees:
 * - Never mutates the source `FolderEntry` tree or `children` arrays.
 * - Flattens ONLY expanded nodes; unexpanded subtrees are never walked during flatten.
 * - Children of each directory are sorted lazily on demand and cached per tree index.
 * - `applyExpansionDelta` performs O(children) expansion and O(visible descendants) collapse
 *   instead of O(tree) re-flattening.
 * - Preserves `unknown` and `error` rows when `displayFilter === "diffs"`.
 */
import type { EntryStatus, FolderDisplayFilter, FolderEntry } from "@/types";
import type { FilterEvaluationResult } from "./filters";
import {
  createFolderCollator,
  sortFolderEntriesImmutable,
  type FolderSortState,
} from "./sort";

export interface FolderTreeFilter {
  displayFilter: FolderDisplayFilter;
  statusFilter: EntryStatus | null;
  excludedPaths: ReadonlySet<string>;
  /** Session-level "Mark Ignored" paths (distinct from .gitignore and exclude filters). */
  ignoredPaths?: ReadonlySet<string>;
  /** When false (default), session-ignored rows are hidden; when true, shown with distinct styling. */
  showIgnored?: boolean;
  /** Optional rich filter evaluation result (issue #21). Overrides legacy displayFilter when set. */
  evaluation?: FilterEvaluationResult;
  /** When true, entries excluded by `evaluation` are still rendered marked `suppressed: true`. */
  showSuppressed?: boolean;
}

export interface FolderFlatRow {
  /** Stable unique row key (`entry.relative_path`). */
  key: string;
  entry: FolderEntry;
  depth: number;
  parentPath: string | null;
  /** 1-based position within parent for `aria-posinset`. */
  posInSet: number;
  /** Sibling count within parent for `aria-setsize`. */
  setSize: number;
  /** Total visible direct children count (for directory indicator). */
  childCount: number;
  /** True when the row is excluded by active filters and shown only because `showSuppressed` is on. */
  suppressed?: boolean;
  /** Human-readable reason explaining why the row is suppressed. */
  suppressedReason?: string;
}

export interface FolderTreeIndex {
  readonly rootEntries: readonly FolderEntry[];
  readonly filter: FolderTreeFilter;
  readonly sortState: FolderSortState;
  readonly collator: Intl.Collator;
  /** Lookup source entry by relative_path. */
  readonly entryByPath: ReadonlyMap<string, FolderEntry>;
  /** Parent path for any node (null for root entries). */
  readonly parentByPath: ReadonlyMap<string, string | null>;
  /** Lazily computed filtered + sorted children cache keyed by directory path ("" for root). */
  readonly sortedChildrenCache: Map<string, FolderEntry[]>;
  /** Cached visibility check per directory path when filtering is active. */
  readonly visibleMatchCache: Map<string, boolean>;
}

function isExcludedPath(relPath: string, excluded: ReadonlySet<string>): boolean {
  if (excluded.size === 0) return false;
  if (excluded.has(relPath)) return true;
  for (const ex of excluded) {
    if (relPath.startsWith(ex + "/")) return true;
  }
  return false;
}

/**
 * Returns true if an entry directly matches the active display/status filter.
 * Note: `unknown` and `error` rows are NEVER hidden by the `"diffs"` filter.
 */
export function entryMatchesTreeFilter(
  entry: FolderEntry,
  filter: FolderTreeFilter
): boolean {
  if (isExcludedPath(entry.relative_path, filter.excludedPaths)) return false;
  if (
    !filter.showIgnored &&
    filter.ignoredPaths &&
    filter.ignoredPaths.size > 0 &&
    isExcludedPath(entry.relative_path, filter.ignoredPaths)
  ) {
    return false;
  }

  if (filter.statusFilter !== null) {
    return entry.status === filter.statusFilter;
  }

  switch (filter.displayFilter) {
    case "diffs":
      return entry.status !== "equal" && entry.status !== "folder_equal";
    case "left":
      return entry.status === "left_only" || entry.status === "folder_left_only";
    case "right":
      return entry.status === "right_only" || entry.status === "folder_right_only";
    default:
      return true;
  }
}

function hidesSessionIgnored(filter: FolderTreeFilter): boolean {
  return !filter.showIgnored && Boolean(filter.ignoredPaths && filter.ignoredPaths.size > 0);
}

function hasActiveFilter(filter: FolderTreeFilter): boolean {
  if (filter.evaluation) {
    return !filter.showSuppressed || hidesSessionIgnored(filter);
  }
  return (
    filter.statusFilter !== null ||
    filter.displayFilter !== "all" ||
    filter.excludedPaths.size > 0 ||
    (!filter.showIgnored && Boolean(filter.ignoredPaths && filter.ignoredPaths.size > 0))
  );
}

/**
 * Determine whether `entry` (or any descendant if directory) passes `filter`, memoized per path.
 */
function entryShouldBeVisible(index: FolderTreeIndex, entry: FolderEntry): boolean {
  if (index.filter.evaluation) {
    if (
      hidesSessionIgnored(index.filter) &&
      isExcludedPath(entry.relative_path, index.filter.ignoredPaths!)
    ) {
      return false;
    }
    if (index.filter.showSuppressed) return true;
    return (
      index.filter.evaluation.matchedPaths.has(entry.relative_path) ||
      index.filter.evaluation.ancestorPaths.has(entry.relative_path)
    );
  }
  if (!hasActiveFilter(index.filter)) return true;
  const cached = index.visibleMatchCache.get(entry.relative_path);
  if (cached !== undefined) return cached;

  if (isExcludedPath(entry.relative_path, index.filter.excludedPaths)) {
    index.visibleMatchCache.set(entry.relative_path, false);
    return false;
  }
  if (
    !index.filter.showIgnored &&
    index.filter.ignoredPaths &&
    index.filter.ignoredPaths.size > 0 &&
    isExcludedPath(entry.relative_path, index.filter.ignoredPaths)
  ) {
    index.visibleMatchCache.set(entry.relative_path, false);
    return false;
  }

  if (entryMatchesTreeFilter(entry, index.filter)) {
    index.visibleMatchCache.set(entry.relative_path, true);
    return true;
  }

  if (entry.is_directory) {
    for (let i = 0; i < entry.children.length; i++) {
      if (entryShouldBeVisible(index, entry.children[i])) {
        index.visibleMatchCache.set(entry.relative_path, true);
        return true;
      }
    }
  }

  index.visibleMatchCache.set(entry.relative_path, false);
  return false;
}

/**
 * Build a reusable tree index without sorting unexpanded subdirectories upfront.
 * Only builds lightweight parent/path maps; sorting is deferred per directory on expand.
 */
export function buildFolderTreeIndex(
  rootEntries: readonly FolderEntry[],
  filter: FolderTreeFilter,
  sortState: FolderSortState,
  locale?: string
): FolderTreeIndex {
  const entryByPath = new Map<string, FolderEntry>();
  const parentByPath = new Map<string, string | null>();

  const registerLevel = (entries: readonly FolderEntry[], parentPath: string | null) => {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      entryByPath.set(e.relative_path, e);
      parentByPath.set(e.relative_path, parentPath);
    }
  };
  registerLevel(rootEntries, null);

  return {
    rootEntries,
    filter,
    sortState,
    collator: createFolderCollator(locale),
    entryByPath,
    parentByPath,
    sortedChildrenCache: new Map(),
    visibleMatchCache: new Map(),
  };
}

function ensureChildrenRegistered(index: FolderTreeIndex, parent: FolderEntry): void {
  const map = index.entryByPath as Map<string, FolderEntry>;
  const parentMap = index.parentByPath as Map<string, string | null>;
  for (let i = 0; i < parent.children.length; i++) {
    const c = parent.children[i];
    if (!map.has(c.relative_path)) {
      map.set(c.relative_path, c);
      parentMap.set(c.relative_path, parent.relative_path);
    }
  }
}

/** Get filtered and sorted visible children for a directory path (`""` for root), lazily cached. */
export function getVisibleSortedChildren(
  index: FolderTreeIndex,
  dirPath: string
): FolderEntry[] {
  const cached = index.sortedChildrenCache.get(dirPath);
  if (cached) return cached;

  let rawChildren: readonly FolderEntry[];
  if (dirPath === "") {
    rawChildren = index.rootEntries;
  } else {
    const dirEntry = index.entryByPath.get(dirPath);
    if (!dirEntry || !dirEntry.is_directory) return [];
    ensureChildrenRegistered(index, dirEntry);
    rawChildren = dirEntry.children;
  }

  const filtered = hasActiveFilter(index.filter)
    ? rawChildren.filter((c) => entryShouldBeVisible(index, c))
    : rawChildren;

  const sorted = sortFolderEntriesImmutable(filtered, index.sortState, index.collator);
  index.sortedChildrenCache.set(dirPath, sorted);
  return sorted;
}

/**
 * Flatten only the currently expanded nodes in `index`.
 * Unexpanded folders are never descended into.
 */
export function flattenVisibleRows(
  index: FolderTreeIndex,
  expanded: ReadonlySet<string>
): FolderFlatRow[] {
  const out: FolderFlatRow[] = [];

  const appendChildren = (dirPath: string, depth: number) => {
    const children = getVisibleSortedChildren(index, dirPath);
    const parentPath = dirPath === "" ? null : dirPath;
    const setSize = children.length;
    const evalRes = index.filter.evaluation;
    const showSup = Boolean(index.filter.showSuppressed);

    for (let i = 0; i < setSize; i++) {
      const entry = children[i];
      const supReason =
        evalRes && showSup ? evalRes.suppressedReasons.get(entry.relative_path) : undefined;
      out.push({
        key: entry.relative_path,
        entry,
        depth,
        parentPath,
        posInSet: i + 1,
        setSize,
        childCount: entry.is_directory ? entry.children.length : 0,
        ...(supReason !== undefined ? { suppressed: true, suppressedReason: supReason } : {}),
      });
      if (entry.is_directory && expanded.has(entry.relative_path)) {
        appendChildren(entry.relative_path, depth + 1);
      }
    }
  };

  appendChildren("", 0);
  return out;
}

/**
 * Incrementally expand or collapse a single folder in an existing flattened row list.
 *
 * - Expanding a collapsed folder with K children is O(K + rows.length copy) and ONLY
 *   touches that folder's subtree (never walks unrelated parts of the tree).
 * - Collapsing removes only the contiguous descendant slice right after the folder row.
 */
export function applyExpansionDelta(
  currentRows: readonly FolderFlatRow[],
  index: FolderTreeIndex,
  folderPath: string,
  expanding: boolean,
  expandedAfterToggle: ReadonlySet<string>
): FolderFlatRow[] {
  const folderIdx = currentRows.findIndex((r) => r.key === folderPath);
  if (folderIdx < 0) {
    return flattenVisibleRows(index, expandedAfterToggle);
  }
  const folderRow = currentRows[folderIdx];
  if (!folderRow.entry.is_directory) return currentRows.slice();

  if (!expanding) {
    // Find end of contiguous descendants with depth > folderRow.depth
    let endIdx = folderIdx + 1;
    while (endIdx < currentRows.length && currentRows[endIdx].depth > folderRow.depth) {
      endIdx++;
    }
    if (endIdx === folderIdx + 1) return currentRows.slice();
    const next = new Array<FolderFlatRow>(currentRows.length - (endIdx - folderIdx - 1));
    for (let i = 0; i <= folderIdx; i++) next[i] = currentRows[i];
    for (let i = endIdx, w = folderIdx + 1; i < currentRows.length; i++, w++) {
      next[w] = currentRows[i];
    }
    return next;
  }

  // Expanding: build ONLY the newly revealed rows under `folderPath`.
  const inserted: FolderFlatRow[] = [];
  const appendSubtree = (dirPath: string, depth: number) => {
    const children = getVisibleSortedChildren(index, dirPath);
    const setSize = children.length;
    const evalRes = index.filter.evaluation;
    const showSup = Boolean(index.filter.showSuppressed);
    for (let i = 0; i < setSize; i++) {
      const entry = children[i];
      const supReason =
        evalRes && showSup ? evalRes.suppressedReasons.get(entry.relative_path) : undefined;
      inserted.push({
        key: entry.relative_path,
        entry,
        depth,
        parentPath: dirPath,
        posInSet: i + 1,
        setSize,
        childCount: entry.is_directory ? entry.children.length : 0,
        ...(supReason !== undefined ? { suppressed: true, suppressedReason: supReason } : {}),
      });
      if (entry.is_directory && expandedAfterToggle.has(entry.relative_path)) {
        appendSubtree(entry.relative_path, depth + 1);
      }
    }
  };
  appendSubtree(folderPath, folderRow.depth + 1);
  if (inserted.length === 0) return currentRows.slice();

  const next = new Array<FolderFlatRow>(currentRows.length + inserted.length);
  for (let i = 0; i <= folderIdx; i++) next[i] = currentRows[i];
  for (let i = 0; i < inserted.length; i++) next[folderIdx + 1 + i] = inserted[i];
  for (let i = folderIdx + 1; i < currentRows.length; i++) {
    next[i + inserted.length] = currentRows[i];
  }
  return next;
}

/**
 * Prune expanded folder paths after a Refresh, keeping every path that still exists
 * as a directory in the refreshed tree.
 */
export function pruneExpandedPaths(
  expanded: ReadonlySet<string>,
  entries: readonly FolderEntry[]
): Set<string> {
  if (expanded.size === 0) return new Set();
  const existingDirs = new Set<string>();
  const stack: FolderEntry[] = [...entries];
  while (stack.length > 0) {
    const e = stack.pop()!;
    if (e.is_directory) {
      existingDirs.add(e.relative_path);
      for (let i = e.children.length - 1; i >= 0; i--) {
        if (e.children[i].is_directory) stack.push(e.children[i]);
      }
    }
  }
  const kept = new Set<string>();
  for (const p of expanded) {
    if (existingDirs.has(p)) kept.add(p);
  }
  return kept;
}

/** Return all ancestor directory paths for a relative path (e.g. "a/b/c.txt" -> ["a", "a/b"]). */
export function collectAncestorPaths(relativePath: string): string[] {
  const parts = relativePath.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
}
