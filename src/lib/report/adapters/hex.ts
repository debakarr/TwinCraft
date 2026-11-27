/**
 * Hex / binary comparison report adapter (#25).
 */
import { formatBytes } from "@/lib/format";
import { byteToChar, formatOffset } from "@/lib/hex/format";
import type { HexDiffOptions, HexDiffResult } from "@/lib/hex/types";
import { capSectionRows, resolveAppVersion, resolveTimestamp } from "../escape";
import {
  REPORT_VERSION,
  resolveReportOptions,
  type ReportAdapter,
  type ReportColumn,
  type ReportDocument,
  type ReportOptions,
  type ReportRow,
  type ReportSection,
} from "../types";

export interface HexRangePreview {
  offset: number;
  leftBytes?: Uint8Array;
  rightBytes?: Uint8Array;
}

export interface HexReportInput {
  result: HexDiffResult;
  leftPath?: string;
  rightPath?: string;
  leftName?: string;
  rightName?: string;
  options?: Partial<HexDiffOptions>;
  /** Optional sampled byte previews keyed by range offset. */
  previews?: Record<number, HexRangePreview>;
  sessionName?: string;
  appVersion?: string;
}

const HEX_COLUMNS: ReportColumn[] = [
  { id: "offsetHex", label: "Offset (Hex)", align: "left" },
  { id: "offsetDec", label: "Offset (Dec)", align: "right" },
  { id: "length", label: "Length", align: "right" },
  { id: "leftHex", label: "Left Hex", align: "left" },
  { id: "leftAscii", label: "Left ASCII", align: "left" },
  { id: "rightHex", label: "Right Hex", align: "left" },
  { id: "rightAscii", label: "Right ASCII", align: "left" },
];

const SHIFT_COLUMNS: ReportColumn[] = [
  { id: "leftOffset", label: "Left Offset", align: "left" },
  { id: "rightOffset", label: "Right Offset", align: "left" },
  { id: "delta", label: "Shift (bytes)", align: "right" },
];

function bytesToHexPreview(bytes: Uint8Array | undefined, maxBytes = 16): string {
  if (!bytes || bytes.byteLength === 0) return "—";
  const slice = bytes.subarray(0, maxBytes);
  const hex = Array.from(slice, (b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
  return bytes.byteLength > maxBytes ? `${hex} …` : hex;
}

function bytesToAsciiPreview(bytes: Uint8Array | undefined, maxBytes = 16): string {
  if (!bytes || bytes.byteLength === 0) return "—";
  const slice = bytes.subarray(0, maxBytes);
  let txt = "";
  for (let i = 0; i < slice.byteLength; i++) {
    txt += byteToChar(slice[i]);
  }
  return bytes.byteLength > maxBytes ? `${txt}…` : txt;
}

export function buildHexReport(
  input: HexReportInput,
  optsInput?: Partial<ReportOptions>
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;
  const { result } = input;

  const rulesSummary: string[] = [];
  if (input.options?.alignment) rulesSummary.push(`alignment: ${input.options.alignment}`);
  if (input.options?.bytesPerRow) rulesSummary.push(`bytes/row: ${input.options.bytesPerRow}`);
  if (input.options?.endian) rulesSummary.push(`endian: ${input.options.endian}`);
  if (input.options?.ignoreValues && input.options.ignoreValues.length > 0) {
    rulesSummary.push(`ignored bytes: ${input.options.ignoreValues.length}`);
  }
  if (result.degraded) rulesSummary.push("degraded: partial scan");

  const diffRows: ReportRow[] =
    opts.include === "same"
      ? []
      : result.differences.map((range, idx) => {
          const prev = input.previews?.[range.offset];
          return {
            id: `hex-${idx}`,
            status: "modified",
            cells: {
              offsetHex: `0x${formatOffset(range.offset, 8, "hex")}`,
              offsetDec: range.offset,
              length: range.length,
              leftHex: bytesToHexPreview(prev?.leftBytes),
              leftAscii: bytesToAsciiPreview(prev?.leftBytes),
              rightHex: bytesToHexPreview(prev?.rightBytes),
              rightAscii: bytesToAsciiPreview(prev?.rightBytes),
            },
          };
        });

  const cappedDiffs = capSectionRows(diffRows, maxRows);
  const sections: ReportSection[] = [
    {
      id: "hex-ranges",
      title: "Differing Byte Ranges",
      description:
        opts.include === "same"
          ? `Identical bytes: ${result.identicalBytes.toLocaleString("en-US")} (${formatBytes(result.identicalBytes)}).`
          : cappedDiffs.rows.length === 0
            ? "Files are byte-identical."
            : undefined,
      columns: HEX_COLUMNS,
      rows: cappedDiffs.rows,
      truncated: cappedDiffs.truncated,
      totalRowsBeforeCap: cappedDiffs.truncated ? cappedDiffs.totalRowsBeforeCap : undefined,
      collapsible: true,
    },
  ];

  if (result.shifts.length > 0 && opts.include !== "same") {
    const shiftRows: ReportRow[] = result.shifts.map((s, idx) => ({
      id: `shift-${idx}`,
      status: s.delta >= 0 ? "added" : "removed",
      cells: {
        leftOffset: `0x${formatOffset(s.leftOffset, 8, "hex")}`,
        rightOffset: `0x${formatOffset(s.rightOffset, 8, "hex")}`,
        delta: s.delta > 0 ? `+${s.delta}` : String(s.delta),
      },
    }));
    const cappedShifts = capSectionRows(shiftRows, maxRows);
    sections.push({
      id: "hex-shifts",
      title: "Alignment Shifts",
      columns: SHIFT_COLUMNS,
      rows: cappedShifts.rows,
      truncated: cappedShifts.truncated,
      totalRowsBeforeCap: cappedShifts.truncated ? cappedShifts.totalRowsBeforeCap : undefined,
      collapsible: true,
    });
  }

  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Hex Comparison Report",
      generatedAt: resolveTimestamp(opts.generatedAt),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "hex",
      left: input.leftPath ?? input.leftName,
      right: input.rightPath ?? input.rightName,
      rulesSummary: rulesSummary.length > 0 ? rulesSummary : ["default hex rules"],
    },
    summary: {
      equal: result.identicalBytes,
      different: result.differentBytes,
      added: Math.max(0, result.rightSize - result.leftSize),
      removed: Math.max(0, result.leftSize - result.rightSize),
      modified: result.differences.length,
      errors: 0,
      totalBytesLeft: result.leftSize,
      totalBytesRight: result.rightSize,
      extras: {
        differingRanges: result.differences.length,
        shiftCount: result.shifts.length,
        degraded: result.degraded,
      },
    },
    sections,
  };
}

export const hexReportAdapter: ReportAdapter<HexReportInput> = {
  id: "hex",
  view: "hex",
  build: buildHexReport,
};
