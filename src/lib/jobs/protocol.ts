import type {
  CompareResult,
  EntryStatus,
  FolderCompareOptions,
  FolderCompareResult,
  FolderEntry,
  MergeResult,
} from "@/types";
import type { ComparisonRules } from "@/lib/compare";
import type { DiffOptions } from "@/lib/diff/strategy";
import type {
  SearchDocuments,
  SearchQuery,
  SearchResult,
  SearchSelections,
} from "@/lib/search/types";
import type { HexDiffOptions, HexDiffResult } from "@/lib/hex/types";
import type { PictureDiffPayload, PictureDiffResult } from "@/lib/picture/types";
import type { ExtractedBlock } from "@/lib/convert/types";
import type { ComparisonDetail, EntrySideInfo, VersionInfo } from "@/lib/folder/criteria";
import type { FilterState, StatusGroup } from "@/lib/folder/filters";
import type {
  CsvParseOptions,
  TableDiffResult,
  TableDocument,
  TableRules,
} from "@/lib/table/types";
import type {
  FolderMergeReportInput,
  FolderReportInput,
  HexReportInput,
  MergeDataReportInput,
  MergeRawReportInput,
  PatchReportInput,
  PictureReportInput,
  ReportDocument,
  ReportFormat,
  ReportOptions,
  SnapshotReportInput,
  TableReportInput,
  TextReportInput,
} from "@/lib/report/pure";

/**
 * Memory warning threshold for single-file transfer to workers.
 * Design A transfers ArrayBuffers from the main thread to the worker: a 100 MB
 * file temporarily uses ~100 MB during read before ownership transfers.
 */
export const MEMORY_WARN_THRESHOLD_BYTES = 50 * 1024 * 1024;

export type JobKind =
  | "text-diff"
  | "merge3"
  | "folder-scan"
  | "folder-filter"
  | "search"
  | "hex-diff"
  | "picture-diff"
  | "extract-text"
  | "table-diff"
  | "report";

export interface TextJobOptions {
  formatId?: string;
  grammarId?: string;
  timeoutMs?: number;
  diffOptions?: Partial<DiffOptions>;
  leftEncoding?: string;
  rightEncoding?: string;
  forceLeftEncoding?: boolean;
  forceRightEncoding?: boolean;
}

export interface ExtractTextPayload {
  /** Raw document bytes (transferable to worker). */
  buffer: ArrayBuffer;
  path: string;
  extractorId?: string;
  size?: number;
  mtimeMs?: number;
  timeoutMs?: number;
}

export interface ExtractTextResult {
  text: string;
  warnings: string[];
  extractorId: string;
  extractorLabel: string;
  metadata?: Record<string, unknown>;
  blocks?: ExtractedBlock[];
}

export interface TextDiffPayload {
  /** Optional raw file bytes (transferable to worker). Preferred for file-backed diffs. */
  leftBuffer?: ArrayBuffer;
  rightBuffer?: ArrayBuffer;
  /** Plain text content when bytes are already decoded in memory. */
  leftText?: string;
  rightText?: string;
  /** Optional source keys (metadata only; workers never access fileStore). */
  leftKey?: string;
  rightKey?: string;
  rules: ComparisonRules;
  options?: TextJobOptions;
}

export interface Merge3Payload {
  baseBuffer?: ArrayBuffer;
  leftBuffer?: ArrayBuffer;
  rightBuffer?: ArrayBuffer;
  baseText?: string;
  leftText?: string;
  rightText?: string;
  baseKey?: string;
  leftKey?: string;
  rightKey?: string;
  rules?: ComparisonRules;
  timeoutMs?: number;
}

export interface FolderFileInput {
  relPath: string;
  size: number;
  lastModified: number;
  kind?: EntrySideInfo["kind"];
  mode?: number;
  uid?: number;
  gid?: number;
  attrs?: number;
  linkTarget?: string;
  crc32?: number;
  version?: VersionInfo | null;
  error?: { code: string; message: string };
  /** Optional raw file bytes (transferable). Omitted when metadata or precomputed status suffices. */
  buffer?: ArrayBuffer;
}

export interface FolderGitIgnoreInput {
  baseDir: string;
  content: string;
}

export interface PrecomputedFolderDetail {
  status: EntryStatus;
  detail?: ComparisonDetail;
  leftCrc32?: number;
  rightCrc32?: number;
  leftVersion?: VersionInfo | null;
  rightVersion?: VersionInfo | null;
  conversionFallback?: string;
}

export interface FolderScanPayload {
  leftFiles: FolderFileInput[];
  rightFiles: FolderFileInput[];
  /** Optional relative directory paths (including empty directories) discovered by providers. */
  leftDirs?: string[];
  rightDirs?: string[];
  leftGitIgnores?: FolderGitIgnoreInput[];
  rightGitIgnores?: FolderGitIgnoreInput[];
  /**
   * Pre-computed verdicts keyed by normalized path (from cache or chunked streaming
   * of multi-megabyte files).
   */
  precomputedStatuses?: Record<string, EntryStatus>;
  /** Full pre-computed comparison detail keyed by normalized path. */
  precomputedDetails?: Record<string, PrecomputedFolderDetail>;
  options: FolderCompareOptions;
}

export interface FolderFilterPayload {
  entries: FolderEntry[];
  filterState: FilterState;
  selectedPaths?: string[];
  excludedPaths?: string[];
  statusFilter?: EntryStatus | null;
  nowMs?: number;
  timeoutMs?: number;
}

export interface SerializedFolderFilterResult {
  matchedPaths: string[];
  ancestorPaths: string[];
  suppressedReasons: Array<[string, string]>;
  filterCounts: Record<string, number>;
  groupCounts: Record<StatusGroup, number>;
  hiddenCount: number;
  hiddenErrorCount: number;
  visibleFileCount: number;
  totalFileCount: number;
  expressionError?: string;
}

export interface SearchJobPayload {
  docs: SearchDocuments;
  query: SearchQuery;
  selections?: SearchSelections;
  maxMatches?: number;
  timeoutMs?: number;
}

export interface HexDiffPayload {
  /** Optional raw file bytes (transferable to worker). */
  leftBuffer?: ArrayBuffer;
  rightBuffer?: ArrayBuffer;
  /** Optional Blob/File reference (structured-cloned without reading full file into RAM). */
  leftBlob?: Blob;
  rightBlob?: Blob;
  /** Optional pending overwrite byte patches `[offset, byteValue][]`. */
  leftPatches?: Array<[number, number]>;
  rightPatches?: Array<[number, number]>;
  options?: Partial<HexDiffOptions>;
  timeoutMs?: number;
}

export interface TableDiffPayload {
  /** Optional raw file bytes (transferable to worker). */
  leftBuffer?: ArrayBuffer;
  rightBuffer?: ArrayBuffer;
  /** Optional Blob/File references for streaming large CSV/TSV files inside the worker. */
  leftBlob?: Blob;
  rightBlob?: Blob;
  /** Optional raw text inputs (small/in-memory strings). */
  leftText?: string;
  rightText?: string;
  /** Optional pre-parsed documents (used for live re-diff after inline edits). */
  leftDoc?: TableDocument;
  rightDoc?: TableDocument;
  leftPath?: string;
  rightPath?: string;
  parseOptions?: Partial<CsvParseOptions>;
  rules?: Partial<TableRules>;
  /** Selected sheet name for XLSX workbooks. */
  leftSheet?: string;
  rightSheet?: string;
  timeoutMs?: number;
}

export type ReportJobSource =
  | { kind: "text"; input: TextReportInput }
  | { kind: "folder"; input: FolderReportInput }
  | { kind: "table"; input: TableReportInput }
  | { kind: "merge"; input: MergeRawReportInput | MergeDataReportInput }
  | { kind: "hex"; input: HexReportInput }
  | { kind: "picture"; input: PictureReportInput }
  | { kind: "patch"; input: PatchReportInput }
  | { kind: "snapshot"; input: SnapshotReportInput }
  | { kind: "folder-merge"; input: FolderMergeReportInput }
  | { kind: "precomputed"; report: ReportDocument };

export interface ReportJobPayload {
  source: ReportJobSource;
  format: ReportFormat;
  options?: Partial<ReportOptions>;
}

export interface ReportJobResult {
  report: ReportDocument;
  rendered: string;
  format: ReportFormat;
  mimeType: string;
  suggestedExtension: string;
  byteLength: number;
}

export interface JobPayloadMap {
  "text-diff": TextDiffPayload;
  merge3: Merge3Payload;
  "folder-scan": FolderScanPayload;
  "folder-filter": FolderFilterPayload;
  search: SearchJobPayload;
  "hex-diff": HexDiffPayload;
  "picture-diff": PictureDiffPayload;
  "extract-text": ExtractTextPayload;
  "table-diff": TableDiffPayload;
  report: ReportJobPayload;
}

export interface JobResultMap {
  "text-diff": CompareResult;
  merge3: MergeResult;
  "folder-scan": FolderCompareResult;
  "folder-filter": SerializedFolderFilterResult;
  search: SearchResult;
  "hex-diff": HexDiffResult;
  "picture-diff": PictureDiffResult;
  "extract-text": ExtractTextResult;
  "table-diff": TableDiffResult;
  report: ReportJobResult;
}

export interface JobRequest<K extends JobKind = JobKind> {
  id: string;
  kind: K;
  /** Monotonic revision for coalescing; newer requests supersede older ones. */
  revision: number;
  payload: JobPayloadMap[K];
  rulesVersion: number;
}

export interface JobProgress {
  done: number;
  total: number;
  phase: string;
  /** Cumulative bytes streamed during scan/comparison (optional). */
  bytesRead?: number;
  /** Current entry path being processed (optional). */
  currentPath?: string;
}

export type JobEvent =
  | { id: string; type: "accepted" }
  | { id: string; type: "progress"; done: number; total: number; phase: string }
  | { id: string; type: "partial"; data: unknown }
  | { id: string; type: "result"; data: unknown; elapsedMs: number }
  | { id: string; type: "error"; error: SerializedError }
  | { id: string; type: "cancelled" };

export type WorkerInMessage =
  | { type: "run"; request: JobRequest }
  | { type: "cancel"; id: string };

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

export class CancelledError extends Error {
  readonly jobId?: string;

  constructor(jobId?: string, message = "Comparison cancelled") {
    super(message);
    this.name = "CancelledError";
    this.jobId = jobId;
  }
}

export class WorkerCrashedError extends Error {
  constructor(message = "Comparison worker stopped unexpectedly") {
    super(message);
    this.name = "WorkerCrashedError";
  }
}

export class UnsupportedJobError extends Error {
  readonly kind: JobKind;

  constructor(kind: JobKind) {
    super(`Job kind "${kind}" is not implemented yet`);
    this.name = "UnsupportedJobError";
    this.kind = kind;
  }
}

export class JobExecutionError extends Error {
  readonly originalName: string;
  readonly remoteStack?: string;

  constructor(serialized: SerializedError) {
    super(serialized.message);
    this.name = serialized.name || "JobExecutionError";
    this.originalName = serialized.name || "Error";
    this.remoteStack = serialized.stack;
  }
}

export class JobTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message?: string) {
    super(
      message ??
        `Operation timed out after ${(timeoutMs / 1000).toFixed(1)}s and was terminated.`
    );
    this.name = "JobTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function isJobTimeoutError(err: unknown): err is JobTimeoutError {
  return (
    err instanceof JobTimeoutError ||
    (typeof err === "object" &&
      err !== null &&
      ((err as { name?: unknown }).name === "JobTimeoutError" ||
        (err as { name?: unknown }).name === "SearchBudgetExceededError"))
  );
}

export function isCancelledError(err: unknown): err is CancelledError {
  return (
    err instanceof CancelledError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "CancelledError")
  );
}

export function isWorkerCrashedError(err: unknown): err is WorkerCrashedError {
  return (
    err instanceof WorkerCrashedError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "WorkerCrashedError")
  );
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) {
    return {
      name: err.name || "Error",
      message: err.message || "Unknown comparison error",
      ...(err.stack ? { stack: err.stack } : {}),
    };
  }
  return {
    name: "Error",
    message: typeof err === "string" ? err : String(err),
  };
}

export function deserializeError(serialized: SerializedError): Error {
  if (serialized.name === "CancelledError") {
    return new CancelledError(undefined, serialized.message);
  }
  if (serialized.name === "WorkerCrashedError") {
    return new WorkerCrashedError(serialized.message);
  }
  if (serialized.name === "JobTimeoutError" || serialized.name === "SearchBudgetExceededError") {
    return new JobTimeoutError(2_000, serialized.message);
  }
  return new JobExecutionError(serialized);
}

/** Collect transferable ArrayBuffers from a JobRequest payload without mutating it. */
export function collectTransferables(request: JobRequest): Transferable[] {
  const out: Transferable[] = [];
  const seen = new Set<ArrayBuffer>();
  const add = (buf?: ArrayBuffer) => {
    if (buf instanceof ArrayBuffer && buf.byteLength > 0 && !seen.has(buf)) {
      seen.add(buf);
      out.push(buf);
    }
  };

  if (request.kind === "text-diff") {
    const p = request.payload as TextDiffPayload;
    add(p.leftBuffer);
    add(p.rightBuffer);
  } else if (request.kind === "merge3") {
    const p = request.payload as Merge3Payload;
    add(p.baseBuffer);
    add(p.leftBuffer);
    add(p.rightBuffer);
  } else if (request.kind === "folder-scan") {
    const p = request.payload as FolderScanPayload;
    for (const f of p.leftFiles) add(f.buffer);
    for (const f of p.rightFiles) add(f.buffer);
  } else if (request.kind === "hex-diff") {
    const p = request.payload as HexDiffPayload;
    add(p.leftBuffer);
    add(p.rightBuffer);
  } else if (request.kind === "picture-diff") {
    const p = request.payload as PictureDiffPayload;
    add(p.left.buffer);
    add(p.right.buffer);
  } else if (request.kind === "extract-text") {
    const p = request.payload as ExtractTextPayload;
    add(p.buffer);
  } else if (request.kind === "table-diff") {
    const p = request.payload as TableDiffPayload;
    add(p.leftBuffer);
    add(p.rightBuffer);
  }
  return out;
}
