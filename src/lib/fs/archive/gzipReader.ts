/**
 * Single-file GZIP (`.gz`) archive reader (issue #16).
 *
 * Exposes a `.gz` file as a single-entry folder-like archive whose virtual
 * entry name comes from the sanitized GZIP `FNAME` header or the archive
 * basename without `.gz`. Streams decompression with bounded memory and
 * decompression-bomb guards.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { checkAborted, FsError } from "../errors";
import { bytesToStream } from "../streams";
import type { RandomAccessSource } from "./byteSource";
import {
  createGuardedEntryStream,
  createGunzipTransform,
  pipeDecompressStream,
} from "./codec";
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

const GZIP_MIN_BYTES = 18;
const FHCRC = 0x02;
const FEXTRA = 0x04;
const FNAME = 0x08;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function deriveFallbackName(archivePath: string): string {
  const clean = archivePath.replace(/\\/g, "/");
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  if (base.toLowerCase().endsWith(".gz") && base.length > 3) {
    return base.slice(0, -3);
  }
  return base || "content";
}

function sanitizeHeaderFilename(raw: string): string | null {
  if (!raw || raw.includes("\0")) return null;
  const normalized = raw.replace(/\\/g, "/");
  const parts = normalized.split("/").filter((s) => s && s !== "." && s !== "..");
  if (parts.length === 0) return null;
  // Take only the basename so a malicious FNAME header cannot inject subpaths or traversal.
  return parts[parts.length - 1];
}

export class GzipArchiveReader implements ArchiveReader {
  readonly format = "gz" as const;
  readonly warnings: readonly ArchiveWarning[] = [];
  private readonly source: RandomAccessSource;
  private readonly limits: ArchiveLimits;

  private entry: ArchiveEntry | null = null;
  private closed = false;

  constructor(source: RandomAccessSource, opts?: ArchiveOpenOptions) {
    this.source = source;
    this.limits = mergeArchiveLimits(opts?.limits);
  }

  private async ensureIndexed(signal?: AbortSignal): Promise<ArchiveEntry> {
    if (this.entry) return this.entry;
    checkAborted(signal, this.source.path);

    if (this.source.size < GZIP_MIN_BYTES) {
      throw new ArchiveError(
        "CORRUPT_ARCHIVE",
        `File "${this.source.path}" is too small to be a valid GZIP archive.`,
        { path: this.source.path }
      );
    }

    const headLen = Math.min(this.source.size, 4096);
    const head = await this.source.readRange(0, headLen, signal);
    if (head[0] !== 0x1f || head[1] !== 0x8b) {
      throw new ArchiveError("CORRUPT_ARCHIVE", `Invalid GZIP magic header in "${this.source.path}".`, {
        path: this.source.path,
      });
    }
    if (head[2] !== 0x08) {
      throw new ArchiveError(
        "UNSUPPORTED_COMPRESSION",
        `Unsupported GZIP compression method ${head[2]} in "${this.source.path}".`,
        { path: this.source.path }
      );
    }

    const flags = head[3];
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const mtimeSec = view.getUint32(4, true);
    const mtimeMs = mtimeSec > 0 ? mtimeSec * 1000 : this.source.mtimeMs;

    let pos = 10;
    if ((flags & FEXTRA) !== 0 && pos + 2 <= head.byteLength) {
      const xlen = view.getUint16(pos, true);
      pos += 2 + xlen;
    }

    let entryName = deriveFallbackName(this.source.path);
    if ((flags & FNAME) !== 0 && pos < head.byteLength) {
      let end = pos;
      while (end < head.byteLength && head[end] !== 0) end++;
      const parsed = sanitizeHeaderFilename(utf8Decoder.decode(head.subarray(pos, end)));
      if (parsed) entryName = parsed;
      pos = end + 1;
    }
    if ((flags & FHCRC) !== 0) {
      // Header CRC16 is validated by native DecompressionStream("gzip") on read.
    }

    // Read 8-byte GZIP trailer (CRC32 + ISIZE mod 2^32)
    const trailer = await this.source.readRange(this.source.size - 8, 8, signal);
    const tView = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
    const entryCrc = tView.getUint32(0, true);
    const isize = tView.getUint32(4, true);

    if (isize > this.limits.maxEntryUncompressedBytes) {
      throw new ArchiveError(
        "ZIP_BOMB",
        `GZIP entry "${entryName}" declares ${isize} bytes, exceeding safety limit.`,
        { path: this.source.path }
      );
    }
    if (
      isize >= this.limits.minRatioCheckBytes &&
      isize / Math.max(1, this.source.size) > this.limits.maxCompressionRatio
    ) {
      throw new ArchiveError(
        "ZIP_BOMB",
        `GZIP entry "${entryName}" exceeds maximum compression ratio (${this.limits.maxCompressionRatio}:1).`,
        { path: this.source.path }
      );
    }

    this.entry = {
      path: entryName,
      kind: "file",
      size: isize,
      compressedSize: this.source.size,
      mtimeMs,
      crc32: entryCrc,
      compression: "deflate",
    };
    return this.entry;
  }

  async list(signal?: AbortSignal): Promise<ArchiveEntry[]> {
    if (this.closed) {
      throw new FsError("EIO", "Archive reader is closed.", { path: this.source.path });
    }
    const entry = await this.ensureIndexed(signal);
    return [{ ...entry }];
  }

  async read(entryPath: string, opts?: ArchiveReadOptions): Promise<ReadableStream<Uint8Array>> {
    if (this.closed) {
      throw new FsError("EIO", "Archive reader is closed.", { path: entryPath });
    }
    checkAborted(opts?.signal, entryPath);
    const entry = await this.ensureIndexed(opts?.signal);
    const clean = entryPath.replace(/^\/+|\/+$/g, "");
    if (clean !== entry.path) {
      throw new FsError("ENOENT", `Archive entry not found: "${clean}".`, { path: clean });
    }
    if (opts?.length === 0) {
      return bytesToStream(new Uint8Array(0), { signal: opts.signal });
    }

    const rawStream = await this.source.readStream(0, this.source.size, opts?.signal);
    const gunzip = createGunzipTransform();
    const decompressed = pipeDecompressStream(rawStream, gunzip, opts?.signal);
    return createGuardedEntryStream(decompressed, {
      path: entry.path,
      limits: this.limits,
      compressedSize: this.source.size,
      expectedCrc32: entry.crc32,
      verifyCrc: opts?.verifyCrc ?? true,
      offset: opts?.offset,
      length: opts?.length,
      signal: opts?.signal,
    });
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
