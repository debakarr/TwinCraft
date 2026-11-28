import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type {
  ComparisonType,
  FolderDisplayFilter,
  FolderCompareOptions,
  FolderCompareResult,
  Session,
} from "@/types";
import { defaultFolderOptions } from "@/lib/folderOps";
import type { FolderSelection } from "@/lib/folder";
import {
  APP_STORE_VERSION,
  createDebouncedStorage,
  createSessionBroadcast,
  EMPTY_NAVIGATION,
  getRawStorage,
  hydrateDescriptorFormat,
  importLegacyAppStorage,
  safeMigrateAppState,
  STORAGE_KEY,
  type SessionRecord,
  type TabState,
  type Workspace,
} from "@/lib/sessions";
import { INPUT_SLOTS, type NavigationState } from "@/lib/views";
import { createSettingsSlice, type SettingsSlice } from "./slices/settingsSlice";
import { createSessionSlice, type SessionSlice } from "./slices/sessionSlice";
import {
  activeSessionOf,
  createTabSlice,
  legacyDerived,
  type TabSlice,
} from "./slices/tabSlice";
import { createWorkspaceSlice, type WorkspaceSlice } from "./slices/workspaceSlice";

export { APP_STORE_VERSION, EMPTY_NAVIGATION, activeSessionOf };
export { migrateAppState } from "@/lib/sessions";

interface FolderCache {
  key: string;
  result: FolderCompareResult;
}

interface FolderUiSlice {
  // Folder Compare UI state — lives in the store so navigating into a file
  // and Back preserves the display filter, options, expansion and excludes.
  folderDisplayFilter: FolderDisplayFilter;
  setFolderDisplayFilter: (f: FolderDisplayFilter) => void;
  folderOptions: FolderCompareOptions;
  setFolderOptions: (o: FolderCompareOptions) => void;
  folderExpanded: Set<string>;
  setFolderExpanded: (s: Set<string>) => void;
  folderExcluded: Set<string>;
  setFolderExcluded: (s: Set<string>) => void;
  folderCache: FolderCache | null;
  setFolderCache: (c: FolderCache | null) => void;
  folderSelections: Record<string, FolderSelection>;
  setFolderSelection: (sessionId: string, sel: FolderSelection) => void;
}

export type AppState = SettingsSlice &
  SessionSlice &
  TabSlice &
  WorkspaceSlice &
  FolderUiSlice;

/** Sessions whose picked files are kept in browser storage across restarts. */
const RETAINED_SESSIONS = 20;

function collectDescriptorKeys(
  stack: NavigationState["stack"] | undefined,
  keys: Array<string | undefined>
): void {
  if (!stack) return;
  for (const desc of stack) {
    for (const slot of INPUT_SLOTS) {
      keys.push(desc.inputs[slot]?.path);
    }
  }
}

/**
 * Every stored-file key the persisted state can still reach: open tabs,
 * saved workspaces, navigation history, and recent saved sessions.
 * Anything else in the file store is garbage (see pruneFileStore).
 */
export function referencedFileKeys(s: {
  navigation?: NavigationState;
  tabs?: TabState[];
  workspaces?: Workspace[];
  activeParams?: { left: string; right: string; base?: string } | null;
  comparisonStack?: Array<{
    type: ComparisonType;
    params: { left: string; right: string; base?: string };
  }>;
  sessions: Array<Session | SessionRecord>;
}): string[] {
  const keys: Array<string | undefined> = [];
  collectDescriptorKeys(s.navigation?.stack, keys);

  if (s.tabs) {
    for (const tab of s.tabs) {
      collectDescriptorKeys(tab.navigation?.stack, keys);
    }
  }

  if (s.workspaces) {
    for (const ws of s.workspaces) {
      for (const tab of ws.tabs) {
        collectDescriptorKeys(tab.navigation?.stack, keys);
      }
    }
  }

  const addParams = (p: { left: string; right: string; base?: string } | null | undefined) => {
    if (p) keys.push(p.left, p.right, p.base);
  };
  addParams(s.activeParams);
  if (s.comparisonStack) {
    for (const frame of s.comparisonStack) addParams(frame.params);
  }

  const referencedSessionIds = new Set<string>();
  if (s.tabs) for (const t of s.tabs) referencedSessionIds.add(t.sessionId);
  if (s.workspaces) {
    for (const ws of s.workspaces) {
      for (const t of ws.tabs) referencedSessionIds.add(t.sessionId);
    }
  }

  s.sessions.forEach((sess, idx) => {
    const keep = idx < RETAINED_SESSIONS || referencedSessionIds.has(sess.id);
    if (!keep) return;
    if ("descriptor" in sess && sess.descriptor) {
      for (const slot of INPUT_SLOTS) {
        keys.push(sess.descriptor.inputs[slot]?.path);
      }
    } else {
      const legacy = sess as Session;
      keys.push(legacy.left_path, legacy.right_path, legacy.base_path);
    }
  });

  return keys.filter((k): k is string => !!k);
}

let pendingMigrationNotice: string | null = null;
let pendingQuotaError: string | null = null;

// Carry state saved under the pre-rename storage keys over before zustand hydrates.
importLegacyAppStorage(getRawStorage());

const storageController = createDebouncedStorage(undefined, {
  onQuotaError: (msg) => {
    pendingQuotaError = msg;
    if (storeReady) {
      useAppStore.getState().setQuotaError(msg);
    }
  },
  onCorruptStorage: (msg) => {
    pendingMigrationNotice = msg;
    if (storeReady) {
      useAppStore.getState().setMigrationNotice(msg);
    }
  },
});

let storeReady = false;

export function flushAppStorePersistence(): void {
  storageController.flush();
}

export function attachPersistenceLifecycle(): () => void {
  return storageController.attachLifecycleListeners();
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get, api) => ({
      ...createSettingsSlice(set, get, api),
      ...createSessionSlice(set, get, api),
      ...createTabSlice(set, get, api),
      ...createWorkspaceSlice(set, get, api),

      folderDisplayFilter: "all",
      setFolderDisplayFilter: (f) => set({ folderDisplayFilter: f }),
      folderOptions: defaultFolderOptions,
      setFolderOptions: (o) => set({ folderOptions: o }),
      folderExpanded: new Set<string>(),
      setFolderExpanded: (s) => set({ folderExpanded: s }),
      folderExcluded: new Set<string>(),
      setFolderExcluded: (s) => set({ folderExcluded: s }),
      folderCache: null,
      setFolderCache: (c) => set({ folderCache: c }),
      folderSelections: {},
      setFolderSelection: (sessionId, sel) =>
        set((s) => ({
          folderSelections: { ...s.folderSelections, [sessionId]: sel },
        })),
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => storageController.storage),
      version: APP_STORE_VERSION,
      migrate: (persisted, version) => {
        const res = safeMigrateAppState(persisted, version, storageController.writeBackup);
        if (res.notice) pendingMigrationNotice = res.notice;
        return res.state as unknown as AppState;
      },
      partialize: (s) => ({
        theme: s.theme,
        fontSize: s.fontSize,
        comparisonRules: s.comparisonRules,
        workspaceSearchQueries: s.workspaceSearchQueries,
        textDisplayDefaults: s.textDisplayDefaults,
        formatColumnLines: s.formatColumnLines,
        archiveOpenSettings: s.archiveOpenSettings,
        folderColumnDefaults: s.folderColumnDefaults,
        folderDirectoriesFirst: s.folderDirectoriesFirst,
        folderStatusLabelMode: s.folderStatusLabelMode,
        workspaceFilterPresets: s.workspaceFilterPresets,
        sessions: s.sessions,
        folders: s.folders,
        workspaces: s.workspaces,
        activeWorkspaceId: s.activeWorkspaceId,
        tabs: s.tabs,
        activeTabId: s.activeTabId,
        autoRestore: s.autoRestore,
        navigation: s.navigation,
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;

        // Hydrate formats across tabs and navigation, and enforce runtime dirty invariant.
        let hadPersistedDirty = false;
        const hydratedTabs: TabState[] = (state.tabs ?? []).map((t) => {
          if (t.dirty) hadPersistedDirty = true;
          const nav = t.navigation
            ? {
                stack: t.navigation.stack.map(hydrateDescriptorFormat),
                index:
                  t.navigation.stack.length === 0
                    ? -1
                    : Math.max(0, Math.min(t.navigation.stack.length - 1, t.navigation.index)),
              }
            : undefined;
          return { ...t, dirty: false, ...(nav ? { navigation: nav } : {}) };
        });

        if (state.autoRestore === false) {
          state.tabs = [];
          state.activeTabId = null;
          state.navigation = EMPTY_NAVIGATION;
          Object.assign(state, legacyDerived(EMPTY_NAVIGATION));
        } else {
          state.tabs = hydratedTabs;
          const activeTab = hydratedTabs.find((t) => t.id === state.activeTabId);
          let nav: NavigationState;
          if (activeTab?.navigation && activeTab.navigation.stack.length > 0) {
            nav = activeTab.navigation;
          } else {
            const rawNav = state.navigation ?? EMPTY_NAVIGATION;
            const stack = rawNav.stack.map(hydrateDescriptorFormat);
            const index =
              stack.length === 0 ? -1 : Math.max(0, Math.min(stack.length - 1, rawNav.index));
            nav = { stack, index };
          }
          state.navigation = nav;
          Object.assign(state, legacyDerived(nav));
        }

        const notice =
          pendingMigrationNotice ??
          (hadPersistedDirty
            ? "Previous session closed with unsaved edits. Review open tabs before overwriting files."
            : null);
        if (notice) {
          state.storageHealth = { ...state.storageHealth, migrationNotice: notice };
          pendingMigrationNotice = null;
        }
        if (pendingQuotaError) {
          state.storageHealth = { ...state.storageHealth, quotaError: pendingQuotaError };
          pendingQuotaError = null;
        }
      },
    }
  )
);

storeReady = true;

// Seed the debounced storage baseline so non-persisted boot mutations (e.g.
// storageHealth.persisted or activeModal) do not schedule spurious writes.
{
  const s = useAppStore.getState();
  storageController.seedCommitted(
    STORAGE_KEY,
    JSON.stringify({
      state: {
        theme: s.theme,
        fontSize: s.fontSize,
        comparisonRules: s.comparisonRules,
        workspaceSearchQueries: s.workspaceSearchQueries,
        textDisplayDefaults: s.textDisplayDefaults,
        formatColumnLines: s.formatColumnLines,
        archiveOpenSettings: s.archiveOpenSettings,
        folderColumnDefaults: s.folderColumnDefaults,
        folderDirectoriesFirst: s.folderDirectoriesFirst,
        folderStatusLabelMode: s.folderStatusLabelMode,
        workspaceFilterPresets: s.workspaceFilterPresets,
        sessions: s.sessions,
        folders: s.folders,
        workspaces: s.workspaces,
        activeWorkspaceId: s.activeWorkspaceId,
        tabs: s.tabs,
        activeTabId: s.activeTabId,
        autoRestore: s.autoRestore,
        navigation: s.navigation,
      },
      version: APP_STORE_VERSION,
    })
  );
}

// Cross-window per-record sync (last-writer-wins by updatedAt on individual records).
const sessionChannel = createSessionBroadcast((msg) => {
  if (msg.type === "upsert") {
    useAppStore.getState().applyRemoteSessionRecord(msg.record);
  } else if (msg.type === "delete") {
    useAppStore.getState().applyRemoteSessionDelete(msg.id, msg.updatedAt);
  }
});

let prevSessionsRef = useAppStore.getState().sessions;
useAppStore.subscribe((state) => {
  if (state.sessions === prevSessionsRef) return;
  const prevMap = new Map(prevSessionsRef.map((s) => [s.id, s]));
  const nextMap = new Map(state.sessions.map((s) => [s.id, s]));
  prevSessionsRef = state.sessions;

  for (const [id, rec] of nextMap) {
    const old = prevMap.get(id);
    if (!old || rec.updatedAt > old.updatedAt) {
      sessionChannel.send({ type: "upsert", record: rec });
    }
  }
  for (const [id] of prevMap) {
    if (!nextMap.has(id)) {
      sessionChannel.send({ type: "delete", id, updatedAt: Date.now() });
    }
  }
});
