import { describe, expect, it } from "vitest";
import {
  ALL_SYNC_PRESETS,
  applyOverrideForStatus,
  buildSyncPlan,
  buildSyncReportData,
  computeSyncInputHash,
  getValidSyncActions,
  renderSyncReport,
  type SyncAction,
  type SyncPreset,
} from "../index";
import type { EntryStatus, FolderCompareResult, FolderEntry } from "@/types";

function makeEntry(
  relPath: string,
  status: EntryStatus,
  opts?: {
    isDir?: boolean;
    leftSize?: number | null;
    rightSize?: number | null;
    leftMod?: number | null;
    rightMod?: number | null;
    children?: FolderEntry[];
    isSymlink?: boolean;
    reasons?: string[];
  }
): FolderEntry {
  const isDir = opts?.isDir ?? status.startsWith("folder_");
  const hasLeft = status !== "right_only" && status !== "folder_right_only";
  const hasRight = status !== "left_only" && status !== "folder_left_only";
  const leftSize = opts?.leftSize !== undefined ? opts.leftSize : hasLeft && !isDir ? 100 : null;
  const rightSize = opts?.rightSize !== undefined ? opts.rightSize : hasRight && !isDir ? 200 : null;
  const leftMod = opts?.leftMod !== undefined ? opts.leftMod : hasLeft ? 1000 : null;
  const rightMod = opts?.rightMod !== undefined ? opts.rightMod : hasRight ? 2000 : null;
  return {
    name: relPath.split("/").pop() ?? relPath,
    relative_path: relPath,
    is_directory: isDir,
    status,
    left_size: leftSize,
    right_size: rightSize,
    left_modified: leftMod,
    right_modified: rightMod,
    ...(hasLeft
      ? {
          left: {
            size: leftSize ?? 0,
            mtimeMs: leftMod ?? 0,
            kind: opts?.isSymlink || status === "link" || status === "folder_link" ? "symlink" : isDir ? "dir" : "file",
          },
        }
      : {}),
    ...(hasRight
      ? {
          right: {
            size: rightSize ?? 0,
            mtimeMs: rightMod ?? 0,
            kind: opts?.isSymlink || status === "link" || status === "folder_link" ? "symlink" : isDir ? "dir" : "file",
          },
        }
      : {}),
    ...(opts?.reasons
      ? {
          detail: {
            method: "mtime",
            quick: { result: "different", reasons: opts.reasons },
          },
        }
      : {}),
    children: opts?.children ?? [],
  };
}

function makeResult(entries: FolderEntry[]): FolderCompareResult {
  return {
    entries,
    stats: {
      equal: 0,
      different: 0,
      left_only: 0,
      right_only: 0,
      folders_compared: 0,
    },
  };
}

describe("Sync preset action matrix (#22)", () => {
  const fileStatuses: EntryStatus[] = [
    "equal",
    "different",
    "left_only",
    "right_only",
    "left_newer",
    "right_newer",
    "unknown",
    "error",
    "link",
  ];

  const expectedMatrix: Record<SyncPreset, Record<string, { action: SyncAction; conflict: boolean }>> = {
    "update-left": {
      equal: { action: "leave", conflict: false },
      different: { action: "leave", conflict: true },
      left_only: { action: "leave", conflict: false },
      right_only: { action: "copy-rl", conflict: false },
      left_newer: { action: "leave", conflict: true },
      right_newer: { action: "copy-rl", conflict: false },
      unknown: { action: "leave", conflict: true },
      error: { action: "leave", conflict: true },
      link: { action: "leave", conflict: true },
    },
    "update-right": {
      equal: { action: "leave", conflict: false },
      different: { action: "leave", conflict: true },
      left_only: { action: "copy-lr", conflict: false },
      right_only: { action: "leave", conflict: false },
      left_newer: { action: "copy-lr", conflict: false },
      right_newer: { action: "leave", conflict: true },
      unknown: { action: "leave", conflict: true },
      error: { action: "leave", conflict: true },
      link: { action: "leave", conflict: true },
    },
    "update-both": {
      equal: { action: "leave", conflict: false },
      different: { action: "leave", conflict: true },
      left_only: { action: "copy-lr", conflict: false },
      right_only: { action: "copy-rl", conflict: false },
      left_newer: { action: "copy-lr", conflict: false },
      right_newer: { action: "copy-rl", conflict: false },
      unknown: { action: "leave", conflict: true },
      error: { action: "leave", conflict: true },
      link: { action: "leave", conflict: true },
    },
    "mirror-left": {
      equal: { action: "leave", conflict: false },
      different: { action: "copy-rl", conflict: false },
      left_only: { action: "delete-left", conflict: false },
      right_only: { action: "copy-rl", conflict: false },
      left_newer: { action: "copy-rl", conflict: false },
      right_newer: { action: "copy-rl", conflict: false },
      unknown: { action: "leave", conflict: true },
      error: { action: "leave", conflict: true },
      link: { action: "leave", conflict: true },
    },
    "mirror-right": {
      equal: { action: "leave", conflict: false },
      different: { action: "copy-lr", conflict: false },
      left_only: { action: "copy-lr", conflict: false },
      right_only: { action: "delete-right", conflict: false },
      left_newer: { action: "copy-lr", conflict: false },
      right_newer: { action: "copy-lr", conflict: false },
      unknown: { action: "leave", conflict: true },
      error: { action: "leave", conflict: true },
      link: { action: "leave", conflict: true },
    },
  };

  for (const presetMeta of ALL_SYNC_PRESETS) {
    it(`produces exact actions and conflicts for preset "${presetMeta.id}" across all file statuses`, () => {
      const entries = fileStatuses.map((s) => makeEntry(`${s}.txt`, s));
      const plan = buildSyncPlan(makeResult(entries), presetMeta.id);

      for (const s of fileStatuses) {
        const item = plan.items.find((i) => i.path === `${s}.txt`)!;
        expect(item, `${presetMeta.id}:${s}`).toBeDefined();
        expect(item.defaultAction, `${presetMeta.id}:${s} action`).toBe(expectedMatrix[presetMeta.id][s].action);
        expect(item.action).toBe(item.defaultAction);
        expect(item.conflict, `${presetMeta.id}:${s} conflict`).toBe(expectedMatrix[presetMeta.id][s].conflict);
      }
    });
  }

  it("handles empty directories according to syncEmptyDirs setting", () => {
    const entries = [
      makeEntry("empty-l", "folder_left_only", { isDir: true }),
      makeEntry("empty-r", "folder_right_only", { isDir: true }),
      makeEntry("nonempty-l", "folder_left_only", {
        isDir: true,
        children: [makeEntry("nonempty-l/a.txt", "left_only")],
      }),
    ];

    const withEmpty = buildSyncPlan(makeResult(entries), "update-both", new Map(), {
      syncEmptyDirs: true,
    });
    expect(withEmpty.items.find((i) => i.path === "empty-l")?.action).toBe("mkdir-right");
    expect(withEmpty.items.find((i) => i.path === "empty-r")?.action).toBe("mkdir-left");
    // Non-empty directory creation is implicit for child file copies
    expect(withEmpty.items.find((i) => i.path === "nonempty-l")?.action).toBe("leave");

    const withoutEmpty = buildSyncPlan(makeResult(entries), "update-both", new Map(), {
      syncEmptyDirs: false,
    });
    expect(withoutEmpty.items.find((i) => i.path === "empty-l")?.action).toBe("leave");
    expect(withoutEmpty.items.find((i) => i.path === "empty-r")?.action).toBe("leave");

    const mirrorLeftNoEmpty = buildSyncPlan(makeResult(entries), "mirror-left", new Map(), {
      syncEmptyDirs: false,
    });
    expect(mirrorLeftNoEmpty.items.find((i) => i.path === "empty-l")?.action).toBe("leave");
    expect(mirrorLeftNoEmpty.items.find((i) => i.path === "nonempty-l")?.action).toBe("leave");
    expect(mirrorLeftNoEmpty.items.find((i) => i.path === "nonempty-l/a.txt")?.action).toBe("delete-left");
  });

  it("handles update-both clock skew and 3-way snapshot base conflicts", () => {
    const skewEntry = makeEntry("skew.txt", "left_newer", {
      reasons: ["Clock skew detected: both sides appear newer"],
    });
    const skewPlan = buildSyncPlan(makeResult([skewEntry]), "update-both");
    expect(skewPlan.items[0].action).toBe("leave");
    expect(skewPlan.items[0].conflict).toBe(true);

    const baseChangedBoth = makeEntry("both.txt", "left_newer", {
      leftSize: 120,
      rightSize: 130,
      leftMod: 5000,
      rightMod: 4000,
    });
    const baseEntries = new Map([["both.txt", { size: 100, mtimeMs: 1000 }]]);
    const threeWayPlan = buildSyncPlan(makeResult([baseChangedBoth]), "update-both", new Map(), {
      baseEntries,
    });
    expect(threeWayPlan.items[0].action).toBe("leave");
    expect(threeWayPlan.items[0].conflict).toBe(true);
    expect(threeWayPlan.items[0].reason).toContain("base snapshot");
  });
});

describe("Overrides, counts, hash stability, and reports", () => {
  it("applies overrides, rejects invalid overrides, updates counts/bytes, and suppresses parent dir delete when child is kept", () => {
    const res = makeResult([
      makeEntry("conflict.txt", "different", { leftSize: 500, rightSize: 600 }),
      makeEntry("orphan.txt", "right_only", { rightSize: 250 }),
      makeEntry("old-dir", "folder_left_only", {
        isDir: true,
        children: [makeEntry("old-dir/keep.txt", "left_only", { leftSize: 50 })],
      }),
    ]);

    const basePlan = buildSyncPlan(res, "mirror-left");
    expect(basePlan.items.find((i) => i.path === "old-dir")?.action).toBe("delete-left");
    expect(basePlan.items.find((i) => i.path === "old-dir/keep.txt")?.action).toBe("delete-left");

    // Override child to leave + invalid copy-lr on right_only orphan + resolve conflict
    const overrides = new Map<string, SyncAction>([
      ["old-dir/keep.txt", "leave"],
      ["orphan.txt", "copy-lr"], // invalid for right_only!
      ["conflict.txt", "copy-lr"],
    ]);
    const overriddenPlan = buildSyncPlan(res, "mirror-left", overrides);

    // Invalid override ignored -> stays default copy-rl
    expect(overriddenPlan.items.find((i) => i.path === "orphan.txt")?.action).toBe("copy-rl");
    // Child kept -> parent dir delete suppressed automatically!
    expect(overriddenPlan.items.find((i) => i.path === "old-dir/keep.txt")?.action).toBe("leave");
    expect(overriddenPlan.items.find((i) => i.path === "old-dir")?.action).toBe("leave");
    // Overridden conflict
    const cItem = overriddenPlan.items.find((i) => i.path === "conflict.txt")!;
    expect(cItem.action).toBe("copy-lr");
    expect(cItem.overridden).toBe(true);
    expect(overriddenPlan.bytesToCopy).toBe(500 + 250);
    expect(overriddenPlan.counts["copy-lr"]).toBe(1);
    expect(overriddenPlan.counts["copy-rl"]).toBe(1);
    expect(overriddenPlan.counts.leave).toBe(2);
    expect(overriddenPlan.counts["delete-left"]).toBe(0);
  });

  it("validates getValidSyncActions and applyOverrideForStatus helper", () => {
    expect(getValidSyncActions({ kind: "file", status: "left-only" })).toEqual([
      "leave",
      "copy-lr",
      "delete-left",
    ]);
    expect(getValidSyncActions({ kind: "file", status: "right-only" })).toEqual([
      "leave",
      "copy-rl",
      "delete-right",
    ]);
    expect(getValidSyncActions({ kind: "dir", status: "folder-left-only" })).toEqual([
      "leave",
      "mkdir-right",
      "delete-left",
    ]);

    const res = makeResult([
      makeEntry("a.txt", "different", { leftSize: 10, rightSize: 20 }),
      makeEntry("b.txt", "different", { leftSize: 30, rightSize: 40 }),
      makeEntry("c.txt", "left_only", { leftSize: 50 }),
    ]);
    const plan = buildSyncPlan(res, "update-both");
    expect(plan.conflicts).toBe(2);

    const nextOverrides = applyOverrideForStatus(plan, "different", "copy-lr", new Map());
    const resolvedPlan = buildSyncPlan(res, "update-both", nextOverrides);
    expect(resolvedPlan.conflicts).toBe(0);
    expect(resolvedPlan.counts["copy-lr"]).toBe(3);
  });

  it("computes deterministic inputHash that changes whenever entries change", () => {
    const r1 = makeResult([makeEntry("a.txt", "left_only", { leftSize: 10, leftMod: 1000 })]);
    const r2 = makeResult([makeEntry("a.txt", "left_only", { leftSize: 10, leftMod: 1000 })]);
    const r3 = makeResult([makeEntry("a.txt", "left_only", { leftSize: 11, leftMod: 1000 })]);
    const r4 = makeResult([makeEntry("a.txt", "different", { leftSize: 10, leftMod: 1000 })]);

    expect(computeSyncInputHash(r1)).toBe(computeSyncInputHash(r2));
    expect(computeSyncInputHash(r1)).not.toBe(computeSyncInputHash(r3));
    expect(computeSyncInputHash(r1)).not.toBe(computeSyncInputHash(r4));
  });

  it("renders sync report in HTML, text, and JSON", () => {
    const res = makeResult([
      makeEntry("a.txt", "left_only", { leftSize: 12 }),
      makeEntry("c.txt", "different", { leftSize: 10, rightSize: 15 }),
    ]);
    const plan = buildSyncPlan(res, "update-right");
    const report = buildSyncReportData({
      plan,
      leftPath: "memory://left",
      rightPath: "memory://right",
    });

    const json = JSON.parse(renderSyncReport(report, "json")) as typeof report;
    expect(json.kind).toBe("sync-report");
    expect(json.preset).toBe("update-right");
    expect(json.unresolvedConflicts).toBe(1);

    const text = renderSyncReport(report, "text");
    expect(text).toContain("TwinCraft Sync Report");
    expect(text).toContain("a.txt");
    expect(text).toContain("Unresolved conflicts: 1");

    const html = renderSyncReport(report, "html");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("a.txt");
  });
});
