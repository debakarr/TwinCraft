/**
 * Pure-Node image decoding for headless Picture Compare (`src/cli/`).
 *
 * Decodes PNG (via `node:zlib` inflate + scanline unfiltering) and uncompressed
 * BMP directly into RGBA `DecodedImage` buffers without any DOM, Canvas, or
 * Electron APIs. Other formats (JPEG, WebP, GIF, TIFF, SVG) return parsed
 * metadata and fall back cleanly to metadata + byte-equality reporting.
 */
import zlib from "node:zlib";
import { parseImageMetadata } from "@/lib/picture/metadata";
import type { DecodedImage, ImageMetadata } from "@/lib/picture/types";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const HARD_PIXEL_LIMIT = 400_000_000;
const CLI_PIXEL_BUDGET = 32_000_000;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngPixels(bytes: Uint8Array, metadata: ImageMetadata): Uint8ClampedArray | null {
  if (bytes.byteLength < 8) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  while (pos + 12 <= bytes.byteLength) {
    const len = view.getUint32(pos, false);
    const type = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7]
    );
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.byteLength) break;

    if (type === "IHDR" && len >= 13) {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
      if (width === 0 || height === 0 || width * height > HARD_PIXEL_LIMIT || width * height > CLI_PIXEL_BUDGET) {
        return null;
      }
      if (interlace !== 0) {
        // Interlaced Adam7 PNG falls back to metadata+byte compare in CLI.
        return null;
      }
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }

    pos = dataEnd + 4;
  }

  if (width === 0 || height === 0 || idatChunks.length === 0) return null;

  const compressedLen = idatChunks.reduce((acc, c) => acc + c.byteLength, 0);
  const compressed = new Uint8Array(compressedLen);
  let off = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, off);
    off += chunk.byteLength;
  }

  let raw: Uint8Array;
  try {
    const inflated = zlib.inflateSync(compressed);
    raw = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  } catch {
    return null;
  }

  let channels = 0;
  switch (colorType) {
    case 0:
      channels = 1;
      break;
    case 2:
      channels = 3;
      break;
    case 3:
      channels = 1;
      break;
    case 4:
      channels = 2;
      break;
    case 6:
      channels = 4;
      break;
    default:
      return null;
  }

  const bitsPerPixel = channels * bitDepth;
  const bytesPerPixel = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const stride = rowBytes + 1;
  if (raw.byteLength < height * stride) return null;

  const unfiltered = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride];
    const rowIn = y * stride + 1;
    const rowOut = y * rowBytes;
    const prevOut = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const val = raw[rowIn + x];
      const a = x >= bytesPerPixel ? unfiltered[rowOut + x - bytesPerPixel] : 0;
      const b = y > 0 ? unfiltered[prevOut + x] : 0;
      const c = y > 0 && x >= bytesPerPixel ? unfiltered[prevOut + x - bytesPerPixel] : 0;

      let recon: number;
      switch (filter) {
        case 0:
          recon = val;
          break;
        case 1:
          recon = (val + a) & 0xff;
          break;
        case 2:
          recon = (val + b) & 0xff;
          break;
        case 3:
          recon = (val + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          recon = (val + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          return null;
      }
      unfiltered[rowOut + x] = recon;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);

  const readSample = (rowStart: number, pixelIndex: number, chIdx: number): number => {
    if (bitDepth === 8) {
      return unfiltered[rowStart + pixelIndex * channels + chIdx];
    }
    if (bitDepth === 16) {
      return unfiltered[rowStart + (pixelIndex * channels + chIdx) * 2];
    }
    // 1, 2, or 4 bits per sample (grayscale or indexed)
    const totalBits = pixelIndex * bitsPerPixel;
    const byteIdx = rowStart + (totalBits >> 3);
    const bitOff = 8 - bitDepth - (totalBits & 7);
    const mask = (1 << bitDepth) - 1;
    const rawVal = (unfiltered[byteIdx] >> bitOff) & mask;
    if (colorType === 3) return rawVal;
    return Math.round((rawVal * 255) / mask);
  };

  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[dst] = readSample(rowStart, x, 0);
        rgba[dst + 1] = readSample(rowStart, x, 1);
        rgba[dst + 2] = readSample(rowStart, x, 2);
        rgba[dst + 3] = readSample(rowStart, x, 3);
      } else if (colorType === 2) {
        const r = readSample(rowStart, x, 0);
        const g = readSample(rowStart, x, 1);
        const b = readSample(rowStart, x, 2);
        let a = 255;
        if (trns && trns.byteLength >= 6 && bitDepth === 8) {
          if (r === trns[1] && g === trns[3] && b === trns[5]) a = 0;
        }
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = a;
      } else if (colorType === 0) {
        const g = readSample(rowStart, x, 0);
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = 255;
      } else if (colorType === 4) {
        const g = readSample(rowStart, x, 0);
        const a = readSample(rowStart, x, 1);
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = a;
      } else if (colorType === 3 && palette) {
        const idx = readSample(rowStart, x, 0);
        const pOff = idx * 3;
        rgba[dst] = pOff + 2 < palette.byteLength ? palette[pOff] : 0;
        rgba[dst + 1] = pOff + 2 < palette.byteLength ? palette[pOff + 1] : 0;
        rgba[dst + 2] = pOff + 2 < palette.byteLength ? palette[pOff + 2] : 0;
        rgba[dst + 3] = trns && idx < trns.byteLength ? trns[idx] : 255;
      }
    }
  }

  if (metadata.width === 0) metadata.width = width;
  if (metadata.height === 0) metadata.height = height;
  return rgba;
}

function decodeBmpPixels(bytes: Uint8Array, metadata: ImageMetadata): Uint8ClampedArray | null {
  if (bytes.byteLength < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelOffset = view.getUint32(10, true);
  const width = view.getInt32(18, true);
  const rawHeight = view.getInt32(22, true);
  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);
  const bpp = view.getUint16(28, true);
  const compression = view.getUint32(30, true);
  if (compression !== 0 || (bpp !== 24 && bpp !== 32) || width <= 0 || height <= 0) return null;
  if (width * height > CLI_PIXEL_BUDGET) return null;

  const bytesPerPixel = bpp / 8;
  const rowStride = Math.floor((bpp * width + 31) / 32) * 4;
  if (pixelOffset + rowStride * height > bytes.byteLength) return null;

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    const rowBase = pixelOffset + srcY * rowStride;
    for (let x = 0; x < width; x++) {
      const src = rowBase + x * bytesPerPixel;
      const dst = (y * width + x) * 4;
      rgba[dst] = bytes[src + 2];
      rgba[dst + 1] = bytes[src + 1];
      rgba[dst + 2] = bytes[src];
      rgba[dst + 3] = bpp === 32 ? bytes[src + 3] : 255;
    }
  }
  if (metadata.width === 0) metadata.width = width;
  if (metadata.height === 0) metadata.height = height;
  return rgba;
}

export interface NodePictureDecodeResult {
  decoded: DecodedImage | null;
  metadata: ImageMetadata;
  pixelDecoded: boolean;
}

/**
 * Decode an image in pure Node.js when supported (PNG/BMP), or return parsed
 * metadata for fallback byte + metadata comparison.
 */
export function decodePictureInNode(
  bytes: Uint8Array,
  fileName?: string
): NodePictureDecodeResult {
  const metadata = parseImageMetadata(bytes, fileName);
  let data: Uint8ClampedArray | null = null;
  if (metadata.format === "png") {
    data = decodePngPixels(bytes, metadata);
  } else if (metadata.format === "bmp") {
    data = decodeBmpPixels(bytes, metadata);
  }

  if (!data) {
    return { decoded: null, metadata, pixelDecoded: false };
  }

  let hasAlpha = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }

  return {
    pixelDecoded: true,
    metadata: { ...metadata, hasAlpha },
    decoded: {
      width: metadata.width,
      height: metadata.height,
      originalWidth: metadata.width,
      originalHeight: metadata.height,
      downscaled: false,
      scaleFactor: 1,
      data,
      format: metadata.format,
      orientation: metadata.orientation ?? 1,
      hasAlpha,
      metadata: { ...metadata, hasAlpha },
    },
  };
}
