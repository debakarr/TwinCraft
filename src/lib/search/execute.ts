import { compileQuery, MAX_MATCH_COUNT, PREVIEW_MAX_CHARS } from "./compile";
import type {
  LineMatchHighlight,
  SearchDocuments,
  SearchMatch,
  SearchPane,
  SearchQuery,
  SearchResult,
  SearchScope,
  SearchSelections,
} from "./types";

export interface ExecuteSearchOptions {
  selections?: SearchSelections;
  maxMatches?: number;
  checkCancelled?: () => void;
  /** Optional wall-clock deadline (epoch ms) for cooperative inline timeouts. */
  deadlineMs?: number;
}

export class SearchBudgetExceededError extends Error {
  readonly budgetMs: number;

  constructor(budgetMs: number, message?: string) {
    super(
      message ??
        `Search exceeded the ${(budgetMs / 1000).toFixed(1)}s time budget and was stopped. Simplify the pattern and try again.`
    );
    this.name = "SearchBudgetExceededError";
    this.budgetMs = budgetMs;
  }
}

export function panesForScope(scope: SearchScope, docs: SearchDocuments): SearchPane[] {
  const candidates: SearchPane[] =
    scope === "both" ? ["left", "right"] : [scope];
  return candidates.filter((p) => docs[p] !== undefined);
}

/** Pure line-start index (standalone so `src/lib/search` has zero editor dependency). */
export function computeSearchLineStarts(doc: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < doc.length; i++) {
    if (doc.charCodeAt(i) === 10 /* '\n' */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function getLineBounds(doc: string, lineStarts: number[], lineIdx: number): { from: number; to: number } {
  const from = lineStarts[lineIdx];
  let to = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1] - 1 : doc.length;
  if (to > from && doc.charCodeAt(to - 1) === 13 /* '\r' */) {
    to -= 1;
  }
  return { from, to };
}

function buildPreview(
  doc: string,
  lineStarts: number[],
  lineIdx: number,
  matchColZeroBased: number,
  matchLen: number
): string {
  const { from, to } = getLineBounds(doc, lineStarts, lineIdx);
  const lineLen = to - from;
  if (lineLen <= PREVIEW_MAX_CHARS) {
    return doc.slice(from, to);
  }
  const half = Math.floor((PREVIEW_MAX_CHARS - Math.min(matchLen, 40)) / 2);
  let sliceStart = Math.max(0, matchColZeroBased - half);
  let sliceEnd = Math.min(lineLen, sliceStart + PREVIEW_MAX_CHARS);
  if (sliceEnd - sliceStart < PREVIEW_MAX_CHARS) {
    sliceStart = Math.max(0, sliceEnd - PREVIEW_MAX_CHARS);
  }
  const prefix = sliceStart > 0 ? "…" : "";
  const suffix = sliceEnd < lineLen ? "…" : "";
  const body = doc.slice(from + sliceStart, from + sliceEnd);
  return `${prefix}${body}${suffix}`;
}

export function emptySearchResult(query: SearchQuery): SearchResult {
  return {
    query,
    matches: [],
    counts: { left: 0, right: 0, output: 0 },
    truncated: false,
  };
}

/**
 * Execute `query` against the provided `docs` without mutating any document.
 * Pure, deterministic, and safe inside Web Workers.
 */
export function executeSearch(
  docs: SearchDocuments,
  query: SearchQuery,
  options: ExecuteSearchOptions = {}
): { result: SearchResult } | { error: string; caret?: number } {
  if (query.text.length === 0) {
    return { result: emptySearchResult(query) };
  }

  const compiled = compileQuery(query);
  if ("error" in compiled) {
    return compiled;
  }

  const maxMatches = options.maxMatches ?? MAX_MATCH_COUNT;
  const counts: Record<SearchPane, number> = { left: 0, right: 0, output: 0 };
  const matches: SearchMatch[] = [];
  let truncated = false;
  const panes = panesForScope(query.scope, docs);

  for (const pane of panes) {
    options.checkCancelled?.();
    const doc = docs[pane];
    if (doc === undefined || doc.length === 0) continue;

    let rangeStart = 0;
    let rangeEnd = doc.length;
    if (query.inSelection) {
      const sel = options.selections?.[pane];
      if (!sel) continue;
      rangeStart = Math.max(0, Math.min(doc.length, Math.min(sel.from, sel.to)));
      rangeEnd = Math.max(rangeStart, Math.min(doc.length, Math.max(sel.from, sel.to)));
      if (rangeStart === rangeEnd) continue;
    }

    const lineStarts = computeSearchLineStarts(doc);
    const haystack = rangeStart === 0 && rangeEnd === doc.length ? doc : doc.slice(rangeStart, rangeEnd);
    const regex = new RegExp(compiled.regex.source, compiled.regex.flags);

    let lineIdx = 0;
    let iter = 0;
    let m: RegExpExecArray | null;

    while ((m = regex.exec(haystack)) !== null) {
      iter++;
      if ((iter & 0xff) === 0) {
        options.checkCancelled?.();
        if (options.deadlineMs !== undefined && Date.now() > options.deadlineMs) {
          throw new SearchBudgetExceededError(2_000);
        }
      }

      const matchText = m[0];
      const absFrom = rangeStart + m.index;
      const absTo = absFrom + matchText.length;

      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }

      // Monotone advance of lineIdx because matches arrive in strictly non-decreasing order.
      while (lineIdx + 1 < lineStarts.length && lineStarts[lineIdx + 1] <= absFrom) {
        lineIdx++;
      }

      const colZero = absFrom - lineStarts[lineIdx];
      matches.push({
        pane,
        from: absFrom,
        to: absTo,
        line: lineIdx + 1,
        column: colZero + 1,
        preview: buildPreview(doc, lineStarts, lineIdx, colZero, matchText.length),
      });
      counts[pane]++;

      // Prevent infinite loop on zero-length matches (e.g. `^`, `a*`, lookaheads).
      if (matchText.length === 0) {
        if (regex.lastIndex >= haystack.length) break;
        const code = haystack.charCodeAt(regex.lastIndex);
        // Step past UTF-16 surrogate pair cleanly under `u` flag.
        regex.lastIndex += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
      }
    }

    if (truncated) break;
  }

  return {
    result: {
      query,
      matches,
      counts,
      truncated,
    },
  };
}

/** Step active match index forward/backward with wrap-around. */
export function stepMatchIndex(current: number, total: number, dir: "next" | "prev"): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) {
    return dir === "next" ? 0 : total - 1;
  }
  return dir === "next" ? (current + 1) % total : (current - 1 + total) % total;
}

/**
 * Find the match closest to a previous `(pane, offset)` so document edits or
 * diff navigation keep the active match anchored near the user's position.
 */
export function findNearestMatchIndex(
  matches: SearchMatch[],
  targetOffset: number,
  preferredPane?: SearchPane
): number {
  if (matches.length === 0) return -1;
  let bestIdx = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const panePenalty = preferredPane && m.pane !== preferredPane ? 1_000_000_000 : 0;
    const dist = Math.abs(m.from - targetOffset);
    // Slight preference for matches at or after targetOffset on exact ties.
    const bias = m.from < targetOffset ? 0.5 : 0;
    const score = panePenalty + dist + bias;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Group matches for one pane into per-1-based-line relative highlight spans,
 * splitting multi-line matches cleanly across every spanned line.
 */
export function buildLineMatchMap(
  doc: string,
  matches: SearchMatch[],
  pane: SearchPane,
  activeIndex: number
): Map<number, LineMatchHighlight[]> {
  const map = new Map<number, LineMatchHighlight[]>();
  if (matches.length === 0 || doc.length === 0) return map;

  const starts = computeSearchLineStarts(doc);
  let lineIdx = 0;

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m.pane !== pane || m.to <= m.from) continue;
    const active = i === activeIndex;

    while (lineIdx + 1 < starts.length && starts[lineIdx + 1] <= m.from) {
      lineIdx++;
    }

    let spanLine = lineIdx;
    while (spanLine < starts.length && starts[spanLine] < m.to) {
      const { from: lineFrom, to: lineTo } = getLineBounds(doc, starts, spanLine);
      const start = Math.max(0, m.from - lineFrom);
      const end = Math.min(lineTo - lineFrom, m.to - lineFrom);
      if (end > start) {
        const lineNo = spanLine + 1;
        const list = map.get(lineNo);
        const item: LineMatchHighlight = { start, end, active };
        if (list) list.push(item);
        else map.set(lineNo, [item]);
      }
      spanLine++;
    }
  }
  return map;
}

/** Format human-readable find status, e.g. "17 matches in 2 panes". */
export function formatSearchSummary(result: SearchResult | null): string {
  if (!result || result.query.text.length === 0) return "";
  const total = result.matches.length;
  if (total === 0) return "No matches";
  const panesWithMatches = (["left", "right", "output"] as const).filter(
    (p) => result.counts[p] > 0
  ).length;
  const matchWord = total === 1 ? "match" : "matches";
  const paneWord = panesWithMatches === 1 ? "pane" : "panes";
  const base = `${total.toLocaleString()} ${matchWord} in ${panesWithMatches} ${paneWord}`;
  return result.truncated ? `${base} (truncated)` : base;
}
