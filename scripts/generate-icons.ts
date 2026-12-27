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
import { MARK, markParts, markSvg, glyphPolyline } from './lib/brand-spec.ts';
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

// Signed distance to a rounded rectangle centred on the origin.
function roundRectSdf (px, py, hw, hh, r) {
  const dx = Math.abs(px) - (hw - r);
  const dy = Math.abs(py) - (hh - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

function coverage (sdf) {
  return Math.max(0, Math.min(1, 0.5 - sdf));
}

function distanceToSegment (px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function hex (value) {
  const clean = value.replace('#', '');
  return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)];
}

function drawIcon (size) {
  const rgba = Buffer.alloc(size * size * 4);
  const unit = size / MARK.viewBox;
  const half = size / 2;
  const tileR = (MARK.tile.radius / MARK.viewBox) * size;
  const [tr, tg, tb] = hex(MARK.tile.color);
  const [gr, gg, gb] = hex(MARK.glyph.color);
  const strokeHalf = (MARK.glyph.stroke / 2) * unit;
  const polyline = glyphPolyline();

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const px = x + 0.5;
      const py = y + 0.5;
      const tile = roundRectSdf(px - half, py - half, half, half, tileR);
      const alpha = coverage(tile);
      if (alpha <= 0) continue;

      // Distance from the pixel to the stroked S centreline.
      const ux = px / unit;
      const uy = py / unit;
      let dist = Infinity;
      for (let k = 0; k < polyline.length - 1; k++) {
        const d = distanceToSegment(ux, uy, polyline[k][0], polyline[k][1], polyline[k + 1][0], polyline[k + 1][1]);
        if (d < dist) dist = d;
      }
      const glyph = coverage(dist * unit - strokeHalf);
      rgba[i] = Math.round(tr + (gr - tr) * glyph);
      rgba[i + 1] = Math.round(tg + (gg - tg) * glyph);
      rgba[i + 2] = Math.round(tb + (gb - tb) * glyph);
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

// Horizontal lockup for documentation and store listings. It is built from the
// same MARK constants so the monogram, tile radius and glyph stroke cannot
// drift from the toolbar icon.
const lockupFile = join(OUT_DIR, 'logo-lockup.svg');
const lockup = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 448 128" width="448" height="128" fill="none" role="img" aria-labelledby="ssLockupTitle">
  <title id="ssLockupTitle">ShapeShift</title>
  <g transform="translate(12 12) scale(3.25)">
    <rect ${markParts().tile} fill="${MARK.tile.color}"/>
    <path ${markParts().glyph} stroke="${MARK.glyph.color}" ${markParts().stroke} stroke-linecap="round" stroke-linejoin="round"/>
  </g>
  <text x="140" y="70" font-family="Inter, Segoe UI, -apple-system, BlinkMacSystemFont, Helvetica Neue, Arial, sans-serif" font-size="42" font-weight="700" letter-spacing="-1.2" fill="#0f172a">ShapeShift</text>
  <text x="142" y="97" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="12" font-weight="600" letter-spacing="2.4" fill="#475569">FINGERPRINT SHAPING</text>
</svg>
`;
writeFileSync(lockupFile, lockup);
console.log(`wrote ${lockupFile}`);
console.log(`Generated ${OUTPUTS.length} icons + ${logoName} + logo-lockup.svg in images/`);
