/**
 * Performance benchmark for workspace layout geometry, viewport clamping, and migration.
 *
 * Budget from #37:
 * - Splitter drag geometry pass (delta + snap + rubber-band + clamp): < 0.05 ms / op (60 fps frame = 16.6 ms)
 * - Viewport clamp pass: < 0.1 ms / op
 * - Persisted payload migration: < 2 ms / op
 *
 * Run with:
 *   node scripts/bench-layout.mjs
 */
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "error",
});

try {
  const layout = await server.ssrLoadModule("/src/lib/layout/index.ts");

  function benchBatch(label, iterations, fn) {
    for (let i = 0; i < 1000; i++) fn(i); // JIT warmup
    const samples = [];
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      for (let i = 0; i < iterations; i++) fn(i);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const medianTotal = samples[2];
    const perOpUs = (medianTotal * 1000) / iterations;
    console.log(
      `${label.padEnd(36)} ${String(iterations).padStart(7)} ops  ${medianTotal
        .toFixed(2)
        .padStart(7)} ms total  (${perOpUs.toFixed(3)} us/op)`
    );
    return { medianTotal, perOpUs };
  }

  console.log("\n=== Workspace Layout Geometry & Migration Benchmark ===");

  const dragRes = benchBatch("splitter drag math (delta+snap+band)", 100_000, (i) => {
    const delta = layout.computeSplitterDelta((i % 600) - 300, "ratio", 1400, false, 44);
    const snapped = layout.snapSplitRatio(0.5 + delta);
    layout.applyRubberBand(snapped.value, 0.2, 0.8);
  });

  const baseState = layout.createDefaultLayout("text");
  baseState.regions.leftPanel.visible = true;
  baseState.regions.leftPanel.size = 420;
  baseState.regions.rightPanel.visible = true;
  baseState.regions.rightPanel.size = 420;
  baseState.regions.bottomPanel.visible = true;
  baseState.regions.bottomPanel.size = 500;

  const clampRes = benchBatch("clampLayoutToViewport", 50_000, (i) => {
    layout.clampLayoutToViewport(baseState, { width: 920 + (i % 800), height: 600 + (i % 400) });
  });

  const samplePayload = {
    version: 1,
    lastView: "text",
    byView: {
      text: layout.toPersistedLayoutState(layout.createDefaultLayout("text")),
      folder: layout.toPersistedLayoutState(layout.createDefaultLayout("folder")),
      merge: layout.toPersistedLayoutState(layout.createDefaultLayout("merge")),
      home: layout.toPersistedLayoutState(layout.createDefaultLayout("home")),
    },
    bySession: Object.fromEntries(
      Array.from({ length: 50 }, (_, idx) => [`sess-${idx}`, { splitRatio: 0.3 + (idx % 4) * 0.1 }])
    ),
  };

  const migrateRes = benchBatch("migrateLayoutPayload (50 sessions)", 2_000, () => {
    layout.migrateLayoutPayload(samplePayload);
  });

  const failed = dragRes.perOpUs > 50 || clampRes.perOpUs > 100 || migrateRes.perOpUs > 2000;
  console.log(failed ? "\nOVERALL: FAIL" : "\nOVERALL: PASS");
  process.exitCode = failed ? 1 : 0;
} finally {
  await server.close();
}
