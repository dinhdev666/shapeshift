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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { loadHookSupport } from '../lib/hook-support.ts';
import { SEED } from '../lib/fixtures.ts';

export const name = 'ISOLATED mirror hooks';


/**
 * Build one ISOLATED-shaped realm with the natives these three hooks replace.
 *
 * Every fixture is defined INSIDE the context on purpose: a realm seeded with
 * host-realm objects hands the hooks the host's own `Object.prototype`, and
 * `Object.getPrototypeOf(navigator)` is then a prototype every later suite in the
 * same process shares. The touch hook defines `maxTouchPoints` on whatever owns
 * it, so a host-realm navigator leaked a getter-only `maxTouchPoints` onto the
 * host's `Object.prototype` and the next suite's `Object.assign(target, {...})`
 * threw "Cannot set property maxTouchPoints of #<Object> which has only a
 * getter". Native shapes, one realm.
 * @returns {object} The vm sandbox, ready for `createContext`.
 */
function buildRealm () {
  return {
    console: { log: function () { }, error: function () { }, warn: function () { } },
    setTimeout,
    clearTimeout,
    queueMicrotask
  };
}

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
 * Evaluate the given runtime files into a realm and hand back the installers.
 * @param {object} h - Host harness (`h.read`, `h.ROOT`).
 * @param {object} sandbox - Realm from `buildRealm()`.
 * @param {Array<string>} files - Repo-relative paths, in load order.
 * @returns {object} The realm.
 */
function loadInto (h, sandbox, files) {
  createContext(sandbox);
  runInContext(NATIVES, sandbox, { filename: 'natives.js' });
  // content/hook_support.js is a manifest dependency of every hook file, so the
  // realm has to carry it before any hook is evaluated.
  loadHookSupport(sandbox);
  // A real patch tracker: `isPatched`/`markPatched` are exactly what makes a
  // second injection a no-op, so the stub has to remember its marks.
  runInContext('globalThis.ssHookInstallers = [];', sandbox);
  runInContext('globalThis.ssStealth = { patched: [], ' +
    'isPatched: function (fn) { return this.patched.indexOf(fn) !== -1; }, ' +
    'markPatched: function (fn) { if (this.patched.indexOf(fn) === -1) this.patched.push(fn); } };',
  sandbox);
  runInContext('globalThis.ssStatsTracker = { increment: function () {} };', sandbox);
  for (const file of files) {
    runInContext(readFileSync(join(h.BUILD, file), 'utf8'), sandbox, { filename: file });
  }
  return sandbox;
}

/**
 * Run the installer registered by a file, N times, the way a double injection
 * would.
 * @param {object} sandbox - Realm holding `ssHookInstallers`.
 * @param {string} envLiteral - Source of the `env` object.
 * @param {number} times - How many injections to simulate.
 * @returns {void}
 */
function install (sandbox, envLiteral, times) {
  const script = 'globalThis.ssHookInstallers.slice().forEach(function (installer) {' +
    ' installer(' + envLiteral + '); });';
  for (let i = 0; i < times; i++) runInContext(script, sandbox, { filename: 'drive-installers.js' });
}

/**
 * Run the PROP-14 / PROP-15 assertions.
 * @param {{assert: Function, section: Function, read: Function, ROOT: string}} h
 *   Host harness.
 * @returns {void}
 */
export function run (h) {
  h.section(name);

  // ======================================================================
  // PROP-14 - media: AudioContext.sampleRate is left completely alone
  // ======================================================================
  {
    const mediaRealm = buildRealm();
    loadInto(h, mediaRealm, ['content/hooks_media.js']);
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
    loadInto(h, touchRealm, ['core/hash.js', 'core/persona.js', 'content/hooks_touch.js']);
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
    loadInto(h, tzRealm, ['core/hash.js', 'core/persona.js', 'content/hooks_timezone.js']);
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
}
