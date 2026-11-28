/**
 * Bounded, content-free Undo Journal for folder operations (issue #20).
 *
 * Guarantees:
 * - Never stores file contents or arbitrary host paths (only opaque provider
 *   `FsPath` strings and lightweight operation descriptors).
 * - Bounded in memory (`maxBatches`, default 20) and safe for optional
 *   per-session persistence.
 * - Reverses operations in strict LIFO order, stopping at the first failure
 *   and reporting exactly what was undone and what remains.
 * - Enforces session lock (`assertSessionUnlocked`) before any undo mutation.
 */
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { checkAborted, FsError } from "@/lib/fs/errors";
import { fsRegistry, parentFsPath } from "@/lib/fs/registry";
import type { FsPath, ProviderRegistry } from "@/lib/fs/types";
import type { FolderOperation, OperationResult } from "./operations";

export const DEFAULT_MAX_JOURNAL_BATCHES = 20;
export const DEFAULT_MAX_ENTRIES_PER_BATCH = 5000;

export interface JournalEntry {
  id: string;
  batchId: string;
  at: number;
  operation: FolderOperation;
  inverse: FolderOperation | null;
  status: "done" | "failed";
  /** Optional secondary cleanup/restore inverse (e.g. restoring an overwritten backup from trash). */
  restoreBackup?: FolderOperation | null;
  /** Optional `.twincraft-trash/<batchId>` directory to prune when emptied after undo. */
  trashBatchDir?: FsPath;
}

export interface JournalBatch {
  batchId: string;
  label: string;
  at: number;
  entries: JournalEntry[];
  roots: FsPath[];
  undone: boolean;
}

export interface UndoContext {
  locked?: boolean;
  roots?: FsPath[];
  caseSensitive?: boolean;
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  /** Executor function injected by `operations.ts` to execute each inverse op safely. */
  executeInverse: (
    op: FolderOperation,
    opts: {
      roots: FsPath[];
      caseSensitive: boolean;
      locked?: boolean;
      registry: ProviderRegistry;
      signal?: AbortSignal;
    }
  ) => Promise<OperationResult>;
  onEntryUndone?: (entry: JournalEntry, result: OperationResult) => void;
}

export interface UndoBatchOutcome {
  batchId: string;
  completed: boolean;
  undone: Array<{ entry: JournalEntry; result: OperationResult }>;
  failed?: { entry: JournalEntry; result: OperationResult };
  remaining: JournalEntry[];
  skippedNonReversible: JournalEntry[];
}

export interface SerializedUndoJournal {
  version: 1;
  batches: JournalBatch[];
}

/** Validate that a single operation object contains only expected lightweight fields (never raw bytes). */
function sanitizeOperation(raw: unknown): FolderOperation | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  switch (o.kind) {
    case "copy":
    case "move":
      if (typeof o.from !== "string" || typeof o.to !== "string") return null;
      return {
        kind: o.kind,
        from: o.from,
        to: o.to,
        overwrite:
          o.overwrite === "ask" ||
          o.overwrite === "replace" ||
          o.overwrite === "skip" ||
          o.overwrite === "if-newer" ||
          o.overwrite === "if-different"
            ? o.overwrite
            : "replace",
      };
    case "delete":
      if (typeof o.path !== "string") return null;
      return {
        kind: "delete",
        path: o.path,
        recursive: Boolean(o.recursive),
        toTrash: Boolean(o.toTrash),
      };
    case "mkdir":
      if (typeof o.path !== "string") return null;
      return { kind: "mkdir", path: o.path };
    case "rename":
      if (typeof o.from !== "string" || typeof o.to !== "string") return null;
      return {
        kind: "rename",
        from: o.from,
        to: o.to,
        ...(o.caseOnly ? { caseOnly: true } : {}),
      };
    case "touch":
      if (typeof o.path !== "string" || typeof o.mtimeMs !== "number") return null;
      return { kind: "touch", path: o.path, mtimeMs: o.mtimeMs };
    case "chmod":
      if (typeof o.path !== "string" || typeof o.mode !== "number") return null;
      return { kind: "chmod", path: o.path, mode: o.mode };
    case "duplicate":
      if (typeof o.path !== "string") return null;
      return {
        kind: "duplicate",
        path: o.path,
        ...(typeof o.suffix === "string" ? { suffix: o.suffix } : {}),
      };
    case "write":
      if (typeof o.path !== "string") return null;
      // Intentionally omit raw byte buffers from journal entries so the undo journal stays content-free.
      return {
        kind: "write",
        path: o.path,
        overwrite:
          o.overwrite === "ask" ||
          o.overwrite === "replace" ||
          o.overwrite === "skip" ||
          o.overwrite === "if-newer" ||
          o.overwrite === "if-different"
            ? o.overwrite
            : "replace",
      };
    default:
      return null;
  }
}

function sanitizeEntry(raw: unknown): JournalEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.id !== "string" || typeof e.batchId !== "string" || typeof e.at !== "number") {
    return null;
  }
  const operation = sanitizeOperation(e.operation);
  if (!operation) return null;
  const inverse = e.inverse === null || e.inverse === undefined ? null : sanitizeOperation(e.inverse);
  const restoreBackup =
    e.restoreBackup === null || e.restoreBackup === undefined
      ? undefined
      : sanitizeOperation(e.restoreBackup);
  const status = e.status === "done" || e.status === "failed" ? e.status : "failed";
  return {
    id: e.id,
    batchId: e.batchId,
    at: e.at,
    operation,
    inverse,
    status,
    ...(restoreBackup ? { restoreBackup } : {}),
    ...(typeof e.trashBatchDir === "string" ? { trashBatchDir: e.trashBatchDir } : {}),
  };
}

export class UndoJournal {
  private readonly maxBatches: number;
  private readonly maxEntriesPerBatch: number;
  private batches: JournalBatch[] = [];

  constructor(opts?: { maxBatches?: number; maxEntriesPerBatch?: number }) {
    this.maxBatches = Math.max(1, opts?.maxBatches ?? DEFAULT_MAX_JOURNAL_BATCHES);
    this.maxEntriesPerBatch = Math.max(1, opts?.maxEntriesPerBatch ?? DEFAULT_MAX_ENTRIES_PER_BATCH);
  }

  /** Record a completed batch of operations, evicting the oldest batches beyond `maxBatches`. */
  recordBatch(batch: {
    batchId: string;
    label: string;
    at?: number;
    entries: JournalEntry[];
    roots: FsPath[];
  }): JournalBatch | null {
    const cleanEntries = batch.entries
      .slice(0, this.maxEntriesPerBatch)
      .map((e) => sanitizeEntry(e))
      .filter((e): e is JournalEntry => e !== null);
    if (cleanEntries.length === 0) return null;

    const record: JournalBatch = {
      batchId: batch.batchId,
      label: batch.label,
      at: batch.at ?? Date.now(),
      entries: cleanEntries,
      roots: [...batch.roots],
      undone: false,
    };

    this.batches.push(record);
    while (this.batches.length > this.maxBatches) {
      this.batches.shift();
    }
    return record;
  }

  /** Return all batches in chronological order (oldest first). */
  listBatches(): readonly JournalBatch[] {
    return this.batches;
  }

  /** Return the most recent batch that has not yet been undone and has at least one reversible entry. */
  peekLastUndoable(): JournalBatch | null {
    for (let i = this.batches.length - 1; i >= 0; i--) {
      const b = this.batches[i];
      if (!b.undone && b.entries.some((e) => e.status === "done" && e.inverse !== null)) {
        return b;
      }
    }
    return null;
  }

  canUndo(): boolean {
    return this.peekLastUndoable() !== null;
  }

  getBatch(batchId: string): JournalBatch | undefined {
    return this.batches.find((b) => b.batchId === batchId);
  }

  clear(): void {
    this.batches = [];
  }

  /**
   * Reverse all reversible done entries in the specified batch (LIFO order).
   * Stops at the first failure and returns what succeeded and what remains.
   */
  async undoBatch(batchId: string, ctx: UndoContext): Promise<UndoBatchOutcome> {
    assertSessionUnlocked(ctx.locked);
    const batch = this.batches.find((b) => b.batchId === batchId);
    if (!batch) {
      throw new FsError("ENOENT", `Undo batch "${batchId}" was not found.`);
    }
    if (batch.undone) {
      return {
        batchId,
        completed: true,
        undone: [],
        remaining: [],
        skippedNonReversible: [],
      };
    }

    const registry = ctx.registry ?? fsRegistry;
    const roots = ctx.roots && ctx.roots.length > 0 ? ctx.roots : batch.roots;
    const caseSensitive = ctx.caseSensitive ?? true;
    const reversible: JournalEntry[] = [];
    const skippedNonReversible: JournalEntry[] = [];

    for (let i = batch.entries.length - 1; i >= 0; i--) {
      const entry = batch.entries[i];
      if (entry.status !== "done") continue;
      if (entry.inverse === null) {
        skippedNonReversible.push(entry);
      } else {
        reversible.push(entry);
      }
    }

    const undone: Array<{ entry: JournalEntry; result: OperationResult }> = [];
    const trashDirsToPrune = new Set<FsPath>();

    for (let i = 0; i < reversible.length; i++) {
      const entry = reversible[i];
      try {
        checkAborted(ctx.signal);
      } catch (err) {
        const cancelRes: OperationResult = {
          operation: entry.inverse!,
          status: "cancelled",
          error:
            err instanceof FsError
              ? err
              : new FsError("ECANCELED", "Undo was cancelled.", { cause: err }),
        };
        return {
          batchId,
          completed: false,
          undone,
          failed: { entry, result: cancelRes },
          remaining: reversible.slice(i),
          skippedNonReversible,
        };
      }

      const res = await ctx.executeInverse(entry.inverse!, {
        roots,
        caseSensitive,
        locked: ctx.locked,
        registry,
        signal: ctx.signal,
      });

      if (res.status !== "done") {
        // Leave batch partially undone so remaining entries stay inspectable.
        return {
          batchId,
          completed: false,
          undone,
          failed: { entry, result: res },
          remaining: reversible.slice(i),
          skippedNonReversible,
        };
      }

      if (entry.restoreBackup) {
        const backupRes = await ctx.executeInverse(entry.restoreBackup, {
          roots,
          caseSensitive,
          locked: ctx.locked,
          registry,
          signal: ctx.signal,
        });
        if (backupRes.status !== "done") {
          return {
            batchId,
            completed: false,
            undone,
            failed: { entry, result: backupRes },
            remaining: reversible.slice(i),
            skippedNonReversible,
          };
        }
      }

      if (entry.trashBatchDir) {
        trashDirsToPrune.add(entry.trashBatchDir);
      }
      undone.push({ entry, result: res });
      ctx.onEntryUndone?.(entry, res);
    }

    batch.undone = true;
    await pruneEmptyTrashDirs(trashDirsToPrune, registry, ctx.signal);

    return {
      batchId,
      completed: true,
      undone,
      remaining: [],
      skippedNonReversible,
    };
  }

  /** Reverse the most recent undoable batch. */
  async undoLastBatch(ctx: UndoContext): Promise<UndoBatchOutcome | null> {
    assertSessionUnlocked(ctx.locked);
    const last = this.peekLastUndoable();
    if (!last) return null;
    return this.undoBatch(last.batchId, ctx);
  }

  /** Reverse a single journal entry by ID (for per-item undo in history UI). */
  async undoEntry(entryId: string, ctx: UndoContext): Promise<UndoBatchOutcome> {
    assertSessionUnlocked(ctx.locked);
    let targetBatch: JournalBatch | undefined;
    let targetEntry: JournalEntry | undefined;
    for (const b of this.batches) {
      const found = b.entries.find((e) => e.id === entryId);
      if (found) {
        targetBatch = b;
        targetEntry = found;
        break;
      }
    }
    if (!targetBatch || !targetEntry) {
      throw new FsError("ENOENT", `Undo entry "${entryId}" was not found.`);
    }
    if (targetEntry.status !== "done" || !targetEntry.inverse) {
      return {
        batchId: targetBatch.batchId,
        completed: true,
        undone: [],
        remaining: [],
        skippedNonReversible: [targetEntry],
      };
    }

    const registry = ctx.registry ?? fsRegistry;
    const roots = ctx.roots && ctx.roots.length > 0 ? ctx.roots : targetBatch.roots;
    const caseSensitive = ctx.caseSensitive ?? true;

    const res = await ctx.executeInverse(targetEntry.inverse, {
      roots,
      caseSensitive,
      locked: ctx.locked,
      registry,
      signal: ctx.signal,
    });
    if (res.status !== "done") {
      return {
        batchId: targetBatch.batchId,
        completed: false,
        undone: [],
        failed: { entry: targetEntry, result: res },
        remaining: [targetEntry],
        skippedNonReversible: [],
      };
    }
    if (targetEntry.restoreBackup) {
      const bRes = await ctx.executeInverse(targetEntry.restoreBackup, {
        roots,
        caseSensitive,
        locked: ctx.locked,
        registry,
        signal: ctx.signal,
      });
      if (bRes.status !== "done") {
        return {
          batchId: targetBatch.batchId,
          completed: false,
          undone: [],
          failed: { entry: targetEntry, result: bRes },
          remaining: [targetEntry],
          skippedNonReversible: [],
        };
      }
    }

    // Mark entry inverse consumed so it cannot be undone twice.
    targetEntry.inverse = null;
    targetEntry.restoreBackup = null;
    if (!targetBatch.entries.some((e) => e.status === "done" && e.inverse !== null)) {
      targetBatch.undone = true;
    }
    if (targetEntry.trashBatchDir) {
      await pruneEmptyTrashDirs(new Set([targetEntry.trashBatchDir]), registry, ctx.signal);
    }
    ctx.onEntryUndone?.(targetEntry, res);

    return {
      batchId: targetBatch.batchId,
      completed: true,
      undone: [{ entry: targetEntry, result: res }],
      remaining: [],
      skippedNonReversible: [],
    };
  }

  /** Serialize the bounded journal safely (never includes file contents). */
  serialize(): SerializedUndoJournal {
    return {
      version: 1,
      batches: this.batches.slice(-this.maxBatches).map((b) => ({
        batchId: b.batchId,
        label: b.label,
        at: b.at,
        roots: [...b.roots],
        undone: b.undone,
        entries: b.entries.slice(0, this.maxEntriesPerBatch).map((e) => ({
          id: e.id,
          batchId: e.batchId,
          at: e.at,
          operation: e.operation,
          inverse: e.inverse,
          status: e.status,
          ...(e.restoreBackup ? { restoreBackup: e.restoreBackup } : {}),
          ...(e.trashBatchDir ? { trashBatchDir: e.trashBatchDir } : {}),
        })),
      })),
    };
  }

  /** Restore a journal from serialized JSON, rejecting corrupt or oversized payloads. */
  static deserialize(
    raw: unknown,
    opts?: { maxBatches?: number; maxEntriesPerBatch?: number }
  ): UndoJournal {
    const journal = new UndoJournal(opts);
    if (!raw || typeof raw !== "object") return journal;
    const obj = raw as Record<string, unknown>;
    if (obj.version !== 1 || !Array.isArray(obj.batches)) return journal;
    for (const b of obj.batches) {
      if (!b || typeof b !== "object") continue;
      const bo = b as Record<string, unknown>;
      if (typeof bo.batchId !== "string" || typeof bo.label !== "string" || !Array.isArray(bo.entries)) {
        continue;
      }
      const roots = Array.isArray(bo.roots)
        ? bo.roots.filter((r): r is FsPath => typeof r === "string")
        : [];
      const entries = bo.entries
        .map((e) => sanitizeEntry(e))
        .filter((e): e is JournalEntry => e !== null);
      const rec = journal.recordBatch({
        batchId: bo.batchId,
        label: bo.label,
        at: typeof bo.at === "number" ? bo.at : Date.now(),
        entries,
        roots,
      });
      if (rec && bo.undone === true) {
        rec.undone = true;
      }
    }
    return journal;
  }
}

async function pruneEmptyTrashDirs(
  dirs: ReadonlySet<FsPath>,
  registry: ProviderRegistry,
  signal?: AbortSignal
): Promise<void> {
  for (const dirPath of dirs) {
    try {
      const { provider, path: canonical } = registry.resolve(dirPath);
      if (!provider.remove || !provider.capabilities.has("remove")) continue;
      const children = await provider.list(canonical, { signal });
      if (children.length === 0) {
        await provider.remove(canonical, { recursive: false, signal });
      }
      const trashRoot = parentFsPath(canonical);
      if (trashRoot.endsWith("/.twincraft-trash")) {
        const rootChildren = await provider.list(trashRoot, { signal }).catch(() => null);
        if (rootChildren && rootChildren.length === 0) {
          await provider.remove(trashRoot, { recursive: false, signal }).catch(() => {});
        }
      }
    } catch {
      // Best-effort cleanup of empty trash batch directories.
    }
  }
}
