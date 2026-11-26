/**
 * Streaming byte utilities for provider-agnostic file comparison and transfer.
 *
 * Key properties:
 * - Bounded memory: streams compare and copy in 4 MiB chunks with backpressure.
 * - Arbitrary chunk boundary alignment: two providers yielding differently sized
 *   chunks still compare accurately byte-for-byte.
 * - Early exit and cancellation: returns `false` on the first differing byte
 *   and always cancels both readers in `finally` so file handles never leak.
 */
import { checkAborted, FsError, toFsError } from "./errors";
import { parentFsPath } from "./registry";
import type { FileSystemProvider, FsPath } from "./types";
import { decodeTextPreservingEndings } from "@/lib/text";

/** Default 4 MiB chunk size for streaming reads and comparisons. */
export const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;

export interface StreamsEqualOptions {
  /** Target chunk size hint (default 4 MiB). */
  chunkSize?: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/**
 * Compare two byte streams for exact equality with early exit, arbitrary chunk
 * boundary alignment, backpressure, and `AbortSignal` cancellation.
 */
export async function streamsEqual(
  a: ReadableStream<Uint8Array>,
  b: ReadableStream<Uint8Array>,
  opts: StreamsEqualOptions = {}
): Promise<boolean> {
  const { signal } = opts;
  checkAborted(signal);

  const readerA = a.getReader();
  const readerB = b.getReader();

  let bufA: Uint8Array = new Uint8Array(0);
  let offA = 0;
  let doneA = false;

  let bufB: Uint8Array = new Uint8Array(0);
  let offB = 0;
  let doneB = false;

  const onAbort = () => {
    void readerA.cancel(signal?.reason).catch(() => {});
    void readerB.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      checkAborted(signal);

      // Refill whichever buffer(s) are exhausted; if both are empty, pull concurrently.
      const needA = offA >= bufA.byteLength && !doneA;
      const needB = offB >= bufB.byteLength && !doneB;

      if (needA && needB) {
        const [resA, resB] = await Promise.all([readerA.read(), readerB.read()]);
        checkAborted(signal);
        if (resA.done) {
          doneA = true;
          bufA = new Uint8Array(0);
          offA = 0;
        } else {
          bufA = resA.value;
          offA = 0;
        }
        if (resB.done) {
          doneB = true;
          bufB = new Uint8Array(0);
          offB = 0;
        } else {
          bufB = resB.value;
          offB = 0;
        }
      } else if (needA) {
        const resA = await readerA.read();
        checkAborted(signal);
        if (resA.done) {
          doneA = true;
          bufA = new Uint8Array(0);
          offA = 0;
        } else {
          bufA = resA.value;
          offA = 0;
        }
      } else if (needB) {
        const resB = await readerB.read();
        checkAborted(signal);
        if (resB.done) {
          doneB = true;
          bufB = new Uint8Array(0);
          offB = 0;
        } else {
          bufB = resB.value;
          offB = 0;
        }
      }

      const remA = bufA.byteLength - offA;
      const remB = bufB.byteLength - offB;

      // Skip zero-length chunks emitted by a producer.
      if (remA === 0 && !doneA) continue;
      if (remB === 0 && !doneB) continue;

      // Both exhausted at the same byte offset -> equal.
      if (remA === 0 && doneA && remB === 0 && doneB) {
        return true;
      }

      // One side ended while the other still has bytes -> length mismatch.
      if ((remA === 0 && doneA) || (remB === 0 && doneB)) {
        return false;
      }

      // Compare the overlapping slice byte-by-byte.
      const len = Math.min(remA, remB);
      for (let i = 0; i < len; i++) {
        if (bufA[offA + i] !== bufB[offB + i]) {
          return false;
        }
      }
      offA += len;
      offB += len;
    }
  } catch (err) {
    if (signal?.aborted) {
      throw new FsError("ECANCELED", "Stream comparison was cancelled.", { cause: err });
    }
    throw toFsError(err);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await Promise.allSettled([
      doneA ? Promise.resolve() : readerA.cancel().catch(() => {}),
      doneB ? Promise.resolve() : readerB.cancel().catch(() => {}),
    ]);
    try {
      readerA.releaseLock();
    } catch {
      // Ignore if already released.
    }
    try {
      readerB.releaseLock();
    } catch {
      // Ignore if already released.
    }
  }
}

/** Collect a `ReadableStream<Uint8Array>` into a single contiguous `Uint8Array`. */
export async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
  opts?: { maxBytes?: number; signal?: AbortSignal }
): Promise<Uint8Array> {
  const signal = opts?.signal;
  const maxBytes = opts?.maxBytes;
  checkAborted(signal);

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      checkAborted(signal);
      const res = await reader.read();
      checkAborted(signal);
      if (res.done) {
        done = true;
        break;
      }
      const chunk = res.value;
      if (chunk.byteLength === 0) continue;

      if (maxBytes !== undefined && total + chunk.byteLength > maxBytes) {
        const take = maxBytes - total;
        if (take > 0) {
          chunks.push(chunk.subarray(0, take));
          total += take;
        }
        break;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
      if (maxBytes !== undefined && total >= maxBytes) break;
    }
  } catch (err) {
    if (signal?.aborted) {
      throw new FsError("ECANCELED", "Read was cancelled.", { cause: err });
    }
    throw toFsError(err);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!done) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore.
    }
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return chunks[0];
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

/** Read a stream as decoded text, detecting BOM / UTF-8 / legacy encodings. */
export async function readStreamText(
  stream: ReadableStream<Uint8Array>,
  opts?: { signal?: AbortSignal; encodingHint?: string }
): Promise<string> {
  const bytes = await readStreamBytes(stream, opts);
  return decodeTextPreservingEndings(bytes, opts?.encodingHint).rawText;
}

/** Create a pull-based `ReadableStream<Uint8Array>` from a `Uint8Array`. */
export function bytesToStream(
  bytes: Uint8Array,
  opts?: { chunkSize?: number; offset?: number; length?: number; signal?: AbortSignal }
): ReadableStream<Uint8Array> {
  const chunkSize = Math.max(1, opts?.chunkSize ?? DEFAULT_CHUNK_BYTES);
  const start = Math.max(0, Math.min(opts?.offset ?? 0, bytes.byteLength));
  const end =
    opts?.length !== undefined
      ? Math.min(start + Math.max(0, opts.length), bytes.byteLength)
      : bytes.byteLength;
  const signal = opts?.signal;
  let pos = start;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (signal?.aborted) {
        controller.error(new FsError("ECANCELED", "Read was cancelled.", { cause: signal.reason }));
        return;
      }
      if (pos >= end) {
        controller.close();
        return;
      }
      const next = Math.min(pos + chunkSize, end);
      controller.enqueue(bytes.subarray(pos, next));
      pos = next;
      if (pos >= end) {
        controller.close();
      }
    },
  });
}

/**
 * Create a pull-based `ReadableStream<Uint8Array>` from a `Blob` or `File`.
 * Streams in `chunkSize` slices (default 4 MiB) so large files never load
 * completely into memory.
 */
export function blobToStream(
  blob: Blob,
  opts?: { chunkSize?: number; offset?: number; length?: number; signal?: AbortSignal; path?: string }
): ReadableStream<Uint8Array> {
  const chunkSize = Math.max(1, opts?.chunkSize ?? DEFAULT_CHUNK_BYTES);
  const start = Math.max(0, Math.min(opts?.offset ?? 0, blob.size));
  const end =
    opts?.length !== undefined
      ? Math.min(start + Math.max(0, opts.length), blob.size)
      : blob.size;
  const signal = opts?.signal;
  const path = opts?.path;
  let pos = start;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal?.aborted) {
        controller.error(
          new FsError("ECANCELED", "Read was cancelled.", { path, cause: signal.reason })
        );
        return;
      }
      if (pos >= end) {
        controller.close();
        return;
      }
      try {
        // For small full-file reads, invoke `blob.arrayBuffer()` directly so
        // callers/tests that intercept `File.arrayBuffer()` observe the read.
        let buf: ArrayBuffer;
        if (pos === 0 && end === blob.size && blob.size <= chunkSize) {
          buf = await blob.arrayBuffer();
          pos = end;
        } else {
          const next = Math.min(pos + chunkSize, end);
          buf = await blob.slice(pos, next).arrayBuffer();
          pos = next;
        }
        if (signal?.aborted) {
          controller.error(
            new FsError("ECANCELED", "Read was cancelled.", { path, cause: signal.reason })
          );
          return;
        }
        controller.enqueue(new Uint8Array(buf));
        if (pos >= end) {
          controller.close();
        }
      } catch (err) {
        controller.error(toFsError(err, path));
      }
    },
  });
}

/**
 * Stream a file directly from `srcProvider` to `dstProvider` without buffering
 * the entire file in memory.
 */
export async function copyBetweenProviders(
  srcProvider: FileSystemProvider,
  srcPath: FsPath,
  dstProvider: FileSystemProvider,
  dstPath: FsPath,
  opts?: { signal?: AbortSignal; ensureParentDirs?: boolean }
): Promise<void> {
  checkAborted(opts?.signal, dstPath);
  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new FsError("EPERM", `Provider "${dstProvider.label}" does not support writing.`, {
      path: dstPath,
    });
  }
  if (opts?.ensureParentDirs && dstProvider.mkdir) {
    const parent = parentFsPath(dstPath);
    if (parent !== dstPath) {
      await dstProvider.mkdir(parent, { recursive: true, signal: opts.signal });
    }
  }
  const stream = await srcProvider.read(srcPath, { signal: opts?.signal });
  await dstProvider.write(dstPath, stream, { signal: opts?.signal });
}
