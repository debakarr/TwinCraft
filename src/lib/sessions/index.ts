export type {
  ClosedTabEntry,
  ExportedSessionsPayload,
  ImportSessionsResult,
  PendingDirtyClose,
  PersistedStateV2,
  PersistedStateV4,
  SessionFolder,
  SessionRecord,
  StorageHealth,
  TabState,
  ThemePreference,
  Workspace,
} from "./types";

export { assertSessionUnlocked, LOCKED_TOOLTIP, SessionLockedError } from "./lock";

export {
  deriveSessionName,
  exportSessionsPayload,
  isAllowedImportPath,
  isStrictlySerializable,
  sanitizeViewState,
  searchSessions,
  sessionDeadInputNames,
  sessionInputsAlive,
  validateImportPayload,
} from "./sanitize";

export {
  APP_STORE_VERSION,
  BACKUP_KEY,
  cleanDefaultPersistedState,
  EMPTY_NAVIGATION,
  hydrateDescriptorFormat,
  legacyFrameToDescriptor,
  migrateAppState,
  migrateV1ToV2,
  safeMigrateAppState,
  STORAGE_KEY,
} from "./migrate";

export { importLegacyAppStorage, LEGACY_BACKUP_KEY, LEGACY_STORAGE_KEY } from "./legacyStorage";

export {
  createDebouncedStorage,
  createSessionBroadcast,
  getRawStorage,
  isQuotaExceededError,
  PERSIST_DEBOUNCE_MS,
  requestPersistentStorage,
  stripLargeViewStates,
} from "./persistence";

export { getTabSaveHandler, registerTabSaveHandler } from "./dirtySave";
