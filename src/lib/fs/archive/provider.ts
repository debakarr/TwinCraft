/**
 * `ArchiveProvider` (`FileSystemProvider`) implementation and scheme-level
 * dispatcher for `fsRegistry` (issue #16).
 *
 * Supports:
 * - Direct bound providers via `createArchiveProvider(archivePath, opts)`
 * - Automatic compound-URL resolution through `fsRegistry` for `zip`, `tar`,
 *   `tar.gz`, `tgz`, and `gz` schemes (including nested archives such as
 *   `zip+zip+browser://<root>/outer.zip!/inner.zip!/file.txt`).
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { checkAborted, FsError } from "../errors";
import { fsRegistry, joinFsPath } from "../registry";
import type {
  FileSystemProvider,
  FsCapability,
  FsDirEntry,
  FsPath,
  FsStat,
  ListOptions,
  ProviderRegistry,
  ReadOptions,
  StatOptions,
} from "../types";
import { createProviderByteSource } from "./byteSource";
import { GzipArchiveReader } from "./gzipReader";
import {
  archiveNestingDepth,
  buildArchiveRootPath,
  detectArchiveFormatFromPath,
  detectArchiveFormatFromSample,
  parseArchivePath,
  resolveArchiveSymlinkTarget,
} from "./paths";
import { TarArchiveReader } from "./tarReader";
import {
  ArchiveError,
  DEFAULT_ARCHIVE_LIMITS,
  mergeArchiveLimits,
  type ArchiveEntry,
  type ArchiveOpenOptions,
  type ArchiveProvider,
  type ArchiveReader,
  type ArchiveWarning,
  type SupportedArchiveFormat,
} from "./types";
import { ZipArchiveReader } from "./zipReader";

const MAX_SYMLINK_HOPS = 16;
const MAX_CACHED_ARCHIVES = 32;

const READONLY_CAPS: ReadonlySet<FsCapability> = new Set(["read", "list", "stat"]);
const READONLY_RANDOM_ACCESS_CAPS: ReadonlySet<FsCapability> = new Set([
  "read",
  "list",
  "stat",
  "random-access",
]);

interface TreeNode {
  name: string;
  /** Relative path inside archive (`""` for root). */
  relPath: string;
  kind: "file" | "dir" | "symlink";
  entry?: ArchiveEntry;
  children?: Map<string, TreeNode>;
}

/**
 * Open an `ArchiveReader` for an archive file stored on any `FileSystemProvider`.
 * Detects format from explicit hint, filename extension, or leading magic bytes,
 * and returns clear errors for unsupported formats (`.tar.bz2`, `.tar.xz`, `.7z`, `.rar`).
 */
export async function openArchiveReader(
  archivePath: FsPath,
  opts?: ArchiveOpenOptions & {
    format?: SupportedArchiveFormat;
    registry?: ProviderRegistry;
  }
): Promise<ArchiveReader> {
  const registry = opts?.registry ?? fsRegistry;
  const signal = opts?.signal;
  checkAborted(signal, archivePath);

  const limits = mergeArchiveLimits(opts?.limits);
  const depth = archiveNestingDepth(archivePath);
  if (depth >= limits.maxNestingDepth) {
    throw new ArchiveError(
      "NESTING_LIMIT",
      `Archive nesting depth exceeds maximum limit (${limits.maxNestingDepth}).`,
      { path: archivePath }
    );
  }

  const { provider, path: canonicalPath } = registry.resolve(archivePath);
  const byteSource = await createProviderByteSource(provider, canonicalPath, signal);

  let format: SupportedArchiveFormat | undefined = opts?.format;
  if (!format) {
    const sampleLen = Math.min(byteSource.size, 512);
    const sample = sampleLen > 0 ? await byteSource.readRange(0, sampleLen, signal) : new Uint8Array(0);
    const detected =
      detectArchiveFormatFromSample(sample, canonicalPath) ??
      detectArchiveFormatFromPath(canonicalPath);
    if (!detected) {
      throw new ArchiveError(
        "UNSUPPORTED_FORMAT",
        `Unrecognized archive format for "${canonicalPath}".`,
        { path: canonicalPath }
      );
    }
    if (!detected.supported) {
      throw new ArchiveError(
        "UNSUPPORTED_FORMAT",
        detected.unsupportedReason ?? `Archive format "${detected.format}" is not supported.`,
        { path: canonicalPath }
      );
    }
    format = detected.format as SupportedArchiveFormat;
  }

  switch (format) {
    case "zip":
      return new ZipArchiveReader(byteSource, opts);
    case "tar":
      return new TarArchiveReader(byteSource, { ...opts, gzipped: false });
    case "tar.gz":
      return new TarArchiveReader(byteSource, { ...opts, gzipped: true });
    case "gz":
      return new GzipArchiveReader(byteSource, opts);
  }
}

/**
 * Bound read-only `ArchiveProvider` backed by a single `ArchiveReader`.
 *
 * Implements the full read-only `FileSystemProvider` contract (passes
 * `runProviderConformanceSuite`), synthesizing implicit parent directories and
 * enforcing symlink root confinement.
 */
export class BoundArchiveProvider implements ArchiveProvider {
  readonly id: string;
  readonly label: string;
  readonly scheme: string;
  readonly archivePath: FsPath;
  readonly format: SupportedArchiveFormat;
  readonly rootPath: FsPath;
  readonly capabilities: ReadonlySet<FsCapability>;

  private readonly reader: ArchiveReader;
  private readonly archiveMtimeMs: number;
  private treeRoot: TreeNode | null = null;
  private initPromise: Promise<TreeNode> | null = null;

  constructor(opts: {
    archivePath: FsPath;
    format: SupportedArchiveFormat;
    reader: ArchiveReader;
    archiveMtimeMs?: number;
  }) {
    this.archivePath = opts.archivePath;
    this.format = opts.format;
    this.reader = opts.reader;
    this.archiveMtimeMs = opts.archiveMtimeMs ?? 0;
    this.id = opts.format;
    this.scheme = opts.format;
    this.label = `${opts.format.toUpperCase()} Archive`;
    this.rootPath = buildArchiveRootPath(opts.format, opts.archivePath);
    this.capabilities =
      opts.format === "zip" || opts.format === "tar"
        ? READONLY_RANDOM_ACCESS_CAPS
        : READONLY_CAPS;
  }

  getWarnings(): readonly ArchiveWarning[] {
    return this.reader.warnings ?? [];
  }

  private async ensureTree(signal?: AbortSignal): Promise<TreeNode> {
    checkAborted(signal, this.archivePath);
    if (this.treeRoot) return this.treeRoot;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const entries = await this.reader.list();
        const root: TreeNode = {
          name: this.archiveName(),
          relPath: "",
          kind: "dir",
          children: new Map(),
        };

        const ensureDir = (segments: string[]): TreeNode => {
          let cur = root;
          const acc: string[] = [];
          for (const seg of segments) {
            acc.push(seg);
            if (!cur.children) cur.children = new Map();
            let next = cur.children.get(seg);
            if (!next) {
              next = {
                name: seg,
                relPath: acc.join("/"),
                kind: "dir",
                children: new Map(),
              };
              cur.children.set(seg, next);
            } else if (next.kind !== "dir") {
              // Preserve existing non-dir node rather than overwriting it.
              return next;
            }
            cur = next;
          }
          return cur;
        };

        for (const entry of entries) {
          const parts = entry.path.split("/").filter(Boolean);
          if (parts.length === 0) continue;
          const name = parts[parts.length - 1];
          const parentDir = ensureDir(parts.slice(0, -1));
          if (parentDir.kind !== "dir") continue;
          if (!parentDir.children) parentDir.children = new Map();

          const existing = parentDir.children.get(name);
          if (existing) {
            // Upgrade synthetic parent dir with explicit archive metadata if present
            if (existing.kind === "dir" && entry.kind === "dir" && !existing.entry) {
              existing.entry = entry;
            }
            continue;
          }

          parentDir.children.set(name, {
            name,
            relPath: entry.path,
            kind: entry.kind,
            entry,
            ...(entry.kind === "dir" ? { children: new Map() } : {}),
          });
        }

        this.treeRoot = root;
        return root;
      })().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private archiveName(): string {
    const clean = this.archivePath.replace(/\\/g, "/");
    const slash = clean.lastIndexOf("/");
    return slash >= 0 ? clean.slice(slash + 1) : clean;
  }

  private extractEntryRelPath(path: FsPath): string {
    const parsed = parseArchivePath(path);
    if (parsed.archivePath !== this.archivePath) {
      throw new FsError(
        "ENOENT",
        `Path "${path}" does not belong to archive "${this.archivePath}".`,
        { path }
      );
    }
    return parsed.entryPath;
  }

  private lookup(
    root: TreeNode,
    relPath: string,
    followTerminal: boolean,
    origPath: FsPath
  ): TreeNode | undefined {
    if (!relPath) return root;
    let queue = relPath.split("/").filter(Boolean);
    let current: TreeNode = root;
    const walked: string[] = [];
    let hops = 0;

    while (queue.length > 0) {
      const part = queue.shift()!;
      if (current.kind !== "dir") {
        throw new FsError("ENOTDIR", `Not a directory while resolving "${origPath}".`, {
          path: origPath,
        });
      }
      const next = current.children?.get(part);
      if (!next) return undefined;

      const isLast = queue.length === 0;
      if (next.kind === "symlink" && (!isLast || followTerminal)) {
        hops++;
        if (hops > MAX_SYMLINK_HOPS) {
          throw new FsError("ELOOP", `Too many symbolic links resolving "${origPath}".`, {
            path: origPath,
          });
        }
        const rawTarget = next.entry?.linkTarget;
        if (!rawTarget) {
          throw new FsError("EACCES", `Symlink "${origPath}" has no readable target.`, {
            path: origPath,
          });
        }
        const resolved = resolveArchiveSymlinkTarget(walked, rawTarget, origPath);
        queue = [...resolved, ...queue];
        current = root;
        walked.length = 0;
        continue;
      }

      current = next;
      walked.push(part);
    }

    return current;
  }

  private toFsPath(relPath: string): FsPath {
    return relPath ? joinFsPath(this.rootPath, relPath) : this.rootPath;
  }

  private toStat(node: TreeNode): FsStat {
    const path = this.toFsPath(node.relPath);
    let linkTarget: FsPath | undefined;
    if (node.kind === "symlink" && node.entry?.linkTarget) {
      try {
        const parentSegs = node.relPath.split("/").slice(0, -1);
        const resolved = resolveArchiveSymlinkTarget(parentSegs, node.entry.linkTarget, path);
        linkTarget = this.toFsPath(resolved.join("/"));
      } catch {
        // Confine: never expose raw target escaping archive root.
        linkTarget = undefined;
      }
    }
    return {
      path,
      name: node.name,
      kind: node.kind,
      size: node.kind === "file" ? (node.entry?.size ?? 0) : 0,
      mtimeMs: node.entry?.mtimeMs ?? this.archiveMtimeMs,
      ...(node.entry?.mode !== undefined ? { mode: node.entry.mode } : {}),
      ...(linkTarget !== undefined ? { linkTarget } : {}),
      readable: true,
      writable: false,
    };
  }

  async getEntryMeta(path: FsPath): Promise<ArchiveEntry | undefined> {
    const rel = this.extractEntryRelPath(path);
    const root = await this.ensureTree();
    const node = this.lookup(root, rel, false, path);
    return node?.entry ? { ...node.entry } : undefined;
  }

  async stat(path: FsPath, opts?: StatOptions): Promise<FsStat> {
    checkAborted(opts?.signal, path);
    const rel = this.extractEntryRelPath(path);
    const root = await this.ensureTree(opts?.signal);
    const node = this.lookup(root, rel, opts?.followSymlinks === true, path);
    if (!node) {
      throw new FsError("ENOENT", `Archive entry not found: "${path}".`, { path });
    }
    return this.toStat(node);
  }

  async list(path: FsPath, opts?: ListOptions): Promise<FsDirEntry[]> {
    checkAborted(opts?.signal, path);
    const rel = this.extractEntryRelPath(path);
    const root = await this.ensureTree(opts?.signal);
    const node = this.lookup(root, rel, true, path);
    if (!node) {
      throw new FsError("ENOENT", `Archive directory not found: "${path}".`, { path });
    }
    if (node.kind !== "dir") {
      throw new FsError("ENOTDIR", `Archive entry is not a directory: "${path}".`, { path });
    }
    const entries: FsDirEntry[] = [];
    for (const child of node.children?.values() ?? []) {
      const st = this.toStat(child);
      entries.push({
        name: child.name,
        path: st.path,
        kind: st.kind,
        ...(st.kind === "file" ? { size: st.size } : {}),
        mtimeMs: st.mtimeMs,
        ...(st.mode !== undefined ? { mode: st.mode } : {}),
        ...(st.linkTarget !== undefined ? { linkTarget: st.linkTarget } : {}),
      });
    }
    return entries;
  }

  async read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    checkAborted(opts?.signal, path);
    const rel = this.extractEntryRelPath(path);
    const root = await this.ensureTree(opts?.signal);
    const node = this.lookup(root, rel, true, path);
    if (!node) {
      throw new FsError("ENOENT", `Archive file not found: "${path}".`, { path });
    }
    if (node.kind === "dir") {
      throw new FsError("EISDIR", `Cannot read archive directory as a file: "${path}".`, { path });
    }
    return this.reader.read(node.relPath, {
      offset: opts?.offset,
      length: opts?.length,
      signal: opts?.signal,
    });
  }

  async close(): Promise<void> {
    await this.reader.close();
  }
}

/** Create a standalone `BoundArchiveProvider` for a single archive file `FsPath`. */
export async function createArchiveProvider(
  archivePath: FsPath,
  opts?: ArchiveOpenOptions & {
    format?: SupportedArchiveFormat;
    registry?: ProviderRegistry;
  }
): Promise<BoundArchiveProvider> {
  const registry = opts?.registry ?? fsRegistry;
  const { provider, path: canonicalPath } = registry.resolve(archivePath);
  const st = await provider.stat(canonicalPath, { followSymlinks: true, signal: opts?.signal });
  const reader = await openArchiveReader(canonicalPath, { ...opts, registry });
  return new BoundArchiveProvider({
    archivePath: canonicalPath,
    format: reader.format as SupportedArchiveFormat,
    reader,
    archiveMtimeMs: st.mtimeMs,
  });
}

// ---------------------------------------------------------------------------
// Scheme-level dispatching provider (registered in `fsRegistry` for zip/tar/tar.gz/tgz/gz)
// ---------------------------------------------------------------------------

interface CachedArchiveEntry {
  provider: BoundArchiveProvider;
  size: number;
  mtimeMs: number;
}

const sharedArchiveCache = new Map<string, CachedArchiveEntry>();

function cacheKeyFor(format: SupportedArchiveFormat, archivePath: FsPath): string {
  return `${format}::${archivePath}`;
}

/**
 * Invalidate cached archive indices (e.g. after `reloadFromDisk` or `updateZipArchive`).
 * Pass no argument to clear all cached archives.
 *
 * Evicted entries are detached from the cache without calling `close()` so
 * concurrent in-flight reads (including nested archives) complete safely and
 * unreferenced instances are reclaimed by GC.
 */
export function invalidateArchiveCache(archivePath?: FsPath): void {
  if (!archivePath) {
    sharedArchiveCache.clear();
    return;
  }
  for (const [k, entry] of [...sharedArchiveCache.entries()]) {
    if (entry.provider.archivePath === archivePath || k.endsWith(`::${archivePath}`)) {
      sharedArchiveCache.delete(k);
    }
  }
}

/**
 * Scheme-level `FileSystemProvider` registered under `"zip"`, `"tar"`,
 * `"tar.gz"`, `"tgz"`, and `"gz"` in `fsRegistry`. Lazily opens and caches
 * `BoundArchiveProvider` instances per backing archive path, supporting
 * arbitrarily nested archives up to `maxNestingDepth`.
 */
export class ArchiveSchemeProvider implements FileSystemProvider {
  readonly id: string;
  readonly scheme: string;
  readonly label: string;
  readonly format: SupportedArchiveFormat;
  readonly capabilities: ReadonlySet<FsCapability>;

  private readonly registry?: ProviderRegistry;
  private readonly openOpts?: ArchiveOpenOptions;

  constructor(
    scheme: "zip" | "tar" | "tar.gz" | "tgz" | "gz",
    opts?: { registry?: ProviderRegistry; openOptions?: ArchiveOpenOptions }
  ) {
    this.id = scheme;
    this.scheme = scheme;
    this.format = scheme === "tgz" ? "tar.gz" : scheme;
    this.label = `${this.format.toUpperCase()} Archive`;
    this.registry = opts?.registry;
    this.openOpts = opts?.openOptions;
    this.capabilities =
      this.format === "zip" || this.format === "tar"
        ? READONLY_RANDOM_ACCESS_CAPS
        : READONLY_CAPS;
  }

  private async resolveBound(
    path: FsPath,
    signal?: AbortSignal
  ): Promise<BoundArchiveProvider> {
    checkAborted(signal, path);
    const maxDepth = this.openOpts?.limits?.maxNestingDepth ?? DEFAULT_ARCHIVE_LIMITS.maxNestingDepth;
    if (archiveNestingDepth(path) > maxDepth) {
      throw new ArchiveError(
        "NESTING_LIMIT",
        `Archive nesting depth exceeds maximum limit (${maxDepth}).`,
        { path }
      );
    }

    const parsed = parseArchivePath(path);
    const registry = this.registry ?? fsRegistry;
    const { provider: backing, path: canonicalBacking } = registry.resolve(parsed.archivePath);
    const st = await backing.stat(canonicalBacking, { followSymlinks: true, signal });

    const key = cacheKeyFor(parsed.format, canonicalBacking);
    const cached = sharedArchiveCache.get(key);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      // Refresh LRU order
      sharedArchiveCache.delete(key);
      sharedArchiveCache.set(key, cached);
      return cached.provider;
    }

    if (cached) {
      sharedArchiveCache.delete(key);
    }

    const reader = await openArchiveReader(canonicalBacking, {
      ...this.openOpts,
      format: parsed.format,
      registry,
      signal,
    });
    const bound = new BoundArchiveProvider({
      archivePath: canonicalBacking,
      format: parsed.format,
      reader,
      archiveMtimeMs: st.mtimeMs,
    });

    while (sharedArchiveCache.size >= MAX_CACHED_ARCHIVES) {
      const oldestKey = sharedArchiveCache.keys().next().value;
      if (oldestKey === undefined) break;
      sharedArchiveCache.delete(oldestKey);
    }
    sharedArchiveCache.set(key, {
      provider: bound,
      size: st.size,
      mtimeMs: st.mtimeMs,
    });

    return bound;
  }

  async stat(path: FsPath, opts?: StatOptions): Promise<FsStat> {
    const bound = await this.resolveBound(path, opts?.signal);
    return bound.stat(path, opts);
  }

  async list(path: FsPath, opts?: ListOptions): Promise<FsDirEntry[]> {
    const bound = await this.resolveBound(path, opts?.signal);
    return bound.list(path, opts);
  }

  async read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    const bound = await this.resolveBound(path, opts?.signal);
    return bound.read(path, opts);
  }

  async getWarnings(path: FsPath, signal?: AbortSignal): Promise<readonly ArchiveWarning[]> {
    const bound = await this.resolveBound(path, signal);
    return bound.getWarnings();
  }

  async getEntryMeta(path: FsPath, signal?: AbortSignal): Promise<ArchiveEntry | undefined> {
    const bound = await this.resolveBound(path, signal);
    return bound.getEntryMeta(path);
  }
}

/** Register the built-in archive scheme providers on `registry`. */
export function registerArchiveProviders(registry: ProviderRegistry = fsRegistry): void {
  for (const scheme of ["zip", "tar", "tar.gz", "tgz", "gz"] as const) {
    registry.register(new ArchiveSchemeProvider(scheme, { registry }));
  }
}
