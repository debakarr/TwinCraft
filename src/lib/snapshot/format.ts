/**
 * Versioned folder snapshot format (`twincraft-snapshot` v1) and strict
 * untrusted-input validation (issue #24).
 *
 * Wire format: UTF-8 JSON Lines compressed with GZIP (`.tcsnap` / `.jsonl.gz`).
 *   Line 1: SnapshotHeader
 *   Lines 2..N+1: SnapshotEntry (sorted strictly in UTF-8 byte order, no duplicates)
 *   Final line (recommended): SnapshotFooter (`end: true`, entry count, entry-stream SHA-256)
 *
 * Pure, worker-safe: zero React, DOM, or Electron dependencies.
 */

import { LEGACY_SNAPSHOT_FORMAT_ID } from "@/lib/legacyNames";

export const SNAPSHOT_FORMAT_ID = "twincraft-snapshot" as const;
export const SNAPSHOT_FORMAT_VERSION = 1 as const;
export const SNAPSHOT_FILE_EXTENSION = ".tcsnap" as const;

export interface SnapshotAnnotations {
  label?: string;
  gitCommit?: string;
  host?: string;
  user?: string;
  note?: string;
}

export interface SnapshotCaptureFlags {
  includeCrc32: boolean;
  followSymlinks: boolean;
  includeEmptyDirs: boolean;
}

export interface SnapshotHeader {
  format: typeof SNAPSHOT_FORMAT_ID;
  version: typeof SNAPSHOT_FORMAT_VERSION;
  /** Display path/name of captured root — never an authorization token or raw secret. */
  root: string;
  /** ISO 8601 UTC timestamp. */
  createdAt: string;
  /** Provider identifier that produced this snapshot (e.g. `"browser"`, `"desktop"`, `"memory"`). */
  provider: string;
  options: SnapshotCaptureFlags;
  tool?: string;
  annotations?: SnapshotAnnotations;
}

export type SnapshotEntryKind = "file" | "dir" | "symlink";

export interface SnapshotEntryError {
  code: string;
  message: string;
}

export interface SnapshotEntry {
  /** Relative path with forward slashes, no leading/trailing slash, no `.` or `..` segments. */
  path: string;
  kind: SnapshotEntryKind;
  size?: number;
  mtimeMs?: number;
  mode?: number;
  attrs?: number;
  uid?: number;
  gid?: number;
  linkTarget?: string;
  crc32?: number;
  error?: SnapshotEntryError;
}

export interface SnapshotFooter {
  end: true;
  entries: number;
  errors?: number;
  totalBytes?: number;
  /** Lowercase hex SHA-256 over the canonical UTF-8 entry JSONL bytes (lines 2..N+1, each ending with `\n`). */
  sha256?: string;
}

export interface SnapshotLimits {
  /** Maximum decompressed byte length of the JSONL stream (default 512 MiB). */
  maxDecompressedBytes: number;
  /** Maximum number of manifest entries allowed (default 2,000,000). */
  maxEntries: number;
  /** Maximum byte length of a single JSONL line (default 64 KiB). */
  maxLineBytes: number;
  /** Maximum allowed decompressed/compressed ratio once `minRatioCheckBytes` is reached. */
  maxCompressionRatio: number;
  /** Minimum decompressed bytes before enforcing `maxCompressionRatio` (default 1 MiB). */
  minRatioCheckBytes: number;
  /** Maximum entries to hold in an in-memory `Map` index before requiring streaming merge-join. */
  maxIndexEntries: number;
}

export const DEFAULT_SNAPSHOT_LIMITS: Readonly<SnapshotLimits> = Object.freeze({
  maxDecompressedBytes: 512 * 1024 * 1024,
  maxEntries: 2_000_000,
  maxLineBytes: 64 * 1024,
  maxCompressionRatio: 200,
  minRatioCheckBytes: 1024 * 1024,
  maxIndexEntries: 100_000,
});

export function mergeSnapshotLimits(partial?: Partial<SnapshotLimits>): SnapshotLimits {
  if (!partial) return { ...DEFAULT_SNAPSHOT_LIMITS };
  return {
    maxDecompressedBytes: Math.max(
      1,
      partial.maxDecompressedBytes ?? DEFAULT_SNAPSHOT_LIMITS.maxDecompressedBytes
    ),
    maxEntries: Math.max(0, partial.maxEntries ?? DEFAULT_SNAPSHOT_LIMITS.maxEntries),
    maxLineBytes: Math.max(64, partial.maxLineBytes ?? DEFAULT_SNAPSHOT_LIMITS.maxLineBytes),
    maxCompressionRatio: Math.max(
      1,
      partial.maxCompressionRatio ?? DEFAULT_SNAPSHOT_LIMITS.maxCompressionRatio
    ),
    minRatioCheckBytes: Math.max(
      1,
      partial.minRatioCheckBytes ?? DEFAULT_SNAPSHOT_LIMITS.minRatioCheckBytes
    ),
    maxIndexEntries: Math.max(
      0,
      partial.maxIndexEntries ?? DEFAULT_SNAPSHOT_LIMITS.maxIndexEntries
    ),
  };
}

export type SnapshotErrorCode =
  | "INVALID_FORMAT"
  | "UNSUPPORTED_VERSION"
  | "INVALID_HEADER"
  | "INVALID_ENTRY"
  | "DUPLICATE_PATH"
  | "UNSORTED_PATH"
  | "PATH_TRAVERSAL"
  | "CORRUPT_GZIP"
  | "CHECKSUM_MISMATCH"
  | "LIMIT_EXCEEDED"
  | "ZIP_BOMB"
  | "CANCELED";

export class SnapshotError extends Error {
  readonly code: SnapshotErrorCode;
  readonly line?: number;
  override readonly cause?: unknown;

  constructor(
    code: SnapshotErrorCode,
    message: string,
    opts?: { line?: number; cause?: unknown }
  ) {
    super(message);
    this.name = "SnapshotError";
    this.code = code;
    this.line = opts?.line;
    this.cause = opts?.cause;
  }
}

export function isSnapshotError(err: unknown): err is SnapshotError {
  return (
    err instanceof SnapshotError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "SnapshotError" &&
      typeof (err as { code?: unknown }).code === "string")
  );
}

const utf8Encoder = new TextEncoder();

/**
 * Compare two strings in deterministic UTF-8 byte order.
 * Fast path for identical prefix / ASCII; falls back to UTF-8 encoding only when
 * encountering a differing non-ASCII code point above U+D7FF (surrogate pairs).
 */
export function compareUtf8ByteOrder(a: string, b: string): number {
  if (a === b) return 0;
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) {
      // For code units below surrogates (0xD800), UTF-16 order === UTF-8 byte order.
      // Surrogates (>= 0xD800) only differ from U+E000..U+FFFF in UTF-8 order.
      if (ca < 0xd800 && cb < 0xd800) {
        return ca < cb ? -1 : 1;
      }
      const ba = utf8Encoder.encode(a);
      const bb = utf8Encoder.encode(b);
      const bMin = Math.min(ba.byteLength, bb.byteLength);
      for (let k = 0; k < bMin; k++) {
        if (ba[k] !== bb[k]) return ba[k] < bb[k] ? -1 : 1;
      }
      return ba.byteLength < bb.byteLength ? -1 : ba.byteLength > bb.byteLength ? 1 : 0;
    }
  }
  return a.length < b.length ? -1 : 1;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const VALID_KINDS = new Set<string>(["file", "dir", "symlink"]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Strictly validate an untrusted snapshot entry path.
 * Rejects empty paths, NUL bytes, newlines, backslashes, absolute paths,
 * Windows drive prefixes, leading/trailing slashes, empty segments, `.` and `..`.
 */
export function validateSnapshotPath(raw: unknown, line?: number): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new SnapshotError("INVALID_ENTRY", "Snapshot entry path must be a non-empty string.", {
      line,
    });
  }
  if (raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) {
    throw new SnapshotError(
      "PATH_TRAVERSAL",
      `Snapshot entry path contains forbidden control or NUL characters.`,
      { line }
    );
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || WINDOWS_DRIVE_RE.test(raw)) {
    throw new SnapshotError(
      "PATH_TRAVERSAL",
      `Snapshot entry path "${raw}" must be relative (absolute paths are rejected).`,
      { line }
    );
  }
  if (raw.includes("\\")) {
    throw new SnapshotError(
      "PATH_TRAVERSAL",
      `Snapshot entry path "${raw}" must use forward slashes only.`,
      { line }
    );
  }
  if (raw.endsWith("/")) {
    throw new SnapshotError(
      "INVALID_ENTRY",
      `Snapshot entry path "${raw}" must not have a trailing slash.`,
      { line }
    );
  }
  const segments = raw.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new SnapshotError(
        "PATH_TRAVERSAL",
        `Snapshot entry path "${raw}" contains disallowed traversal or empty segment.`,
        { line }
      );
    }
  }
  return raw;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readOptionalFiniteNumber(
  obj: Record<string, unknown>,
  key: string,
  opts: { nonNegative?: boolean; integer?: boolean; max?: number; line?: number }
): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new SnapshotError("INVALID_ENTRY", `Field "${key}" must be a finite number.`, {
      line: opts.line,
    });
  }
  if (opts.nonNegative && v < 0) {
    throw new SnapshotError("INVALID_ENTRY", `Field "${key}" must be non-negative.`, {
      line: opts.line,
    });
  }
  if (opts.integer && !Number.isInteger(v)) {
    throw new SnapshotError("INVALID_ENTRY", `Field "${key}" must be an integer.`, {
      line: opts.line,
    });
  }
  if (opts.max !== undefined && v > opts.max) {
    throw new SnapshotError("INVALID_ENTRY", `Field "${key}" exceeds allowed range.`, {
      line: opts.line,
    });
  }
  return v;
}

function sanitizeAnnotations(raw: unknown, line?: number): SnapshotAnnotations | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new SnapshotError("INVALID_HEADER", "Header annotations must be an object.", { line });
  }
  const out: SnapshotAnnotations = {};
  for (const key of ["label", "gitCommit", "host", "user", "note"] as const) {
    const v = raw[key];
    if (v !== undefined) {
      if (typeof v !== "string" || v.includes("\0")) {
        throw new SnapshotError(
          "INVALID_HEADER",
          `Header annotation "${key}" must be a valid string.`,
          { line }
        );
      }
      out[key] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse and validate line 1 of a snapshot manifest as a `SnapshotHeader`. */
export function parseSnapshotHeaderLine(rawLine: string): SnapshotHeader {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch (err) {
    throw new SnapshotError("INVALID_HEADER", "Snapshot header is not valid JSON.", {
      line: 1,
      cause: err,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new SnapshotError("INVALID_HEADER", "Snapshot header must be a JSON object.", {
      line: 1,
    });
  }
  if (parsed.format === LEGACY_SNAPSHOT_FORMAT_ID) {
    // Snapshots written under the previous product name are read as-is and re-labelled.
    parsed.format = SNAPSHOT_FORMAT_ID;
  }
  if (parsed.format !== SNAPSHOT_FORMAT_ID) {
    throw new SnapshotError(
      "INVALID_FORMAT",
      `Unrecognized snapshot format "${String(parsed.format ?? "")}". Expected "${SNAPSHOT_FORMAT_ID}".`,
      { line: 1 }
    );
  }
  if (parsed.version !== SNAPSHOT_FORMAT_VERSION) {
    throw new SnapshotError(
      "UNSUPPORTED_VERSION",
      `Unsupported snapshot version ${String(parsed.version)}. This version supports v${SNAPSHOT_FORMAT_VERSION}.`,
      { line: 1 }
    );
  }
  if (typeof parsed.root !== "string" || parsed.root.includes("\0")) {
    throw new SnapshotError("INVALID_HEADER", 'Snapshot header "root" must be a valid string.', {
      line: 1,
    });
  }
  // Accept both `createdAt` (canonical) and `created` (alias from early spec draft)
  const createdRaw = parsed.createdAt ?? parsed.created;
  if (typeof createdRaw !== "string" || Number.isNaN(Date.parse(createdRaw))) {
    throw new SnapshotError(
      "INVALID_HEADER",
      'Snapshot header "createdAt" must be a valid ISO 8601 timestamp.',
      { line: 1 }
    );
  }
  if (typeof parsed.provider !== "string" || parsed.provider.length === 0 || parsed.provider.includes("\0")) {
    throw new SnapshotError(
      "INVALID_HEADER",
      'Snapshot header "provider" must be a non-empty string.',
      { line: 1 }
    );
  }
  if (!isPlainObject(parsed.options)) {
    throw new SnapshotError("INVALID_HEADER", 'Snapshot header "options" must be an object.', {
      line: 1,
    });
  }
  const { includeCrc32, followSymlinks, includeEmptyDirs } = parsed.options;
  if (
    typeof includeCrc32 !== "boolean" ||
    typeof followSymlinks !== "boolean" ||
    typeof includeEmptyDirs !== "boolean"
  ) {
    throw new SnapshotError(
      "INVALID_HEADER",
      'Snapshot header "options" booleans (includeCrc32, followSymlinks, includeEmptyDirs) are required.',
      { line: 1 }
    );
  }
  if (parsed.tool !== undefined && (typeof parsed.tool !== "string" || parsed.tool.includes("\0"))) {
    throw new SnapshotError("INVALID_HEADER", 'Snapshot header "tool" must be a valid string.', {
      line: 1,
    });
  }
  const annotations = sanitizeAnnotations(parsed.annotations, 1);

  return {
    format: SNAPSHOT_FORMAT_ID,
    version: SNAPSHOT_FORMAT_VERSION,
    root: parsed.root,
    createdAt: createdRaw,
    provider: parsed.provider,
    options: { includeCrc32, followSymlinks, includeEmptyDirs },
    ...(parsed.tool !== undefined ? { tool: parsed.tool } : {}),
    ...(annotations ? { annotations } : {}),
  };
}

/** Parse a JSONL body line as either a `SnapshotEntry` or a `SnapshotFooter`. */
export function parseSnapshotBodyLine(
  rawLine: string,
  lineNumber: number
): { kind: "entry"; entry: SnapshotEntry } | { kind: "footer"; footer: SnapshotFooter } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch (err) {
    throw new SnapshotError("INVALID_ENTRY", `Malformed JSON on snapshot line ${lineNumber}.`, {
      line: lineNumber,
      cause: err,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new SnapshotError("INVALID_ENTRY", `Snapshot line ${lineNumber} must be a JSON object.`, {
      line: lineNumber,
    });
  }

  if (parsed.end === true) {
    const entries = readOptionalFiniteNumber(parsed, "entries", {
      nonNegative: true,
      integer: true,
      line: lineNumber,
    });
    if (entries === undefined) {
      throw new SnapshotError("INVALID_ENTRY", 'Snapshot footer requires integer "entries" count.', {
        line: lineNumber,
      });
    }
    const errors = readOptionalFiniteNumber(parsed, "errors", {
      nonNegative: true,
      integer: true,
      line: lineNumber,
    });
    const totalBytes = readOptionalFiniteNumber(parsed, "totalBytes", {
      nonNegative: true,
      integer: true,
      line: lineNumber,
    });
    let sha256: string | undefined;
    if (parsed.sha256 !== undefined) {
      if (typeof parsed.sha256 !== "string" || !SHA256_HEX_RE.test(parsed.sha256)) {
        throw new SnapshotError("INVALID_ENTRY", 'Snapshot footer "sha256" must be 64 lowercase hex chars.', {
          line: lineNumber,
        });
      }
      sha256 = parsed.sha256;
    }
    return {
      kind: "footer",
      footer: {
        end: true,
        entries,
        ...(errors !== undefined ? { errors } : {}),
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        ...(sha256 !== undefined ? { sha256 } : {}),
      },
    };
  }

  const path = validateSnapshotPath(parsed.path, lineNumber);
  if (typeof parsed.kind !== "string" || !VALID_KINDS.has(parsed.kind)) {
    throw new SnapshotError(
      "INVALID_ENTRY",
      `Snapshot entry "${path}" has invalid kind "${String(parsed.kind)}".`,
      { line: lineNumber }
    );
  }

  const size = readOptionalFiniteNumber(parsed, "size", {
    nonNegative: true,
    integer: true,
    line: lineNumber,
  });
  const mtimeMs = readOptionalFiniteNumber(parsed, "mtimeMs", { line: lineNumber });
  const mode = readOptionalFiniteNumber(parsed, "mode", {
    nonNegative: true,
    integer: true,
    line: lineNumber,
  });
  const attrs = readOptionalFiniteNumber(parsed, "attrs", {
    nonNegative: true,
    integer: true,
    line: lineNumber,
  });
  const uid = readOptionalFiniteNumber(parsed, "uid", {
    nonNegative: true,
    integer: true,
    line: lineNumber,
  });
  const gid = readOptionalFiniteNumber(parsed, "gid", {
    nonNegative: true,
    integer: true,
    line: lineNumber,
  });
  const crc32 = readOptionalFiniteNumber(parsed, "crc32", {
    nonNegative: true,
    integer: true,
    max: 0xffffffff,
    line: lineNumber,
  });

  let linkTarget: string | undefined;
  if (parsed.linkTarget !== undefined) {
    if (typeof parsed.linkTarget !== "string" || parsed.linkTarget.includes("\0")) {
      throw new SnapshotError(
        "INVALID_ENTRY",
        `Snapshot entry "${path}" has invalid linkTarget.`,
        { line: lineNumber }
      );
    }
    linkTarget = parsed.linkTarget;
  }

  let error: SnapshotEntryError | undefined;
  if (parsed.error !== undefined) {
    if (
      !isPlainObject(parsed.error) ||
      typeof parsed.error.code !== "string" ||
      typeof parsed.error.message !== "string"
    ) {
      throw new SnapshotError("INVALID_ENTRY", `Snapshot entry "${path}" has invalid error field.`, {
        line: lineNumber,
      });
    }
    error = { code: parsed.error.code, message: parsed.error.message };
  }

  const entry: SnapshotEntry = {
    path,
    kind: parsed.kind as SnapshotEntryKind,
    ...(size !== undefined ? { size } : {}),
    ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(attrs !== undefined ? { attrs } : {}),
    ...(uid !== undefined ? { uid } : {}),
    ...(gid !== undefined ? { gid } : {}),
    ...(linkTarget !== undefined ? { linkTarget } : {}),
    ...(crc32 !== undefined ? { crc32 } : {}),
    ...(error !== undefined ? { error } : {}),
  };

  return { kind: "entry", entry };
}

/** Deterministic JSON serialization of `SnapshotHeader` (canonical key order, trailing `\n`). */
export function serializeSnapshotHeader(header: SnapshotHeader): string {
  const obj: Record<string, unknown> = {
    format: SNAPSHOT_FORMAT_ID,
    version: SNAPSHOT_FORMAT_VERSION,
    root: header.root,
    createdAt: header.createdAt,
    provider: header.provider,
    options: {
      includeCrc32: header.options.includeCrc32,
      followSymlinks: header.options.followSymlinks,
      includeEmptyDirs: header.options.includeEmptyDirs,
    },
  };
  if (header.tool !== undefined) obj.tool = header.tool;
  if (header.annotations && Object.keys(header.annotations).length > 0) {
    const ann: Record<string, string> = {};
    for (const k of ["label", "gitCommit", "host", "user", "note"] as const) {
      if (header.annotations[k] !== undefined) ann[k] = header.annotations[k]!;
    }
    if (Object.keys(ann).length > 0) obj.annotations = ann;
  }
  return `${JSON.stringify(obj)}\n`;
}

/** Deterministic JSON serialization of `SnapshotEntry` (omits undefined fields, trailing `\n`). */
export function serializeSnapshotEntry(entry: SnapshotEntry): string {
  const obj: Record<string, unknown> = {
    path: entry.path,
    kind: entry.kind,
  };
  if (entry.size !== undefined) obj.size = entry.size;
  if (entry.mtimeMs !== undefined) obj.mtimeMs = entry.mtimeMs;
  if (entry.mode !== undefined) obj.mode = entry.mode;
  if (entry.attrs !== undefined) obj.attrs = entry.attrs;
  if (entry.uid !== undefined) obj.uid = entry.uid;
  if (entry.gid !== undefined) obj.gid = entry.gid;
  if (entry.linkTarget !== undefined) obj.linkTarget = entry.linkTarget;
  if (entry.crc32 !== undefined) obj.crc32 = entry.crc32 >>> 0;
  if (entry.error !== undefined) {
    obj.error = { code: entry.error.code, message: entry.error.message };
  }
  return `${JSON.stringify(obj)}\n`;
}

/** Deterministic JSON serialization of `SnapshotFooter` (trailing `\n`). */
export function serializeSnapshotFooter(footer: SnapshotFooter): string {
  const obj: Record<string, unknown> = {
    end: true,
    entries: footer.entries,
  };
  if (footer.errors !== undefined) obj.errors = footer.errors;
  if (footer.totalBytes !== undefined) obj.totalBytes = footer.totalBytes;
  if (footer.sha256 !== undefined) obj.sha256 = footer.sha256;
  return `${JSON.stringify(obj)}\n`;
}

/** Build default snapshot filename: `<root>-YYYYMMDD-HHmmss.tcsnap`. */
export function defaultSnapshotFilename(rootDisplayName: string, now: Date = new Date()): string {
  const clean = rootDisplayName
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .pop() ?? "snapshot";
  const safeBase =
    clean
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "snapshot";
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${safeBase}-${stamp}${SNAPSHOT_FILE_EXTENSION}`;
}
