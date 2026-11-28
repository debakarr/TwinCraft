/**
 * Merge report data builder and format adapters (Markdown, HTML, CSV, JSON).
 *
 * Structured as a pure `MergeReportData` contract + thin renderers so a future
 * shared report engine (#25) can consume `MergeReportData` directly without
 * re-implementing merge accounting or hashing.
 */
import type { MergeChangeType, MergeResult } from "@/types";
import {
  computeCounters,
  formatLineRange,
  getChangeTypeLabel,
  getSegmentStatusLabel,
  resolutionLines,
  type MergeReviewState,
  type SegmentRanges,
} from "./review";
import {
  applyLineEndings,
  encodeTextWithEncoding,
  type InputFileFingerprint,
  type MergeEncoding,
  type MergeLineEnding,
} from "./save";

export type MergeReportFormat = "markdown" | "html" | "csv" | "json";

export interface MergeReportOptions {
  includeUnchanged: boolean;
  includePreviews: boolean;
  maxPreviewLines: number;
  includeHashes: boolean;
}

export const DEFAULT_MERGE_REPORT_OPTIONS: Readonly<MergeReportOptions> = Object.freeze({
  includeUnchanged: false,
  includePreviews: true,
  maxPreviewLines: 3,
  includeHashes: true,
});

export interface MergeReportSourceInfo {
  displayName: string;
  path: string;
  size: number | null;
  mtimeMs: number | null;
  encoding: string;
  lineEnding: string;
}

export interface MergeReportSegmentEntry {
  index: number;
  changeType: MergeChangeType;
  changeTypeLabel: string;
  ranges: SegmentRanges;
  resolutionKind: string;
  resolutionLabel: string;
  auto: boolean;
  reviewed: boolean;
  note?: string;
  preview?: string;
}

export interface MergeReportData {
  kind: "merge-report";
  appVersion: string;
  generatedAt: string;
  /** Strictly truthful: true ONLY after a confirmed save of the current output. */
  saved: boolean;
  savedPath: string | null;
  savedAt: string | null;
  sources: {
    base: MergeReportSourceInfo;
    left: MergeReportSourceInfo;
    right: MergeReportSourceInfo;
  };
  output: {
    encoding: MergeEncoding;
    lineEnding: MergeLineEnding;
    lines: number;
    bytes: number;
    sha256: string | null;
  };
  summary: {
    totalSegments: number;
    stable: number;
    autoResolved: number;
    userResolved: number;
    unresolved: number;
    reviewed: number;
    totalConflicts: number;
  };
  segments: MergeReportSegmentEntry[];
}

/* ---------------- SHA-256 (Web Crypto + pure-JS fallback) ---------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Fallback(data: Uint8Array): string {
  const len = data.byteLength;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => x.toString(16).padStart(8, "0"))
    .join("");
}

export async function computeSha256Hex(data: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    try {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
      const bytes = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, "0");
      }
      return hex;
    } catch {
      // Fall through to pure JS SHA-256.
    }
  }
  return sha256Fallback(data);
}

function makeSourceInfo(
  fp: InputFileFingerprint | null | undefined,
  fallbackName: string,
  fallbackPath: string
): MergeReportSourceInfo {
  return {
    displayName: fp?.displayName || fallbackName || "(none)",
    path: fp?.path || fallbackPath || "(none)",
    size: fp ? fp.size : null,
    mtimeMs: fp && fp.mtimeMs > 0 ? fp.mtimeMs : null,
    encoding: fp?.encoding ?? "utf-8",
    lineEnding: fp?.lineEnding ?? "lf",
  };
}

function countOutputLines(text: string): number {
  if (!text) return 0;
  const norm = text.replace(/\r\n|\r/g, "\n");
  const stripped = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
  if (!stripped) return norm.endsWith("\n") ? 1 : 0;
  return stripped.split("\n").length;
}

export async function buildMergeReportData(params: {
  result: MergeResult;
  reviewState: Pick<MergeReviewState, "segments" | "cursor">;
  outputDoc: string;
  encoding: MergeEncoding;
  lineEnding: MergeLineEnding;
  saved: boolean;
  savedPath: string | null;
  savedAt: string | null;
  sources: {
    base: { fp?: InputFileFingerprint | null; displayName: string; path: string };
    left: { fp?: InputFileFingerprint | null; displayName: string; path: string };
    right: { fp?: InputFileFingerprint | null; displayName: string; path: string };
  };
  appVersion?: string;
  options?: Partial<MergeReportOptions>;
}): Promise<MergeReportData> {
  const opts: MergeReportOptions = {
    ...DEFAULT_MERGE_REPORT_OPTIONS,
    ...params.options,
  };
  const counters = computeCounters(params.reviewState);
  const encodedText = applyLineEndings(params.outputDoc, params.lineEnding);
  const encodedBytes = encodeTextWithEncoding(encodedText, params.encoding);
  const sha256 = opts.includeHashes ? await computeSha256Hex(encodedBytes) : null;

  const segments: MergeReportSegmentEntry[] = [];
  for (let i = 0; i < params.reviewState.segments.length; i++) {
    const rev = params.reviewState.segments[i];
    if (!opts.includeUnchanged && rev.changeType === "stable") continue;
    const seg = params.result.segments[i];

    let preview: string | undefined;
    if (opts.includePreviews && seg) {
      const outLines = resolutionLines(seg, rev.resolution);
      const srcLines =
        outLines.length > 0
          ? outLines
          : seg.left_lines.length > 0
            ? seg.left_lines
            : seg.right_lines.length > 0
              ? seg.right_lines
              : seg.base_lines;
      const limit = Math.max(1, opts.maxPreviewLines);
      const clipped = srcLines.slice(0, limit).map((l) => (l.length > 120 ? `${l.slice(0, 119)}…` : l));
      preview =
        srcLines.length > limit
          ? `${clipped.join("\n")}\n… (+${srcLines.length - limit} more)`
          : clipped.join("\n");
    }

    segments.push({
      index: rev.index,
      changeType: rev.changeType,
      changeTypeLabel: getChangeTypeLabel(rev.changeType),
      ranges: rev.ranges,
      resolutionKind: rev.resolution.kind,
      resolutionLabel: getSegmentStatusLabel(rev),
      auto: rev.auto,
      reviewed: rev.reviewed,
      ...(rev.note ? { note: rev.note } : undefined),
      ...(preview !== undefined ? { preview } : undefined),
    });
  }

  return {
    kind: "merge-report",
    appVersion: params.appVersion ?? "1.3.0",
    generatedAt: new Date().toISOString(),
    saved: params.saved,
    savedPath: params.saved ? params.savedPath : null,
    savedAt: params.saved ? params.savedAt : null,
    sources: {
      base: makeSourceInfo(params.sources.base.fp, params.sources.base.displayName, params.sources.base.path),
      left: makeSourceInfo(params.sources.left.fp, params.sources.left.displayName, params.sources.left.path),
      right: makeSourceInfo(params.sources.right.fp, params.sources.right.displayName, params.sources.right.path),
    },
    output: {
      encoding: params.encoding,
      lineEnding: params.lineEnding,
      lines: countOutputLines(params.outputDoc),
      bytes: encodedBytes.byteLength,
      sha256,
    },
    summary: {
      totalSegments: counters.totalSegments,
      stable: counters.stableCount,
      autoResolved: counters.autoResolvedCount,
      userResolved: counters.userResolvedCount,
      unresolved: counters.unresolvedCount,
      reviewed: counters.reviewedCount,
      totalConflicts: counters.totalConflicts,
    },
    segments,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeMdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br/>");
}

function escapeCsvCell(s: string): string {
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatMtime(ms: number | null): string {
  if (!ms || ms <= 0) return "—";
  return new Date(ms).toISOString();
}

export function renderMergeReport(data: MergeReportData, format: MergeReportFormat): string {
  if (format === "json") {
    return JSON.stringify(data, null, 2);
  }

  if (format === "csv") {
    const header = [
      "segment_index",
      "type",
      "left_lines",
      "base_lines",
      "right_lines",
      "output_lines",
      "resolution",
      "auto",
      "reviewed",
      "note",
      "preview",
    ];
    const rows = [header.join(",")];
    for (const seg of data.segments) {
      rows.push(
        [
          String(seg.index + 1),
          seg.changeTypeLabel,
          formatLineRange(seg.ranges.left),
          formatLineRange(seg.ranges.base),
          formatLineRange(seg.ranges.right),
          formatLineRange(seg.ranges.output),
          seg.resolutionLabel,
          seg.auto ? "true" : "false",
          seg.reviewed ? "true" : "false",
          seg.note ?? "",
          seg.preview ?? "",
        ]
          .map(escapeCsvCell)
          .join(",")
      );
    }
    return rows.join("\n") + "\n";
  }

  if (format === "markdown") {
    const out: string[] = [];
    out.push("# Merge Report");
    out.push("");
    out.push(`- **Generated**: ${data.generatedAt}`);
    out.push(`- **App Version**: ${data.appVersion}`);
    out.push(
      data.saved
        ? `- **Save Status**: Saved (${data.savedPath ?? "output"} at ${data.savedAt ?? ""})`
        : "- **Save Status**: Not saved"
    );
    out.push("");
    out.push("## Sources");
    out.push("");
    out.push("| Side | File | Size (bytes) | Modified | Encoding | Line Endings |");
    out.push("| --- | --- | ---: | --- | --- | --- |");
    for (const [label, src] of [
      ["Base", data.sources.base],
      ["Left", data.sources.left],
      ["Right", data.sources.right],
    ] as const) {
      out.push(
        `| ${label} | ${escapeMdCell(src.displayName)} | ${src.size ?? "—"} | ${formatMtime(src.mtimeMs)} | ${src.encoding} | ${src.lineEnding.toUpperCase()} |`
      );
    }
    out.push("");
    out.push("## Summary");
    out.push("");
    out.push(`- Total segments: ${data.summary.totalSegments}`);
    out.push(`- Stable: ${data.summary.stable}`);
    out.push(`- Auto-resolved: ${data.summary.autoResolved}`);
    out.push(`- User-resolved: ${data.summary.userResolved}`);
    out.push(`- Unresolved conflicts: ${data.summary.unresolved}`);
    out.push(`- Marked reviewed: ${data.summary.reviewed}`);
    out.push(`- Output lines: ${data.output.lines}`);
    out.push(`- Output bytes: ${data.output.bytes} (${data.output.encoding}, ${data.output.lineEnding.toUpperCase()})`);
    if (data.output.sha256) {
      out.push(`- Output SHA-256: \`${data.output.sha256}\``);
    }
    out.push("");
    out.push("## Segments");
    out.push("");
    out.push("| # | Type | Ranges (L / B / R / Out) | Resolution | Reviewed | Note |");
    out.push("| ---: | --- | --- | --- | --- | --- |");
    for (const seg of data.segments) {
      const rangeStr = `${formatLineRange(seg.ranges.left)} / ${formatLineRange(seg.ranges.base)} / ${formatLineRange(seg.ranges.right)} / ${formatLineRange(seg.ranges.output)}`;
      out.push(
        `| ${seg.index + 1} | ${escapeMdCell(seg.changeTypeLabel)} | ${rangeStr} | ${escapeMdCell(seg.resolutionLabel)} | ${seg.reviewed ? "Yes" : "No"} | ${escapeMdCell(seg.note ?? "")} |`
      );
    }
    out.push("");
    return out.join("\n");
  }

  // HTML
  const rowsHtml = data.segments
    .map((seg) => {
      const rangeStr = `L:${formatLineRange(seg.ranges.left)} B:${formatLineRange(seg.ranges.base)} R:${formatLineRange(seg.ranges.right)} Out:${formatLineRange(seg.ranges.output)}`;
      return `<tr>
  <td>${seg.index + 1}</td>
  <td>${escapeHtml(seg.changeTypeLabel)}</td>
  <td><code>${escapeHtml(rangeStr)}</code></td>
  <td>${escapeHtml(seg.resolutionLabel)}</td>
  <td>${seg.reviewed ? "Yes" : "No"}</td>
  <td>${escapeHtml(seg.note ?? "")}</td>
  <td>${seg.preview ? `<pre>${escapeHtml(seg.preview)}</pre>` : ""}</td>
</tr>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Merge Report</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #1f2937; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0; font-size: 13px; }
  th, td { border: 1px solid #d1d5db; padding: 6px 8px; text-align: left; vertical-align: top; }
  th { background: #f3f4f6; }
  pre { margin: 0; white-space: pre-wrap; font-size: 12px; }
</style>
</head>
<body>
<h1>Merge Report</h1>
<p><strong>Generated:</strong> ${escapeHtml(data.generatedAt)} · <strong>App:</strong> TwinCraft ${escapeHtml(data.appVersion)} · <strong>Status:</strong> ${
    data.saved
      ? `Saved (${escapeHtml(data.savedPath ?? "output")})`
      : "Not saved"
  }</p>
<h2>Summary</h2>
<ul>
  <li>Total segments: ${data.summary.totalSegments} (Stable: ${data.summary.stable}, Auto-resolved: ${data.summary.autoResolved}, User-resolved: ${data.summary.userResolved}, Unresolved: ${data.summary.unresolved}, Reviewed: ${data.summary.reviewed})</li>
  <li>Output: ${data.output.lines} lines, ${data.output.bytes} bytes (${escapeHtml(data.output.encoding)}, ${escapeHtml(data.output.lineEnding.toUpperCase())})</li>
  ${data.output.sha256 ? `<li>SHA-256: <code>${escapeHtml(data.output.sha256)}</code></li>` : ""}
</ul>
<h2>Segments</h2>
<table>
<thead><tr><th>#</th><th>Type</th><th>Ranges</th><th>Resolution</th><th>Reviewed</th><th>Note</th><th>Preview</th></tr></thead>
<tbody>
${rowsHtml}
</tbody>
</table>
</body>
</html>
`;
}
