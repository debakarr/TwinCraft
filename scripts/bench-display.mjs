/**
 * Performance benchmark for text display row projection and overview map bucketing.
 *
 * Budget from #10:
 * - `projectRows()` under 16 ms for 100k rows
 * - Overview map bucket pass under 16 ms for 100k rows
 *
 * Run with:
 *   node scripts/bench-display.mjs
 */
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "error",
});

try {
  const { projectRows, DEFAULT_TEXT_DISPLAY_SETTINGS } = await server.ssrLoadModule(
    "/src/lib/views/textDisplay.ts"
  );
  const { buildProjectedRowsWithMetrics } = await server.ssrLoadModule(
    "/src/components/virtual/textRows.ts"
  );
  const { buildOverviewBuckets } = await server.ssrLoadModule(
    "/src/components/OverviewMap.tsx"
  );

  function generateLines(n) {
    const lines = new Array(n);
    for (let i = 0; i < n; i++) {
      const changed = i % 250 === 0;
      lines[i] = {
        line_number_left: i + 1,
        line_number_right: i + 1,
        left_content: `const item_${i} = ${i};`,
        right_content: changed ? `const item_${i} = ${i + 1};` : `const item_${i} = ${i};`,
        content: `const item_${i} = ${i};`,
        change_type: changed ? "modified" : "equal",
        inline_diffs: [],
      };
    }
    return lines;
  }

  function medianMs(fn, runs = 5) {
    fn(); // warm up JIT
    const times = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      fn();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    return Number(times[Math.floor(times.length / 2)].toFixed(2));
  }

  const lines100k = generateLines(100_000);
  const expanded = new Set();
  const modes = ["all", "differences", "context", "same", "none"];

  console.log("\n=== Display Projection & Overview Map Benchmark (100k rows) ===");
  let failed = false;

  for (const visibility of modes) {
    const settings = { ...DEFAULT_TEXT_DISPLAY_SETTINGS, visibility, contextLines: 3 };
    let rowCount = 0;
    const ms = medianMs(() => {
      const projected = projectRows(lines100k, settings, expanded, 0);
      rowCount = projected.length;
    });
    const ok = ms < 16;
    if (!ok) failed = true;
    console.log(
      `projectRows(${visibility.padEnd(11)})`.padEnd(28),
      `${String(rowCount).padStart(7)} rows`,
      `${String(ms).padStart(6)} ms`,
      ok ? "PASS (<16ms)" : "FAIL"
    );
  }

  const diffProjected = projectRows(
    lines100k,
    { ...DEFAULT_TEXT_DISPLAY_SETTINGS, visibility: "differences", contextLines: 3 },
    expanded
  );
  const bundleMs = medianMs(() => {
    buildProjectedRowsWithMetrics(diffProjected, 21, false);
  });
  console.log(
    "buildProjectedRows(diffs)".padEnd(28),
    `${String(diffProjected.length).padStart(7)} rows`,
    `${String(bundleMs).padStart(6)} ms`,
    bundleMs < 16 ? "PASS (<16ms)" : "FAIL"
  );

  const mapMs = medianMs(() => {
    buildOverviewBuckets(lines100k, 600, true, true);
  });
  if (mapMs >= 16) failed = true;
  console.log(
    "buildOverviewBuckets(600px)".padEnd(28),
    "100000 rows",
    `${String(mapMs).padStart(6)} ms`,
    mapMs < 16 ? "PASS (<16ms)" : "FAIL"
  );

  if (failed) {
    process.exitCode = 1;
  }
} finally {
  await server.close();
}
