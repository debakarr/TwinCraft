/**
 * Pure, deterministic three-way folder merge engine, planner, safe output
 * executor, and report builder (issue #23).
 *
 * Guarantees:
 * - Uses the #18 folder criteria engine (`evaluateQuickTest`, `compareContentFromProviders`,
 *   `combineVerdict`) rather than mtime alone.
 * - Uses `mergeThreeWay` + #17 encoding/line-ending decoding (`decodeText` / `encodeText`)
 *   for merge-capable `text.*` files; binary files never content-merge.
 * - Never mutates input folders (`base` is immutable; `left`/`right` only mutated when
 *   explicitly selected with `confirmInPlace: true` and a pre-merge backup snapshot).
 * - All filesystem mutations go through the #20 operation layer (`executeOperations`
 *   with session lock enforcement, root confinement, staging, and `UndoJournal`).
 *
 * Worker-safe: zero React, DOM, window, document, localStorage, or Electron imports.
 */
import { DEFAULT_RULES, mergeRules, type ComparisonRules } from "@/lib/compare/rules";
import { isBinarySample, resolveFormat } from "@/lib/formats/registry";
import { checkAborted, FsError, isFsError, toFsError } from "@/lib/fs/errors";
import { fsRegistry, joinFsPath } from "@/lib/fs/registry";
import { readStreamBytes } from "@/lib/fs/streams";
import type { FileSystemProvider, FsPath, FsStat, ProviderRegistry } from "@/lib/fs/types";
import { mergeThreeWay } from "@/lib/merge3";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { captureSnapshotBlob, type CaptureSummary } from "@/lib/snapshot/capture";
import {
  canEncodeEncoding,
  decodeText,
  encodeText,
  type LineEnding,
  type TextDocument,
} from "@/lib/text";
import type { FolderCompareOptions, MergeResult } from "@/types";
import { DEFAULT_FOLDER_CRITERIA, type FolderCriteria } from "./criteria";
import {
  buildEntrySideInfo,
  combineVerdict,
  compareContentFromProviders,
  evaluateQuickTest,
  shouldRunContentTest,
  walkProviderSide,
  type WalkedEntry,
} from "./engine";
import {
  executeOperations,
  isSelfOrDescendant,
  planOperations,
  type FolderOperation,
  type OperationResult,
} from "./operations";
import type { JournalEntry, UndoJournal } from "./undoJournal";

export type FolderMergeState =
  | "unchanged"
  | "left-changed"
  | "right-changed"
  | "both-same"
  | "mergeable"
  | "conflict"
  | "left-added"
  | "right-added"
  | "both-added"
  | "left-deleted"
  | "right-deleted"
  | "both-deleted"
  | "delete-modify"
  | "type-conflict";

export type FolderMergeResolution =
  | "unresolved"
  | "take-left"
  | "take-base"
  | "take-right"
  | "delete"
  | "merge-content";

export type FolderMergeOutputMode = "separate" | "left" | "right";

export type FolderMergeFilter =
  | "all"
  | "conflicts"
  | "changes"
  | "left-changes"
  | "right-changes"
  | "mergeable"
  | "unchanged";

export type FolderMergeBulkAction =
  | "auto-merge-safe"
  | "take-left-conflicts"
  | "take-right-conflicts"
  | "reset";

export type FolderMergeReportFormat = "html" | "text" | "json";

export const DEFAULT_TEXT_MERGE_MAX_BYTES = 16 * 1024 * 1024;

export interface FolderMergeEntry {
  path: string;
  kind: "file" | "dir" | "symlink";
  state: FolderMergeState;
  base?: FsStat;
  left?: FsStat;
  right?: FsStat;
  /** For files: whether content merge can run. */
  contentMergeable: boolean;
  /** Resolution chosen by the user or auto-merge. */
  resolution: FolderMergeResolution;
  /** Default resolution from auto-merge rules (for reset / override comparison). */
  defaultResolution: FolderMergeResolution;
  /** Optional output from a content merge. */
  mergedText?: string;
  /** Preserved encoding / BOM / line ending for `mergedText`. */
  mergedEncoding?: string;
  mergedBom?: boolean;
  mergedLineEnding?: LineEnding;
  mergedFinalNewline?: boolean;
  /** True when `mergedText` intentionally includes conflict markers. */
  hasConflictMarkers?: boolean;
  textConflictCount?: number;
  conflictReason?: string;
  /** Actionable human-readable explanation ("left changed, right unchanged since base"). */
  why: string;
  depth: number;
  /** Stable fingerprint over base/left/right side metadata for resolution persistence across re-scans. */
  identityHash: string;
  isEmptyDir?: boolean;
  /** True for non-empty container directories (state is rolled up from descendants). */
  isContainerDir?: boolean;
  /** For `delete-modify`: which side deleted the entry (`"left"` or `"right"`). */
  deletedOn?: "left" | "right";
}

export interface PersistedFolderMergeResolution {
  resolution: FolderMergeResolution;
  identityHash: string;
  mergedText?: string;
  mergedEncoding?: string;
  mergedBom?: boolean;
  mergedLineEnding?: LineEnding;
  mergedFinalNewline?: boolean;
  hasConflictMarkers?: boolean;
}

export interface FolderMergePlan {
  entries: FolderMergeEntry[];
  counts: Record<FolderMergeState, number>;
  unresolvedCount: number;
  actionableCount: number;
  conflictCount: number;
  bytesToWrite: number;
  inputHash: string;
  includeEmptyDirs: boolean;
}

export interface ScanFolderMergeOptions {
  criteria?: FolderCriteria;
  rules?: Partial<ComparisonRules>;
  includeEmptyDirs?: boolean;
  includeHidden?: boolean;
  respectGitignore?: boolean;
  autoResolveMergeable?: boolean;
  maxTextMergeBytes?: number;
  persistedResolutions?: ReadonlyMap<string, PersistedFolderMergeResolution>;
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  onProgress?: (info: { phase: string; done: number; total: number; currentPath?: string }) => void;
}

export interface FolderMergeExecutionProgress {
  phase: "preflight" | "backup" | "stage" | "mkdir" | "write" | "commit" | "delete";
  completedItems: number;
  totalItems: number;
  bytesTransferred: number;
  totalBytes: number;
  currentPath: string;
  elapsedMs: number;
}

export interface FolderMergeExecuteOptions {
  outputMode: FolderMergeOutputMode;
  outputRoot?: FsPath;
  criteria?: FolderCriteria;
  caseSensitive?: boolean;
  locked?: boolean;
  platform?: "win32" | "darwin" | "linux";
  registry?: ProviderRegistry;
  /** Required before mutating disk when `dryRun` is false. */
  confirmPreviewed?: boolean;
  /** Required when `outputMode === "left"` or `"right"` (in-place merge). */
  confirmInPlace?: boolean;
  /** Create a pre-merge snapshot before mutating Left/Right in-place (default true). */
  createBackupSnapshot?: boolean;
  /** Simulate plan & validations without writing to disk. */
  dryRun?: boolean;
  /** Allow executing with unresolved conflicts (writes conflict markers for text, skips binary). */
  writeWithConflicts?: boolean;
  /** Write `.twincraft-conflicts.json` when `writeWithConflicts` leaves unresolved conflicts. */
  writeConflictManifest?: boolean;
  /** Delete files in `outputRoot` that are not part of the merged tree (default false). */
  mirrorOutput?: boolean;
  /** Move deletions to reversible Trash when supported (default true). */
  toTrash?: boolean;
  trashMode?: "local" | "os";
  confirmPermanentDelete?: boolean;
  /** Optional fresh plan to verify `inputHash` matches (stale-plan guard). */
  currentPlan?: FolderMergePlan;
  concurrency?: number;
  stopOnError?: boolean;
  preserveTimestamps?: boolean;
  preservePermissions?: boolean;
  journal?: UndoJournal;
  signal?: AbortSignal;
  onProgress?: (progress: FolderMergeExecutionProgress) => void;
}

export interface FolderMergeItemResult {
  path: string;
  action: FolderMergeResolution;
  outcome: "done" | "skipped" | "failed" | "cancelled";
  bytes?: number;
  error?: { code: string; message: string };
}

export interface FolderMergeExecutionResult {
  batchId: string;
  outputMode: FolderMergeOutputMode;
  outputRoot: FsPath;
  dryRun: boolean;
  cancelled: boolean;
  staged: boolean;
  counts: Record<FolderMergeState, number>;
  executed: {
    copied: number;
    mergedText: number;
    conflictMarkers: number;
    mkdir: number;
    deleted: number;
    skipped: number;
    failed: number;
    cancelled: number;
  };
  bytesTransferred: number;
  elapsedMs: number;
  writtenPaths: string[];
  skippedConflicts: Array<{ path: string; state: FolderMergeState; reason: string }>;
  failedItems: FolderMergeItemResult[];
  itemResults: FolderMergeItemResult[];
  journalBatchId?: string;
  backupSnapshot?: {
    path?: FsPath;
    bytes: Uint8Array;
    summary: CaptureSummary;
  };
}

export interface FolderMergeReportData {
  kind: "folder-merge-report";
  generatedAt: string;
  leftRoot: string;
  baseRoot: string;
  rightRoot: string;
  outputRoot: string;
  outputMode: FolderMergeOutputMode;
  dryRun: boolean;
  cancelled: boolean;
  durationMs: number;
  bytesTransferred: number;
  counts: Record<FolderMergeState, number>;
  unresolvedCount: number;
  executed?: FolderMergeExecutionResult["executed"];
  writtenPaths: string[];
  skippedConflicts: Array<{ path: string; state: FolderMergeState; reason: string }>;
  errors: Array<{ path: string; code?: string; message: string }>;
  entries: Array<{
    path: string;
    kind: FolderMergeEntry["kind"];
    state: FolderMergeState;
    resolution: FolderMergeResolution;
    why: string;
    conflictReason?: string;
  }>;
}

export class FolderMergeStalePlanError extends FsError {
  readonly staleCode = "STALE_PLAN" as const;

  constructor(
    message = "Folder contents changed since the merge scan. Refresh before executing merge.",
    path?: FsPath
  ) {
    super("EEXIST", message, { path });
    this.name = "FolderMergeStalePlanError";
  }
}

export class FolderMergeUnresolvedError extends FsError {
  readonly unresolvedCount: number;

  constructor(unresolvedCount: number) {
    super(
      "EPERM",
      `Resolve ${unresolvedCount} remaining conflict(s) before executing merge, or enable "Write with conflicts".`
    );
    this.name = "FolderMergeUnresolvedError";
    this.unresolvedCount = unresolvedCount;
  }
}

export const ALL_FOLDER_MERGE_STATES: readonly FolderMergeState[] = [
  "unchanged",
  "left-changed",
  "right-changed",
  "both-same",
  "mergeable",
  "conflict",
  "left-added",
  "right-added",
  "both-added",
  "left-deleted",
  "right-deleted",
  "both-deleted",
  "delete-modify",
  "type-conflict",
];

export function emptyMergeStateCounts(): Record<FolderMergeState, number> {
  return {
    unchanged: 0,
    "left-changed": 0,
    "right-changed": 0,
    "both-same": 0,
    mergeable: 0,
    conflict: 0,
    "left-added": 0,
    "right-added": 0,
    "both-added": 0,
    "left-deleted": 0,
    "right-deleted": 0,
    "both-deleted": 0,
    "delete-modify": 0,
    "type-conflict": 0,
  };
}

let mergeBatchSeq = 0;
function nextMergeBatchId(): string {
  mergeBatchSeq += 1;
  return `merge-${Date.now().toString(36)}-${mergeBatchSeq.toString(36)}`;
}

function fnv1aUpdate(hash: number, str: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function hashStrings(parts: readonly string[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (const p of parts) {
    h1 = fnv1aUpdate(h1, p + "\n");
    h2 = fnv1aUpdate(h2, p.split("").reverse().join("") + ";");
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function statSignature(st?: FsStat): string {
  if (!st) return "-";
  return `${st.kind}:${st.size}:${st.mtimeMs}:${st.crc32 ?? ""}:${st.linkTarget ?? ""}`;
}

function walkedToFsStat(w: WalkedEntry): FsStat {
  const slash = w.relPath.lastIndexOf("/");
  const name = slash >= 0 ? w.relPath.slice(slash + 1) : w.relPath;
  return {
    path: w.path,
    name,
    kind: w.kind,
    size: w.size,
    mtimeMs: w.mtimeMs,
    ...(w.mode !== undefined ? { mode: w.mode } : {}),
    ...(w.uid !== undefined ? { uid: w.uid } : {}),
    ...(w.gid !== undefined ? { gid: w.gid } : {}),
    ...(w.attrs !== undefined ? { attrs: w.attrs } : {}),
    ...(w.linkTarget !== undefined ? { linkTarget: w.linkTarget } : {}),
    ...(w.crc32 !== undefined ? { crc32: w.crc32 } : {}),
    readable: !w.error,
    writable: true,
  };
}

function walkedToSideInfo(w: WalkedEntry) {
  return buildEntrySideInfo({
    size: w.size,
    mtimeMs: w.mtimeMs,
    kind: w.kind,
    mode: w.mode,
    uid: w.uid,
    gid: w.gid,
    attrs: w.attrs,
    linkTarget: w.linkTarget,
    crc32: w.crc32,
  });
}

function statToSideInfo(st: FsStat) {
  return buildEntrySideInfo({
    size: st.size,
    mtimeMs: st.mtimeMs,
    kind: st.kind,
    mode: st.mode,
    uid: st.uid,
    gid: st.gid,
    attrs: st.attrs,
    linkTarget: st.linkTarget,
    crc32: st.crc32,
  });
}

/** True when a file format supports plain-text three-way line merging (`text.*`, never binary or table). */
export function isTextMergeableFormat(relPath: string, sample?: Uint8Array): boolean {
  if (sample && sample.byteLength > 0 && isBinarySample(sample)) {
    return false;
  }
  const fmt = resolveFormat({ path: relPath, sample });
  return fmt.id.startsWith("text.") && !fmt.conversion;
}

/**
 * Choose target encoding, BOM, and line-ending for merged text output:
 * - Encoding & BOM: preserve Base if writable, else Left, else Right, else UTF-8 (no BOM).
 * - Line ending: if only one side changed line ending relative to Base, keep that change;
 *   otherwise keep Base's line ending (or Left's when Base is absent).
 */
export function chooseMergedTextFormat(
  baseDoc: TextDocument | null,
  leftDoc: TextDocument | null,
  rightDoc: TextDocument | null
): { encoding: string; bom: boolean; lineEnding: LineEnding; finalNewline: boolean } {
  let encoding = "utf-8";
  let bom = false;
  for (const cand of [baseDoc, leftDoc, rightDoc]) {
    if (cand && canEncodeEncoding(cand.encoding)) {
      encoding = cand.encoding;
      bom = cand.bom;
      break;
    }
  }

  let lineEnding: LineEnding = baseDoc?.lineEnding ?? leftDoc?.lineEnding ?? rightDoc?.lineEnding ?? "\n";
  if (baseDoc && leftDoc && rightDoc) {
    const leftChangedEol = leftDoc.lineEnding !== baseDoc.lineEnding;
    const rightChangedEol = rightDoc.lineEnding !== baseDoc.lineEnding;
    if (leftChangedEol && !rightChangedEol) {
      lineEnding = leftDoc.lineEnding;
    } else if (rightChangedEol && !leftChangedEol) {
      lineEnding = rightDoc.lineEnding;
    } else {
      lineEnding = baseDoc.lineEnding;
    }
  }

  const finalNewline =
    baseDoc !== null
      ? leftDoc?.finalNewline === baseDoc.finalNewline
        ? Boolean(rightDoc?.finalNewline)
        : Boolean(leftDoc?.finalNewline)
      : Boolean(leftDoc?.finalNewline || rightDoc?.finalNewline);

  return { encoding, bom, lineEnding, finalNewline };
}

function serializeMergeResult(result: MergeResult, includeConflictMarkers = false): string {
  const lines: string[] = [];
  for (const seg of result.segments) {
    if (seg.resolved) {
      for (const l of seg.output) lines.push(l);
    } else if (includeConflictMarkers) {
      lines.push("<<<<<<< LEFT");
      for (const l of seg.left_lines) lines.push(l);
      lines.push("=======");
      for (const l of seg.right_lines) lines.push(l);
      lines.push(">>>>>>> RIGHT");
    }
  }
  return lines.join("\n") + (result.trailing_newline && lines.length > 0 ? "\n" : "");
}

function encodeMergedText(
  text: string,
  meta?: {
    encoding?: string;
    bom?: boolean;
    lineEnding?: LineEnding;
    finalNewline?: boolean;
  }
): Uint8Array {
  const encoding = meta?.encoding && canEncodeEncoding(meta.encoding) ? meta.encoding : "utf-8";
  const lineEnding = meta?.lineEnding ?? "\n";
  const hasTrailing = text.endsWith("\r\n") || text.endsWith("\n") || text.endsWith("\r");
  const doc: TextDocument = {
    text,
    encoding,
    bom: Boolean(meta?.bom),
    confidence: "explicit",
    lineEnding,
    mixedLineEndings: false,
    lineEndingCounts: { "\n": 0, "\r\n": 0, "\r": 0 },
    finalNewline: meta?.finalNewline ?? hasTrailing,
  };
  return encodeText(doc, {
    encoding,
    bomPolicy: meta?.bom ? "add" : "strip",
    lineEnding,
    finalNewline: meta?.finalNewline ?? hasTrailing,
    normalizeLineEndings: true,
  });
}

async function areSidesEqualByCriteria(params: {
  a: WalkedEntry;
  b: WalkedEntry;
  providerA: FileSystemProvider;
  providerB: FileSystemProvider;
  criteria: FolderCriteria;
  rules: ComparisonRules;
  signal?: AbortSignal;
}): Promise<{ equal: boolean; error?: { code: string; message: string } }> {
  const { a, b, providerA, providerB, criteria, rules, signal } = params;
  if (a.error) return { equal: false, error: a.error };
  if (b.error) return { equal: false, error: b.error };
  if (a.kind !== b.kind) return { equal: false };

  const infoA = walkedToSideInfo(a);
  const infoB = walkedToSideInfo(b);
  const quick = evaluateQuickTest(infoA, infoB, criteria);

  if (!shouldRunContentTest(quick, criteria)) {
    const verdict = combineVerdict(quick, undefined, criteria);
    return { equal: verdict.status === "equal" || verdict.status === "link" };
  }

  const canReadA = providerA.capabilities.has("read");
  const canReadB = providerB.capabilities.has("read");
  if (!canReadA || !canReadB) {
    // Snapshot or metadata-only side: compare CRC32 if both have it, else fall back to quick verdict.
    if (infoA.crc32 !== undefined && infoB.crc32 !== undefined) {
      const content = {
        result: infoA.crc32 === infoB.crc32 ? ("equal" as const) : ("different" as const),
        method: "crc32" as const,
        leftCrc32: infoA.crc32,
        rightCrc32: infoB.crc32,
      };
      const verdict = combineVerdict(quick, content, criteria);
      return { equal: verdict.status === "equal" || verdict.status === "link" };
    }
    const verdict = combineVerdict(quick, undefined, criteria);
    return { equal: verdict.status === "equal" || verdict.status === "link" };
  }

  const contentOutcome = await compareContentFromProviders({
    leftProvider: providerA,
    rightProvider: providerB,
    leftFsPath: a.path,
    rightFsPath: b.path,
    leftRelPath: a.relPath,
    rightRelPath: b.relPath,
    leftInfo: infoA,
    rightInfo: infoB,
    criteria,
    rulesOverride: rules,
    signal,
  });
  if (contentOutcome.result === "error") {
    return {
      equal: false,
      error: contentOutcome.error ?? { code: "EIO", message: contentOutcome.reason ?? "Read error" },
    };
  }
  const verdict = combineVerdict(quick, contentOutcome, criteria);
  return { equal: verdict.status === "equal" || verdict.status === "link" };
}

async function readBytesSafe(
  provider: FileSystemProvider,
  fsPath: FsPath,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  if (!provider.capabilities.has("read")) return null;
  try {
    const stream = await provider.read(fsPath, { signal });
    return await readStreamBytes(stream, { signal });
  } catch (err) {
    if (signal?.aborted || (isFsError(err) && err.code === "ECANCELED")) throw err;
    return null;
  }
}

async function attemptTextContentMerge(params: {
  relPath: string;
  baseEntry?: WalkedEntry;
  leftEntry: WalkedEntry;
  rightEntry: WalkedEntry;
  baseProvider?: FileSystemProvider;
  leftProvider: FileSystemProvider;
  rightProvider: FileSystemProvider;
  maxTextMergeBytes: number;
  signal?: AbortSignal;
}): Promise<{
  contentMergeable: boolean;
  mergeableClean: boolean;
  mergedText?: string;
  mergedEncoding?: string;
  mergedBom?: boolean;
  mergedLineEnding?: LineEnding;
  mergedFinalNewline?: boolean;
  textConflictCount?: number;
  reason?: string;
}> {
  const {
    relPath,
    baseEntry,
    leftEntry,
    rightEntry,
    baseProvider,
    leftProvider,
    rightProvider,
    maxTextMergeBytes,
    signal,
  } = params;

  const maxSide = Math.max(baseEntry?.size ?? 0, leftEntry.size, rightEntry.size);
  if (maxSide > maxTextMergeBytes) {
    return {
      contentMergeable: false,
      mergeableClean: false,
      reason: `File exceeds ${Math.round(maxTextMergeBytes / (1024 * 1024))} MiB text-merge limit.`,
    };
  }

  if (!leftProvider.capabilities.has("read") || !rightProvider.capabilities.has("read")) {
    return {
      contentMergeable: false,
      mergeableClean: false,
      reason: "Side provider does not support reading bytes for content merge.",
    };
  }
  if (baseEntry && baseProvider && !baseProvider.capabilities.has("read")) {
    return {
      contentMergeable: false,
      mergeableClean: false,
      reason: "Base provider does not support reading bytes for content merge.",
    };
  }

  const [leftBytes, rightBytes, baseBytes] = await Promise.all([
    readBytesSafe(leftProvider, leftEntry.path, signal),
    readBytesSafe(rightProvider, rightEntry.path, signal),
    baseEntry && baseProvider ? readBytesSafe(baseProvider, baseEntry.path, signal) : Promise.resolve(new Uint8Array(0)),
  ]);

  if (!leftBytes || !rightBytes || (baseEntry && !baseBytes)) {
    return {
      contentMergeable: false,
      mergeableClean: false,
      reason: "Could not read file contents for three-way merge.",
    };
  }

  if (
    !isTextMergeableFormat(relPath, leftBytes) ||
    !isTextMergeableFormat(relPath, rightBytes) ||
    (baseBytes && baseBytes.byteLength > 0 && !isTextMergeableFormat(relPath, baseBytes))
  ) {
    return {
      contentMergeable: false,
      mergeableClean: false,
      reason: "Binary or non-text format cannot be content-merged.",
    };
  }

  const baseDoc = baseEntry && baseBytes ? decodeText(baseBytes) : null;
  const leftDoc = decodeText(leftBytes);
  const rightDoc = decodeText(rightBytes);
  const fmt = chooseMergedTextFormat(baseDoc, leftDoc, rightDoc);

  const res = mergeThreeWay(baseDoc ? baseDoc.text : "", leftDoc.text, rightDoc.text);
  if (res.conflict_count === 0 && !res.degraded) {
    return {
      contentMergeable: true,
      mergeableClean: true,
      mergedText: serializeMergeResult(res, false),
      mergedEncoding: fmt.encoding,
      mergedBom: fmt.bom,
      mergedLineEnding: fmt.lineEnding,
      mergedFinalNewline: fmt.finalNewline,
      textConflictCount: 0,
    };
  }

  return {
    contentMergeable: true,
    mergeableClean: false,
    mergedEncoding: fmt.encoding,
    mergedBom: fmt.bom,
    mergedLineEnding: fmt.lineEnding,
    mergedFinalNewline: fmt.finalNewline,
    textConflictCount: res.conflict_count,
    reason: res.degraded
      ? "Text merge timed out (degraded); open in Text Merge to resolve."
      : `${res.conflict_count} conflicting text region(s).`,
  };
}

function keyFor(relPath: string, caseSensitive: boolean): string {
  return caseSensitive ? relPath : relPath.toLowerCase();
}

function addAncestorsToSet(relPath: string, caseSensitive: boolean, target: Set<string>): void {
  let idx = relPath.lastIndexOf("/");
  while (idx > 0) {
    const parent = relPath.slice(0, idx);
    target.add(keyFor(parent, caseSensitive));
    idx = parent.lastIndexOf("/");
  }
}

function hasTypeConflictAncestor(
  relPath: string,
  caseSensitive: boolean,
  typeConflicts: ReadonlySet<string>
): boolean {
  if (typeConflicts.size === 0) return false;
  let idx = relPath.lastIndexOf("/");
  while (idx > 0) {
    const parent = relPath.slice(0, idx);
    if (typeConflicts.has(keyFor(parent, caseSensitive))) return true;
    idx = parent.lastIndexOf("/");
  }
  return false;
}

function buildInputHash(entries: readonly FolderMergeEntry[]): string {
  const lines = entries.map(
    (e) =>
      `${e.path}|${e.kind}|${e.state}|${e.identityHash}|${e.isContainerDir ? "C" : "L"}`
  );
  return hashStrings(lines);
}

/**
 * Scan `leftRoot`, `baseRoot`, and `rightRoot` through their providers and
 * produce a deterministic `FolderMergePlan` classified according to the #23 matrix.
 */
export async function scanAndBuildFolderMergePlan(
  leftRoot: FsPath,
  baseRoot: FsPath,
  rightRoot: FsPath,
  opts: ScanFolderMergeOptions = {}
): Promise<FolderMergePlan> {
  const registry = opts.registry ?? fsRegistry;
  const criteria = opts.criteria ?? DEFAULT_FOLDER_CRITERIA;
  const rules = mergeRules(DEFAULT_RULES, opts.rules);
  const includeEmptyDirs = opts.includeEmptyDirs ?? true;
  const caseSensitive = criteria.quick.caseSensitiveNames;
  const maxTextMergeBytes = opts.maxTextMergeBytes ?? DEFAULT_TEXT_MERGE_MAX_BYTES;
  const autoResolveMergeable = Boolean(opts.autoResolveMergeable);

  const walkOpts: FolderCompareOptions = {
    include_subfolders: true,
    include_hidden: opts.includeHidden ?? false,
    respect_gitignore: opts.respectGitignore ?? true,
    compare_contents: criteria.content !== "none",
    content: criteria.content,
    respect_case: caseSensitive,
    file_filter: "",
    exclude_filter: "",
    criteria,
    rules,
  };
  const passesAll = () => true;

  opts.onProgress?.({ phase: "scanning", done: 0, total: 3 });

  const leftResolved = registry.resolve(leftRoot);
  const baseResolved = registry.resolve(baseRoot);
  const rightResolved = registry.resolve(rightRoot);

  const [leftWalk, baseWalk, rightWalk] = await Promise.all([
    walkProviderSide({
      provider: leftResolved.provider,
      rootPath: leftResolved.path,
      options: walkOpts,
      criteria,
      passesFilter: passesAll,
      signal: opts.signal,
    }),
    walkProviderSide({
      provider: baseResolved.provider,
      rootPath: baseResolved.path,
      options: walkOpts,
      criteria,
      passesFilter: passesAll,
      signal: opts.signal,
    }),
    walkProviderSide({
      provider: rightResolved.provider,
      rootPath: rightResolved.path,
      options: walkOpts,
      criteria,
      passesFilter: passesAll,
      signal: opts.signal,
    }),
  ]);

  opts.onProgress?.({ phase: "classifying", done: 1, total: 3 });

  interface SideSlots {
    relPath: string;
    baseFile?: WalkedEntry;
    leftFile?: WalkedEntry;
    rightFile?: WalkedEntry;
    baseDirPath?: FsPath;
    leftDirPath?: FsPath;
    rightDirPath?: FsPath;
  }

  const byKey = new Map<string, SideSlots>();
  const nonEmptyDirKeys = new Set<string>();

  const ensureSlot = (relPath: string): SideSlots => {
    const k = keyFor(relPath, caseSensitive);
    let slot = byKey.get(k);
    if (!slot) {
      slot = { relPath };
      byKey.set(k, slot);
    }
    return slot;
  };

  for (const d of baseWalk.dirs) {
    ensureSlot(d).baseDirPath = joinFsPath(baseResolved.path, d);
    addAncestorsToSet(d, caseSensitive, nonEmptyDirKeys);
  }
  for (const d of leftWalk.dirs) {
    ensureSlot(d).leftDirPath = joinFsPath(leftResolved.path, d);
    addAncestorsToSet(d, caseSensitive, nonEmptyDirKeys);
  }
  for (const d of rightWalk.dirs) {
    ensureSlot(d).rightDirPath = joinFsPath(rightResolved.path, d);
    addAncestorsToSet(d, caseSensitive, nonEmptyDirKeys);
  }

  for (const f of baseWalk.files) {
    ensureSlot(f.relPath).baseFile = f;
    addAncestorsToSet(f.relPath, caseSensitive, nonEmptyDirKeys);
  }
  for (const f of leftWalk.files) {
    ensureSlot(f.relPath).leftFile = f;
    addAncestorsToSet(f.relPath, caseSensitive, nonEmptyDirKeys);
  }
  for (const f of rightWalk.files) {
    ensureSlot(f.relPath).rightFile = f;
    addAncestorsToSet(f.relPath, caseSensitive, nonEmptyDirKeys);
  }

  const sortedKeys = [...byKey.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const typeConflictKeys = new Set<string>();

  const rawEntries: FolderMergeEntry[] = [];
  const totalKeys = sortedKeys.length;
  let processed = 0;

  const makeDirStat = (fsPath: FsPath, relPath: string): FsStat => {
    const slash = relPath.lastIndexOf("/");
    return {
      path: fsPath,
      name: slash >= 0 ? relPath.slice(slash + 1) : relPath,
      kind: "dir",
      size: 0,
      mtimeMs: 0,
      readable: true,
      writable: true,
    };
  };

  const restorePersisted = (
    entry: FolderMergeEntry
  ): FolderMergeEntry => {
    const persisted = opts.persistedResolutions?.get(entry.path);
    if (!persisted || persisted.identityHash !== entry.identityHash) {
      return entry;
    }
    const valid = getValidMergeResolutions(entry);
    if (!valid.includes(persisted.resolution)) {
      return entry;
    }
    return {
      ...entry,
      resolution: persisted.resolution,
      ...(persisted.mergedText !== undefined ? { mergedText: persisted.mergedText } : {}),
      ...(persisted.mergedEncoding !== undefined ? { mergedEncoding: persisted.mergedEncoding } : {}),
      ...(persisted.mergedBom !== undefined ? { mergedBom: persisted.mergedBom } : {}),
      ...(persisted.mergedLineEnding !== undefined ? { mergedLineEnding: persisted.mergedLineEnding } : {}),
      ...(persisted.mergedFinalNewline !== undefined ? { mergedFinalNewline: persisted.mergedFinalNewline } : {}),
      ...(persisted.hasConflictMarkers !== undefined ? { hasConflictMarkers: persisted.hasConflictMarkers } : {}),
    };
  };

  for (const k of sortedKeys) {
    checkAborted(opts.signal);
    processed += 1;
    if ((processed & 255) === 0) {
      opts.onProgress?.({
        phase: "classifying",
        done: processed,
        total: totalKeys,
        currentPath: byKey.get(k)?.relPath,
      });
    }

    const slot = byKey.get(k)!;
    const relPath = slot.relPath;
    if (hasTypeConflictAncestor(relPath, caseSensitive, typeConflictKeys)) {
      continue;
    }

    const depth = relPath.split("/").length - 1;
    const baseStat = slot.baseFile
      ? walkedToFsStat(slot.baseFile)
      : slot.baseDirPath
        ? makeDirStat(slot.baseDirPath, relPath)
        : undefined;
    const leftStat = slot.leftFile
      ? walkedToFsStat(slot.leftFile)
      : slot.leftDirPath
        ? makeDirStat(slot.leftDirPath, relPath)
        : undefined;
    const rightStat = slot.rightFile
      ? walkedToFsStat(slot.rightFile)
      : slot.rightDirPath
        ? makeDirStat(slot.rightDirPath, relPath)
        : undefined;

    const identityHash = hashStrings([
      relPath,
      statSignature(baseStat),
      statSignature(leftStat),
      statSignature(rightStat),
    ]);

    const presentKinds = new Set<"file" | "dir" | "symlink">();
    if (baseStat) presentKinds.add(baseStat.kind === "other" ? "file" : baseStat.kind);
    if (leftStat) presentKinds.add(leftStat.kind === "other" ? "file" : leftStat.kind);
    if (rightStat) presentKinds.add(rightStat.kind === "other" ? "file" : rightStat.kind);

    // Directory/file or symlink/dir type conflict blocks all descendants
    const hasDir = presentKinds.has("dir");
    const hasNonDir = presentKinds.has("file") || presentKinds.has("symlink");
    if (hasDir && hasNonDir) {
      typeConflictKeys.add(k);
      const conflictEntry = restorePersisted({
        path: relPath,
        kind: leftStat?.kind === "dir" || rightStat?.kind === "dir" || baseStat?.kind === "dir" ? "dir" : "file",
        state: "type-conflict",
        ...(baseStat ? { base: baseStat } : {}),
        ...(leftStat ? { left: leftStat } : {}),
        ...(rightStat ? { right: rightStat } : {}),
        contentMergeable: false,
        resolution: "unresolved",
        defaultResolution: "unresolved",
        conflictReason: `Type conflict (${[
          baseStat ? `base=${baseStat.kind}` : null,
          leftStat ? `left=${leftStat.kind}` : null,
          rightStat ? `right=${rightStat.kind}` : null,
        ]
          .filter(Boolean)
          .join(", ")})`,
        why: "File and directory conflict at the same path; blocks descendants until resolved.",
        depth,
        identityHash,
      });
      rawEntries.push(conflictEntry);
      continue;
    }

    // Pure directory entry
    if (hasDir) {
      const isEmptyDir = !nonEmptyDirKeys.has(k);
      if (isEmptyDir && !includeEmptyDirs) {
        continue;
      }

      let state: FolderMergeState = "unchanged";
      let defaultResolution: FolderMergeResolution = "take-base";
      let why = "Directory exists in Base, Left, and Right.";

      if (!baseStat && leftStat && !rightStat) {
        state = "left-added";
        defaultResolution = "take-left";
        why = isEmptyDir ? "Empty directory added on Left." : "Directory added on Left.";
      } else if (!baseStat && !leftStat && rightStat) {
        state = "right-added";
        defaultResolution = "take-right";
        why = isEmptyDir ? "Empty directory added on Right." : "Directory added on Right.";
      } else if (!baseStat && leftStat && rightStat) {
        state = "both-added";
        defaultResolution = "take-left";
        why = isEmptyDir ? "Empty directory added on both sides." : "Directory added on both sides.";
      } else if (baseStat && !leftStat && rightStat) {
        state = "left-deleted";
        defaultResolution = "delete";
        why = "Directory deleted on Left, unchanged on Right.";
      } else if (baseStat && leftStat && !rightStat) {
        state = "right-deleted";
        defaultResolution = "delete";
        why = "Directory deleted on Right, unchanged on Left.";
      } else if (baseStat && !leftStat && !rightStat) {
        state = "both-deleted";
        defaultResolution = "delete";
        why = "Directory deleted on both sides.";
      }

      const dirEntry = restorePersisted({
        path: relPath,
        kind: "dir",
        state,
        ...(baseStat ? { base: baseStat } : {}),
        ...(leftStat ? { left: leftStat } : {}),
        ...(rightStat ? { right: rightStat } : {}),
        contentMergeable: false,
        resolution: defaultResolution,
        defaultResolution,
        why,
        depth,
        identityHash,
        isEmptyDir,
        isContainerDir: !isEmptyDir,
      });
      rawEntries.push(dirEntry);
      continue;
    }

    // File or symlink entry
    const kind: "file" | "symlink" =
      leftStat?.kind === "symlink" || rightStat?.kind === "symlink" || baseStat?.kind === "symlink"
        ? "symlink"
        : "file";

    const bFile = slot.baseFile;
    const lFile = slot.leftFile;
    const rFile = slot.rightFile;

    let state: FolderMergeState;
    let defaultResolution: FolderMergeResolution;
    let resolution: FolderMergeResolution;
    let why: string;
    let contentMergeable = false;
    let mergedText: string | undefined;
    let mergedEncoding: string | undefined;
    let mergedBom: boolean | undefined;
    let mergedLineEnding: LineEnding | undefined;
    let mergedFinalNewline: boolean | undefined;
    let textConflictCount: number | undefined;
    let conflictReason: string | undefined;
    let deletedOn: "left" | "right" | undefined;

    if (!bFile && lFile && !rFile) {
      state = "left-added";
      defaultResolution = "take-left";
      resolution = "take-left";
      why = "Added on Left (absent in Base and Right).";
    } else if (!bFile && !lFile && rFile) {
      state = "right-added";
      defaultResolution = "take-right";
      resolution = "take-right";
      why = "Added on Right (absent in Base and Left).";
    } else if (!bFile && lFile && rFile) {
      const lrEq = await areSidesEqualByCriteria({
        a: lFile,
        b: rFile,
        providerA: leftWalk.provider,
        providerB: rightWalk.provider,
        criteria,
        rules,
        signal: opts.signal,
      });
      if (lrEq.equal) {
        state = "both-added";
        defaultResolution = "take-left";
        resolution = "take-left";
        why = "Added identically on both Left and Right.";
      } else {
        state = "conflict";
        defaultResolution = "unresolved";
        resolution = "unresolved";
        why = "Added with different content on Left and Right (add/add conflict).";
        if (kind === "file") {
          const cm = await attemptTextContentMerge({
            relPath,
            leftEntry: lFile,
            rightEntry: rFile,
            leftProvider: leftWalk.provider,
            rightProvider: rightWalk.provider,
            maxTextMergeBytes,
            signal: opts.signal,
          });
          contentMergeable = cm.contentMergeable;
          mergedEncoding = cm.mergedEncoding;
          mergedBom = cm.mergedBom;
          mergedLineEnding = cm.mergedLineEnding;
          mergedFinalNewline = cm.mergedFinalNewline;
          textConflictCount = cm.textConflictCount;
          if (cm.mergeableClean && cm.mergedText !== undefined) {
            mergedText = cm.mergedText;
          }
          conflictReason = cm.reason ?? "Add/add conflict with differing content.";
        } else {
          conflictReason = "Symbolic links added with different targets.";
        }
      }
    } else if (bFile && !lFile && !rFile) {
      state = "both-deleted";
      defaultResolution = "delete";
      resolution = "delete";
      why = "Deleted on both Left and Right since Base.";
    } else if (bFile && !lFile && rFile) {
      const brEq = await areSidesEqualByCriteria({
        a: bFile,
        b: rFile,
        providerA: baseWalk.provider,
        providerB: rightWalk.provider,
        criteria,
        rules,
        signal: opts.signal,
      });
      if (brEq.equal) {
        state = "left-deleted";
        defaultResolution = "delete";
        resolution = "delete";
        why = "Deleted on Left; Right unchanged since Base.";
      } else {
        state = "delete-modify";
        defaultResolution = "unresolved";
        resolution = "unresolved";
        deletedOn = "left";
        conflictReason = "Deleted on Left, modified on Right.";
        why = "Deleted on Left while Right modified it since Base.";
      }
    } else if (bFile && lFile && !rFile) {
      const blEq = await areSidesEqualByCriteria({
        a: bFile,
        b: lFile,
        providerA: baseWalk.provider,
        providerB: leftWalk.provider,
        criteria,
        rules,
        signal: opts.signal,
      });
      if (blEq.equal) {
        state = "right-deleted";
        defaultResolution = "delete";
        resolution = "delete";
        why = "Deleted on Right; Left unchanged since Base.";
      } else {
        state = "delete-modify";
        defaultResolution = "unresolved";
        resolution = "unresolved";
        deletedOn = "right";
        conflictReason = "Modified on Left, deleted on Right.";
        why = "Modified on Left while Right deleted it since Base.";
      }
    } else if (bFile && lFile && rFile) {
      const [blEq, brEq] = await Promise.all([
        areSidesEqualByCriteria({
          a: bFile,
          b: lFile,
          providerA: baseWalk.provider,
          providerB: leftWalk.provider,
          criteria,
          rules,
          signal: opts.signal,
        }),
        areSidesEqualByCriteria({
          a: bFile,
          b: rFile,
          providerA: baseWalk.provider,
          providerB: rightWalk.provider,
          criteria,
          rules,
          signal: opts.signal,
        }),
      ]);

      if (blEq.equal && brEq.equal) {
        state = "unchanged";
        defaultResolution = "take-base";
        resolution = "take-base";
        why = "Unchanged on both Left and Right since Base.";
      } else if (!blEq.equal && brEq.equal) {
        state = "left-changed";
        defaultResolution = "take-left";
        resolution = "take-left";
        why = "Left changed since Base; Right unchanged.";
      } else if (blEq.equal && !brEq.equal) {
        state = "right-changed";
        defaultResolution = "take-right";
        resolution = "take-right";
        why = "Right changed since Base; Left unchanged.";
      } else {
        const lrEq = await areSidesEqualByCriteria({
          a: lFile,
          b: rFile,
          providerA: leftWalk.provider,
          providerB: rightWalk.provider,
          criteria,
          rules,
          signal: opts.signal,
        });
        if (lrEq.equal) {
          state = "both-same";
          defaultResolution = "take-left";
          resolution = "take-left";
          why = "Both Left and Right made identical changes since Base.";
        } else if (kind === "file") {
          const cm = await attemptTextContentMerge({
            relPath,
            baseEntry: bFile,
            leftEntry: lFile,
            rightEntry: rFile,
            baseProvider: baseWalk.provider,
            leftProvider: leftWalk.provider,
            rightProvider: rightWalk.provider,
            maxTextMergeBytes,
            signal: opts.signal,
          });
          contentMergeable = cm.contentMergeable;
          mergedEncoding = cm.mergedEncoding;
          mergedBom = cm.mergedBom;
          mergedLineEnding = cm.mergedLineEnding;
          mergedFinalNewline = cm.mergedFinalNewline;
          textConflictCount = cm.textConflictCount;
          if (cm.mergeableClean && cm.mergedText !== undefined) {
            state = "mergeable";
            mergedText = cm.mergedText;
            defaultResolution = "unresolved";
            resolution = autoResolveMergeable ? "merge-content" : "unresolved";
            why = "Both sides changed different lines; clean three-way text merge available.";
          } else {
            state = "conflict";
            defaultResolution = "unresolved";
            resolution = "unresolved";
            conflictReason = cm.reason ?? "Both sides changed differently.";
            why = cm.contentMergeable
              ? `Both sides changed overlapping lines (${cm.textConflictCount ?? 1} conflict(s)).`
              : cm.reason ?? "Binary or non-text file changed differently on both sides.";
          }
        } else {
          state = "conflict";
          defaultResolution = "unresolved";
          resolution = "unresolved";
          conflictReason = "Symbolic links changed differently on both sides.";
          why = "Symbolic link targets differ between Left, Base, and Right.";
        }
      }
    } else {
      continue;
    }

    const entry = restorePersisted({
      path: relPath,
      kind,
      state,
      ...(baseStat ? { base: baseStat } : {}),
      ...(leftStat ? { left: leftStat } : {}),
      ...(rightStat ? { right: rightStat } : {}),
      contentMergeable,
      resolution,
      defaultResolution,
      ...(mergedText !== undefined ? { mergedText } : {}),
      ...(mergedEncoding !== undefined ? { mergedEncoding } : {}),
      ...(mergedBom !== undefined ? { mergedBom } : {}),
      ...(mergedLineEnding !== undefined ? { mergedLineEnding } : {}),
      ...(mergedFinalNewline !== undefined ? { mergedFinalNewline } : {}),
      ...(textConflictCount !== undefined ? { textConflictCount } : {}),
      ...(conflictReason ? { conflictReason } : {}),
      ...(deletedOn ? { deletedOn } : {}),
      why,
      depth,
      identityHash,
    });
    rawEntries.push(entry);
  }

  // Bottom-up directory state rollup in O(N)
  const rollupEntries = rollupContainerDirectories(rawEntries, caseSensitive);

  opts.onProgress?.({ phase: "ready", done: 3, total: 3 });

  return finalizeMergePlan(rollupEntries, includeEmptyDirs);
}

/**
 * Compute rolled-up states for non-empty container directories in O(N) using a
 * bottom-up pass by depth so 10k+ entry trees stay within single-digit ms.
 */
export function rollupContainerDirectories(
  entries: readonly FolderMergeEntry[],
  caseSensitive = false
): FolderMergeEntry[] {
  const out = entries.map((e) => ({ ...e }));
  const byParent = new Map<string, FolderMergeEntry[]>();

  for (const e of out) {
    const slash = e.path.lastIndexOf("/");
    if (slash <= 0) continue;
    const parentKey = keyFor(e.path.slice(0, slash), caseSensitive);
    let list = byParent.get(parentKey);
    if (!list) {
      list = [];
      byParent.set(parentKey, list);
    }
    list.push(e);
  }

  // Visit container directories deepest-first
  const dirIndices: number[] = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i].isContainerDir && out[i].state !== "type-conflict") {
      dirIndices.push(i);
    }
  }
  dirIndices.sort((a, b) => out[b].depth - out[a].depth);

  for (const idx of dirIndices) {
    const dir = out[idx];
    const children = byParent.get(keyFor(dir.path, caseSensitive)) ?? [];
    if (children.length === 0) continue;

    let hasUnresolvedConflict = false;
    let hasMergeable = false;
    let hasLeftChange = false;
    let hasRightChange = false;
    let hasBothSame = false;
    let allUnchanged = true;
    let allDeleted = true;
    let allLeftDeleted = true;
    let allRightDeleted = true;

    for (const c of children) {
      if (
        (c.isContainerDir && c.state === "conflict") ||
        (!c.isContainerDir && c.resolution === "unresolved")
      ) {
        hasUnresolvedConflict = true;
      }
      if (c.state === "mergeable" || c.resolution === "merge-content") hasMergeable = true;
      if (c.state !== "unchanged") allUnchanged = false;
      if (
        c.resolution !== "delete" &&
        c.state !== "left-deleted" &&
        c.state !== "right-deleted" &&
        c.state !== "both-deleted"
      ) {
        allDeleted = false;
      }
      if (c.state !== "left-deleted") allLeftDeleted = false;
      if (c.state !== "right-deleted") allRightDeleted = false;

      if (
        c.state === "left-changed" ||
        c.state === "left-added" ||
        c.state === "left-deleted" ||
        (c.resolution === "take-left" && c.state === "conflict")
      ) {
        hasLeftChange = true;
      } else if (
        c.state === "right-changed" ||
        c.state === "right-added" ||
        c.state === "right-deleted" ||
        (c.resolution === "take-right" && c.state === "conflict")
      ) {
        hasRightChange = true;
      } else if (c.state === "both-same" || c.state === "both-added" || c.state === "both-deleted") {
        hasBothSame = true;
      }
    }

    if (hasUnresolvedConflict) {
      dir.state = "conflict";
      dir.why = "Contains unresolved conflicting descendant items.";
    } else if (allUnchanged) {
      dir.state = "unchanged";
      dir.why = "All descendants unchanged since Base.";
    } else if (allDeleted) {
      dir.state = allLeftDeleted ? "left-deleted" : allRightDeleted ? "right-deleted" : "both-deleted";
      dir.resolution = "delete";
      dir.why = "All descendants deleted.";
    } else if (hasMergeable || (hasLeftChange && hasRightChange)) {
      dir.state = "mergeable";
      dir.why = "Descendants merge cleanly from Left and Right.";
    } else if (hasLeftChange && !hasRightChange && !hasBothSame) {
      dir.state = dir.base ? "left-changed" : "left-added";
      dir.why = "Contains changes only on Left.";
    } else if (hasRightChange && !hasLeftChange && !hasBothSame) {
      dir.state = dir.base ? "right-changed" : "right-added";
      dir.why = "Contains changes only on Right.";
    } else if (hasBothSame && !hasLeftChange && !hasRightChange) {
      dir.state = dir.base ? "both-same" : "both-added";
      dir.why = "Descendants changed identically on both sides.";
    } else {
      dir.state = "mergeable";
      dir.why = "Descendants have non-conflicting changes.";
    }
  }

  return out;
}

export function finalizeMergePlan(
  entries: readonly FolderMergeEntry[],
  includeEmptyDirs: boolean,
  inputHash?: string
): FolderMergePlan {
  const counts = emptyMergeStateCounts();
  let unresolvedCount = 0;
  let actionableCount = 0;
  let conflictCount = 0;
  let bytesToWrite = 0;

  for (const e of entries) {
    counts[e.state] += 1;
    if (e.isContainerDir) continue;
    actionableCount += 1;
    if (
      e.state === "conflict" ||
      e.state === "delete-modify" ||
      e.state === "type-conflict"
    ) {
      conflictCount += 1;
    }
    if (e.resolution === "unresolved") {
      unresolvedCount += 1;
    } else if (e.resolution === "take-left" && e.left && e.kind === "file") {
      bytesToWrite += e.left.size;
    } else if (e.resolution === "take-right" && e.right && e.kind === "file") {
      bytesToWrite += e.right.size;
    } else if (e.resolution === "take-base" && e.base && e.kind === "file" && e.state !== "unchanged") {
      bytesToWrite += e.base.size;
    } else if (e.resolution === "merge-content" && e.mergedText !== undefined) {
      bytesToWrite += e.mergedText.length;
    }
  }

  return {
    entries: entries as FolderMergeEntry[],
    counts,
    unresolvedCount,
    actionableCount,
    conflictCount,
    bytesToWrite,
    inputHash: inputHash ?? buildInputHash(entries),
    includeEmptyDirs,
  };
}

/** Return valid resolutions for an entry so invalid choices (e.g. take-base when absent) are blocked. */
export function getValidMergeResolutions(entry: FolderMergeEntry): FolderMergeResolution[] {
  const valid: FolderMergeResolution[] = [];
  if (entry.left) valid.push("take-left");
  if (entry.base) valid.push("take-base");
  if (entry.right) valid.push("take-right");
  if (entry.contentMergeable && (entry.mergedText !== undefined || entry.state === "mergeable")) {
    valid.push("merge-content");
  }
  valid.push("delete");
  valid.push("unresolved");
  return valid;
}

/** Immutably apply a manual resolution to a single entry and re-compute rollups/counts. */
export function applyMergeResolution(
  plan: FolderMergePlan,
  path: string,
  resolution: FolderMergeResolution,
  extra?: {
    mergedText?: string;
    mergedEncoding?: string;
    mergedBom?: boolean;
    mergedLineEnding?: LineEnding;
    mergedFinalNewline?: boolean;
    hasConflictMarkers?: boolean;
  }
): FolderMergePlan {
  const next = plan.entries.map((entry) => {
    if (entry.path !== path) return entry;
    const valid = getValidMergeResolutions(
      extra?.mergedText !== undefined ? { ...entry, mergedText: extra.mergedText } : entry
    );
    if (!valid.includes(resolution)) {
      return entry;
    }
    return {
      ...entry,
      resolution,
      ...(extra?.mergedText !== undefined ? { mergedText: extra.mergedText } : {}),
      ...(extra?.mergedEncoding !== undefined ? { mergedEncoding: extra.mergedEncoding } : {}),
      ...(extra?.mergedBom !== undefined ? { mergedBom: extra.mergedBom } : {}),
      ...(extra?.mergedLineEnding !== undefined ? { mergedLineEnding: extra.mergedLineEnding } : {}),
      ...(extra?.mergedFinalNewline !== undefined ? { mergedFinalNewline: extra.mergedFinalNewline } : {}),
      ...(extra?.hasConflictMarkers !== undefined ? { hasConflictMarkers: extra.hasConflictMarkers } : {}),
    };
  });

  const rolled = rollupContainerDirectories(next);
  return finalizeMergePlan(rolled, plan.includeEmptyDirs, plan.inputHash);
}

/** Apply bulk actions (`auto-merge-safe`, `take-left-conflicts`, `take-right-conflicts`, `reset`). */
export function applyBulkMergeAction(
  plan: FolderMergePlan,
  action: FolderMergeBulkAction
): FolderMergePlan {
  const next = plan.entries.map((entry) => {
    if (entry.isContainerDir) return entry;

    switch (action) {
      case "auto-merge-safe": {
        if (entry.state === "mergeable" && entry.mergedText !== undefined) {
          return { ...entry, resolution: "merge-content" as const };
        }
        if (
          entry.resolution === "unresolved" &&
          entry.defaultResolution !== "unresolved"
        ) {
          return { ...entry, resolution: entry.defaultResolution };
        }
        return entry;
      }
      case "take-left-conflicts": {
        if (entry.resolution !== "unresolved") return entry;
        if (entry.left) return { ...entry, resolution: "take-left" as const };
        if (entry.deletedOn === "left") return { ...entry, resolution: "delete" as const };
        return entry;
      }
      case "take-right-conflicts": {
        if (entry.resolution !== "unresolved") return entry;
        if (entry.right) return { ...entry, resolution: "take-right" as const };
        if (entry.deletedOn === "right") return { ...entry, resolution: "delete" as const };
        return entry;
      }
      case "reset": {
        return {
          ...entry,
          resolution: entry.defaultResolution,
          hasConflictMarkers: undefined,
        };
      }
    }
  });

  const rolled = rollupContainerDirectories(next);
  return finalizeMergePlan(rolled, plan.includeEmptyDirs, plan.inputHash);
}

export function filterMergeEntries(
  entries: readonly FolderMergeEntry[],
  filter: FolderMergeFilter,
  searchQuery = ""
): FolderMergeEntry[] {
  const q = searchQuery.trim().toLowerCase();
  return entries.filter((entry) => {
    if (q && !entry.path.toLowerCase().includes(q)) return false;
    switch (filter) {
      case "all":
        return true;
      case "conflicts":
        return (
          entry.resolution === "unresolved" ||
          entry.state === "conflict" ||
          entry.state === "delete-modify" ||
          entry.state === "type-conflict"
        );
      case "changes":
        return entry.state !== "unchanged";
      case "left-changes":
        return (
          entry.state === "left-changed" ||
          entry.state === "left-added" ||
          entry.state === "left-deleted" ||
          entry.state === "both-same" ||
          entry.state === "both-added" ||
          entry.state === "both-deleted" ||
          entry.state === "mergeable" ||
          entry.state === "conflict" ||
          entry.state === "delete-modify" ||
          entry.state === "type-conflict"
        );
      case "right-changes":
        return (
          entry.state === "right-changed" ||
          entry.state === "right-added" ||
          entry.state === "right-deleted" ||
          entry.state === "both-same" ||
          entry.state === "both-added" ||
          entry.state === "both-deleted" ||
          entry.state === "mergeable" ||
          entry.state === "conflict" ||
          entry.state === "delete-modify" ||
          entry.state === "type-conflict"
        );
      case "mergeable":
        return entry.state === "mergeable" || entry.resolution === "merge-content";
      case "unchanged":
        return entry.state === "unchanged";
    }
  });
}

async function safeLstat(
  provider: FileSystemProvider,
  targetPath: FsPath,
  signal?: AbortSignal
): Promise<FsStat | null> {
  try {
    return await provider.stat(targetPath, { followSymlinks: false, signal });
  } catch (err) {
    if (err instanceof FsError && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

export function resolveOutputRootForMode(
  outputMode: FolderMergeOutputMode,
  leftRoot: FsPath,
  baseRoot: FsPath,
  rightRoot: FsPath,
  explicitOutputRoot: FsPath | undefined,
  caseSensitive: boolean
): FsPath {
  const target =
    outputMode === "left"
      ? leftRoot
      : outputMode === "right"
        ? rightRoot
        : explicitOutputRoot;

  if (!target) {
    throw new FsError("ENOENT", "Choose an output folder before merging.");
  }

  // Never allow mutating Base in any mode!
  if (
    isSelfOrDescendant(baseRoot, target, caseSensitive) ||
    isSelfOrDescendant(target, baseRoot, caseSensitive)
  ) {
    throw new FsError(
      "EPERM",
      "Base folder cannot be used as or overlap with the merge output folder.",
      { path: target }
    );
  }

  if (outputMode === "separate") {
    for (const inputRoot of [leftRoot, rightRoot]) {
      if (
        isSelfOrDescendant(inputRoot, target, caseSensitive) ||
        isSelfOrDescendant(target, inputRoot, caseSensitive)
      ) {
        throw new FsError(
          "EPERM",
          `Separate output folder "${target}" cannot overlap input folder "${inputRoot}". Switch to "Merge into Left" or "Merge into Right" explicitly.`,
          { path: target }
        );
      }
    }
  }

  return target;
}

async function buildConflictMarkerBytes(
  entry: FolderMergeEntry,
  leftRoot: FsPath,
  baseRoot: FsPath,
  rightRoot: FsPath,
  registry: ProviderRegistry,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  if (!entry.contentMergeable || entry.kind !== "file") return null;
  const leftResolved = entry.left ? registry.resolve(joinFsPath(leftRoot, entry.path)) : null;
  const rightResolved = entry.right ? registry.resolve(joinFsPath(rightRoot, entry.path)) : null;
  const baseResolved = entry.base ? registry.resolve(joinFsPath(baseRoot, entry.path)) : null;

  const [leftBytes, rightBytes, baseBytes] = await Promise.all([
    leftResolved ? readBytesSafe(leftResolved.provider, leftResolved.path, signal) : Promise.resolve(new Uint8Array(0)),
    rightResolved ? readBytesSafe(rightResolved.provider, rightResolved.path, signal) : Promise.resolve(new Uint8Array(0)),
    baseResolved ? readBytesSafe(baseResolved.provider, baseResolved.path, signal) : Promise.resolve(new Uint8Array(0)),
  ]);
  if (!leftBytes || !rightBytes || (baseResolved && !baseBytes)) return null;

  const baseDoc = baseResolved && baseBytes ? decodeText(baseBytes) : null;
  const leftDoc = leftResolved ? decodeText(leftBytes) : null;
  const rightDoc = rightResolved ? decodeText(rightBytes) : null;
  const fmt = chooseMergedTextFormat(baseDoc, leftDoc, rightDoc);
  const res = mergeThreeWay(baseDoc?.text ?? "", leftDoc?.text ?? "", rightDoc?.text ?? "");
  const textWithMarkers = serializeMergeResult(res, true);
  return encodeMergedText(textWithMarkers, fmt);
}

/**
 * Execute a confirmed `FolderMergePlan` (or non-mutating `dryRun`) through the #20
 * operation layer (`executeOperations`) with lock, root confinement, staging,
 * backup snapshots for in-place merges, and undo journal recording.
 */
export async function executeFolderMergePlan(
  plan: FolderMergePlan,
  leftRoot: FsPath,
  baseRoot: FsPath,
  rightRoot: FsPath,
  opts: FolderMergeExecuteOptions
): Promise<FolderMergeExecutionResult> {
  assertSessionUnlocked(opts.locked);

  const registry = opts.registry ?? fsRegistry;
  const criteria = opts.criteria ?? DEFAULT_FOLDER_CRITERIA;
  const caseSensitive = opts.caseSensitive ?? criteria.quick.caseSensitiveNames;
  const platform = opts.platform ?? "linux";
  const dryRun = Boolean(opts.dryRun);
  const toTrash = opts.toTrash ?? true;
  const trashMode = opts.trashMode ?? "local";
  const stopOnError = opts.stopOnError ?? false;
  const startedAt = Date.now();
  const batchId = nextMergeBatchId();

  // 1. Validate output root & mode confinement (never mutate base or overlap inputs in separate mode)
  const outputRoot = resolveOutputRootForMode(
    opts.outputMode,
    leftRoot,
    baseRoot,
    rightRoot,
    opts.outputRoot,
    caseSensitive
  );

  // 2. Confirm guards
  if (!dryRun && opts.confirmPreviewed !== true) {
    throw new FsError(
      "EPERM",
      "Folder merge preview must be confirmed before writing to the output folder."
    );
  }
  if (!dryRun && (opts.outputMode === "left" || opts.outputMode === "right") && opts.confirmInPlace !== true) {
    throw new FsError(
      "EPERM",
      `In-place merge into ${opts.outputMode} requires explicit confirmation.`
    );
  }

  // 3. Stale-plan hash guard
  if (opts.currentPlan && opts.currentPlan.inputHash !== plan.inputHash) {
    throw new FolderMergeStalePlanError();
  }

  // 4. Unresolved conflict guard
  const unresolvedEntries = plan.entries.filter((e) => !e.isContainerDir && e.resolution === "unresolved");
  if (unresolvedEntries.length > 0 && !opts.writeWithConflicts) {
    throw new FolderMergeUnresolvedError(unresolvedEntries.length);
  }

  // 5. Verify output provider exists and is writable
  const outResolved = registry.resolve(outputRoot);
  const outProvider = outResolved.provider;
  if (!outProvider.capabilities.has("write")) {
    throw new FsError(
      "EPERM",
      `Output provider "${outProvider.label}" is read-only and cannot be used as a merge target.`,
      { path: outputRoot }
    );
  }

  // Ensure output root directory exists (or can be created if separate & new)
  const outRootStat = await safeLstat(outProvider, outResolved.path, opts.signal);
  if (outRootStat && outRootStat.kind !== "dir") {
    throw new FsError("ENOTDIR", `Output path "${outputRoot}" is not a directory.`, { path: outputRoot });
  }
  if (!outRootStat && !dryRun && outProvider.mkdir && outProvider.capabilities.has("mkdir")) {
    await outProvider.mkdir(outResolved.path, { recursive: true, signal: opts.signal });
  }

  const allRoots = [leftRoot, baseRoot, rightRoot, outputRoot];
  const baseCanRead = registry.resolve(baseRoot).provider.capabilities.has("read");
  const emitProgress = (
    phase: FolderMergeExecutionProgress["phase"],
    completedItems: number,
    totalItems: number,
    bytesTransferred: number,
    currentPath: string
  ) => {
    opts.onProgress?.({
      phase,
      completedItems,
      totalItems,
      bytesTransferred,
      totalBytes: plan.bytesToWrite,
      currentPath,
      elapsedMs: Date.now() - startedAt,
    });
  };

  emitProgress("preflight", 0, plan.actionableCount, 0, "");

  // Build planned operations per category
  const cleanupOps: FolderOperation[] = [];
  const mkdirOps: FolderOperation[] = [];
  const copyOps: FolderOperation[] = [];
  const writeOps: FolderOperation[] = [];
  const deleteOps: FolderOperation[] = [];

  const opMeta = new WeakMap<FolderOperation, { entry: FolderMergeEntry; actionTag: "copy" | "merge-text" | "markers" | "mkdir" | "delete" | "cleanup" }>();
  const skippedConflicts: Array<{ path: string; state: FolderMergeState; reason: string }> = [];
  const conflictManifestItems: Array<{ path: string; state: FolderMergeState; reason: string; markersWritten: boolean }> = [];
  const survivingPaths = new Set<string>();

  for (const entry of plan.entries) {
    checkAborted(opts.signal, entry.path);
    if (entry.isContainerDir) {
      if (entry.resolution !== "delete") {
        survivingPaths.add(keyFor(entry.path, caseSensitive));
      }
      continue;
    }

    const outTarget = joinFsPath(outResolved.path, entry.path);

    // Handle unresolved entries under `writeWithConflicts`
    if (entry.resolution === "unresolved") {
      if (entry.contentMergeable && entry.kind === "file") {
        const markerBytes = await buildConflictMarkerBytes(
          entry,
          leftRoot,
          baseRoot,
          rightRoot,
          registry,
          opts.signal
        );
        if (markerBytes) {
          survivingPaths.add(keyFor(entry.path, caseSensitive));
          const op: FolderOperation = {
            kind: "write",
            path: outTarget,
            data: markerBytes,
            overwrite: "replace",
          };
          writeOps.push(op);
          opMeta.set(op, { entry, actionTag: "markers" });
          conflictManifestItems.push({
            path: entry.path,
            state: entry.state,
            reason: entry.conflictReason ?? entry.why,
            markersWritten: true,
          });
          continue;
        }
      }
      const reason = entry.conflictReason ?? entry.why;
      skippedConflicts.push({ path: entry.path, state: entry.state, reason });
      conflictManifestItems.push({
        path: entry.path,
        state: entry.state,
        reason,
        markersWritten: false,
      });
      continue;
    }

    if (entry.resolution === "delete") {
      if (outRootStat) {
        const existingOut = await safeLstat(outProvider, outTarget, opts.signal);
        if (existingOut) {
          const op: FolderOperation = {
            kind: "delete",
            path: outTarget,
            recursive: existingOut.kind === "dir",
            toTrash,
          };
          deleteOps.push(op);
          opMeta.set(op, { entry, actionTag: "delete" });
        }
      }
      continue;
    }

    // Determine source for take-left / take-right / take-base
    if (
      entry.resolution === "take-left" ||
      entry.resolution === "take-right" ||
      entry.resolution === "take-base"
    ) {
      // In-place optimization: taking the side we are writing into is a no-op!
      if (
        (opts.outputMode === "left" && entry.resolution === "take-left") ||
        (opts.outputMode === "right" && entry.resolution === "take-right") ||
        ((opts.outputMode === "left" || opts.outputMode === "right") &&
          entry.resolution === "take-base" &&
          entry.state === "unchanged")
      ) {
        survivingPaths.add(keyFor(entry.path, caseSensitive));
        continue;
      }

      const sourceSlot: "left" | "right" | "base" =
        entry.resolution === "take-left"
          ? "left"
          : entry.resolution === "take-right"
            ? "right"
            : "base";
      const sourceStat =
        sourceSlot === "left" ? entry.left : sourceSlot === "right" ? entry.right : entry.base;

      if (!sourceStat) {
        // Chosen side didn't have this path -> delete from output if present
        if (outRootStat) {
          const existingOut = await safeLstat(outProvider, outTarget, opts.signal);
          if (existingOut) {
            const op: FolderOperation = {
              kind: "delete",
              path: outTarget,
              recursive: existingOut.kind === "dir",
              toTrash,
            };
            deleteOps.push(op);
            opMeta.set(op, { entry, actionTag: "delete" });
          }
        }
        continue;
      }

      survivingPaths.add(keyFor(entry.path, caseSensitive));

      // Check existing output path for kind mismatch (e.g. type-conflict resolution)
      const existingOut = outRootStat ? await safeLstat(outProvider, outTarget, opts.signal) : null;
      if (existingOut && existingOut.kind !== sourceStat.kind) {
        const cleanOp: FolderOperation = {
          kind: "delete",
          path: outTarget,
          recursive: existingOut.kind === "dir",
          toTrash,
        };
        cleanupOps.push(cleanOp);
        opMeta.set(cleanOp, { entry, actionTag: "cleanup" });
      }

      if (sourceStat.kind === "dir") {
        // Copy full directory tree when resolving a type-conflict directory, or mkdir for empty dir
        if (entry.state === "type-conflict") {
          const srcRoot = sourceSlot === "left" ? leftRoot : sourceSlot === "right" ? rightRoot : baseRoot;
          const op: FolderOperation = {
            kind: "copy",
            from: joinFsPath(srcRoot, entry.path),
            to: outTarget,
            overwrite: "replace",
          };
          copyOps.push(op);
          opMeta.set(op, { entry, actionTag: "copy" });
        } else if (!existingOut || existingOut.kind !== "dir") {
          const op: FolderOperation = { kind: "mkdir", path: outTarget };
          mkdirOps.push(op);
          opMeta.set(op, { entry, actionTag: "mkdir" });
        }
        continue;
      }

      // If unchanged in separate output and destination already has an identical file, skip redundant write
      if (
        opts.outputMode === "separate" &&
        entry.state === "unchanged" &&
        existingOut &&
        existingOut.kind === "file"
      ) {
        const quick = evaluateQuickTest(
          statToSideInfo(sourceStat),
          statToSideInfo(existingOut),
          criteria
        );
        if (quick.result === "equal") {
          continue;
        }
      }

      const effectiveSourceRoot =
        sourceSlot === "left"
          ? leftRoot
          : sourceSlot === "right"
            ? rightRoot
            : baseCanRead
              ? baseRoot
              : entry.left
                ? leftRoot
                : rightRoot;

      const op: FolderOperation = {
        kind: "copy",
        from: joinFsPath(effectiveSourceRoot, entry.path),
        to: outTarget,
        overwrite: "replace",
      };
      copyOps.push(op);
      opMeta.set(op, { entry, actionTag: "copy" });
      continue;
    }

    if (entry.resolution === "merge-content") {
      if (entry.mergedText === undefined) {
        throw new FsError("EPERM", `Missing merged text for "${entry.path}".`, { path: entry.path });
      }
      survivingPaths.add(keyFor(entry.path, caseSensitive));
      const existingOut = outRootStat ? await safeLstat(outProvider, outTarget, opts.signal) : null;
      if (existingOut && existingOut.kind === "dir") {
        const cleanOp: FolderOperation = {
          kind: "delete",
          path: outTarget,
          recursive: true,
          toTrash,
        };
        cleanupOps.push(cleanOp);
        opMeta.set(cleanOp, { entry, actionTag: "cleanup" });
      }
      const data = encodeMergedText(entry.mergedText, {
        encoding: entry.mergedEncoding,
        bom: entry.mergedBom,
        lineEnding: entry.mergedLineEnding,
        finalNewline: entry.mergedFinalNewline,
      });
      const op: FolderOperation = {
        kind: "write",
        path: outTarget,
        data,
        overwrite: "replace",
      };
      writeOps.push(op);
      opMeta.set(op, { entry, actionTag: entry.hasConflictMarkers ? "markers" : "merge-text" });
    }
  }

  // Write `.twincraft-conflicts.json` manifest when requested and conflicts remain
  if (opts.writeWithConflicts && opts.writeConflictManifest && conflictManifestItems.length > 0) {
    const manifestBytes = new TextEncoder().encode(
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          outputMode: opts.outputMode,
          conflicts: conflictManifestItems,
        },
        null,
        2
      ) + "\n"
    );
    writeOps.push({
      kind: "write",
      path: joinFsPath(outResolved.path, ".twincraft-conflicts.json"),
      data: manifestBytes,
      overwrite: "replace",
    });
  }

  // Mirror output: delete extra files in outputRoot NOT in survivingPaths (never enabled by default)
  if (opts.mirrorOutput && outRootStat) {
    const outWalk = await walkProviderSide({
      provider: outProvider,
      rootPath: outResolved.path,
      options: {
        include_subfolders: true,
        include_hidden: true,
        respect_gitignore: false,
        compare_contents: false,
        respect_case: caseSensitive,
        file_filter: "",
        exclude_filter: "",
        criteria,
      },
      criteria,
      passesFilter: () => true,
      signal: opts.signal,
    });
    for (const f of outWalk.files) {
      if (f.relPath === ".twincraft-conflicts.json") continue;
      if (!survivingPaths.has(keyFor(f.relPath, caseSensitive))) {
        deleteOps.push({
          kind: "delete",
          path: joinFsPath(outResolved.path, f.relPath),
          recursive: false,
          toTrash,
        });
      }
    }
    const extraDirs = outWalk.dirs
      .filter((d) => !survivingPaths.has(keyFor(d, caseSensitive)))
      .sort((a, b) => b.split("/").length - a.split("/").length);
    for (const d of extraDirs) {
      deleteOps.push({
        kind: "delete",
        path: joinFsPath(outResolved.path, d),
        recursive: true,
        toTrash,
      });
    }
  }

  // Sort mkdirs shallowest-first, deletes deepest-first
  mkdirOps.sort((a, b) => {
    const da = "path" in a ? a.path.split("/").length : 0;
    const db = "path" in b ? b.path.split("/").length : 0;
    return da - db;
  });
  deleteOps.sort((a, b) => {
    const da = "path" in a ? a.path.split("/").length : 0;
    const db = "path" in b ? b.path.split("/").length : 0;
    return db - da;
  });

  const allPlannedOps = [...cleanupOps, ...mkdirOps, ...copyOps, ...writeOps, ...deleteOps];

  if (!dryRun && deleteOps.length + cleanupOps.length > 0 && !toTrash && !opts.confirmPermanentDelete) {
    throw new FsError(
      "EPERM",
      "Permanent deletion requires explicit confirmation (`confirmPermanentDelete: true`)."
    );
  }

  // Dry-run path via planOperations
  if (dryRun) {
    const preflight = await planOperations(allPlannedOps, {
      roots: allRoots,
      caseSensitive,
      locked: opts.locked,
      platform,
      registry,
      criteria,
      checkFreeSpace: true,
      signal: opts.signal,
    });
    const failedItems: FolderMergeItemResult[] = preflight.errors.map((err) => ({
      path: "",
      action: "unresolved",
      outcome: "failed",
      error: { code: "EPERM", message: err },
    }));
    return {
      batchId,
      outputMode: opts.outputMode,
      outputRoot,
      dryRun: true,
      cancelled: false,
      staged: false,
      counts: { ...plan.counts },
      executed: {
        copied: copyOps.length,
        mergedText: writeOps.filter((op) => opMeta.get(op)?.actionTag === "merge-text").length,
        conflictMarkers: writeOps.filter((op) => opMeta.get(op)?.actionTag === "markers").length,
        mkdir: mkdirOps.length,
        deleted: deleteOps.length,
        skipped: skippedConflicts.length,
        failed: failedItems.length,
        cancelled: 0,
      },
      bytesTransferred: preflight.summary.bytes ?? 0,
      elapsedMs: Date.now() - startedAt,
      writtenPaths: [],
      skippedConflicts,
      failedItems,
      itemResults: [],
    };
  }

  // Pre-merge backup snapshot when mutating Left or Right in-place
  let backupSnapshot: FolderMergeExecutionResult["backupSnapshot"];
  if ((opts.outputMode === "left" || opts.outputMode === "right") && opts.createBackupSnapshot !== false) {
    emitProgress("backup", 0, allPlannedOps.length, 0, outputRoot);
    const snap = await captureSnapshotBlob(outputRoot, {
      includeCrc32: true,
      followSymlinks: criteria.followSymlinks !== "never",
      includeEmptyDirs: true,
      includeHidden: true,
      tool: "twincraft-folder-merge-backup",
      registry,
      signal: opts.signal,
    });
    let snapPath: FsPath | undefined;
    if (outProvider.write && outProvider.capabilities.has("write")) {
      const trashBatchDir = joinFsPath(outResolved.path, ".twincraft-trash", batchId);
      snapPath = joinFsPath(trashBatchDir, "pre-merge-backup.twincraft-snap.json.gz");
      if (outProvider.mkdir && outProvider.capabilities.has("mkdir")) {
        await outProvider.mkdir(trashBatchDir, { recursive: true, signal: opts.signal }).catch(() => {});
      }
      await outProvider.write(snapPath, snap.bytes, { signal: opts.signal }).catch(() => {
        snapPath = undefined;
      });
    }
    backupSnapshot = {
      ...(snapPath ? { path: snapPath } : {}),
      bytes: snap.bytes,
      summary: snap.summary,
    };
  }

  const baseExecOpts = {
    roots: allRoots,
    caseSensitive,
    locked: opts.locked,
    platform,
    registry,
    criteria,
    signal: opts.signal,
    stopOnError,
    preserveTimestamps: opts.preserveTimestamps ?? true,
    preservePermissions: opts.preservePermissions ?? true,
    trashMode,
    confirmPermanentDelete: opts.confirmPermanentDelete,
  };

  const allJournalEntries: JournalEntry[] = [];
  const itemResults: FolderMergeItemResult[] = [];
  const failedItems: FolderMergeItemResult[] = [];
  const writtenPaths: string[] = [];
  let bytesTransferred = 0;
  let copiedCount = 0;
  let mergedTextCount = 0;
  let markersCount = 0;
  let mkdirCount = 0;
  let deletedCount = 0;
  let skippedCount = skippedConflicts.length;
  let cancelledCount = 0;
  let anyCancelled = false;
  let stopped = false;

  const recordOutcome = (res: OperationResult) => {
    const meta = opMeta.get(res.operation);
    const entry = meta?.entry;
    const relPath =
      entry?.path ??
      ("to" in res.operation
        ? res.operation.to
        : "path" in res.operation
          ? res.operation.path
          : "");
    const itemRes: FolderMergeItemResult = {
      path: relPath,
      action: entry?.resolution ?? "unresolved",
      outcome: res.status,
      ...(res.stats?.bytes !== undefined ? { bytes: res.stats.bytes } : {}),
      ...(res.error ? { error: { code: res.error.code, message: res.error.message } } : {}),
    };
    itemResults.push(itemRes);
    if (res.status === "done") {
      if (meta?.actionTag === "copy") {
        copiedCount += 1;
        writtenPaths.push(relPath);
      } else if (meta?.actionTag === "merge-text") {
        mergedTextCount += 1;
        writtenPaths.push(relPath);
      } else if (meta?.actionTag === "markers") {
        markersCount += 1;
        writtenPaths.push(relPath);
      } else if (meta?.actionTag === "mkdir") {
        mkdirCount += 1;
        writtenPaths.push(relPath);
      } else if (meta?.actionTag === "delete") {
        deletedCount += 1;
      }
      bytesTransferred += res.stats?.bytes ?? 0;
    } else if (res.status === "skipped") {
      skippedCount += 1;
    } else if (res.status === "failed") {
      failedItems.push(itemRes);
      if (stopOnError) stopped = true;
    } else if (res.status === "cancelled") {
      cancelledCount += 1;
      anyCancelled = true;
    }
  };

  // Staging for separate output when provider supports `move`
  const canStageSeparate =
    opts.outputMode === "separate" &&
    outProvider.capabilities.has("move") &&
    outProvider.capabilities.has("mkdir") &&
    outProvider.capabilities.has("remove") &&
    copyOps.length + writeOps.length > 0;

  let stagedUsed = false;

  // Phase 1: Cleanup kind-mismatched paths at destination
  if (cleanupOps.length > 0 && !stopped && !opts.signal?.aborted) {
    const cleanRes = await executeOperations(cleanupOps, { ...baseExecOpts, concurrency: 1 });
    allJournalEntries.push(...cleanRes.journalEntries);
    if (cleanRes.cancelled) anyCancelled = true;
    for (const r of cleanRes.results) {
      if (r && r.status !== "done") recordOutcome(r);
      if (r?.status === "failed") stopped = true;
    }
  }

  // Phase 2: Create empty directories
  if (mkdirOps.length > 0 && !stopped && !anyCancelled && !opts.signal?.aborted) {
    emitProgress("mkdir", 0, allPlannedOps.length, bytesTransferred, "");
    const mkdirRes = await executeOperations(mkdirOps, { ...baseExecOpts, concurrency: 1 });
    allJournalEntries.push(...mkdirRes.journalEntries);
    if (mkdirRes.cancelled) anyCancelled = true;
    for (const r of mkdirRes.results) if (r) recordOutcome(r);
  }

  // Phase 3: Write/Copy files (staged via `.twincraft-merge-<id>` for separate output when supported)
  const fileOps = [...copyOps, ...writeOps];
  if (fileOps.length > 0 && !stopped && !anyCancelled && !opts.signal?.aborted) {
    if (canStageSeparate) {
      stagedUsed = true;
      const stagingRoot = joinFsPath(outResolved.path, `.twincraft-merge-${batchId}`);
      await outProvider.mkdir!(stagingRoot, { recursive: true, signal: opts.signal });

      const outPrefix = outResolved.path.endsWith("/") ? outResolved.path : `${outResolved.path}/`;
      const toStagingPath = (finalDest: FsPath): FsPath => {
        const rel = finalDest.startsWith(outPrefix) ? finalDest.slice(outPrefix.length) : finalDest;
        return joinFsPath(stagingRoot, rel);
      };

      const stagedOps: FolderOperation[] = [];
      const stagedToFinal: Array<{ stagedPath: FsPath; finalPath: FsPath; origOp: FolderOperation }> = [];
      for (const op of fileOps) {
        if (op.kind === "copy" || op.kind === "write") {
          const finalPath = op.kind === "copy" ? op.to : op.path;
          const stagedPath = toStagingPath(finalPath);
          const stagedOp: FolderOperation =
            op.kind === "copy"
              ? { ...op, to: stagedPath }
              : { ...op, path: stagedPath };
          stagedOps.push(stagedOp);
          stagedToFinal.push({ stagedPath, finalPath, origOp: op });
        }
      }

      try {
        emitProgress("stage", 0, stagedOps.length, bytesTransferred, stagingRoot);
        const stageRes = await executeOperations(stagedOps, {
          ...baseExecOpts,
          concurrency: opts.concurrency ?? 4,
          onProgress: (p) => {
            emitProgress("stage", p.completedOps, stagedOps.length, p.bytesTransferred, p.currentPath);
          },
        });
        if (stageRes.cancelled) anyCancelled = true;

        // Collect successful staged files to move atomically into place
        const moveOps: FolderOperation[] = [];
        const moveMeta = new Map<FolderOperation, FolderOperation>();
        for (let i = 0; i < stagedToFinal.length; i++) {
          const sr = stageRes.results[i];
          const pair = stagedToFinal[i];
          if (!sr || sr.status !== "done") {
            if (sr) {
              recordOutcome({ ...sr, operation: pair.origOp });
            }
            continue;
          }
          const mv: FolderOperation = {
            kind: "move",
            from: pair.stagedPath,
            to: pair.finalPath,
            overwrite: "replace",
          };
          moveOps.push(mv);
          moveMeta.set(mv, pair.origOp);
        }

        if (moveOps.length > 0 && !stopped && !anyCancelled && !opts.signal?.aborted) {
          emitProgress("commit", 0, moveOps.length, bytesTransferred, "");
          const commitRes = await executeOperations(moveOps, {
            ...baseExecOpts,
            concurrency: 1,
          });
          if (commitRes.cancelled) anyCancelled = true;

          for (let i = 0; i < moveOps.length; i++) {
            const cr = commitRes.results[i];
            const origOp = moveMeta.get(moveOps[i])!;
            if (!cr) continue;
            // Record clean undo entry in terms of finalPath (delete new file, or restore backup from trash)
            if (cr.status === "done") {
              const correspondingJournal = commitRes.journalEntries.find(
                (je) => je.operation === moveOps[i]
              );
              if (correspondingJournal) {
                const inverseOp: FolderOperation = correspondingJournal.restoreBackup
                  ? correspondingJournal.restoreBackup
                  : { kind: "delete", path: (moveOps[i] as Extract<FolderOperation, { kind: "move" }>).to, recursive: true, toTrash: false };
                allJournalEntries.push({
                  ...correspondingJournal,
                  batchId,
                  operation: origOp.kind === "write" ? { ...origOp, data: undefined } : origOp,
                  inverse: inverseOp,
                  restoreBackup: undefined,
                });
              }
            }
            recordOutcome({ ...cr, operation: origOp });
          }
        }
      } finally {
        await outProvider.remove!(stagingRoot, { recursive: true }).catch(() => {});
      }
    } else {
      emitProgress("write", 0, fileOps.length, bytesTransferred, "");
      const writeRes = await executeOperations(fileOps, {
        ...baseExecOpts,
        concurrency: opts.concurrency ?? 4,
        onProgress: (p) => {
          emitProgress("write", p.completedOps, fileOps.length, p.bytesTransferred, p.currentPath);
        },
      });
      allJournalEntries.push(...writeRes.journalEntries);
      if (writeRes.cancelled) anyCancelled = true;
      for (const r of writeRes.results) if (r) recordOutcome(r);
    }
  }

  // Phase 4: Deletes LAST — skipped if any write/copy failed or cancelled
  if (deleteOps.length > 0) {
    if (failedItems.length > 0 || stopped || anyCancelled || opts.signal?.aborted) {
      for (const op of deleteOps) {
        const meta = opMeta.get(op);
        itemResults.push({
          path: meta?.entry.path ?? ("path" in op ? op.path : ""),
          action: "delete",
          outcome: failedItems.length > 0 ? "skipped" : "cancelled",
          error: {
            code: failedItems.length > 0 ? "EPERM" : "ECANCELED",
            message:
              failedItems.length > 0
                ? "Skipped deletion because one or more write operations failed."
                : "Merge was cancelled before deletions.",
          },
        });
        if (failedItems.length > 0) skippedCount += 1;
        else cancelledCount += 1;
      }
    } else {
      emitProgress("delete", 0, deleteOps.length, bytesTransferred, "");
      const delRes = await executeOperations(deleteOps, { ...baseExecOpts, concurrency: 1 });
      allJournalEntries.push(...delRes.journalEntries);
      if (delRes.cancelled) anyCancelled = true;
      for (const r of delRes.results) if (r) recordOutcome(r);
    }
  }

  let journalBatchId: string | undefined;
  if (opts.journal && allJournalEntries.length > 0) {
    const recorded = opts.journal.recordBatch({
      batchId,
      label: `Folder merge -> ${outputRoot}`,
      at: startedAt,
      entries: allJournalEntries.map((je) => ({ ...je, batchId })),
      roots: allRoots,
    });
    journalBatchId = recorded?.batchId;
  }

  return {
    batchId,
    outputMode: opts.outputMode,
    outputRoot,
    dryRun: false,
    cancelled: anyCancelled || Boolean(opts.signal?.aborted),
    staged: stagedUsed,
    counts: { ...plan.counts },
    executed: {
      copied: copiedCount,
      mergedText: mergedTextCount,
      conflictMarkers: markersCount,
      mkdir: mkdirCount,
      deleted: deletedCount,
      skipped: skippedCount,
      failed: failedItems.length,
      cancelled: cancelledCount,
    },
    bytesTransferred,
    elapsedMs: Date.now() - startedAt,
    writtenPaths,
    skippedConflicts,
    failedItems,
    itemResults,
    ...(journalBatchId ? { journalBatchId } : {}),
    ...(backupSnapshot ? { backupSnapshot } : {}),
  };
}

export function buildFolderMergeReportData(params: {
  plan: FolderMergePlan;
  result?: FolderMergeExecutionResult | null;
  leftRoot: string;
  baseRoot: string;
  rightRoot: string;
  outputRoot: string;
  outputMode: FolderMergeOutputMode;
}): FolderMergeReportData {
  const { plan, result, leftRoot, baseRoot, rightRoot, outputRoot, outputMode } = params;
  return {
    kind: "folder-merge-report",
    generatedAt: new Date().toISOString(),
    leftRoot,
    baseRoot,
    rightRoot,
    outputRoot,
    outputMode,
    dryRun: result?.dryRun ?? true,
    cancelled: result?.cancelled ?? false,
    durationMs: result?.elapsedMs ?? 0,
    bytesTransferred: result?.bytesTransferred ?? 0,
    counts: { ...plan.counts },
    unresolvedCount: plan.unresolvedCount,
    ...(result ? { executed: { ...result.executed } } : {}),
    writtenPaths: result?.writtenPaths ?? [],
    skippedConflicts: result?.skippedConflicts ?? [],
    errors: (result?.failedItems ?? []).map((f) => ({
      path: f.path,
      code: f.error?.code,
      message: f.error?.message ?? "Unknown error",
    })),
    entries: plan.entries.map((e) => ({
      path: e.path,
      kind: e.kind,
      state: e.state,
      resolution: e.resolution,
      why: e.why,
      ...(e.conflictReason ? { conflictReason: e.conflictReason } : {}),
    })),
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderFolderMergeReport(
  data: FolderMergeReportData,
  format: FolderMergeReportFormat
): string {
  if (format === "json") {
    return JSON.stringify(data, null, 2);
  }
  if (format === "text") {
    const lines: string[] = [
      "TwinCraft Three-Way Folder Merge Report",
      `Generated: ${data.generatedAt}`,
      `Left: ${data.leftRoot}`,
      `Base: ${data.baseRoot}`,
      `Right: ${data.rightRoot}`,
      `Output (${data.outputMode}): ${data.outputRoot}`,
      `Duration: ${data.durationMs} ms · Bytes transferred: ${data.bytesTransferred}`,
      `Unresolved conflicts: ${data.unresolvedCount}`,
      `State counts: ${ALL_FOLDER_MERGE_STATES.map((s) => `${s}=${data.counts[s]}`).join(", ")}`,
    ];
    if (data.executed) {
      lines.push(
        `Executed: copied=${data.executed.copied}, mergedText=${data.executed.mergedText}, conflictMarkers=${data.executed.conflictMarkers}, mkdir=${data.executed.mkdir}, deleted=${data.executed.deleted}, skipped=${data.executed.skipped}, failed=${data.executed.failed}`
      );
    }
    if (data.errors.length > 0) {
      lines.push("Errors:");
      for (const e of data.errors) {
        lines.push(`  [ERROR] ${e.path}: ${e.code ? `${e.code} ` : ""}${e.message}`);
      }
    }
    lines.push("Entries:");
    for (const item of data.entries) {
      lines.push(`  [${item.state}] ${item.path} -> ${item.resolution} (${item.why})`);
    }
    return lines.join("\n") + "\n";
  }

  const rowsHtml = data.entries
    .map(
      (e) => `<tr>
  <td><code>${escapeHtml(e.path)}</code></td>
  <td>${escapeHtml(e.kind)}</td>
  <td>${escapeHtml(e.state)}</td>
  <td><code>${escapeHtml(e.resolution)}</code></td>
  <td>${escapeHtml(e.conflictReason ?? e.why)}</td>
</tr>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>TwinCraft Folder Merge Report</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #1f2937; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0; font-size: 13px; }
  th, td { border: 1px solid #d1d5db; padding: 6px 8px; text-align: left; }
  th { background: #f3f4f6; }
</style>
</head>
<body>
<h1>TwinCraft Three-Way Folder Merge Report</h1>
<p><strong>Generated:</strong> ${escapeHtml(data.generatedAt)} · <strong>Mode:</strong> ${escapeHtml(data.outputMode)}${data.dryRun ? " (Dry Run)" : ""}</p>
<p><strong>Left:</strong> <code>${escapeHtml(data.leftRoot)}</code><br/><strong>Base:</strong> <code>${escapeHtml(data.baseRoot)}</code><br/><strong>Right:</strong> <code>${escapeHtml(data.rightRoot)}</code><br/><strong>Output:</strong> <code>${escapeHtml(data.outputRoot)}</code></p>
<ul>
  <li>Duration: ${data.durationMs} ms · Bytes transferred: ${data.bytesTransferred}</li>
  <li>Unresolved conflicts: ${data.unresolvedCount}</li>
</ul>
<table>
<thead><tr><th>Path</th><th>Kind</th><th>State</th><th>Resolution</th><th>Details</th></tr></thead>
<tbody>
${rowsHtml}
</tbody>
</table>
</body>
</html>
`;
}

export { toFsError };
