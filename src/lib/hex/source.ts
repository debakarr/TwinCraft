import type { HexSource } from "./types";

export const DEFAULT_HEX_CHUNK_SIZE = 1024 * 1024; // 1 MiB
export const DEFAULT_HEX_CACHE_CAP_BYTES = 64 * 1024 * 1024; // 64 MiB

/**
 * In-memory `HexSource` backed by a `Uint8Array` or `ArrayBuffer`.
 * Intended for tests, CLI, small buffers, and worker transfers.
 */
export class BufferHexSource implements HexSource {
  private readonly bytes: Uint8Array;
  readonly size: number;

  constructor(data: Uint8Array | ArrayBuffer) {
    this.bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.size = this.bytes.byteLength;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0 || offset >= this.size) {
      return new Uint8Array(0);
    }
    const start = Math.max(0, Math.floor(offset));
    const end = Math.min(this.size, start + Math.floor(length));
    if (end <= start) return new Uint8Array(0);
    return this.bytes.subarray(start, end);
  }
}

export interface FileHexSourceOptions {
  /** Size of each cached chunk in bytes. Default 1 MiB. */
  chunkSize?: number;
  /** Maximum total bytes retained in the LRU cache. Default 64 MiB. */
  maxCacheBytes?: number;
}

export interface FileHexSourceStats {
  cachedBytes: number;
  cachedChunks: number;
  hits: number;
  misses: number;
  evictions: number;
}

/**
 * `HexSource` over a `Blob`/`File` backed by a bounded LRU chunk cache.
 * Never loads the full file into memory.
 */
export class FileHexSource implements HexSource {
  readonly size: number;
  readonly chunkSize: number;
  readonly maxCacheBytes: number;

  private readonly blob: Blob;
  private readonly cache = new Map<string, Uint8Array>();
  private cachedBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(blob: Blob, options?: FileHexSourceOptions) {
    this.blob = blob;
    this.size = blob.size;
    const requestedChunk = Math.max(1024, Math.floor(options?.chunkSize ?? DEFAULT_HEX_CHUNK_SIZE));
    const requestedCap = Math.max(
      requestedChunk,
      Math.floor(options?.maxCacheBytes ?? DEFAULT_HEX_CACHE_CAP_BYTES)
    );
    this.chunkSize = requestedChunk;
    this.maxCacheBytes = requestedCap;
  }

  stats(): FileHexSourceStats {
    return {
      cachedBytes: this.cachedBytes,
      cachedChunks: this.cache.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }

  clearCache(): void {
    this.cache.clear();
    this.cachedBytes = 0;
  }

  private async readAlignedChunk(chunkStart: number): Promise<Uint8Array> {
    const chunkLen = Math.min(this.chunkSize, this.size - chunkStart);
    if (chunkLen <= 0) return new Uint8Array(0);
    const key = `${chunkStart}:${chunkLen}`;

    const existing = this.cache.get(key);
    if (existing) {
      // Refresh LRU recency.
      this.cache.delete(key);
      this.cache.set(key, existing);
      this.hits++;
      return existing;
    }

    this.misses++;
    const buf = await this.blob.slice(chunkStart, chunkStart + chunkLen).arrayBuffer();
    const bytes = new Uint8Array(buf);

    // Evict oldest chunks until the new chunk fits within the byte cap.
    while (this.cache.size > 0 && this.cachedBytes + bytes.byteLength > this.maxCacheBytes) {
      const oldest = this.cache.entries().next();
      if (oldest.done) break;
      const [oldKey, oldVal] = oldest.value;
      this.cache.delete(oldKey);
      this.cachedBytes -= oldVal.byteLength;
      this.evictions++;
    }

    if (bytes.byteLength <= this.maxCacheBytes) {
      this.cache.set(key, bytes);
      this.cachedBytes += bytes.byteLength;
    }
    return bytes;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0 || offset >= this.size) {
      return new Uint8Array(0);
    }
    const start = Math.max(0, Math.floor(offset));
    const end = Math.min(this.size, start + Math.floor(length));
    const want = end - start;
    if (want <= 0) return new Uint8Array(0);

    const firstChunkIdx = Math.floor(start / this.chunkSize);
    const lastChunkIdx = Math.floor((end - 1) / this.chunkSize);

    if (firstChunkIdx === lastChunkIdx) {
      const chunkStart = firstChunkIdx * this.chunkSize;
      const chunk = await this.readAlignedChunk(chunkStart);
      const relStart = start - chunkStart;
      return chunk.subarray(relStart, Math.min(chunk.byteLength, relStart + want));
    }

    const out = new Uint8Array(want);
    let written = 0;
    for (let idx = firstChunkIdx; idx <= lastChunkIdx; idx++) {
      const chunkStart = idx * this.chunkSize;
      const chunk = await this.readAlignedChunk(chunkStart);
      const copyStart = Math.max(0, start - chunkStart);
      const copyEnd = Math.min(chunk.byteLength, end - chunkStart);
      if (copyEnd > copyStart) {
        out.set(chunk.subarray(copyStart, copyEnd), written);
        written += copyEnd - copyStart;
      }
    }
    return written === want ? out : out.subarray(0, written);
  }
}

/**
 * Lightweight overlay `HexSource` that applies pending overwrite byte patches
 * on top of an underlying `HexSource` without duplicating the file.
 */
export class PatchedHexSource implements HexSource {
  readonly size: number;
  private readonly base: HexSource;
  private readonly patches: ReadonlyMap<number, number>;

  constructor(base: HexSource, patches: ReadonlyMap<number, number>) {
    this.base = base;
    this.patches = patches;
    this.size = base.size;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const raw = await this.base.read(offset, length);
    if (raw.byteLength === 0 || this.patches.size === 0) return raw;

    const start = Math.max(0, Math.floor(offset));
    const end = start + raw.byteLength;
    let copy: Uint8Array | null = null;

    if (this.patches.size <= raw.byteLength) {
      for (const [patchOffset, byteVal] of this.patches) {
        if (patchOffset >= start && patchOffset < end) {
          if (!copy) copy = new Uint8Array(raw);
          copy[patchOffset - start] = byteVal & 0xff;
        }
      }
    } else {
      for (let i = 0; i < raw.byteLength; i++) {
        const patched = this.patches.get(start + i);
        if (patched !== undefined) {
          if (!copy) copy = new Uint8Array(raw);
          copy[i] = patched & 0xff;
        }
      }
    }
    return copy ?? raw;
  }
}

/**
 * Deterministic O(1)-memory synthetic `HexSource` for testing and benchmarking
 * multi-gigabyte scans without allocating large buffers in RAM.
 */
export class SyntheticHexSource implements HexSource {
  readonly size: number;
  private readonly mutations: ReadonlyMap<number, number>;
  private readonly seed: number;

  constructor(size: number, mutations?: ReadonlyMap<number, number>, seed = 0) {
    this.size = Math.max(0, Math.floor(size));
    this.mutations = mutations ?? new Map();
    this.seed = seed & 0xff;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0 || offset >= this.size) return new Uint8Array(0);
    const start = Math.max(0, Math.floor(offset));
    const end = Math.min(this.size, start + Math.floor(length));
    const len = end - start;
    const out = new Uint8Array(len);
    const seed = this.seed;
    for (let i = 0; i < len; i++) {
      out[i] = ((start + i) * 31 + seed) & 0xff;
    }
    if (this.mutations.size > 0) {
      for (const [mOff, mVal] of this.mutations) {
        if (mOff >= start && mOff < end) {
          out[mOff - start] = mVal & 0xff;
        }
      }
    }
    return out;
  }
}
