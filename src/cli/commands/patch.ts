import { readPathText } from "@/lib/fs";
import {
  commitPatchPlan,
  defaultStrip,
  parsePatch,
  planPatchApply,
  type PatchApplyPlan,
  type PatchCommitSummary,
} from "@/lib/patch";
import type { CliRuntime } from "../context";
import { CliError, ExitCode, resolveFailOnExitCode, type ExitCodeValue } from "../exit";
import { boundArray } from "../output";

export interface PatchCommandOptions {
  patchFile: string;
  root: string;
  strip?: number;
  offset?: number;
  fuzz?: boolean;
  reverse?: boolean;
  dryRun?: boolean;
  keepGoing?: boolean;
  applyRenames?: boolean;
}

export interface PatchCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
  truncated?: boolean;
}

export async function runPatchCommand(
  opts: PatchCommandOptions,
  runtime: CliRuntime
): Promise<PatchCommandResult> {
  if (!opts.patchFile) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required <patch-file> argument.");
  }
  if (!opts.root) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required --root <dir> option for `patch`.");
  }

  const patchReg = await runtime.nodeProvider.registerRoot(opts.patchFile, "file");
  const rootReg = await runtime.nodeProvider.registerRoot(opts.root, "dir");

  const patchText = await readPathText(patchReg.fsPath, { signal: runtime.signal }, runtime.registry);
  const patchSet = parsePatch(patchText);

  const allDiags = [...patchSet.errors, ...patchSet.files.flatMap((f) => f.errors)];
  const errorDiags = allDiags.filter((d) => d.severity === "error");
  if (patchSet.files.length === 0 || errorDiags.length > 0) {
    const detail = errorDiags[0]?.message ?? "No valid patch hunks found in patch file.";
    throw new CliError(ExitCode.PARSE_ERROR, "ERR_INVALID_PATCH", detail, {
      path: opts.patchFile,
    });
  }

  const strip = opts.strip !== undefined ? opts.strip : defaultStrip(patchSet);
  const plan: PatchApplyPlan = await planPatchApply(
    patchSet,
    rootReg.fsPath,
    {
      strip,
      offset: opts.offset,
      fuzzWhitespace: Boolean(opts.fuzz),
      reverse: Boolean(opts.reverse),
      keepGoing: opts.keepGoing !== false,
      applyRenames: Boolean(opts.applyRenames),
      signal: runtime.signal,
    },
    runtime.registry
  );

  const securityErrors = plan.files.filter((f) => f.status === "security-error");
  if (securityErrors.length > 0) {
    throw new CliError(
      ExitCode.IO_ERROR,
      "EACCES",
      securityErrors[0].error || "Patch target escapes authorized --root directory.",
      { path: securityErrors[0].resolvedPath ?? undefined }
    );
  }

  const warnings: string[] = [];
  for (const d of allDiags) {
    if (d.severity === "warning") warnings.push(d.message);
  }

  let commitSummary: PatchCommitSummary | null = null;
  if (!opts.dryRun) {
    commitSummary = await commitPatchPlan(
      plan,
      {
        locked: false,
        confirmCreate: true,
        confirmDelete: true,
        signal: runtime.signal,
      },
      runtime.registry
    );
  }

  const hunksRejected = commitSummary ? commitSummary.stats.hunksRejected : plan.stats.hunksRejected;
  const hunksApplied = commitSummary ? commitSummary.stats.hunksApplied : plan.stats.hunksApplied;
  const hunksAlreadyApplied = commitSummary
    ? commitSummary.stats.hunksAlreadyApplied
    : plan.stats.hunksAlreadyApplied;
  const fileErrors = plan.stats.errors + plan.stats.rejected;

  if (hunksRejected > 0) {
    warnings.push(`${hunksRejected} hunk(s) were rejected.`);
  }

  for (const w of warnings) runtime.output.warn(w);

  const fileEntries = plan.files.map((f) => ({
    fileIndex: f.fileIndex,
    action: f.action,
    status: f.status,
    path: f.resolvedPath ?? f.file.newPath ?? f.file.oldPath,
    hunksApplied: f.applyResult?.stats.applied ?? 0,
    hunksOffset: f.applyResult?.stats.offset ?? 0,
    hunksRejected: f.applyResult?.stats.rejected ?? 0,
    ...(f.error ? { error: f.error } : {}),
  }));

  const bounded = boundArray(fileEntries, runtime.maxEntries);
  if (bounded.truncated) {
    warnings.push(
      `Patch file entries truncated from ${bounded.total} to --max-entries=${runtime.maxEntries}.`
    );
  }

  const hasRejected = hunksRejected > 0 || plan.stats.rejected > 0 || plan.stats.partial > 0;
  const exitCode = resolveFailOnExitCode({
    failOn: runtime.failOn ?? "conflict",
    hasDifferences: hunksApplied > 0,
    hasConflicts: hasRejected,
    hasErrors: plan.stats.errors > 0,
    conflictExitCode: ExitCode.CONFLICT,
  });

  const summary = {
    equal: hunksAlreadyApplied,
    different: hunksApplied,
    added: commitSummary ? commitSummary.stats.filesCreated : plan.filesToCreate.length,
    removed: commitSummary ? commitSummary.stats.filesDeleted : plan.filesToDelete.length,
    rejected: hunksRejected,
    errors: fileErrors,
    dryRun: Boolean(opts.dryRun),
  };

  if (!runtime.json && !runtime.quiet) {
    const c = runtime.output.color;
    const prefix = opts.dryRun ? c.cyan("PATCH DRY-RUN") : hasRejected ? c.yellow("PATCH PARTIAL") : c.green("PATCH APPLIED");
    runtime.output.info(
      `${prefix}: files=${plan.stats.totalFiles} applied=${hunksApplied} offset=${plan.stats.hunksOffset} rejected=${hunksRejected} alreadyApplied=${hunksAlreadyApplied}`
    );
  }

  return {
    exitCode,
    summary,
    result: {
      mode: "patch",
      dryRun: Boolean(opts.dryRun),
      strip,
      stats: commitSummary ? commitSummary.stats : plan.stats,
      commit: commitSummary,
      rejects: plan.combinedRejects?.text ?? null,
      files: bounded.items,
      totalEntries: bounded.total,
    },
    warnings,
    ...(bounded.truncated ? { truncated: true } : {}),
  };
}
