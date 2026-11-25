import type { TextChange } from "@/lib/editor/types";
import { hashString } from "@/lib/jobs/hash";
import { computeSearchLineStarts } from "./execute";
import type { Bookmark, PersistedBookmarksState, SearchDocuments, SearchPane } from "./types";

const PANE_ORDER: Record<SearchPane, number> = {
  left: 0,
  right: 1,
  output: 2,
};

function getDocLine(doc: string, starts: number[], line: number): string {
  const idx = Math.max(0, Math.min(starts.length - 1, line - 1));
  const from = starts[idx];
  let to = idx + 1 < starts.length ? starts[idx + 1] - 1 : doc.length;
  if (to > from && doc.charCodeAt(to - 1) === 13) to -= 1;
  return doc.slice(from, to);
}

function logicalLineCount(doc: string, starts: number[]): number {
  if (doc.length === 0) return 1;
  return doc.endsWith("\n") && starts.length > 1 ? starts.length - 1 : starts.length;
}

export function sortBookmarks(bookmarks: Bookmark[]): Bookmark[] {
  return [...bookmarks].sort((a, b) => {
    const pd = PANE_ORDER[a.pane] - PANE_ORDER[b.pane];
    if (pd !== 0) return pd;
    if (a.line !== b.line) return a.line - b.line;
    return (a.slot ?? 99) - (b.slot ?? 99);
  });
}

/** Toggle a numbered bookmark (0-9). Numbered slots are unique across the session. */
export function toggleNumberedBookmark(
  bookmarks: Bookmark[],
  pane: SearchPane,
  line: number,
  slot: number,
  lineText?: string
): Bookmark[] {
  if (!Number.isInteger(slot) || slot < 0 || slot > 9) return bookmarks;
  const existingSame = bookmarks.find(
    (b) => b.slot === slot && b.pane === pane && b.line === line
  );
  if (existingSame) {
    return bookmarks.filter((b) => b !== existingSame);
  }
  const withoutSlot = bookmarks.filter((b) => b.slot !== slot);
  return sortBookmarks([
    ...withoutSlot,
    {
      pane,
      line,
      slot,
      label: String(slot),
      createdAt: Date.now(),
      ...(lineText !== undefined ? { lineText } : {}),
      moved: false,
    },
  ]);
}

/** Toggle an unnumbered bookmark at `(pane, line)`. */
export function toggleUnnumberedBookmark(
  bookmarks: Bookmark[],
  pane: SearchPane,
  line: number,
  lineText?: string
): Bookmark[] {
  const existing = bookmarks.find(
    (b) => b.slot === undefined && b.pane === pane && b.line === line
  );
  if (existing) {
    return bookmarks.filter((b) => b !== existing);
  }
  return sortBookmarks([
    ...bookmarks,
    {
      pane,
      line,
      createdAt: Date.now(),
      ...(lineText !== undefined ? { lineText } : {}),
      moved: false,
    },
  ]);
}

/** Find a numbered bookmark by slot 0-9. */
export function getBookmarkBySlot(bookmarks: Bookmark[], slot: number): Bookmark | undefined {
  return bookmarks.find((b) => b.slot === slot);
}

/** Cycle to the next or previous bookmark relative to `(currentPane, currentLine)`. */
export function cycleBookmark(
  bookmarks: Bookmark[],
  currentPane: SearchPane,
  currentLine: number,
  dir: "next" | "prev"
): Bookmark | null {
  if (bookmarks.length === 0) return null;
  const sorted = sortBookmarks(bookmarks);
  const cmp = (b: Bookmark) => {
    const pd = PANE_ORDER[b.pane] - PANE_ORDER[currentPane];
    return pd !== 0 ? pd : b.line - currentLine;
  };
  if (dir === "next") {
    return sorted.find((b) => cmp(b) > 0) ?? sorted[0];
  }
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (cmp(sorted[i]) < 0) return sorted[i];
  }
  return sorted[sorted.length - 1];
}

/** Build a compact serializable snapshot keyed by document content hashes for `viewState`. */
export function serializeBookmarksState(
  bookmarks: Bookmark[],
  docs: SearchDocuments
): PersistedBookmarksState {
  const hashes: Partial<Record<SearchPane, string>> = {};
  const startsCache: Partial<Record<SearchPane, number[]>> = {};

  for (const pane of ["left", "right", "output"] as const) {
    const doc = docs[pane];
    if (doc !== undefined) {
      hashes[pane] = hashString(doc);
      startsCache[pane] = computeSearchLineStarts(doc);
    }
  }

  const items: Bookmark[] = bookmarks.map((b) => {
    const doc = docs[b.pane];
    const starts = startsCache[b.pane];
    const lineText =
      b.lineText !== undefined
        ? b.lineText
        : doc !== undefined && starts
          ? getDocLine(doc, starts, b.line).slice(0, 200)
          : undefined;
    return {
      pane: b.pane,
      line: b.line,
      createdAt: b.createdAt,
      ...(b.slot !== undefined ? { slot: b.slot } : {}),
      ...(b.label !== undefined ? { label: b.label } : {}),
      ...(lineText !== undefined ? { lineText } : {}),
      ...(b.moved ? { moved: true } : {}),
    };
  });

  return { hashes, items };
}

/**
 * Parse and reconcile persisted bookmarks against current document hashes.
 * When a pane's content hash differs from the hash recorded when the bookmark was
 * saved, marks those bookmarks `moved: true` so stale line numbers never silently
 * point at the wrong text.
 */
export function reconcilePersistedBookmarks(
  raw: unknown,
  docs: SearchDocuments
): { bookmarks: Bookmark[]; hasMoved: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { bookmarks: [], hasMoved: false };
  }
  const state = raw as Partial<PersistedBookmarksState>;
  if (!Array.isArray(state.items)) {
    return { bookmarks: [], hasMoved: false };
  }
  const savedHashes = state.hashes && typeof state.hashes === "object" ? state.hashes : {};

  const currentHashes: Partial<Record<SearchPane, string>> = {};
  const maxLines: Partial<Record<SearchPane, number>> = {};
  for (const pane of ["left", "right", "output"] as const) {
    const doc = docs[pane];
    if (doc !== undefined) {
      currentHashes[pane] = hashString(doc);
      maxLines[pane] = logicalLineCount(doc, computeSearchLineStarts(doc));
    }
  }

  let hasMoved = false;
  const bookmarks: Bookmark[] = [];

  for (const item of state.items) {
    if (!item || typeof item !== "object") continue;
    const pane = item.pane;
    if (pane !== "left" && pane !== "right" && pane !== "output") continue;
    if (typeof item.line !== "number" || !Number.isFinite(item.line) || item.line < 1) continue;

    const savedHash = savedHashes[pane];
    const curHash = currentHashes[pane];
    const hashMismatch =
      savedHash !== undefined && curHash !== undefined && savedHash !== curHash;
    const moved = Boolean(item.moved || hashMismatch);
    if (moved) hasMoved = true;

    const clampedLine =
      maxLines[pane] !== undefined
        ? Math.max(1, Math.min(maxLines[pane]!, Math.floor(item.line)))
        : Math.floor(item.line);

    bookmarks.push({
      pane,
      line: clampedLine,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
      ...(typeof item.slot === "number" && item.slot >= 0 && item.slot <= 9
        ? { slot: item.slot }
        : {}),
      ...(typeof item.label === "string" ? { label: item.label } : {}),
      ...(typeof item.lineText === "string" ? { lineText: item.lineText } : {}),
      moved,
    });
  }

  return { bookmarks: sortBookmarks(bookmarks), hasMoved };
}

/**
 * Re-anchor stale/moved bookmarks to the nearest line matching their saved `lineText`.
 * Prefers exact matches; falls back to trimmed matches; expands outward from the original line.
 */
export function reanchorBookmarks(
  bookmarks: Bookmark[],
  docs: SearchDocuments
): { bookmarks: Bookmark[]; reanchoredCount: number; unresolvedCount: number } {
  const linesByPane: Partial<Record<SearchPane, string[]>> = {};
  for (const pane of ["left", "right", "output"] as const) {
    const doc = docs[pane];
    if (doc !== undefined) {
      const starts = computeSearchLineStarts(doc);
      const count = logicalLineCount(doc, starts);
      const lines = new Array<string>(count);
      for (let i = 0; i < count; i++) {
        lines[i] = getDocLine(doc, starts, i + 1);
      }
      linesByPane[pane] = lines;
    }
  }

  let reanchoredCount = 0;
  let unresolvedCount = 0;

  const updated = bookmarks.map((b) => {
    if (!b.moved) return b;
    const lines = linesByPane[b.pane];
    if (!lines || lines.length === 0 || b.lineText === undefined) {
      unresolvedCount++;
      return b;
    }

    const originIdx = Math.max(0, Math.min(lines.length - 1, b.line - 1));
    const targetExact = b.lineText;
    const targetTrimmed = targetExact.trim();

    let foundIdx = -1;
    // Pass 1: exact match searching outward from originIdx.
    for (let d = 0; d < lines.length; d++) {
      const up = originIdx - d;
      const down = originIdx + d;
      if (down < lines.length && lines[down] === targetExact) {
        foundIdx = down;
        break;
      }
      if (d > 0 && up >= 0 && lines[up] === targetExact) {
        foundIdx = up;
        break;
      }
    }

    // Pass 2: trimmed match if exact match failed and non-empty.
    if (foundIdx === -1 && targetTrimmed.length > 0) {
      for (let d = 0; d < lines.length; d++) {
        const up = originIdx - d;
        const down = originIdx + d;
        if (down < lines.length && lines[down].trim() === targetTrimmed) {
          foundIdx = down;
          break;
        }
        if (d > 0 && up >= 0 && lines[up].trim() === targetTrimmed) {
          foundIdx = up;
          break;
        }
      }
    }

    if (foundIdx >= 0) {
      reanchoredCount++;
      return {
        ...b,
        line: foundIdx + 1,
        lineText: lines[foundIdx].slice(0, 200),
        moved: false,
      };
    }

    unresolvedCount++;
    return b;
  });

  return { bookmarks: sortBookmarks(updated), reanchoredCount, unresolvedCount };
}

function countNewlines(text: string): number {
  let c = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) c++;
  }
  return c;
}

/** Adjust live bookmark line numbers after an edit in `pane`. */
export function adjustBookmarksForEdit(
  bookmarks: Bookmark[],
  pane: SearchPane,
  oldDoc: string,
  change: TextChange,
  nextDoc: string
): Bookmark[] {
  if (bookmarks.length === 0) return bookmarks;
  const hasPaneBookmarks = bookmarks.some((b) => b.pane === pane);
  if (!hasPaneBookmarks) return bookmarks;

  const oldStarts = computeSearchLineStarts(oldDoc);
  // Find 1-based edit start line via binary search.
  let lo = 0;
  let hi = oldStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (oldStarts[mid] <= change.from) lo = mid;
    else hi = mid - 1;
  }
  const editStartLine = lo + 1;
  const removedNewlines = countNewlines(oldDoc.slice(change.from, change.to));
  const insertedNewlines = countNewlines(change.insert);
  const lineDelta = insertedNewlines - removedNewlines;
  const editEndLine = editStartLine + removedNewlines;

  const nextStarts = computeSearchLineStarts(nextDoc);
  const nextMaxLine = logicalLineCount(nextDoc, nextStarts);

  return sortBookmarks(
    bookmarks.map((b) => {
      if (b.pane !== pane) return b;
      let nextLine = b.line;
      if (b.line > editEndLine) {
        nextLine = Math.max(1, Math.min(nextMaxLine, b.line + lineDelta));
      } else if (b.line > editStartLine && b.line <= editEndLine) {
        nextLine = Math.max(1, Math.min(nextMaxLine, editStartLine));
      } else {
        nextLine = Math.max(1, Math.min(nextMaxLine, b.line));
      }
      return {
        ...b,
        line: nextLine,
        lineText: getDocLine(nextDoc, nextStarts, nextLine).slice(0, 200),
      };
    })
  );
}
