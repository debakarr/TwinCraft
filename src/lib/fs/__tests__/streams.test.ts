/**
 * Stream comparator unit tests + 1 GiB bounded-memory streaming copy check (issue #15).
 */
import { describe, it, expect } from "vitest";
import {
  copyBetweenProviders,
  FsError,
  MemoryProvider,
  streamsEqual,
} from "../index";

function fromParts(parts: Uint8Array[], onPull?: (idx: number) => void, onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (i >= parts.length) {
          controller.close();
          return;
        }
        onPull?.(i);
        controller.enqueue(parts[i++]);
      },
      cancel() {
        onCancel?.();
      },
    },
    { highWaterMark: 0 }
  );
}

const enc = (s: string) => new TextEncoder().encode(s);

describe("streamsEqual", () => {
  it("treats identical streams as equal, including empty streams", async () => {
    expect(await streamsEqual(fromParts([]), fromParts([]))).toBe(true);
    expect(await streamsEqual(fromParts([enc("abcdef")]), fromParts([enc("abcdef")]))).toBe(true);
  });

  it("handles arbitrary mismatched chunk boundaries and zero-length chunks", async () => {
    const a = fromParts([new Uint8Array(0), enc("a"), enc("bc"), enc("defg"), new Uint8Array(0), enc("h")]);
    const b = fromParts([enc("ab"), new Uint8Array(0), enc("cde"), enc("fgh")]);
    expect(await streamsEqual(a, b)).toBe(true);
  });

  it("detects first-byte diff and exits early without reading remaining chunks", async () => {
    let pulledA = 0;
    let pulledB = 0;
    let cancelledA = false;
    let cancelledB = false;

    const a = fromParts(
      [enc("Xaaa"), enc("bbbb"), enc("cccc")],
      () => { pulledA++; },
      () => { cancelledA = true; }
    );
    const b = fromParts(
      [enc("Yaaa"), enc("bbbb"), enc("cccc")],
      () => { pulledB++; },
      () => { cancelledB = true; }
    );

    expect(await streamsEqual(a, b)).toBe(false);
    expect(pulledA).toBe(1);
    expect(pulledB).toBe(1);
    expect(cancelledA).toBe(true);
    expect(cancelledB).toBe(true);
  });

  it("detects diff across chunk boundaries and size mismatches", async () => {
    expect(
      await streamsEqual(
        fromParts([enc("abc"), enc("def")]),
        fromParts([enc("ab"), enc("cdex")])
      )
    ).toBe(false);

    // A shorter than B
    expect(await streamsEqual(fromParts([enc("abc")]), fromParts([enc("abc"), enc("d")]))).toBe(
      false
    );
    // B shorter than A
    expect(await streamsEqual(fromParts([enc("abcd")]), fromParts([enc("abc")]))).toBe(false);
  });

  it("aborts cleanly on AbortSignal and cancels both underlying readers", async () => {
    let cancelledA = false;
    let cancelledB = false;
    const ctrl = new AbortController();

    const makeSlow = (onCancel: () => void) => {
      let n = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise((r) => setTimeout(r, 10));
          if (n++ >= 50) {
            controller.close();
          } else {
            controller.enqueue(new Uint8Array(64).fill(1));
          }
        },
        cancel() {
          onCancel();
        },
      });
    };

    const p = streamsEqual(
      makeSlow(() => { cancelledA = true; }),
      makeSlow(() => { cancelledB = true; }),
      { signal: ctrl.signal }
    );
    setTimeout(() => ctrl.abort(), 15);

    await expect(p).rejects.toSatisfy(
      (err: unknown) => err instanceof FsError && err.code === "ECANCELED"
    );
    expect(cancelledA).toBe(true);
    expect(cancelledB).toBe(true);
  });
});

describe("1 GiB streaming copy between providers (bounded memory)", () => {
  it("streams a 1 GiB file between two providers without loading it into memory", async () => {
    const ONE_GIB = 1024 * 1024 * 1024;
    const CHUNK = 4 * 1024 * 1024;

    const src = new MemoryProvider({ id: "srcmem", scheme: "srcmem" });
    const dst = new MemoryProvider({
      id: "dstmem",
      scheme: "dstmem",
      sinkPaths: /big\.bin$/,
    });

    await src.mkdir("srcmem://root", { recursive: true });
    await dst.mkdir("dstmem://root", { recursive: true });

    // Deterministic pattern per 4 MiB chunk: byte value = (chunkIndex & 0xff)
    src.setVirtualFile("srcmem://root/big.bin", {
      size: ONE_GIB,
      chunkSize: CHUNK,
      fillChunk(offset, target) {
        target.fill(((offset / CHUNK) | 0) & 0xff);
      },
    });

    // Expected unsigned 32-bit byte-sum across 256 chunks (0..255), each of 4 MiB:
    // sum(0..255) * 4 MiB = 32640 * 4194304 = 136,902,082,560 -> mod 2^32
    let expectedChecksum = 0;
    const chunkCount = ONE_GIB / CHUNK;
    for (let i = 0; i < chunkCount; i++) {
      expectedChecksum = (expectedChecksum + (i & 0xff) * CHUNK) >>> 0;
    }

    const heapBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    await copyBetweenProviders(src, "srcmem://root/big.bin", dst, "dstmem://root/big.bin");
    const elapsedMs = performance.now() - t0;
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMiB = (heapAfter - heapBefore) / (1024 * 1024);

    const sinkInfo = dst.getSinkInfo("dstmem://root/big.bin");
    expect(sinkInfo).toBeDefined();
    expect(sinkInfo!.bytes).toBe(ONE_GIB);
    expect(sinkInfo!.checksum).toBe(expectedChecksum);

    // Must never buffer the 1 GiB payload in heap (expect well under 256 MiB delta).
    expect(heapDeltaMiB).toBeLessThan(256);

    // Log benchmark metric for verification report.
    const throughputMBs = (ONE_GIB / (1024 * 1024)) / (elapsedMs / 1000);
    console.info(
      `[bench] 1 GiB cross-provider stream copy: ${elapsedMs.toFixed(1)} ms (${throughputMBs.toFixed(0)} MiB/s), heapDelta=${heapDeltaMiB.toFixed(1)} MiB`
    );
  });
});
