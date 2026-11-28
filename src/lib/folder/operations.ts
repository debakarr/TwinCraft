/**
 * Provider-based folder file operations: planning, validation, safe execution,
 * conflict handling, reversible trash, and undo integration (issue #20).
 *
 * Safety guarantees (DATA-LOSS PATH):
 * 1. Enforces `assertSessionUnlocked` inside the operation layer, never UI-only.
 * 2. Preflights and never overwrites or permanently deletes silently (`overwrite`
 *    defaults to `"ask"`; permanent delete requires `confirmPermanentDelete: true`).
 * 3. Confines every target path to authorized `roots` (rejects `..` traversal,
 *    NUL bytes, and symlinks pointing outside the authorized root).
 * 4. Stages writes to a temp sibling (`.twincraft-tmp-*`) and commits atomically,
 *    preserving pre-existing files on error or cancellation.
 * 5. Rollback and undo only touch what the operation itself created or moved.
 * 6. Prefers reversible `.twincraft-trash/<batchId>/` or OS `trash()` over
 *    permanent delete.
 * 7. Cancellable via `AbortSignal` with truthful partial-progress reporting.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { checkAborted, FsError, toFsError } from "@/lib/fs/errors";
import {
  basenameFsPath,
  fsRegistry,
  joinFsPath,
  parentFsPath,
  parseFsPath,
} from "@/lib/fs/registry";
import type { FileSystemProvider, FsPath, FsStat, ProviderRegistry } from "@/lib/fs/types";
import type { EntryStatus } from "@/types";
import { DEFAULT_FOLDER_CRITERIA, type FolderCriteria } from "./criteria";
import {
  buildEntrySideInfo,
  combineVerdict,
  compareContentFromProviders,
  evaluateQuickTest,
  shouldRunContentTest,
} from "./engine";
import {
  type JournalEntry,
  type UndoBatchOutcome,
  type UndoJournal,
} from "./undoJournal";

export type OverwritePolicy = "ask" | "replace" | "skip" | "if-newer" | "if-different";

export type FolderOperation =
  | { kind: "copy"; from: FsPath; to: FsPath; overwrite: OverwritePolicy }
  | { kind: "move"; from: FsPath; to: FsPath; overwrite: OverwritePolicy }
  | { kind: "delete"; path: FsPath; recursive: boolean; toTrash: boolean }
  | { kind: "mkdir"; path: FsPath }
  | { kind: "rename"; from: FsPath; to: FsPath; caseOnly?: boolean }
  | { kind: "touch"; path: FsPath; mtimeMs: number }
  | { kind: "chmod"; path: FsPath; mode: number }
  | { kind: "duplicate"; path: FsPath; suffix?: string }
  | {
      kind: "write";
      path: FsPath;
      data?: Uint8Array;
      overwrite: OverwritePolicy;
      mode?: number;
      mtimeMs?: number;
    };

export interface OperationResult {
  operation: FolderOperation;
  status: "done" | "skipped" | "failed" | "cancelled";
  error?: FsError;
  /** For copy/move/duplicate: bytes transferred and duration. */
  stats?: { bytes?: number; elapsedMs: number };
  /** Concrete destination path created or modified (useful for duplicate / case resolution). */
  actualDestination?: FsPath;
  /** Local `.twincraft-trash/` path when deleted to reversible trash. */
  trashPath?: FsPath;
  /** Inverse operation recorded for undo, or `null` when not reversible. */
  inverse?: FolderOperation | null;
}

export interface OperationConflict {
  opIndex: number;
  operation: FolderOperation;
  from: FsPath;
  to: FsPath;
  sourceStat: FsStat;
  destStat: FsStat;
  isDestNewer: boolean;
  comparisonStatus?: EntryStatus;
}

export interface OperationPlan {
  operations: FolderOperation[];
  warnings: string[];
  errors: string[];
  conflicts: OperationConflict[];
  summary: {
    copy: number;
    move: number;
    delete: number;
    mkdir: number;
    rename?: number;
    touch?: number;
    chmod?: number;
    duplicate?: number;
    write?: number;
    bytes?: number;
  };
  deleteTotals?: {
    files: number;
    dirs: number;
    bytes: number;
  };
}

export interface PlanOperationsContext {
  roots: FsPath[];
  caseSensitive: boolean;
  locked?: boolean;
  platform?: "win32" | "darwin" | "linux";
  registry?: ProviderRegistry;
  criteria?: FolderCriteria;
  checkFreeSpace?: boolean;
  signal?: AbortSignal;
}

export interface ConflictResolution {
  action: "replace" | "skip" | "cancel";
  applyToAll?: boolean;
  /** Optional policy override when user chooses "Overwrite if newer" / "if different" for all. */
  policyForAll?: Exclude<OverwritePolicy, "ask">;
}

export interface BatchProgress {
  completedOps: number;
  totalOps: number;
  completedFiles: number;
  totalFiles: number;
  bytesTransferred: number;
  totalBytes: number;
  currentPath: string;
  elapsedMs: number;
}

export interface ExecuteOperationsOptions {
  roots: FsPath[];
  caseSensitive: boolean;
  locked?: boolean;
  platform?: "win32" | "darwin" | "linux";
  registry?: ProviderRegistry;
  criteria?: FolderCriteria;
  signal?: AbortSignal;
  /** Max concurrent independent file copies (default 4). */
  concurrency?: number;
  /** Stop batch on first error (default false: continue and summarize). */
  stopOnError?: boolean;
  /** Preserve modification timestamps when provider supports `utimes` (default true). */
  preserveTimestamps?: boolean;
  /** Preserve POSIX mode when provider supports `chmod` (default true). */
  preservePermissions?: boolean;
  /**
   * Trash strategy for `delete` with `toTrash: true`:
   * - `"local"` (default): move to `<root>/.twincraft-trash/<batchId>/` (fully reversible via undo).
   * - `"os"`: use `provider.trash()` when available, falling back to `.twincraft-trash/` on `EPERM`.
   */
  trashMode?: "local" | "os";
  /** Explicit confirmation guard required for permanent delete (`toTrash: false`). */
  confirmPermanentDelete?: boolean;
  /** Label for the undo journal batch. */
  batchLabel?: string;
  /** Optional undo journal that records this batch automatically. */
  journal?: UndoJournal;
  /** Conflict prompt callback when `overwrite: "ask"` hits an existing destination. */
  resolveConflict?: (conflict: OperationConflict) => Promise<ConflictResolution>;
  onProgress?: (progress: BatchProgress) => void;
  onOperationComplete?: (result: OperationResult) => void;
}

export interface BatchExecutionResult {
  batchId: string;
  results: OperationResult[];
  journalEntries: JournalEntry[];
  summary: {
    done: number;
    skipped: number;
    failed: number;
    cancelled: number;
    bytesTransferred: number;
    elapsedMs: number;
  };
  cancelled: boolean;
}

export const TWINCRAFT_TRASH_DIR = ".twincraft-trash";
export const TWINCRAFT_TEMP_PREFIX = ".twincraft-tmp-";
export const PERMANENT_DELETE_TYPED_THRESHOLD = 5;

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WINDOWS_FORBIDDEN_CHARS_RE = /[<>:"|?*\x00-\x1f]/;
const RAW_TRAVERSAL_RE = /(^|[\\/])\.\.([\\/]|$)/;

let opIdCounter = 0;
function nextToken(prefix: string): string {
  opIdCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${opIdCounter.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function makeTempSiblingPath(targetPath: FsPath, tag = "write"): FsPath {
  const parent = parentFsPath(targetPath);
  return joinFsPath(parent, `${TWINCRAFT_TEMP_PREFIX}${tag}-${nextToken("t")}`);
}

/**
 * Validate a single file or directory name (for rename, mkdir, duplicate).
 * Returns an actionable error string, or `null` when valid.
 */
export function validateEntryName(
  name: string,
  platform: "win32" | "darwin" | "linux" = "linux"
): string | null {
  if (!name || name.length === 0) {
    return "Name cannot be empty.";
  }
  if (name === "." || name === "..") {
    return `Invalid name "${name}".`;
  }
  if (name.includes("\0")) {
    return "Name must not contain NUL bytes.";
  }
  if (name.includes("/") || name.includes("\\")) {
    return "Name must not contain path separators.";
  }
  if (name === TWINCRAFT_TRASH_DIR || name.startsWith(TWINCRAFT_TEMP_PREFIX)) {
    return `Name "${name}" is reserved by TwinCraft.`;
  }
  if (platform === "win32") {
    if (WINDOWS_FORBIDDEN_CHARS_RE.test(name)) {
      return `Name "${name}" contains characters not allowed on Windows.`;
    }
    if (name.endsWith(".") || name.endsWith(" ")) {
      return `Name "${name}" cannot end with a dot or space on Windows.`;
    }
    if (WINDOWS_RESERVED_RE.test(name)) {
      return `Name "${name}" is a reserved Windows device name.`;
    }
  }
  return null;
}

/** Check raw path string for explicit traversal (`..`) or NUL bytes before normalization. */
function hasRawTraversalOrNul(rawPath: string): boolean {
  if (rawPath.includes("\0")) return true;
  const idx = rawPath.indexOf("://");
  const tail = idx >= 0 ? rawPath.slice(idx + 3) : rawPath;
  return RAW_TRAVERSAL_RE.test(tail);
}

function normalizeForCompare(path: FsPath, caseSensitive: boolean): string {
  const { providerId, inner } = parseFsPath(path);
  const cleanInner = caseSensitive ? inner : inner.toLowerCase();
  return `${providerId}://${cleanInner}`;
}

/** Return the authorized root containing `target`, or `null` if outside every root. */
export function findContainingRoot(
  target: FsPath,
  roots: readonly FsPath[],
  caseSensitive: boolean
): FsPath | null {
  if (!target || hasRawTraversalOrNul(target)) return null;
  let parsedTarget: { providerId: string; inner: string };
  try {
    parsedTarget = parseFsPath(target);
  } catch {
    return null;
  }
  const targetCmp = caseSensitive ? parsedTarget.inner : parsedTarget.inner.toLowerCase();
  let bestRoot: FsPath | null = null;
  let bestLen = -1;

  for (const root of roots) {
    if (!root || hasRawTraversalOrNul(root)) continue;
    let parsedRoot: { providerId: string; inner: string };
    try {
      parsedRoot = parseFsPath(root);
    } catch {
      continue;
    }
    if (parsedTarget.providerId !== parsedRoot.providerId) continue;
    const rootCmp = caseSensitive ? parsedRoot.inner : parsedRoot.inner.toLowerCase();
    const matches =
      rootCmp === "" ||
      targetCmp === rootCmp ||
      targetCmp.startsWith(rootCmp + "/");
    if (matches && rootCmp.length > bestLen) {
      bestLen = rootCmp.length;
      bestRoot = `${parsedRoot.providerId}://${parsedRoot.inner}`;
    }
  }
  return bestRoot;
}

/** Throw `FsError("EACCES")` if `target` escapes `roots` or contains traversal. */
export function assertWithinRoots(
  target: FsPath,
  roots: readonly FsPath[],
  caseSensitive: boolean
): FsPath {
  if (hasRawTraversalOrNul(target)) {
    throw new FsError("EACCES", `Path "${target}" contains disallowed traversal or NUL bytes.`, {
      path: target,
    });
  }
  const root = findContainingRoot(target, roots, caseSensitive);
  if (!root) {
    throw new FsError("EACCES", `Path "${target}" is outside the authorized folder roots.`, {
      path: target,
    });
  }
  return root;
}

/** True when `dest` is identical to `source` or nested inside `source`. */
export function isSelfOrDescendant(
  source: FsPath,
  dest: FsPath,
  caseSensitive: boolean
): boolean {
  const s = normalizeForCompare(source, caseSensitive);
  const d = normalizeForCompare(dest, caseSensitive);
  return d === s || d.startsWith(s + "/");
}

function isSameParent(a: FsPath, b: FsPath, caseSensitive: boolean): boolean {
  return (
    normalizeForCompare(parentFsPath(a), caseSensitive) ===
    normalizeForCompare(parentFsPath(b), caseSensitive)
  );
}

function isCaseOnlyChange(from: FsPath, to: FsPath): boolean {
  const pf = parseFsPath(from);
  const pt = parseFsPath(to);
  if (pf.providerId !== pt.providerId) return false;
  return pf.inner !== pt.inner && pf.inner.toLowerCase() === pt.inner.toLowerCase();
}

async function safeLstat(
  provider: FileSystemProvider,
  path: FsPath,
  signal?: AbortSignal
): Promise<FsStat | null> {
  try {
    return await provider.stat(path, { followSymlinks: false, signal });
  } catch (err) {
    if (err instanceof FsError && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

/**
 * Verify that no existing ancestor between `rootPath` and `targetPath` is a
 * symlink pointing outside `roots`. Never follows a symlink outside authorized roots.
 */
async function assertNoEscapingSymlinks(
  provider: FileSystemProvider,
  rootPath: FsPath,
  targetPath: FsPath,
  roots: readonly FsPath[],
  caseSensitive: boolean,
  signal?: AbortSignal
): Promise<void> {
  const parsedRoot = parseFsPath(rootPath);
  const parsedTarget = parseFsPath(targetPath);
  const rootParts = parsedRoot.inner ? parsedRoot.inner.split("/") : [];
  const targetParts = parsedTarget.inner ? parsedTarget.inner.split("/") : [];
  const relParts = targetParts.slice(rootParts.length);

  let cur = rootPath;
  for (let i = 0; i < relParts.length; i++) {
    cur = joinFsPath(cur, relParts[i]);
    const st = await safeLstat(provider, cur, signal);
    if (!st) break;
    if (st.kind === "symlink") {
      if (!st.linkTarget || !findContainingRoot(st.linkTarget, roots, caseSensitive)) {
        throw new FsError(
          "EACCES",
          `Refusing to write through symlink "${cur}" pointing outside the authorized root.`,
          { path: cur }
        );
      }
      // Even an in-root symlink at an intermediate directory should not be traversed
      // if its target itself is a symlink escaping root; `stat(followSymlinks: true)`
      // enforces full confinement on Desktop and Memory providers.
      await provider.stat(cur, { followSymlinks: true, signal });
    }
  }
}

/**
 * Resolve the actual on-disk casing of `targetPath` under `rootPath` when
 * `caseSensitive === false`, so overwrites/deletes hit `"README.md"` instead of
 * creating a duplicate `"readme.md"`.
 */
export async function resolveActualPath(
  provider: FileSystemProvider,
  rootPath: FsPath,
  targetPath: FsPath,
  caseSensitive: boolean,
  signal?: AbortSignal
): Promise<FsPath> {
  if (caseSensitive) {
    const parsed = parseFsPath(targetPath);
    return `${parsed.providerId}://${parsed.inner}`;
  }
  const parsedRoot = parseFsPath(rootPath);
  const parsedTarget = parseFsPath(targetPath);
  const rootParts = parsedRoot.inner ? parsedRoot.inner.split("/") : [];
  const targetParts = parsedTarget.inner ? parsedTarget.inner.split("/") : [];
  const relParts = targetParts.slice(rootParts.length);

  let cur = rootPath;
  for (let i = 0; i < relParts.length; i++) {
    const seg = relParts[i];
    let matched: string | undefined;
    try {
      const children = await provider.list(cur, { signal });
      const exact = children.find((c) => c.name === seg);
      if (exact) {
        matched = exact.name;
      } else {
        const lower = seg.toLowerCase();
        const ci = children.find((c) => c.name.toLowerCase() === lower);
        if (ci) matched = ci.name;
      }
    } catch {
      return joinFsPath(cur, ...relParts.slice(i));
    }
    if (!matched) {
      return joinFsPath(cur, ...relParts.slice(i));
    }
    cur = joinFsPath(cur, matched);
  }
  return cur;
}

/** Compute a non-colliding sibling path for a `duplicate` operation. */
export async function computeDuplicatePath(
  provider: FileSystemProvider,
  srcPath: FsPath,
  suffix: string | undefined,
  signal?: AbortSignal
): Promise<FsPath> {
  const parent = parentFsPath(srcPath);
  const name = basenameFsPath(srcPath);
  const dotIdx = name.lastIndexOf(".");
  const hasExt = dotIdx > 0;
  const stem = hasExt ? name.slice(0, dotIdx) : name;
  const ext = hasExt ? name.slice(dotIdx) : "";
  const baseSuffix = suffix && suffix.length > 0 ? suffix : " copy";

  for (let n = 1; n <= 999; n++) {
    const candidateName =
      n === 1 ? `${stem}${baseSuffix}${ext}` : `${stem}${baseSuffix} ${n}${ext}`;
    const candidate = joinFsPath(parent, candidateName);
    const st = await safeLstat(provider, candidate, signal);
    if (!st) return candidate;
  }
  return joinFsPath(parent, `${stem}${baseSuffix} ${Date.now()}${ext}`);
}

/** Recursively tally files, directories, and bytes for a path (for plans & delete confirms). */
async function measureSubtree(
  provider: FileSystemProvider,
  targetPath: FsPath,
  signal?: AbortSignal
): Promise<{ files: number; dirs: number; bytes: number }> {
  checkAborted(signal, targetPath);
  const st = await safeLstat(provider, targetPath, signal);
  if (!st) return { files: 0, dirs: 0, bytes: 0 };
  if (st.kind !== "dir") {
    return { files: 1, dirs: 0, bytes: st.size };
  }
  let files = 0;
  let dirs = 1;
  let bytes = 0;
  const stack: FsPath[] = [targetPath];
  while (stack.length > 0) {
    checkAborted(signal, targetPath);
    const dir = stack.pop()!;
    let children;
    try {
      children = await provider.list(dir, { signal });
    } catch {
      continue;
    }
    for (const child of children) {
      if (
        child.name === TWINCRAFT_TRASH_DIR ||
        child.name.startsWith(TWINCRAFT_TEMP_PREFIX) ||
        child.name.startsWith(".twincraft-merge-")
      )
        continue;
      if (child.kind === "dir") {
        dirs += 1;
        stack.push(child.path);
      } else {
        files += 1;
        if (child.size !== undefined) {
          bytes += child.size;
        } else {
          const cst = await safeLstat(provider, child.path, signal);
          if (cst) bytes += cst.size;
        }
      }
    }
  }
  return { files, dirs, bytes };
}

function isTargetRoot(target: FsPath, root: FsPath, caseSensitive: boolean): boolean {
  return normalizeForCompare(target, caseSensitive) === normalizeForCompare(root, caseSensitive);
}

/**
 * Preflight-plan and validate a batch of folder operations before any disk mutation.
 */
export async function planOperations(
  ops: FolderOperation[],
  ctx: PlanOperationsContext
): Promise<OperationPlan> {
  const registry = ctx.registry ?? fsRegistry;
  const platform = ctx.platform ?? "linux";
  const warnings: string[] = [];
  const errors: string[] = [];
  const conflicts: OperationConflict[] = [];
  const summary: OperationPlan["summary"] = {
    copy: 0,
    move: 0,
    delete: 0,
    mkdir: 0,
    rename: 0,
    touch: 0,
    chmod: 0,
    duplicate: 0,
    write: 0,
    bytes: 0,
  };
  let deleteFiles = 0;
  let deleteDirs = 0;
  let deleteBytes = 0;

  if (ctx.locked) {
    errors.push("Read-only session is locked. Unlock it in Session settings to make changes.");
  }

  const seenDestinations = new Set<string>();
  const bytesByDestRoot = new Map<FsPath, number>();
  const missingFreeSpaceWarned = new Set<string>();

  const recordDestination = (dest: FsPath) => {
    const key = normalizeForCompare(dest, ctx.caseSensitive);
    if (seenDestinations.has(key)) {
      errors.push(`Duplicate destination in batch: "${dest}".`);
    } else {
      seenDestinations.add(key);
    }
  };

  for (let i = 0; i < ops.length; i++) {
    checkAborted(ctx.signal);
    const op = ops[i];

    try {
      switch (op.kind) {
        case "copy":
        case "move": {
          if (op.kind === "copy") summary.copy += 1;
          else summary.move += 1;

          const srcRoot = findContainingRoot(op.from, ctx.roots, ctx.caseSensitive);
          if (!srcRoot) {
            errors.push(`Source "${op.from}" is outside the authorized folder roots.`);
            continue;
          }
          const dstRoot = findContainingRoot(op.to, ctx.roots, ctx.caseSensitive);
          if (!dstRoot) {
            errors.push(`Destination "${op.to}" is outside the authorized folder roots.`);
            continue;
          }

          const destName = basenameFsPath(op.to);
          const nameErr = validateEntryName(destName, platform);
          if (nameErr) {
            errors.push(`Invalid destination name for "${op.to}": ${nameErr}`);
            continue;
          }

          if (isSelfOrDescendant(op.from, op.to, ctx.caseSensitive)) {
            errors.push(`Cannot ${op.kind} "${op.from}" into itself or its descendant "${op.to}".`);
            continue;
          }

          recordDestination(op.to);

          const srcResolved = registry.resolve(op.from);
          const dstResolved = registry.resolve(op.to);

          if (op.kind === "copy" && !dstResolved.provider.capabilities.has("write")) {
            errors.push(`Destination provider "${dstResolved.provider.label}" is read-only.`);
            continue;
          }
          if (op.kind === "move") {
            const sameProvider = srcResolved.provider === dstResolved.provider;
            if (!dstResolved.provider.capabilities.has("write")) {
              errors.push(`Destination provider "${dstResolved.provider.label}" is read-only.`);
              continue;
            }
            if (sameProvider && !dstResolved.provider.capabilities.has("move") && !srcResolved.provider.capabilities.has("remove")) {
              errors.push(`Provider "${srcResolved.provider.label}" does not support moving entries.`);
              continue;
            }
            if (!sameProvider && !srcResolved.provider.capabilities.has("remove")) {
              errors.push(`Source provider "${srcResolved.provider.label}" cannot remove moved entries.`);
              continue;
            }
          }

          if (isTargetRoot(op.from, srcRoot, ctx.caseSensitive) && op.kind === "move") {
            errors.push(`Cannot move authorized root folder "${op.from}".`);
            continue;
          }

          const actualFrom = await resolveActualPath(
            srcResolved.provider,
            srcRoot,
            srcResolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          const srcStat = await safeLstat(srcResolved.provider, actualFrom, ctx.signal);
          if (!srcStat) {
            errors.push(`Source does not exist: "${op.from}".`);
            continue;
          }
          if (srcStat.readable === false) {
            errors.push(`Source is not readable: "${op.from}".`);
            continue;
          }

          await assertNoEscapingSymlinks(
            dstResolved.provider,
            dstRoot,
            dstResolved.path,
            ctx.roots,
            ctx.caseSensitive,
            ctx.signal
          );

          // Check destination parent exists (or is a directory)
          const dstParent = parentFsPath(dstResolved.path);
          if (dstParent !== dstResolved.path) {
            const parentStat = await safeLstat(dstResolved.provider, dstParent, ctx.signal);
            if (parentStat && parentStat.kind !== "dir") {
              errors.push(`Destination parent is not a directory: "${dstParent}".`);
              continue;
            }
          }

          const actualTo = await resolveActualPath(
            dstResolved.provider,
            dstRoot,
            dstResolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          const dstStat = await safeLstat(dstResolved.provider, actualTo, ctx.signal);
          if (dstStat) {
            const isDestNewer = dstStat.mtimeMs > srcStat.mtimeMs;
            let comparisonStatus: EntryStatus | undefined;
            if (srcStat.kind === "file" && dstStat.kind === "file") {
              const quick = evaluateQuickTest(
                buildEntrySideInfo({ size: srcStat.size, mtimeMs: srcStat.mtimeMs, kind: srcStat.kind }),
                buildEntrySideInfo({ size: dstStat.size, mtimeMs: dstStat.mtimeMs, kind: dstStat.kind }),
                ctx.criteria ?? DEFAULT_FOLDER_CRITERIA
              );
              comparisonStatus = quick.result === "equal" ? "equal" : isDestNewer ? "right_newer" : "different";
            }
            conflicts.push({
              opIndex: i,
              operation: op,
              from: actualFrom,
              to: actualTo,
              sourceStat: srcStat,
              destStat: dstStat,
              isDestNewer,
              comparisonStatus,
            });
            if (isDestNewer) {
              warnings.push(
                `Overwriting newer destination "${basenameFsPath(actualTo)}" (${comparisonStatus ?? "different"}).`
              );
            } else if (comparisonStatus === "different") {
              warnings.push(`Overwriting different destination "${basenameFsPath(actualTo)}".`);
            }
          }

          const measured =
            srcStat.kind === "dir"
              ? await measureSubtree(srcResolved.provider, actualFrom, ctx.signal)
              : { files: 1, dirs: 0, bytes: srcStat.size };
          summary.bytes = (summary.bytes ?? 0) + measured.bytes;

          // Track space required for copies and cross-provider moves
          if (op.kind === "copy" || srcResolved.provider !== dstResolved.provider) {
            bytesByDestRoot.set(dstRoot, (bytesByDestRoot.get(dstRoot) ?? 0) + measured.bytes);
          }
          break;
        }

        case "rename": {
          summary.rename = (summary.rename ?? 0) + 1;
          const srcRoot = findContainingRoot(op.from, ctx.roots, ctx.caseSensitive);
          const dstRoot = findContainingRoot(op.to, ctx.roots, ctx.caseSensitive);
          if (!srcRoot || !dstRoot) {
            errors.push(`Rename path is outside authorized folder roots.`);
            continue;
          }
          if (!isSameParent(op.from, op.to, ctx.caseSensitive)) {
            errors.push(`Rename must stay in the same folder: "${op.from}" -> "${op.to}".`);
            continue;
          }
          if (isTargetRoot(op.from, srcRoot, ctx.caseSensitive)) {
            errors.push(`Cannot rename authorized root folder "${op.from}".`);
            continue;
          }
          const newName = basenameFsPath(op.to);
          const nameErr = validateEntryName(newName, platform);
          if (nameErr) {
            errors.push(`Invalid name "${newName}": ${nameErr}`);
            continue;
          }

          recordDestination(op.to);

          const resolved = registry.resolve(op.from);
          if (!resolved.provider.capabilities.has("write")) {
            errors.push(`Provider "${resolved.provider.label}" is read-only.`);
            continue;
          }

          const actualFrom = await resolveActualPath(
            resolved.provider,
            srcRoot,
            resolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          const srcStat = await safeLstat(resolved.provider, actualFrom, ctx.signal);
          if (!srcStat) {
            errors.push(`Source does not exist: "${op.from}".`);
            continue;
          }

          const caseOnly = Boolean(op.caseOnly) || isCaseOnlyChange(actualFrom, op.to);
          const dstResolved = registry.resolve(op.to);
          const parentPath = parentFsPath(actualFrom);
          const siblings = await resolved.provider.list(parentPath, { signal: ctx.signal }).catch(() => []);
          const exactCollision = siblings.find(
            (s) => s.name === newName && normalizeForCompare(s.path, true) !== normalizeForCompare(actualFrom, true)
          );
          const ciCollision = !ctx.caseSensitive
            ? siblings.find(
                (s) =>
                  s.name.toLowerCase() === newName.toLowerCase() &&
                  normalizeForCompare(s.path, true) !== normalizeForCompare(actualFrom, true)
              )
            : undefined;

          if (exactCollision) {
            errors.push(`Cannot rename "${basenameFsPath(actualFrom)}" to "${newName}": sibling already exists.`);
            continue;
          }
          if (!caseOnly && ciCollision) {
            errors.push(`Cannot rename "${basenameFsPath(actualFrom)}" to "${newName}": conflicts with "${ciCollision.name}".`);
            continue;
          }
          if (caseOnly && ciCollision && ciCollision.name.toLowerCase() === newName.toLowerCase()) {
            // Check whether ciCollision is actually a different entry
            if (normalizeForCompare(ciCollision.path, true) !== normalizeForCompare(actualFrom, true)) {
              errors.push(`Case-only rename collides with existing sibling "${ciCollision.name}".`);
              continue;
            }
          }
          await assertNoEscapingSymlinks(
            dstResolved.provider,
            dstRoot,
            dstResolved.path,
            ctx.roots,
            ctx.caseSensitive,
            ctx.signal
          );
          break;
        }

        case "delete": {
          summary.delete += 1;
          const root = findContainingRoot(op.path, ctx.roots, ctx.caseSensitive);
          if (!root) {
            errors.push(`Delete target "${op.path}" is outside authorized folder roots.`);
            continue;
          }
          if (isTargetRoot(op.path, root, ctx.caseSensitive)) {
            errors.push(`Cannot delete authorized root folder "${op.path}".`);
            continue;
          }
          const resolved = registry.resolve(op.path);
          if (!resolved.provider.capabilities.has("remove") && !resolved.provider.capabilities.has("trash")) {
            errors.push(`Provider "${resolved.provider.label}" does not support deleting entries.`);
            continue;
          }
          const actual = await resolveActualPath(
            resolved.provider,
            root,
            resolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          const st = await safeLstat(resolved.provider, actual, ctx.signal);
          if (!st) {
            errors.push(`Target does not exist: "${op.path}".`);
            continue;
          }
          const measured = await measureSubtree(resolved.provider, actual, ctx.signal);
          deleteFiles += measured.files;
          deleteDirs += measured.dirs;
          deleteBytes += measured.bytes;
          if (!op.toTrash) {
            warnings.push(
              `Permanent delete of "${basenameFsPath(actual)}" (${measured.files} file(s), ${measured.bytes} bytes) cannot be undone.`
            );
          }
          break;
        }

        case "mkdir": {
          summary.mkdir += 1;
          const root = findContainingRoot(op.path, ctx.roots, ctx.caseSensitive);
          if (!root) {
            errors.push(`Folder path "${op.path}" is outside authorized folder roots.`);
            continue;
          }
          const name = basenameFsPath(op.path);
          const nameErr = validateEntryName(name, platform);
          if (nameErr) {
            errors.push(`Invalid folder name "${name}": ${nameErr}`);
            continue;
          }
          recordDestination(op.path);
          const resolved = registry.resolve(op.path);
          if (!resolved.provider.mkdir || !resolved.provider.capabilities.has("mkdir")) {
            errors.push(`Provider "${resolved.provider.label}" does not support creating folders.`);
            continue;
          }
          await assertNoEscapingSymlinks(
            resolved.provider,
            root,
            resolved.path,
            ctx.roots,
            ctx.caseSensitive,
            ctx.signal
          );
          const actual = await resolveActualPath(
            resolved.provider,
            root,
            resolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          const existing = await safeLstat(resolved.provider, actual, ctx.signal);
          if (existing) {
            errors.push(`Entry already exists: "${op.path}".`);
          }
          break;
        }

        case "touch": {
          summary.touch = (summary.touch ?? 0) + 1;
          const root = findContainingRoot(op.path, ctx.roots, ctx.caseSensitive);
          if (!root) {
            errors.push(`Path "${op.path}" is outside authorized folder roots.`);
            continue;
          }
          if (!Number.isFinite(op.mtimeMs) || op.mtimeMs < 0) {
            errors.push(`Invalid modification timestamp: ${op.mtimeMs}.`);
            continue;
          }
          const resolved = registry.resolve(op.path);
          if (!resolved.provider.utimes || !resolved.provider.capabilities.has("utimes")) {
            errors.push(`Provider "${resolved.provider.label}" does not support updating timestamps.`);
            continue;
          }
          const actual = await resolveActualPath(
            resolved.provider,
            root,
            resolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          if (!(await safeLstat(resolved.provider, actual, ctx.signal))) {
            errors.push(`Target does not exist: "${op.path}".`);
          }
          break;
        }

        case "chmod": {
          summary.chmod = (summary.chmod ?? 0) + 1;
          const root = findContainingRoot(op.path, ctx.roots, ctx.caseSensitive);
          if (!root) {
            errors.push(`Path "${op.path}" is outside authorized folder roots.`);
            continue;
          }
          if (!Number.isInteger(op.mode) || op.mode < 0 || op.mode > 0o7777) {
            errors.push(`Invalid permission mode: ${op.mode}.`);
            continue;
          }
          const resolved = registry.resolve(op.path);
          if (!resolved.provider.chmod || !resolved.provider.capabilities.has("chmod")) {
            errors.push(`Provider "${resolved.provider.label}" does not support changing permissions.`);
            continue;
          }
          const actual = await resolveActualPath(
            resolved.provider,
            root,
            resolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          if (!(await safeLstat(resolved.provider, actual, ctx.signal))) {
            errors.push(`Target does not exist: "${op.path}".`);
          }
          break;
        }

        case "duplicate": {
          summary.duplicate = (summary.duplicate ?? 0) + 1;
          const root = findContainingRoot(op.path, ctx.roots, ctx.caseSensitive);
          if (!root) {
            errors.push(`Duplicate target "${op.path}" is outside authorized folder roots.`);
            continue;
          }
          if (isTargetRoot(op.path, root, ctx.caseSensitive)) {
            errors.push(`Cannot duplicate authorized root folder "${op.path}".`);
            continue;
          }
          const resolved = registry.resolve(op.path);
          if (!resolved.provider.capabilities.has("write")) {
            errors.push(`Provider "${resolved.provider.label}" is read-only.`);
            continue;
          }
          const actual = await resolveActualPath(
            resolved.provider,
            root,
            resolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          const st = await safeLstat(resolved.provider, actual, ctx.signal);
          if (!st) {
            errors.push(`Source does not exist: "${op.path}".`);
            continue;
          }
          const measured =
            st.kind === "dir"
              ? await measureSubtree(resolved.provider, actual, ctx.signal)
              : { files: 1, dirs: 0, bytes: st.size };
          summary.bytes = (summary.bytes ?? 0) + measured.bytes;
          bytesByDestRoot.set(root, (bytesByDestRoot.get(root) ?? 0) + measured.bytes);
          break;
        }

        case "write": {
          summary.write = (summary.write ?? 0) + 1;
          const dstRoot = findContainingRoot(op.path, ctx.roots, ctx.caseSensitive);
          if (!dstRoot) {
            errors.push(`Destination "${op.path}" is outside the authorized folder roots.`);
            continue;
          }
          if (isTargetRoot(op.path, dstRoot, ctx.caseSensitive)) {
            errors.push(`Cannot write file over authorized root "${op.path}".`);
            continue;
          }
          const destName = basenameFsPath(op.path);
          const nameErr = validateEntryName(destName, platform);
          if (nameErr) {
            errors.push(`Invalid destination name for "${op.path}": ${nameErr}`);
            continue;
          }
          recordDestination(op.path);
          const dstResolved = registry.resolve(op.path);
          if (!dstResolved.provider.write || !dstResolved.provider.capabilities.has("write")) {
            errors.push(`Destination provider "${dstResolved.provider.label}" is read-only.`);
            continue;
          }
          await assertNoEscapingSymlinks(
            dstResolved.provider,
            dstRoot,
            dstResolved.path,
            ctx.roots,
            ctx.caseSensitive,
            ctx.signal
          );
          const dstParent = parentFsPath(dstResolved.path);
          if (dstParent !== dstResolved.path) {
            const parentStat = await safeLstat(dstResolved.provider, dstParent, ctx.signal);
            if (parentStat && parentStat.kind !== "dir") {
              errors.push(`Destination parent is not a directory: "${dstParent}".`);
              continue;
            }
          }
          const actualTo = await resolveActualPath(
            dstResolved.provider,
            dstRoot,
            dstResolved.path,
            ctx.caseSensitive,
            ctx.signal
          );
          const dstStat = await safeLstat(dstResolved.provider, actualTo, ctx.signal);
          if (dstStat) {
            const byteLen = op.data?.byteLength ?? 0;
            const syntheticStat: FsStat = {
              path: actualTo,
              name: destName,
              kind: "file",
              size: byteLen,
              mtimeMs: op.mtimeMs ?? Date.now(),
              readable: true,
              writable: true,
            };
            conflicts.push({
              opIndex: i,
              operation: op,
              from: actualTo,
              to: actualTo,
              sourceStat: syntheticStat,
              destStat: dstStat,
              isDestNewer: dstStat.mtimeMs > syntheticStat.mtimeMs,
              comparisonStatus: "different",
            });
          }
          const byteLen = op.data?.byteLength ?? 0;
          summary.bytes = (summary.bytes ?? 0) + byteLen;
          bytesByDestRoot.set(dstRoot, (bytesByDestRoot.get(dstRoot) ?? 0) + byteLen);
          break;
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  // Free-space check for providers that support `statfs`; warn otherwise when requested.
  for (const [dstRoot, neededBytes] of bytesByDestRoot) {
    if (neededBytes <= 0) continue;
    try {
      const { provider, path: canonicalRoot } = registry.resolve(dstRoot);
      if (provider.statfs && provider.capabilities.has("statfs")) {
        const stfs = await provider.statfs(canonicalRoot, { signal: ctx.signal });
        if (neededBytes > stfs.availableBytes) {
          errors.push(
            `Insufficient free space on "${provider.label}": need ${neededBytes} bytes, only ${stfs.availableBytes} bytes available.`
          );
        }
      } else if (ctx.checkFreeSpace && !missingFreeSpaceWarned.has(provider.id)) {
        missingFreeSpaceWarned.add(provider.id);
        warnings.push(`Free space could not be verified on "${provider.label}" (statfs unsupported).`);
      }
    } catch {
      if (ctx.checkFreeSpace) {
        warnings.push(`Free space check failed for "${dstRoot}".`);
      }
    }
  }

  return {
    operations: [...ops],
    warnings,
    errors,
    conflicts,
    summary,
    ...(summary.delete > 0
      ? { deleteTotals: { files: deleteFiles, dirs: deleteDirs, bytes: deleteBytes } }
      : {}),
  };
}

/** Ensure `dirPath` exists below `rootPath`, recording only directories newly created. */
async function ensureDirTracked(
  provider: FileSystemProvider,
  dirPath: FsPath,
  rootPath: FsPath,
  createdDirs: FsPath[],
  signal?: AbortSignal
): Promise<void> {
  if (dirPath === rootPath || !provider.mkdir) return;
  const toCreate: FsPath[] = [];
  let cur = dirPath;
  while (cur !== rootPath) {
    const st = await safeLstat(provider, cur, signal);
    if (st) {
      if (st.kind !== "dir") {
        throw new FsError("ENOTDIR", `Expected directory at "${cur}".`, { path: cur });
      }
      break;
    }
    toCreate.push(cur);
    const parent = parentFsPath(cur);
    if (parent === cur) break;
    cur = parent;
  }
  toCreate.reverse();
  for (const d of toCreate) {
    checkAborted(signal, d);
    await provider.mkdir(d, { recursive: true, signal });
    createdDirs.push(d);
  }
}

async function cleanupCreatedPaths(
  provider: FileSystemProvider,
  tempFiles: readonly FsPath[],
  createdFiles: readonly FsPath[],
  createdDirs: readonly FsPath[]
): Promise<void> {
  if (!provider.remove || !provider.capabilities.has("remove")) return;
  for (let i = tempFiles.length - 1; i >= 0; i--) {
    await provider.remove(tempFiles[i], { recursive: false }).catch(() => {});
  }
  for (let i = createdFiles.length - 1; i >= 0; i--) {
    await provider.remove(createdFiles[i], { recursive: false }).catch(() => {});
  }
  for (let i = createdDirs.length - 1; i >= 0; i--) {
    await provider.remove(createdDirs[i], { recursive: false }).catch(() => {});
  }
}

async function createTrashBatchSlot(
  provider: FileSystemProvider,
  rootPath: FsPath,
  batchId: string,
  basename: string,
  seq: number,
  signal?: AbortSignal
): Promise<{ trashBatchDir: FsPath; trashPath: FsPath }> {
  const trashBatchDir = joinFsPath(rootPath, TWINCRAFT_TRASH_DIR, batchId);
  if (provider.mkdir && provider.capabilities.has("mkdir")) {
    await provider.mkdir(trashBatchDir, { recursive: true, signal });
  }
  const safeName = basename.replace(/[\\/]/g, "_") || "item";
  const trashPath = joinFsPath(trashBatchDir, `${seq}-${safeName}`);
  return { trashBatchDir, trashPath };
}

/**
 * Stream a single file from `srcProvider` to `dstProvider` using temp-sibling
 * staging whenever the destination provider supports `move`.
 * Never buffers the whole file in memory; never clobbers pre-existing target on error/cancel.
 */
async function streamCopySingleFile(opts: {
  srcProvider: FileSystemProvider;
  srcPath: FsPath;
  srcStat: FsStat;
  dstProvider: FileSystemProvider;
  dstPath: FsPath;
  dstRoot: FsPath;
  dstExists: boolean;
  batchId: string;
  backupSeq: number;
  preserveTimestamps: boolean;
  preservePermissions: boolean;
  signal?: AbortSignal;
}): Promise<{
  bytes: number;
  backupPath?: FsPath;
  trashBatchDir?: FsPath;
  createdDirs: FsPath[];
}> {
  const {
    srcProvider,
    srcPath,
    srcStat,
    dstProvider,
    dstPath,
    dstRoot,
    dstExists,
    batchId,
    backupSeq,
    preserveTimestamps,
    preservePermissions,
    signal,
  } = opts;

  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new FsError("EPERM", `Destination provider "${dstProvider.label}" does not support writing.`, {
      path: dstPath,
    });
  }

  const createdDirs: FsPath[] = [];
  const tempFiles: FsPath[] = [];
  const parent = parentFsPath(dstPath);
  const canMove = Boolean(dstProvider.move && dstProvider.capabilities.has("move"));

  let bytesCount = 0;
  const countStream = (raw: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
    const reader = raw.getReader();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          checkAborted(signal, dstPath);
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          bytesCount += value.byteLength;
          controller.enqueue(value);
        } catch (err) {
          await reader.cancel().catch(() => {});
          controller.error(err);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    });
  };

  let backupPath: FsPath | undefined;
  let trashBatchDir: FsPath | undefined;

  try {
    await ensureDirTracked(dstProvider, parent, dstRoot, createdDirs, signal);
    checkAborted(signal, dstPath);

    const writeMode = preservePermissions && srcStat.mode !== undefined ? srcStat.mode : undefined;
    const rawStream = await srcProvider.read(srcPath, { signal });
    const trackedStream = countStream(rawStream);

    if (canMove) {
      const tempPath = makeTempSiblingPath(dstPath, "copy");
      tempFiles.push(tempPath);
      await dstProvider.write(tempPath, trackedStream, { signal, mode: writeMode });
      checkAborted(signal, dstPath);

      if (preservePermissions && srcStat.mode !== undefined && dstProvider.chmod && dstProvider.capabilities.has("chmod")) {
        await dstProvider.chmod(tempPath, srcStat.mode).catch(() => {});
      }
      if (preserveTimestamps && srcStat.mtimeMs > 0 && dstProvider.utimes && dstProvider.capabilities.has("utimes")) {
        await dstProvider.utimes(tempPath, srcStat.mtimeMs, { signal }).catch(() => {});
      }

      if (dstExists) {
        // Move existing target into reversible `.twincraft-trash/<batchId>/` before committing temp sibling.
        const slot = await createTrashBatchSlot(
          dstProvider,
          dstRoot,
          batchId,
          `overwrite-${basenameFsPath(dstPath)}`,
          backupSeq,
          signal
        );
        trashBatchDir = slot.trashBatchDir;
        backupPath = slot.trashPath;
        await dstProvider.move!(dstPath, backupPath, { overwrite: true, signal });
        try {
          await dstProvider.move!(tempPath, dstPath, { overwrite: true, signal });
        } catch (commitErr) {
          // Restore original file if final commit failed.
          await dstProvider.move!(backupPath, dstPath, { overwrite: true }).catch(() => {});
          throw commitErr;
        }
      } else {
        await dstProvider.move!(tempPath, dstPath, { overwrite: false, signal });
      }
      tempFiles.length = 0;
    } else {
      await dstProvider.write(dstPath, trackedStream, { signal, mode: writeMode });
      if (preservePermissions && srcStat.mode !== undefined && dstProvider.chmod && dstProvider.capabilities.has("chmod")) {
        await dstProvider.chmod(dstPath, srcStat.mode).catch(() => {});
      }
      if (preserveTimestamps && srcStat.mtimeMs > 0 && dstProvider.utimes && dstProvider.capabilities.has("utimes")) {
        await dstProvider.utimes(dstPath, srcStat.mtimeMs, { signal }).catch(() => {});
      }
    }

    return {
      bytes: bytesCount || srcStat.size,
      ...(backupPath ? { backupPath, trashBatchDir } : {}),
      createdDirs,
    };
  } catch (err) {
    await cleanupCreatedPaths(dstProvider, tempFiles, [], createdDirs);
    throw err;
  }
}

/**
 * Write raw bytes to `dstPath` using temp-sibling staging whenever the
 * destination provider supports `move`, with `.twincraft-trash` backup for overwrites.
 */
async function stageAndWriteBytes(opts: {
  data: Uint8Array;
  mode?: number;
  mtimeMs?: number;
  dstProvider: FileSystemProvider;
  dstPath: FsPath;
  dstRoot: FsPath;
  dstExists: boolean;
  batchId: string;
  backupSeq: number;
  preserveTimestamps: boolean;
  preservePermissions: boolean;
  signal?: AbortSignal;
}): Promise<{
  bytes: number;
  backupPath?: FsPath;
  trashBatchDir?: FsPath;
  createdDirs: FsPath[];
}> {
  const {
    data,
    mode,
    mtimeMs,
    dstProvider,
    dstPath,
    dstRoot,
    dstExists,
    batchId,
    backupSeq,
    preserveTimestamps,
    preservePermissions,
    signal,
  } = opts;

  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new FsError("EPERM", `Destination provider "${dstProvider.label}" does not support writing.`, {
      path: dstPath,
    });
  }

  const createdDirs: FsPath[] = [];
  const tempFiles: FsPath[] = [];
  const parent = parentFsPath(dstPath);
  const canMove = Boolean(dstProvider.move && dstProvider.capabilities.has("move"));
  let backupPath: FsPath | undefined;
  let trashBatchDir: FsPath | undefined;

  try {
    await ensureDirTracked(dstProvider, parent, dstRoot, createdDirs, signal);
    checkAborted(signal, dstPath);

    const writeMode = preservePermissions && mode !== undefined ? mode : undefined;
    if (canMove) {
      const tempPath = makeTempSiblingPath(dstPath, "write");
      tempFiles.push(tempPath);
      await dstProvider.write(tempPath, data, { signal, mode: writeMode });
      checkAborted(signal, dstPath);

      if (preservePermissions && mode !== undefined && dstProvider.chmod && dstProvider.capabilities.has("chmod")) {
        await dstProvider.chmod(tempPath, mode).catch(() => {});
      }
      if (preserveTimestamps && mtimeMs && mtimeMs > 0 && dstProvider.utimes && dstProvider.capabilities.has("utimes")) {
        await dstProvider.utimes(tempPath, mtimeMs, { signal }).catch(() => {});
      }

      if (dstExists) {
        const slot = await createTrashBatchSlot(
          dstProvider,
          dstRoot,
          batchId,
          `overwrite-${basenameFsPath(dstPath)}`,
          backupSeq,
          signal
        );
        trashBatchDir = slot.trashBatchDir;
        backupPath = slot.trashPath;
        await dstProvider.move!(dstPath, backupPath, { overwrite: true, signal });
        try {
          await dstProvider.move!(tempPath, dstPath, { overwrite: true, signal });
        } catch (commitErr) {
          await dstProvider.move!(backupPath, dstPath, { overwrite: true }).catch(() => {});
          throw commitErr;
        }
      } else {
        await dstProvider.move!(tempPath, dstPath, { overwrite: false, signal });
      }
      tempFiles.length = 0;
    } else {
      await dstProvider.write(dstPath, data, { signal, mode: writeMode });
      if (preservePermissions && mode !== undefined && dstProvider.chmod && dstProvider.capabilities.has("chmod")) {
        await dstProvider.chmod(dstPath, mode).catch(() => {});
      }
      if (preserveTimestamps && mtimeMs && mtimeMs > 0 && dstProvider.utimes && dstProvider.capabilities.has("utimes")) {
        await dstProvider.utimes(dstPath, mtimeMs, { signal }).catch(() => {});
      }
    }

    return {
      bytes: data.byteLength,
      ...(backupPath ? { backupPath, trashBatchDir } : {}),
      createdDirs,
    };
  } catch (err) {
    await cleanupCreatedPaths(dstProvider, tempFiles, [], createdDirs);
    throw err;
  }
}

/** Decide whether an existing destination should be overwritten, skipped, or cancelled. */
async function evaluateOverwriteDecision(opts: {
  opIndex: number;
  operation: FolderOperation;
  policy: OverwritePolicy;
  from: FsPath;
  to: FsPath;
  srcProvider: FileSystemProvider;
  dstProvider: FileSystemProvider;
  srcStat: FsStat;
  dstStat: FsStat;
  criteria: FolderCriteria;
  applyAllState: { policy: Exclude<OverwritePolicy, "ask"> | null; cancelled: boolean };
  resolveConflict?: (conflict: OperationConflict) => Promise<ConflictResolution>;
  signal?: AbortSignal;
}): Promise<"replace" | "skip" | "cancel"> {
  const {
    opIndex,
    operation,
    from,
    to,
    srcProvider,
    dstProvider,
    srcStat,
    dstStat,
    criteria,
    applyAllState,
    resolveConflict,
    signal,
  } = opts;

  if (applyAllState.cancelled) return "cancel";

  const effectivePolicy: OverwritePolicy =
    opts.policy === "ask" && applyAllState.policy ? applyAllState.policy : opts.policy;

  switch (effectivePolicy) {
    case "replace":
      return "replace";
    case "skip":
      return "skip";
    case "if-newer":
      return srcStat.mtimeMs > dstStat.mtimeMs ? "replace" : "skip";
    case "if-different": {
      if (srcStat.kind !== dstStat.kind) return "replace";
      if (srcStat.kind !== "file") return "replace";
      const leftInfo = buildEntrySideInfo({
        size: srcStat.size,
        mtimeMs: srcStat.mtimeMs,
        kind: srcStat.kind,
        mode: srcStat.mode,
      });
      const rightInfo = buildEntrySideInfo({
        size: dstStat.size,
        mtimeMs: dstStat.mtimeMs,
        kind: dstStat.kind,
        mode: dstStat.mode,
      });
      const quick = evaluateQuickTest(leftInfo, rightInfo, criteria);
      let contentOutcome;
      if (shouldRunContentTest(quick, criteria)) {
        contentOutcome = await compareContentFromProviders({
          leftProvider: srcProvider,
          rightProvider: dstProvider,
          leftFsPath: from,
          rightFsPath: to,
          leftRelPath: basenameFsPath(from),
          rightRelPath: basenameFsPath(to),
          leftInfo,
          rightInfo,
          criteria,
          signal,
        });
      }
      const verdict = combineVerdict(quick, contentOutcome, criteria);
      return verdict.status === "equal" ? "skip" : "replace";
    }
    case "ask": {
      if (!resolveConflict) {
        throw new FsError(
          "EEXIST",
          `Destination "${to}" already exists and overwrite policy is "ask".`,
          { path: to }
        );
      }
      const conflict: OperationConflict = {
        opIndex,
        operation,
        from,
        to,
        sourceStat: srcStat,
        destStat: dstStat,
        isDestNewer: dstStat.mtimeMs > srcStat.mtimeMs,
      };
      const resolution = await resolveConflict(conflict);
      if (resolution.action === "cancel") {
        applyAllState.cancelled = true;
        return "cancel";
      }
      if (resolution.applyToAll) {
        applyAllState.policy = resolution.policyForAll ?? resolution.action;
      }
      return resolution.action;
    }
  }
}

/** Check whether two operations can safely run in parallel (independent file copies with distinct paths). */
function canRunConcurrently(
  op: FolderOperation
): op is Extract<FolderOperation, { kind: "copy" }> {
  return op.kind === "copy";
}

function destinationKey(op: FolderOperation, caseSensitive: boolean): string {
  switch (op.kind) {
    case "copy":
    case "move":
    case "rename":
      return normalizeForCompare(op.to, caseSensitive);
    case "delete":
    case "mkdir":
    case "touch":
    case "chmod":
    case "duplicate":
    case "write":
      return normalizeForCompare(op.path, caseSensitive);
  }
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

/**
 * Execute a batch of validated folder operations safely through providers,
 * recording reversible inverses in the undo journal.
 */
export async function executeOperations(
  ops: FolderOperation[],
  opts: ExecuteOperationsOptions
): Promise<BatchExecutionResult> {
  // (1) Always enforce session lock inside the operation layer!
  assertSessionUnlocked(opts.locked);

  const registry = opts.registry ?? fsRegistry;
  const criteria = opts.criteria ?? DEFAULT_FOLDER_CRITERIA;
  const platform = opts.platform ?? "linux";
  const concurrency = Math.max(1, Math.min(16, opts.concurrency ?? 4));
  const stopOnError = opts.stopOnError ?? false;
  const preserveTimestamps = opts.preserveTimestamps ?? true;
  const preservePermissions = opts.preservePermissions ?? true;
  const trashMode = opts.trashMode ?? "local";
  const batchId = nextToken("batch");
  const startedAt = Date.now();

  const results = new Array<OperationResult>(ops.length);
  const journalEntries: JournalEntry[] = [];
  const applyAllState: { policy: Exclude<OverwritePolicy, "ask"> | null; cancelled: boolean } = {
    policy: null,
    cancelled: false,
  };

  let completedOps = 0;
  let completedFiles = 0;
  let totalFiles = ops.length;
  let bytesTransferred = 0;
  let totalBytes = 0;
  let backupSeq = 0;
  let stopped = false;

  const emitProgress = (currentPath: string) => {
    opts.onProgress?.({
      completedOps,
      totalOps: ops.length,
      completedFiles,
      totalFiles,
      bytesTransferred,
      totalBytes,
      currentPath,
      elapsedMs: Date.now() - startedAt,
    });
  };

  const runSingle = async (opIndex: number, op: FolderOperation): Promise<void> => {
    const opStart = Date.now();
    const recordResult = (
      res: OperationResult,
      extra?: { restoreBackup?: FolderOperation | null; trashBatchDir?: FsPath }
    ) => {
      results[opIndex] = res;
      completedOps += 1;
      if (res.status === "done" || res.status === "failed") {
        journalEntries.push({
          id: nextToken("je"),
          batchId,
          at: Date.now(),
          operation: op,
          inverse: res.status === "done" ? (res.inverse ?? null) : null,
          status: res.status,
          ...(extra?.restoreBackup ? { restoreBackup: extra.restoreBackup } : {}),
          ...(extra?.trashBatchDir ? { trashBatchDir: extra.trashBatchDir } : {}),
        });
      }
      opts.onOperationComplete?.(res);
      emitProgress(
        "to" in op ? op.to : op.path
      );
    };

    if (stopped || applyAllState.cancelled || opts.signal?.aborted) {
      recordResult({
        operation: op,
        status: "cancelled",
        error: new FsError("ECANCELED", "Operation was cancelled."),
        stats: { elapsedMs: Date.now() - opStart },
      });
      return;
    }

    try {
      checkAborted(opts.signal);

      switch (op.kind) {
        case "copy": {
          const srcRoot = assertWithinRoots(op.from, opts.roots, opts.caseSensitive);
          const dstRoot = assertWithinRoots(op.to, opts.roots, opts.caseSensitive);
          const destNameErr = validateEntryName(basenameFsPath(op.to), platform);
          if (destNameErr) throw new FsError("EPERM", destNameErr, { path: op.to });
          if (isSelfOrDescendant(op.from, op.to, opts.caseSensitive)) {
            throw new FsError("EPERM", `Cannot copy "${op.from}" into itself.`, { path: op.to });
          }

          const { provider: srcProvider, path: srcCanonical } = registry.resolve(op.from);
          const { provider: dstProvider, path: dstCanonical } = registry.resolve(op.to);
          const actualFrom = await resolveActualPath(
            srcProvider,
            srcRoot,
            srcCanonical,
            opts.caseSensitive,
            opts.signal
          );
          const srcStat = await safeLstat(srcProvider, actualFrom, opts.signal);
          if (!srcStat) {
            throw new FsError("ENOENT", `Source not found: "${op.from}".`, { path: op.from });
          }
          if (srcStat.kind === "symlink") {
            // Never follow escaping symlink on copy
            if (!srcStat.linkTarget || !findContainingRoot(srcStat.linkTarget, opts.roots, opts.caseSensitive)) {
              throw new FsError("EACCES", `Refusing to copy symlink escaping authorized root: "${actualFrom}".`, {
                path: actualFrom,
              });
            }
          }

          await assertNoEscapingSymlinks(
            dstProvider,
            dstRoot,
            dstCanonical,
            opts.roots,
            opts.caseSensitive,
            opts.signal
          );
          const actualTo = await resolveActualPath(
            dstProvider,
            dstRoot,
            dstCanonical,
            opts.caseSensitive,
            opts.signal
          );
          const dstStat = await safeLstat(dstProvider, actualTo, opts.signal);

          if (srcStat.kind === "dir") {
            const dirResult = await copyDirectoryTree({
              opIndex,
              op,
              srcProvider,
              srcDir: actualFrom,
              dstProvider,
              dstDir: actualTo,
              dstRoot,
              dstExistedBefore: Boolean(dstStat),
              batchId,
              nextBackupSeq: () => ++backupSeq,
              opts,
              criteria,
              applyAllState,
              onFileCopied: (bytes, currentPath) => {
                completedFiles += 1;
                bytesTransferred += bytes;
                emitProgress(currentPath);
              },
              onDiscovered: (files, bytes) => {
                totalFiles += Math.max(0, files - 1);
                totalBytes += bytes;
              },
            });
            if (dirResult.cancelled) {
              recordResult({
                operation: op,
                status: "cancelled",
                error: new FsError("ECANCELED", "Copy was cancelled.", { path: actualTo }),
                stats: { bytes: dirResult.bytes, elapsedMs: Date.now() - opStart },
              });
              return;
            }
            // Push per-item journal entries for created files/dirs so undo NEVER deletes pre-existing files.
            if (!dstStat && dirResult.createdEverythingCleanly) {
              recordResult({
                operation: op,
                status: "done",
                actualDestination: actualTo,
                inverse: { kind: "delete", path: actualTo, recursive: true, toTrash: false },
                stats: { bytes: dirResult.bytes, elapsedMs: Date.now() - opStart },
              });
            } else {
              // Destination existed before: record individual reversible entries for created/backed-up items.
              for (const je of dirResult.subEntries) {
                journalEntries.push(je);
              }
              results[opIndex] = {
                operation: op,
                status: dirResult.anyCopied ? "done" : "skipped",
                actualDestination: actualTo,
                stats: { bytes: dirResult.bytes, elapsedMs: Date.now() - opStart },
              };
              completedOps += 1;
              opts.onOperationComplete?.(results[opIndex]);
              emitProgress(actualTo);
            }
            return;
          }

          if (dstStat) {
            const decision = await evaluateOverwriteDecision({
              opIndex,
              operation: op,
              policy: op.overwrite,
              from: actualFrom,
              to: actualTo,
              srcProvider,
              dstProvider,
              srcStat,
              dstStat,
              criteria,
              applyAllState,
              resolveConflict: opts.resolveConflict,
              signal: opts.signal,
            });
            if (decision === "cancel") {
              recordResult({
                operation: op,
                status: "cancelled",
                error: new FsError("ECANCELED", "Copy was cancelled by user.", { path: actualTo }),
                stats: { elapsedMs: Date.now() - opStart },
              });
              return;
            }
            if (decision === "skip") {
              recordResult({
                operation: op,
                status: "skipped",
                actualDestination: actualTo,
                stats: { bytes: 0, elapsedMs: Date.now() - opStart },
              });
              return;
            }
          }

          totalBytes += srcStat.size;
          const copied = await streamCopySingleFile({
            srcProvider,
            srcPath: actualFrom,
            srcStat,
            dstProvider,
            dstPath: actualTo,
            dstRoot,
            dstExists: Boolean(dstStat),
            batchId,
            backupSeq: ++backupSeq,
            preserveTimestamps,
            preservePermissions,
            signal: opts.signal,
          });
          completedFiles += 1;
          bytesTransferred += copied.bytes;

          const inverse: FolderOperation | null = dstStat
            ? copied.backupPath
              ? { kind: "move", from: copied.backupPath, to: actualTo, overwrite: "replace" }
              : null
            : { kind: "delete", path: actualTo, recursive: false, toTrash: false };

          recordResult(
            {
              operation: op,
              status: "done",
              actualDestination: actualTo,
              inverse,
              stats: { bytes: copied.bytes, elapsedMs: Date.now() - opStart },
            },
            copied.trashBatchDir ? { trashBatchDir: copied.trashBatchDir } : undefined
          );
          break;
        }

        case "move": {
          const srcRoot = assertWithinRoots(op.from, opts.roots, opts.caseSensitive);
          const dstRoot = assertWithinRoots(op.to, opts.roots, opts.caseSensitive);
          const destNameErr = validateEntryName(basenameFsPath(op.to), platform);
          if (destNameErr) throw new FsError("EPERM", destNameErr, { path: op.to });
          if (isTargetRoot(op.from, srcRoot, opts.caseSensitive)) {
            throw new FsError("EPERM", `Cannot move authorized root "${op.from}".`, { path: op.from });
          }
          if (isSelfOrDescendant(op.from, op.to, opts.caseSensitive)) {
            throw new FsError("EPERM", `Cannot move "${op.from}" into itself.`, { path: op.to });
          }

          const { provider: srcProvider, path: srcCanonical } = registry.resolve(op.from);
          const { provider: dstProvider, path: dstCanonical } = registry.resolve(op.to);
          const actualFrom = await resolveActualPath(
            srcProvider,
            srcRoot,
            srcCanonical,
            opts.caseSensitive,
            opts.signal
          );
          const srcStat = await safeLstat(srcProvider, actualFrom, opts.signal);
          if (!srcStat) {
            throw new FsError("ENOENT", `Source not found: "${op.from}".`, { path: op.from });
          }

          await assertNoEscapingSymlinks(
            dstProvider,
            dstRoot,
            dstCanonical,
            opts.roots,
            opts.caseSensitive,
            opts.signal
          );
          const actualTo = await resolveActualPath(
            dstProvider,
            dstRoot,
            dstCanonical,
            opts.caseSensitive,
            opts.signal
          );
          const dstStat = await safeLstat(dstProvider, actualTo, opts.signal);

          if (dstStat) {
            const decision = await evaluateOverwriteDecision({
              opIndex,
              operation: op,
              policy: op.overwrite,
              from: actualFrom,
              to: actualTo,
              srcProvider,
              dstProvider,
              srcStat,
              dstStat,
              criteria,
              applyAllState,
              resolveConflict: opts.resolveConflict,
              signal: opts.signal,
            });
            if (decision === "cancel") {
              recordResult({
                operation: op,
                status: "cancelled",
                error: new FsError("ECANCELED", "Move was cancelled by user.", { path: actualTo }),
                stats: { elapsedMs: Date.now() - opStart },
              });
              return;
            }
            if (decision === "skip") {
              recordResult({
                operation: op,
                status: "skipped",
                actualDestination: actualTo,
                stats: { bytes: 0, elapsedMs: Date.now() - opStart },
              });
              return;
            }
          }

          const createdDirs: FsPath[] = [];
          let backupPath: FsPath | undefined;
          let trashBatchDir: FsPath | undefined;
          const sameProvider = srcProvider === dstProvider;
          const canNativeMove = sameProvider && Boolean(dstProvider.move && dstProvider.capabilities.has("move"));

          if (canNativeMove) {
            await ensureDirTracked(dstProvider, parentFsPath(actualTo), dstRoot, createdDirs, opts.signal);
            if (dstStat) {
              const slot = await createTrashBatchSlot(
                dstProvider,
                dstRoot,
                batchId,
                `overwrite-${basenameFsPath(actualTo)}`,
                ++backupSeq,
                opts.signal
              );
              trashBatchDir = slot.trashBatchDir;
              backupPath = slot.trashPath;
              await dstProvider.move!(actualTo, backupPath, { overwrite: true, signal: opts.signal });
              try {
                await dstProvider.move!(actualFrom, actualTo, { overwrite: true, signal: opts.signal });
              } catch (err) {
                await dstProvider.move!(backupPath, actualTo, { overwrite: true }).catch(() => {});
                await cleanupCreatedPaths(dstProvider, [], [], createdDirs);
                throw err;
              }
            } else {
              try {
                await dstProvider.move!(actualFrom, actualTo, { overwrite: false, signal: opts.signal });
              } catch (err) {
                await cleanupCreatedPaths(dstProvider, [], [], createdDirs);
                throw err;
              }
            }
            completedFiles += 1;
            recordResult(
              {
                operation: op,
                status: "done",
                actualDestination: actualTo,
                inverse: { kind: "move", from: actualTo, to: actualFrom, overwrite: "replace" },
                stats: { bytes: srcStat.size, elapsedMs: Date.now() - opStart },
              },
              backupPath
                ? {
                    restoreBackup: { kind: "move", from: backupPath, to: actualTo, overwrite: "replace" },
                    trashBatchDir,
                  }
                : undefined
            );
            return;
          }

          // Cross-provider move (or provider lacks `move`): stream-copy first, remove source ONLY after write succeeds.
          if (!srcProvider.remove || !srcProvider.capabilities.has("remove")) {
            throw new FsError(
              "EPERM",
              `Source provider "${srcProvider.label}" does not support removing moved files.`,
              { path: actualFrom }
            );
          }

          let movedBytes = 0;
          if (srcStat.kind === "dir") {
            const dirRes = await copyDirectoryTree({
              opIndex,
              op: { kind: "copy", from: actualFrom, to: actualTo, overwrite: "replace" },
              srcProvider,
              srcDir: actualFrom,
              dstProvider,
              dstDir: actualTo,
              dstRoot,
              dstExistedBefore: Boolean(dstStat),
              batchId,
              nextBackupSeq: () => ++backupSeq,
              opts,
              criteria,
              applyAllState,
              onFileCopied: (bytes, currentPath) => {
                completedFiles += 1;
                bytesTransferred += bytes;
                emitProgress(currentPath);
              },
              onDiscovered: (files, bytes) => {
                totalFiles += Math.max(0, files - 1);
                totalBytes += bytes;
              },
            });
            if (dirRes.cancelled) {
              recordResult({
                operation: op,
                status: "cancelled",
                error: new FsError("ECANCELED", "Move was cancelled.", { path: actualTo }),
                stats: { bytes: dirRes.bytes, elapsedMs: Date.now() - opStart },
              });
              return;
            }
            movedBytes = dirRes.bytes;
          } else {
            totalBytes += srcStat.size;
            const copied = await streamCopySingleFile({
              srcProvider,
              srcPath: actualFrom,
              srcStat,
              dstProvider,
              dstPath: actualTo,
              dstRoot,
              dstExists: Boolean(dstStat),
              batchId,
              backupSeq: ++backupSeq,
              preserveTimestamps,
              preservePermissions,
              signal: opts.signal,
            });
            movedBytes = copied.bytes;
            backupPath = copied.backupPath;
            trashBatchDir = copied.trashBatchDir;
            completedFiles += 1;
            bytesTransferred += movedBytes;
          }

          // Only remove source after destination write completed cleanly!
          await srcProvider.remove(actualFrom, { recursive: srcStat.kind === "dir", signal: opts.signal });

          recordResult(
            {
              operation: op,
              status: "done",
              actualDestination: actualTo,
              inverse: { kind: "move", from: actualTo, to: actualFrom, overwrite: "replace" },
              stats: { bytes: movedBytes, elapsedMs: Date.now() - opStart },
            },
            backupPath
              ? {
                  restoreBackup: { kind: "move", from: backupPath, to: actualTo, overwrite: "replace" },
                  trashBatchDir,
                }
              : undefined
          );
          break;
        }

        case "rename": {
          const srcRoot = assertWithinRoots(op.from, opts.roots, opts.caseSensitive);
          const dstRoot = assertWithinRoots(op.to, opts.roots, opts.caseSensitive);
          if (isTargetRoot(op.from, srcRoot, opts.caseSensitive)) {
            throw new FsError("EPERM", `Cannot rename authorized root "${op.from}".`, { path: op.from });
          }
          if (!isSameParent(op.from, op.to, opts.caseSensitive)) {
            throw new FsError("EPERM", "Rename must remain within the same folder.", { path: op.to });
          }
          const newName = basenameFsPath(op.to);
          const nameErr = validateEntryName(newName, platform);
          if (nameErr) throw new FsError("EPERM", nameErr, { path: op.to });

          const { provider, path: srcCanonical } = registry.resolve(op.from);
          const { path: dstCanonical } = registry.resolve(op.to);
          if (!provider.move || !provider.capabilities.has("move")) {
            throw new FsError("EPERM", `Provider "${provider.label}" does not support renaming.`, {
              path: op.from,
            });
          }

          const actualFrom = await resolveActualPath(
            provider,
            srcRoot,
            srcCanonical,
            opts.caseSensitive,
            opts.signal
          );
          const srcStat = await safeLstat(provider, actualFrom, opts.signal);
          if (!srcStat) {
            throw new FsError("ENOENT", `Source not found: "${op.from}".`, { path: op.from });
          }
          await assertNoEscapingSymlinks(
            provider,
            dstRoot,
            dstCanonical,
            opts.roots,
            opts.caseSensitive,
            opts.signal
          );

          const caseOnly = Boolean(op.caseOnly) || isCaseOnlyChange(actualFrom, dstCanonical);
          const parentDir = parentFsPath(actualFrom);
          const targetPath = joinFsPath(parentDir, newName);

          if (actualFrom === targetPath) {
            recordResult({
              operation: op,
              status: "skipped",
              actualDestination: targetPath,
              stats: { elapsedMs: Date.now() - opStart },
            });
            return;
          }

          // Check sibling collision before touching disk.
          const siblings = await provider.list(parentDir, { signal: opts.signal }).catch(() => []);
          const exactCollision = siblings.find(
            (s) => s.name === newName && normalizeForCompare(s.path, true) !== normalizeForCompare(actualFrom, true)
          );
          if (exactCollision) {
            throw new FsError("EEXIST", `Destination "${newName}" already exists.`, { path: targetPath });
          }
          if (!caseOnly && !opts.caseSensitive) {
            const ciCollision = siblings.find(
              (s) =>
                s.name.toLowerCase() === newName.toLowerCase() &&
                normalizeForCompare(s.path, true) !== normalizeForCompare(actualFrom, true)
            );
            if (ciCollision) {
              throw new FsError(
                "EEXIST",
                `Destination "${newName}" conflicts with existing "${ciCollision.name}".`,
                { path: targetPath }
              );
            }
          }

          if (caseOnly) {
            // Safe two-step rename via a temp sibling works identically on case-insensitive
            // macOS/Windows filesystems AND BrowserFsProvider without losing data or duplicating.
            const tempPath = makeTempSiblingPath(actualFrom, "rename");
            await provider.move(actualFrom, tempPath, { overwrite: false, signal: opts.signal });
            try {
              await provider.move(tempPath, targetPath, { overwrite: false, signal: opts.signal });
            } catch (err) {
              await provider.move(tempPath, actualFrom, { overwrite: false }).catch(() => {});
              throw err;
            }
          } else {
            await provider.move(actualFrom, targetPath, { overwrite: false, signal: opts.signal });
          }

          completedFiles += 1;
          recordResult({
            operation: op,
            status: "done",
            actualDestination: targetPath,
            inverse: { kind: "rename", from: targetPath, to: actualFrom, ...(caseOnly ? { caseOnly: true } : {}) },
            stats: { elapsedMs: Date.now() - opStart },
          });
          break;
        }

        case "delete": {
          const root = assertWithinRoots(op.path, opts.roots, opts.caseSensitive);
          if (isTargetRoot(op.path, root, opts.caseSensitive)) {
            throw new FsError("EPERM", `Cannot delete authorized root "${op.path}".`, { path: op.path });
          }
          const { provider, path: canonical } = registry.resolve(op.path);
          const actualPath = await resolveActualPath(
            provider,
            root,
            canonical,
            opts.caseSensitive,
            opts.signal
          );
          const st = await safeLstat(provider, actualPath, opts.signal);
          if (!st) {
            throw new FsError("ENOENT", `Entry not found: "${op.path}".`, { path: op.path });
          }

          if (op.toTrash) {
            // Prefer OS trash when requested (`trashMode === "os"`) and supported; fall back to
            // reversible `.twincraft-trash/<batchId>/` whenever OS trash is unavailable or `trashMode === "local"`.
            if (trashMode === "os" && provider.trash && provider.capabilities.has("trash")) {
              try {
                await provider.trash(actualPath, { signal: opts.signal });
                completedFiles += 1;
                recordResult({
                  operation: op,
                  status: "done",
                  inverse: null,
                  stats: { bytes: st.size, elapsedMs: Date.now() - opStart },
                });
                return;
              } catch (err) {
                if (!(err instanceof FsError && err.code === "EPERM")) {
                  throw err;
                }
                // OS trash unavailable in this environment -> fall through to reversible `.twincraft-trash/`.
              }
            }

            if (!provider.move || !provider.capabilities.has("move")) {
              throw new FsError(
                "EPERM",
                `Provider "${provider.label}" does not support moving entries to trash. Use permanent delete instead.`,
                { path: actualPath }
              );
            }
            const { trashBatchDir, trashPath } = await createTrashBatchSlot(
              provider,
              root,
              batchId,
              basenameFsPath(actualPath),
              ++backupSeq,
              opts.signal
            );
            await provider.move(actualPath, trashPath, { overwrite: true, signal: opts.signal });
            completedFiles += 1;
            recordResult(
              {
                operation: op,
                status: "done",
                trashPath,
                inverse: { kind: "move", from: trashPath, to: actualPath, overwrite: "replace" },
                stats: { bytes: st.size, elapsedMs: Date.now() - opStart },
              },
              { trashBatchDir }
            );
            return;
          }

          // Permanent delete requires explicit confirmation flag inside the operation layer!
          if (!opts.confirmPermanentDelete) {
            throw new FsError(
              "EPERM",
              "Permanent delete requires explicit confirmation (`confirmPermanentDelete: true`).",
              { path: actualPath }
            );
          }
          if (!provider.remove || !provider.capabilities.has("remove")) {
            throw new FsError("EPERM", `Provider "${provider.label}" does not support deleting entries.`, {
              path: actualPath,
            });
          }
          await provider.remove(actualPath, { recursive: op.recursive, signal: opts.signal });
          completedFiles += 1;
          recordResult({
            operation: op,
            status: "done",
            inverse: null,
            stats: { bytes: st.size, elapsedMs: Date.now() - opStart },
          });
          break;
        }

        case "mkdir": {
          const root = assertWithinRoots(op.path, opts.roots, opts.caseSensitive);
          const nameErr = validateEntryName(basenameFsPath(op.path), platform);
          if (nameErr) throw new FsError("EPERM", nameErr, { path: op.path });

          const { provider, path: canonical } = registry.resolve(op.path);
          if (!provider.mkdir || !provider.capabilities.has("mkdir")) {
            throw new FsError("EPERM", `Provider "${provider.label}" does not support creating folders.`, {
              path: op.path,
            });
          }
          await assertNoEscapingSymlinks(
            provider,
            root,
            canonical,
            opts.roots,
            opts.caseSensitive,
            opts.signal
          );
          const actual = await resolveActualPath(
            provider,
            root,
            canonical,
            opts.caseSensitive,
            opts.signal
          );
          if (await safeLstat(provider, actual, opts.signal)) {
            throw new FsError("EEXIST", `Entry already exists: "${op.path}".`, { path: op.path });
          }
          await provider.mkdir(canonical, { recursive: false, signal: opts.signal });
          completedFiles += 1;
          recordResult({
            operation: op,
            status: "done",
            actualDestination: canonical,
            inverse: { kind: "delete", path: canonical, recursive: false, toTrash: false },
            stats: { elapsedMs: Date.now() - opStart },
          });
          break;
        }

        case "touch": {
          const root = assertWithinRoots(op.path, opts.roots, opts.caseSensitive);
          const { provider, path: canonical } = registry.resolve(op.path);
          if (!provider.utimes || !provider.capabilities.has("utimes")) {
            throw new FsError("EPERM", `Provider "${provider.label}" does not support updating timestamps.`, {
              path: op.path,
            });
          }
          const actual = await resolveActualPath(
            provider,
            root,
            canonical,
            opts.caseSensitive,
            opts.signal
          );
          const prevStat = await safeLstat(provider, actual, opts.signal);
          if (!prevStat) {
            throw new FsError("ENOENT", `Entry not found: "${op.path}".`, { path: op.path });
          }
          await provider.utimes(actual, op.mtimeMs, { signal: opts.signal });
          completedFiles += 1;
          recordResult({
            operation: op,
            status: "done",
            actualDestination: actual,
            inverse: { kind: "touch", path: actual, mtimeMs: prevStat.mtimeMs },
            stats: { elapsedMs: Date.now() - opStart },
          });
          break;
        }

        case "chmod": {
          const root = assertWithinRoots(op.path, opts.roots, opts.caseSensitive);
          const { provider, path: canonical } = registry.resolve(op.path);
          if (!provider.chmod || !provider.capabilities.has("chmod")) {
            throw new FsError("EPERM", `Provider "${provider.label}" does not support changing permissions.`, {
              path: op.path,
            });
          }
          const actual = await resolveActualPath(
            provider,
            root,
            canonical,
            opts.caseSensitive,
            opts.signal
          );
          const prevStat = await safeLstat(provider, actual, opts.signal);
          if (!prevStat) {
            throw new FsError("ENOENT", `Entry not found: "${op.path}".`, { path: op.path });
          }
          await provider.chmod(actual, op.mode);
          completedFiles += 1;
          recordResult({
            operation: op,
            status: "done",
            actualDestination: actual,
            inverse: prevStat.mode !== undefined ? { kind: "chmod", path: actual, mode: prevStat.mode } : null,
            stats: { elapsedMs: Date.now() - opStart },
          });
          break;
        }

        case "duplicate": {
          const root = assertWithinRoots(op.path, opts.roots, opts.caseSensitive);
          if (isTargetRoot(op.path, root, opts.caseSensitive)) {
            throw new FsError("EPERM", `Cannot duplicate authorized root "${op.path}".`, { path: op.path });
          }
          const { provider, path: canonical } = registry.resolve(op.path);
          const actualFrom = await resolveActualPath(
            provider,
            root,
            canonical,
            opts.caseSensitive,
            opts.signal
          );
          const srcStat = await safeLstat(provider, actualFrom, opts.signal);
          if (!srcStat) {
            throw new FsError("ENOENT", `Entry not found: "${op.path}".`, { path: op.path });
          }
          const dupPath = await computeDuplicatePath(provider, actualFrom, op.suffix, opts.signal);
          let dupBytes = 0;
          if (srcStat.kind === "dir") {
            const dirRes = await copyDirectoryTree({
              opIndex,
              op: { kind: "copy", from: actualFrom, to: dupPath, overwrite: "replace" },
              srcProvider: provider,
              srcDir: actualFrom,
              dstProvider: provider,
              dstDir: dupPath,
              dstRoot: root,
              dstExistedBefore: false,
              batchId,
              nextBackupSeq: () => ++backupSeq,
              opts,
              criteria,
              applyAllState,
              onFileCopied: (bytes, currentPath) => {
                completedFiles += 1;
                bytesTransferred += bytes;
                emitProgress(currentPath);
              },
              onDiscovered: (files, bytes) => {
                totalFiles += Math.max(0, files - 1);
                totalBytes += bytes;
              },
            });
            if (dirRes.cancelled) {
              recordResult({
                operation: op,
                status: "cancelled",
                error: new FsError("ECANCELED", "Duplicate was cancelled.", { path: dupPath }),
                stats: { bytes: dirRes.bytes, elapsedMs: Date.now() - opStart },
              });
              return;
            }
            dupBytes = dirRes.bytes;
          } else {
            totalBytes += srcStat.size;
            const copied = await streamCopySingleFile({
              srcProvider: provider,
              srcPath: actualFrom,
              srcStat,
              dstProvider: provider,
              dstPath: dupPath,
              dstRoot: root,
              dstExists: false,
              batchId,
              backupSeq: ++backupSeq,
              preserveTimestamps,
              preservePermissions,
              signal: opts.signal,
            });
            dupBytes = copied.bytes;
            completedFiles += 1;
            bytesTransferred += dupBytes;
          }

          recordResult({
            operation: op,
            status: "done",
            actualDestination: dupPath,
            inverse: {
              kind: "delete",
              path: dupPath,
              recursive: srcStat.kind === "dir",
              toTrash: false,
            },
            stats: { bytes: dupBytes, elapsedMs: Date.now() - opStart },
          });
          break;
        }

        case "write": {
          const dstRoot = assertWithinRoots(op.path, opts.roots, opts.caseSensitive);
          if (isTargetRoot(op.path, dstRoot, opts.caseSensitive)) {
            throw new FsError("EPERM", `Cannot write file over authorized root "${op.path}".`, {
              path: op.path,
            });
          }
          const destNameErr = validateEntryName(basenameFsPath(op.path), platform);
          if (destNameErr) throw new FsError("EPERM", destNameErr, { path: op.path });

          const { provider: dstProvider, path: dstCanonical } = registry.resolve(op.path);
          if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
            throw new FsError("EPERM", `Destination provider "${dstProvider.label}" does not support writing.`, {
              path: op.path,
            });
          }
          await assertNoEscapingSymlinks(
            dstProvider,
            dstRoot,
            dstCanonical,
            opts.roots,
            opts.caseSensitive,
            opts.signal
          );
          const actualTo = await resolveActualPath(
            dstProvider,
            dstRoot,
            dstCanonical,
            opts.caseSensitive,
            opts.signal
          );
          const dstStat = await safeLstat(dstProvider, actualTo, opts.signal);
          const payload = op.data ?? new Uint8Array(0);
          const syntheticStat: FsStat = {
            path: actualTo,
            name: basenameFsPath(actualTo),
            kind: "file",
            size: payload.byteLength,
            mtimeMs: op.mtimeMs ?? Date.now(),
            readable: true,
            writable: true,
          };

          if (dstStat) {
            if (dstStat.kind === "dir") {
              throw new FsError("EISDIR", `Cannot overwrite directory "${actualTo}" with a file.`, {
                path: actualTo,
              });
            }
            const decision = await evaluateOverwriteDecision({
              opIndex,
              operation: op,
              policy: op.overwrite,
              from: actualTo,
              to: actualTo,
              srcProvider: dstProvider,
              dstProvider,
              srcStat: syntheticStat,
              dstStat,
              criteria,
              applyAllState,
              resolveConflict: opts.resolveConflict,
              signal: opts.signal,
            });
            if (decision === "cancel") {
              recordResult({
                operation: op,
                status: "cancelled",
                error: new FsError("ECANCELED", "Write was cancelled by user.", { path: actualTo }),
                stats: { elapsedMs: Date.now() - opStart },
              });
              return;
            }
            if (decision === "skip") {
              recordResult({
                operation: op,
                status: "skipped",
                actualDestination: actualTo,
                stats: { bytes: 0, elapsedMs: Date.now() - opStart },
              });
              return;
            }
          }

          totalBytes += payload.byteLength;
          const written = await stageAndWriteBytes({
            data: payload,
            mode: op.mode,
            mtimeMs: op.mtimeMs,
            dstProvider,
            dstPath: actualTo,
            dstRoot,
            dstExists: Boolean(dstStat),
            batchId,
            backupSeq: ++backupSeq,
            preserveTimestamps,
            preservePermissions,
            signal: opts.signal,
          });
          completedFiles += 1;
          bytesTransferred += written.bytes;

          const inverse: FolderOperation | null = dstStat
            ? written.backupPath
              ? { kind: "move", from: written.backupPath, to: actualTo, overwrite: "replace" }
              : null
            : { kind: "delete", path: actualTo, recursive: false, toTrash: false };

          recordResult(
            {
              operation: op,
              status: "done",
              actualDestination: actualTo,
              inverse,
              stats: { bytes: written.bytes, elapsedMs: Date.now() - opStart },
            },
            written.trashBatchDir ? { trashBatchDir: written.trashBatchDir } : undefined
          );
          break;
        }
      }
    } catch (err) {
      const fsErr = toFsError(err, "to" in op ? op.to : op.path);
      const isCancelled = opts.signal?.aborted || fsErr.code === "ECANCELED";
      recordResult({
        operation: op,
        status: isCancelled ? "cancelled" : "failed",
        error: fsErr,
        stats: { elapsedMs: Date.now() - opStart },
      });
      if (isCancelled || stopOnError) {
        stopped = true;
      }
    }
  };

  // Schedule execution: parallelize independent file copies (up to `concurrency`),
  // while keeping any operations targeting overlapping destinations or non-copy ops sequential.
  let idx = 0;
  while (idx < ops.length) {
    const first = ops[idx];
    if (
      concurrency > 1 &&
      !stopped &&
      !applyAllState.cancelled &&
      !opts.signal?.aborted &&
      canRunConcurrently(first) &&
      first.overwrite !== "ask"
    ) {
      const wave: Array<{ index: number; op: FolderOperation; key: string }> = [
        { index: idx, op: first, key: destinationKey(first, opts.caseSensitive) },
      ];
      let nextIdx = idx + 1;
      while (nextIdx < ops.length && wave.length < concurrency) {
        const cand = ops[nextIdx];
        if (!canRunConcurrently(cand) || cand.overwrite === "ask") break;
        const candKey = destinationKey(cand, opts.caseSensitive);
        if (wave.some((w) => pathsOverlap(w.key, candKey))) break;
        wave.push({ index: nextIdx, op: cand, key: candKey });
        nextIdx += 1;
      }
      await Promise.all(wave.map((item) => runSingle(item.index, item.op)));
      idx = nextIdx;
    } else {
      await runSingle(idx, first);
      idx += 1;
    }
  }

  let done = 0;
  let skipped = 0;
  let failed = 0;
  let cancelled = 0;
  for (const r of results) {
    if (!r) continue;
    if (r.status === "done") done += 1;
    else if (r.status === "skipped") skipped += 1;
    else if (r.status === "failed") failed += 1;
    else if (r.status === "cancelled") cancelled += 1;
  }

  if (opts.journal && journalEntries.length > 0) {
    opts.journal.recordBatch({
      batchId,
      label: opts.batchLabel ?? summarizeBatchLabel(ops),
      at: startedAt,
      entries: journalEntries,
      roots: opts.roots,
    });
  }

  return {
    batchId,
    results,
    journalEntries,
    summary: {
      done,
      skipped,
      failed,
      cancelled,
      bytesTransferred,
      elapsedMs: Date.now() - startedAt,
    },
    cancelled: cancelled > 0 || Boolean(opts.signal?.aborted) || applyAllState.cancelled,
  };
}

interface CopyDirResult {
  bytes: number;
  cancelled: boolean;
  anyCopied: boolean;
  createdEverythingCleanly: boolean;
  subEntries: JournalEntry[];
}

async function copyDirectoryTree(params: {
  opIndex: number;
  op: Extract<FolderOperation, { kind: "copy" }>;
  srcProvider: FileSystemProvider;
  srcDir: FsPath;
  dstProvider: FileSystemProvider;
  dstDir: FsPath;
  dstRoot: FsPath;
  dstExistedBefore: boolean;
  batchId: string;
  nextBackupSeq: () => number;
  opts: ExecuteOperationsOptions;
  criteria: FolderCriteria;
  applyAllState: { policy: Exclude<OverwritePolicy, "ask"> | null; cancelled: boolean };
  onFileCopied: (bytes: number, currentPath: string) => void;
  onDiscovered: (files: number, bytes: number) => void;
}): Promise<CopyDirResult> {
  const {
    opIndex,
    op,
    srcProvider,
    srcDir,
    dstProvider,
    dstDir,
    dstRoot,
    dstExistedBefore,
    batchId,
    nextBackupSeq,
    opts,
    criteria,
    applyAllState,
    onFileCopied,
    onDiscovered,
  } = params;

  const createdFiles: FsPath[] = [];
  const createdDirs: FsPath[] = [];
  const subEntries: JournalEntry[] = [];
  let bytes = 0;
  let anyCopied = false;

  const items: Array<{ rel: string; srcPath: FsPath; kind: "file" | "dir"; stat: FsStat }> = [];
  const walk = async (curSrc: FsPath, relPrefix: string) => {
    checkAborted(opts.signal, curSrc);
    const children = await srcProvider.list(curSrc, { signal: opts.signal });
    for (const child of children) {
      checkAborted(opts.signal, child.path);
      if (
        child.name === TWINCRAFT_TRASH_DIR ||
        child.name.startsWith(TWINCRAFT_TEMP_PREFIX) ||
        child.name.startsWith(".twincraft-merge-")
      )
        continue;
      const rel = relPrefix ? `${relPrefix}/${child.name}` : child.name;
      const st = await safeLstat(srcProvider, child.path, opts.signal);
      if (!st) continue;
      if (st.kind === "symlink") {
        // Skip symlinks pointing outside roots
        if (!st.linkTarget || !findContainingRoot(st.linkTarget, opts.roots, opts.caseSensitive)) {
          continue;
        }
      }
      if (st.kind === "dir") {
        items.push({ rel, srcPath: child.path, kind: "dir", stat: st });
        await walk(child.path, rel);
      } else if (st.kind === "file") {
        items.push({ rel, srcPath: child.path, kind: "file", stat: st });
      }
    }
  };
  await walk(srcDir, "");

  const fileItems = items.filter((it) => it.kind === "file");
  onDiscovered(
    fileItems.length,
    fileItems.reduce((s, it) => s + it.stat.size, 0)
  );

  try {
    await ensureDirTracked(dstProvider, dstDir, dstRoot, createdDirs, opts.signal);
    if (!dstExistedBefore) anyCopied = true;

    for (const item of items) {
      if (opts.signal?.aborted || applyAllState.cancelled) {
        if (!dstExistedBefore) {
          await cleanupCreatedPaths(dstProvider, [], createdFiles, createdDirs);
        }
        return {
          bytes,
          cancelled: true,
          anyCopied,
          createdEverythingCleanly: false,
          subEntries,
        };
      }

      const targetPath = joinFsPath(dstDir, item.rel);
      if (item.kind === "dir") {
        const existed = await safeLstat(dstProvider, targetPath, opts.signal);
        if (!existed) {
          await ensureDirTracked(dstProvider, targetPath, dstRoot, createdDirs, opts.signal);
          subEntries.push({
            id: nextToken("je"),
            batchId,
            at: Date.now(),
            operation: { kind: "mkdir", path: targetPath },
            inverse: { kind: "delete", path: targetPath, recursive: false, toTrash: false },
            status: "done",
          });
          anyCopied = true;
        }
        continue;
      }

      const existing = await safeLstat(dstProvider, targetPath, opts.signal);
      if (existing) {
        const decision = await evaluateOverwriteDecision({
          opIndex,
          operation: { kind: "copy", from: item.srcPath, to: targetPath, overwrite: op.overwrite },
          policy: op.overwrite,
          from: item.srcPath,
          to: targetPath,
          srcProvider,
          dstProvider,
          srcStat: item.stat,
          dstStat: existing,
          criteria,
          applyAllState,
          resolveConflict: opts.resolveConflict,
          signal: opts.signal,
        });
        if (decision === "cancel") {
          if (!dstExistedBefore) {
            await cleanupCreatedPaths(dstProvider, [], createdFiles, createdDirs);
          }
          return {
            bytes,
            cancelled: true,
            anyCopied,
            createdEverythingCleanly: false,
            subEntries,
          };
        }
        if (decision === "skip") continue;
      }

      const copied = await streamCopySingleFile({
        srcProvider,
        srcPath: item.srcPath,
        srcStat: item.stat,
        dstProvider,
        dstPath: targetPath,
        dstRoot,
        dstExists: Boolean(existing),
        batchId,
        backupSeq: nextBackupSeq(),
        preserveTimestamps: opts.preserveTimestamps ?? true,
        preservePermissions: opts.preservePermissions ?? true,
        signal: opts.signal,
      });

      if (!existing) createdFiles.push(targetPath);
      bytes += copied.bytes;
      anyCopied = true;
      onFileCopied(copied.bytes, targetPath);

      subEntries.push({
        id: nextToken("je"),
        batchId,
        at: Date.now(),
        operation: { kind: "copy", from: item.srcPath, to: targetPath, overwrite: op.overwrite },
        inverse: existing
          ? copied.backupPath
            ? { kind: "move", from: copied.backupPath, to: targetPath, overwrite: "replace" }
            : null
          : { kind: "delete", path: targetPath, recursive: false, toTrash: false },
        status: "done",
        ...(copied.trashBatchDir ? { trashBatchDir: copied.trashBatchDir } : {}),
      });
    }

    return {
      bytes,
      cancelled: false,
      anyCopied,
      createdEverythingCleanly: !dstExistedBefore,
      subEntries,
    };
  } catch (err) {
    if (!dstExistedBefore) {
      await cleanupCreatedPaths(dstProvider, [], createdFiles, createdDirs);
    }
    throw err;
  }
}

/**
 * Undo a batch (or the last undoable batch when `batchId` is omitted) on `journal`.
 * Enforces session lock and root confinement via `executeOperations`.
 */
export async function undoJournalBatch(
  journal: UndoJournal,
  opts: {
    batchId?: string;
    entryId?: string;
    locked?: boolean;
    roots?: FsPath[];
    caseSensitive?: boolean;
    registry?: ProviderRegistry;
    signal?: AbortSignal;
    onEntryUndone?: (entry: JournalEntry, result: OperationResult) => void;
  }
): Promise<UndoBatchOutcome | null> {
  assertSessionUnlocked(opts.locked);
  const executeInverse = async (
    op: FolderOperation,
    ctx: {
      roots: FsPath[];
      caseSensitive: boolean;
      locked?: boolean;
      registry: ProviderRegistry;
      signal?: AbortSignal;
    }
  ): Promise<OperationResult> => {
    const batchRes = await executeOperations([op], {
      roots: ctx.roots,
      caseSensitive: ctx.caseSensitive,
      locked: ctx.locked,
      registry: ctx.registry,
      signal: ctx.signal,
      stopOnError: true,
      // Undo of copy/mkdir/duplicate intentionally removes ONLY what the op created.
      confirmPermanentDelete: op.kind === "delete" && !op.toTrash,
      trashMode: "local",
    });
    return batchRes.results[0];
  };

  const undoCtx = {
    locked: opts.locked,
    roots: opts.roots,
    caseSensitive: opts.caseSensitive,
    registry: opts.registry,
    signal: opts.signal,
    executeInverse,
    onEntryUndone: opts.onEntryUndone,
  };

  if (opts.entryId) {
    return journal.undoEntry(opts.entryId, undoCtx);
  }
  if (opts.batchId) {
    return journal.undoBatch(opts.batchId, undoCtx);
  }
  return journal.undoLastBatch(undoCtx);
}

function summarizeBatchLabel(ops: readonly FolderOperation[]): string {
  if (ops.length === 0) return "Empty batch";
  if (ops.length === 1) {
    const op = ops[0];
    switch (op.kind) {
      case "copy":
        return `Copy "${basenameFsPath(op.from)}"`;
      case "move":
        return `Move "${basenameFsPath(op.from)}"`;
      case "delete":
        return `${op.toTrash ? "Trash" : "Delete"} "${basenameFsPath(op.path)}"`;
      case "mkdir":
        return `New folder "${basenameFsPath(op.path)}"`;
      case "rename":
        return `Rename "${basenameFsPath(op.from)}" to "${basenameFsPath(op.to)}"`;
      case "touch":
        return `Touch "${basenameFsPath(op.path)}"`;
      case "chmod":
        return `Chmod "${basenameFsPath(op.path)}"`;
      case "duplicate":
        return `Duplicate "${basenameFsPath(op.path)}"`;
      case "write":
        return `Write "${basenameFsPath(op.path)}"`;
    }
  }
  const counts = new Map<FolderOperation["kind"], number>();
  for (const op of ops) counts.set(op.kind, (counts.get(op.kind) ?? 0) + 1);
  const parts = [...counts.entries()].map(([k, n]) => `${k} (${n})`);
  return `Batch: ${parts.join(", ")}`;
}
