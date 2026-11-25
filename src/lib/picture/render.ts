/**
 * Pure helpers that turn diff results into pixels/text. No DOM, safe for tests.
 */
import type {
  DecodedImage,
  PictureDiffOptions,
  PictureDiffResult,
  PictureReportJson,
} from "./types";

export type DiffHighlightStyle = "solid" | "pattern";

const DIFF_RGB: readonly [number, number, number] = [239, 68, 68];
const MISMATCH_RGB: readonly [number, number, number] = [168, 85, 247];

/**
 * Paint the difference mask as RGBA (union size). Changed pixels are red; pixels that exist
 * on one side only (size mismatch) are purple. `pattern` alternates the colour with white in
 * diagonal stripes so differences stay visible without relying on colour.
 * Unchanged pixels get `background` (transparent for display, opaque for export).
 */
export function buildDiffRgba(
  diff: PictureDiffResult,
  style: DiffHighlightStyle = "solid",
  background: readonly [number, number, number, number] = [0, 0, 0, 0]
): Uint8ClampedArray {
  const { width, height, mask, leftWidth, leftHeight, rightWidth, rightHeight, offsetX, offsetY } = diff;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const o = i * 4;
      if (mask[i] === 0) {
        out[o] = background[0];
        out[o + 1] = background[1];
        out[o + 2] = background[2];
        out[o + 3] = background[3];
        continue;
      }
      const inLeft = x < leftWidth && y < leftHeight;
      const rx = x - offsetX;
      const ry = y - offsetY;
      const inRight = rx >= 0 && ry >= 0 && rx < rightWidth && ry < rightHeight;
      const rgb = inLeft && inRight ? DIFF_RGB : MISMATCH_RGB;
      const stripe = style === "pattern" && (((x + y) >> 2) & 1) === 1;
      out[o] = stripe ? 255 : rgb[0];
      out[o + 1] = stripe ? 255 : rgb[1];
      out[o + 2] = stripe ? 255 : rgb[2];
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Live-region / summary text. */
export function describeDiff(diff: PictureDiffResult | null): string {
  if (!diff) return "";
  if (diff.differentPixels === 0) return "Images are identical";
  const pct = (diff.differentPixels / Math.max(1, diff.totalPixels)) * 100;
  const pctText = pct < 0.01 ? "<0.01" : pct.toFixed(2);
  const size = diff.sizeMismatch
    ? `; sizes differ (${diff.leftWidth}×${diff.leftHeight} vs ${diff.rightWidth}×${diff.rightHeight})`
    : "";
  return `${diff.differentPixels.toLocaleString("en-US")} pixels differ (${pctText}%)${size}`;
}

export function formatRgba(px: readonly number[] | null): string {
  return px ? `rgba(${px.join(", ")})` : "—";
}

export function buildPictureReport(input: {
  left: { name: string; path: string; image: DecodedImage } | null;
  right: { name: string; path: string; image: DecodedImage } | null;
  options: PictureDiffOptions;
  diff: PictureDiffResult;
  now?: Date;
}): PictureReportJson {
  const { left, right, diff } = input;
  const side = (s: typeof left) => (s ? { name: s.name, path: s.path, metadata: s.image.metadata } : null);
  return {
    generatedAt: (input.now ?? new Date()).toISOString(),
    left: side(left),
    right: side(right),
    options: input.options,
    summary: {
      identical: diff.differentPixels === 0,
      width: diff.width,
      height: diff.height,
      differentPixels: diff.differentPixels,
      overlapDifferentPixels: diff.overlapDifferentPixels,
      sizeMismatch: diff.sizeMismatch,
      sizeMismatchPixels: diff.sizeMismatchPixels,
      totalPixels: diff.totalPixels,
      diffPercent: (diff.differentPixels / Math.max(1, diff.totalPixels)) * 100,
      maxChannelDelta: diff.maxChannelDelta,
      ssim: diff.ssim,
      bounds: diff.bounds,
      regionCount: diff.regions.length,
      degraded: diff.degraded,
      ...(diff.degradedReason ? { degradedReason: diff.degradedReason } : {}),
    },
  };
}
