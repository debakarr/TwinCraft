/**
 * Central-directory-only ZIP & ZIP64 archive reader (issue #16).
 *
 * - Parses EOCD (backward scan up to 64 KiB + 22 bytes) and ZIP64 EOCD
 *   locator/record without reading or decompressing any file payloads.
 * - Supports UTF-8 (flag bit 11), Info-ZIP Unicode Path (0x7075), and CP437
 *   fallback with encoding override.
 * - Supports data descriptors (flag bit 3) by trusting central-directory sizes.
 * - Streams `store` (O(1) range slice) and `deflate` (`DecompressionStream`
 *   with pure-JS fallback) with dynamic zip-bomb guards and optional CRC-32.
 * - Rejects zip-slip traversal, malformed offsets, and bombs; reports clear
 *   per-entry errors for encryption and unsupported compression methods.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { checkAborted, FsError } from "../errors";
import { bytesToStream, readStreamBytes } from "../streams";
import type { FsPath } from "../types";
import { BoundedChunkCache, validateRange, type RandomAccessSource } from "./byteSource";
import {
  createGuardedEntryStream,
  createInflateRawTransform,
  decodeArchiveFilename,
  crc32,
  pipeDecompressStream,
} from "./codec";
import { normalizeArchiveEntryPath } from "./paths";
import {
  ArchiveError,
  mergeArchiveLimits,
  type ArchiveCompression,
  type ArchiveEntry,
  type ArchiveLimits,
  type ArchiveOpenOptions,
  type ArchiveReader,
  type ArchiveReadOptions,
  type ArchiveWarning,
} from "./types";

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const MAX_COMMENT_BYTES = 65535;
const EOCD_MIN_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
const MAX_SYMLINK_TARGET_BYTES = 4096;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export interface ZipCentralDirRecord {
  entry: ArchiveEntry;
  compressionMethod: number;
  flags: number;
  versionMadeBy: number;
  externalAttrs: number;
  dosTime: number;
  dosDate: number;
  localHeaderOffset: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
}

function mapCompressionMethod(method: number): ArchiveCompression {
  switch (method) {
    case 0:
      return "store";
    case 8:
      return "deflate";
    case 9:
      return "deflate64";
    case 12:
      return "bzip2";
    case 14:
      return "lzma";
    case 93:
      return "zstd";
    default:
      return "other";
  }
}

function dosDateTimeToMs(dosTime: number, dosDate: number): number {
  if (dosDate === 0 && dosTime === 0) return 0;
  const second = (dosTime & 0x1f) * 2;
  const minute = (dosTime >> 5) & 0x3f;
  const hour = (dosTime >> 11) & 0x1f;
  const day = Math.max(1, dosDate & 0x1f);
  const month = Math.max(1, (dosDate >> 5) & 0x0f) - 1;
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  return Date.UTC(year, month, day, hour, minute, second);
}

function safeBigIntToNumber(val: bigint, label: string, path: FsPath): number {
  if (val < 0n || val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ArchiveError("CORRUPT_ARCHIVE", `ZIP64 ${label} exceeds safe integer range.`, {
      path,
    });
  }
  return Number(val);
}

interface ParsedEocd {
  totalEntries: number;
  cdSize: number;
  cdOffset: number;
}

async function locateEocd(
  source: RandomAccessSource,
  signal?: AbortSignal
): Promise<ParsedEocd> {
  if (source.size < EOCD_MIN_BYTES) {
    throw new ArchiveError(
      "CORRUPT_ARCHIVE",
      `Archive "${source.path}" is too small to be a valid ZIP file (${source.size} bytes).`,
      { path: source.path }
    );
  }

  const tailLen = Math.min(source.size, MAX_COMMENT_BYTES + EOCD_MIN_BYTES + ZIP64_LOCATOR_BYTES);
  const tailOffset = source.size - tailLen;
  const tail = await source.readRange(tailOffset, tailLen, signal);
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  let eocdPos = -1;
  for (let i = tail.byteLength - EOCD_MIN_BYTES; i >= 0; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + EOCD_MIN_BYTES + commentLen === tail.byteLength) {
        eocdPos = i;
        break;
      }
    }
  }

  if (eocdPos < 0) {
    throw new ArchiveError(
      "CORRUPT_ARCHIVE",
      `End of Central Directory signature not found in "${source.path}".`,
      { path: source.path }
    );
  }

  let totalEntries = view.getUint16(eocdPos + 10, true);
  let cdSize = view.getUint32(eocdPos + 12, true);
  let cdOffset = view.getUint32(eocdPos + 16, true);
  const eocdAbsOffset = tailOffset + eocdPos;

  const needsZip64 =
    totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;

  // Check for ZIP64 EOCD Locator immediately before EOCD
  if (eocdAbsOffset >= ZIP64_LOCATOR_BYTES) {
    let locBytes: Uint8Array;
    if (eocdPos >= ZIP64_LOCATOR_BYTES) {
      locBytes = tail.subarray(eocdPos - ZIP64_LOCATOR_BYTES, eocdPos);
    } else {
      locBytes = await source.readRange(
        eocdAbsOffset - ZIP64_LOCATOR_BYTES,
        ZIP64_LOCATOR_BYTES,
        signal
      );
    }
    const locView = new DataView(locBytes.buffer, locBytes.byteOffset, locBytes.byteLength);
    if (locView.getUint32(0, true) === SIG_ZIP64_LOCATOR) {
      const zip64EocdOffset = safeBigIntToNumber(
        locView.getBigUint64(8, true),
        "EOCD offset",
        source.path
      );
      validateRange(zip64EocdOffset, 56, source.size, source.path);
      const z64 = await source.readRange(zip64EocdOffset, 56, signal);
      const z64View = new DataView(z64.buffer, z64.byteOffset, z64.byteLength);
      if (z64View.getUint32(0, true) !== SIG_ZIP64_EOCD) {
        throw new ArchiveError("CORRUPT_ARCHIVE", "Invalid ZIP64 EOCD record signature.", {
          path: source.path,
        });
      }
      totalEntries = safeBigIntToNumber(
        z64View.getBigUint64(32, true),
        "entry count",
        source.path
      );
      cdSize = safeBigIntToNumber(
        z64View.getBigUint64(40, true),
        "central directory size",
        source.path
      );
      cdOffset = safeBigIntToNumber(
        z64View.getBigUint64(48, true),
        "central directory offset",
        source.path
      );
    } else if (needsZip64) {
      throw new ArchiveError(
        "CORRUPT_ARCHIVE",
        "ZIP64 sentinel values present without a valid ZIP64 EOCD locator.",
        { path: source.path }
      );
    }
  } else if (needsZip64) {
    throw new ArchiveError(
      "CORRUPT_ARCHIVE",
      "ZIP64 sentinel values present in truncated archive.",
      { path: source.path }
    );
  }

  validateRange(cdOffset, cdSize, source.size, source.path);
  return { totalEntries, cdSize, cdOffset };
}

export class ZipArchiveReader implements ArchiveReader {
  readonly format = "zip" as const;
  private readonly source: RandomAccessSource;
  private readonly limits: ArchiveLimits;
  private readonly filenameEncoding: "auto" | "utf-8" | "cp437";
  private readonly verifyCrcDefault: boolean;
  private readonly chunkCache: BoundedChunkCache;
  private readonly _warnings: ArchiveWarning[] = [];

  private records: ZipCentralDirRecord[] | null = null;
  private byPath: Map<string, ZipCentralDirRecord> | null = null;
  private closed = false;

  constructor(source: RandomAccessSource, opts?: ArchiveOpenOptions) {
    this.source = source;
    this.limits = mergeArchiveLimits(opts?.limits);
    this.filenameEncoding = opts?.filenameEncoding ?? "auto";
    this.verifyCrcDefault = opts?.verifyCrc ?? true;
    this.chunkCache = new BoundedChunkCache();
  }

  get warnings(): readonly ArchiveWarning[] {
    return this._warnings;
  }

  get archiveSize(): number {
    return this.source.size;
  }

  private async ensureIndexed(signal?: AbortSignal): Promise<void> {
    if (this.records && this.byPath) return;
    checkAborted(signal, this.source.path);

    const eocd = await locateEocd(this.source, signal);
    if (eocd.totalEntries > this.limits.maxEntries) {
      throw new ArchiveError(
        "ZIP_BOMB",
        `Archive contains ${eocd.totalEntries} entries, exceeding safety limit (${this.limits.maxEntries}).`,
        { path: this.source.path }
      );
    }

    const records: ZipCentralDirRecord[] = [];
    const byPath = new Map<string, ZipCentralDirRecord>();
    this._warnings.length = 0;

    if (eocd.cdSize === 0 || eocd.totalEntries === 0) {
      this.records = records;
      this.byPath = byPath;
      return;
    }

    const cdBytes = await this.source.readRange(eocd.cdOffset, eocd.cdSize, signal);
    const view = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);

    let pos = 0;
    let totalUncompressed = 0;
    let parsedCount = 0;

    while (pos < cdBytes.byteLength) {
      if (pos + 46 > cdBytes.byteLength) {
        throw new ArchiveError("CORRUPT_ARCHIVE", "Truncated ZIP central directory header.", {
          path: this.source.path,
        });
      }
      if (view.getUint32(pos, true) !== SIG_CENTRAL_DIR) {
        throw new ArchiveError(
          "CORRUPT_ARCHIVE",
          `Invalid central directory header signature at offset ${eocd.cdOffset + pos}.`,
          { path: this.source.path }
        );
      }

      parsedCount++;
      if (parsedCount > this.limits.maxEntries) {
        throw new ArchiveError(
          "ZIP_BOMB",
          `Archive exceeds maximum entry limit (${this.limits.maxEntries}).`,
          { path: this.source.path }
        );
      }

      const versionMadeBy = view.getUint16(pos + 4, true);
      const flags = view.getUint16(pos + 8, true);
      const compressionMethod = view.getUint16(pos + 10, true);
      const dosTime = view.getUint16(pos + 12, true);
      const dosDate = view.getUint16(pos + 14, true);
      const entryCrc = view.getUint32(pos + 16, true);
      let compressedSize = view.getUint32(pos + 20, true);
      let uncompressedSize = view.getUint32(pos + 24, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const externalAttrs = view.getUint32(pos + 38, true);
      let localHeaderOffset = view.getUint32(pos + 42, true);

      const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
      if (headerEnd > cdBytes.byteLength) {
        throw new ArchiveError(
          "CORRUPT_ARCHIVE",
          "ZIP central directory entry extends past central directory boundary.",
          { path: this.source.path }
        );
      }

      const rawNameBytes = cdBytes.subarray(pos + 46, pos + 46 + nameLen);
      const extraBytes = cdBytes.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);

      let mtimeMs = dosDateTimeToMs(dosTime, dosDate);
      let decodedName = decodeArchiveFilename(
        rawNameBytes,
        (flags & 0x0800) !== 0,
        this.filenameEncoding
      );

      // Parse extra fields: ZIP64 (0x0001), Extended Timestamp (0x5455), Unicode Path (0x7075)
      if (extraBytes.byteLength >= 4) {
        const extraView = new DataView(
          extraBytes.buffer,
          extraBytes.byteOffset,
          extraBytes.byteLength
        );
        let ep = 0;
        while (ep + 4 <= extraBytes.byteLength) {
          const headerId = extraView.getUint16(ep, true);
          const dataSize = extraView.getUint16(ep + 2, true);
          const dataStart = ep + 4;
          const dataEnd = dataStart + dataSize;
          if (dataEnd > extraBytes.byteLength) break;

          if (headerId === 0x0001) {
            let zp = dataStart;
            if (uncompressedSize === 0xffffffff && zp + 8 <= dataEnd) {
              uncompressedSize = safeBigIntToNumber(
                extraView.getBigUint64(zp, true),
                "entry uncompressed size",
                this.source.path
              );
              zp += 8;
            }
            if (compressedSize === 0xffffffff && zp + 8 <= dataEnd) {
              compressedSize = safeBigIntToNumber(
                extraView.getBigUint64(zp, true),
                "entry compressed size",
                this.source.path
              );
              zp += 8;
            }
            if (localHeaderOffset === 0xffffffff && zp + 8 <= dataEnd) {
              localHeaderOffset = safeBigIntToNumber(
                extraView.getBigUint64(zp, true),
                "entry local header offset",
                this.source.path
              );
              zp += 8;
            }
          } else if (headerId === 0x5455 && dataSize >= 5) {
            const tsFlags = extraBytes[dataStart];
            if ((tsFlags & 0x01) !== 0) {
              mtimeMs = extraView.getInt32(dataStart + 1, true) * 1000;
            }
          } else if (headerId === 0x7075 && dataSize >= 5 && this.filenameEncoding === "auto") {
            const version = extraBytes[dataStart];
            const nameCrc = extraView.getUint32(dataStart + 1, true);
            if (version === 1 && nameCrc === crc32(rawNameBytes)) {
              decodedName = utf8Decoder.decode(extraBytes.subarray(dataStart + 5, dataEnd));
            }
          }

          ep = dataEnd;
        }
      }

      pos = headerEnd;

      // Security: validate path against zip-slip traversal
      const norm = normalizeArchiveEntryPath(decodedName, this.source.path);
      if (!norm) continue;

      // Validate local header offset bounds
      if (localHeaderOffset < 0 || localHeaderOffset + 30 > this.source.size) {
        throw new ArchiveError(
          "CORRUPT_ARCHIVE",
          `Entry "${norm.path}" has out-of-bounds local header offset (${localHeaderOffset}).`,
          { path: this.source.path }
        );
      }

      // Duplicate entry handling: keep first, record warning, do not silently merge
      if (byPath.has(norm.path)) {
        this._warnings.push({
          code: "DUPLICATE_ENTRY",
          path: norm.path,
          message: `Duplicate archive entry "${norm.path}" skipped; keeping first occurrence.`,
        });
        continue;
      }

      const isUnix = (versionMadeBy >>> 8) === 3;
      const unixMode = isUnix ? (externalAttrs >>> 16) & 0xffff : 0;
      const fileType = unixMode & 0o170000;
      const isSymlink = isUnix && fileType === 0o120000;
      const isDir = norm.isExplicitDir || (isUnix && fileType === 0o040000);
      const kind: ArchiveEntry["kind"] = isSymlink ? "symlink" : isDir ? "dir" : "file";

      const encrypted = (flags & 0x0001) !== 0 || compressionMethod === 99;
      const compression = mapCompressionMethod(compressionMethod);

      // Security: static decompression bomb limits
      if (kind === "file") {
        if (uncompressedSize > this.limits.maxEntryUncompressedBytes) {
          throw new ArchiveError(
            "ZIP_BOMB",
            `Entry "${norm.path}" declares ${uncompressedSize} bytes, exceeding safety limit (${this.limits.maxEntryUncompressedBytes}).`,
            { path: this.source.path }
          );
        }
        totalUncompressed += uncompressedSize;
        if (totalUncompressed > this.limits.maxTotalUncompressedBytes) {
          throw new ArchiveError(
            "ZIP_BOMB",
            `Archive total uncompressed size (${totalUncompressed} bytes) exceeds safety limit (${this.limits.maxTotalUncompressedBytes}).`,
            { path: this.source.path }
          );
        }
        if (
          uncompressedSize >= this.limits.minRatioCheckBytes &&
          uncompressedSize / Math.max(1, compressedSize) > this.limits.maxCompressionRatio
        ) {
          throw new ArchiveError(
            "ZIP_BOMB",
            `Entry "${norm.path}" has suspicious compression ratio (${Math.round(uncompressedSize / Math.max(1, compressedSize))}:1 > ${this.limits.maxCompressionRatio}:1).`,
            { path: this.source.path }
          );
        }
      }

      const mode = isUnix && (unixMode & 0o7777) !== 0 ? unixMode & 0o7777 : undefined;
      const entry: ArchiveEntry = {
        path: norm.path,
        kind,
        size: kind === "dir" ? 0 : uncompressedSize,
        compressedSize,
        mtimeMs,
        ...(mode !== undefined ? { mode } : {}),
        crc32: entryCrc,
        compression,
        ...(encrypted ? { encrypted: true } : {}),
      };

      const rec: ZipCentralDirRecord = {
        entry,
        compressionMethod,
        flags,
        versionMadeBy,
        externalAttrs,
        dosTime,
        dosDate,
        localHeaderOffset,
        compressedSize,
        uncompressedSize,
        crc32: entryCrc,
      };
      records.push(rec);
      byPath.set(norm.path, rec);
    }

    // Resolve tiny symlink targets on index (never decompresses regular files)
    for (const rec of records) {
      if (rec.entry.kind === "symlink" && !rec.entry.encrypted && rec.uncompressedSize <= MAX_SYMLINK_TARGET_BYTES) {
        try {
          const stream = await this.openRecordStream(rec, { verifyCrc: false, signal });
          const targetBytes = await readStreamBytes(stream, {
            maxBytes: MAX_SYMLINK_TARGET_BYTES,
            signal,
          });
          rec.entry.linkTarget = utf8Decoder.decode(targetBytes);
        } catch {
          // Leave linkTarget undefined if unreadable.
        }
      }
    }

    this.records = records;
    this.byPath = byPath;
  }

  /** Return all parsed central-directory records (used by `zipWriter` to copy unchanged entries raw). */
  async getRecords(signal?: AbortSignal): Promise<readonly ZipCentralDirRecord[]> {
    await this.ensureIndexed(signal);
    return this.records!;
  }

  /** Locate raw compressed data `[dataOffset, dataOffset + compressedSize)` for a record. */
  async resolveDataSpan(
    rec: ZipCentralDirRecord,
    signal?: AbortSignal
  ): Promise<{ dataOffset: number; compressedSize: number }> {
    validateRange(rec.localHeaderOffset, 30, this.source.size, this.source.path);
    const lfh = await this.source.readRange(rec.localHeaderOffset, 30, signal);
    const lfhView = new DataView(lfh.buffer, lfh.byteOffset, lfh.byteLength);
    if (lfhView.getUint32(0, true) !== SIG_LOCAL_FILE) {
      throw new ArchiveError(
        "CORRUPT_ARCHIVE",
        `Invalid local file header signature for "${rec.entry.path}" at offset ${rec.localHeaderOffset}.`,
        { path: rec.entry.path }
      );
    }
    const lfhNameLen = lfhView.getUint16(26, true);
    const lfhExtraLen = lfhView.getUint16(28, true);
    const dataOffset = rec.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    validateRange(dataOffset, rec.compressedSize, this.source.size, this.source.path);
    return { dataOffset, compressedSize: rec.compressedSize };
  }

  /** Read raw compressed bytes for an entry (used by streaming ZIP update). */
  async readRawEntryStream(
    rec: ZipCentralDirRecord,
    signal?: AbortSignal
  ): Promise<ReadableStream<Uint8Array>> {
    const { dataOffset, compressedSize } = await this.resolveDataSpan(rec, signal);
    return this.source.readStream(dataOffset, compressedSize, signal);
  }

  async list(signal?: AbortSignal): Promise<ArchiveEntry[]> {
    if (this.closed) {
      throw new FsError("EIO", "Archive reader is closed.", { path: this.source.path });
    }
    await this.ensureIndexed(signal);
    return this.records!.map((r) => ({ ...r.entry }));
  }

  private async openRecordStream(
    rec: ZipCentralDirRecord,
    opts?: ArchiveReadOptions
  ): Promise<ReadableStream<Uint8Array>> {
    const signal = opts?.signal;
    checkAborted(signal, rec.entry.path);

    if (rec.entry.encrypted) {
      throw new ArchiveError(
        "ENCRYPTED",
        `Encrypted archive entry "${rec.entry.path}" is not supported.`,
        { path: rec.entry.path }
      );
    }

    if (rec.compressionMethod !== 0 && rec.compressionMethod !== 8) {
      throw new ArchiveError(
        "UNSUPPORTED_COMPRESSION",
        `Unsupported compression method "${rec.entry.compression}" (code ${rec.compressionMethod}) for "${rec.entry.path}".`,
        { path: rec.entry.path }
      );
    }

    const offset = Math.max(0, opts?.offset ?? 0);
    const length = opts?.length !== undefined ? Math.max(0, opts.length) : undefined;
    const verifyCrc = opts?.verifyCrc ?? this.verifyCrcDefault;

    if (rec.uncompressedSize === 0 || offset >= rec.uncompressedSize || length === 0) {
      return bytesToStream(new Uint8Array(0), { signal });
    }

    // Fast path: check bounded LRU cache for small previously-decompressed entries
    const cacheKey = rec.entry.path;
    const cached = this.chunkCache.get(cacheKey);
    if (cached) {
      return bytesToStream(cached, { offset, length, signal });
    }

    const { dataOffset, compressedSize } = await this.resolveDataSpan(rec, signal);

    if (rec.compressionMethod === 0) {
      // Stored entry: O(1) direct byte-range streaming!
      const isFullRead = offset === 0 && (length === undefined || length >= rec.uncompressedSize);
      const sliceOffset = dataOffset + offset;
      const sliceLen =
        length !== undefined
          ? Math.min(length, rec.uncompressedSize - offset)
          : rec.uncompressedSize - offset;
      const rawStream = await this.source.readStream(sliceOffset, sliceLen, signal);
      if (isFullRead && verifyCrc) {
        return createGuardedEntryStream(rawStream, {
          path: rec.entry.path,
          limits: this.limits,
          compressedSize,
          expectedSize: rec.uncompressedSize,
          expectedCrc32: rec.crc32,
          verifyCrc: true,
          signal,
        });
      }
      return rawStream;
    }

    // Deflated entry: stream compressed bytes -> inflate-raw -> bomb guard + CRC + range slice
    const compressedStream = await this.source.readStream(dataOffset, compressedSize, signal);
    const inflate = createInflateRawTransform(
      Math.min(rec.uncompressedSize, this.limits.maxEntryUncompressedBytes)
    );
    const inflated = pipeDecompressStream(compressedStream, inflate, signal);

    // For small deflated entries being read in full, cache decompressed bytes in LRU on completion
    const shouldCache =
      offset === 0 &&
      length === undefined &&
      rec.uncompressedSize <= 256 * 1024;

    const guarded = createGuardedEntryStream(inflated, {
      path: rec.entry.path,
      limits: this.limits,
      compressedSize,
      expectedSize: rec.uncompressedSize,
      expectedCrc32: rec.crc32,
      verifyCrc,
      offset,
      length,
      signal,
    });

    if (!shouldCache) {
      return guarded;
    }

    const collected: Uint8Array[] = [];
    let collectedLen = 0;
    const cache = this.chunkCache;
    return guarded.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          collected.push(chunk);
          collectedLen += chunk.byteLength;
          controller.enqueue(chunk);
        },
        flush() {
          const full = new Uint8Array(collectedLen);
          let p = 0;
          for (const c of collected) {
            full.set(c, p);
            p += c.byteLength;
          }
          cache.set(cacheKey, full);
        },
      })
    );
  }

  async read(entryPath: string, opts?: ArchiveReadOptions): Promise<ReadableStream<Uint8Array>> {
    if (this.closed) {
      throw new FsError("EIO", "Archive reader is closed.", { path: entryPath });
    }
    checkAborted(opts?.signal, entryPath);
    await this.ensureIndexed(opts?.signal);
    const clean = entryPath.replace(/^\/+|\/+$/g, "");
    const rec = this.byPath!.get(clean);
    if (!rec) {
      throw new FsError("ENOENT", `Archive entry not found: "${clean}".`, { path: clean });
    }
    if (rec.entry.kind === "dir") {
      throw new FsError("EISDIR", `Cannot read archive directory as a file: "${clean}".`, {
        path: clean,
      });
    }
    return this.openRecordStream(rec, opts);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.chunkCache.clear();
  }
}
