/**
 * Pure computation helpers for the Text Compare Detail Panels:
 * - Text details (cursor, counts, encoding, line endings, trailing newline, format, rules)
 * - Hex details (cursor byte slice, hex/ASCII dump, LE/BE integer & float decoding)
 * - Alignment details (algorithm, similarity score, manual/moved/unpaired explanation)
 * - File info (path, provider scheme, size, mtime, read-only, encoding, format)
 */
import type { ComparisonRules } from "@/lib/compare/rules";
import { compileNeverAlignPatterns, computeLineSimilarity } from "@/lib/diff/pairing";
import type { DiffMeta, DiffOptions } from "@/lib/diff/strategy";
import { detectBom, type FileFormat } from "@/lib/formats/registry";
import { decodeText, formatEncodingLabel } from "@/lib/text";
import type { DiffLine } from "@/types";
import type { LineEndingInfo, LineEndingSummary } from "./whitespace";

export interface SideTextStats {
  lines: number;
  words: number;
  chars: number;
  bytes: number;
  encoding: string;
  lineEndings: LineEndingSummary;
  trailingNewline: boolean;
}

export interface TextDetailsData {
  activeSide: "left" | "right";
  line: number | null;
  column: number | null;
  selectionLength: number;
  left: SideTextStats;
  right: SideTextStats;
  formatLabel: string;
  formatId: string;
  rulesSummary: string[];
}

export function detectEncodingFromBytes(bytes: Uint8Array | null | undefined): string {
  if (!bytes || bytes.byteLength === 0) return "UTF-8";
  const bom = detectBom(bytes);
  if (bom) {
    switch (bom.encoding) {
      case "utf-8":
        return "UTF-8 (BOM)";
      case "utf-16le":
        return "UTF-16 LE";
      case "utf-16be":
        return "UTF-16 BE";
      case "utf-32le":
        return "UTF-32 LE";
      case "utf-32be":
        return "UTF-32 BE";
    }
  }
  const sample = bytes.byteLength > 8192 ? bytes.subarray(0, 8192) : bytes;
  let asciiOnly = true;
  for (let i = 0; i < sample.byteLength; i++) {
    if (sample[i] > 0x7f) {
      asciiOnly = false;
      break;
    }
  }
  if (asciiOnly) return "UTF-8 (ASCII)";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample);
    return "UTF-8";
  } catch {
    const doc = decodeText(sample);
    return formatEncodingLabel(doc.encoding, doc.bom, doc.confidence);
  }
}

export function countWords(text: string): number {
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const isSpace = c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x00a0;
    if (!isSpace) {
      if (!inWord) {
        words++;
        inWord = true;
      }
    } else {
      inWord = false;
    }
  }
  return words;
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) n++;
  }
  if (text.charCodeAt(text.length - 1) === 0x0a && n > 1) n--;
  return n;
}

export function summarizeRules(rules: ComparisonRules): string[] {
  const parts: string[] = [];
  if (rules.whitespace !== "exact") parts.push(`Whitespace: ${rules.whitespace}`);
  if (rules.case !== "sensitive") parts.push("Case: insensitive");
  if (rules.blankLines !== "compare") parts.push("Blank lines: ignore");
  if (rules.comments !== "compare") parts.push(`Comments: ${rules.comments}`);
  if (rules.lineEndings !== "ignore") parts.push(`Line endings: ${rules.lineEndings}`);
  if (rules.importance) {
    const imp = rules.importance;
    const overrides: string[] = [];
    if (imp.comments !== "unimportant") overrides.push(`comments=${imp.comments}`);
    if (imp.strings !== "important") overrides.push(`strings=${imp.strings}`);
    if (imp.keywords !== "important") overrides.push(`keywords=${imp.keywords}`);
    if (imp.numbers !== "important") overrides.push(`numbers=${imp.numbers}`);
    if (imp.whitespace !== "important") overrides.push(`whitespace=${imp.whitespace}`);
    if (imp.unimportantLines === "ignore") overrides.push("unimportantLines=ignore");
    if (overrides.length > 0) parts.push(`Importance: ${overrides.join(", ")}`);
  }
  if (parts.length === 0) parts.push("Exact comparison (defaults)");
  return parts;
}

export function computeTextDetails(params: {
  activeSide: "left" | "right";
  line: number | null;
  column: number | null;
  selectionLength?: number;
  leftDoc: string;
  rightDoc: string;
  leftLineEndings: LineEndingInfo;
  rightLineEndings: LineEndingInfo;
  leftBytes?: number;
  rightBytes?: number;
  leftEncoding?: string;
  rightEncoding?: string;
  format?: FileFormat;
  rules: ComparisonRules;
}): TextDetailsData {
  const utf8Len = (s: string) => new TextEncoder().encode(s).byteLength;
  return {
    activeSide: params.activeSide,
    line: params.line,
    column: params.column,
    selectionLength: params.selectionLength ?? 0,
    left: {
      lines: countLines(params.leftDoc),
      words: countWords(params.leftDoc),
      chars: params.leftDoc.length,
      bytes: params.leftBytes ?? utf8Len(params.leftDoc),
      encoding: params.leftEncoding ?? "UTF-8",
      lineEndings: params.leftLineEndings.summary,
      trailingNewline: params.leftLineEndings.trailingNewline,
    },
    right: {
      lines: countLines(params.rightDoc),
      words: countWords(params.rightDoc),
      chars: params.rightDoc.length,
      bytes: params.rightBytes ?? utf8Len(params.rightDoc),
      encoding: params.rightEncoding ?? "UTF-8",
      lineEndings: params.rightLineEndings.summary,
      trailingNewline: params.rightLineEndings.trailingNewline,
    },
    formatLabel: params.format?.label ?? "Plain Text",
    formatId: params.format?.id ?? "text.plain",
    rulesSummary: summarizeRules(params.rules),
  };
}

/* ---------------- Hex details ---------------- */

export interface HexDumpRow {
  offset: number;
  hex: string[];
  ascii: string;
}

export interface HexDetailsData {
  cursorOffset: number;
  totalBytes: number;
  rows: HexDumpRow[];
  uint8: number | null;
  int8: number | null;
  uint16LE: number | null;
  uint16BE: number | null;
  uint32LE: number | null;
  uint32BE: number | null;
  float32LE: number | null;
}

export function computeHexDetails(
  bytes: Uint8Array,
  cursorOffset: number,
  windowBytes = 64
): HexDetailsData {
  const totalBytes = bytes.byteLength;
  if (totalBytes === 0) {
    return {
      cursorOffset: 0,
      totalBytes: 0,
      rows: [],
      uint8: null,
      int8: null,
      uint16LE: null,
      uint16BE: null,
      uint32LE: null,
      uint32BE: null,
      float32LE: null,
    };
  }

  const clamped = Math.max(0, Math.min(totalBytes - 1, Math.floor(cursorOffset)));
  const start = Math.max(0, Math.floor(clamped / 16) * 16);
  const end = Math.min(totalBytes, start + Math.max(16, windowBytes));

  const rows: HexDumpRow[] = [];
  for (let off = start; off < end; off += 16) {
    const rowEnd = Math.min(end, off + 16);
    const hex: string[] = [];
    let ascii = "";
    for (let i = off; i < rowEnd; i++) {
      const b = bytes[i];
      hex.push(b.toString(16).padStart(2, "0").toUpperCase());
      ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".";
    }
    rows.push({ offset: off, hex, ascii });
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rem = totalBytes - clamped;
  return {
    cursorOffset: clamped,
    totalBytes,
    rows,
    uint8: rem >= 1 ? view.getUint8(clamped) : null,
    int8: rem >= 1 ? view.getInt8(clamped) : null,
    uint16LE: rem >= 2 ? view.getUint16(clamped, true) : null,
    uint16BE: rem >= 2 ? view.getUint16(clamped, false) : null,
    uint32LE: rem >= 4 ? view.getUint32(clamped, true) : null,
    uint32BE: rem >= 4 ? view.getUint32(clamped, false) : null,
    float32LE: rem >= 4 ? Math.round(view.getFloat32(clamped, true) * 1e6) / 1e6 : null,
  };
}

/* ---------------- Alignment details ---------------- */

export interface AlignmentDetailsData {
  status: "equal" | "paired" | "manual" | "moved" | "unpaired";
  reason: string;
  algorithmRequested: string;
  algorithmUsed: string;
  degraded: boolean;
  degradedReason?: string;
  elapsedMs: number | null;
  comparisons: number | null;
  similarity: number | null;
  closenessThreshold: number;
  skewTolerance: number;
  leftLineNo: number | null;
  rightLineNo: number | null;
}

export function computeAlignmentDetails(params: {
  row: DiffLine | null | undefined;
  lines: readonly DiffLine[];
  rowIndex: number;
  meta?: DiffMeta;
  diffOptions: DiffOptions;
}): AlignmentDetailsData {
  const { row, lines, rowIndex, meta, diffOptions } = params;
  const base = {
    algorithmRequested: meta?.algorithmRequested ?? diffOptions.algorithm,
    algorithmUsed: meta?.algorithmUsed ?? (diffOptions.algorithm === "auto" ? "myers" : diffOptions.algorithm),
    degraded: Boolean(meta?.degraded),
    degradedReason: meta?.reason,
    elapsedMs: meta ? Math.round(meta.elapsedMs * 100) / 100 : null,
    comparisons: meta ? meta.comparisons : null,
    closenessThreshold: diffOptions.closeness,
    skewTolerance: diffOptions.skewTolerance,
    leftLineNo: row?.line_number_left ?? null,
    rightLineNo: row?.line_number_right ?? null,
  };

  if (!row) {
    return {
      ...base,
      status: "unpaired",
      reason: "No active row selected.",
      similarity: null,
    };
  }

  if (row.manual) {
    const sim =
      row.left_content !== null && row.right_content !== null
        ? computeLineSimilarity(row.left_content, row.right_content, diffOptions.wordSegmenter, 0)
        : null;
    return {
      ...base,
      status: "manual",
      reason: "Manually aligned by user alignment command.",
      similarity: sim,
    };
  }

  if (row.moved) {
    return {
      ...base,
      status: "moved",
      reason: `Part of moved block #${row.move_group_id ?? 1} detected across the file.`,
      similarity: 1,
    };
  }

  if (row.change_type === "equal") {
    return {
      ...base,
      status: "equal",
      reason: "Lines match exactly under the active comparison rules.",
      similarity: 1,
    };
  }

  if (row.change_type === "modified" && row.left_content !== null && row.right_content !== null) {
    const sim = computeLineSimilarity(
      row.left_content,
      row.right_content,
      diffOptions.wordSegmenter,
      0
    );
    const pct = Math.round(sim * 100);
    const threshPct = Math.round(diffOptions.closeness * 100);
    return {
      ...base,
      status: "paired",
      reason: row.unimportant
        ? `Paired as unimportant change (similarity ${pct}%, threshold ${threshPct}%).`
        : `Paired as modified (similarity ${pct}% >= closeness threshold ${threshPct}%).`,
      similarity: sim,
    };
  }

  // Unpaired deleted or inserted line — check why it wasn't paired with an adjacent opposite line.
  const text = row.left_content ?? row.right_content ?? "";
  if (diffOptions.neverAlign.length > 0) {
    try {
      const regexes = compileNeverAlignPatterns(diffOptions.neverAlign);
      const hitIdx = regexes.findIndex((re) => re.test(text));
      if (hitIdx >= 0) {
        return {
          ...base,
          status: "unpaired",
          reason: `Unpaired because line matches never-align pattern /${diffOptions.neverAlign[hitIdx]}/.`,
          similarity: null,
        };
      }
    } catch {
      // Ignore invalid regex during display
    }
  }

  // Look inside the contiguous changed block around `rowIndex` for the closest opposite-side candidate.
  const wantSide = row.change_type === "deleted" ? "inserted" : "deleted";
  let blockStart = rowIndex;
  while (blockStart > 0 && lines[blockStart - 1]?.change_type !== "equal") blockStart--;
  let blockEnd = rowIndex;
  while (blockEnd + 1 < lines.length && lines[blockEnd + 1]?.change_type !== "equal") blockEnd++;

  let bestSim: number | null = null;
  for (let i = blockStart; i <= blockEnd; i++) {
    const cand = lines[i];
    if (!cand || cand.change_type !== wantSide) continue;
    const candText = cand.left_content ?? cand.right_content ?? "";
    const sim = computeLineSimilarity(text, candText, diffOptions.wordSegmenter, 0);
    if (bestSim === null || sim > bestSim) bestSim = sim;
  }

  if (bestSim !== null) {
    const pct = Math.round(bestSim * 100);
    const threshPct = Math.round(diffOptions.closeness * 100);
    if (bestSim < diffOptions.closeness) {
      return {
        ...base,
        status: "unpaired",
        reason: `Unpaired because best similarity (${pct}%) < closeness threshold (${threshPct}%).`,
        similarity: bestSim,
      };
    }
    return {
      ...base,
      status: "unpaired",
      reason: `Unpaired (best opposite candidate similarity ${pct}%, outside skew tolerance ${diffOptions.skewTolerance} or paired elsewhere).`,
      similarity: bestSim,
    };
  }

  return {
    ...base,
    status: "unpaired",
    reason:
      row.change_type === "deleted"
        ? "Line exists only on the left side (pure deletion)."
        : "Line exists only on the right side (pure insertion).",
    similarity: null,
  };
}

/* ---------------- File info ---------------- */

export interface FileInfoData {
  path: string;
  displayName: string;
  provider: string;
  size: number | null;
  lastModified: number | null;
  readOnly: boolean;
  encoding: string;
  formatLabel: string;
  formatId: string;
  convertedFrom?: string;
  conversionWarnings?: string[];
  encodingDifferenceNote?: string;
}

export function extractProviderScheme(path: string): string {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(path);
  if (m) return m[1].toLowerCase();
  if (!path) return "none";
  return "local";
}

export function computeFileInfo(params: {
  path: string;
  displayName: string;
  size: number | null;
  lastModified: number | null;
  readOnly: boolean;
  encoding: string;
  format?: FileFormat;
  convertedFrom?: string;
  conversionWarnings?: string[];
  encodingDifferenceNote?: string;
}): FileInfoData {
  return {
    path: params.path || "(none)",
    displayName: params.displayName || "(none)",
    provider: extractProviderScheme(params.path),
    size: params.size,
    lastModified: params.lastModified && params.lastModified > 0 ? params.lastModified : null,
    readOnly: params.readOnly,
    encoding: params.encoding,
    formatLabel: params.format?.label ?? "Plain Text",
    formatId: params.format?.id ?? "text.plain",
    ...(params.convertedFrom ? { convertedFrom: params.convertedFrom } : {}),
    ...(params.conversionWarnings && params.conversionWarnings.length > 0
      ? { conversionWarnings: params.conversionWarnings }
      : {}),
    ...(params.encodingDifferenceNote
      ? { encodingDifferenceNote: params.encodingDifferenceNote }
      : {}),
  };
}
