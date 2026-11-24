/**
 * Diff strategy registry, auto-selection, execution pipeline, and adapters.
 *
 * Pipeline:
 * 1. Validate & resolve manual `alignments` (`pair`, `isolate`, `unalign`) and `neverAlign`.
 * 2. Select concrete algorithm (`auto` -> patience / anchor / myers per input profile).
 * 3. Execute strategy over each unaligned/isolated partition with explicit budget tracking.
 * 4. Pair modified lines within `replace` ops (monotonic DP / greedy with `closeness`,
 *    `skewTolerance`, `neverAlign`), splitting zero-pair replaces into `delete` + `insert`.
 * 5. Optionally annotate moved blocks (`detectMoves`) without changing add/delete counts.
 */
import type { ArrayChange } from "diff";
import { resolveAlignments } from "./alignment";
import { anchorStrategy, diffAnchorRange } from "./anchor";
import { diffHistogramRange, histogramStrategy } from "./histogram";
import { annotateMovedBlocks } from "./moves";
import { diffMyersRange, myersStrategy } from "./myers";
import {
  compileNeverAlignPatterns,
  computeLineSimilarity,
  pairReplaceBlock,
} from "./pairing";
import { diffPatienceRange, patienceStrategy } from "./patience";
import {
  coarseRangeOps,
  createBudgetContext,
  mergeDiffOptions,
  type ConcreteDiffAlgorithm,
  type DiffAlgorithm,
  type DiffBudgetContext,
  type DiffExecutionResult,
  type DiffMeta,
  type DiffOp,
  type DiffOptions,
  type DiffPair,
  type DiffStrategy,
} from "./strategy";

const SMALL_INPUT_LIMIT = 5_000;
const LARGE_INPUT_LIMIT = 100_000;
const VERY_LONG_LINE_CHARS = 16_384;
const TRUNCATE_KEY_CHARS = 2_048;

const STRATEGIES: Record<ConcreteDiffAlgorithm, DiffStrategy> = {
  myers: myersStrategy,
  patience: patienceStrategy,
  histogram: histogramStrategy,
  anchor: anchorStrategy,
};

export function getDiffStrategy(id: ConcreteDiffAlgorithm): DiffStrategy {
  return STRATEGIES[id];
}

export function listDiffStrategies(): DiffStrategy[] {
  return [myersStrategy, patienceStrategy, histogramStrategy, anchorStrategy];
}

function hasVeryLongOrBinaryLines(a: readonly string[], b: readonly string[]): boolean {
  const check = (arr: readonly string[]) => {
    const sampleStep = Math.max(1, Math.floor(arr.length / 256));
    let totalLen = 0;
    let sampled = 0;
    for (let i = 0; i < arr.length; i += sampleStep) {
      const line = arr[i];
      if (line.length > VERY_LONG_LINE_CHARS) return true;
      if (line.indexOf("\0") !== -1) return true;
      totalLen += line.length;
      sampled++;
    }
    return sampled > 0 && totalLen / sampled > 4096;
  };
  return check(a) || check(b);
}

/**
 * Resolve `"auto"` into a concrete strategy based on input size and shape.
 */
export function selectAlgorithm(
  a: readonly string[],
  b: readonly string[],
  requested: DiffAlgorithm
): { algorithm: ConcreteDiffAlgorithm; useTruncatedKeys: boolean } {
  if (requested !== "auto") {
    return { algorithm: requested, useTruncatedKeys: false };
  }
  if (hasVeryLongOrBinaryLines(a, b)) {
    return { algorithm: "myers", useTruncatedKeys: true };
  }
  const maxLines = Math.max(a.length, b.length);
  if (maxLines > LARGE_INPUT_LIMIT) {
    return { algorithm: "anchor", useTruncatedKeys: false };
  }
  if (maxLines < SMALL_INPUT_LIMIT) {
    return { algorithm: "patience", useTruncatedKeys: false };
  }
  // 5k..100k: patience (with Myers fallback on timeout inside runRangeStrategy).
  return { algorithm: "patience", useTruncatedKeys: false };
}

function runConcreteRange(
  algorithm: ConcreteDiffAlgorithm,
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  ctx: DiffBudgetContext,
  useTruncatedKeys: boolean
): DiffOp[] {
  if (a0 === a1 && b0 === b1) return [];
  if (a0 === a1) {
    return [{ type: "insert", leftStart: a0, leftEnd: a0, rightStart: b0, rightEnd: b1 }];
  }
  if (b0 === b1) {
    return [{ type: "delete", leftStart: a0, leftEnd: a1, rightStart: b0, rightEnd: b0 }];
  }

  if (useTruncatedKeys && algorithm === "myers") {
    // Compare truncated keys first, then split any false-equal lines where full text differs.
    const aKeys = new Array<string>(a1 - a0);
    for (let i = a0; i < a1; i++) {
      const s = a[i];
      aKeys[i - a0] = s.length > TRUNCATE_KEY_CHARS ? `${s.length}:${s.slice(0, TRUNCATE_KEY_CHARS)}` : s;
    }
    const bKeys = new Array<string>(b1 - b0);
    for (let j = b0; j < b1; j++) {
      const s = b[j];
      bKeys[j - b0] = s.length > TRUNCATE_KEY_CHARS ? `${s.length}:${s.slice(0, TRUNCATE_KEY_CHARS)}` : s;
    }
    const rawOps = diffMyersRange(aKeys, 0, aKeys.length, bKeys, 0, bKeys.length, ctx);
    const verified: DiffOp[] = [];
    for (const op of rawOps) {
      const ls = a0 + op.leftStart;
      const le = a0 + op.leftEnd;
      const rs = b0 + op.rightStart;
      const re = b0 + op.rightEnd;
      if (op.type !== "equal") {
        verified.push({ ...op, leftStart: ls, leftEnd: le, rightStart: rs, rightEnd: re });
        continue;
      }
      // Verify exact equality on every line in equal run so result is never silently wrong.
      let runStart = 0;
      const len = le - ls;
      let runEqual = a[ls] === b[rs];
      for (let k = 1; k <= len; k++) {
        const curEqual = k < len ? a[ls + k] === b[rs + k] : !runEqual;
        if (curEqual !== runEqual) {
          verified.push({
            type: runEqual ? "equal" : "replace",
            leftStart: ls + runStart,
            leftEnd: ls + k,
            rightStart: rs + runStart,
            rightEnd: rs + k,
          });
          runStart = k;
          runEqual = curEqual;
        }
      }
    }
    return verified;
  }

  switch (algorithm) {
    case "myers":
      return diffMyersRange(a, a0, a1, b, b0, b1, ctx);
    case "patience":
      return diffPatienceRange(a, a0, a1, b, b0, b1, ctx);
    case "histogram":
      return diffHistogramRange(a, a0, a1, b, b0, b1, ctx);
    case "anchor":
      return diffAnchorRange(a, a0, a1, b, b0, b1, ctx);
  }
}

export interface RunDiffHooks {
  checkCancelled?: () => void;
  /** Optional raw (unnormalized) lines used for `neverAlign` regex matching. */
  rawA?: readonly string[];
  rawB?: readonly string[];
}

/**
 * Execute the full diff pipeline (alignments -> strategy -> pairing -> move detection)
 * and return both `DiffOp[]` and `DiffMeta`.
 */
export function runDiff(
  a: readonly string[],
  b: readonly string[],
  options?: Partial<DiffOptions>,
  hooks?: RunDiffHooks
): DiffExecutionResult {
  const startedAt = Date.now();
  const opts = mergeDiffOptions(options);

  // Validate alignments and neverAlign regexes at API boundary.
  const activeAlignments = resolveAlignments(opts.alignments, a.length, b.length);
  const neverAlignRegexes = compileNeverAlignPatterns(opts.neverAlign);

  const { algorithm: initialAlgorithm, useTruncatedKeys } = selectAlgorithm(a, b, opts.algorithm);
  let algorithmUsed: ConcreteDiffAlgorithm = initialAlgorithm;
  const ctx = createBudgetContext(opts.timeoutMs, hooks?.checkCancelled);

  // Run diff across partitions defined by manual alignment commands.
  const rawOps: DiffOp[] = [];
  let curA = 0;
  let curB = 0;

  const diffGap = (a0: number, a1: number, b0: number, b1: number) => {
    if (a0 === a1 && b0 === b1) return;
    if (ctx.degraded) {
      rawOps.push(...coarseRangeOps(a, a0, a1, b, b0, b1, ctx));
      return;
    }
    const maxSpan = Math.max(a1 - a0, b1 - b0);
    // For "auto" on medium-large inputs (5k..100k) with a non-trivial budget,
    // fall back to O(n) anchor strategy if patience hits 70% of the time budget.
    if (
      opts.algorithm === "auto" &&
      initialAlgorithm === "patience" &&
      maxSpan >= SMALL_INPUT_LIMIT &&
      opts.timeoutMs >= 50
    ) {
      const patienceBudget = createBudgetContext(Math.floor(opts.timeoutMs * 0.7), hooks?.checkCancelled);
      const attempt = runConcreteRange("patience", a, a0, a1, b, b0, b1, patienceBudget, false);
      ctx.comparisons += patienceBudget.comparisons;
      if (!patienceBudget.degraded) {
        rawOps.push(...attempt);
        return;
      }
      const remainingMs = Math.max(0, ctx.deadline - Date.now());
      if (remainingMs > 0) {
        const anchorBudget = createBudgetContext(remainingMs, hooks?.checkCancelled);
        const anchorAttempt = runConcreteRange("anchor", a, a0, a1, b, b0, b1, anchorBudget, false);
        ctx.comparisons += anchorBudget.comparisons;
        algorithmUsed = "anchor";
        if (anchorBudget.degraded) {
          ctx.degraded = true;
          ctx.reason = anchorBudget.reason ?? "timeout";
        }
        rawOps.push(...anchorAttempt);
        return;
      }
      ctx.degraded = true;
      ctx.reason = patienceBudget.reason ?? "timeout";
      rawOps.push(...attempt);
      return;
    }
    rawOps.push(...runConcreteRange(initialAlgorithm, a, a0, a1, b, b0, b1, ctx, useTruncatedKeys));
  };

  for (const align of activeAlignments) {
    const [ls, le] = align.left;
    const [rs, re] = align.right;
    diffGap(curA, ls, curB, rs);

    if (align.kind === "pair") {
      // Force the two ranges to be compared against each other by position.
      const count = Math.min(le - ls, re - rs);
      const pairs: DiffPair[] = [];
      for (let k = 0; k < count; k++) {
        pairs.push({
          left: ls + k,
          right: rs + k,
          similarity: computeLineSimilarity(a[ls + k], b[rs + k], opts.wordSegmenter, 0),
        });
      }
      rawOps.push({
        type: "replace",
        leftStart: ls,
        leftEnd: le,
        rightStart: rs,
        rightEnd: re,
        pairs,
        manual: true,
      });
    } else {
      // `isolate`: diff the selected ranges independently so lines inside never pair outside.
      diffGap(ls, le, rs, re);
    }

    curA = le;
    curB = re;
  }

  diffGap(curA, a.length, curB, b.length);

  // Pair modified lines inside non-manual `replace` ops.
  // Skip expensive pairing when the diff already degraded due to timeout.
  const pairedOps: DiffOp[] = [];
  for (const op of rawOps) {
    if (op.type !== "replace" || op.manual) {
      pairedOps.push(op);
      continue;
    }
    const pairs = ctx.degraded
      ? []
      : pairReplaceBlock({
          leftLines: a,
          rightLines: b,
          leftStart: op.leftStart,
          leftEnd: op.leftEnd,
          rightStart: op.rightStart,
          rightEnd: op.rightEnd,
          rawLeft: hooks?.rawA,
          rawRight: hooks?.rawB,
          skewTolerance: opts.skewTolerance,
          closeness: opts.closeness,
          neverAlignRegexes,
          wordSegmenter: opts.wordSegmenter,
        });

    if (pairs.length === 0) {
      // Unpaired replace splits cleanly into delete + insert.
      if (op.leftEnd > op.leftStart) {
        pairedOps.push({
          type: "delete",
          leftStart: op.leftStart,
          leftEnd: op.leftEnd,
          rightStart: op.rightStart,
          rightEnd: op.rightStart,
        });
      }
      if (op.rightEnd > op.rightStart) {
        pairedOps.push({
          type: "insert",
          leftStart: op.leftEnd,
          leftEnd: op.leftEnd,
          rightStart: op.rightStart,
          rightEnd: op.rightEnd,
        });
      }
    } else {
      pairedOps.push({
        ...op,
        pairs,
      });
    }
  }

  const finalOps = opts.detectMoves && !ctx.degraded
    ? annotateMovedBlocks(a, b, pairedOps)
    : pairedOps;

  const meta: DiffMeta = {
    algorithmRequested: opts.algorithm,
    algorithmUsed,
    degraded: ctx.degraded,
    ...(ctx.reason ? { reason: ctx.reason } : {}),
    elapsedMs: Math.max(0, Date.now() - startedAt),
    comparisons: ctx.comparisons,
  };

  return { ops: finalOps, meta };
}

/**
 * Adapter converting `DiffOp[]` back to `diff`'s `ArrayChange<string>[]` contract
 * used by `merge3.ts` and `diffLineArrays()`.
 */
export function diffOpsToArrayChanges(
  a: readonly string[],
  b: readonly string[],
  ops: readonly DiffOp[]
): ArrayChange<string>[] {
  const out: ArrayChange<string>[] = [];
  const push = (slice: string[], added: boolean, removed: boolean) => {
    if (slice.length === 0) return;
    const prev = out[out.length - 1];
    if (prev && prev.added === added && prev.removed === removed) {
      prev.value.push(...slice);
      prev.count = prev.value.length;
      return;
    }
    out.push({ value: slice, added, removed, count: slice.length });
  };

  for (const op of ops) {
    if (op.type === "equal") {
      push(a.slice(op.leftStart, op.leftEnd), false, false);
    } else if (op.type === "delete") {
      push(a.slice(op.leftStart, op.leftEnd), false, true);
    } else if (op.type === "insert") {
      push(b.slice(op.rightStart, op.rightEnd), true, false);
    } else {
      // replace -> removed left slice followed by added right slice
      push(a.slice(op.leftStart, op.leftEnd), false, true);
      push(b.slice(op.rightStart, op.rightEnd), true, false);
    }
  }
  return out;
}

/**
 * Apply a `DiffOp[]` edit script to `a` (referencing inserted/replaced lines from `b`)
 * to verify the fundamental invariant: `applyDiffOps(a, b, ops)` must equal `b` exactly.
 */
export function applyDiffOps(
  a: readonly string[],
  b: readonly string[],
  ops: readonly DiffOp[]
): string[] {
  const out: string[] = [];
  for (const op of ops) {
    if (op.type === "equal") {
      for (let i = op.leftStart; i < op.leftEnd; i++) out.push(a[i]);
    } else if (op.type === "insert" || op.type === "replace") {
      for (let j = op.rightStart; j < op.rightEnd; j++) out.push(b[j]);
    }
  }
  return out;
}
