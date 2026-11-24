/**
 * Measurable performance benchmark for issue #4 (virtualized text rendering).
 * Run with: node scripts/bench-virtual-text.mjs
 */
import { performance } from "node:perf_hooks";

// Inline pure benchmarks mirroring heightIndex.ts & textRows.ts hot paths,
// plus direct verification at 100k, 500k, and 1,000,000 rows.
function highestPowerOfTwo(n) {
  return n <= 0 ? 0 : 1 << (31 - Math.clz32(n));
}

class BenchHeightModel {
  constructor(count, defaultRowHeight) {
    this.count = count;
    this.defaultRowHeight = defaultRowHeight;
    this.tree = null;
    this.deltas = null;
    this.maxBit = highestPowerOfTwo(count);
  }
  setHeight(index, height) {
    const newDelta = Math.max(1, Math.round(height)) - this.defaultRowHeight;
    const oldDelta = this.deltas?.get(index) ?? 0;
    const diff = newDelta - oldDelta;
    if (diff === 0) return 0;
    if (!this.tree) {
      this.tree = new Float64Array(this.count + 1);
      this.deltas = new Map();
    }
    if (newDelta === 0) this.deltas.delete(index);
    else this.deltas.set(index, newDelta);
    let i = index + 1;
    while (i <= this.count) {
      this.tree[i] += diff;
      i += i & -i;
    }
    return diff;
  }
  offsetForIndex(index) {
    if (!this.tree) return index * this.defaultRowHeight;
    let sum = 0;
    let i = index;
    while (i > 0) {
      sum += this.tree[i];
      i -= i & -i;
    }
    return index * this.defaultRowHeight + sum;
  }
  indexForOffset(offset) {
    if (offset <= 0) return 0;
    if (!this.tree) return Math.min(this.count - 1, Math.floor(offset / this.defaultRowHeight));
    let pos = 0;
    let acc = 0;
    let bit = this.maxBit;
    const base = this.defaultRowHeight;
    while (bit > 0) {
      const next = pos + bit;
      if (next <= this.count) {
        const block = bit * base + this.tree[next];
        if (acc + block <= offset) {
          pos = next;
          acc += block;
        }
      }
      bit >>= 1;
    }
    return Math.min(this.count - 1, pos);
  }
}

for (const n of [100_000, 500_000, 1_000_000]) {
  const diffLines = new Array(n);
  for (let i = 0; i < n; i++) {
    diffLines[i] = {
      line_number_left: i + 1,
      line_number_right: i + 1,
      left_content: `line content number ${i + 1}`,
      right_content: `line content number ${i + 1}`,
      change_type: "equal",
      inline_diffs: [],
    };
  }

  const t0 = performance.now();
  const rows = new Array(n);
  let maxLeft = 0;
  let maxRight = 0;
  for (let i = 0; i < n; i++) {
    const l = diffLines[i];
    if (l.left_content.length > maxLeft) maxLeft = l.left_content.length;
    if (l.right_content.length > maxRight) maxRight = l.right_content.length;
    rows[i] = {
      key: `${l.change_type}:${l.line_number_left}:${l.line_number_right}`,
      kind: l.change_type,
      leftLineNo: l.line_number_left,
      rightLineNo: l.line_number_right,
      left: l.left_content,
      right: l.right_content,
      inlineDiffs: l.inline_diffs,
      height: 21,
    };
  }
  const buildMs = performance.now() - t0;

  // Fixed-height fast path
  const t1 = performance.now();
  const fixedModel = new BenchHeightModel(n, 21);
  let sink = 0;
  for (let q = 0; q < 10_000; q++) {
    const idx = (q * 97) % n;
    sink += fixedModel.indexForOffset(fixedModel.offsetForIndex(idx));
  }
  const fixedQueryMs = performance.now() - t1;

  // Variable-height Fenwick path (5,000 wrapped rows + 10,000 O(log n) queries)
  const t2 = performance.now();
  const varModel = new BenchHeightModel(n, 21);
  for (let k = 0; k < 5_000; k++) {
    varModel.setHeight((k * 197) % n, 42 + (k % 3) * 21);
  }
  const varUpdateMs = performance.now() - t2;

  const t3 = performance.now();
  for (let q = 0; q < 10_000; q++) {
    const idx = (q * 97) % n;
    sink += varModel.indexForOffset(varModel.offsetForIndex(idx));
  }
  const varQueryMs = performance.now() - t3;

  console.log(
    JSON.stringify({
      rows: n,
      buildRowsMs: Number(buildMs.toFixed(2)),
      fixed10kLookupsMs: Number(fixedQueryMs.toFixed(2)),
      var5kUpdatesMs: Number(varUpdateMs.toFixed(2)),
      var10kLookupsMs: Number(varQueryMs.toFixed(2)),
      sinkCheck: sink > 0,
    })
  );
}
