import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_FOLDER_CRITERIA,
  FolderMergeStalePlanError,
  FolderMergeUnresolvedError,
  UndoJournal,
  applyBulkMergeAction,
  applyMergeResolution,
  buildFolderMergeReportData,
  executeFolderMergePlan,
  filterMergeEntries,
  mergeFolderCriteria,
  renderFolderMergeReport,
  scanAndBuildFolderMergePlan,
  undoJournalBatch,
  type PersistedFolderMergeResolution,
} from "@/lib/folder";
import {
  DefaultProviderRegistry,
  MemoryProvider,
  joinFsPath,
  readPathText,
} from "@/lib/fs";
import { SnapshotProvider, captureSnapshotBlob } from "@/lib/snapshot";
import { perfBudget } from "@/test/perfBudget";

const enc = (s: string) => new TextEncoder().encode(s);

async function seedTree(
  provider: MemoryProvider,
  root: string,
  files: Record<string, { data: Uint8Array | string; mtimeMs?: number }>,
  emptyDirs: string[] = []
): Promise<void> {
  await provider.mkdir(root, { recursive: true });
  for (const dir of emptyDirs) {
    await provider.mkdir(joinFsPath(root, dir), { recursive: true });
  }
  for (const [rel, spec] of Object.entries(files)) {
    const full = joinFsPath(root, rel);
    const parent = full.slice(0, full.lastIndexOf("/"));
    await provider.mkdir(parent, { recursive: true });
    const bytes = typeof spec.data === "string" ? enc(spec.data) : spec.data;
    await provider.write(full, bytes);
    if (spec.mtimeMs !== undefined) {
      await provider.utimes(full, spec.mtimeMs);
    }
  }
}

describe("Three-way folder merge engine & executor (#23)", () => {
  let mem: MemoryProvider;
  let registry: DefaultProviderRegistry;

  const leftRoot = "memory://merge/left";
  const baseRoot = "memory://merge/base";
  const rightRoot = "memory://merge/right";
  const outRoot = "memory://merge/out";

  beforeEach(() => {
    mem = new MemoryProvider();
    registry = new DefaultProviderRegistry();
    registry.register(mem);
  });

  it("classifies every state in the 3-way merge matrix and auto-resolves safe items", async () => {
    const t0 = 1_700_000_000_000;
    const t1 = 1_700_000_010_000;
    const t2 = 1_700_000_020_000;

    await seedTree(mem, baseRoot, {
      "unchanged.txt": { data: "same\n", mtimeMs: t0 },
      "left-changed.txt": { data: "v1\n", mtimeMs: t0 },
      "right-changed.txt": { data: "v1\n", mtimeMs: t0 },
      "both-same.txt": { data: "v1\n", mtimeMs: t0 },
      "mergeable.txt": { data: "line1\nline2\nline3\nline4\nline5\n", mtimeMs: t0 },
      "conflict.txt": { data: "alpha\nbeta\ngamma\n", mtimeMs: t0 },
      "left-deleted.txt": { data: "gone-l\n", mtimeMs: t0 },
      "right-deleted.txt": { data: "gone-r\n", mtimeMs: t0 },
      "both-deleted.txt": { data: "gone-both\n", mtimeMs: t0 },
      "del-mod.txt": { data: "orig\n", mtimeMs: t0 },
      "binary-conflict.bin": { data: new Uint8Array([0, 1, 2, 3]), mtimeMs: t0 },
    });

    await seedTree(mem, leftRoot, {
      "unchanged.txt": { data: "same\n", mtimeMs: t0 },
      "left-changed.txt": { data: "v2-left\n", mtimeMs: t1 },
      "right-changed.txt": { data: "v1\n", mtimeMs: t0 },
      "both-same.txt": { data: "v2-both\n", mtimeMs: t1 },
      "mergeable.txt": { data: "line1-L\nline2\nline3\nline4\nline5\n", mtimeMs: t1 },
      "conflict.txt": { data: "alpha\nbeta-L\ngamma\n", mtimeMs: t1 },
      "right-deleted.txt": { data: "gone-r\n", mtimeMs: t0 },
      "del-mod.txt": { data: "modified-by-left\n", mtimeMs: t1 },
      "left-added.txt": { data: "new-l\n", mtimeMs: t1 },
      "both-added-same.txt": { data: "new-same\n", mtimeMs: t1 },
      "both-added-diff.txt": { data: "add-L\n", mtimeMs: t1 },
      "binary-conflict.bin": { data: new Uint8Array([0, 9, 2, 3]), mtimeMs: t1 },
    });

    await seedTree(mem, rightRoot, {
      "unchanged.txt": { data: "same\n", mtimeMs: t0 },
      "left-changed.txt": { data: "v1\n", mtimeMs: t0 },
      "right-changed.txt": { data: "v2-right\n", mtimeMs: t2 },
      "both-same.txt": { data: "v2-both\n", mtimeMs: t2 },
      "mergeable.txt": { data: "line1\nline2\nline3\nline4\nline5-R\n", mtimeMs: t2 },
      "conflict.txt": { data: "alpha\nbeta-R\ngamma\n", mtimeMs: t2 },
      "left-deleted.txt": { data: "gone-l\n", mtimeMs: t0 },
      "both-added-same.txt": { data: "new-same\n", mtimeMs: t2 },
      "both-added-diff.txt": { data: "add-R\n", mtimeMs: t2 },
      "right-added.txt": { data: "new-r\n", mtimeMs: t2 },
      "binary-conflict.bin": { data: new Uint8Array([0, 8, 2, 3]), mtimeMs: t2 },
    });

    const plan = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, {
      registry,
      criteria: mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
        content: "binary",
        contentWhen: "always",
        overrideQuick: true,
      }),
    });

    const byPath = new Map(plan.entries.map((e) => [e.path, e]));

    expect(byPath.get("unchanged.txt")?.state).toBe("unchanged");
    expect(byPath.get("unchanged.txt")?.resolution).toBe("take-base");

    expect(byPath.get("left-changed.txt")?.state).toBe("left-changed");
    expect(byPath.get("left-changed.txt")?.resolution).toBe("take-left");

    expect(byPath.get("right-changed.txt")?.state).toBe("right-changed");
    expect(byPath.get("right-changed.txt")?.resolution).toBe("take-right");

    expect(byPath.get("both-same.txt")?.state).toBe("both-same");
    expect(byPath.get("both-same.txt")?.resolution).toBe("take-left");

    expect(byPath.get("mergeable.txt")?.state).toBe("mergeable");
    expect(byPath.get("mergeable.txt")?.contentMergeable).toBe(true);
    expect(byPath.get("mergeable.txt")?.mergedText).toBe("line1-L\nline2\nline3\nline4\nline5-R\n");
    expect(byPath.get("mergeable.txt")?.resolution).toBe("unresolved");

    expect(byPath.get("conflict.txt")?.state).toBe("conflict");
    expect(byPath.get("conflict.txt")?.contentMergeable).toBe(true);
    expect(byPath.get("conflict.txt")?.resolution).toBe("unresolved");

    expect(byPath.get("left-deleted.txt")?.state).toBe("left-deleted");
    expect(byPath.get("left-deleted.txt")?.resolution).toBe("delete");

    expect(byPath.get("right-deleted.txt")?.state).toBe("right-deleted");
    expect(byPath.get("right-deleted.txt")?.resolution).toBe("delete");

    expect(byPath.get("both-deleted.txt")?.state).toBe("both-deleted");
    expect(byPath.get("both-deleted.txt")?.resolution).toBe("delete");

    expect(byPath.get("del-mod.txt")?.state).toBe("delete-modify");
    expect(byPath.get("del-mod.txt")?.resolution).toBe("unresolved");

    expect(byPath.get("left-added.txt")?.state).toBe("left-added");
    expect(byPath.get("left-added.txt")?.resolution).toBe("take-left");

    expect(byPath.get("right-added.txt")?.state).toBe("right-added");
    expect(byPath.get("right-added.txt")?.resolution).toBe("take-right");

    expect(byPath.get("both-added-same.txt")?.state).toBe("both-added");
    expect(byPath.get("both-added-same.txt")?.resolution).toBe("take-left");

    expect(byPath.get("both-added-diff.txt")?.state).toBe("conflict");
    expect(byPath.get("both-added-diff.txt")?.resolution).toBe("unresolved");

    expect(byPath.get("binary-conflict.bin")?.state).toBe("conflict");
    expect(byPath.get("binary-conflict.bin")?.contentMergeable).toBe(false);
    expect(byPath.get("binary-conflict.bin")?.resolution).toBe("unresolved");

    // Auto-merge safe resolves mergeable.txt cleanly
    const autoPlan = applyBulkMergeAction(plan, "auto-merge-safe");
    expect(autoPlan.entries.find((e) => e.path === "mergeable.txt")?.resolution).toBe("merge-content");
    expect(autoPlan.unresolvedCount).toBe(4);
  });

  it("uses criteria rules so whitespace-only changes can classify as unchanged", async () => {
    await seedTree(mem, baseRoot, { "code.ts": { data: "const  x = 1;\n", mtimeMs: 1000 } });
    await seedTree(mem, leftRoot, { "code.ts": { data: "const x = 1;\n", mtimeMs: 2000 } });
    await seedTree(mem, rightRoot, { "code.ts": { data: "const  x = 1;\n", mtimeMs: 1000 } });

    const criteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      content: "rules",
      contentWhen: "always",
      overrideQuick: true,
    });
    const plan = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, {
      registry,
      criteria,
      rules: { whitespace: "ignore-all" },
    });

    expect(plan.entries[0]?.state).toBe("unchanged");
    expect(plan.entries[0]?.resolution).toBe("take-base");
  });

  it("handles file/dir type conflicts by blocking descendants and supports directory rollups", async () => {
    await seedTree(mem, baseRoot, {
      "tc/child.txt": { data: "in-dir\n" },
      "sub/ok-left.txt": { data: "b\n" },
      "sub/ok-right.txt": { data: "b\n" },
      "sub/conf.txt": { data: "b\n" },
    });
    await seedTree(mem, leftRoot, {
      "tc": { data: "now-a-file\n" },
      "sub/ok-left.txt": { data: "l\n" },
      "sub/ok-right.txt": { data: "b\n" },
      "sub/conf.txt": { data: "l\n" },
    });
    await seedTree(mem, rightRoot, {
      "tc/child.txt": { data: "in-dir-right\n" },
      "sub/ok-left.txt": { data: "b\n" },
      "sub/ok-right.txt": { data: "r\n" },
      "sub/conf.txt": { data: "r\n" },
    });

    const plan = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, { registry });
    const byPath = new Map(plan.entries.map((e) => [e.path, e]));

    expect(byPath.get("tc")?.state).toBe("type-conflict");
    expect(byPath.get("tc/child.txt")).toBeUndefined();
    expect(byPath.get("sub")?.state).toBe("conflict");

    // Resolving sub/conf.txt rolls directory `sub` up to `mergeable`
    const resolved = applyMergeResolution(plan, "sub/conf.txt", "take-left");
    expect(resolved.entries.find((e) => e.path === "sub")?.state).toBe("mergeable");
  });

  it("respects includeEmptyDirs setting", async () => {
    await seedTree(mem, baseRoot, {}, ["empty-both"]);
    await seedTree(mem, leftRoot, {}, ["empty-both", "empty-left"]);
    await seedTree(mem, rightRoot, {}, ["empty-both"]);

    const withEmpty = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, {
      registry,
      includeEmptyDirs: true,
    });
    expect(withEmpty.entries.some((e) => e.path === "empty-left" && e.state === "left-added")).toBe(
      true
    );

    const withoutEmpty = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, {
      registry,
      includeEmptyDirs: false,
    });
    expect(withoutEmpty.entries.some((e) => e.path === "empty-left")).toBe(false);
  });

  it("writes separate output cleanly via #20 staging without mutating inputs and supports Undo", async () => {
    await seedTree(mem, baseRoot, {
      "keep.txt": { data: "base-keep\n" },
      "edit.txt": { data: "a\nb\nc\n" },
      "del.txt": { data: "delete-me\n" },
    });
    await seedTree(mem, leftRoot, {
      "keep.txt": { data: "base-keep\n" },
      "edit.txt": { data: "a-left\nb\nc\n" },
      "added-l.txt": { data: "left-only\n" },
    });
    await seedTree(mem, rightRoot, {
      "keep.txt": { data: "base-keep\n" },
      "edit.txt": { data: "a\nb\nc-right\n" },
      "del.txt": { data: "delete-me\n" },
      "added-r.txt": { data: "right-only\n" },
    });
    await seedTree(mem, outRoot, {
      "extra-existing.txt": { data: "untouched-extra\n" },
    });

    const scanned = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, {
      registry,
      autoResolveMergeable: true,
    });
    expect(scanned.unresolvedCount).toBe(0);

    const journal = new UndoJournal();
    const res = await executeFolderMergePlan(scanned, leftRoot, baseRoot, rightRoot, {
      outputMode: "separate",
      outputRoot: outRoot,
      confirmPreviewed: true,
      registry,
      journal,
    });

    expect(res.staged).toBe(true);
    expect(res.executed.failed).toBe(0);
    expect(await readPathText(joinFsPath(outRoot, "keep.txt"), undefined, registry)).toBe("base-keep\n");
    expect(await readPathText(joinFsPath(outRoot, "edit.txt"), undefined, registry)).toBe("a-left\nb\nc-right\n");
    expect(await readPathText(joinFsPath(outRoot, "added-l.txt"), undefined, registry)).toBe("left-only\n");
    expect(await readPathText(joinFsPath(outRoot, "added-r.txt"), undefined, registry)).toBe("right-only\n");
    // Unrelated output file preserved when mirrorOutput is false
    expect(await readPathText(joinFsPath(outRoot, "extra-existing.txt"), undefined, registry)).toBe(
      "untouched-extra\n"
    );
    // Input folders untouched
    expect(await readPathText(joinFsPath(baseRoot, "del.txt"), undefined, registry)).toBe("delete-me\n");
    expect(await readPathText(joinFsPath(rightRoot, "del.txt"), undefined, registry)).toBe("delete-me\n");

    // Undo reverses the entire merge batch
    expect(journal.canUndo()).toBe(true);
    const undone = await undoJournalBatch(journal, {
      roots: [leftRoot, baseRoot, rightRoot, outRoot],
      caseSensitive: false,
      registry,
    });
    expect(undone?.completed).toBe(true);
    await expect(mem.stat(joinFsPath(outRoot, "added-l.txt"))).rejects.toThrow();
    expect(await readPathText(joinFsPath(outRoot, "extra-existing.txt"), undefined, registry)).toBe(
      "untouched-extra\n"
    );
  });

  it("blocks unresolved conflicts by default and writes conflict markers when writeWithConflicts is true", async () => {
    await seedTree(mem, baseRoot, {
      "c.txt": { data: "head\nmiddle\ntail\n" },
      "b.bin": { data: new Uint8Array([0, 1, 2]) },
    });
    await seedTree(mem, leftRoot, {
      "c.txt": { data: "head\nmiddle-L\ntail\n" },
      "b.bin": { data: new Uint8Array([0, 2, 2]) },
    });
    await seedTree(mem, rightRoot, {
      "c.txt": { data: "head\nmiddle-R\ntail\n" },
      "b.bin": { data: new Uint8Array([0, 3, 2]) },
    });

    const plan = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, { registry });
    expect(plan.unresolvedCount).toBe(2);

    await expect(
      executeFolderMergePlan(plan, leftRoot, baseRoot, rightRoot, {
        outputMode: "separate",
        outputRoot: outRoot,
        confirmPreviewed: true,
        registry,
      })
    ).rejects.toThrow(FolderMergeUnresolvedError);

    const res = await executeFolderMergePlan(plan, leftRoot, baseRoot, rightRoot, {
      outputMode: "separate",
      outputRoot: outRoot,
      confirmPreviewed: true,
      writeWithConflicts: true,
      writeConflictManifest: true,
      registry,
    });

    expect(res.executed.conflictMarkers).toBe(1);
    expect(res.skippedConflicts).toHaveLength(1);
    expect(res.skippedConflicts[0].path).toBe("b.bin");

    const mergedWithMarkers = await readPathText(joinFsPath(outRoot, "c.txt"), undefined, registry);
    expect(mergedWithMarkers).toContain("<<<<<<< LEFT");
    expect(mergedWithMarkers).toContain("middle-L");
    expect(mergedWithMarkers).toContain("=======");
    expect(mergedWithMarkers).toContain("middle-R");
    expect(mergedWithMarkers).toContain(">>>>>>> RIGHT");

    const manifest = JSON.parse(
      await readPathText(joinFsPath(outRoot, ".twincraft-conflicts.json"), undefined, registry)
    );
    expect(manifest.conflicts).toHaveLength(2);
  });

  it("validates security & safety: locked, overlapping separate output, read-only output, stale plan, in-place backup", async () => {
    await seedTree(mem, baseRoot, { "a.txt": { data: "base\n" }, "b.txt": { data: "b\n" } });
    await seedTree(mem, leftRoot, { "a.txt": { data: "left\n" }, "b.txt": { data: "b\n" } });
    await seedTree(mem, rightRoot, { "a.txt": { data: "base\n" }, "b.txt": { data: "b-right\n" } });

    const plan = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, { registry });

    // Locked session blocked
    await expect(
      executeFolderMergePlan(plan, leftRoot, baseRoot, rightRoot, {
        outputMode: "separate",
        outputRoot: outRoot,
        confirmPreviewed: true,
        locked: true,
        registry,
      })
    ).rejects.toThrow(/locked/i);

    // Separate output inside input blocked
    await expect(
      executeFolderMergePlan(plan, leftRoot, baseRoot, rightRoot, {
        outputMode: "separate",
        outputRoot: joinFsPath(leftRoot, "nested"),
        confirmPreviewed: true,
        registry,
      })
    ).rejects.toThrow(/cannot overlap/i);

    // Base as output blocked
    await expect(
      executeFolderMergePlan(plan, leftRoot, baseRoot, rightRoot, {
        outputMode: "separate",
        outputRoot: baseRoot,
        confirmPreviewed: true,
        registry,
      })
    ).rejects.toThrow(/Base folder/i);

    // Read-only snapshot provider cannot be output
    const snap = await captureSnapshotBlob(baseRoot, {
      includeCrc32: true,
      followSymlinks: false,
      includeEmptyDirs: false,
      registry,
    });
    const snapProvider = new SnapshotProvider();
    const snapRoot = snapProvider.mount(snap.bytes);
    registry.register(snapProvider);
    await expect(
      executeFolderMergePlan(plan, leftRoot, baseRoot, rightRoot, {
        outputMode: "separate",
        outputRoot: snapRoot,
        confirmPreviewed: true,
        registry,
      })
    ).rejects.toThrow(/read-only/i);

    // Stale plan detection
    await mem.write(joinFsPath(leftRoot, "a.txt"), enc("changed-later\n"));
    const fresh = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, { registry });
    await expect(
      executeFolderMergePlan(plan, leftRoot, baseRoot, rightRoot, {
        outputMode: "separate",
        outputRoot: outRoot,
        confirmPreviewed: true,
        currentPlan: fresh,
        registry,
      })
    ).rejects.toThrow(FolderMergeStalePlanError);

    // In-place merge into left requires confirmInPlace and creates a backup snapshot
    await expect(
      executeFolderMergePlan(fresh, leftRoot, baseRoot, rightRoot, {
        outputMode: "left",
        confirmPreviewed: true,
        registry,
      })
    ).rejects.toThrow(/in-place/i);

    const inPlaceRes = await executeFolderMergePlan(fresh, leftRoot, baseRoot, rightRoot, {
      outputMode: "left",
      confirmPreviewed: true,
      confirmInPlace: true,
      registry,
    });
    expect(inPlaceRes.backupSnapshot?.bytes.byteLength).toBeGreaterThan(0);
    expect(await readPathText(joinFsPath(leftRoot, "b.txt"), undefined, registry)).toBe("b-right\n");
  });

  it("preserves manual resolutions across re-scan when identityHash matches and resets on content change", async () => {
    await seedTree(mem, baseRoot, { "x.txt": { data: "base\n", mtimeMs: 1000 } });
    await seedTree(mem, leftRoot, { "x.txt": { data: "left\n", mtimeMs: 2000 } });
    await seedTree(mem, rightRoot, { "x.txt": { data: "right\n", mtimeMs: 3000 } });

    const plan1 = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, { registry });
    const resolved = applyMergeResolution(plan1, "x.txt", "take-right");
    const entry = resolved.entries.find((e) => e.path === "x.txt")!;

    const persisted = new Map<string, PersistedFolderMergeResolution>([
      ["x.txt", { resolution: entry.resolution, identityHash: entry.identityHash }],
    ]);

    // Re-scan unchanged -> resolution survives
    const plan2 = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, {
      registry,
      persistedResolutions: persisted,
    });
    expect(plan2.entries.find((e) => e.path === "x.txt")?.resolution).toBe("take-right");

    // Mutate file on right -> identityHash changes -> resolution resets to unresolved
    await mem.write(joinFsPath(rightRoot, "x.txt"), enc("right-v2-longer\n"));
    const plan3 = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, {
      registry,
      persistedResolutions: persisted,
    });
    expect(plan3.entries.find((e) => e.path === "x.txt")?.resolution).toBe("unresolved");
  });

  it("filters entries and renders HTML/Text/JSON reports", async () => {
    await seedTree(mem, baseRoot, {
      "u.txt": { data: "u\n" },
      "l.txt": { data: "b\n" },
      "r.txt": { data: "b\n" },
    });
    await seedTree(mem, leftRoot, {
      "u.txt": { data: "u\n" },
      "l.txt": { data: "l\n" },
      "r.txt": { data: "b\n" },
    });
    await seedTree(mem, rightRoot, {
      "u.txt": { data: "u\n" },
      "l.txt": { data: "b\n" },
      "r.txt": { data: "r\n" },
    });

    const plan = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, { registry });
    expect(filterMergeEntries(plan.entries, "left-changes").map((e) => e.path)).toEqual(["l.txt"]);
    expect(filterMergeEntries(plan.entries, "right-changes").map((e) => e.path)).toEqual(["r.txt"]);
    expect(filterMergeEntries(plan.entries, "unchanged").map((e) => e.path)).toEqual(["u.txt"]);

    const reportData = buildFolderMergeReportData({
      plan,
      leftRoot,
      baseRoot,
      rightRoot,
      outputRoot: outRoot,
      outputMode: "separate",
    });
    expect(renderFolderMergeReport(reportData, "json")).toContain("folder-merge-report");
    expect(renderFolderMergeReport(reportData, "text")).toContain("TwinCraft Three-Way Folder Merge Report");
    expect(renderFolderMergeReport(reportData, "html")).toContain("<table>");
  });

  it("scans and classifies 10,000-entry trees within performance budget", async () => {
    const baseFiles: Record<string, { data: Uint8Array; mtimeMs: number }> = {};
    const leftFiles: Record<string, { data: Uint8Array; mtimeMs: number }> = {};
    const rightFiles: Record<string, { data: Uint8Array; mtimeMs: number }> = {};
    const payload = enc("same");
    const changed = enc("changed-side");

    for (let i = 0; i < 10_000; i++) {
      const dir = `dir-${Math.floor(i / 100)}`;
      const name = `${dir}/file-${i}.txt`;
      baseFiles[name] = { data: payload, mtimeMs: 1_700_000_000_000 };
      leftFiles[name] = {
        data: i % 20 === 0 ? changed : payload,
        mtimeMs: i % 20 === 0 ? 1_700_000_010_000 : 1_700_000_000_000,
      };
      rightFiles[name] = {
        data: i % 30 === 0 ? changed : payload,
        mtimeMs: i % 30 === 0 ? 1_700_000_020_000 : 1_700_000_000_000,
      };
    }

    await seedTree(mem, baseRoot, baseFiles);
    await seedTree(mem, leftRoot, leftFiles);
    await seedTree(mem, rightRoot, rightFiles);

    const t0 = performance.now();
    const plan = await scanAndBuildFolderMergePlan(leftRoot, baseRoot, rightRoot, { registry });
    const elapsedMs = performance.now() - t0;

    expect(plan.actionableCount).toBe(10_000);
    // 10k-entry tree scan+plan should complete well under 5s (typically < 1s)
    expect(elapsedMs).toBeLessThan(perfBudget(5000));
    console.info(`[bench] 10,000-entry 3-way folder merge scan+plan: ${elapsedMs.toFixed(1)} ms`);
  });
});
