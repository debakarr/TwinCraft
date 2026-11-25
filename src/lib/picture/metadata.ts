/**
 * Pure binary header and EXIF metadata parser for common image formats.
 *
 * Supports PNG, JPEG, GIF, WebP, BMP, TIFF, and SVG without any DOM usage,
 * network requests, or script execution. All reads are bounds-checked so
 * truncated or hostile files degrade cleanly.
 */
import type { ImageMetadata, MetadataDiffRow, PictureFormat } from "./types";

const MAX_CHUNKS = 2048;
const MAX_IFD_ENTRIES = 256;

const TIFF_COMPRESSION_NAMES: Record<number, string> = {
  1: "Uncompressed",
  2: "CCITT 1D",
  3: "CCITT Group 3",
  4: "CCITT Group 4",
  5: "LZW",
  6: "Old-style JPEG",
  7: "JPEG",
  8: "Deflate (Adobe)",
  32773: "PackBits",
  32946: "Deflate",
  34712: "JPEG 2000",
};

const EXIF_TAG_NAMES: Record<number, string> = {
  0x010f: "Camera Make",
  0x0110: "Camera Model",
  0x0112: "Orientation",
  0x0131: "Software",
  0x0132: "DateTime",
  0x013b: "Artist",
  0x8298: "Copyright",
  0x829a: "ExposureTime",
  0x829d: "FNumber",
  0x8827: "ISO",
  0x9003: "DateTimeOriginal",
  0x920a: "FocalLength",
  0xa001: "ColorSpace",
};

function ascii(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(bytes.byteLength, start + len);
  let out = "";
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    if (c === 0) break;
    if (c >= 0x20 && c <= 0x7e) out += String.fromCharCode(c);
  }
  return out.trim();
}

export function detectImageFormat(bytes: Uint8Array, fileName?: string): PictureFormat {
  if (bytes.byteLength >= 8) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return "png";
    }
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "gif";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "bmp";
  }
  if (
    bytes.byteLength >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return "tiff";
  }

  // Check SVG text header safely (first 1024 bytes).
  const headLen = Math.min(bytes.byteLength, 1024);
  if (headLen > 4) {
    let hasNul = false;
    for (let i = 0; i < headLen; i++) {
      if (bytes[i] === 0) {
        hasNul = true;
        break;
      }
    }
    if (!hasNul) {
      const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, headLen));
      if (/<svg[\s>]/i.test(head)) {
        return "svg";
      }
    }
  }

  if (fileName) {
    const ext = fileName.toLowerCase().split(".").pop();
    if (ext === "png") return "png";
    if (ext === "jpg" || ext === "jpeg") return "jpeg";
    if (ext === "gif") return "gif";
    if (ext === "webp") return "webp";
    if (ext === "bmp") return "bmp";
    if (ext === "tif" || ext === "tiff") return "tiff";
    if (ext === "svg") return "svg";
  }

  return "unknown";
}

export function mimeTypeForFormat(format: string): string {
  switch (format.toLowerCase()) {
    case "png":
      return "image/png";
    case "jpeg":
    case "jpg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    case "tiff":
    case "tif":
      return "image/tiff";
    case "svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}

interface TiffParseResult {
  width?: number;
  height?: number;
  bitDepth?: number;
  orientation?: number;
  compression?: string;
  dpi?: { x: number; y: number };
  colorSpace?: string;
  colorProfileWarning?: string;
  exif: Record<string, string | number>;
}

function parseTiffStructure(bytes: Uint8Array, baseOffset: number): TiffParseResult {
  const result: TiffParseResult = { exif: {} };
  if (baseOffset + 8 > bytes.byteLength) return result;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const b0 = bytes[baseOffset];
  const b1 = bytes[baseOffset + 1];
  let le: boolean;
  if (b0 === 0x49 && b1 === 0x49) le = true;
  else if (b0 === 0x4d && b1 === 0x4d) le = false;
  else return result;

  if (view.getUint16(baseOffset + 2, le) !== 42) return result;
  const ifd0Offset = view.getUint32(baseOffset + 4, le);

  let xRes: number | undefined;
  let yRes: number | undefined;
  let resUnit = 2; // 2 = inches, 3 = cm
  let exifSubIfdOffset: number | undefined;

  const readIfd = (relOffset: number, isSubIfd: boolean) => {
    const abs = baseOffset + relOffset;
    if (abs + 2 > bytes.byteLength || abs < baseOffset) return;
    const count = Math.min(view.getUint16(abs, le), MAX_IFD_ENTRIES);
    for (let i = 0; i < count; i++) {
      const entryOff = abs + 2 + i * 12;
      if (entryOff + 12 > bytes.byteLength) break;
      const tag = view.getUint16(entryOff, le);
      const type = view.getUint16(entryOff + 2, le);
      const valCount = view.getUint32(entryOff + 4, le);
      const valOffField = entryOff + 8;

      const typeSize =
        type === 1 || type === 2 || type === 6 || type === 7
          ? 1
          : type === 3 || type === 8
            ? 2
            : type === 4 || type === 9 || type === 11
              ? 4
              : type === 5 || type === 10 || type === 12
                ? 8
                : 0;
      if (typeSize === 0) continue;

      const totalBytes = typeSize * valCount;
      const dataAbs = totalBytes <= 4 ? valOffField : baseOffset + view.getUint32(valOffField, le);
      if (dataAbs < baseOffset || dataAbs + totalBytes > bytes.byteLength) continue;

      const readNumeric = (): number | undefined => {
        if (type === 3 && valCount >= 1) return view.getUint16(dataAbs, le);
        if (type === 4 && valCount >= 1) return view.getUint32(dataAbs, le);
        if (type === 1 && valCount >= 1) return bytes[dataAbs];
        if (type === 5 && valCount >= 1 && dataAbs + 8 <= bytes.byteLength) {
          const num = view.getUint32(dataAbs, le);
          const den = view.getUint32(dataAbs + 4, le);
          return den === 0 ? undefined : num / den;
        }
        return undefined;
      };

      if (!isSubIfd) {
        if (tag === 0x0100) result.width = readNumeric();
        else if (tag === 0x0101) result.height = readNumeric();
        else if (tag === 0x0102) result.bitDepth = readNumeric();
        else if (tag === 0x0103) {
          const comp = readNumeric();
          if (comp !== undefined) {
            result.compression = TIFF_COMPRESSION_NAMES[comp] ?? `Compression #${comp}`;
          }
        } else if (tag === 0x0112) {
          const ori = readNumeric();
          if (ori !== undefined && ori >= 1 && ori <= 8) result.orientation = ori;
        } else if (tag === 0x011a) {
          xRes = readNumeric();
        } else if (tag === 0x011b) {
          yRes = readNumeric();
        } else if (tag === 0x0128) {
          const u = readNumeric();
          if (u !== undefined) resUnit = u;
        } else if (tag === 0x8769) {
          exifSubIfdOffset = readNumeric();
        }
      }

      const tagName = EXIF_TAG_NAMES[tag];
      if (tagName) {
        if (type === 2) {
          const str = ascii(bytes, dataAbs, Math.min(valCount, 128));
          if (str) result.exif[tagName] = str;
        } else {
          const num = readNumeric();
          if (num !== undefined && Number.isFinite(num)) {
            if (tag === 0xa001) {
              if (num === 1) {
                result.colorSpace = "sRGB";
                result.exif[tagName] = "sRGB";
              } else if (num === 0xffff) {
                result.colorSpace = "Uncalibrated";
                result.colorProfileWarning =
                  "Embedded EXIF color space is Uncalibrated (non-sRGB); pixel comparison assumes sRGB.";
                result.exif[tagName] = "Uncalibrated";
              } else {
                result.exif[tagName] = num;
              }
            } else if (tag === 0x829a && num > 0 && num < 1) {
              result.exif[tagName] = `1/${Math.round(1 / num)}s`;
            } else if (tag === 0x829d) {
              result.exif[tagName] = `f/${Number(num.toFixed(1))}`;
            } else if (tag === 0x920a) {
              result.exif[tagName] = `${Number(num.toFixed(1))}mm`;
            } else {
              result.exif[tagName] = Number.isInteger(num) ? num : Number(num.toFixed(3));
            }
          }
        }
      }
    }
  };

  readIfd(ifd0Offset, false);
  if (exifSubIfdOffset !== undefined) {
    readIfd(exifSubIfdOffset, true);
  }

  if (xRes && yRes && xRes > 0 && yRes > 0) {
    const scale = resUnit === 3 ? 2.54 : 1;
    result.dpi = {
      x: Math.round(xRes * scale),
      y: Math.round(yRes * scale),
    };
  }

  return result;
}

function parsePngMetadata(bytes: Uint8Array): ImageMetadata {
  const meta: ImageMetadata = {
    width: 0,
    height: 0,
    format: "png",
    colorSpace: "sRGB",
    fileSize: bytes.byteLength,
  };
  if (bytes.byteLength < 24) return meta;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let offset = 8;
  let chunks = 0;
  let sawIccp: string | undefined;
  let sawSrgb = false;

  while (offset + 12 <= bytes.byteLength && chunks < MAX_CHUNKS) {
    chunks++;
    const length = view.getUint32(offset, false);
    const type = ascii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) break;

    if (type === "IHDR" && length >= 13) {
      meta.width = view.getUint32(dataStart, false);
      meta.height = view.getUint32(dataStart + 4, false);
      meta.bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      meta.hasAlpha = colorType === 4 || colorType === 6;
      if (colorType === 0 || colorType === 4) {
        meta.colorSpace = "Grayscale";
      }
    } else if (type === "tRNS") {
      meta.hasAlpha = true;
    } else if (type === "pHYs" && length >= 9) {
      const ppuX = view.getUint32(dataStart, false);
      const ppuY = view.getUint32(dataStart + 4, false);
      const unit = bytes[dataStart + 8];
      if (unit === 1 && ppuX > 0 && ppuY > 0) {
        meta.dpi = {
          x: Math.round(ppuX * 0.0254),
          y: Math.round(ppuY * 0.0254),
        };
      }
    } else if (type === "sRGB") {
      sawSrgb = true;
      meta.colorSpace = "sRGB";
    } else if (type === "iCCP" && length > 2) {
      sawIccp = ascii(bytes, dataStart, Math.min(79, length)) || "Embedded ICC";
    } else if (type === "acTL" && length >= 8) {
      const numFrames = view.getUint32(dataStart, false);
      if (numFrames > 1) meta.frames = numFrames;
    } else if (type === "eXIf" && length >= 8) {
      const parsed = parseTiffStructure(bytes, dataStart);
      if (parsed.orientation) meta.orientation = parsed.orientation;
      if (Object.keys(parsed.exif).length > 0) {
        meta.exif = { ...(meta.exif ?? {}), ...parsed.exif };
      }
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (sawIccp && !sawSrgb) {
    meta.colorSpace = `ICC (${sawIccp})`;
    if (!/srgb/i.test(sawIccp)) {
      meta.colorProfileWarning = `Embedded color profile "${sawIccp}" differs from sRGB; comparison uses browser-decoded sRGB pixels.`;
    }
  }

  return meta;
}

function parseJpegMetadata(bytes: Uint8Array): ImageMetadata {
  const meta: ImageMetadata = {
    width: 0,
    height: 0,
    format: "jpeg",
    colorSpace: "sRGB",
    hasAlpha: false,
    fileSize: bytes.byteLength,
  };
  if (bytes.byteLength < 4) return meta;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let offset = 2;
  let segments = 0;

  while (offset + 4 <= bytes.byteLength && segments < MAX_CHUNKS) {
    segments++;
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.byteLength) break;
    const segLen = view.getUint16(offset, false);
    if (segLen < 2 || offset + segLen > bytes.byteLength) break;
    const dataStart = offset + 2;
    const dataLen = segLen - 2;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (dataLen >= 6) {
        meta.bitDepth = bytes[dataStart];
        meta.height = view.getUint16(dataStart + 1, false);
        meta.width = view.getUint16(dataStart + 3, false);
        const components = bytes[dataStart + 5];
        if (components === 1) meta.colorSpace = "Grayscale";
        else if (components === 4) {
          meta.colorSpace = "CMYK";
          meta.colorProfileWarning =
            "Image uses CMYK color space; browser converts to sRGB for pixel comparison.";
        }
      }
    } else if (marker === 0xe0 && dataLen >= 12) {
      // JFIF APP0
      if (ascii(bytes, dataStart, 5) === "JFIF") {
        const units = bytes[dataStart + 7];
        const xDensity = view.getUint16(dataStart + 8, false);
        const yDensity = view.getUint16(dataStart + 10, false);
        if (units === 1 && xDensity > 0 && yDensity > 0) {
          meta.dpi = { x: xDensity, y: yDensity };
        } else if (units === 2 && xDensity > 0 && yDensity > 0) {
          meta.dpi = { x: Math.round(xDensity * 2.54), y: Math.round(yDensity * 2.54) };
        }
      }
    } else if (marker === 0xe1 && dataLen >= 14) {
      // EXIF APP1
      if (ascii(bytes, dataStart, 5) === "Exif" && bytes[dataStart + 4] === 0 && bytes[dataStart + 5] === 0) {
        const parsed = parseTiffStructure(bytes, dataStart + 6);
        if (parsed.orientation) meta.orientation = parsed.orientation;
        if (parsed.dpi && !meta.dpi) meta.dpi = parsed.dpi;
        if (parsed.colorSpace && meta.colorSpace === "sRGB") {
          meta.colorSpace = parsed.colorSpace;
        }
        if (parsed.colorProfileWarning && !meta.colorProfileWarning) {
          meta.colorProfileWarning = parsed.colorProfileWarning;
        }
        if (Object.keys(parsed.exif).length > 0) {
          meta.exif = { ...(meta.exif ?? {}), ...parsed.exif };
        }
      }
    } else if (marker === 0xe2 && dataLen > 16) {
      // ICC_PROFILE APP2
      if (ascii(bytes, dataStart, 12) === "ICC_PROFILE") {
        const iccHead = ascii(bytes, dataStart + 14, Math.min(dataLen - 14, 128));
        if (/p3|display\s*p3/i.test(iccHead)) {
          meta.colorSpace = "Display P3";
          meta.colorProfileWarning =
            "Embedded Display P3 ICC profile differs from sRGB; pixel comparison uses decoded sRGB values.";
        } else if (/adobe/i.test(iccHead)) {
          meta.colorSpace = "Adobe RGB";
          meta.colorProfileWarning =
            "Embedded Adobe RGB ICC profile differs from sRGB; pixel comparison uses decoded sRGB values.";
        } else if (!/srgb/i.test(iccHead) && meta.colorSpace === "sRGB") {
          meta.colorSpace = "Embedded ICC";
          meta.colorProfileWarning =
            "Embedded ICC color profile detected; pixel comparison assumes sRGB.";
        }
      }
    }

    offset += segLen;
  }

  return meta;
}

function parseGifMetadata(bytes: Uint8Array): ImageMetadata {
  const meta: ImageMetadata = {
    width: 0,
    height: 0,
    format: "gif",
    colorSpace: "sRGB (Indexed)",
    hasAlpha: false,
    fileSize: bytes.byteLength,
  };
  if (bytes.byteLength < 13) return meta;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  meta.width = view.getUint16(6, true);
  meta.height = view.getUint16(8, true);
  const packed = bytes[10];
  meta.bitDepth = ((packed >> 4) & 0x07) + 1;

  let offset = 13;
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    offset += gctSize;
  }

  let frames = 0;
  let guard = 0;

  const skipSubBlocks = () => {
    while (offset < bytes.byteLength) {
      const subLen = bytes[offset++];
      if (subLen === 0) break;
      offset += subLen;
    }
  };

  while (offset < bytes.byteLength && guard < MAX_CHUNKS * 4) {
    guard++;
    const intro = bytes[offset++];
    if (intro === 0x3b) break; // Trailer
    if (intro === 0x2c) {
      // Image Descriptor
      frames++;
      if (offset + 9 > bytes.byteLength) break;
      const imgPacked = bytes[offset + 8];
      offset += 9;
      if (imgPacked & 0x80) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (offset >= bytes.byteLength) break;
      offset++; // LZW min code size
      skipSubBlocks();
    } else if (intro === 0x21) {
      // Extension
      if (offset >= bytes.byteLength) break;
      const label = bytes[offset++];
      if (label === 0xf9 && offset + 5 <= bytes.byteLength) {
        // Graphic Control Extension
        const blockSize = bytes[offset];
        if (blockSize >= 4 && (bytes[offset + 1] & 0x01) !== 0) {
          meta.hasAlpha = true;
        }
      }
      skipSubBlocks();
    } else {
      break;
    }
  }

  if (frames > 0) meta.frames = frames;
  return meta;
}

function parseWebpMetadata(bytes: Uint8Array): ImageMetadata {
  const meta: ImageMetadata = {
    width: 0,
    height: 0,
    format: "webp",
    colorSpace: "sRGB",
    bitDepth: 8,
    hasAlpha: false,
    fileSize: bytes.byteLength,
  };
  if (bytes.byteLength < 20) return meta;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let offset = 12;
  let chunks = 0;
  let frames = 0;

  while (offset + 8 <= bytes.byteLength && chunks < MAX_CHUNKS) {
    chunks++;
    const fourcc = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const nextOffset = dataStart + size + (size & 1);
    if (dataStart + size > bytes.byteLength) break;

    if (fourcc === "VP8 " && size >= 10) {
      // Lossy VP8 bitstream frame header
      if (bytes[dataStart + 3] === 0x9d && bytes[dataStart + 4] === 0x01 && bytes[dataStart + 5] === 0x2a) {
        meta.width = view.getUint16(dataStart + 6, true) & 0x3fff;
        meta.height = view.getUint16(dataStart + 8, true) & 0x3fff;
      }
    } else if (fourcc === "VP8L" && size >= 5) {
      if (bytes[dataStart] === 0x2f) {
        const b1 = bytes[dataStart + 1];
        const b2 = bytes[dataStart + 2];
        const b3 = bytes[dataStart + 3];
        const b4 = bytes[dataStart + 4];
        meta.width = 1 + (b1 | ((b2 & 0x3f) << 8));
        meta.height = 1 + (((b2 & 0xc0) >> 6) | (b3 << 2) | ((b4 & 0x0f) << 10));
        meta.hasAlpha = (b4 & 0x10) !== 0;
      }
    } else if (fourcc === "VP8X" && size >= 10) {
      const flags = bytes[dataStart];
      meta.hasAlpha = (flags & 0x10) !== 0;
      if (flags & 0x20) {
        meta.colorSpace = "Embedded ICC";
        meta.colorProfileWarning =
          "Embedded ICC profile in WebP; pixel comparison uses browser-decoded sRGB values.";
      }
      meta.width = 1 + (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16));
      meta.height = 1 + (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16));
    } else if (fourcc === "ANMF") {
      frames++;
    } else if (fourcc === "EXIF" && size >= 8) {
      const exifOff = ascii(bytes, dataStart, 4) === "Exif" ? dataStart + 6 : dataStart;
      const parsed = parseTiffStructure(bytes, exifOff);
      if (parsed.orientation) meta.orientation = parsed.orientation;
      if (Object.keys(parsed.exif).length > 0) {
        meta.exif = { ...(meta.exif ?? {}), ...parsed.exif };
      }
    }

    offset = nextOffset;
  }

  if (frames > 1) meta.frames = frames;
  return meta;
}

function parseBmpMetadata(bytes: Uint8Array): ImageMetadata {
  const meta: ImageMetadata = {
    width: 0,
    height: 0,
    format: "bmp",
    colorSpace: "sRGB",
    fileSize: bytes.byteLength,
  };
  if (bytes.byteLength < 26) return meta;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dibSize = view.getUint32(14, true);
  if (dibSize >= 40 && bytes.byteLength >= 54) {
    meta.width = Math.abs(view.getInt32(18, true));
    meta.height = Math.abs(view.getInt32(22, true));
    meta.bitDepth = view.getUint16(28, true);
    const comp = view.getUint32(30, true);
    const xPpm = view.getInt32(38, true);
    const yPpm = view.getInt32(42, true);
    if (xPpm > 0 && yPpm > 0) {
      meta.dpi = {
        x: Math.round(xPpm * 0.0254),
        y: Math.round(yPpm * 0.0254),
      };
    }
    meta.hasAlpha = meta.bitDepth === 32;
    if (comp !== 0 && comp !== 3) {
      meta.compression = `BMP compression #${comp}`;
    }
  } else if (dibSize === 12 && bytes.byteLength >= 26) {
    meta.width = view.getUint16(18, true);
    meta.height = view.getUint16(20, true);
    meta.bitDepth = view.getUint16(24, true);
  }
  return meta;
}

function parseTiffMetadata(bytes: Uint8Array): ImageMetadata {
  const parsed = parseTiffStructure(bytes, 0);
  return {
    width: parsed.width ?? 0,
    height: parsed.height ?? 0,
    format: "tiff",
    bitDepth: parsed.bitDepth,
    dpi: parsed.dpi,
    colorSpace: parsed.colorSpace ?? "sRGB",
    colorProfileWarning: parsed.colorProfileWarning,
    orientation: parsed.orientation,
    compression: parsed.compression,
    fileSize: bytes.byteLength,
    ...(Object.keys(parsed.exif).length > 0 ? { exif: parsed.exif } : {}),
  };
}

function parseSvgMetadata(bytes: Uint8Array): ImageMetadata {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(
    bytes.subarray(0, Math.min(bytes.byteLength, 4096))
  );
  const svgMatch = /<svg\b([^>]*)>/i.exec(head);
  let width = 0;
  let height = 0;
  if (svgMatch) {
    const attrs = svgMatch[1];
    const wMatch = /\bwidth\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)/i.exec(attrs);
    const hMatch = /\bheight\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)/i.exec(attrs);
    if (wMatch) width = Math.round(Number(wMatch[1]));
    if (hMatch) height = Math.round(Number(hMatch[1]));
    if (!width || !height) {
      const vbMatch =
        /\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)/i.exec(attrs);
      if (vbMatch) {
        if (!width) width = Math.round(Number(vbMatch[1]));
        if (!height) height = Math.round(Number(vbMatch[2]));
      }
    }
  }
  return {
    width,
    height,
    format: "svg",
    colorSpace: "sRGB",
    hasAlpha: true,
    fileSize: bytes.byteLength,
  };
}

/**
 * Parse format and header/EXIF metadata directly from raw image bytes.
 * Never executes scripts or makes network calls.
 */
export function parseImageMetadata(bytes: Uint8Array, fileName?: string): ImageMetadata {
  const format = detectImageFormat(bytes, fileName);
  switch (format) {
    case "png":
      return parsePngMetadata(bytes);
    case "jpeg":
      return parseJpegMetadata(bytes);
    case "gif":
      return parseGifMetadata(bytes);
    case "webp":
      return parseWebpMetadata(bytes);
    case "bmp":
      return parseBmpMetadata(bytes);
    case "tiff":
      return parseTiffMetadata(bytes);
    case "svg":
      return parseSvgMetadata(bytes);
    default:
      return {
        width: 0,
        height: 0,
        format: "unknown",
        fileSize: bytes.byteLength,
      };
  }
}

function fmtMetaVal(v: unknown): string {
  if (v === undefined || v === null || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v);
}

/**
 * Build a side-by-side comparison table of image metadata and EXIF fields,
 * flagging fields that differ between left and right.
 */
export function diffImageMetadata(
  left: ImageMetadata | null,
  right: ImageMetadata | null,
  paths?: { leftPath?: string; rightPath?: string }
): MetadataDiffRow[] {
  const rows: MetadataDiffRow[] = [];
  const push = (key: string, label: string, l: string, r: string) => {
    rows.push({
      key,
      label,
      leftValue: l,
      rightValue: r,
      differs: Boolean(left && right) && l !== r,
    });
  };

  push(
    "dimensions",
    "Dimensions",
    left && left.width > 0 ? `${left.width} × ${left.height}` : "—",
    right && right.width > 0 ? `${right.width} × ${right.height}` : "—"
  );
  push("format", "Format", left ? left.format.toUpperCase() : "—", right ? right.format.toUpperCase() : "—");
  push("bitDepth", "Bit depth", fmtMetaVal(left?.bitDepth ? `${left.bitDepth}-bit` : undefined), fmtMetaVal(right?.bitDepth ? `${right.bitDepth}-bit` : undefined));
  push("alpha", "Alpha channel", fmtMetaVal(left?.hasAlpha), fmtMetaVal(right?.hasAlpha));
  push(
    "dpi",
    "DPI",
    left?.dpi ? `${left.dpi.x} × ${left.dpi.y}` : "—",
    right?.dpi ? `${right.dpi.x} × ${right.dpi.y}` : "—"
  );
  push("colorSpace", "Color space", fmtMetaVal(left?.colorSpace), fmtMetaVal(right?.colorSpace));
  if ((left?.frames ?? 0) > 1 || (right?.frames ?? 0) > 1) {
    push("frames", "Animation frames", fmtMetaVal(left?.frames ?? 1), fmtMetaVal(right?.frames ?? 1));
  }
  if (left?.compression || right?.compression) {
    push("compression", "Compression", fmtMetaVal(left?.compression), fmtMetaVal(right?.compression));
  }
  push(
    "fileSize",
    "File size",
    left?.fileSize !== undefined ? `${left.fileSize.toLocaleString()} B` : "—",
    right?.fileSize !== undefined ? `${right.fileSize.toLocaleString()} B` : "—"
  );
  if (paths?.leftPath || paths?.rightPath) {
    push("path", "Path", fmtMetaVal(paths.leftPath), fmtMetaVal(paths.rightPath));
  }

  // Merge EXIF keys from both sides in sorted order.
  const exifKeys = new Set<string>();
  if (left?.exif) for (const k of Object.keys(left.exif)) exifKeys.add(k);
  if (right?.exif) for (const k of Object.keys(right.exif)) exifKeys.add(k);
  for (const k of [...exifKeys].sort()) {
    push(
      `exif:${k}`,
      `EXIF: ${k}`,
      fmtMetaVal(left?.exif?.[k]),
      fmtMetaVal(right?.exif?.[k])
    );
  }

  return rows;
}
