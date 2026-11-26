import { useMemo, useState } from "react";
import { clsx } from "clsx";
import { Copy, Download, Search, Trash2, AlertTriangle, Info, AlertCircle, Check } from "lucide-react";
import {
  formatLogAsJson,
  formatLogAsText,
  formatLogTimestamp,
  type LogEntry,
  type LogLevel,
} from "@/lib/folder/log";
import { VirtualRows } from "@/components/virtual";

export interface FolderLogPanelProps {
  entries: readonly LogEntry[];
  droppedCount?: number;
  onClear: () => void;
  onSelectPath: (relativePath: string) => void;
}

function downloadBlob(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function FolderLogPanel({
  entries,
  droppedCount = 0,
  onClear,
  onSelectPath,
}: FolderLogPanelProps) {
  const [levelFilter, setLevelFilter] = useState<LogLevel | "all">("all");
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState(false);

  const counts = useMemo(() => {
    let info = 0;
    let warn = 0;
    let error = 0;
    for (const e of entries) {
      if (e.level === "error") error++;
      else if (e.level === "warn") warn++;
      else info++;
    }
    return { all: entries.length, info, warn, error };
  }, [entries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      if (levelFilter !== "all" && e.level !== levelFilter) return false;
      if (!q) return true;
      return (
        e.message.toLowerCase().includes(q) ||
        e.scope.toLowerCase().includes(q) ||
        (e.path?.toLowerCase().includes(q) ?? false) ||
        (e.detail?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [entries, levelFilter, query]);

  const virtualRows = useMemo(
    () => filtered.map((entry) => ({ key: entry.id, entry })),
    [filtered]
  );

  const handleCopyAll = async () => {
    const text = formatLogAsText(filtered);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Fallback if clipboard API unavailable
    }
  };

  return (
    <div data-testid="folder-log-panel" className="flex h-full min-h-0 flex-col bg-bc-panel text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bc-border bg-bc-bg/40 px-2.5 py-1.5">
        <div className="flex items-center gap-1" role="group" aria-label="Filter log by level">
          {(["all", "info", "warn", "error"] as const).map((lvl) => (
            <button
              key={lvl}
              type="button"
              data-testid={`folder-log-level-${lvl}`}
              aria-pressed={levelFilter === lvl}
              onClick={() => setLevelFilter(lvl)}
              className={clsx(
                "rounded px-2 py-0.5 text-[11px] font-medium capitalize transition-colors",
                levelFilter === lvl
                  ? "bg-bc-blue/15 text-bc-blue"
                  : "text-bc-text-muted hover:text-bc-text"
              )}
            >
              {lvl} ({counts[lvl]})
            </button>
          ))}
        </div>

        <div className="flex min-w-[160px] flex-1 max-w-xs items-center gap-1 rounded border border-bc-border bg-bc-bg px-2 py-0.5">
          <Search size={12} className="shrink-0 text-bc-text-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter log…"
            aria-label="Filter comparison log"
            data-testid="folder-log-search"
            className="w-full bg-transparent text-xs text-bc-text outline-none placeholder:text-bc-text-muted"
          />
        </div>

        <div className="flex items-center gap-1">
          {droppedCount > 0 && (
            <span className="text-[10px] text-bc-text-muted" title="Ring buffer evicted oldest entries">
              ({droppedCount} older dropped)
            </span>
          )}
          <button
            type="button"
            data-testid="folder-log-copy"
            disabled={filtered.length === 0}
            onClick={() => void handleCopyAll()}
            title="Copy visible log entries"
            className="toolbar-btn inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-bc-text-muted hover:text-bc-text disabled:opacity-40"
          >
            {copied ? <Check size={12} className="text-bc-equal" /> : <Copy size={12} />}
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            data-testid="folder-log-export-txt"
            disabled={filtered.length === 0}
            onClick={() =>
              downloadBlob("folder-compare-log.txt", formatLogAsText(filtered), "text/plain;charset=utf-8")
            }
            title="Export log as plain text"
            className="toolbar-btn inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-bc-text-muted hover:text-bc-text disabled:opacity-40"
          >
            <Download size={12} /> TXT
          </button>
          <button
            type="button"
            data-testid="folder-log-export-json"
            disabled={filtered.length === 0}
            onClick={() =>
              downloadBlob("folder-compare-log.json", formatLogAsJson(filtered), "application/json;charset=utf-8")
            }
            title="Export log as JSON"
            className="toolbar-btn inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-bc-text-muted hover:text-bc-text disabled:opacity-40"
          >
            <Download size={12} /> JSON
          </button>
          <button
            type="button"
            data-testid="folder-log-clear"
            disabled={entries.length === 0}
            onClick={onClear}
            title="Clear comparison log"
            className="toolbar-btn inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-bc-text-muted hover:text-bc-diff disabled:opacity-40"
          >
            <Trash2 size={12} /> Clear
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1">
        <VirtualRows
          rows={virtualRows}
          rowHeight={24}
          role="log"
          colCount={4}
          ariaLabel="Comparison log entries"
          testId="folder-log-rows"
          emptyState={
            <div className="flex h-full items-center justify-center p-4 text-xs text-bc-text-muted">
              {entries.length === 0
                ? "No log entries yet. Run a comparison or folder operation to record events."
                : "No log entries match the active filter."}
            </div>
          }
          renderRow={({ entry }) => (
            <div
              data-testid="folder-log-entry"
              data-level={entry.level}
              className={clsx(
                "flex h-6 items-center gap-2 border-b border-bc-border/30 px-2.5 font-mono text-[11px]",
                entry.level === "error" && "bg-bc-error/[0.06]",
                entry.level === "warn" && "bg-bc-newer/[0.05]"
              )}
            >
              <span className="shrink-0 text-bc-text-muted tabular-nums">
                {formatLogTimestamp(entry.at).slice(11)}
              </span>
              <span
                className={clsx(
                  "inline-flex shrink-0 items-center gap-0.5 uppercase font-semibold w-12",
                  entry.level === "error" && "text-bc-error",
                  entry.level === "warn" && "text-bc-newer",
                  entry.level === "info" && "text-bc-blue"
                )}
              >
                {entry.level === "error" ? (
                  <AlertCircle size={11} aria-hidden="true" />
                ) : entry.level === "warn" ? (
                  <AlertTriangle size={11} aria-hidden="true" />
                ) : (
                  <Info size={11} aria-hidden="true" />
                )}
                {entry.level}
              </span>
              <span className="shrink-0 rounded bg-bc-bg px-1 text-[10px] text-bc-text-muted">
                {entry.scope}
              </span>
              {entry.path && (
                <button
                  type="button"
                  data-testid="folder-log-path-link"
                  onClick={() => onSelectPath(entry.path!)}
                  title={`Select ${entry.path}`}
                  className="shrink-0 max-w-[260px] truncate text-bc-link underline decoration-bc-link/40 hover:decoration-bc-link"
                >
                  {entry.path}
                </button>
              )}
              <span className="min-w-0 flex-1 truncate text-bc-text" title={entry.message}>
                {entry.message}
              </span>
              {entry.detail && (
                <span className="shrink-0 max-w-[340px] truncate text-bc-text-muted" title={entry.detail}>
                  {entry.detail}
                </span>
              )}
            </div>
          )}
        />
      </div>
    </div>
  );
}
