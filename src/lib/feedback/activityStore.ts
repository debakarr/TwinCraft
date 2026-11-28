/**
 * Framework-agnostic Activity Center & notification store (#35).
 *
 * Guarantees:
 * - Ring buffer cap (`DEFAULT_MAX_EVENTS = 200`); oldest non-sticky events drop first.
 * - Persists at most `MAX_PERSISTED_EVENTS = 50` non-progress events, capped at
 *   `MAX_PERSISTED_BYTES = 256 * 1024` bytes, with schema version & migration.
 * - Progress events are ephemeral and never persisted.
 * - Full paths, file contents, clipboard contents, and secrets are never persisted.
 * - Corrupt persisted payloads are backed up and never block boot.
 * - Deduplicates identical `dedupeKey` events within `DEDUPE_WINDOW_MS` into `occurrences` (`×N`).
 * - Rate-limits toasts (at most 3 visible, at most 1 new toast per `TOAST_RATE_LIMIT_MS = 500 ms`).
 * - Supports cross-window sync via `storage` event and `BroadcastChannel`.
 */

import type { StateStorage } from "zustand/middleware";
import { getRawStorage, isQuotaExceededError } from "@/lib/sessions/persistence";
import { tf } from "./i18n";
import {
  redactText,
  sanitizeEventItems,
  sanitizeEventValues,
  sanitizeForPersistence,
} from "./redact";
import type {
  ActivityState,
  AppEvent,
  AppEventInput,
  EventAction,
  EventCategory,
  EventSeverity,
  PersistedActivityPayloadV1,
  PersistedAppEvent,
  ToastItem,
} from "./types";

export const ACTIVITY_STORAGE_KEY = "twincraft.activity";
export const ACTIVITY_BACKUP_KEY = "twincraft.activity.backup";
export const ACTIVITY_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_EVENTS = 200;
export const MAX_PERSISTED_EVENTS = 50;
export const MAX_PERSISTED_BYTES = 256 * 1024;
export const MAX_VISIBLE_TOASTS = 3;
export const TOAST_RATE_LIMIT_MS = 500;
export const DEDUPE_WINDOW_MS = 30_000;
export const PERSIST_ACTIVITY_DEBOUNCE_MS = 250;

export const TOAST_DURATION_MS: Readonly<Record<EventSeverity, number | null>> = {
  info: 4_000,
  success: 4_000,
  warning: 8_000,
  error: null,
  critical: null,
};

const VALID_SEVERITIES = new Set<EventSeverity>([
  "info",
  "success",
  "warning",
  "error",
  "critical",
]);

const VALID_CATEGORIES = new Set<EventCategory>([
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
]);

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).byteLength;
  }
  return str.length * 2;
}

export interface MigrateActivityResult {
  payload: PersistedActivityPayloadV1;
  corrupt: boolean;
  migrated: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sanitizeLoadedEvent(raw: unknown): PersistedAppEvent | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : null;
  const titleKey =
    typeof raw.titleKey === "string" && raw.titleKey.length > 0 ? raw.titleKey : null;
  const severity =
    typeof raw.severity === "string" && VALID_SEVERITIES.has(raw.severity as EventSeverity)
      ? (raw.severity as EventSeverity)
      : "info";
  const category =
    typeof raw.category === "string" && VALID_CATEGORIES.has(raw.category as EventCategory)
      ? (raw.category as EventCategory)
      : "system";
  const timestamp =
    typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : Date.now();
  if (!id || !titleKey) return null;

  const event: AppEvent = {
    id,
    severity,
    category,
    titleKey,
    timestamp,
    ...(typeof raw.messageKey === "string" ? { messageKey: raw.messageKey } : {}),
    ...(isRecord(raw.values) ? { values: raw.values } : {}),
    ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
    ...(Array.isArray(raw.items)
      ? { items: raw.items.filter((x): x is string => typeof x === "string") }
      : {}),
    ...(typeof raw.code === "string" ? { code: raw.code } : {}),
    ...(typeof raw.sessionId === "string" ? { sessionId: raw.sessionId } : {}),
    ...(typeof raw.dedupeKey === "string" ? { dedupeKey: raw.dedupeKey } : {}),
    ...(typeof raw.occurrences === "number" && raw.occurrences > 1
      ? { occurrences: Math.floor(raw.occurrences) }
      : {}),
    ...(typeof raw.sticky === "boolean" ? { sticky: raw.sticky } : {}),
    ...(typeof raw.read === "boolean" ? { read: raw.read } : { read: true }),
    ...(Array.isArray(raw.actions)
      ? {
          actions: raw.actions
            .filter(isRecord)
            .filter(
              (a) =>
                typeof a.id === "string" &&
                typeof a.labelKey === "string" &&
                (typeof a.commandId === "string" || typeof a.recoveryKind === "string")
            )
            .map((a) => ({
              id: a.id as string,
              labelKey: a.labelKey as string,
              kind:
                a.kind === "primary" || a.kind === "destructive" ? a.kind : ("secondary" as const),
              ...(typeof a.commandId === "string" ? { commandId: a.commandId } : {}),
              ...(typeof a.recoveryKind === "string"
                ? { recoveryKind: a.recoveryKind as EventAction["recoveryKind"] }
                : {}),
              ...(a.dismissOnSuccess === true ? { dismissOnSuccess: true } : {}),
            })),
        }
      : {}),
  };

  return sanitizeForPersistence(event);
}

/**
 * Migrate persisted activity JSON (v0 legacy array or v1 envelope) to current v1 schema.
 * Never throws; returns `{ corrupt: true }` when input cannot be recovered.
 */
export function migrateActivityPayload(rawJson: string | null): MigrateActivityResult {
  if (!rawJson) {
    return { payload: { version: 1, events: [] }, corrupt: false, migrated: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { payload: { version: 1, events: [] }, corrupt: true, migrated: false };
  }

  // Legacy v0: bare array of events
  if (Array.isArray(parsed)) {
    const events = parsed
      .map(sanitizeLoadedEvent)
      .filter((e): e is PersistedAppEvent => e !== null)
      .slice(0, MAX_PERSISTED_EVENTS);
    return {
      payload: { version: 1, events },
      corrupt: false,
      migrated: true,
    };
  }

  if (!isRecord(parsed)) {
    return { payload: { version: 1, events: [] }, corrupt: true, migrated: false };
  }

  const version = typeof parsed.version === "number" ? parsed.version : 0;
  if (version > ACTIVITY_SCHEMA_VERSION || !Array.isArray(parsed.events)) {
    return { payload: { version: 1, events: [] }, corrupt: true, migrated: false };
  }

  const events = parsed.events
    .map(sanitizeLoadedEvent)
    .filter((e): e is PersistedAppEvent => e !== null)
    .slice(0, MAX_PERSISTED_EVENTS);

  return {
    payload: { version: 1, events },
    corrupt: false,
    migrated: version < ACTIVITY_SCHEMA_VERSION,
  };
}

/**
 * Serialize non-progress events within `MAX_PERSISTED_EVENTS` and `MAX_PERSISTED_BYTES`.
 */
export function serializeActivityForStorage(
  events: readonly AppEvent[],
  maxEvents = MAX_PERSISTED_EVENTS,
  maxBytes = MAX_PERSISTED_BYTES
): string {
  const candidates = events
    .filter((e) => !e.progress)
    .slice(0, maxEvents)
    .map(sanitizeForPersistence);

  while (candidates.length > 0) {
    const payload: PersistedActivityPayloadV1 = {
      version: ACTIVITY_SCHEMA_VERSION,
      events: candidates,
    };
    const json = JSON.stringify(payload);
    if (utf8ByteLength(json) <= maxBytes) {
      return json;
    }
    candidates.pop();
  }

  return JSON.stringify({ version: ACTIVITY_SCHEMA_VERSION, events: [] });
}

export interface SessionFeedbackEntry {
  eventId: string;
  summary: string;
  code?: string;
}

export interface SessionFeedbackSnapshot {
  error: SessionFeedbackEntry | null;
  status: SessionFeedbackEntry | null;
}

const EMPTY_SESSION_FEEDBACK: SessionFeedbackSnapshot = {
  error: null,
  status: null,
};

export interface ActivityStoreSnapshot {
  events: readonly AppEvent[];
  activeJobs: readonly AppEvent[];
  history: readonly AppEvent[];
  unread: number;
  panelOpen: boolean;
  selectedEventId: string | null;
  visibleToasts: readonly ToastItem[];
  overflowToastCount: number;
  lastDismissed: AppEvent | null;
  sessionErrors: Readonly<Record<string, SessionFeedbackEntry>>;
  sessionStatus: Readonly<Record<string, SessionFeedbackEntry>>;
}

export interface ActivityStoreOptions {
  maxEvents?: number;
  storage?: StateStorage;
  persist?: boolean;
  persistDebounceMs?: number;
  toastRateLimitMs?: number;
  dedupeWindowMs?: number;
  now?: () => number;
}

type BroadcastActivityMsg =
  | { type: "push"; event: PersistedAppEvent }
  | { type: "clear" };

export class ActivityStore implements ActivityState {
  readonly maxEvents: number;
  private readonly storage: StateStorage | null;
  private readonly persistEnabled: boolean;
  private readonly persistDebounceMs: number;
  private readonly toastRateLimitMs: number;
  private readonly dedupeWindowMs: number;
  private readonly now: () => number;

  private _events: AppEvent[] = [];
  private _panelOpen = false;
  private _selectedEventId: string | null = null;
  private _toasts: ToastItem[] = [];
  private _pendingToasts: string[] = [];
  private _lastToastAt = -Infinity;
  private _toastRateTimer: ReturnType<typeof setTimeout> | null = null;
  private _persistTimer: ReturnType<typeof setTimeout> | null = null;
  private _lastDismissed: AppEvent | null = null;
  private _sessionErrors: Record<string, SessionFeedbackEntry> = {};
  private _sessionStatus: Record<string, SessionFeedbackEntry> = {};

  private seq = 0;
  private readonly listeners = new Set<() => void>();
  private readonly jobListeners = new Set<() => void>();
  private readonly sessionListeners = new Map<string, Set<() => void>>();
  private readonly sessionSnapshotCache = new Map<string, SessionFeedbackSnapshot>();
  private snapshotCache: ActivityStoreSnapshot | null = null;
  private jobsCache: readonly AppEvent[] | null = null;
  private channel: BroadcastChannel | null = null;
  private hadCorruptLoad = false;

  constructor(options?: ActivityStoreOptions) {
    this.maxEvents = Math.max(10, options?.maxEvents ?? DEFAULT_MAX_EVENTS);
    this.persistEnabled = options?.persist ?? true;
    this.storage = this.persistEnabled ? (options?.storage ?? getRawStorage()) : null;
    this.persistDebounceMs = options?.persistDebounceMs ?? PERSIST_ACTIVITY_DEBOUNCE_MS;
    this.toastRateLimitMs = options?.toastRateLimitMs ?? TOAST_RATE_LIMIT_MS;
    this.dedupeWindowMs = options?.dedupeWindowMs ?? DEDUPE_WINDOW_MS;
    this.now = options?.now ?? (() => Date.now());

    if (this.persistEnabled && this.storage) {
      this.hydrateFromStorage();
    }
  }

  get events(): readonly AppEvent[] {
    return this._events;
  }

  get unread(): number {
    let count = 0;
    for (const e of this._events) {
      if (!e.progress && !e.read) count++;
    }
    return count;
  }

  get panelOpen(): boolean {
    return this._panelOpen;
  }

  get selectedEventId(): string | null {
    return this._selectedEventId;
  }

  get corruptedOnBoot(): boolean {
    return this.hadCorruptLoad;
  }

  getSnapshot(): ActivityStoreSnapshot {
    if (this.snapshotCache) return this.snapshotCache;
    const activeJobs: AppEvent[] = [];
    const history: AppEvent[] = [];
    let unread = 0;
    for (const e of this._events) {
      if (e.progress) {
        activeJobs.push(e);
      } else {
        history.push(e);
        if (!e.read) unread++;
      }
    }
    const visibleToasts = this._toasts.slice(0, MAX_VISIBLE_TOASTS);
    const overflowToastCount =
      Math.max(0, this._toasts.length - MAX_VISIBLE_TOASTS) + this._pendingToasts.length;

    this.snapshotCache = {
      events: this._events,
      activeJobs,
      history,
      unread,
      panelOpen: this._panelOpen,
      selectedEventId: this._selectedEventId,
      visibleToasts,
      overflowToastCount,
      lastDismissed: this._lastDismissed,
      sessionErrors: this._sessionErrors,
      sessionStatus: this._sessionStatus,
    };
    return this.snapshotCache;
  }

  /**
   * Dedicated snapshot for active jobs only so high-frequency progress updates
   * do not force unrelated UI components to re-render.
   */
  getActiveJobsSnapshot(): readonly AppEvent[] {
    if (this.jobsCache) return this.jobsCache;
    this.jobsCache = this._events.filter((e) => Boolean(e.progress));
    return this.jobsCache;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  subscribeJobs(fn: () => void): () => void {
    this.jobListeners.add(fn);
    return () => {
      this.jobListeners.delete(fn);
    };
  }

  /**
   * Per-session feedback snapshot & subscription so views using `useSessionFeedback`
   * NEVER re-render on unrelated activity events, toasts, or job progress ticks.
   */
  getSessionFeedbackSnapshot(sessionId: string): SessionFeedbackSnapshot {
    const cached = this.sessionSnapshotCache.get(sessionId);
    if (cached) return cached;
    const error = this._sessionErrors[sessionId] ?? null;
    const status = this._sessionStatus[sessionId] ?? null;
    if (!error && !status) return EMPTY_SESSION_FEEDBACK;
    const snap: SessionFeedbackSnapshot = { error, status };
    this.sessionSnapshotCache.set(sessionId, snap);
    return snap;
  }

  subscribeSessionFeedback(sessionId: string, fn: () => void): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(fn);
    return () => {
      const current = this.sessionListeners.get(sessionId);
      if (!current) return;
      current.delete(fn);
      if (current.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  private notifySession(sessionId: string): void {
    this.sessionSnapshotCache.delete(sessionId);
    const set = this.sessionListeners.get(sessionId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn();
      } catch {
        // Isolate listener errors
      }
    }
  }

  private notifyAllSessions(): void {
    this.sessionSnapshotCache.clear();
    for (const set of this.sessionListeners.values()) {
      for (const fn of set) {
        try {
          fn();
        } catch {
          // Isolate listener errors
        }
      }
    }
  }

  private notify(opts?: { jobsOnly?: boolean }): void {
    this.jobsCache = null;
    if (opts?.jobsOnly) {
      // Also invalidate snapshotCache lazily so next full reader sees fresh progress
      this.snapshotCache = null;
      for (const fn of this.jobListeners) {
        try {
          fn();
        } catch {
          // Isolate listener errors
        }
      }
      if (this._panelOpen) {
        for (const fn of this.listeners) {
          try {
            fn();
          } catch {
            // Isolate listener errors
          }
        }
      }
      return;
    }

    this.snapshotCache = null;
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // Isolate listener errors
      }
    }
    for (const fn of this.jobListeners) {
      try {
        fn();
      } catch {
        // Isolate listener errors
      }
    }
  }

  private hydrateFromStorage(): void {
    if (!this.storage) return;
    let raw: string | null = null;
    try {
      const val = this.storage.getItem(ACTIVITY_STORAGE_KEY);
      raw = typeof val === "string" ? val : null;
    } catch {
      raw = null;
    }
    if (!raw) return;

    const { payload, corrupt, migrated } = migrateActivityPayload(raw);
    if (corrupt) {
      this.hadCorruptLoad = true;
      try {
        const clipped = raw.length > MAX_PERSISTED_BYTES ? raw.slice(0, MAX_PERSISTED_BYTES) : raw;
        this.storage.setItem(ACTIVITY_BACKUP_KEY, clipped);
      } catch {
        // Best-effort backup
      }
      try {
        this.storage.removeItem(ACTIVITY_STORAGE_KEY);
      } catch {
        // Ignore
      }
      this._events = [
        {
          id: this.nextId(),
          severity: "warning",
          category: "system",
          titleKey: "feedback.activity.corrupt",
          messageKey: "feedback.activity.corruptMessage",
          code: "ERR_ACTIVITY_CORRUPT",
          timestamp: this.now(),
          sticky: true,
          read: false,
          toast: true,
          actions: [
            {
              id: "recovery:open-settings",
              labelKey: "feedback.action.openSettings",
              kind: "secondary",
              recoveryKind: "open-settings",
            },
          ],
        },
      ];
      return;
    }

    this._events = payload.events.map((pe) => ({
      ...pe,
      read: pe.read ?? true,
    }));
    if (migrated) {
      this.schedulePersist();
    }
  }

  private nextId(): string {
    this.seq += 1;
    return `evt_${this.now().toString(36)}_${this.seq}`;
  }

  private enforceRingBuffer(): void {
    while (this._events.length > this.maxEvents) {
      // Drop oldest non-sticky non-progress event first (events are newest-first).
      let dropIdx = -1;
      for (let i = this._events.length - 1; i >= 0; i--) {
        const e = this._events[i];
        if (!e.sticky && !e.progress) {
          dropIdx = i;
          break;
        }
      }
      // Fallback: drop oldest non-progress event, or very oldest if all are progress.
      if (dropIdx < 0) {
        for (let i = this._events.length - 1; i >= 0; i--) {
          if (!this._events[i].progress) {
            dropIdx = i;
            break;
          }
        }
      }
      if (dropIdx < 0) dropIdx = this._events.length - 1;
      const [removed] = this._events.splice(dropIdx, 1);
      if (removed) {
        this._toasts = this._toasts.filter((t) => t.eventId !== removed.id);
        this._pendingToasts = this._pendingToasts.filter((id) => id !== removed.id);
      }
    }
  }

  private enqueueToast(event: AppEvent): void {
    if (!event.toast || event.progress) return;

    const existingIdx = this._toasts.findIndex((t) => t.eventId === event.id);
    if (existingIdx >= 0) {
      // Move coalesced toast to front with refreshed timestamp.
      const existing = this._toasts[existingIdx];
      this._toasts.splice(existingIdx, 1);
      this._toasts.unshift({
        ...existing,
        createdAt: this.now(),
        durationMs: TOAST_DURATION_MS[event.severity],
      });
      return;
    }

    if (this._pendingToasts.includes(event.id)) {
      return;
    }

    const nowTs = this.now();
    const elapsed = nowTs - this._lastToastAt;
    if (elapsed >= this.toastRateLimitMs) {
      this._lastToastAt = nowTs;
      this._toasts.unshift({
        eventId: event.id,
        createdAt: nowTs,
        durationMs: TOAST_DURATION_MS[event.severity],
      });
      return;
    }

    // Rate-limited: queue and flush once window opens.
    this._pendingToasts.push(event.id);
    if (this._pendingToasts.length > 25) {
      this._pendingToasts.shift();
    }
    this.scheduleToastFlush(this.toastRateLimitMs - elapsed);
  }

  private scheduleToastFlush(delayMs: number): void {
    if (this._toastRateTimer !== null) return;
    this._toastRateTimer = setTimeout(() => {
      this._toastRateTimer = null;
      this.flushNextPendingToast();
    }, Math.max(10, delayMs));
  }

  private flushNextPendingToast(): void {
    while (this._pendingToasts.length > 0) {
      const nextId = this._pendingToasts.shift()!;
      const ev = this._events.find((e) => e.id === nextId);
      if (!ev || ev.progress) continue;
      if (this._toasts.some((t) => t.eventId === nextId)) continue;

      const nowTs = this.now();
      this._lastToastAt = nowTs;
      this._toasts.unshift({
        eventId: ev.id,
        createdAt: nowTs,
        durationMs: TOAST_DURATION_MS[ev.severity],
      });
      this.notify();
      break;
    }

    if (this._pendingToasts.length > 0) {
      this.scheduleToastFlush(this.toastRateLimitMs);
    }
  }

  push(input: AppEventInput, opts?: { broadcast?: boolean }): string {
    const ts = input.timestamp ?? this.now();
    const isErrorLike = input.severity === "error" || input.severity === "critical";
    const safeValues = sanitizeEventValues(input.values, { includeFullPaths: false });
    const safeDetail = input.detail ? redactText(input.detail, { includeFullPaths: false }) : undefined;
    const safeItems = sanitizeEventItems(input.items, { includeFullPaths: false });

    // Deduplicate identical events within dedupeWindowMs.
    if (input.dedupeKey && !input.progress) {
      const existingIdx = this._events.findIndex(
        (e) =>
          !e.progress &&
          e.dedupeKey === input.dedupeKey &&
          ts - e.timestamp <= this.dedupeWindowMs
      );
      if (existingIdx >= 0) {
        const existing = this._events[existingIdx];
        const merged: AppEvent = {
          ...existing,
          ...input,
          id: existing.id,
          timestamp: ts,
          values: safeValues ?? existing.values,
          detail: safeDetail ?? existing.detail,
          items: safeItems ?? existing.items,
          occurrences: (existing.occurrences ?? 1) + 1,
          sticky: input.sticky ?? existing.sticky ?? isErrorLike,
          read: this._panelOpen && this._selectedEventId === existing.id ? true : false,
        };
        this._events.splice(existingIdx, 1);
        this._events.unshift(merged);
        if (merged.toast) {
          this.enqueueToast(merged);
        }
        this.schedulePersist();
        this.notify();
        return merged.id;
      }
    }

    const event: AppEvent = {
      ...input,
      id: input.id ?? this.nextId(),
      timestamp: ts,
      values: safeValues,
      detail: safeDetail,
      items: safeItems,
      occurrences: input.occurrences ?? 1,
      sticky: input.sticky ?? isErrorLike,
      read: input.progress ? true : (input.read ?? false),
    };

    this._events.unshift(event);
    this.enforceRingBuffer();

    if (event.toast && !event.progress) {
      this.enqueueToast(event);
    }

    if (!event.progress) {
      this.schedulePersist();
      if (opts?.broadcast !== false) {
        this.broadcastMessage({ type: "push", event: sanitizeForPersistence(event) });
      }
    }

    this.notify();
    return event.id;
  }

  update(id: string, patch: Partial<AppEvent>): void {
    const idx = this._events.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const prev = this._events[idx];
    const wasProgress = Boolean(prev.progress);

    const next: AppEvent = {
      ...prev,
      ...patch,
      id: prev.id,
      ...(patch.values !== undefined
        ? { values: sanitizeEventValues(patch.values, { includeFullPaths: false }) }
        : {}),
      ...(patch.detail !== undefined
        ? { detail: patch.detail ? redactText(patch.detail, { includeFullPaths: false }) : undefined }
        : {}),
      ...(patch.items !== undefined
        ? { items: sanitizeEventItems(patch.items, { includeFullPaths: false }) }
        : {}),
    };

    const isProgress = Boolean(next.progress);
    const isProgressTickOnly =
      wasProgress &&
      isProgress &&
      patch.progress !== undefined &&
      patch.severity === undefined &&
      patch.titleKey === undefined &&
      patch.toast === undefined;

    this._events[idx] = next;

    if (!isProgress && next.toast) {
      this.enqueueToast(next);
    }

    if (!isProgress) {
      this.schedulePersist();
    }

    this.notify({ jobsOnly: isProgressTickOnly });
  }

  dismiss(id: string): AppEvent | null {
    const idx = this._events.findIndex((e) => e.id === id);
    if (idx < 0) return null;
    const [removed] = this._events.splice(idx, 1);
    this._toasts = this._toasts.filter((t) => t.eventId !== id);
    this._pendingToasts = this._pendingToasts.filter((pid) => pid !== id);
    if (this._selectedEventId === id) {
      this._selectedEventId = null;
    }
    if (!removed.progress) {
      this._lastDismissed = removed;
      this.schedulePersist();
    }
    this.notify();
    return removed;
  }

  undoLastDismiss(): boolean {
    if (!this._lastDismissed) return false;
    const restored = this._lastDismissed;
    this._lastDismissed = null;
    this._events.unshift(restored);
    this._events.sort((a, b) => b.timestamp - a.timestamp);
    this.enforceRingBuffer();
    this.schedulePersist();
    this.notify();
    return true;
  }

  dismissToast(eventId: string): void {
    const before = this._toasts.length + this._pendingToasts.length;
    this._toasts = this._toasts.filter((t) => t.eventId !== eventId);
    this._pendingToasts = this._pendingToasts.filter((id) => id !== eventId);
    if (this._toasts.length + this._pendingToasts.length !== before) {
      this.notify();
    }
  }

  clear(filter?: { category?: EventCategory; severity?: EventSeverity }): void {
    const removedIds = new Set<string>();
    this._events = this._events.filter((e) => {
      // Keep active progress events running while clearing history.
      if (e.progress) return true;
      const matchesCat = !filter?.category || e.category === filter.category;
      const matchesSev = !filter?.severity || e.severity === filter.severity;
      if (matchesCat && matchesSev) {
        removedIds.add(e.id);
        return false;
      }
      return true;
    });
    this._toasts = this._toasts.filter((t) => !removedIds.has(t.eventId));
    this._pendingToasts = this._pendingToasts.filter((id) => !removedIds.has(id));
    if (this._selectedEventId && removedIds.has(this._selectedEventId)) {
      this._selectedEventId = null;
    }
    if (!filter) {
      this._sessionErrors = {};
      this._sessionStatus = {};
      this.notifyAllSessions();
      this.broadcastMessage({ type: "clear" });
    }
    this.schedulePersist();
    this.notify();
  }

  markRead(id: string): void {
    const ev = this._events.find((e) => e.id === id);
    if (!ev || ev.read) return;
    ev.read = true;
    this.schedulePersist();
    this.notify();
  }

  markAllRead(): void {
    let changed = false;
    for (const e of this._events) {
      if (!e.read) {
        e.read = true;
        changed = true;
      }
    }
    if (changed) {
      this.schedulePersist();
      this.notify();
    }
  }

  setPanelOpen(open: boolean): void {
    if (this._panelOpen === open) return;
    this._panelOpen = open;
    this.notify();
  }

  togglePanel(): void {
    this.setPanelOpen(!this._panelOpen);
  }

  selectEvent(id: string | null): void {
    if (this._selectedEventId === id) return;
    this._selectedEventId = id;
    if (id) {
      const ev = this._events.find((e) => e.id === id);
      if (ev && !ev.read) {
        ev.read = true;
        this.schedulePersist();
      }
    }
    this.notify();
  }

  openEventDetails(id: string): void {
    this._panelOpen = true;
    this._selectedEventId = id;
    const ev = this._events.find((e) => e.id === id);
    if (ev && !ev.read) {
      ev.read = true;
      this.schedulePersist();
    }
    this.notify();
  }

  // ---- Per-session inline feedback (survives view navigation) ----

  setSessionError(sessionId: string, entry: SessionFeedbackEntry | null): void {
    const prev = this._sessionErrors[sessionId];
    if (entry === null) {
      if (!prev) return;
      const next = { ...this._sessionErrors };
      delete next[sessionId];
      this._sessionErrors = next;
      this.notifySession(sessionId);
      this.notify();
      return;
    }
    if (prev && prev.eventId === entry.eventId && prev.summary === entry.summary) return;
    this._sessionErrors = { ...this._sessionErrors, [sessionId]: entry };
    this.notifySession(sessionId);
    this.notify();
  }

  setSessionStatus(sessionId: string, entry: SessionFeedbackEntry | null): void {
    const prev = this._sessionStatus[sessionId];
    if (entry === null) {
      if (!prev) return;
      const next = { ...this._sessionStatus };
      delete next[sessionId];
      this._sessionStatus = next;
      this.notifySession(sessionId);
      this.notify();
      return;
    }
    if (prev && prev.eventId === entry.eventId && prev.summary === entry.summary) return;
    this._sessionStatus = { ...this._sessionStatus, [sessionId]: entry };
    this.notifySession(sessionId);
    this.notify();
  }

  // ---- Persistence & Cross-window Sync ----

  flushPersistence(): void {
    if (this._persistTimer !== null) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    if (!this.persistEnabled || !this.storage) return;
    const serialized = serializeActivityForStorage(this._events);
    try {
      this.storage.setItem(ACTIVITY_STORAGE_KEY, serialized);
    } catch (err) {
      if (isQuotaExceededError(err)) {
        // Retry with smaller retention slice (15 events, 32 KB) so we never throw.
        try {
          const slim = serializeActivityForStorage(this._events, 15, 32 * 1024);
          this.storage.setItem(ACTIVITY_STORAGE_KEY, slim);
        } catch {
          // Give up silently rather than crashing or looping.
        }
      }
    }
  }

  private schedulePersist(): void {
    if (!this.persistEnabled || !this.storage) return;
    if (this.persistDebounceMs <= 0) {
      this.flushPersistence();
      return;
    }
    if (this._persistTimer !== null) clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.flushPersistence();
    }, this.persistDebounceMs);
  }

  applyExternalStoragePayload(rawJson: string | null): void {
    const { payload, corrupt } = migrateActivityPayload(rawJson);
    if (corrupt) return;
    const byId = new Map<string, AppEvent>();
    // Preserve active in-memory progress events
    for (const e of this._events) {
      if (e.progress) byId.set(e.id, e);
    }
    for (const pe of payload.events) {
      const existing = this._events.find((x) => x.id === pe.id);
      byId.set(pe.id, existing ? { ...pe, actions: existing.actions ?? pe.actions } : { ...pe });
    }
    this._events = [...byId.values()].sort((a, b) => b.timestamp - a.timestamp);
    this.enforceRingBuffer();
    this.notify();
  }

  private broadcastMessage(msg: BroadcastActivityMsg): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      // Ignore broadcast errors
    }
  }

  attachCrossWindowSync(): () => void {
    if (typeof window === "undefined") return () => {};

    const onStorage = (ev: StorageEvent) => {
      if (ev.key === ACTIVITY_STORAGE_KEY) {
        this.applyExternalStoragePayload(ev.newValue);
      }
    };
    const onUnload = () => this.flushPersistence();
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        this.flushPersistence();
      }
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    if (typeof BroadcastChannel !== "undefined") {
      try {
        this.channel = new BroadcastChannel("twincraft.activity");
        this.channel.onmessage = (ev: MessageEvent) => {
          const data = ev.data as BroadcastActivityMsg | undefined;
          if (!data) return;
          if (data.type === "push" && data.event) {
            if (!this._events.some((e) => e.id === data.event.id)) {
              this.push(
                {
                  ...data.event,
                  toast: data.event.severity === "error" || data.event.severity === "critical",
                },
                { broadcast: false }
              );
            }
          } else if (data.type === "clear") {
            this._events = this._events.filter((e) => Boolean(e.progress));
            this._toasts = [];
            this._pendingToasts = [];
            this.notify();
          }
        };
      } catch {
        this.channel = null;
      }
    }

    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("pagehide", onUnload);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      try {
        this.channel?.close();
      } catch {
        // Ignore
      }
      this.channel = null;
    };
  }

  /** Reset store state (used in tests). */
  reset(): void {
    if (this._toastRateTimer !== null) {
      clearTimeout(this._toastRateTimer);
      this._toastRateTimer = null;
    }
    if (this._persistTimer !== null) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    this._events = [];
    this._panelOpen = false;
    this._selectedEventId = null;
    this._toasts = [];
    this._pendingToasts = [];
    this._lastToastAt = -Infinity;
    this._lastDismissed = null;
    this._sessionErrors = {};
    this._sessionStatus = {};
    this.hadCorruptLoad = false;
    this.notifyAllSessions();
    this.notify();
  }
}

/** Shared application activity store singleton. */
export const activityStore = new ActivityStore();

/** Resolve an event's localized title text. */
export function resolveEventTitle(event: AppEvent): string {
  return tf(event.titleKey, event.values);
}

/** Resolve an event's localized message text (if present). */
export function resolveEventMessage(event: AppEvent): string | undefined {
  if (!event.messageKey) return undefined;
  return tf(event.messageKey, event.values);
}
