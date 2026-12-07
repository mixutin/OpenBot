#!/usr/bin/env node
/**
 * Generates the OpenBot app icon in every format the desktop builds need, with no
 * native dependencies (pure JS rasterizer + node:zlib), so it runs the same on
 * Windows, macOS, Linux and NixOS:
 *
 *   build/icon.svg            the design master (vector, same geometry as below)
 *   build/icon.png            512x512 (Linux, electron-builder fallback)
 *   build/icons/<n>x<n>.png   16, 32, 64, 128, 256, 512 (Linux icon set, tray)
 *   build/icon.ico            16, 24, 32, 48, 64, 128 (BMP) + 256 (PNG)
 *   build/icon.icns           16 to 1024, macOS grid (artwork inset on the canvas)
 *   build/badge-dot.png       16x16 brass dot (Windows taskbar overlay for unread)
 *
 * The mark: a chat bubble drawn as a ring with a short tail, holding two round
 * "eyes": a conversation with a bot. Brass on graphite.
 *
 * The generated files are committed; run `npm run icons -w @openbot/desktop`
 * after changing the geometry below.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.resolve(here, "..", "build");

// ---------------------------------------------------------------- geometry ---
// All coordinates are on a unit square: (0,0) top-left, (1,1) bottom-right of the tile.
const TILE_RADIUS = 0.225; // corner radius of the rounded-square tile
const GRAPHITE_TOP = [0x26, 0x2b, 0x35];
const GRAPHITE_BOTTOM = [0x15, 0x18, 0x1d];
const EDGE = [0x3a, 0x42, 0x50]; // hairline inner edge
const BRASS_TOP = [0xd6, 0xb4, 0x6e];
const BRASS_BOTTOM = [0xbd, 0x96, 0x4c];

const RING = { cx: 0.5, cy: 0.47, r: 0.265, w: 0.068 }; // centre, mid radius, stroke width
const TAIL = { a1: 118, a2: 150, tip: [0.255, 0.8] }; // degrees (0 = +x, clockwise on screen)
const EYES = [
  { cx: 0.418, cy: 0.455, w: 0.088, h: 0.088 },
  { cx: 0.582, cy: 0.455, w: 0.088, h: 0.088 },
];

// ------------------------------------------------------------ SDF helpers ---
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const mix = (a, b, t) => a + (b - a) * t;

function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

/** Signed distance to a convex polygon (counter- or clockwise). */
function sdPolygon(px, py, pts) {
  let d = Infinity;
  let sign = 1;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[j];
    const [bx, by] = pts[i];
    const ex = bx - ax;
    const ey = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const t = clamp((wx * ex + wy * ey) / (ex * ex + ey * ey), 0, 1);
    d = Math.min(d, Math.hypot(wx - ex * t, wy - ey * t));
    const c1 = ay <= py;
    const c2 = by > py;
    const c3 = ex * wy > ey * wx;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) sign = -sign;
  }
  return sign * d;
}

const deg = (a) => (a * Math.PI) / 180;
const onCircle = (r, a) => [RING.cx + r * Math.cos(deg(a)), RING.cy + r * Math.sin(deg(a))];

function tailPolygon() {
  const outer = RING.r + RING.w / 2;
  return [onCircle(outer - 0.01, TAIL.a1), TAIL.tip, onCircle(outer - 0.01, TAIL.a2)];
}

/** Distance to the brass mark (negative inside). */
function sdMark(x, y) {
  const outer = sdCircle(x, y, RING.cx, RING.cy, RING.r + RING.w / 2);
  const inner = sdCircle(x, y, RING.cx, RING.cy, RING.r - RING.w / 2);
  const tail = sdPolygon(x, y, tailPolygon());
  let bubble = Math.min(outer, tail);
  bubble = Math.max(bubble, -inner); // hollow out the ring (also trims the tail's inner side)
  let eyes = Infinity;
  for (const e of EYES) eyes = Math.min(eyes, sdRoundRect(x, y, e.cx, e.cy, e.w / 2, e.h / 2, e.w / 2));
  return Math.min(bubble, eyes);
}

// --------------------------------------------------------------- renderer ---
/**
 * Renders the icon to RGBA. `inset` is the empty margin around the tile, as a
 * fraction of the canvas (macOS icons sit on a grid with ~10% margin).
 */
function render(size, { inset = 0, supersample } = {}) {
  const ss = supersample ?? (size <= 64 ? 8 : size <= 256 ? 5 : 3);
  const out = new Uint8ClampedArray(size * size * 4);
  const tile = 1 - inset * 2;
  const px = 1 / (size * tile); // one output pixel in tile units
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sj = 0; sj < ss; sj++) {
        for (let si = 0; si < ss; si++) {
          const x = ((i + (si + 0.5) / ss) / size - inset) / tile;
          const y = ((j + (sj + 0.5) / ss) / size - inset) / tile;
          const dTile = sdRoundRect(x, y, 0.5, 0.5, 0.5, 0.5, TILE_RADIUS);
          if (dTile > 0) continue;
          let c = [
            mix(GRAPHITE_TOP[0], GRAPHITE_BOTTOM[0], y),
            mix(GRAPHITE_TOP[1], GRAPHITE_BOTTOM[1], y),
            mix(GRAPHITE_TOP[2], GRAPHITE_BOTTOM[2], y),
          ];
          // Hairline edge, only where it is at least ~1px wide.
          const edgeW = Math.max(0.006, px);
          if (size >= 48 && dTile > -edgeW) c = c.map((v, k) => mix(v, EDGE[k], 0.55));
          if (sdMark(x, y) <= 0) {
            const t = clamp((y - 0.2) / 0.6, 0, 1);
            c = [mix(BRASS_TOP[0], BRASS_BOTTOM[0], t), mix(BRASS_TOP[1], BRASS_BOTTOM[1], t), mix(BRASS_TOP[2], BRASS_BOTTOM[2], t)];
          }
          r += c[0]; g += c[1]; b += c[2]; a += 1;
        }
      }
      const n = ss * ss;
      const o = (j * size + i) * 4;
      if (a > 0) {
        out[o] = r / a;
        out[o + 1] = g / a;
        out[o + 2] = b / a;
      }
      out[o + 3] = (a / n) * 255;
    }
  }
  return out;
}

function renderDot(size) {
  const out = new Uint8ClampedArray(size * size * 4);
  const ss = 8;
  for (let j = 0; j < size; j++)
    for (let i = 0; i < size; i++) {
      let cover = 0, ring = 0;
      for (let sj = 0; sj < ss; sj++)
        for (let si = 0; si < ss; si++) {
          const x = (i + (si + 0.5) / ss) / size;
          const y = (j + (sj + 0.5) / ss) / size;
          const d = sdCircle(x, y, 0.5, 0.5, 0.46);
          if (d <= 0) cover++;
          if (d <= 0 && d > -0.12) ring++;
        }
      const o = (j * size + i) * 4;
      const fill = BRASS_TOP;
      const t = cover ? ring / cover : 0;
      out[o] = mix(fill[0], GRAPHITE_BOTTOM[0], t);
      out[o + 1] = mix(fill[1], GRAPHITE_BOTTOM[1], t);
      out[o + 2] = mix(fill[2], GRAPHITE_BOTTOM[2], t);
      out[o + 3] = (cover / (ss * ss)) * 255;
    }
  return out;
}

// -------------------------------------------------------------- encoders ---
const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 32-bit BMP (DIB) icon entry with AND mask, the most compatible ICO payload. */
function dib(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // XOR + AND masks
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const s = ((size - 1 - y) * size + x) * 4; // bottom-up
      const d = (y * size + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
    }
  const maskRow = Math.ceil(size / 32) * 4;
  const mask = Buffer.alloc(maskRow * size); // all zero: use alpha channel
  return Buffer.concat([header, pixels, mask]);
}

function ico(entries) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach(({ size, data }, i) => {
    const o = i * 16;
    dir[o] = size >= 256 ? 0 : size;
    dir[o + 1] = size >= 256 ? 0 : size;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([head, dir, ...entries.map((e) => e.data)]);
}

function icns(entries) {
  const parts = entries.map(({ type, data }) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, "ascii");
    h.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([h, data]);
  });
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8);
  h.write("icns", 0, "ascii");
  h.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([h, body]);
}

// ------------------------------------------------------------------- SVG ---
function svg() {
  const f = (n) => +(n * 1024).toFixed(2);
  const outer = RING.r + RING.w / 2;
  const inner = RING.r - RING.w / 2;
  const tail = tailPolygon().map(([x, y]) => `${f(x)},${f(y)}`).join(" ");
  const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
  const eyes = EYES.map(
    (e) =>
      `    <rect x="${f(e.cx - e.w / 2)}" y="${f(e.cy - e.h / 2)}" width="${f(e.w)}" height="${f(e.h)}" rx="${f(e.w / 2)}"/>`,
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- OpenBot app icon. Master design; scripts/make-icons.mjs renders the PNG/ICO/ICNS files from the same geometry. -->
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="tile" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${hex(GRAPHITE_TOP)}"/>
      <stop offset="1" stop-color="${hex(GRAPHITE_BOTTOM)}"/>
    </linearGradient>
    <linearGradient id="brass" gradientUnits="userSpaceOnUse" x1="0" y1="${f(0.2)}" x2="0" y2="${f(0.8)}">
      <stop offset="0" stop-color="${hex(BRASS_TOP)}"/>
      <stop offset="1" stop-color="${hex(BRASS_BOTTOM)}"/>
    </linearGradient>
    <mask id="hollow">
      <rect width="1024" height="1024" fill="#fff"/>
      <circle cx="${f(RING.cx)}" cy="${f(RING.cy)}" r="${f(inner)}" fill="#000"/>
    </mask>
  </defs>
  <rect width="1024" height="1024" rx="${f(TILE_RADIUS)}" fill="url(#tile)"/>
  <rect x="3" y="3" width="1018" height="1018" rx="${f(TILE_RADIUS) - 3}" fill="none" stroke="${hex(EDGE)}" stroke-opacity="0.55" stroke-width="6"/>
  <g fill="url(#brass)">
    <g mask="url(#hollow)">
      <circle cx="${f(RING.cx)}" cy="${f(RING.cy)}" r="${f(outer)}"/>
      <polygon points="${tail}"/>
    </g>
${eyes}
  </g>
</svg>
`;
}

// ------------------------------------------------------------------ main ---
fs.mkdirSync(path.join(buildDir, "icons"), { recursive: true });
fs.writeFileSync(path.join(buildDir, "icon.svg"), svg());

const pngCache = new Map();
const flat = (size) => {
  if (!pngCache.has(size)) pngCache.set(size, png(size, render(size)));
  return pngCache.get(size);
};

for (const size of [16, 32, 64, 128, 256, 512]) {
  fs.writeFileSync(path.join(buildDir, "icons", `${size}x${size}.png`), flat(size));
}
fs.writeFileSync(path.join(buildDir, "icon.png"), flat(512));

fs.writeFileSync(
  path.join(buildDir, "icon.ico"),
  ico([
    ...[16, 24, 32, 48, 64, 128].map((size) => ({ size, data: dib(size, render(size)) })),
    { size: 256, data: flat(256) },
  ]),
);

// macOS: artwork on the 1024 grid is an 824px tile (100px margin), scaled per size.
const MAC_INSET = 100 / 1024;
const mac = (size) => png(size, render(size, { inset: MAC_INSET }));
const m = new Map([16, 32, 64, 128, 256, 512, 1024].map((s) => [s, mac(s)]));
fs.writeFileSync(
  path.join(buildDir, "icon.icns"),
  icns([
    { type: "icp4", data: m.get(16) },
    { type: "icp5", data: m.get(32) },
    { type: "icp6", data: m.get(64) },
    { type: "ic07", data: m.get(128) },
    { type: "ic08", data: m.get(256) },
    { type: "ic09", data: m.get(512) },
    { type: "ic10", data: m.get(1024) },
    { type: "ic11", data: m.get(32) },
    { type: "ic12", data: m.get(64) },
    { type: "ic13", data: m.get(256) },
    { type: "ic14", data: m.get(512) },
  ]),
);

fs.writeFileSync(path.join(buildDir, "badge-dot.png"), png(16, renderDot(16)));
fs.writeFileSync(path.join(buildDir, "badge-dot@2x.png"), png(32, renderDot(32)));

console.log(`Icons written to ${buildDir}`);
