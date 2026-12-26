#!/usr/bin/env node
// Regenerate `ZONE_SIGNATURES` in core/persona.ts from the running tz database,
// and mirror both persona tables into the page-world persona fragment.
//
// The table is committed ON PURPOSE: it is what makes the persona independent of
// the tzdb a browser happens to ship, and it removes 156 Intl.DateTimeFormat
// constructions from the first derivation in every realm (GAP-39). Being
// committed, it can go stale when a tz-database release moves a zone's offsets,
// and that is a reviewed change rather than a test failure - a gate that compared
// the table against the host's formatter would fail on any CI image with an older
// tzdata while the shipped behaviour stayed correct.
//
// Usage:
//   node scripts/regen-zones.ts          # rewrite both copies in place
//   node scripts/regen-zones.ts --check  # verify mirror consistency (CI gate)
//   node scripts/regen-zones.ts --check-tzdb # also compare with host tzdb
//
// The MAIN world cannot import core/persona.ts, so the injector carries a copy
// of LOCALE_ZONES and ZONE_SIGNATURES. Keeping that copy correct by hand is what
// let the two drift (75 locales against 53); both copies are written here, from
// this one source, so a locale or zone edit cannot land on one side only.
//
// The output is the only thing this script writes, and it is deterministic: the
// two sample instants come from core/persona.ts itself.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PERSONA = join(ROOT, 'core/persona.ts');
const INJECTOR = join(ROOT, 'src/page_world/02-persona.ts.part');
const CHECK = process.argv.includes('--check');

const source = readFileSync(PERSONA, 'utf8');

/**
 * Evaluate one source block of core/persona.ts in isolation.
 * @param {string} header - The declaration prefix to find.
 * @param {string} suffix - Trailing expression to append.
 * @returns {*} The value the block evaluates to.
 */
function evaluate (header, suffix) {
  const start = source.indexOf(header);
  if (start === -1) throw new Error('could not find ' + JSON.stringify(header) + ' in core/persona.ts');
  const body = source.slice(start, source.indexOf('};', start) + 1);
  return new Function(body + '\n' + suffix)();
}

const zones = evaluate('const LOCALE_ZONES = {', 'return LOCALE_ZONES;');
// The sample instants are written as `Date.UTC(...)` expressions, so they are
// evaluated rather than parsed: one declaration, one meaning.
const instants = source.match(/const SAMPLE_A_MS = ([^;]+);[\s\S]*?const SAMPLE_B_MS = ([^;]+);/);
if (!instants) throw new Error('could not find SAMPLE_A_MS / SAMPLE_B_MS in core/persona.ts');

/**
 * The offset, in minutes, the tz database gives `zone` at `ms`.
 * @param {string} zone - IANA zone id.
 * @param {number} ms - Epoch milliseconds.
 * @returns {number} Offset east of UTC, in minutes.
 */
function zoneOffsetMinutes (zone, ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(new Date(ms));
  const field: Record<string, any> = {};
  for (const part of parts) if (part.type !== 'literal') field[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(field.year), Number(field.month) - 1, Number(field.day),
    Number(field.hour) % 24, Number(field.minute), Number(field.second)
  );
  return Math.round((asUtc - ms) / 60000);
}

const all = new Set<string>();
for (const locale of Object.keys(zones)) for (const zone of zones[locale]) all.add(zone);
const sorted = Array.from(all).sort();
const a = new Function('return ' + instants[1])();
const b = new Function('return ' + instants[2])();
const next: Record<string, any> = {};
for (const zone of sorted) next[zone] = [zoneOffsetMinutes(zone, a), zoneOffsetMinutes(zone, b)];

const lines = Object.keys(next).map((zone) => "    '" + zone + "': [" + next[zone].join(', ') + ']');
const block = 'const ZONE_SIGNATURES = {\n' + lines.join(',\n') + '\n  };';

const start = source.indexOf('const ZONE_SIGNATURES = {');
const end = source.indexOf('};', start) + 2;
const nextPersona = source.slice(0, start) + block + source.slice(end);

// --- the MAIN-world mirror -------------------------------------------------
// Same two tables, re-indented for the injector's deeper nesting and renamed.
// Everything between the marker line and the matching closing brace is taken
// from the file just written, so the module is the only place an edit is made.

/**
 * Re-indent one source block by two spaces for the injector's nesting.
 *
 * The header line keeps the indentation the injector already uses for it: the
 * two tables sit at different depths in that file, and re-emitting a fixed
 * indent made the mirror non-idempotent - every run rewrote the header and the
 * next run rewrote it back.
 * @param {string} text - The block, starting at `const NAME = {`.
 * @param {string} name - The binding name in the injector.
 * @param {string} headerIndent - Leading whitespace of the injector's own header.
 * @returns {string} The block as the injector should spell it.
 */
function mirror (text, name, headerIndent) {
  const body = text.slice(text.indexOf('{'));
  const lines = body.split('\n');
  const out = [headerIndent + 'const ' + name + ' = {'];
  for (const line of lines.slice(1)) out.push(line.trim() ? '  ' + line : line);
  return out.join('\n');
}

/**
 * Take the block that starts at `header` in core/persona.ts.
 * @param {string} header - The declaration prefix to find.
 * @returns {string} The block, through its closing brace.
 */
function personaBlock (header, personaText = nextPersona) {
  const from = personaText.indexOf(header);
  if (from === -1) throw new Error('could not find ' + JSON.stringify(header) + ' in core/persona.ts');
  const to = personaText.indexOf('\n  };', from) + '\n  };'.length;
  return personaText.slice(from, to);
}

const injector = readFileSync(INJECTOR, 'utf8');
const mirrorSource = CHECK ? source : nextPersona;

/**
 * Replace one injector block with a freshly mirrored one.
 * @param {string} text - The injector source.
 * @param {string} header - The declaration prefix in the injector.
 * @param {string} replacement - The mirrored block.
 * @returns {string} The injector source with that block replaced.
 */
function replaceInjectorBlock (text, header, replacement) {
  const at = text.indexOf(header);
  if (at === -1) throw new Error('could not find ' + JSON.stringify(header) + ' in the injector');
  // Replace from the start of the line, not from the declaration: the mirrored
  // block carries its own indentation, and slicing at the declaration left the
  // original indent in place and doubled it.
  const from = text.lastIndexOf('\n', at) + 1;
  const to = text.indexOf('\n    };', at) + '\n    };'.length;
  return text.slice(0, from) + replacement + text.slice(to);
}

let nextInjector = injector;
for (const [header, name, injectorHeader] of [
  ['const LOCALE_ZONES = {', 'PERSONA_LOCALE_ZONES', 'const PERSONA_LOCALE_ZONES = {'],
  ['const ZONE_SIGNATURES = {', 'PERSONA_ZONE_SIGNATURES', 'const PERSONA_ZONE_SIGNATURES = {']
]) {
  const at = nextInjector.indexOf(injectorHeader);
  if (at === -1) throw new Error('could not find ' + JSON.stringify(injectorHeader) + ' in the injector');
  const headerIndent = nextInjector.slice(nextInjector.lastIndexOf('\n', at) + 1, at);
  nextInjector = replaceInjectorBlock(
    nextInjector, injectorHeader, mirror(personaBlock(header, mirrorSource), name, headerIndent)
  );
}

if (CHECK) {
  // Default --check is deterministic and host-independent: it checks that the
  // MAIN-world mirrors still match the committed core/persona.ts tables. The
  // optional --check-tzdb variant compares the committed table with this
  // host's tz database and is intentionally not a CI gate.
  let failed = false;
  if (nextInjector !== injector) {
    console.error('MAIN-world persona tables differ from core/persona.ts; run pnpm run regen:zones');
    failed = true;
  }
  if (process.argv.includes('--check-tzdb') && nextPersona !== source) {
    const current = source.slice(source.indexOf('const ZONE_SIGNATURES = {'),
      source.indexOf('};', source.indexOf('const ZONE_SIGNATURES = {')) + 2);
    console.error('ZONE_SIGNATURES differs from this host\'s tz database:');
    console.error('--- committed');
    console.error(current);
    console.error('--- regenerated');
    console.error(block);
    failed = true;
  }
  if (failed) process.exit(1);
  console.log('Persona zone tables are up to date.');
  process.exit(0);
}

if (nextPersona !== source) {
  writeFileSync(PERSONA, nextPersona);
  console.log('Rewrote ' + Object.keys(next).length + ' zone signatures in core/persona.ts');
} else {
  console.log('core/persona.ts already matches this host\'s tz database');
}
if (nextInjector !== injector) {
  writeFileSync(INJECTOR, nextInjector);
  console.log('Mirrored both persona tables into the page-world persona fragment');
} else {
  console.log('page-world persona fragment already mirrors core/persona.ts');
}
