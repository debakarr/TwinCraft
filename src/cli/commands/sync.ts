import type { ComparisonRules } from "@/lib/compare/rules";
import {
  executeOperations,
  type FolderOperation,
} from "@/lib/folder/operations";
import { compareFolders } from "@/lib/folderOps";
import { joinFsPath } from "@/lib/fs";
import type { FolderEntry } from "@/types";
import type { CliRuntime } from "../context";
import { CliError, ExitCode, resolveFailOnExitCode, type ExitCodeValue } from "../exit";
import { boundArray } from "../output";
import {
  buildFolderOptions,
  resolveComparisonRules,
  type ContentOption,
  type QuickOption,
} from "./compare";

export type SyncModePreset =
  | "update-left"
  | "update-right"
  | "update-both"
  | "mirror-left"
  | "mirror-right";

export const VALID_SYNC_MODES: ReadonlySet<SyncModePreset> = new Set([
  "update-left",
  "update-right",
  "update-both",
  "mirror-left",
  "mirror-right",
]);

export function isSyncModePreset(value: unknown): value is SyncModePreset {
  return typeof value === "string" && VALID_SYNC_MODES.has(value as SyncModePreset);
}

export interface SyncCommandOptions {
  left: string;
  right: string;
  mode: SyncModePreset;
  dryRun?: boolean;
  yes?: boolean;
  deleteToTrash?: boolean;
  verify?: boolean;
  rulesFile?: string;
  baseRules?: ComparisonRules;
  ignore?: string[];
  exclude?: string[];
  quick?: QuickOption;
  content?: ContentOption;
  ignoreWhitespace?: boolean;
  ignoreCase?: boolean;
  ignoreBlankLines?: boolean;
  ignoreComments?: boolean;
  recursive?: boolean;
}

export interface SyncPlanEntry {
  action: "copy-lr" | "copy-rl" | "delete-left" | "delete-right" | "conflict" | "skip";
  relativePath: string;
  status: string;
  reason?: string;
}

export interface SyncCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
  truncated?: boolean;
}

function collectLeafEntries(entries: FolderEntry[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  const walk = (list: FolderEntry[]) => {
    for (const e of list) {
      if (!e.is_directory) {
        out.push(e);
      }
      if (e.children.length > 0) {
        walk(e.children);
      }
    }
  };
  walk(entries);
  return out;
}

function classifySyncEntry(
  entry: FolderEntry,
  mode: SyncModePreset
): SyncPlanEntry["action"] {
  const st = entry.status;
  if (st === "equal" || st === "link" || st === "unknown" || st === "error") {
    return "skip";
  }

  switch (mode) {
    case "update-right":
      if (st === "right_only") return "skip";
      if (st === "right_newer") return "conflict";
      return "copy-lr";

    case "update-left":
      if (st === "left_only") return "skip";
      if (st === "left_newer") return "conflict";
      return "copy-rl";

    case "update-both":
      if (st === "left_only" || st === "left_newer") return "copy-lr";
      if (st === "right_only" || st === "right_newer") return "copy-rl";
      return "conflict";

    case "mirror-right":
      if (st === "right_only") return "delete-right";
      return "copy-lr";

    case "mirror-left":
      if (st === "left_only") return "delete-left";
      return "copy-rl";
  }
}

export async function runSyncCommand(
  opts: SyncCommandOptions,
  runtime: CliRuntime
): Promise<SyncCommandResult> {
  if (!isSyncModePreset(opts.mode)) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid sync mode "${String(opts.mode)}". Expected one of: update-left, update-right, update-both, mirror-left, mirror-right.`
    );
  }

  const rules = await resolveComparisonRules(opts);
  const leftReg = await runtime.nodeProvider.registerRoot(opts.left, "dir");
  const rightReg = await runtime.nodeProvider.registerRoot(opts.right, "dir");

  const folderOpts = buildFolderOptions({
    rules,
    ignore: opts.ignore,
    exclude: opts.exclude,
    quick: opts.quick,
    content: opts.content,
    ignoreCase: opts.ignoreCase,
    recursive: opts.recursive,
  });

  const scan = await compareFolders(leftReg.fsPath, rightReg.fsPath, folderOpts, {
    registry: runtime.registry,
    signal: runtime.signal,
    bypassCache: true,
  });

  const leaves = collectLeafEntries(scan.entries);
  const planItems: SyncPlanEntry[] = [];
  const operations: FolderOperation[] = [];
  let plannedCopy = 0;
  let plannedDelete = 0;
  let conflicts = 0;
  let scanErrors = 0;
  let hasOverwriteOrDelete = false;

  for (const entry of leaves) {
    if (entry.status === "error") {
      scanErrors += 1;
      planItems.push({
        action: "skip",
        relativePath: entry.relative_path,
        status: entry.status,
        reason: entry.detail?.error?.message ?? "Scan error",
      });
      continue;
    }

    const action = classifySyncEntry(entry, opts.mode);
    if (action === "skip") continue;

    planItems.push({
      action,
      relativePath: entry.relative_path,
      status: entry.status,
    });

    const leftPath = joinFsPath(leftReg.fsPath, entry.left_path ?? entry.relative_path);
    const rightPath = joinFsPath(rightReg.fsPath, entry.right_path ?? entry.relative_path);

    if (action === "copy-lr") {
      plannedCopy += 1;
      if (entry.status !== "left_only") hasOverwriteOrDelete = true;
      operations.push({
        kind: "copy",
        from: leftPath,
        to: joinFsPath(rightReg.fsPath, entry.relative_path),
        overwrite: "replace",
      });
    } else if (action === "copy-rl") {
      plannedCopy += 1;
      if (entry.status !== "right_only") hasOverwriteOrDelete = true;
      operations.push({
        kind: "copy",
        from: rightPath,
        to: joinFsPath(leftReg.fsPath, entry.relative_path),
        overwrite: "replace",
      });
    } else if (action === "delete-right") {
      plannedDelete += 1;
      hasOverwriteOrDelete = true;
      operations.push({
        kind: "delete",
        path: rightPath,
        recursive: false,
        toTrash: Boolean(opts.deleteToTrash),
      });
    } else if (action === "delete-left") {
      plannedDelete += 1;
      hasOverwriteOrDelete = true;
      operations.push({
        kind: "delete",
        path: leftPath,
        recursive: false,
        toTrash: Boolean(opts.deleteToTrash),
      });
    } else if (action === "conflict") {
      conflicts += 1;
    }
  }

  const warnings: string[] = [];

  if (!opts.dryRun && hasOverwriteOrDelete && !opts.yes) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_CONFIRMATION_REQUIRED",
      "Destructive sync actions (overwrite or delete) require --yes in headless CLI mode (or use --dry-run to preview)."
    );
  }

  let copied = 0;
  let deleted = 0;
  let opErrors = 0;
  let bytesTransferred = 0;
  const operationErrors: Array<{ operation: string; message: string }> = [];

  if (!opts.dryRun && operations.length > 0) {
    const caseSensitive = leftReg.caseSensitive && rightReg.caseSensitive;
    const execResult = await executeOperations(operations, {
      roots: [leftReg.fsPath, rightReg.fsPath],
      caseSensitive,
      locked: false,
      registry: runtime.registry,
      signal: runtime.signal,
      trashMode: "local",
      confirmPermanentDelete: Boolean(opts.yes && !opts.deleteToTrash),
      onProgress: (p) => {
        runtime.output.progress(
          `Syncing (${p.completedOps}/${p.totalOps}): ${p.currentPath}`
        );
      },
    });

    if (execResult.cancelled) {
      throw new CliError(ExitCode.CANCELLED, "ECANCELED", "Sync was cancelled.");
    }

    bytesTransferred = execResult.summary.bytesTransferred;
    for (const res of execResult.results) {
      if (res.status === "done") {
        if (res.operation.kind === "copy") copied += 1;
        else if (res.operation.kind === "delete") deleted += 1;
      } else if (res.status === "failed") {
        opErrors += 1;
        operationErrors.push({
          operation: `${res.operation.kind}`,
          message: res.error?.message ?? "Operation failed",
        });
      }
    }
  }

  let verifyDrift = 0;
  if (opts.verify && !opts.dryRun && opErrors === 0) {
    const postScan = await compareFolders(leftReg.fsPath, rightReg.fsPath, folderOpts, {
      registry: runtime.registry,
      signal: runtime.signal,
      bypassCache: true,
    });
    for (const entry of collectLeafEntries(postScan.entries)) {
      const action = classifySyncEntry(entry, opts.mode);
      if (action !== "skip" && action !== "conflict") {
        verifyDrift += 1;
      }
    }
    if (verifyDrift > 0) {
      warnings.push(`Post-sync verification detected ${verifyDrift} remaining difference(s).`);
    }
  }

  for (const w of warnings) runtime.output.warn(w);

  const totalErrors = scanErrors + opErrors;
  const boundedPlan = boundArray(planItems, runtime.maxEntries);
  if (boundedPlan.truncated) {
    warnings.push(
      `Sync plan entries truncated from ${boundedPlan.total} to --max-entries=${runtime.maxEntries}.`
    );
  }

  let exitCode: ExitCodeValue;
  if (conflicts > 0 && (!runtime.failOn || runtime.failOn === "conflict" || runtime.failOn === "different")) {
    exitCode = ExitCode.CONFLICT;
  } else if (totalErrors > 0) {
    exitCode = ExitCode.IO_ERROR;
  } else if (opts.dryRun) {
    exitCode = resolveFailOnExitCode({
      failOn: runtime.failOn ?? "different",
      hasDifferences: plannedCopy + plannedDelete > 0,
      hasConflicts: conflicts > 0,
      hasErrors: totalErrors > 0,
    });
  } else if (verifyDrift > 0) {
    exitCode = ExitCode.DIFFERENT;
  } else {
    exitCode = resolveFailOnExitCode({
      failOn: runtime.failOn ?? "conflict",
      hasDifferences: false,
      hasConflicts: conflicts > 0,
      hasErrors: totalErrors > 0,
    });
  }

  const summary = {
    equal: scan.stats.equal,
    different: plannedCopy,
    added: opts.dryRun ? plannedCopy : copied,
    removed: opts.dryRun ? plannedDelete : deleted,
    conflicts,
    errors: totalErrors,
    bytesTransferred,
    dryRun: Boolean(opts.dryRun),
    verified: Boolean(opts.verify && !opts.dryRun),
  };

  if (!runtime.json && !runtime.quiet) {
    const c = runtime.output.color;
    const prefix = opts.dryRun ? c.cyan("SYNC DRY-RUN") : c.green("SYNC");
    runtime.output.info(
      `${prefix} (${opts.mode}): copy=${opts.dryRun ? plannedCopy : copied} delete=${opts.dryRun ? plannedDelete : deleted} conflicts=${conflicts} errors=${totalErrors}`
    );
  }

  return {
    exitCode,
    summary,
    result: {
      mode: "sync",
      preset: opts.mode,
      dryRun: Boolean(opts.dryRun),
      deleteToTrash: Boolean(opts.deleteToTrash),
      verified: Boolean(opts.verify && !opts.dryRun),
      verifyDrift,
      planned: { copy: plannedCopy, delete: plannedDelete, conflicts },
      executed: { copied, deleted, bytesTransferred, errors: operationErrors },
      items: boundedPlan.items,
      totalEntries: boundedPlan.total,
    },
    warnings,
    ...(boundedPlan.truncated ? { truncated: true } : {}),
  };
}
