/**
 * Local image decoding for Picture Compare.
 *
 * Safety:
 *  - Raster formats go through `createImageBitmap` (no scripts, no network).
 *  - SVG is only ever rendered through a blob URL inside an `<img>`, which the
 *    browser runs in secure static mode: scripts never execute and external
 *    resources are never fetched. SVG markup is never inlined into the DOM.
 *  - Header dimensions are read first; images above the pixel budget are decoded
 *    at reduced size so memory stays bounded, and images above the hard limit
 *    are rejected.
 */
import { detectImageFormat, mimeTypeForFormat, parseImageMetadata } from "./metadata";
import type { DecodedImage, ImageMetadata } from "./types";

/** Pixels kept per image for comparison (128 MB of RGBA). */
export const PICTURE_PIXEL_BUDGET = 32_000_000;
/** Header-declared size above which decoding is refused outright. */
export const PICTURE_HARD_PIXEL_LIMIT = 400_000_000;
/** Largest canvas edge used (browsers cap canvas dimensions). */
export const PICTURE_MAX_DIMENSION = 16_384;
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const SVG_MAX_BYTES = 8 * 1024 * 1024;
const SVG_FALLBACK_SIZE = 300;

export class ImageDecodeError extends Error {
  constructor(
    message: string,
    readonly metadata?: ImageMetadata
  ) {
    super(message);
    this.name = "ImageDecodeError";
  }
}

export interface DecodePlan {
  width: number;
  height: number;
  scaleFactor: number;
  downscaled: boolean;
}

/** Pure sizing rule: fit within the pixel budget and the canvas edge limit, keeping aspect. */
export function planDecodeSize(
  width: number,
  height: number,
  budget = PICTURE_PIXEL_BUDGET,
  maxDim = PICTURE_MAX_DIMENSION
): DecodePlan {
  const scale = Math.min(1, Math.sqrt(budget / Math.max(1, width * height)), maxDim / Math.max(width, height, 1));
  if (scale >= 1) return { width, height, scaleFactor: 1, downscaled: false };
  let w = Math.max(1, Math.floor(width * scale));
  let h = Math.max(1, Math.floor(height * scale));
  while (w * h > budget && w > 1 && h > 1) {
    w--;
    h = Math.max(1, Math.floor((height * w) / width));
  }
  return { width: w, height: h, scaleFactor: w / width, downscaled: true };
}

function toBytes(source: Blob | ArrayBuffer): Promise<Uint8Array> {
  return source instanceof Blob
    ? source.arrayBuffer().then((b) => new Uint8Array(b))
    : Promise.resolve(new Uint8Array(source));
}

function makeCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(width, height);
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

function readPixels(
  draw: (ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D) => void,
  width: number,
  height: number
): Uint8ClampedArray {
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true }) as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error("Canvas 2D is unavailable");
  draw(ctx);
  return ctx.getImageData(0, 0, width, height).data;
}

async function decodeSvg(bytes: Uint8Array, metadata: ImageMetadata): Promise<{ data: Uint8ClampedArray; plan: DecodePlan; ow: number; oh: number }> {
  if (bytes.byteLength > SVG_MAX_BYTES) {
    throw new ImageDecodeError(`This SVG is larger than ${SVG_MAX_BYTES / (1024 * 1024)} MB and is not rendered.`, metadata);
  }
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    try {
      await img.decode();
    } catch {
      throw new ImageDecodeError("This SVG could not be rendered as an image (it may be malformed).", metadata);
    }
    const ow = img.naturalWidth || metadata.width || SVG_FALLBACK_SIZE;
    const oh = img.naturalHeight || metadata.height || SVG_FALLBACK_SIZE;
    if (ow * oh > PICTURE_HARD_PIXEL_LIMIT) {
      throw new ImageDecodeError(
        `This SVG is ${ow} × ${oh} (${Math.round((ow * oh) / 1e6)} MP), above the ${PICTURE_HARD_PIXEL_LIMIT / 1e6} MP safety limit.`,
        metadata
      );
    }
    const plan = planDecodeSize(ow, oh);
    try {
      const data = readPixels((ctx) => ctx.drawImage(img, 0, 0, plan.width, plan.height), plan.width, plan.height);
      return { data, plan, ow, oh };
    } catch (e) {
      if (e instanceof ImageDecodeError) throw e;
      throw new ImageDecodeError(
        "This SVG uses features (such as foreignObject) that prevent safe pixel access, so it cannot be compared.",
        metadata
      );
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

function unsupportedMessage(format: string, metadata: ImageMetadata): string {
  if (format === "tiff") {
    const comp = metadata.compression ? ` (${metadata.compression})` : "";
    return `This TIFF${comp} uses a compression or layout the browser does not support. Only its metadata is shown.`;
  }
  return `This ${format.toUpperCase()} file could not be decoded by the browser (it may be corrupt or use an unsupported variant).`;
}

function hasAnyAlpha(data: Uint8ClampedArray): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
  return false;
}

export async function decodeImage(
  source: Blob | ArrayBuffer,
  opts: { fileName?: string; pixelBudget?: number } = {}
): Promise<DecodedImage> {
  const size = source instanceof Blob ? source.size : source.byteLength;
  if (size === 0) throw new ImageDecodeError("The file is empty.");
  if (size > MAX_FILE_BYTES) {
    throw new ImageDecodeError(`The file is larger than ${MAX_FILE_BYTES / (1024 * 1024)} MB and is not decoded.`);
  }
  const bytes = await toBytes(source);
  const format = detectImageFormat(bytes, opts.fileName);
  if (format === "unknown") throw new ImageDecodeError("This file is not a recognized image format.");
  const metadata = parseImageMetadata(bytes, opts.fileName);
  const budget = opts.pixelBudget ?? PICTURE_PIXEL_BUDGET;
  const orientation = metadata.orientation ?? 1;
  const swap = orientation >= 5;
  const declaredW = swap ? metadata.height : metadata.width;
  const declaredH = swap ? metadata.width : metadata.height;
  if (declaredW * declaredH > PICTURE_HARD_PIXEL_LIMIT) {
    throw new ImageDecodeError(
      `This image is ${declaredW} × ${declaredH} (${Math.round((declaredW * declaredH) / 1e6)} MP), above the ${PICTURE_HARD_PIXEL_LIMIT / 1e6} MP safety limit.`,
      metadata
    );
  }

  let data: Uint8ClampedArray;
  let plan: DecodePlan;
  let originalWidth: number;
  let originalHeight: number;

  if (format === "svg") {
    const r = await decodeSvg(bytes, metadata);
    ({ data, plan } = r);
    originalWidth = r.ow;
    originalHeight = r.oh;
  } else {
    const blob = source instanceof Blob ? source : new Blob([bytes as BlobPart], { type: mimeTypeForFormat(format) });
    const known = declaredW > 0 && declaredH > 0;
    const preplan = known ? planDecodeSize(declaredW, declaredH, budget) : null;
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(blob, {
        imageOrientation: "from-image",
        premultiplyAlpha: "none",
        colorSpaceConversion: "none",
        ...(preplan?.downscaled
          ? { resizeWidth: preplan.width, resizeHeight: preplan.height, resizeQuality: "medium" as const }
          : {}),
      });
    } catch {
      throw new ImageDecodeError(unsupportedMessage(format, metadata), metadata);
    }
    try {
      originalWidth = known ? declaredW : bitmap.width;
      originalHeight = known ? declaredH : bitmap.height;
      // Unknown header size: bitmap may still be oversized, so scale on draw.
      plan = preplan?.downscaled
        ? { width: bitmap.width, height: bitmap.height, scaleFactor: bitmap.width / originalWidth, downscaled: true }
        : planDecodeSize(bitmap.width, bitmap.height, budget);
      data = readPixels((ctx) => ctx.drawImage(bitmap, 0, 0, plan.width, plan.height), plan.width, plan.height);
    } finally {
      bitmap.close();
    }
  }

  const warnings: string[] = [];
  if (plan.downscaled) {
    warnings.push(
      `Image is ${originalWidth} × ${originalHeight} (${Math.round((originalWidth * originalHeight) / 1e6)} MP), above the ${Math.round(budget / 1e6)} MP comparison budget. It was downscaled to ${plan.width} × ${plan.height}; comparison is approximate.`
    );
  }
  if ((metadata.frames ?? 1) > 1) warnings.push(`Animated image: comparing the first of ${metadata.frames} frames.`);
  if (metadata.colorProfileWarning) warnings.push(metadata.colorProfileWarning);

  const hasAlpha = metadata.hasAlpha ?? hasAnyAlpha(data);
  const resolvedMetadata: ImageMetadata = {
    ...metadata,
    width: metadata.width || originalWidth,
    height: metadata.height || originalHeight,
    hasAlpha,
  };

  return {
    width: plan.width,
    height: plan.height,
    originalWidth,
    originalHeight,
    downscaled: plan.downscaled,
    scaleFactor: plan.scaleFactor,
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
    data,
    format,
    orientation,
    hasAlpha,
    metadata: resolvedMetadata,
  };
}
