import { describe, expect, it, vi } from "vitest";
import {
  buildDiffRgba,
  buildPictureReport,
  centerOn,
  clusterDiffRegions,
  computeOverlapSSIM,
  computePictureDiff,
  computePictureDiffAsync,
  decodeImage,
  describeDiff,
  detectImageFormat,
  diffImageMetadata,
  downsampleRgba,
  estimateTranslationOffset,
  FIT_STATE,
  fitZoom,
  formatRgba,
  IDENTITY_TRANSFORM,
  ImageDecodeError,
  imageToView,
  mimeTypeForFormat,
  parseImageMetadata,
  PICTURE_HARD_PIXEL_LIMIT,
  PICTURE_MAX_DIMENSION,
  PICTURE_PIXEL_BUDGET,
  planDecodeSize,
  rotateTransform,
  samplePixelAt,
  viewMatrix,
  viewToImage,
  zoomAt,
  type PixelBufferView,
} from "../index";
import { collectTransferables, executeJob, type JobRequest } from "@/lib/jobs";
import { RULES_VERSION } from "@/lib/compare";

function makeSolid(
  width: number,
  height: number,
  rgba: [number, number, number, number]
): PixelBufferView {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3];
  }
  return { width, height, data };
}

function setPixel(
  img: PixelBufferView,
  x: number,
  y: number,
  rgba: [number, number, number, number]
): void {
  const i = (y * img.width + x) * 4;
  img.data[i] = rgba[0];
  img.data[i + 1] = rgba[1];
  img.data[i + 2] = rgba[2];
  img.data[i + 3] = rgba[3];
}

function makeGradient(width: number, height: number): PixelBufferView {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = Math.round((x / Math.max(1, width - 1)) * 255);
      data[i + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
      data[i + 2] = ((x + y) * 3) & 0xff;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

function makeSyntheticPngHeader(opts: {
  width: number;
  height: number;
  bitDepth?: number;
  colorType?: number;
  dpi?: number;
  iccProfileName?: string;
  apngFrames?: number;
}): Uint8Array {
  const chunks: Uint8Array[] = [];
  const pushChunk = (type: string, payload: Uint8Array) => {
    const out = new Uint8Array(12 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, payload.byteLength, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    chunks.push(out);
  };

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, opts.width, false);
  ihdrView.setUint32(4, opts.height, false);
  ihdr[8] = opts.bitDepth ?? 8;
  ihdr[9] = opts.colorType ?? 6;
  pushChunk("IHDR", ihdr);

  if (opts.dpi) {
    const phys = new Uint8Array(9);
    const pv = new DataView(phys.buffer);
    const ppm = Math.round(opts.dpi / 0.0254);
    pv.setUint32(0, ppm, false);
    pv.setUint32(4, ppm, false);
    phys[8] = 1;
    pushChunk("pHYs", phys);
  }
  if (opts.iccProfileName) {
    const nameBytes = new TextEncoder().encode(opts.iccProfileName);
    const iccp = new Uint8Array(nameBytes.byteLength + 4);
    iccp.set(nameBytes, 0);
    pushChunk("iCCP", iccp);
  }
  if (opts.apngFrames) {
    const actl = new Uint8Array(8);
    new DataView(actl.buffer).setUint32(0, opts.apngFrames, false);
    pushChunk("acTL", actl);
  }
  pushChunk("IEND", new Uint8Array(0));

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const total = sig.byteLength + chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  out.set(sig, 0);
  let off = sig.byteLength;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function makeAnimatedGifHeader(width: number, height: number, frameCount: number): Uint8Array {
  const bytes: number[] = [
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    width & 0xff, (width >> 8) & 0xff,
    height & 0xff, (height >> 8) & 0xff,
    0x70, // 8-bit color resolution, no GCT
    0x00, 0x00,
  ];
  for (let f = 0; f < frameCount; f++) {
    // Graphic Control Extension with transparency bit set on frame 0
    bytes.push(0x21, 0xf9, 0x04, f === 0 ? 0x01 : 0x00, 0x0a, 0x00, 0x00, 0x00);
    // Image descriptor (10 bytes) + LZW min code size + empty sub-block terminator
    bytes.push(0x2c, 0, 0, 0, 0, width & 0xff, (width >> 8) & 0xff, height & 0xff, (height >> 8) & 0xff, 0x00);
    bytes.push(0x02, 0x00);
  }
  bytes.push(0x3b);
  return new Uint8Array(bytes);
}

function makeSyntheticTiffHeader(width: number, height: number, compression = 5, camera = "TwinCraftCam"): Uint8Array {
  const camBytes = new TextEncoder().encode(camera + "\0");
  const entryCount = 5;
  const ifdOffset = 8;
  const dataOffset = ifdOffset + 2 + entryCount * 12 + 4;
  const buf = new Uint8Array(dataOffset + camBytes.byteLength);
  const view = new DataView(buf.buffer);

  // Little-endian TIFF header
  buf[0] = 0x49;
  buf[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);

  view.setUint16(ifdOffset, entryCount, true);
  const writeEntry = (idx: number, tag: number, type: number, count: number, valOrOff: number) => {
    const o = ifdOffset + 2 + idx * 12;
    view.setUint16(o, tag, true);
    view.setUint16(o + 2, type, true);
    view.setUint32(o + 4, count, true);
    view.setUint32(o + 8, valOrOff, true);
  };
  writeEntry(0, 0x0100, 4, 1, width);
  writeEntry(1, 0x0101, 4, 1, height);
  writeEntry(2, 0x0102, 3, 1, 8);
  writeEntry(3, 0x0103, 3, 1, compression);
  writeEntry(4, 0x010f, 2, camBytes.byteLength, dataOffset);
  buf.set(camBytes, dataOffset);
  return buf;
}

describe("picture format detection and metadata parsing", () => {
  it("detects PNG, JPEG, GIF, WebP, BMP, TIFF, and SVG from magic bytes", () => {
    expect(detectImageFormat(makeSyntheticPngHeader({ width: 10, height: 20 }))).toBe("png");
    expect(detectImageFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(detectImageFormat(makeAnimatedGifHeader(16, 16, 2))).toBe("gif");
    expect(detectImageFormat(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("webp");
    expect(detectImageFormat(new Uint8Array([0x42, 0x4d, 0, 0]))).toBe("bmp");
    expect(detectImageFormat(makeSyntheticTiffHeader(32, 32))).toBe("tiff");
    expect(detectImageFormat(new TextEncoder().encode('<svg width="40" height="30"></svg>'))).toBe("svg");
    expect(detectImageFormat(new Uint8Array([1, 2, 3, 4]))).toBe("unknown");
    expect(mimeTypeForFormat("webp")).toBe("image/webp");
    expect(mimeTypeForFormat("svg")).toBe("image/svg+xml");
  });

  it("parses PNG dimensions, bit depth, alpha, DPI, APNG frame count, and non-sRGB ICC warning", () => {
    const png = makeSyntheticPngHeader({
      width: 640,
      height: 480,
      bitDepth: 8,
      colorType: 6,
      dpi: 300,
      iccProfileName: "Display P3",
      apngFrames: 4,
    });
    const meta = parseImageMetadata(png);
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(640);
    expect(meta.height).toBe(480);
    expect(meta.bitDepth).toBe(8);
    expect(meta.hasAlpha).toBe(true);
    expect(meta.dpi).toEqual({ x: 300, y: 300 });
    expect(meta.frames).toBe(4);
    expect(meta.colorSpace).toBe("ICC (Display P3)");
    expect(meta.colorProfileWarning).toMatch(/Display P3/);
  });

  it("parses animated GIF frame count and transparency, TIFF compression/EXIF, and SVG dimensions", () => {
    const gifMeta = parseImageMetadata(makeAnimatedGifHeader(64, 32, 3));
    expect(gifMeta.width).toBe(64);
    expect(gifMeta.height).toBe(32);
    expect(gifMeta.frames).toBe(3);
    expect(gifMeta.hasAlpha).toBe(true);

    const tiffMeta = parseImageMetadata(makeSyntheticTiffHeader(200, 100, 5, "Canon EOS"));
    expect(tiffMeta.width).toBe(200);
    expect(tiffMeta.height).toBe(100);
    expect(tiffMeta.compression).toBe("LZW");
    expect(tiffMeta.exif?.["Camera Make"]).toBe("Canon EOS");

    const svgMeta = parseImageMetadata(new TextEncoder().encode('<svg viewBox="0 0 120 80"></svg>'));
    expect(svgMeta.width).toBe(120);
    expect(svgMeta.height).toBe(80);
    expect(svgMeta.format).toBe("svg");
  });

  it("diffs metadata and flags differing fields including paths and EXIF", () => {
    const left = parseImageMetadata(makeSyntheticPngHeader({ width: 100, height: 100, dpi: 72 }));
    const right = parseImageMetadata(makeSyntheticPngHeader({ width: 120, height: 100, dpi: 144 }));
    const rows = diffImageMetadata(left, right, {
      leftPath: "mem://f1/a.png",
      rightPath: "mem://f2/b.png",
    });
    const byKey = new Map(rows.map((r) => [r.key, r]));
    expect(byKey.get("dimensions")?.differs).toBe(true);
    expect(byKey.get("format")?.differs).toBe(false);
    expect(byKey.get("dpi")?.differs).toBe(true);
    expect(byKey.get("path")?.leftValue).toBe("mem://f1/a.png");
    expect(byKey.get("path")?.differs).toBe(true);
  });
});

describe("decode pixel budget and safety guards", () => {
  it("keeps images within budget at full resolution and downscales 100 MP images preserving aspect", () => {
    const ok = planDecodeSize(3840, 2160);
    expect(ok).toEqual({ width: 3840, height: 2160, scaleFactor: 1, downscaled: false });

    const huge = planDecodeSize(10_000, 10_000);
    expect(huge.downscaled).toBe(true);
    expect(huge.width * huge.height).toBeLessThanOrEqual(PICTURE_PIXEL_BUDGET);
    expect(huge.width).toBe(huge.height);
    expect(huge.scaleFactor).toBeGreaterThan(0.5);
    expect(huge.scaleFactor).toBeLessThan(0.6);

    const wide = planDecodeSize(30_000, 1000);
    expect(wide.downscaled).toBe(true);
    expect(wide.width).toBeLessThanOrEqual(PICTURE_MAX_DIMENSION);
    expect(wide.width * wide.height).toBeLessThanOrEqual(PICTURE_PIXEL_BUDGET);
  });

  it("rejects empty, unknown, oversized >400 MP, and oversized SVG files with typed ImageDecodeError", async () => {
    await expect(decodeImage(new ArrayBuffer(0))).rejects.toThrow(ImageDecodeError);
    await expect(decodeImage(new Uint8Array([1, 2, 3, 4]).buffer)).rejects.toThrow(/not a recognized image/i);

    const bombPng = makeSyntheticPngHeader({ width: 25_000, height: 25_000 }); // 625 MP > 400 MP
    expect(25_000 * 25_000).toBeGreaterThan(PICTURE_HARD_PIXEL_LIMIT);
    await expect(decodeImage(bombPng.buffer as ArrayBuffer)).rejects.toMatchObject({
      name: "ImageDecodeError",
      metadata: expect.objectContaining({ width: 25_000, height: 25_000, format: "png" }),
    });

    const tiff = makeSyntheticTiffHeader(64, 64, 5, "Nikon");
    await expect(decodeImage(tiff.buffer as ArrayBuffer)).rejects.toMatchObject({
      name: "ImageDecodeError",
      message: expect.stringMatching(/TIFF \(LZW\)/),
      metadata: expect.objectContaining({ width: 64, height: 64, compression: "LZW" }),
    });
  });
});

describe("picture pixel diff engine", () => {
  it("reports zero differences on identical images and finds a single changed pixel", () => {
    const a = makeSolid(32, 24, [100, 150, 200, 255]);
    const b = makeSolid(32, 24, [100, 150, 200, 255]);

    const identical = computePictureDiff(a, b);
    expect(identical.differentPixels).toBe(0);
    expect(identical.bounds).toBeNull();
    expect(identical.regions).toEqual([]);
    expect(identical.maxChannelDelta).toBe(0);
    expect(identical.ssim).toBeCloseTo(1, 6);
    expect(describeDiff(identical)).toBe("Images are identical");

    setPixel(b, 17, 9, [100, 155, 200, 255]);
    const one = computePictureDiff(a, b);
    expect(one.differentPixels).toBe(1);
    expect(one.overlapDifferentPixels).toBe(1);
    expect(one.maxChannelDelta).toBe(5);
    expect(one.bounds).toEqual({ x: 17, y: 9, width: 1, height: 1 });
    expect(one.regions.length).toBe(1);
    expect(one.mask[9 * 32 + 17]).toBe(255);
  });

  it("respects tolerance boundary exactly (delta <= tolerance is equal, delta > tolerance differs)", () => {
    const a = makeSolid(8, 8, [50, 50, 50, 255]);
    const b = makeSolid(8, 8, [50, 50, 50, 255]);
    setPixel(b, 2, 2, [60, 50, 50, 255]); // delta = 10

    expect(computePictureDiff(a, b, { tolerance: 9 }).differentPixels).toBe(1);
    expect(computePictureDiff(a, b, { tolerance: 10 }).differentPixels).toBe(0);
    expect(computePictureDiff(a, b, { tolerance: 11 }).differentPixels).toBe(0);
  });

  it("handles alphaThreshold, ignoreAlpha, and premultiplyAlpha accurately", () => {
    // Transparent black (0,0,0,0) vs transparent white (255,255,255,0)
    const transBlack = makeSolid(4, 4, [0, 0, 0, 0]);
    const transWhite = makeSolid(4, 4, [255, 255, 255, 0]);

    // Default alphaThreshold=1 treats both as identically transparent -> no false positive!
    expect(computePictureDiff(transBlack, transWhite).differentPixels).toBe(0);
    // Explicitly configuring alphaThreshold=0 exposes raw RGB differences under alpha=0.
    expect(computePictureDiff(transBlack, transWhite, { alphaThreshold: 0 }).differentPixels).toBe(16);

    // Same RGB, different alpha
    const semi = makeSolid(4, 4, [120, 120, 120, 128]);
    const opaque = makeSolid(4, 4, [120, 120, 120, 255]);
    expect(computePictureDiff(semi, opaque, { ignoreAlpha: false }).differentPixels).toBe(16);
    expect(computePictureDiff(semi, opaque, { ignoreAlpha: true }).differentPixels).toBe(0);

    // Premultiply alpha dampens RGB deltas at low alpha
    const p1 = makeSolid(2, 2, [0, 0, 0, 10]);
    const p2 = makeSolid(2, 2, [200, 0, 0, 10]);
    expect(computePictureDiff(p1, p2, { tolerance: 15, premultiplyAlpha: false }).differentPixels).toBe(4);
    expect(computePictureDiff(p1, p2, { tolerance: 15, premultiplyAlpha: true }).differentPixels).toBe(0);
  });

  it("compares overlap and reports size mismatch clearly when dimensions differ", () => {
    const left = makeSolid(10, 10, [40, 80, 120, 255]);
    const right = makeSolid(14, 12, [40, 80, 120, 255]);
    setPixel(right, 3, 4, [90, 80, 120, 255]); // 1 overlap diff

    const res = computePictureDiff(left, right);
    expect(res.sizeMismatch).toBe(true);
    expect(res.width).toBe(14);
    expect(res.height).toBe(12);
    expect(res.overlapWidth).toBe(10);
    expect(res.overlapHeight).toBe(10);
    expect(res.overlapDifferentPixels).toBe(1);
    expect(res.sizeMismatchPixels).toBe(14 * 12 - 10 * 10);
    expect(res.differentPixels).toBe(1 + (168 - 100));

    // Visual diff RGBA distinguishes overlap diff (red) from size mismatch (purple)
    const rgba = buildDiffRgba(res, "solid");
    const overlapIdx = (4 * 14 + 3) * 4;
    expect([rgba[overlapIdx], rgba[overlapIdx + 1], rgba[overlapIdx + 2]]).toEqual([239, 68, 68]);
    const mismatchIdx = (11 * 14 + 13) * 4;
    expect([rgba[mismatchIdx], rgba[mismatchIdx + 1], rgba[mismatchIdx + 2]]).toEqual([168, 85, 247]);
  });

  it("clusters separate difference regions in top-to-bottom, left-to-right order", () => {
    const a = makeSolid(64, 64, [20, 20, 20, 255]);
    const b = makeSolid(64, 64, [20, 20, 20, 255]);
    setPixel(b, 50, 50, [255, 0, 0, 255]);
    setPixel(b, 5, 5, [255, 0, 0, 255]);

    const res = computePictureDiff(a, b);
    expect(res.regions.length).toBe(2);
    expect(res.regions[0].y).toBeLessThan(res.regions[1].y);
    expect(res.regions[0].id).toBe(1);
    expect(res.regions[1].id).toBe(2);
    expect(res.bounds).toEqual({ x: 5, y: 5, width: 46, height: 46 });

    expect(clusterDiffRegions(new Uint8Array(0), 0, 0, 0, 0, new Uint32Array(0))).toEqual([]);
  });

  it("supports perceptual comparison mode, SSIM, downsampling, and shifted image alignment", () => {
    const base = makeGradient(64, 64);
    const chromaShift = { width: 64, height: 64, data: base.data.slice() };
    // Pure blue shift of +12 has smaller perceptual luminance delta than strict RGB delta
    setPixel(chromaShift, 10, 10, [base.data[(10 * 64 + 10) * 4], base.data[(10 * 64 + 10) * 4 + 1], Math.min(255, base.data[(10 * 64 + 10) * 4 + 2] + 12), 255]);

    const strict = computePictureDiff(base, chromaShift, { tolerance: 8, compareMode: "strict" });
    const perceptual = computePictureDiff(base, chromaShift, { tolerance: 8, compareMode: "perceptual" });
    expect(strict.differentPixels).toBe(1);
    expect(perceptual.differentPixels).toBe(0);
    expect(samplePixelAt(base, chromaShift, 10, 10, { tolerance: 8, compareMode: "strict" }).status).toBe("different");
    expect(samplePixelAt(base, chromaShift, 10, 10, { tolerance: 8, compareMode: "perceptual" }).status).toBe("equal");

    expect(computeOverlapSSIM(base, base)).toBeCloseTo(1, 5);
    const ds = downsampleRgba(base, 16);
    expect(ds.width).toBe(16);
    expect(ds.height).toBe(16);

    // Shifted image alignment: right image content shifted by (-6, -4), so offset (+6, +4) aligns it
    const left = makeSolid(64, 64, [10, 10, 10, 255]);
    const right = makeSolid(64, 64, [10, 10, 10, 255]);
    for (let y = 20; y < 40; y++) {
      for (let x = 20; x < 40; x++) {
        setPixel(left, x, y, [220, 80, 40, 255]);
        setPixel(right, x - 6, y - 4, [220, 80, 40, 255]);
      }
    }
    const est = estimateTranslationOffset(left, right, 16);
    expect(est.improved).toBe(true);
    expect(est.offsetX).toBe(6);
    expect(est.offsetY).toBe(4);
    const aligned = computePictureDiff(left, right, { offsetX: est.offsetX, offsetY: est.offsetY });
    expect(aligned.overlapDifferentPixels).toBe(0);
    expect(aligned.overlapWidth).toBe(58);
    expect(aligned.overlapHeight).toBe(60);
  });

  it("matches computePictureDiffAsync with sync diff and supports progress, cancellation, and worker protocol", async () => {
    const left = makeGradient(48, 40);
    const right = { width: 48, height: 40, data: left.data.slice() };
    setPixel(right, 12, 25, [0, 255, 0, 255]);

    const syncRes = computePictureDiff(left, right);
    const progressCalls: number[] = [];
    const asyncRes = await computePictureDiffAsync(left, right, {}, {
      stripRows: 16,
      onProgress: (done) => progressCalls.push(done),
    });
    expect(asyncRes).toEqual(syncRes);
    expect(progressCalls.length).toBeGreaterThanOrEqual(3);

    // Cooperative cancellation
    let calls = 0;
    await expect(
      computePictureDiffAsync(left, right, {}, {
        stripRows: 16,
        checkCancelled: () => {
          calls++;
          if (calls >= 2) throw new Error("cancelled-test");
        },
      })
    ).rejects.toThrow("cancelled-test");

    // Worker job protocol + executor integration
    const req: JobRequest<"picture-diff"> = {
      id: "pic_1",
      kind: "picture-diff",
      revision: 1,
      rulesVersion: RULES_VERSION,
      payload: {
        left: { width: left.width, height: left.height, buffer: left.data.slice().buffer as ArrayBuffer },
        right: { width: right.width, height: right.height, buffer: right.data.slice().buffer as ArrayBuffer },
        options: { tolerance: 0, ignoreAlpha: false, alphaThreshold: 1 },
      },
    };
    const transferables = collectTransferables(req);
    expect(transferables).toHaveLength(2);

    const execRes = await executeJob(req, { isCancelled: () => false, onProgress: vi.fn() });
    expect(execRes.differentPixels).toBe(1);
    expect(execRes.bounds).toEqual({ x: 12, y: 25, width: 1, height: 1 });
  });
});

describe("render helpers and viewport transform math", () => {
  it("formats RGBA, renders pattern highlight stripes, and builds JSON reports", () => {
    expect(formatRgba([1, 2, 3, 255])).toBe("rgba(1, 2, 3, 255)");
    expect(formatRgba(null)).toBe("—");

    const a = makeSolid(16, 16, [0, 0, 0, 255]);
    const b = makeSolid(16, 16, [255, 255, 255, 255]);
    const diff = computePictureDiff(a, b);
    const patterned = buildDiffRgba(diff, "pattern");
    let sawRed = false;
    let sawWhite = false;
    for (let i = 0; i < patterned.length; i += 4) {
      if (patterned[i] === 239 && patterned[i + 1] === 68) sawRed = true;
      if (patterned[i] === 255 && patterned[i + 1] === 255) sawWhite = true;
    }
    expect(sawRed).toBe(true);
    expect(sawWhite).toBe(true);

    const report = buildPictureReport({
      left: null,
      right: null,
      options: { tolerance: 0, ignoreAlpha: false, alphaThreshold: 1 },
      diff,
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(report.generatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(report.summary.identical).toBe(false);
    expect(report.summary.differentPixels).toBe(256);
    expect(report.summary.diffPercent).toBe(100);
  });

  it("round-trips image/view coordinates under rotation and flip and keeps zoomAt anchor fixed", () => {
    const img = { w: 400, h: 200 };
    const view = { w: 800, h: 600 };
    expect(fitZoom(img, view, IDENTITY_TRANSFORM)).toBeCloseTo(2, 5);

    let t = rotateTransform(IDENTITY_TRANSFORM);
    expect(t.rotation).toBe(90);
    t = { ...t, flipH: true };
    const m = viewMatrix({ fit: false, zoom: 1.5, panX: 30, panY: -20 }, img, view, t);
    const p = { x: 123, y: 77 };
    const vp = imageToView(m, p.x, p.y);
    const back = viewToImage(m, vp.x, vp.y);
    expect(back.x).toBeCloseTo(p.x, 5);
    expect(back.y).toBeCloseTo(p.y, 5);

    const zoomed = zoomAt(FIT_STATE, 2, 250, 180, img, view, IDENTITY_TRANSFORM);
    const beforePt = viewToImage(viewMatrix(FIT_STATE, img, view, IDENTITY_TRANSFORM), 250, 180);
    const afterPt = viewToImage(viewMatrix(zoomed, img, view, IDENTITY_TRANSFORM), 250, 180);
    expect(afterPt.x).toBeCloseTo(beforePt.x, 5);
    expect(afterPt.y).toBeCloseTo(beforePt.y, 5);

    const centered = centerOn(zoomed, 50, 40, img, view, IDENTITY_TRANSFORM);
    const centerVp = imageToView(viewMatrix(centered, img, view, IDENTITY_TRANSFORM), 50, 40);
    expect(centerVp.x).toBeCloseTo(view.w / 2, 5);
    expect(centerVp.y).toBeCloseTo(view.h / 2, 5);
  });
});
