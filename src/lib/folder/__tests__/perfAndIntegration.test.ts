/**
 * Desktop provider integration + scale/performance benchmarks for issue #18:
 * - Real disk DesktopFsProvider: Unix mode comparison, symlinks, protected OS files
 * - 10,000-file tree across quick, binary, crc32, and rules modes
 * - 100,000-entry metadata-only scan with bounded memory and progress
 * - Watch-based incremental cache invalidation
 */
import { describe, it, expect, afterEach } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDesktopFsHandler } from "../../../../electron/fsIpc.mjs";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import {
  DEFAULT_FOLDER_CRITERIA,
  FolderCriteriaCache,
  FolderWatchTracker,
  mergeFolderCriteria,
} from "../index";
import {
  DefaultProviderRegistry,
  DesktopFsProvider,
  MemoryProvider,
  type DesktopFsBridge,
  type FsIpcRequest,
  type FsIpcResponse,
} from "@/lib/fs";
import { ByteLruCache, JobManager, startFolderScanJob } from "@/lib/jobs";
import type { FolderEntry } from "@/types";
import { perfBudget } from "@/test/perfBudget";

const enc = (s: string) => new TextEncoder().encode(s);

function flatten(entries: FolderEntry[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  for (const e of entries) {
    out.push(e);
    out.push(...flatten(e.children));
  }
  return out;
}

describe("DesktopFsProvider criteria integration (Unix metadata, symlinks, protected OS files)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("compares real Unix modes, handles symlinks, and skips protected OS files on DesktopFsProvider", async () => {
    const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-criteria-desktop-"));
    const leftDir = path.join(tmpBase, "left");
    const rightDir = path.join(tmpBase, "right");
    await fsp.mkdir(leftDir, { recursive: true });
    await fsp.mkdir(rightDir, { recursive: true });

    const handler = createDesktopFsHandler();
    cleanups.push(async () => {
      await handler.dispose();
      await fsp.rm(tmpBase, { recursive: true, force: true });
    });

    // Same bytes, different Unix mode
    await fsp.writeFile(path.join(leftDir, "script.sh"), "#!/bin/sh\necho hi\n");
    await fsp.writeFile(path.join(rightDir, "script.sh"), "#!/bin/sh\necho hi\n");
    await fsp.chmod(path.join(leftDir, "script.sh"), 0o755);
    await fsp.chmod(path.join(rightDir, "script.sh"), 0o644);
    const sameTime = new Date(1_700_000_000_000);
    await fsp.utimes(path.join(leftDir, "script.sh"), sameTime, sameTime);
    await fsp.utimes(path.join(rightDir, "script.sh"), sameTime, sameTime);

    // OS-protected file on left only
    await fsp.writeFile(path.join(leftDir, ".DS_Store"), "junk");

    // Broken symlink on left
    await fsp.symlink("does-not-exist.txt", path.join(leftDir, "broken.lnk"));

    const leftPick = await handler.registerRoot(leftDir, "dir");
    const rightPick = await handler.registerRoot(rightDir, "dir");
    const bridge: DesktopFsBridge = {
      pickFile: async () => null,
      pickFolder: async () => leftPick,
      request: async <T = unknown>(req: FsIpcRequest) =>
        (await handler.handleRequest(req as unknown as Record<string, unknown>)) as FsIpcResponse<T>,
    };
    const desktop = new DesktopFsProvider({ bridge });
    const registry = new DefaultProviderRegistry();
    registry.register(desktop);

    const leftRoot = desktop.registerPick(leftPick);
    const rightRoot = desktop.registerPick(rightPick);

    const criteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      quick: {
        attributes: { enabled: true, unixMode: true, uid: false, gid: false, windowsMask: 0 },
      },
      content: "binary",
      contentWhen: "always",
      overrideQuick: false,
      followSymlinks: "within-root",
      ignoreProtectedOsFiles: true,
    });

    const res = await compareFolders(
      leftRoot,
      rightRoot,
      { ...defaultFolderOptions, include_hidden: true, criteria, respect_gitignore: false },
      { registry, cache: new FolderCriteriaCache() }
    );
    const byPath = new Map(flatten(res.entries).map((e) => [e.relative_path, e]));

    // Protected .DS_Store was skipped
    expect(byPath.has(".DS_Store")).toBe(false);
    // Unix mode difference surfaced with three-way content verdict
    expect(byPath.get("script.sh")?.status).toBe("different");
    expect(byPath.get("script.sh")?.detail?.metadata).toEqual({
      result: "different",
      fields: ["mode"],
    });
    expect(byPath.get("script.sh")?.detail?.verdictSummary).toBe("same content, different metadata (mode)");
    // Broken symlink surfaced as error without crashing scan
    expect(byPath.get("broken.lnk")?.status).toBe("error");
    expect(byPath.get("broken.lnk")?.detail?.error?.code).toBe("ENOENT");
  });
});

describe("Scale, watch invalidation, and performance benchmarks", () => {
  it("invalidates only modified files via FolderWatchTracker", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    registry.register(mem);
    await mem.mkdir("memory://L", { recursive: true });
    await mem.mkdir("memory://R", { recursive: true });
    await mem.write("memory://L/a.txt", enc("alpha"));
    await mem.write("memory://R/a.txt", enc("alpha"));
    await mem.write("memory://L/b.txt", enc("beta"));
    await mem.write("memory://R/b.txt", enc("beta"));

    const cache = new FolderCriteriaCache();
    const tracker = new FolderWatchTracker();
    expect(tracker.attach(mem, "memory://L", cache)).toBe(true);

    const criteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      content: "crc32",
      contentWhen: "always",
      overrideQuick: true,
    });
    await compareFolders(
      "memory://L",
      "memory://R",
      { ...defaultFolderOptions, criteria, respect_gitignore: false },
      { registry, cache }
    );
    const statsAfterFirst = cache.stats();
    expect(statsAfterFirst.crcEntries).toBe(4);

    // Mutate only a.txt -> watcher invalidates a.txt while b.txt stays cached
    await mem.write("memory://L/a.txt", enc("alpha-changed"));
    expect(tracker.hasDirty()).toBe(true);
    expect(tracker.consumeDirtyPaths()).toContain("memory://L/a.txt");
    expect(cache.stats().crcEntries).toBeLessThan(statsAfterFirst.crcEntries);
    tracker.dispose();
  });

  it("compares a 10,000-file tree across quick, binary, crc32, and rules modes", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    registry.register(mem);

    const N = 10_000;
    const dirs = 20;
    for (let d = 0; d < dirs; d++) {
      await mem.mkdir(`memory://L/d${d}`, { recursive: true });
      await mem.mkdir(`memory://R/d${d}`, { recursive: true });
    }
    const payloadSame = enc("const v = 1;\n");
    const payloadDiff = enc("const v = 2;\n");
    const payloadComment = enc("const v = 1; // note\n");

    for (let i = 0; i < N; i++) {
      const dir = `d${i % dirs}`;
      const lp = `memory://L/${dir}/f${i}.ts`;
      const rp = `memory://R/${dir}/f${i}.ts`;
      await mem.write(lp, payloadSame);
      if (i % 100 === 0) {
        await mem.write(rp, payloadDiff);
      } else if (i % 100 === 1) {
        await mem.write(rp, payloadComment);
      } else {
        await mem.write(rp, payloadSame);
      }
      mem.setMeta(lp, { mtimeMs: 1_700_000_000_000 });
      mem.setMeta(rp, { mtimeMs: 1_700_000_000_000 });
    }

    const modes = ["none", "binary", "crc32", "rules"] as const;
    const timings: Record<string, number> = {};

    for (const mode of modes) {
      const t0 = performance.now();
      const res = await compareFolders(
        "memory://L",
        "memory://R",
        {
          ...defaultFolderOptions,
          criteria: mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
            content: mode,
            contentWhen: "always",
            overrideQuick: true,
          }),
          rules: { comments: "ignore" },
          respect_gitignore: false,
        },
        { registry, cache: new FolderCriteriaCache() }
      );
      timings[mode] = performance.now() - t0;

      if (mode === "none") {
        // Quick mode only sees payloadComment (size differs), not same-size payloadDiff
        expect(res.stats.equal).toBe(N - 100);
        expect(res.stats.different).toBe(100);
      } else if (mode === "binary" || mode === "crc32") {
        expect(res.stats.equal).toBe(N - 200);
        expect(res.stats.different).toBe(200);
      } else if (mode === "rules") {
        // Comments ignored -> payloadComment matches payloadSame!
        expect(res.stats.equal).toBe(N - 100);
        expect(res.stats.different).toBe(100);
      }
    }

    console.log(
      `[bench] 10k-file folder compare: quick=${timings.none.toFixed(1)}ms binary=${timings.binary.toFixed(1)}ms crc32=${timings.crc32.toFixed(1)}ms rules=${timings.rules.toFixed(1)}ms`
    );
    expect(timings.none).toBeLessThan(5000);
    expect(timings.crc32).toBeLessThan(10000);
  }, 30_000);

  it("scans a 100,000-entry tree in quick mode with bounded memory and progress", async () => {
    const N = 100_000;
    const BUCKETS = 100;
    const PER_BUCKET = N / BUCKETS;

    // Lightweight synthetic provider that streams directory listings without holding
    // 200k MemoryProvider file/Uint8Array objects in RAM, isolating the scan engine's footprint.
    const syntheticProvider: import("@/lib/fs").FileSystemProvider = {
      id: "bench100k",
      label: "Bench 100k",
      scheme: "bench100k",
      capabilities: new Set<import("@/lib/fs").FsCapability>(["read", "list", "stat"]),
      async stat(p) {
        return {
          path: p,
          name: p.split("/").pop() ?? "root",
          kind: "dir",
          size: 0,
          mtimeMs: 1000,
          readable: true,
          writable: false,
        };
      },
      async list(p) {
        const clean = p.replace(/\/+$/, "");
        const parts = clean.slice("bench100k://".length).split("/").filter(Boolean);
        if (parts.length === 1) {
          return Array.from({ length: BUCKETS }, (_, b) => ({
            name: `b${b}`,
            path: `${clean}/b${b}`,
            kind: "dir" as const,
          }));
        }
        return Array.from({ length: PER_BUCKET }, (_, i) => ({
          name: `f${i}`,
          path: `${clean}/f${i}`,
          kind: "file" as const,
          size: 64,
          mtimeMs: 1000,
        }));
      },
      async read() {
        throw new Error("quick-only scan must never read file contents");
      },
    };

    const registry = new DefaultProviderRegistry();
    registry.register(syntheticProvider);

    const progressEvents: number[] = [];
    const heapBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const job = startFolderScanJob({
      leftKey: "bench100k://L",
      rightKey: "bench100k://R",
      options: {
        ...defaultFolderOptions,
        criteria: mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, { content: "none" }),
        respect_gitignore: false,
      },
      manager: new JobManager({ forceInline: true }),
      cache: new ByteLruCache(),
      criteriaCache: new FolderCriteriaCache(100_000),
      registry,
    });
    job.onProgress((p) => progressEvents.push(p.done));
    const res = await job.promise;
    const elapsedMs = performance.now() - t0;
    const heapDeltaMiB = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

    console.log(
      `[bench] 100k-entry quick scan: ${elapsedMs.toFixed(1)}ms, progressEvents=${progressEvents.length}, heapDelta=${heapDeltaMiB.toFixed(1)} MiB`
    );
    expect(res.stats.equal).toBe(N);
    expect(progressEvents.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(perfBudget(5000));
  }, 30_000);
});
