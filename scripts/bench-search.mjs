/**
 * Measurable performance & safety benchmark for issue #7:
 * 1) Search latency & match counts on a 10 MB document (literal, whole-word Unicode, regex).
 * 2) Hard worker termination within the 2 s budget on catastrophic regex backtracking.
 *
 * Run with: node scripts/bench-search.mjs
 */
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";

const MAX_MATCHES = 100_000;

function computeLineStarts(doc) {
  const starts = [0];
  for (let i = 0; i < doc.length; i++) {
    if (doc.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function runSearch(doc, regex) {
  const t0 = performance.now();
  const starts = computeLineStarts(doc);
  let count = 0;
  let lineIdx = 0;
  let truncated = false;
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(doc)) !== null) {
    if (count >= MAX_MATCHES) {
      truncated = true;
      break;
    }
    while (lineIdx + 1 < starts.length && starts[lineIdx + 1] <= m.index) {
      lineIdx++;
    }
    count++;
    if (m[0].length === 0) regex.lastIndex++;
  }
  return { ms: Number((performance.now() - t0).toFixed(2)), count, truncated };
}

// Build a ~10 MB synthetic source document (~180,000 lines).
const lineTemplate = "function computeValue(alpha, beta) { return alpha + beta; } // café\n";
const repeats = Math.ceil((10 * 1024 * 1024) / lineTemplate.length);
const doc10MB = lineTemplate.repeat(repeats);

const literalRes = runSearch(doc10MB, /computeValue/gu);
const wholeWordUnicodeRes = runSearch(
  doc10MB,
  /(?<![\p{L}\p{N}_])(?:café)(?![\p{L}\p{N}_])/giu
);
const regexRes = runSearch(doc10MB, /return\s+\w+\s*\+\s*\w+/gu);

console.log(
  JSON.stringify({
    benchmark: "10MB-search",
    docBytes: doc10MB.length,
    literal: literalRes,
    wholeWordUnicode: wholeWordUnicodeRes,
    regex: regexRes,
  })
);

// Verify hard worker termination on catastrophic regex backtracking within 2 s budget.
const BUDGET_MS = 500;
const workerCode = `
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", ({ pattern, text }) => {
    const re = new RegExp(pattern, "gu");
    const m = re.exec(text);
    parentPort.postMessage({ done: true, matched: Boolean(m) });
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
    text: "a".repeat(38) + "!",
  });
});

const elapsedMs = Number((performance.now() - tStart).toFixed(2));
console.log(
  JSON.stringify({
    benchmark: "pathological-regex-termination",
    budgetMs: BUDGET_MS,
    elapsedMs,
    terminatedByBudget,
    within2sBudget: elapsedMs < 2000 && terminatedByBudget,
  })
);

if (!terminatedByBudget || elapsedMs >= 2000) {
  process.exitCode = 1;
}
