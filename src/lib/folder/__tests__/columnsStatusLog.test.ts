/**
 * Unit tests and performance benchmarks for issue #19:
 * - Status taxonomy, registry, folder rollup matrix, tooltips, content-method badges
 * - Column model, capability/data-availability hiding, no-fabrication invariant, resize/reorder/auto-fit/sanitization
 * - Sorting comparators (locale, numeric, multi-key, directories-first, immutability, async sort)
 * - Virtualized tree flattening, O(children) expansion delta, Refresh expansion preservation
 * - Bounded log ring buffer (5,000 cap, filtering, TXT/JSON export, never logs file contents)
 * - Performance benchmarks: 100k-row flatten & virtual scroll, 10k-child expansion, 100k-row sort
 */
import { describe, expect, it } from "vitest";
import {
  COLUMN_DEFINITIONS,
  COLUMN_DEFINITION_MAP,
  DEFAULT_COLUMN_STATES,
  DEFAULT_FOLDER_SORT_STATE,
  DEFAULT_LOG_CAPACITY,
  FolderLogBuffer,
  MISSING_VALUE_PLACEHOLDER,
  STATUS_REGISTRY,
  aggregateFolderChildren,
  applyExpansionDelta,
  buildFolderTreeIndex,
  buildScanLogEntries,
  collectAncestorPaths,
  compareFolderEntries,
  computeAutoFitColumnWidth,
  computeFolderRollup,
  countEntryStatuses,
  createDefaultColumnStates,
  cycleSortState,
  detectSupportedColumnRequirements,
  flattenVisibleRows,
  folderStatusFrom,
  formatLogAsJson,
  formatLogAsText,
  formatStatusTooltip,
  formatWindowsAttrs,
  fromStatusKind,
  getContentMethodBadge,
  getEntryStatusInfo,
  moveColumnByOffset,
  pruneExpandedPaths,
  reorderColumns,
  resizeColumn,
  resolveVisibleColumns,
  sanitizeColumnStates,
  sanitizeFolderSortState,
  sortFolderEntriesAsync,
  sortFolderEntriesImmutable,
  summarizeFolderChanges,
  toStatusKind,
  toggleColumnVisibility,
} from "../index";
import { VirtualHeightModel, computeScrollMetrics } from "@/components/virtual";
import type { EntryStatus, FolderCompareResult, FolderEntry } from "@/types";
import { perfBudget } from "@/test/perfBudget";

function makeFile(
  relPath: string,
  status: EntryStatus = "equal",
  overrides: Partial<FolderEntry> = {}
): FolderEntry {
  const name = relPath.split("/").pop() ?? relPath;
  const hasLeft = status !== "right_only";
  const hasRight = status !== "left_only";
  return {
    name,
    relative_path: relPath,
    is_directory: false,
    status,
    left_size: hasLeft ? 100 : null,
    right_size: hasRight ? 100 : null,
    left_modified: hasLeft ? 1_700_000_000_000 : null,
    right_modified: hasRight ? 1_700_000_000_000 : null,
    left: hasLeft ? { size: 100, mtimeMs: 1_700_000_000_000, kind: "file" } : undefined,
    right: hasRight ? { size: 100, mtimeMs: 1_700_000_000_000, kind: "file" } : undefined,
    children: [],
    ...overrides,
  };
}

function makeDir(
  relPath: string,
  children: FolderEntry[],
  opts?: { onLeft?: boolean; onRight?: boolean; isLink?: boolean; status?: EntryStatus }
): FolderEntry {
  const name = relPath.split("/").pop() ?? relPath;
  const agg = aggregateFolderChildren(children);
  const onLeft = opts?.onLeft ?? (agg.hasLeft || children.length === 0);
  const onRight = opts?.onRight ?? (agg.hasRight || children.length === 0);
  const status =
    opts?.status ?? folderStatusFrom(agg, onLeft, onRight, children.length > 0, opts?.isLink);
  return {
    name,
    relative_path: relPath,
    is_directory: true,
    status,
    left_size: null,
    right_size: null,
    left_modified: null,
    right_modified: null,
    rollup: agg.rollup,
    children,
  };
}

describe("Status taxonomy, registry, and folder rollup matrix", () => {
  it("covers all 15 EntryStatus values with unique icons, labels, and round-trip kind conversion", () => {
    expect(STATUS_REGISTRY).toHaveLength(15);
    const seenIcons = new Set<string>();
    const seenStatuses = new Set<string>();
    for (const entry of STATUS_REGISTRY) {
      expect(seenStatuses.has(entry.status)).toBe(false);
      seenStatuses.add(entry.status);
      expect(seenIcons.has(entry.iconId)).toBe(false);
      seenIcons.add(entry.iconId);
      expect(entry.label.length).toBeGreaterThan(0);
      expect(entry.meaning.length).toBeGreaterThan(0);
      expect(entry.glyph.length).toBeGreaterThan(0);
      expect(entry.colorClass).toMatch(/^text-tc-/);
      expect(fromStatusKind(toStatusKind(entry.status))).toBe(entry.status);
    }
  });

  it("rolls up folder statuses accurately: equal only if all descendants equal, error never equal, unknown -> folder_different, link -> folder_link", () => {
    const allEqual = makeDir("eq", [makeFile("eq/a.txt", "equal"), makeFile("eq/b.txt", "equal")]);
    expect(allEqual.status).toBe("folder_equal");
    expect(allEqual.rollup?.equal).toBe(2);

    const withDiff = makeDir("diff", [makeFile("diff/a.txt", "equal"), makeFile("diff/b.txt", "different")]);
    expect(withDiff.status).toBe("folder_different");
    expect(withDiff.rollup?.different).toBe(1);

    const withUnknown = makeDir("unk", [makeFile("unk/a.txt", "equal"), makeFile("unk/b.txt", "unknown")]);
    expect(withUnknown.status).toBe("folder_different");
    expect(withUnknown.rollup?.unknown).toBe(1);
    expect(formatStatusTooltip(withUnknown)).toContain("1 unknown");

    const withError = makeDir("err", [
      makeFile("err/a.txt", "equal"),
      makeFile("err/b.txt", "error", {
        detail: {
          method: "none",
          quick: { result: "unknown", reasons: ["denied"] },
          error: { code: "EACCES", message: "Permission denied" },
        },
      }),
    ]);
    expect(withError.status).toBe("folder_error");
    expect(withError.rollup?.errors).toBe(1);
    expect(formatStatusTooltip(withError)).toContain("1 error");

    // Nested error propagates upward and is never rolled up as equal
    const parentOfError = makeDir("parent", [allEqual, withError]);
    expect(parentOfError.status).toBe("folder_error");
    expect(parentOfError.rollup?.errors).toBe(1);

    // One-sided empty folder
    const leftOnlyEmpty = makeDir("only-l", [], { onLeft: true, onRight: false });
    expect(leftOnlyEmpty.status).toBe("folder_left_only");
    expect(formatStatusTooltip(leftOnlyEmpty)).toContain("not present on right");

    // Symlink folder
    const linkDir = makeDir("lnk", [], { onLeft: true, onRight: true, isLink: true });
    expect(linkDir.status).toBe("folder_link");
  });

  it("formats status tooltips with method, reason, override, and content-method badges", () => {
    const quickEqual = makeFile("q.txt", "equal", {
      detail: { method: "size", quick: { result: "equal", reasons: [] } },
    });
    expect(formatStatusTooltip(quickEqual)).toContain("quick test only");
    expect(getContentMethodBadge(quickEqual)).toBeNull();

    const binDiff = makeFile("b.bin", "different", {
      detail: {
        method: "binary",
        quick: { result: "equal", reasons: [] },
        content: { result: "different", method: "binary", reason: "binary content differs" },
      },
    });
    expect(formatStatusTooltip(binDiff)).toContain("binary content differs");
    expect(formatStatusTooltip(binDiff)).toContain("sizes equal");
    expect(getContentMethodBadge(binDiff)).toBe("BIN");

    const crcOverride = makeFile("c.bin", "equal", {
      left: { size: 100, mtimeMs: 1000, kind: "file", crc32: 0xcbf43926 },
      right: { size: 100, mtimeMs: 9000, kind: "file", crc32: 0xcbf43926 },
      detail: {
        method: "crc32",
        quick: { result: "different", reasons: ["timestamp differs"] },
        content: { result: "equal", method: "crc32" },
        overridden: true,
        verdictSummary: "same content, different timestamp",
      },
    });
    expect(getContentMethodBadge(crcOverride)).toBe("CRC");
    expect(formatStatusTooltip(crcOverride)).toContain("overrode");
    expect(getEntryStatusInfo(crcOverride).overridden).toBe(true);

    const rulesDiff = makeFile("r.ts", "different", {
      detail: {
        method: "rules",
        quick: { result: "equal", reasons: [] },
        content: { result: "different", method: "rules", reason: "text content differs under rules" },
      },
    });
    expect(getContentMethodBadge(rulesDiff)).toBe("RULES");

    const verUnknown = makeFile("app.dll", "unknown", {
      detail: {
        method: "version",
        quick: { result: "equal", reasons: [] },
        content: { result: "unknown", method: "version", reason: "version info missing" },
      },
    });
    expect(getContentMethodBadge(verUnknown)).toBe("VER");
    expect(formatStatusTooltip(verUnknown)).toContain("version info missing");

    const linkEntry = makeFile("alias", "link", {
      left: { size: 0, mtimeMs: 0, kind: "symlink", linkTarget: "../target.txt" },
      right: { size: 0, mtimeMs: 0, kind: "symlink", linkTarget: "../target.txt" },
    });
    expect(formatStatusTooltip(linkEntry)).toContain("../target.txt");
  });

  it("counts all statuses and summarizes leaf changes cleanly", () => {
    const tree = [
      makeDir("src", [
        makeFile("src/a.ts", "equal"),
        makeFile("src/b.ts", "different"),
        makeFile("src/c.ts", "left_only"),
        makeFile("src/d.ts", "error"),
      ]),
      makeFile("only-r.txt", "right_only"),
    ];
    const counts = countEntryStatuses(tree);
    expect(counts.equal).toBe(1);
    expect(counts.different).toBe(1);
    expect(counts.left_only).toBe(1);
    expect(counts.right_only).toBe(1);
    expect(counts.error).toBe(1);
    expect(counts.folder_error).toBe(1);

    const summary = summarizeFolderChanges(tree);
    expect(summary).toEqual({
      different: 1,
      leftOnly: 1,
      rightOnly: 1,
      errors: 1,
      unknown: 0,
      links: 0,
      equal: 1,
      totalFiles: 5,
    });
    expect(computeFolderRollup(tree[0]).errors).toBe(1);
  });
});

describe("Column model, visibility rules, and persistence sanitization", () => {
  it("hides unsupported columns automatically and never fabricates CRC/version/owner/mode/attrs", () => {
    // Browser-like entries: no mode, uid, gid, attrs, crc32, or version
    const browserEntries = [makeFile("a.txt", "equal"), makeDir("empty", [])];
    const supported = detectSupportedColumnRequirements(browserEntries);
    expect(supported.size).toBe(0);

    // Even if all columns are toggled visible, unsupported ones are hidden!
    const allVisible = createDefaultColumnStates().map((c) => ({ ...c, visible: true }));
    const resolved = resolveVisibleColumns(allVisible, supported);
    const ids = resolved.map((r) => r.def.id);
    expect(ids).toContain("name");
    expect(ids).toContain("extension");
    expect(ids).toContain("size");
    expect(ids).toContain("modified");
    expect(ids).toContain("path");
    expect(ids).not.toContain("crc32");
    expect(ids).not.toContain("owner");
    expect(ids).not.toContain("group");
    expect(ids).not.toContain("mode");
    expect(ids).not.toContain("attributes");
    expect(ids).not.toContain("version");

    // Empty folder shows "empty" in size column, not "0 B"
    expect(COLUMN_DEFINITION_MAP.size.format(null, browserEntries[1], "left")).toBe("empty");

    // Unavailable fields render "—", never fabricated numbers
    for (const id of ["crc32", "mode", "owner", "group", "attributes", "version"] as const) {
      const col = COLUMN_DEFINITION_MAP[id];
      const val = col.accessor(browserEntries[0], "left");
      expect(val).toBeNull();
      expect(col.format(val, browserEntries[0], "left")).toBe(MISSING_VALUE_PLACEHOLDER);
    }

    // Once CRC-32 and Unix metadata actually exist on entries, those columns become supported
    const richEntry = makeFile("bin.exe", "equal", {
      left: {
        size: 512,
        mtimeMs: 1_700_000_000_000,
        kind: "file",
        crc32: 0xcbf43926,
        mode: 0o755,
        uid: 1000,
        gid: 20,
        attrs: 0x21,
        version: { fileVersion: "2.4.1.0" },
      },
    });
    const richSupported = detectSupportedColumnRequirements([richEntry]);
    expect(richSupported.has("crc32")).toBe(true);
    expect(richSupported.has("mode")).toBe(true);
    expect(richSupported.has("uid")).toBe(true);
    expect(richSupported.has("gid")).toBe(true);
    expect(richSupported.has("attrs")).toBe(true);
    expect(richSupported.has("version")).toBe(true);

    expect(COLUMN_DEFINITION_MAP.crc32.format(COLUMN_DEFINITION_MAP.crc32.accessor(richEntry, "left"), richEntry, "left")).toBe("CBF43926");
    expect(COLUMN_DEFINITION_MAP.mode.format(COLUMN_DEFINITION_MAP.mode.accessor(richEntry, "left"), richEntry, "left")).toBe("0755");
    expect(COLUMN_DEFINITION_MAP.owner.format(COLUMN_DEFINITION_MAP.owner.accessor(richEntry, "left"), richEntry, "left")).toBe("1000");
    expect(COLUMN_DEFINITION_MAP.group.format(COLUMN_DEFINITION_MAP.group.accessor(richEntry, "left"), richEntry, "left")).toBe("20");
    expect(formatWindowsAttrs(0x21)).toBe("RA");
    expect(COLUMN_DEFINITION_MAP.version.format(COLUMN_DEFINITION_MAP.version.accessor(richEntry, "left"), richEntry, "left")).toBe("2.4.1.0");
  });

  it("enforces Name always visible, supports toggle/reorder/resize clamping, auto-fit, and sanitization", () => {
    let cols = createDefaultColumnStates();
    // Name cannot be hidden
    cols = toggleColumnVisibility(cols, "name");
    expect(cols.find((c) => c.id === "name")?.visible).toBe(true);

    // Hide Modified
    cols = toggleColumnVisibility(cols, "modified");
    expect(cols.find((c) => c.id === "modified")?.visible).toBe(false);

    // Reorder Size and Modified (Name stays pinned at order 0)
    cols = reorderColumns(cols, "modified", "size");
    expect(cols.find((c) => c.id === "name")?.order).toBe(0);
    expect(cols.find((c) => c.id === "modified")!.order).toBeLessThan(
      cols.find((c) => c.id === "size")!.order
    );

    // Offset move
    const beforeSize = cols.find((c) => c.id === "size")!.order;
    cols = moveColumnByOffset(cols, "size", -1);
    expect(cols.find((c) => c.id === "size")!.order).toBe(beforeSize - 1);

    // Resize clamps to [minWidth, maxWidth]
    cols = resizeColumn(cols, "size", 10);
    expect(cols.find((c) => c.id === "size")?.width).toBe(COLUMN_DEFINITION_MAP.size.minWidth);
    cols = resizeColumn(cols, "size", 9999);
    expect(cols.find((c) => c.id === "size")?.width).toBe(COLUMN_DEFINITION_MAP.size.maxWidth);

    // Auto-fit bounded width
    const fitWidth = computeAutoFitColumnWidth(
      "name",
      [{ entry: makeFile("very-long-filename-for-autofit-test.typescript.tsx"), depth: 2 }],
      "left"
    );
    expect(fitWidth).toBeGreaterThanOrEqual(COLUMN_DEFINITION_MAP.name.minWidth);
    expect(fitWidth).toBeLessThanOrEqual(COLUMN_DEFINITION_MAP.name.maxWidth);

    // Sanitization handles corrupt input, missing columns, invalid widths, and forced hidden name
    const sanitized = sanitizeColumnStates([
      { id: "name", visible: false, width: 10, order: 5 },
      { id: "bogus", visible: true, width: 100, order: 0 },
      { id: "size", visible: true, width: Number.NaN, order: 1 },
    ]);
    expect(sanitized).toHaveLength(COLUMN_DEFINITIONS.length);
    expect(sanitized.find((c) => c.id === "name")?.visible).toBe(true);
    expect(sanitized.find((c) => c.id === "name")?.width).toBe(COLUMN_DEFINITION_MAP.name.minWidth);
    expect(DEFAULT_COLUMN_STATES.length).toBe(12);
  });
});

describe("Sorting comparators, multi-key cycle, and tree immutability", () => {
  it("cycles single-key asc -> desc -> default (name asc) and supports Shift-click multi-key", () => {
    let s = DEFAULT_FOLDER_SORT_STATE;
    // Click Size -> size asc
    s = cycleSortState(s, "size", "left", false);
    expect(s.keys).toEqual([{ columnId: "size", side: "left", direction: "asc" }]);
    // Click Size again -> size desc
    s = cycleSortState(s, "size", "left", false);
    expect(s.keys).toEqual([{ columnId: "size", side: "left", direction: "desc" }]);
    // Click Size third time -> default (name asc)
    s = cycleSortState(s, "size", "left", false);
    expect(s.keys).toEqual([{ columnId: "name", direction: "asc" }]);

    // Shift-click adds secondary key
    s = cycleSortState(s, "extension", "left", false);
    s = cycleSortState(s, "size", "left", true);
    expect(s.keys).toEqual([
      { columnId: "extension", direction: "asc" },
      { columnId: "size", side: "left", direction: "asc" },
    ]);
    // Shift-click secondary key flips desc, then removes it
    s = cycleSortState(s, "size", "left", true);
    expect(s.keys[1].direction).toBe("desc");
    s = cycleSortState(s, "size", "left", true);
    expect(s.keys).toHaveLength(1);

    // Sanitize sort state
    const clean = sanitizeFolderSortState({ keys: [{ columnId: "bad" }], directoriesFirst: false });
    expect(clean).toEqual({ keys: [{ columnId: "name", direction: "asc" }], directoriesFirst: false });
  });

  it("sorts with numeric locale collator, directoriesFirst toggle, multi-key priority, and never mutates input", () => {
    const entries = Object.freeze([
      makeFile("file10.txt", "equal", { left_size: 20, left: { size: 20, mtimeMs: 1, kind: "file" } }),
      makeFile("file2.txt", "equal", { left_size: 20, left: { size: 20, mtimeMs: 1, kind: "file" } }),
      makeFile("file1.md", "equal", { left_size: 50, left: { size: 50, mtimeMs: 1, kind: "file" } }),
      makeDir("zeta", []),
    ]);

    // Directories first + numeric natural order: zeta, file1.md, file2.txt, file10.txt
    const byName = sortFolderEntriesImmutable(entries, {
      keys: [{ columnId: "name", direction: "asc" }],
      directoriesFirst: true,
    });
    expect(byName.map((e) => e.name)).toEqual(["zeta", "file1.md", "file2.txt", "file10.txt"]);

    // Directories NOT first: file1.md, file2.txt, file10.txt, zeta
    const mixed = sortFolderEntriesImmutable(entries, {
      keys: [{ columnId: "name", direction: "asc" }],
      directoriesFirst: false,
    });
    expect(mixed.map((e) => e.name)).toEqual(["file1.md", "file2.txt", "file10.txt", "zeta"]);

    // Multi-key: extension asc, then name desc
    const multi = sortFolderEntriesImmutable(entries, {
      keys: [
        { columnId: "extension", direction: "asc" },
        { columnId: "name", direction: "desc" },
      ],
      directoriesFirst: true,
    });
    expect(multi.map((e) => e.name)).toEqual(["zeta", "file1.md", "file10.txt", "file2.txt"]);

    // Direct comparator sanity check
    expect(
      compareFolderEntries(entries[1], entries[0], {
        keys: [{ columnId: "name", direction: "asc" }],
        directoriesFirst: true,
      })
    ).toBeLessThan(0);
  });
});

describe("Virtualized tree index, O(children) expansion, and Refresh preservation", () => {
  it("flattens only expanded folders, applies incremental expansion deltas, keeps error/unknown in diffs filter, and preserves expansion on Refresh", () => {
    const subA = makeDir("a", [makeFile("a/eq.txt", "equal"), makeFile("a/err.txt", "error")]);
    const subB = makeDir("b", [makeFile("b/unk.txt", "unknown")]);
    const root = [subA, subB];

    const index = buildFolderTreeIndex(
      root,
      { displayFilter: "diffs", statusFilter: null, excludedPaths: new Set() },
      DEFAULT_FOLDER_SORT_STATE
    );

    // Collapsed initially: only 2 folder rows
    const collapsed = flattenVisibleRows(index, new Set());
    expect(collapsed.map((r) => r.key)).toEqual(["a", "b"]);

    // Expand "a" incrementally: a/err.txt is shown, a/eq.txt filtered out
    const expA = new Set(["a"]);
    const afterExpandA = applyExpansionDelta(collapsed, index, "a", true, expA);
    expect(afterExpandA.map((r) => r.key)).toEqual(["a", "a/err.txt", "b"]);

    // Expand "b" incrementally: unknown file is NOT hidden by diffs filter
    const expAB = new Set(["a", "b"]);
    const afterExpandB = applyExpansionDelta(afterExpandA, index, "b", true, expAB);
    expect(afterExpandB.map((r) => r.key)).toEqual(["a", "a/err.txt", "b", "b/unk.txt"]);

    // Collapse "a" incrementally
    const afterCollapseA = applyExpansionDelta(afterExpandB, index, "a", false, new Set(["b"]));
    expect(afterCollapseA.map((r) => r.key)).toEqual(["a", "b", "b/unk.txt"]);

    // Prune expanded paths across refresh (keep existing "b", drop deleted "deleted-dir")
    const pruned = pruneExpandedPaths(new Set(["a", "b", "deleted-dir"]), [subB]);
    expect([...pruned]).toEqual(["b"]);

    // Ancestor collection for log path click
    expect(collectAncestorPaths("x/y/z.txt")).toEqual(["x", "x/y"]);
  });
});

describe("Comparison log ring buffer and privacy/export guarantees", () => {
  it("enforces bounded ring buffer capacity, filters by level and text, exports TXT/JSON, and strips raw multiline content", () => {
    expect(DEFAULT_LOG_CAPACITY).toBe(5_000);
    const buf = new FolderLogBuffer(3);
    buf.push({ level: "info", scope: "scan", message: "first" });
    buf.push({ level: "warn", scope: "compare", message: "second", path: "a/b.txt" });
    buf.push({ level: "error", scope: "copy", message: "EACCES: denied\nRAW_SECRET_LINE", path: "c.txt" });
    buf.push({ level: "info", scope: "sync", message: "fourth" });

    expect(buf.size).toBe(3);
    expect(buf.dropped).toBe(1);
    expect(buf.toArray().map((e) => e.message)).toEqual([
      "second",
      "EACCES: denied RAW_SECRET_LINE",
      "fourth",
    ]);

    expect(buf.filter({ level: "error" })).toHaveLength(1);
    expect(buf.filter({ query: "a/b.txt" })).toHaveLength(1);

    const txt = formatLogAsText(buf.toArray());
    expect(txt).toContain("[copy]");
    expect(txt).toContain("(c.txt)");

    const parsedJson = JSON.parse(formatLogAsJson(buf.toArray())) as {
      schema: string;
      count: number;
      entries: unknown[];
    };
    expect(parsedJson.schema).toBe("twincraft.folder-log");
    expect(parsedJson.count).toBe(3);

    // Scan summary builder records stats + error paths only (never file bytes)
    const res: FolderCompareResult = {
      entries: [
        makeFile("secret.txt", "error", {
          detail: {
            method: "binary",
            quick: { result: "equal", reasons: [] },
            error: { code: "EACCES", message: "Permission denied" },
          },
        }),
      ],
      stats: { equal: 4, different: 1, left_only: 0, right_only: 0, folders_compared: 1, errors: 1 },
    };
    const scanLogs = buildScanLogEntries(res, { durationMs: 42, bytesRead: 2048 });
    expect(scanLogs[0].scope).toBe("scan");
    expect(scanLogs[0].message).toContain("6 files");
    expect(scanLogs[0].message).toContain("42 ms");
    expect(scanLogs[1].level).toBe("error");
    expect(scanLogs[1].path).toBe("secret.txt");
    expect(scanLogs[1].message).toContain("EACCES");
  });
});

describe("Performance benchmarks (#19): 100k rows flatten/scroll, 10k-child expansion, 100k sort", () => {
  it("flattens 100k visible rows, computes virtualized scroll slices, expands 10k children in O(children), and sorts 100k rows", async () => {
    // 1. Build 100k-file tree: 10 folders x 10,000 files each
    const DIRS = 10;
    const PER_DIR = 10_000;
    const dirs: FolderEntry[] = [];
    for (let d = 0; d < DIRS; d++) {
      const children: FolderEntry[] = new Array(PER_DIR);
      for (let i = 0; i < PER_DIR; i++) {
        children[i] = {
          name: `file_${i}.txt`,
          relative_path: `dir_${d}/file_${i}.txt`,
          is_directory: false,
          status: i % 10 === 0 ? "different" : "equal",
          left_size: (i * 37) % 100_000,
          right_size: (i * 37) % 100_000,
          left_modified: 1_700_000_000_000 + i,
          right_modified: 1_700_000_000_000 + i,
          children: [],
        };
      }
      dirs.push({
        name: `dir_${d}`,
        relative_path: `dir_${d}`,
        is_directory: true,
        status: "folder_different",
        left_size: null,
        right_size: null,
        left_modified: null,
        right_modified: null,
        children,
      });
    }

    const index = buildFolderTreeIndex(
      dirs,
      { displayFilter: "all", statusFilter: null, excludedPaths: new Set() },
      DEFAULT_FOLDER_SORT_STATE
    );

    // Measure initial collapsed flatten (should be < 5 ms for 10 root folders despite 100k descendants)
    const tCollapsed0 = performance.now();
    const collapsedRows = flattenVisibleRows(index, new Set());
    const collapsedMs = performance.now() - tCollapsed0;
    expect(collapsedRows).toHaveLength(DIRS);

    // Measure 10k-child single-folder expansion delta
    const tExpand0 = performance.now();
    const expandedOne = applyExpansionDelta(
      collapsedRows,
      index,
      "dir_0",
      true,
      new Set(["dir_0"])
    );
    const expand10kMs = performance.now() - tExpand0;
    expect(expandedOne).toHaveLength(DIRS + PER_DIR);

    // Measure full 100k visible rows flatten (all 10 folders expanded)
    const allExpanded = new Set(dirs.map((d) => d.relative_path));
    const tFlatten100k0 = performance.now();
    const allRows = flattenVisibleRows(index, allExpanded);
    const flatten100kMs = performance.now() - tFlatten100k0;
    expect(allRows).toHaveLength(DIRS + DIRS * PER_DIR);

    // Measure virtual scroll window lookup across 100k rows (1,000 scroll steps)
    const model = new VirtualHeightModel(allRows.length, 28);
    const metrics = computeScrollMetrics(model.totalHeight(), 600);
    const tScroll0 = performance.now();
    for (let step = 0; step < 1_000; step++) {
      const top = Math.floor((step / 1_000) * Math.max(0, metrics.totalHeight - 600));
      const r = model.getRange(top, 600, 10);
      expect(r.end - r.start).toBeLessThanOrEqual(45);
    }
    const scroll1kStepsMs = performance.now() - tScroll0;

    // Measure 100k flat rows async sort by size
    const flat100k = dirs.flatMap((d) => d.children);
    const tSort0 = performance.now();
    const sorted100k = await sortFolderEntriesAsync(flat100k, {
      keys: [{ columnId: "size", side: "left", direction: "desc" }],
      directoriesFirst: true,
    });
    const sort100kMs = performance.now() - tSort0;
    expect(sorted100k).toHaveLength(100_000);
    expect((sorted100k[0].left_size ?? 0) >= (sorted100k[99_999].left_size ?? 0)).toBe(true);

    console.log(
      `[bench #19] collapsed100k=${collapsedMs.toFixed(2)}ms expand10k=${expand10kMs.toFixed(2)}ms flatten100k=${flatten100kMs.toFixed(2)}ms scroll1kSteps=${scroll1kStepsMs.toFixed(2)}ms sort100kSize=${sort100kMs.toFixed(2)}ms`
    );

    expect(collapsedMs).toBeLessThan(perfBudget(50));
    expect(expand10kMs).toBeLessThan(perfBudget(1500));
    expect(scroll1kStepsMs).toBeLessThan(perfBudget(50));
  }, 30_000);
});
