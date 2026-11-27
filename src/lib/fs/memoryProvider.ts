/**
 * In-memory `FileSystemProvider` for tests, CLI, and benchmarks.
 *
 * Features:
 * - Full hierarchical tree (files, empty directories, symlinks) with complete
 *   metadata (`size`, `mtimeMs`, `ctimeMs`, `mode`, `uid`, `gid`, `attrs`).
 * - Explicit symlink handling (`followSymlinks`, `ELOOP` detection, root
 *   confinement).
 * - Atomic writes: aborting or failing mid-stream leaves the target untouched.
 * - Fault injection for testing `EACCES`, `EIO`, `ENOSPC`, slow reads/writes,
 *   and mid-stream failures.
 * - Virtual streaming files and sink files so multi-GB streaming copies can be
 *   tested with bounded memory.
 */
import { checkAborted, FsError, type FsErrorCode } from "./errors";
import { parseFsPath } from "./registry";
import { bytesToStream, DEFAULT_CHUNK_BYTES } from "./streams";
import type {
  FileSystemProvider,
  FsCapability,
  FsChangeEvent,
  FsDirEntry,
  FsPath,
  FsStat,
  FsStatFs,
  ListOptions,
  MkdirOptions,
  MoveCopyOptions,
  ReadOptions,
  RemoveOptions,
  StatOptions,
  WriteOptions,
} from "./types";

const MAX_SYMLINK_HOPS = 16;

interface MemoryNodeBase {
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
  uid: number;
  gid: number;
  attrs?: number;
  readable: boolean;
  writable: boolean;
}

export interface VirtualFileSpec {
  /** Logical byte size (e.g. 1 GiB). */
  size: number;
  /** Fill `target` with bytes starting at file byte offset `offset`. */
  fillChunk(offset: number, target: Uint8Array): void;
  /** Chunk size emitted per `pull()` (default 4 MiB). */
  chunkSize?: number;
}

interface MemoryFileNode extends MemoryNodeBase {
  kind: "file";
  data: Uint8Array;
  virtual?: VirtualFileSpec;
  /** Optional streaming sink stats (used when `sinkMode` is enabled for huge-copy tests). */
  sinkBytes?: number;
  sinkChecksum?: number;
}

interface MemoryDirNode extends MemoryNodeBase {
  kind: "dir";
  children: Map<string, MemoryNode>;
}

interface MemorySymlinkNode extends MemoryNodeBase {
  kind: "symlink";
  /** Relative or root-anchored target inner path (may intentionally contain `..` for escape tests). */
  target: string;
}

type MemoryNode = MemoryFileNode | MemoryDirNode | MemorySymlinkNode;

export type MemoryFaultOp =
  | "stat"
  | "list"
  | "read"
  | "write"
  | "mkdir"
  | "remove"
  | "move"
  | "copy"
  | "chmod"
  | "utimes"
  | "trash"
  | "statfs"
  | "*";

export interface MemoryFaultRule {
  op: MemoryFaultOp;
  /** Match exact inner path, prefix, or RegExp (omitted = match all). */
  match?: string | RegExp;
  /** Throw this `FsErrorCode` when triggered. */
  errorCode?: FsErrorCode;
  /** Optional custom error message. */
  message?: string;
  /** Artificial latency before executing (or per read chunk). */
  delayMs?: number;
  /** For streaming writes: fail with `errorCode ?? "EIO"` once this many bytes arrive. */
  failAfterBytes?: number;
  /** Trigger only once if true. */
  once?: boolean;
}

export interface MemoryProviderOptions {
  id?: string;
  label?: string;
  scheme?: string;
  /**
   * When true, streaming writes to paths matching `sinkMode` discard chunk
   * payloads while tracking total bytes & checksum, allowing 1 GB+ copy tests
   * without allocating 1 GB in RAM.
   */
  sinkPaths?: RegExp;
  /** Chunk size for reads (default 4 MiB). */
  readChunkSize?: number;
  /** Simulate case-sensitive (default true) or case-insensitive (false) child lookups. */
  caseSensitive?: boolean;
  /** Optional simulated free space in bytes for `statfs()`. */
  freeSpaceBytes?: number;
  /** Optional total capacity in bytes for `statfs()`. */
  totalSpaceBytes?: number;
  /** Optional handler to enable OS-style `trash()` capability in tests. */
  trashHandler?: (path: FsPath) => Promise<void>;
}

const ALL_CAPABILITIES: ReadonlySet<FsCapability> = new Set([
  "read",
  "write",
  "list",
  "stat",
  "mkdir",
  "remove",
  "move",
  "copy",
  "chmod",
  "utimes",
  "statfs",
  "symlink",
  "watch",
  "random-access",
]);

function sleepWithAbort(ms: number, signal?: AbortSignal, path?: string): Promise<void> {
  if (ms <= 0) {
    checkAborted(signal, path);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new FsError("ECANCELED", "Operation was cancelled.", { path, cause: signal.reason }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new FsError("ECANCELED", "Operation was cancelled.", { path, cause: signal?.reason }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function nowMs(): number {
  return Date.now();
}

function makeDir(mode = 0o755, ts = nowMs()): MemoryDirNode {
  return {
    kind: "dir",
    children: new Map(),
    mtimeMs: ts,
    ctimeMs: ts,
    mode,
    uid: 1000,
    gid: 1000,
    readable: true,
    writable: true,
  };
}

function makeFile(
  data: Uint8Array,
  opts?: { mode?: number; mtimeMs?: number; attrs?: number; virtual?: VirtualFileSpec }
): MemoryFileNode {
  const ts = opts?.mtimeMs ?? nowMs();
  return {
    kind: "file",
    data,
    virtual: opts?.virtual,
    mtimeMs: ts,
    ctimeMs: ts,
    mode: opts?.mode ?? 0o644,
    uid: 1000,
    gid: 1000,
    attrs: opts?.attrs,
    readable: true,
    writable: true,
  };
}

function cloneNode(node: MemoryNode): MemoryNode {
  if (node.kind === "file") {
    return {
      ...node,
      data: node.data.slice(),
    };
  }
  if (node.kind === "symlink") {
    return { ...node };
  }
  const children = new Map<string, MemoryNode>();
  for (const [k, v] of node.children) {
    children.set(k, cloneNode(v));
  }
  return { ...node, children };
}

export class MemoryProvider implements FileSystemProvider {
  readonly id: string;
  readonly label: string;
  readonly scheme: string;
  readonly capabilities: ReadonlySet<FsCapability>;

  private readonly root: MemoryDirNode = makeDir();
  private readonly faults: MemoryFaultRule[] = [];
  private readonly watchers = new Map<string, Set<(ev: FsChangeEvent) => void>>();
  private readonly sinkPaths?: RegExp;
  private readonly readChunkSize: number;
  readonly caseSensitive: boolean;
  private freeSpaceBytes: number;
  private totalSpaceBytes: number;
  private readonly trashHandler?: (path: FsPath) => Promise<void>;

  constructor(opts: MemoryProviderOptions = {}) {
    this.id = opts.id ?? "memory";
    this.scheme = opts.scheme ?? this.id;
    this.label = opts.label ?? "In-Memory Filesystem";
    this.sinkPaths = opts.sinkPaths;
    this.readChunkSize = opts.readChunkSize ?? DEFAULT_CHUNK_BYTES;
    this.caseSensitive = opts.caseSensitive ?? true;
    this.freeSpaceBytes = opts.freeSpaceBytes ?? 10 * 1024 * 1024 * 1024;
    this.totalSpaceBytes = opts.totalSpaceBytes ?? Math.max(this.freeSpaceBytes, 20 * 1024 * 1024 * 1024);
    this.trashHandler = opts.trashHandler;
    if (opts.trashHandler) {
      const caps = new Set(ALL_CAPABILITIES);
      caps.add("trash");
      this.capabilities = caps;
    } else {
      this.capabilities = ALL_CAPABILITIES;
    }
  }

  /** Update simulated free space for `statfs()` tests. */
  setFreeSpace(availableBytes: number, totalBytes?: number): void {
    this.freeSpaceBytes = availableBytes;
    if (totalBytes !== undefined) this.totalSpaceBytes = totalBytes;
  }

  private findChildKey(dir: MemoryDirNode, name: string): string | undefined {
    if (dir.children.has(name)) return name;
    if (this.caseSensitive) return undefined;
    const lower = name.toLowerCase();
    for (const k of dir.children.keys()) {
      if (k.toLowerCase() === lower) return k;
    }
    return undefined;
  }

  /** Format an inner path back into a canonical `FsPath` for this provider. */
  formatPath(inner: string): FsPath {
    return `${this.scheme}://${inner}`;
  }

  /** Add a fault injection rule for testing errors or slow operations. */
  addFault(rule: MemoryFaultRule): () => void {
    this.faults.push(rule);
    return () => {
      const idx = this.faults.indexOf(rule);
      if (idx >= 0) this.faults.splice(idx, 1);
    };
  }

  /** Clear all fault injection rules. */
  clearFaults(): void {
    this.faults.length = 0;
  }

  /** Seed a virtual file (e.g. 1 GiB) whose bytes are generated lazily on read. */
  setVirtualFile(path: FsPath, spec: VirtualFileSpec, meta?: { mtimeMs?: number; mode?: number }): void {
    const inner = this.extractInner(path);
    const { parent, name } = this.ensureParentsSync(inner);
    parent.children.set(name, makeFile(new Uint8Array(0), { ...meta, virtual: spec }));
  }

  /** Seed a symlink at `path` pointing to `target` (relative to symlink parent or `/root/...`). */
  addSymlink(path: FsPath, target: string): void {
    const inner = this.extractInner(path);
    const { parent, name } = this.ensureParentsSync(inner);
    const ts = nowMs();
    parent.children.set(name, {
      kind: "symlink",
      target,
      mtimeMs: ts,
      ctimeMs: ts,
      mode: 0o777,
      uid: 1000,
      gid: 1000,
      readable: true,
      writable: true,
    });
  }

  /** Inspect streaming sink statistics recorded for a sink-mode path. */
  getSinkInfo(path: FsPath): { bytes: number; checksum: number } | undefined {
    const inner = this.extractInner(path);
    const node = this.lookup(inner, false, path);
    if (node?.kind === "file" && node.sinkBytes !== undefined) {
      return { bytes: node.sinkBytes, checksum: node.sinkChecksum ?? 0 };
    }
    return undefined;
  }

  /** Update node metadata directly (helper for tests). */
  setMeta(
    path: FsPath,
    patch: Partial<Pick<MemoryNodeBase, "mtimeMs" | "ctimeMs" | "mode" | "uid" | "gid" | "attrs" | "readable" | "writable">>
  ): void {
    const inner = this.extractInner(path);
    const node = this.lookup(inner, false, path);
    if (!node) throw new FsError("ENOENT", `Not found: ${path}`, { path });
    Object.assign(node, patch);
  }

  private extractInner(path: FsPath): string {
    const parsed = parseFsPath(path);
    if (parsed.providerId !== this.scheme && parsed.providerId !== this.id) {
      throw new FsError("ENOENT", `Path "${path}" does not belong to provider "${this.id}".`, {
        path,
      });
    }
    return parsed.inner;
  }

  private ensureParentsSync(inner: string): { parent: MemoryDirNode; name: string } {
    const parts = inner.split("/").filter(Boolean);
    if (parts.length === 0) {
      throw new FsError("EPERM", "Cannot overwrite root directory.");
    }
    let dir = this.root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      let next = dir.children.get(part);
      if (!next) {
        next = makeDir();
        dir.children.set(part, next);
      }
      if (next.kind !== "dir") {
        throw new FsError("ENOTDIR", `Not a directory: ${part}`);
      }
      dir = next;
    }
    return { parent: dir, name: parts[parts.length - 1] };
  }

  private matchFault(op: MemoryFaultOp, inner: string): MemoryFaultRule | undefined {
    for (let i = 0; i < this.faults.length; i++) {
      const f = this.faults[i];
      if (f.op !== "*" && f.op !== op) continue;
      if (f.match !== undefined) {
        if (typeof f.match === "string") {
          if (inner !== f.match && !inner.startsWith(f.match + "/")) continue;
        } else if (!f.match.test(inner)) {
          continue;
        }
      }
      if (f.once) this.faults.splice(i, 1);
      return f;
    }
    return undefined;
  }

  private async applyFault(
    op: MemoryFaultOp,
    inner: string,
    path: FsPath,
    signal?: AbortSignal
  ): Promise<MemoryFaultRule | undefined> {
    checkAborted(signal, path);
    const fault = this.matchFault(op, inner);
    if (!fault) return undefined;
    if (fault.delayMs) {
      await sleepWithAbort(fault.delayMs, signal, path);
    }
    if (fault.errorCode && fault.failAfterBytes === undefined) {
      throw new FsError(
        fault.errorCode,
        fault.message ?? `Injected ${fault.errorCode} error on ${op} "${path}".`,
        { path }
      );
    }
    return fault;
  }

  /**
   * Resolve a symlink target relative to `linkParentSegments`, rejecting any
   * target that escapes above root with `EACCES`.
   */
  private resolveSymlinkTarget(linkParentSegments: string[], target: string, origPath: FsPath): string[] {
    const isAnchored = target.startsWith("/");
    const stack = isAnchored ? [] : [...linkParentSegments];
    for (const seg of target.replace(/\\/g, "/").split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (stack.length === 0) {
          throw new FsError("EACCES", `Symlink "${origPath}" escapes the provider root.`, {
            path: origPath,
          });
        }
        stack.pop();
        continue;
      }
      stack.push(seg);
    }
    return stack;
  }

  private lookup(inner: string, followTerminal: boolean, origPath: FsPath): MemoryNode | undefined {
    if (!inner) return this.root;
    let queue = inner.split("/").filter(Boolean);
    let current: MemoryNode = this.root;
    const walked: string[] = [];
    let hops = 0;

    while (queue.length > 0) {
      const part = queue.shift()!;
      if (current.kind !== "dir") {
        throw new FsError("ENOTDIR", `Not a directory while resolving "${origPath}".`, {
          path: origPath,
        });
      }
      const matchedKey = this.findChildKey(current, part);
      const next: MemoryNode | undefined =
        matchedKey !== undefined ? current.children.get(matchedKey) : undefined;
      if (!next) return undefined;

      const isLast = queue.length === 0;
      if (next.kind === "symlink" && (!isLast || followTerminal)) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          throw new FsError("ELOOP", `Too many levels of symbolic links: "${origPath}".`, {
            path: origPath,
          });
        }
        const resolved = this.resolveSymlinkTarget(walked, next.target, origPath);
        queue = [...resolved, ...queue];
        current = this.root;
        walked.length = 0;
        continue;
      }

      current = next;
      walked.push(part);
    }

    return current;
  }

  private lookupParent(inner: string, origPath: FsPath): { parent: MemoryDirNode; name: string } {
    const parts = inner.split("/").filter(Boolean);
    if (parts.length === 0) {
      throw new FsError("EPERM", `Cannot operate on provider root "${origPath}".`, {
        path: origPath,
      });
    }
    const name = parts.pop()!;
    const parentInner = parts.join("/");
    const parentNode = this.lookup(parentInner, true, origPath);
    if (!parentNode) {
      throw new FsError("ENOENT", `Parent directory does not exist for "${origPath}".`, {
        path: origPath,
      });
    }
    if (parentNode.kind !== "dir") {
      throw new FsError("ENOTDIR", `Parent path is not a directory for "${origPath}".`, {
        path: origPath,
      });
    }
    return { parent: parentNode, name };
  }

  private emitWatch(event: FsChangeEvent): void {
    const { inner } = parseFsPath(event.path);
    for (const [watchedInner, listeners] of this.watchers) {
      if (
        watchedInner === "" ||
        inner === watchedInner ||
        inner.startsWith(watchedInner + "/")
      ) {
        for (const cb of listeners) {
          try {
            cb(event);
          } catch {
            // Isolate watcher listener errors.
          }
        }
      }
    }
  }

  private toStat(node: MemoryNode, inner: string): FsStat {
    const parts = inner ? inner.split("/") : [];
    const name = parts.length > 0 ? parts[parts.length - 1] : this.id;
    let linkTarget: FsPath | undefined;
    if (node.kind === "symlink") {
      try {
        const resolved = this.resolveSymlinkTarget(parts.slice(0, -1), node.target, this.formatPath(inner));
        linkTarget = this.formatPath(resolved.join("/"));
      } catch {
        // Target escapes root: omit raw target to avoid leaking outside-root info.
        linkTarget = undefined;
      }
    }
    const size =
      node.kind === "file"
        ? node.virtual
          ? node.virtual.size
          : node.sinkBytes !== undefined
            ? node.sinkBytes
            : node.data.byteLength
        : 0;
    return {
      path: this.formatPath(inner),
      name,
      kind: node.kind,
      size,
      mtimeMs: node.mtimeMs,
      ctimeMs: node.ctimeMs,
      mode: node.mode,
      uid: node.uid,
      gid: node.gid,
      attrs: node.attrs,
      ...(linkTarget !== undefined ? { linkTarget } : {}),
      readable: node.readable,
      writable: node.writable,
    };
  }

  async stat(path: FsPath, opts?: StatOptions): Promise<FsStat> {
    const inner = this.extractInner(path);
    await this.applyFault("stat", inner, path, opts?.signal);
    const follow = opts?.followSymlinks === true;
    const node = this.lookup(inner, follow, path);
    if (!node) {
      throw new FsError("ENOENT", `Entry not found: "${path}".`, { path });
    }
    return this.toStat(node, inner);
  }

  async list(path: FsPath, opts?: ListOptions): Promise<FsDirEntry[]> {
    const inner = this.extractInner(path);
    await this.applyFault("list", inner, path, opts?.signal);
    const node = this.lookup(inner, true, path);
    if (!node) {
      throw new FsError("ENOENT", `Directory not found: "${path}".`, { path });
    }
    if (node.kind !== "dir") {
      throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
    }
    if (!node.readable) {
      throw new FsError("EACCES", `Permission denied listing "${path}".`, { path });
    }
    const entries: FsDirEntry[] = [];
    for (const [name, child] of node.children) {
      const childInner = inner ? `${inner}/${name}` : name;
      const st = this.toStat(child, childInner);
      entries.push({
        name,
        path: st.path,
        kind: st.kind,
        size: st.kind === "file" ? st.size : undefined,
        mtimeMs: st.mtimeMs,
        mode: st.mode,
        uid: st.uid,
        gid: st.gid,
        attrs: st.attrs,
        ...(st.linkTarget ? { linkTarget: st.linkTarget } : {}),
      });
    }
    return entries;
  }

  async read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    const inner = this.extractInner(path);
    const fault = await this.applyFault("read", inner, path, opts?.signal);
    const node = this.lookup(inner, true, path);
    if (!node) {
      throw new FsError("ENOENT", `File not found: "${path}".`, { path });
    }
    if (node.kind === "dir") {
      throw new FsError("EISDIR", `Cannot read directory as file: "${path}".`, { path });
    }
    if (node.kind !== "file") {
      throw new FsError("EIO", `Entry is not a readable file: "${path}".`, { path });
    }
    if (!node.readable) {
      throw new FsError("EACCES", `Permission denied reading "${path}".`, { path });
    }

    const signal = opts?.signal;
    const delayMs = fault?.delayMs ?? 0;

    if (node.virtual) {
      const spec = node.virtual;
      const chunkSize = Math.max(1, spec.chunkSize ?? this.readChunkSize);
      const start = Math.max(0, Math.min(opts?.offset ?? 0, spec.size));
      const end =
        opts?.length !== undefined
          ? Math.min(start + Math.max(0, opts.length), spec.size)
          : spec.size;
      let pos = start;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            if (delayMs > 0) await sleepWithAbort(delayMs, signal, path);
            checkAborted(signal, path);
            if (pos >= end) {
              controller.close();
              return;
            }
            const len = Math.min(chunkSize, end - pos);
            const buf = new Uint8Array(len);
            spec.fillChunk(pos, buf);
            pos += len;
            controller.enqueue(buf);
            if (pos >= end) controller.close();
          } catch (err) {
            controller.error(err);
          }
        },
      });
    }

    const baseStream = bytesToStream(node.data, {
      chunkSize: this.readChunkSize,
      offset: opts?.offset,
      length: opts?.length,
      signal,
    });
    if (delayMs <= 0) return baseStream;

    const reader = baseStream.getReader();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          await sleepWithAbort(delayMs, signal, path);
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          await reader.cancel().catch(() => {});
          controller.error(err);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    });
  }

  async write(
    path: FsPath,
    data: ReadableStream<Uint8Array> | Uint8Array,
    opts?: WriteOptions
  ): Promise<void> {
    const inner = this.extractInner(path);
    const fault = await this.applyFault("write", inner, path, opts?.signal);
    const { parent, name } = this.lookupParent(inner, path);
    if (!parent.writable) {
      throw new FsError("EACCES", `Permission denied writing "${path}".`, { path });
    }
    const existingKey = this.findChildKey(parent, name);
    const targetName = existingKey ?? name;
    const existing = existingKey !== undefined ? parent.children.get(existingKey) : undefined;
    if (existing && existing.kind === "dir") {
      throw new FsError("EISDIR", `Cannot write to directory "${path}".`, { path });
    }
    if (existing && !existing.writable) {
      throw new FsError("EACCES", `File is not writable: "${path}".`, { path });
    }

    const signal = opts?.signal;
    const isSink = Boolean(this.sinkPaths?.test(inner));
    const failAfterBytes = fault?.failAfterBytes;
    const failCode = fault?.errorCode ?? "EIO";

    // Stage incoming bytes before committing so cancellation or mid-stream error
    // leaves any previous target untouched and never creates a partial file.
    if (data instanceof Uint8Array) {
      checkAborted(signal, path);
      if (failAfterBytes !== undefined && data.byteLength > failAfterBytes) {
        throw new FsError(failCode, fault?.message ?? `Write failed for "${path}".`, { path });
      }
      if (isSink) {
        let checksum = 0;
        for (let i = 0; i < data.byteLength; i++) checksum = (checksum + data[i]) >>> 0;
        const node = makeFile(new Uint8Array(0), { mode: opts?.mode ?? existing?.mode });
        node.sinkBytes = data.byteLength;
        node.sinkChecksum = checksum;
        parent.children.set(targetName, node);
      } else {
        parent.children.set(
          targetName,
          makeFile(data.slice(), { mode: opts?.mode ?? existing?.mode })
        );
      }
      this.emitWatch({ kind: existing ? "modify" : "create", path: this.formatPath(inner) });
      return;
    }

    const reader = data.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let checksum = 0;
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
        totalBytes += chunk.byteLength;
        if (failAfterBytes !== undefined && totalBytes > failAfterBytes) {
          throw new FsError(failCode, fault?.message ?? `Write failed for "${path}".`, { path });
        }
        if (isSink) {
          for (let i = 0; i < chunk.byteLength; i++) checksum = (checksum + chunk[i]) >>> 0;
        } else {
          chunks.push(chunk.slice());
        }
      }
    } catch (err) {
      if (signal?.aborted) {
        throw new FsError("ECANCELED", "Write was cancelled.", { path, cause: err });
      }
      throw err instanceof FsError ? err : new FsError("EIO", String(err), { path, cause: err });
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (!done) {
        await reader.cancel().catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore.
      }
    }

    if (isSink) {
      const node = makeFile(new Uint8Array(0), { mode: opts?.mode ?? existing?.mode });
      node.sinkBytes = totalBytes;
      node.sinkChecksum = checksum;
      parent.children.set(targetName, node);
    } else {
      const merged = new Uint8Array(totalBytes);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.byteLength;
      }
      parent.children.set(targetName, makeFile(merged, { mode: opts?.mode ?? existing?.mode }));
    }
    this.emitWatch({ kind: existing ? "modify" : "create", path: this.formatPath(inner) });
  }

  async mkdir(path: FsPath, opts?: MkdirOptions): Promise<void> {
    const inner = this.extractInner(path);
    await this.applyFault("mkdir", inner, path, opts?.signal);
    const parts = inner.split("/").filter(Boolean);
    if (parts.length === 0) {
      if (opts?.recursive) return;
      throw new FsError("EEXIST", `Directory already exists: "${path}".`, { path });
    }

    if (opts?.recursive) {
      let dir = this.root;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const existingKey = this.findChildKey(dir, part);
        let next = existingKey !== undefined ? dir.children.get(existingKey) : undefined;
        if (!next) {
          if (!dir.writable) {
            throw new FsError("EACCES", `Permission denied creating "${path}".`, { path });
          }
          next = makeDir();
          dir.children.set(part, next);
          this.emitWatch({
            kind: "create",
            path: this.formatPath(parts.slice(0, i + 1).join("/")),
          });
        } else if (next.kind !== "dir") {
          throw new FsError("EEXIST", `A file already exists at "${parts.slice(0, i + 1).join("/")}".`, {
            path,
          });
        }
        dir = next;
      }
      return;
    }

    const { parent, name } = this.lookupParent(inner, path);
    if (!parent.writable) {
      throw new FsError("EACCES", `Permission denied creating "${path}".`, { path });
    }
    if (this.findChildKey(parent, name) !== undefined) {
      throw new FsError("EEXIST", `Entry already exists: "${path}".`, { path });
    }
    parent.children.set(name, makeDir());
    this.emitWatch({ kind: "create", path: this.formatPath(inner) });
  }

  async remove(path: FsPath, opts?: RemoveOptions): Promise<void> {
    const inner = this.extractInner(path);
    await this.applyFault("remove", inner, path, opts?.signal);
    const { parent, name } = this.lookupParent(inner, path);
    if (!parent.writable) {
      throw new FsError("EACCES", `Permission denied removing "${path}".`, { path });
    }
    const existingKey = this.findChildKey(parent, name);
    const existing = existingKey !== undefined ? parent.children.get(existingKey) : undefined;
    if (!existing || existingKey === undefined) {
      throw new FsError("ENOENT", `Entry not found: "${path}".`, { path });
    }
    if (existing.kind === "dir" && existing.children.size > 0 && !opts?.recursive) {
      throw new FsError("EEXIST", `Directory is not empty: "${path}".`, { path });
    }
    parent.children.delete(existingKey);
    this.emitWatch({ kind: "delete", path: this.formatPath(inner) });
  }

  async move(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void> {
    const fromInner = this.extractInner(from);
    const toInner = this.extractInner(to);
    await this.applyFault("move", fromInner, from, opts?.signal);
    const src = this.lookupParent(fromInner, from);
    const srcKey = this.findChildKey(src.parent, src.name);
    const srcNode = srcKey !== undefined ? src.parent.children.get(srcKey) : undefined;
    if (!srcNode || srcKey === undefined) {
      throw new FsError("ENOENT", `Source not found: "${from}".`, { path: from });
    }
    if (fromInner === toInner && srcKey === src.name) return;
    const fromPrefix = this.caseSensitive ? fromInner + "/" : fromInner.toLowerCase() + "/";
    const toCheck = this.caseSensitive ? toInner : toInner.toLowerCase();
    if (toCheck.startsWith(fromPrefix)) {
      throw new FsError("EPERM", `Cannot move "${from}" inside itself.`, { path: to });
    }
    const dst = this.lookupParent(toInner, to);
    const dstKey = this.findChildKey(dst.parent, dst.name);
    const dstExisting = dstKey !== undefined ? dst.parent.children.get(dstKey) : undefined;
    const isCaseOnlySameNode = dstExisting === srcNode && src.parent === dst.parent;
    if (dstExisting && !isCaseOnlySameNode && !opts?.overwrite) {
      throw new FsError("EEXIST", `Destination already exists: "${to}".`, { path: to });
    }
    src.parent.children.delete(srcKey);
    if (dstKey !== undefined && dstKey !== dst.name) {
      dst.parent.children.delete(dstKey);
    }
    dst.parent.children.set(dst.name, srcNode);
    this.emitWatch({
      kind: "rename",
      path: this.formatPath(toInner),
      oldPath: this.formatPath(fromInner),
    });
  }

  async copy(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void> {
    const fromInner = this.extractInner(from);
    const toInner = this.extractInner(to);
    await this.applyFault("copy", fromInner, from, opts?.signal);
    const srcNode = this.lookup(fromInner, false, from);
    if (!srcNode) {
      throw new FsError("ENOENT", `Source not found: "${from}".`, { path: from });
    }
    const dst = this.lookupParent(toInner, to);
    const dstKey = this.findChildKey(dst.parent, dst.name);
    const dstExisting = dstKey !== undefined ? dst.parent.children.get(dstKey) : undefined;
    if (dstExisting && !opts?.overwrite) {
      throw new FsError("EEXIST", `Destination already exists: "${to}".`, { path: to });
    }
    dst.parent.children.set(dstKey ?? dst.name, cloneNode(srcNode));
    this.emitWatch({
      kind: dstExisting ? "modify" : "create",
      path: this.formatPath(toInner),
    });
  }

  async chmod(path: FsPath, mode: number): Promise<void> {
    const inner = this.extractInner(path);
    await this.applyFault("chmod", inner, path);
    const node = this.lookup(inner, true, path);
    if (!node) {
      throw new FsError("ENOENT", `Entry not found: "${path}".`, { path });
    }
    node.mode = mode & 0o7777;
    node.ctimeMs = nowMs();
  }

  async utimes(path: FsPath, mtimeMs: number, opts?: { signal?: AbortSignal }): Promise<void> {
    const inner = this.extractInner(path);
    await this.applyFault("utimes", inner, path, opts?.signal);
    if (!Number.isFinite(mtimeMs) || mtimeMs < 0) {
      throw new FsError("EPERM", `Invalid modification timestamp: ${mtimeMs}`, { path });
    }
    const node = this.lookup(inner, false, path);
    if (!node) {
      throw new FsError("ENOENT", `Entry not found: "${path}".`, { path });
    }
    node.mtimeMs = mtimeMs;
    node.ctimeMs = nowMs();
    this.emitWatch({ kind: "modify", path: this.formatPath(inner) });
  }

  async trash(path: FsPath, opts?: { signal?: AbortSignal }): Promise<void> {
    const inner = this.extractInner(path);
    await this.applyFault("trash", inner, path, opts?.signal);
    if (!this.trashHandler) {
      throw new FsError("EPERM", "OS trash is unavailable in this provider.", { path });
    }
    const node = this.lookup(inner, false, path);
    if (!node) {
      throw new FsError("ENOENT", `Entry not found: "${path}".`, { path });
    }
    await this.trashHandler(path);
    await this.remove(path, { recursive: true, signal: opts?.signal });
  }

  async statfs(path: FsPath, opts?: { signal?: AbortSignal }): Promise<FsStatFs> {
    const inner = this.extractInner(path);
    await this.applyFault("statfs", inner, path, opts?.signal);
    return {
      availableBytes: this.freeSpaceBytes,
      totalBytes: this.totalSpaceBytes,
    };
  }

  watch(path: FsPath, cb: (event: FsChangeEvent) => void): () => void {
    const inner = this.extractInner(path);
    let set = this.watchers.get(inner);
    if (!set) {
      set = new Set();
      this.watchers.set(inner, set);
    }
    set.add(cb);
    return () => {
      const current = this.watchers.get(inner);
      if (!current) return;
      current.delete(cb);
      if (current.size === 0) this.watchers.delete(inner);
    };
  }
}
