import { byteToChar, byteToHexLower } from "./format";
import type { ByteRange, HexPattern, HexSearchMatch, HexSearchResult, HexSource } from "./types";

export const DEFAULT_SEARCH_CHUNK_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_MAX_SEARCH_MATCHES = 10_000;

export interface CompiledHexPattern {
  /** Byte values to match (`-1` indicates a wildcard `??`). */
  bytes: Int16Array;
  /** Optional alternate byte values for ASCII case-insensitive matching (`-1` if none). */
  altBytes: Int16Array | null;
  length: number;
}

export class InvalidHexPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidHexPatternError";
  }
}

function swapAsciiCase(b: number): number {
  if (b >= 0x41 && b <= 0x5a) return b + 32;
  if (b >= 0x61 && b <= 0x7a) return b - 32;
  return -1;
}

/**
 * Compile a `HexPattern` into a byte-matcher with wildcard (`??`) and
 * case-insensitivity support.
 */
export function compileHexPattern(pattern: HexPattern): CompiledHexPattern {
  const { value, mode, caseSensitive = false } = pattern;

  if (mode === "hex") {
    const compact = value.trim();
    if (!compact) {
      throw new InvalidHexPatternError("Enter hex bytes to search (e.g. DE AD ?? EF).");
    }
    // Accept either whitespace-separated tokens ("DE AD ?? EF") or continuous pairs ("dead??ef").
    const rawTokens = /\s/.test(compact)
      ? compact.split(/\s+/).filter(Boolean)
      : compact.match(/.{1,2}/g) ?? [];

    const vals: number[] = [];
    for (const tok of rawTokens) {
      if (tok === "??" || tok === "**") {
        vals.push(-1);
        continue;
      }
      if (/^[0-9a-fA-F]{2}$/.test(tok)) {
        vals.push(Number.parseInt(tok, 16));
        continue;
      }
      if (/^[0-9a-fA-F]{4,}$/.test(tok) && tok.length % 2 === 0) {
        for (let i = 0; i < tok.length; i += 2) {
          vals.push(Number.parseInt(tok.slice(i, i + 2), 16));
        }
        continue;
      }
      throw new InvalidHexPatternError(
        `Invalid hex token "${tok}". Use 2-digit hex pairs or "??" wildcards.`
      );
    }

    if (vals.length === 0) {
      throw new InvalidHexPatternError("Pattern must contain at least one byte.");
    }
    return {
      bytes: Int16Array.from(vals),
      altBytes: null,
      length: vals.length,
    };
  }

  if (value.length === 0) {
    throw new InvalidHexPatternError("Enter a text pattern to search.");
  }

  if (mode === "ascii") {
    const bytes = new Int16Array(value.length);
    const altBytes = caseSensitive ? null : new Int16Array(value.length).fill(-1);
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i) & 0xff;
      bytes[i] = code;
      if (altBytes) altBytes[i] = swapAsciiCase(code);
    }
    return { bytes, altBytes, length: bytes.length };
  }

  if (mode === "utf8") {
    const encoded = new TextEncoder().encode(value);
    const bytes = new Int16Array(encoded.length);
    const altBytes = caseSensitive ? null : new Int16Array(encoded.length).fill(-1);
    for (let i = 0; i < encoded.length; i++) {
      bytes[i] = encoded[i];
      if (altBytes) altBytes[i] = swapAsciiCase(encoded[i]);
    }
    return { bytes, altBytes, length: bytes.length };
  }

  // UTF-16LE / UTF-16BE
  const little = mode === "utf16le";
  const bytes = new Int16Array(value.length * 2);
  const altBytes = caseSensitive ? null : new Int16Array(value.length * 2).fill(-1);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const lo = code & 0xff;
    const hi = (code >> 8) & 0xff;
    if (little) {
      bytes[i * 2] = lo;
      bytes[i * 2 + 1] = hi;
      if (altBytes && hi === 0) {
        altBytes[i * 2] = swapAsciiCase(lo);
      }
    } else {
      bytes[i * 2] = hi;
      bytes[i * 2 + 1] = lo;
      if (altBytes && hi === 0) {
        altBytes[i * 2 + 1] = swapAsciiCase(lo);
      }
    }
  }
  return { bytes, altBytes, length: bytes.length };
}

function overlapsAnyRange(
  offset: number,
  length: number,
  ranges: readonly ByteRange[]
): boolean {
  const matchEnd = offset + length;
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = ranges[mid];
    const rEnd = r.offset + r.length;
    if (rEnd <= offset) {
      lo = mid + 1;
    } else if (r.offset >= matchEnd) {
      hi = mid - 1;
    } else {
      return true;
    }
  }
  return false;
}

function buildMatchPreview(buf: Uint8Array, pos: number, matchLen: number): string {
  const previewLen = Math.min(matchLen, 16);
  const hexParts: string[] = [];
  let ascii = "";
  for (let i = 0; i < previewLen && pos + i < buf.byteLength; i++) {
    const b = buf[pos + i];
    hexParts.push(byteToHexLower(b));
    ascii += byteToChar(b, false);
  }
  const suffix = matchLen > previewLen ? "…" : "";
  return `${hexParts.join(" ")}${suffix}  |${ascii}${suffix}|`;
}

export interface HexSearchOptions {
  maxMatches?: number;
  chunkSize?: number;
  /** When provided, only matches overlapping at least one range are returned. */
  filterRanges?: readonly ByteRange[];
  checkCancelled?: () => void;
  onProgress?: (done: number, total: number) => void;
}

/**
 * Search a `HexSource` in streaming chunks with `pattern.length - 1` overlap
 * so matches spanning chunk boundaries are always found without duplicates.
 */
export async function searchHexSource(
  source: HexSource,
  pattern: HexPattern,
  opts?: HexSearchOptions
): Promise<HexSearchResult> {
  const compiled = compileHexPattern(pattern);
  const patLen = compiled.length;
  const maxMatches = Math.max(1, opts?.maxMatches ?? DEFAULT_MAX_SEARCH_MATCHES);
  const chunkSize = Math.max(patLen * 2, opts?.chunkSize ?? DEFAULT_SEARCH_CHUNK_BYTES);
  const filterRanges = opts?.filterRanges;

  if (source.size < patLen) {
    return { matches: [], truncated: false, scannedBytes: source.size };
  }

  const pBytes = compiled.bytes;
  const altBytes = compiled.altBytes;
  const firstByte = pBytes[0];
  const firstAlt = altBytes ? altBytes[0] : -1;

  const matches: HexSearchMatch[] = [];
  let truncated = false;
  let offset = 0;
  let chunkCounter = 0;

  while (offset < source.size) {
    opts?.checkCancelled?.();
    const readLen = Math.min(chunkSize + patLen - 1, source.size - offset);
    const buf = await source.read(offset, readLen);
    if (buf.byteLength < patLen) break;

    // Only emit matches whose start falls inside the primary chunk window `[0, stepEnd)`
    // so the overlap tail is never matched twice.
    const stepEnd = Math.min(chunkSize, buf.byteLength - patLen + 1);

    for (let i = 0; i < stepEnd; i++) {
      const b0 = buf[i];
      if (firstByte !== -1 && b0 !== firstByte && b0 !== firstAlt) continue;

      let matched = true;
      for (let j = 1; j < patLen; j++) {
        const expected = pBytes[j];
        if (expected === -1) continue;
        const actual = buf[i + j];
        if (actual !== expected && (!altBytes || actual !== altBytes[j])) {
          matched = false;
          break;
        }
      }

      if (!matched) continue;

      const absOffset = offset + i;
      if (filterRanges && !overlapsAnyRange(absOffset, patLen, filterRanges)) {
        continue;
      }

      if (matches.length >= maxMatches) {
        truncated = true;
        return {
          matches,
          truncated,
          scannedBytes: absOffset,
        };
      }

      matches.push({
        offset: absOffset,
        length: patLen,
        preview: buildMatchPreview(buf, i, patLen),
      });
    }

    offset += chunkSize;
    chunkCounter++;
    opts?.onProgress?.(Math.min(offset, source.size), source.size);
    if (chunkCounter % 16 === 0) {
      await Promise.resolve();
    }
  }

  return {
    matches,
    truncated,
    scannedBytes: source.size,
  };
}
