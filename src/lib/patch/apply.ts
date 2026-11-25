/**
 * Hunk apply engine (issue #14): offset search, whitespace fuzz, already-applied
 * detection, reverse apply and `.rej` generation. Pure TypeScript on strings.
 *
 * Fuzz only affects *matching*: context lines in the output always come from the
 * target, and added lines are never altered.
 */
import { formatHunk, reversePatchHunk, type PatchFile, type PatchHunk } from "./parse";

export interface ApplyOptions {
  /** How far to search from the expected line before failing. */
  offset: number;
  /** Ignore whitespace differences when matching context. */
  fuzzWhitespace: boolean;
  /** Ignore line endings. */
  ignoreLineEndings: boolean;
  /** Apply in reverse (new -> old). */
  reverse: boolean;
  /** Continue after a failed hunk and collect rejects. */
  keepGoing: boolean;
}

export const DEFAULT_APPLY_OPTIONS: ApplyOptions = {
  offset: 50,
  fuzzWhitespace: false,
  ignoreLineEndings: true,
  reverse: false,
  keepGoing: true,
};

export type HunkStatus = "applied" | "offset" | "rejected" | "already-applied" | "skipped";

export interface HunkResult {
  /** Hunk as written in the patch (never reversed). */
  hunk: PatchHunk;
  index: number;
  status: HunkStatus;
  /** 1-based line in the original target where the hunk matched. */
  appliedAt?: number;
  /** Actual minus expected line position. */
  offset?: number;
  /** 0 = exact, 1 = trimmed whitespace, 2 = all whitespace ignored. */
  fuzz?: 0 | 1 | 2;
  reason?: string;
}

export interface RejectFile {
  /** Suggested `.rej` path (patch path + `.rej`). */
  path: string;
  hunks: PatchHunk[];
  /** Standard unified diff of the failed hunks with explanatory comments. */
  text: string;
}

export interface ApplyResult {
  hunks: HunkResult[];
  content: string;
  rejects: RejectFile | null;
  stats: {
    applied: number;
    offset: number;
    rejected: number;
    fuzz: number;
    alreadyApplied: number;
    skipped: number;
  };
}

interface TLine {
  text: string;
  eol: "" | "\n" | "\r\n";
}

function splitLines(content: string): TLine[] {
  const out: TLine[] = [];
  let start = 0;
  while (start < content.length) {
    const nl = content.indexOf("\n", start);
    if (nl < 0) {
      out.push({ text: content.slice(start), eol: "" });
      break;
    }
    const crlf = nl > start && content.charCodeAt(nl - 1) === 13;
    out.push({ text: content.slice(start, crlf ? nl - 1 : nl), eol: crlf ? "\r\n" : "\n" });
    start = nl + 1;
  }
  return out;
}

const norm1 = (s: string) => s.trim();
const norm2 = (s: string) => s.replace(/\s+/g, "");

type Level = 0 | 1 | 2;

function pickNearest(cands: number[], expected: number, level: Level): number | null | "ambiguous" {
  if (cands.length === 0) return null;
  if (level === 0) {
    let best = cands[0];
    let tie = false;
    for (let k = 1; k < cands.length; k++) {
      const da = Math.abs(cands[k] - expected);
      const db = Math.abs(best - expected);
      if (da < db) {
        best = cands[k];
        tie = false;
      } else if (da === db && cands[k] !== best) tie = true;
    }
    return tie ? "ambiguous" : best;
  }
  const exact = cands.find((c) => c === expected);
  if (exact !== undefined) return exact;
  return cands.length === 1 ? cands[0] : "ambiguous";
}

export function applyPatchFile(
  original: string,
  file: PatchFile,
  options: Partial<ApplyOptions> = {},
  skip?: ReadonlySet<number>
): ApplyResult {
  const opts: ApplyOptions = { ...DEFAULT_APPLY_OPTIONS, ...options };
  const bom = original.charCodeAt(0) === 0xfeff ? "\ufeff" : "";
  const target = splitLines(bom ? original.slice(1) : original);
  const n = target.length;
  let crlfCount = 0;
  let lfCount = 0;
  for (const l of target) {
    if (l.eol === "\r\n") crlfCount++;
    else if (l.eol === "\n") lfCount++;
  }
  const dominant: "\n" | "\r\n" =
    crlfCount + lfCount === 0 ? (file.crlf ? "\r\n" : "\n") : crlfCount > lfCount ? "\r\n" : "\n";

  const strict = !opts.ignoreLineEndings;
  const baseKey = (t: string, eol: string) => (strict && eol === "\r\n" ? t + "\r" : t);
  const tBase = target.map((l) => baseKey(l.text, l.eol));
  const tKeys: Array<string[] | undefined> = [tBase, undefined, undefined];
  const keysFor = (level: Level): string[] => {
    const cached = tKeys[level];
    if (cached) return cached;
    const f = level === 1 ? norm1 : norm2;
    return (tKeys[level] = tBase.map(f));
  };
  const patchKey = (t: string, level: Level) => {
    const k = strict && file.crlf ? t + "\r" : t;
    return level === 0 ? k : level === 1 ? norm1(k) : norm2(k);
  };

  const levels: Level[] = opts.fuzzWhitespace ? [0, 1, 2] : [0];
  const find = (block: string[], expected: number, level: Level, minPos: number): number[] => {
    const len = block.length;
    const lo = Math.max(minPos, expected - opts.offset);
    const hi = Math.min(n - len, expected + opts.offset);
    const keys = keysFor(level);
    const out: number[] = [];
    for (let p = lo; p <= hi; p++) {
      let k = 0;
      while (k < len && keys[p + k] === block[k]) k++;
      if (k === len) out.push(p);
    }
    return out;
  };

  const results: HunkResult[] = [];
  const segments: TLine[] = [];
  let cursor = 0; // original index up to which we've copied
  let drift = 0;
  let failed = false;

  const hunks = file.hunks;
  for (let hi = 0; hi < hunks.length; hi++) {
    const src = hunks[hi];
    const res: HunkResult = { hunk: src, index: hi, status: "rejected" };
    results.push(res);
    if (skip?.has(hi)) {
      res.status = "skipped";
      continue;
    }
    if (failed && !opts.keepGoing) {
      res.reason = "Not attempted after an earlier hunk failed.";
      continue;
    }
    const h = opts.reverse ? reversePatchHunk(src) : src;
    const oldLines = h.lines.filter((l) => l.kind !== "add");
    const newLines = h.lines.filter((l) => l.kind !== "remove");
    const hasChanges = h.lines.some((l) => l.kind !== "context");
    const header = oldLines.length === 0 ? h.oldStart : h.oldStart - 1;
    const expected = Math.max(0, header + drift);

    const fail = (reason: string) => {
      res.reason = reason;
      failed = true;
    };

    let foundAt = -1;
    let already = false;
    let usedLevel: Level = 0;
    let ambiguous = false;

    if (oldLines.length === 0) {
      // Pure insertion without context: only the header position is available.
      const newKeys = newLines.map((l) => patchKey(l.text, 0));
      if (expected < cursor) {
        fail("Hunk overlaps an earlier hunk.");
        continue;
      }
      if (expected > n) {
        fail(`Insertion point ${expected + 1} is beyond the end of the file (${n} lines).`);
        continue;
      }
      const alreadyHere =
        newKeys.length > 0 &&
        expected + newKeys.length <= n &&
        newKeys.every((k, j) => keysFor(0)[expected + j] === k);
      foundAt = expected;
      already = alreadyHere;
    } else {
      const oldBlockFor = (lv: Level) => oldLines.map((l) => patchKey(l.text, lv));
      const newBlockFor = (lv: Level) => newLines.map((l) => patchKey(l.text, lv));
      for (const lv of levels) {
        const oc = find(oldBlockFor(lv), expected, lv, cursor);
        const nc = hasChanges && newLines.length > 0 ? find(newBlockFor(lv), expected, lv, cursor) : [];
        const o = pickNearest(oc, expected, lv);
        const nw = pickNearest(nc, expected, lv);
        if (o === "ambiguous" || nw === "ambiguous") {
          ambiguous = true;
          break;
        }
        if (o === null && nw === null) continue;

        let preferNew = false;
        if (nw !== null) {
          if (o === null) {
            preferNew = true;
          } else if (nw === o) {
            // Both blocks start at the same line (prefix overlap: pure append/delete at end of hunk,
            // or whitespace-only change collapsed under fuzz).
            if (newLines.length !== oldLines.length) {
              // Longer block is strictly more specific: if new is longer and matches, it's already applied;
              // if old is longer and matches, the lines to remove are still present so apply the hunk.
              preferNew = newLines.length > oldLines.length;
            } else if (lv > 0) {
              // Same length under whitespace fuzz: check if target matches new verbatim at level 0.
              const rawNew = newBlockFor(0);
              const rawOld = oldBlockFor(0);
              const t0 = keysFor(0);
              const newExact = rawNew.every((k, j) => t0[nw + j] === k);
              const oldExact = rawOld.every((k, j) => t0[o + j] === k);
              preferNew = newExact && !oldExact;
            }
          } else {
            preferNew = Math.abs(nw - expected) < Math.abs(o - expected);
          }
        }

        if (preferNew && nw !== null) {
          foundAt = nw;
          already = true;
          usedLevel = lv;
          break;
        }
        if (o !== null) {
          foundAt = o;
          usedLevel = lv;
          break;
        }
      }
      if (ambiguous) {
        fail("Ambiguous: context matches more than one place equally well.");
        continue;
      }
      if (foundAt < 0) {
        fail(
          opts.fuzzWhitespace
            ? `Context does not match within ±${opts.offset} lines, even ignoring whitespace.`
            : `Context does not match within ±${opts.offset} lines.`
        );
        continue;
      }
    }

    const len = already ? newLines.length : oldLines.length;
    res.appliedAt = foundAt + 1;
    res.offset = foundAt - header;
    res.fuzz = usedLevel;
    if (already) {
      res.status = "already-applied";
      // Preserve existing lines through the already-applied span and advance cursor/drift
      // so overlapping hunks are rejected and subsequent hunks align with the target.
      for (let k = cursor; k < foundAt + len; k++) segments.push(target[k]);
      cursor = foundAt + len;
      drift = res.offset + (newLines.length - oldLines.length);
      continue;
    }
    drift = res.offset;
    res.status = res.offset !== 0 ? "offset" : "applied";

    for (let k = cursor; k < foundAt; k++) segments.push(target[k]);
    let t = foundAt;
    const touchesEof = foundAt + len === n;
    let lastNewIdx = -1;
    h.lines.forEach((l, idx) => {
      if (l.kind !== "remove") lastNewIdx = idx;
    });
    h.lines.forEach((l, idx) => {
      if (l.kind === "context") {
        const origLine = target[t++];
        if (touchesEof && idx === lastNewIdx && h.newNoNewline) {
          segments.push({ text: origLine.text, eol: "" });
        } else {
          segments.push(origLine);
        }
      } else if (l.kind === "remove") {
        t++;
      } else {
        const eol = touchesEof && idx === lastNewIdx && h.newNoNewline ? "" : dominant;
        segments.push({ text: l.text, eol });
      }
    });
    cursor = foundAt + len;
  }
  for (let k = cursor; k < n; k++) segments.push(target[k]);

  const rejected = results.filter((r) => r.status === "rejected");
  const stats = {
    applied: results.filter((r) => r.status === "applied" || r.status === "offset").length,
    offset: results.filter((r) => r.status === "offset").length,
    rejected: rejected.length,
    fuzz: results.filter(
      (r) =>
        (r.fuzz ?? 0) > 0 &&
        (r.status === "applied" || r.status === "offset" || r.status === "already-applied")
    ).length,
    alreadyApplied: results.filter((r) => r.status === "already-applied").length,
    skipped: results.filter((r) => r.status === "skipped").length,
  };

  // keepGoing=false: one failure leaves the whole file untouched.
  if (rejected.length > 0 && !opts.keepGoing) {
    for (const r of results) {
      if (r.status === "applied" || r.status === "offset") r.status = "rejected";
      if (r.status === "rejected" && !r.reason) r.reason = "Not applied because another hunk failed.";
    }
    return {
      hunks: results,
      content: original,
      rejects: buildRejects(file, results, opts.reverse),
      stats: { ...stats, applied: 0, offset: 0, rejected: results.filter((r) => r.status === "rejected").length },
    };
  }

  for (let k = 0; k < segments.length - 1; k++) {
    if (segments[k].eol === "") segments[k] = { text: segments[k].text, eol: dominant };
  }
  let content = bom;
  for (const l of segments) content += l.text + l.eol;
  return { hunks: results, content, rejects: buildRejects(file, results, opts.reverse), stats };
}

function buildRejects(file: PatchFile, results: HunkResult[], reverse: boolean): RejectFile | null {
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length === 0) return null;
  const oldHeader = reverse ? (file.newPath ?? "/dev/null") : (file.oldPath ?? "/dev/null");
  const newHeader = reverse ? (file.oldPath ?? "/dev/null") : (file.newPath ?? "/dev/null");
  const name = (reverse ? file.oldPath ?? file.newPath : file.newPath ?? file.oldPath) ?? "unknown";
  const failedHunks = failed.map((r) => (reverse ? reversePatchHunk(r.hunk) : r.hunk));
  const text =
    [
      `# ${failed.length} of ${results.length} hunk(s) rejected for ${name}${reverse ? " (reverse apply)" : ""}`,
      `--- ${oldHeader}`,
      `+++ ${newHeader}`,
      ...failed.flatMap((r, idx) => [
        `# Hunk #${r.index + 1} FAILED: ${r.reason ?? "context mismatch"}`,
        formatHunk(failedHunks[idx]),
      ]),
    ].join("\n") + "\n";
  return { path: `${name}.rej`, hunks: failedHunks, text };
}
