import type { MergeResult, MergeSegment, MergeChangeType } from "@/types";
import { diffLineArraysWithMeta, toLines, type ComputeHooks } from "./textDiff";

interface Hunk {
  bs: number;
  be: number;
  ss: number;
  se: number;
}

function sideHunks(
  base: string[],
  other: string[],
  timeoutMs?: number
): { hunks: Hunk[]; degraded: boolean } {
  const { changes, degraded } = diffLineArraysWithMeta(base, other, timeoutMs);
  const hunks: Hunk[] = [];
  let bp = 0;
  let sp = 0;
  for (const part of changes) {
    const n = part.value.length;
    if (part.added || part.removed) {
      const prev = hunks[hunks.length - 1];
      if (prev && prev.be === bp && prev.se === sp) {
        if (part.added) {
          prev.se = sp + n;
        } else {
          prev.be = bp + n;
        }
      } else if (part.added) {
        hunks.push({ bs: bp, be: bp, ss: sp, se: sp + n });
      } else {
        hunks.push({ bs: bp, be: bp + n, ss: sp, se: sp });
      }
    }
    if (part.added) sp += n;
    else if (part.removed) bp += n;
    else {
      bp += n;
      sp += n;
    }
  }
  return { hunks, degraded };
}

function intersects(
  aBs: number,
  aBe: number,
  bBs: number,
  bBe: number
): boolean {
  if (Math.max(aBs, bBs) < Math.min(aBe, bBe)) return true;
  if (aBs === bBs && (aBe === aBs || bBe === bBs)) return true;
  return false;
}

function linesEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface Region {
  bs: number;
  be: number;
  lHunks: Hunk[];
  rHunks: Hunk[];
}

function assembleMerge(
  baseContent: string,
  leftContent: string,
  rightContent: string,
  base: string[],
  left: string[],
  right: string[],
  lh: Hunk[],
  rh: Hunk[],
  degraded: boolean,
  hooks?: ComputeHooks
): MergeResult {
  const tagged: { h: Hunk; side: "l" | "r" }[] = [
    ...lh.map((h) => ({ h, side: "l" as const })),
    ...rh.map((h) => ({ h, side: "r" as const })),
  ].sort((a, b) => a.h.bs - b.h.bs);

  const regions: Region[] = [];
  for (const { h, side } of tagged) {
    const last = regions[regions.length - 1];
    if (last && intersects(h.bs, h.be, last.bs, last.be)) {
      last.be = Math.max(last.be, h.be);
      if (side === "l") last.lHunks.push(h);
      else last.rHunks.push(h);
    } else {
      regions.push({
        bs: h.bs,
        be: h.be,
        lHunks: side === "l" ? [h] : [],
        rHunks: side === "r" ? [h] : [],
      });
    }
  }

  const segments: MergeSegment[] = [];
  let basePos = 0;
  let deltaL = 0;
  let deltaR = 0;

  const emitStable = (end: number) => {
    if (end > basePos) {
      segments.push({
        change_type: "stable",
        base_start: basePos,
        base_end: end,
        left_start: basePos + deltaL,
        left_end: end + deltaL,
        right_start: basePos + deltaR,
        right_end: end + deltaR,
        base_lines: base.slice(basePos, end),
        left_lines: left.slice(basePos + deltaL, end + deltaL),
        right_lines: right.slice(basePos + deltaR, end + deltaR),
        resolved: true,
        output: base.slice(basePos, end),
      });
    }
  };

  for (let idx = 0; idx < regions.length; idx++) {
    if (hooks && (idx & 1023) === 0) hooks.checkCancelled?.();
    const region = regions[idx];
    emitStable(region.bs);
    basePos = region.bs;

    const baseSpan = region.be - region.bs;

    const memberBaseL = region.lHunks.reduce((s, h) => s + (h.be - h.bs), 0);
    const memberOutL = region.lHunks.reduce((s, h) => s + (h.se - h.ss), 0);
    const memberBaseR = region.rHunks.reduce((s, h) => s + (h.be - h.bs), 0);
    const memberOutR = region.rHunks.reduce((s, h) => s + (h.se - h.ss), 0);

    const leftStart = region.bs + deltaL;
    const leftEnd = leftStart + baseSpan - memberBaseL + memberOutL;
    const rightStart = region.bs + deltaR;
    const rightEnd = rightStart + baseSpan - memberBaseR + memberOutR;

    const leftSeg = left.slice(leftStart, leftEnd);
    const rightSeg = right.slice(rightStart, rightEnd);
    const baseSeg = base.slice(region.bs, region.be);

    let changeType: MergeChangeType;
    let resolved = true;
    let output: string[];

    const lChanged = region.lHunks.length > 0;
    const rChanged = region.rHunks.length > 0;

    if (!rChanged) {
      changeType = "left_changed";
      output = leftSeg;
    } else if (!lChanged) {
      changeType = "right_changed";
      output = rightSeg;
    } else if (linesEqual(leftSeg, rightSeg)) {
      changeType = "both_same";
      output = leftSeg;
    } else {
      changeType = "conflict";
      resolved = false;
      output = [];
    }

    segments.push({
      change_type: changeType,
      base_start: region.bs,
      base_end: region.be,
      left_start: leftStart,
      left_end: leftEnd,
      right_start: rightStart,
      right_end: rightEnd,
      base_lines: baseSeg,
      left_lines: leftSeg,
      right_lines: rightSeg,
      resolved,
      output,
    });

    deltaL = leftEnd - region.be;
    deltaR = rightEnd - region.be;
    basePos = region.be;
  }

  emitStable(base.length);

  const conflict_count = segments.filter((s) => !s.resolved).length;
  const total_output_lines = segments.reduce((s, seg) => s + seg.output.length, 0);

  // The final newline is merged like any other change: keep the base's
  // unless a side changed it (left wins if both changed it differently).
  const tb = baseContent.endsWith("\n");
  const tl = leftContent.endsWith("\n");
  const tr = rightContent.endsWith("\n");
  const trailing_newline = tl === tb ? tr : tl;

  return degraded
    ? { segments, conflict_count, total_output_lines, trailing_newline, degraded: true }
    : { segments, conflict_count, total_output_lines, trailing_newline };
}

export function mergeThreeWay(
  baseContent: string,
  leftContent: string,
  rightContent: string,
  hooks?: ComputeHooks
): MergeResult {
  hooks?.checkCancelled?.();
  hooks?.onProgress?.(0, 100, "preparing");
  const base = toLines(baseContent);
  const left = toLines(leftContent);
  const right = toLines(rightContent);

  hooks?.checkCancelled?.();
  hooks?.onProgress?.(20, 100, "diffing-left");
  const lRes = sideHunks(base, left, hooks?.timeoutMs);

  hooks?.checkCancelled?.();
  hooks?.onProgress?.(55, 100, "diffing-right");
  const rRes = sideHunks(base, right, hooks?.timeoutMs);

  hooks?.checkCancelled?.();
  hooks?.onProgress?.(85, 100, "merging");
  const result = assembleMerge(
    baseContent,
    leftContent,
    rightContent,
    base,
    left,
    right,
    lRes.hunks,
    rRes.hunks,
    lRes.degraded || rRes.degraded,
    hooks
  );
  hooks?.onProgress?.(100, 100, "done");
  return result;
}

/**
 * Cooperative async variant of `mergeThreeWay` that yields between major
 * diff phases so cancellation messages can interrupt long merges promptly.
 */
export async function mergeThreeWayAsync(
  baseContent: string,
  leftContent: string,
  rightContent: string,
  hooks?: ComputeHooks
): Promise<MergeResult> {
  const yieldTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  hooks?.checkCancelled?.();
  hooks?.onProgress?.(0, 100, "preparing");
  const base = toLines(baseContent);
  const left = toLines(leftContent);
  const right = toLines(rightContent);

  await yieldTick();
  hooks?.checkCancelled?.();
  hooks?.onProgress?.(20, 100, "diffing-left");
  const lRes = sideHunks(base, left, hooks?.timeoutMs);

  await yieldTick();
  hooks?.checkCancelled?.();
  hooks?.onProgress?.(55, 100, "diffing-right");
  const rRes = sideHunks(base, right, hooks?.timeoutMs);

  await yieldTick();
  hooks?.checkCancelled?.();
  hooks?.onProgress?.(85, 100, "merging");
  const result = assembleMerge(
    baseContent,
    leftContent,
    rightContent,
    base,
    left,
    right,
    lRes.hunks,
    rRes.hunks,
    lRes.degraded || rRes.degraded,
    hooks
  );
  hooks?.onProgress?.(100, 100, "done");
  return result;
}

/** Serialize merge output. Unresolved conflicts contribute no lines, so callers must check `conflict_count` first. */
export function mergedText(result: MergeResult): string {
  const lines = result.segments.flatMap((s) => s.output);
  return lines.join("\n") + (result.trailing_newline && lines.length > 0 ? "\n" : "");
}

export function resolveSegment(
  segment: MergeSegment,
  choice: "left" | "right" | "base" | "both"
): string[] {
  switch (choice) {
    case "left":
      return segment.left_lines;
    case "right":
      return segment.right_lines;
    case "base":
      return segment.base_lines;
    case "both":
      return [...segment.left_lines, ...segment.right_lines];
  }
}
