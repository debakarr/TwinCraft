/**
 * Measurable performance benchmark for Issue #11 (Hex Comparison View):
 * 1. 100k-row virtual scroll layout (`VirtualHeightModel` + `computeScrollMetrics` + `getRange`).
 * 2. 1 GiB streaming byte diff (`alignment: "none"`, 64 KiB chunks) — time, throughput, heap delta.
 * 3. Bounded LRU cache check on `FileHexSource` across 200 random reads.
 *
 * Run with: node scripts/bench-hex.mjs
 */
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

const ONE_GIB = 1024 * 1024 * 1024;

async function main() {
  const server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const hex = await server.ssrLoadModule("/src/lib/hex/index.ts");
    const virtual = await server.ssrLoadModule("/src/components/virtual/heightIndex.ts");

    // 1. 100k-row virtual scroll benchmark
    const ROWS = 100_000;
    const ROW_HEIGHT = 24;
    const VIEWPORT = 720;
    const STEPS = 10_000;
    const model = new virtual.VirtualHeightModel(ROWS, ROW_HEIGHT);
    const metrics = virtual.computeScrollMetrics(model.totalHeight(), VIEWPORT);
    const maxDom = Math.max(1, metrics.domHeight - VIEWPORT);

    const frameTimesUs = [];
    const tScroll0 = performance.now();
    let checksum = 0;
    for (let i = 0; i < STEPS; i++) {
      const f0 = performance.now();
      const domTop = (i / STEPS) * maxDom;
      const vTop = virtual.domToVirtualScrollTop(domTop, metrics);
      const range = model.getRange(vTop, VIEWPORT, 10);
      const back = virtual.virtualToDomScrollTop(vTop, metrics);
      checksum += range.end - range.start + (back > 0 ? 1 : 0);
      frameTimesUs.push((performance.now() - f0) * 1000);
    }
    const scrollTotalMs = performance.now() - tScroll0;
    frameTimesUs.sort((a, b) => a - b);
    const p95Us = frameTimesUs[Math.floor(frameTimesUs.length * 0.95)];

    console.log(
      `[100k-row virtual scroll] ${STEPS} steps in ${scrollTotalMs.toFixed(2)} ms | avg=${(
        (scrollTotalMs * 1000) /
        STEPS
      ).toFixed(2)} µs/step | p95=${p95Us.toFixed(2)} µs | checksum=${checksum}`
    );

    // 2. 1 GiB streaming byte diff (O(1) memory, 64 KiB chunks)
    const heapBefore = process.memoryUsage().heapUsed;
    const left = new hex.SyntheticHexSource(ONE_GIB);
    const right = new hex.SyntheticHexSource(
      ONE_GIB,
      new Map([
        [0, 0xff],
        [ONE_GIB / 2, 0xaa],
        [ONE_GIB - 1, 0x55],
      ])
    );

    const tScan0 = performance.now();
    const res = await hex.diffHexSources(left, right, { alignment: "none" });
    const scanMs = performance.now() - tScan0;
    const heapAfter = process.memoryUsage().heapUsed;

    const throughputMiBs = ONE_GIB / (1024 * 1024) / (scanMs / 1000);
    const heapDeltaMiB = (heapAfter - heapBefore) / (1024 * 1024);

    if (res.differences.length !== 3 || res.differentBytes !== 3) {
      throw new Error(`Unexpected diff result: ${JSON.stringify(res.differences)}`);
    }

    console.log(
      `[1 GiB streaming diff] elapsed=${scanMs.toFixed(1)} ms | throughput=${throughputMiBs.toFixed(
        1
      )} MiB/s | diffs=${res.differences.length} | heapDelta=${heapDeltaMiB.toFixed(2)} MiB`
    );

    // 3. Bounded LRU cache verification on a 128 MiB Blob with 16 MiB cap
    const blob = new Blob([new Uint8Array(128 * 1024 * 1024)]);
    const cachedSrc = new hex.FileHexSource(blob, {
      chunkSize: 1024 * 1024,
      maxCacheBytes: 16 * 1024 * 1024,
    });
    for (let i = 0; i < 64; i++) {
      await cachedSrc.read(i * 2 * 1024 * 1024, 256);
    }
    const stats = cachedSrc.stats();
    if (stats.cachedBytes > 16 * 1024 * 1024) {
      throw new Error(`LRU cap exceeded: ${stats.cachedBytes}`);
    }
    console.log(
      `[LRU cache 128 MiB blob / 16 MiB cap] cachedBytes=${(stats.cachedBytes / (1024 * 1024)).toFixed(
        1
      )} MiB | chunks=${stats.cachedChunks} | evictions=${stats.evictions}`
    );
  } finally {
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
