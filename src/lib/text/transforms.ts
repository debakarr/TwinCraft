/**
 * Pure whole-file text transforms: line endings, trailing whitespace,
 * grammar-aware tab/space conversion, final newline, and diff preview (issue #17).
 *
 * Worker-safe: zero DOM, React, Zustand, or Node-only imports.
 */
import { INITIAL_GRAMMAR_STATE, type Grammar, type GrammarState } from "@/lib/compare/grammar";
import type { LineEnding } from "./document";

/** Convert all line endings in `text` (`\r\n`, `\r`, `\n`) to `to`. */
export function convertLineEndings(text: string, to: LineEnding): string {
  const lf = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (to === "\n") return lf;
  return lf.replace(/\n/g, to);
}

/** Trim trailing ASCII spaces and tabs on every line while preserving line endings. */
export function trimTrailingWhitespace(text: string): string {
  return text.replace(/[ \t]+(?=\r\n|\r|\n|$)/g, "");
}

/** Ensure `text` ends with a trailing newline (`present = true`) or has none (`present = false`). */
export function ensureFinalNewline(text: string, present: boolean, eol: LineEnding = "\n"): string {
  if (text.length === 0) return text;
  const hasTrailing = text.endsWith("\r\n") || text.endsWith("\n") || text.endsWith("\r");
  if (present) {
    return hasTrailing ? text : text + eol;
  }
  if (!hasTrailing) return text;
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  return text.slice(0, -1);
}

interface SplitWithEol {
  body: string;
  eol: string;
}

function splitLinesPreservingEol(text: string): SplitWithEol[] {
  const out: SplitWithEol[] = [];
  let start = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0d) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 0x0a) {
        out.push({ body: text.slice(start, i), eol: "\r\n" });
        i++;
      } else {
        out.push({ body: text.slice(start, i), eol: "\r" });
      }
      start = i + 1;
    } else if (c === 0x0a) {
      out.push({ body: text.slice(start, i), eol: "\n" });
      start = i + 1;
    }
  }
  if (start < len || out.length === 0) {
    out.push({ body: text.slice(start), eol: "" });
  }
  return out;
}

function buildProtectedRanges(
  line: string,
  grammar: Grammar | undefined,
  state: GrammarState
): { ranges: Array<{ start: number; end: number }>; nextState: GrammarState } {
  if (!grammar || grammar.id === "none") {
    return { ranges: [], nextState: state };
  }
  const { tokens, state: nextState } = grammar.tokenize(line, state);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const tok of tokens) {
    if (tok.kind === "string" || tok.kind === "comment") {
      ranges.push({ start: tok.start, end: tok.end });
    }
  }
  return { ranges, nextState };
}

function isIndexProtected(
  idx: number,
  ranges: readonly { start: number; end: number }[]
): boolean {
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (idx < r.start) return false;
    if (idx >= r.start && idx < r.end) return true;
  }
  return false;
}

function convertLineTabsToSpaces(
  line: string,
  tabWidth: number,
  protectedRanges: readonly { start: number; end: number }[]
): string {
  if (!line.includes("\t")) return line;
  let out = "";
  let col = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\t") {
      const advance = tabWidth - (col % tabWidth);
      if (isIndexProtected(i, protectedRanges)) {
        out += "\t";
      } else {
        out += " ".repeat(advance);
      }
      col += advance;
    } else {
      out += ch;
      col += 1;
    }
  }
  return out;
}

function convertLineSpacesToTabs(
  line: string,
  tabWidth: number,
  protectedRanges: readonly { start: number; end: number }[]
): string {
  if (!line.includes(" ")) return line;
  let out = "";
  let col = 0;
  let i = 0;
  const len = line.length;

  while (i < len) {
    const ch = line[i];
    if (ch === "\t") {
      out += "\t";
      col += tabWidth - (col % tabWidth);
      i++;
      continue;
    }
    if (ch !== " " || isIndexProtected(i, protectedRanges)) {
      out += ch;
      col += 1;
      i++;
      continue;
    }

    // Gather contiguous unprotected spaces (and any trailing tab that aligns to a stop)
    const runStartCol = col;
    let j = i;
    while (j < len && line[j] === " " && !isIndexProtected(j, protectedRanges)) {
      j++;
    }
    const spaceCount = j - i;
    const runEndCol = runStartCol + spaceCount;

    // Emit tabs for each tab stop reached by at least 2 spaces (or by a full tab stop).
    let curCol = runStartCol;
    while (curCol < runEndCol) {
      const nextStop = curCol + (tabWidth - (curCol % tabWidth));
      if (nextStop <= runEndCol && nextStop - curCol >= 2) {
        out += "\t";
        curCol = nextStop;
      } else {
        // Emit spaces up to either nextStop (if we can reach a further stop) or runEndCol
        const spaces = Math.min(nextStop, runEndCol) - curCol;
        out += " ".repeat(spaces);
        curCol += spaces;
      }
    }

    col = runEndCol;
    i = j;
  }

  return out;
}

/**
 * Convert tabs to spaces respecting tab stops (`tabWidth`).
 * When a `grammar` is supplied, string literals and comments are skipped.
 */
export function tabsToSpaces(text: string, tabWidth: number, grammar?: Grammar): string {
  const width = Math.max(1, Math.floor(tabWidth));
  if (!text.includes("\t")) return text;
  const lines = splitLinesPreservingEol(text);
  let state: GrammarState = INITIAL_GRAMMAR_STATE;
  const out: string[] = [];

  for (const { body, eol } of lines) {
    const { ranges, nextState } = buildProtectedRanges(body, grammar, state);
    state = nextState;
    out.push(convertLineTabsToSpaces(body, width, ranges) + eol);
  }
  return out.join("");
}

/**
 * Convert runs of spaces reaching tab stops (`tabWidth`) to tabs.
 * When a `grammar` is supplied, string literals and comments are skipped.
 */
export function spacesToTabs(text: string, tabWidth: number, grammar?: Grammar): string {
  const width = Math.max(1, Math.floor(tabWidth));
  if (!text.includes(" ")) return text;
  const lines = splitLinesPreservingEol(text);
  let state: GrammarState = INITIAL_GRAMMAR_STATE;
  const out: string[] = [];

  for (const { body, eol } of lines) {
    const { ranges, nextState } = buildProtectedRanges(body, grammar, state);
    state = nextState;
    out.push(convertLineSpacesToTabs(body, width, ranges) + eol);
  }
  return out.join("");
}

export interface TransformPreviewLine {
  line: number;
  before: string;
  after: string;
}

export interface TextTransformPreview {
  changed: boolean;
  changedLines: number;
  totalLines: number;
  previewLines: TransformPreviewLine[];
  warning?: string;
}

/** Build a compact before/after diff preview for a whole-file transform. */
export function previewTextTransform(
  before: string,
  after: string,
  opts?: { maxPreviewLines?: number; warning?: string }
): TextTransformPreview {
  const maxPreview = opts?.maxPreviewLines ?? 50;
  if (before === after) {
    const totalLines = before.length === 0 ? 0 : before.split("\n").length;
    return {
      changed: false,
      changedLines: 0,
      totalLines,
      previewLines: [],
      ...(opts?.warning ? { warning: opts.warning } : {}),
    };
  }
  const beforeLines = before.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const afterLines = after.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const totalLines = Math.max(beforeLines.length, afterLines.length);
  const previewLines: TransformPreviewLine[] = [];
  let changedLines = 0;

  for (let i = 0; i < totalLines; i++) {
    const b = beforeLines[i] ?? "";
    const a = afterLines[i] ?? "";
    if (b !== a) {
      changedLines++;
      if (previewLines.length < maxPreview) {
        previewLines.push({ line: i + 1, before: b, after: a });
      }
    }
  }

  return {
    changed: true,
    changedLines,
    totalLines,
    previewLines,
    ...(opts?.warning ? { warning: opts.warning } : {}),
  };
}
