/**
 * Public exports for the pure, worker-safe folder comparison criteria engine (issue #18).
 */
export {
  DEFAULT_ATTRIBUTE_TEST,
  DEFAULT_AUTO_BINARY_MAX_BYTES,
  DEFAULT_COMPARE_CONCURRENCY,
  DEFAULT_FOLDER_CRITERIA,
  DEFAULT_TIMESTAMP_TEST,
  DEFAULT_TIMESTAMP_TOLERANCE_MS,
  DEFAULT_VERSION_FIELDS,
  DEFAULT_WINDOWS_ATTR_MASK,
  cloneFolderCriteria,
  hashFolderCriteria,
  isProtectedOsFile,
  mergeFolderCriteria,
  resolveFolderCriteria,
  sanitizeFolderCriteria,
  type AttributeTest,
  type ComparisonDetail,
  type ContentTest,
  type EntrySideInfo,
  type FolderCriteria,
  type PartialFolderCriteria,
  type TimestampTest,
  type VersionInfo,
} from "./criteria";

export { Crc32, crc32Bytes, crc32Stream, formatCrc32, type Crc32StreamOptions } from "./crc32";

export {
  compareTimestamps,
  getTimezoneOffsetMs,
  toWallClockMs,
  type TimestampCompareResult,
} from "./timestamp";

export {
  compareAttributes,
  formatUnixMode,
  type AttributeCompareOutcome,
} from "./attributes";

export {
  BUILTIN_VERSION_EXTRACTORS,
  compareVersionInfo,
  extractVersionInfo,
  parseVsVersionInfo,
  peVersionExtractor,
  plistVersionExtractor,
  type VersionCompareOutcome,
  type VersionExtractor,
} from "./version";

export {
  MAX_SYMLINK_DEPTH,
  isTargetWithinRoot,
  resolveSymlinkForWalk,
  type SymlinkResolution,
} from "./symlinks";

export {
  DEFAULT_FOLDER_CACHE_MAX_ENTRIES,
  FolderCriteriaCache,
  FolderWatchTracker,
  defaultFolderCriteriaCache,
  type CachedPairVerdict,
  type FolderCacheStats,
} from "./cache";

export {
  FORMAT_SAMPLE_BYTES,
  aggregateFolderChildren,
  buildEntrySideInfo,
  combineVerdict,
  compareContentFromBuffers,
  compareContentFromProviders,
  evaluateQuickTest,
  folderStatusFrom,
  makeErrorOutcome,
  recordLeafStat,
  resolveEffectiveContentMethod,
  shouldRunContentTest,
  walkProviderSide,
  type ContentTestOutcome,
  type FolderAggregation,
  type PairCompareOutcome,
  type QuickTestOutcome,
  type WalkedEntry,
  type WalkedProviderTree,
} from "./engine";

export {
  STATUS_REGISTRY,
  STATUS_REGISTRY_MAP,
  computeFolderRollup,
  countEntryStatuses,
  formatStatusTooltip,
  fromStatusKind,
  getContentMethodBadge,
  getEntryStatusInfo,
  getStatusDefinition,
  isValidEntryStatus,
  summarizeFolderChanges,
  toStatusKind,
  type ChangeSummary,
  type ContentMethodBadge,
  type EntryStatusInfo,
  type EntryStatusKind,
  type StatusIconId,
  type StatusRegistryEntry,
} from "./status";

export {
  ALL_COLUMN_IDS,
  COLUMN_DEFINITIONS,
  COLUMN_DEFINITION_MAP,
  DEFAULT_COLUMN_STATES,
  MISSING_VALUE_PLACEHOLDER,
  computeAutoFitColumnWidth,
  createDefaultColumnStates,
  detectSupportedColumnRequirements,
  extractExtension,
  formatVersionSummary,
  formatWindowsAttrs,
  isColumnSupported,
  isEntryPresentOnSide,
  isValidColumnId,
  moveColumnByOffset,
  reorderColumns,
  resizeColumn,
  resolveVisibleColumns,
  sanitizeColumnStates,
  toggleColumnVisibility,
  type ColumnCapabilityContext,
  type ColumnDefinition,
  type ColumnId,
  type ColumnRequirement,
  type ColumnState,
  type ResolvedColumn,
} from "./columns";

export {
  DEFAULT_FOLDER_SORT_STATE,
  DEFAULT_SORT_KEY,
  compareFolderEntries,
  createFolderCollator,
  cycleSortState,
  sanitizeFolderSortState,
  sortFolderEntriesAsync,
  sortFolderEntriesImmutable,
  type FolderSortState,
  type SortDirection,
  type SortKeySpec,
} from "./sort";

export {
  applyExpansionDelta,
  buildFolderTreeIndex,
  collectAncestorPaths,
  entryMatchesTreeFilter,
  flattenVisibleRows,
  getVisibleSortedChildren,
  pruneExpandedPaths,
  type FolderFlatRow,
  type FolderTreeFilter,
  type FolderTreeIndex,
} from "./treeView";

export {
  DEFAULT_LOG_CAPACITY,
  FolderLogBuffer,
  buildScanLogEntries,
  formatLogAsJson,
  formatLogAsText,
  formatLogTimestamp,
  type LogEntry,
  type LogFilter,
  type LogLevel,
  type LogScope,
} from "./log";

export {
  DIVERGE_TEMP_PREFIX,
  DIVERGE_TRASH_DIR,
  PERMANENT_DELETE_TYPED_THRESHOLD,
  assertWithinRoots,
  computeDuplicatePath,
  executeOperations,
  findContainingRoot,
  isSelfOrDescendant,
  planOperations,
  resolveActualPath,
  undoJournalBatch,
  validateEntryName,
  type BatchExecutionResult,
  type BatchProgress,
  type ConflictResolution,
  type ExecuteOperationsOptions,
  type FolderOperation,
  type OperationConflict,
  type OperationPlan,
  type OperationResult,
  type OverwritePolicy,
  type PlanOperationsContext,
} from "./operations";

export {
  DEFAULT_MAX_ENTRIES_PER_BATCH,
  DEFAULT_MAX_JOURNAL_BATCHES,
  UndoJournal,
  type JournalBatch,
  type JournalEntry,
  type SerializedUndoJournal,
  type UndoBatchOutcome,
  type UndoContext,
} from "./undoJournal";

export {
  collectAffectedRelativePaths,
  findFolderEntry,
  patchFolderTree,
  refreshRelativePathInResult,
} from "./treePatch";
