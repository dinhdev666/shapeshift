// Workstream D - rotation, salt-guard staleness and per-frame coverage.
//
// These are EXECUTED tests: the real background/service-worker.js and the real
// content/bootstrap.js run inside a node:vm context against a stub `chrome`,
// because both regressions in this area are invisible to a source grep. BUG-10
// loses a write only when an edit lands between an await and the write-back, and
// BUG-11 stamps the wrong generation only when a rotation lands between
// document_start and `complete`. A substring assertion passes with both bugs
// present, so the two hot spots are driven for real and the rest of the item
// (manifest flags, resolver shape, popup wiring) is pinned by source.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { clone, makeArea, settle } from '../lib/worker-stub.ts';

export const name = 'rotation + frames (WS-D)';

// GAP-79: a stored salt is adopted only when it is 32+ hex digits.
const LEGACY_SALT = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const ORIGIN_SALT = '00112233445566778899aabbccddeeff';

// Repository root, injected by the host harness (h.ROOT) at the start of run().
// The two loaders below read the real runtime files, so they need it before the
// per-item assertions begin.
let ROOT = '';

/**
 * Evaluate background/service-worker.js against a stub chrome API.
 * @param {object} seed - `{ local, session }` initial storage contents.
 * @returns {object} Harness handles.
 */
function loadServiceWorker (seed) {
  const initial = seed || {};
  const local = makeArea(initial.local);
  const session = makeArea(initial.session);
  let tabs = initial.tabs || [];
  const listeners = { message: [], updated: [], activated: [], removed: [], alarm: [] };
  const alarms = new Map();
  const badgeTexts = [];
  // Tab ids the worker asked to reload, in call order (GATE-04).
  const reloads = [];
  let cryptoCounter = 0;
  // Every chrome.browsingData.remove call, in call order (IMP-02).
  const wipes = [];
  const sandbox: Record<string, any> = {
    console: { log: function () { }, warn: function () { }, error: function () { }, info: function () { } },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    URL: URL,
    // IMP-89: a salt is minted from the CSPRNG only, so the realm needs one.
    // The bytes are deterministic - a counter, not the clock - so a rotation
    // stays reproducible while `randomSaltHex` still refuses a worker with no
    // CSPRNG at all.
    crypto: {
      getRandomValues: function (buffer) {
        cryptoCounter += 1;
        for (let i = 0; i < buffer.length; i++) buffer[i] = (cryptoCounter * 7 + i * 13) & 0xff;
        return buffer;
      }
    },
    chrome: {
      runtime: {
        onInstalled: { addListener: function () { } },
        onStartup: { addListener: function () { } },
        onMessage: { addListener: function (fn) { listeners.message.push(fn); } },
        getURL: function (path) { return 'chrome-extension://unit-test/' + path; }
      },
      storage: { local: local, session: session },
      alarms: {
        onAlarm: { addListener: function (fn) { listeners.alarm.push(fn); } },
        async clear (name) { alarms.delete(name); return true; },
        async create (name, options) { alarms.set(name, options); }
      },
      tabs: {
        onUpdated: { addListener: function (fn) { listeners.updated.push(fn); } },
        onActivated: { addListener: function (fn) { listeners.activated.push(fn); } },
        onRemoved: { addListener: function (fn) { listeners.removed.push(fn); } },
        // PROP-11: a per-origin rotation stamps every tab that is NOT at that
        // origin, so the stub has to be able to hand back a tab list.
        async query () { return clone(tabs); },
        async get (tabId) { return { id: tabId, url: 'https://rot.example/' }; },
        // GATE-04: this used to be an empty `async reload () { }`, so the BUG-11
        // assertion that "the guard reloads the stale tab" could not observe a
        // reload at all - it asserted `reloaded.length === 0` on an array nothing
        // ever wrote to, which stays true when the reload call is deleted. The
        // stub now records the tab id it was asked to reload.
        async reload (tabId) { reloads.push(tabId); }
      },
      action: {
        async setBadgeBackgroundColor () { },
        async setBadgeText (options) { badgeTexts.push(options.text); }
      },
      commands: { onCommand: { addListener: function () { } } },
      notifications: { async create () { } },
      // IMP-02: the origins a rotation hands to browsingData are recorded, not
      // discarded - the destructive half of the opt-in wipe is the part an
      // assertion has to be able to see.
      browsingData: {
        async remove (options, dataTypes) {
          wipes.push({ options: clone(options), dataTypes: clone(dataTypes) });
        }
      }
    }
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  runInContext(readFileSync(join(ROOT, 'build', 'background/service-worker.js'), 'utf8'), sandbox, {
    filename: 'service-worker.js'
  });
  return {
    local: local,
    session: session,
    listeners: listeners,
    alarms: alarms,
    badgeTexts: badgeTexts,
    reloads: reloads,
    wipes: wipes,
    // Top-level function declarations land on the context's global object, so
    // the worker's own functions are callable without exporting anything.
    api: function (name) { return sandbox[name]; },
    setTabs: function (next) { tabs = next; }
  };
}

/**
 * Evaluate content/bootstrap.js in a stub frame realm.
 * @param {object} [options] - Frame shape: origin, parent, referrer, storage.
 * @returns {object} Harness handles.
 */
function loadBootstrap (options) {
  const opts = options || {};
  const messages = [];
  const posted = [];
  const warns = [];
  const saltScopes = [];
  const parent = opts.parent === undefined ? null : opts.parent;
  const sandbox: Record<string, any> = {
    console: {
      log: function () { },
      error: function () { },
      warn: function () { warns.push(Array.prototype.join.call(arguments, ' ')); }
    },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    URL: URL,
    crypto: opts.noCrypto ? undefined : { getRandomValues: function (buffer) { return buffer; } },
    location: { origin: opts.origin === undefined ? 'https://page.example' : opts.origin },
    document: { referrer: opts.referrer || '' },
    chrome: {
      runtime: {
        lastError: undefined,
        sendMessage: function (message) { messages.push(message); return Promise.resolve({ success: true }); }
      },
      storage: {
        local: {
          get: function (keys, callback) { callback(opts.store || {}); }
        }
      }
    },
    ssLoadConfig: async function () {
      return Object.assign({ perOriginFingerprint: true, useStrongKDF: false, debug: !!opts.debug }, opts.config || {});
    },
    ssGetSalt: async function (scope) { saltScopes.push(scope); return 'unit-salt'; },
    ssHashString: function () { return 1; },
    ssDeriveSeed: function () { return 2; },
    ssCreatePRNG: function () { return function () { return 0.5; }; },
    ssDeriveSurfaceSeed: function () { return 3; }
  };
  sandbox.window = sandbox;
  if (parent !== null) {
    sandbox.parent = parent;
    sandbox.top = parent;
  }
  sandbox.postMessage = function (data, target) { posted.push({ data: data, target: target }); };
  createContext(sandbox);
  runInContext(readFileSync(join(ROOT, 'build', 'content/bootstrap.js'), 'utf8'), sandbox, {
    filename: 'bootstrap.js'
  });
  return {
    messages: messages,
    posted: posted,
    warns: warns,
    saltScopes: saltScopes,
    // ssReady is a promise from the vm realm; awaiting it from here works.
    ready: function () { return runInContext('globalThis.ssReady', sandbox); }
  };
}

/**
 * Evaluate popup/popup.js against a stub chrome so the popup's local rotation
 * fallback can be driven for real instead of grepped. The controller only boots
 * itself on DOMContentLoaded, so a `loading` document keeps main() out of the
 * way and leaves the helpers callable from the test.
 * @param {object} seed - Initial chrome.storage.local contents.
 * @param {Array<object>} tabs - Tabs the stub query hands back (with `active`).
 * @returns {object} Harness handles.
 */
function loadPopup (seed, tabs) {
  const store = Object.assign({}, clone(seed));
  const reloadedTabs = [];
  const sandbox: Record<string, any> = {
    console: { log: function () { }, warn: function () { }, error: function () { }, info: function () { } },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    URL: URL,
    document: { readyState: 'loading', addEventListener: function () { } },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: function () { return Promise.resolve({ success: true }); }
      },
      storage: {
        local: {
          get: function (keys, callback) {
            let out;
            if (keys === null || keys === undefined) {
              out = clone(store);
            } else {
              const list = Array.isArray(keys) ? keys : [keys];
              out = {};
              list.forEach(function (key) {
                if (Object.prototype.hasOwnProperty.call(store, key)) out[key] = clone(store[key]);
              });
            }
            if (typeof callback === 'function') { callback(out); return undefined; }
            return Promise.resolve(out);
          },
          set: function (items, callback) {
            Object.keys(items).forEach(function (key) { store[key] = clone(items[key]); });
            if (typeof callback === 'function') { callback(); return undefined; }
            return Promise.resolve();
          },
          remove: function (keys, callback) {
            const list = Array.isArray(keys) ? keys : [keys];
            list.forEach(function (key) { delete store[key]; });
            if (typeof callback === 'function') { callback(); return undefined; }
            return Promise.resolve();
          }
        }
      },
      tabs: {
        query: function (query) {
          const list = query && query.active ? tabs.filter(function (t) { return t.active === true; }) : tabs;
          return Promise.resolve(clone(list));
        },
        reload: function (tabId) { reloadedTabs.push(tabId); return Promise.resolve(); }
      }
    }
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  // The popup controller calls the helpers both pages share (toast, reloadTab,
  // formatCount, the site-settings delta), and popup.html loads them before
  // popup.js. The realm has to do the same or the controller runs against an
  // undefined global.
  ['ui/site-settings.js', 'ui/copy.js', 'ui/dom.js'].forEach(function (rel) {
    runInContext(readFileSync(join(ROOT, 'build', rel), 'utf8'), sandbox, { filename: rel });
  });
  runInContext(readFileSync(join(ROOT, 'build', 'popup/popup.js'), 'utf8'), sandbox, { filename: 'popup.js' });
  return {
    store: store,
    reloadedTabs: reloadedTabs,
    api: function (expression) { return runInContext(expression, sandbox); }
  };
}

/**
 * Suite entry point.
 * @param {object} h - Host harness (assert/section/read).
 * @returns {Promise<void>} Resolves when the suite finishes.
 */export async function run (h) {
  ROOT = h.ROOT;
  const assert = h.assert;
  const manifest = JSON.parse(h.read('manifest.json'));
  const workerSrc = h.read('background/service-worker.js');
  const bootstrapSrc = h.read('content/bootstrap.js');
  const popupSrc = h.read('popup/popup.js');
  const popupHtml = h.read('popup/popup.html');
  const popupCss = h.read('popup/popup.css');

  // ---------------------------------------------------------------------
  // IMP-01 - subframe coverage
  // ---------------------------------------------------------------------
  const entries = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
  const frameFlags = ['all_frames', 'match_about_blank', 'match_origin_as_fallback'];
  const isolated = entries.filter(function (cs) { return cs.world === 'ISOLATED'; })[0];
  const main = entries.filter(function (cs) { return cs.world === 'MAIN'; })[0];
  assert('IMP-01: the manifest declares both content-script worlds',
    !!isolated && !!main, 'ISOLATED=' + !!isolated + ' MAIN=' + !!main);
  assert('IMP-01: the ISOLATED entry runs in every frame',
    !!isolated && frameFlags.every(function (f) { return isolated[f] === true; }),
    isolated ? JSON.stringify(frameFlags.map(function (f) { return f + '=' + isolated[f]; })) : 'missing entry');
  // BUG-16/BUG-17: an opaque-origin frame (`about:blank`, `srcdoc`, `data:`) is
  // reached by the worker's `chrome.scripting.executeScript`, because Chromium
  // will not inject a `world: "MAIN"` content script into a document with an
  // opaque origin. The ISOLATED entry must therefore match every frame (it is
  // what asks for that injection), but the MAIN entry must NOT: with
  // `match_about_blank`/`match_origin_as_fallback` set there, Chromium injects a
  // SECOND copy of the injector into the same frame, and because the two copies
  // are separate evaluations with separate closures, the second one re-reads an
  // already-spoofed `navigator.hardwareConcurrency` and reports a core count one
  // `CORE_STEPS` step away from its own parent. Exactly one injector per frame.
  assert('IMP-01: the MAIN entry covers every real-URL frame',
    !!main && main.all_frames === true,
    main ? 'all_frames=' + main.all_frames : 'missing entry');
  const mainOwnsOpaque = !!main && (main.match_about_blank === true || main.match_origin_as_fallback === true);
  assert('IMP-01: only one injector reaches an opaque-origin frame',
    !mainOwnsOpaque,
    main ? JSON.stringify(['match_about_blank=' + main.match_about_blank,
      'match_origin_as_fallback=' + main.match_origin_as_fallback]) : 'missing entry');
  assert('IMP-01: the worker is what injects the opaque-origin frames',
    bootstrapSrc.indexOf("type: 'SS_INJECT_MAIN'") !== -1 &&
    workerSrc.indexOf("message.type === 'SS_INJECT_MAIN'") !== -1,
    'the MAIN entry no longer matches opaque frames, so the executeScript bridge is the only injector left');
  assert('IMP-01: the injector still loads at document_start',
    !!isolated && isolated.run_at === 'document_start' && !!main && main.run_at === 'document_start');

  // Executed: an opaque-origin frame (the case all_frames creates) resolves its
  // salt scope from the same-origin parent instead of throwing in core/salts.js.
  const sameOriginParent = { location: { origin: 'https://parent.example' } };
  const opaqueBoot = loadBootstrap({ origin: 'null', parent: sameOriginParent, debug: true });
  const opaqueEnv = await opaqueBoot.ready();
  assert('IMP-01: an opaque-origin frame derives from its same-origin parent',
    opaqueBoot.saltScopes[0] === 'https://parent.example', JSON.stringify(opaqueBoot.saltScopes));
  assert('IMP-01: the opaque frame builds an environment instead of failing',
    !!opaqueEnv && opaqueEnv.salt === 'unit-salt', String(opaqueEnv));
  assert('IMP-01: the MAIN-world handshake reaches an opaque frame',
    opaqueBoot.posted.length === 1 && opaqueBoot.posted[0].target === '*',
    JSON.stringify(opaqueBoot.posted.map(function (p) { return p.target; })));
  assert('IMP-01: the resolved scope is what the frame reports',
    bootstrapSrc.indexOf('const scope = resolveScope();') !== -1 &&
    bootstrapSrc.indexOf("getSalt(config.perOriginFingerprint ? scope : '')") !== -1 &&
    bootstrapSrc.indexOf('getSalt(config.perOriginFingerprint ? location.origin') === -1 &&
    bootstrapSrc.indexOf('deriveSeed(salt, location.origin)') === -1 &&
    bootstrapSrc.indexOf('ssDeriveStrongSeedAsync(salt, location.origin') === -1 &&
    bootstrapSrc.indexOf('const surfaceOrigin = config.perOriginFingerprint ? scope') !== -1,
    'bootstrap still scopes the salt/seed on location.origin');

  // Executed: a cross-origin parent is unreadable, so the referrer is used.
  const crossOriginParent = { get location () { throw new Error('cross-origin ancestor'); } };
  const referrerBoot = loadBootstrap({
    origin: 'null',
    parent: crossOriginParent,
    referrer: 'https://referrer.example/embedded'
  });
  await referrerBoot.ready();
  assert('IMP-01: a cross-origin parent falls back to the referrer origin',
    referrerBoot.saltScopes[0] === 'https://referrer.example', JSON.stringify(referrerBoot.saltScopes));
  assert('IMP-01: the resolver prefers ancestors before the referrer',
    bootstrapSrc.indexOf('window.parent') < bootstrapSrc.indexOf('document.referrer') &&
    bootstrapSrc.indexOf('function resolveScope') !== -1,
    'ancestor walk missing or ordered after the referrer');

  // BUG-16: `location.ancestorOrigins` is consulted before the ancestor walk,
  // because an opaque-origin frame cannot read its parent's location but can
  // read the origin it inherited. Order matters: the frame must not reach the
  // referrer fallback (which is empty for `srcdoc`) before this runs.
  assert('BUG-16: the resolver reads ancestorOrigins before walking window.parent',
    bootstrapSrc.indexOf('location.ancestorOrigins') !== -1 &&
    bootstrapSrc.indexOf('location.ancestorOrigins') < bootstrapSrc.indexOf('window.parent'),
    'ancestorOrigins missing or ordered after the ancestor walk');

  // ---------------------------------------------------------------------
  // IMP-18 - a failed bootstrap is reported, not swallowed
  // ---------------------------------------------------------------------
  const orphanBoot = loadBootstrap({ origin: 'null', parent: null, referrer: '', debug: true });
  const orphanEnv = await orphanBoot.ready();
  const orphanFailure = orphanBoot.messages.filter(function (m) { return m.type === 'SS_BOOTSTRAP_FAILED'; })[0];
  assert('IMP-18: an unresolvable scope still fails closed', orphanEnv === null, String(orphanEnv));
  assert('IMP-18: the frame reports the failure to the worker',
    !!orphanFailure && orphanFailure.reason === 'salt-scope-unresolved',
    JSON.stringify(orphanBoot.messages));
  assert('IMP-18: exactly one debug-gated console warning is emitted',
    orphanBoot.warns.length === 1 && orphanBoot.warns[0].indexOf('salt-scope-unresolved') !== -1,
    JSON.stringify(orphanBoot.warns));

  const noCryptoBoot = loadBootstrap({ origin: 'https://page.example', noCrypto: true });
  await noCryptoBoot.ready();
  const noCryptoFailure = noCryptoBoot.messages.filter(function (m) { return m.type === 'SS_BOOTSTRAP_FAILED'; })[0];
  assert('IMP-18: missing Web Crypto is classified separately',
    !!noCryptoFailure && noCryptoFailure.reason === 'crypto-unavailable',
    JSON.stringify(noCryptoBoot.messages));

  const quietBoot = loadBootstrap({ origin: 'null', parent: null, referrer: '', debug: false });
  await quietBoot.ready();
  assert('IMP-18: the warning stays behind the debug flag',
    quietBoot.warns.length === 0, JSON.stringify(quietBoot.warns));

  const diagWorker = loadServiceWorker({});
  const diagReplies = [];
  diagWorker.listeners.message.forEach(function (fn) {
    fn({ type: 'SS_BOOTSTRAP_FAILED', reason: 'salt-scope-unresolved', origin: 'https://broken.example' },
      { tab: { id: 11, url: 'https://broken.example/frame' } },
      function (reply) { diagReplies.push(reply); });
  });
  await settle();
  const diagnostics = diagWorker.session.store.ss_diagnostics;
  assert('IMP-18: the worker records the bootstrap failure in ss_diagnostics',
    !!diagnostics &&
    diagnostics.failedInstallers === 1 &&
    diagnostics.bootstrapFailureReason === 'salt-scope-unresolved',
    JSON.stringify(diagnostics));
  assert('IMP-18: the popup sees the failure as a failed installation',
    !!diagnostics && diagnostics.lastFailureOrigin === 'https://broken.example' &&
    diagWorker.badgeTexts.indexOf('!') !== -1,
    JSON.stringify({ origin: diagnostics && diagnostics.lastFailureOrigin, badges: diagWorker.badgeTexts }));
  assert('IMP-18: the worker answers the reporter',
    diagReplies.length === 1 && diagReplies[0].success === true, JSON.stringify(diagReplies));

  // ---------------------------------------------------------------------
  // BUG-10 - a rotation must not revert a concurrent edit (executed)
  // ---------------------------------------------------------------------
  const ORIGIN = 'https://rot.example';
  const oldStamp = new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString();
  const concurrentWorker = loadServiceWorker({
    local: {
      ssConfig: { autoRotateFingerprint: false },
      ss_site_settings: {
        [ORIGIN]: { rotationHours: 0.5, lastRotation: oldStamp, persona: 'mac', enabled: true }
      },
      ss_rotation_info: { lastRotation: oldStamp, rotationCount: 0 }
    }
  });
  let editLanded: boolean = false;
  concurrentWorker.local.onCall = function (op, keys) {
    if (editLanded) return;
    // CORE-14: a per-origin rotation writes an explicit salt override (the
    // derived value would be identical if the key were merely removed), so the
    // concurrent edit is injected on that write.
    if (op !== 'set' || !Array.isArray(keys) || keys.indexOf('ss_salt:' + ORIGIN) === -1) return;
    // A popup persona change that lands exactly while the rotation is awaiting
    // storage - the window the old write-back silently discarded.
    editLanded = true;
    const settings = concurrentWorker.local.store.ss_site_settings;
    settings[ORIGIN] = Object.assign({}, settings[ORIGIN], { persona: 'windows' });
  };
  await concurrentWorker.api('checkAndRotateFingerprint')();
  await settle();
  const rotatedEntry = concurrentWorker.local.store.ss_site_settings[ORIGIN];
  assert('BUG-10: the concurrent rotation actually ran',
    (editLanded as boolean) === true && typeof concurrentWorker.local.store['ss_salt:' + ORIGIN] === 'string',
    JSON.stringify({ editLanded: editLanded, salt: concurrentWorker.local.store['ss_salt:' + ORIGIN] }));
  assert('BUG-10: the concurrent persona edit survives the rotation',
    !!rotatedEntry && rotatedEntry.persona === 'windows', JSON.stringify(rotatedEntry));
  assert('BUG-10: the rotation timestamp is still recorded',
    !!rotatedEntry && typeof rotatedEntry.lastRotation === 'string' && rotatedEntry.lastRotation !== oldStamp,
    JSON.stringify(rotatedEntry && rotatedEntry.lastRotation));
  assert('BUG-10: the fields the rotation does not own are untouched',
    !!rotatedEntry && rotatedEntry.rotationHours === 0.5 && rotatedEntry.enabled === true,
    JSON.stringify(rotatedEntry));
  // IMP-03: both scheduled write-backs used to be open-coded
  // `readSiteSettingsMap()` → merge one field → `set(whole map)` blocks inside
  // this loop. They now run through the canonical `mutateSiteSetting()` mutator,
  // and the post-rotation one always writes a fresh timestamp from the entry the
  // mutator reads INSIDE the settings queue - which is what keeps the concurrent
  // edit above. The assertion pins that shape, because the guarantee moves with
  // it: an open-coded block could reintroduce the pre-rotation snapshot.
  const loopBody = workerSrc.slice(
    workerSrc.indexOf('async function checkAndRotateFingerprint()'),
    workerSrc.indexOf('async function setupRotationAlarm()')
  );
  assert('BUG-10: the loop rebuilds from the freshly-read entry',
    workerSrc.indexOf('function stampLastRotation (entry)') !== -1 &&
    /return Object\.assign\(\{\}, entry, \{ lastRotation: new Date\(\)\.toISOString\(\) \}\);/.test(workerSrc) &&
    (loopBody.match(/mutateSiteSetting\(origin, /g) || []).length === 2 &&
    workerSrc.indexOf('const latestEntry = latestSettings[origin];') === -1,
    'the loop still merges the pre-rotation snapshot');

  // Three concurrent global rotations: the queue must not lose an increment.
  const queueWorker = loadServiceWorker({
    local: {
      ssConfig: { autoRotateFingerprint: false, reloadTabsOnRotation: false, notifyOnRotation: false },
      ss_rotation_info: { lastRotation: oldStamp, rotationCount: 2 }
    }
  });
  await Promise.all([
    queueWorker.api('rotateFingerprintNow')(),
    queueWorker.api('rotateFingerprintNow')(),
    queueWorker.api('rotateFingerprintNow')()
  ]);
  await settle();
  assert('BUG-10: three concurrent rotations advance rotationCount by three',
    queueWorker.local.store.ss_rotation_info.rotationCount === 5,
    String(queueWorker.local.store.ss_rotation_info.rotationCount));
  assert('BUG-10: three concurrent rotations advance the salt generation by three',
    queueWorker.local.store.ss_salt_generation === 3,
    String(queueWorker.local.store.ss_salt_generation));

  // The sweep is the other whole-map write: it must not resurrect a resumed site.
  const sweepWorker = loadServiceWorker({
    local: {
      ss_site_settings: {
        'https://lapsed.example': { enabled: false, pausedUntil: new Date(Date.now() - 60000).toISOString(), reason: 'Paused 1h' },
        'https://other.example': { rotationHours: 6, lastRotation: oldStamp, persona: 'linux' }
      }
    }
  });
  let sweptResume = false;
  sweepWorker.local.onCall = function (op, keys) {
    if (sweptResume || op !== 'get' || !Array.isArray(keys) || keys.indexOf('ss_site_settings') === -1) return;
    sweptResume = true;
    // A user resuming another site while the sweep is between its read and its
    // write. The old sweep wrote its whole stale snapshot back over this.
    const settings = sweepWorker.local.store.ss_site_settings;
    settings['https://other.example'] = Object.assign({}, settings['https://other.example'], { rotationHours: 1 });
  };
  await sweepWorker.api('sweepExpiredPauses')();
  await settle();
  const sweptStore = sweepWorker.local.store.ss_site_settings;
  assert('BUG-10: the sweep clears a lapsed pause',
    !sweptStore['https://lapsed.example'] || sweptStore['https://lapsed.example'].enabled !== false,
    JSON.stringify(sweptStore['https://lapsed.example']));
  assert('BUG-10: the sweep keeps an edit that landed mid-sweep',
    !!sweptStore['https://other.example'] && sweptStore['https://other.example'].rotationHours === 1,
    JSON.stringify(sweptStore['https://other.example']));
  assert('BUG-10: the sweep re-reads immediately before writing',
    /async function sweepExpiredPauses[\s\S]*?enqueueSiteSettingsWrite\(async function[\s\S]*?const latest = await readSiteSettingsMap\(\)[\s\S]*?chrome\.storage\.local\.set\(\{ ss_site_settings: latest \}\)/
      .test(workerSrc),
    'the sweep still writes back the snapshot it read before the scan');

  // ---------------------------------------------------------------------
  // BUG-11 - a tab that loads across a rotation is stale (executed)
  // ---------------------------------------------------------------------
  const TAB_ID = 7;
  const genWorker = loadServiceWorker({ local: { ss_salt_generation: 5 } });
  const fireUpdated = function (tabId, changeInfo) {
    genWorker.listeners.updated.forEach(function (fn) { fn(tabId, changeInfo); });
  };
  const fireMessage = function (message, sender) {
    genWorker.listeners.message.forEach(function (fn) { fn(message, sender, function () { }); });
  };

  // document_start at generation 5: bootstrap reports the generation it used.
  fireUpdated(TAB_ID, { status: 'loading' });
  await settle();
  fireMessage({ type: 'SS_TAB_READY', generation: 5 }, { tab: { id: TAB_ID, url: 'https://rot.example/' } });
  await settle();
  assert('BUG-11: the reported generation is stamped verbatim',
    genWorker.session.store['ss_tab_gen_' + TAB_ID] === 5,
    String(genWorker.session.store['ss_tab_gen_' + TAB_ID]));
  // A rotation lands before the page finishes loading.
  genWorker.local.store.ss_salt_generation = 6;
  fireUpdated(TAB_ID, { status: 'complete' });
  await settle();
  assert('BUG-11: a tab that loaded across a rotation is stale',
    (await genWorker.api('isTabStale')(TAB_ID)) === true,
    'stamp=' + String(genWorker.session.store['ss_tab_gen_' + TAB_ID]));
  assert('BUG-11: complete does not overwrite the reported stamp',
    genWorker.session.store['ss_tab_gen_' + TAB_ID] === 5,
    String(genWorker.session.store['ss_tab_gen_' + TAB_ID]));

  // The generator advanced past the tab's identity, so the guard reloads it.
  // GATE-04: the assertion below is the one the audit found vacuous - it named a
  // reload and asserted an array that nothing ever populated. The stub records
  // the tab id now, so the check is that the guard called chrome.tabs.reload for
  // exactly this tab, exactly once, and that the reload did not rewrite the stamp
  // it is comparing against.
  genWorker.reloads.length = 0;
  genWorker.listeners.activated.forEach(function (fn) { fn({ tabId: TAB_ID }); });
  await settle();
  assert('BUG-11: the guard reloads the stale tab on activation',
    genWorker.reloads.length === 1 && genWorker.reloads[0] === TAB_ID &&
      genWorker.session.store['ss_tab_gen_' + TAB_ID] === 5,
    'reloads=' + JSON.stringify(genWorker.reloads) +
      ' stamp=' + String(genWorker.session.store['ss_tab_gen_' + TAB_ID]));

  // Fallback: a tab whose bootstrap never reported (paused page, failure) must
  // still be stamped at `complete`, or every activation would reload it.
  const NO_REPORT_TAB = 8;
  fireUpdated(NO_REPORT_TAB, { status: 'loading' });
  await settle();
  fireUpdated(NO_REPORT_TAB, { status: 'complete' });
  await settle();
  assert('BUG-11: a page with no report still gets stamped at complete',
    genWorker.session.store['ss_tab_gen_' + NO_REPORT_TAB] === 6,
    String(genWorker.session.store['ss_tab_gen_' + NO_REPORT_TAB]));
  assert('BUG-11: an unreported page is not treated as stale',
    (await genWorker.api('isTabStale')(NO_REPORT_TAB)) === false);

  // An unknown generation is handled gracefully: the live counter, never NaN.
  const ANON_TAB = 9;
  fireUpdated(ANON_TAB, { status: 'loading' });
  await settle();
  fireMessage({ type: 'SS_TAB_READY' }, { tab: { id: ANON_TAB, url: 'https://rot.example/' } });
  await settle();
  assert('BUG-11: a missing generation falls back to the live counter',
    genWorker.session.store['ss_tab_gen_' + ANON_TAB] === 6,
    String(genWorker.session.store['ss_tab_gen_' + ANON_TAB]));

  // The page must report the generation it derived under, not one it guessed.
  const genBoot = loadBootstrap({ origin: 'https://page.example', store: { ss_salt_generation: 4 } });
  await genBoot.ready();
  const tabReady = genBoot.messages.filter(function (m) { return m.type === 'SS_TAB_READY'; })[0];
  assert('BUG-11: the page reports its derived generation',
    !!tabReady && tabReady.generation === 4, JSON.stringify(tabReady));
  const genBootMissing = loadBootstrap({ origin: 'https://page.example', store: {} });
  await genBootMissing.ready();
  const tabReadyMissing = genBootMissing.messages.filter(function (m) { return m.type === 'SS_TAB_READY'; })[0];
  assert('BUG-11: an unstamped profile reports null instead of a guess',
    !!tabReadyMissing && tabReadyMissing.generation === null, JSON.stringify(tabReadyMissing));
  assert('BUG-11: the worker no longer samples storage at complete',
    workerSrc.indexOf('async function stampTabIfUnreported') !== -1 &&
    !/function stampTab \(/.test(workerSrc),
    'the unconditional complete-time stamp is back');

  // ---------------------------------------------------------------------
  // BUG-13 (popup half) - a lapsed timed pause is protection ON
  // ---------------------------------------------------------------------
  // P-11: this used to pin `typeof globalThis.ssOriginEnabled === 'function'`,
  // a readiness check for the popup's own copy of the rule. The copy was an
  // unreachable fallback - popup.html loads core/config.js first - so P-11
  // deleted it, and the popup now delegates through one thin wrapper instead of
  // re-deriving "is this origin protected?". The assertion follows the
  // delegation, because that is the behaviour BUG-13 needs: a lapsed
  // pausedUntil must count as resumed.
  assert('BUG-13: the popup asks the shared pause-aware predicate',
    /function originEnabled \(entry\) \{\s*return globalThis\.ssOriginEnabled\(entry\);/.test(popupSrc) &&
    popupSrc.indexOf('originEnabled(siteEntry)') !== -1,
    'the popup still reads entry.enabled directly');
  assert('BUG-13: the popup no longer decides from entry.enabled alone',
    popupSrc.indexOf('siteEntry ? siteEntry.enabled !== false : true') === -1,
    'the enabled/disabled test is back');
  assert('P-11: the popup carries no local copy of the origin-enabled rule',
    !/entry \? entry\.enabled !== false : true/.test(popupSrc),
    'a second definition of "is this origin protected?" is back');
  assert('BUG-13: an indefinite pause drops a stale pausedUntil',
    /store\[origin\] = Object\.assign\(\{\}, store\[origin\] \|\| \{\},[\s\S]{0,600}delete store\[origin\]\.pausedUntil;/.test(popupSrc),
    'the pause path can inherit a lapsed deadline');

  // ---------------------------------------------------------------------
  // IMP-07 / IMP-08 (popup half)
  // ---------------------------------------------------------------------
  assert('IMP-07: the site toggle has an accessible name',
    /id="siteToggle"[^>]*aria-label="[^"]+"/.test(popupHtml),
    'the checkbox still has no aria-label');
  assert('IMP-07: the switch paints hover, active and focus-visible states',
    popupCss.indexOf('.switch:hover .switch-track') !== -1 &&
    popupCss.indexOf('.switch:active .switch-thumb') !== -1 &&
    popupCss.indexOf('.switch input:focus-visible + .switch-track') !== -1,
    'a switch state is missing');
  // POPUP-02: the popup footer ("Local only - nothing leaves the browser" /
  // Repository) is gone - it cost a row of the 380x600 budget to repeat a claim
  // the Options page states in full. The link's focus styles go with it, and the
  // claim itself has to still be readable somewhere.
  assert('POPUP-02: the popup carries no footer row',
    popupHtml.indexOf('class="footer') === -1 &&
    popupCss.indexOf('.footer-link') === -1,
    'the footer row is back without a row of the vertical budget for it');
  assert('POPUP-02: the "stays local" claim survives on the Options page',
    h.read('options/options.html').indexOf('Local only, never uploaded') !== -1,
    'the popup dropped the claim and nothing else states it');
  assert('IMP-07: the popup still respects reduced motion',
    /@media \(prefers-reduced-motion: reduce\)/.test(popupCss),
    'the reduced-motion block is gone');
  assert('IMP-08: the storage helpers read chrome.runtime.lastError',
    (popupSrc.match(/chrome\.runtime\.lastError/g) || []).length >= 2,
    'a helper still resolves success unconditionally');
  assert('IMP-08: a failed write is not reported as success',
    popupSrc.indexOf('const saved = await storageSet(') !== -1 &&
    popupSrc.indexOf('if (!saved)') !== -1 &&
    popupSrc.indexOf('storageErrorMessage()') !== -1,
    'the callers still ignore the write result');

  // ---------------------------------------------------------------------
  // SHAPE-24 - a refused scheduled per-origin rotation reaches Diagnostics
  // ---------------------------------------------------------------------
  const REFUSED_A = 'https://refused-a.example';
  const REFUSED_B = 'https://refused-b.example';
  const refusedWorker = loadServiceWorker({
    local: {
      ssConfig: { autoRotateFingerprint: false, perOriginFingerprint: false },
      ss_site_settings: {
        [REFUSED_A]: { rotationHours: 0.5, lastRotation: oldStamp },
        [REFUSED_B]: { rotationHours: 0.5, lastRotation: oldStamp }
      }
    }
  });
  await refusedWorker.api('checkAndRotateFingerprint')();
  await settle();
  const refusedDiagnostics = refusedWorker.session.store.ss_diagnostics;
  assert('SHAPE-24: a scheduled per-origin failure lands in ss_diagnostics',
    !!refusedDiagnostics && typeof refusedDiagnostics.lastWorkerError === 'string' &&
    refusedDiagnostics.lastWorkerError.indexOf(REFUSED_A) !== -1,
    JSON.stringify(refusedDiagnostics));
  assert('SHAPE-24: the diagnostic is timestamped like every other worker error',
    !!refusedDiagnostics && /^\d{4}-\d{2}-\d{2}T/.test(String(refusedDiagnostics.lastWorkerErrorAt)),
    JSON.stringify(refusedDiagnostics && refusedDiagnostics.lastWorkerErrorAt));
  // per-origin-disabled refuses every origin identically, so the sweep stops
  // after the first refusal instead of logging one line per origin per tick.
  assert('SHAPE-24: a disabled-mode refusal stops the sweep instead of repeating',
    !!refusedDiagnostics && refusedDiagnostics.lastWorkerError.indexOf(REFUSED_B) === -1,
    JSON.stringify(refusedDiagnostics && refusedDiagnostics.lastWorkerError));

  // ---------------------------------------------------------------------
  // SHAPE-18 - the popup's local fallback rotation keeps the contract
  // ---------------------------------------------------------------------
  const FALLBACK_GEN = 3;
  /**
   * Seed one popup whose storage already holds salts and a rotation counter.
   * @returns {object} Popup harness.
   */
  function fallbackSeed () {
    return {
      ss_salt_generation: FALLBACK_GEN,
      ss_salt: LEGACY_SALT,
      'ss_salt:https://rot.example': ORIGIN_SALT,
      ss_rotation_info: { lastRotation: oldStamp, rotationCount: 1 },
      // IP-50: the per-origin salt keys are derived from the origins the popup
      // already knows, so the seed names the origin twice - once as a setting
      // and once as a protected origin - exactly as a live profile does.
      ss_site_settings: { 'https://rot.example': { rotationHours: 8 } },
      ss_stats: { sitesProtectedArray: ['https://rot.example'] }
    };
  }
  const fallbackPopup = loadPopup(fallbackSeed(), [
    { id: 1, url: 'https://one.example/', active: true },
    { id: 2, url: 'https://two.example/', active: false }
  ]);
  const fallbackResult = await fallbackPopup.api('runFallbackRotation')({ reloadTabsOnRotation: false });
  // IP-49: both keys belong to the worker (AGENTS.md §6). The page-local
  // fallback used to read-modify-write them, which is the second writer the
  // contract exists to prevent.
  assert('IP-49: the fallback rotation leaves ss_salt_generation to the worker',
    fallbackPopup.store.ss_salt_generation === FALLBACK_GEN,
    String(fallbackPopup.store.ss_salt_generation));
  assert('IP-49: the fallback rotation leaves ss_rotation_info to the worker',
    JSON.stringify(fallbackPopup.store.ss_rotation_info) ===
      JSON.stringify({ lastRotation: oldStamp, rotationCount: 1 }),
    JSON.stringify(fallbackPopup.store.ss_rotation_info));
  // IP-50: the key list is derived, never read out of the whole area.
  assert('IP-50: the fallback rotation removes every salt it can name, per-origin ones included',
    !Object.prototype.hasOwnProperty.call(fallbackPopup.store, 'ss_salt') &&
    !Object.prototype.hasOwnProperty.call(fallbackPopup.store, 'ss_salt:https://rot.example'),
    JSON.stringify(Object.keys(fallbackPopup.store)));
  assert('IP-50: the popup never reads the whole storage area to find salt keys',
    popupSrc.indexOf('chrome.storage.local.get(null)') === -1 &&
    popupSrc.indexOf('async function rotationSaltKeys') !== -1,
    'the fallback still pulls every key into the popup');
  assert('SHAPE-18: the fallback rotation honours reloadTabsOnRotation: false',
    fallbackResult.reloaded === 0 && fallbackPopup.reloadedTabs.length === 0,
    JSON.stringify(fallbackPopup.reloadedTabs));
  assert('SHAPE-18: the fallback rotation keeps no history log',
    !Object.prototype.hasOwnProperty.call(fallbackPopup.store, 'ss_rotation_history'),
    JSON.stringify(Object.keys(fallbackPopup.store)));

  // The generation is the worker's, and a worker rotation is what makes a tab
  // stamped before it stale - the bfcache restore re-derives.
  const STALE_TAB = 31;
  const afterFallback = loadServiceWorker({
    local: fallbackPopup.store,
    session: { ['ss_tab_gen_' + STALE_TAB]: FALLBACK_GEN }
  });
  await afterFallback.api('rotateFingerprintNow')();
  await settle();
  assert('SHAPE-18: a tab stamped before a rotation is stale afterwards',
    (await afterFallback.api('isTabStale')(STALE_TAB)) === true,
    'stamp=' + FALLBACK_GEN + ' generation=' + String(afterFallback.local.store.ss_salt_generation));
  assert('SHAPE-18: the worker, not the page, moved the generation',
    afterFallback.local.store.ss_salt_generation === FALLBACK_GEN + 1,
    String(afterFallback.local.store.ss_salt_generation));

  // The reload scope is the same contract the worker and the Options page keep.
  const activePopup = loadPopup(fallbackSeed(), [
    { id: 1, url: 'https://one.example/', active: true },
    { id: 2, url: 'https://two.example/', active: false }
  ]);
  const activeResult = await activePopup.api('runFallbackRotation')({ rotationReloadScope: 'active' });
  assert('SHAPE-18: the fallback reloads only the active tab by default',
    activeResult.reloaded === 1 && JSON.stringify(activePopup.reloadedTabs) === '[1]',
    JSON.stringify(activePopup.reloadedTabs));
  const allPopup = loadPopup(fallbackSeed(), [
    { id: 1, url: 'https://one.example/', active: true },
    { id: 2, url: 'https://two.example/', active: false }
  ]);
  const allResult = await allPopup.api('runFallbackRotation')({ rotationReloadScope: 'all' });
  assert('SHAPE-18: rotationReloadScope all is the opt-in way to reload every tab',
    allResult.reloaded === 2 && JSON.stringify(allPopup.reloadedTabs) === '[1,2]',
    JSON.stringify(allPopup.reloadedTabs));
  assert('SHAPE-18: the reset handler routes through the shared fallback helper',
    popupSrc.indexOf('const fallback = await runFallbackRotation(config);') !== -1 &&
    popupSrc.indexOf('chrome.tabs.query({});\n          for (const t of tabs)') === -1,
    'the reset path still reloads every tab itself');

  // =====================================================================
  // PROP-11 - a per-origin rotation writes its stamps through the chain
  // =====================================================================
  h.section('PROP-11: the per-origin stamp write joins the per-tab chain');
  {
    // The rotation re-stamps every tab that is NOT at the rotated origin so its
    // blast radius stays at one site. Those stamps used to go out as one bare
    // `chrome.storage.session.set(...)`, while a tab's own SS_TAB_READY write ran
    // through `queueTabStamp`. A report already in flight when the rotation wrote
    // therefore landed LAST and put the OLD generation back - so the unrelated
    // tab read as stale and was reloaded for a rotation that never touched it.
    const propsWorker = loadServiceWorker({
      local: {
        ssConfig: { perOriginFingerprint: true },
        ss_salt_generation: 1,
        ss_site_settings: {}
      },
      session: {},
      tabs: [
        { id: 1, url: 'https://other.example/' },
        { id: 2, url: 'https://rot.example/' }
      ]
    });
    await settle();

    // Hold the tab's report write "in flight": everything the rotation queues for
    // this tab has to wait behind it, exactly as the real chain would.
    const realSet = propsWorker.session.set;
    let releaseReport = null;
    const reportInFlight = new Promise(function (resolve) { releaseReport = resolve; });
    let heldOnce = false;
    propsWorker.session.set = async function (items) {
      const keys = Object.keys(items);
      if (!heldOnce && keys.indexOf('ss_tab_gen_1') !== -1) {
        heldOnce = true;
        await reportInFlight;
      }
      return realSet.call(propsWorker.session, items);
    };

    const report = propsWorker.api('handleTabReady')(1, 1);
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
    const rotation = propsWorker.api('rotateOriginSalt')('https://rot.example');
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
    releaseReport();
    await Promise.all([report, rotation]);
    await settle();

    const stamp = propsWorker.session.store.ss_tab_gen_1;
    assert('PROP-11: a report that was in flight does not undo the rotation stamp',
      stamp === 2,
      'the unrelated tab is stamped ' + JSON.stringify(stamp) + ' instead of the new generation 2');
    assert('PROP-11: the unrelated tab is not stale after the rotation',
      (await propsWorker.api('isTabStale')(1)) === false,
      JSON.stringify(propsWorker.session.store));
    assert('PROP-11: the rotated origin’s own tab is left behind on purpose',
      !Object.prototype.hasOwnProperty.call(propsWorker.session.store, 'ss_tab_gen_2'),
      JSON.stringify(propsWorker.session.store));

    // The value rule is unchanged: a tab already stale from an EARLIER rotation
    // must stay stale rather than be declared current by this one.
    const staleWorker = loadServiceWorker({
      local: { ssConfig: { perOriginFingerprint: true }, ss_salt_generation: 4 },
      session: { ss_tab_gen_1: 2 },
      tabs: [{ id: 1, url: 'https://other.example/' }]
    });
    await settle();
    await staleWorker.api('rotateOriginSalt')('https://rot.example');
    await settle();
    assert('PROP-11: a tab stale from an earlier rotation is still not re-stamped',
      staleWorker.session.store.ss_tab_gen_1 === 2,
      JSON.stringify(staleWorker.session.store));
  }

  // =====================================================================
  // PROP-16 - the sweep does not resurrect a deleted site entry
  // =====================================================================
  h.section('PROP-16: a rotation timestamp never recreates a removed origin');
  {
    // The scheduled sweep records `lastRotation` on the site entry after the
    // rotation. It merged into `latestSettings[origin] || {}`, so an origin whose
    // entry was deleted while the rotation was queued came back as a phantom
    // `{ lastRotation }` row in Options -> Sites - a site the user had just
    // removed, reading as protected again. SHAPE-20's rule (no entry, no merge)
    // now applies here too.
    const sweepWorker = loadServiceWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: {
          'https://rot.example': {
            rotationHours: 0.5,
            lastRotation: new Date(Date.now() - 8 * 3600 * 1000).toISOString()
          }
        },
        ss_rotation_info: { lastRotation: new Date(Date.now() - 8 * 3600 * 1000).toISOString(), rotationCount: 0 }
      }
    });
    let cleared: boolean = false;
    sweepWorker.local.onCall = function (op, keys) {
      if (cleared) return;
      if (op !== 'set' || !Array.isArray(keys) || keys.indexOf('ss_salt:https://rot.example') === -1) return;
      // The user removes the site from Options at the moment the rotation starts.
      cleared = true;
      delete sweepWorker.local.store.ss_site_settings['https://rot.example'];
    };
    await sweepWorker.api('checkAndRotateFingerprint')();
    await settle();
    const afterSweep = sweepWorker.local.store.ss_site_settings || {};
    assert('PROP-16: the sweep rotated the origin it was asked to rotate',
      (cleared as boolean) === true &&
      typeof sweepWorker.local.store['ss_salt:https://rot.example'] === 'string',
      JSON.stringify({ cleared: cleared, keys: Object.keys(sweepWorker.local.store) }));
    assert('PROP-16: a cleared entry is not recreated as a phantom rotation row',
      !Object.prototype.hasOwnProperty.call(afterSweep, 'https://rot.example'),
      JSON.stringify(afterSweep));

    // A whole-map clear is the same case one level up: nothing may be written.
    const mapWorker = loadServiceWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: {
          'https://rot.example': {
            rotationHours: 0.5,
            lastRotation: new Date(Date.now() - 8 * 3600 * 1000).toISOString()
          }
        }
      }
    });
    let mapCleared: boolean = false;
    mapWorker.local.onCall = function (op, keys) {
      if (mapCleared) return;
      if (op !== 'set' || !Array.isArray(keys) || keys.indexOf('ss_salt:https://rot.example') === -1) return;
      mapCleared = true;
      delete mapWorker.local.store.ss_site_settings;
    };
    await mapWorker.api('checkAndRotateFingerprint')();
    await settle();
    assert('PROP-16: a cleared map is not rebuilt from an empty object',
      (mapCleared as boolean) === true && mapWorker.local.store.ss_site_settings === undefined,
      JSON.stringify(mapWorker.local.store.ss_site_settings));

    // A live entry still gets its timestamp, or the schedule would measure from
    // the stale value for ever.
    const liveWorker = loadServiceWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: {
          'https://rot.example': {
            rotationHours: 0.5,
            lastRotation: new Date(Date.now() - 8 * 3600 * 1000).toISOString(),
            persona: 'mac'
          }
        }
      }
    });
    await liveWorker.api('checkAndRotateFingerprint')();
    await settle();
    const liveEntry = (liveWorker.local.store.ss_site_settings || {})['https://rot.example'];
    assert('PROP-16: a live entry still receives the rotation timestamp',
      !!liveEntry && typeof liveEntry.lastRotation === 'string' && liveEntry.persona === 'mac',
      JSON.stringify(liveEntry));
  }

  // =====================================================================
  // R3-12 - a schedule with no timestamp is anchored once, then fires
  // =====================================================================
  h.section('R3-12: a schedule without a timestamp is anchored instead of hanging');
  {
    // The origin Options writes when the user picks an interval has
    // `rotationHours` and no `lastRotation` (and an imported entry could lose it
    // - see R3-14). The checker re-anchored the missing timestamp to `now` on
    // every tick, so `now - anchor` was 0 for ever and the site NEVER rotated,
    // while `getRotationStatus` promised `now + interval` - the countdown the
    // popup renders and the user watches slide. Anchor once, skip that tick.
    const w = loadServiceWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: { 'https://sched.example': { rotationHours: 0.5, persona: 'mac' } }
      }
    });
    await w.api('checkAndRotateFingerprint')();
    await settle();
    const anchored = (w.local.store.ss_site_settings || {})['https://sched.example'];
    assert('R3-12: the first tick anchors the missing timestamp and does not rotate',
      !!anchored && typeof anchored.lastRotation === 'string' &&
      Number.isFinite(Date.parse(anchored.lastRotation)) &&
      anchored.persona === 'mac' &&
      w.local.store['ss_salt:https://sched.example'] === undefined,
      JSON.stringify({ entry: anchored, salt: w.local.store['ss_salt:https://sched.example'] }));

    // Measure from the anchor: age it past the interval and the rotation runs.
    const settings = w.local.store.ss_site_settings;
    settings['https://sched.example'] = Object.assign({}, settings['https://sched.example'], {
      lastRotation: new Date(Date.now() - 8 * 3600 * 1000).toISOString()
    });
    await w.api('checkAndRotateFingerprint')();
    await settle();
    const rotatedSalt = w.local.store['ss_salt:https://sched.example'];
    const rotatedEntry = (w.local.store.ss_site_settings || {})['https://sched.example'];
    assert('R3-12: a lapsed interval rotates and re-stamps the schedule',
      typeof rotatedSalt === 'string' && !!rotatedEntry &&
      rotatedEntry.rotationHours === 0.5 && rotatedEntry.persona === 'mac',
      JSON.stringify({ salt: rotatedSalt, entry: rotatedEntry }));

    // A third tick must not rotate again: the anchor is fresh.
    await w.api('checkAndRotateFingerprint')();
    await settle();
    assert('R3-12: an immediate second tick does not rotate twice',
      w.local.store['ss_salt:https://sched.example'] === rotatedSalt,
      JSON.stringify(w.local.store['ss_salt:https://sched.example']));
  }

  // =====================================================================
  // IMP-02 - the unattended rotation spares a paused origin
  // =====================================================================
  h.section('IMP-02: an unattended rotation spares the origins the user paused');
  {
    // The alarm path is the one that runs with nobody watching, and it used to
    // hand every key of ss_site_settings to chrome.browsingData.remove: pausing
    // a site from the popup signed the user out of it on the next rotation.
    const pausedWorker = loadServiceWorker({
      local: {
        ssConfig: {
          autoRotateFingerprint: true,
          rotationIntervalHours: 6,
          clearSiteDataOnRotation: true,
          notifyOnRotation: false,
          reloadTabsOnRotation: false
        },
        ss_stats: {
          sitesProtectedArray: ['https://paused.example', 'https://live.example'],
          sitesProtected: 2
        },
        ss_site_settings: {
          'https://paused.example': { enabled: false, reason: 'Paused from popup' },
          'https://live.example': { enabled: true }
        },
        ss_rotation_info: { lastRotation: new Date(0).toISOString(), rotationCount: 0 }
      }
    });
    await pausedWorker.api('checkAndRotateFingerprint')();
    await settle();
    const origins = (pausedWorker.wipes[0] || { options: {} }).options.origins || [];
    assert('IMP-02: the rotation wiped exactly the protected origins',
      pausedWorker.wipes.length === 1 && origins.length === 1 &&
      origins[0] === 'https://live.example',
      JSON.stringify(pausedWorker.wipes));
    assert('IMP-02: the paused origin kept its cookies and storage',
      origins.indexOf('https://paused.example') === -1, JSON.stringify(origins));
  }

  // =====================================================================
  // IP-41 - the alarm is armed at half the interval it must guarantee
  // =====================================================================
  h.section('IP-41: two fires inside one interval plus delta rotate once');
  {
    const HOUR = 60 * 60 * 1000;
    const w = loadServiceWorker({
      local: {
        ssConfig: {
          autoRotateFingerprint: true,
          rotationIntervalHours: 24,
          reloadTabsOnRotation: false,
          notifyOnRotation: false
        },
        ss_salt: LEGACY_SALT,
        ss_rotation_info: { lastRotation: new Date(0).toISOString(), rotationCount: 0 },
        ss_site_settings: {}
      },
      session: {}
    });
    const fire = async function () {
      const alarm = w.listeners.alarm[0];
      await alarm({ name: 'fingerprint-rotation-check' });
      await settle();
    };
    const count = function () {
      const info = w.local.store.ss_rotation_info || {};
      return Number(info.rotationCount) || 0;
    };

    // Fire one: the interval has not elapsed, so nothing may rotate.
    w.local.store.ss_rotation_info = { lastRotation: new Date().toISOString(), rotationCount: 0 };
    await fire();
    assert('IP-41: a fire at the start of the interval does not rotate', count() === 0, 'count=' + count());

    // Fire two: delta (5 ms before the interval elapses) is the case the old
    // whole-interval period lost - the check skipped and the next fire was a
    // whole interval later, so 24 h became 48 h.
    w.local.store.ss_rotation_info = {
      lastRotation: new Date(Date.now() - 24 * HOUR + 5).toISOString(),
      rotationCount: 0
    };
    await fire();
    assert('IP-41: a fire delta before the interval elapses still does not rotate',
      count() === 0, 'count=' + count());

    // Fire three: the interval has elapsed, so exactly one rotation happens.
    w.local.store.ss_rotation_info = {
      lastRotation: new Date(Date.now() - 24 * HOUR - 1).toISOString(),
      rotationCount: 0
    };
    await fire();
    assert('IP-41: the fire after the interval rotates exactly once', count() === 1, 'count=' + count());

    // The armed period is half the configured interval, which is what makes the
    // two fires above land inside one interval.
    const armed = loadServiceWorker({
      local: {
        ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 24 },
        ss_site_settings: {}
      }
    });
    await armed.api('setupRotationAlarm')();
    await settle();
    const created = armed.alarms.get('fingerprint-rotation-check');
    assert('IP-41: a 24 h interval arms a 720 minute period',
      !!created && created.periodInMinutes === 720, JSON.stringify(created));

    const hourly = loadServiceWorker({
      local: {
        ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 0.5 },
        ss_site_settings: {}
      }
    });
    await hourly.api('setupRotationAlarm')();
    await settle();
    const short = hourly.alarms.get('fingerprint-rotation-check');
    assert('IP-41: the half interval clamp still arms 15 minutes',
      !!short && short.periodInMinutes === 15, JSON.stringify(short));
  }

  // =====================================================================
  // IP-46 / IP-47 - the message channel always answers
  // =====================================================================
  h.section('IP-46: SS_TAB_READY answers after the stamp write');
  {
    const w = loadServiceWorker({ local: { ssConfig: {}, ss_salt: LEGACY_SALT }, session: {} });
    // The ack flag is assigned inside the listener callback, which control-flow
    // analysis does not see: a `false` literal initializer would stay narrowed
    // to `false` and make `answered === true` a no-overlap comparison (TS2367),
    // so the initializer is widened to `boolean` here.
    let answered = false as boolean;
    let reply: any;
    const keepOpen: boolean = w.listeners.message[0]({ type: 'SS_TAB_READY' }, { tab: { id: 7 }, frameId: 0 }, function (value) {
      answered = true;
      reply = value;
    });
    await settle();
    assert('IP-46: the channel stays open and the stamp is stored before the ack',
      keepOpen === true && answered === true && !!reply && reply.success === true &&
      w.session.store['ss_tab_gen_7'] !== undefined,
      JSON.stringify({ keepOpen: keepOpen, answered: answered, reply: reply, session: w.session.store }));

    // BUG-24: a SUBFRAME report used to `return false` without ever calling
    // sendResponse, so its channel was closed with zero answers - which violates
    // "each message type answers exactly once" and surfaces to a caller that
    // awaits the reply as `lastError: port closed`. content/bootstrap.js fires
    // it fire-and-forget today, which is why nothing hung; the contract was
    // still broken for the next caller that awaits it. A subframe must not stamp
    // (only the top frame describes the tab's own document), so the answer says
    // exactly that.
    const sub = loadServiceWorker({ local: { ssConfig: {}, ss_salt: LEGACY_SALT }, session: {} });
    let subAnswered = false as boolean;
    let subReply: any;
    const subKeepOpen: boolean = sub.listeners.message[0](
      { type: 'SS_TAB_READY', generation: 4 },
      { tab: { id: 8 }, frameId: 3 },
      function (value) { subAnswered = true; subReply = value; });
    await settle();
    assert('BUG-24: a subframe report answers its channel exactly once',
      subAnswered === true && !!subReply && subReply.success === true &&
      subReply.stamped === false,
      JSON.stringify({ answered: subAnswered, reply: subReply }));
    assert('BUG-24: a subframe answer still writes no stamp',
      sub.session.store.ss_tab_gen_8 === undefined && subKeepOpen === false,
      JSON.stringify({ keepOpen: subKeepOpen, session: sub.session.store }));

    // The top frame's own answer says it stamped, so the two are distinguishable.
    const top = loadServiceWorker({ local: { ssConfig: {}, ss_salt: LEGACY_SALT }, session: {} });
    let topReply: any;
    top.listeners.message[0]({ type: 'SS_TAB_READY', generation: 4 },
      { tab: { id: 9 }, frameId: 0 }, function (value) { topReply = value; });
    await settle();
    assert('BUG-24: the top frame still stamps and says so',
      !!topReply && topReply.success === true && topReply.stamped === true &&
      top.session.store['ss_tab_gen_9'] === 4,
      JSON.stringify({ reply: topReply, session: top.session.store }));
  }

  h.section('IP-47: an unknown message type is answered, not dropped');
  {
    const w = loadServiceWorker({ local: { ssConfig: {} }, session: {} });
    let reply: any;
    const keepOpen: boolean = w.listeners.message[0]({ type: 'SS_NOT_A_REAL_TYPE' }, {}, function (value) { reply = value; });
    await settle();
    assert('IP-47: the sender gets a typed refusal instead of a closed port',
      keepOpen === false && !!reply && reply.success === false &&
      reply.code === 'unknown-type' && reply.error === 'unknown message type',
      JSON.stringify({ keepOpen: keepOpen, reply: reply }));
  }
}
