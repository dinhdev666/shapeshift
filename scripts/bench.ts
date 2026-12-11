// ShapeShift - hot-path benchmark harness.
// Usage: node --import tsx scripts/bench.ts [--runs N]
//
// The P1 3.4 audit found the Canvas and Audio hooks hashing a freshly built
// string per sample: a 1920x1080 getImageData() meant ~2 million concatenations
// plus ~30 million character folds on the main thread. The fix carries an FNV-1a
// prefix state forward with `ssFnvUpdate` and hashes only the varying digits.
//
// GATE-02: the first version of this harness benchmarked its own two local
// copies of the two formulations. It could not fail for the reason it exists -
// reintroducing the per-sample string build inside content/hooks_canvas.js left
// it green, because the "shipped" loop it timed was a second implementation
// living in this file. The harness now EXTRACTS `prefixState` and `pixelNoise`
// from the shipped hook and times that code, with the real core/hash.js
// functions bound. If the extraction stops matching, the harness fails instead
// of silently measuring something else.
//
// IMP-53: three more gaps closed here.
//   * build/ was never checked, so `pnpm run bench` could time a tree compiled
//     before the change under test. The harness now FAILS when build/ is older
//     than any source file (or a file is missing) and names the offenders.
//   * only pixelNoise was covered although the header names three hot paths.
//     `channelPrefix`/`sampleNoise` are now extracted from the shipped
//     content/hooks_audio.js the same way, and the seed derivation bootstrap
//     runs per document is timed and checked for stability.
//   * one noisy sample was compared with the ceiling. Every case is now the
//     MEDIAN of N runs (`--runs`, default 5): a single pass on a shared runner
//     is dominated by whatever else was scheduled, and the first pass also pays
//     the JIT warm-up (measured: 70 ns on the cold pass, 19 ns once warm).
//
// What is asserted:
//   1. build/ is not older than any source file it is compiled from,
//   2. each shipped fast path is a pure function of its index - stable across
//      reads and never zero - and the retired per-sample fallback still answers.
//      BUG-02 made the canvas path select from a 256-entry table through the
//      same `lowbias32` mix the MAIN world uses (and IMP-37 did the equivalent
//      for audio), so the fast path is deliberately NOT the per-sample hash the
//      fallback still runs; the cross-world equality of that selection rule is
//      pinned in scripts/tests/hooks-shapes.ts, where both worlds' code is
//      evaluated, not here, and
//   3. each shipped fast path stays under a per-unit ceiling. A ceiling, not a
//      speedup ratio: `carried <= naive` passes on a loaded CI runner where both
//      loops are equally slow, which is exactly when a regression would land.
//   4. the per-surface seed derivation is stable for one tuple and distinct
//      between two surfaces (P1 2.26's contract).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore as loadCoreFrom } from './lib/load-core.ts';
import { buildInputs, staleBuildFiles as findStaleBuildFiles } from './lib/staleness.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUILD = join(ROOT, 'build');

const USAGE = [
  'Usage: node --import tsx scripts/bench.ts [options]',
  '',
  'Options:',
  '  --runs N   timed runs per case, median reported (default 5, min 3)',
  '  --help     print this message and exit',
  '',
  'The harness times build/, so compile first (`pnpm run compile`): it fails',
  'when build/ is older than any source file.'
].join('\n');

const failures = [];
const fail = (message) => { failures.push(message); console.log('  FAIL ' + message); };
const ok = (message) => { console.log('  ok   ' + message); };
const fmt = (n) => n.toFixed(2);

const argv = process.argv.slice(2);
if (argv.indexOf('--help') !== -1 || argv.indexOf('-h') !== -1) {
  console.log(USAGE);
  process.exit(0);
}

/**
 * Read `--name value` or `--name=value` from the argument list.
 *
 * IP-77: the value was taken unconditionally, so `--runs --verbose` handed
 * `Number('--verbose')` to the run count - NaN, a silent fallback to 5 runs and
 * a `--verbose` that was never seen as a flag. A following token that starts
 * with `--` is a flag, not a value.
 * @param {string} name - Option name, without the leading dashes.
 * @returns {string|undefined} The value, or undefined when the option is absent.
 */
function optionValue (name) {
  const at = argv.indexOf('--' + name);
  if (at !== -1 && argv[at + 1] !== undefined && !argv[at + 1].startsWith('--')) return argv[at + 1];
  const inline = argv.filter((a) => a.indexOf('--' + name + '=') === 0)[0];
  return inline === undefined ? undefined : inline.slice(name.length + 3);
}

// IP-77: an unknown `--*` argument is a typo, and a typo that is ignored reads
// exactly like the option it was meant to be. Fail on it instead.
const KNOWN_ARGS = ['--runs', '--help'];
const unknownArgs = argv.filter((arg) => arg.startsWith('--') &&
  !KNOWN_ARGS.some((known) => arg === known || arg.indexOf(known + '=') === 0));
if (unknownArgs.length > 0) {
  console.error('FAIL - unknown argument' + (unknownArgs.length === 1 ? '' : 's') + ': ' + unknownArgs.join(', '));
  console.error(USAGE);
  process.exit(1);
}

const runsArg = Number(optionValue('runs'));
const RUNS = Number.isFinite(runsArg) && runsArg >= 3 ? Math.trunc(runsArg) : 5;

// IP-58: the walk is shared with scripts/verify.ts (scripts/lib/staleness.ts),
// so the benchmark and the gate cannot disagree about what "stale" means.
const inputs = buildInputs(ROOT);
const stale = findStaleBuildFiles(ROOT, BUILD);
if (stale.length > 0) {
  console.error('FAIL - build/ is older than ' + stale.length + ' of ' + inputs.length + ' source files');
  stale.slice(0, 5).forEach((rel) => console.error('       stale: ' + rel));
  if (stale.length > 5) console.error('       ... and ' + (stale.length - 5) + ' more');
  console.error('       run `pnpm run compile` (or `pnpm run verify`) and try again');
  process.exit(1);
}
ok('build/ is newer than all ' + inputs.length + ' source files');

// Load a core module into a sandbox, the same way scripts/test.ts does.
const loadCore = (relPath, sandbox?) => loadCoreFrom(BUILD, relPath, sandbox);

const hash = loadCore('core/hash.js');
const hashString = hash.ssHashString;
const fnvUpdate = hash.ssFnvUpdate;
const fnvInit = hash.ssFnvInit;
const deriveSurfaceSeed = hash.ssDeriveSurfaceSeed;
const deriveStrongSeed = hash.ssDeriveStrongSeed;

if (typeof hashString !== 'function' || typeof fnvUpdate !== 'function' || typeof fnvInit !== 'function') {
  console.error('FAIL - core/hash.js no longer exports ssHashString / ssFnvUpdate / ssFnvInit');
  process.exit(1);
}
if (typeof deriveSurfaceSeed !== 'function' || typeof deriveStrongSeed !== 'function') {
  console.error('FAIL - core/hash.js no longer exports ssDeriveSurfaceSeed / ssDeriveStrongSeed');
  process.exit(1);
}

/**
 * Cut a balanced `{ ... }` block out of a source file.
 * @param {string} src - File contents.
 * @param {string} marker - Text the block starts with, up to and including the
 *   opening brace (e.g. `function pixelNoise (index) {`).
 * @returns {string|null} The block including its braces, or null when the
 *   marker is absent or the braces do not balance.
 */
function extractBalancedBlock (src, marker) {
  const at = src.indexOf(marker);
  if (at === -1) return null;
  let depth = 0;
  for (let i = at + marker.length - 1; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(at, i + 1);
    }
  }
  return null;
}

const canvasSrc = readFileSync(join(BUILD, 'content/hooks_canvas.js'), 'utf8');
const pixelNoiseBlock = extractBalancedBlock(canvasSrc, 'function pixelNoise (index) {');
// `const prefixState = (function () { ... })();` - the block plus the trailing
// call, so the extracted text is a complete statement.
function extractPrefixState (src) {
  const head = 'const prefixState = (function () {';
  const block = extractBalancedBlock(src, head);
  if (!block) return null;
  const at = src.indexOf(head) + block.length;
  const tail = src.slice(at, at + 8).trim();
  return /^\)\s*\(\s*\)/.test(tail) ? block + ')();' : null;
}
const prefixStateBlock = extractPrefixState(canvasSrc);
// BUG-02: the shipped fast path is a 256-entry table (derived once per install
// from the same `<seed>:` prefix) plus the `lowbias32` slot selection MAIN uses,
// so the constructed function needs both blocks or it is not the shipped code.
const canvasNoiseTableBlock = extractBalancedBlock(canvasSrc, 'const canvasNoiseTable = new Float64Array(256);');
const lowbias32Block = extractBalancedBlock(canvasSrc, 'function lowbias32 (value) {');

if (!pixelNoiseBlock || !prefixStateBlock || !canvasNoiseTableBlock || !lowbias32Block) {
  console.error('FAIL - cannot extract the shipped canvas noise hot path from content/hooks_canvas.js');
  console.error('       expected `const prefixState = (function () {`,');
  console.error('       `const canvasNoiseTable = new Float64Array(256);`,');
  console.error('       `function lowbias32 (value) {` and `function pixelNoise (index) {`');
  process.exit(1);
}
// The extraction has to be the real function, not an unrelated block that
// happened to match: the shipped fast path folds a carried state through the
// per-install `fnvUpdate` (IMP-38 resolved the global once) and the shipped
// fallback still rebuilds the string per sample. Both markers must be present.
if (pixelNoiseBlock.indexOf('canvasNoiseTable[lowbias32(index) & 0xff]') === -1 ||
  pixelNoiseBlock.indexOf("seed + ':'") === -1 ||
  canvasNoiseTableBlock.indexOf('fnvUpdate(prefixState, i') === -1 ||
  lowbias32Block.indexOf('Math.imul') === -1) {
  console.error('FAIL - the extracted pixelNoise() is not the shipped implementation');
  console.error(pixelNoiseBlock.slice(0, 200));
  process.exit(1);
}

// The audio hook carries the same two formulations per CHANNEL, so the prefix is
// built once per channel and cached; the fallback hashes the whole key per sample.
const audioSrc = readFileSync(join(BUILD, 'content/hooks_audio.js'), 'utf8');
const prefixCacheLine = 'const prefixCache = Object.create(null);';
const channelPrefixBlock = extractBalancedBlock(audioSrc, 'function channelPrefix (channel) {');
const sampleNoiseBlock = extractBalancedBlock(audioSrc, 'function sampleNoise (channel, index) {');
// IMP-37: the per-sample hash became a 256-entry table per channel plus one
// integer mix, so the extracted source needs those two blocks and the Map that
// holds them - otherwise the constructed function is not the shipped one.
const noiseTableLine = 'const noiseTables = new Map();';
const channelNoiseTableBlock = extractBalancedBlock(audioSrc, 'function channelNoiseTable (channel, prefix) {');
const tableNoiseBlock = extractBalancedBlock(audioSrc, 'function tableNoise (table, index) {');
if (!channelPrefixBlock || !sampleNoiseBlock || audioSrc.indexOf(prefixCacheLine) === -1 ||
  !channelNoiseTableBlock || !tableNoiseBlock || audioSrc.indexOf(noiseTableLine) === -1) {
  console.error('FAIL - cannot extract the shipped audio noise hot path from content/hooks_audio.js');
  console.error('       expected `const prefixCache = Object.create(null);`,');
  console.error('       `function channelPrefix (channel) {` and `function sampleNoise (channel, index) {`');
  process.exit(1);
}
if (sampleNoiseBlock.indexOf('tableNoise(channelNoiseTable(channel, prefix), index)') === -1 ||
    channelPrefixBlock.indexOf("':audio:ch:'") === -1 ||
    channelPrefixBlock.indexOf('globalThis.ssFnvInit') === -1 ||
    tableNoiseBlock.indexOf('table[x & 0xff]') === -1) {
  console.error('FAIL - the extracted sampleNoise() is not the shipped implementation');
  console.error(sampleNoiseBlock.slice(0, 200));
  process.exit(1);
}

const seed = 0x51ab1e7;
const noiseStrength = 2;
const audioStrength = 1e-7;
// Sample budget: the number of pixels in a 1280x720 read, i.e. the real hot loop
// rather than a token loop that would be dominated by timer noise.
const SAMPLES = 1280 * 720;
// One second of audio at 44.1 kHz - the buffer length the audio fingerprint
// reads use - and both channels are read, so the case walks the same two streams
// a page does. Long enough that a run is not dominated by timer noise (a 16k
// buffer measured 0.7-1.1 ms per run; this one is ~2.5 ms).
const AUDIO_SAMPLES = 44100;
const AUDIO_CHANNELS = 2;
// One per-surface derivation per protected surface, i.e. what bootstrap.js does
// for one document.
const SURFACE_IDS = [
  'canvas', 'webgl', 'audio', 'screen', 'navigator', 'webrtc', 'fonts',
  'timezone', 'sensors', 'touch', 'useragent', 'media', 'geolocation',
  'detection', 'noise'
];
const SEED_CALLS = SURFACE_IDS.length * 8;
// The bootstrap KDF (1000 rounds) runs ONCE per document, so it is reported but
// not gated: a ceiling tight enough to catch a regression there would also fire
// on a loaded runner, and the per-surface case above is the one on a hot path.
const STRONG_SEED_CALLS = 20;
const SALT = '0123456789abcdef0123456789abcdef';
const ORIGIN = 'https://example.com';

/**
 * Build a callable `pixelNoise` from the SHIPPED source.
 * @param {object} globals - Bindings the hook reads off globalThis.
 * @returns {(index: number) => number} The shipped noise function.
 */
function shippedPixelNoise (globals) {
  const source = [
    'const seed = ' + seed + ';',
    'const noiseStrength = ' + noiseStrength + ';',
    'const noise = function () { return 0; };',
    // IMP-38: the hook resolves the global once at install; the extracted
    // function reads that binding, so it has to exist here too.
    'const fnvUpdate = globalThis.ssFnvUpdate;',
    prefixStateBlock,
    canvasNoiseTableBlock,
    lowbias32Block,
    pixelNoiseBlock,
    'return pixelNoise;'
  ].join('\n');
  return new Function('globalThis', 'chrome', source)(globals, undefined);
}

/**
 * Build a callable `sampleNoise` from the SHIPPED source.
 * @param {object} globals - Bindings the hook reads off globalThis.
 * @returns {(channel: number, index: number) => number} The shipped function.
 */
function shippedAudioNoise (globals) {
  const source = [
    'const seed = ' + seed + ';',
    'const strength = ' + audioStrength + ';',
    'const noise = function () { return 0; };',
    prefixCacheLine,
    channelPrefixBlock,
    noiseTableLine,
    channelNoiseTableBlock,
    tableNoiseBlock,
    sampleNoiseBlock,
    'return sampleNoise;'
  ].join('\n');
  return new Function('globalThis', 'chrome', source)(globals, undefined);
}

const fastPath = shippedPixelNoise(hash);
// The same shipped function with the folded-state helpers absent, which is the
// branch it takes when a MAIN-world or older realm has no ssFnvUpdate.
const fallbackPath = shippedPixelNoise({ ssHashString: hashString });
const audioFastPath = shippedAudioNoise(hash);
const audioFallbackPath = shippedAudioNoise({ ssHashString: hashString });

// Guard against a fallback that silently stopped working: it must produce noise.
if (!(Math.abs(fallbackPath(3)) > 0)) fail('the shipped fallback path produced no noise for sample 3');
if (!(Math.abs(audioFallbackPath(0, 3)) > 0)) fail('the shipped audio fallback path produced no noise for sample 3');

/**
 * The median of a list of numbers.
 * @param {number[]} values - Samples.
 * @returns {number} The middle sample, or the mean of the two middle ones.
 */
function median (values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Time one case over RUNS runs and report the median.
 * @param {string} label - Case name.
 * @param {number} units - Units one run covers (samples, calls, ...).
 * @param {() => number} runOnce - One pass; returns its checksum.
 * @returns {{label: string, units: number, samples: number[], ms: number,
 *   perUnitNs: number, checksum: number}} Timing.
 */
function timeCase (label, units, runOnce) {
  runOnce(); // warm-up: the JIT has to see the loop before the clock starts
  const samples = [];
  let checksum = 0;
  for (let r = 0; r < RUNS; r++) {
    const start = process.hrtime.bigint();
    checksum = runOnce();
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  const ms = median(samples);
  return { label, units, samples, ms, perUnitNs: (ms * 1e6) / units, checksum };
}

/**
 * Print one timing row plus the spread the median was taken from.
 * @param {ReturnType<typeof timeCase>} row - A timed case.
 * @param {string} unitLabel - Unit name for the per-unit column.
 * @returns {void}
 */
function reportRow (row, unitLabel) {
  console.log('  ' + row.label.padEnd(26) + fmt(row.ms).padStart(9) + ' ms   ' +
    fmt(row.perUnitNs).padStart(7) + ' ns/' + unitLabel);
  console.log('  ' + 'median of ' + row.samples.length + ' runs'.padEnd(26) +
    fmt(Math.min.apply(null, row.samples)).padStart(9) + ' ms min, ' +
    fmt(Math.max.apply(null, row.samples)).padStart(7) + ' ms max');
}

/**
 * Gate one case against its per-unit ceiling.
 * @param {ReturnType<typeof timeCase>} row - A timed case.
 * @param {number} ceilingNs - Per-unit budget.
 * @param {string} unitLabel - Unit name.
 * @param {string} what - What a breach means.
 * @returns {void}
 */
function gate (row, ceilingNs, unitLabel, what) {
  row.perUnitNs <= ceilingNs
    ? ok('the shipped ' + row.label + ' stays under the ' + ceilingNs +
      ' ns/' + unitLabel + ' ceiling (' + fmt(row.perUnitNs) + ' ns)')
    : fail('the shipped ' + row.label + ' costs ' + fmt(row.perUnitNs) + ' ns/' +
      unitLabel + ', over the ' + ceilingNs + ' ns ceiling - ' + what);
}

// Per-unit budget for the shipped hot paths. Measured on a developer machine:
// ~20 ns/sample for the shipped carried-prefix path and ~62-95 ns/sample for the
// retired per-sample string build, so the two are ~3-4x apart and the ceiling
// sits between them with headroom for a slow shared CI runner (roughly 2.5x
// slower than this machine before the shipped path reaches it). The point of a
// ceiling rather than a ratio: on a loaded runner both loops slow down together,
// so `carried <= naive` keeps passing while a real regression is impossible to
// see.
const PER_SAMPLE_CEILING_NS = 150;
// Per-surface derivation: ~8-10 us/call here (64 KDF rounds over a length-
// prefixed mix). The ceiling is deliberately loose - it catches an accidental
// extra derivation per call, not a scheduling hiccup.
const SURFACE_SEED_CEILING_NS = 60000;

// BUG-02: the fast path is the table + `lowbias32` selection, so it is NOT the
// per-sample hash the no-helper fallback still runs. What the harness can prove
// from the shipped source alone is that the extracted fast path is a pure
// function of the offset - stable across reads and never silent - that it really
// takes the table branch rather than falling through to the hash, and that the
// fallback still answers. The table's agreement with the MAIN world's copy of
// the rule is a cross-world assertion and lives in scripts/tests/hooks-shapes.ts.
const canvasUnstable = [];
const canvasSilent = [];
const canvasFallthrough = [];
for (let i = 0; i < SAMPLES; i += 997) {
  const first = fastPath(i);
  if (first !== fastPath(i)) canvasUnstable.push(String(i));
  if (!(Math.abs(first) > 0)) canvasSilent.push(String(i));
  if (first === fallbackPath(i)) canvasFallthrough.push(String(i));
  if (!(Math.abs(fallbackPath(i)) > 0)) canvasSilent.push('fallback ' + i);
}
canvasUnstable.length === 0 && canvasSilent.length === 0
  ? ok('the shipped pixel noise is stable per offset and non-zero (' +
    Math.ceil(SAMPLES / 997) + ' samples)')
  : fail('the shipped pixel noise is unstable or silent: ' +
    canvasUnstable.slice(0, 3).concat(canvasSilent.slice(0, 3)).join(', '));
// The extraction could silently have produced the fallback instead of the table
// path; over a grid this sparse the two only coincide by chance, so a grid that
// coincides everywhere means the wrong branch was built.
canvasFallthrough.length < Math.ceil(SAMPLES / 997)
  ? ok('the shipped pixel noise takes the table branch, not the fallback hash')
  : fail('the shipped pixel noise never left the fallback hash - the extracted fast path is not the shipped one');

const audioMismatches = [];
for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
  for (let i = 0; i < AUDIO_SAMPLES; i += 13) {
    const fast = audioFastPath(ch, i);
    const slow = audioFallbackPath(ch, i);
    if (fast !== slow) audioMismatches.push(ch + ':' + i + ' ' + fast + ' !== ' + slow);
  }
}
// IMP-37: the audio fast path derives 256 points from the channel prefix once
// and picks a slot with a fixed integer mix, so it is NOT the per-sample hash
// the no-helper fallback still uses (the canvas table took the same trade, and
// both worlds run the table). What must hold is that the fast path is a pure
// function of (channel, index) - stable across reads, never zero - and that the
// fallback still answers at all.
const audioUnstable = [];
const audioSilent = [];
for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
  for (let i = 0; i < AUDIO_SAMPLES; i += 13) {
    const first = audioFastPath(ch, i);
    if (first === audioFallbackPath(ch, i)) audioMismatches.push(ch + ':' + i);
    if (first !== audioFastPath(ch, i)) audioUnstable.push(ch + ':' + i);
    if (!(Math.abs(first) > 0)) audioSilent.push(ch + ':' + i);
    if (!(Math.abs(audioFallbackPath(ch, i)) > 0)) audioSilent.push('fallback ' + ch + ':' + i);
  }
}
audioUnstable.length === 0 && audioSilent.length === 0
  ? ok('the shipped audio noise is stable per (channel, index) and non-zero (' +
    AUDIO_CHANNELS * Math.ceil(AUDIO_SAMPLES / 13) + ' samples)')
  : fail('the shipped audio noise is unstable or silent: ' +
    audioUnstable.slice(0, 3).concat(audioSilent.slice(0, 3)).join(', '));

// P1 2.26: one surface's seed must not depend on another, and one tuple must
// not move between calls - both are cheap to check and expensive to lose.
const seedA = deriveSurfaceSeed(SALT, ORIGIN, 'canvas');
const seedB = deriveSurfaceSeed(SALT, ORIGIN, 'canvas');
const seedC = deriveSurfaceSeed(SALT, ORIGIN, 'webgl');
seedA === seedB
  ? ok('the per-surface seed is stable for one (salt, origin, surface)')
  : fail('the per-surface seed moved between two calls: ' + seedA + ' !== ' + seedB);
seedA !== seedC
  ? ok('two surfaces derive two different seeds from one identity')
  : fail('canvas and webgl share one seed (' + seedA + ') - the streams are coupled again');

const canvasRow = timeCase('pixel noise', SAMPLES, () => {
  let checksum = 0;
  for (let i = 0; i < SAMPLES; i++) checksum += fastPath(i);
  return checksum;
});
const canvasFallbackRow = timeCase('pixel noise (fallback)', SAMPLES, () => {
  let checksum = 0;
  for (let i = 0; i < SAMPLES; i++) checksum += fallbackPath(i);
  return checksum;
});
const audioRow = timeCase('audio noise', AUDIO_SAMPLES * AUDIO_CHANNELS, () => {
  let checksum = 0;
  for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
    for (let i = 0; i < AUDIO_SAMPLES; i++) checksum += audioFastPath(ch, i);
  }
  return checksum;
});
const audioFallbackRow = timeCase('audio noise (fallback)', AUDIO_SAMPLES * AUDIO_CHANNELS, () => {
  let checksum = 0;
  for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
    for (let i = 0; i < AUDIO_SAMPLES; i++) checksum += audioFallbackPath(ch, i);
  }
  return checksum;
});
const surfaceSeedRow = timeCase('surface seed', SEED_CALLS, () => {
  let checksum = 0;
  for (let i = 0; i < SEED_CALLS; i++) {
    checksum += deriveSurfaceSeed(SALT, ORIGIN, SURFACE_IDS[i % SURFACE_IDS.length]);
  }
  return checksum;
});
const strongSeedRow = timeCase('bootstrap KDF (1000)', STRONG_SEED_CALLS, () => {
  let checksum = 0;
  for (let i = 0; i < STRONG_SEED_CALLS; i++) checksum += deriveStrongSeed(SALT, ORIGIN, 1000);
  return checksum;
});

console.log('');
console.log('content/hooks_canvas.js pixel noise (' + SAMPLES.toLocaleString('en-US') + ' samples)');
reportRow(canvasRow, 'sample');
reportRow(canvasFallbackRow, 'sample');
console.log('  speedup: ' + fmt(canvasFallbackRow.ms / canvasRow.ms) +
  'x (informational; the gate below is the ceiling)');
gate(canvasRow, PER_SAMPLE_CEILING_NS, 'sample',
  'a per-sample string build is probably back');

console.log('');
console.log('content/hooks_audio.js channel noise (' +
  (AUDIO_SAMPLES * AUDIO_CHANNELS).toLocaleString('en-US') + ' samples)');
reportRow(audioRow, 'sample');
reportRow(audioFallbackRow, 'sample');
console.log('  speedup: ' + fmt(audioFallbackRow.ms / audioRow.ms) +
  'x (informational; the gate below is the ceiling)');
gate(audioRow, PER_SAMPLE_CEILING_NS, 'sample',
  'a per-sample string build is probably back');

console.log('');
console.log('core/hash.js seed derivation (' + SEED_CALLS + ' per-surface calls)');
reportRow(surfaceSeedRow, 'call');
gate(surfaceSeedRow, SURFACE_SEED_CEILING_NS, 'call',
  'one call is deriving more than it should');
reportRow(strongSeedRow, 'call');
console.log('  the 1000-round bootstrap KDF is reported, not gated: it runs once per document');

console.log('');
console.log((failures.length === 0 ? 'PASS' : 'FAIL') + ' - benchmark completed');
process.exit(failures.length === 0 ? 0 : 1);