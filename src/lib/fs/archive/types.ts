/**
 * Core archive types, limits, and typed errors (issue #16).
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { FsError, type FsErrorCode } from "../errors";
import type { FileSystemProvider, FsPath } from "../types";

export type ArchiveFormat = "zip" | "tar" | "tar.gz" | "gz" | "7z" | "rar";

export type SupportedArchiveFormat = "zip" | "tar" | "tar.gz" | "gz";

export type ArchiveCompression =
  | "store"
  | "deflate"
  | "deflate64"
  | "bzip2"
  | "lzma"
  | "zstd"
  | "other";

export interface ArchiveEntry {
  /** Normalized relative path inside the archive (no leading/trailing slash). */
  path: string;
  kind: "file" | "dir" | "symlink";
  size: number;
  compressedSize?: number;
  mtimeMs?: number;
  mode?: number;
  crc32?: number;
  compression?: ArchiveCompression;
  encrypted?: boolean;
  linkTarget?: string;
}

export interface ArchiveWarning {
  code: "DUPLICATE_ENTRY" | "UNSUPPORTED_ENTRY_TYPE" | "SPARSE_ENTRY" | "SKIPPED_SYMLINK";
  path: string;
  message: string;
}

export interface ArchiveReadOptions {
  offset?: number;
  length?: number;
  signal?: AbortSignal;
  /** Verify CRC-32 when reading a full entry (defaults to reader option, true). */
  verifyCrc?: boolean;
}

export interface ArchiveReader {
  readonly format: ArchiveFormat;
  /** Non-fatal warnings collected while indexing (e.g. duplicate entries, skipped devices). */
  readonly warnings?: readonly ArchiveWarning[];
  list(): Promise<ArchiveEntry[]>;
  /** Random access read of one entry. */
  read(path: string, opts?: ArchiveReadOptions): Promise<ReadableStream<Uint8Array>>;
  close(): Promise<void>;
}

export interface ArchiveProvider extends FileSystemProvider {
  /** The archive itself, for nesting and display. */
  readonly archivePath: FsPath;
  readonly format: ArchiveReader["format"];
  getWarnings?(): readonly ArchiveWarning[];
  getEntryMeta?(path: FsPath): Promise<ArchiveEntry | undefined>;
  close?(): Promise<void>;
}

export interface ArchiveLimits {
  /** Maximum number of entries allowed in an archive (default 100,000). */
  maxEntries: number;
  /** Maximum sum of uncompressed entry sizes across the archive (default 8 GiB). */
  maxTotalUncompressedBytes: number;
  /** Maximum uncompressed size of any single entry (default 8 GiB). */
  maxEntryUncompressedBytes: number;
  /** Maximum uncompressed:compressed ratio for entries >= `minRatioCheckBytes` (default 1000). */
  maxCompressionRatio: number;
  /** Minimum uncompressed byte threshold before compression ratio is enforced (default 64 KiB). */
  minRatioCheckBytes: number;
  /** Maximum nested archive depth (default 8). */
  maxNestingDepth: number;
}

export const DEFAULT_ARCHIVE_LIMITS: Readonly<ArchiveLimits> = {
  maxEntries: 100_000,
  maxTotalUncompressedBytes: 8 * 1024 * 1024 * 1024,
  maxEntryUncompressedBytes: 8 * 1024 * 1024 * 1024,
  maxCompressionRatio: 1000,
  minRatioCheckBytes: 64 * 1024,
  maxNestingDepth: 8,
};

export interface ArchiveOpenOptions {
  limits?: Partial<ArchiveLimits>;
  /** Filename decoding mode for ZIP entries without UTF-8 flag bit 11 (default `"auto"` -> CP437). */
  filenameEncoding?: "auto" | "utf-8" | "cp437";
  /** Whether to verify CRC-32 on full entry reads (default `true`). */
  verifyCrc?: boolean;
  /** Optional cancellation signal for initial indexing. */
  signal?: AbortSignal;
}

export type ArchiveOpenBehavior = "open-as-folder" | "treat-as-file" | "ask";

export type ArchiveOpenSettings = Record<SupportedArchiveFormat, ArchiveOpenBehavior>;

export const DEFAULT_ARCHIVE_OPEN_SETTINGS: Readonly<ArchiveOpenSettings> = {
  zip: "open-as-folder",
  tar: "open-as-folder",
  "tar.gz": "open-as-folder",
  gz: "open-as-folder",
};

export interface ArchiveProgress {
  doneEntries: number;
  totalEntries: number;
  doneBytes: number;
  totalBytes: number;
  currentPath?: string;
}

export type ArchiveErrorCode =
  | "PATH_TRAVERSAL"
  | "ZIP_BOMB"
  | "ENCRYPTED"
  | "UNSUPPORTED_COMPRESSION"
  | "UNSUPPORTED_FORMAT"
  | "CORRUPT_ARCHIVE"
  | "BAD_CRC"
  | "SPARSE_UNSUPPORTED"
  | "NESTING_LIMIT"
  | "READ_ONLY";

const ARCHIVE_TO_FS_CODE: Record<ArchiveErrorCode, FsErrorCode> = {
  PATH_TRAVERSAL: "EACCES",
  ZIP_BOMB: "EACCES",
  NESTING_LIMIT: "EACCES",
  ENCRYPTED: "EPERM",
  UNSUPPORTED_COMPRESSION: "EPERM",
  UNSUPPORTED_FORMAT: "EPERM",
  SPARSE_UNSUPPORTED: "EPERM",
  READ_ONLY: "EPERM",
  CORRUPT_ARCHIVE: "EIO",
  BAD_CRC: "EIO",
};

/**
 * Typed archive error subclassing `FsError` so callers using generic provider
 * error handling receive standard `FsErrorCode`s while archive-aware callers
 * can inspect `archiveCode`.
 */
export class ArchiveError extends FsError {
  readonly archiveCode: ArchiveErrorCode;

  constructor(
    archiveCode: ArchiveErrorCode,
    message: string,
    opts?: { path?: string; cause?: unknown }
  ) {
    super(ARCHIVE_TO_FS_CODE[archiveCode], message, opts);
    this.name = "ArchiveError";
    this.archiveCode = archiveCode;
  }
}

export function isArchiveError(err: unknown): err is ArchiveError {
  return err instanceof ArchiveError;
}

export function mergeArchiveLimits(partial?: Partial<ArchiveLimits>): ArchiveLimits {
  if (!partial) return { ...DEFAULT_ARCHIVE_LIMITS };
  return {
    maxEntries: partial.maxEntries ?? DEFAULT_ARCHIVE_LIMITS.maxEntries,
    maxTotalUncompressedBytes:
      partial.maxTotalUncompressedBytes ?? DEFAULT_ARCHIVE_LIMITS.maxTotalUncompressedBytes,
    maxEntryUncompressedBytes:
      partial.maxEntryUncompressedBytes ?? DEFAULT_ARCHIVE_LIMITS.maxEntryUncompressedBytes,
    maxCompressionRatio: partial.maxCompressionRatio ?? DEFAULT_ARCHIVE_LIMITS.maxCompressionRatio,
    minRatioCheckBytes: partial.minRatioCheckBytes ?? DEFAULT_ARCHIVE_LIMITS.minRatioCheckBytes,
    maxNestingDepth: partial.maxNestingDepth ?? DEFAULT_ARCHIVE_LIMITS.maxNestingDepth,
  };
}
