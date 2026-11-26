/**
 * High-level comparison job orchestration on top of `JobManager` and `ByteLruCache`.
 *
 * Implements Design A:
 * - Reads bytes through `FileSystemProvider` (`@/lib/fs`) on the main thread and
 *   transfers `ArrayBuffer`s to the worker (never transferring `File` objects).
 * - Streams large folder files (> 4 MiB) via `streamsEqual` in 4 MiB chunks with
 *   `AbortSignal` cancellation so mid-tree cancels never leak file handles.
 * - Uses content hashes + `resultCacheKey` (`RULES_VERSION`) for cache identity.
 */
import {
  DEFAULT_RULES,
  RULES_VERSION,
  mergeRules,
  type ComparisonRules,
} from "@/lib/compare";
import { decodeText } from "@/lib/text/document";
import {
  ExtractionCache,
  defaultExtractionCache,
  findExtractorForPath,
} from "@/lib/convert/registry";
import { EXTRACTION_LIMITS } from "@/lib/convert/types";
import { getFormat, resolveFormat } from "@/lib/formats";
import { getEphemeralText, isEphemeralKey } from "@/lib/search/clipboard";
import { SEARCH_BUDGET_MS } from "@/lib/search/compile";
import type {
  SearchDocuments,
  SearchQuery,
  SearchResult,
  SearchSelections,
} from "@/lib/search/types";
import {
  DEFAULT_CHUNK_BYTES,
  FsError,
  fsRegistry,
  readStreamBytes,
  resolvePathToBlob,
  readStreamText,
  streamsEqual,
  type FileSystemProvider,
  type FsPath,
  type ProviderRegistry,
} from "@/lib/fs";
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
  type ExtractTextResult,
  type FolderFileInput,
  type FolderGitIgnoreInput,
  type JobProgress,
  type TextJobOptions,
} from "./protocol";

const FOLDER_CHUNK_BYTES = DEFAULT_CHUNK_BYTES;
const FOLDER_BATCH_MAX_BYTES = 16 * 1024 * 1024;
const FOLDER_BATCH_MAX_PAIRS = 64;

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function readProviderBuffer(
  key: FsPath,
  signal?: AbortSignal,
  registry: ProviderRegistry = fsRegistry
): Promise<{ buffer: ArrayBuffer; name: string; size: number }> {
  const { provider, path } = registry.resolve(key);
  const st = await provider.stat(path, { followSymlinks: true, signal });
  if (st.kind === "dir") {
    throw new Error(`"${st.name}" is a folder, not a file`);
  }
  const stream = await provider.read(path, { signal });
  const bytes = await readStreamBytes(stream, { signal });
  return { buffer: toExactArrayBuffer(bytes), name: st.name, size: bytes.byteLength };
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
  leftKey?: FsPath;
  rightKey?: FsPath;
  leftText?: string;
  rightText?: string;
  rules: ComparisonRules;
  options?: TextJobOptions;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  cache?: ByteLruCache;
  registry?: ProviderRegistry;
  inline?: boolean;
}

export interface TextCompareJobOutput {
  result: CompareResult;
  trailing: { left: boolean; right: boolean };
  memoryWarning?: string;
}

function hasTrailingNewlineBytes(bytes: Uint8Array, encodingHint?: string, forceHint?: boolean): boolean {
  if (bytes.byteLength === 0) return false;
  if (!encodingHint && bytes.byteLength >= 1 && (bytes[bytes.byteLength - 1] === 0x0a || bytes[bytes.byteLength - 1] === 0x0d)) {
    // Fast path for UTF-8 / single-byte encodings without NUL-interleaved UTF-16/32
    const b0 = bytes[0];
    const b1 = bytes.byteLength > 1 ? bytes[1] : 0;
    const isWideBom = (b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff) || (b0 === 0x00 && b1 === 0x00);
    if (!isWideBom) return true;
  }
  return decodeText(bytes, encodingHint, { forceHint }).finalNewline;
}

/**
 * Run a worker-backed text comparison from provider `FsPath`s or raw strings.
 * Returns a cancellable, progress-reporting `JobHandle`.
 */
export function startTextCompareJob(input: TextCompareJobInput): JobHandle<TextCompareJobOutput> {
  const manager = input.manager ?? getJobManager();
  const cache = input.cache ?? defaultJobCache;
  const registry = input.registry ?? fsRegistry;
  const listeners = new Set<(p: JobProgress) => void>();
  const abortCtrl = new AbortController();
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
        const loaded = await readProviderBuffer(key, abortCtrl.signal, registry);
        return { buffer: loaded.buffer, size: loaded.size };
      };
      try {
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
      } catch (err) {
        if (cancelled || (err instanceof FsError && err.code === "ECANCELED")) {
          throw new CancelledError(jobId);
        }
        throw err;
      }
    }

    const leftBytes = leftBuffer ? new Uint8Array(leftBuffer) : undefined;
    const rightBytes = rightBuffer ? new Uint8Array(rightBuffer) : undefined;

    const trailing = {
      left:
        leftText !== undefined
          ? leftText.endsWith("\n") || leftText.endsWith("\r")
          : leftBytes
            ? hasTrailingNewlineBytes(
                leftBytes,
                input.options?.leftEncoding,
                input.options?.forceLeftEncoding
              )
            : false,
      right:
        rightText !== undefined
          ? rightText.endsWith("\n") || rightText.endsWith("\r")
          : rightBytes
            ? hasTrailingNewlineBytes(
                rightBytes,
                input.options?.rightEncoding,
                input.options?.forceRightEncoding
              )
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
    if (input.options?.leftEncoding) cacheExtra.push(`le:${input.options.leftEncoding}`);
    if (input.options?.rightEncoding) cacheExtra.push(`re:${input.options.rightEncoding}`);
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
      abortCtrl.abort();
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
  baseKey?: FsPath;
  leftKey?: FsPath;
  rightKey?: FsPath;
  baseText?: string;
  leftText?: string;
  rightText?: string;
  rules?: ComparisonRules;
  timeoutMs?: number;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  cache?: ByteLruCache;
  registry?: ProviderRegistry;
  inline?: boolean;
}

export function startMerge3Job(input: Merge3JobInput): JobHandle<MergeResult> {
  const manager = input.manager ?? getJobManager();
  const cache = input.cache ?? defaultJobCache;
  const registry = input.registry ?? fsRegistry;
  const listeners = new Set<(p: JobProgress) => void>();
  const abortCtrl = new AbortController();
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
      try {
        const [b, l, r] = await Promise.all([
          readProviderBuffer(input.baseKey, abortCtrl.signal, registry),
          readProviderBuffer(input.leftKey, abortCtrl.signal, registry),
          readProviderBuffer(input.rightKey, abortCtrl.signal, registry),
        ]);
        if (cancelled) throw new CancelledError(jobId);
        baseBuffer = b.buffer;
        leftBuffer = l.buffer;
        rightBuffer = r.buffer;
      } catch (err) {
        if (cancelled || (err instanceof FsError && err.code === "ECANCELED")) {
          throw new CancelledError(jobId);
        }
        throw err;
      }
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
      abortCtrl.abort();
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
  leftKey: FsPath;
  rightKey: FsPath;
  options: FolderCompareOptions;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  cache?: ByteLruCache;
  registry?: ProviderRegistry;
  inline?: boolean;
}

interface ProviderFileRef {
  relPath: string;
  path: FsPath;
  size: number;
  mtimeMs: number;
}

interface WalkedJobSide {
  provider: FileSystemProvider;
  files: ProviderFileRef[];
  dirs: string[];
  gitIgnores: Array<{ baseDir: string; path: FsPath }>;
}

async function walkSideForJob(
  rootKey: FsPath,
  options: FolderCompareOptions,
  registry: ProviderRegistry,
  signal: AbortSignal,
  checkCancelled: () => void
): Promise<WalkedJobSide> {
  const { provider, path: rootPath } = registry.resolve(rootKey);
  const rootStat = await provider.stat(rootPath, { followSymlinks: true, signal });
  if (rootStat.kind !== "dir") {
    throw new Error(`"${rootStat.name}" is a file, not a folder`);
  }

  const files: ProviderFileRef[] = [];
  const dirs: string[] = [];
  const gitIgnores: Array<{ baseDir: string; path: FsPath }> = [];
  const respectGitIgnore = options.respect_gitignore !== false;
  const includeSubfolders = options.include_subfolders !== false;

  const visit = async (dirPath: FsPath, relPrefix: string, hiddenBranch: boolean): Promise<void> => {
    checkCancelled();
    const entries = await provider.list(dirPath, { signal });
    for (const entry of entries) {
      checkCancelled();
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const entryHidden = hiddenBranch || entry.name.startsWith(".");

      if (entry.kind === "dir") {
        if (includeSubfolders && (!entryHidden || options.include_hidden)) {
          if (!options.exclude_filter || passesFolderFilters(rel, { ...options, file_filter: "" })) {
            dirs.push(rel);
          }
          await visit(entry.path, rel, entryHidden);
        }
        continue;
      }

      if (entry.kind === "file") {
        if (respectGitIgnore && entry.name === ".gitignore") {
          gitIgnores.push({ baseDir: relPrefix, path: entry.path });
        }
        if (!passesFolderFilters(rel, options)) continue;
        let size = entry.size;
        let mtimeMs = entry.mtimeMs;
        if (size === undefined || mtimeMs === undefined) {
          const st = await provider.stat(entry.path, { signal });
          size = st.size;
          mtimeMs = st.mtimeMs;
        }
        files.push({ relPath: rel, path: entry.path, size, mtimeMs });
      }
    }
  };

  await visit(rootPath, "", false);
  return { provider, files, dirs, gitIgnores };
}

async function readProviderGitIgnores(
  provider: FileSystemProvider,
  items: Array<{ baseDir: string; path: FsPath }>,
  signal: AbortSignal,
  checkCancelled: () => void
): Promise<FolderGitIgnoreInput[]> {
  const out: FolderGitIgnoreInput[] = [];
  for (const item of items) {
    checkCancelled();
    try {
      const content = await readStreamText(await provider.read(item.path, { signal }), { signal });
      out.push({ baseDir: item.baseDir, content });
    } catch (err) {
      if (signal.aborted || (err instanceof FsError && err.code === "ECANCELED")) {
        throw new CancelledError();
      }
      // Ignore unreadable .gitignore files, matching existing behavior.
    }
  }
  return out;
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
 * Run a worker-backed, streaming, cancellable folder scan over two directories
 * from any registered `FileSystemProvider`.
 */
export function startFolderScanJob(input: FolderScanJobInput): JobHandle<FolderCompareResult> {
  const manager = input.manager ?? getJobManager();
  const cache = input.cache ?? defaultJobCache;
  const registry = input.registry ?? fsRegistry;
  const listeners = new Set<(p: JobProgress) => void>();
  const abortCtrl = new AbortController();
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

    emitProgress({ done: 0, total: 1, phase: "indexing" });

    const { options } = input;
    let leftWalk: WalkedJobSide;
    let rightWalk: WalkedJobSide;
    try {
      [leftWalk, rightWalk] = await Promise.all([
        walkSideForJob(input.leftKey, options, registry, abortCtrl.signal, checkCancelled),
        walkSideForJob(input.rightKey, options, registry, abortCtrl.signal, checkCancelled),
      ]);
    } catch (err) {
      if (cancelled || (err instanceof FsError && err.code === "ECANCELED")) {
        throw new CancelledError(jobId);
      }
      throw err;
    }
    checkCancelled();

    const mode = resolveFolderContentMode(options);
    const norm = (p: string) => (options.respect_case ? p : p.toLowerCase());
    const mergedRules = mergeRules(DEFAULT_RULES, options.rules);

    const leftMeta: FolderFileInput[] = [];
    const rightMeta: FolderFileInput[] = [];
    const leftByNorm = new Map<string, ProviderFileRef>();
    const rightByNorm = new Map<string, ProviderFileRef>();

    for (const f of leftWalk.files) {
      checkCancelled();
      leftByNorm.set(norm(f.relPath), f);
      leftMeta.push({ relPath: f.relPath, size: f.size, lastModified: f.mtimeMs });
    }
    for (const f of rightWalk.files) {
      checkCancelled();
      rightByNorm.set(norm(f.relPath), f);
      rightMeta.push({ relPath: f.relPath, size: f.size, lastModified: f.mtimeMs });
    }

    const respectGitIgnore = options.respect_gitignore !== false;
    const [leftGitIgnores, rightGitIgnores] = respectGitIgnore
      ? await Promise.all([
          readProviderGitIgnores(leftWalk.provider, leftWalk.gitIgnores, abortCtrl.signal, checkCancelled),
          readProviderGitIgnores(rightWalk.provider, rightWalk.gitIgnores, abortCtrl.signal, checkCancelled),
        ])
      : [[], []];
    checkCancelled();

    const precomputedStatuses: Record<string, EntryStatus> = {};
    const pairsNeedingWorker: Array<{
      key: string;
      relPath: string;
      left: ProviderFileRef;
      right: ProviderFileRef;
      cacheKey: string;
    }> = [];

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
          leftHash: `${lItem.size}:${lItem.mtimeMs}`,
          rightHash: `${rItem.size}:${rItem.mtimeMs}`,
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
          if (lItem.size !== rItem.size) {
            precomputedStatuses[key] = "different";
            cache.set(pairCacheKey, "different", { bytes: 64, kind: "folder-scan" });
            comparedCount++;
            continue;
          }
          if (lItem.size > FOLDER_CHUNK_BYTES) {
            try {
              const [ls, rs] = await Promise.all([
                leftWalk.provider.read(lItem.path, { signal: abortCtrl.signal }),
                rightWalk.provider.read(rItem.path, { signal: abortCtrl.signal }),
              ]);
              const equal = await streamsEqual(ls, rs, {
                chunkSize: FOLDER_CHUNK_BYTES,
                signal: abortCtrl.signal,
              });
              checkCancelled();
              const verdict: EntryStatus = equal ? "equal" : "different";
              precomputedStatuses[key] = verdict;
              cache.set(pairCacheKey, verdict, { bytes: 64, kind: "folder-scan" });
              comparedCount++;
              emitProgress({ done: comparedCount, total: Math.max(1, totalCommon), phase: "comparing" });
              continue;
            } catch (err) {
              if (cancelled || (err instanceof FsError && err.code === "ECANCELED")) {
                throw new CancelledError(jobId);
              }
              throw err;
            }
          }
        }

        pairsNeedingWorker.push({
          key,
          relPath: lItem.relPath,
          left: lItem,
          right: rItem,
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
        let lb: ArrayBuffer;
        let rb: ArrayBuffer;
        try {
          const [lBytes, rBytes] = await Promise.all([
            leftWalk.provider
              .read(pair.left.path, { signal: abortCtrl.signal })
              .then((s) => readStreamBytes(s, { signal: abortCtrl.signal })),
            rightWalk.provider
              .read(pair.right.path, { signal: abortCtrl.signal })
              .then((s) => readStreamBytes(s, { signal: abortCtrl.signal })),
          ]);
          lb = toExactArrayBuffer(lBytes);
          rb = toExactArrayBuffer(rBytes);
        } catch (err) {
          if (cancelled || (err instanceof FsError && err.code === "ECANCELED")) {
            throw new CancelledError(jobId);
          }
          throw err;
        }
        checkCancelled();
        batchLeft.push({
          relPath: pair.relPath,
          size: pair.left.size,
          lastModified: pair.left.mtimeMs,
          buffer: lb,
        });
        batchRight.push({
          relPath: pair.relPath,
          size: pair.right.size,
          lastModified: pair.right.mtimeMs,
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
          ...(leftWalk.dirs.length > 0 ? { leftDirs: leftWalk.dirs } : {}),
          ...(rightWalk.dirs.length > 0 ? { rightDirs: rightWalk.dirs } : {}),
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
      abortCtrl.abort();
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

    const resolveKey = async (key: string | undefined, side: "Left" | "Right") => {
      if (!key) return undefined;
      try {
        return await resolvePathToBlob(key);
      } catch {
        throw new Error(`${side} file is not loaded in this session. Use Browse to pick it again.`);
      }
    };
    const leftFile = await resolveKey(input.leftKey, "Left");
    const rightFile = await resolveKey(input.rightKey, "Right");

    const leftBlob = input.leftBlob ?? leftFile?.blob;
    const rightBlob = input.rightBlob ?? rightFile?.blob;

    const leftSig = leftFile
      ? `${input.leftKey}:${leftFile.size}:${leftFile.mtimeMs}`
      : leftBlob
        ? `blob:${leftBlob.size}`
        : "empty";
    const rightSig = rightFile
      ? `${input.rightKey}:${rightFile.size}:${rightFile.mtimeMs}`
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

export interface ExtractTextJobInput {
  path: FsPath;
  displayName?: string;
  extractorId?: string;
  formatId?: string;
  timeoutMs?: number;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  extractionCache?: ExtractionCache;
  registry?: ProviderRegistry;
  inline?: boolean;
}

/**
 * Extract plain text from a provider `FsPath` inside the worker job layer,
 * caching results by `(path, size, mtimeMs, extractorId)`.
 */
export function startExtractTextJob(input: ExtractTextJobInput): JobHandle<ExtractTextResult> {
  const manager = input.manager ?? getJobManager();
  const extCache = input.extractionCache ?? defaultExtractionCache;
  const registry = input.registry ?? fsRegistry;
  const listeners = new Set<(p: JobProgress) => void>();
  const abortCtrl = new AbortController();
  let cancelled = false;
  let innerHandle: JobHandle<ExtractTextResult> | null = null;
  let jobId = `extract_${Date.now()}`;

  const emitProgress = (p: JobProgress) => {
    if (cancelled) return;
    for (const cb of listeners) cb(p);
  };

  const promise = (async (): Promise<ExtractTextResult> => {
    await Promise.resolve();
    if (cancelled) throw new CancelledError(jobId);

    emitProgress({ done: 0, total: 100, phase: "reading" });
    const { provider, path: canonical } = registry.resolve(input.path);
    const st = await provider.stat(canonical, { followSymlinks: true, signal: abortCtrl.signal });
    if (st.kind === "dir") {
      throw new Error(`"${st.name}" is a folder, not a file`);
    }
    const labelPath = input.displayName ?? st.name ?? input.path;

    let extractorId = input.extractorId;
    if (!extractorId && input.formatId) {
      const fmt = getFormat(input.formatId);
      if (fmt?.conversion?.kind === "builtin" && fmt.conversion.id) {
        extractorId = fmt.conversion.id;
      }
    }
    if (!extractorId) {
      const fmt = resolveFormat({ path: labelPath });
      if (fmt.conversion?.kind === "builtin" && fmt.conversion.id) {
        extractorId = fmt.conversion.id;
      } else {
        extractorId = findExtractorForPath(labelPath)?.id;
      }
    }

    const cacheKey =
      !input.bypassCache && extractorId && st.mtimeMs > 0
        ? ExtractionCache.keyFor(canonical, st.size, st.mtimeMs, extractorId)
        : null;
    if (cacheKey) {
      const cached = extCache.get(cacheKey);
      if (cached) return cached;
    }

    const stream = await provider.read(canonical, { signal: abortCtrl.signal });
    const bytes = await readStreamBytes(stream, { signal: abortCtrl.signal });
    if (cancelled) throw new CancelledError(jobId);

    const timeoutMs = input.timeoutMs ?? EXTRACTION_LIMITS.defaultTimeoutMs;
    const handle = manager.runJob(
      {
        kind: "extract-text",
        rulesVersion: RULES_VERSION,
        payload: {
          buffer: toExactArrayBuffer(bytes),
          path: labelPath,
          extractorId,
          size: st.size,
          mtimeMs: st.mtimeMs,
          timeoutMs,
        },
      },
      {
        sessionKey: input.sessionKey,
        inline: input.inline,
        timeoutMs,
      }
    );
    jobId = handle.id;
    innerHandle = handle;
    const unsub = handle.onProgress(emitProgress);
    if (cancelled) handle.cancel();

    try {
      const result = await handle.promise;
      if (cacheKey) {
        extCache.set(cacheKey, result);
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
      abortCtrl.abort();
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

/** Convenience promise wrapper for worker-backed document text extraction. */
export async function extractText(
  path: FsPath,
  opts?: Omit<ExtractTextJobInput, "path">
): Promise<ExtractTextResult> {
  return startExtractTextJob({ ...opts, path }).promise;
}

export { isCancelledError, makeResolvedHandle };
