/**
 * Version info extraction and comparison (PE `VS_VERSIONINFO` + macOS XML `Info.plist`).
 *
 * Pure, worker-safe, bounded range reads via `read(offset, length)` — never loads
 * whole multi-hundred-MB binaries into memory.
 */
import type { FsStat } from "@/lib/fs/types";
import { DEFAULT_VERSION_FIELDS, type VersionInfo } from "./criteria";

export type { VersionInfo };

export interface VersionExtractor {
  id: string;
  masks: string[];
  extract(
    stat: FsStat,
    read: (offset: number, length: number) => Promise<Uint8Array>
  ): Promise<VersionInfo | null>;
}

const MAX_VERSION_RESOURCE_BYTES = 1024 * 1024;
const MAX_PLIST_BYTES = 256 * 1024;
const RT_VERSION = 16;
const VS_FFI_SIGNATURE = 0xfeef04bd;

function readU16LE(b: Uint8Array, off: number): number {
  return b[off] | (b[off + 1] << 8);
}

function readU32LE(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

function decodeUtf16LEZ(buf: Uint8Array, start: number, limit: number): { text: string; nextOffset: number } {
  const chars: number[] = [];
  let off = start;
  while (off + 1 < limit) {
    const code = readU16LE(buf, off);
    off += 2;
    if (code === 0) break;
    chars.push(code);
  }
  return { text: String.fromCharCode(...chars), nextOffset: off };
}

function decodeUtf16LELen(buf: Uint8Array, start: number, charCount: number, limit: number): string {
  const chars: number[] = [];
  const maxChars = Math.min(charCount, Math.floor(Math.max(0, limit - start) / 2));
  for (let i = 0; i < maxChars; i++) {
    const code = readU16LE(buf, start + i * 2);
    if (code === 0) break;
    chars.push(code);
  }
  return String.fromCharCode(...chars);
}

const PE_STRING_KEY_MAP: Record<string, keyof VersionInfo> = {
  FileVersion: "fileVersion",
  ProductVersion: "productVersion",
  CompanyName: "company",
  ProductName: "product",
  FileDescription: "description",
  LegalCopyright: "copyright",
};

/**
 * Parse a Windows `VS_VERSIONINFO` resource blob (from a PE `.rsrc` section).
 * Exported for unit testing and reuse.
 */
export function parseVsVersionInfo(buf: Uint8Array): VersionInfo | null {
  if (buf.byteLength < 6) return null;
  const totalLen = Math.min(buf.byteLength, readU16LE(buf, 0));
  if (totalLen < 6) return null;
  const valueLen = readU16LE(buf, 2);
  const keyInfo = decodeUtf16LEZ(buf, 6, totalLen);
  if (keyInfo.text !== "VS_VERSION_INFO") return null;

  const info: VersionInfo = {};
  let fixedFileVersion: string | undefined;
  let fixedProductVersion: string | undefined;

  let pos = align4(keyInfo.nextOffset);
  if (valueLen >= 52 && pos + 52 <= totalLen) {
    const sig = readU32LE(buf, pos);
    if (sig === VS_FFI_SIGNATURE) {
      const fileMS = readU32LE(buf, pos + 8);
      const fileLS = readU32LE(buf, pos + 12);
      const prodMS = readU32LE(buf, pos + 16);
      const prodLS = readU32LE(buf, pos + 20);
      fixedFileVersion = `${fileMS >>> 16}.${fileMS & 0xffff}.${fileLS >>> 16}.${fileLS & 0xffff}`;
      fixedProductVersion = `${prodMS >>> 16}.${prodMS & 0xffff}.${prodLS >>> 16}.${prodLS & 0xffff}`;
    }
  }
  pos = align4(pos + valueLen);

  // Walk child blocks looking for StringFileInfo -> StringTable -> String
  while (pos + 6 <= totalLen) {
    const childLen = readU16LE(buf, pos);
    if (childLen < 6 || pos + childLen > totalLen) break;
    const childEnd = pos + childLen;
    const childKey = decodeUtf16LEZ(buf, pos + 6, childEnd);
    if (childKey.text === "StringFileInfo") {
      let stPos = align4(childKey.nextOffset);
      while (stPos + 6 <= childEnd) {
        const stLen = readU16LE(buf, stPos);
        if (stLen < 6 || stPos + stLen > childEnd) break;
        const stEnd = stPos + stLen;
        const stKey = decodeUtf16LEZ(buf, stPos + 6, stEnd);
        let strPos = align4(stKey.nextOffset);
        while (strPos + 6 <= stEnd) {
          const strLen = readU16LE(buf, strPos);
          if (strLen < 6 || strPos + strLen > stEnd) break;
          const strEnd = strPos + strLen;
          const strValLen = readU16LE(buf, strPos + 2); // in UTF-16 code units for wType === 1
          const strType = readU16LE(buf, strPos + 4);
          const entryKey = decodeUtf16LEZ(buf, strPos + 6, strEnd);
          const valStart = align4(entryKey.nextOffset);
          if (strType === 1 && strValLen > 0 && valStart < strEnd) {
            const val = decodeUtf16LELen(buf, valStart, strValLen, strEnd).trim();
            if (val.length > 0) {
              const mapped = PE_STRING_KEY_MAP[entryKey.text] ?? entryKey.text;
              if (info[mapped] === undefined) {
                info[mapped] = val;
              }
            }
          }
          strPos = align4(strEnd);
        }
        stPos = align4(stEnd);
      }
    }
    pos = align4(childEnd);
  }

  if (!info.fileVersion && fixedFileVersion) info.fileVersion = fixedFileVersion;
  if (!info.productVersion && fixedProductVersion) info.productVersion = fixedProductVersion;

  return Object.keys(info).length > 0 ? info : null;
}

interface PeSection {
  virtualAddress: number;
  virtualSize: number;
  rawOffset: number;
  rawSize: number;
}

function rvaToOffset(rva: number, sections: PeSection[]): number | null {
  for (const s of sections) {
    const span = Math.max(s.virtualSize, s.rawSize);
    if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
      return s.rawOffset + (rva - s.virtualAddress);
    }
  }
  return null;
}

/**
 * Windows PE (`.exe`, `.dll`, `.sys`, etc.) `VS_VERSIONINFO` extractor.
 */
export const peVersionExtractor: VersionExtractor = {
  id: "pe-version-info",
  masks: ["*.exe", "*.dll", "*.sys", "*.ocx", "*.drv", "*.cpl", "*.scr", "*.mui"],
  async extract(stat, read): Promise<VersionInfo | null> {
    if (stat.size < 64) return null;
    const dos = await read(0, 64);
    if (dos.byteLength < 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) return null; // "MZ"
    const peOffset = readU32LE(dos, 0x3c);
    if (peOffset < 64 || peOffset + 24 > stat.size) return null;

    const peHead = await read(peOffset, 24);
    if (
      peHead.byteLength < 24 ||
      peHead[0] !== 0x50 ||
      peHead[1] !== 0x45 ||
      peHead[2] !== 0x00 ||
      peHead[3] !== 0x00
    ) {
      return null; // "PE\0\0"
    }

    const numSections = readU16LE(peHead, 6);
    const optHeaderSize = readU16LE(peHead, 20);
    if (numSections === 0 || numSections > 256 || optHeaderSize < 120) return null;

    const optOffset = peOffset + 24;
    if (optOffset + optHeaderSize + numSections * 40 > stat.size) return null;

    const optBuf = await read(optOffset, optHeaderSize);
    if (optBuf.byteLength < 120) return null;

    const magic = readU16LE(optBuf, 0);
    // DataDirectory[2] is the Resource Table (index 2 * 8 = +16 bytes after DataDirectory[0])
    let rsrcDirEntryOff: number;
    let numDataDirsOff: number;
    if (magic === 0x010b) {
      // PE32
      numDataDirsOff = 92;
      rsrcDirEntryOff = 96 + 16;
    } else if (magic === 0x020b) {
      // PE32+
      numDataDirsOff = 108;
      rsrcDirEntryOff = 112 + 16;
    } else {
      return null;
    }

    if (optBuf.byteLength < rsrcDirEntryOff + 8) return null;
    const numDataDirs = readU32LE(optBuf, numDataDirsOff);
    if (numDataDirs <= 2) return null;

    const rsrcRva = readU32LE(optBuf, rsrcDirEntryOff);
    const rsrcSize = readU32LE(optBuf, rsrcDirEntryOff + 4);
    if (rsrcRva === 0 || rsrcSize === 0) return null;

    const secBuf = await read(optOffset + optHeaderSize, numSections * 40);
    if (secBuf.byteLength < numSections * 40) return null;
    const sections: PeSection[] = [];
    for (let i = 0; i < numSections; i++) {
      const base = i * 40;
      sections.push({
        virtualSize: readU32LE(secBuf, base + 8),
        virtualAddress: readU32LE(secBuf, base + 12),
        rawSize: readU32LE(secBuf, base + 16),
        rawOffset: readU32LE(secBuf, base + 20),
      });
    }

    const rsrcFileBase = rvaToOffset(rsrcRva, sections);
    if (rsrcFileBase === null || rsrcFileBase >= stat.size) return null;

    const readRsrcDir = async (
      relOff: number
    ): Promise<Array<{ id: number; isNamed: boolean; isSubdir: boolean; offset: number }>> => {
      const absOff = rsrcFileBase + relOff;
      if (absOff + 16 > stat.size) return [];
      const hdr = await read(absOff, 16);
      if (hdr.byteLength < 16) return [];
      const namedCount = readU16LE(hdr, 12);
      const idCount = readU16LE(hdr, 14);
      const total = Math.min(namedCount + idCount, 1024);
      if (total === 0) return [];
      const entriesBuf = await read(absOff + 16, total * 8);
      const out: Array<{ id: number; isNamed: boolean; isSubdir: boolean; offset: number }> = [];
      for (let i = 0; i < total && (i + 1) * 8 <= entriesBuf.byteLength; i++) {
        const nameOrId = readU32LE(entriesBuf, i * 8);
        const offToData = readU32LE(entriesBuf, i * 8 + 4);
        out.push({
          id: nameOrId & 0x7fffffff,
          isNamed: (nameOrId & 0x80000000) !== 0,
          isSubdir: (offToData & 0x80000000) !== 0,
          offset: offToData & 0x7fffffff,
        });
      }
      return out;
    };

    // Level 1: Resource Type -> RT_VERSION (16)
    const types = await readRsrcDir(0);
    const verType = types.find((e) => !e.isNamed && e.id === RT_VERSION && e.isSubdir);
    if (!verType) return null;

    // Level 2: Resource Name/ID -> first entry
    const names = await readRsrcDir(verType.offset);
    const verName = names.find((e) => e.isSubdir);
    if (!verName) return null;

    // Level 3: Language -> first data entry
    const langs = await readRsrcDir(verName.offset);
    const verLang = langs.find((e) => !e.isSubdir);
    if (!verLang) return null;

    const dataEntryOff = rsrcFileBase + verLang.offset;
    if (dataEntryOff + 16 > stat.size) return null;
    const dataEntry = await read(dataEntryOff, 16);
    if (dataEntry.byteLength < 16) return null;

    const dataRva = readU32LE(dataEntry, 0);
    const dataSize = readU32LE(dataEntry, 4);
    if (dataSize === 0 || dataSize > MAX_VERSION_RESOURCE_BYTES) return null;

    const dataFileOff = rvaToOffset(dataRva, sections);
    if (dataFileOff === null || dataFileOff + dataSize > stat.size) return null;

    const verBytes = await read(dataFileOff, dataSize);
    return parseVsVersionInfo(verBytes);
  },
};

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * macOS XML `Info.plist` version extractor.
 */
export const plistVersionExtractor: VersionExtractor = {
  id: "macos-plist-version",
  masks: ["Info.plist", "*.plist"],
  async extract(stat, read): Promise<VersionInfo | null> {
    if (stat.size === 0 || stat.size > MAX_PLIST_BYTES) return null;
    const bytes = await read(0, Math.min(stat.size, MAX_PLIST_BYTES));
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (!text.includes("<plist")) return null;

    const pairs = new Map<string, string>();
    const re = /<key>\s*([^<]+?)\s*<\/key>\s*<string>([\s\S]*?)<\/string>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      pairs.set(m[1].trim(), decodeXmlEntities(m[2].trim()));
    }

    const info: VersionInfo = {};
    if (pairs.has("CFBundleVersion")) info.fileVersion = pairs.get("CFBundleVersion");
    if (pairs.has("CFBundleShortVersionString")) {
      info.productVersion = pairs.get("CFBundleShortVersionString");
    }
    if (pairs.has("CFBundleName")) info.product = pairs.get("CFBundleName");
    if (pairs.has("CFBundleDisplayName") && !info.product) {
      info.product = pairs.get("CFBundleDisplayName");
    }
    if (pairs.has("NSHumanReadableCopyright")) info.copyright = pairs.get("NSHumanReadableCopyright");
    if (pairs.has("CFBundleIdentifier")) info.description = pairs.get("CFBundleIdentifier");

    return Object.keys(info).length > 0 ? info : null;
  },
};

export const BUILTIN_VERSION_EXTRACTORS: readonly VersionExtractor[] = [
  peVersionExtractor,
  plistVersionExtractor,
];

function matchesMask(name: string, mask: string): boolean {
  const escaped = mask
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(name);
}

/**
 * Extract version metadata for a file using matching extractors (with bounded range reads).
 * Returns `null` when no version info is available.
 */
export async function extractVersionInfo(
  stat: FsStat,
  read: (offset: number, length: number) => Promise<Uint8Array>,
  extractors: readonly VersionExtractor[] = BUILTIN_VERSION_EXTRACTORS
): Promise<VersionInfo | null> {
  const matched = extractors.filter((ex) => ex.masks.some((m) => matchesMask(stat.name, m)));
  for (const ex of matched) {
    try {
      const info = await ex.extract(stat, read);
      if (info) return info;
    } catch {
      // Corrupt binary or unreadable resource -> treat as absent version info.
    }
  }
  return null;
}

export interface VersionCompareOutcome {
  result: "equal" | "different" | "unknown";
  differingFields: string[];
  reason?: string;
}

/**
 * Compare selected version fields between two files.
 * Missing version info on either side (or no selected fields present) yields `"unknown"`, not `"different"`.
 */
export function compareVersionInfo(
  left: VersionInfo | null | undefined,
  right: VersionInfo | null | undefined,
  fields: readonly string[] = DEFAULT_VERSION_FIELDS
): VersionCompareOutcome {
  const activeFields = fields.length > 0 ? fields : DEFAULT_VERSION_FIELDS;
  if (!left || !right) {
    return {
      result: "unknown",
      differingFields: [],
      reason: "version info missing on one or both sides",
    };
  }

  let comparedAny = false;
  const differing: string[] = [];

  for (const field of activeFields) {
    const lv = left[field];
    const rv = right[field];
    if (lv === undefined && rv === undefined) continue;
    comparedAny = true;
    if (lv !== rv) {
      differing.push(field);
    }
  }

  if (!comparedAny) {
    return {
      result: "unknown",
      differingFields: [],
      reason: `none of selected version fields (${activeFields.join(", ")}) present`,
    };
  }

  if (differing.length > 0) {
    return {
      result: "different",
      differingFields: differing,
      reason: `version fields differ: ${differing.join(", ")}`,
    };
  }

  return { result: "equal", differingFields: [] };
}
