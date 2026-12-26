// WS-A suite: the MAIN-world injector (content/page_world_injector.js) and its
// ISOLATED mirror (content/hooks_navigator.js).
//
// Two kinds of assertion live here, and both matter:
//
//  1. RUNTIME. Most of these items are about what a page can OBSERVE, so the
//     suite builds a small fake realm (Navigator/Geolocation/Keyboard/
//     MediaCapabilities/SpeechSynthesis/RTC*/AudioBuffer/Worker + the media
//     query engine), runs the real injector inside it, drives the real
//     SS_INIT_PAGE_HOOKS handshake, and then interrogates the patched objects
//     the way a fingerprinter would: own-property lists, descriptor flags,
//     function arity and names, iterator output, write-then-read round trips.
//     A grep cannot fail on a proxy that forgets Symbol.iterator; this can.
//
//  2. SOURCE. Three things are unreachable from a fake realm - the exact
//     property shape of a real RTCPeerConnectionIceEvent, Chrome's own
//     `@media` engine, and a genuine module worker - plus the proof-of-absence
//     checks ("no instance assignment left anywhere"). Those run against the
//     file text with comments stripped, which is the repo convention, so the
//     prose explaining a removal cannot satisfy its own assertion.
import { createContext, runInContext } from 'node:vm';
import {
  completeConfig, INJECTOR_BOOLEAN_KEYS as BOOLEAN_KEYS, makePortPair,
  mainConfigProof
} from '../lib/handshake-fixture.ts';
import { loadHookSupport } from '../lib/hook-support.ts';
import { loadInjectorRealm } from '../lib/injector-realm.ts';
import { defineNav } from '../lib/vm-realm.ts';
import { stripJsComments } from '../lib/source-scan.ts';
import { SEED } from '../lib/fixtures.ts';

export const name = 'main world';

// The host WebGL extension list: a mix the persona family allows and one it does
// not, so the IMP-41 filter has something to remove and the permutation has
// something to order. It is module-scoped because the realm builder installs it
// on the stub and the assertions compare against it.
const HOST_WEBGL_EXTENSIONS = [
  'EXT_color_buffer_float',
  'OES_texture_float_linear',
  'WEBGL_debug_renderer_info',
  'WEBGL_lose_context',
  'WEBGL_multi_draw',
  'KHR_parallel_shader_compile',
  'EXT_texture_filter_anisotropic',
  'OES_element_index_uint'
];

// GAP-01: the handshake payload must carry every top-level boolean the real
// config has. `completeConfig` derives that list from the injector itself, so a
// key added there cannot leave this fixture out of shape.
// Windows persona: it is the one whose speech voices carry a stable name prefix
// (`Microsoft …`), so the voice filter is assertable without a real TTS engine.
const CONFIG = Object.assign(completeConfig(), {
  persona: 'windows',
  // The injector routes every install/failure line through `log`, which is a
  // no-op unless debug is on - and the suite asserts on those lines.
  debug: true,
  enableCanvasProtection: true,
  enableWebglProtection: true,
  enableAudioProtection: true,
  enableFontProtection: true,
  enableWebRTCProtection: true,
  enableUserAgentProtection: true,
  enableKeyboardProtection: true,
  enableTouchProtection: true,
  enableDetectionResistance: true,
  enableGeolocationProtection: true,
  enableMediaProtection: true,
  enableMediaDeviceProtection: true,
  enableSensorProtection: true,
  enableTimezoneProtection: true,
  enableScreenProtection: true,
  enableVisualViewportProtection: true,
  // Header consistency: the language persona ships OFF by default, because
  // `navigator.language`/`languages` are derived from the Accept-Language
  // request header, which a content script cannot change. This suite asserts the
  // behaviour of the spoof itself (BUG-04), so it turns the toggle back on
  // explicitly - and the default-off direction is pinned by scripts/tests/config.ts
  // plus the e2e User-Agent test.
  navigator: Object.assign({}, completeConfig().navigator, { shuffleLanguages: true }),
  // `off` on purpose: BUG-06 is about the mode where the setter stores the
  // handler natively and the WeakMap stays empty.
  webrtc: { mode: 'off' }
});



/**
 * FNV-1a over a byte list, so two exports can be compared by content instead of
 * by object identity.
 * @param {number[]} bytes - Exported bytes.
 * @returns {number} The 32-bit digest.
 */
function digestBytes (bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i] & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * GAP-29: draw a glyph-shaped block into an OffscreenCanvas of a realm and
 * export it, returning the canvas (so the backing store can be inspected after
 * the export) and a digest of the bytes the encoder produced.
 * @param {object} realm - Sandbox that supplies OffscreenCanvas.
 * @param {number} width - Canvas width in pixels.
 * @param {number} height - Canvas height in pixels.
 * @returns {Promise<{canvas: object, digest: number}>} Canvas and digest.
 */
async function exportOffscreen (realm, width, height) {
  const canvas = new realm.OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillText('ShapeShift 1.0', 4, 20);
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.4 });
  return { canvas: canvas, digest: digestBytes(blob.__bytes) };
}

/**
 * Draw once into a canvas of a realm and digest the pixels the page reads back.
 * The canvas noise is keyed on (seed, offset), so two realms installed from the
 * same config digest the SAME bytes - and a surface wrapped twice does not.
 * @param {object} realm - Sandbox that supplies document/canvas.
 * @returns {number} The 32-bit digest of the read pixels.
 */
function canvasDigest (realm) {
  const canvas = realm.document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  ctx.fillText('ShapeShift', 2);
  const data = ctx.getImageData(0, 0, 8, 8).data;
  let digest = 0;
  for (let i = 0; i < data.length; i++) digest = (digest * 33 + data[i]) >>> 0;
  return digest;
}

/**
 * BUG-05 / IMP-17 / IMP-18 / IMP-81 / PROP-06: `String(fn)` has to be answered
 * by the realm that owns `fn`, because that is the realm whose toString guard
 * the injector installed. The probe is defined NON-enumerably, so measuring the
 * source text cannot disturb the key lists the same block asserts on, and it is
 * deleted in a `finally` even when the read throws.
 *
 * One definition, because five blocks used to carry their own copy of it (with
 * the realm spelled `w`, `gw` or `realm`) and a fix to one copy - the
 * non-enumerable flag, the `finally` - silently missed the other four.
 * @param {object} realm - Contextified realm whose guard should answer.
 * @param {Function} fn - The function to stringify.
 * @returns {string} `String(fn)` as that realm's own guard renders it.
 */
function sourceInRealm (realm, fn) {
  Object.defineProperty(realm, '__probeFn', {
    value: fn, writable: true, enumerable: false, configurable: true
  });
  try { return runInContext('String(__probeFn)', realm); } finally {
    delete realm.__probeFn;
  }
}

// ---------------------------------------------------------------------------
// The fake realm.
//
// Deliberately a browser-SHAPED object graph, not a mock of the injector: every
// class below mirrors where the real API keeps its members (methods on the
// prototype, accessors on the prototype, empty instances), because the items
// under test are exactly about that placement. A stub that put everything on
// the instance would make the wrong implementation pass.
// ---------------------------------------------------------------------------
function buildRealm (origin) {
  const captured = {
    workers: [], blobs: [], matchMediaCalls: [], toBlobCalls: [],
    offscreenExports: [], dataUrlCalls: [], mediaLists: [], swRegistrations: [],
    // BUG-14: every object URL this realm handed out, every revocation, and
    // every attempt to construct a worker from an already-revoked URL - a
    // revoked blob URL cannot be fetched again, so the last list has to stay
    // empty.
    urls: [], urlRevocations: [], revokedUrls: [], revokedFetches: [],
    // BUG-17: the bitmaps this realm produced and the ones a transfer consumed.
    imageBitmaps: [], transferredBitmaps: [], failTransferToBitmap: false,
    // BUG-35: configurable native-shaped inputs for the memory/storage tests.
    memoryResult: {
      bytes: 12345,
      breakdown: [
        { bytes: 10000, attribution: [{ url: 'https://ws-a.test/', scope: 'Window' }], name: 'Window' },
        { bytes: 2345, attribution: [], name: 'Other' }
      ],
      callable: true
    },
    storageState: { quota: 0, usage: 0, usageDetails: null },
    // BUG-29: native codec answers the tests can steer so the canonical
    // decision is observable in both call orders.
    mediaNative: {
      canPlay: function (_type?: any) { return 'probably'; },
      mse: function (_type?: any) { return true; },
      recorder: function (_type?: any) { return true; }
    }
  };

  // --- Navigator -----------------------------------------------------------
  function Navigator () {}

  // --- Geolocation ---------------------------------------------------------
  // SHAPE-04: the real interfaces keep every field (and toJSON) on the
  // prototype and report `[]` from getOwnPropertyNames, so the stubs do too -
  // otherwise the copy an accessor leak hides behind would not be modelled.
  function GeolocationCoordinates (latitude, longitude, accuracy) {
    Object.defineProperty(this, '__fix', {
      value: { latitude: latitude, longitude: longitude, accuracy: accuracy },
      writable: true, configurable: true
    });
  }
  Object.defineProperties(GeolocationCoordinates.prototype, {
    latitude: { get: function () { return this.__fix.latitude; }, enumerable: true, configurable: true },
    longitude: { get: function () { return this.__fix.longitude; }, enumerable: true, configurable: true },
    accuracy: { get: function () { return this.__fix.accuracy; }, enumerable: true, configurable: true },
    altitude: { get: function () { return null; }, enumerable: true, configurable: true },
    altitudeAccuracy: { get: function () { return null; }, enumerable: true, configurable: true },
    heading: { get: function () { return null; }, enumerable: true, configurable: true },
    speed: { get: function () { return null; }, enumerable: true, configurable: true }
  });
  GeolocationCoordinates.prototype.toJSON = function () {
    return {
      accuracy: this.accuracy,
      altitude: this.altitude,
      altitudeAccuracy: this.altitudeAccuracy,
      heading: this.heading,
      latitude: this.latitude,
      longitude: this.longitude,
      speed: this.speed
    };
  };
  function GeolocationPosition (coords, timestamp) {
    Object.defineProperty(this, '__position', {
      value: { coords: coords, timestamp: timestamp }, writable: true, configurable: true
    });
  }
  Object.defineProperties(GeolocationPosition.prototype, {
    coords: { get: function () { return this.__position.coords; }, enumerable: true, configurable: true },
    timestamp: { get: function () { return this.__position.timestamp; }, enumerable: true, configurable: true }
  });
  GeolocationPosition.prototype.toJSON = function () {
    return { coords: this.coords.toJSON(), timestamp: this.timestamp };
  };
  function Geolocation () {}
  Geolocation.prototype.getCurrentPosition = function (success, _error, _options) {
    if (typeof success === 'function') {
      success(new GeolocationPosition(new GeolocationCoordinates(51.5, -0.12, 20), 1700000000000));
    }
    return undefined;
  };
  Geolocation.prototype.watchPosition = function (_success, _error, _options) {
    return 1;
  };

  // --- Keyboard ------------------------------------------------------------
  function Keyboard () {}
  Keyboard.prototype.getLayoutMap = function () {
    return Promise.resolve(new Map([['KeyQ', 'q'], ['KeyW', 'w']]));
  };

  // --- MediaCapabilities ---------------------------------------------------
  function MediaCapabilities () {}
  MediaCapabilities.prototype.decodingInfo = function (_configuration) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    return Promise.resolve({ supported: true, smooth: true, powerEfficient: true });
  };

  // --- DeprecatedStorageQuota ---------------------------------------------
  function DeprecatedStorageQuota () {}
  DeprecatedStorageQuota.prototype.queryUsageAndQuota = function (success, _error) {
    if (typeof success === 'function') success(0, 0);
  };

  // --- Performance ---------------------------------------------------------
  function Performance () {}
  Performance.prototype.getEntriesByType = function () { return []; };
  Performance.prototype.measureUserAgentSpecificMemory = function () {
    return Promise.resolve(JSON.parse(JSON.stringify(captured.memoryResult)));
  };
  // SHAPE-04: `performance.memory` returns a MemoryInfo whose three readings are
  // PROTOTYPE getters and whose own-property list is empty - that placement is
  // the whole point of the assertion, so the stub mirrors it exactly.
  function MemoryInfo () {}
  Object.defineProperties(MemoryInfo.prototype, {
    jsHeapSizeLimit: { get: () => 2172649472, enumerable: true, configurable: true },
    totalJSHeapSize: { get: () => 40000000, enumerable: true, configurable: true },
    usedJSHeapSize: { get: () => 25000000, enumerable: true, configurable: true }
  });
  const memoryInfo = new MemoryInfo();
  Object.defineProperty(Performance.prototype, 'memory', {
    get: () => memoryInfo, enumerable: true, configurable: true
  });
  const performance = new Performance();

  // --- SpeechSynthesis -----------------------------------------------------
  function SpeechSynthesis () {}
  SpeechSynthesis.prototype.getVoices = function () {
    return [
      { name: 'Microsoft David - English (United States)', lang: 'en-US', default: true },
      { name: 'Microsoft Zira - English (United States)', lang: 'en-US', default: false },
      { name: 'Samantha', lang: 'en-US', default: false },
      { name: 'Google US English', lang: 'en-US', default: false }
    ];
  };
  const speechSynthesis = new SpeechSynthesis();

  // --- WebRTC --------------------------------------------------------------
  function RTCIceCandidate (init) { Object.assign(this, init || {}); }
  function RTCSessionDescription (init) { Object.assign(this, init || {}); }
  function RTCPeerConnectionIceEvent (type, init) {
    // `type`/`bubbles` come from Event.prototype in a browser; keeping them as
    // non-enumerable own fields here mirrors that, so `Object.keys(event)` is
    // [] natively and the masked-candidate check is meaningful.
    Object.defineProperty(this, 'type', { value: type, configurable: true });
    Object.defineProperty(this, 'bubbles', { value: false, configurable: true });
    Object.defineProperty(this, '__candidate', {
      value: (init && init.candidate) || null, writable: true, configurable: true
    });
  }
  // The real event exposes `candidate` as an accessor on the PROTOTYPE, which
  // is what the BUG-07 fix has to keep (an own data property would list the
  // field and name the extension).
  Object.defineProperty(RTCPeerConnectionIceEvent.prototype, 'candidate', {
    get: function () { return this.__candidate; },
    enumerable: true,
    configurable: true
  });

  // PROP-02: the two listener shims live on EventTarget.prototype in a browser,
  // not on RTCPeerConnection.prototype, so the realm needs the real hierarchy or
  // the patch has nowhere to install and the registry entry can never be proved.
  // EventTarget carries the listener store for every target, as it does natively.
  function EventTarget () {}
  EventTarget.prototype.addEventListener = function (type, listener) {
    if (!this.__listeners) this.__listeners = [];
    this.__listeners.push([type, listener]);
  };
  EventTarget.prototype.removeEventListener = function (type, listener) {
    if (!this.__listeners) return;
    this.__listeners = this.__listeners.filter((p) => p[0] !== type || p[1] !== listener);
  };
  EventTarget.prototype.dispatchEvent = function (event) {
    if (!event || typeof event !== 'object') return true;
    event.target = this;
    event.currentTarget = this;
    const type = String(event.type || '');
    (this.__listeners || []).slice()
      .filter((pair) => pair[0] === type)
      .forEach((pair) => {
        const listener = pair[1];
        if (typeof listener === 'function') listener.call(this, event);
        else if (listener && typeof listener.handleEvent === 'function') {
          listener.handleEvent.call(listener, event);
        }
      });
    const handler = this['on' + type];
    if (typeof handler === 'function') handler.call(this, event);
    return true;
  };

  function RTCPeerConnection (configuration?, constraints?) {
    this.configuration = configuration;
    this.constraints = constraints;
    this.__listeners = [];
    this.__onicecandidate = null;
  }
  RTCPeerConnection.prototype = Object.create(EventTarget.prototype);
  Object.defineProperty(RTCPeerConnection.prototype, 'constructor', {
    value: RTCPeerConnection, writable: true, enumerable: false, configurable: true
  });
  RTCPeerConnection.prototype.setLocalDescription = function (_description) {
    return Promise.resolve();
  };
  RTCPeerConnection.prototype.addIceCandidate = function (_candidate) {
    return Promise.resolve();
  };
  RTCPeerConnection.prototype.getStats = function () { return Promise.resolve(new Map()); };
  // BUG-33: a native constructor keeps its one static through the wrapper.
  RTCPeerConnection.generateCertificate = function (keyGenAlgorithm) {
    return Promise.resolve({ __algorithm: keyGenAlgorithm });
  };
  // Native `onicecandidate` is an accessor pair on the prototype with a null
  // default, exactly like the real IDL attribute.
  Object.defineProperty(RTCPeerConnection.prototype, 'onicecandidate', {
    get: function () { return this.__onicecandidate; },
    set: function (handler) { this.__onicecandidate = typeof handler === 'function' ? handler : null; },
    enumerable: true,
    configurable: true
  });

  const navigator = Object.create(Navigator.prototype);
  defineNav(Navigator.prototype, 'hardwareConcurrency', () => 8);
  defineNav(Navigator.prototype, 'deviceMemory', () => 8);
  defineNav(Navigator.prototype, 'platform', () => 'Win32');
  defineNav(Navigator.prototype, 'userAgent', () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0');
  defineNav(Navigator.prototype, 'appVersion', () => '5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0');
  defineNav(Navigator.prototype, 'language', () => 'en-US');
  defineNav(Navigator.prototype, 'languages', () => ['en-US', 'en']);
  defineNav(Navigator.prototype, 'webdriver', () => false);
  defineNav(Navigator.prototype, 'maxTouchPoints', () => 0);
  defineNav(Navigator.prototype, 'plugins', () => []);
  defineNav(Navigator.prototype, 'mimeTypes', () => []);
  defineNav(Navigator.prototype, 'geolocation', () => new Geolocation());
  defineNav(Navigator.prototype, 'keyboard', () => new Keyboard());
  defineNav(Navigator.prototype, 'mediaCapabilities', () => new MediaCapabilities());
  defineNav(Navigator.prototype, 'webkitTemporaryStorage', () => new DeprecatedStorageQuota());
  // IMP-81: a real `navigator.serviceWorker` is one ServiceWorkerContainer whose
  // members live on the prototype and whose own-property list is empty.
  defineNav(Navigator.prototype, 'serviceWorker', () => serviceWorker);
  // SHAPE-04: MediaDeviceInfo keeps its four fields on the prototype, so the
  // masked copies must answer through the same placement. The backing store is a
  // WeakMap (a real implementation keeps internal slots), so the instance owns
  // no property either.
  const deviceInfoSlots = new WeakMap();
  function MediaDeviceInfo (init) { deviceInfoSlots.set(this, init); }
  Object.defineProperties(MediaDeviceInfo.prototype, {
    deviceId: { get: function () { return deviceInfoSlots.get(this).deviceId; }, enumerable: true, configurable: true },
    groupId: { get: function () { return deviceInfoSlots.get(this).groupId; }, enumerable: true, configurable: true },
    kind: { get: function () { return deviceInfoSlots.get(this).kind; }, enumerable: true, configurable: true },
    label: { get: function () { return deviceInfoSlots.get(this).label; }, enumerable: true, configurable: true },
    toJSON: {
      value: function toJSON () {
        return {
          deviceId: this.deviceId, groupId: this.groupId,
          kind: this.kind, label: this.label
        };
      },
      writable: true, enumerable: false, configurable: true
    }
  });
  const mediaDeviceList = () => [
    new MediaDeviceInfo({ deviceId: 'real-mic-id', groupId: 'real-group', kind: 'audioinput', label: 'Real Mic' }),
    new MediaDeviceInfo({ deviceId: 'real-cam-id', groupId: 'real-group', kind: 'videoinput', label: 'Real Cam' })
  ];
  // A real `navigator.mediaDevices` is one MediaDevices instance whose methods
  // live on the prototype and whose identity is stable across reads - both
  // matter here, because the hook patches THAT prototype.
  function MediaDevices () {}
  MediaDevices.prototype.enumerateDevices = () => Promise.resolve(mediaDeviceList());
  const mediaDevices = new MediaDevices();
  defineNav(Navigator.prototype, 'mediaDevices', () => mediaDevices);
  // BUG-25: a live track reports its label through a prototype getter and its
  // ids through getSettings()/getCapabilities(); all three must be masked.
  const trackSlots = new WeakMap();
  function MediaStreamTrack (kind, deviceId, groupId, label) {
    trackSlots.set(this, {
      kind: kind, id: 'track-' + deviceId, label: label || ('Real ' + kind + ' device'),
      deviceId: deviceId, groupId: groupId
    });
  }
  Object.defineProperties(MediaStreamTrack.prototype, {
    kind: { get: function () { return trackSlots.get(this).kind; }, enumerable: true, configurable: true },
    id: { get: function () { return trackSlots.get(this).id; }, enumerable: true, configurable: true },
    label: { get: function () { return trackSlots.get(this).label; }, enumerable: true, configurable: true }
  });
  MediaStreamTrack.prototype.getSettings = function () {
    const slot = trackSlots.get(this);
    return { deviceId: slot.deviceId, groupId: slot.groupId };
  };
  MediaStreamTrack.prototype.getCapabilities = function () {
    const slot = trackSlots.get(this);
    return { deviceId: slot.deviceId, groupId: slot.groupId, echoCancellation: true };
  };
  function StorageManager () {}
  StorageManager.prototype.estimate = function () {
    const state = captured.storageState;
    const out: any = { quota: state.quota, usage: state.usage };
    if (state.usageDetails) out.usageDetails = Object.assign({}, state.usageDetails);
    return Promise.resolve(out);
  };
  const storageManager = new StorageManager();
  defineNav(Navigator.prototype, 'storage', () => storageManager);
  defineNav(Navigator.prototype, 'permissions', () => ({ query: () => Promise.resolve({ state: 'prompt' }) }));
  // BUG-37: a real NetworkInformation keeps its readings as prototype getters
  // and the instance owns nothing.
  function NetworkInformation () {}
  Object.defineProperties(NetworkInformation.prototype, {
    effectiveType: { get: () => '4g', enumerable: true, configurable: true },
    downlink: { get: () => 10, enumerable: true, configurable: true },
    rtt: { get: () => 50, enumerable: true, configurable: true }
  });
  const connectionInfo = new NetworkInformation();
  defineNav(Navigator.prototype, 'connection', () => connectionInfo);
  // IMP-54: getGamepads has to exist for the MAIN-world patch to be installed at
  // all, and the stub answers with a slot count taken from the RECEIVER, so a
  // patch that forwards with `navigator` instead of `this` is observable.
  Navigator.prototype.getGamepads = function () {
    const slots = this && typeof this.__gamepadSlots === 'number' ? this.__gamepadSlots : 4;
    const out = [];
    for (let i = 0; i < slots; i++) out.push(null);
    return out;
  };

  // --- BatteryManager ------------------------------------------------------
  // IMP-03: the battery proxy can only be as honest as the object it wraps. The
  // real interface keeps all four readings behind PROTOTYPE accessors backed by
  // internal slots, so a get trap that forwards with `this` = the Proxy throws
  // `TypeError: Illegal invocation` - the exact break the assertion below pins.
  // The brand check is the slot lookup a real implementation performs, and the
  // instance owns no property, so `getOwnPropertyNames` stays empty natively.
  const batterySlots = new WeakMap();
  const batterySlot = (self) => {
    const slot = batterySlots.get(self);
    if (!slot) throw new TypeError('Illegal invocation');
    return slot;
  };
  function BatteryManager (charging) {
    batterySlots.set(this, { charging: charging === true, level: 0.62, handlers: {} });
  }
  // EventTarget.prototype carries the listener members in a browser, so the
  // prototype chain - not the instance - is where `addEventListener` lives.
  BatteryManager.prototype = Object.create(EventTarget.prototype);
  Object.defineProperty(BatteryManager.prototype, 'constructor', {
    value: BatteryManager, writable: true, enumerable: false, configurable: true
  });
  Object.defineProperties(BatteryManager.prototype, {
    charging: {
      get: function () { return batterySlot(this).charging; },
      enumerable: true, configurable: true
    },
    chargingTime: {
      get: function () {
        return batterySlot(this).charging ? 0 : Infinity;
      },
      enumerable: true, configurable: true
    },
    dischargingTime: {
      get: function () {
        return batterySlot(this).charging ? Infinity : 21600;
      },
      enumerable: true, configurable: true
    },
    level: {
      get: function () { return batterySlot(this).level; },
      enumerable: true, configurable: true
    }
  });
  ['chargingchange', 'chargingtimechange', 'dischargingtimechange', 'levelchange'].forEach((type) => {
    Object.defineProperty(BatteryManager.prototype, 'on' + type, {
      get: function () { return batterySlot(this).handlers[type] || null; },
      set: function (handler) {
        batterySlot(this).handlers[type] = typeof handler === 'function' ? handler : null;
      },
      enumerable: true, configurable: true
    });
  });
  const batteryManager = new BatteryManager(true);
  // `getBattery` is a WebIDL OPERATION, not an accessor: the prototype owns a
  // writable, enumerable, configurable METHOD. Declaring it as a getter that
  // returns the promise made `navigator.getBattery` a Promise, so the injector
  // captured a non-callable and its wrapper threw on the first read.
  Object.defineProperty(Navigator.prototype, 'getBattery', {
    value: function () { return Promise.resolve(batteryManager); },
    writable: true, enumerable: true, configurable: true
  });

  // --- WebGPU --------------------------------------------------------------
  // IMP-17: the masked adapter info is judged against the REAL interface, so
  // the stub keeps the native placement: four PROTOTYPE getters on
  // GPUAdapterInfo, an `info` accessor on GPUAdapter.prototype, and instances
  // that own nothing. A stub that returned a literal would make the shim's own
  // wrong shape look right.
  function GPUAdapterInfo () {}
  Object.defineProperties(GPUAdapterInfo.prototype, {
    vendor: { get: () => 'real-vendor', enumerable: true, configurable: true },
    architecture: { get: () => 'real-architecture', enumerable: true, configurable: true },
    device: { get: () => 'real-device', enumerable: true, configurable: true },
    description: { get: () => 'real-description', enumerable: true, configurable: true },
    isFallbackAdapter: { get: () => true, enumerable: true, configurable: true },
    subgroupMinSize: { get: () => 8, enumerable: true, configurable: true },
    subgroupMaxSize: { get: () => 256, enumerable: true, configurable: true },
    subgroupMatrixConfigs: { get: () => [{ componentType: 'f32' }], enumerable: true, configurable: true }
  });
  const adapterInfo = new GPUAdapterInfo();
  function GPUAdapter () {}
  Object.defineProperty(GPUAdapter.prototype, 'info', {
    get: () => adapterInfo, enumerable: true, configurable: true
  });
  function GPU () {}
  // BUG-06: a fresh adapter per call, exactly like the native method - the
  // `[SameObject]` contract is about `info` per ADAPTER, so a stub that reused
  // one adapter object could not tell a per-adapter cache from a global one.
  GPU.prototype.requestAdapter = function () { return Promise.resolve(new GPUAdapter()); };
  const gpu = new GPU();
  defineNav(Navigator.prototype, 'gpu', () => gpu);

  // --- Screen --------------------------------------------------------------
  function Screen () {}
  const screen = Object.create(Screen.prototype);
  Object.defineProperty(Screen.prototype, 'width', {
    get: () => 1920, enumerable: true, configurable: true
  });
  Object.defineProperty(Screen.prototype, 'height', {
    get: () => 1080, enumerable: true, configurable: true
  });

  // --- Document ------------------------------------------------------------
  function Document () {}
  Object.defineProperty(Document.prototype, 'hidden', {
    get: function () { return false; }, enumerable: true, configurable: true
  });
  Object.defineProperty(Document.prototype, 'visibilityState', {
    get: function () { return 'visible'; }, enumerable: true, configurable: true
  });
  const document = new Document();
  document.baseURI = 'https://ws-a.test/page';
  // --- FontFaceSet ----------------------------------------------------------
  // BUG-24 / FEAT-01: document.fonts has to be a real iterable set whose
  // iterator has its own prototype, so the injector's snapshot wrapper is
  // exercised for...of / spread / Array.from.
  function FontFaceSet (faces) { this.__faces = faces; }
  Object.defineProperty(FontFaceSet.prototype, 'size', {
    get: function () { return this.__faces.length; },
    enumerable: true, configurable: true
  });
  FontFaceSet.prototype.check = function (_font, _text) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    // A real engine resolves the generic fallback in a stack; the mask rule is
    // the injector's, so the native stub always reports available.
    return true;
  };
  function FontFaceSetIterator (faces) {
    this.__faces = faces;
    this.__index = 0;
  }
  FontFaceSetIterator.prototype.next = function () {
    if (!(this instanceof FontFaceSetIterator) || !this.__faces) {
      throw new TypeError('Illegal invocation');
    }
    if (this.__index >= this.__faces.length) return { value: undefined, done: true };
    return { value: this.__faces[this.__index++], done: false };
  };
  FontFaceSetIterator.prototype[Symbol.iterator] = function () { return this; };
  FontFaceSet.prototype[Symbol.iterator] = function () {
    return new FontFaceSetIterator(this.__faces);
  };
  const fontFaces = [
    { family: 'Arial' },
    { family: 'Segoe UI' },
    { family: 'Missing Sans' },
    { family: 'Georgia' },
    { family: 'Consolas' }
  ];
  const fontSet = new FontFaceSet(fontFaces);
  Object.defineProperty(Document.prototype, 'fonts', {
    get: function () { return fontSet; },
    enumerable: true, configurable: true
  });

  // --- Audio ---------------------------------------------------------------
  function AudioBuffer (channels) { this.__channels = channels; }
  AudioBuffer.prototype.numberOfChannels = function () { return this.__channels.length; };
  AudioBuffer.prototype.length = 0;
  AudioBuffer.prototype.getChannelData = function (channel) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    const ch = Number(channel) >>> 0;
    if (ch >= this.__channels.length) {
      const err = new Error('channel index exceeds number of channels');
      err.name = 'IndexSizeError';
      throw err;
    }
    return this.__channels[ch];
  };
  const isFloat32View = (value) => {
    try {
      return Object.prototype.toString.call(value) === '[object Float32Array]';
    } catch (_) { return false; }
  };
  AudioBuffer.prototype.copyFromChannel = function (destination, channelNumber, startInChannel) {
    if (arguments.length < 2) throw new TypeError('2 arguments required');
    if (!isFloat32View(destination)) throw new TypeError('parameter 1 is not of type Float32Array');
    const ch = Number(channelNumber) >>> 0;
    if (ch >= this.__channels.length) {
      const err = new Error('channelNumber is outside the range');
      err.name = 'IndexSizeError';
      throw err;
    }
    const start = startInChannel === undefined ? 0 : (Number(startInChannel) >>> 0);
    const source = this.__channels[ch];
    const count = Math.max(0, Math.min(destination.length, source.length - start));
    for (let i = 0; i < count; i++) destination[i] = source[start + i];
  };
  AudioBuffer.prototype.copyToChannel = function (source, channelNumber, startInChannel) {
    if (arguments.length < 2) throw new TypeError('2 arguments required');
    if (!isFloat32View(source)) throw new TypeError('parameter 1 is not of type Float32Array');
    const ch = Number(channelNumber) >>> 0;
    if (ch >= this.__channels.length) {
      const err = new Error('channelNumber is outside the range');
      err.name = 'IndexSizeError';
      throw err;
    }
    const start = startInChannel === undefined ? 0 : (Number(startInChannel) >>> 0);
    const destination = this.__channels[ch];
    if (start >= destination.length) return;
    const count = Math.min(source.length, destination.length - start);
    for (let i = 0; i < count; i++) destination[start + i] = source[i];
  };
  AudioBuffer.prototype.numberOfChannels = function () { return this.__channels.length; };
  function AudioContext () {}
  AudioContext.prototype.createBuffer = function (channels, length) {
    const list = [];
    for (let i = 0; i < channels; i++) list.push(new Float32Array(length));
    return new AudioBuffer(list);
  };
  AudioContext.prototype.close = function () { return Promise.resolve(); };
  function AnalyserNode () {}
  AnalyserNode.prototype.getFloatFrequencyData = function (array) { array.fill(0.001); };
  AnalyserNode.prototype.getByteFrequencyData = function (array) { array.fill(128); };
  AnalyserNode.prototype.getFloatTimeDomainData = function (array) {
    for (let i = 0; i < array.length; i++) array[i] = (i % 3) * 0.25;
  };
  AnalyserNode.prototype.getByteTimeDomainData = function (array) {
    for (let i = 0; i < array.length; i++) array[i] = 120 + (i % 3) * 8;
  };
  // IMP-37: the analyser stub fills a small value rather than a large negative
  // one, so the per-sample noise is READABLE in float32 instead of being rounded
  // away (0.001 has an ulp of ~1e-10, -30 has an ulp of ~2e-6).

  // --- Canvas / WebGL ------------------------------------------------------
  // PROP-03/04 put the export paths under test, so the canvas has to be a real
  // pixel buffer the encoder reads at CALL time: `toDataURL`/`toBlob` copy
  // whatever the backing store holds when they are invoked, exactly like the
  // browser's. A canvas whose bytes differ therefore means an export that saw
  // pixels a hook wrote - and `digestBytes` stands in for the PNG encoder, so two
  // exports agree iff they encoded the same pixels.
  function CanvasRenderingContext2D (canvas) {
    this.canvas = canvas || null;
    this.font = '10px sans-serif';
  }
  // IMP-40: measureText has to be observable for the masked-family path, and the
  // stub answers a different width for the substitute, so a call that forgot to
  // restore `ctx.font` - or never substituted - is visible.
  CanvasRenderingContext2D.prototype.measureText = function (_text) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    const substituted = String(this.font).indexOf('monospace') !== -1;
    return { width: substituted ? 10 : 20 };
  };
  CanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h) {
    const data = new Uint8ClampedArray(w * h * 4);
    if (this.canvas) data.set(this.canvas.__pixels.subarray(0, data.length));
    return { data: data, width: w, height: h };
  };
  CanvasRenderingContext2D.prototype.createImageData = function (w, h) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  };
  CanvasRenderingContext2D.prototype.putImageData = function (image) {
    if (!this.canvas) return;
    this.canvas.__pixels.set(image.data.subarray(0, this.canvas.__pixels.length));
  };
  CanvasRenderingContext2D.prototype.drawImage = function (source) {
    if (!this.canvas || !source || !source.__pixels) return;
    this.canvas.__pixels.set(source.__pixels.subarray(0, this.canvas.__pixels.length));
  };
  CanvasRenderingContext2D.prototype.fillText = function (text, x) {
    if (!this.canvas) return;
    const seedByte = String(text).length + Number(x || 0);
    const pixels = this.canvas.__pixels;
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37 + seedByte * 11) & 0xff;
  };
  CanvasRenderingContext2D.prototype.fillRect = function () {
    if (this.canvas) this.canvas.__pixels.fill(64);
  };
  function HTMLCanvasElement (width?, height?) {
    this.__w = width === undefined ? 300 : width;
    this.__h = height === undefined ? 150 : height;
    this.__pixels = new Uint8ClampedArray(Math.max(0, this.__w * this.__h * 4));
    this.__context = null;
    this.__gl = null;
  }
  // width/height are IDL attributes on the prototype in a browser and writing one
  // resizes the backing store - which is what `scratch.width = source.width`
  // does in the export path.
  Object.defineProperties(HTMLCanvasElement.prototype, {
    width: {
      get () { return this.__w; },
      set (value) {
        this.__w = Number(value) || 0;
        this.__pixels = new Uint8ClampedArray(Math.max(0, this.__w * this.__h * 4));
      },
      enumerable: true, configurable: true
    },
    height: {
      get () { return this.__h; },
      set (value) {
        this.__h = Number(value) || 0;
        this.__pixels = new Uint8ClampedArray(Math.max(0, this.__w * this.__h * 4));
      },
      enumerable: true, configurable: true
    }
  });
  HTMLCanvasElement.prototype.getContext = function (kind) {
    // A canvas holds ONE context type: asking for '2d' on a canvas that already
    // answers a WebGL context returns null, exactly like Chromium. PROP-03 exists
    // because the export hook read that null as "nothing to noise".
    if (kind === 'webgl' || kind === 'webgl2' || kind === 'experimental-webgl') {
      // BUG-20: a canvas already locked to 2d cannot later acquire WebGL.
      if (this.__context) return null;
      if (!this.__gl) this.__gl = new WebGLStub(this);
      return this.__gl;
    }
    if (this.__gl) return null;
    if (!this.__context) this.__context = new CanvasRenderingContext2D(this);
    return this.__context;
  };
  // A WebGL drawing buffer cannot be read through getImageData; the only way its
  // pixels become exportable is `drawImage`, which is exactly the path the
  // scratch canvas uses. The stub keeps the "drawing buffer" in the same pixel
  // store and paints it through drawImage, so an export that skips the scratch
  // hands the encoder THESE bytes - the pristine frame.
  function WebGLStub (canvas) {
    this.canvas = canvas;
  }
  WebGLStub.prototype.renderProbe = function (seedByte) {
    const pixels = this.canvas.__pixels;
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 29 + seedByte * 13) & 0xff;
  };
  // IMP-36 / IMP-41 / IMP-92: the three calls the MAIN-world WebGL patch
  // replaces. Without them `patchWebGL` returns early and the noise table, the
  // per-context extension cache and the jitter key are only ever read as source.
  WebGLStub.prototype.getParameter = function (p) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    if (p === 0x9245) return 'WebKit';
    if (p === 0x9246) return 'WebKit WebGL';
    if (p === 0x0D3A) return new Int32Array([4096, 4096]);
    // A float-valued enum whose REAL answer changes between calls: a jitter
    // cache keyed on the parameter alone answers the second read with the
    // first read's number, which is the IMP-92 tell.
    if (p === 0x2000) return this.__drifting === undefined ? 1.5 : this.__drifting;
    return 16384;
  };
  WebGLStub.prototype.getSupportedExtensions = function () {
    return HOST_WEBGL_EXTENSIONS.slice();
  };
  WebGLStub.prototype.getExtension = function (name) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    if (typeof name === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    const text = String(name);
    const found = HOST_WEBGL_EXTENSIONS.find((entry) => entry.toUpperCase() === text.toUpperCase());
    return found ? { name: found } : null;
  };
  WebGLStub.prototype.getShaderPrecisionFormat = function (_shaderType, _precisionType) {
    if (arguments.length < 2) throw new TypeError('2 arguments required');
    return { rangeMin: 127, rangeMax: 127, precision: 23 };
  };
  WebGLStub.prototype.readPixels = function (x, y, w, h, format, type, pixels) {
    const covered = Math.min(pixels.length, Math.max(0, (w | 0) * (h | 0) * 4));
    for (let i = 0; i < covered; i++) pixels[i] = 0x80;
  };
  // The injector patches `WebGLRenderingContext.prototype`, so the stub has to be
  // reachable under that name with the same prototype object the canvas hands out.
  function WebGLRenderingContext () {}
  WebGLRenderingContext.prototype = WebGLStub.prototype;
  WebGLStub.prototype.constructor = WebGLRenderingContext;
  HTMLCanvasElement.prototype.toDataURL = function (type) {
    const digest = digestBytes(this.__pixels);
    captured.dataUrlCalls.push({ type: type, digest: digest });
    return 'data:' + (type || 'image/png') + ';base64,' + digest.toString(16);
  };
  // GAP-30: the third argument has to be observable, so the stub records the
  // argument list it was actually called with. The native signature is
  // `toBlob(callback, optional type, optional quality)` and reports length 1.
  // PROP-04 needs the native ASYNC contract too: the callback fires after the
  // call returns, so a shim that noised the live store and restored it from the
  // callback overwrote whatever the page drew in between.
  HTMLCanvasElement.prototype.toBlob = function (callback) {
    const digest = digestBytes(this.__pixels);
    captured.toBlobCalls.push({
      argCount: arguments.length,
      type: arguments[1],
      quality: arguments[2],
      digest: digest
    });
    if (typeof callback === 'function') {
      const blob = { type: arguments[1] || 'image/png', __digest: digest };
      queueMicrotask(function () { callback(blob); });
    }
  };
  Document.prototype.createElement = function (tag) {
    return String(tag).toLowerCase() === 'canvas' ? new HTMLCanvasElement() : {};
  };

  // --- OffscreenCanvas -----------------------------------------------------
  // GAP-29: the offscreen exporter needs a real pixel buffer, not a stub that
  // returns a constant. `convertToBlob` copies the backing store at CALL time -
  // exactly when the browser's encoder reads it - so an export whose bytes
  // differ can only be an export that saw pixels the hook wrote.
  function OffscreenCanvasRenderingContext2D (canvas) {
    this.canvas = canvas;
  }
  OffscreenCanvasRenderingContext2D.prototype.fillText = function (text, x) {
    // A glyph-shaped ramp rather than a flat fill: real text rasterisation is
    // what the leak exposed, and a varying buffer makes noise visible.
    const seedByte = String(text).length + Number(x || 0);
    const pixels = this.canvas.__pixels;
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37 + seedByte * 11) & 0xff;
  };
  OffscreenCanvasRenderingContext2D.prototype.fillRect = function () {
    this.canvas.__pixels.fill(64);
  };
  OffscreenCanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h) {
    const data = new Uint8ClampedArray(w * h * 4);
    data.set(this.canvas.__pixels.subarray(0, data.length));
    return { data: data, width: w, height: h };
  };
  OffscreenCanvasRenderingContext2D.prototype.createImageData = function (w, h) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  };
  OffscreenCanvasRenderingContext2D.prototype.putImageData = function (image) {
    this.canvas.__pixels.set(image.data.subarray(0, this.canvas.__pixels.length));
  };
  function OffscreenCanvas (width, height) {
    this.width = width;
    this.height = height;
    this.__pixels = new Uint8ClampedArray(Math.max(0, width * height * 4));
    this.__context = null;
  }
  // PROP-03: an offscreen canvas can hold a WebGL context too, and then it has no
  // 2d context at all - the case `convertToBlob` used to export untouched.
  OffscreenCanvasRenderingContext2D.prototype.drawImage = function (source) {
    if (!source || !source.__pixels) return;
    this.canvas.__pixels.set(source.__pixels.subarray(0, this.canvas.__pixels.length));
  };
  OffscreenCanvas.prototype.getContext = function (kind) {
    if (kind === 'webgl' || kind === 'webgl2' || kind === 'experimental-webgl') {
      if (this.__context) return null;
      if (!this.__gl) this.__gl = new WebGLStub(this);
      return this.__gl;
    }
    if (kind !== '2d' || this.__gl) return null;
    if (!this.__context) this.__context = new OffscreenCanvasRenderingContext2D(this);
    return this.__context;
  };
  // BUG-20: `transferToImageBitmap` is an OffscreenCanvas method, not a 2d
  // context method. It is fallible after the pixels have been committed, so a
  // test can make it fail and check the caller still gets a usable bitmap.
  OffscreenCanvas.prototype.transferToImageBitmap = function () {
    if (captured.failTransferToBitmap) throw new Error('the commit failed');
    const out = new ImageBitmap('committed');
    out.__pixels = new Uint8ClampedArray(this.__pixels);
    captured.imageBitmaps.push(out);
    return out;
  };
  // BUG-17 / BUG-20: a bitmap can be consumed by transferFromImageBitmap - a
  // second use throws InvalidStateError - while drawImage copies pixels out of
  // it and leaves it open. Keeping both methods on the canvas makes the
  // difference between the broken and fixed createImageBitmap paths observable.
  OffscreenCanvas.prototype.transferFromImageBitmap = function (bitmap) {
    if (!bitmap || bitmap.__consumed) {
      throw new Error('InvalidStateError: the ImageBitmap is closed');
    }
    bitmap.__consumed = true;
    captured.transferredBitmaps.push(bitmap);
    if (bitmap.__pixels) {
      this.__pixels.set(bitmap.__pixels.subarray(0, this.__pixels.length));
    }
  };
  OffscreenCanvas.prototype.convertToBlob = function (options) {
    captured.offscreenExports.push({
      type: options && options.type,
      quality: options && options.quality
    });
    return Promise.resolve({
      type: (options && options.type) || 'image/png',
      __bytes: Array.prototype.slice.call(this.__pixels)
    });
  };
  // BUG-17: a canvas-originated `createImageBitmap` is the one source the canvas
  // hook re-encodes, and the fallback has to produce a bitmap the page can still
  // draw. The stub carries the two facts the bug turns on: a transfer consumes
  // the bitmap, and `createImageBitmap` can always produce a fresh one.
  function ImageBitmap (tag) {
    this.width = 32;
    this.height = 32;
    this.__tag = tag;
    this.__consumed = false;
    this.__pixels = new Uint8ClampedArray(0);
  }
  ImageBitmap.prototype.close = function () { this.__consumed = true; };
  function createImageBitmap (source) {
    // BUG-17: a closed bitmap is not a valid source - a fallback that re-decoded
    // the bitmap it just consumed must reject here, exactly as the browser does.
    if (source && source.__consumed === true) {
      return Promise.reject(new Error('InvalidStateError: the ImageBitmap is closed'));
    }
    const bitmap = new ImageBitmap('bitmap-' + (captured.imageBitmaps.length + 1));
    if (source && source.__pixels) {
      bitmap.width = source.width || source.__w || 32;
      bitmap.height = source.height || source.__h || 32;
      bitmap.__pixels = new Uint8ClampedArray(source.__pixels);
    }
    captured.imageBitmaps.push(bitmap);
    return Promise.resolve(bitmap);
  }
  function HTMLMediaElement () {}
  HTMLMediaElement.prototype.canPlayType = function (type) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    return captured.mediaNative.canPlay(type);
  };
  function MediaSource () {}
  MediaSource.isTypeSupported = function (type) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    return captured.mediaNative.mse(type);
  };
  function MediaRecorder () {}
  MediaRecorder.isTypeSupported = function (type) {
    if (arguments.length === 0) throw new TypeError('1 argument required');
    return captured.mediaNative.recorder(type);
  };

  // --- Workers -------------------------------------------------------------
  function Blob (parts, options) {
    this.__parts = parts;
    this.type = (options && options.type) || '';
  }
  function URLStub () {}
  URLStub.createObjectURL = function (blob) {
    captured.blobs.push(blob);
    const url = 'blob:https://ws-a.test/' + (captured.blobs.length - 1);
    captured.urls.push(url);
    return url;
  };
  // BUG-14: revocation is modelled, not just recorded - a URL that has been
  // revoked is a URL the browser will no longer fetch, so the Worker stubs below
  // report a fetch against one.
  URLStub.revokeObjectURL = function (url) {
    captured.urlRevocations.push(String(url));
    captured.revokedUrls.push(String(url));
  };
  // `new URL(x, base)` is used to absolutise a relative worker URL; keep the
  // native WHATWG parser so that path is exercised as written. It must be a real
  // constructor (`new URL(...).href`), not a function returning a string.
  function URLWithBase (path, base) {
    const resolved = base === undefined
      ? new globalThis.URL(String(path))
      : new globalThis.URL(String(path), String(base));
    this.href = resolved.href;
  }
  URLWithBase.createObjectURL = URLStub.createObjectURL;
  // BUG-14: the injector revokes on the same `URL` global it creates with, so the
  // revocation has to be the same function.
  URLWithBase.revokeObjectURL = URLStub.revokeObjectURL;
  function Worker (url, options) {
    if (captured.revokedUrls.indexOf(String(url)) !== -1) captured.revokedFetches.push(String(url));
    captured.workers.push({ url: url, options: options });
    this.url = url;
    this.options = options;
  }
  function SharedWorker (url, options) {
    if (captured.revokedUrls.indexOf(String(url)) !== -1) captured.revokedFetches.push(String(url));
    captured.workers.push({ url: url, options: options, shared: true });
  }

  // --- ServiceWorkerContainer ----------------------------------------------
  // IMP-81: the real container keeps `register` on the PROTOTYPE, owns no
  // property of its own, and reports the IDL arity (`register(scriptURL,
  // optional options)` -> length 1). The stub mirrors all three, because the
  // assertion is about the descriptor the patch leaves behind.
  function ServiceWorkerContainer () {}
  ServiceWorkerContainer.prototype.register = function register (scriptURL) {
    captured.swRegistrations.push({ url: scriptURL, blocked: false });
    return Promise.resolve({ scope: String(scriptURL) });
  };
  ServiceWorkerContainer.prototype.getRegistrations = function getRegistrations () {
    return Promise.resolve([]);
  };
  const serviceWorker = new ServiceWorkerContainer();
  // `DOMException` is a browser global a vm context does not carry, so the realm
  // provides the shape the injector constructs.
  function DOMExceptionStub (message, name) {
    this.message = String(message);
    this.name = String(name);
  }
  DOMExceptionStub.prototype.toString = function () {
    return this.name + ': ' + this.message;
  };

  // --- media query engine --------------------------------------------------
  // PROP-06: the listener members record what they were given and can fire, so a
  // test can prove the wrapper still hands the page a spoofed `matches` after the
  // members stopped being per-read closures.
  function MediaQueryList (query, matches) {
    this.media = query;
    this.matches = matches;
    this.__listeners = [];
  }
  MediaQueryList.prototype.addEventListener = function (type, listener) {
    this.__listeners.push([type, listener]);
  };
  MediaQueryList.prototype.removeEventListener = function (type, listener) {
    this.__listeners = this.__listeners.filter((p) => p[0] !== type || p[1] !== listener);
  };
  MediaQueryList.prototype.addListener = function (listener) {
    this.__listeners.push(['change', listener]);
  };
  MediaQueryList.prototype.removeListener = function (listener) {
    this.__listeners = this.__listeners.filter((p) => p[0] !== 'change' || p[1] !== listener);
  };
  MediaQueryList.prototype.__fire = function (matches) {
    const event = { type: 'change', matches: matches, target: this, currentTarget: this };
    this.__listeners.slice().forEach((pair) => {
      const listener = pair[1];
      if (typeof listener === 'function') listener.call(this, event);
      else if (listener && typeof listener.handleEvent === 'function') {
        listener.handleEvent.call(listener, event);
      }
    });
  };
  // GATE-18: recorded on `captured` so a test can prove a query the hook does
  // not model was FORWARDED to the platform instead of being answered by the
  // hook. That behaviour is the real content of the IMP-05 coverage note (the
  // injector closes the JS path and leaves the CSS path alone); the assertion
  // used to grep the source comment for the words instead.
  const matchMediaCalls = captured.matchMediaCalls;
  const matchMedia = function (query) {
    matchMediaCalls.push(query);
    // The REAL engine answering with the un-spoofed host state (low-DPI,
    // sRGB, no accessibility preferences): every value the hook gets wrong
    // therefore shows up as the native answer, not as a lucky match. The list is
    // recorded so a test can fire it and see what a listener was handed.
    const real = new MediaQueryList(query, false);
    captured.mediaLists.push(real);
    return real;
  };

  const sandbox: Record<string, any> = {
    // `ontouchstart` lives on the window's PROTOTYPE CHAIN in a browser (the
    // WindowEventHandlers mixin), which is the whole reason `delete
    // window.ontouchstart` used to be a no-op. It is inherited here for the
    // same reason, so BUG-09 is tested against the situation that broke.
    __handlerProto: { ontouchstart: null },
    // A Retina host: the spoofed ratio derived from it is what the CSS
    // color-gamut/dynamic-range families have to agree with.
    devicePixelRatio: 2,
    console: { log: () => {}, error: () => {}, warn: () => {} },
    crypto: {
      getRandomValues (buf) {
        for (let i = 0; i < buf.length; i++) buf[i] = (i * 37 + 11) & 0xff;
        return buf;
      }
    },
    // GAP-47: `location.origin` is the postMessage target origin, so an
    // opaque frame (`data:` / srcdoc / about:blank) is modelled by building the
    // realm with origin 'null'.
    location: {
      origin: origin === undefined ? 'https://ws-a.test' : origin,
      href: 'https://ws-a.test/page'
    },
    Navigator, Geolocation, GeolocationCoordinates, GeolocationPosition,
    Keyboard, MediaCapabilities, DeprecatedStorageQuota, MediaDeviceInfo, MediaDevices,
    MediaStreamTrack, NetworkInformation, FontFaceSet, FontFaceSetIterator,
    StorageManager,
    BatteryManager, GPUAdapter, GPUAdapterInfo, GPU,
    MemoryInfo, Performance, SpeechSynthesis, EventTarget, RTCPeerConnection,
    RTCPeerConnectionIceEvent,
    RTCIceCandidate, RTCSessionDescription, Document, AudioBuffer, AudioContext,
    AnalyserNode, CanvasRenderingContext2D, HTMLCanvasElement,
    WebGLRenderingContext,
    OffscreenCanvas, OffscreenCanvasRenderingContext2D, HTMLMediaElement,
    MediaSource, MediaRecorder, Worker, SharedWorker, Blob, URL: URLWithBase,
    ImageBitmap, createImageBitmap,
    ServiceWorkerContainer, DOMException: DOMExceptionStub,
    navigator, document, performance, speechSynthesis, Screen, screen,
    matchMedia, MediaQueryList,
    // `CSS.supports` answers like a browser that supports nothing special; the
    // hook's own profile has to win for the spoofed families.
    CSS: { supports: () => false },
    setTimeout, clearTimeout, queueMicrotask,
    captured
  };
  sandbox.window = sandbox;
  const posted = [];
  const logs = [];
  sandbox.console = {
    log: (...a) => logs.push(a.map(String).join(' ')),
    error: () => {},
    warn: () => {}
  };
  // IMP-16: a window `message` listener is PAGE traffic - the realm records what
  // such a listener would be handed, which is how the bridge test proves the page
  // observes nothing. `postMessage` fans out to every listener exactly as a
  // browser does, so the injector's own listener still gets the handshake.
  sandbox.__messageListeners = [];
  sandbox.addEventListener = (type, fn) => {
    if (type !== 'message') return;
    sandbox.__messageListeners.push(fn);
    sandbox.__onmessage = fn;
  };
  sandbox.postMessage = (data, origin, ports) => {
    posted.push({ data, origin, ports: ports || [] });
    const event = {
      source: sandbox,
      origin: sandbox.location.origin,
      data,
      ports: ports || []
    };
    sandbox.__messageListeners.slice().forEach((fn) => fn(event));
  };
  return { sandbox, posted, logs };
}

/**
 * A synchronous `MessagePort` pair standing in for a transferred
 * `MessageChannel`.
 *
 * IMP-16 moved the MAIN<->ISOLATED bridge onto a transferred port, so the realm
 * has to hand one over. The stub keeps the two properties the suites rely on:
 * `postMessage` delivers SYNCHRONOUSLY (the real suites drive a handshake and
 * assert on the install in the same tick), and the ends are indistinguishable
 * from the page's point of view - there is no name for either one.
 *
 * Exported because scripts/tests/persona.ts drives the same handshake and must
 * not keep a second spelling of the bridge. The one implementation lives in
 * scripts/lib/handshake-fixture.ts, beside the config fixture the same
 * handshakes are driven with, and is re-exported here so persona.ts and
 * hooks-detection.ts keep importing it from this suite.
 * @returns {{local: object, remote: object}} This world's end and the MAIN end.
 */
export { makePortPair };

/**
 * Run the injector inside a fresh fake realm and drive the real handshake.
 * @param {object} [config] - Config payload for SS_INIT_PAGE_HOOKS.
 * @param {string} [origin] - Origin the realm reports.
 * @param {Function} [tweaks] - Called with the sandbox after the realm is built
 *   and before the injector loads, so a test can model a hostile engine (a
 *   frozen prototype, a refused descriptor) without a second realm builder.
 * @returns {object} Realm handles: sandbox, captured, logs, dispatch.
 */
function installInjector (root, config?, origin?, tweaks?, seed?) {
  const realm = buildRealm(origin);
  const sandbox = realm.sandbox;
  if (typeof tweaks === 'function') tweaks(sandbox);
  // The contextified inner global is NOT the outer sandbox object, and the
  // injector rejects any message whose `event.source` is not `window`.
  // `ontouchstart` lives on the window's PROTOTYPE CHAIN in a browser (the
  // WindowEventHandlers mixin), which is why `delete window.ontouchstart` is a
  // no-op there; the loader puts `sandbox.__handlerProto` on the inner global's
  // chain for the same reason.
  const { innerGlobal } = loadInjectorRealm(root, sandbox, sandbox.__handlerProto);
  // IMP-16: the bridge. `statMessages` is what arrives on THIS world's end of the
  // private port - the MAIN world's counters and failure reports. Nothing else in
  // the realm can see them, which is the property the IMP-16 test pins.
  const statMessages = [];
  // GAP-01: `dispatch()` performs the genuine handshake; `dispatch(payloadConfig)`
  // sends whatever config the test wants, which is how the forged-message cases
  // are driven on a realm that has not latched yet.
  const dispatch = (payloadConfig?) => {
    const pair = makePortPair();
    sandbox.__port = pair.local;
    pair.local.onmessage = (event) => { statMessages.push(event.data); };
    const event = {
      source: innerGlobal,
      origin: sandbox.location.origin,
      data: {
        type: 'SS_INIT_PAGE_HOOKS',
        protocol: 1
      },
      // The transferred end. A page that received this same event would hold a
      // neutered clone, never the live port.
      ports: [pair.remote]
    };
    if (typeof sandbox.__onmessage === 'function') sandbox.__onmessage(event);
    // B01: config is delivered by the worker with a keyed proof, not over the
    // page-observable port.
    const payload = {
      protocol: 1,
      config: payloadConfig || config || CONFIG,
      seed: seed === undefined ? SEED : seed
    };
    const deliver = (innerGlobal as any).ssDeliverPageHooks;
    if (typeof deliver === 'function') deliver(payload, mainConfigProof(payload));
  };
  return {
    sandbox,
    innerGlobal,
    captured: sandbox.captured,
    posted: realm.posted,
    statMessages,
    logs: realm.logs,
    dispatch
  };
}

/**
 * BUG-08: the worker persona, read back out of the bootstrap the shim builds.
 *
 * The classic bootstrap is `WORKER_SHIM + "\n" + importScripts(...)`, and the
 * shim's first statement is `var P=<persona JSON>;`, so the persona is the only
 * thing the assertion needs from the blob. The JSON is brace-balanced rather
 * than regex-matched: a persona carries nested objects (`userAgentData.brands`),
 * and cropping at the first `}` would silently compare a truncated record.
 * @param {string} text - Bootstrap source.
 * @returns {object|null} The persona, or null when the shim was not built.
 */
function personaFromBootstrap (text) {
  const at = String(text).indexOf('var P=');
  if (at === -1) return null;
  const start = String(text).indexOf('{', at);
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/**
 * BUG-10 (worker half): run the real worker shim in a fresh WorkerNavigator
 * realm whose HOST client hints answer `hostValues`.
 *
 * The suite's own `uadSandbox` carries a host dictionary shaped for the
 * persona-shadow assertions; this one exists so the high-entropy answer can be
 * compared against a host that disagrees with the persona (an Apple-silicon
 * machine behind a Windows profile, which is the contradiction BUG-10 is about).
 * @param {{read: Function}} h - Host harness.
 * @param {object} hostValues - The dictionary the realm's real hints resolve to.
 * @param {object} persona - Persona handed to `ssBuildWorkerShim`.
 * @returns {object} The contextified worker realm.
 */
function buildWorkerRealm (h, hostValues, persona) {
  const sandbox: Record<string, any> = { console: { log: () => {} } };
  sandbox.__host = hostValues;
  sandbox.__persona = persona;
  createContext(sandbox);
  runInContext(
    'function WorkerNavigator () {}\n' +
    'var UAD = { brands: [{ brand: "HostBrand", version: "1" }], mobile: false,\n' +
    '  platform: __host.platform,\n' +
    '  getHighEntropyValues: function () { return Promise.resolve(__host); },\n' +
    '  toJSON: function () { return __host; } };\n' +
    'var NAV = ["hardwareConcurrency", "deviceMemory", "platform", "userAgent",\n' +
    '  "appVersion", "language", "languages"];\n' +
    'for (var i = 0; i < NAV.length; i++) {\n' +
    '  (function (key) {\n' +
    '    Object.defineProperty(WorkerNavigator.prototype, key, {\n' +
    '      get: function () { return key === "languages" ? ["en-US"] : "host"; },\n' +
    '      enumerable: true, configurable: true });\n' +
    '  })(NAV[i]);\n' +
    '}\n' +
    'Object.defineProperty(WorkerNavigator.prototype, "userAgentData", {\n' +
    '  get: function () { return UAD; }, enumerable: true, configurable: true });\n' +
    'globalThis.navigator = Object.create(WorkerNavigator.prototype);',
    sandbox);
  runInContext(h.read('content/worker_shim.js'), sandbox, { filename: 'worker_shim.js' });
  runInContext(runInContext('ssBuildWorkerShim(__persona)', sandbox), sandbox,
    { filename: 'worker-persona.js' });
  return sandbox;
}

/**
 * FEAT-03: a stand-in for the ISOLATED world, running the REAL self-test file.
 *
 * The self-test report is only interesting against a world that did NOT get the
 * MAIN-world patches: that is what makes "the page's value" and "the self-test's
 * value" two different readings, which is the whole point of the comparison. The
 * sandbox answers deterministic samples and returns `null` for the surfaces it
 * cannot reach, exactly like a stripped realm.
 * @param {{read: Function}} h - Host harness.
 * @returns {object} The contextified realm, with the report on its global.
 */

/**
 * F05: build a worker realm with the page suite's canvas/WebGL stubs and
 * install the generated worker shim into it.
 * @param {{read: Function}} h - Host harness.
 * @param {object} persona - Worker persona with canvas and webgl profiles.
 * @returns {object} The installed worker realm.
 */
function buildGraphicsWorkerRealm (h, persona) {
  const sandbox: any = buildRealm(undefined).sandbox;
  sandbox.__persona = persona;
  createContext(sandbox);
  runInContext(h.read('content/worker_shim.js'), sandbox, { filename: 'worker_shim.js' });
  runInContext(runInContext('ssBuildWorkerShim(__persona)', sandbox), sandbox,
    { filename: 'worker-persona.js' });
  return sandbox;
}

function buildSelfTestRealm (h) {
  const sandbox: Record<string, any> = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    navigator: {
      hardwareConcurrency: 2, deviceMemory: 4, languages: ['en-US'], platform: 'StubOS',
      userAgent: 'stub-user-agent', appVersion: 'stub-app-version', maxTouchPoints: 0,
      onLine: true
    }
  };
  sandbox.window = sandbox;
  // FEAT-01: the stand-in ISOLATED realm must answer the audio/fonts/media
  // samplers with values that DIFFER from the MAIN fixture, so the divergent
  // report has meaningful per-surface verdicts rather than all 'unavailable'.
  function StubAudioContext () {}
  StubAudioContext.prototype.createBuffer = function (_channels, length) {
    const channel = new Float32Array(length);
    return { getChannelData: function () { return channel; } };
  };
  StubAudioContext.prototype.close = function () {};
  sandbox.AudioContext = StubAudioContext;
  function StubMediaSource () {}
  StubMediaSource.isTypeSupported = function () { return false; };
  sandbox.MediaSource = StubMediaSource;
  sandbox.document = {
    hidden: false,
    visibilityState: 'visible',
    fonts: {
      size: 2,
      check: function () { return true; }
    },
    createElement: function () {
      return {
        width: 0,
        height: 0,
        getContext: function (kind) {
          return kind === '2d'
            ? { fillStyle: '', font: '', measureText: function () { return { width: 33 }; } }
            : null;
        },
        toDataURL: function () { return 'data:image/png;base64,isolated-stub'; }
      };
    }
  };
  sandbox.Intl = Intl;
  sandbox.Date = Date;
  createContext(sandbox);
  runInContext(h.read('content/test_fingerprint.js'), sandbox, { filename: 'test_fingerprint.js' });
  return sandbox;
}

/**
 * Run the WS-A assertions.
 * @param {{assert: Function, section: Function, read: Function}} h - Host harness.
 * @returns {void}
 */
export async function run (h) {
  h.section(name);

  const injectorSrc = h.read('content/page_world_injector.js');
  const injectorCode = stripJsComments(injectorSrc);
  const navigatorSrc = h.read('content/hooks_navigator.js');
  const navigatorCode = stripJsComments(navigatorSrc);

  // =========================================================================
  // BUG-05 - accessor shims must not answer `.name === ''`.
  // =========================================================================
  h.assert('BUG-05: registerAccessors names the getter and setter it installed',
    injectorCode.includes("value: 'get ' + key") &&
    injectorCode.includes("value: 'set ' + key") &&
    injectorCode.includes("Object.defineProperty(desc.get, 'name'") &&
    injectorCode.includes("Object.defineProperty(desc.set, 'name'"),
    'an accessor shim still reports an empty .name');

  const main = installInjector(h.ROOT);
  main.dispatch();
  const w = main.sandbox;

  // =========================================================================
  // GAP-01 - a page-forged, incomplete handshake must not consume the latch.
  // `sanitizeConfig({})` answers `{}`, which is truthy, so the empty payload
  // used to latch the one-shot guard, install nothing, and drop the genuine
  // handshake that arrives after the PBKDF2 derivation.
  // =========================================================================
  {
    const forged = installInjector(h.ROOT);
    forged.dispatch({});
    const forgedNav = Object.getPrototypeOf(forged.sandbox.navigator);
    const forgedUa = Object.getOwnPropertyDescriptor(forgedNav, 'userAgent');
    h.assert('GAP-01: an empty payload installs nothing',
      !forgedUa || typeof forgedUa.get !== 'function' ||
      forgedUa.get.name !== 'get userAgent',
      'an empty handshake still patched navigator.userAgent');
    // The genuine handshake must still install on that same realm: the latch
    // stayed open because the payload was refused, not because it was accepted.
    forged.dispatch();
    const afterNav = Object.getPrototypeOf(forged.sandbox.navigator);
    const afterUa = Object.getOwnPropertyDescriptor(afterNav, 'userAgent');
    h.assert('GAP-01: the genuine handshake still lands after a refused payload',
      !!afterUa && typeof afterUa.get === 'function' && afterUa.get.name === 'get userAgent',
      'the empty payload burned the latch, so the real config was ignored');
    const partial = installInjector(h.ROOT);
    partial.dispatch({ enableCanvasProtection: true });
    const partialNav = Object.getPrototypeOf(partial.sandbox.navigator);
    const partialUa = Object.getOwnPropertyDescriptor(partialNav, 'userAgent');
    h.assert('GAP-01: a one-key payload is refused without latching',
      !partialUa || typeof partialUa.get !== 'function' ||
      partialUa.get.name !== 'get userAgent',
      'a one-key payload installed the userAgent hook');
    h.assert('GAP-01: the completeness check covers the injector key list',
      BOOLEAN_KEYS.length >= 25 &&
      injectorCode.includes("typeof config[CONFIG_BOOLEAN_KEYS[i]] !== 'boolean'"),
      'the completeness loop is missing from the handshake');
  }

  // A second realm with IP-leak blocking ON: the candidate masking, the
  // addIceCandidate rewrite and the `candidate` accessor all switch on with
  // `webrtc.mode`, and BUG-06 needs the other branch. Two realms keep both
  // branches honest instead of testing one and assuming the other.
  const masked = installInjector(h.ROOT, Object.assign({}, CONFIG, {
    webrtc: { mode: 'block-host-srflx' }
  }));
  masked.dispatch();
  const mw = masked.sandbox;
  const navProto = Object.getPrototypeOf(w.navigator);

  const uaDesc = Object.getOwnPropertyDescriptor(navProto, 'userAgent');
  h.assert('BUG-05: a patched navigator getter is named `get <prop>`',
    !!uaDesc && typeof uaDesc.get === 'function' && uaDesc.get.name === 'get userAgent',
    'getter .name was ' + JSON.stringify(uaDesc && uaDesc.get && uaDesc.get.name));

  // =========================================================================
  // SHAPE-11 - the two worlds must pick the same Chrome release, from real
  // releases only. The ISOLATED copy filtered the table by the live major and
  // then spliced the host major onto the picked build; the inlined MAIN copy
  // filtered and fell back to the newest entry. For one seed they advertised
  // two different never-shipped versions.
  // =========================================================================
  {
    const coreTarget: Record<string, any> = {};
    new Function('globalThis', h.read('core/chrome-versions.js'))(coreTarget);
    const corePick = coreTarget.ssPickChromeVersion;
    const table = coreTarget.ssChromeStableVersions;
    const inlineMatch = /const pickChromeVersion = function \(hash, hostMajor\) \{[\s\S]*?\n {8}\};/
      .exec(injectorCode);
    // IMP-75: the window is a named constant in both worlds now, and the MAIN
    // copy of the policy closes over it - so it has to travel with the
    // extracted function. Passing the CORE value here would hide a drifted
    // injector constant, so the injector's own literal is read and passed.
    const windowMatch = /const CHROME_VERSION_WINDOW = (\d+);/.exec(injectorCode);
    const inlineWindow = windowMatch ? Number(windowMatch[1]) : null;
    let inlinePick = null;
    if (inlineMatch) {
      inlinePick = new Function('CHROME_STABLE_VERSIONS', 'CHROME_VERSION_WINDOW',
        inlineMatch[0] + '\nreturn pickChromeVersion;')(table, inlineWindow);
    }
    h.assert('SHAPE-11: the MAIN copy of the version policy is present and evaluable',
      typeof inlinePick === 'function' && typeof corePick === 'function',
      'the MAIN policy could not be extracted, so nothing pins the two worlds together');
    // IMP-75: the candidate window must be the SAME number in both worlds. A
    // bare `8` in the injector used to make this uncomparable, so a change to
    // core/chrome-versions.ts silently moved only one world's candidate set.
    const coreWindowMatch = /CHROME_VERSION_WINDOW\s*=\s*(\d+)/.exec(h.read('core/chrome-versions.js'));
    const coreWindow = coreWindowMatch ? Number(coreWindowMatch[1]) : null;
    h.assert('IMP-75: CHROME_VERSION_WINDOW matches between core and injector',
      coreWindow !== null && inlineWindow === coreWindow,
      'core=' + JSON.stringify(coreWindow) + ' injector=' + JSON.stringify(inlineWindow));
    h.assert('IMP-75: the MAIN policy reads the named window, not a bare literal',
      !!windowMatch &&
      /CHROME_STABLE_VERSIONS\.length - CHROME_VERSION_WINDOW/.test(injectorCode) &&
      !/CHROME_STABLE_VERSIONS\.length - \d+/.test(injectorCode),
      'the injector still slices the table by a literal');
    if (typeof inlinePick === 'function') {
      const mismatches = [];
      const illegal = [];
      // IMPROVEMENTS-C1: the host majors used to stop at 156, i.e. inside the
      // table, so the above-table and below-table branches were never compared
      // and the MAIN copy could drop both without a single failure. They are
      // derived from the table so a table bump keeps covering both ends.
      const majors = [null, 138, 141, 156,
        Number(table[table.length - 1].split('.')[0]) + 20,
        Number(table[0].split('.')[0]) - 20];
      for (let hash = 0; hash < 256; hash++) {
        for (const realMajor of majors) {
          const a = corePick(hash, realMajor);
          const b = inlinePick(hash, realMajor);
          if (JSON.stringify(a) !== JSON.stringify(b)) {
            mismatches.push('hash=' + hash + ' realMajor=' + realMajor +
              ' ISOLATED=' + JSON.stringify(a) + ' MAIN=' + JSON.stringify(b));
          }
          if (a && table.indexOf(a.full) === -1) {
            illegal.push(hash + '/' + realMajor + '=' + a.full);
          }
        }
      }
      h.assert('SHAPE-11: both worlds pick the same Chrome release for every seed and host major',
        mismatches.length === 0,
        mismatches.slice(0, 3).join('; '));
      h.assert('SHAPE-11: every picked version is a release that actually shipped',
        illegal.length === 0,
        'fabricated releases: ' + illegal.slice(0, 3).join(', '));
      // IMP-76: the table now ends at 159, so "newer than the whole table" is a
      // host major above it - 156 is an ordinary in-table client now.
      //
      // IP-07 (core half): the pick policy is "newest release that is NOT newer
      // than the host". A host above the whole table is therefore served the
      // table's newest entry (a downgrade claim, which is a machine that
      // exists), and only a host OLDER than the whole table gets null - the
      // caller then keeps its own, real version. The old policy answered null
      // for the above-table host and a FUTURE build for the below-table one.
      const oldest = table[0];
      const newest = table[table.length - 1];
      const aboveTable = Number(newest.split('.')[0]) + 20;
      const belowTable = Number(oldest.split('.')[0]) - 20;
      const abovePick = corePick(0, aboveTable);
      h.assert('IP-07: a host newer than the whole table is served the newest real release',
        !!abovePick && abovePick.full === newest,
        'host=' + aboveTable + ' got ' + JSON.stringify(abovePick));
      h.assert('IP-07: a host older than the whole table falls back to the caller\'s own version',
        corePick(0, belowTable) === null,
        'host=' + belowTable + ' got ' + JSON.stringify(corePick(0, belowTable)));
      h.assert('IP-07: no host is ever advertised a release newer than itself',
        [belowTable, Number(oldest.split('.')[0]), 150, Number(newest.split('.')[0]), aboveTable]
          .every(function (major) {
            const picked = corePick(123, major);
            return picked === null || Number(picked.major) <= major;
          }),
        'a pick was newer than its host');
    }
  }

  // =========================================================================
  // BUG-06 - onicecandidate must fall back to the captured native getter.
  // =========================================================================
  h.assert('BUG-06: the onicecandidate getter falls back to the captured native getter',
    injectorCode.includes('onIceDesc.get.call(this)'),
    'the getter still reports null when the WeakMap is empty');

  const pc = new w.RTCPeerConnection({});
  const handler = function onIce () {};
  pc.onicecandidate = handler;
  h.assert('BUG-06: a handler assigned in `webrtc.mode: off` reads back as itself',
    pc.onicecandidate === handler,
    'pc.onicecandidate did not round-trip, so `prev` re-assignment dead-ends');

  // =========================================================================
  // SHAPE-10 - one throw in the install preamble must not leave a latched realm
  // that claims to be protected while nothing was patched.
  // =========================================================================
  {
    const broken = installInjector(h.ROOT);
    const brokenNavProto = Object.getPrototypeOf(broken.sandbox.navigator);
    // The reference is the UNPATCHED getter, compared by IDENTITY. Comparing
    // `.name` (what this used to do) proves nothing: the language itself names a
    // plain `get userAgent` accessor "get userAgent", so the assertion passed
    // whether or not a hook had installed.
    const pristineGet = Object.getOwnPropertyDescriptor(brokenNavProto, 'userAgent').get;
    // The sabotage has to hit something the install preamble still READS, and it
    // has to be visible from inside the realm. It was `Date.UTC`, which GAP-88
    // removed from the preamble (the zone signatures are a committed table now),
    // so this assertion had quietly stopped sabotaging anything and its reverts
    // still passed. `hardwareConcurrency` is read by the host-hints capture on
    // every install through `Navigator.prototype`, an object the realm shares, so
    // the getter throws inside the outer try - the half-installed realm SHAPE-10
    // is about.
    const pristineCores = Object.getOwnPropertyDescriptor(brokenNavProto, 'hardwareConcurrency');
    Object.defineProperty(brokenNavProto, 'hardwareConcurrency', {
      configurable: true,
      get () { throw new RangeError('sabotaged preamble'); }
    });
    broken.dispatch();
    const brokenUa = Object.getOwnPropertyDescriptor(brokenNavProto, 'userAgent');
    // GAP-59 removed the `__ssRealm` object entirely, so the latch itself is no
    // longer observable - which is the point. What a page (and this test) CAN
    // observe is the consequence: after the preamble throws, no surface is
    // patched. "The latch was cleared" is only worth anything if it shows up as
    // "the surfaces stayed native".
    h.assert('SHAPE-10: a failed install leaves the surfaces native',
      !brokenUa || brokenUa.get === pristineGet,
      'a surface was installed by an install that reported failure');
    // The retry path: once the environment behaves, the same realm installs. If
    // the closure latch had latched `true` on the failed attempt, this second
    // handshake would be refused and `userAgent` would keep the pristine getter
    // - so this assertion IS the latch test, without naming the latch.
    Object.defineProperty(brokenNavProto, 'hardwareConcurrency', pristineCores);
    broken.dispatch();
    const retriedUa = Object.getOwnPropertyDescriptor(brokenNavProto, 'userAgent');
    h.assert('SHAPE-10: a retried handshake installs after the failure is gone',
      !!retriedUa && retriedUa.get !== pristineGet,
      'the realm refused the retry, so its install latch never cleared');
  }

  // =========================================================================
  // BUG-07 - seven instance patches moved to their prototypes.
  // =========================================================================
  const instanceLeaks = [
    ['navigator.geolocation', w.navigator.geolocation],
    ['navigator.keyboard', w.navigator.keyboard],
    ['navigator.mediaCapabilities', w.navigator.mediaCapabilities],
    ['navigator.webkitTemporaryStorage', w.navigator.webkitTemporaryStorage],
    ['performance', w.performance]
  ];
  const leaked = instanceLeaks
    .filter(([, obj]) => Object.getOwnPropertyNames(obj).length > 0)
    .map(([label, obj]) => label + '=' + JSON.stringify(Object.getOwnPropertyNames(obj)));
  h.assert('BUG-07: no patched method is left as an own property of the instance',
    leaked.length === 0,
    leaked.join(', '));

  const protoSites = [
    [w.Geolocation, 'getCurrentPosition'],
    [w.Geolocation, 'watchPosition'],
    [w.Keyboard, 'getLayoutMap'],
    [w.MediaCapabilities, 'decodingInfo'],
    [w.DeprecatedStorageQuota, 'queryUsageAndQuota'],
    [w.Performance, 'measureUserAgentSpecificMemory'],
    [w.RTCPeerConnection, 'setLocalDescription'],
    // Only redefined when the IP-leak block is on (see the second realm).
    [mw.RTCPeerConnection, 'addIceCandidate']
  ];
  // GAP-58 corrected: the shims used to be defined with a HARD-CODED
  // `enumerable: false`, which is what the old version of this assertion
  // required. Measured on Chromium 156, every one of these methods is
  // `{enumerable: true, configurable: true, writable: true}` on its native
  // prototype - so a non-enumerable shim hid a name that a clean browser lists,
  // and `Object.keys(Geolocation.prototype)` was itself the tell. The rule is now
  // "inherit the flag from the descriptor being replaced", and that is what this
  // pins: writable and configurable like a native, and enumerable matching the
  // native it shadows.
  const badDescriptors = protoSites.filter(([Ctor, key]) => {
    if (!Ctor || !Ctor.prototype) return true;
    const desc = Object.getOwnPropertyDescriptor(Ctor.prototype, key);
    return !desc || desc.enumerable !== true || desc.writable !== true ||
      desc.configurable !== true;
  }).map(([_Ctor, key]) => key);
  h.assert('BUG-07: the prototype shims carry the native enumerable/writable flags',
    badDescriptors.length === 0,
    'wrong descriptor on: ' + badDescriptors.join(', '));

  // The ICE event keeps an empty own-property list, and the masked value is
  // served from the prototype accessor.
  const iceEvent = new mw.RTCPeerConnectionIceEvent('icecandidate', {
    candidate: new mw.RTCIceCandidate({ candidate: 'candidate:1 1 udp 1 10.0.0.9 5000 typ host' })
  });
  h.assert('BUG-07: a dispatched ICE event lists no own properties',
    Object.keys(iceEvent).length === 0 &&
    Object.getOwnPropertyNames(iceEvent).indexOf('candidate') === -1 &&
    !Object.prototype.hasOwnProperty.call(iceEvent, 'candidate'),
    'the masked candidate is still an own enumerable property: ' +
    JSON.stringify(Object.keys(iceEvent)));

  const iceDesc = Object.getOwnPropertyDescriptor(w.RTCPeerConnectionIceEvent.prototype, 'candidate');
  h.assert('BUG-07: the masked candidate is served by a prototype accessor',
    !!iceDesc && typeof iceDesc.get === 'function' && iceDesc.enumerable === true,
    'the event prototype lost its native `candidate` accessor shape');

  // =========================================================================
  // BUG-15 - declarative arity has to match the IDL.
  // =========================================================================
  h.assert('BUG-15: geolocation wrappers declare one parameter, the rest read arguments',
    w.Geolocation.prototype.getCurrentPosition.length === 1 &&
    w.Geolocation.prototype.watchPosition.length === 1,
    'getCurrentPosition.length=' + w.Geolocation.prototype.getCurrentPosition.length +
    ' watchPosition.length=' + w.Geolocation.prototype.watchPosition.length);
  h.assert('BUG-15: optional-description methods declare no parameters',
    w.RTCPeerConnection.prototype.setLocalDescription.length === 0 &&
    mw.RTCPeerConnection.prototype.addIceCandidate.length === 0,
    'setLocalDescription.length=' + w.RTCPeerConnection.prototype.setLocalDescription.length +
    ' addIceCandidate.length=' + mw.RTCPeerConnection.prototype.addIceCandidate.length);

  // The behaviour behind those arities must survive: a fuzzed fix still reaches
  // the success callback, and an undefined description still defers to native.
  let reported = null;
  w.navigator.geolocation.getCurrentPosition(function (position) { reported = position; });
  h.assert('BUG-07: the relocated geolocation shim still fuzzes the reported fix',
    !!reported && typeof reported.coords.latitude === 'number' &&
    Math.abs(reported.coords.latitude - 51.5) < 0.01 &&
    reported.coords.latitude !== 51.5,
    'getCurrentPosition no longer shifts the coordinates');

  // =========================================================================
  // BUG-09 - `delete window.ontouchstart` cannot remove an inherited accessor.
  // =========================================================================
  h.assert('BUG-09: the post-delete state is checked, not assumed',
    injectorCode.includes("if (!('ontouchstart' in target)) {") &&
    injectorCode.includes('function hideTouchHandler (target)'),
    'the fallback still only runs when `delete` throws');
  h.assert('BUG-09: a shadowed touch handler reads as absent',
    w.ontouchstart === undefined,
    'window.ontouchstart read ' + JSON.stringify(w.ontouchstart));
  h.assert('BUG-09: the shadow is non-enumerable like the native handler',
    (() => {
      const desc = Object.getOwnPropertyDescriptor(w, 'ontouchstart');
      return !desc || desc.enumerable === false;
    })(),
    'the touch shadow showed up in Object.keys(window)');

  // =========================================================================
  // SHAPE-01..09 - the tells a page could read in one line (audit round 4).
  // =========================================================================
  // SHAPE-01: the guard's own function was the one registered shim without a
  // label, so it printed its declaration name instead of the native text.
  // Built-ins live on the contextified global, not on the sandbox object.
  const g = main.innerGlobal;
  const guardSource = String(g.Function.prototype.toString);
  h.assert('SHAPE-01: the toString guard describes itself as `toString`',
    guardSource === 'function toString() { [native code] }' &&
    g.Function.prototype.toString.name === 'toString',
    'String(Function.prototype.toString) answered ' + JSON.stringify(guardSource));

  // SHAPE-02: the IDL is `constructor(optional RTCConfiguration = {})`, so a
  // real Chromium reports length 0 (verified in Chromium 141).
  h.assert('SHAPE-02: RTCPeerConnection keeps the one-argument IDL arity',
    w.RTCPeerConnection.length === 0,
    'RTCPeerConnection.length=' + w.RTCPeerConnection.length);

  // SHAPE-03: `gpu.requestAdapter = …` would create an own enumerable property
  // on the GPU instance; the defineProtoMethod helper is the only correct path.
  h.assert('SHAPE-03: the WebGPU adapter request is a prototype method',
    injectorCode.includes("defineProtoMethod(gpu, 'requestAdapter'") &&
    !/gpu\.requestAdapter\s*=[^=]/.test(injectorCode),
    'requestAdapter is still defined on the instance');

  // IMPROVEMENTS-M5: the pass-through wrapper (and with it the SHAPE-05 mask
  // entry) is deleted, so the assertion is now the honest one: the intrinsic
  // keeps its own identity and its own source text, exactly as the ISOLATED
  // IMP-87 pass-throughs do.
  h.assert('IMPROVEMENTS-M5: Atomics.wait is the value the realm started with',
    !injectorCode.includes("registerNative(globalThis.Atomics, 'wait')") &&
    runInContext('String(Atomics.wait)', w) ===
      'function wait() { [native code] }',
    'Atomics.wait is still wrapped or masked');

  // SHAPE-04: the three copy surfaces must keep an empty own-property list, the
  // way a native MemoryInfo / GeolocationCoordinates / GeolocationPosition does.
  const memoryRead = w.performance.memory;
  h.assert('SHAPE-04: performance.memory keeps an empty own-property list',
    !!memoryRead && Object.getOwnPropertyNames(memoryRead).length === 0,
    'own names: ' + JSON.stringify(Object.getOwnPropertyNames(memoryRead || {})));
  h.assert('SHAPE-04: the memory readings are still spoofed and self-consistent',
    !!memoryRead &&
    typeof memoryRead.usedJSHeapSize === 'number' &&
    typeof memoryRead.totalJSHeapSize === 'number' &&
    memoryRead.totalJSHeapSize > memoryRead.usedJSHeapSize &&
    memoryRead.jsHeapSizeLimit > memoryRead.totalJSHeapSize &&
    memoryRead.usedJSHeapSize !== 25000000,
    'used=' + JSON.stringify(memoryRead && memoryRead.usedJSHeapSize) +
    ' total=' + JSON.stringify(memoryRead && memoryRead.totalJSHeapSize));

  let reportedFix = null;
  w.navigator.geolocation.getCurrentPosition(function (position) { reportedFix = position; });
  h.assert('SHAPE-04: the geolocation copies carry no own property',
    !!reportedFix &&
    Object.getOwnPropertyNames(reportedFix).length === 0 &&
    Object.getOwnPropertyNames(reportedFix.coords).length === 0,
    'position=' + JSON.stringify(Object.getOwnPropertyNames(reportedFix || {})) +
    ' coords=' + JSON.stringify(Object.getOwnPropertyNames((reportedFix || {}).coords || {})));
  h.assert('SHAPE-04: the geolocation copy still shifts the fix and serializes natively',
    !!reportedFix && Math.abs(reportedFix.coords.latitude - 51.5) < 0.01 &&
    reportedFix.coords.latitude !== 51.5 &&
    JSON.parse(JSON.stringify(reportedFix)).coords.latitude === reportedFix.coords.latitude,
    'the copy no longer reports the shifted fix through JSON');

  // SHAPE-04 (media list): each masked copy is a real MediaDeviceInfo with an
  // empty own-property list - the placement the prototype shadows now keep.
  const maskedDevices = await w.navigator.mediaDevices.enumerateDevices();
  h.assert('SHAPE-04: a masked MediaDeviceInfo copy carries no own property',
    maskedDevices.length > 0 &&
    maskedDevices.every((d) => Object.getOwnPropertyNames(d).length === 0) &&
    maskedDevices.every((d) => d instanceof w.MediaDeviceInfo),
    'own names: ' + JSON.stringify(maskedDevices.map((d) => Object.getOwnPropertyNames(d))));
  h.assert('SHAPE-04: the masked copy still hides the real device and group ids',
    maskedDevices.every((d) => d.deviceId !== 'real-mic-id' && d.deviceId !== 'real-cam-id') &&
    maskedDevices.every((d) => !d.groupId || d.groupId !== 'real-group') &&
    JSON.parse(JSON.stringify(maskedDevices[0])).deviceId === maskedDevices[0].deviceId &&
    maskedDevices[0].kind === 'audioinput',
    'device ids: ' + JSON.stringify(maskedDevices.map((d) => d.deviceId + '/' + d.groupId)));

  // =========================================================================
  // IMP-03 - the battery proxy must answer like the native BatteryManager.
  // The get trap forwarded with `Reflect.get(target, prop, receiver)`, so
  // `receiver` = the Proxy handed a BatteryManager.prototype accessor `this` =
  // the Proxy: every name outside the level/chargingTime/dischargingTime
  // allowlist threw `TypeError: Illegal invocation`, and
  // `navigator.getBattery().then(b => b.charging)` rejected where native
  // resolves.
  // =========================================================================
  const battery = await w.navigator.getBattery();
  let chargingRead = null;
  let chargingError = null;
  try {
    chargingRead = battery.charging;
  } catch (e) {
    chargingError = e;
  }
  h.assert('IMP-03: a proxied BatteryManager answers charging without throwing',
    chargingError === null && typeof chargingRead === 'boolean',
    'charging=' + JSON.stringify(chargingRead) +
    ' threw=' + JSON.stringify(chargingError && String(chargingError)));
  h.assert('IMP-03: a proxied BatteryManager keeps a stable member identity',
    typeof battery.addEventListener === 'function' &&
    battery.addEventListener === battery.addEventListener,
    'addEventListener stable=' +
    (typeof battery.addEventListener === 'function' &&
      battery.addEventListener === battery.addEventListener));
  // BUG-11: `value.bind(target)` names the result `"bound addEventListener"`, and
  // the realm's toString guard only rewrites REGISTERED functions - so
  // `String(b.addEventListener)` printed `function () { [native code] }` with no
  // name where native answers `function addEventListener() { [native code] }`.
  // The member is registered now, so both the label and `.name` are its own.
  const batteryMemberSource = sourceInRealm(w, battery.addEventListener);
  h.assert('BUG-11: the battery proxy’s bound members keep their own name and source',
    battery.addEventListener.name === 'addEventListener' &&
    battery.removeEventListener.name === 'removeEventListener' &&
    batteryMemberSource === 'function addEventListener() { [native code] }',
    'name=' + JSON.stringify(battery.addEventListener.name) +
    ' source=' + JSON.stringify(batteryMemberSource));
  const batteryLevel = battery.level;
  const secondBattery = await w.navigator.getBattery();
  h.assert('IMP-03: the spoofed battery level is in range and stable across reads',
    typeof batteryLevel === 'number' && batteryLevel >= 0.5 && batteryLevel <= 1.0 &&
    secondBattery.level === batteryLevel,
    'level=' + JSON.stringify(batteryLevel) +
    ' second=' + JSON.stringify(secondBattery.level));

  // SHAPE-09: an omitted locales argument must resolve to the persona locale, so
  // the FORMATTING agrees with the locale resolvedOptions() reports.
  const localeProbe = new g.Intl.NumberFormat();
  const claimedLocale = localeProbe.resolvedOptions().locale;
  h.assert('SHAPE-09: a default Intl.NumberFormat formats with the locale it claims',
    localeProbe.format(1234.5) === new g.Intl.NumberFormat(claimedLocale).format(1234.5),
    'default format=' + JSON.stringify(localeProbe.format(1234.5)) +
    ' claimed locale=' + JSON.stringify(claimedLocale) +
    ' explicit=' + JSON.stringify(new g.Intl.NumberFormat(claimedLocale).format(1234.5)));
  const dateProbe = new g.Intl.DateTimeFormat();
  const claimedDateLocale = dateProbe.resolvedOptions().locale;
  h.assert('SHAPE-09: a default Intl.DateTimeFormat formats with the locale it claims',
    dateProbe.format(0) === new g.Intl.DateTimeFormat(claimedDateLocale).format(0),
    'default=' + JSON.stringify(dateProbe.format(0)) +
    ' claimed locale=' + JSON.stringify(claimedDateLocale));
  h.assert('SHAPE-09: the wrapped constructors keep their native identity',
    String(g.Intl.NumberFormat) === 'function NumberFormat() { [native code] }' &&
    new g.Intl.NumberFormat() instanceof g.Intl.NumberFormat,
    'the wrapper is visible: ' + JSON.stringify(String(g.Intl.NumberFormat)));

  // =========================================================================
  // BUG-08 - the audio proxy must survive every way of reading samples.
  // =========================================================================
  const live = new Float32Array(8);
  live[0] = 0.5; live[1] = 0.25; live[2] = 0.125; live[3] = -0.5;
  const buffer = new w.AudioBuffer([live]);
  const view = buffer.getChannelData(0);
  const indexReads = [];
  for (let i = 0; i < live.length; i++) indexReads.push(view[i]);

  h.assert('BUG-08: index reads are noised but stay within the noise strength',
    indexReads.every((v, i) => Math.abs(v - live[i]) < 1e-6) &&
    indexReads.some((v, i) => v !== live[i]),
    'index reads returned the raw samples');

  const spread = [...view];
  h.assert('BUG-08: the iterator yields the same noised samples as index reads',
    spread.length === live.length && spread.every((v, i) => v === indexReads[i]),
    'spreading the view bypassed the noise');

  const forEachSeen = [];
  view.forEach((v, i) => { forEachSeen[i] = v; });
  const valuesSeen = Array.from(view.values());
  const entriesSeen = Array.from(view.entries());
  h.assert('BUG-08: forEach, values() and entries() agree with the index reads',
    forEachSeen.every((v, i) => v === indexReads[i]) &&
    valuesSeen.every((v, i) => v === indexReads[i]) &&
    entriesSeen.every(([i, v]) => v === indexReads[i] && v === spread[i]),
    'a non-index iteration path still returns the raw samples');

  // Every value that lands in a Float32Array is rounded to f32 on the way in, so
  // noised doubles and a noised f32 copy agree only to ~1e-7. The point of the
  // assertion is that the noise is CARRIED, not that the bits match.
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  const fromView = Float32Array.from(view);
  const fromLive = Float32Array.from(live);
  h.assert('BUG-08: Float32Array.from(view) carries the noise instead of the raw array',
    fromView.length === live.length &&
    near(fromView[0], spread[0]) &&
    near(fromView[3], spread[3]) &&
    fromView.some((v, i) => v !== fromLive[i]),
    'Float32Array.from read the raw array');

  h.assert('BUG-08: subarray views carry the same noise and the right length',
    view.subarray(1, 3).length === 2 &&
    near(view.subarray(1, 3)[0], spread[1]) &&
    near(view.subarray(1, 3)[1], spread[2]) &&
    near(view.slice(0, 2)[0], spread[0]) &&
    view.slice(0, 2)[0] !== live[0],
    'subarray/slice handed back un-noised samples');

  // Write-then-read has to round-trip, or generated audio is silently dropped.
  view[2] = 0.5;
  h.assert('BUG-08: a written index reads back exactly what was written',
    view[2] === 0.5 && live[2] === 0.5,
    'view[2]=' + view[2] + ' live[2]=' + live[2]);
  view.subarray(4, 6)[0] = 0.75;
  h.assert('BUG-08: a write through a subarray view reaches the parent view',
    view[4] === 0.75 && live[4] === 0.75,
    'a write through subarray() was dropped');
  view.set([0.5, 0.125], 6);
  h.assert('BUG-08: set() reaches the buffer and reads back un-noised',
    view[6] === 0.5 && view[7] === 0.125 && live[7] === 0.125,
    'set() neither reached the buffer nor cleared the noise');

  // The untouched neighbours must still be noised, and identity must be stable.
  h.assert('BUG-08: untouched neighbours stay noised after a write',
    view[0] === indexReads[0] && view[1] === indexReads[1] && view[0] !== live[0],
    'a write cleared the noise on unrelated indices');

  h.assert('BUG-08: the proxy keeps the native view contract',
    buffer.getChannelData(0) === view &&
    view.length === live.length &&
    view instanceof Float32Array,
    'the view lost identity, length or its typed-array surface');

  // BUG-15: only `get`/`getOwnPropertyDescriptor`/`set` were trapped, so a write
  // through the DEFAULT [[DefineOwnProperty]] trap reached the Float32Array
  // without setting `writtenFlags` and `view[7]` read `value + noise` - the
  // proxy's own "a written index reads back exactly what was written" contract,
  // broken by a two-line probe.
  const defineIndex = 5;
  Object.defineProperty(view, defineIndex, {
    value: 0.375, writable: true, enumerable: true, configurable: true
  });
  h.assert('BUG-15: a defineProperty write reads back exactly',
    view[defineIndex] === 0.375 && live[defineIndex] === 0.375 &&
    view[3] === indexReads[3],
    'view[5]=' + view[defineIndex] + ' live[5]=' + live[defineIndex] +
    ' untouched view[3]=' + view[3] + ' (was ' + indexReads[3] + ')');
  // The delete half: a typed-array element is NOT deletable
  // (`Reflect.deleteProperty` answers false), so a trap that marks the index
  // anyway hands the page the RAW sample for an element nothing removed. The
  // probe buffer answers what that index reads while it is still unwritten, so
  // the assertion cannot pass on a noise value that happens to be zero.
  const noiseProbe = new w.AudioBuffer([Float32Array.from(live)]).getChannelData(0);
  const deleteIndex = [0, 3].filter((i) => noiseProbe[i] !== live[i])[0];
  // `delete proxy[i]` throws in strict mode when the trap answers falsish, which
  // is exactly what the native typed array does too (`delete ta[i]` is false), so
  // the probe records the refusal instead of letting it escape the suite.
  let deleteResult = null;
  try {
    deleteResult = delete view[deleteIndex];
  } catch {
    deleteResult = false;
  }
  h.assert('BUG-15: a refused delete never marks the sample written',
    deleteIndex !== undefined && deleteResult === false &&
    view[deleteIndex] === noiseProbe[deleteIndex] &&
    noiseProbe[deleteIndex] !== live[deleteIndex],
    'delete=' + deleteResult + ' index=' + deleteIndex +
    ' view=' + view[deleteIndex] + ' probe=' + noiseProbe[deleteIndex] +
    ' raw=' + live[deleteIndex]);

  // ORACLE-06: `view.buffer` used to BE the live ArrayBuffer, so
  // `new Float32Array(view.buffer)[i]` and `copyFromChannel()` read the real
  // samples and the noise was a one-line detour. The buffer now carries the
  // noised copy, at the same length, while the raw live data stays different.
  const byteView = new Float32Array(view.buffer);
  h.assert('ORACLE-06: the byte-level views carry the noise, not the raw samples',
    view.buffer !== live.buffer &&
    view.buffer.byteLength === live.buffer.byteLength &&
    byteView.length === live.length &&
    byteView.some((v, i) => v !== live[i]) &&
    byteView.every((v, i) => near(v, view[i])) &&
    view.buffer === view.buffer,
    'a page can read the raw samples through getChannelData(0).buffer');
  h.assert('ORACLE-06: the buffer property is stable across reads',
    view.buffer === view.buffer && view.buffer.byteLength === live.buffer.byteLength,
    'the noised snapshot changed between two reads');

  // GAP-03: the descriptor path. Without a `getOwnPropertyDescriptor` trap the
  // proxy's [[GetOwnProperty]] forwarded to the target, so one call -
  // `Object.getOwnPropertyDescriptor(view, i).value` or its plural/Reflect twin -
  // returned the RAW sample while every `view[i]` read was noised.
  {
    const rawIndex = 1;                                    // never written above
    const fromDescriptor = Object.getOwnPropertyDescriptor(view, rawIndex);
    h.assert('GAP-03: a descriptor read is noised like an index read',
      !!fromDescriptor && near(fromDescriptor.value, view[rawIndex]) &&
      fromDescriptor.value !== live[rawIndex],
      'getOwnPropertyDescriptor handed back the raw sample ' + live[rawIndex]);
    const plural = Object.getOwnPropertyDescriptors(view)[rawIndex];
    h.assert('GAP-03: getOwnPropertyDescriptors answers the same noised value',
      !!plural && near(plural.value, view[rawIndex]),
      'the plural descriptor map disagreed with the index read');
    h.assert('GAP-03: Reflect.getOwnPropertyDescriptor answers the same noised value',
      near(Reflect.getOwnPropertyDescriptor(view, rawIndex).value, view[rawIndex]),
      'Reflect bypassed the noise');
    h.assert('GAP-03: the descriptor still looks native',
      fromDescriptor.writable === true && fromDescriptor.enumerable === true &&
      fromDescriptor.configurable === true &&
      Object.keys(view).length === view.length,
      'the synthetic descriptor lost a native flag');
    // Non-index keys keep the target's own-descriptor answer. `length` is a
    // prototype accessor on a typed array, so a native realm answers
    // `undefined` here too - the trap must not invent an own property.
    h.assert('GAP-03: non-index keys keep the native own-descriptor answer',
      Object.getOwnPropertyDescriptor(view, 'length') === undefined &&
      view.length === live.length,
      'the descriptor trap invented an own property');
  }

  // =========================================================================
  // BUG-04 - one language persona, one key, both worlds.
  // =========================================================================
  const languages = w.navigator.languages;
  // R3-06: the native accessor hands back ONE frozen array - stable identity,
  // `Object.isFrozen` true, `push` throws. This assertion used to pin the
  // opposite ("the list is a copy"), which was itself three one-line tells.
  let languagesFrozen = false;
  let languagesPushThrew = false;
  try { languagesFrozen = Object.isFrozen(languages); } catch { languagesFrozen = false; }
  const languagesLengthBeforePush = languages.length;
  try { languages.push('zz-R3'); } catch { languagesPushThrew = true; }
  // A realm that failed to freeze must not carry the probe into the assertions
  // below; drop it again when the push silently succeeded.
  if (!languagesPushThrew && languages.length > languagesLengthBeforePush) languages.pop();
  h.assert('R3-06: navigator.languages is one frozen array, not a fresh copy',
    Array.isArray(languages) && languages.length > 0 &&
    w.navigator.language === languages[0] &&
    w.navigator.languages === languages &&
    languagesFrozen && languagesPushThrew,
    'language/languages disagreed, the list was not frozen, or push() did not throw');
  // R3-06 (second half): `navigator.userAgentData.brands` is a frozen array too -
  // `Object.isFrozen` true and `push` throws in a clean realm, while this shim's
  // was a plain mutable array handed out by identity. Only asserted when the
  // realm carries the surface at all.
  if (w.navigator.userAgentData && Array.isArray(w.navigator.userAgentData.brands)) {
    const brands = w.navigator.userAgentData.brands;
    let brandsFrozen = false;
    let brandsPushThrew = false;
    try { brandsFrozen = Object.isFrozen(brands); } catch { brandsFrozen = false; }
    const brandsLengthBeforePush = brands.length;
    try { brands.push('zz-R3'); } catch { brandsPushThrew = true; }
    if (!brandsPushThrew && brands.length > brandsLengthBeforePush) brands.pop();
    h.assert('R3-06: navigator.userAgentData.brands is frozen and stable',
      brandsFrozen && brandsPushThrew &&
      w.navigator.userAgentData.brands === brands,
      'brands frozen=' + brandsFrozen + ' pushThrew=' + brandsPushThrew);
  }
  // ORACLE-22 changed what "a real tuple" can be: the locale is paired with the
  // zone, and the zone is now pinned to the host zone's own COUNTRY, so the
  // persona language may legitimately BE the host's (a Vietnamese host answers
  // vi-VN, which a fixed foreign-language whitelist rejected as "the host
  // locale"). The invariant the assertion is for is the SHAPE - one well-formed
  // BCP-47 primary tag followed by prefixes of it - not which language was
  // drawn.
  h.assert('BUG-04: the language persona is a real BCP-47 tuple, not the raw host list',
    /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(String(languages[0])) &&
    languages.slice(1).every((tag) => String(languages[0]).indexOf(String(tag)) === 0) &&
    languages.length >= 2,
    'the spoofed list was ' + JSON.stringify(languages));
  // GAP-58: `language`/`languages` are enumerable accessors on the native
  // Navigator.prototype (measured on Chromium 156), so the shim has to be too -
  // a non-enumerable shadow is missing from `Object.keys(Navigator.prototype)`.
  // What must NOT happen is the property appearing as an OWN property of the
  // navigator instance: that is the one-line oracle this assertion is for.
  h.assert('BUG-04: language/languages live on Navigator.prototype with native flags',
    Object.getOwnPropertyNames(w.navigator).length === 0 &&
    (() => {
      const desc = Object.getOwnPropertyDescriptor(navProto, 'languages');
      const lang = Object.getOwnPropertyDescriptor(navProto, 'language');
      return !!desc && !!lang &&
        desc.enumerable === true && lang.enumerable === true &&
        desc.configurable === true && lang.configurable === true &&
        typeof desc.get === 'function' && typeof lang.get === 'function';
    })(),
    'an own language shadow is a one-line oracle, and a non-enumerable one is a tell');

  // The worker realm must repeat the SPOOFED list, not the host one.
  h.assert('BUG-04: the worker persona repeats the spoofed language list',
    injectorCode.includes('ssNavLanguages') &&
    injectorCode.includes('ssNavLanguages.slice()'),
    'the worker shim still copies the real navigator.languages');

  // ISOLATED mirror: the same record, the same seed, so both worlds agree. The
  // language table itself moved into core/persona.js (ORACLE-02), which is what
  // keeps the locale and the timezone from being drawn independently.
  const personaCode = stripJsComments(h.read('core/persona.js'));
  h.assert('BUG-04: the ISOLATED mirror derives the persona from the same record',
    navigatorCode.includes('ssCreatePersona(navSeed') &&
    navigatorCode.includes('persona.languages') &&
    personaCode.includes('LOCALE_ZONES') &&
    navigatorCode.includes("defineGetter(navTarget, \"language\"") &&
    navigatorCode.includes("defineGetter(navTarget, \"languages\"") &&
    !navigatorCode.includes(':nav:langorder'),
    'hooks_navigator.js still rotates the real list');

  const isolatedLangs = runIsolatedNavigator(h);
  h.assert('BUG-04: MAIN and ISOLATED agree on the spoofed languages',
    JSON.stringify(isolatedLangs.languages) === JSON.stringify(languages) &&
    isolatedLangs.language === w.navigator.language,
    'MAIN=' + JSON.stringify(languages) + ' ISOLATED=' + JSON.stringify(isolatedLangs));

  // `shuffleLanguages` is the toggle the Options page renders for this exact
  // behaviour. It was read only by the ISOLATED copy - which no page can
  // observe - so switching it off changed nothing the user could see. Both
  // worlds must honour it: MAIN through the install condition, ISOLATED through
  // the same one, so turning it off leaves the real locale in place in both.
  const untouched = runIsolatedNavigator(h, false);
  h.assert('BUG-04: shuffleLanguages off leaves the real locale in the ISOLATED mirror',
    untouched.language === 'de-DE' &&
    JSON.stringify(untouched.languages) === JSON.stringify(['de-DE', 'de']),
    'the mirror still spoofed ' + JSON.stringify(untouched));
  // ORACLE-04 widened this: `shuffleLanguages` used to gate ONLY the navigator
  // accessors, so switching it off left Intl answering a locale the navigator no
  // longer reported. One predicate now decides both surfaces.
  h.assert('BUG-04: shuffleLanguages gates the MAIN-world installs too',
    /if \(languageSpoofEnabled\) \{[\s\S]{0,400}defineProperty\(navProto, 'languages'/.test(injectorCode) &&
    /const languageSpoofEnabled = [\s\S]{0,240}shuffleLanguages !== false/.test(injectorCode),
    'the page-visible install ignored the toggle the Options page renders');

  // =========================================================================
  // IMP-04 - Intl resolvedOptions must agree with navigator.language.
  // =========================================================================
  // Intl is a vm built-in, not a property of the sandbox object, so it has to be
  // exercised from INSIDE the realm the injector patched.
  const dtfOptions = runInContext(
    'new Intl.DateTimeFormat().resolvedOptions()', w);
  const nfOptions = runInContext(
    'new Intl.NumberFormat().resolvedOptions()', w);
  h.assert('IMP-04: both default Intl formatters report the navigator locale',
    dtfOptions.locale === w.navigator.language && nfOptions.locale === w.navigator.language,
    'DateTimeFormat=' + dtfOptions.locale + ' NumberFormat=' + nfOptions.locale);
  // BUG-17: an explicitly requested locale (even the host default) is never
  // rewritten to the persona.
  const explicitOptions = runInContext(
    'new Intl.NumberFormat("en-US").resolvedOptions()', w);
  h.assert('BUG-17: an explicit host-default locale is reported unchanged',
    explicitOptions.locale === 'en-US',
    'explicit en-US reported ' + explicitOptions.locale);
  h.assert('IMP-04: the reported calendar and numbering system are coherent',
    dtfOptions.calendar === 'gregory' && dtfOptions.numberingSystem === 'latn' &&
    nfOptions.numberingSystem === 'latn',
    'a locale was reported beside a calendar/numberingSystem it cannot have');

  // =========================================================================
  // IMP-05 - the display-capability media families.
  // =========================================================================
  const answer = (query) => w.matchMedia(query).matches;
  const gamutRows = [
    ['(color-gamut: srgb)', true],
    ['(color-gamut: p3)', w.devicePixelRatio > 1],
    ['(color-gamut: rec2020)', false],
    ['(dynamic-range: standard)', true],
    ['(dynamic-range: high)', w.devicePixelRatio > 1],
    ['(forced-colors: none)', true],
    ['(inverted-colors: none)', true]
  ];
  const wrongRows = gamutRows
    .filter(([query, expected]) => answer(query) !== expected)
    .map(([query, expected]) => query + ' expected ' + expected + ' got ' + answer(query));
  h.assert('IMP-05: the new media families answer from the spoofed panel',
    wrongRows.length === 0,
    wrongRows.join('; '));
  h.assert('IMP-05: color-gamut and dynamic-range track the spoofed pixel ratio',
    injectorCode.includes('narrowColorGamut') &&
    injectorCode.includes('ssSpoofedPixelRatio') &&
    injectorCode.includes("'color-gamut:p3'"),
    'the display families are not derived from devicePixelRatio');
  h.assert('IMP-05: CSS.supports answers the same profile as matchMedia',
    w.CSS.supports('color-gamut', 'p3') === w.matchMedia('(color-gamut: p3)').matches &&
    w.CSS.supports('(prefers-reduced-data: reduce)') ===
      w.matchMedia('(prefers-reduced-data: reduce)').matches,
    'the two CSS entry points disagree, which is itself an oracle');

  // =========================================================================
  // IMP-03 - speech voices follow the persona.
  // =========================================================================
  const voices = w.speechSynthesis.getVoices();
  // GAP-58: enumerable, like the native method it replaces (measured on
  // Chromium 156). The instance must still carry no own property.
  h.assert('IMP-03: getVoices is patched on SpeechSynthesis.prototype',
    Object.getOwnPropertyNames(w.speechSynthesis).length === 0 &&
    Object.getOwnPropertyDescriptor(w.SpeechSynthesis.prototype, 'getVoices').enumerable === true,
    'the voice hook landed on the instance, or hid the name natively lists');
  h.assert('IMP-03: a Windows persona only hears Windows voices',
    voices.length > 0 && voices.length < 4 &&
    voices.every((voice) => voice.name.indexOf('Microsoft') === 0) &&
    voices.every((voice) => voice.name !== 'Samantha'),
    'voices=' + JSON.stringify(voices.map((v) => v.name)));
  h.assert('IMP-03: the voice order is deterministic across reads',
    JSON.stringify(w.speechSynthesis.getVoices().map((v) => v.name)) ===
      JSON.stringify(voices.map((v) => v.name)),
    'two enumerations of an unchanged list disagreed');
  h.assert('IMP-03: the voice shim is registered with the toString guard',
    injectorCode.includes("registerNative(window.SpeechSynthesis") &&
    injectorCode.includes("'getVoices'"),
    'getVoices would still print its hook source');

  // =========================================================================
  // GAP-05 - a patch that changes only descriptor flags is a pure tell.
  // `document.hidden` / `visibilityState` were re-defined with the REAL values
  // and `enumerable: false` (native: enumerable), so `Object.keys(
  // Document.prototype)` lost exactly those two names while nothing was
  // protected. `navigator.webdriver` did change a value but also dropped the
  // native enumerable flag.
  // =========================================================================
  {
    const docProto = w.Document.prototype;
    const hiddenDesc = Object.getOwnPropertyDescriptor(docProto, 'hidden');
    const visDesc = Object.getOwnPropertyDescriptor(docProto, 'visibilityState');
    h.assert('GAP-05: document.hidden/visibilityState keep their native shape',
      !!hiddenDesc && hiddenDesc.enumerable === true &&
      !!visDesc && visDesc.enumerable === true &&
      Object.keys(docProto).indexOf('hidden') !== -1 &&
      Object.keys(docProto).indexOf('visibilityState') !== -1,
      'a visibility accessor was re-defined with a non-native descriptor');
    const wdDesc = Object.getOwnPropertyDescriptor(navProto, 'webdriver');
    h.assert('GAP-05: navigator.webdriver keeps the native enumerable flag',
      !!wdDesc && wdDesc.enumerable === true,
      'webdriver enumerable=' + (wdDesc && wdDesc.enumerable));
    const posProto = w.GeolocationPosition.prototype;
    const toJsonDesc = Object.getOwnPropertyDescriptor(posProto, 'toJSON');
    h.assert('GAP-05: GeolocationPosition.toJSON keeps the native enumerable flag',
      !!toJsonDesc && toJsonDesc.enumerable ===
        Object.getOwnPropertyDescriptor({ toJSON () {} }, 'toJSON').enumerable,
      'toJSON enumerable=' + (toJsonDesc && toJsonDesc.enumerable));
  }

  // =========================================================================
  // IMP-02 - module workers must be shimmed, not passed through.
  // =========================================================================
  h.assert('IMP-02: the module pass-through is gone',
    !injectorCode.includes('if (isModule) return new Orig(url, options);') &&
    injectorCode.includes("'import ' + JSON.stringify(absolute) + ';'") &&
    injectorCode.includes("Object.assign({}, options || {}, { type: 'module' })"),
    'a module worker still reaches the page realm unshimmed');

  new w.Worker('./module-worker.js', { type: 'module', name: 'worker-1' });
  const moduleCall = main.captured.workers[main.captured.workers.length - 1];
  const moduleBootstrap = main.captured.blobs.length
    ? main.captured.blobs[main.captured.blobs.length - 1].__parts.join('')
    : '';
  h.assert('IMP-02: a module worker gets an `import` bootstrap and keeps its options',
    !!moduleCall && /^blob:/.test(String(moduleCall.url)) &&
    moduleCall.options.type === 'module' &&
    moduleCall.options.name === 'worker-1' &&
    moduleBootstrap.indexOf('import "blob:') === 0 &&
    moduleBootstrap.indexOf('import "https://ws-a.test/module-worker.js";') > 0,
    'module worker bootstrap was ' + JSON.stringify(moduleBootstrap.slice(0, 80)));
  // GAP-02: a module's imports evaluate in source order, so the shim module
  // must come FIRST. It used to be appended after the page's import, which let
  // the page module read the real navigator on its first line.
  h.assert('GAP-02: the shim module is imported before the page module',
    moduleBootstrap.indexOf('import "blob:') <
      moduleBootstrap.indexOf('import "https://ws-a.test/module-worker.js";'),
    'module bootstrap ran the page before the shim');

  new w.Worker('./classic-worker.js', { name: 'worker-2' });
  const classicCall = main.captured.workers[main.captured.workers.length - 1];
  const classicBootstrap = main.captured.blobs[main.captured.blobs.length - 1].__parts.join('');
  h.assert('IMP-02: a classic worker still gets importScripts and its own options',
    classicBootstrap.indexOf('importScripts("https://ws-a.test/classic-worker.js");') !== -1 &&
    classicCall.options.type === undefined &&
    classicCall.options.name === 'worker-2',
    'classic worker bootstrap was ' + JSON.stringify(classicBootstrap.slice(0, 80)));
  // GAP-02: `importScripts` runs the page's whole script before returning, so
  // the shim has to be the first statement of the bootstrap, not the last.
  h.assert('GAP-02: the classic shim body runs before importScripts',
    classicBootstrap.indexOf('importScripts(') >
      classicBootstrap.indexOf('navigator'),
    'the classic bootstrap still calls importScripts first');

  // =========================================================================
  // GAP-26 / GAP-59 - the realm must publish nothing about itself.
  // =========================================================================
  // Both of these used to be checked by reaching into `window.__ssRealm` and
  // reading `installed`, `brand`, `mark` and `realNav`. GAP-59 deleted that
  // object precisely because a page could do the same thing, so the old
  // assertions were reading the leak they were supposed to prevent. The check is
  // now the one a fingerprinter actually runs: walk every own property of the
  // window and see whether any of it names this extension or answers a host
  // value the persona replaced.
  {
    const windowNames = Object.getOwnPropertyNames(main.innerGlobal);
    h.assert('GAP-26: the window carries no realm record at all',
      windowNames.indexOf('__ssRealm') === -1 &&
      !windowNames.some((n) => /realm|shapeshift/i.test(n)),
      'window still names the realm: ' +
        windowNames.filter((n) => /realm|shapeshift/i.test(n)).join(', '));

    // The captured base was a PLAIN OBJECT of pre-patch readings, so that is the
    // shape searched for: any plain (non-interface) object hanging off the window
    // that answers the host's 8 cores and 8 GB. Deliberately not a scan of every
    // window property - the persona legitimately picks 8 cores on a windows
    // profile, and the patched `navigator` is an interface instance whose
    // prototype is Navigator.prototype, not Object.prototype. Checked by VALUE,
    // so renaming a field is not a fix.
    const isPlainRecord = (value) => {
      if (!value || typeof value !== 'object') return false;
      const proto = Object.getPrototypeOf(value);
      return proto === Object.prototype || proto === null;
    };
    const leaked = [];
    windowNames.forEach((key) => {
      let value = null;
      try { value = main.innerGlobal[key]; } catch (_) { return; }
      if (!isPlainRecord(value)) return;
      let cores = null;
      let memory = null;
      try { cores = value.hardwareConcurrency; } catch (_) { cores = null; }
      try { memory = value.deviceMemory; } catch (_) { memory = null; }
      if (cores === 8 && memory === 8) leaked.push(key);
    });
    h.assert('GAP-26: no plain record on the window carries the pre-patch readings',
      leaked.length === 0,
      'a captured base of host values is reachable through ' + leaked.join(', '));

    h.assert('GAP-26: the captured base lives in this file as a closure variable',
      injectorCode.includes('let realNavBase = null;') &&
      !/realm\.realNav/.test(injectorCode),
      'the base is still stored on a page-visible object');
  }

  // =========================================================================
  // GAP-29 - OffscreenCanvas.convertToBlob exported the drawn pixels.
  // =========================================================================
  {
    // The same drawing in an UNPATCHED realm is the reference: with the hook in
    // place the bytes must differ from what was drawn, and the difference must
    // be the noise rather than the canvas being left mutated.
    const unpatched = installInjector(h.ROOT);
    const drawn = await exportOffscreen(unpatched.sandbox, 8, 4);
    const exported = await exportOffscreen(w, 8, 4);
    h.assert('GAP-29: convertToBlob exports noised bytes, not the drawn ones',
      exported.digest !== drawn.digest,
      'the exported PNG bytes were the pristine rasterisation ' + exported.digest);
    const second = await exportOffscreen(w, 8, 4);
    h.assert('GAP-29: two exports of one canvas agree and neither accumulates noise',
      second.digest === exported.digest,
      'a second export returned ' + second.digest + ' after ' + exported.digest);
    h.assert('GAP-29: the canvas is left exactly as the page drew it',
      JSON.stringify(Array.from(second.canvas.__pixels)) ===
        JSON.stringify(Array.from(drawn.canvas.__pixels)),
      'the backing store kept the noised pixels after the export');
    const exportCall = w.captured.offscreenExports[w.captured.offscreenExports.length - 1];
    h.assert('GAP-29: convertToBlob forwards the caller’s encode options',
      !!exportCall && exportCall.type === 'image/webp' && exportCall.quality === 0.4,
      'the encoder was called with ' + JSON.stringify(exportCall));
    const convertSource = runInContext(
      'Function.prototype.toString.call(OffscreenCanvas.prototype.convertToBlob)', w);
    h.assert('GAP-29: convertToBlob keeps the native shape',
      w.OffscreenCanvas.prototype.convertToBlob.name === 'convertToBlob' &&
      w.OffscreenCanvas.prototype.convertToBlob.length === 0 &&
      convertSource === 'function convertToBlob() { [native code] }',
      'convertToBlob reports name=' + w.OffscreenCanvas.prototype.convertToBlob.name +
      ' length=' + w.OffscreenCanvas.prototype.convertToBlob.length +
      ' source=' + convertSource);
  }

  // =========================================================================
  // GAP-30 - toBlob dropped its third argument, so `quality` was ignored.
  // =========================================================================
  {
    const canvas = new w.HTMLCanvasElement();
    canvas.toBlob(function () {}, 'image/jpeg', 0.1);
    const call = w.captured.toBlobCalls[w.captured.toBlobCalls.length - 1];
    h.assert('GAP-30: toBlob forwards type and quality to the real encoder',
      !!call && call.type === 'image/jpeg' && call.quality === 0.1,
      'the encoder saw ' + JSON.stringify(call));
    h.assert('GAP-30: toBlob still forwards the callback in first position',
      !!call && call.argCount === 3,
      'the native method was called with ' + (call && call.argCount) + ' arguments');
  }

  // =========================================================================
  // GAP-31 - the worker constructors were never registered as natives.
  // =========================================================================
  {
    const pairs = [
      ['Worker', w.Worker],
      ['SharedWorker', w.SharedWorker]
    ];
    const wrongShape = pairs.filter(([key, ctor]) => {
      // Chromium 156 reports `length === 1` for both IDL constructors
      // (`new Worker(url, optional options)`), and `name` is the interface name.
      const desc = Object.getOwnPropertyDescriptor(w, key);
      return !ctor || ctor.name !== key || ctor.length !== 1 ||
        !desc || desc.enumerable !== false || desc.configurable !== true ||
        desc.writable !== true;
    }).map(([key]) => key);
    h.assert('GAP-31: the worker constructors keep their native name, arity and descriptor',
      wrongShape.length === 0,
      'still non-native: ' + wrongShape.join(', ') + ' (names ' +
        pairs.map(([key, ctor]) => key + '=' + (ctor && ctor.name) + '/' + (ctor && ctor.length)).join(' ') + ')');

    const sources = pairs.map(([key]) => {
      try { return key + '=' + runInContext('Function.prototype.toString.call(' + key + ')', w); } catch (_) { return key + '=threw'; }
    });
    const leakedSource = sources.filter((line) => line.indexOf('[native code]') === -1 ||
      line.indexOf('importScripts') !== -1 || line.indexOf('arguments') !== -1);
    h.assert('GAP-31: String(Worker) and String(SharedWorker) answer the native source',
      leakedSource.length === 0,
      sources.join(' | '));

    // The wrapper still has to BE the constructor a worker comes from, or the
    // shape would match by giving up on the patch.
    const probe = new w.Worker('./probe-worker.js');
    h.assert('GAP-31: the wrapped constructor is still the one that builds workers',
      Object.getPrototypeOf(probe) === w.Worker.prototype &&
      w.captured.workers.length > 0 &&
      /^blob:/.test(String(w.captured.workers[w.captured.workers.length - 1].url)),
      'a constructed worker did not go through the shim bootstrap');
  }

  // =========================================================================
  // GAP-32 - the getStats and onicecandidate shims printed their own source.
  // =========================================================================
  {
    const rtcpProto = w.RTCPeerConnection.prototype;
    const getStats = rtcpProto.getStats;
    const iceDescriptor = Object.getOwnPropertyDescriptor(rtcpProto, 'onicecandidate');
    const getStatsSource = runInContext(
      'Function.prototype.toString.call(RTCPeerConnection.prototype.getStats)', w);
    const iceGetSource = runInContext(
      'String(Function.prototype.toString.call(' +
      'Object.getOwnPropertyDescriptor(RTCPeerConnection.prototype, "onicecandidate").get))', w);
    const iceSetSource = runInContext(
      'String(Function.prototype.toString.call(' +
      'Object.getOwnPropertyDescriptor(RTCPeerConnection.prototype, "onicecandidate").set))', w);
    h.assert('GAP-32: getStats reports the native name and source',
      getStats.name === 'getStats' &&
      getStatsSource === 'function getStats() { [native code] }',
      'name=' + getStats.name + ' source=' + getStatsSource);
    h.assert('GAP-32: the onicecandidate pair reports the native accessor shape',
      !!iceDescriptor && typeof iceDescriptor.get === 'function' &&
      typeof iceDescriptor.set === 'function' &&
      iceDescriptor.get.name === 'get onicecandidate' &&
      iceDescriptor.set.name === 'set onicecandidate' &&
      iceDescriptor.get.length === 0 && iceDescriptor.set.length === 1 &&
      // GAP-57: Chromium 156 prints an accessor WITH the `function` keyword -
      // measured with @playwright/test against the shipped build - so the
      // registry's output has to match that byte for byte. R3-04: a native
      // SETTER prints no parameter list at all - the `(v)` this branch used to
      // emit was one expression away from naming the extension.
      iceGetSource === 'function get onicecandidate() { [native code] }' &&
      iceSetSource === 'function set onicecandidate() { [native code] }',
      'get=' + (iceDescriptor && iceDescriptor.get && iceDescriptor.get.name) +
      ' set=' + (iceDescriptor && iceDescriptor.set && iceDescriptor.set.name) +
      ' src=' + iceGetSource);
    h.assert('GAP-32: the onicecandidate descriptor flags stay native',
      !!iceDescriptor && iceDescriptor.enumerable === true &&
      iceDescriptor.configurable === true,
      'enumerable=' + (iceDescriptor && iceDescriptor.enumerable) +
      ' configurable=' + (iceDescriptor && iceDescriptor.configurable));
    const probePc = new w.RTCPeerConnection({});
    const iceHandler = function onIce () {};
    probePc.onicecandidate = iceHandler;
    h.assert('GAP-32: the onicecandidate accessor pair still round-trips a handler',
      probePc.onicecandidate === iceHandler,
      'the masked setter or the getter stopped reporting the page handler');
  }

  // =========================================================================
  // GAP-46 - the worker shim builder stayed on `window` after install.
  // =========================================================================
  {
    const builderType = runInContext('typeof globalThis.ssBuildWorkerShim', w);
    h.assert('GAP-46: the worker shim builder does not survive the install',
      builderType === 'undefined' && !('ssBuildWorkerShim' in w),
      'a page can still call the builder: typeof=' + builderType);
    // Removing it must not cost the patch: the classic and module paths were
    // already driven above from the captured string, so the shim text is proved
    // present in the bootstrap the page's own worker runs.
    const lastBootstrap = w.captured.blobs.length
      ? w.captured.blobs[w.captured.blobs.length - 1].__parts.join('')
      : '';
    h.assert('GAP-46: the worker patch still runs its shim without the builder',
      lastBootstrap.indexOf('hardwareConcurrency') !== -1 &&
      lastBootstrap.indexOf('importScripts(') !== -1,
      'the bootstrap lost the persona: ' + JSON.stringify(lastBootstrap.slice(0, 80)));
  }

  // =========================================================================
  // GAP-47 - statistics from an opaque origin were dropped by postMessage.
  // `postMessage(data, 'null')` throws `SyntaxError: Invalid target origin
  // 'null'`, so a data:/srcdoc frame's canvas reads never reached the counters.
  // IMP-16 moved the counts onto the private port, which has no target origin at
  // all - so the opaque case is now covered by construction, and both halves are
  // asserted here: the counts arrive, and nothing is posted on the window.
  // =========================================================================
  {
    const opaque = installInjector(h.ROOT, undefined, 'null');
    opaque.dispatch();
    new w.CanvasRenderingContext2D().getImageData(0, 0, 2, 2);
    new opaque.sandbox.CanvasRenderingContext2D().getImageData(0, 0, 2, 2);
    // The bridge batches for STAT_FLUSH_MS (500 ms) before it sends.
    await new Promise((resolve) => setTimeout(resolve, 900));
    const statPosts = (realm) => realm.statMessages.filter(
      (data) => data && data.type === 'SS_STAT');
    const topPost = statPosts(main).pop();
    const opaquePost = statPosts(opaque).pop();
    h.assert('GAP-47: an opaque frame delivers its counts over the private port',
      !!opaquePost && !!opaquePost.counts && opaquePost.counts.canvasReads > 0,
      'received ' + JSON.stringify(opaquePost));
    h.assert('GAP-47: a frame with a real origin delivers the same way',
      !!topPost && !!topPost.counts && topPost.counts.canvasReads > 0,
      'received ' + JSON.stringify(topPost));
    h.assert('GAP-47: neither frame posts a counter on the window any more',
      opaque.posted.concat(main.posted).every(
        (entry) => !entry.data || entry.data.type !== 'SS_STAT'),
      'a counter still crossed the page-visible window');
  }

  // =========================================================================
  // IMP-16 - the bridge was the page's own window.
  // `window.postMessage({type:'SS_STAT'})` and `{type:'HOOK_STATUS'}` are
  // readable by ONE `message` listener anywhere in the page, and the handshake
  // published the `seed` and the whole `config` the same way: a site could
  // identify the extension, name the surfaces that failed to install, and read
  // the key every spoofed value is derived from. The traffic now crosses a
  // transferred `MessagePort` whose other end is a closure variable, so the page
  // holds no end of it. This is the regression test: a page listener records
  // NOTHING while the MAIN world still installs from the config and the counters
  // still arrive.
  // =========================================================================
  {
    const realm = installInjector(h.ROOT);
    // The page's own listener, registered before the handshake and never removed.
    const pageSaw = [];
    realm.sandbox.__messageListeners.push((event) => { pageSaw.push(event.data); });
    realm.dispatch();
    const canvas = new realm.sandbox.CanvasRenderingContext2D();
    canvas.getImageData(0, 0, 2, 2);
    canvas.getImageData(0, 0, 2, 2);
    await new Promise((resolve) => setTimeout(resolve, 900));

    h.assert('IMP-16: the page message listener observes nothing at all',
      pageSaw.length === 0,
      'the page was handed ' + JSON.stringify(pageSaw.slice(0, 2)));
    h.assert('IMP-16: the handshake carries no config and no seed',
      realm.posted.every((entry) => {
        const data = entry.data || {};
        return data.config === undefined && data.seed === undefined &&
          data.counts === undefined && data.surfaces === undefined;
      }),
      'a window post still carried bridge payload: ' + JSON.stringify(realm.posted.slice(0, 2)));
    h.assert('IMP-16: the MAIN world still receives the config and installs',
      realm.logs.indexOf('[shapeshift][page] All hooks installed successfully') !== -1,
      'the install never ran: ' + JSON.stringify(realm.logs.slice(-3)));
    const counts = realm.statMessages.filter(
      (data) => data && data.type === 'SS_STAT' && data.counts);
    h.assert('IMP-16: the counters still reach this world over the port',
      counts.length > 0 && counts[counts.length - 1].counts.canvasReads > 0,
      'no SS_STAT arrived: ' + JSON.stringify(realm.statMessages));
    // The forged window message is inert: the config only exists on the port, so
    // a page that self-posts a complete payload installs nothing and cannot even
    // consume the one-shot latch (GAP-01's direction, kept).
    const forged = installInjector(h.ROOT);
    forged.sandbox.postMessage({
      type: 'SS_INIT_PAGE_HOOKS',
      protocol: 1,
      config: CONFIG,
      seed: SEED
    }, 'https://ws-a.test');
    h.assert('IMP-16: a page-forged handshake installs nothing',
      forged.logs.indexOf('[shapeshift][page] All hooks installed successfully') === -1 &&
      forged.statMessages.length === 0,
      'a forged window message reached the injector');
    // The port is the only ingress, so the latch is still free for the real one.
    forged.dispatch();
    h.assert('IMP-16: the genuine handshake still lands after a forged one',
      forged.logs.indexOf('[shapeshift][page] All hooks installed successfully') !== -1,
      'the forged message consumed the latch: ' + JSON.stringify(forged.logs.slice(-3)));
  }

  // =========================================================================
  // B01: the page can steal the transferred port and call the exposed MAIN
  // receiver, but cannot produce the keyed SHA-256 proof. A forged port config
  // or receiver call leaves the install latch free for the genuine delivery.
  // =========================================================================
  {
    const realm = installInjector(h.ROOT);
    const pair = makePortPair();
    realm.sandbox.__onmessage({
      source: realm.innerGlobal,
      origin: realm.sandbox.location.origin,
      data: { type: 'SS_INIT_PAGE_HOOKS', protocol: 1 },
      ports: [pair.remote]
    });
    pair.local.postMessage({
      type: 'SS_CONFIG',
      protocol: 1,
      config: completeConfig({ debug: true }),
      seed: SEED
    });
    const payload = {
      protocol: 1,
      config: completeConfig({ debug: true }),
      seed: SEED
    };
    const refused = realm.innerGlobal.ssDeliverPageHooks(payload, '0'.repeat(64));
    h.assert('B01: forged port config and a forged receiver proof cannot latch the install',
      refused && refused.accepted === false && refused.reason === 'proof' &&
      realm.logs.indexOf('[shapeshift][page] All hooks installed successfully') === -1 &&
      realm.logs.filter((line) => line.indexOf('Initializing page-world hooks') !== -1).length === 0,
      'forged delivery was accepted: ' + JSON.stringify(refused));
    realm.dispatch();
    h.assert('B01: the genuine signed delivery still installs after forgery',
      realm.logs.indexOf('[shapeshift][page] All hooks installed successfully') !== -1,
      'forged receiver call consumed the latch: ' + JSON.stringify(realm.logs.slice(-3)));
    // Reordered keys inside a nested config object must not invalidate the
    // proof: Chromium's message/executeScript transport is free to reorder them.
    const nestedRealm = installInjector(h.ROOT);
    const nestedConfig = completeConfig({ debug: true, nestedProof: { b: 2, a: 1 } as any });
    const ordered = Object.assign({}, nestedConfig, { nestedProof: { a: 1, b: 2 } });
    const nestedPayload = { protocol: 1, config: ordered as any, seed: SEED };
    const nestedResult = nestedRealm.innerGlobal.ssDeliverPageHooks(nestedPayload, mainConfigProof(nestedPayload));
    h.assert('B01: nested key order does not change the config proof', nestedResult.accepted === true,
      JSON.stringify(nestedResult));

  }

  // =========================================================================
  // GAP-48 - four arities disagreed with the platform's.
  // Measured in the repo's Playwright Chromium (HeadlessChrome/156.0.8078.4):
  // CSS.supports 1, HTMLCanvasElement.prototype.toBlob 1, MediaCapabilities
  // .prototype.decodingInfo 1, the devicePixelRatio setter 1 and its getter 0.
  // =========================================================================
  {
    const dprDescriptor = Object.getOwnPropertyDescriptor(w, 'devicePixelRatio');
    const arities = [
      ['CSS.supports', w.CSS.supports.length, 1],
      ['HTMLCanvasElement.prototype.toBlob', w.HTMLCanvasElement.prototype.toBlob.length, 1],
      ['MediaCapabilities.prototype.decodingInfo',
        w.MediaCapabilities.prototype.decodingInfo.length, 1],
      ['devicePixelRatio setter', dprDescriptor && dprDescriptor.set &&
        dprDescriptor.set.length, 1],
      ['devicePixelRatio getter', dprDescriptor && dprDescriptor.get &&
        dprDescriptor.get.length, 0]
    ];
    const wrongArities = arities
      .filter(([, actual, native]) => actual !== native)
      .map(([label, actual, native]) => label + '=' + actual + ' (native ' + native + ')');
    h.assert('GAP-48: the patched arities match the ones Chromium reports',
      wrongArities.length === 0,
      wrongArities.join(', '));
    // BUG-12: `[Replaceable] readonly attribute double devicePixelRatio` is NOT
    // read-only. Natively `window.devicePixelRatio = 3` replaces the accessor
    // with an own data property and every later read answers 3; the shim's no-op
    // setter left the spoof in place, so a one-line probe separated the patched
    // window from a clean one and page code that stubs the value was broken.
    const beforeReplace = w.devicePixelRatio;
    w.devicePixelRatio = 3;
    const replacedDescriptor = Object.getOwnPropertyDescriptor(w, 'devicePixelRatio');
    h.assert('BUG-12: assigning devicePixelRatio replaces the accessor, as [Replaceable] does',
      w.devicePixelRatio === 3 && beforeReplace !== 3 &&
      !!replacedDescriptor && replacedDescriptor.value === 3 &&
      replacedDescriptor.writable === true && replacedDescriptor.enumerable === true &&
      replacedDescriptor.configurable === true,
      'value=' + JSON.stringify(w.devicePixelRatio) +
      ' descriptor=' + JSON.stringify(replacedDescriptor));
    delete w.devicePixelRatio;
    h.assert('GAP-48: the narrowed signatures still answer every call shape',
      typeof w.CSS.supports('color-gamut', 'p3') === 'boolean' &&
      typeof w.CSS.supports('(prefers-reduced-data: reduce)') === 'boolean' &&
      /powerEfficient/.test(JSON.stringify(Object.keys(
        await w.navigator.mediaCapabilities.decodingInfo({ type: 'file', video: {} })
      ))),
      'the one-parameter signatures stopped handling the two-argument forms');
  }

  // =========================================================================
  // PROP-01..06 - audit round 5: the tells one expression could read.
  // =========================================================================
  // PROP-01: the long zone label the Date hook substitutes was published as an
  // ENUMERABLE `ssDateZoneLabel` on the page window. Listing it in
  // core/stealth.js concealed nothing - that sweep runs in the ISOLATED world
  // while the injector installs in MAIN - so `Object.keys(window).filter(k =>
  // k.includes('ss'))` named the extension outright. The value is closure state
  // now, and both readers of it (the Date substitution and the worker persona)
  // still have to agree.
  {
    const enumerableSs = runInContext(
      'Object.keys(globalThis).filter(function (k) { return /^ss[A-Za-z0-9_]*$/.test(k); })' +
      '.join(",")', w);
    h.assert('PROP-01: no enumerable ss* name survives on the page window',
      enumerableSs === '',
      'Object.keys(window) still names ' + enumerableSs);
    h.assert('PROP-01: the zone label is not a window property at all',
      runInContext('"ssDateZoneLabel" in globalThis || ' +
        'typeof globalThis.ssDateZoneLabel !== "undefined"', w) === false &&
      !injectorCode.includes('globalThis.ssDateZoneLabel'),
      'window.ssDateZoneLabel is still published');
    // The value must still reach the page's own Date, and the worker realm has
    // to be handed the SAME label - otherwise the two worlds disagree about the
    // zone in exactly the way GAP-70 closed.
    const dateText = runInContext('new Date(1234567890123).toString()', w);
    const dateLabel = (/\(([^()]*)\)\s*$/.exec(String(dateText)) || [])[1];
    const workerBootstrap = w.captured.blobs.length
      ? w.captured.blobs[w.captured.blobs.length - 1].__parts.join('')
      : '';
    h.assert('PROP-01: the label is a closure value that still reaches both readers',
      typeof dateLabel === 'string' && dateLabel.length > 0 &&
      workerBootstrap.indexOf(JSON.stringify(dateLabel)) !== -1,
      'date=' + JSON.stringify(dateText) + ' workerPersona=' +
        JSON.stringify((/var P=(\{[^;]*\});/.exec(workerBootstrap) || [])[1]));
  }

  // PROP-02: `addEventListener`/`removeEventListener` were patched on
  // EventTarget.prototype but never registered with the toString guard, so the
  // two most-inherited functions in the platform printed the hook body - the
  // ICE gate, the `blockIPLeak` policy and the wrapper - through one
  // `String(EventTarget.prototype.addEventListener)`.
  {
    const clean = installInjector(h.ROOT);
    const cleanNames = Object.getOwnPropertyNames(clean.sandbox.EventTarget.prototype).sort();
    const patchedNames = Object.getOwnPropertyNames(w.EventTarget.prototype).sort();
    h.assert('PROP-02: the listener shims sit on EventTarget.prototype, not on the connection',
      JSON.stringify(patchedNames) === JSON.stringify(cleanNames) &&
      Object.getOwnPropertyNames(w.RTCPeerConnection.prototype).indexOf('addEventListener') === -1,
      'EventTarget.prototype gained ' +
        JSON.stringify(patchedNames.filter((k) => cleanNames.indexOf(k) === -1)) +
        ' and RTCPeerConnection.prototype carries ' +
        JSON.stringify(Object.getOwnPropertyNames(w.RTCPeerConnection.prototype)));
    const listenerShapes = ['addEventListener', 'removeEventListener'].map((key) => {
      const fn = w.EventTarget.prototype[key];
      return {
        key: key,
        name: fn.name,
        length: fn.length,
        source: runInContext(
          'Function.prototype.toString.call(EventTarget.prototype.' + key + ')', w)
      };
    });
    const wrongShapes = listenerShapes.filter((shape) =>
      shape.name !== shape.key || shape.length !== 2 ||
      shape.source !== 'function ' + shape.key + '() { [native code] }');
    h.assert('PROP-02: both listener shims answer the native name, arity and source',
      wrongShapes.length === 0,
      wrongShapes.map((s) => s.key + ' name=' + s.name + ' length=' + s.length +
        ' source=' + s.source).join(' | '));
  }

  // PROP-03: a WebGL canvas has no 2d context, so `toDataURL()`/`toBlob()` fell
  // through to the real drawing buffer and exported a pristine GPU frame -
  // `const gl = c.getContext('webgl'); gl.drawArrays(...); c.toBlob(cb)` was a
  // complete render fingerprint with no hooked API on the path.
  const glCanvas = new w.HTMLCanvasElement(4, 4);
  {
    const gl = glCanvas.getContext('webgl');
    gl.renderProbe(7);
    const pristine = digestBytes(Array.from(glCanvas.__pixels));
    glCanvas.toDataURL();
    const png = w.captured.dataUrlCalls[w.captured.dataUrlCalls.length - 1];
    const blob = await new Promise<any>((resolve) => glCanvas.toBlob(resolve));
    h.assert('PROP-03: a WebGL canvas exports noised bytes through toDataURL',
      !!png && png.digest !== pristine,
      'the PNG bytes were the pristine drawing buffer ' + pristine);
    h.assert('PROP-03: the same canvas exports noised bytes through toBlob',
      !!blob && blob.__digest !== pristine,
      'the blob bytes were the pristine drawing buffer ' + pristine);
    h.assert('PROP-03: both exporters apply one dose of the same noise',
      !!png && !!blob && png.digest === blob.__digest,
      'toDataURL=' + (png && png.digest) + ' toBlob=' + (blob && blob.__digest) +
        ' (equal bytes mean the noise was applied exactly once from the drawn frame)');

    // convertToBlob is the third exporter and the one whose restore was chained
    // onto its promise, so the WebGL case is checked there too.
    const glOffscreen = new w.OffscreenCanvas(4, 2);
    glOffscreen.getContext('webgl').renderProbe(5);
    const glOffscreenDrawn = digestBytes(Array.from(glOffscreen.__pixels));
    const glOffscreenBlob = await glOffscreen.convertToBlob({ type: 'image/png' });
    h.assert('PROP-03: a WebGL OffscreenCanvas exports noised bytes through convertToBlob',
      digestBytes(glOffscreenBlob.__bytes) !== glOffscreenDrawn &&
      digestBytes(Array.from(glOffscreen.__pixels)) === glOffscreenDrawn,
      'the exported bytes were the pristine drawing buffer ' + glOffscreenDrawn +
        ' (exported ' + digestBytes(glOffscreenBlob.__bytes) + ')');
  }

  // PROP-04: the export noised the LIVE backing store and restored it from the
  // encoder's callback. toBlob is asynchronous, so for the whole await the
  // page's canvas was noised and any draw made in that window was thrown away by
  // the restore; two overlapping exports read an already-noised store and applied
  // a second dose; an encode that never settled left the canvas poisoned for the
  // life of the document.
  {
    const canvas = new w.HTMLCanvasElement(4, 2);
    const ctx = canvas.getContext('2d');
    ctx.fillText('A', 1);
    const drawn = digestBytes(Array.from(canvas.__pixels));
    let exported = null;
    await new Promise<void>((resolve) => {
      canvas.toBlob((blob) => { exported = blob; resolve(); });
      // What a page does constantly: keep painting while the encoder runs.
      ctx.fillText('B', 3);
    });
    const afterDraw = digestBytes(Array.from(canvas.__pixels));
    h.assert('PROP-04: a draw between toBlob and its callback survives the export',
      afterDraw !== drawn && digestBytes(Array.from(canvas.__pixels)) === afterDraw,
      'the canvas kept ' + digestBytes(Array.from(canvas.__pixels)) +
        ' instead of what the page drew (' + afterDraw + ')');
    h.assert('PROP-04: the blob still carries the frame that was exported',
      !!exported && exported.__digest !== drawn && exported.__digest !== afterDraw,
      'blob=' + (exported && exported.__digest) + ' first=' + drawn +
        ' second=' + afterDraw);

    const overlap = new w.HTMLCanvasElement(4, 2);
    overlap.getContext('2d').fillText('C', 2);
    const overlapDrawn = digestBytes(Array.from(overlap.__pixels));
    const pair = await Promise.all([
      new Promise<any>((resolve) => overlap.toBlob(resolve)),
      new Promise<any>((resolve) => overlap.toBlob(resolve))
    ]);
    h.assert('PROP-04: two overlapping toBlob calls agree and accumulate no extra noise',
      !!pair[0] && !!pair[1] && pair[0].__digest === pair[1].__digest &&
      digestBytes(Array.from(overlap.__pixels)) === overlapDrawn,
      'first=' + (pair[0] && pair[0].__digest) + ' second=' + (pair[1] && pair[1].__digest) +
        ' canvas=' + digestBytes(Array.from(overlap.__pixels)) + ' drawn=' + overlapDrawn);

    // The same contract for the OffscreenCanvas exporter, whose restore was
    // chained onto its promise.
    const offscreen = new w.OffscreenCanvas(6, 3);
    offscreen.getContext('2d').fillText('D', 1);
    const offscreenDrawn = digestBytes(Array.from(offscreen.__pixels));
    const offscreenPair = await Promise.all([
      offscreen.convertToBlob({ type: 'image/png' }),
      offscreen.convertToBlob({ type: 'image/png' })
    ]);
    h.assert('PROP-04: convertToBlob leaves the page canvas alone and never compounds noise',
      digestBytes(offscreenPair[0].__bytes) === digestBytes(offscreenPair[1].__bytes) &&
      digestBytes(Array.from(offscreen.__pixels)) === offscreenDrawn,
      'first=' + digestBytes(offscreenPair[0].__bytes) +
        ' second=' + digestBytes(offscreenPair[1].__bytes) +
        ' canvas=' + digestBytes(Array.from(offscreen.__pixels)) + ' drawn=' + offscreenDrawn);

    // The mechanism, not just the symptom: no export path may keep a snapshot to
    // write back, because the write-back IS the window a draw can fall into.
    // Comments are stripped here on purpose: the why-note above the helper names
    // the mechanism it replaced, so a raw-text search would fail on the prose that
    // documents the removal.
    const exportCode = stripJsComments(h.read('content/page_world_injector.js'));
    h.assert('PROP-04: no exporter keeps a pending restore of the live canvas',
      !exportCode.includes('pendingRestore') &&
      !exportCode.includes('pendingBlobRestore') &&
      exportCode.includes('noisedScratch('),
      'an export still snapshots and restores the page canvas');
  }

  // PROP-05: the worker realm invented three navigator members (`locale`,
  // `timeZone`, `zoneLabel`) that WorkerNavigator does not have, and the two Date
  // patches printed their own source. Both are one-expression detectors inside a
  // realm the page owns, so both are checked here in a realm shaped like a real
  // worker - a prototype that owns the members and an instance that owns nothing.
  {
    const buildRawWorkerRealm = () => {
      const sandbox: Record<string, any> = { console: { log: () => {} } };
      sandbox.self = sandbox;
      sandbox.globalThis = sandbox;
      createContext(sandbox);
      // All SEVEN members the shim shadows exist on a real WorkerNavigator, so
      // the reference prototype declares all seven. Anything the shim ADDS is
      // then a name no browser defines, which is the whole point.
      runInContext(
        'function WorkerNavigator () {}\n' +
        'var NATIVE_NAV = ["hardwareConcurrency", "deviceMemory", "platform",\n' +
        '  "userAgent", "appVersion", "language", "languages"];\n' +
        'for (var i = 0; i < NATIVE_NAV.length; i++) {\n' +
        '  (function (key) {\n' +
        '    Object.defineProperty(WorkerNavigator.prototype, key, {\n' +
        '      get: function () { return key === "languages" ? ["en-US"] : "host"; },\n' +
        '      enumerable: true, configurable: true });\n' +
        '  })(NATIVE_NAV[i]);\n' +
        '}\n' +
        'globalThis.navigator = Object.create(WorkerNavigator.prototype);',
        sandbox);
      return sandbox;
    };
    const cleanWorker = buildRawWorkerRealm();
    const shimWorker = buildRawWorkerRealm();
    const bootstrap = w.captured.blobs.length
      ? w.captured.blobs[w.captured.blobs.length - 1].__parts.join('')
      : '';
    // The classic bootstrap is the shim body followed by the `importScripts`
    // call, so the body is everything before it - the text a worker really runs.
    const shimSource = bootstrap.slice(0, bootstrap.indexOf('importScripts('));
    runInContext(shimSource, shimWorker, { filename: 'worker-bootstrap.js' });
    const workerNames = (realm) => runInContext(
      'Object.getOwnPropertyNames(Object.getPrototypeOf(navigator)).sort().join(",")', realm);
    const invented = runInContext(
      '["locale", "timeZone", "zoneLabel"].filter(function (k) { return k in navigator; })' +
      '.join(",")', shimWorker);
    h.assert('PROP-05: the shim invents no navigator member the platform does not have',
      invented === '' && workerNames(shimWorker) === workerNames(cleanWorker) &&
      runInContext('Object.getOwnPropertyNames(navigator).length', shimWorker) === 0,
      'invented ' + JSON.stringify(invented) + ' names=' + workerNames(shimWorker) +
        ' native=' + workerNames(cleanWorker));
    h.assert('PROP-05: the persona still reaches the worker realm',
      runInContext('navigator.userAgent', shimWorker) === w.navigator.userAgent &&
      runInContext('navigator.languages.length > 0', shimWorker) === true,
      'ua=' + runInContext('navigator.userAgent', shimWorker) +
        ' page=' + w.navigator.userAgent);
    const dateShapes = ['toString', 'toTimeString'].map((key) => ({
      key: key,
      name: runInContext('Date.prototype.' + key + '.name', shimWorker),
      length: runInContext('Date.prototype.' + key + '.length', shimWorker),
      source: runInContext('String(Date.prototype.' + key + ')', shimWorker)
    }));
    const wrongDateShapes = dateShapes.filter((shape) =>
      shape.name !== shape.key || shape.length !== 0 ||
      shape.source !== 'function ' + shape.key + '() { [native code] }');
    h.assert('PROP-05: the patched Date members answer the native name, arity and source',
      wrongDateShapes.length === 0,
      wrongDateShapes.map((s) => s.key + ' name=' + s.name + ' length=' + s.length +
        ' source=' + s.source).join(' | '));
    const workerDateLabel = (/\(([^()]*)\)\s*$/.exec(
      String(runInContext('new Date(1234567890123).toString()', shimWorker))) || [])[1];
    const pageDateLabel = (/\(([^()]*)\)\s*$/.exec(
      String(runInContext('new Date(1234567890123).toString()', w))) || [])[1];
    h.assert('PROP-05: the worker Date reports the same zone label as the page',
      typeof pageDateLabel === 'string' && pageDateLabel.length > 0 &&
      workerDateLabel === pageDateLabel,
      'worker=' + JSON.stringify(workerDateLabel) + ' page=' + JSON.stringify(pageDateLabel));
    h.assert('PROP-05: the Date descriptor keeps the flags of the member it replaces',
      runInContext('Object.getOwnPropertyDescriptor(Date.prototype, "toString")' +
        '.enumerable === false', shimWorker) === true &&
      runInContext('"toString" in new Date(0) && (function () {' +
        'for (var k in new Date(0)) if (k === "toString") return true; return false; })()',
      shimWorker) === false,
      'the replacement is enumerable where the native member is not');

    // IMP-04: the worker realm kept the HOST's Intl answer, so
    // `new Intl.DateTimeFormat().resolvedOptions().timeZone` - the probe the
    // shim's own GAP-70 note names - disagreed with `navigator.language` in the
    // same realm. It must now match what the page reports.
    const workerZone = runInContext(
      'new Intl.DateTimeFormat().resolvedOptions().timeZone', shimWorker);
    const pageZone = runInContext('new Intl.DateTimeFormat().resolvedOptions().timeZone', w);
    const workerLocale = runInContext(
      'new Intl.NumberFormat().resolvedOptions().locale', shimWorker);
    const pageLocale = runInContext('new Intl.NumberFormat().resolvedOptions().locale', w);
    h.assert('IMP-04: the worker Intl reports the persona zone and locale the page reports',
      typeof workerZone === 'string' && workerZone.length > 0 &&
      workerZone === pageZone && workerLocale === pageLocale,
      'worker=' + JSON.stringify([workerZone, workerLocale]) +
      ' page=' + JSON.stringify([pageZone, pageLocale]));
    // BUG-17 (CI Linux): with `shuffleLanguages` off the persona carries a
    // timeZone but no locale. The Intl constructors must still be wrapped so
    // resolvedOptions answers the persona zone; gating that wrapper on P.locale
    // left a UTC host answering "UTC" from a worker beside "Africa/Accra" on
    // the page.
    const zoneOnlyWorker = buildWorkerRealm(h, {}, { timeZone: 'Africa/Accra' });
    const zoneOnlyNative = buildWorkerRealm(h, {}, {});
    const zoneOnlyResult = runInContext(
      'JSON.stringify([new Intl.DateTimeFormat().resolvedOptions().timeZone,' +
      ' new Intl.NumberFormat().resolvedOptions().locale])', zoneOnlyWorker);
    const nativeZoneOnly = runInContext(
      'JSON.stringify([new Intl.DateTimeFormat().resolvedOptions().timeZone,' +
      ' new Intl.NumberFormat().resolvedOptions().locale])', zoneOnlyNative);
    h.assert('BUG-17: the worker mirrors the persona zone without a persona locale',
      JSON.parse(zoneOnlyResult)[0] === 'Africa/Accra' &&
      JSON.parse(zoneOnlyResult)[1] === JSON.parse(nativeZoneOnly)[1],
      'zone-only worker=' + zoneOnlyResult + ' native=' + nativeZoneOnly);
    h.assert('IMP-04: the patched resolvedOptions still answers the native source',
      runInContext('String(Intl.DateTimeFormat.prototype.resolvedOptions)', shimWorker) ===
      'function resolvedOptions() { [native code] }',
      runInContext('String(Intl.DateTimeFormat.prototype.resolvedOptions)', shimWorker));

    // IMPROVEMENTS-M3: the formatting half of ORACLE-03 was open in the worker -
    // the constructors still defaulted to the HOST locale and the locale builtins
    // were native, so `format()` contradicted `resolvedOptions().locale` in one
    // realm. Both halves must now agree with the page.
    const workerFormatted = runInContext(
      'new Intl.NumberFormat().format(1234.5)', shimWorker);
    const pageFormatted = runInContext('new Intl.NumberFormat().format(1234.5)', w);
    h.assert('IMPROVEMENTS-M3: the worker formats with the persona locale',
      workerFormatted === pageFormatted,
      'worker=' + JSON.stringify(workerFormatted) + ' page=' + JSON.stringify(pageFormatted));
    const workerBuiltin = runInContext('(1234.5).toLocaleString()', shimWorker);
    const pageBuiltin = runInContext('(1234.5).toLocaleString()', w);
    h.assert('IMPROVEMENTS-M3: the worker locale builtins answer the persona locale',
      workerBuiltin === pageBuiltin,
      'worker=' + JSON.stringify(workerBuiltin) + ' page=' + JSON.stringify(pageBuiltin));
    h.assert('IMPROVEMENTS-M3: an explicit locale is still honoured in a worker',
      runInContext('(1234.5).toLocaleString("de-DE")', shimWorker) ===
        runInContext('(1234.5).toLocaleString("de-DE")', w),
      'an explicit locale was rewritten');
    // The arity and the source text are the constructor's own: the wrapper
    // copies `length` off the native and the identity guard answers the native
    // text, so a realm that reports `length` 0 (Node) keeps reporting 0.
    h.assert('IMPROVEMENTS-M3: the worker Intl constructors keep their native shape',
      runInContext('Object.getPrototypeOf(Intl.NumberFormat)===Function.prototype',
        shimWorker) === true &&
      runInContext('String(Intl.NumberFormat)', shimWorker) ===
        'function NumberFormat() { [native code] }' &&
      runInContext('Intl.NumberFormat.length', shimWorker) ===
        runInContext('Intl.NumberFormat.length', cleanWorker) &&
      runInContext('new Intl.NumberFormat() instanceof Intl.NumberFormat',
        shimWorker) === true,
      'the constructor lost its native prototype, arity or source text');

    // IMP-05: the label is a function of the DATE, not of install time.
    const winterLabel = runInContext('new Date(0).toString()', shimWorker);
    const winterPageLabel = runInContext('new Date(0).toString()', w);
    // The two realms do NOT share a native locale: the page realm is the
    // browser-shaped stub (its Date prints the zone name in the persona locale)
    // while the worker realm is a bare VM context (its Date prints the process
    // locale). Comparing the label TEXT across them therefore compares ICU
    // language data, not the hook - this suite saw `Indochina Time` against
    // `Giờ Đông Dương` for one zone after the IP-plausibility change picked a
    // different (same-country) zone, with the product behaving correctly. The
    // exact-text invariant lives in tests/e2e/extension.spec.ts, where both
    // realms run in the same browser and share one ICU. What is asserted here is
    // what a VM can decide: the worker carries a real label (not a bare offset
    // and not an empty group), and the page's label is the one its own persona
    // locale and zone produce.
    const winterWorkerLabel = /\(([^()]*)\)\s*$/.exec(winterLabel)[1];
    const winterOffsetPart = (text) => String(text).replace(/\([^()]*\)\s*$/, '');
    h.assert('IMP-05: the worker reports a real zone label for an old date',
      typeof winterWorkerLabel === 'string' && winterWorkerLabel.length > 0 &&
      !/^GMT[+-]/.test(winterWorkerLabel) &&
      winterOffsetPart(winterLabel) === winterOffsetPart(winterPageLabel),
      'worker=' + JSON.stringify(winterLabel) + ' page=' + JSON.stringify(winterPageLabel));
    const pagePersonaLocale = runInContext(
      'new Intl.DateTimeFormat().resolvedOptions().locale', w);
    const pagePersonaZone = runInContext(
      'new Intl.DateTimeFormat().resolvedOptions().timeZone', w);
    const expectedPageLabel = (function () {
      try {
        const parts = new Intl.DateTimeFormat(pagePersonaLocale, {
          timeZone: pagePersonaZone, timeZoneName: 'long'
        }).formatToParts(new Date(0));
        for (const part of parts) if (part.type === 'timeZoneName') return part.value;
      } catch (_) { /* fall through */ }
      return null;
    })();
    // ICU renders one zone name with different SPACE characters on different
    // platforms and tzdata versions - a French label can carry a no-break space
    // where another build puts an ASCII one - and the CI runner's ICU is not this
    // machine's. Compare the text a reader would see (every Unicode space run
    // collapsed to one ASCII space) and print the code points when the two still
    // disagree, so a real substitution bug stays diagnosable.
    const normalizeLabel = (text) => String(text).replace(/\s+/g, ' ').trim();
    const codePoints = (text) => Array.from(String(text)).map((c) => c.codePointAt(0)).join(',');
    // `winterPageLabel` is the WHOLE `Date.toString()` line; the comparison needs
    // the trailing `(Zone Name)` group, exactly like `winterWorkerLabel` above.
    // Comparing the whole line against a bare label is how this assertion first
    // shipped, and it only passed on a host whose label ICU renders as a bare
    // offset (the `/^GMT[+-]/` escape) - the Linux CI runner, whose host zone is
    // UTC, is where it surfaced.
    const winterPageLabelText = /\(([^()]*)\)\s*$/.exec(winterPageLabel)[1];
    h.assert('IMP-05: the page label is the persona zone’s own label',
      expectedPageLabel === null ||
      normalizeLabel(expectedPageLabel) === normalizeLabel(winterPageLabelText) ||
      /^GMT[+-]/.test(expectedPageLabel),
      'page=' + JSON.stringify(winterPageLabelText) + ' [' + codePoints(winterPageLabelText) + ']' +
      ' persona=' + JSON.stringify([pagePersonaZone, pagePersonaLocale, expectedPageLabel]) +
      ' [' + codePoints(expectedPageLabel) + ']');

    // IMP-12: the locale-sensitive built-ins were still native, so a page could
    // read the host locale out of `(1234.5).toLocaleString()` beside a spoofed
    // `Intl.NumberFormat` in the same expression.
    h.assert('IMP-12: the default-locale built-ins format with the persona locale',
      runInContext('(1234.5).toLocaleString()', w) ===
      runInContext('(1234.5).toLocaleString(' + JSON.stringify(pageLocale) + ')', w) &&
      runInContext('"a".localeCompare("b")', w) ===
      runInContext('"a".localeCompare("b", ' + JSON.stringify(pageLocale) + ')', w),
      'page locale=' + JSON.stringify(pageLocale) +
      ' default=' + runInContext('(1234.5).toLocaleString()', w));
    h.assert('IMP-12: the built-in wrappers keep the native name and arity',
      ['toLocaleString:0', 'localeCompare:1', 'toLocaleUpperCase:0'].every((pair) => {
        const parts = pair.split(':');
        const proto = parts[0] === 'localeCompare' || parts[0] === 'toLocaleUpperCase'
          ? 'String.prototype' : 'Number.prototype';
        return runInContext(proto + '.' + parts[0] + '.name', w) === parts[0] &&
          runInContext(proto + '.' + parts[0] + '.length', w) === Number(parts[1]) &&
          runInContext('String(' + proto + '.' + parts[0] + ')', w) ===
            'function ' + parts[0] + '() { [native code] }';
      }),
      'Number.prototype.toLocaleString length=' +
        runInContext('Number.prototype.toLocaleString.length', w));

    // IMP-14 / IMPROVEMENTS-M5: the wrapper that once declared a fourth parameter
    // is gone, so there is no arity left to drift - the assertion is that the
    // injector never assigns the intrinsic at all. (The realm is Node's own
    // `Atomics`, whose `wait.length` is 4, so comparing against 3 here would
    // only measure the host.)
    h.assert('IMP-14: the injector leaves Atomics.wait alone',
      !/Atomics\s*\.\s*wait\s*=/.test(injectorCode) &&
      runInContext('String(Atomics.wait)', w) ===
        'function wait() { [native code] }',
      'the injector still assigns or masks Atomics.wait');

    // IMP-06: WorkerNavigator exposes `userAgentData`, and every OTHER identity
    // member was shadowed - so a worker answered the host's real client hints
    // beside the persona UA the same shim had just installed. The realm below
    // carries the member natively, so the shim has to SHADOW it (not invent it):
    // the name list stays the platform's, the flags stay the ones being
    // replaced, and both accessors still print as native.
    const uadSandbox: Record<string, any> = { console: { log: () => {} } };
    uadSandbox.self = uadSandbox;
    uadSandbox.globalThis = uadSandbox;
    createContext(uadSandbox);
    runInContext(
      'function WorkerNavigator () {}\n' +
      'var UAD = { brands: [{ brand: "HostBrand", version: "1" }], mobile: false,\n' +
      '  platform: "HostOS", getHighEntropyValues: function () { return "host"; } };\n' +
      'var NAV = ["hardwareConcurrency", "deviceMemory", "platform", "userAgent",\n' +
      '  "appVersion", "language", "languages"];\n' +
      'for (var i = 0; i < NAV.length; i++) {\n' +
      '  (function (key) {\n' +
      '    Object.defineProperty(WorkerNavigator.prototype, key, {\n' +
      '      get: function () { return key === "languages" ? ["en-US"] : "host"; },\n' +
      '      enumerable: true, configurable: true });\n' +
      '  })(NAV[i]);\n' +
      '}\n' +
      'Object.defineProperty(WorkerNavigator.prototype, "userAgentData", {\n' +
      '  get: function () { return UAD; }, enumerable: true, configurable: true });\n' +
      'globalThis.navigator = Object.create(WorkerNavigator.prototype);',
      uadSandbox);
    const keysBefore = runInContext(
      'Object.getOwnPropertyNames(Object.getPrototypeOf(navigator)).sort().join(",")', uadSandbox);
    runInContext(h.read('content/worker_shim.js'), uadSandbox,
      { filename: 'worker_shim.js' });
    uadSandbox.__persona = {
      hardwareConcurrency: 8, deviceMemory: 8, platform: 'PersonaOS',
      // BUG-07: `language` is the persona field the shim's `navigator.language`
      // accessor reads (`workerPersona.language` in page_world_injector.js). It
      // was missing from this fixture, which left that one accessor unshadowed
      // and made the seven-key source assertion impossible to state.
      userAgent: 'persona-ua', appVersion: 'persona-app', language: 'en-GB',
      locale: 'en-GB',
      timeZone: 'Europe/London', zoneLabel: 'British Summer Time (London)',
      zoneLabels: {}, languages: ['en-GB'],
      userAgentData: {
        brands: [{ brand: 'Chromium', version: '156' }], mobile: false, platform: 'PersonaOS'
      }
    };
    runInContext(runInContext('ssBuildWorkerShim(__persona)', uadSandbox), uadSandbox,
      { filename: 'worker-uad.js' });
    const keysAfter = runInContext(
      'Object.getOwnPropertyNames(Object.getPrototypeOf(navigator)).sort().join(",")', uadSandbox);
    h.assert('IMP-06: the worker client hints report the persona, not the host',
      runInContext('navigator.userAgentData.platform', uadSandbox) === 'PersonaOS' &&
      runInContext('navigator.userAgentData.brands[0].brand', uadSandbox) === 'Chromium' &&
      runInContext('navigator.userAgentData.mobile', uadSandbox) === false,
      runInContext('JSON.stringify([navigator.userAgentData.platform,' +
        ' navigator.userAgentData.brands])', uadSandbox));
    h.assert('IMP-06: the client-hint shadow adds no name and no own property',
      keysAfter === keysBefore &&
      runInContext('Object.getOwnPropertyNames(navigator).length', uadSandbox) === 0,
      'before=' + keysBefore + ' after=' + keysAfter);
    const uadGetter = 'String(Object.getOwnPropertyDescriptor(' +
      'Object.getPrototypeOf(navigator), "userAgentData").get)';
    h.assert('IMP-06: the client-hint accessors print as native',
      runInContext(uadGetter, uadSandbox) === 'function get userAgentData() { [native code] }' &&
      runInContext('String(navigator.userAgentData.getHighEntropyValues)', uadSandbox) ===
      'function getHighEntropyValues() { [native code] }' &&
      runInContext('Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator),' +
        ' "userAgentData").enumerable', uadSandbox) === true,
      runInContext(uadGetter, uadSandbox));
    // BUG-07: the realm's toString guard only knew the functions passed to
    // `labs.set`, and the seven accessors `shadow` installed were never among
    // them - so `String(Object.getOwnPropertyDescriptor(WorkerNavigator.prototype,
    // 'userAgent').get)` answered `get [k](){return read();}` where native
    // answers `function get userAgent() { [native code] }`. The probe is the
    // exact one a worker can run, and it goes through the realm's own patched
    // Function.prototype.toString.
    const workerAccessorKeys = ['platform', 'userAgent', 'appVersion', 'language',
      'languages', 'hardwareConcurrency', 'deviceMemory'];
    const workerAccessorSources = runInContext(
      '[' + workerAccessorKeys.map((k) => JSON.stringify(k)).join(',') + ']' +
      '.map(function (k) {' +
      '  var d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), k);' +
      '  return d && typeof d.get === "function" ? String(d.get) : "missing:" + k;' +
      '})', uadSandbox);
    const badAccessorSources = workerAccessorSources
      .filter((source, i) => source !== 'function get ' + workerAccessorKeys[i] + '() { [native code] }');
    h.assert('BUG-07: every replaced worker accessor prints as a native accessor',
      badAccessorSources.length === 0,
      JSON.stringify(workerAccessorSources));
    // R3-07: the plain object literal this replaced was not a NavigatorUAData.
    // Measured in a clean worker: `instanceof` false, prototype identity false,
    // `Object.keys()` answered five own members where the native object owns
    // none, and `typeof toJSON` was 'undefined'. The shim proxies the realm's
    // real object now, and `toJSON` is hoisted because the prototype's native one
    // reads internal slots and would answer the host's real hints.
    h.assert('R3-07: the worker client-hint object keeps the native own-key shape',
      runInContext('Object.keys(navigator.userAgentData).length', uadSandbox) === 0 &&
      runInContext('Object.getOwnPropertyNames(navigator.userAgentData).length', uadSandbox) === 0 &&
      runInContext('navigator.userAgentData === navigator.userAgentData', uadSandbox) === true &&
      runInContext('typeof navigator.userAgentData.toJSON', uadSandbox) === 'function' &&
      runInContext('String(navigator.userAgentData.toJSON)', uadSandbox) ===
        'function toJSON() { [native code] }',
      runInContext('JSON.stringify(Object.keys(navigator.userAgentData))', uadSandbox));
    h.assert('R3-07: toJSON reports the persona, not the internal slots',
      runInContext('navigator.userAgentData.toJSON().platform', uadSandbox) === 'PersonaOS' &&
      runInContext('navigator.userAgentData.toJSON().brands[0].brand', uadSandbox) === 'Chromium',
      runInContext('JSON.stringify(navigator.userAgentData.toJSON())', uadSandbox));
    h.assert('R3-06: the worker client-hint arrays are frozen like the native ones',
      runInContext('Object.isFrozen(navigator.userAgentData.brands)', uadSandbox) === true,
      runInContext('String(Object.isFrozen(navigator.userAgentData.brands))', uadSandbox));

    // R3-06: the native `navigator.languages` accessor hands back ONE frozen
    // array - stable identity, `push` throws. The shim built a fresh mutable copy
    // on every read, which was three tells in a realm a page reaches in one
    // round trip.
    h.assert('R3-06: the worker languages list is one frozen array',
      runInContext('Object.isFrozen(navigator.languages)', uadSandbox) === true &&
      runInContext('navigator.languages === navigator.languages', uadSandbox) === true &&
      runInContext("(function () { try { navigator.languages.push('x'); return 'mutable'; }" +
        " catch { return 'threw'; } })()", uadSandbox) === 'threw' &&
      runInContext('navigator.languages[0]', uadSandbox) === 'en-GB',
      runInContext('JSON.stringify(navigator.languages)', uadSandbox));

    // R3-02: the realm's Intl rewriter overrode a locale or a zone the caller had
    // NAMED, so inside one worker
    // `new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris' })
    //  .resolvedOptions().timeZone` answered the persona zone while `.format()`
    // still printed Paris time - a self-contradiction, and a one-round-trip
    // oracle against the page, which has always kept a named request.
    h.assert('R3-02: a named zone keeps its zone inside the worker',
      runInContext("new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris' })" +
        '.resolvedOptions().timeZone', uadSandbox) === 'Europe/Paris',
      runInContext("new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris' })" +
        '.resolvedOptions().timeZone', uadSandbox));
    h.assert('R3-02: a request that names nothing still reports the persona zone',
      runInContext('new Intl.DateTimeFormat().resolvedOptions().timeZone', uadSandbox) === 'Europe/London',
      runInContext('new Intl.DateTimeFormat().resolvedOptions().timeZone', uadSandbox));
    h.assert('R3-02: a named locale keeps its locale inside the worker',
      runInContext("new Intl.NumberFormat('de-DE').resolvedOptions().locale", uadSandbox) === 'de-DE' &&
      runInContext('new Intl.NumberFormat().resolvedOptions().locale', uadSandbox) === 'en-GB',
      runInContext("new Intl.NumberFormat('de-DE').resolvedOptions().locale", uadSandbox));
  }

  // PROP-06: the proxy-backed surfaces answered a FRESH anonymous closure (or a
  // fresh `.bind`) for every read of a named member, so `x.m === x.m` was false,
  // `.name` was '' and `String(x.m)` printed the shim - three probes for one
  // expression, on surfaces a page reaches without any product knowledge.
  {
    const memberChecks = (label, obj, keys, arities) => {
      const bad = [];
      keys.forEach((key) => {
        const first = obj[key];
        const second = obj[key];
        const source = sourceInRealm(w, first);
        if (first !== second) bad.push(label + '.' + key + ' is a fresh function per read');
        else if (typeof first !== 'function') bad.push(label + '.' + key + ' is not callable');
        else if (first.name !== key) bad.push(label + '.' + key + '.name=' + JSON.stringify(first.name));
        else if (first.length !== arities[key]) {
          bad.push(label + '.' + key + '.length=' + first.length + ' (native ' + arities[key] + ')');
        } else if (source !== 'function ' + key + '() { [native code] }') {
          bad.push(label + '.' + key + ' prints ' + JSON.stringify(source));
        }
      });
      return bad;
    };
    const touchList = w.matchMedia('(pointer: coarse)');
    const cssList = w.matchMedia('(prefers-color-scheme: dark)');
    const memberShape = { addEventListener: 2, removeEventListener: 2, addListener: 1, removeListener: 1 };
    const memberKeys = ['addEventListener', 'removeEventListener', 'addListener', 'removeListener'];
    const matchMediaProblems = memberChecks('touch matchMedia', touchList, memberKeys, memberShape)
      .concat(memberChecks('css matchMedia', cssList, memberKeys, memberShape));
    h.assert('PROP-06: both matchMedia proxies hand out stable, native-shaped members',
      matchMediaProblems.length === 0,
      matchMediaProblems.join(' | '));
    // Identity is only worth having if the member still DOES its job: a stable
    // function that forgot to wrap the listener would pass every shape check
    // above and reopen the listener oracle the wrapper exists to close. The real
    // list is fired with the OPPOSITE answer to the spoofed one, so a listener
    // that saw the real value is caught regardless of which persona is active.
    const listenerProbe = w.matchMedia('(pointer: coarse)');
    const realList = w.captured.mediaLists[w.captured.mediaLists.length - 1];
    const spoofedMatches = listenerProbe.matches;
    let observed = null;
    const handler = function (event) {
      observed = { self: this.matches, target: event.target.matches,
        currentTarget: event.currentTarget.matches };
    };
    listenerProbe.addEventListener('change', handler);
    realList.__fire(!spoofedMatches);
    h.assert('PROP-06: the hoisted member is still the listener wrapper',
      !!observed && observed.self === spoofedMatches &&
      observed.target === spoofedMatches && observed.currentTarget === spoofedMatches,
      'the listener observed ' + JSON.stringify(observed) + ' with the real list ' +
        'firing ' + !spoofedMatches);
    listenerProbe.removeEventListener('change', handler);
    realList.__fire(!spoofedMatches);
    h.assert('PROP-06: the hoisted pair still maps a removal back to the real listener',
      observed !== null && realList.__listeners.length === 0,
      'after removeEventListener the list still holds ' +
        JSON.stringify(realList.__listeners.map((pair) => pair[0])));

    const layoutMap = await w.navigator.keyboard.getLayoutMap();
    // BUG-13: the proxy's fallback was `v.bind(target)`, so any member the trap
    // does not hoist - the `maplike` `forEach`, for one - came back as a FRESH
    // binding per read with the name `bound forEach`. It is memoised and
    // registered now, so it is covered by the same shape check as the five
    // hoisted members.
    const layoutKeys = ['get', 'has', 'keys', 'values', 'entries', 'forEach'];
    const layoutProblems = memberChecks('KeyboardLayoutMap', layoutMap, layoutKeys,
      { get: 1, has: 1, keys: 0, values: 0, entries: 0, forEach: 1 });
    h.assert('PROP-06: the KeyboardLayoutMap members are stable and native-shaped',
      layoutProblems.length === 0,
      layoutProblems.join(' | '));
    h.assert('PROP-06: Symbol.iterator answers the same function as entries, as Map does',
      layoutMap[Symbol.iterator] === layoutMap.entries &&
      layoutMap.get('KeyQ') === 'q' && layoutMap.has('KeyW') === true &&
      Array.from(layoutMap.keys()).length === layoutMap.size,
      'iterator=' + sourceInRealm(w, layoutMap[Symbol.iterator]) +
        ' entries=' + sourceInRealm(w, layoutMap.entries));
    // BUG-13: the non-method members keep the native shape beside the memoised
    // ones - `size` is a number, `constructor` is the interface, and the fresh
    // `forEach` still iterates the masked pairs.
    const layoutSeen = [];
    let layoutForEachError = null;
    try {
      layoutMap.forEach((value, code) => { layoutSeen.push(code + '=' + value); });
    } catch (e) {
      // The generic fallback bound `forEach` to the shim's shadow object, which
      // is not a real Map, so the call throws. Recording it keeps the assertion
      // reporting instead of aborting the whole suite at this line.
      layoutForEachError = String((e && e.message) || e);
    }
    h.assert('BUG-13: the layout map keeps size, constructor and a working forEach',
      layoutForEachError === null &&
      typeof layoutMap.size === 'number' && layoutMap.size > 0 &&
      typeof layoutMap.constructor === 'function' &&
      layoutSeen.length === layoutMap.size &&
      layoutSeen.indexOf('KeyQ=q') !== -1,
      'size=' + layoutMap.size + ' constructor=' + typeof layoutMap.constructor +
      ' error=' + JSON.stringify(layoutForEachError) +
      ' seen=' + JSON.stringify(layoutSeen.slice(0, 4)));
  }

  // =========================================================================
  // IMP-06 - a mid-install throw must not leave a half-installed realm that a
  // re-posted SS_INIT_PAGE_HOOKS wraps a second time.
  // =========================================================================
  {
    // The retry path needs a realm that throws AFTER a surface has installed:
    // `Navigator.prototype` is frozen, so the navigator block's first define
    // throws, and the console sink throws on the `Failed` line `failSurface`
    // logs - which is what carries that throw out of the surface's own catch
    // and into the install's outer catch (the SHAPE-10 case).
    const fault = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableNavigatorFuzz: true
    }), undefined, (sandbox) => {
      Object.freeze(sandbox.Navigator.prototype);
      const sink = sandbox.console.log;
      sandbox.console.log = function (...args) {
        if (String(args[0]).indexOf('Failed') !== -1) {
          throw new Error('the diagnostic sink is down');
        }
        return sink.apply(sandbox.console, args);
      };
    });
    fault.dispatch();
    const afterFirst = canvasDigest(fault.sandbox);
    const singleInstall = canvasDigest(w);
    fault.dispatch();
    const afterRetry = canvasDigest(fault.sandbox);
    h.assert(
      'IMP-06: a re-posted handshake after a mid-install throw does not re-wrap canvas',
      afterFirst === singleInstall && afterRetry === singleInstall,
      'first=' + afterFirst + ' retry=' + afterRetry +
        ' single-install=' + singleInstall);
    // IMP-06: the outer catch used to assign both latches back to `false`
    // unconditionally, which turned a re-posted handshake into a second install
    // on top of our own "originals". The clear now exists exactly once and only
    // for a PREAMBLE failure (`surfacesStarted` still false) - a throw after the
    // first surface leaves the realm as it is. SHAPE-10 owns the retry path.
    const latchDecls = (name) => injectorCode.split(name).length - 1;
    const preambleOnly = /if \(!surfacesStarted\) \{\s*ssInitialized = false;\s*realmInstalled = false;\s*\}/.test(
      injectorCode);
    h.assert('IMP-06: the install failure latch is permanent for the realm',
      preambleOnly &&
      latchDecls('ssInitialized = false') === 2 &&
      latchDecls('realmInstalled = false') === 2 &&
      latchDecls('surfacesStarted = true') === 1,
      'the clear is not preamble-only: ' + latchDecls('ssInitialized = false') + '/' +
        latchDecls('realmInstalled = false'));
  }

  // =========================================================================
  // IMP-17 - GPUAdapter.info must keep GPUAdapterInfo.prototype.
  // =========================================================================
  {
    const gpuRealm = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableWebGPUProtection: true
    }));
    gpuRealm.dispatch();
    const gw = gpuRealm.sandbox;
    const adapter = await gw.navigator.gpu.requestAdapter();
    const info = adapter.info;
    const infoProto = Object.getPrototypeOf(info);
    h.assert('IMP-17: the masked adapter info keeps GPUAdapterInfo.prototype',
      infoProto === gw.GPUAdapterInfo.prototype &&
      info instanceof gw.GPUAdapterInfo,
      'prototype matches=' + (infoProto === gw.GPUAdapterInfo.prototype) +
        ' instanceof=' + (info instanceof gw.GPUAdapterInfo));
    h.assert('IMP-17: the masked adapter info owns no property',
      Object.getOwnPropertyNames(info).length === 0,
      'own names: ' + JSON.stringify(Object.getOwnPropertyNames(info)));
    h.assert('IMP-17: the four readings are the persona, not the host',
      info.vendor !== 'real-vendor' &&
      info.architecture !== 'real-architecture' &&
      info.device !== 'real-device' &&
      info.description !== 'real-description',
      JSON.stringify({
        vendor: info.vendor, architecture: info.architecture,
        device: info.device, description: info.description
      }));
    const vendorDesc = Object.getOwnPropertyDescriptor(
      gw.GPUAdapterInfo.prototype, 'vendor');
    h.assert('IMP-17: the masked readings are enumerable prototype getters',
      !!vendorDesc && typeof vendorDesc.get === 'function' &&
      vendorDesc.enumerable === true &&
      sourceInRealm(gw, vendorDesc.get) === 'function get vendor() { [native code] }',
      'descriptor=' + JSON.stringify({
        enumerable: vendorDesc && vendorDesc.enumerable,
        source: vendorDesc && sourceInRealm(gw, vendorDesc.get)
      }));
    // BUG-06: WebGPU declares `[SameObject] readonly attribute GPUAdapterInfo
    // info`, so `a.info === a.info` is true in a clean Chrome. Every read used to
    // build a fresh `Object.create(GPUAdapterInfo.prototype)`, which made the
    // identity false - a one-expression detector on the surface this block
    // exists to hide. The masked object is cached per adapter now, and it still
    // has to be the persona on every read.
    const adapter2 = await gw.navigator.gpu.requestAdapter();
    const infoFirst = adapter.info;
    const infoSecond = adapter.info;
    const infoOtherAdapter = adapter2.info;
    h.assert('BUG-06: adapter.info is one [SameObject] instance per adapter',
      infoFirst === infoSecond && infoFirst !== infoOtherAdapter &&
      infoOtherAdapter === adapter2.info,
      'same-adapter identity=' + (infoFirst === infoSecond) +
      ' cross-adapter identity=' + (infoFirst === infoOtherAdapter));
    h.assert('BUG-06: the cached reading is still the persona and owns nothing',
      Object.getOwnPropertyNames(infoFirst).length === 0 &&
      infoFirst.vendor === info.vendor &&
      infoFirst.architecture === info.architecture &&
      infoFirst.device === info.device &&
      infoFirst.description === info.description &&
      infoFirst.vendor !== 'real-vendor',
      'own names: ' + JSON.stringify(Object.getOwnPropertyNames(infoFirst)) +
      ' vendor=' + JSON.stringify(infoFirst.vendor));
  }

  // =========================================================================
  // IMP-18 - proxy members must be stable, registered functions.
  // =========================================================================
  {
    const stable = (realm, label, obj, keys, arities) => {
      const bad = [];
      keys.forEach((key) => {
        const first = obj[key];
        const second = obj[key];
        if (first !== second) {
          bad.push(label + '.' + String(key) + ' is a fresh function per read');
        } else if (typeof first !== 'function') {
          bad.push(label + '.' + String(key) + ' is not callable');
        } else if (first.length !== arities[key]) {
          bad.push(label + '.' + String(key) + '.length=' + first.length +
            ' (native ' + arities[key] + ')');
        }
      });
      return bad;
    };

    // RTCStatsReport: the five members are hoisted once per report now.
    const report = await new w.RTCPeerConnection().getStats();
    const reportKeys = ['get', 'forEach', 'values', 'entries'];
    const reportProblems = stable(w, 'RTCStatsReport', report, reportKeys,
      { get: 1, forEach: 2, values: 0, entries: 0 });
    h.assert('IMP-18: the getStats members are stable functions',
      reportProblems.length === 0,
      reportProblems.join(' | '));
    h.assert('IMP-18: the getStats members print as native and keep their names',
      sourceInRealm(w, report.get) === 'function get() { [native code] }' &&
      sourceInRealm(w, report.forEach) === 'function forEach() { [native code] }' &&
      report.get.name === 'get' && report.forEach.name === 'forEach',
      'get=' + sourceInRealm(w, report.get) +
        ' forEach=' + sourceInRealm(w, report.forEach));
    h.assert('IMP-18: the report iterator is the entries function, as Map does',
      report[Symbol.iterator] === report.entries &&
      report.get('missing') === undefined,
      'iterator===entries is ' + (report[Symbol.iterator] === report.entries));

    // navigator.userAgentData: the hoisted client-hint method and the cached
    // bound fallback.
    const uadRealm = installInjector(h.ROOT, CONFIG, undefined, (sandbox) => {
      function NavigatorUAData () {}
      NavigatorUAData.prototype.getHighEntropyValues = function () {
        return Promise.resolve({ brands: [], mobile: false, platform: 'Win32' });
      };
      NavigatorUAData.prototype.toJSON = function () { return {}; };
      defineNav(sandbox.Navigator.prototype, 'userAgentData',
        () => new NavigatorUAData());
    });
    uadRealm.dispatch();
    const uad = uadRealm.sandbox.navigator.userAgentData;
    const uadProblems = stable(uadRealm.sandbox, 'userAgentData', uad,
      ['getHighEntropyValues', 'toJSON'], { getHighEntropyValues: 1, toJSON: 0 });
    h.assert('IMP-18: the client-hint members are stable functions',
      uadProblems.length === 0 && uad.getHighEntropyValues.name === 'getHighEntropyValues',
      uadProblems.join(' | '));
    h.assert('IMP-18: getHighEntropyValues prints as native',
      sourceInRealm(uadRealm.sandbox, uad.getHighEntropyValues) ===
      'function getHighEntropyValues() { [native code] }',
      sourceInRealm(uadRealm.sandbox, uad.getHighEntropyValues));

    // permissions.query: the resolved status is a proxy with a cached bound
    // fallback, so `status.addEventListener === status.addEventListener`.
    const permRealm = installInjector(h.ROOT, CONFIG, undefined, (sandbox) => {
      const status = new sandbox.EventTarget();
      function PermissionsStub () {}
      PermissionsStub.prototype.query = function () { return Promise.resolve(status); };
      defineNav(sandbox.Navigator.prototype, 'permissions',
        () => new PermissionsStub());
    });
    permRealm.dispatch();
    const status = await permRealm.sandbox.navigator.permissions.query({
      name: 'notifications'
    });
    const permProblems = stable(permRealm.sandbox, 'PermissionStatus', status,
      ['addEventListener', 'removeEventListener'],
      { addEventListener: 2, removeEventListener: 2 });
    h.assert('IMP-18: the permission status members are stable functions',
      permProblems.length === 0 &&
      status.addEventListener.name === 'addEventListener',
      permProblems.join(' | '));
  }

  // =========================================================================
  // IMP-29 - the worker locale gate is the page's own three conditions.
  // =========================================================================
  {
    const workerPersonaOf = (realm) => {
      new realm.Worker('worker.js');
      const source = realm.captured.blobs.length
        ? realm.captured.blobs[realm.captured.blobs.length - 1].__parts.join('')
        : '';
      // The persona is one line, but its UA string contains `;` - so the JSON
      // has to be matched to the end of the LINE, not to the first semicolon.
      const match = /var P=(\{[\s\S]*?\});\r?\n/.exec(source);
      return match ? JSON.parse(match[1]) : null;
    };
    // IMP-30: the language surface follows the zone toggle now, so the switch
    // that leaves the page's own language native is `enableTimezoneProtection`
    // off - and the worker must not advertise a locale the page does not.
    const langOff = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableTimezoneProtection: false
    }));
    langOff.dispatch();
    const offPersona = workerPersonaOf(langOff.sandbox);
    const langOn = installInjector(h.ROOT, CONFIG);
    langOn.dispatch();
    const onPersona = workerPersonaOf(langOn.sandbox);
    h.assert('IMP-29: the worker advertises no locale the page leaves native',
      !!offPersona && !('locale' in offPersona) && !('languages' in offPersona),
      'worker persona=' + JSON.stringify(offPersona));
    h.assert('IMP-29: the worker still mirrors the locale the page does spoof',
      !!onPersona && typeof onPersona.locale === 'string' &&
      Array.isArray(onPersona.languages) && onPersona.languages.length > 0,
      'worker persona=' + JSON.stringify(onPersona));
    h.assert('IMP-29: both gates read the one predicate',
      injectorCode.includes('const languageSurfaceOn = languageSpoofEnabled;'),
      'the worker gate is still a second, looser copy of the page gate');

    // IMPROVEMENTS-H1: the timezone block holds TWO surfaces with different
    // gates - the reported ZONE (which `shuffleLanguages` has no say over) and
    // the default `locales` handed to the `toLocale*` family (which must follow
    // the navigator language). Gating the whole block on the locale predicate
    // disabled the zone on a default install, which CI caught as a page
    // answering "UTC"; gating only the Date locale left the contradiction this
    // finding was written for. Pin both halves.
    h.assert('IMPROVEMENTS-H1: the zone half keeps the zone predicate',
      injectorCode.includes('if (spoofedZone && persona.locale) {'),
      'the timezone block must not be gated on the language predicate');
    h.assert('IMPROVEMENTS-H1: the Date locale half follows the language predicate',
      injectorCode.includes('const dateLocale = languageSpoofEnabled ? persona.locale : undefined;') &&
      injectorCode.includes('languageSpoofEnabled && i < DATE_LOCALE_METHODS.length'),
      'the toLocale* default locale is still installed under the zone gate alone');
  }

  // =========================================================================
  // IMP-31 - hideTouchHandler is reversible and adds no own property.
  // =========================================================================
  {
    // A realm whose `ontouchstart` accessor CANNOT be deleted: the engine
    // refuses, which is exactly the case the removed own-property fallback was
    // written for - and the case that made `window` answer a descriptor no
    // native realm has.
    const locked = installInjector(h.ROOT, CONFIG, undefined, (sandbox) => {
      const handlerProto = { ontouchstart: null };
      Object.defineProperty(handlerProto, 'ontouchstart', {
        value: null, writable: true, enumerable: true, configurable: false
      });
      Object.setPrototypeOf(sandbox, handlerProto);
    });
    locked.dispatch();
    const lw = locked.sandbox;
    h.assert('IMP-31: a refused delete leaves no own property on window',
      Object.getOwnPropertyDescriptor(lw, 'ontouchstart') === undefined,
      'own descriptor: ' + JSON.stringify(
        Object.getOwnPropertyDescriptor(lw, 'ontouchstart')));
    h.assert('IMP-31: the native member the engine refused to drop is still there',
      'ontouchstart' in lw === true,
      'the inherited accessor disappeared from the realm');
    h.assert('IMP-31: the removed descriptor is captured and re-defined',
      injectorCode.includes('hiddenTouchHandlers.push(') &&
      injectorCode.includes('Object.defineProperty(saved.holder, saved.key, saved.desc)'),
      'hideTouchHandler still deletes without keeping the descriptor');
    h.assert('IMP-31: the own-property fallback is gone',
      !injectorCode.includes("get: () => undefined, configurable: true, enumerable: false"),
      'the shadow accessor is still installed on window');
  }

  // =========================================================================
  // IMP-32 - both plugin views use ONE enumerable flag for a named property.
  // =========================================================================
  {
    const plugin = w.navigator.plugins[0];
    const mimeTypes = w.navigator.mimeTypes;
    const pluginKeys = Object.keys(plugin);
    const pluginNames = Object.getOwnPropertyNames(plugin);
    const mimeKeys = Object.keys(mimeTypes);
    h.assert('IMP-32: a Plugin lists its indices only from Object.keys',
      pluginKeys.length > 0 &&
      pluginKeys.every((key) => /^\d+$/.test(key)) &&
      pluginNames.length > pluginKeys.length,
      'keys=' + JSON.stringify(pluginKeys) +
        ' names=' + JSON.stringify(pluginNames));
    h.assert('IMP-32: the named property is own but not enumerable',
      pluginNames.some((key) => key.indexOf('/') !== -1) &&
      Object.getOwnPropertyDescriptor(plugin, 'application/pdf') !== undefined &&
      Object.getOwnPropertyDescriptor(plugin, 'application/pdf').enumerable === false,
      'names=' + JSON.stringify(pluginNames));
    h.assert('IMP-32: the mime dictionary answers the same way',
      mimeKeys.length > 0 && mimeKeys.every((key) => /^\d+$/.test(key)),
      'mime keys=' + JSON.stringify(mimeKeys));

    // R3-05: `registerNative` returned early for a symbol key, BEFORE the
    // registry entry that `reshapeRegisteredMembers()` walks - so the iterators
    // it installed kept the own non-configurable `prototype` a function
    // expression carries and stayed constructible:
    // `Object.getOwnPropertyNames(navigator.plugins[Symbol.iterator])` answered
    // ['length','name','prototype'] and `new it()` succeeded, where the native
    // iterator has neither.
    const iterators: Record<string, any> = {
      'navigator.plugins': w.navigator.plugins[Symbol.iterator],
      'navigator.mimeTypes': w.navigator.mimeTypes[Symbol.iterator]
    };
    if (w.document && w.document.fonts) iterators['document.fonts'] = w.document.fonts[Symbol.iterator];
    const iteratorShapeProblems = [];
    Object.keys(iterators).forEach((label) => {
      const it = iterators[label];
      if (typeof it !== 'function') { iteratorShapeProblems.push(label + ' is not callable'); return; }
      if (Object.prototype.hasOwnProperty.call(it, 'prototype')) {
        iteratorShapeProblems.push(label + ' owns a prototype');
      }
      if ('prototype' in it) iteratorShapeProblems.push(label + " answers 'prototype' in it");
      let constructible = false;
      try { new it(); constructible = true; } catch { constructible = false; }
      if (constructible) iteratorShapeProblems.push(label + ' is constructible');
    });
    h.assert('R3-05: the symbol-keyed iterators keep the native non-constructor shape',
      iteratorShapeProblems.length === 0,
      iteratorShapeProblems.join(' | '));
  }

  // =========================================================================
  // IMP-33 - the performance.memory fallback keeps PerformanceMemory.prototype.
  // =========================================================================
  {
    // Every prototype getter is refused: the engine answers a non-configurable
    // accessor, so the patch on MemoryInfo.prototype cannot land and the
    // fallback object is what the page reads.
    const refused = installInjector(h.ROOT, CONFIG, undefined, (sandbox) => {
      ['jsHeapSizeLimit', 'totalJSHeapSize', 'usedJSHeapSize'].forEach((key) => {
        const desc = Object.getOwnPropertyDescriptor(sandbox.MemoryInfo.prototype, key);
        Object.defineProperty(sandbox.MemoryInfo.prototype, key, {
          get: desc.get, enumerable: desc.enumerable, configurable: false
        });
      });
    });
    refused.dispatch();
    const rw = refused.sandbox;
    const memory = rw.performance.memory;
    const memoryProto = Object.getPrototypeOf(memory);
    h.assert('IMP-33: the memory fallback keeps PerformanceMemory.prototype',
      memoryProto === rw.MemoryInfo.prototype &&
      memory instanceof rw.MemoryInfo,
      'prototype matches=' + (memoryProto === rw.MemoryInfo.prototype) +
        ' instanceof=' + (memory instanceof rw.MemoryInfo));
    h.assert('IMP-33: the fallback readings are still spoofed',
      memory.usedJSHeapSize !== 25000000 &&
      memory.totalJSHeapSize > memory.usedJSHeapSize &&
      memory.jsHeapSizeLimit > memory.totalJSHeapSize,
      JSON.stringify({
        used: memory.usedJSHeapSize, total: memory.totalJSHeapSize,
        limit: memory.jsHeapSizeLimit
      }));
    h.assert('IMP-33: the fallback adds no enumerable name',
      Object.keys(memory).length === 0,
      'Object.keys=' + JSON.stringify(Object.keys(memory)));
  }

  // =========================================================================
  // IMP-81 - the service-worker block is MAIN-world, descriptor-faithful and
  // reversible. Before this item `blockServiceWorkers` was copied by
  // sanitizeConfig and rendered as a switch, but nothing read it and
  // `navigator.serviceWorker.register` was never patched.
  // =========================================================================
  {
    // The shipped default: the key is absent, so not one descriptor is touched
    // and a page that registers a worker for offline use still succeeds.
    const offRealm = installInjector(h.ROOT, CONFIG);
    offRealm.dispatch();
    const offContainer = offRealm.sandbox.navigator.serviceWorker;
    const offResult = offContainer.register('/sw-off.js');
    h.assert('IMP-81: with the switch off the container keeps its native register',
      offRealm.captured.swRegistrations.length === 1 &&
      offRealm.captured.swRegistrations[0].blocked === false &&
      typeof offResult.then === 'function',
      'registrations=' + JSON.stringify(offRealm.captured.swRegistrations));
    h.assert('IMP-81: the off switch leaves the register descriptor untouched',
      offContainer.register.name === 'register' &&
      offContainer.register.length === 1 &&
      Object.getOwnPropertyNames(offContainer).length === 0,
      'name=' + offContainer.register.name + ' length=' + offContainer.register.length +
        ' own=' + JSON.stringify(Object.getOwnPropertyNames(offContainer)));

    // The switch on: the block is installed on the PROTOTYPE, so the instance
    // still owns nothing and the member keeps the flags it replaced.
    const onRealm = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      blockServiceWorkers: true
    }));
    onRealm.dispatch();
    const onContainer = onRealm.sandbox.navigator.serviceWorker;
    // `String(fn)` inside the realm, so the toString guard the injector installs
    // is the one that answers.
    const proto = Object.getPrototypeOf(onContainer);
    const desc = Object.getOwnPropertyDescriptor(proto, 'register');
    h.assert('IMP-81: the blocked register keeps the native descriptor flags',
      !!desc && desc.enumerable === true && desc.writable === true &&
      desc.configurable === true && typeof desc.value === 'function',
      'descriptor=' + JSON.stringify(desc && {
        enumerable: desc.enumerable, writable: desc.writable, configurable: desc.configurable
      }));
    h.assert('IMP-81: the blocked register keeps the native name and arity',
      onContainer.register.name === 'register' && onContainer.register.length === 1,
      'name=' + onContainer.register.name + ' length=' + onContainer.register.length);
    h.assert('IMP-81: the blocked register prints as native',
      sourceInRealm(onRealm.sandbox, onContainer.register) ===
      'function register() { [native code] }',
      sourceInRealm(onRealm.sandbox, onContainer.register));
    h.assert('IMP-81: the patch adds no own property to the container',
      Object.getOwnPropertyNames(onContainer).length === 0 &&
      Object.keys(onContainer).length === 0,
      'names=' + JSON.stringify(Object.getOwnPropertyNames(onContainer)));

    // The refusal is a REJECTED PROMISE carrying a SecurityError, exactly like a
    // permissions-policy denial - never a synchronous throw and never a hang.
    const blocked = onContainer.register('/sw.js', { scope: '/' });
    h.assert('IMP-81: a blocked registration returns a promise instead of throwing',
      !!blocked && typeof blocked.then === 'function',
      'returned ' + String(blocked));
    const refusal = await blocked.then(
      () => null,
      (error) => error
    );
    h.assert('IMP-81: a blocked registration rejects with a SecurityError',
      !!refusal && refusal.name === 'SecurityError' &&
      /permissions policy/.test(String(refusal.message)) &&
      refusal instanceof onRealm.sandbox.DOMException,
      'rejection=' + (refusal && refusal.name + ': ' + refusal.message));
    h.assert('IMP-81: a blocked registration never reaches the real container',
      onRealm.captured.swRegistrations.length === 0,
      'registrations=' + JSON.stringify(onRealm.captured.swRegistrations));

    // Only `register` is refused: a registration this origin made before the
    // switch went on keeps answering, so the block cannot strand a live worker.
    const existing = await onContainer.getRegistrations();
    h.assert('IMP-81: the block leaves the other container members alone',
      Array.isArray(existing) && existing.length === 0,
      'getRegistrations answered ' + JSON.stringify(existing));

    // Reversible and invisible: no new global name, and the gate is the opt-in
    // read rather than an unconditional patch.
    const enumerableSs = runInContext(
      'Object.keys(globalThis).filter(function (k) { return /^ss[A-Za-z0-9_]*$/.test(k); })' +
      '.join(",")', onRealm.sandbox);
    h.assert('IMP-81: the block adds no enumerable ss* name to the window',
      enumerableSs === '',
      'Object.keys(window) still names ' + enumerableSs);
    h.assert('IMP-81: the block is gated on the opt-in key',
      /if \(config\.blockServiceWorkers === true\) \{/.test(injectorCode) &&
      injectorCode.indexOf('CONFIG_OPT_IN_BOOLEAN_KEYS') !== -1 &&
      injectorCode.indexOf("'blockServiceWorkers'") !== -1,
      'the block is installed unconditionally or the key is not whitelisted');
    h.assert('IMP-81: the refusal is the permissions-policy failure shape',
      injectorCode.indexOf("new globalThis.DOMException(SERVICE_WORKER_DENIED, 'SecurityError')") !== -1 &&
      injectorCode.indexOf('return Promise.reject(serviceWorkerPolicyError());') !== -1,
      'the refusal throws synchronously or returns a never-settling promise');
  }

  // =========================================================================
  // IMP-36 / IMP-37 / IMP-40 / IMP-41 / IMP-42 / IMP-43 / IMP-44 / IMP-45 /
  // IMP-54 / IMP-92 - the hot-path rows. Each block pins the NEW contract: the
  // noise tables are golden vectors (a range would pass on the old per-byte
  // hash too), the caches are pinned by the source shape that installs them,
  // and the two real bugs (IMP-54 `this`, IMP-92 cache key) are driven through
  // the realm.
  // =========================================================================
  {
    // The WebGL block is gated on `enableWebGlProtection` (lower-case `gl`),
    // which CONFIG does not set - so the shared realm never installs it and a
    // readPixels assertion there would pass on an unpatched prototype.
    const glRealm = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableWebGlProtection: true
    }));
    glRealm.dispatch();
    const gw = glRealm.sandbox;
    const canvas = gw.document.createElement('canvas');
    const gl = canvas.getContext('webgl');
    h.assert('IMP-36: the WebGL block installed in this realm',
      typeof gl.readPixels === 'function' &&
      typeof gl.getSupportedExtensions === 'function' &&
      typeof gl.getParameter(0x0D3A) === 'object',
      'patchWebGL did not run, so the rows below would pass vacuously');

    // IMP-36: readPixels noise comes from the 256-entry table. The expected
    // float32 values are the table's own sequence for (seed, index) - a golden
    // vector, not a range: the previous commit hashed
    // `seed + ':webgl:readPixels:' + index + ':'` per byte and answered
    // different numbers.
    // Typed arrays are built INSIDE the realm: the injector's `instanceof`
    // checks run against the realm's own intrinsics, so a host-realm array
    // would skip the noise branch entirely.
    const f32 = (n) => runInContext('new Float32Array(' + n + ')', gw);
    const u8 = (n) => runInContext('new Uint8Array(' + n + ')', gw);
    const goldenPixels = f32(4);
    gl.readPixels(0, 0, 1, 1, 0x1908, 0x1406, goldenPixels);
    h.assert('IMP-36: readPixels noise is the table sequence (golden vector)',
      goldenPixels[0] === 127.99977111816406 &&
      goldenPixels[1] === 128.00083923339844 &&
      goldenPixels[2] === 127.99967956542969,
      'got ' + JSON.stringify(Array.from(goldenPixels)));
    const againPixels = f32(4);
    gl.readPixels(0, 0, 1, 1, 0x1908, 0x1406, againPixels);
    h.assert('IMP-36: two reads of the same rectangle agree',
      goldenPixels.every((v, i) => v === againPixels[i]),
      'a read is not a pure function of (seed, index)');
    const bytePixels = u8(4);
    gl.readPixels(0, 0, 1, 1, 0x1908, 0x1401, bytePixels);
    h.assert('IMP-36: the byte path still truncates into 0..255',
      bytePixels[0] === 127 && bytePixels[1] === 128 && bytePixels[2] === 127 &&
      bytePixels[3] === 127,
      'got ' + JSON.stringify(Array.from(bytePixels)));
    // BUG-16: WebGL2 legal readback types also include Uint16Array (HALF_FLOAT,
    // UNSIGNED_SHORT, RGBA16UI, ...) and Uint32Array, and neither destination was
    // perturbed - so `readPixels(..., gl.HALF_FLOAT, dst16)` recovered the exact
    // stable GPU bytes the block exists to hide. The stub fills every element
    // with 0x80, so "noised" is "not every element is 128".
    // Typed arrays are built INSIDE the realm so the injector's `instanceof`
    // checks run against the realm's own intrinsics, and cast here so the
    // element type is a number rather than the loader's `unknown`.
    const u16 = (n) => runInContext('new Uint16Array(' + n + ')', gw) as Uint16Array;
    const u32 = (n) => runInContext('new Uint32Array(' + n + ')', gw) as Uint32Array;
    const halfPixels = u16(4);
    gl.readPixels(0, 0, 1, 1, 0x1908, 0x140B, halfPixels);
    const halfAgain = u16(4);
    gl.readPixels(0, 0, 1, 1, 0x1908, 0x140B, halfAgain);
    h.assert('BUG-16: a Uint16Array destination is noised and stays in range',
      Array.from(halfPixels).some((v) => v !== 128) &&
      Array.from(halfPixels).every((v) => Number.isInteger(v) && v >= 0 && v <= 0xffff),
      'got ' + JSON.stringify(Array.from(halfPixels)));
    h.assert('BUG-16: two Uint16 reads of the same rectangle agree',
      halfPixels.every((v, i) => v === halfAgain[i]),
      'a Uint16 read is not a pure function of (seed, index)');
    const wordPixels = u32(4);
    gl.readPixels(0, 0, 1, 1, 0x1401, 0x1405, wordPixels);
    h.assert('BUG-16: a Uint32Array destination is noised and stays in range',
      Array.from(wordPixels).some((v) => v !== 128) &&
      Array.from(wordPixels).every(
        (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff),
      'got ' + JSON.stringify(Array.from(wordPixels)));
    h.assert('IMP-36: the table is built once and the per-byte hash is gone',
      injectorCode.includes('READPIXELS_NOISE_TABLE') &&
      injectorCode.includes('readPixelsByteNoise') &&
      !injectorCode.includes("':webgl:readPixels:' + index"),
      'the per-byte string build is still in the injector');

    // IMP-92: the jitter cache must be keyed on (param, value). The stub's real
    // answer for 0x2000 changes between calls, so a cache keyed on the parameter
    // alone answers the second read with the first read's number.
    const drift = canvas.getContext('webgl');
    const firstRead = drift.getParameter(0x2000);
    drift.__drifting = 2.5;
    const secondRead = drift.getParameter(0x2000);
    h.assert('IMP-92: a changed value is re-jittered, not answered from cache',
      firstRead !== secondRead,
      'both reads answered ' + JSON.stringify(firstRead));
    drift.__drifting = 1.5;
    h.assert('IMP-92: the same (param, value) still reads the same number',
      drift.getParameter(0x2000) === firstRead,
      'the jitter is not stable per (param, value)');

    // IMP-41: the extension list is filtered, permuted once per context, and a
    // fresh array is handed back every call.
    const extA = gl.getSupportedExtensions();
    const extB = gl.getSupportedExtensions();
    h.assert('IMP-41: getSupportedExtensions answers a fresh array each call',
      Array.isArray(extA) && Array.isArray(extB) && extA !== extB &&
      extA.length === extB.length && extA.every((n, i) => n === extB[i]),
      'the cached array is handed back by reference');
    h.assert('IMP-41: the extension list stays inside the persona allowlist',
      extA.length > 0 && extA.length < HOST_WEBGL_EXTENSIONS.length &&
      extA.every((n) => HOST_WEBGL_EXTENSIONS.indexOf(n) !== -1),
      'got ' + JSON.stringify(extA));
    h.assert('IMP-41: the permutation is cached per context',
      injectorCode.includes('glExtensionCache') &&
      injectorCode.indexOf("hashString(seed + ':wglext:'") !== -1,
      'the per-call hash is still on the read path');
    h.assert('IMP-41: the vendor parameter list is hoisted',
      injectorCode.includes('GL_VENDOR_PARAMS') &&
      !injectorCode.includes('const vendorParams = ['),
      'the four constants are still rebuilt per getParameter call');
  }

  // IMP-37: the audio noise tables, as golden float32 values.
  {
    const audio = installInjector(h.ROOT, Object.assign({}, CONFIG));
    audio.dispatch();
    const aw = audio.sandbox;
    const buffer = new aw.AudioBuffer([runInContext('new Float32Array(8)', aw)]);
    // The live array is written through the buffer's own slot, not through the
    // proxy: a proxy write marks the sample as written and it reads back clean.
    // Index 1, not 0: the old per-sample hash and the table agree at slot 0
    // (the avalanche maps 0 to 0), so a golden at index 0 cannot tell the two
    // apart. Index 1 lands in slot 167.
    buffer.__channels[0][1] = 0.5;
    const view = buffer.getChannelData(0);
    h.assert('IMP-37: channel noise is the table sequence (golden vector)',
      view[1] === 0.4999999701976776,
      'got ' + JSON.stringify(view[1]));
    const analyser = new aw.AnalyserNode();
    const freqData = runInContext('new Float32Array(4)', aw);
    analyser.getFloatFrequencyData(freqData);
    h.assert('IMP-37: the analyser float path reads the table (golden vector)',
      freqData[1] === 0.001000001560896635,
      'got ' + JSON.stringify(freqData[1]));
    h.assert('IMP-37: the tables replace the per-sample hash',
      injectorCode.includes('audioNoiseTable') &&
      injectorCode.includes('audioTableNoise') &&
      !injectorCode.includes("':audio:float:' + i"),
      'a per-sample string build is still on the analyser path');
  }

  // IMP-40: the font shorthand is parsed once per measureText call.
  {
    const ctx = w.document.createElement('canvas').getContext('2d');
    ctx.font = '12px NoSuchFamily';
    const measured = ctx.measureText('x');
    h.assert('IMP-40: a masked family is measured through the substitute',
      measured.width === 10,
      'width was ' + JSON.stringify(measured.width));
    h.assert('IMP-40: the original font is restored after the substitute',
      ctx.font === '12px NoSuchFamily',
      'font was ' + JSON.stringify(ctx.font));
    ctx.font = '12px Arial';
    h.assert('IMP-40: an allowed family is measured natively',
      ctx.measureText('x').width === 20,
      'an allowed family was substituted');
    h.assert('IMP-40: the shorthand is parsed once and the list is reused',
      injectorCode.includes('isMaskedFontList(parsed.families)') &&
      !injectorCode.includes('isMaskedFontRequest'),
      'the mask check still re-parses the shorthand');
    h.assert('IMP-40: the per-call regex literals are hoisted',
      injectorCode.includes('FONT_SIZE_RE') &&
      injectorCode.includes('INDEX_KEY_RE') &&
      (injectorCode.match(/INDEX_KEY_RE = \/\^\\d\+\$\//g) || []).length === 1 &&
      !injectorCode.includes("/^\\d+$/.test(prop)"),
      'a regex literal is still compiled inside a call or a loop');
  }

  // IMP-42: the memory triples and the resolution hash are derived once.
  {
    const m1 = w.performance.memory;
    const first = [m1.jsHeapSizeLimit, m1.totalJSHeapSize, m1.usedJSHeapSize];
    const second = [m1.jsHeapSizeLimit, m1.totalJSHeapSize, m1.usedJSHeapSize];
    h.assert('IMP-42: repeated memory reads agree',
      first.every((v, i) => v === second[i]),
      'a read moved between calls');
    h.assert('IMP-42: the memory triples are precomputed',
      injectorCode.includes('const memoryNoise = {') &&
      !injectorCode.includes("jitter('ml'"),
      'the hashes are still re-derived per read');
    h.assert('IMP-42: the resolution hash is derived once',
      injectorCode.includes("const memNoiseHash = hashString(seed + ':membytes:' + memBaseBytes)") &&
      injectorCode.includes('const noiseHash = memNoiseHash;') &&
      !injectorCode.includes('const noiseHash = hashString('),
      'the roll key is still hashed per resolution');
  }

  // IMP-43 / IMP-44 / IMP-45: bounded, memoised derivations.
  {
    h.assert('IMP-43: the device id derivation is memoised and bounded',
      injectorCode.includes('deviceIdMemo') &&
      injectorCode.includes('deviceIdMemo.size >= 256'),
      'the memo is missing or unbounded');
    const devices = w.navigator.mediaDevices;
    const listA = await devices.enumerateDevices();
    const listB = await devices.enumerateDevices();
    h.assert('IMP-43: two enumerations report the same masked ids',
      listA.length === listB.length &&
      listA.every((d, i) => d.deviceId === listB[i].deviceId),
      'the memo changed an id between calls');
    // BUG-29: the per-message nativeCanPlay map is gone; every API now derives
    // its answer from the bounded per-family codec record, so an unknown
    // container cannot grow a map and call order cannot change an answer.
    h.assert('IMP-44 / BUG-29: no per-request codec map or call-order cache remains',
      !injectorCode.includes('nativeCanPlay') &&
      injectorCode.includes('const codecRecords = new Map()') &&
      injectorCode.includes('function codecRecordFor'),
      'call-order dependent codec memory is still present');
    const probe = new w.HTMLMediaElement();
    probe.canPlayType('video/x-shape-shift-unknown');
    h.assert('IMP-44: an unknown container still answers natively',
      typeof probe.canPlayType('video/mp4') === 'string',
      'canPlayType stopped answering');
    const config = { mediaType: 'video', width: 1920, height: 1080, bitrate: 8000000 };
    const snapshot = JSON.stringify(config);
    const infoA = await w.navigator.mediaCapabilities.decodingInfo(config);
    const infoB = await w.navigator.mediaCapabilities.decodingInfo(config);
    h.assert('IMP-45: decodingInfo is stable for one configuration object',
      JSON.stringify(infoA) === JSON.stringify(infoB),
      'two resolutions of one object disagreed');
    h.assert('IMP-45: decodingInfo leaves the configuration alone',
      JSON.stringify(config) === snapshot,
      'the configuration object was mutated');
    h.assert('IMP-45: the roll is memoised per configuration object',
      injectorCode.includes('powerRollCache') &&
      !injectorCode.includes("roll('power', JSON.stringify(configuration)) < 0.1"),
      'the roll still re-serialises the dictionary per call');
  }

  // IMP-54: getGamepads forwards the receiver.
  {
    const pads = w.navigator.getGamepads();
    h.assert('IMP-54: the receiver\'s own slot count is used',
      pads.length === 4,
      'the navigator answered ' + pads.length + ' slots');
    const borrowed = w.navigator.getGamepads.call({ __gamepadSlots: 2 });
    h.assert('IMP-54: a borrowed call derives from the receiver, not navigator',
      borrowed.length === 2,
      'a borrowed call answered ' + borrowed.length + ' slots');
  }

  // =========================================================================
  // BUG-08 - the worker persona mirrors what the PAGE spoofs.
  //
  // The predicate was `enableUserAgentProtection !== false` while the install
  // gate is `=== true`. The reachable config always carries that key as a
  // BOOLEAN (the payload completeness check refuses a payload that omits it),
  // so the two spellings answer the same thing on every payload that installs -
  // which is why the assertion below is a regression PIN for the shipped
  // default rather than a reproduction of a live divergence. It still has to
  // hold: with the toggle off, the worker must not redeclare seven native
  // accessors with shims that only re-answer the host's own values.
  // =========================================================================
  {
    const hostUad = () => ({
      brands: [{ brand: 'HostBrand', version: '1' }], mobile: false, platform: 'HostOS',
      getHighEntropyValues: () => Promise.resolve({ architecture: 'arm', bitness: '64' })
    });
    const withUad = (sandbox) => {
      defineNav(sandbox.Navigator.prototype, 'userAgentData', () => hostUad());
    };
    const personaOf = (cfg, tweak) => {
      const realm = installInjector(h.ROOT, cfg, undefined, tweak);
      realm.dispatch();
      new realm.sandbox.Worker('./classic-worker.js');
      const blob = realm.captured.blobs[realm.captured.blobs.length - 1];
      return { realm, persona: personaFromBootstrap(blob ? blob.__parts.join('') : '') };
    };
    const uaOff = personaOf(Object.assign({}, CONFIG, { enableUserAgentProtection: false }), withUad);
    const uaOn = personaOf(Object.assign({}, CONFIG, { enableUserAgentProtection: true }), withUad);
    // The positive control: the same observation path, on a realm that DOES
    // spoof the UA. Without it, an empty persona would read as a pass.
    h.assert('BUG-08: the worker persona repeats the UA surfaces when the page spoofs them',
      !!uaOn.persona && typeof uaOn.persona.userAgent === 'string' &&
      typeof uaOn.persona.platform === 'string' &&
      typeof uaOn.persona.appVersion === 'string' &&
      !!uaOn.persona.userAgentData,
      'persona keys: ' + JSON.stringify(uaOn.persona ? Object.keys(uaOn.persona) : null));
    h.assert('BUG-08: a default install carries no UA override into the worker realm',
      !!uaOff.persona &&
      !('userAgent' in uaOff.persona) && !('appVersion' in uaOff.persona) &&
      !('platform' in uaOff.persona) && !('userAgentData' in uaOff.persona) &&
      // The realm still gets the surfaces the page DOES spoof.
      !('hardwareConcurrency' in uaOff.persona) &&
      !('deviceMemory' in uaOff.persona),
      'persona keys: ' + JSON.stringify(uaOff.persona ? Object.keys(uaOff.persona) : null));
  }

  // =========================================================================
  // BUG-09 - `navigator.language` and `Intl` follow the SAME gate.
  //
  // The accessor block used to sit inside the user-agent gate, so the legal
  // config `{shuffleLanguages: true, enableUserAgentProtection: false}` made
  // `Intl.DateTimeFormat().resolvedOptions().locale`, the Date `toLocale*`
  // default and the worker realm report the persona locale while
  // `navigator.language`/`languages` stayed the host's: one read, two machines.
  // The realm's host language is deliberately NOT the persona's, so a pass here
  // cannot be the host answering itself.
  // =========================================================================
  {
    const langRealm = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableUserAgentProtection: false
    }), undefined, (sandbox) => {
      // A host language no persona table names, so the two readings can only
      // agree if the accessor is actually spoofed.
      Object.defineProperty(sandbox.Navigator.prototype, 'language', {
        get: () => 'zz-ZZ', enumerable: true, configurable: true
      });
      Object.defineProperty(sandbox.Navigator.prototype, 'languages', {
        get: () => ['zz-ZZ'], enumerable: true, configurable: true
      });
    });
    langRealm.dispatch();
    const langSandbox = langRealm.sandbox;
    const navigatorLanguage = runInContext('navigator.language', langSandbox);
    const navigatorLanguages = runInContext('navigator.languages', langSandbox);
    const intlLocale = runInContext(
      'Intl.DateTimeFormat().resolvedOptions().locale', langSandbox);
    new langSandbox.Worker('./classic-worker.js');
    const langBlob = langRealm.captured.blobs[langRealm.captured.blobs.length - 1];
    const langPersona = personaFromBootstrap(langBlob ? langBlob.__parts.join('') : '');
    h.assert('BUG-09: navigator.language follows the Intl locale, not the UA gate',
      navigatorLanguage !== 'zz-ZZ' && navigatorLanguage === intlLocale &&
      navigatorLanguages.length > 0 && navigatorLanguages[0] === navigatorLanguage,
      'language=' + JSON.stringify(navigatorLanguage) +
      ' intl=' + JSON.stringify(intlLocale) +
      ' languages=' + JSON.stringify(navigatorLanguages));
    h.assert('BUG-09: the worker persona repeats that same locale',
      !!langPersona && langPersona.language === navigatorLanguage,
      'worker language=' + JSON.stringify(langPersona && langPersona.language));
  }

  // =========================================================================
  // BUG-10 - `getHighEntropyValues` answers the PERSONA's machine.
  //
  // Both copies rebuilt the dictionary by copying the host's and overriding five
  // fields, so `['architecture','bitness','wow64','model']` returned the host's
  // answers - an Apple-silicon machine behind a Windows persona reported
  // `platform: 'Windows', architecture: 'arm'`, which no real browser produces.
  // =========================================================================
  {
    const hostValues = {
      brands: [{ brand: 'HostBrand', version: '1' }], mobile: false, platform: 'HostOS',
      platformVersion: '14.5.0', fullVersionList: [{ brand: 'HostBrand', version: '1' }],
      architecture: 'arm', bitness: '64', wow64: false, model: 'MacBookPro18,3',
      uaFullVersion: '126.0.6478.127'
    };
    const hostUad = () => ({
      brands: hostValues.brands, mobile: false, platform: hostValues.platform,
      getHighEntropyValues: () => Promise.resolve(Object.assign({}, hostValues))
    });
    const highEntropy = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableUserAgentProtection: true, persona: 'windows'
    }), undefined, (sandbox) => {
      defineNav(sandbox.Navigator.prototype, 'userAgentData', hostUad);
    });
    highEntropy.dispatch();
    const values = await runInContext(
      'navigator.userAgentData.getHighEntropyValues(' +
      '["architecture","bitness","wow64","model","platform"])', highEntropy.sandbox);
    h.assert('BUG-10: the page high-entropy dictionary describes the persona OS',
      values.architecture === 'x86' && values.bitness === '64' &&
      values.wow64 === false && values.platform === 'Windows' &&
      values.model === '' &&
      values.uaFullVersion === undefined &&
      typeof values.brands === 'object',
      JSON.stringify(values));
    // The worker half, against the same Apple-silicon host dictionary.
    const workerSandbox = buildWorkerRealm(h, hostValues, {
      platform: 'Win32', userAgent: 'persona-ua', appVersion: 'persona-app',
      language: 'en-US', languages: ['en-US'],
      userAgentData: {
        brands: [{ brand: 'Chromium', version: '156' }], mobile: false, platform: 'Windows',
        architecture: 'x86', bitness: '64', wow64: false, uaFullVersion: '156.0.0.0'
      }
    });
    const workerValues = await runInContext(
      'navigator.userAgentData.getHighEntropyValues(' +
      '["architecture","bitness","wow64","model","platform","uaFullVersion"])', workerSandbox);
    h.assert('BUG-10: the worker high-entropy dictionary describes the same persona',
      workerValues.architecture === 'x86' && workerValues.bitness === '64' &&
      workerValues.wow64 === false && workerValues.platform === 'Windows' &&
      workerValues.model === '' && workerValues.uaFullVersion === '156.0.0.0',
      JSON.stringify(workerValues));
  }

  // =========================================================================
  // BUG-14 - every worker bootstrap blob URL is revoked.
  //
  // Each `new Worker(...)` allocated a fresh blob and object URL and nothing
  // ever revoked one, so a page that creates workers in a loop grew MAIN-world
  // memory without bound. The fake URL now records every created and every
  // revoked URL, and a Worker constructed from an already-revoked URL is
  // reported: a revoked URL cannot be fetched again.
  // =========================================================================
  {
    const workerRealm = installInjector(h.ROOT, CONFIG);
    workerRealm.dispatch();
    const wr = workerRealm.sandbox;
    const urlsBefore = wr.captured.urls.length;
    new wr.Worker('./one.js');
    new wr.Worker('./two.js');
    new wr.Worker('./three.js', { type: 'module' });
    const created = wr.captured.urls.slice(urlsBefore);
    // The module worker needs TWO URLs (its own shim module plus the bootstrap),
    // the classic ones one each.
    h.assert('BUG-14: each construction allocates its own bootstrap URL(s)',
      created.length === 4 && created.every((url) => /^blob:/.test(url)),
      'created ' + JSON.stringify(created));
    h.assert('BUG-14: a worker is never constructed from a URL revoked too early',
      wr.captured.revokedFetches.length === 0,
      JSON.stringify(wr.captured.revokedFetches));
    // The revocation is on a bounded timer that has to outlast the worker's own
    // script fetch, so the assertion waits for it rather than reading a flag.
    await new Promise((resolve) => setTimeout(resolve, 2400));
    const revocations = wr.captured.urlRevocations;
    const live = created.filter((url) => revocations.indexOf(url) === -1);
    const doubleRevoked = created.filter(
      (url) => revocations.filter((seen) => seen === url).length > 1);
    h.assert('BUG-14: every bootstrap blob URL is revoked exactly once',
      live.length === 0 && doubleRevoked.length === 0,
      'still live: ' + JSON.stringify(live) + ' revoked twice: ' + JSON.stringify(doubleRevoked));
  }

  // =========================================================================
  // BUG-17 / BUG-20 - createImageBitmap(canvas) noises the pixels, consumes
  // nothing, and a failed commit still returns a usable bitmap.
  //
  // The old path called transferFromImageBitmap on a 2d context (not a method
  // there) and transferToImageBitmap on the context rather than the canvas, so
  // every canvas-sourced call threw into a catch that returned the raw native
  // bitmap. The fixed path draws the bitmap into a scratch canvas and calls the
  // canvas's own transferToImageBitmap; the original bitmap is never consumed.
  // =========================================================================
  {
    const bitmapRealm = installInjector(h.ROOT, CONFIG);
    bitmapRealm.dispatch();
    const bw = bitmapRealm.sandbox;
    const source = new bw.HTMLCanvasElement();
    const good = await bw.createImageBitmap(source);
    h.assert('BUG-17: a canvas source still resolves to a usable bitmap',
      !!good && good.__consumed === false &&
      bw.captured.transferredBitmaps.indexOf(good) === -1 &&
      bw.captured.transferredBitmaps.length === 0,
      'consumed=' + (good && good.__consumed) +
      ' transfers=' + bw.captured.transferredBitmaps.length);
    h.assert('BUG-20: createImageBitmap(canvas) returns noised pixels',
      !!good && good.__pixels.length === source.__pixels.length &&
      good.__pixels.some((value, i) => value !== source.__pixels[i]),
      'bitmap pixels were the raw canvas');
    const consumedBefore = bw.captured.transferredBitmaps.length;
    bw.captured.failTransferToBitmap = true;
    // A fallback that re-decoded the bitmap it had just consumed would REJECT
    // here (a closed ImageBitmap is not a valid source), so the failure is
    // recorded and reported instead of aborting the suite at this line.
    let failed = null;
    let failedError = null;
    try {
      failed = await bw.createImageBitmap(source);
    } catch (e) {
      failedError = String((e && e.message) || e);
    }
    const consumedByFailedCall = bw.captured.transferredBitmaps.slice(consumedBefore);
    bw.captured.failTransferToBitmap = false;
    h.assert('BUG-20: the bitmap commit really failed',
      consumedByFailedCall.length === 0,
      'the failing path consumed ' + consumedByFailedCall.length + ' bitmap(s)');
    h.assert('BUG-17: the fallback returns a fresh bitmap, never the consumed one',
      failedError === null && !!failed && failed.__consumed === false &&
      bw.captured.transferredBitmaps.indexOf(failed) === -1,
      'error=' + JSON.stringify(failedError) +
      ' consumed=' + (failed && failed.__consumed));
  }

  // =========================================================================
  // IMP-01 - the audio view proxy allocates nothing per property read.
  //
  // `readIndex`, `readSnapshot`, `markRange`, `markWritten` and `iteratorFor`
  // were declared INSIDE the `get` trap, so every read of `view[i]`, `view.length`
  // or `view.forEach` re-created five closures - per sample of a 1024..32768
  // element baseline pass. The observable consequence (beyond the allocation) is
  // identity: a native typed array hands out ONE `forEach`/`at`/`slice`, and the
  // old proxy handed out a fresh closure per read.
  // =========================================================================
  {
    const hoisted = ['const readIndex = function (idx) {',
      'const readSnapshot = function () {',
      'const markRange = function (start, end) {',
      'const markWritten = function (prop, args) {',
      'const iteratorFor = function (entries) {'];
    const handlerAt = injectorCode.indexOf('const makeChannelHandler = function');
    const getTrapAt = injectorCode.indexOf('get: function (target, prop) {', handlerAt);
    const misplaced = hoisted.filter((decl) => {
      const at = injectorCode.indexOf(decl, handlerAt);
      return at === -1 || at > getTrapAt;
    });
    h.assert('IMP-01: the channel-view helpers are hoisted out of the get trap',
      handlerAt !== -1 && getTrapAt !== -1 && misplaced.length === 0,
      'still inside the trap: ' + JSON.stringify(misplaced) +
      ' (handler@' + handlerAt + ' trap@' + getTrapAt + ')');
    const live = new Float32Array(8);
    live[1] = 0.5;
    const impBuffer = new w.AudioBuffer([live]);
    const impView = impBuffer.getChannelData(0);
    const unstable = ['forEach', 'at', 'slice', 'subarray', 'keys', 'entries', 'values']
      .filter((key) => impView[key] !== impView[key]);
    h.assert('IMP-01: the view hands out one stable member per name, as a typed array does',
      unstable.length === 0 && impView[Symbol.iterator] === impView[Symbol.iterator],
      'fresh closure per read: ' + JSON.stringify(unstable));
  }

  // =========================================================================
  // FEAT-03 - the self-test compares the ISOLATED sample with the value the
  // PAGE reads.
  //
  // Every digest the report printed was sampled in the ISOLATED realm, so a MAIN
  // world that never installed - or that was patched differently - looked exactly
  // like a healthy one. The report now asks the MAIN world, over the private
  // port, for its value of the cheap surfaces and prints a per-surface verdict.
  // The stand-in ISOLATED realm below is deliberately NOT the patched one, so a
  // "mismatch" is what a divergence looks like on the wire.
  // =========================================================================
  {
    const mainRealm = installInjector(h.ROOT, CONFIG);
    mainRealm.dispatch();
    const mainSandbox = mainRealm.sandbox;
    const selfTest = buildSelfTestRealm(h);
    // The ISOLATED end of the private bridge, exactly as content_main.js holds
    // it: `postToMain` on the port and a listener for the reply.
    let replyHandler = null;
    const received = [];
    mainSandbox.__port.onmessage = (event) => {
      received.push(event.data);
      if (replyHandler) replyHandler(event.data);
    };
    const requestMainSample = (ids) => new Promise((resolve) => {
      // The production caller (content_main.js) gives up after a bounded wait so
      // the Options request cannot hang on a MAIN world that never installed;
      // the stand-in does the same, or a broken transport would hang the suite
      // instead of failing it.
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        replyHandler = null;
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 1200);
      const unsubscribe = () => { clearTimeout(timer); replyHandler = null; };
      replyHandler = (data) => {
        if (!data || data.type !== 'SS_MAIN_SAMPLE_RESULT' || data.protocol !== 1) return false;
        clearTimeout(timer);
        finish(data.samples && typeof data.samples === 'object' ? data.samples : null);
        return true;
      };
      try {
        mainSandbox.__port.postMessage({ type: 'SS_MAIN_SAMPLE', protocol: 1, surfaces: ids });
      } catch {
        // A detached port (the opaque-frame retry replaced the bridge) throws.
        unsubscribe();
        finish(null);
      }
    });
    const bindSampler = runInContext('globalThis.ssBindMainSampler', selfTest);
    const reportFn = runInContext('globalThis.ssTestFingerprintReport', selfTest);
    // FEAT-01: derive the requested ids from the self-test file so this suite
    // works both before and after the 9-id expansion lands.
    const idsMatch = /const MAIN_SAMPLE_IDS = \[([^\]]*)\]/.exec(
      h.read('content/test_fingerprint.js'));
    const expectedIds: string[] = [];
    if (idsMatch) {
      const re = /'([^']+)'/g;
      let m;
      while ((m = re.exec(idsMatch[1])) !== null) expectedIds.push(m[1]);
    }
    if (expectedIds.length === 0) {
      expectedIds.push('canvas', 'webgl', 'screen', 'timezone', 'useragent');
    }
    h.assert('FEAT-03: the report exposes a binding for the MAIN-world sampler',
      typeof bindSampler === 'function' && bindSampler(requestMainSample) === true,
      'typeof ssBindMainSampler=' + typeof bindSampler);

    const divergent = await reportFn();
    const divergentVerdicts = Object.keys(divergent.mainWorld || {})
      .map((id) => id + '=' + divergent.mainWorld[id]).sort();
    // BUG-15: a surface whose ISOLATED sampler answered a sentinel (this VM's
    // canvas/WebGL fixtures have no 2D/WebGL context) is `unavailable`, never
    // `match`. Every surface both sides could actually sample has to report a
    // mismatch, and at least five do here.
    const divergentValues = Object.keys(divergent.mainWorld || {})
      .map((id) => divergent.mainWorld[id]);
    const divergentMismatches = divergentValues.filter((value) => value === 'mismatch').length;
    h.assert('FEAT-03: a MAIN world that disagrees with the self-test reads as mismatch',
      Object.keys(divergent.mainWorld || {}).length === expectedIds.length &&
      divergentValues.every((value) => value === 'mismatch' || value === 'unavailable' || value === 'match') &&
      divergentMismatches >= 5 &&
      Array.isArray(divergent.mainWorldOnly) && divergent.mainWorldOnly.length > 0,
      JSON.stringify(divergentVerdicts));
    h.assert('FEAT-03: the sample travelled on the private port, not on the window',
      received.some((data) => data && data.type === 'SS_MAIN_SAMPLE_RESULT') &&
      mainRealm.posted.every((entry) => !/MAIN_SAMPLE/.test(JSON.stringify(entry.data || {}))),
      'window posts: ' + JSON.stringify(mainRealm.posted.map((entry) => entry.data)));

    // The other direction: pinned to the samples the page actually answered, the
    // same comparison has to read as a MATCH - a verdict that is always
    // "mismatch" would prove nothing.
    const pageSamples = await requestMainSample(expectedIds);
    const agreeing = await reportFn(pageSamples || {});
    h.assert('FEAT-03: an identical page sample reads as match',
      !!pageSamples &&
      Object.keys(agreeing.mainWorld).length === expectedIds.length &&
      Object.keys(agreeing.mainWorld).every((id) => agreeing.mainWorld[id] === 'match'),
      JSON.stringify(agreeing.mainWorld));

    // And a realm that never bound a sampler says so instead of claiming a match.
    const unbound = buildSelfTestRealm(h);
    const unboundReport = await runInContext('globalThis.ssTestFingerprintReport()', unbound);
    h.assert('FEAT-03: no bound sampler reads as unavailable, never as match',
      Object.keys(unboundReport.mainWorld).length === expectedIds.length &&
      Object.keys(unboundReport.mainWorld).every(
        (id) => unboundReport.mainWorld[id] === 'unavailable'),
      JSON.stringify(unboundReport.mainWorld));
  }

  // =========================================================================
  // ROUND 8 - MAIN-world hardening regressions.
  // =========================================================================
  const fnv32 = function (str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
  };

  // BUG-17: Intl explicit requests must survive; only unspecified fields take
  // the persona default, and new.target subclassing is preserved.
  {
    const pristine = createContext({});
    const nativeLocs = ['ar-EG', 'th-TH', 'ja-JP'];
    const locDrift = nativeLocs.filter((locale) => {
      const expr = 'JSON.stringify(new Intl.NumberFormat(' + JSON.stringify(locale) +
        ').resolvedOptions())';
      return runInContext(expr, w) !== runInContext(expr, pristine);
    });
    h.assert('BUG-17: explicit locales keep their native locale/calendar/numberingSystem',
      locDrift.length === 0,
      'explicit locale drift: ' + locDrift.join(', '));
    const explicitHostLocale = runInContext(
      'new Intl.NumberFormat("en-US").resolvedOptions().locale', w);
    h.assert('BUG-17: explicit host-default locale is not rewritten',
      explicitHostLocale === 'en-US', 'got ' + explicitHostLocale);
    const hostZone = runInContext('new Intl.DateTimeFormat().resolvedOptions().timeZone', pristine);
    const explicitZone = runInContext(
      'new Intl.DateTimeFormat("en-US", { timeZone: ' + JSON.stringify(hostZone) +
      ' }).resolvedOptions().timeZone', w);
    h.assert('BUG-17: explicit host-default time zone is not rewritten',
      explicitZone === hostZone, 'explicit zone=' + explicitZone + ' host=' + hostZone);
    const japaneseCalendar = runInContext(
      'new Intl.DateTimeFormat("en-US", { calendar: "japanese" }).resolvedOptions().calendar', w);
    h.assert('BUG-17: an explicit calendar option survives an explicit locale',
      japaneseCalendar === 'japanese', 'got ' + japaneseCalendar);
    const japaneseDefaultLocale = runInContext(
      'new Intl.DateTimeFormat(undefined, { calendar: "japanese" }).resolvedOptions()', w);
    h.assert('BUG-17: explicit calendar survives locale replacement',
      japaneseDefaultLocale.calendar === 'japanese',
      'calendar=' + japaneseDefaultLocale.calendar);
    const defaultOptions = runInContext(
      'new Intl.DateTimeFormat().resolvedOptions()', w);
    h.assert('BUG-17: unspecified locale/calendar/numberingSystem take persona defaults',
      defaultOptions.locale === w.navigator.language &&
      defaultOptions.calendar === 'gregory' &&
      defaultOptions.numberingSystem === 'latn',
      JSON.stringify(defaultOptions));
    const explicitNumbering = runInContext(
      'new Intl.NumberFormat("ar-EG", { numberingSystem: "latn" }).resolvedOptions().numberingSystem',
      w);
    h.assert('BUG-17: explicit numberingSystem survives and explicit locale is not normalized',
      explicitNumbering === 'latn', 'got ' + explicitNumbering);
    const subclasses = runInContext(`(function () {
      var names = ['DateTimeFormat','NumberFormat','Collator','PluralRules',
        'RelativeTimeFormat','Segmenter','ListFormat','DisplayNames'];
      var args = { DisplayNames: ['en', { type: 'language' }] };
      var bad = [];
      for (var i = 0; i < names.length; i++) {
        var name = names[i];
        var Base = Intl[name];
        class Sub extends Base {}
        try {
          var a = args[name] || [];
          var instance = new (Function.prototype.bind.apply(Sub, [null].concat(a)))();
          if (!(instance instanceof Sub) || Object.getPrototypeOf(instance) !== Sub.prototype) {
            bad.push(name + ':prototype');
          }
          if (instance.constructor !== Sub) bad.push(name + ':constructor');
          if (Object.getPrototypeOf(Sub) !== Base) bad.push(name + ':static-chain');
        } catch (e) { bad.push(name + ':throw ' + e.message); }
      }
      return bad;
    })()`, w);
    h.assert('BUG-17: every Intl constructor preserves new.target subclassing',
      Array.isArray(subclasses) && subclasses.length === 0,
      JSON.stringify(subclasses));
  }

  // BUG-20: exporters must never probe/lock the source canvas to 2d, so a
  // canvas still acquires WebGL after toDataURL/toBlob/convertToBlob.
  {
    const lockCanvas = new w.HTMLCanvasElement(4, 4);
    lockCanvas.toDataURL();
    const acquiredGl = lockCanvas.getContext('webgl');
    h.assert('BUG-20: toDataURL does not lock the source canvas to a 2d context',
      !!acquiredGl && lockCanvas.__context === null,
      'webgl=' + !!acquiredGl + ' 2dLocked=' + (lockCanvas.__context !== null));
    const lockOffscreen = new w.OffscreenCanvas(4, 4);
    await lockOffscreen.convertToBlob({ type: 'image/png' });
    const acquiredGlOff = lockOffscreen.getContext('webgl');
    h.assert('BUG-20: convertToBlob does not lock the source OffscreenCanvas to 2d',
      !!acquiredGlOff && lockOffscreen.__context === null,
      'webgl=' + !!acquiredGlOff + ' 2dLocked=' + (lockOffscreen.__context !== null));
  }

  // BUG-21: audio bulk writes, reordering, negative bounds, channel coercion and
  // cross-realm copy methods.
  {
    const raw = Float32Array.from([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);
    const buf = new w.AudioBuffer([Float32Array.from(raw)]);
    const view = buf.getChannelData(0);
    const baseline = Array.from({ length: raw.length }, (_, i) => view[i]);
    const noopResult = view.copyWithin(0, 0, 0);
    h.assert('BUG-21: a no-op copyWithin reveals no raw sample and returns the view',
      noopResult === view &&
      baseline.every((v, i) => view[i] === v) &&
      baseline.some((v, i) => v !== raw[i]),
      'view=' + JSON.stringify(Array.from(view)));
    view.reverse();
    h.assert('BUG-21: reverse reorders the noised view and commits consistently',
      Array.from(view).every((v, i) => v === baseline[raw.length - 1 - i]) &&
      Array.from(view).some((v, i) => v !== raw[raw.length - 1 - i]),
      'reversed=' + JSON.stringify(Array.from(view)));
    const sortBuf = new w.AudioBuffer([Float32Array.from(raw)]);
    const sortView = sortBuf.getChannelData(0);
    const sortBaseline = Array.from({ length: raw.length }, (_, i) => sortView[i]);
    const sortedExpected = sortBaseline.slice().sort();
    sortView.sort();
    const rawSorted = Array.from(raw).sort();
    h.assert('BUG-21: sort orders the noised view, never the raw samples',
      Array.from(sortView).every((v, i) => v === sortedExpected[i]) &&
      Array.from(sortView).some((v, i) => v !== rawSorted[i]),
      'sorted=' + JSON.stringify(Array.from(sortView)));
    const fillBuf = new w.AudioBuffer([Float32Array.from(raw)]);
    const fillView = fillBuf.getChannelData(0);
    const fillBefore = Array.from({ length: raw.length }, (_, i) => fillView[i]);
    fillView.fill(0.5, -2);
    h.assert('BUG-21: negative fill bounds clamp relative to the end',
      fillView[6] === 0.5 && fillView[7] === 0.5 &&
      fillView[0] === fillBefore[0] && fillView[0] !== raw[0],
      'view=' + JSON.stringify(Array.from(fillView)));
    const keyBuf = new w.AudioBuffer([Float32Array.from(raw), Float32Array.from(raw)]);
    const chZero = keyBuf.getChannelData(0);
    h.assert('BUG-21: string channel keys share the numeric channel view',
      keyBuf.getChannelData('0') === chZero &&
      keyBuf.getChannelData(new Number(0)) === chZero &&
      keyBuf.getChannelData(1) !== chZero,
      'string key returned a second proxy');

    const crossRealm = createContext({});
    const dest = runInContext('new Float32Array(3)', crossRealm);
    keyBuf.copyFromChannel(dest, '0');
    h.assert('BUG-21: copyFromChannel accepts a cross-realm Float32Array',
      dest[0] === chZero[0] && dest[1] === chZero[1] && dest[2] === chZero[2],
      'dest=' + JSON.stringify(Array.from(dest)) + ' ch=' +
      JSON.stringify([chZero[0], chZero[1], chZero[2]]));
    const negDest = new Float32Array(3);
    negDest.fill(0.25);
    keyBuf.copyFromChannel(negDest, 0, -1);
    h.assert('BUG-21: a negative copyFrom start wraps unsigned and copies nothing',
      Array.from(negDest).every((v) => v === 0.25),
      'dest=' + JSON.stringify(Array.from(negDest)));

    const writeBuf = new w.AudioBuffer([Float32Array.from(raw)]);
    const writeView = writeBuf.getChannelData(0);
    const crossSource = runInContext('new Float32Array([0.9, 0.8, 0.7, 0.6])', crossRealm);
    writeBuf.copyToChannel(crossSource, '0', 6);
    h.assert('BUG-21: copyToChannel accepts cross-realm input and copies only what fits',
      writeView[6] === Math.fround(0.9) && writeView[7] === Math.fround(0.8) &&
      writeView[0] !== 0.9 && Math.abs(writeView[0] - raw[0]) < 1e-6,
      'view=' + JSON.stringify(Array.from(writeView)));
    let pastEndError = null;
    try { writeBuf.copyToChannel(Float32Array.from([0.5, 0.6]), 0, 100); } catch (e) { pastEndError = e; }
    h.assert('BUG-21: copyToChannel past the end is a native no-op, not a RangeError',
      pastEndError === null && writeView[6] === Math.fround(0.9) &&
      writeView[7] === Math.fround(0.8),
      'error=' + pastEndError + ' view=' + JSON.stringify([writeView[6], writeView[7]]));
    let negStartError = null;
    try { writeBuf.copyToChannel(Float32Array.from([0.5, 0.6]), 0, -1); } catch (e) { negStartError = e; }
    h.assert('BUG-21: a negative copyTo start wraps unsigned and writes nothing',
      negStartError === null && writeView[6] === Math.fround(0.9) &&
      writeView[7] === Math.fround(0.8),
      'error=' + negStartError);
  }

  // BUG-22: audio method shapes, real constructor, float32 reads and analyser
  // read counters.
  {
    const shapeBuf = new w.AudioBuffer([runInContext('new Float32Array(8)', w)]);
    const shapeView = shapeBuf.getChannelData(0);
    const expectedLengths: Record<string, number> = {
      set: 1, fill: 1, copyWithin: 2, reverse: 0, sort: 1, forEach: 1,
      at: 1, slice: 2, subarray: 2, keys: 0, entries: 0, values: 0,
      map: 1, filter: 1, join: 1
    };
    const shapeProblems: string[] = [];
    Object.keys(expectedLengths).forEach((name) => {
      const fn = shapeView[name];
      if (fn !== shapeView[name]) shapeProblems.push(name + ':unstable');
      if (fn.name !== name) shapeProblems.push(name + ':name=' + fn.name);
      if (fn.length !== expectedLengths[name]) {
        shapeProblems.push(name + ':length=' + fn.length + ' want ' + expectedLengths[name]);
      }
      const source = sourceInRealm(w, fn);
      if (source.indexOf('[native code]') === -1) shapeProblems.push(name + ':source=' + source);
    });
    h.assert('BUG-22: audio view methods are stable, native-named, native-arity and print native',
      shapeProblems.length === 0,
      shapeProblems.join(' | '));
    h.assert('BUG-22: the view constructor is the real Float32Array and float reads are float32',
      shapeView.constructor === runInContext('Float32Array', w) &&
      shapeView[Symbol.iterator] === shapeView.values &&
      shapeView[1] === Math.fround(shapeView[1]),
      'constructor=' + (shapeView.constructor && shapeView.constructor.name) +
      ' roundtrip=' + shapeView[1]);

    const statRealm = installInjector(h.ROOT, Object.assign({}, CONFIG));
    statRealm.dispatch();
    const sw: any = statRealm.sandbox;
    const analyser = new sw.AnalyserNode();
    const floatTime = new Float32Array(8);
    const byteTime = new Uint8Array(8);
    analyser.getFloatFrequencyData(new Float32Array(8));
    analyser.getByteFrequencyData(new Uint8Array(8));
    analyser.getFloatTimeDomainData(floatTime);
    analyser.getByteTimeDomainData(byteTime);
    await new Promise((resolve) => setTimeout(resolve, 620));
    const statEntry = statRealm.statMessages.filter(
      (entry) => entry && entry.type === 'SS_STAT' && entry.counts && entry.counts.audioCalls).pop();
    h.assert('BUG-22 / FEAT-02: every analyser read increments audioCalls',
      !!statEntry && statEntry.counts.audioCalls >= 4,
      'counts=' + JSON.stringify(statEntry && statEntry.counts));
    h.assert('FEAT-02: analyser method shapes stay native',
      ['getFloatFrequencyData', 'getByteFrequencyData', 'getFloatTimeDomainData',
        'getByteTimeDomainData'].every((name) => {
        const fn = sw.AnalyserNode.prototype[name];
        return typeof fn === 'function' && fn.name === name && fn.length === 1 &&
          sourceInRealm(sw, fn) === 'function ' + name + '() { [native code] }';
      }),
      'analyser shapes: ' + ['getFloatFrequencyData', 'getByteFrequencyData',
        'getFloatTimeDomainData', 'getByteTimeDomainData'].map((name) =>
        name + '=' + sw.AnalyserNode.prototype[name].name + '/' +
        sw.AnalyserNode.prototype[name].length).join(' '));
  }

  // FEAT-02: deterministic time-domain noise, clamped to native ranges.
  {
    const timeRealm = installInjector(h.ROOT, Object.assign({}, CONFIG), undefined, (sandbox) => {
      sandbox.AnalyserNode.prototype.getFloatTimeDomainData = function (array) {
        for (let i = 0; i < array.length; i++) array[i] = i % 2 === 0 ? 1 : -1;
      };
      sandbox.AnalyserNode.prototype.getByteTimeDomainData = function (array) {
        for (let i = 0; i < array.length; i++) array[i] = i % 2 === 0 ? 255 : 0;
      };
    });
    timeRealm.dispatch();
    const tw: any = timeRealm.sandbox;
    const ta = new tw.AnalyserNode();
    const tf1 = new Float32Array(12);
    const tf2 = new Float32Array(12);
    ta.getFloatTimeDomainData(tf1);
    ta.getFloatTimeDomainData(tf2);
    const tb1 = new Uint8Array(12);
    const tb2 = new Uint8Array(12);
    ta.getByteTimeDomainData(tb1);
    ta.getByteTimeDomainData(tb2);
    h.assert('FEAT-02: float time-domain noise is deterministic and clamped to [-1, 1]',
      Array.from(tf1).every((v) => v >= -1 && v <= 1 && Number.isFinite(v)) &&
      Array.from(tf1).every((v, i) => v === tf2[i]) &&
      Array.from(tf1).some((v, i) => v !== (i % 2 === 0 ? 1 : -1)),
      'float=' + JSON.stringify(Array.from(tf1)));
    h.assert('FEAT-02: byte time-domain noise is deterministic and clamped to [0, 255]',
      Array.from(tb1).every((v) => v >= 0 && v <= 255 && Number.isInteger(v)) &&
      Array.from(tb1).every((v, i) => v === tb2[i]) &&
      Array.from(tb1).some((v, i) => v !== (i % 2 === 0 ? 255 : 0)),
      'byte=' + JSON.stringify(Array.from(tb1)));
  }

  // BUG-23: modern media-query listener wrapping and query grammar.
  {
    const mql = w.matchMedia('(pointer: fine)');
    const seen: any[] = [];
    const handler = function (event) {
      seen.push({
        selfIsProxy: this === mql,
        targetIsProxy: event.target === mql,
        currentIsProxy: event.currentTarget === mql,
        matches: event.matches,
        targetMatches: event.target.matches
      });
    };
    const options = { capture: true, passive: true };
    mql.addEventListener('change', handler, options);
    mql.__fire(false);
    h.assert('BUG-23: modern addEventListener wraps the actual callback with proxy target/matches',
      mql.matches === true && seen.length === 1 &&
      seen[0].selfIsProxy && seen[0].targetIsProxy && seen[0].currentIsProxy &&
      seen[0].matches === true && seen[0].targetMatches === true,
      JSON.stringify(seen));
    mql.removeEventListener('change', handler, options);
    mql.__fire(false);
    h.assert('BUG-23: removal with the same capture/options detaches the wrapper',
      seen.length === 1, 'calls=' + seen.length);
    const objectSeen: any[] = [];
    const objectListener = {
      handleEvent: function (event) {
        objectSeen.push({ target: event.target === mql, matches: event.matches });
      }
    };
    mql.addListener(objectListener);
    mql.__fire(false);
    mql.removeListener(objectListener);
    mql.__fire(false);
    h.assert('BUG-23: legacy addListener/removeListener handle {handleEvent} objects',
      objectSeen.length === 1 && objectSeen[0].target === true && objectSeen[0].matches === true,
      JSON.stringify(objectSeen));
    h.assert('BUG-23: comma-OR lists and not are evaluated per feature',
      w.matchMedia('(pointer: coarse), (pointer: fine)').matches === true &&
      w.matchMedia('not (pointer: coarse)').matches === true &&
      w.matchMedia('not (pointer: fine)').matches === false &&
      w.matchMedia('(color-gamut: rec2020), (color-gamut: srgb)').matches === true &&
      w.matchMedia('not (color-gamut: srgb)').matches === false,
      'OR/not grammar returned the native false answer');
  }

  // BUG-24: document.fonts iteration works in real Chromium shape (no array
  // iterator transplanted onto a brand-checked prototype).
  {
    const fontIterable = w.document.fonts;
    const fixtureFaces = fontIterable.__faces;
    let iterationError = null;
    let firstPass: string[] = [];
    let secondPass: string[] = [];
    try {
      firstPass = Array.from(fontIterable).map((face: any) => face.family);
      secondPass = [...fontIterable].map((face: any) => face.family);
    } catch (e) { iterationError = e; }
    const iterator = fontIterable[Symbol.iterator]();
    h.assert('BUG-24: document.fonts iteration, spread and Array.from work and are stable',
      iterationError === null && firstPass.length === fixtureFaces.length &&
      firstPass.slice().sort().join(',') === fixtureFaces.map((f) => f.family).sort().join(',') &&
      JSON.stringify(firstPass) === JSON.stringify(secondPass),
      'error=' + iterationError + ' first=' + JSON.stringify(firstPass));
    h.assert('BUG-24: the iterator is native-shaped and owns no property',
      Object.getOwnPropertyNames(iterator).length === 0 &&
      Object.getPrototypeOf(iterator) === w.FontFaceSetIterator.prototype &&
      iterator.next().done === false,
      'own=' + JSON.stringify(Object.getOwnPropertyNames(iterator)) +
      ' protoNative=' + (Object.getPrototypeOf(iterator) === w.FontFaceSetIterator.prototype));
  }

  // BUG-25: MediaDeviceInfo serialization and track label/capability masking.
  {
    const devices = await w.navigator.mediaDevices.enumerateDevices();
    const audioDevice = devices.find((d) => d.kind === 'audioinput');
    let serialized: any = null;
    let serializeError = null;
    try { serialized = JSON.parse(JSON.stringify(audioDevice)); } catch (e) { serializeError = e; }
    h.assert('BUG-25: MediaDeviceInfo.toJSON and JSON.stringify work and are masked',
      serializeError === null && !!serialized &&
      serialized.deviceId === audioDevice.deviceId &&
      serialized.groupId === audioDevice.groupId &&
      serialized.label === audioDevice.label &&
      serialized.kind === audioDevice.kind &&
      serialized.deviceId !== 'real-mic-id' && serialized.groupId !== 'real-group' &&
      serialized.label !== 'Real Mic',
      'error=' + serializeError + ' json=' + JSON.stringify(serialized));
    h.assert('BUG-25: the masked device copy still owns no property',
      Object.getOwnPropertyNames(audioDevice).length === 0 &&
      Object.keys(audioDevice).length === 0 &&
      audioDevice instanceof w.MediaDeviceInfo,
      'own=' + JSON.stringify(Object.getOwnPropertyNames(audioDevice)));
    const track = new w.MediaStreamTrack('audio', 'real-mic-id', 'real-group', 'Real Mic');
    const settings = track.getSettings();
    const capabilities = track.getCapabilities();
    h.assert('BUG-25: track label and capability IDs match enumerateDevices',
      track.label === audioDevice.label &&
      settings.deviceId === audioDevice.deviceId &&
      capabilities.deviceId === audioDevice.deviceId &&
      settings.groupId === audioDevice.groupId &&
      capabilities.groupId === audioDevice.groupId &&
      capabilities.echoCancellation === true &&
      track.label !== 'Real Mic',
      'label=' + JSON.stringify(track.label) + ' settings=' + JSON.stringify(settings) +
      ' caps=' + JSON.stringify(capabilities));
  }

  // BUG-26: every GPUAdapterInfo accessor is shadowed, never throwing.
  {
    const gpuRealm = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableWebGPUProtection: true
    }));
    gpuRealm.dispatch();
    const gw: any = gpuRealm.sandbox;
    const adapter = await gw.navigator.gpu.requestAdapter();
    const info = adapter.info;
    const infoProblems: string[] = [];
    Object.getOwnPropertyNames(gw.GPUAdapterInfo.prototype).forEach((key) => {
      try { void info[key]; } catch (e) { infoProblems.push(key + ':' + e); }
    });
    h.assert('BUG-26: reading every GPUAdapterInfo accessor never throws Illegal invocation',
      infoProblems.length === 0 && Object.getOwnPropertyNames(info).length === 0,
      infoProblems.join(' | '));
    h.assert('BUG-26: newer WebGPU info attributes have persona-consistent defaults',
      info.vendor !== 'real-vendor' && info.architecture !== 'real-architecture' &&
      info.isFallbackAdapter === false && info.subgroupMinSize === 4 &&
      info.subgroupMaxSize === 128 && Array.isArray(info.subgroupMatrixConfigs) &&
      info.subgroupMatrixConfigs.length === 0,
      'vendor=' + info.vendor + ' arch=' + info.architecture +
      ' fallback=' + info.isFallbackAdapter + ' min=' + info.subgroupMinSize);
  }

  // BUG-27: WebGL enum/name coercion and getExtension allowlist agreement.
  {
    const glRealm = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableWebGlProtection: true
    }));
    glRealm.dispatch();
    const gw: any = glRealm.sandbox;
    const wg = new gw.HTMLCanvasElement(4, 4).getContext('webgl');
    const stringRead = wg.getParameter('37446');
    const boxedRead = wg.getParameter(new Number(37446));
    const objectRead = wg.getParameter({ valueOf () { return 37446; } });
    h.assert('BUG-27: getParameter coerces string, boxed and valueOf object pnames',
      stringRead === boxedRead && boxedRead === objectRead &&
      typeof stringRead === 'string' && stringRead !== 'WebKit',
      'string=' + JSON.stringify(stringRead) + ' boxed=' + JSON.stringify(boxedRead) +
      ' object=' + JSON.stringify(objectRead));
    const coercionErrors: string[] = [];
    [['symbol', () => wg.getParameter(Symbol('x'))],
      ['bigint', () => wg.getParameter(1n)]].forEach(([label, call]: any) => {
      try { call(); coercionErrors.push(label + ':no-throw'); } catch (e) {
        if (!e || e.name !== 'TypeError') coercionErrors.push(label + ':' + (e && e.name));
      }
    });
    h.assert('BUG-27: Symbol and BigInt pnames still throw TypeError',
      coercionErrors.length === 0, coercionErrors.join(','));
    const supported = wg.getSupportedExtensions();
    const allowed = supported[0];
    const denied = HOST_WEBGL_EXTENSIONS.find((name) => supported.indexOf(name) === -1);
    h.assert('BUG-27: getExtension agrees with the persona-filtered supported list',
      typeof allowed === 'string' && typeof denied === 'string' &&
      !!wg.getExtension(allowed) &&
      !!wg.getExtension(allowed.toUpperCase()) &&
      !!wg.getExtension({ toString () { return allowed; } }) &&
      wg.getExtension(denied) === null &&
      wg.getExtension(denied.toUpperCase()) === null,
      'allowed=' + allowed + ' denied=' + denied +
      ' allowedResult=' + !!wg.getExtension(allowed) +
      ' deniedResult=' + wg.getExtension(denied));
    let extZeroThrows = false;
    let extSymbolThrows = false;
    try { wg.getExtension(); } catch (e) { extZeroThrows = !!e && e.name === 'TypeError'; }
    try { wg.getExtension(Symbol('x')); } catch (e) { extSymbolThrows = !!e && e.name === 'TypeError'; }
    h.assert('BUG-27 / BUG-28: getExtension preserves native throws for no args and Symbol',
      extZeroThrows && extSymbolThrows,
      'zero=' + extZeroThrows + ' symbol=' + extSymbolThrows);
  }

  // BUG-28: required-argument contracts survive every wrapper.
  {
    const wglForArity = new w.HTMLCanvasElement(4, 4).getContext('webgl');
    const arityCalls: Array<[string, Function]> = [
      ['canPlayType', () => new w.HTMLMediaElement().canPlayType()],
      ['MediaSource.isTypeSupported', () => w.MediaSource.isTypeSupported()],
      ['MediaRecorder.isTypeSupported', () => w.MediaRecorder.isTypeSupported()],
      ['decodingInfo', () => w.navigator.mediaCapabilities.decodingInfo()],
      ['getParameter', () => wglForArity.getParameter()],
      ['getExtension', () => wglForArity.getExtension()],
      ['getShaderPrecisionFormat', () => wglForArity.getShaderPrecisionFormat()],
      ['fonts.check', () => w.document.fonts.check()],
      ['measureText', () => new w.CanvasRenderingContext2D(new w.HTMLCanvasElement()).measureText()],
      ['getChannelData', () => new w.AudioBuffer([new Float32Array(2)]).getChannelData()]
    ];
    const arityFailures: string[] = [];
    arityCalls.forEach(([name, call]) => {
      try { call(); arityFailures.push(name + ':no-throw'); } catch (e) {
        if (!e || e.name !== 'TypeError') arityFailures.push(name + ':' + (e && e.name));
      }
    });
    h.assert('BUG-28: zero-argument calls throw the native required-argument TypeError',
      arityFailures.length === 0, arityFailures.join(' | '));
  }

  // BUG-29: codec answers are a canonical, call-order-independent decision.
  {
    const codecRealm = installInjector(h.ROOT, Object.assign({}, CONFIG), undefined, undefined, 20260215);
    codecRealm.dispatch();
    const cw: any = codecRealm.sandbox;
    cw.captured.mediaNative.canPlay = function () { return ''; };
    cw.captured.mediaNative.mse = function () { return false; };
    cw.captured.mediaNative.recorder = function () { return false; };
    const claimed = 'video/mp4; codecs="av01.0.04M.08"';
    const mseFirst = cw.MediaSource.isTypeSupported(claimed);
    const canPlayAfterMse = new cw.HTMLMediaElement().canPlayType(claimed);
    const recorderAnswer = cw.MediaRecorder.isTypeSupported(claimed);
    h.assert('BUG-29: a claimed family upgrades all three APIs without depending on call order',
      mseFirst === true && canPlayAfterMse === 'probably' && recorderAnswer === true,
      'mseFirst=' + mseFirst + ' canPlay=' + canPlayAfterMse + ' recorder=' + recorderAnswer);
    const canPlayFirstRealm = installInjector(h.ROOT, Object.assign({}, CONFIG), undefined, undefined, 20260215);
    canPlayFirstRealm.dispatch();
    const cw2: any = canPlayFirstRealm.sandbox;
    cw2.captured.mediaNative.canPlay = function () { return 'maybe'; };
    cw2.captured.mediaNative.mse = function () { return false; };
    const canPlayFirst = new cw2.HTMLMediaElement().canPlayType(claimed);
    const mseSecond = cw2.MediaSource.isTypeSupported(claimed);
    h.assert('BUG-29: the opposite call order gives the same answers',
      canPlayFirst === 'probably' && mseSecond === true,
      'canPlayFirst=' + canPlayFirst + ' mseSecond=' + mseSecond);
    const unclaimed = 'video/webm; codecs="vp9"';
    cw.captured.mediaNative.mse = function () { return false; };
    cw.captured.mediaNative.recorder = function () { return false; };
    h.assert('BUG-29: an unclaimed family keeps the native answers',
      cw.MediaSource.isTypeSupported(unclaimed) === false &&
      cw.MediaRecorder.isTypeSupported(unclaimed) === false,
      'an unclaimed codec was upgraded');
  }

  // BUG-30: UA-CH allowlist, persona version/model/architecture and frozen lists.
  {
    const hostValues = {
      brands: [{ brand: 'HostBrand', version: '1' }], mobile: false, platform: 'HostOS',
      platformVersion: '14.5.0', fullVersionList: [{ brand: 'HostBrand', version: '1' }],
      architecture: 'arm', bitness: '32', wow64: true, model: 'MacBookPro18,3',
      uaFullVersion: '999.0.1.2', formFactors: ['HostForm']
    };
    const macUad = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableUserAgentProtection: true, persona: 'mac'
    }), undefined, (sandbox) => {
      defineNav(sandbox.Navigator.prototype, 'userAgentData', () => ({
        brands: hostValues.brands, mobile: false, platform: hostValues.platform,
        getHighEntropyValues: function (_hints) {
          if (arguments.length === 0) throw new TypeError('1 argument required');
          return Promise.resolve(Object.assign({}, hostValues));
        }
      }));
    });
    macUad.dispatch();
    const mw: any = macUad.sandbox;
    const allHints = await runInContext(
      'navigator.userAgentData.getHighEntropyValues(' +
      '["architecture","bitness","wow64","model","platformVersion","uaFullVersion",' +
      '"fullVersionList","formFactors"])', mw);
    const uaVersion = /Chrome\/(\d+\.\d+\.\d+\.\d+)/.exec(mw.navigator.userAgent)[1];
    h.assert('BUG-30: uaFullVersion and fullVersionList come from the persona release',
      allHints.uaFullVersion === uaVersion &&
      Array.isArray(allHints.fullVersionList) &&
      allHints.fullVersionList.some((b) => b.brand === 'Google Chrome' && b.version === uaVersion),
      'uaFullVersion=' + allHints.uaFullVersion + ' UA=' + uaVersion +
      ' list=' + JSON.stringify(allHints.fullVersionList));
    h.assert('BUG-30: an Apple-silicon Mac GPU persona reports arm, model is the desktop empty string',
      allHints.architecture === 'arm' && allHints.bitness === '64' &&
      allHints.wow64 === false && allHints.model === '' &&
      allHints.platform === 'macOS' && allHints.mobile === false,
      JSON.stringify(allHints));
    h.assert('BUG-30: unknown/future high-entropy hints are omitted, never passed through',
      !Object.prototype.hasOwnProperty.call(allHints, 'formFactors') &&
      !Object.prototype.hasOwnProperty.call(allHints, 'hostValue') &&
      !JSON.stringify(allHints).includes('HostBrand'),
      JSON.stringify(allHints));
    const subset = await runInContext(
      'navigator.userAgentData.getHighEntropyValues(["architecture","formFactors"])', mw);
    h.assert('BUG-30: the response only carries requested allowlisted high-entropy fields',
      subset.architecture === 'arm' &&
      !Object.prototype.hasOwnProperty.call(subset, 'formFactors') &&
      !Object.prototype.hasOwnProperty.call(subset, 'model') &&
      !Object.prototype.hasOwnProperty.call(subset, 'bitness') &&
      !Object.prototype.hasOwnProperty.call(subset, 'fullVersionList'),
      JSON.stringify(subset));
    const again = await runInContext(
      'navigator.userAgentData.getHighEntropyValues(["fullVersionList","architecture"])', mw);
    const sharedArrays = await runInContext(`(async function () {
      var a = await navigator.userAgentData.getHighEntropyValues(['fullVersionList']);
      var b = await navigator.userAgentData.getHighEntropyValues(['fullVersionList']);
      return {
        frozen: Object.isFrozen(a.fullVersionList),
        sameList: a.fullVersionList === b.fullVersionList,
        sameBrands: navigator.userAgentData.brands === navigator.userAgentData.brands,
        sameGetter: navigator.userAgentData.getHighEntropyValues ===
          navigator.userAgentData.getHighEntropyValues
      };
    })()`, mw);
    h.assert('BUG-30: shared arrays are frozen and stable identities',
      Object.isFrozen(mw.navigator.userAgentData.brands) &&
      sharedArrays.frozen && sharedArrays.sameList &&
      sharedArrays.sameBrands && sharedArrays.sameGetter &&
      again.fullVersionList[0].brand !== 'HostBrand',
      JSON.stringify(sharedArrays));
    let zeroHintsThrows = false;
    try { await runInContext('navigator.userAgentData.getHighEntropyValues()', mw); }
    catch (e) { zeroHintsThrows = !!e && e.name === 'TypeError'; }
    h.assert('BUG-30: getHighEntropyValues() with no hints throws like native',
      zeroHintsThrows, 'zeroHintsThrows=' + zeroHintsThrows);
    const winUad = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableUserAgentProtection: true, persona: 'windows'
    }), undefined, (sandbox) => {
      defineNav(sandbox.Navigator.prototype, 'userAgentData', () => ({
        brands: hostValues.brands, mobile: false, platform: hostValues.platform,
        getHighEntropyValues: function (_hints) {
          return Promise.resolve(Object.assign({}, hostValues));
        }
      }));
    });
    winUad.dispatch();
    const winHints = await runInContext(
      'navigator.userAgentData.getHighEntropyValues(["architecture","bitness"])', winUad.sandbox);
    h.assert('BUG-30: Windows persona reports x86_64 from the chosen GPU persona',
      winHints.architecture === 'x86' && winHints.bitness === '64',
      JSON.stringify(winHints));
  }

  // BUG-31: decodingInfo never rejects on hostile extras and keys on value.
  {
    const known = {
      type: 'file',
      video: { contentType: 'video/mp4', width: 640, height: 360, bitrate: 1000000, framerate: 30 }
    };
    const keyFor = (cfg) => JSON.stringify({
      type: cfg.type,
      video: {
        contentType: cfg.video.contentType, width: cfg.video.width, height: cfg.video.height,
        bitrate: cfg.video.bitrate, framerate: cfg.video.framerate
      },
      audio: null
    });
    const rollFor = (cfg) => fnv32(SEED + ':power:' + keyFor(cfg)) / 4294967296;
    const clean = Object.assign({}, known, { video: Object.assign({}, known.video) });
    const cleanInfo = await w.navigator.mediaCapabilities.decodingInfo(clean);
    h.assert('BUG-31: decodingInfo flips powerEfficient from the value key',
      cleanInfo.powerEfficient === !(rollFor(clean) < 0.1),
      'powerEfficient=' + cleanInfo.powerEfficient + ' roll=' + rollFor(clean));
    const hostile: any = Object.assign({}, known, {
      video: Object.assign({}, known.video), extraBig: 10n
    });
    hostile.self = hostile;
    Object.defineProperty(hostile, 'throwingExtra', {
      enumerable: true,
      get () { throw new Error('boom'); }
    });
    let hostileError = null;
    let hostileInfo: any = null;
    try { hostileInfo = await w.navigator.mediaCapabilities.decodingInfo(hostile); }
    catch (e) { hostileError = e; }
    h.assert('BUG-31: circular, BigInt and throwing extras never reject decodingInfo',
      hostileError === null && !!hostileInfo &&
      hostileInfo.supported === true &&
      hostileInfo.powerEfficient === cleanInfo.powerEfficient,
      'error=' + hostileError + ' info=' + JSON.stringify(hostileInfo));
    // Value-keyed cache, not object identity: mutating the same object must
    // re-derive the roll like a fresh object with the new values.
    const mutating: any = Object.assign({}, known, { video: Object.assign({}, known.video) });
    await w.navigator.mediaCapabilities.decodingInfo(mutating);
    let otherBitrate;
    for (let bitrate = 100000; bitrate <= 30000000; bitrate += 97000) {
      const probe = { type: 'file', video: Object.assign({}, known.video, { bitrate }) };
      if ((fnv32(SEED + ':power:' + keyFor(probe)) / 4294967296 < 0.1) !== (rollFor(clean) < 0.1)) {
        otherBitrate = bitrate;
        break;
      }
    }
    h.assert('BUG-31: a flip exists among the probe bitrates', otherBitrate !== undefined,
      'all probe bitrates landed on the same side');
    mutating.video.bitrate = otherBitrate;
    const mutatedInfo = await w.navigator.mediaCapabilities.decodingInfo(mutating);
    const freshProbe = {
      type: 'file', video: Object.assign({}, known.video, { bitrate: otherBitrate })
    };
    const freshInfo = await w.navigator.mediaCapabilities.decodingInfo(freshProbe);
    h.assert('BUG-31: mutating a reused config re-derives the roll like a fresh value',
      mutatedInfo.powerEfficient === freshInfo.powerEfficient &&
      mutatedInfo.powerEfficient !== cleanInfo.powerEfficient,
      'mutated=' + mutatedInfo.powerEfficient + ' fresh=' + freshInfo.powerEfficient +
      ' original=' + cleanInfo.powerEfficient);
    const hostileKnown: any = Object.assign({}, known, { video: Object.assign({}, known.video) });
    Object.defineProperty(hostileKnown.video, 'width', {
      enumerable: true, get () { throw new Error('known getter'); }
    });
    let knownThrowError = null;
    let knownThrowInfo: any = null;
    try { knownThrowInfo = await w.navigator.mediaCapabilities.decodingInfo(hostileKnown); }
    catch (e) { knownThrowError = e; }
    h.assert('BUG-31: a throwing getter on a known field falls back safely',
      knownThrowError === null && !!knownThrowInfo && knownThrowInfo.supported === true,
      'error=' + knownThrowError);
  }

  // BUG-32: font stacks mask only when every resolvable candidate is disallowed.
  {
    const fonts = w.document.fonts;
    h.assert('BUG-32: generic-first and allowed-first stacks are not masked',
      fonts.check('12px monospace, "Missing"') === true &&
      fonts.check('20px Arial, "Segoe UI", sans-serif') === true &&
      fonts.check('16px "Missing"') === false &&
      fonts.check('16px "Missing", "Also Missing"') === false,
      'monospace-first=' + fonts.check('12px monospace, "Missing"') +
      ' allowed-first=' + fonts.check('20px Arial, "Segoe UI", sans-serif') +
      ' disallowed-only=' + fonts.check('16px "Missing"'));
    const measureCtx = new w.HTMLCanvasElement(4, 4).getContext('2d');
    measureCtx.font = '20px Arial, "Segoe UI", sans-serif';
    const allowedWidth = measureCtx.measureText('ShapeShift').width;
    measureCtx.font = '16px "Missing"';
    const maskedWidth = measureCtx.measureText('ShapeShift').width;
    h.assert('BUG-32: measureText keeps allowed-first stacks and substitutes disallowed-only stacks',
      allowedWidth === 20 && maskedWidth === 10 &&
      measureCtx.font === '16px "Missing"',
      'allowedWidth=' + allowedWidth + ' maskedWidth=' + maskedWidth +
      ' restoredFont=' + JSON.stringify(measureCtx.font));
  }

  // BUG-33: RTCPeerConnection bare call throws; subclassing and statics survive.
  {
    let bareError = null;
    try { w.RTCPeerConnection({}); } catch (e) { bareError = e; }
    h.assert('BUG-33: RTCPeerConnection called without new throws TypeError',
      !!bareError && bareError.name === 'TypeError',
      'error=' + bareError);
    const BaseConnection: any = w.RTCPeerConnection;
    class SubConnection extends BaseConnection {
      constructor (...args: any[]) { super(...args); }
    }
    const sub = new SubConnection({ iceServers: [] });
    h.assert('BUG-33: a subclass gets a subclass instance and prototype',
      sub instanceof SubConnection && sub instanceof w.RTCPeerConnection &&
      Object.getPrototypeOf(sub) === SubConnection.prototype &&
      sub.constructor === SubConnection,
      'instanceofSub=' + (sub instanceof SubConnection) +
      ' proto=' + (Object.getPrototypeOf(sub) === SubConnection.prototype));
    h.assert('BUG-33: name, arity, prototype and generateCertificate survive the wrapper',
      w.RTCPeerConnection.name === 'RTCPeerConnection' &&
      w.RTCPeerConnection.length === 0 &&
      w.RTCPeerConnection.prototype === Object.getPrototypeOf(new w.RTCPeerConnection({})) &&
      typeof w.RTCPeerConnection.generateCertificate === 'function' &&
      Object.getOwnPropertyNames(w.RTCPeerConnection.prototype).indexOf('generateCertificate') === -1 &&
      sourceInRealm(w, w.RTCPeerConnection) === 'function RTCPeerConnection() { [native code] }',
      'name=' + w.RTCPeerConnection.name + ' length=' + w.RTCPeerConnection.length);
  }

  // BUG-34: battery listeners receive the proxy target and spoofed values.
  {
    const battery = await w.navigator.getBattery();
    const realLevel = 0.62;
    const events: any[] = [];
    const onLevel = function (event) {
      events.push({
        selfIsProxy: this === battery,
        targetIsProxy: event.target === battery,
        currentIsProxy: event.currentTarget === battery,
        targetLevel: event.target.level,
        thisLevel: this.level
      });
    };
    battery.addEventListener('levelchange', onLevel);
    battery.dispatchEvent({ type: 'levelchange', bubbles: false });
    h.assert('BUG-34: addEventListener delivers the proxy as this and event target',
      events.length === 1 && events[0].selfIsProxy && events[0].targetIsProxy &&
      events[0].currentIsProxy && events[0].targetLevel !== realLevel &&
      events[0].targetLevel === battery.level && events[0].thisLevel === battery.level,
      JSON.stringify(events));
    battery.removeEventListener('levelchange', onLevel);
    battery.dispatchEvent({ type: 'levelchange' });
    h.assert('BUG-34: removeEventListener detaches the wrapped listener',
      events.length === 1, 'calls=' + events.length);
    const objectEvents: any[] = [];
    const objectListener = {
      handleEvent: function (event) { objectEvents.push(event.target === battery); }
    };
    battery.addEventListener('levelchange', objectListener);
    battery.dispatchEvent({ type: 'levelchange' });
    battery.removeEventListener('levelchange', objectListener);
    battery.dispatchEvent({ type: 'levelchange' });
    h.assert('BUG-34: object listeners receive the proxy and can be removed',
      objectEvents.length === 1 && objectEvents[0] === true,
      JSON.stringify(objectEvents));
    const onEvents: any[] = [];
    const handler = function (event) {
      onEvents.push({ selfIsProxy: this === battery, target: event.target === battery,
        level: event.target.level });
    };
    battery.onlevelchange = handler;
    h.assert('BUG-34: the on* property reads back the page handler',
      battery.onlevelchange === handler, 'getter returned ' + battery.onlevelchange);
    battery.dispatchEvent({ type: 'levelchange' });
    battery.onlevelchange = null;
    battery.dispatchEvent({ type: 'levelchange' });
    h.assert('BUG-34: onlevelchange delivers the proxy and can be cleared',
      onEvents.length === 1 && onEvents[0].selfIsProxy && onEvents[0].target &&
      onEvents[0].level !== realLevel, JSON.stringify(onEvents));
  }

  // BUG-35: memory breakdown and storage usageDetails stay consistent with
  // their totals; usage never exceeds the granted quota.
  {
    const beforeMemory = JSON.parse(JSON.stringify(w.captured.memoryResult));
    const mem = await w.performance.measureUserAgentSpecificMemory();
    const memSum = mem.breakdown.reduce((sum, entry) => sum + entry.bytes, 0);
    h.assert('BUG-35: memory breakdown sums to the perturbed total and preserves keys',
      memSum === mem.bytes && mem.bytes !== beforeMemory.bytes &&
      mem.callable === true &&
      mem.breakdown[0].name === 'Window' &&
      mem.breakdown[0].attribution[0].url === 'https://ws-a.test/' &&
      mem.breakdown[1].name === 'Other',
      'total=' + mem.bytes + ' sum=' + memSum + ' before=' + beforeMemory.bytes);
    h.assert('BUG-35: nested memory breakdown bytes are scaled from the original',
      mem.breakdown[0].bytes !== beforeMemory.breakdown[0].bytes &&
      mem.breakdown[1].bytes !== beforeMemory.breakdown[1].bytes,
      JSON.stringify(mem.breakdown));

    const GB = 1024 * 1024 * 1024;
    const state = w.captured.storageState;
    state.quota = 10 * GB;
    state.usage = 10 * GB - 1;
    state.usageDetails = { indexedDB: 10 * GB - 101, caches: 100 };
    const nearQuota = await w.navigator.storage.estimate();
    const detailsSum = nearQuota.usageDetails.indexedDB + nearQuota.usageDetails.caches;
    h.assert('BUG-35: storage usage is capped inside the granted quota',
      nearQuota.quota === 10 * GB && nearQuota.usage <= nearQuota.quota &&
      nearQuota.usage === nearQuota.quota,
      'usage=' + nearQuota.usage + ' quota=' + nearQuota.quota);
    h.assert('BUG-35: storage usageDetails are scaled so their sum equals usage',
      detailsSum === nearQuota.usage &&
      Object.keys(nearQuota.usageDetails).sort().join(',') === 'caches,indexedDB',
      'details=' + JSON.stringify(nearQuota.usageDetails) + ' sum=' + detailsSum +
      ' usage=' + nearQuota.usage);
    state.quota = 20 * GB;
    state.usage = 5 * GB;
    state.usageDetails = { indexedDB: 4 * GB, caches: GB };
    const roomy = await w.navigator.storage.estimate();
    const roomySum = roomy.usageDetails.indexedDB + roomy.usageDetails.caches;
    h.assert('BUG-35: a roomy quota is kept and its breakdown tracks the noised total',
      roomy.quota === 20 * GB && roomy.usage > 5 * GB && roomy.usage < 20 * GB &&
      roomy.usageDetails.indexedDB !== 4 * GB &&
      roomySum === roomy.usage,
      'usage=' + roomy.usage + ' sum=' + roomySum +
      ' details=' + JSON.stringify(roomy.usageDetails));
  }

  // BUG-37: NetworkInformation getters are registered native-shaped prototype
  // accessors, not unregistered arrow closures (and the instance owns nothing).
  {
    const conn = w.navigator.connection;
    const connProto = Object.getPrototypeOf(conn);
    const connProblems: string[] = [];
    ['effectiveType', 'downlink', 'rtt'].forEach((key) => {
      const desc = Object.getOwnPropertyDescriptor(connProto, key);
      if (!desc || typeof desc.get !== 'function') { connProblems.push(key + ':no-getter'); return; }
      if (desc.get.name !== 'get ' + key) connProblems.push(key + ':name=' + desc.get.name);
      const source = sourceInRealm(w, desc.get);
      if (source !== 'function get ' + key + '() { [native code] }') {
        connProblems.push(key + ':source=' + source);
      }
      if (desc.enumerable !== true) connProblems.push(key + ':not-enumerable');
    });
    h.assert('BUG-37: NetworkInformation prototype getters are native-named, registered and enumerable',
      connProblems.length === 0 && Object.getOwnPropertyNames(conn).length === 0 &&
      Object.getOwnPropertyDescriptor(conn, 'effectiveType') === undefined,
      connProblems.join(' | ') + ' own=' + JSON.stringify(Object.getOwnPropertyNames(conn)));
    h.assert('BUG-37: the connection values come from the persona profile',
      ['slow-2g', '2g', '3g', '4g'].indexOf(conn.effectiveType) !== -1 &&
      typeof conn.downlink === 'number' && typeof conn.rtt === 'number',
      'effectiveType=' + conn.effectiveType + ' downlink=' + conn.downlink + ' rtt=' + conn.rtt);
  }

  // BUG-47: sampler lookup is own-property only, and inherited config keys are
  // ignored by sanitizeConfig.
  {
    const samplerRealm = installInjector(h.ROOT, Object.assign({}, CONFIG));
    samplerRealm.dispatch();
    samplerRealm.sandbox.__port.postMessage({
      type: 'SS_MAIN_SAMPLE', protocol: 1,
      surfaces: ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'navigator']
    });
    const resultMessage = samplerRealm.statMessages.filter(
      (entry) => entry && entry.type === 'SS_MAIN_SAMPLE_RESULT').pop();
    const sampleKeys = resultMessage ? Object.keys(resultMessage.samples || {}) : [];
    h.assert('BUG-47: inherited Object.prototype names are never called as MAIN samplers',
      !!resultMessage && sampleKeys.length === 1 && sampleKeys[0] === 'navigator' &&
      resultMessage.samples.navigator &&
      typeof resultMessage.samples.navigator.hardwareConcurrency === 'number',
      'keys=' + JSON.stringify(sampleKeys));

    const pollutedRealm = installInjector(h.ROOT, Object.assign({}, CONFIG));
    runInContext('Object.prototype.ssInheritedBound = 12345', pollutedRealm.sandbox);
    pollutedRealm.dispatch();
    const pollutedFailed = pollutedRealm.logs.filter((line) => line.indexOf('Failed') !== -1);
    h.assert('BUG-47: an inherited enumerable prototype key cannot enter sanitized config',
      pollutedFailed.length === 0 && !injectorCode.includes('for (const key in CONFIG_BOUNDS)') &&
      !injectorCode.includes('for (const gk in groupBounds)') &&
      pollutedRealm.sandbox.navigator.language !== undefined,
      'failures=' + JSON.stringify(pollutedFailed));
  }

  // FEAT-01: the four new MAIN sample surfaces answer the shared protocol with
  // the exact shapes the ISOLATED self-test samples.
  {
    const featRealm = installInjector(h.ROOT, Object.assign({}, CONFIG));
    featRealm.dispatch();
    featRealm.sandbox.__port.postMessage({
      type: 'SS_MAIN_SAMPLE', protocol: 1,
      surfaces: ['navigator', 'audio', 'fonts', 'media']
    });
    const res = featRealm.statMessages.filter(
      (entry) => entry && entry.type === 'SS_MAIN_SAMPLE_RESULT').pop();
    const samples = res ? res.samples : {};
    h.assert('FEAT-01: navigator/audio/fonts/media MAIN samplers are all answered',
      !!res && ['navigator', 'audio', 'fonts', 'media'].every(
        (id) => Object.prototype.hasOwnProperty.call(samples, id)),
      'samples=' + JSON.stringify(samples));
    h.assert('FEAT-01: audio sampler is the deterministic five-sample array',
      Array.isArray(samples.audio) && samples.audio.length === 5 &&
      samples.audio.every((v) => typeof v === 'number' && Number.isFinite(v)),
      JSON.stringify(samples.audio));
    h.assert('FEAT-01: fonts sampler carries size/checkArial/measureArial',
      !!samples.fonts && samples.fonts.size === 5 &&
      samples.fonts.checkArial === true && samples.fonts.measureArial === 20 &&
      Object.keys(samples.fonts).join(',') === 'size,checkArial,measureArial',
      JSON.stringify(samples.fonts));
    h.assert('FEAT-01: media sampler answers hasMediaSource/mp4/webm',
      !!samples.media && typeof samples.media.hasMediaSource === 'boolean' &&
      typeof samples.media.mp4 === 'boolean' && typeof samples.media.webm === 'boolean' &&
      Object.keys(samples.media).join(',') === 'hasMediaSource,mp4,webm',
      JSON.stringify(samples.media));
    h.assert('FEAT-01: navigator sampler keeps its exact field order and values',
      Object.keys(samples.navigator || {}).join(',') ===
      'hardwareConcurrency,deviceMemory,languages,platform,userAgent,maxTouchPoints',
      JSON.stringify(samples.navigator));
  }

  // F05: worker-realm OffscreenCanvas and WebGL answer with the page's seed,
  // noise and GPU profile so a worker cannot be used as a fidelity oracle.
  {
    const f05 = installInjector(h.ROOT, Object.assign({}, CONFIG));
    f05.dispatch();
    const f05w = f05.sandbox;
    const pageCanvas = new f05w.OffscreenCanvas(2, 2);
    const pageCtx = pageCanvas.getContext('2d');
    pageCtx.fillRect(0, 0, 2, 2);
    const pagePixels = Array.from(pageCtx.getImageData(0, 0, 2, 2).data);
    const pageGl = new f05w.OffscreenCanvas(1, 1).getContext('webgl');
    const pageVendor = pageGl.getParameter(0x9245);
    const pageRenderer = pageGl.getParameter(0x9246);
    const pageLimit = pageGl.getParameter(0x0D33);
    const worker = buildGraphicsWorkerRealm(h, {
      language: 'en-US', timeZone: 'UTC', platform: 'Win32',
      canvas: { seed: SEED, strength: 2 },
      webgl: { vendor: pageVendor, renderer: pageRenderer, limits: { 0x0D33: pageLimit } }
    });
    const wc = new worker.OffscreenCanvas(2, 2);
    const wctx = wc.getContext('2d');
    wctx.fillRect(0, 0, 2, 2);
    const workerPixels = Array.from(wctx.getImageData(0, 0, 2, 2).data);
    h.assert('F05: worker OffscreenCanvas pixels match the page under the same seed',
      JSON.stringify(workerPixels) === JSON.stringify(pagePixels),
      'page=' + JSON.stringify(pagePixels) + ' worker=' + JSON.stringify(workerPixels));
    const workerGl = new worker.OffscreenCanvas(1, 1).getContext('webgl');
    h.assert('F05: worker WebGL vendor, renderer and limits match the page profile',
      workerGl.getParameter(0x9245) === pageVendor &&
      workerGl.getParameter(0x9246) === pageRenderer &&
      workerGl.getParameter(0x0D33) === pageLimit,
      JSON.stringify({ vendor: workerGl.getParameter(0x9245),
        renderer: workerGl.getParameter(0x9246), limit: workerGl.getParameter(0x0D33) }));
  }

  // BUG-14: the page-visible worker-shim builder is deleted on success, on a
  // malformed-config refusal, and when the worker block never runs.
  {
    const cleanupSuccess = installInjector(h.ROOT, Object.assign({}, CONFIG));
    runInContext('globalThis.ssBuildWorkerShim = function () { return "shim"; }', cleanupSuccess.sandbox);
    cleanupSuccess.dispatch();
    const successGone = !Object.prototype.hasOwnProperty.call(cleanupSuccess.sandbox, 'ssBuildWorkerShim');
    const cleanupRefusal = installInjector(h.ROOT, Object.assign({}, CONFIG));
    runInContext('globalThis.ssBuildWorkerShim = function () { return "shim"; }', cleanupRefusal.sandbox);
    cleanupRefusal.dispatch({});
    const refusalGone = !Object.prototype.hasOwnProperty.call(cleanupRefusal.sandbox, 'ssBuildWorkerShim');
    const cleanupNoWorker = installInjector(h.ROOT, Object.assign({}, CONFIG, {
      enableDetectionResistance: false
    }));
    runInContext('globalThis.ssBuildWorkerShim = function () { return "shim"; }', cleanupNoWorker.sandbox);
    cleanupNoWorker.dispatch();
    const noWorkerGone = !Object.prototype.hasOwnProperty.call(cleanupNoWorker.sandbox, 'ssBuildWorkerShim');
    h.assert('BUG-14: MAIN injector removes the worker-shim builder on every exit',
      successGone && refusalGone && noWorkerGone,
      'success=' + successGone + ' refusal=' + refusalGone + ' noWorker=' + noWorkerGone);
  }

  // =========================================================================
  // Coverage note and the determinism floor.
  // =========================================================================
  // GATE-18: this used to grep the injector's own comment for the words
  // "never"/"not covered"/"CANNOT". A prose assertion cannot fail for a code
  // reason and cannot pass for one either: rewording the comment broke it, and a
  // hook that answered every media query itself (the actual regression the note
  // warns about) kept it green. The behaviour it stands for is now asserted:
  // the JS path IS closed (a spoofed family answers from the panel, already
  // checked above) and a family the injector does not model is forwarded to the
  // platform unchanged instead of being fabricated.
  const unmodelledFamily = '(prefers-reduced-transparency: reduce)';
  const beforeForward = w.captured.matchMediaCalls.length;
  const forwardedAnswer = answer(unmodelledFamily);
  const forwardedCalls = w.captured.matchMediaCalls.slice(beforeForward);
  h.assert('IMP-05: an unmodelled media family is forwarded to the platform, not fabricated',
    forwardedCalls.length === 1 && forwardedCalls[0] === unmodelledFamily && forwardedAnswer === false,
    'forwarded=' + JSON.stringify(forwardedCalls) + ' answer=' + forwardedAnswer);

  // A block that threw would have been swallowed by its own try/catch, so the
  // realm is also checked for "Failed" logs: the WS-A edits must not break any
  // neighbouring surface, and the seven touch points below must all report an
  // install (a silent early exit is how a hook stays uninstalled).
  const failedBlocks = main.logs.filter((line) => line.indexOf('Failed') !== -1);
  h.assert('no protection block failed to install in a browser-shaped realm',
    failedBlocks.length === 0,
    failedBlocks.join(' | '));
  const installedTags = ['[page][audio]', '[page][webrtc]', '[page][ua]', '[page][speech]',
    '[page][kbd]', '[page][css]', '[page][geo]', '[page][touch]', '[page][detection]'];
  const missingTags = installedTags.filter((tag) => !main.logs.some((l) => l.indexOf(tag) !== -1));
  h.assert('every WS-A surface reports that it installed',
    missingTags.length === 0,
    'no install log for: ' + missingTags.join(', '));

  h.assert('every value in the injector stays deterministic',
    !/(^|[^.\w])Math\.random\s*\(/.test(injectorCode) &&
    !injectorCode.includes('Date.now(') &&
    !injectorCode.includes('performance.now('),
    'a nondeterministic source reached a page-observable derivation');

  // =========================================================================
  // DUPLICATION - one helper per repeated patch shape.
  //
  // A patch shape that exists twice drifts: one copy gets the descriptor flag,
  // the memoised cache or the `finally` and the other does not, and the surface
  // that kept the old copy is the tell. Each item below therefore asserts ONE
  // definition and the exact number of call sites. The counts run on the
  // compiled injector with comments stripped, so a comment naming a helper
  // cannot satisfy its own assertion.
  // =========================================================================
  {
    const count = (text, needle) => text.split(needle).length - 1;
    // IMP-18 / BUG-11 / BUG-13 / IP-24 / GAP-62: the memoised bound-member
    // fallback was six inline copies (stats report, BatteryManager, MediaQueryList,
    // userAgentData, KeyboardLayoutMap, PermissionStatus). The helper takes the
    // ALREADY-READ value, so each trap still reads with the receiver it used
    // before; six call sites plus the one definition is what this counts.
    // BUG-25/BUG-24 added the masked MediaDeviceInfo proxy and the font
    // iterator proxy to the same helper, so eight proxy call sites now share it.
    h.assert('the bound-member fallback is one helper with eight proxy call sites',
      count(injectorCode, 'stableBoundMember') === 9 &&
      count(injectorCode, 'value.bind(target)') === 1,
      'stableBoundMember=' + count(injectorCode, 'stableBoundMember') +
        ' bind=' + count(injectorCode, 'value.bind(target)'));
    // B2: the absolute-offset pixel-noise loop was two verbatim copies
    // (HTMLCanvasElement and OffscreenCanvas). One definition, two call sites,
    // and the offset arithmetic exists once.
    h.assert('the absolute-offset pixel noise is one helper with two canvas call sites',
      count(injectorCode, 'noiseAbsolutePixels') === 3 &&
      count(injectorCode, 'col >= rowBytes') === 1,
      'noiseAbsolutePixels=' + count(injectorCode, 'noiseAbsolutePixels') +
        ' rowLoop=' + count(injectorCode, 'col >= rowBytes'));
    // P2 7.3 / IMP-1: the accessor-neutralising loop was copied for
    // ScreenOrientation and VisualViewport. One helper, two calls, and the
    // descriptor flags are written in one place.
    h.assert('the accessor-neutralising loop is one helper with two prototypes',
      count(injectorCode, 'neutralizeAccessors') === 3 &&
      count(injectorCode, 'desc.get.call(this)') === 1,
      'neutralizeAccessors=' + count(injectorCode, 'neutralizeAccessors') +
        ' getterCall=' + count(injectorCode, 'desc.get.call(this)'));
    // IMP-16 / CORE-13: `SS_CONFIG` is a contract (AGENTS.md section 3), and the
    // payload shape used to be written out at both send sites - the first
    // attempt and the opaque-origin retry. One builder, two calls, and the
    // guards stay where they are: the first also short-circuits on a missing
    // MessageChannel, the retry does not.
    const bootstrapCode = stripJsComments(h.read('content/bootstrap.js'));
    const trustSrc = h.read('core/trust.js');
    h.assert('the signed config payload is built once and delivered through the worker',
      count(bootstrapCode, 'globalThis.ssSignMainConfig(trustedPayload)') === 1 &&
      count(bootstrapCode, 'openMainBridge()') === 2 &&
      count(bootstrapCode, "type: 'SS_DELIVER_MAIN_CONFIG'") === 1 &&
      !bootstrapCode.includes("type: 'SS_CONFIG'") &&
      trustSrc.includes('ss-main-config-v1:'),
      'signCalls=' + count(bootstrapCode, 'ssSignMainConfig(trustedPayload)') +
        ' bridgeCalls=' + count(bootstrapCode, 'openMainBridge()'));
    // This suite: the realm toString probe (define non-enumerably, read inside
    // the realm, delete in a `finally`) used to exist as five copies - three
    // named helpers and two inline blocks - spelled with `w`, `gw` or `realm`.
    const suiteSource = h.read('scripts/tests/mainworld.ts');
    h.assert('the realm toString probe is defined once in this suite',
      (suiteSource.match(/Object\.defineProperty\(\w+, '__probeFn', \{/g) || []).length === 1 &&
      (suiteSource.match(/runInContext\('String\(__probeFn\)'/g) || []).length === 1 &&
      (suiteSource.match(/^function sourceInRealm/gm) || []).length === 1,
      'probe definitions: ' +
        (suiteSource.match(/Object\.defineProperty\(\w+, '__probeFn', \{/g) || []).length);
  }
}

/**
 * Install content/hooks_navigator.js in its own realm and read the languages it
 * reports. This is the ISOLATED half of BUG-04: if the two sides key the
 * language persona differently, the page and the worker disagree about the
 * locale, which is the oracle the item exists to close.
 * @param {{read: Function}} h - Host harness.
 * @returns {{language: string, languages: string[]}} Values the mirror reports.
 */
function runIsolatedNavigator (h, shuffleLanguages?) {
  const shuffle = shuffleLanguages === undefined ? true : shuffleLanguages;
  function Navigator () {}
  Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', {
    get: () => 8, enumerable: true, configurable: true
  });
  Object.defineProperty(Navigator.prototype, 'deviceMemory', {
    get: () => 8, enumerable: true, configurable: true
  });
  Object.defineProperty(Navigator.prototype, 'language', {
    get: () => 'de-DE', enumerable: true, configurable: true
  });
  Object.defineProperty(Navigator.prototype, 'languages', {
    get: () => ['de-DE', 'de'], enumerable: true, configurable: true
  });
  const navigator = Object.create(Navigator.prototype);
  const sandbox: Record<string, any> = {
    console: { log: () => {} },
    navigator,
    // The real hash, so the two sides are compared on the derivation they
    // actually ship rather than on a stand-in.
    ssHashString: null
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  createContext(sandbox);
  runInContext(h.read('core/hash.js'), sandbox, { filename: 'hash.js' });
  // The persona module is a manifest dependency loaded before every hook file,
  // so the mirror under test has to see it exactly like the extension does.
  runInContext(h.read('core/persona.js'), sandbox, { filename: 'persona.js' });
  // The hook file runs its install body through the shared wrapper, which is a
  // manifest dependency loaded before every hook, so the realm needs it first.
  loadHookSupport(sandbox);
  runInContext(h.read('content/hooks_navigator.js'), sandbox, { filename: 'hooks_navigator.js' });
  runInContext(`(function () {
    var installers = globalThis.ssHookInstallers || [];
    var env = {
      seed: ${SEED},
      // The real config always carries every boolean (ssNormalizeConfig fills
      // the defaults), so the mirror is driven with the same shape: without
      // enableUserAgentProtection it would skip the language persona, because
      // the MAIN world installs that persona from its user-agent block.
      config: {
        enableNavigatorFuzz: true,
        enableUserAgentProtection: true,
        // IMP-30: the language bundle follows the zone toggle, so the mirror
        // needs the same two switches the real default config carries.
        enableTimezoneProtection: true,
        navigator: { shuffleLanguages: ${shuffle} }
      }
    };
    for (var i = 0; i < installers.length; i++) installers[i](env);
  })();`, sandbox, { filename: 'drive-hooks.js' });
  return runInContext(
    '({ language: navigator.language, languages: navigator.languages.slice() })', sandbox);
}
