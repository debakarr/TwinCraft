/**
 * Safe sync plan executor, stale-plan guard, dry-run pass, and post-sync
 * verification built on the #20 operation layer and #18 criteria engine.
 *
 * Guarantees:
 * - Enforces session lock (`assertSessionUnlocked`).
 * - Requires preview confirmation (`confirmPreviewed: true`) for any real write.
 * - Verifies `plan.inputHash` (when `currentResult` supplied) and on-disk metadata
 *   before mutating any file; refuses stale plans without side effects.
 * - Executes in strict safe phases:
 *   1. Create directories (`mkdir`).
 *   2. Copy files (`copy`, bounded parallelism, streaming).
 *   3. Delete orphans (`delete`) LAST — and skips deletes if any copy failed or cancelled.
 * - Records all operations into one `UndoJournal` batch for single-step Undo Sync.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import {
  DEFAULT_FOLDER_CRITERIA,
  type FolderCriteria,
} from "@/lib/folder/criteria";
import {
  buildEntrySideInfo,
  combineVerdict,
  compareContentFromProviders,
  evaluateQuickTest,
  shouldRunContentTest,
} from "@/lib/folder/engine";
import {
  executeOperations,
  planOperations,
  resolveActualPath,
  type FolderOperation,
  type OperationResult,
} from "@/lib/folder/operations";
import type { JournalEntry } from "@/lib/folder/undoJournal";
import { checkAborted, FsError, toFsError } from "@/lib/fs/errors";
import { fsRegistry, joinFsPath } from "@/lib/fs/registry";
import type { FileSystemProvider, FsPath, FsStat, ProviderRegistry } from "@/lib/fs/types";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import type { EntryStatus } from "@/types";
import { computeSyncInputHash, isCopyAction, isDeleteAction, isMkdirAction } from "./plan";
import type {
  SyncExecutionResult,
  SyncItem,
  SyncItemExecutionResult,
  SyncPlan,
  SyncRunOptions,
  SyncVerificationMismatch,
  SyncVerificationResult,
} from "./types";

export class SyncStalePlanError extends FsError {
  readonly staleCode = "STALE_PLAN" as const;

  constructor(
    message = "Folder contents changed since the sync preview was built. Refresh and re-preview before syncing.",
    path?: FsPath
  ) {
    super("EEXIST", message, { path });
    this.name = "SyncStalePlanError";
  }
}

let syncBatchSeq = 0;
function nextSyncBatchId(): string {
  syncBatchSeq += 1;
  return `sync-${Date.now().toString(36)}-${syncBatchSeq.toString(36)}`;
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
  });
}

function sideExpectedOnLeft(item: SyncItem): boolean {
  return item.status !== "right-only" && item.status !== "folder-right-only";
}

function sideExpectedOnRight(item: SyncItem): boolean {
  return item.status !== "left-only" && item.status !== "folder-left-only";
}

function leftRelFor(item: SyncItem): string {
  return item.leftPath ?? item.path;
}

function rightRelFor(item: SyncItem): string {
  return item.rightPath ?? item.path;
}

/**
 * Verify that none of the planned active paths changed on disk since the
 * comparison result was captured. Permission/read errors (`EACCES`, `EPERM`) are
 * deferred to execution so per-item failures are recorded without aborting the batch.
 */
async function verifyDiskFreshness(
  plan: SyncPlan,
  leftRoot: FsPath,
  rightRoot: FsPath,
  ctx: {
    caseSensitive: boolean;
    registry: ProviderRegistry;
    signal?: AbortSignal;
  }
): Promise<void> {
  const leftResolved = ctx.registry.resolve(leftRoot);
  const rightResolved = ctx.registry.resolve(rightRoot);

  const checkSide = async (
    provider: FileSystemProvider,
    rootPath: FsPath,
    relPath: string,
    expectedPresent: boolean,
    kind: SyncItem["kind"],
    expectedSize: number | null,
    expectedMtime: number | null
  ): Promise<void> => {
    const candidate = joinFsPath(rootPath, relPath);
    let actual: FsPath;
    let st: FsStat | null;
    try {
      actual = await resolveActualPath(provider, rootPath, candidate, ctx.caseSensitive, ctx.signal);
      st = await safeLstat(provider, actual, ctx.signal);
    } catch (err) {
      if (err instanceof FsError && (err.code === "EACCES" || err.code === "EPERM" || err.code === "EIO")) {
        return;
      }
      throw err;
    }

    if (expectedPresent && !st) {
      throw new SyncStalePlanError(
        `Stale sync plan: "${relPath}" no longer exists on disk. Refresh before syncing.`,
        actual
      );
    }
    if (!expectedPresent && st) {
      throw new SyncStalePlanError(
        `Stale sync plan: "${relPath}" now exists unexpectedly on disk. Refresh before syncing.`,
        actual
      );
    }
    if (expectedPresent && st && kind === "file") {
      if (expectedSize !== null && st.size !== expectedSize) {
        throw new SyncStalePlanError(
          `Stale sync plan: "${relPath}" size changed (${expectedSize} -> ${st.size} bytes). Refresh before syncing.`,
          actual
        );
      }
      if (expectedMtime !== null && expectedMtime > 0 && Math.abs(st.mtimeMs - expectedMtime) > 2) {
        throw new SyncStalePlanError(
          `Stale sync plan: "${relPath}" was modified since preview. Refresh before syncing.`,
          actual
        );
      }
    }
  };

  for (const item of plan.items) {
    if (item.action === "leave") continue;
    checkAborted(ctx.signal, item.path);

    if (item.action === "copy-lr" || item.action === "delete-left" || item.action === "mkdir-right") {
      await checkSide(
        leftResolved.provider,
        leftResolved.path,
        leftRelFor(item),
        sideExpectedOnLeft(item),
        item.kind,
        item.leftSize,
        item.leftModified
      );
    }
    if (item.action === "copy-rl" || item.action === "delete-right" || item.action === "mkdir-left") {
      await checkSide(
        rightResolved.provider,
        rightResolved.path,
        rightRelFor(item),
        sideExpectedOnRight(item),
        item.kind,
        item.rightSize,
        item.rightModified
      );
    }
    // Check target side hasn't silently appeared/changed before copy overwrite
    if (item.action === "copy-lr") {
      await checkSide(
        rightResolved.provider,
        rightResolved.path,
        rightRelFor(item),
        sideExpectedOnRight(item),
        item.kind,
        item.rightSize,
        item.rightModified
      );
    } else if (item.action === "copy-rl") {
      await checkSide(
        leftResolved.provider,
        leftResolved.path,
        leftRelFor(item),
        sideExpectedOnLeft(item),
        item.kind,
        item.leftSize,
        item.leftModified
      );
    }
  }
}

function buildOperationForItem(
  item: SyncItem,
  leftRoot: FsPath,
  rightRoot: FsPath,
  toTrash: boolean
): FolderOperation | null {
  const lPath = joinFsPath(leftRoot, leftRelFor(item));
  const rPath = joinFsPath(rightRoot, rightRelFor(item));

  switch (item.action) {
    case "leave":
      return null;
    case "mkdir-left":
      return { kind: "mkdir", path: lPath };
    case "mkdir-right":
      return { kind: "mkdir", path: rPath };
    case "copy-lr":
      return { kind: "copy", from: lPath, to: rPath, overwrite: "replace" };
    case "copy-rl":
      return { kind: "copy", from: rPath, to: lPath, overwrite: "replace" };
    case "delete-left":
      return {
        kind: "delete",
        path: lPath,
        recursive: item.kind === "dir" && !item.isEmptyDir,
        toTrash,
      };
    case "delete-right":
      return {
        kind: "delete",
        path: rPath,
        recursive: item.kind === "dir" && !item.isEmptyDir,
        toTrash,
      };
  }
}

function providerSupportsTrash(provider: FileSystemProvider): boolean {
  return provider.capabilities.has("move") || provider.capabilities.has("trash");
}

function toItemOutcome(res: OperationResult, item: SyncItem): SyncItemExecutionResult {
  return {
    item,
    outcome: res.status,
    ...(res.error ? { error: { code: res.error.code, message: res.error.message } } : {}),
    ...(res.stats?.bytes !== undefined ? { bytes: res.stats.bytes } : {}),
    elapsedMs: res.stats?.elapsedMs ?? 0,
    ...(res.actualDestination ? { actualDestination: res.actualDestination } : {}),
    ...(res.trashPath ? { trashPath: res.trashPath } : {}),
  };
}

/**
 * Re-run comparison criteria (#18) on affected sync paths to catch silent
 * provider failures, permission issues, or mismatched writes.
 */
export async function verifySyncItems(
  plan: SyncPlan,
  leftRoot: FsPath,
  rightRoot: FsPath,
  opts?: {
    caseSensitive?: boolean;
    registry?: ProviderRegistry;
    criteria?: FolderCriteria;
    signal?: AbortSignal;
    onlySucceededPaths?: ReadonlySet<string>;
  }
): Promise<SyncVerificationResult> {
  const startedAt = Date.now();
  const registry = opts?.registry ?? fsRegistry;
  const criteria = opts?.criteria ?? DEFAULT_FOLDER_CRITERIA;
  const caseSensitive = opts?.caseSensitive ?? criteria.quick.caseSensitiveNames;
  const leftResolved = registry.resolve(leftRoot);
  const rightResolved = registry.resolve(rightRoot);

  let checked = 0;
  let matched = 0;
  const remainingDifferences: SyncVerificationMismatch[] = [];

  for (const item of plan.items) {
    if (item.action === "leave") continue;
    if (opts?.onlySucceededPaths && !opts.onlySucceededPaths.has(item.path)) continue;
    checkAborted(opts?.signal, item.path);

    checked += 1;
    const lTarget = await resolveActualPath(
      leftResolved.provider,
      leftResolved.path,
      joinFsPath(leftResolved.path, leftRelFor(item)),
      caseSensitive,
      opts?.signal
    );
    const rTarget = await resolveActualPath(
      rightResolved.provider,
      rightResolved.path,
      joinFsPath(rightResolved.path, rightRelFor(item)),
      caseSensitive,
      opts?.signal
    );

    try {
      const [lStat, rStat] = await Promise.all([
        safeLstat(leftResolved.provider, lTarget, opts?.signal),
        safeLstat(rightResolved.provider, rTarget, opts?.signal),
      ]);

      if (item.action === "delete-left") {
        if (!lStat) {
          matched += 1;
        } else {
          remainingDifferences.push({
            path: item.path,
            expected: "deleted on left",
            actualStatus: "left_only",
            reason: "Left entry still exists after delete",
          });
        }
        continue;
      }

      if (item.action === "delete-right") {
        if (!rStat) {
          matched += 1;
        } else {
          remainingDifferences.push({
            path: item.path,
            expected: "deleted on right",
            actualStatus: "right_only",
            reason: "Right entry still exists after delete",
          });
        }
        continue;
      }

      if (item.action === "mkdir-left" || item.action === "mkdir-right") {
        if (lStat?.kind === "dir" && rStat?.kind === "dir") {
          matched += 1;
        } else {
          remainingDifferences.push({
            path: item.path,
            expected: "directory on both sides",
            actualStatus: lStat ? "folder_left_only" : rStat ? "folder_right_only" : "folder_error",
            reason: !lStat ? "Directory missing on left" : "Directory missing on right",
          });
        }
        continue;
      }

      // copy-lr or copy-rl
      if (!lStat || !rStat) {
        remainingDifferences.push({
          path: item.path,
          expected: "equal",
          actualStatus: lStat ? "left_only" : rStat ? "right_only" : "error",
          reason: !lStat ? "Source or destination missing on left" : "Destination missing on right",
        });
        continue;
      }

      const leftInfo = statToSideInfo(lStat);
      const rightInfo = statToSideInfo(rStat);
      const quick = evaluateQuickTest(leftInfo, rightInfo, criteria);
      let contentOutcome;
      if (shouldRunContentTest(quick, criteria)) {
        contentOutcome = await compareContentFromProviders({
          leftProvider: leftResolved.provider,
          rightProvider: rightResolved.provider,
          leftFsPath: lTarget,
          rightFsPath: rTarget,
          leftRelPath: leftRelFor(item),
          rightRelPath: rightRelFor(item),
          leftInfo,
          rightInfo,
          criteria,
          signal: opts?.signal,
        });
      }
      const verdict = combineVerdict(quick, contentOutcome, criteria);
      if (verdict.status === "equal" || verdict.status === "folder_equal" || verdict.status === "link") {
        matched += 1;
      } else {
        const reason =
          verdict.detail.content?.reason ??
          verdict.detail.verdictSummary ??
          (verdict.detail.quick.reasons.join("; ") || verdict.status);
        remainingDifferences.push({
          path: item.path,
          expected: "equal",
          actualStatus: verdict.status,
          reason,
        });
      }
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      const fsErr = toFsError(err, item.path);
      remainingDifferences.push({
        path: item.path,
        expected: "equal",
        actualStatus: "error" as EntryStatus,
        reason: `${fsErr.code}: ${fsErr.message}`,
      });
    }
  }

  return {
    checked,
    matched,
    remainingDifferences,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Execute a confirmed `SyncPlan` (or run a non-mutating `dryRun`).
 */
export async function executeSyncPlan(
  plan: SyncPlan,
  leftRoot: FsPath,
  rightRoot: FsPath,
  opts: SyncRunOptions = {}
): Promise<SyncExecutionResult> {
  assertSessionUnlocked(opts.locked);

  const dryRun = Boolean(opts.dryRun);
  if (!dryRun && opts.confirmPreviewed !== true) {
    throw new FsError(
      "EPERM",
      "Sync preview must be confirmed before modifying or deleting files."
    );
  }

  const registry = opts.registry ?? fsRegistry;
  const criteria = opts.criteria ?? DEFAULT_FOLDER_CRITERIA;
  const caseSensitive = opts.caseSensitive ?? criteria.quick.caseSensitiveNames;
  const platform = opts.platform ?? "linux";
  const roots = opts.roots && opts.roots.length > 0 ? opts.roots : [leftRoot, rightRoot];
  const toTrash = opts.toTrash ?? true;
  const trashMode = opts.trashMode ?? "local";
  const stopOnError = opts.stopOnError ?? false;
  const startedAt = Date.now();
  const batchId = nextSyncBatchId();

  const emitProgress = (
    phase: SyncExecutionResult["itemResults"] extends never ? never : "preflight" | "mkdir" | "copy" | "delete" | "verify",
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
      totalBytes: plan.bytesToCopy,
      currentPath,
      elapsedMs: Date.now() - startedAt,
    });
  };

  const activeItems = plan.items.filter((it) => it.action !== "leave");
  const totalActive = activeItems.length;
  emitProgress("preflight", 0, totalActive, 0, "");

  // 1. Stale-plan hash check against currentResult if provided.
  if (opts.currentResult) {
    const currentHash = computeSyncInputHash(opts.currentResult);
    if (currentHash !== plan.inputHash) {
      throw new SyncStalePlanError();
    }
  }

  // 2. On-disk freshness check before any mutation.
  if (opts.verifyDiskFreshness !== false) {
    await verifyDiskFreshness(plan, leftRoot, rightRoot, {
      caseSensitive,
      registry,
      signal: opts.signal,
    });
  }

  // 3. Permanent delete confirmation guard.
  const hasDeletes = activeItems.some((it) => isDeleteAction(it.action));
  if (!dryRun && hasDeletes && !toTrash && !opts.confirmPermanentDelete) {
    throw new FsError(
      "EPERM",
      "Permanent deletion requires explicit confirmation (`confirmPermanentDelete: true`)."
    );
  }

  const leftProvider = registry.resolve(leftRoot).provider;
  const rightProvider = registry.resolve(rightRoot).provider;

  const resolveDeleteToTrash = (item: SyncItem): boolean => {
    if (!toTrash) return false;
    const provider = item.action === "delete-left" ? leftProvider : rightProvider;
    if (providerSupportsTrash(provider)) return true;
    if (opts.fallbackPermanentDeleteWhenTrashUnsupported && opts.confirmPermanentDelete) {
      return false;
    }
    return true;
  };

  // Dry-run path: preflight via planOperations without writing a single byte.
  if (dryRun) {
    const ops: FolderOperation[] = [];
    const opItems: SyncItem[] = [];
    for (const item of activeItems) {
      const op = buildOperationForItem(item, leftRoot, rightRoot, resolveDeleteToTrash(item));
      if (op) {
        ops.push(op);
        opItems.push(item);
      }
    }

    const preflight = await planOperations(ops, {
      roots,
      caseSensitive,
      locked: opts.locked,
      platform,
      registry,
      criteria,
      checkFreeSpace: true,
      signal: opts.signal,
    });

    const itemResults: SyncItemExecutionResult[] = [];
    const failedItems: SyncItemExecutionResult[] = [];
    let copied = 0;
    let deleted = 0;
    let mkdirCount = 0;
    let bytesTransferred = 0;

    for (let i = 0; i < opItems.length; i++) {
      const item = opItems[i];
      const matchingErr = preflight.errors.find((e) => e.includes(item.path));
      if (matchingErr) {
        const res: SyncItemExecutionResult = {
          item,
          outcome: "failed",
          error: { code: "EPERM", message: matchingErr },
          elapsedMs: 0,
        };
        itemResults.push(res);
        failedItems.push(res);
      } else {
        const bytes = isCopyAction(item.action) ? item.bytes ?? 0 : 0;
        const res: SyncItemExecutionResult = {
          item,
          outcome: "done",
          ...(isCopyAction(item.action) ? { bytes } : {}),
          elapsedMs: 0,
        };
        itemResults.push(res);
        if (isCopyAction(item.action)) {
          copied += 1;
          bytesTransferred += bytes;
        } else if (isDeleteAction(item.action)) {
          deleted += 1;
        } else if (isMkdirAction(item.action)) {
          mkdirCount += 1;
        }
      }
    }

    const unresolvedConflicts = plan.items.filter((it) => it.conflict);
    const remainingDifferences: SyncVerificationMismatch[] = [];
    for (const item of plan.items) {
      if (item.conflict) {
        remainingDifferences.push({
          path: item.path,
          expected: "resolved",
          actualStatus: item.rawStatus,
          reason: item.reason,
        });
      } else if (item.action === "leave" && item.status !== "equal" && item.status !== "folder-equal") {
        remainingDifferences.push({
          path: item.path,
          expected: "left untouched",
          actualStatus: item.rawStatus,
          reason: item.reason,
        });
      }
    }

    emitProgress("verify", totalActive, totalActive, bytesTransferred, "");

    return {
      batchId,
      preset: plan.preset,
      dryRun: true,
      cancelled: false,
      counts: { ...plan.counts },
      executed: {
        copied,
        deleted,
        mkdir: mkdirCount,
        left: plan.counts.leave,
        skipped: 0,
        failed: failedItems.length,
        cancelled: 0,
      },
      bytesTransferred,
      elapsedMs: Date.now() - startedAt,
      itemResults,
      failedItems,
      unresolvedConflicts,
      verification: {
        checked: plan.items.length,
        matched: Math.max(0, plan.items.length - remainingDifferences.length),
        remainingDifferences,
        elapsedMs: 0,
      },
    };
  }

  // Real execution in safe 3-phase order:
  // 1. Create directories (shallowest-first)
  // 2. Copy files (bounded parallelism)
  // 3. Delete orphans LAST (deepest-first for dirs; skipped if any copy failed or cancelled)
  const mkdirItems = activeItems
    .filter((it) => isMkdirAction(it.action))
    .sort((a, b) => a.depth - b.depth);
  const copyItems = activeItems.filter((it) => isCopyAction(it.action));
  const deleteFileItems = activeItems.filter((it) => isDeleteAction(it.action) && it.kind !== "dir");
  const deleteDirItems = activeItems
    .filter((it) => isDeleteAction(it.action) && it.kind === "dir")
    .sort((a, b) => b.depth - a.depth);
  const deleteItems = [...deleteFileItems, ...deleteDirItems];

  const allItemResults: SyncItemExecutionResult[] = [];
  const allJournalEntries: JournalEntry[] = [];
  let completedCount = 0;
  let bytesTransferred = 0;
  let copied = 0;
  let deleted = 0;
  let mkdirDone = 0;
  let skipped = 0;
  let failed = 0;
  let cancelledCount = 0;
  let anyCancelled = false;
  let stopped = false;

  const baseExecOpts = {
    roots,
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
  };

  // Phase 1: mkdir
  if (mkdirItems.length > 0 && !stopped && !opts.signal?.aborted) {
    const mkdirOps = mkdirItems.map((it) => buildOperationForItem(it, leftRoot, rightRoot, false)!);
    const mkdirRes = await executeOperations(mkdirOps, {
      ...baseExecOpts,
      concurrency: 1,
      onOperationComplete: (opRes) => {
        completedCount += 1;
        emitProgress("mkdir", completedCount, totalActive, bytesTransferred, "path" in opRes.operation ? opRes.operation.path : "");
      },
    });
    allJournalEntries.push(...mkdirRes.journalEntries);
    if (mkdirRes.cancelled) anyCancelled = true;
    for (let i = 0; i < mkdirItems.length; i++) {
      const r = mkdirRes.results[i];
      if (!r) continue;
      const itemOutcome = toItemOutcome(r, mkdirItems[i]);
      allItemResults.push(itemOutcome);
      opts.onItemResult?.(itemOutcome);
      if (r.status === "done") mkdirDone += 1;
      else if (r.status === "skipped") skipped += 1;
      else if (r.status === "failed") {
        failed += 1;
        if (stopOnError) stopped = true;
      } else if (r.status === "cancelled") {
        cancelledCount += 1;
        anyCancelled = true;
      }
    }
  } else if (mkdirItems.length > 0) {
    for (const item of mkdirItems) {
      const res: SyncItemExecutionResult = {
        item,
        outcome: "cancelled",
        error: { code: "ECANCELED", message: "Operation was cancelled." },
        elapsedMs: 0,
      };
      allItemResults.push(res);
      cancelledCount += 1;
      anyCancelled = true;
    }
  }

  // Phase 2: copy
  let copyFailures = 0;
  if (copyItems.length > 0 && !stopped && !anyCancelled && !opts.signal?.aborted) {
    const copyOps = copyItems.map((it) => buildOperationForItem(it, leftRoot, rightRoot, false)!);
    const copyRes = await executeOperations(copyOps, {
      ...baseExecOpts,
      concurrency: opts.concurrency ?? 4,
      onProgress: (p) => {
        emitProgress("copy", completedCount + p.completedOps, totalActive, bytesTransferred + p.bytesTransferred, p.currentPath);
      },
      onOperationComplete: (opRes) => {
        const itemIdx = copyOps.indexOf(opRes.operation);
        if (itemIdx >= 0) {
          opts.onItemResult?.(toItemOutcome(opRes, copyItems[itemIdx]));
        }
      },
    });
    allJournalEntries.push(...copyRes.journalEntries);
    completedCount += copyItems.length;
    bytesTransferred += copyRes.summary.bytesTransferred;
    if (copyRes.cancelled) anyCancelled = true;
    for (let i = 0; i < copyItems.length; i++) {
      const r = copyRes.results[i];
      if (!r) continue;
      const itemOutcome = toItemOutcome(r, copyItems[i]);
      allItemResults.push(itemOutcome);
      if (r.status === "done") copied += 1;
      else if (r.status === "skipped") skipped += 1;
      else if (r.status === "failed") {
        failed += 1;
        copyFailures += 1;
        if (stopOnError) stopped = true;
      } else if (r.status === "cancelled") {
        cancelledCount += 1;
        anyCancelled = true;
      }
    }
  } else if (copyItems.length > 0) {
    for (const item of copyItems) {
      const res: SyncItemExecutionResult = {
        item,
        outcome: "cancelled",
        error: { code: "ECANCELED", message: "Copy was cancelled." },
        elapsedMs: 0,
      };
      allItemResults.push(res);
      opts.onItemResult?.(res);
      cancelledCount += 1;
      anyCancelled = true;
    }
  }

  // Phase 3: delete orphans LAST (NEVER delete if any copy failed or cancelled!)
  if (deleteItems.length > 0) {
    if (copyFailures > 0 || stopped || anyCancelled || opts.signal?.aborted) {
      const reason =
        copyFailures > 0
          ? "Skipped deletion because one or more copy operations failed."
          : "Operation was cancelled before deletions.";
      const code = copyFailures > 0 ? "EPERM" : "ECANCELED";
      for (const item of deleteItems) {
        const res: SyncItemExecutionResult = {
          item,
          outcome: copyFailures > 0 ? "skipped" : "cancelled",
          error: { code, message: reason },
          elapsedMs: 0,
        };
        allItemResults.push(res);
        opts.onItemResult?.(res);
        if (copyFailures > 0) skipped += 1;
        else cancelledCount += 1;
      }
    } else {
      const deleteOps = deleteItems.map((it) =>
        buildOperationForItem(it, leftRoot, rightRoot, resolveDeleteToTrash(it))!
      );
      const anyPermanent = deleteOps.some((op) => op.kind === "delete" && !op.toTrash);
      const delRes = await executeOperations(deleteOps, {
        ...baseExecOpts,
        confirmPermanentDelete: anyPermanent ? Boolean(opts.confirmPermanentDelete) : false,
        concurrency: 1,
        onOperationComplete: (opRes) => {
          completedCount += 1;
          emitProgress("delete", completedCount, totalActive, bytesTransferred, "path" in opRes.operation ? opRes.operation.path : "");
        },
      });
      allJournalEntries.push(...delRes.journalEntries);
      if (delRes.cancelled) anyCancelled = true;
      for (let i = 0; i < deleteItems.length; i++) {
        const r = delRes.results[i];
        if (!r) continue;
        const itemOutcome = toItemOutcome(r, deleteItems[i]);
        allItemResults.push(itemOutcome);
        opts.onItemResult?.(itemOutcome);
        if (r.status === "done") deleted += 1;
        else if (r.status === "skipped") skipped += 1;
        else if (r.status === "failed") failed += 1;
        else if (r.status === "cancelled") {
          cancelledCount += 1;
          anyCancelled = true;
        }
      }
    }
  }

  let journalBatchId: string | undefined;
  if (opts.journal && allJournalEntries.length > 0) {
    const normalizedEntries = allJournalEntries.map((e) => ({ ...e, batchId }));
    const recorded = opts.journal.recordBatch({
      batchId,
      label: `Sync (${plan.preset})`,
      at: startedAt,
      entries: normalizedEntries,
      roots,
    });
    if (recorded) journalBatchId = recorded.batchId;
  }

  const succeededPaths = new Set(
    allItemResults.filter((r) => r.outcome === "done").map((r) => r.item.path)
  );

  let verification: SyncVerificationResult | undefined;
  if (opts.verify !== false && !anyCancelled && !opts.signal?.aborted && succeededPaths.size > 0) {
    emitProgress("verify", totalActive, totalActive, bytesTransferred, "");
    verification = await verifySyncItems(plan, leftRoot, rightRoot, {
      caseSensitive,
      registry,
      criteria,
      signal: opts.signal,
      onlySucceededPaths: succeededPaths,
    });
  }

  const failedItems = allItemResults.filter((r) => r.outcome === "failed");
  const unresolvedConflicts = plan.items.filter((it) => it.conflict);

  return {
    batchId,
    preset: plan.preset,
    dryRun: false,
    cancelled: anyCancelled || Boolean(opts.signal?.aborted),
    counts: { ...plan.counts },
    executed: {
      copied,
      deleted,
      mkdir: mkdirDone,
      left: plan.counts.leave,
      skipped,
      failed,
      cancelled: cancelledCount,
    },
    bytesTransferred,
    elapsedMs: Date.now() - startedAt,
    itemResults: allItemResults,
    failedItems,
    unresolvedConflicts,
    ...(verification ? { verification } : {}),
    ...(journalBatchId ? { journalBatchId } : {}),
  };
}
