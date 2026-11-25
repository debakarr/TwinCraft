/**
 * Pure, worker-safe archive codecs: CRC-32, CP437 filename decoding, Web
 * Streams deflate-raw/gzip wrappers with pure-JS RFC 1951 inflate fallback,
 * and streaming bomb-guard / CRC / range-slice transforms.
 */
import { checkAborted, FsError } from "../errors";
import { ArchiveError, type ArchiveLimits } from "./types";

// ---------------------------------------------------------------------------
// IEEE 802.3 CRC-32
// ---------------------------------------------------------------------------

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/** Initialize a running CRC-32 state. */
export function crc32Init(): number {
  return 0xffffffff;
}

/** Update running CRC-32 state with a byte chunk. */
export function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < chunk.byteLength; i++) {
    c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

/** Finalize a running CRC-32 state into an unsigned 32-bit integer. */
export function crc32Finalize(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

/** Compute the unsigned 32-bit CRC-32 of a byte buffer. */
export function crc32(bytes: Uint8Array): number {
  return crc32Finalize(crc32Update(crc32Init(), bytes));
}

// ---------------------------------------------------------------------------
// CP437 decoding (for legacy ZIP filenames without UTF-8 flag bit 11)
// ---------------------------------------------------------------------------

const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

/** Decode a CP437-encoded byte buffer to a JavaScript string. */
export function decodeCp437(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  }
  return out;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

/** Decode an archive filename honoring UTF-8 flag bit 11 and encoding overrides. */
export function decodeArchiveFilename(
  bytes: Uint8Array,
  utf8Flag: boolean,
  encoding: "auto" | "utf-8" | "cp437" = "auto"
): string {
  if (encoding === "utf-8" || (encoding === "auto" && utf8Flag)) {
    return utf8Decoder.decode(bytes);
  }
  return decodeCp437(bytes);
}

// ---------------------------------------------------------------------------
// Minimal RFC 1951 raw-deflate fallback (used only if DecompressionStream
// "deflate-raw" is unavailable in the host runtime).
// ---------------------------------------------------------------------------

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CODE_LEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface HuffmanTable {
  counts: Int32Array;
  symbols: Int32Array;
  maxBits: number;
}

function buildHuffman(lengths: Uint8Array, count: number): HuffmanTable {
  const counts = new Int32Array(16);
  let maxBits = 0;
  for (let i = 0; i < count; i++) {
    const len = lengths[i];
    if (len > 0) {
      counts[len]++;
      if (len > maxBits) maxBits = len;
    }
  }
  const offsets = new Int32Array(16);
  let total = 0;
  for (let b = 1; b <= 15; b++) {
    offsets[b] = total;
    total += counts[b];
  }
  const symbols = new Int32Array(total);
  for (let i = 0; i < count; i++) {
    const len = lengths[i];
    if (len > 0) {
      symbols[offsets[len]++] = i;
    }
  }
  return { counts, symbols, maxBits };
}

const FIXED_LIT_TABLE = (() => {
  const lens = new Uint8Array(288);
  lens.fill(8, 0, 144);
  lens.fill(9, 144, 256);
  lens.fill(7, 256, 280);
  lens.fill(8, 280, 288);
  return buildHuffman(lens, 288);
})();

const FIXED_DIST_TABLE = (() => {
  const lens = new Uint8Array(32);
  lens.fill(5);
  return buildHuffman(lens, 32);
})();

/** Pure-JS RFC 1951 raw deflate decoder (fallback when native `DecompressionStream` is absent). */
export function inflateRawFallback(input: Uint8Array, maxOutputBytes?: number): Uint8Array {
  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const readBits = (n: number): number => {
    while (bitCount < n) {
      if (bytePos >= input.byteLength) {
        throw new ArchiveError("CORRUPT_ARCHIVE", "Unexpected EOF in deflate stream.");
      }
      bitBuf |= input[bytePos++] << bitCount;
      bitCount += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  };

  const decodeSymbol = (table: HuffmanTable): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      code |= readBits(1);
      const count = table.counts[len];
      if (code - count < first) {
        return table.symbols[index + (code - first)];
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new ArchiveError("CORRUPT_ARCHIVE", "Invalid Huffman code in deflate stream.");
  };

  let cap = Math.max(256, input.byteLength * 2);
  let out = new Uint8Array(cap);
  let outLen = 0;

  const ensure = (extra: number) => {
    const needed = outLen + extra;
    if (maxOutputBytes !== undefined && needed > maxOutputBytes) {
      throw new ArchiveError("ZIP_BOMB", "Decompressed entry exceeds safety size limit.");
    }
    if (needed <= cap) return;
    while (cap < needed) cap = Math.min(cap * 2, maxOutputBytes ?? cap * 2);
    if (cap < needed) cap = needed;
    const next = new Uint8Array(cap);
    next.set(out.subarray(0, outLen));
    out = next;
  };

  let isFinal = 0;
  while (!isFinal) {
    isFinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > input.byteLength) {
        throw new ArchiveError("CORRUPT_ARCHIVE", "Truncated stored deflate block.");
      }
      const len = input[bytePos] | (input[bytePos + 1] << 8);
      const nlen = input[bytePos + 2] | (input[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen || bytePos + len > input.byteLength) {
        throw new ArchiveError("CORRUPT_ARCHIVE", "Corrupt stored deflate block length.");
      }
      ensure(len);
      out.set(input.subarray(bytePos, bytePos + len), outLen);
      bytePos += len;
      outLen += len;
    } else if (btype === 1 || btype === 2) {
      let litTable = FIXED_LIT_TABLE;
      let distTable = FIXED_DIST_TABLE;
      if (btype === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clLens[CODE_LEN_ORDER[i]] = readBits(3);
        const clTable = buildHuffman(clLens, 19);
        const totalLens = hlit + hdist;
        const lens = new Uint8Array(totalLens);
        let idx = 0;
        while (idx < totalLens) {
          const sym = decodeSymbol(clTable);
          if (sym < 16) {
            lens[idx++] = sym;
          } else if (sym === 16) {
            if (idx === 0) throw new ArchiveError("CORRUPT_ARCHIVE", "Invalid repeat code.");
            const rep = readBits(2) + 3;
            const prev = lens[idx - 1];
            for (let r = 0; r < rep && idx < totalLens; r++) lens[idx++] = prev;
          } else if (sym === 17) {
            const rep = readBits(3) + 3;
            idx = Math.min(totalLens, idx + rep);
          } else if (sym === 18) {
            const rep = readBits(7) + 11;
            idx = Math.min(totalLens, idx + rep);
          }
        }
        litTable = buildHuffman(lens.subarray(0, hlit), hlit);
        distTable = buildHuffman(lens.subarray(hlit), hdist);
      }
      while (true) {
        const sym = decodeSymbol(litTable);
        if (sym < 256) {
          ensure(1);
          out[outLen++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lIdx = sym - 257;
          if (lIdx >= LENGTH_BASE.length) {
            throw new ArchiveError("CORRUPT_ARCHIVE", "Invalid deflate length symbol.");
          }
          const length = LENGTH_BASE[lIdx] + readBits(LENGTH_EXTRA[lIdx]);
          const dSym = decodeSymbol(distTable);
          if (dSym >= DIST_BASE.length) {
            throw new ArchiveError("CORRUPT_ARCHIVE", "Invalid deflate distance symbol.");
          }
          const dist = DIST_BASE[dSym] + readBits(DIST_EXTRA[dSym]);
          if (dist > outLen) {
            throw new ArchiveError("CORRUPT_ARCHIVE", "Deflate back-reference exceeds output.");
          }
          ensure(length);
          for (let i = 0; i < length; i++) {
            out[outLen] = out[outLen - dist];
            outLen++;
          }
        }
      }
    } else {
      throw new ArchiveError("CORRUPT_ARCHIVE", "Invalid deflate block type 3.");
    }
  }
  return out.subarray(0, outLen);
}

// ---------------------------------------------------------------------------
// Native Web DecompressionStream / CompressionStream helpers
// ---------------------------------------------------------------------------

let nativeDeflateRawSupported: boolean | null = null;

function hasNativeDeflateRaw(): boolean {
  if (nativeDeflateRawSupported !== null) return nativeDeflateRawSupported;
  try {
    if (typeof DecompressionStream !== "function") {
      nativeDeflateRawSupported = false;
      return false;
    }
    new DecompressionStream("deflate-raw");
    nativeDeflateRawSupported = true;
  } catch {
    nativeDeflateRawSupported = false;
  }
  return nativeDeflateRawSupported;
}

/**
 * Create a TransformStream that inflates raw deflate bytes, preferring native
 * `DecompressionStream("deflate-raw")` with automatic pure-JS fallback.
 */
export function createInflateRawTransform(
  maxOutputBytes?: number
): TransformStream<Uint8Array, Uint8Array> {
  if (hasNativeDeflateRaw()) {
    return new DecompressionStream("deflate-raw") as unknown as TransformStream<
      Uint8Array,
      Uint8Array
    >;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk) {
      chunks.push(chunk);
      total += chunk.byteLength;
    },
    flush(controller) {
      const merged = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.byteLength;
      }
      controller.enqueue(inflateRawFallback(merged, maxOutputBytes));
    },
  });
}

/** Create a native GZIP decompression TransformStream. */
export function createGunzipTransform(): TransformStream<Uint8Array, Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new ArchiveError(
      "UNSUPPORTED_COMPRESSION",
      "GZIP decompression is not supported in this environment."
    );
  }
  return new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
}

/** Compress a byte array using raw deflate (`CompressionStream("deflate-raw")`). */
export async function deflateRawBytes(
  data: Uint8Array,
  signal?: AbortSignal
): Promise<Uint8Array> {
  checkAborted(signal);
  if (typeof CompressionStream !== "function") {
    throw new ArchiveError(
      "UNSUPPORTED_COMPRESSION",
      "Deflate compression is not supported in this environment."
    );
  }
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => {});
  const reader = cs.readable.getReader();
  const out: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      checkAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        out.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of out) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return merged;
}

/** Compress a byte array using GZIP (`CompressionStream("gzip")`). */
export async function gzipBytes(data: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  checkAborted(signal);
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => {});
  const reader = cs.readable.getReader();
  const out: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      checkAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        out.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of out) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Streaming entry pipeline: bomb guard + optional CRC-32 + range slice + abort
// ---------------------------------------------------------------------------

export interface GuardedStreamOptions {
  path: string;
  limits: ArchiveLimits;
  /** Compressed byte count (used for dynamic ratio bomb detection). */
  compressedSize?: number;
  /** Expected uncompressed byte count if known from header (detects forged headers). */
  expectedSize?: number;
  /** Expected CRC-32 if verifying full stream. */
  expectedCrc32?: number;
  verifyCrc?: boolean;
  offset?: number;
  length?: number;
  signal?: AbortSignal;
}

/**
 * Wrap a decompressed (or raw stored) byte stream with:
 * - Dynamic decompression-bomb detection (size + compression ratio + forged-header cap)
 * - Optional CRC-32 verification on full reads
 * - On-the-fly `[offset, offset + length)` byte-range slicing with early upstream cancel
 * - Clean `AbortSignal` cancellation (`FsError("ECANCELED")`)
 */
export function createGuardedEntryStream(
  source: ReadableStream<Uint8Array>,
  opts: GuardedStreamOptions
): ReadableStream<Uint8Array> {
  const startOffset = Math.max(0, opts.offset ?? 0);
  const requestedLen = opts.length !== undefined ? Math.max(0, opts.length) : undefined;
  const endOffset = requestedLen !== undefined ? startOffset + requestedLen : Infinity;
  const isFullRead = startOffset === 0 && requestedLen === undefined;
  const checkCrc = Boolean(opts.verifyCrc && opts.expectedCrc32 !== undefined && isFullRead);
  const { limits, compressedSize, expectedSize, signal, path } = opts;

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let seenBytes = 0;
  let crc = crc32Init();
  let closed = false;

  const cleanup = async (reason?: unknown) => {
    if (!reader) return;
    const r = reader;
    reader = null;
    try {
      await r.cancel(reason).catch(() => {});
    } finally {
      try {
        r.releaseLock();
      } catch {
        // Ignore already released.
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal?.aborted) {
        closed = true;
        void source.cancel(signal.reason).catch(() => {});
        controller.error(
          new FsError("ECANCELED", "Archive read was cancelled.", { path, cause: signal.reason })
        );
        return;
      }
      if (requestedLen === 0) {
        closed = true;
        void source.cancel().catch(() => {});
        controller.close();
        return;
      }
      reader = source.getReader();
    },

    async pull(controller) {
      if (closed || !reader) return;
      if (signal?.aborted) {
        closed = true;
        await cleanup(signal.reason);
        controller.error(
          new FsError("ECANCELED", "Archive read was cancelled.", { path, cause: signal.reason })
        );
        return;
      }

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (signal?.aborted) {
            closed = true;
            await cleanup(signal.reason);
            controller.error(
              new FsError("ECANCELED", "Archive read was cancelled.", {
                path,
                cause: signal.reason,
              })
            );
            return;
          }

          if (done) {
            closed = true;
            const r = reader;
            reader = null;
            try {
              r?.releaseLock();
            } catch {
              // Ignore.
            }
            if (isFullRead && expectedSize !== undefined && seenBytes !== expectedSize) {
              controller.error(
                new ArchiveError(
                  "CORRUPT_ARCHIVE",
                  `Entry "${path}" size mismatch: expected ${expectedSize} bytes, got ${seenBytes}.`,
                  { path }
                )
              );
              return;
            }
            if (checkCrc) {
              const actual = crc32Finalize(crc);
              if (actual !== opts.expectedCrc32) {
                controller.error(
                  new ArchiveError(
                    "BAD_CRC",
                    `CRC-32 mismatch for "${path}": expected 0x${opts.expectedCrc32!.toString(16)}, got 0x${actual.toString(16)}.`,
                    { path }
                  )
                );
                return;
              }
            }
            controller.close();
            return;
          }

          if (!value || value.byteLength === 0) continue;

          const prevSeen = seenBytes;
          seenBytes += value.byteLength;

          // Dynamic bomb & forged-header guards
          if (seenBytes > limits.maxEntryUncompressedBytes) {
            closed = true;
            await cleanup();
            controller.error(
              new ArchiveError(
                "ZIP_BOMB",
                `Entry "${path}" exceeds maximum uncompressed size limit (${limits.maxEntryUncompressedBytes} bytes).`,
                { path }
              )
            );
            return;
          }
          if (expectedSize !== undefined && seenBytes > expectedSize) {
            closed = true;
            await cleanup();
            controller.error(
              new ArchiveError(
                "ZIP_BOMB",
                `Entry "${path}" decompressed beyond declared size (${expectedSize} bytes).`,
                { path }
              )
            );
            return;
          }
          if (
            compressedSize !== undefined &&
            seenBytes >= limits.minRatioCheckBytes &&
            seenBytes / Math.max(1, compressedSize) > limits.maxCompressionRatio
          ) {
            closed = true;
            await cleanup();
            controller.error(
              new ArchiveError(
                "ZIP_BOMB",
                `Entry "${path}" exceeded maximum compression ratio (${limits.maxCompressionRatio}:1).`,
                { path }
              )
            );
            return;
          }

          if (checkCrc) {
            crc = crc32Update(crc, value);
          }

          // Range slice emission
          if (seenBytes <= startOffset) {
            continue;
          }
          const sliceStart = Math.max(0, startOffset - prevSeen);
          const sliceEnd = Math.min(value.byteLength, endOffset - prevSeen);
          if (sliceEnd > sliceStart) {
            const slice =
              sliceStart === 0 && sliceEnd === value.byteLength
                ? value
                : value.subarray(sliceStart, sliceEnd);
            controller.enqueue(slice);
          }

          if (seenBytes >= endOffset) {
            closed = true;
            await cleanup();
            controller.close();
            return;
          }

          // Emitted one chunk; return to honor downstream backpressure.
          if (sliceEnd > sliceStart) return;
        }
      } catch (err) {
        closed = true;
        await cleanup(err);
        if (signal?.aborted) {
          controller.error(
            new FsError("ECANCELED", "Archive read was cancelled.", { path, cause: err })
          );
        } else if (err instanceof FsError) {
          controller.error(err);
        } else {
          controller.error(
            new ArchiveError(
              "CORRUPT_ARCHIVE",
              `Failed to decompress "${path}": ${err instanceof Error ? err.message : String(err)}`,
              { path, cause: err }
            )
          );
        }
      }
    },

    async cancel(reason) {
      closed = true;
      await cleanup(reason);
    },
  });
}

/**
 * Pipe `input` through a decompression `TransformStream` without leaving
 * unhandled rejections when the consumer cancels or errors early.
 */
export function pipeDecompressStream(
  input: ReadableStream<Uint8Array>,
  transform: TransformStream<Uint8Array, Uint8Array>,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  const output = new ReadableStream<Uint8Array>({
    start(controller) {
      const reader = transform.readable.getReader();
      const writer = transform.writable.getWriter();
      const srcReader = input.getReader();
      let done = false;

      const fail = (err: unknown) => {
        if (done) return;
        done = true;
        void srcReader.cancel(err).catch(() => {});
        void writer.abort(err).catch(() => {});
        void reader.cancel(err).catch(() => {});
        controller.error(err);
      };

      const pumpInput = async () => {
        try {
          while (!done) {
            if (signal?.aborted) {
              fail(new FsError("ECANCELED", "Archive decompression cancelled.", { cause: signal.reason }));
              return;
            }
            const res = await srcReader.read();
            if (done) break;
            if (res.done) {
              await writer.close();
              return;
            }
            if (res.value && res.value.byteLength > 0) {
              await writer.ready;
              if (done) break;
              await writer.write(res.value);
            }
          }
        } catch (err) {
          fail(err);
        } finally {
          try {
            srcReader.releaseLock();
          } catch {
            // Ignore.
          }
          try {
            writer.releaseLock();
          } catch {
            // Ignore.
          }
        }
      };

      const pumpOutput = async () => {
        try {
          while (!done) {
            const res = await reader.read();
            if (done) break;
            if (res.done) {
              done = true;
              controller.close();
              return;
            }
            if (res.value && res.value.byteLength > 0) {
              controller.enqueue(res.value);
            }
          }
        } catch (err) {
          fail(err);
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Ignore.
          }
        }
      };

      void pumpInput();
      void pumpOutput();
    },
    cancel(reason) {
      void input.cancel(reason).catch(() => {});
    },
  });
  return output;
}
