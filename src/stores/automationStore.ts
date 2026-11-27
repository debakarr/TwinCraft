import { create } from "zustand";

export const DEFAULT_STARTER_RECIPE = JSON.stringify(
  {
    version: 1,
    name: "compare-filter-copy-report",
    description: "Compare two folders, filter differences, dry-run copy, and render a report",
    defaults: {
      left: "./left",
      right: "./right",
    },
    onError: "stop",
    steps: [
      {
        id: "scan",
        action: "compare",
        content: "auto",
      },
      {
        id: "changed",
        action: "filter",
        from: "scan",
        status: ["different", "left-only", "right-newer"],
      },
      {
        id: "copy",
        action: "copy",
        from: "changed",
        direction: "left-to-right",
        overwrite: "if-newer",
        dryRun: true,
      },
      {
        id: "report",
        action: "report",
        from: "changed",
        format: "md",
        include: "differences",
      },
    ],
  },
  null,
  2
);

interface AutomationStoreState {
  recipesOpen: boolean;
  recipeText: string;
  openRecipesModal: (initialText?: string) => void;
  closeRecipesModal: () => void;
  setRecipeText: (text: string) => void;
}

export const useAutomationStore = create<AutomationStoreState>()((set) => ({
  recipesOpen: false,
  recipeText: DEFAULT_STARTER_RECIPE,
  openRecipesModal: (initialText) =>
    set((s) => ({
      recipesOpen: true,
      recipeText: initialText !== undefined ? initialText : s.recipeText,
    })),
  closeRecipesModal: () => set({ recipesOpen: false }),
  setRecipeText: (recipeText) => set({ recipeText }),
}));
