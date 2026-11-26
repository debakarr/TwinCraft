import "./messages";

export {
  asCommandId,
  type CommandAuditEvent,
  type CommandCategory,
  type CommandContext,
  type CommandDefinition,
  type CommandHandlerBinding,
  type CommandId,
  type CommandMutation,
  type CommandPlatform,
  type CommandResult,
  type CommandView,
  type ContextMenuContribution,
  type ContextMenuSurface,
  type ElectronMenuRole,
  type FocusedPane,
  type KeyChord,
  type KeybindingConflict,
  type KeybindingOverrideMap,
  type KeybindingWhen,
  type KeyboardEventLike,
  type MatchRange,
  type MenuBarModel,
  type MenuBarSectionId,
  type MenuContribution,
  type MenuItemModel,
  type MenuSectionModel,
  type PaletteItem,
  type ToolbarItem,
  type ToolbarLayout,
  type ToolbarLayoutOverride,
} from "./types";

export {
  tc,
  setCommandTranslator,
  getCommandTranslator,
  registerDefaultCommandMessages,
  type CommandTranslator,
} from "./i18n";

export { DEFAULT_COMMAND_MESSAGES } from "./messages";

export {
  codeToCanonicalKey,
  parseChord,
  serializeChord,
  normalizeChord,
  eventToCanonicalChord,
  formatChordForDisplay,
  formatChordForScreenReader,
  formatChordForElectronAccelerator,
  matchesKeyEvent,
  isReservedShortcut,
  matchesWhen,
  whenScopesOverlap,
  whenSpecificity,
  resolveCommandKeybindings,
  detectKeybindingConflicts,
  checkShortcutCandidate,
  resolveKeybindingDispatch,
  type ReservedShortcutCheck,
  type ShortcutCandidateCheck,
  type KeybindingDispatchOptions,
} from "./keybindings";

export {
  CommandRegistry,
  commandRegistry,
  type CommandListFilter,
  type CommandRegistryOptions,
} from "./registry";

export {
  buildMenuModel,
  type DynamicMenuData,
  type DynamicMenuSession,
  type DynamicMenuTab,
} from "./menus";

export {
  DEFAULT_TOOLBAR_LAYOUTS,
  parseToolbarOverrides,
  serializeToolbarOverrides,
  resolveToolbarItems,
  type ResolvedToolbarItem,
} from "./toolbars";

export {
  fuzzyMatch,
  searchCommands,
  type FuzzyMatchResult,
  type SearchCommandsOptions,
} from "./palette";

export {
  buildContextMenuModel,
  type ContextMenuItemModel,
} from "./contextMenu";

export {
  requestConfirmation,
  setConfirmHandler,
  getConfirmHandler,
  type ConfirmHandler,
  type ConfirmRequest,
} from "./confirmService";

export {
  SHORTCUT_SETTING_TO_COMMAND_ID,
  COMMAND_ID_TO_SHORTCUT_SETTING,
  parseKeybindingOverridesJson,
  serializeKeybindingOverridesJson,
  buildKeybindingOverrideMapFromSettings,
  createSettingsCommandDefinitions,
} from "./settingsBridge";

export {
  createBuiltinCommandDefinitions,
  ensureBuiltinCommandsRegistered,
  setBuiltinSettingsHandlersGetter,
} from "./builtinCommands";
