/**
 * Pure, worker-safe folder comparison criteria model and types (issue #18).
 * Zero DOM, window, document, localStorage, React, Zustand, or Electron dependencies.
 */
import { hashRules, type ComparisonRules } from "@/lib/compare/rules";
import type { FolderCompareOptions } from "@/types";

/**
 * `structure` compares JSON, YAML and TOML files by parsed data (key order and
 * formatting ignored) and uses the `rules` test for every other file.
 */
export type ContentTest = "none" | "auto" | "crc32" | "binary" | "rules" | "structure" | "version";

export interface TimestampTest {
  enabled: boolean;
  /** Maximum allowed absolute timestamp skew in milliseconds (default 2000 for FAT/exFAT). */
  toleranceMs: number;
  /** Normalize for 1-hour daylight-saving offset differences. */
  ignoreDst: boolean;
  /** Compare in UTC (absolute instants) or local wall-clock fields. */
  timezone: "local" | "utc";
  /** Optional IANA timezone identifier (e.g. `"America/New_York"`) for DST/local math. */
  sessionTimezone?: string;
}

export interface AttributeTest {
  enabled: boolean;
  /** Windows `FILE_ATTRIBUTE_*` bits to compare (default: RO | Hidden | System | Archive = 0x27). */
  windowsMask?: number;
  /** Compare Unix permission/mode bits (`mode & 0o7777`). */
  unixMode: boolean;
  /** Compare POSIX owner user ID. */
  uid: boolean;
  /** Compare POSIX owner group ID. */
  gid: boolean;
}

export interface FolderCriteria {
  quick: {
    size: boolean;
    mtime: TimestampTest;
    caseSensitiveNames: boolean;
    attributes: AttributeTest;
  };
  content: ContentTest;
  /** When to run the content test relative to the quick test result. */
  contentWhen: "always" | "if-quick-same" | "if-quick-different";
  /** Let an equal content result override a quick-test difference (e.g. mtime/attrs). */
  overrideQuick: boolean;
  /** Follow symlinks: never, always, or only when target resolves within the provider root. */
  followSymlinks: "never" | "always" | "within-root";
  /** Ignore OS-protected/system junk files (desktop provider only). */
  ignoreProtectedOsFiles: boolean;
  /** Version fields to compare when `content === "version"` (default: fileVersion, productVersion). */
  versionFields?: string[];
  /** Auto-mode size threshold in bytes (default 64 MiB: binary below, CRC-32 at or above). */
  autoBinaryMaxBytes?: number;
  /** Maximum concurrent content comparisons (default 8). */
  concurrency?: number;
  /** Optional per-file byte budget for content comparison. */
  maxContentBytes?: number;
}

export interface VersionInfo {
  fileVersion?: string;
  productVersion?: string;
  company?: string;
  product?: string;
  description?: string;
  copyright?: string;
  [key: string]: string | undefined;
}

export interface EntrySideInfo {
  size: number;
  mtimeMs: number;
  mode?: number;
  uid?: number;
  gid?: number;
  attrs?: number;
  kind: "file" | "dir" | "symlink" | "other";
  linkTarget?: string;
  /** Unsigned 32-bit CRC-32 populated ONLY when the CRC-32 test actually ran. */
  crc32?: number;
  /** Extracted version info populated ONLY when the version test actually ran. */
  version?: VersionInfo | null;
}

export interface ComparisonDetail {
  method: "size" | "mtime" | "crc32" | "binary" | "rules" | "structure" | "version" | "metadata" | "none";
  quick: { result: "equal" | "different" | "unknown"; reasons: string[] };
  content?: { result: "equal" | "different" | "error" | "unknown"; method: string; reason?: string };
  metadata?: { result: "equal" | "different" | "unsupported"; fields: string[] };
  error?: { code: string; message: string };
  /** True when an equal content test overrode a quick-test difference. */
  overridden?: boolean;
  /** Optional three-way verdict summary (e.g. `"same bytes, different permissions"`). */
  verdictSummary?: string;
}

/** Default Windows FILE_ATTRIBUTE_* mask: READONLY (0x1) | HIDDEN (0x2) | SYSTEM (0x4) | ARCHIVE (0x20). */
export const DEFAULT_WINDOWS_ATTR_MASK = 0x27;

/** Default auto-mode threshold: binary below 64 MiB, CRC-32 at or above 64 MiB. */
export const DEFAULT_AUTO_BINARY_MAX_BYTES = 64 * 1024 * 1024;

/** Default FAT/exFAT timestamp tolerance (2 seconds). */
export const DEFAULT_TIMESTAMP_TOLERANCE_MS = 2000;

/** Default concurrent file-pair content comparisons. */
export const DEFAULT_COMPARE_CONCURRENCY = 8;

/** Default fields compared in version mode. */
export const DEFAULT_VERSION_FIELDS: readonly string[] = ["fileVersion", "productVersion"];

export const DEFAULT_TIMESTAMP_TEST: Readonly<TimestampTest> = Object.freeze({
  enabled: true,
  toleranceMs: DEFAULT_TIMESTAMP_TOLERANCE_MS,
  ignoreDst: false,
  timezone: "utc",
});

export const DEFAULT_ATTRIBUTE_TEST: Readonly<AttributeTest> = Object.freeze({
  enabled: false,
  windowsMask: DEFAULT_WINDOWS_ATTR_MASK,
  unixMode: false,
  uid: false,
  gid: false,
});

/**
 * Default criteria: size + mtime (2 s) quick test, `content: "auto"`
 * (binary < 64 MiB, CRC-32 >= 64 MiB) when quick matches, override disabled,
 * symlinks not followed.
 */
export const DEFAULT_FOLDER_CRITERIA: FolderCriteria = {
  quick: {
    size: true,
    mtime: { ...DEFAULT_TIMESTAMP_TEST },
    caseSensitiveNames: false,
    attributes: { ...DEFAULT_ATTRIBUTE_TEST },
  },
  content: "auto",
  contentWhen: "if-quick-same",
  overrideQuick: false,
  followSymlinks: "never",
  ignoreProtectedOsFiles: false,
};

export interface PartialFolderCriteria {
  quick?: {
    size?: boolean;
    mtime?: Partial<TimestampTest>;
    caseSensitiveNames?: boolean;
    attributes?: Partial<AttributeTest>;
  };
  content?: ContentTest;
  contentWhen?: FolderCriteria["contentWhen"];
  overrideQuick?: boolean;
  followSymlinks?: FolderCriteria["followSymlinks"];
  ignoreProtectedOsFiles?: boolean;
  versionFields?: string[];
  autoBinaryMaxBytes?: number;
  concurrency?: number;
  maxContentBytes?: number;
}

export function cloneFolderCriteria(c: FolderCriteria): FolderCriteria {
  return {
    quick: {
      size: c.quick.size,
      mtime: { ...c.quick.mtime },
      caseSensitiveNames: c.quick.caseSensitiveNames,
      attributes: { ...c.quick.attributes },
    },
    content: c.content,
    contentWhen: c.contentWhen,
    overrideQuick: c.overrideQuick,
    followSymlinks: c.followSymlinks,
    ignoreProtectedOsFiles: c.ignoreProtectedOsFiles,
    ...(c.versionFields !== undefined ? { versionFields: [...c.versionFields] } : {}),
    ...(c.autoBinaryMaxBytes !== undefined ? { autoBinaryMaxBytes: c.autoBinaryMaxBytes } : {}),
    ...(c.concurrency !== undefined ? { concurrency: c.concurrency } : {}),
    ...(c.maxContentBytes !== undefined ? { maxContentBytes: c.maxContentBytes } : {}),
  };
}

export function mergeFolderCriteria(
  base: FolderCriteria,
  patch?: PartialFolderCriteria
): FolderCriteria {
  const out = cloneFolderCriteria(base);
  if (!patch) return out;
  if (patch.quick) {
    if (patch.quick.size !== undefined) out.quick.size = patch.quick.size;
    if (patch.quick.caseSensitiveNames !== undefined) {
      out.quick.caseSensitiveNames = patch.quick.caseSensitiveNames;
    }
    if (patch.quick.mtime) {
      out.quick.mtime = {
        ...out.quick.mtime,
        ...patch.quick.mtime,
        toleranceMs: Math.max(0, patch.quick.mtime.toleranceMs ?? out.quick.mtime.toleranceMs),
      };
    }
    if (patch.quick.attributes) {
      out.quick.attributes = {
        ...out.quick.attributes,
        ...patch.quick.attributes,
      };
    }
  }
  if (patch.content !== undefined) out.content = patch.content;
  if (patch.contentWhen !== undefined) out.contentWhen = patch.contentWhen;
  if (patch.overrideQuick !== undefined) out.overrideQuick = patch.overrideQuick;
  if (patch.followSymlinks !== undefined) out.followSymlinks = patch.followSymlinks;
  if (patch.ignoreProtectedOsFiles !== undefined) {
    out.ignoreProtectedOsFiles = patch.ignoreProtectedOsFiles;
  }
  if (patch.versionFields !== undefined) out.versionFields = [...patch.versionFields];
  if (patch.autoBinaryMaxBytes !== undefined) {
    out.autoBinaryMaxBytes = Math.max(0, patch.autoBinaryMaxBytes);
  }
  if (patch.concurrency !== undefined) {
    out.concurrency = Math.max(1, Math.floor(patch.concurrency));
  }
  if (patch.maxContentBytes !== undefined) {
    out.maxContentBytes = Math.max(0, patch.maxContentBytes);
  }
  return out;
}

const VALID_CONTENT_TESTS = new Set<string>(["none", "auto", "crc32", "binary", "rules", "structure", "version"]);
const VALID_CONTENT_WHEN = new Set<string>(["always", "if-quick-same", "if-quick-different"]);
const VALID_SYMLINK_MODES = new Set<string>(["never", "always", "within-root"]);

/** Validate and sanitize an untrusted/persisted criteria object into a valid `FolderCriteria`. */
export function sanitizeFolderCriteria(raw: unknown): FolderCriteria | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const patch: PartialFolderCriteria = {};

  if (r.quick && typeof r.quick === "object" && !Array.isArray(r.quick)) {
    const q = r.quick as Record<string, unknown>;
    patch.quick = {};
    if (typeof q.size === "boolean") patch.quick.size = q.size;
    if (typeof q.caseSensitiveNames === "boolean") {
      patch.quick.caseSensitiveNames = q.caseSensitiveNames;
    }
    if (q.mtime && typeof q.mtime === "object" && !Array.isArray(q.mtime)) {
      const m = q.mtime as Record<string, unknown>;
      patch.quick.mtime = {
        ...(typeof m.enabled === "boolean" ? { enabled: m.enabled } : {}),
        ...(typeof m.toleranceMs === "number" && Number.isFinite(m.toleranceMs) && m.toleranceMs >= 0
          ? { toleranceMs: m.toleranceMs }
          : {}),
        ...(typeof m.ignoreDst === "boolean" ? { ignoreDst: m.ignoreDst } : {}),
        ...(m.timezone === "local" || m.timezone === "utc" ? { timezone: m.timezone } : {}),
        ...(typeof m.sessionTimezone === "string" && m.sessionTimezone.trim().length > 0
          ? { sessionTimezone: m.sessionTimezone.trim() }
          : {}),
      };
    }
    if (q.attributes && typeof q.attributes === "object" && !Array.isArray(q.attributes)) {
      const a = q.attributes as Record<string, unknown>;
      patch.quick.attributes = {
        ...(typeof a.enabled === "boolean" ? { enabled: a.enabled } : {}),
        ...(typeof a.windowsMask === "number" && Number.isFinite(a.windowsMask)
          ? { windowsMask: a.windowsMask >>> 0 }
          : {}),
        ...(typeof a.unixMode === "boolean" ? { unixMode: a.unixMode } : {}),
        ...(typeof a.uid === "boolean" ? { uid: a.uid } : {}),
        ...(typeof a.gid === "boolean" ? { gid: a.gid } : {}),
      };
    }
  }

  if (typeof r.content === "string" && VALID_CONTENT_TESTS.has(r.content)) {
    patch.content = r.content as ContentTest;
  }
  if (typeof r.contentWhen === "string" && VALID_CONTENT_WHEN.has(r.contentWhen)) {
    patch.contentWhen = r.contentWhen as FolderCriteria["contentWhen"];
  }
  if (typeof r.overrideQuick === "boolean") patch.overrideQuick = r.overrideQuick;
  if (typeof r.followSymlinks === "string" && VALID_SYMLINK_MODES.has(r.followSymlinks)) {
    patch.followSymlinks = r.followSymlinks as FolderCriteria["followSymlinks"];
  }
  if (typeof r.ignoreProtectedOsFiles === "boolean") {
    patch.ignoreProtectedOsFiles = r.ignoreProtectedOsFiles;
  }
  if (Array.isArray(r.versionFields)) {
    const fields = r.versionFields.filter((f): f is string => typeof f === "string" && f.length > 0);
    if (fields.length > 0) patch.versionFields = fields;
  }
  if (typeof r.autoBinaryMaxBytes === "number" && Number.isFinite(r.autoBinaryMaxBytes) && r.autoBinaryMaxBytes >= 0) {
    patch.autoBinaryMaxBytes = r.autoBinaryMaxBytes;
  }
  if (typeof r.concurrency === "number" && Number.isFinite(r.concurrency) && r.concurrency >= 1) {
    patch.concurrency = Math.floor(r.concurrency);
  }
  if (typeof r.maxContentBytes === "number" && Number.isFinite(r.maxContentBytes) && r.maxContentBytes >= 0) {
    patch.maxContentBytes = r.maxContentBytes;
  }

  return mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, patch);
}

/**
 * Resolve effective `FolderCriteria` from `FolderCompareOptions`.
 *
 * - When `options.criteria` is provided, merges it with `DEFAULT_FOLDER_CRITERIA`.
 * - When `options.criteria` is absent, maps legacy `compare_contents` / `content` /
 *   `respect_case` fields while preserving exact historical defaults.
 */
export function resolveFolderCriteria(options: FolderCompareOptions): FolderCriteria {
  if (options.criteria) {
    return mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, options.criteria);
  }

  let content: ContentTest;
  if (options.content !== undefined) {
    content = options.content;
  } else if (!options.compare_contents) {
    content = "none";
  } else {
    content = "binary";
  }

  if (content === "none") {
    return {
      quick: {
        size: true,
        mtime: { ...DEFAULT_TIMESTAMP_TEST },
        caseSensitiveNames: Boolean(options.respect_case),
        attributes: { ...DEFAULT_ATTRIBUTE_TEST },
      },
      content: "none",
      contentWhen: "if-quick-same",
      overrideQuick: false,
      followSymlinks: "never",
      ignoreProtectedOsFiles: false,
    };
  }

  return {
    quick: {
      size: true,
      mtime: { ...DEFAULT_TIMESTAMP_TEST },
      caseSensitiveNames: Boolean(options.respect_case),
      attributes: { ...DEFAULT_ATTRIBUTE_TEST },
    },
    content,
    contentWhen: "always",
    overrideQuick: true,
    followSymlinks: "never",
    ignoreProtectedOsFiles: false,
  };
}

/** Deterministic hash string for caching folder comparison verdicts. */
export function hashFolderCriteria(criteria: FolderCriteria, rules?: ComparisonRules): string {
  const canonical = JSON.stringify({
    q: {
      s: criteria.quick.size,
      m: criteria.quick.mtime,
      c: criteria.quick.caseSensitiveNames,
      a: criteria.quick.attributes,
    },
    ct: criteria.content,
    cw: criteria.contentWhen,
    oq: criteria.overrideQuick,
    sl: criteria.followSymlinks,
    os: criteria.ignoreProtectedOsFiles,
    vf: criteria.versionFields ?? DEFAULT_VERSION_FIELDS,
    ab: criteria.autoBinaryMaxBytes ?? DEFAULT_AUTO_BINARY_MAX_BYTES,
    mb: criteria.maxContentBytes ?? null,
    r: rules ? hashRules(rules) : "",
  });
  // FNV-1a 32-bit hex digest
  let h = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    h ^= canonical.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

const PROTECTED_OS_NAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
  "ehthumbs.db",
  "$recycle.bin",
  "system volume information",
  "pagefile.sys",
  "hiberfil.sys",
  "swapfile.sys",
  ".spotlight-v100",
  ".trashes",
  ".fseventsd",
  ".temporaryitems",
  ".documentrevisions-v100",
]);

/** Returns true for OS-protected/system metadata entries skipped when `ignoreProtectedOsFiles` is set. */
export function isProtectedOsFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (PROTECTED_OS_NAMES.has(lower)) return true;
  // AppleDouble resource fork sidecars (._filename)
  if (lower.startsWith("._") && lower.length > 2) return true;
  return false;
}
