import { getStoredEntry, replaceStoredFile } from "@/lib/fileStore";
import { ensureWriteAccess, isPermissionError, WritePermissionDeniedError } from "@/lib/permissions";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { isPathWritable, resolvePathToBlob, writePath } from "@/lib/fs";
import type { BytePatch, HexSource } from "./types";

const SAVE_STREAM_CHUNK_BYTES = 1024 * 1024; // 1 MiB
/** Files up to this size are patched fully in memory before the provider overwrites them. */
const PROVIDER_IN_MEMORY_MAX_BYTES = 16 * 1024 * 1024;

export interface HexEditState {
  /** offset -> current patched byte */
  patches: Map<number, number>;
  /** offset -> original byte from disk/file before editing */
  originals: Map<number, number>;
  undoStack: BytePatch[][];
  redoStack: BytePatch[][];
}

export function createHexEditState(): HexEditState {
  return {
    patches: new Map(),
    originals: new Map(),
    undoStack: [],
    redoStack: [],
  };
}

/**
 * Validate and apply a single overwrite byte edit.
 * Throws a `RangeError` if offset or byte value is invalid so files can never be corrupted.
 */
export function applyOverwritePatch(
  state: HexEditState,
  offset: number,
  oldByte: number,
  newByte: number,
  fileSize: number
): HexEditState {
  if (!Number.isInteger(offset) || offset < 0 || offset >= fileSize) {
    throw new RangeError(
      `Byte edit offset ${offset} is out of range for file of size ${fileSize}.`
    );
  }
  if (!Number.isInteger(newByte) || newByte < 0 || newByte > 255) {
    throw new RangeError(`Byte value ${newByte} must be an integer between 0 and 255.`);
  }
  const current = state.patches.get(offset) ?? (oldByte & 0xff);
  if (current === newByte) return state;

  const patches = new Map(state.patches);
  const originals = new Map(state.originals);
  if (!originals.has(offset)) {
    originals.set(offset, oldByte & 0xff);
  }
  const orig = originals.get(offset)!;
  if (newByte === orig) {
    patches.delete(offset);
  } else {
    patches.set(offset, newByte);
  }

  return {
    patches,
    originals,
    undoStack: [...state.undoStack, [{ offset, oldByte: current, newByte }]],
    redoStack: [],
  };
}

export function undoHexPatch(state: HexEditState): HexEditState {
  if (state.undoStack.length === 0) return state;
  const lastOp = state.undoStack[state.undoStack.length - 1];
  const patches = new Map(state.patches);

  for (let i = lastOp.length - 1; i >= 0; i--) {
    const p = lastOp[i];
    const orig = state.originals.get(p.offset);
    if (orig !== undefined && p.oldByte === orig) {
      patches.delete(p.offset);
    } else {
      patches.set(p.offset, p.oldByte);
    }
  }

  return {
    patches,
    originals: new Map(state.originals),
    undoStack: state.undoStack.slice(0, -1),
    redoStack: [...state.redoStack, lastOp],
  };
}

export function redoHexPatch(state: HexEditState): HexEditState {
  if (state.redoStack.length === 0) return state;
  const nextOp = state.redoStack[state.redoStack.length - 1];
  const patches = new Map(state.patches);

  for (const p of nextOp) {
    const orig = state.originals.get(p.offset);
    if (orig !== undefined && p.newByte === orig) {
      patches.delete(p.offset);
    } else {
      patches.set(p.offset, p.newByte);
    }
  }

  return {
    patches,
    originals: new Map(state.originals),
    undoStack: [...state.undoStack, nextOp],
    redoStack: state.redoStack.slice(0, -1),
  };
}

/** Return sorted list of pending overwrite patches for the pre-save review dialog. */
export function getPendingPatches(state: HexEditState): BytePatch[] {
  const out: BytePatch[] = [];
  for (const [offset, newByte] of state.patches) {
    const oldByte = state.originals.get(offset) ?? 0;
    if (newByte !== oldByte) {
      out.push({ offset, oldByte, newByte });
    }
  }
  out.sort((a, b) => a.offset - b.offset);
  return out;
}

/** Validate every patch against `fileSize` before writing any bytes. */
export function validatePatches(patches: readonly BytePatch[], fileSize: number): void {
  for (const p of patches) {
    if (!Number.isInteger(p.offset) || p.offset < 0 || p.offset >= fileSize) {
      throw new RangeError(
        `Refusing to write out-of-range byte offset 0x${p.offset.toString(16)} (file size ${fileSize}).`
      );
    }
    if (!Number.isInteger(p.newByte) || p.newByte < 0 || p.newByte > 255) {
      throw new RangeError(`Invalid byte value ${p.newByte} at offset 0x${p.offset.toString(16)}.`);
    }
  }
}

/**
 * Group sparse patches into contiguous changed runs so chunk-level writes only
 * touch modified regions.
 */
export function groupPatchRuns(
  patches: readonly BytePatch[]
): Array<{ offset: number; bytes: Uint8Array<ArrayBuffer> }> {
  if (patches.length === 0) return [];
  const sorted = [...patches].sort((a, b) => a.offset - b.offset);
  const runs: Array<{ offset: number; bytes: Uint8Array<ArrayBuffer> }> = [];
  let start = sorted[0].offset;
  let buf: number[] = [sorted[0].newByte & 0xff];

  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i];
    if (p.offset === start + buf.length) {
      buf.push(p.newByte & 0xff);
    } else if (p.offset === start + buf.length - 1) {
      buf[buf.length - 1] = p.newByte & 0xff;
    } else {
      runs.push({ offset: start, bytes: new Uint8Array(buf) });
      start = p.offset;
      buf = [p.newByte & 0xff];
    }
  }
  runs.push({ offset: start, bytes: new Uint8Array(buf) });
  return runs;
}

/**
 * Apply patches to a `HexSource` into a new `Uint8Array` (for small/medium files and tests).
 */
export async function materializePatchedBytes(
  source: HexSource,
  patches: readonly BytePatch[]
): Promise<Uint8Array> {
  validatePatches(patches, source.size);
  const out = new Uint8Array(source.size);
  let pos = 0;
  while (pos < source.size) {
    const chunk = await source.read(pos, SAVE_STREAM_CHUNK_BYTES);
    if (chunk.byteLength === 0) break;
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  for (const p of patches) {
    out[p.offset] = p.newByte & 0xff;
  }
  return out;
}

export interface SaveHexResult {
  mode: "handle" | "picker" | "download" | "cancelled";
  atomic: boolean;
  bytesWritten: number;
}

/** Check whether a stored file key has a writable handle (provider write capability). */
export function canWriteHexFile(key: string): boolean {
  if (!key) return false;
  const entry = getStoredEntry(key);
  if (entry) return Boolean(entry.kind === "file" && entry.handle);
  try {
    return isPathWritable(key);
  } catch {
    return false;
  }
}

/** Save patches to a provider path (`browser://`, `desktop://`, ...) that has no legacy stored entry. */
async function saveHexPatchesViaProvider(
  key: string,
  patches: readonly BytePatch[]
): Promise<SaveHexResult> {
  if (!isPathWritable(key)) {
    throw new Error("File is not loaded in this session. Use Browse to pick it again.");
  }
  const { blob, size } = await resolvePathToBlob(key);
  validatePatches(patches, size);
  if (patches.length === 0) return { mode: "handle", atomic: true, bytesWritten: 0 };

  const patchMap = new Map<number, number>();
  for (const p of patches) patchMap.set(p.offset, p.newByte & 0xff);
  const apply = (buf: Uint8Array, start: number) => {
    for (const [off, val] of patchMap) {
      if (off >= start && off < start + buf.byteLength) buf[off - start] = val;
    }
    return buf;
  };

  try {
    if (size <= PROVIDER_IN_MEMORY_MAX_BYTES) {
      const bytes = apply(new Uint8Array(await blob.arrayBuffer()), 0);
      await writePath(key, bytes);
    } else {
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset >= size) {
            controller.close();
            return;
          }
          const end = Math.min(size, offset + SAVE_STREAM_CHUNK_BYTES);
          controller.enqueue(apply(new Uint8Array(await blob.slice(offset, end).arrayBuffer()), offset));
          offset = end;
        },
      });
      await writePath(key, stream);
    }
  } catch (e) {
    if (isPermissionError(e)) throw new WritePermissionDeniedError(key);
    throw e;
  }
  return { mode: "handle", atomic: true, bytesWritten: size };
}

async function streamPatchedFileToWritable(
  file: File,
  patches: readonly BytePatch[],
  writable: FileSystemWritableFileStream
): Promise<number> {
  const patchMap = new Map<number, number>();
  for (const p of patches) patchMap.set(p.offset, p.newByte & 0xff);

  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(file.size, offset + SAVE_STREAM_CHUNK_BYTES);
    const buf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    for (const [pOff, pVal] of patchMap) {
      if (pOff >= offset && pOff < end) {
        buf[pOff - offset] = pVal;
      }
    }
    await writable.write(new Blob([buf]));
    offset = end;
  }
  return file.size;
}

function downloadBinaryBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Safely write pending overwrite byte patches for a stored file key.
 * - Enforces session lock (`assertSessionUnlocked`).
 * - Validates every patch range before writing.
 * - Uses atomic `FileSystemFileHandle.createWritable` (write temp + rename on close)
 *   when a handle is present, writing only changed runs on large files when supported.
 * - Refreshes the `fileStore` entry after a successful save.
 */
export async function saveHexPatches(
  key: string,
  patches: readonly BytePatch[],
  opts: { locked?: boolean } = {}
): Promise<SaveHexResult> {
  assertSessionUnlocked(opts.locked);
  let entry = getStoredEntry(key);
  if (!entry) {
    // Provider path (`browser://`, `desktop://`, ...). Try a direct provider write; on any
    // non-permission failure fall through to the Save-As flow below (never overwrite silently).
    if (isPathWritable(key)) {
      try {
        return await saveHexPatchesViaProvider(key, patches);
      } catch (e) {
        if (isPermissionError(e) || e instanceof WritePermissionDeniedError) throw e;
      }
    }
    const r = await resolvePathToBlob(key);
    entry = {
      kind: "file",
      name: r.name,
      file: r.blob instanceof File ? r.blob : new File([r.blob], r.name, { lastModified: r.mtimeMs }),
    };
  }
  if (entry.kind !== "file") {
    throw new Error("File is not loaded in this session. Use Browse to pick it again.");
  }
  const file = entry.file;
  validatePatches(patches, file.size);
  if (patches.length === 0) {
    return { mode: "handle", atomic: true, bytesWritten: 0 };
  }

  // 1. Direct atomic write through the existing FileSystemFileHandle.
  if (entry.handle) {
    await ensureWriteAccess(entry.handle, entry.name);
    try {
      const runs = groupPatchRuns(patches);
      // For large files (> 16 MiB), write only changed byte runs via keepExistingData.
      if (file.size > 16 * 1024 * 1024) {
        const writable = await entry.handle.createWritable({ keepExistingData: true });
        let written = 0;
        try {
          for (const run of runs) {
            await writable.write({ type: "write", position: run.offset, data: run.bytes });
            written += run.bytes.byteLength;
          }
          await writable.close();
        } catch (e) {
          await writable.abort().catch(() => {});
          throw e;
        }
        const refreshed = await entry.handle.getFile();
        replaceStoredFile(key, refreshed);
        return { mode: "handle", atomic: true, bytesWritten: written };
      }

      const writable = await entry.handle.createWritable();
      try {
        const written = await streamPatchedFileToWritable(file, patches, writable);
        await writable.close();
        const refreshed =
          typeof entry.handle.getFile === "function" ? await entry.handle.getFile() : null;
        if (refreshed) {
          replaceStoredFile(key, refreshed);
        } else {
          // Rebuild File snapshot in memory for mock handles that don't reflect writes.
          const buf = new Uint8Array(await file.arrayBuffer());
          for (const p of patches) buf[p.offset] = p.newByte & 0xff;
          replaceStoredFile(
            key,
            new File([buf], entry.name, { type: file.type, lastModified: Date.now() })
          );
        }
        return { mode: "handle", atomic: true, bytesWritten: written };
      } catch (e) {
        await writable.abort().catch(() => {});
        throw e;
      }
    } catch (e) {
      if (isPermissionError(e)) {
        throw e instanceof WritePermissionDeniedError
          ? e
          : new WritePermissionDeniedError(entry.name);
      }
      throw e;
    }
  }

  // 2. Save-As picker when no handle was granted.
  if ("showSaveFilePicker" in window) {
    let handle: FileSystemFileHandle | undefined;
    try {
      handle = await (
        window as unknown as {
          showSaveFilePicker: (opts: object) => Promise<FileSystemFileHandle>;
        }
      ).showSaveFilePicker({ suggestedName: entry.name });
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") {
        return { mode: "cancelled", atomic: false, bytesWritten: 0 };
      }
      throw e;
    }
    if (handle) {
      const writable = await handle.createWritable();
      try {
        const written = await streamPatchedFileToWritable(file, patches, writable);
        await writable.close();
        const savedFile = await handle.getFile();
        replaceStoredFile(key, savedFile);
        return { mode: "picker", atomic: true, bytesWritten: written };
      } catch (e) {
        await writable.abort().catch(() => {});
        throw e;
      }
    }
  }

  // 3. Non-atomic browser download fallback (only for <= 64 MiB).
  if (file.size > 64 * 1024 * 1024) {
    throw new Error(
      "Cannot save edits to files larger than 64 MB without a writable file handle. Pick the file directly with Browse."
    );
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  for (const p of patches) bytes[p.offset] = p.newByte & 0xff;
  const updated = new File([bytes], entry.name, {
    type: file.type || "application/octet-stream",
    lastModified: Date.now(),
  });
  downloadBinaryBlob(entry.name, updated);
  replaceStoredFile(key, updated);
  return { mode: "download", atomic: false, bytesWritten: bytes.byteLength };
}

/**
 * Full-rewrite stream save for opt-in insert/delete byte edits.
 * Builds a new binary File by applying a single insert or delete operation
 * and writes it cleanly through the handle or save picker.
 */
export async function applyInsertOrDeleteByte(
  key: string,
  op: { kind: "insert"; offset: number; value: number } | { kind: "delete"; offset: number },
  opts: { locked?: boolean } = {}
): Promise<SaveHexResult> {
  assertSessionUnlocked(opts.locked);
  const entry = getStoredEntry(key);
  if (!entry || entry.kind !== "file") {
    throw new Error("File is not loaded in this session.");
  }
  const file = entry.file;
  if (file.size > 64 * 1024 * 1024) {
    throw new Error("Insert/delete byte rewriting is limited to files up to 64 MB.");
  }
  if (op.kind === "insert") {
    if (!Number.isInteger(op.offset) || op.offset < 0 || op.offset > file.size) {
      throw new RangeError(`Insert offset ${op.offset} out of range.`);
    }
    if (!Number.isInteger(op.value) || op.value < 0 || op.value > 255) {
      throw new RangeError(`Insert byte value ${op.value} out of range.`);
    }
  } else {
    if (!Number.isInteger(op.offset) || op.offset < 0 || op.offset >= file.size) {
      throw new RangeError(`Delete offset ${op.offset} out of range.`);
    }
  }

  const orig = new Uint8Array(await file.arrayBuffer());
  const next =
    op.kind === "insert"
      ? new Uint8Array(orig.byteLength + 1)
      : new Uint8Array(orig.byteLength - 1);

  if (op.kind === "insert") {
    next.set(orig.subarray(0, op.offset), 0);
    next[op.offset] = op.value & 0xff;
    next.set(orig.subarray(op.offset), op.offset + 1);
  } else {
    next.set(orig.subarray(0, op.offset), 0);
    next.set(orig.subarray(op.offset + 1), op.offset);
  }

  if (entry.handle) {
    await ensureWriteAccess(entry.handle, entry.name);
    const writable = await entry.handle.createWritable();
    try {
      await writable.write(new Blob([next]));
      await writable.close();
    } catch (e) {
      await writable.abort().catch(() => {});
      throw e;
    }
    const refreshed =
      typeof entry.handle.getFile === "function" ? await entry.handle.getFile() : null;
    replaceStoredFile(
      key,
      refreshed ??
        new File([next], entry.name, {
          type: file.type || "application/octet-stream",
          lastModified: Date.now(),
        })
    );
    return { mode: "handle", atomic: true, bytesWritten: next.byteLength };
  }

  const updated = new File([next], entry.name, {
    type: file.type || "application/octet-stream",
    lastModified: Date.now(),
  });
  replaceStoredFile(key, updated);
  return { mode: "download", atomic: false, bytesWritten: next.byteLength };
}
