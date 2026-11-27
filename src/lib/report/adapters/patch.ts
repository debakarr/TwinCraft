/**
 * Patch view report adapter (#25).
 */
import type { PatchApplyPlan, PatchCommitSummary } from "@/lib/patch/executor";
import type { PatchFile, PatchSet } from "@/lib/patch/parse";
import {
  capSectionBlocks,
  capSectionRows,
  resolveAppVersion,
  resolveTimestamp,
} from "../escape";
import {
  REPORT_VERSION,
  resolveReportOptions,
  type ReportAdapter,
  type ReportBlock,
  type ReportColumn,
  type ReportDocument,
  type ReportOptions,
  type ReportRow,
  type ReportSection,
  type ReportTextLine,
} from "../types";

export interface PatchReportInput {
  patchSet: PatchSet;
  plan?: PatchApplyPlan | null;
  commitSummary?: PatchCommitSummary | null;
  leftPath?: string; // target folder
  rightPath?: string; // patch file
  strip?: number;
  sessionName?: string;
  appVersion?: string;
}

const PATCH_FILE_COLUMNS: ReportColumn[] = [
  { id: "path", label: "File Path", align: "left" },
  { id: "action", label: "Action", align: "left" },
  { id: "status", label: "Apply Status", align: "left" },
  { id: "hunks", label: "Hunks", align: "right" },
  { id: "added", label: "+Lines", align: "right" },
  { id: "removed", label: "-Lines", align: "right" },
  { id: "note", label: "Details", align: "left" },
];

function countFileChanges(f: PatchFile): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of f.hunks) {
    for (const l of h.lines) {
      if (l.kind === "add") added++;
      else if (l.kind === "remove") removed++;
    }
  }
  return { added, removed };
}

export function buildPatchReport(
  input: PatchReportInput,
  optsInput?: Partial<ReportOptions>
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;
  const { patchSet, plan, commitSummary } = input;

  let totalAdded = 0;
  let totalRemoved = 0;
  let totalHunks = 0;
  const fileRows: ReportRow[] = [];
  const hunkBlocks: ReportBlock[] = [];

  for (let i = 0; i < patchSet.files.length; i++) {
    const pf = patchSet.files[i];
    const fp = plan?.files[i];
    const counts = countFileChanges(pf);
    totalAdded += counts.added;
    totalRemoved += counts.removed;
    totalHunks += pf.hunks.length;

    const displayPath = fp?.resolvedPath ?? pf.newPath ?? pf.oldPath ?? "(unnamed)";
    const action =
      fp?.action ??
      (pf.meta.isNew
        ? "create"
        : pf.meta.isDeleted
          ? "delete"
          : pf.meta.isRename
            ? "rename"
            : pf.meta.isBinary
              ? "binary"
              : "modify");
    const applyStatus = fp?.status ?? "parsed";

    const rowStatus =
      applyStatus === "rejected" || applyStatus === "security-error" || applyStatus === "error"
        ? "error"
        : action === "create"
          ? "added"
          : action === "delete"
            ? "removed"
            : "modified";

    fileRows.push({
      id: `patch-file-${i}`,
      status: rowStatus,
      cells: {
        path: displayPath,
        action,
        status: applyStatus,
        hunks: pf.hunks.length,
        added: counts.added,
        removed: counts.removed,
        note: fp?.error ?? (pf.errors.map((e) => e.message).join("; ") || ""),
      },
    });

    if (opts.include !== "same") {
      const lines: ReportTextLine[] = [];
      for (let hi = 0; hi < pf.hunks.length; hi++) {
        const h = pf.hunks[hi];
        const hr = fp?.applyResult?.hunks[hi];
        const statusTag = hr ? ` [${hr.status}${hr.offset ? ` offset=${hr.offset}` : ""}]` : "";
        lines.push({
          leftNum: null,
          rightNum: null,
          marker: " ",
          text: `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@${h.heading ? ` ${h.heading}` : ""}${statusTag}`,
          status: "hunk",
        });

        let oldNo = h.oldStart;
        let newNo = h.newStart;
        for (const l of h.lines) {
          if (l.kind === "context") {
            lines.push({
              leftNum: oldNo++,
              rightNum: newNo++,
              marker: " ",
              text: l.text,
              status: "context",
            });
          } else if (l.kind === "remove") {
            lines.push({
              leftNum: oldNo++,
              rightNum: null,
              marker: "-",
              text: l.text,
              status: "removed",
            });
          } else {
            lines.push({
              leftNum: null,
              rightNum: newNo++,
              marker: "+",
              text: l.text,
              status: "added",
            });
          }
        }
      }
      if (lines.length > 0) {
        hunkBlocks.push({
          id: `patch-hunks-${i}`,
          title: displayPath,
          kind: "text-unified",
          lines,
        });
      }
    }
  }

  const rulesSummary: string[] = [];
  if (input.strip !== undefined) rulesSummary.push(`strip: -p${input.strip}`);
  else if (plan) rulesSummary.push(`strip: -p${plan.strip}`);
  if (plan?.applyOptions.reverse) rulesSummary.push("reverse: yes");
  if (plan?.applyOptions.fuzzWhitespace) rulesSummary.push("fuzz whitespace: yes");
  if (commitSummary) {
    rulesSummary.push(
      `committed: ${commitSummary.stats.filesModified + commitSummary.stats.filesCreated + commitSummary.stats.filesDeleted} file(s)`
    );
  }

  const cappedFiles = capSectionRows(fileRows, maxRows);
  const cappedBlocks = capSectionBlocks(hunkBlocks, maxRows);

  const sections: ReportSection[] = [
    {
      id: "patch-files",
      title: "Patched Files",
      columns: PATCH_FILE_COLUMNS,
      rows: cappedFiles.rows,
      truncated: cappedFiles.truncated,
      totalRowsBeforeCap: cappedFiles.truncated ? cappedFiles.totalRowsBeforeCap : undefined,
      riskLevel: (plan?.stats.errors ?? 0) + (plan?.stats.rejected ?? 0) > 0 ? "warning" : undefined,
      collapsible: true,
    },
  ];

  if (cappedBlocks.blocks.length > 0) {
    sections.push({
      id: "patch-hunks",
      title: "Patch Hunks",
      blocks: cappedBlocks.blocks,
      truncated: cappedBlocks.truncated,
      totalRowsBeforeCap: cappedBlocks.truncated ? cappedBlocks.totalLinesBeforeCap : undefined,
      collapsible: true,
    });
  }

  if (patchSet.errors.length > 0) {
    sections.push({
      id: "patch-diagnostics",
      title: "Parse Diagnostics",
      riskLevel: "high",
      blocks: [
        {
          kind: "notice",
          text: patchSet.errors
            .map((e) => `${e.severity.toUpperCase()}${e.line ? ` (line ${e.line})` : ""}: ${e.message}`)
            .join("\n"),
        },
      ],
    });
  }

  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Patch Report",
      generatedAt: resolveTimestamp(opts.generatedAt),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "patch",
      left: input.leftPath,
      right: input.rightPath,
      rulesSummary: rulesSummary.length > 0 ? rulesSummary : ["unified patch"],
    },
    summary: {
      equal: plan?.stats.alreadyApplied ?? 0,
      different: patchSet.files.length,
      added: totalAdded,
      removed: totalRemoved,
      modified: totalHunks,
      errors: (plan?.stats.errors ?? 0) + (plan?.stats.rejected ?? 0) + patchSet.errors.length,
      extras: {
        filesCount: patchSet.files.length,
        totalHunks,
        ...(plan
          ? {
              hunksApplied: plan.stats.hunksApplied,
              hunksOffset: plan.stats.hunksOffset,
              hunksRejected: plan.stats.hunksRejected,
            }
          : {}),
      },
    },
    sections,
  };
}

export const patchReportAdapter: ReportAdapter<PatchReportInput> = {
  id: "patch",
  view: "patch",
  build: buildPatchReport,
};
