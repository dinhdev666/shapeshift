// Page-observable SHAPE of the ISOLATED hooks: function `name` / `length`,
// descriptor `enumerable` flags, own-property lists, `fn === fn` identity and
// prototype identity. Every assertion here is one line of page script away from
// a detector, and every assertion fails on the unfixed file.
//
// IMP-19 (hooks_navigator / hooks_screen / hooks_webgl / hooks_useragent): a
// replaced accessor kept the wrapper's own name - '' for an anonymous
// expression, 'get' for an inline `get:` property, or the variable's inferred
// name - where Chromium names a prototype accessor `get <prop>`.
//
// IMP-20 (hooks_detection / hooks_media): `storage.estimate`,
// `permissions.query` and `mediaCapabilities.decodingInfo` were assigned onto
// the INSTANCE, so `Object.keys(navigator.permissions)` answered ['query']
// where the native answer is [] - the method belongs to the interface
// prototype.
//
// IMP-21 (hooks_sensors): `performance.memory` was a fresh literal with three
// own accessors and Object.prototype as its prototype, where a real
// PerformanceMemory owns nothing.
//
// IMP-22 (hooks_webrtc): each `enumerateDevices()` entry was
// `Object.create(proto)` plus four own accessors, so `getOwnPropertyNames`
// answered four names on every device where a native MediaDeviceInfo owns
// nothing.
//
// IMP-23 (hooks_audio / hooks_touch): typed-array methods and the matchMedia
// proxy were rebuilt per access, so `view.fill === view.fill` was false.
//
// IMP-24 (hooks_fonts): `FontFaceSet.prototype[Symbol.iterator]` was redefined
// with a hard-coded `enumerable: false`, deleting the Symbol from the
// prototype's enumerable keys.
//
// IMP-25 / IMP-26 (hooks_webgl): the persona limit was substituted for a
// parameter the native call answered with null, a 0 could be jittered negative,
// and `getExtension()` handed back a live object for a name the filtered
// `getSupportedExtensions()` list no longer advertised.
//
// IMP-27 (hooks_webrtc): the RTCPeerConnection wrapper reported `length` 2 and
// inherited from the native constructor.
//
// IMP-28 (hooks_touch): the EventTarget pair reported `length` 3.
//
// IMP-34 (hooks_useragent / hooks_sensors): neither block had a reversibility
// guard, so a second injection redefined the accessors.
//
// IMP-35 (hooks_detection): the `Atomics.wait` pass-through deleted an
// ENUMERABLE native and was marked as an installed patch.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { loadHookSupport } from '../lib/hook-support.ts';
import { loadPatchTracker } from '../lib/vm-realm.ts';
import { SEED } from '../lib/fixtures.ts';

export const name = 'ISOLATED hook shapes';

/**
 * Build one ISOLATED-shaped realm.
 *
 * Every fixture is defined INSIDE the context, for the reason spelled out in
 * hooks-mirrors.ts: a realm seeded with host-realm prototypes hands the hooks
 * the host's own `Object.prototype`, and every later suite in the same process
 * then shares the patched getters.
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

/**
 * Evaluate the given runtime files into a realm.
 * @param {object} h - Host harness (`h.BUILD`).
 * @param {object} sandbox - Realm from `buildRealm()`.
 * @param {Array<string>} files - Repo-relative paths, in load order.
 * @param {string} natives - Source of the realm's native fixtures.
 * @returns {object} The realm.
 */
function loadInto (h, sandbox, files, natives) {
  createContext(sandbox);
  runInContext(natives, sandbox, { filename: 'natives.js' });
  // content/hook_support.js is a manifest dependency of every hook file, so the
  // realm has to carry it before any hook is evaluated.
  loadHookSupport(sandbox);
  runInContext('globalThis.ssHookInstallers = [];', sandbox);
  loadPatchTracker(sandbox);
  runInContext('globalThis.ssStatsTracker = { increment: function () {} };', sandbox);
  for (const file of files) {
    runInContext(readFileSync(join(h.BUILD, file), 'utf8'), sandbox, { filename: file });
  }
  return sandbox;
}

/**
 * Run the registered installers N times, the way a double injection would.
 * @param {object} sandbox - Realm holding `ssHookInstallers`.
 * @param {string} envLiteral - Source of the `env` object.
 * @param {number} times - How many injections to simulate.
 * @returns {void}
 */
function install (sandbox, envLiteral, times) {
  const script = 'globalThis.ssHookInstallers.slice().forEach(function (installer) {' +
    ' installer(' + envLiteral + '); });';
  for (let i = 0; i < times; i++) {
    runInContext(script, sandbox, { filename: 'drive-installers.js' });
  }
}

// ---------------------------------------------------------------------------
// Realm A - navigator / screen / useragent / webgl
// ---------------------------------------------------------------------------
const NATIVES_A = `(function () {
  function Navigator () {}
  var nav = {
    hardwareConcurrency: 4,
    deviceMemory: 8,
    platform: 'MacIntel',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' +
      ' AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    appVersion: '5.0 (Macintosh; Intel Mac OS X 10_15_7)' +
      ' AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    vendor: 'Google Inc.',
    language: 'en-US',
    languages: ['en-US', 'en'],
    userAgentData: {
      brands: [{ brand: 'Chromium', version: '120' }],
      mobile: false,
      platform: 'macOS',
      getHighEntropyValues: function () { return Promise.resolve({}); }
    }
  };
  Object.keys(nav).forEach(function (key) {
    Object.defineProperty(Navigator.prototype, key, {
      get: function () { return nav[key]; },
      enumerable: true, configurable: true
    });
  });
  function Screen () {}
  ['width', 'height', 'availWidth', 'availHeight'].forEach(function (key) {
    Object.defineProperty(Screen.prototype, key, {
      get: function () { return 1080; },
      enumerable: true, configurable: true
    });
  });
  function WebGLShaderPrecisionFormat () {}
  ['rangeMin', 'rangeMax', 'precision'].forEach(function (key) {
    Object.defineProperty(WebGLShaderPrecisionFormat.prototype, key, {
      get: function () { return 23; },
      enumerable: true, configurable: true
    });
  });
  function WebGLRenderingContext () {}
  WebGLRenderingContext.prototype.VENDOR = 0x1F00;
  WebGLRenderingContext.prototype.RENDERER = 0x1F01;
  WebGLRenderingContext.prototype.getParameter = function (p) {
    // A context WITHOUT EXT_texture_filter_anisotropic answers null.
    if (p === 0x84E8) return null;
    // A host that cannot answer MAX_VIEWPORT_DIMS answers null.
    if (p === 0x0D3A) return null;
    // A host GPU limit the persona table replaces.
    if (p === 0x0D33) return 8192;
    // A non-integer, non-positive answer no jitter may touch.
    if (p === 0x9999) return -0.5;
    if (p === 0x1F00) return 'WebKit';
    if (p === 0x1F01) return 'WebKit WebGL';
    return 0;
  };
  WebGLRenderingContext.prototype.getSupportedExtensions = function () {
    return ['ANGLE_instanced_arrays', 'EXT_texture_filter_anisotropic',
      'EXT_disjoint_timer_query_webgl2'];
  };
  WebGLRenderingContext.prototype.getExtension = function (name) {
    return { name: name };
  };
  WebGLRenderingContext.prototype.getShaderPrecisionFormat = function () {
    return new WebGLShaderPrecisionFormat();
  };
  var g = globalThis;
  g.Navigator = Navigator;
  g.Screen = Screen;
  g.WebGLShaderPrecisionFormat = WebGLShaderPrecisionFormat;
  g.WebGLRenderingContext = WebGLRenderingContext;
  g.navigator = new Navigator();
  g.screen = new Screen();
  g.window = g;
  g.self = g;
})();`;

// ---------------------------------------------------------------------------
// Realm B - detection / media
// ---------------------------------------------------------------------------
const NATIVES_B = `(function () {
  function Navigator () {}
  function StorageManager () {}
  StorageManager.prototype.estimate = function () {
    return Promise.resolve({ quota: 1000000000, usage: 500000 });
  };
  function Permissions () {}
  Permissions.prototype.query = function () {
    return Promise.resolve({ state: 'granted' });
  };
  function MediaCapabilities () {}
  MediaCapabilities.prototype.decodingInfo = function () {
    return Promise.resolve({ supported: true, smooth: true, powerEfficient: true });
  };
  function Performance () {}
  Performance.prototype.getEntriesByType = function () { return []; };
  // The realm's own Atomics, with the shape Chromium ships: wait is an
  // ENUMERABLE data property of length 3. Node's own Atomics.wait is
  // non-enumerable with length 4, which would make the IMP-35 assertion
  // measure the host instead of the hook.
  var atomics = {
    wait: function (ta, index, value) { return 'ok'; },
    notify: function () { return 0; }
  };
  var g = globalThis;
  g.Atomics = atomics;
  g.Navigator = Navigator;
  g.StorageManager = StorageManager;
  g.Permissions = Permissions;
  g.MediaCapabilities = MediaCapabilities;
  g.Performance = Performance;
  // Chromium carries these as ENUMERABLE prototype accessors and the instance
  // owns nothing, so that is the shape the realm reproduces.
  var holders = {
    storage: new StorageManager(),
    permissions: new Permissions(),
    mediaCapabilities: new MediaCapabilities()
  };
  Object.keys(holders).forEach(function (key) {
    Object.defineProperty(Navigator.prototype, key, {
      get: function () { return holders[key]; },
      enumerable: true, configurable: true
    });
  });
  g.navigator = new Navigator();
  g.performance = new Performance();
  g.window = g;
  g.self = g;
})();`;

// ---------------------------------------------------------------------------
// Realm C - sensors
// ---------------------------------------------------------------------------
const NATIVES_C = `(function () {
  function Navigator () {}
  function PluginArray () {}
  function MimeTypeArray () {}
  var holders = { plugins: new PluginArray(), mimeTypes: new MimeTypeArray() };
  Object.keys(holders).forEach(function (key) {
    Object.defineProperty(Navigator.prototype, key, {
      get: function () { return holders[key]; },
      enumerable: true, configurable: true
    });
  });
  function PerformanceMemory () {}
  ['jsHeapSizeLimit', 'totalJSHeapSize', 'usedJSHeapSize'].forEach(function (key) {
    Object.defineProperty(PerformanceMemory.prototype, key, {
      get: function () { return 10000000; },
      enumerable: true, configurable: true
    });
  });
  function Performance () {}
  Object.defineProperty(Performance.prototype, 'memory', {
    get: function () { return new PerformanceMemory(); },
    enumerable: true, configurable: true
  });
  var g = globalThis;
  g.Navigator = Navigator;
  g.PluginArray = PluginArray;
  g.MimeTypeArray = MimeTypeArray;
  g.PerformanceMemory = PerformanceMemory;
  g.Performance = Performance;
  g.navigator = new Navigator();
  g.performance = new Performance();
  g.window = g;
  g.self = g;
})();`;

// ---------------------------------------------------------------------------
// Realm D - fonts
// ---------------------------------------------------------------------------
const NATIVES_D = `(function () {
  function FontFaceSet () {}
  FontFaceSet.prototype[Symbol.iterator] = function () { return [][Symbol.iterator](); };
  FontFaceSet.prototype.check = function () { return true; };
  function CanvasRenderingContext2D () {}
  CanvasRenderingContext2D.prototype.measureText = function (text) {
    return { width: 100 };
  };
  function Document () {}
  var g = globalThis;
  g.FontFaceSet = FontFaceSet;
  g.CanvasRenderingContext2D = CanvasRenderingContext2D;
  g.document = new Document();
  g.document.fonts = new FontFaceSet();
  g.document.createElement = function () {
    return { getContext: function () { return new CanvasRenderingContext2D(); } };
  };
  g.window = g;
  g.self = g;
})();`;

// ---------------------------------------------------------------------------
// Realm E - audio
// ---------------------------------------------------------------------------
const NATIVES_E = `(function () {
  function AudioBuffer (length) {
    this.length = length;
    this._data = new Float32Array(length);
  }
  AudioBuffer.prototype.getChannelData = function () { return this._data; };
  AudioBuffer.prototype.copyFromChannel = function () { };
  AudioBuffer.prototype.copyToChannel = function () { };
  var g = globalThis;
  g.AudioBuffer = AudioBuffer;
  g.window = g;
  g.self = g;
})();`;

// ---------------------------------------------------------------------------
// Realm F - touch
// ---------------------------------------------------------------------------
const NATIVES_F = `(function () {
  function MediaQueryList (query) {
    this._query = query;
    this._calls = [];
  }
  MediaQueryList.prototype.addEventListener = function (type, listener, options) {
    this._calls.push([type, listener, options, arguments.length]);
  };
  MediaQueryList.prototype.removeEventListener = function (type, listener, options) {
    this._calls.push([type, listener, options, arguments.length]);
  };
  ['matches', 'media'].forEach(function (key) {
    Object.defineProperty(MediaQueryList.prototype, key, {
      get: function () { return key === 'media' ? this._query : false; },
      enumerable: true, configurable: true
    });
  });
  function PointerEvent () {}
  function EventTarget () {}
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    this._last = [type, listener, options, arguments.length];
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    this._last = [type, listener, options, arguments.length];
  };
  function Navigator () {}
  Object.defineProperty(Navigator.prototype, 'maxTouchPoints', {
    get: function () { return 0; },
    enumerable: true, configurable: true
  });
  var g = globalThis;
  g.MediaQueryList = MediaQueryList;
  g.PointerEvent = PointerEvent;
  g.EventTarget = EventTarget;
  g.Navigator = Navigator;
  g.navigator = new Navigator();
  g.document = { ontouchstart: null };
  g.matchMedia = function (query) { return new MediaQueryList(query); };
  g.window = g;
  g.self = g;
})();`;

// ---------------------------------------------------------------------------
// Realm G - webrtc
// ---------------------------------------------------------------------------
const NATIVES_G = `(function () {
  function MediaDeviceInfo (deviceId, groupId, kind, label) {
    this._fields = [deviceId, groupId, kind, label];
  }
  ['deviceId', 'groupId', 'kind', 'label'].forEach(function (key, index) {
    Object.defineProperty(MediaDeviceInfo.prototype, key, {
      get: function () { return this._fields[index]; },
      enumerable: true, configurable: true
    });
  });
  MediaDeviceInfo.prototype.toJSON = function () { return {}; };
  function RTCPeerConnection () {}
  RTCPeerConnection.prototype.createOffer = function () { return Promise.resolve({}); };
  RTCPeerConnection.prototype.createAnswer = function () { return Promise.resolve({}); };
  RTCPeerConnection.prototype.setLocalDescription = function () { return Promise.resolve(); };
  RTCPeerConnection.prototype.setRemoteDescription = function () { return Promise.resolve(); };
  RTCPeerConnection.prototype.addIceCandidate = function () { return Promise.resolve(); };
  RTCPeerConnection.prototype.close = function () { };
  function MediaDevices () {}
  MediaDevices.prototype.enumerateDevices = function () {
    return Promise.resolve([
      new MediaDeviceInfo('device-1', 'group-1', 'videoinput', 'FaceTime HD Camera')
    ]);
  };
  MediaDevices.prototype.getUserMedia = function () { return Promise.resolve({}); };
  var g = globalThis;
  g.MediaDeviceInfo = MediaDeviceInfo;
  g.RTCPeerConnection = RTCPeerConnection;
  g.MediaDevices = MediaDevices;
  g.navigator = { mediaDevices: new MediaDevices() };
  g.window = g;
  g.self = g;
})();`;

/**
 * Run the shape assertions.
 * @param {{assert: Function, section: Function, BUILD: string}} h - Host harness.
 * @returns {Promise<void>}
 */
export async function run (h) {
  h.section(name);

  // ======================================================================
  // Realm A - IMP-19 / IMP-25 / IMP-26 / IMP-34 (useragent)
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, [
      'core/hash.js', 'core/persona.js', 'core/chrome-versions.js',
      'content/hooks_navigator.js', 'content/hooks_screen.js',
      'content/hooks_useragent.js', 'content/hooks_webgl.js'
    ], NATIVES_A);
    const env = '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableNavigatorFuzz: true, enableScreenProtection: true, ' +
      'enableUserAgentProtection: true, enableWebGlProtection: true, ' +
      'webglJitter: 2 } }';
    install(realm, env, 1);

    const getterNames = runInContext(`(function () {
      function nameOf (proto, prop) {
        var desc = Object.getOwnPropertyDescriptor(proto, prop);
        return desc && typeof desc.get === 'function' ? desc.get.name : '<missing>';
      }
      return {
        hardwareConcurrency: nameOf(Navigator.prototype, 'hardwareConcurrency'),
        deviceMemory: nameOf(Navigator.prototype, 'deviceMemory'),
        width: nameOf(Screen.prototype, 'width'),
        rangeMin: nameOf(WebGLShaderPrecisionFormat.prototype, 'rangeMin'),
        precision: nameOf(WebGLShaderPrecisionFormat.prototype, 'precision'),
        platform: nameOf(Navigator.prototype, 'platform'),
        userAgent: nameOf(Navigator.prototype, 'userAgent'),
        appVersion: nameOf(Navigator.prototype, 'appVersion'),
        vendor: nameOf(Navigator.prototype, 'vendor'),
        userAgentData: nameOf(Navigator.prototype, 'userAgentData')
      };
    })()`, realm);

    const expectedNames = {
      hardwareConcurrency: 'get hardwareConcurrency',
      deviceMemory: 'get deviceMemory',
      width: 'get width',
      rangeMin: 'get rangeMin',
      precision: 'get precision',
      platform: 'get platform',
      userAgent: 'get userAgent',
      appVersion: 'get appVersion',
      vendor: 'get vendor',
      userAgentData: 'get userAgentData'
    };
    Object.keys(expectedNames).forEach((key) => {
      h.assert('IMP-19: the ' + key + ' accessor is named "' + expectedNames[key] + '"',
        getterNames[key] === expectedNames[key],
        'got "' + getterNames[key] + '"');
    });

    // IMP-25: a limit is substituted only for a value the native call answered.
    // The same assertion pins the other direction - a numeric host limit is
    // still replaced - so a "fix" that drops the substitution cannot pass.
    const limits = runInContext(`(function () {
      var gl = new WebGLRenderingContext();
      return {
        noExtension: gl.getParameter(0x84E8),
        noViewport: gl.getParameter(0x0D3A),
        hostLimit: gl.getParameter(0x0D33)
      };
    })()`, realm);
    h.assert('IMP-25: a limit is substituted only for a value the native call answered',
      limits.noExtension === null && limits.noViewport === null &&
      limits.hostLimit === 16384,
      '0x84E8 ' + JSON.stringify(limits.noExtension) + ', 0x0D3A ' +
      JSON.stringify(limits.noViewport) + ', 0x0D33 ' + limits.hostLimit);
    h.assert('IMP-25: a non-positive value is never jittered',
      runInContext('new WebGLRenderingContext().getParameter(0x9999)', realm) === -0.5,
      'got ' + runInContext('new WebGLRenderingContext().getParameter(0x9999)', realm) +
      ' - a 0 or negative value must come back unchanged');

    // IMP-26: getExtension agrees with the filtered getSupportedExtensions().
    const ext = runInContext(`(function () {
      var gl = new WebGLRenderingContext();
      return {
        filteredOut: gl.getExtension('EXT_disjoint_timer_query_webgl2'),
        allowed: gl.getExtension('ANGLE_instanced_arrays')
      };
    })()`, realm);
    h.assert('IMP-26: getExtension() answers null for a name the filtered list drops',
      ext.filteredOut === null && ext.allowed !== null,
      'filtered-out name answered ' + JSON.stringify(ext.filteredOut));

    // IMP-34: a second injection does not redefine the useragent accessors.
    const platformAfterOne = runInContext(
      "Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform').get", realm);
    const userAgentAfterOne = runInContext(
      "Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get", realm);
    h.assert('IMP-34: the useragent hook marks the target it patched',
      runInContext('ssStealth.isPatched(Object.getPrototypeOf(navigator))', realm) === true,
      'Navigator.prototype is not the marked value');
    install(realm, env, 1);
    h.assert('IMP-34: a second injection does not redefine navigator.platform',
      runInContext("Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform').get",
        realm) === platformAfterOne,
      'the second injection installed a different accessor');
    h.assert('IMP-34: a second injection does not redefine navigator.userAgent',
      runInContext("Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get",
        realm) === userAgentAfterOne,
      'the second injection installed a different accessor');
  }

  // ======================================================================
  // Realm B - IMP-20 / IMP-35
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_detection.js',
      'content/hooks_media.js'], NATIVES_B);
    const nativeWait = runInContext('Atomics.wait', realm);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableDetectionResistance: true, enableMediaProtection: true } }', 1);

    const storage = runInContext(`(function () {
      return {
        instanceKeys: Object.keys(navigator.storage).length,
        protoKeys: Object.keys(StorageManager.prototype).indexOf('estimate'),
        marked: ssStealth.isPatched(StorageManager.prototype.estimate)
      };
    })()`, realm);
    h.assert('IMP-20: navigator.storage owns no estimate key, and the prototype does',
      storage.instanceKeys === 0 && storage.protoKeys !== -1 && storage.marked === true,
      'own keys ' + storage.instanceKeys + ', prototype index ' + storage.protoKeys +
      ', marked ' + storage.marked);

    const permissions = runInContext(`(function () {
      return {
        instanceKeys: Object.keys(navigator.permissions).length,
        protoKeys: Object.keys(Permissions.prototype).indexOf('query'),
        marked: ssStealth.isPatched(Permissions.prototype.query)
      };
    })()`, realm);
    h.assert('IMP-20: navigator.permissions owns no query key, and the prototype does',
      permissions.instanceKeys === 0 && permissions.protoKeys !== -1 &&
      permissions.marked === true,
      'own keys ' + permissions.instanceKeys + ', prototype index ' +
      permissions.protoKeys + ', marked ' + permissions.marked);

    const capabilities = runInContext(`(function () {
      return {
        instanceKeys: Object.keys(navigator.mediaCapabilities).length,
        protoKeys: Object.keys(MediaCapabilities.prototype).indexOf('decodingInfo'),
        marked: ssStealth.isPatched(MediaCapabilities.prototype.decodingInfo)
      };
    })()`, realm);
    h.assert('IMP-20: navigator.mediaCapabilities owns no decodingInfo key',
      capabilities.instanceKeys === 0 && capabilities.protoKeys !== -1 &&
      capabilities.marked === true,
      'own keys ' + capabilities.instanceKeys + ', prototype index ' +
      capabilities.protoKeys + ', marked ' + capabilities.marked);

    // IMP-35: Atomics.wait is left completely alone.
    const atomics = runInContext(`(function () {
      return {
        length: Atomics.wait.length,
        enumerable: Object.keys(Atomics).indexOf('wait') !== -1,
        marked: ssStealth.isPatched(Atomics.wait)
      };
    })()`, realm);
    h.assert('IMP-35: Atomics.wait keeps its native arity, key and identity',
      atomics.length === 3 && atomics.enumerable === true && atomics.marked === false &&
      runInContext('Atomics.wait', realm) === nativeWait,
      'length ' + atomics.length + ', enumerable ' + atomics.enumerable +
      ', marked ' + atomics.marked);
  }

  // ======================================================================
  // Realm C - IMP-21 / IMP-34 (sensors)
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'core/persona.js',
      'content/hooks_sensors.js'], NATIVES_C);
    const env = '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableSensorProtection: true } }';
    install(realm, env, 1);

    const memory = runInContext(`(function () {
      var memory = performance.memory;
      return {
        ownNames: Object.getOwnPropertyNames(memory).length,
        keys: Object.keys(memory).length,
        proto: Object.getPrototypeOf(memory) === PerformanceMemory.prototype,
        used: memory.usedJSHeapSize
      };
    })()`, realm);
    h.assert('IMP-21: performance.memory owns nothing, keeps the native prototype ' +
      'and still answers a noised triple',
      memory.ownNames === 0 && memory.keys === 0 && memory.proto === true &&
      memory.used !== 10000000,
      'own names ' + memory.ownNames + ', keys ' + memory.keys +
      ', native prototype ' + memory.proto + ', used ' + memory.used);

    const pluginsAfterOne = runInContext('navigator.plugins', realm);
    h.assert('IMP-34: the sensors hook marks the plugins view it installed',
      runInContext('ssStealth.isPatched(navigator.plugins)', realm) === true,
      'the installed plugins view is not the marked value');
    install(realm, env, 1);
    h.assert('IMP-34: a second injection does not rebuild navigator.plugins',
      runInContext('navigator.plugins', realm) === pluginsAfterOne,
      'the second injection installed a different plugins view');
  }

  // ======================================================================
  // Realm D - IMP-24
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'core/persona.js',
      'content/hooks_fonts.js'], NATIVES_D);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableFontProtection: true } }', 1);

    const iterator = runInContext(`(function () {
      var proto = Object.getPrototypeOf(document.fonts);
      return {
        enumerable: Object.prototype.propertyIsEnumerable.call(proto, Symbol.iterator),
        symbols: Object.getOwnPropertySymbols(proto).length,
        iterated: Array.from(document.fonts).length
      };
    })()`, realm);
    h.assert('IMP-24: FontFaceSet.prototype keeps Symbol.iterator enumerable',
      iterator.enumerable === true && iterator.iterated === 0,
      'enumerable ' + iterator.enumerable + ', iterated ' + iterator.iterated);
  }

  // ======================================================================
  // Realm E - IMP-23 (audio)
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_audio.js'], NATIVES_E);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableAudioProtection: true } }', 1);

    const stable = runInContext(`(function () {
      var view = new AudioBuffer(8).getChannelData(0);
      return {
        fill: view.fill === view.fill,
        set: view.set === view.set,
        map: view.map === view.map,
        join: view.join === view.join
      };
    })()`, realm);
    h.assert('IMP-23: typed-array methods keep a stable identity and the view ' +
      'still reads and writes samples',
      stable.fill === true && stable.set === true && stable.map === true &&
      stable.join === true &&
      runInContext("(function () { var v = new AudioBuffer(4).getChannelData(0);" +
        ' v[0] = 0.5; return v[0] === 0.5 && v.length === 4; })()', realm) === true,
      'fill ' + stable.fill + ', set ' + stable.set + ', map ' + stable.map +
      ', join ' + stable.join);
  }

  // ======================================================================
  // Realm F - IMP-23 (touch) / IMP-28
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'core/persona.js',
      'content/hooks_touch.js'], NATIVES_F);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableTouchProtection: true } }', 1);

    h.assert('IMP-28: the EventTarget pair keeps arity 2 and still forwards ' +
      'the third argument',
      runInContext('EventTarget.prototype.addEventListener.length', realm) === 2 &&
      runInContext('EventTarget.prototype.removeEventListener.length', realm) === 2 &&
      runInContext("(function () { var t = new EventTarget();" +
        " var listener = function () {}; var options = { once: true };" +
        " t.addEventListener('pointerdown', listener, options);" +
        ' var added = t._last;' +
        " t.removeEventListener('pointerdown', listener, options);" +
        ' var removed = t._last;' +
        ' return added[2] === options && added[3] === 3 && removed[2] === options; })()',
      realm) === true,
      'arity ' + runInContext('EventTarget.prototype.addEventListener.length', realm) +
      '/' + runInContext('EventTarget.prototype.removeEventListener.length', realm));

    const mql = runInContext(`(function () {
      var list = window.matchMedia('(pointer: coarse)');
      return {
        add: list.addEventListener === list.addEventListener,
        remove: list.removeEventListener === list.removeEventListener,
        matches: list.matches
      };
    })()`, realm);
    h.assert('IMP-23: the matchMedia proxy keeps a stable method identity',
      mql.add === true && mql.remove === true,
      'addEventListener stable ' + mql.add + ', removeEventListener stable ' +
      mql.remove);
  }

  // ======================================================================
  // Realm G - IMP-22 / IMP-27
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_webrtc.js'], NATIVES_G);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableWebRTCProtection: true, enableMediaDeviceProtection: true } }', 1);

    h.assert('IMP-27: the wrapper keeps native arity 0, does not inherit from ' +
      'the native constructor and still shares the native prototype',
      runInContext('RTCPeerConnection.length', realm) === 0 &&
      runInContext('Object.getPrototypeOf(RTCPeerConnection) === Function.prototype',
        realm) === true &&
      runInContext('RTCPeerConnection.prototype === ' +
        'Object.getPrototypeOf(new RTCPeerConnection())', realm) === true,
      'length ' + runInContext('RTCPeerConnection.length', realm));

    const device = await runInContext(`navigator.mediaDevices.enumerateDevices()
      .then(function (devices) {
        var first = devices[0];
        return {
          ownNames: Object.getOwnPropertyNames(first).length,
          keys: Object.keys(first).length,
          isInfo: first instanceof MediaDeviceInfo,
          id: first.deviceId
        };
      })`, realm);
    h.assert('IMP-22: an enumerateDevices entry owns nothing, stays a ' +
      'MediaDeviceInfo and still carries a spoofed id',
      device.ownNames === 0 && device.keys === 0 && device.isInfo === true &&
      device.id !== 'device-1',
      'own names ' + device.ownNames + ', keys ' + device.keys +
      ', instanceof ' + device.isInfo + ', id ' + device.id);
  }
}