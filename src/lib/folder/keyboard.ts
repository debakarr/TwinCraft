/**
 * Pure keyboard navigation, type-ahead buffer, and action resolution
 * for the virtualized Folder Compare tree (#36).
 */
import type { FolderFlatRow } from "./treeView";

export const TYPE_AHEAD_TIMEOUT_MS = 500;

export class TypeAheadBuffer {
  private buffer = "";
  private lastInputMs = 0;
  private readonly timeoutMs: number;

  constructor(timeoutMs = TYPE_AHEAD_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
  }

  /** Append a printable character and return the current active query string. */
  feed(char: string, now = Date.now()): string {
    if (now - this.lastInputMs > this.timeoutMs) {
      this.buffer = char;
    } else {
      this.buffer += char;
    }
    this.lastInputMs = now;
    return this.buffer;
  }

  current(now = Date.now()): string {
    if (!this.buffer || now - this.lastInputMs > this.timeoutMs) {
      this.buffer = "";
      return "";
    }
    return this.buffer;
  }

  clear(): void {
    this.buffer = "";
    this.lastInputMs = 0;
  }
}

/**
 * Find the next row whose entry name starts with `query` (case-insensitive, locale-aware),
 * wrapping around `rows`.
 *
 * When `query` is a single repeated character (e.g. `"a"` pressed repeatedly), starts
 * searching strictly after `currentIndex` so repeated presses cycle through `"a*"` rows.
 */
export function findTypeAheadMatchIndex(
  rows: readonly FolderFlatRow[],
  query: string,
  currentIndex: number,
  locale?: string
): number {
  if (!query || rows.length === 0) return -1;
  const q = locale ? query.toLocaleLowerCase(locale) : query.toLowerCase();
  const isRepeatedSingleChar = q.length > 1 && q.split("").every((c) => c === q[0]);
  const needle = isRepeatedSingleChar ? q[0] : q;

  const startOffset =
    currentIndex < 0
      ? 0
      : q.length === 1 || isRepeatedSingleChar
        ? (currentIndex + 1) % rows.length
        : currentIndex;

  for (let i = 0; i < rows.length; i++) {
    const idx = (startOffset + i) % rows.length;
    const name = rows[idx].entry.name;
    const lowerName = locale ? name.toLocaleLowerCase(locale) : name.toLowerCase();
    if (lowerName.startsWith(needle)) {
      return idx;
    }
  }
  return -1;
}

export interface TreeKeyEventLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}

export type TreeKeyAction =
  | { type: "move"; index: number; shift: boolean; align: "start" | "nearest" }
  | { type: "expand"; path: string }
  | { type: "collapse"; path: string }
  | { type: "open"; index: number; compareSubfolder?: boolean }
  | { type: "toggle-space"; index: number; shift: boolean }
  | { type: "select-all" }
  | { type: "invert-selection" }
  | { type: "clear-selection" }
  | { type: "clear-typeahead" }
  | { type: "rename"; index: number }
  | { type: "delete" }
  | { type: "copy-buffer" }
  | { type: "cut-buffer" }
  | { type: "paste-buffer" }
  | { type: "context-menu"; index: number }
  | { type: "focus-address" }
  | { type: "nav-up" }
  | { type: "nav-back" }
  | { type: "nav-forward" }
  | { type: "goto-folder" }
  | { type: "type-ahead"; char: string };

export interface ResolveTreeKeyContext {
  rows: readonly FolderFlatRow[];
  cursorIndex: number;
  expanded: ReadonlySet<string>;
  pageStep: number;
  hasTypeAhead: boolean;
  targetIsButton?: boolean;
  pathToIndex?: ReadonlyMap<string, number>;
}

/**
 * Pure keybinding resolver for the virtual folder tree container.
 * Returns `null` when the key should be ignored or bubble to global handlers.
 */
export function resolveTreeKeyAction(
  e: TreeKeyEventLike,
  ctx: ResolveTreeKeyContext
): TreeKeyAction | null {
  if (e.isComposing) return null;
  const mod = e.metaKey || e.ctrlKey;
  const lower = e.key.toLowerCase();

  // Pane navigation / address shortcuts (work even when tree is empty)
  if (mod && !e.altKey && !e.shiftKey && lower === "l") {
    return { type: "focus-address" };
  }
  if (mod && !e.altKey && e.shiftKey && lower === "g") {
    return { type: "goto-folder" };
  }
  if (mod && !e.altKey && !e.shiftKey && e.key === "ArrowUp") {
    return { type: "nav-up" };
  }
  if (mod && !e.altKey && !e.shiftKey && e.key === "[") {
    return { type: "nav-back" };
  }
  if (mod && !e.altKey && !e.shiftKey && e.key === "]") {
    return { type: "nav-forward" };
  }

  if (ctx.rows.length === 0) return null;

  const cur = ctx.cursorIndex >= 0 && ctx.cursorIndex < ctx.rows.length ? ctx.cursorIndex : 0;
  const hasCursor = ctx.cursorIndex >= 0 && ctx.cursorIndex < ctx.rows.length;
  const row = ctx.rows[cur];

  // Mod shortcuts on rows
  if (mod && !e.altKey) {
    if (lower === "a" && e.shiftKey) return { type: "invert-selection" };
    if (lower === "a" && !e.shiftKey) return { type: "select-all" };
    if (lower === "c" && !e.shiftKey) return { type: "copy-buffer" };
    if (lower === "x" && !e.shiftKey) return { type: "cut-buffer" };
    if (lower === "v" && !e.shiftKey) return { type: "paste-buffer" };
    if (e.key === "Enter" && !e.shiftKey && hasCursor) {
      return { type: "open", index: cur, compareSubfolder: true };
    }
    return null;
  }

  if (e.altKey) return null;

  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
    return hasCursor ? { type: "context-menu", index: cur } : null;
  }

  switch (e.key) {
    case "ArrowDown": {
      const next = !hasCursor ? 0 : Math.min(ctx.rows.length - 1, cur + 1);
      return { type: "move", index: next, shift: e.shiftKey, align: "nearest" };
    }
    case "ArrowUp": {
      const next = !hasCursor ? 0 : Math.max(0, cur - 1);
      return { type: "move", index: next, shift: e.shiftKey, align: "nearest" };
    }
    case "Home":
      return { type: "move", index: 0, shift: e.shiftKey, align: "start" };
    case "End":
      return { type: "move", index: ctx.rows.length - 1, shift: e.shiftKey, align: "nearest" };
    case "PageDown": {
      const next = Math.min(ctx.rows.length - 1, (hasCursor ? cur : 0) + Math.max(1, ctx.pageStep));
      return { type: "move", index: next, shift: e.shiftKey, align: "nearest" };
    }
    case "PageUp": {
      const next = Math.max(0, (hasCursor ? cur : 0) - Math.max(1, ctx.pageStep));
      return { type: "move", index: next, shift: e.shiftKey, align: "nearest" };
    }
    case "ArrowRight": {
      if (!hasCursor || !row || !row.entry.is_directory) return null;
      if (!ctx.expanded.has(row.key)) {
        return { type: "expand", path: row.key };
      }
      if (cur + 1 < ctx.rows.length && ctx.rows[cur + 1].depth > row.depth) {
        return { type: "move", index: cur + 1, shift: e.shiftKey, align: "nearest" };
      }
      return null;
    }
    case "ArrowLeft": {
      if (!hasCursor || !row) return null;
      if (row.entry.is_directory && ctx.expanded.has(row.key)) {
        return { type: "collapse", path: row.key };
      }
      if (row.parentPath) {
        const parentIdx = ctx.pathToIndex
          ? (ctx.pathToIndex.get(row.parentPath) ?? -1)
          : ctx.rows.findIndex((r) => r.key === row.parentPath);
        if (parentIdx >= 0) {
          return { type: "move", index: parentIdx, shift: e.shiftKey, align: "nearest" };
        }
      }
      return null;
    }
    case " ":
      return hasCursor ? { type: "toggle-space", index: cur, shift: e.shiftKey } : null;
    case "Enter":
      if (ctx.targetIsButton || !hasCursor) return null;
      return { type: "open", index: cur };
    case "Escape":
      return ctx.hasTypeAhead ? { type: "clear-typeahead" } : { type: "clear-selection" };
    case "F2":
      return hasCursor ? { type: "rename", index: cur } : null;
    case "Delete":
    case "Backspace":
      return hasCursor ? { type: "delete" } : null;
    default:
      if (!e.shiftKey || e.key.length === 1) {
        if (e.key.length === 1 && e.key !== " ") {
          return { type: "type-ahead", char: e.key };
        }
      }
      return null;
  }
}
