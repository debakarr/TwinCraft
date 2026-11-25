import type { HexCopyFormat } from "./types";

const HEX_LOWER = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const HEX_UPPER = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).toUpperCase().padStart(2, "0")
);

export function byteToHexLower(b: number): string {
  return HEX_LOWER[b & 0xff];
}

export function byteToHexUpper(b: number): string {
  return HEX_UPPER[b & 0xff];
}

/**
 * Convert a byte to its display character for the ASCII/Latin-1 sidebar.
 * Printable ASCII is 0x20..0x7E; when `latin1` is true, 0xA0..0xFF are also shown.
 */
export function byteToChar(b: number, latin1 = false): string {
  const v = b & 0xff;
  if (v >= 0x20 && v <= 0x7e) return String.fromCharCode(v);
  if (latin1 && v >= 0xa0 && v <= 0xff) return String.fromCharCode(v);
  return ".";
}

/**
 * Format a byte offset as 8- or 16-digit hex, or decimal.
 */
export function formatOffset(
  offset: number,
  width: 8 | 16 = 8,
  mode: "hex" | "dec" = "hex"
): string {
  const safe = Math.max(0, Math.floor(offset));
  if (mode === "dec") {
    return String(safe).padStart(width === 16 ? 12 : 10, "0");
  }
  return safe.toString(16).padStart(width, "0");
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Pure JS base64 encoder (works identically in browser, Worker, and Node). */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.byteLength;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triple >> 18) & 0x3f];
    out += BASE64_CHARS[(triple >> 12) & 0x3f];
    out += i + 1 < len ? BASE64_CHARS[(triple >> 6) & 0x3f] : "=";
    out += i + 2 < len ? BASE64_CHARS[triple & 0x3f] : "=";
  }
  return out;
}

/**
 * Format a byte selection for clipboard copy in the requested representation.
 */
export function formatSelectionCopy(
  bytes: Uint8Array,
  startOffset: number,
  format: HexCopyFormat,
  bytesPerRow = 16
): string {
  switch (format) {
    case "hex-spaced": {
      const parts: string[] = new Array(bytes.byteLength);
      for (let i = 0; i < bytes.byteLength; i++) parts[i] = HEX_UPPER[bytes[i]];
      return parts.join(" ");
    }
    case "hex-compact": {
      let out = "";
      for (let i = 0; i < bytes.byteLength; i++) out += HEX_UPPER[bytes[i]];
      return out;
    }
    case "ascii": {
      let out = "";
      for (let i = 0; i < bytes.byteLength; i++) out += byteToChar(bytes[i], false);
      return out;
    }
    case "c-array": {
      const elems: string[] = [];
      for (let i = 0; i < bytes.byteLength; i++) {
        elems.push(`0x${HEX_UPPER[bytes[i]]}`);
      }
      return `const unsigned char data[${bytes.byteLength}] = { ${elems.join(", ")} };`;
    }
    case "base64":
      return bytesToBase64(bytes);
    case "offset-bytes": {
      const step = Math.max(1, bytesPerRow);
      const lines: string[] = [];
      for (let i = 0; i < bytes.byteLength; i += step) {
        const end = Math.min(bytes.byteLength, i + step);
        const parts: string[] = [];
        for (let j = i; j < end; j++) parts.push(HEX_UPPER[bytes[j]]);
        lines.push(`${formatOffset(startOffset + i, 8, "hex")}: ${parts.join(" ")}`);
      }
      return lines.join("\n");
    }
  }
}

/**
 * Compute Shannon entropy (0.0 .. 8.0 bits/byte) of a byte sample.
 */
export function computeEntropy(bytes: Uint8Array): number {
  const n = bytes.byteLength;
  if (n === 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < n; i++) counts[bytes[i]]++;
  let entropy = 0;
  for (let i = 0; i < 256; i++) {
    const c = counts[i];
    if (c === 0) continue;
    const p = c / n;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}
