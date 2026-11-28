/**
 * Pure Node.js filesystem provider (`node://<rootId>/<name>/...`) for the headless CLI (#26).
 *
 * Uses `node:fs`, `node:fs/promises`, `node:path`, and `node:crypto` with zero
 * Electron, React, or DOM imports.
 *
 * Security & correctness invariants:
 * - Path handling never follows symlinks outside registered roots (intermediate
 *   and terminal symlinks escaping `root.realPath` are rejected with `EACCES`).
 * - Rejects `..` traversal, NUL bytes, and raw absolute paths inside relative segments.
 * - Streams reads via `fs.createReadStream` and writes atomically via temp sibling
 *   files (`.twincraft-tmp-*`) + `rename`, removing temp files on abort/error.
 * - Detects per-root case sensitivity without writing to the filesystem.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { HexSource } from "@/lib/hex/types";
import { checkAborted, FsError, toFsError } from "./errors";
import { joinFsPath, parseFsPath } from "./registry";
import { DEFAULT_CHUNK_BYTES } from "./streams";
import type {
  FileSystemProvider,
  FsCapability,
  FsDirEntry,
  FsEntryKind,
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

const BASE_NODE_CAPABILITIES: readonly FsCapability[] = [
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
  "random-access",
];

const MAX_PATH_LENGTH = 4096;

interface RegisteredNodeRoot {
  id: string;
  realPath: string;
  name: string;
  kind: "file" | "dir";
  caseSensitive: boolean;
}

export interface NodeRootRegistration {
  rootId: string;
  fsPath: FsPath;
  realPath: string;
  name: string;
  kind: "file" | "dir";
  caseSensitive: boolean;
}

export interface NodeFsProviderOptions {
  /** Optional OS trash callback used when `provider.trash()` is invoked. */
  trashHandler?: (absPath: string) => Promise<void>;
  /** Read stream highWaterMark in bytes (default 256 KiB). */
  readChunkBytes?: number;
}

function isInsideRoot(rootReal: string, target: string): boolean {
  if (target === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return target.startsWith(prefix);
}

function statKind(st: fs.Stats): FsEntryKind {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return "other";
}

function flipFirstAsciiLetter(name: string): string | null {
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== upper) {
      const flipped = ch === lower ? upper : lower;
      return name.slice(0, i) + flipped + name.slice(i + 1);
    }
  }
  return null;
}

/**
 * Probe whether the filesystem containing `realPath` is case-sensitive without
 * creating any temporary files on disk.
 */
export async function detectPathCaseSensitivity(realPath: string): Promise<boolean> {
  const probeCandidate = async (candidatePath: string): Promise<boolean | null> => {
    const dir = path.dirname(candidatePath);
    const base = path.basename(candidatePath);
    const flipped = flipFirstAsciiLetter(base);
    if (!flipped || flipped === base) return null;
    try {
      const [origStat, flippedStat] = await Promise.all([
        fsp.lstat(candidatePath),
        fsp.lstat(path.join(dir, flipped)),
      ]);
      if (origStat.dev === flippedStat.dev && origStat.ino === flippedStat.ino) {
        return false;
      }
      return true;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "ENOENT") return true;
      return null;
    }
  };

  const rootProbe = await probeCandidate(realPath);
  if (rootProbe !== null) return rootProbe;

  try {
    const st = await fsp.lstat(realPath);
    if (st.isDirectory()) {
      const children = await fsp.readdir(realPath);
      for (const child of children.slice(0, 16)) {
        const res = await probeCandidate(path.join(realPath, child));
        if (res !== null) return res;
      }
    }
  } catch {
    // Fall back to platform default below.
  }

  return process.platform !== "darwin" && process.platform !== "win32";
}

function toNodeFsError(err: unknown, fsPath?: FsPath, rootReal?: string): FsError {
  const converted = toFsError(err, fsPath);
  if (rootReal && converted.message.includes(rootReal)) {
    return new FsError(converted.code, converted.message.split(rootReal).join("<root>"), {
      path: converted.path,
      cause: converted.cause,
    });
  }
  return converted;
}

export class NodeFsProvider implements FileSystemProvider {
  readonly id = "node";
  readonly label = "Node Local Filesystem";
  readonly scheme = "node";
  readonly capabilities: ReadonlySet<FsCapability>;

  private readonly roots = new Map<string, RegisteredNodeRoot>();
  private readonly trashHandler?: (absPath: string) => Promise<void>;
  private readonly readChunkBytes: number;
  private rootSeq = 0;

  constructor(opts?: NodeFsProviderOptions) {
    this.trashHandler = opts?.trashHandler;
    this.readChunkBytes = Math.max(4096, Math.min(DEFAULT_CHUNK_BYTES, opts?.readChunkBytes ?? 256 * 1024));
    const caps = new Set<FsCapability>(BASE_NODE_CAPABILITIES);
    if (this.trashHandler) caps.add("trash");
    this.capabilities = caps;
  }

  /**
   * Authorize a host filesystem path as a root and return its canonical `FsPath`.
   * Resolves `realpath` of the explicitly supplied root and strictly confines
   * all descendant operations and symlinks inside it.
   */
  async registerRoot(
    hostPath: string,
    expectedKind?: "file" | "dir"
  ): Promise<NodeRootRegistration> {
    if (typeof hostPath !== "string" || hostPath.trim().length === 0) {
      throw new FsError("ENOENT", "Empty filesystem path.", { path: hostPath });
    }
    if (hostPath.includes("\0")) {
      throw new FsError("EACCES", "Path must not contain NUL bytes.", { path: hostPath });
    }

    let realPath: string;
    let st: fs.Stats;
    try {
      const resolved = path.resolve(hostPath);
      realPath = await fsp.realpath(resolved);
      st = await fsp.stat(realPath);
    } catch (err) {
      throw toNodeFsError(err, hostPath);
    }

    const kind: "file" | "dir" = st.isDirectory() ? "dir" : "file";
    if (expectedKind && expectedKind !== kind) {
      throw new FsError(
        kind === "dir" ? "EISDIR" : "ENOTDIR",
        `Expected a ${expectedKind === "dir" ? "folder" : "file"} for "${hostPath}".`,
        { path: hostPath }
      );
    }

    const caseSensitive = await detectPathCaseSensitivity(realPath);
    const prefix = kind === "dir" ? "d" : "f";
    this.rootSeq += 1;
    const rootId = `${prefix}${this.rootSeq}_${crypto.randomBytes(4).toString("hex")}`;
    const name = path.basename(realPath) || (kind === "dir" ? "root" : "file");
    this.roots.set(rootId, { id: rootId, realPath, name, kind, caseSensitive });
    return {
      rootId,
      fsPath: `node://${rootId}/${name}`,
      realPath,
      name,
      kind,
      caseSensitive,
    };
  }

  /**
   * Register the parent directory of an output file path so atomic temp-file
   * writes and renames stay strictly confined to that output directory.
   */
  async registerOutputTarget(outputPath: string): Promise<{
    parentRoot: NodeRootRegistration;
    targetFsPath: FsPath;
    resolvedOutputPath: string;
  }> {
    if (typeof outputPath !== "string" || outputPath.trim().length === 0) {
      throw new FsError("ENOENT", "Output path cannot be empty.", { path: outputPath });
    }
    if (outputPath.includes("\0")) {
      throw new FsError("EACCES", "Path must not contain NUL bytes.", { path: outputPath });
    }
    const resolvedOut = path.resolve(outputPath);
    const parentHost = path.dirname(resolvedOut);
    const baseName = path.basename(resolvedOut);
    if (!baseName || baseName === "." || baseName === "..") {
      throw new FsError("EPERM", `Invalid output filename in "${outputPath}".`, { path: outputPath });
    }
    const parentRoot = await this.registerRoot(parentHost, "dir");
    const targetFsPath = joinFsPath(parentRoot.fsPath, baseName);
    return {
      parentRoot,
      targetFsPath,
      resolvedOutputPath: path.join(parentRoot.realPath, baseName),
    };
  }

  unregisterRoot(rootId: string): boolean {
    return this.roots.delete(rootId);
  }

  clearRoots(): void {
    this.roots.clear();
  }

  getRootInfo(fsPath: FsPath): RegisteredNodeRoot | undefined {
    try {
      const parsed = parseFsPath(fsPath);
      if (parsed.providerId !== this.scheme) return undefined;
      const parts = parsed.inner.split("/").filter(Boolean);
      if (parts.length === 0) return undefined;
      return this.roots.get(parts[0]);
    } catch {
      return undefined;
    }
  }

  isCaseSensitive(fsPath: FsPath): boolean {
    return this.getRootInfo(fsPath)?.caseSensitive ?? (process.platform !== "darwin" && process.platform !== "win32");
  }

  /** Expose the confined host path for a validated `node://` path (CLI-internal use only). */
  async resolveConfinedHostPath(
    fsPath: FsPath,
    opts?: { allowMissingLeaf?: boolean; followTerminalSymlink?: boolean }
  ): Promise<string> {
    const { root, relParts } = this.parseTarget(fsPath);
    const { targetPath } = await this.resolveSafePath(root, relParts, fsPath, opts);
    return targetPath;
  }

  private parseTarget(fsPath: FsPath): { root: RegisteredNodeRoot; relParts: string[] } {
    if (fsPath.includes("\0")) {
      throw new FsError("EACCES", "Path must not contain NUL bytes.", { path: fsPath });
    }
    const parsed = parseFsPath(fsPath);
    if (parsed.providerId !== this.scheme) {
      throw new FsError("ENOENT", `Path "${fsPath}" does not belong to node provider.`, { path: fsPath });
    }
    const parts = parsed.inner.split("/").filter(Boolean);
    if (parts.length === 0) {
      throw new FsError("ENOENT", `Missing root ID in "${fsPath}".`, { path: fsPath });
    }
    const rootId = parts[0];
    const root = this.roots.get(rootId);
    if (!root) {
      throw new FsError("ENOENT", `Unknown or unregistered node root "${rootId}".`, { path: fsPath });
    }
    if (parts.length >= 2 && parts[1] !== root.name) {
      throw new FsError("EACCES", `Path "${fsPath}" escapes registered root "${root.name}".`, {
        path: fsPath,
      });
    }
    const relParts = parts.length >= 2 ? parts.slice(2) : [];
    return { root, relParts };
  }

  private async resolveSafePath(
    root: RegisteredNodeRoot,
    rawSegments: string[],
    fsPath: FsPath,
    opts: { allowMissingLeaf?: boolean; followTerminalSymlink?: boolean } = {}
  ): Promise<{ targetPath: string; relPosix: string }> {
    const joinedRaw = rawSegments.join("/");
    if (joinedRaw.length > MAX_PATH_LENGTH) {
      throw new FsError("EPERM", "Path exceeds maximum allowed length.", { path: fsPath });
    }

    const segments: string[] = [];
    for (const seg of rawSegments) {
      if (seg === "..") {
        throw new FsError("EACCES", "Path traversal ('..') is not permitted.", { path: fsPath });
      }
      if (!seg || seg === ".") continue;
      if (seg.includes("\0")) {
        throw new FsError("EACCES", "Path must not contain NUL bytes.", { path: fsPath });
      }
      segments.push(seg);
    }

    if (root.kind === "file" && segments.length > 0) {
      throw new FsError("ENOTDIR", "Cannot traverse inside a single-file root.", { path: fsPath });
    }

    const targetPath = segments.length > 0 ? path.resolve(root.realPath, ...segments) : root.realPath;
    if (!isInsideRoot(root.realPath, targetPath)) {
      throw new FsError("EACCES", "Resolved path escapes authorized root.", { path: fsPath });
    }

    // Walk every segment via lstat + realpath to ensure no intermediate or followed
    // symlink ever escapes `root.realPath`.
    let current = root.realPath;
    for (let i = 0; i < segments.length; i++) {
      const isLast = i === segments.length - 1;
      current = path.join(current, segments[i]);
      let lst: fs.Stats;
      try {
        lst = await fsp.lstat(current);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === "ENOENT" && opts.allowMissingLeaf) {
          break;
        }
        throw toNodeFsError(err, fsPath, root.realPath);
      }

      if (lst.isSymbolicLink()) {
        if (!isLast || opts.followTerminalSymlink) {
          let resolved: string;
          try {
            resolved = await fsp.realpath(current);
          } catch (err) {
            throw toNodeFsError(err, fsPath, root.realPath);
          }
          if (!isInsideRoot(root.realPath, resolved)) {
            throw new FsError("EACCES", "Symlink target escapes authorized root.", {
              path: fsPath,
            });
          }
        }
      }
    }

    return { targetPath, relPosix: segments.join("/") };
  }

  private async formatStat(
    root: RegisteredNodeRoot,
    targetPath: string,
    relPosix: string,
    st: fs.Stats
  ): Promise<FsStat> {
    const kind = statKind(st);
    let linkTarget: FsPath | undefined;
    if (kind === "symlink") {
      try {
        const real = await fsp.realpath(targetPath);
        if (isInsideRoot(root.realPath, real)) {
          const relTarget = path.relative(root.realPath, real).split(path.sep).join("/");
          linkTarget = relTarget
            ? `node://${root.id}/${root.name}/${relTarget}`
            : `node://${root.id}/${root.name}`;
        }
      } catch {
        // Broken or escaping symlink: never expose raw outside host path.
        linkTarget = undefined;
      }
    }

    let readable = true;
    let writable = true;
    if (kind !== "symlink") {
      try {
        await fsp.access(targetPath, fs.constants.R_OK);
      } catch {
        readable = false;
      }
      try {
        await fsp.access(targetPath, fs.constants.W_OK);
      } catch {
        writable = false;
      }
    }

    const canonicalPath = relPosix
      ? `node://${root.id}/${root.name}/${relPosix}`
      : `node://${root.id}/${root.name}`;
    const name = relPosix ? relPosix.split("/").pop() || root.name : root.name;

    return {
      path: canonicalPath,
      name,
      kind,
      size: kind === "file" ? st.size : 0,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      mode: st.mode & 0o7777,
      uid: st.uid,
      gid: st.gid,
      ...(linkTarget ? { linkTarget } : {}),
      readable,
      writable,
    };
  }

  async stat(fsPath: FsPath, opts?: StatOptions): Promise<FsStat> {
    checkAborted(opts?.signal, fsPath);
    const { root, relParts } = this.parseTarget(fsPath);
    const followSymlinks = opts?.followSymlinks === true;
    const { targetPath, relPosix } = await this.resolveSafePath(root, relParts, fsPath, {
      followTerminalSymlink: followSymlinks,
    });
    checkAborted(opts?.signal, fsPath);
    try {
      const st = followSymlinks ? await fsp.stat(targetPath) : await fsp.lstat(targetPath);
      return await this.formatStat(root, targetPath, relPosix, st);
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
  }

  async list(fsPath: FsPath, opts?: ListOptions): Promise<FsDirEntry[]> {
    checkAborted(opts?.signal, fsPath);
    const { root, relParts } = this.parseTarget(fsPath);
    const { targetPath, relPosix } = await this.resolveSafePath(root, relParts, fsPath, {
      followTerminalSymlink: true,
    });
    checkAborted(opts?.signal, fsPath);

    let dirStat: fs.Stats;
    try {
      dirStat = await fsp.stat(targetPath);
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
    if (!dirStat.isDirectory()) {
      throw new FsError("ENOTDIR", `Not a directory: "${fsPath}".`, { path: fsPath });
    }

    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(targetPath, { withFileTypes: true });
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }

    const entries: FsDirEntry[] = [];
    for (const d of dirents) {
      checkAborted(opts?.signal, fsPath);
      const childAbs = path.join(targetPath, d.name);
      const childRel = relPosix ? `${relPosix}/${d.name}` : d.name;
      try {
        const childStat = await fsp.lstat(childAbs);
        const formatted = await this.formatStat(root, childAbs, childRel, childStat);
        entries.push({
          name: d.name,
          path: formatted.path,
          kind: formatted.kind,
          ...(formatted.kind === "file" ? { size: formatted.size } : {}),
          mtimeMs: formatted.mtimeMs,
          mode: formatted.mode,
          uid: formatted.uid,
          gid: formatted.gid,
          ...(formatted.linkTarget ? { linkTarget: formatted.linkTarget } : {}),
        });
      } catch {
        // Entry disappeared mid-listing; skip cleanly.
      }
    }
    return entries;
  }

  async read(fsPath: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    checkAborted(opts?.signal, fsPath);
    const { root, relParts } = this.parseTarget(fsPath);
    const { targetPath } = await this.resolveSafePath(root, relParts, fsPath, {
      followTerminalSymlink: true,
    });
    checkAborted(opts?.signal, fsPath);

    let st: fs.Stats;
    try {
      st = await fsp.stat(targetPath);
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
    if (st.isDirectory()) {
      throw new FsError("EISDIR", `Cannot read directory as file: "${fsPath}".`, { path: fsPath });
    }

    const startOffset = Math.max(0, Math.min(opts?.offset ?? 0, st.size));
    const endOffset =
      opts?.length !== undefined
        ? Math.min(startOffset + Math.max(0, opts.length), st.size)
        : st.size;

    const signal = opts?.signal;
    if (startOffset >= endOffset) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }

    const nodeStream = fs.createReadStream(targetPath, {
      start: startOffset,
      end: endOffset - 1,
      highWaterMark: this.readChunkBytes,
    });

    let onAbort: (() => void) | undefined;
    let settled = false;

    return new ReadableStream<Uint8Array>({
      start(controller) {
        const cleanup = () => {
          if (onAbort && signal) {
            signal.removeEventListener("abort", onAbort);
            onAbort = undefined;
          }
        };
        onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          const cancelErr = new FsError("ECANCELED", "Read was cancelled.", {
            path: fsPath,
            cause: signal?.reason,
          });
          nodeStream.destroy();
          controller.error(cancelErr);
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        nodeStream.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          if (signal?.aborted) {
            onAbort?.();
            return;
          }
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
          // Apply backpressure until consumer pulls again.
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            nodeStream.pause();
          }
        });
        nodeStream.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          controller.close();
        });
        nodeStream.on("error", (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          controller.error(toNodeFsError(err, fsPath, root.realPath));
        });
      },
      pull() {
        if (!settled && nodeStream.isPaused()) {
          nodeStream.resume();
        }
      },
      cancel() {
        if (!settled) {
          settled = true;
          if (onAbort && signal) {
            signal.removeEventListener("abort", onAbort);
            onAbort = undefined;
          }
          nodeStream.destroy();
        }
      },
    });
  }

  async write(
    fsPath: FsPath,
    data: ReadableStream<Uint8Array> | Uint8Array,
    opts?: WriteOptions
  ): Promise<void> {
    checkAborted(opts?.signal, fsPath);
    const { root, relParts } = this.parseTarget(fsPath);
    const { targetPath } = await this.resolveSafePath(root, relParts, fsPath, {
      allowMissingLeaf: true,
      followTerminalSymlink: true,
    });
    checkAborted(opts?.signal, fsPath);

    try {
      const existing = await fsp.stat(targetPath);
      if (existing.isDirectory()) {
        throw new FsError("EISDIR", `Cannot write to directory: "${fsPath}".`, { path: fsPath });
      }
    } catch (err) {
      if (err instanceof FsError) throw err;
      if ((err as { code?: string })?.code !== "ENOENT") {
        throw toNodeFsError(err, fsPath, root.realPath);
      }
    }

    const parentDir = path.dirname(targetPath);
    const parentStat = await fsp.stat(parentDir).catch(() => null);
    if (!parentStat || !parentStat.isDirectory()) {
      throw new FsError("ENOENT", `Parent directory does not exist for "${fsPath}".`, {
        path: fsPath,
      });
    }

    const tmpPath = path.join(parentDir, `.twincraft-tmp-${crypto.randomBytes(8).toString("hex")}`);
    const signal = opts?.signal;
    const writeStream = fs.createWriteStream(tmpPath, {
      flags: "wx",
      ...(typeof opts?.mode === "number" ? { mode: opts.mode } : {}),
    });

    const cleanupTemp = async () => {
      await new Promise<void>((resolve) => {
        writeStream.destroy();
        writeStream.once("close", () => resolve());
        setTimeout(() => resolve(), 10);
      });
      await fsp.unlink(tmpPath).catch(() => {});
    };

    try {
      await new Promise<void>((resolve, reject) => {
        writeStream.once("open", () => resolve());
        writeStream.once("error", (err) => reject(err));
      });

      const writeChunk = (bytes: Uint8Array) =>
        new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            writeStream.off("drain", onDrain);
            reject(err);
          };
          const onDrain = () => {
            writeStream.off("error", onError);
            resolve();
          };
          writeStream.once("error", onError);
          if (writeStream.write(bytes)) {
            writeStream.off("error", onError);
            resolve();
          } else {
            writeStream.once("drain", onDrain);
          }
        });

      if (data instanceof Uint8Array) {
        checkAborted(signal, fsPath);
        if (data.byteLength > 0) {
          await writeChunk(data);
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
            checkAborted(signal, fsPath);
            const res = await reader.read();
            checkAborted(signal, fsPath);
            if (res.done) {
              done = true;
              break;
            }
            if (res.value.byteLength > 0) {
              await writeChunk(res.value);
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

      checkAborted(signal, fsPath);
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        writeStream.once("error", onError);
        writeStream.end(() => {
          writeStream.off("error", onError);
          resolve();
        });
      });

      checkAborted(signal, fsPath);
      await fsp.rename(tmpPath, targetPath);
    } catch (err) {
      await cleanupTemp();
      if (signal?.aborted) {
        throw new FsError("ECANCELED", "Write was cancelled.", { path: fsPath, cause: err });
      }
      throw toNodeFsError(err, fsPath, root.realPath);
    }
  }

  async mkdir(fsPath: FsPath, opts?: MkdirOptions): Promise<void> {
    checkAborted(opts?.signal, fsPath);
    const { root, relParts } = this.parseTarget(fsPath);
    const recursive = opts?.recursive === true;
    const { targetPath, relPosix } = await this.resolveSafePath(root, relParts, fsPath, {
      allowMissingLeaf: true,
    });
    if (!relPosix) {
      if (recursive) return;
      throw new FsError("EEXIST", `Directory already exists: "${fsPath}".`, { path: fsPath });
    }
    try {
      await fsp.mkdir(targetPath, { recursive });
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
  }

  async remove(fsPath: FsPath, opts?: RemoveOptions): Promise<void> {
    checkAborted(opts?.signal, fsPath);
    const { root, relParts } = this.parseTarget(fsPath);
    const recursive = opts?.recursive === true;
    const { targetPath, relPosix } = await this.resolveSafePath(root, relParts, fsPath, {
      followTerminalSymlink: false,
    });
    if (!relPosix) {
      throw new FsError("EPERM", "Cannot remove authorized root directory.", { path: fsPath });
    }
    try {
      const st = await fsp.lstat(targetPath);
      if (st.isDirectory()) {
        if (recursive) {
          await fsp.rm(targetPath, { recursive: true, force: false });
        } else {
          await fsp.rmdir(targetPath);
        }
      } else {
        await fsp.unlink(targetPath);
      }
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
  }

  async move(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void> {
    checkAborted(opts?.signal, to);
    const srcParsed = this.parseTarget(from);
    const dstParsed = this.parseTarget(to);
    const overwrite = opts?.overwrite === true;

    if (srcParsed.root.id === dstParsed.root.id) {
      const root = srcParsed.root;
      const src = await this.resolveSafePath(root, srcParsed.relParts, from, {
        followTerminalSymlink: false,
      });
      const dst = await this.resolveSafePath(root, dstParsed.relParts, to, {
        allowMissingLeaf: true,
        followTerminalSymlink: false,
      });
      if (!src.relPosix) {
        throw new FsError("EPERM", "Cannot move authorized root directory.", { path: from });
      }
      if (src.targetPath === dst.targetPath) return;

      let caseOnlySameInode = false;
      if (!overwrite) {
        try {
          const dstStat = await fsp.lstat(dst.targetPath);
          const srcStat = await fsp.lstat(src.targetPath);
          if (
            src.targetPath.toLowerCase() === dst.targetPath.toLowerCase() &&
            srcStat.dev === dstStat.dev &&
            srcStat.ino === dstStat.ino
          ) {
            caseOnlySameInode = true;
          } else {
            throw new FsError("EEXIST", `Destination already exists: "${to}".`, { path: to });
          }
        } catch (err) {
          if (err instanceof FsError) throw err;
          if ((err as { code?: string })?.code !== "ENOENT") {
            throw toNodeFsError(err, to, root.realPath);
          }
        }
      }

      try {
        if (caseOnlySameInode) {
          const tmpPath = path.join(
            path.dirname(src.targetPath),
            `.twincraft-tmp-rename-${crypto.randomBytes(8).toString("hex")}`
          );
          await fsp.rename(src.targetPath, tmpPath);
          try {
            await fsp.rename(tmpPath, dst.targetPath);
          } catch (renameErr) {
            await fsp.rename(tmpPath, src.targetPath).catch(() => {});
            throw renameErr;
          }
        } else {
          await fsp.rename(src.targetPath, dst.targetPath);
        }
      } catch (err) {
        throw toNodeFsError(err, to, root.realPath);
      }
      return;
    }

    // Cross-root move: stream copy then remove source.
    await this.copy(from, to, opts);
    await this.remove(from, { recursive: true, signal: opts?.signal });
  }

  async copy(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void> {
    checkAborted(opts?.signal, to);
    const overwrite = opts?.overwrite === true;
    const st = await this.stat(from, { followSymlinks: false, signal: opts?.signal });

    if (st.kind === "dir") {
      await this.mkdir(to, { recursive: true, signal: opts?.signal });
      const entries = await this.list(from, { signal: opts?.signal });
      for (const e of entries) {
        await this.copy(e.path, joinFsPath(to, e.name), opts);
      }
      return;
    }

    if (st.kind === "symlink") {
      throw new FsError("EPERM", `Cannot copy symlink across roots without dereferencing: "${from}".`, {
        path: from,
      });
    }

    if (!overwrite) {
      try {
        await this.stat(to, { followSymlinks: false, signal: opts?.signal });
        throw new FsError("EEXIST", `Destination already exists: "${to}".`, { path: to });
      } catch (err) {
        if (err instanceof FsError && err.code === "ENOENT") {
          // Good: destination does not exist.
        } else {
          throw err;
        }
      }
    }

    const stream = await this.read(from, { signal: opts?.signal });
    await this.write(to, stream, { signal: opts?.signal, mode: st.mode });
  }

  async chmod(fsPath: FsPath, mode: number): Promise<void> {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
      throw new FsError("EPERM", `Invalid chmod mode: ${mode}.`, { path: fsPath });
    }
    const { root, relParts } = this.parseTarget(fsPath);
    const { targetPath } = await this.resolveSafePath(root, relParts, fsPath, {
      followTerminalSymlink: true,
    });
    try {
      await fsp.chmod(targetPath, mode);
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
  }

  async utimes(fsPath: FsPath, mtimeMs: number, opts?: { signal?: AbortSignal }): Promise<void> {
    checkAborted(opts?.signal, fsPath);
    if (!Number.isFinite(mtimeMs) || mtimeMs < 0) {
      throw new FsError("EPERM", `Invalid modification timestamp: ${mtimeMs}.`, { path: fsPath });
    }
    const { root, relParts } = this.parseTarget(fsPath);
    const { targetPath } = await this.resolveSafePath(root, relParts, fsPath, {
      followTerminalSymlink: false,
    });
    try {
      const d = new Date(mtimeMs);
      await fsp.utimes(targetPath, d, d);
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
  }

  async trash(fsPath: FsPath, opts?: { signal?: AbortSignal }): Promise<void> {
    checkAborted(opts?.signal, fsPath);
    if (!this.trashHandler) {
      throw new FsError("EPERM", "OS trash handler is unavailable in CLI mode.", { path: fsPath });
    }
    const { root, relParts } = this.parseTarget(fsPath);
    const { targetPath, relPosix } = await this.resolveSafePath(root, relParts, fsPath, {
      followTerminalSymlink: false,
    });
    if (!relPosix) {
      throw new FsError("EPERM", "Cannot trash authorized root directory.", { path: fsPath });
    }
    try {
      await this.trashHandler(targetPath);
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
  }

  async statfs(fsPath: FsPath, opts?: { signal?: AbortSignal }): Promise<FsStatFs> {
    checkAborted(opts?.signal, fsPath);
    const { root, relParts } = this.parseTarget(fsPath);
    const { targetPath } = await this.resolveSafePath(root, relParts, fsPath, {
      allowMissingLeaf: true,
      followTerminalSymlink: true,
    });
    let probe = targetPath;
    while (probe.length > root.realPath.length) {
      try {
        await fsp.lstat(probe);
        break;
      } catch {
        probe = path.dirname(probe);
      }
    }
    try {
      const stfs = await fsp.statfs(probe);
      return {
        availableBytes: Number(stfs.bavail) * Number(stfs.bsize),
        totalBytes: Number(stfs.blocks) * Number(stfs.bsize),
      };
    } catch (err) {
      throw toNodeFsError(err, fsPath, root.realPath);
    }
  }
}

/**
 * Streaming, O(1)-memory `HexSource` over a confined Node host file.
 * Reads byte ranges via `fsp.open` without loading entire files into RAM.
 */
export class NodeHexSource implements HexSource {
  readonly size: number;
  private readonly hostPath: string;
  private readonly keepOpen: boolean;
  private handle: fsp.FileHandle | null = null;

  constructor(hostPath: string, size: number, opts?: { keepOpen?: boolean }) {
    this.hostPath = hostPath;
    this.size = Math.max(0, size);
    this.keepOpen = opts?.keepOpen ?? false;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0 || offset >= this.size) {
      return new Uint8Array(0);
    }
    const start = Math.max(0, Math.floor(offset));
    const end = Math.min(this.size, start + Math.floor(length));
    const want = end - start;
    if (want <= 0) return new Uint8Array(0);

    if (this.keepOpen) {
      if (!this.handle) {
        this.handle = await fsp.open(this.hostPath, "r");
      }
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await this.handle.read(buf, 0, want, start);
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    }

    const fh = await fsp.open(this.hostPath, "r");
    try {
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(buf, 0, want, start);
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    } finally {
      await fh.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    if (this.handle) {
      const h = this.handle;
      this.handle = null;
      await h.close().catch(() => {});
    }
  }
}
