/**
 * TAR and TAR.GZ (.tgz) archive reader (issue #16).
 *
 * - Parses 512-byte ustar / GNU / PAX headers with checksum validation.
 * - Supports octal and GNU base-256 sizes, ustar prefix + name, GNU long
 *   names (`L`) and long links (`K`), PAX per-file (`x`) and global (`g`).
 * - Handles regular files, directories, symlinks, hardlinks (mapped to target),
 *   skips device/FIFO entries with warnings, detects sparse files as unsupported.
 * - Tolerates missing double-zero EOF terminator.
 * - Plain `.tar` uses O(1) random-access byte ranges without buffering payloads.
 * - `.tar.gz` streams through `DecompressionStream("gzip")` with bounded memory
 *   and decompression bomb guards.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { checkAborted, FsError } from "../errors";
import { bytesToStream } from "../streams";
import type { FsPath } from "../types";
import { validateRange, type RandomAccessSource } from "./byteSource";
import {
  createGuardedEntryStream,
  createGunzipTransform,
  pipeDecompressStream,
} from "./codec";
import { normalizeArchiveEntryPath } from "./paths";
import {
  ArchiveError,
  mergeArchiveLimits,
  type ArchiveEntry,
  type ArchiveLimits,
  type ArchiveOpenOptions,
  type ArchiveReader,
  type ArchiveReadOptions,
  type ArchiveWarning,
} from "./types";

const BLOCK_SIZE = 512;
/** Cache small `.tar.gz` entry payloads up to 16 MiB total to avoid re-gunzipping small archives. */
const MAX_TARGZ_INLINE_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_PAYLOAD_BYTES = 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

interface TarRecord {
  entry: ArchiveEntry;
  /** Byte offset of file payload inside the (uncompressed) tar stream. */
  dataOffset: number;
  sparse?: boolean;
  cachedBytes?: Uint8Array;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < block.byteLength; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readCString(block: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = offset + length;
  while (end < max && block[end] !== 0) end++;
  return utf8Decoder.decode(block.subarray(offset, end));
}

function parseTarNumber(
  block: Uint8Array,
  offset: number,
  length: number,
  archivePath: FsPath
): number {
  const first = block[offset];
  // GNU base-256 extension (positive integer when MSB 0x80 is set)
  if ((first & 0x80) !== 0) {
    let val = BigInt(first & 0x7f);
    for (let i = 1; i < length; i++) {
      val = (val << 8n) | BigInt(block[offset + i]);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ArchiveError("CORRUPT_ARCHIVE", "Tar base-256 size exceeds safe integer range.", {
        path: archivePath,
      });
    }
    return Number(val);
  }

  let s = "";
  for (let i = 0; i < length; i++) {
    const b = block[offset + i];
    if (b === 0) break;
    s += String.fromCharCode(b);
  }
  const trimmed = s.trim();
  if (!trimmed) return 0;
  if (!/^[0-7]+$/.test(trimmed)) {
    throw new ArchiveError("CORRUPT_ARCHIVE", `Invalid octal value "${trimmed}" in tar header.`, {
      path: archivePath,
    });
  }
  const num = parseInt(trimmed, 8);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new ArchiveError("CORRUPT_ARCHIVE", `Tar numeric field out of range.`, {
      path: archivePath,
    });
  }
  return num;
}

function verifyTarChecksum(block: Uint8Array, archivePath: FsPath): boolean {
  let expected: number;
  try {
    expected = parseTarNumber(block, 148, 8, archivePath);
  } catch {
    return false;
  }
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : block[i];
    unsignedSum += b;
    signedSum += b < 128 ? b : b - 256;
  }
  return unsignedSum === expected || signedSum === expected;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < data.byteLength) {
    // Format: "<decimal-byte-length> <key>=<value>\n"
    let spaceIdx = pos;
    while (spaceIdx < data.byteLength && data[spaceIdx] !== 0x20) spaceIdx++;
    if (spaceIdx >= data.byteLength) break;
    const lenStr = utf8Decoder.decode(data.subarray(pos, spaceIdx));
    const recLen = parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || pos + recLen > data.byteLength) break;
    const recordBytes = data.subarray(spaceIdx + 1, pos + recLen);
    // Strip trailing newline
    const trimmedBytes =
      recordBytes.byteLength > 0 && recordBytes[recordBytes.byteLength - 1] === 0x0a
        ? recordBytes.subarray(0, recordBytes.byteLength - 1)
        : recordBytes;
    const eqIdx = trimmedBytes.indexOf(0x3d); // '='
    if (eqIdx > 0) {
      const key = utf8Decoder.decode(trimmedBytes.subarray(0, eqIdx));
      const value = utf8Decoder.decode(trimmedBytes.subarray(eqIdx + 1));
      out[key] = value;
    }
    pos += recLen;
  }
  return out;
}

/** Sequential byte reader over a `ReadableStream<Uint8Array>` (for streaming `.tar.gz`). */
class StreamBytePuller {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf: Uint8Array = new Uint8Array(0);
  private off = 0;
  private eof = false;
  private pos = 0;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  get offset(): number {
    return this.pos;
  }

  async readExact(n: number, signal?: AbortSignal): Promise<Uint8Array | null> {
    checkAborted(signal);
    if (n === 0) return new Uint8Array(0);

    // Fast path when current buffer has enough bytes
    if (this.buf.byteLength - this.off >= n) {
      const out = this.buf.subarray(this.off, this.off + n);
      this.off += n;
      this.pos += n;
      return out;
    }

    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const avail = this.buf.byteLength - this.off;
      if (avail > 0) {
        const take = Math.min(avail, n - filled);
        out.set(this.buf.subarray(this.off, this.off + take), filled);
        this.off += take;
        filled += take;
        this.pos += take;
        continue;
      }
      if (this.eof) break;
      checkAborted(signal);
      const res = await this.reader.read();
      if (res.done) {
        this.eof = true;
        break;
      }
      this.buf = res.value;
      this.off = 0;
    }
    if (filled === 0) return null;
    if (filled < n) return out.subarray(0, filled);
    return out;
  }

  async skip(n: number, signal?: AbortSignal): Promise<void> {
    let rem = n;
    while (rem > 0) {
      const avail = this.buf.byteLength - this.off;
      if (avail > 0) {
        const take = Math.min(avail, rem);
        this.off += take;
        this.pos += take;
        rem -= take;
        continue;
      }
      if (this.eof) return;
      checkAborted(signal);
      const res = await this.reader.read();
      if (res.done) {
        this.eof = true;
        return;
      }
      this.buf = res.value;
      this.off = 0;
    }
  }

  async close(): Promise<void> {
    try {
      await this.reader.cancel().catch(() => {});
    } finally {
      try {
        this.reader.releaseLock();
      } catch {
        // Ignore.
      }
    }
  }
}

export class TarArchiveReader implements ArchiveReader {
  readonly format: "tar" | "tar.gz";
  private readonly source: RandomAccessSource;
  private readonly limits: ArchiveLimits;
  private readonly gzipped: boolean;
  private readonly _warnings: ArchiveWarning[] = [];

  private records: TarRecord[] | null = null;
  private byPath: Map<string, TarRecord> | null = null;
  private closed = false;

  constructor(
    source: RandomAccessSource,
    opts?: ArchiveOpenOptions & { gzipped?: boolean }
  ) {
    this.source = source;
    this.gzipped = Boolean(opts?.gzipped);
    this.format = this.gzipped ? "tar.gz" : "tar";
    this.limits = mergeArchiveLimits(opts?.limits);
  }

  get warnings(): readonly ArchiveWarning[] {
    return this._warnings;
  }

  private async openGunzipStream(signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const raw = await this.source.readStream(0, this.source.size, signal);
    const gunzip = createGunzipTransform();
    const decompressed = pipeDecompressStream(raw, gunzip, signal);
    // Wrap the entire gunzipped tar stream with bomb protection
    return createGuardedEntryStream(decompressed, {
      path: this.source.path,
      limits: {
        ...this.limits,
        maxEntryUncompressedBytes: this.limits.maxTotalUncompressedBytes,
      },
      compressedSize: this.source.size,
      verifyCrc: false,
      signal,
    });
  }

  private async ensureIndexed(signal?: AbortSignal): Promise<void> {
    if (this.records && this.byPath) return;
    checkAborted(signal, this.source.path);
    this._warnings.length = 0;

    if (this.gzipped) {
      await this.indexFromStream(signal);
    } else {
      await this.indexFromRandomAccess(signal);
    }
  }

  private processHeader(
    block: Uint8Array,
    dataOffset: number,
    state: {
      records: TarRecord[];
      byPath: Map<string, TarRecord>;
      totalUncompressed: number;
      globalPax: Record<string, string>;
      nextPax: Record<string, string> | null;
      nextGnuLongName: string | null;
      nextGnuLongLink: string | null;
    }
  ): {
    typeflag: string;
    size: number;
    paddedSize: number;
    record?: TarRecord;
    isMetadata?: "L" | "K" | "x" | "g";
  } {
    if (!verifyTarChecksum(block, this.source.path)) {
      throw new ArchiveError(
        "CORRUPT_ARCHIVE",
        `Invalid tar header checksum at offset ${Math.max(0, dataOffset - BLOCK_SIZE)}.`,
        { path: this.source.path }
      );
    }

    const typeByte = block[156];
    const typeflag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    let size = parseTarNumber(block, 124, 12, this.source.path);
    const mode = parseTarNumber(block, 100, 8, this.source.path) & 0o7777;
    let mtimeMs = parseTarNumber(block, 136, 12, this.source.path) * 1000;

    // Metadata headers (GNU long name/link, PAX per-file/global)
    if (typeflag === "L" || typeflag === "K" || typeflag === "x" || typeflag === "g") {
      if (size > MAX_METADATA_PAYLOAD_BYTES) {
        throw new ArchiveError("ZIP_BOMB", "Tar extended metadata header exceeds safety limit.", {
          path: this.source.path,
        });
      }
      return {
        typeflag,
        size,
        paddedSize: Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE,
        isMetadata: typeflag,
      };
    }

    const magic = readCString(block, 257, 6);
    const nameField = readCString(block, 0, 100);
    const prefixField =
      magic === "ustar" || magic === "ustar " ? readCString(block, 345, 155) : "";
    let rawName = prefixField ? `${prefixField}/${nameField}` : nameField;
    let linkName = readCString(block, 157, 100);

    // Apply global + per-file PAX overrides
    const pax = state.nextPax ? { ...state.globalPax, ...state.nextPax } : state.globalPax;
    state.nextPax = null;

    if (state.nextGnuLongName !== null) {
      rawName = state.nextGnuLongName;
      state.nextGnuLongName = null;
    }
    if (state.nextGnuLongLink !== null) {
      linkName = state.nextGnuLongLink;
      state.nextGnuLongLink = null;
    }

    if (pax.path !== undefined) rawName = pax.path;
    if (pax.linkpath !== undefined) linkName = pax.linkpath;
    if (pax.size !== undefined) {
      const paxSize = Number(pax.size);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new ArchiveError("CORRUPT_ARCHIVE", `Invalid PAX size "${pax.size}".`, {
          path: this.source.path,
        });
      }
      size = paxSize;
    }
    if (pax.mtime !== undefined) {
      const paxMtime = Number(pax.mtime);
      if (Number.isFinite(paxMtime)) mtimeMs = Math.round(paxMtime * 1000);
    }

    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;

    // Detect sparse entries (GNU 'S' or PAX GNU.sparse.*)
    const isSparse =
      typeflag === "S" ||
      Object.keys(pax).some((k) => k.startsWith("GNU.sparse."));

    // Skip device nodes and FIFOs with a warning
    if (typeflag === "3" || typeflag === "4" || typeflag === "6") {
      this._warnings.push({
        code: "UNSUPPORTED_ENTRY_TYPE",
        path: rawName,
        message: `Skipped unsupported tar special entry "${rawName}" (typeflag "${typeflag}").`,
      });
      return { typeflag, size, paddedSize };
    }

    // Security: validate path against traversal
    const norm = normalizeArchiveEntryPath(rawName, this.source.path);
    if (!norm) {
      return { typeflag, size, paddedSize };
    }

    if (state.records.length >= this.limits.maxEntries) {
      throw new ArchiveError(
        "ZIP_BOMB",
        `Tar archive exceeds maximum entry limit (${this.limits.maxEntries}).`,
        { path: this.source.path }
      );
    }

    // Duplicate entry: keep first, report warning
    if (state.byPath.has(norm.path)) {
      this._warnings.push({
        code: "DUPLICATE_ENTRY",
        path: norm.path,
        message: `Duplicate tar entry "${norm.path}" skipped; keeping first occurrence.`,
      });
      return { typeflag, size, paddedSize };
    }

    // Hardlink ('1'): map to target entry already in archive
    if (typeflag === "1") {
      const targetNorm = normalizeArchiveEntryPath(linkName, this.source.path);
      if (!targetNorm) {
        throw new ArchiveError(
          "PATH_TRAVERSAL",
          `Hardlink "${norm.path}" points to an invalid target "${linkName}".`,
          { path: this.source.path }
        );
      }
      const targetRec = state.byPath.get(targetNorm.path);
      if (!targetRec) {
        this._warnings.push({
          code: "UNSUPPORTED_ENTRY_TYPE",
          path: norm.path,
          message: `Hardlink "${norm.path}" target "${targetNorm.path}" not found in archive.`,
        });
        return { typeflag, size, paddedSize };
      }
      const mappedSize = targetRec.entry.size;
      state.totalUncompressed += mappedSize;
      if (state.totalUncompressed > this.limits.maxTotalUncompressedBytes) {
        throw new ArchiveError(
          "ZIP_BOMB",
          `Tar archive total uncompressed size exceeds safety limit.`,
          { path: this.source.path }
        );
      }
      const rec: TarRecord = {
        entry: {
          path: norm.path,
          kind: targetRec.entry.kind,
          size: mappedSize,
          mtimeMs,
          mode,
          compression: this.gzipped ? "deflate" : "store",
          ...(targetRec.entry.linkTarget ? { linkTarget: targetRec.entry.linkTarget } : {}),
        },
        dataOffset: targetRec.dataOffset,
        sparse: targetRec.sparse,
        cachedBytes: targetRec.cachedBytes,
      };
      state.records.push(rec);
      state.byPath.set(norm.path, rec);
      return { typeflag, size, paddedSize };
    }

    const isDir = typeflag === "5" || norm.isExplicitDir;
    const isSymlink = typeflag === "2";
    const kind: ArchiveEntry["kind"] = isSymlink ? "symlink" : isDir ? "dir" : "file";

    if (kind === "file") {
      if (size > this.limits.maxEntryUncompressedBytes) {
        throw new ArchiveError(
          "ZIP_BOMB",
          `Tar entry "${norm.path}" (${size} bytes) exceeds safety limit (${this.limits.maxEntryUncompressedBytes}).`,
          { path: this.source.path }
        );
      }
      state.totalUncompressed += size;
      if (state.totalUncompressed > this.limits.maxTotalUncompressedBytes) {
        throw new ArchiveError(
          "ZIP_BOMB",
          `Tar archive total uncompressed size exceeds safety limit (${this.limits.maxTotalUncompressedBytes}).`,
          { path: this.source.path }
        );
      }
    }

    if (isSparse) {
      this._warnings.push({
        code: "SPARSE_ENTRY",
        path: norm.path,
        message: `Sparse tar entry "${norm.path}" is not supported for reading.`,
      });
    }

    const rec: TarRecord = {
      entry: {
        path: norm.path,
        kind,
        size: kind === "dir" ? 0 : size,
        mtimeMs,
        mode,
        compression: this.gzipped ? "deflate" : "store",
        ...(isSymlink ? { linkTarget: linkName } : {}),
      },
      dataOffset,
      ...(isSparse ? { sparse: true } : {}),
    };
    state.records.push(rec);
    state.byPath.set(norm.path, rec);
    return { typeflag, size, paddedSize, record: rec };
  }

  private async indexFromRandomAccess(signal?: AbortSignal): Promise<void> {
    const state = {
      records: [] as TarRecord[],
      byPath: new Map<string, TarRecord>(),
      totalUncompressed: 0,
      globalPax: {} as Record<string, string>,
      nextPax: null as Record<string, string> | null,
      nextGnuLongName: null as string | null,
      nextGnuLongLink: null as string | null,
    };

    let pos = 0;
    let consecutiveZeroBlocks = 0;

    while (pos + BLOCK_SIZE <= this.source.size) {
      checkAborted(signal, this.source.path);
      const block = await this.source.readRange(pos, BLOCK_SIZE, signal);
      pos += BLOCK_SIZE;

      if (isZeroBlock(block)) {
        consecutiveZeroBlocks++;
        if (consecutiveZeroBlocks >= 2) break;
        continue;
      }
      consecutiveZeroBlocks = 0;

      const parsed = this.processHeader(block, pos, state);

      if (parsed.isMetadata) {
        const metaLen = Math.min(parsed.size, this.source.size - pos);
        const payload = metaLen > 0 ? await this.source.readRange(pos, metaLen, signal) : new Uint8Array(0);
        if (parsed.isMetadata === "L") {
          state.nextGnuLongName = readCString(payload, 0, payload.byteLength);
        } else if (parsed.isMetadata === "K") {
          state.nextGnuLongLink = readCString(payload, 0, payload.byteLength);
        } else if (parsed.isMetadata === "x") {
          state.nextPax = parsePaxRecords(payload);
        } else if (parsed.isMetadata === "g") {
          Object.assign(state.globalPax, parsePaxRecords(payload));
        }
        pos += parsed.paddedSize;
        continue;
      }

      if (parsed.size > 0 && pos + parsed.size > this.source.size) {
        throw new ArchiveError(
          "CORRUPT_ARCHIVE",
          `Tar archive is truncated inside entry "${parsed.record?.entry.path ?? ""}".`,
          { path: this.source.path }
        );
      }

      pos += parsed.paddedSize;
    }

    this.records = state.records;
    this.byPath = state.byPath;
  }

  private async indexFromStream(signal?: AbortSignal): Promise<void> {
    const state = {
      records: [] as TarRecord[],
      byPath: new Map<string, TarRecord>(),
      totalUncompressed: 0,
      globalPax: {} as Record<string, string>,
      nextPax: null as Record<string, string> | null,
      nextGnuLongName: null as string | null,
      nextGnuLongLink: null as string | null,
    };

    const stream = await this.openGunzipStream(signal);
    const puller = new StreamBytePuller(stream);
    let consecutiveZeroBlocks = 0;
    let inlineCacheBytes = 0;
    let inlineCacheEnabled = true;

    try {
      while (true) {
        checkAborted(signal, this.source.path);
        const block = await puller.readExact(BLOCK_SIZE, signal);
        if (!block || block.byteLength < BLOCK_SIZE) break;

        if (isZeroBlock(block)) {
          consecutiveZeroBlocks++;
          if (consecutiveZeroBlocks >= 2) break;
          continue;
        }
        consecutiveZeroBlocks = 0;

        const dataOffset = puller.offset;
        const parsed = this.processHeader(block, dataOffset, state);

        if (parsed.isMetadata) {
          const payload =
            parsed.size > 0 ? await puller.readExact(parsed.size, signal) : new Uint8Array(0);
          if (!payload || payload.byteLength < parsed.size) {
            throw new ArchiveError("CORRUPT_ARCHIVE", "Truncated tar metadata payload.", {
              path: this.source.path,
            });
          }
          if (parsed.isMetadata === "L") {
            state.nextGnuLongName = readCString(payload, 0, payload.byteLength);
          } else if (parsed.isMetadata === "K") {
            state.nextGnuLongLink = readCString(payload, 0, payload.byteLength);
          } else if (parsed.isMetadata === "x") {
            state.nextPax = parsePaxRecords(payload);
          } else if (parsed.isMetadata === "g") {
            Object.assign(state.globalPax, parsePaxRecords(payload));
          }
          const pad = parsed.paddedSize - parsed.size;
          if (pad > 0) await puller.skip(pad, signal);
          continue;
        }

        if (parsed.size > 0) {
          if (
            inlineCacheEnabled &&
            parsed.record &&
            !parsed.record.sparse &&
            parsed.record.entry.kind === "file" &&
            inlineCacheBytes + parsed.size <= MAX_TARGZ_INLINE_CACHE_BYTES
          ) {
            const data = await puller.readExact(parsed.size, signal);
            if (!data || data.byteLength < parsed.size) {
              throw new ArchiveError(
                "CORRUPT_ARCHIVE",
                `Truncated tar.gz entry "${parsed.record.entry.path}".`,
                { path: this.source.path }
              );
            }
            parsed.record.cachedBytes = data.slice();
            inlineCacheBytes += data.byteLength;
            const pad = parsed.paddedSize - parsed.size;
            if (pad > 0) await puller.skip(pad, signal);
          } else {
            if (inlineCacheEnabled && inlineCacheBytes + parsed.size > MAX_TARGZ_INLINE_CACHE_BYTES) {
              // Archive exceeds small inline cache budget; evict cached buffers so memory stays bounded.
              inlineCacheEnabled = false;
              for (const r of state.records) delete r.cachedBytes;
              inlineCacheBytes = 0;
            }
            await puller.skip(parsed.paddedSize, signal);
          }
        }
      }
    } finally {
      await puller.close();
    }

    this.records = state.records;
    this.byPath = state.byPath;
  }

  async list(signal?: AbortSignal): Promise<ArchiveEntry[]> {
    if (this.closed) {
      throw new FsError("EIO", "Archive reader is closed.", { path: this.source.path });
    }
    await this.ensureIndexed(signal);
    return this.records!.map((r) => ({ ...r.entry }));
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
    if (rec.sparse) {
      throw new ArchiveError(
        "SPARSE_UNSUPPORTED",
        `Sparse tar entry "${clean}" is not supported.`,
        { path: clean }
      );
    }

    const offset = Math.max(0, opts?.offset ?? 0);
    const length = opts?.length !== undefined ? Math.max(0, opts.length) : undefined;
    if (rec.entry.size === 0 || offset >= rec.entry.size || length === 0) {
      return bytesToStream(new Uint8Array(0), { signal: opts?.signal });
    }

    if (rec.cachedBytes) {
      return bytesToStream(rec.cachedBytes, { offset, length, signal: opts?.signal });
    }

    const effectiveLen =
      length !== undefined ? Math.min(length, rec.entry.size - offset) : rec.entry.size - offset;

    if (!this.gzipped) {
      validateRange(rec.dataOffset + offset, effectiveLen, this.source.size, this.source.path);
      return this.source.readStream(rec.dataOffset + offset, effectiveLen, opts?.signal);
    }

    // Large `.tar.gz`: stream gunzip and slice `[dataOffset + offset, dataOffset + offset + effectiveLen)`
    const gunzipStream = await this.openGunzipStream(opts?.signal);
    return createGuardedEntryStream(gunzipStream, {
      path: clean,
      limits: {
        ...this.limits,
        maxEntryUncompressedBytes: this.limits.maxTotalUncompressedBytes,
      },
      offset: rec.dataOffset + offset,
      length: effectiveLen,
      verifyCrc: false,
      signal: opts?.signal,
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.records) {
      for (const r of this.records) delete r.cachedBytes;
    }
  }
}
