import { parseGitIgnore, isIgnored, type GitIgnoreMatcher } from "./gitignore";
import { DEFAULT_RULES, mergeRules } from "./compare/rules";
import {
  DEFAULT_COMPARE_CONCURRENCY,
  FolderCriteriaCache,
  aggregateFolderChildren,
  buildEntrySideInfo,
  combineVerdict,
  compareContentFromProviders,
  defaultFolderCriteriaCache,
  evaluateQuickTest,
  folderStatusFrom,
  hashFolderCriteria,
  makeErrorOutcome,
  recordLeafStat,
  resolveAlignedPairs,
  resolveFolderCriteria,
  shouldRunContentTest,
  walkProviderSide,
  type AlignedPair,
  type PairCompareOutcome,
  type WalkedEntry,
} from "./folder";
import {
  copyBetweenProviders,
  FsError,
  fsRegistry,
  isPathWritable,
  joinFsPath,
  parentFsPath,
  readStreamText,
  type FileSystemProvider,
  type FsPath,
  type ProviderRegistry,
} from "./fs";
import { passesFolderFilters, resolveFolderContentMode } from "./folderScanCore";
import { WritePermissionDeniedError } from "./permissions";
import { assertSessionUnlocked } from "./sessions/lock";
import { buildSyncPlan, executeSyncPlan, type SyncAction as PlanSyncAction, type SyncPreset } from "./sync";
import type {
  FolderCompareOptions,
  FolderCompareResult,
  FolderEntry,
  FolderStats,
} from "@/types";

export { resolveFolderContentMode };

export const defaultFolderOptions: FolderCompareOptions = {
  compare_contents: true,
  content: "binary",
  include_hidden: false,
  include_subfolders: true,
  file_filter: "",
  exclude_filter: "",
  respect_case: false,
  respect_gitignore: true,
};

async function buildMatchersFromProvider(
  provider: FileSystemProvider,
  gitIgnores: Array<{ baseDir: string; path: FsPath }>,
  signal?: AbortSignal
): Promise<GitIgnoreMatcher[]> {
  if (gitIgnores.length === 0) return [];
  const sorted = [...gitIgnores].sort(
    (a, b) =>
      (a.baseDir === "" ? 0 : a.baseDir.split("/").length) -
      (b.baseDir === "" ? 0 : b.baseDir.split("/").length)
  );
  const out: GitIgnoreMatcher[] = [];
  for (const item of sorted) {
    try {
      const text = await readStreamText(await provider.read(item.path, { signal }), { signal });
      const m = parseGitIgnore(text, item.baseDir);
      if (m.patterns.length > 0) out.push(m);
    } catch {
      // Unreadable .gitignore contributes no patterns.
    }
  }
  return out;
}

/** Run `fn` over `items` with at most `limit` in flight, preserving order. */
async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

type FileStatus = FolderEntry["status"];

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

async function compareFileStatus(
  relPath: string,
  leftProvider: FileSystemProvider,
  rightProvider: FileSystemProvider,
  l: WalkedEntry | undefined,
  r: WalkedEntry | undefined,
  opts: FolderCompareOptions,
  rulesHash: string,
  cache: FolderCriteriaCache | undefined,
  bypassCache: boolean,
  signal?: AbortSignal
): Promise<PairCompareOutcome> {
  if (l?.error) return makeErrorOutcome(l.error.code, l.error.message);
  if (r?.error) return makeErrorOutcome(r.error.code, r.error.message);

  if (l && !r) {
    return {
      status: "left_only",
      detail: {
        method: "none",
        quick: { result: "different", reasons: ["present on left side only"] },
      },
    };
  }
  if (!l && r) {
    return {
      status: "right_only",
      detail: {
        method: "none",
        quick: { result: "different", reasons: ["present on right side only"] },
      },
    };
  }
  if (!l || !r) throw new Error("unreachable");

  const criteria = resolveFolderCriteria(opts);
  const leftInfo = walkedToSideInfo(l);
  const rightInfo = walkedToSideInfo(r);
  const quick = evaluateQuickTest(leftInfo, rightInfo, criteria);

  if (!shouldRunContentTest(quick, criteria)) {
    const verdict = combineVerdict(quick, undefined, criteria);
    return { status: verdict.status, detail: verdict.detail };
  }

  // Metadata-only providers (e.g. SnapshotProvider) lack `"read"`: compare via
  // stored CRC-32 when available, otherwise fall back cleanly to quick metadata.
  const leftReadable = leftProvider.capabilities.has("read");
  const rightReadable = rightProvider.capabilities.has("read");
  let effectiveCriteria = criteria;
  if (!leftReadable || !rightReadable) {
    const canCompareCrc =
      (leftReadable || leftInfo.crc32 !== undefined) &&
      (rightReadable || rightInfo.crc32 !== undefined);
    if (canCompareCrc) {
      effectiveCriteria = { ...criteria, content: "crc32" };
    } else {
      const verdict = combineVerdict(quick, undefined, criteria);
      return {
        status: verdict.status,
        detail: {
          ...verdict.detail,
          verdictSummary: verdict.detail.verdictSummary ?? "metadata only (snapshot has no file content)",
        },
      };
    }
  }

  const verdictKey = cache
    ? FolderCriteriaCache.verdictKey({
        leftProviderId: leftProvider.id,
        leftPath: l.path,
        leftSize: l.size,
        leftMtimeMs: l.mtimeMs,
        rightProviderId: rightProvider.id,
        rightPath: r.path,
        rightSize: r.size,
        rightMtimeMs: r.mtimeMs,
        method: criteria.content,
        rulesHash,
      })
    : null;

  if (!bypassCache && cache && verdictKey) {
    const cached = cache.getVerdict(verdictKey);
    if (cached && cached.detail) {
      return {
        status: cached.status,
        detail: cached.detail,
        ...(cached.leftCrc32 !== undefined ? { leftCrc32: cached.leftCrc32 } : {}),
        ...(cached.rightCrc32 !== undefined ? { rightCrc32: cached.rightCrc32 } : {}),
        ...(cached.leftVersion !== undefined ? { leftVersion: cached.leftVersion } : {}),
        ...(cached.rightVersion !== undefined ? { rightVersion: cached.rightVersion } : {}),
        ...(cached.conversionFallback ? { conversionFallback: cached.conversionFallback } : {}),
      };
    }
  }

  const content = await compareContentFromProviders({
    leftProvider,
    rightProvider,
    leftFsPath: l.path,
    rightFsPath: r.path,
    leftRelPath: l.relPath || relPath,
    rightRelPath: r.relPath || relPath,
    leftInfo,
    rightInfo,
    criteria: effectiveCriteria,
    rulesOverride: opts.rules,
    cache,
    bypassCache,
    signal,
  });

  const verdict = combineVerdict(quick, content, effectiveCriteria);
  const outcome: PairCompareOutcome = {
    status: verdict.status,
    detail: verdict.detail,
    ...(content.leftCrc32 !== undefined ? { leftCrc32: content.leftCrc32 } : {}),
    ...(content.rightCrc32 !== undefined ? { rightCrc32: content.rightCrc32 } : {}),
    ...(content.leftVersion !== undefined ? { leftVersion: content.leftVersion } : {}),
    ...(content.rightVersion !== undefined ? { rightVersion: content.rightVersion } : {}),
    ...(content.conversionFallback ? { conversionFallback: content.conversionFallback } : {}),
  };

  if (cache && verdictKey && outcome.status !== "error") {
    cache.setVerdict(verdictKey, outcome);
  }
  return outcome;
}

export async function compareFolders(
  leftKey: FsPath,
  rightKey: FsPath,
  options: FolderCompareOptions = defaultFolderOptions,
  ctx?: {
    registry?: ProviderRegistry;
    signal?: AbortSignal;
    cache?: FolderCriteriaCache;
    bypassCache?: boolean;
  }
): Promise<FolderCompareResult> {
  const registry = ctx?.registry ?? fsRegistry;
  const signal = ctx?.signal;
  const cache = ctx?.cache ?? defaultFolderCriteriaCache;
  const bypassCache = ctx?.bypassCache ?? false;
  const criteria = resolveFolderCriteria(options);
  const mergedRules = mergeRules(DEFAULT_RULES, options.rules);
  const rulesHash = hashFolderCriteria(criteria, mergedRules);

  const leftResolved = registry.resolve(leftKey);
  const rightResolved = registry.resolve(rightKey);

  const [leftTree, rightTree] = await Promise.all([
    walkProviderSide({
      provider: leftResolved.provider,
      rootPath: leftResolved.path,
      options,
      criteria,
      passesFilter: passesFolderFilters,
      signal,
    }),
    walkProviderSide({
      provider: rightResolved.provider,
      rootPath: rightResolved.path,
      options,
      criteria,
      passesFilter: passesFolderFilters,
      signal,
    }),
  ]);

  const caseSensitive = criteria.quick.caseSensitiveNames;
  const norm = (p: string) => (caseSensitive ? p : p.toLowerCase());

  const leftDirNorms = new Set<string>();
  const rightDirNorms = new Set<string>();
  const dirDisplayByNorm = new Map<string, string>();
  for (const d of leftTree.dirs) {
    const n = norm(d);
    leftDirNorms.add(n);
    dirDisplayByNorm.set(n, d);
  }
  for (const d of rightTree.dirs) {
    const n = norm(d);
    rightDirNorms.add(n);
    if (!dirDisplayByNorm.has(n)) dirDisplayByNorm.set(n, d);
  }

  const respectGitIgnore = options.respect_gitignore !== false;
  const [leftMatchers, rightMatchers] = respectGitIgnore
    ? await Promise.all([
        buildMatchersFromProvider(leftTree.provider, leftTree.gitIgnores, signal),
        buildMatchersFromProvider(rightTree.provider, rightTree.gitIgnores, signal),
      ])
    : [[], []];

  const isPathIgnored = (displayPath: string, isDir: boolean): boolean =>
    isIgnored(displayPath, isDir, leftMatchers) ||
    isIgnored(displayPath, isDir, rightMatchers);

  type Node = {
    name: string;
    children: Map<string, Node>;
    entry?: FolderEntry;
    onLeft?: boolean;
    onRight?: boolean;
  };
  const root: Node = { name: "", children: new Map() };

  const ensureNode = (relPath: string): Node => {
    const parts = relPath.split("/");
    let node = root;
    for (const part of parts) {
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, children: new Map() };
        node.children.set(part, child);
      }
      node = child;
    }
    return node;
  };

  // Preserve empty directories when no filename include filter restricts to specific files.
  if (options.include_subfolders !== false && !options.file_filter) {
    for (const [n, displayDir] of dirDisplayByNorm) {
      const node = ensureNode(displayDir);
      if (leftDirNorms.has(n)) node.onLeft = true;
      if (rightDirNorms.has(n)) node.onRight = true;
    }
  }

  const stats: FolderStats = {
    equal: 0,
    different: 0,
    left_only: 0,
    right_only: 0,
    folders_compared: 0,
  };

  const pairs = resolveAlignedPairs(
    leftTree.files,
    rightTree.files,
    options.alignmentOverrides,
    caseSensitive
  );

  const concurrency = criteria.concurrency ?? DEFAULT_COMPARE_CONCURRENCY;
  const outcomes = await mapConcurrent(pairs, concurrency, (pair) =>
    compareFileStatus(
      pair.displayPath,
      leftTree.provider,
      rightTree.provider,
      pair.left,
      pair.right,
      options,
      rulesHash,
      cache,
      bypassCache,
      signal
    )
  );
  pairs.forEach((pair, i) => recordFile(pair, outcomes[i]));

  function recordFile(
    pair: AlignedPair<WalkedEntry>,
    outcome: PairCompareOutcome
  ) {
    const { left: l, right: r, displayPath, alignment } = pair;
    const { status, detail, leftCrc32, rightCrc32, leftVersion, rightVersion, conversionFallback } =
      outcome;
    recordLeafStat(stats, status);

    const parts = displayPath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const anc = ensureNode(parts.slice(0, i).join("/"));
      if (l) anc.onLeft = true;
      if (r) anc.onRight = true;
    }
    const node = ensureNode(displayPath);

    const leftSide = l
      ? buildEntrySideInfo({
          size: l.size,
          mtimeMs: l.mtimeMs,
          kind: l.kind,
          mode: l.mode,
          uid: l.uid,
          gid: l.gid,
          attrs: l.attrs,
          linkTarget: l.linkTarget,
          crc32: leftCrc32,
          version: leftVersion,
        })
      : undefined;
    const rightSide = r
      ? buildEntrySideInfo({
          size: r.size,
          mtimeMs: r.mtimeMs,
          kind: r.kind,
          mode: r.mode,
          uid: r.uid,
          gid: r.gid,
          attrs: r.attrs,
          linkTarget: r.linkTarget,
          crc32: rightCrc32,
          version: rightVersion,
        })
      : undefined;

    node.entry = {
      name: parts[parts.length - 1],
      relative_path: displayPath,
      is_directory: false,
      status,
      left_size: l ? l.size : null,
      right_size: r ? r.size : null,
      left_modified: l ? (l.mtimeMs ?? null) : null,
      right_modified: r ? (r.mtimeMs ?? null) : null,
      ...(leftSide ? { left: leftSide } : {}),
      ...(rightSide ? { right: rightSide } : {}),
      ...(detail ? { detail } : {}),
      children: [],
      is_ignored: isPathIgnored(displayPath, false),
      ...(conversionFallback ? { conversion_fallback: conversionFallback } : {}),
      ...(alignment
        ? {
            left_path: l?.relPath,
            right_path: r?.relPath,
            alignment,
          }
        : {}),
    };
  }

  const buildTree = (node: Node, prefix: string): FolderEntry[] => {
    const entries: FolderEntry[] = [];
    for (const child of node.children.values()) {
      if (child.entry) {
        entries.push(child.entry);
      } else {
        const fullPath = prefix ? `${prefix}/${child.name}` : child.name;
        const children = buildTree(child, fullPath);
        const ignored = isPathIgnored(fullPath, true);
        const agg = aggregateFolderChildren(children);
        entries.push({
          name: child.name,
          relative_path: fullPath,
          is_directory: true,
          status: folderStatusFrom(
            agg,
            Boolean(child.onLeft),
            Boolean(child.onRight),
            children.length > 0
          ),
          left_size: null,
          right_size: null,
          left_modified: null,
          right_modified: null,
          rollup: agg.rollup,
          children,
          is_ignored: ignored,
        });
        stats.folders_compared++;
      }
    }
    entries.sort((a, b) =>
      a.is_directory !== b.is_directory ? (a.is_directory ? -1 : 1) : a.name.localeCompare(b.name)
    );
    return entries;
  };

  const entries = buildTree(root, "");
  return { entries, stats };
}

export function canWrite(
  leftKey: FsPath,
  rightKey: FsPath,
  registry: ProviderRegistry = fsRegistry
): boolean {
  return isPathWritable(leftKey, registry) && isPathWritable(rightKey, registry);
}

/**
 * Resolve a comparison-relative path to the existing casing on `provider` so a
 * copy overwrites `"README.md"` instead of creating a sibling `"Readme.md"`,
 * and a delete/read locates its target on case-sensitive backends.
 */
async function resolveActualRelPath(
  provider: FileSystemProvider,
  rootPath: FsPath,
  comparePath: string,
  signal?: AbortSignal
): Promise<string> {
  const parts = comparePath.split("/").filter(Boolean);
  const resolved: string[] = [];
  let curDir = rootPath;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    let matched: string | undefined;
    try {
      const entries = await provider.list(curDir, { signal });
      const exact = entries.find((e) => e.name === part);
      if (exact) {
        matched = exact.name;
      } else {
        const lower = part.toLowerCase();
        const ci = entries.find((e) => e.name.toLowerCase() === lower);
        if (ci) matched = ci.name;
      }
    } catch {
      // Directory does not exist yet (e.g. creating new nested parents): keep remaining parts.
      resolved.push(...parts.slice(i));
      return resolved.join("/");
    }
    if (!matched) {
      resolved.push(...parts.slice(i));
      return resolved.join("/");
    }
    resolved.push(matched);
    curDir = joinFsPath(curDir, matched);
  }
  return resolved.join("/");
}

function unwrapPermissionError(err: unknown): never {
  if (err instanceof FsError && err.cause instanceof WritePermissionDeniedError) {
    throw err.cause;
  }
  throw err;
}

async function deleteOnSide(
  key: FsPath,
  comparePath: string,
  registry: ProviderRegistry,
  signal?: AbortSignal
): Promise<void> {
  const { provider, path: rootPath } = registry.resolve(key);
  if (!provider.remove || !provider.capabilities.has("remove")) {
    throw new Error("Writing not supported for this folder — use Browse (Chromium) to pick it");
  }
  const actualRel = await resolveActualRelPath(provider, rootPath, comparePath, signal);
  const targetPath = joinFsPath(rootPath, actualRel);
  try {
    await provider.remove(targetPath, { recursive: true, signal });
  } catch (err) {
    unwrapPermissionError(err);
  }
}

export async function deleteEntry(
  side: "left" | "right",
  leftKey: FsPath,
  rightKey: FsPath,
  relPath: string,
  opts?: { locked?: boolean; registry?: ProviderRegistry; signal?: AbortSignal }
): Promise<void> {
  assertSessionUnlocked(opts?.locked);
  const registry = opts?.registry ?? fsRegistry;
  await deleteOnSide(side === "left" ? leftKey : rightKey, relPath, registry, opts?.signal);
}

export async function copyToSide(
  direction: "left-to-right" | "right-to-left",
  leftKey: FsPath,
  rightKey: FsPath,
  relPath: string,
  opts?: {
    locked?: boolean;
    registry?: ProviderRegistry;
    signal?: AbortSignal;
    /** Optional destination relative path when copying an aligned pair with different names/paths. */
    destRelPath?: string;
  }
): Promise<void> {
  assertSessionUnlocked(opts?.locked);
  const registry = opts?.registry ?? fsRegistry;
  const signal = opts?.signal;
  const srcRootKey = direction === "left-to-right" ? leftKey : rightKey;
  const dstRootKey = direction === "left-to-right" ? rightKey : leftKey;

  const { provider: srcProvider, path: srcRoot } = registry.resolve(srcRootKey);
  const { provider: dstProvider, path: dstRoot } = registry.resolve(dstRootKey);

  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new Error("Writing not supported for this folder — use Browse (Chromium) to pick it");
  }

  const srcRel = await resolveActualRelPath(srcProvider, srcRoot, relPath, signal);
  const srcFilePath = joinFsPath(srcRoot, srcRel);
  // Confirm source file exists before creating destination parents.
  try {
    const srcStat = await srcProvider.stat(srcFilePath, { signal });
    if (srcStat.kind !== "file") {
      throw new Error(`"${relPath}" not found on source side`);
    }
  } catch (err) {
    if (err instanceof FsError && err.code === "ENOENT") {
      throw new Error(`"${relPath}" not found on source side`);
    }
    throw err;
  }

  const dstRel = await resolveActualRelPath(dstProvider, dstRoot, opts?.destRelPath ?? relPath, signal);
  const dstFilePath = joinFsPath(dstRoot, dstRel);
  const dstParent = parentFsPath(dstFilePath);

  try {
    if (dstParent !== dstRoot && dstProvider.mkdir) {
      await dstProvider.mkdir(dstParent, { recursive: true, signal });
    }
    await copyBetweenProviders(srcProvider, srcFilePath, dstProvider, dstFilePath, { signal });
  } catch (err) {
    unwrapPermissionError(err);
  }
}

export interface SyncOutcome {
  copied: number;
  deleted: number;
  skipped_conflicts: number;
  errors: string[];
}

export type SyncDirection = "left-to-right" | "right-to-left" | "mirror";

type SyncAction = "copyLR" | "copyRL" | "deleteR" | "skip" | "conflict";

function syncActionFor(status: FileStatus, direction: SyncDirection): SyncAction {
  if (status === "equal" || status === "error" || status === "unknown" || status === "link") {
    return "skip";
  }
  switch (direction) {
    case "left-to-right":
      if (status === "right_only" || status === "right_newer") return "conflict";
      return "copyLR";
    case "right-to-left":
      if (status === "left_only" || status === "left_newer") return "conflict";
      return "copyRL";
    case "mirror":
      return status === "right_only" ? "deleteR" : "copyLR";
  }
}

function syncFiles(result: FolderCompareResult): FolderEntry[] {
  const files: FolderEntry[] = [];
  const walk = (entries: FolderEntry[]) => {
    for (const e of entries) {
      if (!e.is_directory) files.push(e);
      walk(e.children);
    }
  };
  walk(result.entries);
  return files;
}

export interface SyncPlan {
  copy: number;
  delete: number;
  conflicts: number;
}

/** What `syncFolders` would do, without touching disk — for confirmation prompts. */
export function planSync(result: FolderCompareResult, direction: SyncDirection): SyncPlan {
  const plan: SyncPlan = { copy: 0, delete: 0, conflicts: 0 };
  for (const e of syncFiles(result)) {
    const a = syncActionFor(e.status, direction);
    if (a === "copyLR" || a === "copyRL") plan.copy++;
    else if (a === "deleteR") plan.delete++;
    else if (a === "conflict") plan.conflicts++;
  }
  return plan;
}

/**
 * Compatibility wrapper migrated onto the #22 sync plan executor (which delegates
 * all filesystem mutations to the #20 operation layer).
 */
export async function syncFolders(
  result: FolderCompareResult,
  leftKey: FsPath,
  rightKey: FsPath,
  direction: SyncDirection,
  opts?: { locked?: boolean; registry?: ProviderRegistry; signal?: AbortSignal }
): Promise<SyncOutcome> {
  assertSessionUnlocked(opts?.locked);
  const preset: SyncPreset =
    direction === "mirror"
      ? "mirror-right"
      : direction === "left-to-right"
        ? "update-right"
        : "update-left";

  const overrides = new Map<string, PlanSyncAction>();
  if (direction === "left-to-right" || direction === "right-to-left") {
    const copyAction: PlanSyncAction = direction === "left-to-right" ? "copy-lr" : "copy-rl";
    for (const entry of syncFiles(result)) {
      if (entry.status === "different") {
        overrides.set(entry.relative_path, copyAction);
      }
    }
  }

  const plan = buildSyncPlan(result, preset, overrides, { syncEmptyDirs: false });
  const exec = await executeSyncPlan(plan, leftKey, rightKey, {
    locked: opts?.locked,
    registry: opts?.registry,
    signal: opts?.signal,
    confirmPreviewed: true,
    verifyDiskFreshness: false,
    verify: false,
    toTrash: true,
    fallbackPermanentDeleteWhenTrashUnsupported: true,
    confirmPermanentDelete: true,
  });

  return {
    copied: exec.executed.copied,
    deleted: exec.executed.deleted,
    skipped_conflicts: exec.unresolvedConflicts.length,
    errors: exec.failedItems.map(
      (f) => `${f.item.path}: ${f.error?.message ?? "Sync failed"}`
    ),
  };
}
