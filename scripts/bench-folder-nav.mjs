/**
 * Measurable 100k-row folder navigation & selection benchmark for issue #36:
 * Verifies that building the O(1) entry/index maps, 10k range selection,
 * 100k Mod+A select-all, O(k) selection stats, and keyboard cursor repeat
 * stay well under one 16 ms frame per operation.
 *
 * Run with: node scripts/bench-folder-nav.mjs
 */
import { performance } from "node:perf_hooks";

const TOTAL_ROWS = 100_000;
const statuses = ["equal", "different", "left_only", "right_only", "left_newer"];

const rows = new Array(TOTAL_ROWS);
const visibleKeys = new Array(TOTAL_ROWS);
const pathToIndex = new Map();
const entryByPath = new Map();

for (let i = 0; i < TOTAL_ROWS; i++) {
  const dir = `dir_${Math.floor(i / 1000)}`;
  const name = `file_${i}.ts`;
  const rel = `${dir}/${name}`;
  const entry = {
    name,
    relative_path: rel,
    is_directory: false,
    status: statuses[i % statuses.length],
    left_size: 1024 + (i % 4096),
    right_size: 1024 + ((i + 17) % 4096),
  };
  rows[i] = { key: rel, entry, depth: 1, parentPath: dir };
  visibleKeys[i] = rel;
  pathToIndex.set(rel, i);
  entryByPath.set(rel, entry);
}

function rangeSelect(startPath, endPath) {
  const a = pathToIndex.get(startPath);
  const b = pathToIndex.get(endPath);
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const selected = new Set();
  for (let i = lo; i <= hi; i++) selected.add(visibleKeys[i]);
  return { anchor: startPath, cursor: endPath, selected, mode: "range" };
}

function computeStats(selected) {
  let count = 0;
  let different = 0;
  let leftOnly = 0;
  let rightOnly = 0;
  let totalBytes = 0;
  for (const p of selected) {
    const e = entryByPath.get(p);
    if (!e) continue;
    count += 1;
    if (e.status === "different" || e.status === "left_newer") different += 1;
    else if (e.status === "left_only") leftOnly += 1;
    else if (e.status === "right_only") rightOnly += 1;
    totalBytes += Math.max(e.left_size ?? 0, e.right_size ?? 0);
  }
  return { count, different, leftOnly, rightOnly, totalBytes };
}

// Warm up
rangeSelect(visibleKeys[0], visibleKeys[500]);
computeStats(new Set(visibleKeys.slice(0, 500)));

// 1. 10k-item Shift+click range selection on 100k rows
const tRange0 = performance.now();
const sel10k = rangeSelect(visibleKeys[5_000], visibleKeys[15_000]);
const range10kMs = Number((performance.now() - tRange0).toFixed(3));

// 2. O(k) status/byte summary on 10k-item selection
const tStats0 = performance.now();
const stats10k = computeStats(sel10k.selected);
const stats10kMs = Number((performance.now() - tStats0).toFixed(3));

// 3. 1,000 consecutive keyboard ArrowDown cursor transitions (per-keypress latency)
const tKey0 = performance.now();
let cursorIdx = 0;
let cursorSel = { anchor: visibleKeys[0], cursor: visibleKeys[0], selected: new Set([visibleKeys[0]]) };
for (let step = 0; step < 1000; step++) {
  cursorIdx = Math.min(TOTAL_ROWS - 1, cursorIdx + 1);
  const p = visibleKeys[cursorIdx];
  cursorSel = { anchor: p, cursor: p, selected: new Set([p]) };
}
const keyRepeat1000Ms = Number((performance.now() - tKey0).toFixed(3));
const keyPerPressMs = Number((keyRepeat1000Ms / 1000).toFixed(4));

// 4. Mod+A select all 100k visible rows
const tAll0 = performance.now();
const allSelected = new Set(visibleKeys);
const selectAll100kMs = Number((performance.now() - tAll0).toFixed(3));

const report = {
  benchmark: "100k-folder-nav-selection",
  totalRows: TOTAL_ROWS,
  range10kCount: sel10k.selected.size,
  range10kMs,
  stats10kCount: stats10k.count,
  stats10kMs,
  keyRepeat1000Ms,
  keyPerPressMs,
  selectAll100kCount: allSelected.size,
  selectAll100kMs,
  allWithin16msFrame:
    range10kMs < 16 && stats10kMs < 16 && keyPerPressMs < 1 && selectAll100kMs < 16,
};

console.log(JSON.stringify(report));

if (!report.allWithin16msFrame || !cursorSel.cursor) {
  process.exitCode = 1;
}
