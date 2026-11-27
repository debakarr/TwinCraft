/**
 * Folder comparison report adapter (#25), supporting streaming tree traversal
 * so 100k-entry folder comparisons stay bounded in memory.
 */
import { formatBytes, formatTimestamp } from "@/lib/format";
import {
  COLUMN_DEFINITIONS,
  MISSING_VALUE_PLACEHOLDER,
  getStatusDefinition,
  type ColumnId,
} from "@/lib/folder";
import type {
  EntryStatus,
  FolderCompareOptions,
  FolderCompareResult,
  FolderEntry,
} from "@/types";
import { resolveAppVersion, resolveTimestamp } from "../escape";
import {
  REPORT_VERSION,
  resolveReportOptions,
  type ReportAdapter,
  type ReportColumn,
  type ReportDocument,
  type ReportOptions,
  type ReportRow,
  type ReportSection,
  type ReportStreamDocument,
} from "../types";

export interface FolderReportInput {
  result: FolderCompareResult;
  leftPath?: string;
  rightPath?: string;
  leftName?: string;
  rightName?: string;
  options?: Partial<FolderCompareOptions>;
  /** Visible column IDs from #19; `path` and `status` are always included. */
  visibleColumns?: readonly ColumnId[];
  displayMode?: "tree" | "flat";
  sessionName?: string;
  appVersion?: string;
}

const SAME_STATUSES = new Set<EntryStatus>(["equal", "folder_equal"]);
const ERROR_STATUSES = new Set<EntryStatus>(["error", "folder_error"]);

function shouldIncludeFolderEntry(entry: FolderEntry, opts: ReportOptions): boolean {
  if (opts.include === "all") return true;
  const isSame = SAME_STATUSES.has(entry.status);
  if (opts.include === "same") return isSame;
  // differences
  return !isSame;
}

function buildFolderColumns(visibleColumns?: readonly ColumnId[]): {
  columns: ReportColumn[];
  extraCols: ColumnId[];
} {
  const columns: ReportColumn[] = [
    { id: "path", label: "Path", align: "left" },
    { id: "kind", label: "Kind", align: "left" },
    { id: "status", label: "Status", align: "left" },
    { id: "method", label: "Method", align: "left" },
  ];

  const requested = visibleColumns ?? ["size", "modified"];
  const extraCols: ColumnId[] = [];
  for (const id of requested) {
    if (id === "name" || id === "path" || id === "status") continue;
    const def = COLUMN_DEFINITIONS.find((c) => c.id === id);
    if (!def) continue;
    extraCols.push(id);
    if (id === "extension") {
      columns.push({ id: "extension", label: def.label, align: def.align });
    } else {
      columns.push({ id: `${id}Left`, label: `Left ${def.label}`, align: def.align });
      columns.push({ id: `${id}Right`, label: `Right ${def.label}`, align: def.align });
    }
  }
  return { columns, extraCols };
}

function formatEntryMethod(entry: FolderEntry): string {
  if (entry.detail?.method) return entry.detail.method.toUpperCase();
  if (entry.is_directory) return "DIR";
  return "QUICK";
}

function entryToReportRow(entry: FolderEntry, extraCols: readonly ColumnId[]): ReportRow {
  const cells: ReportRow["cells"] = {
    path: entry.relative_path,
    kind: entry.is_directory ? "dir" : "file",
    status: getStatusDefinition(entry.status).label,
    method: formatEntryMethod(entry),
  };

  for (const colId of extraCols) {
    const def = COLUMN_DEFINITIONS.find((c) => c.id === colId);
    if (!def) continue;
    if (colId === "extension") {
      cells.extension = def.format(def.accessor(entry, "left"), entry, "left");
    } else if (colId === "size") {
      cells.sizeLeft = entry.left_size !== null ? formatBytes(entry.left_size) : MISSING_VALUE_PLACEHOLDER;
      cells.sizeRight = entry.right_size !== null ? formatBytes(entry.right_size) : MISSING_VALUE_PLACEHOLDER;
    } else if (colId === "modified") {
      cells.modifiedLeft =
        entry.left_modified !== null ? formatTimestamp(entry.left_modified) : MISSING_VALUE_PLACEHOLDER;
      cells.modifiedRight =
        entry.right_modified !== null ? formatTimestamp(entry.right_modified) : MISSING_VALUE_PLACEHOLDER;
    } else {
      cells[`${colId}Left`] = def.format(def.accessor(entry, "left"), entry, "left");
      cells[`${colId}Right`] = def.format(def.accessor(entry, "right"), entry, "right");
    }
  }

  return {
    id: entry.relative_path,
    status: entry.status,
    cells,
  };
}

/** Iterative depth-first generator so deep or huge trees never overflow the call stack. */
export function* iterateFolderTree(entries: readonly FolderEntry[]): Generator<FolderEntry> {
  const stack: FolderEntry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    stack.push(entries[i]);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    yield cur;
    if (cur.children && cur.children.length > 0) {
      for (let i = cur.children.length - 1; i >= 0; i--) {
        stack.push(cur.children[i]);
      }
    }
  }
}

function computeFolderTotals(entries: readonly FolderEntry[]): {
  leftBytes: number;
  rightBytes: number;
  errors: ReportRow[];
} {
  let leftBytes = 0;
  let rightBytes = 0;
  const errors: ReportRow[] = [];

  for (const e of iterateFolderTree(entries)) {
    if (!e.is_directory) {
      if (typeof e.left_size === "number" && e.left_size > 0) leftBytes += e.left_size;
      if (typeof e.right_size === "number" && e.right_size > 0) rightBytes += e.right_size;
    }
    if (ERROR_STATUSES.has(e.status) || e.detail?.error) {
      const msg =
        (e.detail?.error ? `${e.detail.error.code}: ${e.detail.error.message}` : undefined) ||
        e.detail?.verdictSummary ||
        "Comparison error";
      errors.push({
        id: `err:${e.relative_path}`,
        status: "error",
        cells: {
          path: e.relative_path,
          status: getStatusDefinition(e.status).label,
          error: msg,
        },
      });
    }
  }

  return { leftBytes, rightBytes, errors };
}

function buildFolderRulesSummary(input: FolderReportInput): string[] {
  const out: string[] = [];
  const o = input.options;
  const method = o?.criteria?.content ?? o?.content ?? (o?.compare_contents ? "binary" : "none");
  out.push(`content: ${method}`);
  if (o?.include_subfolders !== undefined) {
    out.push(`subfolders: ${o.include_subfolders ? "included" : "excluded"}`);
  }
  if (o?.include_hidden !== undefined) {
    out.push(`hidden: ${o.include_hidden ? "included" : "excluded"}`);
  }
  if (o?.file_filter) out.push(`include filter: ${o.file_filter}`);
  if (o?.exclude_filter) out.push(`exclude filter: ${o.exclude_filter}`);
  if (input.displayMode) out.push(`view mode: ${input.displayMode}`);
  return out;
}

export function buildFolderReport(
  input: FolderReportInput,
  optsInput?: Partial<ReportOptions>
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;
  const { result } = input;
  const { columns, extraCols } = buildFolderColumns(input.visibleColumns);
  const totals = computeFolderTotals(result.entries);

  const rows: ReportRow[] = [];
  let totalMatched = 0;
  for (const entry of iterateFolderTree(result.entries)) {
    if (!shouldIncludeFolderEntry(entry, opts)) continue;
    totalMatched++;
    if (rows.length < maxRows) {
      rows.push(entryToReportRow(entry, extraCols));
    }
  }

  const sections: ReportSection[] = [];
  if (totals.errors.length > 0) {
    const cappedErrors = totals.errors.slice(0, maxRows);
    sections.push({
      id: "folder-errors",
      title: "Errors",
      riskLevel: "high",
      columns: [
        { id: "path", label: "Path", align: "left" },
        { id: "status", label: "Status", align: "left" },
        { id: "error", label: "Error", align: "left" },
      ],
      rows: cappedErrors,
      truncated: totals.errors.length > cappedErrors.length,
      totalRowsBeforeCap: totals.errors.length > cappedErrors.length ? totals.errors.length : undefined,
      collapsible: true,
    });
  }

  sections.push({
    id: "folder-entries",
    title: "Entries",
    columns,
    rows,
    truncated: totalMatched > rows.length,
    totalRowsBeforeCap: totalMatched > rows.length ? totalMatched : undefined,
    collapsible: true,
  });

  const stats = result.stats;
  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Folder Comparison Report",
      generatedAt: resolveTimestamp(opts.generatedAt),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "folder",
      left: input.leftPath ?? input.leftName,
      right: input.rightPath ?? input.rightName,
      rulesSummary: buildFolderRulesSummary(input),
    },
    summary: {
      equal: stats.equal,
      different: stats.different + stats.left_only + stats.right_only,
      added: stats.right_only,
      removed: stats.left_only,
      modified: stats.different,
      errors: stats.errors ?? totals.errors.length,
      totalBytesLeft: totals.leftBytes,
      totalBytesRight: totals.rightBytes,
      extras: {
        foldersCompared: stats.folders_compared,
        totalBytesLeftFormatted: formatBytes(totals.leftBytes),
        totalBytesRightFormatted: formatBytes(totals.rightBytes),
      },
    },
    sections,
  };
}

/** Streaming variant yielding section chunks without pre-allocating full row arrays when streamed. */
export function buildFolderReportStream(
  input: FolderReportInput,
  optsInput?: Partial<ReportOptions>
): ReportStreamDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;
  const { result } = input;
  const { columns, extraCols } = buildFolderColumns(input.visibleColumns);
  const totals = computeFolderTotals(result.entries);
  const stats = result.stats;

  async function* generateSections(): AsyncGenerator<ReportSection> {
    if (totals.errors.length > 0) {
      const cappedErrors = totals.errors.slice(0, maxRows);
      yield {
        id: "folder-errors",
        title: "Errors",
        riskLevel: "high",
        columns: [
          { id: "path", label: "Path", align: "left" },
          { id: "status", label: "Status", align: "left" },
          { id: "error", label: "Error", align: "left" },
        ],
        rows: cappedErrors,
        truncated: totals.errors.length > cappedErrors.length,
        totalRowsBeforeCap:
          totals.errors.length > cappedErrors.length ? totals.errors.length : undefined,
        collapsible: true,
      };
    }

    const rows: ReportRow[] = [];
    let totalMatched = 0;
    for (const entry of iterateFolderTree(result.entries)) {
      if (!shouldIncludeFolderEntry(entry, opts)) continue;
      totalMatched++;
      if (rows.length < maxRows) {
        rows.push(entryToReportRow(entry, extraCols));
      }
    }

    yield {
      id: "folder-entries",
      title: "Entries",
      columns,
      rows,
      truncated: totalMatched > rows.length,
      totalRowsBeforeCap: totalMatched > rows.length ? totalMatched : undefined,
      collapsible: true,
    };
  }

  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Folder Comparison Report",
      generatedAt: resolveTimestamp(opts.generatedAt),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "folder",
      left: input.leftPath ?? input.leftName,
      right: input.rightPath ?? input.rightName,
      rulesSummary: buildFolderRulesSummary(input),
    },
    summary: {
      equal: stats.equal,
      different: stats.different + stats.left_only + stats.right_only,
      added: stats.right_only,
      removed: stats.left_only,
      modified: stats.different,
      errors: stats.errors ?? totals.errors.length,
      totalBytesLeft: totals.leftBytes,
      totalBytesRight: totals.rightBytes,
    },
    sections: {
      [Symbol.asyncIterator]: () => generateSections(),
    },
  };
}

export const folderReportAdapter: ReportAdapter<FolderReportInput> = {
  id: "folder",
  view: "folder",
  build: buildFolderReport,
  buildStream: buildFolderReportStream,
};
