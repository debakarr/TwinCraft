import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  activityStore,
  appErrorToEventInput,
  appLogger,
  redactText,
  registerSessionRecovery,
  toAppError,
  type ActivityStoreSnapshot,
  type AppEvent,
  type EventCategory,
  type EventSeverity,
  type RecoveryKind,
} from "@/lib/feedback";

const subscribeActivity = (cb: () => void) => activityStore.subscribe(cb);
const getActivitySnapshot = () => activityStore.getSnapshot();
const subscribeJobs = (cb: () => void) => activityStore.subscribeJobs(cb);
const getJobsSnapshot = () => activityStore.getActiveJobsSnapshot();

export function useActivitySnapshot(): ActivityStoreSnapshot {
  return useSyncExternalStore(subscribeActivity, getActivitySnapshot, getActivitySnapshot);
}

export function useActiveJobs(): readonly AppEvent[] {
  return useSyncExternalStore(subscribeJobs, getJobsSnapshot, getJobsSnapshot);
}

export interface UseSessionFeedbackOptions {
  sessionId: string;
  category?: EventCategory;
  operation?: string;
  onRetry?: () => void | Promise<void>;
  onRepick?: (side?: "left" | "right" | "base") => void | Promise<void>;
  onReload?: () => void | Promise<void>;
  onResetView?: () => void | Promise<void>;
}

export interface ReportErrorOptions {
  operation?: string;
  category?: EventCategory;
  toast?: boolean;
  items?: readonly string[];
  dedupeKey?: string;
  onRetry?: () => void | Promise<void>;
  onRepick?: () => void | Promise<void>;
}

export interface ReportStatusOptions {
  severity?: Extract<EventSeverity, "info" | "success" | "warning">;
  category?: EventCategory;
  toast?: boolean;
  dedupeKey?: string;
}

export interface SessionFeedbackHandle {
  /** Active error summary for this session (persists across navigation via activityStore). */
  error: string | null;
  /** Event id of the active error for direct "Show details" links. */
  errorEventId: string | null;
  /** Active status summary for this session (persists across navigation via activityStore). */
  statusMsg: string | null;
  /** Drop-in replacement for local `setError`; normalizes & pushes to `activityStore`. */
  setError: (err: unknown, opts?: ReportErrorOptions) => void;
  /** Drop-in replacement for local `setStatusMsg`; pushes to `activityStore` without toast spam. */
  setStatusMsg: (msg: string | null, opts?: ReportStatusOptions) => void;
  /** Report a multi-item sync result without truncating the failed items list. */
  reportSyncOutcome: (opts: {
    summary: string;
    errors: readonly string[];
    onRetry?: () => void | Promise<void>;
  }) => void;
  openErrorDetails: () => void;
}

/**
 * Shared view feedback hook (#35):
 * Replaces per-view `useState` error/status strings so errors and results flow
 * through `activityStore`, carry typed error codes + recovery actions, and
 * survive navigating away and back.
 */
export function useSessionFeedback(
  options: UseSessionFeedbackOptions
): SessionFeedbackHandle {
  const { sessionId, category = "comparison", operation = "session.operation" } = options;
  const subscribeSession = useCallback(
    (cb: () => void) => activityStore.subscribeSessionFeedback(sessionId, cb),
    [sessionId]
  );
  const getSessionSnap = useCallback(
    () => activityStore.getSessionFeedbackSnapshot(sessionId),
    [sessionId]
  );
  const sessionSnap = useSyncExternalStore(subscribeSession, getSessionSnap, getSessionSnap);

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  // Register live recovery handlers for this session while mounted.
  useEffect(() => {
    return registerSessionRecovery(sessionId, {
      retry: () => callbacksRef.current.onRetry?.(),
      repick: (side) => callbacksRef.current.onRepick?.(side),
      reload: () => callbacksRef.current.onReload?.(),
      resetView: () => callbacksRef.current.onResetView?.(),
    });
  }, [sessionId]);

  const activeError = sessionSnap.error;
  const activeStatus = sessionSnap.status;

  const setError = useCallback(
    (err: unknown, opts?: ReportErrorOptions) => {
      if (err === null || err === undefined || err === "") {
        activityStore.setSessionError(sessionId, null);
        return;
      }

      const op = opts?.operation ?? operation;
      const cat = opts?.category ?? category;
      const appErr = toAppError(err, { operation: op, sessionId });

      // Never classify cancellations as errors.
      if (appErr.kind === "cancelled") {
        appLogger.info(op, { code: appErr.code, sessionId });
        activityStore.setSessionError(sessionId, null);
        return;
      }

      const summary =
        typeof err === "string"
          ? redactText(err)
          : appErr.detail && !appErr.detail.includes("\n")
            ? appErr.detail
            : appErr.message;

      appLogger.error(op, {
        code: appErr.code,
        sessionId,
        message: appErr.detail ?? appErr.message,
      });

      const handlers: Partial<Record<RecoveryKind, () => void | Promise<void>>> = {};
      if (opts?.onRetry) handlers.retry = opts.onRetry;
      if (opts?.onRepick) handlers["re-pick"] = opts.onRepick;

      const eventId = activityStore.push(
        appErrorToEventInput(appErr, {
          category: cat,
          sessionId,
          toast: opts?.toast ?? true,
          items: opts?.items,
          dedupeKey: opts?.dedupeKey ?? `${cat}:${appErr.code}:${sessionId}:${summary.slice(0, 60)}`,
          handlers,
        })
      );

      activityStore.setSessionError(sessionId, {
        eventId,
        summary,
        code: appErr.code,
      });
    },
    [sessionId, category, operation]
  );

  const setStatusMsg = useCallback(
    (msg: string | null, opts?: ReportStatusOptions) => {
      if (msg === null || msg === "") {
        activityStore.setSessionStatus(sessionId, null);
        return;
      }
      const safe = redactText(msg);
      const severity = opts?.severity ?? "info";
      const cat = opts?.category ?? category;
      const eventId = activityStore.push({
        severity,
        category: cat,
        titleKey: "feedback.raw",
        values: { text: safe },
        sessionId,
        dedupeKey: opts?.dedupeKey ?? `status:${cat}:${sessionId}:${safe.slice(0, 60)}`,
        toast: opts?.toast ?? false,
        read: true,
      });
      activityStore.setSessionStatus(sessionId, { eventId, summary: safe });
    },
    [sessionId, category]
  );

  const reportSyncOutcome = useCallback(
    (opts: {
      summary: string;
      errors: readonly string[];
      onRetry?: () => void | Promise<void>;
    }) => {
      const safeSummary = redactText(opts.summary);
      if (opts.errors.length === 0) {
        const eventId = activityStore.push({
          severity: "success",
          category: "sync",
          titleKey: "feedback.sync.complete",
          values: { summary: safeSummary },
          sessionId,
          toast: false,
          read: true,
        });
        activityStore.setSessionStatus(sessionId, { eventId, summary: safeSummary });
        activityStore.setSessionError(sessionId, null);
        return;
      }

      // Preserve ALL failed items — never truncate with `.slice(0, 3)`.
      const eventId = activityStore.push({
        severity: "error",
        category: "sync",
        titleKey: "feedback.sync.partialFailure",
        messageKey: "feedback.raw",
        values: { count: opts.errors.length, text: safeSummary },
        items: opts.errors,
        code: "ERR_SYNC_PARTIAL",
        sessionId,
        sticky: true,
        toast: true,
        actions: [
          {
            id: "sync-retry",
            labelKey: "feedback.action.retry",
            kind: "primary",
            recoveryKind: "retry",
            ...(opts.onRetry ? { handler: opts.onRetry } : {}),
            dismissOnSuccess: true,
          },
        ],
      });

      activityStore.setSessionStatus(sessionId, { eventId, summary: safeSummary });
      activityStore.setSessionError(sessionId, {
        eventId,
        summary: `${opts.errors.length} item(s) failed during sync`,
        code: "ERR_SYNC_PARTIAL",
      });
    },
    [sessionId]
  );

  const openErrorDetails = useCallback(() => {
    if (activeError?.eventId) {
      activityStore.openEventDetails(activeError.eventId);
    } else {
      activityStore.setPanelOpen(true);
    }
  }, [activeError?.eventId]);

  return {
    error: activeError?.summary ?? null,
    errorEventId: activeError?.eventId ?? null,
    statusMsg: activeStatus?.summary ?? null,
    setError,
    setStatusMsg,
    reportSyncOutcome,
    openErrorDetails,
  };
}
