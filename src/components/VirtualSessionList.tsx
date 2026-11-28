import { useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { Lock, TriangleAlert, X } from "lucide-react";
import { ViewIcon, viewTileBg } from "@/components/ViewIcon";
import { displayName } from "@/lib/fileStore";
import { sessionInputsAlive, type SessionRecord } from "@/lib/sessions";
import { getView } from "@/lib/views";

export interface VirtualSessionListProps {
  sessions: SessionRecord[];
  onOpen: (record: SessionRecord) => void;
  onRemove: (id: string) => void;
  height?: number;
  rowHeight?: number;
  overscan?: number;
}

/**
 * Fixed-row virtualizer for the Home sessions list so 500+ sessions render in
 * well under 100 ms with bounded DOM nodes.
 */
export function VirtualSessionList({
  sessions,
  onOpen,
  onRemove,
  height = 360,
  rowHeight = 48,
  overscan = 5,
}: VirtualSessionListProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);

  const totalHeight = sessions.length * rowHeight;
  const visibleCount = Math.ceil(height / rowHeight);

  const { start, end } = useMemo(() => {
    const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    const last = Math.min(sessions.length, first + visibleCount + overscan * 2);
    return { start: first, end: last };
  }, [scrollTop, rowHeight, overscan, visibleCount, sessions.length]);

  const slice = sessions.slice(start, end);

  if (sessions.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-tc-border px-3 py-4 text-center text-xs italic text-tc-text-muted">
        No saved sessions yet
      </p>
    );
  }

  return (
    <div
      ref={containerRef}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      style={{ maxHeight: height }}
      className="overflow-y-auto"
      data-testid="virtual-session-list"
    >
      <div style={{ height: totalHeight, position: "relative" }}>
        <div style={{ transform: `translateY(${start * rowHeight}px)` }}>
          {slice.map((s) => {
            const def = getView(s.descriptor.view, { includeDisabled: true });
            const alive = sessionInputsAlive(s.descriptor);
            const left = s.descriptor.inputs.left;
            const subtitle = left ? left.displayName || displayName(left.path) : "—";
            return (
              <div
                key={s.id}
                style={{ height: rowHeight }}
                className={clsx(
                  "group flex cursor-pointer items-center gap-2 rounded-lg border border-transparent px-2 transition-colors hover:border-tc-border hover:bg-tc-panel",
                  !alive && "opacity-60"
                )}
                onClick={() => onOpen(s)}
                title={
                  alive
                    ? s.locked
                      ? "Read-only session. Unlock in Session settings."
                      : undefined
                    : "Files from a previous session — you'll be asked to pick them again"
                }
              >
                <div
                  className={clsx(
                    "flex h-6 w-6 shrink-0 items-center justify-center rounded-md",
                    viewTileBg(def?.color)
                  )}
                >
                  <ViewIcon name={def?.icon ?? "FileText"} size={13} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1 truncate text-xs font-medium">
                    <span className="truncate">{s.name}</span>
                    {s.locked && (
                      <Lock
                        size={10}
                        className="shrink-0 text-amber-600 dark:text-amber-400"
                        aria-label="Locked"
                      />
                    )}
                    {!alive && (
                      <span className="flex shrink-0 items-center gap-0.5 rounded bg-amber-100 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                        <TriangleAlert size={9} /> re-pick
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 truncate text-[10px] text-tc-text-muted">
                    <span className="truncate">{subtitle}</span>
                    {s.tags.length > 0 && (
                      <span className="shrink-0 rounded bg-tc-border/50 px-1 text-[9px]">
                        {s.tags[0]}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${s.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemove(s.id);
                  }}
                  className="rounded p-0.5 text-tc-text-muted opacity-0 transition-opacity hover:text-tc-diff group-hover:opacity-100"
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
