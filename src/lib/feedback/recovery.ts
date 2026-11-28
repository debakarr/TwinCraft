/**
 * Recovery handler registry, crash snapshot storage, draft autosave,
 * and update notification helper (#35).
 *
 * Keeps recovery actions actionable both immediately and after navigating
 * between views or recovering from a render crash.
 */

import type { StateStorage } from "zustand/middleware";
import { getRawStorage } from "@/lib/sessions/persistence";
import { activityStore } from "./activityStore";
import { appLogger } from "./logger";
import { redactText } from "./redact";
import type { EventAction, RecoveryKind } from "./types";

export const CRASH_SNAPSHOT_KEY = "twincraft.recovery.crashSnapshot";
const MAX_CRASH_SNAPSHOT_CHARS = 32 * 1024;

let fallbackCrashStorage: StateStorage | null = null;
function getCrashStorage(): StateStorage {
  if (
    typeof globalThis !== "undefined" &&
    typeof globalThis.localStorage !== "undefined" &&
    typeof globalThis.localStorage.getItem === "function" &&
    typeof globalThis.localStorage.setItem === "function"
  ) {
    return getRawStorage();
  }
  if (!fallbackCrashStorage) {
    fallbackCrashStorage = getRawStorage();
  }
  return fallbackCrashStorage;
}

export interface SessionRecoveryHandlers {
  retry?: () => void | Promise<void>;
  repick?: (side?: "left" | "right" | "base") => void | Promise<void>;
  reload?: () => void | Promise<void>;
  resetView?: () => void | Promise<void>;
  openLocation?: () => void | Promise<void>;
  undo?: () => void | Promise<void>;
}

export interface GlobalRecoveryHandlers {
  openSettings?: (section?: string) => void;
  resetActiveLayout?: () => void;
  executeCommand?: (commandId: string, args?: Record<string, unknown>) => Promise<unknown>;
  copyDiagnostics?: (includeFullPaths?: boolean) => Promise<boolean>;
  focusSession?: (sessionId: string) => void;
}

const sessionRegistry = new Map<string, SessionRecoveryHandlers>();
let globalHandlers: GlobalRecoveryHandlers = {};

export function setGlobalRecoveryHandlers(handlers: GlobalRecoveryHandlers): void {
  globalHandlers = { ...globalHandlers, ...handlers };
}

export function registerSessionRecovery(
  sessionId: string,
  handlers: SessionRecoveryHandlers
): () => void {
  sessionRegistry.set(sessionId, handlers);
  return () => {
    if (sessionRegistry.get(sessionId) === handlers) {
      sessionRegistry.delete(sessionId);
    }
  };
}

export function getSessionRecovery(sessionId?: string): SessionRecoveryHandlers | undefined {
  if (!sessionId) return undefined;
  return sessionRegistry.get(sessionId);
}

/**
 * Execute an `EventAction` (custom handler -> commandRegistry -> recovery registry).
 * Returns `true` when an action executed without throwing.
 */
export async function executeEventAction(
  action: EventAction,
  opts?: { sessionId?: string; eventId?: string }
): Promise<boolean> {
  try {
    if (action.handler) {
      await action.handler();
    } else if (action.commandId && globalHandlers.executeCommand) {
      await globalHandlers.executeCommand(action.commandId, action.commandArgs);
    } else if (action.recoveryKind) {
      const ok = await runRecoveryKind(action.recoveryKind, opts?.sessionId);
      if (!ok) return false;
    } else {
      return false;
    }

    if (action.dismissOnSuccess && opts?.eventId) {
      activityStore.dismissToast(opts.eventId);
    }
    return true;
  } catch (err) {
    appLogger.error("feedback.action.execute", {
      code: "ERR_ACTION_FAILED",
      sessionId: opts?.sessionId,
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function runRecoveryKind(
  kind: RecoveryKind,
  sessionId?: string
): Promise<boolean> {
  const sessionHandlers = getSessionRecovery(sessionId);

  switch (kind) {
    case "retry":
      if (sessionHandlers?.retry) {
        await sessionHandlers.retry();
        return true;
      }
      if (sessionHandlers?.reload) {
        await sessionHandlers.reload();
        return true;
      }
      return false;

    case "re-pick":
      if (sessionHandlers?.repick) {
        await sessionHandlers.repick();
        return true;
      }
      return false;

    case "reload":
      if (sessionHandlers?.reload) {
        await sessionHandlers.reload();
        return true;
      }
      if (typeof window !== "undefined") {
        window.location.reload();
        return true;
      }
      return false;

    case "reset-view":
      if (sessionHandlers?.resetView) {
        await sessionHandlers.resetView();
      }
      globalHandlers.resetActiveLayout?.();
      return true;

    case "open-settings":
      globalHandlers.openSettings?.();
      return true;

    case "contact-support":
      if (globalHandlers.copyDiagnostics) {
        return globalHandlers.copyDiagnostics(false);
      }
      return false;
  }
}

export function focusActivitySession(sessionId: string): void {
  globalHandlers.focusSession?.(sessionId);
}

// ---- Crash recovery snapshot (bounded, redacted) ----

export interface CrashSnapshot {
  savedAt: number;
  sessionId?: string;
  view?: string;
  title?: string;
  /** Redacted view options summary (no file contents or full paths). */
  viewOptions?: Record<string, unknown>;
  errorCode: string;
}

export function saveCrashSnapshot(snapshot: CrashSnapshot): boolean {
  try {
    const storage = getCrashStorage();
    const safe: CrashSnapshot = {
      savedAt: snapshot.savedAt,
      errorCode: snapshot.errorCode,
      ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
      ...(snapshot.view ? { view: snapshot.view } : {}),
      ...(snapshot.title ? { title: redactText(snapshot.title) } : {}),
      ...(snapshot.viewOptions ? { viewOptions: snapshot.viewOptions } : {}),
    };
    const json = JSON.stringify(safe);
    if (json.length > MAX_CRASH_SNAPSHOT_CHARS) {
      const minimal: CrashSnapshot = {
        savedAt: safe.savedAt,
        errorCode: safe.errorCode,
        sessionId: safe.sessionId,
        view: safe.view,
      };
      storage.setItem(CRASH_SNAPSHOT_KEY, JSON.stringify(minimal));
      return true;
    }
    storage.setItem(CRASH_SNAPSHOT_KEY, json);
    return true;
  } catch {
    return false;
  }
}

export function loadCrashSnapshot(): CrashSnapshot | null {
  try {
    const storage = getCrashStorage();
    const raw = storage.getItem(CRASH_SNAPSHOT_KEY);
    if (typeof raw !== "string") return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as Partial<CrashSnapshot>;
    if (typeof rec.savedAt !== "number" || typeof rec.errorCode !== "string") return null;
    return rec as CrashSnapshot;
  } catch {
    return null;
  }
}

export function clearCrashSnapshot(): void {
  try {
    getCrashStorage().removeItem(CRASH_SNAPSHOT_KEY);
  } catch {
    // Ignore
  }
}

// ---- Update notice helper (actual download/install owned by update/settings) ----

export function announceUpdateAvailable(info: {
  version: string;
  releaseNotesUrl?: string;
}): string {
  const actions: EventAction[] = [];
  if (info.releaseNotesUrl && /^https?:\/\//i.test(info.releaseNotesUrl)) {
    const url = info.releaseNotesUrl;
    actions.push({
      id: "update:release-notes",
      labelKey: "feedback.action.viewReleaseNotes",
      kind: "primary",
      handler: () => {
        if (typeof window !== "undefined") {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      },
    });
  }
  actions.push({
    id: "update:open-settings",
    labelKey: "feedback.action.openSettings",
    kind: "secondary",
    recoveryKind: "open-settings",
  });

  return activityStore.push({
    severity: "info",
    category: "update",
    titleKey: "feedback.update.available",
    messageKey: "feedback.update.availableMessage",
    values: { version: info.version },
    code: "INFO_UPDATE_AVAILABLE",
    dedupeKey: `update:${info.version}`,
    toast: true,
    actions,
  });
}

// ---- IndexedDB draft autosave (never silently overwrites original files) ----

const DRAFT_DB_NAME = "twincraft-drafts";
const DRAFT_STORE_NAME = "drafts";

export interface DraftRecord {
  id: string;
  sessionId: string;
  side: "left" | "right" | "merged";
  displayName: string;
  content: string;
  savedAt: number;
}

function openDraftDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DRAFT_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DRAFT_STORE_NAME)) {
          db.createObjectStore(DRAFT_STORE_NAME, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveDraftSnapshot(draft: DraftRecord): Promise<boolean> {
  const db = await openDraftDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DRAFT_STORE_NAME, "readwrite");
      tx.objectStore(DRAFT_STORE_NAME).put(draft);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function listDraftSnapshots(): Promise<DraftRecord[]> {
  const db = await openDraftDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DRAFT_STORE_NAME, "readonly");
      const req = tx.objectStore(DRAFT_STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as DraftRecord[]) ?? []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function deleteDraftSnapshot(id: string): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(DRAFT_STORE_NAME, "readwrite");
      tx.objectStore(DRAFT_STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
