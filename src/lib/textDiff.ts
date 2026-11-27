import type { ArrayChange } from "diff";
import type { CompareResult, DiffLine, InlineDiff, TextCompareOptions } from "@/types";
import {
  MAX_HIGHLIGHT_LINE_CHARS,
  type Grammar,
} from "@/lib/compare/grammar";
import {
  DEFAULT_RULES,
  extractComparisonStream,
  fromTextOptions,
  isComparisonRules,
  type ComparisonRules,
  type LineModel,
} from "@/lib/compare/rules";
import {
  DEFAULT_DIFF_OPTIONS,
  computeWordInlineDiff,
  diffOpsToArrayChanges,
  mergeDiffOptions,
  resolveAlignments,
  runDiff,
  type AlignmentCommand,
  type DiffMeta,
  type DiffOp,
  type DiffOptions,
  type WordSegmenterKind,
} from "@/lib/diff";

/**
 * Wall-clock budget for one line-level diff.
 */
const DIFF_TIMEOUT_MS = DEFAULT_DIFF_OPTIONS.timeoutMs;
/** Lines longer than this (minified bundles, data blobs) skip word-level highlighting. */
const MAX_INLINE_DIFF_CHARS = DEFAULT_RULES.inlineDiffMaxChars;

export const defaultTextOptions: TextCompareOptions = {
  ignore_whitespace: false,
  ignore_case: false,
  ignore_blank_lines: false,
};

export function toLines(content: string): string[] {
  const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export interface ComputeHooks {
  /** Called periodically; throw CancelledError to abort cooperatively. */
  checkCancelled?: () => void;
  /** Progress callback `(done, total, phase)`. */
  onProgress?: (done: number, total: number, phase: string) => void;
  /** Optional wall-clock budget override (default 3000 ms). */
  timeoutMs?: number;
  /** Optional pluggable diff strategy & alignment options. */
  diffOptions?: Partial<DiffOptions>;
}

export interface LineDiffResult {
  changes: ArrayChange<string>[];
  degraded: boolean;
  meta: DiffMeta;
}

/**
 * Line-array diff backed by the pluggable diff strategy engine, returning
 * `ArrayChange<string>[]` + `degraded` + `meta` for `merge3.ts` and adapters.
 */
export function diffLineArraysWithMeta(
  a: string[],
  b: string[],
  timeoutMs: number = DIFF_TIMEOUT_MS,
  diffOptions?: Partial<DiffOptions>
): LineDiffResult {
  const merged = mergeDiffOptions({
    ...diffOptions,
    timeoutMs: diffOptions?.timeoutMs ?? timeoutMs,
  });
  const { ops, meta } = runDiff(a, b, merged);
  return {
    changes: diffOpsToArrayChanges(a, b, ops),
    degraded: meta.degraded,
    meta,
  };
}

/**
 * Adapter keeping `merge3.ts` and external callers stable on `ArrayChange<string>[]`.
 */
export function diffLineArrays(
  a: string[],
  b: string[],
  diffOptions?: Partial<DiffOptions>
): ArrayChange<string>[] {
  return diffLineArraysWithMeta(a, b, DIFF_TIMEOUT_MS, diffOptions).changes;
}

/** Prefix/suffix-only diff: O(N), used when the precise diff is too expensive. */
export function coarseLineDiff(a: string[], b: string[]): ArrayChange<string>[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) {
    suf++;
  }
  const out: ArrayChange<string>[] = [];
  const push = (value: string[], added: boolean, removed: boolean) => {
    if (value.length > 0) out.push({ value, added, removed, count: value.length });
  };
  push(a.slice(0, pre), false, false);
  push(a.slice(pre, a.length - suf), false, true);
  push(b.slice(pre, b.length - suf), true, false);
  push(a.slice(a.length - suf), false, false);
  return out;
}

export function computeInlineDiff(
  left: string,
  right: string,
  maxChars: number = MAX_INLINE_DIFF_CHARS,
  wordSegmenter: WordSegmenterKind = "whitespace"
): { segments: InlineDiff[]; changed: boolean } {
  return computeWordInlineDiff(left, right, maxChars, wordSegmenter);
}

const YIELD_INTERVAL_MS = 8;
const BUILD_CHECK_MASK = 1023;

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function lowerBound(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Map raw 0-based alignment commands into kept-stream indices when blank lines
 * or line filters exclude rows. Always validates against raw lengths first.
 */
function mapAlignmentsToStream(
  commands: readonly AlignmentCommand[],
  leftRawLen: number,
  rightRawLen: number,
  lKeep: readonly number[],
  rKeep: readonly number[]
): AlignmentCommand[] {
  if (commands.length === 0) return [];
  if (lKeep.length === leftRawLen && rKeep.length === rightRawLen) {
    return commands.slice();
  }
  const resolved = resolveAlignments(commands, leftRawLen, rightRawLen);
  const mapped: AlignmentCommand[] = [];
  for (const cmd of resolved) {
    const ls = lowerBound(lKeep, cmd.left[0]);
    const le = lowerBound(lKeep, cmd.left[1]);
    const rs = lowerBound(rKeep, cmd.right[0]);
    const re = lowerBound(rKeep, cmd.right[1]);
    if (ls < le && rs < re) {
      mapped.push({
        kind: cmd.kind,
        left: [ls, le],
        right: [rs, re],
      });
    }
  }
  return mapped;
}

function resolveDiffOptionsFromHooks(hooks?: ComputeHooks): DiffOptions {
  return mergeDiffOptions({
    ...hooks?.diffOptions,
    ...(hooks?.timeoutMs !== undefined && hooks.diffOptions?.timeoutMs === undefined
      ? { timeoutMs: hooks.timeoutMs }
      : {}),
  });
}

function buildRow(
  ln: number | null,
  rn: number | null,
  lc: string | null,
  rc: string | null,
  changeType: DiffLine["change_type"],
  inline: InlineDiff[],
  op?: DiffOp,
  leftModel?: LineModel,
  rightModel?: LineModel,
  attachTokens = false
): DiffLine {
  const row: DiffLine = {
    line_number_left: ln,
    line_number_right: rn,
    left_content: lc,
    right_content: rc,
    content: lc ?? rc ?? "",
    change_type: changeType,
    inline_diffs: inline,
  };
  if (op?.moved) row.moved = true;
  if (op?.moveGroupId !== undefined) row.move_group_id = op.moveGroupId;
  if (op?.manual) row.manual = true;

  if (attachTokens) {
    if (
      leftModel &&
      leftModel.raw.length <= MAX_HIGHLIGHT_LINE_CHARS &&
      leftModel.tokens.length > 0
    ) {
      row.left_tokens = leftModel.tokens;
    }
    if (
      rightModel &&
      rightModel.raw.length <= MAX_HIGHLIGHT_LINE_CHARS &&
      rightModel.tokens.length > 0
    ) {
      row.right_tokens = rightModel.tokens;
    }
  }

  if (changeType !== "equal") {
    let isUnimportant = false;
    if (changeType === "modified" && leftModel && rightModel) {
      isUnimportant = leftModel.importantKey === rightModel.importantKey;
    } else if (changeType === "deleted" && leftModel) {
      isUnimportant = leftModel.isUnimportantOnly;
    } else if (changeType === "inserted" && rightModel) {
      isUnimportant = rightModel.isUnimportantOnly;
    }
    if (isUnimportant) {
      row.unimportant = true;
    }
    if (leftModel && leftModel.unimportantSpans.length > 0) {
      row.left_unimportant = leftModel.unimportantSpans;
    }
    if (rightModel && rightModel.unimportantSpans.length > 0) {
      row.right_unimportant = rightModel.unimportantSpans;
    }
  }

  return row;
}

export function diffText(
  leftContent: string,
  rightContent: string,
  options: TextCompareOptions | ComparisonRules = defaultTextOptions,
  grammar?: Grammar,
  hooks?: ComputeHooks
): CompareResult {
  const rules: ComparisonRules = isComparisonRules(options)
    ? options
    : fromTextOptions(options);
  const diffOpts = resolveDiffOptionsFromHooks(hooks);
  hooks?.checkCancelled?.();
  hooks?.onProgress?.(0, 100, "normalizing");

  const leftStream = extractComparisonStream(leftContent, rules, grammar, 4, {
    checkCancelled: hooks?.checkCancelled,
    onProgress: hooks?.onProgress
      ? (done, total) => hooks.onProgress!(Math.floor((done / Math.max(1, total)) * 20), 100, "normalizing")
      : undefined,
  });
  const rightStream = extractComparisonStream(rightContent, rules, grammar, 4, {
    checkCancelled: hooks?.checkCancelled,
    onProgress: hooks?.onProgress
      ? (done, total) => hooks.onProgress!(20 + Math.floor((done / Math.max(1, total)) * 20), 100, "normalizing")
      : undefined,
  });

  const leftAll = leftStream.rawLines;
  const rightAll = rightStream.rawLines;
  const leftModels = leftStream.models;
  const rightModels = rightStream.models;
  const attachTokens = Boolean(grammar && grammar.id !== "none");
  const lKeep = leftStream.keepIndices;
  const rKeep = rightStream.keepIndices;
  const leftCmp = leftStream.keys;
  const rightCmp = rightStream.keys;
  const rawKeptLeft = lKeep.length === leftAll.length ? leftAll : lKeep.map((i) => leftAll[i]);
  const rawKeptRight = rKeep.length === rightAll.length ? rightAll : rKeep.map((i) => rightAll[i]);

  const mappedAlignments = mapAlignmentsToStream(
    diffOpts.alignments,
    leftAll.length,
    rightAll.length,
    lKeep,
    rKeep
  );

  hooks?.checkCancelled?.();
  hooks?.onProgress?.(40, 100, "diffing");
  const { ops, meta } = runDiff(
    leftCmp,
    rightCmp,
    { ...diffOpts, alignments: mappedAlignments },
    {
      checkCancelled: hooks?.checkCancelled,
      rawA: rawKeptLeft,
      rawB: rawKeptRight,
    }
  );
  hooks?.checkCancelled?.();

  const lines: DiffLine[] = [];
  const stats = {
    equal_lines: 0,
    inserted_lines: 0,
    deleted_lines: 0,
    modified_lines: 0,
    total_left: leftAll.length,
    total_right: rightAll.length,
  };
  let unimportantLines = 0;

  let li = 0;
  let ri = 0;

  const pushDiffRow = (row: DiffLine) => {
    if (row.unimportant) unimportantLines++;
    lines.push(row);
  };

  const flushGaps = (lTarget: number, rTarget: number) => {
    while (li < lTarget && ri < rTarget) {
      lines.push(
        buildRow(li + 1, ri + 1, leftAll[li], rightAll[ri], "equal", [], undefined, leftModels[li], rightModels[ri], attachTokens)
      );
      stats.equal_lines++;
      li++;
      ri++;
    }
    while (li < lTarget) {
      lines.push(
        buildRow(li + 1, null, leftAll[li], null, "equal", [], undefined, leftModels[li], undefined, attachTokens)
      );
      stats.equal_lines++;
      li++;
    }
    while (ri < rTarget) {
      lines.push(
        buildRow(null, ri + 1, null, rightAll[ri], "equal", [], undefined, undefined, rightModels[ri], attachTokens)
      );
      stats.equal_lines++;
      ri++;
    }
  };

  const totalOps = Math.max(1, ops.length);
  for (let opIdx = 0; opIdx < ops.length; opIdx++) {
    if (hooks && (opIdx & BUILD_CHECK_MASK) === 0) {
      hooks.checkCancelled?.();
      hooks.onProgress?.(60 + Math.floor((opIdx / totalOps) * 40), 100, "building");
    }
    const op = ops[opIdx];
    flushGaps(
      op.leftStart < lKeep.length ? lKeep[op.leftStart] : leftAll.length,
      op.rightStart < rKeep.length ? rKeep[op.rightStart] : rightAll.length
    );

    if (op.type === "equal") {
      for (let k = op.leftStart; k < op.leftEnd; k++) {
        if (hooks && ((k - op.leftStart) & BUILD_CHECK_MASK) === 0) hooks.checkCancelled?.();
        const lo = lKeep[k];
        const ro = rKeep[k - op.leftStart + op.rightStart];
        lines.push(
          buildRow(lo + 1, ro + 1, leftAll[lo], rightAll[ro], "equal", [], op, leftModels[lo], rightModels[ro], attachTokens)
        );
        stats.equal_lines++;
      }
      if (op.leftEnd > op.leftStart) li = lKeep[op.leftEnd - 1] + 1;
      if (op.rightEnd > op.rightStart) ri = rKeep[op.rightEnd - 1] + 1;
    } else if (op.type === "delete") {
      for (let k = op.leftStart; k < op.leftEnd; k++) {
        if (hooks && ((k - op.leftStart) & BUILD_CHECK_MASK) === 0) hooks.checkCancelled?.();
        const lo = lKeep[k];
        pushDiffRow(
          buildRow(lo + 1, null, leftAll[lo], null, "deleted", [], op, leftModels[lo], undefined, attachTokens)
        );
        stats.deleted_lines++;
      }
      if (op.leftEnd > op.leftStart) li = lKeep[op.leftEnd - 1] + 1;
    } else if (op.type === "insert") {
      for (let k = op.rightStart; k < op.rightEnd; k++) {
        if (hooks && ((k - op.rightStart) & BUILD_CHECK_MASK) === 0) hooks.checkCancelled?.();
        const ro = rKeep[k];
        pushDiffRow(
          buildRow(null, ro + 1, null, rightAll[ro], "inserted", [], op, undefined, rightModels[ro], attachTokens)
        );
        stats.inserted_lines++;
      }
      if (op.rightEnd > op.rightStart) ri = rKeep[op.rightEnd - 1] + 1;
    } else {
      // `replace`: emit unpaired lines as deleted/inserted and paired lines as modified in order.
      const pairs = op.pairs ?? [];
      let lCur = op.leftStart;
      let rCur = op.rightStart;
      for (let pIdx = 0; pIdx < pairs.length; pIdx++) {
        if (hooks && (pIdx & 255) === 0) hooks.checkCancelled?.();
        const pair = pairs[pIdx];
        for (let k = lCur; k < pair.left; k++) {
          const lo = lKeep[k];
          pushDiffRow(
            buildRow(lo + 1, null, leftAll[lo], null, "deleted", [], op, leftModels[lo], undefined, attachTokens)
          );
          stats.deleted_lines++;
        }
        for (let k = rCur; k < pair.right; k++) {
          const ro = rKeep[k];
          pushDiffRow(
            buildRow(null, ro + 1, null, rightAll[ro], "inserted", [], op, undefined, rightModels[ro], attachTokens)
          );
          stats.inserted_lines++;
        }
        const lo = lKeep[pair.left];
        const ro = rKeep[pair.right];
        const lt = leftAll[lo];
        const rt = rightAll[ro];
        if (op.manual && leftCmp[pair.left] === rightCmp[pair.right]) {
          lines.push(
            buildRow(lo + 1, ro + 1, lt, rt, "equal", [], op, leftModels[lo], rightModels[ro], attachTokens)
          );
          stats.equal_lines++;
        } else {
          pushDiffRow(
            buildRow(
              lo + 1,
              ro + 1,
              lt,
              rt,
              "modified",
              computeWordInlineDiff(lt, rt, rules.inlineDiffMaxChars, diffOpts.wordSegmenter).segments,
              op,
              leftModels[lo],
              rightModels[ro],
              attachTokens
            )
          );
          stats.modified_lines++;
        }
        lCur = pair.left + 1;
        rCur = pair.right + 1;
      }
      for (let k = lCur; k < op.leftEnd; k++) {
        if (hooks && ((k - lCur) & BUILD_CHECK_MASK) === 0) hooks.checkCancelled?.();
        const lo = lKeep[k];
        pushDiffRow(
          buildRow(lo + 1, null, leftAll[lo], null, "deleted", [], op, leftModels[lo], undefined, attachTokens)
        );
        stats.deleted_lines++;
      }
      for (let k = rCur; k < op.rightEnd; k++) {
        if (hooks && ((k - rCur) & BUILD_CHECK_MASK) === 0) hooks.checkCancelled?.();
        const ro = rKeep[k];
        pushDiffRow(
          buildRow(null, ro + 1, null, rightAll[ro], "inserted", [], op, undefined, rightModels[ro], attachTokens)
        );
        stats.inserted_lines++;
      }
      if (op.leftEnd > op.leftStart) li = lKeep[op.leftEnd - 1] + 1;
      if (op.rightEnd > op.rightStart) ri = rKeep[op.rightEnd - 1] + 1;
    }
  }

  flushGaps(leftAll.length, rightAll.length);
  hooks?.onProgress?.(100, 100, "done");

  const finalStats = unimportantLines > 0 ? { ...stats, unimportant_lines: unimportantLines } : stats;
  return meta.degraded
    ? { lines, stats: finalStats, degraded: true, meta }
    : { lines, stats: finalStats, meta };
}

/**
 * Cooperative async variant of `diffText` for worker and inline jobs.
 * Yields to the event loop every ~8 ms during large passes so incoming
 * cancellation messages are handled promptly while keeping small diffs fast.
 * Produces output identical to `diffText` (excluding per-run wall-clock `meta.elapsedMs`).
 */
export async function diffTextAsync(
  leftContent: string,
  rightContent: string,
  options: TextCompareOptions | ComparisonRules = defaultTextOptions,
  grammar?: Grammar,
  hooks?: ComputeHooks
): Promise<CompareResult> {
  const rules: ComparisonRules = isComparisonRules(options)
    ? options
    : fromTextOptions(options);
  const diffOpts = resolveDiffOptionsFromHooks(hooks);
  let lastYield = Date.now();
  const maybeYield = async () => {
    hooks?.checkCancelled?.();
    const now = Date.now();
    if (now - lastYield >= YIELD_INTERVAL_MS) {
      await yieldTick();
      lastYield = Date.now();
      hooks?.checkCancelled?.();
    }
  };

  hooks?.checkCancelled?.();
  hooks?.onProgress?.(0, 100, "normalizing");

  const leftStream = extractComparisonStream(leftContent, rules, grammar, 4, {
    checkCancelled: hooks?.checkCancelled,
    onProgress: hooks?.onProgress
      ? (done, total) => hooks.onProgress!(Math.floor((done / Math.max(1, total)) * 20), 100, "normalizing")
      : undefined,
  });
  await maybeYield();

  const rightStream = extractComparisonStream(rightContent, rules, grammar, 4, {
    checkCancelled: hooks?.checkCancelled,
    onProgress: hooks?.onProgress
      ? (done, total) => hooks.onProgress!(20 + Math.floor((done / Math.max(1, total)) * 20), 100, "normalizing")
      : undefined,
  });
  await maybeYield();

  const leftAll = leftStream.rawLines;
  const rightAll = rightStream.rawLines;
  const leftModels = leftStream.models;
  const rightModels = rightStream.models;
  const attachTokens = Boolean(grammar && grammar.id !== "none");
  const lKeep = leftStream.keepIndices;
  const rKeep = rightStream.keepIndices;
  const leftCmp = leftStream.keys;
  const rightCmp = rightStream.keys;
  const rawKeptLeft = lKeep.length === leftAll.length ? leftAll : lKeep.map((i) => leftAll[i]);
  const rawKeptRight = rKeep.length === rightAll.length ? rightAll : rKeep.map((i) => rightAll[i]);

  const mappedAlignments = mapAlignmentsToStream(
    diffOpts.alignments,
    leftAll.length,
    rightAll.length,
    lKeep,
    rKeep
  );

  hooks?.onProgress?.(40, 100, "diffing");
  const { ops, meta } = runDiff(
    leftCmp,
    rightCmp,
    { ...diffOpts, alignments: mappedAlignments },
    {
      checkCancelled: hooks?.checkCancelled,
      rawA: rawKeptLeft,
      rawB: rawKeptRight,
    }
  );
  await maybeYield();

  const lines: DiffLine[] = [];
  const stats = {
    equal_lines: 0,
    inserted_lines: 0,
    deleted_lines: 0,
    modified_lines: 0,
    total_left: leftAll.length,
    total_right: rightAll.length,
  };
  let unimportantLines = 0;

  let li = 0;
  let ri = 0;

  const pushDiffRow = (row: DiffLine) => {
    if (row.unimportant) unimportantLines++;
    lines.push(row);
  };

  const flushGaps = (lTarget: number, rTarget: number) => {
    while (li < lTarget && ri < rTarget) {
      lines.push(
        buildRow(li + 1, ri + 1, leftAll[li], rightAll[ri], "equal", [], undefined, leftModels[li], rightModels[ri], attachTokens)
      );
      stats.equal_lines++;
      li++;
      ri++;
    }
    while (li < lTarget) {
      lines.push(
        buildRow(li + 1, null, leftAll[li], null, "equal", [], undefined, leftModels[li], undefined, attachTokens)
      );
      stats.equal_lines++;
      li++;
    }
    while (ri < rTarget) {
      lines.push(
        buildRow(null, ri + 1, null, rightAll[ri], "equal", [], undefined, undefined, rightModels[ri], attachTokens)
      );
      stats.equal_lines++;
      ri++;
    }
  };

  const totalOps = Math.max(1, ops.length);
  for (let opIdx = 0; opIdx < ops.length; opIdx++) {
    if ((opIdx & BUILD_CHECK_MASK) === 0) {
      await maybeYield();
      hooks?.onProgress?.(60 + Math.floor((opIdx / totalOps) * 40), 100, "building");
    }
    const op = ops[opIdx];
    flushGaps(
      op.leftStart < lKeep.length ? lKeep[op.leftStart] : leftAll.length,
      op.rightStart < rKeep.length ? rKeep[op.rightStart] : rightAll.length
    );

    if (op.type === "equal") {
      for (let k = op.leftStart; k < op.leftEnd; k++) {
        if (((k - op.leftStart) & 4095) === 0) await maybeYield();
        const lo = lKeep[k];
        const ro = rKeep[k - op.leftStart + op.rightStart];
        lines.push(
          buildRow(lo + 1, ro + 1, leftAll[lo], rightAll[ro], "equal", [], op, leftModels[lo], rightModels[ro], attachTokens)
        );
        stats.equal_lines++;
      }
      if (op.leftEnd > op.leftStart) li = lKeep[op.leftEnd - 1] + 1;
      if (op.rightEnd > op.rightStart) ri = rKeep[op.rightEnd - 1] + 1;
    } else if (op.type === "delete") {
      for (let k = op.leftStart; k < op.leftEnd; k++) {
        if (((k - op.leftStart) & 4095) === 0) await maybeYield();
        const lo = lKeep[k];
        pushDiffRow(
          buildRow(lo + 1, null, leftAll[lo], null, "deleted", [], op, leftModels[lo], undefined, attachTokens)
        );
        stats.deleted_lines++;
      }
      if (op.leftEnd > op.leftStart) li = lKeep[op.leftEnd - 1] + 1;
    } else if (op.type === "insert") {
      for (let k = op.rightStart; k < op.rightEnd; k++) {
        if (((k - op.rightStart) & 4095) === 0) await maybeYield();
        const ro = rKeep[k];
        pushDiffRow(
          buildRow(null, ro + 1, null, rightAll[ro], "inserted", [], op, undefined, rightModels[ro], attachTokens)
        );
        stats.inserted_lines++;
      }
      if (op.rightEnd > op.rightStart) ri = rKeep[op.rightEnd - 1] + 1;
    } else {
      const pairs = op.pairs ?? [];
      let lCur = op.leftStart;
      let rCur = op.rightStart;
      for (let pIdx = 0; pIdx < pairs.length; pIdx++) {
        if ((pIdx & 127) === 0) await maybeYield();
        const pair = pairs[pIdx];
        for (let k = lCur; k < pair.left; k++) {
          const lo = lKeep[k];
          pushDiffRow(
            buildRow(lo + 1, null, leftAll[lo], null, "deleted", [], op, leftModels[lo], undefined, attachTokens)
          );
          stats.deleted_lines++;
        }
        for (let k = rCur; k < pair.right; k++) {
          const ro = rKeep[k];
          pushDiffRow(
            buildRow(null, ro + 1, null, rightAll[ro], "inserted", [], op, undefined, rightModels[ro], attachTokens)
          );
          stats.inserted_lines++;
        }
        const lo = lKeep[pair.left];
        const ro = rKeep[pair.right];
        const lt = leftAll[lo];
        const rt = rightAll[ro];
        if (op.manual && leftCmp[pair.left] === rightCmp[pair.right]) {
          lines.push(
            buildRow(lo + 1, ro + 1, lt, rt, "equal", [], op, leftModels[lo], rightModels[ro], attachTokens)
          );
          stats.equal_lines++;
        } else {
          pushDiffRow(
            buildRow(
              lo + 1,
              ro + 1,
              lt,
              rt,
              "modified",
              computeWordInlineDiff(lt, rt, rules.inlineDiffMaxChars, diffOpts.wordSegmenter).segments,
              op,
              leftModels[lo],
              rightModels[ro],
              attachTokens
            )
          );
          stats.modified_lines++;
        }
        lCur = pair.left + 1;
        rCur = pair.right + 1;
      }
      for (let k = lCur; k < op.leftEnd; k++) {
        if (((k - lCur) & 4095) === 0) await maybeYield();
        const lo = lKeep[k];
        pushDiffRow(
          buildRow(lo + 1, null, leftAll[lo], null, "deleted", [], op, leftModels[lo], undefined, attachTokens)
        );
        stats.deleted_lines++;
      }
      for (let k = rCur; k < op.rightEnd; k++) {
        if (((k - rCur) & 4095) === 0) await maybeYield();
        const ro = rKeep[k];
        pushDiffRow(
          buildRow(null, ro + 1, null, rightAll[ro], "inserted", [], op, undefined, rightModels[ro], attachTokens)
        );
        stats.inserted_lines++;
      }
      if (op.leftEnd > op.leftStart) li = lKeep[op.leftEnd - 1] + 1;
      if (op.rightEnd > op.rightStart) ri = rKeep[op.rightEnd - 1] + 1;
    }
  }

  flushGaps(leftAll.length, rightAll.length);
  hooks?.onProgress?.(100, 100, "done");

  const finalStats = unimportantLines > 0 ? { ...stats, unimportant_lines: unimportantLines } : stats;
  return meta.degraded
    ? { lines, stats: finalStats, degraded: true, meta }
    : { lines, stats: finalStats, meta };
}
