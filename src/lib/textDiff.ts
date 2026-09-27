import { diffArrays, diffWordsWithSpace, type ArrayChange } from "diff";
import type { CompareResult, DiffLine, InlineDiff, TextCompareOptions } from "@/types";

/**
 * Wall-clock budget for one line-level diff. Myers is O(N·D): two large,
 * mostly-different files can otherwise freeze the UI thread for minutes.
 */
const DIFF_TIMEOUT_MS = 3000;
/** Lines longer than this (minified bundles, data blobs) skip word-level highlighting. */
const MAX_INLINE_DIFF_CHARS = 10_000;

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

/**
 * `diffArrays` with a time budget. When the budget runs out, degrade to a
 * coarse but still-correct diff: shared prefix and suffix stay equal and
 * everything between them is one removed + one added block.
 */
export function diffLineArrays(a: string[], b: string[]): ArrayChange<string>[] {
  return diffArrays(a, b, { timeout: DIFF_TIMEOUT_MS }) ?? coarseLineDiff(a, b);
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

function normalize(line: string, opts: TextCompareOptions): string {
  let s = line;
  if (opts.ignore_whitespace) s = s.replace(/\s+/g, " ").trim();
  if (opts.ignore_case) s = s.toLowerCase();
  return s;
}

function isBlank(line: string): boolean {
  return line.trim() === "";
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
  right: string
): { segments: InlineDiff[]; changed: boolean } {
  if (left === right) return { segments: [], changed: false };
  const parts =
    left.length + right.length <= MAX_INLINE_DIFF_CHARS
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

export function diffText(
  leftContent: string,
  rightContent: string,
  options: TextCompareOptions = defaultTextOptions
): CompareResult {
  const leftAll = toLines(leftContent);
  const rightAll = toLines(rightContent);
  const ignoreBlanks = options.ignore_blank_lines;

  const lKeep: number[] = [];
  const rKeep: number[] = [];
  for (let i = 0; i < leftAll.length; i++) if (!ignoreBlanks || !isBlank(leftAll[i])) lKeep.push(i);
  for (let j = 0; j < rightAll.length; j++) if (!ignoreBlanks || !isBlank(rightAll[j])) rKeep.push(j);

  const leftCmp = lKeep.map((i) => normalize(leftAll[i], options));
  const rightCmp = rKeep.map((j) => normalize(rightAll[j], options));

  const ops: Op[] = [];
  let lPos = 0;
  let rPos = 0;
  for (const part of diffLineArrays(leftCmp, rightCmp)) {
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
    if (!ignoreBlanks) return;
    while (li < lTarget && ri < rTarget && isBlank(leftAll[li]) && isBlank(rightAll[ri])) {
      pushRow(li + 1, ri + 1, leftAll[li], rightAll[ri], "equal");
      stats.equal_lines++;
      li++;
      ri++;
    }
    while (li < lTarget && isBlank(leftAll[li])) {
      pushRow(li + 1, null, leftAll[li], null, "equal");
      stats.equal_lines++;
      li++;
    }
    while (ri < rTarget && isBlank(rightAll[ri])) {
      pushRow(null, ri + 1, null, rightAll[ri], "equal");
      stats.equal_lines++;
      ri++;
    }
  };

  for (const op of ops) {
    flushGaps(
      op.lStart < lKeep.length ? lKeep[op.lStart] : leftAll.length,
      op.rStart < rKeep.length ? rKeep[op.rStart] : rightAll.length
    );

    if (op.type === "equal") {
      for (let k = op.lStart; k < op.lEnd; k++) {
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
        const lo = lKeep[op.lStart + k];
        const ro = rKeep[op.rStart + k];
        const lt = leftAll[lo];
        const rt = rightAll[ro];
        pushRow(lo + 1, ro + 1, lt, rt, "modified", computeInlineDiff(lt, rt).segments);
        stats.modified_lines++;
      }
      for (let k = pairs; k < cl; k++) {
        const lo = lKeep[op.lStart + k];
        pushRow(lo + 1, null, leftAll[lo], null, "deleted");
        stats.deleted_lines++;
      }
      for (let k = pairs; k < cr; k++) {
        const ro = rKeep[op.rStart + k];
        pushRow(null, ro + 1, null, rightAll[ro], "inserted");
        stats.inserted_lines++;
      }
      if (cl > 0) li = lKeep[op.lEnd - 1] + 1;
      if (cr > 0) ri = rKeep[op.rEnd - 1] + 1;
    }
  }

  flushGaps(leftAll.length, rightAll.length);

  return { lines, stats };
}
