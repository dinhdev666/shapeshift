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
//
// IMP-38 (hooks_canvas): `globalThis.ssFnvUpdate` was resolved per byte, and the
// per-pixel noise still has to be byte-identical after the hoist.
//
// IMP-39 (hooks_fonts): the allowed-family lookup is a Set built at install and
// `measureText` parses the shorthand once.
//
// BUG-21 (hooks_audio): a negative `startInChannel` wraps to a huge unsigned
// offset and copies zero samples (Chromium semantics), so it is a no-op rather
// than a clamped successful copy or a thrown RangeError.
//
// IMP-56 (hooks_fonts): `measureText()` with no argument forwards `arguments`
// verbatim, so the native TypeError stands.
//
// IMP-87 (hooks_detection / hooks_fonts): the `permissions.query`,
// `performance.getEntriesByType` and font-iterator pass-throughs are deleted and
// the three natives keep their identity.
//
// IMP-88 (hooks_touch): the ISOLATED-only `EventTarget` / `ontouchstart` blocks
// are deleted, so the prototype method keeps its identity.
//
// IMP-93 (hooks_fonts / hooks_webrtc vs page_world_injector): the hand-copied
// FONT_FAMILIES / GENERIC_FAMILIES tables and the `effectiveWebrtcMode`
// derivation must not drift between the two worlds.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runInContext } from 'node:vm';
import { buildRealm, install, loadInto } from '../lib/isolated-realm.ts';
import { SEED } from '../lib/fixtures.ts';

export const name = 'ISOLATED hook shapes';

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
    // Native WebIDL: GLenum is converted to unsigned long and the argument is
    // required, so a missing argument throws and "37446" is the same enum as
    // 37446.
    if (arguments.length === 0) throw new TypeError('getParameter: 1 argument required');
    if (typeof p === 'symbol') throw new TypeError('cannot convert Symbol to GLenum');
    p = Number(p) >>> 0;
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
    if (p === 0x9245) return 'REAL_VENDOR';
    if (p === 0x9246) return 'REAL_RENDERER';
    return 0;
  };
  WebGLRenderingContext.prototype.getSupportedExtensions = function () {
    this.__extCalls = (this.__extCalls || 0) + 1;
    return ['ANGLE_instanced_arrays', 'EXT_texture_filter_anisotropic',
      'EXT_disjoint_timer_query_webgl2'];
  };
  WebGLRenderingContext.prototype.getExtension = function (name) {
    if (arguments.length === 0) throw new TypeError('getExtension: 1 argument required');
    if (typeof name === 'symbol') throw new TypeError('cannot convert Symbol to DOMString');
    return { name: String(name) };
  };
  WebGLRenderingContext.prototype.getShaderPrecisionFormat = function (shaderType, precisionType) {
    if (arguments.length < 2) throw new TypeError('getShaderPrecisionFormat: 2 arguments required');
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
    return Promise.resolve({
      quota: 1000000000,
      usage: 500000,
      usageDetails: { indexedDB: 300000, caches: 150000, other: 50000 }
    });
  };
  function Permissions () {}
  Permissions.prototype.query = function () {
    return Promise.resolve({ state: 'granted' });
  };
  function MediaCapabilities () {}
  MediaCapabilities.prototype.decodingInfo = function () {
    if (arguments.length === 0) throw new TypeError('decodingInfo: 1 argument required');
    return Promise.resolve({ supported: true, smooth: true, powerEfficient: true });
  };
  function HTMLMediaElement () {}
  HTMLMediaElement.prototype.canPlayType = function (type) {
    if (arguments.length === 0) throw new TypeError('canPlayType: 1 argument required');
    var text = String(type);
    if (text.indexOf('probably') !== -1) return 'probably';
    if (text.indexOf('maybe') !== -1) return 'maybe';
    return '';
  };
  function MediaSource () {}
  MediaSource.isTypeSupported = function (type) {
    if (arguments.length === 0) throw new TypeError('isTypeSupported: 1 argument required');
    return false;
  };
  function MediaRecorder () {}
  MediaRecorder.isTypeSupported = function (type) {
    if (arguments.length === 0) throw new TypeError('isTypeSupported: 1 argument required');
    return false;
  };
  function RTCRtpSender () {}
  RTCRtpSender.getCapabilities = function (kind) {
    if (arguments.length === 0) throw new TypeError('getCapabilities: 1 argument required');
    return { codecs: [{ mimeType: 'a/1' }, { mimeType: 'b/2' }, { mimeType: 'c/3' }] };
  };
  function RTCRtpReceiver () {}
  RTCRtpReceiver.getCapabilities = RTCRtpSender.getCapabilities;
  function Performance () {}
  // Native arity 1, so the IMP-87 assertion can tell the native method from a
  // wrapper that re-declared the parameter.
  Performance.prototype.getEntriesByType = function (type) { return []; };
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
  g.HTMLMediaElement = HTMLMediaElement;
  g.MediaSource = MediaSource;
  g.MediaRecorder = MediaRecorder;
  g.RTCRtpSender = RTCRtpSender;
  g.RTCRtpReceiver = RTCRtpReceiver;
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
  // R3-08: the DRM entry point and the deprecated storage-quota pair are
  // PROTOTYPE members natively - a hook that assigns onto the instance leaves an
  // own ENUMERABLE key no real Chrome object has.
  Navigator.prototype.requestMediaKeySystemAccess = function (keySystem, configurations) {
    return Promise.resolve({ keySystem: keySystem, configurations: configurations });
  };
  function DeprecatedStorageQuota () {}
  DeprecatedStorageQuota.prototype.queryUsageAndQuota = function (success) { success(1, 2); };
  var quota = new DeprecatedStorageQuota();
  Object.defineProperty(Navigator.prototype, 'webkitTemporaryStorage', {
    get: function () { return quota; }, enumerable: true, configurable: true
  });
  g.DeprecatedStorageQuota = DeprecatedStorageQuota;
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
  FontFaceSet.prototype.check = function (font) {
    if (arguments.length === 0) throw new TypeError('check: 1 argument required');
    return true;
  };
  function CanvasRenderingContext2D () {}
  // Chromium's measureText(text) has a REQUIRED argument, so the zero-argument
  // call throws a TypeError. The fixture reproduces that (and reports the text it
  // was handed) so IMP-56 can tell a forwarded undefined from a forwarded
  // argument list.
  CanvasRenderingContext2D.prototype.measureText = function (text) {
    if (arguments.length === 0) throw new TypeError('measureText requires an argument');
    // A monospace measurement is one unit wider, so a substituted family is
    // distinguishable from the real one.
    var mono = String(this.font).indexOf('monospace') !== -1;
    return { width: String(text).length + (mono ? 1 : 0) };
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
  // The IDL shape: copyFromChannel(destination, channelNumber, startInChannel)
  // rejects a bad destination and a missing channel with a TypeError. The hook
  // owns startInChannel now, so the fixture keeps the native write path for the
  // non-negative case.
  AudioBuffer.prototype.copyFromChannel = function (destination, channelNumber, startInChannel) {
    if (arguments.length < 2 || !(destination instanceof Float32Array)) {
      throw new TypeError('bad copyFromChannel arguments');
    }
    var start = startInChannel === undefined ? 0 : startInChannel;
    for (var i = 0; i < destination.length; i++) destination[i] = this._data[start + i];
  };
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
    // Native-shaped listener bookkeeping: the hook has to preserve the
    // (type, listener, options) triple it was given so removal matches.
    this._listeners = [];
  }
  MediaQueryList.prototype.addEventListener = function (type, listener, options) {
    this._calls.push([type, listener, options, arguments.length]);
    this._listeners.push([type, listener, options]);
  };
  MediaQueryList.prototype.removeEventListener = function (type, listener, options) {
    this._calls.push([type, listener, options, arguments.length]);
    var capture = typeof options === 'boolean' ? options : !!(options && options.capture);
    for (var i = 0; i < this._listeners.length; i++) {
      var entry = this._listeners[i];
      var entryCapture = typeof entry[2] === 'boolean' ? entry[2] : !!(entry[2] && entry[2].capture);
      if (entry[0] === type && entry[1] === listener && entryCapture === capture) {
        this._listeners.splice(i, 1);
        return;
      }
    }
  };
  MediaQueryList.prototype.addListener = function (listener) {
    this._listeners.push(['change', listener, undefined]);
  };
  MediaQueryList.prototype.removeListener = function (listener) {
    for (var i = 0; i < this._listeners.length; i++) {
      if (this._listeners[i][1] === listener) { this._listeners.splice(i, 1); return; }
    }
  };
  MediaQueryList.prototype.__fire = function (matches) {
    var event = { target: this, currentTarget: this, matches: matches };
    this._listeners.slice().forEach(function (entry) {
      var listener = entry[1];
      if (typeof listener === 'function') listener.call(this, event);
      else if (listener && typeof listener.handleEvent === 'function') {
        listener.handleEvent.call(listener, event);
      }
    }, this);
  };
  ['matches', 'media'].forEach(function (key) {
    Object.defineProperty(MediaQueryList.prototype, key, {
      get: function () { return key === 'media' ? this._query : true; },
      enumerable: true, configurable: true
    });
  });
  function PointerEvent () {}
  function EventTarget () {}
  // Chromium declares the pair (type, callback) - length 2 - and reads the
  // options from arguments. IMP-28 used to be asserted against a hook that
  // re-declared the third parameter; IMP-88 deletes that hook, so the fixture
  // now carries the real native shape and the assertion pins "left alone".
  EventTarget.prototype.addEventListener = function (type, listener) {
    this._last = [type, listener, arguments[2], arguments.length];
  };
  EventTarget.prototype.removeEventListener = function (type, listener) {
    this._last = [type, listener, arguments[2], arguments.length];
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
  // Native toJSON serializes the REAL fields, which is exactly the leak the
  // ISOLATED proxy has to shadow with spoofed ones.
  MediaDeviceInfo.prototype.toJSON = function () {
    return { deviceId: this.deviceId, groupId: this.groupId, kind: this.kind, label: this.label };
  };
  function RTCPeerConnection (configuration) {
    if (!new.target) throw new TypeError('Failed to construct RTCPeerConnection: use new');
    Object.defineProperty(this, '__configuration', {
      value: configuration || {}, writable: true, enumerable: false, configurable: true
    });
  }
  RTCPeerConnection.prototype.createOffer = function () { return Promise.resolve({ type: 'offer', sdp: 'v=0\\r\\n' }); };
  RTCPeerConnection.prototype.createAnswer = function () { return Promise.resolve({ type: 'answer', sdp: 'v=0\\r\\n' }); };
  RTCPeerConnection.prototype.setLocalDescription = function (description) { return Promise.resolve(description); };
  RTCPeerConnection.prototype.setRemoteDescription = function (description) { return Promise.resolve(description); };
  RTCPeerConnection.prototype.addIceCandidate = function (candidate) { return Promise.resolve(candidate); };
  RTCPeerConnection.prototype.close = function () { };
  RTCPeerConnection.generateCertificate = function () { return Promise.resolve({}); };
  MediaDeviceInfo.__nativeGenerateCertificate = RTCPeerConnection.generateCertificate;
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

// ---------------------------------------------------------------------------
// Realm H - canvas
// ---------------------------------------------------------------------------
const NATIVES_H = `(function () {
  function CanvasRenderingContext2D () {}
  CanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h) {
    var data = new Uint8ClampedArray(w * h * 4);
    for (var i = 0; i < data.length; i++) data[i] = (i * 7) & 0xff;
    return { data: data, width: w, height: h };
  };
  CanvasRenderingContext2D.prototype.createImageData = function (w, h) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  };
  CanvasRenderingContext2D.prototype.putImageData = function () { };
  function HTMLCanvasElement () {}
  HTMLCanvasElement.prototype.getContext = function () {
    return new CanvasRenderingContext2D();
  };
  HTMLCanvasElement.prototype.toDataURL = function () { return 'data:,'; };
  HTMLCanvasElement.prototype.toBlob = function () { };
  var g = globalThis;
  g.CanvasRenderingContext2D = CanvasRenderingContext2D;
  g.HTMLCanvasElement = HTMLCanvasElement;
  g.window = g;
  g.self = g;
})();`;

/**
 * Return the text of one balanced block, starting at `start` and ending after
 * `end` (which must be the block's closing text).
 * @param {string} src - File text.
 * @param {string} start - Opening marker.
 * @param {string} end - Closing marker.
 * @returns {string} The slice, or '' when either marker is missing.
 */
function extractBlock (src, start, end) {
  const at = src.indexOf(start);
  if (at === -1) return '';
  const close = src.indexOf(end, at + start.length);
  return close === -1 ? '' : src.slice(at, close + end.length);
}

/**
 * Collapse every whitespace run so two hand-copied blocks compare equal even
 * when the surrounding indentation differs.
 * @param {string} text - Block text.
 * @returns {string} The text without whitespace.
 */
function squash (text) {
  return text.replace(/\s+/g, '');
}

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

    // BUG-27: pname and extension names are coerced by WebIDL before they reach
    // the hook. String / boxed / valueOf objects must hit the same branches as
    // the numeric enum, and getExtension must never hand back a live extension
    // the filtered list no longer advertises.
    const coerced = runInContext(`(function () {
      var gl = new WebGLRenderingContext();
      function attempt (fn) { try { return { value: fn() }; } catch (e) { return { error: e.name }; } }
      return {
        stringPname: gl.getParameter('37446'),
        boxedPname: gl.getParameter(new String('37446')),
        valueOfPname: gl.getParameter({ valueOf: function () { return 37446; } }),
        symbolPname: attempt(function () { return gl.getParameter(Symbol('x')); }),
        boxedExtension: gl.getExtension(new String('EXT_disjoint_timer_query_webgl2')),
        toStringExtension: gl.getExtension({ toString: function () { return 'EXT_disjoint_timer_query_webgl2'; } }),
        allowedBoxed: gl.getExtension(new String('ANGLE_instanced_arrays')),
        allowedLower: gl.getExtension('angle_instanced_arrays'),
        symbolExtension: attempt(function () { return gl.getExtension(Symbol('x')); })
      };
    })()`, realm);
    h.assert('BUG-27: string, boxed and valueOf pnames are masked like the numeric enum',
      coerced.stringPname !== 'REAL_RENDERER' && coerced.stringPname !== 'REAL_VENDOR' &&
      coerced.boxedPname !== 'REAL_RENDERER' && coerced.boxedPname !== 'REAL_VENDOR' &&
      coerced.valueOfPname !== 'REAL_RENDERER' && coerced.valueOfPname !== 'REAL_VENDOR' &&
      typeof coerced.stringPname === 'string',
      'string=' + coerced.stringPname + ' boxed=' + coerced.boxedPname +
      ' valueOf=' + coerced.valueOfPname);
    h.assert('BUG-27: a Symbol pname still throws the native TypeError',
      coerced.symbolPname.error === 'TypeError',
      'got ' + JSON.stringify(coerced.symbolPname));
    h.assert('BUG-27: boxed and stringifiable extension names obey the allowlist',
      coerced.boxedExtension === null && coerced.toStringExtension === null &&
      coerced.allowedBoxed !== null && coerced.allowedBoxed.name === 'ANGLE_instanced_arrays',
      'boxed=' + JSON.stringify(coerced.boxedExtension) + ' toString=' +
      JSON.stringify(coerced.toStringExtension));
    h.assert('BUG-27: extension allowlist matching is case-insensitive like MAIN',
      coerced.allowedLower !== null, 'got ' + JSON.stringify(coerced.allowedLower));
    const singleCoercion = runInContext(`(function () {
      var gl = new WebGLRenderingContext();
      var conversions = 0;
      var pname = { valueOf: function () { conversions++; return 37446; } };
      var value = gl.getParameter(pname);
      return { conversions: conversions, masked: value !== 'REAL_RENDERER' };
    })()`, realm);
    h.assert('BUG-27: a pname object is coerced exactly once before the native call',
      singleCoercion.conversions === 1 && singleCoercion.masked === true,
      JSON.stringify(singleCoercion));
    h.assert('BUG-27: a Symbol extension name still throws the native TypeError',
      coerced.symbolExtension.error === 'TypeError',
      'got ' + JSON.stringify(coerced.symbolExtension));

    // BUG-28: a missing required argument reaches the native method and throws,
    // instead of being forwarded as one explicit undefined.
    const required = runInContext(`(function () {
      var gl = new WebGLRenderingContext();
      function attempt (fn) { try { fn(); return 'returned'; } catch (e) { return e.name; } }
      return {
        parameter: attempt(function () { return gl.getParameter(); }),
        extension: attempt(function () { return gl.getExtension(); }),
        precisionZero: attempt(function () { return gl.getShaderPrecisionFormat(); }),
        precisionOne: attempt(function () { return gl.getShaderPrecisionFormat(0x8B50); }),
        validPrecision: gl.getShaderPrecisionFormat(0x8B50, 0x8B51).precision
      };
    })()`, realm);
    h.assert('BUG-28: getParameter/getExtension/getShaderPrecisionFormat throw on missing arguments',
      required.parameter === 'TypeError' && required.extension === 'TypeError' &&
      required.precisionZero === 'TypeError' && required.precisionOne === 'TypeError' &&
      typeof required.validPrecision === 'number',
      JSON.stringify(required));

    // IMP-03: the filtered + shuffled extension list is cached per context, but
    // each call hands back a fresh slice so a caller's mutation cannot poison
    // the next read.
    const cachedExtensions = runInContext(`(function () {
      var gl = new WebGLRenderingContext();
      var a = gl.getSupportedExtensions();
      var b = gl.getSupportedExtensions();
      a.push('MUTATED');
      var c = gl.getSupportedExtensions();
      return {
        fresh: a !== b,
        sameOrder: a.slice(0, -1).join(',') === b.join(','),
        mutationIsolated: c.indexOf('MUTATED') === -1,
        allowedOnly: b.every(function (n) { return n !== 'EXT_disjoint_timer_query_webgl2'; })
      };
    })()`, realm);
    h.assert('IMP-03: getSupportedExtensions returns a fresh slice of the cached persona list',
      cachedExtensions.fresh && cachedExtensions.sameOrder &&
      cachedExtensions.mutationIsolated && cachedExtensions.allowedOnly,
      JSON.stringify(cachedExtensions));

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

    // R3-09: the precision getters were the one block in hooks_webgl.js installed
    // at installer-body time, BEFORE `patchSelf()` installs its own guard - so
    // nothing guarded them and a second ISOLATED install stacked one more getter
    // layer per key, with `ssStealth.isPatched` never true for a value the file
    // had installed. The getter identity must survive the second install, and the
    // value must still be the shadowed one.
    const precisionBefore = runInContext(
      "Object.getOwnPropertyDescriptor(WebGLShaderPrecisionFormat.prototype, 'rangeMin').get", realm);
    install(realm, env, 1);
    const precisionAfter = runInContext(`(function () {
      var desc = Object.getOwnPropertyDescriptor(WebGLShaderPrecisionFormat.prototype, 'rangeMin');
      return {
        get: desc.get,
        marked: ssStealth.isPatched(desc.get),
        name: desc.get.name,
        len: Object.getOwnPropertyNames(desc.get).sort().join(',')
      };
    })()`, realm);
    h.assert('R3-09: a second injection does not stack another precision getter',
      precisionAfter.get === precisionBefore && precisionAfter.marked === true,
      'getter replaced by the second install, marked=' + precisionAfter.marked);
    h.assert('R3-09: the precision getter keeps the native accessor shape',
      precisionAfter.name === 'get rangeMin' && precisionAfter.len === 'length,name',
      'name=' + JSON.stringify(precisionAfter.name) + ' own=' + precisionAfter.len);
  }

  // ======================================================================
  // Realm A' - BUG-04 (the screen getter counts through the shared guard)
  // ======================================================================
  // `hooks_screen.js` carried its own copy of the tracker guard -
  // `if (globalThis.ssStatsTracker) globalThis.ssStatsTracker.increment(...)` -
  // the exact duplication content/hook_support.js exists to prevent, and not
  // equivalent to it: a realm that publishes a PARTIAL tracker (`{}`, which
  // happens on an early bootstrap return and in a stripped test realm) made the
  // patched `screen.width` getter throw a TypeError instead of answering. The
  // shared `ssHookTrack` tolerates that tracker; the copy did not.
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_screen.js'], NATIVES_A);
    // A partial tracker: the property exists, `increment` does not. The old
    // open-coded guard passed `if (globalThis.ssStatsTracker)` and threw.
    runInContext('globalThis.ssStatsTracker = {};', realm);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableScreenProtection: true } }', 1);
    let screenError = null;
    let screenWidth = null;
    try {
      screenWidth = runInContext('window.screen.width', realm);
    } catch (e) {
      screenError = e;
    }
    h.assert('BUG-04: the screen getter answers with a partial statistics tracker',
      !screenError && typeof screenWidth === 'number' && screenWidth === 1080,
      screenError ? 'screen.width threw ' + screenError.message
        : 'screen.width answered ' + screenWidth);
    h.assert('BUG-04: the screen getter keeps the screenReads category and native shape',
      runInContext("Object.getOwnPropertyDescriptor(Screen.prototype, 'width').get.name",
        realm) === 'get width' &&
      runInContext("Object.getOwnPropertyDescriptor(Screen.prototype, 'width').enumerable",
        realm) === true,
      'the replaced accessor lost its native name or flags');
  }

  // ======================================================================
  // Realm B - IMP-20 / IMP-35
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_detection.js',
      'content/hooks_media.js'], NATIVES_B);
    const nativeWait = runInContext('Atomics.wait', realm);
    // IMP-87: the values the two deleted pass-throughs must keep.
    const nativePermissionsQuery = runInContext('navigator.permissions.query', realm);
    const nativeEntriesByType = runInContext('performance.getEntriesByType', realm);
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
    // IMP-87: the block that defined `query` on the prototype is gone, so the
    // prototype keeps the value the realm started with. The shape half of
    // IMP-20 still holds - the instance owns nothing and the prototype does.
    h.assert('IMP-20: navigator.permissions owns no query key, and the prototype does',
      permissions.instanceKeys === 0 && permissions.protoKeys !== -1,
      'own keys ' + permissions.instanceKeys + ', prototype index ' +
      permissions.protoKeys);
    h.assert('IMP-87: navigator.permissions.query is the value the realm started with',
      permissions.marked === false &&
      runInContext('navigator.permissions.query', realm) === nativePermissionsQuery,
      'marked ' + permissions.marked + ' - the pass-through was re-installed');

    const entriesByType = runInContext(`(function () {
      return {
        marked: ssStealth.isPatched(performance.getEntriesByType),
        length: performance.getEntriesByType.length,
        entries: performance.getEntriesByType('resource').length
      };
    })()`, realm);
    h.assert('IMP-87: performance.getEntriesByType is the value the realm started with',
      entriesByType.marked === false && entriesByType.length === 1 &&
      entriesByType.entries === 0 &&
      runInContext('performance.getEntriesByType', realm) === nativeEntriesByType,
      'marked ' + entriesByType.marked + ', length ' + entriesByType.length +
      ', entries ' + entriesByType.entries);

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

    // R3-08: two more instance-vs-prototype sites in the same two files. Both
    // used plain assignment, so `Object.keys(navigator)` and
    // `Object.keys(navigator.webkitTemporaryStorage)` answered a name real
    // Chrome never puts there - and `navigator` owning anything at all is the
    // oracle the IMP-20 assertions above exist for.
    const drmShape = runInContext(`(function () {
      return {
        instanceKeys: Object.keys(navigator).length,
        hasOwn: Object.prototype.hasOwnProperty.call(navigator, 'requestMediaKeySystemAccess'),
        protoKeys: Object.keys(Navigator.prototype).indexOf('requestMediaKeySystemAccess'),
        marked: ssStealth.isPatched(Navigator.prototype.requestMediaKeySystemAccess)
      };
    })()`, realm);
    h.assert('R3-08: the DRM entry point lives on the prototype, not on navigator',
      drmShape.instanceKeys === 0 && drmShape.hasOwn === false &&
      drmShape.protoKeys !== -1 && drmShape.marked === true,
      JSON.stringify(drmShape));

    const quotaShape = runInContext(`(function () {
      return {
        instanceKeys: Object.keys(navigator.webkitTemporaryStorage).length,
        hasOwn: Object.prototype.hasOwnProperty.call(
          navigator.webkitTemporaryStorage, 'queryUsageAndQuota'),
        protoKeys: Object.keys(DeprecatedStorageQuota.prototype).indexOf('queryUsageAndQuota'),
        marked: ssStealth.isPatched(DeprecatedStorageQuota.prototype.queryUsageAndQuota)
      };
    })()`, realm);
    h.assert('R3-08: the deprecated quota pair lives on the prototype too',
      quotaShape.instanceKeys === 0 && quotaShape.hasOwn === false &&
      quotaShape.protoKeys !== -1 && quotaShape.marked === true,
      JSON.stringify(quotaShape));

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
  // Realm B3 - BUG-35 (storage estimate cap and usageDetails)
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_detection.js'], NATIVES_B);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableDetectionResistance: true } }', 1);
    const estimate = await runInContext('navigator.storage.estimate()', realm);
    const detailSum = Object.keys(estimate.usageDetails)
      .reduce((sum, key) => sum + estimate.usageDetails[key], 0);
    h.assert('BUG-35: estimate() scales usageDetails to the reported usage and keeps every key',
      estimate.usage <= estimate.quota && estimate.usage > 500000 &&
      detailSum === estimate.usage &&
      Object.keys(estimate.usageDetails).join(',') === 'indexedDB,caches,other' &&
      estimate.usageDetails.indexedDB !== 300000,
      JSON.stringify(estimate));
    h.assert('BUG-35: the normalised quota stays at or above the 10 GiB floor',
      estimate.quota >= 10 * 1024 * 1024 * 1024,
      'quota=' + estimate.quota);
  }
  {
    // Near-quota origin: the host already granted 10 GiB and usage is one byte
    // below it, so adding the spread must cap at the quota instead of reporting
    // usage > quota.
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_detection.js'], NATIVES_B);
    const GB10 = 10 * 1024 * 1024 * 1024;
    runInContext('StorageManager.prototype.estimate = function () { return Promise.resolve({' +
      ' quota: ' + GB10 + ', usage: ' + (GB10 - 1) + ', ' +
      'usageDetails: { indexedDB: ' + (GB10 - 2000) + ', caches: 1999 } }); };', realm);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableDetectionResistance: true } }', 1);
    const estimate = await runInContext('navigator.storage.estimate()', realm);
    const detailSum = estimate.usageDetails.indexedDB + estimate.usageDetails.caches;
    h.assert('BUG-35: usage never exceeds the granted quota near the cap',
      estimate.quota === GB10 && estimate.usage === GB10 && estimate.usage <= estimate.quota,
      JSON.stringify(estimate));
    h.assert('BUG-35: capped usageDetails still sum to the capped total',
      detailSum === estimate.usage &&
      Object.keys(estimate.usageDetails).join(',') === 'indexedDB,caches',
      'sum=' + detailSum + ' usage=' + estimate.usage);
  }
  {
    // The deprecated callback API applies the same capped usage rule.
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_detection.js'], NATIVES_B);
    const GB10 = 10 * 1024 * 1024 * 1024;
    runInContext('DeprecatedStorageQuota.prototype.queryUsageAndQuota = function (success) {' +
      ' success(' + (GB10 - 1) + ', ' + GB10 + '); };', realm);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableDetectionResistance: true } }', 1);
    const callback = runInContext(`(function () {
      var seen = null;
      navigator.webkitTemporaryStorage.queryUsageAndQuota(function (used, granted) {
        seen = { used: used, granted: granted };
      });
      return seen;
    })()`, realm);
    h.assert('BUG-35: queryUsageAndQuota caps usage at the normalised quota',
      callback.used === GB10 && callback.granted === GB10 && callback.used <= callback.granted,
      JSON.stringify(callback));
  }

  // ======================================================================
  // Realm B2 - BUG-28 / BUG-29 / BUG-31 / IMP-03 (media)
  // ======================================================================
  {
    // Pick seeds from the realm's own hash: one where the av01 codec record
    // claims support and one where it does not.
    const probe = buildRealm();
    loadInto(h, probe, ['core/hash.js'], NATIVES_B);
    let supportSeed = null;
    let noSupportSeed = null;
    for (let seed = 1; seed < 500 && (supportSeed === null || noSupportSeed === null); seed++) {
      const claims = runInContext('ssHashString(' + seed + " + ':codec:av01') % 5 === 0", probe);
      if (claims && supportSeed === null) supportSeed = seed;
      if (!claims && noSupportSeed === null) noSupportSeed = seed;
    }
    h.assert('BUG-29: the probe finds a supporting and a non-supporting seed',
      supportSeed !== null && noSupportSeed !== null,
      'support=' + supportSeed + ' noSupport=' + noSupportSeed);

    const mediaRealm = (seed) => {
      const r = buildRealm();
      loadInto(h, r, ['core/hash.js', 'content/hooks_media.js'], NATIVES_B);
      runInContext('globalThis.__counts = []; globalThis.ssStatsTracker = ' +
        '{ increment: function (name) { globalThis.__counts.push(name); } };', r);
      install(r, '{ seed: ' + seed + ', config: { debug: false, ' +
        'enableMediaProtection: true } }', 1);
      return r;
    };

    const message = 'video/mp4; codecs="av01.0.04M.08"';
    for (const order of ['forward', 'reverse']) {
      const claimsRealm = mediaRealm(supportSeed);
      const answers = runInContext(`(function () {
        var message = ${JSON.stringify(message)};
        var el = Object.create(HTMLMediaElement.prototype);
        var mse = MediaSource.isTypeSupported(message);
        var rec = MediaRecorder.isTypeSupported(message);
        var can = HTMLMediaElement.prototype.canPlayType.call(el, message);
        return { mse: mse, rec: rec, can: can, counts: __counts.slice() };
      })()`, claimsRealm);
      // Both call orders are the same stateless decision; the reverse run is
      // verified by evaluating in the opposite textual order.
      const reverseAnswers = order === 'reverse'
        ? runInContext(`(function () {
            var message = ${JSON.stringify(message)};
            var el = Object.create(HTMLMediaElement.prototype);
            var can = HTMLMediaElement.prototype.canPlayType.call(el, message);
            var mse = MediaSource.isTypeSupported(message);
            var rec = MediaRecorder.isTypeSupported(message);
            return { mse: mse, rec: rec, can: can, counts: __counts.slice(-3) };
          })()`, mediaRealm(supportSeed))
        : null;
      const chosen = order === 'reverse' ? reverseAnswers : answers;
      h.assert('BUG-29 (' + order + '): a claiming codec is probably/true/true in all three APIs',
        chosen.can === 'probably' && chosen.mse === true && chosen.rec === true,
        JSON.stringify(chosen));
      if (order === 'forward') {
        h.assert('BUG-29: MediaRecorder.isTypeSupported counts mediaCodecReads',
          answers.counts.filter((c) => c === 'mediaCodecReads').length === 3,
          JSON.stringify(answers.counts));
      }
    }

    const noClaims = mediaRealm(noSupportSeed);
    const negatives = runInContext(`(function () {
      var message = ${JSON.stringify(message)};
      var el = Object.create(HTMLMediaElement.prototype);
      return {
        can: HTMLMediaElement.prototype.canPlayType.call(el, message),
        mse: MediaSource.isTypeSupported(message),
        rec: MediaRecorder.isTypeSupported(message),
        maybe: HTMLMediaElement.prototype.canPlayType.call(el, 'maybe ' + message),
        probably: HTMLMediaElement.prototype.canPlayType.call(el, 'probably ' + message)
      };
    })()`, noClaims);
    h.assert('BUG-29: a non-claiming codec never upgrades and a native probably is never downgraded',
      negatives.can === '' && negatives.mse === false && negatives.rec === false &&
      negatives.maybe === 'maybe' && negatives.probably === 'probably',
      JSON.stringify(negatives));

    const claimMaybe = runInContext(`(function () {
      var el = Object.create(HTMLMediaElement.prototype);
      return HTMLMediaElement.prototype.canPlayType.call(el, 'maybe ${message}');
    })()`, mediaRealm(supportSeed));
    h.assert('BUG-29: a claiming codec upgrades native maybe to probably',
      claimMaybe === 'probably', 'got ' + claimMaybe);

    const shortCalls = runInContext(`(function () {
      function attempt (fn) { try { fn(); return 'returned'; } catch (e) { return e.name; } }
      var el = Object.create(HTMLMediaElement.prototype);
      return {
        can: attempt(function () { return HTMLMediaElement.prototype.canPlayType.call(el); }),
        mse: attempt(function () { return MediaSource.isTypeSupported(); }),
        rec: attempt(function () { return MediaRecorder.isTypeSupported(); })
      };
    })()`, mediaRealm(supportSeed));
    h.assert('BUG-28: media codec methods throw on zero arguments like the native',
      shortCalls.can === 'TypeError' && shortCalls.mse === 'TypeError' &&
      shortCalls.rec === 'TypeError',
      JSON.stringify(shortCalls));

    // BUG-31: decodingInfo must resolve despite unserializable extras and key
    // the roll by VALUES (a mutated dictionary answers its new values).
    const decodeRealm = mediaRealm(SEED);
    const decodeKey = (video, audio, type) => JSON.stringify({
      type: type,
      video: {
        contentType: video.contentType, width: video.width, height: video.height,
        bitrate: video.bitrate, framerate: video.framerate
      },
      audio: {
        contentType: audio.contentType, channels: audio.channels,
        bitrate: audio.bitrate, samplerate: audio.samplerate
      }
    });
    const flipSeed = (() => {
      for (let seed = 1; seed < 5000; seed++) {
        const video = { contentType: 'video/mp4; codecs="av01.0.04M.08"', width: 1920, height: 1080, bitrate: 2000000, framerate: 30 };
        const audio = { contentType: 'audio/mp4; codecs="opus"', channels: 2, bitrate: 128000, samplerate: 48000 };
        const key = decodeKey(video, audio, 'file');
        if (runInContext('ssHashString(' + seed + ' + ' + JSON.stringify(':power:' + key) + ') / 4294967296 < 0.1', probe)) {
          return { seed, video, audio, key };
        }
      }
      return null;
    })();
    h.assert('BUG-31: a seed with a flipping decodingInfo key exists', flipSeed !== null);
    if (flipSeed) {
      const rollRealm = mediaRealm(flipSeed.seed);
      const flip = await runInContext(`(async function () {
        var video = ${JSON.stringify(flipSeed.video)};
        var audio = ${JSON.stringify(flipSeed.audio)};
        var configuration = { type: 'file', video: video, audio: audio };
        var circular = {}; circular.self = circular;
        configuration.extra = circular;
        configuration.extraBig = BigInt(42);
        Object.defineProperty(configuration, 'throwing', {
          enumerable: true, get: function () { throw new Error('boom'); }
        });
        var first = await navigator.mediaCapabilities.decodingInfo(configuration);
        // Mutate the SAME object to values whose key does not flip.
        video.contentType = 'video/webm; codecs="vp9"';
        var second = await navigator.mediaCapabilities.decodingInfo(configuration);
        var third = await navigator.mediaCapabilities.decodingInfo({
          type: 'file', video: video, audio: audio
        });
        return { first: first.powerEfficient, second: second.powerEfficient,
          third: third.powerEfficient };
      })()`, rollRealm);
      h.assert('BUG-31: circular/BigInt/throwing extras do not reject decodingInfo',
        flip.first === false && flip.third === flip.second,
        JSON.stringify(flip));
      h.assert('BUG-31: the power roll is value-keyed, so mutating one config changes the answer',
        flip.first !== flip.second,
        'same object reuse answered ' + flip.first + ' twice');
    }
    const zeroDecode = await runInContext(`navigator.mediaCapabilities.decodingInfo()
      .then(function () { return 'resolved'; }, function (e) { return e.name; })`, decodeRealm);
    h.assert('BUG-28: decodingInfo without its required argument rejects like the native',
      zeroDecode === 'TypeError', 'got ' + zeroDecode);

    // IMP-03: with no hash available, stableRoll's old fallback of 1 put the RTP
    // codec swap index one past the end and produced an undefined entry. The
    // bounded fallback keeps every entry defined, and a zero-argument
    // getCapabilities still throws the native TypeError.
    const noHashRealm = buildRealm();
    loadInto(h, noHashRealm, ['content/hooks_media.js'], NATIVES_B);
    install(noHashRealm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableMediaProtection: true } }', 1);
    const rtp = runInContext(`(function () {
      function attempt (fn) { try { fn(); return 'returned'; } catch (e) { return e.name; } }
      var caps = RTCRtpSender.getCapabilities('audio');
      return {
        length: caps.codecs.length,
        allDefined: caps.codecs.every(function (c) { return !!c && typeof c.mimeType === 'string'; }),
        zero: attempt(function () { return RTCRtpSender.getCapabilities(); })
      };
    })()`, noHashRealm);
    h.assert('IMP-03: the missing-hash RTP fallback never produces undefined codec entries',
      rtp.length === 3 && rtp.allDefined === true,
      JSON.stringify(rtp));
    h.assert('BUG-28: getCapabilities throws on a missing required kind',
      rtp.zero === 'TypeError', 'got ' + rtp.zero);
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
  // Realm D - IMP-24 / IMP-39 / IMP-56 / IMP-87 (fonts)
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'core/persona.js',
      'content/hooks_fonts.js'], NATIVES_D);
    const nativeIterator = runInContext(
      'Object.getPrototypeOf(document.fonts)[Symbol.iterator]', realm);
    // Pinned persona: the IMP-39 assertion needs a family the persona does NOT
    // ship, and the persona pick is otherwise hash-derived from the seed.
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableFontProtection: true, persona: \'windows\' } }', 1);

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

    // IMP-87: the iterator block is gone, so the prototype keeps the native
    // method - same identity, nothing marked.
    h.assert('IMP-87: the FontFaceSet iterator is the value the realm started with',
      runInContext('Object.getPrototypeOf(document.fonts)[Symbol.iterator]',
        realm) === nativeIterator &&
      runInContext('ssStealth.isPatched(document.fonts)', realm) === false,
      'the pass-through was re-installed');

    // IMP-56: `measureText()` with no argument must reach the native call and
    // the native TypeError must stand; a real argument is measured verbatim.
    const measure = runInContext(`(function () {
      var ctx = document.createElement('canvas').getContext('2d');
      var noArg = null;
      try { ctx.measureText(); } catch (e) { noArg = e && e.name; }
      return { noArg: noArg, three: ctx.measureText('abc').width };
    })()`, realm);
    h.assert('IMP-56: measureText() with no argument throws like the native',
      measure.noArg === 'TypeError',
      'the zero-argument call answered ' + measure.noArg);
    h.assert('IMP-56: measureText(text) still measures the text it was given',
      measure.three === 3,
      'width ' + measure.three + ' for "abc" - the forwarded value was not the argument');

    // IMP-39: a masked family is still measured through the substitute, so a
    // "fix" that drops the mask cannot pass.
    const masked = runInContext(`(function () {
      var ctx = document.createElement('canvas').getContext('2d');
      ctx.font = '12px "Helvetica"';
      var maskedWidth = ctx.measureText('fingerprint').width;
      ctx.font = '12px monospace';
      return { masked: maskedWidth, mono: ctx.measureText('fingerprint').width };
    })()`, realm);
    h.assert('IMP-39: a masked family still measures as monospace',
      masked.masked === masked.mono,
      'masked ' + masked.masked + ' vs monospace ' + masked.mono);

    // BUG-32: masking applies only when every named family is unavailable on
    // the persona OS. A generic or an allowed family anywhere in the stack is a
    // candidate the real engine resolves, so the request stays native.
    const stacks = runInContext(`(function () {
      var fonts = document.fonts;
      var ctx = document.createElement('canvas').getContext('2d');
      function width (font, text) {
        ctx.font = font;
        return ctx.measureText(text).width;
      }
      return {
        disallowedOnly: fonts.check('12px "Helvetica", "Missing"'),
        allowedFirst: fonts.check('12px Arial, "Helvetica"'),
        genericFirst: fonts.check('12px monospace, "Helvetica"'),
        genericSans: fonts.check('20px Arial, "Helvetica", sans-serif'),
        measuredDisallowed: width('20px "Helvetica"', 'abc'),
        measuredAllowedFirst: width('20px Arial, "Helvetica", sans-serif', 'abc'),
        measuredGenericFirst: width('20px monospace, "Helvetica"', 'abc'),
        checkZero: (function () { try { fonts.check(); return 'returned'; } catch (e) { return e.name; } })()
      };
    })()`, realm);
    h.assert('BUG-32: check() masks only a stack with no generic or allowed family',
      stacks.disallowedOnly === false && stacks.allowedFirst === true &&
      stacks.genericFirst === true && stacks.genericSans === true,
      'disallowed=' + stacks.disallowedOnly + ' allowedFirst=' + stacks.allowedFirst +
      ' genericFirst=' + stacks.genericFirst + ' genericSans=' + stacks.genericSans);
    h.assert('BUG-32: measureText substitutes only a wholly disallowed stack',
      stacks.measuredDisallowed === stacks.measuredGenericFirst &&
      stacks.measuredAllowedFirst === 3,
      'disallowed=' + stacks.measuredDisallowed + ' allowedFirst=' +
      stacks.measuredAllowedFirst + ' mono=' + stacks.measuredGenericFirst);
    h.assert('BUG-28: FontFaceSet.check() without its required argument throws',
      stacks.checkZero === 'TypeError', 'got ' + stacks.checkZero);
  }

  // ======================================================================
  // Realm E - IMP-23 / IMP-55 (audio)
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

    // BUG-21: a negative startInChannel is an unsigned wrap (huge), so the
    // native bound copies zero samples - no throw and no clamped copy from 0.
    const negative = runInContext(`(function () {
      var buffer = new AudioBuffer(8);
      var out = new Float32Array([7, 7]);
      var threw = null;
      try { buffer.copyFromChannel(out, 0, -1); }
      catch (e) { threw = e && e.name; }
      return { threw: threw, untouched: out[0] === 7 && out[1] === 7 };
    })()`, realm);
    h.assert('BUG-21: a negative copyFromChannel offset copies nothing and does not throw',
      negative.threw === null && negative.untouched === true,
      JSON.stringify(negative));
    const positive = runInContext(`(function () {
      var buffer = new AudioBuffer(8);
      var view = buffer.getChannelData(0);
      var out = new Float32Array(2);
      buffer.copyFromChannel(out, 0, 3);
      return Math.abs(out[0] - view[3]) < 1e-6 && Math.abs(out[1] - view[4]) < 1e-6;
    })()`, realm);
    h.assert('BUG-21: a non-negative offset still copies the noised samples',
      positive === true,
      'copyFromChannel(dest, 0, 3) disagreed with getChannelData');
  }

  // ======================================================================
  // Realm F - IMP-23 (touch) / IMP-28 / IMP-88
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'core/persona.js',
      'content/hooks_touch.js'], NATIVES_F);
    const nativeAdd = runInContext('EventTarget.prototype.addEventListener', realm);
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

    // IMP-88: the ISOLATED-only block is gone, so the prototype method is the
    // value the realm started with and nothing was marked.
    h.assert('IMP-88: the touch hook leaves EventTarget.prototype alone',
      runInContext('EventTarget.prototype.addEventListener', realm) === nativeAdd &&
      runInContext('ssStealth.isPatched(EventTarget.prototype.addEventListener)',
        realm) === false,
      'the ISOLATED-only wrapper was re-installed');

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

    // BUG-23: the modern API is (type, listener, options). The callback must be
    // wrapped (so its event.target/currentTarget/matches are the spoofed ones),
    // options must survive verbatim, and removal must map back to the wrapper
    // the native list actually holds.
    const modern = runInContext(`(function () {
      var list = window.matchMedia('(pointer: coarse)');
      var seen = null;
      var options = { once: true };
      var listener = function (event) {
        seen = {
          self: this === list,
          target: event.target === list,
          currentTarget: event.currentTarget === list,
          matches: event.target.matches,
          eventMatches: event.matches
        };
      };
      list.addEventListener('change', listener, options);
      var stored = list._calls[list._calls.length - 1];
      list.__fire(false);
      list.removeEventListener('change', listener, options);
      return {
        seen: seen,
        type: stored[0],
        argc: stored[3],
        optionsSame: stored[2] === options,
        remaining: list._listeners.length
      };
    })()`, realm);
    h.assert('BUG-23: the modern listener observes the spoofed list as target',
      modern.seen && modern.seen.self && modern.seen.target && modern.seen.currentTarget &&
      modern.seen.matches === false && modern.seen.eventMatches === false,
      JSON.stringify(modern.seen));
    h.assert('BUG-23: addEventListener keeps (type, listener, options) intact',
      modern.type === 'change' && modern.argc === 3 && modern.optionsSame === true,
      'type=' + modern.type + ' argc=' + modern.argc + ' options=' + modern.optionsSame);
    h.assert('BUG-23: removeEventListener maps back to the installed wrapper',
      modern.remaining === 0,
      modern.remaining + ' listener(s) still registered');

    const handleEvent = runInContext(`(function () {
      var list = window.matchMedia('(hover: none)');
      var seen = null;
      var objectListener = { handleEvent: function (event) {
        seen = { self: this === objectListener, target: event.target === list,
          matches: event.target.matches };
      } };
      list.addEventListener('change', objectListener, true);
      var stored = list._calls[list._calls.length - 1];
      list.__fire(true);
      list.removeEventListener('change', objectListener, true);
      return { seen: seen, wrapped: stored[1] !== objectListener,
        remaining: list._listeners.length };
    })()`, realm);
    h.assert('BUG-23: {handleEvent} listeners are wrapped and delivered the spoofed event',
      handleEvent.seen && handleEvent.seen.self && handleEvent.seen.target &&
      handleEvent.seen.matches === false && handleEvent.wrapped === true,
      JSON.stringify(handleEvent.seen));
    h.assert('BUG-23: an object listener is removed by its original identity',
      handleEvent.remaining === 0,
      handleEvent.remaining + ' listener(s) still registered');

    const capturePair = runInContext(`(function () {
      var list = window.matchMedia('(pointer: coarse)');
      function listener () {}
      list.addEventListener('change', listener, true);
      list.addEventListener('change', listener, false);
      var first = list._listeners[0][1];
      var second = list._listeners[1][1];
      list.removeEventListener('change', listener, false);
      return {
        distinctWrappers: first !== second,
        remaining: list._listeners.length,
        keptFirst: list._listeners[0][1] === first
      };
    })()`, realm);
    h.assert('BUG-23: capture:true and capture:false get distinct wrappers and remove maps to the right one',
      capturePair.distinctWrappers === true && capturePair.remaining === 1 &&
      capturePair.keptFirst === true,
      JSON.stringify(capturePair));

    const legacy = runInContext(`(function () {
      var list = window.matchMedia('(pointer: fine)');
      var seen = null;
      var listener = function (event) { seen = event.target.matches; };
      list.addListener(listener);
      list.__fire(false);
      list.removeListener(listener);
      return { seen: seen, remaining: list._listeners.length };
    })()`, realm);
    h.assert('BUG-23: the legacy addListener pair wraps and removes the callback',
      legacy.seen === true && legacy.remaining === 0,
      'matches=' + legacy.seen + ' remaining=' + legacy.remaining);

    const grammar = runInContext(`(function () {
      var mm = function (q) { return window.matchMedia(q).matches; };
      return {
        coarse: mm('(pointer: coarse)'),
        fine: mm('(pointer: fine)'),
        or: mm('(pointer: coarse), (hover: hover)'),
        negated: mm('not (pointer: coarse)'),
        negatedFalse: mm('not (hover: hover)'),
        screenAnd: mm('screen and (pointer: fine)'),
        fallback: mm('(pointer: coarse) and (min-width: 100px)')
      };
    })()`, realm);
    h.assert('BUG-23: comma alternatives are OR and not negates the spoofed feature',
      grammar.coarse === false && grammar.fine === true && grammar.or === true &&
      grammar.negated === true && grammar.negatedFalse === false &&
      grammar.screenAnd === true,
      JSON.stringify(grammar));
    h.assert('BUG-23: unsupported grammar falls back to the native answer',
      grammar.fallback === true,
      'the evaluator rewrote a query it does not understand: ' + grammar.fallback);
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

    // BUG-25: toJSON/JSON.stringify must answer the spoofed fields, not the
    // real ones the native toJSON on the Proxy target would serialize.
    const serialized = await runInContext(`navigator.mediaDevices.enumerateDevices()
      .then(function (devices) {
        var d = devices[0];
        var parsed = JSON.parse(JSON.stringify(d));
        var direct = d.toJSON();
        return {
          parsed: parsed,
          direct: direct,
          id: d.deviceId,
          groupId: d.groupId,
          label: d.label,
          stable: d.toJSON === d.toJSON,
          name: d.toJSON.name,
          length: d.toJSON.length,
          arrayParsed: JSON.parse(JSON.stringify(devices))[0]
        };
      })`, realm);
    h.assert('BUG-25: JSON.stringify and toJSON answer the spoofed device fields',
      serialized.parsed.deviceId === serialized.id &&
      serialized.parsed.groupId === serialized.groupId &&
      serialized.parsed.label === serialized.label &&
      serialized.parsed.label !== 'FaceTime HD Camera' &&
      serialized.parsed.deviceId !== 'device-1' &&
      serialized.direct.deviceId === serialized.id &&
      serialized.arrayParsed.label === serialized.label,
      JSON.stringify(serialized));
    h.assert('BUG-25: the proxy toJSON is stable, named and zero-arity like the native',
      serialized.stable === true && serialized.name === 'toJSON' && serialized.length === 0,
      'stable=' + serialized.stable + ' name=' + serialized.name + ' length=' + serialized.length);

    // BUG-33: native constructor contract, subclassing, prototype methods and
    // static shape.
    const rtcShape = runInContext(`(function () {
      function attempt (fn) { try { fn(); return 'returned'; } catch (e) { return e.name; } }
      var pc = new RTCPeerConnection({});
      var members = ['createOffer', 'createAnswer', 'setLocalDescription',
        'setRemoteDescription', 'addIceCandidate'];
      var ownEnumerable = Object.keys(pc);
      var sameAsProto = members.every(function (name) {
        return typeof pc[name] === 'function' &&
          pc[name] === RTCPeerConnection.prototype[name] &&
          ssStealth.isPatched(pc[name]);
      });
      var arities = members.map(function (name) { return RTCPeerConnection.prototype[name].length; }).join(',');
      class Sub extends RTCPeerConnection {}
      var sub = new Sub();
      return {
        bare: attempt(function () { return RTCPeerConnection(); }),
        ownEnumerable: ownEnumerable.length,
        sameAsProto: sameAsProto,
        arities: arities,
        constructorIdentity: pc.constructor === RTCPeerConnection &&
          RTCPeerConnection.prototype.constructor === RTCPeerConnection,
        instanceofBase: pc instanceof RTCPeerConnection,
        subIsSub: sub instanceof Sub,
        subIsBase: sub instanceof RTCPeerConnection,
        subProto: Object.getPrototypeOf(sub) === Sub.prototype,
        staticSame: RTCPeerConnection.generateCertificate === MediaDeviceInfo.__nativeGenerateCertificate,
        staticEnumerable: Object.prototype.propertyIsEnumerable.call(RTCPeerConnection, 'generateCertificate')
      };
    })()`, realm);
    h.assert('BUG-33: a bare RTCPeerConnection() call throws like the native constructor',
      rtcShape.bare === 'TypeError', 'got ' + rtcShape.bare);
    h.assert('BUG-33: subclassing preserves new.target and instance prototype identity',
      rtcShape.subIsSub === true && rtcShape.subIsBase === true && rtcShape.subProto === true &&
      rtcShape.instanceofBase === true && rtcShape.constructorIdentity === true,
      JSON.stringify(rtcShape));
    h.assert('BUG-33: methods live on the prototype with native names, arity and stable identity',
      rtcShape.ownEnumerable === 0 && rtcShape.sameAsProto === true &&
      rtcShape.arities === '0,0,0,1,0',
      'own=' + rtcShape.ownEnumerable + ' same=' + rtcShape.sameAsProto +
      ' arities=' + rtcShape.arities);
    h.assert('BUG-33: the static generateCertificate keeps its native identity and flags',
      rtcShape.staticSame === true && rtcShape.staticEnumerable === true,
      JSON.stringify(rtcShape));

    // BUG-25: enumerateDevices is gated on enableMediaDeviceProtection alone,
    // independently of enableWebRTCProtection.
    const mediaOnly = buildRealm();
    loadInto(h, mediaOnly, ['core/hash.js', 'content/hooks_webrtc.js'], NATIVES_G);
    const nativeRtc = runInContext('RTCPeerConnection', mediaOnly);
    const nativeEnumerate = runInContext('MediaDevices.prototype.enumerateDevices', mediaOnly);
    install(mediaOnly, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableWebRTCProtection: false, enableMediaDeviceProtection: true } }', 1);
    const mediaOnlyState = await runInContext(`(function () {
      return navigator.mediaDevices.enumerateDevices().then(function (devices) {
        return {
          id: devices[0].deviceId,
          label: devices[0].label
        };
      });
    })()`, mediaOnly);
    mediaOnlyState.rtcUntouched = runInContext('RTCPeerConnection', mediaOnly) === nativeRtc;
    mediaOnlyState.enumeratePatched =
      runInContext('MediaDevices.prototype.enumerateDevices', mediaOnly) !== nativeEnumerate;
    h.assert('BUG-25: media-only config still spoofs enumerateDevices and leaves RTCPeerConnection native',
      mediaOnlyState.rtcUntouched === true && mediaOnlyState.enumeratePatched === true &&
      mediaOnlyState.id !== 'device-1' && mediaOnlyState.label !== 'FaceTime HD Camera',
      JSON.stringify(mediaOnlyState));
    h.assert('BUG-25: the native constructor really was the fixture value',
      nativeRtc === runInContext('RTCPeerConnection', mediaOnly) &&
      nativeEnumerate !== runInContext('MediaDevices.prototype.enumerateDevices', mediaOnly),
      'fixture reference mismatch');

    const webrtcOnly = buildRealm();
    loadInto(h, webrtcOnly, ['core/hash.js', 'content/hooks_webrtc.js'], NATIVES_G);
    const webrtcNativeEnumerate = runInContext('MediaDevices.prototype.enumerateDevices', webrtcOnly);
    const webrtcNativeRtc = runInContext('RTCPeerConnection', webrtcOnly);
    install(webrtcOnly, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableWebRTCProtection: true, enableMediaDeviceProtection: false } }', 1);
    h.assert('BUG-25: a WebRTC-only config patches RTCPeerConnection and leaves enumerateDevices native',
      runInContext('RTCPeerConnection', webrtcOnly) !== webrtcNativeRtc &&
      runInContext('MediaDevices.prototype.enumerateDevices', webrtcOnly) === webrtcNativeEnumerate,
      'webrtc patched=' + (runInContext('RTCPeerConnection', webrtcOnly) !== webrtcNativeRtc) +
      ' enumerate same=' + (runInContext('MediaDevices.prototype.enumerateDevices', webrtcOnly) === webrtcNativeEnumerate));
  }

  // ======================================================================
  // Realm H - IMP-38 / BUG-02 (canvas noise is a table plus one selection rule)
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'content/hooks_canvas.js'], NATIVES_H);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableCanvasProtection: true, canvasNoiseStrength: 2 }, ' +
      'noise: function () { return 0; } }', 1);

    const readback = runInContext(`(function () {
      var ctx = new HTMLCanvasElement().getContext('2d');
      var image = ctx.getImageData(0, 0, 2, 2);
      var out = [];
      for (var i = 0; i < image.data.length; i++) out.push(image.data[i]);
      var again = ctx.getImageData(0, 0, 2, 2);
      var stable = true;
      for (var j = 0; j < again.data.length; j++) {
        if (again.data[j] !== out[j]) stable = false;
      }
      return { bytes: out, stable: stable };
    })()`, realm);
    // The golden vector. BUG-02: this used to fold `index` per byte
    // (`ssFnvUpdate(prefix, i)`), which is what the ISOLATED hook did while the
    // MAIN world picked a slot with a fixed integer mix - so the two worlds drew
    // the same 256 deltas in a different order and the byte at offset i differed
    // between them. The rule BOTH worlds implement now is the one written out
    // here: a 256-entry table folded once from `seed + ':'`, a slot named by the
    // lowbias32 avalanche of the absolute byte offset, the value scaled to the
    // strength and added to the fixture's raw byte. The alpha byte of every pixel
    // is left untouched, exactly as the hook leaves it.
    const golden = runInContext(`(function () {
      var RAW = [0, 7, 14, 21, 28, 35, 42, 49, 56, 63, 70, 77, 84, 91, 98, 105];
      function lowbias32 (value) {
        var x = value | 0;
        x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
        x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
        return (x ^ (x >>> 16)) >>> 0;
      }
      var prefix = ssFnvUpdate(ssFnvInit(), ${SEED} + ':');
      var table = [];
      for (var i = 0; i < 256; i++) {
        table.push(((ssFnvUpdate(prefix, i) / 4294967296) - 0.5) * 2);
      }
      var out = [];
      for (var j = 0; j < RAW.length; j++) {
        if (j % 4 === 3) { out.push(RAW[j]); continue; }
        var byte = new Uint8ClampedArray(1);
        byte[0] = RAW[j] + table[lowbias32(j) & 0xff];
        out.push(byte[0]);
      }
      // The selection has to reach almost every slot over a thousand offsets:
      // a mix that answered one constant would shift every byte by one delta,
      // which is a different (and detectable) distribution.
      var slots = {};
      for (var k = 0; k < 1000; k++) slots[lowbias32(k) & 0xff] = true;
      return { bytes: out, slots: Object.keys(slots).length };
    })()`, realm);
    h.assert('IMP-38: the per-pixel noise is the table-and-mix vector and is stable across reads',
      readback.stable === true && golden.slots > 200 &&
      readback.bytes.length === golden.bytes.length &&
      readback.bytes.every(function (value, index) {
        return value === golden.bytes[index];
      }),
      'readback ' + readback.bytes.join(',') + ' vs golden ' + golden.bytes.join(',') +
      ' (slots ' + golden.slots + ')');
  }

  // ======================================================================
  // Source scans - IMP-38 / IMP-39 / IMP-87 / IMP-88 / IMP-93
  //
  // The suites above pin behaviour; these pin the shape the behaviour rests
  // on, because a per-call resolver or a hand-copied table is invisible from
  // the outside until it drifts.
  // ======================================================================
  {
    const read = (file) => readFileSync(join(h.BUILD, file), 'utf8');
    const canvasSrc = read('content/hooks_canvas.js');
    const fontsSrc = read('content/hooks_fonts.js');
    const touchSrc = read('content/hooks_touch.js');
    const detectionSrc = read('content/hooks_detection.js');
    const injectorSrc = read('content/page_world_injector.js');
    const webrtcSrc = read('content/hooks_webrtc.js');

    const fnvLookups = canvasSrc.split('globalThis.ssFnvUpdate').length - 1;
    h.assert('IMP-38: hooks_canvas resolves ssFnvUpdate once per install',
      fnvLookups === 1,
      'ssFnvUpdate is resolved ' + fnvLookups + ' times - the per-byte lookup is back');

    const allowedSet = fontsSrc.includes('const ALLOWED_FONTS = new Set()') &&
      fontsSrc.includes('ALLOWED_FONTS.add(');
    const measureBody = extractBlock(fontsSrc,
      'CanvasProto.measureText = function', 'origMeasureText.apply(this, arguments);');
    // BUG-32: the mask check now returns true only after confirming every
    // family is disallowed, so its closing statement is `return true;`.
    const maskedBody = extractBlock(fontsSrc, 'function isMaskedFontRequest (',
      'return true;\n    }');
    h.assert('IMP-39: the allowed-family lookup is a Set built once at install',
      allowedSet && maskedBody !== '' && maskedBody.indexOf('.indexOf(') === -1,
      'set at install ' + allowedSet + ', no per-call indexOf ' +
      (maskedBody !== '' && maskedBody.indexOf('.indexOf(') === -1));
    h.assert('IMP-39: measureText parses the font shorthand once per call',
      measureBody !== '' &&
      measureBody.indexOf('isMaskedFontRequest(this.font, parsed)') !== -1,
      'the wrapper does not hand the parsed list to the mask check');

    h.assert('IMP-87: hooks_detection keeps the storage pair and drops the two ' +
      'pass-throughs',
      detectionSrc.includes("const SURFACE = 'detection';") &&
      !detectionSrc.includes('permissions.query hooked') &&
      !detectionSrc.includes('getEntriesByType hooked') &&
      detectionSrc.includes('IMP-87'),
      'a deleted pass-through is back, or the deferral note is gone');
    h.assert('IMP-87: hooks_fonts drops the iterator pass-through',
      !fontsSrc.includes('FontFaceSetProto') && fontsSrc.includes('IMP-87'),
      'the iterator block is back');
    // IMP-88 drops the ISOLATED-only `EventTarget` wrapper. The `ontouchstart`
    // half STAYS: SHAPE-07 pins that a touch-free persona hides the inherited
    // handler in BOTH worlds, and the self-test samples this realm.
    h.assert('IMP-88: hooks_touch drops the EventTarget block and keeps the handler parity',
      !touchSrc.includes('EventTarget.prototype.addEventListener =') &&
      touchSrc.includes('hideTouchHandler') && touchSrc.includes('IMP-88'),
      'the EventTarget block is back, or the SHAPE-07 parity half went with it');

    // IMP-93: the two worlds hand-copy these tables, so drift is a one-line
    // difference here instead of two contradictory answers in the page.
    const fontTable = (src) =>
      extractBlock(src, 'const FONT_FAMILIES = {', '};');
    const genericTable = (src) =>
      extractBlock(src, 'const GENERIC_FAMILIES = new Set([', ']);');
    const modeTable = (src) =>
      extractBlock(src, 'const WEBRTC_MODES = [', '];');
    const modeFn = (src) =>
      extractBlock(src, 'function effectiveWebrtcMode', "return 'block-host-srflx';");
    h.assert('IMP-93: both worlds carry the identical FONT_FAMILIES table',
      squash(fontTable(fontsSrc)) === squash(fontTable(injectorSrc)) &&
      squash(fontTable(fontsSrc)) !== '',
      'the two font tables differ');
    h.assert('IMP-93: both worlds carry the identical GENERIC_FAMILIES table',
      squash(genericTable(fontsSrc)) === squash(genericTable(injectorSrc)) &&
      squash(genericTable(fontsSrc)) !== '',
      'the two generic-family tables differ');
    h.assert('IMP-93: both worlds derive the same effectiveWebrtcMode',
      squash(modeFn(webrtcSrc)) === squash(modeFn(injectorSrc)) &&
      squash(modeTable(webrtcSrc)) === squash(modeTable(injectorSrc)) &&
      squash(modeFn(webrtcSrc)) !== '',
      'the two mode derivations differ');
  }

  // ======================================================================
  // Duplication pins - the shared hook plumbing must stay shared.
  //
  // `defineInterfaceMethod` was byte-identical in hooks_detection.js,
  // hooks_media.js and hooks_webrtc.js, and the guarded timing-jitter idiom was
  // open-coded at 44 call sites across the hook files. Both now live once in
  // content/hook_support.js (`ssDefineInterfaceMethod` / `ssJitter` /
  // `ssJitterFull`, all published on the concealed namespace). A copy is a
  // contract that can drift, so these assertions fail if one comes back - and
  // they pin the one open-coded shape that is deliberately left alone: the
  // executionJitter-only guard, which neither helper can express without
  // starting to delay a site that never did (that would be a behaviour change).
  // ======================================================================
  {
    const read = (file) => readFileSync(join(h.BUILD, file), 'utf8');
    const supportSrc = read('content/hook_support.js');
    const hookFiles = readdirSync(join(h.BUILD, 'content'))
      .filter((name) => /^hooks_.*\.js$/.test(name))
      .sort()
      .map((name) => ({ rel: 'content/' + name, src: read('content/' + name) }));

    const localDefiners = hookFiles.filter((file) => file.src.includes('function defineInterfaceMethod'));
    h.assert('the descriptor-faithful definer is defined once, in hook_support',
      supportSrc.includes('function defineInterfaceMethod') &&
      supportSrc.includes('globalThis.ssDefineInterfaceMethod = defineInterfaceMethod;') &&
      localDefiners.length === 0,
      localDefiners.length > 0
        ? 'a hook file copied the definer again: ' + localDefiners.map((file) => file.rel).join(', ')
        : 'content/hook_support.js no longer defines/publishes the shared definer');

    const localJitters = hookFiles.filter((file) => /function jitter[A-Za-z]*\s*\(/.test(file.src));
    h.assert('the three timing-jitter guards are published once, in hook_support',
      supportSrc.includes('function jitter ()') &&
      supportSrc.includes('globalThis.ssJitter = jitter;') &&
      supportSrc.includes('function jitterFull ()') &&
      supportSrc.includes('globalThis.ssJitterFull = jitterFull;') &&
      supportSrc.includes('function jitterExecution ()') &&
      supportSrc.includes('globalThis.ssJitterExecution = jitterExecution;') &&
      localJitters.length === 0,
      localJitters.length > 0
        ? 'a hook file defines its own jitter guard: ' + localJitters.map((file) => file.rel).join(', ')
        : 'content/hook_support.js no longer defines/publishes all three jitter guards');

    // The three helpers cover every shape a hook used: delay only, delay plus
    // execution, and execution only. A hook that names `ssTimingUtils` directly
    // is either a fourth shape (extend the helpers) or the duplication coming
    // back, so the gate refuses both instead of counting an exception.
    const timingUses = hookFiles.filter((file) => file.src.includes('ssTimingUtils'));
    h.assert('no hook file names ssTimingUtils, so every jitter call runs one guard',
      timingUses.length === 0,
      'still open-coded in: ' + timingUses.map((file) => file.rel).join(', '));
  }
  // ======================================================================
  // BUG-36 - navigator.languages is one frozen instance
  // ======================================================================
  {
    const realm = buildRealm();
    loadInto(h, realm, ['core/hash.js', 'core/persona.js',
      'content/hooks_navigator.js'], NATIVES_A);
    install(realm, '{ seed: ' + SEED + ', config: { debug: false, ' +
      'enableNavigatorFuzz: true, enableTimezoneProtection: true, ' +
      'navigator: { shuffleLanguages: true } } }', 1);
    const langs = runInContext(`(function () {
      var a = navigator.languages;
      var b = navigator.languages;
      var threw = false;
      try { a.push('xx'); } catch (e) { threw = true; }
      return {
        same: a === b,
        frozen: Object.isFrozen(a),
        pushThrew: threw,
        firstMatches: navigator.language === a[0],
        length: a.length,
        intact: navigator.languages.length === a.length
      };
    })()`, realm);
    h.assert('BUG-36: navigator.languages returns one frozen instance across reads',
      langs.same === true && langs.frozen === true && langs.pushThrew === true &&
      langs.firstMatches === true && langs.intact === true && langs.length > 0,
      JSON.stringify(langs));
  }

}