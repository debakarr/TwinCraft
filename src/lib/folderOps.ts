import { getDirFile, getStoredEntry, removeStoredEntriesForDir, touchStoredEntry } from "./fileStore";
import { ensureWriteAccess, isPermissionError, WritePermissionDeniedError } from "./permissions";
import { buildMatchers, isIgnored } from "./gitignore";
import { contentEqual, getGrammar } from "./compare";
import { resolveFormat, rulesFor } from "./formats";
import type {
  FolderCompareOptions,
  FolderCompareResult,
  FolderContentMode,
  FolderEntry,
  FolderStats,
} from "@/types";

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

export function resolveFolderContentMode(opts: FolderCompareOptions): FolderContentMode {
  if (opts.content === "rules") return "rules";
  if (opts.content === "none") return "none";
  if (!opts.compare_contents) return "none";
  return opts.content ?? "binary";
}

interface DirData {
  name: string;
  files: Map<string, File>;
  handle?: FileSystemDirectoryHandle;
}

function getDirData(key: string): DirData {
  const entry = getStoredEntry(key);
  if (!entry) throw new Error("Not loaded in this session. Use Browse to pick it again.");
  if (entry.kind !== "dir") throw new Error(`"${entry.name}" is a file, not a folder`);
  return { name: entry.name, files: entry.files, handle: entry.handle };
}

function hasHiddenSegment(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg.startsWith("."));
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0001/g, ".*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesAny(relPath: string, filterList: string): boolean {
  const patterns = filterList
    .split(/[;|]/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (patterns.length === 0) return false;
  const name = relPath.split("/").pop() ?? relPath;
  return patterns.some((p) => {
    const re = globToRegExp(p);
    return re.test(relPath) || re.test(name);
  });
}

function passesFilters(relPath: string, opts: FolderCompareOptions): boolean {
  const depth = relPath.split("/").length;
  if (!opts.include_hidden && hasHiddenSegment(relPath)) return false;
  if (!opts.include_subfolders && depth > 1) return false;
  if (opts.exclude_filter && matchesAny(relPath, opts.exclude_filter)) return false;
  if (opts.file_filter && !matchesAny(relPath, opts.file_filter)) return false;
  return true;
}

function filteredMap(files: Map<string, File>, opts: FolderCompareOptions): Map<string, File> {
  const out = new Map<string, File>();
  for (const [rel, file] of files) {
    if (passesFilters(rel, opts)) out.set(rel, file);
  }
  return out;
}

/** Read size for streaming content comparison — bounds memory per file pair. */
const COMPARE_CHUNK_BYTES = 4 * 1024 * 1024;
/** File pairs compared concurrently. */
const COMPARE_CONCURRENCY = 8;

/**
 * Byte-for-byte equality, streamed in chunks with early exit, so multi-GB
 * files never have to fit in memory and the first difference stops the read.
 * Callers have already checked that sizes match.
 */
async function sameContents(l: File, r: File): Promise<boolean> {
  for (let off = 0; off < l.size; off += COMPARE_CHUNK_BYTES) {
    const end = Math.min(off + COMPARE_CHUNK_BYTES, l.size);
    const [a, b] = await Promise.all([
      l.slice(off, end).arrayBuffer(),
      r.slice(off, end).arrayBuffer(),
    ]);
    const va = new Uint8Array(a);
    const vb = new Uint8Array(b);
    for (let i = 0; i < va.length; i++) if (va[i] !== vb[i]) return false;
  }
  return true;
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

const MTIME_SKEW_MS = 2000;
const FORMAT_SAMPLE_BYTES = 8192;

type FileStatus = FolderEntry["status"];

async function compareFileStatus(
  relPath: string,
  l: File | undefined,
  r: File | undefined,
  opts: FolderCompareOptions
): Promise<FileStatus> {
  if (l && !r) return "left_only";
  if (!l && r) return "right_only";
  if (!l || !r) throw new Error("unreachable");

  const mode = resolveFolderContentMode(opts);

  if (mode === "rules") {
    const sampleFile = l.size > 0 ? l : r;
    const sampleBuf = await sampleFile.slice(0, FORMAT_SAMPLE_BYTES).arrayBuffer();
    const format = resolveFormat({ path: relPath, sample: new Uint8Array(sampleBuf) });
    if (format.view === "hex" || format.view === "picture") {
      if (l.size !== r.size) return "different";
      return (await sameContents(l, r)) ? "equal" : "different";
    }
    const effectiveRules = rulesFor(format, opts.rules ? { rules: opts.rules } : undefined);
    const grammar = format.grammarId ? getGrammar(format.grammarId) : undefined;
    const [la, ra] = await Promise.all([l.arrayBuffer(), r.arrayBuffer()]);
    return contentEqual(
      { bytes: new Uint8Array(la) },
      { bytes: new Uint8Array(ra) },
      effectiveRules,
      grammar
    )
      ? "equal"
      : "different";
  }

  if (l.size !== r.size) return "different";

  if (mode === "binary") {
    return (await sameContents(l, r)) ? "equal" : "different";
  }

  const lm = l.lastModified ?? 0;
  const rm = r.lastModified ?? 0;
  if (Math.abs(lm - rm) < MTIME_SKEW_MS) return "equal";
  return lm > rm ? "left_newer" : "right_newer";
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

function folderStatusFrom(agg: Agg): FileStatus {
  if (agg.allEqual) return "folder_equal";
  if (!agg.hasLeft) return "folder_right_only";
  if (!agg.hasRight) return "folder_left_only";
  return "folder_different";
}

export async function compareFolders(
  leftKey: string,
  rightKey: string,
  options: FolderCompareOptions = defaultFolderOptions
): Promise<FolderCompareResult> {
  const leftData = getDirData(leftKey);
  const rightData = getDirData(rightKey);

  const leftFiles = filteredMap(leftData.files, options);
  const rightFiles = filteredMap(rightData.files, options);

  const norm = (p: string) => (options.respect_case ? p : p.toLowerCase());

  const leftByNorm = new Map<string, File>();
  for (const [k, f] of leftFiles) leftByNorm.set(norm(k), f);
  const rightByNorm = new Map<string, File>();
  for (const [k, f] of rightFiles) rightByNorm.set(norm(k), f);
  const displayByNorm = new Map<string, string>();
  for (const k of leftFiles.keys()) displayByNorm.set(norm(k), k);
  for (const k of rightFiles.keys()) if (!displayByNorm.has(norm(k))) displayByNorm.set(norm(k), k);

  // Build gitignore matchers from the *original* file maps so .gitignore is
  // available even when hidden files are excluded from the comparison.
  const respectGitIgnore = options.respect_gitignore !== false;
  const leftMatchers = respectGitIgnore ? await buildMatchers(leftData.files) : [];
  const rightMatchers = respectGitIgnore ? await buildMatchers(rightData.files) : [];

  const isPathIgnored = (displayPath: string, isDir: boolean): boolean =>
    isIgnored(displayPath, isDir, leftMatchers) ||
    isIgnored(displayPath, isDir, rightMatchers);

  type Node = { name: string; children: Map<string, Node>; entry?: FolderEntry };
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

  const stats: FolderStats = {
    equal: 0,
    different: 0,
    left_only: 0,
    right_only: 0,
    folders_compared: 0,
  };

  const pairs: Array<[string, File | undefined, File | undefined]> = [];
  for (const [key, l] of leftByNorm) pairs.push([key, l, rightByNorm.get(key)]);
  for (const [key, r] of rightByNorm) if (!leftByNorm.has(key)) pairs.push([key, undefined, r]);
  const statuses = await mapConcurrent(pairs, COMPARE_CONCURRENCY, ([key, l, r]) =>
    compareFileStatus(displayByNorm.get(key) ?? key, l, r, options)
  );
  pairs.forEach(([key, l, r], i) => recordFile(key, l, r, statuses[i]));

  function recordFile(
    key: string,
    l: File | undefined,
    r: File | undefined,
    status: FileStatus
  ) {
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
    for (let i = 1; i < displayPath.split("/").length; i++) {
      void ensureNode(displayPath.split("/").slice(0, i).join("/"));
    }
    const node = ensureNode(displayPath);
    node.entry = {
      name: displayPath.split("/").pop()!,
      relative_path: displayPath,
      is_directory: false,
      status,
      left_size: l ? l.size : null,
      right_size: r ? r.size : null,
      left_modified: l ? (l.lastModified ?? null) : null,
      right_modified: r ? (r.lastModified ?? null) : null,
      children: [],
      is_ignored: isPathIgnored(displayPath, false),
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
          status: folderStatusFrom(aggregate(children)),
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

export function canWrite(leftKey: string, rightKey: string): boolean {
  const l = getStoredEntry(leftKey);
  const r = getStoredEntry(rightKey);
  return (
    !!l && l.kind === "dir" && !!l.handle && !!r && r.kind === "dir" && !!r.handle
  );
}

/**
 * Map a comparison path (which uses the left side's casing when the compare
 * is case-insensitive) to the name actually present on this side, so a copy
 * overwrites "README.md" instead of creating a sibling "Readme.md", and a
 * delete finds its target on case-sensitive filesystems.
 */
function resolveActualPath(files: Map<string, File>, relPath: string): string {
  if (files.has(relPath)) return relPath;
  const lower = relPath.toLowerCase();
  for (const k of files.keys()) {
    const kl = k.toLowerCase();
    if (kl === lower) return k;
    if (kl.startsWith(lower + "/")) return k.slice(0, relPath.length);
  }
  return relPath;
}

async function resolveParentHandle(
  root: FileSystemDirectoryHandle,
  relPath: string,
  create: boolean
): Promise<FileSystemDirectoryHandle> {
  const parts = relPath.split("/");
  parts.pop();
  let dir = root;
  for (const part of parts) {
    dir = await dir.getDirectoryHandle(part, { create });
  }
  return dir;
}

async function deleteOnSide(key: string, comparePath: string): Promise<void> {
  const data = getDirData(key);
  const relPath = resolveActualPath(data.files, comparePath);
  if (!data.handle)
    throw new Error("Writing not supported for this folder — use Browse (Chromium) to pick it");
  try {
    // Handles picked earlier (or restored after a reload) may only hold
    // read permission — request the upgrade as part of the delete gesture.
    await ensureWriteAccess(data.handle, data.name);
    const parent = await resolveParentHandle(data.handle, relPath, false);
    const name = relPath.split("/").pop()!;
    await parent.removeEntry(name, { recursive: true });
  } catch (e) {
    if (isPermissionError(e)) {
      throw e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(data.name);
    }
    throw e;
  }
  // Remove the entry plus any descendants (deleting a folder), then persist
  // so a reload doesn't resurrect them.
  removeStoredEntriesForDir(key, relPath);
}

export async function deleteEntry(
  side: "left" | "right",
  leftKey: string,
  rightKey: string,
  relPath: string
): Promise<void> {
  await deleteOnSide(side === "left" ? leftKey : rightKey, relPath);
}

async function writeToSide(key: string, comparePath: string, source: File): Promise<void> {
  const data = getDirData(key);
  const relPath = resolveActualPath(data.files, comparePath);
  if (!data.handle)
    throw new Error("Writing not supported for this folder — use Browse (Chromium) to pick it");
  try {
    // Same story as deleteOnSide: the stored handle may be read-only until
    // the user grants write access. Without this, getFileHandle(create)
    // fails with "The request is not allowed ... in the current context".
    await ensureWriteAccess(data.handle, data.name);
    const parent = await resolveParentHandle(data.handle, relPath, true);
    const name = relPath.split("/").pop()!;
    const fh = await parent.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();
    try {
      // Passing the Blob lets the browser stream it; the target is only
      // replaced on close(), so an aborted write leaves it untouched.
      await writable.write(source);
      await writable.close();
    } catch (e) {
      await writable.abort().catch(() => {});
      throw e;
    }
  } catch (e) {
    if (isPermissionError(e)) {
      throw e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(data.name);
    }
    throw e;
  }
  data.files.set(relPath, source);
  touchStoredEntry(key);
}

export async function copyToSide(
  direction: "left-to-right" | "right-to-left",
  leftKey: string,
  rightKey: string,
  relPath: string
): Promise<void> {
  const srcKey = direction === "left-to-right" ? leftKey : rightKey;
  const dstKey = direction === "left-to-right" ? rightKey : leftKey;
  const src = getDirFile(srcKey, relPath);
  if (!src) throw new Error(`"${relPath}" not found on source side`);
  await writeToSide(dstKey, relPath, src);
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
  leftKey: string,
  rightKey: string,
  direction: SyncDirection
): Promise<SyncOutcome> {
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
        await copyToSide("left-to-right", leftKey, rightKey, entry.relative_path);
        outcome.copied++;
      } else if (action === "copyRL") {
        await copyToSide("right-to-left", leftKey, rightKey, entry.relative_path);
        outcome.copied++;
      } else if (action === "deleteR") {
        await deleteOnSide(rightKey, entry.relative_path);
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
