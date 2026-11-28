import { create } from "zustand";

/** The item chosen with "Select for Compare", waiting for a partner. Session-only: never persisted. */
export interface CompareMark {
  /** Provider-qualified path of the marked file or folder. */
  path: string;
  name: string;
  isDirectory: boolean;
}

interface CompareMarkState {
  mark: CompareMark | null;
  setMark(mark: CompareMark | null): void;
}

export const useCompareMarkStore = create<CompareMarkState>((set) => ({
  mark: null,
  setMark: (mark) => set({ mark }),
}));
