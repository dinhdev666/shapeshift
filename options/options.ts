export type {};
// ShapeShift - options controller (control room).

// Architecture §4: the defaults have exactly one definition, in
// core/config-schema.js. options.html loads that file before this controller,
// so the Options page and the hooks can no longer disagree about a default.
// ssFlatDefaults expands the nested groups into the flat keys rendered here.
//
// GAP-66: the schema flattens `webrtc.mode` to a top-level `mode`, while the
// WebRTC policy control renders `webrtcMode`. ssFlatDefaults already carries
// BOTH spellings (core/config-schema.js sets `flatDefaults.webrtcMode` beside the
// expanded `mode`), so this page renders the schema's own flat view verbatim.
const DEFAULTS = Object.assign({}, globalThis.ssFlatDefaults || {});

// The flat config the panes were rendered from. Module-level because a per-group
// restore (FEAT-03) rewrites one group and then re-renders every pane from it, and
// because the save path needs to know which controls the user touched (UI-01).
let config: FlatConfig = {};
// The freshest flat config storage is known to hold. The save path writes this as
// its base, so a change made by another context is never rolled back (UI-01).
let storedConfig: FlatConfig = {};
// True when a storage change arrived while this page had unsaved edits.
let externalChangePending = false;
// FEAT-04: true only around a reload this page itself scheduled (import, sync
// pull, reset all), so the beforeunload guard skips the confirmation for it.
let internalReloadPending = false;

function reloadPageInternally(delay?: number): void {
  internalReloadPending = true;
  setTimeout(function () { location.reload(); }, typeof delay === 'number' ? delay : 600);
}

const GROUPS = {
  groupSurfaces: [
    // Round 6 (P): the legacy enableCanvasNoise / enableWebGLMasking /
    // enableAudioNoise switches sat next to these masters and were dead -
    // the hooks read the master first and it always has a default. One
    // visible switch per surface; the legacy keys are still honoured by the
    // hooks so an existing stored config keeps working.
    { key: 'enableCanvasProtection', name: 'Canvas protection', desc: 'Master toggle for canvas fingerprint spoofing.' },
    { key: 'canvasNoiseStrength', name: 'Canvas strength', desc: 'Pixel delta applied to canvas reads.', range: [0, 10, 0.1] },
    { key: 'enableWebGlProtection', name: 'WebGL protection', desc: 'Master toggle for WebGL fingerprint spoofing.' },
    { key: 'webglJitter', name: 'WebGL jitter', desc: 'Amount of jitter applied to WebGL parameters.', range: [0, 10, 0.1] },
    { key: 'maskWebGLVendorStrings', name: 'Mask vendor strings', desc: 'Replace GPU vendor and renderer with plausible values.' },
    { key: 'shuffleWebGLExtensions', name: 'Shuffle extensions', desc: 'Randomise extension enumeration order.' },
    { key: 'enableWebGPUProtection', name: 'WebGPU masking', desc: 'Report the same GPU persona through navigator.gpu.' },
    { key: 'enableKeyboardProtection', name: 'Keyboard layout', desc: 'Report a keyboard layout that matches the user-agent persona.' },
    { key: 'enableVisualViewportProtection', name: 'VisualViewport protection', desc: 'Re-assert visualViewport accessors with real values preserved.' },
    { key: 'enableAudioProtection', name: 'Audio protection', desc: 'Master toggle for audio fingerprint spoofing.' },
    { key: 'audioNoiseStrength', name: 'Audio strength', desc: 'Magnitude of audio sample perturbation.', number: true },
    { key: 'enableFontProtection', name: 'Font protection', desc: 'Blunt font enumeration and measurement.' },
    { key: 'maskFontList', name: 'Mask font list', desc: 'Answer font probes from the persona list so absent and present families agree.' }
  ],
  groupNetwork: [
    { key: 'enableWebRTCProtection', name: 'WebRTC protection', desc: 'Stop local IP addresses leaking through ICE candidates.' },
    // P2 7.2: the three WebRTC switches collapsed into one explicit policy.
    // `relay-only` may break peer-to-peer calls, which is why it is not the
    // default; `block-host-srflx` removes the address-bearing candidates while
    // leaving a real call able to negotiate.
    { key: 'webrtcMode', name: 'WebRTC policy', desc: 'How much of the session description ShapeShift rewrites.', enum: true, select: [['block-host-srflx', 'Block host and srflx candidates'], ['relay-only', 'Relay only (strictest)'], ['off', 'Off (leave the SDP untouched)']] },
    { key: 'enableMediaDeviceProtection', name: 'Media device protection', desc: 'Hide the real device inventory.' },
    { key: 'randomizeDeviceIds', name: 'Randomise device IDs', desc: 'Stable fake identifiers per origin.' },
    { key: 'spoofDeviceLabels', name: 'Spoof labels', desc: 'Generic labels instead of real hardware names.' },
    { key: 'enableGeolocationProtection', name: 'Geolocation fuzzing', desc: 'Small coordinate offsets on position reads.' },
    { key: 'noiseLevel', name: 'Geolocation offset', desc: 'Maximum coordinate offset in degrees.', range: [0, 1, 0.001] },
    { key: 'enableSensorProtection', name: 'Sensor protection', desc: 'Battery, performance timing and device sensors.' },
    { key: 'hideGamepads', name: 'Hide gamepads', desc: 'Return no connected gamepads.' }
  ],
  groupIdentity: [
    { key: 'perOriginFingerprint', name: 'Per-origin fingerprints', desc: 'Derive an independent seed for every site.' },
    // FEAT-2: profile presets adjust multiple surface knobs at once. 'balanced'
    // is the default; 'light' reduces noise/strength for performance, and
    // 'maximum' raises them for stronger spoofing. Selecting a preset fills in
    // only the keys it overrides — explicit user edits still win.
    { key: 'profile', name: 'Protection profile', desc: 'Preset that adjusts noise levels and surface coverage.', enum: true, select: [['balanced', 'Balanced (default)'], ['light', 'Light (lower performance impact)'], ['maximum', 'Maximum (strongest spoofing)']] },
    // P2 7.4 (persona profile): 'auto' keeps the seed-derived OS family, the
    // three explicit values pin it so the UA platform, the WebGL renderer, the
    // WebGPU adapter and the keyboard layout all describe one real machine.
    { key: 'persona', name: 'Persona profile', desc: 'Which OS family every spoofed surface should describe.', enum: true, select: [['auto', 'Automatic (derived from seed)'], ['windows', 'Windows'], ['mac', 'macOS'], ['linux', 'Linux']] },
    { key: 'useGaussianNoise', name: 'Gaussian noise', desc: 'Natural distribution instead of uniform noise.' },
    { key: 'enableNavigatorFuzz', name: 'Navigator fuzzing', desc: 'Vary CPU, memory and language signals.' },
    { key: 'fuzzHardwareConcurrency', name: 'Fuzz CPU cores', desc: 'Report a plausible core count.' },
    { key: 'fuzzDeviceMemory', name: 'Fuzz device memory', desc: 'Report a plausible memory tier.' },
    { key: 'shuffleLanguages', name: 'Shuffle languages', desc: 'Reorder the navigator language list. Off by default: the list cannot follow the Accept-Language request header, so a bot check that reads both sees a page claiming a locale the server was never told. Turn it on for a shuffled language persona.' },
    { key: 'enableScreenProtection', name: 'Screen protection', desc: 'Reshape resolution and pixel ratio.' },
    { key: 'useRealDistribution', name: 'Realistic resolutions', desc: 'Sample from real-world screen sizes.' },
    { key: 'enableTimezoneProtection', name: 'Timezone protection', desc: 'Offset the reported timezone.' },
    { key: 'autoRotateFingerprint', name: 'Auto rotation', desc: 'Regenerate the identity on a schedule.' },
    { key: 'rotationIntervalHours', name: 'Rotation interval', desc: 'Hours between automatic rotations.', select: [[0.5, '30 minutes'], [1, '1 hour'], [6, '6 hours'], [12, '12 hours'], [24, '24 hours'], [72, '3 days'], [168, '7 days']] },
    { key: 'rotateOnStartup', name: 'Rotate on startup', desc: 'New identity every browser launch.' }
  ],
  groupCrypto: [
    { key: 'useStrongKDF', name: 'Strong key derivation', desc: 'Iterated hashing when deriving per-origin seeds.' },
    // GAP-66: the slider was `[1, 200000, 100]`, so its lattice was 1, 101,
    // ..., 1001, ... and the shipped default (1000, core/config-schema.js) was
    // unrepresentable - the browser snapped it to 1001, the value chip and
    // collect() agreed on 1001, and an untouched page counted a pending edit
    // and saved a KDF parameter nobody chose. The engine floor is 1, so a
    // minimum of 100 keeps every reachable value valid and puts 1000 on a step.
    { key: 'kdfIterations', name: 'KDF iterations', desc: 'Higher is slower and harder to brute force.', range: [100, 200000, 100] },
    { key: 'enableTouchProtection', name: 'Touch protection', desc: 'Normalise touch capability signals.' },
    { key: 'enableUserAgentProtection', name: 'User agent protection', desc: 'Spoof the user-agent string, platform and client-hint brands from the persona. Off by default: the JavaScript values cannot follow the User-Agent and Sec-CH-UA request headers, so a bot check that reads both sees a macOS header with a spoofed Windows or Linux platform, and Cloudflare does not support extensions that rewrite the User-Agent. Turn it on to accept that mismatch for extra entropy.' },
    { key: 'enableMediaProtection', name: 'Media codec protection', desc: 'Blunt codec and DRM capability probing.' },
    { key: 'enableDetectionResistance', name: 'Detection resistance', desc: 'Blunt extension and automation detection.' },
    { key: 'timingJitter', name: 'Timing jitter', desc: 'Milliseconds of jitter added to hooked reads (0 disables).', range: [0, 20, 0.5] }
  ],
  groupDebug: [
    { key: 'notifyOnRotation', name: 'Notify on rotation', desc: 'Show a system notification when the identity rotates.' },
    { key: 'reloadTabsOnRotation', name: 'Reload tabs on rotation', desc: 'Refresh the focused tab of each window so it picks up the new identity. Off by default: reloading every tab on every rotation looks like a device change to every site at once.' },
    { key: 'clearSiteDataOnRotation', name: 'Clear site data on rotation', desc: 'Also erase cookies and site storage for the pages you visit, so the new identity gets a fresh session. This logs you out of those sites.' },
    { key: 'failClosedOnStorageError', name: 'Fail closed on storage errors', desc: 'Do not install protection when settings or the salt cannot be read or saved. The default keeps pages working on safe defaults instead.' },
    // GAP-96: a page can move its fingerprint reads into a service worker, a
    // realm no content script can reach, so the only remedy is to refuse the
    // registration for a protected origin. It is off by default because a site
    // that needs a service worker cannot register one while it is on. IMP-81
    // wired the switch up: `content/page_world_injector.js` replaces
    // `ServiceWorkerContainer.prototype.register` in the MAIN world with one
    // that rejects the way a permissions-policy denial does, so the row now
    // controls a block the page actually performs. IMP-95: this row used to
    // carry `requiresKey: true` and a comment calling the key "opt-in rather
    // than required". The key is in the schema, so the flag never fired and the
    // comment described a distinction that does not exist - the flag, its
    // unused render guard and the comment are all gone.
    { key: 'blockServiceWorkers', name: 'Block service workers', desc: 'Stop protected pages from registering a service worker, so fingerprint reads cannot move into a realm ShapeShift does not shape. Sites that need one, e.g. offline caching, will fail to register it.' },
    // IMP-1: both keys were read by background/service-worker.js but had no
    // control anywhere, so the bfcache guard cadence and the rotation reload
    // scope could only be changed by hand-editing storage.
    { key: 'rotationReloadScope', name: 'Rotation reload scope', desc: 'Which tabs are refreshed when the identity rotates.', enum: true, select: [['active', 'Focused tab of each window'], ['all', 'Every open tab']] },
    { key: 'saltGuardIntervalMinutes', name: 'Salt guard check', desc: 'How often to look for tabs left on an old identity, in minutes.', range: [1, 1440, 1] },
    // GAP-24: cross-device sync is an explicit choice, so it sits with the other
    // data-handling switches rather than in a card of its own. The schema default
    // is false: nothing is mirrored to the synced store and nothing is adopted
    // from it until this is on, and the identity never travels either way.
    { key: 'syncConfig', name: 'Sync settings across devices', desc: 'Mirror these preferences to your Chrome sign-in so a new browser starts with them. The identity itself stays on this device.' },
    { key: 'debug', name: 'Debug logging', desc: 'Verbose console output for troubleshooting.' }
  ]
};

const TITLES = { overview: ['Overview', 'Control how ShapeShift reshapes your fingerprint.'], surfaces: ['Surfaces', 'Rendering-level signals: canvas, WebGL, audio and fonts.'], network: ['Network & media', 'Connections, capture devices and low-level sensors.'], identity: ['Identity', 'How seeds are derived, fuzzed and rotated.'], sites: ['Sites', 'Origins where protection is paused.'], advanced: ['Advanced', 'Cryptography, extra surfaces and diagnostics.'], about: ['About', 'Version, data handling and licence.'] };

interface OptionsElement extends HTMLElement {
  checked: boolean;
  disabled: boolean;
  value: string;
  options: HTMLOptionsCollection;
}

type StorageData = Record<string, any>;

// CORE-02: `SsSiteSettingDelta` - one origin's change as the smallest delta the
// worker's merge understands - is declared once, beside the helpers that build
// it (ui/site-settings.ts) and published to these pages through
// ui/ui-globals.d.ts. This controller keeps no copy of the shape.
type FlatConfig = Record<string, any>;

function $(id: string): OptionsElement { return document.getElementById(id) as OptionsElement; }

// --- storage helpers (IMP-08) begin ---
// IMP-08: a chrome.storage write can fail (quota, I/O error, a locked profile)
// and the callback still fires. These helpers used to resolve `true` regardless,
// so the save path reported "Settings saved" for a store that never changed.
// Read chrome.runtime.lastError inside the callback, remember the message and
// resolve false; the callers toast the real reason instead of a success.
let lastStorageError: string = '';
// UI-05: a read can fail too (a locked profile, a storage I/O error). The read
// helpers used to ignore chrome.runtime.lastError, so a failed read looked like a
// fresh install: the page rendered the schema defaults and the next save wrote
// that snapshot over the config it never saw. Remember the message separately
// from the write one - a failed read and a failed write are different bugs.
let lastReadError: string = '';
// BUG-41: the raw shapes storage can hand back. `ss_site_settings` is a plain
// map of plain entries; a string, number, array or a corrupt entry is treated
// as absent for display and is never spread into a new object by a merge.
function isPlainObject(value: any): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function validSiteSettings(raw: any): Record<string, any> {
  const out: Record<string, any> = {};
  if (!isPlainObject(raw)) return out;
  Object.keys(raw).forEach(function (origin) {
    if (isPlainObject(raw[origin])) out[origin] = raw[origin];
  });
  return out;
}
function validSiteEntry(raw: any): Record<string, any> | null {
  return isPlainObject(raw) ? raw : null;
}
function storageErrorMessage(): string {
  try {
    return (chrome.runtime && chrome.runtime.lastError && chrome.runtime.lastError.message) || '';
  } catch (_) {
    return '';
  }
}
function get(keys: string | string[] | Record<string, unknown> | null): Promise<StorageData> {
  return new Promise<StorageData>(function (resolve) {
    try {
      chrome.storage.local.get(keys, function (x) {
        // lastError must be read inside the callback, before anything else.
        const message = storageErrorMessage();
        if (message) {
          lastReadError = message;
          lastStorageError = message;
          resolve({});
          return;
        }
        lastReadError = '';
        resolve(x || {});
      });
    } catch (e) {
      lastReadError = ((e as any) && (e as any).message) || String(e);
      resolve({});
    }
  });
}
// IMP-08: the three write paths (set, remove, the reset's area clear) each
// carried this try/catch and callback verbatim, differing only in the one
// chrome.storage call, so a fix to one could miss the others. `write` performs
// that call with the callback it is handed; lastError is read inside the
// callback, before anything else, and the message decides the answer.
function runStorageWrite(write: (done: () => void) => void, resolve: (value: boolean) => void): void {
  try {
    write(function () {
      const message = storageErrorMessage();
      lastStorageError = message;
      resolve(message === '');
    });
  } catch (e) {
    lastStorageError = ((e as any) && (e as any).message) || String(e);
    resolve(false);
  }
}
function set(items: Record<string, unknown>): Promise<boolean> {
  return new Promise<boolean>(function (resolve) {
    runStorageWrite(function (done) { chrome.storage.local.set(items, done); }, resolve);
  });
}
function remove(keys: string | string[]): Promise<boolean> {
  return new Promise<boolean>(function (resolve) {
    runStorageWrite(function (done) { chrome.storage.local.remove(keys, done); }, resolve);
  });
}
// One place that turns a failed write into a readable toast, so no caller has to
// invent its own wording (and none of them can claim a success by accident).
function storageFailureToast(action: string): void {
  toast(action + ' failed: ' + (lastStorageError || 'the browser rejected the write'));
}
// --- storage helpers (IMP-08) end ---

// --- per-origin state (BUG-13, IMP-09) begin ---
// BUG-13: whether an origin is protected is decided by one shared predicate in
// core/config.js, which options.html loads before this file.
//
// P-11 / IMP-95: this used to be called "defensively" - a readiness check with a
// local `entry.enabled !== false` fallback for a page that had not loaded
// core/config.js - and then that fallback became a one-line wrapper around
// globalThis.ssOriginEnabled(). No page needs the wrapper (options.html loads
// core/config.js first) and an indirection whose body is one call is a second
// name for the same rule, which is how BUG-13 happened. Call the shared
// predicate directly.
// BUG-13: an indefinite pause used to be built with Object.assign over the
// existing entry, which carried a `pausedUntil` from an earlier timed pause. The
// engine then auto-resumed the "indefinite" pause the moment that old timestamp
// lapsed. Every non-timed pause path now goes through here, so the expiry can
// only exist when one was set deliberately.
function pauseEntry(entry: Record<string, any> | null, patch: Record<string, unknown> | null): Record<string, any> {
  // BUG-41: Object.assign({}, 'string') spreads the characters into fields.
  const base = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
  const next = Object.assign({}, base, patch || {});
  delete next.pausedUntil;
  return next;
}
// IMP-09: the worker only arms the per-origin rotation alarm on install,
// startup, or an UPDATE_ROTATION_CONFIG message. The Sites and overrides panes
// wrote rotationHours straight into ss_site_settings and stopped, so a schedule
// added here looked saved and did nothing until a restart. One helper, called
// from every site-settings write, instead of a copy per call site.
async function notifyRotationConfigChanged(): Promise<boolean> {
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'UPDATE_ROTATION_CONFIG' });
    if (!reply || reply.success !== true) {
      toast('Settings saved, but the rotation schedule could not be armed');
      return false;
    }
    return true;
  } catch (_) {
    toast('Settings saved, but the rotation schedule could not be armed');
    return false;
  }
}
// Resolves the worker's reply, or null when the channel itself is gone (an
// invalidated extension context, a sleeping worker). A reply with an explicit
// success:false is NOT a dead channel and is never retried locally.
function requestSiteSettingUpdate(updates: Record<string, SsSiteSettingDelta>): Promise<any> {
  return new Promise<any>(function (resolve) {
    try {
      if (!chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') { resolve(null); return; }
      chrome.runtime.sendMessage({ type: 'SS_UPDATE_SITE_SETTING', updates: updates }, function (reply) {
        if (storageErrorMessage()) { resolve(null); return; }
        resolve(reply || null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}
// The page-local write, used only when the worker did not answer. It re-reads the
// key the worker owns and applies only this page's deltas (the shared merge in
// ui/site-settings.js), so it is correct for this page but is not serialised
// against the popup - which is exactly what the worker message adds.
async function writeSiteSettingsLocally(origins: Record<string, SsSiteSettingDelta>): Promise<boolean> {
  const data = await get(['ss_site_settings']);
  if (lastReadError) return false;
  // BUG-41: never hand the shared merge a primitive or an array to spread. A
  // corrupt whole key is removed first; a corrupt entry is dropped.
  if (data.ss_site_settings !== undefined && !isPlainObject(data.ss_site_settings)) {
    const cleared = await remove(['ss_site_settings']);
    if (!cleared) return false;
  }
  const store = applySiteSettingDeltas(validSiteSettings(data.ss_site_settings), origins);
  return await set({ ss_site_settings: store });
}

// BUG-41: one validated read for every site-settings write path. It answers
// the clean map to build the next state from and the matching previous map to
// diff against, or the read/repair failure. A corrupt whole key is replaced by
// a single key removal; a map with corrupt entries becomes the entries that
// are real, and each corrupt origin gets an empty sentinel in `before` so the
// delta sends an explicit patch/clear that rewrites it cleanly instead of
// spreading the garbage. Nothing is written until the caller actually submits.
async function readSiteSettingsForWrite (): Promise<{
  ok: boolean;
  error: string;
  store: Record<string, any>;
  before: Record<string, any>;
}> {
  const data = await get(['ss_site_settings']);
  if (lastReadError) return { ok: false, error: lastReadError, store: {}, before: {} };
  const raw = data.ss_site_settings;
  if (raw !== undefined && !isPlainObject(raw)) {
    const cleared = await remove(['ss_site_settings']);
    if (!cleared) return { ok: false, error: lastStorageError || 'the corrupt site settings could not be cleared', store: {}, before: {} };
    return { ok: true, error: '', store: {}, before: {} };
  }
  const store = validSiteSettings(raw);
  const before = JSON.parse(JSON.stringify(store));
  if (isPlainObject(raw)) {
    Object.keys(raw).forEach(function (origin) {
      if (!isPlainObject(raw[origin])) before[origin] = {};
    });
  }
  return { ok: true, error: '', store: store, before: before };
}
// Every ss_site_settings write in this file goes through this one function, so
// no path can save a schedule without re-arming the alarm (IMP-09) or claim a
// success for a failed write (IMP-08).
//
// CORE-02: the service worker owns the merge now. A whole-map read-modify-write
// from the popup, this page and the worker's own rotation timestamps could drop
// a concurrent edit, so this sends per-origin deltas to
// SS_UPDATE_SITE_SETTING and lets the worker merge them inside its serialised
// queue. `previous` is optional: pass the snapshot the caller mutated and the
// delta is exact; omit it and the entry is sent as a patch.
async function writeSiteSettings(next: Record<string, any>, previous?: Record<string, any>): Promise<boolean> {
  const origins = siteSettingDeltas(next, previous || null);
  lastSiteSettingsDropped = [];
  if (Object.keys(origins).length === 0) return true;
  const response = await requestSiteSettingUpdate(origins);
  if (response && response.success === true) {
    // IMP-68: a dropped field is not a failed write - the rest of the delta
    // landed and the schema bounds are the worker's to enforce - but the caller
    // has to say so, because it toasts the success on the next line and that
    // toast would otherwise erase this warning.
    if (Array.isArray(response.dropped)) lastSiteSettingsDropped = response.dropped.slice();
    await notifyRotationConfigChanged();
    return true;
  }
  if (response && response.success === false) {
    lastStorageError = response.error || response.code || 'the worker refused the update';
    storageFailureToast('Saving site settings');
    return false;
  }
  const written = await writeSiteSettingsLocally(origins);
  if (!written) {
    storageFailureToast('Saving site settings');
    return false;
  }
  await notifyRotationConfigChanged();
  return true;
}
// IMP-68: `dropped` is the half of a successful write the caller has to report.
// writeSiteSettings() used to toast the dropped-key warning itself and the
// caller toasted "Site paused" on the very next line, so the warning the user
// needed was on screen for a frame and then replaced by a success message. The
// write now records what the worker dropped and the caller appends it to its own
// toast; siteSettingsDroppedNote() is '' when nothing was dropped.
let lastSiteSettingsDropped: string[] = [];

function siteSettingsDroppedNote(): string {
  if (!lastSiteSettingsDropped.length) return '';
  return ' (ignored: ' + lastSiteSettingsDropped.join(', ') + ')';
}

// BUG-41: one site-settings write at a time, with the control that started it
// disabled until the read, write and reload have settled. A second click can
// therefore never build a delta from a stale read or race the first write.
let siteWriteBusy = false;
async function runSiteWrite<T>(control: any, task: () => Promise<T>): Promise<T | undefined> {
  if (siteWriteBusy) return undefined;
  siteWriteBusy = true;
  const wasDisabled = !!(control && control.disabled);
  if (control) control.disabled = true;
  try {
    return await task();
  } finally {
    siteWriteBusy = false;
    if (control && control.isConnected) control.disabled = wasDisabled;
  }
}
// --- per-origin state (BUG-13, IMP-09) end ---

// --- config read guard (UI-05) begin ---
// Every path that reads ssConfig in order to write it back goes through here. A
// read that failed cannot be distinguished from an empty store by the data
// alone, so the guard reports the failure instead of handing back defaults that
// the next save would persist over the user's real config.
async function readStoredFlat(): Promise<{ ok: boolean; error: string; flat: FlatConfig }> {
  const data = await get(['ssConfig']);
  if (lastReadError) return { ok: false, error: lastReadError, flat: {} };
  const stored = data.ssConfig || {};
  const flatStored = typeof globalThis.ssFlattenConfig === 'function'
    ? globalThis.ssFlattenConfig(stored)
    : stored;
  return { ok: true, error: '', flat: Object.assign({}, DEFAULTS, flatStored) };
}
// --- config read guard (UI-05) end ---

// --- dirty tracking (UI-01, UI-02, UI-03) begin ---
// The page renders from a snapshot (`config`). Two things can move under it: the
// user (controls that are not saved yet) and another context (the popup, the
// worker, a second options tab). Both need the same primitive - the set of keys
// whose value differs - so it lives here as a pure function that the unit suite
// can execute outside the browser.
function changedKeys(before: any, after: any): string[] {
  const from = before && typeof before === 'object' ? before : {};
  const to = after && typeof after === 'object' ? after : {};
  const keys: string[] = [];
  Object.keys(to).forEach(function (key) {
    if (JSON.stringify(from[key]) !== JSON.stringify(to[key])) keys.push(key);
  });
  return keys;
}

function pickKeys(source, keys) {
  const out: Record<string, any> = {};
  const from = source && typeof source === 'object' ? source : {};
  (keys || []).forEach(function (key) {
    if (Object.prototype.hasOwnProperty.call(from, key)) out[key] = from[key];
  });
  return out;
}

function sameFlat(a: any, b: any): boolean {
  return changedKeys(a, b).length === 0 && changedKeys(b, a).length === 0;
}

// The whole point of UI-01/UI-02: a save may not write a stale snapshot back over
// a change another context just made. The stored values are the base, and only
// the controls the user actually touched are layered on top - so an untouched
// control can never carry an old value back into storage.
function mergePendingEdits(storedFlat: any, renderedFlat: any, editedFlat: any): Record<string, any> {
  const base = Object.assign({}, storedFlat || {});
  const edited = pickKeys(editedFlat || {}, changedKeys(renderedFlat || {}, editedFlat || {}));
  return Object.assign({}, base, edited);
}
// --- dirty tracking end ---

// --- copy formatters (UI-13) begin ---
// `formatCount()` and `rotationRefusalMessage()` live in ui/copy.js: both pages
// render the same counters and the same refusal wording, so they are one
// definition rather than two copies kept in step by a contract suite.
// "rotate every 0.5h" was a raw number next to a raw unit. Hours read as prose.
function formatHours(hours: unknown): string {
  const n = Number(hours);
  if (!Number.isFinite(n) || n <= 0) return 'No auto-rotation';
  if (n < 1) return 'Every ' + Math.round(n * 60) + ' minutes';
  if (n === 1) return 'Every hour';
  if (n < 24) return 'Every ' + n + ' hours';
  if (n === 24) return 'Every day';
  if (n % 24 === 0) return 'Every ' + (n / 24) + ' days';
  return 'Every ' + n + ' hours';
}

// `persona: mac` was shown verbatim. The same four modes are named the way the
// Identity pane names them.
function personaLabel(mode: unknown): string {
  const value = typeof mode === 'string' ? mode : '';
  if (value === 'mac') return 'macOS';
  if (value === 'windows') return 'Windows';
  if (value === 'linux') return 'Linux';
  return 'Automatic';
}
// --- copy formatters end ---

// --- site persona (FEAT-04) begin ---
// ss_site_settings[origin].persona is already read by content/bootstrap.js
// (PERSONA_MODES there), so this control writes the key the engine reads and
// invents nothing. "Automatic" means the key is absent, which is how the storage
// contract spells every default - so choosing it deletes rather than storing
// 'auto'.
const SITE_PERSONA_CHOICES = [['', 'Automatic'], ['mac', 'macOS'], ['windows', 'Windows'], ['linux', 'Linux']];

function sitePersonaValue(entry: Record<string, any> | null): string {
  const mode = entry && typeof entry.persona === 'string' ? entry.persona : '';
  if (!mode || mode === 'auto') return '';
  const known = SITE_PERSONA_CHOICES.some(function (pair) { return pair[0] === mode; });
  return known ? mode : '';
}

function setSitePersona(store: Record<string, any>, origin: string, mode: unknown): Record<string, any> {
  const next = Object.assign({}, store || {});
  // BUG-41: a corrupt entry is replaced, never spread into character fields.
  const current = next[origin];
  const entry = Object.assign({}, current && typeof current === 'object' && !Array.isArray(current) ? current : {});
  const wanted = typeof mode === 'string' ? mode : '';
  if (!wanted || wanted === 'auto') delete entry.persona;
  else entry.persona = wanted;
  // An entry left holding nothing but the protected default is the same as no
  // entry at all, and absence is how the contract spells "protected".
  const keys = Object.keys(entry);
  if (keys.length === 0 || (keys.length === 1 && keys[0] === 'enabled' && entry.enabled !== false)) delete next[origin];
  else next[origin] = entry;
  return next;
}
// --- site persona end ---

// --- per-origin timing jitter (FEAT-01) begin ---
// FEAT-01: ss_site_settings[origin].noiseOverrides.timingJitter is part of the
// documented shape and the engine reads it - core/config.js ssMergeOriginOverrides
// merges the object over the effective config and content/bootstrap.js hands that
// config to core/timing.js, so the override really drives the jitter magnitude.
// Nothing could write it: the overrides row only offered geolocation.noiseLevel and
// the import sanitizer dropped every other key, so the feature was unreachable.
//
// The override is a top-level `noiseOverrides.timingJitter` number, exactly the
// shape `ssMergeOriginOverrides` expects (a key of `ssConfig`), NOT a nested group
// - so the bounds lookup is the flat `timingJitter` key. Value 0 means "no jitter
// here", which is also the schema default, so writing it deletes the key rather
// than storing a no-op override.
function siteTimingJitterValue(entry: Record<string, any> | null): number {
  const raw = entry && entry.noiseOverrides ? entry.noiseOverrides.timingJitter : undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function setSiteTimingJitter(store: Record<string, any>, origin: string, raw: unknown): Record<string, any> {
  const next = Object.assign({}, store || {});
  // BUG-41: a corrupt entry is replaced, never spread into character fields.
  const current = next[origin];
  const entry = Object.assign({}, current && typeof current === 'object' && !Array.isArray(current) ? current : {});
  const boundsKey = boundsKeyFor('timingJitter');
  const bounds = boundsKey ? globalThis.ssConfigNumericBounds[boundsKey] : null;
  const value = clampNumber('timingJitter', raw);
  if (!Array.isArray(bounds) || !Number.isFinite(value) || value <= 0) {
    // No usable bounds, or the field was cleared / left at 0: drop the override.
    if (entry.noiseOverrides) {
      delete entry.noiseOverrides.timingJitter;
      if (Object.keys(entry.noiseOverrides).length === 0) delete entry.noiseOverrides;
    }
  } else {
    entry.noiseOverrides = entry.noiseOverrides || {};
    entry.noiseOverrides.timingJitter = value;
  }
  // Same shape rule as the persona select: an entry holding nothing but the
  // protected default is absence, not state.
  const keys = Object.keys(entry);
  if (keys.length === 0 || (keys.length === 1 && keys[0] === 'enabled' && entry.enabled !== false)) delete next[origin];
  else next[origin] = entry;
  return next;
}
// --- per-origin timing jitter (FEAT-01) end ---

// --- diagnostics payload (FEAT-03) begin ---
// A bug report needs three things to be actionable: what the hooks reported, which
// build produced it, and the scope the answers were resolved under. Pure, so the
// payload shape is asserted outside the browser; the clipboard write is the only
// side effect and it stays in the page.
interface DiagnosticsPayload {
  app: string;
  kind: string;
  exportedAt: string;
  version: string;
  scope: {
    default: string;
    origin: string | null;
    protected: boolean | null;
    persona: string;
    perOriginFingerprint: boolean | null;
    pausedSites: number | null;
    overrides: number | null;
    readError?: string;
  };
  diagnostics: Record<string, any>;
  diagnosticsError?: string;
}

function buildDiagnosticsPayload(input: Record<string, any>): DiagnosticsPayload {
  const source = input && typeof input === 'object' ? input : {};
  const diagnostics = source.diagnostics && typeof source.diagnostics === 'object' ? source.diagnostics : {};
  const scope = source.scope && typeof source.scope === 'object' ? source.scope : {};
  const pausedSites = Number(scope.pausedSites);
  const overrides = Number(scope.overrides);
  // BUG-44: a report copied with no web tab open used to assert
  // `protected: true` about no origin at all, and it never said which
  // per-origin decision the config actually resolves to. Both are answered
  // from what the page really resolved: unknown stays null instead of being
  // painted as a confident default.
  const resolvedScope: DiagnosticsPayload['scope'] = {
    default: 'per-origin',
    origin: typeof scope.origin === 'string' ? scope.origin : null,
    protected: typeof scope.protected === 'boolean' ? scope.protected : null,
    persona: typeof scope.persona === 'string' ? scope.persona : 'auto',
    perOriginFingerprint: typeof scope.perOriginFingerprint === 'boolean' ? scope.perOriginFingerprint : null,
    pausedSites: scope.pausedSites === null || scope.pausedSites === undefined || !Number.isFinite(pausedSites) ? null : pausedSites,
    overrides: scope.overrides === null || scope.overrides === undefined || !Number.isFinite(overrides) ? null : overrides
  };
  if (typeof scope.readError === 'string' && scope.readError) resolvedScope.readError = scope.readError;
  return {
    app: 'ShapeShift',
    kind: 'ssDiagnostics',
    exportedAt: typeof source.exportedAt === 'string' ? source.exportedAt : new Date().toISOString(),
    version: typeof source.version === 'string' && source.version ? source.version : 'unknown',
    scope: resolvedScope,
    diagnostics: diagnostics
  };
}
// --- diagnostics payload end ---

// --- tab reload (UI-06, UI-16) begin ---
// One reload path for every pane. chrome.tabs.reload() returns a promise and the
// uncaught ones used to surface as unhandled rejections (a tab closed between the
// query and the reload, a chrome:// URL, a discarded tab) while the toast still
// claimed the tabs had reloaded. `reloadTab()` itself lives in ui/dom.js, shared
// with the popup, and the callers word their toast from the count that actually
// came back.
async function reloadTabsForOrigin(origin: string): Promise<number> {
  if (!origin) return 0;
  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await new Promise<chrome.tabs.Tab[]>(function (resolve) {
      // BUG-48: a match pattern cannot carry an explicit port, so
      // `https://localhost:3000/*` matched no tab at all. Query every http(s)
      // tab and compare the parsed origin instead. lastError is read inside
      // the callback so a refused query is a zero, not an unchecked warning.
      chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }, function (list) {
        if (storageErrorMessage()) { resolve([]); return; }
        resolve(list || []);
      });
    });
  } catch (_) {
    return 0;
  }
  const matching: Array<Record<string, any>> = [];
  for (const tab of tabs) {
    if (!tab || tab.id == null || !tab.url) continue;
    let tabOrigin = '';
    try { tabOrigin = new URL(tab.url).origin; } catch (_) { continue; }
    if (tabOrigin !== origin) continue;
    matching.push({ id: tab.id, url: tab.url });
  }
  return reloadTabsBounded(matching);
}

// UI-07: the worker honours reloadTabsOnRotation and rotationReloadScope; the
// local fallback path in this page is the only one it owns, so it reads the same
// two keys instead of reloading every open tab unconditionally.
async function reloadRotationTabs(): Promise<number> {
  const settings = await get(['ssConfig']);
  if (lastReadError) return 0;
  const flatStored = typeof globalThis.ssFlattenConfig === 'function'
    ? globalThis.ssFlattenConfig(settings.ssConfig || {})
    : (settings.ssConfig || {});
  const merged = Object.assign({}, DEFAULTS, flatStored);
  if (merged.reloadTabsOnRotation === false) return 0;
  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await new Promise<chrome.tabs.Tab[]>(function (resolve) {
      if (merged.rotationReloadScope === 'all') chrome.tabs.query({}, function (list) { resolve(list || []); });
      else chrome.tabs.query({ active: true }, function (list) { resolve(list || []); });
    });
  } catch (_) {
    return 0;
  }
  return reloadTabsBounded(tabs.map((tab) => ({ id: tab.id, url: tab.url || '' })));
}

// "N tabs reloaded" / "reload the page to apply" - one wording for every pane, so
// a toast can only describe what the reload helper actually did.
function reloadSummary(count: number): string {
  if (count === 1) return '1 open tab reloaded';
  if (count > 1) return count + ' open tabs reloaded';
  return 'reload the page to apply';
}
// --- tab reload end ---

// --- rotation fallback (GAP-12) begin ---
// GAP-12: when ROTATE_NOW gets no answer this page owns the rotation. It used to
// stamp the worker's rotation record alone; a tab restored from the back/forward
// cache then kept the pre-rotation identity for good.
//
// IMP-116: nothing writes the retired rotation log either.
//
// IP-49: the recorder that replaced it is gone too. It bumped the worker's
// generation counter and rewrote its rotation record from this page, and
// AGENTS.md §6 assigns BOTH of those keys to the worker precisely so two
// rotations cannot lose an increment - a page-local read-modify-write of them is
// a second writer, even on the dead-channel path. What only the page can do
// stays here: remove the salts (above) and reload the tabs (below).
// BUG-05: an explicit reply from the worker is never a dead channel. A timeout
// or pending code means the rotation is still running and the page must not
// wipe the salts underneath it; any other explicit failure is a refusal the
// page reports instead of retrying locally. Only no reply at all is dead.
function rotationReplyState (response: any): 'done' | 'pending' | 'failed' | 'dead' {
  if (response && response.success === true) return 'done';
  if (!response || typeof response !== 'object') return 'dead';
  const code = typeof response.code === 'string' ? response.code : '';
  if (response.pending === true || code === 'worker-timeout' || code === 'rotation-in-progress' || code === 'rotation-pending') {
    return 'pending';
  }
  return 'failed';
}

function rotationFailureMessage (response: any): string {
  const detail = response && (response.error || response.code);
  return 'Rotation failed: ' + (detail || 'the background worker refused it');
}
// --- rotation fallback (GAP-12) end ---

// --- reset (BUG-01) begin ---
// BUG-01: "Reset all" cleared only chrome.storage.local, and core/config.js
// re-adopts ssConfig from chrome.storage.sync whenever local is absent - so on a
// signed-in profile the reset reverted within a second while the toast claimed
// success. The reset is now authoritative on this side: both areas are cleared,
// the per-origin site settings are cleared ("all settings" means all) and a
// ssConfigResetAt marker records that the reset was deliberate.
function clearConfigArea(area: string): Promise<boolean> {
  return new Promise<boolean>(function (resolve) {
    runStorageWrite(function (done) {
      const target = chrome.storage[area];
      if (!target || typeof target.remove !== 'function') { resolve(false); return; }
      target.remove(['ssConfig'], done);
    }, resolve);
  });
}

async function resetAllSettings() {
  const local = await clearConfigArea('local');
  const sync = await clearConfigArea('sync');
  // The marker also gives core/config.js's adopt path something to honour; the
  // tombstone half lives there (WS-B), so this page only writes the intent.
  const marker = await set({ ssConfigResetAt: new Date().toISOString() });
  // IMP-72: the per-origin map used to be dropped with a whole-key
  // `remove()` outside the worker's queue, so a delta the popup had in flight
  // was resurrected by its own fallback write - the one write the contract says
  // must never happen. The reset now goes through the same
  // SS_UPDATE_SITE_SETTING path every other controller uses: one `clear` delta
  // per origin, merged inside the worker's serialised queue. The worker answers
  // nothing at all only when the channel is dead, and that is the single case
  // the page-local whole-key removal below is still allowed for (AGENTS.md §6).
  const sites = await clearAllSiteSettings();
  // Rewrite the defaults instead of leaving local empty. An absent local ssConfig
  // is exactly the state core/config.js adopts sync.ssConfig for, so clearing
  // alone means a sync clear that failed - or a stale replica written back by
  // another device - silently re-applies the settings the user just reset.
  const rewritten = await persistConfig(Object.assign({}, DEFAULTS));
  return { local: local, sync: sync, marker: marker, sites: sites, rewritten: rewritten.ok };
}
// IMP-72: clear every per-origin entry through the worker. The protocol has no
// wildcard, so the clear-all delta is the batch of per-origin `clear` deltas the
// existing SS_UPDATE_SITE_SETTING message already accepts - which is what makes
// the reset serialised with the popup instead of racing it. False only when the
// worker refused the batch or the page-local fallback write failed.
async function clearAllSiteSettings(): Promise<boolean> {
  const data = await get(['ss_site_settings']);
  if (lastReadError) return false;
  const raw = data.ss_site_settings;
  if (raw === undefined || raw === null) return true;
  // BUG-41: a corrupt whole key has no origins to clear through the worker's
  // per-origin protocol. Reset must actually remove it, not report success
  // while the garbage stays in storage.
  if (!isPlainObject(raw)) {
    const cleared = await remove(['ss_site_settings']);
    if (!cleared) storageFailureToast('Resetting site settings');
    return cleared;
  }
  // Every key is cleared, including any whose entry is corrupt: the worker's
  // clear delta deletes the key whether or not its value was an object.
  const origins = Object.keys(raw);
  if (!origins.length) return true;
  const updates: Record<string, SsSiteSettingDelta> = {};
  origins.forEach(function (origin) { updates[origin] = { clear: true }; });
  const response = await requestSiteSettingUpdate(updates);
  if (response && response.success === true) return true;
  if (response && response.success === false) {
    lastStorageError = response.error || response.code || 'the worker refused the update';
    storageFailureToast('Resetting site settings');
    return false;
  }
  // Dead channel: the documented contract exception, narrowed to the whole map
  // because there is no delta left to send.
  const cleared = await remove(['ss_site_settings']);
  if (!cleared) storageFailureToast('Resetting site settings');
  return cleared;
}
// --- reset (BUG-01) end ---

// --- config write path (IMP-08, FEAT-03) begin ---
// One write path for ssConfig: normalize legacy flat keys, validate against the
// schema, stamp the schema version and persist only the validated subset - so a
// stray key, an out-of-range number or a wrong-typed boolean can never reach
// the hooks. Save, per-group reset, import and sync pull all prepare a config
// through this helper, so they cannot drift apart.
function prepareConfigForStorage(raw: Record<string, any>): { cleaned: Record<string, any>; dropped: string[] } {
  const normalized = typeof globalThis.ssNormalizeConfig === 'function'
    ? globalThis.ssNormalizeConfig(raw) : raw;
  const validated = typeof globalThis.ssValidateConfig === 'function'
    ? globalThis.ssValidateConfig(normalized) : { valid: normalized, dropped: [] };
  const cleaned = Object.assign({}, validated.valid);
  cleaned.ssConfigVersion = (globalThis.ssConfigSchema && globalThis.ssConfigSchema.version) || 1;
  return { cleaned, dropped: Array.isArray(validated.dropped) ? validated.dropped : [] };
}

async function persistConfig(merged: Record<string, unknown>) {
  const input = Object.assign({}, merged);
  // Round 6 (K): `collect()` supplies `webrtcMode` while the flat defaults expand
  // `webrtc.mode` into a top-level `mode`; both fold into `webrtc.mode` and the
  // alias used to be applied last, so the WebRTC policy select reverted on save.
  if (Object.prototype.hasOwnProperty.call(input, 'webrtcMode')) delete input.mode;
  const prepared = prepareConfigForStorage(input);
  const cleaned = prepared.cleaned;
  const written = await set({ ssConfig: cleaned });
  if (!written) return { ok: false, cleaned: cleaned, dropped: [] };
  await notifyRotationConfigChanged();
  return { ok: true, cleaned: cleaned, dropped: prepared.dropped };
}
// --- config write path (IMP-08, FEAT-03) end ---

// --- group reset (FEAT-03) begin ---
// FEAT-03: "Reset all" was the only reset in the product, and it is destructive
// enough that restoring one pane's defaults by hand meant re-typing a dozen
// controls. restoreGroupKeys returns the flat config with ONLY that group's keys
// replaced from globalThis.ssFlatDefaults, so resetting Surfaces cannot touch
// Network. Pure: it reads the GROUPS table and the shared defaults, nothing else.
function groupDefault(item: any, defaults: Record<string, any>): any {
  return Object.prototype.hasOwnProperty.call(defaults, item.key) ? defaults[item.key] : undefined;
}

function restoreGroupKeys(groupId: string, flat: Record<string, any> | null): Record<string, any> {
  const items = GROUPS[groupId] || [];
  const defaults = globalThis.ssFlatDefaults || {};
  const next = Object.assign({}, flat || {});
  items.forEach(function (item) {
    const value = groupDefault(item, defaults);
    if (value !== undefined) next[item.key] = value;
  });
  return next;
}
// --- group reset (FEAT-03) end ---

function isControl(item: any): boolean { return !!(item.range || item.select || item.number); }

// IMP-07: every row now carries a real <label for>, so each select, number input
// and slider has an accessible name even where a screen reader ignores
// aria-label. The id is derived from the config key, so it is stable across
// re-renders and unique on the page.
//
// P-11 of the a11y pass: the <label for> is now the ONLY naming mechanism on a
// generated row. Each control used to carry an aria-label repeating that label's
// string, which named the control twice and kept a second, driftable copy of the
// wording. aria-label remains where nothing else names the control (the Sites
// pane inputs, the filter box, the icon buttons).
function controlId(key) { return 'ss-setting-' + key; }

// IMP-04: one <strong> + <span> text block, built the four settings rows used to
// build for themselves. `makeRow` and `diagnosticRow` both carried a private copy
// and the two Sites panes a third and fourth - without the `row-text` class the
// stylesheet targets, so a site row's text was laid out by `.site-item span`
// alone. The class is now applied at the one place that builds the block.
function rowTextNode(name: string, desc: string): HTMLElement {
  const text = document.createElement('div');
  // AGENTS.md §5: textContent only, never markup injection - a row's desc is
  // product copy today and must stay safe if it ever carries a stored value.
  text.className = 'row-text';
  const strong = document.createElement('strong');
  strong.textContent = name;
  const span = document.createElement('span');
  span.textContent = desc;
  text.appendChild(strong);
  text.appendChild(span);
  return text;
}

function makeRow(item: any): HTMLElement {
  const row = document.createElement('div');
  row.className = 'row';
  // The visible text block is a <label> bound to the row's control: previously it
  // was a plain <div> with <strong>, so no control was programmatically labelled
  // by the words sitting next to it.
  //
  // UI-23: the label is the row's flexible item. When the text block became a
  // child of this label, `.row-text { flex: 1 }` stopped doing anything - it
  // styles a div inside a block, and the flex item was the label, which stayed
  // `flex-grow: 0`. Every switch, range, number field and select therefore sat
  // just after its text instead of at the right edge of the row, leaving the rest
  // of the row empty. `row-main` is the flex item that grows; the inner
  // `.row-text` is what the sites panes still lay out directly.
  const label = document.createElement('label');
  label.className = 'row-main';
  label.htmlFor = controlId(item.key);
  label.appendChild(rowTextNode(item.name, item.desc));
  row.appendChild(label);
  return row;
}

// --- switch state (P1, GAP-24) begin ---
// P1: an absent key used to render as ON (`!== false`), so every default-false
// switch (debug, forceRelay, autoRotateFingerprint, rotateOnStartup) appeared
// enabled on a fresh install even though the hooks read the schema default and
// left it off. The checked state therefore comes from the stored value when
// there is one, and from the same schema default the hooks use when there is
// not - which is what makes the GAP-24 sync toggle read OFF on a fresh install
// instead of ON because DEFAULTS had no entry for it.
function switchValue(key: string, config: Record<string, any> | null): boolean {
  const stored = config ? config[key] : undefined;
  if (stored !== undefined) return stored !== false;
  return DEFAULTS[key] !== false;
}
// --- switch state (P1, GAP-24) end ---

function switchRow(item: any, config: Record<string, any> | null): HTMLElement {
  const row = makeRow(item);
  const label = document.createElement('label');
  label.className = 'switch';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = controlId(item.key);
  input.dataset.key = item.key;
  // No aria-label here: makeRow already bound the row's <label for> to this id, so
  // the control is named by the words beside it. Both mechanisms naming one
  // control is duplicate labelling - two announcements of the same string, and
  // two places to edit when the wording changes.
  input.checked = switchValue(item.key, config);
  const track = document.createElement('span');
  track.className = 'switch-track';
  const thumb = document.createElement('span');
  thumb.className = 'switch-thumb';
  track.appendChild(thumb);
  label.appendChild(input);
  label.appendChild(track);
  row.appendChild(label);
  return row;
}

function controlRow(item, config) {
  const row = makeRow(item);
  const control = document.createElement('div');
  control.className = 'row-control';
  const value = config[item.key] !== undefined ? config[item.key] : DEFAULTS[item.key];

  if (item.range) {
    const input = document.createElement('input');
    input.type = 'range';
    input.min = item.range[0];
    input.max = item.range[1];
    input.step = item.range[2];
    input.value = value;
    input.id = controlId(item.key);
    input.dataset.key = item.key;
    input.dataset.kind = 'number';
    // IMP-04: this used to set aria-valuetext from the raw stored value and then
    // overwrite it eleven lines later from the value the control really holds, so
    // the first write was dead and read as a second accessible-name writer. The
    // one write below is the naming mechanism; the chip is the visual echo.
    const formatValue = function (v: unknown): string {
      const n = Number(v);
      if (!Number.isFinite(n)) return String(v);
      const step = Number(item.range[2]);
      if (step >= 1) return String(Math.round(n));
      const decimals = Math.max(0, Math.ceil(-Math.log10(step)));
      return n.toFixed(decimals);
    };
    const chip = document.createElement('span');
    chip.className = 'value-chip';
    // IMP-70: the chip used to be formatted from the stored value while the
    // browser had already snapped `input.value` onto the min/step lattice, so an
    // imported `kdfIterations: 1050` read "1050" over a slider standing at 1100
    // and the next save wrote 1100. Format what the control actually holds: the
    // read-back after the assignment is the browser's own lattice.
    const shown = input.value;
    chip.textContent = formatValue(shown);
    input.setAttribute('aria-valuetext', formatValue(shown));
    input.addEventListener('input', function () {
      chip.textContent = formatValue(input.value);
      input.setAttribute('aria-valuetext', formatValue(input.value));
    });
    control.appendChild(input);
    control.appendChild(chip);
  } else if (item.select) {
    const select = document.createElement('select');
    select.dataset.key = item.key;
    select.id = controlId(item.key);
    // P2 7.2: a select may be numeric (rotation interval) or a string enum
    // (WebRTC policy). Tagging every select as 'number' made collect() run a
    // string value through clampNumber, so the enum was written back as NaN.
    select.dataset.kind = item.enum ? 'enum' : 'number';
    item.select.forEach(function (pair) {
      const opt = document.createElement('option');
      opt.value = pair[0];
      opt.textContent = pair[1];
      if (String(pair[0]) === String(value)) opt.selected = true;
      select.appendChild(opt);
    });
    control.appendChild(select);
  } else {
    const input = document.createElement('input');
    input.type = 'number';
    input.value = value;
    input.dataset.key = item.key;
    input.dataset.kind = 'number';
    input.id = controlId(item.key);
    // PROP-29: state the range this field really has, and write the clamped value
    // back on change instead of letting the engine clamp it silently on save.
    const bounds = numberBounds(item.key);
    if (bounds) {
      input.min = String(bounds.min);
      input.max = String(bounds.max);
      // A strength can be far below 1 (audio ships 1e-7), which the browser's
      // whole-number default step would mark invalid, so the step stays free and
      // min/max carry the range.
      input.step = 'any';
      input.addEventListener('change', function () { syncNumberField(input, item.key); });
      // IMP-70: `change` only fires on blur, so an out-of-range value sat in the
      // field - and in the overview and the dirty counter - for as long as the
      // user typed. The same clamp now also runs from a debounced `input` path:
      // late enough not to rewrite the field under the user's fingers, early
      // enough that the page never renders a value the engine would refuse.
      input.addEventListener('input', debounce(function () {
        syncNumberField(input, item.key);
      }, NUMBER_FIELD_SYNC_MS));
    }
    control.appendChild(input);
  }

  row.appendChild(control);
  return row;
}

function renderGroups(config) {
  Object.keys(GROUPS).forEach(function (groupId) {
    const host = $(groupId);
    if (!host) return;
    host.textContent = '';
    GROUPS[groupId].forEach(function (item) {
      host.appendChild(isControl(item) ? controlRow(item, config) : switchRow(item, config));
    });
  });
  // PROP-26: the rows are new, so the term that is still on screen has to be
  // applied to them before the user sees an unfiltered pane.
  reapplySettingsFilter();
}

// --- numeric clamp (GAP-17) begin ---
// Bounds for the free-form numeric inputs are the shared engine bounds exposed
// as globalThis.ssConfigNumericBounds by core/config.js (single source of truth,
// Architecture §4). A negative or absurd value used to be written straight into
// ssConfig, where it reached the hooks as NaN/garbage (e.g. a negative
// kdfIterations made seed derivation degrade to one pass).
//
// GAP-17: the table addresses a nested group with its dotted key
// ('geolocation.noiseLevel') while a control renders the flat name
// ('noiseLevel'), so the lookup missed and "no bounds" silently meant "no
// clamp" - the per-site geolocation override stored 5 while
// ssMergeOriginOverrides clamps to 1 at use, i.e. the UI reported success for a
// value that never applied. Resolve the flat name through ssFlatToNested first.
function boundsKeyFor(key: string): string {
  const table = globalThis.ssConfigNumericBounds || {};
  if (table[key]) return key;
  const nested = (globalThis.ssFlatToNested || {})[key];
  const dotted = Array.isArray(nested) ? nested.join('.') : '';
  return dotted && table[dotted] ? dotted : '';
}

function clampNumber(key: string, raw: unknown): number {
  let value = Number(raw);
  if (!isFinite(value)) {
    value = Number(DEFAULTS[key]);
    if (!isFinite(value)) value = 0;
  }
  // GAP-17: an unknown key used to mean "no bounds, no clamp", so a typo - or an
  // engine that never loaded - turned the guard off for that control. Without a
  // range the value is refused instead, which every caller reports as out of
  // range rather than storing an unchecked number.
  const boundsKey = boundsKeyFor(key);
  if (!boundsKey) return NaN;
  const bounds = globalThis.ssConfigNumericBounds[boundsKey];
  return Math.min(bounds[1], Math.max(bounds[0], value));
}

// PROP-29: the free-form number input was the one numeric control rendered with no
// min/max/step (the range branch and the hand-written noise override both carry
// them), so a typed 5 sat in the field while the save stored 1, and a cleared field
// stored 0 - audio noise off - with nothing on screen saying so. The attributes come
// from the same bounds table collect() clamps against, and the clamped value is
// written back once the field is left, so the number on screen is the number that
// gets stored.
// IMP-95: `min`/`max` were typed as strings while the bounds table holds numbers,
// so every caller had to cast. They are numbers now and the assignment to the DOM
// attribute converts at the one place that needs a string.
interface NumberBounds {
  min: number;
  max: number;
}

function numberBounds (key: string): NumberBounds | null {
  const boundsKey = boundsKeyFor(key);
  if (!boundsKey) return null;
  const bounds = globalThis.ssConfigNumericBounds[boundsKey];
  if (!Array.isArray(bounds) || bounds.length < 2) return null;
  return { min: Number(bounds[0]), max: Number(bounds[1]) };
}

// Write the value collect() would store back into the field. Returns that value, or
// NaN when the key has no bounds (collect() refuses it, so there is nothing to show).
function syncNumberField (input: HTMLInputElement | null, key: string): number {
  if (!input) return NaN;
  const clamped = clampNumber(key, input.value);
  if (!Number.isFinite(clamped)) return clamped;
  input.value = String(clamped);
  return clamped;
}

// IMP-70: how long a number field may disagree with the value collect() would store
// before the clamp is written back. Long enough that typing "0.0000001" is not
// rewritten mid-keystroke, short enough that the overview never paints a value the
// engine would refuse.
const NUMBER_FIELD_SYNC_MS = 400;

// --- debounce (IMP-70) begin ---
// Trailing-edge debounce. Used for the number fields, where the clamp must not run
// on every keystroke; the seed path never waits on a timer, so determinism is
// untouched (AGENTS.md §3).
function debounce (fn: () => void, wait: number): () => void {
  let timer: number | null = null;
  return function () {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      fn();
    }, wait) as unknown as number;
  };
}
// --- debounce (IMP-70) end ---
// --- numeric clamp (GAP-17) end ---

function collect(): Record<string, any> {
  const config: Record<string, any> = {};
  const nodes = document.querySelectorAll<OptionsElement>('[data-key]');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (el.dataset.kind === 'enum') {
      // P1-4: validate the selected value against the rendered <option> list so
      // a stale DOM (options removed but value lingering) cannot write an
      // invalid enum into ssConfig, where hooks would receive NaN/garbage.
      const select = el;
      let valid = false;
      for (let j = 0; j < select.options.length; j++) {
        if (select.options[j].value === select.value) { valid = true; break; }
      }
      config[el.dataset.key!] = valid ? select.value :
        (DEFAULTS && DEFAULTS[el.dataset.key!] !== undefined ? DEFAULTS[el.dataset.key!] : select.value);
    } else {
      config[el.dataset.key!] = el.dataset.kind === 'number' ? clampNumber(el.dataset.key!, el.value) : el.checked;
    }
  }
  return config;
}

// The canonical set of protection surfaces. The ordered list is published once
// by the schema (ssConfigSchema.surfaceKeys, core/config-schema.ts), which
// options.html loads before this controller, and the popup derives its chips
// from the same property - so neither page owns an order and a key added to one
// cannot be missing from the other.
// BUG-02: this list used to score the *legacy* enableCanvasNoise /
// enableWebGLMasking / enableAudioNoise keys. The Surfaces pane writes
// enableCanvasProtection / enableWebGlProtection / enableAudioProtection, and the
// legacy keys are true in ssFlatDefaults and rendered nowhere, so switching
// Canvas off never moved the Overview score while the popup - which scored the
// new names - dropped. Every key in the schema list is one the Surfaces pane
// actually renders, and scripts/tests/options.ts asserts that.
// IMPROVEMENTS-B6: the list stopped at 13 of the schema's 18 surfaces, so the
// Overview score ignored five surfaces the Surfaces pane renders. The list is
// not copied here any more; it is read from the schema.
const MODULE_KEYS: string[] = (globalThis.ssConfigSchema && globalThis.ssConfigSchema.surfaceKeys) || [];

// IMP-95: `switchKeys()` was a pass-through for MODULE_KEYS with one caller. The
// list is the one definition; call it directly.
function updateOverview(config: Record<string, any>): void {
  const keys = MODULE_KEYS;
  let on = 0;
  keys.forEach(function (k) { if (config[k] !== false) on++; });
  const pct = Math.round((on / keys.length) * 100);
  const ring = $('overviewRing');
  if (ring) ring.setAttribute('stroke-dashoffset', String((globalThis.ssRingCircumference || 251.3) * (1 - pct / 100)));
  if ($('overviewScore')) {
    // UI-14: the ring score read as a bare "85". The SVG is decorative, so the
    // number is what a screen reader meets - give it the unit.
    $('overviewScore').textContent = String(pct);
    $('overviewScore').setAttribute('aria-label', pct + ' percent of surfaces on');
  }
  if ($('statSurfaces')) $('statSurfaces').textContent = String(on);
  if ($('overviewStatus')) $('overviewStatus').textContent = on === keys.length ? 'Full coverage' : on + ' of ' + keys.length + ' surfaces on';
}

// --- rotation status copy (P-1) begin ---
// Round 6 (IMP-23): the identity card is where the interval is chosen, and it
// said nothing about when the schedule would fire - the only live countdown was
// in the toolbar popup. Pure, so the gate can execute it.
// BUG-39: the card renders the worker's GET_ROTATION_STATUS answer, the same
// source the popup uses, instead of re-deriving a schedule from global config.
// That answer already names the schedule that is really armed - a per-origin
// schedule with global rotation off, a startup rotation, or a global interval -
// and it counts an unanchored schedule from now exactly like the checker does.
// `status === null` is an honest unavailable state, never "off".
function rotationIntervalLabel(hours: number): string {
  // formatHours() is the page's one schedule formatter. The fallback keeps this
  // marked block executable on its own (the unit suite slices it out), and only
  // runs where the page-wide formatter is not in scope.
  if (typeof formatHours === 'function') return formatHours(hours);
  if (hours < 1) return 'Every ' + Math.round(hours * 60) + ' minutes';
  if (hours === 1) return 'Every hour';
  if (hours < 24) return 'Every ' + hours + ' hours';
  if (hours === 24) return 'Every day';
  if (hours % 24 === 0) return 'Every ' + (hours / 24) + ' days';
  return 'Every ' + hours + ' hours';
}

function describeNextRotation(status: Record<string, any> | null, now?: number, error?: string): string {
  const reference = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  if (!status || typeof status !== 'object') {
    return error ? 'Schedule unavailable - ' + error : 'Schedule unavailable - could not read the rotation schedule';
  }
  if (status.enabled !== true) return 'Automatic rotation is off';
  if (status.source === 'startup') return 'Automatic rotation runs on every browser start';
  const hours = Math.max(0.5, Number(status.intervalHours) || 24);
  const intervalMs = hours * 3600000;
  const head = status.source === 'per-origin' ? rotationIntervalLabel(hours) + ' per site' : rotationIntervalLabel(hours);
  const lastMs = status.lastRotation ? Date.parse(status.lastRotation) : NaN;
  const lastPart = Number.isFinite(lastMs) ? 'Last rotated ' + new Date(lastMs).toLocaleString() + ' - ' : '';
  const parsedNext = status.nextRotation ? Date.parse(status.nextRotation) : NaN;
  // A missing timestamp is not "never": the worker anchors it on its next tick
  // and the origin is due one full interval later, so count from now.
  const dueAt = Number.isFinite(parsedNext) ? parsedNext : reference + intervalMs;
  const remaining = dueAt - reference;
  if (remaining <= 0) return head + ' - ' + lastPart + 'next rotation is due';
  const mins = Math.max(1, Math.round(remaining / 60000));
  const label = mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + 'm';
  return head + ' - ' + lastPart + 'next in ' + label + ' (' + new Date(dueAt).toLocaleString() + ')';
}
// --- rotation status copy (P-1) end ---

let rotationStatusData: Record<string, any> | null = null;
let rotationStatusError = '';
let optionsRotationTimer: number | null = null;

function renderRotationStatus(): void {
  const el = $('nextRotation');
  if (el) el.textContent = describeNextRotation(rotationStatusData, Date.now(), rotationStatusError);
}

async function refreshRotationStatus(): Promise<void> {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_ROTATION_STATUS' });
    if (response && response.success && response.status) {
      rotationStatusData = response.status;
      rotationStatusError = '';
    } else {
      rotationStatusData = null;
      rotationStatusError = (response && (response.error || response.code)) || 'the background worker did not answer';
    }
  } catch (e) {
    rotationStatusData = null;
    rotationStatusError = ((e as any) && (e as any).message) || 'the background worker did not answer';
  }
  renderRotationStatus();
}

function startRotationTicker(): void {
  if (optionsRotationTimer !== null) return;
  optionsRotationTimer = setInterval(function () {
    renderRotationStatus();
    if (document.visibilityState !== 'hidden') refreshRotationStatus();
  }, 30000) as unknown as number;
  window.addEventListener('unload', function () {
    if (optionsRotationTimer !== null) clearInterval(optionsRotationTimer);
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refreshRotationStatus();
  });
}

async function refreshStats(): Promise<void> {
  const data = await get(['ss_stats', 'ss_site_settings', 'ss_rotation_info']);
  // BUG-44: a failed read used to fall through to `{}` and overwrite real
  // counters with zeros. Leave what is on screen alone and say nothing about
  // numbers this read never saw.
  if (lastReadError) return;
  const stats = data.ss_stats || {};
  // IMP-4: same shared list the popup uses, so both UIs report one total.
  const total = typeof globalThis.ssSumStats === 'function' ? globalThis.ssSumStats(stats) : 0;
  // Round 6 (Q): `ss_site_settings` only holds paused or overridden origins
  // (absence means protection is on), so counting its keys reported the number
  // of *paused* sites under a "Sites shaped" label - 0 on a fresh install, and
  // a different total from the About pane on the same page.
  const sites = Number(stats.sitesProtected) || 0;
  // UI-13: the same counters the popup abbreviates (1.2M) are printed in full
  // here, so one number read differently in two halves of the product.
  if ($('statSites')) $('statSites').textContent = formatCount(sites);
  if ($('statSignals')) $('statSignals').textContent = formatCount(total);
  // Feature 5.9: the About pane shows the same local counters the popup
  // aggregates. Rendering them from ss_stats keeps one source of truth, and
  // nothing here is uploaded - these are read-only numbers on this machine.
  if ($('aboutSites')) $('aboutSites').textContent = formatCount(stats.sitesProtected || 0);
  if ($('aboutSignals')) $('aboutSignals').textContent = formatCount(total);
  if ($('aboutRotations')) $('aboutRotations').textContent = formatCount((data.ss_rotation_info || {}).rotationCount || 0);
}

// Diagnostics (P2): the hook installers report failures to the service worker,
// which stores them in storage.session and raises the toolbar badge. This pane
// is the readable half - it tells the user *which* load degraded instead of
// leaving a red dot with no explanation.
function diagnosticRow(label: string, value: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'row';
  row.appendChild(rowTextNode(label, value));
  return row;
}

// --- hook health wording (GAP-83) begin ---
// GAP-83: a record with no installers at all is "no page has reported yet", not
// "All installers succeeded". The old branch read `total` and then ignored it,
// so on a fresh install the card announced success directly above the "Installed
// surfaces: None recorded yet" line that contradicted it. Pure, so the gate can
// execute it instead of matching the string.
function diagnosticLoadLabel (diagnostics: Record<string, any> | null): string {
  const failed = Number(diagnostics && diagnostics.failedInstallers) || 0;
  const total = Number(diagnostics && diagnostics.totalInstallers) || 0;
  if (total === 0) return 'No page has reported yet';
  if (failed > 0) return failed + ' of ' + total + ' installers failed';
  return 'All ' + total + ' installers succeeded';
}
// --- hook health wording (GAP-83) end ---

async function renderDiagnostics() {
  const host = $('diagnosticsBody');
  if (!host) return;
  // PROP-27: the "Clear diagnostics" button lives inside this host and rebuilds
  // it, so the same capture/restore the site panes use applies here.
  const focusKey = paneFocusKey('diagnosticsBody');
  host.textContent = '';
  const renderToken = beginPaneRender('diagnosticsBody');
  // GAP-97: the very first load of an origin races the ISOLATED bootstrap that
  // derives the seed and installs the MAIN-world hooks, so a page that samples
  // in its first frame reads native values. That window is real (measured at
  // ~30 ms) and the card used to imply it did not exist by listing only hook
  // state. State it plainly, before any per-load record, so it is never mistaken
  // for a green tick.
  host.appendChild(diagnosticRow('First visit', 'An origin\'s first load exposes native values for ~30 ms before the hooks install'));
  let diagnostics: any = null;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_DIAGNOSTICS' });
    if (res && res.success) diagnostics = res.diagnostics;
  } catch (_) { /* service worker may be restarting */ }
  // IMP-66: the newest render for this host owns it; an older one that was still
  // waiting on the worker must not append a second copy of every row.
  if (!isPaneRenderCurrent('diagnosticsBody', renderToken)) return;
  if (!diagnostics) {
    host.appendChild(diagnosticRow('Status', 'Unavailable - reload the extension and try again.'));
    return;
  }
  // F02: the diagnostics card is what a bug report is written from, so it must
  // say whether a rotation is actually armed instead of leaving the reader to
  // infer it from the schedule controls.
  try {
    const rotationReply = await chrome.runtime.sendMessage({ type: 'GET_ROTATION_STATUS' });
    if (!isPaneRenderCurrent('diagnosticsBody', renderToken)) return;
    const rotationStatus = rotationReply && rotationReply.success ? rotationReply.status : null;
    if (rotationStatus && typeof rotationStatus === 'object') {
      const source = typeof rotationStatus.source === 'string' ? rotationStatus.source : 'none';
      const next = rotationStatus.nextRotation ? new Date(rotationStatus.nextRotation).toLocaleString() : 'not scheduled';
      host.appendChild(diagnosticRow('Rotation schedule',
        (rotationStatus.enabled === true ? source + ', next ' + next : 'off') +
        (rotationStatus.rotateOnStartup === true ? ' (also on startup)' : '')));
      host.appendChild(diagnosticRow('Rotation alarm', rotationStatus.alarmArmed === true ? 'armed' : 'not armed'));
      const origins = Array.isArray(rotationStatus.origins) ? rotationStatus.origins : [];
      if (origins.length > 0) {
        const labels = origins.map(function (row) {
          if (!row || typeof row !== 'object') return '';
          const state = row.paused ? 'paused' : (row.eligible ? 'active' : 'ineligible');
          return String(row.origin) + ' (' + state + (row.nextRotation ? ', next ' + row.nextRotation : '') + ')';
        }).filter(Boolean);
        if (labels.length > 0) host.appendChild(diagnosticRow('Per-origin schedules', labels.join('; ')));
      }
    }
  } catch (_) { /* worker restarting: the rest of the card still renders */ }
  // F06: list tabs whose last ISOLATED report was a failure, with the origin
  // already reduced to a safe string by the worker.
  try {
    const healthReply = await chrome.runtime.sendMessage({ type: 'GET_TAB_HEALTH' });
    if (!isPaneRenderCurrent('diagnosticsBody', renderToken)) return;
    const tabHealth = healthReply && healthReply.success && healthReply.tabs &&
      typeof healthReply.tabs === 'object' ? healthReply.tabs : {};
    Object.keys(tabHealth).forEach(function (tabId) {
      const row = tabHealth[tabId];
      if (!row || row.status === 'protected') return;
      const reason = row.reason ? ' (' + row.reason + ')' : '';
      host.appendChild(diagnosticRow('Tab ' + tabId + ' protection',
        (row.origin || 'unknown origin') + ' - not protected' + reason));
    });
  } catch (_) { /* worker restarting: the rest of the card still renders */ }
  host.appendChild(diagnosticRow('Last load', diagnosticLoadLabel(diagnostics)));
  if (diagnostics.lastFailureAt) {
    host.appendChild(diagnosticRow('Last failure', new Date(diagnostics.lastFailureAt).toLocaleString()));
  }
  if (diagnostics.lastFailureOrigin) {
    host.appendChild(diagnosticRow('Last failure origin', diagnostics.lastFailureOrigin));
  }

  // GAP-25: a surface can be skipped because its toggle is off or because a
  // feature test in the page realm failed, and a "N of M installers succeeded"
  // count cannot say which one - a page missing WebGL looked exactly like a page
  // that installed everything. The worker stores the ids that did install, so
  // the pane lists them; an engine that recorded no list yet says so instead of
  // implying full coverage.
  const installed = Array.isArray(diagnostics.installedSurfaces)
    ? diagnostics.installedSurfaces : [];
  const installedCount = Number(diagnostics.installedSurfaceCount);
  if (installed.length > 0) {
    const lead = Number.isFinite(installedCount) && installedCount > 0
      ? installedCount + ' installed: ' : '';
    host.appendChild(diagnosticRow('Installed surfaces', lead + installed.join(', ')));
  } else if (Number.isFinite(installedCount) && installedCount > 0) {
    host.appendChild(diagnosticRow('Installed surfaces', installedCount + ' installed'));
  } else {
    host.appendChild(diagnosticRow('Installed surfaces', 'None recorded yet'));
  }

  // GAP-56: `failedInstallers` was a bare count, so a page whose fonts hook threw
  // and a page that lost WebGL read identically. content_main.js now sends the
  // labels from ssHookFailures and the worker stores them with the same frame
  // rule as the installed list, so the pane can name the broken surface.
  const failedSurfaces = Array.isArray(diagnostics.failedSurfaces)
    ? diagnostics.failedSurfaces : [];
  if (failedSurfaces.length > 0) {
    const failedSurfaceCount = Number(diagnostics.failedSurfaceCount);
    const lead = Number.isFinite(failedSurfaceCount) && failedSurfaceCount > 0
      ? failedSurfaceCount + ' failed: ' : '';
    host.appendChild(diagnosticRow('Failed surfaces', lead + failedSurfaces.join(', ')));
  }

  // IMP-2: core/config.js records the keys ssValidateConfig() rejected. Those
  // were written to the same storage key this pane reads but were never shown,
  // so the card said "All installers succeeded" while a config problem was
  // silently active.
  const rejected = Array.isArray(diagnostics.invalidConfigKeys) ? diagnostics.invalidConfigKeys : [];
  if (rejected.length > 0) {
    const shown = rejected.slice(0, 10).join(', ');
    const more = rejected.length - 10;
    host.appendChild(diagnosticRow('Rejected settings', shown + (more > 0 ? ' (+' + more + ' more)' : '')));
    if (diagnostics.invalidConfigAt) {
      host.appendChild(diagnosticRow('Rejected at', new Date(diagnostics.invalidConfigAt).toLocaleString()));
    }
  }

  // R3-10: core/config.js records that a document could not read the stored
  // ssConfig and ran every hook against the schema defaults. GAP-36 sent that as
  // a prose sentinel inside `invalidConfigKeys`, which the worker's tab profile
  // filters down to camelCase config keys - so on a normal web page the row
  // above never appeared at all. The failure has its own field and its own row
  // now; it is the difference between "your settings are active" and "this page
  // ignored them".
  if (diagnostics.configReadFailed === true) {
    host.appendChild(diagnosticRow('Config read failed',
      'A page could not read the stored settings and ran on the schema defaults'));
    if (diagnostics.invalidConfigAt) {
      host.appendChild(diagnosticRow('Config read failed at', new Date(diagnostics.invalidConfigAt).toLocaleString()));
    }
  }

  // SHAPE-17: three failure channels were written to ss_diagnostics (by the
  // worker and by core/config.js) and never rendered, so a page whose bootstrap
  // failed said only "1 of 2 installers failed" - the reason that distinguishes
  // salt-scope-unresolved from crypto-unavailable was invisible - a router
  // throwing repeatedly looked healthy, and an unparseable pausedUntil that was
  // discarded left no trace.
  if (diagnostics.bootstrapFailureReason) {
    host.appendChild(diagnosticRow('Bootstrap failure', diagnostics.bootstrapFailureReason));
    if (diagnostics.bootstrapFailureAt) {
      host.appendChild(diagnosticRow('Bootstrap failure at', new Date(diagnostics.bootstrapFailureAt).toLocaleString()));
    }
  }
  if (diagnostics.lastWorkerError) {
    host.appendChild(diagnosticRow('Last worker error', diagnostics.lastWorkerError));
    if (diagnostics.lastWorkerErrorAt) {
      host.appendChild(diagnosticRow('Last worker error at', new Date(diagnostics.lastWorkerErrorAt).toLocaleString()));
    }
  }
  if (diagnostics.corruptPauseUntil) {
    host.appendChild(diagnosticRow('Unreadable pause cleared', diagnostics.corruptPauseUntil));
    if (diagnostics.corruptPauseAt) {
      host.appendChild(diagnosticRow('Unreadable pause cleared at', new Date(diagnostics.corruptPauseAt).toLocaleString()));
    }
  }
  // PROP-22: the two corruption channels that matter most were recorded by the
  // worker and core/salts.js and rendered nowhere - a corrupt install salt changes
  // every site's fingerprint at once, and a replaced ss_site_settings map reads as
  // "protection active everywhere" everywhere else on this page. Both arrive as the
  // sanitised label the recorder kept, so the rows reuse the plain corruption row
  // and stay defensive: a record written by an older worker simply has no field.
  if (diagnostics.corruptSalt) {
    host.appendChild(diagnosticRow('Corrupt install salt', String(diagnostics.corruptSalt)));
    if (diagnostics.corruptSaltAt) {
      host.appendChild(diagnosticRow('Corrupt install salt at', new Date(diagnostics.corruptSaltAt).toLocaleString()));
    }
  }
  if (diagnostics.corruptSiteSettings) {
    host.appendChild(diagnosticRow('Corrupt site settings', String(diagnostics.corruptSiteSettings)));
    if (diagnostics.corruptSiteSettingsAt) {
      host.appendChild(diagnosticRow('Corrupt site settings at', new Date(diagnostics.corruptSiteSettingsAt).toLocaleString()));
    }
  }
  // BUG-44: the entry half of the same channel was recorded by the worker and
  // documented in the storage contract but never rendered. A map can be valid
  // while one origin held a string, and that row is the only place the replaced
  // entry becomes visible.
  if (diagnostics.corruptSiteEntry) {
    host.appendChild(diagnosticRow('Corrupt site entry', String(diagnostics.corruptSiteEntry)));
    if (diagnostics.corruptSiteEntryAt) {
      host.appendChild(diagnosticRow('Corrupt site entry at', new Date(diagnostics.corruptSiteEntryAt).toLocaleString()));
    }
  }
  // IMPROVEMENTS-C2: an unparseable `ss_rotation_info.lastRotation` used to stop
  // rotation for the profile with nothing on screen to explain it.
  if (diagnostics.corruptRotationInfo) {
    host.appendChild(diagnosticRow('Corrupt rotation timestamp', String(diagnostics.corruptRotationInfo)));
    if (diagnostics.corruptRotationAt) {
      host.appendChild(diagnosticRow('Corrupt rotation timestamp at', new Date(diagnostics.corruptRotationAt).toLocaleString()));
    }
  }

  const clearBtn = document.createElement('button');
  clearBtn.className = 'btn ghost';
  clearBtn.type = 'button';
  clearBtn.textContent = 'Clear diagnostics';
  clearBtn.dataset.focusKey = 'diagnostics:clear';
  clearBtn.addEventListener('click', async function () {
    // UI-16: the removal used to resolve before the callback ran and the toast
    // claimed success unconditionally, so a refused clear still read as done.
    //
    // IMPROVEMENTS-L3: the clear is a MESSAGE now, not a direct
    // `storage.session.remove`. AGENTS.md section 6 and README name
    // background/service-worker.ts as the sole writer of `ss_diagnostics`, and a
    // second writer also raced an in-flight merge from a page that was reporting
    // a failure at that moment.
    let cleared = false;
    try {
      cleared = await new Promise<boolean>(function (resolve) {
        chrome.runtime.sendMessage({ type: 'CLEAR_DIAGNOSTICS' }, function (reply) {
          const message = chrome.runtime.lastError
            ? String(chrome.runtime.lastError.message || '')
            : (reply && reply.success === false ? 'diagnostics-write-failed' : '');
          if (message) lastStorageError = message;
          resolve(message === '');
        });
      });
    } catch (e) {
      lastStorageError = ((e as any) && (e as any).message) || String(e);
      cleared = false;
    }
    if (!cleared) {
      storageFailureToast('Clearing diagnostics');
      return;
    }
    toast('Diagnostics cleared');
    renderDiagnostics();
  });
  host.appendChild(clearBtn);
  restorePaneFocus('diagnosticsBody', focusKey);
}

// Feature 7.3 (self-test surface): ask a real page to sample every surface.
// The tab answers with one digest per surface plus a warning for every surface
// it could not reach, so a tab without WebGL or Web Audio no longer reports a
// healthy-looking composite hash that proved nothing.
// R3-18: `active` + `currentWindow` always answers the Options page itself,
// because the control room IS the active tab of its own window - and it is a
// chrome-extension:// document. The old fallback only ran when that query came
// back EMPTY, which it never does, so "Run self-test" printed "No http(s) tab is
// open" on a machine full of websites and never reached the sampler at all. Ask
// the browser for the candidate set instead, and prefer the active tab among the
// pages that can actually be sampled.
async function queryHttpTabs(): Promise<chrome.tabs.Tab[]> {
  try {
    return await new Promise<chrome.tabs.Tab[]>(function (resolve) {
      chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }, function (list) { resolve(list || []); });
    });
  } catch (_) {
    return [];
  }
}

function preferredHttpTab(tabs: chrome.tabs.Tab[]): chrome.tabs.Tab | null {
  const candidates = (tabs || []).filter(function (t) {
    return t && t.id != null && /^https?:/i.test(t.url || '');
  });
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i].active) return candidates[i];
  }
  return candidates[0] || null;
}

// --- self-test page check (FEAT-03) begin ---
// FEAT-03: every digest the self-test card printed came from the ISOLATED world,
// so a MAIN world that never installed - the world the page actually reads - was
// indistinguishable from a healthy one: the composite looked fine because the
// ISOLATED samplers all answered. content/test_fingerprint.js now samples a few
// cheap surfaces in the MAIN world over the private IMP-16 port and reports, per
// surface, whether the page-visible value equals the self-test's own digest
// (`report.mainWorld`), plus the ids whose installer is MAIN-world only
// (`report.mainWorldOnly`). This card is the readable half of that record.
//
// Copy is deliberately explicit rather than colour-coded: a `mismatch` must not
// read as a success anywhere it is quoted, so the verdict word itself carries the
// meaning and `unavailable` says the world was never asked instead of implying it
// agreed.
const SELF_TEST_SURFACE_LABELS: Record<string, string> = {
  canvas: 'Canvas', webgl: 'WebGL', audio: 'Audio', navigator: 'Navigator',
  screen: 'Screen', timezone: 'Timezone', fonts: 'Fonts', webrtc: 'WebRTC',
  sensors: 'Sensors', touch: 'Touch', useragent: 'User agent', media: 'Media',
  geolocation: 'Geolocation', detection: 'Detection', webgpu: 'WebGPU',
  keyboard: 'Keyboard', viewport: 'Viewport'
};

const MAIN_WORLD_VERDICT_COPY: Record<string, string> = {
  match: 'Page check: matches the self-test',
  mismatch: 'Page check: MISMATCH - the page reads a value the self-test does not produce',
  unavailable: 'Page check: unavailable - the page world did not answer, so this surface is unchecked'
};

// One id per element so the suite can prove every id is rendered, not merely
// present in a joined string. `textContent` only (AGENTS.md section 5): an id or
// verdict from a report is data, never markup.
function mainWorldVerdictRows(report: Record<string, any> | null): HTMLElement[] {
  const source = report || {};
  const verdicts = source.mainWorld && typeof source.mainWorld === 'object' && !Array.isArray(source.mainWorld)
    ? source.mainWorld
    : {};
  const ids = Object.keys(verdicts);
  const rows: HTMLElement[] = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const verdict = String(verdicts[id] || 'unavailable');
    rows.push(diagnosticRow(SELF_TEST_SURFACE_LABELS[id] || id, MAIN_WORLD_VERDICT_COPY[verdict] || MAIN_WORLD_VERDICT_COPY.unavailable));
  }
  // IMP-85 / FEAT-03: the ids whose installer is MAIN-world only. They were
  // collected by the report and then dropped by this card, so the reader could
  // not tell which surfaces the page sees at all.
  const mainWorldOnly = Array.isArray(source.mainWorldOnly) ? source.mainWorldOnly : [];
  const unsampled = mainWorldOnly.filter(function (id) { return !Object.prototype.hasOwnProperty.call(verdicts, id); });
  if (unsampled.length > 0) {
    rows.push(diagnosticRow('Main-world only', unsampled.join(', ')
      + ' - sampled only in the page world, so this list is the digest half of those surfaces'));
  }
  return rows;
}
// --- self-test page check (FEAT-03) end ---

async function renderSelfTest(): Promise<void> {
  const host = $('selfTestBody');
  if (!host) return;
  host.textContent = '';
  host.appendChild(diagnosticRow('Status', 'Running...'));

  const tab = preferredHttpTab(await queryHttpTabs());

  host.textContent = '';
  if (!tab) {
    // FEAT-01: say why nothing ran. Chrome refuses to inject a content script into
    // chrome:// and chrome-extension:// pages, and a missing answer used to look
    // like a broken extension rather than a page the harness cannot reach.
    host.appendChild(diagnosticRow('Status', 'No http(s) tab is open - load a site and run the test again.'));
    host.appendChild(diagnosticRow('Why', 'Chrome blocks content scripts on chrome:// and chrome-extension:// pages, so the sampler needs a website tab.'));
    host.appendChild(diagnosticRow('Meanwhile', 'The real values below were sampled on this machine and need no page.'));
    return;
  }
  if (tab.id == null) {
    host.appendChild(diagnosticRow('Status', 'Not installed on this tab - reload it and run the test again.'));
    return;
  }

  // IMP-52: the sampler is no longer a content script (it built canvases and
  // AudioContexts at document_start in every frame), so it is injected here,
  // on the one user action that needs it. `scripting` + host access are already
  // granted, and executeScript needs no web_accessible_resources entry.
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/test_fingerprint.js']
    });
  } catch (_) { /* the tab refuses injection - the status below says so */ }

  let response: any = null;
  try {
    response = await chrome.tabs.sendMessage(tab.id, { type: 'SS_RUN_SELF_TEST' });
  } catch (_) { /* no content script answered */ }

  host.textContent = '';
  if (!response || !response.success) {
    host.appendChild(diagnosticRow('Target', tab.url || 'unknown'));
    host.appendChild(diagnosticRow('Status', 'Not installed on this tab - reload it and run the test again.'));
    if (response && response.error) host.appendChild(diagnosticRow('Reason', response.error));
    return;
  }

  // FEAT-01: a paused origin answers with its real values by design, which would
  // otherwise read as "the extension is broken" on the one card meant to prove
  // it works. Ask the shared predicate, exactly like the popup and the Sites pane.
  let tabPaused = false;
  try {
    const origin = new URL(tab.url as string).origin;
    const store = (await get(['ss_site_settings'])).ss_site_settings || {};
    tabPaused = !globalThis.ssOriginEnabled(store[origin]);
  } catch (_) { /* unparseable url - treat as protected */ }

  const report = response.report || {};
  const parts = report.parts || {};
  const labels = SELF_TEST_SURFACE_LABELS;
  Object.keys(labels).forEach(function (key) {
    if (parts[key]) host.appendChild(diagnosticRow(labels[key], parts[key]));
  });
  const compositeRow = diagnosticRow('Composite', report.composite || 'unavailable');
  host.appendChild(compositeRow);
  // FEAT-03: the page-visible verdict, above the target/paused notes so a
  // mismatch is read as part of "what this page sees" rather than as an aside.
  // A report from an older payload - or one whose MAIN world never answered -
  // has no `mainWorld`, which says so instead of rendering nothing.
  const verdicts = report.mainWorld && typeof report.mainWorld === 'object' && !Array.isArray(report.mainWorld)
    ? report.mainWorld
    : null;
  const verdictRows = mainWorldVerdictRows(report);
  if (!verdicts || Object.keys(verdicts).length === 0) {
    host.appendChild(diagnosticRow('Page check', 'Unavailable - the page world did not answer, so these digests are the self-test only'));
    // An older payload has no `mainWorld` at all; the MAIN-only list is still
    // worth showing, so it is emitted on this branch too rather than dropped.
    verdictRows.forEach(function (row) { host.appendChild(row); });
  } else {
    let matched = 0;
    let mismatched = 0;
    let unavailable = 0;
    Object.keys(verdicts).forEach(function (id) {
      if (verdicts[id] === 'match') matched++;
      else if (verdicts[id] === 'mismatch') mismatched++;
      else unavailable++;
    });
    host.appendChild(diagnosticRow('Page check summary', matched + ' match, ' + mismatched + ' mismatch, ' + unavailable + ' unavailable'));
    verdictRows.forEach(function (row) { host.appendChild(row); });
  }
  host.appendChild(diagnosticRow('Target', tab.url || 'unknown'));
  if (tabPaused) {
    host.appendChild(diagnosticRow('Note', 'Protection is paused on this tab, so these digests are the real ones. Resume it in Sites to see the difference.'));
  }
  host.appendChild(diagnosticRow('How to read this', 'Each digest describes what that origin sees. Compare it with the real values above: a surface that differs from this machine was reshaped by ShapeShift, and one that matches was left alone.'));

  // IMP-7: add a "Copy fingerprint hash" button after the composite digest so
  // a user can paste it into a threat-intel query or bug report. Uses
  // navigator.clipboard.writeText; falls back to execCommand('copy') when the
  // Permissions Policy blocks the async clipboard API.
  const compositeValue = report.composite || '';
  if (compositeValue) {
    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn ghost';
    copyBtn.textContent = 'Copy hash';
    copyBtn.addEventListener('click', async function () {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(compositeValue);
        } else {
          const ta = document.createElement('textarea');
          ta.value = compositeValue;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        copyBtn.textContent = 'Copied!';
        setTimeout(function () { copyBtn.textContent = 'Copy hash'; }, 2000);
      } catch (_) {
        copyBtn.textContent = 'Denied';
        setTimeout(function () { copyBtn.textContent = 'Copy hash'; }, 2000);
      }
    });
    host.appendChild(copyBtn);
  }

  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  if (warnings.length) {
    warnings.forEach(function (w) { host.appendChild(diagnosticRow('Not available', w)); });
  } else {
    host.appendChild(diagnosticRow('Warnings', 'None - every surface answered'));
  }
}

// Feature 5.1: import / export. Only ssConfig travels; the salt lives in
// chrome.storage.local and is deliberately never written to the file, so a
// shared profile cannot clone the identity of the machine that exported it.
// Per-origin site settings (persona, rotation hours, noise overrides) travel
// too so they survive a backup/restore cycle.

// --- export payload (GAP-51) begin ---
// GAP-51: `config: stored.ssConfig || {}` copied the RAW stored object, which is
// `{}` on a fresh install and only ever holds the keys the user happened to
// touch - so the page's own importer rejected its own export ("this file has no
// settings in it") and a backup restored nothing. The exported config is the
// EFFECTIVE one: the schema defaults merged under the stored values, i.e. what
// the hooks actually run with. buildExportPayload() is pure so the round trip can
// be proved outside the browser.
//
// BUG-26: the same rule now owns the diagnostics export too. It used to set
// `config: validated.valid`, and ssValidateConfig only ever returns the keys that
// were present in the stored object - so a diagnostics file from a fresh or
// partial install shipped `config:{}` (or one key) under a comment claiming the
// opposite, and re-importing it was rejected as "no settings to import". One
// helper builds the effective config for both exports, so the two files cannot
// describe two different machines.
function effectiveStoredConfig(storedRaw: unknown): Record<string, any> {
  const raw: Record<string, any> =
    storedRaw && typeof storedRaw === 'object' && !Array.isArray(storedRaw) ? storedRaw : {};
  const flatStored = typeof globalThis.ssFlattenConfig === 'function'
    ? globalThis.ssFlattenConfig(raw)
    : raw;
  // The schema defaults under the stored values: what the hooks actually run with.
  return Object.assign({}, DEFAULTS, flatStored);
}

function buildExportPayload(stored: any, version: unknown, now?: string) {
  const source = stored && typeof stored === 'object' ? stored : {};
  const config = effectiveStoredConfig(source.ssConfig);
  // BUG-41: export the valid map, never a primitive or character-spread copy.
  const siteSettings = validSiteSettings(source.ss_site_settings);
  return {
    app: 'ShapeShift',
    kind: 'ssConfig',
    // BUG-12: stamp the envelope with the schema version this file was written
    // under. Without it a future schema change is undetectable on import, and
    // the importer had no way to tell an envelope from a bare config object.
    schemaVersion: version,
    // The same stamp under the name the config object uses, so a reviewer
    // diffing an export against ssConfig sees one number, not two.
    ssConfigVersion: version,
    exportedAt: now || new Date().toISOString(),
    config: config,
    siteSettings: siteSettings
  };
}

// Returns { ok, error } so the click handler can report a failed READ instead of
// toasting "Configuration exported" for a file built out of a failed read.
async function exportConfigToFile(): Promise<{ ok: boolean; error?: string; payload?: unknown; configRead?: boolean }> {
  const stored = (await get(['ssConfig', 'ss_site_settings']));
  if (lastReadError) return { ok: false, error: lastReadError, configRead: true };
  const version = (globalThis.ssConfigSchema && globalThis.ssConfigSchema.version) || 1;
  const payload = buildExportPayload(stored, version);
  // IMP-95: this was the fourth copy of the create/click/remove/revoke sequence,
  // written out one line at a time while downloadJson() - added by PROP-25 for
  // exactly this - sat below it. One helper owns the sequence.
  downloadJson(payload, 'shapeshift-config.json');
  return { ok: true, payload: payload };
}
// --- export payload (GAP-51) end ---

// --- origin keys (IP-44) begin ---
// IP-44: an imported origin was kept as the literal string the file carried, so
// `https://example.com:443` became a SECOND row beside `https://example.com` -
// the same site with two entries, and a pause written against one spelling never
// matched the origin the page reports. Stored keys follow the rule
// `normalizeOrigin()` in background/service-worker.js applies before it accepts
// a delta (SS_UPDATE_SITE_SETTING): parse, http(s) only, bare origin (which is
// also where a default port is dropped). The two fields the user types an origin
// into (below) lower-case and accept a bare host, so they are a deliberately
// more forgiving front door, not a copy of this rule.
function normalizeOriginKey (value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch (_) {
    return '';
  }
}

// P8-1: sanitize imported per-origin site settings so a forged or hand-edited
// import file cannot push rotationHours, persona or noise overrides past the
// schema bounds that bootstrap.js clamps against. Unknown keys are dropped.
const SITE_PERSONA_MODES = ['auto', 'windows', 'mac', 'linux'];
const SITE_ROTATION_HOURS = [0.5, 8760];
const SITE_NOISE_LEVEL = [0, 1];
// FEAT-01: the timing-jitter bounds belong to the engine (core/config.js
// CONFIG_NUMERIC_BOUNDS, published as globalThis.ssConfigNumericBounds), so they
// are read from there rather than copied - a second literal here is exactly the
// drift the shared table exists to stop. An engine that never loaded falls back
// to the schema's range for the key.
function siteTimingJitterBounds (): number[] {
  const bounds = (globalThis.ssConfigNumericBounds || {}).timingJitter;
  return Array.isArray(bounds) && bounds.length >= 2 ? bounds : [0, 20];
}
function sanitizeSiteSettings(raw: any): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, any> = {};
  let count = 0;
  const MAX_ENTRIES = 1000;
  for (const rawOrigin in raw) {
    if (count >= MAX_ENTRIES) break;
    // IP-44: normalize the key, so a default port or a stray path cannot create
    // a second entry for a site that already has one.
    const origin = normalizeOriginKey(rawOrigin);
    if (!origin) continue;
    const entry = raw[rawOrigin];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const cleaned: Record<string, any> = {};
    if (typeof entry.enabled === 'boolean') cleaned.enabled = entry.enabled;
    if (typeof entry.reason === 'string') cleaned.reason = entry.reason.slice(0, 200);
    // FEAT-1: a timed pause travels with a config backup. Keep only a valid
    // ISO timestamp, normalized, so a hand-edited import cannot create a pause
    // that never expires or one carrying a garbage label.
    if (typeof entry.pausedUntil === 'string' && entry.pausedUntil.length <= 40) {
      const pausedUntilMs = Date.parse(entry.pausedUntil);
      if (Number.isFinite(pausedUntilMs)) cleaned.pausedUntil = new Date(pausedUntilMs).toISOString();
    }
    if (typeof entry.rotationHours === 'number' && Number.isFinite(entry.rotationHours)) {
      cleaned.rotationHours = Math.min(SITE_ROTATION_HOURS[1], Math.max(SITE_ROTATION_HOURS[0], entry.rotationHours));
    }
    // R3-14: `lastRotation` is part of the documented `ss_site_settings` shape
    // (AGENTS.md section 6, README) and the worker's delta path accepts it, but
    // the sanitizer dropped it while the exporter copied entries verbatim - so a
    // restored profile silently restarted every per-origin schedule (and, before
    // R3-12, killed it outright). It travels with the same ISO validation
    // `pausedUntil` gets above.
    if (typeof entry.lastRotation === 'string' && entry.lastRotation.length <= 40) {
      const lastRotationMs = Date.parse(entry.lastRotation);
      if (Number.isFinite(lastRotationMs)) cleaned.lastRotation = new Date(lastRotationMs).toISOString();
    }
    // An anchor without a schedule is inert state the worker skips (it needs
    // `rotationHours`); never import one.
    if (cleaned.lastRotation && typeof cleaned.rotationHours !== 'number') delete cleaned.lastRotation;
    if (typeof entry.persona === 'string' && SITE_PERSONA_MODES.indexOf(entry.persona) !== -1) {
      cleaned.persona = entry.persona;
    }
    if (entry.noiseOverrides && typeof entry.noiseOverrides === 'object' && !Array.isArray(entry.noiseOverrides)) {
      const geo: Record<string, any> = {};
      const n = entry.noiseOverrides.geolocation;
      if (n && typeof n === 'object' && !Array.isArray(n)) {
        if (typeof n.noiseLevel === 'number' && Number.isFinite(n.noiseLevel)) {
          geo.noiseLevel = Math.min(SITE_NOISE_LEVEL[1], Math.max(SITE_NOISE_LEVEL[0], n.noiseLevel));
        }
      }
      const overrides: Record<string, any> = {};
      if (Object.keys(geo).length > 0) overrides.geolocation = geo;
      // FEAT-01: `noiseOverrides.timingJitter` is a documented key the engine
      // reads (core/config.js merges it into the effective config; core/timing.js
      // clamps it to 0-20 again), so a backup has to be able to carry it. It was
      // dropped here while the exporter copied it verbatim - so a restored profile
      // silently lost the one override the UI could not re-enter. Zero is the
      // schema default and means "no jitter", so it is not carried: an override
      // that changes nothing is exactly the inert entry the rest of this sanitizer
      // refuses to install.
      const jitter = entry.noiseOverrides.timingJitter;
      if (typeof jitter === 'number' && Number.isFinite(jitter) && jitter > 0) {
        const bounds = siteTimingJitterBounds();
        overrides.timingJitter = Math.min(bounds[1], Math.max(bounds[0], jitter));
      }
      if (Object.keys(overrides).length > 0) cleaned.noiseOverrides = overrides;
    }
    out[origin] = cleaned;
    count++;
  }
  return out;
}
// --- origin keys (IP-44) end ---

// --- import envelope (BUG-12) begin ---
// BUG-12: `const incoming = parsed.config ? parsed.config : parsed` treated a
// fresh-install export (which carries `config: {}`) as a bare config object -
// `{}` is falsy - so the whole envelope became the "config", every envelope key
// was dropped by validation, and an empty ssConfig was written. Every setting on
// the machine reset while the toast said the import succeeded.
//
// The envelope is now required, and an export with nothing in it is rejected.
const IMPORT_KINDS = ['ssConfig', 'profile', 'ssDiagnostics'];

function parseImportEnvelope(parsed: any) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('the file does not contain a ShapeShift profile');
  }
  if (typeof parsed.app !== 'string' || parsed.app.toLowerCase() !== 'shapeshift') {
    throw new Error('missing the ShapeShift app marker');
  }
  if (typeof parsed.kind !== 'string' || IMPORT_KINDS.indexOf(parsed.kind) === -1) {
    throw new Error('not a settings export (kind: ' + String(parsed.kind || 'missing') + ')');
  }
  if (!parsed.config || typeof parsed.config !== 'object' || Array.isArray(parsed.config) ||
      Object.keys(parsed.config).length === 0) {
    throw new Error('the export contains no settings to import');
  }
  const schemaVersion = Number(parsed.schemaVersion);
  return {
    config: parsed.config,
    siteSettings: (parsed.siteSettings && typeof parsed.siteSettings === 'object' && !Array.isArray(parsed.siteSettings))
      ? parsed.siteSettings
      : null,
    schemaVersion: Number.isFinite(schemaVersion) ? schemaVersion : null,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : ''
  };
}

// FEAT-04: the review list. Compares the incoming config against what is stored
// now and returns one row per key that would change, so the import can be
// examined before it is applied. Pure: no storage, no DOM.
function diffConfig(current: any, incoming: any): Array<{ key: string; from: any; to: any }> {
  const before = current && typeof current === 'object' ? current : {};
  const after = incoming && typeof incoming === 'object' ? incoming : {};
  // BUG-38: only Object.keys(after) was walked, so a key the backup no longer
  // carried was silently removed on apply and never shown in the review.
  const keys = Object.keys(after).filter(function (key) { return key !== 'ssConfigVersion'; });
  Object.keys(before).forEach(function (key) {
    if (key === 'ssConfigVersion') return;
    if (!Object.prototype.hasOwnProperty.call(after, key)) keys.push(key);
  });
  keys.sort();
  const changes: Array<{ key: string; from: any; to: any }> = [];
  keys.forEach(function (key) {
    const from = before[key];
    const to = after[key];
    if (JSON.stringify(from) === JSON.stringify(to)) return;
    changes.push({ key: key, from: from, to: to });
  });
  return changes;
}

function importIsPlain(value: any): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// BUG-42 / BUG-38: one imported site entry is merged field by field over the
// stored entry. An imported persona keeps an existing pause and its other
// overrides; an imported timing jitter keeps an existing geolocation override
// and vice versa. Only fields the backup actually carries can change, and the
// only way a pause is lifted is an explicit `enabled: true`.
function mergeImportedSiteEntry(existing: any, incoming: any): Record<string, any> {
  const base: Record<string, any> = importIsPlain(existing) ? existing : {};
  const imported: Record<string, any> = importIsPlain(incoming) ? incoming : {};
  const merged: Record<string, any> = Object.assign({}, base);
  Object.keys(imported).forEach(function (key) {
    if (key === 'noiseOverrides' && importIsPlain(imported.noiseOverrides)) {
      const baseNoise: Record<string, any> = importIsPlain(base.noiseOverrides) ? base.noiseOverrides : {};
      const mergedNoise: Record<string, any> = Object.assign({}, baseNoise);
      Object.keys(imported.noiseOverrides).forEach(function (sub) {
        if (sub === 'geolocation' && importIsPlain(imported.noiseOverrides.geolocation)) {
          const baseGeo: Record<string, any> = importIsPlain(baseNoise.geolocation) ? baseNoise.geolocation : {};
          mergedNoise.geolocation = Object.assign({}, baseGeo, imported.noiseOverrides.geolocation);
        } else {
          mergedNoise[sub] = imported.noiseOverrides[sub];
        }
      });
      merged.noiseOverrides = mergedNoise;
    } else {
      merged[key] = imported[key];
    }
  });
  if (merged.enabled === true) {
    delete merged.reason;
    delete merged.pausedUntil;
  }
  return merged;
}

// What the worker would actually keep: an entry holding nothing but the
// protected default is absence (AGENTS.md section 6).
function siteEntryState(entry: any): Record<string, any> | null {
  if (!importIsPlain(entry)) return null;
  const carriesState = Object.keys(entry).some(function (key) {
    return key !== 'enabled' || entry[key] === false;
  });
  return carriesState ? entry : null;
}

// BUG-38: per-origin review rows for a site-settings import. Each imported
// entry is merged over its existing entry (the same function apply uses) so a
// row is only listed when the merged result really differs.
function diffSiteSettings(current: any, incoming: any): Array<{ origin: string; from: any; to: any }> {
  const before: Record<string, any> = {};
  const after: Record<string, any> = {};
  if (importIsPlain(current)) {
    Object.keys(current).forEach(function (origin) {
      if (importIsPlain(current[origin])) before[origin] = current[origin];
    });
  }
  if (importIsPlain(incoming)) {
    Object.keys(incoming).forEach(function (origin) {
      if (importIsPlain(incoming[origin])) after[origin] = incoming[origin];
    });
  }
  const changes: Array<{ origin: string; from: any; to: any }> = [];
  Object.keys(after).sort().forEach(function (origin) {
    const fromState = siteEntryState(before[origin]);
    const merged = mergeImportedSiteEntry(before[origin], after[origin]);
    const toState = siteEntryState(merged);
    if (JSON.stringify(fromState) === JSON.stringify(toState)) return;
    changes.push({ origin: origin, from: fromState, to: toState });
  });
  return changes;
}

// BUG-38: a real export carries the effective config (every schema default
// under the stored values). A file missing known keys is a partial backup, not
// a complete one, and must be merged over what is stored instead of resetting
// every omitted setting to its default.
function importConfigIsPartial(flatIncoming: Record<string, any>, defaults?: Record<string, any>): boolean {
  const source = defaults || globalThis.ssFlatDefaults || {};
  const flat = importIsPlain(flatIncoming) ? flatIncoming : {};
  return Object.keys(source).some(function (key) {
    return !Object.prototype.hasOwnProperty.call(flat, key);
  });
}
// --- import envelope (BUG-12) end ---

// FEAT-04: import is now a two-step flow. prepareImport() parses, validates and
// computes the diff, then renders a review list; nothing is written until the
// user confirms. importConfigFromFile() keeps its name and now returns the
// prepared import instead of applying it.
async function importConfigFromFile(file: File) {
  const text = await file.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    throw new Error('not valid JSON');
  }
  const envelope = parseImportEnvelope(parsed);
  // Normalize + validate the imported config before it is even reviewed, so a
  // stale schema version, legacy flat keys or invalid enums cannot reach the
  // hooks and the review list only shows values that would really be stored.
  const prepared = prepareConfigForStorage(envelope.config);
  const cleaned = prepared.cleaned;

  const storedData = await get(['ssConfig', 'ss_site_settings']);
  // BUG-38: the review is built against the current state, and a failed read
  // cannot be reviewed honestly - it would look like an empty profile.
  if (lastReadError) throw new Error('could not read the current settings: ' + lastReadError);
  const storedRaw = validSiteEntry(storedData.ssConfig) || {};
  const flatStored = (typeof globalThis.ssFlattenConfig === 'function')
    ? globalThis.ssFlattenConfig(storedRaw)
    : storedRaw;
  const current = Object.assign({}, DEFAULTS, flatStored);
  const flatIncoming = (typeof globalThis.ssFlattenConfig === 'function')
    ? globalThis.ssFlattenConfig(cleaned)
    : cleaned;
  const partial = importConfigIsPartial(flatIncoming);
  // A complete backup replaces the config (so a key it dropped is a removal
  // worth showing); a partial one is merged over what is stored, so the review
  // shows only the keys the file really supplies.
  const reviewTarget = partial ? Object.assign({}, current, flatIncoming) : flatIncoming;
  const changes = diffConfig(current, reviewTarget);
  const currentSites = validSiteSettings(storedData.ss_site_settings);
  const siteSettings = envelope.siteSettings ? sanitizeSiteSettings(envelope.siteSettings) : null;
  const siteChanges = siteSettings ? diffSiteSettings(currentSites, siteSettings) : [];

  return {
    config: cleaned,
    flatIncoming: flatIncoming,
    partial: partial,
    siteSettings: siteSettings,
    siteChanges: siteChanges,
    changes: changes,
    dropped: prepared.dropped,
    schemaVersion: envelope.schemaVersion,
    exportedAt: envelope.exportedAt
  };
}

// FEAT-04: apply a reviewed import. Nothing else in this file writes the imported
// config, so an unconfirmed import cannot reach storage.
async function applyPendingImport(pending: any) {
  if (!pending || !pending.config) return { ok: false, reason: 'nothing to apply' };
  // BUG-38: a partial backup merges over the config storage holds NOW, so an
  // omitted setting keeps its current value instead of being reset to the
  // schema default. A complete backup replaces it.
  let target: Record<string, any>;
  if (pending.partial) {
    const read = await readStoredFlat();
    if (!read.ok) return { ok: false, reason: 'could not read the current settings: ' + read.error };
    target = Object.assign({}, read.flat, pending.flatIncoming || {});
  } else {
    target = Object.assign({}, pending.config);
  }
  const persisted = await persistConfig(target);
  if (!persisted.ok) {
    storageFailureToast('Import');
    return { ok: false, reason: lastStorageError || 'the browser rejected the write' };
  }
  // Restore per-origin site settings when the envelope carried them, sanitized
  // so a forged or hand-edited file cannot push rotationHours/persona/noise past
  // the schema bounds or inject unknown keys. BUG-38: each imported entry is
  // merged field by field over the entry storage holds now; an unspecified
  // pause or override is never deleted.
  if (pending.siteSettings) {
    const read = await readSiteSettingsForWrite();
    if (!read.ok) {
      return { ok: false, partial: true, configApplied: true, reason: 'site settings could not be read: ' + read.error };
    }
    const next = JSON.parse(JSON.stringify(read.store));
    Object.keys(pending.siteSettings).forEach(function (origin) {
      next[origin] = mergeImportedSiteEntry(read.store[origin], pending.siteSettings[origin]);
    });
    // SHAPE-23 / BUG-38: a refused site-settings write leaves the config
    // applied. Report that partial success instead of claiming the whole import
    // failed, and keep the reason the write itself produced.
    if (!(await writeSiteSettings(next, read.before))) {
      return { ok: false, partial: true, configApplied: true, reason: lastStorageError || 'the site settings were refused' };
    }
  }
  const dropped = Array.from(new Set((pending.dropped || []).concat(persisted.dropped || [])));
  return { ok: true, dropped: dropped };
}

// FEAT-04: the review list shown before an import is applied. Built with
// createElement + textContent like every other dynamic list here, so a key from a
// hand-edited file can never become markup.
function renderImportReview(pending: any, errorMessage: string): void {
  const host = $('importReview');
  if (!host) return;
  host.textContent = '';
  if (!pending) {
    if (errorMessage) host.appendChild(diagnosticRow('Import rejected', errorMessage));
    return;
  }
  const changes = pending.changes || [];
  const siteChanges = pending.siteChanges || [];
  const total = changes.length + siteChanges.length;
  const summary = total === 0
    ? 'Nothing would change - the import matches your current settings'
    : (changes.length ? changes.length + (changes.length === 1 ? ' setting' : ' settings') : '')
      + (changes.length && siteChanges.length ? ' and ' : '')
      + (siteChanges.length ? siteChanges.length + (siteChanges.length === 1 ? ' site rule' : ' site rules') : '')
      + ' would change';
  host.appendChild(diagnosticRow('Review', summary));
  // BUG-38: say which kind of backup this is, so a partial file is not
  // mistaken for a complete one that happens to match.
  if (pending.partial) {
    host.appendChild(diagnosticRow('Backup type', 'Partial backup - settings it does not carry stay as they are'));
  }
  if (pending.exportedAt) {
    host.appendChild(diagnosticRow('Exported at', new Date(pending.exportedAt).toLocaleString()));
  }
  if (pending.schemaVersion != null) {
    host.appendChild(diagnosticRow('Schema version', String(pending.schemaVersion)));
  }
  changes.slice(0, 40).forEach(function (change) {
    host.appendChild(diagnosticRow(change.key, change.to === undefined
      ? 'removed (was ' + formatDiffValue(change.from) + ')'
      : formatDiffValue(change.from) + ' to ' + formatDiffValue(change.to)));
  });
  if (changes.length > 40) {
    host.appendChild(diagnosticRow('', '+' + (changes.length - 40) + ' more'));
  }
  if (pending.dropped.length > 0) {
    host.appendChild(diagnosticRow('Dropped invalid keys', pending.dropped.join(', ')));
  }
  siteChanges.slice(0, 40).forEach(function (change) {
    host.appendChild(diagnosticRow('Site ' + change.origin,
      formatDiffValue(change.from) + ' to ' + formatDiffValue(change.to)));
  });
  if (siteChanges.length > 40) {
    host.appendChild(diagnosticRow('', '+' + (siteChanges.length - 40) + ' more site rules'));
  }

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const applyBtn = document.createElement('button');
  applyBtn.className = 'btn primary';
  applyBtn.type = 'button';
  applyBtn.textContent = total === 0 ? 'Apply anyway' : 'Apply import';
  applyBtn.addEventListener('click', async function () {
    applyBtn.disabled = true;
    const result = await applyPendingImport(pending);
    applyBtn.disabled = false;
    if (!result.ok) {
      // BUG-38: the config write and the site-settings write are two steps.
      // When the first landed and the second failed, say which half is stored.
      toast(result.partial || result.configApplied
        ? 'Import partly applied: settings were saved, but site rules failed - ' + result.reason
        : 'Import failed: ' + result.reason);
      return;
    }
    renderImportReview(null, '');
    // P10-1: surface dropped/invalid keys so an import never silently loses
    // settings.
    const droppedKeys = result.dropped || [];
    toast(droppedKeys.length > 0
      ? 'Import applied, dropped: ' + droppedKeys.join(', ')
      : 'Import applied - reloading');
    reloadPageInternally();
  });
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn ghost';
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', function () {
    renderImportReview(null, '');
    // The buttons this focus sat on are gone with the review; without this the next
    // Tab restarts at the top of the page instead of at the control it came from.
    const importBtn = $('importConfigBtn');
    if (importBtn) importBtn.focus();
    toast('Import cancelled');
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(applyBtn);
  host.appendChild(actions);
  // PROP-28: the Import button keeps focus while the review appears below it, so a
  // keyboard user never learned the review existed and could not reach the
  // confirmation without tabbing through the page. Focus moves to Apply, which is
  // the next thing to do with the review that was just announced.
  applyBtn.focus();
}

// A review row has to survive values that are objects or absent, without ever
// stringifying something a reader cannot interpret.
function formatDiffValue(value: unknown): string {
  if (value === undefined) return 'not set';
  if (value === null) return 'none';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// --- statistics and diagnostics export (PROP-25) begin ---
// PROP-25: the download itself - Blob, object URL, a synthetic <a download>,
// click, remove, revoke - was written out three times, once per export, and the
// three copies differed only in the file name. One helper owns the sequence so a
// fix to it (a leak, a blocked download) lands once.
function downloadJson (payload: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}

// PROP-25: the ss_diagnostics session read is the same promise at both call
// sites - the diagnostics file and the clipboard report - so it lives once.
// It answers { diagnostics, error } and never throws: a failed session read is
// reported to the caller, not skipped, and the error text is the one the read
// itself produced (chrome.runtime.lastError inside the callback, or the throw).
async function readSessionDiagnostics (): Promise<{
  diagnostics: Record<string, unknown>;
  error: string;
}> {
  let diagnostics: Record<string, unknown> = {};
  let error = '';
  try {
    const stored = await new Promise<Record<string, any>>(function (resolve) {
      chrome.storage.session.get(['ss_diagnostics'], function (value) {
        // lastError must be read inside the callback, before anything else.
        const message = storageErrorMessage();
        if (message) error = message;
        resolve(value || {});
      });
    });
    diagnostics = (stored && stored.ss_diagnostics) || {};
  } catch (e) {
    error = ((e as any) && (e as any).message) || String(e);
  }
  return { diagnostics: diagnostics, error: error };
}

// Feature 5.1 (statistics export): download ss_stats as a JSON file, mirroring
// the config export pattern. Only counters travel — no raw salt or seed.
//
// PROP-25: like exportConfigToFile, this now answers { ok: false, error } when the
// read failed. `get()` reports a failed read by resolving `{}`, so the old shape
// wrote a file for a fresh install with zero counters and the handler toasted
// "Statistics exported" over it - a file meant for bug reports describing a
// healthy install that does not exist.
async function exportStatsToFile() {
  const stored = await get(['ss_stats']);
  if (lastReadError) return { ok: false, error: lastReadError, configRead: false };
  const stats = stored.ss_stats && typeof stored.ss_stats === 'object' ? stored.ss_stats : {};
  const payload = {
    app: 'ShapeShift',
    kind: 'ssStats',
    exportedAt: new Date().toISOString(),
    stats: stats
  };
  downloadJson(payload, 'shapeshift-stats.json');
  return { ok: true, payload: payload };
}

// Feature 5.2 (diagnostics export): download ss_diagnostics as a JSON file,
// mirroring the config/stats export pattern. Diagnostics live in
// chrome.storage.session (invalid config keys, hook-installer failures) and
// contain no salt or seed — only origin strings already stored.
//
// PROP-25: both reads are checked now. The session read ignored
// chrome.runtime.lastError entirely (the clipboard path reads it), and the config
// read was never inspected, so a failed read produced a diagnostics file for a
// default install and the handler toasted success. It answers { ok: false, error }
// like exportConfigToFile instead.
async function exportDiagnosticsToFile() {
  const session = await readSessionDiagnostics();
  const diagnostics = session.diagnostics;
  const sessionError = session.error;
  // reportReadFailure() reads lastReadError, so the session area's own message is
  // put there: the failure was not the config read and must not be reported as one.
  if (sessionError) {
    // BUG-43: a session read failure is not a config read failure. Do not
    // borrow lastReadError (the Save button and config banner key off that);
    // report this action's own failure.
    return { ok: false, error: sessionError, configRead: false };
  }
  const storedConfig = await get(['ssConfig']);
  if (lastReadError) return { ok: false, error: lastReadError, configRead: true };
  // BUG-26: the stored object, not `validated.valid`. ssValidateConfig only
  // returns the keys the caller handed it, so a fresh install produced
  // `config:{}` and a partial store one key - the opposite of the "effective
  // config" this field is documented as carrying. Effective means the schema
  // defaults merged under the stored values, exactly what buildExportPayload
  // writes into a config backup.
  const effective = effectiveStoredConfig(storedConfig.ssConfig);
  const normalized = typeof globalThis.ssNormalizeConfig === 'function'
    ? globalThis.ssNormalizeConfig(effective)
    : effective;
  const validated = typeof globalThis.ssValidateConfig === 'function'
    ? globalThis.ssValidateConfig(normalized)
    : { valid: normalized, dropped: [] };
  let version = 'unknown';
  try { version = chrome.runtime.getManifest().version; } catch (_) { /* no manifest */ }
  const base = buildDiagnosticsPayload({
    diagnostics: diagnostics,
    version: version,
    scope: await resolveDiagnosticsScope()
  });
    // FEAT-3: ship the effective config too. A bug report with hook health but
    // no settings could not be reproduced. The config is normalized and
    // validated first, so the file describes exactly what the hooks receive,
    // and ss_salt is never read here - it is the root of every derived
    // identity, so a shared file containing it would clone this machine's
    // fingerprints onto the reporter's browser.
  const payload: Record<string, any> = {
    ...base,
    exportedAt: new Date().toISOString(),
    config: validated.valid
  };
  downloadJson(payload, 'shapeshift-diagnostics.json');
  return { ok: true, payload: payload };
}
// --- statistics and diagnostics export (PROP-25) end ---

// FEAT-03: a report that can be pasted into a bug report in one click. The shape
// is the same idea as the file export but answers "what did the engine see?": the
// hook-health diagnostics, the build version that produced them, and the scope the
// per-origin answers were resolved under (which page, protected or not, which
// persona, how many origins are paused or overridden). Clipboard only - the
// extension makes no network calls, and this string never leaves the machine.
async function readDiagnosticsForClipboard() {
  const session = await readSessionDiagnostics();
  const diagnostics = session.diagnostics;
  const error = session.error;
  let version = 'unknown';
  try { version = chrome.runtime.getManifest().version; } catch (_) { /* no manifest */ }
  const payload = buildDiagnosticsPayload({
    diagnostics: diagnostics,
    version: version,
    scope: await resolveDiagnosticsScope()
  });
  if (error) payload.diagnosticsError = error;
  return payload;
}

// What "resolved scope" means: the effective per-origin decision for the tab the
// user was looking at, plus how much of the store is non-default. Read, never
// written, and no salt is touched - ss_salt is the root of every derived identity.
async function resolveDiagnosticsScope(): Promise<Omit<DiagnosticsPayload['scope'], 'default'>> {
  const scope: Omit<DiagnosticsPayload['scope'], 'default'> = {
    origin: null,
    protected: null,
    persona: 'automatic',
    perOriginFingerprint: null,
    pausedSites: 0,
    overrides: 0
  };
  try {
    // R3-19: same query bug as the self-test - from the Options page,
    // `active` + `currentWindow` is the Options page itself, so this skipped
    // every tab it was given and always answered `origin: null`. A bug report
    // then could not say which page it was about while still asserting
    // `protected: true` about no page at all.
    const tab = preferredHttpTab(await queryHttpTabs());
    if (tab && tab.url) {
      try { scope.origin = new URL(tab.url).origin; } catch (_) { scope.origin = null; }
    }
  } catch (_) { /* no tabs permission result */ }
  // BUG-44: the effective per-origin decision comes from the resolved config
  // (schema defaults under the stored values), not from an assumption.
  const resolvedConfig = Object.assign({}, DEFAULTS, storedConfig || {});
  scope.perOriginFingerprint = typeof resolvedConfig.perOriginFingerprint === 'boolean'
    ? resolvedConfig.perOriginFingerprint
    : (typeof DEFAULTS.perOriginFingerprint === 'boolean' ? DEFAULTS.perOriginFingerprint : true);
  const rawStore = await get(['ss_site_settings']);
  // BUG-44: a failed read is not an empty map. Do not assert paused/override
  // counts or an origin's protection state from data this read never saw.
  if (lastReadError) {
    scope.protected = null;
    scope.pausedSites = null;
    scope.overrides = null;
    scope.readError = lastReadError;
    return scope;
  }
  const store = validSiteSettings(rawStore.ss_site_settings);
  if (scope.origin) {
    scope.protected = globalThis.ssOriginEnabled(store[scope.origin]);
    const pinned = sitePersonaValue(store[scope.origin]);
    if (pinned) scope.persona = pinned;
  }
  if (scope.persona === 'automatic') {
    const globalPersona = collect().persona || config.persona;
    scope.persona = typeof globalPersona === 'string' && globalPersona ? globalPersona : 'auto';
  }
  Object.keys(store).forEach(function (origin) {
    const entry = validSiteEntry(store[origin]) || {};
    if (!globalThis.ssOriginEnabled(entry)) scope.pausedSites = (scope.pausedSites || 0) + 1;
    if (entry.rotationHours != null || sitePersonaValue(entry) || (entry.noiseOverrides && Object.keys(entry.noiseOverrides).length > 0)) {
      scope.overrides = (scope.overrides || 0) + 1;
    }
  });
  return scope;
}

async function copyDiagnosticsToClipboard() {
  const payload = await readDiagnosticsForClipboard();
  const text = JSON.stringify(payload, null, 2);
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    return { ok: false, reason: ((e as any) && (e as any).message) || 'the clipboard is unavailable' };
  }
  return { ok: true, payload: payload };
}

// --- pane focus restoration (PROP-27) begin ---
// PROP-27: renderSites(), renderOverrides() and renderDiagnostics() clear their
// host and re-create every row, and four handlers do that from a control living
// inside the list (the persona select, pause, pause-once, and the clear button of
// an override row), while the storage watch re-renders the panes on every write.
// The node focus was standing on therefore vanished with the rebuild and focus
// fell to <body>, so the next Tab restarted at the sidebar. Each generated control
// now carries a stable key, and a rebuild re-finds the control carrying that key:
// no tabindex arithmetic, and no assumption that the row kept its position.
function focusKeyOf (node: HTMLElement | null): string {
  let el = node;
  while (el) {
    if (el.dataset && el.dataset.focusKey) return el.dataset.focusKey;
    el = el.parentElement;
  }
  return '';
}

// The key of the control the user is standing on, or '' when focus is elsewhere.
function paneFocusKey (hostId: string): string {
  const host = $(hostId);
  const active = document.activeElement;
  if (!host || !active || typeof host.contains !== 'function') return '';
  if (!host.contains(active)) return '';
  return focusKeyOf(active as HTMLElement | null);
}

// Put focus back on the rebuilt control with the same key. False when that control
// is gone (the row was removed, or the filter hid it): leaving focus where it is
// beats focusing something that no longer exists.
//
// The match is made by comparing the attribute rather than by building a selector
// out of the key: a key carries a stored origin, and an origin with a quote in it
// would make querySelector throw out of the rebuild.
function restorePaneFocus (hostId: string, key: string): boolean {
  if (!key) return false;
  const host = $(hostId);
  if (!host || typeof host.querySelectorAll !== 'function') return false;
  const controls = host.querySelectorAll<HTMLElement>('[data-focus-key]');
  for (let i = 0; i < controls.length; i++) {
    const control = controls[i];
    if (!control || !control.dataset || control.dataset.focusKey !== key) continue;
    if (typeof control.focus !== 'function') return false;
    control.focus();
    return true;
  }
  return false;
}

// True while the user's focus is inside a pane a storage-driven rebuild would
// replace, so refreshSitePanes() can leave the DOM alone.
function focusIsInsidePane (hostId: string): boolean {
  const host = $(hostId);
  const active = document.activeElement;
  if (!host || !active || typeof host.contains !== 'function') return false;
  return host.contains(active);
}
// --- pane focus restoration (PROP-27) end ---

// --- pane render tokens (IMP-66) begin ---
// IMP-66: every pane renderer clears its host synchronously and then awaits
// storage, while its callers do not await it. Two renders that overlapped
// therefore both appended into the same host - a storage event landing during
// the await produced duplicated site rows and duplicated diagnostic rows. Each
// host now carries a token: the newest render for a host owns it, and a render
// whose token is stale when its await resolves drops its own output instead of
// appending to the winner's.
const paneRenderTokens: Record<string, number> = {};

function beginPaneRender (hostId: string): number {
  const next = (paneRenderTokens[hostId] || 0) + 1;
  paneRenderTokens[hostId] = next;
  return next;
}

function isPaneRenderCurrent (hostId: string, token: number): boolean {
  return (paneRenderTokens[hostId] || 0) === token;
}
// --- pane render tokens (IMP-66) end ---

// BUG-27: the Sites pause/resume action, split out of the row builder so the
// decision it makes can be executed and asserted outside the browser.
//
// The button's label and accessible name come from the render snapshot (`paused`,
// which is what the row on screen says), but the ACTION must come from the map as
// it is at click time. Another context can have moved the origin since the row was
// painted - the Ctrl+Shift+Y shortcut, the popup, a second Options tab, or a timed
// pause that lapsed while the row sat there - and branching on the snapshot made
// the button do the opposite of its label: a row still reading "Pause" wrote
// another pause instead of resuming, and toasted a change that never happened.
//
// The snapshot parameter is kept (`_paused`) so the call site still hands over what
// the row showed and the contract stays visible; this body must never read it.
async function siteToggleHandler(origin: string, _paused: boolean): Promise<void> {
  // BUG-41: validated read. A failed read is reported and never treated as an
  // empty map, and a corrupt map/entry is repaired by the delta instead of
  // being spread into junk fields.
  const read = await readSiteSettingsForWrite();
  if (!read.ok) {
    toast('Could not read site settings: ' + read.error);
    return;
  }
  const current = read.store;
  // CORE-02: keep the map as storage handed it over (with an empty sentinel
  // for any corrupt entry), so the delta names only the pause fields changed.
  const before = read.before;
  // The freshly read map owns the branch. `paused` is only the label.
  const wasPaused = !globalThis.ssOriginEnabled(validSiteEntry(current[origin]));
  if (!current[origin]) current[origin] = {};
  if (wasPaused) {
    current[origin].enabled = true;
    // Clear both pause markers: `reason` is pause-only prose, so leaving it
    // behind makes a resumed origin still read as paused anywhere it is shown.
    delete current[origin].pausedUntil;
    delete current[origin].reason;
    // Drop the entry entirely when no overrides remain, so the default
    // (protection on) is represented by absence.
    const keys = Object.keys(current[origin]);
    if (keys.length === 1 && keys[0] === 'enabled') delete current[origin];
    const written = await writeSiteSettings(current, before);
    if (!written) return;
    // Reload affected tabs so the resumed identity takes effect. The count is
    // what the toast describes, because a closed tab or a chrome:// page makes
    // the promise reject and "affected tabs reloaded" would be a claim.
    const reloaded = await reloadTabsForOrigin(origin);
    toast('Protection resumed on ' + origin + ' - ' + reloadSummary(reloaded) + siteSettingsDroppedNote());
  } else {
    // BUG-13: go through pauseEntry, which drops any pausedUntil left by an
    // earlier timed pause - otherwise this indefinite pause silently expired
    // when that old timestamp lapsed.
    current[origin] = pauseEntry(current[origin], { enabled: false, reason: 'Paused in options' });
    const written = await writeSiteSettings(current, before);
    if (!written) return;
    // IMP-6: reload the affected tabs here too. Pausing used to write the
    // entry and stop, so the hooks already installed in the open tab kept
    // running while the toast claimed protection was paused - and resuming
    // silently reloaded, which made the two directions behave differently
    // with nothing in the UI saying so.
    const reloaded = await reloadTabsForOrigin(origin);
    toast('Protection paused on ' + origin + ' - ' + reloadSummary(reloaded) + siteSettingsDroppedNote());
  }
  renderSites();
  refreshStats();
}

async function renderSites() {
  const host = $('siteList');
  if (!host) return;
  // PROP-27: capture the key before the nodes are replaced, restore it after the
  // rebuild - the row this action belongs to is rebuilt from scratch.
  const focusKey = paneFocusKey('siteList');
  host.textContent = '';
  const renderToken = beginPaneRender('siteList');
  const readData = await get(['ss_site_settings']);
  // BUG-41: validate the map and every entry before rendering. A corrupt whole
  // value reads as the empty map; a corrupt entry reads as the protected
  // default instead of turning into a row of character origins.
  const store = validSiteSettings(readData.ss_site_settings);
  // IMP-66: a newer render for this host started while the read was in flight.
  // It owns the host now, so this one drops its output rather than appending a
  // second copy of every row.
  if (!isPaneRenderCurrent('siteList', renderToken)) return;
  // IP-43: a failed read used to fall through to "Protection is active on every
  // site." - an assertion about state this page never saw, in the pane the user
  // opens to fix a pause. Name the failure and stop instead.
  if (lastReadError) {
    const note = document.createElement('div');
    note.className = 'empty';
    note.setAttribute('role', 'alert');
    note.textContent = 'Site settings could not be read (' + lastReadError
      + '). Nothing on this pane is a statement about your protection.';
    host.appendChild(note);
    reapplySettingsFilter();
    restorePaneFocus('siteList', focusKey);
    return;
  }
  const origins = Object.keys(store);
  if (!origins.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Protection is active on every site. Add an origin to pause it there.';
    host.appendChild(empty);
    reapplySettingsFilter();
    restorePaneFocus('siteList', focusKey);
    return;
  }
  origins.forEach(function (origin) {
    const entry = validSiteEntry(store[origin]) || {};
    // BUG-13: a lapsed timed pause must read as protected here, exactly like the
    // popup and content/bootstrap.js do, so the two UIs cannot contradict each
    // other. The shared predicate owns that rule.
    const paused = !globalThis.ssOriginEnabled(entry);
    const item = document.createElement('div');
    item.className = 'site-item';
    // IMP-04: one place builds the row's <strong> + <span>, so this pane carries
    // the same `row-text` class the stylesheet targets as the other three rows.
    // The second child is the <span> the status line is written into.
    const text = rowTextNode(origin, '');
    const span = text.lastElementChild as HTMLElement;
    if (paused) {
      // FEAT-1: say when a timed pause ends instead of implying it is permanent.
      const pausedUntilMs = entry.pausedUntil ? Date.parse(entry.pausedUntil) : NaN;
      span.textContent = Number.isFinite(pausedUntilMs)
        ? 'Protection paused until ' + new Date(pausedUntilMs).toLocaleString()
        : 'Protection paused';
    }
    else if (entry.rotationHours != null || (entry.persona && entry.persona !== 'auto') ||
      (entry.noiseOverrides && Object.keys(entry.noiseOverrides).length > 0) ||
      siteTimingJitterValue(entry) > 0) span.textContent = 'Protection on (overrides active)';
    else span.textContent = 'Protection on';
    const btn = document.createElement('button');
    btn.className = 'btn ghost';
    btn.type = 'button';
    btn.textContent = paused ? 'Resume' : 'Pause';
    // IMP-99: every row's button had the same accessible name, so a screen
    // reader's button list was a column of identical "Pause" entries with no way
    // to tell which origin each one acted on (WCAG 2.4.4). `timedBtn` below
    // already named the origin; this one now does too.
    btn.setAttribute('aria-label', (paused ? 'Resume protection on ' : 'Pause protection on ') + origin);
    // PROP-27: this handler rebuilds the list it was clicked from. The key names
    // the control, not its position, so the rebuild can hand focus back to it.
    btn.dataset.focusKey = 'sites:' + origin + ':toggle';
    // BUG-27: the action itself lives in siteToggleHandler, which reads the map
    // again and branches on THAT (`paused` stays the label/aria source above).
    btn.addEventListener('click', function () {
      return runSiteWrite(btn, function () { return siteToggleHandler(origin, paused); });
    });
    const rotBtn = document.createElement('button');
    rotBtn.className = 'btn ghost';
    rotBtn.type = 'button';
    rotBtn.textContent = 'Rotate this site';
    // IMP-99: same ambiguity as the pause button - name the origin.
    // R3-20 (WCAG 2.5.3): the accessible name has to CONTAIN the visible text,
    // so a speech-input user who says "Rotate this site" targets this control.
    // The old label named the origin and dropped the visible words entirely.
    rotBtn.setAttribute('aria-label', 'Rotate this site - ' + origin);
    rotBtn.dataset.focusKey = 'sites:' + origin + ':rotate';
    if (globalThis.ssConfig && globalThis.ssConfig.perOriginFingerprint === false) {
      rotBtn.disabled = true;
      rotBtn.title = 'Turn on Per-origin fingerprints to rotate one site';
    }
    rotBtn.addEventListener('click', async function () {
      // CORE-06: the worker answers {success:false, code} when it refuses, and
      // this handler resolved the reply and toasted a success regardless - so a
      // rotation that never happened read exactly like one that did. The usual
      // refusal is per-origin fingerprints being off, which is fixable here.
      let response: any = null;
      try {
        response = await new Promise((resolve, reject) => {
          chrome.runtime.sendMessage({ type: 'ROTATE_ORIGIN', origin }, function (reply) {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
            else resolve(reply);
          });
        });
      } catch (e) {
        console.error('Failed to rotate origin salt:', e);
        toast(rotationRefusalMessage('', origin));
        return;
      }
      if (!response || response.success !== true) {
        toast(rotationRefusalMessage(response && response.code, origin));
        return;
      }
      // A new salt only reaches the page on reload, so say what really reloaded
      // (UI-06 / UI-16) instead of implying the change is already live.
      const reloaded = await reloadTabsForOrigin(origin);
      toast('Salt rotated for ' + origin + ' - ' + reloadSummary(reloaded));
      refreshStats();
    });
    // FEAT-1: a pause that expires on its own. Pausing indefinitely is right for
    // a site the user distrusts, but the common case is "let me look at this one
    // page with my real fingerprint" - and that user then forgets to resume.
    let timedBtn: HTMLButtonElement | null = null;
    if (!paused) {
      timedBtn = document.createElement('button');
      timedBtn.className = 'btn ghost';
      timedBtn.type = 'button';
      timedBtn.textContent = 'Pause 1h';
      timedBtn.title = 'Pause protection here for one hour';
      timedBtn.setAttribute('aria-label', 'Pause 1h on ' + origin);
      timedBtn.dataset.focusKey = 'sites:' + origin + ':pause-hour';
      timedBtn.addEventListener('click', async function () {
        return runSiteWrite(timedBtn, async function () {
          const read = await readSiteSettingsForWrite();
          if (!read.ok) { toast('Could not read site settings: ' + read.error); return; }
          const current = read.store;
          const before = read.before;
          const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
          // The expiry is deliberate here, so it is written after pauseEntry has
          // cleared any older one.
          current[origin] = pauseEntry(current[origin], { enabled: false, reason: 'Paused for one hour in options' });
          current[origin].pausedUntil = until;
          const written = await writeSiteSettings(current, before);
          if (!written) return;
          const reloaded = await reloadTabsForOrigin(origin);
          toast('Protection paused on ' + origin + ' until ' + new Date(until).toLocaleTimeString()
            + ' - ' + reloadSummary(reloaded) + siteSettingsDroppedNote());
          renderSites();
          refreshStats();
        });
      });
    }
    // FEAT-04: per-origin persona pinning. The engine already reads
    // ss_site_settings[origin].persona (content/bootstrap.js), so this select is
    // the missing way to reach it. "Automatic" removes the key.
    const persona = document.createElement('select');
    persona.className = 'input--small persona-select';
    persona.setAttribute('aria-label', 'Persona for ' + origin);
    persona.dataset.focusKey = 'sites:' + origin + ':persona';
    SITE_PERSONA_CHOICES.forEach(function (pair) {
      const option = document.createElement('option');
      option.value = pair[0];
      option.textContent = pair[1];
      persona.appendChild(option);
    });
    persona.value = sitePersonaValue(entry);
    persona.addEventListener('change', async function () {
      return runSiteWrite(persona, async function () {
        const read = await readSiteSettingsForWrite();
        if (!read.ok) { toast('Could not read site settings: ' + read.error); persona.value = sitePersonaValue(entry); return; }
        const current = read.store;
        const before = read.before;
        const next = setSitePersona(current, origin, persona.value);
        const written = await writeSiteSettings(next, before);
        // IMP-69: a refused write used to leave the <select> on the value the user
        // just picked, so the row showed a persona the engine was not applying.
        // The popup already restores its control here; this page now does too.
        if (!written) { persona.value = sitePersonaValue(entry); return; }
        // Round 6 (IMP-10): the sibling controls in this row reload the origin and
        // word the toast from the real count. content/bootstrap.js reads the pinned
        // persona ONCE at document_start, so without this the open tab kept the old
        // OS family while the toast claimed the pin had taken effect.
        const reloaded = await reloadTabsForOrigin(origin);
        toast((persona.value ? personaLabel(persona.value) + ' persona pinned for ' + origin : 'Automatic persona for ' + origin)
          + ' - ' + reloadSummary(reloaded) + siteSettingsDroppedNote());
        renderSites();
        renderOverrides();
      });
    });
    // UI audit: controls live in one action group so narrow screens can stack
    // them under the origin instead of squeezing the text to zero width.
    const actions = document.createElement('div');
    actions.className = 'site-actions';
    actions.appendChild(persona);
    if (timedBtn) actions.appendChild(timedBtn);
    actions.appendChild(btn);
    actions.appendChild(rotBtn);
    item.appendChild(text);
    item.appendChild(actions);
    host.appendChild(item);
  });
  // PROP-26 + PROP-27: filter the rows that were just created, then hand focus
  // back to the control the user was on. The filter runs first so a control that
  // the term just hid is not focused.
  reapplySettingsFilter();
  restorePaneFocus('siteList', focusKey);
}


// --- clear overrides (GAP-52) begin ---
// The three per-origin fields this control destroys, in one place so the
// confirmation and the delete cannot describe different amounts of damage.
const OVERRIDE_FIELDS = ['rotationHours', 'persona', 'noiseOverrides'];

// "Clear overrides" reached the same map through an inline delete chain; the
// pure half is split out so the destructive step can be executed in the unit
// suite instead of only greped.
function withoutOverrides(store: Record<string, any>, origin: string): Record<string, any> {
  const next = Object.assign({}, store || {});
  const entry = next[origin];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return next;
  const kept = Object.assign({}, entry);
  OVERRIDE_FIELDS.forEach(function (key) { delete kept[key]; });
  // R3-13: `lastRotation` is the anchor of the rotation schedule, not a
  // user-facing override - it is not in OVERRIDE_FIELDS because the
  // confirmation must not promise to delete a field the user never set. Leaving
  // it behind kept the entry alive as an inert `{ lastRotation }` row that
  // Settings -> Sites listed with no control able to remove it.
  delete kept.lastRotation;
  // If no other state remains, drop the entry entirely: absence means
  // protection is ON for this origin, which is the documented default.
  const keys = Object.keys(kept);
  if (keys.length === 0 || (keys.length === 1 && keys[0] === 'enabled' && kept.enabled !== false)) {
    delete next[origin];
  } else {
    next[origin] = kept;
  }
  return next;
}

// The page's confirmation helper for destructive actions (window.confirm, as the
// reset and rotation paths already use). It names what is lost and what survives.
function confirmClearOverrides(origin: string): boolean {
  return window.confirm('Clear the rotation interval, persona and noise overrides for '
    + (origin || 'this site')
    + '? The identity itself is kept and protection stays on. This cannot be undone.');
}
// --- clear overrides (GAP-52) end ---

// --- override form (BUG-42) begin ---
// The override form used to be destructive on any existing origin: submitting a
// blank persona or noise field deleted those stored overrides even though the
// user only meant to change the schedule, and clearing the schedule left its
// `lastRotation` anchor behind as inert state. The form now prefills from the
// stored entry and only applies the controls the user touched; clearing a
// prefilled control is the explicit way to remove that field. This pure helper
// takes the stored entry, the form values and the touched flags and returns the
// next entry (or the bounds error to toast).
interface OverrideFormFields {
  rotationHours: string;
  persona: string;
  noiseLevel: string;
  timingJitter: string;
}

function buildOverrideEntry(existingRaw: any, fields: OverrideFormFields, touched: Record<string, boolean>): { ok: boolean; error?: string; entry?: Record<string, any> } {
  const existing = validSiteEntry(existingRaw) || {};
  // Deep copy so a failed submit never mutates the snapshot the delta diffs.
  let entry: Record<string, any> = JSON.parse(JSON.stringify(existing));
  if (touched.rotationHours) {
    if (fields.rotationHours) {
      const n = clampNumber('rotationIntervalHours', fields.rotationHours);
      if (!Number.isFinite(n)) return { ok: false, error: 'Rotation hours out of range' };
      entry.rotationHours = n;
      // A schedule without a usable anchor starts counting from now, so the
      // worker does not treat the origin as overdue since 1970.
      const lastMs = entry.lastRotation ? Date.parse(entry.lastRotation) : NaN;
      if (!Number.isFinite(lastMs)) entry.lastRotation = new Date().toISOString();
    } else {
      // Removing the schedule removes its anchor too; `lastRotation` without
      // `rotationHours` is inert state the whole page refuses to keep.
      delete entry.rotationHours;
      delete entry.lastRotation;
    }
  }
  if (touched.persona) {
    if (fields.persona) entry.persona = fields.persona;
    else delete entry.persona;
  }
  if (touched.noiseLevel) {
    const noiseLevel = fields.noiseLevel;
    if (noiseLevel) {
      // GAP-17: the bounds table addresses this control as
      // 'geolocation.noiseLevel', not by its flat control name.
      const n = clampNumber('geolocation.noiseLevel', noiseLevel);
      if (!Number.isFinite(n)) return { ok: false, error: 'Noise level out of range' };
      const noise = isPlainObject(entry.noiseOverrides) ? entry.noiseOverrides : {};
      const geo = isPlainObject(noise.geolocation) ? noise.geolocation : {};
      geo.noiseLevel = n;
      noise.geolocation = geo;
      entry.noiseOverrides = noise;
    } else if (isPlainObject(entry.noiseOverrides)) {
      delete entry.noiseOverrides.geolocation;
      if (Object.keys(entry.noiseOverrides).length === 0) delete entry.noiseOverrides;
    }
  }
  if (touched.timingJitter) {
    let jitterValue = 0;
    if (fields.timingJitter) {
      const n = clampNumber('timingJitter', fields.timingJitter);
      if (!Number.isFinite(n)) return { ok: false, error: 'Timing jitter out of range' };
      jitterValue = n;
    }
    // The shared helper owns the "zero or cleared means absent" rule and keeps
    // sibling noise overrides intact.
    const jitterNext = setSiteTimingJitter({ __target: entry }, '__target', jitterValue);
    entry = jitterNext.__target || {};
  }
  return { ok: true, entry: entry };
}
// --- override form (BUG-42) end ---

async function renderOverrides() {
  const host = $('overrideList');
  if (!host) return;
  // PROP-27: capture before the rows are replaced, restore after the rebuild.
  const focusKey = paneFocusKey('overrideList');
  host.textContent = '';
  const renderToken = beginPaneRender('overrideList');
  const readData = await get(['ss_site_settings']);
  // BUG-41: a corrupt map reads as empty and a corrupt entry as no overrides.
  const store = validSiteSettings(readData.ss_site_settings);
  if (!isPaneRenderCurrent('overrideList', renderToken)) return;
  // IP-43: same refusal as renderSites() - "No per-origin overrides set." is a
  // claim about a map this page could not read.
  if (lastReadError) {
    const note = document.createElement('div');
    note.className = 'empty';
    note.setAttribute('role', 'alert');
    note.textContent = 'Site settings could not be read (' + lastReadError
      + '), so this list may be incomplete.';
    host.appendChild(note);
    reapplySettingsFilter();
    restorePaneFocus('overrideList', focusKey);
    return;
  }
  const origins = Object.keys(store);
  const overrides = origins.filter(function (o) {
    const e = validSiteEntry(store[o]);
    return e && (e.rotationHours != null || (e.persona && e.persona !== 'auto') || (e.noiseOverrides && Object.keys(e.noiseOverrides).length > 0));
  });
  if (!overrides.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'No per-origin overrides set. Add one above.';
    host.appendChild(empty);
    reapplySettingsFilter();
    restorePaneFocus('overrideList', focusKey);
    return;
  }
  overrides.forEach(function (origin) {
    const item = document.createElement('div');
    item.className = 'site-item';
    const parts: string[] = [];
    const e = store[origin];
    // UI-13: "rotate every 0.5h" and "persona: mac" were storage values printed
    // verbatim. Hours read as prose and the persona is named the way the Identity
    // pane names it.
    if (e.rotationHours != null) parts.push(formatHours(e.rotationHours));
    if (e.persona && e.persona !== 'auto') parts.push('persona pinned to ' + personaLabel(e.persona));
    if (e.noiseOverrides && e.noiseOverrides.geolocation && e.noiseOverrides.geolocation.noiseLevel != null) {
      parts.push('geolocation offset ' + e.noiseOverrides.geolocation.noiseLevel);
    }
    if (e.noiseOverrides && e.noiseOverrides.timingJitter != null) {
      parts.push('timing jitter ' + e.noiseOverrides.timingJitter + ' ms');
    }
    // IMP-04: same shared builder as the Sites pane and the generated rows.
    const text = rowTextNode(origin, parts.join(', '));
    const btn = document.createElement('button');
    btn.className = 'btn ghost';
    btn.type = 'button';
    // FEAT-03: name the action for what it clears, and keep it reachable for a
    // screen reader by pairing the label with the origin.
    btn.textContent = 'Clear overrides';
    btn.setAttribute('aria-label', 'Clear overrides for ' + origin);
    btn.dataset.focusKey = 'overrides:' + origin + ':clear';
    btn.addEventListener('click', async function () {
      // GAP-52: one click used to delete the per-site rotation interval, the
      // pinned persona and the noise overrides at once, with no confirmation and
      // no undo - while every other destructive control on this page asks first.
      if (!confirmClearOverrides(origin)) return;
      return runSiteWrite(btn, async function () {
        const read = await readSiteSettingsForWrite();
        if (!read.ok) { toast('Could not read site settings: ' + read.error); return; }
        const current = read.store;
        const before = read.before;
        const next = withoutOverrides(current, origin);
        // SHAPE-23: every sibling handler branches on the write result; this one
        // toasted success unconditionally, so a refused write told the user an
        // override was gone while the page kept applying it.
        if (!(await writeSiteSettings(next, before))) {
          storageFailureToast('Clearing overrides');
          return;
        }
        toast('Overrides cleared for ' + origin + siteSettingsDroppedNote());
        renderOverrides();
      });
    });
    const actions = document.createElement('div');
    actions.className = 'site-actions';
    actions.appendChild(btn);
    item.appendChild(text);
    item.appendChild(actions);
    host.appendChild(item);
  });
  // PROP-26 + PROP-27: filter the new rows, then hand focus back to the control
  // the user was on; the filter runs first so a hidden control is not focused.
  reapplySettingsFilter();
  restorePaneFocus('overrideList', focusKey);
}

// FEAT-4: one filter box for every settings pane. Pure DOM filtering - no
// storage write, no new dependency, and the typed value is only compared
// against textContent, never injected as HTML.
function installSettingsFilter(): void {
  const nav = $('nav');
  if (!nav || !nav.parentElement) return;
  if ($('settingsFilter')) return;
  const wrap = document.createElement('div');
  wrap.className = 'filter-wrap';
  const input = document.createElement('input');
  input.id = 'settingsFilter';
  input.className = 'filter-input';
  input.placeholder = 'Filter settings';
  input.setAttribute('aria-label', 'Filter settings');
  wrap.appendChild(input);
  // The filter belongs with the page title, not inside the pill bar or the
  // save actions: the shell gives every pane one search field above its content.
  const host = document.querySelector('.page-head');
  if (host) host.appendChild(wrap);
  else nav.parentElement.insertBefore(wrap, nav.nextSibling);
  input.type = 'text';
  input.addEventListener('input', function () { applySettingsFilter(input.value); });
}

// UI-12: the filter only ever touched `.row` elements, so per-site cards, override
// rows and the preset cards stayed visible whatever was typed - and a pane whose
// rows were all hidden showed an empty card with no explanation. It now covers
// every repeated item and says so when nothing matches.
// --- settings filter (UI-12, PROP-26) begin ---
const FILTER_SELECTOR = '.row, .site-item, .preset';
const FILTER_GROUPS = '.rows, .preset-row';

// PROP-26: the term used to live only in the input element and was applied from
// that element's own `input` listener. Every rebuild cleared the host and made
// fresh unfiltered rows, so after a save or a site action the box still read
// "webgl" while every row was visible - and re-typing the same term fired no
// event, so the user could not restore the filter without editing it. The term
// is module state now and every renderer re-applies it.
let filterTerm = '';

function applySettingsFilter(rawTerm: unknown): number {
  const term = String(rawTerm || '').trim().toLowerCase();
  filterTerm = String(rawTerm || '');
  const rows = document.querySelectorAll<HTMLElement>(FILTER_SELECTOR);
  let matched = 0;
  // IMP-100: a filter that hides the row the user is standing in dropped focus
  // to <body>, and the next Tab restarted at the top of the document - the
  // keyboard user lost their place entirely. The focus moves to the filter box,
  // which is the control that hid the row and the way back.
  const active = document.activeElement as HTMLElement | null;
  let activeHidden = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const visible = term === '' || row.textContent.toLowerCase().indexOf(term) !== -1;
    row.hidden = !visible;
    if (!visible && active && (row === active || row.contains(active))) activeHidden = true;
    if (visible && term !== '') matched++;
  }
  if (activeHidden) {
    const filter = $('settingsFilter');
    if (filter) filter.focus();
  }
  const groups = document.querySelectorAll(FILTER_GROUPS);
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    let hasVisible = false;
    for (let j = 0; j < group.children.length; j++) {
      const child = group.children[j] as HTMLElement;
      if (child.classList && child.classList.contains('no-match')) continue;
      if (!child.hidden) { hasVisible = true; break; }
    }
    const existing = group.querySelector(':scope > .no-match');
    if (term !== '' && !hasVisible) {
      const note = existing || document.createElement('div');
      if (!existing) {
        note.className = 'empty no-match';
        group.appendChild(note);
      }
      // The count is the whole page's, not this group's: when nothing at all
      // matches, the note points at the filter itself, which is the only way back
      // to a visible page; when another pane still matches it only says this one is
      // empty. Written on every pass, so a note left from an earlier term cannot
      // claim the current one matches nothing anywhere.
      note.textContent = matched === 0
        ? 'No settings match - clear the filter to see everything'
        : 'No settings match here';
    } else if (existing) {
      existing.remove();
    }
  }
  return matched;
}

// PROP-26: what every renderer calls once it has re-created its rows. A row built
// while a term is active is filtered by that term, instead of appearing under a
// box that still reads "webgl" and claims a filter is applied.
function reapplySettingsFilter(): number {
  return applySettingsFilter(filterTerm);
}
// --- settings filter (UI-12, PROP-26) end ---

// IMP-5: chrome.storage.sync is a one-way mirror by default - core/config.js
// writes every ssConfig change there and only adopts it when local is ABSENT,
// so a second machine that ever saved settings never sees the synced copy. This
// gives the user an explicit, validated way to pull it back. Local keeps
// winning automatically; the pull is the deliberate override.
// IMP-71: the sync read's own failure, kept apart from `lastReadError` (which
// belongs to the page's ssConfig read, so borrowing it would report a stale
// failure or hide this one). Read by the button after the pull resolves.
let lastSyncPullError = '';

async function pullConfigFromSync(): Promise<boolean> {
  lastSyncPullError = '';
  try {
    const synced = await new Promise<Record<string, any>>(function (resolve) {
      chrome.storage.sync.get(['ssConfig'], function (result) {
        // IMP-71: the callback never read chrome.runtime.lastError, so a sync
        // area the browser refused (no provider, a signed-out profile) resolved
        // as "no synced settings" and the button reported an empty mirror
        // instead of a failed read. The message is read inside the callback -
        // reading it a tick later is undefined by the platform.
        lastSyncPullError = storageErrorMessage();
        resolve(result || {});
      });
    });
    // IMP-71: distinguish the two answers the button used to conflate.
    if (lastSyncPullError) return false;
    if (!synced.ssConfig || typeof synced.ssConfig !== 'object' || Array.isArray(synced.ssConfig)) return false;
    // Same normalize + validate path every other write uses, so a config from
    // an older build or a hand-edited sync store cannot reach the hooks raw.
    const prepared = prepareConfigForStorage(synced.ssConfig);
    const cleaned = prepared.cleaned;
    const written = await set({ ssConfig: cleaned });
    // IMP-08: report a rejected write instead of reloading onto unchanged settings.
    if (!written) {
      storageFailureToast('Pulling settings');
      return false;
    }
    // SHAPE-19: a pulled config can change the rotation schedule, and the worker
    // only arms the alarm on install, startup or this message. Without it the
    // pulled settings looked applied and stayed inert until a restart.
    await notifyRotationConfigChanged();
    if (prepared.dropped.length > 0) {
      toast('Pulled settings, dropped: ' + prepared.dropped.join(', '));
    }
    return true;
  } catch (_) {
    return false;
  }
}

// The control lives in the Advanced pane, next to the other import/export
// actions, and is created here rather than in the markup so it needs no
// dependency on the HTML layout.
function installSyncPull() {
  const panel = $('panel-advanced');
  if (!panel || $('pullSyncBtn')) return;
  const btn = document.createElement('button');
  btn.className = 'btn ghost';
  btn.id = 'pullSyncBtn';
  btn.type = 'button';
  btn.textContent = 'Pull settings from sync';
  // R3-20 (WCAG 2.5.3): no `aria-label` here. The visible text already names the
  // control, and an accessible name that does not contain it ("Pull settings
  // from browser sync") is exactly what the rule fails on.
  btn.addEventListener('click', async function () {
    btn.disabled = true;
    const pulled = await pullConfigFromSync();
    btn.disabled = false;
    // IMP-71: a failed sync read is not an empty mirror.
    if (lastSyncPullError) toast('Could not read synced settings: ' + lastSyncPullError);
    else toast(pulled ? 'Settings pulled from sync - reloading' : 'No synced settings found');
    if (pulled) reloadPageInternally();
  });
  panel.appendChild(btn);
}

// --- group restore (FEAT-03) ---
const GROUP_LABELS = {
  groupSurfaces: 'Surfaces',
  groupNetwork: 'Network and media',
  groupIdentity: 'Identity',
  groupCrypto: 'Advanced',
  groupDebug: 'Diagnostics'
};

// UI-02: this used to read storage, persist "stored + this group's defaults" and
// then re-render every pane - which threw away every unsaved edit in every other
// pane while the toast said "restored to defaults". The pending edits are now
// collected first and carried into the write, so a restore only changes the keys
// in its own card.
async function restoreGroup(groupId) {
  const label = GROUP_LABELS[groupId] || 'Group';
  const edited = collect();
  const read = await readStoredFlat();
  if (!read.ok) {
    storageFailureToast('Restoring defaults');
    return;
  }
  // Stored values are the base (a change made in another context survives), the
  // user's untouched controls keep their stored value, and the pending edits ride
  // along - then only this group's keys are replaced by the shared defaults.
  const withEdits = mergePendingEdits(read.flat, config, edited);
  const next = restoreGroupKeys(groupId, withEdits);
  const result = await persistConfig(next);
  if (!result.ok) {
    storageFailureToast('Restoring defaults');
    return;
  }
  const flatSaved = (typeof globalThis.ssFlattenConfig === 'function') ? globalThis.ssFlattenConfig(result.cleaned) : result.cleaned;
  config = Object.assign({}, DEFAULTS, flatSaved);
  storedConfig = config;
  externalChangePending = false;
  renderGroups(config);
  updateOverview(config);
  updateDirtyStatus();
  toast(label + ' restored to defaults');
}

// FEAT-03: one "Restore defaults" control per settings card, created here so the
// markup keeps describing the rows and nothing else. Each button names its own
// pane for assistive tech, because five identical "Restore defaults" labels in a
// row are unusable without one.
function installGroupResets(): void {
  Object.keys(GROUPS).forEach(function (groupId) {
    const host = $(groupId);
    if (!host || typeof host.closest !== 'function') return;
    const card = host.closest('.card');
    if (!card || card.querySelector('[data-group-reset]')) return;
    const label = GROUP_LABELS[groupId] || 'Group';
    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const btn = document.createElement('button');
    btn.className = 'btn ghost';
    btn.type = 'button';
    btn.dataset.groupReset = groupId;
    btn.textContent = 'Restore defaults';
    // R3-20 (WCAG 2.5.3): the accessible name must contain the visible text. The
    // group is still named, so five identical "Restore defaults" buttons stay
    // distinguishable to a screen reader.
    btn.setAttribute('aria-label', 'Restore defaults (' + label + ')');
    btn.addEventListener('click', function () { restoreGroup(groupId); });
    actions.appendChild(btn);
    card.appendChild(actions);
  });
}

// --- keyboard shortcuts (FEAT-02) ---
// manifest.json declares these two commands; nothing in either UI mentioned them,
// so the only way to discover a keyboard shortcut was to read the manifest.
const SHORTCUTS_URL = 'chrome://extensions/shortcuts';
const COMMAND_FALLBACKS = [
  { name: 'toggle-protection', label: 'Toggle protection for this site', shortcut: 'Ctrl+Shift+Y', mac: 'Command+Shift+Y' },
  { name: 'generate-identity', label: 'Generate a new identity', shortcut: 'Ctrl+Shift+P', mac: 'Command+Shift+P' }
];

function isMacPlatform() {
  const platform = String(navigator.platform || '');
  return /mac|iphone|ipad/i.test(platform);
}

// chrome.commands.getAll() is the only source that reflects a user's own
// rebinding (and an unassigned binding, which comes back as an empty string), so
// the manifest defaults are only the fallback for a failed lookup.
async function readCommandBindings() {
  const mac = isMacPlatform();
  const fallback = COMMAND_FALLBACKS.map(function (command) {
    return { name: command.name, label: command.label, shortcut: mac ? command.mac : command.shortcut };
  });
  try {
    const live = await new Promise<chrome.commands.Command[]>(function (resolve) {
      chrome.commands.getAll(function (list) { resolve(Array.isArray(list) ? list : []); });
    });
    if (!live.length) return fallback;
    return fallback.map(function (item) {
      const match = live.filter(function (command) { return command && command.name === item.name; })[0];
      return {
        name: item.name,
        label: item.label,
        shortcut: match && typeof match.shortcut === 'string' ? match.shortcut : item.shortcut
      };
    });
  } catch (_) {
    return fallback;
  }
}

async function renderShortcuts() {
  const host = $('shortcutsBody');
  if (!host) return;
  const bindings = await readCommandBindings();
  host.textContent = '';
  bindings.forEach(function (binding) {
    host.appendChild(diagnosticRow(binding.label, binding.shortcut || 'Not assigned'));
  });
  host.appendChild(diagnosticRow('Shortcuts page', SHORTCUTS_URL));
}

// Chrome refuses to open chrome:// URLs from chrome.tabs.create, so the honest
// fallback is to put the URL where the user can paste it. No faked promise of a
// page that will not open.
async function copyShortcutsUrl() {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(SHORTCUTS_URL);
      toast('Shortcut URL copied - paste it in the address bar');
      return;
    }
  } catch (_) { /* fall through to the manual selection */ }
  toast('Open ' + SHORTCUTS_URL + ' in the address bar');
}

function openShortcutsPage() {
  try {
    const attempt = chrome.tabs.create({ url: SHORTCUTS_URL });
    if (attempt && typeof attempt.catch === 'function') attempt.catch(function () { copyShortcutsUrl(); });
  } catch (_) {
    copyShortcutsUrl();
  }
}

// --- real values (FEAT-01) ---
// The options page is an extension page: no ShapeShift hook is installed in it, so
// everything sampled here is the value an unprotected origin would see. Shown
// beside the target tab's per-surface digests, it is the evidence the self-test
// card used to lack.
function sampleRealWebGLRenderer() {
  try {
    const canvas = document.createElement('canvas');
    const gl: any = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) return 'not available in this browser';
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = debugInfo
      ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    return String(renderer || 'not reported');
  } catch (_) {
    return 'not available in this browser';
  }
}

function sampleRealValues() {
  const rows: Array<{ label: any; value: string }> = [];
  function push(label, value) { rows.push({ label: label, value: String(value) }); }
  push('User agent', navigator.userAgent || 'unknown');
  push('Platform', navigator.platform || 'unknown');
  push('CPU cores', navigator.hardwareConcurrency != null ? navigator.hardwareConcurrency : 'not reported');
  push('Device memory', (navigator as any).deviceMemory != null ? (navigator as any).deviceMemory + ' GB' : 'not reported');
  const languages = Array.isArray(navigator.languages) && navigator.languages.length
    ? navigator.languages.join(', ')
    : navigator.language;
  push('Languages', languages || 'unknown');
  push('Screen', window.screen.width + 'x' + window.screen.height + ' at ' + (window.devicePixelRatio || 1) + 'x');
  let zone = 'unknown';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown'; } catch (_) { /* keep unknown */ }
  push('Timezone', zone);
  push('Max touch points', navigator.maxTouchPoints != null ? navigator.maxTouchPoints : 'not reported');
  push('WebGL renderer', sampleRealWebGLRenderer());
  return rows;
}

function renderRealValues() {
  const host = $('selfTestRealBody');
  if (!host) return;
  host.textContent = '';
  sampleRealValues().forEach(function (row) {
    host.appendChild(diagnosticRow(row.label, row.value));
  });
}

// --- live config (UI-01, UI-03, UI-05) begin ---
// Two snapshots, and the difference between them is the whole fix:
//   config       - the flat config the DOM was last rendered from.
//   storedConfig - the freshest flat config chrome.storage is known to hold.
// A control differs from `config` exactly when the user edited it, and a save
// writes `storedConfig` with just those edits on top - so a change made in the
// popup or another tab is neither rolled back nor mistaken for a pending edit.
function dirtyKeys() {
  return changedKeys(config, collect());
}

function updateDirtyStatus() {
  const status = $('sideStatus');
  const pending = dirtyKeys();
  if (status) {
    // UI-03: the footer said "All changes saved" from the moment the page opened,
    // while edits sat unsaved in the DOM.
    status.textContent = pending.length === 0
      ? 'All changes saved'
      : 'Unsaved changes (' + pending.length + ')'
        + (externalChangePending ? ' - settings changed elsewhere' : '');
  }
  // FEAT-04: "Discard changes" is only offered while there is something to
  // discard. A disabled control that could never act reads as broken.
  const discard = $('discardBtn');
  if (discard) discard.disabled = pending.length === 0;
  return pending;
}

// UI-05: shared by the load path and the save path. It states what failed, keeps
// the reason on screen, and takes the Save button away so the defaults this page
// would otherwise write cannot reach storage.
function reportReadFailure(action) {
  const message = lastReadError || 'the browser did not return your settings';
  toast(action + ' failed: ' + message);
  const status = $('sideStatus');
  if (status) {
    status.textContent = 'Settings unavailable';
  }
  const saveBtn = $('saveBtn');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.title = 'Disabled until your saved settings can be read';
  }
  const mainEl = document.querySelector('.main');
  if (mainEl && !$('configReadError')) {
    const note = document.createElement('div');
    note.id = 'configReadError';
    note.className = 'read-error';
    note.setAttribute('role', 'alert');
    note.textContent = 'Your saved settings could not be read (' + message
      + '). Nothing will be written until this page is reloaded.';
    mainEl.insertBefore(note, mainEl.firstChild);
  }
}

// BUG-43: a failed stats/diagnostics/session export is this action's failure,
// not a broken config read. Toast what failed and leave the Save button, the
// config banner and the dirty status alone so unsaved edits stay usable.
function reportActionFailure(action, error) {
  const message = error || lastReadError || 'the browser did not return the data';
  toast(action + ' failed: ' + message);
  // The failure belonged to this action's read; do not leave it in the shared
  // config-read slot for a later handler to misread as unreadable settings.
  lastReadError = '';
}

// UI-01: subscribe to the two keys the engine actually reads. `core/config.js`
// rebuilds the live config from storage.onChanged, so a page that never
// subscribed could show a switch as ON while the engine saw OFF.
function installStorageWatch() {
  const onChanged = chrome && chrome.storage && chrome.storage.onChanged;
  if (!onChanged || typeof onChanged.addListener !== 'function') return false;
  onChanged.addListener(function (changes, areaName) {
    if (areaName !== 'local' || !changes) return;
    if (changes.ssConfig) applyExternalConfig(changes.ssConfig.newValue);
    if (changes.ss_site_settings) {
      // Per-origin state is rendered in place, never buffered, so a change from
      // the popup can be shown immediately even while the config panes are dirty.
      refreshSitePanes();
    }
    // Round 6 (IMP-11): the worker writes these two on every rotation -
    // scheduled or manual - and nothing watched them, so a page sitting on
    // Identity kept a frozen counter while the schedule was working exactly as
    // configured. That panel is the one a user checks to confirm auto-rotation
    // runs at all. Neither renderer touches the site lists, so the focus guard
    // above does not apply.
    if (changes.ss_rotation_info || changes.ss_stats) {
      refreshStats();
      refreshRotationStatus();
    }
  });
  return true;
}

let paneRefreshPending = false;
function refreshSitePanes() {
  // PROP-27: this runs for every ss_site_settings write, including the page's own
  // action that the user is still standing on. Rebuilding the list under the
  // focused control is what threw focus to <body>. So a write that arrives while
  // focus is inside one of the lists updates storage without touching the DOM: the
  // action handlers re-render their own pane straight after their write, and any
  // other change appears the next time a pane is rendered (a nav click, an action,
  // a reload). Focus is never dropped on the floor to show it sooner.
  if (focusIsInsidePane('siteList') || focusIsInsidePane('overrideList')) {
    paneRefreshPending = true;
    return;
  }
  paneRefreshPending = false;
  renderSites();
  renderOverrides();
  refreshStats();
}
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('focusout', function () {
    if (!paneRefreshPending) return;
    setTimeout(function () {
      if (!paneRefreshPending) return;
      if (focusIsInsidePane('siteList') || focusIsInsidePane('overrideList')) return;
      paneRefreshPending = false;
      renderSites();
      renderOverrides();
      refreshStats();
    }, 0);
  });
}

function applyExternalConfig(newValue) {
  const stored = newValue && typeof newValue === 'object' ? newValue : {};
  const flatStored = typeof globalThis.ssFlattenConfig === 'function'
    ? globalThis.ssFlattenConfig(stored)
    : stored;
  const next = Object.assign({}, DEFAULTS, flatStored);
  if (sameFlat(next, storedConfig)) return;
  storedConfig = next;
  const pending = dirtyKeys();
  if (pending.length === 0) {
    // Nothing of the user's is in flight, so the panes can be re-rendered from
    // what storage says now.
    config = next;
    renderGroups(config);
    updateOverview(config);
    updateDirtyStatus();
    toast('Settings changed elsewhere - reloaded');
    return;
  }
  // A pending edit is never discarded: the DOM keeps it, the baseline it is
  // measured against does not move, and the next save layers it over `storedConfig`.
  externalChangePending = true;
  updateDirtyStatus();
  toast('Settings changed elsewhere - your unsaved edits are kept');
}
// --- live config end ---

// Narrow viewports keep the sidebar as a slide-over drawer. The button is only
// visible below the drawer breakpoint; on desktop the sidebar is always present.
function installSidebarToggle(): void {
  const toggle = $('navToggle');
  const sidebar = $('sidebar');
  const scrim = $('navScrim');
  const close = $('navClose');
  if (!toggle || !sidebar) return;
  const setOpen = function (open: boolean): void {
    sidebar.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (scrim) scrim.hidden = !open;
    document.body.classList.toggle('nav-open', open);
  };
  toggle.addEventListener('click', function () { setOpen(!sidebar.classList.contains('open')); });
  if (scrim) scrim.addEventListener('click', function () { setOpen(false); });
  if (close) close.addEventListener('click', function () { setOpen(false); });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && sidebar.classList.contains('open')) setOpen(false);
  });
  sidebar.querySelectorAll('.nav-item').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (window.matchMedia('(max-width: 900px)').matches) setOpen(false);
    });
  });
  // The drawer only exists at <=900px. If it was open when the window grows,
  // clear the open state so widening and narrowing again does not pop it back
  // up (or leave the body locked) without the user asking for it.
  const mobileQuery = window.matchMedia('(max-width: 900px)');
  mobileQuery.addEventListener('change', function (event) {
    if (!event.matches) setOpen(false);
  });
}

async function main() {
  ssThemeInit(document.getElementById('themeSeg'));
  installSidebarToggle();
  // IP-55: the ring's dash length is published by core/config-schema.js
  // (`ssRingCircumference`), so the stylesheet no longer keeps its own copy of
  // the number. The CSS declaration stays as the pre-core fallback; this
  // overwrites it with the one value the engine actually draws against.
  if (typeof globalThis.ssRingCircumference === 'number') {
    document.documentElement.style.setProperty('--ring-circumference', String(globalThis.ssRingCircumference));
  }

  // UI-05: a failed read is not a fresh install. Rendering the schema defaults
  // over a config we never saw is exactly how the next save overwrote the real
  // one, so the page says what happened and refuses to write instead.
  const read = await readStoredFlat();
  if (!read.ok) {
    reportReadFailure('Loading settings');
    return;
  }
  // Module-level so the per-group restore control (FEAT-03) can re-render every
  // pane after it rewrites one group's keys, and so the save path can tell which
  // controls the user actually touched.
  config = read.flat;
  storedConfig = read.flat;

  renderGroups(config);
  updateOverview(config);
  refreshStats();
  // BUG-39: the rotation card reads the same worker status the popup renders,
  // then ticks locally and re-asks on visibility so the countdown is never
  // frozen at page-load time.
  refreshRotationStatus();
  startRotationTicker();
  renderSites();
  renderOverrides();
  installSettingsFilter();
  installSyncPull();
  // FEAT-03: a "Restore defaults" control on every settings card.
  installGroupResets();
  // FEAT-02: the declared keyboard commands, read live from chrome.commands.
  renderShortcuts();
  // FEAT-01: the real (unhooked) values this browser reports, beside the digests
  // the target tab answers with.
  renderRealValues();
  // Populate the Hook health card on load too. renderDiagnostics() was only
  // reachable from the Advanced nav click and the Refresh button, so the pane
  // showed placeholder text until the user interacted with it.
  renderDiagnostics();
  if ($('aboutVersion')) {
    try { $('aboutVersion').textContent = chrome.runtime.getManifest().version; } catch (_) { }
  }
  updateDirtyStatus();

  // FEAT-04: closing or reloading the tab with unsaved edits used to drop them
  // silently. Ask the browser to confirm while the page is dirty; the page's
  // own intentional reloads set internalReloadPending first so they never
  // trigger the prompt.
  window.addEventListener('beforeunload', function (event) {
    if (internalReloadPending) return;
    if (dirtyKeys().length === 0) return;
    event.preventDefault();
    event.returnValue = '';
  });

  document.addEventListener('change', function () { updateOverview(collect()); updateDirtyStatus(); });
  document.addEventListener('input', function () { updateOverview(collect()); updateDirtyStatus(); });

  // UI-01: subscribe to the config the engine actually reads. Without this the
  // page rendered one load-time snapshot and "Save changes" wrote it back over
  // whatever the popup, the worker or a second options tab had stored since.
  installStorageWatch();

  const nav = $('nav');
  if (nav) {
    // IP-53: the sidebar is a tablist (options.html), so it has to behave like
    // one: one tab stop for the whole list, `aria-selected` on the active tab,
    // and the arrow/Home/End keys moving between tabs. It used to be a plain
    // row of buttons with no role, no selection state and no keyboard model, so
    // a screen-reader user heard seven unrelated buttons and a keyboard user
    // had to tab through all seven to reach the panel.
    //
    // BUG-40: keyboard movement and activation are separate. Arrows, Home and
    // End move focus AND selection among the tabs and leave focus in the
    // tablist; only a pointer click or Enter/Space (a native button click) moves
    // focus to the panel heading. The old handler called target.click(), whose
    // click listener then stole focus to the heading, so the next arrow saw
    // activeElement === heading (index -1) and did nothing.
    function activateTab(btn: HTMLElement, moveFocusToPanel: boolean): void {
      const target = btn.dataset.panel;
      const items = nav.querySelectorAll('.nav-item');
      // IMP-97: the inactive items were given aria-current="false", which is not
      // a value the attribute takes - it is either "page" or absent, and a
      // screen reader that tokenises the value announces the literal "false".
      // Only the current item carries it. IP-53: the same loop owns the tablist
      // state - aria-selected and the single tab stop.
      for (let i = 0; i < items.length; i++) {
        const current = items[i] === btn;
        items[i].classList.toggle('active', current);
        items[i].setAttribute('aria-selected', current ? 'true' : 'false');
        (items[i] as HTMLElement).tabIndex = current ? 0 : -1;
        if (current) items[i].setAttribute('aria-current', 'page');
        else items[i].removeAttribute('aria-current');
      }
      const panels = document.querySelectorAll('.panel');
      for (let i = 0; i < panels.length; i++) panels[i].classList.toggle('active', panels[i].id === 'panel-' + target);
      const meta = (TITLES as Record<string, string[]>)[target as string] || ['', ''];
      if ($('panelTitle')) $('panelTitle').textContent = meta[0];
      if ($('panelSub')) $('panelSub').textContent = meta[1];
      if (moveFocusToPanel) {
        // Round 6 (IMP-25): the panel swap replaces the whole accessible subtree
        // and left focus on the sidebar button, so a screen-reader user heard the
        // button's own name and then nothing - no heading, no indication the page
        // body had changed. Move focus to the new panel's heading (the header block
        // is also a live region, so the change is announced even when focus stays).
        const activePanel = document.getElementById('panel-' + target);
        const panelHeading = activePanel ? activePanel.querySelector('h2') : null;
        if (panelHeading) {
          if (!panelHeading.hasAttribute('tabindex')) panelHeading.setAttribute('tabindex', '-1');
          try { panelHeading.focus(); } catch (_) { /* focus is best effort */ }
        }
      }
      if (target === 'sites') renderSites();
      if (target === 'advanced') renderDiagnostics();
      if (target === 'about' || target === 'overview') { updateOverview(collect()); refreshStats(); refreshRotationStatus(); }
    }
    nav.addEventListener('keydown', function (event: any) {
      const items = nav.querySelectorAll('.nav-item');
      let index = -1;
      for (let i = 0; i < items.length; i++) if (items[i] === document.activeElement) index = i;
      if (index === -1) return;
      let next = -1;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % items.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = items.length - 1;
      else return;
      event.preventDefault();
      const target = items[next] as HTMLElement;
      target.focus();
      activateTab(target, false);
    });
    nav.addEventListener('click', function (event: any) {
      const btn = event.target.closest('.nav-item');
      if (!btn) return;
      // Pointer click and Enter/Space activation (native button click) move
      // focus into the newly shown panel.
      activateTab(btn as HTMLElement, true);
    });
  }

  // P2 7.2 (feature): the named profiles were `balanced` / `strict` / `compat`
  // and the patch was applied with a two-way branch - `number` wrote `.value`,
  // everything else wrote `.checked`. `webrtcMode` is a <select> rendered with
  // `data-kind="enum"`, so every preset wrote a *string* into `.checked` (a
  // no-op property) and the WebRTC policy silently stayed whatever it was. The
  // preset row therefore never actually changed the one setting it advertised.
  // Three explicit levels now, each patching the enum through `.value`.
  //
  // UI-04: the dropdown and the preset buttons are one control with two shapes.
  // The dropdown used to `return` on 'balanced' (leaving the Maximum knobs in
  // place under a config that said `balanced`) and the preset buttons never wrote
  // their name back into the select, so the two disagreed after every click.
  // BUG-3: the single preset table is the one in core/config-schema.js; the local
  // copy that used to live here disagreed on three keys.
  const presets = (globalThis.ssConfigSchema && globalThis.ssConfigSchema.presets) || {};
  const presetLabels = { light: 'Light', balanced: 'Balanced', maximum: 'Maximum' };

  function presetPatch(name) {
    // 'balanced' is empty in the schema because it *is* the defaults, so the
    // patch is the union of every key the other presets touch, resolved back to
    // its default (including the folded `webrtcMode`, aliased as `mode` there).
    if (name !== 'balanced') return presets[name] || null;
    const patch = {};
    Object.keys(presets).forEach(function (profile) {
      Object.keys(presets[profile] || {}).forEach(function (key) {
        if (patch[key] !== undefined) return;
        patch[key] = key === 'webrtcMode' ? DEFAULTS.mode : DEFAULTS[key];
      });
    });
    return patch;
  }

  function applyPreset(name, origin) {
    const patch = presetPatch(name);
    if (!patch) return;
    Object.keys(patch).forEach(function (key) {
      const el = document.querySelector<OptionsElement>('[data-key="' + key + '"]');
      if (!el) return;
      // A checkbox is the only control without an explicit kind; selects are
      // 'enum' and sliders/number inputs are 'number'. Both of those take the
      // value directly so a string enum reaches the right property.
      if (!el.dataset.kind) {
        el.checked = !!patch[key];
      } else {
        el.value = patch[key];
        // A slider's value chip is refreshed only by its own 'input' listener,
        // so a preset that wrote .value directly left the chip showing the old
        // number next to the new slider position. Dispatch the event the
        // control already listens for instead of duplicating the formatting.
        el.dispatchEvent(new Event('input', { bubbles: false }));
      }
    });
    // The dropdown is the persistent label for "which preset is applied"; a
    // preset button has to move it or the header describes a different config
    // than the controls underneath it.
    const profileSelectEl = document.querySelector<OptionsElement>('[data-key="profile"]');
    if (profileSelectEl && profileSelectEl.value !== name) profileSelectEl.value = name;
    updateOverview(collect());
    updateDirtyStatus();
    toast((origin === 'button' ? 'Preset applied: ' : 'Profile applied: ')
      + (presetLabels[name] || name) + '. Remember to save.');
  }

  const profileSelect = document.querySelector<OptionsElement>('[data-key="profile"]');
  if (profileSelect) {
    profileSelect.addEventListener('change', function () { applyPreset(profileSelect.value, 'select'); });
  }
  const presetBtns = document.querySelectorAll<HTMLElement>('.preset');
  for (let i = 0; i < presetBtns.length; i++) {
    presetBtns[i].addEventListener('click', function () { applyPreset(presetBtns[i].dataset.preset, 'button'); });
  }

  if ($('saveBtn')) {
    $('saveBtn').addEventListener('click', async function () {
      const edited = collect();
      // I06: notifications and site-data clearing are optional permissions. Ask
      // only when the user turns those features on, while the click gesture is
      // still active; a refusal leaves the switches on but the features no-op.
      try {
        const needed: string[] = [];
        if (edited.notifyOnRotation === true) needed.push('notifications');
        if (edited.clearSiteDataOnRotation === true) needed.push('browsingData');
        if (needed.length > 0 && chrome.permissions && typeof chrome.permissions.request === 'function') {
          // Do not await: in a headless/automated browser a permission prompt
          // may never resolve, and the settings save must not depend on it.
          const request = chrome.permissions.request({
            permissions: needed as Parameters<typeof chrome.permissions.request>[0]['permissions']
          });
          if (request && typeof request.catch === 'function') request.catch(function () {});
        }
      } catch (_) { /* optional permission refusal is non-fatal */ }
      // UI-05: a save is a read-modify-write. If the read fails there is no base
      // to modify, and writing this page's snapshot would replace a config we
      // never saw with defaults.
      const read = await readStoredFlat();
      if (!read.ok) {
        reportReadFailure('Saving settings');
        return;
      }
      // UI-01/UI-02: the stored values are the base and only the controls the
      // user touched are layered on top. The old path wrote `Object.assign({},
      // config, collect())`, i.e. this page's load-time snapshot, so a change made
      // in the popup or a second tab was rolled back by a save that never meant to
      // touch it. Round 6 (K): `config` is rebuilt from the flat defaults, which
      // expand `webrtc.mode` into a top-level `mode`, while `collect()` supplies
      // the real `webrtcMode`; persistConfig drops the alias.
      //
      // GAP-13: the base is `read.flat`, the config storage holds *now*, not the
      // module-level `storedConfig`, which only moves when a storage event happens
      // to arrive before the click. A save made right after the page opened
      // therefore wrote an older base back over a change another context had just
      // made, and still toasted "Settings saved". `edited` keeps every pending
      // control edit on top of that fresh base.
      const merged = mergePendingEdits(read.flat, config, edited);
      const result = await persistConfig(merged);
      // IMP-08: a failed write is reported as a failure. The old path resolved
      // `true` regardless of chrome.runtime.lastError and toasted "Settings
      // saved" for a store that had not changed.
      if (!result.ok) {
        storageFailureToast('Saving settings');
        return;
      }
      const flatSaved = (typeof globalThis.ssFlattenConfig === 'function') ? globalThis.ssFlattenConfig(result.cleaned) : result.cleaned;
      // The DOM now agrees with storage again: adopt the saved values as the new
      // baseline so the dirty indicator clears and a later external change can
      // safely re-render.
      config = Object.assign({}, DEFAULTS, flatSaved);
      storedConfig = config;
      externalChangePending = false;
      renderGroups(config);
      updateDirtyStatus();
      // BUG-01: the reset marker vetoes adopting a synced config while local is
      // empty. A deliberate save is a new intent, so the veto no longer applies.
      await remove(['ssConfigResetAt']);
      // P10-1: surface dropped/invalid keys so a save never silently loses settings.
      if (result.dropped.length > 0) {
        toast('Dropped invalid keys: ' + result.dropped.join(', '));
      } else {
        toast('Settings saved');
      }
      updateOverview(config);
      refreshStats();
    });
  }

  // FEAT-04: discard unsaved edits and restore what storage holds now.
  if ($('discardBtn')) {
    $('discardBtn').addEventListener('click', async function () {
      const read = await readStoredFlat();
      if (!read.ok) {
        reportReadFailure('Discarding changes');
        return;
      }
      config = read.flat;
      storedConfig = read.flat;
      externalChangePending = false;
      renderGroups(config);
      updateOverview(config);
      updateDirtyStatus();
      refreshStats();
      refreshRotationStatus();
      toast('Unsaved changes discarded');
    });
  }

  if ($('refreshDiagnosticsBtn')) {
    $('refreshDiagnosticsBtn').addEventListener('click', function () {
      renderDiagnostics();
      toast('Diagnostics refreshed');
    });
  }

  if ($('runSelfTestBtn')) {
    $('runSelfTestBtn').addEventListener('click', async function () {
      toast('Running self-test');
      await renderSelfTest();
    });
  }

  // FEAT-01: re-sample the unhooked values on demand, so the real-values column
  // always describes the machine as it is now.
  if ($('runLocalSelfTestBtn')) {
    $('runLocalSelfTestBtn').addEventListener('click', function () {
      renderRealValues();
      toast('Real values sampled on this machine');
    });
  }

  // FEAT-02: chrome:// pages cannot be opened from a link or a tab, so this asks
  // and then falls back to copying the URL.
  if ($('shortcutsUrlBtn')) {
    $('shortcutsUrlBtn').addEventListener('click', function () {
      openShortcutsPage();
    });
  }
  if ($('copyShortcutsUrlBtn')) {
    $('copyShortcutsUrlBtn').addEventListener('click', function () {
      copyShortcutsUrl();
    });
  }

  if ($('exportConfigBtn')) {
    $('exportConfigBtn').addEventListener('click', async function () {
      // GAP-51: the toast was unconditional, so an export built from a failed
      // read (an empty config the importer then rejects) still read as success.
      const result = await exportConfigToFile();
      if (!result || !result.ok) {
        reportReadFailure('Exporting your settings');
        return;
      }
      toast('Configuration exported');
    });
  }

  if ($('exportStatsBtn')) {
    $('exportStatsBtn').addEventListener('click', async function () {
      // PROP-25: a failed read is reported as a failure, exactly like the config
      // export - the toast no longer claims a file that was built from nothing.
      const result = await exportStatsToFile();
      if (!result || !result.ok) {
        // BUG-43: a stats read failure is this export's failure only.
        reportActionFailure('Exporting statistics', result && result.error);
        return;
      }
      toast('Statistics exported');
    });
  }

  if ($('exportDiagnosticsBtn')) {
    $('exportDiagnosticsBtn').addEventListener('click', async function () {
      // PROP-25: same branch for diagnostics, whose file is the one a bug report
      // is written from.
      const result = await exportDiagnosticsToFile();
      if (!result || !result.ok) {
        // BUG-43: only the config half of the diagnostics export touches
        // ssConfig. A session-read failure must not disable Save.
        if (result && result.configRead) reportReadFailure('Exporting diagnostics');
        else reportActionFailure('Exporting diagnostics', result && result.error);
        return;
      }
      toast('Diagnostics exported');
    });
  }

  // FEAT-03: copy the report instead of downloading it - the common case is
  // pasting it into a message, and clipboard access needs no download shelf.
  if ($('copyDiagnosticsBtn')) {
    $('copyDiagnosticsBtn').addEventListener('click', async function () {
      const result = await copyDiagnosticsToClipboard();
      if (!result.ok || !result.payload) {
        toast('Could not copy diagnostics: ' + (result.reason || 'unknown error'));
        return;
      }
      toast('Diagnostics copied as JSON (' + result.payload.version + ')');
    });
  }

  if ($('importConfigBtn') && $('importConfigFile')) {
    $('importConfigBtn').addEventListener('click', function () {
      $('importConfigFile').click();
    });
    $('importConfigFile').addEventListener('change', async function (event: any) {
      const file = event.target.files && event.target.files[0];
      if (!file) return;
      // FEAT-04: review first, apply on confirm. The old flow wrote the config
      // immediately and reported afterwards, so a wrong file had already landed.
      try {
        const pending = await importConfigFromFile(file);
        renderImportReview(pending, '');
        toast('Review the changes, then apply the import');
      } catch (e) {
        const reason = ((e as any) && (e as any).message) || 'invalid file';
        renderImportReview(null, reason);
        toast('Import failed: ' + reason);
      }
      event.target.value = '';
    });
  }

  if ($('resetAllBtn')) {
    $('resetAllBtn').addEventListener('click', async function () {
      if (!window.confirm('Reset all settings to defaults? This cannot be undone.')) return;
      // BUG-01: clear both chrome.storage areas (local AND the sync mirror) and
      // reset the per-origin rules, so the reload below cannot be undone by
      // core/config.js re-adopting a stale synced copy.
      const result = await resetAllSettings();
      if (!result.local || !result.marker || !result.sites || !result.rewritten) {
        storageFailureToast('Reset');
        return;
      }
      // The per-origin rotation alarms describe schedules that just disappeared.
      await notifyRotationConfigChanged();
      // The sync mirror is best-effort: sync can be full, disabled or offline, and
      // saying "everything is default" while a replica still holds the old config
      // is the exact false success BUG-01 was about.
      toast(result.sync
        ? 'All settings restored to defaults'
        : 'Defaults restored here - the sync mirror could not be cleared');
      reloadPageInternally();
    });
  }

  if ($('rotateNowBtn')) {
    if ($('reloadStaleBtn')) {
      $('reloadStaleBtn').addEventListener('click', async function () {
        try {
          const reply = await chrome.runtime.sendMessage({ type: 'RELOAD_STALE_TABS' });
          if (!reply || reply.success !== true) {
            toast('Could not reload stale tabs');
            return;
          }
          toast(reply.reloaded ? reloadSummary(reply.reloaded) : 'No stale tabs to reload');
        } catch (_) {
          toast('Could not reload stale tabs');
        }
      });
    }
    $('rotateNowBtn').addEventListener('click', async function () {
      // UI-08: this replaces every per-origin salt in one click and the equally
      // destructive "Reset all" asks first. It asks too.
      if (!window.confirm('Generate a new identity for every site? Every stored identity is replaced and open tabs may reload. This cannot be undone.')) return;
      const rotateBtn = $('rotateNowBtn');
      rotateBtn.disabled = true;
      // Same path as the popup: let the service worker own the rotation so the
      // notification, rotation info and alarm re-arm all happen exactly once.
      let rotated = false;
      let rotationReply: any = null;
      try {
        rotationReply = await chrome.runtime.sendMessage({ type: 'ROTATE_NOW' });
      } catch (_) {
        // No reply at all is the one dead-channel case that falls back.
        rotationReply = null;
      }
      const replyState = rotationReplyState(rotationReply);
      if (replyState === 'done') rotated = true;
      if (replyState === 'pending') {
        // BUG-05: the worker is still rotating. A local wipe now would delete
        // the salt it is about to finish writing.
        toast('Rotation is still running in the background - check the rotation count in a moment');
        rotateBtn.disabled = false;
        return;
      }
      if (replyState === 'failed') {
        toast(rotationFailureMessage(rotationReply));
        rotateBtn.disabled = false;
        return;
      }
      if (!rotated) {
        try {
          await applyLocalRotationState();
        } catch (_) { /* best effort */ }
        // UI-07: the copy on this card used to promise a reload of every open
        // tab while the worker honours reloadTabsOnRotation and
        // rotationReloadScope. This is the one path the page owns, so it reads the
        // same two keys and the toast describes what it actually did.
        const reloaded = await reloadRotationTabs();
        toast('New identity generated - ' + reloadSummary(reloaded));
        refreshStats();
        rotateBtn.disabled = false;
        return;
      }
      toast('New identity generated');
      refreshStats();
      rotateBtn.disabled = false;
    });
  }


  function bindEnterToClick(input: OptionsElement | null, button: OptionsElement | null): void {
    if (!input || !button) return;
    input.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      button.click();
    });
  }

  function parseTypedOrigin(raw: string): string {
    if (!raw) return '';
    try { return new URL(/^https?:/.test(raw) ? raw : 'https://' + raw).origin; }
    catch (_) { return ''; }
  }

  function originFromTypedDomain(raw: string): string {
    if (!raw) { toast('Enter a domain such as example.com'); return ''; }
    const origin = parseTypedOrigin(raw);
    if (!origin) { toast('Enter a valid domain'); return ''; }
    return origin;
  }

  if ($('addOverrideBtn')) {
    // Round 6 (IMP-26): Enter is the expected gesture in a single-line field and
    // did nothing here - no toast, no write, the text still sitting in the box -
    // so the page looked like it had ignored the user.
    bindEnterToClick($('overrideSiteInput'), $('addOverrideBtn'));
    // BUG-42: prefill from the stored entry whenever the typed origin matches
    // one, and track which controls the user actually touched. Programmatic
    // prefill does not dispatch input/change events, so it never marks a field.
    const overrideInput = $('overrideSiteInput');
    const overrideRot = $('overrideRotationHours');
    const overridePersona = $('overridePersona');
    const overrideNoise = $('overrideNoiseLevel');
    const overrideJitter = $('overrideTimingJitter');
    const overrideControls = [overrideRot, overridePersona, overrideNoise, overrideJitter];
    let prefillToken = 0;
    function clearOverrideTouched(): void {
      overrideControls.forEach(function (control) { if (control) delete control.dataset.touched; });
    }
    function resetOverrideForm(): void {
      overrideRot.value = '';
      overridePersona.value = '';
      overrideNoise.value = '';
      overrideJitter.value = '';
      const dynamic = overrideRot.querySelectorAll('option[data-dynamic]');
      for (let i = 0; i < dynamic.length; i++) dynamic[i].remove();
      clearOverrideTouched();
    }
    function ensureRotationOption(value: string, label: string): void {
      for (let i = 0; i < overrideRot.options.length; i++) {
        if (overrideRot.options[i].value === value) return;
      }
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      option.dataset.dynamic = '1';
      overrideRot.appendChild(option);
    }
    overrideControls.forEach(function (control) {
      if (!control) return;
      control.addEventListener('input', function () { control.dataset.touched = '1'; });
      control.addEventListener('change', function () { control.dataset.touched = '1'; });
    });
    overrideInput.addEventListener('input', async function () {
      const token = ++prefillToken;
      const origin = parseTypedOrigin((overrideInput.value || '').trim().toLowerCase());
      resetOverrideForm();
      if (!origin) return;
      const data = await get(['ss_site_settings']);
      if (token !== prefillToken || lastReadError) return;
      const entry = validSiteEntry(validSiteSettings(data.ss_site_settings)[origin]);
      if (!entry) return;
      if (entry.rotationHours != null && Number.isFinite(Number(entry.rotationHours)) && Number(entry.rotationHours) > 0) {
        const hours = String(Number(entry.rotationHours));
        ensureRotationOption(hours, formatHours(Number(entry.rotationHours)));
        overrideRot.value = hours;
      }
      overridePersona.value = sitePersonaValue(entry);
      const noise = entry.noiseOverrides && entry.noiseOverrides.geolocation
        ? entry.noiseOverrides.geolocation.noiseLevel : undefined;
      if (noise != null && Number.isFinite(Number(noise))) overrideNoise.value = String(noise);
      const jitter = siteTimingJitterValue(entry);
      if (jitter > 0) overrideJitter.value = String(jitter);
      clearOverrideTouched();
    });
    $('addOverrideBtn').addEventListener('click', async function () {
      const addBtn = $('addOverrideBtn');
      return runSiteWrite(addBtn, async function () {
        const input = overrideInput;
        const raw = (input.value || '').trim().toLowerCase();
        const origin = originFromTypedDomain(raw);
        if (!origin) return;
        const fields: OverrideFormFields = {
          rotationHours: overrideRot.value,
          persona: overridePersona.value,
          noiseLevel: overrideNoise.value,
          timingJitter: overrideJitter.value
        };
        const touched: Record<string, boolean> = {
          rotationHours: overrideRot.dataset.touched === '1',
          persona: overridePersona.dataset.touched === '1',
          noiseLevel: overrideNoise.dataset.touched === '1',
          timingJitter: overrideJitter.dataset.touched === '1'
        };
        const touchedKeys = Object.keys(touched).filter(function (key) { return touched[key]; });
        const read = await readSiteSettingsForWrite();
        if (!read.ok) { toast('Could not read site settings: ' + read.error); return; }
        const store = read.store;
        const before = read.before;
        const existing = validSiteEntry(store[origin]);
        // IMP-73: a brand-new origin gets no `enabled` key of its own. Nothing
        // touched and no entry means there is no override to save; nothing
        // touched on an existing origin leaves every stored override alone.
        if (!existing && touchedKeys.length === 0) {
          toast('Enter an interval, a persona, a noise level or a jitter value');
          return;
        }
        if (existing && touchedKeys.length === 0) {
          toast('Change a field to update the override for ' + origin);
          return;
        }
        // The form only submits touched fields; untouched fields stay exactly
        // as stored (pause included).
        const built = buildOverrideEntry(existing, fields, touched);
        if (!built.ok) { toast(built.error || 'Override out of range'); return; }
        const entry = built.entry || {};
        const keys = Object.keys(entry);
        if (keys.length === 0 || (keys.length === 1 && keys[0] === 'enabled' && entry.enabled !== false)) {
          delete store[origin];
        } else {
          store[origin] = entry;
        }
        const afterEntry = Object.prototype.hasOwnProperty.call(store, origin) ? validSiteEntry(store[origin]) : null;
        const beforeEntry = Object.prototype.hasOwnProperty.call(before, origin) ? validSiteEntry(before[origin]) : null;
        if (JSON.stringify(afterEntry || null) === JSON.stringify(beforeEntry || null)) {
          toast('No changes to save for ' + origin);
          return;
        }
        const written = await writeSiteSettings(store, before);
        if (!written) return;
        input.value = '';
        resetOverrideForm();
        renderOverrides();
        // UI-06: an override only reaches a page that reloads. The popup's row
        // button already reloaded; this path wrote the entry and stopped.
        const reloaded = await reloadTabsForOrigin(origin);
        toast((afterEntry ? 'Override saved for ' : 'Override cleared for ') + origin
          + ' - ' + reloadSummary(reloaded) + siteSettingsDroppedNote());
      });
    });
  }
  if ($('addSiteBtn')) {
    // IMP-26: same Enter affordance as the override field above.
    bindEnterToClick($('newSiteInput'), $('addSiteBtn'));
    $('addSiteBtn').addEventListener('click', async function () {
      const addBtn = $('addSiteBtn');
      return runSiteWrite(addBtn, async function () {
        const input = $('newSiteInput');
        const raw = (input.value || '').trim().toLowerCase();
        const origin = originFromTypedDomain(raw);
        if (!origin) return;
        const read = await readSiteSettingsForWrite();
        if (!read.ok) { toast('Could not read site settings: ' + read.error); return; }
        const store = read.store;
        const before = read.before;
        // Round 6 (O): a wholesale assignment dropped any persona /
        // rotationHours / noiseOverrides the same origin already carried. Merge,
        // like the keyboard-shortcut path in the service worker.
        store[origin] = Object.assign({}, store[origin] || {}, { enabled: false, reason: 'Disabled in options' });
        // BUG-13: this is an indefinite pause, so it must not inherit the expiry of
        // an earlier timed pause (which would auto-resume it later).
        delete store[origin].pausedUntil;
        const written = await writeSiteSettings(store, before);
        if (!written) return;
        input.value = '';
        renderSites();
        refreshStats();
        // UI-06: same as above - the row button reloads, this one did not, so the
        // page kept running the hooks the toast said were paused.
        const reloaded = await reloadTabsForOrigin(origin);
        toast('Paused on ' + origin + ' - ' + reloadSummary(reloaded) + siteSettingsDroppedNote());
      });
    });
  }
}

// IP-45: a throw before the first paint used to leave the static placeholder
// document in place with an unhandled rejection in a console nobody has open.
// Report it on the page instead.
function reportInitFailure (error: unknown): void {
  console.error('[ShapeShift] options init failed:', error);
  try {
    toast('Settings could not be loaded');
  } catch (_) { /* the toast itself failed; the console line stands */ }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function () { main().catch(reportInitFailure); });
} else {
  main().catch(reportInitFailure);
}
