import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Theme, Session, ComparisonType } from "@/types";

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
  openComparison: (type: ComparisonType, params: { left: string; right: string; base?: string }) => void;
  closeComparison: () => void;

  fontSize: number;
  setFontSize: (n: number) => void;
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
      openComparison: (type, params) =>
        set({ activeComparison: type, activeParams: params }),
      closeComparison: () => set({ activeComparison: null, activeParams: null }),

      fontSize: 14,
      setFontSize: (n) => set({ fontSize: Math.max(8, Math.min(32, n)) }),
    }),
    {
      name: "beyond-compare-store",
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ theme: s.theme, sessions: s.sessions, fontSize: s.fontSize }),
    }
  )
);
