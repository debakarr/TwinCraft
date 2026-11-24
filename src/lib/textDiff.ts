import { diffArrays, diffWordsWithSpace, type ArrayChange } from "diff";
import type { CompareResult, DiffLine, InlineDiff, TextCompareOptions } from "@/types";
import {
  DEFAULT_RULES,
  extractComparisonStream,
  fromTextOptions,
  isComparisonRules,
  type ComparisonRules,
  type Grammar,
} from "@/lib/compare";

/**
 * Wall-clock budget for one line-level diff. Myers is O(N·D): two large,
 * mostly-different files can otherwise freeze the UI thread for minutes.
 */
const DIFF_TIMEOUT_MS = 3000;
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
  /** Optional wall-clock budget override for `diffArrays` (default 3000 ms). */
  timeoutMs?: number;
}

export interface LineDiffResult {
  changes: ArrayChange<string>[];
  degraded: boolean;
}

/**
 * `diffArrays` with a time budget. When the budget runs out, degrade to a
 * coarse but still-correct diff and mark `degraded: true` so the UI can warn
 * the user.
 */
export function diffLineArraysWithMeta(
  a: string[],
  b: string[],
  timeoutMs: number = DIFF_TIMEOUT_MS
): LineDiffResult {
  const exact = diffArrays(a, b, { timeout: timeoutMs });
  if (exact) return { changes: exact, degraded: false };
  return { changes: coarseLineDiff(a, b), degraded: true };
}

/**
 * `diffArrays` with a time budget. When the budget runs out, degrade to a
 * coarse but still-correct diff: shared prefix and suffix stay equal and
 * everything between them is one removed + one added block.
 */
export function diffLineArrays(a: string[], b: string[]): ArrayChange<string>[] {
  return diffLineArraysWithMeta(a, b).changes;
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

interface Op {
  type: "equal" | "left" | "right" | "replace";
  lStart: number;
  lEnd: number;
  rStart: number;
  rEnd: number;
}

export function computeInlineDiff(
  left: string,
  right: string,
  maxChars: number = MAX_INLINE_DIFF_CHARS
): { segments: InlineDiff[]; changed: boolean } {
  if (left === right) return { segments: [], changed: false };
  const parts =
    left.length + right.length <= maxChars
      ? diffWordsWithSpace(left, right, { timeout: 200 })
      : undefined;
  if (!parts) {
    // Too long / too slow for word-level detail: highlight the whole line.
    return {
      segments: [
        { left_start: 0, left_end: left.length, right_start: 0, right_end: right.length, left_text: left, right_text: right },
      ],
      changed: true,
    };
  }
  const segments: InlineDiff[] = [];
  let lp = 0;
  let rp = 0;
  let i = 0;
  while (i < parts.length) {
    if (!parts[i].added && !parts[i].removed) {
      lp += parts[i].value.length;
      rp += parts[i].value.length;
      i++;
      continue;
    }
    const leftStart = lp;
    const rightStart = rp;
    while (i < parts.length && (parts[i].added || parts[i].removed)) {
      if (parts[i].removed) {
        lp += parts[i].value.length;
      } else {
        rp += parts[i].value.length;
      }
      i++;
    }
    segments.push({
      left_start: leftStart,
      left_end: lp,
      right_start: rightStart,
      right_end: rp,
      left_text: left.slice(leftStart, lp),
      right_text: right.slice(rightStart, rp),
    });
  }
  return { segments, changed: segments.length > 0 };
}

const YIELD_INTERVAL_MS = 8;
const BUILD_CHECK_MASK = 1023;

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function opsFromChanges(changes: ArrayChange<string>[]): Op[] {
  const ops: Op[] = [];
  let lPos = 0;
  let rPos = 0;
  for (const part of changes) {
    const n = part.value.length;
    if (part.added) {
      const prev = ops[ops.length - 1];
      if (prev && prev.type === "left") {
        prev.type = "replace";
        prev.rStart = rPos;
        prev.rEnd = rPos + n;
      } else {
        ops.push({ type: "right", lStart: lPos, lEnd: lPos, rStart: rPos, rEnd: rPos + n });
      }
      rPos += n;
    } else if (part.removed) {
      ops.push({ type: "left", lStart: lPos, lEnd: lPos + n, rStart: rPos, rEnd: rPos });
      lPos += n;
    } else {
      ops.push({
        type: "equal",
        lStart: lPos,
        lEnd: lPos + n,
        rStart: rPos,
        rEnd: rPos + n,
      });
      lPos += n;
      rPos += n;
    }
  }
  return ops;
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
  const lKeep = leftStream.keepIndices;
  const rKeep = rightStream.keepIndices;
  const leftCmp = leftStream.keys;
  const rightCmp = rightStream.keys;

  hooks?.checkCancelled?.();
  hooks?.onProgress?.(40, 100, "diffing");
  const { changes, degraded } = diffLineArraysWithMeta(leftCmp, rightCmp, hooks?.timeoutMs);
  hooks?.checkCancelled?.();

  const ops = opsFromChanges(changes);
  const lines: DiffLine[] = [];
  const stats = {
    equal_lines: 0,
    inserted_lines: 0,
    deleted_lines: 0,
    modified_lines: 0,
    total_left: leftAll.length,
    total_right: rightAll.length,
  };

  const pushRow = (
    ln: number | null,
    rn: number | null,
    lc: string | null,
    rc: string | null,
    changeType: DiffLine["change_type"],
    inline: InlineDiff[] = []
  ) => {
    lines.push({
      line_number_left: ln,
      line_number_right: rn,
      left_content: lc,
      right_content: rc,
      content: lc ?? rc ?? "",
      change_type: changeType,
      inline_diffs: inline,
    });
  };

  let li = 0;
  let ri = 0;

  const flushGaps = (lTarget: number, rTarget: number) => {
    while (li < lTarget && ri < rTarget) {
      pushRow(li + 1, ri + 1, leftAll[li], rightAll[ri], "equal");
      stats.equal_lines++;
      li++;
      ri++;
    }
    while (li < lTarget) {
      pushRow(li + 1, null, leftAll[li], null, "equal");
      stats.equal_lines++;
      li++;
    }
    while (ri < rTarget) {
      pushRow(null, ri + 1, null, rightAll[ri], "equal");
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
      op.lStart < lKeep.length ? lKeep[op.lStart] : leftAll.length,
      op.rStart < rKeep.length ? rKeep[op.rStart] : rightAll.length
    );

    if (op.type === "equal") {
      for (let k = op.lStart; k < op.lEnd; k++) {
        if (hooks && ((k - op.lStart) & BUILD_CHECK_MASK) === 0) hooks.checkCancelled?.();
        const lo = lKeep[k];
        const ro = rKeep[k - op.lStart + op.rStart];
        pushRow(lo + 1, ro + 1, leftAll[lo], rightAll[ro], "equal");
        stats.equal_lines++;
      }
      li = lKeep[op.lEnd - 1] + 1;
      ri = rKeep[op.rEnd - 1] + 1;
    } else {
      const cl = op.lEnd - op.lStart;
      const cr = op.rEnd - op.rStart;
      const pairs = Math.min(cl, cr);
      for (let k = 0; k < pairs; k++) {
        if (hooks && (k & 255) === 0) hooks.checkCancelled?.();
        const lo = lKeep[op.lStart + k];
        const ro = rKeep[op.rStart + k];
        const lt = leftAll[lo];
        const rt = rightAll[ro];
        pushRow(
          lo + 1,
          ro + 1,
          lt,
          rt,
          "modified",
          computeInlineDiff(lt, rt, rules.inlineDiffMaxChars).segments
        );
        stats.modified_lines++;
      }
      for (let k = pairs; k < cl; k++) {
        if (hooks && (k & BUILD_CHECK_MASK) === 0) hooks.checkCancelled?.();
        const lo = lKeep[op.lStart + k];
        pushRow(lo + 1, null, leftAll[lo], null, "deleted");
        stats.deleted_lines++;
      }
      for (let k = pairs; k < cr; k++) {
        if (hooks && (k & BUILD_CHECK_MASK) === 0) hooks.checkCancelled?.();
        const ro = rKeep[op.rStart + k];
        pushRow(null, ro + 1, null, rightAll[ro], "inserted");
        stats.inserted_lines++;
      }
      if (cl > 0) li = lKeep[op.lEnd - 1] + 1;
      if (cr > 0) ri = rKeep[op.rEnd - 1] + 1;
    }
  }

  flushGaps(leftAll.length, rightAll.length);
  hooks?.onProgress?.(100, 100, "done");

  return degraded ? { lines, stats, degraded: true } : { lines, stats };
}

/**
 * Cooperative async variant of `diffText` for worker and inline jobs.
 * Yields to the event loop every ~8 ms during large passes so incoming
 * cancellation messages are handled promptly while keeping small diffs fast.
 * Produces output byte-identical to `diffText`.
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
  const lKeep = leftStream.keepIndices;
  const rKeep = rightStream.keepIndices;

  hooks?.onProgress?.(40, 100, "diffing");
  const { changes, degraded } = diffLineArraysWithMeta(
    leftStream.keys,
    rightStream.keys,
    hooks?.timeoutMs
  );
  await maybeYield();

  const ops = opsFromChanges(changes);
  const lines: DiffLine[] = [];
  const stats = {
    equal_lines: 0,
    inserted_lines: 0,
    deleted_lines: 0,
    modified_lines: 0,
    total_left: leftAll.length,
    total_right: rightAll.length,
  };

  const pushRow = (
    ln: number | null,
    rn: number | null,
    lc: string | null,
    rc: string | null,
    changeType: DiffLine["change_type"],
    inline: InlineDiff[] = []
  ) => {
    lines.push({
      line_number_left: ln,
      line_number_right: rn,
      left_content: lc,
      right_content: rc,
      content: lc ?? rc ?? "",
      change_type: changeType,
      inline_diffs: inline,
    });
  };

  let li = 0;
  let ri = 0;

  const flushGaps = (lTarget: number, rTarget: number) => {
    while (li < lTarget && ri < rTarget) {
      pushRow(li + 1, ri + 1, leftAll[li], rightAll[ri], "equal");
      stats.equal_lines++;
      li++;
      ri++;
    }
    while (li < lTarget) {
      pushRow(li + 1, null, leftAll[li], null, "equal");
      stats.equal_lines++;
      li++;
    }
    while (ri < rTarget) {
      pushRow(null, ri + 1, null, rightAll[ri], "equal");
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
      op.lStart < lKeep.length ? lKeep[op.lStart] : leftAll.length,
      op.rStart < rKeep.length ? rKeep[op.rStart] : rightAll.length
    );

    if (op.type === "equal") {
      for (let k = op.lStart; k < op.lEnd; k++) {
        if (((k - op.lStart) & 4095) === 0) await maybeYield();
        const lo = lKeep[k];
        const ro = rKeep[k - op.lStart + op.rStart];
        pushRow(lo + 1, ro + 1, leftAll[lo], rightAll[ro], "equal");
        stats.equal_lines++;
      }
      li = lKeep[op.lEnd - 1] + 1;
      ri = rKeep[op.rEnd - 1] + 1;
    } else {
      const cl = op.lEnd - op.lStart;
      const cr = op.rEnd - op.rStart;
      const pairs = Math.min(cl, cr);
      for (let k = 0; k < pairs; k++) {
        if ((k & 127) === 0) await maybeYield();
        const lo = lKeep[op.lStart + k];
        const ro = rKeep[op.rStart + k];
        const lt = leftAll[lo];
        const rt = rightAll[ro];
        pushRow(
          lo + 1,
          ro + 1,
          lt,
          rt,
          "modified",
          computeInlineDiff(lt, rt, rules.inlineDiffMaxChars).segments
        );
        stats.modified_lines++;
      }
      for (let k = pairs; k < cl; k++) {
        if ((k & 4095) === 0) await maybeYield();
        const lo = lKeep[op.lStart + k];
        pushRow(lo + 1, null, leftAll[lo], null, "deleted");
        stats.deleted_lines++;
      }
      for (let k = pairs; k < cr; k++) {
        if ((k & 4095) === 0) await maybeYield();
        const ro = rKeep[op.rStart + k];
        pushRow(null, ro + 1, null, rightAll[ro], "inserted");
        stats.inserted_lines++;
      }
      if (cl > 0) li = lKeep[op.lEnd - 1] + 1;
      if (cr > 0) ri = rKeep[op.rEnd - 1] + 1;
    }
  }

  flushGaps(leftAll.length, rightAll.length);
  hooks?.onProgress?.(100, 100, "done");

  return degraded ? { lines, stats, degraded: true } : { lines, stats };
}
