/**
 * Side-by-side hunk layout and unified diff preview helpers (issue #14).
 * Pure TypeScript: reuses `computeWordInlineDiff` from `@/lib/diff` and
 * `createTwoFilesPatch` from `diff`.
 */
import { createTwoFilesPatch } from "diff";
import { computeWordInlineDiff } from "@/lib/diff";
import type { InlineDiff } from "@/types";
import type { PatchHunk } from "./parse";

export interface SideBySidePatchLineRow {
  kind: "line";
  oldLine: number | null;
  newLine: number | null;
  oldText: string | null;
  newText: string | null;
  change: "context" | "add" | "remove" | "modify";
  inlineDiffs?: InlineDiff[];
}

export interface SideBySideCollapsedRow {
  kind: "collapsed";
  id: string;
  count: number;
  rows: SideBySidePatchLineRow[];
}

export type SideBySidePatchRow = SideBySidePatchLineRow | SideBySideCollapsedRow;

/**
 * Convert a `PatchHunk` into aligned side-by-side rows, pairing adjacent
 * `-` and `+` runs for inline word-diff highlighting, and optionally collapsing
 * long unchanged context spans.
 */
export function buildSideBySideHunkRows(
  hunk: PatchHunk,
  opts?: {
    /** Minimum unchanged context run length before collapsing (default 6; 0 disables collapsing). */
    collapseThreshold?: number;
    /** Context lines to keep visible on each edge of a collapsed run (default 2). */
    keepContext?: number;
    /** Set of collapsed block IDs that the user has expanded. */
    expandedIds?: ReadonlySet<string>;
    /** Prefix for collapsed block IDs (e.g. hunk index). */
    idPrefix?: string;
  }
): SideBySidePatchRow[] {
  const raw: SideBySidePatchLineRow[] = [];
  let oldNum = hunk.oldStart;
  let newNum = hunk.newStart;
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    if (lines[i].kind === "context") {
      raw.push({
        kind: "line",
        oldLine: oldNum++,
        newLine: newNum++,
        oldText: lines[i].text,
        newText: lines[i].text,
        change: "context",
      });
      i++;
      continue;
    }

    const removes: string[] = [];
    const adds: string[] = [];
    while (i < lines.length && lines[i].kind !== "context") {
      if (lines[i].kind === "remove") removes.push(lines[i].text);
      else adds.push(lines[i].text);
      i++;
    }

    const paired = Math.min(removes.length, adds.length);
    for (let k = 0; k < paired; k++) {
      const { segments } = computeWordInlineDiff(removes[k], adds[k]);
      raw.push({
        kind: "line",
        oldLine: oldNum++,
        newLine: newNum++,
        oldText: removes[k],
        newText: adds[k],
        change: "modify",
        inlineDiffs: segments,
      });
    }
    for (let k = paired; k < removes.length; k++) {
      raw.push({
        kind: "line",
        oldLine: oldNum++,
        newLine: null,
        oldText: removes[k],
        newText: null,
        change: "remove",
      });
    }
    for (let k = paired; k < adds.length; k++) {
      raw.push({
        kind: "line",
        oldLine: null,
        newLine: newNum++,
        oldText: null,
        newText: adds[k],
        change: "add",
      });
    }
  }

  const threshold = opts?.collapseThreshold ?? 6;
  const keep = opts?.keepContext ?? 2;
  if (threshold <= 0) return raw;

  const out: SideBySidePatchRow[] = [];
  const prefix = opts?.idPrefix ?? "h";
  let r = 0;
  let blockSeq = 0;

  while (r < raw.length) {
    if (raw[r].change !== "context") {
      out.push(raw[r++]);
      continue;
    }
    const start = r;
    while (r < raw.length && raw[r].change === "context") r++;
    const runLen = r - start;
    if (runLen < threshold) {
      for (let k = start; k < r; k++) out.push(raw[k]);
      continue;
    }

    const headKeep = start === 0 ? keep : keep;
    const tailKeep = r === raw.length ? keep : keep;
    const hiddenStart = start + headKeep;
    const hiddenEnd = r - tailKeep;
    if (hiddenEnd - hiddenStart < 2) {
      for (let k = start; k < r; k++) out.push(raw[k]);
      continue;
    }

    for (let k = start; k < hiddenStart; k++) out.push(raw[k]);
    const id = `${prefix}-ctx-${blockSeq++}`;
    const hidden = raw.slice(hiddenStart, hiddenEnd);
    if (opts?.expandedIds?.has(id)) {
      for (const row of hidden) out.push(row);
    } else {
      out.push({ kind: "collapsed", id, count: hidden.length, rows: hidden });
    }
    for (let k = hiddenEnd; k < r; k++) out.push(raw[k]);
  }

  return out;
}

/** Generate a standard unified diff string between two file contents (for preview). */
export function buildUnifiedDiffPreview(
  oldLabel: string,
  newLabel: string,
  oldContent: string,
  newContent: string
): string {
  if (oldContent === newContent) return "";
  return createTwoFilesPatch(oldLabel, newLabel, oldContent, newContent, "", "", { context: 3 });
}
