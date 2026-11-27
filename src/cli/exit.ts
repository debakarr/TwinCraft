import { InvalidRulePatternError } from "@/lib/compare/rules";
import { isFsError } from "@/lib/fs/errors";
import { isCancelledError } from "@/lib/jobs/protocol";
import { PatchApplyError } from "@/lib/patch/executor";
import { SessionLockedError } from "@/lib/sessions/lock";
import { isSnapshotError } from "@/lib/snapshot/format";

export const ExitCode = {
  OK: 0,
  DIFFERENT: 1,
  USAGE: 2,
  CONFLICT: 3,
  CANCELLED: 4,
  IO_ERROR: 5,
  PARSE_ERROR: 6,
  INTERNAL: 70,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export type FailOnCondition = "same" | "different" | "error" | "conflict";

export const VALID_FAIL_ON_CONDITIONS: ReadonlySet<FailOnCondition> = new Set([
  "same",
  "different",
  "error",
  "conflict",
]);

export function isFailOnCondition(value: unknown): value is FailOnCondition {
  return typeof value === "string" && VALID_FAIL_ON_CONDITIONS.has(value as FailOnCondition);
}

export interface CliStructuredError {
  code: string;
  message: string;
  path?: string;
  stack?: string;
}

export class CliError extends Error {
  readonly exitCode: ExitCodeValue;
  readonly code: string;
  readonly path?: string;
  override readonly cause?: unknown;

  constructor(
    exitCode: ExitCodeValue,
    code: string,
    message: string,
    opts?: { path?: string; cause?: unknown }
  ) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.code = code;
    this.path = opts?.path;
    this.cause = opts?.cause;
  }
}

export function mapErrorToCliError(err: unknown): CliError {
  if (err instanceof CliError) return err;

  if (isCancelledError(err)) {
    return new CliError(ExitCode.CANCELLED, "ECANCELED", err.message || "Operation cancelled.", {
      cause: err,
    });
  }

  if (isFsError(err)) {
    if (err.code === "ECANCELED") {
      return new CliError(ExitCode.CANCELLED, "ECANCELED", err.message || "Operation cancelled.", {
        path: err.path,
        cause: err,
      });
    }
    return new CliError(ExitCode.IO_ERROR, err.code, err.message, {
      path: err.path,
      cause: err,
    });
  }

  if (isSnapshotError(err)) {
    if (err.code === "CANCELED") {
      return new CliError(ExitCode.CANCELLED, "ECANCELED", err.message, { cause: err });
    }
    return new CliError(ExitCode.PARSE_ERROR, err.code, err.message, { cause: err });
  }

  if (err instanceof InvalidRulePatternError) {
    return new CliError(ExitCode.PARSE_ERROR, "ERR_INVALID_RULE", err.message, { cause: err });
  }

  if (err instanceof PatchApplyError) {
    const exitCode =
      err.code === "TARGET_CHANGED" || err.code === "CONFIRMATION_REQUIRED"
        ? ExitCode.CONFLICT
        : ExitCode.IO_ERROR;
    return new CliError(exitCode, err.code, err.message, { cause: err });
  }

  if (err instanceof SessionLockedError) {
    return new CliError(ExitCode.IO_ERROR, err.code, err.message, { cause: err });
  }

  const rec = err as { code?: unknown; name?: unknown; message?: unknown; path?: unknown } | null;
  if (rec?.name === "AbortError" || rec?.code === "ABORT_ERR" || rec?.code === "ERR_ABORTED") {
    return new CliError(ExitCode.CANCELLED, "ECANCELED", "Operation cancelled.", { cause: err });
  }

  if (err instanceof SyntaxError) {
    return new CliError(ExitCode.PARSE_ERROR, "ERR_SYNTAX", err.message, { cause: err });
  }

  if (typeof rec?.code === "string" && /^E[A-Z0-9_]+$/.test(rec.code)) {
    return new CliError(
      ExitCode.IO_ERROR,
      rec.code,
      typeof rec.message === "string" ? rec.message : "I/O error.",
      { path: typeof rec.path === "string" ? rec.path : undefined, cause: err }
    );
  }

  const msg =
    err instanceof Error
      ? err.message || err.name
      : typeof err === "string"
        ? err
        : "Unexpected internal error.";
  return new CliError(ExitCode.INTERNAL, "ERR_INTERNAL", msg, { cause: err });
}

export interface FailOnEvaluationInput {
  failOn: FailOnCondition;
  hasDifferences: boolean;
  hasConflicts?: boolean;
  hasErrors?: boolean;
  conflictExitCode?: ExitCodeValue;
}

/**
 * Resolve final exit code from comparison/operation outcomes and `--fail-on`.
 */
export function resolveFailOnExitCode(input: FailOnEvaluationInput): ExitCodeValue {
  const hasConflicts = Boolean(input.hasConflicts);
  const hasErrors = Boolean(input.hasErrors);
  const hasDifferences = Boolean(input.hasDifferences);

  switch (input.failOn) {
    case "same":
      if (hasErrors) return ExitCode.IO_ERROR;
      return !hasDifferences && !hasConflicts ? ExitCode.DIFFERENT : ExitCode.OK;

    case "conflict":
      if (hasErrors) return ExitCode.IO_ERROR;
      return hasConflicts ? (input.conflictExitCode ?? ExitCode.CONFLICT) : ExitCode.OK;

    case "error":
      return hasErrors ? ExitCode.IO_ERROR : ExitCode.OK;

    case "different":
      if (hasConflicts) return input.conflictExitCode ?? ExitCode.CONFLICT;
      if (hasErrors && !hasDifferences) return ExitCode.IO_ERROR;
      if (hasDifferences) return ExitCode.DIFFERENT;
      return ExitCode.OK;
  }
}

export function formatStructuredError(
  cliErr: CliError,
  verbose: boolean
): CliStructuredError {
  const out: CliStructuredError = {
    code: cliErr.code,
    message: cliErr.message,
    ...(cliErr.path ? { path: cliErr.path } : {}),
  };
  if (verbose) {
    const stack =
      cliErr.cause instanceof Error && cliErr.cause.stack
        ? cliErr.cause.stack
        : cliErr.stack;
    if (stack) out.stack = stack;
  }
  return out;
}
