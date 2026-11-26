/**
 * Streaming, validated reader for untrusted folder snapshots (issue #24).
 *
 * Security & resource guarantees:
 * - Validates GZIP magic header before decompressing.
 * - Enforces decompression-bomb guards (max decompressed bytes, max compression
 *   ratio, max line bytes, max entry count) while streaming.
 * - Rejects traversal paths (`..`, absolute, NUL), duplicate paths, unsorted
 *   entries, trailing garbage after footer, and SHA-256 / count mismatches.
 * - Supports lazy in-memory `Map` indexing up to `limits.maxIndexEntries`
 *   (default 100k), while `entries()` always streams with O(1) memory for
 *   arbitrarily large snapshots.
 *
 * Pure, worker-safe: zero React, DOM, or Electron dependencies.
 */
import { checkAborted, isFsError } from "@/lib/fs/errors";
import { fsRegistry } from "@/lib/fs/registry";
import { blobToStream, bytesToStream } from "@/lib/fs/streams";
import type { FsPath, ProviderRegistry } from "@/lib/fs/types";
import {
  DEFAULT_SNAPSHOT_LIMITS,
  SnapshotError,
  compareUtf8ByteOrder,
  isSnapshotError,
  mergeSnapshotLimits,
  parseSnapshotBodyLine,
  parseSnapshotHeaderLine,
  type SnapshotEntry,
  type SnapshotFooter,
  type SnapshotHeader,
  type SnapshotLimits,
} from "./format";
import { Sha256 } from "./sha256";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type SnapshotByteSource =
  | Uint8Array
  | Blob
  | {
      openStream(signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> | ReadableStream<Uint8Array>;
      compressedSize?: number;
    };

export interface OpenSnapshotOptions {
  limits?: Partial<SnapshotLimits>;
  /** Eagerly build the in-memory `Map` index if entry count <= `limits.maxIndexEntries`. */
  eagerIndex?: boolean;
  signal?: AbortSignal;
}

export interface SnapshotReader {
  readonly header: SnapshotHeader;
  readonly footer: SnapshotFooter | undefined;
  readonly limits: SnapshotLimits;
  /** True once an in-memory `Map` index has been populated. */
  readonly indexed: boolean;
  /** Number of entries seen (populated after full stream pass or from footer). */
  readonly entryCount: number | undefined;
  /** Stream all entries in deterministic byte order with O(1) memory and full validation. */
  entries(signal?: AbortSignal): AsyncIterable<SnapshotEntry>;
  /** O(1) lookup from the in-memory index (returns `undefined` if not yet indexed or absent). */
  get(path: string): SnapshotEntry | undefined;
  /** Build or return the lazy in-memory index (throws `LIMIT_EXCEEDED` if > `limits.maxIndexEntries`). */
  ensureIndex(signal?: AbortSignal): Promise<ReadonlyMap<string, SnapshotEntry>>;
}

function normalizeSource(source: SnapshotByteSource): {
  openStream: (signal?: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
  compressedSize?: number;
} {
  if (source instanceof Uint8Array) {
    return {
      openStream: async (signal) => bytesToStream(source, { signal }),
      compressedSize: source.byteLength,
    };
  }
  if ("openStream" in source) {
    return {
      openStream: async (signal) => await source.openStream(signal),
      compressedSize: source.compressedSize,
    };
  }
  return {
    openStream: async (signal) => blobToStream(source, { signal }),
    compressedSize: source.size,
  };
}

function isCancelErr(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (isFsError(err) && err.code === "ECANCELED") return true;
  if (isSnapshotError(err) && err.code === "CANCELED") return true;
  return false;
}

/**
 * Create a guarded GZIP-decompressed byte stream over `rawStream` with:
 * - GZIP magic byte validation (`0x1f 0x8b`)
 * - Decompressed byte limit (`limits.maxDecompressedBytes`)
 * - Dynamic compression-ratio zip-bomb guard (`limits.maxCompressionRatio`)
 * - Clean abort handling
 */
function createGuardedGunzipStream(
  rawStream: ReadableStream<Uint8Array>,
  limits: SnapshotLimits,
  knownCompressedSize: number | undefined,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new SnapshotError(
      "CORRUPT_GZIP",
      "GZIP DecompressionStream is unavailable in this runtime."
    );
  }

  let compressedBytesSeen = 0;
  let magicChecked = false;
  let firstByte = -1;

  // Validate magic bytes & count compressed input bytes before feeding DecompressionStream.
  const inspectTransform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (signal?.aborted) {
        controller.error(new SnapshotError("CANCELED", "Snapshot read was cancelled."));
        return;
      }
      if (!chunk || chunk.byteLength === 0) return;
      compressedBytesSeen += chunk.byteLength;
      if (!magicChecked) {
        if (firstByte === -1) {
          if (chunk.byteLength >= 2) {
            if (chunk[0] !== 0x1f || chunk[1] !== 0x8b) {
              controller.error(
                new SnapshotError(
                  "CORRUPT_GZIP",
                  "File is not a valid GZIP-compressed snapshot (bad magic header)."
                )
              );
              return;
            }
            magicChecked = true;
          } else {
            firstByte = chunk[0];
          }
        } else {
          if (firstByte !== 0x1f || chunk[0] !== 0x8b) {
            controller.error(
              new SnapshotError(
                "CORRUPT_GZIP",
                "File is not a valid GZIP-compressed snapshot (bad magic header)."
              )
            );
            return;
          }
          magicChecked = true;
        }
      }
      controller.enqueue(chunk);
    },
    flush(controller) {
      if (!magicChecked) {
        controller.error(
          new SnapshotError("CORRUPT_GZIP", "Snapshot file is empty or truncated.")
        );
      }
    },
  });

  let decompressedBytes = 0;
  const gunzip = new DecompressionStream("gzip") as unknown as TransformStream<
    Uint8Array,
    Uint8Array
  >;

  const guardTransform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (signal?.aborted) {
        controller.error(new SnapshotError("CANCELED", "Snapshot read was cancelled."));
        return;
      }
      if (!chunk || chunk.byteLength === 0) return;
      decompressedBytes += chunk.byteLength;

      if (decompressedBytes > limits.maxDecompressedBytes) {
        controller.error(
          new SnapshotError(
            "LIMIT_EXCEEDED",
            `Snapshot exceeds maximum decompressed size (${limits.maxDecompressedBytes} bytes).`
          )
        );
        return;
      }

      const denom = Math.max(1, knownCompressedSize ?? compressedBytesSeen);
      if (
        decompressedBytes >= limits.minRatioCheckBytes &&
        decompressedBytes / denom > limits.maxCompressionRatio
      ) {
        controller.error(
          new SnapshotError(
            "ZIP_BOMB",
            `Snapshot decompression ratio exceeds safety limit (${limits.maxCompressionRatio}:1).`
          )
        );
        return;
      }

      controller.enqueue(chunk);
    },
  });

  return rawStream.pipeThrough(inspectTransform).pipeThrough(gunzip).pipeThrough(guardTransform);
}

/**
 * Stream UTF-8 newline-delimited raw byte lines from `decompressedStream` with
 * a strict `maxLineBytes` cap so an attacker cannot OOM the parser with a
 * single gigabyte-long line lacking `\n`.
 */
async function* streamRawLines(
  decompressedStream: ReadableStream<Uint8Array>,
  maxLineBytes: number,
  signal?: AbortSignal
): AsyncGenerator<{ rawBytesWithNl: Uint8Array; text: string; lineNumber: number }, void, void> {
  const reader = decompressedStream.getReader();
  const pending: Uint8Array[] = [];
  let pendingLen = 0;
  let lineNumber = 0;
  let done = false;

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const combinePending = (extra?: Uint8Array): Uint8Array => {
    const total = pendingLen + (extra ? extra.byteLength : 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of pending) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    if (extra && extra.byteLength > 0) {
      out.set(extra, pos);
    }
    pending.length = 0;
    pendingLen = 0;
    return out;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        throw new SnapshotError("CANCELED", "Snapshot read was cancelled.");
      }
      let res: ReadableStreamReadResult<Uint8Array>;
      try {
        res = await reader.read();
      } catch (err) {
        if (isCancelErr(err, signal)) {
          throw new SnapshotError("CANCELED", "Snapshot read was cancelled.", { cause: err });
        }
        if (isSnapshotError(err)) throw err;
        throw new SnapshotError(
          "CORRUPT_GZIP",
          `Failed to decompress snapshot stream: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err }
        );
      }

      if (res.done) {
        done = true;
        if (pendingLen > 0) {
          const tail = combinePending();
          lineNumber++;
          let text: string;
          try {
            text = utf8Decoder.decode(tail);
          } catch (err) {
            throw new SnapshotError("INVALID_ENTRY", `Invalid UTF-8 on snapshot line ${lineNumber}.`, {
              line: lineNumber,
              cause: err,
            });
          }
          // Append \n for canonical hashing if final line lacked trailing newline
          const withNl = new Uint8Array(tail.byteLength + 1);
          withNl.set(tail, 0);
          withNl[tail.byteLength] = 0x0a;
          yield { rawBytesWithNl: withNl, text: text.replace(/\r$/, ""), lineNumber };
        }
        break;
      }

      const chunk = res.value;
      if (!chunk || chunk.byteLength === 0) continue;

      let start = 0;
      for (let i = 0; i < chunk.byteLength; i++) {
        if (chunk[i] === 0x0a) {
          const partLen = i - start;
          if (pendingLen + partLen + 1 > maxLineBytes) {
            throw new SnapshotError(
              "LIMIT_EXCEEDED",
              `Snapshot line ${lineNumber + 1} exceeds maximum allowed length (${maxLineBytes} bytes).`,
              { line: lineNumber + 1 }
            );
          }
          const rawBytesWithNl =
            pendingLen === 0
              ? chunk.subarray(start, i + 1)
              : combinePending(chunk.subarray(start, i + 1));
          lineNumber++;
          const bodySlice = rawBytesWithNl.subarray(0, rawBytesWithNl.byteLength - 1);
          let text: string;
          try {
            text = utf8Decoder.decode(bodySlice);
          } catch (err) {
            throw new SnapshotError("INVALID_ENTRY", `Invalid UTF-8 on snapshot line ${lineNumber}.`, {
              line: lineNumber,
              cause: err,
            });
          }
          yield { rawBytesWithNl, text: text.replace(/\r$/, ""), lineNumber };
          start = i + 1;
        }
      }

      if (start < chunk.byteLength) {
        const rem = chunk.subarray(start);
        if (pendingLen + rem.byteLength > maxLineBytes) {
          throw new SnapshotError(
            "LIMIT_EXCEEDED",
            `Snapshot line ${lineNumber + 1} exceeds maximum allowed length (${maxLineBytes} bytes).`,
            { line: lineNumber + 1 }
          );
        }
        // Copy remainder so upstream chunk buffer can be GC'd cleanly
        const copy = new Uint8Array(rem.byteLength);
        copy.set(rem);
        pending.push(copy);
        pendingLen += copy.byteLength;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!done) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released.
    }
  }
}

class StreamingSnapshotReader implements SnapshotReader {
  readonly header: SnapshotHeader;
  readonly limits: SnapshotLimits;
  private readonly openRawStream: (signal?: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
  private readonly compressedSize?: number;
  private _footer: SnapshotFooter | undefined;
  private _entryCount: number | undefined;
  private _index: Map<string, SnapshotEntry> | null = null;
  private _indexPromise: Promise<ReadonlyMap<string, SnapshotEntry>> | null = null;

  constructor(args: {
    header: SnapshotHeader;
    limits: SnapshotLimits;
    openRawStream: (signal?: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
    compressedSize?: number;
  }) {
    this.header = args.header;
    this.limits = args.limits;
    this.openRawStream = args.openRawStream;
    this.compressedSize = args.compressedSize;
  }

  get footer(): SnapshotFooter | undefined {
    return this._footer;
  }

  get indexed(): boolean {
    return this._index !== null;
  }

  get entryCount(): number | undefined {
    return this._entryCount ?? this._footer?.entries;
  }

  get(path: string): SnapshotEntry | undefined {
    return this._index?.get(path);
  }

  async ensureIndex(signal?: AbortSignal): Promise<ReadonlyMap<string, SnapshotEntry>> {
    if (this._index) return this._index;
    if (this._indexPromise) return this._indexPromise;

    this._indexPromise = (async () => {
      const map = new Map<string, SnapshotEntry>();
      for await (const entry of this.entries(signal)) {
        if (map.size >= this.limits.maxIndexEntries) {
          throw new SnapshotError(
            "LIMIT_EXCEEDED",
            `Snapshot exceeds in-memory index cap (${this.limits.maxIndexEntries} entries); use streaming merge join.`
          );
        }
        map.set(entry.path, entry);
      }
      this._index = map;
      return map;
    })().catch((err) => {
      this._indexPromise = null;
      throw err;
    });

    return this._indexPromise;
  }

  entries(signal?: AbortSignal): AsyncIterable<SnapshotEntry> {
    const self = this;
    return {
      async *[Symbol.asyncIterator]() {
        checkAborted(signal);
        const raw = await self.openRawStream(signal);
        const decompressed = createGuardedGunzipStream(
          raw,
          self.limits,
          self.compressedSize,
          signal
        );

        let sawHeader = false;
        let sawFooter = false;
        let count = 0;
        let prevPath: string | null = null;
        const sha256 = new Sha256();

        for await (const line of streamRawLines(decompressed, self.limits.maxLineBytes, signal)) {
          if (!sawHeader) {
            parseSnapshotHeaderLine(line.text);
            sawHeader = true;
            continue;
          }

          if (line.text.length === 0) {
            // Allow trailing blank line after footer only
            if (sawFooter) continue;
            throw new SnapshotError("INVALID_ENTRY", `Unexpected empty line at line ${line.lineNumber}.`, {
              line: line.lineNumber,
            });
          }

          if (sawFooter) {
            throw new SnapshotError(
              "INVALID_ENTRY",
              `Unexpected data after snapshot footer at line ${line.lineNumber}.`,
              { line: line.lineNumber }
            );
          }

          const body = parseSnapshotBodyLine(line.text, line.lineNumber);
          if (body.kind === "footer") {
            sawFooter = true;
            if (body.footer.entries !== count) {
              throw new SnapshotError(
                "CHECKSUM_MISMATCH",
                `Snapshot footer declares ${body.footer.entries} entries, but manifest contained ${count}.`,
                { line: line.lineNumber }
              );
            }
            if (body.footer.sha256 !== undefined) {
              const actual = sha256.digestHex();
              if (actual !== body.footer.sha256) {
                throw new SnapshotError(
                  "CHECKSUM_MISMATCH",
                  `Snapshot integrity check failed (SHA-256 mismatch).`,
                  { line: line.lineNumber }
                );
              }
            }
            self._footer = body.footer;
            self._entryCount = count;
            continue;
          }

          if (count >= self.limits.maxEntries) {
            throw new SnapshotError(
              "LIMIT_EXCEEDED",
              `Snapshot exceeds maximum entry count (${self.limits.maxEntries}).`,
              { line: line.lineNumber }
            );
          }

          const entry = body.entry;
          if (prevPath !== null) {
            const cmp = compareUtf8ByteOrder(entry.path, prevPath);
            if (cmp === 0) {
              throw new SnapshotError(
                "DUPLICATE_PATH",
                `Duplicate snapshot entry path "${entry.path}" at line ${line.lineNumber}.`,
                { line: line.lineNumber }
              );
            }
            if (cmp < 0) {
              throw new SnapshotError(
                "UNSORTED_PATH",
                `Snapshot entries are out of order ("${entry.path}" after "${prevPath}") at line ${line.lineNumber}.`,
                { line: line.lineNumber }
              );
            }
          }
          prevPath = entry.path;
          count++;
          sha256.update(line.rawBytesWithNl);
          yield entry;
        }

        if (!sawHeader) {
          throw new SnapshotError("INVALID_HEADER", "Snapshot manifest is empty (missing header).");
        }
        self._entryCount = count;
      },
    };
  }
}

/**
 * Open a snapshot from bytes, a `Blob`, or a streaming source.
 * Validates the GZIP header and line-1 `SnapshotHeader` immediately while
 * keeping body parsing lazy (unless `opts.eagerIndex` is true).
 */
export async function openSnapshot(
  source: SnapshotByteSource,
  opts?: OpenSnapshotOptions
): Promise<SnapshotReader> {
  const limits = mergeSnapshotLimits(opts?.limits);
  const signal = opts?.signal;
  checkAborted(signal);

  const normalized = normalizeSource(source);
  const raw = await normalized.openStream(signal);
  const decompressed = createGuardedGunzipStream(raw, limits, normalized.compressedSize, signal);

  let header: SnapshotHeader | null = null;
  const lineIter = streamRawLines(decompressed, limits.maxLineBytes, signal);
  try {
    const first = await lineIter.next();
    if (first.done || !first.value) {
      throw new SnapshotError("INVALID_HEADER", "Snapshot manifest is empty (missing header).");
    }
    header = parseSnapshotHeaderLine(first.value.text);
  } finally {
    await lineIter.return().catch(() => {});
  }

  const reader = new StreamingSnapshotReader({
    header,
    limits,
    openRawStream: normalized.openStream,
    compressedSize: normalized.compressedSize,
  });

  if (opts?.eagerIndex) {
    await reader.ensureIndex(signal);
  }

  return reader;
}

/**
 * Open a snapshot stored on any registered `FileSystemProvider` (`@/lib/fs`).
 */
export async function openSnapshotFromPath(
  snapshotPath: FsPath,
  opts?: OpenSnapshotOptions & { registry?: ProviderRegistry }
): Promise<SnapshotReader> {
  const registry = opts?.registry ?? fsRegistry;
  const { provider, path: canonical } = registry.resolve(snapshotPath);
  const st = await provider.stat(canonical, { followSymlinks: true, signal: opts?.signal });
  if (st.kind !== "file") {
    throw new SnapshotError("INVALID_FORMAT", `"${st.name}" is not a snapshot file.`);
  }
  return openSnapshot(
    {
      compressedSize: st.size,
      openStream: (sig) => provider.read(canonical, { signal: sig }),
    },
    opts
  );
}

export { DEFAULT_SNAPSHOT_LIMITS };
