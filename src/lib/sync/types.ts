/**
 * Pure types for folder synchronization plans, per-item overrides,
 * execution progress/results, verification, and reports (issue #22).
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import type { FolderCriteria } from "@/lib/folder/criteria";
import type { EntryStatusKind } from "@/lib/folder/status";
import type { UndoJournal } from "@/lib/folder/undoJournal";
import type { FsPath, ProviderRegistry } from "@/lib/fs/types";
import type { EntryStatus, FolderCompareResult } from "@/types";

export type SyncPreset =
  | "update-left"
  | "update-right"
  | "update-both"
  | "mirror-left"
  | "mirror-right";

export type SyncAction =
  | "leave"
  | "copy-lr"
  | "copy-rl"
  | "delete-left"
  | "delete-right"
  | "mkdir-left"
  | "mkdir-right";

export interface SyncPresetMeta {
  id: SyncPreset;
  label: string;
  shortLabel: string;
  description: string;
  canDelete: boolean;
}

export interface SyncItem {
  /** Comparison-tree relative path. */
  path: string;
  /** Actual left-side relative path (may differ under alignment overrides / case differences). */
  leftPath?: string;
  /** Actual right-side relative path (may differ under alignment overrides / case differences). */
  rightPath?: string;
  kind: "file" | "dir" | "symlink";
  status: EntryStatusKind;
  /** Compatibility snake_case status from `FolderEntry.status`. */
  rawStatus: EntryStatus;
  /** Action chosen by the preset. */
  defaultAction: SyncAction;
  /** Effective action after applying any user override. */
  action: SyncAction;
  /** True when `action !== defaultAction`. */
  overridden: boolean;
  reason: string;
  /** True when the item represents an unresolved conflict. */
  conflict: boolean;
  /** For copy actions: bytes to transfer from source. */
  bytes?: number;
  leftSize: number | null;
  rightSize: number | null;
  leftModified: number | null;
  rightModified: number | null;
  isEmptyDir?: boolean;
  depth: number;
}

export interface SyncPlan {
  preset: SyncPreset;
  items: SyncItem[];
  counts: Record<SyncAction, number>;
  conflicts: number;
  bytesToCopy: number;
  /** Stable hash of the source result so execution can verify nothing changed. */
  inputHash: string;
  syncEmptyDirs: boolean;
}

export interface BaseSnapshotEntryMeta {
  size: number;
  mtimeMs: number;
  crc32?: number;
}

export interface BuildSyncPlanOptions {
  /** Create/delete empty directories when true (default true). */
  syncEmptyDirs?: boolean;
  /** Symlink policy from folder criteria (#18). */
  symlinkPolicy?: FolderCriteria["followSymlinks"];
  /** Optional 3-way snapshot base entries keyed by relative path for conflict disambiguation. */
  baseEntries?: ReadonlyMap<string, BaseSnapshotEntryMeta>;
}

export interface SyncExecutionProgress {
  phase: "preflight" | "mkdir" | "copy" | "delete" | "verify";
  completedItems: number;
  totalItems: number;
  bytesTransferred: number;
  totalBytes: number;
  currentPath: string;
  elapsedMs: number;
}

export interface SyncItemExecutionResult {
  item: SyncItem;
  outcome: "done" | "skipped" | "failed" | "cancelled";
  error?: { code: string; message: string };
  bytes?: number;
  elapsedMs: number;
  actualDestination?: FsPath;
  trashPath?: FsPath;
}

export interface SyncVerificationMismatch {
  path: string;
  expected: string;
  actualStatus: EntryStatus;
  reason: string;
}

export interface SyncVerificationResult {
  checked: number;
  matched: number;
  remainingDifferences: SyncVerificationMismatch[];
  elapsedMs: number;
}

export interface SyncExecutionResult {
  batchId: string;
  preset: SyncPreset;
  dryRun: boolean;
  cancelled: boolean;
  counts: Record<SyncAction, number>;
  executed: {
    copied: number;
    deleted: number;
    mkdir: number;
    left: number;
    skipped: number;
    failed: number;
    cancelled: number;
  };
  bytesTransferred: number;
  elapsedMs: number;
  itemResults: SyncItemExecutionResult[];
  failedItems: SyncItemExecutionResult[];
  unresolvedConflicts: SyncItem[];
  verification?: SyncVerificationResult;
  journalBatchId?: string;
}

export interface SyncRunOptions {
  locked?: boolean;
  roots?: FsPath[];
  caseSensitive?: boolean;
  platform?: "win32" | "darwin" | "linux";
  registry?: ProviderRegistry;
  criteria?: FolderCriteria;
  /** Optional current comparison result; execution refuses if its hash differs from `plan.inputHash`. */
  currentResult?: FolderCompareResult;
  /** Verify affected paths on providers match previewed metadata before writing (default true). */
  verifyDiskFreshness?: boolean;
  /** Explicit guard confirming the user reviewed the preview before mutating disk. */
  confirmPreviewed?: boolean;
  /** Run preflight + dry-run verification without mutating disk. */
  dryRun?: boolean;
  /** Move deletes to reversible trash when available (default true). */
  toTrash?: boolean;
  /** Trash mode passed to #20 operation layer (default "local" for full undo). */
  trashMode?: "local" | "os";
  /** Explicit confirmation guard required when `toTrash: false`. */
  confirmPermanentDelete?: boolean;
  /** Compatibility fallback for providers lacking move/trash (only when confirmPermanentDelete is true). */
  fallbackPermanentDeleteWhenTrashUnsupported?: boolean;
  /** Max concurrent independent file copies (default 4). */
  concurrency?: number;
  /** Stop batch on first error (default false: record and continue). */
  stopOnError?: boolean;
  /** Run post-sync verification on affected paths (default true). */
  verify?: boolean;
  preserveTimestamps?: boolean;
  preservePermissions?: boolean;
  journal?: UndoJournal;
  signal?: AbortSignal;
  onProgress?: (progress: SyncExecutionProgress) => void;
  onItemResult?: (itemResult: SyncItemExecutionResult) => void;
}
