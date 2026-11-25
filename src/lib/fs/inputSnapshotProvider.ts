/**
 * Read-only snapshot provider (`input://<rootId>/...`) for browsers without
 * File System Access API (`<input type="file">` / `<input webkitdirectory>`).
 *
 * Synthesizes directory listings from relative paths and preserves explicitly
 * reported empty directories when provided. Never exposes write capabilities.
 */
import { idbDelete, idbGetAll, idbGetAllKeys, idbGetMeta, idbPut, idbPutMeta, idbStores } from "@/lib/idb";
import { checkAborted, FsError } from "./errors";
import { parseFsPath } from "./registry";
import { blobToStream } from "./streams";
import type {
  FileSystemProvider,
  FsCapability,
  FsDirEntry,
  FsPath,
  FsStat,
  ListOptions,
  ReadOptions,
  StatOptions,
} from "./types";

const INPUT_CAPABILITIES: ReadonlySet<FsCapability> = new Set(["read", "list", "stat"]);
const COUNTER_META_KEY = "input_root_counter";
const MAX_PERSIST_BYTES = 512 * 1024 * 1024;

interface InputRootRecord {
  id: string;
  kind: "file" | "dir";
  name: string;
  file?: File;
  files?: Map<string, File>;
  emptyDirs?: Set<string>;
}

interface PersistedInputRoot {
  key: string;
  provider: "input";
  id: string;
  kind: "file" | "dir";
  name: string;
  file?: File;
  files?: Array<[string, File]>;
  emptyDirs?: string[];
}

export class InputSnapshotProvider implements FileSystemProvider {
  readonly id = "input";
  readonly label = "Browser Input Snapshot";
  readonly scheme = "input";
  readonly capabilities: ReadonlySet<FsCapability> = INPUT_CAPABILITIES;

  private readonly roots = new Map<string, InputRootRecord>();
  private counter = 0;

  registerFile(file: File, opts?: { id?: string; persist?: boolean }): FsPath {
    const id = opts?.id ?? `f${++this.counter}`;
    const name = file.name || "file";
    this.roots.set(id, { id, kind: "file", name, file });
    if (opts?.persist !== false) void this.persistRoot(id);
    return `input://${id}/${name}`;
  }

  registerDirectory(
    name: string,
    files: Map<string, File>,
    opts?: { id?: string; emptyDirs?: Iterable<string>; persist?: boolean }
  ): FsPath {
    const id = opts?.id ?? `d${++this.counter}`;
    const emptyDirs = new Set<string>();
    if (opts?.emptyDirs) {
      for (const d of opts.emptyDirs) {
        const clean = d.replace(/^\/+|\/+$/g, "");
        if (clean) emptyDirs.add(clean);
      }
    }
    this.roots.set(id, { id, kind: "dir", name: name || "folder", files, emptyDirs });
    if (opts?.persist !== false) void this.persistRoot(id);
    return `input://${id}/${name || "folder"}`;
  }

  isAlive(path: FsPath): boolean {
    try {
      const { rootId } = this.parseTarget(path);
      return this.roots.has(rootId);
    } catch {
      return false;
    }
  }

  async rehydrate(): Promise<void> {
    let records: PersistedInputRoot[] | undefined;
    let savedCounter: number | undefined;
    try {
      [records, savedCounter] = await Promise.all([
        idbGetAll<PersistedInputRoot>(idbStores.ROOT_STORE),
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
      if (!r || r.provider !== "input" || typeof r.id !== "string" || this.roots.has(r.id)) {
        continue;
      }
      if (r.kind === "file" && r.file instanceof File) {
        this.roots.set(r.id, { id: r.id, kind: "file", name: r.name, file: r.file });
      } else if (r.kind === "dir" && Array.isArray(r.files)) {
        const files = new Map<string, File>();
        for (const [rel, f] of r.files) {
          if (typeof rel === "string" && f instanceof File) files.set(rel, f);
        }
        const emptyDirs = new Set(
          Array.isArray(r.emptyDirs)
            ? r.emptyDirs.filter((d): d is string => typeof d === "string")
            : []
        );
        this.roots.set(r.id, { id: r.id, kind: "dir", name: r.name, files, emptyDirs });
      }
      const m = /^[fd](\d+)$/.exec(r.id);
      if (m) this.counter = Math.max(this.counter, parseInt(m[1], 10));
    }
  }

  async prune(keepRootIds: ReadonlySet<string>): Promise<void> {
    for (const id of [...this.roots.keys()]) {
      if (!keepRootIds.has(id)) this.roots.delete(id);
    }
    try {
      const keys = await idbGetAllKeys(idbStores.ROOT_STORE);
      for (const k of keys ?? []) {
        if (typeof k === "string" && k.startsWith("input:")) {
          const id = k.slice("input:".length);
          if (!keepRootIds.has(id)) await idbDelete(idbStores.ROOT_STORE, k);
        }
      }
    } catch {
      // Best-effort.
    }
  }

  resetForTests(): void {
    this.roots.clear();
    this.counter = 0;
  }

  private async persistRoot(id: string): Promise<void> {
    try {
      await idbPutMeta(COUNTER_META_KEY, this.counter);
      const root = this.roots.get(id);
      const key = `input:${id}`;
      if (!root) {
        await idbDelete(idbStores.ROOT_STORE, key);
        return;
      }
      if (root.kind === "file" && root.file) {
        if (root.file.size > MAX_PERSIST_BYTES) return;
        await idbPut(idbStores.ROOT_STORE, {
          key,
          provider: "input",
          id: root.id,
          kind: "file",
          name: root.name,
          file: root.file,
        } satisfies PersistedInputRoot);
      } else if (root.kind === "dir" && root.files) {
        let bytes = 0;
        for (const f of root.files.values()) bytes += f.size;
        if (bytes > MAX_PERSIST_BYTES) return;
        await idbPut(idbStores.ROOT_STORE, {
          key,
          provider: "input",
          id: root.id,
          kind: "dir",
          name: root.name,
          files: [...root.files.entries()],
          emptyDirs: root.emptyDirs ? [...root.emptyDirs] : [],
        } satisfies PersistedInputRoot);
      }
    } catch {
      // Best-effort persistence.
    }
  }

  private parseTarget(path: FsPath): { rootId: string; relParts: string[] } {
    const parsed = parseFsPath(path);
    if (parsed.providerId !== this.scheme) {
      throw new FsError("ENOENT", `Path "${path}" does not belong to input provider.`, { path });
    }
    const parts = parsed.inner.split("/").filter(Boolean);
    if (parts.length === 0) {
      throw new FsError("ENOENT", `Missing input root ID in "${path}".`, { path });
    }
    const rootId = parts[0];
    const root = this.roots.get(rootId);
    let relParts = parts.slice(1);
    if (root && relParts.length > 0 && relParts[0] === root.name) {
      relParts = relParts.slice(1);
    }
    return { rootId, relParts };
  }

  private formatEntryPath(root: InputRootRecord, relParts: string[]): FsPath {
    return relParts.length > 0
      ? `input://${root.id}/${root.name}/${relParts.join("/")}`
      : `input://${root.id}/${root.name}`;
  }

  private getRootOrThrow(rootId: string, path: FsPath): InputRootRecord {
    const root = this.roots.get(rootId);
    if (!root) {
      throw new FsError("ENOENT", "Not loaded in this session. Use Browse to pick it again.", {
        path,
      });
    }
    return root;
  }

  async stat(path: FsPath, opts?: StatOptions): Promise<FsStat> {
    checkAborted(opts?.signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);

    if (root.kind === "file") {
      if (relParts.length > 0) {
        throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      }
      const f = root.file!;
      return {
        path: this.formatEntryPath(root, []),
        name: root.name,
        kind: "file",
        size: f.size,
        mtimeMs: f.lastModified ?? 0,
        readable: true,
        writable: false,
      };
    }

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

    const f = root.files?.get(rel);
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
    const isDir =
      Boolean(root.emptyDirs?.has(rel)) ||
      [...(root.files?.keys() ?? [])].some((k) => k.startsWith(prefix)) ||
      [...(root.emptyDirs ?? [])].some((d) => d.startsWith(prefix));
    if (isDir) {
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
    const rel = relParts.join("/");
    if (rel && root.files?.has(rel)) {
      throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
    }

    const prefix = rel ? `${rel}/` : "";
    let exists = !rel || Boolean(root.emptyDirs?.has(rel));
    const seenDirs = new Set<string>();
    const entries: FsDirEntry[] = [];

    for (const [fileRel, f] of root.files ?? []) {
      if (prefix && !fileRel.startsWith(prefix)) continue;
      exists = true;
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

    for (const dirRel of root.emptyDirs ?? []) {
      if (prefix && !dirRel.startsWith(prefix)) continue;
      const tail = dirRel.slice(prefix.length);
      if (!tail) continue;
      exists = true;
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

    if (!exists) {
      throw new FsError("ENOENT", `Directory not found: "${path}".`, { path });
    }
    return entries;
  }

  /** Zero-copy File access for Blob-backed consumers (e.g. HexCompareView). */
  async getFileBlob(path: FsPath, signal?: AbortSignal): Promise<File> {
    checkAborted(signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);
    if (root.kind === "file") {
      if (relParts.length > 0) throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      return root.file!;
    }
    const f = root.files?.get(relParts.join("/"));
    if (!f) throw new FsError("ENOENT", `File not found: "${path}".`, { path });
    return f;
  }

  async read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    checkAborted(opts?.signal, path);
    const { rootId, relParts } = this.parseTarget(path);
    const root = this.getRootOrThrow(rootId, path);

    if (root.kind === "file") {
      if (relParts.length > 0) {
        throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      }
      return blobToStream(root.file!, {
        offset: opts?.offset,
        length: opts?.length,
        signal: opts?.signal,
        path,
      });
    }

    const rel = relParts.join("/");
    const f = root.files?.get(rel);
    if (!f) {
      const st = await this.stat(path, { signal: opts?.signal });
      if (st.kind === "dir") {
        throw new FsError("EISDIR", `Cannot read directory as file: "${path}".`, { path });
      }
      throw new FsError("ENOENT", `File not found: "${path}".`, { path });
    }

    return blobToStream(f, {
      offset: opts?.offset,
      length: opts?.length,
      signal: opts?.signal,
      path,
    });
  }
}
