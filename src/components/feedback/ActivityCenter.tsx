import { clsx } from "clsx";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCheck,
  CheckCircle2,
  ClipboardCopy,
  Download,
  ExternalLink,
  Info,
  Loader2,
  OctagonAlert,
  Search,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  activityStore,
  copyAppDiagnostics,
  executeEventAction,
  exportActivityToFile,
  focusActivitySession,
  resolveEventMessage,
  resolveEventTitle,
  tf,
  type AppEvent,
  type EventCategory,
  type EventSeverity,
} from "@/lib/feedback";
import { useActiveJobs, useActivitySnapshot } from "./hooks";
import { useLocale } from "@/lib/i18n";

const SEVERITIES: readonly EventSeverity[] = ["critical", "error", "warning", "success", "info"];
const CATEGORIES: readonly EventCategory[] = [
  "comparison",
  "scan",
  "copy",
  "delete",
  "sync",
  "merge",
  "save",
  "session",
  "settings",
  "update",
  "system",
];

function SeverityIcon({ severity, size = 14 }: { severity: EventSeverity; size?: number }) {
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

const CLOCK_FORMATTER: Intl.DateTimeFormat | null = (() => {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return null;
  }
})();

function formatClock(ts: number): string {
  try {
    return CLOCK_FORMATTER ? CLOCK_FORMATTER.format(ts) : new Date(ts).toLocaleTimeString();
  } catch {
    return "";
  }
}

function formatElapsed(startedAt?: number, now = Date.now()): string {
  if (!startedAt) return "";
  const secs = Math.max(0, (now - startedAt) / 1000);
  return secs < 10 ? `${secs.toFixed(1)}s` : `${Math.round(secs)}s`;
}

/** Isolated active-jobs strip so high-frequency progress updates don't re-render history rows. */
function ActiveJobsSection() {
  const activeJobs = useActiveJobs();
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    if (activeJobs.length === 0) return;
    const id = setInterval(() => setNowTick(Date.now()), 500);
    return () => clearInterval(id);
  }, [activeJobs.length]);

  if (activeJobs.length === 0) return null;

  return (
    <div
      data-testid="activity-active-jobs"
      className="shrink-0 border-b border-tc-border bg-tc-blue/5 px-3 py-2"
    >
      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-tc-blue">
        {tf("feedback.panel.activeJobs")} ({activeJobs.length})
      </div>
      <div className="space-y-1.5">
        {activeJobs.map((job) => {
          const pct =
            job.progress && job.progress.value !== null
              ? Math.round(job.progress.value * 100)
              : null;
          const cancelAction = job.actions?.find((a) => a.id.startsWith("cancel-job:"));
          return (
            <div
              key={job.id}
              data-testid="activity-job-row"
              className="flex items-center gap-2 rounded border border-tc-border bg-tc-panel px-2.5 py-1.5 text-xs"
            >
              <Loader2 size={13} className="shrink-0 animate-spin text-tc-blue" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{resolveEventTitle(job)}</span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-tc-text-muted">
                    {job.progress?.phase ? `${job.progress.phase} · ` : ""}
                    {pct !== null ? `${pct}% · ` : ""}
                    {formatElapsed(job.progress?.startedAt ?? job.timestamp, nowTick)}
                  </span>
                </div>
                <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-tc-border">
                  {pct !== null ? (
                    <div
                      className="h-full bg-tc-blue transition-[width] duration-150"
                      style={{ width: `${pct}%` }}
                    />
                  ) : (
                    <div className="h-full w-1/3 animate-pulse bg-tc-blue/70" />
                  )}
                </div>
              </div>
              {job.sessionId && (
                <button
                  type="button"
                  onClick={() => focusActivitySession(job.sessionId!)}
                  className="toolbar-btn rounded border border-tc-border px-1.5 py-0.5 text-[11px] text-tc-text-muted hover:text-tc-text"
                >
                  {tf("feedback.action.openSession")}
                </button>
              )}
              {cancelAction && (
                <button
                  type="button"
                  data-testid="activity-job-cancel-btn"
                  onClick={() =>
                    void executeEventAction(cancelAction, {
                      sessionId: job.sessionId,
                      eventId: job.id,
                    })
                  }
                  className="toolbar-btn rounded border border-tc-border px-1.5 py-0.5 text-[11px] text-tc-diff hover:border-tc-diff"
                >
                  {tf("feedback.action.cancel")}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface ActivityRowProps {
  event: AppEvent;
  selected: boolean;
  onSelect: (id: string) => void;
  onDismiss: (id: string) => void;
}

const ActivityRow = memo(function ActivityRow({
  event,
  selected,
  onSelect,
  onDismiss,
}: ActivityRowProps) {
  const title = resolveEventTitle(event);
  const message = resolveEventMessage(event);
  const primaryAction = event.actions?.[0];

  return (
    <div
      role="listitem"
      data-testid="activity-event-row"
      data-event-id={event.id}
      data-severity={event.severity}
      data-selected={selected ? "true" : undefined}
      aria-label={`${event.severity}: ${title}${event.occurrences && event.occurrences > 1 ? ` (${event.occurrences} times)` : ""}`}
      tabIndex={0}
      onClick={() => onSelect(event.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(event.id);
        } else if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          onDismiss(event.id);
        }
      }}
      className={clsx(
        "group flex cursor-pointer items-start gap-2 border-b border-tc-border/60 px-3 py-2 text-xs outline-none transition-colors",
        selected
          ? "bg-tc-blue/10"
          : "hover:bg-tc-bg/70 focus-visible:bg-tc-blue/5"
      )}
    >
      <div className="mt-0.5 flex items-center gap-1.5">
        <span
          className={clsx(
            "h-1.5 w-1.5 shrink-0 rounded-full",
            event.read ? "bg-transparent" : "bg-tc-blue"
          )}
          aria-hidden="true"
        />
        <SeverityIcon severity={event.severity} />
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className={clsx("truncate", !event.read ? "font-semibold" : "font-medium")}>
            {title}
          </span>
          {event.occurrences && event.occurrences > 1 && (
            <span
              data-testid="activity-row-occurrences"
              className="shrink-0 rounded-full bg-tc-border px-1.5 text-[10px] font-semibold tabular-nums"
            >
              ×{event.occurrences}
            </span>
          )}
          {event.items && event.items.length > 0 && (
            <span className="shrink-0 rounded bg-red-500/15 px-1.5 text-[10px] font-medium text-red-700 dark:text-red-300">
              {event.items.length} items
            </span>
          )}
          <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-tc-text-muted">
            {formatClock(event.timestamp)}
          </span>
        </div>
        {message && (
          <div className="mt-0.5 truncate text-[11px] text-tc-text-muted">{message}</div>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-tc-text-muted">
          <span className="rounded border border-tc-border/80 bg-tc-bg px-1 py-px capitalize">
            {tf(`feedback.category.${event.category}`)}
          </span>
          {event.code && (
            <span className="font-mono text-[10px] text-tc-text-muted">{event.code}</span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1 opacity-80 group-hover:opacity-100">
        {primaryAction && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void executeEventAction(primaryAction, {
                sessionId: event.sessionId,
                eventId: event.id,
              });
            }}
            className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-[11px] font-medium text-tc-text hover:border-tc-blue hover:text-tc-blue"
          >
            {tf(primaryAction.labelKey)}
          </button>
        )}
        <button
          type="button"
          aria-label={`Dismiss ${title}`}
          onClick={(e) => {
            e.stopPropagation();
            onDismiss(event.id);
          }}
          className="toolbar-btn rounded p-0.5 text-tc-text-muted hover:text-tc-text"
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
});

export function ActivityCenter() {
  useLocale(); // re-render translated text when the locale changes
  const { history, unread, selectedEventId, lastDismissed } = useActivitySnapshot();
  const [severityFilter, setSeverityFilter] = useState<EventSeverity | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<EventCategory | "all">("all");
  const [query, setQuery] = useState("");
  const [includeFullPaths, setIncludeFullPaths] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<"details" | "diagnostics" | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return history.filter((ev) => {
      if (severityFilter !== "all" && ev.severity !== severityFilter) return false;
      if (categoryFilter !== "all" && ev.category !== categoryFilter) return false;
      if (!q) return true;
      const title = resolveEventTitle(ev).toLowerCase();
      const message = (resolveEventMessage(ev) ?? "").toLowerCase();
      const code = (ev.code ?? "").toLowerCase();
      const detail = (ev.detail ?? "").toLowerCase();
      const itemsMatch = ev.items?.some((it) => it.toLowerCase().includes(q)) ?? false;
      return (
        title.includes(q) ||
        message.includes(q) ||
        code.includes(q) ||
        detail.includes(q) ||
        ev.category.includes(q) ||
        itemsMatch
      );
    });
  }, [history, severityFilter, categoryFilter, query]);

  const selectedEvent = useMemo(
    () =>
      filtered.find((e) => e.id === selectedEventId) ??
      history.find((e) => e.id === selectedEventId) ??
      null,
    [filtered, history, selectedEventId]
  );

  const grouped = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const yesterdayMs = todayMs - 86_400_000;
    const buckets: Record<"today" | "yesterday" | "earlier", AppEvent[]> = {
      today: [],
      yesterday: [],
      earlier: [],
    };
    for (const ev of filtered) {
      if (ev.timestamp >= todayMs) buckets.today.push(ev);
      else if (ev.timestamp >= yesterdayMs) buckets.yesterday.push(ev);
      else buckets.earlier.push(ev);
    }
    return buckets;
  }, [filtered]);

  const handleSelect = useCallback((id: string) => {
    activityStore.selectEvent(id);
  }, []);

  const handleDismiss = useCallback((id: string) => {
    activityStore.dismiss(id);
  }, []);

  const handlePanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      searchInputRef.current?.focus();
      return;
    }

    // Ignore arrow keys while typing in search/select
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;

    if (filtered.length === 0) return;
    const idx = selectedEventId ? filtered.findIndex((ev) => ev.id === selectedEventId) : -1;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = filtered[Math.min(filtered.length - 1, idx + 1)];
      if (next) activityStore.selectEvent(next.id);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = filtered[Math.max(0, idx <= 0 ? 0 : idx - 1)];
      if (prev) activityStore.selectEvent(prev.id);
    } else if ((e.key === "Delete" || e.key === "Backspace") && selectedEventId) {
      e.preventDefault();
      activityStore.dismiss(selectedEventId);
    }
  };

  const handleCopyDetails = async (ev: AppEvent) => {
    const payload = {
      id: ev.id,
      timestamp: new Date(ev.timestamp).toISOString(),
      severity: ev.severity,
      category: ev.category,
      code: ev.code,
      title: resolveEventTitle(ev),
      message: resolveEventMessage(ev),
      occurrences: ev.occurrences ?? 1,
      detail: ev.detail,
      items: ev.items,
    };
    try {
      await navigator.clipboard?.writeText(JSON.stringify(payload, null, 2));
      setCopyFeedback("details");
      setTimeout(() => setCopyFeedback((c) => (c === "details" ? null : c)), 2000);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleCopyDiagnostics = async () => {
    const ok = await copyAppDiagnostics({ includeFullPaths });
    if (ok) {
      setCopyFeedback("diagnostics");
      setTimeout(() => setCopyFeedback((c) => (c === "diagnostics" ? null : c)), 2000);
    }
  };

  return (
    <div
      data-testid="activity-center"
      onKeyDown={handlePanelKeyDown}
      className="flex h-full flex-col overflow-hidden bg-tc-panel text-xs text-tc-text"
    >
      {/* Header controls */}
      <div className="flex flex-wrap items-center gap-2 border-b border-tc-border bg-tc-bg/50 px-3 py-1.5">
        <span
          aria-live="polite"
          data-testid="activity-unread-badge"
          className="rounded-full bg-tc-blue/15 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-tc-blue"
        >
          {tf("feedback.panel.unreadCount", { count: unread })}
        </span>

        <select
          aria-label="Filter by severity"
          data-testid="activity-severity-filter"
          value={severityFilter}
          onChange={(e) => setSeverityFilter(e.target.value as EventSeverity | "all")}
          className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs outline-none focus:border-tc-blue"
        >
          <option value="all">{tf("feedback.panel.allSeverities")}</option>
          {SEVERITIES.map((s) => (
            <option key={s} value={s}>
              {tf(`feedback.severity.${s}`)}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by category"
          data-testid="activity-category-filter"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value as EventCategory | "all")}
          className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs outline-none focus:border-tc-blue"
        >
          <option value="all">{tf("feedback.panel.allCategories")}</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {tf(`feedback.category.${c}`)}
            </option>
          ))}
        </select>

        <div className="relative min-w-[140px] flex-1 max-w-xs">
          <Search
            size={12}
            aria-hidden="true"
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-tc-text-muted"
          />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tf("feedback.panel.searchPlaceholder")}
            aria-label={tf("feedback.panel.searchPlaceholder")}
            data-testid="activity-search-input"
            className="w-full rounded border border-tc-border bg-tc-bg py-0.5 pl-6 pr-2 text-xs outline-none focus:border-tc-blue"
          />
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <label className="flex cursor-pointer items-center gap-1 text-[11px] text-tc-text-muted select-none">
            <input
              type="checkbox"
              checked={includeFullPaths}
              onChange={(e) => setIncludeFullPaths(e.target.checked)}
              data-testid="activity-include-full-paths"
              className="rounded border-tc-border"
            />
            {tf("feedback.panel.includeFullPaths")}
          </label>
          <button
            type="button"
            data-testid="activity-copy-diagnostics-btn"
            onClick={() => void handleCopyDiagnostics()}
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-[11px] font-medium text-tc-text-muted hover:text-tc-text"
          >
            {copyFeedback === "diagnostics" ? (
              <Check size={12} className="text-emerald-500" aria-hidden="true" />
            ) : (
              <ClipboardCopy size={12} aria-hidden="true" />
            )}
            {copyFeedback === "diagnostics"
              ? tf("feedback.panel.diagnosticsCopied")
              : tf("feedback.panel.copyDiagnostics")}
          </button>
          <button
            type="button"
            data-testid="activity-export-btn"
            onClick={() => void exportActivityToFile({ includeFullPaths })}
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-[11px] font-medium text-tc-text-muted hover:text-tc-text"
          >
            <Download size={12} aria-hidden="true" />
            {tf("feedback.panel.export")}
          </button>
          <button
            type="button"
            data-testid="activity-mark-all-read-btn"
            disabled={unread === 0}
            onClick={() => activityStore.markAllRead()}
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-[11px] font-medium text-tc-text-muted hover:text-tc-text disabled:opacity-40"
          >
            <CheckCheck size={12} aria-hidden="true" />
            {tf("feedback.panel.markAllRead")}
          </button>
          <button
            type="button"
            data-testid="activity-clear-btn"
            disabled={history.length === 0}
            onClick={() =>
              activityStore.clear(
                severityFilter === "all" && categoryFilter === "all"
                  ? undefined
                  : {
                      ...(severityFilter !== "all" ? { severity: severityFilter } : {}),
                      ...(categoryFilter !== "all" ? { category: categoryFilter } : {}),
                    }
              )
            }
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-[11px] font-medium text-tc-text-muted hover:text-tc-diff disabled:opacity-40"
          >
            <Trash2 size={12} aria-hidden="true" />
            {tf("feedback.panel.clear")}
          </button>
        </div>
      </div>

      {/* Undo dismiss bar */}
      {lastDismissed && (
        <div
          role="status"
          data-testid="activity-undo-bar"
          className="flex items-center justify-between gap-2 border-b border-tc-border bg-tc-bg px-3 py-1 text-[11px] text-tc-text-muted"
        >
          <span>{tf("feedback.panel.dismissedUndo")}</span>
          <button
            type="button"
            data-testid="activity-undo-dismiss-btn"
            onClick={() => activityStore.undoLastDismiss()}
            className="inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 font-medium text-tc-blue hover:bg-tc-blue/10"
          >
            <Undo2 size={11} aria-hidden="true" />
            {tf("feedback.action.undo")}
          </button>
        </div>
      )}

      {/* Active jobs section */}
      <ActiveJobsSection />

      {/* Main list + detail split */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Event list */}
        <div
          ref={listRef}
          className={clsx(
            "min-h-0 flex-1 overflow-y-auto",
            selectedEvent && "border-r border-tc-border"
          )}
        >
          {filtered.length === 0 ? (
            <div
              data-testid="activity-empty-state"
              className="flex h-full items-center justify-center p-6 text-center text-xs text-tc-text-muted"
            >
              {history.length === 0
                ? tf("feedback.panel.empty")
                : tf("feedback.panel.emptyFiltered")}
            </div>
          ) : (
            <div role="list" aria-label="Activity events" data-testid="activity-event-list">
              {(["today", "yesterday", "earlier"] as const).map((group) => {
                const items = grouped[group];
                if (items.length === 0) return null;
                return (
                  <div key={group}>
                    <div className="sticky top-0 z-10 border-b border-tc-border bg-tc-bg/90 px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-tc-text-muted backdrop-blur-sm">
                      {tf(`feedback.panel.${group}`)} ({items.length})
                    </div>
                    {items.map((ev) => (
                      <ActivityRow
                        key={ev.id}
                        event={ev}
                        selected={ev.id === selectedEvent?.id}
                        onSelect={handleSelect}
                        onDismiss={handleDismiss}
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Detail pane */}
        {selectedEvent && (
          <div
            data-testid="activity-detail-pane"
            aria-label={tf("feedback.panel.detailsHeading")}
            className="flex w-96 max-w-[50%] shrink-0 flex-col overflow-y-auto bg-tc-bg/40 p-3"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <SeverityIcon severity={selectedEvent.severity} size={15} />
                <h3 className="text-xs font-semibold">{resolveEventTitle(selectedEvent)}</h3>
              </div>
              <button
                type="button"
                aria-label="Close details"
                onClick={() => activityStore.selectEvent(null)}
                className="toolbar-btn rounded p-0.5 text-tc-text-muted hover:text-tc-text"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>

            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-tc-text-muted">
              <span className="rounded border border-tc-border bg-tc-panel px-1.5 py-0.5 capitalize">
                {tf(`feedback.severity.${selectedEvent.severity}`)}
              </span>
              <span className="rounded border border-tc-border bg-tc-panel px-1.5 py-0.5 capitalize">
                {tf(`feedback.category.${selectedEvent.category}`)}
              </span>
              {selectedEvent.code && (
                <span
                  data-testid="activity-detail-code"
                  className="rounded border border-tc-border bg-tc-panel px-1.5 py-0.5 font-mono"
                >
                  {selectedEvent.code}
                </span>
              )}
              {selectedEvent.occurrences && selectedEvent.occurrences > 1 && (
                <span className="rounded bg-tc-border px-1.5 py-0.5 font-semibold tabular-nums text-tc-text">
                  ×{selectedEvent.occurrences}
                </span>
              )}
              <span className="font-mono">{new Date(selectedEvent.timestamp).toLocaleString()}</span>
            </div>

            {resolveEventMessage(selectedEvent) && (
              <p className="mt-2 text-xs leading-relaxed text-tc-text">
                {resolveEventMessage(selectedEvent)}
              </p>
            )}

            {selectedEvent.sessionId && (
              <div className="mt-2 flex items-center gap-2 text-[11px] text-tc-text-muted">
                <span>Session: {selectedEvent.sessionId.slice(0, 12)}</span>
                <button
                  type="button"
                  onClick={() => focusActivitySession(selectedEvent.sessionId!)}
                  className="inline-flex items-center gap-1 text-tc-blue hover:underline"
                >
                  <ExternalLink size={11} aria-hidden="true" />
                  {tf("feedback.action.openSession")}
                </button>
              </div>
            )}

            {/* Full failed-items list (e.g. failed sync entries — never truncated to 3) */}
            {selectedEvent.items && selectedEvent.items.length > 0 && (
              <div className="mt-3" data-testid="activity-detail-items">
                <div className="mb-1 text-[11px] font-semibold text-tc-text">
                  {tf("feedback.panel.failedItems", { count: selectedEvent.items.length })}
                </div>
                <ul className="max-h-40 space-y-1 overflow-y-auto rounded border border-tc-border bg-tc-panel p-2 font-mono text-[11px]">
                  {selectedEvent.items.map((item, idx) => (
                    <li
                      key={idx}
                      data-testid="activity-detail-item"
                      className="break-all text-tc-diff"
                    >
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Structured values */}
            {selectedEvent.values && Object.keys(selectedEvent.values).length > 0 && (
              <dl className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded border border-tc-border bg-tc-panel p-2 text-[11px]">
                {Object.entries(selectedEvent.values)
                  .filter(([k]) => k !== "text")
                  .map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="font-medium text-tc-text-muted">{k}</dt>
                      <dd className="break-all font-mono text-tc-text">{String(v)}</dd>
                    </div>
                  ))}
              </dl>
            )}

            {/* Collapsible technical detail (collapsed by default) */}
            {selectedEvent.detail && (
              <details
                data-testid="activity-detail-technical"
                className="mt-2.5 rounded border border-tc-border bg-tc-panel p-2"
              >
                <summary className="cursor-pointer select-none text-[11px] font-medium text-tc-text-muted hover:text-tc-text">
                  {tf("feedback.panel.technicalDetail")}
                </summary>
                <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-tc-text">
                  {selectedEvent.detail}
                </pre>
              </details>
            )}

            {/* Recovery & detail actions */}
            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-tc-border pt-2.5">
              {selectedEvent.actions?.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  data-testid={`activity-detail-action-${action.id}`}
                  onClick={() =>
                    void executeEventAction(action, {
                      sessionId: selectedEvent.sessionId,
                      eventId: selectedEvent.id,
                    })
                  }
                  className={clsx(
                    "rounded px-2 py-1 text-[11px] font-medium transition-colors",
                    action.kind === "primary"
                      ? "bg-tc-blue text-white hover:bg-tc-blue-dark"
                      : action.kind === "destructive"
                        ? "bg-red-600 text-white hover:bg-red-700"
                        : "border border-tc-border bg-tc-panel text-tc-text hover:border-tc-blue"
                  )}
                >
                  {tf(action.labelKey)}
                </button>
              ))}
              <button
                type="button"
                data-testid="activity-detail-copy-btn"
                onClick={() => void handleCopyDetails(selectedEvent)}
                className="rounded border border-tc-border bg-tc-panel px-2 py-1 text-[11px] font-medium text-tc-text-muted hover:text-tc-text"
              >
                {copyFeedback === "details"
                  ? tf("feedback.panel.detailsCopied")
                  : tf("feedback.action.copyDetails")}
              </button>
              <button
                type="button"
                data-testid="activity-detail-copy-diagnostics-btn"
                onClick={() => void handleCopyDiagnostics()}
                className="rounded border border-tc-border bg-tc-panel px-2 py-1 text-[11px] font-medium text-tc-text-muted hover:text-tc-text"
              >
                {tf("feedback.action.copyDiagnostics")}
              </button>
              <button
                type="button"
                data-testid="activity-detail-dismiss-btn"
                onClick={() => handleDismiss(selectedEvent.id)}
                className="ml-auto rounded border border-tc-border bg-tc-panel px-2 py-1 text-[11px] font-medium text-tc-text-muted hover:text-tc-diff"
              >
                {tf("feedback.action.dismiss")}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
