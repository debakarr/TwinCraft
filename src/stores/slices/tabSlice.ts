import type { StateCreator } from "zustand";
import {
  deriveSessionName,
  EMPTY_NAVIGATION,
  hydrateDescriptorFormat,
  sanitizeViewState,
  type ClosedTabEntry,
  type PendingDirtyClose,
  type SessionRecord,
  type TabState,
} from "@/lib/sessions";
import {
  createSession,
  makeSessionInput,
  type InputSlot,
  type NavigationState,
  type SessionDescriptor,
  type SessionInput,
} from "@/lib/views";
import type { ComparisonType } from "@/types";

const MAX_CLOSED_TABS = 25;

export function activeSessionOf(nav: NavigationState): SessionDescriptor | null {
  if (nav.index < 0 || nav.index >= nav.stack.length) return null;
  return nav.stack[nav.index] ?? null;
}

export function descriptorToLegacyParams(
  desc: SessionDescriptor
): { left: string; right: string; base?: string } {
  return {
    left: desc.inputs.left?.path ?? "",
    right: desc.inputs.right?.path ?? "",
    ...(desc.inputs.base?.path ? { base: desc.inputs.base.path } : {}),
  };
}

export function legacyDerived(nav: NavigationState): {
  activeComparison: ComparisonType | null;
  activeParams: { left: string; right: string; base?: string } | null;
  comparisonStack: Array<{ type: ComparisonType; params: { left: string; right: string; base?: string } }>;
} {
  const current = activeSessionOf(nav);
  const backFrames =
    nav.index > 0
      ? nav.stack.slice(0, nav.index).map((d) => ({
          type: d.view,
          params: descriptorToLegacyParams(d),
        }))
      : [];
  return {
    activeComparison: current ? current.view : null,
    activeParams: current ? descriptorToLegacyParams(current) : null,
    comparisonStack: backFrames,
  };
}

export interface OpenTabOptions {
  sessionId?: string;
  title?: string;
  pinned?: boolean;
  viewState?: Record<string, unknown>;
  locked?: boolean;
}

export interface TabSlice {
  tabs: TabState[];
  activeTabId: string | null;
  closedTabs: ClosedTabEntry[];
  pendingDirtyClose: PendingDirtyClose | null;

  navigation: NavigationState;
  /** @deprecated Derived from `navigation`. Use `navigation` + `openSession` instead. */
  activeComparison: ComparisonType | null;
  /** @deprecated Derived from `navigation`. */
  activeParams: { left: string; right: string; base?: string } | null;
  /** @deprecated Derived from `navigation`. */
  comparisonStack: Array<{ type: ComparisonType; params: { left: string; right: string; base?: string } }>;

  openTab: (descriptor: SessionDescriptor, opts?: OpenTabOptions) => string;
  openSavedSession: (sessionId: string) => string | null;
  openSession: (descriptor: SessionDescriptor) => void;
  updateActiveSession: (patch: Partial<SessionDescriptor>) => void;
  closeSession: () => void;
  goHome: () => void;
  goBack: () => void;
  goForward: () => void;

  activateTab: (tabId: string) => void;
  cycleTab: (delta: 1 | -1) => void;
  activateTabByIndex: (oneBasedIndex: number) => void;
  reorderTabs: (fromIndex: number, toIndex: number) => void;
  togglePinTab: (tabId: string) => void;
  setTabDirty: (tabId: string, dirty: boolean) => void;
  setActiveTabDirty: (dirty: boolean) => void;
  toggleActiveSessionLock: () => void;

  requestCloseTab: (tabId: string) => void;
  requestCloseOtherTabs: (keepTabId: string) => void;
  requestCloseTabsToRight: (fromTabId: string) => void;
  forceCloseTabs: (tabIds: string[]) => void;
  confirmDiscardClose: () => void;
  cancelDirtyClose: () => void;
  reopenClosedTab: () => void;

  /** @deprecated Use `openSession` instead. */
  openComparison: (type: ComparisonType, params: { left: string; right: string; base?: string }) => void;
  /** @deprecated Use `closeSession` instead. */
  closeComparison: () => void;
}

interface TabSliceDeps {
  sessions: SessionRecord[];
}

let tabSeq = 0;
export function nextTabId(): string {
  tabSeq += 1;
  return `tab_${Date.now().toString(36)}_${tabSeq.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

function tabNav(tab: TabState | undefined): NavigationState {
  if (!tab?.navigation) return EMPTY_NAVIGATION;
  return tab.navigation;
}

export const createTabSlice: StateCreator<
  TabSlice & TabSliceDeps,
  [],
  [],
  TabSlice
> = (set, get) => ({
  tabs: [],
  activeTabId: null,
  closedTabs: [],
  pendingDirtyClose: null,

  navigation: EMPTY_NAVIGATION,
  activeComparison: null,
  activeParams: null,
  comparisonStack: [],

  openTab: (descriptor, opts) => {
    const hydrated = hydrateDescriptorFormat(descriptor);
    const mergedOptions = opts?.viewState
      ? sanitizeViewState({ ...(hydrated.options ?? {}), ...opts.viewState })
      : hydrated.options
        ? sanitizeViewState(hydrated.options)
        : undefined;
    const finalDesc: SessionDescriptor = {
      ...hydrated,
      ...(mergedOptions ? { options: mergedOptions } : {}),
      ...(opts?.locked !== undefined ? { readOnly: opts.locked } : {}),
    };
    const navigation: NavigationState = { stack: [finalDesc], index: 0 };
    const id = nextTabId();
    const tab: TabState = {
      id,
      sessionId: opts?.sessionId ?? finalDesc.id,
      pinned: Boolean(opts?.pinned),
      dirty: false,
      navigation,
      title: opts?.title ?? deriveSessionName(finalDesc),
    };
    set((state) => ({
      tabs: [...state.tabs, tab],
      activeTabId: id,
      navigation,
      ...legacyDerived(navigation),
    }));
    return id;
  },

  openSavedSession: (sessionId) => {
    const state = get();
    const record = state.sessions.find((s) => s.id === sessionId);
    if (!record) return null;

    // If a tab is already open for this session record, activate it.
    const existing = state.tabs.find((t) => t.sessionId === sessionId);
    if (existing) {
      get().activateTab(existing.id);
      return existing.id;
    }

    return get().openTab(record.descriptor, {
      sessionId: record.id,
      title: record.name,
      viewState: record.viewState,
      locked: record.locked,
    });
  },

  openSession: (descriptor) => {
    set((state) => {
      const hydrated = hydrateDescriptorFormat(descriptor);
      const activeTab = state.tabs.find((t) => t.id === state.activeTabId);
      const currentNav = activeTab ? tabNav(activeTab) : state.navigation;
      const parentDesc = activeSessionOf(currentNav);

      // Inherit lock if parent was locked and child did not explicitly set readOnly.
      const effectiveDesc: SessionDescriptor =
        hydrated.readOnly === undefined && parentDesc?.readOnly
          ? { ...hydrated, readOnly: true }
          : hydrated;

      const baseStack =
        currentNav.index >= 0 ? currentNav.stack.slice(0, currentNav.index + 1) : [];
      const nextStack = [...baseStack, effectiveDesc];
      const navigation: NavigationState = {
        stack: nextStack,
        index: nextStack.length - 1,
      };

      // Opening a child (e.g. folder -> file) opens a new tab and keeps parent in history.
      const id = nextTabId();
      const tab: TabState = {
        id,
        sessionId: effectiveDesc.id,
        pinned: false,
        dirty: false,
        navigation,
        title: deriveSessionName(effectiveDesc),
      };

      return {
        tabs: [...state.tabs, tab],
        activeTabId: id,
        navigation,
        ...legacyDerived(navigation),
      };
    });
  },

  updateActiveSession: (patch) =>
    set((state) => {
      const { stack, index } = state.navigation;
      if (index < 0 || index >= stack.length) return {};
      const current = stack[index];
      const mergedOptions = patch.options
        ? sanitizeViewState({ ...(current.options ?? {}), ...patch.options })
        : current.options;
      const updated: SessionDescriptor = {
        ...current,
        ...patch,
        inputs: patch.inputs ? { ...patch.inputs } : current.inputs,
        ...(mergedOptions !== undefined ? { options: mergedOptions } : {}),
      };
      const nextStack = stack.slice();
      nextStack[index] = updated;
      const navigation: NavigationState = { stack: nextStack, index };

      const activeTabId = state.activeTabId;
      let linkedSessionId: string | null = null;
      const tabs = state.tabs.map((t) => {
        if (t.id !== activeTabId) return t;
        linkedSessionId = t.sessionId;
        return { ...t, navigation };
      });

      // Keep linked saved SessionRecord viewState/descriptor in sync.
      const sessions =
        linkedSessionId && state.sessions.some((s) => s.id === linkedSessionId)
          ? state.sessions.map((s) =>
              s.id === linkedSessionId
                ? {
                    ...s,
                    descriptor: updated,
                    viewState: mergedOptions ? { ...s.viewState, ...mergedOptions } : s.viewState,
                    updatedAt: Date.now(),
                  }
                : s
            )
          : state.sessions;

      return { tabs, sessions, navigation, ...legacyDerived(navigation) };
    }),

  goHome: () =>
    set({
      activeTabId: null,
      navigation: EMPTY_NAVIGATION,
      ...legacyDerived(EMPTY_NAVIGATION),
    }),

  closeSession: () => {
    const state = get();
    if (state.activeTabId) {
      get().forceCloseTabs([state.activeTabId]);
      return;
    }
    set({
      activeTabId: null,
      navigation: EMPTY_NAVIGATION,
      ...legacyDerived(EMPTY_NAVIGATION),
    });
  },

  goBack: () =>
    set((state) => {
      const { stack, index } = state.navigation;
      if (index <= 0) {
        return {
          activeTabId: null,
          navigation: EMPTY_NAVIGATION,
          ...legacyDerived(EMPTY_NAVIGATION),
        };
      }
      const navigation: NavigationState = { stack, index: index - 1 };
      const tabs = state.tabs.map((t) =>
        t.id === state.activeTabId ? { ...t, navigation } : t
      );
      return { tabs, navigation, ...legacyDerived(navigation) };
    }),

  goForward: () =>
    set((state) => {
      const { stack, index } = state.navigation;
      if (index < 0 || index >= stack.length - 1) return {};
      const navigation: NavigationState = { stack, index: index + 1 };
      const tabs = state.tabs.map((t) =>
        t.id === state.activeTabId ? { ...t, navigation } : t
      );
      return { tabs, navigation, ...legacyDerived(navigation) };
    }),

  activateTab: (tabId) =>
    set((state) => {
      const target = state.tabs.find((t) => t.id === tabId);
      if (!target) return {};
      let nav = tabNav(target);
      // If tab has no inline navigation yet (e.g. from a saved workspace), resolve from sessions.
      if (nav.stack.length === 0) {
        const rec = state.sessions.find((s) => s.id === target.sessionId);
        if (rec) {
          const desc: SessionDescriptor = {
            ...hydrateDescriptorFormat(rec.descriptor),
            ...(Object.keys(rec.viewState).length > 0
              ? { options: { ...(rec.descriptor.options ?? {}), ...rec.viewState } }
              : {}),
            ...(rec.locked ? { readOnly: true } : {}),
          };
          nav = { stack: [desc], index: 0 };
        }
      }
      const tabs = state.tabs.map((t) => (t.id === tabId ? { ...t, navigation: nav } : t));
      return {
        tabs,
        activeTabId: tabId,
        navigation: nav,
        ...legacyDerived(nav),
      };
    }),

  cycleTab: (delta) => {
    const { tabs, activeTabId } = get();
    if (tabs.length === 0) return;
    const currentIdx = tabs.findIndex((t) => t.id === activeTabId);
    const nextIdx =
      currentIdx === -1
        ? delta > 0
          ? 0
          : tabs.length - 1
        : (currentIdx + delta + tabs.length) % tabs.length;
    get().activateTab(tabs[nextIdx].id);
  },

  activateTabByIndex: (oneBasedIndex) => {
    const { tabs } = get();
    if (tabs.length === 0 || oneBasedIndex < 1) return;
    const idx = oneBasedIndex === 9 ? tabs.length - 1 : oneBasedIndex - 1;
    if (idx >= 0 && idx < tabs.length) {
      get().activateTab(tabs[idx].id);
    }
  },

  reorderTabs: (fromIndex, toIndex) =>
    set((state) => {
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= state.tabs.length ||
        toIndex >= state.tabs.length
      ) {
        return {};
      }
      const next = state.tabs.slice();
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return { tabs: next };
    }),

  togglePinTab: (tabId) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, pinned: !t.pinned } : t)),
    })),

  setTabDirty: (tabId, dirty) =>
    set((state) => {
      const target = state.tabs.find((t) => t.id === tabId);
      if (!target || target.dirty === dirty) return {};
      return {
        tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, dirty } : t)),
      };
    }),

  setActiveTabDirty: (dirty) => {
    const id = get().activeTabId;
    if (!id) return;
    get().setTabDirty(id, dirty);
  },

  toggleActiveSessionLock: () =>
    set((state) => {
      const { stack, index } = state.navigation;
      if (index < 0 || index >= stack.length) return {};
      const current = stack[index];
      const nextLocked = !current.readOnly;
      const updated: SessionDescriptor = nextLocked
        ? { ...current, readOnly: true }
        : (() => {
            const copy = { ...current };
            delete copy.readOnly;
            return copy;
          })();
      const nextStack = stack.slice();
      nextStack[index] = updated;
      const navigation: NavigationState = { stack: nextStack, index };

      let linkedSessionId: string | null = null;
      const tabs = state.tabs.map((t) => {
        if (t.id !== state.activeTabId) return t;
        linkedSessionId = t.sessionId;
        return { ...t, navigation };
      });
      const sessions = linkedSessionId
        ? state.sessions.map((s) =>
            s.id === linkedSessionId
              ? { ...s, locked: nextLocked, descriptor: updated, updatedAt: Date.now() }
              : s
          )
        : state.sessions;

      return { tabs, sessions, navigation, ...legacyDerived(navigation) };
    }),

  requestCloseTab: (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (tab.dirty) {
      set({
        pendingDirtyClose: {
          tabIds: [tabId],
          dirtyTabIds: [tabId],
          reason: "Close tab",
        },
      });
      return;
    }
    get().forceCloseTabs([tabId]);
  },

  requestCloseOtherTabs: (keepTabId) => {
    const targets = get().tabs.filter((t) => t.id !== keepTabId && !t.pinned);
    if (targets.length === 0) return;
    const dirtyIds = targets.filter((t) => t.dirty).map((t) => t.id);
    if (dirtyIds.length > 0) {
      set({
        pendingDirtyClose: {
          tabIds: targets.map((t) => t.id),
          dirtyTabIds: dirtyIds,
          reason: "Close other tabs",
        },
      });
      return;
    }
    get().forceCloseTabs(targets.map((t) => t.id));
  },

  requestCloseTabsToRight: (fromTabId) => {
    const tabs = get().tabs;
    const idx = tabs.findIndex((t) => t.id === fromTabId);
    if (idx === -1) return;
    const targets = tabs.slice(idx + 1).filter((t) => !t.pinned);
    if (targets.length === 0) return;
    const dirtyIds = targets.filter((t) => t.dirty).map((t) => t.id);
    if (dirtyIds.length > 0) {
      set({
        pendingDirtyClose: {
          tabIds: targets.map((t) => t.id),
          dirtyTabIds: dirtyIds,
          reason: "Close tabs to the right",
        },
      });
      return;
    }
    get().forceCloseTabs(targets.map((t) => t.id));
  },

  forceCloseTabs: (tabIds) =>
    set((state) => {
      if (tabIds.length === 0) return {};
      const toClose = new Set(tabIds);
      const closedEntries: ClosedTabEntry[] = [];
      const now = Date.now();
      state.tabs.forEach((t, idx) => {
        if (toClose.has(t.id)) {
          closedEntries.push({
            tab: { ...t, dirty: false },
            index: idx,
            closedAt: now,
          });
        }
      });
      if (closedEntries.length === 0) return {};

      const remaining = state.tabs.filter((t) => !toClose.has(t.id));
      let nextActiveId = state.activeTabId;
      if (nextActiveId && toClose.has(nextActiveId)) {
        const oldIdx = state.tabs.findIndex((t) => t.id === nextActiveId);
        const fallback =
          remaining[Math.min(oldIdx, remaining.length - 1)] ?? remaining[0] ?? null;
        nextActiveId = fallback?.id ?? null;
      }

      const nextActiveTab = remaining.find((t) => t.id === nextActiveId);
      const navigation = nextActiveTab ? tabNav(nextActiveTab) : EMPTY_NAVIGATION;

      const closedTabs = [...state.closedTabs, ...closedEntries].slice(-MAX_CLOSED_TABS);

      return {
        tabs: remaining,
        activeTabId: nextActiveId,
        closedTabs,
        pendingDirtyClose: null,
        navigation,
        ...legacyDerived(navigation),
      };
    }),

  confirmDiscardClose: () => {
    const pending = get().pendingDirtyClose;
    if (!pending) return;
    get().forceCloseTabs(pending.tabIds);
  },

  cancelDirtyClose: () => set({ pendingDirtyClose: null }),

  reopenClosedTab: () =>
    set((state) => {
      if (state.closedTabs.length === 0) return {};
      const nextClosed = state.closedTabs.slice();
      const entry = nextClosed.pop()!;
      const restored: TabState = { ...entry.tab, dirty: false };
      const nextTabs = state.tabs.slice();
      const insertAt = Math.max(0, Math.min(nextTabs.length, entry.index));
      nextTabs.splice(insertAt, 0, restored);
      const navigation = tabNav(restored);
      return {
        tabs: nextTabs,
        activeTabId: restored.id,
        closedTabs: nextClosed,
        navigation,
        ...legacyDerived(navigation),
      };
    }),

  openComparison: (type, params) => {
    const isFolder = type === "folder" || type === "folder-merge" || type === "sync";
    const kind = isFolder ? "folder" : "file";
    const inputs: Partial<Record<InputSlot, SessionInput>> = {};
    if (params.left) inputs.left = makeSessionInput("left", params.left, undefined, kind);
    if (params.right) inputs.right = makeSessionInput("right", params.right, undefined, kind);
    if (params.base) inputs.base = makeSessionInput("base", params.base, undefined, kind);
    const descriptor = createSession(inputs, { view: type });
    get().openSession(descriptor);
  },

  closeComparison: () => {
    get().closeSession();
  },
});
