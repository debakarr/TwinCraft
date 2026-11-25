/**
 * Pure pixel comparison engine for Picture Compare.
 *
 * Worker-safe (no DOM, window, document, or React imports).
 *
 * Strict comparison metric:
 *   Chebyshev (L-infinity) per-channel absolute delta:
 *     delta = max(|dR|, |dG|, |dB|, ignoreAlpha ? 0 : |dA|)
 *   A pixel differs iff delta > tolerance.
 *   When both pixels have alpha < alphaThreshold, they are treated as
 *   identically transparent (delta = 0) so invisible RGB garbage under full
 *   transparency does not produce false positives.
 *
 * Perceptual comparison metric ("perceptual"):
 *   Computes local 8x8 luminance SSIM blocks alongside perceptual YCbCr delta
 *   so minor compression/rounding noise below threshold is tolerated while
 *   structural changes are highlighted.
 */
import type {
  DiffBounds,
  DiffRegion,
  PictureDiffOptions,
  PictureDiffResult,
  PixelSample,
} from "./types";

export const DEFAULT_PICTURE_DIFF_OPTIONS: PictureDiffOptions = {
  tolerance: 0,
  ignoreAlpha: false,
  alphaThreshold: 1,
  premultiplyAlpha: false,
  compareMode: "strict",
  offsetX: 0,
  offsetY: 0,
};

export interface PixelBufferView {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  downscaled?: boolean;
  scaleFactor?: number;
}

export interface PictureDiffAsyncHooks {
  checkCancelled?: () => void;
  onProgress?: (done: number, total: number, phase: string) => void;
  /** Rows processed per chunk before yielding/checking cancellation. */
  stripRows?: number;
}

const HEATMAP_MAX_DIM = 128;
const SSIM_BLOCK = 8;
const SSIM_C1 = (0.01 * 255) ** 2; // 6.5025
const SSIM_C2 = (0.03 * 255) ** 2; // 58.5225

function clampInt(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, Math.round(v)));
}

export function normalizePictureDiffOptions(
  opts?: Partial<PictureDiffOptions>
): PictureDiffOptions {
  return {
    tolerance: clampInt(opts?.tolerance ?? DEFAULT_PICTURE_DIFF_OPTIONS.tolerance, 0, 255),
    ignoreAlpha: Boolean(opts?.ignoreAlpha ?? DEFAULT_PICTURE_DIFF_OPTIONS.ignoreAlpha),
    alphaThreshold: clampInt(
      opts?.alphaThreshold ?? DEFAULT_PICTURE_DIFF_OPTIONS.alphaThreshold,
      0,
      255
    ),
    premultiplyAlpha: Boolean(opts?.premultiplyAlpha ?? false),
    compareMode: opts?.compareMode === "perceptual" ? "perceptual" : "strict",
    offsetX: clampInt(opts?.offsetX ?? 0, -4096, 4096),
    offsetY: clampInt(opts?.offsetY ?? 0, -4096, 4096),
  };
}

/**
 * Downsample an RGBA pixel buffer by box/nearest averaging to fit within
 * `maxDim` on its longest axis. Used for overview heatmaps and fast alignment.
 */
export function downsampleRgba(
  src: PixelBufferView,
  maxDim: number
): { width: number; height: number; data: Uint8ClampedArray } {
  if (src.width <= maxDim && src.height <= maxDim) {
    return { width: src.width, height: src.height, data: src.data };
  }
  const scale = maxDim / Math.max(src.width, src.height);
  const dstW = Math.max(1, Math.round(src.width * scale));
  const dstH = Math.max(1, Math.round(src.height * scale));
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const xRatio = src.width / dstW;
  const yRatio = src.height / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.floor(y * yRatio);
    const sy1 = Math.min(src.height, Math.max(sy0 + 1, Math.floor((y + 1) * yRatio)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.floor(x * xRatio);
      const sx1 = Math.min(src.width, Math.max(sx0 + 1, Math.floor((x + 1) * xRatio)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let idx = (sy * src.width + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          r += src.data[idx];
          g += src.data[idx + 1];
          b += src.data[idx + 2];
          a += src.data[idx + 3];
          idx += 4;
          count++;
        }
      }
      const dIdx = (y * dstW + x) * 4;
      const inv = count > 0 ? 1 / count : 1;
      out[dIdx] = Math.round(r * inv);
      out[dIdx + 1] = Math.round(g * inv);
      out[dIdx + 2] = Math.round(b * inv);
      out[dIdx + 3] = Math.round(a * inv);
    }
  }
  return { width: dstW, height: dstH, data: out };
}

/**
 * Compute mean 8x8 block luminance SSIM across the overlap region (0..1).
 * Returns 1 when overlap is identical or empty.
 */
export function computeOverlapSSIM(
  left: PixelBufferView,
  right: PixelBufferView,
  offsetX = 0,
  offsetY = 0
): number {
  const xStart = Math.max(0, offsetX);
  const yStart = Math.max(0, offsetY);
  const xEnd = Math.min(left.width, right.width + offsetX);
  const yEnd = Math.min(left.height, right.height + offsetY);
  const ow = xEnd - xStart;
  const oh = yEnd - yStart;
  if (ow <= 0 || oh <= 0) return 0;

  // Stride blocks so even 4K images compute SSIM in < 5ms.
  const blockStep = ow * oh > 2_000_000 ? 16 : SSIM_BLOCK;
  const ld = left.data;
  const rd = right.data;
  const lw = left.width;
  const rw = right.width;

  let ssimSum = 0;
  let blockCount = 0;

  for (let by = yStart; by < yEnd; by += blockStep) {
    const bh = Math.min(SSIM_BLOCK, yEnd - by);
    for (let bx = xStart; bx < xEnd; bx += blockStep) {
      const bw = Math.min(SSIM_BLOCK, xEnd - bx);
      const n = bw * bh;
      let sumL = 0;
      let sumR = 0;
      let sumL2 = 0;
      let sumR2 = 0;
      let sumLR = 0;

      for (let dy = 0; dy < bh; dy++) {
        const ly = by + dy;
        const ry = ly - offsetY;
        let li = (ly * lw + bx) * 4;
        let ri = (ry * rw + (bx - offsetX)) * 4;
        for (let dx = 0; dx < bw; dx++) {
          const lumL = 0.299 * ld[li] + 0.587 * ld[li + 1] + 0.114 * ld[li + 2];
          const lumR = 0.299 * rd[ri] + 0.587 * rd[ri + 1] + 0.114 * rd[ri + 2];
          sumL += lumL;
          sumR += lumR;
          sumL2 += lumL * lumL;
          sumR2 += lumR * lumR;
          sumLR += lumL * lumR;
          li += 4;
          ri += 4;
        }
      }

      const muL = sumL / n;
      const muR = sumR / n;
      const varL = Math.max(0, sumL2 / n - muL * muL);
      const varR = Math.max(0, sumR2 / n - muR * muR);
      const covLR = sumLR / n - muL * muR;
      const num = (2 * muL * muR + SSIM_C1) * (2 * covLR + SSIM_C2);
      const den = (muL * muL + muR * muR + SSIM_C1) * (varL + varR + SSIM_C2);
      ssimSum += den > 0 ? Math.max(0, Math.min(1, num / den)) : 1;
      blockCount++;
    }
  }

  return blockCount > 0 ? ssimSum / blockCount : 1;
}

/**
 * Cluster non-zero heatmap grid cells using 8-connected components and map
 * them back to pixel bounding boxes, ordered top-to-bottom then left-to-right.
 */
export function clusterDiffRegions(
  heatmap: Uint8Array,
  heatmapWidth: number,
  heatmapHeight: number,
  imageWidth: number,
  imageHeight: number,
  cellDiffCounts: Uint32Array
): DiffRegion[] {
  const total = heatmapWidth * heatmapHeight;
  if (total === 0) return [];
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const regions: DiffRegion[] = [];

  const cellW = imageWidth / heatmapWidth;
  const cellH = imageHeight / heatmapHeight;

  for (let cy = 0; cy < heatmapHeight; cy++) {
    for (let cx = 0; cx < heatmapWidth; cx++) {
      const start = cy * heatmapWidth + cx;
      if (heatmap[start] === 0 || visited[start]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;

      let minCx = cx;
      let maxCx = cx;
      let minCy = cy;
      let maxCy = cy;
      let diffCount = 0;

      while (head < tail) {
        const idx = queue[head++];
        const ux = idx % heatmapWidth;
        const uy = (idx - ux) / heatmapWidth;
        if (ux < minCx) minCx = ux;
        if (ux > maxCx) maxCx = ux;
        if (uy < minCy) minCy = uy;
        if (uy > maxCy) maxCy = uy;
        diffCount += cellDiffCounts[idx];

        for (let dy = -1; dy <= 1; dy++) {
          const ny = uy + dy;
          if (ny < 0 || ny >= heatmapHeight) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = ux + dx;
            if (nx < 0 || nx >= heatmapWidth) continue;
            const nIdx = ny * heatmapWidth + nx;
            if (!visited[nIdx] && heatmap[nIdx] > 0) {
              visited[nIdx] = 1;
              queue[tail++] = nIdx;
            }
          }
        }
      }

      const px = Math.floor(minCx * cellW);
      const py = Math.floor(minCy * cellH);
      const pxEnd = Math.min(imageWidth, Math.ceil((maxCx + 1) * cellW));
      const pyEnd = Math.min(imageHeight, Math.ceil((maxCy + 1) * cellH));
      regions.push({
        id: regions.length + 1,
        x: px,
        y: py,
        width: Math.max(1, pxEnd - px),
        height: Math.max(1, pyEnd - py),
        differentPixels: diffCount,
      });
    }
  }

  regions.sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 0; i < regions.length; i++) {
    regions[i].id = i + 1;
  }
  return regions;
}

/**
 * Estimate the integer translation offset `(offsetX, offsetY)` that best aligns
 * `right` onto `left` (useful for shifted screenshots).
 * Uses coarse-to-fine search over downsampled grayscale buffers.
 */
export function estimateTranslationOffset(
  left: PixelBufferView,
  right: PixelBufferView,
  maxShift = 32
): { offsetX: number; offsetY: number; improved: boolean } {
  const dsMax = 128;
  const maxOrig = Math.max(left.width, left.height, right.width, right.height);
  const scale = maxOrig > dsMax ? dsMax / maxOrig : 1;
  const dl = scale < 1 ? downsampleRgba(left, dsMax) : left;
  const dr = scale < 1 ? downsampleRgba(right, dsMax) : right;

  const evalSad = (
    a: { width: number; height: number; data: Uint8ClampedArray },
    b: { width: number; height: number; data: Uint8ClampedArray },
    ox: number,
    oy: number
  ): number => {
    const x0 = Math.max(0, ox);
    const y0 = Math.max(0, oy);
    const x1 = Math.min(a.width, b.width + ox);
    const y1 = Math.min(a.height, b.height + oy);
    if (x1 - x0 < 4 || y1 - y0 < 4) return Infinity;
    let sum = 0;
    let count = 0;
    // Sample at most ~0.5 MP so full-resolution refinement stays interactive on 4K+.
    const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 500_000)));
    for (let y = y0; y < y1; y += step) {
      const by = y - oy;
      let ai = (y * a.width + x0) * 4;
      let bi = (by * b.width + (x0 - ox)) * 4;
      for (let x = x0; x < x1; x += step) {
        sum +=
          Math.abs(a.data[ai] - b.data[bi]) +
          Math.abs(a.data[ai + 1] - b.data[bi + 1]) +
          Math.abs(a.data[ai + 2] - b.data[bi + 2]);
        ai += 4 * step;
        bi += 4 * step;
        count++;
      }
    }
    return count > 0 ? sum / count : Infinity;
  };

  const coarseMax = Math.max(1, Math.min(32, Math.ceil(maxShift * scale)));
  const zeroScore = evalSad(dl, dr, 0, 0);
  let bestOx = 0;
  let bestOy = 0;
  let bestScore = zeroScore;

  for (let oy = -coarseMax; oy <= coarseMax; oy++) {
    for (let ox = -coarseMax; ox <= coarseMax; ox++) {
      const s = evalSad(dl, dr, ox, oy);
      if (s < bestScore) {
        bestScore = s;
        bestOx = ox;
        bestOy = oy;
      }
    }
  }

  let finalOx = Math.round(bestOx / scale);
  let finalOy = Math.round(bestOy / scale);

  // Local refinement at full resolution when images are reasonable size or small radius.
  if (scale < 1) {
    const refineRadius = Math.min(6, Math.ceil(1 / scale) + 1);
    const centerX = finalOx;
    const centerY = finalOy;
    let bestFull = evalSad(left, right, centerX, centerY);
    for (let oy = centerY - refineRadius; oy <= centerY + refineRadius; oy++) {
      for (let ox = centerX - refineRadius; ox <= centerX + refineRadius; ox++) {
        if (Math.abs(ox) > maxShift || Math.abs(oy) > maxShift) continue;
        const s = evalSad(left, right, ox, oy);
        if (s < bestFull) {
          bestFull = s;
          finalOx = ox;
          finalOy = oy;
        }
      }
    }
  }

  const fullZero = evalSad(left, right, 0, 0);
  const fullBest = evalSad(left, right, finalOx, finalOy);
  const improved = (finalOx !== 0 || finalOy !== 0) && fullBest < fullZero * 0.98;
  if (!improved) {
    return { offsetX: 0, offsetY: 0, improved: false };
  }
  return { offsetX: finalOx, offsetY: finalOy, improved: true };
}

/**
 * Sample a single pixel at union-space coordinates `(x, y)` for the Pixel Inspector.
 */
export function samplePixelAt(
  left: PixelBufferView | null,
  right: PixelBufferView | null,
  x: number,
  y: number,
  options?: Partial<PictureDiffOptions>
): PixelSample {
  const opts = normalizePictureDiffOptions(options);
  const ix = Math.floor(x);
  const iy = Math.floor(y);

  const inLeft = left !== null && ix >= 0 && iy >= 0 && ix < left.width && iy < left.height;
  const rx = ix - (opts.offsetX ?? 0);
  const ry = iy - (opts.offsetY ?? 0);
  const inRight = right !== null && rx >= 0 && ry >= 0 && rx < right.width && ry < right.height;

  if (!inLeft && !inRight) {
    return { x: ix, y: iy, left: null, right: null, delta: null, maxDelta: 0, status: "outside" };
  }

  const leftPx: [number, number, number, number] | null = inLeft
    ? [
        left.data[(iy * left.width + ix) * 4],
        left.data[(iy * left.width + ix) * 4 + 1],
        left.data[(iy * left.width + ix) * 4 + 2],
        left.data[(iy * left.width + ix) * 4 + 3],
      ]
    : null;

  const rightPx: [number, number, number, number] | null = inRight
    ? [
        right.data[(ry * right.width + rx) * 4],
        right.data[(ry * right.width + rx) * 4 + 1],
        right.data[(ry * right.width + rx) * 4 + 2],
        right.data[(ry * right.width + rx) * 4 + 3],
      ]
    : null;

  if (!leftPx || !rightPx) {
    return {
      x: ix,
      y: iy,
      left: leftPx,
      right: rightPx,
      delta: null,
      maxDelta: 255,
      status: "size-mismatch",
    };
  }

  if (leftPx[3] < opts.alphaThreshold && rightPx[3] < opts.alphaThreshold) {
    return {
      x: ix,
      y: iy,
      left: leftPx,
      right: rightPx,
      delta: [0, 0, 0, 0],
      maxDelta: 0,
      status: "equal",
    };
  }

  let lr = leftPx[0];
  let lg = leftPx[1];
  let lb = leftPx[2];
  let rr = rightPx[0];
  let rg = rightPx[1];
  let rb = rightPx[2];
  if (opts.premultiplyAlpha) {
    const la = leftPx[3] / 255;
    const ra = rightPx[3] / 255;
    lr = Math.round(lr * la);
    lg = Math.round(lg * la);
    lb = Math.round(lb * la);
    rr = Math.round(rr * ra);
    rg = Math.round(rg * ra);
    rb = Math.round(rb * ra);
  }
  const dr = Math.abs(lr - rr);
  const dg = Math.abs(lg - rg);
  const db = Math.abs(lb - rb);
  const da = opts.ignoreAlpha ? 0 : Math.abs(leftPx[3] - rightPx[3]);
  const maxDelta =
    opts.compareMode === "perceptual"
      ? computePerceptualDelta(lr, lg, lb, rr, rg, rb, da)
      : Math.max(dr, dg, db, da);

  return {
    x: ix,
    y: iy,
    left: leftPx,
    right: rightPx,
    delta: [dr, dg, db, da],
    maxDelta,
    status: maxDelta > opts.tolerance ? "different" : "equal",
  };
}

function computePerceptualDelta(
  lr: number,
  lg: number,
  lb: number,
  rr: number,
  rg: number,
  rb: number,
  da: number
): number {
  // Perceptually weighted luminance + chroma distance (Rec. 601 YCbCr)
  const dY = Math.abs(0.299 * (lr - rr) + 0.587 * (lg - rg) + 0.114 * (lb - rb));
  const dCb = Math.abs(-0.169 * (lr - rr) - 0.331 * (lg - rg) + 0.5 * (lb - rb));
  const dCr = Math.abs(0.5 * (lr - rr) - 0.419 * (lg - rg) - 0.081 * (lb - rb));
  return Math.round(Math.max(dY, 0.75 * dCb, 0.75 * dCr, da));
}

function buildHeatmapDimensions(width: number, height: number): { hmW: number; hmH: number } {
  if (width <= 0 || height <= 0) return { hmW: 1, hmH: 1 };
  const scale = Math.min(1, HEATMAP_MAX_DIM / Math.max(width, height));
  return {
    hmW: Math.max(1, Math.round(width * scale)),
    hmH: Math.max(1, Math.round(height * scale)),
  };
}

interface DiffAccumulator {
  width: number;
  height: number;
  lw: number;
  lh: number;
  rw: number;
  rh: number;
  offsetX: number;
  offsetY: number;
  hmW: number;
  hmH: number;
  xScale: number;
  yScale: number;
  tol: number;
  ignoreAlpha: boolean;
  alphaThresh: number;
  premult: boolean;
  perceptual: boolean;
  ld: Uint8ClampedArray;
  rd: Uint8ClampedArray;
  mask: Uint8Array;
  cellDiffCounts: Uint32Array;
  cellTotalCounts: Uint32Array;
  overlapDifferentPixels: number;
  sizeMismatchPixels: number;
  maxChannelDelta: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function initDiffAccumulator(
  left: PixelBufferView,
  right: PixelBufferView,
  opts: PictureDiffOptions
): DiffAccumulator {
  const lw = left.width;
  const lh = left.height;
  const rw = right.width;
  const rh = right.height;
  const width = Math.max(lw, rw);
  const height = Math.max(lh, rh);
  const { hmW, hmH } = buildHeatmapDimensions(width, height);
  return {
    width,
    height,
    lw,
    lh,
    rw,
    rh,
    offsetX: opts.offsetX ?? 0,
    offsetY: opts.offsetY ?? 0,
    hmW,
    hmH,
    xScale: hmW / Math.max(1, width),
    yScale: hmH / Math.max(1, height),
    tol: opts.tolerance,
    ignoreAlpha: opts.ignoreAlpha,
    alphaThresh: opts.alphaThreshold,
    premult: Boolean(opts.premultiplyAlpha),
    perceptual: opts.compareMode === "perceptual",
    ld: left.data,
    rd: right.data,
    mask: new Uint8Array(width * height),
    cellDiffCounts: new Uint32Array(hmW * hmH),
    cellTotalCounts: new Uint32Array(hmW * hmH),
    overlapDifferentPixels: 0,
    sizeMismatchPixels: 0,
    maxChannelDelta: 0,
    minX: width,
    minY: height,
    maxX: -1,
    maxY: -1,
  };
}

function diffRowRange(acc: DiffAccumulator, yStart: number, yEnd: number): void {
  const {
    width,
    lw,
    lh,
    rw,
    rh,
    offsetX,
    offsetY,
    hmW,
    hmH,
    xScale,
    yScale,
    tol,
    ignoreAlpha,
    alphaThresh,
    premult,
    perceptual,
    ld,
    rd,
    mask,
    cellDiffCounts,
    cellTotalCounts,
  } = acc;

  let overlapDifferentPixels = acc.overlapDifferentPixels;
  let sizeMismatchPixels = acc.sizeMismatchPixels;
  let maxChannelDelta = acc.maxChannelDelta;
  let minX = acc.minX;
  let minY = acc.minY;
  let maxX = acc.maxX;
  let maxY = acc.maxY;

  for (let y = yStart; y < yEnd; y++) {
    const hmY = Math.min(hmH - 1, Math.floor(y * yScale));
    const hmRowOff = hmY * hmW;
    const rowOff = y * width;
    const inLeftY = y < lh;
    const ry = y - offsetY;
    const inRightY = ry >= 0 && ry < rh;

    for (let x = 0; x < width; x++) {
      const hmIdx = hmRowOff + Math.min(hmW - 1, Math.floor(x * xScale));
      cellTotalCounts[hmIdx]++;

      const inLeft = inLeftY && x < lw;
      const rx = x - offsetX;
      const inRight = inRightY && rx >= 0 && rx < rw;

      if (!inLeft && !inRight) continue;

      if (inLeft !== inRight) {
        mask[rowOff + x] = 255;
        sizeMismatchPixels++;
        cellDiffCounts[hmIdx]++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (maxChannelDelta < 255) maxChannelDelta = 255;
        continue;
      }

      const li = (y * lw + x) * 4;
      const ri = (ry * rw + rx) * 4;
      const la = ld[li + 3];
      const ra = rd[ri + 3];
      if (la < alphaThresh && ra < alphaThresh) continue;

      let lr = ld[li];
      let lg = ld[li + 1];
      let lb = ld[li + 2];
      let rr = rd[ri];
      let rg = rd[ri + 1];
      let rb = rd[ri + 2];

      if (premult) {
        const laf = la / 255;
        const raf = ra / 255;
        lr = Math.round(lr * laf);
        lg = Math.round(lg * laf);
        lb = Math.round(lb * laf);
        rr = Math.round(rr * raf);
        rg = Math.round(rg * raf);
        rb = Math.round(rb * raf);
      }

      const dr = lr > rr ? lr - rr : rr - lr;
      const dg = lg > rg ? lg - rg : rg - lg;
      const db = lb > rb ? lb - rb : rb - lb;
      const da = ignoreAlpha ? 0 : la > ra ? la - ra : ra - la;

      let delta: number;
      if (perceptual) {
        delta = computePerceptualDelta(lr, lg, lb, rr, rg, rb, da);
      } else {
        delta = dr > dg ? dr : dg;
        if (db > delta) delta = db;
        if (da > delta) delta = da;
      }

      if (delta > maxChannelDelta) maxChannelDelta = delta;

      if (delta > tol) {
        mask[rowOff + x] = 255;
        overlapDifferentPixels++;
        cellDiffCounts[hmIdx]++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  acc.overlapDifferentPixels = overlapDifferentPixels;
  acc.sizeMismatchPixels = sizeMismatchPixels;
  acc.maxChannelDelta = maxChannelDelta;
  acc.minX = minX;
  acc.minY = minY;
  acc.maxX = maxX;
  acc.maxY = maxY;
}

function finalizeDiffResult(
  acc: DiffAccumulator,
  left: PixelBufferView,
  right: PixelBufferView
): PictureDiffResult {
  const { width, height, lw, lh, rw, rh, offsetX, offsetY, hmW, hmH, cellDiffCounts, cellTotalCounts } = acc;
  const ox0 = Math.max(0, offsetX);
  const oy0 = Math.max(0, offsetY);
  const ox1 = Math.min(lw, rw + offsetX);
  const oy1 = Math.min(lh, rh + offsetY);
  const overlapWidth = Math.max(0, ox1 - ox0);
  const overlapHeight = Math.max(0, oy1 - oy0);
  const sizeMismatch = lw !== rw || lh !== rh;

  const heatmap = new Uint8Array(hmW * hmH);
  for (let i = 0; i < heatmap.length; i++) {
    const diffs = cellDiffCounts[i];
    if (diffs > 0) {
      const density = Math.round((diffs / Math.max(1, cellTotalCounts[i])) * 255);
      heatmap[i] = Math.max(1, Math.min(255, density));
    }
  }

  const differentPixels = acc.overlapDifferentPixels + acc.sizeMismatchPixels;
  const bounds: DiffBounds | null =
    acc.maxX >= acc.minX && acc.maxY >= acc.minY
      ? {
          x: acc.minX,
          y: acc.minY,
          width: acc.maxX - acc.minX + 1,
          height: acc.maxY - acc.minY + 1,
        }
      : null;

  const regions =
    differentPixels > 0
      ? clusterDiffRegions(heatmap, hmW, hmH, width, height, cellDiffCounts)
      : [];

  const ssim = computeOverlapSSIM(left, right, offsetX, offsetY);
  const degraded = Boolean(left.downscaled || right.downscaled);
  const degradedReason = degraded
    ? "Comparison ran on downscaled pixels because one or both images exceeded the pixel budget."
    : undefined;

  return {
    width,
    height,
    leftWidth: lw,
    leftHeight: lh,
    rightWidth: rw,
    rightHeight: rh,
    overlapWidth,
    overlapHeight,
    sizeMismatch,
    sizeMismatchPixels: acc.sizeMismatchPixels,
    mask: acc.mask,
    differentPixels,
    overlapDifferentPixels: acc.overlapDifferentPixels,
    totalPixels: width * height,
    bounds,
    regions,
    maxChannelDelta: acc.maxChannelDelta,
    heatmap,
    heatmapWidth: hmW,
    heatmapHeight: hmH,
    ssim,
    offsetX,
    offsetY,
    degraded,
    degradedReason,
  };
}

/**
 * Synchronous pixel comparison over two decoded RGBA image buffers.
 */
export function computePictureDiff(
  left: PixelBufferView,
  right: PixelBufferView,
  rawOptions?: Partial<PictureDiffOptions>
): PictureDiffResult {
  const opts = normalizePictureDiffOptions(rawOptions);
  const acc = initDiffAccumulator(left, right, opts);
  diffRowRange(acc, 0, acc.height);
  return finalizeDiffResult(acc, left, right);
}

/**
 * Chunked async pixel diff with cooperative cancellation and row-strip progress.
 * Shared identically by the Web Worker executor and inline execution.
 */
export async function computePictureDiffAsync(
  left: PixelBufferView,
  right: PixelBufferView,
  rawOptions?: Partial<PictureDiffOptions>,
  hooks?: PictureDiffAsyncHooks
): Promise<PictureDiffResult> {
  const opts = normalizePictureDiffOptions(rawOptions);
  const acc = initDiffAccumulator(left, right, opts);
  const stripRows = Math.max(16, hooks?.stripRows ?? 128);

  hooks?.checkCancelled?.();
  hooks?.onProgress?.(0, Math.max(1, acc.height), "comparing");

  for (let yStart = 0; yStart < acc.height; yStart += stripRows) {
    hooks?.checkCancelled?.();
    const yEnd = Math.min(acc.height, yStart + stripRows);
    diffRowRange(acc, yStart, yEnd);
    hooks?.onProgress?.(yEnd, Math.max(1, acc.height), "comparing");
    // Yield between strips so cancellation messages are processed promptly.
    if (yEnd < acc.height) {
      await Promise.resolve();
    }
  }

  hooks?.checkCancelled?.();
  return finalizeDiffResult(acc, left, right);
}
