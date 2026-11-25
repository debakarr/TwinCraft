/**
 * Core types for Picture Compare decoding, metadata, pixel diffing, and display.
 *
 * Pure TypeScript definitions — safe for Web Workers, Node/Vitest, and UI.
 */

export type PictureFormat =
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "bmp"
  | "tiff"
  | "svg"
  | "unknown";

export interface ImageMetadata {
  width: number;
  height: number;
  format: string;
  colorSpace?: string;
  colorProfileWarning?: string;
  bitDepth?: number;
  dpi?: { x: number; y: number };
  frames?: number;
  hasAlpha?: boolean;
  orientation?: number;
  fileSize?: number;
  compression?: string;
  exif?: Record<string, string | number>;
}

export interface DecodedImage {
  width: number;
  height: number;
  /** Original image width before any pixel-budget downscaling. */
  originalWidth: number;
  /** Original image height before any pixel-budget downscaling. */
  originalHeight: number;
  /** True when the image exceeded the pixel budget and was downscaled. */
  downscaled: boolean;
  /** Scale factor applied during decode (1 = full resolution). */
  scaleFactor: number;
  /** Optional user-facing warning (pixel budget, color profile, animation). */
  warning?: string;
  /** RGBA, 4 bytes per pixel, row-major. */
  data: Uint8ClampedArray;
  format: string;
  /** EXIF orientation (1-8) already applied to `data`. */
  orientation: number;
  hasAlpha: boolean;
  metadata: ImageMetadata;
}

export type PictureCompareMode = "strict" | "perceptual";

export interface PictureDiffOptions {
  /** Per-channel absolute tolerance 0-255. */
  tolerance: number;
  /** Ignore alpha channel entirely. */
  ignoreAlpha: boolean;
  /** Alpha below this (0-255) is treated as fully transparent. */
  alphaThreshold: number;
  /** Premultiply RGB by alpha before comparing. */
  premultiplyAlpha?: boolean;
  /** Comparison algorithm: strict per-channel max delta (default) or perceptual SSIM-based. */
  compareMode?: PictureCompareMode;
  /** Optional horizontal alignment offset applied to the right image (in pixels). */
  offsetX?: number;
  /** Optional vertical alignment offset applied to the right image (in pixels). */
  offsetY?: number;
}

export interface DiffBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DiffRegion {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  differentPixels: number;
}

export interface PictureDiffResult {
  width: number;
  height: number;
  leftWidth: number;
  leftHeight: number;
  rightWidth: number;
  rightHeight: number;
  overlapWidth: number;
  overlapHeight: number;
  sizeMismatch: boolean;
  sizeMismatchPixels: number;
  /** One byte per pixel in union space: 0 = equal, 255 = different. */
  mask: Uint8Array;
  differentPixels: number;
  overlapDifferentPixels: number;
  totalPixels: number;
  /** Bounding box of differences, or null if identical. */
  bounds: DiffBounds | null;
  /** Clustered difference regions for next/previous navigation. */
  regions: DiffRegion[];
  maxChannelDelta: number;
  /** Downsampled difference density heatmap (0-255) for overview/clustering. */
  heatmap: Uint8Array;
  heatmapWidth: number;
  heatmapHeight: number;
  /** Perceptual structural similarity index (0..1) over overlap region. */
  ssim: number;
  /** Applied alignment offset for the right image. */
  offsetX: number;
  offsetY: number;
  degraded: boolean;
  degradedReason?: string;
}

export type PictureDisplayMode = "side-by-side" | "difference" | "blend" | "overlay";

export interface PictureTransform {
  rotation: 0 | 90 | 180 | 270;
  flipH: boolean;
  flipV: boolean;
}

export interface MetadataDiffRow {
  key: string;
  label: string;
  leftValue: string;
  rightValue: string;
  differs: boolean;
}

export interface PixelSample {
  x: number;
  y: number;
  left: [number, number, number, number] | null;
  right: [number, number, number, number] | null;
  delta: [number, number, number, number] | null;
  maxDelta: number;
  status: "equal" | "different" | "size-mismatch" | "outside";
}

export interface PictureDiffJobInputData {
  width: number;
  height: number;
  /** Backing ArrayBuffer of RGBA Uint8ClampedArray (transferable). */
  buffer: ArrayBuffer;
  downscaled?: boolean;
  scaleFactor?: number;
}

export interface PictureDiffPayload {
  left: PictureDiffJobInputData;
  right: PictureDiffJobInputData;
  options: PictureDiffOptions;
}

export interface PictureReportJson {
  generatedAt: string;
  left: {
    name: string;
    path: string;
    metadata: ImageMetadata;
  } | null;
  right: {
    name: string;
    path: string;
    metadata: ImageMetadata;
  } | null;
  options: PictureDiffOptions;
  summary: {
    identical: boolean;
    width: number;
    height: number;
    differentPixels: number;
    overlapDifferentPixels: number;
    sizeMismatch: boolean;
    sizeMismatchPixels: number;
    totalPixels: number;
    diffPercent: number;
    maxChannelDelta: number;
    ssim: number;
    bounds: DiffBounds | null;
    regionCount: number;
    degraded: boolean;
    degradedReason?: string;
  };
}
