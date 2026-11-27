import { describe, it, expect, vi } from "vitest";
import { DEFAULT_RULES, RULES_VERSION } from "@/lib/compare";
import {
  JobManager,
  createDebouncedJobScheduler,
  type WorkerLike,
} from "../manager";
import {
  CancelledError,
  UnsupportedJobError,
  WorkerCrashedError,
  isCancelledError,
  isWorkerCrashedError,
  type JobEvent,
  type WorkerInMessage,
} from "../protocol";

class FakeWorker implements WorkerLike {
  onmessage: ((event: MessageEvent<JobEvent>) => void) | null = null;
  onerror: ((event: ErrorEvent | { message?: string }) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;

  terminated = false;
  received: WorkerInMessage[] = [];
  private handler: (msg: WorkerInMessage, self: FakeWorker) => void;

  constructor(handler: (msg: WorkerInMessage, self: FakeWorker) => void) {
    this.handler = handler;
  }

  postMessage(message: WorkerInMessage): void {
    this.received.push(message);
    this.handler(message, this);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(event: JobEvent): void {
    if (this.terminated) return;
    this.onmessage?.({ data: event } as MessageEvent<JobEvent>);
  }

  crash(message = "Worker terminated unexpectedly"): void {
    if (this.terminated) return;
    this.onerror?.({ message });
  }
}

describe("JobManager revision coalescing, cancellation, and crash recovery", () => {
  it("coalesces superseded revisions for the same sessionKey and never delivers stale results", async () => {
    const pending = new Map<string, { worker: FakeWorker; leftText: string }>();
    const manager = new JobManager({
      maxWorkers: 2,
      terminateGraceMs: 50,
      workerFactory: () =>
        new FakeWorker((msg, w) => {
          if (msg.type === "run") {
            w.emit({ id: msg.request.id, type: "accepted" });
            pending.set(msg.request.id, {
              worker: w,
              leftText: (msg.request.payload as { leftText?: string }).leftText ?? "",
            });
          } else if (msg.type === "cancel") {
            w.emit({ id: msg.id, type: "cancelled" });
          }
        }),
    });

    const deliveredProgress: string[] = [];
    const h1 = manager.runJob(
      {
        kind: "text-diff",
        rulesVersion: RULES_VERSION,
        payload: { leftText: "v1", rightText: "r", rules: DEFAULT_RULES },
      },
      { sessionKey: "session-A" }
    );
    const h1Rejected = expect(h1.promise).rejects.toSatisfy(isCancelledError);
    h1.onProgress((p) => deliveredProgress.push(`h1:${p.phase}`));

    const h2 = manager.runJob(
      {
        kind: "text-diff",
        rulesVersion: RULES_VERSION,
        payload: { leftText: "v2", rightText: "r", rules: DEFAULT_RULES },
      },
      { sessionKey: "session-A" }
    );
    const h2Rejected = expect(h2.promise).rejects.toSatisfy(isCancelledError);

    const h3 = manager.runJob(
      {
        kind: "text-diff",
        rulesVersion: RULES_VERSION,
        payload: { leftText: "v3", rightText: "r", rules: DEFAULT_RULES },
      },
      { sessionKey: "session-A" }
    );

    // Wait a tick for workers to receive h3.
    await new Promise((r) => setTimeout(r, 15));

    // Even if worker tries to send stale progress/result for h1, it must be ignored.
    const p1 = pending.get(h1.id);
    p1?.worker.emit({ id: h1.id, type: "progress", done: 50, total: 100, phase: "late" });
    p1?.worker.emit({
      id: h1.id,
      type: "result",
      data: { lines: [], stats: { equal_lines: 999, inserted_lines: 0, deleted_lines: 0, modified_lines: 0, total_left: 0, total_right: 0 } },
      elapsedMs: 1,
    });

    const p3 = pending.get(h3.id);
    expect(p3).toBeDefined();
    p3!.worker.emit({
      id: h3.id,
      type: "result",
      data: {
        lines: [],
        stats: { equal_lines: 3, inserted_lines: 0, deleted_lines: 0, modified_lines: 0, total_left: 1, total_right: 1 },
      },
      elapsedMs: 2,
    });

    await h1Rejected;
    await h2Rejected;
    const r3 = await h3.promise;
    expect(r3.stats.equal_lines).toBe(3);
    expect(deliveredProgress).toEqual([]);

    manager.dispose();
  });

  it("cancels cooperative jobs within 100 ms", async () => {
    const manager = new JobManager({
      maxWorkers: 1,
      terminateGraceMs: 80,
      workerFactory: () =>
        new FakeWorker((msg, w) => {
          if (msg.type === "run") {
            w.emit({ id: msg.request.id, type: "accepted" });
          } else if (msg.type === "cancel") {
            setTimeout(() => w.emit({ id: msg.id, type: "cancelled" }), 5);
          }
        }),
    });

    const handle = manager.runJob({
      kind: "text-diff",
      rulesVersion: RULES_VERSION,
      payload: { leftText: "a", rightText: "b", rules: DEFAULT_RULES },
    });

    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    handle.cancel();
    await expect(handle.promise).rejects.toBeInstanceOf(CancelledError);
    expect(Date.now() - t0).toBeLessThan(100);
    manager.dispose();
  });

  it("terminates non-cooperative workers within 250 ms and respawns for next job", async () => {
    const created: FakeWorker[] = [];
    const manager = new JobManager({
      maxWorkers: 1,
      terminateGraceMs: 40,
      workerFactory: () => {
        const w = new FakeWorker((msg, self) => {
          if (msg.type === "run" && created.length === 1) {
            // First worker ignores cancel completely (simulating stuck CPU loop).
            self.emit({ id: msg.request.id, type: "accepted" });
          } else if (msg.type === "run") {
            self.emit({
              id: msg.request.id,
              type: "result",
              data: {
                lines: [],
                stats: { equal_lines: 1, inserted_lines: 0, deleted_lines: 0, modified_lines: 0, total_left: 1, total_right: 1 },
              },
              elapsedMs: 1,
            });
          }
        });
        created.push(w);
        return w;
      },
    });

    const stuck = manager.runJob({
      kind: "text-diff",
      rulesVersion: RULES_VERSION,
      payload: { leftText: "a", rightText: "b", rules: DEFAULT_RULES },
    });

    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    stuck.cancel();
    await expect(stuck.promise).rejects.toSatisfy(isCancelledError);
    expect(Date.now() - t0).toBeLessThan(250);
    expect(created[0].terminated).toBe(true);

    // Subsequent job spawns a fresh worker and completes normally.
    const next = manager.runJob({
      kind: "text-diff",
      rulesVersion: RULES_VERSION,
      payload: { leftText: "x", rightText: "x", rules: DEFAULT_RULES },
    });
    const res = await next.promise;
    expect(res.stats.equal_lines).toBe(1);
    expect(created.length).toBe(2);
    manager.dispose();
  });

  it("recovers from worker crash: rejects with WorkerCrashedError, respawns once, then falls back to inline with banner", async () => {
    const workers: FakeWorker[] = [];
    const statusSnapshots: Array<{ mode: string; crashCount: number; fallbackReason: string | null }> = [];

    const manager = new JobManager({
      maxWorkers: 1,
      maxRespawns: 1,
      workerFactory: () => {
        const w = new FakeWorker((msg, self) => {
          if (msg.type === "run") {
            self.emit({ id: msg.request.id, type: "accepted" });
          }
        });
        workers.push(w);
        return w;
      },
    });
    manager.subscribeStatus((s) => statusSnapshots.push(s));

    // Crash #1: reject with WorkerCrashedError and respawn once.
    const j1 = manager.runJob({
      kind: "text-diff",
      rulesVersion: RULES_VERSION,
      payload: { leftText: "a", rightText: "b", rules: DEFAULT_RULES },
    });
    await new Promise((r) => setTimeout(r, 10));
    workers[0].crash("Worker OOM");

    await expect(j1.promise).rejects.toSatisfy(isWorkerCrashedError);
    expect(manager.getStatus().crashCount).toBe(1);
    expect(manager.getStatus().mode).toBe("worker");
    expect(manager.getStatus().fallbackReason).toBeNull();

    // Wait for respawned worker to spawn and accept Crash #2.
    const j2 = manager.runJob({
      kind: "text-diff",
      rulesVersion: RULES_VERSION,
      payload: { leftText: "hello", rightText: "hello", rules: DEFAULT_RULES },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(workers.length).toBe(2);
    workers[1].crash("Second crash");

    await expect(j2.promise).rejects.toBeInstanceOf(WorkerCrashedError);
    expect(manager.getStatus().crashCount).toBe(2);
    expect(manager.getStatus().mode).toBe("inline");
    expect(manager.getStatus().fallbackReason).toMatch(/fallback/i);
    expect(statusSnapshots.length).toBeGreaterThanOrEqual(2);

    // Subsequent job runs automatically in inline fallback mode and succeeds!
    const j3 = manager.runJob({
      kind: "text-diff",
      rulesVersion: RULES_VERSION,
      payload: { leftText: "line1\nline2", rightText: "line1\nline2", rules: DEFAULT_RULES },
    });
    const res = await j3.promise;
    expect(res.stats.equal_lines).toBe(2);
    manager.dispose();
  });

  it("debounces rapid text edit schedules at 150 ms", async () => {
    vi.useFakeTimers();
    try {
      const scheduler = createDebouncedJobScheduler<number>(150);
      let runs = 0;
      const makeHandle = (val: number) => ({
        id: `h_${val}`,
        promise: Promise.resolve(val),
        cancel: () => {},
        onProgress: () => () => {},
      });

      const p1 = scheduler.schedule(() => {
        runs++;
        return makeHandle(1);
      });
      vi.advanceTimersByTime(50);
      const p2 = scheduler.schedule(() => {
        runs++;
        return makeHandle(2);
      });
      vi.advanceTimersByTime(50);
      const p3 = scheduler.schedule(() => {
        runs++;
        return makeHandle(3);
      });

      await expect(p1).rejects.toSatisfy(isCancelledError);
      await expect(p2).rejects.toSatisfy(isCancelledError);
      expect(runs).toBe(0);

      vi.advanceTimersByTime(150);
      await expect(p3).resolves.toBe(3);
      expect(runs).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a referentially stable getStatus() snapshot for useSyncExternalStore", () => {
    const manager = new JobManager({ forceInline: true });
    expect(Object.is(manager.getStatus(), manager.getStatus())).toBe(true);
  });

  it("rejects unimplemented job kinds cleanly with UnsupportedJobError", async () => {
    const manager = new JobManager({ forceInline: true });
    const h = manager.runJobInline({
      kind: "unimplemented-kind" as never,
      rulesVersion: RULES_VERSION,
      payload: {} as never,
    });
    await expect(h.promise).rejects.toBeInstanceOf(UnsupportedJobError);
  });
});
