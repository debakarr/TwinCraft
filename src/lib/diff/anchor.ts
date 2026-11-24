/**
 * Anchor / rolling-hash diff strategy for very large inputs (> 100k lines)
 * or high edit distance.
 *
 * - Computes a 32-bit FNV-1a hash per line (O(N + M) memory, 4 bytes/line).
 * - Hashes fixed-size blocks (64 -> 16 -> 4 lines) with a polynomial rolling hash.
 * - Matches unique block hashes, verifies exact line-by-line equality, orders
 *   anchors via LIS (guaranteeing strictly non-overlapping, monotonic matches),
 *   and expands each anchor to exact edit boundaries.
 * - Refines remaining small gaps with Patience/Myers, respecting the time budget.
 */
import { diffMyersRange } from "./myers";
import { diffPatienceRange, longestIncreasingMatches } from "./patience";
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

const BLOCK_SIZES = [64, 16, 4] as const;
const REFINE_THRESHOLD = 4096;
const ROLL_BASE = 1_000_003; // odd 32-bit multiplier for rolling polynomial hash

function fnv1aLine(line: string): number {
  let h = 0x811c9dc5;
  const len = line.length;
  for (let i = 0; i < len; i++) {
    h ^= line.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function hashLineRange(lines: readonly string[], start: number, end: number): Uint32Array {
  const out = new Uint32Array(end - start);
  for (let i = start; i < end; i++) {
    out[i - start] = fnv1aLine(lines[i]);
  }
  return out;
}

function pow32(base: number, exp: number): number {
  let res = 1;
  let b = base | 0;
  let e = exp;
  while (e > 0) {
    if (e & 1) res = Math.imul(res, b);
    b = Math.imul(b, b);
    e >>>= 1;
  }
  return res | 0;
}

interface VerifiedBlock {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

function findBlockAnchors(
  a: readonly string[],
  a0: number,
  a1: number,
  aHashes: Uint32Array,
  aHashBase: number,
  b: readonly string[],
  b0: number,
  b1: number,
  bHashes: Uint32Array,
  bHashBase: number,
  blockSize: number,
  ctx: DiffBudgetContext
): VerifiedBlock[] {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n < blockSize || m < blockSize) return [];

  // 1. Hash non-overlapping blocks of size `blockSize` in `a`; keep only unique hashes.
  const aBlockMap = new Map<number, number>();
  for (let i = a0; i + blockSize <= a1; i += blockSize) {
    if (isBudgetExpired(ctx)) return [];
    let h = 0;
    const base = i - aHashBase;
    for (let k = 0; k < blockSize; k++) {
      h = (Math.imul(h, ROLL_BASE) + aHashes[base + k]) | 0;
    }
    const key = h >>> 0;
    const prev = aBlockMap.get(key);
    if (prev === undefined) {
      aBlockMap.set(key, i);
    } else if (prev >= 0) {
      aBlockMap.set(key, -1);
    }
  }

  // 2. Slide a rolling window of size `blockSize` over `b` in O(m) time.
  const highPow = pow32(ROLL_BASE, blockSize - 1);
  let h = 0;
  const bBase0 = b0 - bHashBase;
  for (let k = 0; k < blockSize; k++) {
    h = (Math.imul(h, ROLL_BASE) + bHashes[bBase0 + k]) | 0;
  }

  // Track unique occurrences in `b` of hashes that are unique in `a`.
  const bMatchPos = new Map<number, number>(); // hash -> bStart (-1 if duplicate in b)
  const recordB = (key: number, pos: number) => {
    const ai = aBlockMap.get(key);
    if (ai === undefined || ai < 0) return;
    const prev = bMatchPos.get(key);
    if (prev === undefined) {
      bMatchPos.set(key, pos);
    } else if (prev >= 0) {
      bMatchPos.set(key, -1);
    }
  };

  recordB(h >>> 0, b0);
  for (let j = b0 + 1; j + blockSize <= b1; j++) {
    if ((j & 1023) === 0 && isBudgetExpired(ctx)) return [];
    const outVal = bHashes[j - 1 - bHashBase];
    const inVal = bHashes[j + blockSize - 1 - bHashBase];
    h = (Math.imul((h - Math.imul(outVal, highPow)) | 0, ROLL_BASE) + inVal) | 0;
    recordB(h >>> 0, j);
  }

  // 3. Collect verified unique matches sorted by `ai` ascending.
  const candidates: Array<{ ai: number; bi: number }> = [];
  for (const [key, bi] of bMatchPos) {
    if (bi < 0) continue;
    const ai = aBlockMap.get(key);
    if (ai === undefined || ai < 0) continue;
    // Exact line-by-line verification guards against any hash collision.
    let equal = true;
    for (let k = 0; k < blockSize; k++) {
      ctx.comparisons++;
      if (a[ai + k] !== b[bi + k]) {
        equal = false;
        break;
      }
    }
    if (equal) {
      candidates.push({ ai, bi });
    }
  }

  if (candidates.length === 0) return [];
  candidates.sort((x, y) => x.ai - y.ai);

  // 4. LIS guarantees strictly increasing order in both a and b.
  const ordered = longestIncreasingMatches(candidates);

  // 5. Enforce strict non-overlap on b (a blocks are already non-overlapping by stride)
  //    and greedily expand each block to exact line boundaries.
  const blocks: VerifiedBlock[] = [];
  let prevAEnd = a0;
  let prevBEnd = b0;

  for (const match of ordered) {
    if (match.ai < prevAEnd || match.bi < prevBEnd) continue;
    let sA = match.ai;
    let sB = match.bi;
    while (sA > prevAEnd && sB > prevBEnd && a[sA - 1] === b[sB - 1]) {
      sA--;
      sB--;
      ctx.comparisons++;
    }
    let eA = match.ai + blockSize;
    let eB = match.bi + blockSize;
    while (eA < a1 && eB < b1 && a[eA] === b[eB]) {
      eA++;
      eB++;
      ctx.comparisons++;
    }
    blocks.push({ aStart: sA, aEnd: eA, bStart: sB, bEnd: eB });
    prevAEnd = eA;
    prevBEnd = eB;
  }

  return blocks;
}

function anchorRecurse(
  a: readonly string[],
  a0: number,
  a1: number,
  aHashes: Uint32Array,
  aHashBase: number,
  b: readonly string[],
  b0: number,
  b1: number,
  bHashes: Uint32Array,
  bHashBase: number,
  level: number,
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
    } else if (n + m <= REFINE_THRESHOLD) {
      out.push(...diffPatienceRange(a, sA0, sA1, b, sB0, sB1, ctx));
    } else if (level < BLOCK_SIZES.length) {
      const blockSize = BLOCK_SIZES[level];
      const anchors = findBlockAnchors(
        a,
        sA0,
        sA1,
        aHashes,
        aHashBase,
        b,
        sB0,
        sB1,
        bHashes,
        bHashBase,
        blockSize,
        ctx
      );
      if (anchors.length === 0) {
        anchorRecurse(a, sA0, sA1, aHashes, aHashBase, b, sB0, sB1, bHashes, bHashBase, level + 1, ctx, out);
      } else {
        let curA = sA0;
        let curB = sB0;
        for (const blk of anchors) {
          if (blk.aStart > curA || blk.bStart > curB) {
            anchorRecurse(
              a,
              curA,
              blk.aStart,
              aHashes,
              aHashBase,
              b,
              curB,
              blk.bStart,
              bHashes,
              bHashBase,
              level + 1,
              ctx,
              out
            );
          }
          out.push({
            type: "equal",
            leftStart: blk.aStart,
            leftEnd: blk.aEnd,
            rightStart: blk.bStart,
            rightEnd: blk.bEnd,
          });
          curA = blk.aEnd;
          curB = blk.bEnd;
        }
        if (curA < sA1 || curB < sB1) {
          anchorRecurse(
            a,
            curA,
            sA1,
            aHashes,
            aHashBase,
            b,
            curB,
            sB1,
            bHashes,
            bHashBase,
            level + 1,
            ctx,
            out
          );
        }
      }
    } else {
      // Final refinement fallback when no block anchors exist.
      out.push(...diffMyersRange(a, sA0, sA1, b, sB0, sB1, ctx));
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

export function diffAnchorRange(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  ctx: DiffBudgetContext
): DiffOp[] {
  // Strip outer prefix/suffix before hashing so mostly-equal huge files skip hashing equal ends.
  let n = a1 - a0;
  let m = b1 - b0;
  let pre = 0;
  while (pre < n && pre < m && a[a0 + pre] === b[b0 + pre]) {
    pre++;
    ctx.comparisons++;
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

  const out: DiffOp[] = [];
  if (pre > 0) {
    out.push({ type: "equal", leftStart: a0, leftEnd: sA0, rightStart: b0, rightEnd: sB0 });
  }
  if (n === 0 && m > 0) {
    out.push({ type: "insert", leftStart: sA0, leftEnd: sA0, rightStart: sB0, rightEnd: sB1 });
  } else if (m === 0 && n > 0) {
    out.push({ type: "delete", leftStart: sA0, leftEnd: sA1, rightStart: sB0, rightEnd: sB0 });
  } else if (n > 0 && m > 0) {
    if (checkBudgetNow(ctx)) {
      out.push(...coarseRangeOps(a, sA0, sA1, b, sB0, sB1, ctx));
    } else if (n + m <= REFINE_THRESHOLD) {
      out.push(...diffPatienceRange(a, sA0, sA1, b, sB0, sB1, ctx));
    } else {
      const aHashes = hashLineRange(a, sA0, sA1);
      const bHashes = hashLineRange(b, sB0, sB1);
      anchorRecurse(a, sA0, sA1, aHashes, sA0, b, sB0, sB1, bHashes, sB0, 0, ctx, out);
    }
  }
  if (suf > 0) {
    out.push({ type: "equal", leftStart: sA1, leftEnd: a1, rightStart: sB1, rightEnd: b1 });
  }
  return coalesceOps(out);
}

export const anchorStrategy: DiffStrategy = {
  id: "anchor",
  diff(a: readonly string[], b: readonly string[], opts: DiffOptions): DiffOp[] {
    const ctx = createBudgetContext(opts.timeoutMs);
    return diffAnchorRange(a, 0, a.length, b, 0, b.length, ctx);
  },
};
