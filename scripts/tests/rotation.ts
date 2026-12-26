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
 * A Date constructor pinned to one mutable instant, for schedule tests.
 * @param {number} startMs - Initial epoch milliseconds.
 * @returns {object} `{ Date, state }` - pass into the worker seed as `clock`.
 */
function fakeClock (startMs) {
  const state = { now: startMs };
  class FakeDate extends Date {
    constructor (...args) {
      if (args.length === 0) super(state.now);
      else if (args.length === 1) super(args[0]);
      else if (args.length === 2) super(args[0], args[1]);
      else if (args.length === 3) super(args[0], args[1], args[2]);
      else if (args.length === 4) super(args[0], args[1], args[2], args[3]);
      else if (args.length === 5) super(args[0], args[1], args[2], args[3], args[4]);
      else if (args.length === 6) super(args[0], args[1], args[2], args[3], args[4], args[5]);
      else super(args[0], args[1], args[2], args[3], args[4], args[5], args[6]);
    }
    static now () { return state.now; }
  }
  return { Date: FakeDate, state: state };
}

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
  const listeners = { message: [], updated: [], activated: [], removed: [], alarm: [], commands: [], notificationClicked: [] };
  const alarms = new Map();
  const badgeTexts = [];
  const notifications = [];
  const clearedNotifications = [];
  let openedOptions = 0;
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
        openOptionsPage: function () { openedOptions += 1; return Promise.resolve(); },
        getURL: function (path) { return 'chrome-extension://unit-test/' + path; }
      },
      storage: { local: local, session: session },
      alarms: {
        onAlarm: { addListener: function (fn) { listeners.alarm.push(fn); } },
        async clear (name) { alarms.delete(name); return true; },
        async create (name, options) { alarms.set(name, options); },
        async get (name) {
          if (!alarms.has(name)) return undefined;
          const stored = alarms.get(name) || {};
          const record: Record<string, any> = Object.assign({ name }, stored);
          if (typeof stored.when === 'number') record.scheduledTime = stored.when;
          return record;
        }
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
      commands: { onCommand: { addListener: function (fn) { listeners.commands.push(fn); } } },
      notifications: {
        async create (id, options) { notifications.push({ id: id, options: options }); return id || 'id'; },
        async clear (id) { clearedNotifications.push(id); return true; },
        onClicked: { addListener: function (fn) { listeners.notificationClicked.push(fn); } }
      },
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
  // BUG-01: schedule tests inject a fake clock so every tick stamps its own
  // lastRotation at a known instant.
  if (initial.clock) sandbox.Date = initial.clock.Date;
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
    notifications: notifications,
    clearedNotifications: clearedNotifications,
    openedOptions: function () { return openedOptions; },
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
    crypto: { getRandomValues: function (bytes) { for (var i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) & 255; return bytes; } },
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
  ['ui/site-settings.js', 'ui/copy.js', 'ui/dom.js', 'ui/rotation.js'].forEach(function (rel) {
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
  assert('I01: the fallback rotation advances ss_salt_generation',
    fallbackPopup.store.ss_salt_generation === FALLBACK_GEN + 1,
    String(fallbackPopup.store.ss_salt_generation) + ' error=' + String(fallbackPopup.api('lastStorageError')));
  assert('I01: the fallback rotation records ss_rotation_info',
    fallbackPopup.store.ss_rotation_info.rotationCount === 2 &&
      typeof fallbackPopup.store.ss_rotation_info.lastRotation === 'string',
    JSON.stringify(fallbackPopup.store.ss_rotation_info));
  // B04/I01: the fallback replaces salts instead of merely deleting them.
  assert('B04: the fallback rotation replaces every stored salt including per-origin',
    typeof fallbackPopup.store.ss_salt === 'string' && fallbackPopup.store.ss_salt !== LEGACY_SALT &&
    typeof fallbackPopup.store['ss_salt:https://rot.example'] === 'string' &&
    fallbackPopup.store['ss_salt:https://rot.example'] !== ORIGIN_SALT,
    JSON.stringify(Object.keys(fallbackPopup.store)));
  assert('I01: the popup uses the shared rotation helper instead of its own key scan',
    popupSrc.indexOf('chrome.storage.local.get(null)') === -1 &&
    popupSrc.indexOf('applyLocalRotationState') !== -1,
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
  assert('SHAPE-18: the worker rotation advances the generation again',
    afterFallback.local.store.ss_salt_generation === FALLBACK_GEN + 2,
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
  // BUG-01 / IMP-01 - one-shot due alarm, real stamping delay, per-origin due
  // =====================================================================
  h.section('BUG-01: the armed due instant matches the configured interval under real stamping delay');
  {
    const HOUR = 60 * 60 * 1000;
    const start = Date.now();
    const clock = fakeClock(start);
    // The schedule is due in ten minutes, so the first alarm has a future `when`
    // rather than the overdue retry.
    const anchor = start - 24 * HOUR + 10 * 60 * 1000;
    const w = loadServiceWorker({
      clock: clock,
      local: {
        ssConfig: {
          autoRotateFingerprint: true,
          rotationIntervalHours: 24,
          reloadTabsOnRotation: false,
          notifyOnRotation: false
        },
        ss_salt: LEGACY_SALT,
        ss_rotation_info: { lastRotation: new Date(anchor).toISOString(), rotationCount: 0 },
        ss_site_settings: {}
      },
      session: {}
    });
    await w.api('setupRotationAlarm')();
    await settle();
    const first = w.alarms.get('fingerprint-rotation-check');
    assert('BUG-01: a 24 h interval arms ONE shot at lastRotation + 24 h',
      !!first && first.when === anchor + 24 * HOUR && first.periodInMinutes === undefined,
      JSON.stringify(first));

    const fire = async function () {
      await w.listeners.alarm[0]({ name: 'fingerprint-rotation-check' });
      await settle();
    };
    const gaps = [];
    let previousStamp = anchor;
    for (let i = 0; i < 4; i++) {
      const armed = w.alarms.get('fingerprint-rotation-check');
      assert('BUG-01: tick ' + i + ' is armed at the previous stamp + 24 h',
        !!armed && armed.when === previousStamp + 24 * HOUR,
        JSON.stringify({ armed: armed, previousStamp: previousStamp }));
      // The alarm fires slightly after its scheduled instant and the rotation
      // stamps its own lastRotation when it runs - the delay that made the old
      // periodic half-interval alarm skip a boundary and land at 1.5x.
      const firedAt = armed.when + 37;
      clock.state.now = firedAt;
      await fire();
      const info = w.local.store.ss_rotation_info || {};
      const stamp = Date.parse(info.lastRotation);
      assert('BUG-01: tick ' + i + ' rotates and stamps its own time',
        info.rotationCount === i + 1 && stamp === firedAt,
        JSON.stringify({ info: info, firedAt: firedAt }));
      gaps.push(stamp - previousStamp);
      previousStamp = stamp;
    }
    assert('BUG-01: every rotation period is interval + stamping delay, never 1.5x',
      gaps.every(function (gap) { return gap === 24 * HOUR + 37 && gap < 30 * HOUR; }),
      JSON.stringify(gaps));
    assert('BUG-01: the re-armed alarm targets the last stamped rotation + 24 h',
      w.alarms.get('fingerprint-rotation-check').when === previousStamp + 24 * HOUR,
      JSON.stringify(w.alarms.get('fingerprint-rotation-check')));

    // A due instant that has already passed (a failed rotation, or a schedule
    // that was just created) is retried on a bounded cadence, not spun in the
    // past, and the sub-hour floor still clamps to 30 minutes.
    const overdueClock = fakeClock(start);
    const overdue = loadServiceWorker({
      clock: overdueClock,
      local: {
        ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 0.5, notifyOnRotation: false },
        ss_salt: LEGACY_SALT,
        ss_rotation_info: { lastRotation: new Date(start - 2 * HOUR).toISOString(), rotationCount: 0 },
        ss_site_settings: {}
      }
    });
    await overdue.api('setupRotationAlarm')();
    await settle();
    const retry = overdue.alarms.get('fingerprint-rotation-check');
    assert('BUG-01: an overdue schedule is retried in the future, not armed in the past',
      !!retry && retry.when > start && retry.when <= start + 5 * 60 * 1000,
      JSON.stringify(retry));
  }

  h.section('BUG-02/IMP-01: paused origins are filtered in checker, alarm and status alike');
  {
    const HOUR = 60 * 60 * 1000;
    const start = Date.now();
    const clock = fakeClock(start);
    const PAUSED = 'https://paused.example';
    const DUE_SOON = 'https://b.example';
    const LATER = 'https://a.example';
    const INVALID = 'https://invalid.example';
    const w = loadServiceWorker({
      clock: clock,
      local: {
        ssConfig: { autoRotateFingerprint: false, perOriginFingerprint: true },
        ss_site_settings: {
          [PAUSED]: { enabled: false, reason: 'Paused by user', rotationHours: 0.5, lastRotation: new Date(start - 5 * HOUR).toISOString() },
          [DUE_SOON]: { rotationHours: 0.5, lastRotation: new Date(start - 10 * 60 * 1000).toISOString() },
          [LATER]: { rotationHours: 2, lastRotation: new Date(start - 1 * HOUR).toISOString() },
          [INVALID]: { rotationHours: 'not-a-number', lastRotation: new Date(start - 9 * HOUR).toISOString() }
        }
      }
    });
    await w.api('setupRotationAlarm')();
    await settle();
    const armed = w.alarms.get('fingerprint-rotation-check');
    const dueSoonAt = start - 10 * 60 * 1000 + 30 * 60 * 1000;
    assert('IMP-01: the alarm targets the earliest ELIGIBLE due instant',
      !!armed && armed.when === dueSoonAt, JSON.stringify({ armed: armed, expected: dueSoonAt }));

    const status = await w.api('getRotationStatus')();
    assert('BUG-02: the status ignores the paused schedule for its summary',
      status.enabled === true && status.source === 'per-origin' &&
      status.intervalHours === 0.5 &&
      status.nextRotation === new Date(dueSoonAt).toISOString() &&
      status.alarmArmed === true,
      JSON.stringify(status));
    const byOrigin = {};
    (status.origins || []).forEach(function (row) { byOrigin[row.origin] = row; });
    assert('IMP-01: every per-origin schedule is exposed with its due instant',
      !!byOrigin[DUE_SOON] && byOrigin[DUE_SOON].eligible === true &&
      byOrigin[DUE_SOON].paused === false &&
      byOrigin[DUE_SOON].intervalHours === 0.5 &&
      byOrigin[DUE_SOON].nextRotation === new Date(dueSoonAt).toISOString() &&
      byOrigin[DUE_SOON].due === false &&
      !!byOrigin[LATER] && byOrigin[LATER].nextRotation === new Date(start + 1 * HOUR).toISOString(),
      JSON.stringify(status.origins));
    assert('BUG-02: a paused origin is listed but not advertised as scheduled',
      !!byOrigin[PAUSED] && byOrigin[PAUSED].eligible === false &&
      byOrigin[PAUSED].paused === true &&
      byOrigin[PAUSED].nextRotation === null && byOrigin[PAUSED].due === false,
      JSON.stringify(byOrigin[PAUSED]));
    assert('IMP-01: an invalid rotationHours row is not eligible',
      !!byOrigin[INVALID] && byOrigin[INVALID].eligible === false &&
      byOrigin[INVALID].intervalHours === null && byOrigin[INVALID].nextRotation === null,
      JSON.stringify(byOrigin[INVALID]));

    // Tick at the due instant: only the due eligible origin rotates; the paused
    // one (older timestamp, shorter interval) and the not-yet-due one do not.
    clock.state.now = dueSoonAt + 12;
    await w.listeners.alarm[0]({ name: 'fingerprint-rotation-check' });
    await settle();
    assert('BUG-02: the due origin rotated and no other origin did',
      typeof w.local.store['ss_salt:' + DUE_SOON] === 'string' &&
      w.local.store['ss_salt:' + PAUSED] === undefined &&
      w.local.store['ss_salt:' + LATER] === undefined &&
      w.local.store['ss_salt:' + INVALID] === undefined,
      JSON.stringify(Object.keys(w.local.store)));
    const next = w.alarms.get('fingerprint-rotation-check');
    const stamped = Date.parse((w.local.store.ss_site_settings[DUE_SOON] || {}).lastRotation);
    assert('BUG-02: the tick re-arms at the next due instant from the fresh stamp',
      stamped === dueSoonAt + 12 && !!next && next.when === stamped + 30 * 60 * 1000,
      JSON.stringify({ next: next, stamped: stamped }));
    const after = await w.api('getRotationStatus')();
    assert('BUG-02: the status reflects the re-armed schedule and paused row',
      after.nextRotation === new Date(stamped + 30 * 60 * 1000).toISOString() &&
      after.origins.filter(function (row) { return row.origin === PAUSED; })[0].nextRotation === null,
      JSON.stringify(after));
  }

  h.section('BUG-02: every eligibility change re-arms the rotation alarm');
  {
    const HOUR = 60 * 60 * 1000;
    const start = Date.now();
    const clock = fakeClock(start);
    // 1. A timed pause expires and the sweep clears it: the origin becomes
    // eligible again, so the alarm that setupRotationAlarm() cleared must come
    // back and actually rotate the site when it fires.
    const PAUSED = 'https://expired.example';
    const sweep = loadServiceWorker({
      clock: clock,
      local: {
        ssConfig: { autoRotateFingerprint: false, perOriginFingerprint: true },
        ss_site_settings: {
          [PAUSED]: {
            enabled: false,
            // Still paused when the worker arms: the sweep below is what makes
            // it eligible again.
            pausedUntil: new Date(start + 5 * 60 * 1000).toISOString(),
            rotationHours: 0.5,
            lastRotation: new Date(start - 10 * 60 * 1000).toISOString()
          }
        }
      }
    });
    await sweep.api('setupRotationAlarm')();
    await settle();
    assert('BUG-02: a paused origin alone arms nothing before the sweep',
      sweep.alarms.has('fingerprint-rotation-check') === false,
      JSON.stringify(Array.from(sweep.alarms.keys())));
    clock.state.now = start + 6 * 60 * 1000;
    await sweep.api('sweepExpiredPauses')();
    await settle();
    const afterSweep = sweep.alarms.get('fingerprint-rotation-check');
    assert('BUG-02: the expired-pause sweep re-arms the rotation alarm',
      !!afterSweep && typeof afterSweep.when === 'number' && afterSweep.when > start,
      JSON.stringify(afterSweep));
    if (afterSweep) {
      clock.state.now = afterSweep.when + 5;
      await sweep.listeners.alarm[0]({ name: 'fingerprint-rotation-check' });
      await settle();
      assert('BUG-02: the re-armed alarm actually rotates the resumed origin',
        typeof sweep.local.store['ss_salt:' + PAUSED] === 'string' &&
        !!sweep.alarms.get('fingerprint-rotation-check') &&
        sweep.alarms.get('fingerprint-rotation-check').when >
          Date.parse(sweep.local.store.ss_site_settings[PAUSED].lastRotation),
        JSON.stringify({ keys: Object.keys(sweep.local.store), alarm: sweep.alarms.get('fingerprint-rotation-check') }));
    }

    // 2. A settings save adds, pauses and resumes a schedule: each change is
    // reflected in the armed alarm without a restart or an explicit
    // UPDATE_ROTATION_CONFIG.
    const settings = loadServiceWorker({
      clock: clock,
      local: { ssConfig: { autoRotateFingerprint: false } }
    });
    const ORIGIN = 'https://settings.example';
    await settings.api('setupRotationAlarm')();
    await settle();
    assert('BUG-02: no schedule leaves no alarm', settings.alarms.has('fingerprint-rotation-check') === false);
    await settings.listeners.message[0]({
      type: 'SS_UPDATE_SITE_SETTING', origin: ORIGIN, patch: { rotationHours: 1 }
    }, {}, function () {});
    await settle();
    assert('BUG-02: saving rotationHours arms the alarm',
      settings.alarms.has('fingerprint-rotation-check') === true,
      JSON.stringify(Array.from(settings.alarms.keys())));
    await settings.listeners.message[0]({
      type: 'SS_UPDATE_SITE_SETTING', origin: ORIGIN, patch: { enabled: false, reason: 'Paused' }
    }, {}, function () {});
    await settle();
    assert('BUG-02: pausing the only scheduled origin clears the alarm',
      settings.alarms.has('fingerprint-rotation-check') === false,
      JSON.stringify(Array.from(settings.alarms.keys())));
    await settings.listeners.message[0]({
      type: 'SS_UPDATE_SITE_SETTING', origin: ORIGIN, patch: { enabled: true }
    }, {}, function () {});
    await settle();
    assert('BUG-02: resuming it arms the alarm again',
      settings.alarms.has('fingerprint-rotation-check') === true,
      JSON.stringify(Array.from(settings.alarms.keys())));

    // 3. The keyboard shortcut pauses/resumes an origin with rotationHours and
    // re-arms from the same path.
    const SHORTCUT = 'https://shortcut.example';
    const shortcut = loadServiceWorker({
      clock: clock,
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: {
          [SHORTCUT]: { enabled: false, reason: 'Paused', rotationHours: 0.5, lastRotation: new Date(start - HOUR).toISOString() }
        }
      },
      tabs: [{ id: 3, url: SHORTCUT + '/page', active: true }]
    });
    await shortcut.api('setupRotationAlarm')();
    await settle();
    assert('BUG-02: the shortcut test starts with the origin paused and no alarm',
      shortcut.alarms.has('fingerprint-rotation-check') === false,
      JSON.stringify(Array.from(shortcut.alarms.keys())));
    shortcut.listeners.commands[0]('toggle-protection');
    await settle();
    assert('BUG-02: resuming from the shortcut re-arms the alarm',
      shortcut.alarms.has('fingerprint-rotation-check') === true &&
      shortcut.notifications.length === 1 && shortcut.notifications[0].id === 'ss-protection',
      JSON.stringify({ alarms: Array.from(shortcut.alarms.keys()), notifications: shortcut.notifications }));

    // 4. A manual ROTATE_NOW moves the global anchor and re-arms at the new due
    // instant instead of the one armed before the click.
    const manual = loadServiceWorker({
      clock: clock,
      local: {
        ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 24, notifyOnRotation: false, reloadTabsOnRotation: false },
        ss_rotation_info: { lastRotation: new Date(start - 23 * HOUR).toISOString(), rotationCount: 0 }
      }
    });
    await manual.api('setupRotationAlarm')();
    await settle();
    const beforeClick = manual.alarms.get('fingerprint-rotation-check');
    clock.state.now = start + 1000;
    await manual.listeners.message[0]({ type: 'ROTATE_NOW' }, {}, function () {});
    await settle();
    const afterClick = manual.alarms.get('fingerprint-rotation-check');
    assert('BUG-02: ROTATE_NOW re-arms the alarm at the new stamp + interval',
      !!beforeClick && !!afterClick &&
      afterClick.when === clock.state.now + 24 * HOUR &&
      afterClick.when !== beforeClick.when,
      JSON.stringify({ before: beforeClick, after: afterClick }));
  }

  // =====================================================================
  // BUG-04 - global rotation drops every actual salt key, overrides included
  // =====================================================================
  h.section('BUG-04: a global rotation drops salt overrides for unlisted origins');
  {
    const UNLISTED = 'https://unlisted.example';
    const w = loadServiceWorker({
      local: {
        ssConfig: { notifyOnRotation: false, reloadTabsOnRotation: false },
        ss_salt: LEGACY_SALT,
        ['ss_salt:' + UNLISTED]: ORIGIN_SALT,
        ss_salt_generation: 2,
        ss_site_settings: {},
        ss_stats: { sitesProtectedArray: [], sitesProtected: 0 }
      }
    });
    // This harness has no storage.local.getKeys, so the value fallback is what
    // runs here; the getKeys() path is pinned in worker-state.ts.
    await w.api('rotateFingerprintNow')();
    await settle();
    assert('BUG-04: an override with no settings row or visited record is dropped',
      w.local.store['ss_salt:' + UNLISTED] === undefined &&
      typeof w.local.store.ss_salt === 'string' && w.local.store.ss_salt !== LEGACY_SALT,
      JSON.stringify(Object.keys(w.local.store)));
    assert('BUG-04: the generation counter is not mistaken for a salt key',
      w.local.store.ss_salt_generation === 3,
      JSON.stringify(w.local.store.ss_salt_generation));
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
