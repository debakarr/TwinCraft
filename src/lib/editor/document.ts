import { copyBlock, type CopyDirection } from "@/lib/textOps";
import type { CompareStats, DiffLine } from "@/types";
import type { EditorSelection, TextChange } from "./types";

/**
 * Compute 0-based start offsets for every 1-based line in `doc`.
 * `starts[0]` is always `0` (line 1); `starts.length` is the number of lines.
 */
export function computeLineStarts(doc: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < doc.length; i++) {
    if (doc.charCodeAt(i) === 10 /* '\n' */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** Count lines in `doc` (an empty string has 1 empty line; a trailing newline adds no extra text line when `logical` is true). */
export function countDocLines(doc: string): number {
  if (doc.length === 0) return 0;
  let lines = 1;
  const end = doc.endsWith("\n") ? doc.length - 1 : doc.length;
  for (let i = 0; i < end; i++) {
    if (doc.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

/** Return `{ from, to }` (excluding trailing `\n` / `\r\n`) for 1-based `lineNumber`. */
export function getLineRange(
  doc: string,
  lineStarts: number[],
  lineNumber: number
): { from: number; to: number } {
  const idx = Math.max(0, Math.min(lineStarts.length - 1, lineNumber - 1));
  const from = lineStarts[idx];
  let to = idx + 1 < lineStarts.length ? lineStarts[idx + 1] - 1 : doc.length;
  if (to > from && doc.charCodeAt(to - 1) === 13 /* '\r' */) {
    to -= 1;
  }
  return { from, to };
}

/** Return the text content of 1-based `lineNumber` without line endings. */
export function getLineText(doc: string, lineStarts: number[], lineNumber: number): string {
  const { from, to } = getLineRange(doc, lineStarts, lineNumber);
  return doc.slice(from, to);
}

/** Convert 1-based `lineNumber` + 0-based `col` to a clamped document offset. */
export function lineColToOffset(
  doc: string,
  lineStarts: number[],
  lineNumber: number,
  col: number
): number {
  const { from, to } = getLineRange(doc, lineStarts, lineNumber);
  return Math.max(from, Math.min(to, from + Math.max(0, col)));
}

/** Convert a document offset to 1-based `line` and 0-based `col` in O(log N). */
export function offsetToLineCol(
  lineStarts: number[],
  offset: number
): { line: number; col: number } {
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (lineStarts[mid] <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: Math.max(0, clamped - lineStarts[lo]) };
}

/** Apply a single contiguous replacement `change` to `doc`. */
export function applyTextChange(doc: string, change: TextChange): string {
  const from = Math.max(0, Math.min(doc.length, change.from));
  const to = Math.max(from, Math.min(doc.length, change.to));
  return doc.slice(0, from) + change.insert + doc.slice(to);
}

/**
 * Map a character position through `change` (mirroring CodeMirror's `ChangeDesc.mapPos`).
 * `assoc = 1` pushes positions at the edit boundary forward past the inserted text;
 * `assoc = -1` keeps them at `change.from`.
 */
export function mapPosition(pos: number, change: TextChange, assoc: -1 | 1 = 1): number {
  if (pos < change.from) return pos;
  if (pos > change.to) return pos + (change.insert.length - (change.to - change.from));
  if (pos === change.from && change.from === change.to) {
    return assoc < 0 ? change.from : change.from + change.insert.length;
  }
  return assoc < 0 ? change.from : change.from + change.insert.length;
}

export function mapSelection(sel: EditorSelection, change: TextChange): EditorSelection {
  return {
    anchor: mapPosition(sel.anchor, change, 1),
    head: mapPosition(sel.head, change, 1),
  };
}

/**
 * Compute the minimal single contiguous `TextChange` transforming `oldDoc` into `newDoc`.
 * Runs in O(N) using shared prefix/suffix scanning; returns `null` when strings are identical.
 */
export function diffStringToChange(oldDoc: string, newDoc: string): TextChange | null {
  if (oldDoc === newDoc) return null;
  const oldLen = oldDoc.length;
  const newLen = newDoc.length;
  const minLen = Math.min(oldLen, newLen);

  let start = 0;
  while (start < minLen && oldDoc.charCodeAt(start) === newDoc.charCodeAt(start)) {
    start++;
  }

  let oldEnd = oldLen;
  let newEnd = newLen;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldDoc.charCodeAt(oldEnd - 1) === newDoc.charCodeAt(newEnd - 1)
  ) {
    oldEnd--;
    newEnd--;
  }

  return {
    from: start,
    to: oldEnd,
    insert: newDoc.slice(start, newEnd),
  };
}

/** Replace the content of 1-based `lineNumber` in `doc` and return the resulting doc + delta. */
export function replaceLineText(
  doc: string,
  lineNumber: number,
  newLineText: string,
  existingStarts?: number[]
): { doc: string; change: TextChange } | null {
  const starts = existingStarts ?? computeLineStarts(doc);
  if (lineNumber < 1 || lineNumber > starts.length) return null;
  const { from, to } = getLineRange(doc, starts, lineNumber);
  const current = doc.slice(from, to);
  if (current === newLineText) return null;
  const change: TextChange = { from, to, insert: newLineText };
  return { doc: applyTextChange(doc, change), change };
}

/** Reconstruct one side's full text from `DiffLine[]` and trailing newline flag. */
export function reconstructSideText(
  lines: DiffLine[],
  side: "left" | "right",
  trailingNewline: boolean
): string {
  const parts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const content = side === "left" ? lines[i].left_content : lines[i].right_content;
    if (content !== null) parts.push(content);
  }
  return parts.join("\n") + (trailingNewline && parts.length > 0 ? "\n" : "");
}

/**
 * Compute an undoable replacement transaction on the target side for copying
 * `rowIndexes` in `dir`, reusing `copyBlock` from `src/lib/textOps.ts`.
 */
export function computeCopyTransaction(
  lines: DiffLine[],
  rowIndexes: number[],
  stats: CompareStats,
  dir: CopyDirection,
  currentTargetDoc: string,
  targetTrailingNewline: boolean
): { nextDoc: string; change: TextChange; lines: DiffLine[]; stats: CompareStats } | null {
  const copied = copyBlock(lines, rowIndexes, stats, dir);
  const targetSide: "left" | "right" = dir === "left-to-right" ? "right" : "left";
  const nextDoc = reconstructSideText(copied.lines, targetSide, targetTrailingNewline);
  const change = diffStringToChange(currentTargetDoc, nextDoc);
  if (!change) return null;
  return {
    nextDoc,
    change,
    lines: copied.lines,
    stats: copied.stats,
  };
}

/** Compute an undoable whole-file copy transaction replacing `targetDoc` with `sourceDoc`. */
export function computeCopyAllTransaction(
  sourceDoc: string,
  targetDoc: string
): { nextDoc: string; change: TextChange } | null {
  const change = diffStringToChange(targetDoc, sourceDoc);
  if (!change) return null;
  return { nextDoc: sourceDoc, change };
}

/**
 * Find the `DiffLine` row index for a 1-based `lineNumber` on `side` using binary search
 * (line numbers on each side are strictly increasing, skipping `null` spacer rows).
 * Falls back to the nearest valid line row when exact line is out of bounds.
 */
export function findRowForSideLine(
  lines: DiffLine[],
  side: "left" | "right",
  lineNumber: number
): number {
  const n = lines.length;
  if (n === 0) return -1;
  const getLineNo = (i: number) =>
    side === "left" ? lines[i].line_number_left : lines[i].line_number_right;

  let lo = 0;
  let hi = n - 1;
  let best = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    // Scan outward from mid to find a non-null line number on this side.
    let probe = mid;
    while (probe <= hi && getLineNo(probe) === null) probe++;
    if (probe > hi) {
      hi = mid - 1;
      continue;
    }
    const ln = getLineNo(probe)!;
    if (ln === lineNumber) return probe;
    if (ln < lineNumber) {
      best = probe;
      lo = probe + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (best >= 0) return best;
  for (let i = 0; i < n; i++) {
    if (getLineNo(i) !== null) return i;
  }
  return 0;
}
