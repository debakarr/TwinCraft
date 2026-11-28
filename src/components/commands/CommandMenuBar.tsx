import { useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { Check, ChevronRight, Menu as MenuIcon } from "lucide-react";
import {
  buildMenuModel,
  commandRegistry,
  type MenuItemModel,
  type MenuSectionModel,
} from "@/lib/commands";
import { deriveSessionName } from "@/lib/sessions";
import { useLocale } from "@/lib/i18n";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import {
  buildCurrentCommandContext,
  ensureAppCommandsWired,
  executeAppCommand,
  useCommandStore,
} from "@/stores/commandStore";
import { useCommandRegistryRevision, useKeybindingOverrides } from "./hooks";

function isInteractiveItem(item: MenuItemModel): boolean {
  if (item.kind === "separator") return false;
  if (item.kind === "role") return false; // OS roles handled natively in Electron
  if (item.kind === "command") return true;
  if (item.kind === "submenu") return item.items.length > 0;
  return false;
}

/**
 * In-app application menu rendered from the exact same `MenuBarModel` sent to Electron.
 *
 * - Compact single "Menu" button in narrow/header layouts that expands into
 *   platform-correct sections (File, Edit, Session, Actions, View, Tools/Window, Help).
 * - Supports roving focus (ArrowLeft/ArrowRight across sections, ArrowUp/ArrowDown inside menus),
 *   type-ahead letter jump, Escape close, `<kbd>` shortcut display, `aria-checked`, and disabled reasons.
 */
export function CommandMenuBar({
  mode = "button",
}: {
  /** `"button"` renders a compact single Menu trigger (great for titlebars/narrow widths); `"bar"` renders full horizontal menubar. */
  mode?: "button" | "bar";
}) {
  const revision = useCommandRegistryRevision();
  const overrides = useKeybindingOverrides();
  const { locale } = useLocale();
  const viewContextPatch = useCommandStore((s) => s.viewContextPatch);
  const sessions = useAppStore((s) => s.sessions);
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const navigation = useAppStore((s) => s.navigation);

  const [menuOpen, setMenuOpen] = useState(false);
  const [activeSectionIdx, setActiveSectionIdx] = useState(0);
  const [activeItemIdx, setActiveItemIdx] = useState(0);
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const sectionBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const itemBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const typeAheadRef = useRef<{ buffer: string; timer: ReturnType<typeof setTimeout> | null }>({
    buffer: "",
    timer: null,
  });

  useEffect(() => {
    ensureAppCommandsWired();
  }, []);

  const model = useMemo(() => {
    const ctx = buildCurrentCommandContext();
    const dynamic = {
      recentSessions: sessions.slice(0, 8).map((s) => ({
        id: s.id,
        label: s.name || deriveSessionName(s.descriptor),
      })),
      openTabs: tabs.map((t) => {
        const desc = t.navigation ? activeSessionOf(t.navigation) : null;
        return {
          id: t.id,
          label: t.title ?? (desc ? deriveSessionName(desc) : "Session"),
          active: t.id === activeTabId,
          dirty: t.dirty,
        };
      }),
    };
    return buildMenuModel(commandRegistry, ctx, overrides, dynamic);
  }, [revision, overrides, viewContextPatch, sessions, tabs, activeTabId, navigation, locale]);

  // Filter out pure Electron-only role items in browser UI so every menu stays clean and actionable
  const sections = useMemo<MenuSectionModel[]>(() => {
    return model.menus
      .map((sec) => {
        const filtered: MenuItemModel[] = [];
        for (const item of sec.items) {
          if (item.kind === "role") continue;
          if (item.kind === "separator") {
            if (filtered.length === 0 || filtered[filtered.length - 1].kind === "separator") {
              continue;
            }
          }
          filtered.push(item);
        }
        while (filtered.length > 0 && filtered[filtered.length - 1].kind === "separator") {
          filtered.pop();
        }
        return { ...sec, items: filtered };
      })
      .filter((sec) => sec.items.length > 0);
  }, [model]);

  const currentSection = sections[Math.min(activeSectionIdx, Math.max(0, sections.length - 1))];
  const actionableItems = useMemo(
    () => (currentSection ? currentSection.items.filter(isInteractiveItem) : []),
    [currentSection]
  );

  // Close on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setOpenSubmenuId(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenuOpen(false);
        setOpenSubmenuId(null);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const focusItemAt = (idx: number) => {
    if (actionableItems.length === 0) return;
    const wrapped = (idx + actionableItems.length) % actionableItems.length;
    setActiveItemIdx(wrapped);
    requestAnimationFrame(() => itemBtnRefs.current[wrapped]?.focus());
  };

  const selectSection = (idx: number, focusFirstItem = false) => {
    if (sections.length === 0) return;
    const wrapped = (idx + sections.length) % sections.length;
    setActiveSectionIdx(wrapped);
    setActiveItemIdx(0);
    setOpenSubmenuId(null);
    if (focusFirstItem) {
      requestAnimationFrame(() => itemBtnRefs.current[0]?.focus());
    } else {
      requestAnimationFrame(() => sectionBtnRefs.current[wrapped]?.focus());
    }
  };

  const runMenuItem = (item: Extract<MenuItemModel, { kind: "command" }>) => {
    if (!item.enabled) return;
    setMenuOpen(false);
    setOpenSubmenuId(null);
    void executeAppCommand(item.commandId, item.args);
  };

  const handleDropdownKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      const cur = actionableItems[activeItemIdx];
      if (cur && cur.kind === "submenu") {
        setOpenSubmenuId(cur.id);
        return;
      }
      selectSection(activeSectionIdx + 1, true);
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (openSubmenuId) {
        setOpenSubmenuId(null);
        return;
      }
      selectSection(activeSectionIdx - 1, true);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusItemAt(activeItemIdx + 1);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      focusItemAt(activeItemIdx - 1);
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      focusItemAt(0);
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      focusItemAt(actionableItems.length - 1);
      return;
    }
    // Type-ahead inside active menu
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ta = typeAheadRef.current;
      ta.buffer = (ta.buffer + e.key.toLowerCase()).slice(0, 12);
      if (ta.timer) clearTimeout(ta.timer);
      ta.timer = setTimeout(() => {
        ta.buffer = "";
      }, 650);
      const matchIdx = actionableItems.findIndex((item) => {
        const lbl = item.kind === "command" || item.kind === "submenu" ? item.label : "";
        return lbl.toLowerCase().startsWith(ta.buffer);
      });
      if (matchIdx >= 0) {
        e.preventDefault();
        focusItemAt(matchIdx);
      }
    }
  };

  const renderSectionItems = (sec: MenuSectionModel) => {
    let interactiveCursor = -1;
    itemBtnRefs.current = [];

    return (
      <div
        role="menu"
        aria-label={sec.label}
        data-testid={`command-menu-panel-${sec.id}`}
        onKeyDown={handleDropdownKeyDown}
        className="min-w-[230px] py-1 text-xs"
      >
        {sec.items.map((item) => {
          if (item.kind === "separator") {
            return <div key={item.id} role="separator" className="my-1 border-t border-dv-border" />;
          }
          if (item.kind === "role") return null;

          interactiveCursor++;
          const idx = interactiveCursor;

          if (item.kind === "submenu") {
            const subOpen = openSubmenuId === item.id;
            return (
              <div
                key={item.id}
                className="relative"
                onMouseEnter={() => setOpenSubmenuId(item.id)}
                onMouseLeave={() => setOpenSubmenuId((prev) => (prev === item.id ? null : prev))}
              >
                <button
                  ref={(el) => {
                    itemBtnRefs.current[idx] = el;
                  }}
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={subOpen}
                  tabIndex={idx === activeItemIdx ? 0 : -1}
                  onClick={() => setOpenSubmenuId(subOpen ? null : item.id)}
                  className="flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg focus:bg-dv-blue/10 focus:outline-none"
                >
                  <span className="truncate">{item.label}</span>
                  <ChevronRight size={12} className="shrink-0 text-dv-text-muted" aria-hidden="true" />
                </button>
                {subOpen && (
                  <div
                    role="menu"
                    aria-label={item.label}
                    className="absolute left-full top-0 z-50 ml-0.5 min-w-[200px] rounded-lg border border-dv-border bg-dv-panel py-1 shadow-xl"
                  >
                    {item.items.map((sub) => {
                      if (sub.kind !== "command") return null;
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          role={sub.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
                          aria-checked={sub.checked}
                          aria-disabled={!sub.enabled || undefined}
                          disabled={!sub.enabled}
                          onClick={() => runMenuItem(sub)}
                          className={clsx(
                            "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-dv-bg focus:bg-dv-blue/10 focus:outline-none",
                            sub.enabled ? "text-dv-text" : "cursor-not-allowed text-dv-text-muted opacity-50"
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {sub.checked && <Check size={11} className="shrink-0 text-dv-blue" />}
                            <span className="truncate">{sub.label}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          }

          const hasCheck = item.checked !== undefined;
          return (
            <button
              key={item.id}
              ref={(el) => {
                itemBtnRefs.current[idx] = el;
              }}
              type="button"
              role={hasCheck ? "menuitemcheckbox" : "menuitem"}
              aria-checked={hasCheck ? item.checked : undefined}
              aria-disabled={!item.enabled || undefined}
              aria-description={item.disabledReason}
              tabIndex={idx === activeItemIdx ? 0 : -1}
              data-testid={`menu-item-${item.commandId}`}
              title={item.disabledReason ?? item.label}
              onFocus={() => setActiveItemIdx(idx)}
              onClick={() => runMenuItem(item)}
              className={clsx(
                "flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left transition-colors focus:bg-dv-blue/10 focus:outline-none",
                item.enabled
                  ? "text-dv-text hover:bg-dv-bg"
                  : "cursor-not-allowed text-dv-text-muted opacity-55"
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="flex w-3.5 shrink-0 items-center justify-center">
                  {item.checked && <Check size={12} className="text-dv-blue" aria-hidden="true" />}
                </span>
                <span className="truncate">{item.label}</span>
              </span>
              {item.displayShortcut && (
                <kbd
                  aria-label={item.screenReaderShortcut}
                  className="shrink-0 font-mono text-[10px] text-dv-text-muted"
                >
                  {item.displayShortcut}
                </kbd>
              )}
            </button>
          );
        })}
      </div>
    );
  };

  if (mode === "bar") {
    return (
      <div
        ref={rootRef}
        role="menubar"
        aria-label="Application menu"
        data-testid="command-menubar"
        className="relative flex items-center gap-0.5 text-xs select-none"
      >
        {sections.map((sec, idx) => {
          const isOpen = menuOpen && activeSectionIdx === idx;
          return (
            <div key={sec.id} className="relative">
              <button
                ref={(el) => {
                  sectionBtnRefs.current[idx] = el;
                }}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={isOpen}
                tabIndex={idx === activeSectionIdx ? 0 : -1}
                data-testid={`menubar-section-${sec.id}`}
                onClick={() => {
                  if (isOpen) {
                    setMenuOpen(false);
                  } else {
                    setActiveSectionIdx(idx);
                    setActiveItemIdx(0);
                    setMenuOpen(true);
                  }
                }}
                onMouseEnter={() => {
                  if (menuOpen) {
                    setActiveSectionIdx(idx);
                    setActiveItemIdx(0);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight") {
                    e.preventDefault();
                    selectSection(idx + 1, false);
                  } else if (e.key === "ArrowLeft") {
                    e.preventDefault();
                    selectSection(idx - 1, false);
                  } else if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setActiveSectionIdx(idx);
                    setMenuOpen(true);
                    requestAnimationFrame(() => itemBtnRefs.current[0]?.focus());
                  }
                }}
                className={clsx(
                  "rounded px-2 py-1 font-medium transition-colors",
                  isOpen
                    ? "bg-dv-blue/15 text-dv-blue"
                    : "text-dv-text-muted hover:bg-dv-bg hover:text-dv-text"
                )}
              >
                {sec.label}
              </button>
              {isOpen && (
                <div className="absolute left-0 top-full z-50 mt-1 rounded-lg border border-dv-border bg-dv-panel shadow-2xl">
                  {renderSectionItems(sec)}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  // Compact single "Menu" button mode (fits cleanly in titlebar / narrow widths)
  return (
    <div ref={rootRef} className="app-no-drag relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label="Application menu"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        data-testid="command-menu-trigger"
        title="Application menu"
        onClick={() => {
          setMenuOpen((o) => {
            const next = !o;
            if (next) {
              setActiveItemIdx(0);
              requestAnimationFrame(() => itemBtnRefs.current[0]?.focus());
            }
            return next;
          });
        }}
        className={clsx(
          "toolbar-btn rounded-md p-1.5 text-dv-text-muted hover:text-dv-text",
          menuOpen && "bg-dv-blue/15 text-dv-blue"
        )}
      >
        <MenuIcon size={16} aria-hidden="true" />
      </button>

      {menuOpen && currentSection && (
        <div
          data-testid="command-menu-popover"
          className="absolute left-0 top-full z-50 mt-1 flex overflow-hidden rounded-lg border border-dv-border bg-dv-panel shadow-2xl"
        >
          {/* Section rail (roving menubar) */}
          <div
            role="menubar"
            aria-label="Menu sections"
            aria-orientation="vertical"
            className="flex flex-col border-r border-dv-border bg-dv-bg/40 py-1 text-xs"
          >
            {sections.map((sec, idx) => {
              const active = idx === activeSectionIdx;
              return (
                <button
                  key={sec.id}
                  ref={(el) => {
                    sectionBtnRefs.current[idx] = el;
                  }}
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={active}
                  tabIndex={active ? 0 : -1}
                  data-testid={`menubar-section-${sec.id}`}
                  onMouseEnter={() => {
                    setActiveSectionIdx(idx);
                    setActiveItemIdx(0);
                    setOpenSubmenuId(null);
                  }}
                  onClick={() => {
                    setActiveSectionIdx(idx);
                    setActiveItemIdx(0);
                    setOpenSubmenuId(null);
                    requestAnimationFrame(() => itemBtnRefs.current[0]?.focus());
                  }}
                  className={clsx(
                    "flex items-center justify-between gap-3 px-3 py-1.5 text-left font-medium transition-colors",
                    active
                      ? "bg-dv-blue/15 text-dv-blue"
                      : "text-dv-text-muted hover:bg-dv-bg hover:text-dv-text"
                  )}
                >
                  <span>{sec.label}</span>
                  <ChevronRight size={11} aria-hidden="true" />
                </button>
              );
            })}
          </div>
          {renderSectionItems(currentSection)}
        </div>
      )}
    </div>
  );
}
