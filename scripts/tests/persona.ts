// WS-A suite: the shared persona record (core/persona.js) and the surfaces that
// read it in both worlds.
//
// WHY this suite is separate from mainworld.ts: the items here are about
// AGREEMENT, not about a single patch. Every one of them is a pair of values
// that used to be drawn independently - deviceMemory beside the real panel, a
// locale beside an unrelated timezone, a spoofed screen beside a media query the
// style engine answered, a desktop platform beside five touch points - and a
// contradiction between two surfaces is a much stronger fingerprint than either
// value alone. So the assertions compare surfaces:
//
//   * the module record against the MAIN world (which inlines its own copy),
//   * the module record against the ISOLATED mirror,
//   * the record's locale against the region of the record's zone (an
//     independent table in this file, so the module cannot satisfy its own
//     test by being wrong twice).
//
// Host hints and wall-clock behaviour are injected rather than measured, so
// these assertions do not depend on the machine or the season the suite runs in.
import { createContext, runInContext } from 'node:vm';

import { completeConfig } from '../lib/handshake-fixture.ts';
import { loadHookSupport } from '../lib/hook-support.ts';
import { loadInjectorRealm } from '../lib/injector-realm.ts';
import { defineNav } from '../lib/vm-realm.ts';
import { stripJsComments } from '../lib/source-scan.ts';
import { HOSTS, SEED } from '../lib/fixtures.ts';
// IMP-16: the MAIN<->ISOLATED bridge is a transferred port, so this suite drives
// the same handshake mainworld.ts does and reuses its port stub rather than
// keeping a second spelling of it.
import { makePortPair } from './mainworld.ts';
import { mainConfigProof } from '../lib/handshake-fixture.ts';

export const name = 'shared persona record';


// A config that turns on exactly the surfaces this suite reads. Every other
// block in the injector is flag-gated, so leaving them `false` keeps the fake
// realm small without weakening the assertions - but the payload still has to be
// complete (GAP-01), which `completeConfig` guarantees from the injector's own
// key list.
const CONFIG = completeConfig({
  persona: 'windows',
  enableNavigatorFuzz: true,
  enableUserAgentProtection: true,
  enableScreenProtection: true,
  enableTimezoneProtection: true,
  enableTouchProtection: true,
  enableDetectionResistance: true
});

// `Navigator.deviceMemory` is specified as one of these six values, and Chrome
// caps at 8. ORACLE-01 exists because the old fuzz emitted 14-18.
const LEGAL_MEMORY = [0.25, 0.5, 1, 2, 4, 8];

// Independent region oracle for ORACLE-02: the area of the IANA zone a machine
// reporting that locale plausibly sits in. Written out by hand so a mistake in
// the module's own table cannot make this pass.
const LOCALE_AREAS = {
  'en-US': ['America', 'Pacific'],
  'en-GB': ['Europe', 'Africa', 'Asia'],
  'en-CA': ['America'],
  'en-AU': ['Australia'],
  'en-IN': ['Asia'],
  'en-NZ': ['Pacific'],
  'en-ZA': ['Africa'],
  'de-DE': ['Europe'],
  'de-AT': ['Europe'],
  'fr-FR': ['Europe', 'Africa'],
  'fr-CA': ['America'],
  'es-ES': ['Europe', 'Atlantic'],
  'es-MX': ['America'],
  'es-AR': ['America'],
  'pt-BR': ['America'],
  'pt-PT': ['Europe', 'Africa'],
  'ja-JP': ['Asia'],
  'vi-VN': ['Asia'],
  'th-TH': ['Asia'],
  'id-ID': ['Asia'],
  'km-KH': ['Asia'],
  'lo-LA': ['Asia'],
  'zh-CN': ['Asia'],
  'zh-TW': ['Asia'],
  'zh-HK': ['Asia'],
  'ko-KR': ['Asia'],
  'en-SG': ['Asia'],
  'en-PH': ['Asia'],
  'en-NG': ['Africa'],
  'en-KE': ['Africa'],
  'en-AE': ['Asia'],
  'en-PK': ['Asia'],
  'en-BD': ['Asia'],
  'en-LK': ['Asia'],
  'hi-IN': ['Asia'],
  'uz-UZ': ['Asia'],
  'az-AZ': ['Asia'],
  'ru-RU': ['Europe', 'Asia'],
  'it-IT': ['Europe'],
  'nl-NL': ['Europe'],
  'pl-PL': ['Europe'],
  'fr-BE': ['Europe'],
  'tr-TR': ['Europe'],
  'ar-EG': ['Africa'],
  'ar-SA': ['Asia'],
  'es-CO': ['America'],
  'es-PE': ['America'],
  'el-GR': ['Europe'],
  'fi-FI': ['Europe'],
  'ro-RO': ['Europe'],
  'ky-KG': ['Asia'],
  'es-BO': ['America'],
  'es-VE': ['America'],
  // BUG-08: zones that formerly borrowed a wrong-country tag now answer a
  // region-correct primary language for their own country.
  'es-CL': ['America'],
  'es-PY': ['America'],
  'pt-MZ': ['Africa'],
  'pt-CV': ['Atlantic'],
  'fr-CI': ['Africa'],
  'fr-PM': ['America'],
  'fr-NC': ['Pacific'],
  'fr-WF': ['Pacific'],
  'ar-DZ': ['Africa'],
  'ar-TN': ['Africa'],
  'fa-AF': ['Asia'],
  'fa-IR': ['Asia'],
  'kk-KZ': ['Asia'],
  'my-MM': ['Asia'],
  'en-GH': ['Africa'],
  'en-AQ': ['Antarctica'],
  'en-GS': ['Atlantic'],
  'en-BM': ['Atlantic'],
  'en-PN': ['Pacific'],
  'en-CC': ['Indian'],
  'en-NF': ['Pacific'],
  'en-CK': ['Pacific'],
  'en-UM': ['Pacific'],
  'en-KI': ['Pacific'],
  'en-FM': ['Pacific'],
  'en-TK': ['Pacific'],
  'en-PG': ['Pacific'],
  'en-SB': ['Pacific'],
  'en-NU': ['Pacific'],
  'en-TV': ['Pacific'],
  'sm-AS': ['Pacific'],
  'sm-WS': ['Pacific'],
  'bi-VU': ['Pacific'],
  'na-NR': ['Pacific']
};

// Host profiles, in the module's convention: minutes EAST of UTC on the two
// fixed sample instants (mid-January, mid-July 2024). Written out instead of
// measured so the suite asserts the same thing on every machine.


/**
 * Load core/persona.js in its own realm (with the real core/hash.js) so the
 * module is exercised exactly as a content script sees it.
 * @param {{read: Function}} h - Host harness.
 * @param {object} [extras] - Extra sandbox members (e.g. a stubbed Date).
 * @returns {object} The contextified sandbox, whose ssCreatePersona is live.
 */
function loadPersonaRealm (h, extras?) {
  const sandbox = Object.assign({
    console: { log: () => {}, error: () => {}, warn: () => {} }
  }, extras || {});
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  createContext(sandbox);
  runInContext(h.read('core/hash.js'), sandbox, { filename: 'hash.js' });
  runInContext(h.read('core/persona.js'), sandbox, { filename: 'persona.js' });
  return sandbox;
}

/**
 * The persona record for a synthetic host, read out of a fresh realm.
 * @param {object} realm - Result of loadPersonaRealm().
 * @param {number} seed - Identity seed.
 * @param {object} host - Host hints.
 * @param {string} [pin] - Pinned OS family.
 * @returns {object} The record.
 */
function record (realm, seed, host, pin?) {
  const payload = JSON.stringify(pin === undefined ? null : pin);
  realm.__seed = seed;
  realm.__host = host;
  realm.__pin = JSON.parse(payload);
  return JSON.parse(runInContext(
    'JSON.stringify(ssCreatePersona(__seed, { host: __host, pin: __pin === null ? undefined : __pin }))',
    realm));
}

/**
 * Build the minimum browser-shaped realm the injector needs for the surfaces
 * this suite reads: a prototype-based Navigator, a Screen, a media-query
 * engine that answers the REAL state, and the CSS entry points.
 *
 * P-3: the host is a parameter because the screen pick is host-dependent, and a
 * single hard-coded 1920x1080 panel is the one shape where the MAIN world's
 * inlined resolver and core/persona.js agree even when they disagree in
 * general. Fixing the panel at one size is what let the two copies drift.
 * @param {object} config - Handshake config payload.
 * @param {{cores?: number, dpr?: number, screenW?: number, screenH?: number}} [host]
 *   Real host shape; defaults to the 8-core 2x 1920x1080 panel.
 * @param {number} [seed] - Handshake seed; defaults to the suite seed.
 * @param {string} [withZone] - IANA zone the realm reports as the host's own.
 *   The injector MEASURES the host zone from `Intl` (the realm's real zone is
 *   whatever machine runs the suite), so a test that needs a foreign host - the
 *   BUG-03 sweep drives multi-locale zones the host country would otherwise
 *   pin away - stubs Date/Intl to report one fixed zone. Both come from the
 *   host realm on purpose: a `Date` built inside the context has no `.UTC` for
 *   the stubs to forward, and the suite already seeds host-shaped fixtures.
 * @returns {{sandbox: object, dispatch: Function, logs: string[]}} Realm.
 */
function buildInjectorRealm (root, config, host?, seed?, withZone?) {
  const handshakeSeed = seed === undefined ? SEED : seed;
  const real = host || {};
  const cores = Number(real.cores) || 8;
  const dpr = Number(real.dpr) || 2;
  const screenW = Number(real.screenW) || 1920;
  const screenH = Number(real.screenH) || 1080;
  const logs = [];
  const posted = [];
  function Navigator () {}
  defineNav(Navigator.prototype, 'hardwareConcurrency', () => cores);
  defineNav(Navigator.prototype, 'deviceMemory', () => 8);
  defineNav(Navigator.prototype, 'language', () => 'en-US');
  defineNav(Navigator.prototype, 'languages', () => ['en-US', 'en']);
  defineNav(Navigator.prototype, 'platform', () => 'Win32');
  defineNav(Navigator.prototype, 'userAgent', () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0');
  defineNav(Navigator.prototype, 'appVersion', () => '5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0');
  defineNav(Navigator.prototype, 'maxTouchPoints', () => 0);
  defineNav(Navigator.prototype, 'webdriver', () => false);
  defineNav(Navigator.prototype, 'plugins', () => []);
  defineNav(Navigator.prototype, 'mimeTypes', () => []);
  defineNav(Navigator.prototype, 'connection', () => ({ effectiveType: '4g', downlink: 10 }));
  defineNav(Navigator.prototype, 'storage', () => ({ estimate: () => Promise.resolve({ quota: 0, usage: 0 }) }));
  defineNav(Navigator.prototype, 'permissions', () => ({ query: () => Promise.resolve({ state: 'prompt' }) }));
  const navigator = Object.create(Navigator.prototype);

  function Screen () {}
  const screen = Object.create(Screen.prototype);
  Object.defineProperty(Screen.prototype, 'width', { get: () => screenW, enumerable: true, configurable: true });
  Object.defineProperty(Screen.prototype, 'height', { get: () => screenH, enumerable: true, configurable: true });
  Object.defineProperty(Screen.prototype, 'availWidth', { get: () => screenW, enumerable: true, configurable: true });
  Object.defineProperty(Screen.prototype, 'availHeight', { get: () => screenH - 40, enumerable: true, configurable: true });
  Object.defineProperty(Screen.prototype, 'colorDepth', { get: () => 24, enumerable: true, configurable: true });
  Object.defineProperty(Screen.prototype, 'pixelDepth', { get: () => 24, enumerable: true, configurable: true });

  // The media-query engine answers the REAL host state (no touch, low DPI), so
  // any value the hook answers instead of the native one is visible here.
  function MediaQueryList (query, matches) { this.media = query; this.matches = matches; }
  MediaQueryList.prototype.addEventListener = function () {};
  MediaQueryList.prototype.removeEventListener = function () {};
  const matchMedia = function (query) {
    return new MediaQueryList(query, false);
  };

  const sandbox: any = {
    console: {
      log: (...a) => logs.push(a.map(String).join(' ')),
      error: () => {},
      warn: () => {}
    },
    navigator, screen, Screen, Navigator, MediaQueryList, matchMedia,
    // The stealth pass registers `document.fonts.check` and the FontFaceSet
    // iterator, and it does that inside the same try block as the Intl
    // registrations - a realm without `document` therefore loses every
    // toString registration, which would silently weaken this suite.
    document: Object.assign(Object.create({ check: () => true }), { fonts: Object.create({ check: () => true }) }),
    // `performance` is read unguarded by the stealth pass (`registerNative(
    // performance, 'getEntriesByType')`), so a realm without it loses every
    // registration after that line - including all eight Intl ones.
    performance: {
      getEntriesByType: () => [],
      measureUserAgentSpecificMemory: () => Promise.resolve({ bytes: 12345, breakdown: [] }),
      now: () => 0
    },
    devicePixelRatio: dpr,
    location: { origin: 'https://ws-a-persona.test', href: 'https://ws-a-persona.test/' },
    CSS: { supports: () => false },
    setTimeout, clearTimeout, queueMicrotask,
    postMessage: (data) => posted.push(data),
    addEventListener: (type, fn) => { if (type === 'message') sandbox.__onmessage = fn; },
    __handlerProto: { ontouchstart: null },
    __root: root
  };
  sandbox.window = sandbox;
  const { innerGlobal } = loadInjectorRealm(root, sandbox, sandbox.__handlerProto);
  // BUG-03's foreign host: the injector MEASURES the host zone with
  // `new Intl.DateTimeFormat().resolvedOptions().timeZone`, and the machine this
  // suite runs on is single-locale (Asia/Saigon -> vi-VN), so a multi-locale
  // zone can only be driven by a realm that reports one. Only the no-argument
  // constructor is redirected - a call that names a zone, and every other Intl
  // member, is the real one, so the canonical-spelling pass and the offset probe
  // keep answering for themselves.
  if (withZone) {
    const RealFormat = Intl.DateTimeFormat;
    function ZoneFormat (locale, options) {
      const real = new RealFormat(locale, options);
      if (!options) {
        return {
          resolvedOptions: () => Object.assign(real.resolvedOptions(), { timeZone: withZone }),
          formatToParts: (date) => real.formatToParts(date),
          format: (date) => real.format(date)
        };
      }
      return real;
    }
    ZoneFormat.prototype = RealFormat.prototype;
    ZoneFormat.supportedLocalesOf = RealFormat.supportedLocalesOf;
    sandbox.Intl = new Proxy(Intl, {
      get: (target, prop) => (prop === 'DateTimeFormat' ? ZoneFormat : target[prop])
    });
  }
  // IMP-16: the config crosses a transferred port, so the realm hands one over
  // and posts the payload on it exactly as content/bootstrap.js does. The stub
  // delivers synchronously, which is what lets the suite assert on the install
  // in the same tick.
  const dispatch = () => {
    if (typeof sandbox.__onmessage !== 'function') return;
    const pair = makePortPair();
    sandbox.__onmessage({
      source: innerGlobal,
      origin: sandbox.location.origin,
      data: { type: 'SS_INIT_PAGE_HOOKS', protocol: 1 },
      ports: [pair.remote]
    });
    const payload = { protocol: 1, config, seed: handshakeSeed };
    (innerGlobal as any).ssDeliverPageHooks(payload, mainConfigProof(payload));
  };
  return { sandbox, dispatch, logs };
}

/**
 * Run the persona assertions.
 * @param {{assert: Function, section: Function, read: Function, ROOT: string}} h
 *   Host harness.
 * @returns {void}
 */
export function run (h) {
  h.section(name);

  const personaSrc = h.read('core/persona.js');
  const personaCode = stripJsComments(personaSrc);
  const realm = loadPersonaRealm(h);

  // =========================================================================
  // FEAT-02 - one frozen record, derived purely.
  // =========================================================================
  const seeds = [1, 2, 3, 17, 20260214, 99991];
  const unstable = seeds.filter((seed) => JSON.stringify(record(realm, seed, HOSTS.berlin)) !==
    JSON.stringify(record(realm, seed, HOSTS.berlin)));
  const distinct = new Set(seeds.map((seed) => JSON.stringify(record(realm, seed, HOSTS.berlin)))).size;
  h.assert('FEAT-02: the persona record is a pure function of (seed, host, pin)',
    unstable.length === 0 && distinct > 1,
    unstable.length
      ? 'the same seed produced two different records: ' + unstable.join(', ')
      : 'every seed produced the same record, so the seed is not an input');

  realm.__probe = record(realm, 4242, HOSTS.berlin);
  const frozen = runInContext(`(function () {
    var r = ssCreatePersona(4242, { host: __host });
    return {
      record: Object.isFrozen(r),
      screen: Object.isFrozen(r.screen),
      zones: Object.isFrozen(r.zones),
      keys: Object.keys(r)
    };
  })()`, Object.assign(realm, { __host: HOSTS.berlin }));
  h.assert('FEAT-02: the record and its nested parts are frozen',
    frozen.record && frozen.screen && frozen.zones,
    'a surface could mutate the shared record: ' + JSON.stringify(frozen));

  // PROP-23: the record used to publish `fonts`, a second installed-family table
  // that nothing read - the live answer comes from FONT_FAMILIES in
  // content/hooks_fonts.js and its inlined MAIN-world copy - and that had already
  // drifted from both (6 windows families against 59, 5 linux against 22). A dead
  // list that disagrees with the live one is worse than no list: it is the table a
  // future surface would trust. One font list only, and the record carries none.
  h.assert('PROP-23: the persona record carries no second font table',
    frozen.keys.indexOf('fonts') === -1 && personaCode.indexOf('OS_FONTS') === -1,
    'the record still publishes a font list nothing reads: ' + JSON.stringify(frozen.keys));

  // =========================================================================
  // P-3 - MAIN's inlined screen resolver IS the module's resolver.
  // =========================================================================
  // The injector carries its own copy of the family table and the pick, because
  // the MAIN world cannot require the ISOLATED module. The copy had drifted:
  // core/persona.js walks forward to the first family that COVERS the real
  // screen (IMP-13) while the injector made a bare weighted pick, so the two
  // disagreed on most (seed, host) pairs - and a panel smaller than the host
  // lets a maximised window read `innerWidth > screen.width`, which no real
  // machine does.
  //
  // The old assertions compared MAIN against the module on ONE host at ONE
  // seed, and 1920x1080 happens to be the shape where the two coincide. This
  // drives both across many hosts and seeds instead, so the agreement - not one
  // side's shape - is what is pinned.
  const P3_HOSTS = [
    { cores: 4, dpr: 1, screenW: 1366, screenH: 768 },
    { cores: 8, dpr: 1, screenW: 1920, screenH: 1080 },
    { cores: 12, dpr: 2, screenW: 2560, screenH: 1440 },
    { cores: 6, dpr: 2, screenW: 1512, screenH: 982 },
    { cores: 16, dpr: 2, screenW: 3840, screenH: 2160 }
  ];
  const P3_SEEDS = [1, 7919, 20260214, 4242, 99991, 65537];
  const panelMismatch = [];
  const tooSmall = [];
  for (const host of P3_HOSTS) {
    for (const seed of P3_SEEDS) {
      // One realm per (host, seed): the injector captures both at handshake
      // time and freezes the persona record it derived.
      const realmForPage = buildInjectorRealm(h.ROOT, CONFIG, host, seed);
      realmForPage.dispatch();
      const page = realmForPage.sandbox;
      const got = { w: page.screen.width, h: page.screen.height };
      const expected = record(realm, seed, host, CONFIG.persona);
      if (got.w !== expected.screen.w || got.h !== expected.screen.h) {
        panelMismatch.push(seed + '@' + host.screenW + 'x' + host.screenH +
          '=' + got.w + 'x' + got.h + ' want ' + expected.screen.w + 'x' + expected.screen.h);
      }
      // The point of IMP-13: the panel must never be smaller than the host.
      if (got.w < host.screenW || got.h < host.screenH) {
        tooSmall.push(seed + '@' + host.screenW + 'x' + host.screenH +
          '=' + got.w + 'x' + got.h);
      }
    }
  }
  h.assert('P-3: the MAIN world reports the module’s panel on every host and seed',
    panelMismatch.length === 0,
    panelMismatch.slice(0, 6).join(' | ') +
    (panelMismatch.length > 6 ? ' | ...' + (panelMismatch.length - 6) + ' more' : ''));
  h.assert('P-3: the MAIN world never reports a panel smaller than the real screen',
    tooSmall.length === 0,
    tooSmall.slice(0, 6).join(' | '));

  h.assert('FEAT-02: the derivation reads no wall clock and no RNG',
    !personaCode.includes('Date.now(') &&
    !personaCode.includes('Math.random') &&
    !personaCode.includes('getTimezoneOffset') &&
    !/new Date\(\s*\)/.test(personaCode) &&
    !personaCode.includes('performance.now('),
    'a nondeterministic source reached the persona derivation');

  h.assert('FEAT-02: the persona global is in the concealment list',
    h.read('core/stealth.js').includes("'ssCreatePersona'"),
    'Object.keys(globalThis) would name the persona module');

  const manifest = JSON.parse(h.read('manifest.json'));
  const isolatedScripts = manifest.content_scripts[0].js;
  h.assert('FEAT-02: core/persona.js loads in the ISOLATED world before the hooks',
    isolatedScripts.indexOf('core/persona.js') !== -1 &&
    isolatedScripts.indexOf('core/persona.js') < isolatedScripts.indexOf('content/hooks_navigator.js') &&
    isolatedScripts.indexOf('core/persona.js') < isolatedScripts.indexOf('content/bootstrap.js'),
    'the module is not a manifest dependency of the hooks that read it');

  // =========================================================================
  // ORACLE-01 - deviceMemory is one of the values Chrome can report.
  // =========================================================================
  const pins = [undefined, 'windows', 'mac', 'linux', 'android', 'auto'];
  const seen = new Set();
  const illegal = [];
  for (const pin of pins) {
    for (let seed = 1; seed <= 96; seed++) {
      const rec = record(realm, seed * 7919, HOSTS.berlin, pin);
      seen.add(rec.memory);
      if (LEGAL_MEMORY.indexOf(rec.memory) === -1) illegal.push(pin + ':' + seed + '=' + rec.memory);
    }
  }
  h.assert('ORACLE-01: every persona memory class is a legal Navigator.deviceMemory value',
    illegal.length === 0 && seen.size > 1,
    'illegal values: ' + illegal.slice(0, 5).join(', ') + ' (distinct seen: ' + seen.size + ')');

  h.assert('ORACLE-01: the memory class never exceeds the Chrome cap of 8',
    Array.from(seen).every((v: any) => v <= 8),
    'a persona advertised ' + Math.max.apply(null, Array.from(seen)) + ' GB of memory');

  // =========================================================================
  // ORACLE-02 - locale and timezone are two halves of one identity.
  // =========================================================================
  const mismatched = [];
  let localeSamples = 0;
  for (const hostName in HOSTS) {
    for (let seed = 1; seed <= 40; seed++) {
      const rec = record(realm, seed * 104729, HOSTS[hostName]);
      if (!rec.locale) continue;
      localeSamples++;
      const area = String(rec.zone).split('/')[0];
      if ((LOCALE_AREAS[rec.locale] || []).indexOf(area) === -1) {
        mismatched.push(rec.locale + '@' + rec.zone);
      }
      if (rec.zones.indexOf(rec.zone) === -1) mismatched.push(rec.zone + ' not in zones of ' + rec.locale);
      if (rec.languages[0] !== rec.locale || rec.languages[1] !== rec.locale.split('-')[0]) {
        mismatched.push(JSON.stringify(rec.languages) + ' for ' + rec.locale);
      }
    }
  }
  h.assert('ORACLE-02: the locale is chosen from the region of the chosen zone',
    mismatched.length === 0 && localeSamples > 100,
    mismatched.slice(0, 5).join(', ') + ' (samples: ' + localeSamples + ')');

  // =========================================================================
  // ORACLE-22 - the zone is selected by DST RULES, never by today's offset.
  // =========================================================================
  const seasonShadow = [];
  for (const hostName in HOSTS) {
    for (const seed of [11, 20260214, 777]) {
      const january = loadPersonaRealm(h, {
        Date: (function () {
          const RealDate = Date;
          function StubDate (...args) {
            return args.length === 0 ? new RealDate(Date.UTC(2024, 0, 20, 9, 0, 0)) : new RealDate(...(args as [any]));
          }
          StubDate.prototype = RealDate.prototype;
          StubDate.now = () => Date.UTC(2024, 0, 20, 9, 0, 0);
          StubDate.UTC = RealDate.UTC;
          StubDate.parse = RealDate.parse;
          return StubDate;
        })()
      });
      const july = loadPersonaRealm(h, {
        Date: (function () {
          const RealDate = Date;
          function StubDate (...args) {
            return args.length === 0 ? new RealDate(Date.UTC(2024, 6, 20, 9, 0, 0)) : new RealDate(...(args as [any]));
          }
          StubDate.prototype = RealDate.prototype;
          StubDate.now = () => Date.UTC(2024, 6, 20, 9, 0, 0);
          StubDate.UTC = RealDate.UTC;
          StubDate.parse = RealDate.parse;
          return StubDate;
        })()
      });
      const a = JSON.stringify(record(january, seed, HOSTS[hostName]));
      const b = JSON.stringify(record(july, seed, HOSTS[hostName]));
      if (a !== b) seasonShadow.push(hostName + ':' + seed);
    }
  }
  h.assert('ORACLE-22: the record is identical on both sides of a DST boundary',
    seasonShadow.length === 0 && !personaCode.includes('getTimezoneOffset'),
    'the season changed the identity for: ' + seasonShadow.slice(0, 4).join(', '));

  // The zone must also be DST-compatible with the host, or the page can catch it
  // by comparing resolvedOptions().timeZone against getTimezoneOffset() in a
  // month the module never looked at.
  const offsetOf = (zone, ms) => {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    const parts = dtf.formatToParts(new Date(ms));
    const f: any = {};
    for (const p of parts) if (p.type !== 'literal') f[p.type] = p.value;
    return Math.round((Date.UTC(+f.year, +f.month - 1, +f.day, +f.hour, +f.minute, +f.second) - ms) / 60000);
  };
  const A = Date.UTC(2024, 0, 15, 12);
  const B = Date.UTC(2024, 6, 15, 12);
  const incompatible = [];
  for (const hostName in HOSTS) {
    const host = HOSTS[hostName];
    for (let seed = 1; seed <= 12; seed++) {
      const rec = record(realm, seed * 6151, host);
      if (!rec.locale) continue;
      if (offsetOf(rec.zone, A) !== host.offsetA || offsetOf(rec.zone, B) !== host.offsetB) {
        incompatible.push(rec.zone + ' vs ' + hostName);
      }
    }
  }
  h.assert('ORACLE-22: the spoofed zone keeps the host offsets on both sample dates',
    incompatible.length === 0,
    'zone/host DST mismatch: ' + incompatible.slice(0, 4).join(', '));

  // =========================================================================
  // GAP-76 - the host hints are captured once per realm, not per derivation.
  // =========================================================================
  // The ISOLATED hooks patch `screen.width`, `devicePixelRatio` and
  // `hardwareConcurrency` with the persona's own values, so a re-read of the
  // globals fed the spoofed screen back in as the "real" host and the record
  // drifted once the hooks were installed. The test drives the module WITHOUT
  // a `host` option (which is the path that reads the globals) in a realm whose
  // globals are real, derives, then overwrites those globals with the record's
  // own values and derives again: the two records must be identical.
  const driftRealm = loadPersonaRealm(h);
  driftRealm.screen = Object.assign(Object.create({}), {
    width: 1920, height: 1080, availWidth: 1920, availHeight: 1040,
    colorDepth: 24, pixelDepth: 24
  });
  driftRealm.devicePixelRatio = 2;
  driftRealm.navigator = Object.assign(Object.create({}), {
    hardwareConcurrency: 8, deviceMemory: 8, language: 'de-DE',
    languages: ['de-DE', 'de'], platform: 'Win32', maxTouchPoints: 0,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0',
    appVersion: '5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0',
    webdriver: false, plugins: [], mimeTypes: []
  });
  const driftSeed = 20260214;
  const first = JSON.parse(runInContext(
    'JSON.stringify(ssCreatePersona(' + driftSeed + '))', driftRealm));
  // The hooks would overwrite exactly these three globals with the record's
  // own values. Doing it here simulates the second read.
  driftRealm.screen.width = first.screen.w;
  driftRealm.screen.height = first.screen.h;
  driftRealm.devicePixelRatio = first.screen.dpr;
  driftRealm.navigator.hardwareConcurrency = first.cores;
  const second = JSON.parse(runInContext(
    'JSON.stringify(ssCreatePersona(' + driftSeed + '))', driftRealm));
  h.assert('GAP-76: the host hints are captured once per realm, not per derivation',
    JSON.stringify(first) === JSON.stringify(second),
    'the record drifted after the globals were patched: ' +
      JSON.stringify(first) + ' vs ' + JSON.stringify(second));

  // =========================================================================
  // GAP-94 - the two static tables inside core/persona.js agree in both
  // directions.
  // =========================================================================
  // `LOCALE_ZONES` is the only index a host's real zone can be reached from,
  // and `ZONE_SIGNATURES` is the only place its two DST offsets come from. They
  // are hand-maintained literals (regenerated by `node scripts/regen-zones.ts`
  // for the signatures only), so nothing stops a zone from being added to one
  // and forgotten in the other. A zone reachable from a locale but missing from
  // the signature table is a HARD throw at createPersona() time, and a
  // signature with no locale behind it is dead weight that can never be picked.
  //
  // The tables live inside the module's IIFE, so this parses the SOURCE rather
  // than reaching for a global: publishing them would add two `ss*` globals
  // that exist only for the test.
  const personaTableSrc = h.read('core/persona.js');
  const tableBody = (marker) => {
    const start = personaTableSrc.indexOf(marker);
    if (start === -1) return '';
    return personaTableSrc.slice(start, personaTableSrc.indexOf('\n  };', start));
  };
  const localeZoneTable = {};
  {
    const body = tableBody('const LOCALE_ZONES = {');
    const re = /'([a-z]{2}-[A-Z]{2})':\s*\[([^\]]*)\]/g;
    let m;
    while ((m = re.exec(body))) {
      localeZoneTable[m[1]] = m[2].split(',').map((z) => z.trim().replace(/'/g, '')).filter(Boolean);
    }
  }
  const signatureTable = {};
  {
    const body = tableBody('const ZONE_SIGNATURES = {');
    const re = /'([A-Za-z_+\/-]+)':\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/g;
    let m;
    while ((m = re.exec(body))) signatureTable[m[1]] = [Number(m[2]), Number(m[3])];
  }
  h.assert('GAP-94: the locale index actually parsed out of the source',
    Object.keys(localeZoneTable).length >= 20,
    'parsed ' + Object.keys(localeZoneTable).length + ' locales');
  h.assert('GAP-94: the signature table actually parsed out of the source',
    Object.keys(signatureTable).length >= 40,
    'parsed ' + Object.keys(signatureTable).length + ' zones');
  // Direction 1: every zone a locale can reach has a signature, so a host in it
  // gets a persona instead of the offset-pair fallback.
  const indexedZones = new Set<string>();
  const missingSignatures = [];
  Object.keys(localeZoneTable).forEach((locale) => {
    localeZoneTable[locale].forEach((zone) => {
      indexedZones.add(zone);
      if (!signatureTable[zone]) missingSignatures.push(locale + ' -> ' + zone);
    });
  });
  h.assert('GAP-94: every indexed zone has a signature',
    missingSignatures.length === 0,
    'no signature for: ' + missingSignatures.slice(0, 5).join(', '));
  // Direction 2: every signature belongs to a zone some locale can reach. An
  // orphan entry is never consulted and hides a rename (e.g. `Asia/Katmandu`
  // vs `Asia/Kathmandu`) that would otherwise only show up on a user's machine.
  const orphanSignatures = Object.keys(signatureTable).filter((zone) => !indexedZones.has(zone));
  h.assert('GAP-94: every signature is backed by a zone the index can map',
    orphanSignatures.length === 0,
    'unreachable signatures: ' + orphanSignatures.slice(0, 5).join(', '));

  // =========================================================================
  // BUG-08 - every locale tag is an assigned, region-correct BCP-47 tag for
  // the country of every zone it lists, and selection follows the country.
  // =========================================================================
  const countryTable: Record<string, string> = {};
  {
    const body = tableBody('const ZONE_COUNTRY');
    const re = /'([^']+)':\s*'([A-Z]{2})'/g;
    let m;
    while ((m = re.exec(body))) countryTable[m[1]] = m[2];
  }
  h.assert('BUG-08: the zone-country table parsed from the source',
    Object.keys(countryTable).length >= 140,
    'parsed ' + Object.keys(countryTable).length + ' zones');
  const invalidLocaleTags: string[] = [];
  const wrongCountryLocales: string[] = [];
  const unlistedZones: string[] = [];
  Object.keys(localeZoneTable).forEach((locale) => {
    let maximized: Intl.Locale | null = null;
    try {
      maximized = new Intl.Locale(locale).maximize();
    } catch (_) {
      invalidLocaleTags.push(locale + ' (throws)');
      return;
    }
    const region = locale.split('-')[1];
    if (!maximized.script) invalidLocaleTags.push(locale + ' (unassigned language)');
    if (maximized.region !== region) invalidLocaleTags.push(locale + ' (maximizes to ' + maximized.region + ')');
    localeZoneTable[locale].forEach((zone) => {
      if (!countryTable[zone]) unlistedZones.push(zone);
      else if (countryTable[zone] !== region) {
        wrongCountryLocales.push(locale + ' -> ' + zone + ' (' + countryTable[zone] + ')');
      }
    });
  });
  h.assert('BUG-08: every locale tag is an assigned BCP-47 tag with its own region',
    invalidLocaleTags.length === 0,
    invalidLocaleTags.slice(0, 6).join(', '));
  h.assert('BUG-08: every zone is listed only under locales of its own country',
    wrongCountryLocales.length === 0 && unlistedZones.length === 0,
    'mismatched: ' + wrongCountryLocales.slice(0, 5).join(', ') +
      ' unlisted: ' + unlistedZones.slice(0, 5).join(', '));
  const retiredLocales = ['mm-MM', 'ws-WS', 'ki-KI', 'nr-NR', 'as-AS', 'pg-PG', 'vu-VU', 'tv-TV',
    'sb-SB', 'fm-FM', 'nu-NU', 'nc-NC', 'wf-WF'];
  h.assert('BUG-08: the unassigned and wrong-country tags are gone',
    retiredLocales.every((tag) => !(tag in localeZoneTable)),
    'still present: ' + retiredLocales.filter((tag) => tag in localeZoneTable).join(', '));
  // Drive the real derivation through the zones the old alphabetical pick got
  // wrong: Chile/Paraguay came out es-AR, Greenland en-US, American Samoa as-AS.
  const localeExamples: Array<[string, string]> = [
    ['America/Santiago', 'es-CL'],
    ['America/Coyhaique', 'es-CL'],
    ['America/Asuncion', 'es-PY'],
    ['America/Godthab', 'kl-GL'],
    ['Pacific/Pago_Pago', 'sm-AS'],
    ['Asia/Bangkok', 'th-TH'],
    ['America/Toronto', 'en-CA'],
    ['Asia/Kolkata', 'en-IN']
  ];
  const wrongLocalePicks: string[] = [];
  for (const [zone, wantLocale] of localeExamples) {
    const host = {
      cores: 8, dpr: 2, screenW: 1920, screenH: 1080,
      zone: zone, offsetA: offsetOf(zone, A), offsetB: offsetOf(zone, B)
    };
    for (const seed of [1, 4242, 99991]) {
      const rec = record(realm, seed, host);
      if (rec.locale !== wantLocale) {
        wrongLocalePicks.push(zone + '@' + seed + '=' + rec.locale + ' want ' + wantLocale);
      }
    }
  }
  h.assert('BUG-08: zone-country selection fixes Chile, Paraguay, Greenland, American Samoa and Thailand',
    wrongLocalePicks.length === 0,
    wrongLocalePicks.slice(0, 6).join(' | '));

  // =========================================================================
  // IMP-02 - the derivation and the canonical zone name are cached per realm,
  // and an alias host no longer pays for a linear probe of every table zone.
  // =========================================================================
  {
    const makeCountingRealm = () => {
      let constructions = 0;
      function CountingDateTimeFormat (...args) {
        constructions += 1;
        return new Intl.DateTimeFormat(...(args as [any]));
      }
      CountingDateTimeFormat.prototype = Intl.DateTimeFormat.prototype;
      const countingIntl = Object.create(Intl);
      countingIntl.DateTimeFormat = CountingDateTimeFormat;
      const box = loadPersonaRealm(h, { Intl: countingIntl });
      return { box, count: () => constructions };
    };
    const cached = makeCountingRealm();
    cached.box.__seed = 20260301;
    const first = runInContext('JSON.stringify(ssCreatePersona(__seed))', cached.box);
    const coldCount = cached.count();
    const second = runInContext('JSON.stringify(ssCreatePersona(__seed))', cached.box);
    cached.box.__same = runInContext(
      '(function(){var a=ssCreatePersona(__seed);var b=ssCreatePersona(__seed);return a===b;})()',
      cached.box);
    h.assert('IMP-02: a repeated host-free derivation is served from the per-realm cache',
      second === first && cached.box.__same === true && cached.count() === coldCount,
      JSON.stringify({ cold: coldCount, warm: cached.count(), same: cached.box.__same }));

    // A synthetic host is caller data, not the realm's captured host: the same
    // (seed, pin) may describe different machines, so those calls are not
    // memoised under the host-free key.
    const hostKeys = runInContext(`(function () {
      var a = ssCreatePersona(7, { host: __a });
      var b = ssCreatePersona(7, { host: __b });
      return { same: a === b, equal: JSON.stringify(a) === JSON.stringify(b), a: a.cores, b: b.cores };
    })()`, Object.assign(cached.box, { __a: HOSTS.berlin, __b: HOSTS.newYork }));
    h.assert('IMP-02: host-keyed derivations bypass the host-free cache',
      hostKeys.same === false && hostKeys.equal === false,
      JSON.stringify(hostKeys));

    // Alias hosts: the static canonical map resolves the host's country, and
    // the report name is the canonical spelling the engine itself answers.
    const canonicalOf = (zone) => new Intl.DateTimeFormat('en-US', { timeZone: zone })
      .resolvedOptions().timeZone;
    const aliasCases: Array<[string, string, string, number, number]> = [
      ['Asia/Saigon', 'Asia/Ho_Chi_Minh', 'vi-VN', 420, 420],
      ['Asia/Calcutta', 'Asia/Kolkata', 'en-IN', 330, 330],
      ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires', 'es-AR', -180, -180]
    ];
    const aliasFailures: string[] = [];
    for (const [hostZone, tableZone, wantLocale, offsetA, offsetB] of aliasCases) {
      const host = { cores: 8, dpr: 2, screenW: 1920, screenH: 1080,
        zone: hostZone, offsetA: offsetA, offsetB: offsetB };
      for (const seed of [1, 4242]) {
        const rec = record(realm, seed, host);
        if (rec.locale !== wantLocale || rec.zone !== canonicalOf(tableZone)) {
          aliasFailures.push(hostZone + '@' + seed + '=' + rec.locale + '@' + rec.zone +
            ' want ' + wantLocale + '@' + canonicalOf(tableZone));
        }
      }
    }
    h.assert('IMP-02: canonical alias hosts resolve to their table country and report the canonical name',
      aliasFailures.length === 0, aliasFailures.slice(0, 4).join(' | '));

    const aliasCold = makeCountingRealm();
    const aliasHost = { cores: 8, dpr: 2, screenW: 1920, screenH: 1080,
      zone: 'Asia/Saigon', offsetA: 420, offsetB: 420 };
    aliasCold.box.__host = aliasHost;
    runInContext('ssCreatePersona(4242, { host: __host })', aliasCold.box);
    h.assert('IMP-02: an alias host does not sweep every table zone on the cold path',
      aliasCold.count() <= 3, 'built ' + aliasCold.count() + ' formatters for an alias host');
  }

  // And every indexed zone has to be a name the platform can actually resolve,
  // or the offset probe throws and the zone is silently dropped from the pool at
  // runtime. `Intl.supportedValuesOf('timeZone')` is the wrong oracle for this:
  // it lists CANONICAL names, and the table deliberately carries widely-used
  // aliases (`Asia/Kolkata`, `Asia/Katmandu`, `America/Godthab`) because real
  // operating systems report those. The property that matters is that
  // `new Intl.DateTimeFormat(..., { timeZone })` succeeds, so test exactly that.
  const unresolvableZones = Array.from(indexedZones).filter((zone) => {
    try {
      const resolved = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
      return typeof resolved !== 'string' || resolved === '';
    } catch (_) {
      return true;
    }
  });
  h.assert('GAP-94: every indexed zone is a real IANA zone',
    unresolvableZones.length === 0,
    'Intl cannot resolve: ' + unresolvableZones.slice(0, 5).join(', '));
  // The signature shape: two integers, and never an inverted DST pair (a zone
  // whose winter offset is east of its summer one would make the candidate
  // filter match the wrong half of the year).
  const badSignatures = Object.keys(signatureTable).filter((zone) => {
    const sig = signatureTable[zone];
    return !Number.isInteger(sig[0]) || !Number.isInteger(sig[1]) ||
      Math.abs(sig[0]) > 14 * 60 || Math.abs(sig[1]) > 14 * 60;
  });
  h.assert('GAP-94: every signature is a legal pair of offsets',
    badSignatures.length === 0,
    'illegal: ' + badSignatures.slice(0, 5).join(', '));

  // =========================================================================
  // FEAT-02 (runtime) - the MAIN world reads the module's record.
  // =========================================================================
  // The realm below runs on the REAL host (it has no synthetic hint), so the
  // record it must read is the one for that host: 8 cores, a 2x 1920x1080 panel
  // and the process timezone, which is exactly what the fake Navigator/Screen
  // above report. Comparing MAIN against a record built from a DIFFERENT host
  // would be a test bug, not a finding.
  const realZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const liveHost = {
    cores: 8,
    dpr: 2,
    screenW: 1920,
    screenH: 1080,
    zone: realZone,
    offsetA: offsetOf(realZone, A),
    offsetB: offsetOf(realZone, B)
  };
  const main = buildInjectorRealm(h.ROOT, CONFIG);
  main.dispatch();
  const w = main.sandbox;
  // `persona: 'windows'` above is a PIN, so the record the page must read is the
  // pinned one - comparing against an unpinned (seed-drawn) record would compare
  // two different identities.
  const liveRecord = record(realm, SEED, liveHost, CONFIG.persona);
  const pageState = {
    deviceMemory: w.navigator.deviceMemory,
    cores: w.navigator.hardwareConcurrency,
    languages: w.navigator.languages.slice(),
    language: w.navigator.language,
    screenW: w.screen.width,
    screenH: w.screen.height,
    dpr: w.devicePixelRatio,
    timeZone: runInContext('new Intl.DateTimeFormat().resolvedOptions().timeZone', w),
    maxTouchPoints: w.navigator.maxTouchPoints,
    // BUG-09 owns how the inherited accessor is shadowed; what ORACLE-08 pins
    // here is that a desktop persona does not ADVERTISE a handler.
    touchStartValue: w.ontouchstart,
    // SHAPE-07: `in` is the check detectors actually use, and it only answers
    // false once the accessor is removed from the object that owns it.
    touchHandlerVisible: runInContext("'ontouchstart' in window", w)
  };
  h.assert('FEAT-02: the page reads the record’s memory class and core count',
    pageState.deviceMemory === liveRecord.memory &&
    pageState.cores === liveRecord.cores,
    'MAIN memory/cores = ' + pageState.deviceMemory + '/' + pageState.cores +
    ' record = ' + liveRecord.memory + '/' + liveRecord.cores);
  h.assert('FEAT-02: the page reads the record’s panel and pixel ratio',
    pageState.screenW === liveRecord.screen.w &&
    pageState.screenH === liveRecord.screen.h &&
    pageState.dpr === liveRecord.screen.dpr,
    'MAIN ' + pageState.screenW + 'x' + pageState.screenH + '@' + pageState.dpr +
    ' record ' + liveRecord.screen.w + 'x' + liveRecord.screen.h + '@' + liveRecord.screen.dpr);
  h.assert('FEAT-02: the page reads the same locale and zone the record chose',
    pageState.language === (liveRecord.languages ? liveRecord.languages[0] : 'en-US') &&
    JSON.stringify(pageState.languages) ===
      JSON.stringify(liveRecord.languages || ['en-US', 'en']) &&
    pageState.timeZone === liveRecord.zone,
    'MAIN ' + pageState.language + '@' + pageState.timeZone +
    ' record ' + JSON.stringify(liveRecord.languages) + '@' + liveRecord.zone);

  // =========================================================================
  // ORACLE-03 - every Intl constructor reports the same locale.
  // =========================================================================
  const CONSTRUCTORS = [
    'DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules',
    'RelativeTimeFormat', 'Segmenter', 'ListFormat', 'DisplayNames'
  ];
  const patchedRows = CONSTRUCTORS.map(
    (name) => [name, runInContext(intlProbe(name), w)]);
  // The native BASELINE comes from a clean realm, so "the patch invented a
  // field" is judged against what V8 actually returns rather than against a
  // hand-written expectation that could drift with Node's ICU.
  const pristine = createContext({});
  const nativeRows = CONSTRUCTORS.map(
    (name) => [name, runInContext(intlProbe(name), pristine)]);
  // The expectation is the NATIVE constructor asked for the spoofed locale:
  // `new Intl.Collator('vi-VN')` canonically resolves to 'vi', so comparing the
  // raw tag would measure ICU's canonicalisation, not the patch. IMP-05 means an
  // explicit request is reported back unchanged, which is exactly what this
  // baseline does.
  const nativeForSpoofed = CONSTRUCTORS.map(
    (name) => [name, runInContext(intlProbe(name, pageState.language), pristine)]);
  const localeDrift = patchedRows
    .filter(([, out], i) => out.locale !== nativeForSpoofed[i][1].locale)
    .map(([name, out], i) => name + '=' + out.locale +
      ' want ' + nativeForSpoofed[i][1].locale);
  h.assert('ORACLE-03: all eight locale-reporting Intl constructors agree with navigator.language',
    localeDrift.length === 0,
    localeDrift.join(', ') + ' vs navigator.language=' + pageState.language);
  const invented = patchedRows
    .filter(([, out], i) => out.keys !== nativeRows[i][1].keys)
    .map(([name, out], i) => name + ' keys ' + out.keys + ' vs native ' + nativeRows[i][1].keys);
  h.assert('ORACLE-03: no constructor reports a field its native resolvedOptions omits',
    invented.length === 0,
    invented.join('; '));
  const nativePrints = patchedRows.filter(([, out]) => out.source.indexOf('[native code]') === -1);
  h.assert('ORACLE-03: every patched resolvedOptions still prints as native code',
    nativePrints.length === 0,
    'toString() exposed the hook on: ' + nativePrints.map(([n]) => n).join(', '));

  // =========================================================================
  // ORACLE-04 - one predicate decides whether the language is spoofed.
  // =========================================================================
  const toggled = buildInjectorRealm(h.ROOT, Object.assign({}, CONFIG, {
    navigator: { shuffleLanguages: false }
  }));
  toggled.dispatch();
  const tw = toggled.sandbox;
  const toggledLanguage = tw.navigator.language;
  const toggledIntl = runInContext('new Intl.DateTimeFormat().resolvedOptions().locale', tw);
  h.assert('ORACLE-04: with shuffleLanguages off both surfaces stay on the host locale',
    toggledLanguage === 'en-US' && toggledIntl === 'en-US',
    'navigator.language=' + toggledLanguage + ' Intl.locale=' + toggledIntl);
  h.assert('ORACLE-04: the toggle is part of the one language predicate',
    /const languageSpoofEnabled = zoneSpoofEnabled &&[\s\S]{0,160}shuffleLanguages !== false/.test(
      stripJsComments(h.read('content/page_world_injector.js'))) &&
    /const zoneSpoofEnabled = config\.enableTimezoneProtection !== false &&[\s\S]{0,120}persona\.zone/.test(
      stripJsComments(h.read('content/page_world_injector.js'))),
    'the injector still gates the Intl locale on a predicate of its own');

  // IMP-05 (page side): a formatter that NAMES a zone or a locale keeps it.
  // `resolvedOptions()` takes no arguments, so the request is read off the
  // resolved value; the host default is the "nothing was requested" marker.
  const asked = runInContext(`(function () {
    var zone = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo' }).resolvedOptions();
    var locale = new Intl.NumberFormat('ja-JP').resolvedOptions();
    var dflt = new Intl.DateTimeFormat().resolvedOptions();
    return { zoned: zone.timeZone, locale: locale.locale, dflt: dflt.timeZone };
  })()`, w);
  h.assert('IMP-05: an explicitly requested zone is reported back unchanged',
    asked.zoned === 'Asia/Tokyo', 'reported ' + asked.zoned);
  h.assert('IMP-05: an explicitly requested locale is reported back unchanged',
    asked.locale === 'ja-JP', 'reported ' + asked.locale);
  h.assert('IMP-05: a request with no zone still reports the persona zone',
    asked.dflt === liveRecord.zone,
    'reported ' + asked.dflt + ' record ' + liveRecord.zone);

  // =========================================================================
  // BUG-03 - a zone that names more than one locale answers ONE locale.
  // =========================================================================
  // core/persona.js picks the locale with `ZONE_LOCALES[zone].slice().sort()[0]`
  // and deliberately does NOT consult the seed: a zone that named two locales
  // depending on the seed would be a per-zone pool that disagreed with itself.
  // The MAIN-world copy still drew with `hashString(seedU + ':tz:locale') %
  // localeChoices.length`, so for every zone whose table names more than one
  // locale (Toronto is both en-CA and fr-CA, Kolkata both en-IN and hi-IN) the
  // page reported a different locale than the
  // module. `Intl` in the page and the ISOLATED mirror then described two
  // different machines.
  //
  // The host zone cannot be chosen by a realm directly - the injector MEASURES
  // it from `Intl` - so the realm is given a Date/Intl pair that reports one
  // fixed zone (`withZone`). The machine timezone is Asia/Saigon, whose own
  // country (VN) pins the pick to one single-locale zone, so a foreign host is
  // the only way to drive the multi-locale rows through the real derivation.
  {
    const injectorSource = h.read('content/page_world_injector.js');
    const localeZones: Record<string, string[]> = {};
    const tableStart = injectorSource.indexOf('const PERSONA_LOCALE_ZONES = {');
    const localeZonesBody = injectorSource.slice(tableStart,
      injectorSource.indexOf('\n    };', tableStart));
    const localeRowRe = /'([a-z]{2}-[A-Z]{2})':\s*\[([^\]]*)\]/g;
    let localeRow;
    while ((localeRow = localeRowRe.exec(localeZonesBody))) {
      localeZones[localeRow[1]] = localeRow[2].split(',')
        .map((zone) => zone.trim().replace(/'/g, '')).filter(Boolean);
    }
    const zoneLocales: Record<string, string[]> = {};
    Object.keys(localeZones).forEach((locale) => {
      localeZones[locale].forEach((zone) => {
        if (!zoneLocales[zone]) zoneLocales[zone] = [];
        if (zoneLocales[zone].indexOf(locale) === -1) zoneLocales[zone].push(locale);
      });
    });
    const multiLocaleZones = Object.keys(zoneLocales)
      .filter((zone) => zoneLocales[zone].length > 1).sort();
    h.assert('BUG-03: the tables still name the bilingual same-country zones',
      multiLocaleZones.indexOf('America/Toronto') !== -1 &&
      multiLocaleZones.indexOf('Asia/Kolkata') !== -1,
      'parsed ' + multiLocaleZones.length + ' multi-locale zones from the injector source: ' +
      multiLocaleZones.slice(0, 6).join(', '));

    // Zones whose DST signature is shared by several zones, so the pick reaches
    // them, and which name two locales - so the old seeded draw had a real
    // chance of disagreeing with the module.
    // BUG-08: the corrected table keeps only zones whose two locales name the
    // SAME country (Canada, India). Every other zone now has one region-correct
    // locale, so there is no candidate list to disagree about.
    const BUG03_ZONES = ['America/Toronto', 'Asia/Kolkata'];
    const mismatch: string[] = [];
    let samples = 0;
    for (const zone of BUG03_ZONES) {
      const choices = (zoneLocales[zone] || []).slice().sort();
      if (choices.length < 2) {
        mismatch.push(zone + ' names only ' + JSON.stringify(zoneLocales[zone]));
        continue;
      }
      // tzdb spelling: the table key can be a backward alias the engine never
      // reports (`Asia/Kolkata` answers `Asia/Calcutta` here), so both the
      // stubbed host and the expected page value use the canonical name.
      const canonicalZone = new Intl.DateTimeFormat('en-US', { timeZone: zone })
        .resolvedOptions().timeZone;
      const host = {
        cores: 8, dpr: 2, screenW: 1920, screenH: 1080,
        zone: zone, offsetA: offsetOf(zone, A), offsetB: offsetOf(zone, B)
      };
      for (const seed of [1, 2, 4242, 20260214, 65537]) {
        const realmForPage = buildInjectorRealm(h.ROOT, CONFIG, host, seed, canonicalZone);
        realmForPage.dispatch();
        const page = realmForPage.sandbox;
        const pageZone = runInContext(
          'new Intl.DateTimeFormat().resolvedOptions().timeZone', page);
        const moduleRecord = record(realm, seed, host, CONFIG.persona);
        samples++;
        if (pageZone !== canonicalZone) {
          mismatch.push(zone + '@' + seed + ': page zone ' + pageZone +
            ' want canonical ' + canonicalZone);
          continue;
        }
        if (page.navigator.language !== choices[0]) {
          mismatch.push(zone + '@' + seed + ': page locale ' + page.navigator.language +
            ' want ' + choices[0]);
        }
        if (moduleRecord.locale !== choices[0]) {
          mismatch.push(zone + '@' + seed + ': module locale ' + moduleRecord.locale +
            ' want ' + choices[0]);
        }
        if (new Intl.DateTimeFormat('en-US', { timeZone: zone })
          .resolvedOptions().timeZone !== canonicalZone) {
          mismatch.push(zone + '@' + seed + ': page zone ' + pageZone +
            ' is not the canonical ' + canonicalZone);
        }
      }
    }
    h.assert('BUG-03: every multi-locale zone answers the same locale in the page and the module',
      mismatch.length === 0 && samples >= 10,
      mismatch.slice(0, 5).join(' | ') + ' (samples ' + samples + ')');
    // Scope the source half to comment-free text: the retired expression is
    // NAMED in the comment that explains the fix, and a grep over the raw file
    // would fail on its own documentation.
    const injectorCode = stripJsComments(injectorSource);
    h.assert('BUG-03: the MAIN copy no longer draws the locale from the seed',
      injectorCode.indexOf("hashString(seedU + ':tz:locale')") === -1 &&
      injectorCode.indexOf('PERSONA_ZONE_LOCALES[zone].slice().sort()') !== -1 &&
      injectorCode.indexOf('locale = localeChoices[0]') !== -1,
      'the seeded locale draw is still in page_world_injector.js');
  }


  // =========================================================================
  // ORACLE-05 - the panel families answer from the spoofed screen.
  // =========================================================================
  const mm = (query) => w.matchMedia(query).matches;
  const panelRows = [
    ['(device-width: ' + pageState.screenW + 'px)', true],
    ['(device-height: ' + pageState.screenH + 'px)', true],
    ['(max-device-width: ' + pageState.screenW + 'px)', true],
    ['(min-device-width: ' + (pageState.screenW + 100) + 'px)', false],
    ['(device-aspect-ratio: ' + aspect(pageState.screenW, pageState.screenH) + ')', true],
    ['(min-resolution: ' + pageState.dpr + 'dppx)', true],
    ['(-webkit-min-device-pixel-ratio: ' + pageState.dpr + ')', true],
    ['(min-resolution: ' + (pageState.dpr * 96) + 'dpi)', true]
  ];
  const wrongPanel = panelRows
    .filter(([query, expected]) => mm(query) !== expected)
    .map(([query, expected]) => query + ' -> ' + mm(query) + ' (want ' + expected + ')');
  h.assert('ORACLE-05: device-width/height/aspect-ratio/resolution answer from the spoofed panel',
    wrongPanel.length === 0,
    wrongPanel.join('; '));

  // =========================================================================
  // ORACLE-08 / ORACLE-09 - touch capability follows the persona OS.
  // =========================================================================
  h.assert('ORACLE-08: a desktop persona has no touch points and no ontouchstart',
    pageState.maxTouchPoints === 0 && pageState.touchStartValue === undefined,
    'maxTouchPoints=' + pageState.maxTouchPoints +
    ' window.ontouchstart=' + JSON.stringify(pageState.touchStartValue));
  h.assert('ORACLE-09: pointer and hover media features follow the same persona',
    mm('(pointer: fine)') === true && mm('(any-pointer: fine)') === true &&
    mm('(pointer: coarse)') === false && mm('(any-pointer: coarse)') === false &&
    mm('(hover: hover)') === true && mm('(hover: none)') === false,
    'touch-free persona answered: coarse=' + mm('(pointer: coarse)') +
    ' hoverNone=' + mm('(hover: none)'));

  const mobile = record(realm, SEED, HOSTS.berlin, 'android');
  h.assert('ORACLE-08: the mobile branch exists and is reachable only by an explicit pin',
    mobile.mobile === true && mobile.os === 'android' &&
    LEGAL_MEMORY.indexOf(mobile.memory) !== -1,
    'a pinned android persona is not touch capable: ' + JSON.stringify(mobile));

  // =========================================================================
  // The ISOLATED mirror reads the same record.
  // =========================================================================
  h.assert('FEAT-02: the ISOLATED hooks derive from the same module, not their own tables',
    h.read('content/hooks_navigator.js').includes('ssCreatePersona(navSeed') &&
    h.read('content/hooks_screen.js').includes('ssCreatePersona(screenSeed') &&
    h.read('content/hooks_timezone.js').includes('ssCreatePersona(tzSeed') &&
    !h.read('content/hooks_navigator.js').includes('LANGUAGE_PERSONAS') &&
    !h.read('content/hooks_screen.js').includes('commonResolutions') &&
    !h.read('content/hooks_timezone.js').includes('timezonesByOffset'),
    'a mirror still draws its own value instead of reading the persona');
  // The real proof: run the three ISOLATED hooks on the SAME host the page realm
  // just ran on and compare what a page would read out of each world. The two
  // copies are separate code (the MAIN world cannot load core/), so this is the
  // assertion that keeps the inline copy honest.
  const mirror = runIsolatedMirror(h, SEED, liveHost, CONFIG);
  const parity = [
    ['deviceMemory', mirror.deviceMemory, liveRecord.memory],
    ['hardwareConcurrency', mirror.hardwareConcurrency, liveRecord.cores],
    ['screen.width', mirror.screenW, liveRecord.screen.w],
    ['screen.height', mirror.screenH, liveRecord.screen.h],
    ['devicePixelRatio', mirror.dpr, liveRecord.screen.dpr],
    ['timeZone', mirror.timeZone, liveRecord.zone],
    ['language', mirror.language, liveRecord.languages[0]]
  ].filter(([, got, want]) => got !== want)
    .map(([field, got, want]) => field + ' ISOLATED=' + got + ' record=' + want);
  h.assert('FEAT-02: the ISOLATED hooks report the same machine the MAIN world does',
    parity.length === 0,
    parity.join('; '));
  // P-7: availLeft/availTop were pinned only in the MAIN world, and the verify
  // check for them is labelled "both worlds" while grepping one file. Both
  // worlds now pin 0, and this is the parity half of that claim: a real desktop
  // reports 0 for both, and a non-zero value is a multi-monitor tell that also
  // contradicts the spoofed availWidth.
  h.assert('P-7: the ISOLATED world pins availLeft/availTop to 0 like the MAIN world',
    mirror.availLeft === 0 && mirror.availTop === 0,
    'ISOLATED availLeft/availTop = ' + mirror.availLeft + '/' + mirror.availTop);
  // GAP-09: the ISOLATED world must keep the realm's Intl identity. Replacing
  // `Intl.DateTimeFormat` with a wrapper that forwards to the native
  // constructor protected nothing and made
  // `Object.getPrototypeOf(Intl.DateTimeFormat)` stop being Function.prototype -
  // two facts a page reads in one line, and a shape the MAIN world never
  // changed.
  h.assert('GAP-09: the ISOLATED Intl.DateTimeFormat keeps the native identity',
    mirror.intlCtorProtoIsFunctionProto === true &&
    mirror.intlInstanceCtorMatches === true,
    'ctor prototype is Function.prototype=' + mirror.intlCtorProtoIsFunctionProto +
    ', instance.constructor matches=' + mirror.intlInstanceCtorMatches);
  h.assert('GAP-09: the zone is still spoofed through resolvedOptions',
    mirror.timeZone === liveRecord.zone,
    'timeZone=' + mirror.timeZone + ' record=' + liveRecord.zone);

  h.assert('SHAPE-08: the ISOLATED touch hook answers from the same persona as MAIN',
    mirror.maxTouchPoints === pageState.maxTouchPoints &&
    mirror.maxTouchPoints === (liveRecord.mobile ? 5 : 0),
    'ISOLATED=' + mirror.maxTouchPoints + ' MAIN=' + pageState.maxTouchPoints +
    ' record.mobile=' + liveRecord.mobile);
  h.assert('SHAPE-07: a touch-free persona hides the inherited handler in both worlds',
    pageState.touchHandlerVisible === false && mirror.touchHandlerVisible === false,
    'MAIN in=' + pageState.touchHandlerVisible + ' ISOLATED in=' + mirror.touchHandlerVisible);
  h.assert('FEAT-02: the ISOLATED language list is the record’s, not the host’s',
    mirror.language === pageState.language &&
    JSON.stringify(mirror.languages) === JSON.stringify(pageState.languages),
    'ISOLATED=' + JSON.stringify(mirror.languages) + ' MAIN=' + JSON.stringify(pageState.languages));

  // =========================================================================
  // IP-06 - the locale is a FUNCTION of the chosen zone.
  // =========================================================================
  // The old derivation matched the zone's CONTINENT with a loose regex
  // (`^([A-Za-z]+)/`) and then picked a locale from that region bucket, so the
  // country half of the locale was unrelated to the zone: Europe/Paris could
  // answer en-GB and America/Punta_Arenas could answer es-MX. A locale and a zone
  // that disagree are a contradiction a page reads in one line
  // (Intl.DateTimeFormat().resolvedOptions().timeZone beside navigator.language),
  // which is a stronger tell than either value alone.
  //
  // The oracle is the property itself, not a second hand-written zone table: one
  // zone must always answer the SAME locale, whatever the seed or the host. A
  // per-zone country table that disagreed with itself would fail this; a
  // wrong-but-consistent table is what ORACLE-02's independent area list covers.
  {
    const localeByZone = new Map<string, string>();
    const zoneConflicts: string[] = [];
    let zoneSamples = 0;
    for (const hostName in HOSTS) {
      for (let seed = 1; seed <= 40; seed++) {
        const rec = record(realm, seed * 15485863, HOSTS[hostName]);
        if (!rec.locale || !rec.zone) continue;
        zoneSamples++;
        const seen = localeByZone.get(rec.zone);
        if (seen === undefined) localeByZone.set(rec.zone, rec.locale);
        else if (seen !== rec.locale) zoneConflicts.push(rec.zone + ': ' + seen + ' vs ' + rec.locale);
        if (rec.locale.split('-')[1] === undefined) zoneConflicts.push(rec.locale + ' has no country');
      }
    }
    // The sample guards keep the gate from passing vacuously: 200 records over
    // the five fixture hosts reach 7 distinct zones, so the floor is 5 zones -
    // a derivation that answered one zone for every host would still fail.
    h.assert('IP-06: one zone always answers the same locale',
      zoneConflicts.length === 0 && zoneSamples > 100 && localeByZone.size >= 5,
      zoneConflicts.slice(0, 5).join(', ') +
        ' (samples ' + zoneSamples + ', zones ' + localeByZone.size + ')');
    h.assert('IP-06: the loose region regex is gone from the module',
      !personaCode.includes('LOCALE_REGION_RE'),
      'the continent-regex derivation is still in core/persona.js');
  }

  // =========================================================================
  // IP-23 - the record carries the touch count both worlds report.
  // =========================================================================
  // maxTouchPoints was decided separately by content/hooks_touch.js and by the
  // MAIN world's inlined copy, so the two could disagree on the one surface whose
  // whole purpose is to agree with `ontouchstart` and the pointer media features.
  // The record now owns the number, and this pins the rule: 0 on a desktop, 5 on
  // a mobile persona, 10 on the one phone-shaped Windows profile.
  {
    const touchRule: string[] = [];
    const touchPins = [undefined, 'windows', 'mac', 'linux', 'android', 'auto'];
    for (const pin of touchPins) {
      for (let seed = 1; seed <= 48; seed++) {
        const rec = record(realm, seed * 32452843, HOSTS.berlin, pin);
        const want = rec.mobile === true ? (rec.os === 'windows' ? 10 : 5) : 0;
        if (rec.maxTouchPoints !== want) {
          touchRule.push(String(pin) + ':' + seed + '=' + rec.maxTouchPoints + ' want ' + want);
        }
      }
    }
    h.assert('IP-23: the record carries maxTouchPoints and it follows the OS rule',
      touchRule.length === 0,
      touchRule.slice(0, 5).join(', '));
    h.assert('IP-23: maxTouchPoints is part of the frozen record',
      frozen.keys.indexOf('maxTouchPoints') !== -1,
      'the record keys are ' + JSON.stringify(frozen.keys));
    h.assert('IP-23: the ISOLATED touch hook and the record agree',
      mirror.maxTouchPoints === liveRecord.maxTouchPoints,
      'ISOLATED=' + mirror.maxTouchPoints + ' record=' + liveRecord.maxTouchPoints);
  }
}

/**
 * Drive content/hooks_navigator.js, hooks_screen.js and hooks_timezone.js in one
 * ISOLATED-shaped realm and read back what they installed.
 * @param {{read: Function}} h - Host harness.
 * @param {number} seed - Identity seed (same one the page realm used).
 * @param {object} host - The real host to report: cores, dpr, screen size, zone.
 * @param {object} config - Handshake config, so both worlds get the same flags.
 * @returns {object} The values the mirror installed.
 */
function runIsolatedMirror (h, seed, host, config) {
  function Navigator () {}
  defineNav(Navigator.prototype, 'hardwareConcurrency', () => host.cores);
  defineNav(Navigator.prototype, 'deviceMemory', () => 8);
  defineNav(Navigator.prototype, 'language', () => 'de-DE');
  defineNav(Navigator.prototype, 'languages', () => ['de-DE', 'de']);
  defineNav(Navigator.prototype, 'maxTouchPoints', () => 5);
  defineNav(Navigator.prototype, 'platform', () => 'Win32');
  defineNav(Navigator.prototype, 'userAgent', () =>
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36');
  defineNav(Navigator.prototype, 'appVersion', () => '5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0');
  const navigator = Object.create(Navigator.prototype);

  function Screen () {}
  const screen = Object.create(Screen.prototype);
  const panel = {
    width: host.screenW, height: host.screenH,
    availWidth: host.screenW, availHeight: host.screenH - 40,
    colorDepth: 24, pixelDepth: 24
  };
  for (const key in panel) {
    Object.defineProperty(Screen.prototype, key, {
      get: () => panel[key], enumerable: true, configurable: true
    });
  }

  const sandbox: any = {
    console: { log: () => {}, error: () => {}, warn: () => {} },
    navigator, screen, Screen, Navigator,
    devicePixelRatio: host.dpr,
    location: { origin: 'https://ws-a-persona.test', href: 'https://ws-a-persona.test/' }
  };
  sandbox.globalThis = sandbox;
  createContext(sandbox);
  // The host is a touch machine (maxTouchPoints 5 above), so the window inherits
  // the handler the way a real touch laptop's does - the situation SHAPE-07 is
  // about. The ISOLATED hook has to remove it from the object that owns it,
  // which is the whole point: deleting it off the receiver succeeds and removes
  // nothing.
  //
  // The inheritance is built inside the context on purpose. Seeding it with
  // `Object.setPrototypeOf(sandbox, ...)` before `createContext()` relied on how
  // V8 copies the sandbox's prototype onto the global proxy, and that differs
  // between Node releases: on Node 20 the hook's prototype walk never found the
  // owner, fell back to shadowing the receiver, and `'ontouchstart' in window`
  // stayed true while the same code passed on Node 22. A window whose chain is
  // built from the real global cannot drift that way.
  runInContext(`(function () {
    var g = globalThis;
    var handlerOwner = Object.create(g);
    handlerOwner.ontouchstart = null;
    var fakeWindow = Object.create(handlerOwner);
    fakeWindow.window = fakeWindow;
    fakeWindow.self = fakeWindow;
    fakeWindow.top = fakeWindow;
    var documentOwner = Object.create(g);
    documentOwner.ontouchstart = null;
    var fakeDocument = Object.create(documentOwner);
    g.window = fakeWindow;
    g.self = fakeWindow;
    g.document = fakeDocument;
  })();`, sandbox, { filename: 'mirror-realm.js' });
  // content/hook_support.js is a manifest dependency of every hook file, so the
  // realm has to carry it before any hook is evaluated.
  loadHookSupport(sandbox);
  const files = [
    'core/hash.js',
    // The manifest loads the persona module before every hook file; the mirror
    // under test has to see it in the same order.
    'core/persona.js',
    // The timezone installer patches Intl only when `ssStealth` exists (it wraps
    // the whole patch in an isPatched/markPatched guard), so a sandbox without
    // it silently installs nothing - the real tree always has it.
    'core/stealth.js',
    'content/hooks_navigator.js',
    'content/hooks_screen.js',
    'content/hooks_timezone.js',
    // SHAPE-08: the touch mirror passed `config.persona` where createPersona
    // expects `{ pin }`, so it drew an UNPINNED identity while its three
    // siblings honoured the pin. Loading it here keeps that honest.
    'content/hooks_touch.js'
  ];
  for (const file of files) {
    runInContext(h.read(file), sandbox, { filename: file });
  }
  runInContext(`(function () {
    var installers = globalThis.ssHookInstallers || [];
    var env = { seed: ${seed}, config: ${JSON.stringify(config)} };
    for (var i = 0; i < installers.length; i++) installers[i](env);
  })();`, sandbox, { filename: 'drive-mirror.js' });
  return runInContext(`({
    deviceMemory: navigator.deviceMemory,
    hardwareConcurrency: navigator.hardwareConcurrency,
    language: navigator.language,
    languages: navigator.languages.slice(),
    screenW: window.screen.width,
    screenH: window.screen.height,
    availLeft: window.screen.availLeft,
    availTop: window.screen.availTop,
    dpr: window.devicePixelRatio,
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    maxTouchPoints: navigator.maxTouchPoints,
    touchHandlerVisible: 'ontouchstart' in window,
    // GAP-09: two measured identity facts. Replacing the constructor with a
    // wrapper that returns the native instance breaks both.
    intlCtorProtoIsFunctionProto:
      Object.getPrototypeOf(Intl.DateTimeFormat) === Function.prototype,
    intlInstanceCtorMatches:
      new Intl.DateTimeFormat().constructor === Intl.DateTimeFormat
  })`, sandbox);
}

/**
 * Format a `w / h` aspect ratio the way a media query compares it, reduced by
 * the greatest common divisor so `(device-aspect-ratio: 16/9)` parses.
 * @param {number} width - Panel width in CSS pixels.
 * @param {number} height - Panel height in CSS pixels.
 * @returns {string} `w/h` with both terms integral.
 */
function aspect (width, height) {
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(width, height) || 1;
  return (width / d) + '/' + (height / d);
}

/**
 * Source for one Intl probe: the resolved options, their exact key list and the
 * `toString()` of the (possibly patched) accessor.
 * @param {string} name - Intl constructor name.
 * @returns {string} JavaScript source to run inside a realm.
 */
function intlProbe (name, locale?: string) {
  // IMP-05: the probe must ask for the DEFAULT locale, because a request that
  // names a locale is now reported back unchanged (as it is natively). Passing
  // "en-US" here would measure the request, not the spoof.
  const requested = locale === undefined ? '' : JSON.stringify(locale);
  const args = name === 'DisplayNames'
    ? (requested || 'undefined') + ', { type: "language" }'
    : requested;
  return `(function () {
    var o = new Intl.${name}(${args}).resolvedOptions();
    return {
      keys: Object.keys(o).sort().join(','),
      locale: o.locale,
      calendar: o.calendar,
      numberingSystem: o.numberingSystem,
      source: Intl.${name}.prototype.resolvedOptions.toString()
    };
  })()`;
}
