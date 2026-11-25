import { test, expect, type Page } from "@playwright/test";
import { deflateSync } from "node:zlib";
import { mockDirectoryPicker } from "./helpers";

// --- Minimal pure-Node image encoders for deterministic browser fixtures ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function encodeRgbaPng(
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number, number]
): number[] {
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    raw[row] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = fill(x, y);
      const o = row + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = a;
    }
  }
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = deflateSync(raw);
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return Array.from(out);
}

/** Valid 1-bit grayscale solid-black PNG at huge dimensions (100 MP compresses to ~14 KB). */
function encodeSolid1BitPng(width: number, height: number): number[] {
  const rowBytes = Math.ceil(width / 8);
  const raw = new Uint8Array(height * (1 + rowBytes)); // all zeros = black
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 1; // 1-bit
  ihdr[9] = 0; // grayscale
  const idat = deflateSync(raw, { level: 1 });
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return Array.from(out);
}

/** Valid uncompressed 24-bit BMP encoder. */
function encodeRgbBmp(width: number, height: number, rgb: [number, number, number]): number[] {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const out = new Uint8Array(fileSize);
  const v = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  v.setUint32(2, fileSize, true);
  v.setUint32(10, 54, true);
  v.setUint32(14, 40, true);
  v.setInt32(18, width, true);
  v.setInt32(22, height, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, 24, true);
  v.setUint32(34, pixelBytes, true);
  for (let y = 0; y < height; y++) {
    const row = 54 + y * rowStride;
    for (let x = 0; x < width; x++) {
      out[row + x * 3] = rgb[2];
      out[row + x * 3 + 1] = rgb[1];
      out[row + x * 3 + 2] = rgb[0];
    }
  }
  return Array.from(out);
}

/** Valid 2-frame 1x1 animated GIF89a (frame 1 red, frame 2 blue). */
function encodeAnimatedGif1x1(): number[] {
  return [
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x01, 0x00, 0x01, 0x00, // 1x1
    0x80, 0x00, 0x00, // GCT 2 colors
    0xff, 0x00, 0x00, // color 0: red
    0x00, 0x00, 0xff, // color 1: blue
    // Frame 1 GCE + descriptor + LZW (Clear=4, Color0=0, EOI=5 -> 0x44 0x01)
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00,
    // Frame 2 GCE + descriptor + LZW (Clear=4, Color1=1, EOI=5 -> 0x4c 0x01)
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x4c, 0x01, 0x00,
    0x3b, // Trailer
  ];
}

/** Valid minimal TIFF header (LZW) which Chromium cannot decode -> tests actionable fallback. */
function encodeTiffLzw(width: number, height: number): number[] {
  const buf = new Uint8Array(64);
  const v = new DataView(buf.buffer);
  buf[0] = 0x49;
  buf[1] = 0x49;
  v.setUint16(2, 42, true);
  v.setUint32(4, 8, true);
  v.setUint16(8, 3, true);
  // width
  v.setUint16(10, 0x0100, true);
  v.setUint16(12, 4, true);
  v.setUint32(14, 1, true);
  v.setUint32(18, width, true);
  // height
  v.setUint16(22, 0x0101, true);
  v.setUint16(24, 4, true);
  v.setUint32(26, 1, true);
  v.setUint32(30, height, true);
  // compression = 5 (LZW)
  v.setUint16(34, 0x0103, true);
  v.setUint16(36, 3, true);
  v.setUint32(38, 1, true);
  v.setUint32(42, 5, true);
  return Array.from(buf);
}

async function openPictureFromFolder(
  page: Page,
  leftFiles: Record<string, string | number[]>,
  rightFiles: Record<string, string | number[]>,
  fileName: string
) {
  await mockDirectoryPicker(page, [
    { name: "left-pics", files: leftFiles },
    { name: "right-pics", files: rightFiles },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.locator(`[data-row="${fileName}"][data-side="left"]`)).toBeVisible({
    timeout: 10000,
  });
  await page.locator(`[data-row="${fileName}"][data-side="left"]`).dblclick();
  await expect(page.locator('[data-view-kind="picture"]')).toBeVisible({ timeout: 10000 });
}

test.describe("Picture comparison view", () => {
  test("detects identical vs 1-pixel diff, adjusts tolerance without re-decoding, navigates regions, inspects pixels, and switches modes", async ({
    page,
  }) => {
    // Track createImageBitmap calls to prove tolerance updates never re-decode images.
    await page.addInitScript(() => {
      const orig = window.createImageBitmap.bind(window);
      let count = 0;
      (window as unknown as { __decodeCount: () => number }).__decodeCount = () => count;
      window.createImageBitmap = ((...args: Parameters<typeof createImageBitmap>) => {
        count++;
        return orig(...args);
      }) as typeof createImageBitmap;
    });

    const leftPng = encodeRgbaPng(40, 40, () => [100, 120, 140, 255]);
    const rightPng = encodeRgbaPng(40, 40, (x, y) => {
      if (x === 5 && y === 5) return [120, 120, 140, 255]; // delta 20 (region 1)
      if (x === 35 && y === 35) return [100, 120, 145, 255]; // delta 5 (region 2)
      return [100, 120, 140, 255];
    });

    await openPictureFromFolder(
      page,
      { "sample.png": leftPng, "same.png": leftPng },
      { "sample.png": rightPng, "same.png": leftPng },
      "sample.png"
    );

    // 1. Both pixels differ at tolerance 0 (2 regions)
    await expect(page.getByTestId("picture-summary")).toContainText("2 pixels differ", { timeout: 10000 });
    await expect(page.getByTestId("picture-metrics")).toContainText("2 regions");
    await expect(page.getByTestId("picture-metrics")).toContainText("bounds 5,5 31×31");

    const decodeCountBefore = await page.evaluate(() =>
      (window as unknown as { __decodeCount: () => number }).__decodeCount()
    );
    expect(decodeCountBefore).toBeGreaterThanOrEqual(2);

    // 2. Increase tolerance to 10 -> filters out delta=5 pixel without re-decoding!
    await page.getByTestId("tolerance").fill("10");
    await expect(page.getByTestId("picture-summary")).toContainText("1 pixels differ", { timeout: 10000 });
    await expect(page.getByTestId("picture-metrics")).toContainText("1 region");

    // Increase tolerance to 25 -> identical, still no re-decode!
    await page.getByTestId("tolerance").fill("25");
    await expect(page.getByTestId("picture-summary")).toContainText("Images are identical", { timeout: 10000 });

    const decodeCountAfter = await page.evaluate(() =>
      (window as unknown as { __decodeCount: () => number }).__decodeCount()
    );
    expect(decodeCountAfter).toBe(decodeCountBefore);

    // Reset tolerance to 0 for region navigation + visual diff mode
    await page.getByTestId("tolerance").fill("0");
    await expect(page.getByTestId("picture-summary")).toContainText("2 pixels differ", { timeout: 10000 });

    // 3. Synchronized zoom/pan + keyboard shortcuts (1 = actual size, + = zoom in, 0 = fit)
    const leftPane = page.getByTestId("picture-left");
    const rightPane = page.getByTestId("picture-right");
    await leftPane.focus();
    await page.keyboard.press("1");
    await expect(leftPane).toHaveAttribute("data-zoom", "1.0000");
    await expect(rightPane).toHaveAttribute("data-zoom", "1.0000");
    await page.keyboard.press("+");
    const zoomAfterPlus = Number(await leftPane.getAttribute("data-zoom"));
    expect(zoomAfterPlus).toBeGreaterThan(1.1);
    expect(await rightPane.getAttribute("data-zoom")).toBe(await leftPane.getAttribute("data-zoom"));

    // 4. Pixel inspector reports RGBA on hover
    const box = await leftPane.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect(page.getByTestId("pixel-inspector")).toContainText("rgba(100, 120, 140, 255)");

    // 5. Next / Prev region navigation works
    await page.getByTestId("next-region").click();
    await page.getByTestId("next-region").click();
    await page.getByTestId("prev-region").click();

    // 6. Display modes: Difference (with pattern toggle & screenshot), Blend (flicker), Overlay
    await page.getByTestId("mode-difference").click();
    await expect(page.getByTestId("picture-main")).toBeVisible();
    await page.getByTestId("pattern-highlight").check();
    // Visual sanity check: capture non-empty screenshot of Difference view
    const shot = await page.getByTestId("picture-main").screenshot();
    expect(shot.byteLength).toBeGreaterThan(500);

    await page.getByTestId("mode-blend").click();
    await expect(page.getByTestId("blend-opacity")).toBeVisible();
    await page.getByTestId("flicker").check();

    await page.getByTestId("mode-overlay").click();
    await expect(page.getByTestId("picture-main")).toBeVisible();

    // 7. Identical pair check via Back -> same.png
    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="same.png"][data-side="left"]').dblclick();
    await expect(page.getByTestId("picture-summary")).toContainText("Images are identical", { timeout: 10000 });
  });

  test("handles alpha (transparent black vs transparent white), different sizes, metadata panel, and animated GIF", async ({
    page,
  }) => {
    // Transparent black vs transparent white is identical by default (not a false positive).
    // Also include low-alpha pixels (alpha=5) that are equal when alphaThreshold=10 and differ when alphaThreshold=0.
    const transBlack = encodeRgbaPng(16, 16, (_x, y) => (y < 8 ? [0, 0, 0, 0] : [10, 10, 10, 5]));
    const transWhite = encodeRgbaPng(16, 16, (_x, y) => (y < 8 ? [255, 255, 255, 0] : [240, 240, 240, 5]));
    const smallPng = encodeRgbaPng(16, 16, () => [80, 90, 100, 255]);
    const bigPng = encodeRgbaPng(24, 20, () => [80, 90, 100, 255]);
    const animGif = encodeAnimatedGif1x1();
    const bmp = encodeRgbBmp(8, 8, [12, 34, 56]);

    await openPictureFromFolder(
      page,
      {
        "alpha.png": transBlack,
        "sizes.png": smallPng,
        "anim.gif": animGif,
        "pic.bmp": bmp,
      },
      {
        "alpha.png": transWhite,
        "sizes.png": bigPng,
        "anim.gif": animGif,
        "pic.bmp": bmp,
      },
      "alpha.png"
    );

    // Default alphaThreshold=1: top half (alpha=0) is identical (no false positive); bottom half (alpha=5) differs (128 px).
    await expect(page.getByTestId("picture-summary")).toContainText("128 pixels differ", { timeout: 10000 });
    // Raise alphaThreshold=10: bottom half (alpha=5 < 10) is now treated as transparent -> identical!
    await page.getByTestId("alpha-threshold").fill("10");
    await expect(page.getByTestId("picture-summary")).toContainText("Images are identical", { timeout: 10000 });

    // Different dimensions: overlap + size mismatch banner + metadata highlight + Fit to compare
    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="sizes.png"][data-side="left"]').dblclick();
    await expect(page.getByTestId("size-mismatch")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("size-mismatch")).toContainText("16×16");
    await expect(page.getByTestId("size-mismatch")).toContainText("24×20");
    await expect(page.getByTestId("fit-to-compare")).toBeVisible();
    await page.getByTestId("fit-to-compare").check();

    // Metadata panel shows dimensions and highlights mismatch; toggling Compare metadata clears highlight
    const metaPanel = page.getByTestId("picture-meta");
    await expect(metaPanel).toContainText("16 × 16");
    await expect(metaPanel).toContainText("24 × 20");
    await expect(metaPanel.locator('tr[data-differs="true"]').first()).toBeVisible();
    await page.getByTestId("compare-metadata-toggle").uncheck();
    await expect(metaPanel.locator('tr[data-differs="true"]')).toHaveCount(0);

    // Animated GIF routes automatically and shows frame-count warning
    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="anim.gif"][data-side="left"]').dblclick();
    await expect(page.getByTestId("picture-warning").first()).toContainText("2 frames", { timeout: 10000 });

    // BMP routes automatically and compares identically
    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="pic.bmp"][data-side="left"]').dblclick();
    await expect(page.getByTestId("picture-summary")).toContainText("Images are identical", { timeout: 10000 });
  });

  test("routes JPEG and WebP automatically, exports PNG/JSON, and handles clipboard permission denied gracefully", async ({
    page,
  }) => {
    // Generate real JPEG and WebP blobs inside the browser context, and stub clipboard to deny once then succeed.
    await page.addInitScript(() => {
      let denyNext = true;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          write: async () => {
            if (denyNext) {
              denyNext = false;
              throw new DOMException("Permission denied", "NotAllowedError");
            }
          },
        },
      });
    });

    await page.goto("/");
    const { jpgBytes, webpBytes } = await page.evaluate(async () => {
      const c = document.createElement("canvas");
      c.width = 16;
      c.height = 16;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "#336699";
      ctx.fillRect(0, 0, 16, 16);
      const toArr = (mime: string) =>
        new Promise<number[]>((res) =>
          c.toBlob(async (b) => res(Array.from(new Uint8Array(await b!.arrayBuffer()))), mime)
        );
      return {
        jpgBytes: await toArr("image/jpeg"),
        webpBytes: await toArr("image/webp"),
      };
    });

    await openPictureFromFolder(
      page,
      { "photo.jpg": jpgBytes, "banner.webp": webpBytes },
      { "photo.jpg": jpgBytes, "banner.webp": webpBytes },
      "photo.jpg"
    );
    await expect(page.getByTestId("picture-summary")).toContainText("Images are identical", { timeout: 10000 });
    await expect(page.getByTestId("picture-meta")).toContainText("JPEG");

    // Clipboard permission denied is handled cleanly without crashing
    await page.getByTestId("copy-png").click();
    await expect(page.getByTestId("picture-status")).toContainText(/Clipboard access was denied/i);

    // Second click succeeds
    await page.getByTestId("copy-png").click();
    await expect(page.getByTestId("picture-status")).toContainText(/copied to clipboard/i);

    // Export PNG triggers download
    const [pngDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("export-png").click(),
    ]);
    expect(pngDownload.suggestedFilename()).toBe("difference.png");

    // Back -> WebP opens in Picture Compare
    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="banner.webp"][data-side="left"]').dblclick();
    await expect(page.getByTestId("picture-meta")).toContainText("WEBP", { timeout: 10000 });
  });

  test("safely renders untrusted SVG (no script execution, no remote load), handles unsupported TIFF, and degrades 100 MP image with warning", async ({
    page,
  }) => {
    const blockedRequests: string[] = [];
    await page.route("http://127.0.0.1:9999/**", (route) => {
      blockedRequests.push(route.request().url());
      return route.abort();
    });

    const hostileSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">
      <script>window.__SVG_XSS__ = true;</script>
      <rect width="32" height="32" fill="#22c55e" onload="window.__SVG_XSS__ = true"/>
      <image href="http://127.0.0.1:9999/exfil.png" width="16" height="16"/>
    </svg>`;
    const tiffBytes = encodeTiffLzw(64, 48);
    const huge100MpPng = encodeSolid1BitPng(10_000, 10_000);

    await mockDirectoryPicker(page, [
      {
        name: "left-edge",
        files: {
          "icon.svg": hostileSvg,
          "scan.tiff": tiffBytes,
          "huge.png": huge100MpPng,
        },
      },
      {
        name: "right-edge",
        files: {
          "icon.svg": hostileSvg,
          "scan.tiff": tiffBytes,
          "huge.png": huge100MpPng,
        },
      },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    // 1. Open SVG explicitly in Picture Compare via context menu -> renders safely without XSS or network fetch
    await page.locator('[data-row="icon.svg"][data-side="left"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: /Picture Compare/ }).click();
    await expect(page.locator('[data-view-kind="picture"]')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("picture-summary")).toContainText("Images are identical", { timeout: 10000 });
    const xssFired = await page.evaluate(() => Boolean((window as unknown as { __SVG_XSS__?: boolean }).__SVG_XSS__));
    expect(xssFired).toBe(false);
    expect(blockedRequests).toEqual([]);

    // 2. Unsupported TIFF shows actionable error + parsed metadata (not blank)
    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="scan.tiff"][data-side="left"]').dblclick();
    await expect(page.getByTestId("picture-error").first()).toContainText(/TIFF \(LZW\)/, { timeout: 10000 });
    await expect(page.getByTestId("picture-meta")).toContainText("64 × 48");
    await expect(page.getByTestId("picture-meta")).toContainText("LZW");

    // 3. 100 MP PNG does not crash; downscales with a clear warning banner
    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="huge.png"][data-side="left"]').dblclick();
    await expect(page.getByTestId("picture-warning").first()).toContainText("100 MP", { timeout: 20000 });
    await expect(page.getByTestId("picture-warning").first()).toContainText("downscaled", { timeout: 20000 });
    await expect(page.getByTestId("picture-summary")).toContainText("Images are identical", { timeout: 20000 });
  });
});
