import {
  saveSnapshotToPath,
  type SaveSnapshotResult,
} from "@/lib/snapshot/capture";
import { verifySnapshot, type VerifySnapshotResult } from "@/lib/snapshot/compare";
import { openSnapshotFromPath } from "@/lib/snapshot/reader";
import type { CliRuntime } from "../context";
import { CliError, ExitCode, resolveFailOnExitCode, type ExitCodeValue } from "../exit";
import { boundArray } from "../output";

export interface SnapshotCreateOptions {
  root: string;
  output: string;
  crc32?: boolean;
  followSymlinks?: boolean;
  emptyDirs?: boolean;
  includeHidden?: boolean;
}

export interface SnapshotVerifyOptions {
  snapshot: string;
  root: string;
  crc32?: boolean;
  followSymlinks?: boolean;
  emptyDirs?: boolean;
  includeHidden?: boolean;
}

export interface SnapshotCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
  truncated?: boolean;
}

export async function runSnapshotCreateCommand(
  opts: SnapshotCreateOptions,
  runtime: CliRuntime
): Promise<SnapshotCommandResult> {
  if (!opts.root) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required <root> for `snapshot create`.");
  }
  if (!opts.output) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required --output <file> for `snapshot create`.");
  }

  const rootReg = await runtime.nodeProvider.registerRoot(opts.root, "dir");
  const outReg = await runtime.nodeProvider.registerOutputTarget(opts.output);

  const saved: SaveSnapshotResult = await saveSnapshotToPath(
    rootReg.fsPath,
    outReg.targetFsPath,
    {
      includeCrc32: Boolean(opts.crc32),
      followSymlinks: Boolean(opts.followSymlinks),
      includeEmptyDirs: Boolean(opts.emptyDirs),
      includeHidden: opts.includeHidden ?? true,
      tool: "twincraft-cli",
      locked: false,
      registry: runtime.registry,
      signal: runtime.signal,
      onProgress: (done, _total, info) => {
        runtime.output.progress(
          `Capturing snapshot: ${done} entries${info?.currentPath ? ` (${info.currentPath})` : ""}`
        );
      },
    }
  );

  const summary = {
    entries: saved.summary.entries,
    files: saved.summary.files,
    dirs: saved.summary.dirs,
    symlinks: saved.summary.symlinks,
    errors: saved.summary.errors,
    totalBytes: saved.summary.totalBytes,
  };

  if (!runtime.json && !runtime.quiet) {
    runtime.output.info(
      `${runtime.output.color.green("SNAPSHOT CREATED")}: ${opts.output} (entries=${saved.summary.entries}, files=${saved.summary.files}, crc32=${Boolean(opts.crc32)}, sha256=${saved.summary.sha256.slice(0, 12)}...)`
    );
  }

  return {
    exitCode: saved.summary.errors > 0 && runtime.failOn === "error" ? ExitCode.IO_ERROR : ExitCode.OK,
    summary,
    result: {
      mode: "snapshot-create",
      outputPath: outReg.resolvedOutputPath,
      header: saved.header,
      footer: saved.footer,
      summary: saved.summary,
    },
    warnings: [],
  };
}

export async function runSnapshotVerifyCommand(
  opts: SnapshotVerifyOptions,
  runtime: CliRuntime
): Promise<SnapshotCommandResult> {
  if (!opts.snapshot) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required <snapshot> for `snapshot verify`.");
  }
  if (!opts.root) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required --root <dir> for `snapshot verify`.");
  }

  const snapReg = await runtime.nodeProvider.registerRoot(opts.snapshot, "file");
  const rootReg = await runtime.nodeProvider.registerRoot(opts.root, "dir");

  const reader = await openSnapshotFromPath(snapReg.fsPath, {
    registry: runtime.registry,
    signal: runtime.signal,
  });

  const verifyContent = opts.crc32 !== undefined ? opts.crc32 : Boolean(reader.header.options.includeCrc32);
  const verified: VerifySnapshotResult = await verifySnapshot(reader, rootReg.fsPath, {
    verifyContent,
    followSymlinks: opts.followSymlinks,
    includeEmptyDirs: opts.emptyDirs,
    includeHidden: opts.includeHidden,
    maxCollectedDiffs: runtime.maxEntries,
    failOnDifference: true,
    registry: runtime.registry,
    signal: runtime.signal,
    onProgress: (p) => {
      runtime.output.progress(`Verifying snapshot: ${p.done} entries`);
    },
  });

  const warnings: string[] = [];
  if (opts.crc32 && !reader.header.options.includeCrc32) {
    warnings.push("Snapshot was created without CRC-32 digests; verification used metadata only.");
  }
  const bounded = boundArray(verified.diffs, runtime.maxEntries);
  if (bounded.truncated || verified.summary.truncatedDiffs) {
    warnings.push(
      `Snapshot diffs truncated to --max-entries=${runtime.maxEntries} (summary counts remain exact).`
    );
  }
  for (const w of warnings) runtime.output.warn(w);

  const exitCode = resolveFailOnExitCode({
    failOn: runtime.failOn ?? "different",
    hasDifferences: verified.drifted,
    hasErrors: verified.summary.errors > 0,
  });

  const summary = {
    equal: verified.summary.unchanged,
    different:
      verified.summary.modified +
      verified.summary.metadataChanged +
      verified.summary.typeChanged,
    added: verified.summary.added,
    removed: verified.summary.deleted,
    errors: verified.summary.errors,
    confidence: verified.summary.confidence,
  };

  if (!runtime.json && !runtime.quiet) {
    const c = runtime.output.color;
    const status = verified.drifted ? c.yellow("DRIFT DETECTED") : c.green("VERIFIED");
    runtime.output.info(
      `Snapshot ${status}: unchanged=${summary.equal} modified=${summary.different} added=${summary.added} removed=${summary.removed} errors=${summary.errors} (${verified.summary.confidence})`
    );
  }

  return {
    exitCode,
    summary,
    result: {
      mode: "snapshot-verify",
      drifted: verified.drifted,
      ok: verified.ok,
      summary: verified.summary,
      diffs: bounded.items,
    },
    warnings,
    ...(bounded.truncated || verified.summary.truncatedDiffs ? { truncated: true } : {}),
  };
}
