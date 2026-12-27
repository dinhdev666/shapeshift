// ShapeShift - regenerate images/icon*.png and images/logo.svg.
// Usage: node scripts/generate-icons.ts
//
// The canonical mark lives in scripts/lib/brand-spec.ts. This script rasterises
// that exact geometry and writes the SVG master from the same string, so the
// toolbar icon, the popup, the control room and the README cannot drift apart.
// PNG bytes are encoded in this file with stored deflate blocks - no image
// dependency, nothing fetched, and identical bytes on every Node version (the
// compressed form of node:zlib changed between Node 22 and Node 24, so the
// regenerate-and-diff CI step failed on one runner only).
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARK, AURORA, markSvg } from './lib/brand-spec.ts';
import { crc32 } from './lib/crc32.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = join(ROOT, 'images');

// icon.png is the store/readme master (not referenced by manifest.json); the
// numbered sizes are what the manifest loads.
const OUTPUTS: Array<[string, number]> = [
  ['icon.png', 256],
  ['icon16.png', 16],
  ['icon32.png', 32],
  ['icon48.png', 48],
  ['icon128.png', 128]
];
const LOGO: [string, number] = ['logo.svg', 128];

// --- PNG encoding -----------------------------------------------------------

function chunk (type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

// zlib stream of stored (uncompressed) deflate blocks: version-independent.
function zlibStored (data) {
  const parts = [Buffer.from([0x78, 0x01])];
  let offset = 0;
  do {
    const len = Math.min(65535, data.length - offset);
    const final = offset + len >= data.length ? 1 : 0;
    const header = Buffer.alloc(5);
    header[0] = final;
    header.writeUInt16LE(len, 1);
    header.writeUInt16LE(~len & 0xffff, 3);
    parts.push(header, data.subarray(offset, offset + len));
    offset += len;
  } while (offset < data.length);
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(((b << 16) | a) >>> 0, 0);
  parts.push(adler);
  return Buffer.concat(parts);
}

function encodePng (size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // colour type: RGBA
  ihdr[10] = 0;  // deflate
  ihdr[11] = 0;  // adaptive filtering
  ihdr[12] = 0;  // no interlace

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter type: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibStored(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

// --- artwork ----------------------------------------------------------------

function mix (a, b, t) {
  return a + (b - a) * t;
}

function hexToRgb (hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16)
  ];
}

// Same stops, same order, same ramp as the SVG gradient.
const RAMP = AURORA.map((stop) => ({ at: Number(stop.offset), rgb: hexToRgb(stop.color) }));

function aurora (t) {
  const v = Math.max(0, Math.min(1, t));
  for (let i = 1; i < RAMP.length; i++) {
    const a = RAMP[i - 1];
    const b = RAMP[i];
    if (v <= b.at || i === RAMP.length - 1) {
      const k = b.at === a.at ? 0 : (v - a.at) / (b.at - a.at);
      return [
        mix(a.rgb[0], b.rgb[0], k),
        mix(a.rgb[1], b.rgb[1], k),
        mix(a.rgb[2], b.rgb[2], k)
      ];
    }
  }
  return RAMP[RAMP.length - 1].rgb;
}

// Signed distance to a rounded rectangle centred on the origin.
function roundRectSdf (px, py, hw, hh, r) {
  const dx = Math.abs(px) - (hw - r);
  const dy = Math.abs(py) - (hh - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

// Rotate the sample into a pane's local axes, then measure the rounded square.
function paneSdf (px, py, cx, cy, half, r, rotation) {
  const a = (-rotation * Math.PI) / 180;
  const dx = px - cx;
  const dy = py - cy;
  const lx = dx * Math.cos(a) - dy * Math.sin(a);
  const ly = dx * Math.sin(a) + dy * Math.cos(a);
  return roundRectSdf(lx, ly, half, half, r);
}

// Coverage of a shape from its signed distance (1 px antialiasing band).
function coverage (sdf) {
  return Math.max(0, Math.min(1, 0.5 - sdf));
}

function drawIcon (size) {
  const rgba = Buffer.alloc(size * size * 4);
  const unit = size / MARK.viewBox;
  const tileR = size * MARK.tileRadiusRatio;
  const half = size / 2;

  const pane = MARK.pane;
  const outerHalf = pane.half + MARK.stroke / 2;
  const innerHalf = pane.half - MARK.stroke / 2;
  const outerR = pane.radius + MARK.stroke / 2;
  const innerR = Math.max(pane.radius - MARK.stroke / 2, 0.2);
  const backC = MARK.size - pane.offset;
  const frontC = MARK.size + pane.offset;
  const coreR = MARK.core.r;

  // The SVG gradient runs corner to corner across (4,4)-(28,28).
  const rampSpan = 48;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;

      // Obsidian rounded tile, antialiased.
      const tile = roundRectSdf(x + 0.5 - half, y + 0.5 - half, half, half, tileR);
      const alpha = coverage(tile);
      if (alpha <= 0) continue;

      // Base: --bg-0 lifted along the diagonal so the tile never reads flat.
      const t = (x + y) / (2 * size);
      let r = mix(0x07, 0x0d, t);
      let g = mix(0x0a, 0x12, t);
      let b = mix(0x17, 0x24, t);

      const ux = (x + 0.5) / unit;
      const uy = (y + 0.5) / unit;
      const ramp = (ux + uy - 8) / rampSpan;
      const [ar, ag, ab] = aurora(ramp);
      const blend = (layerAlpha) => {
        const k = Math.max(0, Math.min(1, layerAlpha));
        r = mix(r, ar, k);
        g = mix(g, ag, k);
        b = mix(b, ab, k);
      };

      // Back pane: faint glass fill plus a crisp outline, matching the SVG.
      const backFill = coverage(paneSdf(ux, uy, backC, backC, pane.half, pane.radius, pane.rotation) * unit);
      const backRing = Math.max(0,
        coverage(paneSdf(ux, uy, backC, backC, outerHalf, outerR, pane.rotation) * unit) -
        coverage(paneSdf(ux, uy, backC, backC, innerHalf, innerR, pane.rotation) * unit));
      if (backFill > 0) blend(backFill * MARK.backFill);
      if (backRing > 0) blend(backRing);

      // Front pane: solid frosted glass over the back pane.
      const frontFill = coverage(paneSdf(ux, uy, frontC, frontC, pane.half, pane.radius, pane.rotation) * unit);
      if (frontFill > 0) blend(frontFill * MARK.frontFill);

      // Bright core at the overlap.
      const core = coverage((Math.hypot(ux - MARK.size, uy - MARK.size) - coreR) * unit);
      if (core > 0) blend(core * 0.96);

      if (backFill + backRing + frontFill + core < 0.001 && size >= 48) {
        // Faint aurora bloom behind the mark. Skipped on the toolbar sizes,
        // where it only muddies the 16 px silhouette.
        const bloom = Math.max(0, 1 - Math.hypot(ux - MARK.size, uy - MARK.size) / 15) ** 2 * 0.16;
        if (bloom > 0) blend(bloom);
      }

      rgba[i] = Math.round(r);
      rgba[i + 1] = Math.round(g);
      rgba[i + 2] = Math.round(b);
      rgba[i + 3] = Math.round(alpha * 255);
    }
  }
  return rgba;
}

// --- main -------------------------------------------------------------------

mkdirSync(OUT_DIR, { recursive: true });
for (const [name, size] of OUTPUTS) {
  const file = join(OUT_DIR, name);
  writeFileSync(file, encodePng(size, drawIcon(size)));
  console.log(`wrote ${file}`);
}

const [logoName, logoSize] = LOGO;
const logoFile = join(OUT_DIR, logoName);
writeFileSync(logoFile, `<?xml version="1.0" encoding="UTF-8"?>\n${markSvg({ id: 'ssLogo', size: logoSize })}\n`);
console.log(`wrote ${logoFile}`);
console.log(`Generated ${OUTPUTS.length} icons + ${logoName} in images/`);
