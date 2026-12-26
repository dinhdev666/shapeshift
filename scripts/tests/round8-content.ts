// Round 8 content-infrastructure regressions.
//
// Covers the content-owned fixes that do not belong to a single surface:
// BUG-09 (per-origin overrides survive the live config reload), BUG-14 (worker
// shim builder self-destructs), BUG-15 (late-injected self-test binds to the
// stable MAIN request, top frame only, sentinels are unavailable), BUG-17
// (explicit Intl locale/timeZone are honoured in the worker realm), BUG-18
// (shared UI helpers tolerate corrupt entries and round properly), plus the
// FEAT-01 page-check surface list.
import { createContext, runInContext } from 'node:vm';

export const name = 'round 8 content infrastructure';

interface SuiteHost {
  assert: (label: string, condition: unknown, detail?: string) => void;
  section: (name: string) => void;
  ROOT: string;
  BUILD: string;
  read: (rel: string) => string;
}

const PERSONA = {
  hardwareConcurrency: 8,
  deviceMemory: 8,
  platform: 'Win32',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/156.0.0.0',
  appVersion: '5.0 (Windows)',
  language: 'de-DE',
  languages: ['de-DE', 'de'],
  locale: 'de-DE',
  timeZone: 'Europe/Berlin',
  zoneLabel: 'Mitteleuropäische Zeit (Berlin)',
  zoneLabels: {},
  userAgentData: {
    brands: [{ brand: 'Chromium', version: '156' }],
    mobile: false,
    platform: 'Windows'
  }
};

function inVm<T = any> (sandbox: Record<string, any>, code: string, filename?: string): T {
  return runInContext(code, sandbox, filename ? { filename } : undefined) as T;
}

/**
 * BUG-09: boot the real core/config.js + content/bootstrap.js against a fake
 * chrome.storage whose onChanged listeners can be fired by the test.
 */
function bootOverrideRealm (h: SuiteHost) {
  const store: Record<string, any> = {
    ssConfig: {
      persona: 'auto',
      canvasNoiseStrength: 2,
      audioNoiseStrength: 1e-7,
      perOriginFingerprint: true,
      useStrongKDF: false,
      debug: true
    },
    ss_site_settings: {
      'https://override.example': {
        persona: 'mac',
        noiseOverrides: { canvasNoiseStrength: 7 }
      }
    },
    ss_salt_generation: 1
  };
  const changeListeners: Array<(changes: any, area: string) => void> = [];
  const messages: any[] = [];
  const logs: string[] = [];
  const sandbox: Record<string, any> = {
    console: {
      log (...args: any[]) { logs.push(args.map(String).join(' ')); },
      warn () {}, error () {}, info () {}
    },
    setTimeout, clearTimeout, URL,
    crypto: { getRandomValues (buffer: any) { return buffer; } },
    location: { origin: 'https://override.example' },
    document: { referrer: '', querySelector () { return null; } },
    postMessage () {},
    chrome: {
      runtime: {
        lastError: undefined,
        sendMessage (message: any) { messages.push(message); return Promise.resolve({ success: true }); }
      },
      storage: {
        local: {
          get (keys: string | string[], callback: (result: any) => void) {
            const wanted = Array.isArray(keys) ? keys : [keys];
            const result: Record<string, any> = {};
            for (const key of wanted) {
              if (Object.prototype.hasOwnProperty.call(store, key)) {
                result[key] = JSON.parse(JSON.stringify(store[key]));
              }
            }
            callback(result);
          }
        },
        onChanged: {
          addListener (fn: (changes: any, area: string) => void) { changeListeners.push(fn); }
        }
      }
    },
    ssGetSalt: async function () { return 'unit-salt'; },
    ssHashString: function () { return 1; },
    ssDeriveSeed: function () { return 2; },
    ssCreatePRNG: function () { return function () { return 0.5; }; },
    ssDeriveSurfaceSeed: function () { return 3; }
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  inVm(sandbox, h.read('core/config-schema.js'), 'config-schema.js');
  inVm(sandbox, h.read('core/config.js'), 'config.js');
  inVm(sandbox, h.read('content/bootstrap.js'), 'bootstrap.js');
  return { sandbox, store, changeListeners, messages, logs };
}

/**
 * Load worker_shim.js into a bare realm with a captured-timer stub.
 */
function loadWorkerShim (h: SuiteHost, options?: { location?: any, document?: any }) {
  const timers: Array<{ fn: Function, ms: number }> = [];
  const sandbox: Record<string, any> = {
    console: { log () {}, warn () {}, error () {} },
    location: (options && options.location) || { hostname: 'example.test', pathname: '/', ancestorOrigins: [] },
    document: (options && options.document) || { querySelector () { return null; } },
    setTimeout (fn: Function, ms: number) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout () {}
  };
  createContext(sandbox);
  inVm(sandbox, h.read('content/worker_shim.js'), 'worker_shim.js');
  return { sandbox, timers };
}

function fireTimers (timers: Array<{ fn: Function, ms: number }>, predicate: (ms: number) => boolean) {
  timers.filter((entry) => predicate(entry.ms)).forEach((entry) => entry.fn());
}

/**
 * Build a clean worker-shaped realm (no shim yet) so BUG-17 can compare the
 * patched realm with the host Intl it would have used.
 */
function buildWorkerRealm (h: SuiteHost, withShim: boolean, persona: Record<string, any>) {
  const timers: Array<{ fn: Function, ms: number }> = [];
  const sandbox: Record<string, any> = {
    console: { log () {}, warn () {}, error () {} },
    setTimeout (fn: Function, ms: number) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout () {},
    __persona: persona
  };
  createContext(sandbox);
  inVm(sandbox,
    'function WorkerNavigator(){}\n' +
    'var NAV=["hardwareConcurrency","deviceMemory","platform","userAgent","appVersion","language","languages"];\n' +
    'for(var i=0;i<NAV.length;i++){(function(key){\n' +
    '  Object.defineProperty(WorkerNavigator.prototype,key,{\n' +
    '    get:function(){return key==="languages"?["en-US"]:(key==="hardwareConcurrency"||key==="deviceMemory"?4:"host");},\n' +
    '    enumerable:true,configurable:true});\n' +
    '})(NAV[i]);}\n' +
    'Object.defineProperty(WorkerNavigator.prototype,"userAgentData",{\n' +
    '  get:function(){return {brands:[{brand:"Host",version:"1"}],mobile:false,platform:"HostOS",\n' +
    '    getHighEntropyValues:function(){return Promise.resolve({});},toJSON:function(){return {};}};},\n' +
    '  enumerable:true,configurable:true});\n' +
    'globalThis.navigator=Object.create(WorkerNavigator.prototype);', 'worker-base.js');
  if (withShim) {
    inVm(sandbox, h.read('content/worker_shim.js'), 'worker_shim.js');
    const source = inVm<string>(sandbox, 'ssBuildWorkerShim(__persona)', 'worker-build.js');
    inVm(sandbox, source, 'worker-shim-source.js');
  }
  return { sandbox, timers };
}

/**
 * BUG-15: a REAL private-port bridge loaded from content/stats_tracker.js,
 * then content_main.js (document_start), then test_fingerprint.js (the late
 * on-demand injection). The fake MAIN end answers over the port.
 */
function loadSelfTestRealm (h: SuiteHost, options?: { topDifferent?: boolean }) {
  const timers: any[] = [];
  const sent: any[] = [];
  const chromeListeners: Array<Function> = [];
  let localPort: any = null;
  let remotePort: any = null;
  const sandbox: Record<string, any> = {
    console: { log () {}, warn () {}, error () {} },
    location: { origin: 'https://selftest.example' },
    document: { referrer: '', hidden: false, visibilityState: 'visible', fonts: null, querySelector () { return null; } },
    navigator: {
      hardwareConcurrency: 8, deviceMemory: 8, languages: ['en-US'], platform: 'Win32',
      userAgent: 'ua', appVersion: 'av', maxTouchPoints: 0, onLine: true
    },
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, availLeft: 0, availTop: 0, colorDepth: 24, pixelDepth: 24 },
    addEventListener () {},
    postMessage () {},
    setTimeout (fn: Function, ms: number) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout () {},
    chrome: {
      runtime: {
        sendMessage (message: any) { sent.push(message); return Promise.resolve({ success: true }); },
        onMessage: { addListener (fn: Function) { chromeListeners.push(fn); } }
      }
    },
    MessageChannel: function () {
      const make = () => ({ onmessage: null as any, close () { this.onmessage = null; } });
      const local: any = make();
      const remote: any = make();
      local.postMessage = (data: any) => { if (remote.onmessage) remote.onmessage({ data }); };
      remote.postMessage = (data: any) => { if (local.onmessage) local.onmessage({ data }); };
      localPort = local;
      remotePort = remote;
      this.port1 = local;
      this.port2 = remote;
    }
  };
  sandbox.window = sandbox;
  sandbox.top = options && options.topDifferent ? {} : sandbox;
  createContext(sandbox);
  inVm(sandbox, h.read('content/stats_tracker.js'), 'stats_tracker.js');
  inVm(sandbox, h.read('content/content_main.js'), 'content_main.js');
  return {
    sandbox, timers, sent, chromeListeners,
    getRemote: () => remotePort,
    getLocal: () => localPort,
    openBridge () {
      inVm(sandbox, "globalThis.ssStatsTracker.openMainBridge({ type: 'SS_CONFIG', protocol: 1, config: {}, seed: 1 })", 'open-bridge.js');
      return remotePort;
    }
  };
}

export async function run (h: SuiteHost) {
  h.section(name);

  // =========================================================================
  // BUG-09 - per-origin overrides live on the ONE config object and survive a
  // storage-driven global reload.
  // =========================================================================
  {
    const realm = bootOverrideRealm(h);
    const env = await realm.sandbox.ssReady;
    const live = realm.sandbox.ssConfig;
    h.assert('BUG-09: env.config, local config and ssConfig are one live object',
      !!env && env.config === live,
      'env=' + !!env + ' sameIdentity=' + (!!env && env.config === live));
    h.assert('BUG-09: initial per-origin persona and noise override are live',
      !!env && env.config.persona === 'mac' && env.config.canvasNoiseStrength === 7,
      JSON.stringify(env && { persona: env.config.persona, canvasNoiseStrength: env.config.canvasNoiseStrength }));

    // Simulate Options saving a new global config: core/config.js's onChanged
    // listener reloads and publishes the stored base; the origin's overrides
    // must be reapplied on the same live object.
    const previous = JSON.parse(JSON.stringify(realm.store.ssConfig));
    realm.store.ssConfig = { ...previous, canvasNoiseStrength: 3, audioNoiseStrength: 2e-7 };
    realm.changeListeners.slice().forEach((listener) => {
      listener({
        ssConfig: {
          oldValue: previous,
          newValue: JSON.parse(JSON.stringify(realm.store.ssConfig))
        }
      }, 'local');
    });
    await new Promise((done) => setTimeout(done, 0));
    await new Promise((done) => setTimeout(done, 0));
    h.assert('BUG-09: a storage config change keeps the origin persona and override',
      live === realm.sandbox.ssConfig && live.canvasNoiseStrength === 7 && live.persona === 'mac',
      JSON.stringify({ canvas: live.canvasNoiseStrength, persona: live.persona }));
    h.assert('BUG-09: non-overridden global values still reload',
      live.audioNoiseStrength === 2e-7 &&
      env.config === live,
      'audio=' + String(live.audioNoiseStrength));
  }

  // =========================================================================
  // BUG-14 - worker shim builder is non-enumerable and self-destructs when no
  // injector consumes it.
  // =========================================================================
  {
    const ordinary = loadWorkerShim(h);
    const descriptor = inVm(ordinary.sandbox,
      '(function(){var d=Object.getOwnPropertyDescriptor(globalThis,"ssBuildWorkerShim");' +
      'return { type:typeof d.value, enumerable:d.enumerable, configurable:d.configurable,' +
      ' inKeys:Object.keys(globalThis).indexOf("ssBuildWorkerShim")!==-1 };})()');
    h.assert('BUG-14: the builder is defined non-enumerable',
      descriptor.type === 'function' && descriptor.enumerable === false &&
      descriptor.configurable === true && descriptor.inKeys === false,
      JSON.stringify(descriptor));
    h.assert('BUG-14: challenge checks and the bounded TTL are all scheduled',
      JSON.stringify(ordinary.timers.map((entry) => entry.ms)) === JSON.stringify([0, 300, 5000]),
      JSON.stringify(ordinary.timers.map((entry) => entry.ms)));
    fireTimers(ordinary.timers, (ms) => ms < 5000);
    h.assert('BUG-14: an ordinary document keeps the builder for the bootstrap window',
      inVm(ordinary.sandbox, 'typeof globalThis.ssBuildWorkerShim') === 'function');
    fireTimers(ordinary.timers, (ms) => ms === 5000);
    h.assert('BUG-14: an unconsumed builder removes itself on the bounded timer',
      inVm(ordinary.sandbox, 'typeof globalThis.ssBuildWorkerShim') === 'undefined' &&
      inVm(ordinary.sandbox, 'Object.prototype.hasOwnProperty.call(globalThis,"ssBuildWorkerShim")') === false,
      'the named global is still page-visible');

    // Healthy handshake: the injector consumes the builder and deletes it; the
    // later TTL callback must be a harmless no-op.
    const healthy = loadWorkerShim(h);
    const source = inVm<string>(healthy.sandbox, 'globalThis.ssBuildWorkerShim(globalThis.__persona || {})', 'consume.js');
    inVm(healthy.sandbox, 'delete globalThis.ssBuildWorkerShim');
    let timerThrew = false;
    try { fireTimers(healthy.timers, () => true); } catch (_) { timerThrew = true; }
    h.assert('BUG-14: a consumed builder stays gone and the TTL timer is harmless',
      source.indexOf('hardwareConcurrency') !== -1 && !timerThrew &&
      inVm(healthy.sandbox, 'typeof globalThis.ssBuildWorkerShim') === 'undefined',
      'source=' + source.length + ' threw=' + timerThrew);

    // The timer removes only the builder this file installed.
    const replaced = loadWorkerShim(h);
    inVm(replaced.sandbox,
      'globalThis.ssBuildWorkerShim = function pageOwned(){}; globalThis.__pageBuilder = globalThis.ssBuildWorkerShim;');
    fireTimers(replaced.timers, (ms) => ms === 5000);
    h.assert('BUG-14: the TTL never deletes a value the page installed over the builder',
      inVm(replaced.sandbox, 'globalThis.ssBuildWorkerShim === globalThis.__pageBuilder'));

    // A positively identified challenge frame still loses it at the early
    // check, before the TTL needs to fire.
    const challenge = loadWorkerShim(h, {
      location: { hostname: 'challenges.cloudflare.com', pathname: '/', ancestorOrigins: [] }
    });
    fireTimers(challenge.timers, (ms) => ms === 0);
    h.assert('BUG-14: a challenge frame still loses the builder on the first check',
      inVm(challenge.sandbox, 'typeof globalThis.ssBuildWorkerShim') === 'undefined');
  }

  // =========================================================================
  // BUG-17 - explicit host-default Intl arguments are not rewritten in worker.
  // =========================================================================
  {
    const clean = buildWorkerRealm(h, false, PERSONA);
    const hostLocale = inVm<string>(clean.sandbox, 'new Intl.NumberFormat().resolvedOptions().locale');
    const hostZone = inVm<string>(clean.sandbox, 'new Intl.DateTimeFormat().resolvedOptions().timeZone');
    const personaLocale = hostLocale === 'de-DE' ? 'fr-FR' : 'de-DE';
    const personaZone = hostZone === 'Asia/Tokyo' ? 'Europe/Berlin' : 'Asia/Tokyo';
    const persona = { ...PERSONA, locale: personaLocale, language: personaLocale, languages: [personaLocale], timeZone: personaZone };
    const expectedHostFormat = inVm<string>(clean.sandbox,
      'new Intl.NumberFormat(' + JSON.stringify(hostLocale) + ').format(1234.5)');
    const expectedPersonaFormat = inVm<string>(clean.sandbox,
      'new Intl.NumberFormat(' + JSON.stringify(personaLocale) + ').format(1234.5)');
    const expectedPersonaLocale = inVm<string>(clean.sandbox,
      'new Intl.NumberFormat(' + JSON.stringify(personaLocale) + ').resolvedOptions().locale');
    const expectedHostResolved = inVm<string>(clean.sandbox,
      'new Intl.NumberFormat(' + JSON.stringify(hostLocale) + ').resolvedOptions().locale');
    const patched = buildWorkerRealm(h, true, persona);
    const ps = patched.sandbox;

    const explicitHost = inVm<any>(ps,
      '(function(){var f=new Intl.NumberFormat(' + JSON.stringify(hostLocale) + ');' +
      'return {locale:f.resolvedOptions().locale, formatted:f.format(1234.5)};})()');
    h.assert('BUG-17: an explicit host-default locale is reported and formats as requested',
      explicitHost.locale === expectedHostResolved && explicitHost.formatted === expectedHostFormat,
      JSON.stringify({ got: explicitHost, expected: { locale: expectedHostResolved, formatted: expectedHostFormat } }));
    const defaultNumber = inVm<any>(ps,
      '(function(){var f=new Intl.NumberFormat();return {locale:f.resolvedOptions().locale, formatted:f.format(1234.5)};})()');
    h.assert('BUG-17: an omitted locale still uses the persona and formats with it',
      defaultNumber.locale === expectedPersonaLocale && defaultNumber.formatted === expectedPersonaFormat,
      JSON.stringify(defaultNumber));
    const explicitDefaultZone = inVm<string>(ps,
      'new Intl.DateTimeFormat(' + JSON.stringify(hostLocale) + ',{timeZone:' + JSON.stringify(hostZone) + '}).resolvedOptions().timeZone');
    h.assert('BUG-17: an explicit host-default timeZone is not rewritten to the persona zone',
      explicitDefaultZone === hostZone,
      JSON.stringify({ got: explicitDefaultZone, hostZone: hostZone }));
    const defaultZone = inVm<string>(ps, 'new Intl.DateTimeFormat().resolvedOptions().timeZone');
    h.assert('BUG-17: an omitted timeZone still reports the persona zone',
      defaultZone === personaZone, JSON.stringify({ got: defaultZone, personaZone: personaZone }));
    const explicitPersonaZone = inVm<string>(ps,
      'new Intl.DateTimeFormat(' + JSON.stringify(hostLocale) + ',{timeZone:' + JSON.stringify(personaZone) + '}).resolvedOptions().timeZone');
    h.assert('BUG-17: an explicit persona zone is reported unchanged',
      explicitPersonaZone === personaZone, explicitPersonaZone);
    const nullLocale = inVm<string>(ps,
      '(function(){try{new Intl.NumberFormat(null);return "no-throw";}catch(e){return e.name;}})()');
    const nullLocaleNative = inVm<string>(clean.sandbox,
      '(function(){try{new Intl.NumberFormat(null);return "no-throw";}catch(e){return e.name;}})()');
    h.assert('BUG-17: a null locale stays an explicit invalid request, as natively',
      nullLocale === nullLocaleNative && nullLocale === 'TypeError',
      JSON.stringify({ patched: nullLocale, native: nullLocaleNative }));
    const explicitCalendar = inVm<any>(ps,
      '(function(){var o=new Intl.DateTimeFormat("en-US",{calendar:"japanese",numberingSystem:"arab"}).resolvedOptions();' +
      'return {calendar:o.calendar, numberingSystem:o.numberingSystem};})()');
    h.assert('BUG-17: explicit calendar and numberingSystem options survive resolvedOptions',
      explicitCalendar.calendar === 'japanese' &&
      String(explicitCalendar.numberingSystem).length > 0 &&
      explicitCalendar.numberingSystem !== 'latn',
      JSON.stringify(explicitCalendar));
    const subclass = inVm<string>(ps,
      'var PersonaFormat=class extends Intl.NumberFormat {};' +
      'var inst=new PersonaFormat();' +
      '[inst instanceof PersonaFormat, inst instanceof Intl.NumberFormat,' +
      ' inst.resolvedOptions().locale].join("|")');
    h.assert('BUG-17: Intl subclasses keep their prototype through new.target',
      subclass === 'true|true|' + expectedPersonaLocale,
      subclass);
  }

  // =========================================================================
  // BUG-15 / FEAT-01 - content_main publishes the request at document_start;
  // test_fingerprint injected afterwards resolves it lazily and reports
  // per-surface verdicts; subframes refuse to answer SS_RUN_SELF_TEST.
  // =========================================================================
  {
    const top = loadSelfTestRealm(h);
    h.assert('BUG-15: content_main publishes a stable MAIN sample request before test_fingerprint loads',
      inVm(top.sandbox, 'typeof globalThis.ssRequestMainSample') === 'function' &&
      inVm(top.sandbox, 'typeof globalThis.ssStatsTracker.requestMainSample') === 'function' &&
      inVm(top.sandbox, 'typeof globalThis.ssTestFingerprintReport') === 'undefined',
      'request=' + inVm(top.sandbox, 'typeof globalThis.ssRequestMainSample') +
      ' report=' + inVm(top.sandbox, 'typeof globalThis.ssTestFingerprintReport'));
    const remote = top.openBridge();
    const pinned = {
      canvas: 'data:image/png;base64,PINNED',
      webgl: { vendor: 'v', renderer: 'r', unmaskedVendor: null, unmaskedRenderer: null },
      screen: { width: 1, height: 2, availWidth: 1, availHeight: 2, availLeft: 0, availTop: 0, colorDepth: 24, pixelDepth: 24 },
      timezone: { timeZone: 'UTC', locale: 'en-US' },
      useragent: { userAgent: 'ua', appVersion: 'av', platform: 'p', languages: ['en-US'] },
      navigator: { hardwareConcurrency: 8, deviceMemory: 8, languages: ['en-US'], platform: 'p', userAgent: 'ua', maxTouchPoints: 0 },
      audio: [0.1, 0.2, 0.3, 0.4, 0.5],
      fonts: { size: 3, checkArial: true, measureArial: 42 },
      media: { hasMediaSource: true, mp4: true, webm: false },
      webrtc: { hasRTCPeerConnection: true, hasGetUserMedia: true },
      sensors: { onLine: true, effectiveType: '4g', deviceMemory: 8, hardwareConcurrency: 8 },
      touch: { maxTouchPoints: 0, ontouchstart: false },
      detection: { hidden: false, visibilityState: 'visible', hasStorageEstimate: true },
      geolocation: { hasGeolocation: true }
    };
    top.sandbox.__pinned = pinned;
    const requests: string[][] = [];
    remote.onmessage = (event: any) => {
      const data = event.data;
      if (!data || data.type !== 'SS_MAIN_SAMPLE') return;
      requests.push(data.surfaces.slice());
      const samples: Record<string, any> = {};
      data.surfaces.forEach((id: string) => {
        if (Object.prototype.hasOwnProperty.call(pinned, id)) samples[id] = pinned[id as keyof typeof pinned];
      });
          remote.postMessage({ type: 'SS_MAIN_SAMPLE_RESULT', protocol: 1, requestId: data.requestId, samples });
    };
    // The late injection: test_fingerprint loads only now, after content_main.
    inVm(top.sandbox, h.read('content/test_fingerprint.js'), 'test_fingerprint.js');
    const report = await inVm<Promise<any>>(top.sandbox,
      'globalThis.ssTestFingerprintReport(globalThis.__pinned)');
    const ids = ['canvas', 'webgl', 'screen', 'timezone', 'useragent', 'navigator', 'audio', 'fonts', 'media', 'webrtc', 'sensors', 'touch', 'detection', 'geolocation'];
    h.assert('BUG-15: the late-injected self-test resolves the stable request and gets verdicts',
      requests.length === 1 && JSON.stringify(requests[0]) === JSON.stringify(ids) &&
      ids.every((id) => report.mainWorld[id] === 'match'),
      JSON.stringify({ requests, verdicts: report.mainWorld }));

    // Top-frame SS_RUN_SELF_TEST answers with the report.
    const responses: any[] = [];
    const listener = top.chromeListeners[0];
    const keptOpen = listener({ type: 'SS_RUN_SELF_TEST' }, {}, (response: any) => responses.push(response));
    await new Promise((done) => setTimeout(done, 0));
    await new Promise((done) => setTimeout(done, 0));
    h.assert('BUG-15: the top frame answers SS_RUN_SELF_TEST asynchronously',
      keptOpen === true && responses.length === 1 && responses[0].success === true &&
      !!responses[0].report &&
      JSON.stringify(Object.keys(responses[0].report.mainWorld || {})) === JSON.stringify(ids),
      JSON.stringify(responses));

    // A subframe must return nothing at all: it must not race the top frame
    // with a synchronous refusal.
    const subframe = loadSelfTestRealm(h, { topDifferent: true });
    subframe.sandbox.ssTestFingerprintReport = async () => ({ composite: 'sub', mainWorld: {} });
    const subResponses: any[] = [];
    const subListener = subframe.chromeListeners[0];
    const subResult = subListener({ type: 'SS_RUN_SELF_TEST' }, {}, (response: any) => subResponses.push(response));
    h.assert('BUG-15: a subframe never answers SS_RUN_SELF_TEST',
      subResult === undefined && subResponses.length === 0,
      JSON.stringify({ returned: subResult, responses: subResponses }));

    // A shared sentinel/unavailable sample is never a match, even when both
    // worlds answer the exact same sentinel.
    const sentinelRemote = top.getRemote();
    sentinelRemote.onmessage = (event: any) => {
      const data = event.data;
      if (!data || data.type !== 'SS_MAIN_SAMPLE') return;
      const samples: Record<string, any> = {};
      data.surfaces.forEach((id: string) => {
        samples[id] = id === 'webgl' ? 'webgl-error' : id === 'audio' ? 'no-audio' : 'value';
      });
          sentinelRemote.postMessage({ type: 'SS_MAIN_SAMPLE_RESULT', protocol: 1, requestId: data.requestId, samples });
    };
    top.sandbox.__sentinel = {
      ...pinned,
      webgl: 'webgl-error',
      audio: 'no-audio',
      fonts: 'no-fonts'
    };
    const sentinelReport = await inVm<Promise<any>>(top.sandbox,
      'globalThis.ssTestFingerprintReport(globalThis.__sentinel)');
    h.assert('BUG-15: sentinel/error samples on either side never read as match',
      sentinelReport.mainWorld.webgl === 'unavailable' &&
      sentinelReport.mainWorld.audio === 'unavailable' &&
      sentinelReport.mainWorld.fonts === 'unavailable',
      JSON.stringify(sentinelReport.mainWorld));
  }

  // =========================================================================
  // BUG-18 - shared UI helpers: plain-object guards + formatCount boundaries.
  // =========================================================================
  {
    const siteSrc = h.read('ui/site-settings.js');
    const siteBegin = '// --- site-settings delta (CORE-02) begin ---';
    const siteEnd = '// --- site-settings delta (CORE-02) end ---';
    const siteBlock = siteSrc.slice(siteSrc.indexOf(siteBegin), siteSrc.indexOf(siteEnd) + siteEnd.length);
    const deltas = new Function(siteBlock +
      '\nreturn { siteSettingDelta: siteSettingDelta, siteSettingDeltas: siteSettingDeltas,' +
      ' applySiteSettingDeltas: applySiteSettingDeltas };')();
    const corruptPrevious = JSON.stringify(deltas.siteSettingDeltas(
      { 'https://a': { enabled: false } }, { 'https://a': 'garbage' }));
    h.assert('BUG-18: a corrupt stored entry is replaced, not spread character-by-character',
      corruptPrevious === JSON.stringify({ 'https://a': { patch: { enabled: false } } }),
      corruptPrevious);
    const corruptNext = JSON.stringify(deltas.siteSettingDeltas(
      { 'https://a': 'garbage' }, { 'https://a': { enabled: false } }));
    h.assert('BUG-18: a corrupt next entry clears the stored one instead of writing characters',
      corruptNext === JSON.stringify({ 'https://a': { clear: true } }), corruptNext);
    h.assert('BUG-18: a corrupt previous entry with no next value produces no bogus clear',
      deltas.siteSettingDelta(null, 'garbage') === null &&
      JSON.stringify(deltas.siteSettingDelta({ enabled: false }, 'garbage')) ===
        JSON.stringify({ patch: { enabled: false } }));
    const merged = deltas.applySiteSettingDeltas(
      { 'https://a': 'garbage', 'https://b': ['corrupt'] },
      {
        'https://a': { patch: { enabled: false } },
        'https://b': { patch: { enabled: false, persona: 'mac' } }
      });
    h.assert('BUG-18: applySiteSettingDeltas replaces corrupt entries with real objects',
      JSON.stringify(merged) === JSON.stringify({
        'https://a': { enabled: false },
        'https://b': { enabled: false, persona: 'mac' }
      }) && !Object.prototype.hasOwnProperty.call(merged['https://a'], '0'),
      JSON.stringify(merged));
    const corruptStore = deltas.applySiteSettingDeltas('garbage', {
      'https://a': { patch: { enabled: false } }
    });
    h.assert('BUG-18: applySiteSettingDeltas starts from an empty map when the store itself is corrupt',
      JSON.stringify(corruptStore) === JSON.stringify({ 'https://a': { enabled: false } }),
      JSON.stringify(corruptStore));

    const copySrc = h.read('ui/copy.js');
    const copyBegin = '// --- shared copy formatters (GAP-53) begin ---';
    const copyEnd = '// --- shared copy formatters (GAP-53) end ---';
    const copyBlock = copySrc.slice(copySrc.indexOf(copyBegin), copySrc.indexOf(copyEnd) + copyEnd.length);
    const copy = new Function(copyBlock +
      '\nreturn { formatCount: formatCount, rotationRefusalMessage: rotationRefusalMessage };')();
    h.assert('BUG-18: formatCount promotes values that round to 1000K into M',
      copy.formatCount(999950) === '1M' && copy.formatCount(999999) === '1M' &&
      copy.formatCount(1000000) === '1M',
      [999950, 999999, 1000000].map((n) => copy.formatCount(n)).join(' | '));
    h.assert('BUG-18: formatCount keeps values below the promotion threshold in K',
      copy.formatCount(999949) === '999.9K' && copy.formatCount(999900) === '999.9K',
      [999949, 999900].map((n) => copy.formatCount(n)).join(' | '));
    h.assert('BUG-18: formatCount still formats ordinary counts as before',
      copy.formatCount(42) === '42' && copy.formatCount(1200) === '1.2K' &&
      copy.formatCount(2500000) === '2.5M' &&
      copy.formatCount(NaN) === '0' && copy.formatCount(-5) === '-5',
      [42, 1200, 2500000, NaN, -5].map((n) => copy.formatCount(n)).join(' | '));
    let badBoundary = '';
    for (let n = 999000; n <= 1001000; n += 1) {
      const out = copy.formatCount(n);
      if (/^1000(?:\.0)?K$/.test(out)) { badBoundary = n + ' -> ' + out; break; }
    }
    h.assert('BUG-18: no integer in the boundary band formats as 1000K',
      badBoundary === '', badBoundary);
  }
}
