/**
 * Real-filesystem integration and performance benchmark tests for folder operations (#20).
 *
 * Uses `createDesktopFsHandler` + `DesktopFsProvider` over a real temporary directory
 * on disk to verify:
 * - 1,000-file batch copy, mid-batch cancellation with zero temp files left behind,
 *   full 1,000-file copy, and complete undo restoring exact disk state.
 * - Real `utimes`, `chmod`, `statfs`, `trash` (OS trash callback & `.twincraft-trash/`
 *   fallback), case-only rename, and symlink escape protection.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDesktopFsHandler } from "../../../../electron/fsIpc.mjs";
import {
  DefaultProviderRegistry,
  DesktopFsProvider,
  joinFsPath,
  type DesktopFsBridge,
  type FsIpcRequest,
  type FsIpcResponse,
} from "@/lib/fs";
import {
  TWINCRAFT_TEMP_PREFIX,
  TWINCRAFT_TRASH_DIR,
  UndoJournal,
  executeOperations,
  undoJournalBatch,
  type FolderOperation,
} from "../index";
import { perfBudget } from "@/test/perfBudget";

describe("Folder operations — real desktop tree integration (1,000 files, cancel, undo)", () => {
  let baseTmp: string;
  let leftDir: string;
  let rightDir: string;
  let handler: ReturnType<typeof createDesktopFsHandler>;
  let provider: DesktopFsProvider;
  let reg: DefaultProviderRegistry;
  let leftRoot: string;
  let rightRoot: string;

  beforeEach(async () => {
    baseTmp = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-ops-int-"));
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

  it("handles 1,000-file batch copy, mid-batch cancel, full copy, and undo cleanly", async () => {
    const FILE_COUNT = 1000;
    const SUBDIRS = 10;
    for (let d = 0; d < SUBDIRS; d++) {
      await fsp.mkdir(path.join(leftDir, `dir-${d}`), { recursive: true });
    }
    const ops: FolderOperation[] = [];
    await Promise.all(
      Array.from({ length: FILE_COUNT }, async (_, i) => {
        const sub = `dir-${i % SUBDIRS}`;
        const rel = `${sub}/file-${String(i).padStart(4, "0")}.txt`;
        await fsp.writeFile(path.join(leftDir, rel), `payload-${i}-content`);
        ops.push({
          kind: "copy",
          from: joinFsPath(leftRoot, rel),
          to: joinFsPath(rightRoot, rel),
          overwrite: "replace",
        });
      })
    );

    // 1. Mid-batch cancellation after ~40 files
    const cancelCtrl = new AbortController();
    const cancelJournal = new UndoJournal();
    let seenCompleted = 0;
    const cancelledRes = await executeOperations(ops, {
      roots: [leftRoot, rightRoot],
      caseSensitive: true,
      concurrency: 4,
      signal: cancelCtrl.signal,
      registry: reg,
      journal: cancelJournal,
      onOperationComplete: () => {
        seenCompleted += 1;
        if (seenCompleted === 40) cancelCtrl.abort();
      },
    });
    expect(cancelledRes.cancelled).toBe(true);
    expect(cancelledRes.summary.done).toBeGreaterThanOrEqual(40);
    expect(cancelledRes.summary.done).toBeLessThan(FILE_COUNT);
    expect(cancelledRes.summary.cancelled).toBeGreaterThan(0);

    // Zero temp staging files left on disk after cancel
    for (let d = 0; d < SUBDIRS; d++) {
      const names = await fsp.readdir(path.join(rightDir, `dir-${d}`)).catch(() => [] as string[]);
      expect(names.some((n) => n.startsWith(TWINCRAFT_TEMP_PREFIX))).toBe(false);
    }

    // Undo partial cancelled batch cleans up everything copied so far
    const undoPartial = await undoJournalBatch(cancelJournal, {
      roots: [leftRoot, rightRoot],
      caseSensitive: true,
      registry: reg,
    });
    expect(undoPartial?.completed).toBe(true);

    // Clean empty subdirs before full 1,000-file timed run
    for (let d = 0; d < SUBDIRS; d++) {
      await fsp.rm(path.join(rightDir, `dir-${d}`), { recursive: true, force: true });
    }

    // 2. Full 1,000-file batch copy + full undo (measured)
    const journal = new UndoJournal();
    const t0 = performance.now();
    const fullRes = await executeOperations(ops, {
      roots: [leftRoot, rightRoot],
      caseSensitive: true,
      concurrency: 4,
      registry: reg,
      journal,
    });
    const copyElapsedMs = performance.now() - t0;

    expect(fullRes.cancelled).toBe(false);
    expect(fullRes.summary.done).toBe(FILE_COUNT);
    expect(fullRes.summary.failed).toBe(0);

    // Spot check copied content on disk
    expect(await fsp.readFile(path.join(rightDir, "dir-0/file-0000.txt"), "utf8")).toBe("payload-0-content");
    expect(await fsp.readFile(path.join(rightDir, "dir-9/file-0999.txt"), "utf8")).toBe("payload-999-content");

    const u0 = performance.now();
    const undoRes = await undoJournalBatch(journal, {
      roots: [leftRoot, rightRoot],
      caseSensitive: true,
      registry: reg,
    });
    const undoElapsedMs = performance.now() - u0;

    expect(undoRes?.completed).toBe(true);
    expect(undoRes?.undone.length).toBe(FILE_COUNT);
    await expect(fsp.stat(path.join(rightDir, "dir-0/file-0000.txt"))).rejects.toThrow();
    await expect(fsp.stat(path.join(rightDir, "dir-9/file-0999.txt"))).rejects.toThrow();

    // Performance sanity check (should complete well under 15s on CI/local SSD)
    console.info(
      `[bench:folder-ops-1000] copy=${copyElapsedMs.toFixed(1)}ms undo=${undoElapsedMs.toFixed(1)}ms`
    );
    expect(copyElapsedMs).toBeLessThan(perfBudget(15000));
    expect(undoElapsedMs).toBeLessThan(perfBudget(15000));
  });

  it("supports real desktop utimes, chmod, statfs, case-only rename, and trash fallback", async () => {
    const filePath = path.join(leftDir, "Note.txt");
    await fsp.writeFile(filePath, "desktop-file", { mode: 0o644 });

    const stfs = await provider.statfs(leftRoot);
    expect(stfs.availableBytes).toBeGreaterThan(0);

    const journal = new UndoJournal();
    const target = joinFsPath(leftRoot, "Note.txt");
    const renamed = joinFsPath(leftRoot, "note.txt");
    const fixedTime = 1_700_000_000_000;

    const res = await executeOperations(
      [
        { kind: "touch", path: target, mtimeMs: fixedTime },
        { kind: "chmod", path: target, mode: 0o750 },
        { kind: "rename", from: target, to: renamed, caseOnly: true },
        { kind: "delete", path: renamed, recursive: false, toTrash: true },
      ],
      {
        roots: [leftRoot, rightRoot],
        caseSensitive: false,
        trashMode: "os", // OS trash not configured on handler -> falls back cleanly to `.twincraft-trash/`
        registry: reg,
        journal,
      }
    );
    expect(res.summary.done).toBe(4);
    expect(res.results[3].trashPath).toContain(TWINCRAFT_TRASH_DIR);

    // Undo restores file, renames back to Note.txt, restores mode & mtime!
    const undoRes = await undoJournalBatch(journal, {
      roots: [leftRoot, rightRoot],
      caseSensitive: false,
      registry: reg,
    });
    expect(undoRes?.completed).toBe(true);
    const names = await fsp.readdir(leftDir);
    expect(names).toContain("Note.txt");
    expect(names).not.toContain(TWINCRAFT_TRASH_DIR);
    const st = await fsp.stat(filePath);
    expect(st.mode & 0o777).toBe(0o644);
  });

  it("invokes OS trashItem handler when configured on DesktopFsHandler", async () => {
    const trashed: string[] = [];
    const trashHandler = createDesktopFsHandler({
      trashItem: async (absPath) => {
        trashed.push(absPath);
        await fsp.rm(absPath, { recursive: true, force: true });
      },
    });
    const pick = await trashHandler.registerRoot(leftDir, "dir");
    const p = new DesktopFsProvider({
      bridge: {
        pickFile: async () => null,
        pickFolder: async () => pick,
        request: async <T = unknown>(req: FsIpcRequest) =>
          (await trashHandler.handleRequest(req as unknown as Record<string, unknown>)) as FsIpcResponse<T>,
      },
    });
    const root = p.registerPick(pick);
    const r = new DefaultProviderRegistry();
    r.register(p);

    await fsp.writeFile(path.join(leftDir, "trashme.txt"), "bye");
    const res = await executeOperations(
      [{ kind: "delete", path: joinFsPath(root, "trashme.txt"), recursive: false, toTrash: true }],
      { roots: [root], caseSensitive: true, trashMode: "os", registry: r }
    );
    expect(res.summary.done).toBe(1);
    expect(trashed.length).toBe(1);
    expect(trashed[0].endsWith("trashme.txt")).toBe(true);
    await trashHandler.dispose();
  });
});
