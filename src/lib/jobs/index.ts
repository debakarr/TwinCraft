export {
  CancelledError,
  JobExecutionError,
  JobTimeoutError,
  MEMORY_WARN_THRESHOLD_BYTES,
  UnsupportedJobError,
  WorkerCrashedError,
  collectTransferables,
  deserializeError,
  isCancelledError,
  isJobTimeoutError,
  isWorkerCrashedError,
  serializeError,
  type ExtractTextPayload,
  type ExtractTextResult,
  type FolderFileInput,
  type FolderGitIgnoreInput,
  type FolderScanPayload,
  type HexDiffPayload,
  type JobEvent,
  type JobKind,
  type JobPayloadMap,
  type JobProgress,
  type JobRequest,
  type JobResultMap,
  type Merge3Payload,
  type SearchJobPayload,
  type SerializedError,
  type TableDiffPayload,
  type TextDiffPayload,
  type TextJobOptions,
  type WorkerInMessage,
} from "./protocol";

export { hashBytes, hashString } from "./hash";

export {
  ByteLruCache,
  DEFAULT_CACHE_MAX_BYTES,
  buildCacheKey,
  buildRulesCacheKey,
  defaultJobCache,
  estimateObjectBytes,
  type CacheKeyParts,
  type CacheStats,
  type RulesCacheKeyInput,
} from "./cache";

export { PROGRESS_THROTTLE_MS, executeJob, type ExecuteHooks } from "./executor";

export {
  DEBOUNCE_TEXT_MS,
  DEFAULT_TERMINATE_GRACE_MS,
  JobManager,
  MAX_POOL_SIZE,
  createDebouncedJobScheduler,
  defaultPoolSize,
  getJobManager,
  getWorkerPoolStatus,
  runJob,
  runJobInline,
  subscribeJobEvents,
  subscribeWorkerPoolStatus,
  type DebouncedJobScheduler,
  type JobHandle,
  type JobLifecycleEvent,
  type JobManagerOptions,
  type RunJobOptions,
  type WorkerFactory,
  type WorkerLike,
  type WorkerPoolStatus,
} from "./manager";

export {
  extractText,
  startExtractTextJob,
  startFolderScanJob,
  startHexDiffJob,
  startMerge3Job,
  startSearchJob,
  startTableDiffJob,
  startTextCompareJob,
  type ExtractTextJobInput,
  type FolderScanJobInput,
  type HexDiffJobInput,
  type Merge3JobInput,
  type SearchJobInput,
  type TableDiffJobInput,
  type TextCompareJobInput,
  type TextCompareJobOutput,
} from "./compareJobs";

export {
  PROGRESS_VISIBLE_DELAY_MS,
  useJobRunner,
  useWorkerPoolStatus,
  type JobRunnerState,
} from "./useJobRunner";

export {
  startSnapshotCaptureJob,
  startSnapshotVerifyJob,
  type SnapshotCaptureBlobJobOutput,
  type SnapshotCaptureJobInput,
  type SnapshotCaptureJobResult,
  type SnapshotVerifyJobInput,
} from "@/lib/snapshot/jobs";
