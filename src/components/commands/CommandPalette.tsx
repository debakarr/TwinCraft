import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { Check, Search } from "lucide-react";
import {
  commandRegistry,
  searchCommands,
  tc,
  type MatchRange,
  type PaletteItem,
} from "@/lib/commands";
import {
  buildCurrentCommandContext,
  ensureAppCommandsWired,
  executeAppCommand,
  useCommandStore,
} from "@/stores/commandStore";
import { CommandIcon } from "./CommandIcon";
import { useLocale } from "@/lib/i18n";
import { useCommandRegistryRevision, useKeybindingOverrides } from "./hooks";

function HighlightedTitle({ text, ranges }: { text: string; ranges: MatchRange[] }) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i++) {
    const { start, end } = ranges[i];
    if (start > cursor) {
      parts.push(<span key={`t-${i}`}>{text.slice(cursor, start)}</span>);
    }
    parts.push(
      <mark
        key={`m-${i}`}
        className="rounded-xs bg-dv-blue/20 px-0.5 text-dv-blue font-semibold"
      >
        {text.slice(start, end)}
      </mark>
    );
    cursor = end;
  }
  if (cursor < text.length) {
    parts.push(<span key="tail">{text.slice(cursor)}</span>);
  }
  return <>{parts}</>;
}

/**
 * Accessible Command Palette dialog (`Mod+Shift+P`).
 * - Focus trap & restoration to opener on close.
 * - Combobox input with `aria-activedescendant`, `role="listbox"`, and `aria-live="polite"` result count.
 * - Groups by category (Recent first when query is empty), displays disabled reasons and `<kbd>` chords.
 */
export function CommandPalette() {
  const open = useCommandStore((s) => s.paletteOpen);
  const closePalette = useCommandStore((s) => s.closePalette);
  const recentCommandIds = useCommandStore((s) => s.recentCommandIds);
  const viewContextPatch = useCommandStore((s) => s.viewContextPatch);
  const revision = useCommandRegistryRevision();
  const overrides = useKeybindingOverrides();
  const { locale } = useLocale();

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    ensureAppCommandsWired();
  }, []);

  const ctx = useMemo(() => {
    if (!open) return null;
    return buildCurrentCommandContext();
  }, [open, viewContextPatch, revision]);

  const items = useMemo<PaletteItem[]>(() => {
    if (!open || !ctx) return [];
    return searchCommands(commandRegistry, ctx, query, {
      overrides,
      recentIds: recentCommandIds,
    });
  }, [open, ctx, query, overrides, recentCommandIds, locale]);

  // Group items into sections (Recent first when query is empty, otherwise by category)
  const sections = useMemo(() => {
    const map = new Map<string, Array<{ item: PaletteItem; flatIndex: number }>>();
    const empty = query.trim().length === 0;
    const recentLabel = tc("commands.palette.recent", "Recent");

    items.forEach((item, flatIndex) => {
      const groupName = empty && item.isRecent ? recentLabel : item.categoryLabel;
      const list = map.get(groupName);
      if (list) list.push({ item, flatIndex });
      else map.set(groupName, [{ item, flatIndex }]);
    });

    return Array.from(map.entries()).map(([label, entries]) => ({ label, entries }));
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    setQuery("");
    setActiveIndex(0);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => {
      const opener = openerRef.current;
      if (opener && opener.isConnected) {
        requestAnimationFrame(() => opener.focus());
      }
    };
  }, [open]);

  // Keep active option scrolled into view
  useEffect(() => {
    if (!open || items.length === 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${activeIndex}"]`
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, items.length]);

  const handleRunItem = useCallback(
    (item: PaletteItem | undefined) => {
      if (!item || !item.enabled) return;
      closePalette();
      void executeAppCommand(item.command.id);
    },
    [closePalette]
  );

  const handleDialogKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closePalette();
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) {
        setActiveIndex((i) => (i + 1) % items.length);
      }
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) {
        setActiveIndex((i) => (i - 1 + items.length) % items.length);
      }
      return;
    }

    if (e.key === "Home") {
      if (document.activeElement !== inputRef.current || query.length === 0) {
        e.preventDefault();
        setActiveIndex(0);
      }
      return;
    }

    if (e.key === "End") {
      if (document.activeElement !== inputRef.current || query.length === 0) {
        e.preventDefault();
        setActiveIndex(Math.max(0, items.length - 1));
      }
      return;
    }

    if (e.key === "Tab") {
      // Tab completes the active command's title when input is focused; keeps focus trapped in dialog.
      e.preventDefault();
      const current = items[activeIndex];
      if (current && current.title.toLowerCase() !== query.trim().toLowerCase()) {
        setQuery(current.title);
      }
      inputRef.current?.focus();
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      handleRunItem(items[activeIndex]);
    }
  };

  if (!open) return null;

  const clampedIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : -1;
  const activeOptionId =
    clampedIndex >= 0 ? `command-palette-option-${clampedIndex}` : undefined;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-black/45 px-4 pt-[12vh] backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closePalette();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={tc("commands.palette.open.title", "Command Palette")}
        data-testid="command-palette"
        onKeyDown={handleDialogKeyDown}
        className="flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-dv-border bg-dv-panel text-dv-text shadow-2xl"
      >
        {/* Search bar */}
        <div className="flex items-center gap-2 border-b border-dv-border px-3 py-2.5">
          <Search size={15} className="shrink-0 text-dv-text-muted" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="command-palette-list"
            aria-activedescendant={activeOptionId}
            aria-label={tc("commands.palette.placeholder", "Type a command or search…")}
            data-testid="command-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tc("commands.palette.placeholder", "Type a command or search…")}
            className="min-w-0 flex-1 bg-transparent text-sm text-dv-text placeholder:text-dv-text-muted outline-none"
          />
          <kbd className="rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 font-mono text-[10px] text-dv-text-muted">
            Esc
          </kbd>
        </div>

        {/* Live region announcing result count */}
        <div
          role="status"
          aria-live="polite"
          data-testid="command-palette-count"
          className="flex items-center justify-between border-b border-dv-border/60 bg-dv-bg/40 px-3 py-1 text-[11px] text-dv-text-muted"
        >
          <span>
            {tc("commands.palette.resultCount", "{count} matching commands", {
              count: items.length,
            })}
          </span>
          <span className="hidden sm:inline">
            ↑↓ Navigate · ↵ Run · Tab Complete · Esc Close
          </span>
        </div>

        {/* Results listbox */}
        <div
          ref={listRef}
          id="command-palette-list"
          role="listbox"
          aria-label={tc("commands.palette.open.title", "Command Palette")}
          className="min-h-0 flex-1 overflow-y-auto py-1"
        >
          {items.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-dv-text-muted">
              {tc("commands.palette.empty", "No matching commands")}
            </div>
          ) : (
            sections.map((section) => (
              <div key={section.label} className="mb-1 last:mb-0">
                <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-dv-text-muted">
                  {section.label}
                </div>
                {section.entries.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === clampedIndex;
                  const optionId = `command-palette-option-${flatIndex}`;
                  const descId = item.disabledReason
                    ? `command-palette-reason-${flatIndex}`
                    : undefined;
                  return (
                    <div
                      key={item.command.id}
                      id={optionId}
                      role="option"
                      aria-selected={isActive}
                      aria-disabled={!item.enabled || undefined}
                      aria-describedby={descId}
                      data-palette-index={flatIndex}
                      data-testid={`palette-item-${item.command.id}`}
                      title={item.disabledReason ?? item.description ?? item.title}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleRunItem(item);
                      }}
                      className={clsx(
                        "mx-1.5 flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-xs transition-colors",
                        item.enabled ? "cursor-pointer" : "cursor-not-allowed opacity-60",
                        isActive
                          ? "bg-dv-blue/12 text-dv-text ring-1 ring-dv-blue/25"
                          : "hover:bg-dv-bg/70"
                      )}
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center text-dv-text-muted">
                          {item.checked ? (
                            <Check size={13} className="text-dv-blue" aria-hidden="true" />
                          ) : (
                            <CommandIcon name={item.command.icon} size={14} />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate font-medium text-dv-text">
                              <HighlightedTitle text={item.title} ranges={item.titleRanges} />
                            </span>
                            {item.disabledReason && (
                              <span
                                id={descId}
                                data-testid={`palette-disabled-reason-${item.command.id}`}
                                className="shrink-0 rounded bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700 dark:text-amber-300"
                              >
                                {item.disabledReason}
                              </span>
                            )}
                          </div>
                          {item.description && (
                            <div className="mt-0.5 truncate text-[11px] text-dv-text-muted">
                              {item.description}
                            </div>
                          )}
                        </div>
                      </div>
                      {item.shortcutDisplay && (
                        <kbd
                          aria-label={item.shortcutScreenReader}
                          className="shrink-0 rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 font-mono text-[10px] text-dv-text-muted"
                        >
                          {item.shortcutDisplay}
                        </kbd>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
