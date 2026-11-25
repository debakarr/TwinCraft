import type { SearchQuery } from "./types";

export const MAX_PATTERN_LENGTH = 1_000;
export const MAX_MATCH_COUNT = 100_000;
export const LARGE_SEARCH_BYTES = 1024 * 1024; // 1 MB
export const SEARCH_BUDGET_MS = 2_000;
export const SEARCH_DEBOUNCE_MS = 120;
export const PREVIEW_MAX_CHARS = 120;

export type CompileQueryResult =
  | { regex: RegExp }
  | { error: string; caret?: number };

/** Escape RegExp metacharacters so literal text compiles safely under the `u` flag. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * In non-regex multiline mode, translate unescaped `\n` sequences in the query
 * into actual line-break characters while preserving `\\n` as literal `\n`.
 */
export function expandMultilineLiteral(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === "n") {
        out += "\n";
        i++;
        continue;
      }
      if (next === "\\") {
        out += "\\";
        i++;
        continue;
      }
    }
    out += text[i];
  }
  return out;
}

/**
 * Best-effort caret column estimation for common RegExp syntax errors
 * (unclosed group/bracket, dangling escape, leading quantifier).
 */
function inferRegexErrorCaret(pattern: string, message: string): number | undefined {
  const posMatch = /(?:at position|offset)\s+(\d+)/i.exec(message);
  if (posMatch) {
    const idx = Number.parseInt(posMatch[1], 10);
    if (Number.isFinite(idx) && idx >= 0 && idx <= pattern.length) return idx;
  }
  if (/\\ at end of pattern/i.test(message)) {
    return Math.max(0, pattern.length - 1);
  }
  if (/unterminated character class/i.test(message)) {
    let escaped = false;
    let openIdx = -1;
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
      } else if (ch === "[" && openIdx === -1) {
        openIdx = i;
      } else if (ch === "]" && openIdx !== -1) {
        openIdx = -1;
      }
    }
    if (openIdx >= 0) return openIdx;
  }
  if (/unterminated group|missing \)/i.test(message)) {
    const stack: number[] = [];
    let escaped = false;
    let inClass = false;
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
      } else if (inClass) {
        if (ch === "]") inClass = false;
      } else if (ch === "[") {
        inClass = true;
      } else if (ch === "(") {
        stack.push(i);
      } else if (ch === ")" && stack.length > 0) {
        stack.pop();
      }
    }
    if (stack.length > 0) return stack[stack.length - 1];
  }
  if (/nothing to repeat/i.test(message)) {
    const idx = pattern.search(/[+*?]/);
    if (idx >= 0) return idx;
  }
  return undefined;
}

/**
 * Heuristic detector for regex patterns prone to catastrophic backtracking
 * (e.g. `(a+)+`, `(a|aa)+`, `([a-z]+)*$`) so even small documents route them
 * through a terminable worker with the 2 s budget.
 */
export function isPotentiallyBacktrackingRegex(pattern: string): boolean {
  // Nested quantifiers around a group: (...+...)+, (...*...)*, (...{n,m}...)+
  if (/\([^)]*(?:[+*]|\{\d+,\d*\})[^)]*\)\s*(?:[+*]|\{\d+,\d*\})/.test(pattern)) {
    return true;
  }
  // Quantified alternation group: (a|aa)+
  if (/\([^)]*\|[^)]*\)\s*(?:[+*]|\{\d+,\d*\})/.test(pattern)) {
    return true;
  }
  // Repeated wildcards with quantifiers: .*.* or .+.+
  if (/\.[+*][^*+?]*\.[+*]/.test(pattern)) {
    return true;
  }
  return false;
}

/**
 * Compile a `SearchQuery` into a reusable `RegExp` with zero editor/DOM dependencies.
 * Reusable across text views and future folder filename search.
 */
export function compileQuery(q: SearchQuery): CompileQueryResult {
  if (q.text.length === 0) {
    return { error: "Search query cannot be empty." };
  }
  if (q.text.length > MAX_PATTERN_LENGTH) {
    return {
      error: `Search pattern exceeds maximum length (${MAX_PATTERN_LENGTH.toLocaleString()} characters).`,
      caret: MAX_PATTERN_LENGTH,
    };
  }

  let source: string;
  if (q.regex) {
    source = q.text;
  } else {
    const literal = q.multiline ? expandMultilineLiteral(q.text) : q.text;
    source = escapeRegExp(literal);
  }

  // Validate raw user regex first so syntax errors report exact positions on the user's pattern.
  const flags = `g${q.caseSensitive ? "" : "i"}${q.multiline ? "m" : ""}u`;
  if (q.regex) {
    try {
      new RegExp(source, flags);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const caret = inferRegexErrorCaret(source, msg);
      return caret !== undefined ? { error: msg, caret } : { error: msg };
    }
  }

  const pattern = q.wholeWord
    ? `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`
    : source;

  try {
    return { regex: new RegExp(pattern, flags) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const caret = inferRegexErrorCaret(source, msg);
    return caret !== undefined ? { error: msg, caret } : { error: msg };
  }
}
