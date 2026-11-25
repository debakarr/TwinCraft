export type TokenKind =
  | "comment"
  | "string"
  | "keyword"
  | "number"
  | "identifier"
  | "operator"
  | "whitespace"
  | "other";

export const ALL_TOKEN_KINDS: readonly TokenKind[] = [
  "comment",
  "string",
  "keyword",
  "number",
  "identifier",
  "operator",
  "whitespace",
  "other",
];

/** Maximum line length for syntax token highlighting; longer lines skip highlighting spans. */
export const MAX_HIGHLIGHT_LINE_CHARS = 10_000;

export interface TokenSpan {
  /** UTF-16 code unit offset in `raw` (inclusive). */
  start: number;
  /** UTF-16 code unit offset in `raw` (exclusive). */
  end: number;
  kind: TokenKind;
}

export interface GrammarState {
  inBlockComment: boolean;
  inString: string | null;
  /** True when the previous line inside a string ended with an unescaped backslash. */
  stringEscape?: boolean;
  /** Nesting depth for languages with nested block comments (0 when outside). */
  commentDepth?: number;
  /** Opaque per-grammar data. Must be JSON-serializable. */
  extra?: Record<string, unknown>;
}

export interface Grammar {
  id: string;
  label: string;
  lineComment?: string | string[];
  blockComment?: { open: string; close: string; nested?: boolean };
  tokenize(line: string, state: GrammarState): { tokens: TokenSpan[]; state: GrammarState };
  /** Optional indentation hints for issue #6. */
  indentAfter?: RegExp;
  dedentBefore?: RegExp;
}

export const INITIAL_GRAMMAR_STATE: Readonly<GrammarState> = Object.freeze({
  inBlockComment: false,
  inString: null,
  stringEscape: false,
  commentDepth: 0,
});

export interface LineGrammarSpec {
  id: string;
  label: string;
  lineComment?: string | string[];
  blockComment?: { open: string; close: string; nested?: boolean };
  quotes?: string[];
  multilineQuotes?: string[];
  /** When true, single/double quotes only open strings inside `<...>` tags. */
  tagScopedStrings?: boolean;
  /** Allow SQL-style doubled quote escapes (`''` inside `'...'`). */
  doubledQuoteEscape?: boolean;
  /** Enable JSON key classification (`"key":` -> `identifier`). */
  jsonKeys?: boolean;
  /** Enable shell/Ruby best-effort heredoc detection (`<<EOF`, `<<-EOF`, `<<'EOF'`). */
  heredocs?: boolean;
  keywords?: readonly string[];
  caseInsensitiveKeywords?: boolean;
  indentAfter?: RegExp;
  dedentBefore?: RegExp;
}

const OP_CHARS = new Uint8Array(128);
for (const ch of "+-*/%=!<>&|^~?:.") {
  OP_CHARS[ch.charCodeAt(0)] = 1;
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 13 ||
    code === 10 ||
    code === 12 ||
    code === 11 ||
    code === 0xa0
  );
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexDigitCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentPartCode(code: number): boolean {
  return isIdentStartCode(code) || isDigitCode(code);
}

function isMarkupNameStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isMarkupNamePart(code: number): boolean {
  return (
    isMarkupNameStart(code) ||
    isDigitCode(code) ||
    code === 45 || // -
    code === 58 || // :
    code === 46    // .
  );
}

function isOperatorCode(code: number): boolean {
  return code < 128 && OP_CHARS[code] === 1;
}

function matchesAt(line: string, index: number, needle: string): boolean {
  return line.startsWith(needle, index);
}

function pushToken(tokens: TokenSpan[], start: number, end: number, kind: TokenKind): void {
  if (end <= start) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.kind === kind && prev.end === start) {
    prev.end = end;
  } else {
    tokens.push({ start, end, kind });
  }
}

export function isNeutralGrammarState(state: GrammarState): boolean {
  if (state.inBlockComment) return false;
  if (state.inString !== null) return false;
  if (state.stringEscape) return false;
  if (state.commentDepth && state.commentDepth > 0) return false;
  if (state.extra) {
    for (const key in state.extra) {
      const val = state.extra[key];
      if (val !== undefined && val !== false && val !== null) return false;
    }
  }
  return true;
}

function stateCacheKey(state: GrammarState): string {
  if (isNeutralGrammarState(state)) return "";
  const extraStr = state.extra ? JSON.stringify(state.extra) : "";
  return `${state.inBlockComment ? 1 : 0}|${state.inString ?? ""}|${state.stringEscape ? 1 : 0}|${state.commentDepth ?? 0}|${extraStr}`;
}

export interface TokenCacheEntry {
  tokens: TokenSpan[];
  state: GrammarState;
}

const DEFAULT_TOKEN_CACHE_LIMIT = 4096;
const MAX_CACHED_LINE_LEN = 512;

/**
 * Small bounded LRU cache for line tokenization.
 * Neutral-state lines key by `(grammarId, line)` directly; non-neutral lines
 * key by `(grammarId, stateKey, line)`.
 */
export class TokenLruCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, TokenCacheEntry>();

  constructor(maxEntries = DEFAULT_TOKEN_CACHE_LIMIT) {
    this.maxEntries = Math.max(64, maxEntries);
  }

  tokenize(
    grammar: Grammar,
    line: string,
    state: GrammarState
  ): { tokens: TokenSpan[]; state: GrammarState } {
    if (line.length > MAX_CACHED_LINE_LEN) {
      return grammar.tokenize(line, state);
    }
    const sk = stateCacheKey(state);
    const key = sk === "" ? `${grammar.id}\u0000${line}` : `${grammar.id}\u0001${sk}\u0000${line}`;
    const hit = this.map.get(key);
    if (hit) {
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    const res = grammar.tokenize(line, state);
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, res);
    return res;
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

function scanStringEnd(
  line: string,
  from: number,
  delim: string,
  initialEscape: boolean,
  doubledQuoteEscape: boolean
): { end: number; trailingEscape: boolean } {
  let i = from;
  const len = line.length;
  if (initialEscape && i < len) {
    i++;
  }
  const delimLen = delim.length;
  const firstDelimCode = delim.charCodeAt(0);
  while (i < len) {
    const code = line.charCodeAt(i);
    if (code === 92 /* \ */) {
      if (i + 1 >= len) {
        return { end: -1, trailingEscape: true };
      }
      i += 2;
      continue;
    }
    if (code === firstDelimCode && (delimLen === 1 || matchesAt(line, i, delim))) {
      if (
        doubledQuoteEscape &&
        delimLen === 1 &&
        i + 1 < len &&
        line.charCodeAt(i + 1) === firstDelimCode
      ) {
        i += 2;
        continue;
      }
      return { end: i + delimLen, trailingEscape: false };
    }
    i++;
  }
  return { end: -1, trailingEscape: false };
}

function scanBlockComment(
  line: string,
  from: number,
  open: string,
  close: string,
  nested: boolean,
  initialDepth: number
): { end: number; depth: number } {
  const len = line.length;
  if (!nested) {
    const closeIdx = line.indexOf(close, from);
    if (closeIdx === -1) return { end: -1, depth: 1 };
    return { end: closeIdx + close.length, depth: 0 };
  }
  let i = from;
  let depth = Math.max(1, initialDepth);
  while (i < len && depth > 0) {
    const nextClose = line.indexOf(close, i);
    if (nextClose === -1) {
      // Count any remaining nested opens so depth stays accurate across lines.
      let scan = i;
      while (scan < len) {
        const nextOpen = line.indexOf(open, scan);
        if (nextOpen === -1) break;
        depth++;
        scan = nextOpen + open.length;
      }
      return { end: -1, depth };
    }
    const nextOpen = line.indexOf(open, i);
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      i = nextOpen + open.length;
    } else {
      depth--;
      i = nextClose + close.length;
    }
  }
  return depth === 0 ? { end: i, depth: 0 } : { end: -1, depth };
}

interface HeredocMatch {
  opEnd: number;
  delimEnd: number;
  delim: string;
  stripIndent: boolean;
}

/** Best-effort shell/Ruby heredoc starter: `<<EOF`, `<<-EOF`, `<<~EOF`, `<<'EOF'`, `<<"EOF"`, `<< 'EOF'`. */
function matchHeredocStart(line: string, index: number): HeredocMatch | null {
  const len = line.length;
  if (index + 2 >= len || line.charCodeAt(index) !== 60 || line.charCodeAt(index + 1) !== 60) {
    return null;
  }
  // Reject `<<<` (bash here-string)
  if (line.charCodeAt(index + 2) === 60) return null;

  let i = index + 2;
  let stripIndent = false;
  if (i < len && (line.charCodeAt(i) === 45 /* - */ || line.charCodeAt(i) === 126 /* ~ */)) {
    stripIndent = true;
    i++;
  }
  const opEnd = i;
  let hadSpace = false;
  while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) {
    hadSpace = true;
    i++;
  }
  if (i >= len) return null;

  let quoteChar = 0;
  const ch = line.charCodeAt(i);
  if (ch === 39 /* ' */ || ch === 34 /* " */) {
    quoteChar = ch;
    i++;
  } else if (hadSpace && !stripIndent) {
    // Avoid false positives on `a << b` bitshift in Python/Ruby unless quoted or `<<-`/`<<~`.
    return null;
  }

  if (i >= len || !isIdentStartCode(line.charCodeAt(i))) return null;
  const wordStart = i;
  i++;
  while (i < len && isIdentPartCode(line.charCodeAt(i))) i++;
  const delim = line.slice(wordStart, i);

  if (quoteChar !== 0) {
    if (i >= len || line.charCodeAt(i) !== quoteChar) return null;
    i++;
  }

  // Must terminate cleanly (EOL, whitespace, shell separator, or comment).
  if (i < len) {
    const after = line.charCodeAt(i);
    const okAfter =
      isWhitespaceCode(after) ||
      after === 59 /* ; */ ||
      after === 124 /* | */ ||
      after === 38 /* & */ ||
      after === 41 /* ) */ ||
      after === 62 /* > */ ||
      after === 35 /* # */;
    if (!okAfter) return null;
  }

  return { opEnd, delimEnd: i, delim, stripIndent };
}

export function createLineGrammar(spec: LineGrammarSpec): Grammar {
  const lineComments = spec.lineComment
    ? Array.isArray(spec.lineComment)
      ? spec.lineComment
      : [spec.lineComment]
    : [];
  const blockComment = spec.blockComment;
  const quotes = spec.quotes ?? [];
  const multilineQuotes = new Set(spec.multilineQuotes ?? []);
  // Sort quotes longest-first so triple quotes (`"""`, `'''`) match before single quotes.
  const orderedQuotes = [...quotes].sort((a, b) => b.length - a.length);
  const keywordSet = new Set(
    (spec.keywords ?? []).map((kw) => (spec.caseInsensitiveKeywords ? kw.toLowerCase() : kw))
  );
  const doubledQuoteEscape = Boolean(spec.doubledQuoteEscape);
  const jsonKeys = Boolean(spec.jsonKeys);
  const heredocs = Boolean(spec.heredocs);
  const nestedBlock = Boolean(blockComment?.nested);

  const startsCommentAt = (line: string, index: number): boolean => {
    for (let k = 0; k < lineComments.length; k++) {
      if (matchesAt(line, index, lineComments[k])) return true;
    }
    if (blockComment && matchesAt(line, index, blockComment.open)) return true;
    return false;
  };

  const grammar: Grammar = {
    id: spec.id,
    label: spec.label,
    lineComment: spec.lineComment,
    blockComment: spec.blockComment,
    ...(spec.indentAfter ? { indentAfter: spec.indentAfter } : {}),
    ...(spec.dedentBefore ? { dedentBefore: spec.dedentBefore } : {}),
    tokenize(line: string, state: GrammarState): { tokens: TokenSpan[]; state: GrammarState } {
      const len = line.length;
      const tokens: TokenSpan[] = [];

      // Heredoc continuation (entire line is string until delimiter line).
      if (heredocs && typeof state.extra?.heredocDelim === "string") {
        const delim = state.extra.heredocDelim;
        const stripIndent = Boolean(state.extra.heredocStripIndent);
        if (len > 0) pushToken(tokens, 0, len, "string");
        const candidate = stripIndent ? line.replace(/^[ \t]+/, "") : line;
        if (candidate === delim) {
          return { tokens, state: INITIAL_GRAMMAR_STATE };
        }
        return { tokens, state };
      }

      if (len === 0) {
        if (state.inString !== null && !multilineQuotes.has(state.inString) && !state.stringEscape) {
          return { tokens, state: INITIAL_GRAMMAR_STATE };
        }
        if (state.stringEscape) {
          return {
            tokens,
            state: {
              ...state,
              stringEscape: false,
              inString:
                state.inString !== null && multilineQuotes.has(state.inString)
                  ? state.inString
                  : null,
            },
          };
        }
        return { tokens, state };
      }

      let inBlockComment = state.inBlockComment;
      let commentDepth = inBlockComment ? Math.max(1, state.commentDepth ?? 1) : 0;
      let inString = state.inString;
      let stringEscape = Boolean(state.stringEscape);
      let inTag = spec.tagScopedStrings ? Boolean(state.extra?.inTag) : false;
      let pendingHeredoc: { delim: string; stripIndent: boolean } | null = null;
      let i = 0;

      while (i < len) {
        if (inBlockComment && blockComment) {
          const res = scanBlockComment(line, i, blockComment.open, blockComment.close, nestedBlock, commentDepth);
          if (res.end === -1) {
            pushToken(tokens, i, len, "comment");
            commentDepth = res.depth;
            i = len;
            break;
          }
          pushToken(tokens, i, res.end, "comment");
          i = res.end;
          inBlockComment = false;
          commentDepth = 0;
          continue;
        }

        if (inString !== null) {
          const res = scanStringEnd(line, i, inString, stringEscape, doubledQuoteEscape);
          if (res.end === -1) {
            pushToken(tokens, i, len, "string");
            i = len;
            if (multilineQuotes.has(inString) || res.trailingEscape) {
              stringEscape = res.trailingEscape;
            } else {
              inString = null;
              stringEscape = false;
            }
            break;
          }
          pushToken(tokens, i, res.end, "string");
          i = res.end;
          inString = null;
          stringEscape = false;
          continue;
        }

        const code = line.charCodeAt(i);

        // Whitespace run
        if (isWhitespaceCode(code)) {
          const start = i;
          i++;
          while (i < len && isWhitespaceCode(line.charCodeAt(i))) i++;
          pushToken(tokens, start, i, "whitespace");
          continue;
        }

        // Line comment
        let matchedLineComment = false;
        for (let lcIdx = 0; lcIdx < lineComments.length; lcIdx++) {
          if (matchesAt(line, i, lineComments[lcIdx])) {
            pushToken(tokens, i, len, "comment");
            i = len;
            matchedLineComment = true;
            break;
          }
        }
        if (matchedLineComment) break;

        // Block comment start
        if (blockComment && matchesAt(line, i, blockComment.open)) {
          const start = i;
          const res = scanBlockComment(
            line,
            i + blockComment.open.length,
            blockComment.open,
            blockComment.close,
            nestedBlock,
            1
          );
          if (res.end === -1) {
            pushToken(tokens, start, len, "comment");
            i = len;
            inBlockComment = true;
            commentDepth = res.depth;
            break;
          }
          pushToken(tokens, start, res.end, "comment");
          i = res.end;
          continue;
        }

        // Heredoc start (shell/Ruby)
        if (heredocs && code === 60 && !pendingHeredoc) {
          const hd = matchHeredocStart(line, i);
          if (hd) {
            pushToken(tokens, i, hd.opEnd, "operator");
            let wsEnd = hd.opEnd;
            while (wsEnd < hd.delimEnd && isWhitespaceCode(line.charCodeAt(wsEnd))) wsEnd++;
            if (wsEnd > hd.opEnd) pushToken(tokens, hd.opEnd, wsEnd, "whitespace");
            pushToken(tokens, wsEnd, hd.delimEnd, "string");
            pendingHeredoc = { delim: hd.delim, stripIndent: hd.stripIndent };
            i = hd.delimEnd;
            continue;
          }
        }

        // Tag boundaries for tag-scoped grammars
        if (spec.tagScopedStrings) {
          if (code === 60 /* < */) {
            inTag = true;
            pushToken(tokens, i, i + 1, "operator");
            i++;
            continue;
          }
          if (code === 62 /* > */) {
            inTag = false;
            pushToken(tokens, i, i + 1, "operator");
            i++;
            continue;
          }
        }

        // Strings
        if (orderedQuotes.length > 0 && (!spec.tagScopedStrings || inTag)) {
          let matchedQuote: string | null = null;
          for (let qIdx = 0; qIdx < orderedQuotes.length; qIdx++) {
            const q = orderedQuotes[qIdx];
            if (code === q.charCodeAt(0) && (q.length === 1 || matchesAt(line, i, q))) {
              matchedQuote = q;
              break;
            }
          }
          if (matchedQuote !== null) {
            const start = i;
            const res = scanStringEnd(
              line,
              i + matchedQuote.length,
              matchedQuote,
              false,
              doubledQuoteEscape
            );
            if (res.end === -1) {
              pushToken(tokens, start, len, "string");
              i = len;
              if (multilineQuotes.has(matchedQuote) || res.trailingEscape) {
                inString = matchedQuote;
                stringEscape = res.trailingEscape;
              }
              break;
            }
            let kind: TokenKind = "string";
            if (jsonKeys && matchedQuote === '"') {
              let look = res.end;
              while (look < len && (line.charCodeAt(look) === 32 || line.charCodeAt(look) === 9)) {
                look++;
              }
              if (look < len && line.charCodeAt(look) === 58 /* : */) {
                kind = "identifier";
              }
            }
            pushToken(tokens, start, res.end, kind);
            i = res.end;
            continue;
          }
        }

        // Numbers
        if (isDigitCode(code)) {
          const start = i;
          if (code === 48 && i + 1 < len) {
            const next = line.charCodeAt(i + 1);
            if (next === 120 || next === 88 /* x/X */) {
              i += 2;
              while (i < len && (isHexDigitCode(line.charCodeAt(i)) || line.charCodeAt(i) === 95)) {
                i++;
              }
              pushToken(tokens, start, i, "number");
              continue;
            }
            if (next === 98 || next === 66 /* b/B */) {
              i += 2;
              while (i < len && (line.charCodeAt(i) === 48 || line.charCodeAt(i) === 49 || line.charCodeAt(i) === 95)) {
                i++;
              }
              pushToken(tokens, start, i, "number");
              continue;
            }
            if (next === 111 || next === 79 /* o/O */) {
              i += 2;
              while (i < len && ((line.charCodeAt(i) >= 48 && line.charCodeAt(i) <= 55) || line.charCodeAt(i) === 95)) {
                i++;
              }
              pushToken(tokens, start, i, "number");
              continue;
            }
          }
          while (i < len && (isDigitCode(line.charCodeAt(i)) || line.charCodeAt(i) === 95)) i++;
          if (i < len && line.charCodeAt(i) === 46 /* . */ && i + 1 < len && isDigitCode(line.charCodeAt(i + 1))) {
            i++;
            while (i < len && (isDigitCode(line.charCodeAt(i)) || line.charCodeAt(i) === 95)) i++;
          }
          if (i < len && (line.charCodeAt(i) === 101 || line.charCodeAt(i) === 69 /* e/E */)) {
            let exp = i + 1;
            if (exp < len && (line.charCodeAt(exp) === 43 || line.charCodeAt(exp) === 45)) exp++;
            if (exp < len && isDigitCode(line.charCodeAt(exp))) {
              i = exp + 1;
              while (i < len && (isDigitCode(line.charCodeAt(i)) || line.charCodeAt(i) === 95)) i++;
            }
          }
          pushToken(tokens, start, i, "number");
          continue;
        }

        // Identifiers & keywords
        if (isIdentStartCode(code)) {
          const start = i;
          i++;
          while (i < len && isIdentPartCode(line.charCodeAt(i))) i++;
          const word = line.slice(start, i);
          const lookup = spec.caseInsensitiveKeywords ? word.toLowerCase() : word;
          pushToken(tokens, start, i, keywordSet.has(lookup) ? "keyword" : "identifier");
          continue;
        }

        // Operators (stop before any comment delimiter, heredoc, or markup tag delimiter)
        if (isOperatorCode(code)) {
          const start = i;
          i++;
          while (
            i < len &&
            isOperatorCode(line.charCodeAt(i)) &&
            !startsCommentAt(line, i) &&
            !(spec.tagScopedStrings && (line.charCodeAt(i) === 60 || line.charCodeAt(i) === 62)) &&
            !(heredocs && line.charCodeAt(i) === 60 && line.charCodeAt(i + 1) === 60)
          ) {
            i++;
          }
          pushToken(tokens, start, i, "operator");
          continue;
        }

        // Other punctuation / characters
        pushToken(tokens, i, i + 1, "other");
        i++;
      }

      if (
        !inBlockComment &&
        inString === null &&
        !stringEscape &&
        commentDepth === 0 &&
        !inTag &&
        !pendingHeredoc
      ) {
        return { tokens, state: INITIAL_GRAMMAR_STATE };
      }

      const nextState: GrammarState = {
        inBlockComment,
        inString,
        stringEscape,
        commentDepth,
        ...(spec.tagScopedStrings || pendingHeredoc
          ? {
              extra: {
                ...(spec.tagScopedStrings ? { inTag } : {}),
                ...(pendingHeredoc
                  ? {
                      heredocDelim: pendingHeredoc.delim,
                      heredocStripIndent: pendingHeredoc.stripIndent,
                    }
                  : {}),
              },
            }
          : {}),
      };

      return { tokens, state: nextState };
    },
  };

  return grammar;
}

/**
 * Extend an existing `Grammar` with additional keywords (e.g. per-format keyword lists)
 * without re-implementing comment/string state tracking.
 */
export function extendGrammarKeywords(
  base: Grammar,
  extraKeywords: readonly string[],
  options?: { id?: string; label?: string; caseInsensitive?: boolean }
): Grammar {
  const extraSet = new Set(
    extraKeywords.map((kw) => (options?.caseInsensitive ? kw.toLowerCase() : kw))
  );
  return {
    ...base,
    id: options?.id ?? base.id,
    label: options?.label ?? base.label,
    tokenize(line: string, state: GrammarState) {
      const res = base.tokenize(line, state);
      if (extraSet.size === 0 || res.tokens.length === 0) return res;
      let changed = false;
      const mapped = res.tokens.map((span) => {
        if (span.kind !== "identifier") return span;
        const word = line.slice(span.start, span.end);
        const lookup = options?.caseInsensitive ? word.toLowerCase() : word;
        if (extraSet.has(lookup)) {
          changed = true;
          return { start: span.start, end: span.end, kind: "keyword" as const };
        }
        return span;
      });
      return changed ? { tokens: mapped, state: res.state } : res;
    },
  };
}

/** Dedicated O(n) line-state grammar for HTML, XML, and SVG. */
export const MARKUP_GRAMMAR: Grammar = {
  id: "markup",
  label: "Markup (HTML/XML)",
  blockComment: { open: "<!--", close: "-->" },
  tokenize(line: string, state: GrammarState): { tokens: TokenSpan[]; state: GrammarState } {
    const len = line.length;
    const tokens: TokenSpan[] = [];
    if (len === 0) return { tokens, state };

    let inBlockComment = state.inBlockComment;
    let inString = state.inString;
    let inTag = Boolean(state.extra?.inTag);
    let expectTagName = Boolean(state.extra?.expectTagName);
    let i = 0;

    while (i < len) {
      if (inBlockComment) {
        const closeIdx = line.indexOf("-->", i);
        if (closeIdx === -1) {
          pushToken(tokens, i, len, "comment");
          i = len;
          break;
        }
        pushToken(tokens, i, closeIdx + 3, "comment");
        i = closeIdx + 3;
        inBlockComment = false;
        continue;
      }

      if (inString !== null) {
        const closeIdx = line.indexOf(inString, i);
        if (closeIdx === -1) {
          pushToken(tokens, i, len, "string");
          i = len;
          break;
        }
        pushToken(tokens, i, closeIdx + 1, "string");
        i = closeIdx + 1;
        inString = null;
        continue;
      }

      const code = line.charCodeAt(i);

      if (isWhitespaceCode(code)) {
        const start = i;
        i++;
        while (i < len && isWhitespaceCode(line.charCodeAt(i))) i++;
        pushToken(tokens, start, i, "whitespace");
        continue;
      }

      // HTML/XML comment start
      if (code === 60 && matchesAt(line, i, "<!--")) {
        const closeIdx = line.indexOf("-->", i + 4);
        if (closeIdx === -1) {
          pushToken(tokens, i, len, "comment");
          i = len;
          inBlockComment = true;
          break;
        }
        pushToken(tokens, i, closeIdx + 3, "comment");
        i = closeIdx + 3;
        continue;
      }

      if (!inTag) {
        if (code === 60 /* < */) {
          const start = i;
          i++;
          if (i < len) {
            const next = line.charCodeAt(i);
            if (next === 47 /* / */ || next === 33 /* ! */ || next === 63 /* ? */) {
              i++;
            }
          }
          pushToken(tokens, start, i, "operator");
          inTag = true;
          expectTagName = true;
          continue;
        }
        const start = i;
        i++;
        while (i < len) {
          const c = line.charCodeAt(i);
          if (c === 60 || isWhitespaceCode(c)) break;
          i++;
        }
        pushToken(tokens, start, i, "other");
        continue;
      }

      // Inside <...> tag
      if (
        (code === 47 /* / */ || code === 63 /* ? */) &&
        i + 1 < len &&
        line.charCodeAt(i + 1) === 62 /* > */
      ) {
        pushToken(tokens, i, i + 2, "operator");
        i += 2;
        inTag = false;
        expectTagName = false;
        continue;
      }
      if (code === 62 /* > */) {
        pushToken(tokens, i, i + 1, "operator");
        i++;
        inTag = false;
        expectTagName = false;
        continue;
      }
      if (code === 61 /* = */) {
        pushToken(tokens, i, i + 1, "operator");
        i++;
        expectTagName = false;
        continue;
      }
      if (code === 34 /* " */ || code === 39 /* ' */) {
        const delim = code === 34 ? '"' : "'";
        const closeIdx = line.indexOf(delim, i + 1);
        expectTagName = false;
        if (closeIdx === -1) {
          pushToken(tokens, i, len, "string");
          i = len;
          inString = delim;
          break;
        }
        pushToken(tokens, i, closeIdx + 1, "string");
        i = closeIdx + 1;
        continue;
      }
      if (isMarkupNameStart(code)) {
        const start = i;
        i++;
        while (i < len && isMarkupNamePart(line.charCodeAt(i))) i++;
        pushToken(tokens, start, i, expectTagName ? "keyword" : "identifier");
        expectTagName = false;
        continue;
      }

      pushToken(tokens, i, i + 1, "other");
      expectTagName = false;
      i++;
    }

    if (!inBlockComment && inString === null && !inTag) {
      return { tokens, state: INITIAL_GRAMMAR_STATE };
    }
    return {
      tokens,
      state: {
        inBlockComment,
        inString,
        stringEscape: false,
        commentDepth: inBlockComment ? 1 : 0,
        extra: { inTag, expectTagName },
      },
    };
  },
};

/** Parse a CommonMark opening or closing code fence (up to 3 leading spaces, 3+ `` ` `` or `~`). */
function parseMarkdownFence(
  line: string
): { char: "`" | "~"; len: number; isClosingCandidate: boolean } | null {
  const n = line.length;
  let i = 0;
  while (i < n && i < 3 && line.charCodeAt(i) === 32) i++;
  if (i >= n) return null;
  const code = line.charCodeAt(i);
  if (code !== 96 /* ` */ && code !== 126 /* ~ */) return null;
  const start = i;
  while (i < n && line.charCodeAt(i) === code) i++;
  const fenceLen = i - start;
  if (fenceLen < 3) return null;

  let onlyTrailingWs = true;
  for (let k = i; k < n; k++) {
    const c = line.charCodeAt(k);
    if (c !== 32 && c !== 9 && c !== 13) {
      onlyTrailingWs = false;
      if (code === 96 && c === 96) {
        // CommonMark forbids backticks in backtick fence info strings.
        return null;
      }
    }
  }
  return {
    char: code === 96 ? "`" : "~",
    len: fenceLen,
    isClosingCandidate: onlyTrailingWs,
  };
}

/** Dedicated O(n) line-state grammar for Markdown and MDX. */
export const MARKDOWN_GRAMMAR: Grammar = {
  id: "markdown",
  label: "Markdown",
  blockComment: { open: "<!--", close: "-->" },
  tokenize(line: string, state: GrammarState): { tokens: TokenSpan[]; state: GrammarState } {
    const len = line.length;
    const tokens: TokenSpan[] = [];

    // 1. Inside fenced code block
    const activeFenceChar = state.extra?.fenceChar;
    const activeFenceLen = state.extra?.fenceLen;
    if (
      (activeFenceChar === "`" || activeFenceChar === "~") &&
      typeof activeFenceLen === "number"
    ) {
      if (len > 0) pushToken(tokens, 0, len, "string");
      const closing = parseMarkdownFence(line);
      if (
        closing &&
        closing.isClosingCandidate &&
        closing.char === activeFenceChar &&
        closing.len >= activeFenceLen
      ) {
        return { tokens, state: INITIAL_GRAMMAR_STATE };
      }
      return { tokens, state };
    }

    if (len === 0) return { tokens, state };

    // 2. Opening fenced code block (when not in an HTML comment)
    if (!state.inBlockComment) {
      const opening = parseMarkdownFence(line);
      if (opening) {
        pushToken(tokens, 0, len, "string");
        return {
          tokens,
          state: {
            inBlockComment: false,
            inString: null,
            stringEscape: false,
            commentDepth: 0,
            extra: { fenceChar: opening.char, fenceLen: opening.len },
          },
        };
      }
    }

    let inBlockComment = state.inBlockComment;
    let i = 0;

    // 3. ATX Heading detection (`# `, `## `, ... up to 6 `#`)
    let isHeading = false;
    if (!inBlockComment) {
      let h = 0;
      while (h < len && h < 3 && line.charCodeAt(h) === 32) h++;
      const hashStart = h;
      while (h < len && line.charCodeAt(h) === 35 /* # */) h++;
      const hashCount = h - hashStart;
      if (
        hashCount >= 1 &&
        hashCount <= 6 &&
        (h === len || line.charCodeAt(h) === 32 || line.charCodeAt(h) === 9)
      ) {
        isHeading = true;
        if (hashStart > 0) pushToken(tokens, 0, hashStart, "whitespace");
        pushToken(tokens, hashStart, h, "keyword");
        i = h;
      }
    }

    // Track failed closing delimiter searches so adversarial lines never go O(n^2).
    const failedBacktickLens = new Set<number>();
    let failedBoldStar = false;
    let failedBoldUnder = false;
    let failedItalicStar = false;

    while (i < len) {
      if (inBlockComment) {
        const closeIdx = line.indexOf("-->", i);
        if (closeIdx === -1) {
          pushToken(tokens, i, len, "comment");
          i = len;
          break;
        }
        pushToken(tokens, i, closeIdx + 3, "comment");
        i = closeIdx + 3;
        inBlockComment = false;
        continue;
      }

      const code = line.charCodeAt(i);

      if (isWhitespaceCode(code)) {
        const start = i;
        i++;
        while (i < len && isWhitespaceCode(line.charCodeAt(i))) i++;
        pushToken(tokens, start, i, "whitespace");
        continue;
      }

      // HTML comment
      if (code === 60 && matchesAt(line, i, "<!--")) {
        const closeIdx = line.indexOf("-->", i + 4);
        if (closeIdx === -1) {
          pushToken(tokens, i, len, "comment");
          i = len;
          inBlockComment = true;
          break;
        }
        pushToken(tokens, i, closeIdx + 3, "comment");
        i = closeIdx + 3;
        continue;
      }

      // Inline code (`...` or ``...``)
      if (code === 96 /* ` */) {
        const start = i;
        while (i < len && line.charCodeAt(i) === 96) i++;
        const tickCount = i - start;
        if (!failedBacktickLens.has(tickCount)) {
          let search = i;
          let foundEnd = -1;
          while (search < len) {
            const idx = line.indexOf("`", search);
            if (idx === -1) break;
            let runEnd = idx;
            while (runEnd < len && line.charCodeAt(runEnd) === 96) runEnd++;
            if (runEnd - idx === tickCount) {
              foundEnd = runEnd;
              break;
            }
            search = runEnd;
          }
          if (foundEnd !== -1) {
            pushToken(tokens, start, foundEnd, "string");
            i = foundEnd;
            continue;
          }
          failedBacktickLens.add(tickCount);
        }
        pushToken(tokens, start, i, isHeading ? "keyword" : "other");
        continue;
      }

      // Emphasis (**bold**, __bold__, *italic*) outside headings
      if (!isHeading) {
        if (
          code === 42 /* * */ &&
          i + 1 < len &&
          line.charCodeAt(i + 1) === 42 &&
          !failedBoldStar
        ) {
          const closeIdx = line.indexOf("**", i + 2);
          if (closeIdx > i + 2) {
            pushToken(tokens, i, closeIdx + 2, "keyword");
            i = closeIdx + 2;
            continue;
          }
          failedBoldStar = true;
        } else if (
          code === 95 /* _ */ &&
          i + 1 < len &&
          line.charCodeAt(i + 1) === 95 &&
          !failedBoldUnder
        ) {
          const closeIdx = line.indexOf("__", i + 2);
          if (closeIdx > i + 2) {
            pushToken(tokens, i, closeIdx + 2, "keyword");
            i = closeIdx + 2;
            continue;
          }
          failedBoldUnder = true;
        } else if (
          code === 42 /* * */ &&
          i + 1 < len &&
          !isWhitespaceCode(line.charCodeAt(i + 1)) &&
          line.charCodeAt(i + 1) !== 42 &&
          !failedItalicStar
        ) {
          const closeIdx = line.indexOf("*", i + 1);
          if (closeIdx > i + 1 && !isWhitespaceCode(line.charCodeAt(closeIdx - 1))) {
            pushToken(tokens, i, closeIdx + 1, "keyword");
            i = closeIdx + 1;
            continue;
          }
          failedItalicStar = true;
        }
      }

      const start = i;
      i++;
      while (i < len) {
        const c = line.charCodeAt(i);
        if (
          isWhitespaceCode(c) ||
          c === 96 /* ` */ ||
          c === 60 /* < */ ||
          (!isHeading && (c === 42 /* * */ || c === 95 /* _ */))
        ) {
          break;
        }
        i++;
      }
      pushToken(tokens, start, i, isHeading ? "keyword" : "other");
    }

    if (!inBlockComment) {
      return { tokens, state: INITIAL_GRAMMAR_STATE };
    }
    return {
      tokens,
      state: {
        inBlockComment: true,
        inString: null,
        stringEscape: false,
        commentDepth: 1,
      },
    };
  },
};

/** Plain-text grammar: splits whitespace vs other, no comments/strings/keywords. */
export const NONE_GRAMMAR: Grammar = {
  id: "none",
  label: "Plain Text",
  tokenize(line: string, _state: GrammarState): { tokens: TokenSpan[]; state: GrammarState } {
    const len = line.length;
    const tokens: TokenSpan[] = [];
    let i = 0;
    while (i < len) {
      const start = i;
      if (isWhitespaceCode(line.charCodeAt(i))) {
        i++;
        while (i < len && isWhitespaceCode(line.charCodeAt(i))) i++;
        tokens.push({ start, end: i, kind: "whitespace" });
      } else {
        i++;
        while (i < len && !isWhitespaceCode(line.charCodeAt(i))) i++;
        tokens.push({ start, end: i, kind: "other" });
      }
    }
    return { tokens, state: INITIAL_GRAMMAR_STATE };
  },
};

export const C_FAMILY_GRAMMAR: Grammar = createLineGrammar({
  id: "c-family",
  label: "C-Family",
  lineComment: "//",
  blockComment: { open: "/*", close: "*/" },
  quotes: ['"', "'", "`"],
  multilineQuotes: ["`"],
  indentAfter: /[{[(]\s*$/,
  dedentBefore: /^\s*[}\])]/,
  keywords: [
    "abstract", "as", "async", "await", "bool", "boolean", "break", "byte", "case",
    "catch", "chan", "char", "class", "const", "continue", "crate", "debugger", "default",
    "defer", "delete", "do", "double", "dyn", "echo", "else", "enum", "export", "extends",
    "extern", "fallthrough", "false", "final", "finally", "float", "fn", "for", "from",
    "fun", "func", "function", "go", "goto", "guard", "if", "impl", "implements", "import",
    "in", "inline", "instanceof", "int", "interface", "internal", "is", "keyof", "let",
    "long", "loop", "map", "match", "mod", "move", "mut", "namespace", "new", "nil", "null",
    "number", "object", "of", "override", "package", "private", "protected", "protocol",
    "pub", "public", "range", "readonly", "ref", "require", "return", "satisfies", "sealed",
    "select", "self", "Self", "short", "signed", "sizeof", "static", "string", "struct",
    "super", "switch", "symbol", "template", "this", "throw", "throws", "trait", "true",
    "try", "type", "typedef", "typeof", "uint", "undefined", "union", "unsafe", "unsigned",
    "use", "using", "val", "var", "virtual", "void", "volatile", "when", "where", "while",
    "yield",
  ],
});

export const JSON_GRAMMAR: Grammar = createLineGrammar({
  id: "json",
  label: "JSON",
  lineComment: "//",
  blockComment: { open: "/*", close: "*/" },
  quotes: ['"'],
  jsonKeys: true,
  indentAfter: /[{[]\s*$/,
  dedentBefore: /^\s*[}\]]/,
  keywords: ["true", "false", "null"],
});

export const HASH_GRAMMAR: Grammar = createLineGrammar({
  id: "hash",
  label: "Hash (#)",
  lineComment: "#",
  quotes: ['"""', "'''", '"', "'"],
  multilineQuotes: ['"""', "'''"],
  heredocs: true,
  indentAfter: /[:{(\[]\s*$/,
  dedentBefore: /^\s*[}\])]/,
  keywords: [
    "and", "as", "assert", "async", "await", "begin", "break", "case", "class", "continue",
    "def", "del", "do", "done", "elif", "else", "elsif", "end", "ensure", "esac", "except",
    "export", "false", "False", "fi", "finally", "for", "from", "function", "global", "if",
    "import", "in", "is", "lambda", "local", "match", "module", "my", "next", "nil", "None",
    "nonlocal", "not", "null", "or", "our", "pass", "raise", "readonly", "redo", "rescue",
    "retry", "return", "select", "self", "sub", "super", "then", "true", "True", "try",
    "undef", "unless", "until", "use", "when", "while", "with", "yield",
  ],
});

export const SQL_GRAMMAR: Grammar = createLineGrammar({
  id: "sql",
  label: "SQL",
  lineComment: "--",
  blockComment: { open: "/*", close: "*/" },
  quotes: ["'", '"', "`"],
  doubledQuoteEscape: true,
  caseInsensitiveKeywords: true,
  keywords: [
    "all", "alter", "and", "as", "asc", "begin", "between", "by", "case", "check", "commit",
    "constraint", "create", "cross", "default", "delete", "desc", "distinct", "drop", "else",
    "end", "exists", "false", "foreign", "from", "full", "group", "having", "in", "index",
    "inner", "insert", "into", "is", "join", "key", "left", "like", "limit", "not", "null",
    "offset", "on", "or", "order", "outer", "primary", "recursive", "references", "returning",
    "right", "rollback", "select", "set", "table", "then", "transaction", "true", "union",
    "unique", "update", "values", "view", "when", "where", "with",
  ],
});

export const BUILTIN_GRAMMARS: readonly Grammar[] = [
  C_FAMILY_GRAMMAR,
  JSON_GRAMMAR,
  HASH_GRAMMAR,
  SQL_GRAMMAR,
  MARKUP_GRAMMAR,
  MARKDOWN_GRAMMAR,
  NONE_GRAMMAR,
];

const grammarRegistry = new Map<string, Grammar>(
  BUILTIN_GRAMMARS.map((g) => [g.id, g])
);

export function getGrammar(id: string): Grammar | undefined {
  return grammarRegistry.get(id);
}

export function listGrammars(): Grammar[] {
  return Array.from(grammarRegistry.values());
}

export function registerGrammar(grammar: Grammar): void {
  grammarRegistry.set(grammar.id, grammar);
}
