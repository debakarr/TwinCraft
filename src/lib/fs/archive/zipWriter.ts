/**
 * ZIP & ZIP64 writer and entry-level updater (issue #16).
 *
 * - Supports creating ZIPs with `store` or `deflate` (`CompressionStream("deflate-raw")`),
 *   UTF-8 flag bit 11, DOS + Extended Timestamp (`0x5455`), Unix modes, and ZIP64
 *   when sizes/offsets exceed 32-bit bounds or entry counts exceed 65,535.
 * - Supports updating/adding/removing entries in an existing ZIP while copying
 *   unchanged entries' raw compressed bytes directly (no re-compression!).
 * - Refuses updates to encrypted or unsupported-compression archives.
 * - Saves to a new target path by default; in-place overwrite requires explicit
 *   `inPlace: true` and `confirmInPlace: true`.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { checkAborted, FsError } from "../errors";
import { fsRegistry } from "../registry";
import { readStreamBytes } from "../streams";
import type { FsPath, ProviderRegistry } from "../types";
import { createProviderByteSource } from "./byteSource";
import { crc32, deflateRawBytes } from "./codec";
import { normalizeArchiveEntryPath } from "./paths";
import { ArchiveError, type ArchiveProgress } from "./types";
import { invalidateArchiveCache } from "./provider";
import { ZipArchiveReader, type ZipCentralDirRecord } from "./zipReader";

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const FLAG_UTF8 = 0x0800;
const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;

const utf8Encoder = new TextEncoder();

export interface ZipWriteEntry {
  /** Normalized relative path inside the archive (rejected on traversal). */
  path: string;
  kind?: "file" | "dir" | "symlink";
  data?: Uint8Array | string;
  /** Target path for symlink entries. */
  linkTarget?: string;
  mtimeMs?: number;
  mode?: number;
  compression?: "store" | "deflate";
}

export interface CreateZipOptions {
  compression?: "store" | "deflate";
  /** Force ZIP64 headers even for small archives (useful for tests). */
  forceZip64?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ArchiveProgress) => void;
}

function msToDosDateTime(ms: number): { dosTime: number; dosDate: number } {
  const d = new Date(ms || Date.now());
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()));
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = Math.floor(d.getUTCSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  return { dosTime, dosDate };
}

function buildTimestampExtra(mtimeMs: number): Uint8Array {
  const buf = new Uint8Array(9);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 0x5455, true);
  view.setUint16(2, 5, true);
  buf[4] = 0x01; // mtime present
  view.setInt32(5, Math.floor((mtimeMs || Date.now()) / 1000), true);
  return buf;
}

function buildZip64Extra(
  uncompressedSize: number,
  compressedSize: number,
  localOffset?: number
): Uint8Array {
  const parts: bigint[] = [];
  if (uncompressedSize >= UINT32_MAX) parts.push(BigInt(uncompressedSize));
  if (compressedSize >= UINT32_MAX) parts.push(BigInt(compressedSize));
  if (localOffset !== undefined && localOffset >= UINT32_MAX) parts.push(BigInt(localOffset));
  if (parts.length === 0) return new Uint8Array(0);
  const buf = new Uint8Array(4 + parts.length * 8);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 0x0001, true);
  view.setUint16(2, parts.length * 8, true);
  for (let i = 0; i < parts.length; i++) {
    view.setBigUint64(4 + i * 8, parts[i], true);
  }
  return buf;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

interface BuiltCentralEntry {
  nameBytes: Uint8Array;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  externalAttrs: number;
  versionMadeBy: number;
  mtimeMs: number;
  forceZip64: boolean;
}

function encodeLocalHeader(entry: BuiltCentralEntry): Uint8Array {
  const useZ64 =
    entry.forceZip64 ||
    entry.compressedSize >= UINT32_MAX ||
    entry.uncompressedSize >= UINT32_MAX;
  const tsExtra = buildTimestampExtra(entry.mtimeMs);
  const z64Extra = useZ64
    ? (() => {
        const b = new Uint8Array(20);
        const v = new DataView(b.buffer);
        v.setUint16(0, 0x0001, true);
        v.setUint16(2, 16, true);
        v.setBigUint64(4, BigInt(entry.uncompressedSize), true);
        v.setBigUint64(12, BigInt(entry.compressedSize), true);
        return b;
      })()
    : new Uint8Array(0);
  const extra = concatBytes([z64Extra, tsExtra]);

  const header = new Uint8Array(30 + entry.nameBytes.byteLength + extra.byteLength);
  const view = new DataView(header.buffer);
  view.setUint32(0, SIG_LOCAL_FILE, true);
  view.setUint16(4, useZ64 ? 45 : 20, true);
  view.setUint16(6, entry.flags, true);
  view.setUint16(8, entry.method, true);
  view.setUint16(10, entry.dosTime, true);
  view.setUint16(12, entry.dosDate, true);
  view.setUint32(14, entry.crc >>> 0, true);
  view.setUint32(18, useZ64 ? UINT32_MAX : entry.compressedSize, true);
  view.setUint32(22, useZ64 ? UINT32_MAX : entry.uncompressedSize, true);
  view.setUint16(26, entry.nameBytes.byteLength, true);
  view.setUint16(28, extra.byteLength, true);
  header.set(entry.nameBytes, 30);
  header.set(extra, 30 + entry.nameBytes.byteLength);
  return header;
}

function encodeCentralDirAndEocd(
  entries: BuiltCentralEntry[],
  cdOffset: number,
  forceZip64 = false
): Uint8Array {
  const cdChunks: Uint8Array[] = [];
  let cdSize = 0;

  for (const e of entries) {
    const needUncomp64 = e.forceZip64 || e.uncompressedSize >= UINT32_MAX;
    const needComp64 = e.forceZip64 || e.compressedSize >= UINT32_MAX;
    const needOff64 = e.forceZip64 || e.localOffset >= UINT32_MAX;
    const z64Extra =
      e.forceZip64
        ? (() => {
            const b = new Uint8Array(28);
            const v = new DataView(b.buffer);
            v.setUint16(0, 0x0001, true);
            v.setUint16(2, 24, true);
            v.setBigUint64(4, BigInt(e.uncompressedSize), true);
            v.setBigUint64(12, BigInt(e.compressedSize), true);
            v.setBigUint64(20, BigInt(e.localOffset), true);
            return b;
          })()
        : buildZip64Extra(e.uncompressedSize, e.compressedSize, e.localOffset);
    const tsExtra = buildTimestampExtra(e.mtimeMs);
    const extra = concatBytes([z64Extra, tsExtra]);
    const useZ64 = needUncomp64 || needComp64 || needOff64;

    const hdr = new Uint8Array(46 + e.nameBytes.byteLength + extra.byteLength);
    const view = new DataView(hdr.buffer);
    view.setUint32(0, SIG_CENTRAL_DIR, true);
    view.setUint16(4, e.versionMadeBy, true);
    view.setUint16(6, useZ64 ? 45 : 20, true);
    view.setUint16(8, e.flags, true);
    view.setUint16(10, e.method, true);
    view.setUint16(12, e.dosTime, true);
    view.setUint16(14, e.dosDate, true);
    view.setUint32(16, e.crc >>> 0, true);
    view.setUint32(20, needComp64 ? UINT32_MAX : e.compressedSize, true);
    view.setUint32(24, needUncomp64 ? UINT32_MAX : e.uncompressedSize, true);
    view.setUint16(28, e.nameBytes.byteLength, true);
    view.setUint16(30, extra.byteLength, true);
    view.setUint16(32, 0, true); // comment length
    view.setUint16(34, 0, true); // disk number
    view.setUint16(36, 0, true); // internal attrs
    view.setUint32(38, e.externalAttrs >>> 0, true);
    view.setUint32(42, needOff64 ? UINT32_MAX : e.localOffset, true);
    hdr.set(e.nameBytes, 46);
    hdr.set(extra, 46 + e.nameBytes.byteLength);
    cdChunks.push(hdr);
    cdSize += hdr.byteLength;
  }

  const needZip64Eocd =
    forceZip64 ||
    entries.length >= UINT16_MAX ||
    cdSize >= UINT32_MAX ||
    cdOffset >= UINT32_MAX;

  const trailerParts: Uint8Array[] = [];
  if (needZip64Eocd) {
    const zip64EocdOffset = cdOffset + cdSize;
    const z64Eocd = new Uint8Array(56);
    const zv = new DataView(z64Eocd.buffer);
    zv.setUint32(0, SIG_ZIP64_EOCD, true);
    zv.setBigUint64(4, 44n, true);
    zv.setUint16(12, (3 << 8) | 45, true);
    zv.setUint16(14, 45, true);
    zv.setUint32(16, 0, true);
    zv.setUint32(20, 0, true);
    zv.setBigUint64(24, BigInt(entries.length), true);
    zv.setBigUint64(32, BigInt(entries.length), true);
    zv.setBigUint64(40, BigInt(cdSize), true);
    zv.setBigUint64(48, BigInt(cdOffset), true);

    const z64Loc = new Uint8Array(20);
    const lv = new DataView(z64Loc.buffer);
    lv.setUint32(0, SIG_ZIP64_LOCATOR, true);
    lv.setUint32(4, 0, true);
    lv.setBigUint64(8, BigInt(zip64EocdOffset), true);
    lv.setUint32(16, 1, true);

    trailerParts.push(z64Eocd, z64Loc);
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, SIG_EOCD, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, needZip64Eocd ? UINT16_MAX : entries.length, true);
  ev.setUint16(10, needZip64Eocd ? UINT16_MAX : entries.length, true);
  ev.setUint32(12, needZip64Eocd ? UINT32_MAX : cdSize, true);
  ev.setUint32(16, needZip64Eocd ? UINT32_MAX : cdOffset, true);
  ev.setUint16(20, 0, true);
  trailerParts.push(eocd);

  return concatBytes([...cdChunks, ...trailerParts]);
}

async function prepareWriteEntry(
  item: ZipWriteEntry,
  defaultCompression: "store" | "deflate",
  forceZip64: boolean,
  signal?: AbortSignal
): Promise<{
  central: Omit<BuiltCentralEntry, "localOffset">;
  compressedData: Uint8Array;
}> {
  checkAborted(signal, item.path);
  const norm = normalizeArchiveEntryPath(item.path);
  if (!norm) {
    throw new ArchiveError("PATH_TRAVERSAL", `Invalid archive entry path "${item.path}".`, {
      path: item.path,
    });
  }

  const kind = item.kind ?? (norm.isExplicitDir ? "dir" : "file");
  const mtimeMs = item.mtimeMs ?? Date.now();
  const { dosTime, dosDate } = msToDosDateTime(mtimeMs);

  let rawData: Uint8Array;
  let storedName = norm.path;
  let unixMode: number;

  if (kind === "dir") {
    storedName = `${norm.path}/`;
    rawData = new Uint8Array(0);
    unixMode = 0o040000 | ((item.mode ?? 0o755) & 0o7777);
  } else if (kind === "symlink") {
    rawData = utf8Encoder.encode(item.linkTarget ?? "");
    unixMode = 0o120000 | ((item.mode ?? 0o777) & 0o7777);
  } else {
    rawData =
      typeof item.data === "string"
        ? utf8Encoder.encode(item.data)
        : item.data ?? new Uint8Array(0);
    unixMode = 0o100000 | ((item.mode ?? 0o644) & 0o7777);
  }

  const entryCrc = crc32(rawData);
  const compMode =
    kind === "dir" || kind === "symlink" || rawData.byteLength === 0
      ? "store"
      : item.compression ?? defaultCompression;

  let method = 0;
  let compressedData = rawData;
  if (compMode === "deflate") {
    compressedData = await deflateRawBytes(rawData, signal);
    method = 8;
  }

  const nameBytes = utf8Encoder.encode(storedName);
  const externalAttrs = (unixMode << 16) >>> 0;
  const versionMadeBy = (3 << 8) | (forceZip64 ? 45 : 20);

  return {
    central: {
      nameBytes,
      flags: FLAG_UTF8,
      method,
      dosTime,
      dosDate,
      crc: entryCrc,
      compressedSize: compressedData.byteLength,
      uncompressedSize: rawData.byteLength,
      externalAttrs,
      versionMadeBy,
      mtimeMs,
      forceZip64,
    },
    compressedData,
  };
}

/** Build a complete ZIP archive in memory (useful for small archives & tests). */
export async function createZipBytes(
  entries: readonly ZipWriteEntry[],
  opts: CreateZipOptions = {}
): Promise<Uint8Array> {
  const defaultCompression = opts.compression ?? "deflate";
  const forceZip64 = Boolean(opts.forceZip64);
  const chunks: Uint8Array[] = [];
  const centrals: BuiltCentralEntry[] = [];
  let offset = 0;
  let doneBytes = 0;
  const totalBytes = entries.reduce(
    (s, e) => s + (typeof e.data === "string" ? e.data.length : e.data?.byteLength ?? 0),
    0
  );

  for (let i = 0; i < entries.length; i++) {
    checkAborted(opts.signal);
    const item = entries[i];
    const prepared = await prepareWriteEntry(item, defaultCompression, forceZip64, opts.signal);
    const fullCentral: BuiltCentralEntry = { ...prepared.central, localOffset: offset };
    const localHdr = encodeLocalHeader(fullCentral);
    chunks.push(localHdr, prepared.compressedData);
    offset += localHdr.byteLength + prepared.compressedData.byteLength;
    centrals.push(fullCentral);
    doneBytes += fullCentral.uncompressedSize;
    opts.onProgress?.({
      doneEntries: i + 1,
      totalEntries: entries.length,
      doneBytes,
      totalBytes,
      currentPath: item.path,
    });
  }

  chunks.push(encodeCentralDirAndEocd(centrals, offset, forceZip64));
  return concatBytes(chunks);
}

export interface ZipUpdateMutations {
  /** Entries to add or overwrite. */
  upsert?: readonly ZipWriteEntry[];
  /** Relative archive paths to delete (exact file or directory prefix). */
  remove?: readonly string[];
}

export interface UpdateZipOptions {
  /** Source ZIP archive `FsPath`. */
  sourceArchivePath: FsPath;
  /**
   * Destination ZIP `FsPath`. By default callers supply a new file path.
   * Overwriting `sourceArchivePath` in place requires `confirmInPlace: true`.
   */
  destinationArchivePath?: FsPath;
  /** Must be explicitly `true` to allow overwriting `sourceArchivePath` in place. */
  confirmInPlace?: boolean;
  mutations: ZipUpdateMutations;
  compression?: "store" | "deflate";
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  onProgress?: (progress: ArchiveProgress) => void;
}

/**
 * Update an existing ZIP archive by adding, updating, or removing entries.
 *
 * - Refuses archives containing encrypted entries or unsupported compression.
 * - Stream-copies unchanged entries' raw compressed payloads without re-compressing.
 * - Writes atomically through the destination `FileSystemProvider` (saving to a
 *   new path by default; in-place overwrite requires `confirmInPlace: true`).
 */
export async function updateZipArchive(opts: UpdateZipOptions): Promise<FsPath> {
  const registry = opts.registry ?? fsRegistry;
  const signal = opts.signal;
  checkAborted(signal, opts.sourceArchivePath);

  const destPath = opts.destinationArchivePath ?? opts.sourceArchivePath;
  const isInPlace = destPath === opts.sourceArchivePath;
  if (isInPlace && !opts.confirmInPlace) {
    throw new ArchiveError(
      "READ_ONLY",
      "In-place ZIP updates require explicit confirmation (confirmInPlace: true). Provide a destinationArchivePath to save a new copy.",
      { path: destPath }
    );
  }

  const { provider: srcProvider, path: canonicalSrc } = registry.resolve(opts.sourceArchivePath);
  const { provider: dstProvider, path: canonicalDst } = registry.resolve(destPath);
  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new FsError("EPERM", `Destination provider "${dstProvider.label}" is read-only.`, {
      path: canonicalDst,
    });
  }

  const byteSource = await createProviderByteSource(srcProvider, canonicalSrc, signal);
  const reader = new ZipArchiveReader(byteSource, { signal });

  try {
    const existingRecords = await reader.getRecords(signal);
    // Refuse updates to encrypted or unsupported-compression archives
    for (const rec of existingRecords) {
      if (rec.entry.encrypted) {
        throw new ArchiveError(
          "ENCRYPTED",
          `Cannot modify encrypted ZIP archive "${opts.sourceArchivePath}".`,
          { path: opts.sourceArchivePath }
        );
      }
      if (rec.compressionMethod !== 0 && rec.compressionMethod !== 8) {
        throw new ArchiveError(
          "UNSUPPORTED_COMPRESSION",
          `Cannot modify ZIP archive containing unsupported compression "${rec.entry.compression}" on "${rec.entry.path}".`,
          { path: opts.sourceArchivePath }
        );
      }
    }

    const removeSet = new Set<string>();
    for (const rawDel of opts.mutations.remove ?? []) {
      const norm = normalizeArchiveEntryPath(rawDel, destPath);
      if (norm) removeSet.add(norm.path);
    }

    const upsertByPath = new Map<string, ZipWriteEntry>();
    for (const item of opts.mutations.upsert ?? []) {
      const norm = normalizeArchiveEntryPath(item.path, destPath);
      if (!norm) {
        throw new ArchiveError("PATH_TRAVERSAL", `Invalid entry path "${item.path}".`, {
          path: item.path,
        });
      }
      upsertByPath.set(norm.path, { ...item, path: norm.path });
    }

    const isRemoved = (p: string): boolean => {
      if (removeSet.has(p)) return true;
      for (const del of removeSet) {
        if (p.startsWith(del + "/")) return true;
      }
      return false;
    };

    const keptRecords: ZipCentralDirRecord[] = [];
    for (const rec of existingRecords) {
      if (isRemoved(rec.entry.path)) continue;
      if (upsertByPath.has(rec.entry.path)) continue;
      keptRecords.push(rec);
    }

    const upserts = [...upsertByPath.values()];
    const totalEntries = keptRecords.length + upserts.length;
    const defaultCompression = opts.compression ?? "deflate";

    // Stream output directly into dstProvider.write() so large unchanged entries
    // are copied in chunks without loading the entire archive into memory.
    const outStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          const centrals: BuiltCentralEntry[] = [];
          let offset = 0;
          let doneEntries = 0;
          let doneBytes = 0;
          const totalBytes =
            keptRecords.reduce((s, r) => s + r.compressedSize, 0) +
            upserts.reduce(
              (s, e) => s + (typeof e.data === "string" ? e.data.length : e.data?.byteLength ?? 0),
              0
            );

          // 1. Copy unchanged entries raw (preserving compression, CRC-32, mode, mtime)
          for (const rec of keptRecords) {
            checkAborted(signal, rec.entry.path);
            const storedName = rec.entry.kind === "dir" ? `${rec.entry.path}/` : rec.entry.path;
            const nameBytes = utf8Encoder.encode(storedName);
            const central: BuiltCentralEntry = {
              nameBytes,
              flags: (rec.flags & ~0x0008) | FLAG_UTF8, // clear data-descriptor bit since header has exact sizes
              method: rec.compressionMethod,
              dosTime: rec.dosTime,
              dosDate: rec.dosDate,
              crc: rec.crc32,
              compressedSize: rec.compressedSize,
              uncompressedSize: rec.uncompressedSize,
              localOffset: offset,
              externalAttrs: rec.externalAttrs,
              versionMadeBy: rec.versionMadeBy,
              mtimeMs: rec.entry.mtimeMs ?? Date.now(),
              forceZip64: false,
            };
            const localHdr = encodeLocalHeader(central);
            controller.enqueue(localHdr);
            offset += localHdr.byteLength;

            if (rec.compressedSize > 0) {
              const rawStream = await reader.readRawEntryStream(rec, signal);
              const rawReader = rawStream.getReader();
              try {
                while (true) {
                  checkAborted(signal, rec.entry.path);
                  const { done, value } = await rawReader.read();
                  if (done) break;
                  if (value && value.byteLength > 0) {
                    controller.enqueue(value);
                    offset += value.byteLength;
                    doneBytes += value.byteLength;
                  }
                }
              } finally {
                rawReader.releaseLock();
              }
            }

            centrals.push(central);
            doneEntries++;
            opts.onProgress?.({
              doneEntries,
              totalEntries,
              doneBytes,
              totalBytes,
              currentPath: rec.entry.path,
            });
          }

          // 2. Write added / updated entries
          for (const item of upserts) {
            checkAborted(signal, item.path);
            const prepared = await prepareWriteEntry(item, defaultCompression, false, signal);
            const central: BuiltCentralEntry = { ...prepared.central, localOffset: offset };
            const localHdr = encodeLocalHeader(central);
            controller.enqueue(localHdr);
            offset += localHdr.byteLength;
            if (prepared.compressedData.byteLength > 0) {
              controller.enqueue(prepared.compressedData);
              offset += prepared.compressedData.byteLength;
            }
            centrals.push(central);
            doneEntries++;
            doneBytes += central.uncompressedSize;
            opts.onProgress?.({
              doneEntries,
              totalEntries,
              doneBytes,
              totalBytes,
              currentPath: item.path,
            });
          }

          // 3. Emit Central Directory + EOCD
          controller.enqueue(encodeCentralDirAndEocd(centrals, offset, false));
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });

    // If writing in place on providers where reading and writing simultaneously
    // could conflict, buffer stream only when in-place and small, or rely on atomic staging.
    // Our providers stage writes atomically (temp file / memory staging), so streaming works cleanly;
    // however, on some FSAA implementations we collect only if inPlace to avoid file lock contention.
    if (isInPlace) {
      const staged = await readStreamBytes(outStream, { signal });
      await dstProvider.write(canonicalDst, staged, { signal });
    } else {
      await dstProvider.write(canonicalDst, outStream, { signal });
    }

    invalidateArchiveCache(canonicalDst);
    return canonicalDst;
  } finally {
    await reader.close();
  }
}
