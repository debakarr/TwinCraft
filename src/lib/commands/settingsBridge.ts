import {
  executeSettingsCommand,
  SETTINGS_COMMAND_DESCRIPTORS,
  validateKeybindingChord,
  type SettingsCommandHandlers,
} from "@/lib/settings";
import { requestConfirmation } from "./confirmService";
import { tc } from "./i18n";
import {
  asCommandId,
  type CommandDefinition,
  type KeybindingOverrideMap,
} from "./types";

/**
 * Bidirectional mapping between #30 individual shortcut settings and #31 CommandIds.
 */
export const SHORTCUT_SETTING_TO_COMMAND_ID: Readonly<Record<string, string>> = {
  "commands.shortcutCommandPalette": "palette.open",
  "commands.shortcutOpenSettings": "settings.open",
  "commands.shortcutFind": "search.find",
  "commands.shortcutGoTo": "search.goto",
  "commands.shortcutNextDiff": "compare.nextDiff",
  "commands.shortcutPrevDiff": "compare.prevDiff",
};

export const COMMAND_ID_TO_SHORTCUT_SETTING: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SHORTCUT_SETTING_TO_COMMAND_ID).map(([settingId, cmdId]) => [cmdId, settingId])
);

const SAFE_COMMAND_ID_RE = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9_-]+)+$/;

/**
 * Parse the JSON-serialized keybinding overrides stored in `commands.keybindingOverrides`.
 * Rejects invalid command ids, path-like strings, and invalid key chords.
 */
export function parseKeybindingOverridesJson(raw: unknown): KeybindingOverrideMap {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: KeybindingOverrideMap = {};
    for (const [id, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
      if (!SAFE_COMMAND_ID_RE.test(id)) continue;
      if (val === null || val === "") {
        out[id] = null;
      } else if (typeof val === "string" && validateKeybindingChord(val.trim())) {
        out[id] = val.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeKeybindingOverridesJson(map: KeybindingOverrideMap): string {
  const clean: Record<string, string | null> = {};
  for (const key of Object.keys(map).sort()) {
    if (!SAFE_COMMAND_ID_RE.test(key)) continue;
    const val = map[key];
    if (val === null || val === "") {
      clean[key] = null;
    } else if (typeof val === "string" && validateKeybindingChord(val.trim())) {
      clean[key] = val.trim();
    }
  }
  return JSON.stringify(clean);
}

/**
 * Merge persisted #30 settings (`commands.keybindingOverrides` + individual
 * `commands.shortcut*` settings) into a single `KeybindingOverrideMap`.
 */
export function buildKeybindingOverrideMapFromSettings(
  getSetting: <T = unknown>(id: string) => T,
  getDefault?: (id: string) => unknown
): KeybindingOverrideMap {
  let base: KeybindingOverrideMap = {};
  try {
    const rawJson = getSetting<string>("commands.keybindingOverrides");
    base = parseKeybindingOverridesJson(rawJson);
  } catch {
    base = {};
  }

  for (const [settingId, commandId] of Object.entries(SHORTCUT_SETTING_TO_COMMAND_ID)) {
    try {
      const val = getSetting<string>(settingId);
      const defVal = getDefault ? getDefault(settingId) : undefined;
      if (typeof val === "string") {
        // Only treat as an explicit override if it differs from default OR already present in base
        if (defVal === undefined || val !== defVal) {
          base[commandId] = val === "" ? null : val;
        }
      }
    } catch {
      // Setting not registered in custom test registries
    }
  }

  return base;
}

/**
 * Consume #30's `SETTINGS_COMMAND_DESCRIPTORS` extension point and turn them into
 * full #31 `CommandDefinition` entries.
 */
export function createSettingsCommandDefinitions(
  getHandlers: () => SettingsCommandHandlers
): CommandDefinition[] {
  return SETTINGS_COMMAND_DESCRIPTORS.map((desc): CommandDefinition => {
    const isReset = desc.id === "settings.resetAll";
    const isOpen = desc.id === "settings.open";
    return {
      id: asCommandId(desc.id),
      titleKey: isOpen
        ? "commands.settings.open.title"
        : desc.id === "settings.openAppearance"
          ? "commands.settings.openAppearance.title"
          : "commands.settings.resetAll.title",
      descriptionKey: isOpen
        ? "commands.settings.open.description"
        : desc.id === "settings.openAppearance"
          ? "commands.settings.openAppearance.description"
          : "commands.settings.resetAll.description",
      category: "tools",
      icon: isReset ? "RotateCcw" : desc.section === "appearance" ? "Palette" : "Settings",
      keywords: [desc.labelKey, "preferences", "options", ...(desc.section ? [desc.section] : [])],
      shortcutSettingId: desc.defaultShortcutSettingId,
      defaultKeybindings: isOpen
        ? { mac: ["Mod+,", "Ctrl+,"], default: ["Mod+,"] }
        : undefined,
      allowInTextInput: isOpen,
      allowRepeat: false,
      mutates: isReset ? "session" : "none",
      confirm: isReset
        ? () =>
            requestConfirmation({
              title: tc("commands.settings.resetAll.confirmTitle", "Reset all settings?"),
              message: tc(
                "commands.settings.resetAll.confirmMessage",
                "This resets all preferences and shortcuts to their defaults. A backup is saved automatically."
              ),
              confirmLabel: tc("commands.confirm.ok", "Confirm"),
              cancelLabel: tc("commands.confirm.cancel", "Cancel"),
              destructive: true,
            })
        : undefined,
      run: () => {
        executeSettingsCommand(desc.id, getHandlers());
      },
    };
  });
}
