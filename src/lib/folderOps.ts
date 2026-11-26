import { parseGitIgnore, isIgnored, type GitIgnoreMatcher } from "./gitignore";
import { contentEqual, getGrammar } from "./compare";
import { extractDocumentBytes } from "./convert/registry";
import { resolveFormat, rulesFor } from "./formats";
import {
  copyBetweenProviders,
  DEFAULT_CHUNK_BYTES,
  FsError,
  fsRegistry,
  isPathWritable,
  joinFsPath,
  parentFsPath,
  readStreamBytes,
  readStreamText,
  streamsEqual,
  type FileSystemProvider,
  type FsDirEntry,
  type FsPath,
  type ProviderRegistry,
} from "./fs";
import {
  FORMAT_SAMPLE_BYTES,
  MTIME_SKEW_MS,
  passesFolderFilters,
  resolveFolderContentMode,
} from "./folderScanCore";
import { WritePermissionDeniedError } from "./permissions";
import { assertSessionUnlocked } from "./sessions/lock";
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

/** Read size for streaming content comparison — bounds memory per file pair. */
const COMPARE_CHUNK_BYTES = DEFAULT_CHUNK_BYTES;
/** File pairs compared concurrently. */
const COMPARE_CONCURRENCY = 8;

interface ScannedFile {
  relPath: string;
  path: FsPath;
  size: number;
  mtimeMs: number;
}

interface WalkedTree {
  provider: FileSystemProvider;
  rootPath: FsPath;
  files: Map<string, ScannedFile>;
  dirs: Set<string>;
  gitIgnores: Array<{ baseDir: string; path: FsPath }>;
}

/**
 * Recursively walk a directory through its `FileSystemProvider` using only
 * `stat`/`list`, collecting files, empty directories, and `.gitignore` paths.
 */
async function walkProviderDir(
  rootKey: FsPath,
  options: FolderCompareOptions,
  registry: ProviderRegistry,
  signal?: AbortSignal
): Promise<WalkedTree> {
  const { provider, path: rootPath } = registry.resolve(rootKey);
  const rootStat = await provider.stat(rootPath, { followSymlinks: true, signal });
  if (rootStat.kind !== "dir") {
    throw new Error(`"${rootStat.name}" is a file, not a folder`);
  }

  const files = new Map<string, ScannedFile>();
  const dirs = new Set<string>();
  const gitIgnores: Array<{ baseDir: string; path: FsPath }> = [];
  const respectGitIgnore = options.respect_gitignore !== false;
  const includeSubfolders = options.include_subfolders !== false;

  const visit = async (dirPath: FsPath, relPrefix: string, isHiddenBranch: boolean): Promise<void> => {
    const entries: FsDirEntry[] = await provider.list(dirPath, { signal });
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const entryHidden = isHiddenBranch || entry.name.startsWith(".");

      if (entry.kind === "dir") {
        if (includeSubfolders) {
          if (!entryHidden || options.include_hidden) {
            // Track directory even when empty so empty folders are preserved.
            if (!options.exclude_filter || passesFolderFilters(rel, { ...options, file_filter: "" })) {
              dirs.add(rel);
            }
            await visit(entry.path, rel, entryHidden);
          } else if (respectGitIgnore) {
            // Hidden dirs excluded from comparison do not contribute .gitignore
            // rules unless needed; skip descending to match previous behavior.
          }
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
        files.set(rel, { relPath: rel, path: entry.path, size, mtimeMs });
      }
    }
  };

  await visit(rootPath, "", false);
  return { provider, rootPath, files, dirs, gitIgnores };
}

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
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

type FileStatus = FolderEntry["status"];

interface FileCompareOutcome {
  status: FileStatus;
  conversionFallback?: string;
}

async function compareFileStatus(
  relPath: string,
  leftProvider: FileSystemProvider,
  rightProvider: FileSystemProvider,
  l: ScannedFile | undefined,
  r: ScannedFile | undefined,
  opts: FolderCompareOptions,
  signal?: AbortSignal
): Promise<FileCompareOutcome> {
  if (l && !r) return { status: "left_only" };
  if (!l && r) return { status: "right_only" };
  if (!l || !r) throw new Error("unreachable");

  const mode = resolveFolderContentMode(opts);

  if (mode === "rules") {
    const sampleProvider = l.size > 0 ? leftProvider : rightProvider;
    const samplePath = l.size > 0 ? l.path : r.path;
    const sampleBytes = await readStreamBytes(
      await sampleProvider.read(samplePath, { offset: 0, length: FORMAT_SAMPLE_BYTES, signal }),
      { maxBytes: FORMAT_SAMPLE_BYTES, signal }
    );
    const format = resolveFormat({ path: relPath, sample: sampleBytes });
    if (format.view === "hex" || format.view === "picture") {
      if (l.size !== r.size) return { status: "different" };
      const [ls, rs] = await Promise.all([
        leftProvider.read(l.path, { signal }),
        rightProvider.read(r.path, { signal }),
      ]);
      return {
        status: (await streamsEqual(ls, rs, { chunkSize: COMPARE_CHUNK_BYTES, signal }))
          ? "equal"
          : "different",
      };
    }
    const effectiveRules = rulesFor(format, opts.rules ? { rules: opts.rules } : undefined);
    const grammar = format.grammarId ? getGrammar(format.grammarId) : undefined;
    const [la, ra] = await Promise.all([
      leftProvider.read(l.path, { signal }).then((s) => readStreamBytes(s, { signal })),
      rightProvider.read(r.path, { signal }).then((s) => readStreamBytes(s, { signal })),
    ]);

    if (format.conversion?.kind === "builtin" && format.conversion.id) {
      try {
        const [leftEx, rightEx] = await Promise.all([
          extractDocumentBytes(la, l.path, {
            extractorId: format.conversion.id,
            size: l.size,
            mtimeMs: l.mtimeMs,
            signal,
          }),
          extractDocumentBytes(ra, r.path, {
            extractorId: format.conversion.id,
            size: r.size,
            mtimeMs: r.mtimeMs,
            signal,
          }),
        ]);
        const eq = contentEqual(
          { bytes: la, text: leftEx.text },
          { bytes: ra, text: rightEx.text },
          effectiveRules,
          grammar
        );
        return { status: eq ? "equal" : "different" };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        let binEq = la.byteLength === ra.byteLength;
        if (binEq) {
          for (let i = 0; i < la.byteLength; i++) {
            if (la[i] !== ra[i]) {
              binEq = false;
              break;
            }
          }
        }
        return {
          status: binEq ? "equal" : "different",
          conversionFallback: `Text extraction failed (${reason}); fell back to binary comparison.`,
        };
      }
    }

    return {
      status: contentEqual({ bytes: la }, { bytes: ra }, effectiveRules, grammar)
        ? "equal"
        : "different",
    };
  }

  if (l.size !== r.size) return { status: "different" };

  if (mode === "binary") {
    const [ls, rs] = await Promise.all([
      leftProvider.read(l.path, { signal }),
      rightProvider.read(r.path, { signal }),
    ]);
    return {
      status: (await streamsEqual(ls, rs, { chunkSize: COMPARE_CHUNK_BYTES, signal }))
        ? "equal"
        : "different",
    };
  }

  const lm = l.mtimeMs ?? 0;
  const rm = r.mtimeMs ?? 0;
  if (Math.abs(lm - rm) < MTIME_SKEW_MS) return { status: "equal" };
  return { status: lm > rm ? "left_newer" : "right_newer" };
}

interface Agg {
  hasLeft: boolean;
  hasRight: boolean;
  allEqual: boolean;
}

function aggregate(children: FolderEntry[]): Agg {
  let hasLeft = false;
  let hasRight = false;
  let allEqual = true;
  for (const c of children) {
    if (c.status !== "right_only" && c.status !== "folder_right_only") hasLeft = true;
    if (c.status !== "left_only" && c.status !== "folder_left_only") hasRight = true;
    if (c.status !== "equal" && c.status !== "folder_equal") allEqual = false;
  }
  return { hasLeft, hasRight, allEqual };
}

function folderStatusFrom(agg: Agg, onLeft: boolean, onRight: boolean, hasChildren: boolean): FileStatus {
  if (!hasChildren) {
    if (onLeft && onRight) return "folder_equal";
    if (onLeft) return "folder_left_only";
    if (onRight) return "folder_right_only";
    return "folder_equal";
  }
  if (agg.allEqual && onLeft === onRight) return "folder_equal";
  if (!agg.hasLeft && !onLeft) return "folder_right_only";
  if (!agg.hasRight && !onRight) return "folder_left_only";
  if (agg.allEqual) return "folder_equal";
  return "folder_different";
}

export async function compareFolders(
  leftKey: FsPath,
  rightKey: FsPath,
  options: FolderCompareOptions = defaultFolderOptions,
  ctx?: { registry?: ProviderRegistry; signal?: AbortSignal }
): Promise<FolderCompareResult> {
  const registry = ctx?.registry ?? fsRegistry;
  const signal = ctx?.signal;

  const [leftTree, rightTree] = await Promise.all([
    walkProviderDir(leftKey, options, registry, signal),
    walkProviderDir(rightKey, options, registry, signal),
  ]);

  const norm = (p: string) => (options.respect_case ? p : p.toLowerCase());

  const leftByNorm = new Map<string, ScannedFile>();
  for (const [k, f] of leftTree.files) leftByNorm.set(norm(k), f);
  const rightByNorm = new Map<string, ScannedFile>();
  for (const [k, f] of rightTree.files) rightByNorm.set(norm(k), f);
  const displayByNorm = new Map<string, string>();
  for (const k of leftTree.files.keys()) displayByNorm.set(norm(k), k);
  for (const k of rightTree.files.keys()) if (!displayByNorm.has(norm(k))) displayByNorm.set(norm(k), k);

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

  const pairs: Array<[string, ScannedFile | undefined, ScannedFile | undefined]> = [];
  for (const [key, l] of leftByNorm) pairs.push([key, l, rightByNorm.get(key)]);
  for (const [key, r] of rightByNorm) if (!leftByNorm.has(key)) pairs.push([key, undefined, r]);
  const statuses = await mapConcurrent(pairs, COMPARE_CONCURRENCY, ([key, l, r]) =>
    compareFileStatus(
      displayByNorm.get(key) ?? key,
      leftTree.provider,
      rightTree.provider,
      l,
      r,
      options,
      signal
    )
  );
  pairs.forEach(([key, l, r], i) => recordFile(key, l, r, statuses[i]));

  function recordFile(
    key: string,
    l: ScannedFile | undefined,
    r: ScannedFile | undefined,
    outcome: FileCompareOutcome
  ) {
    const { status, conversionFallback } = outcome;
    switch (status) {
      case "equal":
        stats.equal++;
        break;
      case "different":
      case "left_newer":
      case "right_newer":
        stats.different++;
        break;
      case "left_only":
        stats.left_only++;
        break;
      case "right_only":
        stats.right_only++;
        break;
    }
    const displayPath = displayByNorm.get(key)!;
    const parts = displayPath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const anc = ensureNode(parts.slice(0, i).join("/"));
      if (l) anc.onLeft = true;
      if (r) anc.onRight = true;
    }
    const node = ensureNode(displayPath);
    node.entry = {
      name: parts[parts.length - 1],
      relative_path: displayPath,
      is_directory: false,
      status,
      left_size: l ? l.size : null,
      right_size: r ? r.size : null,
      left_modified: l ? (l.mtimeMs ?? null) : null,
      right_modified: r ? (r.mtimeMs ?? null) : null,
      children: [],
      is_ignored: isPathIgnored(displayPath, false),
      ...(conversionFallback ? { conversion_fallback: conversionFallback } : {}),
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
        entries.push({
          name: child.name,
          relative_path: fullPath,
          is_directory: true,
          status: folderStatusFrom(
            aggregate(children),
            Boolean(child.onLeft),
            Boolean(child.onRight),
            children.length > 0
          ),
          left_size: null,
          right_size: null,
          left_modified: null,
          right_modified: null,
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
  opts?: { locked?: boolean; registry?: ProviderRegistry; signal?: AbortSignal }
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

  const dstRel = await resolveActualRelPath(dstProvider, dstRoot, relPath, signal);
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
  if (status === "equal") return "skip";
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

export async function syncFolders(
  result: FolderCompareResult,
  leftKey: FsPath,
  rightKey: FsPath,
  direction: SyncDirection,
  opts?: { locked?: boolean; registry?: ProviderRegistry; signal?: AbortSignal }
): Promise<SyncOutcome> {
  assertSessionUnlocked(opts?.locked);
  const registry = opts?.registry ?? fsRegistry;
  const signal = opts?.signal;
  const outcome: SyncOutcome = {
    copied: 0,
    deleted: 0,
    skipped_conflicts: 0,
    errors: [],
  };

  for (const entry of syncFiles(result)) {
    const action = syncActionFor(entry.status, direction);
    try {
      if (action === "copyLR") {
        await copyToSide("left-to-right", leftKey, rightKey, entry.relative_path, { registry, signal });
        outcome.copied++;
      } else if (action === "copyRL") {
        await copyToSide("right-to-left", leftKey, rightKey, entry.relative_path, { registry, signal });
        outcome.copied++;
      } else if (action === "deleteR") {
        await deleteOnSide(rightKey, entry.relative_path, registry, signal);
        outcome.deleted++;
      } else if (action === "conflict") {
        outcome.skipped_conflicts++;
      }
    } catch (e) {
      outcome.errors.push(`${entry.relative_path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return outcome;
}
