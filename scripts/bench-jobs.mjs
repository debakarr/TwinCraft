/**
 * Benchmark script for the comparison job engine (1k / 10k / 100k / 500k lines).
 * Records wall time and peak memory (RSS + heapUsed).
 *
 * Run with: node scripts/bench-jobs.mjs
 */
import { createServer } from "vite";

function generatePair(lineCount) {
  const left = new Array(lineCount);
  const right = new Array(lineCount);
  for (let i = 0; i < lineCount; i++) {
    const base = `line ${String(i).padStart(7, "0")}: const value_${i} = compute(${i});`;
    left[i] = base;
    // Introduce periodic realistic edits (~0.5% of lines).
    right[i] = i % 200 === 100 ? `${base} // modified` : base;
  }
  return { leftText: left.join("\n"), rightText: right.join("\n") };
}

function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "error",
});

try {
  const { runJobInline } = await server.ssrLoadModule("/src/lib/jobs/manager.ts");
  const { DEFAULT_RULES, RULES_VERSION } = await server.ssrLoadModule("/src/lib/compare/index.ts");

  const sizes = [1_000, 10_000, 100_000, 500_000];
  console.log("Lines      | Wall (ms) | Degraded | Output rows | Heap Used | Peak RSS");
  console.log("-----------|-----------|----------|-------------|-----------|---------");

  for (const n of sizes) {
    const { leftText, rightText } = generatePair(n);
    const t0 = performance.now();
    const res = await runJobInline({
      kind: "text-diff",
      rulesVersion: RULES_VERSION,
      payload: { leftText, rightText, rules: DEFAULT_RULES },
    }).promise;
    const elapsed = performance.now() - t0;
    const mem = process.memoryUsage();
    console.log(
      `${String(n).padStart(10)} | ${elapsed.toFixed(1).padStart(9)} | ${String(!!res.degraded).padStart(8)} | ${String(res.lines.length).padStart(11)} | ${mb(mem.heapUsed).padStart(9)} | ${mb(mem.rss).padStart(8)}`
    );
  }
} finally {
  await server.close();
}
