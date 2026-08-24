// Rasterizes the Diverge brand icon to PNGs for electron-builder, without
// requiring any native image tooling.
// Design: dark indigo→violet gradient squircle; a white beam enters from the
// left, hits a prism, and exits right as a fan of diff-status colored rays
// (red / orange / yellow / green / blue).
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

// Signed distance helpers; negative = inside.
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
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy)) - 0;
};
// Signed distance to a CONVEX polygon (any winding). Inside is negative;
// outside approximates the distance to the nearest edge (fine for AA).
const sdConvexPoly = (px, py, verts) => {
  const n = verts.length;
  const cx = verts.reduce((s, v) => s + v[0], 0) / n;
  const cy = verts.reduce((s, v) => s + v[1], 0) / n;
  let maxD = -Infinity;
  let minSeg = Infinity;
  for (let i = 0; i < n; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const elen = Math.hypot(ex, ey) || 1;
    // Edge normal, oriented AWAY from the centroid (winding-independent).
    let nx = ey / elen;
    let ny = -ex / elen;
    if ((cx - a[0]) * nx + (cy - a[1]) * ny > 0) {
      nx = -nx;
      ny = -ny;
    }
    maxD = Math.max(maxD, (px - a[0]) * nx + (py - a[1]) * ny);
    const t = Math.max(0, Math.min(1, ((px - a[0]) * ex + (py - a[1]) * ey) / (elen * elen)));
    minSeg = Math.min(minSeg, Math.hypot(px - (a[0] + t * ex), py - (a[1] + t * ey)));
  }
  return maxD <= 0 ? maxD : minSeg;
};
/** Linear gradient evaluation for a shape at sample point (x, y in 64-grid). */
function shapeColor(shape, x, y) {
  if (!shape.grad) return shape.color;
  const { x0, y0, c0, x1, y1, c1 } = shape.grad;
  const vx = x1 - x0;
  const vy = y1 - y0;
  const len2 = vx * vx + vy * vy || 1;
  let t = ((x - x0) * vx + (y - y0) * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return [
    c0[0] + (c1[0] - c0[0]) * t,
    c0[1] + (c1[1] - c0[1]) * t,
    c0[2] + (c1[2] - c0[2]) * t,
  ];
}

/**
 * Renders the 64x64 viewBox design at an arbitrary size with 4x4
 * supersampling. Shapes are painter-ordered; `alpha` scales coverage.
 */
function render(size) {
  const s = size / 64;

  // Spectrum fan: exits the prism's right face and spreads to the right edge.
  const rayColors = ["#f87171", "#fb923c", "#facc15", "#4ade80", "#38bdf8"];
  const rayYs = [15, 23.5, 32, 40.5, 49];
  const rays = rayColors.map((c, i) => ({
    kind: "line",
    ax: 34.5,
    ay: 29 + i * 1.4,
    bx: 61,
    by: rayYs[i],
    w: 1.5,
    color: hex(c),
    alpha: 0.95,
  }));
  const rayGlows = rays.map((r) => ({ ...r, w: 3.4, alpha: 0.22 }));

  const shapes = [
    // Gradient squircle background (indigo → violet)
    {
      kind: "rect",
      cx: 32,
      cy: 32,
      hw: 32,
      hh: 32,
      r: 14.5,
      grad: { x0: 6, y0: 6, c0: hex("#312e81"), x1: 58, y1: 58, c1: hex("#8b5cf6") },
    },
    // Incoming white beam (glow + core) — ends behind the prism
    { kind: "line", ax: 4, ay: 32, bx: 27, by: 32, w: 4.6, color: hex("#ffffff"), alpha: 0.2 },
    { kind: "line", ax: 4, ay: 32, bx: 27, by: 32, w: 2.1, color: hex("#ffffff"), alpha: 0.95 },
    // Spectrum rays (glow + core) — start hidden behind the prism
    ...rayGlows,
    ...rays,
    // The prism (apex up), white → ice-blue gradient
    {
      kind: "poly",
      verts: [
        [32, 13.5],
        [45.5, 46.5],
        [18.5, 46.5],
      ],
      grad: { x0: 32, y0: 13, c0: hex("#ffffff"), x1: 32, y1: 47, c1: hex("#bfdbfe") },
      alpha: 0.96,
    },
    // Prism edge highlight
    { kind: "line", ax: 32, ay: 15, bx: 43.5, by: 45, w: 0.7, color: hex("#ffffff"), alpha: 0.85 },
  ];

  const dist = (shape, X, Y) => {
    switch (shape.kind) {
      case "rect":
        return sdRoundRect(X, Y, shape.cx, shape.cy, shape.hw, shape.hh, shape.r);
      case "circle":
        return Math.hypot(X - shape.cx, Y - shape.cy) - shape.r;
      case "line":
        return sdSegment(X, Y, shape.ax, shape.ay, shape.bx, shape.by) - shape.w;
      case "poly":
        return sdConvexPoly(X, Y, shape.verts);
    }
  };

  const px = Buffer.alloc(size * size * 4);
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
          const gx = sampleX / s;
          const gy = sampleY / s;
          for (const shape of shapes) {
            const d = dist(shape, gx, gy);
            if (d <= 0) {
              const cov = Math.min(1, -d * s + 0.5);
              const shapeAlpha = shape.alpha ?? 1;
              const sa = cov * shapeAlpha;
              const [sr, sg, sb] = shapeColor(shape, gx, gy);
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
