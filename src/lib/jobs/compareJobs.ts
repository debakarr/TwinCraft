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
} from "@/lib/compare/rules";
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
  isFsError,
  readStreamBytes,
  resolvePathToBlob,
  readStreamText,
  type FileSystemProvider,
  type FsPath,
  type ProviderRegistry,
} from "@/lib/fs";
import { passesFolderFilters } from "@/lib/folderScanCore";
import {
  DEFAULT_COMPARE_CONCURRENCY,
  FILTER_BUDGET_MS,
  FolderCriteriaCache,
  buildEntrySideInfo,
  combineVerdict,
  compareContentFromProviders,
  defaultFolderCriteriaCache,
  evaluateQuickTest,
  hashFolderCriteria,
  makeErrorOutcome,
  resolveAlignedPairs,
  resolveEffectiveContentMethod,
  resolveFolderCriteria,
  shouldRunContentTest,
  walkProviderSide,
  type FilterEvaluationResult,
  type FilterState,
  type WalkedEntry,
} from "@/lib/folder";
import type {
  CompareResult,
  EntryStatus,
  FolderCompareOptions,
  FolderCompareResult,
  FolderEntry,
  MergeResult,
} from "@/types";
import type { HexDiffOptions, HexDiffResult } from "@/lib/hex/types";
import type {
  CsvParseOptions,
  TableDiffResult,
  TableDocument,
  TableRules,
} from "@/lib/table/types";
import type { ReportFormat, ReportOptions } from "@/lib/report/pure";
import type { ReportJobResult, ReportJobSource } from "./protocol";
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
  type PrecomputedFolderDetail,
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
  criteriaCache?: FolderCriteriaCache;
  registry?: ProviderRegistry;
  inline?: boolean;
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

function collectLeafDetails(
  entries: FolderEntry[],
  out: Map<string, PrecomputedFolderDetail>
): void {
  for (const e of entries) {
    if (e.is_directory) {
      collectLeafDetails(e.children, out);
    } else {
      out.set(e.relative_path, {
        status: e.status,
        ...(e.detail ? { detail: e.detail } : {}),
        ...(e.left?.crc32 !== undefined ? { leftCrc32: e.left.crc32 } : {}),
        ...(e.right?.crc32 !== undefined ? { rightCrc32: e.right.crc32 } : {}),
        ...(e.left?.version !== undefined ? { leftVersion: e.left.version } : {}),
        ...(e.right?.version !== undefined ? { rightVersion: e.right.version } : {}),
        ...(e.conversion_fallback ? { conversionFallback: e.conversion_fallback } : {}),
      });
    }
  }
}

function walkedEntryToFileInput(w: WalkedEntry, buffer?: ArrayBuffer): FolderFileInput {
  return {
    relPath: w.relPath,
    size: w.size,
    lastModified: w.mtimeMs,
    kind: w.kind,
    ...(w.mode !== undefined ? { mode: w.mode } : {}),
    ...(w.uid !== undefined ? { uid: w.uid } : {}),
    ...(w.gid !== undefined ? { gid: w.gid } : {}),
    ...(w.attrs !== undefined ? { attrs: w.attrs } : {}),
    ...(w.linkTarget !== undefined ? { linkTarget: w.linkTarget } : {}),
    ...(w.crc32 !== undefined ? { crc32: w.crc32 } : {}),
    ...(w.error ? { error: w.error } : {}),
    ...(buffer !== undefined ? { buffer } : {}),
  };
}

function walkedEntryToSideInfo(w: WalkedEntry) {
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

async function runConcurrentPool<T>(
  items: readonly T[],
  limit: number,
  checkCancelled: () => void,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      checkCancelled();
      const idx = next++;
      await fn(items[idx]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker)
  );
}

/**
 * Run a worker-backed, streaming, cancellable folder scan over two directories
 * from any registered `FileSystemProvider` using the full criteria engine (issue #18).
 */
export function startFolderScanJob(input: FolderScanJobInput): JobHandle<FolderCompareResult> {
  const manager = input.manager ?? getJobManager();
  const criteriaCache = input.criteriaCache ?? defaultFolderCriteriaCache;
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

    let totalBytesRead = 0;
    const onBytesRead = (bytes: number) => {
      totalBytesRead += bytes;
    };

    emitProgress({ done: 0, total: 1, phase: "indexing", bytesRead: 0 });

    const { options } = input;
    const criteria = resolveFolderCriteria(options);
    const mergedRules = mergeRules(DEFAULT_RULES, options.rules);
    const rulesHash = hashFolderCriteria(criteria, mergedRules);
    const concurrency = criteria.concurrency ?? DEFAULT_COMPARE_CONCURRENCY;

    const leftResolved = registry.resolve(input.leftKey);
    const rightResolved = registry.resolve(input.rightKey);

    let leftWalk;
    let rightWalk;
    try {
      [leftWalk, rightWalk] = await Promise.all([
        walkProviderSide({
          provider: leftResolved.provider,
          rootPath: leftResolved.path,
          options,
          criteria,
          passesFilter: passesFolderFilters,
          signal: abortCtrl.signal,
          checkCancelled,
        }),
        walkProviderSide({
          provider: rightResolved.provider,
          rootPath: rightResolved.path,
          options,
          criteria,
          passesFilter: passesFolderFilters,
          signal: abortCtrl.signal,
          checkCancelled,
        }),
      ]);
    } catch (err) {
      if (cancelled || (err instanceof FsError && err.code === "ECANCELED") || (isFsError(err) && err.code === "ECANCELED")) {
        throw new CancelledError(jobId);
      }
      throw err;
    }
    checkCancelled();

    const caseSensitive = criteria.quick.caseSensitiveNames;

    const leftMeta: FolderFileInput[] = [];
    const rightMeta: FolderFileInput[] = [];

    for (const f of leftWalk.files) {
      checkCancelled();
      leftMeta.push(walkedEntryToFileInput(f));
    }
    for (const f of rightWalk.files) {
      checkCancelled();
      rightMeta.push(walkedEntryToFileInput(f));
    }

    const alignedPairs = resolveAlignedPairs(
      leftWalk.files,
      rightWalk.files,
      options.alignmentOverrides,
      caseSensitive
    );

    const respectGitIgnore = options.respect_gitignore !== false;
    const [leftGitIgnores, rightGitIgnores] = respectGitIgnore
      ? await Promise.all([
          readProviderGitIgnores(leftWalk.provider, leftWalk.gitIgnores, abortCtrl.signal, checkCancelled),
          readProviderGitIgnores(rightWalk.provider, rightWalk.gitIgnores, abortCtrl.signal, checkCancelled),
        ])
      : [[], []];
    checkCancelled();

    const precomputedDetails: Record<string, PrecomputedFolderDetail> = {};

    interface ContentPairTask {
      key: string;
      relPath: string;
      left: WalkedEntry;
      right: WalkedEntry;
      verdictKey: string;
    }

    const streamingPairs: ContentPairTask[] = [];
    const workerPairs: ContentPairTask[] = [];

    const totalCommon = alignedPairs.filter((p) => p.left && p.right).length;
    let comparedCount = 0;

    for (const aligned of alignedPairs) {
      checkCancelled();
      const lItem = aligned.left;
      const rItem = aligned.right;
      if (!lItem || !rItem) continue;
      const key = aligned.key;

      if (lItem.error) {
        const errOut = makeErrorOutcome(lItem.error.code, lItem.error.message);
        precomputedDetails[key] = { status: errOut.status, detail: errOut.detail };
        comparedCount++;
        continue;
      }
      if (rItem.error) {
        const errOut = makeErrorOutcome(rItem.error.code, rItem.error.message);
        precomputedDetails[key] = { status: errOut.status, detail: errOut.detail };
        comparedCount++;
        continue;
      }

      const leftInfo = walkedEntryToSideInfo(lItem);
      const rightInfo = walkedEntryToSideInfo(rItem);
      const quick = evaluateQuickTest(leftInfo, rightInfo, criteria);

      // Quick-only verdict: NEVER read file content!
      if (!shouldRunContentTest(quick, criteria)) {
        const verdict = combineVerdict(quick, undefined, criteria);
        precomputedDetails[key] = { status: verdict.status, detail: verdict.detail };
        comparedCount++;
        continue;
      }

      const verdictKey = FolderCriteriaCache.verdictKey({
        leftProviderId: leftWalk.provider.id,
        leftPath: lItem.path,
        leftSize: lItem.size,
        leftMtimeMs: lItem.mtimeMs,
        rightProviderId: rightWalk.provider.id,
        rightPath: rItem.path,
        rightSize: rItem.size,
        rightMtimeMs: rItem.mtimeMs,
        method: criteria.content,
        rulesHash,
      });

      if (!input.bypassCache) {
        const cachedVerdict = criteriaCache.getVerdict(verdictKey);
        if (cachedVerdict) {
          precomputedDetails[key] = cachedVerdict;
          comparedCount++;
          continue;
        }
      }

      const leftReadable = leftWalk.provider.capabilities.has("read");
      const rightReadable = rightWalk.provider.capabilities.has("read");
      const hasUnreadableSide = !leftReadable || !rightReadable;

      if (hasUnreadableSide) {
        const canCompareCrc =
          (leftReadable || leftInfo.crc32 !== undefined) &&
          (rightReadable || rightInfo.crc32 !== undefined);
        if (!canCompareCrc) {
          const verdict = combineVerdict(quick, undefined, criteria);
          precomputedDetails[key] = {
            status: verdict.status,
            detail: {
              ...verdict.detail,
              verdictSummary:
                verdict.detail.verdictSummary ?? "metadata only (snapshot has no file content)",
            },
          };
          comparedCount++;
          continue;
        }
      }

      const method = hasUnreadableSide
        ? "crc32"
        : resolveEffectiveContentMethod(criteria, lItem.size, rItem.size);

      // Binary size mismatch short-circuits immediately without reading bytes.
      if (method === "binary" && lItem.size !== rItem.size) {
        const verdict = combineVerdict(
          quick,
          { result: "different", method: "binary", reason: "file sizes differ" },
          criteria
        );
        const detailRec: PrecomputedFolderDetail = { status: verdict.status, detail: verdict.detail };
        precomputedDetails[key] = detailRec;
        criteriaCache.setVerdict(verdictKey, detailRec);
        comparedCount++;
        continue;
      }

      // Per-file byte budget check
      if (
        criteria.maxContentBytes !== undefined &&
        Math.max(lItem.size, rItem.size) > criteria.maxContentBytes
      ) {
        const msg = `File size exceeds per-file content budget (${criteria.maxContentBytes} bytes).`;
        const verdict = combineVerdict(
          quick,
          { result: "error", method, reason: msg, error: { code: "EPERM", message: msg } },
          criteria
        );
        precomputedDetails[key] = { status: verdict.status, detail: verdict.detail };
        comparedCount++;
        continue;
      }

      const task: ContentPairTask = {
        key,
        relPath: lItem.relPath,
        left: lItem,
        right: rItem,
        verdictKey,
      };

      // Stream CRC-32, Version (range reads), and large Binary files (> 4 MiB) directly
      // through providers with bounded memory & concurrency.
      if (
        method === "crc32" ||
        method === "version" ||
        (method === "binary" && Math.max(lItem.size, rItem.size) > FOLDER_CHUNK_BYTES)
      ) {
        streamingPairs.push(task);
      } else {
        workerPairs.push(task);
      }
    }

    // 1. Run streaming pairs with bounded concurrency (`criteria.concurrency ?? 8`)
    await runConcurrentPool(streamingPairs, concurrency, checkCancelled, async (pair) => {
      checkCancelled();
      const leftInfo = walkedEntryToSideInfo(pair.left);
      const rightInfo = walkedEntryToSideInfo(pair.right);
      const quick = evaluateQuickTest(leftInfo, rightInfo, criteria);
      const pairCriteria =
        !leftWalk.provider.capabilities.has("read") || !rightWalk.provider.capabilities.has("read")
          ? { ...criteria, content: "crc32" as const }
          : criteria;
      try {
        const content = await compareContentFromProviders({
          leftProvider: leftWalk.provider,
          rightProvider: rightWalk.provider,
          leftFsPath: pair.left.path,
          rightFsPath: pair.right.path,
          leftRelPath: pair.left.relPath,
          rightRelPath: pair.right.relPath,
          leftInfo,
          rightInfo,
          criteria: pairCriteria,
          rulesOverride: options.rules,
          cache: criteriaCache,
          bypassCache: input.bypassCache,
          signal: abortCtrl.signal,
          onBytesRead,
        });
        checkCancelled();
        const verdict = combineVerdict(quick, content, pairCriteria);
        const detailRec: PrecomputedFolderDetail = {
          status: verdict.status,
          detail: verdict.detail,
          ...(content.leftCrc32 !== undefined ? { leftCrc32: content.leftCrc32 } : {}),
          ...(content.rightCrc32 !== undefined ? { rightCrc32: content.rightCrc32 } : {}),
          ...(content.leftVersion !== undefined ? { leftVersion: content.leftVersion } : {}),
          ...(content.rightVersion !== undefined ? { rightVersion: content.rightVersion } : {}),
          ...(content.conversionFallback ? { conversionFallback: content.conversionFallback } : {}),
        };
        precomputedDetails[pair.key] = detailRec;
        if (detailRec.status !== "error") {
          criteriaCache.setVerdict(pair.verdictKey, detailRec);
        }
      } catch (err) {
        if (cancelled || (isFsError(err) && err.code === "ECANCELED") || isCancelledError(err)) {
          throw new CancelledError(jobId);
        }
        const code = isFsError(err) ? err.code : "EIO";
        const message = err instanceof Error ? err.message : String(err);
        const errOut = makeErrorOutcome(code, message);
        precomputedDetails[pair.key] = { status: errOut.status, detail: errOut.detail };
      }
      comparedCount++;
      emitProgress({
        done: comparedCount,
        total: Math.max(1, totalCommon),
        phase: "comparing",
        bytesRead: totalBytesRead,
        currentPath: pair.relPath,
      });
    });

    // 2. Batch small binary/rules pairs in bounded-memory chunks (<= 16 MiB) for worker execution.
    let idx = 0;
    while (idx < workerPairs.length) {
      checkCancelled();
      const batch: ContentPairTask[] = [];
      let batchBytes = 0;

      while (idx < workerPairs.length && batch.length < FOLDER_BATCH_MAX_PAIRS) {
        const pair = workerPairs[idx];
        const pairBytes = pair.left.size + pair.right.size;
        if (batch.length > 0 && batchBytes + pairBytes > FOLDER_BATCH_MAX_BYTES) break;
        batch.push(pair);
        batchBytes += pairBytes;
        idx++;
      }

      const batchLeft: FolderFileInput[] = [];
      const batchRight: FolderFileInput[] = [];
      const workerBatchPairs: ContentPairTask[] = [];

      for (let bi = 0; bi < batch.length; bi++) {
        const pair = batch[bi];
        checkCancelled();
        try {
          const [lBytes, rBytes] = await Promise.all([
            leftWalk.provider
              .read(pair.left.path, { signal: abortCtrl.signal })
              .then((s) => readStreamBytes(s, { signal: abortCtrl.signal })),
            rightWalk.provider
              .read(pair.right.path, { signal: abortCtrl.signal })
              .then((s) => readStreamBytes(s, { signal: abortCtrl.signal })),
          ]);
          checkCancelled();
          onBytesRead(lBytes.byteLength + rBytes.byteLength);
          batchLeft.push(walkedEntryToFileInput(pair.left, toExactArrayBuffer(lBytes)));
          batchRight.push(walkedEntryToFileInput(pair.right, toExactArrayBuffer(rBytes)));
          workerBatchPairs.push(pair);
        } catch (err) {
          if (cancelled || (isFsError(err) && err.code === "ECANCELED") || isCancelledError(err)) {
            throw new CancelledError(jobId);
          }
          // Per-file read error does not abort the scan.
          const code = isFsError(err) ? err.code : "EIO";
          const message = err instanceof Error ? err.message : String(err);
          const errOut = makeErrorOutcome(code, message);
          precomputedDetails[pair.key] = { status: errOut.status, detail: errOut.detail };
          comparedCount++;
        }
        emitProgress({
          done: Math.min(comparedCount + bi + 1, Math.max(1, totalCommon)),
          total: Math.max(1, totalCommon),
          phase: "reading",
          bytesRead: totalBytesRead,
          currentPath: pair.relPath,
        });
      }

      if (workerBatchPairs.length > 0) {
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
          { inline: input.inline, silent: true }
        );
        activeInner = batchHandle;
        if (cancelled) batchHandle.cancel();

        try {
          const batchResult = await batchHandle.promise;
          const details = new Map<string, PrecomputedFolderDetail>();
          collectLeafDetails(batchResult.entries, details);
          for (const pair of workerBatchPairs) {
            const detailRec = details.get(pair.relPath) ?? { status: "different" };
            precomputedDetails[pair.key] = detailRec;
            if (detailRec.status !== "error") {
              criteriaCache.setVerdict(pair.verdictKey, detailRec);
            }
          }
        } finally {
          if (activeInner === batchHandle) activeInner = null;
        }

        comparedCount += workerBatchPairs.length;
        emitProgress({
          done: comparedCount,
          total: Math.max(1, totalCommon),
          phase: "comparing",
          bytesRead: totalBytesRead,
          currentPath: workerBatchPairs[workerBatchPairs.length - 1]?.relPath,
        });
      }
    }

    checkCancelled();
    emitProgress({
      done: Math.max(1, totalCommon),
      total: Math.max(1, totalCommon),
      phase: "building-tree",
      bytesRead: totalBytesRead,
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
          precomputedDetails,
          options,
        },
      },
      {
        sessionKey: input.sessionKey,
        inline: input.inline,
        silent: true,
      }
    );
    activeInner = finalHandle;
    const unsub = finalHandle.onProgress((p) => {
      if (p.phase === "building-tree") emitProgress({ ...p, bytesRead: totalBytesRead });
    });
    if (cancelled) finalHandle.cancel();

    try {
      return await finalHandle.promise;
    } finally {
      unsub();
      if (activeInner === finalHandle) activeInner = null;
    }
  })();

  const handle: JobHandle<FolderCompareResult> = {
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
  return manager.observeExternalJob("folder-scan", handle, input.sessionKey);
}

export interface FolderFilterJobInput {
  entries: FolderEntry[];
  filterState: FilterState;
  selectedPaths?: ReadonlySet<string>;
  excludedPaths?: ReadonlySet<string>;
  statusFilter?: EntryStatus | null;
  nowMs?: number;
  timeoutMs?: number;
  sessionKey?: string;
  manager?: JobManager;
  inline?: boolean;
}

/**
 * Run a worker-backed folder filter evaluation with a hard termination budget (default 2 s)
 * for large trees (>= 10k entries) and potentially backtracking regex expressions.
 */
export function startFolderFilterJob(
  input: FolderFilterJobInput
): JobHandle<FilterEvaluationResult> {
  const manager = input.manager ?? getJobManager();
  const timeoutMs = input.timeoutMs ?? FILTER_BUDGET_MS;
  const inner = manager.runJob(
    {
      kind: "folder-filter",
      rulesVersion: RULES_VERSION,
      payload: {
        entries: input.entries,
        filterState: input.filterState,
        ...(input.selectedPaths ? { selectedPaths: Array.from(input.selectedPaths) } : {}),
        ...(input.excludedPaths ? { excludedPaths: Array.from(input.excludedPaths) } : {}),
        statusFilter: input.statusFilter ?? null,
        nowMs: input.nowMs,
        timeoutMs,
      },
    },
    {
      sessionKey: input.sessionKey,
      inline: input.inline,
      timeoutMs,
    }
  );

  return {
    id: inner.id,
    promise: inner.promise.then((res) => ({
      matchedPaths: new Set(res.matchedPaths),
      ancestorPaths: new Set(res.ancestorPaths),
      suppressedReasons: new Map(res.suppressedReasons),
      filterCounts: res.filterCounts,
      groupCounts: res.groupCounts,
      hiddenCount: res.hiddenCount,
      hiddenErrorCount: res.hiddenErrorCount,
      visibleFileCount: res.visibleFileCount,
      totalFileCount: res.totalFileCount,
      ...(res.expressionError ? { expressionError: res.expressionError } : {}),
    })),
    cancel: () => inner.cancel(),
    onProgress: (cb) => inner.onProgress(cb),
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

export interface TableDiffJobInput {
  leftKey?: FsPath;
  rightKey?: FsPath;
  leftText?: string;
  rightText?: string;
  leftDoc?: TableDocument;
  rightDoc?: TableDocument;
  leftPath?: string;
  rightPath?: string;
  parseOptions?: Partial<CsvParseOptions>;
  rules?: Partial<TableRules>;
  leftSheet?: string;
  rightSheet?: string;
  timeoutMs?: number;
  sessionKey?: string;
  bypassCache?: boolean;
  manager?: JobManager;
  cache?: ByteLruCache;
  registry?: ProviderRegistry;
  inline?: boolean;
}

/**
 * Run a worker-backed table comparison (CSV, TSV, XLSX) over provider paths,
 * raw strings, or pre-parsed edited `TableDocument`s.
 */
export function startTableDiffJob(input: TableDiffJobInput): JobHandle<TableDiffResult> {
  const manager = input.manager ?? getJobManager();
  const cache = input.cache ?? defaultJobCache;
  const registry = input.registry ?? fsRegistry;
  const listeners = new Set<(p: JobProgress) => void>();
  const abortCtrl = new AbortController();
  let cancelled = false;
  let innerHandle: JobHandle<TableDiffResult> | null = null;
  let jobId = `table_${Date.now()}`;

  const emitProgress = (p: JobProgress) => {
    if (cancelled) return;
    for (const cb of listeners) cb(p);
  };

  const promise = (async (): Promise<TableDiffResult> => {
    await Promise.resolve();
    if (cancelled) throw new CancelledError(jobId);

    const resolveSide = async (
      key: FsPath | undefined,
      hasDirect: boolean
    ): Promise<{ blob?: Blob; name?: string; sig: string }> => {
      if (hasDirect) return { sig: "inline" };
      if (!key) return { sig: "empty" };
      const r = await resolvePathToBlob(key, { signal: abortCtrl.signal }, registry);
      return {
        blob: r.blob,
        name: r.name,
        sig: `${key}:${r.size}:${r.mtimeMs}`,
      };
    };

    emitProgress({ done: 0, total: 100, phase: "reading" });
    let leftResolved: { blob?: Blob; name?: string; sig: string };
    let rightResolved: { blob?: Blob; name?: string; sig: string };
    try {
      [leftResolved, rightResolved] = await Promise.all([
        resolveSide(input.leftKey, input.leftDoc !== undefined || input.leftText !== undefined),
        resolveSide(input.rightKey, input.rightDoc !== undefined || input.rightText !== undefined),
      ]);
    } catch (err) {
      if (cancelled || (err instanceof FsError && err.code === "ECANCELED")) {
        throw new CancelledError(jobId);
      }
      throw err;
    }
    if (cancelled) throw new CancelledError(jobId);

    const canCache =
      !input.bypassCache &&
      input.leftDoc === undefined &&
      input.rightDoc === undefined &&
      input.leftText === undefined &&
      input.rightText === undefined;

    const cacheKey = canCache
      ? buildRulesCacheKey({
          kind: "table-diff",
          rules: DEFAULT_RULES,
          leftHash: leftResolved.sig,
          rightHash: rightResolved.sig,
          extra: [
            input.parseOptions ?? null,
            input.rules ?? null,
            input.leftSheet ?? null,
            input.rightSheet ?? null,
          ],
        })
      : null;

    if (cacheKey) {
      const cached = cache.get<TableDiffResult>(cacheKey);
      if (cached) return cached;
    }

    const handle = manager.runJob(
      {
        kind: "table-diff",
        rulesVersion: RULES_VERSION,
        payload: {
          leftBlob: leftResolved.blob,
          rightBlob: rightResolved.blob,
          leftText: input.leftText,
          rightText: input.rightText,
          leftDoc: input.leftDoc,
          rightDoc: input.rightDoc,
          leftPath: input.leftPath ?? leftResolved.name ?? input.leftKey,
          rightPath: input.rightPath ?? rightResolved.name ?? input.rightKey,
          parseOptions: input.parseOptions,
          rules: input.rules,
          leftSheet: input.leftSheet,
          rightSheet: input.rightSheet,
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
      if (cacheKey && !result.degraded) {
        cache.set(cacheKey, result, { kind: "table-diff" });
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

export interface ReportJobInput {
  source: ReportJobSource;
  format: ReportFormat;
  options?: Partial<ReportOptions>;
  sessionKey?: string;
  manager?: JobManager;
  inline?: boolean;
}

/**
 * Generate and render a report inside the worker-backed job system (#25).
 */
export function startReportJob(input: ReportJobInput): JobHandle<ReportJobResult> {
  const manager = input.manager ?? getJobManager();
  return manager.runJob(
    {
      kind: "report",
      rulesVersion: RULES_VERSION,
      payload: {
        source: input.source,
        format: input.format,
        options: input.options,
      },
    },
    {
      sessionKey: input.sessionKey,
      inline: input.inline,
    }
  );
}

export { isCancelledError, makeResolvedHandle };
