import type { TextCompareOptions } from "@/types";
import {
  ALL_TOKEN_KINDS,
  INITIAL_GRAMMAR_STATE,
  TokenLruCache,
  type Grammar,
  type GrammarState,
  type TokenKind,
  type TokenSpan,
} from "./grammar";

export type WhitespaceMode =
  | "exact"
  | "ignore-all"
  | "ignore-leading"
  | "ignore-trailing"
  | "ignore-embedded"
  | "ignore-changes";

export type CaseMode = "sensitive" | "insensitive";
export type LineEndingMode = "compare" | "ignore";
export type BlankLineMode = "compare" | "ignore";
export type CommentMode = "compare" | "ignore";

export type TokenImportance = "important" | "unimportant";
export type IgnorableTokenImportance = "important" | "unimportant" | "ignore";

export interface ImportanceRules {
  comments: IgnorableTokenImportance;
  strings: TokenImportance;
  keywords: TokenImportance;
  numbers: TokenImportance;
  identifiers: TokenImportance;
  operators: TokenImportance;
  whitespace: IgnorableTokenImportance;
  /** A line containing only unimportant tokens is itself unimportant. */
  unimportantLines: "compare" | "ignore";
}

export const DEFAULT_IMPORTANCE_RULES: Readonly<ImportanceRules> = Object.freeze({
  comments: "unimportant",
  strings: "important",
  keywords: "important",
  numbers: "important",
  identifiers: "important",
  operators: "important",
  whitespace: "important",
  unimportantLines: "compare",
});

export interface ReplacementRule {
  /** Regex source. Compiled with the `u` flag plus any explicit flags. */
  pattern: string;
  flags?: string;
  replacement: string;
  /** Optional: only apply inside these token kinds. */
  scope?: TokenKind[];
}

export interface LineFilterRule {
  pattern: string;
  flags?: string;
  action: "ignore" | "keep";
}

export interface ComparisonRules {
  whitespace: WhitespaceMode;
  case: CaseMode;
  lineEndings: LineEndingMode;
  blankLines: BlankLineMode;
  comments: CommentMode;
  /** Token kinds treated as important. Everything else diffs as unimportant. */
  importantTokens: TokenKind[];
  /** Per-token-kind importance rules (`important` / `unimportant` / `ignore`). */
  importance?: ImportanceRules;
  replacements: ReplacementRule[];
  /** Per-line regex filters, e.g. drop generated headers. */
  lineFilters: LineFilterRule[];
  /** Maximum line length considered for word-level diff. */
  inlineDiffMaxChars: number;
}

export const RULES_VERSION = 1;

export const DEFAULT_RULES: ComparisonRules = {
  whitespace: "exact",
  case: "sensitive",
  lineEndings: "ignore",
  blankLines: "compare",
  comments: "compare",
  importantTokens: [...ALL_TOKEN_KINDS],
  replacements: [],
  lineFilters: [],
  inlineDiffMaxChars: 10_000,
};

export interface LineModel {
  raw: string;
  comparisonKey: string;
  /** Normalized key with both `ignore` and `unimportant` spans stripped. */
  importantKey: string;
  /** True when the line has at least one unimportant/ignored token and no important non-whitespace tokens. */
  isUnimportantOnly: boolean;
  tokens: TokenSpan[];
  unimportantSpans: TokenSpan[];
  hasUnimportantChanges: boolean;
}

export interface LineModelOptions {
  rules: ComparisonRules;
  grammar?: Grammar;
  tabWidth: number;
}

export type LineEnding = "\r\n" | "\n" | "\r" | "";

export interface SplitLine {
  text: string;
  eol: LineEnding;
}

export interface ComparisonStream {
  /** Raw lines without line-ending characters. */
  rawLines: string[];
  /** Per-line models in original line order. */
  models: LineModel[];
  /** Indices into `rawLines` that participate in comparison. */
  keepIndices: number[];
  /** Comparison keys corresponding 1:1 with `keepIndices`. */
  keys: string[];
}

export class InvalidRulePatternError extends Error {
  readonly pattern: string;
  readonly flags: string;

  constructor(pattern: string, flags: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Invalid rule pattern /${pattern}/${flags}: ${detail}`);
    this.name = "InvalidRulePatternError";
    this.pattern = pattern;
    this.flags = flags;
  }
}

const REGEX_CACHE_LIMIT = 512;
const regexCache = new Map<string, RegExp>();

function compileRuleRegex(pattern: string, flags: string | undefined, ensureGlobal: boolean): RegExp {
  const flagSet = new Set<string>(["u"]);
  if (ensureGlobal) flagSet.add("g");
  if (flags) {
    for (const ch of flags) {
      // Never allow sticky/global state on filter regexes (`test()`).
      if (!ensureGlobal && (ch === "g" || ch === "y")) continue;
      flagSet.add(ch);
    }
  }
  const normalizedFlags = Array.from(flagSet).sort().join("");
  const key = `${pattern}\u0000${normalizedFlags}`;
  const cached = regexCache.get(key);
  if (cached) return cached;

  let re: RegExp;
  try {
    re = new RegExp(pattern, normalizedFlags);
  } catch (err) {
    throw new InvalidRulePatternError(pattern, normalizedFlags, err);
  }

  if (regexCache.size >= REGEX_CACHE_LIMIT) {
    const firstKey = regexCache.keys().next().value;
    if (firstKey !== undefined) regexCache.delete(firstKey);
  }
  regexCache.set(key, re);
  return re;
}

export function resolveImportanceRules(rules: ComparisonRules): ImportanceRules {
  const imp = rules.importance;
  return {
    comments: imp?.comments ?? (rules.comments === "ignore" ? "ignore" : DEFAULT_IMPORTANCE_RULES.comments),
    strings: imp?.strings ?? DEFAULT_IMPORTANCE_RULES.strings,
    keywords: imp?.keywords ?? DEFAULT_IMPORTANCE_RULES.keywords,
    numbers: imp?.numbers ?? DEFAULT_IMPORTANCE_RULES.numbers,
    identifiers: imp?.identifiers ?? DEFAULT_IMPORTANCE_RULES.identifiers,
    operators: imp?.operators ?? DEFAULT_IMPORTANCE_RULES.operators,
    whitespace: imp?.whitespace ?? DEFAULT_IMPORTANCE_RULES.whitespace,
    unimportantLines: imp?.unimportantLines ?? DEFAULT_IMPORTANCE_RULES.unimportantLines,
  };
}

function importanceForKind(
  kind: TokenKind,
  importance: ImportanceRules,
  hasExplicitImportance: boolean,
  importantSet: ReadonlySet<TokenKind>,
  allImportant: boolean
): IgnorableTokenImportance {
  if (!hasExplicitImportance && !allImportant && !importantSet.has(kind)) {
    // Preserve #1 legacy behavior when callers filter `importantTokens` without `importance`.
    return "ignore";
  }
  switch (kind) {
    case "comment":
      return importance.comments;
    case "string":
      return importance.strings;
    case "keyword":
      return importance.keywords;
    case "number":
      return importance.numbers;
    case "identifier":
      return importance.identifiers;
    case "operator":
      return importance.operators;
    case "whitespace":
      return importance.whitespace;
    case "other":
      return "important";
  }
}

export function cloneRules(rules: ComparisonRules): ComparisonRules {
  return {
    whitespace: rules.whitespace,
    case: rules.case,
    lineEndings: rules.lineEndings,
    blankLines: rules.blankLines,
    comments: rules.comments,
    importantTokens: [...rules.importantTokens],
    ...(rules.importance !== undefined ? { importance: { ...rules.importance } } : {}),
    replacements: rules.replacements.map((r) => ({
      pattern: r.pattern,
      ...(r.flags !== undefined ? { flags: r.flags } : {}),
      replacement: r.replacement,
      ...(r.scope !== undefined ? { scope: [...r.scope] } : {}),
    })),
    lineFilters: rules.lineFilters.map((f) => ({
      pattern: f.pattern,
      ...(f.flags !== undefined ? { flags: f.flags } : {}),
      action: f.action,
    })),
    inlineDiffMaxChars: rules.inlineDiffMaxChars,
  };
}

export function mergeRules(
  base: ComparisonRules,
  ...overrides: Array<Partial<ComparisonRules> | undefined>
): ComparisonRules {
  const result = cloneRules(base);
  for (const patch of overrides) {
    if (!patch) continue;
    if (patch.whitespace !== undefined) result.whitespace = patch.whitespace;
    if (patch.case !== undefined) result.case = patch.case;
    if (patch.lineEndings !== undefined) result.lineEndings = patch.lineEndings;
    if (patch.blankLines !== undefined) result.blankLines = patch.blankLines;
    if (patch.comments !== undefined) {
      result.comments = patch.comments;
      if (result.importance && patch.importance === undefined) {
        if (patch.comments === "ignore") {
          result.importance = { ...result.importance, comments: "ignore" };
        } else if (result.importance.comments === "ignore") {
          result.importance = { ...result.importance, comments: "unimportant" };
        }
      }
    }
    if (patch.importantTokens !== undefined) result.importantTokens = [...patch.importantTokens];
    if (patch.importance !== undefined) {
      result.importance = {
        ...resolveImportanceRules(result),
        ...patch.importance,
      };
      if (patch.comments === undefined) {
        result.comments = result.importance.comments === "ignore" ? "ignore" : "compare";
      }
    }
    if (patch.replacements !== undefined) {
      result.replacements = patch.replacements.map((r) => ({
        pattern: r.pattern,
        ...(r.flags !== undefined ? { flags: r.flags } : {}),
        replacement: r.replacement,
        ...(r.scope !== undefined ? { scope: [...r.scope] } : {}),
      }));
    }
    if (patch.lineFilters !== undefined) {
      result.lineFilters = patch.lineFilters.map((f) => ({
        pattern: f.pattern,
        ...(f.flags !== undefined ? { flags: f.flags } : {}),
        action: f.action,
      }));
    }
    if (patch.inlineDiffMaxChars !== undefined) result.inlineDiffMaxChars = patch.inlineDiffMaxChars;
  }
  return result;
}

export function isComparisonRules(value: unknown): value is ComparisonRules {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.whitespace === "string" &&
    typeof v.case === "string" &&
    typeof v.lineEndings === "string" &&
    typeof v.blankLines === "string" &&
    typeof v.comments === "string" &&
    Array.isArray(v.importantTokens) &&
    Array.isArray(v.replacements) &&
    Array.isArray(v.lineFilters) &&
    typeof v.inlineDiffMaxChars === "number"
  );
}

export function toTextOptions(rules: ComparisonRules): TextCompareOptions {
  return {
    ignore_whitespace: rules.whitespace !== "exact",
    ignore_case: rules.case === "insensitive",
    ignore_blank_lines: rules.blankLines === "ignore",
  };
}

export function fromTextOptions(o: TextCompareOptions): ComparisonRules {
  return mergeRules(DEFAULT_RULES, {
    whitespace: o.ignore_whitespace ? "ignore-all" : "exact",
    case: o.ignore_case ? "insensitive" : "sensitive",
    blankLines: o.ignore_blank_lines ? "ignore" : "compare",
  });
}

function applyWhitespaceMode(text: string, mode: WhitespaceMode): string {
  switch (mode) {
    case "exact":
      return text;
    case "ignore-all":
      return text.trim().replace(/\s+/g, " ");
    case "ignore-leading":
      return text.trimStart();
    case "ignore-trailing":
      return text.trimEnd();
    case "ignore-embedded": {
      const len = text.length;
      let first = 0;
      while (first < len && /\s/.test(text[first])) first++;
      if (first === len) return text;
      let last = len - 1;
      while (last > first && /\s/.test(text[last])) last--;
      return (
        text.slice(0, first) +
        text.slice(first, last + 1).replace(/\s+/g, "") +
        text.slice(last + 1)
      );
    }
    case "ignore-changes":
      return text.replace(/\s+/g, " ");
  }
}

function splitSingleLineEnding(raw: string): SplitLine {
  if (raw.endsWith("\r\n")) return { text: raw.slice(0, -2), eol: "\r\n" };
  if (raw.endsWith("\n")) return { text: raw.slice(0, -1), eol: "\n" };
  if (raw.endsWith("\r")) return { text: raw.slice(0, -1), eol: "\r" };
  return { text: raw, eol: "" };
}

/**
 * Split full text into lines while preserving each line's exact ending.
 * Does not emit a phantom empty line after a final line ending, matching `toLines`.
 */
export function splitLinesWithEndings(content: string): SplitLine[] {
  if (content.length === 0) return [{ text: "", eol: "" }];
  const out: SplitLine[] = [];
  let start = 0;
  const len = content.length;
  for (let i = 0; i < len; i++) {
    const ch = content.charCodeAt(i);
    if (ch === 13) {
      // CR or CRLF
      if (i + 1 < len && content.charCodeAt(i + 1) === 10) {
        out.push({ text: content.slice(start, i), eol: "\r\n" });
        i++;
      } else {
        out.push({ text: content.slice(start, i), eol: "\r" });
      }
      start = i + 1;
    } else if (ch === 10) {
      out.push({ text: content.slice(start, i), eol: "\n" });
      start = i + 1;
    }
  }
  if (start < len) {
    out.push({ text: content.slice(start), eol: "" });
  }
  return out;
}

function applyReplacementsToText(text: string, rules: ReplacementRule[]): string {
  let out = text;
  for (const rule of rules) {
    const re = compileRuleRegex(rule.pattern, rule.flags, true);
    out = out.replace(re, rule.replacement);
  }
  return out;
}

function shouldKeepLineByFilters(raw: string, filters: LineFilterRule[]): boolean {
  if (filters.length === 0) return true;
  let hasKeepRule = false;
  let matchedKeep = false;
  for (const filter of filters) {
    const re = compileRuleRegex(filter.pattern, filter.flags, false);
    if (filter.action === "keep") {
      hasKeepRule = true;
      if (!matchedKeep && re.test(raw)) matchedKeep = true;
    } else if (re.test(raw)) {
      return false;
    }
  }
  return hasKeepRule ? matchedKeep : true;
}

interface CompiledLineContext {
  rules: ComparisonRules;
  grammar?: Grammar;
  importance: ImportanceRules;
  hasExplicitImportance: boolean;
  importantSet: ReadonlySet<TokenKind>;
  allImportant: boolean;
  scopedReplacements: ReplacementRule[];
  unscopedReplacements: ReplacementRule[];
  tokenCache?: TokenLruCache;
}

function finalizeNormalizedText(
  text: string,
  eol: LineEnding,
  rules: ComparisonRules,
  unscopedReplacements: ReplacementRule[]
): { key: string; body: string } {
  let working = text;
  if (unscopedReplacements.length > 0) {
    working = applyReplacementsToText(working, unscopedReplacements);
  }
  working = applyWhitespaceMode(working, rules.whitespace);
  if (rules.case === "insensitive") {
    working = working.toLowerCase();
  }
  const key = rules.lineEndings === "compare" ? `${working}${eol}` : working;
  return { key, body: working };
}

function buildLineModelInternal(
  rawText: string,
  eol: LineEnding,
  ctx: CompiledLineContext,
  state: GrammarState
): { model: LineModel; state: GrammarState; bodyKey: string } {
  const {
    rules,
    grammar,
    importance,
    hasExplicitImportance,
    importantSet,
    allImportant,
    scopedReplacements,
    unscopedReplacements,
    tokenCache,
  } = ctx;

  let tokens: TokenSpan[] = [];
  let nextState = state;
  const unimportantSpans: TokenSpan[] = [];
  let working: string;
  let importantWorking: string;
  let isUnimportantOnly = false;

  if (grammar) {
    const res = tokenCache
      ? tokenCache.tokenize(grammar, rawText, state)
      : grammar.tokenize(rawText, state);
    tokens = res.tokens;
    nextState = res.state;

    // Fast path: check if every token is important and there are no scoped replacements.
    let anyIgnored = false;
    let anyUnimportant = false;
    let hasImportantNonWs = false;
    let hasUnimportantOrIgnored = false;

    for (let idx = 0; idx < tokens.length; idx++) {
      const kind = tokens[idx].kind;
      const imp = importanceForKind(kind, importance, hasExplicitImportance, importantSet, allImportant);
      if (imp === "ignore") {
        anyIgnored = true;
        hasUnimportantOrIgnored = true;
      } else if (imp === "unimportant") {
        anyUnimportant = true;
        hasUnimportantOrIgnored = true;
      } else if (kind !== "whitespace") {
        hasImportantNonWs = true;
      }
    }

    isUnimportantOnly = hasUnimportantOrIgnored && !hasImportantNonWs;

    if (!anyIgnored && !anyUnimportant && scopedReplacements.length === 0) {
      working = rawText;
      importantWorking = rawText;
    } else {
      const cmpPieces: string[] = [];
      const impPieces: string[] = [];
      let lastIgnoredTrailing = false;
      let lastUnimportantTrailing = false;

      for (let idx = 0; idx < tokens.length; idx++) {
        const span = tokens[idx];
        const imp = importanceForKind(
          span.kind,
          importance,
          hasExplicitImportance,
          importantSet,
          allImportant
        );

        if (imp === "ignore") {
          unimportantSpans.push(span);
          lastIgnoredTrailing = true;
          lastUnimportantTrailing = true;
          continue;
        }

        let slice = rawText.slice(span.start, span.end);
        if (scopedReplacements.length > 0) {
          for (let rIdx = 0; rIdx < scopedReplacements.length; rIdx++) {
            const repl = scopedReplacements[rIdx];
            if (repl.scope!.includes(span.kind)) {
              const re = compileRuleRegex(repl.pattern, repl.flags, true);
              slice = slice.replace(re, repl.replacement);
            }
          }
        }

        // Kept in comparisonKey for both `important` and `unimportant`.
        cmpPieces.push(slice);
        if (span.kind !== "whitespace") {
          lastIgnoredTrailing = false;
        }

        if (imp === "unimportant") {
          unimportantSpans.push(span);
          lastUnimportantTrailing = true;
        } else {
          impPieces.push(slice);
          if (span.kind !== "whitespace") {
            lastUnimportantTrailing = false;
          }
        }
      }

      working = cmpPieces.join("");
      if (anyIgnored && lastIgnoredTrailing) {
        working = working.trimEnd();
      }
      if (!anyUnimportant) {
        importantWorking = working;
      } else {
        importantWorking = impPieces.join("");
        if (lastUnimportantTrailing) {
          importantWorking = importantWorking.trimEnd();
        }
      }
    }
  } else {
    working = rawText;
    if (scopedReplacements.length > 0) {
      for (const repl of scopedReplacements) {
        if (repl.scope!.includes("other")) {
          const re = compileRuleRegex(repl.pattern, repl.flags, true);
          working = working.replace(re, repl.replacement);
        }
      }
    }
    importantWorking = working;
  }

  const cmpFinal = finalizeNormalizedText(working, eol, rules, unscopedReplacements);
  const impFinal =
    importantWorking === working
      ? cmpFinal
      : finalizeNormalizedText(importantWorking, eol, rules, unscopedReplacements);

  return {
    model: {
      raw: rawText,
      comparisonKey: cmpFinal.key,
      importantKey: impFinal.key,
      isUnimportantOnly,
      tokens,
      unimportantSpans,
      hasUnimportantChanges: false,
    },
    state: nextState,
    bodyKey: cmpFinal.body,
  };
}

function makeCompiledContext(
  rules: ComparisonRules,
  grammar?: Grammar,
  tokenCache?: TokenLruCache
): CompiledLineContext {
  const importantSet = new Set<TokenKind>(rules.importantTokens);
  return {
    rules,
    grammar,
    importance: resolveImportanceRules(rules),
    hasExplicitImportance: rules.importance !== undefined,
    importantSet,
    allImportant: importantSet.size >= ALL_TOKEN_KINDS.length,
    scopedReplacements: rules.replacements.filter((r) => r.scope && r.scope.length > 0),
    unscopedReplacements: rules.replacements.filter((r) => !r.scope || r.scope.length === 0),
    tokenCache,
  };
}

/**
 * Normalize a single line according to `options.rules` and optional `options.grammar`.
 * Returns the normalized `comparisonKey`.
 */
export function normalizeLine(
  raw: string,
  options: LineModelOptions,
  state: GrammarState = INITIAL_GRAMMAR_STATE
): string {
  return buildLineModel(raw, options, state).model.comparisonKey;
}

/**
 * Build a full `LineModel` (with tokens and unimportant spans) and return the
 * next resumable `GrammarState` for line-by-line processing.
 */
export function buildLineModel(
  raw: string,
  options: LineModelOptions,
  state: GrammarState = INITIAL_GRAMMAR_STATE
): { model: LineModel; state: GrammarState } {
  const { text, eol } = splitSingleLineEnding(raw);
  const ctx = makeCompiledContext(options.rules, options.grammar);
  const { model, state: nextState } = buildLineModelInternal(text, eol, ctx, state);
  return { model, state: nextState };
}

export interface ExtractStreamHooks {
  /** Called periodically during normalization; throw to abort cooperatively. */
  checkCancelled?: () => void;
  /** Periodic progress callback `(processedLines, totalLines)`. */
  onProgress?: (done: number, total: number) => void;
}

const STREAM_CHECK_INTERVAL = 4096;

/**
 * Extract the normalized comparison stream for a full text document.
 * Tokenizes sequentially once so grammar state carries over across lines.
 * Shared by `diffText` and `contentEqual` so Text Compare and Folder Compare
 * always produce identical equality verdicts.
 */
export function extractComparisonStream(
  content: string,
  rules: ComparisonRules,
  grammar?: Grammar,
  _tabWidth = 4,
  hooks?: ExtractStreamHooks
): ComparisonStream {
  const split = splitLinesWithEndings(content);
  const rawLines = new Array<string>(split.length);
  const models = new Array<LineModel>(split.length);
  const keepIndices: number[] = [];
  const keys: string[] = [];

  const tokenCache = grammar ? new TokenLruCache() : undefined;
  const ctx = makeCompiledContext(rules, grammar, tokenCache);
  const ignoreBlanks = rules.blankLines === "ignore";
  const ignoreUnimportantLines = ctx.importance.unimportantLines === "ignore";
  const hasFilters = rules.lineFilters.length > 0;

  let state: GrammarState = INITIAL_GRAMMAR_STATE;

  for (let i = 0; i < split.length; i++) {
    if (hooks && (i & (STREAM_CHECK_INTERVAL - 1)) === 0) {
      hooks.checkCancelled?.();
      hooks.onProgress?.(i, split.length);
    }
    const { text, eol } = split[i];
    rawLines[i] = text;

    const { model, state: nextState, bodyKey } = buildLineModelInternal(text, eol, ctx, state);
    state = nextState;
    models[i] = model;

    if (hasFilters && !shouldKeepLineByFilters(text, rules.lineFilters)) {
      continue;
    }
    if (ignoreUnimportantLines && model.isUnimportantOnly) {
      continue;
    }
    if (ignoreBlanks && bodyKey.trim() === "") {
      continue;
    }

    keepIndices.push(i);
    keys.push(model.comparisonKey);
  }

  hooks?.onProgress?.(split.length, split.length);
  return { rawLines, models, keepIndices, keys };
}

export function linesEqual(
  a: string,
  b: string,
  rules: ComparisonRules,
  grammar?: Grammar
): boolean {
  const opts: LineModelOptions = { rules, grammar, tabWidth: 4 };
  return normalizeLine(a, opts) === normalizeLine(b, opts);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hasBinaryNul(bytes: Uint8Array): boolean {
  // UTF-16 BOM files legitimately contain NUL bytes.
  if (bytes.byteLength >= 2) {
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
      return false;
    }
  }
  const limit = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export function decodeBytesToText(bytes: Uint8Array): string {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Single equality contract shared by Text Compare and Folder Compare.
 */
export function contentEqual(
  a: { bytes: Uint8Array; text?: string },
  b: { bytes: Uint8Array; text?: string },
  rules: ComparisonRules,
  grammar?: Grammar
): boolean {
  if (a.text === undefined && b.text === undefined) {
    if (bytesEqual(a.bytes, b.bytes)) return true;
    if (hasBinaryNul(a.bytes) || hasBinaryNul(b.bytes)) return false;
  }

  const textA = a.text ?? decodeBytesToText(a.bytes);
  const textB = b.text ?? decodeBytesToText(b.bytes);

  const streamA = extractComparisonStream(textA, rules, grammar);
  const streamB = extractComparisonStream(textB, rules, grammar);

  if (streamA.keys.length !== streamB.keys.length) return false;
  for (let i = 0; i < streamA.keys.length; i++) {
    if (streamA.keys[i] !== streamB.keys[i]) return false;
  }
  return true;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const k of keys) {
    if (obj[k] === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${canonicalStringify(obj[k])}`);
  }
  return `{${entries.join(",")}}`;
}

/**
 * Deterministic 64-bit hex hash of a `ComparisonRules` object, independent of
 * property insertion order. Safe in browser, Web Worker, and Node.
 */
export function hashRules(rules: ComparisonRules): string {
  const canonical = canonicalStringify(rules);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export interface CacheKeyInput {
  rules: ComparisonRules;
  formatId?: string;
  extra?: readonly unknown[];
}

/**
 * Build a stable result-cache key that embeds `RULES_VERSION`, format ID,
 * and a canonical hash of the active `ComparisonRules`.
 */
export function resultCacheKey(input: CacheKeyInput): string {
  const base = `v${RULES_VERSION}:${input.formatId ?? "none"}:${hashRules(input.rules)}`;
  if (!input.extra || input.extra.length === 0) return base;
  return `${base}:${canonicalStringify(input.extra)}`;
}
