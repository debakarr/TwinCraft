/**
 * Compatibility provider shim for legacy `mem://` keys stored in `fileStore.ts`.
 *
 * Bridges persisted/legacy `mem://f<N>/<name>` and `mem://d<N>/<name>` keys
 * (as well as child paths `mem://d<N>/<name>/sub/file.txt`) onto the standard
 * `FileSystemProvider` contract so `folderOps`, `api`, `compareJobs`, and views
 * remain completely provider-agnostic without breaking existing sessions or tests.
 */
import {
  getStoredEntry,
  removeStoredEntriesForDir,
  touchStoredEntry,
  type StoredEntry,
} from "@/lib/fileStore";
import { ensureWriteAccess, isPermissionError, WritePermissionDeniedError } from "@/lib/permissions";
import { checkAborted, FsError, toFsError } from "./errors";
import { parseFsPath } from "./registry";
import { blobToStream, readStreamBytes } from "./streams";
import type {
  FileSystemProvider,
  FsCapability,
  FsDirEntry,
  FsPath,
  FsStat,
  ListOptions,
  MkdirOptions,
  ReadOptions,
  RemoveOptions,
  StatOptions,
  WriteOptions,
} from "./types";

const MEM_CAPABILITIES: ReadonlySet<FsCapability> = new Set([
  "read",
  "write",
  "list",
  "stat",
  "mkdir",
  "remove",
  "random-access",
]);

function splitMemPath(path: FsPath): { rootKey: string; relParts: string[] } {
  const parsed = parseFsPath(path);
  if (parsed.providerId !== "mem") {
    throw new FsError("ENOENT", `Path "${path}" does not belong to mem:// provider.`, { path });
  }
  const parts = parsed.inner.split("/").filter(Boolean);
  if (parts.length < 2) {
    throw new FsError("ENOENT", `Invalid mem:// key "${path}".`, { path });
  }
  const rootKey = `mem://${parts[0]}/${parts[1]}`;
  return { rootKey, relParts: parts.slice(2) };
}

function getMemEntryOrThrow(rootKey: string, path: FsPath): StoredEntry {
  const entry = getStoredEntry(rootKey);
  if (!entry) {
    throw new FsError("ENOENT", "Not loaded in this session. Use Browse to pick it again.", {
      path,
    });
  }
  return entry;
}

async function resolveParentDirHandle(
  root: FileSystemDirectoryHandle,
  parts: string[],
  create: boolean,
  origPath: FsPath
): Promise<FileSystemDirectoryHandle> {
  let dir = root;
  for (const part of parts) {
    try {
      dir = await dir.getDirectoryHandle(part, { create });
    } catch (err) {
      throw toFsError(err, origPath);
    }
  }
  return dir;
}

export class MemCompatProvider implements FileSystemProvider {
  readonly id = "mem";
  readonly label = "Session Memory (Legacy Compatibility)";
  readonly scheme = "mem";
  readonly capabilities: ReadonlySet<FsCapability> = MEM_CAPABILITIES;

  /** True when the underlying `mem://` root has a writable FileSystemHandle. */
  isWritable(path: FsPath): boolean {
    try {
      const { rootKey } = splitMemPath(path);
      const entry = getStoredEntry(rootKey);
      return Boolean(entry && entry.handle);
    } catch {
      return false;
    }
  }

  async stat(path: FsPath, opts?: StatOptions): Promise<FsStat> {
    checkAborted(opts?.signal, path);
    const { rootKey, relParts } = splitMemPath(path);
    const entry = getMemEntryOrThrow(rootKey, path);

    if (entry.kind === "file") {
      if (relParts.length > 0) {
        throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      }
      return {
        path: rootKey,
        name: entry.name,
        kind: "file",
        size: entry.file.size,
        mtimeMs: entry.file.lastModified ?? 0,
        readable: true,
        writable: Boolean(entry.handle),
      };
    }

    const rel = relParts.join("/");
    if (!rel) {
      return {
        path: rootKey,
        name: entry.name,
        kind: "dir",
        size: 0,
        mtimeMs: 0,
        readable: true,
        writable: Boolean(entry.handle),
      };
    }

    const file = entry.files.get(rel);
    if (file) {
      return {
        path: `${rootKey}/${rel}`,
        name: relParts[relParts.length - 1],
        kind: "file",
        size: file.size,
        mtimeMs: file.lastModified ?? 0,
        readable: true,
        writable: Boolean(entry.handle),
      };
    }

    const prefix = `${rel}/`;
    const isDir =
      Boolean(entry.emptyDirs?.has(rel)) ||
      [...entry.files.keys()].some((k) => k.startsWith(prefix)) ||
      [...(entry.emptyDirs ?? [])].some((d) => d.startsWith(prefix));
    if (isDir) {
      return {
        path: `${rootKey}/${rel}`,
        name: relParts[relParts.length - 1],
        kind: "dir",
        size: 0,
        mtimeMs: 0,
        readable: true,
        writable: Boolean(entry.handle),
      };
    }

    throw new FsError("ENOENT", `Entry not found: "${path}".`, { path });
  }

  async list(path: FsPath, opts?: ListOptions): Promise<FsDirEntry[]> {
    checkAborted(opts?.signal, path);
    const { rootKey, relParts } = splitMemPath(path);
    const entry = getMemEntryOrThrow(rootKey, path);
    if (entry.kind === "file") {
      throw new FsError("ENOTDIR", `"${entry.name}" is a file, not a folder`, { path });
    }

    const rel = relParts.join("/");
    if (rel && entry.files.has(rel)) {
      throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
    }

    const prefix = rel ? `${rel}/` : "";
    let exists = !rel || Boolean(entry.emptyDirs?.has(rel));
    const seenDirs = new Set<string>();
    const out: FsDirEntry[] = [];

    for (const [fileRel, f] of entry.files) {
      if (prefix && !fileRel.startsWith(prefix)) continue;
      exists = true;
      const tail = fileRel.slice(prefix.length);
      const slash = tail.indexOf("/");
      if (slash === -1) {
        out.push({
          name: tail,
          path: `${rootKey}/${prefix}${tail}`,
          kind: "file",
          size: f.size,
          mtimeMs: f.lastModified ?? 0,
        });
      } else {
        const sub = tail.slice(0, slash);
        if (!seenDirs.has(sub)) {
          seenDirs.add(sub);
          out.push({
            name: sub,
            path: `${rootKey}/${prefix}${sub}`,
            kind: "dir",
          });
        }
      }
    }

    for (const dirRel of entry.emptyDirs ?? []) {
      if (prefix && !dirRel.startsWith(prefix)) continue;
      const tail = dirRel.slice(prefix.length);
      if (!tail) continue;
      exists = true;
      const slash = tail.indexOf("/");
      const sub = slash === -1 ? tail : tail.slice(0, slash);
      if (!seenDirs.has(sub)) {
        seenDirs.add(sub);
        out.push({
          name: sub,
          path: `${rootKey}/${prefix}${sub}`,
          kind: "dir",
        });
      }
    }

    if (!exists) {
      throw new FsError("ENOENT", `Directory not found: "${path}".`, { path });
    }
    return out;
  }

  /** Zero-copy File access for Blob-backed consumers (e.g. HexCompareView). */
  async getFileBlob(path: FsPath, signal?: AbortSignal): Promise<File> {
    checkAborted(signal, path);
    const { rootKey, relParts } = splitMemPath(path);
    const entry = getMemEntryOrThrow(rootKey, path);
    if (entry.kind === "file") {
      if (relParts.length > 0) throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      return entry.file;
    }
    const f = entry.files.get(relParts.join("/"));
    if (!f) throw new FsError("ENOENT", `File not found: "${path}".`, { path });
    return f;
  }

  async read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    checkAborted(opts?.signal, path);
    const { rootKey, relParts } = splitMemPath(path);
    const entry = getMemEntryOrThrow(rootKey, path);

    if (entry.kind === "file") {
      if (relParts.length > 0) {
        throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      }
      return blobToStream(entry.file, {
        offset: opts?.offset,
        length: opts?.length,
        signal: opts?.signal,
        path: entry.file.name,
      });
    }

    const rel = relParts.join("/");
    const file = entry.files.get(rel);
    if (!file) {
      const st = await this.stat(path, { signal: opts?.signal });
      if (st.kind === "dir") {
        throw new FsError("EISDIR", `Cannot read directory as file: "${path}".`, { path });
      }
      throw new FsError("ENOENT", `File not found: "${path}".`, { path });
    }
    return blobToStream(file, {
      offset: opts?.offset,
      length: opts?.length,
      signal: opts?.signal,
      path: file.name,
    });
  }

  async write(
    path: FsPath,
    data: ReadableStream<Uint8Array> | Uint8Array,
    opts?: WriteOptions
  ): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootKey, relParts } = splitMemPath(path);
    const entry = getMemEntryOrThrow(rootKey, path);

    if (!entry.handle) {
      throw new FsError(
        "EACCES",
        "Writing not supported for this folder — use Browse (Chromium) to pick it",
        { path }
      );
    }

    try {
      await ensureWriteAccess(entry.handle, entry.name);
    } catch (e) {
      if (isPermissionError(e)) {
        const denied =
          e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(entry.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(e, path);
    }

    const bytes =
      data instanceof Uint8Array
        ? data
        : await readStreamBytes(data, { signal: opts?.signal });
    checkAborted(opts?.signal, path);

    if (entry.kind === "file") {
      if (relParts.length > 0) {
        throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
      }
      try {
        const writable = await entry.handle.createWritable();
        try {
          const text = new TextDecoder("utf-8").decode(bytes);
          await writable.write(text);
          await writable.close();
        } catch (err) {
          await writable.abort?.().catch(() => {});
          throw err;
        }
      } catch (e) {
        if (isPermissionError(e)) {
          const denied =
            e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(entry.name);
          throw new FsError("EACCES", denied.message, { path, cause: denied });
        }
        throw toFsError(e, path);
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      entry.file = new File([copy], entry.name, { type: "text/plain" });
      touchStoredEntry(rootKey);
      return;
    }

    if (relParts.length === 0) {
      throw new FsError("EISDIR", `Cannot write to directory root "${path}".`, { path });
    }
    const rel = relParts.join("/");
    const fileName = relParts[relParts.length - 1];
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new File([copy], fileName);

    try {
      const parent = await resolveParentDirHandle(entry.handle, relParts.slice(0, -1), false, path);
      const fh = await parent.getFileHandle(fileName, { create: true });
      const writable = await fh.createWritable();
      try {
        await writable.write(blob);
        await writable.close();
      } catch (err) {
        await writable.abort?.().catch(() => {});
        throw err;
      }
    } catch (e) {
      if (isPermissionError(e)) {
        const denied =
          e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(entry.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(e, path);
    }

    entry.files.set(rel, blob);
    touchStoredEntry(rootKey);
  }

  async mkdir(path: FsPath, opts?: MkdirOptions): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootKey, relParts } = splitMemPath(path);
    const entry = getMemEntryOrThrow(rootKey, path);
    if (entry.kind !== "dir") {
      throw new FsError("ENOTDIR", `Not a directory: "${path}".`, { path });
    }
    if (!entry.handle) {
      throw new FsError(
        "EACCES",
        "Writing not supported for this folder — use Browse (Chromium) to pick it",
        { path }
      );
    }
    try {
      await ensureWriteAccess(entry.handle, entry.name);
      if (relParts.length > 0) {
        await resolveParentDirHandle(entry.handle, relParts, true, path);
      }
    } catch (e) {
      if (isPermissionError(e)) {
        const denied =
          e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(entry.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(e, path);
    }
  }

  async remove(path: FsPath, opts?: RemoveOptions): Promise<void> {
    checkAborted(opts?.signal, path);
    const { rootKey, relParts } = splitMemPath(path);
    const entry = getMemEntryOrThrow(rootKey, path);
    if (entry.kind !== "dir" || relParts.length === 0) {
      throw new FsError("EPERM", `Cannot remove root "${path}".`, { path });
    }
    if (!entry.handle) {
      throw new FsError(
        "EACCES",
        "Writing not supported for this folder — use Browse (Chromium) to pick it",
        { path }
      );
    }
    const rel = relParts.join("/");
    try {
      await ensureWriteAccess(entry.handle, entry.name);
      const parent = await resolveParentDirHandle(entry.handle, relParts.slice(0, -1), false, path);
      const name = relParts[relParts.length - 1];
      await parent.removeEntry(name, { recursive: opts?.recursive ?? false });
    } catch (e) {
      if (isPermissionError(e)) {
        const denied =
          e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(entry.name);
        throw new FsError("EACCES", denied.message, { path, cause: denied });
      }
      throw toFsError(e, path);
    }
    removeStoredEntriesForDir(rootKey, rel);
  }
}
