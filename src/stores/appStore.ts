import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type {
  Theme,
  Session,
  ComparisonType,
  FolderDisplayFilter,
  FolderCompareOptions,
  FolderCompareResult,
} from "@/types";
import { defaultFolderOptions } from "@/lib/folderOps";

interface FolderCache {
  key: string;
  result: FolderCompareResult;
}

interface AppState {
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (t: Theme) => void;

  sessions: Session[];
  addSession: (s: Session) => void;
  removeSession: (id: string) => void;
  updateSession: (id: string, patch: Partial<Session>) => void;

  activeComparison: ComparisonType | null;
  activeParams: { left: string; right: string; base?: string } | null;
  comparisonStack: Array<{ type: ComparisonType; params: { left: string; right: string; base?: string } }>;
  openComparison: (type: ComparisonType, params: { left: string; right: string; base?: string }) => void;
  closeComparison: () => void;
  goBack: () => void;

  fontSize: number;
  setFontSize: (n: number) => void;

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
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      theme: "light",
      toggleTheme: () => set((s) => ({ theme: s.theme === "light" ? "dark" : "light" })),
      setTheme: (t) => set({ theme: t }),

      sessions: [],
      addSession: (s) => set((state) => ({ sessions: [s, ...state.sessions].slice(0, 100) })),
      removeSession: (id) => set((state) => ({ sessions: state.sessions.filter((s) => s.id !== id) })),
      updateSession: (id, patch) =>
        set((state) => ({
          sessions: state.sessions.map((s) => (s.id === id ? { ...s, ...patch, modified: Date.now() } : s)),
        })),

      activeComparison: null,
      activeParams: null,
      comparisonStack: [],
      openComparison: (type, params) =>
        set((state) => ({
          comparisonStack:
            state.activeComparison && state.activeParams
              ? [...state.comparisonStack, { type: state.activeComparison, params: state.activeParams }]
              : state.comparisonStack,
          activeComparison: type,
          activeParams: params,
        })),
      closeComparison: () => set({ activeComparison: null, activeParams: null, comparisonStack: [] }),
      goBack: () =>
        set((state) => {
          if (state.comparisonStack.length === 0) {
            return { activeComparison: null, activeParams: null } as Partial<AppState>;
          }
          const prev = state.comparisonStack[state.comparisonStack.length - 1];
          return {
            activeComparison: prev.type,
            activeParams: prev.params,
            comparisonStack: state.comparisonStack.slice(0, -1),
          } as Partial<AppState>;
        }),

      fontSize: 14,
      setFontSize: (n) => set({ fontSize: Math.max(8, Math.min(32, n)) }),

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
    }),
    {
      name: "beyond-compare-store",
      storage: createJSONStorage(() => localStorage),
      // Routing (active view + Back stack) is persisted alongside the
      // session list so a page reload restores the working comparison.
      // This pairs with the IndexedDB-backed fileStore: the mem:// keys in
      // these params are rehydrated on boot (see main.tsx). If a key still
      // can't be resolved, the views show a "pick again" recovery banner
      // instead of a dead error.
      partialize: (s) => ({
        theme: s.theme,
        sessions: s.sessions,
        fontSize: s.fontSize,
        activeComparison: s.activeComparison,
        activeParams: s.activeParams,
        comparisonStack: s.comparisonStack,
      }),
    }
  )
);
