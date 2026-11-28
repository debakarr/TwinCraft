import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  isStepMutating,
  parseAndValidateRecipe,
  runRecipe,
  type ExprLiteralValue,
  type Recipe,
  type RecipeLogger,
  type RecipePathResolver,
  type RecipeResult,
  type RecipeValidationResult,
  type StepProgressEvent,
} from "@/lib/automation";
import type { CliRuntime } from "../context";
import { CliError, ExitCode, resolveFailOnExitCode, type ExitCodeValue } from "../exit";
import { decodePictureInNode } from "../pictureNode";

const DEFAULT_LOCK_TTL_MS = 5 * 60 * 1000;
const TRAVERSAL_RE = /(^|[\\/])\.\.([\\/]|$)/;

export interface ValidateRecipeCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
}

export interface RunRecipeCliOptions {
  recipeFile: string;
  dryRun?: boolean;
  yes?: boolean;
  trust?: boolean;
  listSteps?: boolean;
  setVars?: string[];
  lockTtlMs?: number;
}

export interface RunRecipeCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
}

function parseSetOverride(raw: string): { key: string; value: ExprLiteralValue } {
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --set "${raw}". Expected key=value.`
    );
  }
  const key = raw.slice(0, eqIdx).trim();
  const rawVal = raw.slice(eqIdx + 1);
  if (!key) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", `Empty key in --set "${raw}".`);
  }
  if (rawVal === "true") return { key, value: true };
  if (rawVal === "false") return { key, value: false };
  if (rawVal === "null") return { key, value: null };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(rawVal)) {
    const n = Number(rawVal);
    if (Number.isFinite(n)) return { key, value: n };
  }
  return { key, value: rawVal };
}

function resolveRecipePathSafely(
  rawPath: string,
  recipeDir: string,
  allowOutsideRoot: boolean
): string {
  if (!rawPath || rawPath.trim().length === 0) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Recipe path cannot be empty.");
  }
  if (rawPath.includes("\0")) {
    throw new CliError(ExitCode.IO_ERROR, "EACCES", "Path must not contain NUL bytes.", {
      path: rawPath,
    });
  }
  if (path.isAbsolute(rawPath)) {
    if (TRAVERSAL_RE.test(rawPath) && !allowOutsideRoot) {
      throw new CliError(
        ExitCode.IO_ERROR,
        "EACCES",
        `Path "${rawPath}" contains disallowed '..' traversal (set allowOutsideRoot: true to allow).`,
        { path: rawPath }
      );
    }
    return path.resolve(rawPath);
  }
  const resolved = path.resolve(recipeDir, rawPath);
  const rel = path.relative(recipeDir, resolved);
  const escapes = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (escapes && !allowOutsideRoot) {
    throw new CliError(
      ExitCode.IO_ERROR,
      "EACCES",
      `Path "${rawPath}" escapes recipe directory "${recipeDir}" (set allowOutsideRoot: true to allow).`,
      { path: rawPath }
    );
  }
  return resolved;
}

async function readAndValidateRecipeFile(
  filePath: string
): Promise<{
  resolvedFile: string;
  recipeDir: string;
  validation: RecipeValidationResult;
}> {
  const resolvedFile = path.resolve(filePath);
  let rawText: string;
  try {
    rawText = await fsp.readFile(resolvedFile, "utf8");
  } catch (err) {
    const code = (err as { code?: string })?.code ?? "ENOENT";
    throw new CliError(
      ExitCode.IO_ERROR,
      code,
      `Could not read recipe file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, cause: err }
    );
  }
  const validation = parseAndValidateRecipe(rawText, { filePath: resolvedFile });
  return {
    resolvedFile,
    recipeDir: path.dirname(resolvedFile),
    validation,
  };
}

async function acquireRunLock(
  rootHostPath: string,
  runId: string,
  ttlMs: number
): Promise<() => Promise<void>> {
  const realRoot = await fsp.realpath(rootHostPath).catch(() => path.resolve(rootHostPath));
  const st = await fsp.stat(realRoot).catch(() => null);
  const lockBaseDir = st && st.isDirectory() ? realRoot : path.dirname(realRoot);
  const lockDir = path.join(lockBaseDir, ".twincraft");
  const lockFile = path.join(lockDir, "run.lock");
  await fsp.mkdir(lockDir, { recursive: true });

  const tryCreate = async (): Promise<void> => {
    const now = Date.now();
    const payload = JSON.stringify({
      runId,
      pid: process.pid,
      startedAt: now,
      expiresAt: now + ttlMs,
    });
    const fh = await fsp.open(lockFile, "wx");
    try {
      await fh.writeFile(payload, "utf8");
    } finally {
      await fh.close();
    }
  };

  try {
    await tryCreate();
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== "EEXIST") {
      throw new CliError(
        ExitCode.IO_ERROR,
        code ?? "ERR_RUN_LOCK",
        `Could not create run lock "${lockFile}": ${err instanceof Error ? err.message : String(err)}`,
        { path: lockFile, cause: err }
      );
    }
    const existingRaw = await fsp.readFile(lockFile, "utf8").catch(() => "");
    let expired = false;
    let existingRunId = "unknown";
    let existingPid = "unknown";
    try {
      const parsed = JSON.parse(existingRaw) as {
        runId?: string;
        pid?: number;
        expiresAt?: number;
      };
      if (typeof parsed.runId === "string") existingRunId = parsed.runId;
      if (typeof parsed.pid === "number") existingPid = String(parsed.pid);
      if (typeof parsed.expiresAt === "number" && Date.now() >= parsed.expiresAt) {
        expired = true;
      }
    } catch {
      // Corrupt/empty lock file: inspect mtime for stale expiry
      const lockStat = await fsp.stat(lockFile).catch(() => null);
      if (lockStat && Date.now() - lockStat.mtimeMs >= ttlMs) {
        expired = true;
      }
    }

    if (!expired) {
      throw new CliError(
        ExitCode.IO_ERROR,
        "ERR_RUN_LOCKED",
        `Another recipe run (${existingRunId}, pid=${existingPid}) holds "${lockFile}". Retry after it finishes or wait for lock expiry.`,
        { path: lockFile }
      );
    }

    await fsp.unlink(lockFile).catch(() => {});
    try {
      await tryCreate();
    } catch (retryErr) {
      throw new CliError(
        ExitCode.IO_ERROR,
        "ERR_RUN_LOCKED",
        `Concurrent recipe run acquired "${lockFile}" first.`,
        { path: lockFile, cause: retryErr }
      );
    }
  }

  return async () => {
    const raw = await fsp.readFile(lockFile, "utf8").catch(() => "");
    if (!raw || raw.includes(runId)) {
      await fsp.unlink(lockFile).catch(() => {});
    }
  };
}

export async function runValidateRecipeCommand(
  recipeFile: string | undefined,
  runtime: CliRuntime
): Promise<ValidateRecipeCommandResult> {
  if (!recipeFile) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required <recipe-file> for `validate`.");
  }
  const { resolvedFile, validation } = await readAndValidateRecipeFile(recipeFile);

  if (!validation.valid || !validation.recipe) {
    const msg = validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new CliError(ExitCode.PARSE_ERROR, "ERR_INVALID_RECIPE", `Invalid recipe "${recipeFile}": ${msg}`, {
      path: recipeFile,
    });
  }

  for (const w of validation.warnings) runtime.output.warn(w);

  if (!runtime.json && !runtime.quiet) {
    runtime.output.info(
      runtime.output.color.green(`Valid recipe: ${validation.recipe.name}`) +
        ` (version=${validation.recipe.version}, steps=${validation.recipe.steps.length}, mutating=${validation.hasMutatingSteps}, destructive=${validation.hasDestructiveSteps})`
    );
  }

  return {
    exitCode: ExitCode.OK,
    summary: {
      valid: true,
      steps: validation.recipe.steps.length,
      mutating: validation.hasMutatingSteps,
      destructive: validation.hasDestructiveSteps,
      errors: 0,
    },
    result: {
      file: resolvedFile,
      valid: true,
      name: validation.recipe.name,
      version: validation.recipe.version,
      onError: validation.recipe.onError,
      steps: validation.recipe.steps.map((s) => ({
        id: s.id,
        action: s.action,
        dryRun: Boolean(validation.recipe?.dryRun || s.dryRun),
        mutating: isStepMutating(s, Boolean(validation.recipe?.dryRun)),
      })),
    },
    warnings: validation.warnings,
  };
}

export async function runRecipeCommand(
  opts: RunRecipeCliOptions,
  runtime: CliRuntime
): Promise<RunRecipeCommandResult> {
  if (!opts.recipeFile) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required <recipe-file> for `run`.");
  }

  const { resolvedFile, recipeDir, validation } = await readAndValidateRecipeFile(opts.recipeFile);
  if (!validation.valid || !validation.recipe) {
    const msg = validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new CliError(ExitCode.PARSE_ERROR, "ERR_INVALID_RECIPE", `Invalid recipe "${opts.recipeFile}": ${msg}`, {
      path: opts.recipeFile,
    });
  }

  const recipe: Recipe = validation.recipe;
  const effectiveDryRun = Boolean(opts.dryRun || recipe.dryRun);

  if (opts.listSteps) {
    const stepSummaries = recipe.steps.map((s, idx) => ({
      index: idx + 1,
      id: s.id,
      action: s.action,
      dryRun: effectiveDryRun || Boolean(s.dryRun),
      mutating: isStepMutating(s, effectiveDryRun),
      ...(s.when ? { when: s.when } : {}),
    }));
    if (!runtime.json && !runtime.quiet) {
      runtime.output.info(`Recipe "${recipe.name}" (v${recipe.version}) — ${stepSummaries.length} step(s):`);
      for (const s of stepSummaries) {
        runtime.output.info(
          `  ${s.index}. [${s.id}] ${s.action}${s.dryRun ? " (dry-run)" : ""}${s.when ? ` when=${s.when}` : ""}`
        );
      }
    }
    return {
      exitCode: ExitCode.OK,
      summary: { steps: stepSummaries.length, dryRun: effectiveDryRun, listed: true },
      result: {
        mode: "recipe-list",
        file: resolvedFile,
        recipe: recipe.name,
        steps: stepSummaries,
      },
      warnings: validation.warnings,
    };
  }

  const varsOverrides: Record<string, ExprLiteralValue> = {};
  let runDateOverride: string | undefined;
  for (const rawSet of opts.setVars ?? []) {
    const { key, value } = parseSetOverride(rawSet);
    if (key === "run.date" && typeof value === "string") {
      runDateOverride = value;
    } else if (key.startsWith("vars.")) {
      varsOverrides[key.slice(5)] = value;
    } else {
      varsOverrides[key] = value;
    }
  }

  const allowOutsideRoot = Boolean(recipe.allowOutsideRoot);
  const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const lockTtlMs = opts.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;

  const pathResolver: RecipePathResolver = {
    async resolveInput(rawPath, expectedKind) {
      const hostPath = resolveRecipePathSafely(rawPath, recipeDir, allowOutsideRoot);
      const reg = await runtime.nodeProvider.registerRoot(hostPath, expectedKind);
      return {
        fsPath: reg.fsPath,
        displayPath: reg.realPath,
        kind: reg.kind,
        caseSensitive: reg.caseSensitive,
      };
    },
    async resolveOutput(rawPath) {
      const hostPath = resolveRecipePathSafely(rawPath, recipeDir, allowOutsideRoot);
      await fsp.mkdir(path.dirname(hostPath), { recursive: true });
      const outReg = await runtime.nodeProvider.registerOutputTarget(hostPath);
      return {
        fsPath: outReg.targetFsPath,
        displayPath: outReg.resolvedOutputPath,
        parentRootFsPath: outReg.parentRoot.fsPath,
        caseSensitive: outReg.parentRoot.caseSensitive,
      };
    },
    async acquireLock(roots) {
      const target = resolveRecipePathSafely(roots[0], recipeDir, allowOutsideRoot);
      return acquireRunLock(target, runId, lockTtlMs);
    },
  };

  const logger: RecipeLogger = {
    info: (msg) => runtime.output.info(msg),
    warn: (msg) => runtime.output.warn(msg),
    error: (msg) => {
      if (!runtime.json) runtime.output.streams.stderr(`${msg}\n`);
    },
    progress: (ev: StepProgressEvent) => {
      if (runtime.quiet) return;
      if (runtime.json) {
        runtime.output.streams.stderr(`${JSON.stringify(ev)}\n`);
      } else {
        runtime.output.progress(`Recipe [${ev.id}] ${ev.action}: ${ev.status}`);
      }
    },
  };

  const result: RecipeResult = await runRecipe({
    recipe,
    runId,
    startedAt: Date.now(),
    dryRun: effectiveDryRun,
    confirmDestructive: Boolean(opts.yes),
    confirmPermanentDelete: Boolean(opts.yes),
    signal: runtime.signal,
    steps: new Map(),
    logger,
    registry: runtime.registry,
    jobManager: runtime.jobManager,
    pathResolver,
    env: process.env,
    varsOverrides,
    runDateOverride,
    maxEntries: runtime.maxEntries,
    timeoutMs: runtime.timeoutMs,
    decodePicture: decodePictureInNode,
  });

  if (result.status === "cancelled") {
    throw new CliError(ExitCode.CANCELLED, "ECANCELED", `Recipe "${recipe.name}" was cancelled.`);
  }

  if (result.status === "failed" && result.error) {
    if (result.error.code === "ERR_CONFIRMATION_REQUIRED") {
      throw new CliError(ExitCode.USAGE, result.error.code, result.error.message);
    }
    if (result.error.code === "EACCES" || result.error.code === "ERR_SECURITY") {
      throw new CliError(ExitCode.IO_ERROR, result.error.code, result.error.message);
    }
    if (result.error.code === "ERR_MERGE_CONFLICT") {
      throw new CliError(ExitCode.CONFLICT, result.error.code, result.error.message);
    }
    if (result.error.code === "ERR_EXPR_RUNTIME" || result.error.code === "ERR_EXPR_VALIDATION") {
      throw new CliError(ExitCode.PARSE_ERROR, result.error.code, result.error.message);
    }
  }

  const failOn = runtime.failOn ?? recipe.failOn ?? "error";
  const exitCode = resolveFailOnExitCode({
    failOn,
    hasDifferences: result.summary.hasDifferences,
    hasConflicts: result.summary.hasConflicts,
    hasErrors: result.summary.hasErrors,
    conflictExitCode: ExitCode.CONFLICT,
  });

  if (!runtime.json && !runtime.quiet) {
    const c = runtime.output.color;
    const label =
      result.status === "succeeded"
        ? c.green("RECIPE SUCCEEDED")
        : result.status === "partial"
          ? c.yellow("RECIPE PARTIAL")
          : c.red("RECIPE FAILED");
    runtime.output.info(
      `${label}: ${recipe.name} (completed=${result.summary.completed}/${result.summary.totalSteps}, skipped=${result.summary.skipped}, failed=${result.summary.failed}${effectiveDryRun ? ", dry-run" : ""})`
    );
  }

  return {
    exitCode,
    summary: {
      ...result.summary,
      status: result.status,
      dryRun: result.dryRun,
    },
    result: {
      mode: "recipe",
      file: resolvedFile,
      ...result,
    },
    warnings: [...validation.warnings, ...result.warnings],
  };
}
