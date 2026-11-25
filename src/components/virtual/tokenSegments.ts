/**
 * Pure O(T + D + U) interval merger combining syntax `TokenSpan[]`,
 * `InlineDiff[]` ranges, and `unimportantSpans` into contiguous,
 * non-overlapping render segments for `DiffRow`.
 */
import { MAX_HIGHLIGHT_LINE_CHARS, type TokenKind, type TokenSpan } from "@/lib/compare/grammar";
import type { InlineDiff } from "@/types";

export interface RenderedSegment {
  start: number;
  end: number;
  tokenKind: TokenKind | null;
  isInlineDiff: boolean;
  isUnimportant: boolean;
}

export interface BuildSegmentsOptions {
  side: "left" | "right";
  tokens?: readonly TokenSpan[];
  inlineDiffs?: readonly InlineDiff[];
  unimportantSpans?: readonly TokenSpan[];
  syntaxHighlighting: boolean;
  rowUnimportant?: boolean;
}

/**
 * Merge sorted syntax token spans, inline diff ranges, and unimportant spans
 * into a contiguous partition of `[0, content.length)`.
 */
export function buildRenderedSegments(
  content: string,
  opts: BuildSegmentsOptions
): RenderedSegment[] {
  const len = content.length;
  if (len === 0) return [];

  const allowSyntax =
    opts.syntaxHighlighting &&
    len <= MAX_HIGHLIGHT_LINE_CHARS &&
    opts.tokens !== undefined &&
    opts.tokens.length > 0;
  const tokens = allowSyntax ? opts.tokens! : [];
  const diffs = opts.inlineDiffs ?? [];
  const unimp = opts.unimportantSpans ?? [];
  const rowUnimportant = Boolean(opts.rowUnimportant);
  const startKey = opts.side === "left" ? "left_start" : "right_start";
  const endKey = opts.side === "left" ? "left_end" : "right_end";

  // Fast path: plain text with no syntax tokens, inline diffs, or unimportant spans.
  if (tokens.length === 0 && diffs.length === 0 && unimp.length === 0) {
    return [
      {
        start: 0,
        end: len,
        tokenKind: null,
        isInlineDiff: false,
        isUnimportant: rowUnimportant,
      },
    ];
  }

  let tIdx = 0;
  let dIdx = 0;
  let uIdx = 0;
  let pos = 0;
  const out: RenderedSegment[] = [];

  while (pos < len) {
    while (tIdx < tokens.length && tokens[tIdx].end <= pos) tIdx++;
    while (dIdx < diffs.length && diffs[dIdx][endKey] <= pos) dIdx++;
    while (uIdx < unimp.length && unimp[uIdx].end <= pos) uIdx++;

    const tok = tIdx < tokens.length ? tokens[tIdx] : undefined;
    const diff = dIdx < diffs.length ? diffs[dIdx] : undefined;
    const uSpan = uIdx < unimp.length ? unimp[uIdx] : undefined;

    const activeTok = tok && tok.start <= pos ? tok : undefined;
    const activeDiff = diff && diff[startKey] <= pos && diff[endKey] > pos ? diff : undefined;
    const activeUnimp = uSpan && uSpan.start <= pos ? uSpan : undefined;

    let next = len;
    if (activeTok) {
      if (activeTok.end < next) next = activeTok.end;
    } else if (tok && tok.start > pos && tok.start < next) {
      next = tok.start;
    }

    if (activeDiff) {
      if (activeDiff[endKey] < next) next = activeDiff[endKey];
    } else if (diff && diff[startKey] > pos && diff[startKey] < next) {
      next = diff[startKey];
    }

    if (activeUnimp) {
      if (activeUnimp.end < next) next = activeUnimp.end;
    } else if (uSpan && uSpan.start > pos && uSpan.start < next) {
      next = uSpan.start;
    }

    if (next <= pos) {
      next = pos + 1;
    }

    const tokenKind = activeTok ? activeTok.kind : null;
    const isInlineDiff = activeDiff !== undefined;
    const isUnimportant = rowUnimportant || activeUnimp !== undefined;

    const prev = out[out.length - 1];
    if (
      prev &&
      prev.end === pos &&
      prev.tokenKind === tokenKind &&
      prev.isInlineDiff === isInlineDiff &&
      prev.isUnimportant === isUnimportant
    ) {
      prev.end = next;
    } else {
      out.push({
        start: pos,
        end: next,
        tokenKind,
        isInlineDiff,
        isUnimportant,
      });
    }
    pos = next;
  }

  return out;
}
