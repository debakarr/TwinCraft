import { describe, it, expect } from "vitest";
import {
  applyRightClickSelection,
  applySelectionClick,
  buildBreadcrumbSegments,
  buildFolderTreeIndex,
  canGoBackPane,
  canGoForwardPane,
  clearSelection,
  collapseBreadcrumbs,
  collapseNestedEntries,
  computeSelectionStats,
  computeSyncedCounterpartPath,
  createEmptySelection,
  createPaneHistory,
  findTypeAheadMatchIndex,
  flattenVisibleRows,
  formatLogicalDisplayPath,
  getPaneRootPath,
  getParentFolderPath,
  goBackPane,
  goForwardPane,
  invertVisibleSelection,
  moveSelectionCursor,
  pruneSelection,
  pushPaneHistory,
  resolveAddressInput,
  resolveSelectedEntries,
  resolveTreeKeyAction,
  selectAllVisible,
  selectByPredicate,
  toggleSelectionAtCursor,
  TypeAheadBuffer,
} from "@/lib/folder";
import type { FolderEntry } from "@/types";
import { perfBudget } from "@/test/perfBudget";

function makeEntry(
  relPath: string,
  opts: Partial<FolderEntry> = {}
): FolderEntry {
  const name = relPath.split("/").pop() ?? relPath;
  const isDir = opts.is_directory ?? false;
  return {
    name,
    relative_path: relPath,
    is_directory: isDir,
    status: opts.status ?? (isDir ? "folder_different" : "different"),
    left_size: opts.left_size ?? (isDir ? null : 100),
    right_size: opts.right_size ?? (isDir ? null : 100),
    left_modified: opts.left_modified ?? null,
    right_modified: opts.right_modified ?? null,
    children: opts.children ?? [],
  };
}

describe("Folder multi-selection model (#36)", () => {
  const visible = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];
  const pathToIndex = new Map(visible.map((p, i) => [p, i]));

  it("handles plain click, Mod+click toggle, Shift+click range, and Mod+Shift+click add-range", () => {
    let sel = createEmptySelection();

    // Plain click on b.txt
    sel = applySelectionClick(sel, {
      path: "b.txt",
      index: 1,
      visible,
      pathToIndex,
      mod: false,
      shift: false,
    });
    expect([...sel.selected]).toEqual(["b.txt"]);
    expect(sel.anchor).toBe("b.txt");
    expect(sel.cursor).toBe("b.txt");
    expect(sel.mode).toBe("replace");

    // Shift+click on d.txt -> selects b..d, anchor stays b
    sel = applySelectionClick(sel, {
      path: "d.txt",
      index: 3,
      visible,
      pathToIndex,
      mod: false,
      shift: true,
    });
    expect([...sel.selected]).toEqual(["b.txt", "c.txt", "d.txt"]);
    expect(sel.anchor).toBe("b.txt");
    expect(sel.cursor).toBe("d.txt");
    expect(sel.mode).toBe("range");

    // Mod+click toggles c.txt off, anchor stays b.txt
    sel = applySelectionClick(sel, {
      path: "c.txt",
      index: 2,
      visible,
      pathToIndex,
      mod: true,
      shift: false,
    });
    expect([...sel.selected].sort()).toEqual(["b.txt", "d.txt"]);
    expect(sel.anchor).toBe("b.txt");
    expect(sel.cursor).toBe("c.txt");
    expect(sel.mode).toBe("toggle");

    // Mod+click a.txt on (anchor still b.txt -> wait: cursor moves to a.txt)
    sel = applySelectionClick(sel, {
      path: "a.txt",
      index: 0,
      visible,
      pathToIndex,
      mod: true,
      shift: false,
    });
    expect([...sel.selected].sort()).toEqual(["a.txt", "b.txt", "d.txt"]);

    // Mod+Shift+click on e.txt adds range b..e while preserving a.txt
    sel = applySelectionClick(sel, {
      path: "e.txt",
      index: 4,
      visible,
      pathToIndex,
      mod: true,
      shift: true,
    });
    expect([...sel.selected].sort()).toEqual(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
    expect(sel.mode).toBe("add-range");
  });

  it("handles selectAll, invert, clear (preserving cursor), and right-click rules", () => {
    let sel = createEmptySelection();
    sel = selectAllVisible(sel, visible, (p) => p !== "c.txt");
    expect([...sel.selected]).toEqual(["a.txt", "b.txt", "d.txt", "e.txt"]);

    sel = invertVisibleSelection(sel, visible, (p) => p !== "c.txt");
    expect([...sel.selected]).toEqual([]);

    // Select b.txt & d.txt, then right-click b.txt -> preserves selection
    sel = applySelectionClick(sel, { path: "b.txt", index: 1, visible, mod: false, shift: false });
    sel = applySelectionClick(sel, { path: "d.txt", index: 3, visible, mod: true, shift: false });
    sel = applyRightClickSelection(sel, "b.txt");
    expect([...sel.selected].sort()).toEqual(["b.txt", "d.txt"]);
    expect(sel.cursor).toBe("b.txt");

    // Right-click unselected e.txt -> replaces selection
    sel = applyRightClickSelection(sel, "e.txt");
    expect([...sel.selected]).toEqual(["e.txt"]);
    expect(sel.anchor).toBe("e.txt");

    // Escape clears selection while keeping cursor
    sel = clearSelection(sel);
    expect(sel.selected.size).toBe(0);
    expect(sel.cursor).toBe("e.txt");
  });

  it("maintains anchor relative_path across sort/filter order changes", () => {
    let sel = createEmptySelection();
    // Anchor at "c.txt"
    sel = applySelectionClick(sel, { path: "c.txt", index: 2, visible, mod: false, shift: false });
    // Reverse sort order
    const sorted = ["e.txt", "d.txt", "c.txt", "b.txt", "a.txt"];
    sel = applySelectionClick(sel, { path: "e.txt", index: 0, visible: sorted, mod: false, shift: true });
    expect([...sel.selected]).toEqual(["e.txt", "d.txt", "c.txt"]);

    // Filter hides anchor "c.txt", Shift+click falls back cleanly to cursor "e.txt"
    const filtered = ["e.txt", "d.txt", "b.txt"];
    sel = applySelectionClick(sel, { path: "b.txt", index: 2, visible: filtered, mod: false, shift: true });
    expect([...sel.selected]).toEqual(["e.txt", "d.txt", "b.txt"]);
  });

  it("prunes deleted paths after rescan and reports removedCount", () => {
    const entries = [
      makeEntry("keep.txt", { status: "equal", left_size: 50, right_size: 50 }),
      makeEntry("diff.txt", { status: "different", left_size: 120, right_size: 200 }),
    ];
    const map = new Map(entries.map((e) => [e.relative_path, e]));
    const sel = {
      anchor: "gone-1.txt",
      cursor: "diff.txt",
      selected: new Set(["keep.txt", "gone-1.txt", "gone-2.txt", "diff.txt"]),
      mode: "toggle" as const,
    };
    const { selection, removedCount } = pruneSelection(sel, map);
    expect(removedCount).toBe(2);
    expect([...selection.selected].sort()).toEqual(["diff.txt", "keep.txt"]);
    expect(selection.anchor).toBeNull();
    expect(selection.cursor).toBe("diff.txt");
  });

  it("collapses nested descendants and computes O(k) selection stats", () => {
    const dir = makeEntry("sub", { is_directory: true, status: "folder_different" });
    const child = makeEntry("sub/nested.txt", { status: "left_only", left_size: 500, right_size: null });
    const sibling = makeEntry("top.txt", { status: "different", left_size: 300, right_size: 400 });
    const rightOnly = makeEntry("ro.txt", { status: "right_only", left_size: null, right_size: 250 });

    const collapsed = collapseNestedEntries([dir, child, sibling]);
    expect(collapsed.map((e) => e.relative_path)).toEqual(["sub", "top.txt"]);

    const entryMap = new Map(
      [dir, child, sibling, rightOnly].map((e) => [e.relative_path, e])
    );
    const stats = computeSelectionStats(
      new Set(["sub", "sub/nested.txt", "top.txt", "ro.txt"]),
      entryMap
    );
    expect(stats.count).toBe(4);
    expect(stats.different).toBe(2); // dir + sibling
    expect(stats.leftOnly).toBe(1);
    expect(stats.rightOnly).toBe(1);
    expect(stats.totalBytes).toBe(500 + 400 + 250);

    const byStatus = selectByPredicate(
      [dir, child, sibling, rightOnly],
      (e) => e.status === "left_only"
    );
    expect([...byStatus.selected]).toEqual(["sub/nested.txt"]);

    const resolved = resolveSelectedEntries(
      { anchor: "top.txt", cursor: "top.txt", selected: new Set(["ro.txt", "top.txt"]), mode: "toggle" },
      entryMap,
      ["sub", "sub/nested.txt", "top.txt", "ro.txt"],
      new Map([
        ["sub", 0],
        ["sub/nested.txt", 1],
        ["top.txt", 2],
        ["ro.txt", 3],
      ])
    );
    expect(resolved.map((e) => e.relative_path)).toEqual(["top.txt", "ro.txt"]);
  });

  it("handles 100k-row selection and range slice well within a 16ms frame", () => {
    const visible100k: string[] = new Array(100_000);
    const idxMap = new Map<string, number>();
    for (let i = 0; i < 100_000; i++) {
      const p = `dir_${Math.floor(i / 1000)}/file_${i}.txt`;
      visible100k[i] = p;
      idxMap.set(p, i);
    }
    const t0 = performance.now();
    let sel = applySelectionClick(createEmptySelection(), {
      path: visible100k[1000],
      index: 1000,
      visible: visible100k,
      pathToIndex: idxMap,
      mod: false,
      shift: false,
    });
    sel = applySelectionClick(sel, {
      path: visible100k[11_000],
      index: 11_000,
      visible: visible100k,
      pathToIndex: idxMap,
      mod: false,
      shift: true,
    });
    const elapsedMs = performance.now() - t0;
    expect(sel.selected.size).toBe(10_001);
    expect(elapsedMs).toBeLessThan(perfBudget(16));
  });
});

describe("Folder keyboard navigation and type-ahead (#36)", () => {
  it("supports 500ms type-ahead buffer and repeated single-letter cycling", () => {
    const entries = [
      makeEntry("alpha.txt"),
      makeEntry("apple.txt"),
      makeEntry("apricot.txt"),
      makeEntry("zebra.txt"),
    ];
    const index = buildFolderTreeIndex(
      entries,
      { displayFilter: "all", statusFilter: null, excludedPaths: new Set() },
      { keys: [{ columnId: "name", direction: "asc" }], directoriesFirst: true }
    );
    const rows = flattenVisibleRows(index, new Set());
    const buf = new TypeAheadBuffer(500);

    // First 'a' -> alpha.txt
    const q1 = buf.feed("a", 1000);
    expect(findTypeAheadMatchIndex(rows, q1, -1)).toBe(0);

    // Repeated 'a' -> apple.txt -> apricot.txt
    const q2 = buf.feed("a", 1100);
    expect(findTypeAheadMatchIndex(rows, q2, 0)).toBe(1);
    const q3 = buf.feed("a", 1200);
    expect(findTypeAheadMatchIndex(rows, q3, 1)).toBe(2);

    // After 500ms timeout, buffer resets to new query "ap"
    const q4 = buf.feed("a", 2000);
    expect(q4).toBe("a");
    const q5 = buf.feed("p", 2100);
    expect(q5).toBe("ap");
    expect(findTypeAheadMatchIndex(rows, q5, 0)).toBe(1);

    buf.clear();
    expect(buf.current(2150)).toBe("");
  });

  it("resolves Space, Shift+Space, arrows, Mod+A, Mod+Shift+A, Escape, F2, Delete, and type-ahead", () => {
    const dir = makeEntry("folder", {
      is_directory: true,
      children: [makeEntry("folder/child.txt")],
    });
    const file = makeEntry("root.txt");
    const index = buildFolderTreeIndex(
      [dir, file],
      { displayFilter: "all", statusFilter: null, excludedPaths: new Set() },
      { keys: [{ columnId: "name", direction: "asc" }], directoriesFirst: true }
    );
    const rows = flattenVisibleRows(index, new Set(["folder"]));

    expect(
      resolveTreeKeyAction(
        { key: " ", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        { rows, cursorIndex: 1, expanded: new Set(["folder"]), pageStep: 10, hasTypeAhead: false }
      )
    ).toEqual({ type: "toggle-space", index: 1, shift: false });

    expect(
      resolveTreeKeyAction(
        { key: " ", shiftKey: true, ctrlKey: false, metaKey: false, altKey: false },
        { rows, cursorIndex: 2, expanded: new Set(["folder"]), pageStep: 10, hasTypeAhead: false }
      )
    ).toEqual({ type: "toggle-space", index: 2, shift: true });

    expect(
      resolveTreeKeyAction(
        { key: "ArrowLeft", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        { rows, cursorIndex: 1, expanded: new Set(["folder"]), pageStep: 10, hasTypeAhead: false }
      )
    ).toEqual({ type: "move", index: 0, shift: false, align: "nearest" });

    expect(
      resolveTreeKeyAction(
        { key: "Escape", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        { rows, cursorIndex: 0, expanded: new Set(["folder"]), pageStep: 10, hasTypeAhead: true }
      )
    ).toEqual({ type: "clear-typeahead" });

    expect(
      resolveTreeKeyAction(
        { key: "a", shiftKey: true, ctrlKey: true, metaKey: false, altKey: false },
        { rows, cursorIndex: 0, expanded: new Set(["folder"]), pageStep: 10, hasTypeAhead: false }
      )
    ).toEqual({ type: "invert-selection" });

    expect(
      resolveTreeKeyAction(
        { key: "Backspace", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        { rows, cursorIndex: 1, expanded: new Set(["folder"]), pageStep: 10, hasTypeAhead: false }
      )
    ).toEqual({ type: "delete" });

    expect(
      resolveTreeKeyAction(
        { key: "r", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        { rows, cursorIndex: 1, expanded: new Set(["folder"]), pageStep: 10, hasTypeAhead: false }
      )
    ).toEqual({ type: "type-ahead", char: "r" });

    // Cursor move and Space toggle helpers
    const visible = rows.map((r) => r.key);
    let sel = moveSelectionCursor(createEmptySelection(), visible[0], 0, visible);
    expect([...sel.selected]).toEqual(["folder"]);
    sel = toggleSelectionAtCursor(sel, visible[2], 2, visible, { shift: false });
    expect([...sel.selected].sort()).toEqual(["folder", "root.txt"]);
  });
});

describe("Folder path bar, breadcrumbs, address resolution, and history (#36)", () => {
  it("formats logical paths and builds/collapses breadcrumbs without exposing raw mem:// keys", () => {
    const deep = "browser://d1/project/src/lib/folder/deep";
    expect(formatLogicalDisplayPath(deep)).toBe("project/src/lib/folder/deep");
    expect(getPaneRootPath(deep)).toBe("browser://d1/project");
    expect(getParentFolderPath(deep)).toBe("browser://d1/project/src/lib/folder");
    expect(getParentFolderPath("browser://d1/project")).toBeNull();

    const segs = buildBreadcrumbSegments(deep);
    expect(segs.map((s) => s.label)).toEqual(["project", "src", "lib", "folder", "deep"]);
    expect(segs[0].isRoot).toBe(true);
    expect(segs[segs.length - 1].isCurrent).toBe(true);

    const collapsed = collapseBreadcrumbs(segs, 4);
    expect(collapsed.first?.label).toBe("project");
    expect(collapsed.collapsed.map((s) => s.label)).toEqual(["src"]);
    expect(collapsed.tail.map((s) => s.label)).toEqual(["lib", "folder", "deep"]);
  });

  it("resolves ~, relative paths, .., display root paths, and clamps at authorized root", () => {
    const cur = "browser://d1/project/src/lib";
    expect(resolveAddressInput("~", cur)).toEqual({ ok: true, path: "browser://d1/project" });
    expect(resolveAddressInput("~/tests", cur)).toEqual({
      ok: true,
      path: "browser://d1/project/tests",
    });
    expect(resolveAddressInput("folder", cur)).toEqual({
      ok: true,
      path: "browser://d1/project/src/lib/folder",
    });
    expect(resolveAddressInput("../components", cur)).toEqual({
      ok: true,
      path: "browser://d1/project/src/components",
    });
    expect(resolveAddressInput("../../../../..", cur)).toEqual({
      ok: true,
      path: "browser://d1/project",
    });
    expect(resolveAddressInput("project/docs", cur)).toEqual({
      ok: true,
      path: "browser://d1/project/docs",
    });
    expect(resolveAddressInput("C:\\Windows\\System32", cur).ok).toBe(false);
  });

  it("manages bounded per-pane history and sync navigation mirroring", () => {
    let h = createPaneHistory("browser://d1/left");
    expect(canGoBackPane(h)).toBe(false);
    h = pushPaneHistory(h, "browser://d1/left/a");
    h = pushPaneHistory(h, "browser://d1/left/a/b");
    expect(canGoBackPane(h)).toBe(true);
    expect(canGoForwardPane(h)).toBe(false);

    const back1 = goBackPane(h);
    expect(back1.path).toBe("browser://d1/left/a");
    expect(canGoForwardPane(back1.history)).toBe(true);

    const fwd1 = goForwardPane(back1.history);
    expect(fwd1.path).toBe("browser://d1/left/a/b");

    // Truncates forward stack on new navigation
    let h2 = pushPaneHistory(back1.history, "browser://d1/left/c");
    expect(canGoForwardPane(h2)).toBe(false);
    expect(h2.entries).toEqual(["browser://d1/left", "browser://d1/left/a", "browser://d1/left/c"]);

    // Bounds history to 50 entries
    for (let i = 0; i < 65; i++) {
      h2 = pushPaneHistory(h2, `browser://d1/left/dir_${i}`, 50);
    }
    expect(h2.entries.length).toBe(50);

    expect(
      computeSyncedCounterpartPath(
        "browser://d1/left/src/utils",
        "browser://d1/left",
        "browser://d2/right"
      )
    ).toBe("browser://d2/right/src/utils");
  });
});
