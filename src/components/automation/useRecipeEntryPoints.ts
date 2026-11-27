import { useEffect } from "react";
import { asCommandId, commandRegistry } from "@/lib/commands";
import { useAutomationStore } from "@/stores/automationStore";
import { ensureAppCommandsWired } from "@/stores/commandStore";
import { useSettingsStore } from "@/stores/settingsStore";

function registerRecipeCommands(): () => void {
  ensureAppCommandsWired();
  const id = asCommandId("automation.recipes");
  if (commandRegistry.get(id)) return () => {};
  return commandRegistry.register({
    id,
    titleKey: "commands.automation.recipes.title",
    descriptionKey: "commands.automation.recipes.description",
    category: "tools",
    icon: "Play",
    keywords: ["recipe", "automation", "pipeline", "workflow", "batch", "json", "sync"],
    menu: { menuId: "actions", group: "9-automation", order: 90 },
    mutates: "none",
    run: () => {
      if (useSettingsStore.getState().dialogOpen) return;
      useAutomationStore.getState().openRecipesModal();
    },
  });
}

/**
 * Registers the Automation Recipes command palette & menu entry point (#27).
 */
export function useRecipeEntryPoints(): void {
  useEffect(() => {
    return registerRecipeCommands();
  }, []);
}
