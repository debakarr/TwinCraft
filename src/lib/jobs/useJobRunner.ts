import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  getWorkerPoolStatus,
  subscribeWorkerPoolStatus,
  type JobHandle,
  type WorkerPoolStatus,
} from "./manager";
import { isCancelledError, type JobProgress } from "./protocol";

/**
 * UX contract: status bar shows phase + percentage only for scans over 200 ms;
 * shorter jobs stay silent to avoid flicker.
 */
export const PROGRESS_VISIBLE_DELAY_MS = 200;

export function useWorkerPoolStatus(): WorkerPoolStatus {
  return useSyncExternalStore(
    subscribeWorkerPoolStatus,
    getWorkerPoolStatus,
    getWorkerPoolStatus
  );
}

export interface JobRunnerState {
  running: boolean;
  /** Non-null only after a job has been running for > 200 ms. */
  visibleProgress: JobProgress | null;
  /** True when the user cancelled a running job while a previous result stays visible. */
  stale: boolean;
  cancel: () => void;
  clearStale: () => void;
  /**
   * Track a newly started `JobHandle`. Automatically cancels any previous handle
   * owned by this hook, manages the 200 ms progress visibility delay, and returns
   * `null` on cancellation (while marking `stale` if `hasPreviousResult` is true).
   */
  track: <T>(handle: JobHandle<T>, hasPreviousResult: boolean) => Promise<T | null>;
}

export function useJobRunner(): JobRunnerState {
  const [running, setRunning] = useState(false);
  const [visibleProgress, setVisibleProgress] = useState<JobProgress | null>(null);
  const [stale, setStale] = useState(false);

  const activeHandleRef = useRef<JobHandle<unknown> | null>(null);
  const progressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestProgressRef = useRef<JobProgress | null>(null);
  const visibleRef = useRef(false);
  const mountedRef = useRef(true);

  const clearProgressTimer = useCallback(() => {
    if (progressTimerRef.current !== null) {
      clearTimeout(progressTimerRef.current);
      progressTimerRef.current = null;
    }
    visibleRef.current = false;
    latestProgressRef.current = null;
    if (mountedRef.current) setVisibleProgress(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (progressTimerRef.current !== null) {
        clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      activeHandleRef.current?.cancel();
      activeHandleRef.current = null;
    };
  }, []);

  const cancel = useCallback(() => {
    const handle = activeHandleRef.current;
    if (!handle) return;
    handle.cancel();
  }, []);

  const clearStale = useCallback(() => {
    setStale(false);
  }, []);

  const track = useCallback(
    async <T,>(handle: JobHandle<T>, hasPreviousResult: boolean): Promise<T | null> => {
      // Cancel any previous job belonging to this view.
      const prev = activeHandleRef.current;
      if (prev && prev !== handle) {
        prev.cancel();
      }
      activeHandleRef.current = handle as JobHandle<unknown>;

      if (progressTimerRef.current !== null) {
        clearTimeout(progressTimerRef.current);
      }
      visibleRef.current = false;
      latestProgressRef.current = { done: 0, total: 100, phase: "comparing" };
      setRunning(true);
      setVisibleProgress(null);

      progressTimerRef.current = setTimeout(() => {
        progressTimerRef.current = null;
        if (!mountedRef.current || activeHandleRef.current !== (handle as JobHandle<unknown>)) {
          return;
        }
        visibleRef.current = true;
        setVisibleProgress(latestProgressRef.current ?? { done: 0, total: 100, phase: "comparing" });
      }, PROGRESS_VISIBLE_DELAY_MS);

      const unsub = handle.onProgress((p) => {
        if (!mountedRef.current || activeHandleRef.current !== (handle as JobHandle<unknown>)) {
          return;
        }
        latestProgressRef.current = p;
        if (visibleRef.current) {
          setVisibleProgress(p);
        }
      });

      try {
        const result = await handle.promise;
        if (mountedRef.current && activeHandleRef.current === (handle as JobHandle<unknown>)) {
          activeHandleRef.current = null;
          clearProgressTimer();
          setRunning(false);
          setStale(false);
        }
        return result;
      } catch (err) {
        const isCurrent = activeHandleRef.current === (handle as JobHandle<unknown>);
        if (mountedRef.current && isCurrent) {
          activeHandleRef.current = null;
          clearProgressTimer();
          setRunning(false);
        }
        if (isCancelledError(err)) {
          if (mountedRef.current && isCurrent && hasPreviousResult) {
            setStale(true);
          }
          return null;
        }
        throw err;
      } finally {
        unsub();
      }
    },
    [clearProgressTimer]
  );

  return { running, visibleProgress, stale, cancel, clearStale, track };
}
