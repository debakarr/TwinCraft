/**
 * Bounded in-memory comparison log ring buffer and exporters (issue #19).
 *
 * Security & resource invariants:
 * - Fixed ring buffer capacity (default 5,000 entries); never grows without bound.
 * - Held in memory only — never persisted to localStorage by default.
 * - Never logs file contents: strips raw multi-line/binary blobs and caps detail length.
 * - Zero DOM, React, Zustand, or Electron dependencies.
 */
import { formatBytes } from "@/lib/format";
import type { FolderCompareResult, FolderEntry } from "@/types";

export type LogLevel = "info" | "warn" | "error";
export type LogScope = "scan" | "compare" | "copy" | "delete" | "sync" | "settings";

export interface LogEntry {
  id: string;
  at: number;
  level: LogLevel;
  scope: LogScope;
  message: string;
  path?: string;
  detail?: string;
}

export interface LogFilter {
  level?: LogLevel | "all";
  query?: string;
}

export const DEFAULT_LOG_CAPACITY = 5_000;
const MAX_MESSAGE_CHARS = 512;
const MAX_DETAIL_CHARS = 512;
const MAX_ERRORS_PER_SCAN = 250;

let logSeq = 0;

function sanitizeLogText(text: string, maxLen: number): string {
  // Collapse control characters and newlines so multi-line file dumps can never sneak into logs.
  const singleLine = text.replace(/[\r\n\t\0]+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

export class FolderLogBuffer {
  private readonly capacity: number;
  private readonly ring: Array<LogEntry | undefined>;
  private head = 0;
  private count = 0;
  private droppedCount = 0;

  constructor(capacity: number = DEFAULT_LOG_CAPACITY) {
    this.capacity = Math.max(1, Math.floor(capacity));
    this.ring = new Array<LogEntry | undefined>(this.capacity);
  }

  get maxCapacity(): number {
    return this.capacity;
  }

  get size(): number {
    return this.count;
  }

  get dropped(): number {
    return this.droppedCount;
  }

  push(input: Omit<LogEntry, "id" | "at"> & { id?: string; at?: number }): LogEntry {
    const entry: LogEntry = {
      id: input.id ?? `log_${Date.now().toString(36)}_${(++logSeq).toString(36)}`,
      at: input.at ?? Date.now(),
      level: input.level,
      scope: input.scope,
      message: sanitizeLogText(input.message, MAX_MESSAGE_CHARS),
      ...(input.path ? { path: sanitizeLogText(input.path, 512) } : {}),
      ...(input.detail ? { detail: sanitizeLogText(input.detail, MAX_DETAIL_CHARS) } : {}),
    };

    const writeIdx = (this.head + this.count) % this.capacity;
    this.ring[writeIdx] = entry;
    if (this.count < this.capacity) {
      this.count++;
    } else {
      this.head = (this.head + 1) % this.capacity;
      this.droppedCount++;
    }
    return entry;
  }

  pushMany(inputs: ReadonlyArray<Omit<LogEntry, "id" | "at"> & { id?: string; at?: number }>): void {
    for (let i = 0; i < inputs.length; i++) {
      this.push(inputs[i]);
    }
  }

  clear(): void {
    this.ring.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.droppedCount = 0;
  }

  /** Return entries in chronological order (oldest first). */
  toArray(): LogEntry[] {
    const out = new Array<LogEntry>(this.count);
    for (let i = 0; i < this.count; i++) {
      out[i] = this.ring[(this.head + i) % this.capacity]!;
    }
    return out;
  }

  filter(filter?: LogFilter): LogEntry[] {
    const all = this.toArray();
    if (!filter) return all;
    const level = filter.level && filter.level !== "all" ? filter.level : null;
    const q = filter.query?.trim().toLowerCase() ?? "";
    if (!level && !q) return all;
    return all.filter((entry) => {
      if (level && entry.level !== level) return false;
      if (!q) return true;
      return (
        entry.message.toLowerCase().includes(q) ||
        entry.scope.toLowerCase().includes(q) ||
        (entry.path?.toLowerCase().includes(q) ?? false) ||
        (entry.detail?.toLowerCase().includes(q) ?? false)
      );
    });
  }

  formatAsText(entries?: readonly LogEntry[]): string {
    return formatLogAsText(entries ?? this.toArray());
  }

  formatAsJson(entries?: readonly LogEntry[]): string {
    return formatLogAsJson(entries ?? this.toArray());
  }
}

export function formatLogTimestamp(at: number): string {
  const d = new Date(at);
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function formatLogAsText(entries: readonly LogEntry[]): string {
  return entries
    .map((e) => {
      const ts = formatLogTimestamp(e.at);
      const lvl = e.level.toUpperCase().padEnd(5, " ");
      const scope = `[${e.scope}]`;
      const pathPart = e.path ? ` (${e.path})` : "";
      const detailPart = e.detail ? ` — ${e.detail}` : "";
      return `${ts} ${lvl} ${scope} ${e.message}${pathPart}${detailPart}`;
    })
    .join("\n");
}

export function formatLogAsJson(entries: readonly LogEntry[]): string {
  return JSON.stringify(
    {
      schema: "diverge.folder-log",
      version: 1,
      exportedAt: Date.now(),
      count: entries.length,
      entries,
    },
    null,
    2
  );
}

/**
 * Build structured scan summary + per-entry error log records from a `FolderCompareResult`.
 * Never records any file content bytes or text.
 */
export function buildScanLogEntries(
  result: FolderCompareResult,
  meta?: { durationMs?: number; bytesRead?: number }
): Array<Omit<LogEntry, "id" | "at">> {
  const entries: Array<Omit<LogEntry, "id" | "at">> = [];
  const stats = result.stats;
  const durationMs = meta?.durationMs ?? result.scanMeta?.durationMs;
  const bytesRead = meta?.bytesRead ?? result.scanMeta?.bytesRead;
  const totalFiles =
    stats.equal +
    stats.different +
    stats.left_only +
    stats.right_only +
    (stats.errors ?? 0) +
    (stats.unknown ?? 0) +
    (stats.links ?? 0);

  const summaryParts = [
    `Scanned ${totalFiles} file${totalFiles === 1 ? "" : "s"}`,
    `${stats.folders_compared} folder${stats.folders_compared === 1 ? "" : "s"}`,
  ];
  if (bytesRead !== undefined && bytesRead > 0) {
    summaryParts.push(`${formatBytes(bytesRead)} read`);
  }
  if (durationMs !== undefined) {
    summaryParts.push(`${Math.round(durationMs)} ms`);
  }

  const detailParts = [
    `equal: ${stats.equal}`,
    `different: ${stats.different}`,
    `left-only: ${stats.left_only}`,
    `right-only: ${stats.right_only}`,
  ];
  if ((stats.unknown ?? 0) > 0) detailParts.push(`unknown: ${stats.unknown}`);
  if ((stats.links ?? 0) > 0) detailParts.push(`links: ${stats.links}`);
  if ((stats.errors ?? 0) > 0) detailParts.push(`errors: ${stats.errors}`);

  const hasErrors = (stats.errors ?? 0) > 0;
  entries.push({
    level: hasErrors ? "warn" : "info",
    scope: "scan",
    message: summaryParts.join(", "),
    detail: detailParts.join(", "),
  });

  // Collect per-entry errors (bounded so a massive error tree cannot flood the ring buffer).
  let recordedErrors = 0;
  let totalErrorNodes = 0;
  const stack: FolderEntry[] = [...result.entries];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.status === "error" || node.detail?.error) {
      totalErrorNodes++;
      if (recordedErrors < MAX_ERRORS_PER_SCAN) {
        const code = node.detail?.error?.code ?? "EIO";
        const msg = node.detail?.error?.message ?? "Failed to read or compare entry";
        entries.push({
          level: "error",
          scope: "compare",
          message: `${code}: ${msg}`,
          path: node.relative_path,
        });
        recordedErrors++;
      }
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push(node.children[i]);
    }
  }

  if (totalErrorNodes > recordedErrors) {
    entries.push({
      level: "warn",
      scope: "compare",
      message: `Omitted ${totalErrorNodes - recordedErrors} additional per-file error entries from log.`,
    });
  }

  return entries;
}
