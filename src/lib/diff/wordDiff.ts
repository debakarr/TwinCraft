/**
 * Language-aware word segmentation and inline word-level diffing.
 *
 * - `whitespace`: groups identifier-like runs, whitespace runs, and adjacent
 *   punctuation clusters (so `foo.bar()` -> `["foo", ".", "bar", "()"]` and
 *   `a === b` keeps `===` together) while always reconstructing the exact input.
 * - `intl`: uses a cached `Intl.Segmenter(locale, { granularity: "word" })`
 *   when available, handling CJK, Thai, and Unicode word boundaries cleanly,
 *   with a reconstruction guard that falls back to `whitespace` if segments
 *   ever fail to reconstruct the original UTF-16 string.
 */
import type { InlineDiff } from "@/types";
import { diffMyersRange } from "./myers";
import { createBudgetContext } from "./strategy";

export type WordSegmenterKind = "whitespace" | "intl";

export interface WordSegmenter {
  segment(text: string): string[];
}

const DEFAULT_INLINE_TIMEOUT_MS = 200;

/**
 * Regex matching:
 * 1. Whitespace runs (`\s+`)
 * 2. Unicode letter/number/underscore identifier runs (`[\p{L}\p{N}_]+`)
 * 3. Punctuation / symbol runs (`[^\s\p{L}\p{N}_]+`)
 *
 * Every code point belongs to exactly one class, so `tokens.join("") === text`.
 */
const WHITESPACE_TOKEN_RE = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu;

export const whitespaceSegmenter: WordSegmenter = {
  segment(text: string): string[] {
    if (text.length === 0) return [];
    const tokens = text.match(WHITESPACE_TOKEN_RE);
    return tokens ?? [text];
  },
};

type IntlSegmenterLike = {
  segment(input: string): Iterable<{ segment: string; index: number }>;
};

type IntlWithSegmenter = typeof Intl & {
  Segmenter?: new (
    locales?: string | string[],
    options?: { granularity?: "grapheme" | "word" | "sentence" }
  ) => IntlSegmenterLike;
};

const intlSegmenterCache = new Map<string, IntlSegmenterLike | null>();

function getCachedIntlSegmenter(locale?: string): IntlSegmenterLike | null {
  const key = locale ?? "";
  if (intlSegmenterCache.has(key)) {
    return intlSegmenterCache.get(key) ?? null;
  }
  const intlObj = typeof Intl !== "undefined" ? (Intl as IntlWithSegmenter) : undefined;
  const Ctor = intlObj?.Segmenter;
  if (typeof Ctor !== "function") {
    intlSegmenterCache.set(key, null);
    return null;
  }
  try {
    const seg = new Ctor(locale, { granularity: "word" });
    intlSegmenterCache.set(key, seg);
    return seg;
  } catch {
    intlSegmenterCache.set(key, null);
    return null;
  }
}

export function createIntlWordSegmenter(locale?: string): WordSegmenter {
  return {
    segment(text: string): string[] {
      if (text.length === 0) return [];
      const segmenter = getCachedIntlSegmenter(locale);
      if (!segmenter) return whitespaceSegmenter.segment(text);

      const out: string[] = [];
      let totalLen = 0;
      let expectedIndex = 0;
      for (const item of segmenter.segment(text)) {
        if (item.index !== expectedIndex) {
          // Guard against non-contiguous segments failing to reconstruct input.
          return whitespaceSegmenter.segment(text);
        }
        out.push(item.segment);
        totalLen += item.segment.length;
        expectedIndex += item.segment.length;
      }
      if (totalLen !== text.length) {
        return whitespaceSegmenter.segment(text);
      }
      return out;
    },
  };
}

const defaultIntlSegmenter = createIntlWordSegmenter(undefined);

export function getWordSegmenter(
  kind: WordSegmenterKind,
  locale?: string
): WordSegmenter {
  if (kind === "intl") {
    return locale ? createIntlWordSegmenter(locale) : defaultIntlSegmenter;
  }
  return whitespaceSegmenter;
}

function wholeLineFallback(left: string, right: string): { segments: InlineDiff[]; changed: boolean } {
  // Trim common prefix/suffix characters so even fallback highlights the changed region.
  let pre = 0;
  const minLen = Math.min(left.length, right.length);
  while (pre < minLen && left.charCodeAt(pre) === right.charCodeAt(pre)) pre++;
  let suf = 0;
  while (
    suf < left.length - pre &&
    suf < right.length - pre &&
    left.charCodeAt(left.length - 1 - suf) === right.charCodeAt(right.length - 1 - suf)
  ) {
    suf++;
  }
  const lStart = pre;
  const lEnd = left.length - suf;
  const rStart = pre;
  const rEnd = right.length - suf;
  if (lStart === lEnd && rStart === rEnd) {
    return { segments: [], changed: false };
  }
  return {
    segments: [
      {
        left_start: lStart,
        left_end: lEnd,
        right_start: rStart,
        right_end: rEnd,
        left_text: left.slice(lStart, lEnd),
        right_text: right.slice(rStart, rEnd),
      },
    ],
    changed: true,
  };
}

/**
 * Compute inline word-level diff segments between two lines, returning UTF-16
 * code-unit offsets guaranteed to lie within `[0, left.length]` and `[0, right.length]`.
 */
export function computeWordInlineDiff(
  left: string,
  right: string,
  maxChars = 10_000,
  segmenterKind: WordSegmenterKind = "whitespace",
  locale?: string
): { segments: InlineDiff[]; changed: boolean } {
  if (left === right) return { segments: [], changed: false };

  // Very long lines skip word-level diff and highlight the whole changed line.
  if (left.length + right.length > maxChars) {
    return {
      segments: [
        {
          left_start: 0,
          left_end: left.length,
          right_start: 0,
          right_end: right.length,
          left_text: left,
          right_text: right,
        },
      ],
      changed: true,
    };
  }

  const segmenter = getWordSegmenter(segmenterKind, locale);
  const leftTokens = segmenter.segment(left);
  const rightTokens = segmenter.segment(right);

  // Build UTF-16 offset tables and guard exact string reconstruction.
  const leftOffsets = new Int32Array(leftTokens.length + 1);
  let lp = 0;
  for (let i = 0; i < leftTokens.length; i++) {
    leftOffsets[i] = lp;
    lp += leftTokens[i].length;
  }
  leftOffsets[leftTokens.length] = lp;

  const rightOffsets = new Int32Array(rightTokens.length + 1);
  let rp = 0;
  for (let i = 0; i < rightTokens.length; i++) {
    rightOffsets[i] = rp;
    rp += rightTokens[i].length;
  }
  rightOffsets[rightTokens.length] = rp;

  if (lp !== left.length || rp !== right.length) {
    return wholeLineFallback(left, right);
  }

  const ctx = createBudgetContext(DEFAULT_INLINE_TIMEOUT_MS);
  const ops = diffMyersRange(
    leftTokens,
    0,
    leftTokens.length,
    rightTokens,
    0,
    rightTokens.length,
    ctx
  );

  if (ctx.degraded) {
    return wholeLineFallback(left, right);
  }

  const segments: InlineDiff[] = [];
  for (const op of ops) {
    if (op.type === "equal") continue;
    const lStart = leftOffsets[op.leftStart];
    const lEnd = leftOffsets[op.leftEnd];
    const rStart = rightOffsets[op.rightStart];
    const rEnd = rightOffsets[op.rightEnd];
    if (lStart === lEnd && rStart === rEnd) continue;
    segments.push({
      left_start: lStart,
      left_end: lEnd,
      right_start: rStart,
      right_end: rEnd,
      left_text: left.slice(lStart, lEnd),
      right_text: right.slice(rStart, rEnd),
    });
  }

  return { segments, changed: segments.length > 0 };
}
