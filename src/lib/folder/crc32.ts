/**
 * Streaming IEEE 802.3 CRC-32 checksum implementation (polynomial `0xEDB88320`).
 *
 * Pure, worker-safe, bounded memory.
 *
 * Security / correctness note:
 * CRC-32 is an error-detection checksum, NOT a cryptographic hash. Two distinct
 * files can collide to the same 32-bit CRC-32 value. Users who require byte-exact
 * certainty should select binary comparison instead of CRC-32.
 */
import { checkAborted, FsError, toFsError } from "@/lib/fs/errors";

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export class Crc32 {
  private crc = 0xffffffff;

  update(chunk: Uint8Array): void {
    let c = this.crc;
    for (let i = 0; i < chunk.byteLength; i++) {
      c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
    }
    this.crc = c;
  }

  /** Return unsigned 32-bit IEEE 802.3 CRC-32 digest. */
  digest(): number {
    return (this.crc ^ 0xffffffff) >>> 0;
  }

  reset(): void {
    this.crc = 0xffffffff;
  }
}

/** Compute unsigned 32-bit CRC-32 synchronously for an in-memory buffer. */
export function crc32Bytes(bytes: Uint8Array): number {
  const hasher = new Crc32();
  hasher.update(bytes);
  return hasher.digest();
}

/** Format a CRC-32 digest for display; returns `"—"` when no CRC was computed (never fabricated). */
export function formatCrc32(crc: number | undefined): string {
  if (crc === undefined) return "—";
  return (crc >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

export interface Crc32StreamOptions {
  /** Called with each chunk's byte length as bytes are streamed. */
  onBytes?: (chunkBytes: number) => void;
  /** Optional hard cap on bytes read from the stream. */
  maxBytes?: number;
}

/**
 * Compute IEEE 802.3 CRC-32 over a `ReadableStream<Uint8Array>` with streaming
 * bounded memory and `AbortSignal` cancellation.
 */
export async function crc32Stream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  opts?: Crc32StreamOptions
): Promise<number> {
  checkAborted(signal);
  const reader = stream.getReader();
  const hasher = new Crc32();
  const maxBytes = opts?.maxBytes;
  let totalRead = 0;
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

      if (maxBytes !== undefined && totalRead + chunk.byteLength > maxBytes) {
        const take = maxBytes - totalRead;
        if (take > 0) {
          hasher.update(chunk.subarray(0, take));
          totalRead += take;
          opts?.onBytes?.(take);
        }
        break;
      }

      hasher.update(chunk);
      totalRead += chunk.byteLength;
      opts?.onBytes?.(chunk.byteLength);
      if (maxBytes !== undefined && totalRead >= maxBytes) break;
    }
    return hasher.digest();
  } catch (err) {
    if (signal?.aborted) {
      throw new FsError("ECANCELED", "CRC-32 calculation was cancelled.", { cause: err });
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
      // Ignore if already released.
    }
  }
}
