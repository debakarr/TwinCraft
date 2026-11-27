/**
 * Path and secret redaction for Activity Center events, logs, and diagnostics (#35).
 *
 * Security invariants:
 * - Never record file contents, clipboard contents, credentials, or tokens.
 * - By default, redact absolute paths to `<basename> (#<8-char-hash>)` (or `~` for
 *   tilde-only mode) and strip credentials from URLs.
 * - Persisted activity payloads NEVER contain full filesystem paths.
 */

import type { AppEvent, PersistedAppEvent } from "./types";

const MAX_DETAIL_LENGTH = 2048;
const MAX_ITEM_LENGTH = 240;

const FORBIDDEN_VALUE_KEYS = new Set([
  "content",
  "contents",
  "filecontent",
  "filecontents",
  "clipboard",
  "clipboardtext",
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "apikey",
  "api_key",
  "authorization",
  "auth",
  "credential",
  "credentials",
  "privatekey",
  "rawbytes",
  "buffer",
  "bytes",
]);

/** Fast, deterministic FNV-1a 32-bit hash formatted as 8 lowercase hex chars. */
export function shortPathHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function extractBasename(rawPath: string): string {
  // Handle archive paths like `/path/to/archive.zip!/dir/file.txt`
  const archiveSep = rawPath.indexOf("!/");
  const target = archiveSep >= 0 ? rawPath.slice(archiveSep + 2) || rawPath.slice(0, archiveSep) : rawPath;
  const cleaned = target.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = lastSlash >= 0 ? cleaned.slice(lastSlash + 1) : cleaned;
  return base || "root";
}

export interface RedactOptions {
  /** When true, keep full paths (opt-in when copying diagnostics). Secrets are ALWAYS redacted. */
  includeFullPaths?: boolean;
  /** Replace only user home directory with `~` instead of basename + hash. */
  tildeOnly?: boolean;
}

const HOME_PATH_RE = /^(\/Users\/[^/\\]+|\/home\/[^/\\]+|[A-Za-z]:\\Users\\[^\\]+)/;

/** Strip `user:pass@` credentials and query tokens from URLs. */
function scrubUrlCredentials(input: string): string {
  let out = input;
  if (out.includes("://") && out.includes("@")) {
    out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]{0,20}:\/\/)([^/@\s]+)@/g, "$1[REDACTED]@");
  }
  if (out.includes("=")) {
    out = out.replace(
      /([?&](?:token|key|api_key|apikey|secret|password|auth|sig|signature)=)[^&\s]+/gi,
      "$1[REDACTED]"
    );
  }
  return out;
}

/**
 * Redact a filesystem or provider path according to the redaction policy.
 * - Default (`includeFullPaths: false`): returns `<basename> (#<hash>)` (and strips provider prefixes/URLs).
 * - `tildeOnly: true`: replaces home directory with `~`.
 * - `includeFullPaths: true`: returns the path with any embedded credentials stripped.
 */
export function redactPath(rawPath: string, opts?: RedactOptions): string {
  const scrubbed = scrubUrlCredentials(rawPath.trim());
  if (!scrubbed) return "";

  if (opts?.includeFullPaths) {
    return scrubbed;
  }

  if (opts?.tildeOnly) {
    return scrubbed.replace(HOME_PATH_RE, "~");
  }

  // Internal ephemeral/memory keys: keep only basename + hash so random internal IDs aren't leaked.
  const withoutScheme = scrubbed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
  const base = extractBasename(withoutScheme);
  const hash = shortPathHash(scrubbed);
  return `${base} (#${hash})`;
}

/** Detect whether a string looks like an absolute/provider file path. */
export function looksLikeFilePath(value: string): boolean {
  const s = value.trim();
  if (!s || s.includes("\n")) return false;
  if (/^(?:file|mem|browser|desktop|archive):\/\//i.test(s)) return true;
  if (/^\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes|private|root)\//.test(s)) return true;
  if (/^[A-Za-z]:\\/.test(s)) return true;
  return false;
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // PEM private keys
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  // Bearer / Basic auth headers
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "$1 [REDACTED]"],
  // Common provider/API tokens
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_TOKEN]"],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_TOKEN]"],
  // Key=value secret assignments
  [
    /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1$2[REDACTED]",
  ],
];

// Embedded absolute POSIX / Windows / scheme paths inside free-form error text.
const EMBEDDED_POSIX_HOME_RE = /(\/(?:Users|home|var|tmp|etc|opt|mnt|Volumes|private|root)\/[^\s"'`),;]+)/g;
const EMBEDDED_WIN_PATH_RE = /([A-Za-z]:\\(?:[^\s"'`),;]+))/g;
const EMBEDDED_SCHEME_PATH_RE = /((?:file|mem|browser|desktop|archive):\/\/[^\s"'`),;]+)/gi;

/**
 * Redact secrets (always) and absolute file paths (unless `includeFullPaths: true`)
 * from arbitrary text such as error details or log messages.
 */
export function redactText(text: string, opts?: RedactOptions): string {
  if (!text) return "";
  let out = scrubUrlCredentials(text);

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  if (!opts?.includeFullPaths) {
    out = out.replace(EMBEDDED_SCHEME_PATH_RE, (m) => redactPath(m, opts));
    out = out.replace(EMBEDDED_POSIX_HOME_RE, (m) => redactPath(m, opts));
    out = out.replace(EMBEDDED_WIN_PATH_RE, (m) => redactPath(m, opts));
  }

  if (out.length > MAX_DETAIL_LENGTH) {
    out = `${out.slice(0, MAX_DETAIL_LENGTH - 1)}…`;
  }
  return out;
}

/**
 * Sanitize structured event values:
 * - Drops any forbidden keys (file contents, clipboard, passwords, buffers).
 * - Redacts strings that look like paths or contain secrets.
 * - Keeps only JSON-safe primitives and small string arrays.
 */
export function sanitizeEventValues(
  values: Record<string, unknown> | undefined,
  opts?: RedactOptions
): Record<string, unknown> | undefined {
  if (!values) return undefined;
  const out: Record<string, unknown> = {};
  let hasKeys = false;

  for (const [key, raw] of Object.entries(values)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (FORBIDDEN_VALUE_KEYS.has(normalizedKey)) continue;

    if (typeof raw === "number" || typeof raw === "boolean") {
      out[key] = raw;
      hasKeys = true;
    } else if (typeof raw === "string") {
      const cleaned = looksLikeFilePath(raw)
        ? redactPath(raw, opts)
        : redactText(raw, opts);
      out[key] = cleaned.length > MAX_ITEM_LENGTH ? `${cleaned.slice(0, MAX_ITEM_LENGTH - 1)}…` : cleaned;
      hasKeys = true;
    } else if (Array.isArray(raw)) {
      const safeArr = raw
        .slice(0, 20)
        .filter((item): item is string | number => typeof item === "string" || typeof item === "number")
        .map((item) =>
          typeof item === "string"
            ? looksLikeFilePath(item)
              ? redactPath(item, opts)
              : redactText(item, opts)
            : item
        );
      out[key] = safeArr;
      hasKeys = true;
    }
  }

  return hasKeys ? out : undefined;
}

/**
 * Sanitize an item list (e.g., failed sync paths) so every entry is preserved
 * but paths and secrets are redacted.
 */
export function sanitizeEventItems(
  items: readonly string[] | undefined,
  opts?: RedactOptions
): string[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.map((item) => {
    const cleaned = looksLikeFilePath(item) ? redactPath(item, opts) : redactText(item, opts);
    return cleaned.length > MAX_ITEM_LENGTH ? `${cleaned.slice(0, MAX_ITEM_LENGTH - 1)}…` : cleaned;
  });
}

/**
 * Convert an in-memory `AppEvent` into a safe persisted form:
 * - Never persists progress events (caller filters those out).
 * - Strips runtime `handler` functions and `commandArgs` (which could contain paths).
 * - Re-applies default path & secret redaction (`includeFullPaths: false`).
 */
export function sanitizeForPersistence(event: AppEvent): PersistedAppEvent {
  const persisted: PersistedAppEvent = {
    id: event.id,
    severity: event.severity,
    category: event.category,
    titleKey: event.titleKey,
    timestamp: event.timestamp,
  };
  if (event.messageKey) persisted.messageKey = event.messageKey;
  const safeValues = sanitizeEventValues(event.values, { includeFullPaths: false });
  if (safeValues) persisted.values = safeValues;
  if (event.detail) persisted.detail = redactText(event.detail, { includeFullPaths: false });
  if (event.items && event.items.length > 0) {
    persisted.items = sanitizeEventItems(event.items, { includeFullPaths: false });
  }
  if (event.code) persisted.code = event.code;
  if (event.sessionId) persisted.sessionId = event.sessionId;
  if (event.dedupeKey) persisted.dedupeKey = event.dedupeKey;
  if (event.occurrences && event.occurrences > 1) persisted.occurrences = event.occurrences;
  if (event.sticky !== undefined) persisted.sticky = event.sticky;
  if (event.read !== undefined) persisted.read = event.read;
  if (event.actions && event.actions.length > 0) {
    const persistable = event.actions
      .filter((a) => a.commandId || a.recoveryKind)
      .map((a) => ({
        id: a.id,
        labelKey: a.labelKey,
        kind: a.kind,
        ...(a.commandId ? { commandId: a.commandId } : {}),
        ...(a.recoveryKind ? { recoveryKind: a.recoveryKind } : {}),
        ...(a.dismissOnSuccess ? { dismissOnSuccess: true } : {}),
      }));
    if (persistable.length > 0) {
      persisted.actions = persistable;
    }
  }
  return persisted;
}
