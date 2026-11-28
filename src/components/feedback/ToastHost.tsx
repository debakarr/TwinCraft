import { clsx } from "clsx";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  OctagonAlert,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import {
  activityStore,
  executeEventAction,
  resolveEventMessage,
  resolveEventTitle,
  tf,
  type AppEvent,
  type EventSeverity,
  type ToastItem,
} from "@/lib/feedback";
import { useActivitySnapshot } from "./hooks";
import { useLocale } from "@/lib/i18n";

function SeverityIcon({ severity, size = 15 }: { severity: EventSeverity; size?: number }) {
  switch (severity) {
    case "success":
      return <CheckCircle2 size={size} className="shrink-0 text-emerald-500" aria-hidden="true" />;
    case "warning":
      return <AlertTriangle size={size} className="shrink-0 text-amber-500" aria-hidden="true" />;
    case "error":
      return <AlertCircle size={size} className="shrink-0 text-red-500" aria-hidden="true" />;
    case "critical":
      return <OctagonAlert size={size} className="shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />;
    default:
      return <Info size={size} className="shrink-0 text-tc-blue" aria-hidden="true" />;
  }
}

function borderAccentFor(severity: EventSeverity): string {
  switch (severity) {
    case "success":
      return "border-l-emerald-500";
    case "warning":
      return "border-l-amber-500";
    case "error":
      return "border-l-red-500";
    case "critical":
      return "border-l-red-600";
    default:
      return "border-l-tc-blue";
  }
}

interface ToastCardProps {
  toast: ToastItem;
  event: AppEvent;
}

function ToastCard({ toast, event }: ToastCardProps) {
  const remainingRef = useRef<number | null>(toast.durationMs);
  const startedAtRef = useRef<number>(Date.now());
  const pausedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const startTimer = useCallback(() => {
    clearTimer();
    const ms = remainingRef.current;
    if (ms === null || pausedRef.current) return;
    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      activityStore.dismissToast(event.id);
    }, Math.max(0, ms));
  }, [clearTimer, event.id]);

  // Reset countdown whenever event occurrence count or createdAt refreshes.
  useEffect(() => {
    remainingRef.current = toast.durationMs;
    if (!pausedRef.current) {
      startTimer();
    }
    return clearTimer;
  }, [toast.durationMs, toast.createdAt, event.occurrences, startTimer, clearTimer]);

  const pauseTimer = useCallback(() => {
    if (pausedRef.current) return;
    pausedRef.current = true;
    if (remainingRef.current !== null) {
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(500, remainingRef.current - elapsed);
    }
    clearTimer();
  }, [clearTimer]);

  const resumeTimer = useCallback(() => {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    startTimer();
  }, [startTimer]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      activityStore.dismissToast(event.id);
    }
  };

  const title = resolveEventTitle(event);
  const message = resolveEventMessage(event);
  const primaryAction = event.actions?.[0];
  const secondaryAction = event.actions?.[1];
  const isCritical = event.severity === "critical";

  return (
    <div
      role={isCritical ? "alert" : "status"}
      aria-live={isCritical ? "assertive" : "polite"}
      aria-atomic="true"
      data-testid="activity-toast"
      data-severity={event.severity}
      data-event-id={event.id}
      tabIndex={-1}
      onMouseEnter={pauseTimer}
      onMouseLeave={resumeTimer}
      onFocus={pauseTimer}
      onBlur={resumeTimer}
      onKeyDown={handleKeyDown}
      className={clsx(
        "pointer-events-auto flex flex-col gap-1.5 rounded-lg border border-tc-border border-l-4 bg-tc-panel p-3 text-xs text-tc-text shadow-lg motion-safe:animate-slide-in",
        borderAccentFor(event.severity)
      )}
    >
      <div className="flex items-start gap-2">
        <div className="mt-0.5">
          <SeverityIcon severity={event.severity} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-semibold">{title}</span>
            {event.occurrences && event.occurrences > 1 && (
              <span
                data-testid="toast-occurrences"
                className="shrink-0 rounded-full bg-tc-border px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-tc-text"
              >
                ×{event.occurrences}
              </span>
            )}
          </div>
          {message && (
            <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-tc-text-muted">
              {message}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => activityStore.dismissToast(event.id)}
          aria-label={tf("feedback.action.dismiss")}
          data-testid="toast-dismiss-btn"
          className="toolbar-btn -mr-1 -mt-1 rounded p-1 text-tc-text-muted hover:text-tc-text"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 pl-6">
        {primaryAction && (
          <button
            type="button"
            data-testid="toast-primary-action"
            onClick={() =>
              void executeEventAction(primaryAction, {
                sessionId: event.sessionId,
                eventId: event.id,
              })
            }
            className={clsx(
              "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
              primaryAction.kind === "destructive"
                ? "bg-red-600 text-white hover:bg-red-700"
                : "bg-tc-blue text-white hover:bg-tc-blue-dark"
            )}
          >
            {tf(primaryAction.labelKey)}
          </button>
        )}
        {secondaryAction && (
          <button
            type="button"
            data-testid="toast-secondary-action"
            onClick={() =>
              void executeEventAction(secondaryAction, {
                sessionId: event.sessionId,
                eventId: event.id,
              })
            }
            className="rounded border border-tc-border px-2 py-0.5 text-[11px] font-medium text-tc-text hover:bg-tc-bg"
          >
            {tf(secondaryAction.labelKey)}
          </button>
        )}
        <button
          type="button"
          data-testid="toast-show-details-btn"
          onClick={() => {
            activityStore.dismissToast(event.id);
            activityStore.openEventDetails(event.id);
          }}
          className="rounded border border-tc-border px-2 py-0.5 text-[11px] font-medium text-tc-text-muted hover:bg-tc-bg hover:text-tc-text"
        >
          {tf("feedback.action.showDetails")}
        </button>
      </div>
    </div>
  );
}

/**
 * Global toast host (#35).
 *
 * - Positioned bottom-right above the status bar (top-center on narrow screens).
 * - Stacks up to 3 visible toasts; excess collapses into "+N more" opening Activity Center.
 * - Never steals focus; pauses auto-dismiss on hover/focus; respects reduced motion.
 */
export function ToastHost() {
  useLocale(); // re-render translated text when the locale changes
  const { visibleToasts, overflowToastCount, events } = useActivitySnapshot();

  if (visibleToasts.length === 0 && overflowToastCount === 0) return null;

  const eventById = new Map<string, AppEvent>();
  for (const e of events) eventById.set(e.id, e);

  return (
    <div
      data-testid="toast-host"
      aria-label="Notifications"
      className="pointer-events-none fixed bottom-9 right-3 z-50 flex w-96 max-w-[calc(100vw-1.5rem)] flex-col gap-2 max-sm:top-12 max-sm:bottom-auto max-sm:left-1/2 max-sm:right-auto max-sm:-translate-x-1/2"
    >
      {visibleToasts.map((t) => {
        const ev = eventById.get(t.eventId);
        if (!ev) return null;
        return <ToastCard key={t.eventId} toast={t} event={ev} />;
      })}
      {overflowToastCount > 0 && (
        <button
          type="button"
          data-testid="toast-overflow-btn"
          onClick={() => activityStore.setPanelOpen(true)}
          className="pointer-events-auto self-end rounded-full border border-tc-border bg-tc-panel px-3 py-1 text-[11px] font-medium text-tc-text shadow-md hover:border-tc-blue hover:text-tc-blue"
        >
          {tf("feedback.panel.moreToasts", { count: overflowToastCount })}
        </button>
      )}
    </div>
  );
}
