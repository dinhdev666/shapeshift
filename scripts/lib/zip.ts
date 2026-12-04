// ShapeShift - a dependency-free, reproducible ZIP writer.
//
// IP-74: `dist/` was not reproducible. `scripts/build.ts` copies the tree with
// `cpSync`, so every file carries the build clock, and the Web Store upload needs
// a single archive. This module writes that archive with no dependency (the
// extension ships none, and the tooling only has devDependencies): the ZIP is
// STORE-only - no compression - and every entry carries the SAME fixed DOS
// timestamp, so the same `dist/` tree always produces byte-identical bytes.
//
// The layout is the one `unzip`, Windows Explorer and Chrome's own packer all
// read: a local file header per entry, then the central directory, then the
// end-of-central-directory record.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative, sep, dirname } from 'node:path';

// 2020-01-01 00:00:00 in DOS form: bits 15-9 year-1980, 8-5 month, 4-0 day.
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = 0x06054b50;
const VERSION = 20;
// Bit 11: the entry name is UTF-8.
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;

let crcTable = null;

/**
 * The CRC-32 table, built once.
 * @returns {Uint32Array} 256 precomputed values.
 */
function crc32Table () {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  return crcTable;
}

/**
 * CRC-32 of a buffer, as the ZIP specification requires.
 * @param {Buffer} buf - Entry contents.
 * @returns {number} Unsigned CRC-32.
 */
function crc32 (buf) {
  const table = crc32Table();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Every file under `srcDir`, as `/`-separated paths relative to it, sorted.
 *
 * Sorted so the archive does not depend on filesystem enumeration order, and
 * `/`-separated so the same tree produces the same names on Windows.
 * @param {string} srcDir - Directory to walk.
 * @returns {string[]} Relative entry names.
 */
export function zipEntries (srcDir) {
  const out = [];
  const walk = (rel) => {
    const abs = rel === '' ? srcDir : join(srcDir, rel);
    readdirSync(abs, { withFileTypes: true })
      .map((entry) => ({ name: entry.name, dir: entry.isDirectory(), file: entry.isFile() }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .forEach((entry) => {
        const childRel = rel === '' ? entry.name : rel + '/' + entry.name;
        if (entry.dir) walk(childRel);
        else if (entry.file) out.push(childRel);
      });
  };
  walk('');
  return out;
}

/**
 * Build the archive bytes for one directory tree.
 * @param {string} srcDir - Directory to package.
 * @returns {Buffer} The complete `.zip` file.
 */
export function zipBuffer (srcDir) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  let entries = 0;
  zipEntries(srcDir).forEach((rel) => {
    const data = readFileSync(join(srcDir, rel.split('/').join(sep)));
    const name = Buffer.from(rel, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_HEADER, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(METHOD_STORE, 8);
    local.writeUInt16LE(FIXED_DOS_TIME, 10);
    local.writeUInt16LE(FIXED_DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_HEADER, 0);
    central.writeUInt16LE(VERSION, 4);
    central.writeUInt16LE(VERSION, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(METHOD_STORE, 10);
    central.writeUInt16LE(FIXED_DOS_TIME, 12);
    central.writeUInt16LE(FIXED_DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
    entries++;
  });

  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_RECORD, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries, 8);
  end.writeUInt16LE(entries, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat(locals.concat(centrals, [end]));
}

/**
 * Write `srcDir` to `outFile` as a reproducible archive.
 * @param {string} srcDir - Directory to package.
 * @param {string} outFile - Archive path; its parent is created if needed.
 * @returns {{ entries: number, bytes: number, outFile: string }}
 */
export function writeZip (srcDir, outFile) {
  const buf = zipBuffer(srcDir);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, buf);
  return { entries: zipEntries(srcDir).length, bytes: buf.length, outFile: outFile };
}

/**
 * Repo-relative path of a file inside a walked tree, for diagnostics.
 * @param {string} root - Tree the walk started at.
 * @param {string} abs - Absolute file path.
 * @returns {string} `/`-separated relative path.
 */
export function zipRel (root, abs) {
  return relative(root, abs).split(sep).join('/');
}