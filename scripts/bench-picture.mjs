/**
 * Measurable performance benchmark for Issue #13 (Picture Comparison View):
 * 1. 4K (3840x2160, 8.29 MP) pixel diff — strict, perceptual, and chunked async worker engine.
 * 2. 4K difference RGBA overlay generation (`buildDiffRgba`).
 * 3. 4K automatic translation alignment (`estimateTranslationOffset`).
 * 4. 100 MP (10000x10000) pixel-budget decode plan + downscaled comparison timing & heap delta.
 *
 * Run with: node scripts/bench-picture.mjs
 */
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

function makePatternBuffer(width, height, mutateOffset = -1) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    const px = i >> 2;
    data[i] = px & 0xff;
    data[i + 1] = (px >> 8) & 0xff;
    data[i + 2] = ((px * 3) >> 4) & 0xff;
    data[i + 3] = 255;
  }
  if (mutateOffset >= 0 && mutateOffset * 4 + 3 < data.length) {
    data[mutateOffset * 4] = (data[mutateOffset * 4] + 120) & 0xff;
  }
  return { width, height, data };
}

async function main() {
  const server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const pic = await server.ssrLoadModule("/src/lib/picture/index.ts");

    // 1. 4K (3840x2160) strict, perceptual, and async diff
    const W4K = 3840;
    const H4K = 2160;
    const left4k = makePatternBuffer(W4K, H4K);
    const right4k = makePatternBuffer(W4K, H4K, W4K * 1080 + 1920);

    const tStrict0 = performance.now();
    const resStrict = pic.computePictureDiff(left4k, right4k, { tolerance: 0, compareMode: "strict" });
    const strictMs = performance.now() - tStrict0;
    if (resStrict.differentPixels !== 1) {
      throw new Error(`Expected 1 differing pixel in 4K strict diff, got ${resStrict.differentPixels}`);
    }
    console.log(
      `[4K 3840x2160 strict diff] elapsed=${strictMs.toFixed(1)} ms | diffs=${resStrict.differentPixels} | ssim=${resStrict.ssim.toFixed(4)}`
    );

    const tPerc0 = performance.now();
    const resPerc = pic.computePictureDiff(left4k, right4k, { tolerance: 2, compareMode: "perceptual" });
    const percMs = performance.now() - tPerc0;
    console.log(
      `[4K 3840x2160 perceptual diff] elapsed=${percMs.toFixed(1)} ms | diffs=${resPerc.differentPixels} | ssim=${resPerc.ssim.toFixed(4)}`
    );

    const tAsync0 = performance.now();
    const resAsync = await pic.computePictureDiffAsync(left4k, right4k, { tolerance: 0 }, { stripRows: 256 });
    const asyncMs = performance.now() - tAsync0;
    console.log(
      `[4K 3840x2160 async strip diff] elapsed=${asyncMs.toFixed(1)} ms | diffs=${resAsync.differentPixels}`
    );

    // 2. 4K diff overlay RGBA generation
    const tRgba0 = performance.now();
    const rgba = pic.buildDiffRgba(resStrict, "solid");
    const rgbaMs = performance.now() - tRgba0;
    console.log(
      `[4K buildDiffRgba] elapsed=${rgbaMs.toFixed(1)} ms | bytes=${(rgba.byteLength / (1024 * 1024)).toFixed(1)} MiB`
    );

    // 3. 4K auto-align
    const tAlign0 = performance.now();
    const align = pic.estimateTranslationOffset(left4k, right4k, 16);
    const alignMs = performance.now() - tAlign0;
    console.log(
      `[4K estimateTranslationOffset] elapsed=${alignMs.toFixed(1)} ms | offset=(${align.offsetX},${align.offsetY}) improved=${align.improved}`
    );

    // 4. 100 MP (10000x10000) pixel budget downscaling + comparison
    const plan100 = pic.planDecodeSize(10_000, 10_000);
    if (!plan100.downscaled || plan100.width * plan100.height > pic.PICTURE_PIXEL_BUDGET) {
      throw new Error(`100 MP plan failed budget check: ${JSON.stringify(plan100)}`);
    }
    const heapBefore = process.memoryUsage().heapUsed;
    const left100 = { ...makePatternBuffer(plan100.width, plan100.height), downscaled: true, scaleFactor: plan100.scaleFactor };
    const right100 = { ...makePatternBuffer(plan100.width, plan100.height, 42), downscaled: true, scaleFactor: plan100.scaleFactor };
    const t100 = performance.now();
    const res100 = await pic.computePictureDiffAsync(left100, right100, { tolerance: 0 }, { stripRows: 256 });
    const ms100 = performance.now() - t100;
    const heapAfter = process.memoryUsage().heapUsed;
    console.log(
      `[100 MP -> ${plan100.width}x${plan100.height} degraded diff] elapsed=${ms100.toFixed(1)} ms | degraded=${res100.degraded} | diffs=${res100.differentPixels} | heapDelta=${((heapAfter - heapBefore) / (1024 * 1024)).toFixed(1)} MiB`
    );
  } finally {
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
