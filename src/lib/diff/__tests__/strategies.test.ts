import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  InvalidAlignmentError,
  InvalidDiffPatternError,
  applyDiffOps,
  computeLineSimilarity,
  computeWordInlineDiff,
  diffOpsToArrayChanges,
  getDiffStrategy,
  listDiffStrategies,
  pairReplaceBlock,
  runDiff,
  selectAlgorithm,
  whitespaceSegmenter,
  type ConcreteDiffAlgorithm,
  type DiffOp,
  type DiffOptions,
} from "../index";
import { DEFAULT_RULES } from "@/lib/compare";
import { diffLineArrays, diffText, diffTextAsync, toLines } from "@/lib/textDiff";
import { mergeThreeWay } from "@/lib/merge3";
import { ByteLruCache, JobManager, startTextCompareJob } from "@/lib/jobs";
import { storeFile } from "@/lib/fileStore";

const FIXTURES = join(__dirname, "../../../../fixtures/diff");

function loadFixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

function assertValidEditScript(
  a: readonly string[],
  b: readonly string[],
  ops: readonly DiffOp[]
): void {
  // 1. Reconstructability invariant
  const reconstructed = applyDiffOps(a, b, ops);
  expect(reconstructed).toEqual(b);

  // 2. Contiguous, non-overlapping coverage of [0, a.length) and [0, b.length)
  let curA = 0;
  let curB = 0;
  for (const op of ops) {
    expect(op.leftStart).toBe(curA);
    expect(op.rightStart).toBe(curB);
    expect(op.leftEnd).toBeGreaterThanOrEqual(op.leftStart);
    expect(op.rightEnd).toBeGreaterThanOrEqual(op.rightStart);
    expect(op.leftEnd).toBeLessThanOrEqual(a.length);
    expect(op.rightEnd).toBeLessThanOrEqual(b.length);

    if (op.type === "equal") {
      expect(op.leftEnd - op.leftStart).toBe(op.rightEnd - op.rightStart);
      for (let k = 0; k < op.leftEnd - op.leftStart; k++) {
        expect(a[op.leftStart + k]).toBe(b[op.rightStart + k]);
      }
    } else if (op.type === "delete") {
      expect(op.rightEnd).toBe(op.rightStart);
      expect(op.leftEnd).toBeGreaterThan(op.leftStart);
    } else if (op.type === "insert") {
      expect(op.leftEnd).toBe(op.leftStart);
      expect(op.rightEnd).toBeGreaterThan(op.rightStart);
    } else if (op.type === "replace") {
      if (op.pairs) {
        let prevL = op.leftStart - 1;
        let prevR = op.rightStart - 1;
        for (const p of op.pairs) {
          expect(p.left).toBeGreaterThan(prevL);
          expect(p.right).toBeGreaterThan(prevR);
          expect(p.left).toBeLessThan(op.leftEnd);
          expect(p.right).toBeLessThan(op.rightEnd);
          expect(p.similarity).toBeGreaterThanOrEqual(0);
          expect(p.similarity).toBeLessThanOrEqual(1);
          prevL = p.left;
          prevR = p.right;
        }
      }
    }

    curA = op.leftEnd;
    curB = op.rightEnd;
  }
  expect(curA).toBe(a.length);
  expect(curB).toBe(b.length);
}

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("strategy registry and auto selection", () => {
  it("registers myers, patience, histogram, and anchor strategies", () => {
    const ids = listDiffStrategies().map((s) => s.id);
    expect(ids).toEqual(["myers", "patience", "histogram", "anchor"]);
    for (const id of ids) {
      expect(getDiffStrategy(id).id).toBe(id);
    }
  });

  it("selects patience for < 5k lines, patience for 5k-100k, anchor for > 100k, myers for very long lines", () => {
    expect(selectAlgorithm(["a", "b"], ["a", "c"], "auto").algorithm).toBe("patience");
    expect(selectAlgorithm(new Array(6000).fill("x"), new Array(6000).fill("x"), "auto").algorithm).toBe("patience");
    expect(selectAlgorithm(new Array(100_001).fill("x"), ["x"], "auto").algorithm).toBe("anchor");

    const longLine = "a".repeat(20_000);
    const sel = selectAlgorithm([longLine], [longLine + "b"], "auto");
    expect(sel.algorithm).toBe("myers");
    expect(sel.useTruncatedKeys).toBe(true);
  });

  it("records algorithmRequested and algorithmUsed in DiffMeta", () => {
    const a = ["const x = 1;", "const y = 2;"];
    const b = ["const x = 1;", "const y = 3;"];
    const autoRes = runDiff(a, b, { algorithm: "auto" });
    expect(autoRes.meta.algorithmRequested).toBe("auto");
    expect(autoRes.meta.algorithmUsed).toBe("patience");
    expect(autoRes.meta.degraded).toBe(false);

    for (const alg of ["myers", "patience", "histogram", "anchor"] as ConcreteDiffAlgorithm[]) {
      const r = runDiff(a, b, { algorithm: alg });
      expect(r.meta.algorithmRequested).toBe(alg);
      expect(r.meta.algorithmUsed).toBe(alg);
      assertValidEditScript(a, b, r.ops);
    }
  });
});

describe("patience vs myers hunk quality on code", () => {
  it("produces fewer noisy hunks than Myers when inserting a function sharing boilerplate", () => {
    // Classic Patience benchmark: inserting a new block whose closing braces & boilerplate
    // match surrounding functions. Myers fragments the diff across shared braces; Patience keeps 1 clean hunk.
    const left = [
      "function alpha() {",
      "  const items = [];",
      "  if (items.length === 0) {",
      "    return null;",
      "  }",
      "  return items;",
      "}",
      "",
      "function beta() {",
      "  const items = [];",
      "  if (items.length === 0) {",
      "    return null;",
      "  }",
      "  return items;",
      "}",
    ];
    const right = [
      "function alpha() {",
      "  const items = [];",
      "  if (items.length === 0) {",
      "    return null;",
      "  }",
      "  return items;",
      "}",
      "",
      "function insertedMiddle() {",
      "  const items = [];",
      "  if (items.length === 0) {",
      "    return null;",
      "  }",
      "  return items;",
      "}",
      "",
      "function beta() {",
      "  const items = [];",
      "  if (items.length === 0) {",
      "    return null;",
      "  }",
      "  return items;",
      "}",
    ];

    const patienceOps = runDiff(left, right, { algorithm: "patience" }).ops;
    const myersOps = runDiff(left, right, { algorithm: "myers" }).ops;
    const histOps = runDiff(left, right, { algorithm: "histogram" }).ops;

    assertValidEditScript(left, right, patienceOps);
    assertValidEditScript(left, right, myersOps);
    assertValidEditScript(left, right, histOps);

    const changeHunks = (ops: DiffOp[]) => ops.filter((o) => o.type !== "equal").length;
    expect(changeHunks(patienceOps)).toBe(1);
    expect(changeHunks(patienceOps)).toBeLessThanOrEqual(changeHunks(myersOps));
  });

  it("handles code-left.ts vs code-right.ts cleanly with 1 inserted function hunk under patience", () => {
    const left = toLines(loadFixture("code-left.ts"));
    const right = toLines(loadFixture("code-right.ts"));

    const pRes = runDiff(left, right, { algorithm: "patience" });
    const mRes = runDiff(left, right, { algorithm: "myers" });
    assertValidEditScript(left, right, pRes.ops);
    assertValidEditScript(left, right, mRes.ops);

    const pHunks = pRes.ops.filter((o) => o.type !== "equal");
    const mHunks = mRes.ops.filter((o) => o.type !== "equal");
    expect(pHunks).toHaveLength(1);
    expect(pHunks[0].type).toBe("insert");
    expect(pHunks.length).toBeLessThanOrEqual(mHunks.length);
  });
});

describe("golden corpus fixtures", () => {
  it("prose: pairs modified sentences accurately without shifting after inserted lines", () => {
    const left = loadFixture("prose-left.md");
    const right = loadFixture("prose-right.md");
    const res = diffText(left, right);

    expect(res.meta?.algorithmUsed).toBe("patience");
    const modified = res.lines.filter((l) => l.change_type === "modified");
    const inserted = res.lines.filter((l) => l.change_type === "inserted");
    const deleted = res.lines.filter((l) => l.change_type === "deleted");

    // 3 modified sentences stay paired with their counterparts; 2 newly added lines stay pure inserts.
    expect(modified).toHaveLength(3);
    expect(inserted).toHaveLength(2);
    expect(deleted).toHaveLength(0);
    expect(modified[0].left_content).toContain("normalizes input lines");
    expect(modified[0].right_content).toContain("normalizes input lines");
    expect(modified[1].left_content).toContain("Each strategy computes");
    expect(modified[1].right_content).toContain("Each strategy computes");
    expect(modified[2].left_content).toContain("Modified lines inside replace blocks");
    expect(modified[2].right_content).toContain("Modified lines inside replace blocks");
  });

  it("csv: keeps row 102 and row 103 paired around inserted row 102b", () => {
    const left = loadFixture("data-left.csv");
    const right = loadFixture("data-right.csv");
    const res = diffText(left, right);

    const modified = res.lines.filter((l) => l.change_type === "modified");
    const inserted = res.lines.filter((l) => l.change_type === "inserted");
    expect(modified).toHaveLength(2);
    expect(modified[0].left_content).toContain("102,Beta");
    expect(modified[0].right_content).toContain("102,Beta");
    expect(modified[1].left_content).toContain("103,Gamma");
    expect(modified[1].right_content).toContain("103,Gamma");
    expect(inserted).toHaveLength(1);
    expect(inserted[0].right_content).toContain("102b,BetaPlus");
  });

  it("minified js: isolates the single modified bundle line", () => {
    const left = loadFixture("minified-left.js");
    const right = loadFixture("minified-right.js");
    const res = diffText(left, right);
    expect(res.stats.equal_lines).toBe(2);
    expect(res.stats.modified_lines).toBe(1);
  });

  it("generated logs: move detection annotates moved WARN block without changing add/delete counts", () => {
    const left = loadFixture("logs-left.txt");
    const right = loadFixture("logs-right.txt");

    const withoutMoves = diffText(left, right, DEFAULT_RULES, undefined, {
      diffOptions: { detectMoves: false },
    });
    const withMoves = diffText(left, right, DEFAULT_RULES, undefined, {
      diffOptions: { detectMoves: true },
    });

    // Fundamental invariant: move detection never changes counts.
    expect(withMoves.stats).toEqual(withoutMoves.stats);
    expect(withoutMoves.lines.some((l) => l.moved)).toBe(false);

    const movedDeleted = withMoves.lines.filter((l) => l.moved && l.change_type === "deleted");
    const movedInserted = withMoves.lines.filter((l) => l.moved && l.change_type === "inserted");
    expect(movedDeleted).toHaveLength(3);
    expect(movedInserted).toHaveLength(3);
    expect(movedDeleted[0].move_group_id).toBeDefined();
    expect(movedDeleted[0].move_group_id).toBe(movedInserted[0].move_group_id);
  });

  it("cjk fixture: produces word-level highlights without spaces under intl segmenter", () => {
    const left = loadFixture("cjk-left.txt");
    const right = loadFixture("cjk-right.txt");

    const intlRes = diffText(left, right, DEFAULT_RULES, undefined, {
      diffOptions: { wordSegmenter: "intl" },
    });
    const mod = intlRes.lines.filter((l) => l.change_type === "modified");
    expect(mod).toHaveLength(3);

    // Line 1: 私は東京の大学... -> 私は大阪の大学... (only 東京 -> 大阪 highlighted, not whole sentence)
    expect(mod[0].inline_diffs).toHaveLength(1);
    expect(mod[0].inline_diffs[0].left_text).toBe("東京");
    expect(mod[0].inline_diffs[0].right_text).toBe("大阪");

    // Line 2: 今日は雨が... -> 今日は雪が...
    expect(mod[1].inline_diffs).toHaveLength(1);
    expect(mod[1].inline_diffs[0].left_text).toBe("雨");
    expect(mod[1].inline_diffs[0].right_text).toBe("雪");

    // Line 3: 这个工具支持多种差分算法... -> 这个工具支持多种比较算法...
    expect(mod[2].inline_diffs.length).toBeGreaterThanOrEqual(1);
    const l3Changed = mod[2].inline_diffs.map((d) => d.left_text).join("");
    expect(l3Changed.length).toBeLessThan(mod[2].left_content!.length / 2);
  });
});

describe("modified-line pairing: closeness, skewTolerance, neverAlign, and quality metrics", () => {
  it("closeness predictably gates modified pairs", () => {
    const left = [
      "const count = computeTotal(items);",
      "const label = 'alpha-one';",
    ];
    const right = [
      "const count = computeTotal(records);",
      "const label = 'zzz-9999999999';",
    ];

    const loose = runDiff(left, right, { closeness: 0.2, skewTolerance: 8 });
    const mid = runDiff(left, right, { closeness: 0.65, skewTolerance: 8 });
    const strict = runDiff(left, right, { closeness: 0.95, skewTolerance: 8 });

    const countPairs = (ops: DiffOp[]) =>
      ops.reduce((acc, o) => acc + (o.pairs?.length ?? 0), 0);

    expect(countPairs(loose.ops)).toBe(2);
    expect(countPairs(mid.ops)).toBe(1);
    expect(countPairs(strict.ops)).toBe(0);
  });

  it("skewTolerance predictably bounds line offset for pairing", () => {
    const left = [
      "const alphaWidget = computeFirst(1);",
      "let zebraPayload = transformSecond(2);",
    ];
    const right = [
      "inserted_unrelated_one_111111();",
      "inserted_unrelated_two_222222();",
      "inserted_unrelated_three_333333();",
      "const alphaWidget = computeFirst(10);",
      "let zebraPayload = transformSecond(20);",
    ];

    // Offset between left[0] and right[3] is 3.
    const skew0 = runDiff(left, right, { skewTolerance: 0, closeness: 0.5 });
    const skew2 = runDiff(left, right, { skewTolerance: 2, closeness: 0.5 });
    const skew4 = runDiff(left, right, { skewTolerance: 4, closeness: 0.5 });

    const countPairs = (ops: DiffOp[]) =>
      ops.reduce((acc, o) => acc + (o.pairs?.length ?? 0), 0);

    expect(countPairs(skew0.ops)).toBe(0);
    expect(countPairs(skew2.ops)).toBe(0);
    expect(countPairs(skew4.ops)).toBe(2);
  });

  it("neverAlign prevents matching lines from being paired", () => {
    const left = ["a", "  const secret = 1;", "z"];
    const right = ["a", "  const secret = 2;", "z"];

    const normal = diffText(left.join("\n"), right.join("\n"));
    expect(normal.stats.modified_lines).toBe(1);

    const blocked = diffText(left.join("\n"), right.join("\n"), DEFAULT_RULES, undefined, {
      diffOptions: { neverAlign: ["secret"] },
    });
    expect(blocked.stats.modified_lines).toBe(0);
    expect(blocked.stats.deleted_lines).toBe(1);
    expect(blocked.stats.inserted_lines).toBe(1);
  });

  it("throws typed InvalidDiffPatternError on invalid neverAlign regex", () => {
    expect(() => runDiff(["a"], ["b"], { neverAlign: ["[unclosed"] })).toThrow(
      InvalidDiffPatternError
    );
  });

  it("produces strictly monotonic pairs on large replace blocks (> 32 lines, greedy path)", () => {
    const left = Array.from({ length: 45 }, (_, i) => `record_${i} = value_${i}_old;`);
    const right = [
      "header_extra_a = true;",
      "header_extra_b = true;",
      ...Array.from({ length: 45 }, (_, i) => `record_${i} = value_${i}_new;`),
    ];
    const pairs = pairReplaceBlock({
      leftLines: left,
      rightLines: right,
      leftStart: 0,
      leftEnd: left.length,
      rightStart: 0,
      rightEnd: right.length,
      skewTolerance: 8,
      closeness: 0.5,
      neverAlignRegexes: [],
      wordSegmenter: "whitespace",
    });

    expect(pairs.length).toBe(45);
    for (let i = 0; i < pairs.length; i++) {
      expect(pairs[i].left).toBe(i);
      expect(pairs[i].right).toBe(i + 2);
    }
  });

  it("quality metrics: insert 3 lines in middle, rename variable, wrap block", () => {
    // 1. Insert 3 lines inside a modified block
    const l1 = ["a", "const x = compute(1);", "const y = compute(2);", "z"];
    const r1 = [
      "a",
      "const x = compute(10);",
      "// extra 1",
      "// extra 2",
      "// extra 3",
      "const y = compute(20);",
      "z",
    ];
    const res1 = diffText(l1.join("\n"), r1.join("\n"));
    expect(res1.stats.modified_lines).toBe(2);
    expect(res1.stats.inserted_lines).toBe(3);
    expect(res1.stats.deleted_lines).toBe(0);

    // 2. Rename variable across 4 lines
    const l2 = [
      "const oldName = getInput();",
      "const doubled = oldName * 2;",
      "console.log(oldName);",
      "return oldName + doubled;",
    ];
    const r2 = [
      "const newName = getInput();",
      "const doubled = newName * 2;",
      "console.log(newName);",
      "return newName + doubled;",
    ];
    const res2 = diffText(l2.join("\n"), r2.join("\n"));
    expect(res2.stats.modified_lines).toBe(4);
    expect(res2.stats.deleted_lines).toBe(0);
    expect(res2.stats.inserted_lines).toBe(0);

    // 3. Wrap a block in an if-guard
    const l3 = ["function run() {", "  stepOne();", "  stepTwo();", "}"];
    const r3 = [
      "function run() {",
      "  if (enabled) {",
      "    stepOne();",
      "    stepTwo();",
      "  }",
      "}",
    ];
    const res3 = diffText(l3.join("\n"), r3.join("\n"));
    expect(res3.stats.modified_lines).toBe(2);
    expect(res3.stats.inserted_lines).toBe(2);
    expect(res3.stats.deleted_lines).toBe(0);
  });

  it("computes Dice bigram similarity cleanly for long lines (>= 200 chars)", () => {
    const base = Array.from({ length: 40 }, (_, i) => `token_${i}`).join(" ");
    const mod = base.replace("token_20", "token_CHANGED");
    const unrelated = Array.from({ length: 40 }, (_, i) => `other_${i}`).join(" ");
    expect(base.length).toBeGreaterThan(200);
    expect(computeLineSimilarity(base, mod)).toBeGreaterThan(0.8);
    expect(computeLineSimilarity(base, unrelated)).toBeLessThan(0.1);
  });
});

describe("manual alignment commands (pair, isolate, unalign)", () => {
  it("pair forces ranges to align by position even with differing lengths and sets manual: true", () => {
    const a = ["header", "left-a", "left-b", "left-c", "footer"];
    const b = ["header", "right-x", "footer"];

    const res = runDiff(a, b, {
      alignments: [{ kind: "pair", left: [1, 4], right: [1, 2] }],
    });
    assertValidEditScript(a, b, res.ops);
    const manualOp = res.ops.find((o) => o.manual);
    expect(manualOp).toBeDefined();
    expect(manualOp!.type).toBe("replace");
    expect(manualOp!.leftStart).toBe(1);
    expect(manualOp!.leftEnd).toBe(4);
    expect(manualOp!.rightStart).toBe(1);
    expect(manualOp!.rightEnd).toBe(2);
    expect(manualOp!.pairs).toHaveLength(1);
    expect(manualOp!.pairs![0].left).toBe(1);
    expect(manualOp!.pairs![0].right).toBe(1);
  });

  it("isolate diffs selected function ranges independently from surrounding files", () => {
    const a = [
      "// unrelated file A top",
      "function target() {",
      "  return 1;",
      "}",
      "// unrelated file A bottom",
    ];
    const b = [
      "// completely different header 1",
      "// completely different header 2",
      "function target() {",
      "  return 2;",
      "}",
      "// completely different footer",
    ];

    const res = diffText(a.join("\n"), b.join("\n"), DEFAULT_RULES, undefined, {
      diffOptions: {
        alignments: [{ kind: "isolate", left: [1, 4], right: [2, 5] }],
      },
    });

    // Inside the isolated range, `function target() {` and `}` stay equal and `return 1;` <-> `return 2;` pairs.
    const eqContents = res.lines.filter((l) => l.change_type === "equal").map((l) => l.left_content);
    expect(eqContents).toContain("function target() {");
    expect(eqContents).toContain("}");
    const mod = res.lines.find(
      (l) => l.change_type === "modified" && l.left_content === "  return 1;"
    );
    expect(mod?.right_content).toBe("  return 2;");
  });

  it("unalign removes a previously forced pair and lets the algorithm decide again", () => {
    const a = ["same-1", "x", "same-2"];
    const b = ["same-1", "y", "same-2"];

    const forced = runDiff(a, b, {
      alignments: [{ kind: "pair", left: [0, 2], right: [1, 3] }],
    });
    expect(forced.ops.some((o) => o.manual)).toBe(true);

    const unaligned = runDiff(a, b, {
      alignments: [
        { kind: "pair", left: [0, 2], right: [1, 3] },
        { kind: "unalign", left: [0, 2], right: [1, 3] },
      ],
    });
    expect(unaligned.ops.some((o) => o.manual)).toBe(false);
    expect(unaligned.ops.filter((o) => o.type === "equal")).toHaveLength(2);
  });

  it("rejects out-of-bounds, inverted, empty, and overlapping/crossing alignments with InvalidAlignmentError", () => {
    const expectCode = (alignments: DiffOptions["alignments"], code: string) => {
      try {
        runDiff(["a", "b", "c"], ["a", "b", "c"], { alignments });
        throw new Error("Expected InvalidAlignmentError");
      } catch (err) {
        expect(err).toBeInstanceOf(InvalidAlignmentError);
        expect((err as InvalidAlignmentError).code).toBe(code);
      }
    };

    expectCode([{ kind: "pair", left: [0, 5], right: [0, 1] }], "out-of-bounds");
    expectCode([{ kind: "pair", left: [-1, 1], right: [0, 1] }], "out-of-bounds");
    expectCode([{ kind: "pair", left: [2, 1], right: [0, 1] }], "invalid-range");
    expectCode([{ kind: "pair", left: [1, 1], right: [0, 1] }], "invalid-range");
    expectCode(
      [
        { kind: "pair", left: [0, 2], right: [0, 2] },
        { kind: "pair", left: [1, 3], right: [2, 3] },
      ],
      "overlapping"
    );
    // Crossing ranges: left increases, right decreases
    expectCode(
      [
        { kind: "pair", left: [0, 1], right: [2, 3] },
        { kind: "pair", left: [1, 2], right: [0, 1] },
      ],
      "overlapping"
    );
  });
});

describe("word-level diffing", () => {
  it("groups identifier runs and punctuation clusters in whitespace mode", () => {
    expect(whitespaceSegmenter.segment("foo.bar()")).toEqual(["foo", ".", "bar", "()"]);
    const diff = computeWordInlineDiff("const x = foo.bar();", "const x = foo.baz();");
    expect(diff.segments).toHaveLength(1);
    expect(diff.segments[0].left_text).toBe("bar");
    expect(diff.segments[0].right_text).toBe("baz");

    const opDiff = computeWordInlineDiff("if (a == b)", "if (a === b)");
    expect(opDiff.segments).toHaveLength(1);
    expect(opDiff.segments[0].left_text).toBe("==");
    expect(opDiff.segments[0].right_text).toBe("===");
  });

  it("handles very long lines above inlineDiffMaxChars without word splitting", () => {
    const long = "x".repeat(12_000);
    const res = computeWordInlineDiff(long, long + "!", 10_000, "intl");
    expect(res.segments).toHaveLength(1);
    expect(res.segments[0].left_start).toBe(0);
    expect(res.segments[0].left_end).toBe(long.length);
  });
});

describe("degradation, merge adapter, and worker job integration", () => {
  it("timeoutMs: 0 produces degraded: true with reason timeout and a valid edit script", () => {
    const a = ["head", ...Array.from({ length: 200 }, (_, i) => `L${i}`), "tail"];
    const b = ["head", ...Array.from({ length: 200 }, (_, i) => `R${i}`), "tail"];
    const res = runDiff(a, b, { timeoutMs: 0 });
    expect(res.meta.degraded).toBe(true);
    expect(res.meta.reason).toBe("timeout");
    assertValidEditScript(a, b, res.ops);
    // Prefix "head" and suffix "tail" must still be preserved as equal.
    expect(res.ops[0].type).toBe("equal");
    expect(res.ops[res.ops.length - 1].type).toBe("equal");
  });

  it("diffLineArrays adapter reconstructs target cleanly and keeps merge3 working", () => {
    const a = ["line1", "line2", "line3"];
    const b = ["line1", "line2b", "line3", "line4"];
    const changes = diffLineArrays(a, b);
    const reconstructed = changes.filter((c) => !c.removed).flatMap((c) => c.value);
    expect(reconstructed).toEqual(b);

    const ops = runDiff(a, b, { algorithm: "histogram" }).ops;
    const histChanges = diffOpsToArrayChanges(a, b, ops);
    expect(histChanges.filter((c) => !c.removed).flatMap((c) => c.value)).toEqual(b);

    const merge = mergeThreeWay("a\nb\nc", "a\nB1\nc", "a\nb\nC1");
    expect(merge.conflict_count).toBe(0);
    expect(merge.segments.flatMap((s) => s.output)).toEqual(["a", "B1", "C1"]);
  });

  it("diffTextAsync matches diffText structurally across algorithms and options", async () => {
    const left = loadFixture("prose-left.md");
    const right = loadFixture("prose-right.md");
    const opts: Partial<DiffOptions> = { algorithm: "histogram", detectMoves: true, closeness: 0.45 };
    const syncRes = diffText(left, right, DEFAULT_RULES, undefined, { diffOptions: opts });
    const asyncRes = await diffTextAsync(left, right, DEFAULT_RULES, undefined, { diffOptions: opts });
    expect(asyncRes.lines).toEqual(syncRes.lines);
    expect(asyncRes.stats).toEqual(syncRes.stats);
    expect(asyncRes.meta?.algorithmUsed).toBe("histogram");
  });

  it("startTextCompareJob passes diffOptions and separates cache entries by diffOptions", async () => {
    const manager = new JobManager({ forceInline: true });
    const cache = new ByteLruCache();
    const lKey = storeFile(new File([loadFixture("code-left.ts")], "code-left.ts"));
    const rKey = storeFile(new File([loadFixture("code-right.ts")], "code-right.ts"));

    const pJob = await startTextCompareJob({
      leftKey: lKey,
      rightKey: rKey,
      rules: DEFAULT_RULES,
      options: { diffOptions: { algorithm: "patience" } },
      manager,
      cache,
    }).promise;
    expect(pJob.result.meta?.algorithmUsed).toBe("patience");
    expect(cache.stats().misses).toBe(1);

    const mJob = await startTextCompareJob({
      leftKey: lKey,
      rightKey: rKey,
      rules: DEFAULT_RULES,
      options: { diffOptions: { algorithm: "myers" } },
      manager,
      cache,
    }).promise;
    expect(mJob.result.meta?.algorithmUsed).toBe("myers");
    expect(cache.stats().misses).toBe(2);

    // Repeating myers hits cache.
    const mJob2 = await startTextCompareJob({
      leftKey: lKey,
      rightKey: rKey,
      rules: DEFAULT_RULES,
      options: { diffOptions: { algorithm: "myers" } },
      manager,
      cache,
    }).promise;
    expect(cache.stats().hits).toBe(1);
    expect(mJob2.result.meta?.algorithmUsed).toBe("myers");
  });
});

describe("fuzz invariants across all strategies", () => {
  const algorithms: ConcreteDiffAlgorithm[] = ["myers", "patience", "histogram", "anchor"];

  it("maintains exact reconstruction and monotonic pairs across 120 random inputs per strategy", () => {
    const rng = makePrng(0xdecafbad);
    const alphabet = ["alpha", "beta", "gamma", "delta", "eps", "zeta", "  ", "{", "}", "ret"];

    for (let trial = 0; trial < 120; trial++) {
      const lenA = Math.floor(rng() * 45);
      const lenB = Math.floor(rng() * 45);
      const a: string[] = [];
      const b: string[] = [];
      const uniqueRate = rng() * 0.6;

      for (let i = 0; i < lenA; i++) {
        a.push(rng() < uniqueRate ? `uA_${trial}_${i}` : alphabet[Math.floor(rng() * alphabet.length)]);
      }
      // Build b partly by mutating a and partly fresh so both high- and low-similarity inputs occur.
      for (let j = 0; j < lenB; j++) {
        const pick = rng();
        if (pick < 0.45 && a.length > 0) {
          b.push(a[Math.floor(rng() * a.length)]);
        } else if (pick < 0.7) {
          b.push(alphabet[Math.floor(rng() * alphabet.length)]);
        } else {
          b.push(`uB_${trial}_${j}`);
        }
      }

      for (const alg of algorithms) {
        const res = runDiff(a, b, {
          algorithm: alg,
          closeness: 0.4,
          skewTolerance: 6,
          detectMoves: trial % 3 === 0,
        });
        assertValidEditScript(a, b, res.ops);
      }
    }
  });

  it("anchor strategy handles large inputs with scattered edits without overlapping matches", () => {
    const n = 2500;
    const a = Array.from({ length: n }, (_, i) => `line-${i}-payload-${i % 97}`);
    const b = a.slice();
    // Apply scattered edits, deletions, and insertions
    b.splice(200, 15, "ins-1", "ins-2");
    b.splice(900, 0, ...Array.from({ length: 30 }, (_, i) => `added-mid-${i}`));
    b[1800] = "modified-1800";

    const res = runDiff(a, b, { algorithm: "anchor" });
    expect(res.meta.algorithmUsed).toBe("anchor");
    expect(res.meta.degraded).toBe(false);
    assertValidEditScript(a, b, res.ops);
  });
});

describe("runtime purity: src/lib/diff has no DOM, React, Electron, or window refs", () => {
  function collectSourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (entry === "__tests__") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        out.push(...collectSourceFiles(full));
      } else if (entry.endsWith(".ts")) {
        out.push(full);
      }
    }
    return out;
  }

  it("contains zero forbidden browser/React/Electron references", () => {
    const diffDir = join(__dirname, "..");
    const files = collectSourceFiles(diffDir);
    expect(files.length).toBeGreaterThanOrEqual(8);

    const forbidden = [
      /\bwindow\b/,
      /\bdocument\b/,
      /\blocalStorage\b/,
      /from\s+["']react["']/,
      /from\s+["']electron["']/,
    ];

    for (const file of files) {
      const codeOnly = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      for (const pattern of forbidden) {
        expect(codeOnly, `${file} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
