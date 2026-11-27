/**
 * Three-way folder merge report adapter (#25).
 */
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

export type FolderMergeEntryStatus =
  | "equal"
  | "added"
  | "deleted"
  | "modified"
  | "metadata-changed"
  | "conflict"
  | "error";

export interface FolderMergeReportEntry {
  path: string;
  status: FolderMergeEntryStatus;
  resolution?: string;
  details?: string;
  error?: string;
}

export interface FolderMergeReportInput {
  entries: readonly FolderMergeReportEntry[];
  leftPath?: string;
  basePath?: string;
  rightPath?: string;
  outputPath?: string;
  rulesSummary?: string[];
  sessionName?: string;
  appVersion?: string;
}

const FOLDER_MERGE_COLUMNS: ReportColumn[] = [
  { id: "path", label: "Path", align: "left" },
  { id: "status", label: "Status", align: "left" },
  { id: "resolution", label: "Resolution", align: "left" },
  { id: "details", label: "Details", align: "left" },
];

export function buildFolderMergeReport(
  input: FolderMergeReportInput,
  optsInput?: Partial<ReportOptions>
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;

  let equal = 0;
  let added = 0;
  let removed = 0;
  let modified = 0;
  let errors = 0;
  let conflicts = 0;

  const conflictRows: ReportRow[] = [];
  const allRows: ReportRow[] = [];

  for (const e of input.entries) {
    if (e.status === "equal") equal++;
    else if (e.status === "added") added++;
    else if (e.status === "deleted") removed++;
    else if (e.status === "modified" || e.status === "metadata-changed") modified++;
    else if (e.status === "conflict") conflicts++;
    else if (e.status === "error") errors++;

    const row: ReportRow = {
      id: `fm:${e.path}`,
      status: e.status === "deleted" ? "removed" : e.status,
      cells: {
        path: e.path,
        status: e.status,
        resolution: e.resolution ?? (e.status === "conflict" ? "unresolved" : "—"),
        details: e.error ?? e.details ?? "",
      },
    };

    if (e.status === "conflict") conflictRows.push(row);

    const isSame = e.status === "equal";
    if (opts.include === "all" || (opts.include === "same" && isSame) || (opts.include === "differences" && !isSame)) {
      allRows.push(row);
    }
  }

  const sections: ReportSection[] = [];
  if (conflictRows.length > 0 && opts.include !== "same") {
    const cappedC = capSectionRows(conflictRows, maxRows);
    sections.push({
      id: "folder-merge-conflicts",
      title: "Conflicts",
      riskLevel: "high",
      columns: FOLDER_MERGE_COLUMNS,
      rows: cappedC.rows,
      truncated: cappedC.truncated,
      totalRowsBeforeCap: cappedC.truncated ? cappedC.totalRowsBeforeCap : undefined,
      collapsible: true,
    });
  }

  const cappedEntries = capSectionRows(allRows, maxRows);
  sections.push({
    id: "folder-merge-entries",
    title: "Folder Merge Entries",
    columns: FOLDER_MERGE_COLUMNS,
    rows: cappedEntries.rows,
    truncated: cappedEntries.truncated,
    totalRowsBeforeCap: cappedEntries.truncated ? cappedEntries.totalRowsBeforeCap : undefined,
    collapsible: true,
  });

  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Folder Merge Report",
      generatedAt: resolveTimestamp(opts.generatedAt),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "folder-merge",
      left: input.leftPath,
      base: input.basePath,
      right: input.rightPath,
      output: input.outputPath,
      rulesSummary: input.rulesSummary ?? ["three-way folder merge"],
    },
    summary: {
      equal,
      different: added + removed + modified + conflicts,
      added,
      removed,
      modified,
      errors,
      conflicts,
    },
    sections,
  };
}

export const folderMergeReportAdapter: ReportAdapter<FolderMergeReportInput> = {
  id: "folder-merge",
  view: "folder-merge",
  build: buildFolderMergeReport,
};
