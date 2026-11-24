import type { StateCreator } from "zustand";
import {
  deriveSessionName,
  EMPTY_NAVIGATION,
  hydrateDescriptorFormat,
  sanitizeViewState,
  type SessionRecord,
  type TabState,
  type Workspace,
} from "@/lib/sessions";
import type { NavigationState, SessionDescriptor } from "@/lib/views";
import { activeSessionOf, legacyDerived, nextTabId } from "./tabSlice";

export interface WorkspaceSlice {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  autoRestore: boolean;

  saveWorkspace: (name: string, opts?: { replaceId?: string }) => Workspace;
  loadWorkspace: (id: string, mode?: "replace" | "append") => boolean;
  renameWorkspace: (id: string, name: string) => void;
  duplicateWorkspace: (id: string) => Workspace | null;
  deleteWorkspace: (id: string) => void;
  reorderWorkspaces: (fromIndex: number, toIndex: number) => void;
  setAutoRestore: (enabled: boolean) => void;
}

interface WorkspaceSliceDeps {
  tabs: TabState[];
  activeTabId: string | null;
  sessions: SessionRecord[];
  navigation: NavigationState;
}

let wsSeq = 0;
function nextWorkspaceId(): string {
  wsSeq += 1;
  return `ws_${Date.now().toString(36)}_${wsSeq.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

function snapshotTabs(tabs: TabState[]): {
  tabs: TabState[];
  tabState: Record<string, unknown>;
} {
  const tabState: Record<string, unknown> = {};
  const clonedTabs = tabs.map((t) => {
    const activeDesc = t.navigation ? activeSessionOf(t.navigation) : null;
    if (activeDesc?.options && Object.keys(activeDesc.options).length > 0) {
      tabState[t.id] = sanitizeViewState(activeDesc.options);
    }
    return {
      ...t,
      dirty: false,
      ...(t.navigation
        ? {
            navigation: {
              index: t.navigation.index,
              stack: t.navigation.stack.map((d) => ({
                ...d,
                ...(d.options ? { options: sanitizeViewState(d.options) } : {}),
              })),
            },
          }
        : {}),
    };
  });
  return { tabs: clonedTabs, tabState };
}

function restoreWorkspaceTab(
  tab: TabState,
  tabState: Record<string, unknown>,
  sessions: SessionRecord[],
  freshId: boolean
): TabState {
  const id = freshId ? nextTabId() : tab.id;
  const savedOpts = tabState[tab.id];
  const optsRecord =
    savedOpts && typeof savedOpts === "object" && !Array.isArray(savedOpts)
      ? sanitizeViewState(savedOpts)
      : undefined;

  const linked = sessions.find((s) => s.id === tab.sessionId);
  let navigation = tab.navigation;

  if (navigation && navigation.stack.length > 0) {
    const stack = navigation.stack.map((d, idx) => {
      const hydrated = hydrateDescriptorFormat(d);
      const isActive = idx === navigation!.index;
      const mergedOptions =
        isActive && optsRecord
          ? sanitizeViewState({ ...(hydrated.options ?? {}), ...optsRecord })
          : hydrated.options;
      return {
        ...hydrated,
        ...(mergedOptions ? { options: mergedOptions } : {}),
        ...(linked ? { readOnly: linked.locked } : {}),
      };
    });
    navigation = {
      stack,
      index: Math.max(0, Math.min(stack.length - 1, navigation.index)),
    };
  } else if (linked) {
    const desc: SessionDescriptor = {
      ...hydrateDescriptorFormat(linked.descriptor),
      options: sanitizeViewState({
        ...(linked.descriptor.options ?? {}),
        ...linked.viewState,
        ...(optsRecord ?? {}),
      }),
      ...(linked.locked ? { readOnly: true } : {}),
    };
    navigation = { stack: [desc], index: 0 };
  }

  const activeDesc = navigation ? activeSessionOf(navigation) : null;
  return {
    ...tab,
    id,
    dirty: false,
    ...(navigation ? { navigation } : {}),
    title: linked?.name ?? tab.title ?? (activeDesc ? deriveSessionName(activeDesc) : "Session"),
  };
}

export const createWorkspaceSlice: StateCreator<
  WorkspaceSlice & WorkspaceSliceDeps,
  [],
  [],
  WorkspaceSlice
> = (set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  autoRestore: true,

  saveWorkspace: (name, opts) => {
    const state = get();
    const now = Date.now();
    const { tabs, tabState } = snapshotTabs(state.tabs);

    if (opts?.replaceId) {
      const existing = state.workspaces.find((w) => w.id === opts.replaceId);
      if (existing) {
        const updated: Workspace = {
          ...existing,
          name: name.trim() || existing.name,
          tabs,
          activeTabId: state.activeTabId,
          tabState,
          updatedAt: now,
        };
        set((s) => ({
          workspaces: s.workspaces.map((w) => (w.id === existing.id ? updated : w)),
          activeWorkspaceId: updated.id,
        }));
        return updated;
      }
    }

    const ws: Workspace = {
      id: nextWorkspaceId(),
      name: name.trim() || `Workspace ${state.workspaces.length + 1}`,
      tabs,
      activeTabId: state.activeTabId,
      tabState,
      createdAt: now,
      updatedAt: now,
    };
    set((s) => ({
      workspaces: [ws, ...s.workspaces],
      activeWorkspaceId: ws.id,
    }));
    return ws;
  },

  loadWorkspace: (id, mode = "replace") => {
    const state = get();
    const ws = state.workspaces.find((w) => w.id === id);
    if (!ws) return false;

    const append = mode === "append";
    const idMap = new Map<string, string>();
    const restoredTabs = ws.tabs.map((t) => {
      const restored = restoreWorkspaceTab(t, ws.tabState, state.sessions, append);
      idMap.set(t.id, restored.id);
      return restored;
    });

    const mappedActiveId =
      ws.activeTabId && idMap.has(ws.activeTabId)
        ? idMap.get(ws.activeTabId)!
        : restoredTabs[0]?.id ?? null;

    const nextTabs = append ? [...state.tabs, ...restoredTabs] : restoredTabs;
    const nextActiveTabId = mappedActiveId ?? (append ? state.activeTabId : null);
    const activeTab = nextTabs.find((t) => t.id === nextActiveTabId);
    const navigation = activeTab?.navigation ?? EMPTY_NAVIGATION;

    set({
      tabs: nextTabs,
      activeTabId: nextActiveTabId,
      activeWorkspaceId: append ? state.activeWorkspaceId : ws.id,
      navigation,
      ...legacyDerived(navigation),
    });
    return true;
  },

  renameWorkspace: (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    set((state) => ({
      workspaces: state.workspaces.map((w) =>
        w.id === id ? { ...w, name: trimmed, updatedAt: Date.now() } : w
      ),
    }));
  },

  duplicateWorkspace: (id) => {
    const src = get().workspaces.find((w) => w.id === id);
    if (!src) return null;
    const now = Date.now();
    const copy: Workspace = {
      ...src,
      id: nextWorkspaceId(),
      name: `${src.name} (Copy)`,
      tabs: src.tabs.map((t) => ({ ...t })),
      tabState: { ...src.tabState },
      createdAt: now,
      updatedAt: now,
    };
    set((state) => ({ workspaces: [copy, ...state.workspaces] }));
    return copy;
  },

  deleteWorkspace: (id) =>
    set((state) => ({
      workspaces: state.workspaces.filter((w) => w.id !== id),
      activeWorkspaceId: state.activeWorkspaceId === id ? null : state.activeWorkspaceId,
    })),

  reorderWorkspaces: (fromIndex, toIndex) =>
    set((state) => {
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= state.workspaces.length ||
        toIndex >= state.workspaces.length
      ) {
        return {};
      }
      const next = state.workspaces.slice();
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return { workspaces: next };
    }),

  setAutoRestore: (autoRestore) => set({ autoRestore }),
});
