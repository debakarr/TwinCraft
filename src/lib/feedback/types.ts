/**
 * Core types for the Activity Center, notifications, typed errors,
 * recovery flows, and structured diagnostics (#35).
 *
 * Framework-agnostic: no React, DOM, or Electron imports.
 */

export type EventSeverity = "info" | "success" | "warning" | "error" | "critical";

export type EventCategory =
  | "comparison"
  | "scan"
  | "copy"
  | "delete"
  | "sync"
  | "merge"
  | "save"
  | "session"
  | "settings"
  | "update"
  | "system";

export type RecoveryKind =
  | "retry"
  | "re-pick"
  | "reload"
  | "open-settings"
  | "reset-view"
  | "contact-support";

export interface EventAction {
  id: string;
  labelKey: string;
  kind: "primary" | "secondary" | "destructive";
  /** Run a registered application command (#31). */
  commandId?: string;
  /** Optional arguments for `commandId`. */
  commandArgs?: Record<string, unknown>;
  /** Optional declarative recovery kind resolved at action time (survives reload). */
  recoveryKind?: RecoveryKind;
  /** Optional runtime handler (ephemeral; never persisted). */
  handler?: () => void | Promise<void>;
  /** Close/dismiss the event after the action succeeds. */
  dismissOnSuccess?: boolean;
}

export interface EventProgress {
  /** Progress fraction 0–1, or null for indeterminate. */
  value: number | null;
  labelKey?: string;
  values?: Record<string, unknown>;
  phase?: string;
  startedAt?: number;
  jobId?: string;
  cancellable?: boolean;
}

export interface AppEvent {
  id: string;
  severity: EventSeverity;
  category: EventCategory;
  /** Message key resolved through #33 (or feedback catalog), not raw English. */
  titleKey: string;
  messageKey?: string;
  /** Structured values for message interpolation (always redacted). */
  values?: Record<string, unknown>;
  /** Technical detail for the expandable section; never a raw stack in the primary message. */
  detail?: string;
  /** Optional list of per-item failures (e.g. failed sync entries), redacted. */
  items?: readonly string[];
  /** Stable error code for mapping and deduplication. */
  code?: string;
  timestamp: number;
  sessionId?: string;
  /** Deduplicate identical events within a window. */
  dedupeKey?: string;
  /** Number of coalesced occurrences (defaults to 1). */
  occurrences?: number;
  /** Sticky events stay until dismissed; errors default to sticky in the activity center. */
  sticky?: boolean;
  /** Progress for long-running work, 0–1 or null for indeterminate. Ephemeral; never persisted. */
  progress?: EventProgress;
  actions?: EventAction[];
  /** Whether this event should produce a toast in addition to the activity entry. */
  toast?: boolean;
  /** Read/unread state for the activity center. */
  read?: boolean;
}

export type AppEventInput = Omit<AppEvent, "id" | "timestamp"> & {
  id?: string;
  timestamp?: number;
};

export interface ToastItem {
  eventId: string;
  createdAt: number;
  /** Auto-dismiss duration in ms, or null for sticky (error/critical). */
  durationMs: number | null;
}

export type ErrorKind =
  | "validation"
  | "not-found"
  | "permission"
  | "read-only"
  | "conflict"
  | "unsupported"
  | "network"
  | "io"
  | "parse"
  | "quota"
  | "cancelled"
  | "timeout"
  | "internal"
  | "unknown";

export interface AppError extends Error {
  kind: ErrorKind;
  code: string;
  /** Message key for the user-facing summary. */
  messageKey: string;
  values?: Record<string, unknown>;
  /** Whether retrying the same operation could succeed. */
  retryable: boolean;
  /** Suggested recovery actions. */
  recovery?: RecoveryKind[];
  /** Safe technical detail for diagnostics. */
  detail?: string;
  cause?: unknown;
}

export interface ErrorContext {
  operation: string;
  sessionId?: string;
  format?: string;
  providerKind?: string;
  /** Optional display name or redacted path label. */
  target?: string;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  timestamp: number;
  level: LogLevel;
  code?: string;
  operation: string;
  durationMs?: number;
  sessionId?: string;
  providerKind?: string;
  appVersion: string;
  message?: string;
}

export interface PersistedEventAction {
  id: string;
  labelKey: string;
  kind: "primary" | "secondary" | "destructive";
  commandId?: string;
  recoveryKind?: RecoveryKind;
  dismissOnSuccess?: boolean;
}

export interface PersistedAppEvent {
  id: string;
  severity: EventSeverity;
  category: EventCategory;
  titleKey: string;
  messageKey?: string;
  values?: Record<string, unknown>;
  detail?: string;
  items?: readonly string[];
  code?: string;
  timestamp: number;
  sessionId?: string;
  dedupeKey?: string;
  occurrences?: number;
  sticky?: boolean;
  actions?: PersistedEventAction[];
  read?: boolean;
}

export interface PersistedActivityPayloadV1 {
  version: 1;
  events: PersistedAppEvent[];
}

export interface ActivityState {
  events: readonly AppEvent[];
  unread: number;
  panelOpen: boolean;
  /** Ring buffer cap; oldest non-sticky events are dropped first. */
  maxEvents: number;

  push(event: AppEventInput): string;
  update(id: string, patch: Partial<AppEvent>): void;
  dismiss(id: string): AppEvent | null;
  clear(filter?: { category?: EventCategory; severity?: EventSeverity }): void;
  markAllRead(): void;
  subscribe(fn: () => void): () => void;
}
