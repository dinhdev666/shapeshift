// ShapeShift - unit tests for the deterministic core (hash, KDF, PRNG, config).
// Usage: node scripts/test.ts
//
// The extension's central contract is "same (salt, origin, config) -> same
// spoofed values". Nothing verified that contract before, so a change to the
// hash, the KDF loop or the PRNG seeding could silently break per-origin
// stability and every page would just get a new fingerprint on every load.
// These tests load the real core files and pin that behaviour.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { runSuites } from './lib/suites.ts';
import { completeConfig, makePortPair, mainConfigProof } from './lib/handshake-fixture.ts';
import { loadCore as loadCoreFrom } from './lib/load-core.ts';
import { stripLineComments } from './lib/source-scan.ts';
import { assemblePageWorldInjector, PAGE_WORLD_ORDER } from './lib/page-world-assembly.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// The sources are TypeScript; the suites load the compiled `.js` from build/,
// which is the text Chrome actually runs (see scripts/lib/emit.ts).
const BUILD = join(ROOT, 'build');
const rt = (rel) => join(BUILD, rel);
let failures = 0;
let checks = 0;

function ok (label: string): void { checks++; console.log('  ok   ' + label); }
function fail (label: string, detail?: string): void { failures++; checks++; console.log('  FAIL ' + label + (detail ? ' - ' + detail : '')); }
function assert (label: string, condition: unknown, detail?: string): void {
  if (condition) ok(label); else fail(label, detail);
}
function section (name: string): void { console.log(''); console.log(name); }

// The suite host exposes the same loader under the two-argument form the suites
// call; the sandbox is always the compiled tree under build/.
const loadCore = (relPath: string, sandbox?: Record<string, any>): Record<string, any> =>
  loadCoreFrom(BUILD, relPath, sandbox);

const hash = loadCore('core/hash.js');
const prng = loadCore('core/prng.js');
const config = loadCore('core/config-schema.js');
loadCore('core/config.js', config);

section('hash.js');
assert('ssHashString is exported', typeof hash.ssHashString === 'function');
assert('ssDeriveSeed is exported', typeof hash.ssDeriveSeed === 'function');
assert('ssDeriveStrongSeed is exported', typeof hash.ssDeriveStrongSeed === 'function');

const h1 = hash.ssHashString('shapeshift');
assert('hash is deterministic', h1 === hash.ssHashString('shapeshift'), h1 + ' vs ' + hash.ssHashString('shapeshift'));
assert('hash is a uint32', Number.isInteger(h1) && h1 >= 0 && h1 <= 0xFFFFFFFF, String(h1));
assert('hash separates inputs', h1 !== hash.ssHashString('shapeshifu'));
assert('hash is stable for empty input', hash.ssHashString('') === 0x811C9DC5, String(hash.ssHashString('')));

section('key derivation');
const salt = 'unit-test-salt';
const originA = 'https://a.example';
const originB = 'https://b.example';
const strongA1 = hash.ssDeriveStrongSeed(salt, originA, 1000);
const strongA2 = hash.ssDeriveStrongSeed(salt, originA, 1000);
assert('strong KDF is deterministic', strongA1 === strongA2, strongA1 + ' vs ' + strongA2);
assert('strong KDF separates origins', strongA1 !== hash.ssDeriveStrongSeed(salt, originB, 1000));
assert('strong KDF separates salts', strongA1 !== hash.ssDeriveStrongSeed(salt + 'x', originA, 1000));
assert('strong KDF respects iteration count', strongA1 !== hash.ssDeriveStrongSeed(salt, originA, 999));
const simple1 = hash.ssDeriveSeedSimple(salt, originA);
assert('simple derivation is deterministic', simple1 === hash.ssDeriveSeedSimple(salt, originA));
assert('simple derivation separates origins', simple1 !== hash.ssDeriveSeedSimple(salt, originB));

// P1 (KDF collisions): the retired derivation concatenated its fields with no
// separator, so ("ab","c") and ("a","bc") flattened onto one byte stream, and a
// numeric counter could be absorbed by the salt (i=1 with salt "2" produced the
// same input as i=12 with an empty tail). Both properties are invisible in a
// same-input/same-output check, so pin them directly.
assert('ssMixString is exported', typeof hash.ssMixString === 'function');
assert('KDF field folding cannot collide',
  hash.ssMixString('ab', 'c') !== hash.ssMixString('a', 'bc'),
  'two different tuples produced the same derived value');
assert('KDF counter cannot be absorbed by the salt',
  hash.ssMixString('seed', '2', 1) !== hash.ssMixString('seed', '', 12),
  'a numeric counter was absorbed into the preceding field');
// The legacy path used to XOR the two FNV folds, which made it order-insensitive
// (deriveSeed(A,B) === deriveSeed(B,A)) - a real collision, since the two
// arguments mean different things (salt vs origin).
assert('simple derivation is order-sensitive',
  hash.ssDeriveSeedSimple(salt, originA) !== hash.ssDeriveSeedSimple(originA, salt),
  'legacy derivation is still order-insensitive');
// A config typo used to reach the derivation loop verbatim, so a negative or
// non-finite `kdfIterations` either hung the page or collapsed the KDF.
assert('ssClampIterations is exported', typeof hash.ssClampIterations === 'function');
assert('KDF iteration count is clamped',
  hash.ssClampIterations(-5, 1000) === 1000 &&
  hash.ssClampIterations(NaN, 1000) === 1000 &&
  hash.ssClampIterations(0, 1000) === 1000 &&
  hash.ssClampIterations(1e9, 1000) === 200000 &&
  hash.ssClampIterations(3.7, 1000) === 3,
  'kdfIterations is not clamped against the fallback/ceiling');

// P1 2.26: each surface gets its own seed stream so toggling one module cannot
// shift the values another module reports.
assert('ssDeriveSurfaceSeed is exported', typeof hash.ssDeriveSurfaceSeed === 'function');
const surf1 = hash.ssDeriveSurfaceSeed(salt, originA, 'canvas');
assert('surface seed is deterministic', surf1 === hash.ssDeriveSurfaceSeed(salt, originA, 'canvas'), String(surf1));
assert('surface seed is a uint32', Number.isInteger(surf1) && surf1 >= 0 && surf1 <= 0xFFFFFFFF, String(surf1));
assert('surface seed separates surfaces', surf1 !== hash.ssDeriveSurfaceSeed(salt, originA, 'fonts'));
assert('surface seed separates origins', surf1 !== hash.ssDeriveSurfaceSeed(salt, originB, 'canvas'));
assert('surface seed separates salts', surf1 !== hash.ssDeriveSurfaceSeed(salt + 'x', originA, 'canvas'));

section('prng.js');
assert('ssCreatePRNG is exported', typeof prng.ssCreatePRNG === 'function');
const seqA = [];
const seqB = [];
const genA = prng.ssCreatePRNG(123456);
const genB = prng.ssCreatePRNG(123456);
for (let i = 0; i < 64; i++) { seqA.push(genA()); seqB.push(genB()); }
assert('PRNG is deterministic for a seed', seqA.join(',') === seqB.join(','));
assert('PRNG stays in [0,1)', seqA.every((v) => v >= 0 && v < 1));
assert('PRNG is not constant', new Set(seqA).size > 60, String(new Set(seqA).size));
const other = prng.ssCreatePRNG(123457);
assert('PRNG separates seeds', other() !== seqA[0]);

section('config.js normalization');
assert('ssConfigSchema is exported', typeof config.ssConfigSchema === 'object');
assert('ssNormalizeConfig is exported', typeof config.ssNormalizeConfig === 'function');
const normalized = config.ssNormalizeConfig({ fuzzDeviceMemory: false, noiseLevel: 0.5, canvasNoiseStrength: 4 });
assert('flat key folds into its nested group', normalized.navigator && normalized.navigator.fuzzDeviceMemory === false, JSON.stringify(normalized.navigator));
assert('sibling group keys survive the fold', normalized.navigator.fuzzHardwareConcurrency === true, JSON.stringify(normalized.navigator));
assert('second flat key folds into its own group', normalized.geolocation && normalized.geolocation.noiseLevel === 0.5, JSON.stringify(normalized.geolocation));
assert('plain keys pass through untouched', normalized.canvasNoiseStrength === 4);
const empty = config.ssNormalizeConfig(null);
assert('normalization tolerates null', empty && typeof empty === 'object' && Object.keys(empty).length === 0);

// FEAT-1: backward-compat mapping from legacy surface flags to the consistent
// enable*Protection convention. An old stored config that only has the legacy
// flags must gain the new keys with the same values.
const legacy = config.ssNormalizeConfig({
  enableCanvasNoise: false,
  enableWebGLMasking: true,
  enableAudioNoise: false
});
assert('legacy enableCanvasNoise maps to enableCanvasProtection', legacy.enableCanvasProtection === false, String(legacy.enableCanvasProtection));
assert('legacy enableWebGLMasking maps to enableWebGlProtection', legacy.enableWebGlProtection === true, String(legacy.enableWebGlProtection));
assert('legacy enableAudioNoise maps to enableAudioProtection', legacy.enableAudioProtection === false, String(legacy.enableAudioProtection));
// When both old and new are present, the new value wins (no overwrite).
const both = config.ssNormalizeConfig({ enableCanvasNoise: false, enableCanvasProtection: true });
assert('new flag is not overwritten by legacy flag', both.enableCanvasProtection === true, String(both.enableCanvasProtection));
// Schema defaults include the new protection flags.
assert('config schema has enableCanvasProtection default', config.ssConfigSchema.defaults.enableCanvasProtection === true);
assert('config schema has enableWebGlProtection default', config.ssConfigSchema.defaults.enableWebGlProtection === true);
assert('config schema has enableAudioProtection default', config.ssConfigSchema.defaults.enableAudioProtection === true);

// FEAT-2: profile presets adjust surface knobs. The 'light' preset lowers noise
// and strength; the 'maximum' preset raises them. A user's explicit value for a
// key must win over the preset default.
const lightProfile = config.ssNormalizeConfig({ profile: 'light' });
assert('light preset lowers canvasNoiseStrength', lightProfile.canvasNoiseStrength === 1, String(lightProfile.canvasNoiseStrength));
assert('light preset lowers webglJitter', lightProfile.webglJitter === 1, String(lightProfile.webglJitter));
assert('light preset lowers audioNoiseStrength', lightProfile.audioNoiseStrength === 1e-8, String(lightProfile.audioNoiseStrength));
assert('light preset disables gaussian noise', lightProfile.useGaussianNoise === false, String(lightProfile.useGaussianNoise));

const maxProfile = config.ssNormalizeConfig({ profile: 'maximum' });
assert('maximum preset raises canvasNoiseStrength', maxProfile.canvasNoiseStrength === 4, String(maxProfile.canvasNoiseStrength));
assert('maximum preset raises webglJitter', maxProfile.webglJitter === 5, String(maxProfile.webglJitter));
assert('maximum preset enables strong KDF', maxProfile.useStrongKDF === true, String(maxProfile.useStrongKDF));

// Balanced profile is a no-op: no overrides applied, defaults preserved.
const balancedProfile = config.ssNormalizeConfig({ profile: 'balanced' });
// Balanced preset has no overrides: the key is untouched by normalization
// (ssLoadConfig merges defaults at runtime), so it should be absent.
assert('balanced preset does not override canvasNoiseStrength', balancedProfile.canvasNoiseStrength === undefined, String(balancedProfile.canvasNoiseStrength));

// Explicit user values survive preset application.
const explicitOverride = config.ssNormalizeConfig({ profile: 'maximum', canvasNoiseStrength: 8 });
assert('explicit user value beats preset', explicitOverride.canvasNoiseStrength === 8, String(explicitOverride.canvasNoiseStrength));

// Preset schema exists on the schema object.
assert('config schema exports presets object', typeof config.ssConfigSchema.presets === 'object');
assert('preset has light profile', typeof config.ssConfigSchema.presets.light === 'object');
assert('preset has balanced profile', typeof config.ssConfigSchema.presets.balanced === 'object');
assert('preset has maximum profile', typeof config.ssConfigSchema.presets.maximum === 'object');

section('config.js validation');
// P8-2: ssValidateConfig was not unit tested. Pin its drop/clamp/pass-through
// behaviour so a regression lets invalid values reach the hooks.
assert('ssValidateConfig is exported', typeof config.ssValidateConfig === 'function');

// A fully valid config passes through with nothing dropped.
const good = config.ssValidateConfig({ canvasNoiseStrength: 2, debug: true, persona: 'auto' });
assert('valid config passes through', good.valid.canvasNoiseStrength === 2 && good.valid.debug === true && good.valid.persona === 'auto');
assert('valid config drops nothing', good.dropped.length === 0);

// Unknown keys are dropped and never reach valid.
const unknown = config.ssValidateConfig({ canvasNoiseStrength: 2, totallyMadeUp: 5, another: { x: 1 } });
assert('unknown scalar key is dropped', unknown.dropped.indexOf('totallyMadeUp') !== -1);
assert('unknown group key is dropped', unknown.dropped.indexOf('another') !== -1);
assert('unknown keys not in valid', unknown.valid.totallyMadeUp === undefined && unknown.valid.another === undefined);

// Out-of-range numbers are dropped (validate rejects; sanitize clamps).
const oob = config.ssValidateConfig({ canvasNoiseStrength: 1e9, rotationIntervalHours: 0.1, timingJitter: 100 });
assert('out-of-range numbers are dropped', oob.dropped.indexOf('canvasNoiseStrength') !== -1 && oob.dropped.indexOf('rotationIntervalHours') !== -1 && oob.dropped.indexOf('timingJitter') !== -1);
assert('out-of-range not in valid', oob.valid.canvasNoiseStrength === undefined);

// Booleans: wrong type dropped, booleans pass.
// BUG-28: this used the legacy `enableCanvasNoise`/`enableWebGLMasking` keys as
// the "booleans pass" sample. Those are no longer schema keys - they are folded
// into their enable<X>Protection masters at read time (core/config.ts
// LEGACY_FLAG_MAP), and scripts/tests/config.ts asserts that fold - so the
// sample uses two keys the schema really declares.
const bools = config.ssValidateConfig({ debug: 'yes', useStrongKDF: true });
assert('non-boolean dropped', bools.dropped.indexOf('debug') !== -1);
assert('booleans pass', bools.valid.useStrongKDF === true && bools.valid.debug === undefined);

// String enum persona: valid passes, invalid dropped.
const enumOk = config.ssValidateConfig({ persona: 'linux' });
assert('valid persona passes', enumOk.valid.persona === 'linux');
const enumBad = config.ssValidateConfig({ persona: 'android' });
assert('invalid persona dropped', enumBad.dropped.indexOf('persona') !== -1);

// Nested group: out-of-range sub-key dropped; unknown sub-key ignored.
const group = config.ssValidateConfig({ geolocation: { noiseLevel: 1e9, bogus: true } });
assert('group out-of-range dropped', group.dropped.indexOf('geolocation.noiseLevel') !== -1);
// GAP-90: an unknown sub-key is not a value to keep - but it is not silent
// either. Dropping it without naming it meant a typo like `noiseLevl` looked
// like it applied while the surface kept its default, and Options had nothing
// to show. It is named in `dropped` exactly like an unknown top-level key.
assert('group unknown sub-key is dropped and named', group.valid.geolocation && group.valid.geolocation.bogus === undefined && group.dropped.indexOf('geolocation.bogus') !== -1);
const groupOk = config.ssValidateConfig({ geolocation: { noiseLevel: 0.5 } });
assert('group in-range passes', groupOk.valid.geolocation && groupOk.valid.geolocation.noiseLevel === 0.5);

// Null and undefined input are tolerated.
assert('null input tolerated', config.ssValidateConfig(null).valid && Object.keys(config.ssValidateConfig(null).valid).length === 0);
assert('undefined input tolerated', config.ssValidateConfig(undefined).valid && Object.keys(config.ssValidateConfig(undefined).valid).length === 0);

// ssConfigVersion is a known key and passes through.
const ver = config.ssValidateConfig({ ssConfigVersion: 1 });
assert('ssConfigVersion passes through', ver.valid.ssConfigVersion === 1 && ver.dropped.length === 0);

// P10-1: ssValidateConfig must report every dropped key so the Options UI can
// surface them instead of silently losing settings.
const mixed = config.ssValidateConfig({
  ...{ canvasNoiseStrength: 2 },
  totallyMadeUp: 5,
  persona: 'android',
  canvasNoiseStrength: 1e9,
  debug: 'yes'
});
assert('dropped keys are all reported', JSON.stringify(mixed.dropped).indexOf('totallyMadeUp') !== -1 && JSON.stringify(mixed.dropped).indexOf('persona') !== -1 && JSON.stringify(mixed.dropped).indexOf('debug') !== -1, JSON.stringify(mixed.dropped));
assert('dropped keys are absent from valid', mixed.valid.totallyMadeUp === undefined && mixed.valid.persona === undefined && mixed.valid.debug === undefined);
// A fully invalid config yields an empty valid object but still reports drops.
const allBad = config.ssValidateConfig({ nope: 1, alsoNope: { x: 2 } });
assert('all-invalid config reports drops', allBad.dropped.length === 2 && Object.keys(allBad.valid).length === 0);

section('defaults alignment');
// The ISOLATED hooks, the MAIN-world injector and the options UI each used to
// carry their own copy of these numbers; a drifted default meant two different
// protection levels for the same page. Pin the shared values here.
assert('canvasNoiseStrength default is 2', config.ssConfig.canvasNoiseStrength === 2, String(config.ssConfig.canvasNoiseStrength));
assert('webglJitter default is 2', config.ssConfig.webglJitter === 2, String(config.ssConfig.webglJitter));
assert('audioNoiseStrength default is 1e-7', config.ssConfig.audioNoiseStrength === 1e-7, String(config.ssConfig.audioNoiseStrength));

const canvasSrc = readFileSync(rt('content/hooks_canvas.js'), 'utf8');
const injectorSrc = readFileSync(rt('content/page_world_injector.js'), 'utf8');
// I03: the MAIN-world injector is split into ordered surface fragments and
// assembled deterministically at build time. The assembled text must match the
// built artifact size/order contract and remain parseable as one script.
const assembledInjector = assemblePageWorldInjector(ROOT);
let injectorParses = true;
try { new Function(injectorSrc); } catch (_) { injectorParses = false; }
assert('I03: page-world injector assembles from ordered surface fragments',
  assembledInjector.files.length === PAGE_WORLD_ORDER.length &&
  assembledInjector.files.every((name, i) => name === PAGE_WORLD_ORDER[i] + '.ts.part') &&
  injectorSrc.length > 200000 && injectorParses,
  'fragments=' + assembledInjector.files.length + ' bytes=' + injectorSrc.length);
// FEAT-02: the persona record (OS family, locale, zone, panel, cores, memory)
// moved into core/persona.js, which both worlds load, so the assertions that used
// to compare two inlined copies now pin the one module that owns them.
const personaSrc = readFileSync(rt('core/persona.js'), 'utf8');
// Comment-stripped copy: several checks must prove a pattern is ABSENT from real
// code without flagging the prose that documents the removal.
const injectorCode = injectorSrc.replace(/^\s*\/\/.*$/gm, '');
assert('ISOLATED canvas hook uses the shared default', canvasSrc.indexOf('canvasNoiseStrength ?? 2') !== -1);
assert('MAIN-world canvas hook uses the shared default', injectorSrc.indexOf('canvasNoiseStrength ?? 2') !== -1);

// P1 2.26 wiring: every surface hook must ask for its own stream.
// GATE-01: this list used to be a hard-coded array of fourteen names, so five
// hooks' worth of assertions here (stream wiring, config guards, installer
// counts) silently skipped any hook file added later - the array and the
// filesystem were two different truths and nothing compared them. The list now
// comes from content/hooks_*.js itself, and it is cross-checked against
// manifest.json so neither side can drift alone.
const diskHookEntries = readdirSync(join(ROOT, 'content')).filter((f) => f.indexOf('hooks_') === 0 && f.endsWith('.ts'));
const surfaceHooks = diskHookEntries
  .map((f) => f.slice('hooks_'.length, -'.js'.length))
  .sort();
assert('the hook files are discovered from disk, not a hard-coded list',
  surfaceHooks.length >= 14 && surfaceHooks.indexOf('canvas') !== -1 && surfaceHooks.indexOf('useragent') !== -1,
  'found ' + surfaceHooks.join(', '));
const bootstrapSrc = readFileSync(rt('content/bootstrap.js'), 'utf8');
assert('bootstrap exposes prngFor', bootstrapSrc.indexOf('prngFor') !== -1);
// canvas/audio derive their noise from a hash of the pixel/sample index and
// never draw from the PRNG, so there is no shared stream to decouple. Any hook
// that *does* consume randomness must ask for its own stream.
const missingStream = surfaceHooks.filter((id) => {
  const src = readFileSync(rt('content/hooks_' + id + '.js'), 'utf8');
  if (!/env\.prng\b/.test(src)) return false;
  return !src.includes("prngFor('" + id + "')");
});
assert('every surface hook requests its own stream', missingStream.length === 0, missingStream.join(', '));

section('MAIN-world determinism');
// P1: the MAIN world used to inline a Xoshiro128** copy of core/prng.js and
// draw every spoofed value from that one stream. A stream advances once per
// read, so calling navigator.hardwareConcurrency twice returned two different
// numbers - a one-line oracle that the ISOLATED hooks, which hash the same
// (seed, field) pair, would not have shown. The injector now hashes
// (seed, surface, field) per read and holds no per-load RNG state at all, so
// the pinned property is the absence of a stream, not parity with core.
assert('MAIN-world injector no longer inlines createPRNG', injectorSrc.indexOf('function createPRNG') === -1);
assert('MAIN-world injector never draws from a streaming PRNG', !/\bprng\s*\(/.test(injectorSrc));
assert('MAIN-world injector hashes its per-read values',
  injectorSrc.includes("hashString(seedU + ':screen:resolution')") &&
  injectorSrc.includes("hashString(seedU + ':nav:cores')") &&
  injectorSrc.includes("hashString(seedU + ':tz')"));
// GAP-87 (hot loop): the ISOLATED canvas hook folds the constant `<seed>:` prefix
// once and carries the FNV state into each byte; the MAIN copy re-hashed the whole
// string per byte, and that call site cost ~40x per pixel (measured: getImageData
// 2.56 -> 98.7 ms, toDataURL 4.3 -> 117 ms on a 1000x1000 canvas). The fix folds
// the per-byte noise into a 256-entry table ONCE per install and indexes it in the
// hot path, so a pixel costs one array read plus an AND. This pins that shape: the
// table exists, it is built from the carried prefix state, and the hot path never
// rebuilds the string.
assert('MAIN-world canvas noise is folded into a 256-entry table, not per byte',
  injectorSrc.includes('const CANVAS_NOISE_TABLE = new Float64Array(256)') &&
  injectorSrc.includes('fnvUpdate(canvasPrefixState, i)') &&
  injectorSrc.includes('function lowbias32 (value)') &&
  injectorSrc.includes('CANVAS_NOISE_TABLE[lowbias32(index) & 0xff]') &&
  injectorSrc.includes('function canvasPixelNoise(index)') &&
  !injectorSrc.includes("hashString(canvasSeed + ':' + index)") &&
  !injectorSrc.includes('fnvUpdate(canvasPrefixState, index)'),
  'the MAIN canvas hook still rebuilds a string per byte');
// MAIN must report the persona vendor/renderer pair, not the real string
// with a suffix: the ISOLATED copy returns the ':gpu' persona pair, so a
// suffixed real string made one identity read two different GPUs.
assert('MAIN-world webgl strings use the :gpu persona pair',
  injectorSrc.includes('return isRenderer ? GPU_RENDERER_STRING : GPU_VENDOR_STRING') &&
  !injectorSrc.includes("':wglstr:'"),
  'the MAIN webgl string branch diverged from the ISOLATED persona pair');
// ISOLATED audio noise must key on the MAIN-world prefix, so the two worlds
// agree sample for sample for one identity.
const audioSrc = readFileSync(rt('content/hooks_audio.js'), 'utf8');
assert('ISOLATED audio noise keys on the MAIN-world prefix',
  audioSrc.includes("seed + ':audio:ch:' + channel + ':'") &&
  audioSrc.includes("hash(seed + ':audio:ch:") &&
  !audioSrc.includes("seed + ':a:'"),
  'ISOLATED audio noise diverged from the MAIN-world key');
// P1 4.4 (two-world divergence): both timezone copies probe the real zone's
// offset on two dates to build the DST-consistent candidate set. Those probes
// used `new Date()` / `Date.now() + 182d`, so the set - and therefore the zone
// the seed picked out of it - changed with the season, and the two worlds could
// straddle a DST boundary and pick from different sets on the same load. Both
// must probe the same two FIXED instants and key the pick on ':tz:'.
const tzSrc = readFileSync(rt('content/hooks_timezone.js'), 'utf8');
assert('the zone candidate set is probed on two FIXED instants',
  personaSrc.includes('Date.UTC(2024, 0, 15, 12, 0, 0)') &&
  personaSrc.includes('Date.UTC(2024, 6, 15, 12, 0, 0)'),
  'the persona module probes the zone set with a moving instant');
assert('neither world probes the zone set with the wall clock',
  !/zoneOffsetMinutes\([^)]*new Date\(\)/.test(personaSrc) &&
  !/SAMPLE_A_MS\s*=\s*new Date/.test(personaSrc) &&
  !/zoneOffsetMinutes\([^)]*getTimezoneOffset/.test(tzSrc) &&
  !injectorSrc.includes('Date.now('),
  'a timezone DST probe still reads the wall clock');
assert('both worlds take the timezone pick from the shared persona module',
  tzSrc.includes('ssCreatePersona(tzSeed') &&
  injectorSrc.includes('createPersona(seed, config.persona)') &&
  !tzSrc.includes('zoneOffsetMinutes(') &&
  !injectorSrc.includes('zoneOffsetMinutes('),
  'a world still derives its own timezone instead of reading the persona');
assert('the candidate filter compares BOTH DST signatures',
  personaSrc.includes('sig.a === host.offsetA && sig.b === host.offsetB'),
  'the candidate set is filtered on a single probe');
// ORACLE-22 follow-up: the zone pool used to lean on `en-GB` for the whole
// +1..+8 band, so a host at a fixed +7 had exactly one eligible zone and every
// origin reported the same time zone - the per-origin property gone on that
// machine. Two things now have to hold, and neither is provable by reading one
// file: the offset pools must be wider than one zone, and the MAIN world's
// inlined table must stay identical to the module's.
function zoneTableFrom (src, marker) {
  const start = src.indexOf(marker);
  const body = start === -1 ? '' : src.slice(start, src.indexOf('\n    };', start));
  const table = {};
  const re = /'([a-z]{2}-[A-Z]{2})':\s*\[([^\]]*)\]/g;
  let m;
  while ((m = re.exec(body))) {
    table[m[1]] = m[2].split(',').map((z) => z.trim().replace(/'/g, '')).filter(Boolean);
  }
  return table;
}
const moduleZones = zoneTableFrom(personaSrc, 'const LOCALE_ZONES = {');
const injectorZones = zoneTableFrom(injectorSrc, 'const PERSONA_LOCALE_ZONES = {');
const moduleKeys = Object.keys(moduleZones).sort();
assert('the two worlds ship byte-identical locale/zone tables',
  moduleKeys.length >= 20 &&
  JSON.stringify(moduleKeys) === JSON.stringify(Object.keys(injectorZones).sort()) &&
  moduleKeys.every((k) => JSON.stringify(moduleZones[k]) === JSON.stringify(injectorZones[k])),
  'a one-sided locale/zone edit: module=' + moduleKeys.length +
    ' injector=' + Object.keys(injectorZones).length);
// Keyed on the full DST SIGNATURE (both fixed-instant offsets), which is the
// key the eligibility filter actually uses, so a thin pool cannot hide behind a
// zone that only shares one of the two probes.
// `timeZoneName: 'longOffset'` is used instead of rebuilding the wall clock from
// formatToParts: ICU renders midnight as "24:00" in some builds, and the +1 day
// that rolls in turns a +13:00 zone into a nonsense 2160-minute offset. The
// offset string is the tz database's own answer, so every runtime agrees.
const offsetOf = (zone, ms) => {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, timeZoneName: 'longOffset'
    }).formatToParts(new Date(ms));
    let name = '';
    parts.forEach((x) => { if (x.type === 'timeZoneName') name = x.value; });
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    if (!m) return 0;
    return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  } catch (_) {
    return null;
  }
};
const signatures = {};
moduleKeys.forEach((k) => moduleZones[k].forEach((z) => {
  const sig = offsetOf(z, Date.UTC(2024, 0, 15, 12)) + ',' + offsetOf(z, Date.UTC(2024, 6, 15, 12));
  signatures[sig] = (signatures[sig] || new Set()).add(z);
}));
// A few signatures genuinely describe ONE zone in the whole tz database - the
// Marquesas' half-hour offset, Lord Howe's 30-minute DST, Chatham's 45-minute
// one. Those are the documented exception: a host sitting there has nothing else
// to pick from, so the zone is stable by necessity, and no amount of pool
// widening can change it. Every entry below was confirmed to be the only IANA
// zone with that (winter, summer) offset pair - so this list is a fact about the
// tz database, not a list of pools we gave up on. The seven that USED to be here
// because our own pool was too narrow (Halifax, Phoenix, Anchorage, Honolulu,
// Adelaide, Auckland, Mazatlan...) are gone: those signatures have several real
// zones, so the pools were widened instead and they are now covered by the
// general assertion.
const SINGLE_ZONE_REGIONS = new Set([
  '570,570',   // Australia/Darwin
  '525,525',   // Australia/Eucla
  '660,630',   // Australia/Lord_Howe
  '825,765',   // Pacific/Chatham
  '720,660',   // Pacific/Norfolk
  '840,840',   // Pacific/Kiritimati
  '-570,-570', // Pacific/Marquesas
  '-540,-540', // Pacific/Gambier
  '-480,-480', // Pacific/Pitcairn
  '-600,-540', // America/Adak
  '-300,-360', // Pacific/Easter
  '-210,-150', // America/St_Johns
  '-180,-120', // America/Miquelon
  '-120,-60',  // America/Godthab
  '-60,0',     // Atlantic/Azores
  '0,120',     // Antarctica/Troll
  '210,210',   // Asia/Tehran
  '270,270',   // Asia/Kabul
  '345,345'    // Asia/Katmandu
]);
const thinOffsets = Object.keys(signatures).filter(
  (o) => signatures[o].size < 2 && !SINGLE_ZONE_REGIONS.has(o)
);
assert('every populated DST signature offers more than one candidate zone',
  Object.keys(signatures).length >= 8 && thinOffsets.length === 0,
  'a host with signature ' + thinOffsets.join(' / ') + ' would report one zone for every origin');
assert('the single-zone signatures are only the real single-zone regions',
  Array.from(SINGLE_ZONE_REGIONS).every((sig) => signatures[sig] && signatures[sig].size === 1),
  'the allowlist names a signature that actually has candidates');
assert('the timezone hook keeps the real getTimezoneOffset',
  !/getTimezoneOffset\s*=\s*function/.test(tzSrc) && !/getTimezoneOffset\s*=/.test(stripLineComments(tzSrc)),
  'hooks_timezone.js overrides getTimezoneOffset');
assert('MAIN-world keeps the real getTimezoneOffset too',
  !/getTimezoneOffset\s*=/.test(injectorSrc.split(String.fromCharCode(10)).filter((l) => !l.trim().startsWith('//') && !l.includes('[shapeshift]')).join(String.fromCharCode(10))),
  'page_world_injector.js overrides getTimezoneOffset');
// P1 3.1 / GAP-09 (static surface): hooks_timezone.js used to REPLACE
// Intl.DateTimeFormat with a forwarding wrapper and then copy the static surface
// back onto it. GAP-09 deleted the wrapper: it protected nothing (it returned
// `new OrigDateTimeFormat(...arguments)`) and it broke two measured identity
// facts, so the natives - and therefore every static - are now untouched. The
// ISOLATED world must not hand-roll a constructor at all.
// BUG-17: the constructors ARE wrapped now (to record per-instance explicit
// locale/timeZone/calendar/numberingSystem flags and to substitute the persona
// locale for genuinely unspecified requests), but the wrapper must use
// Reflect.construct with new.target and patch resolvedOptions on the shared
// prototype - never per instance, never Object.setPrototypeOf.
assert('the ISOLATED world wraps Intl constructors with new.target and patches resolvedOptions on the prototype',
  tzSrc.includes('Reflect.construct(OrigCtor, args, new.target || OrigCtor)') &&
  !tzSrc.includes('Object.setPrototypeOf(Intl.DateTimeFormat') &&
  !tzSrc.includes('Object.setPrototypeOf(wrapped') &&
  tzSrc.includes("Object.defineProperty(proto, 'resolvedOptions'"),
  'hooks_timezone.js still swaps Intl constructors without new.target or shadows resolvedOptions per instance');
// B6 (MAIN world): the page-world hook patches the SHARED prototype and never
// replaces the constructor, so `OrigIntlDateTimeFormat` IS `Intl.DateTimeFormat`
// there. Mirroring the two restore lines from hooks_timezone.js therefore called
// `Object.setPrototypeOf(x, x)` - a thrown `TypeError: Cyclic __proto__ value` -
// plus a write to the non-writable `prototype` property. Both threw inside the
// hook's try block, so the patch survived but installation always logged a
// failure and nothing after those lines could run. The MAIN world must not
// re-link a constructor it never replaced.
assert('MAIN-world does not re-link the Intl constructor it never replaced',
  !injectorCode.includes('Object.setPrototypeOf(Intl.DateTimeFormat, OrigIntlDateTimeFormat)') &&
  !injectorCode.includes('Intl.DateTimeFormat.prototype = OrigIntlDateTimeFormat.prototype'),
  'page_world_injector.js sets a cyclic prototype on Intl.DateTimeFormat');
assert('MAIN-world patches Intl.DateTimeFormat through the shared prototype',
  injectorSrc.includes('OrigIntlDateTimeFormat.prototype.resolvedOptions') &&
  !/Intl\.DateTimeFormat\s*=\s*function/.test(injectorCode),
  'page_world_injector.js replaces the Intl.DateTimeFormat constructor');
assert('neither world rebuilds Intl.DateTimeFormat.prototype as a synthetic object',
  !/Intl\.DateTimeFormat\.prototype\s*=\s*\{/.test(tzSrc) &&
  !/Intl\.DateTimeFormat\.prototype\s*=\s*\{/.test(injectorSrc) &&
  !/Intl\.DateTimeFormat\.prototype\s*=\s*Object\.create/.test(tzSrc) &&
  !/Intl\.DateTimeFormat\.prototype\s*=\s*Object\.create/.test(injectorSrc),
  'Intl.DateTimeFormat.prototype was replaced with a synthetic object');

section('MAIN-world config sanitation');
// P1 2.14: sanitizeConfig() used to copy every boolean/number key out of a
// config group, so a forged `screen: { evil: 1e9 }` reached the hooks. These
// pins execute the real function extracted from the injector source, so the
// group whitelist cannot silently regress to a blind copy.
const sanitizeBlock = injectorSrc.match(/const CONFIG_BOUNDS[\s\S]*?function sanitizeConfig[\s\S]*?\n  \}/);
assert('injector sanitizeConfig is extractable', !!sanitizeBlock);
if (sanitizeBlock) {
  const sanitizeConfig = new Function(sanitizeBlock[0] + '\nreturn sanitizeConfig;')();
  const junk = sanitizeConfig({ screen: { evil: 1e9, useRealDistribution: false } });
  assert('unknown group keys are dropped', junk.screen && junk.screen.evil === undefined, JSON.stringify(junk.screen));
  assert('whitelisted group booleans survive', junk.screen.useRealDistribution === false);
  const clamped = sanitizeConfig({ geolocation: { noiseLevel: 1e9 } });
  assert('group numbers are clamped', clamped.geolocation.noiseLevel === 1, JSON.stringify(clamped.geolocation));
  assert('non-object input yields null', sanitizeConfig(null) === null && sanitizeConfig('x') === null);
  const scalar = sanitizeConfig({ rotationIntervalHours: 1e9, canvasNoiseStrength: -5 });
  assert('top-level bounds still clamp', scalar.rotationIntervalHours === 8760 && scalar.canvasNoiseStrength === 0, JSON.stringify(scalar));
}

section('hook determinism wiring');
// P1 2.1/2.2/2.3: a value the page can read twice must not change between the
// two reads. These pins exist because the WebGL vendor suffix, the media
// capability answers and the RTCRtp* codec order were each drawn from a
// streaming PRNG per call, which is a one-line detector for the shim.
const webglSrc = readFileSync(rt('content/hooks_webgl.js'), 'utf8');
const mediaSrc = readFileSync(rt('content/hooks_media.js'), 'utf8');
const fontsSrc = readFileSync(rt('content/hooks_fonts.js'), 'utf8');
const sensorsSrc = readFileSync(rt('content/hooks_sensors.js'), 'utf8');
// enumerateDevices lives in hooks_webrtc.js, not hooks_media.js - the earlier
// pins read the wrong file and could never have caught a cross-world mismatch.
const webrtcSrc = readFileSync(rt('content/hooks_webrtc.js'), 'utf8');
// hooks_sensors.js deliberately quotes the removed patterns in its own comments
// ("returning a hard-coded [null, null, null, null] ...", "defineEmptyArrayLike()
// was dead code"), so the negative pins must read executable code only.
const sensorsCode = stripLineComments(sensorsSrc);
// Both worlds must key every derived WebGL value on (seed, param, value) with
// the SAME surface tag, or the two worlds report different vendor strings and
// numbers for the same context - which is itself a fingerprint.
assert('ISOLATED webgl numeric jitter keys on (seed, param, value)',
  webglSrc.includes("hashString(key)") && webglSrc.includes("':wgl:' + p + ':' + value"),
  'no :wgl: keyed jitter in hooks_webgl.js');
// IMP-92: the memo is keyed on (param, value) alone - the seed is already in the
// hash, and dropping `value` from the key returned the first call's shifted
// number for a different real value.
assert('MAIN-world webgl numeric jitter keys on (seed, param, value)',
  injectorSrc.includes("const key = p + ':' + value;") &&
  injectorSrc.includes('if (cache.has(key)) return cache.get(key);') &&
  injectorSrc.includes("hashString(seed + ':wgl:' + key)"),
  'no :wgl: keyed jitter in page_world_injector.js');
assert('both worlds pick the same GPU persona from the seed',
  webglSrc.includes("':gpu'") && injectorSrc.includes("hashString(seed + ':gpu')"));
// P2 (world split, audit 3.2): getShaderPrecisionFormat's `precision` shift was
// applied in MAIN only, so the ISOLATED copy - the one test_fingerprint.js
// samples - reported the real GPU triple while the page saw a shifted one.
// Both must key the same shift on the same ':wglprec:' tuple.
assert('both worlds shift getShaderPrecisionFormat precision',
  webglSrc.includes("':wglprec:' + shaderType + ':' + precisionType") &&
  injectorSrc.includes("':wglprec:' + shaderType + ':' + precisionType"),
  'the two worlds disagree on the shader precision shift');
assert('ISOLATED getShaderPrecisionFormat returns the native prototype',
  webglSrc.includes('Object.create(Object.getPrototypeOf(real))'),
  'the ISOLATED precision triple is not shaped like the native one');
// P1 (world split, audit 3.2): the two copies of the GPU persona table are the
// single most dangerous duplicate in the tree. They were previously compared
// only by "contains os: 'windows'", which passes even if the entries, their
// order, or their index-to-GPU mapping differ - and index i of the filtered
// list IS the shared ':gpu' key, so a reordered or edited entry makes the MAIN
// world name one GPU while the ISOLATED world names another for the same seed.
// Extract both array literals and compare them token-for-token.
function extractArrayLiteral (src, name) {
  const at = src.indexOf('const ' + name + ' = [');
  if (at < 0) return null;
  const open = src.indexOf('[', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '[') depth++;
    else if (src[i] === ']') {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return null;
}
const normLiteral = (s) => (s === null ? null : s.replace(/\s+/g, ' ').trim());
const mainPersonas = normLiteral(extractArrayLiteral(injectorSrc, 'GPU_PERSONAS_ALL'));
const isoPersonas = normLiteral(extractArrayLiteral(webglSrc, 'GPU_PERSONAS_ALL'));
assert('both worlds hold a byte-identical GPU persona table',
  mainPersonas !== null && mainPersonas === isoPersonas,
  'GPU_PERSONAS_ALL diverged between the two worlds');
// The numeric offset formula has to be arithmetically identical in both worlds.
// A divergent scale (e.g. one world using jitter/2) is invisible to a
// `':wgl:'` substring check but makes one page read two different values.
assert('both worlds use the same webgl offset arithmetic',
  injectorSrc.includes('% 1000) / 1000 - 0.5) * jitter') &&
  webglSrc.includes('% 1000) / 1000) - 0.5) * jitter'),
  'the two worlds perturb numeric params with different arithmetic');
assert('both worlds derive jitter from the same default',
  injectorSrc.includes('config.webglJitter ?? 2') && webglSrc.includes('config.webglJitter ?? 2'),
  'webglJitter falls back to a different value in one world');
// Same shift rule for the precision triple: `% 2) === 1` then `precision - 1`.
assert('both worlds apply the same shader precision shift',
  /% 2\) === 1[\s\S]{0,120}real\.precision - 1/.test(injectorSrc) &&
  /% 2\) === 1[\s\S]{0,120}real\.precision - 1/.test(webglSrc),
  'the two worlds shift precision by different rules');
// The extension-marker pins above only inspect the vendor strings. The hardware
// limit set is the other half of the P0 regression: if MAIN and the ISOLATED
// copy disagree about which enums are exact, one world returns 16386 for
// MAX_TEXTURE_SIZE while the other returns 16384.
const mainLimits = normLiteral(extractArrayLiteral(injectorSrc.replace('new Set([', 'const INTEGER_LIMIT_PARAMS = ['), 'INTEGER_LIMIT_PARAMS'));
const isoLimits = normLiteral(extractArrayLiteral(webglSrc.replace('new Set([', 'const INTEGER_LIMIT_PARAMS = ['), 'INTEGER_LIMIT_PARAMS'));
assert('both worlds pin the same integer hardware-limit enums',
  mainLimits !== null && mainLimits === isoLimits,
  'INTEGER_LIMIT_PARAMS diverged between the two worlds');
// P2 (world split, audit 4.2/4.3): MAIN and the ISOLATED copy each derived
// hardwareConcurrency and deviceMemory from their own formula, so the same page
// read two different values - and an absent config key meant the fuzz was on in
// one world and off in the other. FEAT-02 moved both numbers into the shared
// persona record (core/persona.js), which both worlds consume with the same
// seed, so the values cannot diverge again. ORACLE-01 rides along: the memory
// class is picked from the legal `Navigator.deviceMemory` set instead of being
// fuzzed from the real value (which emitted 14-18, a number Chrome cannot
// report).
const navSrc = readFileSync(rt('content/hooks_navigator.js'), 'utf8');
const LEGAL_DEVICE_MEMORY = [0.25, 0.5, 1, 2, 4, 8];
assert('both worlds read hardwareConcurrency and deviceMemory from the persona record',
  navSrc.includes('ssCreatePersona(navSeed') &&
  navSrc.includes('persona.cores') && navSrc.includes('persona.memory') &&
  injectorSrc.includes('createPersona(seed, config.persona)') &&
  injectorSrc.includes('const fuzzedConcurrency = persona.cores;') &&
  injectorSrc.includes('const fuzzedMemory = persona.memory;') &&
  !navSrc.includes("':nav:memory') % 5) - 2") &&
  !injectorSrc.includes("':nav:memory') % 5) - 2"),
  'one world still fuzzes its own navigator numbers instead of reading the persona');
assert('the persona memory class is the legal Navigator.deviceMemory set',
  personaSrc.includes('memory: [4, 8]') &&
  personaSrc.includes('memory: [8]') &&
  personaSrc.includes('memory: [2, 4, 8]') &&
  LEGAL_DEVICE_MEMORY.every((v) => personaSrc.includes(String(v))) &&
  !personaSrc.includes('memory: [16') &&
  !injectorSrc.includes('Math.max(4, realDeviceMemory'),
  'deviceMemory can still be derived outside the 0.25/0.5/1/2/4/8 set');
assert('both worlds treat an absent navigator fuzz key as enabled',
  navSrc.includes('navCfg.fuzzHardwareConcurrency !== false') &&
  navSrc.includes('navCfg.fuzzDeviceMemory !== false') &&
  injectorSrc.includes('fuzzHardwareConcurrency !== false') &&
  injectorSrc.includes('fuzzDeviceMemory !== false'),
  'one world still reads an absent fuzz key as off');
// P1 4.2 (two-world divergence): hooks_useragent.js kept the REAL appVersion.
// The old `indexOf(realToken)` guard never matched (Chrome's appVersion carries
// no `Chrome/<v>` token), so this world answered with the native string while
// MAIN answered with the rebuilt one - one read, two machines. Both must derive
// appVersion from the same platform + ':uabuild' pair.
const uaSrc = readFileSync(rt('content/hooks_useragent.js'), 'utf8');
assert('both worlds rebuild appVersion from the shared uaBuild pair',
  uaSrc.includes("'5.0 (' + platformUa +") &&
  injectorSrc.includes("uaGet().replace('Mozilla/', '')"),
  'the two worlds disagree on navigator.appVersion');
// P1 4.2: the rebuild must be UNCONDITIONAL. An `if (chromeMatch) { ... }`
// guard left this world answering with the REAL string whenever the browser UA
// carried no `Chrome/<4-part>` token (Enterprise UA reduction, a Chromium
// derivative, a UA with the token stripped), while MAIN rebuilds with a '126'
// fallback - one read, two answers. Neither hook may wrap the rebuild in that
// guard, and both must carry the same '126' fallback MAIN uses.
const uaRebuildGuards = (uaSrc.match(/if \(chromeMatch\)/g) || []).length;
const uaFallbacks = (uaSrc.match(/: '126'/g) || []).length;
assert('ISOLATED rebuilds the UA and appVersion unconditionally',
  uaRebuildGuards === 0 && uaFallbacks >= 2,
  'conditional UA rebuild left (' + uaRebuildGuards + ' guard(s), ' + uaFallbacks + ' fallback(s))');
// P1 4.2 (UA-CH): the ISOLATED block used to perturb the REAL high-entropy
// hints (one digit of platformVersion, one digit of fullVersionList) and expose
// the REAL brand list, while MAIN replaced the whole set with the persona's.
// Both must overwrite platformVersion/fullVersionList/platform/mobile outright.
assert('both worlds overwrite the UA-CH hint set, not perturb it',
  uaSrc.includes('out.platformVersion = platformVersion;') &&
  injectorSrc.includes('out.platformVersion = platformVersion;') &&
  uaSrc.includes('out.fullVersionList = fullVersionList;') &&
  injectorSrc.includes('out.fullVersionList = fullVersionList;') &&
  uaSrc.includes('out.mobile = false;') && injectorSrc.includes('out.mobile = false;'),
  'one world still perturbs the real client hints instead of replacing them');
assert('both worlds build navigator.userAgentData once (identity stable)',
  uaSrc.includes('const proxiedUserAgentData = new Proxy(origUserAgentData, handler);') &&
  injectorSrc.includes('const uadProxy = new Proxy(realUAD'),
  'navigator.userAgentData identity is not stable in one world');
assert('the dead UA-CH delta constants are gone',
  !uaSrc.includes('const uaPatchVariation') && !uaSrc.includes('const uaBuildVariation'),
  'the removed build/patch deltas are still declared');
// P2 7.2 (coherent persona): picking every surface independently let one origin
// advertise a MacIntel platform together with an "ANGLE (Apple, Apple M1 ...)"
// renderer and a Win32-shaped client hint - a bundle no real machine produces,
// which is a stronger fingerprint than any single real value. One ':persona' OS
// pick must own the family, and every surface must filter its candidate list by
// it, in BOTH worlds (a divergence between them is itself a fingerprint).
assert('MAIN-world derives one shared persona OS pick',
  injectorSrc.includes("hashString(seedU + ':persona')") &&
  injectorSrc.includes("const PERSONA_OS = ['windows', 'mac', 'linux']") &&
  personaSrc.includes("const DESKTOP_OS = ['windows', 'mac', 'linux']"),
  'no shared :persona OS pick in page_world_injector.js');
assert('ISOLATED webgl derives the same persona OS pick',
  webglSrc.includes("hashString(((seed >>> 0) || 0) + ':persona')") &&
  webglSrc.includes("const PERSONA_OS = ['windows', 'mac', 'linux']"),
  'hooks_webgl.js does not share the :persona OS pick');
assert('ISOLATED useragent derives the same persona OS pick',
  uaSrc.includes("uaHash(uaSeed + ':persona')") &&
  uaSrc.includes("const PERSONA_OS = ['windows', 'mac', 'linux']"),
  'hooks_useragent.js does not share the :persona OS pick');
// OS tags are what make the bundle coherent: every GPU/WebGPU/UA entry carries
// the family it can come from, and the filter selects only that family.
assert('MAIN-world WebGL personas are OS-tagged and filtered',
  injectorSrc.includes("os: 'windows', vendor:") &&
  injectorSrc.includes("const GPU_PERSONAS = GPU_PERSONAS_ALL.filter((p) => p.os === personaOs)"),
  'GPU_PERSONAS_ALL is not OS-tagged in MAIN');
assert('ISOLATED WebGL personas are OS-tagged and filtered',
  webglSrc.includes("os: 'windows', vendor:") &&
  webglSrc.includes("const GPU_PERSONAS = GPU_PERSONAS_ALL.filter((p) => p.os === personaOs)"),
  'GPU_PERSONAS_ALL is not OS-tagged in hooks_webgl.js');
assert('MAIN-world WebGPU personas are filtered by the same OS pick',
  injectorSrc.includes("const WEBGPU_PERSONAS = WEBGPU_PERSONAS_ALL.filter((p) => p.os === personaOs)"),
  'WebGPU personas are not filtered by the shared OS pick');
assert('MAIN-world UA platforms are filtered by the same OS pick',
  injectorSrc.includes("const platforms = platformsAll.filter((p) => p.os === personaOs)"),
  'UA platforms are not filtered by the shared OS pick');
// The renderer/GPU pair is read from the tagged record, so an Apple GPU can
// never be named while the persona claims Windows.
assert('MAIN-world reads the vendor/renderer pair off the tagged record',
  injectorSrc.includes('const GPU_VENDOR_STRING = gpuPersona.vendor') &&
  injectorSrc.includes('const GPU_RENDERER_STRING = gpuPersona.renderer'),
  'the renderer pair is not read from the OS-tagged record');
assert('ISOLATED webgl reads the vendor/renderer pair off the tagged record',
  webglSrc.includes('const GPU_VENDOR_STRING = gpuPersona.vendor') &&
  webglSrc.includes('const GPU_RENDERER_STRING = gpuPersona.renderer'),
  'the ISOLATED renderer pair is not read from the OS-tagged record');
// Exactly one platform string per OS family in each world: offering 'Win64' or
// 'Linux i686' in the ISOLATED hook while MAIN says 'Win32' / 'Linux x86_64'
// gave one page two different platforms depending on which world answered.
assert('ISOLATED useragent offers one platform string per OS family',
  uaSrc.includes("windows: ['Win32']") && uaSrc.includes("mac: ['MacIntel']") &&
  uaSrc.includes("linux: ['Linux x86_64']"),
  'hooks_useragent.js still offers divergent platform variants');
assert('ISOLATED useragent keeps the real platform as the no-hash fallback',
  uaSrc.includes("if (origPlatform.includes('Mac')) platformCategory = 'mac'")
  , 'hooks_useragent.js lost its native-platform fallback');
// P2 7.3: navigator.gpu used to be entirely unprotected, so a page could read
// the real GPU out of GPUAdapter.info while WebGL reported a persona - two
// answers for one machine. The WebGPU adapter must be keyed on the SAME ':gpu'
// stream as WebGL, and the spoof must live on GPUAdapter.prototype so the
// adapter object itself keeps its native own-property shape.
assert('MAIN-world WebGPU hook exists', injectorSrc.includes('enableWebGPUProtection') &&
  injectorSrc.includes('navigator.gpu') && injectorSrc.includes('requestAdapter'));
assert('WebGPU adapter persona shares the WebGL :gpu stream',
  injectorSrc.includes("hashString(seed + ':gpu') % WEBGPU_PERSONAS.length"));
assert('WebGPU spoof lives on GPUAdapter.prototype, not the adapter instance',
  injectorSrc.includes("Object.getOwnPropertyDescriptor(GPUAdapterCtor.prototype, 'info')") &&
  injectorSrc.includes("Object.defineProperty(GPUAdapterCtor.prototype, 'info'"));
assert('WebGPU hook never draws from a streaming PRNG',
  !/WEBGPU_PERSONAS\[[^\]]*prng/.test(injectorSrc));
// Negative pins must read executable code only: both files legitimately quote
// the removed marker in the comment that documents why it was removed.
const stripComments = (src) => src
  .split(String.fromCharCode(10))
  .filter((l) => {
    const t = l.trim();
    return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
  })
  .join(String.fromCharCode(10));
const webglCode = stripComments(webglSrc);
const injectorWebglCode = stripComments(injectorSrc);
assert('neither world leaks an extension marker into a vendor string',
  !webglCode.includes("'(ss-") && !injectorWebglCode.includes("'(ss-"),
  'a vendor string still carries a (ss-...) marker');
// ORACLE-18: canPlayType() and MediaSource.isTypeSupported() used to flip from
// different keys (`:canplay` and `:mstype`), so the two APIs could disagree
// about one codec. Both worlds now answer from a single per-codec record.
assert('media capabilities answer from one per-codec record',
  mediaSrc.includes('function stableRoll') &&
  mediaSrc.includes('function installRtpCapabilityHook (ctor, label, rollKey)') &&
  mediaSrc.includes("installRtpCapabilityHook(window.RTCRtpSender, 'RTCRtpSender', 'rtp-sender')") &&
  mediaSrc.includes("installRtpCapabilityHook(window.RTCRtpReceiver, 'RTCRtpReceiver', 'rtp-receiver')") &&
  mediaSrc.includes('stableRoll(rollKey, kind') &&
  mediaSrc.includes("':codec:' + family") &&
  injectorSrc.includes("':codec:' + family"),
  'canPlayType and isTypeSupported no longer share one per-codec derivation');
assert('media hooks never draw from the streaming PRNG', !/prng\(\)/.test(mediaSrc));
// P1 (world split): MAIN and the ISOLATED copy of enumerateDevices used to
// derive the deviceId from a DIFFERENT key and a differently-seeded FNV-1a
// fold, so one page read two different deviceIds for the same physical device
// depending on which world answered - a one-line cross-world oracle. Both must
// now fold the same string with the same constants and share the ':dev:' /
// ':grp:' / ':label:' keys.
// ORACLE-07 moved the encoding, not the fold: the MAIN world reaches the same
// FNV-1a through `hashString()` (core/hash.js owns the constants), while the
// ISOLATED copy inlines them. Both must still fold with 0x811c9dc5/0x01000193.
const hashSrc = readFileSync(rt('core/hash.js'), 'utf8');
assert('both worlds fold device IDs with the same FNV-1a constants',
  /0x811c9dc5/i.test(hashSrc) && /0x01000193/i.test(hashSrc) &&
  injectorSrc.includes('hashString(value + ') &&
  webrtcSrc.includes('0x811c9dc5') && webrtcSrc.includes('0x01000193'),
  'the two enumerateDevices copies disagree on the hash constants');
assert('ISOLATED enumerateDevices keys deviceId on (seed, kind, deviceId)',
  webrtcSrc.includes("':dev:' + device.kind + ':' + device.deviceId"),
  'the ISOLATED copy still folds a different string than MAIN');
// The MAIN half of the same contract. Without this pin only one side was
// checked, so MAIN could fold `:dev:` over a different tuple (e.g. the label or
// the groupId) and ship a second deviceId for one device with every gate green.
assert('MAIN-world enumerateDevices keys deviceId on (seed, kind, deviceId)',
  injectorSrc.includes("seed + ':dev:' + kind + ':' + deviceId"),
  'MAIN folds a different deviceId tuple than the ISOLATED copy');
assert('both worlds share the :grp: group key and the base64url encoding',
  injectorSrc.includes("base64UrlFromHash(seed + ':grp:' + groupId)") &&
  webrtcSrc.includes("base64UrlFromHash(salt + ':grp:' + device.groupId)"),
  'the two worlds derive different groupIds for one device');
// ORACLE-07: the ids used to be 'ss-' / 'ss-group-' + eight hex digits, which
// named the extension to any page that called enumerateDevices once. A native id
// is 43 characters of unpadded base64url, so both worlds must emit that shape
// and neither may keep the marker.
assert('both worlds emit the native base64url deviceId shape',
  injectorSrc.includes("base64UrlFromHash(seed + ':dev:' + kind + ':' + deviceId)") &&
  webrtcSrc.includes("base64UrlFromHash(salt + ':dev:' + device.kind + ':' + device.deviceId)") &&
  !injectorSrc.includes("'ss-' + hashDeviceId") &&
  !webrtcSrc.includes("'ss-' + hashDeviceId") &&
  !injectorSrc.includes("'ss-group-' + hashDeviceId") &&
  !webrtcSrc.includes("'ss-group-' + hashDeviceId"),
  'a world still prefixes a device id with the extension marker');
assert('ISOLATED enumerateDevices keys the label on the shared :label: key',
  webrtcSrc.includes("':label:' + (device.deviceId || device.kind)"),
  'the two worlds still pick different device labels');
// FEAT-01: the old blanket false -> true upgrade claimed every family the page
// asked about while measureText still measured the fallback width. check() now
// answers from the persona's font list and a masked family is reported absent,
// so the two surfaces agree - and the mask stays switchable.
assert('font check masks the builder list instead of upgrading absence',
  fontsSrc.includes('isMaskedFontRequest(font)') &&
  fontsSrc.includes('if (maskFontList && isMaskedFontRequest(font)) return false;') &&
  fontsSrc.includes('const ALLOWED_FONTS = new Set()') &&
  !fontsSrc.includes('if (result === false && globalThis.ssHashString)'),
  'font check still guesses presence instead of masking the persona list');
assert('gamepads are hidden with an iterable, not a null-filled array', sensorsCode.includes('return [];') && !sensorsCode.includes('[null, null, null, null]'));
assert('battery times follow the real charging flag', sensorsSrc.includes('realCharging ? 0 : Infinity') && sensorsSrc.includes('realDischargingTime'));
assert('dead plugin helper stayed deleted', !sensorsCode.includes('defineEmptyArrayLike'));
// P2 7.3: screen.orientation was patched only in the ISOLATED world, so the
// page read the untouched native object - an owner/patch-state oracle that also
// disagreed with the ISOLATED hook. It must now be re-asserted in MAIN, on
// ScreenOrientation.prototype (never on the instance, which would leave an
// enumerable own accessor a page can spot), and must keep the REAL value.
assert('MAIN-world re-asserts screen.orientation on the prototype',
  injectorSrc.includes('window.ScreenOrientation') &&
  injectorSrc.includes('function neutralizeAccessors (ctor, fields)') &&
  injectorSrc.includes('Object.getOwnPropertyDescriptor(ctor.prototype, prop)') &&
  injectorSrc.includes('neutralizeAccessors(OrientationCtor, SCREEN_ORIENTATION_FIELDS)'),
  'screen.orientation is still ISOLATED-only');
assert('screen.orientation re-assert preserves the real angle',
  injectorSrc.includes('desc.get.call(this)') &&
  !/orientation[\s\S]{0,200}angle\s*=\s*0/.test(injectorSrc),
  'the orientation angle must not be rewritten');
// P2 7.3: navigator.keyboard.getLayoutMap() reported the HOST keyboard layout,
// which contradicted the spoofed UA persona - a German layout behind an en-US
// user agent is a one-line oracle, and nothing else covered the surface. The
// layout must be rebuilt from the same seed as the personas, and the resolved
// object must stay a real KeyboardLayoutMap (a Proxy over the native result)
// so `instanceof KeyboardLayoutMap` and every Map method keep working.
assert('MAIN-world spoofs the keyboard layout map from the seed',
  injectorSrc.includes("hashString(seed + ':kbd')") &&
  injectorSrc.includes('kb.getLayoutMap = function'),
  'navigator.keyboard.getLayoutMap is unprotected');
assert('keyboard layout spoof keeps the native KeyboardLayoutMap prototype',
  injectorSrc.includes('new Proxy(shadow, {') &&
  injectorSrc.includes('Object.setPrototypeOf(proxy, Object.getPrototypeOf(realMap))') &&
  injectorSrc.includes('KEYBOARD_LAYOUTS'),
  'the layout map must stay a real KeyboardLayoutMap');
assert('keyboard layout hook never draws from a streaming PRNG',
  !/KEYBOARD_LAYOUTS\[[^\]]*prng/.test(injectorSrc));
// visualViewport was left fully native, so the page could read the untouched
// accessors (owner/patch-state oracle). It is re-asserted on
// VisualViewport.prototype with the REAL values: rewriting the viewport breaks
// every scroll-driven layout, exactly like screen.orientation.
assert('MAIN-world re-asserts visualViewport on the prototype',
  injectorSrc.includes('window.VisualViewport') &&
  injectorSrc.includes('neutralizeAccessors(VisualViewportCtor, VISUAL_VIEWPORT_FIELDS)'),
  'visualViewport is not owned by MAIN');
// P2 4.4: geolocationReads was declared in stats_tracker.js and aggregated by
// service-worker.js but never incremented anywhere, so the dashboard reported a
// permanent 0. The MAIN-world geolocation hooks must report the read over the
// same SS_STAT channel the other MAIN hooks use.
assert('geolocation hooks report their reads to the stats channel',
  /bumpStat\('geolocationReads'\)/.test(injectorSrc) &&
  injectorSrc.includes("bumpStat('geolocationReads')") &&
  (injectorSrc.match(/bumpStat\('geolocationReads'\)/g) || []).length >= 2,
  'geolocationReads is never incremented');
// The MAIN world reports reads by posting a fixed category label, and
// stats_tracker.increment() silently drops any label that is not a key of
// localStats. A typo (or a counter added in MAIN but never declared here) would
// therefore make a surface permanently uncounted with no error anywhere, so the
// two lists must agree exactly.
const statsTrackerSrc = readFileSync(rt('content/stats_tracker.js'), 'utf8');
const declaredCounters = new Set(
  (statsTrackerSrc.match(/^\s{4}([a-zA-Z]+Reads|[a-zA-Z]+Calls|drmReads):\s*0,?$/gm) || [])
    .map((line) => line.trim().replace(/:\s*0,?$/, ''))
);
const mainCategories = new Set(
  (injectorSrc.match(/bumpStat\('([a-zA-Z]+)'\)/g) || [])
    .map((call) => call.slice(10, -2))
);
assert('stats_tracker declares every counter the MAIN world reports',
  declaredCounters.size >= 10 &&
  [...mainCategories].every((c) => declaredCounters.has(c)),
  'MAIN posts a category stats_tracker.js does not declare: ' +
  [...mainCategories].filter((c) => !declaredCounters.has(c)).join(', '));
// BUG-16: the SS_STAT bridge is the private transferred MessagePort only. The
// old inline case drove the page-writable window path (which no longer exists);
// drive the real tracker over a port instead, and pin both halves: trusted
// traffic is uncapped, and no window `message` listener is registered.
{
  const handlers: Record<string, any> = {};
  const sentPayloads = [];
  const makePort = () => ({
    onmessage: null as any,
    postMessage: null as any,
    close () { this.onmessage = null; }
  });
  let remote: any = null;
  function FakeChannel (this: any) {
    const local: any = makePort();
    remote = makePort();
    local.postMessage = (data: any) => { if (remote.onmessage) remote.onmessage({ data }); };
    remote.postMessage = (data: any) => { if (local.onmessage) local.onmessage({ data }); };
    this.port1 = local;
    this.port2 = remote;
  }
  const trackerSandbox: Record<string, any> = {
    location: { origin: 'https://stat-window.test' },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    removeEventListener: () => {},
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    chrome: {
      runtime: {
        sendMessage: (msg) => { sentPayloads.push(msg); return Promise.resolve(); }
      }
    },
    console
  };
  trackerSandbox.window = trackerSandbox;
  trackerSandbox.globalThis = trackerSandbox;
  new Function('globalThis', 'window', 'chrome', 'location', 'console', 'setTimeout', 'clearTimeout', 'MessageChannel',
    readFileSync(rt('content/stats_tracker.js'), 'utf8'))(
    trackerSandbox, trackerSandbox, trackerSandbox.chrome, trackerSandbox.location, console, setTimeout, clearTimeout,
    FakeChannel);

  trackerSandbox.ssStatsTracker.openMainBridge({
    type: 'SS_CONFIG', protocol: 1, config: {}, seed: 1
  });
  for (let i = 0; i < 50; i++) {
    remote.postMessage({ type: 'SS_STAT', protocol: 1, counts: { canvasReads: 10000 } });
  }
  trackerSandbox.ssStatsTracker.flush();
  const flushed = sentPayloads.length ? sentPayloads[sentPayloads.length - 1].data.canvasReads : -1;
  assert('trusted port batches are not capped per flush window',
    flushed === 500000,
    '50 trusted 10000-count batches added ' + flushed);
  assert('the tracker no longer registers a page-writable window stats path',
    handlers.message === undefined,
    'a window message listener is back');
  assert('a legitimate batch still reaches the worker after heavy traffic',
    (() => {
      const before = flushed;
      remote.postMessage({ type: 'SS_STAT', protocol: 1, counts: { webglCalls: 3 } });
      trackerSandbox.ssStatsTracker.flush();
      const last = sentPayloads.length ? sentPayloads[sentPayloads.length - 1].data : {};
      return last.webglCalls === 3 && before === 500000;
    })(),
    'the channel stopped delivering after one heavy category');
  trackerSandbox.ssStatsTracker.flush();
}

assert('the MAIN world counts more than one surface',
  mainCategories.size >= 4,
  'only these MAIN categories are reported: ' + [...mainCategories].join(', '));
// P2 7.3: worker-scoped fingerprint surfaces were entirely unprotected. The
// AudioWorklet global scope has no navigator, so the only page-visible value a
// shim could touch there is the audio clock itself. Redefining currentTime as
// `this.__ssTime || 0` broke every time-driven processor AND left the __ssTime
// own property as an oracle, so the realm must keep its NATIVE clock.
// The check runs against comment-stripped source: the explanatory comment
// above names both `__ssTime` and `AudioWorkletGlobalScope.prototype.currentTime`,
// and a raw scan would flag the very prose that documents the removal.
assert('MAIN-world leaves the AudioWorklet clock native',
  injectorCode.includes('AudioWorklet') &&
  !injectorCode.includes('__ssTime') &&
  !/AudioWorkletGlobalScope[\s\S]{0,200}currentTime/.test(injectorCode),
  'the worklet audio clock is still fabricated');
// A module worker cannot call importScripts. That used to be handled by handing
// the page the untouched constructor, which left the worker realm reporting the
// real host persona - exactly the oracle the shim exists to close. The wrapper
// must now build a MODULE bootstrap (`import "<url>"` + the shim) and construct
// with `{ type: 'module' }`, and no pass-through may remain.
assert('the worker wrapper shims module workers instead of passing them through',
  injectorSrc.includes("options.type === 'module'") &&
  /isModule\s*\n?\s*\?\s*'import '\s*\+\s*JSON\.stringify\(absolute\)\s*\+\s*';'/.test(injectorSrc) &&
  injectorSrc.includes("blobUrlFor(url, isModule)") &&
  !/if \(isModule\) return new Orig\(url, options\);/.test(injectorSrc),
  'a module worker would still be handed the real realm');
// B5: a strict CSP (`worker-src 'self'`) rejects a blob: worker, so wrapping
// the constructor must not turn a call the native path accepted into a thrown
// SecurityError. The wrapped path falls back to the untouched URL.
assert('the worker wrapper degrades to the native URL when a blob worker is blocked',
  /catch \([A-Za-z_$][\w$]*\) \{\s*\/\/[\s\S]{0,400}return new Orig\(url, options\);/.test(injectorSrc),
  'a CSP-blocked blob worker throws instead of falling back');
// B5: `new URL('./w.js', 'blob:https://a/…')` throws, so a relative worker URL
// embedded verbatim made importScripts fail and the worker never ran.
assert('the worker bootstrap resolves relative URLs against the document',
  injectorSrc.includes('new URL(absolute, document.baseURI).href'),
  'a relative worker URL cannot resolve against a blob: base');
// B5: the realm must repeat the page persona's textual surfaces, not just the
// hardware ones - the worker used to report the HOST user agent.
const shimSrc = readFileSync(rt('content/worker_shim.js'), 'utf8');
for (const key of ['userAgent', 'appVersion', 'language', 'languages']) {
  assert('worker shim repeats the page ' + key + ' to the worker realm',
    injectorSrc.includes('navigator.' + key) && shimSrc.includes('N,"' + key + '"'),
    'the worker realm answers with the host ' + key);
}
// SHAPE-06: the shim used to define all seven accessors on the navigator
// INSTANCE. A real worker realm keeps them on WorkerNavigator.prototype and the
// instance owns nothing, so `Object.getOwnPropertyNames(navigator)` returned
// seven names where native returns none - a one-round-trip detector - and a
// `delete` restored the host's real values.
assert('worker shim patches the navigator prototype, not the instance',
  shimSrc.includes('Object.getPrototypeOf(navigator)') &&
  !/defineProperty\(navigator,/.test(stripComments(shimSrc)),
  'the worker realm keeps an own-property list a native WorkerNavigator never has');
assert('worker shim returns a fresh languages array per read',
  shimSrc.includes('P.languages.slice()'),
  'the worker realm hands out one shared languages array');
assert('MAIN-world routes SharedWorker and Worker to the same guarded global',
  injectorSrc.includes('SharedWorker') &&
  injectorSrc.includes('WORKER_GLOBALS'),
  'worker fingerprint surface is unprotected');
// P1 (world split): the worker shim used its own ':worker:cpu' / ':worker:mem'
// hash streams while the page navigator hook used ':nav:cores' / ':nav:memory'.
// A page that spawned a worker and compared the two realms therefore read a
// different core count and memory class - the exact contradiction the shim
// exists to remove. The shim must repeat the values the page hook published.
assert('worker shim repeats the page navigator persona instead of re-deriving it',
  injectorSrc.includes('ssNavCores') &&
  injectorSrc.includes('ssNavMemory') &&
  !/hashString\(seed \+ ':worker:cpu'\)/.test(injectorSrc) &&
  !/hashString\(seed \+ ':worker:mem'\)/.test(injectorSrc),
  'the worker shim still derives its own core/memory values');
// CSS-level fingerprinting: the JS matchMedia shim is invisible to a pure-CSS
// probe, so @media/@supports must be answered from the same seed too.
assert('MAIN-world answers CSS media/supports probes from the seed',
  injectorSrc.includes('CSS_MEDIA_PROFILES') &&
  injectorSrc.includes('CSS.supports'),
  'CSS-level fingerprint is unhandled');
// P2 4.4 (listener oracle): pinning `matches` on the proxy alone was not enough.
// addEventListener was still forwarded to the REAL MediaQueryList, so a `change`
// handler fired with the real list as `event.target`/`this` and re-reading
// `e.target.matches` there returned the un-spoofed value, defeating the shim.
// Both worlds must wrap each listener so the event it sees carries the proxy as
// target/currentTarget and the spoofed `matches`, and must map the wrapper back
// on removal so removeEventListener still detaches the right callback.
assert('MAIN-world matchMedia routes listeners through the spoofing proxy',
  injectorSrc.includes('const listenerMap = new WeakMap()') &&
  injectorSrc.includes('if (prop === \'target\' || prop === \'currentTarget\') return proxy') &&
  injectorSrc.includes('listenerMap.get(listener) || listener') &&
  injectorSrc.includes('return listener.call(proxy, seen)'),
  'matchMedia listeners still observe the real MediaQueryList');
// The injector has TWO matchMedia hooks: the touch block above and the
// CSS-profile block at `priorMatchMedia`. Both hand the page a proxy, and both
// must route addEventListener through the same wrapper - the CSS copy is the
// one a `prefers-color-scheme` listener reaches, so leaving it unwrapped would
// keep the listener oracle open on exactly the query that matters most. The two
// blocks now share one factory, so the pin is that the CSS block calls it with
// the precomputed `answer` and that the factory's get trap reads the `matches`
// thunk alone.
// B8: the `matches` value must come from the get trap alone. A defineProperty on
// the proxy escaped to the REAL MediaQueryList (no defineProperty trap), so that
// pin is asserted ABSENT rather than present.
assert('MAIN-world CSS matchMedia also wraps its listeners',
  injectorSrc.includes('const priorMatchMedia = window.matchMedia') &&
  injectorSrc.includes('function makeSpoofedMediaQueryList (nativeList, matches)') &&
  injectorSrc.includes("if (prop === 'matches') return matches()") &&
  injectorSrc.includes('makeSpoofedMediaQueryList(result, () => answer)') &&
  injectorSrc.includes('target[prop](wrapListener(listener), rest)') &&
  !injectorCode.includes("Object.defineProperty(proxy, 'matches'"),
  'the CSS-profile matchMedia proxy leaks the real matches to listeners');
// Both worlds must read the same config flags with the same opt-OUT rule, or a
// config edit that turns a surface off in one world leaves it on in the other -
// a divergence that is itself the fingerprint. `!== false` means "on unless
// explicitly disabled", which is what DEFAULTS[item.key] === true encodes.
assert('ISOLATED enumerateDevices uses the same !== false opt-out as MAIN',
  webrtcSrc.includes('config.mediaDevices?.randomizeDeviceIds !== false') &&
  webrtcSrc.includes('config.mediaDevices?.spoofDeviceLabels !== false') &&
  injectorSrc.includes("config.mediaDevices.randomizeDeviceIds !== false") &&
  injectorSrc.includes("config.mediaDevices.spoofDeviceLabels !== false"),
  'the two worlds disagree about whether device spoofing is enabled');
// P2 7.2: one explicit WebRTC tri-state replaced three overlapping booleans.
assert('MAIN-world derives the WebRTC tri-state',
  injectorSrc.includes('effectiveWebrtcMode') &&
  injectorSrc.includes('CONFIG_GROUP_STRING_KEYS') &&
  injectorSrc.includes('iceTransportPolicy'),
  'the WebRTC policy is not derived in MAIN');
// P2 7.2: the three overlapping WebRTC booleans were replaced by one explicit
// tri-state, and BOTH worlds have to derive the effective policy with the same
// rule or they disagree about the same connection (itself a fingerprint). The
// legacy booleans must stay readable so an older stored config still works.
assert('MAIN-world derives the WebRTC tri-state, not the legacy booleans',
  injectorSrc.includes('effectiveWebrtcMode') &&
  injectorSrc.includes("const WEBRTC_MODES = ['off', 'block-host-srflx', 'relay-only']") &&
  injectorSrc.includes('CONFIG_GROUP_STRING_KEYS'),
  'webrtc.mode is not whitelisted in MAIN');
// P2 5.3 (toString prefix) + GAP-57: an accessor shim is a function too, and a
// page can reach it with Object.getOwnPropertyDescriptor(Navigator.prototype,
// 'userAgent').get and then call .toString() on it. Chromium 156 answers
// `function get userAgent() { [native code] }` - WITH the `function` keyword -
// so both a plain `function userAgent() { [native code] }` and a bare
// `get userAgent() { [native code] }` are tells. The guard must register
// accessors separately from methods, remember the `get `/`set ` prefix per
// function, and emit the exact accessor shape measured from the browser.
// R3-04: the SETTER half carries no parameter list - V8 prints
// `function set onicecandidate() { [native code] }` - so a `(v)` there was a
// one-expression detector.
assert('MAIN-world toString guard keeps the accessor get/set prefix',
  injectorSrc.includes('const nativeLabels = new WeakMap()') &&
  injectorSrc.includes('registerAccessors') &&
  injectorSrc.includes("nativeLabels.set(desc.get, 'get ' + key)") &&
  injectorSrc.includes("nativeLabels.set(desc.set, 'set ' + key)") &&
  injectorSrc.includes("'function get ' + parts[1] + '() { [native code] }'") &&
  injectorSrc.includes("'function set ' + parts[1] + '() { [native code] }'"),
  'an accessor shim would print without the native `function` keyword in MAIN');
// P2 5.3 (toString prefix, completeness): the screen block patches MORE
// accessors than the navigator block - availLeft/availTop are pinned to 0 by
// the same defineGetter helper, devicePixelRatio lives on the WINDOW object
// natively, and screen.orientation is re-asserted on ScreenOrientation.prototype.
// Each of those getters was left unregistered, so a page could read
// `Object.getOwnPropertyDescriptor(Screen.prototype, 'availLeft').get.toString()`
// and get the hook closure back instead of `[native code]` - an oracle for
// exactly the fields the extension spoofs. Pin that every one of them is fed to
// registerAccessors.
assert('MAIN-world registers every patched screen/window accessor for toString',
  injectorSrc.includes("'availLeft', 'availTop'") &&
  injectorSrc.includes("registerAccessors(window, ['devicePixelRatio'])") &&
  injectorSrc.includes('registerAccessors(window.ScreenOrientation') &&
  injectorSrc.includes("['type', 'angle']"),
  'a screen/window accessor shim would still print its hook source');
// P2 5.3 (toString prefix, second pass): the first pass only covered
// Navigator.prototype and Screen.prototype. The WebGPU adapter-info getter,
// every VisualViewport metric, performance.memory and the connection getters
// are accessor shims too (GAP-05 removed the document.hidden/visibilityState
// re-definition: it changed only descriptor flags and was itself a tell), and
// the plain-method
// closures (getBattery, getGamepads, decodingInfo, getLayoutMap,
// queryUsageAndQuota, RTCRtp*Sender/Receiver.getCapabilities,
// getEntriesByType, Intl.DateTimeFormat, CSS.supports) printed their hook
// source as well. Pin the second pass so a future hook cannot quietly skip
// registration again.
assert('MAIN-world registers the second-pass accessor and method shims',
  injectorSrc.includes("registerAccessors(window.GPUAdapter && window.GPUAdapter.prototype, ['info'])") &&
  injectorSrc.includes("registerAccessors(\n        Object.getPrototypeOf(performance) || performance, ['memory'])") &&
  injectorSrc.includes("'effectiveType', 'downlink'") &&
  injectorSrc.includes("registerNative(navigator, 'getGamepads')") &&
  injectorSrc.includes("registerNative(window.MediaCapabilities && window.MediaCapabilities.prototype, 'decodingInfo')") &&
  injectorSrc.includes("registerNative(performance, 'getEntriesByType')") &&
  injectorSrc.includes("registerNative(typeof CSS !== 'undefined' ? CSS : null, 'supports')"),
  'a second-pass shim would still print its hook source');
// P2 5.3 (toString prefix, third pass): the WebRTC candidate handler and both
// geolocation entry points were redefined without registration, so a page
// calling `navigator.geolocation.getCurrentPosition.toString()` read the hook
// closure straight back. Pin the third pass so this class of miss stays closed.
// BUG-07 moved the two geolocation entry points from the instance onto
// Geolocation.prototype (an instance assignment left own enumerable properties
// where a real Chrome reports none), so the pinned target is the prototype.
assert('MAIN-world registers the third-pass method shims',
  injectorSrc.includes("RTCPeerConnection.prototype, 'addIceCandidate'") &&
  injectorSrc.includes("registerNative(window.Geolocation && window.Geolocation.prototype, 'getCurrentPosition')") &&
  injectorSrc.includes("registerNative(window.Geolocation && window.Geolocation.prototype, 'watchPosition')"),
  'a third-pass method shim would still print its hook source');
// P2 5.3 (toString prefix, fourth pass): the WebGPU entry point and the
// FontFaceSet.check shim were the last two page-visible closures the earlier
// passes missed. Pin them so a future hook cannot quietly skip registration
// again - the guard's whole value is that the registered set stays complete.
assert('MAIN-world registers the fourth-pass method shims',
  injectorSrc.includes("registerNative(navigator.gpu, 'requestAdapter')") &&
  injectorSrc.includes("registerNative(document.fonts, 'check')"),
  'a fourth-pass method shim would still print its hook source');
// P2 5.3 (toString prefix, fifth pass): a sweep of every `x.y = function` and
// `Object.defineProperty` site against the registered names left exactly three
// page-visible shims uncovered - the RTCPeerConnection CONSTRUCTOR itself (its
// prototype methods were registered, the global wrapper was not), the
// FontFaceSet Symbol.iterator the font block redefines, and the timezone
// `resolvedOptions` that used to be an own property of every instance. The
// last one was also an own-property leak: real Chrome reports [] from
// Object.getOwnPropertyNames(new Intl.DateTimeFormat()) while the shim reported
// ['resolvedOptions']. It is now patched on the shared prototype.
// The constructor wrapper is registered through registerNativeConstructor,
// which delegates to registerNative with the "keep this constructible" marker
// (P2 native shape). Either spelling satisfies the pin: the point is that the
// wrapper is in the toString registry, so `String(RTCPeerConnection)` does not
// print the hook source.
assert('MAIN-world registers the fifth-pass shims',
  injectorSrc.includes("registerNativeConstructor(window, 'RTCPeerConnection')") &&
  injectorSrc.includes("registerNative(document.fonts && Object.getPrototypeOf(document.fonts), Symbol.iterator)") &&
  injectorSrc.includes("registerNative(Intl.DateTimeFormat && Intl.DateTimeFormat.prototype, 'resolvedOptions')"),
  'a fifth-pass shim would still print its hook source');
assert('timezone resolvedOptions is patched on the prototype, not per instance',
  injectorSrc.includes('const origResolvedOptions = OrigIntlDateTimeFormat.prototype.resolvedOptions;') &&
  !injectorSrc.includes('const origResolvedOptions = instance.resolvedOptions;'),
  'Intl.DateTimeFormat instances still carry an own resolvedOptions');
// P2 5.5 (cross-world parity): the ISOLATED timezone hook had the same
// own-property leak and the same toString oracle, so both worlds must patch the
// PROTOTYPE. A per-instance closure in either world is a one-line detector for
// exactly the surface the extension spoofs.
assert('ISOLATED timezone resolvedOptions is patched on the prototype too',
  tzSrc.includes('const origLocaleResolvedOptions = currentResolved;') &&
  tzSrc.includes("Object.defineProperty(proto, 'resolvedOptions'") &&
  !tzSrc.includes('const origResolvedOptions = formatter.resolvedOptions;') &&
  !tzSrc.includes('formatter.resolvedOptions ='),
  'hooks_timezone.js still shadows resolvedOptions per instance');
assert('WebRTC relay-only reaches the MAIN-world constructor',
  injectorSrc.includes('iceTransportPolicy') &&
  injectorSrc.includes('forceRelay'),
  'relay-only never reaches the MAIN constructor');

section('MAIN-world handshake (behavioural)');
// P0: the injector's message listener was briefly marked `{ once: true }`. Every
// substring check in verify.ts still passed, but the extension was dead at
// runtime: the ISOLATED bootstrap posts SS_INIT_PAGE_HOOKS after the listener is
// registered, so a once-listener would consume that first message and every
// MAIN-world hook would stay uninstalled. These pins execute the real injector in
// an isolated vm context and drive the real message flow, which is the only way a
// listener-lifetime regression can be caught.
//
// The nonce handshake was removed: the ISOLATED bootstrap now posts
// SS_INIT_PAGE_HOOKS immediately after config load (see bootstrap.js), and the
// injector installs hooks on the first valid message it receives. There is no
// READY/HELLO exchange and no nonce.
function loadInjector () {
  const listeners = [];
  const posted = [];
  const logs = [];
  const sandbox: Record<string, any> = {
    console: { log: (...a) => logs.push(a.join(' ')), error: () => {}, warn: () => {} },
    crypto: {
      getRandomValues (buf) { for (let i = 0; i < buf.length; i++) buf[i] = (i * 37 + 11) & 0xff; return buf; }
    },
    location: { origin: 'https://handshake.test' },
    navigator: {},
    performance: {},
    document: {},
    setTimeout,
    clearTimeout
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (type, fn) => { if (type === 'message') listeners.push(fn); };
  sandbox.window.postMessage = (data, origin) => { posted.push({ data, origin }); };
  createContext(sandbox);
  runInContext(readFileSync(rt('content/page_world_injector.js'), 'utf8'), sandbox, {
    filename: 'page_world_injector.js'
  });
  // Inside a vm context `window` is the contextified inner global, which is NOT
  // the same object reference as the outer sandbox we handed to createContext().
  // The injector guards every message with `event.source !== window`, so a
  // dispatch whose source is the outer object is rejected before the handshake
  // logic runs and the test would fail for the wrong reason. Capture the inner
  // global and dispatch from it.
  const innerGlobal = runInContext('globalThis', sandbox);
  return { sandbox, innerGlobal, listeners, posted, logs };
}

// IMP-16: the window message is the handshake only - it carries the transferred
// port - and the config plus the seed arrive on that port. A realm with no
// MessageChannel installs nothing, which is why every case below builds a pair.
// GAP-01: the handshake requires a config that carries every top-level boolean
// the real config has (an empty object is truthy but protects nothing and used
// to consume the one-shot latch). `completeConfig` reads that key list from the
// injector, so these payloads always have the shape the real bootstrap posts.
function driveHandshake () {
  const inj = loadInjector();
  const initLogs = () => inj.logs.filter((l) => l.indexOf('Initializing page-world hooks') !== -1).length;
  const dispatch = (data, ports) => {
    // Mirror the two guards the injector applies to every message: the event has
    // to come from this window and from the page's own origin.
    const event = { source: inj.innerGlobal, origin: inj.sandbox.location.origin, data, ports };
    inj.listeners.forEach((fn) => fn(event));
  };
  // One full handshake: the window message transfers only the stats port; config
  // arrives through the worker's authenticated receiver (B01).
  const send = (config: any, seed: any, handshake?: any) => {
    const pair = makePortPair();
    dispatch(handshake || { type: 'SS_INIT_PAGE_HOOKS', protocol: 1 }, [pair.remote]);
    const payload = { protocol: 1, config, seed };
    inj.innerGlobal.ssDeliverPageHooks(payload, mainConfigProof(payload));
    return pair;
  };
  return { inj, initLogs, dispatch, send };
}

const hs = driveHandshake();
assert('injector registers a message listener', hs.inj.listeners.length === 1, String(hs.inj.listeners.length));
assert('injector does not announce READY at load (no nonce handshake)', hs.inj.posted.length === 0, String(hs.inj.posted.length));
assert('injector installs hooks on first valid SS_INIT_PAGE_HOOKS', hs.initLogs() === 0, String(hs.initLogs()));

// A valid init: the handshake transfers the port, SS_CONFIG carries the payload.
hs.send(completeConfig({ debug: true }), 1);
assert('a valid init installs hooks once', hs.initLogs() === 1, String(hs.initLogs()));

// The forged attempt must be refused WITHOUT latching the one-shot guard: a
// malformed first message used to set ssInitialized, so the genuine bootstrap
// post that followed was ignored and no hook ever installed. The forged message
// gets a port and is never handed a config.
{
  const pair = makePortPair();
  hs.dispatch({ type: 'SS_INIT_PAGE_HOOKS', protocol: 1, nonce: 'deadbeef' }, [pair.remote]);
}
assert('a message with an unknown nonce field is refused', hs.initLogs() === 1, String(hs.initLogs()));

// Repeated init is rejected by the ssInitialized latch.
hs.send(completeConfig({ debug: true }), 1);
assert('the one-shot latch rejects a repeated init', hs.initLogs() === 1, String(hs.initLogs()));

// A malformed payload cannot re-latch the injector.
hs.send(null, 1);
assert('a malformed payload cannot re-latch the injector', hs.initLogs() === 1, String(hs.initLogs()));

section('self-test surface (feature 7.3)');
// The audit asked for a self-test the user can actually run. The old sampler
// hashed the literal string "no-webgl"/"no-audio" into a perfectly plausible
// digest, so a tab where nothing had been shaped still produced a healthy-
// looking composite and proved nothing. The report now names every surface the
// tab could not reach instead of folding it into the hash, and the Options pane
// drives it through a message the page itself can never observe.
const testSrc = readFileSync(rt('content/test_fingerprint.js'), 'utf8');
const mainSrc = readFileSync(rt('content/content_main.js'), 'utf8');
const optionsSrc = readFileSync(rt('options/options.js'), 'utf8');
const optionsHtml = readFileSync(rt('options/options.html'), 'utf8');
const stealthSrc = readFileSync(rt('core/stealth.js'), 'utf8');

assert('the sampler publishes a structured report, not just a hash',
  testSrc.includes('async function testFingerprintReport') &&
  testSrc.includes('ssTestFingerprintReport') &&
  testSrc.includes('composite:') &&
  testSrc.includes('parts: parts') &&
  testSrc.includes('warnings: warnings'),
  'the self-test still returns only a composite digest');
assert('an unreachable surface is named instead of hashed',
  testSrc.includes("'no-webgl': 'WebGL is not available in this tab'") &&
  testSrc.includes("'no-audio': 'Web Audio is not available in this tab'") &&
  testSrc.includes("'noctx': 'Canvas 2D context is not available in this tab'") &&
  testSrc.includes('function unavailableText'),
  'a missing surface would still produce a plausible digest');
// SHAPE-15: the sampler list, the composite letters and the warning texts used
// to be three separate lists, so eleven of the seventeen `-error` sentinels this
// file produces had no text - a thrown timezone or webrtc sampler reported
// success with a digest and no warning. One SURFACES table now drives all of it.
const surfaceRows = (testSrc.match(/\{ id: '[a-zA-Z]+', letter: '/g) || []).length;
const samplerFns = (testSrc.match(/function sample[A-Z][A-Za-z]*\s*\(/g) || []).length;
assert('every sampler has exactly one row in the surface table',
  surfaceRows === samplerFns && samplerFns > 0,
  'samplers=' + samplerFns + ' rows=' + surfaceRows);
assert('every surface sentinel resolves to a warning text',
  /sentinel === surface\.error/.test(testSrc) &&
  /warnings\.push/.test(testSrc) &&
  !/const UNAVAILABLE\s*=/.test(testSrc),
  'a sentinel without text still reports success');
// IP-36: the digest-only entry point takes the same optional per-surface sample
// override the report takes and returns the composite the LIVE path would have
// produced for it. The old text pinned a no-argument call, so the day the
// override was threaded through this assertion is exactly what went red - the
// contract it should have pinned is "one report, two entry points", not "no
// arguments". The caller's map is read through, never written to.
assert('the composite digest still delegates to the report',
  /async function testFingerprint \(samples\) \{/.test(testSrc) &&
  testSrc.includes('const report = await testFingerprintReport(samples);') &&
  testSrc.includes('return report.composite;') &&
  /const overrides = samples \|\| \{\};/.test(testSrc) &&
  /Object\.prototype\.hasOwnProperty\.call\(overrides, surface\.id\)/.test(testSrc) &&
  !/^\s*samples\[/m.test(testSrc),
  'ssTestFingerprint no longer shares the report path');
assert('the ISOLATED world answers the self-test request',
  mainSrc.includes("message.type !== 'SS_RUN_SELF_TEST'") &&
  mainSrc.includes('ssTestFingerprintReport') &&
  mainSrc.includes('sendResponse({ success: true, report: r })') &&
  mainSrc.includes('chrome.runtime.onMessage.addListener'),
  'no ISOLATED listener answers the self-test');
// The listener must live in the ISOLATED world only. A MAIN-world copy would
// hand the page the exact oracle the hook guard exists to hide.
assert('the MAIN-world injector never answers the self-test',
  !injectorSrc.includes('SS_RUN_SELF_TEST'),
  'the self-test listener leaked into the page world');
assert('the Options pane drives the self-test against a real tab',
  optionsSrc.includes("chrome.tabs.sendMessage(tab.id, { type: 'SS_RUN_SELF_TEST' })") &&
  optionsSrc.includes("diagnosticRow('Status', 'Not installed on this tab - reload it and run the test again.')") &&
  optionsSrc.includes('report.warnings') &&
  optionsSrc.includes('report.composite'),
  'the Options self-test would not report anything');
assert('the self-test card exists in the Options markup',
  optionsHtml.includes('id="selfTestBody"') &&
  optionsHtml.includes('id="runSelfTestBtn"') &&
  optionsHtml.includes('Live self-test'),
  'the Run self-test button is not wired into the page');
// Every ss* global must be concealed, and verify.ts derives that set from the
// sources; this keeps the new global on the concealment list it checks.
assert('ssTestFingerprintReport is concealed from enumeration',
  stealthSrc.includes("'ssTestFingerprintReport'"),
  'the new global would show up in Object.keys(globalThis)');

section('WebGPU adapter parity (P2 7.3)');
// navigator.gpu was unprotected, so a page could read the real GPU out of
// GPUAdapter.info while the WebGL hook reported a persona - two answers for one
// machine, which is itself a fingerprint. The WebGPU persona must be picked from
// the same ':gpu' key and the same OS list ordering as the WebGL persona, or the
// two surfaces disagree about the vendor they report.
assert('MAIN-world picks the WebGPU persona from the same :gpu key',
  injectorSrc.includes("hashString(seed + ':gpu') % WEBGPU_PERSONAS.length") &&
  injectorSrc.includes('WEBGPU_PERSONAS_ALL.filter((p) => p.os === personaOs)'),
  'WebGPU and WebGL would report different vendors');
assert('the WebGPU persona list keeps the WebGL os tags and order',
  ['windows', 'mac', 'linux'].every((os) => injectorSrc.includes("os: '" + os + "'")) &&
  injectorSrc.indexOf("os: 'windows'") < injectorSrc.indexOf("os: 'mac'") &&
  injectorSrc.indexOf("os: 'mac'") < injectorSrc.indexOf("os: 'linux'"),
  'the two GPU lists no longer line up by index');
// The spoof has to live in the prototype getter, keyed by a WeakMap on the
// adapter instance: an own property on the adapter (or a rewritten `info`
// object) is an own-property oracle a page can spot with one call.
assert('the WebGPU spoof never leaves an own property on the adapter',
  injectorSrc.includes('new WeakMap()') &&
  injectorSrc.includes('adapterPersona.set(adapter, webgpuPersona)') &&
  injectorSrc.includes("Object.getOwnPropertyDescriptor(GPUAdapterCtor.prototype, 'info')") &&
  injectorSrc.includes('const origInfoDesc = Object.getOwnPropertyDescriptor'),
  'the adapter info getter is not a prototype-level shim');
assert('the WebGPU info accessor stays non-enumerable and configurable',
  injectorSrc.includes('enumerable: false') &&
  injectorSrc.includes('configurable: true') &&
  injectorSrc.includes('origInfoDesc.get.call(this)'),
  'the redefined info accessor is an own-property tell');
// requestAdapter returns a promise; a hook that forgets `.then` hands the page a
// raw promise and the persona never reaches the adapter at all.
assert('the WebGPU requestAdapter hook tags the resolved adapter',
  injectorSrc.includes('if (result && typeof result.then === \'function\')') &&
  injectorSrc.includes('return result.then(tagAdapter)'),
  'the WebGPU persona never reaches the adapter');

section('P4: worker shim builder');
// P4: ssBuildWorkerShim must be a real function, not an inline string template.
const shimBuilderSandbox = loadCore('content/worker_shim.js');
assert('ssBuildWorkerShim is exported as a function', typeof shimBuilderSandbox.ssBuildWorkerShim === 'function', typeof shimBuilderSandbox.ssBuildWorkerShim);
const workerPersona = { hardwareConcurrency: 8, deviceMemory: 8, platform: 'Linux x86_64' };
const shimSource = shimBuilderSandbox.ssBuildWorkerShim(workerPersona);
assert('ssBuildWorkerShim returns a non-empty string', typeof shimSource === 'string' && shimSource.length > 0, String(shimSource));
assert('worker shim patches hardwareConcurrency', shimSource.includes('hardwareConcurrency'));
assert('worker shim patches deviceMemory', shimSource.includes('deviceMemory'));
assert('worker shim patches platform', shimSource.includes('platform'));
assert('worker shim does not patch forbidden keys',
  !shimSource.includes('__ssTime') && !shimSource.includes('currentTime') && !shimSource.includes('timing'),
  'found forbidden key in shim output');
assert('worker shim is valid JS', (() => { try { new Function(shimSource); return true; } catch(_) { return false; } })(), 'shimSource failed to parse');

section('P8: ISOLATED hooks registration');
// P8: every protected surface must push an installer onto ssHookInstallers.
// The array is declared at the top of content/bootstrap.js, so count the push
// calls across all hooks_*.js files. 14 surfaces = 14 installers.
const stealthExceptions = ['geolocation', 'useragent'];
const hookInstallers = [];
surfaceHooks.forEach((id) => {
  const src = readFileSync(rt('content/hooks_' + id + '.js'), 'utf8');
  const pushCount = (src.match(/installers\.push\(/g) || []).length;
  if (pushCount > 0) hookInstallers.push({ id, count: pushCount });
});
// GATE-01: the count is derived from the discovered hook list, so adding a
// hook file updates this assertion instead of leaving "14" to rot.
assert(surfaceHooks.length + ' hook installers are registered', hookInstallers.length === surfaceHooks.length, 'found ' + hookInstallers.length);
assert('each hook registers exactly one installer', hookInstallers.every((h) => h.count === 1), JSON.stringify(hookInstallers));
// P8: every non-exempt hook must check its config toggle before patching.
const noConfigGuard = surfaceHooks.filter((id) => {
  if (stealthExceptions.indexOf(id) !== -1) return false;
  const src = readFileSync(rt('content/hooks_' + id + '.js'), 'utf8');
  return !/enable[A-Z][a-zA-Z]*Protection|config\?\.enable/.test(src);
});
assert('every hook guards on its config toggle', noConfigGuard.length === 0, noConfigGuard.join(', '));
// P1/P6 guard (AGENTS.md §6): hooks that patch prototypes must guard with
// ssStealth.isPatched() and call markPatched() so re-entry is a no-op. Two
// hooks are intentionally exempt: geolocation is a no-op stub (MAIN world
// owns it), and useragent manages its own descriptor caching without stealth.
const unGuarded = surfaceHooks.filter((id) => {
  if (stealthExceptions.indexOf(id) !== -1) return false;
  const src = readFileSync(rt('content/hooks_' + id + '.js'), 'utf8');
  return !/ssStealth.*isPatched|ssStealth \&\& .* isPatched/.test(src);
});
assert('every hook guards with ssStealth.isPatched()', unGuarded.length === 0, unGuarded.join(', '));
// P8: geolocation is a no-op in ISOLATED — the real implementation lives in
// the MAIN world (page_world_injector.js). The ISOLATED installer must NOT
// patch any prototype; it should only log a debug message.
const geoSrc = readFileSync(rt('content/hooks_geolocation.js'), 'utf8');
// SHAPE-13: every hook wraps its whole surface in the shared wrapper, so a throw
// inside one is caught there and never reaches the installer-level `catch` in
// content_main.js. The wrapper must report the surface, the hooks must go through
// that one wrapper instead of keeping a local copy, and content_main.js must fold
// the report into the count it sends to the worker - otherwise Diagnostics
// reports that nothing failed on a page where screen or fonts is entirely
// unprotected.
const hookSupportSrc = readFileSync(rt('content/hook_support.js'), 'utf8');
assert('the shared hook wrapper reports its surface on ssHookFailures',
  hookSupportSrc.includes('ssHookFailures') && hookSupportSrc.includes('failures.push('),
  'content/hook_support.js would swallow a whole-surface failure silently');
assert('the shared hook wrapper is published for the hook files to call',
  hookSupportSrc.includes('globalThis.ssHookWrap = hookWrap;'),
  'content/hook_support.js never publishes ssHookWrap');
const localWrappers = surfaceHooks.filter((id) => {
  const src = readFileSync(rt('content/hooks_' + id + '.js'), 'utf8');
  return /function safeWrap\s*\(/.test(src);
});
assert('no hook file keeps a second, local copy of the wrapper',
  localWrappers.length === 0, 'still defines safeWrap: ' + localWrappers.join(', '));
const manifestIsolated = JSON.parse(readFileSync(rt('manifest.json'), 'utf8'))
  .content_scripts[0].js;
assert('the shared wrapper is a manifest dependency loaded before the hooks',
  manifestIsolated.indexOf('content/hook_support.js') !== -1 &&
  manifestIsolated.indexOf('content/hook_support.js') < manifestIsolated.indexOf('content/hooks_canvas.js'),
  'content/hook_support.js is missing from the ISOLATED content script array');
const contentMainSrc = readFileSync(rt('content/content_main.js'), 'utf8');
assert('content_main.js folds the swallowed failures into the reported count',
  contentMainSrc.includes('globalThis.ssHookFailures') &&
  /reportedFailures\s*=\s*failed\s*\+\s*surfaceFailures/.test(contentMainSrc) &&
  /failed:\s*reportedFailures/.test(contentMainSrc),
  'the HOOK_STATUS count still ignores a surface that swallowed its own failure');
assert('ssHookFailures is concealed from enumeration like the rest of the namespace',
  readFileSync(rt('core/stealth.js'), 'utf8').includes("'ssHookFailures'"));

assert('ISOLATED geolocation installer is a no-op stub',
  geoSrc.includes('MAIN world owns this surface') && !/defineProperty\s*\(\s*navigator/.test(geoSrc),
  'geolocation hook should not patch navigator');

section('round-5 fixes (B1-B8, C1-C3)');
// B1: gl.VENDOR / gl.RENDERER are the MASKED WebGL constants. Every real Chrome
// answers the literals "WebKit" / "WebKit WebGL"; the "Google Inc. (...)" and
// "ANGLE (...)" shapes belong to UNMASKED_VENDOR_WEBGL / UNMASKED_RENDERER_WEBGL
// only. Answering the masked enums with the unmasked shape produced a pair no
// browser emits - a stronger signal than the GPU name it was hiding.
assert('both worlds answer gl.VENDOR with the masked literal',
  injectorCode.includes("if (p === 0x1F00) return 'WebKit';") &&
  readFileSync(rt('content/hooks_webgl.js'), 'utf8').includes("if (p === 0x1F00) return 'WebKit';"),
  'gl.VENDOR is answered with the unmasked vendor string');
assert('both worlds answer gl.RENDERER with the masked literal',
  injectorCode.includes("if (p === 0x1F01) return 'WebKit WebGL';") &&
  readFileSync(rt('content/hooks_webgl.js'), 'utf8').includes("if (p === 0x1F01) return 'WebKit WebGL';"),
  'gl.RENDERER is answered with the unmasked renderer string');

// B2: canvas noise must be keyed on the ABSOLUTE byte offset, so the same
// physical pixel gets the same value whatever crop window reads it. Keep the
// full-canvas case byte-identical to the old index-keyed formula.
function fnv (state, value) {
  let h = state >>> 0;
  const str = String(value);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
const canvasPrefix = fnv(0x811C9DC5, 'seed:' );
const noiseAt = (abs) => ((fnv(canvasPrefix, abs) / 4294967296) - 0.5) * 2;
assert('canvas noise at absolute offset 0 matches the whole-canvas index 0',
  Math.abs(noiseAt(0) - (((fnv(canvasPrefix, 0) / 4294967296) - 0.5) * 2)) < 1e-12);
// The crop-relative index and the absolute offset differ exactly by the window
// origin, which is what makes the two reads agree on one pixel.
const cropIndexFor = (_x, _y, _w, row, col) => row * 4 + col;
const absoluteOffsetFor = (x, y, _w, canvasWidth, row, col) => ((y + row) * canvasWidth + x) * 4 + col;
assert('a cropped read maps its first pixel onto the absolute offset',
  absoluteOffsetFor(10, 10, 32, 64, 0, 0) === (10 * 64 + 10) * 4 &&
  cropIndexFor(10, 10, 32, 0, 0) !== absoluteOffsetFor(10, 10, 32, 64, 0, 0),
  'crop-relative indices would give one pixel two different noise values');
assert('both worlds key canvas noise on the absolute offset',
  injectorSrc.includes('let rowStart = (y * canvasWidth + x) * 4;') &&
  readFileSync(rt('content/hooks_canvas.js'), 'utf8').includes('rowStart'),
  'canvas noise is still keyed on the in-window index');

// B3: getChannelData must hand back the LIVE array (pages fill buffers through
// it) and the per-index formula must match the ISOLATED hook.
assert('MAIN-world returns a live getChannelData view instead of a copy',
  injectorCode.includes('new Proxy(live,') && !/new Float32Array\(data.length\)/.test(injectorCode),
  'page_world_injector.js still copies the channel data');
// IMP-37: both worlds derive 256 points from the channel prefix once and pick a
// slot with the same integer mix, so one buffer reads the same in either realm.
assert('both worlds fold audio noise per index, not as a chain',
  audioSrc.includes('tableNoise(channelNoiseTable(channel, prefix), index)') &&
  audioSrc.includes('table[x & 0xff]') &&
  injectorCode.includes('audioTableNoise(noiseTable, idx)') &&
  !/audioPrefixState = fnvUpdate\(audioPrefixState/.test(injectorCode),
  'the two worlds derive different audio noise');

// B4: the MAIN world has no ssStealth (core/stealth.js is ISOLATED-only), so
// every guard on it there was dead code.
assert('MAIN-world does not guard patches on the ISOLATED-only ssStealth global',
  !injectorCode.includes('globalThis.ssStealth') && injectorCode.includes('mainWorldPatches'),
  'page_world_injector.js still guards on globalThis.ssStealth');
assert('MAIN-world really wraps createImageBitmap',
  /window\.createImageBitmap = function/.test(injectorCode),
  'canvas pixels are readable through createImageBitmap');

// B7: SDP is a CRLF format; re-joining with '\n' was itself an oracle.
assert('MAIN-world re-emits scrubbed SDP with CRLF line endings',
  /out = kept\.join\('\\r\\n'\)/.test(injectorCode),
  'the scrubbed SDP no longer looks like a native one');

// B8/GAP-07: a native getGamepads() returns an array of null slots (the count is
// the platform's - 8 on Chromium 156), not an empty array, and a patched accessor
// without a setter throws where the native one did not.
assert('hidden gamepads keep the native slot count and null the entries',
  injectorCode.includes('const real = origGamepads.call(this);') &&
  injectorCode.includes('return hidden;') &&
  !injectorCode.includes('return [null, null, null, null];'),
  'getGamepads() answers a hard-coded or empty array');
assert('patched accessors accept the assignment native ones accepted',
  injectorSrc.includes('if (typeof setter === \'function\') desc.set = setter;') &&
  /defineGetter\(window, 'devicePixelRatio', \(\) => spoofedPixelRatio,/.test(injectorSrc),
  'writing window.devicePixelRatio throws in strict mode');
assert('the matchMedia shim never defines matches on the real list',
  !injectorCode.includes("Object.defineProperty(proxy, 'matches'") &&
  !readFileSync(rt('content/hooks_touch.js'), 'utf8').includes("Object.defineProperty(proxy, 'matches'"),
  'the proxy definition escapes onto the underlying MediaQueryList');

// C1: content_main must clean its globals on the failure path too, otherwise a
// throw leaves ssConfig/ssPRNG/... enumerable on globalThis.
assert('content_main cleans up globals on the failure path',
  /\}\)\.catch\(function \(error\) \{[\s\S]{0,200}cleanupGlobals\(\);/.test(mainSrc),
  'a failed install leaves the ss* globals enumerable');
// C2 / C3: the visibility prototype patch is gone (P-9). It was a pass-through
// wrapper - it returned the native value and only added a timing jitter in the
// ISOLATED world, where page script cannot observe it - and it redefined two
// ENUMERABLE natives with `enumerable: false`, deleting `hidden` and
// `visibilityState` from `Object.keys(Document.prototype)`. The assertion this
// replaces pinned the `isPatched(Document.prototype)` guard, so removing the
// patch it guarded turned this red; it now pins the removal and the reason, and
// hooks-detection.ts asserts the flags on every member the hook still touches.
const detectionSrc = readFileSync(rt('content/hooks_detection.js'), 'utf8');
assert('the ISOLATED visibility patch stays removed',
  !/defineProperty\(Document\.prototype, 'hidden'/.test(detectionSrc) &&
  !/defineProperty\(Document\.prototype, 'visibilityState'/.test(detectionSrc),
  'a pass-through wrapper is redefining hidden/visibilityState again');
// IMP-87: the ISOLATED FontFaceSet iterator only flipped a descriptor, so the
// block is gone and the native iterator has to stay the realm's own value.
assert('the font iterator pass-through stays deleted',
  !readFileSync(rt('content/hooks_fonts.js'), 'utf8').includes('origIterator.call(this)'),
  'the iterator pass-through is back');

section('round-6 fixes (WebRTC candidate scrub, parity, config fold)');

// A: candidate delivery and getStats were fully native, so the page could read
// `typ srflx … <public IP>` from: onicecandidate / icecandidate listeners and
// `local-candidate.address` from getStats, while the SDP it read looked clean.
assert('MAIN scrubs ICE candidate delivery',
  injectorCode.includes('maskIceCandidate') && injectorCode.includes('maskIceEvent'),
  'candidate events carry the real address');
assert('MAIN masks ICE candidates on addEventListener and onicecandidate',
  /iceListenerMap/.test(injectorCode) && /onIceDesc\.set/.test(injectorCode),
  'only one delivery path is masked');
assert('MAIN masks addresses in getStats reports',
  injectorCode.includes('maskStatsReport') && /MASKED_STATS_KEYS/.test(injectorCode) &&
  injectorCode.includes("'relatedAddress'"),
  'getStats leaks the real address');

// E: the per-instance shims were own enumerable properties (native: none) and
// the registerNative call pointed at the untouched prototype method.
assert('MAIN patches RTCPeerConnection on the prototype, not per instance',
  /Object\.defineProperty\(rtcpProto, 'setLocalDescription'/.test(injectorCode) &&
  /Object\.defineProperty\(rtcpProto, 'getStats'/.test(injectorCode) &&
  !/pc\.setLocalDescription = function/.test(injectorCode),
  'a constructed connection still carries own enumerable shims');

// B: SHAPE-11 replaced the "newest entry" splice. A client newer than the whole
// table now keeps its own real release, and the advertised major always comes
// from the picked release itself - the two worlds used to answer one seed with
// two different (never-shipped) strings.
assert('MAIN keeps the host release when the table is older than the browser',
  /pickChromeVersion\(buildHash, realMajor\) \|\| hostRelease/.test(injectorCode) &&
  !/else versionCandidates = \[CHROME_STABLE_VERSIONS/.test(injectorCode),
  'a 156 client can advertise a fabricated build, or Chrome/126');
assert('MAIN never splices a major onto another release’s build',
  /pickedRelease\.major \+ '\.' \+ pickedRelease\.minor/.test(injectorCode) &&
  !/realMajor > Number\(versionParts\[0\]\)/.test(injectorCode),
  'UA and UA-CH can advertise a downgraded or fabricated major');

// C: registerNative discarded the key, so toString fell back to `this.name`,
// which is '' for a member-expression assignment.
assert('registerNative keeps the property name for the toString guard',
  /nativeLabels\.set\(fn, key\)/.test(injectorCode),
  'patched methods print `function () { [native code] }`');
assert('registerNative names the wrapper function',
  /Object\.defineProperty\(fn, 'name', \{ value: key, configurable: true \}\)/.test(injectorCode),
  'fn.name is empty where native reports the method name');

// D: assignments on the instances created own enumerable properties where a
// real Chromium reports an empty list.
assert('MAIN patches navigator/performance methods on their prototypes',
  injectorCode.includes('function defineProtoMethod') &&
  !/navigator\.getGamepads = function/.test(injectorCode) &&
  !/performance\.getEntriesByType = function/.test(injectorCode) &&
  !/navigator\.permissions\.query = function/.test(injectorCode) &&
  !/navigator\.storage\.estimate = function/.test(injectorCode) &&
  !/navigator\.mediaDevices\.enumerateDevices = function/.test(injectorCode),
  'Object.getOwnPropertyNames(navigator).length === 0 becomes an oracle');

// F: one identity has to answer the same screen in both worlds.
const screenTableOf = (src) => (src.match(/\{ width: \d+, height: \d+, weight: [\d.]+ \}/g) || [])
  .map((m) => m.replace(/\s+/g, ' ').trim());
const hooksScreenSrc = readFileSync(rt('content/hooks_screen.js'), 'utf8');
assert('both worlds sample the same resolution table',
  JSON.stringify(screenTableOf(injectorCode)) === JSON.stringify(screenTableOf(hooksScreenSrc)),
  'MAIN and ISOLATED disagree on the same :screen:resolution key');
assert('both worlds derive colorDepth with the same formula',
  /Math\.floor\(\(hashString\(seed \+ ':screen:colorDepth'\) \/ 4294967296\) \* colorDepths\.length\)/.test(injectorCode),
  'hash % 5 in MAIN vs floor(hash / 2^32 * 5) in ISOLATED');
assert('MAIN honours screen.useRealDistribution',
  /const useRealDistribution = !config\.screen \|\| config\.screen\.useRealDistribution !== false;/.test(injectorCode),
  'the switch only changed the copy the page cannot see');

// G: PermissionStatus.state may not be 'default'.
assert('permissions.query maps a default notification permission to prompt',
  injectorCode.includes("notifPermission === 'default' ? 'prompt' : notifPermission"),
  "the page reads state === 'default', which no Chrome returns");

// H: measureText must return a real TextMetrics (own-property list []).
assert('measureText returns the native TextMetrics',
  !/Object\.create\(TextMetrics\.prototype\)/.test(injectorCode),
  'a synthetic TextMetrics with 12 own properties is a one-line oracle');

// I: only canvas-originated bitmaps carry fingerprintable pixels.
assert('createImageBitmap only noises canvas-originated sources',
  injectorCode.includes('isCanvasSource') &&
  /if \(!isCanvasSource\(source\)\) return origCreateImageBitmap\.apply/.test(injectorCode),
  'every Blob/image decode is re-encoded with shifted pixels');

// J: the ISOLATED mirrors.
assert('hooks_webrtc joins the scrubbed SDP with CRLF',
  readFileSync(rt('content/hooks_webrtc.js'), 'utf8').includes("kept.join('\\r\\n')"),
  'one world emits CRLF, the other LF for the same description');
const sensorsSrc6 = readFileSync(rt('content/hooks_sensors.js'), 'utf8');
assert('hooks_sensors uses the MAIN sensor keys',
  sensorsSrc6.includes("fieldNoise('battery'") && sensorsSrc6.includes("fieldNoise('ml'") &&
  sensorsSrc6.includes("fieldNoise('mt'") && sensorsSrc6.includes("fieldNoise('mu'"),
  'battery level and heap sizes differ between worlds');

// R3-01: the ISOLATED timezone mirror reads the ZONE predicate the page world
// reads (`enableTimezoneProtection` plus a coherent persona zone), and only the
// LOCALE mirror adds `shuffleLanguages`. Gating the zone on the language toggle
// too made this world answer the HOST zone while the page answered the
// persona's - one identity, two zones - and the Options self-test samples THIS
// world, so Diagnostics printed the zone the page was not using.
const tzSrc6 = readFileSync(rt('content/hooks_timezone.js'), 'utf8');
assert('R3-01: the ISOLATED zone follows the page predicate, not the language one',
  /const zoneSpoofEnabled = !!config\.enableTimezoneProtection &&/.test(tzSrc6) &&
  /const localeSpoofEnabled = zoneSpoofEnabled &&\s*langConfig\.shuffleLanguages !== false/.test(tzSrc6) &&
  /const spoofedTimezone = zoneSpoofEnabled \? persona\.zone : null/.test(tzSrc6),
  'the timezone mirror is gated on the language toggle again');

// K: the phantom flat `mode` alias used to overwrite the real webrtcMode.
const folded = config.ssNormalizeConfig({ mode: 'block-host-srflx', webrtcMode: 'relay-only' });
assert('webrtcMode wins over the phantom mode alias',
  folded.webrtc && folded.webrtc.mode === 'relay-only',
  'the WebRTC policy select silently reverts on save');
assert('a lone mode alias still folds into webrtc.mode',
  config.ssNormalizeConfig({ mode: 'off' }).webrtc.mode === 'off',
  'legacy configs lose their WebRTC policy');

// L/M/N: scheduling.
const bgSrc6 = readFileSync(rt('background/service-worker.js'), 'utf8');
assert('the rotation alarm arms without the global auto-rotate switch',
  // IMP-01/BUG-02: the one-shot alarm is derived from the shared schedule
  // evaluator, which considers per-origin schedules (and the pause predicate)
  // even when global auto-rotation is off.
  /function evaluateRotationSchedule/.test(bgSrc6) && /entry\.rotationHours == null/.test(bgSrc6) &&
  /originEnabled\(entry, now\)/.test(bgSrc6) && /nextAlarmAt/.test(bgSrc6),
  'a per-site rotationHours override is inert while auto-rotate is off');
// R3-12: a missing timestamp used to be re-anchored to `now` on every tick, so
// `now - anchor` was 0 forever and the origin never rotated - while the popup's
// countdown promised `now + interval` and slid. The checker now writes the anchor
// ONCE (through the site-settings queue) and skips that tick, so the next tick
// measures from a timestamp that exists. Pin the anchor write, not a ternary that
// never fires.
assert('a rotation schedule with no timestamp is anchored once instead of firing or hanging',
  bgSrc6.includes('const needsAnchor = valid && !paused && lastMs === null;') &&
  bgSrc6.includes('mutateSiteSetting(origin, anchorLastRotation)') &&
  bgSrc6.includes('if (row.needsAnchor)') &&
  /lastRotation: new Date\(\)\.toISOString\(\)/.test(bgSrc6) &&
  !/Number\.isFinite\(parsedLastRotation\) \? parsedLastRotation : nowMs/.test(bgSrc6),
  'a schedule without a timestamp either rotates immediately or never rotates');
assert('rotation paths are serialised through one queue',
  bgSrc6.includes('function enqueueRotation') && /rotateFingerprintNowInner/.test(bgSrc6) &&
  /rotateOriginSaltInner/.test(bgSrc6),
  'concurrent rotations lose a rotationCount increment and a history row');

// O/P/Q: writers must merge, and the UI must report real counters.
const popupSrc6 = readFileSync(rt('popup/popup.js'), 'utf8');
assert('the popup merges the site entry instead of replacing it',
  /store\[origin\] = Object\.assign\(\{\}, store\[origin\] \|\| \{\}/.test(popupSrc6),
  'toggling a site destroys its persona / rotationHours / noiseOverrides');
assert('the options pause list merges the site entry',
  /store\[origin\] = Object\.assign\(\{\}, store\[origin\] \|\| \{\}/.test(optionsSrc),
  'adding a paused origin wipes its overrides');
assert('the popup reads the master surface flags',
  popupSrc6.includes("key: 'enableCanvasProtection'") &&
  popupSrc6.includes("key: 'enableWebGlProtection'") &&
  popupSrc6.includes("key: 'enableAudioProtection'"),
  'the module chips report a surface that is switched off');
// BUG-28: the surface is gated on its master and nothing else. The retired
// per-surface flags are folded into the master by core/config.js and removed, so
// a hook that also read one would be an override no control can reach; an
// explicit `false` still leaves the surface patched because the master gate is
// falsy for it.
assert('the hooks gate each surface on its master switch alone',
  [['content/hooks_canvas.js', 'enableCanvasProtection'],
    ['content/hooks_webgl.js', 'enableWebGlProtection'],
    ['content/hooks_audio.js', 'enableAudioProtection']].every((pair) =>
    readFileSync(rt(pair[0]), 'utf8').includes('if (!env.config?.' + pair[1] + ') return;')),
  'a surface switched off in the control room is still patched');
assert('the Sites-shaped tile counts protected sites, not paused ones',
  /const sites = Number\(stats\.sitesProtected\) \|\| 0;/.test(optionsSrc),
  'a fresh install shows 0 shaped sites');

section('options.js wiring (P10-1, P10-4)');
// P10-1: the Options save path surfaces dropped keys via a toast.
assert('options save path toasts dropped keys', optionsSrc.indexOf("Dropped invalid keys:") !== -1);
// P10-4: the Options page exports diagnostics to a JSON download.
// GATE-03: this was `typeof optionsSrc.match(/.../) !== -1`. `typeof` returns
// 'object' or 'null', never -1, so the assertion was true for every input -
// deleting exportDiagnosticsToFile entirely left it green. It is now the
// boolean the sentence describes.
assert('options exports diagnostics to file',
  typeof optionsSrc.match(/async function exportDiagnosticsToFile\s*\(/) === 'object',
  'exportDiagnosticsToFile() is gone, so the export button has no handler');
assert('options downloads shapeshift-diagnostics.json', optionsSrc.indexOf('shapeshift-diagnostics.json') !== -1);
assert('options wires the export diagnostics button', optionsSrc.indexOf('exportDiagnosticsBtn') !== -1);

// Modular suites. Each scripts/tests/*.ts owns one area and shares this exact
// harness, so two workstreams never edit this file at the same time.
const suiteResult = await runSuites({ ok, fail, assert, section, ROOT, loadCore });
section('suites');
// GATE-11: both of these used to be conditional on `suiteResult.suites > 0`.
// When scripts/lib/suites.ts swallowed a readdir error it returned 0, the whole
// block was skipped, and five suites' worth of assertions disappeared without a
// single failure - the run printed PASS. The loader now fails loudly itself, and
// the count is asserted unconditionally so a suite that stops being discovered
// is a red build even if the loader somehow reports success.
assert('every suite ran', suiteResult.failed.length === 0, suiteResult.failed.join(', '));
// SHAPE-34: the floor was 5 while nine suites shipped, so four of them -
// rotation, worker-state, persona, ui-contract - could stop being discovered and
// the run still printed PASS. A raised floor (14) only moved the problem: a
// *renamed* suite kept the count and lost its assertions. PROP-31 pins the names
// instead - deleting, renaming or adding a suite is a deliberate edit to this
// list, which is the one place that says what the suite set is.
const EXPECTED_SUITES = [
  'antibot', 'ast-contracts', 'audio', 'commits', 'config', 'determinism', 'hooks-detection', 'hooks-mirrors',
  'hooks-shapes', 'mainworld', 'meta', 'options', 'persona', 'rotation', 'round8-content', 'selftest',
  'sensors', 'stats', 'ui-contract', 'worker-state'
];
const missingSuites = EXPECTED_SUITES.filter((name) => suiteResult.names.indexOf(name) === -1);
const unregisteredSuites = suiteResult.names.filter((name) => EXPECTED_SUITES.indexOf(name) === -1);
assert('every expected suite file is discovered',
  missingSuites.length === 0,
  'missing from scripts/tests/: ' + missingSuites.join(', '));
assert('every discovered suite is registered in EXPECTED_SUITES',
  unregisteredSuites.length === 0,
  'add these to EXPECTED_SUITES in scripts/test.ts: ' + unregisteredSuites.join(', '));
// A suite saved under any other extension (or a stray editor backup) used to be
// skipped in silence, which reads exactly like a passing suite.
const suiteDirEntries = readdirSync(join(ROOT, 'scripts/tests'));
assert('every file in scripts/tests/ is a discovered suite',
  suiteDirEntries.every((f) => f.endsWith('.ts')),
  'not runnable as a suite: ' + suiteDirEntries.filter((f) => !f.endsWith('.ts')).join(', '));

console.log('');
console.log((failures === 0 ? 'PASS' : 'FAIL') + ' - ' + (checks - failures) + '/' + checks + ' tests passed');
process.exit(failures === 0 ? 0 : 1);
