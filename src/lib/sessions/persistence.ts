import type { StateStorage } from "zustand/middleware";
import { BACKUP_KEY, STORAGE_KEY } from "./migrate";
import type { SessionRecord } from "./types";

export const PERSIST_DEBOUNCE_MS = 350;

export interface PersistenceHooks {
  onQuotaError?: (message: string) => void;
  onCorruptStorage?: (message: string) => void;
  onWriteSuccess?: () => void;
}

export interface DebouncedStorageController {
  storage: StateStorage;
  flush: () => void;
  cancel: () => void;
  seedCommitted: (name: string, value: string) => void;
  attachLifecycleListeners: () => () => void;
  writeBackup: (key: string, value: string) => void;
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: number };
  return (
    e.name === "QuotaExceededError" ||
    e.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    e.code === 22 ||
    e.code === 1014
  );
}

/**
 * Strip bulky `viewState` / `tabState` / descriptor `options` from a serialized
 * Zustand persist envelope so a retry can succeed under tight storage quota
 * without losing session metadata, folders, tabs, or workspaces.
 */
export function stripLargeViewStates(rawJson: string): string | null {
  try {
    const parsed = JSON.parse(rawJson) as { state?: Record<string, unknown>; version?: number };
    if (!parsed || typeof parsed !== "object" || !parsed.state) return null;
    const state = { ...parsed.state };

    if (Array.isArray(state.sessions)) {
      state.sessions = state.sessions.map((s) => {
        if (!s || typeof s !== "object") return s;
        const rec = s as Record<string, unknown>;
        const desc =
          rec.descriptor && typeof rec.descriptor === "object"
            ? { ...(rec.descriptor as Record<string, unknown>), options: undefined }
            : rec.descriptor;
        return { ...rec, viewState: {}, descriptor: desc };
      });
    }
    if (Array.isArray(state.workspaces)) {
      state.workspaces = state.workspaces.map((w) => {
        if (!w || typeof w !== "object") return w;
        return { ...(w as Record<string, unknown>), tabState: {} };
      });
    }
    if (Array.isArray(state.tabs)) {
      state.tabs = state.tabs.map((t) => {
        if (!t || typeof t !== "object") return t;
        const tab = t as Record<string, unknown>;
        if (tab.navigation && typeof tab.navigation === "object") {
          const nav = tab.navigation as { stack?: unknown[]; index?: number };
          if (Array.isArray(nav.stack)) {
            return {
              ...tab,
              navigation: {
                ...nav,
                stack: nav.stack.map((d) =>
                  d && typeof d === "object"
                    ? { ...(d as Record<string, unknown>), options: undefined }
                    : d
                ),
              },
            };
          }
        }
        return tab;
      });
    }
    if (state.navigation && typeof state.navigation === "object") {
      const nav = state.navigation as { stack?: unknown[]; index?: number };
      if (Array.isArray(nav.stack)) {
        state.navigation = {
          ...nav,
          stack: nav.stack.map((d) =>
            d && typeof d === "object"
              ? { ...(d as Record<string, unknown>), options: undefined }
              : d
          ),
        };
      }
    }

    return JSON.stringify({ ...parsed, state });
  } catch {
    return null;
  }
}

export function getRawStorage(): StateStorage {
  if (
    typeof globalThis !== "undefined" &&
    typeof globalThis.localStorage !== "undefined" &&
    typeof globalThis.localStorage.getItem === "function" &&
    typeof globalThis.localStorage.setItem === "function"
  ) {
    return globalThis.localStorage;
  }
  const mem = new Map<string, string>();
  return {
    getItem: (name) => mem.get(name) ?? null,
    setItem: (name, value) => {
      mem.set(name, value);
    },
    removeItem: (name) => {
      mem.delete(name);
    },
  };
}

/**
 * Create a debounced, quota-resilient StateStorage adapter:
 * - Debounces `setItem` by `debounceMs` (default 350ms).
 * - Flushes synchronously on `beforeunload`, `pagehide`, and `visibilitychange` (hidden).
 * - Catches `QuotaExceededError`, retries without large `viewState`/`tabState`,
 *   and surfaces a visible non-destructive warning.
 * - Catches corrupt JSON on `getItem`, saves a backup under `BACKUP_KEY`,
 *   and lets the app boot cleanly.
 */
export function createDebouncedStorage(
  backing?: StateStorage,
  hooks: PersistenceHooks = {},
  debounceMs = PERSIST_DEBOUNCE_MS
): DebouncedStorageController {
  const raw = backing ?? getRawStorage();
  const pending = new Map<string, string>();
  const lastCommitted = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const commitOne = (name: string, value: string) => {
    try {
      raw.setItem(name, value);
      lastCommitted.set(name, value);
      hooks.onWriteSuccess?.();
    } catch (err) {
      if (isQuotaExceededError(err)) {
        const slim = stripLargeViewStates(value);
        if (slim) {
          try {
            raw.setItem(name, slim);
            lastCommitted.set(name, slim);
            hooks.onQuotaError?.(
              "Session settings could not be saved in full (storage quota exceeded). Large view states were omitted."
            );
            return;
          } catch {
            // Even slimmed payload did not fit — notify without throwing.
          }
        }
        hooks.onQuotaError?.(
          "Session settings could not be saved because browser storage is full."
        );
        return;
      }
      hooks.onQuotaError?.("Session settings could not be saved.");
    }
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size === 0) return;
    const entries = [...pending.entries()];
    pending.clear();
    for (const [k, v] of entries) {
      commitOne(k, v);
    }
  };

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending.clear();
  };

  const seedCommitted = (name: string, value: string) => {
    if (!lastCommitted.has(name)) {
      lastCommitted.set(name, value);
    }
  };

  const writeBackup = (key: string, value: string) => {
    try {
      raw.setItem(key, value);
    } catch {
      // Best effort backup.
    }
  };

  const storage: StateStorage = {
    getItem: (name) => {
      if (pending.has(name)) return pending.get(name) ?? null;
      const value = raw.getItem(name);
      if (typeof value !== "string") return value;
      try {
        JSON.parse(value);
        lastCommitted.set(name, value);
        return value;
      } catch {
        // Corrupt JSON in localStorage: back up raw payload and boot clean.
        writeBackup(BACKUP_KEY, value);
        try {
          raw.removeItem(name);
        } catch {
          // ignore
        }
        hooks.onCorruptStorage?.(
          "Stored session data was corrupted and has been backed up. Started with a clean workspace."
        );
        return null;
      }
    },
    setItem: (name, value) => {
      // Skip no-op writes triggered by non-persisted store slices (e.g. activeModal, storageHealth).
      if (lastCommitted.get(name) === value && !pending.has(name)) {
        return;
      }
      pending.set(name, value);
      if (debounceMs <= 0) {
        flush();
        return;
      }
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, debounceMs);
    },
    removeItem: (name) => {
      pending.delete(name);
      lastCommitted.delete(name);
      raw.removeItem(name);
    },
  };

  const attachLifecycleListeners = (): (() => void) => {
    if (typeof window === "undefined") return () => {};
    const onUnload = () => flush();
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        flush();
      }
    };
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("pagehide", onUnload);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  };

  return { storage, flush, cancel, seedCommitted, attachLifecycleListeners, writeBackup };
}

let persistRequestPromise: Promise<boolean | null> | null = null;

/**
 * Request persistent storage once via `navigator.storage.persist()`.
 * Safe in browsers/Node without StorageManager.
 */
export function requestPersistentStorage(): Promise<boolean | null> {
  if (!persistRequestPromise) {
    persistRequestPromise = (async () => {
      try {
        if (
          typeof navigator === "undefined" ||
          !navigator.storage ||
          typeof navigator.storage.persist !== "function"
        ) {
          return null;
        }
        return await navigator.storage.persist();
      } catch {
        return null;
      }
    })();
  }
  return persistRequestPromise;
}

export function __resetPersistRequestForTests(): void {
  persistRequestPromise = null;
}

// Optional cross-window per-record sync via BroadcastChannel("twincraft.sessions").
// Uses per-record `updatedAt` last-writer-wins; never broadcasts whole state blobs.
export type SessionBroadcastMessage =
  | { type: "upsert"; record: SessionRecord }
  | { type: "delete"; id: string; updatedAt: number };

export function createSessionBroadcast(
  onMessage: (msg: SessionBroadcastMessage) => void
): { send: (msg: SessionBroadcastMessage) => void; close: () => void } {
  if (typeof BroadcastChannel === "undefined") {
    return { send: () => {}, close: () => {} };
  }
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel("twincraft.sessions");
    channel.onmessage = (ev: MessageEvent) => {
      const data = ev.data as SessionBroadcastMessage | undefined;
      if (data && (data.type === "upsert" || data.type === "delete")) {
        onMessage(data);
      }
    };
  } catch {
    channel = null;
  }
  return {
    send: (msg) => {
      try {
        channel?.postMessage(msg);
      } catch {
        // Ignore broadcast failures.
      }
    },
    close: () => {
      try {
        channel?.close();
      } catch {
        // Ignore.
      }
    },
  };
}

export { STORAGE_KEY, BACKUP_KEY };
