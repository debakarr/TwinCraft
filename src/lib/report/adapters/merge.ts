/**
 * Merge report adapter (#25), reusing `MergeReportData` / `buildMergeReportData` from #40.
 */
import {
  buildMergeReportData,
  type MergeReportData,
  type MergeReportOptions,
} from "@/lib/merge/report";
import { formatLineRange, type MergeReviewState } from "@/lib/merge/review";
import type { InputFileFingerprint, MergeEncoding, MergeLineEnding } from "@/lib/merge/save";
import type { MergeResult } from "@/types";
import {
  capSectionRows,
  resolveAppVersion,
  resolveTimestamp,
} from "../escape";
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

export interface MergeRawReportInput {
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
  sessionName?: string;
  appVersion?: string;
  mergeOptions?: Partial<MergeReportOptions>;
}

export interface MergeDataReportInput {
  data: MergeReportData;
  sessionName?: string;
}

export type MergeReportInput = MergeDataReportInput | MergeRawReportInput;

const MERGE_COLUMNS: ReportColumn[] = [
  { id: "segment", label: "#", align: "right" },
  { id: "type", label: "Type", align: "left" },
  { id: "leftLines", label: "Left Lines", align: "left" },
  { id: "baseLines", label: "Base Lines", align: "left" },
  { id: "rightLines", label: "Right Lines", align: "left" },
  { id: "outputLines", label: "Output Lines", align: "left" },
  { id: "resolution", label: "Resolution", align: "left" },
  { id: "reviewed", label: "Reviewed", align: "center" },
  { id: "note", label: "Note", align: "left" },
  { id: "preview", label: "Preview", align: "left" },
];

/** Convert a #40 `MergeReportData` artifact directly into the unified `ReportDocument`. */
export function buildMergeReportFromData(
  data: MergeReportData,
  optsInput?: Partial<ReportOptions> & { sessionName?: string }
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;

  const conflictRows: ReportRow[] = [];
  const segmentRows: ReportRow[] = [];

  for (const seg of data.segments) {
    const isStable = seg.changeType === "stable";
    if (opts.include === "same" && !isStable) continue;
    if (opts.include === "differences" && isStable) continue;

    const row: ReportRow = {
      id: `seg-${seg.index + 1}`,
      status:
        seg.changeType === "conflict" && seg.resolutionKind === "unresolved"
          ? "conflict"
          : isStable
            ? "equal"
            : "modified",
      cells: {
        segment: seg.index + 1,
        type: seg.changeTypeLabel,
        leftLines: formatLineRange(seg.ranges.left),
        baseLines: formatLineRange(seg.ranges.base),
        rightLines: formatLineRange(seg.ranges.right),
        outputLines: formatLineRange(seg.ranges.output),
        resolution: seg.resolutionLabel,
        reviewed: seg.reviewed,
        note: seg.note ?? "",
        preview: seg.preview ?? "",
      },
    };
    segmentRows.push(row);
    if (seg.changeType === "conflict") {
      conflictRows.push(row);
    }
  }

  const rulesSummary = [
    `encoding: ${data.output.encoding}`,
    `line endings: ${data.output.lineEnding.toUpperCase()}`,
    data.saved ? `saved: ${data.savedPath ?? "output"}` : "unsaved working output",
  ];
  if (data.output.sha256) {
    rulesSummary.push(`sha256: ${data.output.sha256}`);
  }

  const sections: ReportSection[] = [];
  if (conflictRows.length > 0) {
    const cappedConflicts = capSectionRows(conflictRows, maxRows);
    sections.push({
      id: "merge-conflicts",
      title: "Conflicts",
      description:
        data.summary.unresolved > 0
          ? `${data.summary.unresolved} unresolved conflict(s) require attention.`
          : "All conflicts resolved.",
      columns: MERGE_COLUMNS,
      rows: cappedConflicts.rows,
      truncated: cappedConflicts.truncated,
      totalRowsBeforeCap: cappedConflicts.truncated
        ? cappedConflicts.totalRowsBeforeCap
        : undefined,
      riskLevel: data.summary.unresolved > 0 ? "high" : "info",
      collapsible: true,
    });
  }

  const cappedSegments = capSectionRows(segmentRows, maxRows);
  sections.push({
    id: "merge-segments",
    title: "Merge Segments",
    columns: MERGE_COLUMNS,
    rows: cappedSegments.rows,
    truncated: cappedSegments.truncated,
    totalRowsBeforeCap: cappedSegments.truncated
      ? cappedSegments.totalRowsBeforeCap
      : undefined,
    collapsible: true,
  });

  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? optsInput?.sessionName ?? "Three-Way Merge Report",
      generatedAt: opts.generatedAt ?? data.generatedAt ?? resolveTimestamp(),
      appVersion: resolveAppVersion(opts.appVersion ?? data.appVersion),
      sessionName: optsInput?.sessionName,
      view: "merge",
      base: data.sources.base.path,
      left: data.sources.left.path,
      right: data.sources.right.path,
      output: data.savedPath ?? "(unsaved buffer)",
      rulesSummary,
    },
    summary: {
      equal: data.summary.stable,
      different: data.summary.totalSegments - data.summary.stable,
      added: 0,
      removed: 0,
      modified: data.summary.autoResolved + data.summary.userResolved,
      errors: 0,
      conflicts: data.summary.unresolved,
      extras: {
        totalSegments: data.summary.totalSegments,
        totalConflicts: data.summary.totalConflicts,
        autoResolved: data.summary.autoResolved,
        userResolved: data.summary.userResolved,
        reviewed: data.summary.reviewed,
        outputLines: data.output.lines,
        outputBytes: data.output.bytes,
        saved: data.saved,
        ...(data.output.sha256 ? { sha256: data.output.sha256 } : {}),
      },
    },
    sections,
  };
}

export async function buildMergeReportAsync(
  input: MergeReportInput,
  optsInput?: Partial<ReportOptions>
): Promise<ReportDocument> {
  if ("data" in input) {
    return buildMergeReportFromData(input.data, {
      ...optsInput,
      sessionName: input.sessionName,
    });
  }
  const opts = resolveReportOptions(optsInput);
  const data = await buildMergeReportData({
    result: input.result,
    reviewState: input.reviewState,
    outputDoc: input.outputDoc,
    encoding: input.encoding,
    lineEnding: input.lineEnding,
    saved: input.saved,
    savedPath: input.savedPath,
    savedAt: input.savedAt,
    sources: input.sources,
    appVersion: opts.appVersion ?? input.appVersion,
    options: {
      includeUnchanged: opts.include === "all" || opts.include === "same",
      includePreviews: true,
      includeHashes: true,
      ...input.mergeOptions,
    },
  });
  return buildMergeReportFromData(data, {
    ...opts,
    sessionName: input.sessionName,
  });
}

export const mergeReportAdapter: ReportAdapter<MergeDataReportInput> = {
  id: "merge",
  view: "merge",
  build: (input, opts) =>
    buildMergeReportFromData(input.data, { ...opts, sessionName: input.sessionName }),
};
