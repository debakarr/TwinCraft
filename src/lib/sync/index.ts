/**
 * Public exports for folder synchronization planning, execution, verification,
 * and reporting (issue #22).
 */
export type {
  BaseSnapshotEntryMeta,
  BuildSyncPlanOptions,
  SyncAction,
  SyncExecutionProgress,
  SyncExecutionResult,
  SyncItem,
  SyncItemExecutionResult,
  SyncPlan,
  SyncPreset,
  SyncPresetMeta,
  SyncRunOptions,
  SyncVerificationMismatch,
  SyncVerificationResult,
} from "./types";

export {
  ALL_SYNC_ACTIONS,
  ALL_SYNC_PRESETS,
  applyOverrideForStatus,
  buildSyncPlan,
  computeSyncInputHash,
  emptyActionCounts,
  getValidSyncActions,
  isCopyAction,
  isDeleteAction,
  isMkdirAction,
  resolveItemKind,
} from "./plan";

export {
  SyncStalePlanError,
  executeSyncPlan,
  verifySyncItems,
} from "./execute";

export {
  buildSyncReportData,
  renderSyncReport,
  type SyncReportData,
  type SyncReportFormat,
  type SyncReportItem,
} from "./report";
