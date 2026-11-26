import { useMemo } from "react";
import { create } from "zustand";
import { createDebouncedStorage, getRawStorage } from "@/lib/sessions/persistence";
import {
  applyLayoutPreset,
  clamp,
  clampLayoutToViewport,
  cloneLayoutState,
  createDefaultLayout,
  createEmptyPersistedLayout,
  LAYOUT_BACKUP_KEY,
  LAYOUT_STORAGE_KEY,
  LAYOUT_STORE_VERSION,
  normalizeMergeColumns,
  safeLoadLayoutPayload,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  toPersistedLayoutState,
  type BottomPanelTab,
  type LayoutCommandHandlers,
  type LayoutPreset,
  type LayoutRegion,
  type LayoutState,
  type LayoutViewId,
  type LayoutWarning,
  type MergeColumnRatios,
  type PersistedLayoutPayloadV1,
  type PersistedLayoutState,
  type RegionState,
  type SessionLayoutOverride,
  type ViewportBounds,
} from "@/lib/layout";

type LayoutWarningListener = (warning: LayoutWarning) => void;
const warningListeners = new Set<LayoutWarningListener>();

/**
 * Subscribe to layout warnings (e.g. corrupt persisted payload recovery).
 * Hook point for Activity Center (#35).
 */
export function onLayoutWarning(listener: LayoutWarningListener): () => void {
  warningListeners.add(listener);
  return () => {
    warningListeners.delete(listener);
  };
}

function emitWarnings(warnings: readonly LayoutWarning[]): void {
  for (const w of warnings) {
    for (const listener of warningListeners) {
      try {
        listener(w);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }
}

export interface LayoutStoreState {
  lastView: LayoutViewId;
  byView: Partial<Record<LayoutViewId, PersistedLayoutState>>;
  bySession: Record<string, SessionLayoutOverride>;
  workspaceTemplates: Record<string, Partial<Record<LayoutViewId, PersistedLayoutState>>>;
  /** Remembered per view in memory only — never persisted across app launches. */
  focusModeByView: Partial<Record<LayoutViewId, boolean>>;
  warnings: LayoutWarning[];
  quotaError: string | null;

  setLastView: (view: LayoutViewId) => void;
  setSplitRatio: (view: LayoutViewId, ratio: number, sessionId?: string) => void;
  setMergeOutputRatio: (ratio: number, sessionId?: string) => void;
  setMergeColumns: (columns: MergeColumnRatios, sessionId?: string) => void;
  setPreset: (view: LayoutViewId, preset: LayoutPreset, sessionId?: string) => void;
  setRegionState: (
    view: LayoutViewId,
    region: LayoutRegion,
    patch: Partial<RegionState>,
    sessionId?: string
  ) => void;
  toggleRegion: (
    view: LayoutViewId,
    region: "leftPanel" | "rightPanel" | "bottomPanel" | "statusBar",
    sessionId?: string
  ) => void;
  toggleRegionCollapsed: (
    view: LayoutViewId,
    region: "leftPanel" | "rightPanel" | "bottomPanel",
    sessionId?: string
  ) => void;
  setBottomTab: (view: LayoutViewId, tab: BottomPanelTab, sessionId?: string) => void;
  setSidePanelTab: (
    view: LayoutViewId,
    side: "leftPanel" | "rightPanel",
    tabId: string,
    sessionId?: string
  ) => void;
  setFocusMode: (view: LayoutViewId, enabled: boolean) => void;
  toggleFocusMode: (view: LayoutViewId) => void;
  saveWorkspaceTemplate: (workspaceId: string, view: LayoutViewId, sessionId?: string) => void;
  applyWorkspaceTemplate: (workspaceId: string) => void;
  resetLayout: (view: LayoutViewId, sessionId?: string) => void;
  resetAllLayouts: () => void;
  dismissWarnings: () => void;
  /** Internal: reload from storage (used by tests). */
  rehydrateFromStorage: () => void;
}

const rawBacking = getRawStorage();
let storeReady = false;
let pendingQuotaError: string | null = null;

const layoutStorageController = createDebouncedStorage(rawBacking, {
  onQuotaError: (msg) => {
    pendingQuotaError = msg;
    if (storeReady) {
      useLayoutStore.setState({ quotaError: msg });
    }
  },
});

function loadInitialPayload(): { payload: PersistedLayoutPayloadV1; warnings: LayoutWarning[] } {
  const raw = rawBacking.getItem(LAYOUT_STORAGE_KEY);
  const rawString = typeof raw === "string" ? raw : null;
  const result = safeLoadLayoutPayload(rawString, (key, value) => {
    layoutStorageController.writeBackup(key || LAYOUT_BACKUP_KEY, value);
  });
  if (result.failed) {
    try {
      rawBacking.removeItem(LAYOUT_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  return { payload: result.data, warnings: result.warnings };
}

function buildPersistedPayload(state: Pick<
  LayoutStoreState,
  "lastView" | "byView" | "bySession" | "workspaceTemplates"
>): PersistedLayoutPayloadV1 {
  const payload: PersistedLayoutPayloadV1 = {
    version: LAYOUT_STORE_VERSION,
    lastView: state.lastView,
    byView: state.byView,
    bySession: state.bySession,
  };
  if (Object.keys(state.workspaceTemplates).length > 0) {
    payload.workspaceTemplates = state.workspaceTemplates;
  }
  return payload;
}

function schedulePersist(state: LayoutStoreState): void {
  const serialized = JSON.stringify(buildPersistedPayload(state));
  layoutStorageController.storage.setItem(LAYOUT_STORAGE_KEY, serialized);
}

/**
 * Pure helper to resolve a view's effective LayoutState from persisted view/session
 * slices + transient focusMode, clamped to the current viewport.
 */
export function resolveViewLayout(
  view: LayoutViewId,
  viewState: PersistedLayoutState | undefined,
  sessionOverride: SessionLayoutOverride | undefined,
  focusMode: boolean,
  viewport?: ViewportBounds
): LayoutState {
  const base = createDefaultLayout(view);
  let merged: LayoutState = viewState
    ? {
        ...base,
        ...viewState,
        regions: {
          commandBar: { ...base.regions.commandBar, ...viewState.regions?.commandBar },
          tabStrip: { ...base.regions.tabStrip, ...viewState.regions?.tabStrip },
          main: { ...base.regions.main, ...viewState.regions?.main },
          leftPanel: { ...base.regions.leftPanel, ...viewState.regions?.leftPanel },
          rightPanel: { ...base.regions.rightPanel, ...viewState.regions?.rightPanel },
          bottomPanel: { ...base.regions.bottomPanel, ...viewState.regions?.bottomPanel },
          statusBar: { ...base.regions.statusBar, ...viewState.regions?.statusBar },
        },
        ...(viewState.mergeColumns ? { mergeColumns: { ...viewState.mergeColumns } } : {}),
        focusMode,
      }
    : { ...base, focusMode };

  if (sessionOverride) {
    merged = {
      ...merged,
      ...(sessionOverride.preset !== undefined ? { preset: sessionOverride.preset } : {}),
      ...(sessionOverride.presetPinned !== undefined
        ? { presetPinned: sessionOverride.presetPinned }
        : {}),
      ...(sessionOverride.splitRatio !== undefined
        ? { splitRatio: sessionOverride.splitRatio }
        : {}),
      ...(sessionOverride.mergeOutputRatio !== undefined
        ? { mergeOutputRatio: sessionOverride.mergeOutputRatio }
        : {}),
      ...(sessionOverride.mergeColumns
        ? { mergeColumns: { ...sessionOverride.mergeColumns } }
        : {}),
      ...(sessionOverride.bottomTab !== undefined ? { bottomTab: sessionOverride.bottomTab } : {}),
      ...(sessionOverride.leftPanelTab !== undefined
        ? { leftPanelTab: sessionOverride.leftPanelTab }
        : {}),
      ...(sessionOverride.rightPanelTab !== undefined
        ? { rightPanelTab: sessionOverride.rightPanelTab }
        : {}),
      regions: sessionOverride.regions
        ? {
            commandBar: {
              ...merged.regions.commandBar,
              ...sessionOverride.regions.commandBar,
            },
            tabStrip: { ...merged.regions.tabStrip, ...sessionOverride.regions.tabStrip },
            main: { ...merged.regions.main, ...sessionOverride.regions.main },
            leftPanel: { ...merged.regions.leftPanel, ...sessionOverride.regions.leftPanel },
            rightPanel: { ...merged.regions.rightPanel, ...sessionOverride.regions.rightPanel },
            bottomPanel: {
              ...merged.regions.bottomPanel,
              ...sessionOverride.regions.bottomPanel,
            },
            statusBar: { ...merged.regions.statusBar, ...sessionOverride.regions.statusBar },
          }
        : merged.regions,
    };
  }

  return clampLayoutToViewport(merged, viewport);
}

function updateViewAndSession(
  state: LayoutStoreState,
  view: LayoutViewId,
  sessionId: string | undefined,
  updater: (current: LayoutState) => LayoutState
): Pick<LayoutStoreState, "byView" | "bySession"> {
  const current = resolveViewLayout(
    view,
    state.byView[view],
    sessionId ? state.bySession[sessionId] : undefined,
    Boolean(state.focusModeByView[view])
  );
  const next = updater(cloneLayoutState(current));
  const persistedNext = toPersistedLayoutState(next);

  const nextByView: LayoutStoreState["byView"] = {
    ...state.byView,
    [view]: persistedNext,
  };

  if (!sessionId) {
    return { byView: nextByView, bySession: state.bySession };
  }

  const { view: _view, ...overrideFields } = persistedNext;
  void _view;
  const nextBySession: LayoutStoreState["bySession"] = {
    ...state.bySession,
    [sessionId]: overrideFields,
  };
  return { byView: nextByView, bySession: nextBySession };
}

const initial = loadInitialPayload();

export const useLayoutStore = create<LayoutStoreState>((set, get) => ({
  lastView: initial.payload.lastView,
  byView: initial.payload.byView,
  bySession: initial.payload.bySession,
  workspaceTemplates: initial.payload.workspaceTemplates ?? {},
  focusModeByView: {},
  warnings: initial.warnings,
  quotaError: pendingQuotaError,

  setLastView: (view) => {
    if (get().lastView === view) return;
    set({ lastView: view });
    schedulePersist(get());
  },

  setSplitRatio: (view, ratio, sessionId) => {
    const clamped = clamp(ratio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
    set((state) =>
      updateViewAndSession(state, view, sessionId, (cur) => ({
        ...cur,
        splitRatio: clamped,
        regions: {
          ...cur.regions,
          main: { ...cur.regions.main, size: clamped },
        },
      }))
    );
    schedulePersist(get());
  },

  setMergeOutputRatio: (ratio, sessionId) => {
    const clamped = clamp(ratio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
    set((state) =>
      updateViewAndSession(state, "merge", sessionId, (cur) => ({
        ...cur,
        mergeOutputRatio: clamped,
      }))
    );
    schedulePersist(get());
  },

  setMergeColumns: (columns, sessionId) => {
    set((state) =>
      updateViewAndSession(state, "merge", sessionId, (cur) => ({
        ...cur,
        mergeColumns: normalizeMergeColumns(columns, cur.preset !== "merge-three-pane"),
      }))
    );
    schedulePersist(get());
  },

  setPreset: (view, preset, sessionId) => {
    set((state) =>
      updateViewAndSession(state, view, sessionId, (cur) => applyLayoutPreset(cur, preset))
    );
    schedulePersist(get());
  },

  setRegionState: (view, region, patch, sessionId) => {
    set((state) =>
      updateViewAndSession(state, view, sessionId, (cur) => {
        const prev = cur.regions[region];
        const nextMin = patch.min ?? prev.min;
        const nextMax = patch.max ?? prev.max;
        const nextSize =
          patch.size !== undefined ? clamp(patch.size, nextMin, nextMax) : prev.size;
        return {
          ...cur,
          regions: {
            ...cur.regions,
            [region]: {
              ...prev,
              ...patch,
              min: nextMin,
              max: nextMax,
              size: nextSize,
            },
          },
        };
      })
    );
    schedulePersist(get());
  },

  toggleRegion: (view, region, sessionId) => {
    set((state) =>
      updateViewAndSession(state, view, sessionId, (cur) => {
        const prev = cur.regions[region];
        return {
          ...cur,
          regions: {
            ...cur.regions,
            [region]: {
              ...prev,
              visible: !prev.visible,
              // Opening a panel expands it if it was collapsed.
              collapsed: !prev.visible ? false : prev.collapsed,
            },
          },
        };
      })
    );
    schedulePersist(get());
  },

  toggleRegionCollapsed: (view, region, sessionId) => {
    set((state) =>
      updateViewAndSession(state, view, sessionId, (cur) => {
        const prev = cur.regions[region];
        return {
          ...cur,
          regions: {
            ...cur.regions,
            [region]: {
              ...prev,
              visible: true,
              collapsed: !prev.collapsed,
            },
          },
        };
      })
    );
    schedulePersist(get());
  },

  setBottomTab: (view, tab, sessionId) => {
    set((state) =>
      updateViewAndSession(state, view, sessionId, (cur) => ({
        ...cur,
        bottomTab: tab,
      }))
    );
    schedulePersist(get());
  },

  setSidePanelTab: (view, side, tabId, sessionId) => {
    set((state) =>
      updateViewAndSession(state, view, sessionId, (cur) => ({
        ...cur,
        ...(side === "leftPanel" ? { leftPanelTab: tabId } : { rightPanelTab: tabId }),
      }))
    );
    schedulePersist(get());
  },

  setFocusMode: (view, enabled) => {
    // Transient only: never persisted across launches.
    set((state) => ({
      focusModeByView: {
        ...state.focusModeByView,
        [view]: enabled,
      },
    }));
  },

  toggleFocusMode: (view) => {
    set((state) => ({
      focusModeByView: {
        ...state.focusModeByView,
        [view]: !state.focusModeByView[view],
      },
    }));
  },

  saveWorkspaceTemplate: (workspaceId, view, sessionId) => {
    set((state) => {
      const current = resolveViewLayout(
        view,
        state.byView[view],
        sessionId ? state.bySession[sessionId] : undefined,
        false
      );
      const existing = state.workspaceTemplates[workspaceId] ?? {};
      return {
        workspaceTemplates: {
          ...state.workspaceTemplates,
          [workspaceId]: {
            ...existing,
            [view]: toPersistedLayoutState(current),
          },
        },
      };
    });
    schedulePersist(get());
  },

  applyWorkspaceTemplate: (workspaceId) => {
    const tpl = get().workspaceTemplates[workspaceId];
    if (!tpl) return;
    set((state) => ({
      byView: {
        ...state.byView,
        ...tpl,
      },
    }));
    schedulePersist(get());
  },

  resetLayout: (view, sessionId) => {
    set((state) => {
      const nextByView = { ...state.byView };
      delete nextByView[view];
      const nextBySession = { ...state.bySession };
      if (sessionId) {
        delete nextBySession[sessionId];
      }
      const nextFocus = { ...state.focusModeByView };
      delete nextFocus[view];
      return {
        byView: nextByView,
        bySession: nextBySession,
        focusModeByView: nextFocus,
      };
    });
    schedulePersist(get());
  },

  resetAllLayouts: () => {
    const empty = createEmptyPersistedLayout();
    set({
      lastView: empty.lastView,
      byView: {},
      bySession: {},
      workspaceTemplates: {},
      focusModeByView: {},
    });
    schedulePersist(get());
  },

  dismissWarnings: () => {
    set({ warnings: [], quotaError: null });
  },

  rehydrateFromStorage: () => {
    const loaded = loadInitialPayload();
    set({
      lastView: loaded.payload.lastView,
      byView: loaded.payload.byView,
      bySession: loaded.payload.bySession,
      workspaceTemplates: loaded.payload.workspaceTemplates ?? {},
      focusModeByView: {},
      warnings: loaded.warnings,
      quotaError: null,
    });
    if (loaded.warnings.length > 0) {
      emitWarnings(loaded.warnings);
    }
  },
}));

storeReady = true;
layoutStorageController.seedCommitted(
  LAYOUT_STORAGE_KEY,
  JSON.stringify(buildPersistedPayload(useLayoutStore.getState()))
);
if (initial.warnings.length > 0) {
  emitWarnings(initial.warnings);
}

/** Flush debounced layout persistence immediately. */
export function flushLayoutPersistence(): void {
  layoutStorageController.flush();
}

/** Attach unload/pagehide/visibilitychange flush hooks for layout persistence. */
export function attachLayoutLifecycle(): () => void {
  return layoutStorageController.attachLifecycleListeners();
}

/**
 * Plain function hook for "Reset layout" command (usable before and after #31 lands).
 */
export function resetLayout(view: LayoutViewId, sessionId?: string): void {
  useLayoutStore.getState().resetLayout(view, sessionId);
}

/**
 * Plain function hook for "Reset all layouts" command (wired in Settings #30 and #31).
 */
export function resetAllLayouts(): void {
  useLayoutStore.getState().resetAllLayouts();
}

/**
 * Ready-to-wire handler bundle for `executeLayoutCommand` (#31 integration point).
 */
export function getLayoutCommandHandlers(): LayoutCommandHandlers {
  return {
    resetLayout: (view, sessionId) => useLayoutStore.getState().resetLayout(view, sessionId),
    resetAllLayouts: () => useLayoutStore.getState().resetAllLayouts(),
    toggleFocusMode: (view) => useLayoutStore.getState().toggleFocusMode(view),
    setPreset: (view, preset, sessionId) =>
      useLayoutStore.getState().setPreset(view, preset, sessionId),
    toggleRegion: (view, region, sessionId) =>
      useLayoutStore.getState().toggleRegion(view, region, sessionId),
  };
}

/**
 * React hook returning the resolved, viewport-clamped `LayoutState` for a view/session.
 * Memoized so Zustand's `useSyncExternalStore` never receives unstable object references.
 */
export function useViewLayout(
  view: LayoutViewId,
  sessionId?: string,
  viewport?: ViewportBounds
): LayoutState {
  const viewState = useLayoutStore((s) => s.byView[view]);
  const sessionOverride = useLayoutStore((s) => (sessionId ? s.bySession[sessionId] : undefined));
  const focusMode = useLayoutStore((s) => Boolean(s.focusModeByView[view]));
  const vw = viewport?.width ?? 0;
  const vh = viewport?.height ?? 0;

  return useMemo(
    () =>
      resolveViewLayout(
        view,
        viewState,
        sessionOverride,
        focusMode,
        vw > 0 || vh > 0 ? { width: vw, height: vh } : undefined
      ),
    [view, viewState, sessionOverride, focusMode, vw, vh]
  );
}
