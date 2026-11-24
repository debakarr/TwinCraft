import type { StateCreator } from "zustand";
import { DEFAULT_RULES, mergeRules, type ComparisonRules } from "@/lib/compare";
import type { StorageHealth, ThemePreference } from "@/lib/sessions";

export type ActiveModal = "sessions" | "workspaces" | null;

export interface SettingsSlice {
  theme: ThemePreference;
  toggleTheme: () => void;
  setTheme: (t: ThemePreference) => void;

  fontSize: number;
  setFontSize: (n: number) => void;

  comparisonRules: ComparisonRules;
  setComparisonRules: (r: ComparisonRules) => void;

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
