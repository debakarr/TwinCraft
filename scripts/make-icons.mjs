// Rasterizes the brand icon (see public/beyond-compare.svg) to PNGs for
// electron-builder, without requiring any native image tooling.
// Usage: node scripts/make-icons.mjs
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Minimal RGBA PNG encoder (filter 0 scanlines, no interlace). */
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const hex = (h) => [
  parseInt(h.slice(1, 3), 16),
  parseInt(h.slice(3, 5), 16),
  parseInt(h.slice(5, 7), 16),
];

// Signed distance functions; negative = inside.
const sdRoundRect = (px, py, cx, cy, hw, hh, r) => {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
};
const sdSegment = (px, py, ax, ay, bx, by) => {
  const vx = bx - ax;
  const vy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy)));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
};

/**
 * Renders the 64x64 viewBox SVG at an arbitrary scale with 4x4 supersampling.
 * Shape list mirrors public/beyond-compare.svg exactly (painter's order).
 */
function render(size) {
  const s = size / 64;
  const shapes = [
    // Blue rounded-square background
    { kind: "rect", cx: 32, cy: 32, hw: 32, hh: 32, r: 12, color: hex("#1e6fd0") },
    // Three white rows
    ...[20, 32, 44].map((y) => ({
      kind: "line", ax: 16, ay: y, bx: 48, by: y, w: 1.5, color: hex("#ffffff"),
    })),
    // Status dots (drawn over the row starts)
    { kind: "circle", cx: 22, cy: 20, r: 3, color: hex("#5fd16a") },
    { kind: "circle", cx: 22, cy: 32, r: 3, color: hex("#ff6b6b") },
    { kind: "circle", cx: 22, cy: 44, r: 3, color: hex("#ffc857") },
    // Light-blue accents at row ends
    ...[20, 32, 44].map((y) => ({
      kind: "line", ax: 40, ay: y, bx: 48, by: y, w: 1, color: hex("#aac8f0"),
    })),
  ];

  const px = Buffer.alloc(size * size * 4);
  const dist = (shape, x, y) => {
    const [X, Y] = [x / s, y / s];
    switch (shape.kind) {
      case "rect":
        return sdRoundRect(X, Y, shape.cx, shape.cy, shape.hw, shape.hh, shape.r);
      case "circle":
        return Math.hypot(X - shape.cx, Y - shape.cy) - shape.r;
      case "line":
        return sdSegment(X, Y, shape.ax, shape.ay, shape.bx, shape.by) - shape.w;
    }
  };
  // Per-shape opacity from the source SVG (fill-opacity/stroke-opacity all 1,
  // but the accents read better slightly translucent over white).
  const alpha = (shape) => (shape.color === undefined ? 1 : 255);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      // 4x4 supersampling for smooth edges at every scale.
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const sampleX = x + (sx + 0.5) / 4;
          const sampleY = y + (sy + 0.5) / 4;
          for (const shape of shapes) {
            const d = dist(shape, sampleX, sampleY);
            if (d <= 0) {
              const cov = Math.min(1, -d * s + 0.5); // soften sub-pixel edges
              const sa = (cov * alpha(shape)) / 255;
              const sr = shape.color[0];
              const sg = shape.color[1];
              const sb = shape.color[2];
              r = sr * sa + r * (1 - sa);
              g = sg * sa + g * (1 - sa);
              b = sb * sa + b * (1 - sa);
              a = sa + a * (1 - sa);
            }
          }
        }
      }
      const i = (y * size + x) * 4;
      px[i] = Math.round(r / Math.max(a, 1e-6));
      px[i + 1] = Math.round(g / Math.max(a, 1e-6));
      px[i + 2] = Math.round(b / Math.max(a, 1e-6));
      px[i + 3] = Math.round(a * 255);
    }
  }
  return encodePng(size, size, px);
}

mkdirSync("build", { recursive: true });
for (const size of [512, 1024]) {
  const file = path.join("build", size === 512 ? "icon.png" : `icon@${size}.png`);
  writeFileSync(file, render(size));
  console.log(`wrote ${file}`);
}
