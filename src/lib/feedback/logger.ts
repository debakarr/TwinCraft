/**
 * Structured logger with bounded ring buffer & redacted diagnostics export (#35).
 *
 * - Bounded in-memory ring buffer (default 500 entries).
 * - Records only safe metadata: timestamp, level, code, operation, durationMs,
 *   sessionId, providerKind, appVersion, redacted message.
 * - Never records file contents, clipboard contents, or secrets.
 * - No automatic uploads, no telemetry, no network calls.
 */

import { redactPath, redactText } from "./redact";
import type { AppEvent, LogEntry, LogLevel } from "./types";

export const DEFAULT_LOG_CAPACITY = 500;

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function defaultAppVersion(): string {
  try {
    if (typeof __APP_VERSION__ === "string") return __APP_VERSION__;
  } catch {
    // Node/Vitest without Vite define
  }
  return "1.3.0";
}

export interface LogInput {
  level: LogLevel;
  operation: string;
  code?: string;
  durationMs?: number;
  sessionId?: string;
  providerKind?: string;
  message?: string;
  timestamp?: number;
}

export class StructuredLogger {
  private readonly capacity: number;
  private readonly entries: LogEntry[] = [];
  private minLevel: LogLevel = "info";
  private readonly appVersion: string;
  private readonly now: () => number;

  constructor(opts?: {
    capacity?: number;
    minLevel?: LogLevel;
    appVersion?: string;
    now?: () => number;
  }) {
    this.capacity = Math.max(10, opts?.capacity ?? DEFAULT_LOG_CAPACITY);
    this.minLevel = opts?.minLevel ?? "info";
    this.appVersion = opts?.appVersion ?? defaultAppVersion();
    this.now = opts?.now ?? (() => Date.now());
  }

  setMinLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  getMinLevel(): LogLevel {
    return this.minLevel;
  }

  log(input: LogInput): LogEntry | null {
    if (LEVEL_RANK[input.level] < LEVEL_RANK[this.minLevel]) {
      return null;
    }
    const entry: LogEntry = {
      timestamp: input.timestamp ?? this.now(),
      level: input.level,
      operation: input.operation,
      appVersion: this.appVersion,
      ...(input.code ? { code: input.code } : {}),
      ...(input.durationMs !== undefined ? { durationMs: Math.round(input.durationMs) } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.providerKind ? { providerKind: input.providerKind } : {}),
      ...(input.message ? { message: redactText(input.message, { includeFullPaths: false }) } : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    return entry;
  }

  debug(operation: string, extra?: Omit<LogInput, "level" | "operation">): LogEntry | null {
    return this.log({ level: "debug", operation, ...extra });
  }

  info(operation: string, extra?: Omit<LogInput, "level" | "operation">): LogEntry | null {
    return this.log({ level: "info", operation, ...extra });
  }

  warn(operation: string, extra?: Omit<LogInput, "level" | "operation">): LogEntry | null {
    return this.log({ level: "warn", operation, ...extra });
  }

  error(operation: string, extra?: Omit<LogInput, "level" | "operation">): LogEntry | null {
    return this.log({ level: "error", operation, ...extra });
  }

  getEntries(): readonly LogEntry[] {
    return this.entries;
  }

  clear(): void {
    this.entries.length = 0;
  }
}

export const appLogger = new StructuredLogger();

export interface DiagnosticsContext {
  appVersion?: string;
  os?: string;
  runtime?: string;
  locale?: string;
  activeView?: string;
  providerKinds?: readonly string[];
  events?: readonly AppEvent[];
  logs?: readonly LogEntry[];
  /** Default false: paths redacted to basename + hash. Opt-in full paths still redact secrets. */
  includeFullPaths?: boolean;
  /** Optional raw paths for the active session (only included when `includeFullPaths: true`, else redacted). */
  activePaths?: readonly string[];
}

export interface DiagnosticsReport {
  schemaVersion: 1;
  generatedAt: string;
  contentsExcluded: true;
  note: string;
  appVersion: string;
  os: string;
  runtime: string;
  locale: string;
  activeView: string;
  providerKinds: string[];
  activeInputs?: string[];
  recentErrors: Array<{
    timestamp: string;
    severity: string;
    category: string;
    code: string;
    occurrences: number;
    detail?: string;
    failedItemCount?: number;
  }>;
  recentLogs: Array<{
    timestamp: string;
    level: LogLevel;
    operation: string;
    code?: string;
    durationMs?: number;
    providerKind?: string;
    message?: string;
  }>;
}

function detectEnvironment(): { os: string; runtime: string; locale: string } {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const win = typeof window !== "undefined" ? (window as { twincraftDesktop?: { platform?: string; isDesktop?: boolean } }) : undefined;
  const os =
    win?.twincraftDesktop?.platform ??
    nav?.platform ??
    (typeof process !== "undefined" ? process.platform : "unknown");
  const ua = nav?.userAgent ?? "";
  const isElectron = Boolean(win?.twincraftDesktop?.isDesktop) || /Electron\//i.test(ua);
  const chromeMatch = ua.match(/Chrome\/([\d.]+)/);
  const electronMatch = ua.match(/Electron\/([\d.]+)/);
  const runtime = isElectron
    ? `Electron${electronMatch ? `/${electronMatch[1]}` : ""}${chromeMatch ? ` Chromium/${chromeMatch[1]}` : ""}`
    : chromeMatch
      ? `Chromium/${chromeMatch[1]}`
      : "Browser/Node";
  const locale = nav?.language ?? "en-US";
  return { os, runtime, locale };
}

/** Build a structured, privacy-safe diagnostics payload (no file contents, clipboard, or secrets). */
export function buildDiagnosticsReport(ctx: DiagnosticsContext): DiagnosticsReport {
  const env = detectEnvironment();
  const includeFullPaths = Boolean(ctx.includeFullPaths);
  const events = ctx.events ?? [];
  const logs = ctx.logs ?? appLogger.getEntries();

  const recentErrors = events
    .filter((e) => e.severity === "error" || e.severity === "critical" || e.severity === "warning")
    .slice(0, 25)
    .map((e) => ({
      timestamp: new Date(e.timestamp).toISOString(),
      severity: e.severity,
      category: e.category,
      code: e.code ?? "NO_CODE",
      occurrences: e.occurrences ?? 1,
      ...(e.detail ? { detail: redactText(e.detail, { includeFullPaths }) } : {}),
      ...(e.items && e.items.length > 0 ? { failedItemCount: e.items.length } : {}),
    }));

  const recentLogs = logs.slice(-50).map((l) => ({
    timestamp: new Date(l.timestamp).toISOString(),
    level: l.level,
    operation: l.operation,
    ...(l.code ? { code: l.code } : {}),
    ...(l.durationMs !== undefined ? { durationMs: l.durationMs } : {}),
    ...(l.providerKind ? { providerKind: l.providerKind } : {}),
    ...(l.message ? { message: redactText(l.message, { includeFullPaths }) } : {}),
  }));

  const activeInputs =
    ctx.activePaths && ctx.activePaths.length > 0
      ? ctx.activePaths.map((p) => redactPath(p, { includeFullPaths }))
      : undefined;

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    contentsExcluded: true,
    note: includeFullPaths
      ? "File contents, clipboard contents, and secrets are excluded. User opted in to include full paths."
      : "File contents, clipboard contents, secrets, and full paths are excluded by default.",
    appVersion: ctx.appVersion ?? defaultAppVersion(),
    os: ctx.os ?? env.os,
    runtime: ctx.runtime ?? env.runtime,
    locale: ctx.locale ?? env.locale,
    activeView: ctx.activeView ?? "home",
    providerKinds: [...(ctx.providerKinds ?? [])],
    ...(activeInputs ? { activeInputs } : {}),
    recentErrors,
    recentLogs,
  };
}

/** Format diagnostics as a compact Markdown + JSON block ready for clipboard copy. */
export function formatDiagnosticsMarkdown(ctx: DiagnosticsContext): string {
  const report = buildDiagnosticsReport(ctx);
  const lines = [
    `# TwinCraft Diagnostics (v${report.appVersion})`,
    "",
    `- **OS**: ${report.os}`,
    `- **Runtime**: ${report.runtime}`,
    `- **Locale**: ${report.locale}`,
    `- **Active View**: ${report.activeView}`,
    `- **Providers**: ${report.providerKinds.length > 0 ? report.providerKinds.join(", ") : "none"}`,
    `- **Privacy**: ${report.note}`,
    "",
    "```json",
    JSON.stringify(report, null, 2),
    "```",
  ];
  return lines.join("\n");
}

export interface ActivityExportEnvelope {
  schemaVersion: 1;
  exportedAt: string;
  redacted: boolean;
  note: string;
  events: Array<{
    id: string;
    timestamp: string;
    severity: string;
    category: string;
    titleKey: string;
    messageKey?: string;
    code?: string;
    occurrences: number;
    sessionId?: string;
    detail?: string;
    items?: readonly string[];
  }>;
}

/** Build validated, redacted JSON for "Export activity". */
export function buildActivityExportJson(
  events: readonly AppEvent[],
  opts?: { includeFullPaths?: boolean }
): string {
  const includeFullPaths = Boolean(opts?.includeFullPaths);
  const envelope: ActivityExportEnvelope = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    redacted: !includeFullPaths,
    note: includeFullPaths
      ? "File contents, clipboard contents, and secrets are excluded."
      : "File contents, clipboard contents, secrets, and full paths are redacted.",
    events: events
      .filter((e) => !e.progress)
      .map((e) => ({
        id: e.id,
        timestamp: new Date(e.timestamp).toISOString(),
        severity: e.severity,
        category: e.category,
        titleKey: e.titleKey,
        ...(e.messageKey ? { messageKey: e.messageKey } : {}),
        ...(e.code ? { code: e.code } : {}),
        occurrences: e.occurrences ?? 1,
        ...(e.sessionId ? { sessionId: e.sessionId } : {}),
        ...(e.detail ? { detail: redactText(e.detail, { includeFullPaths }) } : {}),
        ...(e.items && e.items.length > 0
          ? { items: e.items.map((it) => redactText(it, { includeFullPaths })) }
          : {}),
      })),
  };
  return JSON.stringify(envelope, null, 2);
}
