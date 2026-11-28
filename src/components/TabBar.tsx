import { useCallback, useEffect, useState } from "react";
import { clsx } from "clsx";
import {
  Plus,
  X,
  Pin,
  Lock,
  Unlock,
  MoreHorizontal,
  FolderKanban,
  Layers,
  BookmarkPlus,
  TriangleAlert,
  RotateCcw,
  Settings,
} from "lucide-react";
import { useSettingsStore } from "@/stores/settingsStore";
import { ViewIcon } from "@/components/ViewIcon";
import { getView } from "@/lib/views";
import {
  deriveSessionName,
  LOCKED_TOOLTIP,
  sessionInputsAlive,
  type TabState,
} from "@/lib/sessions";
import { activeSessionOf, useAppStore } from "@/stores/appStore";

interface TabMenuState {
  x: number;
  y: number;
  tabId: string;
}

/**
 * Global keyboard shortcuts for tabs:
 * - Cmd/Ctrl+W: close active tab (prompts if dirty)
 * - Cmd/Ctrl+Shift+T: reopen last closed tab
 * - Cmd/Ctrl+Tab / Cmd/Ctrl+Shift+Tab: cycle tabs
 * - Cmd/Ctrl+1..9: jump to tab
 */
export function useTabKeyboardShortcuts(): void {
  const activeTabId = useAppStore((s) => s.activeTabId);
  const tabsLength = useAppStore((s) => s.tabs.length);
  const activeModal = useAppStore((s) => s.activeModal);
  const pendingDirtyClose = useAppStore((s) => s.pendingDirtyClose);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (activeModal || pendingDirtyClose) return;
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey) return;

      const store = useAppStore.getState();
      const key = e.key.toLowerCase();

      if (key === "w" && !e.shiftKey && store.activeTabId) {
        e.preventDefault();
        store.requestCloseTab(store.activeTabId);
        return;
      }

      if (key === "t" && e.shiftKey && store.closedTabs.length > 0) {
        e.preventDefault();
        store.reopenClosedTab();
        return;
      }

      if (e.key === "Tab" && store.tabs.length > 1) {
        e.preventDefault();
        store.cycleTab(e.shiftKey ? -1 : 1);
        return;
      }

      if (!e.shiftKey && e.key >= "1" && e.key <= "9" && store.tabs.length > 0) {
        e.preventDefault();
        store.activateTabByIndex(Number(e.key));
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTabId, tabsLength, activeModal, pendingDirtyClose]);
}

export function TabBar() {
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const sessions = useAppStore((s) => s.sessions);
  const closedTabs = useAppStore((s) => s.closedTabs);
  const workspaces = useAppStore((s) => s.workspaces);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);

  const activateTab = useAppStore((s) => s.activateTab);
  const goHome = useAppStore((s) => s.goHome);
  const reorderTabs = useAppStore((s) => s.reorderTabs);
  const togglePinTab = useAppStore((s) => s.togglePinTab);
  const requestCloseTab = useAppStore((s) => s.requestCloseTab);
  const requestCloseOtherTabs = useAppStore((s) => s.requestCloseOtherTabs);
  const requestCloseTabsToRight = useAppStore((s) => s.requestCloseTabsToRight);
  const reopenClosedTab = useAppStore((s) => s.reopenClosedTab);
  const saveCurrentAsSession = useAppStore((s) => s.saveCurrentAsSession);
  const toggleActiveSessionLock = useAppStore((s) => s.toggleActiveSessionLock);
  const setSessionLocked = useAppStore((s) => s.setSessionLocked);
  const setActiveModal = useAppStore((s) => s.setActiveModal);

  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dropIdx, setDropIdx] = useState<number | null>(null);
  const [menu, setMenu] = useState<TabMenuState | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [savedToast, setSavedToast] = useState(false);

  useEffect(() => {
    if (!menu && !overflowOpen) return;
    const close = () => {
      setMenu(null);
      setOverflowOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu, overflowOpen]);

  const describeTab = useCallback(
    (tab: TabState) => {
      const desc = tab.navigation ? activeSessionOf(tab.navigation) : null;
      const linked = sessions.find((s) => s.id === tab.sessionId);
      const title = linked?.name ?? tab.title ?? (desc ? deriveSessionName(desc) : "Session");
      const view = desc?.view ?? linked?.descriptor.view ?? "text";
      const viewDef = getView(view, { includeDisabled: true });
      const locked = Boolean(desc?.readOnly ?? linked?.locked);
      const alive = desc ? sessionInputsAlive(desc) : linked ? sessionInputsAlive(linked.descriptor) : true;
      return { title, viewDef, locked, alive, linked };
    },
    [sessions]
  );

  const handleSaveCurrent = () => {
    const rec = saveCurrentAsSession();
    if (rec) {
      setSavedToast(true);
      setTimeout(() => setSavedToast(false), 1800);
    }
  };

  const handleToggleLockForTab = (tab: TabState) => {
    const linked = sessions.find((s) => s.id === tab.sessionId);
    if (linked) {
      setSessionLocked(linked.id, !linked.locked);
    } else if (tab.id === activeTabId) {
      toggleActiveSessionLock();
    } else {
      activateTab(tab.id);
      toggleActiveSessionLock();
    }
  };

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activeLocked = activeTab ? describeTab(activeTab).locked : false;

  return (
    <div
      className="flex items-center border-b border-dv-border bg-dv-panel/80 px-2 h-8 text-xs select-none"
      data-testid="tab-bar"
    >
      {/* Tabs */}
      <div className="flex min-w-0 flex-1 items-center gap-1">
      <div
        role="tablist"
        aria-label="Open comparison tabs"
        className="flex items-center gap-1 overflow-x-auto min-w-0 pr-1"
      >
        {tabs.map((tab, idx) => {
          const isActive = tab.id === activeTabId;
          const info = describeTab(tab);
          return (
            <div
              key={tab.id}
              role="presentation"
              draggable
              onDragStart={(e) => {
                setDragIdx(idx);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", String(idx));
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (dropIdx !== idx) setDropIdx(idx);
              }}
              onDragLeave={() => {
                if (dropIdx === idx) setDropIdx(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const from = dragIdx ?? Number(e.dataTransfer.getData("text/plain"));
                if (!Number.isNaN(from) && from !== idx) {
                  reorderTabs(from, idx);
                }
                setDragIdx(null);
                setDropIdx(null);
              }}
              onDragEnd={() => {
                setDragIdx(null);
                setDropIdx(null);
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  requestCloseTab(tab.id);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY, tabId: tab.id });
              }}
              data-pinned={tab.pinned ? "true" : "false"}
              data-locked={info.locked ? "true" : "false"}
              className={clsx(
                "group flex max-w-[210px] shrink-0 items-center gap-1 rounded-t-md border pl-2 pr-1 transition-colors",
                isActive
                  ? "border-dv-border border-b-dv-bg bg-dv-bg text-dv-text font-medium shadow-xs"
                  : "border-transparent text-dv-text-muted hover:bg-dv-bg/50 hover:text-dv-text",
                dropIdx === idx && "ring-2 ring-dv-blue/60"
              )}
            >
              <div
                role="tab"
                aria-selected={isActive}
                aria-keyshortcuts="Delete"
                tabIndex={isActive ? 0 : -1}
                data-testid={`tab-${idx}`}
                data-tab-id={tab.id}
                data-dirty={tab.dirty ? "true" : "false"}
                onClick={() => activateTab(tab.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    activateTab(tab.id);
                  } else if (e.key === "Delete" || e.key === "Backspace") {
                    e.preventDefault();
                    requestCloseTab(tab.id);
                  }
                }}
                title={
                  info.locked
                    ? `${info.title} — ${LOCKED_TOOLTIP}`
                    : !info.alive
                      ? `${info.title} — re-pick needed`
                      : info.title
                }
                className="flex min-w-0 cursor-pointer items-center gap-1.5 py-1"
              >
                {tab.pinned && (
                  <Pin size={10} className="shrink-0 text-dv-blue" aria-label="Pinned" />
                )}
                <ViewIcon
                  name={info.viewDef?.icon ?? "FileText"}
                  size={12}
                  className={clsx("shrink-0", info.viewDef?.color ?? "text-dv-blue")}
                />
                <span className="truncate">{info.title}</span>
                {info.locked && (
                  <Lock
                    size={10}
                    className="shrink-0 text-amber-600 dark:text-amber-400"
                    aria-label="Locked"
                  />
                )}
                {!info.alive && (
                  <TriangleAlert
                    size={10}
                    className="shrink-0 text-amber-600 dark:text-amber-400"
                    aria-label="Re-pick needed"
                  />
                )}
                {tab.dirty && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-dv-blue"
                    title="Unsaved changes"
                    aria-label="Unsaved changes"
                  />
                )}
              </div>
              <button
                type="button"
                // Mouse affordance only: a tablist may contain tabs only, so keyboard and
                // screen-reader users close with Delete / Backspace on the tab or the tab menu.
                aria-hidden="true"
                tabIndex={-1}
                title="Close tab"
                onClick={(e) => {
                  e.stopPropagation();
                  requestCloseTab(tab.id);
                }}
                className={clsx(
                  "inline-flex min-h-6 min-w-6 items-center justify-center rounded text-dv-text-muted hover:bg-dv-border/60 hover:text-dv-text",
                  !isActive && "opacity-60 group-hover:opacity-100"
                )}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}
      </div>

        {/* New Tab button -> goes to Home while preserving open tabs (outside the tablist) */}
        <button
          type="button"
          onClick={goHome}
          title="New comparison tab"
          aria-label="New tab"
          className={clsx(
            "toolbar-btn shrink-0 rounded p-1 text-dv-text-muted hover:text-dv-text",
            activeTabId === null && "bg-dv-blue/10 text-dv-blue"
          )}
        >
          <Plus size={13} />
        </button>
      </div>

      {/* Right actions: Lock toggle, Save Session, Sessions, Workspaces, Overflow */}
      <div className="flex shrink-0 items-center gap-1 border-l border-dv-border pl-2">
        {activeTab && (
          <>
            <button
              type="button"
              onClick={toggleActiveSessionLock}
              title={activeLocked ? LOCKED_TOOLTIP : "Lock session (read-only)"}
              aria-label={activeLocked ? "Unlock session" : "Lock session"}
              className={clsx(
                "toolbar-btn flex items-center gap-1 rounded px-1.5 py-0.5",
                activeLocked
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium"
                  : "text-dv-text-muted hover:text-dv-text"
              )}
            >
              {activeLocked ? <Lock size={12} /> : <Unlock size={12} />}
              <span>{activeLocked ? "Locked" : "Lock"}</span>
            </button>
            <button
              type="button"
              onClick={handleSaveCurrent}
              title="Save current comparison as a named session"
              className="toolbar-btn flex items-center gap-1 rounded px-1.5 py-0.5 text-dv-text-muted hover:text-dv-text"
            >
              <BookmarkPlus size={12} />
              <span>{savedToast ? "Saved" : "Save"}</span>
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => setActiveModal("sessions")}
          title="Open Session Manager"
          className="toolbar-btn flex items-center gap-1 rounded px-1.5 py-0.5 text-dv-text-muted hover:text-dv-text"
        >
          <FolderKanban size={12} />
          <span>Sessions</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveModal("workspaces")}
          title={activeWorkspace ? `Workspace: ${activeWorkspace.name}` : "Manage Workspaces"}
          className="toolbar-btn flex items-center gap-1 rounded px-1.5 py-0.5 text-dv-text-muted hover:text-dv-text"
        >
          <Layers size={12} />
          <span className="max-w-[90px] truncate">
            {activeWorkspace ? activeWorkspace.name : "Workspaces"}
          </span>
        </button>

        <div className="relative">
          <button
            type="button"
            aria-label="Tab overflow menu"
            title="Tab actions"
            onClick={(e) => {
              e.stopPropagation();
              setOverflowOpen((o) => !o);
            }}
            className="toolbar-btn rounded p-1 text-dv-text-muted hover:text-dv-text"
          >
            <MoreHorizontal size={13} />
          </button>
          {overflowOpen && (
            <div
              role="menu"
              onClick={(e) => e.stopPropagation()}
              className="absolute right-0 top-full z-50 mt-1 min-w-[190px] rounded-md border border-dv-border bg-dv-panel py-1 text-xs shadow-xl"
            >
              {closedTabs.length > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    reopenClosedTab();
                    setOverflowOpen(false);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
                >
                  <RotateCcw size={12} /> Reopen closed tab
                </button>
              )}
              {activeTab && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      togglePinTab(activeTab.id);
                      setOverflowOpen(false);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
                  >
                    <Pin size={12} /> {activeTab.pinned ? "Unpin active tab" : "Pin active tab"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      requestCloseOtherTabs(activeTab.id);
                      setOverflowOpen(false);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
                  >
                    Close other tabs
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      requestCloseTabsToRight(activeTab.id);
                      setOverflowOpen(false);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
                  >
                    Close tabs to the right
                  </button>
                </>
              )}
              {activeTab && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const info = describeTab(activeTab);
                    useSettingsStore.getState().openSettings({
                      view: info.viewDef?.kind ?? "text",
                      scope: "session",
                    });
                    setOverflowOpen(false);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
                >
                  <Settings size={12} /> Session settings…
                </button>
              )}
              <div className="my-1 border-t border-dv-border" />
              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-dv-text-muted">
                Open Tabs ({tabs.length})
              </div>
              {tabs.map((t) => {
                const info = describeTab(t);
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      activateTab(t.id);
                      setOverflowOpen(false);
                    }}
                    className={clsx(
                      "flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-dv-bg",
                      t.id === activeTabId ? "font-semibold text-dv-blue" : "text-dv-text"
                    )}
                  >
                    <span className="truncate flex-1">{info.title}</span>
                    {t.dirty && <span className="text-dv-blue">•</span>}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Per-tab context menu */}
      {menu && (() => {
        const target = tabs.find((t) => t.id === menu.tabId);
        if (!target) return null;
        const info = describeTab(target);
        return (
          <div
            role="menu"
            style={{ left: menu.x, top: menu.y }}
            onClick={(e) => e.stopPropagation()}
            className="fixed z-50 min-w-[180px] rounded-md border border-dv-border bg-dv-panel py-1 text-xs shadow-xl"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                togglePinTab(target.id);
                setMenu(null);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
            >
              <Pin size={12} /> {target.pinned ? "Unpin tab" : "Pin tab"}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                handleToggleLockForTab(target);
                setMenu(null);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
            >
              {info.locked ? <Unlock size={12} /> : <Lock size={12} />}
              {info.locked ? "Unlock session" : "Lock session (read-only)"}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                if (target.id !== activeTabId) activateTab(target.id);
                useSettingsStore.getState().openSettings({
                  view: info.viewDef?.kind ?? "text",
                  scope: "session",
                });
                setMenu(null);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
            >
              <Settings size={12} /> Session settings…
            </button>
            <div className="my-1 border-t border-dv-border" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                requestCloseTab(target.id);
                setMenu(null);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
            >
              Close
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                requestCloseOtherTabs(target.id);
                setMenu(null);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
            >
              Close others
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                requestCloseTabsToRight(target.id);
                setMenu(null);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-dv-text hover:bg-dv-bg"
            >
              Close to the right
            </button>
          </div>
        );
      })()}
    </div>
  );
}
