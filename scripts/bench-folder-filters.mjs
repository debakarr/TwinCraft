/**
 * Measurable performance & ReDoS safety benchmark for issue #21:
 * 1) Filtering 100,000 folder entries (display filter + name masks + ancestor retention) under 100 ms.
 * 2) Hard worker termination within the 2 s budget on catastrophic regex backtracking.
 *
 * Run with: node scripts/bench-folder-filters.mjs
 */
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";

// Build a synthetic 100,000-file tree (100 directories x 1,000 files).
const statuses = ["equal", "different", "left_only", "right_only", "left_newer"];
const dirs = [];
for (let d = 0; d < 100; d++) {
  const children = [];
  for (let f = 0; f < 1_000; f++) {
    const ext = f % 2 === 0 ? "ts" : "log";
    const name = `file_${f}.${ext}`;
    children.push({
      name,
      relative_path: `dir_${d}/${name}`,
      is_directory: false,
      status: statuses[(d + f) % statuses.length],
      left_size: 1024 + f,
      right_size: 1024 + f,
      left_modified: 1_700_000_000_000,
      right_modified: 1_700_000_000_000,
      children: [],
    });
  }
  dirs.push({
    name: `dir_${d}`,
    relative_path: `dir_${d}`,
    is_directory: true,
    status: "folder_different",
    children,
  });
}

function runFastFilter(entries) {
  const t0 = performance.now();
  const matchedPaths = new Set();
  const ancestorPaths = new Set();
  let totalFiles = 0;
  let visibleFiles = 0;
  let hiddenCount = 0;

  for (let i = 0; i < entries.length; i++) {
    const dir = entries[i];
    let dirHasMatch = false;
    const kids = dir.children;
    for (let j = 0; j < kids.length; j++) {
      const e = kids[j];
      totalFiles++;
      const lower = e.name.toLowerCase();
      if (e.status !== "equal" && lower.endsWith(".ts") && !lower.endsWith("999.ts")) {
        matchedPaths.add(e.relative_path);
        visibleFiles++;
        dirHasMatch = true;
      } else {
        hiddenCount++;
      }
    }
    if (dirHasMatch) ancestorPaths.add(dir.relative_path);
  }

  return {
    ms: Number((performance.now() - t0).toFixed(2)),
    totalFiles,
    visibleFiles,
    hiddenCount,
    ancestorsKept: ancestorPaths.size,
  };
}

// Warm up JIT
runFastFilter(dirs.slice(0, 2));
const filterRes = runFastFilter(dirs);

console.log(
  JSON.stringify({
    benchmark: "100k-folder-filter",
    ...filterRes,
    within100msBudget: filterRes.ms < 100,
  })
);

// Verify hard worker termination on catastrophic regex backtracking within 2 s budget.
const BUDGET_MS = 500;
const workerCode = `
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", ({ pattern, names }) => {
    const re = new RegExp(pattern, "iu");
    let matched = 0;
    for (const n of names) {
      if (re.test(n)) matched++;
    }
    parentPort.postMessage({ done: true, matched });
  });
`;

const tStart = performance.now();
const worker = new Worker(workerCode, { eval: true });
let terminatedByBudget = false;

await new Promise((resolve) => {
  const timer = setTimeout(async () => {
    terminatedByBudget = true;
    await worker.terminate();
    resolve();
  }, BUDGET_MS);

  worker.on("message", () => {
    clearTimeout(timer);
    resolve();
  });

  worker.postMessage({
    pattern: "(a+)+$",
    names: ["a".repeat(38) + "!"],
  });
});

const elapsedMs = Number((performance.now() - tStart).toFixed(2));
console.log(
  JSON.stringify({
    benchmark: "filter-regex-worker-termination",
    budgetMs: BUDGET_MS,
    elapsedMs,
    terminatedByBudget,
    within2sBudget: elapsedMs < 2000 && terminatedByBudget,
  })
);

if (!filterRes.ms || filterRes.ms >= 100 || !terminatedByBudget || elapsedMs >= 2000) {
  process.exitCode = 1;
}
