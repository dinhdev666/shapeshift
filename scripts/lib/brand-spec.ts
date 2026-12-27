// ShapeShift - the single source of truth for the brand mark.
//
// The mark is an offset prism: two rounded glass panes rotated 45 degrees and
// displaced along the diagonal. The upper-left pane is an open frame with a
// faint fill, the lower-right pane is a solid frosted fill, and a bright core
// sits where they overlap. It reads as one diamond shifting into the next along
// a diagonal - the "shift" - and as two layers of glass, which is the product's
// visual language. Simple enough that the 16 px toolbar icon keeps a clean
// silhouette.
//
//   pane   rounded square rotated 45 degrees, centred on the diagonal
//   core   solid circle at the overlap
//   aurora teal -> cyan-blue -> violet, the ramp that paints --edge, the rings
//          and the switch tracks
//
// Change a number here, run `pnpm run icons`, and `pnpm run verify` proves the
// inline copies in popup/options still match.

const round = (value) => String(Number(value.toFixed(3)));

export const MARK = Object.freeze({
  viewBox: 32,
  size: 16, // centre of the design space
  pane: Object.freeze({ half: 7, radius: 4, rotation: 45, offset: 3.2 }),
  core: Object.freeze({ r: 1.9 }),
  stroke: 1.7,
  backFill: 0.26,
  frontFill: 0.78,
  // Corner radius of the obsidian tile as a fraction of its edge.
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
  const pane = MARK.pane;
  const back = MARK.size - pane.offset;
  const front = MARK.size + pane.offset;
  const half = pane.half;
  const edge = pane.half * 2;
  return {
    backTransform: `translate(${round(back)} ${round(back)}) rotate(${pane.rotation})`,
    frontTransform: `translate(${round(front)} ${round(front)}) rotate(${pane.rotation})`,
    rect: `x="${round(-half)}" y="${round(-half)}" width="${round(edge)}" height="${round(edge)}" rx="${round(pane.radius)}"`,
    circle: `cx="${MARK.size}" cy="${MARK.size}" r="${round(MARK.core.r)}"`
  };
}

function markGradient (id) {
  return `<linearGradient id="${id}" x1="4" y1="4" x2="28" y2="28" gradientUnits="userSpaceOnUse">${stops()}</linearGradient>`;
}

// The mark as an inline SVG string. `id` namespaces the gradient so several
// copies can share one document without stealing each other's paint server.
export function markSvg ({ id, size }) {
  const parts = markParts();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${size}" height="${size}" fill="none">` +
    `<defs>${markGradient(id)}</defs>` +
    `<g transform="${parts.backTransform}">` +
    `<rect ${parts.rect} fill="url(#${id})" fill-opacity="${MARK.backFill}" stroke="url(#${id})" stroke-width="${round(MARK.stroke)}"/>` +
    '</g>' +
    `<g transform="${parts.frontTransform}">` +
    `<rect ${parts.rect} fill="url(#${id})" fill-opacity="${MARK.frontFill}"/>` +
    '</g>' +
    `<circle ${parts.circle} fill="url(#${id})"/>` +
    '</svg>';
}
