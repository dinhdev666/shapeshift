// ShapeShift - the single source of truth for the brand mark.
//
// Enterprise monogram: a solid cobalt rounded tile carrying a single stroked S.
// The S is drawn as two bays shifted in opposite directions, so the letter
// itself is the "shift". Flat colour only - no gradients - so the mark stays
// crisp at 16 px and reads as software, not as neon art.
//
// Change a number here, run `pnpm run icons`, and `pnpm run verify` proves the
// inline copies in popup/options still match.

const round = (value) => String(Number(value.toFixed(3)));

export const MARK = Object.freeze({
  viewBox: 32,
  tile: Object.freeze({ size: 32, radius: 9, color: '#1d4ed8' }),
  glyph: Object.freeze({
    path: 'M21.6 8.4H13.8a3.9 3.9 0 0 0 0 7.8h4.4a3.9 3.9 0 0 1 0 7.8h-7.8',
    stroke: 3.6,
    color: '#ffffff'
  })
});

// The exact fragments the inline HTML copies have to carry. Exported so
// scripts/verify.ts can compare against the spec instead of maintaining a
// second, hand-edited copy of the same numbers.
export function markParts () {
  return {
    tile: `x="0" y="0" width="${MARK.tile.size}" height="${MARK.tile.size}" rx="${MARK.tile.radius}"`,
    glyph: `d="${MARK.glyph.path}"`,
    stroke: `stroke-width="${round(MARK.glyph.stroke)}"`
  };
}

// The mark as an inline SVG string. Flat fills keep every copy identical.
export function markSvg ({ id, size }) {
  const parts = markParts();
  const name = id ? ` id="${id}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${size}" height="${size}" fill="none"${name}>` +
    `<rect ${parts.tile} fill="${MARK.tile.color}"/>` +
    `<path ${parts.glyph} stroke="${MARK.glyph.color}" ${parts.stroke} stroke-linecap="round" stroke-linejoin="round"/>` +
    '</svg>';
}

// Sample the S path into a polyline for the icon rasteriser. The glyph is three
// straights and two half circles; keeping the construction here means the PNG
// and the SVG can never disagree about the curve.
export function glyphPolyline () {
  const points: Array<[number, number]> = [];
  const push = (x, y) => points.push([x, y]);
  push(21.6, 8.4);
  push(13.8, 8.4);
  for (let a = -90; a >= -270; a -= 6) {
    const rad = (a * Math.PI) / 180;
    push(13.8 + 3.9 * Math.cos(rad), 12.3 + 3.9 * Math.sin(rad));
  }
  push(18.2, 16.2);
  for (let a = -90; a <= 90; a += 6) {
    const rad = (a * Math.PI) / 180;
    push(18.2 + 3.9 * Math.cos(rad), 20.1 + 3.9 * Math.sin(rad));
  }
  push(10.4, 24);
  return points;
}
