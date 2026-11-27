import fsp from "node:fs/promises";
import path from "node:path";
import type { ComparisonRules } from "@/lib/compare/rules";
import { joinFsPath, readPathBytes } from "@/lib/fs";
import { startMerge3Job } from "@/lib/jobs/compareJobs";
import {
  applyLineEndings,
  detectMergeEncoding,
  detectMergeLineEnding,
  encodeTextWithEncoding,
  formatConflictMarkers,
} from "@/lib/merge/save";
import { resolveSegment } from "@/lib/merge3";
import type { MergeResult, MergeSegment } from "@/types";
import type { CliRuntime } from "../context";
import { CliError, ExitCode, resolveFailOnExitCode, type ExitCodeValue } from "../exit";
import { boundArray } from "../output";
import { resolveComparisonRules } from "./compare";

export interface MergeCommandOptions {
  left: string;
  base: string;
  right: string;
  output?: string;
  favor?: "left" | "right";
  force?: boolean;
  noBackup?: boolean;
  dryRun?: boolean;
  rulesFile?: string;
  baseRules?: ComparisonRules;
}

export interface MergeCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
  truncated?: boolean;
}

export async function runMergeCommand(
  opts: MergeCommandOptions,
  runtime: CliRuntime
): Promise<MergeCommandResult> {
  if (!opts.output && !opts.dryRun) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      "Missing required --output <path> for `merge` (or pass --dry-run)."
    );
  }

  const rules = await resolveComparisonRules({
    rulesFile: opts.rulesFile,
    baseRules: opts.baseRules,
  });

  const [leftReg, baseReg, rightReg] = await Promise.all([
    runtime.nodeProvider.registerRoot(opts.left, "file"),
    runtime.nodeProvider.registerRoot(opts.base, "file"),
    runtime.nodeProvider.registerRoot(opts.right, "file"),
  ]);

  const handle = startMerge3Job({
    leftKey: leftReg.fsPath,
    baseKey: baseReg.fsPath,
    rightKey: rightReg.fsPath,
    rules,
    timeoutMs: runtime.timeoutMs,
    manager: runtime.jobManager,
    registry: runtime.registry,
    bypassCache: true,
    inline: true,
  });

  const onAbort = () => handle.cancel();
  runtime.signal.addEventListener("abort", onAbort, { once: true });
  handle.onProgress((p) => {
    runtime.output.progress(`Merging (${p.phase}): ${p.done}/${Math.max(1, p.total)}`);
  });

  let mergeResult: MergeResult;
  try {
    mergeResult = await handle.promise;
  } finally {
    runtime.signal.removeEventListener("abort", onAbort);
  }

  const warnings: string[] = [];
  if (mergeResult.degraded) {
    warnings.push("Three-way merge timed out and fell back to coarse prefix/suffix diff.");
  }

  // Apply --favor left|right resolution when specified.
  let autoFavored = 0;
  const finalSegments: MergeSegment[] = mergeResult.segments.map((seg) => {
    if (!seg.resolved && opts.favor) {
      autoFavored += 1;
      return {
        ...seg,
        resolved: true,
        output: resolveSegment(seg, opts.favor),
      };
    }
    return seg;
  });

  const unresolvedCount = finalSegments.filter((s) => !s.resolved).length;
  const totalConflicts = mergeResult.conflict_count;
  const stableCount = finalSegments.filter((s) => s.change_type === "stable").length;
  const resolvedCount = finalSegments.filter((s) => s.change_type !== "stable" && s.resolved).length;

  let wroteOutput = false;
  let backupPath: string | null = null;

  if (unresolvedCount > 0 && !opts.force) {
    warnings.push(
      `Merge has ${unresolvedCount} unresolved conflict(s); output was not written (use --favor or --force).`
    );
  } else if (!opts.dryRun && opts.output) {
    // Assemble final merged text (with conflict markers if --force was specified).
    const outputLines: string[] = [];
    for (const seg of finalSegments) {
      if (seg.resolved) {
        outputLines.push(...seg.output);
      } else {
        outputLines.push(
          ...formatConflictMarkers(seg, {
            left: leftReg.name,
            base: baseReg.name,
            right: rightReg.name,
            includeBase: true,
          })
        );
      }
    }

    const baseBytes = await readPathBytes(baseReg.fsPath, { signal: runtime.signal }, runtime.registry);
    const encoding = detectMergeEncoding(baseBytes);
    const decodedRaw = new TextDecoder("utf-8", { fatal: false }).decode(baseBytes);
    const eol = detectMergeLineEnding(decodedRaw);

    const joined =
      outputLines.join("\n") +
      (mergeResult.trailing_newline && outputLines.length > 0 ? "\n" : "");
    const withEol = applyLineEndings(joined, eol);
    const encoded = encodeTextWithEncoding(withEol, encoding);

    const targetInfo = await runtime.nodeProvider.registerOutputTarget(opts.output);

    if (!opts.noBackup) {
      const existing = await fsp.lstat(targetInfo.resolvedOutputPath).catch(() => null);
      if (existing) {
        if (existing.isSymbolicLink()) {
          // Never write backup or follow symlink outside target directory.
          const real = await fsp.realpath(targetInfo.resolvedOutputPath).catch(() => "");
          if (!real.startsWith(targetInfo.parentRoot.realPath + path.sep) && real !== targetInfo.parentRoot.realPath) {
            throw new CliError(
              ExitCode.IO_ERROR,
              "EACCES",
              `Output symlink "${opts.output}" escapes its parent directory.`,
              { path: opts.output }
            );
          }
        }
        const existingBytes = await readPathBytes(
          targetInfo.targetFsPath,
          { signal: runtime.signal },
          runtime.registry
        );
        const bakName = `${path.basename(targetInfo.resolvedOutputPath)}.bak`;
        const bakFsPath = joinFsPath(targetInfo.parentRoot.fsPath, bakName);
        await runtime.nodeProvider.write(bakFsPath, existingBytes, { signal: runtime.signal });
        backupPath = path.join(targetInfo.parentRoot.realPath, bakName);
      }
    }

    await runtime.nodeProvider.write(targetInfo.targetFsPath, encoded, { signal: runtime.signal });
    wroteOutput = true;
  }

  for (const w of warnings) runtime.output.warn(w);

  const boundedSegs = boundArray(
    finalSegments.map((s, idx) => ({
      index: idx,
      changeType: s.change_type,
      resolved: s.resolved,
      baseRange: [s.base_start, s.base_end],
      leftRange: [s.left_start, s.left_end],
      rightRange: [s.right_start, s.right_end],
      outputLines: s.output.length,
    })),
    runtime.maxEntries
  );

  if (boundedSegs.truncated) {
    warnings.push(
      `Merge segments truncated from ${boundedSegs.total} to --max-entries=${runtime.maxEntries}.`
    );
  }

  const exitCode = resolveFailOnExitCode({
    failOn: runtime.failOn ?? "conflict",
    hasDifferences: resolvedCount > 0 || unresolvedCount > 0,
    hasConflicts: unresolvedCount > 0,
    conflictExitCode: ExitCode.CONFLICT,
  });

  const summary = {
    equal: stableCount,
    different: resolvedCount,
    added: 0,
    removed: 0,
    conflicts: unresolvedCount,
    totalConflicts,
    favored: autoFavored,
    wroteOutput,
    errors: 0,
  };

  if (!runtime.json && !runtime.quiet) {
    const c = runtime.output.color;
    const status =
      unresolvedCount > 0
        ? c.red(`CONFLICTS (${unresolvedCount})`)
        : c.green("MERGED");
    runtime.output.info(
      `Merge ${status}: stable=${stableCount} resolved=${resolvedCount} conflicts=${unresolvedCount} wrote=${wroteOutput}`
    );
  }

  return {
    exitCode,
    summary,
    result: {
      mode: "merge",
      outputPath: opts.output ?? null,
      wroteOutput,
      dryRun: Boolean(opts.dryRun),
      backupPath,
      degraded: Boolean(mergeResult.degraded),
      segments: boundedSegs.items,
      totalEntries: boundedSegs.total,
    },
    warnings,
    ...(boundedSegs.truncated ? { truncated: true } : {}),
  };
}
