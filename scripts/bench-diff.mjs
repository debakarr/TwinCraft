/**
 * Performance & quality benchmark for pluggable diff strategies at 1k / 10k / 100k / 1M lines.
 *
 * Run with:
 *   node scripts/bench-diff.mjs
 */
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "error",
});

try {
  const { runDiff, applyDiffOps } = await server.ssrLoadModule("/src/lib/diff/index.ts");

  function generatePair(n, editRate = 0.005) {
    const a = new Array(n);
    const b = [];
    const stride = Math.max(10, Math.floor(1 / editRate));
    for (let i = 0; i < n; i++) {
      const line = `export const record_${i} = { id: ${i}, group: "g${i % 32}", value: ${i * 7} };`;
      a[i] = line;
      if (i > 0 && i % stride === 0) {
        b.push(`export const record_${i} = { id: ${i}, group: "g${i % 32}", value: ${i * 7 + 1} };`);
        if (i % (stride * 3) === 0) {
          b.push(`// inserted annotation near line ${i}`);
        }
      } else if (i > 0 && i % (stride * 5) === 0) {
        // delete line
      } else {
        b.push(line);
      }
    }
    return { a, b };
  }

  function benchCase(size, a, b, algorithm, verifyReconstruct) {
    const t0 = performance.now();
    const res = runDiff(a, b, { algorithm, timeoutMs: 5000 });
    const ms = Number((performance.now() - t0).toFixed(2));
    let reconstructOk = true;
    if (verifyReconstruct) {
      const out = applyDiffOps(a, b, res.ops);
      reconstructOk = out.length === b.length && out.every((line, idx) => line === b[idx]);
    }
    return {
      size,
      algorithm,
      used: res.meta.algorithmUsed,
      ms,
      degraded: res.meta.degraded,
      ops: res.ops.length,
      comparisons: res.meta.comparisons,
      reconstructOk,
    };
  }

  const sizes = [1_000, 10_000, 100_000, 1_000_000];
  const rows = [];

  for (const size of sizes) {
    const { a, b } = generatePair(size);
    const algList =
      size <= 10_000
        ? ["auto", "myers", "patience", "histogram", "anchor"]
        : size <= 100_000
          ? ["auto", "patience", "anchor"]
          : ["auto", "anchor"];
    for (const alg of algList) {
      rows.push(benchCase(size, a, b, alg, size <= 100_000));
    }
  }

  console.log("\n=== Diff Strategy Benchmark ===");
  console.log(
    "Lines".padEnd(10),
    "Requested".padEnd(12),
    "Used".padEnd(11),
    "Time(ms)".padEnd(10),
    "Degraded".padEnd(10),
    "Ops".padEnd(8),
    "OK"
  );
  for (const r of rows) {
    console.log(
      String(r.size).padEnd(10),
      r.algorithm.padEnd(12),
      r.used.padEnd(11),
      String(r.ms).padEnd(10),
      String(r.degraded).padEnd(10),
      String(r.ops).padEnd(8),
      r.reconstructOk ? "yes" : "FAIL"
    );
  }

  const failed = rows.filter((r) => !r.reconstructOk);
  if (failed.length > 0) {
    console.error("Reconstruction failed for:", failed);
    process.exitCode = 1;
  }
} finally {
  await server.close();
}
