// ShapeShift - the one CRC-32 implementation the tooling needs.
//
// PNG chunks (scripts/generate-icons.ts) and the deterministic ZIP writer
// (scripts/lib/zip.ts) both use the same reflected polynomial. They carried
// separate table builders and loops, so a fix to one could miss the other while
// the archive and the icons still looked plausible. The table is lazy because
// only one of the two callers runs in a normal build.

let table: Uint32Array | null = null;

function crc32Table (): Uint32Array {
  if (table) return table;
  table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
}

/**
 * CRC-32 of one buffer, as PNG and ZIP both require.
 * @param {Uint8Array} buf - Entry contents.
 * @returns {number} Unsigned CRC-32.
 */
export function crc32 (buf: Uint8Array): number {
  const lookup = crc32Table();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = lookup[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
