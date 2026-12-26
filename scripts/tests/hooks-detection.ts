// WS-B suite: the page-visible shape of the fingerprint surfaces
// (ORACLE-06/07/11/12/13/14/15/16/17/18/19/20/21 + FEAT-01).
//
// Every item here is about what a fingerprinter can OBSERVE, and none of them
// can be proven from the source text: `0x0D33: 16384` in a table is not the
// same as `gl.getParameter(0x0D33)` answering from it, and a Proxy that forgets
// `Symbol.iterator` passes every grep. The suite therefore builds a browser-
// SHAPED realm (accessors on prototypes, empty instances, internal slots a
// copied object cannot reach - exactly where the real APIs keep those members),
// runs content/page_world_injector.js inside it through the real
// SS_INIT_PAGE_HOOKS handshake, and then interrogates the patched objects the
// way a detector would.
//
// The realm is hostile in the ways a real host is:
//   * `enumerateDevices()` returns real MediaDeviceInfo instances whose fields
//     are prototype getters over internal slots, so a copy that forgets the
//     prototype or writes enumerable own data fails.
//   * `GeolocationCoordinates.prototype.toJSON` reads an internal slot the copy
//     does not have, so an inherited toJSON cannot quietly serialize the REAL
//     position.
//   * The network is `'3g'` with a rtt of 7 ms that appears in no profile, and
//     the host extension list carries BOTH Apple-only PVRTC and D3D11-only sRGB
//     S3TC, so the persona filter is observable in both directions.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

import { completeConfig, mainConfigProof } from '../lib/handshake-fixture.ts';
// IMP-16: the config now crosses a transferred MessagePort, so the realm models
// one. The pair is shared with the mainworld suite so both drive the same
// handshake.
import { makePortPair } from './mainworld.ts';
import { caught, makeAudioBufferCtor, makeAudioContextCtor } from '../lib/audio-fixture.ts';
import { loadHookSupport } from '../lib/hook-support.ts';
import { loadInjectorRealm } from '../lib/injector-realm.ts';
import { defineNav } from '../lib/vm-realm.ts';
import { stripJsComments } from '../lib/source-scan.ts';
import { SEED } from '../lib/fixtures.ts';

export const name = 'detection surfaces';

// Fixed so the codec rolls in ORACLE-18 are reproducible: under this seed the
// OLD code (independent ':canplay:' / ':mstype:' keys) answered
// canPlayType('video/mp4; codecs="vp9"') === 'maybe' while
// MediaSource.isTypeSupported(<same>) === true - the contradiction the item is
// about. A different seed would make the old code agree by luck.
// A second identity, used only where an item is about the DERIVATION rather than
// the value: these two seeds place the UA-CH grease brand in different slots.
const ALT_SEED = 20260321;

const CONFIG = completeConfig({
  // Pinned so the font allowlist and the GPU family are deterministic.
  persona: 'windows',
  debug: true,
  enableWebGlProtection: true,
  enableAudioProtection: true,
  enableFontProtection: true,
  enableMediaProtection: true,
  enableMediaDeviceProtection: true,
  enableSensorProtection: true,
  enableDetectionResistance: true,
  enableGeolocationProtection: true,
  enableUserAgentProtection: true,
  mediaDevices: { randomizeDeviceIds: true, spoofDeviceLabels: true },
  fonts: { maskFontList: true },
  // 2 is the shared default (page_world_injector.js and hooks_webgl.js).
  webglJitter: 2
});

const REAL_DEVICES = [
  { deviceId: 'real-default-audio-in', groupId: 'real-group-mic', kind: 'audioinput', label: 'Real Internal Mic' },
  { deviceId: 'real-default-audio-out', groupId: 'real-group-spk', kind: 'audiooutput', label: 'Real Internal Speaker' },
  { deviceId: 'real-default-video', groupId: 'real-group-cam', kind: 'videoinput', label: 'Real Internal Camera' }
];

// A native Chrome deviceId is a base64url SHA-256: 43 characters, no padding,
// no vendor prefix.
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;

const PDF_NAMES = [
  'PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer',
  'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'
];

const GREASE_LABELS = ['Not A(Brand', 'Not_A Brand', 'Not)A;Brand', 'Not;A=Brand'];

const HOST_EXTENSIONS = [
  'ANGLE_instanced_arrays', 'EXT_color_buffer_float', 'WEBGL_depth_texture',
  'WEBGL_compressed_texture_pvrtc', 'WEBGL_compressed_texture_etc',
  'WEBGL_compressed_texture_s3tc_srgb', 'WEBGL_compressed_texture_astc'
];

const HOST_LIMITS = {
  0x0D33: 8192, 0x851C: 2048, 0x84E8: 4096, 0x8869: 8, 0x8DFB: 256,
  0x8DFC: 16, 0x8B4C: 8192, 0x8872: 8, 0x8B4D: 16, 0x8DFD: 256,
  0x8073: 128, 0x88FF: 1024, 0x8A30: 4096, 0x8A2E: 8, 0x8D6B: 1024
};

const AUDIO_SAMPLES = new Float32Array([0.5, -0.25, 0.125, -0.0625, 0.75, -0.5, 0.25, -0.125]);

const CODEC_MESSAGES = [
  'video/mp4; codecs="av01.0.05M.08"',
  'video/mp4; codecs="vp9"',
  'audio/mp4; codecs="opus"'
];


/**
 * Run a call that may throw on the code under test, and report either way.
 * @param {Function} fn - Call to attempt.
 * @returns {{ok: boolean, value: *, error: string}} Outcome.
 */
function tryJson (fn) {
  try {
    return { ok: true, value: fn(), error: '' };
  } catch (e) {
    return { ok: false, value: null, error: e && e.message ? e.message : String(e) };
  }
}

/**
 * Extract a normalised ARRAY LITERAL, from its declaration up to the `];` that
 * closes it. Comparing a fixed span of following lines would differ whenever one
 * world formats the code after the table differently, which says nothing about
 * the table itself.
 * @param {string} src - File source.
 * @param {string} marker - Text that begins the declaration.
 * @param {string} [closer] - Token that closes it (`];` by default, `};` for an
 *   object literal such as FONT_FAMILIES).
 * @returns {string|null} Whitespace-normalised literal, or null when absent.
 */
function extractTable (src, marker, closer?) {
  const code = stripJsComments(src);
  const start = code.indexOf(marker);
  if (start === -1) return null;
  const token = closer || '];';
  const end = code.indexOf(token, start + marker.length);
  if (end === -1) return null;
  return code.slice(start, end + token.length).replace(/\s+/g, ' ').trim();
}

/**
 * Extract a normalised source block, so the two worlds' tables can be compared
 * without depending on indentation or comment text.
 * @param {string} src - File source.
 * @param {string} startMarker - Text that begins the block.
 * @param {string} endMarker - Text that ends it (exclusive).
 * @returns {string|null} Whitespace-normalised block, or null when absent.
 */
function extractBlock (src, startMarker, endMarker) {
  const code = stripJsComments(src);
  const start = code.indexOf(startMarker);
  if (start === -1) return null;
  const end = code.indexOf(endMarker, start + startMarker.length);
  if (end === -1) return null;
  return code.slice(start, end).replace(/\s+/g, ' ').trim();
}

/**
 * Build the fake realm. Every class mirrors where the real API keeps its
 * members, because the items under test are exactly about that placement.
 * @returns {object} The sandbox object for `createContext`.
 */
function buildRealm () {
  // --- Navigator -----------------------------------------------------------
  function Navigator () {}

  // --- MediaDeviceInfo / MediaDevices --------------------------------------
  function MediaDeviceInfo (slots) { this.__slots = slots; }
  for (const key of ['deviceId', 'groupId', 'kind', 'label']) {
    Object.defineProperty(MediaDeviceInfo.prototype, key, {
      get: function () { return this.__slots[key]; },
      enumerable: true,
      configurable: true
    });
  }
  MediaDeviceInfo.prototype.toJSON = function () {
    return {
      deviceId: this.__slots.deviceId,
      kind: this.__slots.kind,
      label: this.__slots.label,
      groupId: this.__slots.groupId
    };
  };
  function MediaDevices () {}
  MediaDevices.prototype.enumerateDevices = function () {
    return Promise.resolve(REAL_DEVICES.map((d) => new MediaDeviceInfo(d)));
  };

  // --- MediaStreamTrack ----------------------------------------------------
  // A live track kept reporting the REAL device id to getSettings(), which is
  // the bypass ORACLE-21 closes.
  function MediaStreamTrack (kind, deviceId, groupId) {
    this.kind = kind;
    this.__realDeviceId = deviceId;
    this.__realGroupId = groupId;
  }
  MediaStreamTrack.prototype.getSettings = function () {
    return {
      deviceId: this.__realDeviceId,
      groupId: this.__realGroupId,
      width: 640,
      height: 480,
      frameRate: 30
    };
  };

  // --- StorageManager / DeprecatedStorageQuota -----------------------------
  // A small quota: the shape an incognito-ish host reports.
  const REAL_QUOTA = 300 * 1024 * 1024;
  const REAL_USAGE = 2048;
  function StorageManager () {}
  StorageManager.prototype.estimate = function () {
    return Promise.resolve({ quota: REAL_QUOTA, usage: REAL_USAGE });
  };
  function DeprecatedStorageQuota () {}
  DeprecatedStorageQuota.prototype.queryUsageAndQuota = function (success) {
    // The SAME underlying numbers as estimate(), reported through the
    // deprecated API: the pair the item must keep consistent.
    if (typeof success === 'function') success(REAL_USAGE, REAL_QUOTA);
  };

  // --- NetworkInformation --------------------------------------------------
  // A rtt of 7 appears in no Chrome profile, so a shim that leaves it real is
  // visible even when effectiveType looks plausible.
  function NetworkInformation () {}
  Object.defineProperty(NetworkInformation.prototype, 'effectiveType', {
    get: function () { return '3g'; }, enumerable: true, configurable: true
  });
  Object.defineProperty(NetworkInformation.prototype, 'downlink', {
    get: function () { return 0.3; }, enumerable: true, configurable: true
  });
  Object.defineProperty(NetworkInformation.prototype, 'rtt', {
    get: function () { return 7; }, enumerable: true, configurable: true
  });
  const connection = new NetworkInformation();

  // --- Plugin / MimeType / PluginArray / MimeTypeArray ---------------------
  // One real entry of each, so a masked copy can keep the prototype.
  function MimeType (type, suffixes, plugin) {
    this.__slots = { type, suffixes, description: 'Portable Document Format', enabledPlugin: plugin };
  }
  Object.defineProperty(MimeType.prototype, 'type', {
    get: function () { return this.__slots.type; }, enumerable: true, configurable: true
  });
  function Plugin (name) {
    this.__slots = { name, filename: 'internal-pdf-viewer', description: 'Portable Document Format' };
    this.__mimes = [];
  }
  Object.defineProperty(Plugin.prototype, 'name', {
    get: function () { return this.__slots.name; }, enumerable: true, configurable: true
  });
  const hostMime = new MimeType('application/pdf', 'pdf', null);
  const hostPlugin = new Plugin('PDF Viewer');
  hostPlugin.__mimes = [hostMime];

  function PluginArray () {}
  PluginArray.prototype.length = 0;
  PluginArray.prototype.item = function () { return null; };
  PluginArray.prototype.namedItem = function () { return null; };
  function MimeTypeArray () {}
  MimeTypeArray.prototype.length = 0;
  MimeTypeArray.prototype.item = function () { return null; };
  MimeTypeArray.prototype.namedItem = function () { return null; };
  const realPluginArray = new PluginArray();
  const realMimeArray = new MimeTypeArray();
  // A real PluginArray exposes its entries as own ENUMERABLE index properties.
  Object.defineProperty(realPluginArray, '0', { value: hostPlugin, enumerable: true, configurable: true });
  Object.defineProperty(realMimeArray, '0', { value: hostMime, enumerable: true, configurable: true });

  // --- NavigatorUAData -----------------------------------------------------
  function NavigatorUAData () {}
  NavigatorUAData.prototype.getHighEntropyValues = function () {
    return Promise.resolve({
      brands: [{ brand: 'Chromium', version: '141' }],
      platform: 'Windows',
      platformVersion: '19.0.0',
      architecture: 'x86',
      model: '',
      uaFullVersion: '141.0.0.0',
      fullVersionList: [{ brand: 'Chromium', version: '141.0.0.0' }],
      bitness: '64',
      wow64: false,
      mobile: false
    });
  };
  Object.defineProperty(NavigatorUAData.prototype, 'brands', {
    get: function () { return [{ brand: 'Chromium', version: '141' }]; },
    enumerable: true, configurable: true
  });
  Object.defineProperty(NavigatorUAData.prototype, 'platform', {
    get: function () { return 'Windows'; }, enumerable: true, configurable: true
  });
  Object.defineProperty(NavigatorUAData.prototype, 'mobile', {
    get: function () { return false; }, enumerable: true, configurable: true
  });

  // --- Geolocation ---------------------------------------------------------
  // The coordinates live in INTERNAL SLOTS, like the real IDL attributes, so a
  // copy built with Object.create() cannot reach them - which is what makes the
  // inherited toJSON observable (ORACLE-20).
  function GeolocationCoordinates (lat, lon) {
    this.__lat = lat;
    this.__lon = lon;
  }
  Object.defineProperty(GeolocationCoordinates.prototype, 'latitude', {
    get: function () { return this.__lat; }, enumerable: true, configurable: true
  });
  Object.defineProperty(GeolocationCoordinates.prototype, 'longitude', {
    get: function () { return this.__lon; }, enumerable: true, configurable: true
  });
  const FIXED_COORDS = { accuracy: 20, altitude: null, altitudeAccuracy: null, heading: null, speed: null };
  for (const key of Object.keys(FIXED_COORDS)) {
    defineFixedCoords(GeolocationCoordinates, key, FIXED_COORDS[key]);
  }
  GeolocationCoordinates.prototype.toJSON = function () {
    // Serializes the INTERNAL SLOTS, exactly like the native dictionary does.
    return {
      accuracy: 20,
      altitude: null,
      altitudeAccuracy: null,
      heading: null,
      latitude: this.__lat,
      longitude: this.__lon,
      speed: null
    };
  };
  function GeolocationPosition (coords, timestamp) {
    this.__coords = coords;
    this.__timestamp = timestamp;
  }
  Object.defineProperty(GeolocationPosition.prototype, 'coords', {
    get: function () { return this.__coords; }, enumerable: true, configurable: true
  });
  Object.defineProperty(GeolocationPosition.prototype, 'timestamp', {
    get: function () { return this.__timestamp; }, enumerable: true, configurable: true
  });
  GeolocationPosition.prototype.toJSON = function () {
    return { coords: this.__coords.toJSON(), timestamp: this.__timestamp };
  };
  function Geolocation () {}
  Geolocation.prototype.getCurrentPosition = function (success) {
    if (typeof success === 'function') {
      success(new GeolocationPosition(new GeolocationCoordinates(51.5, -0.12), 1700000000000));
    }
  };
  Geolocation.prototype.watchPosition = function (success) {
    if (typeof success === 'function') {
      success(new GeolocationPosition(new GeolocationCoordinates(51.5, -0.12), 1700000000000));
    }
    return 1;
  };

  // --- FontFaceSet ---------------------------------------------------------
  // The host really HAS every font (that is the point: a Windows persona must
  // not be able to claim a macOS-only family), and measuring depends on the
  // resolved family, so a substituted measurement is visible in the number.
  function FontFace (family) { this.family = family; }
  function FontFaceSet () {}
  FontFaceSet.prototype.check = function (font) { return String(font).length > 0; };
  FontFaceSet.prototype[Symbol.iterator] = function () {
    return ['Segoe UI', 'Helvetica'].map((f) => new FontFace(f))[Symbol.iterator]();
  };
  const fonts = new FontFaceSet();

  // --- Canvas 2D -----------------------------------------------------------
  function TextMetrics (width) { this.width = width; }
  function CanvasRenderingContext2D () { this.__font = '10px sans-serif'; }
  Object.defineProperty(CanvasRenderingContext2D.prototype, 'font', {
    get: function () { return this.__font; },
    set: function (value) { this.__font = String(value); },
    enumerable: true, configurable: true
  });
  CanvasRenderingContext2D.prototype.measureText = function (text) {
    // The width depends on the RESOLVED family, so measuring through the
    // substitute yields a different - and therefore observable - number.
    const font = this.__font || '';
    const weight = font.indexOf('monospace') !== -1 ? 7 : 11;
    return new TextMetrics(String(text).length * weight + 3);
  };

  // --- AudioBuffer ---------------------------------------------------------
  const AudioBuffer = makeAudioBufferCtor(AUDIO_SAMPLES);
  const AudioContext = makeAudioContextCtor();

  // --- WebGL ---------------------------------------------------------------
  function WebGLShaderPrecisionFormat (rangeMin, rangeMax, precision) {
    this.__slots = { rangeMin, rangeMax, precision };
  }
  // Native IDL attributes: getters on the PROTOTYPE, enumerable, and NOTHING on
  // the instance - the exact shape ORACLE-12 has to reproduce.
  for (const key of ['rangeMin', 'rangeMax', 'precision']) {
    Object.defineProperty(WebGLShaderPrecisionFormat.prototype, key, {
      get: function () { return this.__slots[key]; },
      enumerable: true, configurable: true
    });
  }
  function WebGLRenderingContext () {}
  WebGLRenderingContext.prototype.VENDOR = 0x1F00;
  WebGLRenderingContext.prototype.RENDERER = 0x1F01;
  WebGLRenderingContext.prototype.getParameter = function (p) {
    if (p === 0x0D3A) return new Int32Array([4096, 4096]);
    if (p === 0x1F00) return 'WebKit';
    if (p === 0x1F01) return 'WebKit WebGL';
    if (p === 0x9245) return 'Google Inc. (Real Host GPU)';
    if (p === 0x9246) return 'ANGLE (Real Host GPU, Real Host Driver)';
    if (Object.prototype.hasOwnProperty.call(HOST_LIMITS, p)) return HOST_LIMITS[p];
    return 1024;
  };
  WebGLRenderingContext.prototype.getSupportedExtensions = function () {
    return HOST_EXTENSIONS.slice();
  };
  WebGLRenderingContext.prototype.getShaderPrecisionFormat = function () {
    // A non-zero precision, so the shift branch is live.
    return new WebGLShaderPrecisionFormat(127, 127, 23);
  };
  WebGLRenderingContext.prototype.getExtension = function (name) {
    return HOST_EXTENSIONS.indexOf(name) !== -1 ? { name } : null;
  };
  // GAP-04: a real driver writes `w * h * 4` bytes (RGBA) of the destination
  // buffer and leaves the rest alone. Every written byte is the same constant on
  // purpose: a real GPU returns identical bytes for a given pixel however the
  // region is cropped, so any difference after the hook is the hook's fault.
  WebGLRenderingContext.prototype.readPixels = function (x, y, w, h, format, type, pixels) {
    const covered = Math.min(pixels.length, w * h * 4);
    for (let i = 0; i < covered; i++) pixels[i] = 0x80;
  };
  function WebGL2RenderingContext () {}
  WebGL2RenderingContext.prototype = Object.create(WebGLRenderingContext.prototype);

  // --- HTMLMediaElement / MediaSource / MediaRecorder ----------------------
  function HTMLMediaElement () {}
  HTMLMediaElement.prototype.canPlayType = function () {
    // 'maybe' for everything: 'probably' is the upgrade path under test, so the
    // pre-existing code produced it for an independently-rolled subset.
    return 'maybe';
  };
  function MediaSource () {}
  MediaSource.isTypeSupported = function () { return false; };
  function MediaRecorder () {}
  MediaRecorder.isTypeSupported = function () { return false; };

  // --- Document ------------------------------------------------------------
  function Document () {}
  Object.defineProperty(Document.prototype, 'hidden', {
    get: function () { return false; }, enumerable: true, configurable: true
  });
  Object.defineProperty(Document.prototype, 'visibilityState', {
    get: function () { return 'visible'; }, enumerable: true, configurable: true
  });
  const document = new Document();
  document.fonts = fonts;

  // --- navigator -----------------------------------------------------------
  const navigator = new Navigator();
  const navValues = {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
    platform: 'Win32',
    hardwareConcurrency: 8,
    deviceMemory: 8,
    maxTouchPoints: 0,
    language: 'en-US',
    languages: ['en-US', 'en'],
    webdriver: false,
    cookieEnabled: true,
    doNotTrack: null
  };
  for (const key of Object.keys(navValues)) {
    defineNav(Navigator.prototype, key, makeNavGetter(navValues[key]));
  }
  // Every one of these lives on Navigator.prototype, exactly like the native
  // IDL attributes. An own data property on the instance would silently shadow
  // the accessor the injector installs on the prototype, and the suite would
  // then be testing the realm instead of the shim.
  const mediaDevices = new MediaDevices();
  const storage = new StorageManager();
  const temporaryStorage = new DeprecatedStorageQuota();
  const userAgentData = new NavigatorUAData();
  const geolocation = new Geolocation();
  defineNav(Navigator.prototype, 'mediaDevices', makeNavGetter(mediaDevices));
  defineNav(Navigator.prototype, 'storage', makeNavGetter(storage));
  defineNav(Navigator.prototype, 'webkitTemporaryStorage', makeNavGetter(temporaryStorage));
  defineNav(Navigator.prototype, 'connection', makeNavGetter(connection));
  defineNav(Navigator.prototype, 'userAgentData', makeNavGetter(userAgentData));
  defineNav(Navigator.prototype, 'geolocation', makeNavGetter(geolocation));
  defineNav(Navigator.prototype, 'plugins', makeNavGetter(realPluginArray));
  defineNav(Navigator.prototype, 'mimeTypes', makeNavGetter(realMimeArray));

  function Performance () {}
  Performance.prototype.now = function () { return 1; };
  Performance.prototype.getEntriesByType = function () { return []; };
  const performance = new Performance();

  const sandbox: any = {
    Navigator, MediaDeviceInfo, MediaDevices, MediaStreamTrack, StorageManager,
    DeprecatedStorageQuota, NetworkInformation, Plugin, PluginArray, MimeType,
    MimeTypeArray, NavigatorUAData, Geolocation, GeolocationCoordinates,
    GeolocationPosition, FontFace, FontFaceSet, CanvasRenderingContext2D,
    TextMetrics, AudioBuffer, AudioContext, WebGLRenderingContext,
    WebGL2RenderingContext, WebGLShaderPrecisionFormat, HTMLMediaElement,
    MediaSource, MediaRecorder, Document, Performance,
    navigator, document, performance, connection,
    console: { log: () => {}, error: () => {}, warn: () => {} },
    crypto: {
      getRandomValues (buf) {
        for (let i = 0; i < buf.length; i++) buf[i] = (i * 53 + 17) & 0xff;
        return buf;
      }
    },
    location: { origin: 'https://ws-b.test', href: 'https://ws-b.test/page' },
    devicePixelRatio: 1,
    setTimeout, clearTimeout, queueMicrotask
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = (type, fn) => { if (type === 'message') sandbox.__onmessage = fn; };
  // IMP-16: the handshake transfers a port; a page post is recorded but never
  // reaches the injector.
  sandbox.posted = [];
  sandbox.postMessage = (data, target, ports) => { sandbox.posted.push({ data, ports }); };
  return sandbox;
}

/**
 * A prototype getter that answers a fixed value.
 * @param {*} value - Value to report.
 * @returns {Function} The getter.
 */
function makeNavGetter (value) {
  return function () { return value; };
}

/**
 * Define a constant accessor on a prototype (helper for the fixed-coords keys).
 * @param {Function} ctor - Constructor whose prototype receives the getter.
 * @param {string} key - Property name.
 * @param {*} value - Value to report.
 * @returns {void}
 */
function defineFixedCoords (ctor, key, value) {
  Object.defineProperty(ctor.prototype, key, {
    get: function () { return value; }, enumerable: true, configurable: true
  });
}

/**
 * Run the injector in a fresh realm and drive the real handshake.
 * @param {string} root - Repository root.
 * @param {object} [config] - Config payload for SS_INIT_PAGE_HOOKS.
 * @param {number} [seed] - Seed for the identity.
 * @returns {object} The sandbox plus the dispatch trigger.
 */
// ###########################################################################
// ISOLATED-surface fixtures (GAP-29/30/41/42/43/44/48/56).
//
// The MAIN world is driven above. The items below are about the ISOLATED half of
// each surface, so they need a browser-SHAPED realm of their own: the real
// hooks_*.js files are executed inside it and the patched objects are then read
// the way a detector reads them. Each fixture keeps only the natives the surface
// under test actually touches, so a missing global shows up as a reported
// failure rather than as a silently unprotected surface.
// ###########################################################################

/**
 * FNV-1a over a string, the shape core/hash.js exposes as ssHashString.
 * @param {string} value - Text to fold.
 * @returns {number} Unsigned 32-bit digest.
 */
function fnvString (value) {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Continue an FNV-1a fold with the decimal digits of `index`, the shape the
 * hooks use for per-pixel noise (ssFnvUpdate(state, index)).
 * @param {number} state - Fold state after the constant prefix.
 * @param {number} index - Byte or sample index.
 * @returns {number} Unsigned 32-bit digest.
 */
function fnvIndex (state, index) {
  const text = String(index);
  let h = state >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * A comparable snapshot of a pixel store. Two encoders that read the same
 * backing store must produce the same string, and a noised encoder must not.
 * @param {Uint8ClampedArray} bytes - Pixel store.
 * @returns {string} Hex digest.
 */
function pixelDigest (bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] & 0xff;
    out += (b < 16 ? '0' : '') + b.toString(16);
  }
  return out;
}

/**
 * The ss* surface every ISOLATED hook expects, plus a patch tracker with real
 * memory (the whole point of several items below is that a second install is a
 * no-op, which a stateless stub could never show).
 * @param {object} [extra] - Realm globals to merge in.
 * @returns {object} A vm sandbox skeleton.
 */
function realmBase (extra?) {
  const sandbox = Object.assign({
    console: { log: () => {}, error: () => {}, warn: () => {}, info: () => {} },
    setTimeout, clearTimeout, queueMicrotask,
    Promise, Object, Array, Math, Number, String, JSON, Date, Error, Infinity,
    Symbol, Set, Map, WeakSet, WeakMap, Uint8Array, Uint8ClampedArray, Float32Array,
    Int32Array, isFinite, isNaN, parseFloat, parseInt, encodeURIComponent
  }, extra || {});
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  sandbox.__patched = new WeakSet();
  sandbox.ssHookFailures = [];
  sandbox.ssHookInstallers = [];
  sandbox.ssStealth = {
    isPatched: function (obj) { return !!obj && sandbox.__patched.has(obj); },
    markPatched: function (obj) { if (obj) sandbox.__patched.add(obj); },
    cleanupGlobals: function () {}
  };
  sandbox.ssStatsTracker = {
    counts: {},
    increment: function (key) {
      sandbox.ssStatsTracker.counts[key] = (sandbox.ssStatsTracker.counts[key] || 0) + 1;
    }
  };
  sandbox.ssHashString = fnvString;
  sandbox.ssFnvInit = function () { return 2166136261; };
  sandbox.ssFnvUpdate = fnvIndex;
  return sandbox;
}

/**
 * Load real hook files into a prepared sandbox and run every installer against
 * one env, exactly as content_main.js does (in order, each isolated).
 * @param {object} sandbox - Realm built by realmBase().
 * @param {string} root - Repository root.
 * @param {string[]} files - File names under content/.
 * @param {object} env - The `{ config, seed, noise }` bootstrap env.
 * @returns {object} The same sandbox, after installation.
 */
function installIsolated (sandbox, root, files, env) {
  createContext(sandbox);
  // content/hook_support.js is a manifest dependency of every hook file, so the
  // realm has to carry it before any hook is evaluated.
  loadHookSupport(sandbox);
  files.forEach((file) => {
    runInContext(readFileSync(join(root, 'build', 'content', file), 'utf8'), sandbox, { filename: file });
  });
  sandbox.__env = env;
  const count = runInContext('globalThis.ssHookInstallers.length', sandbox);
  for (let i = 0; i < count; i++) {
    runInContext('globalThis.ssHookInstallers[' + i + '](globalThis.__env)', sandbox);
  }
  return sandbox;
}

/**
 * Build the canvas + fonts + screen realm used by the shape items.
 * @returns {object} Realm with a pixel store per canvas and a call log.
 */
function buildSheetRealm () {
  const sandbox = realmBase();
  const calls = { toBlob: [], convertToBlob: [], check: [] };
  sandbox.__calls = calls;

  const makeImageData = (width, height) => ({
    width, height, data: new Uint8ClampedArray(width * height * 4)
  });

  const readOut = (canvas, x, y, width, height) => {
    const out = makeImageData(width, height);
    const source = canvas.__pixels;
    const canvasWidth = canvas.width;
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const from = ((y + row) * canvasWidth + (x + col)) * 4;
        const to = (row * width + col) * 4;
        for (let k = 0; k < 4; k++) out.data[to + k] = source[from + k] || 0;
      }
    }
    return out;
  };

  const writeIn = (canvas, image, x, y) => {
    const canvasWidth = canvas.width;
    for (let row = 0; row < image.height; row++) {
      for (let col = 0; col < image.width; col++) {
        const from = (row * image.width + col) * 4;
        const to = ((y + row) * canvasWidth + (x + col)) * 4;
        for (let k = 0; k < 4; k++) canvas.__pixels[to + k] = image.data[from + k];
      }
    }
  };

  const contextProto = {
    getImageData: function (x, y, width, height) {
      return readOut(this.canvas, x, y, width, height);
    },
    createImageData: function (width, height) { return makeImageData(width, height); },
    putImageData: function (image, x, y) { writeIn(this.canvas, image, x, y); },
    measureText: function (text) { return { width: String(text).length * 6 }; }
  };

  const makeContext = (canvas) => {
    const ctx = Object.create(contextProto);
    ctx.canvas = canvas;
    ctx.font = '10px sans-serif';
    return ctx;
  };

  function HTMLCanvasElement () {}
  HTMLCanvasElement.prototype.getContext = function (type) {
    if (type !== '2d') return null;
    if (!this.__ctx) this.__ctx = makeContext(this);
    return this.__ctx;
  };
  // Native arity 1: the callback is required (measured in Chromium 156).
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    calls.toBlob.push({ type, quality, argc: arguments.length });
    if (typeof callback === 'function') {
      callback({ bytes: pixelDigest(this.__pixels), type: type || 'image/png' });
    }
  };
  HTMLCanvasElement.prototype.toDataURL = function () {
    return 'data:image/png;base64,' + pixelDigest(this.__pixels);
  };

  function CanvasRenderingContext2D () {}
  CanvasRenderingContext2D.prototype = Object.create(contextProto);

  function OffscreenCanvasRenderingContext2D () {}
  OffscreenCanvasRenderingContext2D.prototype = Object.create(contextProto);

  function OffscreenCanvas (width, height) {
    this.width = width;
    this.height = height;
    this.__pixels = new Uint8ClampedArray(width * height * 4);
  }
  OffscreenCanvas.prototype.getContext = function (type) {
    if (type !== '2d') return null;
    if (!this.__ctx) this.__ctx = makeContext(this);
    return this.__ctx;
  };
  // Native arity 0: convertToBlob() takes no required argument.
  OffscreenCanvas.prototype.convertToBlob = function (options) {
    const digest = pixelDigest(this.__pixels);
    calls.convertToBlob.push({ type: options && options.type, argc: arguments.length, digest });
    return Promise.resolve({ bytes: digest, type: (options && options.type) || 'image/png' });
  };

  function FontFaceSet () {}
  FontFaceSet.prototype.check = function (font) {
    calls.check.push({ font, argc: arguments.length, text: arguments[1] });
    return true;
  };
  const emptyIterator = function () { return [][Symbol.iterator](); };
  FontFaceSet.prototype.entries = emptyIterator;
  FontFaceSet.prototype.keys = emptyIterator;
  FontFaceSet.prototype.values = emptyIterator;
  FontFaceSet.prototype.forEach = function () {};
  FontFaceSet.prototype[Symbol.iterator] = emptyIterator;

  function Screen () {}
  Screen.prototype.width = 1920;
  Screen.prototype.height = 1080;
  Screen.prototype.availWidth = 1920;
  Screen.prototype.availHeight = 1040;
  Screen.prototype.colorDepth = 24;
  Screen.prototype.pixelDepth = 24;
  function ScreenOrientation () {}
  ScreenOrientation.prototype.type = 'landscape-primary';

  sandbox.HTMLCanvasElement = HTMLCanvasElement;
  sandbox.CanvasRenderingContext2D = CanvasRenderingContext2D;
  sandbox.OffscreenCanvas = OffscreenCanvas;
  sandbox.OffscreenCanvasRenderingContext2D = OffscreenCanvasRenderingContext2D;
  sandbox.Screen = Screen;
  sandbox.ScreenOrientation = ScreenOrientation;
  sandbox.screen = Object.create(Screen.prototype);
  sandbox.screen.orientation = Object.create(ScreenOrientation.prototype);
  sandbox.document = { fonts: new FontFaceSet(), createElement: () => ({ style: {} }) };
  // Native shape: window.devicePixelRatio is an ENUMERABLE own accessor with a
  // setter (arity 1) and a getter (arity 0).
  Object.defineProperty(sandbox, 'devicePixelRatio', {
    get: function () { return 1; },
    set: function (value) { sandbox.__dprAssigned = value; },
    enumerable: true,
    configurable: true
  });
  sandbox.__makeCanvas = (width, height) => {
    const canvas = Object.create(HTMLCanvasElement.prototype);
    canvas.width = width;
    canvas.height = height;
    canvas.__pixels = new Uint8ClampedArray(width * height * 4);
    return canvas;
  };
  return sandbox;
}

/**
 * Build the WebRTC realm (GAP-44).
 * @returns {object} Realm exposing a fake RTCPeerConnection.
 */
function buildWebrtcRealm () {
  const sandbox = realmBase();
  function RTCPeerConnection (configuration) {
    if (!new.target) throw new TypeError('Failed to construct RTCPeerConnection: use new');
    this.__configuration = configuration || {};
  }
  // BUG-33: native RTCPeerConnection methods live on the shared prototype, not
  // as own enumerable closures on every instance. The fixture carries that
  // shape so the hook's prototype patch and constructor contract are testable.
  RTCPeerConnection.prototype.createOffer = function () { return Promise.resolve({ type: 'offer', sdp: 'v=0\r\n' }); };
  RTCPeerConnection.prototype.createAnswer = function () { return Promise.resolve({ type: 'answer', sdp: 'v=0\r\n' }); };
  RTCPeerConnection.prototype.setLocalDescription = function () { return Promise.resolve(); };
  RTCPeerConnection.prototype.setRemoteDescription = function () { return Promise.resolve(); };
  RTCPeerConnection.prototype.addIceCandidate = function () { return Promise.resolve(); };
  RTCPeerConnection.generateCertificate = function () { return Promise.resolve({}); };
  // R3-03/R3-08: `getUserMedia` and `enumerateDevices` are PROTOTYPE members of
  // MediaDevices natively, so a hook that assigns onto the holder leaves an own
  // enumerable key, and one that guards the captured native re-wraps on a second
  // install. The realm carries the prototype shape so both can be measured.
  function MediaDevices () {}
  MediaDevices.prototype.getUserMedia = function () { return Promise.resolve({}); };
  MediaDevices.prototype.enumerateDevices = function () { return Promise.resolve([]); };
  sandbox.RTCPeerConnection = RTCPeerConnection;
  sandbox.MediaDevices = MediaDevices;
  sandbox.navigator = { mediaDevices: new MediaDevices() };
  sandbox.__RTCPeerConnection = RTCPeerConnection;
  return sandbox;
}

/**
 * Run one ISOLATED hook file against a realm whose patched surface is locked,
 * and return the failure channel afterwards.
 * @param {string} root - Repository root.
 * @param {string} file - File name under content/.
 * @param {object} sandbox - Realm to install into.
 * @param {object} env - Installer env.
 * @returns {string[]} The ssHookFailures labels the file reported.
 */
function failuresAfterInstall (root, file, sandbox, env) {
  installIsolated(sandbox, root, [file], env);
  return runInContext('globalThis.ssHookFailures.slice()', sandbox);
}

function installInjector (root, config?, seed?) {
  const sandbox = buildRealm();
  const { innerGlobal } = loadInjectorRealm(root, sandbox);
  const dispatch = () => {
    // IMP-16: one window message carries the handshake and the port; the config
    // and the seed arrive on the port itself.
    const pair = makePortPair();
    const event = {
      source: innerGlobal,
      origin: sandbox.location.origin,
      ports: [pair.remote],
      data: { type: 'SS_INIT_PAGE_HOOKS', protocol: 1 }
    };
    if (typeof sandbox.__onmessage === 'function') sandbox.__onmessage(event);
    const payload = {
      protocol: 1,
      config: config || CONFIG,
      seed: seed === undefined ? SEED : seed
    };
    const deliver = (innerGlobal as any).ssDeliverPageHooks;
    if (typeof deliver === 'function') deliver(payload, mainConfigProof(payload));
  };
  return { sandbox, dispatch };
}

/**
 * Run the WS-B assertions.
 * @param {{assert: Function, section: Function, read: Function, ROOT: string}} h
 *   Host harness.
 * @returns {Promise<void>} Resolves once every assertion has run.
 */
export async function run (h) {
  h.section(name);

  const injectorSrc = h.read('content/page_world_injector.js');
  const injectorCode = stripJsComments(injectorSrc);
  const webglSrc = h.read('content/hooks_webgl.js');
  const fontsSrc = h.read('content/hooks_fonts.js');
  const mediaSrc = h.read('content/hooks_media.js');
  const audioSrc = h.read('content/hooks_audio.js');
  const sensorsSrc = h.read('content/hooks_sensors.js');
  const webrtcSrc = h.read('content/hooks_webrtc.js');

  const main = installInjector(h.ROOT);
  main.dispatch();
  const w = main.sandbox;

  // =========================================================================
  // ORACLE-06 - copyFromChannel / copyToChannel / .buffer bypassed the noise.
  // =========================================================================
  const buffer = new w.AudioBuffer();
  const view = buffer.getChannelData(0);
  const raw = buffer.__data[0];
  h.assert('ORACLE-06: getChannelData still perturbs the first sample',
    view[0] !== raw[0],
    'the noised view returned the raw sample ' + raw[0]);

  // GAP-08: the hook validates the destination with the REALM's Float32Array,
  // so the destination has to be built inside the realm.
  const RealmFloat32 = runInContext('Float32Array', w);
  const copied = new RealmFloat32(raw.length);
  buffer.copyFromChannel(copied, 0);
  h.assert('ORACLE-06: copyFromChannel answers NOISED samples, like getChannelData',
    copied[0] !== raw[0] && Math.abs(copied[0] - view[0]) < 1e-6,
    'copyFromChannel answered ' + copied[0] + ' (raw ' + raw[0] +
    ') while getChannelData answered ' + view[0]);

  const reread = new RealmFloat32(raw.length);
  for (let i = 0; i < reread.length; i++) reread[i] = view[i];
  h.assert('ORACLE-06: copyFromChannel and a repeated read agree to within the noise',
    copied.every((v, i) => Math.abs(v - reread[i]) < 1e-6),
    'copyFromChannel and a repeated read disagreed');

  const fromBuffer = new Float32Array(view.buffer);
  h.assert('ORACLE-06: view.buffer exposes the NOISED samples, not the raw buffer',
    fromBuffer.length === raw.length && Math.abs(fromBuffer[0] - view[0]) < 1e-6 &&
    Math.abs(fromBuffer[0] - raw[0]) > 1e-9,
    'new Float32Array(view.buffer)[0] was ' + fromBuffer[0] + ' instead of ' + view[0]);
  h.assert('ORACLE-06: view.buffer is stable across reads',
    view.buffer === view.buffer,
    'two reads of .buffer returned different ArrayBuffers');

  // =========================================================================
  // GAP-08 - arity and the native error contract. The wrappers declared three
  // parameters where the IDL declares 2 (and 1 for getChannelData), and they
  // accepted calls the native rejects: one try/catch probe told the two worlds
  // apart. Delegation to the original is what restores the TypeErrors.
  // =========================================================================
  {
    const proto = w.AudioBuffer.prototype;
    h.assert('GAP-08: the audio wrappers keep the native arity',
      proto.getChannelData.length === 1 &&
      proto.copyFromChannel.length === 2 &&
      proto.copyToChannel.length === 2,
      'arities were ' + [proto.getChannelData.length, proto.copyFromChannel.length,
        proto.copyToChannel.length].join('/') + ' instead of 1/2/2');
    const noArgRead = caught(() => buffer.getChannelData());
    h.assert('GAP-08: getChannelData() without a channel throws like the native',
      !!noArgRead && noArgRead.name === 'TypeError',
      'it answered ' + JSON.stringify(noArgRead && noArgRead.name));
    const badDestination = caught(() => buffer.copyFromChannel({ length: 1 }, 0));
    h.assert('GAP-08: a non-Float32Array destination throws like the native',
      !!badDestination && badDestination.name === 'TypeError',
      'it answered ' + JSON.stringify(badDestination && badDestination.name));
    const shortCall = caught(() => buffer.copyFromChannel(new RealmFloat32(1)));
    h.assert('GAP-08: a missing channel argument throws like the native',
      !!shortCall && shortCall.name === 'TypeError',
      'it answered ' + JSON.stringify(shortCall && shortCall.name));
    // The optional third argument still works through the declared arity.
    const withStart = new RealmFloat32(2);
    buffer.copyFromChannel(withStart, 0, 3);
    h.assert('GAP-08: the optional start offset still works at arity 2',
      Math.abs(withStart[0] - view[3]) < 1e-6,
      'the offset read back ' + withStart[0] + ' instead of ' + view[3]);
  }

  const writeBuffer = new w.AudioBuffer();
  const writeView = writeBuffer.getChannelData(0);
  writeView[3] = 0.9;
  h.assert('ORACLE-06: a write through the view still reaches the live AudioBuffer',
    Math.abs(writeBuffer.__data[0][3] - 0.9) < 1e-6,
    'the live buffer holds ' + writeBuffer.__data[0][3]);

  // =========================================================================
  // ORACLE-15 - effectiveType is a closed enum; downlink/rtt come with it.
  // =========================================================================
  const CONNECTION_PROFILES = {
    'slow-2g': { downlink: [0.04], rtt: [2100] },
    '2g': { downlink: [0.06], rtt: [1500] },
    '3g': { downlink: [0.55, 0.4], rtt: [300, 400] },
    '4g': { downlink: [10, 5.2], rtt: [50, 100] }
  };
  const effectiveType = w.navigator.connection.effectiveType;
  const profile = CONNECTION_PROFILES[effectiveType];
  h.assert('ORACLE-15: effectiveType is one of the four real values',
    !!profile,
    'effectiveType was ' + JSON.stringify(effectiveType));
  const reportedRtt = w.navigator.connection.rtt;
  h.assert('ORACLE-15: rtt belongs to the reported effectiveType',
    !!profile && profile.rtt.indexOf(reportedRtt) !== -1,
    'rtt ' + reportedRtt + ' does not belong to ' + effectiveType);
  const reportedDownlink = w.navigator.connection.downlink;
  h.assert('ORACLE-15: downlink belongs to the reported effectiveType',
    !!profile && profile.downlink.indexOf(reportedDownlink) !== -1,
    'downlink ' + reportedDownlink + ' does not belong to ' + effectiveType);

  // =========================================================================
  // ORACLE-16 - the five PDF plugin entries a Chrome UA ships.
  // =========================================================================
  const plugins = w.navigator.plugins;
  h.assert('ORACLE-16: navigator.plugins.length is the native five',
    plugins.length === PDF_NAMES.length,
    'plugins.length was ' + plugins.length);
  const pluginNames = [];
  for (let i = 0; i < plugins.length; i++) pluginNames.push(plugins[i].name);
  h.assert('ORACLE-16: the five plugin names match Chrome',
    JSON.stringify(pluginNames) === JSON.stringify(PDF_NAMES),
    'names were ' + JSON.stringify(pluginNames));
  h.assert('ORACLE-16: a plugin entry keeps the native prototype',
    !!plugins[0] && w.Plugin.prototype.isPrototypeOf(plugins[0]),
    'Plugin.prototype is not in the entry\'s chain');
  const pluginKeys = Object.keys(plugins);
  h.assert('ORACLE-16: Object.keys(plugins) lists the native index properties',
    JSON.stringify(pluginKeys) === JSON.stringify(['0', '1', '2', '3', '4']),
    'Object.keys(plugins) was ' + JSON.stringify(pluginKeys));
  // Guarded accesses throughout: on the pre-change code these objects do not
  // exist, and a suite that throws on the FIRST missing surface reports one
  // failure instead of the twelve the old behaviour actually causes.
  const pluginFirst = plugins[0] || null;
  const pluginFirstMime = pluginFirst && typeof pluginFirst.item === 'function'
    ? pluginFirst.item(0) : null;
  h.assert('ORACLE-16: a plugin entry exposes the PDF mime types',
    !!pluginFirstMime && pluginFirstMime.type === 'application/pdf',
    'plugin[0].item(0) was ' + JSON.stringify(pluginFirstMime && pluginFirstMime.type));
  const mimes = w.navigator.mimeTypes;
  h.assert('ORACLE-16: navigator.mimeTypes holds the two PDF types',
    !!mimes && mimes.length === 2 &&
    mimes[0].type === 'application/pdf' && mimes[1].type === 'text/pdf',
    'mimeTypes.length was ' + (mimes && mimes.length));
  h.assert('ORACLE-16: namedItem resolves a plugin by name',
    typeof plugins.namedItem === 'function' && plugins.namedItem('Chrome PDF Viewer') === plugins[1],
    'namedItem did not return the same object as the index');
  h.assert('ORACLE-16: the mime entry names its owning plugin',
    !!pluginFirstMime && pluginFirstMime.enabledPlugin === pluginFirst,
    'enabledPlugin did not point back at the plugin entry');

  // =========================================================================
  // ORACLE-13 - every accessor reachable twice must keep its identity.
  // =========================================================================
  h.assert('ORACLE-13: navigator.plugins is identity-stable',
    w.navigator.plugins === w.navigator.plugins,
    'two reads of navigator.plugins returned different objects');
  h.assert('ORACLE-13: plugins.item is identity-stable',
    plugins.item === plugins.item,
    'a fresh closure was returned per read');
  h.assert('ORACLE-13: plugins[Symbol.iterator] is identity-stable',
    plugins[Symbol.iterator] === plugins[Symbol.iterator],
    'the iterator factory changed between reads');
  h.assert('ORACLE-13: mimeTypes.item is identity-stable',
    w.navigator.mimeTypes.item === w.navigator.mimeTypes.item,
    'a fresh closure was returned per read');
  h.assert('ORACLE-13: iterating plugins yields the five entries',
    Array.from(plugins).length === PDF_NAMES.length,
    'iteration yielded ' + Array.from(plugins).length + ' entries');
  const uad = w.navigator.userAgentData;
  h.assert('ORACLE-13: userAgentData is identity-stable',
    uad === w.navigator.userAgentData,
    'two reads of navigator.userAgentData returned different objects');
  h.assert('ORACLE-13: getHighEntropyValues is identity-stable',
    uad.getHighEntropyValues === uad.getHighEntropyValues,
    'a fresh closure was returned per read');
  h.assert('ORACLE-13: getHighEntropyValues keeps the native arity',
    uad.getHighEntropyValues.length === 1,
    'fn.length was ' + uad.getHighEntropyValues.length);

  // =========================================================================
  // ORACLE-17 - the GREASE brand is derived, not a stale constant.
  // =========================================================================
  const brands = uad.brands;
  const greaseEntries = brands.filter((b) => GREASE_LABELS.indexOf(b.brand) !== -1);
  h.assert('ORACLE-17: exactly one GREASE brand is present',
    greaseEntries.length === 1,
    'found ' + greaseEntries.length + ' in ' + JSON.stringify(brands));
  h.assert('ORACLE-17: the retired Not-A.Brand label is gone',
    brands.every((b) => b.brand !== 'Not-A.Brand'),
    'the stale label is still advertised');
  const uaMajor = (function () {
    const real = brands.filter((b) => GREASE_LABELS.indexOf(b.brand) === -1);
    return real.length ? Number(real[0].version) : NaN;
  })();
  h.assert('ORACLE-17: the GREASE version follows the major version',
    !!greaseEntries[0] && greaseEntries[0].version === ['8', '24', '99'][uaMajor % 3],
    'grease version ' + (greaseEntries[0] && greaseEntries[0].version) +
    ' for major ' + uaMajor);
  // The retired code always appended the grease brand in slot 2; the derived
  // slot has to MOVE with the seed, so a second identity is compared with this
  // one. Two seeds that happen to share a slot would prove nothing.
  const altRealm = installInjector(h.ROOT, CONFIG, ALT_SEED);
  altRealm.dispatch();
  const altBrands = altRealm.sandbox.navigator.userAgentData.brands;
  const greaseSlot = (list) => list.findIndex((b) => GREASE_LABELS.indexOf(b.brand) !== -1);
  h.assert('ORACLE-17: the GREASE slot is derived from the seed, not fixed at the end',
    greaseSlot(brands) !== greaseSlot(altBrands) ||
    greaseSlot(brands) !== 2,
    'both seeds put the grease brand in slot ' + greaseSlot(brands));
  h.assert('ORACLE-17: the second identity keeps a coherent brand triple',
    altBrands.length === 3 && greaseSlot(altBrands) !== -1,
    'brands were ' + JSON.stringify(altBrands));

  // =========================================================================
  // ORACLE-18 - canPlayType and isTypeSupported answer from one record.
  // =========================================================================
  const mediaElement = Object.create(w.HTMLMediaElement.prototype);
  const answers = [];
  const contradictions = [];
  for (const message of CODEC_MESSAGES) {
    const canPlay = w.HTMLMediaElement.prototype.canPlayType.call(mediaElement, message);
    const mseSupported = w.MediaSource.isTypeSupported(message);
    answers.push(message.slice(-12) + ' canPlay=' + canPlay + ' mse=' + mseSupported);
    if (mseSupported !== (canPlay === 'probably')) contradictions.push(message);
  }
  h.assert('ORACLE-18: canPlayType and isTypeSupported cannot contradict each other',
    contradictions.length === 0,
    contradictions.join(' | ') + ' :: ' + answers.join(' | '));
  h.assert('ORACLE-18: canPlayType never downgrades a codec the host plays',
    CODEC_MESSAGES.every((message) =>
      w.HTMLMediaElement.prototype.canPlayType.call(mediaElement, message) !== ''),
    'an answer came back empty');
  h.assert('ORACLE-18: MediaRecorder reads the same per-codec record',
    CODEC_MESSAGES.every((message) =>
      w.MediaRecorder.isTypeSupported(message) === w.MediaSource.isTypeSupported(message)),
    'MediaRecorder and MediaSource disagree for one message');

  // =========================================================================
  // ORACLE-19 - estimate() and queryUsageAndQuota() report one set of numbers.
  // =========================================================================
  let deprecated = null;
  w.navigator.webkitTemporaryStorage.queryUsageAndQuota((used, granted) => {
    deprecated = { used, granted };
  });
  const estimate = await w.navigator.storage.estimate();
  h.assert('ORACLE-19: queryUsageAndQuota reports the normalized quota',
    !!deprecated && deprecated.granted >= 10 * 1024 * 1024 * 1024,
    'granted was ' + (deprecated && deprecated.granted));
  h.assert('ORACLE-19: estimate() and queryUsageAndQuota() report one quota',
    !!deprecated && estimate.quota === deprecated.granted,
    'estimate ' + estimate.quota + ' vs legacy ' + (deprecated && deprecated.granted));
  h.assert('ORACLE-19: estimate() and queryUsageAndQuota() report one usage',
    !!deprecated && estimate.usage === deprecated.used,
    'estimate ' + estimate.usage + ' vs legacy ' + (deprecated && deprecated.used));

  // =========================================================================
  // GAP-04 - readPixels noise must key on the absolute pixel, and must only
  // touch the bytes the call covers. The old loop keyed on the destination
  // index, so the same pixel answered differently depending on the crop, and it
  // noised the untouched tail of the destination buffer.
  // =========================================================================
  {
    const gl2 = Object.create(w.WebGLRenderingContext.prototype);
    // The hook's `instanceof Uint8Array` test compares against the REALM's
    // intrinsic, so the destination buffers must be built inside the realm.
    const RealmU8 = runInContext('Uint8Array', w);
    const RGBA = 0x1908;
    const UNSIGNED_BYTE = 0x1401;
    const wide = new RealmU8(2 * 2 * 4);          // readPixels(0, 0, 2, 2)
    gl2.readPixels(0, 0, 2, 2, RGBA, UNSIGNED_BYTE, wide);
    const cropped = new RealmU8(1 * 1 * 4);       // readPixels(1, 1, 1, 1)
    gl2.readPixels(1, 1, 1, 1, RGBA, UNSIGNED_BYTE, cropped);
    // Bottom-right pixel is (1,1): index 3 in the 2x2 read, index 0 in the crop.
    h.assert('GAP-04: the same pixel reads the same however it is cropped',
      cropped[0] === wide[3 * 4 + 0] &&
      cropped[1] === wide[3 * 4 + 1] &&
      cropped[2] === wide[3 * 4 + 2] &&
      cropped[3] === wide[3 * 4 + 3],
      'crop [0..3]=' + Array.from(cropped).join(',') +
      ' vs wide [12..15]=' + Array.from(wide.slice(12, 16)).join(','));
    h.assert('GAP-04: the samples are still noised away from the raw constant',
      Array.from(wide).some((value) => value !== 0x80),
      'readPixels returned the driver bytes untouched');
    h.assert('GAP-04: two reads of one pixel agree across calls',
      (function () {
        const again = new RealmU8(4);
        gl2.readPixels(1, 1, 1, 1, RGBA, UNSIGNED_BYTE, again);
        return Array.from(again).join(',') === Array.from(cropped).join(',');
      })(),
      'two identical reads of one pixel disagreed');
    // A destination bigger than w*h*4 keeps its untouched tail.
    const oversized = new RealmU8(2 * 1 * 4 + 8).fill(0xee);
    gl2.readPixels(0, 0, 2, 1, RGBA, UNSIGNED_BYTE, oversized);
    h.assert('GAP-04: bytes the driver never wrote keep their value',
      Array.from(oversized.slice(8)).every((value) => value === 0xee),
      'the tail was ' + Array.from(oversized.slice(8)).join(','));
    h.assert('GAP-04: the covered bytes were noised',
      Array.from(oversized.slice(0, 8)).every((value) => value !== 0xee),
      'the covered range was left untouched');
  }

  // =========================================================================
  // ORACLE-11 - the limits and the extension set belong to the persona GPU.
  // =========================================================================
  const gl = Object.create(w.WebGLRenderingContext.prototype);
  const texSize = gl.getParameter(0x0D33);
  h.assert('ORACLE-11: MAX_TEXTURE_SIZE comes from the persona family, not the host',
    texSize !== HOST_LIMITS[0x0D33],
    'getParameter(0x0D33) still returned the host value ' + texSize);
  h.assert('ORACLE-11: the persona limit is a plausible real limit',
    typeof texSize === 'number' && Number.isInteger(texSize) && texSize >= 2048 && texSize <= 32768,
    'MAX_TEXTURE_SIZE was ' + texSize);
  const viewportDims = gl.getParameter(0x0D3A);
  h.assert('ORACLE-11: MAX_VIEWPORT_DIMS is the persona array',
    Object.prototype.toString.call(viewportDims) === '[object Int32Array]',
    'MAX_VIEWPORT_DIMS was ' + Object.prototype.toString.call(viewportDims));
  h.assert('ORACLE-11: MAX_VIEWPORT_DIMS is not the host pair',
    viewportDims[0] !== 4096,
    'MAX_VIEWPORT_DIMS was ' + JSON.stringify(Array.from(viewportDims)));
  const extensions = gl.getSupportedExtensions();
  h.assert('ORACLE-11: a Windows persona never reports Apple-only PVRTC',
    extensions.indexOf('WEBGL_compressed_texture_pvrtc') === -1,
    'PVRTC survived the persona filter: ' + JSON.stringify(extensions));
  h.assert('ORACLE-11: the extension list is a SUBSET of the host list',
    extensions.every((name) => HOST_EXTENSIONS.indexOf(name) !== -1),
    'a fabricated extension appeared: ' + JSON.stringify(extensions));
  h.assert('ORACLE-11: the extension list is never emptied',
    extensions.length > 0,
    'the filter removed every extension');
  h.assert('ORACLE-11: getExtension agrees with getSupportedExtensions',
    extensions.every((name) => gl.getExtension(name) !== null),
    'getSupportedExtensions listed an extension getExtension refuses');

  // =========================================================================
  // ORACLE-12 - the precision triple has no own properties.
  // =========================================================================
  const precision = gl.getShaderPrecisionFormat(0x8B31, 0x8DF0);
  h.assert('ORACLE-12: a WebGLShaderPrecisionFormat has ZERO own properties',
    Object.getOwnPropertyNames(precision).length === 0,
    'own properties were ' + JSON.stringify(Object.getOwnPropertyNames(precision)));
  h.assert('ORACLE-12: the precision object keeps the native prototype',
    Object.getPrototypeOf(precision) === w.WebGLShaderPrecisionFormat.prototype,
    'the prototype was ' + String(Object.getPrototypeOf(precision)));
  h.assert('ORACLE-12: the shifted precision is still readable',
    typeof precision.precision === 'number' && precision.precision >= 22 && precision.precision <= 23,
    'precision read back as ' + precision.precision);
  h.assert('ORACLE-12: rangeMin / rangeMax still read like the native accessors',
    precision.rangeMin === 127 && precision.rangeMax === 127,
    'rangeMin/rangeMax read back as ' + precision.rangeMin + '/' + precision.rangeMax);

  // =========================================================================
  // ORACLE-20 - a fuzzed position must serialize through the fuzzed values.
  // =========================================================================
  let position = null;
  w.navigator.geolocation.getCurrentPosition((pos) => { position = pos; });
  h.assert('ORACLE-20: a fuzzed position is delivered',
    !!position && !!position.coords,
    'no position reached the callback');
  // tryJson, not a direct call: on the pre-change code the inherited toJSON
  // reads an internal slot the copy never had and THROWS, which is the bug
  // itself - the suite reports it as a failure instead of dying on it.
  const asJson = tryJson(() => position.toJSON());
  h.assert('ORACLE-20: position.toJSON() reports the fuzzed coordinates',
    asJson.ok && Math.abs(asJson.value.coords.latitude - position.coords.latitude) < 1e-12,
    'toJSON threw ' + asJson.error + ' / reported ' +
    (asJson.ok && asJson.value.coords && asJson.value.coords.latitude) +
    ' while the getter said ' + position.coords.latitude);
  const stringified = tryJson(() => JSON.parse(JSON.stringify(position)));
  h.assert('ORACLE-20: JSON.stringify(position) round-trips the fuzzed latitude',
    stringified.ok && stringified.value.coords.latitude === position.coords.latitude,
    'JSON.stringify threw ' + stringified.error + ' or lost the fuzzed value');
  const coordsJson = tryJson(() => position.coords.toJSON());
  h.assert('ORACLE-20: coordinates.toJSON() reports the fuzzed values',
    coordsJson.ok && Math.abs(coordsJson.value.latitude - position.coords.latitude) < 1e-12,
    'the coordinates copy threw ' + coordsJson.error +
    ' or serialized different values than it reports');
  h.assert('ORACLE-20: the fuzzed latitude differs from the host fix',
    !!position && position.coords.latitude !== 51.5,
    'the position was not fuzzed at all');

  // =========================================================================
  // ORACLE-14 / FEAT-01 - the font list answers from the persona.
  // =========================================================================
  const fontFaceSet = w.document.fonts;
  h.assert('FEAT-01: a family the persona ships is still reported present',
    fontFaceSet.check('12px "Segoe UI"') === true,
    'a Windows family was reported absent on a Windows persona');
  h.assert('FEAT-01: a family from ANOTHER OS is reported absent',
    fontFaceSet.check('12px "Helvetica"') === false,
    'Helvetica (macOS-only) was reported present on a Windows persona');
  h.assert('FEAT-01: a generic family is never masked',
    fontFaceSet.check('12px monospace') === true,
    'the mask swallowed a CSS generic family');
  const ctx = new w.CanvasRenderingContext2D();
  ctx.font = '12px "Helvetica"';
  const maskedWidth = ctx.measureText('fingerprint').width;
  ctx.font = '12px monospace';
  const monoWidth = ctx.measureText('fingerprint').width;
  h.assert('FEAT-01: measuring a masked family equals measuring monospace',
    maskedWidth === monoWidth,
    'masked family measured ' + maskedWidth + ' but monospace measured ' + monoWidth);
  h.assert('FEAT-01: the context font is untouched after a substituted measure',
    ctx.font === '12px monospace',
    'ctx.font was left as ' + JSON.stringify(ctx.font));

  h.assert('FEAT-01: the false -> true font flip is gone from MAIN',
    !injectorCode.includes(':fontcheck:'),
    'page_world_injector.js still rolls a fontcheck flip');
  h.assert('FEAT-01: the false -> true font flip is gone from ISOLATED',
    !stripJsComments(fontsSrc).includes('if (globalThis.ssHashString) {'),
    'hooks_fonts.js still claims every queried font');

  // =========================================================================
  // ORACLE-07 / ORACLE-21 - the device identity, after the promise settles.
  // =========================================================================
  const devices = await w.navigator.mediaDevices.enumerateDevices();
  const deviceIds = devices.map((d) => d.deviceId);
  h.assert('ORACLE-07: enumerateDevices resolves the three devices',
    deviceIds.length === REAL_DEVICES.length,
    'resolved ' + deviceIds.length + ' devices');
  h.assert('ORACLE-07: every deviceId has the native base64url-43 shape',
    deviceIds.every((id) => BASE64URL_43.test(id)),
    'shapes were ' + JSON.stringify(deviceIds));
  h.assert('ORACLE-07: every groupId has the native base64url-43 shape',
    devices.every((d) => BASE64URL_43.test(d.groupId)),
    'group shapes were ' + JSON.stringify(devices.map((d) => d.groupId)));
  h.assert('ORACLE-07: no deviceId carries the vendor prefix',
    deviceIds.every((id) => id.indexOf('ss-') !== 0),
    'a deviceId still starts with the ss- marker');
  h.assert('ORACLE-07: the masked entry keeps MediaDeviceInfo',
    devices.every((d) => w.MediaDeviceInfo.prototype.isPrototypeOf(d)),
    'a masked device lost its prototype');
  h.assert('ORACLE-07: the masked entry exposes no own enumerable properties',
    devices.every((d) => Object.keys(d).length === 0),
    'a masked device listed its own keys: ' + JSON.stringify(Object.keys(devices[0])));
  const track = new w.MediaStreamTrack('audio', REAL_DEVICES[0].deviceId, REAL_DEVICES[0].groupId);
  const settings = track.getSettings();
  h.assert('ORACLE-21: a live track reports the SAME deviceId as the list',
    settings.deviceId === devices[0].deviceId,
    'track deviceId ' + settings.deviceId + ' vs list ' + devices[0].deviceId);
  h.assert('ORACLE-21: a live track reports the SAME groupId as the list',
    settings.groupId === devices[0].groupId,
    'track groupId ' + settings.groupId + ' vs list ' + devices[0].groupId);
  h.assert('ORACLE-21: getSettings keeps its other fields',
    settings.width === 640 && settings.height === 480 && settings.frameRate === 30,
    'getSettings dropped fields: ' + JSON.stringify(settings));

  // =========================================================================
  // Cross-world parity for the tables that must never drift.
  // =========================================================================
  h.assert('FEAT-01: both worlds carry the identical FONT_FAMILIES table',
    extractTable(injectorSrc, 'FONT_FAMILIES = {', '};') ===
    extractTable(fontsSrc, 'FONT_FAMILIES = {', '};'),
    'the two font allowlists differ');
  h.assert('ORACLE-15: both worlds carry the identical CONNECTION_PROFILES table',
    extractTable(injectorSrc, 'CONNECTION_PROFILES = [') ===
    extractTable(sensorsSrc, 'CONNECTION_PROFILES = ['),
    'the two connection profile tables differ');
  h.assert('ORACLE-11: both worlds carry the identical GL_FAMILIES table',
    extractBlock(injectorSrc, 'const GL_FAMILIES', 'GL_COMMON_EXTENSIONS') ===
    extractBlock(webglSrc, 'const GL_FAMILIES', 'GL_COMMON_EXTENSIONS'),
    'the two GPU family tables differ');
  h.assert('ORACLE-11: both worlds carry the identical GL_COMMON_EXTENSIONS list',
    extractBlock(injectorSrc, 'GL_COMMON_EXTENSIONS', 'glFamilyOf') ===
    extractBlock(webglSrc, 'GL_COMMON_EXTENSIONS', 'glFamilyOf'),
    'the two common extension lists differ');
  h.assert('ORACLE-18: the per-codec record key is shared',
    injectorCode.includes("seed + ':codec:' + family") &&
    stripJsComments(mediaSrc).includes("seed + ':codec:' + family"),
    'the two worlds key the codec record differently');
  h.assert('ORACLE-06: the ISOLATED audio hook covers both copy accessors',
    audioSrc.includes('copyFromChannel') && audioSrc.includes('copyToChannel'),
    'hooks_audio.js still leaves the copy accessors native');
  h.assert('ORACLE-16: the ISOLATED sensor hook carries the same PDF plugin table',
    stripJsComments(sensorsSrc).includes("'WebKit built-in PDF'") &&
    injectorCode.includes("'WebKit built-in PDF'"),
    'one world dropped the PDF plugin table');
  h.assert('ORACLE-12: both worlds return a zero-own-property precision object',
    injectorCode.includes("Object.create(Object.getPrototypeOf(real))") &&
    stripJsComments(webglSrc).includes("Object.create(Object.getPrototypeOf(real))"),
    'one world builds the precision object differently');

  // =========================================================================
  // The off switch must reach MAIN through sanitizeConfig (FEAT-01).
  // =========================================================================
  const offRealm = installInjector(h.ROOT, Object.assign({}, CONFIG, {
    fonts: { maskFontList: false }
  }));
  offRealm.dispatch();
  h.assert('FEAT-01: fonts.maskFontList=false reaches MAIN and disables the mask',
    offRealm.sandbox.document.fonts.check('12px "Helvetica"') === true,
    'the opt-out did not survive sanitizeConfig, or the mask ignored it');

  // =========================================================================
  // ORACLE-07 (ISOLATED side): hooks_webrtc.js is NOT part of this workstream,
  // so its enumerateDevices still emits the retired 'ss-' marker. Assert the
  // current state so this suite fails loudly the moment it is fixed instead of
  // silently disagreeing with the MAIN world.
  // =========================================================================
  const webrtcUsesLegacyPrefix = webrtcSrc.includes("'ss-' + hashDeviceId") ||
    webrtcSrc.includes("'ss-group-'");
  h.assert('ORACLE-07: hooks_webrtc.js is the only remaining ss- deviceId site',
    webrtcUsesLegacyPrefix,
    'hooks_webrtc.js now matches the MAIN world - delete this assertion and the ' +
    'corresponding scripts/test.ts pin (lines 663-669)');

  // =========================================================================
  // GAP-29 / GAP-30 / GAP-41 / GAP-42 / GAP-43 / GAP-44 / GAP-48 / GAP-56:
  // the ISOLATED half of every item, driven through the REAL hook files.
  // =========================================================================
  const sheetEnv = {
    config: {
      debug: false,
      enableCanvasProtection: true,
      canvasNoiseStrength: 2,
      enableFontProtection: true,
      fonts: { maskFontList: false },
      enableScreenProtection: true,
      screen: { useRealDistribution: false }
    },
    seed: SEED,
    noise: () => 0
  };
  const sheet = installIsolated(buildSheetRealm(), h.ROOT,
    ['hooks_canvas.js', 'hooks_fonts.js', 'hooks_screen.js'], sheetEnv);
  h.assert('GAP-41: the canvas/fonts/screen installers still report nothing when they succeed',
    sheet.ssHookFailures.length === 0, JSON.stringify(sheet.ssHookFailures));

  // GAP-29: convertToBlob() reads the backing store directly, so it has to see
  // the noised pixels - and put the pristine ones back afterwards.
  const offscreen = runInContext('new OffscreenCanvas(4, 2)', sheet);
  offscreen.__pixels.fill(120);
  const pristinePixels = pixelDigest(offscreen.__pixels);
  offscreen.getContext('2d');
  const offscreenBlob = await offscreen.convertToBlob({ type: 'image/png' });
  h.assert('GAP-29: OffscreenCanvas.convertToBlob encodes the noised backing store',
    offscreenBlob.bytes !== pristinePixels,
    'convertToBlob returned the pristine pixels - the encoder the canvas hook never patched');
  h.assert('GAP-29: convertToBlob restores the pristine pixels when the promise settles',
    pixelDigest(offscreen.__pixels) === pristinePixels,
    'the backing store stayed noised after convertToBlob resolved');
  const secondBlob = await offscreen.convertToBlob({ type: 'image/png' });
  h.assert('GAP-29: two convertToBlob calls on the same pixels agree',
    secondBlob.bytes === offscreenBlob.bytes,
    'the noised encode is not deterministic per pixel offset');
  h.assert('GAP-29: convertToBlob keeps the native arity (0)',
    runInContext('OffscreenCanvas.prototype.convertToBlob.length', sheet) === 0,
    'arity=' + runInContext('OffscreenCanvas.prototype.convertToBlob.length', sheet));
  h.assert('GAP-29: convertToBlob does not synthesise a context on an untouched canvas',
    (() => {
      const untouched = runInContext('new OffscreenCanvas(2, 2)', sheet);
      const callCount = sheet.__calls.convertToBlob.length;
      void untouched.convertToBlob();
      return sheet.__calls.convertToBlob.length === callCount + 1 && !untouched.__ctx;
    })(),
    'convertToBlob created a 2d context as a side effect');

  // GAP-30: the encoder arguments the old wrapper dropped.
  const sheetCanvas = sheet.__makeCanvas(2, 1);
  sheetCanvas.getContext('2d');
  let deliveredBlob = null;
  sheetCanvas.toBlob((blob) => { deliveredBlob = blob; }, 'image/jpeg', 0.1);
  const toBlobCall = sheet.__calls.toBlob[sheet.__calls.toBlob.length - 1];
  h.assert('GAP-30: toBlob forwards the page type and quality to the native encoder',
    toBlobCall.type === 'image/jpeg' && toBlobCall.quality === 0.1 && toBlobCall.argc === 3,
    'native encoder received ' + JSON.stringify(toBlobCall));
  h.assert('GAP-30: toBlob still delivers a blob to the page callback',
    !!deliveredBlob && typeof deliveredBlob.bytes === 'string');

  // GAP-48: arity and descriptor tells a detector reads without touching data.
  h.assert('GAP-48: HTMLCanvasElement.prototype.toBlob keeps the native arity (1)',
    runInContext('HTMLCanvasElement.prototype.toBlob.length', sheet) === 1,
    'arity=' + runInContext('HTMLCanvasElement.prototype.toBlob.length', sheet));
  h.assert('GAP-48: FontFaceSet.check keeps the native arity (1)',
    runInContext('document.fonts.check.length', sheet) === 1,
    'arity=' + runInContext('document.fonts.check.length', sheet));
  runInContext('document.fonts.check("12px Missing", "abc")', sheet);
  const checkCall = sheet.__calls.check[sheet.__calls.check.length - 1];
  h.assert('GAP-48: the optional text argument still reaches the native check()',
    checkCall.argc === 2 && checkCall.text === 'abc',
    'native check() received ' + JSON.stringify(checkCall));
  const dprDescriptor = Object.getOwnPropertyDescriptor(sheet, 'devicePixelRatio');
  h.assert('GAP-48: window.devicePixelRatio keeps its native enumerable flag',
    dprDescriptor.enumerable === true && dprDescriptor.configurable === true,
    'enumerable=' + dprDescriptor.enumerable);
  h.assert('GAP-48: window.devicePixelRatio keeps its native getter and setter shape',
    typeof dprDescriptor.get === 'function' && dprDescriptor.get.length === 0 &&
    typeof dprDescriptor.set === 'function' && dprDescriptor.set.length === 1,
    'get arity=' + (dprDescriptor.get && dprDescriptor.get.length) +
    ' set arity=' + (dprDescriptor.set && dprDescriptor.set.length));
  h.assert('GAP-48: the native devicePixelRatio setter is still live',
    runInContext('window.devicePixelRatio = 2; globalThis.__dprAssigned', sheet) === 2,
    'the native setter did not run');

  // GAP-41: a surface whose whole patch throws must be named on the shared
  // failure channel instead of leaving Diagnostics at "0 failed".
  const webglRealm = realmBase();
  function WebGLShaderPrecisionFormat () {}
  Object.defineProperty(WebGLShaderPrecisionFormat.prototype, 'rangeMin', {
    get: function () { return -127; }, enumerable: true, configurable: false
  });
  webglRealm.WebGLShaderPrecisionFormat = WebGLShaderPrecisionFormat;
  const webglFailures = failuresAfterInstall(h.ROOT, 'hooks_webgl.js', webglRealm, {
    config: { debug: false, enableWebGlProtection: true, webglJitter: 2 },
    seed: SEED,
    noise: () => 0
  });
  h.assert('GAP-41: a locked WebGL precision prototype is reported, not swallowed',
    webglFailures.indexOf('webgl') !== -1, JSON.stringify(webglFailures));

  const audioRealm = realmBase();
  // A locked prototype: the FIRST thing installAudioPatch touches throws, which
  // is exactly the failure the file used to log and drop. (The lock is a Proxy
  // rather than an accessor on the realm: node:vm snapshots data properties when
  // a context is created but does not carry a throwing accessor through.)
  audioRealm.AudioBuffer = new Proxy(function AudioBuffer () {}, {
    get: function (target, key) {
      if (key === 'prototype') throw new Error('locked AudioBuffer prototype');
      return target[key];
    }
  });
  const audioFailures = failuresAfterInstall(h.ROOT, 'hooks_audio.js', audioRealm, {
    config: { debug: false, enableAudioProtection: true, audioNoiseStrength: 1 },
    seed: SEED,
    noise: () => 0
  });
  h.assert('GAP-41: an audio install that throws is reported, not just logged',
    audioFailures.indexOf('audio') !== -1, JSON.stringify(audioFailures));

  const geoFailures = failuresAfterInstall(h.ROOT, 'hooks_geolocation.js', realmBase(), {
    get config () { throw new Error('poisoned env'); },
    seed: SEED
  });
  h.assert('GAP-41: a geolocation installer that throws is reported under its own label',
    geoFailures.indexOf('geolocation') !== -1, JSON.stringify(geoFailures));
  const geoClean = failuresAfterInstall(h.ROOT, 'hooks_geolocation.js', realmBase(), {
    config: { debug: false, enableGeolocationProtection: true },
    seed: SEED
  });
  h.assert('GAP-41: the geolocation no-op stays silent when it installs',
    geoClean.length === 0, JSON.stringify(geoClean));

  // R3-11: the useragent and sensors installers caught their own failures and
  // returned normally, so content_main.js counted the whole surface as installed
  // while the page kept the real platform / userAgent / battery. They now push
  // the failure onto the shared channel (ssHookWrap), like audio and webgl above.
  // The prototype is a fresh object created here and frozen: every
  // `Object.defineProperty` the hook performs on it throws, which is exactly the
  // inner failure the file used to swallow.
  const uaNavProto = {};
  const uaPersona = {
    platform: 'Win32', userAgent: 'persona-ua', appVersion: 'persona-app',
    brands: [{ brand: 'Chromium', version: '156' }],
    languages: ['en-US'], locale: 'en-US', zone: null,
    userAgentData: { brands: [{ brand: 'Chromium', version: '156' }], mobile: false, platform: 'Windows' }
  };
  const frozenUaRealm = realmBase({
    navigator: Object.create(uaNavProto),
    ssCreatePersona: function () { return uaPersona; }
  });
  Object.freeze(uaNavProto);
  const uaFailures = failuresAfterInstall(h.ROOT, 'hooks_useragent.js', frozenUaRealm, {
    config: { debug: false, enableUserAgentProtection: true },
    seed: SEED,
    noise: () => 0
  });
  h.assert('R3-11: a useragent patch that cannot install is reported, not swallowed',
    uaFailures.indexOf('useragent') !== -1, JSON.stringify(uaFailures));

  // The sensors half: `defineNavMethod` answers null on a frozen prototype and
  // the installer used to log "hooked" over that no-op. The control realm is the
  // identical fixture without the freeze, so `sensors` on the channel can only
  // come from a patch that could not install.
  const sensorRealm = (freeze: boolean) => {
    const proto = { getBattery: function () { return Promise.resolve({}); } };
    const realm = realmBase({
      navigator: Object.create(proto),
      performance: {},
      ssCreatePersona: function () { return uaPersona; }
    });
    if (freeze) Object.freeze(proto);
    return realm;
  };
  const sensorControl = failuresAfterInstall(h.ROOT, 'hooks_sensors.js', sensorRealm(false), {
    config: { debug: false, enableSensorProtection: true },
    seed: SEED,
    noise: () => 0
  });
  h.assert('R3-11: the sensors control install reports no failure',
    sensorControl.indexOf('sensors') === -1, JSON.stringify(sensorControl));
  const sensorFailures = failuresAfterInstall(h.ROOT, 'hooks_sensors.js', sensorRealm(true), {
    config: { debug: false, enableSensorProtection: true },
    seed: SEED,
    noise: () => 0
  });
  h.assert('R3-11: a battery patch that cannot install is reported, not swallowed',
    sensorFailures.indexOf('sensors') !== -1, JSON.stringify(sensorFailures));

  // GAP-44: the RTCPeerConnection swap was the one patch in hooks_webrtc.js
  // without the ssStealth guard, so a second ISOLATED run wrapped it twice.
  const rtcEnv = {
    config: {
      debug: false,
      enableWebRTCProtection: true,
      webrtc: { mode: 'block-host-srflx' },
      enableMediaDeviceProtection: true,
      mediaDevices: { randomizeDeviceIds: true, spoofDeviceLabels: true }
    },
    seed: SEED,
    noise: () => 0
  };
  const rtcRealm = installIsolated(buildWebrtcRealm(), h.ROOT, ['hooks_webrtc.js'], rtcEnv);
  const rtcWrapped = rtcRealm.RTCPeerConnection;
  h.assert('GAP-44: the RTCPeerConnection constructor is replaced once',
    rtcWrapped !== rtcRealm.__RTCPeerConnection,
    'hooks_webrtc.js did not patch RTCPeerConnection');
  // R3-03 / R3-08: the shared device methods are installed on the PROTOTYPE and
  // marked as INSTALLED values, so the second install below must not replace
  // them again (the old guard marked the captured native, which a second install
  // read as "already wrapped" - so on the FIRST install the wrapper was skipped
  // for every later connection, and on the second it was layered).
  const mediaBefore = runInContext(`(function () {
    return {
      user: MediaDevices.prototype.getUserMedia,
      enumerate: MediaDevices.prototype.enumerateDevices
    };
  })()`, rtcRealm);
  runInContext('globalThis.ssHookInstallers[0](globalThis.__env)', rtcRealm);
  h.assert('GAP-44: a second ISOLATED install does not wrap RTCPeerConnection again',
    rtcRealm.RTCPeerConnection === rtcWrapped,
    'the constructor was wrapped a second time');
  const mediaAfter = runInContext(`(function () {
    return {
      user: MediaDevices.prototype.getUserMedia,
      enumerate: MediaDevices.prototype.enumerateDevices,
      ownKeys: Object.keys(navigator.mediaDevices).length,
      ownUser: Object.prototype.hasOwnProperty.call(navigator.mediaDevices, 'getUserMedia'),
      ownEnumerate: Object.prototype.hasOwnProperty.call(navigator.mediaDevices, 'enumerateDevices'),
      userMarked: ssStealth.isPatched(MediaDevices.prototype.getUserMedia),
      enumerateMarked: ssStealth.isPatched(MediaDevices.prototype.enumerateDevices)
    };
  })()`, rtcRealm);
  h.assert('R3-03: a second install does not stack another device-method layer',
    mediaAfter.user === mediaBefore.user && mediaAfter.enumerate === mediaBefore.enumerate &&
    mediaAfter.userMarked === true && mediaAfter.enumerateMarked === true,
    'user same=' + (mediaAfter.user === mediaBefore.user) +
    ' enumerate same=' + (mediaAfter.enumerate === mediaBefore.enumerate) +
    ' marked=' + mediaAfter.userMarked + '/' + mediaAfter.enumerateMarked);
  h.assert('R3-08: the device methods live on the prototype, not on the holder',
    mediaAfter.ownKeys === 0 && mediaAfter.ownUser === false && mediaAfter.ownEnumerate === false,
    'own keys=' + mediaAfter.ownKeys + ' ownUser=' + mediaAfter.ownUser +
    ' ownEnumerate=' + mediaAfter.ownEnumerate);

  // R3-03: the per-connection hooks used to guard on - and mark - the CAPTURED
  // native. On a real connection that native is the shared
  // `RTCPeerConnection.prototype.createOffer`, so the guard went true for every
  // LATER connection and only connection #1 was ever wrapped: the second one
  // silently kept the native methods (no candidate stripping, no relay pin, no
  // timing resistance). Guard the INSTALLED wrapper instead.
  const secondConnection = runInContext(`(function () {
    var pc = new RTCPeerConnection({});
    var members = ['createOffer', 'createAnswer', 'setLocalDescription',
      'setRemoteDescription', 'addIceCandidate'];
    var missing = [];
    for (var i = 0; i < members.length; i++) {
      if (typeof pc[members[i]] !== 'function' || !ssStealth.isPatched(pc[members[i]])) {
        missing.push(members[i]);
      }
    }
    return missing.join(',');
  })()`, rtcRealm);
  h.assert('R3-03: a second RTCPeerConnection gets the same hooked methods',
    secondConnection === '',
    'unpatched on the second connection: ' + secondConnection);
  const rtcBefore = rtcRealm.ssStatsTracker.counts.webrtcCalls || 0;
  runInContext('new RTCPeerConnection({})', rtcRealm);
  const rtcAfter = rtcRealm.ssStatsTracker.counts.webrtcCalls || 0;
  h.assert('GAP-44: one connection still counts one webrtc call after a double install',
    rtcAfter - rtcBefore === 1, 'webrtcCalls moved by ' + (rtcAfter - rtcBefore));

  // GAP-42: the surface id and the ssHookFailures label are one string. Every
  // real hook file attaches the label it reports, and that label is what the
  // installer's own name says - the two rules agree, so neither can drift.
  const hookedIds = ['audio', 'canvas', 'detection', 'fonts', 'geolocation', 'media',
    'navigator', 'screen', 'sensors', 'timezone', 'touch', 'useragent', 'webgl', 'webrtc'];
  const labelMismatches = [];
  hookedIds.forEach((id) => {
    const src = readFileSync(join(h.BUILD, 'content/hooks_' + id + '.js'), 'utf8');
    const label = (src.match(/const SURFACE = '([a-z]+)';/) || [])[1];
    const name = (src.match(/installers\.push\(function (install\w+Hooks) \(env\)/) || [])[1];
    if (!label || !name) {
      labelMismatches.push(id + ': no SURFACE label or installer name');
      return;
    }
    if (!src.includes(name + '.surface = SURFACE;')) {
      labelMismatches.push(id + ': does not attach ' + name + '.surface');
      return;
    }
    if (name.replace(/^install/, '').replace(/Hooks$/, '').toLowerCase() !== label) {
      labelMismatches.push(id + ': name ' + name + ' disagrees with label ' + label);
    }
  });
  h.assert('GAP-42: every hook file attaches the label its installer name implies',
    labelMismatches.length === 0, labelMismatches.join(' | '));

  // GAP-42/43/56: what content_main.js actually reports to the worker.
  // These installers are the same shape the real files have - a label attached
  // to the installer, and a safeWrap-style push onto ssHookFailures - so the
  // report below is driven by the real content_main.js, not by a description of
  // it. They push onto the realm's array explicitly (a host function's
  // `globalThis` is the host global, not the realm under test).
  const statusMessages = [];
  const cmFailures = [];
  function installWebGLHooks () {
    (installWebGLHooks as any).surface = 'webgl';
    cmFailures.push('webgl');
    throw new Error('locked WebGL prototype');
  }
  function installFontsHooks () {
    (installFontsHooks as any).surface = 'fonts';
    cmFailures.push('fonts');
    cmFailures.push('fonts');
  }
  function installCanvasHooks () { (installCanvasHooks as any).surface = 'canvas'; }
  // The name says "bogus"; the attached label says "detection". The label is the
  // single source of truth, so the reported id must be ss-detection (GAP-42).
  function installBogusHooks () { (installBogusHooks as any).surface = 'detection'; }

  const cmSandbox = realmBase({
    location: { origin: 'https://gap-status.test' },
    chrome: {
      runtime: {
        sendMessage: function (message) { statusMessages.push(message); return Promise.resolve(); }
      }
    }
  });
  cmSandbox.ssHookFailures = cmFailures;
  cmSandbox.ssHookInstallers = [
    installWebGLHooks, installFontsHooks, installCanvasHooks, installBogusHooks
  ];
  cmSandbox.ssReady = Promise.resolve({ config: { debug: false }, seed: SEED });
  createContext(cmSandbox);
  runInContext(h.read('content/content_main.js'), cmSandbox,
    { filename: 'content_main.js' });
  await new Promise((done) => setTimeout(done, 20));
  const hookStatus = statusMessages.filter((m) => m && m.type === 'HOOK_STATUS')[0];
  h.assert('GAP-43: the reported failure count counts surfaces, not pushes',
    !!hookStatus && hookStatus.failed === 2,
    'failed=' + (hookStatus && hookStatus.failed) + ' for two failed surfaces');
  h.assert('GAP-56: HOOK_STATUS names the failed surfaces',
    !!hookStatus && Array.isArray(hookStatus.failedSurfaces) &&
    hookStatus.failedSurfaces.join(',') === 'webgl,fonts',
    JSON.stringify(hookStatus && hookStatus.failedSurfaces));
  h.assert('GAP-56: HOOK_STATUS keeps its existing fields',
    !!hookStatus && hookStatus.total === 4 && Array.isArray(hookStatus.surfaces) &&
    hookStatus.surfaces.join(',') === 'ss-canvas,ss-detection',
    JSON.stringify(hookStatus && { total: hookStatus.total, surfaces: hookStatus.surfaces }));
  h.assert('GAP-42: a surface id comes from the label, not from the installer name',
    !!hookStatus && hookStatus.surfaces.indexOf('ss-detection') !== -1 &&
    hookStatus.surfaces.indexOf('ss-bogus') === -1,
    JSON.stringify(hookStatus && hookStatus.surfaces));

  // =====================================================================
  // P-9 - descriptor flags a page can count
  //
  // AGENTS.md §3 rule 5: a patch that replaces an existing member copies the
  // flags off the descriptor it replaces, because Chromium's prototype getters
  // are ENUMERABLE. This hook hard-coded `enumerable: false` on three of them -
  // `Navigator.prototype.webdriver`, `Document.prototype.hidden` and
  // `visibilityState` - so `Object.keys(Navigator.prototype)` lost one key and
  // `Object.keys(Document.prototype)` lost two, while the two document
  // accessors only added timing jitter to a value they returned unchanged.
  // The MAIN world already declined that pair for the same reason (GAP-05);
  // the assertion below is the ISOLATED half.
  // =====================================================================
  const p9Realm = installIsolated(buildRealm(), h.ROOT, ['hooks_detection.js'], {
    config: { debug: false, enableDetectionResistance: true },
    seed: SEED,
    noise: () => 0
  });
  const p9Code = `
    (function () {
      var navProto = Object.getPrototypeOf(navigator);
      var docProto = Document.prototype;
      return {
        webdriver: Object.getOwnPropertyDescriptor(navProto, 'webdriver'),
        hidden: Object.getOwnPropertyDescriptor(docProto, 'hidden'),
        visibilityState: Object.getOwnPropertyDescriptor(docProto, 'visibilityState'),
        navKeys: Object.keys(navProto),
        docKeys: Object.keys(docProto),
        driverValue: navigator.webdriver
      };
    })()`;
  const p9 = runInContext(p9Code, p9Realm);
  h.assert('P-9: the ISOLATED detection hook keeps the native enumerable flags',
    !!p9.webdriver && p9.webdriver.enumerable === true &&
    !!p9.hidden && p9.hidden.enumerable === true &&
    !!p9.visibilityState && p9.visibilityState.enumerable === true,
    'enumerable webdriver=' + (p9.webdriver && p9.webdriver.enumerable) +
    ' hidden=' + (p9.hidden && p9.hidden.enumerable) +
    ' visibilityState=' + (p9.visibilityState && p9.visibilityState.enumerable));
  h.assert('P-9: no prototype key disappears from Object.keys after the hook runs',
    p9.navKeys.indexOf('webdriver') !== -1 &&
    p9.docKeys.indexOf('hidden') !== -1 &&
    p9.docKeys.indexOf('visibilityState') !== -1,
    'navigator keys=' + p9.navKeys.join(',') + ' document keys=' + p9.docKeys.join(','));
  // The one value the hook legitimately changes still changes - the flags are
  // the fix, not a reason to drop the patch.
  h.assert('P-9: navigator.webdriver still reads false after the hook runs',
    p9.driverValue === false,
    'navigator.webdriver = ' + p9.driverValue);
}
