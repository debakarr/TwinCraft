import {
  inputRefDisplayName,
  inputRefToPath,
  providerOfPath,
  type InputRef,
} from "@/lib/compare/request";
import { formatBytes, formatTimestamp } from "@/lib/format";
import { isBinarySample, resolveFormat, rulesFor } from "@/lib/formats";
import {
  FsError,
  checkAborted,
  crc32Finalize,
  crc32Init,
  crc32Update,
  fsRegistry,
  isArchivePath,
  isFsError,
  isProviderPath,
  openArchiveReader,
  readPathBytes,
  readPathSample,
  readPathStream,
  statPath,
  type FsStat,
  type ProviderRegistry,
} from "@/lib/fs";
import { extractVersionInfo } from "@/lib/folder/version";
import { parseImageMetadata } from "@/lib/picture/metadata";
import { decodeText } from "@/lib/text";
import { countLines, countWords, summarizeRules } from "@/lib/views/details";

export type FileInfoKind = "file" | "folder" | "symlink" | "archive-entry" | "unknown";
export type HashAlgorithm = "crc32" | "sha256" | "md5";

export interface FileHashEntry {
  algorithm: HashAlgorithm;
  value: string;
}

export interface FileInfo {
  ref: InputRef;
  displayName: string;
  logicalPath: string;
  provider: string;
  kind: FileInfoKind;
  size: number | null;
  timestamps: {
    created?: number;
    modified?: number;
    accessed?: number;
  };
  permissions?: {
    mode?: number;
    modeText?: string;
    owner?: string;
    group?: string;
    readonly?: boolean;
  };
  attributes?: Record<string, string | number | boolean>;
  symlinkTarget?: string;
  encoding?: {
    charset: string;
    bom: boolean;
    confidence?: number;
  };
  lineEndings?: {
    kind: "lf" | "crlf" | "cr" | "mixed" | "none";
    counts?: { lf: number; crlf: number; cr: number };
    trailingNewline: boolean;
  };
  textStats?: {
    lines: number;
    words: number;
    characters: number;
    bytes: number;
  };
  format?: {
    id: string;
    name: string;
    view: string;
    rulesSummary: string;
  };
  hashes?: FileHashEntry[];
  image?: { width: number; height: number; format: string; colorSpace?: string };
  archive?: { entries: number; uncompressedBytes?: number; format: string };
  version?: { company?: string; product?: string; version?: string };
  /** Fields the provider cannot supply. */
  unavailable?: string[];
  /** Human-readable explanations per unavailable field key (never fabricated). */
  unavailableReasons?: Record<string, string>;
  /** True when text stats require streaming because the file exceeds inline threshold. */
  textStatsDeferred?: boolean;
  /** Non-fatal error message if the entry could not be inspected. */
  error?: string;
}

export interface HashStreamProgress {
  bytesProcessed: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface FileInfoDiffRow {
  key: string;
  label: string;
  leftValue: string | null;
  rightValue: string | null;
  leftUnavailableReason?: string;
  rightUnavailableReason?: string;
  differs: boolean;
  diffNote?: string;
  copyableLeft?: string;
  copyableRight?: string;
}

/** Files up to 64 KiB compute text stats immediately; larger files stream on demand. */
export const INLINE_TEXT_STATS_LIMIT = 64 * 1024;
/** Bounded header read for immediate inspection (never reads whole large files). */
export const INSPECT_HEADER_BYTES = 8192;
/** Bounded header read for image metadata parsing (64 KiB covers PNG/JPEG/GIF/WebP/BMP/EXIF). */
const IMAGE_HEADER_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// Incremental Streaming SHA-256 (FIPS 180-4, O(1) memory, chunked)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class StreamingSha256 {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;
  private readonly block = new Uint8Array(64);
  private readonly blockView = new DataView(this.block.buffer);
  private readonly w = new Uint32Array(64);
  private blockLen = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): void {
    let offset = 0;
    this.totalBytes += chunk.byteLength;

    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, chunk.byteLength);
      this.block.set(chunk.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.compress(this.blockView, 0);
        this.blockLen = 0;
      }
    }

    if (chunk.byteLength - offset >= 64) {
      const chunkView = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      while (chunk.byteLength - offset >= 64) {
        this.compress(chunkView, offset);
        offset += 64;
      }
    }

    if (offset < chunk.byteLength) {
      const rem = chunk.subarray(offset);
      this.block.set(rem, 0);
      this.blockLen = rem.byteLength;
    }
  }

  digestHex(): string {
    const bitLenHi = Math.floor((this.totalBytes * 8) / 0x100000000);
    const bitLenLo = (this.totalBytes * 8) >>> 0;

    this.block[this.blockLen++] = 0x80;
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compress(this.blockView, 0);
      this.blockLen = 0;
    }
    this.block.fill(0, this.blockLen, 56);
    this.blockView.setUint32(56, bitLenHi, false);
    this.blockView.setUint32(60, bitLenLo, false);
    this.compress(this.blockView, 0);

    return [this.h0, this.h1, this.h2, this.h3, this.h4, this.h5, this.h6, this.h7]
      .map((x) => x.toString(16).padStart(8, "0"))
      .join("");
  }

  private compress(view: DataView, off: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const x15 = w[i - 15];
      const s0 = ((x15 >>> 7) | (x15 << 25)) ^ ((x15 >>> 18) | (x15 << 14)) ^ (x15 >>> 3);
      const x2 = w[i - 2];
      const s1 = ((x2 >>> 17) | (x2 << 15)) ^ ((x2 >>> 19) | (x2 << 13)) ^ (x2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }
}

/** Format a Unix mode bitmask into symbolic permissions (e.g. `0644 (-rw-r--r--)`). */
export function formatPosixMode(mode: number, kind: FileInfoKind): string {
  const perms = mode & 0o7777;
  const octal = `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
  const prefix = kind === "folder" ? "d" : kind === "symlink" ? "l" : "-";
  const triad = (shift: number, specialBit: number, specialLower: string, specialUpper: string) => {
    const r = (perms & (4 << shift)) !== 0 ? "r" : "-";
    const w = (perms & (2 << shift)) !== 0 ? "w" : "-";
    const xBit = (perms & (1 << shift)) !== 0;
    const sBit = (perms & specialBit) !== 0;
    const x = sBit ? (xBit ? specialLower : specialUpper) : xBit ? "x" : "-";
    return r + w + x;
  };
  const sym =
    prefix +
    triad(6, 0o4000, "s", "S") +
    triad(3, 0o2000, "s", "S") +
    triad(0, 0o1000, "t", "T");
  return `${octal} (${sym})`;
}

function providerReasonLabel(providerId: string): string {
  switch (providerId) {
    case "browser":
    case "mem":
    case "input":
      return "The browser provider";
    case "desktop":
      return "The desktop provider";
    case "memory":
      return "The in-memory provider";
    default:
      if (providerId.includes("+")) return "The archive provider";
      return `The "${providerId}" provider`;
  }
}

function mapEncodingConfidence(c: string): number {
  switch (c) {
    case "bom":
    case "explicit":
      return 1;
    case "high":
      return 0.9;
    case "medium":
      return 0.7;
    case "low":
      return 0.4;
    default:
      return 0.5;
  }
}

function mapLineEndings(
  counts: { "\n": number; "\r\n": number; "\r": number },
  mixed: boolean,
  finalNewline: boolean
): NonNullable<FileInfo["lineEndings"]> {
  const lf = counts["\n"];
  const crlf = counts["\r\n"];
  const cr = counts["\r"];
  const total = lf + crlf + cr;
  let kind: "lf" | "crlf" | "cr" | "mixed" | "none";
  if (total === 0) kind = "none";
  else if (mixed) kind = "mixed";
  else if (crlf > 0) kind = "crlf";
  else if (cr > 0) kind = "cr";
  else kind = "lf";

  return {
    kind,
    counts: { lf, crlf, cr },
    trailingNewline: finalNewline,
  };
}

function mapStatKind(st: FsStat, path: string): FileInfoKind {
  if (isArchivePath(path)) {
    return st.kind === "dir" ? "folder" : "archive-entry";
  }
  switch (st.kind) {
    case "file":
      return "file";
    case "dir":
      return "folder";
    case "symlink":
      return "symlink";
    default:
      return "unknown";
  }
}

export interface InspectFileInfoOptions {
  registry?: ProviderRegistry;
  signal?: AbortSignal;
}

/**
 * Inspect fast metadata for an `InputRef` via `@/lib/fs`.
 *
 * Guarantees:
 * - Never blocks on hash computation.
 * - Never reads entire large files (`> 64 KiB` only reads an 8 KiB header;
 *   images read up to 64 KiB header).
 * - Never fabricates missing fields; records explicit reasons in `unavailableReasons`.
 */
export async function inspectFileInfo(
  ref: InputRef,
  opts?: InspectFileInfoOptions
): Promise<FileInfo> {
  const registry = opts?.registry ?? fsRegistry;
  const rawPath = inputRefToPath(ref).trim();
  const display = inputRefDisplayName(ref);
  const providerId = providerOfPath(rawPath);
  const provLabel = providerReasonLabel(providerId);

  const unavailable: string[] = [];
  const unavailableReasons: Record<string, string> = {};
  const markUnavailable = (field: string, reason: string) => {
    if (!unavailable.includes(field)) unavailable.push(field);
    unavailableReasons[field] = reason;
  };

  if (!rawPath || !isProviderPath(rawPath)) {
    markUnavailable("size", "Path is not backed by an accessible filesystem provider.");
    markUnavailable("timestamps", "Path is not backed by an accessible filesystem provider.");
    markUnavailable("permissions", "Path is not backed by an accessible filesystem provider.");
    return {
      ref,
      displayName: display || rawPath || "(none)",
      logicalPath: rawPath,
      provider: providerId,
      kind: "unknown",
      size: null,
      timestamps: {},
      unavailable,
      unavailableReasons,
      error: rawPath ? `Cannot inspect "${display || rawPath}": unsupported or inaccessible path.` : "No path specified.",
    };
  }

  let st: FsStat;
  try {
    st = await statPath(rawPath, { followSymlinks: false, signal: opts?.signal }, registry);
  } catch (err) {
    checkAborted(opts?.signal, rawPath);
    const msg = isFsError(err) ? err.message : err instanceof Error ? err.message : String(err);
    markUnavailable("size", msg);
    markUnavailable("timestamps", msg);
    markUnavailable("permissions", msg);
    return {
      ref,
      displayName: display || rawPath,
      logicalPath: rawPath,
      provider: providerId,
      kind: "unknown",
      size: null,
      timestamps: {},
      unavailable,
      unavailableReasons,
      error: msg,
    };
  }

  const kind = mapStatKind(st, st.path);
  const timestamps: FileInfo["timestamps"] = {};
  if (st.ctimeMs !== undefined && st.ctimeMs > 0) {
    timestamps.created = st.ctimeMs;
  } else {
    markUnavailable("created", `${provLabel} does not report creation timestamps.`);
  }
  if (st.mtimeMs > 0) {
    timestamps.modified = st.mtimeMs;
  } else {
    markUnavailable("modified", `${provLabel} did not report a modification timestamp.`);
  }
  markUnavailable("accessed", `${provLabel} does not report last-accessed timestamps.`);

  let permissions: FileInfo["permissions"] | undefined;
  if (st.mode !== undefined || st.uid !== undefined || st.gid !== undefined) {
    permissions = {
      ...(st.mode !== undefined ? { mode: st.mode, modeText: formatPosixMode(st.mode, kind) } : {}),
      ...(st.uid !== undefined ? { owner: String(st.uid) } : {}),
      ...(st.gid !== undefined ? { group: String(st.gid) } : {}),
      readonly: !st.writable,
    };
  } else {
    permissions = { readonly: !st.writable };
    markUnavailable("permissions", `${provLabel} cannot read POSIX permissions.`);
  }

  const attributes: Record<string, string | number | boolean> = {};
  if (st.attrs !== undefined) {
    attributes.windowsAttributes = `0x${st.attrs.toString(16)}`;
  }

  const info: FileInfo = {
    ref,
    displayName: st.name || display || rawPath,
    logicalPath: st.path,
    provider: providerId,
    kind,
    size: kind === "folder" ? null : st.size,
    timestamps,
    permissions,
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...(st.linkTarget ? { symlinkTarget: st.linkTarget } : {}),
  };

  if (kind === "folder") {
    markUnavailable("encoding", "Not applicable to folders.");
    markUnavailable("lineEndings", "Not applicable to folders.");
    markUnavailable("textStats", "Not applicable to folders.");
    markUnavailable("hashes", "Hashes apply to files, not folders.");
    info.format = {
      id: "folder",
      name: "Folder",
      view: "folder",
      rulesSummary: "Folder comparison",
    };
    info.unavailable = unavailable;
    info.unavailableReasons = unavailableReasons;
    return info;
  }

  // File / archive-entry inspection using bounded header read (never reads whole large files).
  const isSmall = st.size <= INLINE_TEXT_STATS_LIMIT;
  const headerLimit = isSmall ? Math.max(st.size, INSPECT_HEADER_BYTES) : INSPECT_HEADER_BYTES;
  let sample: Uint8Array = new Uint8Array(0);
  if (st.readable && st.size > 0) {
    try {
      sample = await readPathSample(st.path, headerLimit, { signal: opts?.signal }, registry);
    } catch (err) {
      checkAborted(opts?.signal, st.path);
      markUnavailable(
        "encoding",
        isFsError(err) ? err.message : "Could not read file header for detection."
      );
    }
  }

  const format = resolveFormat({ path: info.displayName || st.path, sample });
  const rules = rulesFor(format);
  info.format = {
    id: format.id,
    name: format.label,
    view: format.view,
    rulesSummary: summarizeRules(rules).join("; "),
  };

  const binary = sample.byteLength > 0 && isBinarySample(sample);

  if (!binary && format.view !== "picture" && format.view !== "archive" && format.view !== "hex") {
    const decoded = decodeText(sample);
    info.encoding = {
      charset: decoded.encoding.toUpperCase(),
      bom: decoded.bom,
      confidence: mapEncodingConfidence(decoded.confidence),
    };
    info.lineEndings = mapLineEndings(
      decoded.lineEndingCounts,
      decoded.mixedLineEndings,
      decoded.finalNewline
    );
    if (isSmall) {
      info.textStats = {
        lines: countLines(decoded.text),
        words: countWords(decoded.text),
        characters: decoded.text.length,
        bytes: st.size,
      };
    } else {
      info.textStatsDeferred = true;
      markUnavailable("textStats", "Large file — stream text statistics on demand.");
    }
  } else {
    markUnavailable("encoding", "Binary or non-text format; text encoding does not apply.");
    markUnavailable("lineEndings", "Binary or non-text format; line endings do not apply.");
    markUnavailable("textStats", "Binary or non-text format; text statistics do not apply.");
  }

  // Image header metadata (bounded <= 64 KiB read).
  if (format.view === "picture" && st.readable && st.size > 0) {
    try {
      const imgHeader =
        sample.byteLength >= Math.min(st.size, IMAGE_HEADER_BYTES)
          ? sample
          : await readPathSample(st.path, IMAGE_HEADER_BYTES, { signal: opts?.signal }, registry);
      const parsed = parseImageMetadata(imgHeader, info.displayName);
      if (parsed.width > 0 && parsed.height > 0) {
        info.image = {
          width: parsed.width,
          height: parsed.height,
          format: parsed.format.toUpperCase(),
          ...(parsed.colorSpace ? { colorSpace: parsed.colorSpace } : {}),
        };
      }
    } catch {
      markUnavailable("image", "Image header could not be parsed.");
    }
  }

  // Archive metadata (central directory / entries summary via @/lib/fs/archive).
  if (format.view === "archive" && st.readable && st.size > 0) {
    try {
      const reader = await openArchiveReader(st.path, { signal: opts?.signal, registry });
      try {
        const entries = await reader.list();
        let uncompressedBytes = 0;
        for (const e of entries) {
          uncompressedBytes += e.size;
        }
        info.archive = {
          entries: entries.length,
          uncompressedBytes,
          format: reader.format.toUpperCase(),
        };
      } finally {
        await reader.close().catch(() => {});
      }
    } catch {
      markUnavailable("archive", "Archive header could not be inspected.");
    }
  }

  // Binary / bundle version metadata via bounded range reads (PE VS_VERSIONINFO / macOS Info.plist).
  if (st.readable && st.size > 0) {
    try {
      const ver = await extractVersionInfo(st, (offset, length) =>
        readPathBytes(st.path, { offset, length, maxBytes: length, signal: opts?.signal }, registry)
      );
      if (ver && (ver.company || ver.product || ver.fileVersion || ver.productVersion)) {
        info.version = {
          ...(ver.company ? { company: ver.company } : {}),
          ...(ver.product ? { product: ver.product } : {}),
          ...(ver.fileVersion || ver.productVersion
            ? { version: ver.fileVersion ?? ver.productVersion }
            : {}),
        };
      } else {
        markUnavailable("version", `${provLabel} does not supply binary version resources for this file.`);
      }
    } catch {
      markUnavailable("version", `${provLabel} does not supply binary version resources for this file.`);
    }
  } else {
    markUnavailable("version", `${provLabel} does not supply binary version resources.`);
  }

  info.unavailable = unavailable;
  info.unavailableReasons = unavailableReasons;
  return info;
}

export interface StreamHashesOptions {
  algorithms?: readonly ("crc32" | "sha256")[];
  totalBytes?: number | null;
  signal?: AbortSignal;
  onProgress?: (progress: HashStreamProgress) => void;
  registry?: ProviderRegistry;
}

/**
 * Stream file bytes via `@/lib/fs` and compute CRC-32 and/or SHA-256 on demand
 * with progress reporting and `AbortSignal` cancellation.
 * Never buffers the entire file in memory.
 */
export async function streamFileHashes(
  path: string,
  opts?: StreamHashesOptions
): Promise<FileHashEntry[]> {
  const algorithms = opts?.algorithms ?? (["crc32", "sha256"] as const);
  const wantCrc = algorithms.includes("crc32");
  const wantSha = algorithms.includes("sha256");
  if (!wantCrc && !wantSha) return [];

  checkAborted(opts?.signal, path);
  const registry = opts?.registry ?? fsRegistry;
  let totalBytes = opts?.totalBytes ?? null;
  if (totalBytes === null) {
    try {
      const st = await statPath(path, { followSymlinks: true, signal: opts?.signal }, registry);
      totalBytes = st.kind === "file" ? st.size : null;
    } catch {
      totalBytes = null;
    }
  }

  const stream = await readPathStream(path, { signal: opts?.signal }, registry);
  const reader = stream.getReader();

  let crc = crc32Init();
  const sha = wantSha ? new StreamingSha256() : null;
  let bytesProcessed = 0;

  try {
    opts?.onProgress?.({
      bytesProcessed: 0,
      totalBytes,
      percent: totalBytes && totalBytes > 0 ? 0 : null,
    });

    while (true) {
      checkAborted(opts?.signal, path);
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (wantCrc) crc = crc32Update(crc, value);
        if (sha) sha.update(value);
        bytesProcessed += value.byteLength;
        opts?.onProgress?.({
          bytesProcessed,
          totalBytes,
          percent:
            totalBytes && totalBytes > 0
              ? Math.min(100, Math.round((bytesProcessed / totalBytes) * 100))
              : null,
        });
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  checkAborted(opts?.signal, path);
  opts?.onProgress?.({
    bytesProcessed,
    totalBytes: totalBytes ?? bytesProcessed,
    percent: 100,
  });

  const out: FileHashEntry[] = [];
  if (wantCrc) {
    out.push({
      algorithm: "crc32",
      value: crc32Finalize(crc).toString(16).padStart(8, "0"),
    });
  }
  if (sha) {
    out.push({
      algorithm: "sha256",
      value: sha.digestHex(),
    });
  }
  return out;
}

export interface StreamTextStatsOptions {
  encoding?: string;
  totalBytes?: number | null;
  signal?: AbortSignal;
  onProgress?: (progress: HashStreamProgress) => void;
  registry?: ProviderRegistry;
}

/**
 * Stream a large text file via `@/lib/fs` to compute exact lines, words,
 * characters, bytes, and line-ending breakdown with cancellation.
 */
export async function streamTextStats(
  path: string,
  opts?: StreamTextStatsOptions
): Promise<{
  textStats: NonNullable<FileInfo["textStats"]>;
  lineEndings: NonNullable<FileInfo["lineEndings"]>;
}> {
  checkAborted(opts?.signal, path);
  const registry = opts?.registry ?? fsRegistry;
  const totalBytes = opts?.totalBytes ?? null;
  const stream = await readPathStream(path, { signal: opts?.signal }, registry);
  const reader = stream.getReader();

  const decoderLabel = (opts?.encoding ?? "utf-8").toLowerCase();
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(decoderLabel, { fatal: false });
  } catch {
    decoder = new TextDecoder("utf-8", { fatal: false });
  }

  let bytes = 0;
  let characters = 0;
  let words = 0;
  let inWord = false;
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  let prevWasCr = false;
  let lastCharCode = -1;

  const processTextChunk = (text: string) => {
    characters += text.length;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (prevWasCr) {
        if (c === 0x0a) {
          crlf += 1;
          prevWasCr = false;
          inWord = false;
          lastCharCode = c;
          continue;
        }
        cr += 1;
        prevWasCr = false;
      }
      if (c === 0x0d) {
        prevWasCr = true;
        inWord = false;
      } else if (c === 0x0a) {
        lf += 1;
        inWord = false;
      } else {
        const isSpace = c === 0x20 || c === 0x09 || c === 0x00a0;
        if (!isSpace) {
          if (!inWord) {
            words += 1;
            inWord = true;
          }
        } else {
          inWord = false;
        }
      }
      lastCharCode = c;
    }
  };

  try {
    while (true) {
      checkAborted(opts?.signal, path);
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        bytes += value.byteLength;
        processTextChunk(decoder.decode(value, { stream: true }));
        opts?.onProgress?.({
          bytesProcessed: bytes,
          totalBytes,
          percent:
            totalBytes && totalBytes > 0
              ? Math.min(100, Math.round((bytes / totalBytes) * 100))
              : null,
        });
      }
    }
    const tail = decoder.decode();
    if (tail) processTextChunk(tail);
    if (prevWasCr) cr += 1;
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  const totalBreaks = lf + crlf + cr;
  const trailingNewline = lastCharCode === 0x0a || lastCharCode === 0x0d;
  const lines =
    characters === 0
      ? 0
      : trailingNewline
        ? totalBreaks
        : totalBreaks + 1;

  const nonZeroKinds = (lf > 0 ? 1 : 0) + (crlf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0);
  const lineEndings = mapLineEndings(
    { "\n": lf, "\r\n": crlf, "\r": cr },
    nonZeroKinds > 1,
    trailingNewline
  );

  return {
    textStats: { lines, words, characters, bytes },
    lineEndings,
  };
}

function formatLineEndingSummary(le: FileInfo["lineEndings"] | undefined): string | null {
  if (!le) return null;
  const label =
    le.kind === "none"
      ? "None"
      : le.kind === "mixed"
        ? `Mixed (LF: ${le.counts?.lf ?? 0}, CRLF: ${le.counts?.crlf ?? 0}, CR: ${le.counts?.cr ?? 0})`
        : le.kind.toUpperCase();
  return `${label}${le.trailingNewline ? " · trailing newline" : " · no trailing newline"}`;
}

function formatEncodingValue(enc: FileInfo["encoding"] | undefined): string | null {
  if (!enc) return null;
  return `${enc.charset}${enc.bom ? " (BOM)" : ""}`;
}

function formatPermissionsValue(info: FileInfo | null): string | null {
  if (!info?.permissions) return null;
  const p = info.permissions;
  const parts: string[] = [];
  if (p.modeText) parts.push(p.modeText);
  if (p.owner || p.group) parts.push(`${p.owner ?? "?"}:${p.group ?? "?"}`);
  if (parts.length === 0) return null;
  if (p.readonly) parts.push("read-only");
  return parts.join(" · ");
}

function findHash(info: FileInfo | null, algo: HashAlgorithm): string | null {
  const entry = info?.hashes?.find((h) => h.algorithm === algo);
  return entry ? entry.value : null;
}

/**
 * Build side-by-side metadata rows highlighting differences without ever
 * fabricating values. Missing fields remain `null` with their explicit reason.
 */
export function diffFileInfo(left: FileInfo | null, right: FileInfo | null): FileInfoDiffRow[] {
  const rows: FileInfoDiffRow[] = [];
  const bothPresent = Boolean(left && right);

  const addRow = (
    key: string,
    label: string,
    leftVal: string | null,
    rightVal: string | null,
    diffNoteLabel: string,
    reasonField?: string
  ) => {
    const leftReason = leftVal === null ? left?.unavailableReasons?.[reasonField ?? key] : undefined;
    const rightReason = rightVal === null ? right?.unavailableReasons?.[reasonField ?? key] : undefined;
    const differs =
      bothPresent &&
      leftVal !== null &&
      rightVal !== null &&
      leftVal !== rightVal;
    rows.push({
      key,
      label,
      leftValue: leftVal,
      rightValue: rightVal,
      ...(leftReason ? { leftUnavailableReason: leftReason } : {}),
      ...(rightReason ? { rightUnavailableReason: rightReason } : {}),
      differs,
      ...(differs ? { diffNote: diffNoteLabel } : {}),
      ...(leftVal !== null ? { copyableLeft: leftVal } : {}),
      ...(rightVal !== null ? { copyableRight: rightVal } : {}),
    });
  };

  addRow("name", "Name", left?.displayName ?? null, right?.displayName ?? null, "Name differs");
  addRow("path", "Path", left?.logicalPath ?? null, right?.logicalPath ?? null, "Path differs");
  addRow("provider", "Provider", left?.provider ?? null, right?.provider ?? null, "Provider differs");
  addRow("kind", "Kind", left?.kind ?? null, right?.kind ?? null, "Kind differs");
  addRow(
    "size",
    "Size",
    left && left.size !== null ? `${formatBytes(left.size)} (${left.size.toLocaleString()} bytes)` : null,
    right && right.size !== null ? `${formatBytes(right.size)} (${right.size.toLocaleString()} bytes)` : null,
    "Size differs"
  );
  addRow(
    "modified",
    "Modified",
    left?.timestamps.modified ? formatTimestamp(left.timestamps.modified) : null,
    right?.timestamps.modified ? formatTimestamp(right.timestamps.modified) : null,
    "Modified differs"
  );
  addRow(
    "created",
    "Created",
    left?.timestamps.created ? formatTimestamp(left.timestamps.created) : null,
    right?.timestamps.created ? formatTimestamp(right.timestamps.created) : null,
    "Created differs"
  );
  addRow(
    "accessed",
    "Accessed",
    left?.timestamps.accessed ? formatTimestamp(left.timestamps.accessed) : null,
    right?.timestamps.accessed ? formatTimestamp(right.timestamps.accessed) : null,
    "Accessed differs"
  );
  addRow(
    "permissions",
    "Permissions",
    formatPermissionsValue(left),
    formatPermissionsValue(right),
    "Permissions differ"
  );
  if (left?.symlinkTarget || right?.symlinkTarget) {
    addRow(
      "symlinkTarget",
      "Symlink target",
      left?.symlinkTarget ?? null,
      right?.symlinkTarget ?? null,
      "Symlink target differs"
    );
  }
  addRow(
    "format",
    "Format",
    left?.format ? `${left.format.name} (${left.format.view})` : null,
    right?.format ? `${right.format.name} (${right.format.view})` : null,
    "Format differs"
  );
  addRow(
    "encoding",
    "Encoding",
    formatEncodingValue(left?.encoding),
    formatEncodingValue(right?.encoding),
    "Encoding differs"
  );
  addRow(
    "lineEndings",
    "Line endings",
    formatLineEndingSummary(left?.lineEndings),
    formatLineEndingSummary(right?.lineEndings),
    "Line endings differ"
  );
  addRow(
    "textStats",
    "Text stats",
    left?.textStats
      ? `${left.textStats.lines.toLocaleString()} lines · ${left.textStats.words.toLocaleString()} words · ${left.textStats.characters.toLocaleString()} chars`
      : null,
    right?.textStats
      ? `${right.textStats.lines.toLocaleString()} lines · ${right.textStats.words.toLocaleString()} words · ${right.textStats.characters.toLocaleString()} chars`
      : null,
    "Text stats differ"
  );

  if (left?.image || right?.image) {
    addRow(
      "image",
      "Image",
      left?.image
        ? `${left.image.width} × ${left.image.height} · ${left.image.format}${left.image.colorSpace ? ` · ${left.image.colorSpace}` : ""}`
        : null,
      right?.image
        ? `${right.image.width} × ${right.image.height} · ${right.image.format}${right.image.colorSpace ? ` · ${right.image.colorSpace}` : ""}`
        : null,
      "Image metadata differs"
    );
  }

  if (left?.archive || right?.archive) {
    addRow(
      "archive",
      "Archive",
      left?.archive
        ? `${left.archive.format} · ${left.archive.entries} entries${left.archive.uncompressedBytes !== undefined ? ` (${formatBytes(left.archive.uncompressedBytes)})` : ""}`
        : null,
      right?.archive
        ? `${right.archive.format} · ${right.archive.entries} entries${right.archive.uncompressedBytes !== undefined ? ` (${formatBytes(right.archive.uncompressedBytes)})` : ""}`
        : null,
      "Archive metadata differs"
    );
  }

  if (left?.version || right?.version) {
    const fmtVer = (v: FileInfo["version"] | undefined): string | null => {
      if (!v) return null;
      const parts = [v.product, v.version, v.company].filter(Boolean);
      return parts.length > 0 ? parts.join(" · ") : null;
    };
    addRow("version", "Version", fmtVer(left?.version), fmtVer(right?.version), "Version differs");
  }

  const leftCrc = findHash(left, "crc32");
  const rightCrc = findHash(right, "crc32");
  if (leftCrc || rightCrc) {
    addRow("crc32", "CRC-32", leftCrc, rightCrc, "CRC-32 differs", "hashes");
  }
  const leftSha = findHash(left, "sha256");
  const rightSha = findHash(right, "sha256");
  if (leftSha || rightSha) {
    addRow("sha256", "SHA-256", leftSha, rightSha, "SHA-256 differs", "hashes");
  }
  const leftMd5 = findHash(left, "md5");
  const rightMd5 = findHash(right, "md5");
  if (leftMd5 || rightMd5) {
    addRow("md5", "MD5", leftMd5, rightMd5, "MD5 differs", "hashes");
  }

  return rows;
}

/** Format metadata into clean plain text for user-initiated "Copy all". */
export function formatFileInfoForCopy(left: FileInfo | null, right?: FileInfo | null): string {
  const rows = diffFileInfo(left, right ?? null);
  const lines: string[] = [];
  if (right) {
    lines.push("Field\tLeft\tRight\tStatus");
    for (const r of rows) {
      lines.push(
        `${r.label}\t${r.leftValue ?? "Not available"}\t${r.rightValue ?? "Not available"}\t${r.diffNote ?? "Same"}`
      );
    }
  } else {
    for (const r of rows) {
      lines.push(`${r.label}: ${r.leftValue ?? "Not available"}`);
    }
  }
  return lines.join("\n");
}

export { FsError };
