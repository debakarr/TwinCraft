/**
 * Compound archive `FsPath` parsing, format detection, and path-traversal guards.
 *
 * Supported compound URL syntax:
 *   zip+browser://<root>/bundle.zip!/src/index.ts
 *   tar+desktop:///Users/me/backup.tar!/etc/config
 *   tar.gz+memory://r/backup.tar.gz!/dir/file.txt
 *   gz+memory://r/app.log.gz!/app.log
 *   zip+zip+browser://<root>/outer.zip!/inner.zip!/file.txt
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { FsError } from "../errors";
import { parseFsPath } from "../registry";
import type { FsPath } from "../types";
import {
  ArchiveError,
  type ArchiveFormat,
  type SupportedArchiveFormat,
} from "./types";

export const ARCHIVE_SCHEMES = new Set<string>(["zip", "tar", "tar.gz", "tgz", "gz"]);

export function schemeToArchiveFormat(scheme: string): SupportedArchiveFormat | null {
  const lower = scheme.toLowerCase();
  if (lower === "zip") return "zip";
  if (lower === "tar") return "tar";
  if (lower === "tar.gz" || lower === "tgz") return "tar.gz";
  if (lower === "gz") return "gz";
  return null;
}

export interface ParsedArchivePath {
  /** Outermost archive format (`zip`, `tar`, `tar.gz`, `gz`). */
  format: SupportedArchiveFormat;
  /** Outermost scheme prefix (`zip`, `tar`, `tar.gz`, `tgz`, `gz`). */
  archiveScheme: string;
  /** Full provider-qualified path of the backing archive file (may itself be an archive path). */
  archivePath: FsPath;
  /** Normalized relative entry path inside the outermost archive (`""` for archive root). */
  entryPath: string;
  /** Canonical root `FsPath` for this archive (e.g. `zip+browser://r/a.zip!`). */
  archiveRoot: FsPath;
}

/**
 * Find the index of the outermost `!` delimiter inside an `FsPath` inner string.
 * Only treats `!` followed by `/` or end-of-string as an archive boundary so
 * literal `!` characters inside filenames (like `hello!world.zip`) are preserved.
 */
export function findOutermostArchiveDelimiter(inner: string): number {
  if (inner.endsWith("!")) return inner.length - 1;
  return inner.lastIndexOf("!/");
}

/** True when `path` uses a compound archive scheme (`zip+...://`, `tar+...://`, etc.). */
export function isArchivePath(path: string | undefined | null): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  const idx = path.indexOf("://");
  if (idx <= 0) return false;
  const scheme = path.slice(0, idx).toLowerCase();
  const plus = scheme.indexOf("+");
  if (plus <= 0) return false;
  return ARCHIVE_SCHEMES.has(scheme.slice(0, plus));
}

/** Count how many archive layers are stacked in a compound `FsPath`. */
export function archiveNestingDepth(path: FsPath): number {
  const idx = path.indexOf("://");
  if (idx <= 0) return 0;
  const parts = path.slice(0, idx).toLowerCase().split("+");
  let depth = 0;
  for (const part of parts) {
    if (ARCHIVE_SCHEMES.has(part)) depth++;
    else break;
  }
  return depth;
}

/**
 * Build the canonical virtual root `FsPath` for an archive file.
 * Example: `buildArchiveRootPath("zip", "browser://d1/bundle.zip")`
 *       -> `"zip+browser://d1/bundle.zip!"`
 */
export function buildArchiveRootPath(
  format: SupportedArchiveFormat,
  archivePath: FsPath
): FsPath {
  const { providerId, inner } = parseFsPath(archivePath);
  return `${format}+${providerId}://${inner}!`;
}

/**
 * Parse a compound archive `FsPath` into its outermost format, backing archive
 * `FsPath`, and normalized inner entry path.
 */
export function parseArchivePath(path: FsPath): ParsedArchivePath {
  const { providerId, inner } = parseFsPath(path);
  const plus = providerId.indexOf("+");
  if (plus <= 0) {
    throw new FsError("ENOENT", `Not a compound archive path: "${path}".`, { path });
  }
  const archiveScheme = providerId.slice(0, plus);
  const backingScheme = providerId.slice(plus + 1);
  const format = schemeToArchiveFormat(archiveScheme);
  if (!format || !backingScheme) {
    throw new FsError("ENOENT", `Unsupported archive scheme "${archiveScheme}" in "${path}".`, {
      path,
    });
  }

  const bang = findOutermostArchiveDelimiter(inner);
  if (bang <= 0) {
    throw new FsError("ENOENT", `Archive path is missing "!/" root delimiter: "${path}".`, {
      path,
    });
  }

  const backingInner = inner.slice(0, bang);
  const rawEntry = inner.slice(bang + 1).replace(/^\/+/, "");
  const entryPath = rawEntry ? validateRelativeLookupPath(rawEntry, path) : "";
  const archivePath: FsPath = `${backingScheme}://${backingInner}`;
  const archiveRoot: FsPath = `${providerId}://${backingInner}!`;

  return {
    format,
    archiveScheme,
    archivePath,
    entryPath,
    archiveRoot,
  };
}

function validateRelativeLookupPath(raw: string, fullPath: FsPath): string {
  if (raw.includes("\0")) {
    throw new ArchiveError("PATH_TRAVERSAL", "Archive entry path must not contain NUL bytes.", {
      path: fullPath,
    });
  }
  const clean = raw.replace(/\\/g, "/");
  const out: string[] = [];
  for (const seg of clean.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      throw new ArchiveError("PATH_TRAVERSAL", `Archive entry path escapes root: "${raw}".`, {
        path: fullPath,
      });
    }
    out.push(seg);
  }
  return out.join("/");
}

/**
 * Unwrap all stacked archive layers from a compound path and return the
 * innermost non-archive backing `FsPath` (e.g. `browser://d1/outer.zip`).
 */
export function unwrapArchiveBackingPath(path: FsPath): FsPath {
  let current = path;
  let guard = 0;
  while (isArchivePath(current) && guard < 32) {
    current = parseArchivePath(current).archivePath;
    guard++;
  }
  return current;
}

/**
 * Validate and normalize a raw entry name stored inside an archive header.
 *
 * Security invariants (zip-slip guard):
 * - Rejects NUL bytes (`\0`).
 * - Rejects absolute paths (`/etc/passwd`, `\windows\...`, UNC `//host/share`).
 * - Rejects Windows drive prefixes (`C:\...`, `C:/...`, `C:foo`).
 * - Rejects any `..` traversal segment (`../x`, `a/../b`, `a/../../x`).
 * - Strips benign leading `./` segments (common in tar archives).
 *
 * Returns `null` ONLY for benign root-self entries (`.` or `./`), which callers
 * should skip as representing the archive root itself.
 */
export function normalizeArchiveEntryPath(
  rawName: string,
  archivePath?: FsPath
): { path: string; isExplicitDir: boolean } | null {
  if (typeof rawName !== "string" || rawName.length === 0) {
    throw new ArchiveError("CORRUPT_ARCHIVE", "Archive contains an entry with an empty filename.", {
      path: archivePath,
    });
  }
  if (rawName.includes("\0")) {
    throw new ArchiveError(
      "PATH_TRAVERSAL",
      `Archive entry path contains a NUL byte and was rejected.`,
      { path: archivePath }
    );
  }

  const normalized = rawName.replace(/\\/g, "/");

  if (normalized.startsWith("/")) {
    throw new ArchiveError(
      "PATH_TRAVERSAL",
      `Archive entry "${rawName}" uses an absolute path and was rejected.`,
      { path: archivePath }
    );
  }

  if (/^[a-zA-Z]:/.test(normalized)) {
    throw new ArchiveError(
      "PATH_TRAVERSAL",
      `Archive entry "${rawName}" contains a drive letter prefix and was rejected.`,
      { path: archivePath }
    );
  }

  const isExplicitDir = normalized.endsWith("/");
  const segments = normalized.split("/");
  const out: string[] = [];

  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      throw new ArchiveError(
        "PATH_TRAVERSAL",
        `Archive entry "${rawName}" attempts path traversal ("..") and was rejected.`,
        { path: archivePath }
      );
    }
    out.push(seg);
  }

  if (out.length === 0) {
    // Entry was "." or "./" — benign archive root marker.
    return null;
  }

  return {
    path: out.join("/"),
    isExplicitDir,
  };
}

/**
 * Resolve a symlink target relative to `linkParentSegments` within the archive
 * virtual root. Throws `ArchiveError("PATH_TRAVERSAL")` if the target escapes
 * outside the archive root or uses drive letters / NUL bytes / absolute host paths.
 */
export function resolveArchiveSymlinkTarget(
  linkParentSegments: readonly string[],
  rawTarget: string,
  origPath: FsPath
): string[] {
  if (!rawTarget || rawTarget.includes("\0")) {
    throw new ArchiveError("PATH_TRAVERSAL", `Invalid symlink target for "${origPath}".`, {
      path: origPath,
    });
  }
  const clean = rawTarget.replace(/\\/g, "/");
  if (clean.startsWith("/") || /^[a-zA-Z]:/.test(clean)) {
    throw new ArchiveError(
      "PATH_TRAVERSAL",
      `Symlink "${origPath}" points to an absolute path outside the archive root.`,
      { path: origPath }
    );
  }
  const stack = [...linkParentSegments];
  for (const seg of clean.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) {
        throw new ArchiveError(
          "PATH_TRAVERSAL",
          `Symlink "${origPath}" escapes outside the archive root.`,
          { path: origPath }
        );
      }
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return stack;
}

export interface DetectedArchiveFormat {
  format: ArchiveFormat | "tar.bz2" | "tar.xz" | "bz2" | "xz";
  supported: boolean;
  unsupportedReason?: string;
}

/** Detect an archive format from filename/path extension. */
export function detectArchiveFormatFromPath(path: string): DetectedArchiveFormat | null {
  const lower = path.replace(/\\/g, "/").toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    return { format: "tar.gz", supported: true };
  }
  if (lower.endsWith(".tar.bz2") || lower.endsWith(".tbz2") || lower.endsWith(".tbz")) {
    return {
      format: "tar.bz2",
      supported: false,
      unsupportedReason:
        "bzip2-compressed tar archives (.tar.bz2) are not supported yet (requires a bzip2 decoder).",
    };
  }
  if (lower.endsWith(".tar.xz") || lower.endsWith(".txz")) {
    return {
      format: "tar.xz",
      supported: false,
      unsupportedReason:
        "XZ-compressed tar archives (.tar.xz) are not supported yet (requires an XZ/LZMA2 decoder).",
    };
  }
  if (lower.endsWith(".bz2")) {
    return {
      format: "bz2",
      supported: false,
      unsupportedReason: "bzip2 archives (.bz2) are not supported yet.",
    };
  }
  if (lower.endsWith(".xz")) {
    return {
      format: "xz",
      supported: false,
      unsupportedReason: "XZ archives (.xz) are not supported yet.",
    };
  }
  if (lower.endsWith(".7z")) {
    return {
      format: "7z",
      supported: false,
      unsupportedReason: "7z archives are not supported yet (planned for phase 2).",
    };
  }
  if (lower.endsWith(".rar")) {
    return {
      format: "rar",
      supported: false,
      unsupportedReason: "RAR archives are not supported yet (planned for phase 2).",
    };
  }
  if (lower.endsWith(".zip") || lower.endsWith(".jar") || lower.endsWith(".war") || lower.endsWith(".whl")) {
    return { format: "zip", supported: true };
  }
  if (lower.endsWith(".tar")) {
    return { format: "tar", supported: true };
  }
  if (lower.endsWith(".gz")) {
    return { format: "gz", supported: true };
  }
  return null;
}

/** Detect an archive format from leading magic bytes (optionally refined by path). */
export function detectArchiveFormatFromSample(
  sample: Uint8Array,
  pathHint?: string
): DetectedArchiveFormat | null {
  if (sample.byteLength >= 4) {
    // ZIP: PK\x03\x04, empty PK\x05\x06, spanned PK\x07\x08
    if (
      sample[0] === 0x50 &&
      sample[1] === 0x4b &&
      ((sample[2] === 0x03 && sample[3] === 0x04) ||
        (sample[2] === 0x05 && sample[3] === 0x06) ||
        (sample[2] === 0x07 && sample[3] === 0x08))
    ) {
      return { format: "zip", supported: true };
    }
    // 7z: 37 7A BC AF 27 1C
    if (
      sample.byteLength >= 6 &&
      sample[0] === 0x37 &&
      sample[1] === 0x7a &&
      sample[2] === 0xbc &&
      sample[3] === 0xaf &&
      sample[4] === 0x27 &&
      sample[5] === 0x1c
    ) {
      return {
        format: "7z",
        supported: false,
        unsupportedReason: "7z archives are not supported yet (planned for phase 2).",
      };
    }
    // RAR: Rar!\x1A\x07
    if (
      sample.byteLength >= 6 &&
      sample[0] === 0x52 &&
      sample[1] === 0x61 &&
      sample[2] === 0x72 &&
      sample[3] === 0x21 &&
      sample[4] === 0x1a &&
      sample[5] === 0x07
    ) {
      return {
        format: "rar",
        supported: false,
        unsupportedReason: "RAR archives are not supported yet (planned for phase 2).",
      };
    }
    // XZ: FD 37 7A 58 5A 00
    if (
      sample.byteLength >= 6 &&
      sample[0] === 0xfd &&
      sample[1] === 0x37 &&
      sample[2] === 0x7a &&
      sample[3] === 0x58 &&
      sample[4] === 0x5a &&
      sample[5] === 0x00
    ) {
      return {
        format: "xz",
        supported: false,
        unsupportedReason: "XZ archives (.xz / .tar.xz) are not supported yet.",
      };
    }
    // BZip2: BZh[1-9]
    if (
      sample[0] === 0x42 &&
      sample[1] === 0x5a &&
      sample[2] === 0x68 &&
      sample[3] >= 0x31 &&
      sample[3] <= 0x39
    ) {
      return {
        format: "bz2",
        supported: false,
        unsupportedReason: "bzip2 archives (.bz2 / .tar.bz2) are not supported yet.",
      };
    }
  }
  // GZIP: 1F 8B
  if (sample.byteLength >= 2 && sample[0] === 0x1f && sample[1] === 0x8b) {
    const byPath = pathHint ? detectArchiveFormatFromPath(pathHint) : null;
    if (byPath && byPath.format === "tar.gz") return byPath;
    return { format: "gz", supported: true };
  }
  // USTAR tar magic at offset 257 ("ustar")
  if (
    sample.byteLength >= 263 &&
    sample[257] === 0x75 &&
    sample[258] === 0x73 &&
    sample[259] === 0x74 &&
    sample[260] === 0x61 &&
    sample[261] === 0x72
  ) {
    return { format: "tar", supported: true };
  }
  return pathHint ? detectArchiveFormatFromPath(pathHint) : null;
}

/** Return the supported format for a filename/path, or null if unsupported/not an archive. */
export function getSupportedArchiveFormat(
  path: string,
  sample?: Uint8Array
): SupportedArchiveFormat | null {
  const detected =
    (sample && sample.byteLength > 0 ? detectArchiveFormatFromSample(sample, path) : null) ??
    detectArchiveFormatFromPath(path);
  if (!detected || !detected.supported) return null;
  if (
    detected.format === "zip" ||
    detected.format === "tar" ||
    detected.format === "tar.gz" ||
    detected.format === "gz"
  ) {
    return detected.format;
  }
  return null;
}
