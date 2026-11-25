import type { SettingsCategoryId } from "./schema";

/**
 * Extension point for the Application Command System (#31).
 *
 * Declares typed settings commands without implementing #31 itself so the
 * command palette and menus can register them directly once #31 lands.
 */
export interface SettingsCommandDescriptor {
  id: "settings.open" | "settings.openAppearance" | "settings.resetAll";
  labelKey: string;
  section?: SettingsCategoryId;
  defaultShortcutSettingId?: string;
}

export const SETTINGS_COMMAND_DESCRIPTORS: readonly SettingsCommandDescriptor[] = [
  {
    id: "settings.open",
    labelKey: "settings.ui.title",
    defaultShortcutSettingId: "commands.shortcutOpenSettings",
  },
  {
    id: "settings.openAppearance",
    labelKey: "settings.category.appearance.label",
    section: "appearance",
  },
  {
    id: "settings.resetAll",
    labelKey: "settings.ui.resetAll",
  },
] as const;

export interface SettingsCommandHandlers {
  openSettings: (opts?: { section?: SettingsCategoryId }) => void;
  resetAll: () => void;
}

export function executeSettingsCommand(
  id: SettingsCommandDescriptor["id"],
  handlers: SettingsCommandHandlers
): void {
  switch (id) {
    case "settings.open":
      handlers.openSettings();
      return;
    case "settings.openAppearance":
      handlers.openSettings({ section: "appearance" });
      return;
    case "settings.resetAll":
      handlers.resetAll();
      return;
  }
}
