/**
 * Electron desktop filesystem provider (`desktop://<rootId>/<name>/...`).
 *
 * Communicates strictly through the preload IPC bridge (`window.twincraftDesktop.fs`
 * or an injected `DesktopFsBridge` in tests). The renderer never receives raw
 * native paths and streams large files in bounded chunks (default 4 MiB, max
 * 16 MiB) with `AbortSignal` cancellation and atomic write staging.
 */
import { checkAborted, FsError, isFsErrorCode } from "./errors";
import { parseFsPath } from "./registry";
import { DEFAULT_CHUNK_BYTES } from "./streams";
import {
  MAX_IPC_PAYLOAD_BYTES,
  type DesktopFsBridge,
  type DesktopFsPickResult,
  type FileSystemProvider,
  type FsCapability,
  type FsDirEntry,
  type FsIpcRequest,
  type FsIpcResponse,
  type FsPath,
  type FsStat,
  type FsStatFs,
  type ListOptions,
  type MkdirOptions,
  type MoveCopyOptions,
  type ReadOptions,
  type RemoveOptions,
  type StatOptions,
  type WriteOptions,
} from "./types";

const DESKTOP_CAPABILITIES: ReadonlySet<FsCapability> = new Set([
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
  "trash",
  "statfs",
  "symlink",
  "random-access",
]);

interface DesktopRootEntry {
  id: string;
  name: string;
  kind: "file" | "dir";
}

interface DesktopWindow {
  twincraftDesktop?: {
    isDesktop?: boolean;
    platform?: string;
    fs?: DesktopFsBridge;
  };
}

let reqSeq = 0;
function nextRequestId(): string {
  reqSeq += 1;
  return `ipc_${Date.now().toString(36)}_${reqSeq.toString(36)}`;
}

export function getWindowDesktopBridge(): DesktopFsBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as DesktopWindow).twincraftDesktop?.fs;
}

export class DesktopFsProvider implements FileSystemProvider {
  readonly id = "desktop";
  readonly label = "Desktop Filesystem";
  readonly scheme = "desktop";
  readonly capabilities: ReadonlySet<FsCapability> = DESKTOP_CAPABILITIES;

  private readonly roots = new Map<string, DesktopRootEntry>();
  private readonly bridgeOverride?: DesktopFsBridge;
  private readonly chunkSize: number;

  constructor(opts?: { bridge?: DesktopFsBridge; chunkSize?: number }) {
    this.bridgeOverride = opts?.bridge;
    this.chunkSize = Math.min(
      MAX_IPC_PAYLOAD_BYTES,
      Math.max(1024, opts?.chunkSize ?? DEFAULT_CHUNK_BYTES)
    );
  }

  private getBridge(path?: FsPath): DesktopFsBridge {
    const b = this.bridgeOverride ?? getWindowDesktopBridge();
    if (!b) {
      throw new FsError("EPERM", "Desktop filesystem IPC is unavailable in this environment.", {
        path,
      });
    }
    return b;
  }

  /** True when running with a desktop IPC bridge available. */
  isAvailable(): boolean {
    return Boolean(this.bridgeOverride ?? getWindowDesktopBridge());
  }

  /** Register a root returned from the main-process open dialog and return its `FsPath`. */
  registerPick(pick: DesktopFsPickResult): FsPath {
    this.roots.set(pick.rootId, { id: pick.rootId, name: pick.name, kind: pick.kind });
    return `desktop://${pick.rootId}/${pick.name}`;
  }

  /** Trigger the native file open dialog and return a canonical `desktop://` `FsPath`. */
  async pickFile(title?: string): Promise<FsPath | null> {
    const pick = await this.getBridge().pickFile(title);
    return pick ? this.registerPick(pick) : null;
  }

  /** Trigger the native folder open dialog and return a canonical `desktop://` `FsPath`. */
  async pickFolder(title?: string): Promise<FsPath | null> {
    const pick = await this.getBridge().pickFolder(title);
    return pick ? this.registerPick(pick) : null;
  }

  isAlive(path: FsPath): boolean {
    try {
      const { rootId } = this.parseTarget(path);
      return this.roots.has(rootId);
    } catch {
      return false;
    }
  }

  resetForTests(): void {
    this.roots.clear();
  }

  private parseTarget(path: FsPath): { rootId: string; relPath: string } {
    const parsed = parseFsPath(path);
    if (parsed.providerId !== this.scheme) {
      throw new FsError("ENOENT", `Path "${path}" does not belong to desktop provider.`, { path });
    }
    const parts = parsed.inner.split("/").filter(Boolean);
    if (parts.length === 0) {
      throw new FsError("ENOENT", `Missing desktop root ID in "${path}".`, { path });
    }
    const rootId = parts[0];
    const root = this.roots.get(rootId);
    let relParts = parts.slice(1);
    if (root && relParts.length > 0 && relParts[0] === root.name) {
      relParts = relParts.slice(1);
    }
    return { rootId, relPath: relParts.join("/") };
  }

  private async invoke<T>(req: FsIpcRequest, path?: FsPath): Promise<T> {
    const bridge = this.getBridge(path);
    const res: FsIpcResponse<T> = await bridge.request<T>(req);
    if (!res.ok) {
      const code = isFsErrorCode(res.error.code) ? res.error.code : "EIO";
      throw new FsError(code, res.error.message, { path });
    }
    return res.value;
  }

  async stat(path: FsPath, opts?: StatOptions): Promise<FsStat> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);
    return this.invoke<FsStat>(
      {
        op: "stat",
        rootId,
        path: relPath,
        followSymlinks: opts?.followSymlinks,
      },
      path
    );
  }

  async list(path: FsPath, opts?: ListOptions): Promise<FsDirEntry[]> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);
    const requestId = nextRequestId();
    const onAbort = () => {
      void this.getBridge(path).request({ op: "cancel", requestId }).catch(() => {});
    };
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.invoke<FsDirEntry[]>({ op: "list", rootId, path: relPath, requestId }, path);
    } finally {
      opts?.signal?.removeEventListener("abort", onAbort);
    }
  }

  async read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);

    // Validate target exists and is a readable file before returning the stream.
    const st = await this.stat(path, { followSymlinks: true, signal: opts?.signal });
    if (st.kind === "dir") {
      throw new FsError("EISDIR", `Cannot read directory as file: "${path}".`, { path });
    }

    const startOffset = Math.max(0, Math.min(opts?.offset ?? 0, st.size));
    const endOffset =
      opts?.length !== undefined
        ? Math.min(startOffset + Math.max(0, opts.length), st.size)
        : st.size;
    const chunkSize = this.chunkSize;
    const signal = opts?.signal;
    const bridge = this.getBridge(path);
    let pos = startOffset;
    let activeReqId: string | null = null;

    const cancelActive = () => {
      if (activeReqId) {
        const id = activeReqId;
        activeReqId = null;
        void bridge.request({ op: "cancel", requestId: id }).catch(() => {});
      }
    };

    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (signal?.aborted) {
          cancelActive();
          controller.error(
            new FsError("ECANCELED", "Read was cancelled.", { path, cause: signal.reason })
          );
          return;
        }
        if (pos >= endOffset) {
          controller.close();
          return;
        }
        const toRead = Math.min(chunkSize, endOffset - pos);
        const requestId = nextRequestId();
        activeReqId = requestId;
        const onAbort = () => cancelActive();
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          const res = await this.invoke<{ data: Uint8Array; totalSize: number; eof: boolean }>(
            { op: "read", rootId, path: relPath, offset: pos, length: toRead, requestId },
            path
          );
          activeReqId = null;
          if (signal?.aborted) {
            controller.error(
              new FsError("ECANCELED", "Read was cancelled.", { path, cause: signal.reason })
            );
            return;
          }
          const chunk =
            res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data as ArrayBufferLike);
          if (chunk.byteLength === 0) {
            controller.close();
            return;
          }
          pos += chunk.byteLength;
          controller.enqueue(chunk);
          if (pos >= endOffset || res.eof) {
            controller.close();
          }
        } catch (err) {
          activeReqId = null;
          controller.error(err);
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      },
      cancel: () => {
        cancelActive();
      },
    });
  }

  async write(
    path: FsPath,
    data: ReadableStream<Uint8Array> | Uint8Array,
    opts?: WriteOptions
  ): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);
    const signal = opts?.signal;

    // Fast path for single small buffers (<= chunkSize): single atomic IPC write.
    if (data instanceof Uint8Array && data.byteLength <= this.chunkSize) {
      await this.invoke(
        { op: "write", rootId, path: relPath, data, mode: opts?.mode },
        path
      );
      return;
    }

    // Streamed atomic write: writeBegin -> writeChunk* -> writeCommit (or writeAbort).
    const requestId = nextRequestId();
    const { writeId } = await this.invoke<{ writeId: string }>(
      { op: "writeBegin", rootId, path: relPath, mode: opts?.mode, requestId },
      path
    );

    const abortWrite = async () => {
      await this.getBridge(path).request({ op: "writeAbort", writeId }).catch(() => {});
    };

    try {
      if (data instanceof Uint8Array) {
        for (let off = 0; off < data.byteLength; off += this.chunkSize) {
          checkAborted(signal, path);
          const slice = data.subarray(off, Math.min(off + this.chunkSize, data.byteLength));
          await this.invoke({ op: "writeChunk", writeId, data: slice }, path);
        }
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
            for (let off = 0; off < chunk.byteLength; off += this.chunkSize) {
              checkAborted(signal, path);
              const slice = chunk.subarray(off, Math.min(off + this.chunkSize, chunk.byteLength));
              await this.invoke({ op: "writeChunk", writeId, data: slice }, path);
            }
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
      await this.invoke({ op: "writeCommit", writeId }, path);
    } catch (err) {
      await abortWrite();
      if (signal?.aborted) {
        throw new FsError("ECANCELED", "Write was cancelled.", { path, cause: err });
      }
      throw err;
    }
  }

  async mkdir(path: FsPath, opts?: MkdirOptions): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);
    await this.invoke({ op: "mkdir", rootId, path: relPath, recursive: opts?.recursive }, path);
  }

  async remove(path: FsPath, opts?: RemoveOptions): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);
    await this.invoke({ op: "remove", rootId, path: relPath, recursive: opts?.recursive }, path);
  }

  async move(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void> {
    checkAborted(opts?.signal, to);
    const src = this.parseTarget(from);
    const dst = this.parseTarget(to);
    if (src.rootId === dst.rootId) {
      await this.invoke(
        { op: "move", rootId: src.rootId, from: src.relPath, to: dst.relPath, overwrite: opts?.overwrite },
        to
      );
      return;
    }
    // Cross-root move: stream copy then remove source.
    await this.copy(from, to, opts);
    await this.remove(from, { recursive: true, signal: opts?.signal });
  }

  async copy(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void> {
    checkAborted(opts?.signal, to);
    const src = this.parseTarget(from);
    const dst = this.parseTarget(to);
    if (src.rootId === dst.rootId) {
      await this.invoke(
        { op: "copy", rootId: src.rootId, from: src.relPath, to: dst.relPath, overwrite: opts?.overwrite },
        to
      );
      return;
    }
    // Cross-root copy: stream read -> write.
    const st = await this.stat(from, { signal: opts?.signal });
    if (st.kind === "dir") {
      await this.mkdir(to, { recursive: true, signal: opts?.signal });
      const entries = await this.list(from, { signal: opts?.signal });
      for (const e of entries) {
        await this.copy(e.path, `${to.replace(/\/+$/, "")}/${e.name}`, opts);
      }
      return;
    }
    if (!opts?.overwrite) {
      try {
        await this.stat(to, { signal: opts?.signal });
        throw new FsError("EEXIST", `Destination already exists: "${to}".`, { path: to });
      } catch (e) {
        if (!(e instanceof FsError) || e.code !== "ENOENT") throw e;
      }
    }
    const stream = await this.read(from, { signal: opts?.signal });
    await this.write(to, stream, { signal: opts?.signal });
  }

  async chmod(path: FsPath, mode: number): Promise<void> {
    const { rootId, relPath } = this.parseTarget(path);
    await this.invoke({ op: "chmod", rootId, path: relPath, mode }, path);
  }

  async utimes(path: FsPath, mtimeMs: number, opts?: { signal?: AbortSignal }): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);
    await this.invoke({ op: "utimes", rootId, path: relPath, mtimeMs }, path);
  }

  async trash(path: FsPath, opts?: { signal?: AbortSignal }): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);
    await this.invoke({ op: "trash", rootId, path: relPath }, path);
  }

  async statfs(path: FsPath, opts?: { signal?: AbortSignal }): Promise<FsStatFs> {
    checkAborted(opts?.signal, path);
    const { rootId, relPath } = this.parseTarget(path);
    return this.invoke<FsStatFs>({ op: "statfs", rootId, path: relPath }, path);
  }
}
