/**
 * Core document, diff, search, inspection, and editing types for Hex Compare.
 * Pure TypeScript — safe to import in Web Workers, Node/CLI, and browser UI.
 */

export interface HexSource {
  /** Total size in bytes. */
  size: number;
  /** Read a window; must be safe for offsets beyond EOF (returns short buffer). */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export type HexAlignment = "none" | "fast" | "complete";
export type HexEndian = "little" | "big";
export type HexWordSize = 1 | 2 | 4 | 8;
export type HexBytesPerRow = 8 | 16 | 24 | 32;

export interface HexDiffOptions {
  /** Bytes per row: 8, 16, 24, or 32. Default 16. */
  bytesPerRow: number;
  /** none = compare at identical offsets only. */
  alignment: HexAlignment;
  /** Treat these byte values as equal (e.g. ignore 0x00 padding). */
  ignoreValues?: number[];
  /** Group size for endian panels. */
  wordSize: HexWordSize;
  endian: HexEndian;
}

export const DEFAULT_HEX_DIFF_OPTIONS: HexDiffOptions = {
  bytesPerRow: 16,
  alignment: "none",
  wordSize: 4,
  endian: "little",
};

export interface ByteRange {
  offset: number;
  length: number;
}

export interface HexShift {
  leftOffset: number;
  rightOffset: number;
  /** rightOffset - leftOffset */
  delta: number;
}

export interface HexDiffResult {
  leftSize: number;
  rightSize: number;
  /** Sorted, merged ranges that differ. */
  differences: ByteRange[];
  /** Insertions/deletions when alignment is fast/complete. */
  shifts: HexShift[];
  identicalBytes: number;
  differentBytes: number;
  degraded: boolean;
}

export type HexSearchMode = "hex" | "ascii" | "utf8" | "utf16le" | "utf16be";

export interface HexPattern {
  /** Hex bytes with `??` wildcards, or a text string. */
  value: string;
  mode: HexSearchMode;
  caseSensitive?: boolean;
}

export interface HexSearchMatch {
  offset: number;
  length: number;
  preview: string;
}

export interface HexSearchResult {
  matches: HexSearchMatch[];
  truncated: boolean;
  scannedBytes: number;
}

export type HexCopyFormat =
  | "hex-spaced"
  | "hex-compact"
  | "ascii"
  | "c-array"
  | "base64"
  | "offset-bytes";

export interface BytePatch {
  offset: number;
  oldByte: number;
  newByte: number;
}

export interface EndianInspection {
  u8: number | null;
  i8: number | null;
  u16: number | null;
  i16: number | null;
  u32: number | null;
  i32: number | null;
  f32: number | null;
  f64: number | null;
}

export interface ByteBaseInfo {
  hex: string;
  dec: string;
  oct: string;
  bin: string;
  ascii: string;
}

export interface HexDiffRegionSummary {
  startOffset: number;
  endOffset: number;
  rangeCount: number;
  differingBytes: number;
}

export type HexStructFieldType =
  | "bytes"
  | "ascii"
  | "u8"
  | "i8"
  | "u16le"
  | "u16be"
  | "u32le"
  | "u32be"
  | "i32le"
  | "i32be";

export interface HexStructField {
  name: string;
  offset: number;
  length: number;
  type: HexStructFieldType;
  description?: string;
}

export interface HexStructSchema {
  id: string;
  name: string;
  fields: HexStructField[];
}

export interface HexEvaluatedField {
  field: HexStructField;
  leftDisplay: string;
  rightDisplay: string;
  differs: boolean;
}

/** Default warning threshold for very large files (2 GiB). */
export const LARGE_FILE_WARN_BYTES = 2 * 1024 * 1024 * 1024;

/** Maximum file size allowed for complete (anchor + LIS) alignment (32 MiB). */
export const COMPLETE_ALIGN_MAX_BYTES = 32 * 1024 * 1024;
