/**
 * High-level comparison job orchestration on top of `JobManager` and `ByteLruCache`.
 *
 * Implements Design A:
 * - Reads `File` -> `ArrayBuffer` on the main thread and transfers `ArrayBuffer`s
 *   to the worker (never transferring `File` objects).
 * - Streams large folder files (> 4 MiB) in 4 MiB chunks with cancellation checks
 *   between every chunk so mid-tree cancels never leak file handles.
 * - Uses content hashes + `resultCacheKey` (`RULES_VERSION`) for cache identity.
 */
import {
  DEFAULT_RULES,
  RULES_VERSION,
  decodeBytesToText,
  mergeRules,
  type ComparisonRules,
} from "@/lib/compare";
import { getStoredEntry, getStoredFile } from "@/lib/fileStore";
import { getEphemeralText, isEphemeralKey } from "@/lib/search/clipboard";
import { SEARCH_BUDGET_MS } from "@/lib/search/compile";
import type {
  SearchDocuments,
  SearchQuery,
  SearchResult,
  SearchSelections,
} from "@/lib/search/types";
import {
  passesFolderFilters,
  resolveFolderContentMode,
} from "@/lib/folderScanCore";
import type {
  CompareResult,
  EntryStatus,
  FolderCompareOptions,
  FolderCompareResult,
  FolderEntry,
  MergeResult,
} from "@/types";
import type { HexDiffOptions, HexDiffResult } from "@/lib/hex/types";
import { ByteLruCache, buildRulesCacheKey, defaultJobCache } from "./cache";
import { hashBytes, hashString } from "./hash";
import {
  JobManager,
  getJobManager,
  type JobHandle,
} from "./manager";
import {
  CancelledError,
  MEMORY_WARN_THRESHOLD_BYTES,
  isCancelledError,
  type FolderFileInput,
  type FolderGitIgnoreInput,
  type JobProgress,
  type TextJobOptions,
} from "./protocol";

const FOLDER_CHUNK_BYTES = 4 * 1024 * 1024;
const FOLDER_BATCH_MAX_BYTES = 16 * 1024 * 1024;
const FOLDER_BATCH_MAX_PAIRS = 64;

async function readStoredBuffer(key: string): Promise<{ buffer: ArrayBuffer; name: string; size: number }> {
  const file = getStoredFile(key);
  if (!file) {
    throw new Error("Not loaded in this session. Use Browse to pick the file again.");
  }
  try {
    const buffer = await file.arrayBuffer();
    return { buffer, name: file.name, size: file.size };
  } catch (e) {
    if ((e as { name?: string })?.name === "NotReadableError") {
      throw new Error(`"${file.name}" changed or moved on disk. Click Refresh or pick it again.`);
    }
    throw e;
  }
}

function makeResolvedHandle<T>(id: string, value: T): JobHandle<T> {
  return {
    id,
    promise: Promise.resolve(value),
    cancel: () => {},
    onProgress: () => () => {},
  };
}

export interface TextCompareJobInput {
  leftKey?: string;
  rightKey?: string;
  leftText?: string;
  rightText?: string;
  rules: ComparisonRules;
  options?: TextJobOptions;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  cache?: ByteLruCache;
  inline?: boolean;
}

export interface TextCompareJobOutput {
  result: CompareResult;
  trailing: { left: boolean; right: boolean };
  memoryWarning?: string;
}

function endsWithNewlineBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === 0x0a;
}

/**
 * Run a worker-backed text comparison from stored file keys or raw strings.
 * Returns a cancellable, progress-reporting `JobHandle`.
 */
export function startTextCompareJob(input: TextCompareJobInput): JobHandle<TextCompareJobOutput> {
  const manager = input.manager ?? getJobManager();
  const cache = input.cache ?? defaultJobCache;
  const listeners = new Set<(p: JobProgress) => void>();
  let cancelled = false;
  let innerHandle: JobHandle<CompareResult> | null = null;
  let jobId = `text_${Date.now()}`;

  const emitProgress = (p: JobProgress) => {
    if (cancelled) return;
    for (const cb of listeners) cb(p);
  };

  const promise = (async (): Promise<TextCompareJobOutput> => {
    await Promise.resolve();
    if (cancelled) throw new CancelledError(jobId);

    let leftBuffer: ArrayBuffer | undefined;
    let rightBuffer: ArrayBuffer | undefined;
    let leftText = input.leftText;
    let rightText = input.rightText;
    let totalBytes = 0;

    if (leftText === undefined || rightText === undefined) {
      if ((leftText === undefined && !input.leftKey) || (rightText === undefined && !input.rightKey)) {
        throw new Error("Both left and right files are required.");
      }
      emitProgress({ done: 0, total: 100, phase: "reading" });
      const readSide = async (
        key: string | undefined,
        existingText: string | undefined
      ): Promise<{ text?: string; buffer?: ArrayBuffer; size: number }> => {
        if (existingText !== undefined) {
          return { text: existingText, size: existingText.length };
        }
        if (!key) throw new Error("Both left and right files are required.");
        if (isEphemeralKey(key)) {
          const text = getEphemeralText(key);
          if (text === undefined) {
            throw new Error(
              "Clipboard or selection content is held in memory only and is no longer available after reload."
            );
          }
          return { text, size: text.length };
        }
        const stored = await readStoredBuffer(key);
        return { buffer: stored.buffer, size: stored.size };
      };
      const [l, r] = await Promise.all([
        readSide(input.leftKey, leftText),
        readSide(input.rightKey, rightText),
      ]);
      if (cancelled) throw new CancelledError(jobId);
      leftBuffer = l.buffer;
      rightBuffer = r.buffer;
      leftText = l.text;
      rightText = r.text;
      totalBytes = l.size + r.size;
    }

    const leftBytes = leftBuffer ? new Uint8Array(leftBuffer) : undefined;
    const rightBytes = rightBuffer ? new Uint8Array(rightBuffer) : undefined;

    const trailing = {
      left:
        leftText !== undefined
          ? leftText.endsWith("\n")
          : leftBytes
            ? endsWithNewlineBytes(leftBytes) || decodeBytesToText(leftBytes.subarray(Math.max(0, leftBytes.byteLength - 4))).endsWith("\n")
            : false,
      right:
        rightText !== undefined
          ? rightText.endsWith("\n")
          : rightBytes
            ? endsWithNewlineBytes(rightBytes) || decodeBytesToText(rightBytes.subarray(Math.max(0, rightBytes.byteLength - 4))).endsWith("\n")
            : false,
    };

    const memoryWarning =
      totalBytes >= MEMORY_WARN_THRESHOLD_BYTES
        ? `Large comparison (${Math.round(totalBytes / (1024 * 1024))} MB total) — memory usage may be elevated.`
        : undefined;

    const leftHash = leftBytes ? hashBytes(leftBytes) : hashString(leftText ?? "");
    const rightHash = rightBytes ? hashBytes(rightBytes) : hashString(rightText ?? "");
    const cacheExtra: unknown[] = [];
    if (input.options?.grammarId) cacheExtra.push(input.options.grammarId);
    if (input.options?.diffOptions) cacheExtra.push(input.options.diffOptions);
    const cacheKey = buildRulesCacheKey({
      kind: "text-diff",
      rules: input.rules,
      formatId: input.options?.formatId,
      leftHash,
      rightHash,
      extra: cacheExtra.length > 0 ? cacheExtra : undefined,
    });

    if (!input.bypassCache) {
      const cached = cache.get<CompareResult>(cacheKey);
      if (cached) {
        return { result: cached, trailing, memoryWarning };
      }
    }

    const handle = manager.runJob(
      {
        kind: "text-diff",
        rulesVersion: RULES_VERSION,
        payload: {
          leftBuffer,
          rightBuffer,
          leftText,
          rightText,
          leftKey: input.leftKey,
          rightKey: input.rightKey,
          rules: input.rules,
          options: input.options,
        },
      },
      {
        sessionKey: input.sessionKey,
        inline: input.inline,
      }
    );
    jobId = handle.id;
    innerHandle = handle;
    const unsub = handle.onProgress(emitProgress);

    if (cancelled) {
      handle.cancel();
    }

    try {
      const result = await handle.promise;
      if (!result.degraded) {
        cache.set(cacheKey, result, { kind: "text-diff" });
      }
      return { result, trailing, memoryWarning };
    } finally {
      unsub();
      if (innerHandle === handle) innerHandle = null;
    }
  })();

  return {
    get id() {
      return jobId;
    },
    promise,
    cancel() {
      cancelled = true;
      listeners.clear();
      innerHandle?.cancel();
    },
    onProgress(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

export interface Merge3JobInput {
  baseKey?: string;
  leftKey?: string;
  rightKey?: string;
  baseText?: string;
  leftText?: string;
  rightText?: string;
  rules?: ComparisonRules;
  timeoutMs?: number;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  cache?: ByteLruCache;
  inline?: boolean;
}

export function startMerge3Job(input: Merge3JobInput): JobHandle<MergeResult> {
  const manager = input.manager ?? getJobManager();
  const cache = input.cache ?? defaultJobCache;
  const listeners = new Set<(p: JobProgress) => void>();
  let cancelled = false;
  let innerHandle: JobHandle<MergeResult> | null = null;
  let jobId = `merge_${Date.now()}`;

  const emitProgress = (p: JobProgress) => {
    if (cancelled) return;
    for (const cb of listeners) cb(p);
  };

  const promise = (async (): Promise<MergeResult> => {
    await Promise.resolve();
    if (cancelled) throw new CancelledError(jobId);

    let baseBuffer: ArrayBuffer | undefined;
    let leftBuffer: ArrayBuffer | undefined;
    let rightBuffer: ArrayBuffer | undefined;
    const baseText = input.baseText;
    const leftText = input.leftText;
    const rightText = input.rightText;

    if (baseText === undefined || leftText === undefined || rightText === undefined) {
      if (!input.baseKey || !input.leftKey || !input.rightKey) {
        throw new Error("Base, left, and right files are required.");
      }
      emitProgress({ done: 0, total: 100, phase: "reading" });
      const [b, l, r] = await Promise.all([
        readStoredBuffer(input.baseKey),
        readStoredBuffer(input.leftKey),
        readStoredBuffer(input.rightKey),
      ]);
      if (cancelled) throw new CancelledError(jobId);
      baseBuffer = b.buffer;
      leftBuffer = l.buffer;
      rightBuffer = r.buffer;
    }

    const baseHash = baseBuffer ? hashBytes(new Uint8Array(baseBuffer)) : hashString(baseText ?? "");
    const leftHash = leftBuffer ? hashBytes(new Uint8Array(leftBuffer)) : hashString(leftText ?? "");
    const rightHash = rightBuffer ? hashBytes(new Uint8Array(rightBuffer)) : hashString(rightText ?? "");
    const cacheKey = buildRulesCacheKey({
      kind: "merge3",
      rules: input.rules ?? DEFAULT_RULES,
      leftHash,
      rightHash,
      extra: [baseHash],
    });

    if (!input.bypassCache) {
      const cached = cache.get<MergeResult>(cacheKey);
      if (cached) return cached;
    }

    const handle = manager.runJob(
      {
        kind: "merge3",
        rulesVersion: RULES_VERSION,
        payload: {
          baseBuffer,
          leftBuffer,
          rightBuffer,
          baseText,
          leftText,
          rightText,
          baseKey: input.baseKey,
          leftKey: input.leftKey,
          rightKey: input.rightKey,
          rules: input.rules,
          timeoutMs: input.timeoutMs,
        },
      },
      {
        sessionKey: input.sessionKey,
        inline: input.inline,
      }
    );
    jobId = handle.id;
    innerHandle = handle;
    const unsub = handle.onProgress(emitProgress);

    if (cancelled) {
      handle.cancel();
    }

    try {
      const result = await handle.promise;
      if (!result.degraded) {
        cache.set(cacheKey, result, { kind: "merge3" });
      }
      return result;
    } finally {
      unsub();
      if (innerHandle === handle) innerHandle = null;
    }
  })();

  return {
    get id() {
      return jobId;
    },
    promise,
    cancel() {
      cancelled = true;
      listeners.clear();
      innerHandle?.cancel();
    },
    onProgress(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

export interface FolderScanJobInput {
  leftKey: string;
  rightKey: string;
  options: FolderCompareOptions;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  cache?: ByteLruCache;
  inline?: boolean;
}

async function readGitIgnores(
  files: Map<string, File>,
  isCancelled: () => boolean
): Promise<FolderGitIgnoreInput[]> {
  const out: FolderGitIgnoreInput[] = [];
  for (const [relPath, file] of files) {
    if (isCancelled()) throw new CancelledError();
    if (relPath === ".gitignore" || relPath.endsWith("/.gitignore")) {
      try {
        const content = await file.text();
        const baseDir = relPath === ".gitignore" ? "" : relPath.slice(0, -"/.gitignore".length);
        out.push({ baseDir, content });
      } catch {
        // Ignore unreadable .gitignore files, matching existing behavior.
      }
    }
  }
  return out;
}

/**
 * Stream a large binary file pair in 4 MiB chunks with cancellation checks
 * before and after every chunk so cancelling mid-file never retains handles.
 */
async function streamBinaryEqual(
  left: File,
  right: File,
  isCancelled: () => boolean
): Promise<boolean> {
  if (left.size !== right.size) return false;
  for (let off = 0; off < left.size; off += FOLDER_CHUNK_BYTES) {
    if (isCancelled()) throw new CancelledError();
    const end = Math.min(off + FOLDER_CHUNK_BYTES, left.size);
    const [a, b] = await Promise.all([
      left.slice(off, end).arrayBuffer(),
      right.slice(off, end).arrayBuffer(),
    ]);
    if (isCancelled()) throw new CancelledError();
    const va = new Uint8Array(a);
    const vb = new Uint8Array(b);
    for (let i = 0; i < va.length; i++) {
      if (va[i] !== vb[i]) return false;
    }
  }
  return true;
}

function collectLeafStatuses(entries: FolderEntry[], out: Map<string, EntryStatus>): void {
  for (const e of entries) {
    if (e.is_directory) {
      collectLeafStatuses(e.children, out);
    } else {
      out.set(e.relative_path, e.status);
    }
  }
}

/**
 * Run a worker-backed, streaming, cancellable folder scan over two stored
 * directories in `fileStore`.
 *
 * - Metadata-only scans (`content: "none"`) send zero file bytes to the worker.
 * - Binary/rules scans reuse per-pair cached verdicts (invalidated on
 *   `RULES_VERSION`, file mtime/size change, or `bypassCache`), stream multi-MB
 *   binary files in 4 MiB chunks, and batch smaller pairs in <= 16 MiB slices
 *   dispatched to workers so heavy rule tokenization never blocks the UI thread.
 */
export function startFolderScanJob(input: FolderScanJobInput): JobHandle<FolderCompareResult> {
  const manager = input.manager ?? getJobManager();
  const cache = input.cache ?? defaultJobCache;
  const listeners = new Set<(p: JobProgress) => void>();
  let cancelled = false;
  let activeInner: JobHandle<FolderCompareResult> | null = null;
  const jobId = `folder_${Date.now()}`;

  const emitProgress = (p: JobProgress) => {
    if (cancelled) return;
    for (const cb of listeners) cb(p);
  };

  const promise = (async (): Promise<FolderCompareResult> => {
    await Promise.resolve();
    const checkCancelled = () => {
      if (cancelled) throw new CancelledError(jobId);
    };
    checkCancelled();

    const leftEntry = getStoredEntry(input.leftKey);
    if (!leftEntry) throw new Error("Not loaded in this session. Use Browse to pick it again.");
    if (leftEntry.kind !== "dir") throw new Error(`"${leftEntry.name}" is a file, not a folder`);
    const rightEntry = getStoredEntry(input.rightKey);
    if (!rightEntry) throw new Error("Not loaded in this session. Use Browse to pick it again.");
    if (rightEntry.kind !== "dir") throw new Error(`"${rightEntry.name}" is a file, not a folder`);

    emitProgress({ done: 0, total: 1, phase: "indexing" });

    const { options } = input;
    const mode = resolveFolderContentMode(options);
    const norm = (p: string) => (options.respect_case ? p : p.toLowerCase());
    const mergedRules = mergeRules(DEFAULT_RULES, options.rules);

    const leftMeta: FolderFileInput[] = [];
    const rightMeta: FolderFileInput[] = [];
    const leftByNorm = new Map<string, { relPath: string; file: File }>();
    const rightByNorm = new Map<string, { relPath: string; file: File }>();

    for (const [relPath, file] of leftEntry.files) {
      checkCancelled();
      if (!passesFolderFilters(relPath, options)) continue;
      leftByNorm.set(norm(relPath), { relPath, file });
      leftMeta.push({ relPath, size: file.size, lastModified: file.lastModified ?? 0 });
    }
    for (const [relPath, file] of rightEntry.files) {
      checkCancelled();
      if (!passesFolderFilters(relPath, options)) continue;
      rightByNorm.set(norm(relPath), { relPath, file });
      rightMeta.push({ relPath, size: file.size, lastModified: file.lastModified ?? 0 });
    }

    const respectGitIgnore = options.respect_gitignore !== false;
    const [leftGitIgnores, rightGitIgnores] = respectGitIgnore
      ? await Promise.all([
          readGitIgnores(leftEntry.files, () => cancelled),
          readGitIgnores(rightEntry.files, () => cancelled),
        ])
      : [[], []];
    checkCancelled();

    const precomputedStatuses: Record<string, EntryStatus> = {};
    const pairsNeedingWorker: Array<{ key: string; relPath: string; left: File; right: File; cacheKey: string }> = [];

    const totalCommon = [...leftByNorm.keys()].filter((k) => rightByNorm.has(k)).length;
    let comparedCount = 0;

    if (mode === "binary" || mode === "rules") {
      for (const [key, lItem] of leftByNorm) {
        checkCancelled();
        const rItem = rightByNorm.get(key);
        if (!rItem) continue;

        const pairCacheKey = buildRulesCacheKey({
          kind: "folder-scan",
          rules: mergedRules,
          formatId: mode,
          leftHash: `${lItem.file.size}:${lItem.file.lastModified ?? 0}`,
          rightHash: `${rItem.file.size}:${rItem.file.lastModified ?? 0}`,
          extra: [input.leftKey, input.rightKey, lItem.relPath],
        });

        if (!input.bypassCache) {
          const cachedVerdict = cache.get<EntryStatus>(pairCacheKey);
          if (cachedVerdict) {
            precomputedStatuses[key] = cachedVerdict;
            comparedCount++;
            continue;
          }
        }

        if (mode === "binary") {
          if (lItem.file.size !== rItem.file.size) {
            precomputedStatuses[key] = "different";
            cache.set(pairCacheKey, "different", { bytes: 64, kind: "folder-scan" });
            comparedCount++;
            continue;
          }
          if (lItem.file.size > FOLDER_CHUNK_BYTES) {
            // Stream large binary files chunk-by-chunk (4 MiB) to keep memory bounded.
            const equal = await streamBinaryEqual(lItem.file, rItem.file, () => cancelled);
            checkCancelled();
            const verdict: EntryStatus = equal ? "equal" : "different";
            precomputedStatuses[key] = verdict;
            cache.set(pairCacheKey, verdict, { bytes: 64, kind: "folder-scan" });
            comparedCount++;
            emitProgress({ done: comparedCount, total: Math.max(1, totalCommon), phase: "comparing" });
            continue;
          }
        }

        pairsNeedingWorker.push({
          key,
          relPath: lItem.relPath,
          left: lItem.file,
          right: rItem.file,
          cacheKey: pairCacheKey,
        });
      }
    }

    // Batch pairs needing worker content comparison in bounded-memory chunks (<= 16 MiB).
    let idx = 0;
    while (idx < pairsNeedingWorker.length) {
      checkCancelled();
      const batch: typeof pairsNeedingWorker = [];
      let batchBytes = 0;

      while (idx < pairsNeedingWorker.length && batch.length < FOLDER_BATCH_MAX_PAIRS) {
        const pair = pairsNeedingWorker[idx];
        const pairBytes = pair.left.size + pair.right.size;
        if (batch.length > 0 && batchBytes + pairBytes > FOLDER_BATCH_MAX_BYTES) break;
        batch.push(pair);
        batchBytes += pairBytes;
        idx++;
      }

      const batchLeft: FolderFileInput[] = [];
      const batchRight: FolderFileInput[] = [];
      for (let bi = 0; bi < batch.length; bi++) {
        const pair = batch[bi];
        checkCancelled();
        const [lb, rb] = await Promise.all([pair.left.arrayBuffer(), pair.right.arrayBuffer()]);
        checkCancelled();
        batchLeft.push({
          relPath: pair.relPath,
          size: pair.left.size,
          lastModified: pair.left.lastModified ?? 0,
          buffer: lb,
        });
        batchRight.push({
          relPath: pair.relPath,
          size: pair.right.size,
          lastModified: pair.right.lastModified ?? 0,
          buffer: rb,
        });
        emitProgress({
          done: comparedCount + bi + 1,
          total: Math.max(1, totalCommon),
          phase: "reading",
        });
      }

      const batchHandle = manager.runJob(
        {
          kind: "folder-scan",
          rulesVersion: RULES_VERSION,
          payload: {
            leftFiles: batchLeft,
            rightFiles: batchRight,
            options: { ...options, respect_gitignore: false },
          },
        },
        { inline: input.inline }
      );
      activeInner = batchHandle;
      if (cancelled) batchHandle.cancel();

      try {
        const batchResult = await batchHandle.promise;
        const statuses = new Map<string, EntryStatus>();
        collectLeafStatuses(batchResult.entries, statuses);
        for (const pair of batch) {
          const status = statuses.get(pair.relPath) ?? "different";
          precomputedStatuses[pair.key] = status;
          cache.set(pair.cacheKey, status, { bytes: 64, kind: "folder-scan" });
        }
      } finally {
        if (activeInner === batchHandle) activeInner = null;
      }

      comparedCount += batch.length;
      emitProgress({
        done: comparedCount,
        total: Math.max(1, totalCommon),
        phase: "comparing",
      });
    }

    checkCancelled();
    emitProgress({
      done: Math.max(1, totalCommon),
      total: Math.max(1, totalCommon),
      phase: "building-tree",
    });

    // Final tree assembly + gitignore evaluation in the worker (metadata only).
    const finalHandle = manager.runJob(
      {
        kind: "folder-scan",
        rulesVersion: RULES_VERSION,
        payload: {
          leftFiles: leftMeta,
          rightFiles: rightMeta,
          leftGitIgnores,
          rightGitIgnores,
          precomputedStatuses,
          options,
        },
      },
      {
        sessionKey: input.sessionKey,
        inline: input.inline,
      }
    );
    activeInner = finalHandle;
    const unsub = finalHandle.onProgress((p) => {
      if (p.phase === "building-tree") emitProgress(p);
    });
    if (cancelled) finalHandle.cancel();

    try {
      return await finalHandle.promise;
    } finally {
      unsub();
      if (activeInner === finalHandle) activeInner = null;
    }
  })();

  return {
    id: jobId,
    promise,
    cancel() {
      cancelled = true;
      listeners.clear();
      activeInner?.cancel();
    },
    onProgress(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

export interface SearchJobInput {
  docs: SearchDocuments;
  query: SearchQuery;
  selections?: SearchSelections;
  maxMatches?: number;
  timeoutMs?: number;
  sessionKey?: string;
  manager?: JobManager;
  inline?: boolean;
}

/**
 * Run a worker-backed search job with a hard termination budget (default 2 s)
 * so large documents and catastrophic backtracking regexes never freeze the UI.
 */
export function startSearchJob(input: SearchJobInput): JobHandle<SearchResult> {
  const manager = input.manager ?? getJobManager();
  const timeoutMs = input.timeoutMs ?? SEARCH_BUDGET_MS;
  return manager.runJob(
    {
      kind: "search",
      rulesVersion: RULES_VERSION,
      payload: {
        docs: input.docs,
        query: input.query,
        selections: input.selections,
        maxMatches: input.maxMatches,
        timeoutMs,
      },
    },
    {
      sessionKey: input.sessionKey,
      inline: input.inline,
      timeoutMs,
    }
  );
}

export interface HexDiffJobInput {
  leftKey?: string;
  rightKey?: string;
  leftBlob?: Blob;
  rightBlob?: Blob;
  leftPatches?: Array<[number, number]>;
  rightPatches?: Array<[number, number]>;
  options?: Partial<HexDiffOptions>;
  timeoutMs?: number;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  cache?: ByteLruCache;
  inline?: boolean;
}

/**
 * Run a worker-backed binary hex diff over stored files or Blobs without
 * loading full files into memory.
 */
export function startHexDiffJob(input: HexDiffJobInput): JobHandle<HexDiffResult> {
  const manager = input.manager ?? getJobManager();
  const cache = input.cache ?? defaultJobCache;
  const listeners = new Set<(p: JobProgress) => void>();
  let cancelled = false;
  let innerHandle: JobHandle<HexDiffResult> | null = null;
  let jobId = `hex_${Date.now()}`;

  const emitProgress = (p: JobProgress) => {
    if (cancelled) return;
    for (const cb of listeners) cb(p);
  };

  const promise = (async (): Promise<HexDiffResult> => {
    await Promise.resolve();
    if (cancelled) throw new CancelledError(jobId);

    const leftFile = input.leftKey ? getStoredFile(input.leftKey) : undefined;
    const rightFile = input.rightKey ? getStoredFile(input.rightKey) : undefined;
    if (input.leftKey && !leftFile) {
      throw new Error("Left file is not loaded in this session. Use Browse to pick it again.");
    }
    if (input.rightKey && !rightFile) {
      throw new Error("Right file is not loaded in this session. Use Browse to pick it again.");
    }

    const leftBlob = input.leftBlob ?? leftFile;
    const rightBlob = input.rightBlob ?? rightFile;

    const leftSig = leftFile
      ? `${input.leftKey}:${leftFile.size}:${leftFile.lastModified}`
      : leftBlob
        ? `blob:${leftBlob.size}`
        : "empty";
    const rightSig = rightFile
      ? `${input.rightKey}:${rightFile.size}:${rightFile.lastModified}`
      : rightBlob
        ? `blob:${rightBlob.size}`
        : "empty";

    const cacheKey = buildRulesCacheKey({
      kind: "hex-diff",
      rules: DEFAULT_RULES,
      leftHash: leftSig,
      rightHash: rightSig,
      extra: [input.options ?? null, input.leftPatches ?? null, input.rightPatches ?? null],
    });

    if (!input.bypassCache) {
      const cached = cache.get<HexDiffResult>(cacheKey);
      if (cached) return cached;
    }

    const handle = manager.runJob(
      {
        kind: "hex-diff",
        rulesVersion: RULES_VERSION,
        payload: {
          leftBlob,
          rightBlob,
          leftPatches: input.leftPatches,
          rightPatches: input.rightPatches,
          options: input.options,
          timeoutMs: input.timeoutMs,
        },
      },
      {
        sessionKey: input.sessionKey,
        inline: input.inline,
      }
    );
    jobId = handle.id;
    innerHandle = handle;
    const unsub = handle.onProgress(emitProgress);

    if (cancelled) handle.cancel();

    try {
      const result = await handle.promise;
      if (!result.degraded) {
        cache.set(cacheKey, result, { kind: "hex-diff" });
      }
      return result;
    } finally {
      unsub();
      if (innerHandle === handle) innerHandle = null;
    }
  })();

  return {
    get id() {
      return jobId;
    },
    promise,
    cancel() {
      cancelled = true;
      listeners.clear();
      innerHandle?.cancel();
    },
    onProgress(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

export { isCancelledError, makeResolvedHandle };
