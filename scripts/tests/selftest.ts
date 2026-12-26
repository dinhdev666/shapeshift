// Self-test sampler: the debug gate has to read the LIVE config.
//
// GAP-11: `const debug = (globalThis.ssConfig && globalThis.ssConfig.debug) || false`
// ran when the file evaluated, and at that moment `globalThis.ssConfig` is still
// the DEFAULTS object - core/config.js assigns the merged stored config later,
// inside the async `ssLoadConfig()` that bootstrap.js awaits, i.e. after the
// whole content_scripts list has run. So `dlog` was a permanent no-op and the
// "[shapeshift][test] samples" line could never print, even with debug enabled
// in Options.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

export const name = 'self-test sampler (debug gate)';

/**
 * Build a realm whose surfaces are all reachable-but-empty, so the sampler runs
 * to completion without a browser.
 * @param {{ROOT: string}} h - Host harness.
 * @returns {{sandbox: object, logs: string[], report: Function}} Realm handle.
 */
function loadSampler (h) {
  const logs = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext () { return null; },
    toDataURL () { return 'data:,'; }
  };
  const document = {
    hidden: false,
    visibilityState: 'visible',
    fonts: null,
    createElement () { return canvas; }
  };
  const navigator = {
    hardwareConcurrency: 8,
    deviceMemory: 8,
    languages: ['en-US', 'en'],
    platform: 'Win32',
    userAgent: 'Mozilla/5.0 Chrome/120.0.0.0',
    appVersion: '5.0',
    maxTouchPoints: 0,
    onLine: true
  };
  const sandbox: Record<string, any> = {
    document,
    navigator,
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 },
    console: {
      log () { logs.push(Array.prototype.slice.call(arguments).map(String).join(' ')); },
      warn () {}, error () {}
    },
    Math, Object, Array, Number, String, JSON, Error, Intl, Promise, Date,
    setTimeout, clearTimeout, queueMicrotask
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  // The parse-time value: `debug` is false here, and that is the whole point -
  // the sampler must still log once the live config flips it.
  sandbox.ssConfig = { debug: false };
  sandbox.ssHashString = function (s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  };
  createContext(sandbox);
  runInContext(readFileSync(join(h.ROOT, 'build', 'content/test_fingerprint.js'), 'utf8'), sandbox, {
    filename: 'test_fingerprint.js'
  });
  return {
    sandbox,
    logs,
    /**
     * Run the sampler and hand back its report.
     * @returns {Promise<object>} the structured report.
     */
    report () { return runInContext('globalThis.ssTestFingerprintReport()', sandbox); }
  };
}

/**
 * Run the sampler assertions.
 * @param {{assert: Function, section: Function, ROOT: string, loadCore: Function}} h
 *   Host harness.
 * @returns {Promise<void>} resolves when the sampler assertions are done.
 */
export async function run (h) {
  h.section(name);

  const debugOff = loadSampler(h);
  const quiet = await debugOff.report();
  h.assert('GAP-11: the sampler produces a report with debug off',
    !!quiet && typeof quiet.composite === 'string' && typeof quiet.parts === 'object',
    'no report was produced: ' + JSON.stringify(quiet));
  h.assert('GAP-11: nothing is logged while debug is off',
    debugOff.logs.every((line) => line.indexOf('[shapeshift][test]') === -1),
    'logged with debug off: ' + JSON.stringify(debugOff.logs));

  // This is what bootstrap.js does after ssLoadConfig() resolves: the SAME
  // object is mutated, so a parse-time snapshot cannot notice it.
  const live = loadSampler(h);
  runInContext('globalThis.ssConfig.debug = true', live.sandbox);
  await live.report();
  h.assert('GAP-11: turning debug on after parse makes the sample log print',
    live.logs.some((line) => line.indexOf('[shapeshift][test] samples') !== -1),
    'debug was read at parse time, so the line never printed: ' +
      JSON.stringify(live.logs));
  h.assert('GAP-11: the sampler does not snapshot the flag at parse time',
    !h.read('content/test_fingerprint.js').includes('const dlog = debug ? console.log'),
    'the parse-time snapshot is back');

  // IP-36: the report takes an optional per-surface sample override, and the
  // digest-only entry point takes the same one. Two halves of that contract are
  // runtime properties, not text: the caller's map must come back untouched (the
  // report writes into its own `collected` object), and the composite the
  // digest-only call returns must be the composite the report produced for the
  // same override - one report, two entry points.
  const pinned = loadSampler(h);
  const override = { canvas: 'data:image/png;base64,SS-PINNED' };
  const frozen = JSON.stringify(override);
  pinned.sandbox.__ssOverride = override;
  const liveReport = await runInContext('globalThis.ssTestFingerprintReport()', pinned.sandbox);
  const liveDigest = await runInContext('globalThis.ssTestFingerprint()', pinned.sandbox);
  const pinnedReport = await runInContext(
    'globalThis.ssTestFingerprintReport(globalThis.__ssOverride)', pinned.sandbox);
  const pinnedDigest = await runInContext(
    'globalThis.ssTestFingerprint(globalThis.__ssOverride)', pinned.sandbox);
  h.assert('IP-36: the caller-supplied sample map is not mutated',
    JSON.stringify(override) === frozen,
    'the report wrote through the argument: ' + JSON.stringify(override));
  h.assert('IP-36: the composite digest is the report composite for the same samples',
    pinnedDigest === pinnedReport.composite && liveDigest === liveReport.composite,
    JSON.stringify({ pinnedDigest, pinnedReport: pinnedReport.composite,
      liveDigest, liveReport: liveReport.composite }));
  h.assert('IP-36: a pinned surface changes the composite the live path would produce',
    pinnedReport.composite !== liveReport.composite &&
      pinnedReport.parts.canvas !== liveReport.parts.canvas,
    'the override never reached the digest');

  // FEAT-01: the page-check asks for the surfaces that could drift unseen -
  // navigator, audio, fonts and media - in addition to the original five.
  const unbound = loadSampler(h);
  const unboundReport = await unbound.report();
  const expectedMainIds = [
    'canvas', 'webgl', 'screen', 'timezone', 'useragent',
    'navigator', 'audio', 'fonts', 'media',
    'webrtc', 'sensors', 'touch', 'detection', 'geolocation'
  ];
  h.assert('F04: the page-check requests fourteen comparable surfaces',
    JSON.stringify(Object.keys(unboundReport.mainWorld || {})) === JSON.stringify(expectedMainIds),
    JSON.stringify(Object.keys(unboundReport.mainWorld || {})));
  h.assert('BUG-15: no bound sampler reads as unavailable, never match',
    Object.keys(unboundReport.mainWorld || {}).every(
      (id) => unboundReport.mainWorld[id] === 'unavailable'),
    JSON.stringify(unboundReport.mainWorld));

  // BUG-15: identical sentinels on both sides must not hash equal and print as
  // a match. The MAIN sampler answers exactly the sentinels this ISOLATED world
  // produced, and every one of those rows has to read `unavailable`.
  const sentinel = loadSampler(h);
  runInContext(
    'globalThis.ssBindMainSampler(function (ids) {' +
    '  var out = {};' +
    '  for (var i = 0; i < ids.length; i++) {' +
    '    var id = ids[i];' +
    '    out[id] = id === "canvas" ? "noctx"' +
    '      : id === "webgl" ? "no-webgl"' +
    '      : id === "audio" ? "no-audio"' +
    '      : id === "fonts" ? "no-fonts"' +
    '      : "page-value";' +
    '  }' +
    '  return Promise.resolve(out);' +
    '})', sentinel.sandbox);
  const sentinelReport = await sentinel.report();
  h.assert('BUG-15: a shared sentinel sample is unavailable on both sides',
    ['canvas', 'webgl', 'audio', 'fonts'].every(
      (id) => sentinelReport.mainWorld[id] === 'unavailable'),
    JSON.stringify(sentinelReport.mainWorld));

  // And a genuinely identical value still reads as a match: the fix must not
  // turn every comparison into "unavailable".
  const agreeing = loadSampler(h);
  const pinnedSamples = {
    canvas: 'data:image/png;base64,PINNED',
    webgl: { vendor: 'v', renderer: 'r', unmaskedVendor: null, unmaskedRenderer: null },
    screen: { width: 1, height: 2, availWidth: 1, availHeight: 2, availLeft: 0, availTop: 0, colorDepth: 24, pixelDepth: 24 },
    timezone: { timeZone: 'UTC', locale: 'en-US' },
    useragent: { userAgent: 'ua', appVersion: 'av', platform: 'p', languages: ['en-US'] },
    navigator: { hardwareConcurrency: 8, deviceMemory: 8, languages: ['en-US'], platform: 'p', userAgent: 'ua', maxTouchPoints: 0 },
    audio: [0.1, 0.2, 0.3, 0.4, 0.5],
    fonts: { size: 3, checkArial: true, measureArial: 42 },
    media: { hasMediaSource: true, mp4: true, webm: false }
  };
  agreeing.sandbox.__ssSamples = pinnedSamples;
  runInContext(
    'globalThis.ssBindMainSampler(function (ids) {' +
    '  var out = {};' +
    '  for (var i = 0; i < ids.length; i++) {' +
    '    if (Object.prototype.hasOwnProperty.call(globalThis.__ssSamples, ids[i])) ' +
    '      out[ids[i]] = globalThis.__ssSamples[ids[i]];' +
    '  }' +
    '  return Promise.resolve(out);' +
    '})', agreeing.sandbox);
  const agreeingReport = await runInContext(
    'globalThis.ssTestFingerprintReport(globalThis.__ssSamples)', agreeing.sandbox);
  h.assert('BUG-15: an identical value on both sides still reads as match',
    expectedMainIds.every((id) => agreeingReport.mainWorld[id] === 'match' ||
      (['webrtc', 'sensors', 'touch', 'detection', 'geolocation'].indexOf(id) !== -1 &&
       agreeingReport.mainWorld[id] === 'unavailable')),
    JSON.stringify(agreeingReport.mainWorld));
}
