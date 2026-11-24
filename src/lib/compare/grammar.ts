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
  /** Opaque per-grammar data. Must be JSON-serializable. */
  extra?: Record<string, unknown>;
}

export interface Grammar {
  id: string;
  label: string;
  lineComment?: string | string[];
  blockComment?: { open: string; close: string };
  tokenize(line: string, state: GrammarState): { tokens: TokenSpan[]; state: GrammarState };
}

export const INITIAL_GRAMMAR_STATE: Readonly<GrammarState> = Object.freeze({
  inBlockComment: false,
  inString: null,
});

interface LineGrammarSpec {
  id: string;
  label: string;
  lineComment?: string | string[];
  blockComment?: { open: string; close: string };
  quotes?: string[];
  multilineQuotes?: string[];
  /** When true, single/double quotes only open strings inside `<...>` tags. */
  tagScopedStrings?: boolean;
  /** Allow SQL-style doubled quote escapes (`''` inside `'...'`). */
  doubledQuoteEscape?: boolean;
  keywords?: readonly string[];
  caseInsensitiveKeywords?: boolean;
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

function isOperatorChar(ch: string): boolean {
  return "+-*/%=!<>&|^~?:.".includes(ch);
}

function matchesAt(line: string, index: number, needle: string): boolean {
  return line.startsWith(needle, index);
}

function createLineGrammar(spec: LineGrammarSpec): Grammar {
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

  const startsCommentAt = (line: string, index: number): boolean => {
    for (const lc of lineComments) {
      if (matchesAt(line, index, lc)) return true;
    }
    if (blockComment && matchesAt(line, index, blockComment.open)) return true;
    return false;
  };

  const scanStringEnd = (line: string, from: number, delim: string): number => {
    let i = from;
    const len = line.length;
    while (i < len) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (matchesAt(line, i, delim)) {
        if (
          spec.doubledQuoteEscape &&
          delim.length === 1 &&
          matchesAt(line, i + 1, delim)
        ) {
          i += 2;
          continue;
        }
        return i + delim.length;
      }
      i++;
    }
    return -1;
  };

  return {
    id: spec.id,
    label: spec.label,
    lineComment: spec.lineComment,
    blockComment: spec.blockComment,
    tokenize(line: string, state: GrammarState): { tokens: TokenSpan[]; state: GrammarState } {
      const tokens: TokenSpan[] = [];
      let inBlockComment = state.inBlockComment;
      let inString = state.inString;
      let inTag = spec.tagScopedStrings ? Boolean(state.extra?.inTag) : false;

      const len = line.length;
      let i = 0;

      const push = (start: number, end: number, kind: TokenKind) => {
        if (end <= start) return;
        const prev = tokens[tokens.length - 1];
        if (prev && prev.kind === kind && prev.end === start) {
          prev.end = end;
        } else {
          tokens.push({ start, end, kind });
        }
      };

      while (i < len) {
        if (inBlockComment && blockComment) {
          const closeIdx = line.indexOf(blockComment.close, i);
          if (closeIdx === -1) {
            push(i, len, "comment");
            i = len;
            break;
          }
          const end = closeIdx + blockComment.close.length;
          push(i, end, "comment");
          i = end;
          inBlockComment = false;
          continue;
        }

        if (inString !== null) {
          const end = scanStringEnd(line, i, inString);
          if (end === -1) {
            push(i, len, "string");
            i = len;
            if (!multilineQuotes.has(inString)) inString = null;
            break;
          }
          push(i, end, "string");
          i = end;
          inString = null;
          continue;
        }

        const code = line.charCodeAt(i);

        // Whitespace run
        if (isWhitespaceCode(code)) {
          const start = i;
          while (i < len && isWhitespaceCode(line.charCodeAt(i))) i++;
          push(start, i, "whitespace");
          continue;
        }

        // Line comment
        let matchedLineComment = false;
        for (const lc of lineComments) {
          if (matchesAt(line, i, lc)) {
            push(i, len, "comment");
            i = len;
            matchedLineComment = true;
            break;
          }
        }
        if (matchedLineComment) break;

        // Block comment start
        if (blockComment && matchesAt(line, i, blockComment.open)) {
          const closeIdx = line.indexOf(blockComment.close, i + blockComment.open.length);
          if (closeIdx === -1) {
            push(i, len, "comment");
            i = len;
            inBlockComment = true;
            break;
          }
          const end = closeIdx + blockComment.close.length;
          push(i, end, "comment");
          i = end;
          continue;
        }

        // Tag boundaries for markup grammars
        if (spec.tagScopedStrings) {
          if (line[i] === "<") {
            inTag = true;
            push(i, i + 1, "operator");
            i++;
            continue;
          }
          if (line[i] === ">") {
            inTag = false;
            push(i, i + 1, "operator");
            i++;
            continue;
          }
        }

        // Strings
        if (orderedQuotes.length > 0 && (!spec.tagScopedStrings || inTag)) {
          let matchedQuote: string | null = null;
          for (const q of orderedQuotes) {
            if (matchesAt(line, i, q)) {
              matchedQuote = q;
              break;
            }
          }
          if (matchedQuote !== null) {
            const start = i;
            const end = scanStringEnd(line, i + matchedQuote.length, matchedQuote);
            if (end === -1) {
              push(start, len, "string");
              i = len;
              if (multilineQuotes.has(matchedQuote)) inString = matchedQuote;
              break;
            }
            push(start, end, "string");
            i = end;
            continue;
          }
        }

        // Numbers
        if (isDigitCode(code)) {
          const start = i;
          if (code === 48 && i + 1 < len && (line[i + 1] === "x" || line[i + 1] === "X")) {
            i += 2;
            while (i < len && (isHexDigitCode(line.charCodeAt(i)) || line[i] === "_")) i++;
          } else {
            while (i < len && (isDigitCode(line.charCodeAt(i)) || line[i] === "_")) i++;
            if (i < len && line[i] === "." && i + 1 < len && isDigitCode(line.charCodeAt(i + 1))) {
              i++;
              while (i < len && (isDigitCode(line.charCodeAt(i)) || line[i] === "_")) i++;
            }
            if (i < len && (line[i] === "e" || line[i] === "E")) {
              let exp = i + 1;
              if (exp < len && (line[exp] === "+" || line[exp] === "-")) exp++;
              if (exp < len && isDigitCode(line.charCodeAt(exp))) {
                i = exp + 1;
                while (i < len && (isDigitCode(line.charCodeAt(i)) || line[i] === "_")) i++;
              }
            }
          }
          push(start, i, "number");
          continue;
        }

        // Identifiers & keywords
        if (isIdentStartCode(code)) {
          const start = i;
          i++;
          while (i < len && isIdentPartCode(line.charCodeAt(i))) i++;
          const word = line.slice(start, i);
          const lookup = spec.caseInsensitiveKeywords ? word.toLowerCase() : word;
          push(start, i, keywordSet.has(lookup) ? "keyword" : "identifier");
          continue;
        }

        // Operators (stop before any comment delimiter or markup tag delimiter)
        if (isOperatorChar(line[i])) {
          const start = i;
          i++;
          while (
            i < len &&
            isOperatorChar(line[i]) &&
            !startsCommentAt(line, i) &&
            !(spec.tagScopedStrings && (line[i] === "<" || line[i] === ">"))
          ) {
            i++;
          }
          push(start, i, "operator");
          continue;
        }

        // Other punctuation / characters
        push(i, i + 1, "other");
        i++;
      }

      const nextState: GrammarState = spec.tagScopedStrings
        ? { inBlockComment, inString, extra: { inTag } }
        : { inBlockComment, inString };

      return { tokens, state: nextState };
    },
  };
}

export const C_FAMILY_GRAMMAR: Grammar = createLineGrammar({
  id: "c-family",
  label: "C-Family",
  lineComment: "//",
  blockComment: { open: "/*", close: "*/" },
  quotes: ['"', "'", "`"],
  multilineQuotes: ["`"],
  keywords: [
    "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
    "default", "do", "else", "enum", "export", "extends", "false", "finally", "fn",
    "for", "from", "function", "if", "impl", "implements", "import", "in", "interface",
    "let", "match", "new", "null", "of", "private", "protected", "pub", "public",
    "readonly", "return", "static", "struct", "switch", "this", "throw", "true", "try",
    "type", "typeof", "undefined", "var", "void", "while",
  ],
});

export const JSON_GRAMMAR: Grammar = createLineGrammar({
  id: "json",
  label: "JSON",
  lineComment: "//",
  blockComment: { open: "/*", close: "*/" },
  quotes: ['"'],
  keywords: ["true", "false", "null"],
});

export const HASH_GRAMMAR: Grammar = createLineGrammar({
  id: "hash",
  label: "Hash (#)",
  lineComment: "#",
  quotes: ['"""', "'''", '"', "'"],
  multilineQuotes: ['"""', "'''"],
  keywords: [
    "and", "as", "async", "await", "break", "class", "continue", "def", "do", "done",
    "elif", "else", "esac", "except", "export", "false", "False", "fi", "finally", "for",
    "from", "function", "if", "import", "in", "is", "lambda", "local", "None", "not",
    "null", "or", "pass", "return", "then", "true", "True", "try", "while", "with", "yield",
  ],
});

export const SQL_GRAMMAR: Grammar = createLineGrammar({
  id: "sql",
  label: "SQL",
  lineComment: "--",
  blockComment: { open: "/*", close: "*/" },
  quotes: ["'", '"'],
  doubledQuoteEscape: true,
  caseInsensitiveKeywords: true,
  keywords: [
    "alter", "and", "as", "by", "case", "create", "delete", "distinct", "drop", "else",
    "end", "false", "from", "group", "having", "in", "index", "inner", "insert", "into",
    "is", "join", "left", "limit", "not", "null", "on", "or", "order", "outer", "right",
    "select", "set", "table", "then", "true", "union", "update", "values", "view", "when",
    "where",
  ],
});

export const MARKUP_GRAMMAR: Grammar = createLineGrammar({
  id: "markup",
  label: "Markup (HTML/XML)",
  blockComment: { open: "<!--", close: "-->" },
  quotes: ['"', "'"],
  tagScopedStrings: true,
});

export const MARKDOWN_GRAMMAR: Grammar = createLineGrammar({
  id: "markdown",
  label: "Markdown",
  blockComment: { open: "<!--", close: "-->" },
});

export const BUILTIN_GRAMMARS: readonly Grammar[] = [
  C_FAMILY_GRAMMAR,
  JSON_GRAMMAR,
  HASH_GRAMMAR,
  SQL_GRAMMAR,
  MARKUP_GRAMMAR,
  MARKDOWN_GRAMMAR,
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
