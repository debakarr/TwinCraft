import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEARCH_QUERY,
  MAX_PATTERN_LENGTH,
  adjustBookmarksForEdit,
  buildLineMatchMap,
  clearEphemeralText,
  compileQuery,
  computeReplaceAll,
  computeReplaceOne,
  cycleBookmark,
  executeSearch,
  expandReplacement,
  findConflictMarkerSpans,
  findNearestMatchIndex,
  formatSearchSummary,
  getBookmarkBySlot,
  getEphemeralText,
  isEphemeralKey,
  isPotentiallyBacktrackingRegex,
  parseGoToInput,
  reanchorBookmarks,
  reconcilePersistedBookmarks,
  reevaluateMergeConflicts,
  resolveGoToTarget,
  serializeBookmarksState,
  setClipboardText,
  setSelectionText,
  stepMatchIndex,
  toggleNumberedBookmark,
  toggleUnnumberedBookmark,
  type SearchQuery,
} from "@/lib/search";
import { UndoStack } from "@/lib/editor";
import type { MergeSegment } from "@/types";
import type { MergeSegmentRange } from "@/lib/editor/mergeOutput";

function q(overrides: Partial<SearchQuery>): SearchQuery {
  return { ...DEFAULT_SEARCH_QUERY, ...overrides };
}

describe("compileQuery", () => {
  it("escapes literal metacharacters when regex is false", () => {
    const res = compileQuery(q({ text: "a+b*(c)?[0]" }));
    expect("regex" in res).toBe(true);
    if ("regex" in res) {
      expect("x a+b*(c)?[0] y".match(res.regex)).toEqual(["a+b*(c)?[0]"]);
      expect("aab".match(res.regex)).toBeNull();
    }
  });

  it("supports case sensitivity and multiline literal \\n expansion", () => {
    const ci = compileQuery(q({ text: "Hello", caseSensitive: false }));
    const cs = compileQuery(q({ text: "Hello", caseSensitive: true }));
    expect("regex" in ci && "hello".match(ci.regex)?.length).toBe(1);
    expect("regex" in cs && "hello".match(cs.regex)).toBeNull();

    const ml = compileQuery(q({ text: "foo\\nbar", multiline: true }));
    expect("regex" in ml).toBe(true);
    if ("regex" in ml) {
      expect("foo\nbar".match(ml.regex)).toEqual(["foo\nbar"]);
      expect("foo\\nbar".match(ml.regex)).toBeNull();
    }
  });

  it("enforces Unicode whole-word boundaries (not ASCII-only \\b)", () => {
    const res = compileQuery(q({ text: "café", wholeWord: true }));
    expect("regex" in res).toBe(true);
    if ("regex" in res) {
      expect("un café aquí".match(res.regex)).toEqual(["café"]);
      expect("caféine".match(res.regex)).toBeNull();
      expect("mcafé".match(res.regex)).toBeNull();
      expect("café_1".match(res.regex)).toBeNull();
    }

    const cyrillic = compileQuery(q({ text: "мир", wholeWord: true }));
    expect("regex" in cyrillic).toBe(true);
    if ("regex" in cyrillic) {
      expect("привет мир!".match(cyrillic.regex)).toEqual(["мир"]);
      expect("мирный".match(cyrillic.regex)).toBeNull();
    }
  });

  it("rejects invalid regex with message and optional caret, and enforces max pattern length", () => {
    const badGroup = compileQuery(q({ text: "(abc", regex: true }));
    expect("error" in badGroup).toBe(true);
    if ("error" in badGroup) {
      expect(badGroup.error.length).toBeGreaterThan(0);
      expect(badGroup.caret).toBe(0);
    }

    const badClass = compileQuery(q({ text: "abc[0-9", regex: true }));
    expect("error" in badClass).toBe(true);
    if ("error" in badClass) {
      expect(badClass.caret).toBe(3);
    }

    const tooLong = compileQuery(q({ text: "a".repeat(MAX_PATTERN_LENGTH + 1) }));
    expect("error" in tooLong).toBe(true);
  });

  it("detects potentially backtracking regex patterns", () => {
    expect(isPotentiallyBacktrackingRegex("(a+)+$")).toBe(true);
    expect(isPotentiallyBacktrackingRegex("(a|aa)+b")).toBe(true);
    expect(isPotentiallyBacktrackingRegex("foo\\d+")).toBe(false);
  });
});

describe("executeSearch & match navigation", () => {
  it("searches across left/right panes, computes exact line/column/preview, and never mutates docs", () => {
    const left = "alpha beta\ngamma alpha\n";
    const right = "delta alpha\nepsilon\n";
    const out = executeSearch({ left, right }, q({ text: "alpha", scope: "both" }));
    expect("result" in out).toBe(true);
    if ("result" in out) {
      expect(out.result.counts).toEqual({ left: 2, right: 1, output: 0 });
      expect(out.result.matches).toHaveLength(3);
      expect(out.result.matches[0]).toMatchObject({ pane: "left", line: 1, column: 1, from: 0, to: 5 });
      expect(out.result.matches[1]).toMatchObject({ pane: "left", line: 2, column: 7 });
      expect(out.result.matches[2]).toMatchObject({ pane: "right", line: 1, column: 7 });
      expect(out.result.truncated).toBe(false);
      expect(formatSearchSummary(out.result)).toBe("3 matches in 2 panes");
    }
  });

  it("respects scope, selection-only bounds, zero-length regex safety, and match cap truncation", () => {
    const doc = "foo bar foo baz foo";
    const selOut = executeSearch(
      { left: doc, right: doc },
      q({ text: "foo", scope: "left", inSelection: true }),
      { selections: { left: { from: 4, to: 15 } } }
    );
    expect("result" in selOut).toBe(true);
    if ("result" in selOut) {
      expect(selOut.result.counts.left).toBe(1);
      expect(selOut.result.counts.right).toBe(0);
      expect(selOut.result.matches[0].from).toBe(8);
    }

    // Zero-length regex must not infinite-loop
    const zeroLen = executeSearch({ left: "ab\ncd" }, q({ text: "^", regex: true, multiline: true, scope: "left" }));
    expect("result" in zeroLen).toBe(true);
    if ("result" in zeroLen) {
      expect(zeroLen.result.matches).toHaveLength(2);
    }

    // Truncation at maxMatches
    const capped = executeSearch(
      { left: "a".repeat(200) },
      q({ text: "a", scope: "left" }),
      { maxMatches: 25 }
    );
    expect("result" in capped).toBe(true);
    if ("result" in capped) {
      expect(capped.result.matches).toHaveLength(25);
      expect(capped.result.truncated).toBe(true);
    }
  });

  it("steps with wrap-around, anchors nearest match, and splits multiline highlights", () => {
    expect(stepMatchIndex(0, 3, "prev")).toBe(2);
    expect(stepMatchIndex(2, 3, "next")).toBe(0);
    expect(stepMatchIndex(-1, 3, "next")).toBe(0);

    const doc = "line one\nline two\nline three";
    const res = executeSearch({ left: doc }, q({ text: "one\\nline", multiline: true, scope: "left" }));
    expect("result" in res).toBe(true);
    if ("result" in res) {
      const map = buildLineMatchMap(doc, res.result.matches, "left", 0);
      expect(map.get(1)).toEqual([{ start: 5, end: 8, active: true }]);
      expect(map.get(2)).toEqual([{ start: 0, end: 4, active: true }]);
      expect(findNearestMatchIndex(res.result.matches, 6, "left")).toBe(0);
    }
  });
});

describe("replace & single-transaction undo", () => {
  it("expands $1..$9, $&, $$ when regex is on and stays literal when regex is off", () => {
    const regex = /(\w+)-(\d+)/;
    const m = regex.exec("item-42")!;
    expect(expandReplacement("$2:$1 ($&) $$", m, true)).toBe("42:item (item-42) $");
    expect(expandReplacement("$2:$1 ($&) $$", m, false)).toBe("$2:$1 ($&) $$");

    // Captures containing $1 must not double-expand
    const m2 = /(\S+)/.exec("$1_val")!;
    expect(expandReplacement("[$1]", m2, true)).toBe("[$1_val]");
  });

  it("computes Replace One and Replace All as single undoable UndoStack transactions", () => {
    const original = "foo_1 foo_2 foo_3";
    const query = q({ text: "foo_(\\d+)", regex: true, scope: "left" });
    const found = executeSearch({ left: original }, query);
    expect("result" in found).toBe(true);
    if (!("result" in found)) return;

    const one = computeReplaceOne(original, found.result.matches[1], query, "bar_$1");
    expect(one?.nextDoc).toBe("foo_1 bar_2 foo_3");

    const all = computeReplaceAll(original, query, "bar_$1");
    expect(all?.count).toBe(3);
    expect(all?.nextDoc).toBe("bar_1 bar_2 bar_3");

    // Record Replace All in UndoStack as a single entry and verify one undo restores exact doc.
    const stack = new UndoStack();
    stack.record({
      change: all!.change,
      deleted: original.slice(all!.change.from, all!.change.to),
      selectionBefore: { anchor: 0, head: 0 },
      selectionAfter: { anchor: 0, head: 0 },
    });
    expect(stack.undoCount).toBe(1);
    const undone = stack.undo(all!.nextDoc);
    expect(undone?.doc).toBe(original);
  });
});

describe("go-to line:column parsing and clamping", () => {
  it("parses 123, 123:45, L123, 123,45 and rejects invalid inputs", () => {
    expect(parseGoToInput("123")).toEqual({ line: 123 });
    expect(parseGoToInput("123:45")).toEqual({ line: 123, column: 45 });
    expect(parseGoToInput("L123")).toEqual({ line: 123 });
    expect(parseGoToInput("123, 45")).toEqual({ line: 123, column: 45 });
    expect("error" in parseGoToInput("")).toBe(true);
    expect("error" in parseGoToInput("0")).toBe(true);
    expect("error" in parseGoToInput("abc")).toBe(true);
  });

  it("clamps line and column to document and line length", () => {
    const doc = "short\nsecond line\n";
    const r1 = resolveGoToTarget(doc, { line: 2, column: 5 });
    expect(r1).toMatchObject({ line: 2, column: 5, offset: 10, lineText: "second line", totalLines: 2 });

    const rClamped = resolveGoToTarget(doc, { line: 999, column: 999 });
    expect(rClamped).toMatchObject({ line: 2, column: 12, lineText: "second line" });
  });
});

describe("bookmarks persistence, stale detection, re-anchoring & edit tracking", () => {
  it("toggles numbered 0-9 and unnumbered bookmarks and cycles in order", () => {
    let bms = toggleNumberedBookmark([], "left", 5, 1, "line five");
    bms = toggleUnnumberedBookmark(bms, "right", 3, "line three");
    bms = toggleNumberedBookmark(bms, "left", 10, 2, "line ten");
    expect(getBookmarkBySlot(bms, 1)?.line).toBe(5);
    expect(cycleBookmark(bms, "left", 5, "next")?.line).toBe(10);
    expect(cycleBookmark(bms, "left", 10, "next")).toMatchObject({ pane: "right", line: 3 });
    expect(cycleBookmark(bms, "left", 5, "prev")).toMatchObject({ pane: "right", line: 3 });

    // Toggling same slot on same line removes it
    bms = toggleNumberedBookmark(bms, "left", 5, 1);
    expect(getBookmarkBySlot(bms, 1)).toBeUndefined();
  });

  it("detects document hash mismatch on restore and re-anchors by nearest matching line", () => {
    const origLeft = "a\nb\ntarget line\nc\nd\n";
    const bms = toggleNumberedBookmark([], "left", 3, 1, "target line");
    const persisted = serializeBookmarksState(bms, { left: origLeft });

    // Unchanged doc -> not moved
    const clean = reconcilePersistedBookmarks(persisted, { left: origLeft });
    expect(clean.hasMoved).toBe(false);
    expect(clean.bookmarks[0].moved).toBe(false);

    // Two lines inserted above -> hash mismatch -> marked moved, then re-anchors to line 5
    const modifiedLeft = "new1\nnew2\na\nb\ntarget line\nc\nd\n";
    const stale = reconcilePersistedBookmarks(persisted, { left: modifiedLeft });
    expect(stale.hasMoved).toBe(true);
    expect(stale.bookmarks[0].moved).toBe(true);

    const reanchored = reanchorBookmarks(stale.bookmarks, { left: modifiedLeft });
    expect(reanchored.reanchoredCount).toBe(1);
    expect(reanchored.bookmarks[0].line).toBe(5);
    expect(reanchored.bookmarks[0].moved).toBe(false);
  });

  it("adjusts live bookmark lines when newlines are inserted above", () => {
    const oldDoc = "one\ntwo\nthree\n";
    const change = { from: 0, to: 0, insert: "zero\n" };
    const nextDoc = "zero\none\ntwo\nthree\n";
    const bms = toggleNumberedBookmark([], "left", 2, 1, "two");
    const shifted = adjustBookmarksForEdit(bms, "left", oldDoc, change, nextDoc);
    expect(shifted[0].line).toBe(3);
  });
});

describe("merge conflict re-evaluation & ephemeral clipboard store", () => {
  it("re-evaluates conflict count when replace resolves or creates conflict markers", () => {
    const segs: MergeSegment[] = [
      {
        change_type: "conflict",
        base_start: 1,
        base_end: 1,
        left_start: 1,
        left_end: 1,
        right_start: 1,
        right_end: 1,
        base_lines: ["old"],
        left_lines: ["left"],
        right_lines: ["right"],
        output: [],
        resolved: false,
      },
    ];
    const ranges: MergeSegmentRange[] = [
      { segIdx: 0, startLine: 0, endLine: 5, changeType: "conflict", resolved: false },
    ];
    const withMarkers = "<<<<<<< LEFT\nleft\n=======\nright\n>>>>>>> RIGHT\n";
    expect(findConflictMarkerSpans(withMarkers)).toHaveLength(1);

    const resolvedDoc = "merged\n";
    const res1 = reevaluateMergeConflicts(withMarkers, resolvedDoc, segs, ranges);
    expect(res1.conflictCount).toBe(0);
    expect(res1.segments[0].resolved).toBe(true);

    // Introducing conflict markers re-opens conflict state
    const res2 = reevaluateMergeConflicts(
      resolvedDoc,
      withMarkers,
      res1.segments,
      [{ ...ranges[0], endLine: 5, resolved: true }]
    );
    expect(res2.conflictCount).toBe(1);
    expect(res2.segments[0].resolved).toBe(false);
  });

  it("holds clipboard and selection contents in memory only", () => {
    clearEphemeralText();
    const clipKey = setClipboardText("secret clipboard");
    const selKey = setSelectionText("selected snippet");
    expect(isEphemeralKey(clipKey)).toBe(true);
    expect(isEphemeralKey(selKey)).toBe(true);
    expect(getEphemeralText(clipKey)).toBe("secret clipboard");
    expect(getEphemeralText(selKey)).toBe("selected snippet");
    clearEphemeralText();
    expect(getEphemeralText(clipKey)).toBeUndefined();
  });

  it("never polls the OS clipboard in the background in electron/main.mjs", () => {
    const mainSrc = readFileSync(resolve(process.cwd(), "electron/main.mjs"), "utf8");
    expect(mainSrc).not.toContain("setInterval");
    expect(mainSrc).toContain('ipcMain.handle("clipboard:history"');
    expect(mainSrc).toContain("sampleClipboardHistory()");
  });
});
