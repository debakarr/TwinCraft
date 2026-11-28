import { clsx } from "clsx";
import { CheckCircle2, FileDiff, FolderOpen, Play, Trash2, X } from "lucide-react";
import { useT } from "@/lib/i18n";
import type { FolderEntry } from "@/types";

export interface CompareQueueItem {
  entry: FolderEntry;
  opened: boolean;
}

export interface CompareQueuePanelProps {
  items: readonly CompareQueueItem[];
  onOpenItem: (entry: FolderEntry) => void;
  onOpenNext: () => void;
  onOpenAllTabs: () => void;
  onRemoveItem: (relativePath: string) => void;
  onClear: () => void;
}

export function CompareQueuePanel({
  items,
  onOpenItem,
  onOpenNext,
  onOpenAllTabs,
  onRemoveItem,
  onClear,
}: CompareQueuePanelProps) {
  const tr = useT();
  if (items.length === 0) return null;

  const doneCount = items.filter((i) => i.opened).length;
  const pct = Math.round((doneCount / items.length) * 100);
  const nextPending = items.find((i) => !i.opened);

  return (
    <section
      aria-label={tr("folder.compare.queueTitle")}
      data-testid="folder-compare-queue"
      className="border-t border-dv-border bg-dv-panel/95 px-3 py-2 text-xs"
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FileDiff size={14} className="text-dv-blue" />
          <span className="font-semibold">{tr("folder.compare.queueTitle")}</span>
          <span
            data-testid="folder-compare-queue-progress"
            className="rounded bg-dv-border/50 px-1.5 py-0.5 font-mono text-[11px] text-dv-text-muted tabular-nums"
          >
            {tr("folder.compare.queueProgress", { done: doneCount, total: items.length })}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!nextPending}
            data-testid="folder-compare-queue-next"
            onClick={onOpenNext}
            className="btn-primary inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-white disabled:opacity-40"
          >
            <Play size={11} /> {tr("folder.compare.openNext")}
          </button>
          <button
            type="button"
            data-testid="folder-compare-queue-open-tabs"
            onClick={onOpenAllTabs}
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-2 py-0.5 text-[11px]"
          >
            <FolderOpen size={11} /> {tr("folder.compare.openAllTabs")}
          </button>
          <button
            type="button"
            data-testid="folder-compare-queue-clear"
            onClick={onClear}
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-2 py-0.5 text-[11px] text-dv-text-muted hover:text-dv-text"
          >
            <X size={11} /> {tr("folder.compare.clearQueue")}
          </button>
        </div>
      </div>

      <div className="mb-1.5 h-1 w-full overflow-hidden rounded-full bg-dv-border/60">
        <div
          className="h-full bg-dv-blue transition-all"
          style={{ width: `${pct}%` }}
        />
      </div>

      <div className="flex max-h-28 flex-col gap-0.5 overflow-auto">
        {items.map((item) => (
          <div
            key={item.entry.relative_path}
            data-testid={`compare-queue-item-${item.entry.relative_path}`}
            className={clsx(
              "flex items-center justify-between gap-2 rounded px-2 py-1 hover:bg-dv-bg/70",
              item.opened && "text-dv-text-muted"
            )}
          >
            <button
              type="button"
              onClick={() => onOpenItem(item.entry)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {item.opened ? (
                <CheckCircle2 size={12} className="shrink-0 text-dv-equal" />
              ) : (
                <span className="h-2 w-2 shrink-0 rounded-full bg-dv-blue" />
              )}
              <span className="truncate font-mono">{item.entry.relative_path}</span>
            </button>
            <button
              type="button"
              onClick={() => onRemoveItem(item.entry.relative_path)}
              aria-label={`Remove ${item.entry.name} from compare queue`}
              className="rounded p-0.5 text-dv-text-muted hover:text-dv-diff"
            >
              <Trash2 size={11} />
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
