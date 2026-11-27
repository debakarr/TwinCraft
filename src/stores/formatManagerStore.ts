import { create } from "zustand";

interface FormatManagerState {
  open: boolean;
  openManager: () => void;
  closeManager: () => void;
}

export const useFormatManagerStore = create<FormatManagerState>()((set) => ({
  open: false,
  openManager: () => set({ open: true }),
  closeManager: () => set({ open: false }),
}));
