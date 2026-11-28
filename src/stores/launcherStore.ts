import { create } from "zustand";
import {
  clearRecentPathsInMap,
  pathToInputRef,
  RECENT_PATHS_STORAGE_KEY,
  recordRecentPathInMap,
  sanitizeRecentPathsMap,
  type CompareMode,
  type CompareRequest,
  type CompareSlot,
  type ComparisonRules,
  type InputRef,
  type OpenTarget,
  type RecentPathsMap,
} from "@/lib/compare";

export const LAUNCHER_PREFS_STORAGE_KEY = "twincraft.launcher.v1";

export interface LauncherDialogSize {
  width: number;
  height: number;
}

interface PersistedLauncherPrefs {
  lastMode: CompareMode;
  lastRules: Partial<ComparisonRules>;
  lastOpenIn: OpenTarget;
  dialogSize: LauncherDialogSize | null;
}

function readStorageJson(key: string): unknown {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStorageJson(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Best-effort persistence (ignore private-mode or quota errors).
  }
}

function loadLauncherPrefs(): PersistedLauncherPrefs {
  const raw = readStorageJson(LAUNCHER_PREFS_STORAGE_KEY);
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const lastMode: CompareMode =
    rec.lastMode === "files" || rec.lastMode === "folders" || rec.lastMode === "merge"
      ? rec.lastMode
      : "files";
  const lastOpenIn: OpenTarget =
    rec.lastOpenIn === "current" || rec.lastOpenIn === "tab" || rec.lastOpenIn === "window"
      ? rec.lastOpenIn
      : "tab";
  const lastRules =
    rec.lastRules && typeof rec.lastRules === "object" && !Array.isArray(rec.lastRules)
      ? (rec.lastRules as Partial<ComparisonRules>)
      : {};
  let dialogSize: LauncherDialogSize | null = null;
  if (rec.dialogSize && typeof rec.dialogSize === "object") {
    const sz = rec.dialogSize as Record<string, unknown>;
    if (
      typeof sz.width === "number" &&
      typeof sz.height === "number" &&
      sz.width >= 320 &&
      sz.height >= 320
    ) {
      dialogSize = { width: Math.round(sz.width), height: Math.round(sz.height) };
    }
  }
  return { lastMode, lastRules, lastOpenIn, dialogSize };
}

function loadRecentPaths(): RecentPathsMap {
  return sanitizeRecentPathsMap(readStorageJson(RECENT_PATHS_STORAGE_KEY));
}

function toInputRef(v: InputRef | string | null | undefined): InputRef | null {
  if (!v) return null;
  if (typeof v === "string") return pathToInputRef(v);
  return v;
}

export interface LauncherState {
  compareOpen: boolean;
  comparePrefill: Partial<CompareRequest> | null;
  compareToken: number;

  infoOpen: boolean;
  infoLeft: InputRef | null;
  infoRight: InputRef | null;
  infoToken: number;

  lastMode: CompareMode;
  lastRules: Partial<ComparisonRules>;
  lastOpenIn: OpenTarget;
  dialogSize: LauncherDialogSize | null;
  recentPaths: RecentPathsMap;

  openCompareDialog: (prefill?: Partial<CompareRequest>) => void;
  closeCompareDialog: () => void;
  setLastLauncherPrefs: (patch: {
    lastMode?: CompareMode;
    lastRules?: Partial<ComparisonRules>;
    lastOpenIn?: OpenTarget;
    dialogSize?: LauncherDialogSize | null;
  }) => void;

  recordRecentPath: (
    mode: CompareMode,
    slot: CompareSlot,
    entry: { path: string; displayName: string; kind?: "file" | "folder" }
  ) => void;
  clearRecentPaths: (mode?: CompareMode, slot?: CompareSlot) => void;

  openFileInfo: (left: InputRef | string | null, right?: InputRef | string | null) => void;
  closeFileInfo: () => void;
}

const initialPrefs = loadLauncherPrefs();
const initialRecent = loadRecentPaths();

export const useLauncherStore = create<LauncherState>()((set, get) => ({
  compareOpen: false,
  comparePrefill: null,
  compareToken: 0,

  infoOpen: false,
  infoLeft: null,
  infoRight: null,
  infoToken: 0,

  lastMode: initialPrefs.lastMode,
  lastRules: initialPrefs.lastRules,
  lastOpenIn: initialPrefs.lastOpenIn,
  dialogSize: initialPrefs.dialogSize,
  recentPaths: initialRecent,

  openCompareDialog: (prefill) =>
    set((s) => ({
      compareOpen: true,
      comparePrefill: prefill ?? null,
      compareToken: s.compareToken + 1,
    })),

  closeCompareDialog: () => set({ compareOpen: false }),

  setLastLauncherPrefs: (patch) => {
    const cur = get();
    const next: PersistedLauncherPrefs = {
      lastMode: patch.lastMode ?? cur.lastMode,
      lastRules: patch.lastRules ?? cur.lastRules,
      lastOpenIn: patch.lastOpenIn ?? cur.lastOpenIn,
      dialogSize: patch.dialogSize !== undefined ? patch.dialogSize : cur.dialogSize,
    };
    set(next);
    writeStorageJson(LAUNCHER_PREFS_STORAGE_KEY, next);
  },

  recordRecentPath: (mode, slot, entry) => {
    const next = recordRecentPathInMap(get().recentPaths, mode, slot, entry);
    set({ recentPaths: next });
    writeStorageJson(RECENT_PATHS_STORAGE_KEY, next);
  },

  clearRecentPaths: (mode, slot) => {
    const next = clearRecentPathsInMap(get().recentPaths, mode, slot);
    set({ recentPaths: next });
    writeStorageJson(RECENT_PATHS_STORAGE_KEY, next);
  },

  openFileInfo: (left, right) => {
    const leftRef = toInputRef(left);
    const rightRef = toInputRef(right);
    if (!leftRef && !rightRef) return;
    set((s) => ({
      infoOpen: true,
      infoLeft: leftRef ?? rightRef,
      infoRight: leftRef && rightRef ? rightRef : null,
      infoToken: s.infoToken + 1,
    }));
  },

  closeFileInfo: () => set({ infoOpen: false }),
}));

/** Imperative API for #36 (folder selection), #28 (deep links/OS drop), #31 (commands), #38 (formats). */
export function openCompareDialog(prefill?: Partial<CompareRequest>): void {
  useLauncherStore.getState().openCompareDialog(prefill);
}

/** Imperative API for opening the read-only File Info inspector for a single file or pair. */
export function openFileInfo(
  left: InputRef | string | null,
  right?: InputRef | string | null
): void {
  useLauncherStore.getState().openFileInfo(left, right);
}
