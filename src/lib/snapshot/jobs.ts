/**
 * Jobs-layer orchestration for folder snapshot capture and verification (issue #24).
 *
 * Returns standard `JobHandle<T>` handles compatible with `useJobRunner()`,
 * providing streaming progress, cooperative `AbortSignal` cancellation, and
 * `CancelledError` semantics without duplicating worker/job plumbing.
 */
import { CancelledError, type JobProgress } from "@/lib/jobs/protocol";
import type { JobHandle } from "@/lib/jobs/manager";
import { isFsError } from "@/lib/fs/errors";
import type { FsPath, ProviderRegistry } from "@/lib/fs/types";
import {
  captureSnapshotBlob,
  saveSnapshotToPath,
  type CaptureSnapshotOptions,
  type CaptureSummary,
  type SaveSnapshotOptions,
  type SaveSnapshotResult,
} from "./capture";
import {
  verifySnapshot,
  type VerifySnapshotOptions,
  type VerifySnapshotResult,
} from "./compare";
import { isSnapshotError, type SnapshotFooter, type SnapshotHeader } from "./format";
import { openSnapshotFromPath, type SnapshotReader } from "./reader";

let snapshotJobSeq = 0;

function isAbortLike(err: unknown, aborted: boolean): boolean {
  if (aborted) return true;
  if (isSnapshotError(err) && err.code === "CANCELED") return true;
  if (isFsError(err) && err.code === "ECANCELED") return true;
  return false;
}

export interface SnapshotCaptureBlobJobOutput {
  blob: Blob;
  bytes: Uint8Array;
  header: SnapshotHeader;
  footer: SnapshotFooter;
  summary: CaptureSummary;
}

export interface SnapshotCaptureJobInput
  extends Omit<CaptureSnapshotOptions, "signal" | "onProgress"> {
  root: FsPath;
  /** Optional destination `FsPath` to stream directly through `@/lib/fs`. */
  destPath?: FsPath;
  /** Enforce session lock write guard when `destPath` targets a locked session. */
  locked?: boolean;
}

export type SnapshotCaptureJobResult =
  | ({ mode: "saved" } & SaveSnapshotResult)
  | ({ mode: "blob" } & SnapshotCaptureBlobJobOutput);

/**
 * Start a streaming, cancellable snapshot capture job through the jobs layer.
 * When `destPath` is provided, streams directly into `provider.write()` with
 * atomic abort on cancellation; otherwise produces a gzipped `Blob`.
 */
export function startSnapshotCaptureJob(
  input: SnapshotCaptureJobInput
): JobHandle<SnapshotCaptureJobResult> {
  const jobId = `snap_capture_${++snapshotJobSeq}`;
  const abortCtrl = new AbortController();
  const listeners = new Set<(p: JobProgress) => void>();
  let cancelled = false;

  const emit = (p: JobProgress) => {
    if (cancelled) return;
    for (const cb of listeners) cb(p);
  };

  const promise = (async (): Promise<SnapshotCaptureJobResult> => {
    await Promise.resolve();
    if (cancelled) throw new CancelledError(jobId, "Snapshot capture cancelled");

    emit({ done: 0, total: 0, phase: "capturing", bytesRead: 0 });

    const commonOpts: SaveSnapshotOptions = {
      includeCrc32: input.includeCrc32,
      followSymlinks: input.followSymlinks,
      includeEmptyDirs: input.includeEmptyDirs,
      includeHidden: input.includeHidden,
      annotations: input.annotations,
      rootDisplayName: input.rootDisplayName,
      createdAt: input.createdAt,
      tool: input.tool,
      registry: input.registry,
      locked: input.locked,
      signal: abortCtrl.signal,
      onProgress: (done, total, info) => {
        emit({
          done,
          total: total ?? 0,
          phase: input.includeCrc32 ? "hashing" : "capturing",
          bytesRead: info?.bytesHashed ?? 0,
          currentPath: info?.currentPath,
        });
      },
    };

    try {
      if (input.destPath) {
        const res = await saveSnapshotToPath(input.root, input.destPath, commonOpts);
        if (cancelled) throw new CancelledError(jobId, "Snapshot capture cancelled");
        return { mode: "saved", ...res };
      }
      const res = await captureSnapshotBlob(input.root, commonOpts);
      if (cancelled) throw new CancelledError(jobId, "Snapshot capture cancelled");
      return { mode: "blob", ...res };
    } catch (err) {
      if (isAbortLike(err, cancelled)) {
        throw new CancelledError(jobId, "Snapshot capture cancelled");
      }
      throw err;
    }
  })();

  return {
    id: jobId,
    promise,
    cancel() {
      cancelled = true;
      abortCtrl.abort();
      listeners.clear();
    },
    onProgress(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

export interface SnapshotVerifyJobInput
  extends Omit<VerifySnapshotOptions, "signal" | "onProgress"> {
  /** Either an already-opened `SnapshotReader` or a provider `FsPath` to a `.dvgsnap` file. */
  snapshot: SnapshotReader | FsPath;
  liveRoot: FsPath;
  registry?: ProviderRegistry;
}

/**
 * Start a streaming, cancellable snapshot verification job through the jobs layer.
 */
export function startSnapshotVerifyJob(
  input: SnapshotVerifyJobInput
): JobHandle<VerifySnapshotResult> {
  const jobId = `snap_verify_${++snapshotJobSeq}`;
  const abortCtrl = new AbortController();
  const listeners = new Set<(p: JobProgress) => void>();
  let cancelled = false;

  const emit = (p: JobProgress) => {
    if (cancelled) return;
    for (const cb of listeners) cb(p);
  };

  const promise = (async (): Promise<VerifySnapshotResult> => {
    await Promise.resolve();
    if (cancelled) throw new CancelledError(jobId, "Snapshot verification cancelled");

    emit({ done: 0, total: 0, phase: "opening", bytesRead: 0 });
    try {
      const reader =
        typeof input.snapshot === "string"
          ? await openSnapshotFromPath(input.snapshot, {
              registry: input.registry,
              signal: abortCtrl.signal,
            })
          : input.snapshot;
      if (cancelled) throw new CancelledError(jobId, "Snapshot verification cancelled");

      const totalHint = reader.entryCount ?? 0;
      const result = await verifySnapshot(reader, input.liveRoot, {
        ...input,
        signal: abortCtrl.signal,
        onProgress: (p) => {
          emit({
            done: p.done,
            total: totalHint,
            phase: input.verifyContent ? "verifying" : "comparing",
            bytesRead: p.bytesHashed,
            currentPath: p.currentPath,
          });
        },
      });
      if (cancelled) throw new CancelledError(jobId, "Snapshot verification cancelled");
      return result;
    } catch (err) {
      if (isAbortLike(err, cancelled)) {
        throw new CancelledError(jobId, "Snapshot verification cancelled");
      }
      throw err;
    }
  })();

  return {
    id: jobId,
    promise,
    cancel() {
      cancelled = true;
      abortCtrl.abort();
      listeners.clear();
    },
    onProgress(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}
