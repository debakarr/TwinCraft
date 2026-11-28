/**
 * Public barrel export for TwinCraft folder snapshots (`@/lib/snapshot`, issue #24).
 */
export { Sha256, sha256Hex } from "./sha256";

export {
  DEFAULT_SNAPSHOT_LIMITS,
  SNAPSHOT_FILE_EXTENSION,
  SNAPSHOT_FORMAT_ID,
  SNAPSHOT_FORMAT_VERSION,
  SnapshotError,
  compareUtf8ByteOrder,
  defaultSnapshotFilename,
  isSnapshotError,
  mergeSnapshotLimits,
  parseSnapshotBodyLine,
  parseSnapshotHeaderLine,
  serializeSnapshotEntry,
  serializeSnapshotFooter,
  serializeSnapshotHeader,
  validateSnapshotPath,
  type SnapshotAnnotations,
  type SnapshotCaptureFlags,
  type SnapshotEntry,
  type SnapshotEntryError,
  type SnapshotEntryKind,
  type SnapshotErrorCode,
  type SnapshotFooter,
  type SnapshotHeader,
  type SnapshotLimits,
} from "./format";

export {
  captureSnapshot,
  captureSnapshotBlob,
  saveSnapshotToPath,
  streamSortedTreeEntries,
  type CaptureProgressInfo,
  type CaptureSnapshotOptions,
  type CaptureSummary,
  type SaveSnapshotOptions,
  type SaveSnapshotResult,
  type SortedWalkEntry,
  type SortedWalkOptions,
} from "./capture";

export {
  openSnapshot,
  openSnapshotFromPath,
  type OpenSnapshotOptions,
  type SnapshotByteSource,
  type SnapshotReader,
} from "./reader";

export {
  DEFAULT_SNAPSHOT_CRITERIA,
  compareSnapshotWithLive,
  verifySnapshot,
  type SnapshotCompareOptions,
  type SnapshotCompareProgress,
  type SnapshotCompareResult,
  type SnapshotCompareSummary,
  type SnapshotDiffEntry,
  type SnapshotDiffStatus,
  type VerifySnapshotOptions,
  type VerifySnapshotResult,
} from "./compare";

export {
  SnapshotProvider,
  buildSnapshotRootPath,
  isSnapshotPath,
  parseSnapshotPath,
  registerSnapshotProvider,
  snapshotFsProvider,
  type ParsedSnapshotPath,
} from "./provider";

export {
  startSnapshotCaptureJob,
  startSnapshotVerifyJob,
  type SnapshotCaptureBlobJobOutput,
  type SnapshotCaptureJobInput,
  type SnapshotCaptureJobResult,
  type SnapshotVerifyJobInput,
} from "./jobs";
