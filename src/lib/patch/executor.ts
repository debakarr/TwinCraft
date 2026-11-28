/**
 * Provider-backed dry-run planner and atomic/revertible commit engine for
 * unified patches (issue #14).
 *
 * Pure TypeScript: uses only the `@/lib/fs` provider contract, so both the
 * browser/Electron UI and a future Node CLI can share the exact same logic.
 *
 * Security & safety invariants:
 * - Path traversal (`..`), absolute paths, drive letters, NUL bytes, and
 *   symlinks resolving outside the selected target root are rejected before
 *   any read or write.
 * - `assertSessionUnlocked()` is enforced before any write/delete/mkdir.
 * - Dry-run captures `(existed, size, mtimeMs, hash)` per target; commit
 *   re-verifies every target before mutating any file and refuses with
 *   `TARGET_CHANGED` if anything drifted since preview.
 * - Multi-file apply maintains a rollback journal: if any write/delete fails
 *   mid-batch, every prior change is reverted so no half-applied files remain.
 */
import {
  FsError,
  fsRegistry,
  isFsError,
  joinFsPath,
  parseFsPath,
  readStreamBytes,
  type FileSystemProvider,
  type FsPath,
  type ProviderRegistry,
} from "@/lib/fs";
import { hashBytes } from "@/lib/jobs/hash";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import {
  applyPatchFile,
  DEFAULT_APPLY_OPTIONS,
  type ApplyOptions,
  type ApplyResult,
  type RejectFile,
} from "./apply";
import type { PatchFile, PatchSet } from "./parse";
import { ancestorsOf, resolvePatchPath } from "./paths";
import { buildUnifiedDiffPreview } from "./sideBySide";

export type PatchApplyErrorCode =
  | "SECURITY_VIOLATION"
  | "TARGET_CHANGED"
  | "CONFIRMATION_REQUIRED"
  | "READ_ONLY_ROOT"
  | "APPLY_FAILED";

export class PatchApplyError extends Error {
  readonly code: PatchApplyErrorCode;
  readonly details?: string[];

  constructor(code: PatchApplyErrorCode, message: string, details?: string[]) {
    super(message);
    this.name = "PatchApplyError";
    this.code = code;
    this.details = details;
  }
}

export interface TargetSnapshot {
  existed: boolean;
  size: number;
  mtimeMs: number;
  hash: string;
  content: string;
  bytes: Uint8Array;
}

export type PatchFileAction = "modify" | "create" | "delete" | "rename" | "binary" | "invalid";

export type PatchFileStatus =
  | "clean"
  | "offset"
  | "partial"
  | "rejected"
  | "already-applied"
  | "binary"
  | "rename-not-applied"
  | "security-error"
  | "error";

export interface PatchFilePlan {
  fileIndex: number;
  file: PatchFile;
  action: PatchFileAction;
  status: PatchFileStatus;
  /** Validated relative path under target root (null when invalid or security-blocked). */
  resolvedPath: string | null;
  /** Validated relative source path for renames. */
  resolvedOldPath: string | null;
  /** Canonical provider `FsPath` for the destination/primary file. */
  targetFsPath: FsPath | null;
  /** Canonical provider `FsPath` for the rename source file. */
  oldFsPath: FsPath | null;
  snapshot: TargetSnapshot | null;
  oldSnapshot: TargetSnapshot | null;
  applyResult: ApplyResult | null;
  /** Resulting file text when written, or `null` when deleted / not applicable. */
  proposedContent: string | null;
  /** Standard unified diff of the proposed change against the current target. */
  unifiedDiff: string;
  requiresCreateConfirm: boolean;
  requiresDeleteConfirm: boolean;
  /** True when commit should perform filesystem mutations for this entry. */
  willMutate: boolean;
  error?: string;
}

export interface PlanPatchOptions extends Partial<ApplyOptions> {
  strip: number;
  /** Opt-in to apply git renames as copy + delete (default `false`). */
  applyRenames?: boolean;
  /** Per-file set of 0-based hunk indices skipped by the user. */
  skippedHunks?: ReadonlyMap<number, ReadonlySet<number>>;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

export interface PatchApplyPlan {
  targetRoot: FsPath;
  strip: number;
  applyRenames: boolean;
  applyOptions: ApplyOptions;
  files: PatchFilePlan[];
  writable: boolean;
  requiresCreateConfirm: boolean;
  requiresDeleteConfirm: boolean;
  /** Paths of files to be created (for confirmation UI). */
  filesToCreate: string[];
  /** Paths of files to be deleted (for confirmation UI). */
  filesToDelete: string[];
  /** Combined `.rej` file across all rejected hunks, or `null` if none. */
  combinedRejects: RejectFile | null;
  stats: {
    totalFiles: number;
    clean: number;
    offset: number;
    partial: number;
    rejected: number;
    alreadyApplied: number;
    binary: number;
    renameNotApplied: number;
    errors: number;
    hunksApplied: number;
    hunksOffset: number;
    hunksFuzz: number;
    hunksRejected: number;
    hunksAlreadyApplied: number;
    hunksSkipped: number;
  };
}

export interface CommitPatchOptions {
  /** Session read-only lock flag (enforced via `assertSessionUnlocked`). */
  locked?: boolean;
  /** Explicit user confirmation for creating new files. */
  confirmCreate?: boolean;
  /** Explicit user confirmation for deleting files. */
  confirmDelete?: boolean;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

export interface PatchCommitSummary {
  appliedFiles: string[];
  createdFiles: string[];
  deletedFiles: string[];
  renamedFiles: Array<{ from: string; to: string }>;
  skippedFiles: string[];
  alreadyAppliedFiles: string[];
  rejects: RejectFile | null;
  stats: {
    filesModified: number;
    filesCreated: number;
    filesDeleted: number;
    filesRenamed: number;
    hunksApplied: number;
    hunksOffset: number;
    hunksFuzz: number;
    hunksRejected: number;
    hunksAlreadyApplied: number;
    hunksSkipped: number;
  };
}

const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

function isInsideCanonicalRoot(rootCanonical: FsPath, candidate: FsPath): boolean {
  const cleanRoot = rootCanonical.replace(/\/+$/, "");
  const cleanCand = candidate.replace(/\/+$/, "");
  return cleanCand === cleanRoot || cleanCand.startsWith(cleanRoot + "/");
}

/**
 * Verify that `relPath` joined under `targetRoot` stays strictly confined to
 * `targetRoot` and that neither any existing ancestor nor the leaf is a symlink
 * resolving outside `targetRoot` (or outside the provider root).
 */
export async function verifyPathWithinRoot(
  targetRoot: FsPath,
  relPath: string,
  registry: ProviderRegistry = fsRegistry,
  signal?: AbortSignal
): Promise<{ ok: true; fsPath: FsPath } | { ok: false; reason: string }> {
  const { provider, path: rootCanonical } = registry.resolve(targetRoot);
  const candidate = joinFsPath(rootCanonical, relPath);
  const { path: candidateCanonical } = registry.resolve(candidate);

  if (candidateCanonical === rootCanonical || !isInsideCanonicalRoot(rootCanonical, candidateCanonical)) {
    return {
      ok: false,
      reason: `Resolved path "${relPath}" escapes the selected target root.`,
    };
  }

  // Walk every ancestor + leaf with followSymlinks=false to detect symlink escapes.
  const checkRels = [...ancestorsOf(relPath), relPath];
  for (const rel of checkRels) {
    const entryPath = joinFsPath(rootCanonical, rel);
    try {
      const st = await provider.stat(entryPath, { followSymlinks: false, signal });
      if (st.kind === "symlink") {
        if (!st.linkTarget) {
          return {
            ok: false,
            reason: `Symlink "${rel}" resolves outside the allowed target root.`,
          };
        }
        const resolvedTarget = registry.resolve(st.linkTarget).path;
        if (!isInsideCanonicalRoot(rootCanonical, resolvedTarget)) {
          return {
            ok: false,
            reason: `Symlink "${rel}" points outside the selected target root.`,
          };
        }
        // Also probe following symlinks so multi-hop escapes or loops are caught.
        try {
          await provider.stat(entryPath, { followSymlinks: true, signal });
        } catch (followErr) {
          if (isFsError(followErr) && followErr.code === "ENOENT") {
            // Dangling symlink whose immediate linkTarget was already verified inside root.
            continue;
          }
          if (isFsError(followErr) && (followErr.code === "EACCES" || followErr.code === "ELOOP")) {
            return {
              ok: false,
              reason: `Symlink "${rel}" cannot be followed safely: ${followErr.message}`,
            };
          }
          throw followErr;
        }
      }
    } catch (err) {
      if (isFsError(err) && err.code === "ENOENT") {
        // Missing intermediate directory or file to be created: remaining deeper segments won't exist either.
        break;
      }
      if (isFsError(err) && (err.code === "EACCES" || err.code === "ELOOP")) {
        return {
          ok: false,
          reason: `Access blocked for "${rel}": ${err.message}`,
        };
      }
      if (isFsError(err) && err.code === "ENOTDIR") {
        return {
          ok: false,
          reason: `Parent component of "${rel}" is not a directory.`,
        };
      }
      throw err;
    }
  }

  return { ok: true, fsPath: candidateCanonical };
}

async function captureSnapshot(
  path: FsPath,
  provider: FileSystemProvider,
  signal?: AbortSignal
): Promise<TargetSnapshot> {
  try {
    const st = await provider.stat(path, { followSymlinks: true, signal });
    if (st.kind === "dir") {
      throw new FsError("EISDIR", `Target "${path}" is a directory, not a file.`, { path });
    }
    const stream = await provider.read(path, { signal });
    const bytes = await readStreamBytes(stream, { signal });
    return {
      existed: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      hash: hashBytes(bytes),
      content: textDecoder.decode(bytes),
      bytes,
    };
  } catch (err) {
    if (isFsError(err) && err.code === "ENOENT") {
      const empty = new Uint8Array(0);
      return {
        existed: false,
        size: 0,
        mtimeMs: 0,
        hash: hashBytes(empty),
        content: "",
        bytes: empty,
      };
    }
    throw err;
  }
}

function snapshotsMatch(a: TargetSnapshot, b: TargetSnapshot): boolean {
  if (a.existed !== b.existed) return false;
  if (!a.existed) return true;
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.hash === b.hash;
}

function combineRejectFiles(plans: readonly PatchFilePlan[]): RejectFile | null {
  const parts: string[] = [];
  const allHunks = [];
  let firstPath: string | null = null;
  for (const p of plans) {
    const rej = p.applyResult?.rejects;
    if (!rej) continue;
    if (!firstPath) firstPath = rej.path;
    parts.push(rej.text.trimEnd());
    allHunks.push(...rej.hunks);
  }
  if (parts.length === 0) return null;
  return {
    path: plans.filter((p) => p.applyResult?.rejects).length === 1 && firstPath ? firstPath : "patch.rej",
    hunks: allHunks,
    text: parts.join("\n\n") + "\n",
  };
}

function effectiveAction(file: PatchFile, reverse: boolean): PatchFileAction {
  if (file.meta.isBinary) return "binary";
  if (file.meta.isRename) return "rename";
  if (!reverse) {
    if (file.meta.isNew || (file.oldPath === null && file.newPath !== null)) return "create";
    if (file.meta.isDeleted || (file.newPath === null && file.oldPath !== null)) return "delete";
  } else {
    if (file.meta.isNew || (file.oldPath === null && file.newPath !== null)) return "delete";
    if (file.meta.isDeleted || (file.newPath === null && file.oldPath !== null)) return "create";
  }
  if (file.oldPath === null && file.newPath === null) return "invalid";
  return "modify";
}

function providerSupportsWrite(provider: FileSystemProvider, rootCanonical: FsPath): boolean {
  if (!provider.write || !provider.capabilities.has("write")) return false;
  // Check provider-specific writability hook when exposed (BrowserFsProvider, MemCompatProvider).
  const maybe = provider as unknown as { isWritable?: (p: FsPath) => boolean };
  if (typeof maybe.isWritable === "function") return maybe.isWritable(rootCanonical);
  return true;
}

/**
 * Compute a complete dry-run preview plan for applying `patchSet` to `targetRoot`.
 * Never modifies the filesystem.
 */
export async function planPatchApply(
  patchSet: PatchSet,
  targetRoot: FsPath,
  options: PlanPatchOptions,
  registry: ProviderRegistry = fsRegistry
): Promise<PatchApplyPlan> {
  const { provider, path: rootCanonical } = registry.resolve(targetRoot);
  const applyOptions: ApplyOptions = {
    offset: options.offset ?? DEFAULT_APPLY_OPTIONS.offset,
    fuzzWhitespace: options.fuzzWhitespace ?? DEFAULT_APPLY_OPTIONS.fuzzWhitespace,
    ignoreLineEndings: options.ignoreLineEndings ?? DEFAULT_APPLY_OPTIONS.ignoreLineEndings,
    reverse: options.reverse ?? DEFAULT_APPLY_OPTIONS.reverse,
    keepGoing: options.keepGoing ?? DEFAULT_APPLY_OPTIONS.keepGoing,
  };
  const applyRenames = Boolean(options.applyRenames);
  const writable = providerSupportsWrite(provider, rootCanonical);
  const filePlans: PatchFilePlan[] = [];

  for (let idx = 0; idx < patchSet.files.length; idx++) {
    const file = patchSet.files[idx];
    const action = effectiveAction(file, applyOptions.reverse);
    const skip = options.skippedHunks?.get(idx);

    if (action === "binary") {
      const rawName = file.newPath ?? file.oldPath;
      const resPath = rawName ? resolvePatchPath(rawName, options.strip) : null;
      filePlans.push({
        fileIndex: idx,
        file,
        action: "binary",
        status: "binary",
        resolvedPath: resPath?.ok ? resPath.path : null,
        resolvedOldPath: null,
        targetFsPath: null,
        oldFsPath: null,
        snapshot: null,
        oldSnapshot: null,
        applyResult: null,
        proposedContent: null,
        unifiedDiff: "",
        requiresCreateConfirm: false,
        requiresDeleteConfirm: false,
        willMutate: false,
        error: "Binary patch cannot be applied. Use git to apply binary changes.",
      });
      continue;
    }

    if (action === "invalid") {
      filePlans.push({
        fileIndex: idx,
        file,
        action: "invalid",
        status: "error",
        resolvedPath: null,
        resolvedOldPath: null,
        targetFsPath: null,
        oldFsPath: null,
        snapshot: null,
        oldSnapshot: null,
        applyResult: null,
        proposedContent: null,
        unifiedDiff: "",
        requiresCreateConfirm: false,
        requiresDeleteConfirm: false,
        willMutate: false,
        error: "Patch entry has no valid file path.",
      });
      continue;
    }

    // Resolve paths according to forward vs reverse direction.
    const rawPrimary =
      action === "create"
        ? applyOptions.reverse
          ? file.oldPath
          : file.newPath
        : action === "delete"
          ? applyOptions.reverse
            ? file.newPath
            : file.oldPath
          : action === "rename"
            ? applyOptions.reverse
              ? file.oldPath
              : file.newPath
            : file.newPath ?? file.oldPath;

    const rawSource =
      action === "rename" ? (applyOptions.reverse ? file.newPath : file.oldPath) : null;

    const primaryRes = resolvePatchPath(rawPrimary, options.strip);
    if (!primaryRes.ok) {
      filePlans.push({
        fileIndex: idx,
        file,
        action,
        status: "security-error",
        resolvedPath: null,
        resolvedOldPath: null,
        targetFsPath: null,
        oldFsPath: null,
        snapshot: null,
        oldSnapshot: null,
        applyResult: null,
        proposedContent: null,
        unifiedDiff: "",
        requiresCreateConfirm: false,
        requiresDeleteConfirm: false,
        willMutate: false,
        error: primaryRes.reason,
      });
      continue;
    }

    const primaryCheck = await verifyPathWithinRoot(rootCanonical, primaryRes.path, registry, options.signal);
    if (!primaryCheck.ok) {
      filePlans.push({
        fileIndex: idx,
        file,
        action,
        status: "security-error",
        resolvedPath: primaryRes.path,
        resolvedOldPath: null,
        targetFsPath: null,
        oldFsPath: null,
        snapshot: null,
        oldSnapshot: null,
        applyResult: null,
        proposedContent: null,
        unifiedDiff: "",
        requiresCreateConfirm: false,
        requiresDeleteConfirm: false,
        willMutate: false,
        error: primaryCheck.reason,
      });
      continue;
    }

    let oldRelPath: string | null = null;
    let oldFsPath: FsPath | null = null;
    if (action === "rename") {
      const oldRes = resolvePatchPath(rawSource, options.strip);
      if (!oldRes.ok) {
        filePlans.push({
          fileIndex: idx,
          file,
          action,
          status: "security-error",
          resolvedPath: primaryRes.path,
          resolvedOldPath: null,
          targetFsPath: primaryCheck.fsPath,
          oldFsPath: null,
          snapshot: null,
          oldSnapshot: null,
          applyResult: null,
          proposedContent: null,
          unifiedDiff: "",
          requiresCreateConfirm: false,
          requiresDeleteConfirm: false,
          willMutate: false,
          error: oldRes.reason,
        });
        continue;
      }
      const oldCheck = await verifyPathWithinRoot(rootCanonical, oldRes.path, registry, options.signal);
      if (!oldCheck.ok) {
        filePlans.push({
          fileIndex: idx,
          file,
          action,
          status: "security-error",
          resolvedPath: primaryRes.path,
          resolvedOldPath: oldRes.path,
          targetFsPath: primaryCheck.fsPath,
          oldFsPath: null,
          snapshot: null,
          oldSnapshot: null,
          applyResult: null,
          proposedContent: null,
          unifiedDiff: "",
          requiresCreateConfirm: false,
          requiresDeleteConfirm: false,
          willMutate: false,
          error: oldCheck.reason,
        });
        continue;
      }
      oldRelPath = oldRes.path;
      oldFsPath = oldCheck.fsPath;
    }

    // Rename without user opt-in: surface clear status and never mutate.
    if (action === "rename" && !applyRenames) {
      filePlans.push({
        fileIndex: idx,
        file,
        action: "rename",
        status: "rename-not-applied",
        resolvedPath: primaryRes.path,
        resolvedOldPath: oldRelPath,
        targetFsPath: primaryCheck.fsPath,
        oldFsPath,
        snapshot: null,
        oldSnapshot: null,
        applyResult: null,
        proposedContent: null,
        unifiedDiff: "",
        requiresCreateConfirm: false,
        requiresDeleteConfirm: false,
        willMutate: false,
        error: "Rename not applied. Enable \"Apply renames\" to copy and delete.",
      });
      continue;
    }

    try {
      const targetSnap = await captureSnapshot(primaryCheck.fsPath, provider, options.signal);
      const oldSnap = oldFsPath ? await captureSnapshot(oldFsPath, provider, options.signal) : null;

      if (action === "create") {
        // Target already exists: check if it already matches the newly created content.
        const expectedRes = applyPatchFile("", file, applyOptions, skip);
        if (targetSnap.existed) {
          if (targetSnap.content === expectedRes.content) {
            filePlans.push({
              fileIndex: idx,
              file,
              action: "create",
              status: "already-applied",
              resolvedPath: primaryRes.path,
              resolvedOldPath: null,
              targetFsPath: primaryCheck.fsPath,
              oldFsPath: null,
              snapshot: targetSnap,
              oldSnapshot: null,
              applyResult: {
                ...expectedRes,
                hunks: expectedRes.hunks.map((h) => ({ ...h, status: "already-applied" })),
                stats: {
                  ...expectedRes.stats,
                  applied: 0,
                  alreadyApplied: expectedRes.hunks.length,
                },
              },
              proposedContent: targetSnap.content,
              unifiedDiff: "",
              requiresCreateConfirm: false,
              requiresDeleteConfirm: false,
              willMutate: false,
            });
          } else {
            filePlans.push({
              fileIndex: idx,
              file,
              action: "create",
              status: "rejected",
              resolvedPath: primaryRes.path,
              resolvedOldPath: null,
              targetFsPath: primaryCheck.fsPath,
              oldFsPath: null,
              snapshot: targetSnap,
              oldSnapshot: null,
              applyResult: expectedRes,
              proposedContent: null,
              unifiedDiff: "",
              requiresCreateConfirm: false,
              requiresDeleteConfirm: false,
              willMutate: false,
              error: `Cannot create "${primaryRes.path}": file already exists with different content.`,
            });
          }
          continue;
        }
        const status: PatchFileStatus = expectedRes.stats.rejected > 0 ? "rejected" : "clean";
        const willMutate = status === "clean";
        filePlans.push({
          fileIndex: idx,
          file,
          action: "create",
          status,
          resolvedPath: primaryRes.path,
          resolvedOldPath: null,
          targetFsPath: primaryCheck.fsPath,
          oldFsPath: null,
          snapshot: targetSnap,
          oldSnapshot: null,
          applyResult: expectedRes,
          proposedContent: willMutate ? expectedRes.content : null,
          unifiedDiff: willMutate
            ? buildUnifiedDiffPreview("/dev/null", primaryRes.path, "", expectedRes.content)
            : "",
          requiresCreateConfirm: willMutate,
          requiresDeleteConfirm: false,
          willMutate,
        });
        continue;
      }

      if (action === "delete") {
        if (!targetSnap.existed) {
          filePlans.push({
            fileIndex: idx,
            file,
            action: "delete",
            status: "already-applied",
            resolvedPath: primaryRes.path,
            resolvedOldPath: null,
            targetFsPath: primaryCheck.fsPath,
            oldFsPath: null,
            snapshot: targetSnap,
            oldSnapshot: null,
            applyResult: null,
            proposedContent: null,
            unifiedDiff: "",
            requiresCreateConfirm: false,
            requiresDeleteConfirm: false,
            willMutate: false,
          });
          continue;
        }
        const res = file.hunks.length > 0 ? applyPatchFile(targetSnap.content, file, applyOptions, skip) : null;
        const rejected = res ? res.stats.rejected > 0 : false;
        const willMutate = !rejected && (res === null || res.stats.skipped < res.hunks.length);
        filePlans.push({
          fileIndex: idx,
          file,
          action: "delete",
          status: rejected ? "rejected" : res && res.stats.offset > 0 ? "offset" : "clean",
          resolvedPath: primaryRes.path,
          resolvedOldPath: null,
          targetFsPath: primaryCheck.fsPath,
          oldFsPath: null,
          snapshot: targetSnap,
          oldSnapshot: null,
          applyResult: res,
          proposedContent: null,
          unifiedDiff: willMutate
            ? buildUnifiedDiffPreview(primaryRes.path, "/dev/null", targetSnap.content, "")
            : "",
          requiresCreateConfirm: false,
          requiresDeleteConfirm: willMutate,
          willMutate,
          ...(rejected ? { error: `Target "${primaryRes.path}" does not match deleted file hunks.` } : {}),
        });
        continue;
      }

      if (action === "rename") {
        // Rename: read from oldFsPath, apply hunks, write to targetFsPath, delete oldFsPath.
        if (!oldSnap?.existed) {
          if (targetSnap.existed) {
            filePlans.push({
              fileIndex: idx,
              file,
              action: "rename",
              status: "already-applied",
              resolvedPath: primaryRes.path,
              resolvedOldPath: oldRelPath,
              targetFsPath: primaryCheck.fsPath,
              oldFsPath,
              snapshot: targetSnap,
              oldSnapshot: oldSnap,
              applyResult: null,
              proposedContent: targetSnap.content,
              unifiedDiff: "",
              requiresCreateConfirm: false,
              requiresDeleteConfirm: false,
              willMutate: false,
            });
          } else {
            filePlans.push({
              fileIndex: idx,
              file,
              action: "rename",
              status: "error",
              resolvedPath: primaryRes.path,
              resolvedOldPath: oldRelPath,
              targetFsPath: primaryCheck.fsPath,
              oldFsPath,
              snapshot: targetSnap,
              oldSnapshot: oldSnap,
              applyResult: null,
              proposedContent: null,
              unifiedDiff: "",
              requiresCreateConfirm: false,
              requiresDeleteConfirm: false,
              willMutate: false,
              error: `Rename source "${oldRelPath}" does not exist.`,
            });
          }
          continue;
        }
        if (targetSnap.existed && oldFsPath !== primaryCheck.fsPath) {
          filePlans.push({
            fileIndex: idx,
            file,
            action: "rename",
            status: "rejected",
            resolvedPath: primaryRes.path,
            resolvedOldPath: oldRelPath,
            targetFsPath: primaryCheck.fsPath,
            oldFsPath,
            snapshot: targetSnap,
            oldSnapshot: oldSnap,
            applyResult: null,
            proposedContent: null,
            unifiedDiff: "",
            requiresCreateConfirm: false,
            requiresDeleteConfirm: false,
            willMutate: false,
            error: `Rename destination "${primaryRes.path}" already exists.`,
          });
          continue;
        }
        const res =
          file.hunks.length > 0 ? applyPatchFile(oldSnap.content, file, applyOptions, skip) : null;
        const proposed = res ? res.content : oldSnap.content;
        const rejected = res ? res.stats.rejected > 0 : false;
        const hasApplied = res ? res.stats.applied > 0 : true;
        const status: PatchFileStatus = rejected
          ? hasApplied
            ? "partial"
            : "rejected"
          : res && (res.stats.offset > 0 || res.stats.fuzz > 0)
            ? "offset"
            : "clean";
        const willMutate = !rejected || (applyOptions.keepGoing && hasApplied);
        filePlans.push({
          fileIndex: idx,
          file,
          action: "rename",
          status,
          resolvedPath: primaryRes.path,
          resolvedOldPath: oldRelPath,
          targetFsPath: primaryCheck.fsPath,
          oldFsPath,
          snapshot: targetSnap,
          oldSnapshot: oldSnap,
          applyResult: res,
          proposedContent: willMutate ? proposed : null,
          unifiedDiff: buildUnifiedDiffPreview(oldRelPath ?? primaryRes.path, primaryRes.path, oldSnap.content, proposed),
          requiresCreateConfirm: false,
          requiresDeleteConfirm: false,
          willMutate,
        });
        continue;
      }

      // action === "modify"
      if (!targetSnap.existed) {
        filePlans.push({
          fileIndex: idx,
          file,
          action: "modify",
          status: "error",
          resolvedPath: primaryRes.path,
          resolvedOldPath: null,
          targetFsPath: primaryCheck.fsPath,
          oldFsPath: null,
          snapshot: targetSnap,
          oldSnapshot: null,
          applyResult: null,
          proposedContent: null,
          unifiedDiff: "",
          requiresCreateConfirm: false,
          requiresDeleteConfirm: false,
          willMutate: false,
          error: `Target file "${primaryRes.path}" does not exist.`,
        });
        continue;
      }

      const res = applyPatchFile(targetSnap.content, file, applyOptions, skip);
      const { applied, offset, rejected, fuzz, alreadyApplied } = res.stats;
      let status: PatchFileStatus;
      if (rejected > 0 && applied > 0) status = "partial";
      else if (rejected > 0) status = "rejected";
      else if (applied === 0 && alreadyApplied > 0) status = "already-applied";
      else if (offset > 0 || fuzz > 0) status = "offset";
      else status = "clean";

      const willMutate = applied > 0 && res.content !== targetSnap.content;
      filePlans.push({
        fileIndex: idx,
        file,
        action: "modify",
        status,
        resolvedPath: primaryRes.path,
        resolvedOldPath: null,
        targetFsPath: primaryCheck.fsPath,
        oldFsPath: null,
        snapshot: targetSnap,
        oldSnapshot: null,
        applyResult: res,
        proposedContent: res.content,
        unifiedDiff: willMutate
          ? buildUnifiedDiffPreview(primaryRes.path, primaryRes.path, targetSnap.content, res.content)
          : "",
        requiresCreateConfirm: false,
        requiresDeleteConfirm: false,
        willMutate,
      });
    } catch (err) {
      filePlans.push({
        fileIndex: idx,
        file,
        action,
        status: "error",
        resolvedPath: primaryRes.path,
        resolvedOldPath: oldRelPath,
        targetFsPath: primaryCheck.fsPath,
        oldFsPath,
        snapshot: null,
        oldSnapshot: null,
        applyResult: null,
        proposedContent: null,
        unifiedDiff: "",
        requiresCreateConfirm: false,
        requiresDeleteConfirm: false,
        willMutate: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const filesToCreate = filePlans
    .filter((f) => f.requiresCreateConfirm && f.resolvedPath)
    .map((f) => f.resolvedPath!);
  const filesToDelete = filePlans
    .filter((f) => f.requiresDeleteConfirm && f.resolvedPath)
    .map((f) => f.resolvedPath!);

  const stats = {
    totalFiles: filePlans.length,
    clean: 0,
    offset: 0,
    partial: 0,
    rejected: 0,
    alreadyApplied: 0,
    binary: 0,
    renameNotApplied: 0,
    errors: 0,
    hunksApplied: 0,
    hunksOffset: 0,
    hunksFuzz: 0,
    hunksRejected: 0,
    hunksAlreadyApplied: 0,
    hunksSkipped: 0,
  };
  for (const fp of filePlans) {
    if (fp.status === "clean") stats.clean++;
    else if (fp.status === "offset") stats.offset++;
    else if (fp.status === "partial") stats.partial++;
    else if (fp.status === "rejected") stats.rejected++;
    else if (fp.status === "already-applied") stats.alreadyApplied++;
    else if (fp.status === "binary") stats.binary++;
    else if (fp.status === "rename-not-applied") stats.renameNotApplied++;
    else stats.errors++;

    if (fp.applyResult) {
      stats.hunksApplied += fp.applyResult.stats.applied;
      stats.hunksOffset += fp.applyResult.stats.offset;
      stats.hunksFuzz += fp.applyResult.stats.fuzz;
      stats.hunksRejected += fp.applyResult.stats.rejected;
      stats.hunksAlreadyApplied += fp.applyResult.stats.alreadyApplied;
      stats.hunksSkipped += fp.applyResult.stats.skipped;
    }
  }

  return {
    targetRoot: rootCanonical,
    strip: options.strip,
    applyRenames,
    applyOptions,
    files: filePlans,
    writable,
    requiresCreateConfirm: filesToCreate.length > 0,
    requiresDeleteConfirm: filesToDelete.length > 0,
    filesToCreate,
    filesToDelete,
    combinedRejects: combineRejectFiles(filePlans),
    stats,
  };
}

interface RollbackOp {
  kind: "write" | "delete" | "mkdir";
  path: FsPath;
  existed: boolean;
  previousBytes?: Uint8Array;
}

const NATIVELY_ATOMIC_SCHEMES = new Set(["browser", "desktop", "memory", "mem"]);

async function writeFileAtomically(
  provider: FileSystemProvider,
  targetPath: FsPath,
  bytes: Uint8Array,
  signal?: AbortSignal
): Promise<void> {
  if (!provider.write) {
    throw new PatchApplyError("READ_ONLY_ROOT", `Provider "${provider.label}" does not support writing.`);
  }
  const { providerId } = parseFsPath(targetPath);
  if (NATIVELY_ATOMIC_SCHEMES.has(providerId) || !provider.move || !provider.capabilities.has("move")) {
    await provider.write(targetPath, bytes, { signal });
    return;
  }
  // Generic provider fallback: write sibling temp file and rename over target.
  const slash = targetPath.lastIndexOf("/");
  const dir = slash >= 0 ? targetPath.slice(0, slash) : targetPath;
  const base = slash >= 0 ? targetPath.slice(slash + 1) : "file";
  const tmpPath = `${dir}/.${base}.twincraft-patch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    await provider.write(tmpPath, bytes, { signal });
    await provider.move(tmpPath, targetPath, { overwrite: true, signal });
  } catch (err) {
    if (provider.remove) {
      await provider.remove(tmpPath).catch(() => {});
    }
    throw err;
  }
}

async function ensureAncestors(
  provider: FileSystemProvider,
  rootCanonical: FsPath,
  relPath: string,
  journal: RollbackOp[],
  signal?: AbortSignal
): Promise<void> {
  const dirs = ancestorsOf(relPath);
  if (dirs.length === 0) return;
  if (!provider.mkdir || !provider.capabilities.has("mkdir")) {
    throw new PatchApplyError("READ_ONLY_ROOT", `Provider "${provider.label}" does not support creating directories.`);
  }
  for (const dirRel of dirs) {
    const dirPath = joinFsPath(rootCanonical, dirRel);
    let exists = false;
    try {
      const st = await provider.stat(dirPath, { followSymlinks: true, signal });
      if (st.kind !== "dir") {
        throw new FsError("ENOTDIR", `"${dirRel}" exists and is not a directory.`, { path: dirPath });
      }
      exists = true;
    } catch (err) {
      if (!(isFsError(err) && err.code === "ENOENT")) throw err;
    }
    if (!exists) {
      await provider.mkdir(dirPath, { recursive: false, signal });
      journal.push({ kind: "mkdir", path: dirPath, existed: false });
    }
  }
}

async function rollbackJournal(
  provider: FileSystemProvider,
  journal: readonly RollbackOp[]
): Promise<string[]> {
  const failures: string[] = [];
  for (let i = journal.length - 1; i >= 0; i--) {
    const op = journal[i];
    try {
      if (op.kind === "write") {
        if (op.existed && op.previousBytes !== undefined) {
          await provider.write?.(op.path, op.previousBytes);
        } else {
          await provider.remove?.(op.path);
        }
      } else if (op.kind === "delete") {
        if (op.previousBytes !== undefined) {
          await provider.write?.(op.path, op.previousBytes);
        }
      } else if (op.kind === "mkdir") {
        await provider.remove?.(op.path, { recursive: false });
      }
    } catch (err) {
      failures.push(`${op.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return failures;
}

/**
 * Commit a previously computed `PatchApplyPlan` to disk through `registry`.
 *
 * Guarantees:
 * 1. Enforces `assertSessionUnlocked(opts.locked)`.
 * 2. Requires explicit `confirmCreate`/`confirmDelete` when creating/deleting files.
 * 3. Re-validates path confinement, symlinks, and target snapshots (size/mtime/hash)
 *    before writing a single byte; refuses with `TARGET_CHANGED` on drift.
 * 4. Rolls back all earlier writes/deletes/mkdirs if any operation fails mid-batch.
 */
export async function commitPatchPlan(
  plan: PatchApplyPlan,
  opts: CommitPatchOptions = {},
  registry: ProviderRegistry = fsRegistry
): Promise<PatchCommitSummary> {
  // 1. Session lock guard (never UI-only).
  assertSessionUnlocked(opts.locked);

  // 2. Confirmations for destructive/creation operations.
  if (plan.requiresCreateConfirm && !opts.confirmCreate) {
    throw new PatchApplyError(
      "CONFIRMATION_REQUIRED",
      `Explicit confirmation is required before creating ${plan.filesToCreate.length} new file(s).`,
      plan.filesToCreate
    );
  }
  if (plan.requiresDeleteConfirm && !opts.confirmDelete) {
    throw new PatchApplyError(
      "CONFIRMATION_REQUIRED",
      `Explicit confirmation is required before deleting ${plan.filesToDelete.length} file(s).`,
      plan.filesToDelete
    );
  }

  const { provider, path: rootCanonical } = registry.resolve(plan.targetRoot);
  const mutations = plan.files.filter((f) => f.willMutate);

  if (mutations.length > 0 && !providerSupportsWrite(provider, rootCanonical)) {
    throw new PatchApplyError(
      "READ_ONLY_ROOT",
      `Target root "${plan.targetRoot}" is read-only and cannot be modified.`
    );
  }

  // 3. Pre-flight security + staleness verification across ALL targets before any write.
  const changedTargets: string[] = [];
  for (const fp of mutations) {
    if (!fp.resolvedPath || !fp.targetFsPath) {
      throw new PatchApplyError(
        "SECURITY_VIOLATION",
        fp.error ?? "Refused to apply entry with invalid target path."
      );
    }
    const recheck = await verifyPathWithinRoot(rootCanonical, fp.resolvedPath, registry, opts.signal);
    if (!recheck.ok) {
      throw new PatchApplyError("SECURITY_VIOLATION", recheck.reason);
    }
    if (fp.snapshot) {
      const live = await captureSnapshot(fp.targetFsPath, provider, opts.signal);
      if (!snapshotsMatch(fp.snapshot, live)) {
        changedTargets.push(fp.resolvedPath);
      }
    }
    if (fp.action === "rename" && fp.resolvedOldPath && fp.oldFsPath) {
      const oldCheck = await verifyPathWithinRoot(rootCanonical, fp.resolvedOldPath, registry, opts.signal);
      if (!oldCheck.ok) {
        throw new PatchApplyError("SECURITY_VIOLATION", oldCheck.reason);
      }
      if (fp.oldSnapshot) {
        const liveOld = await captureSnapshot(fp.oldFsPath, provider, opts.signal);
        if (!snapshotsMatch(fp.oldSnapshot, liveOld)) {
          changedTargets.push(fp.resolvedOldPath);
        }
      }
    }
    if ((fp.action === "delete" || fp.action === "rename") && (!provider.remove || !provider.capabilities.has("remove"))) {
      throw new PatchApplyError(
        "READ_ONLY_ROOT",
        `Provider "${provider.label}" does not support deleting files.`
      );
    }
  }

  if (changedTargets.length > 0) {
    throw new PatchApplyError(
      "TARGET_CHANGED",
      `Target file(s) changed since preview: ${changedTargets.join(", ")}. Refresh preview before applying.`,
      changedTargets
    );
  }

  // 4. Execute mutations with transactional rollback journal.
  const journal: RollbackOp[] = [];
  const appliedFiles: string[] = [];
  const createdFiles: string[] = [];
  const deletedFiles: string[] = [];
  const renamedFiles: Array<{ from: string; to: string }> = [];

  try {
    for (const fp of mutations) {
      if (fp.action === "create") {
        await ensureAncestors(provider, rootCanonical, fp.resolvedPath!, journal, opts.signal);
        const bytes = textEncoder.encode(fp.proposedContent ?? "");
        await writeFileAtomically(provider, fp.targetFsPath!, bytes, opts.signal);
        journal.push({ kind: "write", path: fp.targetFsPath!, existed: false });
        createdFiles.push(fp.resolvedPath!);
      } else if (fp.action === "delete") {
        await provider.remove!(fp.targetFsPath!, { signal: opts.signal });
        journal.push({
          kind: "delete",
          path: fp.targetFsPath!,
          existed: true,
          previousBytes: fp.snapshot?.bytes ?? new Uint8Array(0),
        });
        deletedFiles.push(fp.resolvedPath!);
      } else if (fp.action === "rename") {
        await ensureAncestors(provider, rootCanonical, fp.resolvedPath!, journal, opts.signal);
        const bytes = textEncoder.encode(fp.proposedContent ?? "");
        await writeFileAtomically(provider, fp.targetFsPath!, bytes, opts.signal);
        journal.push({
          kind: "write",
          path: fp.targetFsPath!,
          existed: Boolean(fp.snapshot?.existed),
          previousBytes: fp.snapshot?.existed ? fp.snapshot.bytes : undefined,
        });
        if (fp.oldFsPath && fp.oldFsPath !== fp.targetFsPath) {
          await provider.remove!(fp.oldFsPath, { signal: opts.signal });
          journal.push({
            kind: "delete",
            path: fp.oldFsPath,
            existed: true,
            previousBytes: fp.oldSnapshot?.bytes ?? new Uint8Array(0),
          });
        }
        renamedFiles.push({ from: fp.resolvedOldPath!, to: fp.resolvedPath! });
      } else if (fp.action === "modify") {
        const bytes = textEncoder.encode(fp.proposedContent ?? "");
        await writeFileAtomically(provider, fp.targetFsPath!, bytes, opts.signal);
        journal.push({
          kind: "write",
          path: fp.targetFsPath!,
          existed: true,
          previousBytes: fp.snapshot?.bytes ?? new Uint8Array(0),
        });
        appliedFiles.push(fp.resolvedPath!);
      }
    }
  } catch (err) {
    const rollbackErrors = await rollbackJournal(provider, journal);
    const baseMsg = err instanceof Error ? err.message : String(err);
    const rollbackNote =
      rollbackErrors.length === 0
        ? "All earlier changes in this batch were reverted cleanly."
        : `Rollback encountered errors: ${rollbackErrors.join("; ")}`;
    throw new PatchApplyError("APPLY_FAILED", `Patch apply failed: ${baseMsg}. ${rollbackNote}`, rollbackErrors);
  }

  const alreadyAppliedFiles = plan.files
    .filter((f) => f.status === "already-applied")
    .map((f) => f.resolvedPath ?? f.file.newPath ?? f.file.oldPath ?? "unknown");
  const skippedFiles = plan.files
    .filter((f) => !f.willMutate && f.status !== "already-applied")
    .map((f) => f.resolvedPath ?? f.file.newPath ?? f.file.oldPath ?? "unknown");

  return {
    appliedFiles,
    createdFiles,
    deletedFiles,
    renamedFiles,
    skippedFiles,
    alreadyAppliedFiles,
    rejects: plan.combinedRejects,
    stats: {
      filesModified: appliedFiles.length,
      filesCreated: createdFiles.length,
      filesDeleted: deletedFiles.length,
      filesRenamed: renamedFiles.length,
      hunksApplied: plan.stats.hunksApplied,
      hunksOffset: plan.stats.hunksOffset,
      hunksFuzz: plan.stats.hunksFuzz,
      hunksRejected: plan.stats.hunksRejected,
      hunksAlreadyApplied: plan.stats.hunksAlreadyApplied,
      hunksSkipped: plan.stats.hunksSkipped,
    },
  };
}
