export type {};
// ShapeShift - popup controller.

// Architecture §4: the defaults have exactly one definition, in
// core/config-schema.js. popup.html loads that file before this controller, so
// there is no local copy to drift out of sync with the hooks or the Options
// page. ssFlatDefaults is the schema's flat (nested groups expanded) view.
const DEFAULTS = globalThis.ssFlatDefaults || {};

// IMPROVEMENTS-B6: this list used to hold 13 chips while core/config-schema.ts
// declared 18 `enable*Protection` surfaces, so the hero percentage, the
// "N of M modules" line and #moduleCounter all under-reported coverage and five
// surfaces (media devices, touch, user agent, media codecs, detection
// resistance) could not be reached from the popup at all. Every chip key must be
// a schema key: scripts/tests/ui-contract.ts fails if the two lists drift.
const MODULES = [
  { key: 'enableCanvasProtection', label: 'Canvas', icon: 'M3 3h18v18H3zM3 9h18M9 21V9' },
  { key: 'enableWebGlProtection', label: 'WebGL', icon: 'M12 2 3 7v10l9 5 9-5V7l-9-5Z' },
  { key: 'enableWebGPUProtection', label: 'WebGPU', icon: 'M4 7h16v10H4zM9 12h6M12 9v6' },
  { key: 'enableAudioProtection', label: 'Audio', icon: 'M3 10v4M7 7v10M11 4v16M15 8v8M19 11v2' },
  { key: 'enableScreenProtection', label: 'Screen', icon: 'M3 4h18v12H3zM8 20h8M12 16v4' },
  { key: 'enableFontProtection', label: 'Fonts', icon: 'M5 20 12 4l7 16M8.5 14h7' },
  { key: 'enableTimezoneProtection', label: 'Timezone', icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3 12h18' },
  { key: 'enableNavigatorFuzz', label: 'Navigator', icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM15.6 8.4l-2.3 5.2-5.2 2.3 2.3-5.2 5.2-2.3Z' },
  { key: 'enableWebRTCProtection', label: 'WebRTC', icon: 'M4 5h16v14H4zM9 12h6M12 9v6' },
  { key: 'enableGeolocationProtection', label: 'Geolocation', icon: 'M12 21s7-6.2 7-11a7 7 0 1 0-14 0c0 4.8 7 11 7 11Z' },
  { key: 'enableSensorProtection', label: 'Sensors', icon: 'M4 18V9M10 18V5M16 18v-7M22 18v-3' },
  { key: 'enableMediaDeviceProtection', label: 'Media devices', icon: 'M4 6h11v9H4zM15 10l5-3v8l-5-3' },
  { key: 'enableMediaProtection', label: 'Codecs', icon: 'M3 5h18v14H3zM8 9l3 3-3 3M13 15h3' },
  { key: 'enableTouchProtection', label: 'Touch', icon: 'M9 12V6a1.6 1.6 0 0 1 3.2 0v5M12.2 11V9a1.6 1.6 0 0 1 3.2 0v2M15.4 11.4a1.6 1.6 0 0 1 3.2 0V15a6 6 0 0 1-6 6h-1a5 5 0 0 1-4-2.2L5 15.4' },
  { key: 'enableKeyboardProtection', label: 'Keyboard', icon: 'M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10' },
  { key: 'enableVisualViewportProtection', label: 'Viewport', icon: 'M3 3h18v14H3zM3 9h18' },
  { key: 'enableUserAgentProtection', label: 'User agent', icon: 'M12 3a9 9 0 0 0-9 9h4a5 5 0 0 1 5-5V3ZM21 12a9 9 0 0 0-9-9v4a5 5 0 0 1 5 5h4ZM12 21a9 9 0 0 0 9-9h-4a5 5 0 0 1-5 5v4ZM3 12a9 9 0 0 0 9 9v-4a5 5 0 0 1-5-5H3Z' },
  { key: 'enableDetectionResistance', label: 'Detection', icon: 'M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6l-8-3ZM9 12l2 2 4-4' }
];

interface PopupElement extends HTMLElement {
  checked: boolean;
  disabled: boolean;
  value: string;
}

type StorageData = Record<string, any>;

interface SiteSettingDelta {
  clear?: boolean;
  patch?: Record<string, unknown>;
  unset?: string[];
}

type Protectable = boolean | 'unavailable';

const $ = function (id: string): PopupElement | null { return document.getElementById(id) as PopupElement | null; };

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgIcon (path: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', String(path || ''));
  svg.appendChild(p);
  return svg;
}

// IMP-08: the last storage failure, so a caller can toast the real reason
// instead of a generic message. Set by storageSet(), read immediately after.
let lastStorageError = null;

function storageGet (keys: string | string[] | Record<string, unknown> | null): Promise<StorageData> {
  return new Promise<StorageData>(function (resolve) {
    try {
      chrome.storage.local.get(keys, function (r) {
        // IMP-08: chrome.runtime.lastError must be read inside the callback, or
        // Chrome logs an unchecked-runtime.lastError warning and a failed read
        // looks like an empty store.
        const error = chrome.runtime && chrome.runtime.lastError;
        if (error) {
          lastStorageError = error.message || String(error);
          resolve({});
          return;
        }
        // GAP-14: a successful read clears the message, so a caller can read a
        // set lastStorageError as "this read failed" instead of a stale one.
        lastStorageError = null;
        resolve(r || {});
      });
    } catch (e) {
      lastStorageError = (e && e.message) || String(e);
      resolve({});
    }
  });
}

// IMP-08: this used to resolve true unconditionally, so a quota or IO failure
// still let the caller toast "Protection paused" while the store was unchanged.
// Resolve false and keep the message so the caller can say what happened.
function storageSet (items: Record<string, unknown>): Promise<boolean> {
  return new Promise<boolean>(function (resolve) {
    try {
      chrome.storage.local.set(items, function () {
        const error = chrome.runtime && chrome.runtime.lastError;
        if (error) {
          lastStorageError = error.message || String(error);
          resolve(false);
          return;
        }
        lastStorageError = null;
        resolve(true);
      });
    } catch (e) {
      lastStorageError = (e && e.message) || String(e);
      resolve(false);
    }
  });
}

function storageErrorMessage (): string {
  return lastStorageError || 'storage write failed';
}

// CORE-02: express "this origin changed from X to Y" as the smallest delta the
// worker's merge understands - the keys that differ in `patch`, the keys that
// disappeared in `unset`, a removed entry as `clear`. A key this handler never
// touched is never in the delta, so a map that went stale while the popup was
// open cannot revert an edit another context made.
function siteSettingDelta (nextEntry: Record<string, any> | null, previousEntry: Record<string, any> | null): SiteSettingDelta | null {
  if (!nextEntry) return previousEntry ? { clear: true } : null;
  if (!previousEntry) return { patch: Object.assign({}, nextEntry) };
  const patch: Record<string, unknown> = {};
  const unset: string[] = [];
  Object.keys(nextEntry).forEach(function (key) {
    if (JSON.stringify(previousEntry[key]) !== JSON.stringify(nextEntry[key])) patch[key] = nextEntry[key];
  });
  Object.keys(previousEntry).forEach(function (key) {
    if (!Object.prototype.hasOwnProperty.call(nextEntry, key)) unset.push(key);
  });
  if (Object.keys(patch).length === 0 && unset.length === 0) return null;
  const delta: SiteSettingDelta = {};
  if (Object.keys(patch).length) delta.patch = patch;
  if (unset.length) delta.unset = unset;
  return delta;
}

function siteSettingDeltas (next: Record<string, any> | null, previous: Record<string, any> | null): Record<string, SiteSettingDelta> {
  const after = next || {};
  const before = previous || null;
  const origins: Record<string, SiteSettingDelta> = {};
  Object.keys(after).forEach(function (origin) {
    const delta = siteSettingDelta(after[origin], before ? before[origin] : null);
    if (delta && (delta.clear || Object.keys(delta.patch || {}).length || (delta.unset || []).length)) {
      origins[origin] = delta;
    }
  });
  if (before) {
    Object.keys(before).forEach(function (origin) {
      if (!Object.prototype.hasOwnProperty.call(after, origin)) origins[origin] = { clear: true };
    });
  }
  return origins;
}

// GAP-14: the dead-channel fallback used to write the snapshot the click started
// from, which reverted every origin Options, the popup's own rotation stamp or
// the worker had edited in the meantime. AGENTS.md §6 is explicit: outside the
// worker nobody writes the whole key, a page-local write is the last resort and
// it must be narrowed to the origins in `origins`. Re-read the key and apply the
// same deltas the message would have carried.
async function applySiteSettingDeltas (origins: Record<string, SiteSettingDelta>): Promise<boolean> {
  const data = await storageGet(['ss_site_settings']);
  if (lastStorageError) return false;
  const store = Object.assign({}, data.ss_site_settings || {});
  Object.keys(origins).forEach(function (origin) {
    const delta = origins[origin];
    if (delta.clear) { delete store[origin]; return; }
    const entry = Object.assign({}, store[origin] || {}, delta.patch || {});
    (delta.unset || []).forEach(function (key) { delete entry[key]; });
    // Absence means protected, so an entry holding nothing but enabled:true is
    // not state and must not be written back as one.
    const carriesState = Object.keys(entry).some(function (key) {
      return key !== 'enabled' || entry[key] === false;
    });
    if (carriesState) store[origin] = entry;
    else delete store[origin];
  });
  const saved = await storageSet({ ss_site_settings: store });
  if (!saved) return false;
  return true;
}

// CORE-02: the service worker owns the ss_site_settings merge, because a
// whole-map read-modify-write from the popup and the Options page at the same
// time silently reverts whichever write lands second. Resolves true only when
// the write really happened; a fallback keeps the popup usable if the worker
// answers nothing at all (an older build, a dead channel).
async function writeSiteSettings (next: Record<string, any>, previous: Record<string, any>): Promise<boolean> {
  const origins = siteSettingDeltas(next, previous);
  if (Object.keys(origins).length === 0) return true;
  let response = null;
  try {
    response = await new Promise(function (resolve) {
      chrome.runtime.sendMessage({ type: 'SS_UPDATE_SITE_SETTING', updates: origins }, function (reply) {
        const error = chrome.runtime && chrome.runtime.lastError;
        if (error) { lastStorageError = error.message || String(error); resolve(null); return; }
        lastStorageError = null;
        resolve(reply || null);
      });
    });
  } catch (e) {
    lastStorageError = (e && e.message) || String(e);
    response = null;
  }
  if (response && response.success === true) {
    // GAP-33: the worker's batch form answers `success: true` even when it drops
    // an origin it cannot normalize, so a batch in which EVERY origin was
    // dropped wrote nothing at all. That is a refusal, not a save - the popup
    // toasted "Protection paused" for it while ss_site_settings stayed empty.
    const dropped = Array.isArray(response.dropped) ? response.dropped : [];
    const requested = Object.keys(origins);
    if (dropped.length > 0 && requested.every(function (o) { return dropped.indexOf(o) !== -1; })) {
      lastStorageError = 'this page has no protectable origin';
      return false;
    }
    return true;
  }
  if (response && response.success === false) {
    // The worker read the message and refused it. Never retried locally: its
    // schema bounds are the contract.
    lastStorageError = response.error || response.code || 'the worker refused the update';
    return false;
  }
  // GAP-14: only this page's delta lands, never the whole map.
  return await applySiteSettingDeltas(origins);
}

// BUG-13: the hero used to read `entry.enabled !== false` and ignore
// `pausedUntil`, so a lapsed timed pause showed "Protection paused / real
// fingerprint visible" while content/bootstrap.js was actively spoofing the
// page. The rule lives in one place - ssOriginEnabled in core/config.js - and
// popup.html loads that file before this one.
//
// P-11: a local copy of the same rule was kept here behind a readiness check, as
// a fallback for a page that had not loaded core/config.js. No such page exists -
// popup.html loads that file first - and a copy of the predicate is how BUG-13
// happened: the day the shared rule changes, this one silently keeps the old
// answer and the popup contradicts the engine again. One definition, called
// directly.
function originEnabled (entry) {
  return globalThis.ssOriginEnabled(entry);
}

// --- copy formatters (GAP-53) begin ---
// CORE-06: the worker refuses a per-origin rotation with a machine-readable code
// (per-origin fingerprints off is the common one). "Rotation failed - see
// diagnostics" sent the user to look at hook health for a setting they own.
//
// GAP-53: this is the SAME function as options/options.js (# --- copy formatters
// begin --- there). "one wording, mirrored in the popup" was the comment on the
// Options copy while the two strings had already drifted - the popup pointed at
// "the round button" and the control room at "Generate new identity", so the
// printed instruction named different controls for the same refusal. The UI
// contract suite now executes both copies over the same inputs.
function rotationRefusalMessage (code: string, scope?: string): string {
  if (code === 'per-origin-disabled') {
    return 'Per-origin fingerprints are off - turn them on in Settings > Identity, or use "Generate new identity" to rotate every site';
  }
  if (code === 'invalid-origin') return 'No protectable origin to rotate' + (scope ? ' for ' + scope : '');
  return 'Rotation failed for ' + (scope || 'this site');
}

// GAP-53: byte-for-byte the same body as formatCount() in the Options copy
// block, down to the parameter names, so a change to one is visibly a change to
// the other. The UI contract suite executes both over the same inputs and diffs
// their normalised bodies.
function formatNumber (value: unknown): string {
  const n = Number(value) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace('.0', '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace('.0', '') + 'K';
  return String(n);
}
// --- copy formatters (GAP-53) end ---

let toastTimer: number | null = null;
function toast (message: string): void {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.classList.remove('show'); }, 4000);
}

// UI-16: chrome.tabs.reload() returns a promise and rejects on a chrome:// page,
// a discarded tab or a tab that navigated away mid-call. Every reload here is
// awaited so the toast describes what happened instead of promising it.
async function reloadTab (tabId) {
  if (tabId == null) return false;
  try {
    await chrome.tabs.reload(tabId);
    return true;
  } catch (e) {
    return false;
  }
}

// --- rotation fallback (SHAPE-18) begin ---
// SHAPE-18: the local fallback runs whenever the worker did not answer
// `success: true`, and it used to reload EVERY http(s) tab while writing neither
// the salt generation nor the rotation counter. A tab restored from the
// bfcache then kept the pre-rotation identity for good (the guard believes
// nothing rotated). These helpers give the popup the same contract as the
// Options page: honour reloadTabsOnRotation / rotationReloadScope, advance the
// generation before reloading, and stamp the rotation counter.

async function reloadRotationTabs (config: Record<string, any>): Promise<number> {
  if (config.reloadTabsOnRotation === false) return 0;
  let tabs = [];
  try {
    tabs = config.rotationReloadScope === 'all'
      ? await chrome.tabs.query({})
      : await chrome.tabs.query({ active: true });
  } catch (e) {
    return 0;
  }
  let reloaded = 0;
  for (const tab of tabs) {
    if (tab && /^https?:/i.test(tab.url || '') && await reloadTab(tab.id)) reloaded++;
  }
  return reloaded;
}

// IP-50: the salt keys this popup can name without reading the whole area.
// `ss_salt` is the install root and every per-origin override is
// `ss_salt:<origin>`, so the origins the popup already knows (the site-settings
// map and the protected-origin array) are enough to build the list.
async function rotationSaltKeys (): Promise<string[]> {
  const data = await storageGet(['ss_site_settings', 'ss_stats']);
  const keys = ['ss_salt'];
  if (lastStorageError) return keys;
  const store = data.ss_site_settings && typeof data.ss_site_settings === 'object' && !Array.isArray(data.ss_site_settings)
    ? data.ss_site_settings
    : {};
  Object.keys(store).forEach(function (origin) { keys.push('ss_salt:' + origin); });
  const stats = data.ss_stats && typeof data.ss_stats === 'object' ? data.ss_stats : {};
  const visited = Array.isArray(stats.sitesProtectedArray) ? stats.sitesProtectedArray : [];
  visited.forEach(function (origin) {
    if (typeof origin === 'string' && origin && keys.indexOf('ss_salt:' + origin) === -1) keys.push('ss_salt:' + origin);
  });
  return keys;
}

async function runFallbackRotation (config: Record<string, any>): Promise<{ recorded: boolean; reloaded: number }> {
  // Per-origin salts live under "ss_salt:<origin>", so removing the single
  // legacy key would no longer rotate anything.
  //
  // IP-50: the key list used to come from reading the whole local area - the
  // config, the counters and the entire site-settings map included, pulled into
  // the popup to keep two or three `ss_salt*` keys. The list is derivable from
  // what the popup already holds: the install salt is one literal key, and the
  // per-origin salts are named after the origins it knows.
  let recorded = true;
  try {
    const saltKeys = await rotationSaltKeys();
    if (saltKeys.length) await chrome.storage.local.remove(saltKeys);
  } catch (e) {
    // The salt wipe is best effort; the reload below still happens.
    recorded = false;
  }

  // IP-49: the generation bump and the rotation stamp are gone from this path.
  // AGENTS.md §6 assigns both of those worker-owned keys to the service worker,
  // precisely so two rotations cannot lose an increment; a page-local
  // read-modify-write of them - the documented last resort for a dead channel -
  // was still a second writer. The fallback keeps what only the page can do:
  // remove the salts and reload the tabs.
  const reloaded = await reloadRotationTabs(config || {});
  return { recorded: recorded, reloaded: reloaded };
}
// --- rotation fallback (SHAPE-18) end ---

async function activeTab (): Promise<chrome.tabs.Tab | null> {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  } catch (e) { return null; }
}

// --- protectable origin (GAP-33) begin ---
// GAP-33: `originOf()` used to return `new URL(tab.url).origin` for ANY URL, so
// the `if (!origin)` guard further down could never fire: a chrome:// page
// answered the truthy string "chrome://extensions" and a file:// page answered
// "null". The popup then reported "Protection active / 13 of 13 modules shaping
// this origin" on a document no content script can be injected into, and
// flipping the switch toasted a pause that was never stored - the worker's
// origin filter dropped it while still answering success. Only http(s) origins
// can be protected, and that is the one place that decides it.
function originOf (tab: chrome.tabs.Tab | null): string | null {
  if (!tab || !tab.url) return null;
  try {
    const url = new URL(tab.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch (e) { return null; }
}

function hostOf (tab: chrome.tabs.Tab | null): string {
  if (!tab || !tab.url) return 'this page';
  try { return new URL(tab.url).hostname || 'this page'; } catch (e) { return 'this page'; }
}

// The per-site controls act on `ss_site_settings[origin]`, so on a page with no
// protectable origin they have nothing to act on. Disabling them says that
// before the click instead of answering with a refusal afterwards.
function setProtectableControls (protectable: boolean): void {
  const toggle = $('siteToggle');
  if (toggle) {
    toggle.disabled = !protectable;
    if (!protectable) toggle.checked = false;
    // IMP-25: the wrapping label still advertised "Toggle protection for this
    // site" over a control that cannot act, so hovering promised something the
    // click could not deliver. Drop the promise with the capability.
    const wrap = toggle.closest ? toggle.closest('.switch') : null;
    if (wrap) {
      if (protectable) wrap.setAttribute('title', 'Toggle protection for this site');
      else wrap.removeAttribute('title');
    }
  }
  const rotate = $('rotateOriginBtn');
  if (rotate) rotate.disabled = !protectable;
  const label = $('currentSite');
  if (label && !protectable) label.textContent = 'Not a website';
  // POPUP-07: the row label read "CURRENT ORIGIN / Not a website" - the one place
  // the popup contradicts itself in two adjacent words. The label moves with the
  // value instead.
  const originLabel = $('originLabel');
  if (originLabel) originLabel.textContent = protectable ? 'Current origin' : 'Current page';
}
// --- protectable origin (GAP-33) end ---

// GAP-65: a page with no http(s) origin installs no hooks, so its chips must not
// claim coverage the hero already denies. GAP-81: a config that could not be read
// is unknown rather than on. `protectable` is true (a real site), false (nothing
// to protect here) or 'unavailable' (the store did not answer); the last two
// states print an em dash instead of a fabricated "On" and a "13 / 13" total.
// POPUP-07: `paused` is the fourth state - a real site whose protection the user
// turned off. It installs no hooks either, so every chip drops the green "live"
// dot the active state paints (the On/Off word still describes the setting) and
// the panel head names the pause.
function renderModules (config: Record<string, any>, protectable: Protectable, paused?: boolean): void {
  const grid = $('moduleGrid');
  if (!grid) return;
  const unsupported = protectable === false;
  const unavailable = protectable === 'unavailable';
  const noClaim = unsupported || unavailable;
  const stopped = !noClaim && paused === true;
  grid.classList.toggle('paused', stopped);
  const panel = $('surfacesPanel');
  if (panel) panel.classList.toggle('paused', stopped);
  const badge = $('pausedBadge');
  if (badge) badge.hidden = !stopped;
  grid.textContent = '';
  let on = 0;
  MODULES.forEach(function (mod) {
    const enabled = config[mod.key] !== false;
    if (enabled) on++;
    const row = document.createElement('div');
    row.className = 'module' + (noClaim || !enabled ? ' off' : '');
    // The chip's ::before paints a live green dot for a known "On"; an unknown
    // state keeps the dim treatment so colour cannot imply "active" either.
    row.title = mod.label + (unavailable ? ' - status unavailable'
      : unsupported ? ' - not applicable'
        : stopped ? ' - paused for this site'
          : enabled ? ' - active' : ' - off');
    const glyph = document.createElement('span');
    glyph.className = 'module-glyph';
    glyph.appendChild(svgIcon(mod.icon));
    const name = document.createElement('span');
    name.className = 'module-name';
    name.textContent = mod.label;
    // UI-09: every chip rendered an empty span, so the only difference between
    // an active module and a disabled one was a 42% opacity fade - invisible to a
    // screen reader and unreadable at a glance. The state is real text now.
    const state = document.createElement('span');
    state.className = 'module-state';
    state.textContent = noClaim ? '—' : (enabled ? 'On' : 'Off');
    row.appendChild(glyph);
    row.appendChild(name);
    row.appendChild(state);
    grid.appendChild(row);
  });
  const counter = $('moduleCounter');
  if (counter) {
    counter.textContent = unavailable ? '— / ' + MODULES.length
      : unsupported ? '0 / ' + MODULES.length
        : on + ' / ' + MODULES.length;
    // POPUP-07: the count is the shipped setting, not this origin's coverage, so
    // a paused site says which of the two the number is.
    counter.title = stopped ? 'Surfaces enabled in your settings - protection is paused for this site' : '';
  }
}

function setHero (enabled: boolean, config: Record<string, any>, protectable: Protectable): void {
  const hero = $('heroCard');
  if (!hero) return;
  // IP-51: the static first paint said "100 percent of surfaces on" before any
  // read had returned; the card is `aria-busy` until the first answer lands.
  hero.removeAttribute('aria-busy');
  // GAP-33: `protectable === false` means this tab has no http(s) origin, so
  // there is no "protection state" to report at all. An omitted argument keeps
  // any older call site on the supported path.
  const unsupported = protectable === false;
  const shaping = unsupported ? false : enabled;
  const activeCount = MODULES.filter(function (m) { return config[m.key] !== false; }).length;
  const pct = shaping ? Math.round((activeCount / MODULES.length) * 100) : 0;
  const ring = $('ringProgress');
  if (ring) ring.setAttribute('stroke-dashoffset', String((globalThis.ssRingCircumference || 251.3) * (1 - pct / 100)));
  const score = $('heroScore');
  if (score) {
    score.textContent = String(pct);
    // UI-14: a glyph and a bare number read as "0" to a screen reader. The label
    // carries the unit and the meaning.
    score.setAttribute('aria-label', pct + ' percent of surfaces on');
  }
  hero.classList.toggle('off', !shaping);
  const pill = $('heroPill');
  if (pill) pill.classList.toggle('off', !shaping);
  // POPUP-03: a page with no protectable origin has no fingerprint to shape, so
  // the whole status block was dropped instead of explaining that: the card keeps
  // the origin row and "Not a website" says what is left.
  // POPUP-05: a real website gets the same treatment. "Protection active /
  // Fingerprint is being shaped / N of 18 modules shaping this origin" said
  // nothing the card below does not already print - the surface chips carry the
  // per-module state and the module counter carries the same N - so the block was
  // a second, larger copy of one line of the popup. The hero is the origin row on
  // every page it can render; the block - and the ring and score inside it - is
  // left to the one state nothing else can carry, a settings read that never
  // landed (setHeroUnavailable shows it again and rewrites every line and
  // number).
  // POPUP-07: a paused site needs no paragraph here either, but the off switch
  // alone was not enough - the chips below it went on claiming live coverage.
  // They drop the green dot and the panel head carries the "Paused" pill, so the
  // hero stays the origin row.
  const heroTop = $('heroTop');
  if (heroTop) heroTop.hidden = true;
}

// GAP-65: the switch is the popup's primary control and its only state
// indicator, so a page the hero says cannot be protected must never render it as
// on. setProtectableControls() already unchecks it, and this used to overwrite
// that with `enabled` - which is true whenever the origin is absent, i.e. on
// exactly the pages that receive no protection at all.
function setSiteState (enabled, protectable) {
  const toggle = $('siteToggle');
  if (toggle) toggle.checked = protectable === false ? false : enabled;
}

// GAP-81: a failed ssConfig read resolves the same empty object a fresh install
// would, so the default-rendering path cannot tell them apart and used to paint
// "Protection active / 100 / 13 of 13" for a store that may say the opposite.
// The Options page already refuses to render defaults over a config it never saw
// (options.js reportReadFailure); this is the same refusal for the popup, with no
// score claim at all rather than a fabricated zero.
function setHeroUnavailable () {
  // IP-51: the card is no longer busy once the failure is known.
  const hero = $('heroCard');
  if (hero) hero.removeAttribute('aria-busy');
  const ring = $('ringProgress');
  if (ring) ring.setAttribute('stroke-dashoffset', String(globalThis.ssRingCircumference || 251.3));
  const score = $('heroScore');
  if (score) {
    score.textContent = '—';
    score.setAttribute('aria-label', 'Surface status unavailable');
  }
  if (hero) hero.classList.add('off');
  // POPUP-03: the status block is the point of this path - a store that did not
  // answer is a state the user has to see - so it is shown explicitly rather than
  // left at whatever the previous render set.
  const heroTop = $('heroTop');
  if (heroTop) heroTop.hidden = false;
  const pill = $('heroPill');
  if (pill) pill.classList.add('off');
  if ($('heroStatus')) $('heroStatus').textContent = 'Status unavailable';
  if ($('heroHeadline')) $('heroHeadline').textContent = 'Could not read your settings';
  if ($('heroSub')) $('heroSub').textContent = 'The configuration that decides what this site sees did not load, so no protection state can be reported.';
}

// POPUP-06: the four stat tiles this used to paint (sites shaped, signals,
// rotations, persona) are gone from the popup - the Options page owns those
// figures, and the strip cost a fifth of the 600px budget to repeat them. The
// persona tile went with them, so setPersona() went too: the per-origin pin it
// labelled is shown in full on the Options page (SHAPE-21 there).
async function loadDiagnostics (): Promise<void> {
  // IP-42: after a failed read the popup reports the unknown state everywhere
  // else, so it must not go on to paint a diagnostics figure it also cannot
  // check. An unknown number is not a zero.
  if (lastStorageError) return;

  // IMP-6: surface the failed-installer count from diagnostics so the user can
  // act on it.
  try {
    const diagRes = await chrome.runtime.sendMessage({ type: 'GET_DIAGNOSTICS' });
    if (diagRes && diagRes.success && diagRes.diagnostics) {
      const diag = diagRes.diagnostics;
      const failed = diag.failedInstallers || 0;
      if ($('failedHooks')) {
        $('failedHooks').textContent = formatNumber(failed);
        $('failedHooksSection').hidden = failed === 0;
      }
    }
  } catch (e) {
    // diagnostics optional; never break the popup
  }
}

// Feature 5.7: the countdown used to be painted once, the moment the popup
// opened, so it froze for as long as the popup stayed open. renderRotation()
// is now split out of loadRotation() and re-run on a timer, so the label and
// the progress bar actually tick.
let rotationStatus = null;
let rotationTimer = null;

// --- rotation strip rendering (P-1) begin ---
function renderRotation (): void {
  const section = $('rotationSection');
  if (!section || !rotationStatus) return;
  const status = rotationStatus;
  // SHAPE-22: name the schedule the status is actually describing - the strip
  // used to read "Every 24h" for a per-site schedule it never mentioned.
  //
  // Round 7 (P-1): a startup rotation has no interval and no dated next fire,
  // so both labels name the schedule instead of printing a meaningless
  // "Every undefinedh" and a frozen "0 min".
  if ($('rotationStatus')) {
    $('rotationStatus').textContent = status.source === 'per-origin'
      ? 'Every ' + status.intervalHours + 'h per site'
      : status.source === 'startup'
        ? 'On every browser start'
        : 'Every ' + status.intervalHours + 'h';
  }
  let label = '-';
  let pct = 0;
  if (status.source === 'startup') {
    label = 'next start';
    pct = 0;
  } else if (status.nextRotation) {
    const diff = Math.max(0, new Date(status.nextRotation).getTime() - Date.now());
    const mins = Math.max(0, Math.round(diff / 60000));
    label = mins < 60 ? mins + ' min' : Math.round(mins / 60) + ' h';
    const intervalMs = (status.intervalHours || 24) * 3600000;
    pct = Math.min(100, Math.max(0, 100 - (diff / intervalMs) * 100));
  }
  if ($('nextRotation')) $('nextRotation').textContent = label;
  if ($('rotationProgress')) $('rotationProgress').style.width = pct.toFixed(1) + '%';
}
// --- rotation strip rendering (P-1) end ---

async function loadRotation (): Promise<void> {
  const section = $('rotationSection');
  if (!section) return;
  // Round 6 (IMP-24): a failed or dead-channel reply used to take the same
  // branch as "auto-rotation is off", so a user who had armed a 24-hour schedule
  // saw the countdown strip simply vanish with no way to tell the two apart.
  // Only an explicit "disabled" hides it now; a read that did not answer keeps
  // the strip visible and says so.
  const unavailable = function () {
    section.hidden = false;
    if ($('rotationStatus')) $('rotationStatus').textContent = 'Schedule unavailable';
    if ($('nextRotation')) $('nextRotation').textContent = '-';
    if ($('rotationProgress')) $('rotationProgress').style.width = '0%';
  };
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_ROTATION_STATUS' });
    if (!response || !response.success || !response.status) { unavailable(); return; }
    if (!response.status.enabled) { section.hidden = true; return; }
    rotationStatus = response.status;
    section.hidden = false;
    renderRotation();
    if (rotationTimer === null) {
      rotationTimer = setInterval(renderRotation, 30000);
      // The popup is a short-lived document; never leave a timer behind.
      window.addEventListener('unload', function () {
        if (rotationTimer !== null) clearInterval(rotationTimer);
      });
    }
  } catch (e) {
    unavailable();
  }
}

async function main (): Promise<void> {
  // IP-55: the ring's dash length is published by core/config-schema.js
  // (`ssRingCircumference`), so the stylesheet no longer keeps its own copy of
  // the number. The CSS declaration stays as the pre-core fallback; this
  // overwrites it with the one value the engine actually draws against.
  if (typeof globalThis.ssRingCircumference === 'number') {
    document.documentElement.style.setProperty('--ring-circumference', String(globalThis.ssRingCircumference));
  }

  const bv = document.getElementById('brandVersion');
  if (bv && chrome && chrome.runtime && chrome.runtime.getManifest) {
    try { bv.textContent = 'v' + chrome.runtime.getManifest().version; } catch (e) { /* ignore */ }
  }
  const tab = await activeTab();
  const origin = originOf(tab);
  const host = hostOf(tab);
  // GAP-33: only an http(s) origin can be protected, so the hero, the switch and
  // the per-site reset all render from that fact instead of from `!!origin`.
  const protectable = !!origin;
  if ($('currentSite')) $('currentSite').textContent = host;

  const data = await storageGet(['ssConfig', 'ss_site_settings']);
  // GAP-81: storageGet() records a failed read in lastStorageError and resolves
  // the same object an empty store yields, so check it before anything is painted.
  const readFailed = !!lastStorageError;
  const flatStored = (typeof globalThis.ssFlattenConfig === 'function') ? globalThis.ssFlattenConfig(data.ssConfig || {}) : (data.ssConfig || {});
  const config = Object.assign({}, DEFAULTS, flatStored);
  const siteSettings = data.ss_site_settings || {};
  const siteEntry = origin ? siteSettings[origin] : null;
  // BUG-13: pause-aware. A timed pause that already lapsed is protection ON.
  const enabled = originEnabled(siteEntry);
  // POPUP-07: a real site the user paused - the one state this popup could paint
  // as fully active while nothing was running here.
  const paused = protectable && !enabled;

  if (readFailed) {
    // GAP-81: report the failure as unknown instead of showing schema defaults.
    renderModules(config, 'unavailable');
    const readToggle = $('siteToggle');
    if (readToggle) { readToggle.checked = false; readToggle.disabled = true; }
    const readRotate = $('rotateOriginBtn');
    if (readRotate) readRotate.disabled = true;
    setHeroUnavailable();
    toast('Could not read your settings: ' + lastStorageError);
  } else {
    renderModules(config, protectable, paused);
    setProtectableControls(protectable);
    // GAP-65: pass the protectable flag so an unprotectable page can never
    // render the switch as on.
    setSiteState(enabled, protectable);
    setHero(enabled, config, protectable);
  }
  // IMP-67: loadDiagnostics() and loadRotation() used to be awaited HERE, before
  // any listener was attached, so every control was dead for as long as those
  // reads took - and a click that landed in that window was silently dropped.
  // The listeners are bound first; the two reads are the last thing main() does.

  const toggle = $('siteToggle');
  if (toggle) {
    toggle.addEventListener('change', async function () {
      const next = toggle.checked;
      // GAP-81: a write on top of a config that never loaded would store a state
      // the user believes is already there, so refuse while the read is broken.
      if (readFailed) {
        toast('Could not read your settings - reload the popup to try again');
        toggle.checked = !next;
        return;
      }
      // GAP-33: refuse BEFORE reading storage or sending a delta. The guard that
      // lived here was dead (the origin was always truthy), the worker dropped
      // the origin and still answered success, and the toast claimed a pause
      // that was never stored.
      if (!protectable) {
        toast('This page cannot be protected - ShapeShift only shapes http and https sites');
        toggle.checked = !next;
        return;
      }
      const store = (await storageGet(['ss_site_settings'])).ss_site_settings || {};
      // CORE-02: the map as storage handed it over, so writeSiteSettings() can
      // send a delta naming only the pause fields this switch changed.
      const before = JSON.parse(JSON.stringify(store));
      // Round 6 (O): both branches used to replace the whole entry, so a user
      // who had set a persona, a rotation schedule or noise overrides for this
      // site lost all of them the first time they touched this switch - with no
      // undo. Pausing merges, resuming removes only the pause fields and keeps
      // the entry (and any overrides) alive.
      if (next) {
        const existing = store[origin];
        if (existing) {
          const resumed = Object.assign({}, existing);
          delete resumed.enabled;
          delete resumed.reason;
          delete resumed.pausedUntil;
          if (Object.keys(resumed).length > 0) store[origin] = resumed;
          else delete store[origin];
        }
      } else {
        store[origin] = Object.assign({}, store[origin] || {},
          { enabled: false, reason: 'Disabled by user' });
        // BUG-13: an indefinite pause must not inherit `pausedUntil` from an
        // earlier timed pause, or this pause silently auto-resumes the moment
        // that old timestamp lapses. The service worker's shortcut path already
        // deletes it; the popup did not.
        delete store[origin].pausedUntil;
      }
      const saved = await writeSiteSettings(store, before);
      if (!saved) {
        // IMP-08: say what actually happened instead of claiming the toggle
        // worked, and put the switch back where it was.
        toast('Could not save this site: ' + storageErrorMessage());
        toggle.checked = !next;
        return;
      }
      setSiteState(next, protectable);
      setHero(next, config, protectable);
      // POPUP-07: the chips claimed live coverage for a site this click just
      // paused, and only a reload of the popup would have repainted them.
      renderModules(config, protectable, protectable && !next);
      // UI-16: the toast used to promise a reload it never waited for, so a
      // chrome:// tab or a discarded tab got "reloading tab" and no reload.
      const reloaded = await reloadTab(tab && tab.id);
      toast((next ? 'Protection resumed' : 'Protection paused')
        + (reloaded ? ' - tab reloaded' : ' - reload the page to apply it'));
    });
  }

  const reset = $('resetBtn');
  if (reset) {
    reset.addEventListener('click', async function () {
      // UI-08: this throws away every per-origin identity in one click and the
      // Options page already asks first. Nothing in the popup did.
      if (!window.confirm('Generate a new identity for every site? Every stored identity is replaced and open tabs may reload. This cannot be undone.')) return;
      reset.disabled = true;
      // Route the popup reset through the service worker's rotateFingerprintNow()
      // so the popup, Options and the scheduled alarm all produce the SAME
      // rotation (notification, rotation info, alarm re-arm).
      let rotated = false;
      try {
        const res = await chrome.runtime.sendMessage({ type: 'ROTATE_NOW' });
        rotated = !!(res && res.success);
      } catch (e) { /* fall through to the local path */ }
      if (!rotated) {
        // SHAPE-18 / IMP-116: one helper performs the scope-aware reload and the
        // local salt wipe, so the fallback can no longer differ from what the
        // worker would have done. IP-49: the worker-owned counters are not
        // written here at all (AGENTS.md §6), and the retired rotation log is
        // not written by anyone.
        const fallback = await runFallbackRotation(config);
        // GAP-50: the failure toast was written here and then immediately
        // overwritten by the reload-count toast below, so a rotation whose log
        // write failed still read as a clean success. One toast, and it carries
        // both facts.
        // UI-16: report the count that really reloaded instead of promising it.
        const reloadNote = fallback.reloaded > 0 ? ' - ' + fallback.reloaded + ' tab(s) reloaded' : '';
        // IP-49: the fallback no longer writes a rotation log, so the failure
        // branch reports the salt wipe - the one write it still owns.
        toast(fallback.recorded
          ? 'New identity generated' + reloadNote
          : 'Identity reset, but the local reset failed: ' + storageErrorMessage() + reloadNote);
        setTimeout(function () { window.close(); }, 900);
        return;
      }
      toast('New identity generated');
      setTimeout(function () { window.close(); }, 900);
    });
  }

  // IMP-6: Retry failed hooks - reloads the active tab so installers re-run.
  // ssStealth guards against double-patching, so re-running is safe.
  const retryHooks = $('retryHooksBtn');
  if (retryHooks) {
    retryHooks.addEventListener('click', async function () {
      retryHooks.disabled = true;
      const tab = await activeTab();
      if (!tab || tab.id == null) {
        toast('No active tab to reload.');
        retryHooks.disabled = false;
        return;
      }
      const reloaded = await reloadTab(tab.id);
      if (reloaded) {
        toast('Tab reloaded - hooks re-installing.');
        setTimeout(function () { window.close(); }, 900);
      } else {
        toast('Reload failed - see diagnostics');
        retryHooks.disabled = false;
      }
    });
  }

  ['optionsBtn'].forEach(function (id) {
    const btn = $(id);
    if (!btn) return;
    btn.addEventListener('click', async function () {
      // IMP-71: openOptionsPage() returns a promise and this call site ignored
      // it, so a rejected open (no options page in this build, a browser that
      // refuses the call) surfaced as an unhandled rejection and a button that
      // looked broken. Report it the way every other failure here is reported.
      try {
        await chrome.runtime.openOptionsPage();
      } catch (e) {
        toast('Could not open the settings page');
      }
    });
  });

  // P2 IMP-4: per-origin identity rotation - reset only the active tab's salt
  // and bfcache generation, so the user can escape a blocked session on one
  // site without invalidating logins elsewhere. Routes through the service
  // worker so the salt-change guard and tab-gen stamp are updated atomically.
  const rotateOrigin = $('rotateOriginBtn');
  if (rotateOrigin) {
    rotateOrigin.addEventListener('click', async function () {
      if (readFailed) {
        toast('Could not read your settings - reload the popup to try again');
        return;
      }
      if (!origin) {
        // GAP-33: this guard could never fire while originOf() answered
        // "chrome://extensions" for a chrome page. The control room already
        // words this refusal, so both pages use the one shared string.
        toast(rotationRefusalMessage('invalid-origin'));
        return;
      }
      rotateOrigin.disabled = true;
      try {
        const res = await chrome.runtime.sendMessage({ type: 'ROTATE_ORIGIN', origin: origin });
        if (!res || res.success !== true) {
          // CORE-06: word the refusal by its code, so "per-origin fingerprints
          // are off" says so instead of pointing at the diagnostics panel.
          toast(rotationRefusalMessage(res && res.code, host));
          rotateOrigin.disabled = false;
          return;
        }
        const reloaded = await reloadTab(tab && tab.id);
        toast('Identity reset for ' + host + (reloaded ? ' - tab reloaded' : ' - reload the page'));
        setTimeout(function () { window.close(); }, 900);
      } catch (e) {
        toast(rotationRefusalMessage('', host));
        rotateOrigin.disabled = false;
      }
    });
  }

  // IMP-67: the status cards are the slowest thing on the page and nothing binds
  // to them, so they load after every control is already listening.
  await loadDiagnostics();
  await loadRotation();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', main);
} else {
  // IP-45: a throw before the first paint used to leave the static
  // placeholder document in place with an unhandled rejection in a console
  // nobody has open. Report it on the page instead.
  main().catch(function (error) {
    console.error('[ShapeShift] popup init failed:', error);
    const toast = $('toast');
    if (toast) {
      toast.textContent = 'The popup could not be loaded';
      toast.classList.add('show');
    }
  });
}
