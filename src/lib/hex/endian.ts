import type { ByteBaseInfo, EndianInspection, HexEndian } from "./types";

/**
 * Decode integer and floating-point values starting at `offsetInBuf` in `bytes`.
 * Copies into a small aligned 8-byte scratch buffer so unaligned offsets never throw.
 * Fields requiring bytes past `bytes.byteLength` return `null` ("out of range").
 */
export function decodeEndianValues(
  bytes: Uint8Array,
  offsetInBuf: number,
  endian: HexEndian
): EndianInspection {
  const avail =
    offsetInBuf < 0 || offsetInBuf >= bytes.byteLength
      ? 0
      : Math.min(8, bytes.byteLength - offsetInBuf);

  if (avail === 0) {
    return {
      u8: null,
      i8: null,
      u16: null,
      i16: null,
      u32: null,
      i32: null,
      f32: null,
      f64: null,
    };
  }

  const scratch = new ArrayBuffer(8);
  const viewBytes = new Uint8Array(scratch);
  viewBytes.set(bytes.subarray(offsetInBuf, offsetInBuf + avail), 0);
  const dv = new DataView(scratch);
  const le = endian === "little";

  return {
    u8: dv.getUint8(0),
    i8: dv.getInt8(0),
    u16: avail >= 2 ? dv.getUint16(0, le) : null,
    i16: avail >= 2 ? dv.getInt16(0, le) : null,
    u32: avail >= 4 ? dv.getUint32(0, le) : null,
    i32: avail >= 4 ? dv.getInt32(0, le) : null,
    f32: avail >= 4 ? dv.getFloat32(0, le) : null,
    f64: avail >= 8 ? dv.getFloat64(0, le) : null,
  };
}

/**
 * Format a single byte in hex, decimal, octal, binary, and printable ASCII.
 */
export function formatByteBases(byte: number | null): ByteBaseInfo {
  if (byte === null || byte < 0 || byte > 255) {
    return { hex: "--", dec: "--", oct: "--", bin: "--------", ascii: "--" };
  }
  const b = byte & 0xff;
  const ascii =
    b >= 0x20 && b <= 0x7e
      ? `'${String.fromCharCode(b)}'`
      : b === 0x00
        ? "NUL"
        : b === 0x09
          ? "TAB"
          : b === 0x0a
            ? "LF"
            : b === 0x0d
              ? "CR"
              : ".";
  return {
    hex: `0x${b.toString(16).toUpperCase().padStart(2, "0")}`,
    dec: String(b),
    oct: `0${b.toString(8).padStart(3, "0")}`,
    bin: b.toString(2).padStart(8, "0"),
    ascii,
  };
}

export type ParseOffsetResult =
  | { ok: true; offset: number; clamped: boolean }
  | { ok: false; error: string };

/**
 * Parse a user-entered Go-to offset string and validate/clamp against `fileSize`.
 *
 * Accepted formats:
 * - `0x1F` / `0X1f` (explicit hex)
 * - `1f` / `deadbeef` (hex containing a-f digits)
 * - `d31` / `D31` (explicit decimal)
 * - `31` (decimal digits; or hex if `defaultRadix === "hex"`)
 */
export function parseOffsetInput(
  raw: string,
  fileSize: number,
  defaultRadix: "dec" | "hex" = "dec"
): ParseOffsetResult {
  const trimmed = raw.trim().replace(/_/g, "");
  if (!trimmed) {
    return { ok: false, error: "Enter an offset (e.g. 0x1F, 1f, 31, or d31)." };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: "Offset must be non-negative." };
  }

  let parsed: number;
  if (/^0[xX][0-9a-fA-F]+$/.test(trimmed)) {
    parsed = Number.parseInt(trimmed.slice(2), 16);
  } else if (/^[dD][0-9]+$/.test(trimmed)) {
    parsed = Number.parseInt(trimmed.slice(1), 10);
  } else if (/^[0-9]+$/.test(trimmed)) {
    parsed = Number.parseInt(trimmed, defaultRadix === "hex" ? 16 : 10);
  } else if (/^[0-9a-fA-F]+$/.test(trimmed)) {
    parsed = Number.parseInt(trimmed, 16);
  } else {
    return {
      ok: false,
      error: `Invalid offset "${raw.trim()}". Use hex (0x1F, 1f) or decimal (31, d31).`,
    };
  }

  if (!Number.isFinite(parsed) || parsed < 0) {
    return { ok: false, error: "Offset is out of safe integer range." };
  }

  const maxOffset = Math.max(0, fileSize - 1);
  if (fileSize === 0) {
    return { ok: true, offset: 0, clamped: parsed > 0 };
  }
  if (parsed > maxOffset) {
    return { ok: true, offset: maxOffset, clamped: true };
  }
  return { ok: true, offset: parsed, clamped: false };
}

/** Format a floating-point inspection value concisely without noisy precision artifacts. */
export function formatFloat(value: number | null, digits: number): string {
  if (value === null) return "out of range";
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "+Infinity" : "-Infinity";
  if (Object.is(value, -0)) return "-0";
  const abs = Math.abs(value);
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e7)) {
    return value.toExponential(Math.min(6, digits));
  }
  return Number(value.toPrecision(digits)).toString();
}
