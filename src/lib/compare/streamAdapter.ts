/**
 * Zero-dependency CodeMirror 6 `StreamLanguage`-compatible adapter around `Grammar`.
 *
 * Keeps one tokenizer as the single source of truth for both importance
 * classification in the worker and syntax highlighting in editors (#6 / #8).
 * Pure and worker-safe: no DOM, React, or CodeMirror runtime imports required.
 */
import {
  INITIAL_GRAMMAR_STATE,
  MAX_HIGHLIGHT_LINE_CHARS,
  type Grammar,
  type GrammarState,
  type TokenKind,
  type TokenSpan,
} from "./grammar";

export interface StreamLike {
  readonly string: string;
  pos: number;
  eol(): boolean;
  skipToEnd(): void;
}

export interface StreamAdapterState {
  grammarState: GrammarState;
  line: string | null;
  tokens: TokenSpan[];
  tokenIndex: number;
}

export interface StreamLanguageAdapter {
  name: string;
  startState(): StreamAdapterState;
  copyState(state: StreamAdapterState): StreamAdapterState;
  token(stream: StreamLike, state: StreamAdapterState): string | null;
}

const TOKEN_CLASS_MAP: Record<TokenKind, string | null> = {
  comment: "tok-comment",
  string: "tok-string",
  keyword: "tok-keyword",
  number: "tok-number",
  identifier: "tok-identifier",
  operator: "tok-operator",
  whitespace: null,
  other: "tok-other",
};

/** Map a `TokenKind` to its semantic CSS class (without leading dot), or `null` for whitespace. */
export function tokenKindToClass(kind: TokenKind): string | null {
  return TOKEN_CLASS_MAP[kind];
}

/** Map a `TokenKind` to the CodeMirror-prefixed class (`cm-tok-*`), or `null` for whitespace. */
export function tokenKindToCmClass(kind: TokenKind): string | null {
  const base = TOKEN_CLASS_MAP[kind];
  return base ? `cm-${base}` : null;
}

/**
 * Wrap any `Grammar` in a `StreamLanguage`-style adapter (`startState`, `copyState`, `token`).
 * Very long lines (> `MAX_HIGHLIGHT_LINE_CHARS`) skip token emission while still advancing
 * `grammarState` safely.
 */
export function createStreamAdapter(grammar: Grammar): StreamLanguageAdapter {
  return {
    name: grammar.id,
    startState(): StreamAdapterState {
      return {
        grammarState: INITIAL_GRAMMAR_STATE,
        line: null,
        tokens: [],
        tokenIndex: 0,
      };
    },
    copyState(state: StreamAdapterState): StreamAdapterState {
      return {
        grammarState: {
          ...state.grammarState,
          ...(state.grammarState.extra ? { extra: { ...state.grammarState.extra } } : {}),
        },
        line: state.line,
        tokens: state.tokens,
        tokenIndex: state.tokenIndex,
      };
    },
    token(stream: StreamLike, state: StreamAdapterState): string | null {
      if (stream.eol()) return null;

      if (stream.pos === 0 || state.line !== stream.string) {
        const res = grammar.tokenize(stream.string, state.grammarState);
        state.grammarState = res.state;
        state.line = stream.string;
        if (stream.string.length > MAX_HIGHLIGHT_LINE_CHARS) {
          state.tokens = [];
          state.tokenIndex = 0;
          stream.skipToEnd();
          return null;
        }
        state.tokens = res.tokens;
        state.tokenIndex = 0;
      }

      while (
        state.tokenIndex < state.tokens.length &&
        state.tokens[state.tokenIndex].end <= stream.pos
      ) {
        state.tokenIndex++;
      }

      const span = state.tokens[state.tokenIndex];
      if (!span) {
        stream.skipToEnd();
        return null;
      }

      if (span.start > stream.pos) {
        stream.pos = span.start;
        return null;
      }

      stream.pos = span.end;
      state.tokenIndex++;
      return tokenKindToClass(span.kind);
    },
  };
}
