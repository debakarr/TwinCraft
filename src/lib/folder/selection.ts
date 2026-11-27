/**
 * Pure, O(1)/O(k) multi-selection model and triage helpers for Folder Compare (#36).
 *
 * Design invariants:
 * - Keyed strictly by `relative_path`, never by row index, so sorting, filtering,
 *   expansion, and refresh never scramble selection.
 * - Never holds file contents.
 * - All single-row operations are O(1); range operations are O(k) when `pathToIndex`
 *   is provided, avoiding O(n) tree walks on 100k-entry folders.
 */
import type { FolderEntry } from "@/types";

export type SelectionMode = "replace" | "toggle" | "range" | "add-range";

export interface FolderSelection {
  /** Anchor for Shift+click / Shift+arrow ranges. */
  anchor: string | null;
  /** Keyboard cursor, independent of the selected set. */
  cursor: string | null;
  /** Relative paths, not row indexes. */
  selected: Set<string>;
  /** Last operation, for debugging and tests. */
  mode: SelectionMode;
}

export interface SelectionInput {
  path: string;
  index: number;
  visible: readonly string[];
  /** Optional O(1) path -> index lookup for 100k-row range selection. */
  pathToIndex?: ReadonlyMap<string, number>;
  mod: boolean;
  shift: boolean;
}

export interface SelectionStats {
  count: number;
  different: number;
  leftOnly: number;
  rightOnly: number;
  equal: number;
  other: number;
  totalBytes: number;
}

export function createEmptySelection(): FolderSelection {
  return {
    anchor: null,
    cursor: null,
    selected: new Set<string>(),
    mode: "replace",
  };
}

function indexOfPath(
  path: string | null,
  visible: readonly string[],
  pathToIndex?: ReadonlyMap<string, number>
): number {
  if (!path) return -1;
  if (pathToIndex) {
    const idx = pathToIndex.get(path);
    return idx !== undefined ? idx : -1;
  }
  return visible.indexOf(path);
}

function sliceRange(
  visible: readonly string[],
  fromIdx: number,
  toIdx: number,
  target: Set<string>
): void {
  const start = Math.max(0, Math.min(fromIdx, toIdx));
  const end = Math.min(visible.length - 1, Math.max(fromIdx, toIdx));
  for (let i = start; i <= end; i++) {
    target.add(visible[i]);
  }
}

/**
 * Apply a pointer click selection transition following file-manager semantics:
 * - Plain click: replace with `{path}`, set anchor & cursor.
 * - Mod+click: toggle `path`, keep anchor (or seed if null), move cursor.
 * - Shift+click: replace with contiguous range from anchor to `path`, keep anchor, move cursor.
 * - Mod+Shift+click: add contiguous range from anchor to `path` to existing selection.
 */
export function applySelectionClick(
  prev: FolderSelection,
  input: SelectionInput
): FolderSelection {
  const { path, index, visible, pathToIndex, mod, shift } = input;

  if (!mod && !shift) {
    return {
      anchor: path,
      cursor: path,
      selected: new Set([path]),
      mode: "replace",
    };
  }

  if (mod && !shift) {
    const next = new Set(prev.selected);
    if (next.has(path)) {
      next.delete(path);
    } else {
      next.add(path);
    }
    return {
      anchor: prev.anchor ?? path,
      cursor: path,
      selected: next,
      mode: "toggle",
    };
  }

  // Range (`!mod && shift`) or Add-Range (`mod && shift`)
  const targetIdx =
    index >= 0 && index < visible.length && visible[index] === path
      ? index
      : indexOfPath(path, visible, pathToIndex);

  let anchorPath = prev.anchor;
  let anchorIdx = indexOfPath(anchorPath, visible, pathToIndex);
  if (anchorIdx < 0 && prev.cursor) {
    const cursorIdx = indexOfPath(prev.cursor, visible, pathToIndex);
    if (cursorIdx >= 0) {
      anchorPath = prev.cursor;
      anchorIdx = cursorIdx;
    }
  }

  const next = mod ? new Set(prev.selected) : new Set<string>();
  if (anchorIdx >= 0 && targetIdx >= 0) {
    sliceRange(visible, anchorIdx, targetIdx, next);
    return {
      anchor: anchorPath,
      cursor: path,
      selected: next,
      mode: mod ? "add-range" : "range",
    };
  }

  next.add(path);
  return {
    anchor: anchorPath ?? path,
    cursor: path,
    selected: next,
    mode: mod ? "add-range" : "range",
  };
}

/**
 * Right-click rule:
 * - On an already-selected row: preserve the whole selection (move cursor to row).
 * - On an unselected row: replace selection with `{path}` before opening the menu.
 */
export function applyRightClickSelection(
  prev: FolderSelection,
  path: string
): FolderSelection {
  if (prev.selected.has(path)) {
    if (prev.cursor === path) return prev;
    return {
      ...prev,
      cursor: path,
    };
  }
  return {
    anchor: path,
    cursor: path,
    selected: new Set([path]),
    mode: "replace",
  };
}

/** Select all visible selectable rows (`Mod+A`). */
export function selectAllVisible(
  prev: FolderSelection,
  visible: readonly string[],
  isSelectable?: (path: string) => boolean
): FolderSelection {
  const next = new Set<string>();
  let first: string | null = null;
  for (let i = 0; i < visible.length; i++) {
    const p = visible[i];
    if (isSelectable && !isSelectable(p)) continue;
    if (first === null) first = p;
    next.add(p);
  }
  if (next.size === 0) {
    return {
      anchor: null,
      cursor: prev.cursor,
      selected: next,
      mode: "replace",
    };
  }
  return {
    anchor: prev.anchor ?? first,
    cursor: prev.cursor ?? first,
    selected: next,
    mode: "replace",
  };
}

/** Invert visible selection (`Mod+Shift+A`). */
export function invertVisibleSelection(
  prev: FolderSelection,
  visible: readonly string[],
  isSelectable?: (path: string) => boolean
): FolderSelection {
  const next = new Set<string>();
  let firstSelected: string | null = null;
  for (let i = 0; i < visible.length; i++) {
    const p = visible[i];
    if (isSelectable && !isSelectable(p)) continue;
    if (!prev.selected.has(p)) {
      if (firstSelected === null) firstSelected = p;
      next.add(p);
    }
  }
  return {
    anchor: prev.anchor ?? firstSelected,
    cursor: prev.cursor ?? firstSelected,
    selected: next,
    mode: "toggle",
  };
}

/** Clear selection (`Escape`), keeping cursor intact for roving keyboard navigation. */
export function clearSelection(prev: FolderSelection): FolderSelection {
  if (prev.selected.size === 0 && prev.anchor === null) return prev;
  return {
    anchor: null,
    cursor: prev.cursor,
    selected: new Set<string>(),
    mode: "replace",
  };
}

/** Move keyboard cursor to `targetPath`, replacing or extending range when `shift` is held. */
export function moveSelectionCursor(
  prev: FolderSelection,
  targetPath: string,
  targetIndex: number,
  visible: readonly string[],
  opts: {
    shift?: boolean;
    pathToIndex?: ReadonlyMap<string, number>;
  } = {}
): FolderSelection {
  if (!opts.shift) {
    return {
      anchor: targetPath,
      cursor: targetPath,
      selected: new Set([targetPath]),
      mode: "replace",
    };
  }
  return applySelectionClick(prev, {
    path: targetPath,
    index: targetIndex,
    visible,
    pathToIndex: opts.pathToIndex,
    mod: false,
    shift: true,
  });
}

/** `Space` toggles selection at cursor without moving; `Shift+Space` selects range from anchor. */
export function toggleSelectionAtCursor(
  prev: FolderSelection,
  path: string,
  index: number,
  visible: readonly string[],
  opts: {
    shift?: boolean;
    pathToIndex?: ReadonlyMap<string, number>;
  } = {}
): FolderSelection {
  return applySelectionClick(prev, {
    path,
    index,
    visible,
    pathToIndex: opts.pathToIndex,
    mod: !opts.shift,
    shift: Boolean(opts.shift),
  });
}

/** Select visible rows matching a comparison/triage predicate. */
export function selectByPredicate(
  visibleEntries: readonly FolderEntry[],
  predicate: (entry: FolderEntry) => boolean,
  isSelectable?: (path: string) => boolean
): FolderSelection {
  const selected = new Set<string>();
  let first: string | null = null;
  for (let i = 0; i < visibleEntries.length; i++) {
    const entry = visibleEntries[i];
    if (isSelectable && !isSelectable(entry.relative_path)) continue;
    if (predicate(entry)) {
      if (first === null) first = entry.relative_path;
      selected.add(entry.relative_path);
    }
  }
  return {
    anchor: first,
    cursor: first,
    selected,
    mode: "replace",
  };
}

/**
 * Prune paths that no longer exist in `entryByPath` after a refresh/rescan.
 * Returns `{ selection, removedCount }`.
 */
export function pruneSelection(
  prev: FolderSelection,
  entryByPath: ReadonlyMap<string, FolderEntry>
): { selection: FolderSelection; removedCount: number } {
  let removedCount = 0;
  const nextSelected = new Set<string>();
  for (const p of prev.selected) {
    if (entryByPath.has(p)) {
      nextSelected.add(p);
    } else {
      removedCount += 1;
    }
  }
  const nextAnchor = prev.anchor && entryByPath.has(prev.anchor) ? prev.anchor : null;
  const nextCursor = prev.cursor && entryByPath.has(prev.cursor) ? prev.cursor : null;
  if (
    removedCount === 0 &&
    nextAnchor === prev.anchor &&
    nextCursor === prev.cursor
  ) {
    return { selection: prev, removedCount: 0 };
  }
  return {
    selection: {
      anchor: nextAnchor,
      cursor: nextCursor,
      selected: nextSelected,
      mode: prev.mode,
    },
    removedCount,
  };
}

/**
 * Resolve selected paths to `FolderEntry[]` in O(k) using `entryByPath`.
 * When `visible` and `pathToIndex` are supplied, returns entries in visible order
 * if `selected.size > 1`; otherwise in Set insertion order.
 */
export function resolveSelectedEntries(
  selection: FolderSelection,
  entryByPath: ReadonlyMap<string, FolderEntry>,
  visible?: readonly string[],
  pathToIndex?: ReadonlyMap<string, number>
): FolderEntry[] {
  if (selection.selected.size === 0) return [];
  const entries: FolderEntry[] = [];
  if (visible && pathToIndex && selection.selected.size > 1 && selection.selected.size < visible.length / 4) {
    const indexed: Array<{ idx: number; entry: FolderEntry }> = [];
    for (const p of selection.selected) {
      const e = entryByPath.get(p);
      if (!e) continue;
      const idx = pathToIndex.get(p);
      indexed.push({ idx: idx ?? Number.MAX_SAFE_INTEGER, entry: e });
    }
    indexed.sort((a, b) => a.idx - b.idx);
    for (let i = 0; i < indexed.length; i++) entries.push(indexed[i].entry);
    return entries;
  }
  if (visible && selection.selected.size >= (visible.length / 4)) {
    for (let i = 0; i < visible.length; i++) {
      const p = visible[i];
      if (selection.selected.has(p)) {
        const e = entryByPath.get(p);
        if (e) entries.push(e);
      }
    }
    // Include any non-visible selected entries at the end (e.g. collapsed/filtered)
    if (entries.length < selection.selected.size) {
      for (const p of selection.selected) {
        if (!pathToIndex?.has(p)) {
          const e = entryByPath.get(p);
          if (e) entries.push(e);
        }
      }
    }
    return entries;
  }
  for (const p of selection.selected) {
    const e = entryByPath.get(p);
    if (e) entries.push(e);
  }
  return entries;
}

/**
 * Collapse nested selections so that if a directory is selected alongside its
 * descendants (e.g. after `Mod+A` with expanded folders), recursive operations
 * like Copy, Move, and Delete operate only on the ancestor directory.
 */
export function collapseNestedEntries(entries: readonly FolderEntry[]): FolderEntry[] {
  if (entries.length <= 1) return entries.slice();
  const dirPaths = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].is_directory) {
      dirPaths.add(entries[i].relative_path);
    }
  }
  if (dirPaths.size === 0) return entries.slice();

  return entries.filter((entry) => {
    const rel = entry.relative_path;
    let slash = rel.indexOf("/");
    while (slash > 0) {
      if (dirPaths.has(rel.slice(0, slash))) return false;
      slash = rel.indexOf("/", slash + 1);
    }
    return true;
  });
}

/**
 * Compute O(k) selection counts and byte totals from visible metadata
 * (never reads files from disk).
 */
export function computeSelectionStats(
  selectedPaths: ReadonlySet<string>,
  entryByPath: ReadonlyMap<string, FolderEntry>
): SelectionStats {
  let count = 0;
  let different = 0;
  let leftOnly = 0;
  let rightOnly = 0;
  let equal = 0;
  let other = 0;
  let totalBytes = 0;

  for (const p of selectedPaths) {
    const e = entryByPath.get(p);
    if (!e) continue;
    count += 1;
    switch (e.status) {
      case "different":
      case "left_newer":
      case "right_newer":
      case "folder_different":
        different += 1;
        break;
      case "left_only":
      case "folder_left_only":
        leftOnly += 1;
        break;
      case "right_only":
      case "folder_right_only":
        rightOnly += 1;
        break;
      case "equal":
      case "folder_equal":
        equal += 1;
        break;
      default:
        other += 1;
        break;
    }
    if (!e.is_directory) {
      totalBytes += Math.max(e.left_size ?? 0, e.right_size ?? 0);
    }
  }

  return { count, different, leftOnly, rightOnly, equal, other, totalBytes };
}
