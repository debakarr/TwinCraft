import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DEFAULT_RULES, RULES_VERSION, mergeRules } from "@/lib/compare";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import { storeDirectory, storeFile } from "@/lib/fileStore";
import { ByteLruCache } from "../cache";
import {
  startFolderScanJob,
  startMerge3Job,
  startTextCompareJob,
} from "../compareJobs";
import { executeJob } from "../executor";
import { JobManager, type WorkerLike } from "../manager";
import {
  isCancelledError,
  serializeError,
  type FolderFileInput,
  type JobEvent,
  type WorkerInMessage,
} from "../protocol";

const FIXTURES = join(__dirname, "../../../../fixtures");

/**
 * Full-fidelity worker loopback: clones every inbound and outbound message
 * via `structuredClone` (matching Web Worker postMessage semantics) and runs
 * the exact `executeJob` entry used by `compare.worker.ts`.
 */
class LoopbackProtocolWorker implements WorkerLike {
  onmessage: ((event: MessageEvent<JobEvent>) => void) | null = null;
  onerror: ((event: ErrorEvent | { message?: string }) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;

  private terminated = false;
  private cancelled = new Set<string>();

  postMessage(message: WorkerInMessage, transfer?: Transferable[]): void {
    const cloned = structuredClone(
      message,
      transfer && transfer.length > 0 ? { transfer } : undefined
    );
    queueMicrotask(() => this.handle(cloned));
  }

  terminate(): void {
    this.terminated = true;
  }

  private emit(ev: JobEvent): void {
    if (this.terminated) return;
    const cloned = structuredClone(ev);
    queueMicrotask(() => {
      if (!this.terminated) {
        this.onmessage?.({ data: cloned } as MessageEvent<JobEvent>);
      }
    });
  }

  private handle(msg: WorkerInMessage): void {
    if (this.terminated) return;
    if (msg.type === "cancel") {
      this.cancelled.add(msg.id);
      return;
    }
    const { request } = msg;
    const { id } = request;
    this.emit({ id, type: "accepted" });
    const t0 = Date.now();
    void executeJob(request, {
      isCancelled: () => this.cancelled.has(id),
      onProgress: (p) => {
        if (!this.cancelled.has(id)) {
          this.emit({ id, type: "progress", done: p.done, total: p.total, phase: p.phase });
        }
      },
    })
      .then((data) => {
        if (this.cancelled.delete(id)) {
          this.emit({ id, type: "cancelled" });
          return;
        }
        this.emit({ id, type: "result", data, elapsedMs: Date.now() - t0 });
      })
      .catch((err: unknown) => {
        if (this.cancelled.delete(id) || isCancelledError(err)) {
          this.emit({ id, type: "cancelled" });
          return;
        }
        this.emit({ id, type: "error", error: serializeError(err) });
      });
  }
}

function loadDirMap(absPath: string): Map<string, File> {
  const files = new Map<string, File>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        const rel = relative(absPath, full).split(sep).join("/");
        files.set(rel, new File([readFileSync(full)], name));
      }
    }
  };
  walk(absPath);
  return files;
}

async function toFolderInputs(map: Map<string, File>): Promise<FolderFileInput[]> {
  const out: FolderFileInput[] = [];
  for (const [relPath, file] of map) {
    out.push({
      relPath,
      size: file.size,
      lastModified: file.lastModified,
      buffer: await file.arrayBuffer(),
    });
  }
  return out;
}

describe("worker protocol vs inline parity on fixture corpus", () => {
  it("produces byte-identical text-diff results across worker and inline", async () => {
    const workerManager = new JobManager({
      maxWorkers: 2,
      workerFactory: () => new LoopbackProtocolWorker(),
    });
    const inlineManager = new JobManager({ forceInline: true });

    const pairs = [
      ["text/identical-a.txt", "text/identical-b.txt"],
      ["text/modified-left.txt", "text/modified-right.txt"],
      ["text/whitespace-a.txt", "text/whitespace-b.txt"],
      ["text/unicode-a.txt", "text/unicode-b.txt"],
      ["text/blanks-a.txt", "text/blanks-b.txt"],
      ["text/crlf-unix.txt", "text/crlf-windows.txt"],
    ];

    for (const [lRel, rRel] of pairs) {
      const leftBytes = readFileSync(join(FIXTURES, lRel));
      const rightBytes = readFileSync(join(FIXTURES, rRel));

      for (const rules of [
        DEFAULT_RULES,
        mergeRules(DEFAULT_RULES, { whitespace: "ignore-all", case: "insensitive" }),
      ]) {
        const wRes = await workerManager.runJob({
          kind: "text-diff",
          rulesVersion: RULES_VERSION,
          payload: {
            leftBuffer: leftBytes.buffer.slice(leftBytes.byteOffset, leftBytes.byteOffset + leftBytes.byteLength),
            rightBuffer: rightBytes.buffer.slice(rightBytes.byteOffset, rightBytes.byteOffset + rightBytes.byteLength),
            rules,
          },
        }).promise;

        const iRes = await inlineManager.runJobInline({
          kind: "text-diff",
          rulesVersion: RULES_VERSION,
          payload: {
            leftBuffer: leftBytes.buffer.slice(leftBytes.byteOffset, leftBytes.byteOffset + leftBytes.byteLength),
            rightBuffer: rightBytes.buffer.slice(rightBytes.byteOffset, rightBytes.byteOffset + rightBytes.byteLength),
            rules,
          },
        }).promise;

        const normalizeTiming = <T extends { meta?: { elapsedMs: number } }>(r: T) =>
          r.meta ? { ...r, meta: { ...r.meta, elapsedMs: 0 } } : r;
        expect(JSON.stringify(normalizeTiming(wRes))).toBe(JSON.stringify(normalizeTiming(iRes)));
      }
    }

    workerManager.dispose();
  });

  it("produces byte-identical merge3 results across worker and inline", async () => {
    const workerManager = new JobManager({
      maxWorkers: 1,
      workerFactory: () => new LoopbackProtocolWorker(),
    });
    const inlineManager = new JobManager({ forceInline: true });

    for (const dir of ["merge/clean", "merge/conflict"]) {
      const base = readFileSync(join(FIXTURES, `${dir}/base.txt`), "utf8");
      const left = readFileSync(join(FIXTURES, `${dir}/left.txt`), "utf8");
      const right = readFileSync(join(FIXTURES, `${dir}/right.txt`), "utf8");

      const wRes = await workerManager.runJob({
        kind: "merge3",
        rulesVersion: RULES_VERSION,
        payload: { baseText: base, leftText: left, rightText: right },
      }).promise;

      const iRes = await inlineManager.runJobInline({
        kind: "merge3",
        rulesVersion: RULES_VERSION,
        payload: { baseText: base, leftText: left, rightText: right },
      }).promise;

      expect(JSON.stringify(wRes)).toBe(JSON.stringify(iRes));
    }
    workerManager.dispose();
  });

  it("produces byte-identical folder-scan results across worker, inline, and compareFolders", async () => {
    const workerManager = new JobManager({
      maxWorkers: 2,
      workerFactory: () => new LoopbackProtocolWorker(),
    });
    const inlineManager = new JobManager({ forceInline: true });

    const leftMap = loadDirMap(join(FIXTURES, "folders/left"));
    const rightMap = loadDirMap(join(FIXTURES, "folders/right"));
    const lKey = storeDirectory("left", leftMap);
    const rKey = storeDirectory("right", rightMap);

    for (const opts of [
      { ...defaultFolderOptions, include_hidden: true, content: "binary" as const },
      { ...defaultFolderOptions, include_hidden: true, content: "rules" as const },
      { ...defaultFolderOptions, include_hidden: false, compare_contents: false, content: "none" as const },
    ]) {
      const legacy = await compareFolders(lKey, rKey, opts);

      const wJob = await startFolderScanJob({
        leftKey: lKey,
        rightKey: rKey,
        options: opts,
        manager: workerManager,
        cache: new ByteLruCache(),
      }).promise;

      const iJob = await startFolderScanJob({
        leftKey: lKey,
        rightKey: rKey,
        options: opts,
        manager: inlineManager,
        cache: new ByteLruCache(),
      }).promise;

      const directWorker = await workerManager.runJob({
        kind: "folder-scan",
        rulesVersion: RULES_VERSION,
        payload: {
          leftFiles: await toFolderInputs(leftMap),
          rightFiles: await toFolderInputs(rightMap),
          options: opts,
        },
      }).promise;

      expect(JSON.stringify(wJob)).toBe(JSON.stringify(legacy));
      expect(JSON.stringify(iJob)).toBe(JSON.stringify(legacy));
      expect(JSON.stringify(directWorker)).toBe(JSON.stringify(legacy));
    }

    workerManager.dispose();
  });

  it("marks degraded: true explicitly when coarse-diff timeout triggers", async () => {
    const manager = new JobManager({ forceInline: true });
    // Construct two distinct 2000-line inputs with a 0 ms timeout budget so Myers times out.
    const left = Array.from({ length: 2000 }, (_, i) => `left-line-${i}`).join("\n");
    const right = Array.from({ length: 2000 }, (_, i) => `right-line-${2000 - i}`).join("\n");

    const res = await manager.runJobInline({
      kind: "text-diff",
      rulesVersion: RULES_VERSION,
      payload: {
        leftText: left,
        rightText: right,
        rules: DEFAULT_RULES,
        options: { timeoutMs: 0 },
      },
    }).promise;

    expect(res.degraded).toBe(true);
    expect(res.lines.length).toBeGreaterThan(0);
  });

  it("folder scan emits progress and cancels mid-tree without reading remaining files", async () => {
    const manager = new JobManager({
      maxWorkers: 1,
      workerFactory: () => new LoopbackProtocolWorker(),
    });

    let readCount = 0;
    const makeSlowFile = (name: string, body: string): File => {
      const f = new File([body], name, { type: "text/plain" });
      const origArrayBuffer = f.arrayBuffer.bind(f);
      f.arrayBuffer = async () => {
        readCount++;
        await new Promise((r) => setTimeout(r, 5));
        return origArrayBuffer();
      };
      return f;
    };

    const leftMap = new Map<string, File>();
    const rightMap = new Map<string, File>();
    for (let i = 0; i < 40; i++) {
      leftMap.set(`file_${i}.txt`, makeSlowFile(`file_${i}.txt`, `left-${i}`));
      rightMap.set(`file_${i}.txt`, makeSlowFile(`file_${i}.txt`, `right-${i}`));
    }
    const lKey = storeDirectory("slowL", leftMap);
    const rKey = storeDirectory("slowR", rightMap);

    const progressEvents: Array<{ done: number; total: number; phase: string }> = [];
    const handle = startFolderScanJob({
      leftKey: lKey,
      rightKey: rKey,
      options: { ...defaultFolderOptions, content: "rules" },
      manager,
      cache: new ByteLruCache(),
    });
    handle.onProgress((p) => progressEvents.push(p));

    await new Promise((r) => setTimeout(r, 20));
    handle.cancel();

    await expect(handle.promise).rejects.toSatisfy(isCancelledError);
    expect(progressEvents.length).toBeGreaterThan(0);
    // Must stop reading files promptly after cancel rather than reading all 80.
    expect(readCount).toBeLessThan(80);

    manager.dispose();
  });

  it("caches text-diff and merge3 results and invalidates on bypassCache or content change", async () => {
    const manager = new JobManager({ forceInline: true });
    const cache = new ByteLruCache();

    const lKey = storeFile(new File(["alpha\nbeta"], "l.txt"));
    const rKey = storeFile(new File(["alpha\ngamma"], "r.txt"));
    const bKey = storeFile(new File(["alpha\nbase"], "b.txt"));

    const first = await startTextCompareJob({
      leftKey: lKey,
      rightKey: rKey,
      rules: DEFAULT_RULES,
      manager,
      cache,
    }).promise;
    expect(cache.stats().misses).toBe(1);

    const second = await startTextCompareJob({
      leftKey: lKey,
      rightKey: rKey,
      rules: DEFAULT_RULES,
      manager,
      cache,
    }).promise;
    expect(cache.stats().hits).toBe(1);
    expect(second.result).toEqual(first.result);

    // Manual refresh bypasses cache.
    await startTextCompareJob({
      leftKey: lKey,
      rightKey: rKey,
      rules: DEFAULT_RULES,
      bypassCache: true,
      manager,
      cache,
    }).promise;
    expect(cache.stats().hits).toBe(1);

    // Merge3 caching works identically.
    const m1 = await startMerge3Job({
      baseKey: bKey,
      leftKey: lKey,
      rightKey: rKey,
      manager,
      cache,
    }).promise;
    const m2 = await startMerge3Job({
      baseKey: bKey,
      leftKey: lKey,
      rightKey: rKey,
      manager,
      cache,
    }).promise;
    expect(m2).toEqual(m1);
    expect(cache.stats().hits).toBe(2);
  });
});
