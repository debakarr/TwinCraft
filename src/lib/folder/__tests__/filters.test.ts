import { describe, it, expect } from "vitest";
import type { EntryStatus, FolderEntry } from "@/types";
import {
  BUILTIN_DISPLAY_FILTERS,
  BUILTIN_FILTER_PRESETS,
  DEFAULT_FOLDER_CRITERIA,
  MAX_EXPRESSION_DEPTH,
  MAX_FILTER_REGEX_LENGTH,
  MAX_MASK_LENGTH,
  applyFilterPreset,
  buildFilesOnlyEntries,
  buildFlattenedEntries,
  buildFolderTreeIndex,
  compileNameFilter,
  compileNameMask,
  createDefaultFilterState,
  createDefaultNameFilter,
  evaluateCompiledNameFilter,
  evaluateFolderFilters,
  flattenVisibleRows,
  hasPotentiallyBacktrackingFilter,
  mapPathWithMaskRule,
  nameFilterFromLegacy,
  pairByPathSuffix,
  parseFilterExpressionText,
  parseSizeWithUnit,
  resolveAlignedPairs,
  sanitizeAlignmentOverrides,
  sanitizeFilterState,
  testCompiledMask,
  validateAlignmentOverrides,
  validateFilterExpression,
  type AlignmentOverride,
  type FilterExpression,
  type FilterState,
} from "@/lib/folder";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import { compareFolderScanAsync } from "@/lib/folderScanCore";
import { DefaultProviderRegistry, MemoryProvider } from "@/lib/fs";
import { startFolderFilterJob, JobManager } from "@/lib/jobs";
import { perfBudget } from "@/test/perfBudget";

// ---------------------------------------------------------------------------
// Test fixture helpers
// ---------------------------------------------------------------------------

function makeFile(
  relative_path: string,
  status: EntryStatus,
  overrides: Partial<FolderEntry> = {}
): FolderEntry {
  const name = relative_path.split("/").pop() ?? relative_path;
  const size = overrides.left_size ?? 100;
  const mtime = overrides.left_modified ?? 1_700_000_000_000;
  const hasLeft = status !== "right_only";
  const hasRight = status !== "left_only";
  return {
    name,
    relative_path,
    is_directory: false,
    status,
    left_size: hasLeft ? size : null,
    right_size: hasRight ? (overrides.right_size ?? size) : null,
    left_modified: hasLeft ? mtime : null,
    right_modified: hasRight ? (overrides.right_modified ?? mtime) : null,
    ...(hasLeft
      ? { left: { size, mtimeMs: mtime, kind: status === "link" ? "symlink" : "file" } }
      : {}),
    ...(hasRight
      ? {
          right: {
            size: overrides.right_size ?? size,
            mtimeMs: overrides.right_modified ?? mtime,
            kind: status === "link" ? "symlink" : "file",
          },
        }
      : {}),
    children: [],
    ...overrides,
  };
}

function makeDir(
  relative_path: string,
  status: EntryStatus,
  children: FolderEntry[],
  overrides: Partial<FolderEntry> = {}
): FolderEntry {
  const name = relative_path.split("/").pop() ?? relative_path;
  return {
    name,
    relative_path,
    is_directory: true,
    status,
    left_size: null,
    right_size: null,
    left_modified: null,
    right_modified: null,
    children,
    ...overrides,
  };
}

function buildSampleTree(): FolderEntry[] {
  return [
    makeDir("equal-dir", "folder_equal", [
      makeFile("equal-dir/a.txt", "equal"),
      makeFile("equal-dir/b.md", "equal"),
    ]),
    makeDir("mixed-dir", "folder_different", [
      makeDir("mixed-dir/deep", "folder_different", [
        makeFile("mixed-dir/deep/changed.ts", "different", { left_size: 2048, right_size: 2100 }),
        makeFile("mixed-dir/deep/same.ts", "equal", { left_size: 500, right_size: 500 }),
      ]),
      makeFile("mixed-dir/newer-l.js", "left_newer", { left_modified: 1_700_100_000_000, right_modified: 1_700_000_000_000 }),
      makeFile("mixed-dir/newer-r.js", "right_newer", { left_modified: 1_700_000_000_000, right_modified: 1_700_200_000_000 }),
    ]),
    makeDir("empty-dir", "folder_equal", []),
    makeDir("empty-left-dir", "folder_left_only", []),
    makeFile("only-left.txt", "left_only"),
    makeFile("only-right.log", "right_only"),
    makeFile("broken.bin", "error"),
    makeFile("mystery.dat", "unknown"),
    makeFile("sym.link", "link"),
    makeFile("ignored.tmp", "different", { is_ignored: true }),
  ];
}

// ---------------------------------------------------------------------------
// 1. NameFilter mask parser & evaluator
// ---------------------------------------------------------------------------

describe("NameFilter mask syntax and semantics", () => {
  it("supports *, **, ?, trailing /, ./ root anchor, .../ any-depth, bare basename, and escapes", () => {
    // Bare name matches basename at any depth
    const bare = compileNameMask("*.ts")!;
    expect(testCompiledMask(bare, "app.ts", false)).toBe(true);
    expect(testCompiledMask(bare, "src/deep/app.ts", false)).toBe(true);
    expect(testCompiledMask(bare, "src/deep/app.tsx", false)).toBe(false);

    // ? matches exactly one character inside segment
    const q = compileNameMask("file?.txt")!;
    expect(testCompiledMask(q, "dir/file1.txt", false)).toBe(true);
    expect(testCompiledMask(q, "dir/file12.txt", false)).toBe(false);
    expect(testCompiledMask(q, "file/.txt", false)).toBe(false);

    // ** spans segments
    const gs = compileNameMask("src/**/test/*.spec.ts")!;
    expect(testCompiledMask(gs, "src/test/a.spec.ts", false)).toBe(true);
    expect(testCompiledMask(gs, "src/a/b/test/c.spec.ts", false)).toBe(true);
    expect(testCompiledMask(gs, "lib/test/a.spec.ts", false)).toBe(false);

    // ./ anchors strictly at root
    const rootAnchored = compileNameMask("./README.md")!;
    expect(testCompiledMask(rootAnchored, "README.md", false)).toBe(true);
    expect(testCompiledMask(rootAnchored, "docs/README.md", false)).toBe(false);

    // .../ matches at any depth
    const anyDepth = compileNameMask(".../index.ts")!;
    expect(testCompiledMask(anyDepth, "index.ts", false)).toBe(true);
    expect(testCompiledMask(anyDepth, "a/b/index.ts", false)).toBe(true);

    // Relative path p/f anchored to root when relative=true, subpath when relative=false
    const relAnchored = compileNameMask("src/app.ts", { relative: true })!;
    expect(testCompiledMask(relAnchored, "src/app.ts", false)).toBe(true);
    expect(testCompiledMask(relAnchored, "pkg/src/app.ts", false)).toBe(false);

    const relSubpath = compileNameMask("src/app.ts", { relative: false })!;
    expect(testCompiledMask(relSubpath, "pkg/src/app.ts", false)).toBe(true);

    // Trailing / matches folders only
    const dirOnly = compileNameMask("build/")!;
    expect(testCompiledMask(dirOnly, "build", true)).toBe(true);
    expect(testCompiledMask(dirOnly, "sub/build", true)).toBe(true);
    expect(testCompiledMask(dirOnly, "build", false)).toBe(false);

    // Escaped wildcards \* \? \\
    const esc = compileNameMask("a\\*b\\?c.txt")!;
    expect(testCompiledMask(esc, "a*b?c.txt", false)).toBe(true);
    expect(testCompiledMask(esc, "axbyc.txt", false)).toBe(false);
  });

  it("handles leading ! negation precedence, separate file/folder lists, case sensitivity, and excludeWins", () => {
    const compiled = compileNameFilter({
      includeFiles: ["*.ts", "!*.test.ts"],
      excludeFiles: ["secret*.ts", "!secret-public.ts"],
      includeFolders: [],
      excludeFolders: ["dist/"],
      relative: true,
      caseSensitive: true,
      excludeWins: true,
    });

    expect(evaluateCompiledNameFilter(compiled, "src/app.ts", false).passed).toBe(true);
    expect(evaluateCompiledNameFilter(compiled, "src/app.TS", false).passed).toBe(false); // caseSensitive
    expect(evaluateCompiledNameFilter(compiled, "src/app.test.ts", false).passed).toBe(false); // !*.test.ts
    expect(evaluateCompiledNameFilter(compiled, "src/secret1.ts", false).passed).toBe(false);
    expect(evaluateCompiledNameFilter(compiled, "src/secret-public.ts", false).passed).toBe(true);
    expect(evaluateCompiledNameFilter(compiled, "dist/app.ts", false).passed).toBe(false); // excluded ancestor dir
    expect(evaluateCompiledNameFilter(compiled, "dist", true).passed).toBe(false);

    // excludeWins = false -> explicit include beats exclude
    const includeWins = compileNameFilter({
      ...createDefaultNameFilter(),
      includeFiles: ["important.log"],
      excludeFiles: ["*.log"],
      excludeWins: false,
    });
    expect(evaluateCompiledNameFilter(includeWins, "important.log", false).passed).toBe(true);
    expect(evaluateCompiledNameFilter(includeWins, "other.log", false).passed).toBe(false);
  });

  it("rejects overlong masks and resists pathological globstars in linear time", () => {
    expect(() => compileNameMask("a".repeat(MAX_MASK_LENGTH + 1))).toThrow(/exceeds maximum length/);

    const evilMask = compileNameMask("**/**/**/**/**/**/*a*a*a*a*a*a*a*a*b")!;
    const t0 = performance.now();
    const matched = testCompiledMask(evilMask, "x/y/z/" + "a".repeat(200), false);
    const elapsed = performance.now() - t0;
    expect(matched).toBe(false);
    expect(elapsed).toBeLessThan(perfBudget(20));
  });

  it("converts legacy filter strings cleanly", () => {
    const nf = nameFilterFromLegacy("*.ts; src/", "*.log; dist/");
    expect(nf.includeFiles).toEqual(["*.ts"]);
    expect(nf.includeFolders).toEqual(["src/"]);
    expect(nf.excludeFiles).toEqual(["*.log"]);
    expect(nf.excludeFolders).toEqual(["*.log", "dist/"]);
  });
});

// ---------------------------------------------------------------------------
// 2. Display filters, status group composition, ancestor retention, and invariants
// ---------------------------------------------------------------------------

describe("Display filters and tree evaluation", () => {
  it("evaluates all built-in filters accurately and keeps ancestors visible while excluding equal folders in differences", () => {
    const tree = buildSampleTree();
    const snapshot = JSON.stringify(tree);

    const diffState: FilterState = { ...createDefaultFilterState(), activeId: "differences" };
    const diffRes = evaluateFolderFilters(tree, diffState);

    // Source tree must NEVER be mutated
    expect(JSON.stringify(tree)).toBe(snapshot);

    // Equal folder containing only equal files is excluded!
    expect(diffRes.matchedPaths.has("equal-dir")).toBe(false);
    expect(diffRes.ancestorPaths.has("equal-dir")).toBe(false);
    expect(diffRes.suppressedReasons.get("equal-dir")).toContain("differences");

    // Ancestors of differing files are kept
    expect(diffRes.matchedPaths.has("mixed-dir/deep/changed.ts")).toBe(true);
    expect(diffRes.ancestorPaths.has("mixed-dir/deep")).toBe(true);
    expect(diffRes.ancestorPaths.has("mixed-dir")).toBe(true);
    expect(diffRes.matchedPaths.has("mixed-dir/deep/same.ts")).toBe(false);

    // Empty equal folder excluded by differences, empty left-only folder kept when showEmptyFolders=true
    expect(diffRes.matchedPaths.has("empty-dir")).toBe(false);
    expect(diffRes.matchedPaths.has("empty-left-dir")).toBe(true);

    // Errors are NOT hidden by differences
    expect(diffRes.matchedPaths.has("broken.bin")).toBe(true);
    expect(diffRes.hiddenErrorCount).toBe(0);

    // Differences count matches visible file count
    expect(diffRes.filterCounts.differences).toBe(diffRes.visibleFileCount);
    expect(diffRes.filterCounts.same).toBe(3); // a.txt, b.md, same.ts
    expect(diffRes.filterCounts.orphans).toBe(2); // only-left.txt, only-right.log
    expect(diffRes.filterCounts["left-only"]).toBe(1);
    expect(diffRes.filterCounts["right-only"]).toBe(1);
    expect(diffRes.filterCounts.newer).toBe(2);
    expect(diffRes.filterCounts["left-newer"]).toBe(1);
    expect(diffRes.filterCounts["right-newer"]).toBe(1);
    expect(diffRes.filterCounts.errors).toBe(2); // error + unknown
    expect(diffRes.filterCounts.links).toBe(1);
    expect(diffRes.filterCounts.ignored).toBe(1);

    // "same" filter hides broken.bin -> hiddenErrorCount === 1
    const sameRes = evaluateFolderFilters(tree, { ...createDefaultFilterState(), activeId: "same" });
    expect(sameRes.hiddenErrorCount).toBe(1);
    expect(sameRes.visibleFileCount).toBe(3);

    // "differences-no-orphans" excludes one-sided files
    const noOrphRes = evaluateFolderFilters(tree, {
      ...createDefaultFilterState(),
      activeId: "differences-no-orphans",
    });
    expect(noOrphRes.matchedPaths.has("only-left.txt")).toBe(false);
    expect(noOrphRes.matchedPaths.has("only-right.log")).toBe(false);
    expect(noOrphRes.matchedPaths.has("mixed-dir/deep/changed.ts")).toBe(true);
  });

  it("composes includeGroups and excludeGroups on top of active filter", () => {
    const tree = buildSampleTree();
    const state: FilterState = {
      ...createDefaultFilterState(),
      activeId: "same",
      includeGroups: ["error"],
      excludeGroups: [],
    };
    const res = evaluateFolderFilters(tree, state);
    expect(res.matchedPaths.has("equal-dir/a.txt")).toBe(true);
    expect(res.matchedPaths.has("broken.bin")).toBe(true);
    expect(res.hiddenErrorCount).toBe(0);

    // Exclude group overrides base filter
    const state2: FilterState = {
      ...createDefaultFilterState(),
      activeId: "differences",
      excludeGroups: ["left-only", "right-only"],
    };
    const res2 = evaluateFolderFilters(tree, state2);
    expect(res2.matchedPaths.has("only-left.txt")).toBe(false);
    expect(res2.matchedPaths.has("only-right.log")).toBe(false);
    expect(res2.matchedPaths.has("mixed-dir/deep/changed.ts")).toBe(true);
  });

  it("handles showEmptyFolders, showIgnored, and showSuppressed in tree flattening", () => {
    const tree = buildSampleTree();
    const state: FilterState = {
      ...createDefaultFilterState(),
      activeId: "all",
      showEmptyFolders: false,
      showIgnored: false,
    };
    const res = evaluateFolderFilters(tree, state, { collectSuppressedReasons: true });
    expect(res.matchedPaths.has("empty-dir")).toBe(false);
    expect(res.matchedPaths.has("empty-left-dir")).toBe(false);
    expect(res.matchedPaths.has("ignored.tmp")).toBe(false);
    expect(res.suppressedReasons.get("empty-dir")).toBe("empty folder");
    expect(res.suppressedReasons.get("ignored.tmp")).toBe("ignored (.gitignore)");

    // When showSuppressed=true, suppressed entries appear in flattened rows with suppressed=true & reason
    const index = buildFolderTreeIndex(
      tree,
      { displayFilter: "all", statusFilter: null, excludedPaths: new Set(), evaluation: res, showSuppressed: true },
      { keys: [{ columnId: "name", direction: "asc" }], directoriesFirst: true }
    );
    const rows = flattenVisibleRows(index, new Set(["equal-dir", "mixed-dir", "mixed-dir/deep"]));
    const ignoredRow = rows.find((r) => r.key === "ignored.tmp");
    expect(ignoredRow?.suppressed).toBe(true);
    expect(ignoredRow?.suppressedReason).toBe("ignored (.gitignore)");
  });

  it("property invariant: every visible file matches active predicate and every visible directory matches or is an ancestor", () => {
    const tree = buildSampleTree();
    const allDirs = new Set(["equal-dir", "mixed-dir", "mixed-dir/deep", "empty-dir", "empty-left-dir"]);

    for (const def of BUILTIN_DISPLAY_FILTERS) {
      if (def.id === "custom") continue;
      const state: FilterState = { ...createDefaultFilterState(), activeId: def.id };
      const evalRes = evaluateFolderFilters(tree, state, {
        selectedPaths: new Set(["mixed-dir/deep/changed.ts"]),
      });
      const index = buildFolderTreeIndex(
        tree,
        { displayFilter: "all", statusFilter: null, excludedPaths: new Set(), evaluation: evalRes, showSuppressed: false },
        { keys: [{ columnId: "name", direction: "asc" }], directoriesFirst: true }
      );
      const rows = flattenVisibleRows(index, allDirs);
      for (const row of rows) {
        if (!row.entry.is_directory) {
          expect(evalRes.matchedPaths.has(row.key)).toBe(true);
        } else {
          expect(
            evalRes.matchedPaths.has(row.key) || evalRes.ancestorPaths.has(row.key)
          ).toBe(true);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Custom expressions & Other filters & Presets
// ---------------------------------------------------------------------------

describe("Custom FilterExpression parser, validator, and evaluator", () => {
  it("parses and evaluates DSL expressions and JSON ASTs without eval", () => {
    const parsed = parseFilterExpressionText('ext == "ts" AND size > 1KB AND NOT status == "equal"');
    expect("expression" in parsed).toBe(true);
    if (!("expression" in parsed)) return;

    const tree = buildSampleTree();
    const res = evaluateFolderFilters(tree, {
      ...createDefaultFilterState(),
      activeId: "custom",
      customExpression: parsed.expression,
    });
    expect(res.matchedPaths.has("mixed-dir/deep/changed.ts")).toBe(true);
    expect(res.matchedPaths.has("mixed-dir/deep/same.ts")).toBe(false);
    expect(res.visibleFileCount).toBe(1);

    // JSON AST support
    const jsonParsed = parseFilterExpressionText(
      JSON.stringify({ field: "name", op: "matches", value: "^newer-[lr]\\.js$" })
    );
    expect("expression" in jsonParsed).toBe(true);
    if (!("expression" in jsonParsed)) return;
    const res2 = evaluateFolderFilters(tree, {
      ...createDefaultFilterState(),
      activeId: "custom",
      customExpression: jsonParsed.expression,
    });
    expect(res2.visibleFileCount).toBe(2);
  });

  it("rejects invalid syntax, excessive nesting depth, overlong regexes, and flags backtracking regexes", () => {
    expect("error" in parseFilterExpressionText("unknownField == 1")).toBe(true);
    expect("error" in parseFilterExpressionText('name == "unterminated')).toBe(true);
    expect("error" in parseFilterExpressionText("name =~ [invalid")).toBe(true);

    // Nesting depth > MAX_EXPRESSION_DEPTH
    let deep: FilterExpression = { field: "name", op: "eq", value: "a" };
    for (let i = 0; i < MAX_EXPRESSION_DEPTH + 2; i++) {
      deep = { not: deep };
    }
    const depthVal = validateFilterExpression(deep);
    expect(depthVal.valid).toBe(false);
    expect(depthVal.errors[0]).toMatch(/depth/i);

    // Overlong regex
    const longReVal = validateFilterExpression({
      field: "name",
      op: "matches",
      value: "a".repeat(MAX_FILTER_REGEX_LENGTH + 1),
    });
    expect(longReVal.valid).toBe(false);

    // Backreference rejected
    const backrefVal = validateFilterExpression({
      field: "name",
      op: "matches",
      value: "(a+)\\1",
    });
    expect(backrefVal.valid).toBe(false);

    // Backtracking regex detected for worker routing
    const evilState: FilterState = {
      ...createDefaultFilterState(),
      activeId: "custom",
      customExpression: { field: "name", op: "matches", value: "(a+)+$" },
    };
    expect(hasPotentiallyBacktrackingFilter(evilState)).toBe(true);
  });

  it("evaluates OtherFilters (size range, relative/absolute date range, extensions, attributes, uid/gid) and presets", () => {
    expect(parseSizeWithUnit("10 KB")).toBe(10 * 1024);
    expect(parseSizeWithUnit("2.5MB")).toBe(Math.floor(2.5 * 1024 * 1024));
    expect(parseSizeWithUnit("bad")).toBeNull();

    const now = 1_700_250_000_000;
    const entries: FolderEntry[] = [
      makeFile("recent.ts", "different", {
        left_size: 2048,
        left_modified: now - 2 * 86_400_000,
        left: { size: 2048, mtimeMs: now - 2 * 86_400_000, kind: "file", uid: 501, gid: 20, attrs: 0x01 },
      }),
      makeFile("old.log", "different", {
        left_size: 50,
        left_modified: now - 30 * 86_400_000,
        left: { size: 50, mtimeMs: now - 30 * 86_400_000, kind: "file", uid: 0, gid: 0, attrs: 0x00 },
      }),
    ];

    const res = evaluateFolderFilters(
      entries,
      {
        ...createDefaultFilterState(),
        otherFilters: {
          dateRange: { mode: "relative", relativeDays: 7 },
          sizeRange: { minBytes: 1024, maxBytes: 4096 },
          extensions: ["ts"],
          attributes: { readOnly: true },
          ownerUid: 501,
          groupGid: 20,
        },
      },
      { nowMs: now }
    );
    expect(res.matchedPaths.has("recent.ts")).toBe(true);
    expect(res.matchedPaths.has("old.log")).toBe(false);

    const applied = applyFilterPreset(BUILTIN_FILTER_PRESETS[0]);
    expect(applied.activePresetId).toBe(BUILTIN_FILTER_PRESETS[0].id);
    expect(applied.activePresetName).toBe(BUILTIN_FILTER_PRESETS[0].name);
    expect(sanitizeFilterState(applied).activeId).toBe("differences");
  });
});

// ---------------------------------------------------------------------------
// 4. Flatten mode & collision grouping & path-suffix alignment
// ---------------------------------------------------------------------------

describe("Folder display modes (files-only, flatten) and collision handling", () => {
  it("files-only hides directories and empty folders", () => {
    const tree = buildSampleTree();
    const files = buildFilesOnlyEntries(tree);
    expect(files.every((e) => !e.is_directory)).toBe(true);
    expect(files.length).toBe(12);
  });

  it("flatten pairs unique basenames across subdirectories and marks collisions ambiguous without guessing", () => {
    const tree: FolderEntry[] = [
      makeDir("src", "folder_different", [
        makeFile("src/unique.ts", "left_only", { left_size: 100, left_modified: 1000 }),
        makeFile("src/a/index.ts", "left_only", { left_size: 200 }),
        makeFile("src/b/index.ts", "left_only", { left_size: 300 }),
      ]),
      makeDir("lib", "folder_different", [
        makeFile("lib/unique.ts", "right_only", { right_size: 100, right_modified: 1000 }),
        makeFile("lib/a/index.ts", "right_only", { right_size: 200 }),
        makeFile("lib/b/index.ts", "right_only", { right_size: 300 }),
      ]),
    ];

    const flat = buildFlattenedEntries(tree, {
      caseSensitive: false,
      criteria: DEFAULT_FOLDER_CRITERIA,
    });

    // unique.ts is uniquely present on both sides -> paired with REAL left_path and right_path
    const uniqueRow = flat.entries.find((e) => e.name === "unique.ts");
    expect(uniqueRow).toBeDefined();
    expect(uniqueRow?.ambiguous).toBeUndefined();
    expect(uniqueRow?.left_path).toBe("src/unique.ts");
    expect(uniqueRow?.right_path).toBe("lib/unique.ts");
    expect(uniqueRow?.status).toBe("equal");

    // index.ts has 2 on left and 2 on right -> ALL 4 marked ambiguous, NO guessed pairs!
    const indexRows = flat.entries.filter((e) => e.name === "index.ts");
    expect(indexRows.length).toBe(4);
    expect(indexRows.every((r) => r.ambiguous === true)).toBe(true);
    expect(indexRows.every((r) => r.collision_group === "index.ts")).toBe(true);
    expect(flat.collisionGroupCount).toBe(1);
    expect(flat.ambiguousRowCount).toBe(4);

    // Explicit "Pair by path suffix" disambiguates `a/index.ts` and `b/index.ts` cleanly
    const suffixOverrides = pairByPathSuffix(flat.entries);
    expect(suffixOverrides.length).toBe(2);
    expect(suffixOverrides.map((o) => `${o.leftPath}->${o.rightPath}`).sort()).toEqual([
      "src/a/index.ts->lib/a/index.ts",
      "src/b/index.ts->lib/b/index.ts",
    ]);
  });

  it("pairByPathSuffix never pairs ties", () => {
    const tree: FolderEntry[] = [
      makeFile("x/same/index.ts", "left_only"),
      makeFile("y/same/index.ts", "left_only"),
      makeFile("z/same/index.ts", "right_only"),
    ];
    const flat = buildFlattenedEntries(tree);
    expect(pairByPathSuffix(flat.entries)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Alignment overrides & integration with compareFolders / compareFolderScanAsync
// ---------------------------------------------------------------------------

describe("Alignment overrides", () => {
  it("validates invalid and overlapping overrides without silently applying invalid rules", () => {
    const rules: AlignmentOverride[] = [
      { id: "r1", leftMask: "*.js", rightMask: "*.ts", enabled: true },
      { id: "r2", leftMask: "*.js", rightMask: "*.mjs", enabled: true }, // overlaps r1
      { id: "r3", leftMask: "*.*.js", rightMask: "*.ts", enabled: true }, // invalid >1 wildcard
      { id: "r4", leftMask: "", rightMask: "*.ts", enabled: true }, // invalid empty mask
      { id: "r5", leftMask: "", rightMask: "", leftPath: "a.txt", enabled: true }, // missing rightPath
    ];
    const val = validateAlignmentOverrides(rules);
    expect(val.valid).toBe(false);
    expect(val.validOverrides.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(val.diagnostics.some((d) => d.overrideId === "r2" && d.severity === "warning")).toBe(true);
    expect(val.diagnostics.some((d) => d.overrideId === "r3" && d.severity === "error")).toBe(true);
    expect(val.diagnostics.some((d) => d.overrideId === "r4" && d.severity === "error")).toBe(true);
    expect(val.diagnostics.some((d) => d.overrideId === "r5" && d.severity === "error")).toBe(true);
  });

  it("maps mask stems, enforces first-enabled-wins and explicit path precedence, and restores normal matching on unalign", () => {
    expect(mapPathWithMaskRule("src/app.js", { id: "1", leftMask: "*.js", rightMask: "*.ts", enabled: true }, false)).toBe(
      "src/app.ts"
    );

    const left = [{ relPath: "src/app.js" }, { relPath: "src/util.js" }];
    const right = [{ relPath: "src/app.ts" }, { relPath: "src/app.mjs" }, { relPath: "src/util.ts" }];

    const overrides: AlignmentOverride[] = [
      // Explicit override beats mask rule for app.js
      { id: "exp", leftMask: "", rightMask: "", leftPath: "src/app.js", rightPath: "src/app.mjs", enabled: true },
      { id: "m1", leftMask: "*.js", rightMask: "*.ts", enabled: true },
      { id: "m2", leftMask: "*.js", rightMask: "*.mjs", enabled: true },
    ];

    const pairs = resolveAlignedPairs(left, right, overrides, false);
    const appPair = pairs.find((p) => p.left?.relPath === "src/app.js");
    expect(appPair?.right?.relPath).toBe("src/app.mjs");
    expect(appPair?.alignment?.overrideId).toBe("exp");
    expect(appPair?.alignment?.explicit).toBe(true);

    const utilPair = pairs.find((p) => p.left?.relPath === "src/util.js");
    expect(utilPair?.right?.relPath).toBe("src/util.ts");
    expect(utilPair?.alignment?.overrideId).toBe("m1");

    // Removing overrides restores default unpaired results
    const defaultPairs = resolveAlignedPairs(left, right, [], false);
    expect(defaultPairs.every((p) => !p.alignment)).toBe(true);
    expect(defaultPairs.find((p) => p.left?.relPath === "src/app.js")?.right).toBeUndefined();
    expect(sanitizeAlignmentOverrides(overrides).length).toBe(3);
  });

  it("integrates into compareFolders and compareFolderScanAsync without changing default results", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    registry.register(mem);
    const enc = new TextEncoder();

    const write = async (path: string, text: string) => {
      await mem.write(path, enc.encode(text));
    };
    await mem.mkdir("memory:///left", { recursive: true });
    await mem.mkdir("memory:///right", { recursive: true });
    await write("memory:///left/app.js", "console.log(1);\n");
    await write("memory:///right/app.ts", "console.log(1);\n");
    await write("memory:///left/same.txt", "ok");
    await write("memory:///right/same.txt", "ok");

    // Without overrides: default behavior unchanged
    const base = await compareFolders("memory:///left", "memory:///right", defaultFolderOptions, {
      registry,
      bypassCache: true,
    });
    expect(base.stats.equal).toBe(1);
    expect(base.stats.left_only).toBe(1);
    expect(base.stats.right_only).toBe(1);

    // With *.js <-> *.ts alignment override: app.js pairs with app.ts and compares equal!
    const overrides: AlignmentOverride[] = [
      { id: "js-ts", leftMask: "*.js", rightMask: "*.ts", enabled: true },
    ];
    const aligned = await compareFolders(
      "memory:///left",
      "memory:///right",
      { ...defaultFolderOptions, alignmentOverrides: overrides },
      { registry, bypassCache: true }
    );
    expect(aligned.stats.equal).toBe(2);
    expect(aligned.stats.left_only).toBe(0);
    expect(aligned.stats.right_only).toBe(0);
    const paired = aligned.entries.find((e) => e.left_path === "app.js");
    expect(paired?.right_path).toBe("app.ts");
    expect(paired?.alignment?.ruleLabel).toBe("*.js ↔ *.ts");

    // Worker-safe compareFolderScanAsync matches identically
    const scanRes = await compareFolderScanAsync({
      leftFiles: [
        { relPath: "app.js", size: 16, lastModified: 1000, buffer: enc.encode("console.log(1);\n").buffer as ArrayBuffer },
      ],
      rightFiles: [
        { relPath: "app.ts", size: 16, lastModified: 1000, buffer: enc.encode("console.log(1);\n").buffer as ArrayBuffer },
      ],
      options: { ...defaultFolderOptions, alignmentOverrides: overrides },
    });
    expect(scanRes.stats.equal).toBe(1);
    expect(scanRes.entries[0].left_path).toBe("app.js");
    expect(scanRes.entries[0].right_path).toBe("app.ts");
  });
});

// ---------------------------------------------------------------------------
// 6. Worker job & 100k entry performance budget (< 100 ms)
// ---------------------------------------------------------------------------

describe("Folder filter worker job and 100k performance budget", () => {
  it("runs folder filter job through JobManager and rehydrates Sets/Maps identically", async () => {
    const tree = buildSampleTree();
    const manager = new JobManager({ forceInline: true });
    const handle = startFolderFilterJob({
      entries: tree,
      filterState: { ...createDefaultFilterState(), activeId: "differences" },
      manager,
      inline: true,
    });
    const res = await handle.promise;
    expect(res.matchedPaths.has("mixed-dir/deep/changed.ts")).toBe(true);
    expect(res.ancestorPaths.has("mixed-dir")).toBe(true);
    expect(res.suppressedReasons.has("equal-dir")).toBe(true);
    manager.dispose();
  });

  it("filters 100,000 entries under the 100 ms performance budget", () => {
    const dirs: FolderEntry[] = [];
    const statuses: EntryStatus[] = ["equal", "different", "left_only", "right_only", "left_newer"];
    for (let d = 0; d < 100; d++) {
      const children: FolderEntry[] = [];
      for (let f = 0; f < 1_000; f++) {
        const st = statuses[(d + f) % statuses.length];
        const path = `dir_${d}/file_${f}.${f % 2 === 0 ? "ts" : "log"}`;
        children.push({
          name: `file_${f}.${f % 2 === 0 ? "ts" : "log"}`,
          relative_path: path,
          is_directory: false,
          status: st,
          left_size: 1024 + f,
          right_size: 1024 + f,
          left_modified: 1_700_000_000_000,
          right_modified: 1_700_000_000_000,
          children: [],
        });
      }
      dirs.push(makeDir(`dir_${d}`, "folder_different", children));
    }

    const state: FilterState = {
      ...createDefaultFilterState(),
      activeId: "differences",
      nameFilter: {
        ...createDefaultNameFilter(),
        includeFiles: ["*.ts"],
        excludeFiles: ["*999.ts"],
      },
    };

    // Warm up JIT slightly
    evaluateFolderFilters(dirs.slice(0, 2), state);

    const t0 = performance.now();
    const res = evaluateFolderFilters(dirs, state);
    const elapsedMs = performance.now() - t0;

    expect(res.totalFileCount).toBe(100_000);
    expect(res.visibleFileCount).toBeGreaterThan(0);
    // Strict budget from issue #21 acceptance criteria: 100k entries < 100 ms
    expect(elapsedMs).toBeLessThan(perfBudget(100));
  });
});
