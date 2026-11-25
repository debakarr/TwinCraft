/**
 * Web File System Access API provider (`browser://<rootId>/...`).
 *
 * Wraps `FileSystemDirectoryHandle` and `FileSystemFileHandle` roots behind
 * opaque root IDs persisted in IndexedDB.
 *
 * Key properties:
 * - `list()` iterates `handle.entries()` directly and preserves empty folders.
 * - `read()` streams chunks from `File` via `blobToStream` without eagerly
 *   loading large files into memory.
 * - `write()` upgrades write permission through `ensureWriteAccess`, streams
 *   chunks to `createWritable()`, and calls `abort()` on cancellation or error
 *   so no partial target is left behind.
 * - Gracefully handles minimal mocked handles (e.g. `entries()`-only Playwright
 *   mocks) and persists fallback `File` snapshots when a handle cannot be
 *   structured-cloned into IndexedDB.
 */
import { idbDelete, idbGetAll, idbGetAllKeys, idbGetMeta, idbPut, idbPutMeta, idbStores } from "@/lib/idb";
import { ensureWriteAccess, isPermissionError, WritePermissionDeniedError } from "@/lib/permissions";
import { checkAborted, FsError, toFsError } from "./errors";
import { parseFsPath } from "./registry";
import { blobToStream } from "./streams";
import type {
  FileSystemProvider,
  FsCapability,
  FsDirEntry,
  FsPath,
  FsStat,
  ListOptions,
  MkdirOptions,
  MoveCopyOptions,
  ReadOptions,
  RemoveOptions,
  StatOptions,
  WriteOptions,
} from "./types";

const BROWSER_CAPABILITIES: ReadonlySet<FsCapability> = new Set([
  "read",
  "write",
  "list",
  "stat",
  "mkdir",
  "remove",
  "move",
  "copy",
  "random-access",
]);

const COUNTER_META_KEY = "browser_root_counter";
const MAX_FALLBACK_PERSIST_BYTES = 512 * 1024 * 1024;

interface BrowserRootRecord {
  id: string;
  kind: "file" | "dir";
  name: string;
  fileHandle?: FileSystemFileHandle;
  dirHandle?: FileSystemDirectoryHandle;
  /** Optional fallback snapshot when restored without a cloneable handle. */
  fallbackFile?: File;
  fallbackFiles?: Map<string, File>;
  fallbackEmptyDirs?: Set<string>;
}

interface PersistedBrowserRoot {
  key: string;
  provider: "browser";
  id: string;
  kind: "file" | "dir";
  name: string;
  handle?: FileSystemFileHandle | FileSystemDirectoryHandle;
  file?: File;
  files?: Array<[string, File]>;
  emptyDirs?: string[];
}

interface ReadPermissionHandle {
  queryPermission?: (d: { mode: "read" }) => Promise<string>;
  requestPermission?: (d: { mode: "read" }) => Promise<string>;
}

type HandleWithEntries = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
};

async function collectFallbackSnapshot(
  dir: FileSystemDirectoryHandle,
  prefix: string,
  files: Map<string, File>,
  emptyDirs: Set<string>,
  budget: { bytes: number }
): Promise<boolean> {
  const iter = (dir as HandleWithEntries).entries;
  if (typeof iter !== "function") return false;
  let hadChildren = false;
  for await (const [name, child] of iter.call(dir)) {
    hadChildren = true;
    const rel = prefix ? `${prefix}/${name}` : name;
    if (child.kind === "file") {
      const f = await (child as FileSystemFileHandle).getFile();
      budget.bytes += f.size;
      if (budget.bytes > MAX_FALLBACK_PERSIST_BYTES) return false;
      files.set(rel, f);
    } else if (child.kind === "directory") {
      const ok = await collectFallbackSnapshot(
        child as FileSystemDirectoryHandle,
        rel,
        files,
        emptyDirs,
        budget
      );
      if (!ok) return false;
    }
  }
  if (!hadChildren && prefix) {
    emptyDirs.add(prefix);
  }
  return true;
}

export class BrowserFsProvider implements FileSystemProvider {
  readonly id = "browser";
  readonly label = "Browser Filesystem";
  readonly scheme = "browser";
  readonly capabilities: ReadonlySet<FsCapability> = BROWSER_CAPABILITIES;

  private readonly roots = new Map<string, BrowserRootRecord>();
  private counter = 0;
  private readonly persistInFlight = new Set<string>();
  private readonly persistRerun = new Set<string>();

  /** Register a picked `FileSystemDirectoryHandle` and return its canonical root `FsPath`. */
  registerDirectory(
    handle: FileSystemDirectoryHandle,
    opts?: { id?: string; name?: string; persist?: boolean }
  ): FsPath {
    const name = opts?.name ?? handle.name ?? "folder";
    const id = opts?.id ?? `d${++this.counter}`;
    this.roots.set(id, { id, kind: "dir", name, dirHandle: handle });
    if (opts?.persist !== false) this.schedulePersist(id);
    return `browser://${id}/${name}`;
  }

  /** Register a picked `FileSystemFileHandle` and return its canonical file `FsPath`. */
  registerFile(
    handle: FileSystemFileHandle,
    opts?: { id?: string; name?: string; file?: File; persist?: boolean }
  ): FsPath {
    const name = opts?.name ?? handle.name ?? "file";
    const id = opts?.id ?? `f${++this.counter}`;
    this.roots.set(id, {
      id,
      kind: "file",
      name,
      fileHandle: handle,
      fallbackFile: opts?.file,
    });
    if (opts?.persist !== false) this.schedulePersist(id);
    return `browser://${id}/${name}`;
  }

  /** True when `path` belongs to a currently loaded root in this provider. */
  isAlive(path: FsPath): boolean {
    try {
      const { rootId } = this.parseTarget(path);
      return this.roots.has(rootId);
    } catch {
      return false;
    }
  }

  /** True when the root backing `path` has a live handle capable of writes. */
  isWritable(path: FsPath): boolean {
    try {
      const { rootId } = this.parseTarget(path);
      const root = this.roots.get(rootId);
      return Boolean(root && (root.dirHandle || root.fileHandle));
    } catch {
      return false;
    }
  }

  /** Re-verify read permission / refresh handle-backed root on user Refresh. */
  async reload(path: FsPath): Promise<boolean> {
    const { rootId } = this.parseTarget(path);
    const root = this.roots.get(rootId);
    if (!root) return false;
    const handle = root.kind === "file" ? root.fileHandle : root.dirHandle;
    if (!handle) return false;
    const perm = handle as unknown as ReadPermissionHandle;
    if (typeof perm.queryPermission === "function") {
      try {
        if ((await perm.queryPermission({ mode: "read" })) !== "granted") {
          if ((await perm.requestPermission?.({ mode: "read" })) !== "granted") {
            return false;
          }
        }
      } catch {
        return false;
      }
    }
    if (root.kind === "file" && root.fileHandle) {
      try {
        root.fallbackFile = await root.fileHandle.getFile();
        this.schedulePersist(rootId);
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Restore persisted browser roots from IndexedDB. Best-effort, never throws. */
  async rehydrate(): Promise<void> {
    let records: PersistedBrowserRoot[] | undefined;
    let savedCounter: number | undefined;
    try {
      [records, savedCounter] = await Promise.all([
        idbGetAll<PersistedBrowserRoot>(idbStores.ROOT_STORE),
        idbGetMeta<number>(COUNTER_META_KEY),
      ]);
    } catch {
      return;
    }
    if (typeof savedCounter === "number" && savedCounter > this.counter) {
      this.counter = savedCounter;
    }
    if (!records) return;
    for (const r of records) {
      if (!r || r.provider !== "browser" || typeof r.id !== "string" || this.roots.has(r.id)) {
        continue;
      }
      if (r.kind === "file") {
        this.roots.set(r.id, {
          id: r.id,
          kind: "file",
          name: r.name,
          fileHandle: r.handle as FileSystemFileHandle | undefined,
          fallbackFile: r.file instanceof File ? r.file : undefined,
        });
      } else if (r.kind === "dir") {
        const files = Array.isArray(r.files)
          ? new Map(r.files.filter((pair): pair is [string, File] => Array.isArray(pair) && typeof pair[0] === "string" && pair[1] instanceof File))
          : undefined;
        const emptyDirs = Array.isArray(r.emptyDirs)
          ? new Set(r.emptyDirs.filter((d): d is string => typeof d === "string"))
          : undefined;
        this.roots.set(r.id, {
          id: r.id,
          kind: "dir",
          name: r.name,
          dirHandle: r.handle as FileSystemDirectoryHandle | undefined,
          fallbackFiles: files,
          fallbackEmptyDirs: emptyDirs,
        });
      }
      const m = /^[fd](\d+)$/.exec(r.id);
      if (m) this.counter = Math.max(this.counter, parseInt(m[1], 10));
    }
  }

  /** Drop roots not referenced by any `keepRootIds` from memory and IndexedDB. */
  async prune(keepRootIds: ReadonlySet<string>): Promise<void> {
    for (const id of [...this.roots.keys()]) {
      if (!keepRootIds.has(id)) this.roots.delete(id);
    }
    try {
      const keys = await idbGetAllKeys(idbStores.ROOT_STORE);
      for (const k of keys ?? []) {
        if (typeof k === "string" && k.startsWith("browser:")) {
          const id = k.slice("browser:".length);
          if (!keepRootIds.has(id)) await idbDelete(idbStores.ROOT_STORE, k);
        }
      }
    } catch {
      // Best-effort.
    }
  }

  /** Test-only reset of in-memory root table. */
  resetForTests(): void {
    this.roots.clear();
    this.counter = 0;
    this.persistInFlight.clear();
    this.persistRerun.clear();
  }

  private schedulePersist(id: string): void {
    if (this.persistInFlight.has(id)) {
      this.persistRerun.add(id);
      return;
    }
    this.persistInFlight.add(id);
    void this.persistRoot(id)
      .catch(() => {})
      .finally(() => {
        this.persistInFlight.delete(id);
        if (this.persistRerun.delete(id)) this.schedulePersist(id);
      });
  }

  private async persistRoot(id: string): Promise<void> {
    await idbPutMeta(COUNTER_META_KEY, this.counter);
    const root = this.roots.get(id);
    const key = `browser:${id}`;
    if (!root) {
      await idbDelete(idbStores.ROOT_STORE, key);
      return;
    }

    const baseRecord: PersistedBrowserRoot = {
      key,
      provider: "browser",
      id: root.id,
      kind: root.kind,
      name: root.name,
      handle: root.kind === "file" ? root.fileHandle : root.dirHandle,
    };

    // Fast path: real browser handles are structured-cloneable; no eager blob copy needed.
    if (baseRecord.handle && (await idbPut(idbStores.ROOT_STORE, baseRecord))) {
      return;
    }

    // Fallback when handle cannot be structured-cloned (e.g. Playwright mock handles):
    // persist a bounded File snapshot so page reloads restore cleanly.
    if (root.kind === "file") {
      const file =
        root.fallbackFile ??
        (root.fileHandle ? await root.fileHandle.getFile().catch(() => undefined) : undefined);
      if (!file || file.size > MAX_FALLBACK_PERSIST_BYTES) return;
      root.fallbackFile = file;
      await idbPut(idbStores.ROOT_STORE, {
        key,
        provider: "browser",
        id: root.id,
        kind: "file",
        name: root.name,
        file,
      } satisfies PersistedBrowserRoot);
      return;
    }

    if (root.dirHandle) {
      const files = new Map<string, File>();
      const emptyDirs = new Set<string>();
      const ok = await collectFallbackSnapshot(root.dirHandle, "", files, emptyDirs, { bytes: 0 });
      if (!ok) return;
      await idbPut(idbStores.ROOT_STORE, {
        key,
        provider: "browser",
        id: root.id,
        kind: "dir",
        name: root.name,
        files: [...files.entries()],
        emptyDirs: [...emptyDirs],
      } satisfies PersistedBrowserRoot);
    } else if (root.fallbackFiles) {
      let bytes = 0;
      for (const f of root.fallbackFiles.values()) bytes += f.size;
      if (bytes > MAX_FALLBACK_PERSIST_BYTES) return;
      await idbPut(idbStores.ROOT_STORE, {
        key,
        provider: "browser",
        id: root.id,
        kind: "dir",
        name: root.name,
        files: [...root.fallbackFiles.entries()],
        emptyDirs: root.fallbackEmptyDirs ? [...root.fallbackEmptyDirs] : [],
      } satisfies PersistedBrowserRoot);
    }
  }

  private parseTarget(path: FsPath): { rootId: string; rootName: string; relParts: string[] } {
    const parsed = parseFsPath(path);
    if (parsed.providerId !== this.scheme) {
      throw new FsError("ENOENT", `Path "${path}" does not belong to browser provider.`, { path });
    }
    const parts = parsed.inner.split("/").filter(Boolean);
    if (parts.length === 0) {
      throw new FsError("ENOENT", `Missing browser root ID in "${path}".`, { path });
    }
    const rootId = parts[0];
    const root = this.roots.get(rootId);
    // Support both `browser://<rootId>/<rootName>/sub/file` and `browser://<rootId>/sub/file`.
    let relParts = parts.slice(1);
    if (root && relParts.length > 0 && relParts[0] === root.name) {
      relParts = relParts.slice(1);
    }
    return { rootId, rootName: root?.name ?? parts[1] ?? rootId, relParts };
  }

  private formatEntryPath(root: BrowserRootRecord, relParts: string[]): FsPath {
    return relParts.length > 0
      ? `browser://${root.id}/${root.name}/${relParts.join("/")}`
      : `browser://${root.id}/${root.name}`;
  }

  private getRootOrThrow(rootId: string, path: FsPath): BrowserRootRecord {
    const root = this.roots.get(rootId);
    if (!root) {
      throw new FsError(
        "ENOENT",
        "Not loaded in this session. Use Browse to pick it again.",
        { path }
      );
    }
    return root;
  }

  /**
   * Look up a direct child handle inside `dir`, supporting both full FSAA
   * handles (`getFileHandle`/`getDirectoryHandle`) and minimal `entries()`-only
   * mock handles.
   */
  private async findChildHandle(
    dir: FileSystemDirectoryHandle,
    name: string
  ): Promise<FileSystemHandle | undefined> {
    if (typeof dir.getFileHandle === "function") {
      try {
        return await dir.getFileHandle(name);
      } catch (e) {
        const errName = (e as { name?: string })?.name;
        if (errName !== "NotFoundError" && errName !== "TypeMismatchError") throw e;
      }
    }
    if (typeof dir.getDirectoryHandle === "function") {
      try {
        return await dir.getDirectoryHandle(name);
      } catch (e) {
        const errName = (e as { name?: string })?.name;
        if (errName !== "NotFoundError" && errName !== "TypeMismatchError") throw e;
      }
    }
    const iter = (dir as HandleWithEntries).entries;
    if (typeof iter === "function") {
      for await (const [entryName, child] of iter.call(dir)) {
        if (entryName === name) return child;
      }
    }
    return undefined;
  }

  private async resolveDirHandle(
    rootDir: FileSystemDirectoryHandle,
    parts: string[],
    create: boolean,
    origPath: FsPath
  ): Promise<FileSystemDirectoryHandle> {
    let dir = rootDir;
    for (const part of parts) {
      if (typeof dir.getDirectoryHandle === "function") {
        try {
          dir = await dir.getDirectoryHandle(part, { create });
          continue;
        } catch (err) {
          throw toFsError(err, origPath);
        }
      }
      if (create) {
        throw new FsError("EPERM", `Directory creation is not supported by handle for "${origPath}".`, {
          path: origPath,
        });
      }
      const child = await this.findChildHandle(dir, part);
      if (!child) {
        throw new FsError("ENOENT", `Directory not found: "${origPath}".`, { path: origPath });
      }
      if (child.kind !== "directory") {
        throw new FsError("ENOTDIR", `Not a directory: "${origPath}".`, { path: origPath });
      }
      dir = child as FileSystemDirectoryHandle;
    }
    return dir;
  }

  private async resolveHandle(
    root: BrowserRootRecord,
    relParts: string[],
    origPath: FsPath
  ): Promise<FileSystemHandle> {
    if (root.kind === "file") {
      if (relParts.length > 0) {
        throw new FsError("ENOTDIR", `Not a directory: "${origPath}".`, { path: origPath });
      }
      if (!root.fileHandle) {
        throw new FsError("ENOENT", `File handle unavailable for "${origPath}".`, { path: origPath });
      }
      return root.fileHandle;
    }
    if (!root.dirHandle) {
      throw new FsError("ENOENT", `Directory handle unavailable for "${origPath}".`, {
        path: origPath,
      });
    }
    if (relParts.length === 0) return root.dirHandle;
    const parent = await this.resolveDirHandle(root.dirHandle, relParts.slice(0, -1), false, origPath);
    const child = await this.findChildHandle(parent, relParts[relParts.length - 1]);
    if (!child) {
      throw new FsError("ENOENT", `Entry not found: "${origPath}".`, { path: origPath });
    }
    return child;
  }

  private async ensureRootWrite(root: BrowserRootRecord, origPath: FsPath): Promise<void> {
    const handle = root.kind === "file" ? root.fileHandle : root.dirHandle;
    if (!handle) {
      throw new FsError(
        "EACCES",
        "Writing not supported for this folder — use Browse (Chromium) to pick it",
        { path: origPath }
      );
    }
    try {
      await ensureWriteAccess(handle, root.name);
    } catch (e) {
      if (isPermissionError(e)) {
        const denied =
          e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(root.name);
        throw new FsError("EACCES", denied.message, { path: origPath, cause: denied });
      }
      throw toFsError(e, origPath);
    }
  }

  async stat(path: FsPath, opts?: StatOptions): Promise<FsStat> {
    checkAborted(opts?.signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);

    // Fallback snapshot path (e.g. restored from IDB without a cloneable handle).
    if (root.kind === "file" && !root.fileHandle) {
      if (relParts.length > 0) {
        throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      }
      if (!root.fallbackFile) {
        throw new FsError("ENOENT", `File not available: "${path}".`, { path });
      }
      return {
        path: this.formatEntryPath(root, []),
        name: root.name,
        kind: "file",
        size: root.fallbackFile.size,
        mtimeMs: root.fallbackFile.lastModified ?? 0,
        readable: true,
        writable: false,
      };
    }

    if (root.kind === "dir" && !root.dirHandle) {
      return this.statFallbackDir(root, relParts, path);
    }

    try {
      const handle = await this.resolveHandle(root, relParts, path);
      checkAborted(opts?.signal, path);
      if (handle.kind === "directory") {
        return {
          path: this.formatEntryPath(root, relParts),
          name: relParts.length > 0 ? relParts[relParts.length - 1] : root.name,
          kind: "dir",
          size: 0,
          mtimeMs: 0,
          readable: true,
          writable: true,
        };
      }
      const file = await (handle as FileSystemFileHandle).getFile();
      return {
        path: this.formatEntryPath(root, relParts),
        name: relParts.length > 0 ? relParts[relParts.length - 1] : root.name,
        kind: "file",
        size: file.size,
        mtimeMs: file.lastModified ?? 0,
        readable: true,
        writable: true,
      };
    } catch (err) {
      throw toFsError(err, path);
    }
  }

  private statFallbackDir(root: BrowserRootRecord, relParts: string[], path: FsPath): FsStat {
    const files = root.fallbackFiles ?? new Map<string, File>();
    const emptyDirs = root.fallbackEmptyDirs ?? new Set<string>();
    const rel = relParts.join("/");
    if (!rel) {
      return {
        path: this.formatEntryPath(root, []),
        name: root.name,
        kind: "dir",
        size: 0,
        mtimeMs: 0,
        readable: true,
        writable: false,
      };
    }
    const f = files.get(rel);
    if (f) {
      return {
        path: this.formatEntryPath(root, relParts),
        name: relParts[relParts.length - 1],
        kind: "file",
        size: f.size,
        mtimeMs: f.lastModified ?? 0,
        readable: true,
        writable: false,
      };
    }
    const prefix = `${rel}/`;
    if (emptyDirs.has(rel) || [...files.keys()].some((k) => k.startsWith(prefix))) {
      return {
        path: this.formatEntryPath(root, relParts),
        name: relParts[relParts.length - 1],
        kind: "dir",
        size: 0,
        mtimeMs: 0,
        readable: true,
        writable: false,
      };
    }
    throw new FsError("ENOENT", `Entry not found: "${path}".`, { path });
  }

  async list(path: FsPath, opts?: ListOptions): Promise<FsDirEntry[]> {
    checkAborted(opts?.signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);

    if (root.kind === "file") {
      throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
    }

    if (!root.dirHandle) {
      return this.listFallbackDir(root, relParts, path);
    }

    try {
      const handle = await this.resolveHandle(root, relParts, path);
      if (handle.kind !== "directory") {
        throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      }
      const iter = (handle as HandleWithEntries).entries;
      if (typeof iter !== "function") {
        if (root.fallbackFiles) return this.listFallbackDir(root, relParts, path);
        return [];
      }
      const out: FsDirEntry[] = [];
      for await (const [name, child] of iter.call(handle)) {
        checkAborted(opts?.signal, path);
        const childParts = [...relParts, name];
        const childPath = this.formatEntryPath(root, childParts);
        if (child.kind === "directory") {
          out.push({ name, path: childPath, kind: "dir" });
        } else {
          let size: number | undefined;
          let mtimeMs: number | undefined;
          try {
            const f = await (child as FileSystemFileHandle).getFile();
            size = f.size;
            mtimeMs = f.lastModified ?? 0;
          } catch {
            // Leave metadata undefined if unreadable; stat/read will surface the error.
          }
          out.push({ name, path: childPath, kind: "file", size, mtimeMs });
        }
      }
      return out;
    } catch (err) {
      throw toFsError(err, path);
    }
  }

  private listFallbackDir(root: BrowserRootRecord, relParts: string[], path: FsPath): FsDirEntry[] {
    const files = root.fallbackFiles ?? new Map<string, File>();
    const emptyDirs = root.fallbackEmptyDirs ?? new Set<string>();
    const rel = relParts.join("/");
    if (rel && files.has(rel)) {
      throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
    }
    const prefix = rel ? `${rel}/` : "";
    let foundDir = !rel || emptyDirs.has(rel);
    const seenDirs = new Set<string>();
    const entries: FsDirEntry[] = [];

    for (const [fileRel, f] of files) {
      if (prefix && !fileRel.startsWith(prefix)) continue;
      foundDir = true;
      const tail = fileRel.slice(prefix.length);
      const slash = tail.indexOf("/");
      if (slash === -1) {
        entries.push({
          name: tail,
          path: this.formatEntryPath(root, [...relParts, tail]),
          kind: "file",
          size: f.size,
          mtimeMs: f.lastModified ?? 0,
        });
      } else {
        const sub = tail.slice(0, slash);
        if (!seenDirs.has(sub)) {
          seenDirs.add(sub);
          entries.push({
            name: sub,
            path: this.formatEntryPath(root, [...relParts, sub]),
            kind: "dir",
          });
        }
      }
    }

    for (const dirRel of emptyDirs) {
      if (prefix && !dirRel.startsWith(prefix)) continue;
      const tail = dirRel.slice(prefix.length);
      if (!tail) continue;
      foundDir = true;
      const slash = tail.indexOf("/");
      const sub = slash === -1 ? tail : tail.slice(0, slash);
      if (!seenDirs.has(sub)) {
        seenDirs.add(sub);
        entries.push({
          name: sub,
          path: this.formatEntryPath(root, [...relParts, sub]),
          kind: "dir",
        });
      }
    }

    if (!foundDir) {
      throw new FsError("ENOENT", `Directory not found: "${path}".`, { path });
    }
    return entries;
  }

  /** Zero-copy File access for Blob-backed consumers (e.g. HexCompareView). */
  async getFileBlob(path: FsPath, signal?: AbortSignal): Promise<File> {
    checkAborted(signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);
    if (root.kind === "file" && !root.fileHandle) {
      if (relParts.length > 0) throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      if (!root.fallbackFile) throw new FsError("ENOENT", `File not found: "${path}".`, { path });
      return root.fallbackFile;
    }
    if (root.kind === "dir" && !root.dirHandle) {
      const f = root.fallbackFiles?.get(relParts.join("/"));
      if (!f) throw new FsError("ENOENT", `File not found: "${path}".`, { path });
      return f;
    }
    const handle = await this.resolveHandle(root, relParts, path);
    if (handle.kind === "directory") {
      throw new FsError("EISDIR", `Cannot read directory as file: "${path}".`, { path });
    }
    return (handle as FileSystemFileHandle).getFile();
  }

  async read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    checkAborted(opts?.signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);

    let file: File;
    if (root.kind === "file" && !root.fileHandle) {
      if (relParts.length > 0) {
        throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      }
      if (!root.fallbackFile) {
        throw new FsError("ENOENT", `File not found: "${path}".`, { path });
      }
      file = root.fallbackFile;
    } else if (root.kind === "dir" && !root.dirHandle) {
      const rel = relParts.join("/");
      const f = root.fallbackFiles?.get(rel);
      if (!f) {
        const st = this.statFallbackDir(root, relParts, path);
        if (st.kind === "dir") {
          throw new FsError("EISDIR", `Cannot read directory as file: "${path}".`, { path });
        }
        throw new FsError("ENOENT", `File not found: "${path}".`, { path });
      }
      file = f;
    } else {
      try {
        const handle = await this.resolveHandle(root, relParts, path);
        if (handle.kind === "directory") {
          throw new FsError("EISDIR", `Cannot read directory as file: "${path}".`, { path });
        }
        file = await (handle as FileSystemFileHandle).getFile();
      } catch (err) {
        throw toFsError(err, path);
      }
    }

    return blobToStream(file, {
      offset: opts?.offset,
      length: opts?.length,
      signal: opts?.signal,
      path,
    });
  }

  async write(
    path: FsPath,
    data: ReadableStream<Uint8Array> | Uint8Array,
    opts?: WriteOptions
  ): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);
    await this.ensureRootWrite(root, path);

    let fileHandle: FileSystemFileHandle;
    let createdParent: FileSystemDirectoryHandle | null = null;
    let createdName: string | null = null;
    try {
      if (root.kind === "file") {
        if (relParts.length > 0) {
          throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
        }
        fileHandle = root.fileHandle!;
      } else {
        if (relParts.length === 0) {
          throw new FsError("EISDIR", `Cannot write to directory root "${path}".`, { path });
        }
        const parent = await this.resolveDirHandle(root.dirHandle!, relParts.slice(0, -1), false, path);
        const name = relParts[relParts.length - 1];
        const existing = await this.findChildHandle(parent, name);
        if (existing?.kind === "directory") {
          throw new FsError("EISDIR", `Cannot write to directory "${path}".`, { path });
        }
        fileHandle = existing
          ? (existing as FileSystemFileHandle)
          : await parent.getFileHandle(name, { create: true });
        if (!existing) {
          createdParent = parent;
          createdName = name;
        }
      }
    } catch (err) {
      if (isPermissionError(err)) {
        const denied =
          err instanceof WritePermissionDeniedError ? err : new WritePermissionDeniedError(root.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(err, path);
    }

    const cleanupNewFile = async () => {
      if (createdParent && createdName && typeof createdParent.removeEntry === "function") {
        await createdParent.removeEntry(createdName).catch(() => {});
      }
    };

    let writable: FileSystemWritableFileStream;
    try {
      writable = await fileHandle.createWritable();
    } catch (err) {
      await cleanupNewFile();
      if (isPermissionError(err)) {
        const denied =
          err instanceof WritePermissionDeniedError ? err : new WritePermissionDeniedError(root.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(err, path);
    }

    const signal = opts?.signal;
    try {
      if (data instanceof Uint8Array) {
        checkAborted(signal, path);
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        await writable.write(copy);
      } else {
        const reader = data.getReader();
        let done = false;
        const onAbort = () => {
          void reader.cancel(signal?.reason).catch(() => {});
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          while (true) {
            checkAborted(signal, path);
            const res = await reader.read();
            checkAborted(signal, path);
            if (res.done) {
              done = true;
              break;
            }
            const chunk = res.value;
            const copy = new Uint8Array(chunk.byteLength);
            copy.set(chunk);
            await writable.write(copy);
          }
        } finally {
          signal?.removeEventListener("abort", onAbort);
          if (!done) await reader.cancel().catch(() => {});
          try {
            reader.releaseLock();
          } catch {
            // Ignore.
          }
        }
      }
      checkAborted(signal, path);
      await writable.close();
      if (root.kind === "file") {
        root.fallbackFile = await fileHandle.getFile().catch(() => root.fallbackFile);
        this.schedulePersist(rootId);
      }
    } catch (err) {
      await writable.abort?.().catch(() => {});
      await cleanupNewFile();
      if (signal?.aborted) {
        throw new FsError("ECANCELED", "Write was cancelled.", { path, cause: err });
      }
      if (isPermissionError(err)) {
        const denied =
          err instanceof WritePermissionDeniedError ? err : new WritePermissionDeniedError(root.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(err, path);
    }
  }

  async mkdir(path: FsPath, opts?: MkdirOptions): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);
    if (root.kind !== "dir") {
      throw new FsError("ENOTDIR", `Cannot create directory inside file root "${path}".`, { path });
    }
    await this.ensureRootWrite(root, path);

    if (relParts.length === 0) {
      if (opts?.recursive) return;
      throw new FsError("EEXIST", `Directory already exists: "${path}".`, { path });
    }

    try {
      if (opts?.recursive) {
        await this.resolveDirHandle(root.dirHandle!, relParts, true, path);
        return;
      }
      const parent = await this.resolveDirHandle(root.dirHandle!, relParts.slice(0, -1), false, path);
      const name = relParts[relParts.length - 1];
      const existing = await this.findChildHandle(parent, name);
      if (existing) {
        throw new FsError("EEXIST", `Entry already exists: "${path}".`, { path });
      }
      await parent.getDirectoryHandle(name, { create: true });
    } catch (err) {
      if (isPermissionError(err)) {
        const denied =
          err instanceof WritePermissionDeniedError ? err : new WritePermissionDeniedError(root.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(err, path);
    }
  }

  async remove(path: FsPath, opts?: RemoveOptions): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);
    if (root.kind !== "dir" || relParts.length === 0) {
      throw new FsError("EPERM", `Cannot remove provider root "${path}".`, { path });
    }
    await this.ensureRootWrite(root, path);

    try {
      const parent = await this.resolveDirHandle(root.dirHandle!, relParts.slice(0, -1), false, path);
      const name = relParts[relParts.length - 1];
      await parent.removeEntry(name, { recursive: opts?.recursive ?? false });
    } catch (err) {
      if (isPermissionError(err)) {
        const denied =
          err instanceof WritePermissionDeniedError ? err : new WritePermissionDeniedError(root.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(err, path);
    }
  }

  async copy(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void> {
    checkAborted(opts?.signal, to);
    const srcStat = await this.stat(from, { signal: opts?.signal });
    let dstExists = false;
    try {
      await this.stat(to, { signal: opts?.signal });
      dstExists = true;
    } catch (e) {
      if (!(e instanceof FsError) || e.code !== "ENOENT") throw e;
    }
    if (dstExists && !opts?.overwrite) {
      throw new FsError("EEXIST", `Destination already exists: "${to}".`, { path: to });
    }
    if (srcStat.kind === "dir") {
      await this.mkdir(to, { recursive: true, signal: opts?.signal });
      const children = await this.list(from, { signal: opts?.signal });
      for (const child of children) {
        const childTo = `${to.replace(/\/+$/, "")}/${child.name}`;
        await this.copy(child.path, childTo, opts);
      }
      return;
    }
    const stream = await this.read(from, { signal: opts?.signal });
    await this.write(to, stream, { signal: opts?.signal });
  }

  async move(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void> {
    if (from === to) return;
    await this.copy(from, to, opts);
    await this.remove(from, { recursive: true, signal: opts?.signal });
  }
}
