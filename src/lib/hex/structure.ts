import { byteToChar, byteToHexUpper } from "./format";
import type {
  ByteRange,
  HexDiffRegionSummary,
  HexEvaluatedField,
  HexStructField,
  HexStructSchema,
} from "./types";

/**
 * Built-in binary header schemas for the optional Structure Overlay.
 * Lightweight, zero-overhead when toggled off, layered directly over the
 * leading bytes read from `HexSource`.
 */
export const BUILTIN_STRUCT_SCHEMAS: readonly HexStructSchema[] = [
  {
    id: "png-header",
    name: "PNG Header (IHDR)",
    fields: [
      { name: "Signature", offset: 0, length: 8, type: "bytes", description: "89 50 4E 47 0D 0A 1A 0A" },
      { name: "IHDR Length", offset: 8, length: 4, type: "u32be" },
      { name: "Chunk Type", offset: 12, length: 4, type: "ascii" },
      { name: "Width", offset: 16, length: 4, type: "u32be" },
      { name: "Height", offset: 20, length: 4, type: "u32be" },
      { name: "Bit Depth", offset: 24, length: 1, type: "u8" },
      { name: "Color Type", offset: 25, length: 1, type: "u8" },
      { name: "Compression", offset: 26, length: 1, type: "u8" },
      { name: "Filter", offset: 27, length: 1, type: "u8" },
      { name: "Interlace", offset: 28, length: 1, type: "u8" },
      { name: "IHDR CRC", offset: 29, length: 4, type: "u32be" },
    ],
  },
  {
    id: "elf-header",
    name: "ELF Header",
    fields: [
      { name: "Magic", offset: 0, length: 4, type: "bytes", description: "7F 45 4C 46" },
      { name: "Class", offset: 4, length: 1, type: "u8", description: "1=32-bit, 2=64-bit" },
      { name: "Endianness", offset: 5, length: 1, type: "u8", description: "1=LE, 2=BE" },
      { name: "Version", offset: 6, length: 1, type: "u8" },
      { name: "OS/ABI", offset: 7, length: 1, type: "u8" },
      { name: "Type", offset: 16, length: 2, type: "u16le" },
      { name: "Machine", offset: 18, length: 2, type: "u16le" },
    ],
  },
  {
    id: "zip-local",
    name: "ZIP Header",
    fields: [
      { name: "Signature", offset: 0, length: 4, type: "bytes", description: "PK signature" },
      { name: "Version", offset: 4, length: 2, type: "u16le" },
      { name: "Flags", offset: 6, length: 2, type: "u16le" },
      { name: "Compression", offset: 8, length: 2, type: "u16le" },
      { name: "Mod Time", offset: 10, length: 2, type: "u16le" },
      { name: "Mod Date", offset: 12, length: 2, type: "u16le" },
      { name: "CRC-32", offset: 14, length: 4, type: "u32le" },
      { name: "Compressed Size", offset: 18, length: 4, type: "u32le" },
      { name: "Uncompressed Size", offset: 22, length: 4, type: "u32le" },
    ],
  },
  {
    id: "bmp-header",
    name: "BMP Header",
    fields: [
      { name: "Signature", offset: 0, length: 2, type: "ascii", description: "BM" },
      { name: "File Size", offset: 2, length: 4, type: "u32le" },
      { name: "Reserved", offset: 6, length: 4, type: "u32le" },
      { name: "Pixel Offset", offset: 10, length: 4, type: "u32le" },
      { name: "DIB Header Size", offset: 14, length: 4, type: "u32le" },
      { name: "Width", offset: 18, length: 4, type: "i32le" },
      { name: "Height", offset: 22, length: 4, type: "i32le" },
    ],
  },
];

/** Auto-detect a matching built-in binary header schema from leading bytes. */
export function detectStructSchema(sample: Uint8Array): HexStructSchema | null {
  if (sample.byteLength >= 8) {
    if (
      sample[0] === 0x89 &&
      sample[1] === 0x50 &&
      sample[2] === 0x4e &&
      sample[3] === 0x47 &&
      sample[4] === 0x0d &&
      sample[5] === 0x0a &&
      sample[6] === 0x1a &&
      sample[7] === 0x0a
    ) {
      return BUILTIN_STRUCT_SCHEMAS[0];
    }
  }
  if (sample.byteLength >= 4) {
    if (sample[0] === 0x7f && sample[1] === 0x45 && sample[2] === 0x4c && sample[3] === 0x46) {
      return BUILTIN_STRUCT_SCHEMAS[1];
    }
    if (sample[0] === 0x50 && sample[1] === 0x4b) {
      return BUILTIN_STRUCT_SCHEMAS[2];
    }
  }
  if (sample.byteLength >= 14 && sample[0] === 0x42 && sample[1] === 0x4d) {
    return BUILTIN_STRUCT_SCHEMAS[3];
  }
  return null;
}

function decodeStructField(bytes: Uint8Array | null, field: HexStructField): string {
  if (!bytes || field.offset + field.length > bytes.byteLength) {
    return "out of range";
  }
  const slice = bytes.subarray(field.offset, field.offset + field.length);
  if (field.type === "bytes") {
    return Array.from(slice, (b) => byteToHexUpper(b)).join(" ");
  }
  if (field.type === "ascii") {
    return Array.from(slice, (b) => byteToChar(b, false)).join("");
  }
  const scratch = new ArrayBuffer(8);
  new Uint8Array(scratch).set(slice.subarray(0, Math.min(8, slice.byteLength)), 0);
  const dv = new DataView(scratch);
  switch (field.type) {
    case "u8":
      return String(dv.getUint8(0));
    case "i8":
      return String(dv.getInt8(0));
    case "u16le":
      return String(dv.getUint16(0, true));
    case "u16be":
      return String(dv.getUint16(0, false));
    case "u32le":
      return String(dv.getUint32(0, true));
    case "u32be":
      return String(dv.getUint32(0, false));
    case "i32le":
      return String(dv.getInt32(0, true));
    case "i32be":
      return String(dv.getInt32(0, false));
  }
}

export function evaluateStructSchema(
  schema: HexStructSchema,
  leftBytes: Uint8Array | null,
  rightBytes: Uint8Array | null
): HexEvaluatedField[] {
  return schema.fields.map((field) => {
    const leftDisplay = decodeStructField(leftBytes, field);
    const rightDisplay = decodeStructField(rightBytes, field);
    return {
      field,
      leftDisplay,
      rightDisplay,
      differs: leftBytes !== null && rightBytes !== null && leftDisplay !== rightDisplay,
    };
  });
}

/**
 * Group sorted differing ranges into high-level regions (Binary Diff Summary)
 * so users can jump straight to changed sections without scrolling.
 */
export function buildDiffRegionSummary(
  differences: readonly ByteRange[],
  maxGap = 256,
  maxRegions = 64
): HexDiffRegionSummary[] {
  if (differences.length === 0) return [];
  const regions: HexDiffRegionSummary[] = [];

  for (const r of differences) {
    const rEnd = r.offset + r.length;
    const prev = regions[regions.length - 1];
    if (prev && r.offset - prev.endOffset <= maxGap) {
      prev.endOffset = Math.max(prev.endOffset, rEnd);
      prev.rangeCount++;
      prev.differingBytes += r.length;
    } else if (regions.length < maxRegions) {
      regions.push({
        startOffset: r.offset,
        endOffset: rEnd,
        rangeCount: 1,
        differingBytes: r.length,
      });
    } else if (prev) {
      prev.endOffset = Math.max(prev.endOffset, rEnd);
      prev.rangeCount++;
      prev.differingBytes += r.length;
    }
  }

  return regions;
}
