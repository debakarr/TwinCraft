/**
 * Histogram diff strategy (generalization of Patience diff).
 *
 * Counts line occurrences in both ranges and anchors on the lowest-frequency
 * common lines:
 * - When unique common lines exist (frequency 1 on both sides), takes their LIS
 *   for fast O(n log n) splitting.
 * - Otherwise picks the lowest-frequency common line (up to MAX_OCCURRENCES)
 *   that yields the longest contiguous matching block, splits around it, and
 *   recurses. Falls back to Myers when no low-frequency anchor exists.
 */
import { diffMyersRange } from "./myers";
import { longestIncreasingMatches } from "./patience";
import {
  checkBudgetNow,
  coalesceOps,
  coarseRangeOps,
  createBudgetContext,
  isBudgetExpired,
  type DiffBudgetContext,
  type DiffOp,
  type DiffOptions,
  type DiffStrategy,
} from "./strategy";

const MAX_OCCURRENCES = 64;
const MAX_HISTOGRAM_DEPTH = 48;

interface BestBlock {
  aStart: number;
  bStart: number;
  length: number;
  cost: number;
}

function findLowestFreqBlock(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  ctx: DiffBudgetContext
): { uniqueAnchors: Array<{ ai: number; bi: number }> } | { block: BestBlock } | null {
  const aPositions = new Map<string, number[]>();
  for (let i = a0; i < a1; i++) {
    const line = a[i];
    const list = aPositions.get(line);
    if (!list) {
      aPositions.set(line, [i]);
    } else if (list.length <= MAX_OCCURRENCES) {
      list.push(i);
    }
    ctx.comparisons++;
  }

  const bPositions = new Map<string, number[]>();
  for (let j = b0; j < b1; j++) {
    const line = b[j];
    const aList = aPositions.get(line);
    if (!aList || aList.length > MAX_OCCURRENCES) continue;
    const list = bPositions.get(line);
    if (!list) {
      bPositions.set(line, [j]);
    } else if (list.length <= MAX_OCCURRENCES) {
      list.push(j);
    }
    ctx.comparisons++;
  }

  // Fast path: collect unique-on-both-sides lines first (cost === 2).
  const uniqueMatches: Array<{ ai: number; bi: number }> = [];
  for (let i = a0; i < a1; i++) {
    const line = a[i];
    const aList = aPositions.get(line);
    if (!aList || aList.length !== 1) continue;
    const bList = bPositions.get(line);
    if (bList && bList.length === 1) {
      uniqueMatches.push({ ai: i, bi: bList[0] });
    }
  }
  if (uniqueMatches.length > 0) {
    return { uniqueAnchors: longestIncreasingMatches(uniqueMatches) };
  }

  // Otherwise pick the longest contiguous matching block seeded by the
  // lowest-frequency common line (cost = countA + countB).
  let best: BestBlock | null = null;
  let minCost = MAX_OCCURRENCES * 2 + 1;

  for (const [line, bList] of bPositions) {
    if (isBudgetExpired(ctx)) return null;
    if (bList.length > MAX_OCCURRENCES) continue;
    const aList = aPositions.get(line);
    if (!aList || aList.length > MAX_OCCURRENCES) continue;
    const cost = aList.length + bList.length;
    if (cost > minCost) continue;

    for (const ai of aList) {
      for (const bi of bList) {
        if (isBudgetExpired(ctx)) return null;
        // Extend upward and downward to find maximal contiguous equal block.
        let sA = ai;
        let sB = bi;
        while (sA > a0 && sB > b0 && a[sA - 1] === b[sB - 1]) {
          sA--;
          sB--;
          ctx.comparisons++;
        }
        let eA = ai + 1;
        let eB = bi + 1;
        while (eA < a1 && eB < b1 && a[eA] === b[eB]) {
          eA++;
          eB++;
          ctx.comparisons++;
        }
        const length = eA - sA;
        if (
          !best ||
          cost < minCost ||
          (cost === minCost && length > best.length)
        ) {
          minCost = cost;
          best = { aStart: sA, bStart: sB, length, cost };
        }
      }
    }
  }

  return best ? { block: best } : null;
}

function histogramRecurse(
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
    } else if (depth >= MAX_HISTOGRAM_DEPTH || (n <= 4 && m <= 4)) {
      out.push(...diffMyersRange(a, sA0, sA1, b, sB0, sB1, ctx));
    } else {
      const found = findLowestFreqBlock(a, sA0, sA1, b, sB0, sB1, ctx);
      if (!found) {
        if (ctx.degraded) {
          out.push(...coarseRangeOps(a, sA0, sA1, b, sB0, sB1, ctx));
        } else {
          out.push(...diffMyersRange(a, sA0, sA1, b, sB0, sB1, ctx));
        }
      } else if ("uniqueAnchors" in found) {
        let curA = sA0;
        let curB = sB0;
        for (const anchor of found.uniqueAnchors) {
          if (anchor.ai > curA || anchor.bi > curB) {
            histogramRecurse(a, curA, anchor.ai, b, curB, anchor.bi, depth + 1, ctx, out);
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
          histogramRecurse(a, curA, sA1, b, curB, sB1, depth + 1, ctx, out);
        }
      } else {
        const { aStart, bStart, length } = found.block;
        if (aStart > sA0 || bStart > sB0) {
          histogramRecurse(a, sA0, aStart, b, sB0, bStart, depth + 1, ctx, out);
        }
        out.push({
          type: "equal",
          leftStart: aStart,
          leftEnd: aStart + length,
          rightStart: bStart,
          rightEnd: bStart + length,
        });
        const aAfter = aStart + length;
        const bAfter = bStart + length;
        if (aAfter < sA1 || bAfter < sB1) {
          histogramRecurse(a, aAfter, sA1, b, bAfter, sB1, depth + 1, ctx, out);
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

export function diffHistogramRange(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  ctx: DiffBudgetContext
): DiffOp[] {
  const out: DiffOp[] = [];
  histogramRecurse(a, a0, a1, b, b0, b1, 0, ctx, out);
  return coalesceOps(out);
}

export const histogramStrategy: DiffStrategy = {
  id: "histogram",
  diff(a: readonly string[], b: readonly string[], opts: DiffOptions): DiffOp[] {
    const ctx = createBudgetContext(opts.timeoutMs);
    return diffHistogramRange(a, 0, a.length, b, 0, b.length, ctx);
  },
};
