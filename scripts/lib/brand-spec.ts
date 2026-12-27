// ShapeShift - the single source of truth for the brand mark.
//
// The mark is a prism aperture: a rounded diamond frame catching light, a
// smaller solid prism inside it and a bright core at the centre. Three nested
// shapes read as one surface caught mid-shift - the frame is the shape before,
// the prism is the shape now, the core is where it is going. The geometry is
// deliberately simple so the 16 px toolbar icon keeps a clean silhouette.
//
//   frame  rounded square rotated 45 degrees, drawn as an aurora outline
//   prism  smaller solid rounded diamond inside the frame
//   core   solid circle at the centre
//   aurora teal -> cyan-blue -> violet, the ramp that paints --edge, the rings
//          and the switch tracks
//
// Change a number here, run `pnpm run icons`, and `pnpm run verify` proves the
// inline copies in popup/options still match.

const round = (value) => String(Number(value.toFixed(3)));

export const MARK = Object.freeze({
  viewBox: 32,
  size: 16, // centre of the design space
  square: Object.freeze({ half: 9.4, radius: 5.4, rotation: 45 }),
  prism: Object.freeze({ half: 4.4, radius: 2.2, rotation: 45 }),
  core: Object.freeze({ r: 1.7 }),
  stroke: 1.8,
  // Corner radius of the obsidian tile as a fraction of its edge. The UI tiles
  // use the same ratio (.brand-mark 10/31, .mark 13/42).
  tileRadiusRatio: 0.32
});

export const AURORA = Object.freeze([
  Object.freeze({ offset: '0', color: '#5eead4' }),
  Object.freeze({ offset: '.52', color: '#60a5fa' }),
  Object.freeze({ offset: '1', color: '#a78bfa' })
]);

function stops () {
  return AURORA.map((stop) => `<stop offset="${stop.offset}" stop-color="${stop.color}"/>`).join('');
}

// The exact fragments the inline HTML copies have to carry. Exported so
// scripts/verify.ts can compare against the spec instead of maintaining a
// second, hand-edited copy of the same numbers.
export function markParts () {
  const s = MARK.square;
  const offset = MARK.size - s.half;
  const edge = s.half * 2;
  const p = MARK.prism;
  const prismOffset = MARK.size - p.half;
  const prismEdge = p.half * 2;
  return {
    transform: `rotate(${s.rotation} ${MARK.size} ${MARK.size})`,
    rect: `x="${round(offset)}" y="${round(offset)}" width="${round(edge)}" height="${round(edge)}" rx="${round(s.radius)}"`,
    prismTransform: `rotate(${p.rotation} ${MARK.size} ${MARK.size})`,
    prismRect: `x="${round(prismOffset)}" y="${round(prismOffset)}" width="${round(prismEdge)}" height="${round(prismEdge)}" rx="${round(p.radius)}"`,
    circle: `cx="${MARK.size}" cy="${MARK.size}" r="${round(MARK.core.r)}"`
  };
}

// 45 degrees across the glyph's own bounding box.
function markGradient (id) {
  return `<linearGradient id="${id}" x1="4" y1="4" x2="28" y2="28" gradientUnits="userSpaceOnUse">${stops()}</linearGradient>`;
}

// The mark as an inline SVG string. `id` namespaces the gradient so several
// copies can share one document without stealing each other's paint server.
export function markSvg ({ id, size }) {
  const parts = markParts();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${size}" height="${size}" fill="none">` +
    `<defs>${markGradient(id)}</defs>` +
    `<g transform="${parts.transform}">` +
    `<rect ${parts.rect} stroke="url(#${id})" stroke-width="${round(MARK.stroke)}"/>` +
    '</g>' +
    `<g transform="${parts.prismTransform}">` +
    `<rect ${parts.prismRect} fill="url(#${id})" fill-opacity=".82"/>` +
    '</g>' +
    `<circle ${parts.circle} fill="url(#${id})"/>` +
    '</svg>';
}
