/**
 * Snapshot vs live-folder verification report adapter (#25).
 */
import { formatBytes, formatTimestamp } from "@/lib/format";
import type { SnapshotCompareResult, SnapshotHeader } from "@/lib/snapshot";
import { capSectionRows, resolveAppVersion, resolveTimestamp } from "../escape";
import {
  REPORT_VERSION,
  resolveReportOptions,
  type ReportAdapter,
  type ReportColumn,
  type ReportDocument,
  type ReportOptions,
  type ReportRow,
} from "../types";

export interface SnapshotReportInput {
  result: SnapshotCompareResult;
  header?: SnapshotHeader;
  snapshotPath?: string;
  livePath?: string;
  sessionName?: string;
  appVersion?: string;
}

const SNAPSHOT_COLUMNS: ReportColumn[] = [
  { id: "path", label: "Path", align: "left" },
  { id: "status", label: "Status", align: "left" },
  { id: "reasons", label: "Changed Fields", align: "left" },
  { id: "snapSize", label: "Snapshot Size", align: "right" },
  { id: "liveSize", label: "Live Size", align: "right" },
  { id: "snapModified", label: "Snapshot Modified", align: "left" },
  { id: "liveModified", label: "Live Modified", align: "left" },
];

export function buildSnapshotReport(
  input: SnapshotReportInput,
  optsInput?: Partial<ReportOptions>
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;
  const { result } = input;
  const s = result.summary;

  const rulesSummary = [
    `confidence: ${s.confidence}`,
    `strategy: ${s.strategy}`,
    `verified content: ${s.verifiedContent ? "yes" : "no"}`,
  ];
  if (input.header?.createdAt) {
    rulesSummary.push(`snapshot created: ${input.header.createdAt}`);
  }

  const rows: ReportRow[] = [];
  for (const entry of result.diffs) {
    const isSame = entry.status === "unchanged";
    if (opts.include === "same" && !isSame) continue;
    if (opts.include === "differences" && isSame) continue;

    rows.push({
      id: `snap:${entry.path}`,
      status:
        entry.status === "deleted"
          ? "removed"
          : entry.status === "unchanged"
            ? "equal"
            : entry.status,
      cells: {
        path: entry.path,
        status: entry.status,
        reasons: entry.reasons.join(", ") || "—",
        snapSize: entry.snapshot?.size !== undefined ? formatBytes(entry.snapshot.size) : "—",
        liveSize: entry.live?.size !== undefined ? formatBytes(entry.live.size) : "—",
        snapModified:
          entry.snapshot?.mtimeMs !== undefined ? formatTimestamp(entry.snapshot.mtimeMs) : "—",
        liveModified:
          entry.live?.mtimeMs !== undefined ? formatTimestamp(entry.live.mtimeMs) : "—",
      },
    });
  }

  const capped = capSectionRows(rows, maxRows);
  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Snapshot Verification Report",
      generatedAt: resolveTimestamp(opts.generatedAt),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "snapshot",
      left: input.snapshotPath ?? input.header?.root,
      right: input.livePath,
      rulesSummary,
    },
    summary: {
      equal: s.unchanged,
      different: s.added + s.deleted + s.modified + s.metadataChanged + s.typeChanged,
      added: s.added,
      removed: s.deleted,
      modified: s.modified + s.metadataChanged + s.typeChanged,
      errors: s.errors,
      extras: {
        totalEntries: s.total,
        metadataChanged: s.metadataChanged,
        typeChanged: s.typeChanged,
        totalBytesChanged: s.totalBytesChanged,
        confidence: s.confidence,
      },
    },
    sections: [
      {
        id: "snapshot-entries",
        title: "Snapshot Drift",
        description: result.summary.truncatedDiffs
          ? "Note: upstream snapshot diff collection reached its collection cap; summary counts remain exact."
          : undefined,
        columns: SNAPSHOT_COLUMNS,
        rows: capped.rows,
        truncated: capped.truncated,
        totalRowsBeforeCap: capped.truncated ? capped.totalRowsBeforeCap : undefined,
        riskLevel: s.errors > 0 ? "high" : undefined,
        collapsible: true,
      },
    ],
  };
}

export const snapshotReportAdapter: ReportAdapter<SnapshotReportInput> = {
  id: "snapshot",
  view: "snapshot",
  build: buildSnapshotReport,
};
