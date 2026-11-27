import type { StateCreator } from "zustand";
import { DEFAULT_RULES, mergeRules, type ComparisonRules } from "@/lib/compare";
import {
  DEFAULT_ARCHIVE_OPEN_SETTINGS,
  type ArchiveOpenBehavior,
  type ArchiveOpenSettings,
  type SupportedArchiveFormat,
} from "@/lib/fs/archive/types";
import type { ColumnState } from "@/lib/folder/columns";
import { sanitizeFilterPresets, type FilterPreset } from "@/lib/folder/filters";
import { MAX_PATTERN_LENGTH, type SearchQuery } from "@/lib/search";
import type { StorageHealth, ThemePreference } from "@/lib/sessions";
import type { TextDisplaySettings } from "@/lib/views/textDisplay";

export type ActiveModal = "sessions" | "workspaces" | null;

export interface SettingsSlice {
  theme: ThemePreference;
  toggleTheme: () => void;
  setTheme: (t: ThemePreference) => void;

  fontSize: number;
  setFontSize: (n: number) => void;

  comparisonRules: ComparisonRules;
  setComparisonRules: (r: ComparisonRules) => void;

  /** Last search query and toggles persisted per workspace (never per file). */
  workspaceSearchQueries: Record<string, SearchQuery>;
  setWorkspaceSearchQuery: (workspaceKey: string, query: SearchQuery) => void;

  /** App-level default overrides for Text Compare display settings. */
  textDisplayDefaults: Partial<TextDisplaySettings>;
  setTextDisplayDefaults: (patch: Partial<TextDisplaySettings>) => void;

  /** Per-format column line guide (e.g. `{ "text.typescript": 100 }`). */
  formatColumnLines: Record<string, number | null>;
  setFormatColumnLine: (formatId: string, col: number | null) => void;

  /** Per-archive-format open behavior ("open-as-folder" | "treat-as-file" | "ask"). */
  archiveOpenSettings: ArchiveOpenSettings;
  setArchiveOpenBehavior: (format: SupportedArchiveFormat, behavior: ArchiveOpenBehavior) => void;

  /** App-level default folder column configuration (persisted across sessions). */
  folderColumnDefaults?: ColumnState[];
  setFolderColumnDefaults: (columns: ColumnState[]) => void;

  /** App-level default: sort directories before files in Folder Compare. */
  folderDirectoriesFirst: boolean;
  setFolderDirectoriesFirst: (v: boolean) => void;

  /** App-level default: icon-only or icon+label in Folder Compare status gutter. */
  folderStatusLabelMode: "icon" | "icon-text";
  setFolderStatusLabelMode: (mode: "icon" | "icon-text") => void;

  /** Named folder filter presets persisted per workspace (never per session). */
  workspaceFilterPresets: Record<string, FilterPreset[]>;
  saveWorkspaceFilterPreset: (workspaceKey: string, preset: FilterPreset) => void;
  deleteWorkspaceFilterPreset: (workspaceKey: string, presetId: string) => void;

  storageHealth: StorageHealth;
  setStoragePersisted: (persisted: boolean | null) => void;
  setQuotaError: (msg: string | null) => void;
  setMigrationNotice: (msg: string | null) => void;
  clearStorageNotices: () => void;

  activeModal: ActiveModal;
  setActiveModal: (m: ActiveModal) => void;
}

export const createSettingsSlice: StateCreator<SettingsSlice, [], [], SettingsSlice> = (set) => ({
  theme: "light",
  toggleTheme: () =>
    set((s) => ({
      theme: s.theme === "dark" ? "light" : "dark",
    })),
  setTheme: (t) => set({ theme: t }),

  fontSize: 14,
  setFontSize: (n) => set({ fontSize: Math.max(8, Math.min(32, n)) }),

  comparisonRules: mergeRules(DEFAULT_RULES),
  setComparisonRules: (r) => set({ comparisonRules: r }),

  workspaceSearchQueries: {},
  setWorkspaceSearchQuery: (workspaceKey, query) =>
    set((s) => {
      const safeText = query.text.slice(0, MAX_PATTERN_LENGTH);
      const next: SearchQuery = { ...query, text: safeText };
      const key = workspaceKey || "__default__";
      const prev = s.workspaceSearchQueries?.[key];
      if (
        prev &&
        prev.text === next.text &&
        prev.regex === next.regex &&
        prev.caseSensitive === next.caseSensitive &&
        prev.wholeWord === next.wholeWord &&
        prev.inSelection === next.inSelection &&
        prev.scope === next.scope &&
        prev.multiline === next.multiline
      ) {
        return {};
      }
      return {
        workspaceSearchQueries: {
          ...(s.workspaceSearchQueries ?? {}),
          [key]: next,
        },
      };
    }),

  textDisplayDefaults: {},
  setTextDisplayDefaults: (patch) =>
    set((s) => ({ textDisplayDefaults: { ...s.textDisplayDefaults, ...patch } })),

  formatColumnLines: {},
  setFormatColumnLine: (formatId, col) =>
    set((s) => ({
      formatColumnLines: { ...s.formatColumnLines, [formatId]: col },
    })),

  archiveOpenSettings: { ...DEFAULT_ARCHIVE_OPEN_SETTINGS },
  setArchiveOpenBehavior: (format, behavior) =>
    set((s) => ({
      archiveOpenSettings: {
        ...DEFAULT_ARCHIVE_OPEN_SETTINGS,
        ...(s.archiveOpenSettings ?? {}),
        [format]: behavior,
      },
    })),

  folderColumnDefaults: undefined,
  setFolderColumnDefaults: (folderColumnDefaults) => set({ folderColumnDefaults }),
  folderDirectoriesFirst: true,
  setFolderDirectoriesFirst: (folderDirectoriesFirst) => set({ folderDirectoriesFirst }),
  folderStatusLabelMode: "icon",
  setFolderStatusLabelMode: (folderStatusLabelMode) => set({ folderStatusLabelMode }),

  workspaceFilterPresets: {},
  saveWorkspaceFilterPreset: (workspaceKey, preset) =>
    set((s) => {
      const key = workspaceKey || "__default__";
      const current = sanitizeFilterPresets(s.workspaceFilterPresets?.[key]);
      const cleaned = sanitizeFilterPresets([preset])[0];
      if (!cleaned) return {};
      const next = [...current.filter((p) => p.id !== cleaned.id), cleaned];
      return {
        workspaceFilterPresets: {
          ...(s.workspaceFilterPresets ?? {}),
          [key]: next,
        },
      };
    }),
  deleteWorkspaceFilterPreset: (workspaceKey, presetId) =>
    set((s) => {
      const key = workspaceKey || "__default__";
      const current = sanitizeFilterPresets(s.workspaceFilterPresets?.[key]);
      return {
        workspaceFilterPresets: {
          ...(s.workspaceFilterPresets ?? {}),
          [key]: current.filter((p) => p.id !== presetId),
        },
      };
    }),

  storageHealth: {
    persisted: null,
    quotaError: null,
    migrationNotice: null,
  },
  setStoragePersisted: (persisted) =>
    set((s) => ({ storageHealth: { ...s.storageHealth, persisted } })),
  setQuotaError: (quotaError) =>
    set((s) => ({ storageHealth: { ...s.storageHealth, quotaError } })),
  setMigrationNotice: (migrationNotice) =>
    set((s) => ({ storageHealth: { ...s.storageHealth, migrationNotice } })),
  clearStorageNotices: () =>
    set((s) => ({
      storageHealth: { ...s.storageHealth, quotaError: null, migrationNotice: null },
    })),

  activeModal: null,
  setActiveModal: (activeModal) => set({ activeModal }),
});
