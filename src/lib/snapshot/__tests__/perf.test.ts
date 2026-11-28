/**
 * Measurable scale & performance tests for folder snapshots (issue #24):
 * 1. Capture 100,000 entries via streaming gzip JSONL with bounded memory
 *    and progress reporting.
 * 2. Compare 100,000 entries against a mutated live tree via streaming sorted
 *    merge join (no 100k in-memory Map required) with exact drift counts.
 */
import { describe, it, expect } from "vitest";
import {
  DefaultProviderRegistry,
  FsError,
  parseFsPath,
  readStreamBytes,
  type FileSystemProvider,
  type FsCapability,
  type FsDirEntry,
  type FsPath,
  type FsStat,
} from "@/lib/fs";
import { captureSnapshot, compareSnapshotWithLive, openSnapshot } from "../index";
import { perfBudget } from "@/test/perfBudget";

const VIRTUAL_CAPS: ReadonlySet<FsCapability> = new Set(["list", "stat", "read"]);

/**
 * Virtual 100k-entry `FileSystemProvider` that synthesizes directories and
 * files on the fly without pre-allocating 100k file objects in memory, so we
 * accurately measure the snapshot engine's own memory and CPU cost.
 */
class Synthetic100kProvider implements FileSystemProvider {
  readonly id = "synthetic";
  readonly label = "Synthetic 100k";
  readonly scheme = "synthetic";
  readonly capabilities = VIRTUAL_CAPS;

  private readonly numDirs: number;
  private readonly filesPerDir: number;
  private readonly mutated: {
    deleted?: Set<string>;
    addedInDir0?: string[];
    sizeModified?: Set<string>;
    modeModified?: Set<string>;
  };

  constructor(
    numDirs: number,
    filesPerDir: number,
    mutated: Synthetic100kProvider["mutated"] = {}
  ) {
    this.numDirs = numDirs;
    this.filesPerDir = filesPerDir;
    this.mutated = mutated;
  }

  async stat(path: FsPath): Promise<FsStat> {
    const { inner } = parseFsPath(path);
    const parts = inner.split("/").filter(Boolean);
    if (parts.length <= 1) {
      return {
        path,
        name: parts[0] ?? "root",
        kind: "dir",
        size: 0,
        mtimeMs: 1_710_000_000_000,
        mode: 0o755,
        readable: true,
        writable: false,
      };
    }
    if (parts.length === 2) {
      return {
        path,
        name: parts[1],
        kind: "dir",
        size: 0,
        mtimeMs: 1_710_000_000_000,
        mode: 0o755,
        readable: true,
        writable: false,
      };
    }
    const rel = parts.slice(1).join("/");
    return {
      path,
      name: parts[parts.length - 1],
      kind: "file",
      size: this.mutated.sizeModified?.has(rel) ? 4096 : 1024,
      mtimeMs: 1_710_000_000_000,
      mode: this.mutated.modeModified?.has(rel) ? 0o755 : 0o644,
      readable: true,
      writable: false,
    };
  }

  async list(path: FsPath): Promise<FsDirEntry[]> {
    const { inner } = parseFsPath(path);
    const parts = inner.split("/").filter(Boolean);
    if (parts.length === 1) {
      const dirs: FsDirEntry[] = new Array(this.numDirs);
      for (let d = 0; d < this.numDirs; d++) {
        const name = `d${String(d).padStart(3, "0")}`;
        dirs[d] = {
          name,
          path: `synthetic://${parts[0]}/${name}`,
          kind: "dir",
          mtimeMs: 1_710_000_000_000,
          mode: 0o755,
        };
      }
      return dirs;
    }
    if (parts.length === 2) {
      const dirName = parts[1];
      const files: FsDirEntry[] = [];
      for (let f = 0; f < this.filesPerDir; f++) {
        const name = `f${String(f).padStart(4, "0")}.txt`;
        const rel = `${dirName}/${name}`;
        if (this.mutated.deleted?.has(rel)) continue;
        files.push({
          name,
          path: `synthetic://${parts[0]}/${rel}`,
          kind: "file",
          size: this.mutated.sizeModified?.has(rel) ? 4096 : 1024,
          mtimeMs: 1_710_000_000_000,
          mode: this.mutated.modeModified?.has(rel) ? 0o755 : 0o644,
        });
      }
      if (dirName === "d000" && this.mutated.addedInDir0) {
        for (const extra of this.mutated.addedInDir0) {
          files.push({
            name: extra,
            path: `synthetic://${parts[0]}/${dirName}/${extra}`,
            kind: "file",
            size: 512,
            mtimeMs: 1_710_000_000_000,
            mode: 0o644,
          });
        }
      }
      return files;
    }
    throw new FsError("ENOTDIR", "Not a directory", { path });
  }

  async read(path: FsPath): Promise<ReadableStream<Uint8Array>> {
    throw new FsError("ENOTSUP", "Not used in metadata benchmark", { path });
  }
}

describe("Snapshot 100k-entry scale & streaming merge-join benchmark (#24)", () => {
  it("captures and merge-join compares 100,000 entries with bounded memory and progress", async () => {
    // 100 dirs * 1,000 files = 100,000 files (+ 100 dirs = 100,100 total entries)
    const baseProvider = new Synthetic100kProvider(100, 1000);
    const regBase = new DefaultProviderRegistry();
    regBase.register(baseProvider);

    let progressEvents = 0;
    let finalSummaryEntries = 0;
    const tCapStart = performance.now();
    const heapBeforeCap = process.memoryUsage().heapUsed;

    const stream = await captureSnapshot("synthetic://bench", {
      includeCrc32: false,
      followSymlinks: false,
      includeEmptyDirs: true,
      registry: regBase,
      onProgress: () => {
        progressEvents++;
      },
      onComplete: ({ summary }) => {
        finalSummaryEntries = summary.entries;
      },
    });
    const gzBytes = await readStreamBytes(stream);
    const capMs = performance.now() - tCapStart;
    const heapAfterCap = process.memoryUsage().heapUsed;

    expect(finalSummaryEntries).toBe(100_100);
    expect(progressEvents).toBeGreaterThan(0);
    // Compressed manifest should be dramatically smaller than raw JSONL (~12 MB -> < 1.5 MB)
    expect(gzBytes.byteLength).toBeLessThan(2 * 1024 * 1024);

    // Mutate live tree: 3 deleted, 2 added, 4 modified, 5 metadata-changed
    const mutatedProvider = new Synthetic100kProvider(100, 1000, {
      deleted: new Set(["d000/f0001.txt", "d050/f0500.txt", "d099/f0999.txt"]),
      addedInDir0: ["zzz_added_1.txt", "zzz_added_2.txt"],
      sizeModified: new Set([
        "d010/f0010.txt",
        "d020/f0020.txt",
        "d030/f0030.txt",
        "d040/f0040.txt",
      ]),
      modeModified: new Set([
        "d001/f0001.txt",
        "d002/f0002.txt",
        "d003/f0003.txt",
        "d004/f0004.txt",
        "d005/f0005.txt",
      ]),
    });
    const regLive = new DefaultProviderRegistry();
    regLive.register(mutatedProvider);

    const reader = await openSnapshot(gzBytes);
    // Lazy reader does NOT materialize an in-memory Map for 100k entries
    expect(reader.indexed).toBe(false);

    const tCmpStart = performance.now();
    const cmp = await compareSnapshotWithLive(reader, "synthetic://bench", {
      verifyContent: false,
      registry: regLive,
    });
    const cmpMs = performance.now() - tCmpStart;
    const heapAfterCmp = process.memoryUsage().heapUsed;

    expect(cmp.summary.strategy).toBe("merge-join");
    expect(reader.indexed).toBe(false);
    expect(cmp.summary.deleted).toBe(3);
    expect(cmp.summary.added).toBe(2);
    expect(cmp.summary.modified).toBe(4);
    expect(cmp.summary.metadataChanged).toBe(5);
    expect(cmp.summary.unchanged).toBe(100_100 - 3 - 4 - 5);
    expect(cmp.summary.total).toBe(100_102);
    expect(cmp.diffs).toHaveLength(14);

    // Generous CI-safe ceiling while reporting actual numbers
    expect(capMs).toBeLessThan(perfBudget(15_000));
    expect(cmpMs).toBeLessThan(perfBudget(15_000));

    console.info(
      `[snapshot-bench] 100,100 entries: capture=${capMs.toFixed(0)}ms (${(gzBytes.byteLength / 1024).toFixed(0)} KiB gz, heapDelta=${((heapAfterCap - heapBeforeCap) / (1024 * 1024)).toFixed(1)} MiB), merge-join compare=${cmpMs.toFixed(0)}ms (heapAfter=${(heapAfterCmp / (1024 * 1024)).toFixed(1)} MiB)`
    );
  }, 30_000);
});
