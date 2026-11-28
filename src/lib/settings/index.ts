import "./messages";

export {
  t,
  setSettingsTranslator,
  getSettingsTranslator,
  registerDefaultSettingsMessages,
  formatMessageTemplate,
  type SettingsTranslator,
} from "./i18n";

export {
  EXPORT_GROUPS,
  SETTINGS_CATEGORIES,
  isValidCategoryId,
  SettingsValidationError,
  SettingsScopeError,
  cloneSettingValue,
  settingValuesEqual,
  validateKeybindingChord,
  validateSettingValue,
  createSettingsRegistry,
  type SettingScope,
  type SettingKind,
  type ExportGroup,
  type SettingsCategoryId,
  type SettingsCategoryDefinition,
  type SettingOption,
  type FontSettingValue,
  type SettingConstraints,
  type SettingDefinition,
  type SettingsRegistry,
} from "./schema";

export {
  BUILTIN_SETTINGS,
  settingsRegistry,
  type AppThemeSetting,
  type DensitySetting,
  type ReducedMotionSetting,
  type FocusRingSetting,
  type FolderCriteriaSetting,
  type FolderStatusStyleSetting,
} from "./definitions";

export { DEFAULT_SETTINGS_MESSAGES } from "./messages";

export {
  resolveSetting,
  resolveSettingWithSource,
  resolveAll,
  type SettingSource,
  type SettingsSnapshot,
  type ResolvedSetting,
} from "./resolve";

export {
  searchSettings,
  type MatchSpan,
  type SettingSearchHit,
} from "./search";

export {
  SETTINGS_VERSION,
  SETTINGS_STORAGE_KEY,
  SETTINGS_BACKUP_KEY,
  createEmptyPersistedSettings,
  migrateSettings,
  safeMigrateSettings,
  type PersistedSettingsV1,
  type MigrationWarning,
  type SettingsMigrationResult,
} from "./migrate";

export {
  exportSettingsPackage,
  previewSettingsImport,
  type SettingsPackage,
  type SettingsPackageGroupPayload,
  type ImportIssue,
  type ImportChangeItem,
  type ImportPreview,
  type ImportReport,
  type PreviewImportOptions,
} from "./package";

export {
  SETTINGS_URL_SCHEME,
  SETTINGS_URL_ACTION,
  parseSettingsDeepLink,
  parseLocationSettingsLink,
  serializeSettingsDeepLink,
  type SettingsDeepLinkResult,
} from "./deepLink";

export { contrastRatio } from "./contrast";

export {
  SETTINGS_COMMAND_DESCRIPTORS,
  executeSettingsCommand,
  type SettingsCommandDescriptor,
  type SettingsCommandHandlers,
} from "./commands";
