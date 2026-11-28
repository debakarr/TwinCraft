import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { C_FAMILY_GRAMMAR, HASH_GRAMMAR, SQL_GRAMMAR } from "@/lib/compare";
import { diffText } from "@/lib/textDiff";
import { mergeThreeWay, mergedText } from "@/lib/merge3";
import {
  applyAutoIndentEnter,
  applySegmentTakeToDoc,
  applySmartBackspace,
  applyTabIndent,
  applyTextChange,
  applyToggleLineComment,
  buildInitialMergeOutput,
  buildMergeOutputDecorations,
  buildSideDecorations,
  computeCopyAllTransaction,
  computeCopyTransaction,
  computeLineStarts,
  countDocLines,
  diffStringToChange,
  digestDoc,
  EMPTY_DECORATIONS,
  findRowForSideLine,
  getLineRange,
  getLineText,
  hasExternalFileChange,
  isDocDirty,
  LARGE_SINGLE_LINE_LIMIT,
  lineColToOffset,
  mapPosition,
  mapSelection,
  offsetToLineCol,
  reconstructSideText,
  remapSegmentRanges,
  replaceLineText,
  UndoStack,
} from "@/lib/editor";
import { EditorPane } from "@/components/editor";
import type { DiffLine } from "@/types";
import { perfBudget } from "@/test/perfBudget";

describe("editor document & line-offset mapping", () => {
  it("maps lines and offsets bidirectionally across LF, CRLF, and empty lines", () => {
    const doc = "first\n\nthird line\r\nfourth";
    const starts = computeLineStarts(doc);
    expect(starts).toEqual([0, 6, 7, 19]);
    expect(countDocLines(doc)).toBe(4);
    expect(getLineText(doc, starts, 1)).toBe("first");
    expect(getLineText(doc, starts, 2)).toBe("");
    expect(getLineText(doc, starts, 3)).toBe("third line");
    expect(getLineText(doc, starts, 4)).toBe("fourth");

    for (let ln = 1; ln <= 4; ln++) {
      const range = getLineRange(doc, starts, ln);
      expect(offsetToLineCol(starts, range.from)).toEqual({ line: ln, col: 0 });
      expect(lineColToOffset(doc, starts, ln, 2)).toBe(Math.min(range.to, range.from + 2));
    }
  });

  it("maps cursor positions and selections through changes", () => {
    const change = { from: 5, to: 10, insert: "XX" }; // -3 net length
    expect(mapPosition(3, change)).toBe(3);
    expect(mapPosition(7, change, 1)).toBe(7);
    expect(mapPosition(7, change, -1)).toBe(5);
    expect(mapPosition(15, change)).toBe(12);

    expect(mapSelection({ anchor: 4, head: 14 }, change)).toEqual({ anchor: 4, head: 11 });
  });

  it("computes minimal prefix/suffix TextChange deltas", () => {
    expect(diffStringToChange("abc", "abc")).toBeNull();
    const ch = diffStringToChange("hello world", "hello brave world");
    expect(ch).toEqual({ from: 6, to: 6, insert: "brave " });
    expect(applyTextChange("hello world", ch!)).toBe("hello brave world");
  });

  it("replaces a single line and computes copy transactions via textOps", () => {
    const res = replaceLineText("a\nOLD\nc", 2, "NEW");
    expect(res?.doc).toBe("a\nNEW\nc");
    expect(res?.change).toEqual({ from: 2, to: 5, insert: "NEW" });

    const diff = diffText("L1\nL2\nL3", "R1\nL2\nR3");
    const tx = computeCopyTransaction(diff.lines, [0], diff.stats, "left-to-right", "R1\nL2\nR3", false);
    expect(tx).not.toBeNull();
    expect(tx!.nextDoc).toBe("L1\nL2\nR3");
    expect(applyTextChange("R1\nL2\nR3", tx!.change)).toBe("L1\nL2\nR3");

    const allTx = computeCopyAllTransaction("L1\nL2\nL3", "R1\nL2\nR3");
    expect(allTx?.nextDoc).toBe("L1\nL2\nL3");
  });

  it("locates DiffLine row for a side line number in O(log N) even with spacer rows", () => {
    const diff = diffText("a\nb\nd", "a\nx\ny\nd");
    expect(findRowForSideLine(diff.lines, "left", 1)).toBe(0);
    expect(findRowForSideLine(diff.lines, "right", 4)).toBe(diff.lines.length - 1);
    expect(reconstructSideText(diff.lines, "left", false)).toBe("a\nb\nd");
    expect(reconstructSideText(diff.lines, "right", true)).toBe("a\nx\ny\nd\n");
  });
});

describe("buildSideDecorations", () => {
  it("converts insert/delete/modify lines and clamps inline ranges strictly within line bounds", () => {
    const leftDoc = "same\nconst value = oldVal;\nremoved line\nend";
    const rightDoc = "same\nconst value = newVal;\nadded line\nend";
    const diff = diffText(leftDoc, rightDoc);

    const leftDec = buildSideDecorations(diff.lines, "left", leftDoc, 1);
    const rightDec = buildSideDecorations(diff.lines, "right", rightDoc, 1);

    expect(leftDec.lineClasses.get(1)).toBeUndefined();
    expect(leftDec.lineClasses.get(2)).toBe("modified");
    expect(leftDec.currentLine).toBe(2);
    const leftStarts = computeLineStarts(leftDoc);
    expect(leftDec.inlineRanges.length).toBeGreaterThan(0);
    for (const r of leftDec.inlineRanges) {
      const { line } = offsetToLineCol(leftStarts, r.from);
      const { from: lf, to: lt } = getLineRange(leftDoc, leftStarts, line);
      expect(r.from).toBeGreaterThanOrEqual(lf);
      expect(r.to).toBeLessThanOrEqual(lt);
    }

    expect(rightDec.lineClasses.get(2)).toBe("modified");
    expect(rightDec.inlineRanges.length).toBeGreaterThan(0);

    // Out-of-bounds stale inline diff must be clamped safely without throwing.
    const staleLine: DiffLine[] = [
      {
        line_number_left: 1,
        line_number_right: 1,
        left_content: "hi",
        right_content: "yo",
        content: "hi",
        change_type: "modified",
        inline_diffs: [
          {
            left_start: 0,
            left_end: 999,
            right_start: 0,
            right_end: 999,
            left_text: "hi",
            right_text: "yo",
          },
        ],
      },
    ];
    const clamped = buildSideDecorations(staleLine, "left", "hi");
    expect(clamped.inlineRanges).toEqual([{ from: 0, to: 2, kind: "modified" }]);
  });
});

describe("dirty digest & external file stat detection", () => {
  it("detects edits via length fast-path and content hash, and clears when reverted", () => {
    const saved = digestDoc("hello world");
    expect(isDocDirty("hello world", saved)).toBe(false);
    expect(isDocDirty("hello world!", saved)).toBe(true);
    expect(isDocDirty("hello worlD", saved)).toBe(true);
    expect(isDocDirty("hello world", saved)).toBe(false);
  });

  it("detects external size or mtime changes", () => {
    const prev = { size: 100, lastModified: 1000 };
    expect(hasExternalFileChange(prev, { size: 100, lastModified: 1000 })).toBe(false);
    expect(hasExternalFileChange(prev, { size: 101, lastModified: 1000 })).toBe(true);
    expect(hasExternalFileChange(prev, { size: 100, lastModified: 2000 })).toBe(true);
    expect(hasExternalFileChange(null, prev)).toBe(false);
  });
});

describe("UndoStack", () => {
  it("coalesces rapid typing and preserves atomic transactions separately", () => {
    const stack = new UndoStack();
    let doc = "hi";
    stack.record({
      change: { from: 2, to: 2, insert: "!" },
      deleted: "",
      selectionBefore: { anchor: 2, head: 2 },
      selectionAfter: { anchor: 3, head: 3 },
      timestamp: 1000,
      coalescable: true,
    });
    doc = "hi!";
    stack.record({
      change: { from: 3, to: 3, insert: "?" },
      deleted: "",
      selectionBefore: { anchor: 3, head: 3 },
      selectionAfter: { anchor: 4, head: 4 },
      timestamp: 1100,
      coalescable: true,
    });
    doc = "hi!?";
    expect(stack.undoCount).toBe(1);

    // Non-coalescable copy transaction pushes a distinct entry
    stack.record({
      change: { from: 0, to: 4, insert: "COPIED" },
      deleted: "hi!?",
      selectionBefore: { anchor: 4, head: 4 },
      selectionAfter: { anchor: 6, head: 6 },
      timestamp: 1150,
      coalescable: false,
    });
    doc = "COPIED";
    expect(stack.undoCount).toBe(2);

    const u1 = stack.undo(doc)!;
    expect(u1.doc).toBe("hi!?");
    const u2 = stack.undo(u1.doc)!;
    expect(u2.doc).toBe("hi");
    expect(stack.canUndo()).toBe(false);
    expect(stack.canRedo()).toBe(true);

    const r1 = stack.redo(u2.doc)!;
    expect(r1.doc).toBe("hi!?");
    const r2 = stack.redo(r1.doc)!;
    expect(r2.doc).toBe("COPIED");
  });

  it("caps stack depth and handles 100k-line document edits well under 50ms", () => {
    const stack = new UndoStack({ maxDepth: 10 });
    const bigDoc = Array.from({ length: 100_000 }, (_, i) => `line ${i + 1} content here`).join("\n");
    const start = performance.now();
    let cur = bigDoc;
    for (let i = 0; i < 20; i++) {
      const ch = { from: 0, to: 0, insert: "x" };
      stack.record({
        change: ch,
        deleted: "",
        selectionBefore: { anchor: 0, head: 0 },
        selectionAfter: { anchor: 1, head: 1 },
        coalescable: false,
      });
      cur = applyTextChange(cur, ch);
    }
    const undone = stack.undo(cur)!;
    const elapsed = performance.now() - start;
    expect(stack.undoCount).toBe(9);
    expect(undone.doc.length).toBe(cur.length - 1);
    expect(elapsed).toBeLessThan(perfBudget(50));
  });
});

describe("indentation, auto-indent, smart backspace, and comment toggle", () => {
  it("indents and outdents with Tab / Shift-Tab", () => {
    const r1 = applyTabIndent("abc", { anchor: 0, head: 0 }, 2, false)!;
    expect(r1.doc).toBe("  abc");

    const r2 = applyTabIndent("  line1\n  line2", { anchor: 0, head: 15 }, 2, true)!;
    expect(r2.doc).toBe("line1\nline2");
  });

  it("auto-indents on Enter using grammar rules and skips on huge single lines", () => {
    const js = applyAutoIndentEnter("  if (ok) {", { anchor: 11, head: 11 }, 2, C_FAMILY_GRAMMAR);
    expect(js.doc).toBe("  if (ok) {\n    ");

    const py = applyAutoIndentEnter("  def foo():", { anchor: 12, head: 12 }, 4, HASH_GRAMMAR);
    expect(py.doc).toBe("  def foo():\n      ");

    const hugeLine = "  " + "a".repeat(LARGE_SINGLE_LINE_LIMIT + 5) + "{";
    const hugeRes = applyAutoIndentEnter(hugeLine, { anchor: hugeLine.length, head: hugeLine.length }, 2, C_FAMILY_GRAMMAR);
    expect(hugeRes.change.insert).toBe("\n");
  });

  it("unindents to previous tab stop on Backspace in leading whitespace", () => {
    const res = applySmartBackspace("    code", { anchor: 4, head: 4 }, 4)!;
    expect(res.doc).toBe("code");
    expect(applySmartBackspace("    code", { anchor: 6, head: 6 }, 4)).toBeNull();
  });

  it("toggles line comments for C-family, Hash, and SQL grammars", () => {
    const c1 = applyToggleLineComment("  const x = 1;\n  const y = 2;", { anchor: 0, head: 28 }, C_FAMILY_GRAMMAR)!;
    expect(c1.doc).toBe("  // const x = 1;\n  // const y = 2;");
    const c2 = applyToggleLineComment(c1.doc, { anchor: 0, head: c1.doc.length }, C_FAMILY_GRAMMAR)!;
    expect(c2.doc).toBe("  const x = 1;\n  const y = 2;");

    const sql = applyToggleLineComment("SELECT 1;", { anchor: 0, head: 9 }, SQL_GRAMMAR)!;
    expect(sql.doc).toBe("-- SELECT 1;");

    expect(applyToggleLineComment("plain text", { anchor: 0, head: 5 }, undefined)).toBeNull();
  });
});

describe("merge output remapping and transactional segment takes", () => {
  it("remaps segment ranges after manual edits before taking a conflict side", () => {
    const merge = mergeThreeWay("h\nshared\nf\n", "h\nleft\nf\n", "h\nright\nf\n");
    const init = buildInitialMergeOutput(merge, false);
    expect(init.doc).toBe(mergedText(merge));
    expect(init.doc).toBe("h\nf\n");

    // User manually inserts 2 header lines above segment 0
    const manualInsert = { from: 0, to: 0, insert: "// hdr 1\n// hdr 2\n" };
    const editedDoc = applyTextChange(init.doc, manualInsert);
    const remapped = remapSegmentRanges(init.ranges, init.doc, manualInsert);

    // Conflict segment (index 1) must have shifted from line 1 to line 3!
    const conflictSegIdx = merge.segments.findIndex((s) => !s.resolved);
    expect(remapped[conflictSegIdx].startLine).toBe(3);

    // Taking Left replaces only the remapped range while preserving manual header lines!
    const taken = applySegmentTakeToDoc(
      editedDoc,
      remapped,
      conflictSegIdx,
      merge.segments[conflictSegIdx].left_lines,
      merge.trailing_newline
    )!;
    expect(taken.doc).toBe("// hdr 1\n// hdr 2\nh\nleft\nf\n");
    expect(taken.ranges[conflictSegIdx].resolved).toBe(true);
    expect(taken.ranges[conflictSegIdx].endLine).toBe(4);
  });

  it("supports conflict markers mode and decoration generation", () => {
    const merge = mergeThreeWay("h\nshared\nf\n", "h\nleft\nf\n", "h\nright\nf\n");
    const withMarkers = buildInitialMergeOutput(merge, true);
    expect(withMarkers.doc).toContain("<<<<<<< LEFT");
    expect(withMarkers.doc).toContain("=======");
    expect(withMarkers.doc).toContain(">>>>>>> RIGHT");

    const decs = buildMergeOutputDecorations(withMarkers.ranges, 1);
    expect(decs.lineClasses.size).toBeGreaterThan(0);
    expect(decs.currentLine).toBeDefined();
  });
});

describe("EditorPane component SSR & 100k-line virtualization", () => {
  it("renders accessible editor with decorations and virtualizes 100,000 lines with bounded DOM", () => {
    const bigDoc = Array.from({ length: 100_000 }, (_, i) => `row ${i + 1}`).join("\n");
    const start = performance.now();
    const html = renderToStaticMarkup(
      <EditorPane
        side="output"
        initialDoc={bigDoc}
        readOnly={false}
        lineNumbers
        wordWrap={false}
        fontSize={14}
        decorations={EMPTY_DECORATIONS}
        onChange={() => {}}
        ariaLabel="Large output editor"
      />
    );
    const elapsed = performance.now() - start;
    const mountedRows = (html.match(/role="row"/g) ?? []).length;
    expect(html).toContain('role="textbox"');
    expect(html).toContain('aria-label="Large output editor"');
    expect(html).toContain('data-editor-mode="virtual-line"');
    expect(mountedRows).toBeGreaterThan(15);
    expect(mountedRows).toBeLessThan(80);
    expect(elapsed).toBeLessThan(perfBudget(500));
  });
});
