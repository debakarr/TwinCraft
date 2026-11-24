/**
 * Comparison Web Worker entry point.
 *
 * Pure computation only: never touches window, document, localStorage,
 * Electron IPC, File handles, React, or Zustand.
 */
import { executeJob } from "@/lib/jobs/executor";
import {
  isCancelledError,
  serializeError,
  type JobEvent,
  type WorkerInMessage,
} from "@/lib/jobs/protocol";

interface WorkerScope {
  postMessage(message: JobEvent): void;
  onmessage: ((event: MessageEvent<WorkerInMessage>) => void) | null;
}

const workerScope = self as unknown as WorkerScope;
const cancelledIds = new Set<string>();

function emit(event: JobEvent): void {
  workerScope.postMessage(event);
}

workerScope.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "cancel") {
    cancelledIds.add(msg.id);
    return;
  }

  if (msg.type === "run") {
    const { request } = msg;
    const { id } = request;
    emit({ id, type: "accepted" });

    const startedAt = Date.now();
    void executeJob(request, {
      isCancelled: () => cancelledIds.has(id),
      onProgress: (p) => {
        if (!cancelledIds.has(id)) {
          emit({ id, type: "progress", done: p.done, total: p.total, phase: p.phase });
        }
      },
    })
      .then((data) => {
        if (cancelledIds.delete(id)) {
          emit({ id, type: "cancelled" });
          return;
        }
        emit({ id, type: "result", data, elapsedMs: Date.now() - startedAt });
      })
      .catch((err: unknown) => {
        const wasCancelled = cancelledIds.delete(id) || isCancelledError(err);
        if (wasCancelled) {
          emit({ id, type: "cancelled" });
          return;
        }
        emit({ id, type: "error", error: serializeError(err) });
      });
  }
};
