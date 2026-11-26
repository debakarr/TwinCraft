/**
 * Read-only `SnapshotProvider` (`FileSystemProvider`) allowing any folder
 * snapshot (`.dvgsnap` / `.jsonl.gz`) to be compared as a normal side in
 * Folder Compare (issue #24).
 *
 * Supports two URL forms:
 * 1. Compound backing path (just like archives):
 *      `snapshot+browser://<rootId>/backup.dvgsnap!`
 *      `snapshot+browser://<rootId>/backup.dvgsnap!/src/index.ts`
 * 2. Direct mounted snapshot path (in-memory / tests / session mounts):
 *      `snapshot://<mountId>`
 *      `snapshot://<mountId>/src/index.ts`
 *
 * Contract:
 * - `list()` and `stat()` serve metadata directly from the validated manifest.
 * - `read()` throws `FsError("ENOTSUP", "Content not stored in snapshot.")`
 *   for files/symlinks (`ENOENT` for missing, `EISDIR` for directories).
 * - Advertises `capabilities = new Set(["list", "stat"])` so all write/copy/
 *   delete/sync UI controls disable automatically for snapshot sides.
 *
 * Pure, worker-safe: zero React, DOM, or Electron dependencies.
 */
import { checkAborted, FsError } from "@/lib/fs/errors";
import { fsRegistry, parseFsPath } from "@/lib/fs/registry";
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
} from "@/lib/fs/types";
import {
  SnapshotError,
  type SnapshotEntry,
  type SnapshotHeader,
  type SnapshotLimits,
} from "./format";
import {
  openSnapshot,
  openSnapshotFromPath,
  type SnapshotByteSource,
  type SnapshotReader,
} from "./reader";

const SNAPSHOT_CAPABILITIES: ReadonlySet<FsCapability> = new Set(["list", "stat"]);
const MAX_CACHED_SNAPSHOTS = 16;

interface SnapshotTreeNode {
  name: string;
  relPath: string;
  kind: "file" | "dir" | "symlink";
  entry?: SnapshotEntry;
  children?: Map<string, SnapshotTreeNode>;
}

interface LoadedSnapshotTree {
  header: SnapshotHeader;
  root: SnapshotTreeNode;
  entryCount: number;
  cacheStamp?: string;
}

export interface ParsedSnapshotPath {
  mode: "compound" | "mounted";
  /** For compound paths: backing snapshot file `FsPath`. For mounted: mount ID. */
  target: string;
  /** Canonical root `FsPath` for this snapshot. */
  snapshotRoot: FsPath;
  /** Normalized relative entry path inside snapshot (`""` for root). */
  entryPath: string;
}

/** True when `path` uses a `snapshot://` or `snapshot+<backing>://` scheme. */
export function isSnapshotPath(path: string | undefined | null): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  const idx = path.indexOf("://");
  if (idx <= 0) return false;
  const scheme = path.slice(0, idx).toLowerCase();
  return scheme === "snapshot" || scheme.startsWith("snapshot+");
}

/**
 * Build the canonical compound root `FsPath` for a snapshot file stored on any
 * provider, e.g. `snapshot+browser://f1/backup.dvgsnap!`.
 */
export function buildSnapshotRootPath(backingFilePath: FsPath): FsPath {
  const { providerId, inner } = parseFsPath(backingFilePath);
  return `snapshot+${providerId}://${inner}!`;
}

/** Parse a `snapshot://...` or `snapshot+<provider>://...!` `FsPath`. */
export function parseSnapshotPath(path: FsPath): ParsedSnapshotPath {
  const { providerId, inner } = parseFsPath(path);
  if (providerId === "snapshot") {
    const slash = inner.indexOf("/");
    const mountId = slash >= 0 ? inner.slice(0, slash) : inner;
    const entryPath = slash >= 0 ? inner.slice(slash + 1).replace(/^\/+|\/+$/g, "") : "";
    if (!mountId) {
      throw new FsError("ENOENT", `Invalid snapshot path "${path}" (missing snapshot ID).`, {
        path,
      });
    }
    return {
      mode: "mounted",
      target: mountId,
      snapshotRoot: `snapshot://${mountId}`,
      entryPath,
    };
  }

  if (providerId.startsWith("snapshot+")) {
    const backingScheme = providerId.slice("snapshot+".length);
    if (!backingScheme) {
      throw new FsError("ENOENT", `Invalid compound snapshot scheme in "${path}".`, { path });
    }
    const bang = inner.endsWith("!") ? inner.length - 1 : inner.lastIndexOf("!/");
    if (bang <= 0) {
      throw new FsError("ENOENT", `Snapshot path is missing "!" root delimiter: "${path}".`, {
        path,
      });
    }
    const backingInner = inner.slice(0, bang);
    const entryPath = inner.slice(bang + 1).replace(/^\/+|\/+$/g, "");
    return {
      mode: "compound",
      target: `${backingScheme}://${backingInner}`,
      snapshotRoot: `${providerId}://${backingInner}!`,
      entryPath,
    };
  }

  throw new FsError("ENOENT", `Not a snapshot path: "${path}".`, { path });
}

function childFsPath(snapshotRoot: FsPath, relPath: string): FsPath {
  if (!relPath) return snapshotRoot;
  return `${snapshotRoot}/${relPath}`;
}

async function buildTreeFromReader(
  reader: SnapshotReader,
  signal?: AbortSignal
): Promise<LoadedSnapshotTree> {
  const root: SnapshotTreeNode = {
    name: reader.header.root || "snapshot",
    relPath: "",
    kind: "dir",
    children: new Map(),
  };

  const ensureDir = (relDir: string): SnapshotTreeNode => {
    if (!relDir) return root;
    const parts = relDir.split("/");
    let cur = root;
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (!cur.children) cur.children = new Map();
      let next = cur.children.get(part);
      if (!next) {
        next = { name: part, relPath: prefix, kind: "dir", children: new Map() };
        cur.children.set(part, next);
      }
      cur = next;
    }
    return cur;
  };

  let entryCount = 0;
  for await (const entry of reader.entries(signal)) {
    entryCount++;
    const parts = entry.path.split("/");
    const name = parts[parts.length - 1];
    const parentRel = parts.slice(0, -1).join("/");
    const parent = ensureDir(parentRel);
    if (!parent.children) parent.children = new Map();

    const existing = parent.children.get(name);
    if (entry.kind === "dir") {
      if (existing && existing.kind === "dir") {
        existing.entry = entry;
      } else {
        parent.children.set(name, {
          name,
          relPath: entry.path,
          kind: "dir",
          entry,
          children: existing?.children ?? new Map(),
        });
      }
    } else {
      parent.children.set(name, {
        name,
        relPath: entry.path,
        kind: entry.kind,
        entry,
      });
    }
  }

  return { header: reader.header, root, entryCount };
}

function lookupNode(root: SnapshotTreeNode, entryPath: string): SnapshotTreeNode | undefined {
  if (!entryPath) return root;
  const parts = entryPath.split("/").filter(Boolean);
  let cur: SnapshotTreeNode = root;
  for (const part of parts) {
    if (cur.kind !== "dir" || !cur.children) return undefined;
    const next = cur.children.get(part);
    if (!next) return undefined;
    cur = next;
  }
  return cur;
}

export class SnapshotProvider implements FileSystemProvider {
  readonly id = "snapshot";
  readonly label = "Folder Snapshot";
  readonly scheme = "snapshot";
  readonly capabilities: ReadonlySet<FsCapability> = SNAPSHOT_CAPABILITIES;

  private readonly registry: ProviderRegistry;
  private readonly limits?: Partial<SnapshotLimits>;
  private readonly mounts = new Map<
    string,
    { reader?: SnapshotReader; source?: SnapshotByteSource; loaded?: LoadedSnapshotTree; loading?: Promise<LoadedSnapshotTree> }
  >();
  private readonly compoundCache = new Map<string, LoadedSnapshotTree>();
  private mountCounter = 0;

  constructor(opts?: { registry?: ProviderRegistry; limits?: Partial<SnapshotLimits> }) {
    this.registry = opts?.registry ?? fsRegistry;
    this.limits = opts?.limits;
  }

  /**
   * Mount a `SnapshotReader` or raw byte source directly under `snapshot://<id>`
   * and return its canonical root `FsPath`.
   */
  mount(
    readerOrSource: SnapshotReader | SnapshotByteSource,
    opts?: { id?: string }
  ): FsPath {
    const id = opts?.id ?? `s${++this.mountCounter}`;
    const isReader =
      typeof readerOrSource === "object" &&
      readerOrSource !== null &&
      "header" in readerOrSource &&
      "entries" in readerOrSource;
    this.mounts.set(
      id,
      isReader
        ? { reader: readerOrSource as SnapshotReader }
        : { source: readerOrSource as SnapshotByteSource }
    );
    return `snapshot://${id}`;
  }

  /** Unmount a previously mounted snapshot ID. */
  unmount(id: string): boolean {
    return this.mounts.delete(id);
  }

  /** True when a `snapshot://` or `snapshot+<backing>://` path is currently resolvable. */
  isAlive(path: FsPath): boolean {
    try {
      const parsed = parseSnapshotPath(path);
      if (parsed.mode === "mounted") {
        return this.mounts.has(parsed.target);
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Invalidate cached parsed tree for a backing compound path (or all if omitted). */
  invalidate(backingPath?: FsPath): void {
    if (!backingPath) {
      this.compoundCache.clear();
      return;
    }
    this.compoundCache.delete(backingPath);
  }

  /** Return already-loaded header synchronously (for UI badges/columns without re-awaiting). */
  getCachedHeader(path: FsPath): SnapshotHeader | undefined {
    try {
      const parsed = parseSnapshotPath(path);
      if (parsed.mode === "mounted") {
        const rec = this.mounts.get(parsed.target);
        return rec?.loaded?.header ?? rec?.reader?.header;
      }
      return this.compoundCache.get(parsed.target)?.header;
    } catch {
      return undefined;
    }
  }

  /** Load (if needed) and return the validated `SnapshotHeader` for `path`. */
  async getHeader(path: FsPath, signal?: AbortSignal): Promise<SnapshotHeader> {
    const parsed = parseSnapshotPath(path);
    const tree = await this.loadTree(parsed, signal);
    return tree.header;
  }

  resetForTests(): void {
    this.mounts.clear();
    this.compoundCache.clear();
    this.mountCounter = 0;
  }

  private async loadTree(parsed: ParsedSnapshotPath, signal?: AbortSignal): Promise<LoadedSnapshotTree> {
    checkAborted(signal, parsed.snapshotRoot);

    if (parsed.mode === "mounted") {
      const rec = this.mounts.get(parsed.target);
      if (!rec) {
        throw new FsError("ENOENT", `Mounted snapshot "${parsed.target}" was not found.`, {
          path: parsed.snapshotRoot,
        });
      }
      if (rec.loaded) return rec.loaded;
      if (rec.loading) return rec.loading;
      rec.loading = (async () => {
        const reader =
          rec.reader ?? (await openSnapshot(rec.source!, { limits: this.limits, signal }));
        rec.reader = reader;
        const tree = await buildTreeFromReader(reader, signal);
        rec.loaded = tree;
        return tree;
      })().finally(() => {
        rec.loading = undefined;
      });
      return rec.loading;
    }

    // Compound path: check backing file stat stamp for cache invalidation
    const backingPath = parsed.target;
    let stamp = "";
    try {
      const { provider, path: canonicalBacking } = this.registry.resolve(backingPath);
      const st = await provider.stat(canonicalBacking, { followSymlinks: true, signal });
      stamp = `${st.size}:${st.mtimeMs}`;
    } catch (err) {
      if (err instanceof FsError) throw err;
      throw new FsError("ENOENT", `Snapshot file "${backingPath}" could not be accessed.`, {
        path: parsed.snapshotRoot,
        cause: err,
      });
    }

    const cached = this.compoundCache.get(backingPath);
    if (cached && cached.cacheStamp === stamp) {
      return cached;
    }

    try {
      const reader = await openSnapshotFromPath(backingPath, {
        registry: this.registry,
        limits: this.limits,
        signal,
      });
      const tree = await buildTreeFromReader(reader, signal);
      tree.cacheStamp = stamp;

      if (this.compoundCache.size >= MAX_CACHED_SNAPSHOTS) {
        const oldest = this.compoundCache.keys().next().value;
        if (oldest !== undefined) this.compoundCache.delete(oldest);
      }
      this.compoundCache.set(backingPath, tree);
      return tree;
    } catch (err) {
      if (err instanceof FsError) throw err;
      if (err instanceof SnapshotError) {
        if (err.code === "CANCELED") {
          throw new FsError("ECANCELED", err.message, { path: parsed.snapshotRoot, cause: err });
        }
        throw new FsError("EIO", err.message, { path: parsed.snapshotRoot, cause: err });
      }
      throw new FsError("EIO", err instanceof Error ? err.message : String(err), {
        path: parsed.snapshotRoot,
        cause: err,
      });
    }
  }

  async stat(path: FsPath, opts?: StatOptions): Promise<FsStat> {
    checkAborted(opts?.signal, path);
    const parsed = parseSnapshotPath(path);
    const tree = await this.loadTree(parsed, opts?.signal);
    const node = lookupNode(tree.root, parsed.entryPath);
    if (!node) {
      throw new FsError("ENOENT", `Snapshot entry "${parsed.entryPath}" was not found.`, { path });
    }
    const e = node.entry;
    const captureMs = Date.parse(tree.header.createdAt) || 0;
    return {
      path: childFsPath(parsed.snapshotRoot, node.relPath),
      name: node.name,
      kind: node.kind,
      size: node.kind === "dir" ? 0 : (e?.size ?? 0),
      mtimeMs: e?.mtimeMs ?? captureMs,
      ...(e?.mode !== undefined ? { mode: e.mode } : {}),
      ...(e?.uid !== undefined ? { uid: e.uid } : {}),
      ...(e?.gid !== undefined ? { gid: e.gid } : {}),
      ...(e?.attrs !== undefined ? { attrs: e.attrs } : {}),
      ...(e?.linkTarget !== undefined ? { linkTarget: e.linkTarget } : {}),
      ...(e?.crc32 !== undefined ? { crc32: e.crc32 } : {}),
      readable: true,
      writable: false,
    };
  }

  async list(path: FsPath, opts?: ListOptions): Promise<FsDirEntry[]> {
    checkAborted(opts?.signal, path);
    const parsed = parseSnapshotPath(path);
    const tree = await this.loadTree(parsed, opts?.signal);
    const node = lookupNode(tree.root, parsed.entryPath);
    if (!node) {
      throw new FsError("ENOENT", `Snapshot folder "${parsed.entryPath}" was not found.`, { path });
    }
    if (node.kind !== "dir") {
      throw new FsError("ENOTDIR", `Snapshot entry "${parsed.entryPath}" is not a directory.`, {
        path,
      });
    }

    const out: FsDirEntry[] = [];
    if (node.children) {
      for (const child of node.children.values()) {
        const e = child.entry;
        out.push({
          name: child.name,
          path: childFsPath(parsed.snapshotRoot, child.relPath),
          kind: child.kind,
          ...(child.kind === "file" ? { size: e?.size ?? 0 } : {}),
          ...(e?.mtimeMs !== undefined ? { mtimeMs: e.mtimeMs } : {}),
          ...(e?.mode !== undefined ? { mode: e.mode } : {}),
          ...(e?.uid !== undefined ? { uid: e.uid } : {}),
          ...(e?.gid !== undefined ? { gid: e.gid } : {}),
          ...(e?.attrs !== undefined ? { attrs: e.attrs } : {}),
          ...(e?.linkTarget !== undefined ? { linkTarget: e.linkTarget } : {}),
          ...(e?.crc32 !== undefined ? { crc32: e.crc32 } : {}),
        });
      }
    }
    return out;
  }

  async read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    checkAborted(opts?.signal, path);
    const parsed = parseSnapshotPath(path);
    const tree = await this.loadTree(parsed, opts?.signal);
    const node = lookupNode(tree.root, parsed.entryPath);
    if (!node) {
      throw new FsError("ENOENT", `Snapshot entry "${parsed.entryPath}" was not found.`, { path });
    }
    if (node.kind === "dir") {
      throw new FsError("EISDIR", `"${node.name}" is a directory.`, { path });
    }
    throw new FsError("ENOTSUP", "Content not stored in snapshot.", { path });
  }
}

/** Shared singleton `SnapshotProvider` registered in `fsRegistry`. */
export const snapshotFsProvider = new SnapshotProvider();

/** Register `snapshotFsProvider` (or a custom instance) into `registry`. */
export function registerSnapshotProvider(
  registry: ProviderRegistry = fsRegistry,
  provider: SnapshotProvider = registry === fsRegistry
    ? snapshotFsProvider
    : new SnapshotProvider({ registry })
): SnapshotProvider {
  registry.register(provider);
  return provider;
}
