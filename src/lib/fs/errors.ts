/**
 * Typed filesystem error hierarchy and native/browser error translation.
 *
 * Every provider converts platform exceptions (DOMException, Node errno,
 * IPC error envelopes, AbortError) into `FsError` so callers and UI layers
 * handle failures uniformly without exposing raw stack traces.
 */
import { WritePermissionDeniedError } from "@/lib/permissions";

export type FsErrorCode =
  | "ENOENT"
  | "EACCES"
  | "EISDIR"
  | "ENOTDIR"
  | "EEXIST"
  | "ELOOP"
  | "EIO"
  | "ENOSPC"
  | "ECANCELED"
  | "EPERM"
  | "ENOTSUP";

const VALID_FS_CODES = new Set<string>([
  "ENOENT",
  "EACCES",
  "EISDIR",
  "ENOTDIR",
  "EEXIST",
  "ELOOP",
  "EIO",
  "ENOSPC",
  "ECANCELED",
  "EPERM",
  "ENOTSUP",
]);

export function isFsErrorCode(value: unknown): value is FsErrorCode {
  return typeof value === "string" && VALID_FS_CODES.has(value);
}

/** Structured error thrown by all `FileSystemProvider` implementations. */
export class FsError extends Error {
  readonly code: FsErrorCode;
  readonly path?: string;
  override readonly cause?: unknown;

  constructor(code: FsErrorCode, message: string, opts?: { path?: string; cause?: unknown }) {
    super(message);
    this.name = "FsError";
    this.code = code;
    this.path = opts?.path;
    this.cause = opts?.cause;
  }
}

export function isFsError(err: unknown): err is FsError {
  return (
    err instanceof FsError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "FsError" &&
      isFsErrorCode((err as { code?: unknown }).code))
  );
}

/** Throw `FsError("ECANCELED")` if `signal` is already aborted. */
export function checkAborted(signal?: AbortSignal, path?: string): void {
  if (signal?.aborted) {
    throw new FsError("ECANCELED", "Operation was cancelled.", {
      path,
      cause: signal.reason,
    });
  }
}

/**
 * Translate a DOMException, Node/Electron errno error, or unknown error into
 * a typed `FsError`. Preserves an existing `FsError` verbatim.
 */
export function toFsError(
  err: unknown,
  path?: string,
  fallbackCode: FsErrorCode = "EIO"
): FsError {
  if (err instanceof FsError) {
    if (!err.path && path) {
      return new FsError(err.code, err.message, { path, cause: err.cause ?? err });
    }
    return err;
  }

  if (err instanceof WritePermissionDeniedError) {
    return new FsError("EACCES", err.message, { path, cause: err });
  }

  const rec = err as { code?: unknown; name?: unknown; message?: unknown } | null | undefined;
  const rawMessage =
    typeof rec?.message === "string" && rec.message.trim().length > 0
      ? rec.message
      : "Filesystem operation failed";

  // Node / IPC error codes
  if (isFsErrorCode(rec?.code)) {
    return new FsError(rec.code, rawMessage, { path, cause: err });
  }
  if (rec?.code === "ENOTEMPTY") {
    return new FsError("EEXIST", rawMessage, { path, cause: err });
  }
  if (rec?.code === "ABORT_ERR" || rec?.code === "ERR_ABORTED") {
    return new FsError("ECANCELED", "Operation was cancelled.", { path, cause: err });
  }

  // DOMException / browser File System Access API error names
  const name = typeof rec?.name === "string" ? rec.name : "";
  switch (name) {
    case "NotFoundError":
      return new FsError("ENOENT", rawMessage, { path, cause: err });
    case "NotAllowedError":
    case "SecurityError":
      return new FsError("EACCES", rawMessage, { path, cause: err });
    case "AbortError":
      return new FsError("ECANCELED", "Operation was cancelled.", { path, cause: err });
    case "QuotaExceededError":
      return new FsError("ENOSPC", "Not enough storage space to complete the write.", {
        path,
        cause: err,
      });
    case "TypeMismatchError":
      return new FsError(
        rawMessage.toLowerCase().includes("directory") ? "EISDIR" : "ENOTDIR",
        rawMessage,
        { path, cause: err }
      );
    case "InvalidModificationError":
      return new FsError("EEXIST", rawMessage, { path, cause: err });
    case "NotReadableError":
      return new FsError(
        "EIO",
        path
          ? `"${path}" changed or moved on disk. Click Refresh or pick it again.`
          : "File changed or moved on disk. Click Refresh or pick it again.",
        { path, cause: err }
      );
    case "NoModificationAllowedError":
      return new FsError("EPERM", rawMessage, { path, cause: err });
  }

  return new FsError(fallbackCode, rawMessage, { path, cause: err });
}

/**
 * Format any filesystem error into a concise, actionable user-facing message.
 * Never returns raw stack traces.
 */
export function formatFsError(err: unknown): string {
  if (err instanceof WritePermissionDeniedError) return err.message;
  if (!isFsError(err)) {
    if (err instanceof Error && err.message) return err.message.split("\n")[0];
    return "An unexpected filesystem error occurred.";
  }

  const target = err.path ? ` "${err.path}"` : "";
  switch (err.code) {
    case "ENOENT":
      return err.message || `Entry${target} was not found.`;
    case "EACCES":
      return err.message || `Permission denied accessing${target}.`;
    case "EPERM":
      return err.message || `Operation not permitted on${target}.`;
    case "EISDIR":
      return err.message || `Expected a file, but${target} is a folder.`;
    case "ENOTDIR":
      return err.message || `Expected a folder, but${target} is a file.`;
    case "EEXIST":
      return err.message || `Entry${target} already exists.`;
    case "ELOOP":
      return err.message || `Too many symbolic links encountered for${target}.`;
    case "ENOSPC":
      return err.message || "Not enough disk or browser storage space.";
    case "ECANCELED":
      return "Operation was cancelled.";
    case "ENOTSUP":
      return err.message || `Operation is not supported for${target}.`;
    case "EIO":
      return err.message || `I/O error accessing${target}.`;
  }
}
