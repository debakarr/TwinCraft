import { useEffect } from "react";
import { asCommandId, commandRegistry } from "@/lib/commands";
import { ensureAppCommandsWired } from "@/stores/commandStore";
import { useFormatManagerStore } from "@/stores/formatManagerStore";

function registerFormatCommands(): () => void {
  ensureAppCommandsWired();
  const id = asCommandId("formats.manage");
  if (commandRegistry.get(id)) return () => {};
  return commandRegistry.register({
    id,
    titleKey: "commands.formats.manage.title",
    descriptionKey: "commands.formats.manage.description",
    category: "tools",
    icon: "FileCog",
    keywords: ["format", "formats", "rules", "detection", "extension", "grammar", "mask"],
    menu: { menuId: "actions", group: "9-automation", order: 95 },
    mutates: "none",
    run: () => useFormatManagerStore.getState().openManager(),
  });
}

/** Registers the File Formats manager command (palette and menu) (#38). */
export function useFormatEntryPoints(): void {
  useEffect(() => registerFormatCommands(), []);
}
