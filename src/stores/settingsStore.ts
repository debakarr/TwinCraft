import { create, type StoreApi, type UseBoundStore } from "zustand";
import type { StateStorage } from "zustand/middleware";
import {
  getRawStorage,
  isQuotaExceededError,
  PERSIST_DEBOUNCE_MS,
  STORAGE_KEY as APP_STORE_STORAGE_KEY,
} from "@/lib/sessions/persistence";
import { LEGACY_STORAGE_KEY } from "@/lib/sessions/legacyStorage";
import type { ViewKind } from "@/lib/views/types";
import {
  BUILTIN_SETTINGS,
  cloneSettingValue,
  createEmptyPersistedSettings,
  exportSettingsPackage,
  migrateSettings,
  previewSettingsImport,
  resolveSetting,
  safeMigrateSettings,
  SETTINGS_BACKUP_KEY,
  SETTINGS_STORAGE_KEY,
  SETTINGS_VERSION,
  settingsRegistry,
  SettingsScopeError,
  settingValuesEqual,
  validateSettingValue,
  type ExportGroup,
  type ImportReport,
  type MigrationWarning,
  type PersistedSettingsV1,
  type SettingDefinition,
  type SettingsCategoryId,
  type SettingsPackage,
  type SettingsSnapshot,
} from "@/lib/settings";

const MAX_BACKUP_CHARS = 256 * 1024;

export interface SettingsDialogOptions {
  section?: SettingsCategoryId;
  view?: ViewKind | null;
  highlightId?: string | null;
  scope?: "global" | "view" | "session";
}

export interface SettingsUpdateEntry {
  id: string;
  value: unknown;
  view?: ViewKind;
}

export interface SettingsState {
  version: number;
  global: Record<string, unknown>;
  byView: Record<string, Record<string, unknown>>;
  legacy: Record<string, unknown>;

  /** Transient UI & health state (never persisted). */
  dirty: boolean;
  lastSavedAt: number | null;
  warnings: MigrationWarning[];
  quotaError: string | null;
  hasBackup: boolean;
  pendingRestartIds: string[];
  previewOverrides: Record<string, unknown> | null;

  dialogOpen: boolean;
  dialogSection: SettingsCategoryId;
  dialogViewScope: ViewKind | null;
  dialogHighlightId: string | null;
  dialogInitialScope: "global" | "view" | "session";

  get<T = unknown>(
    id: string,
    view?: ViewKind,
    sessionOverrides?: Record<string, unknown>
  ): T;
  set(id: string, value: unknown, view?: ViewKind): void;
  setMany(updates: readonly SettingsUpdateEntry[]): void;
  reset(id: string, view?: ViewKind): void;
  resetCategory(category: SettingsCategoryId, view?: ViewKind): void;
  resetView(view: ViewKind): void;
  resetAll(): void;
  restoreBackup(): boolean;
  copySessionOverridesToViewDefaults(
    view: ViewKind,
    overrides: Record<string, unknown>
  ): number;
  importPackage(
    pkg: unknown,
    mode: "merge" | "replace",
    options?: { allowExternalCommands?: boolean }
  ): ImportReport;
  exportPackage(groups: readonly ExportGroup[]): SettingsPackage;
  subscribeSetting(id: string, cb: (value: unknown) => void): () => void;

  setPreviewOverrides(overrides: Record<string, unknown> | null): void;
  dismissWarnings(): void;
  dismissRestartPrompt(): void;
  openSettings(opts?: SettingsDialogOptions): void;
  closeSettings(): void;
  setDialogSection(section: SettingsCategoryId): void;
  flushPersistence(): void;
}

export interface CreateSettingsStoreOptions {
  backing?: StateStorage;
  debounceMs?: number;
  defs?: readonly SettingDefinition[];
  appVersion?: string;
  enableCrossWindowSync?: boolean;
}

export interface CreatedSettingsStore {
  useStore: UseBoundStore<StoreApi<SettingsState>>;
  flush: () => void;
  attachLifecycleListeners: () => () => void;
  applyExternalStoragePayload: (rawJson: string | null) => void;
}

function getAppVersionFallback(): string {
  try {
    if (typeof __APP_VERSION__ === "string") return __APP_VERSION__;
  } catch {
    // Node/Vitest without Vite define
  }
  return "1.3.0";
}

function writeBoundedBackup(rawStorage: StateStorage, payload: string): boolean {
  try {
    const clipped =
      payload.length > MAX_BACKUP_CHARS ? payload.slice(0, MAX_BACKUP_CHARS) : payload;
    rawStorage.setItem(SETTINGS_BACKUP_KEY, clipped);
    return true;
  } catch {
    return false;
  }
}

function loadInitialSettings(
  rawStorage: StateStorage,
  defs: readonly SettingDefinition[]
): {
  data: PersistedSettingsV1;
  warnings: MigrationWarning[];
  hasBackup: boolean;
  shouldPersistInitial: boolean;
} {
  const backupWriter = (key: string, payload: string) => {
    if (key === SETTINGS_BACKUP_KEY) {
      writeBoundedBackup(rawStorage, payload);
    } else {
      try {
        rawStorage.setItem(key, payload);
      } catch {
        // ignore
      }
    }
  };

  let rawSettings: string | null = null;
  try {
    const val = rawStorage.getItem(SETTINGS_STORAGE_KEY);
    rawSettings = typeof val === "string" ? val : null;
  } catch {
    rawSettings = null;
  }

  if (rawSettings !== null) {
    try {
      const parsed = JSON.parse(rawSettings) as unknown;
      const version =
        parsed && typeof parsed === "object" && typeof (parsed as { version?: unknown }).version === "number"
          ? (parsed as { version: number }).version
          : 1;
      const res = safeMigrateSettings(parsed, version, backupWriter, defs);
      const hasBackup = (() => {
        try {
          return rawStorage.getItem(SETTINGS_BACKUP_KEY) !== null;
        } catch {
          return false;
        }
      })();
      return {
        data: res.data,
        warnings: res.warnings,
        hasBackup,
        shouldPersistInitial: res.failed || res.warnings.length > 0,
      };
    } catch {
      // Corrupt JSON in twincraft.settings: back up raw payload and boot cleanly.
      writeBoundedBackup(rawStorage, rawSettings);
      try {
        rawStorage.removeItem(SETTINGS_STORAGE_KEY);
      } catch {
        // ignore
      }
      return {
        data: createEmptyPersistedSettings(),
        warnings: [
          {
            code: "corrupt_json",
            messageKey: "settings.migration.corruptPayload",
          },
        ],
        hasBackup: true,
        shouldPersistInitial: false,
      };
    }
  }

  // First boot with separate settings store: migrate legacy preferences from the app store blob
  // (current key first, then the pre-rename key) if present.
  let legacyAppRaw: string | null = null;
  try {
    const val = rawStorage.getItem(APP_STORE_STORAGE_KEY) ?? rawStorage.getItem(LEGACY_STORAGE_KEY);
    legacyAppRaw = typeof val === "string" ? val : null;
  } catch {
    legacyAppRaw = null;
  }

  if (legacyAppRaw) {
    try {
      const parsed = JSON.parse(legacyAppRaw) as { state?: unknown };
      if (parsed && typeof parsed === "object" && parsed.state && typeof parsed.state === "object") {
        const res = migrateSettings(parsed.state, 0, defs);
        return {
          data: res.data,
          warnings: res.warnings,
          hasBackup: false,
          shouldPersistInitial: Object.keys(res.data.global).length > 0,
        };
      }
    } catch {
      // Ignore unreadable legacy app store here; appStore handles its own recovery.
    }
  }

  const hasBackup = (() => {
    try {
      return rawStorage.getItem(SETTINGS_BACKUP_KEY) !== null;
    } catch {
      return false;
    }
  })();

  return {
    data: createEmptyPersistedSettings(),
    warnings: [],
    hasBackup,
    shouldPersistInitial: false,
  };
}

export function createSettingsStore(
  options: CreateSettingsStoreOptions = {}
): CreatedSettingsStore {
  const rawStorage = options.backing ?? getRawStorage();
  const debounceMs = options.debounceMs ?? PERSIST_DEBOUNCE_MS;
  const defs = options.defs ?? BUILTIN_SETTINGS;
  const appVersion = options.appVersion ?? getAppVersionFallback();
  const getDef = (id: string): SettingDefinition | undefined => {
    if (options.defs) return defs.find((d) => d.id === id);
    return settingsRegistry.get(id);
  };

  const initial = loadInitialSettings(rawStorage, defs);

  const settingListeners = new Map<string, Set<(value: unknown) => void>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingSerialized: string | null = null;
  let lastCommitted: string | null = null;

  const serializeState = (state: Pick<SettingsState, "version" | "global" | "byView" | "legacy">): string => {
    const payload: PersistedSettingsV1 = {
      version: SETTINGS_VERSION,
      global: state.global,
      byView: state.byView,
      ...(Object.keys(state.legacy).length > 0 ? { legacy: state.legacy } : {}),
    };
    return JSON.stringify(payload);
  };

  const commitNow = (serialized: string) => {
    try {
      rawStorage.setItem(SETTINGS_STORAGE_KEY, serialized);
      lastCommitted = serialized;
      useStore.setState({ dirty: false, lastSavedAt: Date.now(), quotaError: null });
    } catch (err) {
      const msg = isQuotaExceededError(err)
        ? "Settings could not be saved because browser storage is full."
        : "Settings could not be saved.";
      useStore.setState({ quotaError: msg });
    }
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pendingSerialized === null) return;
    const payload = pendingSerialized;
    pendingSerialized = null;
    commitNow(payload);
  };

  const schedulePersist = (state: Pick<SettingsState, "version" | "global" | "byView" | "legacy">) => {
    const serialized = serializeState(state);
    if (serialized === lastCommitted && pendingSerialized === null) return;
    pendingSerialized = serialized;
    if (debounceMs <= 0) {
      flush();
      return;
    }
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
  };

  const notifyIds = (ids: Iterable<string>) => {
    const st = useStore.getState();
    for (const id of ids) {
      const listeners = settingListeners.get(id);
      if (!listeners || listeners.size === 0) continue;
      const def = getDef(id);
      if (!def) continue;
      const val = resolveSetting(id, { global: st.global, byView: st.byView }, def);
      for (const cb of listeners) {
        try {
          cb(val);
        } catch {
          // Listener errors must never crash settings updates.
        }
      }
    }
  };

  const backupCurrent = (state: Pick<SettingsState, "version" | "global" | "byView" | "legacy">): boolean => {
    const ok = writeBoundedBackup(rawStorage, serializeState(state));
    if (ok) useStore.setState({ hasBackup: true });
    return ok;
  };

  const useStore = create<SettingsState>()((set, get) => ({
    version: SETTINGS_VERSION,
    global: initial.data.global,
    byView: initial.data.byView,
    legacy: initial.data.legacy ?? {},

    dirty: false,
    lastSavedAt: null,
    warnings: initial.warnings,
    quotaError: null,
    hasBackup: initial.hasBackup,
    pendingRestartIds: [],
    previewOverrides: null,

    dialogOpen: false,
    dialogSection: "appearance",
    dialogViewScope: null,
    dialogHighlightId: null,
    dialogInitialScope: "global",

    get: <T = unknown>(
      id: string,
      view?: ViewKind,
      sessionOverrides?: Record<string, unknown>
    ): T => {
      const def = getDef(id);
      if (!def) {
        throw new Error(`Unknown setting id: "${id}"`);
      }
      const st = get();
      const snapshot: SettingsSnapshot = {
        global: st.global,
        byView: st.byView,
        view,
        session: sessionOverrides,
      };
      return resolveSetting(id, snapshot, def as SettingDefinition<T>, view);
    },

    set: (id, value, view) => {
      get().setMany([{ id, value, view }]);
    },

    setMany: (updates) => {
      if (updates.length === 0) return;
      const st = get();
      const nextGlobal = { ...st.global };
      const nextByView: Record<string, Record<string, unknown>> = {};
      for (const [k, v] of Object.entries(st.byView)) {
        nextByView[k] = { ...v };
      }

      const changedIds = new Set<string>();
      const restartIds = new Set(st.pendingRestartIds);

      // Validate every entry before mutating so batch apply is atomic.
      for (const entry of updates) {
        const def = getDef(entry.id);
        if (!def) {
          throw new Error(`Unknown setting id: "${entry.id}"`);
        }
        if (entry.view && def.scope === "global") {
          throw new SettingsScopeError(entry.id, "view");
        }
        if (entry.value === undefined) {
          if (entry.view) {
            if (nextByView[entry.view] && entry.id in nextByView[entry.view]) {
              delete nextByView[entry.view][entry.id];
              if (Object.keys(nextByView[entry.view]).length === 0) {
                delete nextByView[entry.view];
              }
              changedIds.add(entry.id);
            }
          } else if (entry.id in nextGlobal) {
            delete nextGlobal[entry.id];
            changedIds.add(entry.id);
          }
          continue;
        }

        const validated = validateSettingValue(def, entry.value);
        if (entry.view) {
          const prevVal = nextByView[entry.view]?.[entry.id];
          if (!settingValuesEqual(prevVal, validated)) {
            if (!nextByView[entry.view]) nextByView[entry.view] = {};
            nextByView[entry.view][entry.id] = validated;
            changedIds.add(entry.id);
            if (def.requiresRestart) restartIds.add(entry.id);
          }
        } else {
          const prevVal = nextGlobal[entry.id];
          if (settingValuesEqual(validated, def.defaultValue)) {
            if (entry.id in nextGlobal) {
              delete nextGlobal[entry.id];
              changedIds.add(entry.id);
              if (def.requiresRestart) restartIds.add(entry.id);
            }
          } else if (!settingValuesEqual(prevVal, validated)) {
            nextGlobal[entry.id] = validated;
            changedIds.add(entry.id);
            if (def.requiresRestart) restartIds.add(entry.id);
          }
        }
      }

      if (changedIds.size === 0) return;

      const nextState = {
        version: SETTINGS_VERSION,
        global: nextGlobal,
        byView: nextByView,
        legacy: st.legacy,
      };
      set({
        global: nextGlobal,
        byView: nextByView,
        dirty: true,
        pendingRestartIds: Array.from(restartIds),
      });
      schedulePersist(nextState);
      notifyIds(changedIds);
    },

    reset: (id, view) => {
      get().setMany([{ id, value: undefined, view }]);
    },

    resetCategory: (category, view) => {
      const st = get();
      const catDefs = (options.defs ? defs : settingsRegistry.list()).filter(
        (d) => d.category === category
      );
      const nextGlobal = { ...st.global };
      const nextByView: Record<string, Record<string, unknown>> = {};
      for (const [k, v] of Object.entries(st.byView)) {
        nextByView[k] = { ...v };
      }

      const changedIds = new Set<string>();
      for (const def of catDefs) {
        if (view) {
          if (nextByView[view] && def.id in nextByView[view]) {
            delete nextByView[view][def.id];
            changedIds.add(def.id);
          }
        } else {
          if (def.id in nextGlobal) {
            delete nextGlobal[def.id];
            changedIds.add(def.id);
          }
          for (const viewKey of Object.keys(nextByView)) {
            if (def.id in nextByView[viewKey]) {
              delete nextByView[viewKey][def.id];
              changedIds.add(def.id);
            }
            if (Object.keys(nextByView[viewKey]).length === 0) {
              delete nextByView[viewKey];
            }
          }
        }
      }
      if (view && nextByView[view] && Object.keys(nextByView[view]).length === 0) {
        delete nextByView[view];
      }

      if (changedIds.size === 0) return;

      backupCurrent(st);
      const nextState = {
        version: SETTINGS_VERSION,
        global: nextGlobal,
        byView: nextByView,
        legacy: st.legacy,
      };
      set({ global: nextGlobal, byView: nextByView, dirty: true });
      schedulePersist(nextState);
      notifyIds(changedIds);
    },

    resetView: (view) => {
      const st = get();
      const bucket = st.byView[view];
      if (!bucket || Object.keys(bucket).length === 0) return;
      backupCurrent(st);
      const changedIds = Object.keys(bucket);
      const nextByView = { ...st.byView };
      delete nextByView[view];
      const nextState = {
        version: SETTINGS_VERSION,
        global: st.global,
        byView: nextByView,
        legacy: st.legacy,
      };
      set({ byView: nextByView, dirty: true });
      schedulePersist(nextState);
      notifyIds(changedIds);
    },

    resetAll: () => {
      const st = get();
      const changedIds = new Set<string>(Object.keys(st.global));
      for (const bucket of Object.values(st.byView)) {
        for (const id of Object.keys(bucket)) changedIds.add(id);
      }
      backupCurrent(st);
      const nextState = {
        version: SETTINGS_VERSION,
        global: {},
        byView: {},
        legacy: st.legacy,
      };
      set({
        global: {},
        byView: {},
        dirty: true,
        warnings: [],
        pendingRestartIds: [],
      });
      schedulePersist(nextState);
      notifyIds(changedIds);
    },

    restoreBackup: () => {
      let rawBackup: string | null = null;
      try {
        const val = rawStorage.getItem(SETTINGS_BACKUP_KEY);
        rawBackup = typeof val === "string" ? val : null;
      } catch {
        rawBackup = null;
      }
      if (!rawBackup) return false;
      try {
        const parsed = JSON.parse(rawBackup) as unknown;
        const version =
          parsed && typeof parsed === "object" && typeof (parsed as { version?: unknown }).version === "number"
            ? (parsed as { version: number }).version
            : 1;
        const res = migrateSettings(parsed, version, defs);
        if (res.failed) return false;
        const prev = get();
        const changedIds = new Set<string>([
          ...Object.keys(prev.global),
          ...Object.keys(res.data.global),
        ]);
        for (const b of [...Object.values(prev.byView), ...Object.values(res.data.byView)]) {
          for (const id of Object.keys(b)) changedIds.add(id);
        }
        const nextState = {
          version: SETTINGS_VERSION,
          global: res.data.global,
          byView: res.data.byView,
          legacy: res.data.legacy ?? {},
        };
        set({
          global: res.data.global,
          byView: res.data.byView,
          legacy: res.data.legacy ?? {},
          warnings: res.warnings,
          dirty: true,
        });
        schedulePersist(nextState);
        notifyIds(changedIds);
        return true;
      } catch {
        return false;
      }
    },

    copySessionOverridesToViewDefaults: (view, overrides) => {
      const updates: SettingsUpdateEntry[] = [];
      for (const [id, value] of Object.entries(overrides)) {
        if (value === undefined) continue;
        const def = getDef(id);
        if (!def || def.scope === "global") continue;
        updates.push({ id, value, view });
      }
      if (updates.length > 0) {
        get().setMany(updates);
      }
      return updates.length;
    },

    importPackage: (pkg, mode, importOpts) => {
      const st = get();
      const preSnapshot = {
        global: cloneSettingValue(st.global),
        byView: cloneSettingValue(st.byView),
      };
      const allDefs = options.defs ? defs : settingsRegistry.list();
      const preview = previewSettingsImport(pkg, preSnapshot, mode, allDefs, importOpts);
      if (!preview.ok) {
        return {
          ok: false,
          appliedCount: 0,
          skippedCount: preview.warnings.length,
          conflictCount: 0,
          backupCreated: false,
          warnings: preview.warnings,
          errors: preview.errors,
        };
      }

      const backupCreated = backupCurrent(st);
      try {
        const nextState = {
          version: SETTINGS_VERSION,
          global: preview.sanitizedState.global,
          byView: preview.sanitizedState.byView,
          legacy: st.legacy,
        };
        set({
          global: preview.sanitizedState.global,
          byView: preview.sanitizedState.byView,
          dirty: true,
        });
        schedulePersist(nextState);
        const changedIds = new Set(preview.changes.map((c) => c.id));
        notifyIds(changedIds);
        return {
          ok: true,
          appliedCount: preview.changes.length,
          skippedCount: preview.warnings.length,
          conflictCount: preview.changes.filter((c) => c.kind === "conflict").length,
          backupCreated,
          warnings: preview.warnings,
          errors: [],
        };
      } catch (err) {
        // Atomic rollback to pre-import snapshot on unexpected failure.
        set({
          global: preSnapshot.global,
          byView: preSnapshot.byView,
        });
        return {
          ok: false,
          appliedCount: 0,
          skippedCount: preview.warnings.length,
          conflictCount: 0,
          backupCreated,
          warnings: preview.warnings,
          errors: [
            {
              messageKey: "settings.import.invalidFormat",
              detail: err instanceof Error ? err.message : String(err),
            },
          ],
        };
      }
    },

    exportPackage: (groups) => {
      const st = get();
      const allDefs = options.defs ? defs : settingsRegistry.list();
      return exportSettingsPackage(
        { global: st.global, byView: st.byView },
        groups,
        appVersion,
        allDefs
      );
    },

    subscribeSetting: (id, cb) => {
      let setForId = settingListeners.get(id);
      if (!setForId) {
        setForId = new Set();
        settingListeners.set(id, setForId);
      }
      setForId.add(cb);
      return () => {
        const cur = settingListeners.get(id);
        if (!cur) return;
        cur.delete(cb);
        if (cur.size === 0) settingListeners.delete(id);
      };
    },

    setPreviewOverrides: (previewOverrides) => set({ previewOverrides }),
    dismissWarnings: () => set({ warnings: [], quotaError: null }),
    dismissRestartPrompt: () => set({ pendingRestartIds: [] }),
    openSettings: (opts) =>
      set((s) => ({
        dialogOpen: true,
        dialogSection: opts?.section ?? s.dialogSection,
        dialogViewScope: opts?.view !== undefined ? opts.view : s.dialogViewScope,
        dialogHighlightId: opts?.highlightId ?? null,
        dialogInitialScope: opts?.scope ?? (opts?.view ? "view" : "global"),
      })),
    closeSettings: () =>
      set({
        dialogOpen: false,
        dialogHighlightId: null,
        previewOverrides: null,
      }),
    setDialogSection: (dialogSection) => set({ dialogSection }),
    flushPersistence: flush,
  }));

  if (initial.shouldPersistInitial) {
    schedulePersist({
      version: SETTINGS_VERSION,
      global: initial.data.global,
      byView: initial.data.byView,
      legacy: initial.data.legacy ?? {},
    });
  } else {
    lastCommitted = serializeState({
      version: SETTINGS_VERSION,
      global: initial.data.global,
      byView: initial.data.byView,
      legacy: initial.data.legacy ?? {},
    });
  }

  /**
   * Apply a remote `storage` event payload by diffing individual changed IDs
   * instead of blindly overwriting untouched local state.
   */
  const applyExternalStoragePayload = (rawJson: string | null) => {
    if (!rawJson) return;
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      const version =
        parsed && typeof parsed === "object" && typeof (parsed as { version?: unknown }).version === "number"
          ? (parsed as { version: number }).version
          : 1;
      const allDefs = options.defs ? defs : settingsRegistry.list();
      const res = migrateSettings(parsed, version, allDefs);
      if (res.failed) return;

      const cur = useStore.getState();
      const nextGlobal = { ...cur.global };
      const nextByView: Record<string, Record<string, unknown>> = {};
      for (const [k, v] of Object.entries(cur.byView)) {
        nextByView[k] = { ...v };
      }

      const changedIds = new Set<string>();

      const allGlobalIds = new Set([
        ...Object.keys(cur.global),
        ...Object.keys(res.data.global),
      ]);
      for (const id of allGlobalIds) {
        const incoming = res.data.global[id];
        const existing = cur.global[id];
        if (!settingValuesEqual(existing, incoming)) {
          if (incoming === undefined) {
            delete nextGlobal[id];
          } else {
            nextGlobal[id] = incoming;
          }
          changedIds.add(id);
        }
      }

      const allViews = new Set([
        ...Object.keys(cur.byView),
        ...Object.keys(res.data.byView),
      ]);
      for (const viewKey of allViews) {
        const curBucket = cur.byView[viewKey] ?? {};
        const incBucket = res.data.byView[viewKey] ?? {};
        const ids = new Set([...Object.keys(curBucket), ...Object.keys(incBucket)]);
        for (const id of ids) {
          if (!settingValuesEqual(curBucket[id], incBucket[id])) {
            if (incBucket[id] === undefined) {
              if (nextByView[viewKey]) delete nextByView[viewKey][id];
            } else {
              if (!nextByView[viewKey]) nextByView[viewKey] = {};
              nextByView[viewKey][id] = incBucket[id];
            }
            changedIds.add(id);
          }
        }
        if (nextByView[viewKey] && Object.keys(nextByView[viewKey]).length === 0) {
          delete nextByView[viewKey];
        }
      }

      if (changedIds.size === 0) return;

      lastCommitted = serializeState({
        version: SETTINGS_VERSION,
        global: nextGlobal,
        byView: nextByView,
        legacy: cur.legacy,
      });
      useStore.setState({ global: nextGlobal, byView: nextByView });
      notifyIds(changedIds);
    } catch {
      // Ignore malformed cross-window payloads.
    }
  };

  const attachLifecycleListeners = (): (() => void) => {
    if (typeof window === "undefined") return () => {};
    const onUnload = () => flush();
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flush();
      }
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === SETTINGS_STORAGE_KEY && ev.newValue !== null) {
        applyExternalStoragePayload(ev.newValue);
      }
    };
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    if (options.enableCrossWindowSync !== false) {
      window.addEventListener("storage", onStorage);
    }
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("pagehide", onUnload);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (options.enableCrossWindowSync !== false) {
        window.removeEventListener("storage", onStorage);
      }
    };
  };

  return {
    useStore,
    flush,
    attachLifecycleListeners,
    applyExternalStoragePayload,
  };
}

const defaultInstance = createSettingsStore();

export const useSettingsStore = defaultInstance.useStore;

export function flushSettingsPersistence(): void {
  defaultInstance.flush();
}

export function attachSettingsLifecycle(): () => void {
  return defaultInstance.attachLifecycleListeners();
}

/**
 * Convenience React hook that subscribes to a single resolved setting value
 * (with optional view and session overrides, plus live preview overrides).
 */
export function useSetting<T = unknown>(
  id: string,
  view?: ViewKind,
  sessionOverrides?: Record<string, unknown>
): T {
  const global = useSettingsStore((s) => s.global);
  const byView = useSettingsStore((s) => s.byView);
  const preview = useSettingsStore((s) => s.previewOverrides);
  const def = settingsRegistry.get(id);
  if (!def) {
    throw new Error(`Unknown setting id: "${id}"`);
  }
  const effectiveGlobal =
    preview && Object.prototype.hasOwnProperty.call(preview, id)
      ? { ...global, [id]: preview[id] }
      : global;
  return resolveSetting(
    id,
    { global: effectiveGlobal, byView, view, session: sessionOverrides },
    def as SettingDefinition<T>,
    view
  );
}
