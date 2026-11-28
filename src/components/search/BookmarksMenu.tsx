import { useEffect, useRef, useState } from "react";
import { clsx } from "clsx";
import { Bookmark as BookmarkIcon, Trash2, Anchor, Plus } from "lucide-react";
import type { Bookmark, SearchPane } from "@/lib/search";

export interface BookmarksMenuProps {
  bookmarks: Bookmark[];
  chordActive: boolean;
  onToggleCurrent: () => void;
  onJump: (bookmark: Bookmark) => void;
  onReanchor: () => void;
  onClearAll: () => void;
}

const PANE_LABEL: Record<SearchPane, string> = {
  left: "L",
  right: "R",
  output: "Out",
};

export function BookmarksMenu({
  bookmarks,
  chordActive,
  onToggleCurrent,
  onJump,
  onReanchor,
  onClearAll,
}: BookmarksMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDocClick);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const movedCount = bookmarks.filter((b) => b.moved).length;

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid="bookmarks-menu-btn"
        title="Bookmarks (Ctrl+K then 0–9 or Enter to toggle, J/K to cycle)"
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-sm font-medium",
          open || chordActive || movedCount > 0
            ? "bg-dv-blue/10 text-dv-blue ring-1 ring-dv-blue/20"
            : "text-dv-text-muted hover:text-dv-text"
        )}
      >
        <BookmarkIcon size={15} />
        {bookmarks.length > 0 && (
          <span
            data-testid="bookmarks-count"
            className="rounded-full bg-dv-blue/15 px-1.5 text-[11px] font-semibold tabular-nums"
          >
            {bookmarks.length}
          </span>
        )}
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Bookmarks"
          data-testid="bookmarks-popover"
          className="absolute right-0 top-full z-50 mt-1 w-80 rounded-lg border border-dv-border bg-dv-panel p-2 text-xs shadow-xl"
        >
          <div className="mb-1.5 flex items-center justify-between border-b border-dv-border pb-1.5">
            <span className="font-semibold text-dv-text">
              Bookmarks ({bookmarks.length})
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="bookmark-toggle-current-btn"
                onClick={() => {
                  onToggleCurrent();
                }}
                className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-1.5 py-0.5 text-[11px] text-dv-text"
                title="Toggle bookmark on current line (Ctrl+K, Enter)"
              >
                <Plus size={11} /> Toggle
              </button>
              {bookmarks.length > 0 && (
                <button
                  type="button"
                  data-testid="bookmarks-clear-btn"
                  onClick={() => {
                    onClearAll();
                    setOpen(false);
                  }}
                  className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-1.5 py-0.5 text-[11px] text-dv-diff hover:border-dv-diff"
                  title="Clear all bookmarks in this session"
                >
                  <Trash2 size={11} /> Clear bookmarks
                </button>
              )}
            </div>
          </div>

          {movedCount > 0 && (
            <div
              data-testid="bookmarks-moved-banner"
              className="mb-2 flex items-center justify-between gap-2 rounded border border-amber-400/60 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-900 dark:border-amber-600/50 dark:bg-amber-950/40 dark:text-amber-200"
            >
              <span>{movedCount} bookmark(s) may have moved after file edits.</span>
              <button
                type="button"
                data-testid="bookmarks-reanchor-btn"
                onClick={onReanchor}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/50 bg-amber-500/20 px-1.5 py-0.5 font-semibold hover:bg-amber-500/30"
              >
                <Anchor size={11} /> Re-anchor
              </button>
            </div>
          )}

          {bookmarks.length === 0 ? (
            <p className="py-3 text-center text-[11px] text-dv-text-muted">
              No bookmarks yet. Press <kbd className="rounded border border-dv-border px-1 font-mono">Ctrl+K</kbd> then{" "}
              <kbd className="rounded border border-dv-border px-1 font-mono">0-9</kbd> or{" "}
              <kbd className="rounded border border-dv-border px-1 font-mono">Enter</kbd>.
            </p>
          ) : (
            <div className="max-h-60 space-y-1 overflow-auto">
              {bookmarks.map((b, idx) => (
                <button
                  key={`${b.pane}-${b.line}-${b.slot ?? "u"}-${idx}`}
                  type="button"
                  role="menuitem"
                  data-testid={`bookmark-item-${b.slot !== undefined ? b.slot : idx}`}
                  onClick={() => {
                    onJump(b);
                    setOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-dv-bg"
                >
                  <span
                    className={clsx(
                      "inline-flex h-4 min-w-[18px] shrink-0 items-center justify-center rounded px-1 font-mono text-[10px] font-bold text-white",
                      b.moved ? "bg-amber-500" : "bg-dv-blue"
                    )}
                  >
                    {b.slot !== undefined ? b.slot : "•"}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-dv-text-muted">
                    {PANE_LABEL[b.pane]}:{b.line}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-dv-text">
                    {b.lineText || "(empty line)"}
                  </span>
                  {b.moved && (
                    <span className="shrink-0 rounded bg-amber-500/15 px-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                      moved
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
