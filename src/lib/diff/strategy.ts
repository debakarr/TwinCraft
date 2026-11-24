/**
 * Pluggable diff strategy contracts, options, and result metadata.
 *
 * Pure and worker-safe: no DOM, window, React, Zustand, or Electron dependencies.
 */

export type DiffAlgorithm = "auto" | "myers" | "patience" | "histogram" | "anchor";
export type ConcreteDiffAlgorithm = Exclude<DiffAlgorithm, "auto">;

export type AlignmentCommand =
  | { kind: "pair"; left: [number, number]; right: [number, number] }
  | { kind: "isolate"; left: [number, number]; right: [number, number] }
  | { kind: "unalign"; left: [number, number]; right: [number, number] };

export interface DiffOptions {
  algorithm: DiffAlgorithm;
  /** Hard budget; on expiry return the best partial result with `degraded: true`. */
  timeoutMs: number;
  /** Max line offset considered when pairing lines inside a replace block. */
  skewTolerance: number;
  /** 0..1 similarity required to pair two lines as "modified". */
  closeness: number;
  /** Regexes; matching lines are never paired, only added/removed. */
  neverAlign: string[];
  detectMoves: boolean;
  wordSegmenter: "whitespace" | "intl";
  /** Manual alignment commands from the UI (0-based half-open line ranges `[start, end)`). */
  alignments: AlignmentCommand[];
}

export interface DiffPair {
  left: number;
  right: number;
  similarity: number;
}

export interface DiffOp {
  type: "equal" | "delete" | "insert" | "replace";
  leftStart: number;
  leftEnd: number;
  rightStart: number;
  rightEnd: number;
  /** Only for replace: which lines are considered modified versions. */
  pairs?: DiffPair[];
  /** True when produced by a manual `pair` alignment command. */
  manual?: boolean;
  /** True when annotated as part of a moved block. */
  moved?: boolean;
  /** Shared group identifier linking a moved delete block and its matching insert block. */
  moveGroupId?: number;
}

export interface DiffMeta {
  algorithmRequested: DiffAlgorithm;
  algorithmUsed: ConcreteDiffAlgorithm;
  degraded: boolean;
  reason?: "timeout" | "memory" | "too-large";
  elapsedMs: number;
  comparisons: number;
}

export interface DiffStrategy {
  id: ConcreteDiffAlgorithm;
  diff(a: readonly string[], b: readonly string[], opts: DiffOptions): DiffOp[];
}

export interface DiffExecutionResult {
  ops: DiffOp[];
  meta: DiffMeta;
}

export const DEFAULT_DIFF_OPTIONS: DiffOptions = {
  algorithm: "auto",
  timeoutMs: 3000,
  skewTolerance: 8,
  closeness: 0.5,
  neverAlign: [],
  detectMoves: false,
  wordSegmenter: "whitespace",
  alignments: [],
};

export type AlignmentErrorCode = "out-of-bounds" | "invalid-range" | "overlapping";

export class InvalidAlignmentError extends Error {
  readonly code: AlignmentErrorCode;
  readonly commandIndex: number;
  readonly command: AlignmentCommand;

  constructor(code: AlignmentErrorCode, commandIndex: number, command: AlignmentCommand, message: string) {
    super(message);
    this.name = "InvalidAlignmentError";
    this.code = code;
    this.commandIndex = commandIndex;
    this.command = command;
  }
}

export class InvalidDiffPatternError extends Error {
  readonly pattern: string;

  constructor(pattern: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Invalid neverAlign pattern /${pattern}/: ${detail}`);
    this.name = "InvalidDiffPatternError";
    this.pattern = pattern;
  }
}

export function mergeDiffOptions(
  overrides?: Partial<DiffOptions>
): DiffOptions {
  if (!overrides) {
    return {
      ...DEFAULT_DIFF_OPTIONS,
      neverAlign: [],
      alignments: [],
    };
  }
  return {
    algorithm: overrides.algorithm ?? DEFAULT_DIFF_OPTIONS.algorithm,
    timeoutMs:
      overrides.timeoutMs !== undefined && Number.isFinite(overrides.timeoutMs)
        ? Math.max(0, overrides.timeoutMs)
        : DEFAULT_DIFF_OPTIONS.timeoutMs,
    skewTolerance:
      overrides.skewTolerance !== undefined && Number.isFinite(overrides.skewTolerance)
        ? Math.max(0, Math.floor(overrides.skewTolerance))
        : DEFAULT_DIFF_OPTIONS.skewTolerance,
    closeness:
      overrides.closeness !== undefined && Number.isFinite(overrides.closeness)
        ? Math.max(0, Math.min(1, overrides.closeness))
        : DEFAULT_DIFF_OPTIONS.closeness,
    neverAlign: overrides.neverAlign ? [...overrides.neverAlign] : [],
    detectMoves: overrides.detectMoves ?? DEFAULT_DIFF_OPTIONS.detectMoves,
    wordSegmenter: overrides.wordSegmenter ?? DEFAULT_DIFF_OPTIONS.wordSegmenter,
    alignments: overrides.alignments
      ? overrides.alignments.map((c) => ({
          kind: c.kind,
          left: [c.left[0], c.left[1]] as [number, number],
          right: [c.right[0], c.right[1]] as [number, number],
        }))
      : [],
  };
}

/** Internal execution context shared across strategies for budget & metrics. */
export interface DiffBudgetContext {
  readonly deadline: number;
  readonly timeoutMs: number;
  readonly checkCancelled?: () => void;
  comparisons: number;
  degraded: boolean;
  reason?: "timeout" | "memory" | "too-large";
  checkTick: number;
}

export function createBudgetContext(
  timeoutMs: number,
  checkCancelled?: () => void
): DiffBudgetContext {
  const safeTimeout = Math.max(0, timeoutMs);
  return {
    deadline: safeTimeout === 0 ? -1 : Date.now() + safeTimeout,
    timeoutMs: safeTimeout,
    checkCancelled,
    comparisons: 0,
    degraded: false,
    checkTick: 0,
  };
}

export function isBudgetExpired(ctx: DiffBudgetContext): boolean {
  if (ctx.degraded) return true;
  if (ctx.timeoutMs === 0) {
    ctx.degraded = true;
    ctx.reason = "timeout";
    return true;
  }
  ctx.checkTick++;
  if ((ctx.checkTick & 255) === 0) {
    ctx.checkCancelled?.();
    if (Date.now() >= ctx.deadline) {
      ctx.degraded = true;
      ctx.reason = "timeout";
      return true;
    }
  }
  return false;
}

export function checkBudgetNow(ctx: DiffBudgetContext): boolean {
  if (ctx.degraded) return true;
  ctx.checkCancelled?.();
  if (ctx.timeoutMs === 0 || Date.now() >= ctx.deadline) {
    ctx.degraded = true;
    ctx.reason = "timeout";
    return true;
  }
  return false;
}

/**
 * Coarse O(N) prefix/suffix diff for a sub-range `[a0, a1)` vs `[b0, b1)`.
 * Always produces an exact, reconstructable edit script.
 */
export function coarseRangeOps(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  ctx?: DiffBudgetContext
): DiffOp[] {
  const n = a1 - a0;
  const m = b1 - b0;
  let pre = 0;
  while (pre < n && pre < m && a[a0 + pre] === b[b0 + pre]) {
    pre++;
    if (ctx) ctx.comparisons++;
  }
  let suf = 0;
  while (
    suf < n - pre &&
    suf < m - pre &&
    a[a1 - 1 - suf] === b[b1 - 1 - suf]
  ) {
    suf++;
    if (ctx) ctx.comparisons++;
  }

  const ops: DiffOp[] = [];
  if (pre > 0) {
    ops.push({
      type: "equal",
      leftStart: a0,
      leftEnd: a0 + pre,
      rightStart: b0,
      rightEnd: b0 + pre,
    });
  }
  const midLStart = a0 + pre;
  const midLEnd = a1 - suf;
  const midRStart = b0 + pre;
  const midREnd = b1 - suf;
  const delLen = midLEnd - midLStart;
  const insLen = midREnd - midRStart;
  if (delLen > 0 && insLen > 0) {
    ops.push({
      type: "replace",
      leftStart: midLStart,
      leftEnd: midLEnd,
      rightStart: midRStart,
      rightEnd: midREnd,
    });
  } else if (delLen > 0) {
    ops.push({
      type: "delete",
      leftStart: midLStart,
      leftEnd: midLEnd,
      rightStart: midRStart,
      rightEnd: midRStart,
    });
  } else if (insLen > 0) {
    ops.push({
      type: "insert",
      leftStart: midLStart,
      leftEnd: midLStart,
      rightStart: midRStart,
      rightEnd: midREnd,
    });
  }
  if (suf > 0) {
    ops.push({
      type: "equal",
      leftStart: a1 - suf,
      leftEnd: a1,
      rightStart: b1 - suf,
      rightEnd: b1,
    });
  }
  return ops;
}

/**
 * Coalesce adjacent ops of the same type and merge adjacent delete+insert into replace.
 * Does not merge manual or moved-annotated ops across boundaries.
 */
export function coalesceOps(raw: readonly DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  for (const op of raw) {
    if (op.leftStart === op.leftEnd && op.rightStart === op.rightEnd) continue;
    const prev = out[out.length - 1];
    if (
      prev &&
      !prev.manual &&
      !op.manual &&
      !prev.moved &&
      !op.moved
    ) {
      if (prev.type === "equal" && op.type === "equal") {
        prev.leftEnd = op.leftEnd;
        prev.rightEnd = op.rightEnd;
        continue;
      }
      if (prev.type !== "equal" && op.type !== "equal") {
        prev.leftEnd = op.leftEnd;
        prev.rightEnd = op.rightEnd;
        prev.type =
          prev.leftEnd > prev.leftStart && prev.rightEnd > prev.rightStart
            ? "replace"
            : prev.leftEnd > prev.leftStart
              ? "delete"
              : "insert";
        prev.pairs = undefined;
        continue;
      }
    }
    out.push({ ...op });
  }
  return out;
}
