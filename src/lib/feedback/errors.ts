/**
 * Typed error taxonomy and normalization (`toAppError`) (#35).
 *
 * Maps provider, worker, filesystem, parse, permission, session, and quota
 * errors to stable codes, actionable user-facing message keys, retryability,
 * and recovery hints. Never exposes raw stack traces as the primary message.
 */

import { isFsError } from "@/lib/fs/errors";
import { isCancelledError, isJobTimeoutError, isWorkerCrashedError } from "@/lib/jobs/protocol";
import { WritePermissionDeniedError } from "@/lib/permissions";
import { isQuotaExceededError } from "@/lib/sessions/persistence";
import { tf } from "./i18n";
import { redactText } from "./redact";
import type {
  AppError,
  AppEventInput,
  ErrorContext,
  ErrorKind,
  EventAction,
  EventCategory,
  EventSeverity,
  RecoveryKind,
} from "./types";

class AppErrorImpl extends Error implements AppError {
  readonly kind: ErrorKind;
  readonly code: string;
  readonly messageKey: string;
  readonly values?: Record<string, unknown>;
  readonly retryable: boolean;
  readonly recovery?: RecoveryKind[];
  readonly detail?: string;
  override readonly cause?: unknown;

  constructor(params: {
    kind: ErrorKind;
    code: string;
    messageKey: string;
    values?: Record<string, unknown>;
    retryable: boolean;
    recovery?: RecoveryKind[];
    detail?: string;
    cause?: unknown;
    message?: string;
  }) {
    const resolvedMessage =
      params.message ?? tf(params.messageKey, params.values, params.code);
    super(resolvedMessage);
    this.name = "AppError";
    this.kind = params.kind;
    this.code = params.code;
    this.messageKey = params.messageKey;
    this.values = params.values;
    this.retryable = params.retryable;
    this.recovery = params.recovery;
    this.detail = params.detail;
    this.cause = params.cause;
  }
}

export function isAppError(err: unknown): err is AppError {
  return (
    err instanceof AppErrorImpl ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "AppError" &&
      typeof (err as { kind?: unknown }).kind === "string" &&
      typeof (err as { code?: unknown }).code === "string")
  );
}

export function createAppError(params: {
  kind: ErrorKind;
  code: string;
  messageKey: string;
  values?: Record<string, unknown>;
  retryable: boolean;
  recovery?: RecoveryKind[];
  detail?: string;
  cause?: unknown;
}): AppError {
  return new AppErrorImpl(params);
}

/** Extract safe single-line summary + redacted technical detail from an unknown error. */
function extractSafeDetail(err: unknown): { headline: string; detail?: string } {
  if (err instanceof Error) {
    const firstLine = (err.message || err.name || "Error").split("\n")[0].trim();
    const redactedHeadline = redactText(firstLine);
    const parts: string[] = [];
    if (err.name && err.name !== "Error") parts.push(err.name);
    if (redactedHeadline) parts.push(redactedHeadline);
    const detail = parts.length > 0 ? parts.join(": ") : undefined;
    return { headline: redactedHeadline, detail };
  }
  if (typeof err === "string") {
    const firstLine = err.split("\n")[0].trim();
    const redacted = redactText(firstLine);
    return { headline: redacted, detail: redacted || undefined };
  }
  return { headline: "Unexpected error", detail: undefined };
}

function errorNameOf(err: unknown): string {
  if (err && typeof err === "object" && typeof (err as { name?: unknown }).name === "string") {
    return (err as { name: string }).name;
  }
  return "";
}

function errorCodeOf(err: unknown): string {
  if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return "";
}

/**
 * Normalize any thrown value (DOMException, FsError, worker error, quota error,
 * validation error, or string) into a typed `AppError`.
 */
export function toAppError(error: unknown, context: ErrorContext): AppError {
  if (isAppError(error)) {
    return error;
  }

  const { headline, detail } = extractSafeDetail(error);
  const name = errorNameOf(error);
  const rawCode = errorCodeOf(error);
  const lower = headline.toLowerCase();

  // 1. Cancellation — NEVER an error.
  if (
    isCancelledError(error) ||
    (isFsError(error) && error.code === "ECANCELED") ||
    name === "AbortError" ||
    rawCode === "ABORT_ERR" ||
    rawCode === "ERR_ABORTED" ||
    rawCode === "ECANCELED" ||
    lower === "cancelled" ||
    lower === "canceled" ||
    lower.includes("operation was cancelled") ||
    lower.includes("save cancelled")
  ) {
    return new AppErrorImpl({
      kind: "cancelled",
      code: "ERR_CANCELLED",
      messageKey: "feedback.error.cancelled.message",
      values: { operation: context.operation },
      retryable: false,
      recovery: [],
      detail,
      cause: error,
    });
  }

  // 2. Worker / operation timeout
  if (isJobTimeoutError(error) || name === "TimeoutError" || rawCode === "ETIMEDOUT") {
    return new AppErrorImpl({
      kind: "timeout",
      code: "ERR_TIMEOUT",
      messageKey: "feedback.error.timeout.message",
      values: { operation: context.operation },
      retryable: true,
      recovery: ["retry", "reset-view"],
      detail,
      cause: error,
    });
  }

  // 3. Worker crashed
  if (isWorkerCrashedError(error) || lower.includes("worker stopped") || lower.includes("worker crashed")) {
    return new AppErrorImpl({
      kind: "internal",
      code: "ERR_WORKER_CRASHED",
      messageKey: "feedback.error.workerCrashed.message",
      values: { operation: context.operation },
      retryable: true,
      recovery: ["retry", "reload"],
      detail,
      cause: error,
    });
  }

  // 4. Storage quota / out of space
  if (
    isQuotaExceededError(error) ||
    (isFsError(error) && error.code === "ENOSPC") ||
    rawCode === "ENOSPC" ||
    lower.includes("quota") ||
    lower.includes("storage is full") ||
    lower.includes("not enough disk")
  ) {
    return new AppErrorImpl({
      kind: "quota",
      code: "ERR_QUOTA_EXCEEDED",
      messageKey: "feedback.error.quota.message",
      values: { operation: context.operation },
      retryable: true,
      recovery: ["retry", "open-settings"],
      detail,
      cause: error,
    });
  }

  // 5. Permission denied
  if (
    error instanceof WritePermissionDeniedError ||
    (isFsError(error) && (error.code === "EACCES" || error.code === "EPERM")) ||
    name === "NotAllowedError" ||
    name === "SecurityError" ||
    rawCode === "EACCES" ||
    rawCode === "EPERM" ||
    lower.includes("permission denied") ||
    lower.includes("not permitted") ||
    lower.includes("outside the authorized root")
  ) {
    return new AppErrorImpl({
      kind: "permission",
      code: rawCode === "EPERM" || (isFsError(error) && error.code === "EPERM")
        ? "ERR_PERMISSION_EPERM"
        : "ERR_PERMISSION_DENIED",
      messageKey: "feedback.error.permission.message",
      values: { operation: context.operation },
      retryable: true,
      recovery: ["re-pick", "open-settings"],
      detail,
      cause: error,
    });
  }

  // 6. Read-only / locked session
  if (
    name === "SessionLockedError" ||
    name === "NoModificationAllowedError" ||
    lower.includes("session is locked") ||
    lower.includes("read-only") ||
    lower.includes("readonly")
  ) {
    return new AppErrorImpl({
      kind: "read-only",
      code: "ERR_READ_ONLY",
      messageKey: "feedback.error.readOnly.message",
      values: { operation: context.operation },
      retryable: false,
      recovery: ["open-settings"],
      detail,
      cause: error,
    });
  }

  // 7. Not found / missing handle
  if (
    (isFsError(error) && error.code === "ENOENT") ||
    name === "NotFoundError" ||
    rawCode === "ENOENT" ||
    lower.includes("not found") ||
    lower.includes("does not exist") ||
    lower.includes("not loaded in this session")
  ) {
    return new AppErrorImpl({
      kind: "not-found",
      code: "ERR_NOT_FOUND",
      messageKey: "feedback.error.notFound.message",
      values: { operation: context.operation },
      retryable: true,
      recovery: ["re-pick", "reload"],
      detail,
      cause: error,
    });
  }

  // 8. Conflict (already exists / archive conflict / external change)
  if (
    (isFsError(error) && error.code === "EEXIST") ||
    name === "ArchiveConflictError" ||
    name === "InvalidModificationError" ||
    rawCode === "EEXIST" ||
    rawCode === "ENOTEMPTY" ||
    lower.includes("already exists") ||
    lower.includes("conflict")
  ) {
    return new AppErrorImpl({
      kind: "conflict",
      code: "ERR_CONFLICT",
      messageKey: "feedback.error.conflict.message",
      values: { operation: context.operation },
      retryable: true,
      recovery: ["retry", "reload"],
      detail,
      cause: error,
    });
  }

  // 9. Unsupported format / encoding / job
  if (
    name === "ViewResolutionError" ||
    name === "UnsupportedJobError" ||
    name === "ReadOnlyEncodingError" ||
    lower.includes("unsupported") ||
    lower.includes("not supported")
  ) {
    return new AppErrorImpl({
      kind: "unsupported",
      code: "ERR_UNSUPPORTED",
      messageKey: context.format
        ? "feedback.error.unsupported.message"
        : "feedback.error.unsupported.messageNoFormat",
      values: {
        operation: context.operation,
        ...(context.format ? { format: context.format } : {}),
      },
      retryable: false,
      recovery: ["open-settings"],
      detail,
      cause: error,
    });
  }

  // 10. Validation errors (regex, unrepresentable characters, bad offsets, missing required inputs)
  if (
    name === "UnrepresentableCharacterError" ||
    name === "SettingsScopeError" ||
    name === "RangeError" ||
    lower.includes("invalid") ||
    lower.includes("cannot be empty") ||
    lower.includes("must be") ||
    lower.includes("unrepresentable")
  ) {
    return new AppErrorImpl({
      kind: "validation",
      code: "ERR_VALIDATION",
      messageKey: "feedback.error.validation.message",
      values: { operation: context.operation, detail: headline || "Invalid input" },
      retryable: false,
      recovery: ["open-settings"],
      detail,
      cause: error,
    });
  }

  // 11. Parse errors
  if (
    error instanceof SyntaxError ||
    name === "SyntaxError" ||
    lower.includes("parse") ||
    lower.includes("malformed") ||
    lower.includes("corrupt") ||
    lower.includes("unexpected token")
  ) {
    return new AppErrorImpl({
      kind: "parse",
      code: "ERR_PARSE",
      messageKey: "feedback.error.parse.message",
      values: { operation: context.operation },
      retryable: false,
      recovery: ["reload", "re-pick"],
      detail,
      cause: error,
    });
  }

  // 12. Network errors
  if (
    rawCode === "ENOTFOUND" ||
    rawCode === "ECONNREFUSED" ||
    rawCode === "ECONNRESET" ||
    rawCode === "ERR_NETWORK" ||
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("network error")
  ) {
    return new AppErrorImpl({
      kind: "network",
      code: rawCode || "ERR_NETWORK",
      messageKey: "feedback.error.network.message",
      values: { operation: context.operation },
      retryable: true,
      recovery: ["retry"],
      detail,
      cause: error,
    });
  }

  // 13. Other filesystem / I/O errors
  if (
    isFsError(error) ||
    name === "NotReadableError" ||
    name === "TypeMismatchError" ||
    rawCode === "EIO" ||
    rawCode === "EISDIR" ||
    rawCode === "ENOTDIR" ||
    rawCode === "ELOOP"
  ) {
    const fsCode = isFsError(error) ? error.code : rawCode || "EIO";
    return new AppErrorImpl({
      kind: "io",
      code: `ERR_FS_${fsCode}`,
      messageKey: "feedback.error.io.message",
      values: { operation: context.operation },
      retryable: true,
      recovery: ["retry", "re-pick", "reload"],
      detail,
      cause: error,
    });
  }

  // 14. Internal TypeError / ReferenceError
  if (error instanceof TypeError || error instanceof ReferenceError) {
    return new AppErrorImpl({
      kind: "internal",
      code: "ERR_INTERNAL",
      messageKey: "feedback.error.internal.message",
      values: { operation: context.operation },
      retryable: false,
      recovery: ["reload", "reset-view", "contact-support"],
      detail,
      cause: error,
    });
  }

  // 15. Unknown fallback
  return new AppErrorImpl({
    kind: "unknown",
    code: "ERR_UNKNOWN",
    messageKey: "feedback.error.unknown.message",
    values: { operation: context.operation },
    retryable: true,
    recovery: ["retry", "reload"],
    detail,
    cause: error,
  });
}

/**
 * Map error kind to user-facing severity.
 * - `cancelled` -> `info` (never an error)
 * - `validation` / `read-only` / `conflict` / `unsupported` -> `warning`
 * - `internal` -> `error` (callers may escalate crashes to `critical`)
 */
export function errorSeverityForKind(kind: ErrorKind): EventSeverity {
  switch (kind) {
    case "cancelled":
      return "info";
    case "validation":
    case "read-only":
    case "conflict":
    case "unsupported":
      return "warning";
    default:
      return "error";
  }
}

export function errorTitleKeyForKind(kind: ErrorKind, code?: string): string {
  if (code === "ERR_WORKER_CRASHED") return "feedback.error.workerCrashed.title";
  switch (kind) {
    case "validation":
      return "feedback.error.validation.title";
    case "not-found":
      return "feedback.error.notFound.title";
    case "permission":
      return "feedback.error.permission.title";
    case "read-only":
      return "feedback.error.readOnly.title";
    case "conflict":
      return "feedback.error.conflict.title";
    case "unsupported":
      return "feedback.error.unsupported.title";
    case "network":
      return "feedback.error.network.title";
    case "io":
      return "feedback.error.io.title";
    case "parse":
      return "feedback.error.parse.title";
    case "quota":
      return "feedback.error.quota.title";
    case "cancelled":
      return "feedback.error.cancelled.title";
    case "timeout":
      return "feedback.error.timeout.title";
    case "internal":
      return "feedback.error.internal.title";
    default:
      return "feedback.error.unknown.title";
  }
}

function labelKeyForRecovery(kind: RecoveryKind): string {
  switch (kind) {
    case "retry":
      return "feedback.action.retry";
    case "re-pick":
      return "feedback.action.rePick";
    case "reload":
      return "feedback.action.reload";
    case "open-settings":
      return "feedback.action.openSettings";
    case "reset-view":
      return "feedback.action.resetView";
    case "contact-support":
      return "feedback.action.contactSupport";
  }
}

export interface ErrorEventOptions {
  category: EventCategory;
  sessionId?: string;
  severity?: EventSeverity;
  titleKey?: string;
  dedupeKey?: string;
  toast?: boolean;
  items?: readonly string[];
  extraActions?: EventAction[];
  /** Custom runtime handlers keyed by recovery kind. */
  handlers?: Partial<Record<RecoveryKind, () => void | Promise<void>>>;
}

/** Convert a typed `AppError` into a ready-to-push `AppEventInput`. */
export function appErrorToEventInput(
  appError: AppError,
  opts: ErrorEventOptions
): AppEventInput {
  const severity = opts.severity ?? errorSeverityForKind(appError.kind);
  const isCancelled = appError.kind === "cancelled";

  const actions: EventAction[] = [];
  const baseRecoveries = appError.recovery ?? [];
  const recoveries: RecoveryKind[] = [...baseRecoveries];
  if (opts.handlers) {
    for (const key of Object.keys(opts.handlers) as RecoveryKind[]) {
      if (opts.handlers[key] && !recoveries.includes(key)) {
        if (key === "retry") {
          recoveries.unshift(key);
        } else {
          recoveries.push(key);
        }
      }
    }
  }
  recoveries.forEach((rec, idx) => {
    const customHandler = opts.handlers?.[rec];
    actions.push({
      id: `recovery:${rec}`,
      labelKey: labelKeyForRecovery(rec),
      kind: idx === 0 ? "primary" : "secondary",
      recoveryKind: rec,
      ...(customHandler ? { handler: customHandler } : {}),
      dismissOnSuccess: rec === "retry" || rec === "re-pick" || rec === "reload",
    });
  });

  if (opts.extraActions) {
    actions.push(...opts.extraActions);
  }

  return {
    severity,
    category: opts.category,
    titleKey: opts.titleKey ?? errorTitleKeyForKind(appError.kind, appError.code),
    messageKey: appError.messageKey,
    values: appError.values,
    detail: appError.detail,
    code: appError.code,
    sessionId: opts.sessionId,
    dedupeKey:
      opts.dedupeKey ??
      `${opts.category}:${appError.code}:${opts.sessionId ?? "global"}`,
    sticky: severity === "error" || severity === "critical",
    toast: opts.toast ?? !isCancelled,
    ...(opts.items && opts.items.length > 0 ? { items: opts.items } : {}),
    ...(actions.length > 0 ? { actions } : {}),
  };
}
