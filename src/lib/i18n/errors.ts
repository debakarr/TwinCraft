/**
 * Structured error localization (#33 section 9).
 *
 * Maps typed engine/provider error codes (`FsError`, `WritePermissionDeniedError`,
 * `SettingsValidationError`, `SettingsScopeError`, or generic `LocalizedError`)
 * to localized user-facing messages, keeping unknown error details separated in
 * `technicalDetail` without exposing raw stack traces.
 */

import { isFsError, type FsErrorCode } from "@/lib/fs/errors";
import { WritePermissionDeniedError } from "@/lib/permissions";
import { SettingsScopeError, SettingsValidationError, t as tSettings } from "@/lib/settings";
import { isolatePath } from "./bidi";
import type { MessageKey } from "./catalogs/en";
import { t as defaultT } from "./runtime";
import type { MessageValues } from "./types";

export interface LocalizedErrorShape {
  code: string;
  params?: MessageValues;
  technicalDetail?: string;
}

export interface UserErrorMessage {
  /** Localized, concise user-facing message. */
  message: string;
  /** Stable machine-readable error code when known. */
  code?: string;
  /** Non-localized diagnostic detail (first line only, never raw stack trace). */
  technicalDetail?: string;
}

const FS_CODE_TO_KEY: Readonly<Record<FsErrorCode, { withPath: MessageKey; noPath?: MessageKey }>> =
  {
    ENOENT: { withPath: "errors.fs.ENOENT", noPath: "errors.fs.ENOENT.noPath" },
    EACCES: { withPath: "errors.fs.EACCES", noPath: "errors.fs.EACCES.noPath" },
    EPERM: { withPath: "errors.fs.EPERM" },
    EISDIR: { withPath: "errors.fs.EISDIR" },
    ENOTDIR: { withPath: "errors.fs.ENOTDIR" },
    EEXIST: { withPath: "errors.fs.EEXIST" },
    ELOOP: { withPath: "errors.fs.ELOOP" },
    ENOSPC: { withPath: "errors.fs.ENOSPC" },
    ECANCELED: { withPath: "errors.fs.ECANCELED" },
    ENOTSUP: { withPath: "errors.fs.ENOTSUP" },
    EIO: { withPath: "errors.fs.EIO", noPath: "errors.fs.EIO.noPath" },
  };

function firstLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const trimmed = text.split("\n")[0]?.trim();
  return trimmed ? trimmed : undefined;
}

function isLocalizedErrorShape(err: unknown): err is LocalizedErrorShape {
  return (
    typeof err === "object" &&
    err !== null &&
    typeof (err as { code?: unknown }).code === "string" &&
    (err as { code: string }).code.length > 0
  );
}

/**
 * Convert an engine, filesystem, settings, or unknown error into a localized user message.
 * Paths embedded in messages are bidi-isolated via `isolatePath`.
 */
export function toUserMessage(
  error: unknown,
  translate: (key: MessageKey, values?: MessageValues) => string = defaultT
): UserErrorMessage {
  if (error instanceof WritePermissionDeniedError) {
    return {
      code: "EACCES",
      message: translate("errors.permission.writeDenied", {
        path: isolatePath(error.target),
      }),
      technicalDetail: firstLine(error.message),
    };
  }

  if (error instanceof SettingsValidationError) {
    return {
      code: error.code,
      message: tSettings(error.messageKey, undefined, error.params),
    };
  }

  if (error instanceof SettingsScopeError) {
    return {
      code: "global_scope_only",
      message: tSettings(error.messageKey),
    };
  }

  if (isFsError(error)) {
    const mapping = FS_CODE_TO_KEY[error.code];
    const hasPath = Boolean(error.path && error.path.trim().length > 0);
    const key = !hasPath && mapping.noPath ? mapping.noPath : mapping.withPath;
    const message = translate(key, {
      path: hasPath ? isolatePath(error.path!) : "",
    });
    const detail = firstLine(error.message);
    return {
      code: error.code,
      message,
      ...(detail && detail !== message ? { technicalDetail: detail } : {}),
    };
  }

  if (
    error instanceof Error &&
    error.name === "SessionLockedError"
  ) {
    return {
      code: "SESSION_LOCKED",
      message: translate("errors.session.locked"),
    };
  }

  if (isLocalizedErrorShape(error)) {
    const candidateKey = `errors.${error.code}` as MessageKey;
    const translated = translate(candidateKey, error.params);
    if (translated && translated !== error.code) {
      return {
        code: error.code,
        message: translated,
        ...(error.technicalDetail ? { technicalDetail: firstLine(error.technicalDetail) } : {}),
      };
    }
    return {
      code: error.code,
      message: translate("errors.unexpected"),
      technicalDetail:
        firstLine(error.technicalDetail) ??
        (error instanceof Error ? firstLine(error.message) : error.code),
    };
  }

  if (error instanceof Error) {
    return {
      message: translate("errors.unexpected"),
      technicalDetail: firstLine(error.message),
    };
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return {
      message: translate("errors.unexpected"),
      technicalDetail: firstLine(error),
    };
  }

  return {
    message: translate("errors.unexpected"),
  };
}
