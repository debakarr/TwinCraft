import { describe, expect, it } from "vitest";
import {
  JobManager,
  JobTimeoutError,
  isJobTimeoutError,
  startSearchJob,
  type JobEvent,
  type WorkerInMessage,
  type WorkerLike,
} from "@/lib/jobs";
import { DEFAULT_SEARCH_QUERY } from "@/lib/search";

class HangingWorker implements WorkerLike {
  terminated = false;
  onmessage: ((event: MessageEvent<JobEvent>) => void) | null = null;
  onerror: ((event: ErrorEvent | { message?: string }) => void) | null = null;

  postMessage(message: WorkerInMessage): void {
    if (message.type === "run") {
      // Simulate catastrophic regex backtracking: accept job and never respond.
      queueMicrotask(() => {
        this.onmessage?.({ data: { id: message.request.id, type: "accepted" } } as MessageEvent<JobEvent>);
      });
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe("worker-backed search job", () => {
  it("runs search job inline identically and returns per-pane matches", async () => {
    const manager = new JobManager({ forceInline: true });
    const handle = startSearchJob({
      docs: { left: "hello world\nhello again", right: "world hello" },
      query: { ...DEFAULT_SEARCH_QUERY, text: "hello", scope: "both" },
      manager,
      inline: true,
    });
    const res = await handle.promise;
    expect(res.counts).toEqual({ left: 2, right: 1, output: 0 });
    expect(res.matches).toHaveLength(3);
    manager.dispose();
  });

  it("hard-terminates a worker when the search budget expires (backtracking protection)", async () => {
    const created: HangingWorker[] = [];
    const manager = new JobManager({
      maxWorkers: 1,
      workerFactory: () => {
        const w = new HangingWorker();
        created.push(w);
        return w;
      },
    });

    const handle = startSearchJob({
      docs: { left: "a".repeat(40) + "!" },
      query: { ...DEFAULT_SEARCH_QUERY, text: "(a+)+$", regex: true, scope: "left" },
      timeoutMs: 60,
      manager,
    });

    await expect(handle.promise).rejects.toSatisfy((err: unknown) => {
      return err instanceof JobTimeoutError && isJobTimeoutError(err);
    });
    expect(created).toHaveLength(1);
    expect(created[0].terminated).toBe(true);
    // Pool must stay in worker mode (budget termination is not a crash).
    expect(manager.getStatus().mode).toBe("worker");
    expect(manager.getStatus().crashCount).toBe(0);
    manager.dispose();
  });
});
