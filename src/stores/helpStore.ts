import { create } from "zustand";

interface HelpState {
  helpOpen: boolean;
  /** Topic id to show; unknown ids fall back to the index in the viewer. */
  helpTopicId: string | null;
  shortcutsOpen: boolean;
  aboutOpen: boolean;
  openHelp: (topicId?: string | null) => void;
  closeHelp: () => void;
  openShortcuts: () => void;
  closeShortcuts: () => void;
  openAbout: () => void;
  closeAbout: () => void;
}

export const useHelpStore = create<HelpState>()((set) => ({
  helpOpen: false,
  helpTopicId: null,
  shortcutsOpen: false,
  aboutOpen: false,
  openHelp: (topicId = null) => set({ helpOpen: true, helpTopicId: topicId }),
  closeHelp: () => set({ helpOpen: false }),
  openShortcuts: () => set({ shortcutsOpen: true }),
  closeShortcuts: () => set({ shortcutsOpen: false }),
  openAbout: () => set({ aboutOpen: true }),
  closeAbout: () => set({ aboutOpen: false }),
}));
