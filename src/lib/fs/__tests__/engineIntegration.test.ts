/**
 * Provider-agnostic engine integration tests (issue #15):
 * Verifies Folder Compare, Folder Ops (copy/delete/sync), Text Compare jobs,
 * `readFileText`, `saveTextToFile`, empty directories, and session lock guard
 * running unchanged across Memory, Browser, and Desktop providers.
 */
import { describe, it, expect, afterEach } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDesktopFsHandler } from "../../../../electron/fsIpc.mjs";
import { DEFAULT_RULES } from "@/lib/compare";
import { compareFolders, copyToSide, defaultFolderOptions, deleteEntry, syncFolders } from "@/lib/folderOps";
import { ByteLruCache, JobManager, startFolderScanJob, startTextCompareJob } from "@/lib/jobs";
import { SessionLockedError } from "@/lib/sessions";
import { readFileText, saveTextToFile } from "@/lib/api";
import {
  BrowserFsProvider,
  DefaultProviderRegistry,
  DesktopFsProvider,
  MemoryProvider,
  fsRegistry,
  joinFsPath,
  readStreamText,
  type DesktopFsBridge,
  type FsIpcRequest,
  type FsIpcResponse,
} from "../index";
import type { FolderEntry } from "@/types";

const enc = (s: string) => new TextEncoder().encode(s);

function flatten(entries: FolderEntry[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  for (const e of entries) {
    out.push(e);
    out.push(...flatten(e.children));
  }
  return out;
}

describe("Provider-agnostic Folder Compare, Text Compare, and write ops", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("runs Folder Compare, empty directories, copy/delete/sync, and Text Compare over MemoryProvider", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    registry.register(mem);

    const leftRoot = "memory://left";
    const rightRoot = "memory://right";
    await mem.mkdir(joinFsPath(leftRoot, "empty-both"), { recursive: true });
    await mem.mkdir(joinFsPath(leftRoot, "empty-left-only"), { recursive: true });
    await mem.mkdir(joinFsPath(rightRoot, "empty-both"), { recursive: true });
    await mem.mkdir(joinFsPath(rightRoot, "empty-right-only"), { recursive: true });

    await mem.write(joinFsPath(leftRoot, "same.txt"), enc("hello\nworld\n"));
    await mem.write(joinFsPath(rightRoot, "same.txt"), enc("hello\nworld\n"));
    await mem.write(joinFsPath(leftRoot, "diff.txt"), enc("left line\n"));
    await mem.write(joinFsPath(rightRoot, "diff.txt"), enc("right line\n"));
    await mem.write(joinFsPath(leftRoot, "only-left.txt"), enc("L"));
    await mem.write(joinFsPath(rightRoot, "only-right.txt"), enc("R"));

    const res = await compareFolders(leftRoot, rightRoot, defaultFolderOptions, { registry });
    const byPath = new Map(flatten(res.entries).map((e) => [e.relative_path, e]));

    expect(byPath.get("same.txt")?.status).toBe("equal");
    expect(byPath.get("diff.txt")?.status).toBe("different");
    expect(byPath.get("only-left.txt")?.status).toBe("left_only");
    expect(byPath.get("only-right.txt")?.status).toBe("right_only");
    // Empty directories preserved with accurate side status
    expect(byPath.get("empty-both")?.status).toBe("folder_equal");
    expect(byPath.get("empty-left-only")?.status).toBe("folder_left_only");
    expect(byPath.get("empty-right-only")?.status).toBe("folder_right_only");

    // Worker-backed startFolderScanJob produces identical result (including empty dirs)
    const inlineMgr = new JobManager({ forceInline: true });
    const jobRes = await startFolderScanJob({
      leftKey: leftRoot,
      rightKey: rightRoot,
      options: defaultFolderOptions,
      manager: inlineMgr,
      cache: new ByteLruCache(),
      registry,
    }).promise;
    expect(JSON.stringify(jobRes)).toBe(JSON.stringify(res));

    // Text Compare reads through the provider (no File.arrayBuffer)
    const textJob = await startTextCompareJob({
      leftKey: joinFsPath(leftRoot, "diff.txt"),
      rightKey: joinFsPath(rightRoot, "diff.txt"),
      rules: DEFAULT_RULES,
      manager: inlineMgr,
      cache: new ByteLruCache(),
      registry,
    }).promise;
    expect(textJob.result.stats.modified_lines).toBe(1);

    // Session lock guard blocks writes
    await expect(
      copyToSide("left-to-right", leftRoot, rightRoot, "only-left.txt", { locked: true, registry })
    ).rejects.toBeInstanceOf(SessionLockedError);
    await expect(
      deleteEntry("right", leftRoot, rightRoot, "only-right.txt", { locked: true, registry })
    ).rejects.toBeInstanceOf(SessionLockedError);

    // Mirror sync works through provider
    const out = await syncFolders(res, leftRoot, rightRoot, "mirror", { registry });
    expect(out).toEqual({ copied: 2, deleted: 1, skipped_conflicts: 0, errors: [] });
    expect(await readStreamText(await mem.read(joinFsPath(rightRoot, "only-left.txt")))).toBe("L");
    expect(await readStreamText(await mem.read(joinFsPath(rightRoot, "diff.txt")))).toBe("left line\n");
  });

  it("runs Folder Compare and cross-provider copy between MemoryProvider and DesktopFsProvider", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-cross-prov-"));
    const handler = createDesktopFsHandler();
    cleanups.push(async () => {
      await handler.dispose();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    await fsp.writeFile(path.join(tmpDir, "shared.txt"), "same");
    await fsp.mkdir(path.join(tmpDir, "empty-desktop"), { recursive: true });

    const pick = await handler.registerRoot(tmpDir, "dir");
    const bridge: DesktopFsBridge = {
      pickFile: async () => null,
      pickFolder: async () => pick,
      request: async <T = unknown>(req: FsIpcRequest) =>
        (await handler.handleRequest(req as unknown as Record<string, unknown>)) as FsIpcResponse<T>,
    };
    const desktop = new DesktopFsProvider({ bridge });
    const mem = new MemoryProvider();
    const registry = new DefaultProviderRegistry();
    registry.register(mem);
    registry.register(desktop);

    const leftRoot = "memory://mem-left";
    const rightRoot = desktop.registerPick(pick);
    await mem.mkdir(joinFsPath(leftRoot, "nested"), { recursive: true });
    await mem.write(joinFsPath(leftRoot, "shared.txt"), enc("same"));
    await mem.write(joinFsPath(leftRoot, "nested/new-from-mem.txt"), enc("cross-provider-bytes"));

    const cmp = await compareFolders(leftRoot, rightRoot, defaultFolderOptions, { registry });
    const byPath = new Map(flatten(cmp.entries).map((e) => [e.relative_path, e]));
    expect(byPath.get("shared.txt")?.status).toBe("equal");
    expect(byPath.get("nested/new-from-mem.txt")?.status).toBe("left_only");
    expect(byPath.get("empty-desktop")?.status).toBe("folder_right_only");

    // Copy from MemoryProvider -> DesktopFsProvider on real disk!
    await copyToSide("left-to-right", leftRoot, rightRoot, "nested/new-from-mem.txt", { registry });
    expect(await fsp.readFile(path.join(tmpDir, "nested/new-from-mem.txt"), "utf8")).toBe(
      "cross-provider-bytes"
    );
  });

  it("reads and saves text through BrowserFsProvider via api.ts helpers", async () => {
    let savedContent = "initial";
    const mockFileHandle = {
      kind: "file" as const,
      name: "readme.md",
      async getFile() {
        return new File([savedContent], "readme.md", { type: "text/plain" });
      },
      async createWritable() {
        let next = "";
        return {
          async write(chunk: Uint8Array | string) {
            next += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          },
          async close() {
            savedContent = next;
          },
          async abort() {},
        };
      },
    } as unknown as FileSystemFileHandle;

    const browser = fsRegistry.get("browser") as BrowserFsProvider;
    const key = browser.registerFile(mockFileHandle, { persist: false });

    expect(await readFileText(key)).toBe("initial");
    const saved = await saveTextToFile(key, "readme.md", "updated via provider");
    expect(saved).toEqual({ key, mode: "handle" });
    expect(savedContent).toBe("updated via provider");
    expect(await readFileText(key)).toBe("updated via provider");

    // Locked session rejects saveTextToFile
    await expect(
      saveTextToFile(key, "readme.md", "blocked", { locked: true })
    ).rejects.toBeInstanceOf(SessionLockedError);
  });
});
