/**
 * Patience diff strategy (default for code-sized inputs).
 *
 * 1. Find lines that occur exactly once in both inputs.
 * 2. Compute the Longest Increasing Subsequence (LIS) of matched right positions.
 * 3. Recurse into the gaps between matched anchors (falling back to Myers when
 *    no unique anchors exist or recursion depth is reached).
 */
import { diffMyersRange } from "./myers";
import {
  checkBudgetNow,
  coalesceOps,
  coarseRangeOps,
  createBudgetContext,
  type DiffBudgetContext,
  type DiffOp,
  type DiffOptions,
  type DiffStrategy,
} from "./strategy";

const MAX_PATIENCE_DEPTH = 12;

interface AnchorPair {
  ai: number;
  bi: number;
}

/**
 * Longest Increasing Subsequence over `matches` (already sorted by `ai` ascending),
 * maximizing the chain of strictly increasing `bi`. Runs in O(k log k).
 */
export function longestIncreasingMatches(matches: readonly AnchorPair[]): AnchorPair[] {
  const len = matches.length;
  if (len <= 1) return matches.slice();

  const tails = new Int32Array(len);
  const prev = new Int32Array(len);
  prev.fill(-1);
  let size = 0;

  for (let i = 0; i < len; i++) {
    const bVal = matches[i].bi;
    let lo = 0;
    let hi = size;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (matches[tails[mid]].bi < bVal) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
    if (lo === size) size++;
  }

  const out = new Array<AnchorPair>(size);
  let idx = tails[size - 1];
  for (let k = size - 1; k >= 0; k--) {
    out[k] = matches[idx];
    idx = prev[idx];
  }
  return out;
}

function findUniqueAnchors(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  ctx: DiffBudgetContext
): AnchorPair[] {
  // Value >= 0 stores the single index; -1 marks a duplicate.
  const aPos = new Map<string, number>();
  for (let i = a0; i < a1; i++) {
    const line = a[i];
    const existing = aPos.get(line);
    if (existing === undefined) {
      aPos.set(line, i);
    } else if (existing >= 0) {
      aPos.set(line, -1);
    }
    ctx.comparisons++;
  }

  const bPos = new Map<string, number>();
  for (let j = b0; j < b1; j++) {
    const line = b[j];
    const ai = aPos.get(line);
    if (ai === undefined || ai < 0) continue;
    const existing = bPos.get(line);
    if (existing === undefined) {
      bPos.set(line, j);
    } else if (existing >= 0) {
      bPos.set(line, -1);
    }
    ctx.comparisons++;
  }

  const matches: AnchorPair[] = [];
  for (let i = a0; i < a1; i++) {
    const line = a[i];
    if (aPos.get(line) !== i) continue;
    const bi = bPos.get(line);
    if (bi !== undefined && bi >= 0) {
      matches.push({ ai: i, bi });
    }
  }

  return longestIncreasingMatches(matches);
}

function patienceRecurse(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  depth: number,
  ctx: DiffBudgetContext,
  out: DiffOp[]
): void {
  // Fast prefix/suffix stripping before building hash tables.
  let n = a1 - a0;
  let m = b1 - b0;
  let pre = 0;
  while (pre < n && pre < m && a[a0 + pre] === b[b0 + pre]) {
    pre++;
    ctx.comparisons++;
  }
  if (pre > 0) {
    out.push({
      type: "equal",
      leftStart: a0,
      leftEnd: a0 + pre,
      rightStart: b0,
      rightEnd: b0 + pre,
    });
  }

  const sA0 = a0 + pre;
  const sB0 = b0 + pre;
  n -= pre;
  m -= pre;

  let suf = 0;
  while (suf < n && suf < m && a[a1 - 1 - suf] === b[b1 - 1 - suf]) {
    suf++;
    ctx.comparisons++;
  }
  const sA1 = a1 - suf;
  const sB1 = b1 - suf;
  n -= suf;
  m -= suf;

  if (n === 0 && m > 0) {
    out.push({
      type: "insert",
      leftStart: sA0,
      leftEnd: sA0,
      rightStart: sB0,
      rightEnd: sB1,
    });
  } else if (m === 0 && n > 0) {
    out.push({
      type: "delete",
      leftStart: sA0,
      leftEnd: sA1,
      rightStart: sB0,
      rightEnd: sB0,
    });
  } else if (n > 0 && m > 0) {
    if (checkBudgetNow(ctx)) {
      out.push(...coarseRangeOps(a, sA0, sA1, b, sB0, sB1, ctx));
    } else if (depth >= MAX_PATIENCE_DEPTH || (n <= 4 && m <= 4)) {
      out.push(...diffMyersRange(a, sA0, sA1, b, sB0, sB1, ctx));
    } else {
      const anchors = findUniqueAnchors(a, sA0, sA1, b, sB0, sB1, ctx);
      if (anchors.length === 0) {
        out.push(...diffMyersRange(a, sA0, sA1, b, sB0, sB1, ctx));
      } else {
        let curA = sA0;
        let curB = sB0;
        for (const anchor of anchors) {
          if (anchor.ai > curA || anchor.bi > curB) {
            patienceRecurse(a, curA, anchor.ai, b, curB, anchor.bi, depth + 1, ctx, out);
          }
          out.push({
            type: "equal",
            leftStart: anchor.ai,
            leftEnd: anchor.ai + 1,
            rightStart: anchor.bi,
            rightEnd: anchor.bi + 1,
          });
          curA = anchor.ai + 1;
          curB = anchor.bi + 1;
        }
        if (curA < sA1 || curB < sB1) {
          patienceRecurse(a, curA, sA1, b, curB, sB1, depth + 1, ctx, out);
        }
      }
    }
  }

  if (suf > 0) {
    out.push({
      type: "equal",
      leftStart: sA1,
      leftEnd: a1,
      rightStart: sB1,
      rightEnd: b1,
    });
  }
}

export function diffPatienceRange(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  ctx: DiffBudgetContext
): DiffOp[] {
  const out: DiffOp[] = [];
  patienceRecurse(a, a0, a1, b, b0, b1, 0, ctx, out);
  return coalesceOps(out);
}

export const patienceStrategy: DiffStrategy = {
  id: "patience",
  diff(a: readonly string[], b: readonly string[], opts: DiffOptions): DiffOp[] {
    const ctx = createBudgetContext(opts.timeoutMs);
    return diffPatienceRange(a, 0, a.length, b, 0, b.length, ctx);
  },
};
