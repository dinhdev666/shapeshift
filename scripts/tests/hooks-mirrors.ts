// ISOLATED-world mirror hooks: the patches that shape NOTHING, and the ones
// that stack when they run twice.
//
// PROP-14: `AudioContext.prototype.sampleRate` (hooks_media.js) and
// `KeyboardEvent.prototype.getModifierState` (hooks_sensors.js) were replaced by
// pass-through wrappers that only added timing jitter - in the ISOLATED world,
// where page script reads its own copy of the prototype and can never see them.
// Neither shaped a surface, yet both installed, logged "hooked" and made their
// file count as a protected surface. The sampleRate block did real damage on the
// way: it redefined an ENUMERABLE native accessor with `enumerable: false`, which
// deletes the name from `Object.keys(AudioContext.prototype)` - a one-line
// detector built from the patch that protected nothing.
//
// PROP-15 (GAP-85 class, hooks_touch.js / hooks_timezone.js): the guards tested
// the CAPTURED native instead of the INSTALLED wrapper, so a second injection
// wrapped the first wrapper. hooks_media.js is the reference shape: guard on, and
// mark, the value that is actually in place.
//
// IMP-04 (hooks_useragent.js): the UA-CH brand triple indexed the persona brands
// with `brands.length`, which counts the grease entry too, so `greaseSlot === 1`
// advertised [Chromium, <grease>, Chromium] - one brand twice and no
// 'Google Chrome' at all. The suite forces all three grease slots and asserts
// the shape a real Chrome emits: both brands, exactly one grease entry, no
// duplicate.
//
// IMP-05 (hooks_timezone.js): `resolvedOptions()` rewrote `timeZone` and
// `locale` unconditionally, so `new Intl.DateTimeFormat('en-US', { timeZone:
// 'Asia/Tokyo' }).resolvedOptions().timeZone` answered the persona zone while
// `.format()` still printed Tokyo wall clock - a one-line detector and a
// functional break for every page that names a zone of its own. The block below
// pins both directions: a request that names a zone/locale is reported back
// unchanged, and a request that names nothing reports the persona.
//
// IMP-30 (hooks_timezone.js): the zone needed only `enableTimezoneProtection`
// while the locale mirror also needed `enableUserAgentProtection` (false by
// default), so a default install reported a persona `timeZone` beside the real
// `navigator.language`. R3-01 split the two gates for good: the ZONE follows
// `enableTimezoneProtection` alone (the predicate the page world has always
// used), and only the LOCALE mirror follows `shuffleLanguages`. The assertions
// here pin both halves on the schema defaults.
import { createContext, runInContext } from 'node:vm';
import { buildRealm, install, loadInto } from '../lib/isolated-realm.ts';
import { SEED } from '../lib/fixtures.ts';

export const name = 'ISOLATED mirror hooks';


// Native fixtures, evaluated in the new realm. A real Chromium exposes
// `sampleRate` as an ENUMERABLE accessor on the prototype, `canPlayType` on
// HTMLMediaElement.prototype, and `maxTouchPoints` on Navigator.prototype -
// those shapes are what make the descriptor-faithfulness assertions meaningful.
const NATIVES = `(function () {
  function AudioContext () {}
  Object.defineProperty(AudioContext.prototype, 'sampleRate', {
    get: function () { return 48000; }, enumerable: true, configurable: true
  });
  function HTMLMediaElement () {}
  HTMLMediaElement.prototype.canPlayType = function () { return 'maybe'; };
  function MediaRecorder () {}
  MediaRecorder.isTypeSupported = function () { return true; };
  function MediaQueryList (query) { this._query = query; }
  ['matches', 'media', 'onchange'].forEach(function (key) {
    Object.defineProperty(MediaQueryList.prototype, key, {
      get: function () { return key === 'media' ? String(this._query) : null; },
      enumerable: true, configurable: true
    });
  });
  ['addEventListener', 'removeEventListener', 'addListener', 'removeListener', 'dispatchEvent']
    .forEach(function (key) { MediaQueryList.prototype[key] = function () { }; });
  function Navigator () {}
  Object.defineProperty(Navigator.prototype, 'maxTouchPoints', {
    get: function () { return 0; }, enumerable: true, configurable: true
  });
  Object.defineProperty(Navigator.prototype, 'userAgent', {
    get: function () { return 'Mozilla/5.0 (Macintosh) Chrome/120.0.0.0 Safari/537.36'; },
    enumerable: true, configurable: true
  });
  // IMP-30: navigator.language is the surface a reported timeZone has to agree
  // with, so the realm carries the ENUMERABLE accessor a real Navigator has - a
  // hook that shadows it must keep the name in Object.keys.
  Object.defineProperty(Navigator.prototype, 'language', {
    get: function () { return 'en-US'; }, enumerable: true, configurable: true
  });
  Object.defineProperty(Navigator.prototype, 'languages', {
    get: function () { return ['en-US', 'en']; }, enumerable: true, configurable: true
  });
  // IMP-04: the useragent hook rebuilds the whole UA-CH hint set, so the realm
  // has to carry the object it replaces. The shape is Chromium's: an ENUMERABLE
  // accessor on the prototype, and a fresh object per read.
  Object.defineProperty(Navigator.prototype, 'userAgentData', {
    get: function () {
      return {
        brands: [{ brand: 'Chromium', version: '120' }],
        mobile: false,
        platform: 'macOS',
        getHighEntropyValues: function () {
          if (arguments.length === 0) throw new TypeError('getHighEntropyValues: 1 argument required');
          // Host values that must never leak into the persona's answer.
          return Promise.resolve({
            brands: [{ brand: 'HostBrand', version: '1' }],
            mobile: true,
            platform: 'HostOS',
            architecture: 'host-arch',
            bitness: '32',
            wow64: true,
            model: 'HostModel',
            platformVersion: '0.0.0',
            uaFullVersion: '1.2.3.4',
            fullVersionList: [{ brand: 'HostBrand', version: '1.2.3.4' }],
            futureHint: 'host-future'
          });
        },
        toJSON: function () { return { host: true }; }
      };
    },
    enumerable: true, configurable: true
  });
  function Screen () {}
  ['width', 'height', 'availWidth', 'availHeight'].forEach(function (key) {
    Object.defineProperty(Screen.prototype, key, {
      get: function () { return 1080; }, enumerable: true, configurable: true
    });
  });
  function Document () {}
  Document.prototype.createElement = function () { return {}; };
  var g = globalThis;
  g.AudioContext = AudioContext;
  g.HTMLMediaElement = HTMLMediaElement;
  g.MediaRecorder = MediaRecorder;
  g.MediaQueryList = MediaQueryList;
  g.Navigator = Navigator;
  g.Screen = Screen;
  g.Document = Document;
  g.navigator = new Navigator();
  g.screen = new Screen();
  g.document = new Document();
  g.location = { origin: 'https://ws-mirror.test', href: 'https://ws-mirror.test/' };
  g.matchMedia = function (query) { return new MediaQueryList(query); };
  g.window = g;
  g.self = g;
})();`;

/**
 * Read the UA-CH values a page sees once the useragent hook ran with `seed`.
 *
 * A realm per read, like every other block here: the hook replaces a prototype
 * accessor, so two reads in one realm would measure the second install rather
 * than the value the first one produced.
 * @param {object} h - Host harness (`h.read`, `h.BUILD`).
 * @param {number} seed - Seed the installer derives the grease entry from.
 * @returns {Promise<{brands: Array<object>, fullVersionList: Array<object>,
 *   ua: string}>} The page-visible hint set.
 */
async function uaChRead (h, seed) {
  const realm = buildRealm();
  loadInto(h, realm, ['core/hash.js', 'content/hooks_useragent.js'], NATIVES);
  const env = '{ seed: ' + seed + ', config: { debug: false, ' +
    'enableUserAgentProtection: true } }';
  install(realm, env, 1);
  return {
    brands: runInContext('navigator.userAgentData.brands', realm),
    fullVersionList: await runInContext(
      'navigator.userAgentData.getHighEntropyValues(["fullVersionList"]).then(function (v) {' +
      ' return v.fullVersionList; })', realm),
    ua: runInContext('navigator.userAgent', realm)
  };
}

/**
 * Run the PROP-14 / PROP-15 / IMP-04 assertions.
 * @param {{assert: Function, section: Function, read: Function, ROOT: string}} h
 *   Host harness.
 * @returns {Promise<void>}
 */
export async function run (h) {
  h.section(name);

  // ======================================================================
  // PROP-14 - media: AudioContext.sampleRate is left completely alone
  // ======================================================================
  {
    const mediaRealm = buildRealm();
    loadInto(h, mediaRealm, ['content/hooks_media.js'], NATIVES);
    const nativeSampleRate = runInContext(
      "Object.getOwnPropertyDescriptor(AudioContext.prototype, 'sampleRate')", mediaRealm);
    const nativeIsTypeSupported = runInContext('MediaRecorder.isTypeSupported', mediaRealm);
    const mediaEnv = '{ seed: ' + SEED + ', config: { debug: false, enableMediaProtection: true } }';
    install(mediaRealm, mediaEnv, 1);

    const afterDesc = runInContext(
      "Object.getOwnPropertyDescriptor(AudioContext.prototype, 'sampleRate')", mediaRealm);
    h.assert('PROP-14: AudioContext.prototype.sampleRate is still the native accessor',
      !!afterDesc && afterDesc.get === nativeSampleRate.get && afterDesc.set === nativeSampleRate.set,
      'the dead jitter wrapper is still installed');
    h.assert('PROP-14: the native sample rate is still enumerable, so Object.keys is unchanged',
      !!afterDesc && afterDesc.enumerable === true &&
      runInContext("Object.keys(AudioContext.prototype).indexOf('sampleRate') !== -1", mediaRealm) === true,
      "enumerable=" + (afterDesc && afterDesc.enumerable));
    h.assert('PROP-14: the dead audio patch is not reported as an installed hook',
      runInContext('ssStealth.isPatched(' +
        "Object.getOwnPropertyDescriptor(AudioContext.prototype, 'sampleRate').get)", mediaRealm) === false,
      'a patch that shapes nothing was marked as an installed surface');
    h.assert('PROP-14: the audio context instance still owns nothing',
      runInContext('Object.getOwnPropertyNames(new AudioContext()).length', mediaRealm) === 0,
      'the hook added an own property to the AudioContext instance');
    // The file has to keep doing its real work - otherwise "sampleRate is
    // untouched" would also pass for a hook that returned early.
    h.assert('PROP-14: the media hook still patches the surfaces it can shape',
      runInContext('MediaRecorder.isTypeSupported', mediaRealm) !== nativeIsTypeSupported &&
      runInContext('(globalThis.ssHookFailures || []).length', mediaRealm) === 0,
      'the media installer no longer ran to completion');
  }

  // ======================================================================
  // PROP-15 - touch: a second injection does not stack a second matchMedia
  // ======================================================================
  {
    const touchRealm = buildRealm();
    loadInto(h, touchRealm, ['core/hash.js', 'core/persona.js', 'content/hooks_touch.js'], NATIVES);
    const nativeMatchMedia = runInContext('window.matchMedia', touchRealm);
    const touchEnv = '{ seed: ' + SEED + ', config: { debug: false, enableTouchProtection: true } }';
    install(touchRealm, touchEnv, 1);

    const firstWrapper = runInContext('window.matchMedia', touchRealm);
    h.assert('PROP-15: the touch hook still installs its matchMedia wrapper',
      firstWrapper !== nativeMatchMedia &&
      runInContext('ssStealth.isPatched(window.matchMedia)', touchRealm) === true,
      'the installed matchMedia is not the value that was marked as patched');
    h.assert('PROP-15: the wrapper still answers a media query',
      runInContext("typeof window.matchMedia('(min-width: 100px)').matches !== 'undefined'", touchRealm) === true,
      'the installed matchMedia stopped answering');

    install(touchRealm, touchEnv, 1);
    h.assert('PROP-15: a second injection does not wrap window.matchMedia again',
      runInContext('window.matchMedia', touchRealm) === firstWrapper,
      'the second injection installed a different matchMedia');
    h.assert('PROP-15: the second injection records no hook failure',
      runInContext('(globalThis.ssHookFailures || []).length', touchRealm) === 0,
      'the second injection threw inside the touch hook');
  }

  // ======================================================================
  // PROP-15 - timezone: a second injection does not stack a second locale mirror
  // ======================================================================
  {
    const tzRealm = buildRealm();
    loadInto(h, tzRealm, ['core/hash.js', 'core/persona.js', 'content/hooks_timezone.js'], NATIVES);
    const persona = runInContext('ssCreatePersona(' + SEED + ', {})', tzRealm);
    // The locale mirror is gated on the same predicate the MAIN world uses
    // (ORACLE-04), so the handshake has to carry both switches.
    const tzEnv = '{ seed: ' + SEED + ', config: { debug: false, enableTimezoneProtection: true, ' +
      'enableUserAgentProtection: true, navigator: { shuffleLanguages: true } } }';
    install(tzRealm, tzEnv, 1);

    const mirrorAfterOne = runInContext('Intl.DateTimeFormat.prototype.resolvedOptions', tzRealm);
    h.assert('PROP-15: the timezone hook marks the locale mirror it installed',
      runInContext('ssStealth.isPatched(Intl.DateTimeFormat.prototype.resolvedOptions)', tzRealm) === true,
      'the guard marks the native it replaced instead of the wrapper it installed');
    h.assert('PROP-15: the locale mirror still answers the persona locale',
      runInContext('Intl.DateTimeFormat.prototype.resolvedOptions.call(new Intl.DateTimeFormat()).locale',
        tzRealm) ===
      (runInContext('Intl.getCanonicalLocales(' + JSON.stringify(persona.locale) + ')[0]', tzRealm) ||
        persona.locale),
      'the resolved locale is no longer the persona’s');

    install(tzRealm, tzEnv, 1);
    h.assert('PROP-15: a second injection does not wrap the Intl locale mirror again',
      runInContext('Intl.DateTimeFormat.prototype.resolvedOptions', tzRealm) === mirrorAfterOne,
      'the second injection chained another locale mirror over the first');
    h.assert('PROP-15: no Intl prototype was wrapped twice',
      runInContext("(function () { var bad = []; ['DateTimeFormat', 'NumberFormat', 'Collator']" +
        ".forEach(function (name) { var proto = Intl[name].prototype;" +
        ' if (!ssStealth.isPatched(proto.resolvedOptions)) bad.push(name); }); return bad; })()',
      tzRealm).length === 0,
      'an Intl constructor was left with an unmarked mirror');
    h.assert('PROP-15: the second injection records no hook failure',
      runInContext('(globalThis.ssHookFailures || []).length', tzRealm) === 0,
      'the second injection threw inside the timezone hook');
  }

  // ======================================================================
  // IMP-04 - useragent: the brand triple is one real Chrome's, at every slot
  // ======================================================================
  {
    // The grease slot is `(hashString(seed + ':uagrease') >>> 8) % 3`, so the
    // only way to force one is a seed that lands on it. Scan with the realm's
    // own hash rather than restating the formula here - a second copy of the
    // derivation is exactly what this suite exists to catch.
    const probe = buildRealm();
    loadInto(h, probe, ['core/hash.js'], NATIVES);
    const seedsBySlot = [null, null, null];
    for (let seed = 1; seedsBySlot.indexOf(null) !== -1 && seed < 5000; seed++) {
      const slot = runInContext(
        '(ssHashString(' + seed + ' + \':uagrease\') >>> 8) % 3', probe);
      if (seedsBySlot[slot] === null) seedsBySlot[slot] = seed;
    }
    const reachable = seedsBySlot.map((s) => (s === null ? 'none' : String(s))).join(',');
    h.assert('IMP-04: every grease slot has a seed that forces it',
      seedsBySlot.indexOf(null) === -1,
      'seeds by slot (0,1,2): ' + reachable);

    for (let slot = 0; slot < 3; slot++) {
      const seed = seedsBySlot[slot];
      if (seed === null) continue;
      const label = 'IMP-04 (greaseSlot ' + slot + ', seed ' + seed + ')';
      const first = await uaChRead(h, seed);
      const second = await uaChRead(h, seed);
      const brands = first.brands;
      const names = brands.map((b) => b.brand);
      const versions = brands.map((b) => b.version).join(',');
      const uaMatch = /Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(first.ua);
      // The brand entries carry the MAJOR only; the full release is what the
      // UA string and `fullVersionList` carry. Comparing a brand version to
      // the whole release made every brand look like a grease entry.
      const major = uaMatch ? uaMatch[1] : '';
      const release = uaMatch
        ? uaMatch[1] + '.' + uaMatch[2] + '.' + uaMatch[3] + '.' + uaMatch[4]
        : '';
      const grease = brands.filter((b) => b.version !== major);
      const greaseVersion = grease.length === 1 ? grease[0].version : '';

      h.assert(label + ': the list holds three brands',
        brands.length === 3,
        'got ' + brands.length + ' - ' + names.join(','));
      h.assert(label + ': exactly one grease entry, in the forced slot',
        grease.length === 1 && brands[slot].version === greaseVersion,
        'versions: ' + versions + ', grease version: ' + greaseVersion);
      h.assert(label + ': both Chromium and Google Chrome are advertised',
        names.indexOf('Chromium') !== -1 && names.indexOf('Google Chrome') !== -1,
        'brands: ' + names.join(','));
      h.assert(label + ': no brand appears twice',
        names.filter((n, i) => names.indexOf(n) === i).length === 3,
        'brands: ' + names.join(','));
      h.assert(label + ': the grease version sits on the grease entry only',
        greaseVersion !== '' &&
        brands.filter((b) => b.version === greaseVersion).length === 1,
        'versions: ' + versions);
      h.assert(label + ': the full version list matches that same shape',
        first.fullVersionList.length === brands.length &&
        first.fullVersionList.every((v, i) =>
          v.brand === brands[i].brand &&
          v.version === (brands[i].version === major
            ? release
            : brands[i].version + '.0.0.0')),
        JSON.stringify(first.fullVersionList));
      h.assert(label + ': the same seed answers the same list twice',
        JSON.stringify(first) === JSON.stringify(second),
        'two loads of one seed disagreed');
    }
  }

  // ======================================================================
  // IMP-05 - resolvedOptions reports what the caller asked for
  // ======================================================================
  {
    const tzRealm = buildRealm();
    loadInto(h, tzRealm, ['core/hash.js', 'core/persona.js',
      'content/hooks_navigator.js', 'content/hooks_timezone.js'], NATIVES);
    const persona = runInContext('ssCreatePersona(' + SEED + ', {})', tzRealm);
    const canonicalPersonaLocale = runInContext(
      'Intl.getCanonicalLocales(' + JSON.stringify(persona.locale) + ')[0]', tzRealm) ||
      persona.locale;
    // The host answers these two, and a request that names NOTHING resolves to
    // them - which is how the wrapper tells an unnamed request from a named one.
    const hostZone = runInContext(
      'new Intl.DateTimeFormat().resolvedOptions().timeZone', tzRealm);
    const hostLocale = runInContext(
      'new Intl.DateTimeFormat().resolvedOptions().locale', tzRealm);
    // A zone the host is not in, so "reported back unchanged" cannot pass by
    // accident on a machine that happens to sit in the first candidate.
    const otherZone = runInContext("(function () { var zones = ['Asia/Tokyo'," +
      " 'America/Chicago', 'Europe/Lisbon', 'Australia/Brisbane'];" +
      ' for (var i = 0; i < zones.length; i++) { if (zones[i] !== ' +
      JSON.stringify(hostZone) + ') return zones[i]; } return \'UTC\'; })()', tzRealm);
    const otherLocale = hostLocale === 'ja-JP' ? 'en-US' : 'ja-JP';
    // The language persona has to be ON for the zone to be spoofed at all
    // (IMP-30), so the handshake carries both switches.
    const tzEnv = '{ seed: ' + SEED + ', config: { debug: false, enableNavigatorFuzz: true, ' +
      'enableTimezoneProtection: true, enableUserAgentProtection: true, ' +
      'navigator: { shuffleLanguages: true } } }';
    install(tzRealm, tzEnv, 1);

    const namedZone = runInContext('new Intl.DateTimeFormat("en-US", { timeZone: "' +
      otherZone + '" }).resolvedOptions()', tzRealm);
    h.assert('IMP-05: an explicitly requested zone is reported back unchanged',
      namedZone.timeZone === otherZone,
      'reported ' + namedZone.timeZone + ' for a request of ' + otherZone);
    // The reported name is only half the surface: the FORMAT has to follow the
    // request too, which is what the unconditional rewrite broke.
    const pristine = createContext({});
    const nativeZoneFormat = runInContext('new Intl.DateTimeFormat("en-US", { timeZone: "' +
      otherZone + '" }).format(0)', pristine);
    const realmZoneFormat = runInContext('new Intl.DateTimeFormat("en-US", { timeZone: "' +
      otherZone + '" }).format(0)', tzRealm);
    h.assert('IMP-05: a formatter that names a zone still formats in that zone',
      realmZoneFormat === nativeZoneFormat,
      'patched ' + realmZoneFormat + ' vs native ' + nativeZoneFormat);
    h.assert('IMP-05: a request with no zone reports the persona zone',
      runInContext('new Intl.DateTimeFormat().resolvedOptions().timeZone', tzRealm) ===
      persona.zone,
      'reported the host zone ' + hostZone + ' instead of ' + persona.zone);
    h.assert('IMP-05: an explicitly requested locale is reported unchanged',
      runInContext('new Intl.NumberFormat("' + otherLocale +
        '").resolvedOptions().locale', tzRealm) === otherLocale,
      'a request of ' + otherLocale + ' came back as the persona locale');
    h.assert('IMP-05: a request with no locale reports the persona locale',
      runInContext('new Intl.NumberFormat().resolvedOptions().locale', tzRealm) ===
      canonicalPersonaLocale,
      'reported the host locale ' + hostLocale + ' instead of ' + canonicalPersonaLocale);
    // The wrapper reads the request off the resolved value, so the instance
    // still owns nothing: an own `resolvedOptions` here is the P2 5.5 leak.
    h.assert('IMP-05: the formatter instance still owns no resolvedOptions property',
      runInContext('Object.getOwnPropertyNames(new Intl.DateTimeFormat("en-US", { timeZone: "' +
        otherZone + '" })).length', tzRealm) === 0,
      'the patch added an own property to the formatter instance');
  }

  // ======================================================================
  // IMP-30 - the zone and navigator.language follow ONE predicate
  // ======================================================================
  {
    // A realm per config: the installer replaces a shared prototype, so two
    // configs in one realm would measure the second install.
    const read = (configLiteral) => {
      const realm = buildRealm();
      loadInto(h, realm, ['core/hash.js', 'core/persona.js',
        'content/hooks_navigator.js', 'content/hooks_timezone.js'], NATIVES);
      const hostZone = runInContext(
        'new Intl.DateTimeFormat().resolvedOptions().timeZone', realm);
      // A FIXED persona record instead of the seed-derived one: on a host in a
      // single-zone country the record's zone IS the host zone, and the
      // agreement asserted below would then hold for the wrong reason. The zone
      // is picked to differ from this machine's, so "the zone moved" is measured
      // rather than assumed.
      const stubZone = hostZone === 'Asia/Tokyo' ? 'America/Chicago' : 'Asia/Tokyo';
      runInContext('globalThis.ssCreatePersona = function () { return { zone: ' +
        JSON.stringify(stubZone) + ", locale: 'ja-JP', languages: ['ja-JP', 'ja'] }; };", realm);
      install(realm, '{ seed: ' + SEED + ', config: ' + configLiteral + ' }', 1);
      return {
        zone: runInContext('new Intl.DateTimeFormat().resolvedOptions().timeZone', realm),
        language: runInContext('navigator.language', realm),
        personaZone: stubZone,
        personaLocale: 'ja-JP',
        hostZone: hostZone
      };
    };

    // The schema defaults: the language persona ships off, so `navigator.language`
    // stays the host's - but the ZONE is the `enableTimezoneProtection` surface
    // and IS spoofed (R3-01). The page world has always answered the persona zone
    // here, so the mirror has to match it instead of reporting the host zone.
    const defaults = read('{ debug: false, enableNavigatorFuzz: true, ' +
      'enableTimezoneProtection: true, enableUserAgentProtection: false, ' +
      'navigator: { shuffleLanguages: false } }');
    h.assert('R3-01: with the default config the zone is the persona zone and the language stays the host one',
      defaults.zone === defaults.personaZone && defaults.language === 'en-US',
      'zone ' + defaults.zone + ' (persona ' + defaults.personaZone + '), ' +
      'navigator.language ' + defaults.language + ' (host en-US)');

    // Both switches on: the two halves move together, and they move to the SAME
    // record - a persona zone beside the host language is the bug again.
    const personaOn = read('{ debug: false, enableNavigatorFuzz: true, ' +
      'enableTimezoneProtection: true, enableUserAgentProtection: true, ' +
      'navigator: { shuffleLanguages: true } }');
    h.assert('IMP-30: with the language persona on both surfaces report the persona',
      personaOn.zone === personaOn.personaZone &&
      personaOn.language === personaOn.personaLocale,
      'zone ' + personaOn.zone + ' (persona ' + personaOn.personaZone + '), ' +
      'navigator.language ' + personaOn.language + ' (persona ' + personaOn.personaLocale + ')');
  }
  // ======================================================================
  // BUG-19 - timing helpers tolerate a partial ssTimingUtils
  // ======================================================================
  {
    const timingRealm = buildRealm();
    loadInto(h, timingRealm, [], NATIVES);
    const timing = runInContext(`(function () {
      function attempt (fn) { try { fn(); return 'ok'; } catch (e) { return e.name; } }
      var results = {};
      globalThis.ssTimingUtils = {};
      results.empty = [attempt(ssJitter), attempt(ssJitterFull), attempt(ssJitterExecution)];
      globalThis.ssTimingUtils = { randomDelaySync: function () {} };
      results.delayOnly = [attempt(ssJitter), attempt(ssJitterFull), attempt(ssJitterExecution)];
      globalThis.ssTimingUtils = { executionJitter: function () {} };
      results.execOnly = [attempt(ssJitter), attempt(ssJitterFull), attempt(ssJitterExecution)];
      globalThis.ssTimingUtils = { randomDelaySync: 'not a function', executionJitter: 7 };
      results.wrongTypes = [attempt(ssJitter), attempt(ssJitterFull), attempt(ssJitterExecution)];
      var calls = [];
      globalThis.ssTimingUtils = {
        randomDelaySync: function () { calls.push('delay'); },
        executionJitter: function () { calls.push('exec'); }
      };
      ssJitter(); ssJitterExecution(); ssJitterFull();
      results.calls = calls;
      return results;
    })()`, timingRealm);
    const allOk = (list) => list.every((x) => x === 'ok');
    h.assert('BUG-19: jitter helpers do nothing on an empty or partial ssTimingUtils',
      allOk(timing.empty) && allOk(timing.delayOnly) &&
      allOk(timing.execOnly) && allOk(timing.wrongTypes),
      JSON.stringify(timing));
    h.assert('BUG-19: complete timing utils still receive each call in shape order',
      timing.calls.join(',') === 'delay,exec,delay,exec',
      JSON.stringify(timing.calls));
  }

  // ======================================================================
  // BUG-30 - ISOLATED getHighEntropyValues mirrors the MAIN persona allowlist
  // ======================================================================
  {
    const probe = buildRealm();
    loadInto(h, probe, ['core/hash.js'], NATIVES);
    let macArmSeed = null;
    let macIntelSeed = null;
    let winSeed = null;
    for (let seed = 1; seed < 5000 && (macArmSeed === null || macIntelSeed === null || winSeed === null); seed++) {
      const os = runInContext('ssHashString(' + seed + " + ':persona') % 3", probe);
      const gpu = runInContext('ssHashString(' + seed + " + ':gpu') % 5", probe);
      if (os === 1 && gpu < 4 && macArmSeed === null) macArmSeed = seed;
      if (os === 1 && gpu === 4 && macIntelSeed === null) macIntelSeed = seed;
      if (os === 0 && winSeed === null) winSeed = seed;
    }
    h.assert('BUG-30: probe finds ARM-Mac, Intel-Mac and Windows persona seeds',
      macArmSeed !== null && macIntelSeed !== null && winSeed !== null,
      'arm=' + macArmSeed + ' intel=' + macIntelSeed + ' win=' + winSeed);

    const readHints = async (seed, hints) => {
      const realm = buildRealm();
      loadInto(h, realm, ['core/hash.js', 'content/hooks_useragent.js'], NATIVES);
      install(realm, '{ seed: ' + seed + ', config: { debug: false, enableUserAgentProtection: true } }', 1);
      const literal = JSON.stringify(hints);
      return runInContext(`navigator.userAgentData.getHighEntropyValues(${literal})
        .then(function (v) {
          return {
            out: v,
            keys: Object.keys(v).sort(),
            ua: navigator.userAgent,
            brandsSame: v.brands === navigator.userAgentData.brands,
            brandsFrozen: Object.isFrozen(navigator.userAgentData.brands),
            listFrozen: v.fullVersionList ? Object.isFrozen(v.fullVersionList) : null
          };
        }).then(function (first) {
          return navigator.userAgentData.getHighEntropyValues(${literal}).then(function (w) {
            first.secondCall = {
              listSame: w.fullVersionList ? w.fullVersionList === first.out.fullVersionList : null,
              brandsSame: w.brands === first.out.brands
            };
            return first;
          });
        })`, realm);
    };

    const allHints = ['architecture', 'bitness', 'wow64', 'model', 'platformVersion',
      'uaFullVersion', 'fullVersionList', 'futureHint'];
    const arm = await readHints(macArmSeed, allHints);
    const armRelease = /Chrome\/(\d+\.\d+\.\d+\.\d+)/.exec(arm.ua);
    h.assert('BUG-30: an Apple-silicon Mac persona answers arm/64/false and model ""',
      arm.out.architecture === 'arm' && arm.out.bitness === '64' &&
      arm.out.wow64 === false && arm.out.model === '' &&
      arm.out.platform === 'macOS' && arm.out.mobile === false &&
      arm.out.platformVersion === '10.15.7',
      JSON.stringify(arm.out));
    h.assert('BUG-30: the high-entropy answer never leaks the host dictionary values',
      arm.out.uaFullVersion !== '1.2.3.4' &&
      !!armRelease && arm.out.uaFullVersion === armRelease[1] &&
      arm.out.brands.every((b) => b.brand !== 'HostBrand') &&
      arm.out.fullVersionList.every((b) => b.brand !== 'HostBrand') &&
      !Object.prototype.hasOwnProperty.call(arm.out, 'futureHint'),
      JSON.stringify(arm.out));
    h.assert('BUG-30: brands/fullVersionList are the frozen shared arrays and stable across calls',
      arm.brandsSame === true && arm.brandsFrozen === true && arm.listFrozen === true &&
      arm.secondCall.brandsSame === true && arm.secondCall.listSame === true,
      JSON.stringify({ brandsSame: arm.brandsSame, frozen: arm.brandsFrozen,
        listFrozen: arm.listFrozen, second: arm.secondCall }));

    const intel = await readHints(macIntelSeed, ['architecture', 'bitness', 'wow64']);
    h.assert('BUG-30: an Intel-Mac persona answers x86 while keeping the same bitness/wow64',
      intel.out.architecture === 'x86' && intel.out.bitness === '64' &&
      intel.out.wow64 === false && intel.out.platform === 'macOS',
      JSON.stringify(intel.out));
    const win = await readHints(winSeed, ['architecture', 'model', 'platformVersion']);
    h.assert('BUG-30: a Windows persona answers x86, empty model and 10.0.0 platformVersion',
      win.out.architecture === 'x86' && win.out.model === '' &&
      win.out.platformVersion === '10.0.0' && win.out.platform === 'Windows',
      JSON.stringify(win.out));

    const allowed = await readHints(winSeed, ['architecture', 'unknownFutureHint']);
    h.assert('BUG-30: only requested known hints are added to the base persona dictionary',
      allowed.keys.join(',') === 'architecture,brands,mobile,platform' &&
      allowed.out.architecture === 'x86' &&
      !Object.prototype.hasOwnProperty.call(allowed.out, 'uaFullVersion') &&
      !Object.prototype.hasOwnProperty.call(allowed.out, 'fullVersionList') &&
      !Object.prototype.hasOwnProperty.call(allowed.out, 'unknownFutureHint'),
      JSON.stringify(allowed.out));
    const empty = await readHints(winSeed, []);
    h.assert('BUG-30: an empty hint list returns only brands, mobile and platform',
      empty.keys.join(',') === 'brands,mobile,platform',
      empty.keys.join(','));

    const bound = runInContext(`(function () {
      var uad = navigator.userAgentData;
      var zero = 'returned';
      try { uad.getHighEntropyValues(); } catch (e) { zero = e.name; }
      return {
        toJSONStable: uad.toJSON === uad.toJSON,
        getHighEntropyStable: uad.getHighEntropyValues === uad.getHighEntropyValues,
        getHighEntropyLength: uad.getHighEntropyValues.length,
        zeroArgs: zero,
        frozenPush: (function () { try { uad.brands.push({ brand: 'x', version: '1' }); return 'returned'; }
          catch (e) { return e.name; } })()
      };
    })()`, (() => {
      const r = buildRealm();
      loadInto(h, r, ['core/hash.js', 'content/hooks_useragent.js'], NATIVES);
      install(r, '{ seed: ' + winSeed + ', config: { debug: false, enableUserAgentProtection: true } }', 1);
      return r;
    })());
    h.assert('BUG-30: bound fallback members are cached, the method keeps arity 1 and zero args throw',
      bound.toJSONStable === true && bound.getHighEntropyStable === true &&
      bound.getHighEntropyLength === 1 && bound.zeroArgs === 'TypeError',
      JSON.stringify(bound));
    h.assert('BUG-30: the frozen brands array rejects in-place mutation',
      bound.frozenPush === 'TypeError', 'push answered ' + bound.frozenPush);
  }

  // ======================================================================
  // BUG-17 - explicit Intl arguments survive; formatting matches persona only
  // when the locale was genuinely unspecified; subclasses keep new.target.
  // ======================================================================
  {
    const pristine = createContext({});
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'core/persona.js',
      'content/hooks_timezone.js'], NATIVES);
    runInContext(`(function () {
      var hostZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
      var hostLocale = new Intl.NumberFormat().resolvedOptions().locale;
      globalThis.__hostZone = hostZone;
      globalThis.__hostLocale = hostLocale;
      var personaLocale = hostLocale === 'ja-JP' ? 'en-US' : 'ja-JP';
      var personaZone = hostZone === 'Asia/Tokyo' ? 'America/Chicago' : 'Asia/Tokyo';
      globalThis.__personaLocale = personaLocale;
      globalThis.__personaZone = personaZone;
      globalThis.ssCreatePersona = function () {
        return { locale: personaLocale, languages: [personaLocale, personaLocale.split('-')[0]], zone: personaZone };
      };
    })()`, realm);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableTimezoneProtection: true, enableUserAgentProtection: true, ' +
      'navigator: { shuffleLanguages: true } } }', 1);
    const values = runInContext('({ hostZone: __hostZone, hostLocale: __hostLocale, ' +
      'personaLocale: __personaLocale, personaZone: __personaZone })', realm);
    const q = JSON.stringify;
    const L = values.hostLocale;
    const PL = values.personaLocale;
    const Z = values.hostZone;
    const PZ = values.personaZone;

    // Explicit locale equal to the host default must be honoured end-to-end.
    const explicitLocale = runInContext(`(function () {
      var nf = new Intl.NumberFormat(${q(L)});
      return {
        locale: nf.resolvedOptions().locale,
        format: nf.format(1234.5),
        dtLocale: new Intl.DateTimeFormat(${q(L)}).resolvedOptions().locale
      };
    })()`, realm);
    const nativeExplicitLocale = runInContext(`(function () {
      var nf = new Intl.NumberFormat(${q(L)});
      return { locale: nf.resolvedOptions().locale, format: nf.format(1234.5),
        dtLocale: new Intl.DateTimeFormat(${q(L)}).resolvedOptions().locale };
    })()`, pristine);
    h.assert('BUG-17: an explicit locale equal to the host default is reported and formats as requested',
      explicitLocale.locale === L && explicitLocale.dtLocale === L &&
      explicitLocale.format === nativeExplicitLocale.format &&
      explicitLocale.locale === nativeExplicitLocale.locale,
      JSON.stringify(explicitLocale) + ' vs native ' + JSON.stringify(nativeExplicitLocale));

    // Explicit host-default timeZone must not be rewritten to the persona zone.
    const explicitZone = runInContext(`(function () {
      var dtf = new Intl.DateTimeFormat(${q(L)}, { timeZone: ${q(Z)} });
      var opts = dtf.resolvedOptions();
      var dtfDefaultLocale = new Intl.DateTimeFormat(undefined, { timeZone: ${q(Z)} });
      return {
        zone: opts.timeZone,
        format: dtf.format(0),
        locale: opts.locale,
        defaultLocaleZone: dtfDefaultLocale.resolvedOptions().timeZone,
        defaultLocaleFormat: dtfDefaultLocale.format(0),
        defaultLocaleLocale: dtfDefaultLocale.resolvedOptions().locale
      };
    })()`, realm);
    const nativeExplicitZone = runInContext(`(function () {
      var dtf = new Intl.DateTimeFormat(${q(L)}, { timeZone: ${q(Z)} });
      return { format: dtf.format(0), locale: dtf.resolvedOptions().locale,
        defaultFormat: new Intl.DateTimeFormat(${q(PL)}, { timeZone: ${q(Z)} }).format(0) };
    })()`, pristine);
    h.assert('BUG-17: an explicit timeZone equal to the host default is kept in report and formatting',
      explicitZone.zone === Z && explicitZone.format === nativeExplicitZone.format &&
      explicitZone.locale === L && explicitZone.defaultLocaleZone === Z &&
      explicitZone.defaultLocaleFormat === nativeExplicitZone.defaultFormat &&
      explicitZone.defaultLocaleLocale === PL,
      JSON.stringify(explicitZone) + ' native=' + JSON.stringify(nativeExplicitZone));

    // Genuinely omitted fields take the persona defaults, in both metadata and
    // formatting, and the persona defaults are normalized to gregory/latn.
    const defaults = runInContext(`(function () {
      return {
        nf: new Intl.NumberFormat(),
        dtf: new Intl.DateTimeFormat(),
        string: new Intl.DateTimeFormat().format(0)
      };
    })()`, realm);
    const defaultsOut = runInContext(`(function () {
      var nf = new Intl.NumberFormat();
      var dtf = new Intl.DateTimeFormat();
      return {
        nfLocale: nf.resolvedOptions().locale,
        nfNumbering: nf.resolvedOptions().numberingSystem,
        nfFormat: nf.format(1234.5),
        dtfLocale: dtf.resolvedOptions().locale,
        dtfZone: dtf.resolvedOptions().timeZone,
        dtfCalendar: dtf.resolvedOptions().calendar,
        dtfNumbering: dtf.resolvedOptions().numberingSystem,
        dtfString: dtf.format(0)
      };
    })()`, realm);
    const nativeDefaults = runInContext(`({
      nfFormat: new Intl.NumberFormat(${q(PL)}).format(1234.5),
      dtfString: new Intl.DateTimeFormat(${q(PL)}).format(0)
    })`, pristine);
    h.assert('BUG-17: omitted locale/timeZone report the persona and format in the persona locale',
      defaultsOut.nfLocale === PL && defaultsOut.nfNumbering === 'latn' &&
      defaultsOut.dtfLocale === PL && defaultsOut.dtfZone === PZ &&
      defaultsOut.dtfCalendar === 'gregory' && defaultsOut.dtfNumbering === 'latn' &&
      defaultsOut.nfFormat === nativeDefaults.nfFormat &&
      defaultsOut.dtfString === nativeDefaults.dtfString,
      JSON.stringify(defaultsOut) + ' native=' + JSON.stringify(nativeDefaults));

    // Explicit ar-EG / th-TH: native-resolved locale, calendar and numbering
    // system survive and formatting is byte-identical with a pristine realm.
    for (const tag of ['ar-EG', 'th-TH']) {
      const patched = runInContext(`(function () {
        var nf = new Intl.NumberFormat(${q(tag)});
        var dtf = new Intl.DateTimeFormat(${q(tag)});
        return {
          num: nf.resolvedOptions(), number: nf.format(1234.5),
          date: dtf.resolvedOptions(), dateString: dtf.format(0)
        };
      })()`, realm);
      const pristineResult = runInContext(`(function () {
        var nf = new Intl.NumberFormat(${q(tag)});
        var dtf = new Intl.DateTimeFormat(${q(tag)});
        return {
          num: nf.resolvedOptions(), number: nf.format(1234.5),
          date: dtf.resolvedOptions(), dateString: dtf.format(0)
        };
      })()`, pristine);
      h.assert('BUG-17: explicit ' + tag + ' keeps the engine-resolved metadata and formatting',
        patched.num.locale === pristineResult.num.locale &&
        patched.num.numberingSystem === pristineResult.num.numberingSystem &&
        patched.num.calendar === pristineResult.num.calendar &&
        patched.number === pristineResult.number &&
        patched.date.locale === pristineResult.date.locale &&
        patched.date.calendar === pristineResult.date.calendar &&
        patched.date.numberingSystem === pristineResult.date.numberingSystem &&
        patched.dateString === pristineResult.dateString &&
        (tag !== 'th-TH' || patched.date.calendar === pristineResult.date.calendar),
        JSON.stringify(patched) + ' vs ' + JSON.stringify(pristineResult));
    }
    const thaiCalendar = runInContext('new Intl.DateTimeFormat("th-TH").resolvedOptions().calendar', realm);
    const nativeThaiCalendar = runInContext('new Intl.DateTimeFormat("th-TH").resolvedOptions().calendar', pristine);
    h.assert('BUG-17: th-TH is not forced to gregory when the engine resolves another calendar',
      thaiCalendar === nativeThaiCalendar && (nativeThaiCalendar !== 'gregory' || thaiCalendar === 'gregory'),
      'patched=' + thaiCalendar + ' native=' + nativeThaiCalendar);

    // Japanese-era calendar: explicit tag and explicit option both survive.
    const japanese = runInContext(`(function () {
      var tagged = new Intl.DateTimeFormat('ja-JP-u-ca-japanese');
      var opted = new Intl.DateTimeFormat('ja-JP', { calendar: 'japanese' });
      var unspecified = new Intl.DateTimeFormat(undefined, { calendar: 'buddhist' });
      return {
        tagCalendar: tagged.resolvedOptions().calendar,
        tagFormat: tagged.format(0),
        optCalendar: opted.resolvedOptions().calendar,
        optFormat: opted.format(0),
        unspecifiedCalendar: unspecified.resolvedOptions().calendar,
        unspecifiedLocale: unspecified.resolvedOptions().locale,
        unspecifiedFormat: unspecified.format(0)
      };
    })()`, realm);
    const nativeJapanese = runInContext(`({
      tagFormat: new Intl.DateTimeFormat('ja-JP-u-ca-japanese').format(0),
      optFormat: new Intl.DateTimeFormat('ja-JP', { calendar: 'japanese' }).format(0),
      buddhistFormat: new Intl.DateTimeFormat(${q(PL)}, { calendar: 'buddhist' }).format(0)
    })`, pristine);
    h.assert('BUG-17: Japanese-era calendars keep their resolved calendar and era formatting',
      japanese.tagCalendar === 'japanese' && japanese.optCalendar === 'japanese' &&
      japanese.tagFormat === nativeJapanese.tagFormat &&
      japanese.optFormat === nativeJapanese.optFormat,
      JSON.stringify(japanese));
    h.assert('BUG-17: an explicit calendar option survives locale substitution',
      japanese.unspecifiedCalendar === 'buddhist' && japanese.unspecifiedLocale === PL &&
      japanese.unspecifiedFormat === nativeJapanese.buddhistFormat,
      JSON.stringify(japanese) + ' native=' + nativeJapanese.buddhistFormat);

    // Explicit numberingSystem option survives when only the locale is defaulted.
    const numbering = runInContext(`(function () {
      var nf = new Intl.NumberFormat(undefined, { numberingSystem: 'arab' });
      return { numbering: nf.resolvedOptions().numberingSystem,
        locale: nf.resolvedOptions().locale, format: nf.format(1234.5) };
    })()`, realm);
    const nativeNumbering = runInContext(
      'new Intl.NumberFormat(' + q(PL) + ", { numberingSystem: 'arab' }).format(1234.5)", pristine);
    h.assert('BUG-17: an explicit numberingSystem survives locale substitution',
      numbering.numbering === 'arab' && numbering.locale === PL &&
      numbering.format === nativeNumbering,
      JSON.stringify(numbering) + ' native=' + nativeNumbering);

    // Subclassing and shape: new.target is preserved and instances own nothing.
    const shape = runInContext(`(function () {
      class MyNumberFormat extends Intl.NumberFormat {}
      class MyDateTimeFormat extends Intl.DateTimeFormat {}
      var nf = new MyNumberFormat();
      var dtf = new MyDateTimeFormat();
      var base = new Intl.NumberFormat();
      return {
        nfSubclass: nf instanceof MyNumberFormat,
        nfBase: nf instanceof Intl.NumberFormat,
        nfProto: Object.getPrototypeOf(nf) === MyNumberFormat.prototype,
        nfLocale: nf.resolvedOptions().locale,
        dtfSubclass: dtf instanceof MyDateTimeFormat,
        dtfBase: dtf instanceof Intl.DateTimeFormat,
        dtfProto: Object.getPrototypeOf(dtf) === MyDateTimeFormat.prototype,
        dtfZone: dtf.resolvedOptions().timeZone,
        constructorIdentity: base.constructor === Intl.NumberFormat &&
          Object.getPrototypeOf(Intl.NumberFormat) === Function.prototype &&
          Intl.NumberFormat.name === 'NumberFormat' &&
          typeof Intl.NumberFormat.supportedLocalesOf === 'function',
        ownProps: Object.getOwnPropertyNames(base).length +
          Object.getOwnPropertyNames(new Intl.DateTimeFormat()).length
      };
    })()`, realm);
    h.assert('BUG-17: Intl subclasses keep their prototype and new.target',
      shape.nfSubclass && shape.nfBase && shape.nfProto && shape.nfLocale === PL &&
      shape.dtfSubclass && shape.dtfBase && shape.dtfProto && shape.dtfZone === PZ,
      JSON.stringify(shape));
    h.assert('BUG-17: the wrapped constructors keep native identity/prototype shape and instances own nothing',
      shape.constructorIdentity === true && shape.ownProps === 0,
      JSON.stringify(shape));

    // Date locale wrappers and the Number/String built-ins follow the same
    // default-only rule as the Intl constructors.
    const builtins = runInContext(`({
      numberDefault: (1234.5).toLocaleString(),
      numberExplicit: (1234.5).toLocaleString(${q(L)}),
      stringDefault: 'I'.toLocaleLowerCase(),
      compareDefault: 'a'.localeCompare('b'),
      dateDefault: new Date(0).toLocaleString(),
      dateExplicit: new Date(0).toLocaleString(${q(L)}),
      dateString: new Date(0).toString()
    })`, realm);
    const nativeBuiltins = runInContext(`({
      numberDefault: (1234.5).toLocaleString(${q(PL)}),
      numberExplicit: (1234.5).toLocaleString(${q(L)}),
      stringDefault: 'I'.toLocaleLowerCase(${q(PL)}),
      compareDefault: 'a'.localeCompare('b', ${q(PL)}),
      dateDefault: new Date(0).toLocaleString(${q(PL)}),
      dateExplicit: new Date(0).toLocaleString(${q(L)}),
      zoneLabel: (function () {
        var parts = new Intl.DateTimeFormat(${q(PL)}, { timeZone: ${q(PZ)}, timeZoneName: 'long' }).formatToParts(new Date(0));
        for (var i = 0; i < parts.length; i++) if (parts[i].type === 'timeZoneName') return parts[i].value;
        return '';
      })()
    })`, pristine);
    h.assert('BUG-17: locale built-ins and Date.toLocale* default to the persona and honour explicit locales',
      builtins.numberDefault === nativeBuiltins.numberDefault &&
      builtins.numberExplicit === nativeBuiltins.numberExplicit &&
      builtins.stringDefault === nativeBuiltins.stringDefault &&
      builtins.compareDefault === nativeBuiltins.compareDefault &&
      builtins.dateDefault === nativeBuiltins.dateDefault &&
      builtins.dateExplicit === nativeBuiltins.dateExplicit,
      JSON.stringify(builtins) + ' native=' + JSON.stringify(nativeBuiltins));
    h.assert('BUG-17: Date.toString finishes with the persona zone long label',
      nativeBuiltins.zoneLabel === '' ? true :
        builtins.dateString.slice(-nativeBuiltins.zoneLabel.length - 2) ===
          '(' + nativeBuiltins.zoneLabel + ')',
      'dateString=' + builtins.dateString + ' label=' + nativeBuiltins.zoneLabel);
  }

}
