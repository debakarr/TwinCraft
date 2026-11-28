import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDesktopFsHandler } from "../../../../electron/fsIpc.mjs";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import {
  DEFAULT_FOLDER_CRITERIA,
  TWINCRAFT_TEMP_PREFIX,
  TWINCRAFT_TRASH_DIR,
  UndoJournal,
  undoJournalBatch,
} from "@/lib/folder";
import {
  DefaultProviderRegistry,
  DesktopFsProvider,
  FsError,
  MemoryProvider,
  readStreamText,
  type DesktopFsBridge,
  type FsIpcRequest,
  type FsIpcResponse,
} from "@/lib/fs";
import { SessionLockedError } from "@/lib/sessions/lock";
import {
  SyncStalePlanError,
  buildSyncPlan,
  executeSyncPlan,
  verifySyncItems,
} from "../index";

describe("Sync execution, safety, verification, failure injection, and undo (#22)", () => {
  let mem: MemoryProvider;
  let registry: DefaultProviderRegistry;

  beforeEach(() => {
    mem = new MemoryProvider({ id: "memory", caseSensitive: true });
    registry = new DefaultProviderRegistry();
    registry.register(mem);
  });

  it("runs all 5 presets accurately on MemoryProvider with nested and empty dirs", async () => {
    const seed = async () => {
      mem = new MemoryProvider({ id: "memory", caseSensitive: true });
      registry = new DefaultProviderRegistry();
      registry.register(mem);
      await mem.mkdir("memory://l/sub", { recursive: true });
      await mem.mkdir("memory://l/empty-l", { recursive: true });
      await mem.mkdir("memory://r/sub", { recursive: true });
      await mem.mkdir("memory://r/empty-r", { recursive: true });

      await mem.write("memory://l/same.txt", new TextEncoder().encode("same"));
      await mem.write("memory://r/same.txt", new TextEncoder().encode("same"));
      await mem.utimes("memory://l/same.txt", 1000);
      await mem.utimes("memory://r/same.txt", 1000);

      await mem.write("memory://l/l-newer.txt", new TextEncoder().encode("L-NEW"));
      await mem.write("memory://r/l-newer.txt", new TextEncoder().encode("R-OLD"));
      await mem.utimes("memory://l/l-newer.txt", 9000);
      await mem.utimes("memory://r/l-newer.txt", 1000);

      await mem.write("memory://l/r-newer.txt", new TextEncoder().encode("L-OLD"));
      await mem.write("memory://r/r-newer.txt", new TextEncoder().encode("R-NEW"));
      await mem.utimes("memory://l/r-newer.txt", 1000);
      await mem.utimes("memory://r/r-newer.txt", 9000);

      await mem.write("memory://l/sub/only-l.txt", new TextEncoder().encode("only-l"));
      await mem.write("memory://r/sub/only-r.txt", new TextEncoder().encode("only-r"));

      await mem.write("memory://l/tie.txt", new TextEncoder().encode("tie-l"));
      await mem.write("memory://r/tie.txt", new TextEncoder().encode("tie-r-diff"));
      await mem.utimes("memory://l/tie.txt", 5000);
      await mem.utimes("memory://r/tie.txt", 5000);
    };

    const criteriaOpts = { ...defaultFolderOptions, criteria: DEFAULT_FOLDER_CRITERIA };

    // 1. update-both
    await seed();
    let cmp = await compareFolders("memory://l", "memory://r", criteriaOpts, { registry });
    let plan = buildSyncPlan(cmp, "update-both");
    let exec = await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry,
      criteria: DEFAULT_FOLDER_CRITERIA,
      confirmPreviewed: true,
    });
    expect(exec.executed.copied).toBe(4);
    expect(exec.executed.mkdir).toBe(2);
    expect(exec.executed.deleted).toBe(0);
    expect(exec.unresolvedConflicts).toHaveLength(1); // tie.txt
    expect(await readStreamText(await mem.read("memory://r/l-newer.txt"))).toBe("L-NEW");
    expect(await readStreamText(await mem.read("memory://l/r-newer.txt"))).toBe("R-NEW");
    expect(await readStreamText(await mem.read("memory://r/sub/only-l.txt"))).toBe("only-l");
    expect(await readStreamText(await mem.read("memory://l/sub/only-r.txt"))).toBe("only-r");
    // Tie conflict untouched
    expect(await readStreamText(await mem.read("memory://l/tie.txt"))).toBe("tie-l");
    expect(await readStreamText(await mem.read("memory://r/tie.txt"))).toBe("tie-r-diff");
    expect((await mem.stat("memory://r/empty-l")).kind).toBe("dir");
    expect((await mem.stat("memory://l/empty-r")).kind).toBe("dir");

    // 2. mirror-right
    await seed();
    cmp = await compareFolders("memory://l", "memory://r", criteriaOpts, { registry });
    plan = buildSyncPlan(cmp, "mirror-right");
    exec = await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry,
      criteria: DEFAULT_FOLDER_CRITERIA,
      confirmPreviewed: true,
    });
    expect(exec.executed.copied).toBe(4); // l-newer, r-newer, only-l, tie
    expect(exec.executed.deleted).toBe(2); // only-r, empty-r
    expect(exec.executed.mkdir).toBe(1); // empty-l
    await expect(mem.stat("memory://r/sub/only-r.txt")).rejects.toThrow();
    await expect(mem.stat("memory://r/empty-r")).rejects.toThrow();
    expect(await readStreamText(await mem.read("memory://r/tie.txt"))).toBe("tie-l");

    // 3. mirror-left
    await seed();
    cmp = await compareFolders("memory://l", "memory://r", criteriaOpts, { registry });
    plan = buildSyncPlan(cmp, "mirror-left");
    exec = await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry,
      criteria: DEFAULT_FOLDER_CRITERIA,
      confirmPreviewed: true,
    });
    expect(exec.executed.copied).toBe(4);
    expect(exec.executed.deleted).toBe(2); // only-l, empty-l
    await expect(mem.stat("memory://l/sub/only-l.txt")).rejects.toThrow();
    expect(await readStreamText(await mem.read("memory://l/tie.txt"))).toBe("tie-r-diff");

    // 4. update-right
    await seed();
    cmp = await compareFolders("memory://l", "memory://r", criteriaOpts, { registry });
    plan = buildSyncPlan(cmp, "update-right");
    exec = await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry,
      criteria: DEFAULT_FOLDER_CRITERIA,
      confirmPreviewed: true,
    });
    expect(exec.executed.copied).toBe(2); // l-newer, only-l
    expect(exec.executed.deleted).toBe(0);
    expect(exec.unresolvedConflicts).toHaveLength(2); // r-newer, tie
    expect(await readStreamText(await mem.read("memory://r/l-newer.txt"))).toBe("L-NEW");
    expect(await readStreamText(await mem.read("memory://r/r-newer.txt"))).toBe("R-NEW");

    // 5. update-left
    await seed();
    cmp = await compareFolders("memory://l", "memory://r", criteriaOpts, { registry });
    plan = buildSyncPlan(cmp, "update-left");
    exec = await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry,
      criteria: DEFAULT_FOLDER_CRITERIA,
      confirmPreviewed: true,
    });
    expect(exec.executed.copied).toBe(2); // r-newer, only-r
    expect(exec.executed.deleted).toBe(0);
    expect(exec.unresolvedConflicts).toHaveLength(2); // l-newer, tie
    expect(await readStreamText(await mem.read("memory://l/r-newer.txt"))).toBe("R-NEW");
    expect(await readStreamText(await mem.read("memory://l/l-newer.txt"))).toBe("L-NEW");
  });

  it("enforces session lock, preview confirmation, permanent delete guard, and stale-plan rejection", async () => {
    await mem.mkdir("memory://l", { recursive: true });
    await mem.mkdir("memory://r", { recursive: true });
    await mem.write("memory://l/a.txt", new TextEncoder().encode("left"));
    await mem.write("memory://r/orphan.txt", new TextEncoder().encode("orphan"));

    const cmp = await compareFolders("memory://l", "memory://r", defaultFolderOptions, { registry });
    const plan = buildSyncPlan(cmp, "mirror-right");

    // Lock guard
    await expect(
      executeSyncPlan(plan, "memory://l", "memory://r", {
        registry,
        locked: true,
        confirmPreviewed: true,
      })
    ).rejects.toBeInstanceOf(SessionLockedError);

    // Preview confirmation guard
    await expect(
      executeSyncPlan(plan, "memory://l", "memory://r", {
        registry,
        confirmPreviewed: false,
      })
    ).rejects.toBeInstanceOf(FsError);

    // Permanent delete guard
    await expect(
      executeSyncPlan(plan, "memory://l", "memory://r", {
        registry,
        confirmPreviewed: true,
        toTrash: false,
        confirmPermanentDelete: false,
      })
    ).rejects.toBeInstanceOf(FsError);

    // Stale plan via currentResult mismatch
    await mem.write("memory://l/extra.txt", new TextEncoder().encode("new"));
    const cmp2 = await compareFolders("memory://l", "memory://r", defaultFolderOptions, { registry });
    await expect(
      executeSyncPlan(plan, "memory://l", "memory://r", {
        registry,
        confirmPreviewed: true,
        currentResult: cmp2,
      })
    ).rejects.toBeInstanceOf(SyncStalePlanError);

    // Stale plan via on-disk modification without re-scanning
    await mem.write("memory://l/a.txt", new TextEncoder().encode("changed-on-disk"));
    await expect(
      executeSyncPlan(plan, "memory://l", "memory://r", {
        registry,
        confirmPreviewed: true,
      })
    ).rejects.toBeInstanceOf(SyncStalePlanError);
  });

  it("dry-run leaves disk untouched and predicts remaining conflicts", async () => {
    await mem.mkdir("memory://l", { recursive: true });
    await mem.mkdir("memory://r", { recursive: true });
    await mem.write("memory://l/new.txt", new TextEncoder().encode("hello"));
    await mem.write("memory://l/tie.txt", new TextEncoder().encode("a"));
    await mem.write("memory://r/tie.txt", new TextEncoder().encode("bb"));
    await mem.utimes("memory://l/tie.txt", 3000);
    await mem.utimes("memory://r/tie.txt", 3000);

    const cmp = await compareFolders("memory://l", "memory://r", defaultFolderOptions, { registry });
    const plan = buildSyncPlan(cmp, "update-right");
    const dry = await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry,
      dryRun: true,
    });

    expect(dry.dryRun).toBe(true);
    expect(dry.executed.copied).toBe(1);
    expect(dry.bytesTransferred).toBe(5);
    expect(dry.verification?.remainingDifferences).toHaveLength(1);
    await expect(mem.stat("memory://r/new.txt")).rejects.toThrow();
  });

  it("never deletes orphans when a copy fails mid-batch, and undo restores completed copies", async () => {
    await mem.mkdir("memory://l", { recursive: true });
    await mem.mkdir("memory://r", { recursive: true });
    await mem.write("memory://l/ok.txt", new TextEncoder().encode("good"));
    await mem.write("memory://l/fail.txt", new TextEncoder().encode("boom"));
    await mem.write("memory://r/fail.txt", new TextEncoder().encode("original-right"));
    await mem.write("memory://r/orphan.txt", new TextEncoder().encode("must-survive"));
    await mem.utimes("memory://l/fail.txt", 9000);
    await mem.utimes("memory://r/fail.txt", 1000);

    const cmp = await compareFolders("memory://l", "memory://r", defaultFolderOptions, { registry });
    const plan = buildSyncPlan(cmp, "mirror-right");

    // Inject read/write failure on fail.txt
    mem.addFault({ op: "read", match: "l/fail.txt", errorCode: "EACCES", message: "Permission denied" });

    const journal = new UndoJournal();
    const exec = await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry,
      confirmPreviewed: true,
      journal,
      concurrency: 1,
      verify: false,
    });

    expect(exec.executed.copied).toBe(1);
    expect(exec.failedItems.length).toBe(1);
    expect(exec.failedItems[0].item.path).toBe("fail.txt");
    // CRITICAL: orphan.txt was NOT deleted because fail.txt failed!
    expect(await readStreamText(await mem.read("memory://r/orphan.txt"))).toBe("must-survive");
    // Existing r/fail.txt kept untouched!
    expect(await readStreamText(await mem.read("memory://r/fail.txt"))).toBe("original-right");

    // Undo reverses ok.txt
    mem.clearFaults();
    await undoJournalBatch(journal, {
      roots: ["memory://l", "memory://r"],
      registry,
    });
    await expect(mem.stat("memory://r/ok.txt")).rejects.toThrow();
  });

  it("handles case-insensitive collisions without creating duplicate siblings", async () => {
    const ciMem = new MemoryProvider({ id: "memory", caseSensitive: false });
    const ciReg = new DefaultProviderRegistry();
    ciReg.register(ciMem);

    await ciMem.mkdir("memory://l", { recursive: true });
    await ciMem.mkdir("memory://r", { recursive: true });
    await ciMem.write("memory://l/Readme.md", new TextEncoder().encode("updated"));
    await ciMem.write("memory://r/README.md", new TextEncoder().encode("stale"));

    const cmp = await compareFolders(
      "memory://l",
      "memory://r",
      { ...defaultFolderOptions, respect_case: false },
      { registry: ciReg }
    );
    const plan = buildSyncPlan(cmp, "mirror-right");
    const exec = await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry: ciReg,
      caseSensitive: false,
      confirmPreviewed: true,
    });

    expect(exec.executed.copied).toBe(1);
    const rChildren = (await ciMem.list("memory://r")).filter((c) => c.name !== TWINCRAFT_TRASH_DIR);
    expect(rChildren.map((c) => c.name)).toEqual(["README.md"]);
    expect(await readStreamText(await ciMem.read("memory://r/README.md"))).toBe("updated");
  });

  it("post-sync verification catches silent provider write mismatch", async () => {
    await mem.mkdir("memory://l", { recursive: true });
    await mem.mkdir("memory://r", { recursive: true });
    await mem.write("memory://l/a.txt", new TextEncoder().encode("expected"));

    const cmp = await compareFolders("memory://l", "memory://r", defaultFolderOptions, { registry });
    const plan = buildSyncPlan(cmp, "update-right");
    await executeSyncPlan(plan, "memory://l", "memory://r", {
      registry,
      confirmPreviewed: true,
      verify: false,
    });

    // Simulate external tamper / silent write corruption after sync
    await mem.write("memory://r/a.txt", new TextEncoder().encode("corrupted!!"));
    const verify = await verifySyncItems(plan, "memory://l", "memory://r", { registry });
    expect(verify.checked).toBe(1);
    expect(verify.matched).toBe(0);
    expect(verify.remainingDifferences).toHaveLength(1);
    expect(verify.remainingDifferences[0].path).toBe("a.txt");
  });
});

describe("Sync real desktop filesystem integration & undo (#22)", () => {
  let baseTmp: string;
  let leftDir: string;
  let rightDir: string;
  let handler: ReturnType<typeof createDesktopFsHandler>;
  let provider: DesktopFsProvider;
  let reg: DefaultProviderRegistry;
  let leftRoot: string;
  let rightRoot: string;

  beforeEach(async () => {
    baseTmp = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-sync-int-"));
    leftDir = path.join(baseTmp, "left");
    rightDir = path.join(baseTmp, "right");
    await fsp.mkdir(leftDir, { recursive: true });
    await fsp.mkdir(rightDir, { recursive: true });

    handler = createDesktopFsHandler();
    const leftPick = await handler.registerRoot(leftDir, "dir");
    const rightPick = await handler.registerRoot(rightDir, "dir");
    const bridge: DesktopFsBridge = {
      pickFile: async () => null,
      pickFolder: async () => leftPick,
      request: async <T = unknown>(req: FsIpcRequest) =>
        (await handler.handleRequest(req as unknown as Record<string, unknown>)) as FsIpcResponse<T>,
    };
    provider = new DesktopFsProvider({ bridge });
    leftRoot = provider.registerPick(leftPick);
    rightRoot = provider.registerPick(rightPick);
    reg = new DefaultProviderRegistry();
    reg.register(provider);
  });

  afterEach(async () => {
    await handler.dispose();
    await fsp.rm(baseTmp, { recursive: true, force: true });
  });

  it("syncs real disk tree (copies, overwrites, deletes to trash, mkdir) and undoes the entire batch cleanly", async () => {
    await fsp.mkdir(path.join(leftDir, "sub"), { recursive: true });
    await fsp.mkdir(path.join(leftDir, "empty-new"), { recursive: true });
    await fsp.writeFile(path.join(leftDir, "sub", "added.txt"), "added-content");
    await fsp.writeFile(path.join(leftDir, "shared.txt"), "new-left-version");
    await fsp.writeFile(path.join(rightDir, "shared.txt"), "old-right-version");
    await fsp.writeFile(path.join(rightDir, "stale.txt"), "delete-me");

    const cmp = await compareFolders(leftRoot, rightRoot, defaultFolderOptions, { registry: reg });
    const plan = buildSyncPlan(cmp, "mirror-right");
    const journal = new UndoJournal();

    const exec = await executeSyncPlan(plan, leftRoot, rightRoot, {
      registry: reg,
      confirmPreviewed: true,
      toTrash: true,
      journal,
    });

    expect(exec.cancelled).toBe(false);
    expect(exec.executed.copied).toBe(2);
    expect(exec.executed.deleted).toBe(1);
    expect(exec.executed.mkdir).toBe(1);
    expect(exec.verification?.remainingDifferences).toHaveLength(0);

    expect(await fsp.readFile(path.join(rightDir, "sub", "added.txt"), "utf8")).toBe("added-content");
    expect(await fsp.readFile(path.join(rightDir, "shared.txt"), "utf8")).toBe("new-left-version");
    await expect(fsp.stat(path.join(rightDir, "stale.txt"))).rejects.toThrow();
    expect((await fsp.stat(path.join(rightDir, "empty-new"))).isDirectory()).toBe(true);

    // Undo reverses ALL changes (restores stale.txt & old shared.txt, removes added.txt & empty-new)
    const undo = await undoJournalBatch(journal, {
      roots: [leftRoot, rightRoot],
      registry: reg,
    });
    expect(undo?.completed).toBe(true);

    expect(await fsp.readFile(path.join(rightDir, "stale.txt"), "utf8")).toBe("delete-me");
    expect(await fsp.readFile(path.join(rightDir, "shared.txt"), "utf8")).toBe("old-right-version");
    await expect(fsp.stat(path.join(rightDir, "sub", "added.txt"))).rejects.toThrow();
    await expect(fsp.stat(path.join(rightDir, "empty-new"))).rejects.toThrow();

    // No temp artifacts left behind
    const rightNames = await fsp.readdir(rightDir);
    expect(rightNames.some((n) => n.startsWith(TWINCRAFT_TEMP_PREFIX))).toBe(false);
  });

  it("blocks escaping symlinks during sync copy", async () => {
    const outsideFile = path.join(baseTmp, "secret.txt");
    await fsp.writeFile(outsideFile, "top-secret");
    await fsp.symlink(outsideFile, path.join(leftDir, "escape-link"));

    const cmp = await compareFolders(leftRoot, rightRoot, defaultFolderOptions, { registry: reg });
    const plan = buildSyncPlan(
      cmp,
      "mirror-right",
      new Map([["escape-link", "copy-lr"]])
    );
    const exec = await executeSyncPlan(plan, leftRoot, rightRoot, {
      registry: reg,
      confirmPreviewed: true,
      verify: false,
    });

    expect(exec.failedItems).toHaveLength(1);
    expect(exec.failedItems[0].error?.code).toBe("EACCES");
    await expect(fsp.lstat(path.join(rightDir, "escape-link"))).rejects.toThrow();
  });

  it("cancels cleanly mid-batch with a truthful summary", async () => {
    for (let i = 0; i < 40; i++) {
      await fsp.writeFile(path.join(leftDir, `f-${i}.txt`), `data-${i}`);
    }
    const cmp = await compareFolders(leftRoot, rightRoot, defaultFolderOptions, { registry: reg });
    const plan = buildSyncPlan(cmp, "update-right");
    const ctrl = new AbortController();

    let seen = 0;
    const exec = await executeSyncPlan(plan, leftRoot, rightRoot, {
      registry: reg,
      confirmPreviewed: true,
      concurrency: 1,
      signal: ctrl.signal,
      onItemResult: () => {
        seen += 1;
        if (seen === 5) ctrl.abort();
      },
    });

    expect(exec.cancelled).toBe(true);
    expect(exec.executed.copied).toBeLessThan(40);
    expect(exec.executed.cancelled).toBeGreaterThan(0);
    expect(exec.executed.copied + exec.executed.cancelled).toBe(40);
    // Clean up any temp files
    const names = await fsp.readdir(rightDir);
    expect(names.some((n) => n.startsWith(TWINCRAFT_TEMP_PREFIX))).toBe(false);
  });
});
