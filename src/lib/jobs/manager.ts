import { executeJob } from "./executor";
import {
  CancelledError,
  JobTimeoutError,
  WorkerCrashedError,
  collectTransferables,
  deserializeError,
  isCancelledError,
  type JobEvent,
  type JobKind,
  type JobProgress,
  type JobRequest,
  type JobResultMap,
  type WorkerInMessage,
} from "./protocol";

export const DEFAULT_TERMINATE_GRACE_MS = 100;
export const DEBOUNCE_TEXT_MS = 150;
export const MAX_POOL_SIZE = 4;

export interface JobHandle<T> {
  id: string;
  promise: Promise<T>;
  cancel(): void;
  onProgress(cb: (p: JobProgress) => void): () => void;
}

export interface RunJobOptions {
  /** Session identifier for revision coalescing; newer jobs supersede older ones. */
  sessionKey?: string;
  /** Transferable buffers to pass zero-copy to the worker. */
  transfer?: Transferable[];
  /** Force inline execution regardless of worker availability. */
  inline?: boolean;
  /** Hard wall-clock budget (ms). On expiry, immediately terminates the worker so backtracking cannot hang. */
  timeoutMs?: number;
  /** Internal: suppress global lifecycle notifications for sub-jobs owned by a composite JobHandle. */
  silent?: boolean;
}

export interface WorkerLike {
  postMessage(message: WorkerInMessage, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<JobEvent>) => void) | null;
  onerror: ((event: ErrorEvent | { message?: string }) => void) | null;
  onmessageerror?: ((event: MessageEvent) => void) | null;
}

export type WorkerFactory = () => Promise<WorkerLike> | WorkerLike;

export interface WorkerPoolStatus {
  mode: "worker" | "inline";
  crashCount: number;
  fallbackReason: string | null;
  lastCrashMessage: string | null;
}

export interface JobLifecycleEvent {
  type: "started" | "progress" | "completed" | "failed" | "cancelled";
  jobId: string;
  kind: JobKind;
  sessionKey?: string;
  progress?: JobProgress;
  error?: Error;
  elapsedMs?: number;
  cancel?: () => void;
}

export interface JobManagerOptions {
  maxWorkers?: number;
  terminateGraceMs?: number;
  maxRespawns?: number;
  workerFactory?: WorkerFactory;
  forceInline?: boolean;
}

interface InternalJob<K extends JobKind = JobKind> {
  request: JobRequest<K>;
  sessionKey?: string;
  transfer?: Transferable[];
  inline: boolean;
  timeoutMs?: number;
  silent?: boolean;
  cancelled: boolean;
  settled: boolean;
  startedAt: number;
  progressListeners: Set<(p: JobProgress) => void>;
  resolve: (value: JobResultMap[K]) => void;
  reject: (err: Error) => void;
  slot?: WorkerSlot;
  terminateTimer?: ReturnType<typeof setTimeout>;
  budgetTimer?: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  worker: WorkerLike;
  busyJob: InternalJob | null;
  terminating: boolean;
}

let cachedWorkerCtor: (new () => Worker) | null | undefined;

async function createDefaultWorker(): Promise<WorkerLike> {
  if (typeof Worker === "undefined") {
    throw new Error("Web Workers are unavailable in this runtime");
  }
  if (cachedWorkerCtor === undefined) {
    // `?worker&inline` bundles the worker into a self-contained blob: URL so it
    // works identically under dev HTTP, production web builds, and Electron's
    // sandboxed `file://` origin without CORS or MIME errors.
    const mod = await import("@/workers/compare.worker?worker&inline");
    cachedWorkerCtor = mod.default;
  }
  if (!cachedWorkerCtor) {
    throw new Error("Comparison worker module failed to load");
  }
  return new cachedWorkerCtor() as unknown as WorkerLike;
}

export function defaultPoolSize(): number {
  const cores =
    typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number"
      ? navigator.hardwareConcurrency
      : 2;
  return Math.min(MAX_POOL_SIZE, Math.max(1, cores - 1));
}

export class JobManager {
  private readonly maxWorkers: number;
  private readonly terminateGraceMs: number;
  private readonly maxRespawns: number;
  private readonly workerFactory: WorkerFactory;

  private mode: "worker" | "inline";
  private crashCount = 0;
  private fallbackReason: string | null = null;
  private lastCrashMessage: string | null = null;
  private statusSnapshot: WorkerPoolStatus;

  private jobSeq = 0;
  private revisionSeq = 0;
  private spawningCount = 0;

  private readonly slots = new Set<WorkerSlot>();
  private readonly queue: InternalJob[] = [];
  private readonly activeInline = new Set<InternalJob>();
  private readonly latestBySession = new Map<string, { revision: number; job: InternalJob }>();
  private readonly statusListeners = new Set<(status: WorkerPoolStatus) => void>();
  private readonly lifecycleListeners = new Set<(event: JobLifecycleEvent) => void>();

  constructor(options: JobManagerOptions = {}) {
    this.maxWorkers = Math.max(1, Math.min(MAX_POOL_SIZE, options.maxWorkers ?? defaultPoolSize()));
    this.terminateGraceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
    this.maxRespawns = options.maxRespawns ?? 1;
    this.workerFactory = options.workerFactory ?? createDefaultWorker;
    const workersAvailable = !options.forceInline && (options.workerFactory !== undefined || typeof Worker !== "undefined");
    this.mode = workersAvailable ? "worker" : "inline";
    this.statusSnapshot = {
      mode: this.mode,
      crashCount: this.crashCount,
      fallbackReason: this.fallbackReason,
      lastCrashMessage: this.lastCrashMessage,
    };
  }

  getStatus(): WorkerPoolStatus {
    return this.statusSnapshot;
  }

  subscribeStatus(listener: (status: WorkerPoolStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  subscribeJobEvents(listener: (event: JobLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => {
      this.lifecycleListeners.delete(listener);
    };
  }

  /**
   * Observe a composite `JobHandle` (such as `startFolderScanJob`) so its full
   * lifecycle — including provider reading phases before worker dispatch — is
   * visible in Activity Center and cancellable from there.
   */
  observeExternalJob<T>(
    kind: JobKind,
    handle: JobHandle<T>,
    sessionKey?: string
  ): JobHandle<T> {
    const startedAt = Date.now();
    this.emitLifecycle({
      type: "started",
      jobId: handle.id,
      kind,
      sessionKey,
      cancel: () => handle.cancel(),
    });
    const unsubProgress = handle.onProgress((progress) => {
      this.emitLifecycle({
        type: "progress",
        jobId: handle.id,
        kind,
        sessionKey,
        progress,
      });
    });
    void handle.promise.then(
      () => {
        unsubProgress();
        this.emitLifecycle({
          type: "completed",
          jobId: handle.id,
          kind,
          sessionKey,
          elapsedMs: Math.max(0, Date.now() - startedAt),
        });
      },
      (err: unknown) => {
        unsubProgress();
        const error = err instanceof Error ? err : new Error(String(err));
        this.emitLifecycle({
          type: isCancelledError(error) ? "cancelled" : "failed",
          jobId: handle.id,
          kind,
          sessionKey,
          error,
          elapsedMs: Math.max(0, Date.now() - startedAt),
        });
      }
    );
    return handle;
  }

  private emitLifecycle(event: JobLifecycleEvent): void {
    for (const listener of this.lifecycleListeners) {
      try {
        listener(event);
      } catch {
        // Isolate observer errors from job execution.
      }
    }
  }

  private emitStatus(): void {
    this.statusSnapshot = {
      mode: this.mode,
      crashCount: this.crashCount,
      fallbackReason: this.fallbackReason,
      lastCrashMessage: this.lastCrashMessage,
    };
    for (const listener of this.statusListeners) {
      listener(this.statusSnapshot);
    }
  }

  runJob<K extends JobKind>(
    req: Omit<JobRequest<K>, "id" | "revision">,
    options?: RunJobOptions
  ): JobHandle<JobResultMap[K]> {
    const id = `job_${++this.jobSeq}`;
    const revision = ++this.revisionSeq;
    const request: JobRequest<K> = {
      id,
      kind: req.kind,
      revision,
      payload: req.payload,
      rulesVersion: req.rulesVersion,
    };

    const useInline = options?.inline === true || this.mode === "inline";
    const progressListeners = new Set<(p: JobProgress) => void>();

    let resolveFn!: (v: JobResultMap[K]) => void;
    let rejectFn!: (e: Error) => void;
    const promise = new Promise<JobResultMap[K]>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const job: InternalJob<K> = {
      request,
      sessionKey: options?.sessionKey,
      transfer: options?.transfer,
      inline: useInline,
      timeoutMs: options?.timeoutMs,
      silent: options?.silent,
      cancelled: false,
      settled: false,
      startedAt: Date.now(),
      progressListeners,
      resolve: resolveFn,
      reject: rejectFn,
    };

    if (!job.silent) {
      this.emitLifecycle({
        type: "started",
        jobId: id,
        kind: req.kind,
        sessionKey: options?.sessionKey,
        cancel: () => {
          this.cancelInternal(job as unknown as InternalJob);
        },
      });
    }

    if (options?.sessionKey) {
      const prev = this.latestBySession.get(options.sessionKey);
      this.latestBySession.set(options.sessionKey, {
        revision,
        job: job as unknown as InternalJob,
      });
      if (prev && !prev.job.settled) {
        this.cancelInternal(prev.job, "Superseded by newer comparison request");
      }
    }

    if (useInline) {
      this.startInline(job as unknown as InternalJob);
    } else {
      this.queue.push(job as unknown as InternalJob);
      this.pump();
    }

    return {
      id,
      promise,
      cancel: () => {
        this.cancelInternal(job as unknown as InternalJob);
      },
      onProgress: (cb) => {
        progressListeners.add(cb);
        return () => {
          progressListeners.delete(cb);
        };
      },
    };
  }

  runJobInline<K extends JobKind>(
    req: Omit<JobRequest<K>, "id" | "revision">,
    options?: Omit<RunJobOptions, "inline">
  ): JobHandle<JobResultMap[K]> {
    return this.runJob(req, { ...options, inline: true });
  }

  /** Terminate all workers and cancel queued/in-flight jobs. */
  dispose(): void {
    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.settleCancelled(job);
    }
    for (const slot of [...this.slots]) {
      slot.terminating = true;
      const busy = slot.busyJob;
      slot.busyJob = null;
      this.slots.delete(slot);
      try {
        slot.worker.terminate();
      } catch {
        // Ignore teardown errors.
      }
      if (busy) this.settleCancelled(busy);
    }
    for (const job of [...this.activeInline]) {
      job.cancelled = true;
    }
    this.latestBySession.clear();
  }

  private isSuperseded(job: InternalJob): boolean {
    if (!job.sessionKey) return false;
    const latest = this.latestBySession.get(job.sessionKey);
    return latest !== undefined && job.request.revision < latest.revision;
  }

  private clearSessionIfCurrent(job: InternalJob): void {
    if (!job.sessionKey) return;
    const latest = this.latestBySession.get(job.sessionKey);
    if (latest && latest.job === job) {
      this.latestBySession.delete(job.sessionKey);
    }
  }

  private emitProgress(job: InternalJob, progress: JobProgress): void {
    if (job.cancelled || job.settled || this.isSuperseded(job)) return;
    if (!job.silent) {
      this.emitLifecycle({
        type: "progress",
        jobId: job.request.id,
        kind: job.request.kind,
        sessionKey: job.sessionKey,
        progress,
      });
    }
    for (const cb of job.progressListeners) {
      cb(progress);
    }
  }

  private clearJobTimers(job: InternalJob): void {
    if (job.terminateTimer) {
      clearTimeout(job.terminateTimer);
      job.terminateTimer = undefined;
    }
    if (job.budgetTimer) {
      clearTimeout(job.budgetTimer);
      job.budgetTimer = undefined;
    }
  }

  private settleResult(job: InternalJob, data: unknown): void {
    if (job.settled) return;
    this.clearJobTimers(job);
    if (job.cancelled || this.isSuperseded(job)) {
      this.settleCancelled(job);
      return;
    }
    job.settled = true;
    job.progressListeners.clear();
    this.clearSessionIfCurrent(job);
    if (!job.silent) {
      this.emitLifecycle({
        type: "completed",
        jobId: job.request.id,
        kind: job.request.kind,
        sessionKey: job.sessionKey,
        elapsedMs: Math.max(0, Date.now() - job.startedAt),
      });
    }
    job.resolve(data as never);
  }

  private settleError(job: InternalJob, err: Error): void {
    if (job.settled) return;
    this.clearJobTimers(job);
    job.settled = true;
    job.progressListeners.clear();
    this.clearSessionIfCurrent(job);
    if (!job.silent) {
      this.emitLifecycle({
        type: isCancelledError(err) ? "cancelled" : "failed",
        jobId: job.request.id,
        kind: job.request.kind,
        sessionKey: job.sessionKey,
        error: err,
        elapsedMs: Math.max(0, Date.now() - job.startedAt),
      });
    }
    job.reject(err);
  }

  private settleCancelled(job: InternalJob, reason?: string): void {
    this.settleError(job, new CancelledError(job.request.id, reason));
  }

  private cancelInternal(job: InternalJob, reason?: string): void {
    if (job.settled) return;
    job.cancelled = true;
    job.progressListeners.clear();

    // Case 1: still queued.
    const idx = this.queue.indexOf(job);
    if (idx >= 0) {
      this.queue.splice(idx, 1);
      this.settleCancelled(job, reason);
      return;
    }

    // Case 2: running inline.
    if (job.inline) {
      // Inline executor checks `isCancelled()` cooperatively; also reject promptly
      // if it has not settled yet after cancellation.
      return;
    }

    // Case 3: running on a worker.
    const slot = job.slot;
    if (!slot) {
      this.settleCancelled(job, reason);
      return;
    }

    try {
      slot.worker.postMessage({ type: "cancel", id: job.request.id });
    } catch {
      // Worker already dead; terminate immediately.
      this.forceTerminateSlot(slot, job, reason);
      return;
    }

    if (!job.terminateTimer) {
      job.terminateTimer = setTimeout(() => {
        job.terminateTimer = undefined;
        if (!job.settled && slot.busyJob === job) {
          this.forceTerminateSlot(slot, job, reason);
        }
      }, this.terminateGraceMs);
    }
  }

  private forceTerminateSlot(
    slot: WorkerSlot,
    job: InternalJob,
    reason?: string,
    overrideError?: Error
  ): void {
    slot.terminating = true;
    slot.busyJob = null;
    job.slot = undefined;
    this.slots.delete(slot);
    try {
      slot.worker.terminate();
    } catch {
      // Ignore termination errors.
    }
    if (overrideError) {
      this.settleError(job, overrideError);
    } else {
      this.settleCancelled(job, reason);
    }
    this.pump();
  }

  private startInline(job: InternalJob): void {
    this.activeInline.add(job);
    void executeJob(job.request, {
      isCancelled: () => job.cancelled || this.isSuperseded(job),
      onProgress: (p) => this.emitProgress(job, p),
    })
      .then((result) => {
        this.activeInline.delete(job);
        this.settleResult(job, result);
      })
      .catch((err: unknown) => {
        this.activeInline.delete(job);
        if (job.cancelled || this.isSuperseded(job) || isCancelledError(err)) {
          this.settleCancelled(job);
          return;
        }
        this.settleError(job, err instanceof Error ? err : new Error(String(err)));
      });
  }

  private pump(): void {
    while (this.queue.length > 0) {
      if (this.mode === "inline") {
        const next = this.queue.shift()!;
        next.inline = true;
        this.startInline(next);
        continue;
      }

      const idleSlot = this.findIdleSlot();
      if (idleSlot) {
        const next = this.queue.shift()!;
        if (next.cancelled || this.isSuperseded(next)) {
          this.settleCancelled(next);
          continue;
        }
        this.dispatchToSlot(idleSlot, next);
        continue;
      }

      if (this.slots.size + this.spawningCount < this.maxWorkers) {
        this.spawnSlot();
      }
      break;
    }
  }

  private findIdleSlot(): WorkerSlot | null {
    for (const slot of this.slots) {
      if (!slot.busyJob && !slot.terminating) return slot;
    }
    return null;
  }

  private spawnSlot(): void {
    this.spawningCount++;
    void Promise.resolve()
      .then(() => this.workerFactory())
      .then((worker) => {
        this.spawningCount--;
        if (this.mode === "inline") {
          try {
            worker.terminate();
          } catch {
            // Ignore.
          }
          this.pump();
          return;
        }
        const slot: WorkerSlot = {
          worker,
          busyJob: null,
          terminating: false,
        };
        this.attachWorkerHandlers(slot);
        this.slots.add(slot);
        this.pump();
      })
      .catch((err: unknown) => {
        this.spawningCount--;
        const message = err instanceof Error ? err.message : String(err);
        this.switchToInlineFallback(
          `Failed to start comparison worker (${message}). Running comparisons in fallback mode for this session.`,
          message
        );
      });
  }

  private attachWorkerHandlers(slot: WorkerSlot): void {
    slot.worker.onmessage = (event: MessageEvent<JobEvent>) => {
      if (slot.terminating) return;
      const msg = event.data;
      const job = slot.busyJob;
      if (!job || !msg || msg.id !== job.request.id) return;

      switch (msg.type) {
        case "accepted":
          break;
        case "progress":
          this.emitProgress(job, { done: msg.done, total: msg.total, phase: msg.phase });
          break;
        case "partial":
          break;
        case "result":
          slot.busyJob = null;
          job.slot = undefined;
          this.settleResult(job, msg.data);
          this.pump();
          break;
        case "cancelled":
          slot.busyJob = null;
          job.slot = undefined;
          this.settleCancelled(job);
          this.pump();
          break;
        case "error":
          slot.busyJob = null;
          job.slot = undefined;
          this.settleError(job, deserializeError(msg.error));
          this.pump();
          break;
      }
    };

    const onCrash = (rawMessage?: string) => {
      if (slot.terminating) return;
      this.handleWorkerCrash(slot, rawMessage || "Comparison worker crashed");
    };

    slot.worker.onerror = (ev) => {
      const message =
        typeof ev === "object" && ev !== null && "message" in ev && typeof ev.message === "string"
          ? ev.message
          : "Comparison worker crashed";
      onCrash(message);
    };

    if ("onmessageerror" in slot.worker) {
      slot.worker.onmessageerror = () => onCrash("Comparison worker message deserialization failed");
    }
  }

  private dispatchToSlot(slot: WorkerSlot, job: InternalJob): void {
    slot.busyJob = job;
    job.slot = slot;
    if (typeof job.timeoutMs === "number" && job.timeoutMs > 0) {
      const budget = job.timeoutMs;
      job.budgetTimer = setTimeout(() => {
        job.budgetTimer = undefined;
        if (!job.settled && slot.busyJob === job) {
          this.forceTerminateSlot(
            slot,
            job,
            undefined,
            new JobTimeoutError(
              budget,
              `Search timed out after ${(budget / 1000).toFixed(1)}s and the worker was terminated.`
            )
          );
        }
      }, budget);
    }
    const transfer = job.transfer ?? collectTransferables(job.request);
    try {
      if (transfer.length > 0) {
        slot.worker.postMessage({ type: "run", request: job.request }, transfer);
      } else {
        slot.worker.postMessage({ type: "run", request: job.request });
      }
    } catch (err: unknown) {
      this.clearJobTimers(job);
      slot.busyJob = null;
      job.slot = undefined;
      this.settleError(job, err instanceof Error ? err : new Error(String(err)));
      this.pump();
    }
  }

  private handleWorkerCrash(crashedSlot: WorkerSlot, message: string): void {
    this.crashCount++;
    this.lastCrashMessage = message;

    // Collect every in-flight job across the pool and reject with WorkerCrashedError.
    const inFlight: InternalJob[] = [];
    if (crashedSlot.busyJob) {
      inFlight.push(crashedSlot.busyJob);
      crashedSlot.busyJob.slot = undefined;
      crashedSlot.busyJob = null;
    }

    crashedSlot.terminating = true;
    this.slots.delete(crashedSlot);
    try {
      crashedSlot.worker.terminate();
    } catch {
      // Ignore teardown errors.
    }

    if (this.crashCount <= this.maxRespawns) {
      // Reject all currently in-flight jobs and respawn once.
      for (const slot of this.slots) {
        if (slot.busyJob) {
          inFlight.push(slot.busyJob);
          slot.busyJob.slot = undefined;
          slot.busyJob = null;
          slot.terminating = true;
          this.slots.delete(slot);
          try {
            slot.worker.terminate();
          } catch {
            // Ignore.
          }
        }
      }
      for (const job of inFlight) {
        this.settleError(job, new WorkerCrashedError(message));
      }
      this.emitStatus();
      // Respawn once eagerly so the next job runs on a clean worker.
      if (this.queue.length > 0) {
        this.pump();
      } else {
        this.spawnSlot();
      }
      return;
    }

    // Second crash (respawned worker failed too): fall back to inline for the session.
    for (const slot of [...this.slots]) {
      slot.terminating = true;
      if (slot.busyJob) {
        inFlight.push(slot.busyJob);
        slot.busyJob.slot = undefined;
        slot.busyJob = null;
      }
      this.slots.delete(slot);
      try {
        slot.worker.terminate();
      } catch {
        // Ignore.
      }
    }

    this.mode = "inline";
    this.fallbackReason =
      "Background comparison worker crashed repeatedly. Using inline fallback mode for this session.";
    this.emitStatus();

    for (const job of inFlight) {
      this.settleError(job, new WorkerCrashedError(message));
    }
    this.pump();
  }

  private switchToInlineFallback(reason: string, crashMessage: string): void {
    this.mode = "inline";
    this.fallbackReason = reason;
    this.lastCrashMessage = crashMessage;
    for (const slot of [...this.slots]) {
      slot.terminating = true;
      if (slot.busyJob) {
        const job = slot.busyJob;
        slot.busyJob = null;
        job.slot = undefined;
        this.settleError(job, new WorkerCrashedError(crashMessage));
      }
      this.slots.delete(slot);
      try {
        slot.worker.terminate();
      } catch {
        // Ignore.
      }
    }
    this.emitStatus();
    this.pump();
  }
}

export interface DebouncedJobScheduler<T> {
  schedule(run: () => JobHandle<T>): Promise<T>;
  cancel(): void;
}

/**
 * Debounce rapid text edits (default 150 ms) while cancelling any previously
 * scheduled timer or in-flight job handle.
 */
export function createDebouncedJobScheduler<T>(
  delayMs: number = DEBOUNCE_TEXT_MS
): DebouncedJobScheduler<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingReject: ((err: Error) => void) | null = null;
  let activeHandle: JobHandle<T> | null = null;

  const cancelPending = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pendingReject) {
      const reject = pendingReject;
      pendingReject = null;
      reject(new CancelledError(undefined, "Debounced comparison superseded"));
    }
    if (activeHandle) {
      const handle = activeHandle;
      activeHandle = null;
      handle.cancel();
    }
  };

  return {
    schedule(run: () => JobHandle<T>): Promise<T> {
      cancelPending();
      return new Promise<T>((resolve, reject) => {
        pendingReject = reject;
        timer = setTimeout(() => {
          timer = undefined;
          pendingReject = null;
          const handle = run();
          activeHandle = handle;
          handle.promise.then(
            (val) => {
              if (activeHandle === handle) activeHandle = null;
              resolve(val);
            },
            (err) => {
              if (activeHandle === handle) activeHandle = null;
              reject(err);
            }
          );
        }, delayMs);
      });
    },
    cancel: cancelPending,
  };
}

let defaultManager: JobManager | null = null;

export function getJobManager(): JobManager {
  if (!defaultManager) {
    defaultManager = new JobManager();
  }
  return defaultManager;
}

export function runJob<K extends JobKind>(
  req: Omit<JobRequest<K>, "id" | "revision">,
  options?: RunJobOptions
): JobHandle<JobResultMap[K]> {
  return getJobManager().runJob(req, options);
}

export function runJobInline<K extends JobKind>(
  req: Omit<JobRequest<K>, "id" | "revision">,
  options?: Omit<RunJobOptions, "inline">
): JobHandle<JobResultMap[K]> {
  return getJobManager().runJobInline(req, options);
}

export function getWorkerPoolStatus(): WorkerPoolStatus {
  return getJobManager().getStatus();
}

export function subscribeWorkerPoolStatus(listener: (status: WorkerPoolStatus) => void): () => void {
  return getJobManager().subscribeStatus(listener);
}

export function subscribeJobEvents(listener: (event: JobLifecycleEvent) => void): () => void {
  return getJobManager().subscribeJobEvents(listener);
}
