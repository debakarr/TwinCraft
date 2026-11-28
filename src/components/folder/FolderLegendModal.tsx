import { useEffect } from "react";
import { clsx } from "clsx";
import { FilterX, X } from "lucide-react";
import { STATUS_REGISTRY, type StatusRegistryEntry } from "@/lib/folder/status";
import { StatusIcon } from "@/components/StatusIcon";
import type { EntryStatus } from "@/types";

export interface FolderLegendModalProps {
  counts: Record<EntryStatus, number>;
  activeStatusFilter: EntryStatus | null;
  onSelectStatusFilter: (status: EntryStatus | null) => void;
  onClose: () => void;
}

export function FolderLegendModal({
  counts,
  activeStatusFilter,
  onSelectStatusFilter,
  onClose,
}: FolderLegendModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const fileStatuses = STATUS_REGISTRY.filter((s) => !s.isFolder);
  const folderStatuses = STATUS_REGISTRY.filter((s) => s.isFolder);

  const renderSection = (title: string, items: readonly StatusRegistryEntry[]) => (
    <div className="space-y-1">
      <h4 className="px-1 text-[11px] font-semibold uppercase tracking-wide text-tc-text-muted">
        {title}
      </h4>
      <div className="space-y-1" role="list" aria-label={title}>
        {items.map((item) => {
          const count = counts[item.status] ?? 0;
          const active = activeStatusFilter === item.status;
          return (
            <button
              key={item.status}
              type="button"
              role="listitem"
              data-testid={`legend-status-${item.status}`}
              aria-pressed={active}
              onClick={() => {
                onSelectStatusFilter(active ? null : item.status);
              }}
              className={clsx(
                "flex w-full items-center justify-between gap-3 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors",
                active
                  ? "border-tc-blue bg-tc-blue/10 ring-1 ring-tc-blue/30"
                  : "border-tc-border/60 bg-tc-bg/30 hover:bg-tc-bg"
              )}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded bg-tc-panel border border-tc-border/60">
                  <StatusIcon status={item.status} size={15} />
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className={clsx("font-semibold", item.colorClass)}>{item.label}</span>
                    <span className="font-mono text-[10px] text-tc-text-muted" aria-hidden="true">
                      {item.glyph}
                    </span>
                    {active && (
                      <span className="rounded bg-tc-blue/15 px-1.5 py-px text-[10px] font-medium text-tc-blue">
                        Filtered
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-tc-text-muted">{item.meaning}</p>
                </div>
              </div>
              <span
                data-testid={`legend-count-${item.status}`}
                className={clsx(
                  "shrink-0 rounded-full px-2 py-0.5 font-mono text-[11px] tabular-nums",
                  count > 0
                    ? "bg-tc-panel font-semibold text-tc-text border border-tc-border"
                    : "text-tc-text-muted"
                )}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Folder comparison status legend"
        data-testid="folder-legend-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-lg border border-tc-border bg-tc-panel shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-tc-border px-4 py-3">
          <div>
            <h3 className="text-sm font-semibold text-tc-text">Status Legend</h3>
            <p className="text-xs text-tc-text-muted">
              Click any status to filter the folder view. Click again to clear.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {activeStatusFilter && (
              <button
                type="button"
                data-testid="legend-clear-filter-btn"
                onClick={() => onSelectStatusFilter(null)}
                className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-2 py-1 text-xs text-tc-text"
              >
                <FilterX size={13} /> Clear filter
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close legend"
              className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3">
          {renderSection("File Statuses", fileStatuses)}
          {renderSection("Folder Rollup Statuses", folderStatuses)}
        </div>

        <div className="flex items-center justify-between border-t border-tc-border px-4 py-2 text-[11px] text-tc-text-muted">
          <span>
            Content badges: <strong className="font-mono">CRC</strong>,{" "}
            <strong className="font-mono">BIN</strong>,{" "}
            <strong className="font-mono">RULES</strong>,{" "}
            <strong className="font-mono">VER</strong> appear when a content test ran.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="btn-primary rounded-md px-3 py-1 text-xs font-medium text-white"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
