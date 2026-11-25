/**
 * Random-access byte source abstraction and bounded LRU chunk cache for
 * archive readers.
 *
 * Keeps memory strictly bounded when reading 1 GiB+ archive entries while
 * avoiding redundant range reads for central directory headers and repeated
 * small views.
 */
import { checkAborted } from "../errors";
import { bytesToStream, readStreamBytes } from "../streams";
import type { FileSystemProvider, FsPath } from "../types";
import { ArchiveError } from "./types";

export interface RandomAccessSource {
  readonly path: FsPath;
  readonly size: number;
  readonly mtimeMs: number;
  readRange(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  readStream(offset: number, length: number, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
}

/**
 * Bounded byte-budget LRU cache for small archive chunks and decompressed
 * entry previews. Never caches individual entries above `maxEntryBytes` so
 * streaming multi-GB reads cannot blow up heap usage.
 */
export class BoundedChunkCache {
  private readonly map = new Map<string, Uint8Array>();
  private totalBytes = 0;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;

  constructor(opts?: { maxBytes?: number; maxEntryBytes?: number }) {
    this.maxBytes = opts?.maxBytes ?? 8 * 1024 * 1024;
    this.maxEntryBytes = opts?.maxEntryBytes ?? 2 * 1024 * 1024;
  }

  get(key: string): Uint8Array | undefined {
    const val = this.map.get(key);
    if (!val) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: string, value: Uint8Array): void {
    if (value.byteLength > this.maxEntryBytes || value.byteLength > this.maxBytes) return;
    const prev = this.map.get(key);
    if (prev) {
      this.totalBytes -= prev.byteLength;
      this.map.delete(key);
    }
    while (this.totalBytes + value.byteLength > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      this.totalBytes -= oldest.byteLength;
      this.map.delete(oldestKey);
    }
    this.map.set(key, value);
    this.totalBytes += value.byteLength;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}

/** Validate that `[offset, offset + length)` lies strictly within `[0, totalSize]`. */
export function validateRange(
  offset: number,
  length: number,
  totalSize: number,
  path: FsPath
): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > totalSize
  ) {
    throw new ArchiveError(
      "CORRUPT_ARCHIVE",
      `Archive byte range [${offset}, ${offset + length}) is out of bounds (archive size ${totalSize}).`,
      { path }
    );
  }
}

/** Wrap a `FileSystemProvider` file as a `RandomAccessSource`. */
export async function createProviderByteSource(
  provider: FileSystemProvider,
  archivePath: FsPath,
  signal?: AbortSignal
): Promise<RandomAccessSource> {
  checkAborted(signal, archivePath);
  const st = await provider.stat(archivePath, { followSymlinks: true, signal });
  if (st.kind === "dir") {
    throw new ArchiveError("CORRUPT_ARCHIVE", `Expected an archive file, got directory "${archivePath}".`, {
      path: archivePath,
    });
  }
  const size = st.size;
  const mtimeMs = st.mtimeMs;

  return {
    path: archivePath,
    size,
    mtimeMs,
    async readRange(offset: number, length: number, readSignal?: AbortSignal): Promise<Uint8Array> {
      checkAborted(readSignal, archivePath);
      validateRange(offset, length, size, archivePath);
      if (length === 0) return new Uint8Array(0);
      const stream = await provider.read(archivePath, { offset, length, signal: readSignal });
      const bytes = await readStreamBytes(stream, { maxBytes: length, signal: readSignal });
      if (bytes.byteLength < length) {
        throw new ArchiveError(
          "CORRUPT_ARCHIVE",
          `Truncated archive read at offset ${offset}: expected ${length} bytes, got ${bytes.byteLength}.`,
          { path: archivePath }
        );
      }
      return bytes;
    },
    async readStream(
      offset: number,
      length: number,
      readSignal?: AbortSignal
    ): Promise<ReadableStream<Uint8Array>> {
      checkAborted(readSignal, archivePath);
      validateRange(offset, length, size, archivePath);
      if (length === 0) return bytesToStream(new Uint8Array(0), { signal: readSignal });
      return provider.read(archivePath, { offset, length, signal: readSignal });
    },
  };
}

/** Wrap an in-memory `Uint8Array` as a `RandomAccessSource` (useful in tests & workers). */
export function createBufferByteSource(
  bytes: Uint8Array,
  path: FsPath = "memory://inline.archive",
  mtimeMs = 0
): RandomAccessSource {
  return {
    path,
    size: bytes.byteLength,
    mtimeMs,
    async readRange(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
      checkAborted(signal, path);
      validateRange(offset, length, bytes.byteLength, path);
      return bytes.subarray(offset, offset + length);
    },
    async readStream(
      offset: number,
      length: number,
      signal?: AbortSignal
    ): Promise<ReadableStream<Uint8Array>> {
      checkAborted(signal, path);
      validateRange(offset, length, bytes.byteLength, path);
      return bytesToStream(bytes, { offset, length, signal });
    },
  };
}
