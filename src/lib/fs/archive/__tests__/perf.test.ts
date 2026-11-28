/**
 * Measurable archive performance tests (issue #16):
 * 1. Listing a 50,000-entry ZIP parses the central directory only (no entry
 *    decompression, zero local header reads) well within budget.
 * 2. Streaming a 1 GiB archive entry completes with strictly bounded memory
 *    (never buffers the entry in RAM).
 */
import { describe, it, expect } from "vitest";
import { MemoryProvider, ZipArchiveReader, createProviderByteSource } from "../../index";
import type { RandomAccessSource } from "../byteSource";
import { perfBudget } from "@/test/perfBudget";

const enc = (s: string) => new TextEncoder().encode(s);

/**
 * Synthesize a spec-compliant 50,000-entry ZIP central directory + EOCD backed
 * by a `RandomAccessSource` that tracks every byte range read, proving `list()`
 * touches ONLY EOCD + central directory and never reads local file headers or
 * file payloads.
 */
function buildSynthetic50kZipSource(entryCount: number): {
  source: RandomAccessSource;
  rangesRead: Array<{ offset: number; length: number }>;
  cdOffset: number;
} {
  const namePrefix = "dir/file_";
  const nameSuffix = ".txt";
  // Pre-compute central directory buffer directly for fast fixture setup
  const nameBufs: Uint8Array[] = new Array(entryCount);
  let cdSize = 0;
  for (let i = 0; i < entryCount; i++) {
    const b = enc(`${namePrefix}${i}${nameSuffix}`);
    nameBufs[i] = b;
    cdSize += 46 + b.byteLength;
  }

  // Reserve virtual space for local file headers + compressed payloads before CD
  const cdOffset = entryCount * 64;
  const cdAndEocd = new Uint8Array(cdSize + 22);
  const view = new DataView(cdAndEocd.buffer);

  let pos = 0;
  for (let i = 0; i < entryCount; i++) {
    const nb = nameBufs[i];
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, (3 << 8) | 20, true);
    view.setUint16(pos + 6, 20, true);
    view.setUint16(pos + 8, 0x0800, true); // UTF-8
    view.setUint16(pos + 10, 8, true); // deflate
    view.setUint16(pos + 12, 0, true);
    view.setUint16(pos + 14, 0x5821, true);
    view.setUint32(pos + 16, 0x12345678, true);
    view.setUint32(pos + 20, 12, true); // compressedSize
    view.setUint32(pos + 24, 24, true); // uncompressedSize
    view.setUint16(pos + 28, nb.byteLength, true);
    view.setUint16(pos + 30, 0, true);
    view.setUint16(pos + 32, 0, true);
    view.setUint32(pos + 38, (0o100644 << 16) >>> 0, true);
    view.setUint32(pos + 42, i * 64, true); // localHeaderOffset
    cdAndEocd.set(nb, pos + 46);
    pos += 46 + nb.byteLength;
  }

  // EOCD
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 8, entryCount, true);
  view.setUint16(pos + 10, entryCount, true);
  view.setUint32(pos + 12, cdSize, true);
  view.setUint32(pos + 16, cdOffset, true);

  const totalSize = cdOffset + cdAndEocd.byteLength;
  const rangesRead: Array<{ offset: number; length: number }> = [];

  const source: RandomAccessSource = {
    path: "memory://50k-entries.zip",
    size: totalSize,
    mtimeMs: 0,
    async readRange(offset, length) {
      rangesRead.push({ offset, length });
      const out = new Uint8Array(length);
      if (offset + length > cdOffset) {
        const srcStart = Math.max(0, offset - cdOffset);
        const dstStart = Math.max(0, cdOffset - offset);
        const copyLen = Math.min(length - dstStart, cdAndEocd.byteLength - srcStart);
        if (copyLen > 0) {
          out.set(cdAndEocd.subarray(srcStart, srcStart + copyLen), dstStart);
        }
      }
      return out;
    },
    async readStream() {
      throw new Error("list() must not stream payloads");
    },
  };

  return { source, rangesRead, cdOffset };
}

/**
 * Build a virtual 1 GiB stored ZIP file inside `MemoryProvider` so reading all
 * 1 GiB streams chunk-by-chunk without allocating 1 GiB in memory.
 */
function seedVirtual1GiBZip(mem: MemoryProvider, path: string): number {
  const ONE_GIB = 1024 * 1024 * 1024;
  const nameBytes = enc("huge-1gib.bin");

  const lfh = new Uint8Array(30 + nameBytes.byteLength);
  const lv = new DataView(lfh.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(6, 0x0800, true);
  lv.setUint16(8, 0, true); // store
  lv.setUint32(18, ONE_GIB, true);
  lv.setUint32(22, ONE_GIB, true);
  lv.setUint16(26, nameBytes.byteLength, true);
  lfh.set(nameBytes, 30);

  const dataStart = lfh.byteLength;
  const cdOffset = dataStart + ONE_GIB;

  const cd = new Uint8Array(46 + nameBytes.byteLength);
  const cv = new DataView(cd.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, (3 << 8) | 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(8, 0x0800, true);
  cv.setUint16(10, 0, true);
  cv.setUint32(20, ONE_GIB, true);
  cv.setUint32(24, ONE_GIB, true);
  cv.setUint16(28, nameBytes.byteLength, true);
  cv.setUint32(38, (0o100644 << 16) >>> 0, true);
  cv.setUint32(42, 0, true);
  cd.set(nameBytes, 46);

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, cd.byteLength, true);
  ev.setUint32(16, cdOffset, true);

  const trailer = new Uint8Array(cd.byteLength + eocd.byteLength);
  trailer.set(cd, 0);
  trailer.set(eocd, cd.byteLength);

  const totalZipSize = cdOffset + trailer.byteLength;

  mem.setVirtualFile(path, {
    size: totalZipSize,
    chunkSize: 4 * 1024 * 1024,
    fillChunk(offset, target) {
      const end = offset + target.byteLength;
      // Overlap with local file header
      if (offset < dataStart) {
        const take = Math.min(target.byteLength, dataStart - offset);
        target.set(lfh.subarray(offset, offset + take), 0);
      }
      // Overlap with 1 GiB payload (deterministic byte pattern)
      const payloadStart = Math.max(offset, dataStart);
      const payloadEnd = Math.min(end, cdOffset);
      if (payloadEnd > payloadStart) {
        const dstStart = payloadStart - offset;
        const dstEnd = payloadEnd - offset;
        target.fill(0x5a, dstStart, dstEnd);
      }
      // Overlap with CD + EOCD trailer
      if (end > cdOffset) {
        const srcStart = Math.max(0, offset - cdOffset);
        const dstStart = Math.max(0, cdOffset - offset);
        const take = Math.min(target.byteLength - dstStart, trailer.byteLength - srcStart);
        target.set(trailer.subarray(srcStart, srcStart + take), dstStart);
      }
    },
  });

  return ONE_GIB;
}

describe("Archive performance benchmarks (#16)", () => {
  it("lists 50,000 ZIP entries from central directory only without touching entry payloads", async () => {
    const { source, rangesRead, cdOffset } = buildSynthetic50kZipSource(50_000);
    const reader = new ZipArchiveReader(source);

    const t0 = performance.now();
    const entries = await reader.list();
    const elapsedMs = performance.now() - t0;

    expect(entries).toHaveLength(50_000);
    expect(entries[0].path).toBe("dir/file_0.txt");
    expect(entries[49_999].path).toBe("dir/file_49999.txt");

    // Every single read stayed strictly in the central directory / EOCD tail!
    for (const r of rangesRead) {
      expect(r.offset).toBeGreaterThanOrEqual(cdOffset);
    }
    expect(elapsedMs).toBeLessThan(perfBudget(3000));
    console.info(`[bench:zip-50k-list] 50,000 entries listed in ${elapsedMs.toFixed(1)} ms (${rangesRead.length} range reads)`);
    await reader.close();
  });

  it("streams a 1 GiB archive entry with bounded memory", async () => {
    const mem = new MemoryProvider({ readChunkSize: 4 * 1024 * 1024 });
    const expectedBytes = seedVirtual1GiBZip(mem, "memory://huge.zip");
    const source = await createProviderByteSource(mem, "memory://huge.zip");
    const reader = new ZipArchiveReader(source, { verifyCrc: false });

    const entries = await reader.list();
    expect(entries).toHaveLength(1);
    expect(entries[0].size).toBe(expectedBytes);

    const heapBefore = process.memoryUsage().heapUsed;
    let maxHeap = heapBefore;
    let totalRead = 0;
    let chunks = 0;

    const t0 = performance.now();
    const stream = await reader.read("huge-1gib.bin", { verifyCrc: false });
    const streamReader = stream.getReader();
    while (true) {
      const { done, value } = await streamReader.read();
      if (done) break;
      totalRead += value.byteLength;
      chunks++;
      // Verify deterministic payload sample without buffering
      expect(value[0]).toBe(0x5a);
      if (chunks % 32 === 0) {
        const curHeap = process.memoryUsage().heapUsed;
        if (curHeap > maxHeap) maxHeap = curHeap;
      }
    }
    const elapsedMs = performance.now() - t0;
    const heapDeltaMb = (maxHeap - heapBefore) / (1024 * 1024);

    expect(totalRead).toBe(expectedBytes);
    expect(chunks).toBeGreaterThanOrEqual(256);
    // Bounded memory: streaming 1 GiB must NOT buffer anywhere near 1 GiB
    expect(heapDeltaMb).toBeLessThan(128);
    console.info(
      `[bench:zip-1gib-stream] streamed 1 GiB in ${elapsedMs.toFixed(1)} ms across ${chunks} chunks (peak heap delta ${heapDeltaMb.toFixed(1)} MiB)`
    );
    await reader.close();
  });
});
