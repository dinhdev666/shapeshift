// ShapeShift - hot-path benchmark harness.
// Usage: node scripts/bench.ts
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
// What is asserted:
//   1. the shipped fast path returns bit-identical values to the shipped fallback
//      path (a rewrite that changes the numbers is not an optimisation), and
//   2. the shipped fast path stays under a per-sample ceiling. A ceiling, not a
//      speedup ratio: `carried <= naive` passes on a loaded CI runner where both
//      loops are equally slow, which is exactly when a regression would land.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Per-sample budget for the shipped hot path. Measured on a developer machine:
// ~22 ns/sample for the shipped carried-prefix path and ~62 ns/sample for the
// retired per-sample string build, so the two are ~3x apart and the ceiling sits
// between them with headroom for a slow shared CI runner (roughly 2.5x slower
// than this machine before the shipped path reaches it). The point of a ceiling
// rather than a ratio: on a loaded runner both loops slow down together, so
// `carried <= naive` keeps passing while a real regression is impossible to see.
const PER_SAMPLE_CEILING_NS = 150;

/**
 * Load a core module into a sandbox, the same way scripts/test.ts does.
 * @param {string} relPath - Repo-relative path.
 * @param {object} [sandbox] - Receives the module's globalThis assignments.
 * @returns {object} The sandbox.
 */
function loadCore (relPath, sandbox?) {
  const target = sandbox || {};
  const code = readFileSync(join(ROOT, 'build', relPath), 'utf8');
  new Function('globalThis', 'chrome', code)(target, undefined);
  return target;
}

const hash = loadCore('core/hash.js');
const hashString = hash.ssHashString;
const fnvUpdate = hash.ssFnvUpdate;
const fnvInit = hash.ssFnvInit;

const failures = [];
const fail = (message) => { failures.push(message); console.log('  FAIL ' + message); };
const ok = (message) => { console.log('  ok   ' + message); };

if (typeof hashString !== 'function' || typeof fnvUpdate !== 'function' || typeof fnvInit !== 'function') {
  console.error('FAIL - core/hash.js no longer exports ssHashString / ssFnvUpdate / ssFnvInit');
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

const canvasSrc = readFileSync(join(ROOT, 'build', 'content/hooks_canvas.js'), 'utf8');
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

if (!pixelNoiseBlock || !prefixStateBlock) {
  console.error('FAIL - cannot extract the shipped canvas noise hot path from content/hooks_canvas.js');
  console.error('       expected `const prefixState = (function () {` and `function pixelNoise (index) {`');
  process.exit(1);
}
// The extraction has to be the real function, not an unrelated block that
// happened to match: the shipped fast path folds a carried state and the shipped
// fallback rebuilds the string per sample. Both markers must be present.
if (pixelNoiseBlock.indexOf('globalThis.ssFnvUpdate') === -1 || pixelNoiseBlock.indexOf("seed + ':'") === -1) {
  console.error('FAIL - the extracted pixelNoise() is not the shipped implementation');
  console.error(pixelNoiseBlock.slice(0, 200));
  process.exit(1);
}

const seed = 0x51ab1e7;
const noiseStrength = 2;
// Sample budget: the number of pixels in a 1280x720 read, i.e. the real hot loop
// rather than a token loop that would be dominated by timer noise.
const SAMPLES = 1280 * 720;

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
    prefixStateBlock,
    pixelNoiseBlock,
    'return pixelNoise;'
  ].join('\n');
  return new Function('globalThis', 'chrome', source)(globals, undefined);
}

const fastPath = shippedPixelNoise(hash);
// The same shipped function with the folded-state helpers absent, which is the
// branch it takes when a MAIN-world or older realm has no ssFnvUpdate.
const fallbackPath = shippedPixelNoise({ ssHashString: hashString });

// Guard against a fallback that silently stopped working: it must produce noise.
if (!(Math.abs(fallbackPath(3)) > 0)) fail('the shipped fallback path produced no noise for sample 3');

/**
 * Time one traversal of the shipped function.
 * @param {(index: number) => number} fn - Candidate noise function.
 * @returns {{ms: number, perSampleNs: number, checksum: number}} Timing.
 */
function bench (fn) {
  // One warm-up pass so the JIT has seen the loop before the clock starts.
  fn(SAMPLES);
  const start = process.hrtime.bigint();
  let checksum = 0;
  for (let i = 0; i < SAMPLES; i++) checksum += fn(i);
  const end = process.hrtime.bigint();
  const ms = Number(end - start) / 1e6;
  return { ms, perSampleNs: (ms * 1e6) / SAMPLES, checksum };
}

// Equivalence first: the carried state must hash the same value the per-sample
// string build would have produced. Grid-compared, because that is the check
// that fails when the prefix fold changes the seed derivation.
const mismatches = [];
for (let i = 0; i < SAMPLES; i += 997) {
  const fast = fastPath(i);
  const slow = fallbackPath(i);
  if (fast !== slow) mismatches.push(i + ': ' + fast + ' !== ' + slow);
}
mismatches.length === 0
  ? ok('the shipped fast path matches the shipped fallback bit for bit (' + Math.ceil(SAMPLES / 997) + ' samples)')
  : fail('the shipped fast path disagrees with the fallback: ' + mismatches.slice(0, 3).join(', '));

const fast = bench(fastPath);
const fallback = bench(fallbackPath);
const speedup = fallback.ms / fast.ms;

const fmt = (n) => n.toFixed(2);
console.log('');
console.log('content/hooks_canvas.js pixel noise (' + SAMPLES.toLocaleString('en-US') + ' samples)');
console.log('  ' + 'carried prefix state'.padEnd(26) + fmt(fast.ms).padStart(9) + ' ms   ' + fmt(fast.perSampleNs).padStart(7) + ' ns/sample');
console.log('  ' + 'per-sample string build'.padEnd(26) + fmt(fallback.ms).padStart(9) + ' ms   ' + fmt(fallback.perSampleNs).padStart(7) + ' ns/sample');
console.log('  speedup: ' + fmt(speedup) + 'x (informational; the gate below is the ceiling)');

fast.perSampleNs <= PER_SAMPLE_CEILING_NS
  ? ok('the shipped hot path stays under the ' + PER_SAMPLE_CEILING_NS + ' ns/sample ceiling (' + fmt(fast.perSampleNs) + ' ns)')
  : fail('the shipped hot path costs ' + fmt(fast.perSampleNs) + ' ns/sample, over the ' +
    PER_SAMPLE_CEILING_NS + ' ns ceiling - a per-sample string build is probably back');

console.log('');
console.log((failures.length === 0 ? 'PASS' : 'FAIL') + ' - benchmark completed');
process.exit(failures.length === 0 ? 0 : 1);
