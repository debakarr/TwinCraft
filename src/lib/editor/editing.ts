import type { Grammar } from "@/lib/compare";
import { applyTextChange, computeLineStarts, getLineRange, offsetToLineCol } from "./document";
import type { EditResult, EditorSelection, TextChange } from "./types";

/** Above this single-line character count, auto-indent heuristics are skipped to keep typing fast. */
export const LARGE_SINGLE_LINE_LIMIT = 10_000;

export function normalizeSelection(sel: EditorSelection): { start: number; end: number } {
  return sel.anchor <= sel.head
    ? { start: sel.anchor, end: sel.head }
    : { start: sel.head, end: sel.anchor };
}

function primaryLineComment(grammar?: Grammar): string | null {
  if (!grammar?.lineComment) return null;
  return Array.isArray(grammar.lineComment) ? grammar.lineComment[0] ?? null : grammar.lineComment;
}

/**
 * Tab / Shift-Tab indentation:
 * - Collapsed Tab: inserts spaces up to the next `tabWidth` column stop (or `tabWidth` spaces).
 * - Multi-line Tab / any Shift-Tab: indents or outdents every line touched by the selection.
 */
export function applyTabIndent(
  doc: string,
  sel: EditorSelection,
  tabWidth = 4,
  outdent = false
): EditResult | null {
  const width = Math.max(1, Math.min(16, Math.floor(tabWidth)));
  const spaces = " ".repeat(width);
  const { start, end } = normalizeSelection(sel);
  const starts = computeLineStarts(doc);
  const startLC = offsetToLineCol(starts, start);
  const endLC = offsetToLineCol(starts, end);

  // Collapsed cursor + forward Tab: insert spaces to next tab stop.
  if (!outdent && start === end) {
    const toNextStop = width - (startLC.col % width);
    const insert = " ".repeat(toNextStop);
    const change: TextChange = { from: start, to: end, insert };
    const nextPos = start + insert.length;
    return {
      doc: applyTextChange(doc, change),
      change,
      selection: { anchor: nextPos, head: nextPos },
    };
  }

  // Multi-line or outdent: operate on all selected lines.
  const firstLine = startLC.line;
  // If selection ends exactly at col 0 of a subsequent line, don't include that trailing line.
  const lastLine = end > start && endLC.col === 0 ? Math.max(firstLine, endLC.line - 1) : endLC.line;

  const blockFrom = getLineRange(doc, starts, firstLine).from;
  const blockTo = getLineRange(doc, starts, lastLine).to;
  const originalLines = doc.slice(blockFrom, blockTo).split("\n");
  const updatedLines: string[] = [];
  let firstLineDelta = 0;
  let totalDelta = 0;
  let changed = false;

  for (let i = 0; i < originalLines.length; i++) {
    const line = originalLines[i];
    if (!outdent) {
      updatedLines.push(spaces + line);
      if (i === 0) firstLineDelta = width;
      totalDelta += width;
      changed = true;
    } else {
      let remove = 0;
      if (line.startsWith("\t")) {
        remove = 1;
      } else {
        while (remove < width && remove < line.length && line.charCodeAt(remove) === 32) {
          remove++;
        }
      }
      if (remove > 0) changed = true;
      updatedLines.push(line.slice(remove));
      if (i === 0) firstLineDelta = -remove;
      totalDelta -= remove;
    }
  }

  if (!changed) return null;

  const insert = updatedLines.join("\n");
  const change: TextChange = { from: blockFrom, to: blockTo, insert };
  const nextStart = Math.max(blockFrom, start + firstLineDelta);
  const nextEnd = Math.max(nextStart, end + totalDelta);
  return {
    doc: applyTextChange(doc, change),
    change,
    selection: sel.anchor <= sel.head
      ? { anchor: nextStart, head: nextEnd }
      : { anchor: nextEnd, head: nextStart },
  };
}

/**
 * Auto-indent on Enter:
 * - Copies leading whitespace of the current line.
 * - Adds one indent level after `{`, `(`, `[` (or `:` for hash/Python grammars)
 *   when a grammar exists and the line is within `LARGE_SINGLE_LINE_LIMIT`.
 */
export function applyAutoIndentEnter(
  doc: string,
  sel: EditorSelection,
  tabWidth = 4,
  grammar?: Grammar
): EditResult {
  const { start, end } = normalizeSelection(sel);
  const starts = computeLineStarts(doc);
  const { line } = offsetToLineCol(starts, start);
  const { from, to } = getLineRange(doc, starts, line);
  const lineLen = to - from;

  let indent = "";
  if (lineLen <= LARGE_SINGLE_LINE_LIMIT) {
    const beforeCursor = doc.slice(from, start);
    const wsMatch = /^[ \t]*/.exec(beforeCursor);
    indent = wsMatch ? wsMatch[0] : "";

    if (grammar) {
      const trimmed = beforeCursor.trimEnd();
      const lastChar = trimmed.length > 0 ? trimmed[trimmed.length - 1] : "";
      const opensBlock =
        lastChar === "{" ||
        lastChar === "(" ||
        lastChar === "[" ||
        (grammar.id === "hash" && lastChar === ":");
      if (opensBlock) {
        indent += " ".repeat(Math.max(1, Math.min(16, Math.floor(tabWidth))));
      }
    }
  }

  const insert = "\n" + indent;
  const change: TextChange = { from: start, to: end, insert };
  const nextPos = start + insert.length;
  return {
    doc: applyTextChange(doc, change),
    change,
    selection: { anchor: nextPos, head: nextPos },
  };
}

/**
 * Backspace at the start of an indented line unindents to the previous `tabWidth` stop.
 * Returns `null` when default single-char Backspace should run instead.
 */
export function applySmartBackspace(
  doc: string,
  sel: EditorSelection,
  tabWidth = 4
): EditResult | null {
  if (sel.anchor !== sel.head) return null;
  const pos = sel.anchor;
  if (pos === 0) return null;

  const width = Math.max(1, Math.min(16, Math.floor(tabWidth)));
  const starts = computeLineStarts(doc);
  const { line, col } = offsetToLineCol(starts, pos);
  if (col === 0) return null;

  const { from } = getLineRange(doc, starts, line);
  const before = doc.slice(from, pos);
  // Only trigger when everything before the caret on this line is plain spaces.
  for (let i = 0; i < before.length; i++) {
    if (before.charCodeAt(i) !== 32) return null;
  }

  const remove = col % width === 0 ? width : col % width;
  if (remove <= 1) return null;
  const change: TextChange = { from: pos - remove, to: pos, insert: "" };
  const nextPos = pos - remove;
  return {
    doc: applyTextChange(doc, change),
    change,
    selection: { anchor: nextPos, head: nextPos },
  };
}

/**
 * Toggle line comments (`Mod-/`) using the active grammar's `lineComment` token.
 * Returns `null` if the grammar has no line comment syntax.
 */
export function applyToggleLineComment(
  doc: string,
  sel: EditorSelection,
  grammar?: Grammar
): EditResult | null {
  const token = primaryLineComment(grammar);
  if (!token) return null;

  const { start, end } = normalizeSelection(sel);
  const starts = computeLineStarts(doc);
  const startLC = offsetToLineCol(starts, start);
  const endLC = offsetToLineCol(starts, end);
  const firstLine = startLC.line;
  const lastLine = end > start && endLC.col === 0 ? Math.max(firstLine, endLC.line - 1) : endLC.line;

  const blockFrom = getLineRange(doc, starts, firstLine).from;
  const blockTo = getLineRange(doc, starts, lastLine).to;
  const lines = doc.slice(blockFrom, blockTo).split("\n");

  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const targetLines = nonEmpty.length > 0 ? nonEmpty : lines;
  const allCommented = targetLines.every((l) => l.trimStart().startsWith(token));

  let minIndent = Infinity;
  if (!allCommented) {
    for (const l of targetLines) {
      const m = /^[ \t]*/.exec(l);
      const len = m ? m[0].length : 0;
      if (len < minIndent) minIndent = len;
    }
    if (!Number.isFinite(minIndent)) minIndent = 0;
  }

  let firstLineDelta = 0;
  let totalDelta = 0;
  const nextLines = lines.map((line, i) => {
    if (nonEmpty.length > 0 && line.trim().length === 0) return line;
    if (allCommented) {
      const trimmedStart = line.trimStart();
      const leadLen = line.length - trimmedStart.length;
      if (!trimmedStart.startsWith(token)) return line;
      const afterToken = trimmedStart.slice(token.length);
      const stripSpace = afterToken.startsWith(" ") ? 1 : 0;
      const delta = -(token.length + stripSpace);
      if (i === 0) firstLineDelta = delta;
      totalDelta += delta;
      return line.slice(0, leadLen) + afterToken.slice(stripSpace);
    }
    const prefix = `${token} `;
    const insertAt = Math.min(minIndent, line.length);
    if (i === 0) firstLineDelta = prefix.length;
    totalDelta += prefix.length;
    return line.slice(0, insertAt) + prefix + line.slice(insertAt);
  });

  const insert = nextLines.join("\n");
  const change: TextChange = { from: blockFrom, to: blockTo, insert };
  const nextStart = Math.max(blockFrom, start + firstLineDelta);
  const nextEnd = Math.max(nextStart, end + totalDelta);
  return {
    doc: applyTextChange(doc, change),
    change,
    selection: sel.anchor <= sel.head
      ? { anchor: nextStart, head: nextEnd }
      : { anchor: nextEnd, head: nextStart },
  };
}
