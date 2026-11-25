/**
 * Measurable performance benchmark for issue #6 (editable text panes, undo/redo, dirty hash).
 * Run with: node scripts/bench-editor.mjs
 */
import { performance } from "node:perf_hooks";

function computeLineStarts(doc) {
  const starts = [0];
  for (let i = 0; i < doc.length; i++) {
    if (doc.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function hashString(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= len;
  h1 = Math.imul(h1, 0x01000193);
  h2 ^= len;
  h2 = Math.imul(h2, 0x85ebca6b);
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function applyChange(doc, from, to, insert) {
  return doc.slice(0, from) + insert + doc.slice(to);
}

for (const lineCount of [10_000, 100_000, 200_000]) {
  const lines = new Array(lineCount);
  for (let i = 0; i < lineCount; i++) {
    lines[i] = `line ${i + 1}: const value_${i} = ${i * 3}; // sample code`;
  }
  let doc = lines.join("\n") + "\n";

  const t0 = performance.now();
  const starts = computeLineStarts(doc);
  const lineIndexMs = performance.now() - t0;

  const t1 = performance.now();
  const savedHash = hashString(doc);
  const savedLen = doc.length;
  const initialHashMs = performance.now() - t1;

  // Measure 50 sequential local edits (line replacement + delta undo + dirty check)
  const midLine = Math.floor(lineCount / 2);
  const undoStack = [];
  const editLatencies = [];
  for (let k = 0; k < 50; k++) {
    const s = performance.now();
    const from = starts[midLine];
    const insert = "x";
    undoStack.push({ from, to: from, deleted: "", inserted: insert });
    doc = applyChange(doc, from, from, insert);
    const dirty = doc.length !== savedLen || hashString(doc) !== savedHash;
    if (!dirty) throw new Error("Expected dirty");
    editLatencies.push(performance.now() - s);
  }
  editLatencies.sort((a, b) => a - b);
  const medianEditMs = editLatencies[Math.floor(editLatencies.length / 2)];
  const p95EditMs = editLatencies[Math.floor(editLatencies.length * 0.95)];

  // Measure 50 sequential undo operations back to exact saved doc + dirty hash revert
  const t2 = performance.now();
  while (undoStack.length > 0) {
    const e = undoStack.pop();
    doc = applyChange(doc, e.from, e.from + e.inserted.length, e.deleted);
  }
  const cleanAfterUndo = doc.length === savedLen && hashString(doc) === savedHash;
  const undo50Ms = performance.now() - t2;

  console.log(
    JSON.stringify({
      lines: lineCount,
      bytes: doc.length,
      lineIndexMs: Number(lineIndexMs.toFixed(2)),
      initialHashMs: Number(initialHashMs.toFixed(2)),
      medianKeystrokeMs: Number(medianEditMs.toFixed(3)),
      p95KeystrokeMs: Number(p95EditMs.toFixed(3)),
      undo50AndRehashMs: Number(undo50Ms.toFixed(2)),
      cleanAfterUndo,
    })
  );
}
