/**
 * Encoding-aware and line-ending-aware text document model (issue #17).
 *
 * Pure, dependency-free leaf module: zero DOM, React, Zustand, or Node-only imports.
 * Never round-trips through `Blob.text()` and never silently drops
 * unrepresentable characters on encode.
 */

type BomEncoding = "utf-8" | "utf-16le" | "utf-16be" | "utf-32le" | "utf-32be";

function detectBom(sample: Uint8Array): { encoding: BomEncoding; length: number } | null {
  if (sample.byteLength >= 4) {
    if (sample[0] === 0xff && sample[1] === 0xfe && sample[2] === 0x00 && sample[3] === 0x00) {
      return { encoding: "utf-32le", length: 4 };
    }
    if (sample[0] === 0x00 && sample[1] === 0x00 && sample[2] === 0xfe && sample[3] === 0xff) {
      return { encoding: "utf-32be", length: 4 };
    }
  }
  if (sample.byteLength >= 3) {
    if (sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) {
      return { encoding: "utf-8", length: 3 };
    }
  }
  if (sample.byteLength >= 2) {
    if (sample[0] === 0xff && sample[1] === 0xfe) {
      return { encoding: "utf-16le", length: 2 };
    }
    if (sample[0] === 0xfe && sample[1] === 0xff) {
      return { encoding: "utf-16be", length: 2 };
    }
  }
  return null;
}

export type LineEnding = "\n" | "\r\n" | "\r";

export type BomPolicy = "preserve" | "strip" | "add";

export type EncodingConfidence = "bom" | "explicit" | "high" | "medium" | "low";

export interface TextDocument {
  /** Text normalized to `\n` internally for diffing and editing. */
  text: string;
  /** Canonical WHATWG encoding label, e.g. `"utf-8"`, `"utf-16le"`, `"windows-1252"`. */
  encoding: string;
  /** Whether a BOM was present in the source bytes. */
  bom: boolean;
  /** Detection confidence level; never claims certainty for heuristic guesses. */
  confidence: EncodingConfidence;
  /** Dominant/original line ending (`"\n"` when no line endings are present). */
  lineEnding: LineEnding;
  /** True when more than one line-ending style appears in the source. */
  mixedLineEndings: boolean;
  /** Count of each line-ending style encountered in the source. */
  lineEndingCounts: Record<LineEnding, number>;
  /** Whether the source ended with a line break. */
  finalNewline: boolean;
  /** Optional source size/mtime for change detection. */
  source?: { size: number; mtimeMs: number };
}

export interface EncodingDescriptor {
  id: string;
  label: string;
  writable: boolean;
}

export const SUPPORTED_ENCODINGS: readonly EncodingDescriptor[] = [
  { id: "utf-8", label: "UTF-8", writable: true },
  { id: "utf-16le", label: "UTF-16 LE", writable: true },
  { id: "utf-16be", label: "UTF-16 BE", writable: true },
  { id: "utf-32le", label: "UTF-32 LE", writable: true },
  { id: "utf-32be", label: "UTF-32 BE", writable: true },
  { id: "windows-1252", label: "Windows-1252", writable: true },
  { id: "iso-8859-1", label: "ISO-8859-1 (Latin-1)", writable: true },
  { id: "windows-1251", label: "Windows-1251 (Cyrillic)", writable: true },
  { id: "shift_jis", label: "Shift_JIS (Read-only)", writable: false },
  { id: "gb18030", label: "GB18030 (Read-only)", writable: false },
  { id: "euc-kr", label: "EUC-KR (Read-only)", writable: false },
];

const ENCODING_ALIASES: Record<string, string> = {
  utf8: "utf-8",
  "utf-8": "utf-8",
  unicode: "utf-8",
  ascii: "utf-8",
  "us-ascii": "utf-8",
  utf16: "utf-16le",
  "utf-16": "utf-16le",
  utf16le: "utf-16le",
  "utf-16le": "utf-16le",
  "ucs-2": "utf-16le",
  utf16be: "utf-16be",
  "utf-16be": "utf-16be",
  utf32: "utf-32le",
  "utf-32": "utf-32le",
  utf32le: "utf-32le",
  "utf-32le": "utf-32le",
  utf32be: "utf-32be",
  "utf-32be": "utf-32be",
  "windows-1252": "windows-1252",
  cp1252: "windows-1252",
  "win-1252": "windows-1252",
  win1252: "windows-1252",
  ansi: "windows-1252",
  "iso-8859-1": "iso-8859-1",
  latin1: "iso-8859-1",
  "latin-1": "iso-8859-1",
  "windows-1251": "windows-1251",
  cp1251: "windows-1251",
  "win-1251": "windows-1251",
  win1251: "windows-1251",
  shift_jis: "shift_jis",
  "shift-jis": "shift_jis",
  sjis: "shift_jis",
  cp932: "shift_jis",
  gb18030: "gb18030",
  gbk: "gb18030",
  gb2312: "gb18030",
  "euc-kr": "euc-kr",
  euckr: "euc-kr",
  cp949: "euc-kr",
};

const WRITABLE_ENCODINGS = new Set([
  "utf-8",
  "utf-16le",
  "utf-16be",
  "utf-32le",
  "utf-32be",
  "windows-1252",
  "iso-8859-1",
  "windows-1251",
]);

/** Normalize encoding aliases to a canonical WHATWG label. */
export function normalizeEncodingLabel(label: string): string {
  const key = label.trim().toLowerCase().replace(/\s+/g, "-");
  return ENCODING_ALIASES[key] ?? key;
}

/** True when `encodeText()` can losslessly encode to `encoding`. */
export function canEncodeEncoding(encoding: string): boolean {
  return WRITABLE_ENCODINGS.has(normalizeEncodingLabel(encoding));
}

/** Human-readable display label for an encoding, BOM flag, and confidence. */
export function formatEncodingLabel(
  encoding: string,
  bom = false,
  confidence?: EncodingConfidence
): string {
  const norm = normalizeEncodingLabel(encoding);
  const desc = SUPPORTED_ENCODINGS.find((e) => e.id === norm);
  const base = desc ? desc.label.replace(" (Read-only)", "") : norm.toUpperCase();
  const withBom = bom ? `${base} (BOM)` : base;
  if (confidence === "low" || confidence === "medium") {
    return `${withBom} (detected)`;
  }
  return withBom;
}

/* ---------------- Single-byte mapping tables (256 entries) ---------------- */

/**
 * Windows-1252 bytes 0x80..0x9F mapped to Unicode code points.
 * Undefined slots (`0x81, 0x8D, 0x8F, 0x90, 0x9D`) are `-1` for encoding;
 * WHATWG decoding maps them to C1 control characters U+0081..U+009D.
 */
const CP1252_HIGH: readonly number[] = [
  0x20ac, -1, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, -1, 0x017d, -1,
  -1, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, -1, 0x017e, 0x0178,
];

/** Windows-1251 bytes 0x80..0xFF mapped to Unicode code points (`-1` = unassigned 0x98). */
const CP1251_HIGH: readonly number[] = [
  // 0x80..0x8F
  0x0402, 0x0403, 0x201a, 0x0453, 0x201e, 0x2026, 0x2020, 0x2021,
  0x20ac, 0x2030, 0x0409, 0x2039, 0x040a, 0x040c, 0x040b, 0x040f,
  // 0x90..0x9F
  0x0452, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  -1, 0x2122, 0x0459, 0x203a, 0x045a, 0x045c, 0x045b, 0x045f,
  // 0xA0..0xAF
  0x00a0, 0x040e, 0x045e, 0x0408, 0x00a4, 0x0490, 0x00a6, 0x00a7,
  0x0401, 0x00a9, 0x0404, 0x00ab, 0x00ac, 0x00ad, 0x00ae, 0x0407,
  // 0xB0..0xBF
  0x00b0, 0x00b1, 0x0406, 0x0456, 0x0491, 0x00b5, 0x00b6, 0x00b7,
  0x0451, 0x2116, 0x0454, 0x00bb, 0x0458, 0x0405, 0x0455, 0x0457,
  // 0xC0..0xFF: U+0410..U+044F (Cyrillic А..я)
  ...Array.from({ length: 64 }, (_, i) => 0x0410 + i),
];

function buildForwardTable(encoding: "windows-1252" | "iso-8859-1" | "windows-1251"): Int32Array {
  const table = new Int32Array(256);
  for (let i = 0; i < 128; i++) table[i] = i;
  if (encoding === "iso-8859-1") {
    for (let i = 128; i < 256; i++) table[i] = i;
  } else if (encoding === "windows-1252") {
    for (let i = 0; i < 32; i++) {
      const cp = CP1252_HIGH[i];
      table[0x80 + i] = cp === -1 ? 0x80 + i : cp;
    }
    for (let i = 0xa0; i < 256; i++) table[i] = i;
  } else {
    for (let i = 0; i < 128; i++) {
      const cp = CP1251_HIGH[i];
      table[0x80 + i] = cp === -1 ? 0xfffd : cp;
    }
  }
  return table;
}

function buildReverseTable(encoding: "windows-1252" | "iso-8859-1" | "windows-1251"): Map<number, number> {
  const map = new Map<number, number>();
  for (let i = 0; i < 128; i++) map.set(i, i);
  if (encoding === "iso-8859-1") {
    for (let i = 128; i < 256; i++) map.set(i, i);
  } else if (encoding === "windows-1252") {
    for (let i = 0; i < 32; i++) {
      const cp = CP1252_HIGH[i];
      if (cp !== -1) map.set(cp, 0x80 + i);
    }
    for (let i = 0xa0; i < 256; i++) map.set(i, i);
  } else {
    for (let i = 0; i < 128; i++) {
      const cp = CP1251_HIGH[i];
      if (cp !== -1) map.set(cp, 0x80 + i);
    }
  }
  return map;
}

const FORWARD_TABLES: Partial<Record<string, Int32Array>> = {};
const REVERSE_TABLES: Partial<Record<string, Map<number, number>>> = {};

function getForwardTable(encoding: "windows-1252" | "iso-8859-1" | "windows-1251"): Int32Array {
  let t = FORWARD_TABLES[encoding];
  if (!t) {
    t = buildForwardTable(encoding);
    FORWARD_TABLES[encoding] = t;
  }
  return t;
}

function getReverseTable(encoding: "windows-1252" | "iso-8859-1" | "windows-1251"): Map<number, number> {
  let m = REVERSE_TABLES[encoding];
  if (!m) {
    m = buildReverseTable(encoding);
    REVERSE_TABLES[encoding] = m;
  }
  return m;
}

/* ---------------- Low-level decoders ---------------- */

function decodeUtf32(bytes: Uint8Array, littleEndian: boolean): string {
  const len = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  const fullUnits = len >>> 2;
  const chunks: string[] = [];
  let batch = "";

  for (let i = 0; i < fullUnits; i++) {
    const cp = view.getUint32(i * 4, littleEndian);
    if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      batch += String.fromCodePoint(cp);
    } else {
      batch += "\uFFFD";
    }
    if (batch.length >= 4096) {
      chunks.push(batch);
      batch = "";
    }
  }
  if ((len & 3) !== 0) {
    batch += "\uFFFD";
  }
  if (batch.length > 0) chunks.push(batch);
  return chunks.join("");
}

function decodeSingleByte(
  bytes: Uint8Array,
  encoding: "windows-1252" | "iso-8859-1" | "windows-1251"
): string {
  const table = getForwardTable(encoding);
  const len = bytes.byteLength;
  if (len === 0) return "";
  const chunks: string[] = [];
  const CHUNK = 8192;
  const codes = new Array<number>(Math.min(len, CHUNK));
  for (let start = 0; start < len; start += CHUNK) {
    const end = Math.min(len, start + CHUNK);
    const n = end - start;
    if (codes.length !== n) codes.length = n;
    for (let i = 0; i < n; i++) {
      codes[i] = table[bytes[start + i]];
    }
    chunks.push(String.fromCharCode(...codes));
  }
  return chunks.join("");
}

function decodeWithLabel(bytes: Uint8Array, canonical: string): string {
  if (canonical === "utf-32le") return decodeUtf32(bytes, true);
  if (canonical === "utf-32be") return decodeUtf32(bytes, false);
  if (canonical === "windows-1252" || canonical === "iso-8859-1" || canonical === "windows-1251") {
    return decodeSingleByte(bytes, canonical);
  }
  if (canonical === "utf-16le" || canonical === "utf-16be") {
    try {
      return new TextDecoder(canonical, { fatal: false }).decode(bytes);
    } catch {
      return decodeUtf16Fallback(bytes, canonical === "utf-16le");
    }
  }
  try {
    return new TextDecoder(canonical, { fatal: false }).decode(bytes);
  } catch {
    return decodeSingleByte(bytes, "windows-1252");
  }
}

function decodeUtf16Fallback(bytes: Uint8Array, littleEndian: boolean): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const units = bytes.byteLength >>> 1;
  const chunks: string[] = [];
  let buf = "";
  for (let i = 0; i < units; i++) {
    buf += String.fromCharCode(view.getUint16(i * 2, littleEndian));
    if (buf.length >= 4096) {
      chunks.push(buf);
      buf = "";
    }
  }
  if ((bytes.byteLength & 1) !== 0) buf += "\uFFFD";
  if (buf) chunks.push(buf);
  return chunks.join("");
}

/* ---------------- Heuristic encoding detection ---------------- */

const DETECT_SAMPLE_BYTES = 32_768;

function tryStrictDecode(bytes: Uint8Array, label: string): string | null {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function scoreShiftJis(sample: Uint8Array): number {
  let validPairs = 0;
  let halfKana = 0;
  let invalid = 0;
  let nonAscii = 0;
  let i = 0;
  while (i < sample.byteLength) {
    const b = sample[i];
    if (b < 0x80) {
      i++;
      continue;
    }
    nonAscii++;
    if (b >= 0xa1 && b <= 0xdf) {
      halfKana++;
      i++;
      continue;
    }
    if ((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc)) {
      if (i + 1 < sample.byteLength) {
        const b2 = sample[i + 1];
        if ((b2 >= 0x40 && b2 <= 0x7e) || (b2 >= 0x80 && b2 <= 0xfc)) {
          validPairs++;
          i += 2;
          continue;
        }
      }
    }
    invalid++;
    i++;
  }
  if (nonAscii === 0 || invalid > 0 || validPairs === 0) return -1;
  const decoded = tryStrictDecode(sample, "shift_jis");
  if (decoded === null) return -1;
  let jpChars = 0;
  for (let k = 0; k < decoded.length; k++) {
    const c = decoded.charCodeAt(k);
    if (
      (c >= 0x3040 && c <= 0x30ff) || // Hiragana + Katakana
      (c >= 0x4e00 && c <= 0x9fff) || // CJK Unified Ideographs
      (c >= 0xff61 && c <= 0xff9f) // Halfwidth Katakana
    ) {
      jpChars++;
    }
  }
  const ratio = jpChars / Math.max(1, validPairs + halfKana);
  // Bonus for Kana (strong Shift-JIS differentiator vs GB18030/EUC-KR)
  let kana = 0;
  for (let k = 0; k < decoded.length; k++) {
    const c = decoded.charCodeAt(k);
    if (c >= 0x3040 && c <= 0x30ff) kana++;
  }
  return ratio * 60 + (kana > 0 ? 35 : 0) + Math.min(20, validPairs * 2);
}

function scoreEucKr(sample: Uint8Array): number {
  let pairs = 0;
  let invalid = 0;
  let i = 0;
  while (i < sample.byteLength) {
    const b = sample[i];
    if (b < 0x80) {
      i++;
      continue;
    }
    if (b >= 0xa1 && b <= 0xfe && i + 1 < sample.byteLength) {
      const b2 = sample[i + 1];
      if (b2 >= 0xa1 && b2 <= 0xfe) {
        pairs++;
        i += 2;
        continue;
      }
    }
    invalid++;
    i++;
  }
  if (pairs === 0 || invalid > 0) return -1;
  const decoded = tryStrictDecode(sample, "euc-kr");
  if (decoded === null) return -1;
  let hangul = 0;
  for (let k = 0; k < decoded.length; k++) {
    const c = decoded.charCodeAt(k);
    if (c >= 0xac00 && c <= 0xd7a3) hangul++;
  }
  if (hangul === 0) return -1;
  return (hangul / Math.max(1, pairs)) * 90 + Math.min(20, hangul * 2);
}

function scoreGb18030(sample: Uint8Array): number {
  let pairs = 0;
  let invalid = 0;
  let i = 0;
  while (i < sample.byteLength) {
    const b = sample[i];
    if (b < 0x80) {
      i++;
      continue;
    }
    if (b >= 0x81 && b <= 0xfe && i + 1 < sample.byteLength) {
      const b2 = sample[i + 1];
      if ((b2 >= 0x40 && b2 <= 0x7e) || (b2 >= 0x80 && b2 <= 0xfe)) {
        pairs++;
        i += 2;
        continue;
      }
    }
    invalid++;
    i++;
  }
  if (pairs === 0 || invalid > 0) return -1;
  const decoded = tryStrictDecode(sample, "gb18030");
  if (decoded === null) return -1;
  let cjk = 0;
  for (let k = 0; k < decoded.length; k++) {
    const c = decoded.charCodeAt(k);
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x303f)) cjk++;
  }
  if (cjk === 0) return -1;
  return (cjk / Math.max(1, pairs)) * 80 + Math.min(20, cjk * 2);
}

function scoreWindows1251(sample: Uint8Array): number {
  let nonAscii = 0;
  let cyrLower = 0;
  let cyrUpper = 0;
  let runs = 0;
  let curRun = 0;
  let invalidOrPunct = 0;

  for (let i = 0; i < sample.byteLength; i++) {
    const b = sample[i];
    if (b < 0x80) {
      if (curRun >= 3) runs++;
      curRun = 0;
      continue;
    }
    nonAscii++;
    if (b >= 0xe0 && b <= 0xff) {
      cyrLower++;
      curRun++;
    } else if (b >= 0xc0 && b <= 0xdf) {
      cyrUpper++;
      curRun++;
    } else if (b === 0xa8 || b === 0xb8) {
      // Ё / ё
      cyrLower++;
      curRun++;
    } else {
      if (curRun >= 3) runs++;
      curRun = 0;
      if (b === 0x98 || (b >= 0x80 && b <= 0x9f)) invalidOrPunct++;
    }
  }
  if (curRun >= 3) runs++;

  const cyrTotal = cyrLower + cyrUpper;
  // Require consecutive Cyrillic words (3+ high bytes in a row) so isolated Western accents (é, ü, ñ) stay windows-1252.
  if (nonAscii === 0 || cyrTotal < 4 || runs === 0) return -1;
  const cyrRatio = cyrTotal / nonAscii;
  if (cyrRatio < 0.7 || invalidOrPunct > nonAscii * 0.2) return -1;
  return cyrRatio * 70 + Math.min(25, runs * 8);
}

function detectLegacyEncoding(bytes: Uint8Array): { encoding: string; confidence: EncodingConfidence } {
  const sample =
    bytes.byteLength > DETECT_SAMPLE_BYTES ? bytes.subarray(0, DETECT_SAMPLE_BYTES) : bytes;

  // Check if bytes look like BOM-less UTF-16 (alternating NUL bytes on ASCII text)
  if (sample.byteLength >= 4 && (sample.byteLength & 1) === 0) {
    let evenNuls = 0;
    let oddNuls = 0;
    const pairs = Math.min(sample.byteLength >>> 1, 512);
    for (let i = 0; i < pairs; i++) {
      if (sample[i * 2] === 0) evenNuls++;
      if (sample[i * 2 + 1] === 0) oddNuls++;
    }
    if (oddNuls > pairs * 0.6 && evenNuls < pairs * 0.1) {
      return { encoding: "utf-16le", confidence: "medium" };
    }
    if (evenNuls > pairs * 0.6 && oddNuls < pairs * 0.1) {
      return { encoding: "utf-16be", confidence: "medium" };
    }
  }

  // Score multi-byte CJK & Cyrillic candidates; require strong positive signal to beat Windows-1252 fallback.
  const candidates: Array<{ encoding: string; score: number }> = [
    { encoding: "euc-kr", score: scoreEucKr(sample) },
    { encoding: "shift_jis", score: scoreShiftJis(sample) },
    { encoding: "gb18030", score: scoreGb18030(sample) },
    { encoding: "windows-1251", score: scoreWindows1251(sample) },
  ];

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (best && best.score >= 55) {
    return { encoding: best.encoding, confidence: best.score >= 75 ? "medium" : "low" };
  }

  // Default Western fallback
  return { encoding: "windows-1252", confidence: "low" };
}

/* ---------------- Line ending analysis ---------------- */

export interface AnalyzedLineEndings {
  normalized: string;
  lineEnding: LineEnding;
  mixedLineEndings: boolean;
  lineEndingCounts: Record<LineEnding, number>;
  finalNewline: boolean;
}

/**
 * Count `\r\n`, `\n`, `\r`, determine dominant ending and mixed status,
 * and normalize all line endings to `\n`.
 */
export function analyzeAndNormalizeLineEndings(raw: string): AnalyzedLineEndings {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  const len = raw.length;
  let needsNormalization = false;

  for (let i = 0; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x0d) {
      needsNormalization = true;
      if (i + 1 < len && raw.charCodeAt(i + 1) === 0x0a) {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (c === 0x0a) {
      lf++;
    }
  }

  const finalNewline =
    len > 0 && (raw.charCodeAt(len - 1) === 0x0a || raw.charCodeAt(len - 1) === 0x0d);

  const kindsPresent = (crlf > 0 ? 1 : 0) + (lf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0);
  const mixedLineEndings = kindsPresent > 1;

  let lineEnding: LineEnding = "\n";
  if (crlf > lf && crlf >= cr) {
    lineEnding = "\r\n";
  } else if (cr > lf && cr > crlf) {
    lineEnding = "\r";
  } else if (lf > 0) {
    lineEnding = "\n";
  } else if (crlf > 0) {
    lineEnding = "\r\n";
  } else if (cr > 0) {
    lineEnding = "\r";
  }

  const normalized = needsNormalization ? raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n") : raw;

  return {
    normalized,
    lineEnding,
    mixedLineEndings,
    lineEndingCounts: { "\n": lf, "\r\n": crlf, "\r": cr },
    finalNewline,
  };
}

/* ---------------- Public decode API ---------------- */

export interface DecodeTextOptions {
  /** Force the hint encoding even if a BOM is present (for explicit user override). */
  forceHint?: boolean;
  source?: { size: number; mtimeMs: number };
}

/**
 * Decode raw bytes into `{ rawText, encoding, bom, confidence }` preserving original
 * line endings (useful when `ComparisonRules.lineEndings === "compare"`).
 */
export function decodeTextPreservingEndings(
  bytes: Uint8Array,
  hint?: string,
  opts?: DecodeTextOptions
): {
  rawText: string;
  encoding: string;
  bom: boolean;
  confidence: EncodingConfidence;
} {
  const bomInfo = detectBom(bytes);

  // 1. BOM takes precedence unless `forceHint` is explicitly requested with a hint
  if (bomInfo && !(opts?.forceHint && hint)) {
    const body = bytes.subarray(bomInfo.length);
    const rawText = decodeWithLabel(body, bomInfo.encoding);
    return {
      rawText,
      encoding: bomInfo.encoding,
      bom: true,
      confidence: "bom",
    };
  }

  // 2. Explicit hint (no BOM, or forced override)
  if (hint && hint.trim().length > 0 && hint.trim().toLowerCase() !== "auto") {
    const norm = normalizeEncodingLabel(hint);
    const body = bomInfo && bomInfo.encoding === norm ? bytes.subarray(bomInfo.length) : bytes;
    const rawText = decodeWithLabel(body, norm);
    return {
      rawText,
      encoding: norm,
      bom: Boolean(bomInfo && bomInfo.encoding === norm),
      confidence: "explicit",
    };
  }

  // 3. Validate UTF-8 strictly first
  if (bytes.byteLength === 0) {
    return { rawText: "", encoding: "utf-8", bom: false, confidence: "high" };
  }
  const utf8 = tryStrictDecode(bytes, "utf-8");
  if (utf8 !== null) {
    return { rawText: utf8, encoding: "utf-8", bom: false, confidence: "high" };
  }

  // 4. Score legacy candidates with Windows-1252 fallback
  const detected = detectLegacyEncoding(bytes);
  const rawText = decodeWithLabel(bytes, detected.encoding);
  return {
    rawText,
    encoding: detected.encoding,
    bom: false,
    confidence: detected.confidence,
  };
}

/**
 * Decode raw bytes into a normalized `TextDocument`.
 *
 * Precedence:
 * 1. BOM detection (UTF-8, UTF-16LE/BE, UTF-32LE/BE); strips BOM and records it.
 * 2. Explicit `hint` when no BOM (or when `opts.forceHint` is true).
 * 3. Strict UTF-8 validation (`TextDecoder("utf-8", { fatal: true })`).
 * 4. Heuristic scoring across `euc-kr`, `shift_jis`, `gb18030`, `windows-1251`,
 *    defaulting to `windows-1252`.
 */
export function decodeText(
  bytes: Uint8Array,
  hint?: string,
  opts?: DecodeTextOptions
): TextDocument {
  const decoded = decodeTextPreservingEndings(bytes, hint, opts);
  const analyzed = analyzeAndNormalizeLineEndings(decoded.rawText);

  return {
    text: analyzed.normalized,
    encoding: decoded.encoding,
    bom: decoded.bom,
    confidence: decoded.confidence,
    lineEnding: analyzed.lineEnding,
    mixedLineEndings: analyzed.mixedLineEndings,
    lineEndingCounts: analyzed.lineEndingCounts,
    finalNewline: analyzed.finalNewline,
    ...(opts?.source ? { source: opts.source } : {}),
  };
}

/* ---------------- Encode & safety errors ---------------- */

export interface UnrepresentableCharSample {
  char: string;
  codePoint: number;
  line: number;
  column: number;
}

export class UnrepresentableCharacterError extends Error {
  readonly encoding: string;
  readonly totalCount: number;
  readonly samples: readonly UnrepresentableCharSample[];

  constructor(
    encoding: string,
    totalCount: number,
    samples: readonly UnrepresentableCharSample[]
  ) {
    const preview = samples
      .slice(0, 3)
      .map((s) => `"${s.char}" (U+${s.codePoint.toString(16).toUpperCase().padStart(4, "0")} at L${s.line}:${s.column})`)
      .join(", ");
    super(
      `Cannot save in ${encoding}: ${totalCount} character${totalCount === 1 ? "" : "s"} cannot be represented (${preview}). Save as UTF-8 instead.`
    );
    this.name = "UnrepresentableCharacterError";
    this.encoding = encoding;
    this.totalCount = totalCount;
    this.samples = samples;
  }
}

export class ReadOnlyEncodingError extends Error {
  readonly encoding: string;

  constructor(encoding: string) {
    super(
      `Saving in ${encoding} is not supported in this environment (read-only encoding). Save as UTF-8 instead.`
    );
    this.name = "ReadOnlyEncodingError";
    this.encoding = encoding;
  }
}

export interface EncodeTextOptions {
  encoding?: string;
  bomPolicy?: BomPolicy;
  lineEnding?: LineEnding;
  finalNewline?: boolean;
  trimTrailingWhitespace?: boolean;
  ensureFinalNewline?: boolean;
  normalizeLineEndings?: boolean;
}

export type EncodeCheckResult =
  | { ok: true }
  | {
      ok: false;
      reason: "unsupported-encoding" | "unrepresentable-chars";
      encoding: string;
      message: string;
      unrepresentableCount?: number;
      samples?: readonly UnrepresentableCharSample[];
    };

function prepareTextForEncode(doc: TextDocument, opts?: EncodeTextOptions): string {
  let out = doc.text;

  if (opts?.trimTrailingWhitespace) {
    out = out.replace(/[ \t]+(?=\r?\n|$)/g, "");
  }

  const targetFinalNewline =
    opts?.ensureFinalNewline !== undefined
      ? opts.ensureFinalNewline
      : opts?.finalNewline !== undefined
        ? opts.finalNewline
        : doc.finalNewline;

  if (out.length > 0) {
    const hasEnding = out.endsWith("\n") || out.endsWith("\r");
    if (targetFinalNewline && !hasEnding) {
      out += "\n";
    } else if (!targetFinalNewline && hasEnding) {
      out = out.replace(/(?:\r\n|\r|\n)$/, "");
    }
  }

  const targetEol = opts?.lineEnding ?? doc.lineEnding;
  const shouldNormalize = opts?.normalizeLineEndings ?? true;
  if (shouldNormalize) {
    const lfOnly = out.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    out = targetEol === "\n" ? lfOnly : lfOnly.replace(/\n/g, targetEol);
  }

  return out;
}

function findUnrepresentableChars(
  text: string,
  reverseMap: Map<number, number>,
  maxSamples = 10
): { totalCount: number; samples: UnrepresentableCharSample[] } {
  let totalCount = 0;
  const samples: UnrepresentableCharSample[] = [];
  let line = 1;
  let col = 1;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (cp === 0x0a) {
      line++;
      col = 1;
    } else if (cp !== 0x0d) {
      if (!reverseMap.has(cp)) {
        totalCount++;
        if (samples.length < maxSamples) {
          samples.push({
            char: String.fromCodePoint(cp),
            codePoint: cp,
            line,
            column: col,
          });
        }
      }
      col++;
    }
    i += step;
  }

  return { totalCount, samples };
}

/** Check whether `doc` can be losslessly encoded without throwing. */
export function checkEncodeText(doc: TextDocument, opts?: EncodeTextOptions): EncodeCheckResult {
  const targetEncoding = normalizeEncodingLabel(opts?.encoding ?? doc.encoding);
  if (!canEncodeEncoding(targetEncoding)) {
    const err = new ReadOnlyEncodingError(targetEncoding);
    return {
      ok: false,
      reason: "unsupported-encoding",
      encoding: targetEncoding,
      message: err.message,
    };
  }
  if (
    targetEncoding === "windows-1252" ||
    targetEncoding === "iso-8859-1" ||
    targetEncoding === "windows-1251"
  ) {
    const text = prepareTextForEncode(doc, opts);
    const rev = getReverseTable(targetEncoding);
    const { totalCount, samples } = findUnrepresentableChars(text, rev);
    if (totalCount > 0) {
      const err = new UnrepresentableCharacterError(targetEncoding, totalCount, samples);
      return {
        ok: false,
        reason: "unrepresentable-chars",
        encoding: targetEncoding,
        message: err.message,
        unrepresentableCount: totalCount,
        samples,
      };
    }
  }
  return { ok: true };
}

function shouldEmitBom(docBom: boolean, policy: BomPolicy, encoding: string): boolean {
  if (
    encoding !== "utf-8" &&
    encoding !== "utf-16le" &&
    encoding !== "utf-16be" &&
    encoding !== "utf-32le" &&
    encoding !== "utf-32be"
  ) {
    return false;
  }
  if (policy === "strip") return false;
  if (policy === "add") return true;
  return docBom;
}

function bomBytesFor(encoding: string): Uint8Array {
  switch (encoding) {
    case "utf-8":
      return new Uint8Array([0xef, 0xbb, 0xbf]);
    case "utf-16le":
      return new Uint8Array([0xff, 0xfe]);
    case "utf-16be":
      return new Uint8Array([0xfe, 0xff]);
    case "utf-32le":
      return new Uint8Array([0xff, 0xfe, 0x00, 0x00]);
    case "utf-32be":
      return new Uint8Array([0x00, 0x00, 0xfe, 0xff]);
    default:
      return new Uint8Array(0);
  }
}

function prependBom(bom: Uint8Array, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bom.byteLength + body.byteLength));
  out.set(bom, 0);
  out.set(body, bom.byteLength);
  return out;
}

function encodeUtf16(text: string, littleEndian: boolean, withBom: boolean): Uint8Array<ArrayBuffer> {
  const bomLen = withBom ? 2 : 0;
  const out = new Uint8Array(new ArrayBuffer(bomLen + text.length * 2));
  const view = new DataView(out.buffer);
  if (withBom) {
    out[0] = littleEndian ? 0xff : 0xfe;
    out[1] = littleEndian ? 0xfe : 0xff;
  }
  for (let i = 0; i < text.length; i++) {
    view.setUint16(bomLen + i * 2, text.charCodeAt(i), littleEndian);
  }
  return out;
}

function encodeUtf32(text: string, littleEndian: boolean, withBom: boolean): Uint8Array<ArrayBuffer> {
  const codePoints: number[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    codePoints.push(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  const bomLen = withBom ? 4 : 0;
  const out = new Uint8Array(new ArrayBuffer(bomLen + codePoints.length * 4));
  const view = new DataView(out.buffer);
  if (withBom) {
    if (littleEndian) {
      out[0] = 0xff;
      out[1] = 0xfe;
      out[2] = 0x00;
      out[3] = 0x00;
    } else {
      out[0] = 0x00;
      out[1] = 0x00;
      out[2] = 0xfe;
      out[3] = 0xff;
    }
  }
  for (let i = 0; i < codePoints.length; i++) {
    view.setUint32(bomLen + i * 4, codePoints[i], littleEndian);
  }
  return out;
}

/**
 * Encode a `TextDocument` into exact bytes according to its encoding, BOM policy,
 * line ending, and final-newline settings.
 *
 * Throws `ReadOnlyEncodingError` for unsupported multi-byte legacy encodings and
 * `UnrepresentableCharacterError` when any character cannot be represented in the
 * target single-byte encoding (never silently writes `?`).
 */
export function encodeText(doc: TextDocument, opts?: EncodeTextOptions): Uint8Array<ArrayBuffer> {
  const targetEncoding = normalizeEncodingLabel(opts?.encoding ?? doc.encoding);
  if (!canEncodeEncoding(targetEncoding)) {
    throw new ReadOnlyEncodingError(targetEncoding);
  }

  const text = prepareTextForEncode(doc, opts);
  const bomPolicy = opts?.bomPolicy ?? "preserve";
  const emitBom = shouldEmitBom(doc.bom, bomPolicy, targetEncoding);

  if (targetEncoding === "utf-8") {
    const body = new TextEncoder().encode(text);
    if (emitBom) {
      return prependBom(bomBytesFor("utf-8"), body);
    }
    const exact = new Uint8Array(new ArrayBuffer(body.byteLength));
    exact.set(body);
    return exact;
  }

  if (targetEncoding === "utf-16le") {
    return encodeUtf16(text, true, emitBom);
  }
  if (targetEncoding === "utf-16be") {
    return encodeUtf16(text, false, emitBom);
  }
  if (targetEncoding === "utf-32le") {
    return encodeUtf32(text, true, emitBom);
  }
  if (targetEncoding === "utf-32be") {
    return encodeUtf32(text, false, emitBom);
  }

  // Single-byte legacy encoding (windows-1252, iso-8859-1, windows-1251)
  const rev = getReverseTable(targetEncoding as "windows-1252" | "iso-8859-1" | "windows-1251");
  const { totalCount, samples } = findUnrepresentableChars(text, rev);
  if (totalCount > 0) {
    throw new UnrepresentableCharacterError(targetEncoding, totalCount, samples);
  }

  const out = new Uint8Array(new ArrayBuffer(text.length));
  let pos = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    out[pos++] = rev.get(cp)!;
    i += cp > 0xffff ? 2 : 1;
  }
  return pos === out.byteLength ? out : out.slice(0, pos);
}
