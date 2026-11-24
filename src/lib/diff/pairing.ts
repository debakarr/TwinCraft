/**
 * Similarity-based monotonic line pairing inside `replace` blocks.
 *
 * Similarity metric:
 * - Short lines (`a.length < 200 && b.length < 200`): normalized Levenshtein
 *   similarity `1 - editDistance(a, b) / max(a.length, b.length)` using O(min(|a|, |b|))
 *   memory and length-ratio early exit.
 * - Long lines (`>= 200` chars): Sørensen–Dice coefficient over word token bigrams
 *   (falling back to unigrams when a line has < 2 tokens), tokenized with the
 *   active `WordSegmenter`.
 *
 * Pairing formulation:
 * - Only candidate pairs within `|i - j| <= skewTolerance` and `similarity >= closeness`
 *   (excluding any line matching `neverAlign`) are considered.
 * - For blocks <= 32×32: exact monotonic banded DP maximizing total similarity
 *   in O(m * min(n, 2 * skewTolerance + 1)) time and O(m * n) space (<= 1089 cells).
 * - For larger blocks (> 32 on either side): greedy highest-similarity selection
 *   with row/column elimination and O(log k) monotonicity enforcement.
 * - Single-line 1×1 replace blocks (`m === 1 && n === 1`) pair by default when
 *   `closeness <= 0.5` and neither line matches `neverAlign` (standard UX for
 *   single-line replacements between equal anchors); raising `closeness > 0.5`
 *   strictly gates even 1×1 blocks.
 */
import {
  InvalidDiffPatternError,
  type DiffPair,
} from "./strategy";
import { getWordSegmenter, type WordSegmenter, type WordSegmenterKind } from "./wordDiff";

const SHORT_LINE_LIMIT = 200;
const DP_MAX_SIDE = 32;
const REGEX_CACHE_LIMIT = 256;

const neverAlignCache = new Map<string, RegExp>();

export function compileNeverAlignPatterns(patterns: readonly string[]): RegExp[] {
  if (patterns.length === 0) return [];
  const compiled: RegExp[] = [];
  for (const pattern of patterns) {
    let re = neverAlignCache.get(pattern);
    if (!re) {
      try {
        re = new RegExp(pattern, "u");
      } catch (err) {
        throw new InvalidDiffPatternError(pattern, err);
      }
      if (neverAlignCache.size >= REGEX_CACHE_LIMIT) {
        const oldest = neverAlignCache.keys().next().value;
        if (oldest !== undefined) neverAlignCache.delete(oldest);
      }
      neverAlignCache.set(pattern, re);
    }
    compiled.push(re);
  }
  return compiled;
}

function normalizedLevenshtein(a: string, b: string, minSimilarity: number): number {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return 1;
  if (n === 0 || m === 0) return 0;
  if (a === b) return 1;

  const maxLen = n > m ? n : m;
  const maxDist = Math.floor((1 - minSimilarity) * maxLen + 1e-9);
  if (Math.abs(n - m) > maxDist) return 0;

  // Ensure s2 is the shorter string for minimal row allocation.
  const s1 = n >= m ? a : b;
  const s2 = n >= m ? b : a;
  const len1 = s1.length;
  const len2 = s2.length;

  let prev = new Int32Array(len2 + 1);
  let curr = new Int32Array(len2 + 1);
  for (let j = 0; j <= len2; j++) prev[j] = j;

  for (let i = 1; i <= len1; i++) {
    curr[0] = i;
    const c1 = s1.charCodeAt(i - 1);
    let rowMin = curr[0];
    for (let j = 1; j <= len2; j++) {
      const cost = c1 === s2.charCodeAt(j - 1) ? 0 : 1;
      let v = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      if (ins < v) v = ins;
      if (sub < v) v = sub;
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return 0;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const dist = prev[len2];
  return Math.max(0, 1 - dist / maxLen);
}

function buildBigrams(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  if (tokens.length === 0) return counts;
  if (tokens.length === 1) {
    counts.set(tokens[0], 1);
    return counts;
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    const key = `${tokens[i]}\u0000${tokens[i + 1]}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function tokenBigramDice(a: string, b: string, segmenter: WordSegmenter): number {
  const tokA = segmenter.segment(a).filter((t) => !/^\s+$/.test(t));
  const tokB = segmenter.segment(b).filter((t) => !/^\s+$/.test(t));
  if (tokA.length === 0 && tokB.length === 0) return 1;
  if (tokA.length === 0 || tokB.length === 0) return 0;

  const mapA = buildBigrams(tokA);
  const mapB = buildBigrams(tokB);
  const sizeA = tokA.length === 1 ? 1 : tokA.length - 1;
  const sizeB = tokB.length === 1 ? 1 : tokB.length - 1;

  let intersection = 0;
  for (const [k, countA] of mapA) {
    const countB = mapB.get(k);
    if (countB !== undefined) {
      intersection += countA < countB ? countA : countB;
    }
  }
  return (2 * intersection) / (sizeA + sizeB);
}

/**
 * Compute similarity in `[0, 1]` between two lines.
 */
export function computeLineSimilarity(
  a: string,
  b: string,
  segmenterKind: WordSegmenterKind = "whitespace",
  minSimilarity = 0
): number {
  if (a === b) return 1;
  if (a.length < SHORT_LINE_LIMIT && b.length < SHORT_LINE_LIMIT) {
    return normalizedLevenshtein(a, b, minSimilarity);
  }
  return tokenBigramDice(a, b, getWordSegmenter(segmenterKind));
}

export interface PairBlockParams {
  leftLines: readonly string[];
  rightLines: readonly string[];
  leftStart: number;
  leftEnd: number;
  rightStart: number;
  rightEnd: number;
  rawLeft?: readonly string[];
  rawRight?: readonly string[];
  skewTolerance: number;
  closeness: number;
  neverAlignRegexes: readonly RegExp[];
  wordSegmenter: WordSegmenterKind;
}

function matchesAny(line: string, regexes: readonly RegExp[]): boolean {
  for (let i = 0; i < regexes.length; i++) {
    if (regexes[i].test(line)) return true;
  }
  return false;
}

/**
 * Compute monotonic pairs (in absolute line coordinates) for a `replace` block.
 */
export function pairReplaceBlock(params: PairBlockParams): DiffPair[] {
  const {
    leftLines,
    rightLines,
    leftStart,
    leftEnd,
    rightStart,
    rightEnd,
    rawLeft,
    rawRight,
    skewTolerance,
    closeness,
    neverAlignRegexes,
    wordSegmenter,
  } = params;

  const m = leftEnd - leftStart;
  const n = rightEnd - rightStart;
  if (m <= 0 || n <= 0) return [];

  const leftBlocked = new Uint8Array(m);
  const rightBlocked = new Uint8Array(n);
  if (neverAlignRegexes.length > 0) {
    for (let i = 0; i < m; i++) {
      const text = rawLeft ? rawLeft[leftStart + i] : leftLines[leftStart + i];
      if (matchesAny(text, neverAlignRegexes)) leftBlocked[i] = 1;
    }
    for (let j = 0; j < n; j++) {
      const text = rawRight ? rawRight[rightStart + j] : rightLines[rightStart + j];
      if (matchesAny(text, neverAlignRegexes)) rightBlocked[j] = 1;
    }
  }

  // Single-line 1×1 replacement between equal anchors: pair at default closeness (<= 0.5)
  // unless blocked by neverAlign. Tighter closeness (> 0.5) enforces strict threshold.
  if (m === 1 && n === 1) {
    if (leftBlocked[0] || rightBlocked[0]) return [];
    const sim = computeLineSimilarity(
      leftLines[leftStart],
      rightLines[rightStart],
      wordSegmenter,
      0
    );
    if (sim >= closeness || closeness <= 0.5) {
      return [{ left: leftStart, right: rightStart, similarity: sim }];
    }
    return [];
  }

  // Exact monotonic banded DP for small blocks (<= 32×32).
  if (m <= DP_MAX_SIDE && n <= DP_MAX_SIDE) {
    const cols = n + 1;
    const dp = new Float64Array((m + 1) * cols);
    // 0 = skip left (i-1, j), 1 = skip right (i, j-1), 2 = pair (i-1, j-1)
    const choice = new Uint8Array((m + 1) * cols);
    const sims = new Float64Array(m * n);
    sims.fill(-1);

    for (let i = 1; i <= m; i++) {
      const li = i - 1;
      const jMin = Math.max(1, i - skewTolerance);
      const jMax = Math.min(n, i + skewTolerance);
      for (let j = 1; j <= n; j++) {
        const idx = i * cols + j;
        let best = dp[(i - 1) * cols + j];
        let bestChoice = 0;

        const leftVal = dp[i * cols + (j - 1)];
        if (leftVal > best) {
          best = leftVal;
          bestChoice = 1;
        }

        const rj = j - 1;
        if (j >= jMin && j <= jMax && !leftBlocked[li] && !rightBlocked[rj]) {
          const sim = computeLineSimilarity(
            leftLines[leftStart + li],
            rightLines[rightStart + rj],
            wordSegmenter,
            closeness
          );
          if (sim >= closeness) {
            sims[li * n + rj] = sim;
            // Tiny tie-breaker favors smaller diagonal offset |i - j|.
            const score = dp[(i - 1) * cols + (j - 1)] + sim + 1e-4 - Math.abs(li - rj) * 1e-7;
            if (score > best) {
              best = score;
              bestChoice = 2;
            }
          }
        }

        dp[idx] = best;
        choice[idx] = bestChoice;
      }
    }

    const pairs: DiffPair[] = [];
    let i = m;
    let j = n;
    while (i > 0 && j > 0) {
      const c = choice[i * cols + j];
      if (c === 2) {
        pairs.push({
          left: leftStart + i - 1,
          right: rightStart + j - 1,
          similarity: sims[(i - 1) * n + (j - 1)],
        });
        i--;
        j--;
      } else if (c === 0) {
        i--;
      } else {
        j--;
      }
    }
    pairs.reverse();
    return pairs;
  }

  // Greedy highest-similarity with row/column elimination and monotonic insertion (> 32).
  interface Candidate {
    i: number;
    j: number;
    sim: number;
  }
  const candidates: Candidate[] = [];
  for (let i = 0; i < m; i++) {
    if (leftBlocked[i]) continue;
    const jMin = Math.max(0, i - skewTolerance);
    const jMax = Math.min(n - 1, i + skewTolerance);
    for (let j = jMin; j <= jMax; j++) {
      if (rightBlocked[j]) continue;
      const sim = computeLineSimilarity(
        leftLines[leftStart + i],
        rightLines[rightStart + j],
        wordSegmenter,
        closeness
      );
      if (sim >= closeness) {
        candidates.push({ i, j, sim });
      }
    }
  }

  candidates.sort((a, b) => {
    if (b.sim !== a.sim) return b.sim - a.sim;
    const offA = Math.abs(a.i - a.j);
    const offB = Math.abs(b.i - b.j);
    if (offA !== offB) return offA - offB;
    if (a.i !== b.i) return a.i - b.i;
    return a.j - b.j;
  });

  const usedL = new Uint8Array(m);
  const usedR = new Uint8Array(n);
  // Maintain accepted pairs sorted by `i` ascending to enforce strict monotonicity in O(log k).
  const accepted: Candidate[] = [];

  for (const cand of candidates) {
    if (usedL[cand.i] || usedR[cand.j]) continue;
    let lo = 0;
    let hi = accepted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (accepted[mid].i < cand.i) lo = mid + 1;
      else hi = mid;
    }
    // Check monotonic compatibility with predecessor (lo - 1) and successor (lo).
    if (lo > 0 && accepted[lo - 1].j >= cand.j) continue;
    if (lo < accepted.length && accepted[lo].j <= cand.j) continue;

    accepted.splice(lo, 0, cand);
    usedL[cand.i] = 1;
    usedR[cand.j] = 1;
  }

  return accepted.map((c) => ({
    left: leftStart + c.i,
    right: rightStart + c.j,
    similarity: c.sim,
  }));
}
