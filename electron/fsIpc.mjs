// @ts-check
/**
 * Main-process filesystem IPC handler for DesktopFsProvider (issue #15).
 *
 * Pure Node.js (`node:fs`, `node:fs/promises`, `node:path`, `node:crypto`) with
 * zero Electron imports so it can be unit-tested directly against real temporary
 * directories for both conformance and security invariants.
 *
 * Security invariants:
 * - Roots are registered ONLY via the native OS open dialog (or test helper);
 *   the renderer receives an opaque `rootId` and basename, never a raw path.
 * - Every request validates `rootId`, argument types, and payload sizes (<= 16 MiB).
 * - Absolute paths, NUL bytes, `..` traversal, and symlinks escaping the root
 *   are rejected with `EACCES`.
 * - Raw host paths are stripped from error messages and symlink targets.
 * - Reads use async `createReadStream` (never sync I/O for large files).
 * - Writes stage to a temporary file in the same directory and rename atomically
 *   on commit; abort/error unlinks the temp file so no partial target remains.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const MAX_IPC_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;

/**
 * @typedef {{ id: string; realPath: string; name: string; kind: "file" | "dir"; readOnly?: boolean }} RegisteredRoot
 * @typedef {{ tmpPath: string; targetPath: string; stream: fs.WriteStream; rootId: string; aborted: boolean }} PendingWrite
 */

const MUTATING_OPS = new Set([
  "write",
  "writeBegin",
  "mkdir",
  "remove",
  "move",
  "copy",
  "chmod",
  "utimes",
  "trash",
]);

/**
 * @param {string} rootReal
 * @param {string} target
 */
function isInsideRoot(rootReal, target) {
  if (target === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return target.startsWith(prefix);
}

/**
 * Map a Node errno error into a safe `{ code, message }` without leaking raw host paths.
 * @param {unknown} err
 * @param {string} [rootReal]
 */
function toIpcError(err, rootReal) {
  const rec = /** @type {{ code?: string; message?: string }} */ (err ?? {});
  const validCodes = new Set([
    "ENOENT",
    "EACCES",
    "EISDIR",
    "ENOTDIR",
    "EEXIST",
    "ELOOP",
    "EIO",
    "ENOSPC",
    "ECANCELED",
    "EPERM",
  ]);
  let code = typeof rec.code === "string" && validCodes.has(rec.code) ? rec.code : "EIO";
  if (rec.code === "ENOTEMPTY") code = "EEXIST";
  if (rec.code === "ABORT_ERR" || rec.code === "ERR_ABORTED") code = "ECANCELED";

  let message = typeof rec.message === "string" && rec.message ? rec.message : "Filesystem error";
  if (rootReal) {
    message = message.split(rootReal).join("<root>");
  }
  return { code, message };
}

/**
 * @param {string} code
 * @param {string} message
 */
function makeErrno(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = code;
  return err;
}

/**
 * @param {unknown} data
 * @returns {Uint8Array | null}
 */
function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/**
 * @param {fs.Stats} st
 * @returns {"file" | "dir" | "symlink" | "other"}
 */
function statKind(st) {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return "other";
}

/**
 * Build a strict app-origin matcher matching either the development server
 * origin (when `devServerUrl` is set) or the packaged `file://` `index.html`.
 * @param {{ devServerUrl?: string; indexUrl: string }} opts
 * @returns {(url: string) => boolean}
 */
export function createAppUrlMatcher(opts) {
  let devOrigin = null;
  if (opts.devServerUrl) {
    try {
      devOrigin = new URL(opts.devServerUrl).origin;
    } catch {
      devOrigin = null;
    }
  }
  return function isAppUrl(url) {
    if (typeof url !== "string" || url.length === 0) return false;
    try {
      const u = new URL(url);
      if (devOrigin) return u.origin === devOrigin;
      u.hash = "";
      u.search = "";
      return u.href === opts.indexUrl;
    } catch {
      return false;
    }
  };
}

/**
 * Validate that an Electron `ipcMain.handle` event originates from the app's
 * own main frame and an authorized app URL (`file://` bundle or dev server).
 * Throws an `EACCES` error for subframes, missing frames, or untrusted origins.
 *
 * @param {{ sender?: { mainFrame?: unknown }; senderFrame?: { url?: string; parent?: unknown } | null } | null | undefined} event
 * @param {(url: string) => boolean} isAppUrl
 */
export function assertAuthorizedIpcSender(event, isAppUrl) {
  const frame = event?.senderFrame;
  if (!frame || typeof frame.url !== "string") {
    throw makeErrno("EACCES", "Unauthorized IPC sender: missing sender frame.");
  }
  const mainFrame = event?.sender?.mainFrame;
  if (mainFrame !== undefined && frame !== mainFrame) {
    throw makeErrno("EACCES", "Unauthorized IPC sender: subframes are not permitted.");
  }
  if (frame.parent !== undefined && frame.parent !== null) {
    throw makeErrno("EACCES", "Unauthorized IPC sender: nested frames are not permitted.");
  }
  if (!isAppUrl(frame.url)) {
    throw makeErrno("EACCES", "Unauthorized IPC sender: untrusted origin.");
  }
}

/**
 * Create an isolated main-process desktop filesystem handler.
 * @param {{ maxChunkBytes?: number; trashItem?: (absPath: string) => Promise<void> }} [options]
 */
export function createDesktopFsHandler(options = {}) {
  const maxChunkBytes = options.maxChunkBytes ?? MAX_IPC_CHUNK_BYTES;
  const trashItem = options.trashItem;
  /** @type {Map<string, RegisteredRoot>} */
  const roots = new Map();
  /** @type {Map<string, PendingWrite>} */
  const pendingWrites = new Map();
  /** @type {Map<string, AbortController>} */
  const activeOps = new Map();

  /**
   * Register an OS-authorized path (from native dialog) and return only opaque metadata.
   * @param {string} absPath
   * @param {"file" | "dir"} [expectedKind]
   * @param {{ readOnly?: boolean }} [opts] `readOnly` roots reject every mutating op (used for `twincraft://` links).
   * @returns {Promise<{ rootId: string; name: string; kind: "file" | "dir" }>}
   */
  async function registerRoot(absPath, expectedKind, opts) {
    if (typeof absPath !== "string" || absPath.length === 0) {
      throw makeErrno("ENOENT", "Invalid root path.");
    }
    const realPath = await fsp.realpath(absPath);
    const st = await fsp.stat(realPath);
    /** @type {"file" | "dir"} */
    const kind = st.isDirectory() ? "dir" : "file";
    if (expectedKind && expectedKind !== kind) {
      throw makeErrno(kind === "dir" ? "EISDIR" : "ENOTDIR", `Selected path is not a ${expectedKind}.`);
    }
    const prefix = kind === "dir" ? "d" : "f";
    const rootId = `${prefix}${crypto.randomBytes(8).toString("hex")}`;
    const name = path.basename(realPath) || (kind === "dir" ? "root" : "file");
    roots.set(rootId, { id: rootId, realPath, name, kind, ...(opts?.readOnly ? { readOnly: true } : {}) });
    return { rootId, name, kind };
  }

  /**
   * Remove a registered root from the allowlist.
   * @param {string} rootId
   */
  function unregisterRoot(rootId) {
    return roots.delete(rootId);
  }

  /**
   * Validate a relative path inside `root` and ensure no traversal or symlink
   * escape leaves `root.realPath`.
   *
   * @param {RegisteredRoot} root
   * @param {unknown} rawRelPath
   * @param {{ allowMissingLeaf?: boolean; followTerminalSymlink?: boolean }} [opts]
   * @returns {Promise<{ targetPath: string; relPosix: string }>}
   */
  async function resolveSafePath(root, rawRelPath, opts = {}) {
    if (typeof rawRelPath !== "string") {
      throw makeErrno("EPERM", "Path must be a string.");
    }
    if (rawRelPath.length > MAX_PATH_LENGTH) {
      throw makeErrno("EPERM", "Path exceeds maximum allowed length.");
    }
    if (rawRelPath.includes("\0")) {
      throw makeErrno("EACCES", "Path must not contain NUL bytes.");
    }
    if (
      path.isAbsolute(rawRelPath) ||
      rawRelPath.startsWith("/") ||
      rawRelPath.startsWith("\\") ||
      /^[a-zA-Z]:/.test(rawRelPath)
    ) {
      throw makeErrno("EACCES", "Absolute paths are not permitted.");
    }

    const rawSegments = rawRelPath.length > 0 ? rawRelPath.split(/[\\/]/) : [];
    /** @type {string[]} */
    const segments = [];
    for (const seg of rawSegments) {
      if (seg === "..") {
        throw makeErrno("EACCES", "Path traversal ('..') is not permitted.");
      }
      if (!seg || seg === ".") continue;
      segments.push(seg);
    }

    if (root.kind === "file" && segments.length > 0) {
      throw makeErrno("ENOTDIR", "Cannot traverse inside a single-file root.");
    }

    const targetPath = segments.length > 0 ? path.resolve(root.realPath, ...segments) : root.realPath;
    if (!isInsideRoot(root.realPath, targetPath)) {
      throw makeErrno("EACCES", "Resolved path escapes authorized root.");
    }

    // Walk segments checking symlinks via lstat + realpath so no intermediate or
    // followed symlink can escape `root.realPath`.
    let current = root.realPath;
    for (let i = 0; i < segments.length; i++) {
      const isLast = i === segments.length - 1;
      current = path.join(current, segments[i]);
      /** @type {fs.Stats | null} */
      let lst = null;
      try {
        lst = await fsp.lstat(current);
      } catch (e) {
        const code = /** @type {{ code?: string }} */ (e)?.code;
        if (code === "ENOENT" && opts.allowMissingLeaf) {
          // For write/mkdir/copy/move destinations, remaining segments may not exist yet.
          break;
        }
        throw e;
      }

      if (lst.isSymbolicLink()) {
        if (!isLast || opts.followTerminalSymlink) {
          const resolved = await fsp.realpath(current);
          if (!isInsideRoot(root.realPath, resolved)) {
            throw makeErrno("EACCES", "Symlink target escapes authorized root.");
          }
        }
      }
    }

    return { targetPath, relPosix: segments.join("/") };
  }

  /**
   * Build a sanitized FsStat payload (never exposes raw host paths).
   * @param {RegisteredRoot} root
   * @param {string} targetPath
   * @param {string} relPosix
   * @param {fs.Stats} st
   */
  async function formatStat(root, targetPath, relPosix, st) {
    const kind = statKind(st);
    /** @type {string | undefined} */
    let linkTarget;
    if (kind === "symlink") {
      try {
        const real = await fsp.realpath(targetPath);
        if (isInsideRoot(root.realPath, real)) {
          const relTarget = path.relative(root.realPath, real).split(path.sep).join("/");
          linkTarget = relTarget
            ? `desktop://${root.id}/${root.name}/${relTarget}`
            : `desktop://${root.id}/${root.name}`;
        }
      } catch {
        // Broken or escaping symlink: never leak raw host target path.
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
      ? `desktop://${root.id}/${root.name}/${relPosix}`
      : `desktop://${root.id}/${root.name}`;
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

  /**
   * Stream a byte range using async `fs.createReadStream` with AbortSignal support.
   * @param {string} targetPath
   * @param {number} offset
   * @param {number} length
   * @param {AbortSignal} signal
   * @returns {Promise<Uint8Array>}
   */
  function readRangeAsync(targetPath, offset, length, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(makeErrno("ECANCELED", "Read was cancelled."));
        return;
      }
      if (length <= 0) {
        resolve(new Uint8Array(0));
        return;
      }
      const stream = fs.createReadStream(targetPath, {
        start: offset,
        end: offset + length - 1,
        highWaterMark: Math.min(length, 256 * 1024),
      });
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;

      const onAbort = () => {
        stream.destroy(makeErrno("ECANCELED", "Read was cancelled."));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      stream.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxChunkBytes) {
          stream.destroy(makeErrno("EPERM", "Read chunk exceeded maximum IPC size."));
          return;
        }
        chunks.push(buf);
      });
      stream.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      stream.on("end", () => {
        signal.removeEventListener("abort", onAbort);
        const merged = Buffer.concat(chunks, total);
        resolve(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
      });
    });
  }

  /**
   * Write a buffer to a `fs.WriteStream` respecting backpressure.
   * @param {fs.WriteStream} stream
   * @param {Uint8Array} bytes
   */
  function writeToStream(stream, bytes) {
    return new Promise((resolve, reject) => {
      const onError = (/** @type {Error} */ err) => {
        cleanup();
        reject(err);
      };
      const onDrain = () => {
        cleanup();
        resolve(undefined);
      };
      const cleanup = () => {
        stream.off("error", onError);
        stream.off("drain", onDrain);
      };
      stream.once("error", onError);
      if (stream.write(bytes)) {
        cleanup();
        resolve(undefined);
      } else {
        stream.once("drain", onDrain);
      }
    });
  }

  /**
   * Close a `fs.WriteStream` cleanly.
   * @param {fs.WriteStream} stream
   */
  function closeWriteStream(stream) {
    return new Promise((resolve, reject) => {
      const onError = (/** @type {Error} */ err) => reject(err);
      stream.once("error", onError);
      stream.end(() => {
        stream.off("error", onError);
        resolve(undefined);
      });
    });
  }

  /**
   * Abort and remove a staged temporary write file.
   * @param {string} writeId
   */
  async function abortPendingWrite(writeId) {
    const pending = pendingWrites.get(writeId);
    if (!pending) return;
    pending.aborted = true;
    pendingWrites.delete(writeId);
    await new Promise((resolve) => {
      pending.stream.destroy();
      pending.stream.once("close", () => resolve(undefined));
      // Fallback in case close already fired.
      setTimeout(() => resolve(undefined), 10);
    });
    await fsp.unlink(pending.tmpPath).catch(() => {});
  }

  /**
   * Execute a single IPC filesystem request.
   * @param {Record<string, unknown>} req
   * @returns {Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }>}
   */
  async function handleRequest(req) {
    if (!req || typeof req !== "object" || typeof req.op !== "string") {
      return { ok: false, error: { code: "EPERM", message: "Invalid filesystem request." } };
    }

    if (req.op === "cancel") {
      const requestId = typeof req.requestId === "string" ? req.requestId : "";
      const ctrl = activeOps.get(requestId);
      if (ctrl) ctrl.abort();
      if (pendingWrites.has(requestId)) {
        await abortPendingWrite(requestId);
      }
      return { ok: true, value: true };
    }

    if (req.op === "writeChunk" || req.op === "writeCommit" || req.op === "writeAbort") {
      const writeId = typeof req.writeId === "string" ? req.writeId : "";
      const pending = pendingWrites.get(writeId);
      if (req.op === "writeAbort") {
        await abortPendingWrite(writeId);
        return { ok: true, value: true };
      }
      if (!pending || pending.aborted) {
        return { ok: false, error: { code: "ECANCELED", message: "Write session was closed or cancelled." } };
      }
      const root = roots.get(pending.rootId);
      try {
        if (req.op === "writeChunk") {
          const bytes = toBytes(req.data);
          if (!bytes) {
            throw makeErrno("EPERM", "writeChunk data must be Uint8Array or ArrayBuffer.");
          }
          if (bytes.byteLength > maxChunkBytes) {
            throw makeErrno("EPERM", `Write chunk exceeds ${maxChunkBytes} byte IPC limit.`);
          }
          await writeToStream(pending.stream, bytes);
          return { ok: true, value: bytes.byteLength };
        }
        // writeCommit
        pendingWrites.delete(writeId);
        await closeWriteStream(pending.stream);
        await fsp.rename(pending.tmpPath, pending.targetPath);
        return { ok: true, value: true };
      } catch (err) {
        await abortPendingWrite(writeId);
        return { ok: false, error: toIpcError(err, root?.realPath) };
      }
    }

    const rootId = typeof req.rootId === "string" ? req.rootId : "";
    const root = roots.get(rootId);
    if (!root) {
      return { ok: false, error: { code: "ENOENT", message: "Unknown or unauthorized root ID." } };
    }

    if (root.readOnly && MUTATING_OPS.has(req.op)) {
      return { ok: false, error: { code: "EACCES", message: "This location was opened read-only." } };
    }

    const requestId = typeof req.requestId === "string" ? req.requestId : undefined;
    const ctrl = new AbortController();
    if (requestId) activeOps.set(requestId, ctrl);

    try {
      switch (req.op) {
        case "stat": {
          const followSymlinks = req.followSymlinks === true;
          const { targetPath, relPosix } = await resolveSafePath(root, req.path, {
            followTerminalSymlink: followSymlinks,
          });
          const st = followSymlinks ? await fsp.stat(targetPath) : await fsp.lstat(targetPath);
          return { ok: true, value: await formatStat(root, targetPath, relPosix, st) };
        }

        case "list": {
          const { targetPath, relPosix } = await resolveSafePath(root, req.path, {
            followTerminalSymlink: true,
          });
          const st = await fsp.stat(targetPath);
          if (!st.isDirectory()) {
            throw makeErrno("ENOTDIR", "Not a directory.");
          }
          const dirents = await fsp.readdir(targetPath, { withFileTypes: true });
          const entries = [];
          for (const d of dirents) {
            if (ctrl.signal.aborted) throw makeErrno("ECANCELED", "Listing cancelled.");
            const childAbs = path.join(targetPath, d.name);
            const childRel = relPosix ? `${relPosix}/${d.name}` : d.name;
            const childStat = await fsp.lstat(childAbs);
            const formatted = await formatStat(root, childAbs, childRel, childStat);
            entries.push({
              name: d.name,
              path: formatted.path,
              kind: formatted.kind,
              size: formatted.kind === "file" ? formatted.size : undefined,
              mtimeMs: formatted.mtimeMs,
              mode: formatted.mode,
              uid: formatted.uid,
              gid: formatted.gid,
              ...(formatted.linkTarget ? { linkTarget: formatted.linkTarget } : {}),
            });
          }
          return { ok: true, value: entries };
        }

        case "read": {
          const offset = req.offset === undefined ? 0 : Number(req.offset);
          const requestedLength = req.length === undefined ? maxChunkBytes : Number(req.length);
          if (!Number.isInteger(offset) || offset < 0) {
            throw makeErrno("EPERM", "Invalid read offset.");
          }
          if (!Number.isInteger(requestedLength) || requestedLength < 0) {
            throw makeErrno("EPERM", "Invalid read length.");
          }
          if (requestedLength > maxChunkBytes) {
            throw makeErrno("EPERM", `Read length exceeds ${maxChunkBytes} byte IPC limit.`);
          }
          const { targetPath } = await resolveSafePath(root, req.path, {
            followTerminalSymlink: true,
          });
          const st = await fsp.stat(targetPath);
          if (st.isDirectory()) {
            throw makeErrno("EISDIR", "Cannot read directory as file.");
          }
          const available = Math.max(0, st.size - offset);
          const toRead = Math.min(available, requestedLength);
          const data = await readRangeAsync(targetPath, offset, toRead, ctrl.signal);
          return {
            ok: true,
            value: {
              data,
              totalSize: st.size,
              eof: offset + data.byteLength >= st.size,
            },
          };
        }

        case "write": {
          const bytes = toBytes(req.data);
          if (!bytes) {
            throw makeErrno("EPERM", "Write payload must be Uint8Array or ArrayBuffer.");
          }
          if (bytes.byteLength > maxChunkBytes) {
            throw makeErrno("EPERM", `Write payload exceeds ${maxChunkBytes} byte IPC limit.`);
          }
          const { targetPath } = await resolveSafePath(root, req.path, {
            allowMissingLeaf: true,
            followTerminalSymlink: true,
          });
          // Reject writing to an existing directory.
          try {
            const existing = await fsp.stat(targetPath);
            if (existing.isDirectory()) throw makeErrno("EISDIR", "Cannot write to directory.");
          } catch (e) {
            if (/** @type {{ code?: string }} */ (e)?.code !== "ENOENT") throw e;
          }
          const parentDir = path.dirname(targetPath);
          const parentStat = await fsp.stat(parentDir).catch(() => null);
          if (!parentStat || !parentStat.isDirectory()) {
            throw makeErrno("ENOENT", "Parent directory does not exist.");
          }
          const tmpPath = path.join(parentDir, `.twincraft-tmp-${crypto.randomBytes(8).toString("hex")}`);
          try {
            await fsp.writeFile(tmpPath, bytes, typeof req.mode === "number" ? { mode: req.mode } : undefined);
            await fsp.rename(tmpPath, targetPath);
          } catch (err) {
            await fsp.unlink(tmpPath).catch(() => {});
            throw err;
          }
          return { ok: true, value: true };
        }

        case "writeBegin": {
          const writeId = typeof req.requestId === "string" && req.requestId
            ? req.requestId
            : crypto.randomBytes(8).toString("hex");
          const { targetPath } = await resolveSafePath(root, req.path, {
            allowMissingLeaf: true,
            followTerminalSymlink: true,
          });
          try {
            const existing = await fsp.stat(targetPath);
            if (existing.isDirectory()) throw makeErrno("EISDIR", "Cannot write to directory.");
          } catch (e) {
            if (/** @type {{ code?: string }} */ (e)?.code !== "ENOENT") throw e;
          }
          const parentDir = path.dirname(targetPath);
          const parentStat = await fsp.stat(parentDir).catch(() => null);
          if (!parentStat || !parentStat.isDirectory()) {
            throw makeErrno("ENOENT", "Parent directory does not exist.");
          }
          const tmpPath = path.join(parentDir, `.twincraft-tmp-${crypto.randomBytes(8).toString("hex")}`);
          const stream = fs.createWriteStream(tmpPath, {
            flags: "wx",
            ...(typeof req.mode === "number" ? { mode: req.mode } : {}),
          });
          await new Promise((resolve, reject) => {
            stream.once("open", () => resolve(undefined));
            stream.once("error", reject);
          });
          pendingWrites.set(writeId, {
            tmpPath,
            targetPath,
            stream,
            rootId,
            aborted: false,
          });
          return { ok: true, value: { writeId } };
        }

        case "mkdir": {
          const recursive = req.recursive === true;
          const { targetPath, relPosix } = await resolveSafePath(root, req.path, {
            allowMissingLeaf: true,
          });
          if (!relPosix) {
            if (recursive) return { ok: true, value: true };
            throw makeErrno("EEXIST", "Directory already exists.");
          }
          await fsp.mkdir(targetPath, { recursive });
          return { ok: true, value: true };
        }

        case "remove": {
          const recursive = req.recursive === true;
          const { targetPath, relPosix } = await resolveSafePath(root, req.path, {
            followTerminalSymlink: false,
          });
          if (!relPosix) {
            throw makeErrno("EPERM", "Cannot remove authorized root directory.");
          }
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
          return { ok: true, value: true };
        }

        case "move": {
          const overwrite = req.overwrite === true;
          const src = await resolveSafePath(root, req.from, { followTerminalSymlink: false });
          const dst = await resolveSafePath(root, req.to, {
            allowMissingLeaf: true,
            followTerminalSymlink: false,
          });
          if (!src.relPosix) throw makeErrno("EPERM", "Cannot move authorized root.");
          if (src.targetPath === dst.targetPath) return { ok: true, value: true };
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
                throw makeErrno("EEXIST", "Destination already exists.");
              }
            } catch (e) {
              if (/** @type {{ code?: string }} */ (e)?.code !== "ENOENT") throw e;
            }
          }
          if (caseOnlySameInode) {
            const tmpPath = path.join(
              path.dirname(src.targetPath),
              `.twincraft-tmp-rename-${crypto.randomBytes(8).toString("hex")}`
            );
            await fsp.rename(src.targetPath, tmpPath);
            try {
              await fsp.rename(tmpPath, dst.targetPath);
            } catch (err) {
              await fsp.rename(tmpPath, src.targetPath).catch(() => {});
              throw err;
            }
          } else {
            await fsp.rename(src.targetPath, dst.targetPath);
          }
          return { ok: true, value: true };
        }

        case "copy": {
          const overwrite = req.overwrite === true;
          const src = await resolveSafePath(root, req.from, { followTerminalSymlink: false });
          const dst = await resolveSafePath(root, req.to, {
            allowMissingLeaf: true,
            followTerminalSymlink: false,
          });
          if (!overwrite) {
            try {
              await fsp.lstat(dst.targetPath);
              throw makeErrno("EEXIST", "Destination already exists.");
            } catch (e) {
              if (/** @type {{ code?: string }} */ (e)?.code !== "ENOENT") throw e;
            }
          }
          const st = await fsp.lstat(src.targetPath);
          if (st.isDirectory()) {
            await fsp.cp(src.targetPath, dst.targetPath, {
              recursive: true,
              force: overwrite,
              errorOnExist: !overwrite,
            });
          } else {
            await fsp.copyFile(
              src.targetPath,
              dst.targetPath,
              overwrite ? 0 : fs.constants.COPYFILE_EXCL
            );
          }
          return { ok: true, value: true };
        }

        case "chmod": {
          const mode = Number(req.mode);
          if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
            throw makeErrno("EPERM", "Invalid chmod mode.");
          }
          const { targetPath } = await resolveSafePath(root, req.path, {
            followTerminalSymlink: true,
          });
          await fsp.chmod(targetPath, mode);
          return { ok: true, value: true };
        }

        case "utimes": {
          const mtimeMs = Number(req.mtimeMs);
          if (!Number.isFinite(mtimeMs) || mtimeMs < 0) {
            throw makeErrno("EPERM", "Invalid modification timestamp.");
          }
          const { targetPath } = await resolveSafePath(root, req.path, {
            followTerminalSymlink: false,
          });
          const d = new Date(mtimeMs);
          await fsp.utimes(targetPath, d, d);
          return { ok: true, value: true };
        }

        case "trash": {
          if (typeof trashItem !== "function") {
            throw makeErrno("EPERM", "OS trash is unavailable in this environment.");
          }
          const { targetPath, relPosix } = await resolveSafePath(root, req.path, {
            followTerminalSymlink: false,
          });
          if (!relPosix) {
            throw makeErrno("EPERM", "Cannot trash authorized root directory.");
          }
          await trashItem(targetPath);
          return { ok: true, value: true };
        }

        case "statfs": {
          const { targetPath } = await resolveSafePath(root, req.path, {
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
          const stfs = await fsp.statfs(probe);
          return {
            ok: true,
            value: {
              availableBytes: Number(stfs.bavail) * Number(stfs.bsize),
              totalBytes: Number(stfs.blocks) * Number(stfs.bsize),
            },
          };
        }

        default:
          return { ok: false, error: { code: "EPERM", message: `Unsupported op "${req.op}".` } };
      }
    } catch (err) {
      return { ok: false, error: toIpcError(err, root.realPath) };
    } finally {
      if (requestId) activeOps.delete(requestId);
    }
  }

  /** Clean up any in-flight staged writes (on window/app shutdown). */
  async function dispose() {
    for (const id of [...pendingWrites.keys()]) {
      await abortPendingWrite(id);
    }
    for (const ctrl of activeOps.values()) {
      ctrl.abort();
    }
    activeOps.clear();
  }

  /**
   * Register the parent directory of a user-picked save destination and return
   * opaque root metadata plus the sanitized leaf filename (never raw host paths).
   * @param {string} absFilePath
   * @returns {Promise<{ rootId: string; name: string; kind: "dir"; fileName: string }>}
   */
  async function registerSaveDirectory(absFilePath) {
    if (typeof absFilePath !== "string" || absFilePath.length === 0 || absFilePath.includes("\0")) {
      throw makeErrno("ENOENT", "Invalid save target path.");
    }
    const dirAbs = path.dirname(absFilePath);
    const fileName = path.basename(absFilePath);
    if (!fileName || fileName === "." || fileName === "..") {
      throw makeErrno("EPERM", "Invalid save target filename.");
    }
    const root = await registerRoot(dirAbs, "dir");
    return {
      rootId: root.rootId,
      name: root.name,
      kind: /** @type {"dir"} */ ("dir"),
      fileName,
    };
  }

  /**
   * Resolve an existing regular file confined inside a registered root (for safe OS open).
   * @param {string} rootId
   * @param {string} relPath
   * @returns {Promise<string>}
   */
  async function resolveExistingFilePath(rootId, relPath) {
    if (typeof rootId !== "string" || !roots.has(rootId)) {
      throw makeErrno("EACCES", "Unauthorized or expired root.");
    }
    const root = /** @type {RegisteredRoot} */ (roots.get(rootId));
    const { targetPath } = await resolveSafePath(root, relPath, {
      allowMissingLeaf: false,
      followTerminalSymlink: false,
    });
    const st = await fsp.lstat(targetPath);
    if (!st.isFile()) {
      throw makeErrno("EACCES", "Target is not a regular file.");
    }
    return targetPath;
  }

  return {
    registerRoot,
    registerSaveDirectory,
    resolveExistingFilePath,
    unregisterRoot,
    handleRequest,
    dispose,
  };
}
