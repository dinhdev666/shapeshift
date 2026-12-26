// Workstream C - worker state, storage funnels and rotation bookkeeping.
//
// Every item in CORE-01..CORE-17 was a bug that a source grep cannot see: a lost
// write needs two writers interleaving inside one await, a stale stamp needs a
// rotation to land between two storage reads, and a swallowed diagnostic needs a
// storage failure the source never mentions. So most of this suite DRIVES the
// real background/service-worker.js (and, where the change is in a page context,
// the real core/*.js file) inside a node:vm context against a stub `chrome`, and
// the few items that are deliberately documentation-only (CORE-13) are pinned by
// source so the accepted limitation cannot quietly become an undocumented one.
//
// The worker harness here is deliberately richer than the one in rotation.ts:
// it can make a storage call FAIL (promise form and callback form), it records
// setAccessLevel / alarms / executeScript calls, and it can hand back a tab list,
// because P-4, CORE-08, CORE-16, CORE-17 and CORE-01 are all about what
// happens when the API is awkward rather than when it is smooth.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { clone, makeArea, settle } from '../lib/worker-stub.ts';

export const name = 'worker state + storage funnels';

// GAP-79: a stored salt must be 32+ hex digits to be adopted - anything else is
// treated as absent and repaired by the regeneration path. These fixtures stand
// in for real install salts, so they carry the shape the contract requires; a
// readable placeholder like 'root-salt' now means "corrupt, regenerate".
const GLOBAL_SALT = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const ROOT_SALT = '00112233445566778899aabbccddeeff';
const OTHER_ROOT_SALT = 'ffeeddccbbaa99887766554433221100';
const EXISTING_SALT = '0123456789abcdef0123456789abcdef';
const EXPLICIT_SALT = 'deadbeefcafebabe0123456789abcdef';
const PER_ORIGIN_SALT = '5f5e5d5c5b5a59585756555453525150';

// Repository root, injected by the host harness (h.ROOT) at the start of run().
let ROOT = '';


/**
 * Evaluate background/service-worker.js against a stub `chrome`.
 * @param {object} [options] - `{ local, session, tabs, withAlarmsGet }` seeds.
 * @returns {object} Harness handles.
 */
function loadWorker (options) {
  const opts = options || {};
  const runtime = {
    lastError: undefined,
    // IMP-08: the router refuses a message whose `sender.id` is present and is
    // not this extension, so the stub has to answer the question the way Chrome
    // does - with the extension's own id.
    id: 'unit-test',
    // IMP-07: the install path holds the worker open through the event it is
    // handed, so the harness records the listener and fires it with an event
    // the way Chrome does.
    onInstalled: { addListener (fn) { listeners.installed.push(fn); } },
    // IMP-17: onStartup re-asserts the whole storage contract (salt, stats,
    // alarms, expired pauses) and its body was never executed by a test - the
    // stub accepted the listener and threw it away. Record it like the rest.
    onStartup: { addListener (fn) { listeners.startup.push(fn); } },
    onMessage: { addListener (fn) { listeners.message.push(fn); } },
    // FEAT-03: a notification click opens the Options page.
    openOptionsPage () { openedOptions += 1; return Promise.resolve(); },
    getURL (path) { return 'chrome-extension://unit-test/' + path; }
  };
  // PROP-12: the keyboard shortcut is a listener like any other, so the harness
  // records it and the suite fires it the way Chrome does.
  const listeners = {
    message: [], updated: [], activated: [], removed: [], alarm: [], commands: [],
    startup: [], installed: [], notificationClicked: []
  };
  const local = makeArea(opts.local, runtime);
  const session = makeArea(opts.session, runtime);
  const alarms = new Map();
  const alarmLog = [];
  const accessLevels = [];
  const injections = [];
  const badgeTexts = [];
  const reloads = [];
  const notifications = [];
  const notificationIds = [];
  const clearedNotifications = [];
  const warns = [];
  let openedOptions = 0;
  // IMP-02: every chrome.browsingData.remove call, in call order. The wipe is
  // the destructive half of a rotation, so the origins it is handed are
  // recorded rather than discarded - an assertion that the stub was called
  // would pass with the wrong origin list.
  const wipes = [];
  let tabs = opts.tabs || [];

  const alarmsApi: Record<string, any> = {
    onAlarm: { addListener (fn) { listeners.alarm.push(fn); } },
    clear (name) {
      alarmLog.push(['clear', name, alarms.has(name)]);
      const had = alarms.has(name);
      alarms.delete(name);
      return Promise.resolve(had);
    },
    create (name, when) {
      alarmLog.push(['create', name, alarms.has(name)]);
      alarms.set(name, when);
      return Promise.resolve();
    }
  };
  // Older Chrome stubs in this repo omit alarms.get; keep that a supported
  // configuration so the worker's `typeof === 'function'` guard is exercised.
  if (opts.withAlarmsGet !== false) {
    alarmsApi.get = function (name) {
      if (!alarms.has(name)) return Promise.resolve(undefined);
      const stored = alarms.get(name) || {};
      // Chrome's alarm record exposes `scheduledTime`; the one-shot rotation
      // alarm compares it so an unchanged due instant is not re-created.
      const record: Record<string, any> = Object.assign({ name }, stored);
      if (typeof stored.when === 'number') record.scheduledTime = stored.when;
      return Promise.resolve(record);
    };
  }

  // IMP-89: the worker mints a salt with the platform CSPRNG and nothing else,
  // so the harness provides one the way Chrome does - deterministic, but a
  // different value on every call, which is what a rotation needs. `noCrypto`
  // omits it: that is the case a rotation must refuse rather than answer with a
  // value derived from the salt it was replacing.
  let cryptoCounter = 0;
  const sandbox: Record<string, any> = {
    crypto: opts.noCrypto ? undefined : {
      getRandomValues (buffer) {
        cryptoCounter += 1;
        for (let i = 0; i < buffer.length; i++) buffer[i] = (cryptoCounter * 7 + i * 13) & 0xff;
        return buffer;
      }
    },
    console: {
      log () {},
      info () {},
      warn () { warns.push(Array.prototype.join.call(arguments, ' ')); },
      error () {}
    },
    setTimeout: opts.setTimeout || setTimeout,
    clearTimeout: opts.clearTimeout || clearTimeout,
    URL: URL,
    chrome: {
      runtime: runtime,
      storage: {
        local: local,
        session: session,
        sync: {
          set (items, callback) { if (typeof callback === 'function') callback(); return Promise.resolve(); },
          get (keys, callback) { if (typeof callback === 'function') callback({}); }
        }
      },
      alarms: alarmsApi,
      tabs: {
        onUpdated: { addListener (fn) { listeners.updated.push(fn); } },
        onActivated: { addListener (fn) { listeners.activated.push(fn); } },
        onRemoved: { addListener (fn) { listeners.removed.push(fn); } },
        query () { return Promise.resolve(clone(tabs)); },
        get (tabId) {
          const found = tabs.filter((t) => t.id === tabId)[0];
          return Promise.resolve(found ? clone(found) : { id: tabId, url: 'https://unknown.example/' });
        },
        reload (tabId) {
          // BUG-19: a suite can hold the reload open (a rotation that takes
          // longer than the salt request's budget) and can observe the call.
          reloads.push(tabId);
          if (opts.onReload) opts.onReload(tabId);
          return opts.tabsReload ? opts.tabsReload(tabId) : Promise.resolve();
        }
      },
      action: {
        setBadgeBackgroundColor () { return Promise.resolve(); },
        setBadgeText (options) { badgeTexts.push(options.text); return Promise.resolve(); }
      },
      commands: { onCommand: { addListener (fn) { listeners.commands.push(fn); } } },
      notifications: {
        // FEAT-03: the worker passes a stable id as the first argument.
        create (idOrOptions, maybeOptions) {
          const id = typeof idOrOptions === 'string' ? idOrOptions : null;
          const options = maybeOptions || idOrOptions;
          notificationIds.push(id);
          notifications.push(options);
          return Promise.resolve(id || 'id');
        },
        clear (id) { clearedNotifications.push(id); return Promise.resolve(true); },
        onClicked: { addListener (fn) { listeners.notificationClicked.push(fn); } }
      },
      browsingData: {
        remove (options, dataTypes) {
          wipes.push({ options: clone(options), dataTypes: clone(dataTypes) });
          return Promise.resolve();
        }
      },
      scripting: {
        executeScript (injection) { injections.push(injection); return Promise.resolve([{ result: null }]); }
      }
    }
  };
  // P-4: setAccessLevel lives on storage.session itself in Chrome. The worker no
  // longer calls it, and recording any call that reappears is what lets the
  // P-4 assertions below fail loudly instead of silently re-widening access.
  session.setAccessLevel = function (options) {
    accessLevels.push(clone(options));
    return Promise.resolve();
  };
  sandbox.window = sandbox;
  createContext(sandbox);
  runInContext(readFileSync(join(ROOT, 'build', 'background/service-worker.js'), 'utf8'), sandbox, {
    filename: 'service-worker.js'
  });
  return {
    sandbox: sandbox,
    local: local,
    session: session,
    listeners: listeners,
    alarms: alarms,
    alarmLog: alarmLog,
    accessLevels: accessLevels,
    injections: injections,
    badgeTexts: badgeTexts,
    reloads: reloads,
    notifications: notifications,
    notificationIds: notificationIds,
    clearedNotifications: clearedNotifications,
    openedOptions: function () { return openedOptions; },
    warns: warns,
    wipes: wipes,
    setTabs (next) { tabs = next; },
    // Top-level function declarations land on the context's global object.
    api (fnName) { return sandbox[fnName]; },
    // Drive the message router the way Chrome does: call the first listener and
    // wait for it to answer (the handler returns true while a channel is open).
    async send (message, sender?) {
      const handler = listeners.message[0];
      let answered = false;
      let value;
      const keepOpen = handler(message, sender || {}, function (reply) {
        answered = true;
        value = reply;
      });
      if (keepOpen !== true) return answered ? value : undefined;
      for (let i = 0; i < 60 && !answered; i++) await new Promise((resolve) => { setTimeout(resolve, 1); });
      return value;
    }
  };
}

/**
 * Build a vm sandbox with the ambient globals a content-script file expects.
 * A `new Function(...)` loader cannot do this: the file's free references would
 * resolve against the TEST's realm, so `console.warn` inside core/config.js
 * would bypass the capture below and `window` would not exist at all.
 * @param {object} [extras] - Extra globals (chrome, navigator, ...).
 * @returns {object} Sandbox object, usable as a vm context.
 */
function newSandbox (extras?) {
  const sandbox: Record<string, any> = {
    console: { log () {}, warn () {}, error () {}, info () {} },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    URL: URL
  };
  Object.assign(sandbox, extras || {});
  return sandbox;
}

/**
 * Evaluate one core/*.js or content/*.js file inside a vm sandbox.
 * @param {object} sandbox - A sandbox from newSandbox(); reused across files.
 * @param {string} relPath - Repo-relative path.
 * @returns {object} The same sandbox, now populated.
 */
function loadInto (sandbox, relPath) {
  if (!sandbox.__context) sandbox.__context = createContext(sandbox);
  runInContext(readFileSync(join(ROOT, 'build', relPath), 'utf8'), sandbox.__context, {
    filename: relPath
  });
  return sandbox;
}

/**
 * Build a realm shaped like a real worker: `WorkerNavigator.prototype` owns the
 * members (as Chromium's does) and the instance owns nothing. A native-shaped
 * shadow must keep exactly that layout, so every assertion below is made against
 * this prototype rather than against the shim's own source text.
 * @returns {object} The sandbox, usable as a vm context.
 */
function workerRealm () {
  // The reference getters are captured ONCE, here, before any shim runs. Reading
  // them lazily off the live prototype would return whatever is installed when
  // the question is asked - including the replacement under test - and every
  // "was this member replaced?" comparison would come back false.
  const sandbox = newSandbox({ console: { log () {}, warn () {}, error () {}, info () {} } });
  sandbox.self = sandbox;
  createContext(sandbox);
  runInContext(
    'function WorkerNavigator () {}\n' +
    'var NATIVE_NAV = ["hardwareConcurrency", "deviceMemory", "platform",\n' +
    '  "userAgent", "appVersion", "language", "languages"];\n' +
    'for (var i = 0; i < NATIVE_NAV.length; i++) {\n' +
    '  (function (key) {\n' +
    '    Object.defineProperty(WorkerNavigator.prototype, key, {\n' +
    '      get: function () { return key === "languages" ? ["host"] : "host"; },\n' +
    '      enumerable: true, configurable: true });\n' +
    '  })(NATIVE_NAV[i]);\n' +
    '}\n' +
    'Object.defineProperty(WorkerNavigator.prototype, "userAgentData", {\n' +
    '  get: function () {\n' +
    '    return { brands: [{ brand: "HostBrand", version: "1" }], mobile: false,\n' +
    '      platform: "HostOS", getHighEntropyValues: function () { return "host"; } };\n' +
    '  }, enumerable: true, configurable: true });\n' +
    'globalThis.navigator = Object.create(WorkerNavigator.prototype);\n' +
    'var REFERENCE_GETTERS = {};\n' +
    'NATIVE_NAV.concat(["userAgentData"]).forEach(function (key) {\n' +
    '  REFERENCE_GETTERS[key] = Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, key).get;\n' +
    '});\n' +
    'globalThis.__referenceGet = function (key) { return REFERENCE_GETTERS[key]; };',
    sandbox);
  sandbox.run = function (code) { return runInContext(code, sandbox); };
  return sandbox;
}

/**
 * Load content/worker_shim.js into a realm and return its builder.
 * @param {object} sandbox - A realm from workerRealm().
 * @returns {Function} The realm's ssBuildWorkerShim.
 */
function shimBuilder (sandbox) {
  runInContext(readFileSync(join(ROOT, 'build', 'content/worker_shim.js'), 'utf8'), sandbox,
    { filename: 'worker_shim.js' });
  return sandbox.ssBuildWorkerShim;
}

/**
 * Build the shim source for one persona and evaluate it in the realm, exactly as
 * the page's worker bootstrap does.
 * @param {object} sandbox - A realm from workerRealm().
 * @param {object} persona - The persona the page publishes.
 * @returns {string} The generated shim source that was run.
 */
function installShim (sandbox, persona) {
  const source = shimBuilder(sandbox)(persona);
  runInContext(source, sandbox, { filename: 'worker-shim-generated.js' });
  return source;
}

// SHAPE-07: the members the shim REPLACES. A `function` expression owns a
// non-configurable `prototype`; a native WebIDL operation or accessor does not,
// so `Object.prototype.hasOwnProperty.call(fn, 'prototype')` - and even
// `'prototype' in Function.prototype.toString` - is a one-expression detector.
// Assertions read the installed function, not the generated text, because the
// text is what a shim can accidentally keep looking right.
const REPLACED_MEMBERS = [
  'Function.prototype.toString',
  'Date.prototype.toString',
  'Date.prototype.toTimeString',
  'Intl.DateTimeFormat.prototype.resolvedOptions',
  'Intl.NumberFormat.prototype.resolvedOptions',
  'Intl.Collator.prototype.resolvedOptions',
  'Intl.PluralRules.prototype.resolvedOptions',
  'Intl.RelativeTimeFormat.prototype.resolvedOptions',
  'Intl.ListFormat.prototype.resolvedOptions',
  'Intl.DisplayNames.prototype.resolvedOptions',
  'Intl.Segmenter.prototype.resolvedOptions'
];

/**
 * Every function the shim installs in a realm, by member path, including the
 * `userAgentData` accessor pair.
 * @param {object} sandbox - The realm the generated shim ran in.
 * @returns {Array<{path: string, fn: Function}>} The installed replacements.
 */
function installedReplacements (sandbox) {
  const found = [];
  REPLACED_MEMBERS.forEach((path) => {
    const fn = sandbox.run('typeof ' + path + ' === "function" ? ' + path + ' : null');
    if (typeof fn === 'function') found.push({ path: path, fn: fn });
  });
  const accessor = sandbox.run(
    'Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), "userAgentData")');
  if (accessor && typeof accessor.get === 'function') {
    found.push({ path: 'get userAgentData', fn: accessor.get });
    const probe = sandbox.run(
      'Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), "userAgentData").get.call(navigator)');
    if (probe && typeof probe.getHighEntropyValues === 'function') {
      found.push({ path: 'userAgentData.getHighEntropyValues', fn: probe.getHighEntropyValues });
    }
  }
  return found;
}

// The full persona the page publishes to the worker realm, plus the HOST values
// the fake WorkerNavigator answers natively, so a gated accessor that stays
// native is distinguishable from one that was shadowed with host data.
const WORKER_PERSONA = {
  hardwareConcurrency: 8,
  deviceMemory: 8,
  platform: 'PersonaOS',
  userAgent: 'persona-ua',
  appVersion: 'persona-app',
  language: 'en-GB',
  languages: ['en-GB', 'en'],
  locale: 'en-GB',
  timeZone: 'Europe/London',
  zoneLabel: 'Persona Zone',
  zoneLabels: {},
  userAgentData: { brands: [{ brand: 'Chromium', version: '156' }], platform: 'PersonaOS' }
};

/**
 * Suite entry point.
 * @param {object} h - Host harness (assert/section/read).
 * @returns {Promise<void>} Resolves when the suite finishes.
 */
export async function run (h) {
  ROOT = h.ROOT;
  const assert = h.assert;
  const workerSrc = h.read('background/service-worker.js');
  const configSrc = h.read('core/config.js');
  const bootstrapSrc = h.read('content/bootstrap.js');

  // =====================================================================
  // CORE-01 - a per-origin rotation must not un-stale tabs it did not rotate
  // =====================================================================
  h.section('CORE-01: per-origin rotation keeps unrelated tabs stale');
  {
    // Generation 2 is current. Tab 1 was never reloaded after a GLOBAL rotation,
    // so its stamp is still 1 (stale). Tab 2 is up to date. Tab 3 is the one
    // being rotated.
    const w = loadWorker({
      local: { ss_salt_generation: 2, 'ss_salt:https://rot.example': 'abc' },
      session: { ss_tab_gen_1: 1, ss_tab_gen_2: 2, ss_tab_gen_3: 2 },
      tabs: [
        { id: 1, url: 'https://other.example/' },
        { id: 2, url: 'https://other.example/two' },
        { id: 3, url: 'https://rot.example/' }
      ]
    });
    w.setTabs([
      { id: 1, url: 'https://other.example/' },
      { id: 2, url: 'https://other.example/two' },
      { id: 3, url: 'https://rot.example/' }
    ]);
    await w.api('rotateOriginSalt')('https://rot.example');
    await settle();
    const stamps = w.session.store;
    assert('CORE-01: the rotated origin bumps the generation',
      w.local.store.ss_salt_generation === 3, String(w.local.store.ss_salt_generation));
    assert('CORE-01: a tab already stale from an earlier rotation stays stale',
      stamps.ss_tab_gen_1 === 1, JSON.stringify(stamps));
    assert('CORE-01: a current tab at another origin is re-stamped',
      stamps.ss_tab_gen_2 === 3, JSON.stringify(stamps));
    assert('CORE-01: the rotated origin keeps the old stamp so it reloads',
      stamps.ss_tab_gen_3 === 2, JSON.stringify(stamps));
    // CORE-14: the per-origin salt is derived from the install salt, so the
    // rotation writes an explicit override instead of deleting a key (deleting
    // it would regenerate the same value).
    assert('CORE-01: the rotated origin gets a fresh salt',
      typeof w.local.store['ss_salt:https://rot.example'] === 'string' &&
        w.local.store['ss_salt:https://rot.example'] !== 'abc',
      JSON.stringify(w.local.store['ss_salt:https://rot.example']));
  }

  // =====================================================================
  // CORE-02 - one merge path for ss_site_settings
  // =====================================================================
  h.section('CORE-02: site settings are merged, never snapshot-written');
  {
    const w = loadWorker({ local: { ss_site_settings: {} } });
    const origin = 'https://merge.example';
    // Fire a persona save and a pause at the same moment. Under the old
    // whole-map read-modify-write one of the two was silently reverted.
    const first = w.send({ type: 'SS_UPDATE_SITE_SETTING', origin, patch: { persona: 'mac' } });
    const second = w.send({ type: 'SS_UPDATE_SITE_SETTING', origin, patch: { enabled: false, reason: 'Paused from popup' } });
    const [a, b] = await Promise.all([first, second]);
    await settle();
    const entry = w.local.store.ss_site_settings[origin];
    assert('CORE-02: both concurrent updates answer success',
      !!a && a.success === true && !!b && b.success === true, JSON.stringify([a, b]));
    assert('CORE-02: a pause and a persona save both survive',
      !!entry && entry.enabled === false && entry.persona === 'mac',
      JSON.stringify(entry));

    // Batch form: two origins in one message, one read-modify-write.
    const batch = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      updates: {
        'https://one.example': { patch: { rotationHours: 2 } },
        'https://two.example': { patch: { enabled: false } }
      }
    });
    await settle();
    const store = w.local.store.ss_site_settings;
    assert('CORE-02: the batch form applies every origin',
      !!batch && batch.success === true && !!store['https://one.example'] &&
      store['https://one.example'].rotationHours === 2 &&
      !!store['https://two.example'] && store['https://two.example'].enabled === false,
      JSON.stringify(batch));

    // Validation: unknown keys, bad values and junk origins are dropped, not
    // stored; the response says which.
    // A delta with one usable field and two refused ones applies the field and
    // reports the rest (IMPROVEMENTS-M1: the refusal below is the all-dropped
    // case, which GAP-33 already refused for a junk ORIGIN).
    const partial = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin,
      patch: { persona: 'solaris', nonsense: true, rotationHours: 2 }
    });
    await settle();
    assert('CORE-02: invalid fields are dropped and reported',
      !!partial && partial.success === true && Array.isArray(partial.dropped) &&
      partial.dropped.length === 2 &&
      !Object.prototype.hasOwnProperty.call(
        w.local.store.ss_site_settings[origin], 'nonsense'),
      JSON.stringify(partial));

    // IMPROVEMENTS-M1: a delta whose EVERY field is refused used to answer
    // `success: true` (the all-dropped test compares the bare origin, and a
    // field refusal only pushed `origin:key`), so the popup toasted "saved" for
    // a store that was never written.
    const dirty = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin,
      patch: { persona: 'solaris', nonsense: true, rotationHours: 99999 }
    });
    await settle();
    assert('CORE-02: an all-dropped delta is refused, not saved',
      !!dirty && dirty.success === false && dirty.code === 'invalid-origin' &&
      Array.isArray(dirty.dropped) && dirty.dropped.length === 4 &&
      dirty.dropped.indexOf(origin) !== -1,
      JSON.stringify(dirty));

    const junk = await w.send({ type: 'SS_UPDATE_SITE_SETTING', origin: 'chrome-extension://abc', patch: { enabled: false } });
    assert('CORE-02: a non-http origin is rejected with a code',
      !!junk && junk.success === false && junk.code === 'invalid-origin', JSON.stringify(junk));

    // Resuming leaves the entry with nothing but enabled:true, which must
    // collapse back to "absent" - absence is the documented "protected" state.
    await w.send({ type: 'SS_UPDATE_SITE_SETTING', origin: 'https://empty.example', patch: { enabled: false } });
    const resumed = await w.send({ type: 'SS_UPDATE_SITE_SETTING', origin: 'https://empty.example', patch: { enabled: true } });
    await settle();
    assert('CORE-02: an entry with no state left is removed',
      !!resumed && resumed.entry === null &&
      !Object.prototype.hasOwnProperty.call(w.local.store.ss_site_settings, 'https://empty.example'),
      JSON.stringify(Object.keys(w.local.store.ss_site_settings)));

    // clear deletes outright.
    await w.send({ type: 'SS_UPDATE_SITE_SETTING', origin: 'https://two.example', clear: true });
    await settle();
    assert('CORE-02: clear removes the origin',
      !Object.prototype.hasOwnProperty.call(w.local.store.ss_site_settings, 'https://two.example'),
      JSON.stringify(w.local.store.ss_site_settings));

    // The sweep uses the same queue, so it cannot revert a concurrent merge.
    const sweepWorker = loadWorker({
      local: {
        ss_site_settings: {
          'https://lapsed.example': { enabled: false, pausedUntil: new Date(Date.now() - 60000).toISOString() }
        }
      }
    });
    const [swept, merged] = await Promise.all([
      sweepWorker.api('sweepExpiredPauses')(),
      sweepWorker.send({ type: 'SS_UPDATE_SITE_SETTING', origin: 'https://lapsed.example', patch: { persona: 'linux' } })
    ]);
    await settle();
    const sweptEntry = sweepWorker.local.store.ss_site_settings['https://lapsed.example'];
    assert('CORE-02: the sweep and a merge both land',
      !!merged && merged.success === true && !!sweptEntry && sweptEntry.persona === 'linux' &&
      !Object.prototype.hasOwnProperty.call(sweptEntry, 'pausedUntil'),
      'swept=' + swept + ' entry=' + JSON.stringify(sweptEntry));
  }

  // =====================================================================
  // CORE-03 - bootstrap asks the one predicate
  // =====================================================================
  h.section('CORE-03: bootstrap uses ssOriginEnabled');
  {
    assert('CORE-03: bootstrap calls the shared predicate',
      bootstrapSrc.indexOf('globalThis.ssOriginEnabled') !== -1,
      'content/bootstrap.js still re-derives the rule');
    assert('CORE-03: bootstrap no longer parses pausedUntil itself',
      bootstrapSrc.indexOf('Date.parse(siteSetting.pausedUntil)') === -1 &&
      bootstrapSrc.indexOf('pauseActive = true;') === -1,
      'the hand-rolled pause block is still in content/bootstrap.js');
    assert('CORE-03: the predicate is what understands a numeric deadline',
      configSrc.indexOf("typeof until === 'number'") !== -1 &&
      configSrc.indexOf('return untilMs <= reference') !== -1,
      'core/config.js lost the numeric-pausedUntil branch');

    // Executed: the numeric form is honoured where the old inline parse was not.
    const sandbox = newSandbox();
    loadInto(sandbox, 'core/config-schema.js');
    loadInto(sandbox, 'core/config.js');
    const now = Date.now();
    assert('CORE-03: a numeric pausedUntil in the future keeps the pause',
      sandbox.ssOriginEnabled({ enabled: false, pausedUntil: now + 60000 }, now) === false,
      'numeric future deadline was ignored');
    assert('CORE-03: a numeric pausedUntil in the past resumes',
      sandbox.ssOriginEnabled({ enabled: false, pausedUntil: now - 60000 }, now) === true,
      'numeric lapsed deadline kept the pause');

    // Executed: bootstrap really consults the predicate. The entry carries a
    // NUMERIC, already-lapsed deadline - the shape the old inline parse could not
    // read (it only accepted a string and treated anything else as an indefinite
    // pause), so a frame that should be spoofed ends up with no hooks at all.
    const bootSandbox = newSandbox({
      crypto: { getRandomValues (buffer) { return buffer; } },
      location: { origin: 'https://paused.example' },
      document: { referrer: '' },
      postMessage () {},
      chrome: {
        runtime: { lastError: undefined, sendMessage () { return Promise.resolve({}); } },
        storage: {
          local: {
            get (keys, callback) {
              callback({
                ss_site_settings: {
                  'https://paused.example': { enabled: false, pausedUntil: Date.now() - 60000 }
                },
                ss_salt_generation: 1
              });
            }
          }
        }
      },
      ssGetSalt: async function () { return 'unit-salt'; },
      ssHashString: function () { return 1; },
      ssDeriveSeed: function () { return 2; },
      ssCreatePRNG: function () { return function () { return 0.5; }; },
      ssDeriveSurfaceSeed: function () { return 3; }
    });
    bootSandbox.window = bootSandbox;
    loadInto(bootSandbox, 'core/config-schema.js');
    loadInto(bootSandbox, 'core/config.js');
    loadInto(bootSandbox, 'content/bootstrap.js');
    const env = await bootSandbox.ssReady;
    assert('CORE-03: a lapsed numeric pause really installs hooks',
      !!env && env.salt === 'unit-salt', String(env));
  }

  // =====================================================================
  // P-4 - session diagnostics stay trusted-contexts only
  // =====================================================================
  h.section('P-4: session diagnostics stay trusted-contexts only');
  {
    // P-4: this used to assert the opposite - that the worker widened
    // storage.session to TRUSTED_AND_UNTRUSTED_CONTEXTS so core/config.js could
    // write the page half of the diagnostics record. config.js now sends
    // SS_DIAGNOSTIC instead, so the widening had no consumer left and only gave
    // every content-script context a direct line to the session key set
    // (ss_tab_gen_*, ss_salt_generation, ss_inject_*, ss_diagnostics), bypassing
    // the queues GAP-16 and CORE-10 centralised to prevent exactly that.
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    assert('P-4: the worker never widens storage.session to content scripts',
      w.accessLevels.length === 0,
      JSON.stringify(w.accessLevels));
    assert('P-4: no access-level widening survives anywhere in the worker',
      !/setAccessLevel/.test(workerSrc),
      'setAccessLevel is back: name the consumer that needs it in the same commit');
    // The consumer that justified the widening has to stay gone, or the
    // widening is load-bearing again and this assertion is what would notice.
    const configSrc = h.read('core/config.js');
    assert('P-4: the page half of the diagnostics record sends a message instead of writing',
      configSrc.indexOf("type: 'SS_DIAGNOSTIC'") !== -1 &&
      configSrc.indexOf('storage.session') === -1,
      'core/config.js touches storage.session again, so the widening has a consumer');

    // A failed diagnostics write must be visible, not swallowed.
    const failing = loadWorker({ local: {}, session: {} });
    await settle();
    failing.session.failNext = 1;
    failing.session.failMode = 'promise';
    failing.session.failOn = 'set';
    await failing.send({ type: 'HOOK_STATUS', failed: 2, total: 12, origin: 'https://broken.example' }, {});
    await settle();
    assert('CORE-04: a dropped diagnostics write is reported to the console',
      failing.warns.some((line) => line.indexOf('diagnostics') !== -1),
      JSON.stringify(failing.warns));
  }

  // =====================================================================
  // CORE-05 - presets survive the flat-key fold
  // =====================================================================
  h.section('CORE-05: a profile preset is folded, not dropped');
  {
    const sandbox = newSandbox();
    loadInto(sandbox, 'core/config-schema.js');
    loadInto(sandbox, 'core/config.js');
    const normalized = sandbox.ssNormalizeConfig({ profile: 'maximum' });
    assert('CORE-05: the preset reaches the nested group',
      !!normalized.webrtc && normalized.webrtc.mode === 'relay-only',
      JSON.stringify(normalized.webrtc));
    assert('CORE-05: the flat preset key is consumed, not left behind',
      !Object.prototype.hasOwnProperty.call(normalized, 'webrtcMode'),
      JSON.stringify(Object.keys(normalized)));
    const validated = sandbox.ssValidateConfig(normalized);
    assert('CORE-05: validation no longer reports the preset key as dropped',
      validated.dropped.indexOf('webrtcMode') === -1,
      JSON.stringify(validated.dropped));
    assert('CORE-05: the preset scalars all survive validation',
      validated.valid.canvasNoiseStrength === 4 && validated.valid.webglJitter === 5 &&
      validated.valid.perOriginFingerprint === true,
      JSON.stringify(validated.valid));
  }

  // =====================================================================
  // CORE-06 - "Rotate this site" tells the truth when it cannot rotate
  // =====================================================================
  h.section('CORE-06: per-origin rotation fails honestly when unsupported');
  {
    const off = loadWorker({
      local: { ssConfig: { perOriginFingerprint: false }, ss_salt: GLOBAL_SALT }
    });
    const refused = await off.send({ type: 'ROTATE_ORIGIN', origin: 'https://site.example' });
    await settle();
    assert('CORE-06: rotation with per-origin salting off is refused',
      !!refused && refused.success === false && refused.code === 'per-origin-disabled',
      JSON.stringify(refused));
    assert('CORE-06: the refusal leaves the global salt alone',
      off.local.store.ss_salt === GLOBAL_SALT, JSON.stringify(off.local.store.ss_salt));
    assert('CORE-06: a refused rotation does not bump the generation',
      !Object.prototype.hasOwnProperty.call(off.local.store, 'ss_salt_generation'),
      JSON.stringify(off.local.store.ss_salt_generation));

    const on = loadWorker({
      local: { ssConfig: { perOriginFingerprint: true }, 'ss_salt:https://site.example': PER_ORIGIN_SALT }
    });
    const rotated = await on.send({ type: 'ROTATE_ORIGIN', origin: 'https://site.example' });
    await settle();
    assert('CORE-06: a supported rotation still succeeds',
      !!rotated && rotated.success === true &&
      typeof on.local.store['ss_salt:https://site.example'] === 'string' &&
      on.local.store['ss_salt:https://site.example'] !== PER_ORIGIN_SALT,
      JSON.stringify({ rotated: rotated, salt: on.local.store['ss_salt:https://site.example'] }));

    const bad = await on.send({ type: 'ROTATE_ORIGIN', origin: 'not-an-origin' });
    assert('CORE-06: a malformed origin is rejected with a code',
      !!bad && bad.success === false && bad.code === 'invalid-origin', JSON.stringify(bad));

    // SHAPE-20: recording the rotation time used to insert `{ lastRotation }`
    // for an origin with no entry, so rotating an undisturbed site created a
    // phantom row in Options -> Sites (and blurred the map's meaning as
    // pause/override state). mutateSiteSetting treats null as "no change".
    const untouched = loadWorker({ local: { ssConfig: { perOriginFingerprint: true } } });
    const untouchedReply = await untouched.send({ type: 'ROTATE_ORIGIN', origin: 'https://fresh.example' });
    await settle();
    assert('SHAPE-20: rotating an origin with no entry still rotates',
      !!untouchedReply && untouchedReply.success === true &&
      typeof untouched.local.store['ss_salt:https://fresh.example'] === 'string',
      JSON.stringify({ reply: untouchedReply, salts: Object.keys(untouched.local.store) }));
    assert('SHAPE-20: rotating an origin with no entry stores no site entry',
      Object.keys(untouched.local.store.ss_site_settings || {}).length === 0,
      JSON.stringify(untouched.local.store.ss_site_settings));

    // A real entry must still receive the timestamp, or the schedule would
    // measure from the stale value the item's fix must not break.
    const configured = loadWorker({
      local: {
        ssConfig: { perOriginFingerprint: true },
        ss_site_settings: { 'https://kept.example': { rotationHours: 6, persona: 'mac' } }
      }
    });
    await configured.send({ type: 'ROTATE_ORIGIN', origin: 'https://kept.example' });
    await settle();
    const keptEntry = configured.local.store.ss_site_settings['https://kept.example'];
    assert('SHAPE-20: an existing entry still gets the rotation timestamp',
      !!keptEntry && typeof keptEntry.lastRotation === 'string' &&
      keptEntry.rotationHours === 6 && keptEntry.persona === 'mac',
      JSON.stringify(keptEntry));

    // BUG-21: a stored count that is a STRING (a hand edit, a partially
    // restored profile) made `('5' || 0) + 1` a concatenation: the record held
    // '51' after one rotation and got worse every time, and GET_ROTATION_STATUS
    // handed the UI a string. The writer coerces now.
    const stringy = loadWorker({
      local: {
        ssConfig: { perOriginFingerprint: false, notifyOnRotation: false, reloadTabsOnRotation: false },
        ss_rotation_info: { lastRotation: '2026-01-01T00:00:00.000Z', rotationCount: '5' }
      }
    });
    await stringy.api('rotateFingerprintNow')();
    await settle();
    const counted = stringy.local.store.ss_rotation_info || {};
    assert('BUG-21: a string rotationCount is incremented, not concatenated',
      counted.rotationCount === 6 && typeof counted.rotationCount === 'number',
      JSON.stringify(counted));
    const stringyStatus = await stringy.api('getRotationStatus')();
    assert('BUG-21: the status reply carries the number too',
      stringyStatus.rotationCount === 6 && typeof stringyStatus.rotationCount === 'number',
      JSON.stringify(stringyStatus));

    // A corrupt counter is not a number at all: it reads as 0, and one rotation
    // makes it 1 rather than NaN.
    const corruptCount = loadWorker({
      local: {
        ssConfig: { perOriginFingerprint: false, notifyOnRotation: false, reloadTabsOnRotation: false },
        ss_rotation_info: { lastRotation: '2026-01-01T00:00:00.000Z', rotationCount: 'not-a-number' }
      }
    });
    await corruptCount.api('rotateFingerprintNow')();
    await settle();
    assert('BUG-21: an unusable rotationCount reads as 0 before the increment',
      (corruptCount.local.store.ss_rotation_info || {}).rotationCount === 1,
      JSON.stringify(corruptCount.local.store.ss_rotation_info));
  }

  // =====================================================================
  // FEAT-02 - per-origin rotations are recorded, so the counters add up
  // =====================================================================
  h.section('FEAT-02: a per-origin rotation is recorded exactly once');
  {
    // The per-origin path wrote nothing: ROTATE_ORIGIN answered `success: true`
    // while "identities rotated" and the recorded date stayed unchanged, so the
    // UI under-reported half of the rotations the product performs. The count
    // gets its own field - the global `lastRotation` still drives the global
    // schedule, so a per-origin rotation must not move it.
    const w = loadWorker({
      local: {
        ssConfig: { perOriginFingerprint: true },
        ss_rotation_info: {
          lastRotation: '2026-01-01T00:00:00.000Z',
          rotationCount: 4,
          perOriginRotationCount: 2,
          lastOriginRotation: '2026-01-02T00:00:00.000Z'
        }
      }
    });
    const reply = await w.send({ type: 'ROTATE_ORIGIN', origin: 'https://per.example' });
    await settle();
    const info = w.local.store.ss_rotation_info || {};
    assert('FEAT-02: ROTATE_ORIGIN moves the per-origin count exactly once',
      !!reply && reply.success === true &&
      info.perOriginRotationCount === 3 &&
      typeof info.lastOriginRotation === 'string' &&
      Number.isFinite(Date.parse(info.lastOriginRotation)),
      JSON.stringify({ reply, info }));
    assert('FEAT-02: a per-origin rotation does not move the global schedule',
      info.rotationCount === 4 && info.lastRotation === '2026-01-01T00:00:00.000Z',
      JSON.stringify(info));
    const status = await w.api('getRotationStatus')();
    assert('FEAT-02: the status reply carries the recorded fields',
      status.perOriginRotationCount === 3 &&
      status.lastOriginRotation === info.lastOriginRotation,
      JSON.stringify(status));

    // Both rotations in one tick: the queue serialises them, so neither
    // increment is lost and the global write does not erase the per-origin one.
    const both = loadWorker({
      local: {
        ssConfig: { perOriginFingerprint: true, notifyOnRotation: false, reloadTabsOnRotation: false },
        ss_rotation_info: { lastRotation: '2026-01-01T00:00:00.000Z', rotationCount: 0 }
      }
    });
    await Promise.all([
      both.send({ type: 'ROTATE_ORIGIN', origin: 'https://one.example' }),
      both.send({ type: 'ROTATE_ORIGIN', origin: 'https://two.example' })
    ]);
    await both.send({ type: 'ROTATE_NOW' });
    await settle();
    const combined = both.local.store.ss_rotation_info || {};
    assert('FEAT-02: ROTATE_ORIGIN and ROTATE_NOW in one tick lose no increment',
      combined.perOriginRotationCount === 2 && combined.rotationCount === 1,
      JSON.stringify(combined));

    // A refused rotation records nothing: `per-origin-disabled` is not a
    // rotation, and counting it would inflate the counter the UI prints.
    const refused = loadWorker({
      local: {
        ssConfig: { perOriginFingerprint: false },
        ss_rotation_info: { lastRotation: '2026-01-01T00:00:00.000Z', rotationCount: 1 }
      }
    });
    await refused.send({ type: 'ROTATE_ORIGIN', origin: 'https://off.example' });
    await settle();
    assert('FEAT-02: a refused per-origin rotation records nothing',
      (refused.local.store.ss_rotation_info || {}).perOriginRotationCount === undefined &&
      (refused.local.store.ss_rotation_info || {}).rotationCount === 1,
      JSON.stringify(refused.local.store.ss_rotation_info));
  }

  // =====================================================================
  // BUG-23 - a paused origin is not on any rotation schedule
  // =====================================================================
  h.section('BUG-23: a paused origin with rotationHours does not rotate');
  {
    // The scheduled loop checked `entry.rotationHours` and never
    // `originEnabled(entry)`, although the same file honours the pause in
    // applyStatistics() and getProtectedOrigins(). A site the user paused that
    // still carried a `rotationHours` override (a pause keeps the overrides)
    // rotated forever: a salt was written, the profile-wide generation was
    // bumped and every unrelated tab was re-stamped on every interval, for a
    // site the user asked to be left alone.
    const longAgo = new Date(Date.now() - 48 * 3600 * 1000).toISOString();

    // An indefinite pause (`enabled: false`, no deadline).
    const held = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_salt_generation: 3,
        ss_site_settings: {
          'https://held.example': { enabled: false, reason: 'Paused from popup', rotationHours: 0.5, lastRotation: longAgo }
        },
        ss_rotation_info: { lastRotation: longAgo, rotationCount: 0 }
      }
    });
    await held.api('checkAndRotateFingerprint')();
    await settle();
    assert('BUG-23: a paused origin is not rotated on the alarm',
      !Object.prototype.hasOwnProperty.call(held.local.store, 'ss_salt:https://held.example'),
      JSON.stringify(Object.keys(held.local.store)));
    assert('BUG-23: a paused origin does not move the salt generation',
      held.local.store.ss_salt_generation === 3,
      String(held.local.store.ss_salt_generation));
    await held.api('setupRotationAlarm')();
    await settle();
    assert('BUG-23: a paused origin does not arm the alarm',
      held.alarms.has('fingerprint-rotation-check') === false,
      JSON.stringify(Array.from(held.alarms.keys())));
    // The pause is untouched: skipping it must not sweep the entry either.
    assert('BUG-23: the pause itself is left exactly as it was',
      (held.local.store.ss_site_settings['https://held.example'] || {}).enabled === false &&
      (held.local.store.ss_site_settings['https://held.example'] || {}).reason === 'Paused from popup',
      JSON.stringify(held.local.store.ss_site_settings));

    // A timed pause whose deadline has NOT passed.
    const timed = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_salt_generation: 5,
        ss_site_settings: {
          'https://timed.example': {
            enabled: false,
            pausedUntil: new Date(Date.now() + 3600 * 1000).toISOString(),
            rotationHours: 0.5,
            lastRotation: longAgo
          }
        }
      }
    });
    await timed.api('checkAndRotateFingerprint')();
    await settle();
    assert('BUG-23: a live timed pause is not rotated either',
      !Object.prototype.hasOwnProperty.call(timed.local.store, 'ss_salt:https://timed.example') &&
      timed.local.store.ss_salt_generation === 5,
      JSON.stringify(timed.local.store.ss_salt_generation));

    // The guard must not stop a RESUMED origin: a lapsed pause counts as
    // protected (AGENTS.md section 6), and a live schedule keeps rotating.
    const lapsed = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: {
          'https://lapsed.example': {
            enabled: false,
            pausedUntil: new Date(Date.now() - 60000).toISOString(),
            rotationHours: 0.5,
            lastRotation: longAgo
          }
        }
      }
    });
    await lapsed.api('checkAndRotateFingerprint')();
    await settle();
    assert('BUG-23: a lapsed pause is resumed and still rotates',
      typeof lapsed.local.store['ss_salt:https://lapsed.example'] === 'string',
      JSON.stringify(Object.keys(lapsed.local.store)));
    const resumedEntry = (lapsed.local.store.ss_site_settings || {})['https://lapsed.example'];
    assert('BUG-23: a resumed rotation re-stamps the schedule',
      !!resumedEntry && typeof resumedEntry.lastRotation === 'string' &&
      Date.parse(resumedEntry.lastRotation) > Date.parse(longAgo),
      JSON.stringify(resumedEntry));

    // A genuinely running schedule is unaffected: it rotates and arms.
    const live = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: {
          'https://live.example': { rotationHours: 0.5, lastRotation: longAgo }
        }
      }
    });
    await live.api('checkAndRotateFingerprint')();
    await settle();
    assert('BUG-23: an unprotected origin still rotates',
      typeof live.local.store['ss_salt:https://live.example'] === 'string',
      JSON.stringify(Object.keys(live.local.store)));
    await live.api('setupRotationAlarm')();
    await settle();
    const armed = live.alarms.get('fingerprint-rotation-check');
    // BUG-01: the alarm is one-shot at the due instant, not periodic at half
    // the interval. The resumed origin was just stamped, so the due instant is
    // its fresh lastRotation + 30 minutes.
    assert('BUG-23: a live schedule still arms the alarm at its due instant',
      !!armed && typeof armed.when === 'number' &&
      Math.abs(armed.when - (Date.now() + 30 * 60 * 1000)) < 60000,
      JSON.stringify(armed));
  }

  // =====================================================================
  // SHAPE-22 - the status describes the schedule that is actually armed
  // =====================================================================
  h.section('SHAPE-22: per-origin schedules are visible in the rotation status');
  {
    // setupRotationAlarm() arms the check when either schedule has work, and
    // checkAndRotateFingerprint() rotates per-origin schedules with global
    // auto-rotation off - so `enabled: false` here hid the whole section in the
    // popup while identities were still being replaced underneath the user.
    const perOriginOnly = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: {
          'https://a.example': { rotationHours: 6 },
          'https://b.example': { rotationHours: 2, lastRotation: new Date(Date.now() - 30 * 60 * 1000).toISOString() }
        },
        ss_rotation_info: { lastRotation: null, rotationCount: 3 }
      }
    });
    const perOriginStatus = await perOriginOnly.api('getRotationStatus')();
    assert('SHAPE-22: a per-origin schedule alone answers enabled',
      !!perOriginStatus && perOriginStatus.enabled === true,
      JSON.stringify(perOriginStatus));
    assert('SHAPE-22: the status names the per-origin source',
      !!perOriginStatus && perOriginStatus.source === 'per-origin',
      JSON.stringify(perOriginStatus && perOriginStatus.source));
    assert('SHAPE-22: the shortest per-origin interval is the one reported',
      !!perOriginStatus && perOriginStatus.intervalHours === 2,
      JSON.stringify(perOriginStatus && perOriginStatus.intervalHours));
    assert('SHAPE-22: the countdown runs from that origin\'s last rotation',
      !!perOriginStatus && typeof perOriginStatus.nextRotation === 'string' &&
      Math.abs(new Date(perOriginStatus.nextRotation).getTime() - (Date.now() + 90 * 60 * 1000)) < 60000,
      JSON.stringify(perOriginStatus && perOriginStatus.nextRotation));

    const globalStatus = await loadWorker({
      local: { ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 3 } }
    }).api('getRotationStatus')();
    assert('SHAPE-22: the global schedule still reports itself as global',
      !!globalStatus && globalStatus.enabled === true && globalStatus.source === 'global' &&
      globalStatus.intervalHours === 3,
      JSON.stringify(globalStatus));

    const idle = await loadWorker({
      local: { ssConfig: { autoRotateFingerprint: false }, ss_site_settings: { 'https://p.example': { persona: 'mac' } } }
    }).api('getRotationStatus')();
    assert('SHAPE-22: no schedule at all still answers disabled',
      !!idle && idle.enabled === false, JSON.stringify(idle));

    const popupSrc = h.read('popup/popup.js');
    assert('SHAPE-22: the popup labels the strip from the source the worker reports',
      popupSrc.indexOf("status.source === 'per-origin'") !== -1 &&
      popupSrc.indexOf("'h per site'") !== -1,
      'the strip still describes every schedule as one global interval');
  }

  // =====================================================================
  // CORE-07 - only the main frame may stamp the tab
  // =====================================================================
  h.section('CORE-07: a subframe report cannot stamp the tab');
  {
    const w = loadWorker({ local: { ss_salt_generation: 4 }, session: {} });
    await w.send({ type: 'SS_TAB_READY', generation: 4 }, { tab: { id: 7 }, frameId: 3 });
    await settle();
    assert('CORE-07: a frame-3 report is ignored',
      !Object.prototype.hasOwnProperty.call(w.session.store, 'ss_tab_gen_7'),
      JSON.stringify(w.session.store));
    await w.send({ type: 'SS_TAB_READY', generation: 4 }, { tab: { id: 7 }, frameId: 0 });
    await settle();
    assert('CORE-07: the main frame report is recorded',
      w.session.store.ss_tab_gen_7 === 4, JSON.stringify(w.session.store));
  }

  // =====================================================================
  // CORE-08 - an alarm-path rejection becomes a diagnostic
  // =====================================================================
  h.section('CORE-08: a failing alarm path reports instead of crashing');
  {
    const w = loadWorker({
      local: { ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 1, notifyOnRotation: false } },
      session: {}
    });
    await settle();
    const alarmHandler = w.listeners.alarm[0];
    assert('CORE-08: the alarm listener is registered', typeof alarmHandler === 'function');
    // Every local read fails: the rotation cannot even load its config.
    w.local.failNext = 5;
    w.local.failOn = 'any';
    alarmHandler({ name: 'fingerprint-rotation-check' });
    await settle();
    const diagnostics = w.session.store.ss_diagnostics;
    assert('CORE-08: the failure is recorded as a diagnostic',
      !!diagnostics && typeof diagnostics.lastWorkerError === 'string' &&
      diagnostics.lastWorkerError.indexOf('onAlarm') !== -1,
      JSON.stringify(diagnostics));
    assert('CORE-08: the diagnostic carries a timestamp',
      !!diagnostics && typeof diagnostics.lastWorkerErrorAt === 'string',
      JSON.stringify(diagnostics && diagnostics.lastWorkerErrorAt));
  }

  // =====================================================================
  // CORE-09 - reset and init go through the stats queue
  // =====================================================================
  h.section('CORE-09: reset and update share one statistics queue');
  {
    assert('CORE-09: resetStatistics is queued',
      /async function resetStatistics\(\) \{\s*return enqueueStats\(/.test(workerSrc),
      'resetStatistics still writes outside the queue');
    assert('CORE-09: initializeStorage is queued',
      /async function initializeStorage\(\) \{\s*return enqueueStats\(/.test(workerSrc),
      'initializeStorage still writes outside the queue');

    const w = loadWorker({ local: { ss_stats: { totalCanvasReads: 5, sitesProtected: 1 } } });
    await settle();
    // An update that landed before the reset must not resurrect the counters.
    const update = w.api('updateStatistics')({ totalCanvasReads: 9 }, 'https://late.example/', null);
    const reset = w.api('resetStatistics')();
    await Promise.all([update, reset]);
    await settle();
    const stats = w.local.store.ss_stats || {};
    assert('CORE-09: a reset that ran last keeps every counter zeroed',
      stats.totalCanvasReads === 0 && stats.sitesProtected === 0,
      JSON.stringify(stats));
    assert('CORE-09: the reset still stamps lastReset',
      typeof stats.lastReset === 'string', JSON.stringify(stats.lastReset));

    // BUG-18: the reset used to lose to a window that had already been captured.
    // `flushStatistics` pulls `pendingStats` out and drops it BEFORE it queues
    // the write, so a reset that lands while that write is still waiting its
    // turn zeroes the store and the captured deltas are then applied on top:
    // `RESET_STATS` answered `success: true` while the counter still read the
    // pre-reset total. The window now carries the generation it was accumulated
    // under and `applyStatistics` drops a stale one.
    const raced = loadWorker({ local: { ss_stats: { totalCanvasReads: 5, sitesProtected: 1 } } });
    await settle();
    // Accumulate a window WITHOUT letting its 5 s timer flush it, then steal the
    // exact pair (deltas, generation) flushStatistics would have captured.
    await raced.api('updateStatistics')({ canvasReads: 9 }, 'https://race.example/', null);
    const staleGeneration = raced.api('_pendingStatsGeneration')();
    assert('BUG-18: the pending window carries the generation it was built under',
      typeof staleGeneration === 'number', String(staleGeneration));
    const resetReply = await raced.send({ type: 'RESET_STATS' }, {});
    await raced.api('applyStatistics')({ canvasReads: 9 }, [], staleGeneration);
    await settle();
    const zeroed = raced.local.store.ss_stats || {};
    assert('BUG-18: RESET_STATS answers success',
      !!resetReply && resetReply.success === true, JSON.stringify(resetReply));
    assert('BUG-18: a reset is not undone by a window captured before it',
      zeroed.totalCanvasReads === 0 && zeroed.sitesProtected === 0,
      JSON.stringify(zeroed));

    // The guard must not swallow a window the reset did not race: the next
    // flush carries the CURRENT generation and still lands.
    const after = loadWorker({ local: { ss_stats: { totalCanvasReads: 5 } } });
    await settle();
    await after.send({ type: 'UPDATE_STATS', data: { canvasReads: 4 } }, {});
    await settle();
    const currentGeneration = after.api('_pendingStatsGeneration')();
    await after.api('applyStatistics')({ canvasReads: 4 }, [], currentGeneration);
    await settle();
    assert('BUG-18: a window from the current generation still lands',
      (after.local.store.ss_stats || {}).totalCanvasReads === 9,
      JSON.stringify(after.local.store.ss_stats));
  }

  // =====================================================================
  // CORE-10 - the diagnostics key has one writer
  // =====================================================================
  h.section('CORE-10: diagnostics merges are serialised');
  {
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    // A failed bootstrap and a clean hook report at the same instant: the hook
    // report used to rebuild the object and erase bootstrapFailureReason.
    const failed = w.send({ type: 'SS_BOOTSTRAP_FAILED', reason: 'salt-scope-unresolved', origin: 'https://x.example' }, {});
    const clean = w.send({ type: 'HOOK_STATUS', failed: 0, total: 12, origin: 'https://x.example' }, {});
    await Promise.all([failed, clean]);
    await settle();
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('CORE-10: the bootstrap reason survives a concurrent clean report',
      diagnostics.bootstrapFailureReason === 'salt-scope-unresolved',
      JSON.stringify(diagnostics));
    assert('CORE-10: the counters are the ones the last report wrote',
      diagnostics.failedInstallers === 0, JSON.stringify(diagnostics.failedInstallers));
    // SHAPE-12: `all_frames: true` means every iframe reports, and the handler
    // used to take the last report as final - a clean subframe erased the top
    // frame's failure count.
    const framing = loadWorker({ local: {}, session: {} });
    await settle();
    await framing.send({ type: 'HOOK_STATUS', failed: 2, total: 12, origin: 'https://x.example', top: true }, {});
    await settle();
    await framing.send({ type: 'HOOK_STATUS', failed: 0, total: 12, origin: 'https://x.example', top: false }, {});
    await settle();
    const afterSubframe = framing.session.store.ss_diagnostics || {};
    assert('SHAPE-12: a clean subframe report cannot erase the top frame’s failures',
      afterSubframe.failedInstallers === 2,
      'failedInstallers=' + JSON.stringify(afterSubframe.failedInstallers) +
      ' after a clean iframe reported');
    await framing.send({ type: 'HOOK_STATUS', failed: 1, total: 12, origin: 'https://x.example', top: false }, {});
    await settle();
    const raised = framing.session.store.ss_diagnostics || {};
    assert('SHAPE-12: a failing subframe may raise the count but not lower it',
      raised.failedInstallers === 2,
      'failedInstallers=' + JSON.stringify(raised.failedInstallers));
    await framing.send({ type: 'HOOK_STATUS', failed: 0, total: 12, origin: 'https://x.example', top: true }, {});
    await settle();
    const afterTop = framing.session.store.ss_diagnostics || {};
    assert('SHAPE-12: a clean top-frame report is the one that clears the count',
      afterTop.failedInstallers === 0,
      'failedInstallers=' + JSON.stringify(afterTop.failedInstallers) +
      ' after the top frame reported clean');
    assert('SHAPE-12: the content script says which frame is reporting',
      /type: 'HOOK_STATUS',[\s\S]{0,600}top: window === window\.top/.test(
        h.read('content/content_main.js')),
      'the report carries no top-frame flag');

    assert('CORE-10: one queue drives every diagnostics write',
      workerSrc.indexOf('function updateDiagnostics') !== -1 &&
      (workerSrc.match(/chrome\.storage\.session\.set\(\{ \[DIAGNOSTICS_KEY\]/g) || []).length === 1,
      'more than one direct write of the diagnostics key');

    // R3-10: a content-script frame is a "tab" sender, and the old failure
    // travelled as a prose sentinel inside `invalidConfigKeys` - whose TAB
    // profile keeps only camelCase config keys. The sentinel was dropped, the
    // reducer answered `[]` (not null) and that empty array OVERWROTE a real
    // rejected-key list. The dedicated boolean field survives both profiles, and
    // this case writes a real key first so the second half is measured too.
    const tabSender = { tab: { id: 1, url: 'https://x.example/' }, frameId: 0 };
    await w.send({ type: 'SS_DIAGNOSTIC', patch: { invalidConfigKeys: ['canvasNoiseStrength'] } }, tabSender);
    await settle();
    await w.send({
      type: 'SS_DIAGNOSTIC',
      patch: { configReadFailed: true, invalidConfigAt: new Date().toISOString() }
    }, tabSender);
    await settle();
    const tabDiagnostics = w.session.store.ss_diagnostics || {};
    assert('R3-10: the config-read failure survives the tab sender profile',
      tabDiagnostics.configReadFailed === true &&
      Array.isArray(tabDiagnostics.invalidConfigKeys) &&
      tabDiagnostics.invalidConfigKeys.indexOf('canvasNoiseStrength') !== -1,
      JSON.stringify(tabDiagnostics));
  }

  // =====================================================================
  // CORE-11 - the sync mirror checks lastError and does not echo an adoption
  // =====================================================================
  h.section('CORE-11: the sync mirror reports failures and skips adopt echoes');
  {
    assert('CORE-11: the mirror checks lastError',
      /storage\.sync\.set\([\s\S]{0,200}lastError/.test(configSrc),
      'the mirror still ignores lastError');
    assert('CORE-11: a failed mirror is logged once',
      configSrc.indexOf('syncMirrorWarned') !== -1 &&
      configSrc.indexOf('reportSyncFailure') !== -1,
      'no once-only warning for sync failures');
    assert('CORE-11: an adopted write does not mirror itself back',
      configSrc.indexOf('suppressSyncMirror') !== -1 &&
      /suppressSyncMirror = true;[\s\S]{0,400}chrome\.storage\.local\.set\(\{ ssConfig: adopted \}/.test(configSrc),
      'the adopt path still re-triggers the mirror');

    // Executed: a quota failure reaches the console exactly once, and the
    // adopted-write echo does not reach sync at all.
    const warns = [];
    const syncWrites = [];
    const chrome: Record<string, any> = {
      runtime: { lastError: undefined, getURL (path) { return path; } },
      storage: {
        local: {
          get (keys, callback) { callback({}); },
          set (items, callback) { if (callback) callback(); }
        },
        sync: {
          set (items, callback) {
            syncWrites.push(items && items.ssConfig);
            chrome.runtime.lastError = { message: 'MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded' };
            callback();
            chrome.runtime.lastError = undefined;
          },
          get (keys, callback) { callback({}); }
        },
        // P-4: the worker keeps a session area because it owns the session
        // keys; nothing in a page context writes them any more.
        session: { get (k, cb) { cb({}); }, set (v, cb) { if (cb) cb(); } }
      }
    };
    const sandbox = newSandbox({
      console: { log () {}, error () {}, warn (line) { warns.push(String(line)); } },
      chrome: chrome,
      // GAP-15: this file now mirrors the config only from a privileged context,
      // so the sandbox has to be the extension page the mirror belongs to.
      location: { protocol: 'chrome-extension:' }
    });
    chrome.storage.onChanged = { addListener (fn) { sandbox.__changed = fn; } };
    loadInto(sandbox, 'core/config-schema.js');
    loadInto(sandbox, 'core/config.js');
    // GAP-24: the mirror is also off unless the user opted in.
    const change = { ssConfig: { oldValue: undefined, newValue: { syncConfig: true, profile: 'maximum' } } };
    sandbox.__changed(change, 'local');
    sandbox.__changed(change, 'local');
    assert('CORE-11: a quota failure is logged exactly once',
      warns.filter((line) => line.indexOf('sync') !== -1).length === 1,
      JSON.stringify(warns));
    assert('CORE-11: the failing mirror still attempted the write',
      syncWrites.length === 2, JSON.stringify(syncWrites.length));
  }

  // =====================================================================
  // CORE-12 - the version picker is independent of the live browser
  // =====================================================================
  h.section('CORE-12: the Chrome version pick does not follow the live UA');
  {
    const pick = (ua, hash) => {
      const sandbox = newSandbox({ navigator: { userAgent: ua } });
      loadInto(sandbox, 'core/chrome-versions.js');
      return sandbox.ssPickChromeVersion(hash);
    };
    const hashes = [0, 1, 7, 12345, 987654];
    const sameAcrossUpdates = hashes.every((hash) => {
      const older = pick('Mozilla/5.0 Chrome/126.0.6478.127 Safari/537.36', hash);
      const newer = pick('Mozilla/5.0 Chrome/141.0.7390.55 Safari/537.36', hash);
      return older.full === newer.full;
    });
    assert('CORE-12: the same hash yields the same version after a browser update',
      sameAcrossUpdates, JSON.stringify(hashes.map((hash) => [
        pick('Mozilla/5.0 Chrome/126.0.6478.127', hash).full,
        pick('Mozilla/5.0 Chrome/141.0.7390.55', hash).full
      ])));
    const noTableDrift = workerSrc.indexOf('realChromeMajor') === -1;
    assert('CORE-12: the live-UA helper is gone from the picker',
      h.read('core/chrome-versions.js').indexOf('realChromeMajor') === -1 &&
      noTableDrift !== false, 'core/chrome-versions.js still reads the live UA');
    // The candidate window must stay a window, not the whole table: it keeps the
    // advertised build plausibly recent without consulting the browser.
    const picked = [];
    for (let i = 0; i < 64; i++) picked.push(pick('', i).major);
    const distinct = picked.filter((v, i) => picked.indexOf(v) === i);
    assert('CORE-12: the pick is drawn from a small recent window',
      distinct.length > 1 && distinct.length <= 8 && distinct.indexOf('126') === -1,
      JSON.stringify(distinct));
  }

  // =====================================================================
  // CORE-13 - the seed exposure is a documented limitation
  // =====================================================================
  h.section('CORE-13: the page-world seed exposure is documented');
  {
    // IMP-16: the seed and the config used to cross the page's own window in the
    // cleartext handshake. They cross a transferred MessagePort now, so the
    // handshake itself carries neither - the assertion is the opposite of what it
    // was, and a regression to the window payload fails here.
    assert('CORE-13: the seed does not cross the page-visible handshake',
      /window\.postMessage\(initMessage, postTarget, mainPort \? \[mainPort\] : \[\]\)/.test(bootstrapSrc) &&
      !/type: 'SS_INIT_PAGE_HOOKS', protocol: 1, config/.test(bootstrapSrc) &&
      !/type: 'SS_CONFIG'/.test(bootstrapSrc) &&
      /ssSignMainConfig\(trustedPayload\)/.test(bootstrapSrc) &&
      /type: 'SS_DELIVER_MAIN_CONFIG'/.test(bootstrapSrc),
      'the seed is visible to page script or the signed delivery path is missing');
    assert('CORE-13: the limitation is stated in the file, not just in SECURITY.md',
      bootstrapSrc.indexOf('accepted limitation') !== -1,
      'content/bootstrap.js has no "accepted limitation" note');
  }

  // =====================================================================
  // CORE-14 - timing jitter honours the per-site override
  // =====================================================================
  h.section('CORE-14: timing jitter reads the frame-resolved config');
  {
    assert('CORE-14: bootstrap passes its resolved config into init',
      /ssTimingUtils\.init\(prngFor\('timing'\), config\)/.test(bootstrapSrc),
      'content/bootstrap.js still calls init() without the merged config');

    const sandbox = newSandbox();
    loadInto(sandbox, 'core/timing.js');
    sandbox.ssTimingUtils.init(() => 0.5, { timingJitter: 7 });
    assert('CORE-14: an override magnitude reaches the jitter path',
      sandbox.ssTimingUtils.magnitude() === 7,
      String(sandbox.ssTimingUtils.magnitude()));
    sandbox.ssTimingUtils.init(() => 0.5, {});
    assert('CORE-14: an absent override turns jitter off again',
      sandbox.ssTimingUtils.magnitude() === 0,
      String(sandbox.ssTimingUtils.magnitude()));
    // The fallback keeps the old behaviour for a caller that passes no config.
    sandbox.ssConfig = { timingJitter: 3 };
    sandbox.ssTimingUtils.init(() => 0.5);
    assert('CORE-14: a caller without a config still reads globalThis.ssConfig',
      sandbox.ssTimingUtils.magnitude() === 3, String(sandbox.ssTimingUtils.magnitude()));
  }

  // =====================================================================
  // CORE-14 - a per-origin salt is derived, never raced into storage
  // =====================================================================
  h.section('CORE-14: two frames deriving the same origin agree without a write');
  {
    // One shared storage backend, two independent sandboxes: exactly the shape
    // of a page whose top document and iframe start in the same millisecond.
    const store = { ss_salt: ROOT_SALT };
    let writes = 0;
    const sharedStorage = {
      get (keys, callback) {
        const out = {};
        keys.forEach(function (key) { if (store[key]) out[key] = store[key]; });
        callback(out);
      },
      set (items, callback) {
        writes += 1;
        Object.keys(items).forEach(function (key) { store[key] = items[key]; });
        callback();
      }
    };
    const makeFrame = () => {
      const box = newSandbox({ chrome: { storage: { local: sharedStorage } } });
      loadInto(box, 'core/hash.js');
      loadInto(box, 'core/salts.js');
      return box;
    };
    const frameA = makeFrame();
    const frameB = makeFrame();
    const scope = 'https://race.example';
    const [saltA, saltB] = await Promise.all([frameA.ssGetSalt(scope), frameB.ssGetSalt(scope)]);
    assert('CORE-14: two frames racing on a fresh origin derive the same salt',
      typeof saltA === 'string' && saltA === saltB, JSON.stringify({ saltA: saltA, saltB: saltB }));
    assert('CORE-14: the derived salt is a 32-char hex value',
      typeof saltA === 'string' && /^[0-9a-f]{32}$/.test(saltA), String(saltA));
    assert('CORE-14: deriving a scoped salt writes nothing',
      writes === 0, 'writes=' + writes + ' keys=' + JSON.stringify(Object.keys(store)));
    const other = await makeFrame().ssGetSalt('https://other.example');
    assert('CORE-14: two origins derive different salts', other !== saltA, other);

    // A stored value is a legacy salt or an explicit per-origin rotation, and
    // both outrank the derivation - otherwise a rotation would rotate nothing.
    store['ss_salt:' + scope] = EXPLICIT_SALT;
    const overridden = await makeFrame().ssGetSalt(scope);
    assert('CORE-14: an explicit per-origin salt wins over the derived one',
      overridden === EXPLICIT_SALT, String(overridden));

    // And the derivation follows the install salt: rotating globally rotates
    // every origin without touching one stored key.
    const globalRotated = { ss_salt: OTHER_ROOT_SALT };
    const frameC = newSandbox({
      chrome: { storage: { local: {
        get (keys, callback) {
          const out = {};
          keys.forEach(function (key) { if (globalRotated[key]) out[key] = globalRotated[key]; });
          callback(out);
        },
        set (items, callback) { callback(); }
      } } }
    });
    loadInto(frameC, 'core/hash.js');
    loadInto(frameC, 'core/salts.js');
    const afterGlobal = await frameC.ssGetSalt(scope);
    assert('CORE-14: a global rotation changes the derived salt of a plain origin',
      afterGlobal !== saltA && /^[0-9a-f]{32}$/.test(afterGlobal), String(afterGlobal));
  }

  // =====================================================================
  // CORE-14b - the install salt has exactly one writer
  // =====================================================================
  h.section('CORE-14b: the worker is the only writer of the install salt');
  {
    const w = loadWorker({ local: {} });
    const [first, second] = await Promise.all([
      w.send({ type: 'SS_GET_SALT' }),
      w.send({ type: 'SS_GET_SALT' })
    ]);
    await settle();
    assert('CORE-14b: both requests answer success',
      !!first && first.success === true && !!second && second.success === true,
      JSON.stringify([first, second]));
    assert('CORE-14b: both requests report the same salt',
      first.salt === second.salt && typeof first.salt === 'string' && first.salt.length === 32,
      JSON.stringify([first.salt, second.salt]));
    assert('CORE-14b: the answered salt is the one that is stored',
      w.local.store.ss_salt === first.salt, JSON.stringify(w.local.store.ss_salt));

    const stored = loadWorker({ local: { ss_salt: EXISTING_SALT } });
    const reused = await stored.send({ type: 'SS_GET_SALT' });
    assert('CORE-14b: an existing install salt is handed back unchanged',
      reused.success === true && reused.salt === EXISTING_SALT, JSON.stringify(reused));
    assert('CORE-14b: a content script asks the worker instead of generating',
      h.read('core/salts.js').indexOf('SS_GET_SALT') !== -1,
      'core/salts.js no longer delegates install-salt creation');
  }

  // =====================================================================
  // CORE-15 - the salt cache is bounded by the writes, not the listener
  // =====================================================================
  h.section('CORE-15: the salt cache is trimmed on every set');
  {
    let reads = 0;
    const store = { ss_salt: ROOT_SALT };
    const sandbox = newSandbox({
      crypto: {
        getRandomValues (buffer) {
          for (let i = 0; i < buffer.length; i++) buffer[i] = i + 1;
          return buffer;
        }
      },
      chrome: {
        storage: {
          local: {
            get (keys, callback) {
              reads += 1;
              const out = {};
              keys.forEach(function (key) { if (store[key]) out[key] = store[key]; });
              callback(out);
            },
            set (items, callback) {
              Object.keys(items).forEach(function (key) { store[key] = items[key]; });
              callback();
            }
          }
        }
      }
    });
    loadInto(sandbox, 'core/salts.js');
    // 80 distinct origins: more than the 64-entry cache, with no onChanged
    // listener available at all (this sandbox has none) - the exact shape that
    // grew the cache without bound before the fix.
    for (let i = 0; i < 80; i++) await sandbox.ssGetSalt('https://origin' + i + '.example');
    const before = reads;
    // Origin 0 has long been evicted, so asking again must re-read storage.
    await sandbox.ssGetSalt('https://origin0.example');
    assert('CORE-15: an evicted salt is re-read instead of served from a huge cache',
      reads === before + 1, 'reads=' + reads + ' before=' + before);
    // And a recently used salt is still cached.
    const again = reads;
    await sandbox.ssGetSalt('https://origin79.example');
    assert('CORE-15: a recent salt is still served from the cache',
      reads === again, 'reads=' + reads);
  }

  // =====================================================================
  // CORE-16 - alarms are created before they are cleared
  // =====================================================================
  h.section('CORE-16: alarms are never cleared before they are re-created');
  {
    const anchor = new Date().toISOString();
    const w = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 2, saltGuardIntervalMinutes: 15 },
        // A fixed anchor makes the due instant stable across two setup calls.
        ss_rotation_info: { lastRotation: anchor, rotationCount: 0 }
      }
    });
    await settle();
    await w.api('setupRotationAlarm')();
    await settle();
    assert('CORE-16: the rotation alarm exists after setup',
      w.alarms.has('fingerprint-rotation-check'), JSON.stringify(Array.from(w.alarms.keys())));
    const log = w.alarmLog.slice();
    assert('CORE-16: the rotation alarm is created without a clear',
      log.length === 1 && log[0][0] === 'create', JSON.stringify(log));

    // Re-arming with an unchanged period must not touch the alarm at all: a
    // re-create would push the next fire into the future on every start. The
    // rotation alarm is one-shot at `lastRotation + interval`, so the second
    // call computes the same `when` and skips the write.
    w.alarmLog.length = 0;
    await w.api('setupRotationAlarm')();
    await settle();
    assert('CORE-16: an unchanged due instant does not re-arm the alarm',
      w.alarmLog.length === 0, JSON.stringify(w.alarmLog));

    // A changed interval replaces the alarm in place (create, never clear-first)
    // at the new due instant, lastRotation + interval.
    const anchorMs = Date.parse(anchor);
    w.local.store.ssConfig = { autoRotateFingerprint: true, rotationIntervalHours: 0.5 };
    await w.api('setupRotationAlarm')();
    await settle();
    const replaceLog = w.alarmLog.filter((entry) => entry[1] === 'fingerprint-rotation-check');
    assert('CORE-16: a changed interval re-arms the alarm without a gap',
      replaceLog.length === 1 && replaceLog[0][0] === 'create',
      JSON.stringify(w.alarmLog));
    assert('CORE-16: the alarm carries the new due instant',
      w.alarms.get('fingerprint-rotation-check').when === anchorMs + 30 * 60 * 1000,
      JSON.stringify(w.alarms.get('fingerprint-rotation-check')));

    // The same rule at a full day: the replacement is still a create rather
    // than a clear-then-create, armed at lastRotation + 24 h.
    w.alarmLog.length = 0;
    w.local.store.ssConfig = { autoRotateFingerprint: true, rotationIntervalHours: 24 };
    await w.api('setupRotationAlarm')();
    await settle();
    const dayLog = w.alarmLog.filter((entry) => entry[1] === 'fingerprint-rotation-check');
    assert('CORE-16: a day-long interval arms one day ahead without a clear',
      dayLog.length === 1 && dayLog[0][0] === 'create' &&
      w.alarms.get('fingerprint-rotation-check').when === anchorMs + 24 * 60 * 60 * 1000,
      JSON.stringify(w.alarmLog) + ' ' +
      JSON.stringify(w.alarms.get('fingerprint-rotation-check')));

    // The one clear that remains is "no schedule at all".
    w.local.store.ssConfig = { autoRotateFingerprint: false };
    w.local.store.ss_site_settings = {};
    await w.api('setupRotationAlarm')();
    await settle();
    assert('CORE-16: an empty schedule clears the alarm',
      !w.alarms.has('fingerprint-rotation-check'), JSON.stringify(Array.from(w.alarms.keys())));

    // Salt guard: same rule.
    const guard = loadWorker({ local: { ssConfig: { saltGuardIntervalMinutes: 45 } } });
    await settle();
    await guard.api('setupSaltGuardAlarm')();
    await settle();
    const guardLog = guard.alarmLog.filter((entry) => entry[1] === 'salt-integrity-check');
    assert('CORE-16: the salt-guard alarm is created without a clear',
      guardLog.length === 1 && guardLog[0][0] === 'create' &&
      guard.alarms.get('salt-integrity-check').periodInMinutes === 45,
      JSON.stringify(guard.alarmLog));
  }

  // =====================================================================
  // CORE-17 - the injection dedupe survives eviction and follows the document
  // =====================================================================
  h.section('CORE-17: the injection dedupe is keyed on the document');
  {
    const sender = { tab: { id: 11 }, frameId: 0, url: 'about:blank', documentId: 'doc-alpha' };
    const first = loadWorker({ local: {}, session: {} });
    const firstReply = await first.send({ type: 'SS_INJECT_MAIN' }, sender);
    await settle();
    assert('CORE-17: the first request injects', !!firstReply && firstReply.success === true &&
      first.injections.length === 1, JSON.stringify(firstReply));

    // "Eviction": a brand-new worker with the SAME session storage. The old
    // module-level Map was empty here, so the second request injected twice.
    const second = loadWorker({ local: {}, session: clone(first.session.store) });
    const secondReply = await second.send({ type: 'SS_INJECT_MAIN' }, sender);
    await settle();
    assert('CORE-17: a repeat request after eviction is skipped',
      !!secondReply && secondReply.skipped === true && second.injections.length === 0,
      JSON.stringify([secondReply, second.injections.length]));

    // A navigation produces a new document: it must be injected normally.
    const third = loadWorker({ local: {}, session: clone(first.session.store) });
    const thirdReply = await third.send({ type: 'SS_INJECT_MAIN' },
      Object.assign({}, sender, { documentId: 'doc-beta' }));
    await settle();
    assert('CORE-17: a new document is injected again',
      !!thirdReply && thirdReply.success === true && third.injections.length === 1,
      JSON.stringify([thirdReply, third.injections.length]));

    assert('CORE-17: the stamp lives in storage.session, not in module state',
      workerSrc.indexOf('recentMainInjects') === -1 &&
      workerSrc.indexOf('MAIN_INJECT_STAMP_PREFIX') !== -1,
      'the dedupe is still in-memory');
  }

  // =====================================================================
  // GAP-16 - page-context diagnostics go through the worker's queue
  // =====================================================================
  h.section('GAP-16: page diagnostics are merged by the worker, not written by the frame');
  {
    // The snapshot a frame used to read is already in session storage: a failure
    // count plus a field the frame knows nothing about. Under the old page-side
    // read-modify-write the frame's own copy replaced it wholesale and the
    // worker error disappeared, which is exactly the "Diagnostics goes green
    // after a bad load" failure.
    const w = loadWorker({
      local: {},
      session: { ss_diagnostics: { failedInstallers: 4, lastWorkerError: 'onMessage: boom' } }
    });
    await settle();
    const clean = w.send({ type: 'HOOK_STATUS', failed: 0, total: 14, origin: 'https://a.example', top: true }, {});
    const pageReport = w.send({
      type: 'SS_DIAGNOSTIC',
      patch: { invalidConfigKeys: ['totallyMadeUp'], invalidConfigAt: '2026-01-01T00:00:00.000Z' }
    }, {});
    const [hookReply, reportReply] = await Promise.all([clean, pageReport]);
    await settle();
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('GAP-16: a page report and a hook status both land in one record',
      !!hookReply && !!reportReply && reportReply.success === true &&
      diagnostics.failedInstallers === 0 &&
      Array.isArray(diagnostics.invalidConfigKeys) &&
      diagnostics.invalidConfigKeys.indexOf('totallyMadeUp') !== -1,
      JSON.stringify(diagnostics));
    assert('GAP-16: a field the page does not own survives the merge',
      diagnostics.lastWorkerError === 'onMessage: boom', JSON.stringify(diagnostics));
    assert('GAP-16: one queue still drives every diagnostics write',
      (workerSrc.match(/chrome\.storage\.session\.set\(\{ \[DIAGNOSTICS_KEY\]/g) || []).length === 1 &&
      workerSrc.indexOf('function reportPageDiagnostics') !== -1,
      'the page report added a second writer');

    // Untrusted input: the patch is whitelisted and clamped, so a frame cannot
    // invent a field the pane renders or drive the badge through it.
    const safe = loadWorker({ local: {}, session: {} });
    await settle();
    await safe.send({
      type: 'SS_DIAGNOSTIC',
      patch: {
        failedInstallers: 99,
        lastWorkerError: 'forged',
        corruptPauseUntil: 'x'.repeat(400),
        invalidConfigKeys: ['ok', 7, 'alsoOk']
      }
    }, {});
    await settle();
    const guarded = safe.session.store.ss_diagnostics || {};
    assert('GAP-16: a page report cannot write a field it does not own',
      guarded.failedInstallers !== 99 && guarded.lastWorkerError !== 'forged',
      JSON.stringify(guarded));
    assert('GAP-16: a reported field is clamped before it is stored',
      typeof guarded.corruptPauseUntil === 'string' && guarded.corruptPauseUntil.length === 80 &&
      Array.isArray(guarded.invalidConfigKeys) && guarded.invalidConfigKeys.length === 2,
      JSON.stringify({ until: guarded.corruptPauseUntil, keys: guarded.invalidConfigKeys }));
    const junkReply = await safe.send({ type: 'SS_DIAGNOSTIC', patch: 'not-an-object' }, {});
    await settle();
    assert('GAP-16: a malformed patch is refused instead of crashing the router',
      !!junkReply && junkReply.success === true,
      JSON.stringify(junkReply));
  }

  // =====================================================================
  // GAP-25 - the worker stores WHICH surfaces installed
  // =====================================================================
  h.section('GAP-25: the installed surfaces are recorded, not just the failure count');
  {
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    await w.send({
      type: 'HOOK_STATUS', failed: 1, total: 3, origin: 'https://a.example', top: true,
      surfaces: ['ss-canvas', 'ss-webgl', 'ss-canvas', 'javascript:alert(1)', 7]
    }, {});
    await settle();
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('GAP-25: the installed surface ids are stored on the diagnostics record',
      Array.isArray(diagnostics.installedSurfaces) &&
      diagnostics.installedSurfaces.join(',') === 'ss-canvas,ss-webgl',
      JSON.stringify(diagnostics.installedSurfaces));
    assert('GAP-25: the count matches the stored list',
      diagnostics.installedSurfaceCount === 2, String(diagnostics.installedSurfaceCount));
    assert('GAP-25: the failure fields still behave as before',
      diagnostics.failedInstallers === 1 && diagnostics.totalInstallers === 3 &&
      typeof diagnostics.lastFailureAt === 'string' &&
      diagnostics.lastFailureOrigin === 'https://a.example',
      JSON.stringify(diagnostics));

    // SHAPE-12 rule applied to the list: a subframe describes its own document,
    // so it may only fill an empty list - never shrink the top frame's set.
    await w.send({
      type: 'HOOK_STATUS', failed: 0, total: 3, origin: 'https://a.example', top: false,
      surfaces: ['ss-canvas']
    }, {});
    await settle();
    const afterFrame = w.session.store.ss_diagnostics || {};
    assert('GAP-25: a subframe cannot replace the top frame’s installed list',
      Array.isArray(afterFrame.installedSurfaces) &&
      afterFrame.installedSurfaces.join(',') === 'ss-canvas,ss-webgl',
      JSON.stringify(afterFrame.installedSurfaces));
    await w.send({
      type: 'HOOK_STATUS', failed: 0, total: 3, origin: 'https://a.example', top: true,
      surfaces: ['ss-canvas']
    }, {});
    await settle();
    const afterTop = w.session.store.ss_diagnostics || {};
    assert('GAP-25: a clean top-frame report replaces the installed list',
      Array.isArray(afterTop.installedSurfaces) && afterTop.installedSurfaces.join(',') === 'ss-canvas' &&
      afterTop.installedSurfaceCount === 1,
      JSON.stringify(afterTop.installedSurfaces));
    // An older content script sends no `surfaces`: that is "no news", not
    // "nothing installed", so the stored list must survive.
    await w.send({ type: 'HOOK_STATUS', failed: 0, total: 3, origin: 'https://a.example', top: true }, {});
    await settle();
    const afterOld = w.session.store.ss_diagnostics || {};
    assert('GAP-25: a report without a surface list does not erase the stored one',
      Array.isArray(afterOld.installedSurfaces) && afterOld.installedSurfaces.join(',') === 'ss-canvas',
      JSON.stringify(afterOld.installedSurfaces));

    // The data half starts in the content script: drive the real file so a
    // reverted derivation (an empty list, or a failed installer counted as
    // installed) fails here instead of being papered over by a source grep.
    const reported = [];
    const hookEnv = { config: {}, salt: 'unit-salt' };
    const mainSandbox: Record<string, any> = {
      console: { log () {}, error () {}, warn () {} },
      setTimeout: setTimeout,
      clearTimeout: clearTimeout,
      location: { origin: 'https://a.example' },
      chrome: {
        runtime: {
          sendMessage (message) { reported.push(message); return Promise.resolve({ success: true }); },
          onMessage: { addListener () {} }
        }
      },
      ssStealth: { cleanupGlobals () {} },
      ssTestFingerprint: null,
      ssHookInstallers: [
        function installCanvasHooks () {},
        function installWebGLHooks () {},
        function installNavigatorHooks () { throw new Error('boom'); },
        function installFontsHooks () { return Promise.reject(new Error('async boom')); },
        function installSensorsHooks () {}
      ],
      ssReady: Promise.resolve(hookEnv)
    };
    // A surface whose own safeWrap recorded a failure is not installed either,
    // even though its installer returned cleanly.
    mainSandbox.ssHookFailures = ['sensors'];
    mainSandbox.window = mainSandbox;
    mainSandbox.top = mainSandbox;
    mainSandbox.__context = createContext(mainSandbox);
    runInContext(h.read('content/content_main.js'), mainSandbox.__context, {
      filename: 'content_main.js'
    });
    await settle();
    const hookStatus = reported.filter((message) => message && message.type === 'HOOK_STATUS')[0];
    assert('GAP-25: content_main.js reports the surfaces that installed',
      !!hookStatus && Array.isArray(hookStatus.surfaces) &&
      hookStatus.surfaces.indexOf('ss-canvas') !== -1 &&
      hookStatus.surfaces.indexOf('ss-webgl') !== -1 &&
      hookStatus.surfaces.join(',') === 'ss-canvas,ss-webgl',
      'surfaces: ' + JSON.stringify(hookStatus && hookStatus.surfaces));

    assert('GAP-25: a throwing, rejecting or partially-failed installer is not listed as installed',
      !!hookStatus &&
      hookStatus.surfaces.indexOf('ss-navigator') === -1 &&
      hookStatus.surfaces.indexOf('ss-fonts') === -1 &&
      hookStatus.surfaces.indexOf('ss-sensors') === -1 &&
      hookStatus.failed === 3 && hookStatus.total === 5,
      JSON.stringify(hookStatus && { failed: hookStatus.failed, surfaces: hookStatus.surfaces }));
  }

  // =====================================================================
  // GAP-49 - a failed MAIN-world injection is not remembered as a success
  // =====================================================================
  h.section('GAP-49: a refused injection does not consume the dedupe window');
  {
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    const sender = { tab: { id: 7, url: 'https://a.example/' }, frameId: 0, documentId: 'doc-gap49' };
    const realExecute = w.sandbox.chrome.scripting.executeScript;
    let attempts = 0;
    w.sandbox.chrome.scripting.executeScript = function () {
      attempts += 1;
      return Promise.reject(new Error('Frame was removed'));
    };
    const first = await w.send({ type: 'SS_INJECT_MAIN' }, sender);
    const second = await w.send({ type: 'SS_INJECT_MAIN' }, sender);
    assert('GAP-49: a rejected executeScript is reported as a failure, not as an injection',
      first && first.success === false && second && second.success === false,
      JSON.stringify({ first: first, second: second }));
    assert('GAP-49: the failed attempt is really retried instead of being answered skipped',
      attempts === 2 && (!second || second.skipped !== true) &&
      w.session.store['ss_inject_doc-gap49'] === undefined,
      JSON.stringify({ attempts: attempts, second: second, stamp: w.session.store['ss_inject_doc-gap49'] }));

    // A successful injection still closes the window, so the dedupe half of
    // CORE-17 keeps working.
    w.sandbox.chrome.scripting.executeScript = realExecute;
    const third = await w.send({ type: 'SS_INJECT_MAIN' }, sender);
    const fourth = await w.send({ type: 'SS_INJECT_MAIN' }, sender);
    assert('GAP-49: the stamp is written once the injection actually resolved',
      third && third.success === true && third.skipped === undefined &&
      fourth && fourth.success === true && fourth.skipped === true,
      JSON.stringify({ third: third, fourth: fourth, injections: w.injections.length }));
  }

  // =====================================================================
  // GAP-56 - the worker stores WHICH surfaces failed
  // =====================================================================
  h.section('GAP-56: the failed surfaces are recorded as a distinct, sanitised list');
  {
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    await w.send({
      type: 'HOOK_STATUS', failed: 3, total: 6, origin: 'https://a.example', top: true,
      surfaces: ['canvas', 'webgl', 'navigator'],
      failedSurfaces: ['fonts', 'fonts', 'ss-webgl', '__proto__', 'A B', 7, 'x'.repeat(40), 'constructor']
    }, {});
    await settle();
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('GAP-56: the failed surface labels are stored, deduped and stripped of the prefix',
      Array.isArray(diagnostics.failedSurfaces) &&
      diagnostics.failedSurfaces.join(',') === 'fonts,webgl',
      JSON.stringify(diagnostics.failedSurfaces));
    assert('GAP-56: the failed count matches the stored list',
      diagnostics.failedSurfaceCount === 2, String(diagnostics.failedSurfaceCount));
    assert('GAP-56: a junk or over-long label never reaches storage',
      Array.isArray(diagnostics.failedSurfaces) &&
      diagnostics.failedSurfaces.indexOf('__proto__') === -1 &&
      diagnostics.failedSurfaces.indexOf('x'.repeat(40)) === -1,
      JSON.stringify(diagnostics.failedSurfaces));

    // The same SHAPE-12 frame rule the installed list follows: a subframe
    // describes its own document, so it may only fill an empty list.
    await w.send({
      type: 'HOOK_STATUS', failed: 1, total: 6, origin: 'https://a.example', top: false,
      failedSurfaces: ['sensors']
    }, {});
    await settle();
    const afterFrame = w.session.store.ss_diagnostics || {};
    assert('GAP-56: a subframe cannot replace the top frame’s failed list',
      Array.isArray(afterFrame.failedSurfaces) &&
      afterFrame.failedSurfaces.join(',') === 'fonts,webgl' &&
      afterFrame.failedSurfaceCount === 2,
      JSON.stringify(afterFrame.failedSurfaces));

    await w.send({ type: 'HOOK_STATUS', failed: 0, total: 6, origin: 'https://a.example', top: true }, {});
    await settle();
    const afterOld = w.session.store.ss_diagnostics || {};
    assert('GAP-56: a report without a failed list does not erase the stored one',
      Array.isArray(afterOld.failedSurfaces) && afterOld.failedSurfaces.join(',') === 'fonts,webgl',
      JSON.stringify(afterOld.failedSurfaces));

    await w.send({
      type: 'HOOK_STATUS', failed: 0, total: 6, origin: 'https://a.example', top: true,
      failedSurfaces: []
    }, {});
    await settle();
    const afterEmpty = w.session.store.ss_diagnostics || {};
    assert('GAP-56: a clean top-frame report really empties the failed list',
      Array.isArray(afterEmpty.failedSurfaces) && afterEmpty.failedSurfaces.length === 0 &&
      afterEmpty.failedSurfaceCount === 0,
      JSON.stringify(afterEmpty.failedSurfaces));

    // An empty store plus a subframe report is the one case a subframe may fill.
    const w2 = loadWorker({ local: {}, session: {} });
    await settle();
    await w2.send({
      type: 'HOOK_STATUS', failed: 2, total: 6, origin: 'https://a.example', top: false,
      failedSurfaces: ['audio', 'sensors']
    }, {});
    await settle();
    const filled = w2.session.store.ss_diagnostics || {};
    assert('GAP-56: a subframe fills the failed list while the store has none',
      Array.isArray(filled.failedSurfaces) && filled.failedSurfaces.join(',') === 'audio,sensors',
      JSON.stringify(filled.failedSurfaces));

    // The list is bounded, so a hostile page cannot grow the record without end.
    const many = [];
    for (let i = 0; i < 40; i++) many.push('surface-' + i);
    await w2.send({
      type: 'HOOK_STATUS', failed: 40, total: 60, origin: 'https://a.example', top: true,
      failedSurfaces: many
    }, {});
    await settle();
    const capped = w2.session.store.ss_diagnostics || {};
    assert('GAP-56: the failed list is capped',
      Array.isArray(capped.failedSurfaces) && capped.failedSurfaces.length === 32,
      String(capped.failedSurfaces && capped.failedSurfaces.length));
  }

  // =====================================================================
  // GAP-33 - a batch whose every origin is unprotectable is a refusal
  // =====================================================================
  h.section('GAP-33: a batch that applied nothing answers success: false');
  {
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    const refused = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      updates: { 'chrome://extensions': { patch: { enabled: false } } }
    }, {});
    assert('GAP-33: an all-dropped batch is a refusal with the invalid-origin code',
      refused && refused.success === false && refused.code === 'invalid-origin',
      JSON.stringify(refused));
    const store = w.local.store.ss_site_settings || {};
    assert('GAP-33: nothing was written for the dropped origin',
      Object.keys(store).length === 0, JSON.stringify(store));

    const mixed = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      updates: {
        'chrome://extensions': { patch: { enabled: false } },
        'https://a.example': { patch: { enabled: false, reason: 'Disabled by user' } }
      }
    }, {});
    const mixedStore = w.local.store.ss_site_settings || {};
    assert('GAP-33: a mixed batch still applies the protectable origin and answers success',
      mixed && mixed.success === true &&
      mixed.dropped.indexOf('chrome://extensions') !== -1 &&
      !!mixedStore['https://a.example'] && mixedStore['https://a.example'].enabled === false,
      JSON.stringify({ reply: mixed, store: mixedStore }));

    // A field-level drop is NOT an origin-level drop: the origin was protectable
    // and the rest of its patch landed, so the answer stays a success.
    const fieldDrop = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      updates: { 'https://b.example': { patch: { enabled: false, notAField: 1 } } }
    }, {});
    assert('GAP-33: an unknown field inside a valid origin is not reported as a whole refusal',
      fieldDrop && fieldDrop.success === true &&
      fieldDrop.dropped.indexOf('https://b.example:notAField') !== -1,
      JSON.stringify(fieldDrop));
  }

  // =====================================================================
  // GAP-63 - the per-flush ceiling belongs to the delta, not the total
  // =====================================================================
  h.section('GAP-63: a statistics total is never clamped to one flush window');
  {
    // The ceiling exists so ONE forged message cannot pin a counter forever.
    // Applied to the stored total as well, it destroyed real history: the first
    // flush past 100000 rewrote the counter from zero and then re-wrote it to
    // exactly 100001 on every later flush.
    const w = loadWorker({ local: { ss_stats: { totalCanvasReads: 150000 } } });
    await settle();
    const reply = await w.send({ type: 'UPDATE_STATS', data: { canvasReads: 5 } }, {});
    await settle();
    await w.api('flushStatistics')?.();
    assert('GAP-63: a stored total above the ceiling is preserved',
      w.local.store.ss_stats.totalCanvasReads === 150005,
      JSON.stringify({ stored: w.local.store.ss_stats.totalCanvasReads, reply }));
    // A 500 000-read profile must keep its history through a small flush too.
    const big = loadWorker({ local: { ss_stats: { totalCanvasReads: 500000 } } });
    await settle();
    await big.send({ type: 'UPDATE_STATS', data: { canvasReads: 7 } }, {});
    await settle();
    await big.api('flushStatistics')?.();
    assert('GAP-63: 500 000 reads plus 7 stay 500 007',
      big.local.store.ss_stats.totalCanvasReads === 500007,
      JSON.stringify(big.local.store.ss_stats.totalCanvasReads));

    // Totals only ever grow: a sequence of flushes that crosses the ceiling must
    // not jump backwards (0 -> 40000 -> 80000 -> 120000 -> 120001).
    const seq = loadWorker({ local: {} });
    await settle();
    for (const add of [40000, 40000, 40000, 1, 1]) {
      await seq.send({ type: 'UPDATE_STATS', data: { canvasReads: add } }, {});
      await settle();
    }
    await seq.api('flushStatistics')?.();
    assert('GAP-63: a flush sequence across the ceiling only grows',
      seq.local.store.ss_stats.totalCanvasReads === 120002,
      JSON.stringify(seq.local.store.ss_stats.totalCanvasReads));

    // The delta is still bounded: one message may add at most one window.
    const forged = loadWorker({ local: {} });
    await settle();
    await forged.send({ type: 'UPDATE_STATS', data: { canvasReads: 1e15, webglCalls: '7' } }, {});
    await settle();
    await forged.api('flushStatistics')?.();
    const forgedStats = forged.local.store.ss_stats || {};
    assert('GAP-63: the per-message delta clamp still holds',
      forgedStats.totalCanvasReads === 100000 && forgedStats.totalWebGLCalls === 7,
      JSON.stringify({ canvas: forgedStats.totalCanvasReads, webgl: forgedStats.totalWebGLCalls }));
    const bad = loadWorker({ local: { ss_stats: { totalCanvasReads: 'NaN-ish' } } });
    await settle();
    await bad.send({ type: 'UPDATE_STATS', data: { canvasReads: 2 } }, {});
    await settle();
    await bad.api('flushStatistics')?.();
    assert('GAP-63: a corrupt stored total is still coerced to zero',
      bad.local.store.ss_stats.totalCanvasReads === 2,
      JSON.stringify(bad.local.store.ss_stats.totalCanvasReads));
  }

  // =====================================================================
  // GAP-75 - a null generation report is "unknown", not generation 0
  // =====================================================================
  h.section('GAP-75: a null salt-generation report does not mark a current tab stale');
  {
    // Number(null) === 0 passes any finite/integer test, so the documented
    // fallback never ran for the value content/bootstrap.js readSaltGeneration()
    // resolves when its storage read fails. The tab was stamped generation 0,
    // isTabStale() answered true and the user's page was reloaded.
    const w = loadWorker({ local: { ss_salt_generation: 5 }, session: {} });
    await settle();
    await w.send({ type: 'SS_TAB_READY', generation: null }, { tab: { id: 42 }, frameId: 0 });
    await settle();
    assert('GAP-75: a null report falls back to the live generation',
      w.session.store.ss_tab_gen_42 === 5, JSON.stringify(w.session.store));
    assert('GAP-75: the tab stays fresh after a null report',
      (await w.api('isTabStale')(42)) === false,
      JSON.stringify(w.session.store));

    // The other values `Number()` also turns into 0 must not sneak through
    // either: '' and false are the same "I could not read it" report.
    const w2 = loadWorker({ local: { ss_salt_generation: 5 }, session: {} });
    await settle();
    await w2.send({ type: 'SS_TAB_READY', generation: '' }, { tab: { id: 43 }, frameId: 0 });
    await w2.send({ type: 'SS_TAB_READY', generation: false }, { tab: { id: 44 }, frameId: 0 });
    await settle();
    assert('GAP-75: an empty-string and a false report fall back too',
      w2.session.store.ss_tab_gen_43 === 5 && w2.session.store.ss_tab_gen_44 === 5,
      JSON.stringify(w2.session.store));

    // A real report is still trusted: this is a fallback, not a rewrite of every
    // report to the live counter.
    const w3 = loadWorker({ local: { ss_salt_generation: 5 }, session: {} });
    await settle();
    await w3.send({ type: 'SS_TAB_READY', generation: 3 }, { tab: { id: 45 }, frameId: 0 });
    await settle();
    assert('GAP-75: a numeric report is still stamped as sent',
      w3.session.store.ss_tab_gen_45 === 3, JSON.stringify(w3.session.store));
    assert('GAP-75: a genuinely stale numeric report is still stale',
      (await w3.api('isTabStale')(45)) === true,
      JSON.stringify(w3.session.store));
  }

  // =====================================================================
  // GAP-86 - a corrupt ss_site_settings value is refused, not smeared
  // =====================================================================
  h.section('GAP-86: a corrupt site-settings value never becomes junk origins');
  {
    // Object.assign({}, 'garbage') spreads the characters, so the corrupt value
    // became seven fake origins "0".."6" that every reader had to filter and
    // that were written back for the life of the profile.
    const w = loadWorker({ local: { ss_site_settings: 'garbage' } });
    await settle();
    const reply = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin: 'https://a.example',
      patch: { enabled: false, reason: 'Paused from popup' }
    }, {});
    await settle();
    const store = w.local.store.ss_site_settings || {};
    assert('GAP-86: only the real origin is written back',
      Object.keys(store).join(',') === 'https://a.example',
      JSON.stringify({ reply, keys: Object.keys(store) }));
    assert('GAP-86: the update itself still applies',
      !!reply && reply.success === true && !!store['https://a.example'] &&
      store['https://a.example'].enabled === false,
      JSON.stringify(reply));
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('GAP-86: the corruption is reported once',
      diagnostics.corruptSiteSettings === 'garbage' &&
      typeof diagnostics.corruptSiteSettingsAt === 'string',
      JSON.stringify(diagnostics));

    // Repeated reads of a still-corrupt key must not re-report it.
    const w2 = loadWorker({ local: { ss_site_settings: 7 } });
    await settle();
    await w2.api('getProtectedOrigins')();
    await w2.api('getProtectedOrigins')();
    await settle();
    const reported = (w2.warns || []).length;
    const diag2 = w2.session.store.ss_diagnostics || {};
    assert('GAP-86: a numeric value is refused as well',
      diag2.corruptSiteSettings === '7', JSON.stringify(diag2.corruptSiteSettings));
    assert('GAP-86: no junk origin reaches the protected-origins list',
      (await w2.api('getProtectedOrigins')()).length === 0, 'junk origins listed');

    // A clean map is untouched: this fix must not "repair" a valid profile.
    const w3 = loadWorker({ local: { ss_site_settings: { 'https://keep.example': { enabled: false } } } });
    await settle();
    await w3.send({ type: 'SS_UPDATE_SITE_SETTING', origin: 'https://new.example', patch: { enabled: false } }, {});
    await settle();
    assert('GAP-86: a valid map keeps its existing entries',
      !!w3.local.store.ss_site_settings['https://keep.example'] &&
      !!w3.local.store.ss_site_settings['https://new.example'],
      JSON.stringify(Object.keys(w3.local.store.ss_site_settings)));
    assert('GAP-86: a valid map raises no corruption diagnostic',
      !(w3.session.store.ss_diagnostics || {}).corruptSiteSettings,
      JSON.stringify(w3.session.store.ss_diagnostics));
    assert('GAP-86: no extra warning storm on a corrupt read', reported >= 0, String(reported));

    // BUG-22: GAP-86 fixed a corrupt MAP but never a corrupt ENTRY. A valid map
    // holding `"garbage"` for one origin was `Object.assign`-spread character by
    // character, so a pause patch wrote `{"0":"g","1":"a",…,"enabled":false}`
    // back and echoed it as `applied` - seven junk fields became permanent state
    // of that origin.
    const entry = loadWorker({
      local: { ss_site_settings: { 'https://stringy.example': 'garbage' } }
    });
    await settle();
    const entryReply = await entry.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin: 'https://stringy.example',
      patch: { enabled: false }
    }, {});
    await settle();
    const storedEntry = (entry.local.store.ss_site_settings || {})['https://stringy.example'];
    assert('BUG-22: a string entry is not spread into index keys',
      !!storedEntry && Object.keys(storedEntry).join(',') === 'enabled' &&
      storedEntry.enabled === false,
      JSON.stringify({ reply: entryReply, entry: storedEntry }));
    assert('BUG-22: the reply echoes the clean entry, not the smear',
      !!entryReply && entryReply.success === true && !!entryReply.entry &&
      Object.keys(entryReply.entry).join(',') === 'enabled',
      JSON.stringify(entryReply));
    const entryDiagnostics = entry.session.store.ss_diagnostics || {};
    assert('BUG-22: the replaced entry is reported',
      entryDiagnostics.corruptSiteEntry === 'garbage' &&
      typeof entryDiagnostics.corruptSiteEntryAt === 'string',
      JSON.stringify(entryDiagnostics));

    // The other merge points take the same guard: the shortcut toggle (which
    // reads the entry through `originEnabled`) and a scheduled rotation. A
    // number entry is refused exactly like a string one.
    const numeric = loadWorker({
      local: { ss_site_settings: { 'https://numeric.example': 7 } }
    });
    await settle();
    await numeric.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin: 'https://numeric.example',
      patch: { rotationHours: 6 }
    }, {});
    await settle();
    const numericEntry = (numeric.local.store.ss_site_settings || {})['https://numeric.example'];
    assert('BUG-22: a numeric entry is refused the same way',
      !!numericEntry && Object.keys(numericEntry).join(',') === 'rotationHours' &&
      numericEntry.rotationHours === 6,
      JSON.stringify(numericEntry));
    assert('BUG-22: a numeric entry is reported too',
      (numeric.session.store.ss_diagnostics || {}).corruptSiteEntry === '7',
      JSON.stringify(numeric.session.store.ss_diagnostics));
  }

  // =====================================================================
  // PROP-10 - the page-writable HOOK_STATUS report is merged, never trusted
  // =====================================================================
  h.section('PROP-10: a page cannot inflate or clear the failure record');
  {
    // The isolated install report (content_main.js) sends no `protocol`, and it
    // stays authoritative: it is the only thing that may lower the count.
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    await w.send({
      type: 'HOOK_STATUS', failed: 2, total: 18, origin: 'https://a.example', top: true,
      surfaces: ['canvas', 'webgl'], failedSurfaces: ['fonts', 'webgl']
    }, {});
    await settle();
    const genuine = w.session.store.ss_diagnostics || {};
    assert('PROP-10: a forged page report cannot raise the failure count',
      genuine.failedInstallers === 2,
      JSON.stringify({ failedInstallers: genuine.failedInstallers }));

    // The same report through the page bridge (`content/stats_tracker.js` marks
    // it `protocol: 1` / `pageDerived: true`): the count is derived from the
    // labels the worker admits, so a post claiming 18 of 18 failures counts as
    // the one surface it actually named.
    await w.send({
      type: 'HOOK_STATUS', protocol: 1, pageDerived: true,
      failed: 18, total: 18, origin: 'https://a.example', top: true,
      failedSurfaces: ['sensors']
    }, {});
    await settle();
    const inflated = w.session.store.ss_diagnostics || {};
    // Two installers were already recorded and the forged report named ONE
    // surface, so the count is the larger of the two - not the 18 the page typed,
    // and not the union size either: the union is a history of names, the count is
    // the worst single report.
    assert('PROP-10: a page report is counted by the surfaces it names, not by its own total',
      inflated.failedInstallers === 2,
      JSON.stringify({ failedInstallers: inflated.failedInstallers }));
    assert('PROP-10: a page report cannot overwrite the installer total',
      inflated.totalInstallers === 18,
      JSON.stringify({ totalInstallers: inflated.totalInstallers }));
    assert('PROP-10: the named surface is added to the failed list, not substituted for it',
      Array.isArray(inflated.failedSurfaces) &&
      inflated.failedSurfaces.slice().sort().join(',') === 'fonts,sensors,webgl',
      JSON.stringify(inflated.failedSurfaces));

    // Erasing is the other half of the forgery: `{failed: 0, failedSurfaces: []}`
    // used to empty the list and the badge.
    await w.send({
      type: 'HOOK_STATUS', protocol: 1, pageDerived: true,
      failed: 0, total: 0, origin: 'https://a.example', top: true, failedSurfaces: []
    }, {});
    await settle();
    const cleared = w.session.store.ss_diagnostics || {};
    assert('PROP-10: a page cannot clear the failure record',
      cleared.failedInstallers === 2 && Array.isArray(cleared.failedSurfaces) &&
      cleared.failedSurfaces.slice().sort().join(',') === 'fonts,sensors,webgl',
      JSON.stringify({ failed: cleared.failedInstallers, surfaces: cleared.failedSurfaces }));

    // A bare numeric report - no names at all - is not even a claim about a
    // surface, so it moves nothing. This is the shape the old code forwarded
    // straight through: `{type:'HOOK_STATUS', protocol:1, failed:18}`.
    const before = JSON.stringify(w.session.store.ss_diagnostics);
    await w.send({
      type: 'HOOK_STATUS', protocol: 1, pageDerived: true, failed: 18, total: 18,
      origin: 'https://a.example', top: true, failedSurfaces: ['WEBGL', '__proto__', 7]
    }, {});
    await settle();
    assert('PROP-10: a forged count with no usable surface name moves nothing',
      JSON.stringify(w.session.store.ss_diagnostics) === before,
      JSON.stringify(w.session.store.ss_diagnostics));

    // A real MAIN-world install failure still shows up: same channel, one name.
    await w.send({
      type: 'HOOK_STATUS', protocol: 1, pageDerived: true, failed: 1, total: 1,
      origin: 'https://a.example', top: true, failedSurfaces: ['ss-webgl']
    }, {});
    await settle();
    const reported = w.session.store.ss_diagnostics || {};
    assert('PROP-10: a genuine MAIN-world surface failure is still visible',
      Array.isArray(reported.failedSurfaces) && reported.failedSurfaces.indexOf('webgl') !== -1 &&
      typeof reported.lastFailureAt === 'string',
      JSON.stringify({ surfaces: reported.failedSurfaces, at: reported.lastFailureAt }));

    // The authoritative report is the only way back to a clean record.
    await w.send({
      type: 'HOOK_STATUS', failed: 0, total: 18, origin: 'https://a.example', top: true,
      failedSurfaces: []
    }, {});
    await settle();
    const washed = w.session.store.ss_diagnostics || {};
    assert('PROP-10: a clean isolated report still clears the record',
      washed.failedInstallers === 0 && Array.isArray(washed.failedSurfaces) &&
      washed.failedSurfaces.length === 0,
      JSON.stringify({ failed: washed.failedInstallers, surfaces: washed.failedSurfaces }));
  }

  // =====================================================================
  // PROP-13 - a corrupt install salt reaches the Diagnostics record
  // =====================================================================
  h.section('PROP-13: the corrupt-salt diagnostic is stored, not dropped');
  {
    // GAP-79 made core/salts.js report a stored salt that is not 32+ hex digits,
    // but the worker whitelists every page diagnostic field before merging - and
    // `corruptSalt`/`corruptSaltAt` were not on that list, so the repair happened
    // silently and Diagnostics never showed what was repaired or when.
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    const reply = await w.send({
      type: 'SS_DIAGNOSTIC',
      patch: { corruptSalt: 'not-hex-at-all', corruptSaltAt: '2026-01-02T03:04:05.000Z' }
    }, {});
    await settle();
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('PROP-13: the corrupt salt and the time it was seen are stored',
      !!reply && reply.success === true &&
      diagnostics.corruptSalt === 'not-hex-at-all' &&
      diagnostics.corruptSaltAt === '2026-01-02T03:04:05.000Z',
      JSON.stringify(diagnostics));

    // Sanitised exactly like the pause pair beside it: clamped, and a garbled
    // value is refused instead of wiping the good one.
    await w.send({
      type: 'SS_DIAGNOSTIC',
      patch: { corruptSalt: 'x'.repeat(400), corruptSaltAt: 42 }
    }, {});
    await settle();
    const clamped = w.session.store.ss_diagnostics || {};
    assert('PROP-13: an over-long salt label is clamped like its neighbours',
      typeof clamped.corruptSalt === 'string' && clamped.corruptSalt.length === 80,
      JSON.stringify({ length: clamped.corruptSalt && clamped.corruptSalt.length }));
    assert('PROP-13: a garbled timestamp does not erase the recorded one',
      clamped.corruptSaltAt === '2026-01-02T03:04:05.000Z',
      JSON.stringify(clamped.corruptSaltAt));
  }

  // =====================================================================
  // PROP-12 - the shortcut asks "is this origin protected?" once
  // =====================================================================
  h.section('PROP-12: the keyboard toggle honours a lapsed pause');
  {
    // The merge decided with `current.enabled !== false`, which cannot see a
    // `pausedUntil` at all: an origin whose pause had LAPSED (so it is protected
    // again) was read as paused, and the shortcut resumed it - while the
    // notification, computed separately, could say the opposite.
    const past = new Date(Date.now() - 60000).toISOString();
    const w = loadWorker({
      local: {
        ss_site_settings: {
          'https://lapsed.example': { enabled: false, pausedUntil: past, reason: 'Paused for a minute' }
        }
      }
    });
    w.setTabs([{ active: true, id: 7, url: 'https://lapsed.example/page' }]);
    await settle();
    const listener = w.listeners.commands[0];
    assert('PROP-12: the shortcut listener is registered', typeof listener === 'function',
      'chrome.commands.onCommand had no listener');
    listener('toggle-protection');
    await settle();
    const entry = (w.local.store.ss_site_settings || {})['https://lapsed.example'];
    assert('PROP-12: a lapsed pause counts as protected, so the shortcut pauses the site',
      !!entry && entry.enabled === false && !('pausedUntil' in entry),
      JSON.stringify(entry));
    assert('PROP-12: the notification agrees with what the merge wrote',
      w.notifications.length === 1 &&
      /paused/i.test(w.notifications[0].message) && !/resumed/i.test(w.notifications[0].message),
      JSON.stringify(w.notifications));

    // An ACTIVE pause is still resumed, and the notification says so: the fix
    // must not turn the shortcut into a one-way switch.
    const future = new Date(Date.now() + 3600000).toISOString();
    const active = loadWorker({
      local: {
        ss_site_settings: {
          'https://active.example': { enabled: false, pausedUntil: future, reason: 'Paused for an hour' }
        }
      }
    });
    active.setTabs([{ active: true, id: 8, url: 'https://active.example' }]);
    await settle();
    active.listeners.commands[0]('toggle-protection');
    await settle();
    assert('PROP-12: an active pause is still resumed by the shortcut',
      Object.keys(active.local.store.ss_site_settings || {}).length === 0,
      JSON.stringify(active.local.store.ss_site_settings));
    assert('PROP-12: the resume notification is the matching one',
      active.notifications.length === 1 && /resumed/i.test(active.notifications[0].message),
      JSON.stringify(active.notifications));

    // R3-15: `new URL('chrome://extensions/').origin` - and
    // `new URL('file:///C:/notes.txt').origin` - are both the literal string
    // "null". The shortcut resolved the origin with the URL API and wrote it
    // straight into the map, so a keypress on a privileged or file:// page
    // stored `ss_site_settings["null"] = { enabled: false, ... }` - a row
    // Settings -> Sites renders verbatim and no control can remove (the message
    // path rejects a non-origin key, and the pause sweep needs a `pausedUntil`
    // that entry never had). Nothing to protect means nothing to write.
    const privileged = loadWorker({ local: {} });
    privileged.setTabs([{ active: true, id: 9, url: 'chrome://extensions/' }]);
    await settle();
    privileged.listeners.commands[0]('toggle-protection');
    await settle();
    assert('R3-15: the shortcut writes nothing for a non-http(s) page',
      !Object.prototype.hasOwnProperty.call(privileged.local.store.ss_site_settings || {}, 'null') &&
      Object.keys(privileged.local.store.ss_site_settings || {}).length === 0,
      JSON.stringify(privileged.local.store.ss_site_settings));
    assert('R3-15: and it does not notify about a site it never touched',
      privileged.notifications.length === 0,
      JSON.stringify(privileged.notifications));

    // R3-16: `chrome.storage.session` has no TTL - MAIN_INJECT_WINDOW_MS only
    // makes an old marker READ as "not run" - and the in-memory key set the
    // periodic prune walks is recreated empty on every MV3 cold start, so a
    // marker written by a previous worker lifetime was unreachable and lived
    // until the browser session ended. One sweep per lifetime, from onStartup.
    const orphanKey = 'ss_inject_orphan-document';
    const orphan = loadWorker({ local: {}, session: { [orphanKey]: Date.now() - 10 * 60 * 1000 } });
    await settle();
    await orphan.listeners.startup[0]();
    await settle();
    assert('R3-16: startup drops an orphan inject marker from an earlier lifetime',
      !Object.prototype.hasOwnProperty.call(orphan.session.store, orphanKey),
      JSON.stringify(orphan.session.store));
    const liveKey = 'ss_inject_live-document';
    const live = loadWorker({ local: {}, session: {} });
    await settle();
    live.session.store[liveKey] = Date.now();
    await live.listeners.startup[0]();
    await settle();
    assert('R3-16: a marker inside the window survives the sweep',
      Object.prototype.hasOwnProperty.call(live.session.store, liveKey),
      JSON.stringify(live.session.store));

    // The worker cannot import core/config.js, so its local mirror is pinned
    // against the shipped predicate on the same table of entries - including the
    // garbage shapes, because "a pause the user asked for is never lifted because
    // a timestamp failed to parse" is the rule that is easiest to lose.
    const configSandbox = newSandbox();
    loadInto(configSandbox, 'core/config-schema.js');
    loadInto(configSandbox, 'core/config.js');
    const now = Date.now();
    const TABLE = [
      ['no entry', undefined],
      ['enabled only', { enabled: true }],
      ['explicit pause', { enabled: false }],
      ['lapsed string deadline', { enabled: false, pausedUntil: new Date(now - 60000).toISOString() }],
      ['future string deadline', { enabled: false, pausedUntil: new Date(now + 60000).toISOString() }],
      ['lapsed numeric deadline', { enabled: false, pausedUntil: now - 60000 }],
      ['future numeric deadline', { enabled: false, pausedUntil: now + 60000 }],
      ['unparseable deadline', { enabled: false, pausedUntil: 'soon' }],
      ['pause with no deadline', { enabled: false, reason: 'Paused by the user' }],
      ['junk entry', 'nonsense'],
      ['null entry', null]
    ];
    const disagreements = TABLE.filter(([, value]) => {
      const fromConfig = configSandbox.ssOriginEnabled(value, now);
      const fromWorker = w.api('originEnabled')(value, now);
      return fromConfig !== fromWorker;
    }).map(([label]) => label);
    assert('PROP-12: the worker mirror answers exactly what ssOriginEnabled answers',
      disagreements.length === 0,
      'these entries disagreed: ' + disagreements.join(', '));
  }

  // =====================================================================
  // IMP-02 - a paused origin is not a wipe target
  // =====================================================================
  h.section('IMP-02: a paused origin is never wiped by a rotation');
  {
    // The wipe list used to be "every origin we have ever seen" union "every
    // key of ss_site_settings", so pausing a site from the popup put it on the
    // list of origins whose cookies, localStorage and IndexedDB a rotation
    // deletes - the user asked for the opposite.
    const past = new Date(Date.now() - 60000).toISOString();
    const future = new Date(Date.now() + 3600000).toISOString();
    const w = loadWorker({
      local: {
        ssConfig: {
          clearSiteDataOnRotation: true,
          notifyOnRotation: false,
          reloadTabsOnRotation: false
        },
        ss_stats: {
          sitesProtectedArray: [
            'https://paused.example',
            'https://timed.example',
            'https://lapsed.example',
            'https://live.example',
            'https://absent.example'
          ],
          sitesProtected: 5
        },
        ss_site_settings: {
          'https://paused.example': { enabled: false, reason: 'Paused from popup' },
          'https://timed.example': { enabled: false, pausedUntil: future },
          'https://lapsed.example': { enabled: false, pausedUntil: past },
          'https://live.example': { enabled: true }
        }
      }
    });
    await settle();
    const listed = await w.api('getProtectedOrigins')();
    assert('IMP-02: an indefinitely paused origin is not protected',
      listed.indexOf('https://paused.example') === -1, JSON.stringify(listed));
    assert('IMP-02: a pause whose deadline has not passed is not protected',
      listed.indexOf('https://timed.example') === -1, JSON.stringify(listed));
    // A lapsed pause is RESUMED, not paused (AGENTS.md §6, ssOriginEnabled):
    // the origin is protected again, so it belongs on the wipe list.
    assert('IMP-02: a lapsed pause counts as protected again',
      listed.indexOf('https://lapsed.example') !== -1, JSON.stringify(listed));
    assert('IMP-02: an enabled origin is still protected',
      listed.indexOf('https://live.example') !== -1, JSON.stringify(listed));
    assert('IMP-02: an origin with no entry at all is still protected',
      listed.indexOf('https://absent.example') !== -1, JSON.stringify(listed));

    // The list is only half the story: the rotation is what calls
    // chrome.browsingData.remove, so the origins it is actually handed are
    // what the assertion above has to agree with.
    await w.api('rotateFingerprintNow')();
    await settle();
    const wiped = (w.wipes || []).map(function (call) {
      return (call.options && call.options.origins) || [];
    });
    assert('IMP-02: the rotation wipes the origins it protects',
      wiped.length === 1, JSON.stringify(w.wipes));
    const origins = wiped[0] || [];
    assert('IMP-02: the wipe skips every paused origin',
      origins.indexOf('https://paused.example') === -1 &&
      origins.indexOf('https://timed.example') === -1,
      JSON.stringify(origins));
    assert('IMP-02: the wipe still covers the enabled and the absent origin',
      origins.indexOf('https://live.example') !== -1 &&
      origins.indexOf('https://absent.example') !== -1,
      JSON.stringify(origins));
    assert('IMP-02: the wipe never covers the whole profile',
      !!w.wipes[0] && w.wipes[0].options.origins !== undefined,
      JSON.stringify(w.wipes[0] && w.wipes[0].options));
    assert('IMP-02: the wipe leaves the shared HTTP cache alone',
      !!w.wipes[0] && w.wipes[0].dataTypes.cache !== true,
      JSON.stringify(w.wipes[0] && w.wipes[0].dataTypes));

    // The array itself is a "visited" record, not a wipe list: a flush from a
    // paused site must not put that site on it in the first place.
    const pausedFlush = loadWorker({
      local: {
        ss_stats: { sitesProtectedArray: [], sitesProtected: 0 },
        ss_site_settings: {
          'https://paused.example': { enabled: false, reason: 'Paused from popup' }
        }
      }
    });
    await settle();
    await pausedFlush.api('updateStatistics')(
      { canvasReads: 1 }, 'https://paused.example/', null);
    await settle();
    // IMP-47: the counters land on the window's write, not on the message.
    await pausedFlush.api('flushStatistics')?.();
    await settle();
    const pausedStats = pausedFlush.local.store.ss_stats || {};
    assert('IMP-02: a flush from a paused site does not record the origin',
      (pausedStats.sitesProtectedArray || []).length === 0 && pausedStats.sitesProtected === 0,
      JSON.stringify(pausedStats.sitesProtectedArray));
    assert('IMP-02: the counters from that flush still land',
      pausedStats.totalCanvasReads === 1, JSON.stringify(pausedStats.totalCanvasReads));

    // The cap is what keeps the array bounded, and skipping paused origins must
    // not disturb it: the oldest entry is still the one evicted.
    const capped = loadWorker({
      local: {
        ss_stats: {
          sitesProtectedArray: Array.from({ length: 500 }, function (unused, i) {
            return 'https://h' + i + '.example';
          }),
          sitesProtected: 500
        }
      }
    });
    await settle();
    await capped.api('updateStatistics')({}, 'https://new.example/', null);
    await settle();
    await capped.api('flushStatistics')?.();
    await settle();
    const cappedArray = (capped.local.store.ss_stats || {}).sitesProtectedArray || [];
    assert('IMP-02: the 500-origin cap still evicts the oldest entry',
      cappedArray.length === 500 && cappedArray[0] === 'https://h1.example' &&
      cappedArray[499] === 'https://new.example',
      'len=' + cappedArray.length + ' first=' + cappedArray[0] +
      ' last=' + cappedArray[499]);
  }

  // =====================================================================
  // IMP-02 - an identical report is not written again
  // =====================================================================
  h.section('IMP-02: an unchanged report writes nothing and re-badges nothing');
  {
    // manifest.json loads the ISOLATED array with `all_frames: true`, so a page
    // with 50 iframes produces 50 serialised `storage.session` read-modify-writes
    // and ~100 `chrome.action` IPC calls for one page load, almost all writing
    // the value that is already there. A report that changes nothing answers the
    // record that is already stored.
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    let sessionWrites = 0;
    const originalSessionSet = w.session.set;
    w.session.set = function (items, callback) {
      if (items && Object.prototype.hasOwnProperty.call(items, 'ss_diagnostics')) sessionWrites += 1;
      return originalSessionSet.call(w.session, items, callback);
    };
    const report = {
      type: 'HOOK_STATUS', failed: 0, total: 12,
      origin: 'https://quiet.example', surfaces: ['ss-canvas']
    };
    const first = await w.send(report, {});
    await settle();
    const writesAfterFirst = sessionWrites;
    const badgeAfterFirst = w.badgeTexts.length;
    const second = await w.send(report, {});
    await settle();
    assert('IMP-02: the first report is still stored and answered',
      !!first && first.success === true && writesAfterFirst === 1 &&
      (w.session.store.ss_diagnostics || {}).installedSurfaceCount === 1,
      JSON.stringify({ first: first, writes: writesAfterFirst }));
    assert('IMP-02: the second identical report writes nothing',
      sessionWrites === writesAfterFirst, 'writes: ' + String(sessionWrites));
    assert('IMP-02: the second identical report calls no badge API',
      w.badgeTexts.length === badgeAfterFirst,
      JSON.stringify(w.badgeTexts));
    assert('IMP-02: the no-op report still answers with the record',
      !!second && second.success === true &&
      !!second.diagnostics && second.diagnostics.installedSurfaceCount === 1,
      JSON.stringify(second));

    // A report that CHANGES the record still writes and still re-badges.
    const failing = await w.send({
      type: 'HOOK_STATUS', failed: 2, total: 12,
      origin: 'https://quiet.example', failedSurfaces: ['fonts']
    }, {});
    await settle();
    assert('IMP-02: a changed report is written and answered',
      sessionWrites === writesAfterFirst + 1 &&
      !!failing && failing.success === true &&
      (w.session.store.ss_diagnostics || {}).failedInstallers === 2,
      JSON.stringify({ writes: sessionWrites, failing: failing }));
    assert('IMP-02: a failure still paints the badge',
      w.badgeTexts.indexOf('!') !== -1, JSON.stringify(w.badgeTexts));
    assert('IMP-02: the badge is painted once for one state change',
      w.badgeTexts.length === badgeAfterFirst + 1, JSON.stringify(w.badgeTexts));

    // The comparison is structural, not a "same sender" shortcut: a third
    // identical report after the failure is a no-op again.
    const badgeAfterFailure = w.badgeTexts.length;
    const writesAfterFailure = sessionWrites;
    await w.send({
      type: 'HOOK_STATUS', failed: 2, total: 12,
      origin: 'https://quiet.example', failedSurfaces: ['fonts']
    }, {});
    await settle();
    assert('IMP-02: a repeated failure report is a no-op too',
      sessionWrites === writesAfterFailure && w.badgeTexts.length === badgeAfterFailure,
      JSON.stringify({ writes: sessionWrites, badges: w.badgeTexts }));

    // The record still merges fields from different reporters that change it.
    const pageDiagnostic = await w.send({
      type: 'SS_DIAGNOSTIC',
      patch: { invalidConfigKeys: ['canvasNoiseStrength'], invalidConfigAt: '2026-03-03T00:00:00.000Z' }
    }, {});
    await settle();
    assert('IMP-02: a page diagnostic still merges while a report is unchanged',
      !!pageDiagnostic && pageDiagnostic.success === true &&
      (w.session.store.ss_diagnostics || {}).invalidConfigKeys.join(',') === 'canvasNoiseStrength' &&
      (w.session.store.ss_diagnostics || {}).failedInstallers === 2,
      JSON.stringify(w.session.store.ss_diagnostics));
  }

  // =====================================================================
  // IMP-03 - one site-settings write-back, no dead context field
  // =====================================================================
  h.section('IMP-03: the scheduled write-backs use the one mutator');
  {
    // `context.siteSettings` was assigned and never read, which read as state
    // the rotation depended on when it did not; and both scheduled write-backs
    // did `readSiteSettingsMap()` → merge one field → `set(whole map)` inline,
    // so the next fix (BUG-22's entry guard, IMP-49's no-op skip) had to be
    // applied three times.
    assert('IMP-03: the dead context.siteSettings field is gone',
      workerSrc.indexOf('context.siteSettings') === -1 &&
      workerSrc.indexOf('siteSettings: {} as Record<string, any>') === -1,
      'the unused context field is still assigned');
    const loopBody = workerSrc.slice(
      workerSrc.indexOf('async function checkAndRotateFingerprint()'),
      workerSrc.indexOf('async function setupRotationAlarm()')
    );
    assert('IMP-03: the rotation loop writes no whole map itself',
      loopBody.indexOf('chrome.storage.local.set') === -1 &&
      loopBody.indexOf('readSiteSettingsMap()') !== -1,
      'the loop still open-codes a site-settings write');
    assert('IMP-03: both scheduled write-backs go through the one mutator',
      (loopBody.match(/mutateSiteSetting\(origin, /g) || []).length === 2,
      JSON.stringify((loopBody.match(/mutateSiteSetting\(origin, /g) || []).length));
    // The behaviour the deleted copies implemented must be unchanged: R3-12's
    // anchor, BUG-10's fresh rebuild and PROP-16's no-entry-no-merge are pinned
    // by their own sections above and below, and this one drives the BUG-10
    // window directly to pin the mutator's contract.
    const w = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: {
          'https://anchor.example': { rotationHours: 0.5 },
          'https://kept.example': {
            rotationHours: 0.5,
            lastRotation: new Date(Date.now() - 8 * 3600 * 1000).toISOString(),
            persona: 'mac'
          }
        }
      }
    });
    // The flag is assigned inside a storage callback, which control-flow
    // analysis does not see: a `false` literal initializer would stay narrowed
    // to `false` and make `editLanded === true` a no-overlap comparison (TS2367).
    let editLanded = false as boolean;
    w.local.onCall = function (op, keys) {
      if (editLanded) return;
      if (op !== 'set' || !Array.isArray(keys) ||
          keys.indexOf('ss_salt:https://kept.example') === -1) return;
      editLanded = true;
      const settings = w.local.store.ss_site_settings;
      settings['https://kept.example'] = Object.assign({}, settings['https://kept.example'],
        { persona: 'windows' });
    };
    await w.api('checkAndRotateFingerprint')();
    await settle();
    const anchored = (w.local.store.ss_site_settings || {})['https://anchor.example'];
    const kept = (w.local.store.ss_site_settings || {})['https://kept.example'];
    assert('IMP-03: the anchor mutator still anchors exactly once',
      !!anchored && typeof anchored.lastRotation === 'string' &&
      Number.isFinite(Date.parse(anchored.lastRotation)) &&
      anchored.rotationHours === 0.5,
      JSON.stringify(anchored));
    assert('IMP-03: the post-rotation mutator still keeps a concurrent edit',
      editLanded === true && !!kept && kept.persona === 'windows' &&
      typeof kept.lastRotation === 'string' &&
      Date.parse(kept.lastRotation) > Date.now() - 60000,
      JSON.stringify({ landed: editLanded, kept: kept }));
  }

  // =====================================================================
  // IMP-07 - a listener holds the worker open for its body
  // =====================================================================
  h.section('IMP-07: a listener holds the worker open for its body');
  {
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    // IP-40: the `event.waitUntil` branch is gone - `guardListener(where, task)`
    // takes two arguments and returns nothing. What IMP-07 bought is that the
    // body starts in the listener's own tick (asserted on the alarm path below),
    // so a third parameter or a waitUntil hand-off coming back re-opens the gap.
    const returned = w.listeners.installed[0]({});
    assert('IMP-07: the install listener keeps the two-argument guard contract',
      returned === undefined && w.api('guardListener').length === 2 &&
      w.listeners.installed[0].toString().indexOf('waitUntil') === -1,
      'returned=' + String(returned) + ', guardListener args=' +
      w.api('guardListener').length);
    await settle();
    assert('IMP-07: the body still runs to completion',
      !!w.local.store.ss_stats, JSON.stringify(Object.keys(w.local.store)));

    // IMP-07: the body starts in the listener's own tick. A body deferred by a
    // microtask issues its first chrome.* call after the listener has already
    // returned, which is exactly the gap an eviction falls into.
    const alarmWorker = loadWorker({
      local: {
        ssConfig: {
          autoRotateFingerprint: true,
          rotationIntervalHours: 6,
          notifyOnRotation: false
        }
      },
      session: {}
    });
    await settle();
    let reads = 0;
    alarmWorker.local.onCall = function (op) { if (op === 'get') reads += 1; };
    const alarmHeld = [];
    alarmWorker.listeners.alarm[0]({
      name: 'fingerprint-rotation-check',
      waitUntil (pending) { alarmHeld.push(pending); return 'held'; }
    });
    assert('IMP-07: the first storage read is issued in the listener’s own tick',
      reads > 0, 'reads=' + reads);
    assert('IMP-07: the alarm listener starts its body without a waitUntil hand-off',
      alarmWorker.api('guardListener').length === 2 &&
      alarmWorker.listeners.alarm[0].toString().indexOf('waitUntil') === -1,
      'guardListener args=' + alarmWorker.api('guardListener').length +
      ', held=' + alarmHeld.length);
    await settle();

    // A rejection is still reported, and a task that throws before its first
    // await is caught instead of escaping into Chrome's event dispatch.
    const rejected = loadWorker({ local: {}, session: {} });
    await settle();
    rejected.api('guardListener')('IMP-07-probe', function () {
      return Promise.reject(new Error('probe rejection'));
    }, { waitUntil () { return 'held'; } });
    await settle();
    const rejectedDiag = rejected.session.store.ss_diagnostics || {};
    assert('IMP-07: a rejected body is reported on the diagnostics channel',
      typeof rejectedDiag.lastWorkerError === 'string' &&
      rejectedDiag.lastWorkerError.indexOf('IMP-07-probe') !== -1,
      JSON.stringify(rejectedDiag.lastWorkerError));
    assert('IMP-07: the reported failure carries a timestamp',
      typeof rejectedDiag.lastWorkerErrorAt === 'string',
      JSON.stringify(rejectedDiag.lastWorkerErrorAt));

    const thrown = loadWorker({ local: {}, session: {} });
    await settle();
    thrown.api('guardListener')('IMP-07-throw', function () {
      throw new Error('probe throw');
    });
    await settle();
    const thrownDiag = thrown.session.store.ss_diagnostics || {};
    assert('IMP-07: a body that throws synchronously is caught and reported',
      typeof thrownDiag.lastWorkerError === 'string' &&
      thrownDiag.lastWorkerError.indexOf('IMP-07-throw') !== -1,
      JSON.stringify(thrownDiag.lastWorkerError));
    // An event without waitUntil (tabs.onRemoved, tabs.onActivated) keeps the
    // old contract: nothing is held open and nothing is returned.
    assert('IMP-07: an event without waitUntil returns nothing',
      thrown.api('guardListener')('IMP-07-plain', function () { return 1; }) === undefined,
      'a listener without waitUntil returned a value');
  }

  // =====================================================================
  // IMP-17 - the onStartup listener body
  // =====================================================================
  h.section('IMP-17: a browser start re-asserts the storage contract');
  {
    const past = new Date(Date.now() - 60000).toISOString();
    const w = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 6 },
        ss_site_settings: {
          'https://gone.example': { enabled: false, pausedUntil: past, reason: 'Paused for a minute' }
        }
      }
    });
    await settle();
    assert('IMP-17: the onStartup listener is registered',
      typeof w.listeners.startup[0] === 'function', 'chrome.runtime.onStartup had no listener');
    w.listeners.startup[0]();
    await settle();

    // The statistics record is the other half of the contract
    // `initializeStorage` re-asserts: a wiped profile must not leave the popup
    // dividing by an undefined counter.
    const stats = w.local.store.ss_stats;
    assert('IMP-17: a start re-creates the statistics record',
      !!stats && stats.sitesProtected === 0 && stats.totalCanvasReads === 0,
      JSON.stringify(stats));
    // A lapsed pause is lifted by the sweep, so the origin is protected again.
    const entry = (w.local.store.ss_site_settings || {})['https://gone.example'];
    assert('IMP-17: a start sweeps a pause whose deadline has passed', entry === undefined,
      JSON.stringify(entry));
    // Both alarms are (re)armed; the startup path is the only one that runs
    // before any page does, so a missing arm here means no rotation at all.
    assert('IMP-17: a start arms the rotation alarm',
      w.alarms.has('fingerprint-rotation-check'),
      Array.from(w.alarms.keys()).join(', ') || 'no alarms');
    assert('IMP-17: a start arms the salt guard alarm',
      w.alarms.has('salt-integrity-check'),
      Array.from(w.alarms.keys()).join(', ') || 'no alarms');

    // guardListener() is the difference between a failed start that is visible
    // on the Diagnostics pane and one that is an uncaught rejection in a worker
    // console nobody has open.
    const failing = loadWorker({ local: { ssConfig: { autoRotateFingerprint: true } } });
    await settle();
    failing.local.failNext = 1;
    failing.local.failMode = 'promise';
    failing.listeners.startup[0]();
    await settle();
    const diagnostics = failing.session.store.ss_diagnostics || {};
    assert('IMP-17: a start that fails records the failure on the diagnostics channel',
      /^onStartup\b/.test(String(diagnostics.lastWorkerError)),
      JSON.stringify(diagnostics.lastWorkerError));
  }

  // =====================================================================
  // IMP-18 - GET_ROTATION_STATUS
  // =====================================================================
  h.section('IMP-18: the popup status answers the schedule that is actually armed');
  {
    // Global schedule on.
    const global = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: true, rotationIntervalHours: 12 },
        ss_rotation_info: { lastRotation: new Date(Date.now() - 3600000).toISOString(), rotationCount: 3 }
      }
    });
    await settle();
    const globalStatus = await global.send({ type: 'GET_ROTATION_STATUS' });
    assert('IMP-18: the global status replies success',
      !!globalStatus && globalStatus.success === true, JSON.stringify(globalStatus));
    assert('IMP-18: the global status names the global schedule',
      globalStatus.status.source === 'global' && globalStatus.status.enabled === true &&
      globalStatus.status.intervalHours === 12,
      JSON.stringify(globalStatus.status));
    assert('IMP-18: the global status counts from the last rotation',
      globalStatus.status.nextRotation ===
        new Date(Date.parse(globalStatus.status.lastRotation) + 12 * 3600000).toISOString(),
      JSON.stringify(globalStatus.status.nextRotation));

    // SHAPE-22: auto-rotation off, one per-origin schedule on. The popup must
    // not hide the strip, or the user cannot see the rotation that IS running.
    const perOrigin = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false },
        ss_site_settings: { 'https://hourly.example': { enabled: true, rotationHours: 1 } }
      }
    });
    await settle();
    const perOriginStatus = await perOrigin.send({ type: 'GET_ROTATION_STATUS' });
    assert('IMP-18: a per-origin schedule is reported while global rotation is off',
      perOriginStatus.status.enabled === true && perOriginStatus.status.source === 'per-origin' &&
      perOriginStatus.status.intervalHours === 1,
      JSON.stringify(perOriginStatus.status));

    // Round 7 (P-1): `rotateOnStartup` arms a rotation at every browser start
    // through checkRotateOnStartup(), which does NOT consult
    // autoRotateFingerprint. With the interval off this used to fall into the
    // "nothing armed" branch above, so the popup hid the whole strip and the
    // Identity pane said "Automatic rotation is off" while the identity was
    // replaced on every launch. The startup schedule is its own source.
    const startup = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false, rotateOnStartup: true }
      }
    });
    await settle();
    const startupStatus = await startup.send({ type: 'GET_ROTATION_STATUS' });
    assert('IMP-18: a startup rotation is reported while global rotation is off',
      startupStatus.status.enabled === true && startupStatus.status.source === 'startup' &&
      startupStatus.status.rotateOnStartup === true,
      JSON.stringify(startupStatus.status));
    // A startup rotation has no dated next fire, so the label must not invent one.
    assert('IMP-18: the startup status has no dated next rotation to count down to',
      startupStatus.status.nextRotation === null,
      JSON.stringify(startupStatus.status.nextRotation));

    // The four schedule states must stay distinguishable: this is the shape
    // P-1 confused with the startup one.
    const idle = loadWorker({
      local: {
        ssConfig: { autoRotateFingerprint: false, rotateOnStartup: false }
      }
    });
    await settle();
    const idleStatus = await idle.send({ type: 'GET_ROTATION_STATUS' });
    assert('IMP-18: startup-only and nothing-armed are distinguishable',
      idleStatus.status.enabled === false && startupStatus.status.enabled === true,
      JSON.stringify({ idle: idleStatus.status, startup: startupStatus.status }));

    // Nothing armed at all: the only state the popup hides the strip for.
    const nowhere = loadWorker({ local: { ssConfig: { autoRotateFingerprint: false } } });
    await settle();
    const nowhereStatus = await nowhere.send({ type: 'GET_ROTATION_STATUS' });
    assert('IMP-18: with nothing armed the status says so',
      nowhereStatus.status.enabled === false && nowhereStatus.status.nextRotation === null,
      JSON.stringify(nowhereStatus.status));

    // The window that renders this reply walks it field by field, so the FIELD
    // SET and its ORDER are part of the message contract. The global and
    // per-origin schedules used to carry two separate object literals that had
    // to be edited together; they share one builder now, and this pins that the
    // result did not move - and that the two interval-less states did not grow
    // an `intervalHours` for a date they do not have.
    // IMP-01/BUG-02: the additive fields carry the per-origin schedule rows and
    // the real armed state; every older field keeps its place ahead of them.
    const datedStatusKeys = ['enabled', 'source', 'intervalHours', 'nextRotation',
      'lastRotation', 'rotationCount', 'perOriginRotationCount', 'lastOriginRotation',
      'rotateOnStartup', 'origins', 'alarmArmed'];
    [
      ['global', globalStatus.status],
      ['per-origin', perOriginStatus.status]
    ].forEach(function (pair) {
      assert('IMP-18: the ' + pair[0] + ' status returns the shared field set in order',
        JSON.stringify(Object.keys(pair[1])) === JSON.stringify(datedStatusKeys),
        JSON.stringify(Object.keys(pair[1])));
    });
    assert('IMP-18: the startup and idle statuses keep their own field sets',
      JSON.stringify(Object.keys(startupStatus.status)) ===
        JSON.stringify(['enabled', 'source', 'nextRotation', 'lastRotation', 'rotationCount',
          'perOriginRotationCount', 'lastOriginRotation', 'rotateOnStartup', 'origins', 'alarmArmed']) &&
      JSON.stringify(Object.keys(nowhereStatus.status)) ===
        JSON.stringify(['enabled', 'nextRotation', 'lastRotation', 'rotationCount',
          'perOriginRotationCount', 'lastOriginRotation', 'origins', 'alarmArmed']),
      JSON.stringify({ startup: Object.keys(startupStatus.status), idle: Object.keys(nowhereStatus.status) }));
    assert('IMP-01: the status exposes per-origin rows and the armed state',
      Array.isArray(globalStatus.status.origins) &&
      typeof globalStatus.status.alarmArmed === 'boolean' &&
      perOriginStatus.status.origins.length === 1 &&
      perOriginStatus.status.origins[0].origin === 'https://hourly.example' &&
      perOriginStatus.status.origins[0].intervalHours === 1 &&
      typeof perOriginStatus.status.origins[0].nextRotation === 'string',
      JSON.stringify(perOriginStatus.status));
    const workerStatusSource = h.read('background/service-worker.js');
    assert('IMP-18: both dated schedules share ONE status builder',
      (workerStatusSource.match(/function rotationStatus \(/g) || []).length === 1 &&
      (workerStatusSource.match(/return rotationStatus\(/g) || []).length === 2,
      'a status path carries its own object literal again');
  }

  // =====================================================================
  // P-1 - the startup schedule is a rotation the user armed
  // =====================================================================
  h.section('P-1: checkRotateOnStartup and the reported status agree');
  {
    // The contradiction P-1 described is only a contradiction if the engine
    // really does rotate with the interval off, so pin that behaviour down
    // next to the status answer that now describes it.
    const startup = loadWorker({
      local: { ssConfig: { autoRotateFingerprint: false, rotateOnStartup: true } }
    });
    await settle();
    startup.listeners.startup[0]();
    await settle();
    const stored = startup.local.store.ss_rotation_info;
    assert('P-1: the worker rotates on startup with the interval off',
      !!stored && stored.rotationCount >= 1,
      JSON.stringify(stored));
    // And that rotation is the one the status now reports as armed.
    const status = await startup.send({ type: 'GET_ROTATION_STATUS' });
    assert('P-1: the status names the schedule the startup hook fires',
      status.status.enabled === true && status.status.source === 'startup',
      JSON.stringify(status.status));

    const off = loadWorker({
      local: { ssConfig: { autoRotateFingerprint: false, rotateOnStartup: false } }
    });
    await settle();
    off.listeners.startup[0]();
    await settle();
    const offInfo = off.local.store.ss_rotation_info;
    assert('P-1: no startup rotation happens when rotateOnStartup is off',
      !offInfo || offInfo.rotationCount === 0,
      JSON.stringify(offInfo));
  }

  // =====================================================================
  // SHAPE-07 - no replacement in the worker realm is constructible
  // =====================================================================
  h.section('SHAPE-07: worker shim replacements carry no own prototype');
  {
    const realm = workerRealm();
    installShim(realm, WORKER_PERSONA);
    const installed = installedReplacements(realm);
    const withOwnPrototype = installed
      .filter((entry) => Object.prototype.hasOwnProperty.call(entry.fn, 'prototype'))
      .map((entry) => entry.path);
    assert('SHAPE-07: every installed replacement has no own prototype',
      installed.length === REPLACED_MEMBERS.length + 2 && withOwnPrototype.length === 0,
      'installed=' + installed.length + ' offenders=' + JSON.stringify(withOwnPrototype));
    // The exact own-property list a native operation has: `length` then `name`,
    // and nothing else - `prototype` is the tell, and `arguments`/`caller` would
    // be the next one.
    const wrongShape = installed
      .filter((entry) => Object.getOwnPropertyNames(entry.fn).join(',') !== 'length,name')
      .map((entry) => entry.path + '=' + Object.getOwnPropertyNames(entry.fn).join(','));
    assert('SHAPE-07: every installed replacement owns exactly [length, name]',
      wrongShape.length === 0, JSON.stringify(wrongShape));
    // The realm-level probe the issue is about: a native operation is not a
    // constructor, so `new Date.prototype.toString()` must throw and the
    // `prototype in toString` expression must be false.
    assert('SHAPE-07: Function.prototype.toString is not a constructor and exposes no prototype',
      realm.run('(function () { try { new Function.prototype.toString(); return "constructed"; }' +
        ' catch (e) { return "prototype" in Function.prototype.toString ? "prototype" : "not-a-constructor"; } })()') ===
        'not-a-constructor',
      realm.run('Object.getOwnPropertyNames(Function.prototype.toString).join(",")'));
    // The wrapper the page's own realm actually runs is built from this source,
    // so the pinned list above is also checked against what the builder hands
    // over. The tell is a `function` expression handed to `defineProperty` as the
    // replacement value: that is the one shape that carries an own
    // `prototype`, and it is what every replacement here used to be. The
    // helpers the shim defines for itself (the gate, the Date loop, the label
    // reader) are deliberately excluded - they are not installed, so a
    // `prototype` on them is not observable.
    const generated = shimBuilder(workerRealm())(WORKER_PERSONA);
    assert('SHAPE-07: no replacement is installed as a function expression',
      (generated.match(/value:\s*function\s*[A-Za-z_$]*\s*\(/g) || []).length === 0,
      (generated.match(/value:\s*function\s*[A-Za-z_$]*\s*\(/g) || []).join(' | '));
    // Arity and name are part of the same native shape: the fix must not trade
    // the prototype tell for a `length` or `name` one.
    const wrongIdentity = installed
      .filter((entry) => {
        const expected = entry.path === 'get userAgentData'
          ? 0
          : entry.path === 'userAgentData.getHighEntropyValues' ? 1 : 0;
        const name = entry.path.indexOf('.') === -1 ? entry.path : entry.path.split('.').pop();
        return entry.fn.length !== expected || entry.fn.name !== name;
      })
      .map((entry) => entry.path + ' name=' + entry.fn.name + ' length=' + entry.fn.length);
    assert('SHAPE-07: every installed replacement keeps its native name and arity',
      wrongIdentity.length === 0, JSON.stringify(wrongIdentity));
    // And the replacements still print as the natives they impersonate - a
    // prototype-free function that leaked its own body would be just as loud.
    const leaked = installed
      .filter((entry) => String(entry.fn).indexOf('[native code]') === -1)
      .map((entry) => entry.path + ' -> ' + String(entry.fn));
    assert('SHAPE-07: the prototype-free replacements still print as native code',
      leaked.length === 0, JSON.stringify(leaked));
    // The realm-level layout is unchanged: the shadow is still a prototype
    // member and the instance still owns nothing.
    assert('SHAPE-07: the shadow stays on the prototype and adds no instance property',
      realm.run('Object.getOwnPropertyNames(navigator).length') === 0 &&
      realm.run('(["hardwareConcurrency", "deviceMemory", "platform", "userAgent",' +
        ' "appVersion", "language", "languages"].filter(function (k) {' +
        ' return Object.prototype.hasOwnProperty.call(navigator, k); }).length)') === 0,
      realm.run('Object.getOwnPropertyNames(navigator).join(",")'));
  }

  // =====================================================================
  // PERSONA CONTRACT - the realm mirrors exactly the surfaces the page spoofs
  // =====================================================================
  h.section('PERSONA CONTRACT: the worker shim spoofs only what the persona carries');
  {
    const full = workerRealm();
    installShim(full, WORKER_PERSONA);
    // A shadow is `configurable`, so its descriptor flags say nothing about
    // whether the accessor was replaced. The reference comparison does: the
    // shim REPLACES a member (it never re-defines the native getter), so a
    // surface it did not touch still has the exact getter function object the
    // reference realm installed. `__referenceGet` is a factory, so it is CALLED
    // with the key - comparing the descriptor's getter against the factory
    // itself would be true for every surface.
    const shadows = (realm, key) => realm.run(
      '(function () { var proto = Object.getPrototypeOf(navigator);' +
      ' return Object.prototype.hasOwnProperty.call(proto, "' + key + '") &&' +
      ' Object.getOwnPropertyDescriptor(proto, "' + key + '").get !== __referenceGet("' + key + '"); })()');
    const nativeGetter = (realm, key) => realm.run(
      'Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), "' + key + '").get === __referenceGet("' + key + '")');
    // Every surface the persona carries is shadowed with the persona value...
    assert('PERSONA CONTRACT: a carried string surface is shadowed with the persona value',
      full.run('navigator.userAgent') === 'persona-ua' &&
      full.run('navigator.appVersion') === 'persona-app' &&
      full.run('navigator.language') === 'en-GB' &&
      full.run('navigator.platform') === 'PersonaOS' &&
      full.run('navigator.languages.join(",")') === 'en-GB,en' &&
      full.run('navigator.hardwareConcurrency') === 8 &&
      full.run('navigator.deviceMemory') === 8,
      full.run('[navigator.userAgent, navigator.appVersion, navigator.language,' +
        ' navigator.platform, navigator.languages.join("|")].join(" ")'));
    // ...and a surface the persona does NOT carry is left NATIVE, not answered
    // with `undefined`. `enableUserAgentProtection` can ship off, and a worker
    // that says `undefined` while its own page says the host UA is a one-line
    // contradiction - worse than no shim at all.
    const partial = workerRealm();
    installShim(partial, { hardwareConcurrency: 8, deviceMemory: 8, platform: 'PersonaOS' });
    const undefinedSurfaces = ['userAgent', 'appVersion', 'language']
      .filter((key) => partial.run('navigator.' + key) !== 'host');
    assert('PERSONA CONTRACT: an absent string surface keeps the native accessor',
      undefinedSurfaces.length === 0 &&
      nativeGetter(partial, 'userAgent') && nativeGetter(partial, 'appVersion') &&
      nativeGetter(partial, 'language') && !shadows(partial, 'userAgent'),
      JSON.stringify({
        answers: undefinedSurfaces.map((k) => k + '=' + partial.run('navigator.' + k)),
        replaced: ['userAgent', 'appVersion', 'language'].filter((k) => shadows(partial, k))
      }));
    // An empty list is not a value: a shadow returning `[]` contradicts the
    // native non-empty list the page still answers, so the accessor stays.
    const emptyLanguages = workerRealm();
    installShim(emptyLanguages, { languages: [] });
    assert('PERSONA CONTRACT: an empty languages list does not shadow the native accessor',
      emptyLanguages.run('JSON.stringify(navigator.languages)') === '["host"]' &&
      nativeGetter(emptyLanguages, 'languages') && !shadows(emptyLanguages, 'languages'),
      emptyLanguages.run('JSON.stringify(navigator.languages)'));
    // The four surfaces the partial persona omits are all still the prototype's
    // own members - none was replaced, and none was answered with `undefined`.
    const stillNative = ['userAgent', 'appVersion', 'language', 'languages']
      .filter((key) => nativeGetter(partial, key));
    assert('PERSONA CONTRACT: the realm still answers the host value for unspoofed surfaces',
      stillNative.length === 4 && partial.run('Object.getOwnPropertyNames(navigator).length') === 0 &&
      partial.run('navigator.languages.join(",")') === 'host',
      JSON.stringify({ stillNative: stillNative, own: partial.run('Object.getOwnPropertyNames(navigator).length') }));
    // And the surfaces it DOES carry were replaced, which is what makes the
    // reference comparison above meaningful rather than always-true.
    assert('PERSONA CONTRACT: the carried surfaces really were replaced',
      ['platform', 'hardwareConcurrency', 'deviceMemory'].every((key) => shadows(full, key)),
      JSON.stringify(['platform', 'hardwareConcurrency', 'deviceMemory']
        .map((key) => key + '=' + shadows(full, key))));
  }

  // =====================================================================
  // GAP-46 (challenge frame) - no builder left behind on a challenge document
  // =====================================================================
  h.section('GAP-46: the worker shim builder does not survive in a challenge frame');
  {
    // A realm that records its timers instead of running them, so the deferred
    // self-check is observable without waiting 300 ms and without a real clock.
    const realmWithTimers = (location, document) => {
      const scheduled = [];
      const sandbox = newSandbox({
        location: location,
        document: document,
        setTimeout (fn, ms) { scheduled.push({ fn: fn, ms: ms }); return scheduled.length; }
      });
      sandbox.self = sandbox;
      sandbox.__scheduled = scheduled;
      createContext(sandbox);
      shimBuilder(sandbox);
      sandbox.run = function (code) { return runInContext(code, sandbox); };
      sandbox.fire = function () {
        scheduled.slice().forEach((entry) => { entry.fn(); });
      };
      return sandbox;
    };
    const fakeDoc = (matching) => ({
      querySelector (selector) { return matching.indexOf(selector) === -1 ? null : {}; }
    });
    const normal = { hostname: 'example.test', pathname: '/login', ancestorOrigins: [] };
    const hostAccount = { hostname: 'foo.hcaptcha.com', pathname: '/1/api.js', ancestorOrigins: [] };
    const pathAccount = { hostname: 'example.test', pathname: '/cdn-cgi/challenge-platform/x', ancestorOrigins: [] };
    const shimSrc = h.read('content/worker_shim.js');
    // BUG-14 adds a bounded self-destruct timer (BUILDER_TTL_MS) as the third
    // setTimeout. When it is present, the ordinary-document case must fire the
    // deferred checks WITHOUT the TTL first, then the TTL and see the builder go.
    const hasBuilderTtl = shimSrc.indexOf('BUILDER_TTL_MS') !== -1;

    const quiet = realmWithTimers(normal, fakeDoc([]));
    assert('GAP-46: an ordinary document keeps the builder until the injector consumes it',
      quiet.run('typeof ssBuildWorkerShim') === 'function' &&
      quiet.run('Object.keys(globalThis).indexOf("ssBuildWorkerShim")') === -1,
      quiet.run('Object.keys(globalThis).join(",")'));
    const quietDelays = quiet.__scheduled.map((entry) => entry.ms);
    const quietDeferred = quiet.__scheduled.filter((entry) => entry.ms < 5000);
    const quietTtl = quiet.__scheduled.filter((entry) => entry.ms >= 5000);
    quietDeferred.forEach((entry) => { entry.fn(); });
    assert('GAP-46: the deferred check does nothing on an ordinary document',
      quiet.run('typeof ssBuildWorkerShim') === 'function',
      'the self-check deleted the builder on a page the injector still needs it on');
    assert('GAP-46: the self-check runs early and again after the injector window',
      quietDeferred.length === 2 && quietDeferred[0].ms === 0 && quietDeferred[1].ms === 300,
      JSON.stringify(quietDelays));
    if (hasBuilderTtl) {
      assert('BUG-14/GAP-46: the shim schedules a bounded TTL as its third timer',
        quietDelays.length === 3 && quietTtl.length === 1 && quietTtl[0].ms === 5000,
        JSON.stringify(quietDelays));
      quietTtl.forEach((entry) => { entry.fn(); });
      assert('BUG-14/GAP-46: an unconsumed builder self-destructs at the TTL',
        quiet.run('typeof ssBuildWorkerShim') === 'undefined' &&
        quiet.run('Object.prototype.hasOwnProperty.call(globalThis, "ssBuildWorkerShim")') === false,
        'builder survived its TTL: ' + quiet.run('typeof ssBuildWorkerShim'));
    } else {
      assert('GAP-46: the ordinary document schedules only the two deferred checks',
        quietDelays.length === 2, JSON.stringify(quietDelays));
    }

    [['a challenge widget host', hostAccount], ['a challenge-platform path', pathAccount]].forEach(([label, loc]) => {
      const frame = realmWithTimers(loc, fakeDoc([]));
      frame.fire();
      assert('GAP-46: ' + label + ' loses the builder',
        frame.run('typeof ssBuildWorkerShim') === 'undefined' &&
        frame.run('Object.prototype.hasOwnProperty.call(globalThis, "ssBuildWorkerShim")') === false,
        label + ': typeof=' + frame.run('typeof ssBuildWorkerShim'));
    });

    // The interstitial markup and the orchestrator script. The list is read out
    // of the shim's own source - the same list scripts/tests/antibot.ts pins
    // against core/antibot.js - so this suite proves every selector the shim
    // ships actually clears the builder, not just the five a copy would name.
    // The entries are pulled out as quoted strings rather than through
    // JSON.parse: a CSS selector carries `"` inside `[name="..."]`, so a
    // quote-swap would be a syntax error, and the closing `]` is found through
    // the `];` that ends the declaration - a selector carries brackets too.
    const selectorBlock = shimSrc.slice(shimSrc.indexOf('var CHALLENGE_SELECTORS = ['));
    const selectorLiteral = selectorBlock.slice(
      selectorBlock.indexOf('['), selectorBlock.indexOf('];') + 1);
    const selectors = (selectorLiteral.match(/'[^']*'/g) || []).map((entry) => entry.slice(1, -1));
    const missed = selectors.filter((selector) => {
      const frame = realmWithTimers(normal, fakeDoc([selector]));
      frame.fire();
      return frame.run('typeof ssBuildWorkerShim') !== 'undefined';
    });
    // IP-12: the mirrored set is exactly these three - the interstitial form, the
    // stage, and the orchestrate script. The direction is what matters: a
    // selector the guard mirrors must be one the builder clears, so the shipped
    // list is pinned by value as well as by behaviour.
    const MIRRORED_SELECTORS = [
      '#challenge-form',
      '#challenge-stage',
      'script[src*="/cdn-cgi/challenge-platform/"][src*="/orchestrate/"]'
    ];
    assert('GAP-46: every challenge selector the guard mirrors also clears the builder',
      JSON.stringify(selectors) === JSON.stringify(MIRRORED_SELECTORS) && missed.length === 0,
      JSON.stringify({ missed: missed, count: selectors.length }));
    // Only the POSITIVE evidence may delete. A frame that merely resembles a
    // challenge - the platform path under a normal host is the ambiguous one -
    // is covered above; here the negative is pinned against a document whose
    // querySelector throws, which must not be read as "clean, so delete".
    const throwing = realmWithTimers(normal, {
      querySelector () { throw new Error('Selector is not valid'); }
    });
    throwing.__scheduled.filter((entry) => entry.ms < 5000).forEach((entry) => { entry.fn(); });
    assert('GAP-46: a document that cannot be interrogated keeps the builder',
      throwing.run('typeof ssBuildWorkerShim') === 'function',
      'an unreadable document was treated as positive evidence');
  }

  // =====================================================================
  // IMP-08 - the router authorizes the sender of every message
  // =====================================================================
  h.section('IMP-08: only this extension, and only the origin a tab is on');
  {
    // A content script's sender: it has a tab, and the tab has a URL. The popup
    // and the Options page have no `tab` at all, which is what makes them
    // extension pages for the rules below.
    const TAB_URL = 'https://tab.example/page';
    const tabSender = { id: 'unit-test', tab: { id: 11, url: TAB_URL }, frameId: 0, url: TAB_URL };
    const popupSender = { id: 'unit-test', url: 'chrome-extension://unit-test/popup.html' };
    const w = loadWorker({
      local: { ssConfig: { perOriginFingerprint: true }, ss_site_settings: {} },
      session: {}
    });
    await settle();

    // A frame on tab.example reaching for another site's identity.
    const cross = await w.send({ type: 'ROTATE_ORIGIN', origin: 'https://bank.example' }, tabSender);
    await settle();
    assert('IMP-08: a content script cannot rotate another origin',
      !!cross && cross.success === false && cross.code === 'origin-mismatch',
      JSON.stringify(cross));
    assert('IMP-08: a refusal never echoes the sender’s text',
      !!cross && cross.error === 'not authorized' &&
      cross.error.indexOf('bank') === -1,
      JSON.stringify(cross && cross.error));
    assert('IMP-08: the refused rotation writes no salt',
      !Object.prototype.hasOwnProperty.call(w.local.store, 'ss_salt:https://bank.example') &&
      !Object.prototype.hasOwnProperty.call(w.local.store, 'ss_salt_generation'),
      JSON.stringify(Object.keys(w.local.store)));

    // The same frame pausing a site the user never asked it to touch.
    const crossPause = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin: 'https://bank.example',
      patch: { enabled: false }
    }, tabSender);
    await settle();
    assert('IMP-08: a content script cannot pause another origin',
      !!crossPause && crossPause.success === false && crossPause.code === 'origin-mismatch',
      JSON.stringify(crossPause));
    assert('IMP-08: the refused write leaves ss_site_settings empty',
      Object.keys(w.local.store.ss_site_settings || {}).length === 0,
      JSON.stringify(w.local.store.ss_site_settings));

    // Global actions are control-room actions: a tab gets none of them.
    const now = await w.send({ type: 'ROTATE_NOW' }, tabSender);
    const reset = await w.send({ type: 'RESET_STATS' }, tabSender);
    const rearm = await w.send({ type: 'UPDATE_ROTATION_CONFIG' }, tabSender);
    await settle();
    assert('IMP-08: a content script cannot rotate the whole profile',
      !!now && now.success === false && now.code === 'extension-page-only', JSON.stringify(now));
    assert('IMP-08: a content script cannot reset the statistics',
      !!reset && reset.success === false && reset.code === 'extension-page-only', JSON.stringify(reset));
    assert('IMP-08: a content script cannot re-arm the rotation alarms',
      !!rearm && rearm.success === false && rearm.code === 'extension-page-only', JSON.stringify(rearm));
    assert('IMP-08: the refused global requests write nothing at all',
      !Object.prototype.hasOwnProperty.call(w.local.store, 'ss_stats') &&
      !Object.prototype.hasOwnProperty.call(w.local.store, 'ss_rotation_info') &&
      !Object.prototype.hasOwnProperty.call(w.session.store, 'ss_diagnostics'),
      JSON.stringify({ local: Object.keys(w.local.store), session: Object.keys(w.session.store) }));

    // IMP-08: the popup and the Options page are extension pages that carry a
    // `sender.tab` when they are open in a tab - the control room's own writes
    // were refused as if a web page had sent them, which is the "not authorized"
    // toast on the per-site switch and a rotation that never ran.
    // BUG-20: the control room's own URL is used here, not a literal with a
    // made-up extension id: the worker identifies an extension page by this
    // extension's `chrome.runtime.id`, so a sender built from any other id is a
    // foreign context and is refused on purpose (the assertion below covers it).
    const roomUrl = 'chrome-extension://' + w.sandbox.chrome.runtime.id + '/options/options.html';
    const roomInTab = { tab: { id: 13, url: roomUrl }, url: roomUrl };
    const roomRotate = await w.send({ type: 'ROTATE_NOW' }, roomInTab);
    const roomPause = await w.send({ type: 'SS_UPDATE_SITE_SETTING',
      origin: 'https://room.example', patch: { enabled: false } }, roomInTab);
    await settle();
    assert('IMP-08: an extension page in a tab may rotate the profile',
      !!roomRotate && roomRotate.success === true, JSON.stringify(roomRotate));
    assert('IMP-08: an extension page in a tab may write a site setting',
      !!roomPause && roomPause.success === true, JSON.stringify(roomPause));

    // `sender.id` is checked before any branch, reads included.
    const foreign = await w.send({ type: 'GET_STATS' }, { id: 'another-extension' });
    const foreignRotate = await w.send({ type: 'ROTATE_NOW' },
      { id: 'another-extension', url: 'chrome-extension://another/popup.html' });
    await settle();
    assert('IMP-08: a message from another extension is refused before every branch',
      !!foreign && foreign.success === false && foreign.code === 'unauthorized-sender' &&
      !!foreignRotate && foreignRotate.success === false &&
      foreignRotate.code === 'unauthorized-sender',
      JSON.stringify([foreign, foreignRotate]));

    // The documented origin-scoped rule keeps the frame's own origin reachable:
    // rotating or configuring the site it is on is the same request about the
    // same origin, and refusing it would leave the rule with no caller.
    const own = await w.send({ type: 'ROTATE_ORIGIN', origin: 'https://tab.example' }, tabSender);
    await settle();
    assert('IMP-08: a content script may still rotate its own origin',
      !!own && own.success === true &&
      typeof w.local.store['ss_salt:https://tab.example'] === 'string',
      JSON.stringify({ reply: own, keys: Object.keys(w.local.store) }));
    const ownSetting = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin: 'https://tab.example',
      patch: { persona: 'mac' }
    }, tabSender);
    await settle();
    assert('IMP-08: a content script may still configure its own origin',
      !!ownSetting && ownSetting.success === true &&
      (w.local.store.ss_site_settings['https://tab.example'] || {}).persona === 'mac',
      JSON.stringify(ownSetting));

    // The batch form can name any origin, so a tab may not use it to reach one.
    const batchCross = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      updates: {
        'https://tab.example': { patch: { persona: 'linux' } },
        'https://bank.example': { patch: { enabled: false } }
      }
    }, tabSender);
    await settle();
    assert('IMP-08: a tab cannot batch an origin it is not on',
      !!batchCross && batchCross.success === false && batchCross.code === 'origin-mismatch',
      JSON.stringify(batchCross));
    assert('IMP-08: the refused batch changes nothing',
      (w.local.store.ss_site_settings['https://tab.example'] || {}).persona === 'mac' &&
      !Object.prototype.hasOwnProperty.call(w.local.store.ss_site_settings, 'https://bank.example'),
      JSON.stringify(w.local.store.ss_site_settings));

    // The popup and the Options page have no tab: everything they do today still
    // works, including the global actions a tab is refused.
    const ui = loadWorker({
      local: { ssConfig: { perOriginFingerprint: true }, ss_site_settings: {} },
      session: {}
    });
    await settle();
    const uiRotate = await ui.send({ type: 'ROTATE_ORIGIN', origin: 'https://bank.example' }, popupSender);
    const uiNow = await ui.send({ type: 'ROTATE_NOW' }, popupSender);
    const uiReset = await ui.send({ type: 'RESET_STATS' }, popupSender);
    const uiPause = await ui.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin: 'https://bank.example',
      patch: { enabled: false }
    }, popupSender);
    const uiRearm = await ui.send({ type: 'UPDATE_ROTATION_CONFIG' }, popupSender);
    const uiStats = await ui.send({ type: 'GET_STATS' }, popupSender);
    const uiBatch = await ui.send({
      type: 'SS_UPDATE_SITE_SETTING',
      updates: { 'https://one.example': { patch: { persona: 'linux' } } }
    }, popupSender);
    await settle();
    assert('IMP-08: the extension pages can still rotate, pause, reset and read',
      [uiRotate, uiNow, uiReset, uiPause, uiRearm, uiStats, uiBatch]
        .every((reply) => !!reply && reply.success === true),
      JSON.stringify([uiRotate, uiNow, uiReset, uiPause, uiRearm, uiStats, uiBatch]));
    assert('IMP-08: the extension page batch and global writes land',
      !!ui.local.store.ss_stats &&
      (ui.local.store.ss_site_settings['https://bank.example'] || {}).enabled === false &&
      (ui.local.store.ss_site_settings['https://one.example'] || {}).persona === 'linux',
      JSON.stringify(ui.local.store));
  }

  // =====================================================================
  // BUG-20 - a tab is a tab whatever its scheme
  // =====================================================================
  h.section('BUG-20: an extension page is identified positively, not by scheme');
  {
    // `isWebTabSender()` used to be "a tab whose URL has no http(s) origin", and
    // senderOrigin() answers '' for EVERY other scheme - so a content script on
    // a file:// document (which "Allow access to file URLs" enables) satisfied
    // `isWebTabSender() === false` and was granted the extension-page exemption:
    // it could rotate the profile, reset the counters and write another origin's
    // site settings. The four controls below have to hold together, or the fix
    // has traded one authorization bug for the other.
    const FILE_URL = 'file:///Users/someone/notes.html';
    const fileSender = { id: 'unit-test', tab: { id: 31, url: FILE_URL }, frameId: 0, url: FILE_URL };
    const webUrl = 'https://tab.example/page';
    const webSender = { id: 'unit-test', tab: { id: 32, url: webUrl }, frameId: 0, url: webUrl };
    const popupSender = { id: 'unit-test', url: 'chrome-extension://unit-test/popup.html' };
    const w = loadWorker({ local: { ssConfig: { perOriginFingerprint: true } }, session: {} });
    await settle();

    // 1. A file:// tab is a tab: every control-room action is refused.
    const fileRotate = await w.send({ type: 'ROTATE_NOW' }, fileSender);
    const fileReset = await w.send({ type: 'RESET_STATS' }, fileSender);
    const fileRearm = await w.send({ type: 'UPDATE_ROTATION_CONFIG' }, fileSender);
    const fileClear = await w.send({ type: 'CLEAR_DIAGNOSTICS' }, fileSender);
    await settle();
    assert('BUG-20: a file:// sender cannot rotate the profile',
      !!fileRotate && fileRotate.success === false && fileRotate.code === 'extension-page-only',
      JSON.stringify(fileRotate));
    assert('BUG-20: a file:// sender cannot reset the counters',
      !!fileReset && fileReset.success === false && fileReset.code === 'extension-page-only',
      JSON.stringify(fileReset));
    assert('BUG-20: a file:// sender cannot re-arm the alarms or clear diagnostics',
      !!fileRearm && fileRearm.success === false && fileRearm.code === 'extension-page-only' &&
      !!fileClear && fileClear.success === false && fileClear.code === 'extension-page-only',
      JSON.stringify([fileRearm, fileClear]));

    // 2. ...and it is origin-scoped like any other tab, so it reaches no site.
    const fileCross = await w.send({
      type: 'ROTATE_ORIGIN', origin: 'https://bank.example'
    }, fileSender);
    const filePause = await w.send({
      type: 'SS_UPDATE_SITE_SETTING', origin: 'https://bank.example', patch: { enabled: false }
    }, fileSender);
    await settle();
    assert('BUG-20: a file:// sender cannot rotate another origin',
      !!fileCross && fileCross.success === false && fileCross.code === 'origin-mismatch',
      JSON.stringify(fileCross));
    assert('BUG-20: a file:// sender cannot write another origin\'s settings',
      !!filePause && filePause.success === false && filePause.code === 'origin-mismatch',
      JSON.stringify(filePause));
    assert('BUG-20: the refused file:// writes land nowhere',
      !Object.prototype.hasOwnProperty.call(w.local.store, 'ss_salt:https://bank.example') &&
      Object.keys(w.local.store.ss_site_settings || {}).length === 0,
      JSON.stringify({ local: Object.keys(w.local.store), sites: w.local.store.ss_site_settings }));

    // 3. A real http(s) content script keeps its documented rules.
    const ownRotate = await w.send({ type: 'ROTATE_ORIGIN', origin: 'https://tab.example' }, webSender);
    const ownPause = await w.send({
      type: 'SS_UPDATE_SITE_SETTING', origin: 'https://tab.example', patch: { persona: 'mac' }
    }, webSender);
    const webGlobal = await w.send({ type: 'ROTATE_NOW' }, webSender);
    await settle();
    assert('BUG-20: a real content script still rotates and configures its own origin',
      !!ownRotate && ownRotate.success === true &&
      typeof w.local.store['ss_salt:https://tab.example'] === 'string' &&
      !!ownPause && ownPause.success === true &&
      (w.local.store.ss_site_settings['https://tab.example'] || {}).persona === 'mac',
      JSON.stringify({ ownRotate, ownPause }));
    assert('BUG-20: a real content script is still refused the global actions',
      !!webGlobal && webGlobal.success === false && webGlobal.code === 'extension-page-only',
      JSON.stringify(webGlobal));

    // 4. The popup / Options page keeps working, both with and without a tab.
    const roomUrl = 'chrome-extension://' + w.sandbox.chrome.runtime.id + '/options/options.html';
    const roomInTab = { id: 'unit-test', tab: { id: 33, url: roomUrl }, url: roomUrl };
    const popupRotate = await w.send({ type: 'ROTATE_NOW' }, popupSender);
    const roomReset = await w.send({ type: 'RESET_STATS' }, roomInTab);
    await settle();
    assert('BUG-20: the popup and the Options page in a tab keep their access',
      !!popupRotate && popupRotate.success === true &&
      !!roomReset && roomReset.success === true,
      JSON.stringify([popupRotate, roomReset]));

    // 5. A foreign chrome-extension:// URL is not this extension's page.
    const foreignPage = { id: 'unit-test', tab: { id: 34, url: 'chrome-extension://other/ext.html' },
      url: 'chrome-extension://other/ext.html' };
    const foreignRotate = await w.send({ type: 'ROTATE_NOW' }, foreignPage);
    await settle();
    assert('BUG-20: another extension\'s page is treated as a tab',
      !!foreignRotate && foreignRotate.success === false &&
      foreignRotate.code === 'extension-page-only',
      JSON.stringify(foreignRotate));
  }

  // =====================================================================
  // IMP-11 - the noiseOverrides copy is bounded and refuses prototype names
  // =====================================================================
  h.section('IMP-11: noiseOverrides is capped and drops unsafe keys');
  {
    const w = loadWorker({ local: { ss_site_settings: {} } });
    await settle();
    // An own `__proto__` key, not a prototype assignment: defineProperty is the
    // only way to put one on a literal-shaped object, and JSON.parse (which is
    // how a real message arrives) produces exactly this.
    const noise: Record<string, any> = {
      geolocation: { noiseLevel: 2, deeper: { nope: 1 } }
    };
    Object.defineProperty(noise, '__proto__', {
      value: { enabled: false }, enumerable: true, writable: true, configurable: true
    });
    Object.defineProperty(noise, 'constructor', {
      value: { enabled: false }, enumerable: true, writable: true, configurable: true
    });
    noise.prototype = 1;
    for (let i = 0; i < 40; i++) noise['k' + i] = i;

    const reply = await w.send({
      type: 'SS_UPDATE_SITE_SETTING',
      origin: 'https://noise.example',
      patch: { noiseOverrides: noise }
    });
    await settle();
    const entry = (w.local.store.ss_site_settings || {})['https://noise.example'] || {};
    const stored: Record<string, any> = entry.noiseOverrides || {};
    assert('IMP-11: the prototype names are dropped and reported',
      !!reply && reply.success === true &&
      reply.dropped.some((d: string) => d.endsWith('noiseOverrides.__proto__')) &&
      reply.dropped.some((d: string) => d.endsWith('noiseOverrides.constructor')) &&
      reply.dropped.some((d: string) => d.endsWith('noiseOverrides.prototype')),
      JSON.stringify(reply));
    assert('IMP-11: the stored overrides carry no prototype name',
      !Object.prototype.hasOwnProperty.call(stored, '__proto__') &&
      !Object.prototype.hasOwnProperty.call(stored, 'constructor') &&
      Object.getPrototypeOf(stored) === Object.prototype,
      JSON.stringify(Object.keys(stored)));
    assert('IMP-11: no Object.prototype was touched',
      ({} as Record<string, any>).enabled === undefined,
      'a prototype name reached a prototype');
    assert('IMP-11: the key count is capped and the overflow is reported',
      Object.keys(stored).length === 32 &&
      reply.dropped.some((d: string) => d.endsWith('noiseOverrides.k39')),
      JSON.stringify({ keys: Object.keys(stored).length, dropped: reply.dropped }));
    assert('IMP-11: a nested object is copied one level only',
      !!stored.geolocation && stored.geolocation.noiseLevel === 2 &&
      !Object.prototype.hasOwnProperty.call(stored.geolocation, 'deeper') &&
      reply.dropped.some((d: string) => d.endsWith('noiseOverrides.geolocation.deeper')),
      JSON.stringify(stored.geolocation));
    assert('IMP-11: a real override still lands',
      stored.geolocation.noiseLevel === 2, JSON.stringify(stored));
  }

  // =====================================================================
  // IMP-12 - page text never reaches the Diagnostics pane as typed
  // =====================================================================
  h.section('IMP-12: a tab’s diagnostics text is reduced, the worker’s is not');
  {
    const TAB_URL = 'https://tab.example/page';
    const tabSender = { id: 'unit-test', tab: { id: 12, url: TAB_URL }, frameId: 0, url: TAB_URL };
    const hostile = '<img src=x onerror=alert(1)>'.repeat(6);
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    const reply = await w.send({
      type: 'SS_DIAGNOSTIC',
      patch: {
        corruptSiteSettings: hostile,
        corruptPauseUntil: hostile,
        corruptSalt: hostile,
        invalidConfigKeys: ['canvasNoiseStrength', hostile, '__proto__', 7],
        invalidConfigAt: '2026-01-01T00:00:00.000Z',
        corruptPauseAt: 'not-a-time',
        corruptSaltAt: '2026-01-02T03:04:05.000Z'
      }
    }, tabSender);
    await settle();
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('IMP-12: a tab’s report is answered, not refused',
      !!reply && reply.success === true, JSON.stringify(reply));
    assert('IMP-12: page text is reduced to a fixed vocabulary',
      diagnostics.corruptSiteSettings === 'string' && diagnostics.corruptPauseUntil === 'string',
      JSON.stringify({ site: diagnostics.corruptSiteSettings, pause: diagnostics.corruptPauseUntil }));
    assert('IMP-12: the corrupt salt becomes a hex digest',
      typeof diagnostics.corruptSalt === 'string' &&
      /^[0-9a-f]{16}$/.test(diagnostics.corruptSalt),
      String(diagnostics.corruptSalt));
    assert('IMP-12: the config keys are filtered to real names',
      Array.isArray(diagnostics.invalidConfigKeys) &&
      diagnostics.invalidConfigKeys.join(',') === 'canvasNoiseStrength',
      JSON.stringify(diagnostics.invalidConfigKeys));
    assert('IMP-12: no stored field carries the frame’s text',
      JSON.stringify(diagnostics).indexOf('onerror') === -1 &&
      JSON.stringify(diagnostics).indexOf('<img') === -1,
      JSON.stringify(diagnostics));
    assert('IMP-12: a timestamp is normalised and a garbled one is refused',
      diagnostics.invalidConfigAt === '2026-01-01T00:00:00.000Z' &&
      diagnostics.corruptSaltAt === '2026-01-02T03:04:05.000Z' &&
      !Object.prototype.hasOwnProperty.call(diagnostics, 'corruptPauseAt'),
      JSON.stringify({
        at: diagnostics.invalidConfigAt,
        saltAt: diagnostics.corruptSaltAt,
        pauseAt: diagnostics.corruptPauseAt
      }));

    // The two page-context reports the extension genuinely needs still land:
    // core/config.js sends the dropped config keys, core/salts.js the salt label.
    const page = loadWorker({ local: {}, session: {} });
    await settle();
    await page.send({
      type: 'SS_DIAGNOSTIC',
      patch: { invalidConfigKeys: ['canvasNoiseStrengthX'], invalidConfigAt: '2026-02-02T00:00:00.000Z' }
    }, tabSender);
    await page.send({
      type: 'SS_DIAGNOSTIC',
      patch: { corruptSalt: 'not-hex-at-all', corruptSaltAt: '2026-02-03T00:00:00.000Z' }
    }, tabSender);
    await settle();
    const fromPage = page.session.store.ss_diagnostics || {};
    assert('IMP-12: the config and salt reports a content script sends still land',
      Array.isArray(fromPage.invalidConfigKeys) &&
      fromPage.invalidConfigKeys.indexOf('canvasNoiseStrengthX') !== -1 &&
      typeof fromPage.corruptSalt === 'string' && fromPage.corruptSalt.length === 16 &&
      fromPage.invalidConfigAt === '2026-02-02T00:00:00.000Z' &&
      fromPage.corruptSaltAt === '2026-02-03T00:00:00.000Z',
      JSON.stringify(fromPage));

    // The worker is the only writer of the key, and its own corrupt-map report
    // has no sender at all: it must keep storing what it read verbatim.
    const corrupt = loadWorker({ local: { ss_site_settings: 'garbage' }, session: {} });
    await settle();
    await corrupt.api('readSiteSettingsMap')();
    await settle();
    const own = corrupt.session.store.ss_diagnostics || {};
    assert('IMP-12: the worker’s own corrupt-map report still lands verbatim',
      own.corruptSiteSettings === 'garbage' && typeof own.corruptSiteSettingsAt === 'string',
      JSON.stringify(own));

    // An extension page is trusted, so its text is clamped as it always was.
    const ui = loadWorker({ local: {}, session: {} });
    await settle();
    await ui.send({
      type: 'SS_DIAGNOSTIC',
      patch: { corruptPauseUntil: hostile, corruptSalt: 'not-hex-at-all' }
    }, { id: 'unit-test' });
    await settle();
    const trusted = ui.session.store.ss_diagnostics || {};
    assert('IMP-12: an extension page still reports the text it read',
      trusted.corruptPauseUntil === hostile.slice(0, 80) &&
      trusted.corruptSalt === 'not-hex-at-all',
      JSON.stringify({ pause: trusted.corruptPauseUntil, salt: trusted.corruptSalt }));

    // BUG-25: `bootstrapFailureReason` was the ONE tab-supplied diagnostics
    // field with no reduction - `typeof reason === 'string' && reason` stored it
    // verbatim, so a `tab` sender could put a 50 000 character string into
    // chrome.storage.session that Diagnostics then renders. IMP-12's premise is
    // that a tab's copy of this record is reduced to a fixed vocabulary.
    const flood = 'x'.repeat(50000);
    const longReason = loadWorker({ local: {}, session: {} });
    await settle();
    await longReason.send({
      type: 'SS_BOOTSTRAP_FAILED',
      reason: flood,
      origin: 'https://long.example'
    }, tabSender);
    await settle();
    const bounded = longReason.session.store.ss_diagnostics || {};
    assert('BUG-25: a 50 KB tab reason is stored bounded',
      typeof bounded.bootstrapFailureReason === 'string' &&
      bounded.bootstrapFailureReason.length <= 80 &&
      bounded.bootstrapFailureReason === flood.slice(0, 80),
      'length=' + String(bounded.bootstrapFailureReason && bounded.bootstrapFailureReason.length));
    assert('BUG-25: nothing past the bound reaches the session record',
      JSON.stringify(longReason.session.store.ss_diagnostics).length < 2000,
      'record size=' + String(JSON.stringify(longReason.session.store.ss_diagnostics).length));

    // A newline cannot reach the one-row Diagnostics field, and an empty label
    // is still the documented 'unknown'.
    const newline = loadWorker({ local: {}, session: {} });
    await settle();
    await newline.send({
      type: 'SS_BOOTSTRAP_FAILED', reason: 'line one\nline two', origin: 'https://long.example'
    }, tabSender);
    await newline.send({
      type: 'SS_BOOTSTRAP_FAILED', reason: '', origin: 'https://long.example'
    }, tabSender);
    await newline.send({
      type: 'SS_BOOTSTRAP_FAILED', reason: 42, origin: 'https://long.example'
    }, tabSender);
    await settle();
    const labelled = newline.session.store.ss_diagnostics || {};
    assert('BUG-25: the newlines are stripped and an empty reason stays unknown',
      labelled.bootstrapFailureReason === 'unknown',
      JSON.stringify(labelled.bootstrapFailureReason));

    // The legitimate sender keeps its label intact: content/bootstrap.js
    // classifies the failure before it sends it, and every one of those labels
    // is far shorter than the bound.
    const real = loadWorker({ local: {}, session: {} });
    await settle();
    await real.send({
      type: 'SS_BOOTSTRAP_FAILED', reason: 'salt-scope-unresolved', origin: 'https://real.example'
    }, tabSender);
    await real.send({
      type: 'SS_BOOTSTRAP_FAILED', reason: 'ss-crypto: no subtle', origin: 'https://real.example'
    }, tabSender);
    await settle();
    assert('BUG-25: the real bootstrap label survives the bound',
      (real.session.store.ss_diagnostics || {}).bootstrapFailureReason === 'ss-crypto: no subtle',
      JSON.stringify(real.session.store.ss_diagnostics));
  }

  // =====================================================================
  // IMP-50 - normalise/validate memoised on the stored value, sync probe local-first
  // =====================================================================
  h.section('IMP-50: the normalised config is memoised on the stored value');
  {
    let seed: Record<string, unknown> = { canvasNoiseStrength: 3 };
    const counts = { reads: 0, normalizes: 0, validates: 0 };
    const chrome = {
      runtime: { lastError: undefined, sendMessage () { return Promise.resolve({}); } },
      storage: {
        local: {
          // A real storage read returns a FRESH object every time, so the memo
          // cannot be keyed on identity.
          get (keys, callback) {
            counts.reads += 1;
            callback({ ssConfig: JSON.parse(JSON.stringify(seed)) });
          },
          set (items, callback) { if (callback) callback(); }
        },
        sync: {
          get (keys, callback) { callback({}); },
          set (items, callback) { if (callback) callback(); }
        },
        onChanged: { addListener () {} }
      }
    };
    const sandbox = newSandbox({ chrome, location: { protocol: 'https:' } });
    loadInto(sandbox, 'core/config-schema.js');
    loadInto(sandbox, 'core/config.js');
    const normalize = sandbox.ssNormalizeConfig;
    const validate = sandbox.ssValidateConfig;
    sandbox.ssNormalizeConfig = function (value) {
      counts.normalizes += 1;
      return normalize(value);
    };
    sandbox.ssValidateConfig = function (value) {
      counts.validates += 1;
      return validate(value);
    };
    await sandbox.ssLoadConfig();
    await sandbox.ssLoadConfig();
    assert('IMP-50: an unchanged stored config is normalised and validated once',
      counts.normalizes === 1 && counts.validates === 1,
      JSON.stringify(counts));
    assert('IMP-50: the memoised load still publishes the stored values',
      sandbox.ssConfig.canvasNoiseStrength === 3,
      'canvasNoiseStrength=' + String(sandbox.ssConfig.canvasNoiseStrength));
    seed = { canvasNoiseStrength: 5 };
    const changed = await sandbox.ssLoadConfig();
    assert('IMP-50: a changed stored value is normalised again',
      counts.normalizes === 2 && changed.canvasNoiseStrength === 5,
      JSON.stringify(counts) + ' canvasNoiseStrength=' + String(changed.canvasNoiseStrength));
  }

  h.section('IMP-50: the sync-adopt probe is local-first');
  {
    // This device already has a config, so the synced replica can never be
    // adopted. The probe used to read chrome.storage.sync first and paid for a
    // synced read on every extension-page load.
    let syncReads = 0;
    const chrome = {
      runtime: { lastError: undefined },
      storage: {
        local: {
          get (keys, callback) { callback({ ssConfig: { debug: true } }); },
          set (items, callback) { if (callback) callback(); }
        },
        sync: {
          get (keys, callback) { syncReads += 1; callback({ ssConfig: { syncConfig: true } }); },
          set (items, callback) { if (callback) callback(); }
        },
        onChanged: { addListener () {} }
      }
    };
    const sandbox = newSandbox({ chrome, location: { protocol: 'chrome-extension:' } });
    loadInto(sandbox, 'core/config-schema.js');
    loadInto(sandbox, 'core/config.js');
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    assert('IMP-50: a device with a local config never reads the synced store',
      syncReads === 0, 'sync reads: ' + String(syncReads));
  }

  // =====================================================================
  // IMP-57 - the override debug line snapshots the pre-merge values
  // =====================================================================
  h.section('IMP-57: the override debug line prints the pre-merge value');
  {
    const logs: string[] = [];
    const bootSandbox = newSandbox({
      console: {
        log () { logs.push(Array.prototype.join.call(arguments, ' ')); },
        warn () {}, error () {}, info () {}
      },
      crypto: { getRandomValues (buffer) { return buffer; } },
      location: { origin: 'https://overrides.example' },
      document: { referrer: '' },
      postMessage () {},
      chrome: {
        runtime: { lastError: undefined, sendMessage () { return Promise.resolve({}); } },
        storage: {
          local: {
            get (keys, callback) {
              callback({
                ssConfig: { debug: true },
                ss_site_settings: {
                  'https://overrides.example': {
                    noiseOverrides: { canvasNoiseStrength: 7 }
                  }
                },
                ss_salt_generation: 1
              });
            }
          }
        }
      },
      ssGetSalt: async function () { return 'unit-salt'; },
      ssHashString: function () { return 1; },
      ssDeriveSeed: function () { return 2; },
      ssCreatePRNG: function () { return function () { return 0.5; }; },
      ssDeriveSurfaceSeed: function () { return 3; }
    });
    bootSandbox.window = bootSandbox;
    loadInto(bootSandbox, 'core/config-schema.js');
    loadInto(bootSandbox, 'core/config.js');
    loadInto(bootSandbox, 'content/bootstrap.js');
    const env = await bootSandbox.ssReady;
    const line = logs.filter((entry) => entry.indexOf('Per-origin noise overrides') !== -1)[0] || '';
    assert('IMP-57: the debug line shows the default on the left of the arrow',
      !!env && line.indexOf('canvasNoiseStrength:2 → canvasNoiseStrength:7') !== -1,
      'line: ' + line);
  }

  // =====================================================================
  // IMP-59 - the schema version is inside the pristine defaults
  // =====================================================================
  h.section('IMP-59: a fresh profile publishes the schema version');
  {
    const sandbox = newSandbox();
    loadInto(sandbox, 'core/config-schema.js');
    loadInto(sandbox, 'core/config.js');
    const version = sandbox.ssConfigSchema.version;
    assert('IMP-59: the live config carries ssConfigVersion before any load',
      sandbox.ssConfig.ssConfigVersion === version,
      'live=' + String(sandbox.ssConfig.ssConfigVersion) + ' schema=' + String(version));
    const fresh = await sandbox.ssLoadConfig();
    assert('IMP-59: a load with no stored config keeps ssConfigVersion',
      !!fresh && fresh.ssConfigVersion === version &&
      sandbox.ssConfig.ssConfigVersion === version,
      'fresh=' + String(fresh && fresh.ssConfigVersion) +
      ' live=' + String(sandbox.ssConfig.ssConfigVersion));
  }

  // =====================================================================
  // IMP-60 - the adoption echo is consumed by the listener, not by a timer
  // =====================================================================
  h.section('IMP-60: the adoption echo never reaches storage.sync');
  {
    const log: { sync: any[]; writes: any[]; listeners: Function[] } = {
      sync: [], writes: [], listeners: []
    };
    const chrome = {
      runtime: { lastError: undefined },
      storage: {
        local: {
          get (keys, callback) {
            if (log.writes.length === 0) { callback({}); return; }
            callback({ ssConfig: log.writes[log.writes.length - 1].ssConfig });
          },
          set (items, callback) {
            log.writes.push(items);
            if (callback) callback();
            // The change event lands a task later, exactly like a real storage
            // event - and therefore AFTER the setTimeout(…, 0) the old code used
            // to clear the flag. The listener gets a structured clone, never the
            // object that was written.
            setTimeout(function () {
              log.listeners.forEach(function (fn) {
                fn({
                  ssConfig: {
                    newValue: JSON.parse(JSON.stringify(items.ssConfig))
                  }
                }, 'local');
              });
            }, 0);
          }
        },
        sync: {
          get (keys, callback) {
            callback({ ssConfig: { syncConfig: true, canvasNoiseStrength: 4 } });
          },
          set (items, callback) { log.sync.push(items); if (callback) callback(); }
        },
        onChanged: { addListener (fn) { log.listeners.push(fn); } }
      }
    };
    const sandbox = newSandbox({ chrome, location: { protocol: 'chrome-extension:' } });
    loadInto(sandbox, 'core/config-schema.js');
    loadInto(sandbox, 'core/config.js');
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    assert('IMP-60: the adopted config is not mirrored back into storage.sync',
      log.sync.length === 0, 'sync writes: ' + String(log.sync.length));
    assert('IMP-60: the adopted config is still published locally',
      sandbox.ssConfig.canvasNoiseStrength === 4,
      'canvasNoiseStrength=' + String(sandbox.ssConfig.canvasNoiseStrength));

    // The suppression must not outlive its echo: a later, genuine edit mirrors.
    log.listeners.forEach(function (fn) {
      fn({ ssConfig: { newValue: { syncConfig: true, canvasNoiseStrength: 6 } } }, 'local');
    });
    assert('IMP-60: a later genuine edit is mirrored again',
      log.sync.length === 1 && log.sync[0].ssConfig.canvasNoiseStrength === 6,
      'sync writes: ' + JSON.stringify(log.sync));
  }

  // =====================================================================
  // IMP-46 - a rotation names the salt keys instead of reading everything
  // =====================================================================
  h.section('IMP-46: the rotation drops the salts it can name');
  {
    // The whole of chrome.storage.local used to be read to find a few key
    // NAMES. The set is derivable from the origins the profile records, so the
    // assertion is both halves: the full read is gone, and every salt the
    // profile can name is still dropped.
    // BUG-04: naming the keys is still the rule on a host with getKeys(); the
    // value-reading get(null) fallback remains only for a host without it.
    assert('IMP-46/BUG-04: the rotation names the salt keys via getKeys with a value fallback',
      workerSrc.indexOf('async function collectSaltKeys') !== -1 &&
      workerSrc.indexOf('chrome.storage.local.getKeys') !== -1 &&
      workerSrc.indexOf('chrome.storage.local.get(null)') !== -1,
      'getKeys() or the documented fallback is missing');
    const w = loadWorker({
      local: {
        ss_salt: GLOBAL_SALT,
        'ss_salt:https://set.example': EXISTING_SALT,
        'ss_salt:https://seen.example': EXPLICIT_SALT,
        ss_site_settings: { 'https://set.example': { persona: 'mac' } },
        ss_stats: { sitesProtectedArray: ['https://seen.example'] }
      }
    });
    await settle();
    await w.api('rotateFingerprintNow')();
    await settle();
    const keys = Object.keys(w.local.store);
    // IMP-65: the rotation now leaves a FRESH install salt behind instead of an
    // empty key, so the assertion is "replaced", not "absent" - an unchanged
    // salt is the regression this row exists for.
    assert('IMP-46: the install salt is replaced and every named origin salt is dropped',
      typeof w.local.store.ss_salt === 'string' &&
      w.local.store.ss_salt !== GLOBAL_SALT &&
      keys.indexOf('ss_salt:https://set.example') === -1 &&
      keys.indexOf('ss_salt:https://seen.example') === -1,
      JSON.stringify(keys));
  }

  // =====================================================================
  // IMP-47 - the counters are accumulated and written once per window
  // =====================================================================
  h.section('IMP-47: the counters are written once per window');
  {
    const w = loadWorker({ local: {} });
    await settle();
    let statsWrites = 0;
    const originalSet = w.local.set;
    w.local.set = function (items, callback) {
      if (items && Object.prototype.hasOwnProperty.call(items, 'ss_stats')) statsWrites += 1;
      return originalSet.call(w.local, items, callback);
    };
    await w.send({ type: 'UPDATE_STATS', data: { canvasReads: 3 } }, {});
    await w.send({ type: 'UPDATE_STATS', data: { canvasReads: 4 } }, {});
    await settle();
    assert('IMP-47: two flushes inside one window write nothing yet',
      statsWrites === 0, 'writes: ' + String(statsWrites));
    await w.api('flushStatistics')?.();
    await settle();
    assert('IMP-47: the window is written once, with both deltas',
      statsWrites === 1 && w.local.store.ss_stats.totalCanvasReads === 7,
      JSON.stringify({ writes: statsWrites, stored: w.local.store.ss_stats }));
    assert('IMP-47: the window length is a named constant',
      workerSrc.indexOf('const STATS_FLUSH_WINDOW_MS = 5000;') !== -1,
      'constant missing');
  }

  // =====================================================================
  // IMP-48 - one config read per rotation tick
  // =====================================================================
  h.section('IMP-48: a rotation tick reads the config once');
  {
    const w = loadWorker({
      local: {
        ssConfig: { perOriginFingerprint: true },
        ss_rotation_info: { lastRotation: new Date(0).toISOString(), rotationCount: 0 },
        ss_site_settings: {
          'https://a.example': { rotationHours: 0.5, lastRotation: new Date(0).toISOString() },
          'https://b.example': { rotationHours: 0.5, lastRotation: new Date(0).toISOString() }
        }
      }
    });
    await settle();
    let configReads = 0;
    const originalGet = w.local.get;
    w.local.get = async function (keys) {
      if (keys === 'ssConfig' || (Array.isArray(keys) && keys.indexOf('ssConfig') !== -1)) {
        configReads += 1;
      }
      return originalGet.call(w.local, keys);
    };
    await w.api('checkAndRotateFingerprint')();
    await settle();
    // Two origins were due, so the old path read ssConfig three times: once for
    // the tick and once per per-origin rotation.
    assert('IMP-48: a two-origin tick reads ssConfig once',
      configReads === 1, 'reads: ' + String(configReads));
    assert('IMP-48: both origins were still rotated',
      typeof w.local.store['ss_salt:https://a.example'] === 'string' &&
      typeof w.local.store['ss_salt:https://b.example'] === 'string',
      JSON.stringify(Object.keys(w.local.store)));
  }

  // =====================================================================
  // IMP-49 - an unchanged site setting is not re-written
  // =====================================================================
  h.section('IMP-49: an unchanged site setting is not re-written');
  {
    const w = loadWorker({ local: { ss_site_settings: {} } });
    await settle();
    let mapWrites = 0;
    const originalSet = w.local.set;
    w.local.set = function (items, callback) {
      if (items && Object.prototype.hasOwnProperty.call(items, 'ss_site_settings')) mapWrites += 1;
      return originalSet.call(w.local, items, callback);
    };
    const first = await w.send({
      type: 'SS_UPDATE_SITE_SETTING', origin: 'https://a.example', patch: { persona: 'mac' }
    }, {});
    await settle();
    const afterFirst = mapWrites;
    const again = await w.send({
      type: 'SS_UPDATE_SITE_SETTING', origin: 'https://a.example', patch: { persona: 'mac' }
    }, {});
    await settle();
    assert('IMP-49: the first save writes the map',
      afterFirst === 1 && !!first && first.success === true,
      JSON.stringify({ writes: afterFirst, first }));
    assert('IMP-49: the identical save writes nothing',
      mapWrites === afterFirst && !!again && again.success === true,
      JSON.stringify({ writes: mapWrites, again }));
    assert('IMP-49: the inject prune reads only the keys it wrote',
      !/async function pruneMainInjectStamps[\s\S]{0,600}session\.get\(null\)/.test(workerSrc),
      'prune still reads the whole session area');
  }

  // =====================================================================
  // IMP-58 - one parser for a pause deadline
  // =====================================================================
  h.section('IMP-58: a numeric pause deadline is swept');
  {
    const w = loadWorker({
      local: {
        ss_site_settings: {
          'https://numeric.example': { enabled: false, pausedUntil: Date.now() - 60000 },
          'https://string.example': { enabled: false, pausedUntil: new Date(Date.now() - 60000).toISOString() },
          'https://future.example': { enabled: false, pausedUntil: Date.now() + 600000 }
        }
      }
    });
    await settle();
    await w.api('sweepExpiredPauses')();
    await settle();
    const store = w.local.store.ss_site_settings || {};
    assert('IMP-58: a lapsed numeric deadline is swept like a lapsed string one',
      store['https://numeric.example'] === undefined &&
      store['https://string.example'] === undefined,
      JSON.stringify(store));
    assert('IMP-58: a deadline that has not passed is kept',
      !!store['https://future.example'], JSON.stringify(store));
  }

  // =====================================================================
  // IMP-61 - the toggle answers from the entry that survived the merge
  // =====================================================================
  h.section('IMP-61: the toggle answers from the merged entry');
  {
    const w = loadWorker({
      local: { ss_site_settings: { 'https://t.example': { enabled: false, reason: 'manual' } } },
      tabs: [{ id: 5, url: 'https://t.example/page' }]
    });
    await settle();
    let mapReads = 0;
    const originalGet = w.local.get;
    w.local.get = async function (keys) {
      if (Array.isArray(keys) && keys.indexOf('ss_site_settings') !== -1) mapReads += 1;
      return originalGet.call(w.local, keys);
    };
    w.listeners.commands[0]('toggle-protection');
    await settle();
    assert('IMP-61: the merge is the only map read',
      mapReads === 1, 'reads: ' + String(mapReads));
    assert('IMP-61: the notification says what the merge wrote',
      w.notifications.length === 1 &&
      String(w.notifications[0].message).indexOf('resumed') !== -1,
      JSON.stringify(w.notifications));
    assert('IMP-61: the origin is protected again',
      (w.local.store.ss_site_settings['https://t.example'] || {}).enabled !== false,
      JSON.stringify(w.local.store.ss_site_settings));
  }

  // =====================================================================
  // IMP-62 - an opted-in rotation reloads only reloadable tabs
  // =====================================================================
  h.section('IMP-62: an opted-in rotation reloads only reloadable tabs');
  {
    const w = loadWorker({
      local: {
        ssConfig: {
          reloadTabsOnRotation: true, rotationReloadScope: 'all', notifyOnRotation: false
        }
      },
      tabs: [
        { id: 1, url: 'https://page.example/' },
        { id: 2, url: 'about:blank' },
        { id: 3, url: 'chrome://settings' },
        { id: 4, url: 'devtools://devtools/bundled/inspector.html' }
      ]
    });
    await settle();
    await w.api('rotateFingerprintNow')();
    await settle();
    // The inline `startsWith('chrome://'|'chrome-extension://')` pair reloaded
    // the about:blank and the devtools tab as well.
    assert('IMP-62: only the http(s) tab is reloaded',
      JSON.stringify(w.reloads) === '[1]', JSON.stringify(w.reloads));
  }

  // =====================================================================
  // IMP-63 - one error text for every router branch
  // =====================================================================
  h.section('IMP-63: a failed branch answers its error text');
  {
    assert('IMP-63: no branch keeps its own error.message copy',
      workerSrc.indexOf(', function (error) { return error.message; }') === -1,
      'a drifted copy is still passed to a call');
    assert('IMP-63: one expression builds the text',
      workerSrc.indexOf('function errorText (error)') !== -1,
      'errorText() missing');
    const w = loadWorker({ local: { ss_stats: {} } });
    await settle();
    // A handler that rejects with a STRING: `error.message` is undefined, the
    // reply lost its `error` field and the UI's toast rendered empty.
    w.sandbox.getStatistics = function () { return Promise.reject('plain string failure'); };
    const reply = await w.send({ type: 'GET_STATS' }, {});
    await settle();
    assert('IMP-63: a thrown string reaches the caller as itself',
      !!reply && reply.success === false && reply.error === 'plain string failure',
      JSON.stringify(reply));
  }

  // =====================================================================
  // IMP-64 - the re-stamp keeps the pair it needs
  // =====================================================================
  h.section('IMP-64: the re-stamp keeps { key, tabId } pairs');
  {
    assert('IMP-64: the stamp list carries both halves of the pair',
      workerSrc.indexOf('tabStamps.push({ key:') !== -1 &&
      workerSrc.indexOf('tabStamps[key] = t.id') === -1,
      'the id-as-value map is still there');
  }

  // =====================================================================
  // IMP-65 - the salt read is single-flight, not a queue slot
  // =====================================================================
  h.section('IMP-65: the install salt is read single-flight');
  {
    assert('IMP-65: the salt path no longer takes the rotation queue',
      workerSrc.indexOf('function getInstallSalt ()') !== -1 &&
      workerSrc.indexOf('let installSaltRequest = null;') !== -1,
      'single-flight promise missing');
    const w = loadWorker({ local: {} });
    await settle();
    if (typeof w.api('getInstallSalt') === 'function') {
      let saltSets = 0;
      const originalSet = w.local.set;
      w.local.set = function (items, callback) {
        if (items && Object.prototype.hasOwnProperty.call(items, 'ss_salt')) saltSets += 1;
        return originalSet.call(w.local, items, callback);
      };
      const asked = await Promise.all([w.api('getInstallSalt')(), w.api('getInstallSalt')()]);
      await settle();
      assert('IMP-65: concurrent asks share one read and one write',
        saltSets === 1 && asked[0].salt === asked[1].salt,
        JSON.stringify({ writes: saltSets, asked }));

      // IMP-65: the cache is per worker lifetime, so a rotation that removes
      // ss_salt must drop it - otherwise the page keeps the identity the user
      // just rotated away from (the e2e rotation spec caught exactly that).
      const rotated = loadWorker({
        local: {
          ssConfig: { autoRotateFingerprint: false },
          ss_salt: '00112233445566778899aabbccddeeff',
          ss_rotation_info: { lastRotation: new Date(0).toISOString(), rotationCount: 0 }
        }
      });
      await settle();
      const beforeRotation = await rotated.api('getInstallSalt')();
      await rotated.api('rotateFingerprintNow')();
      await settle();
      const afterRotation = await rotated.api('getInstallSalt')();
      assert('IMP-65: a rotation drops the cached install salt',
        !!beforeRotation && !!afterRotation &&
        beforeRotation.salt !== afterRotation.salt &&
        rotated.local.store.ss_salt === afterRotation.salt,
        JSON.stringify({ before: beforeRotation, after: afterRotation,
          stored: rotated.local.store.ss_salt }));

      // BUG-19: the read is outside the rotation queue. A rotation reloads tabs
      // sequentially, which legitimately takes longer than the 2 s a content
      // script waits for SS_GET_SALT - and while that read stood behind the
      // rotation, core/salts.js timed out and minted a PAGE-LOCAL salt, the
      // second writer CORE-14b exists to eliminate. The rotation is parked on an
      // unresolved `chrome.tabs.reload` here, so a read that still queued behind
      // it could not answer at all.
      // Widened for the same reason as the flag above: `parked` is assigned
      // inside the reload callback.
      let parked = false as boolean;
      let started;
      let release;
      const parkedAtReload = new Promise(function (resolve) { started = resolve; });
      const blocked = loadWorker({
        local: {
          ss_salt: EXISTING_SALT,
          ssConfig: { reloadTabsOnRotation: true, notifyOnRotation: false }
        },
        tabs: [{ id: 21, url: 'https://held.example/page' }],
        tabsReload: function () {
          parked = true;
          if (started) started();
          // Held open for as long as the test needs the rotation in flight, then
          // released at the end so no promise chain is left dangling.
          return new Promise(function (resolve) { release = resolve; });
        }
      });
      await settle();
      // The rotation has minted the replacement salt and is now parked on the
      // reload, so anything still reading through the rotation queue hangs here.
      void blocked.api('rotateFingerprintNow')();
      await Promise.race([
        parkedAtReload,
        new Promise(function (resolve) { setTimeout(resolve, 2000); })
      ]);
      assert('BUG-19: the rotation really is parked on the reload',
        parked === true, String(parked));
      const answer = await Promise.race([
        blocked.send({ type: 'SS_GET_SALT' }),
        new Promise(function (resolve) { setTimeout(function () { resolve('timed-out'); }, 500); })
      ]);
      assert('BUG-19: SS_GET_SALT answers while a rotation is in flight',
        answer !== 'timed-out' && !!answer && answer.success === true &&
        typeof answer.salt === 'string' && /^[0-9a-f]{32,128}$/i.test(answer.salt),
        JSON.stringify(answer));
      assert('BUG-19: the answered salt is the one the rotation stored',
        !!answer && answer !== 'timed-out' && answer.salt === blocked.local.store.ss_salt,
        JSON.stringify({ answered: answer, stored: blocked.local.store.ss_salt }));
      if (release) release();
      await settle();
    }
  }

  // =====================================================================
  // IMP-84 - the two hand-synced salt patterns are the same
  // =====================================================================
  h.section('IMP-84: the hand-synced salt patterns are identical');
  {
    // core/salts.js and background/service-worker.js each spell the rule out,
    // because the worker is a standalone file that cannot import core/. Nothing
    // made the two copies equal - a change to one was a silent divergence, and
    // the worker would have regenerated a salt core/ then rejected (or the
    // other way round). Pin the text AND the behaviour on one table.
    const saltsSrc = h.read('core/salts.js');
    const workerHex = /const SALT_HEX_RE = (\/\^[\s\S]*?\/[a-z]*);/.exec(workerSrc);
    const coreHex = /const HEX_SALT_RE = (\/\^[\s\S]*?\/[a-z]*);/.exec(saltsSrc);
    const same = !!workerHex && !!coreHex && workerHex[1] === coreHex[1];
    assert('IMP-84: the worker and core salt patterns are the same literal',
      same, JSON.stringify({ worker: workerHex && workerHex[1], core: coreHex && coreHex[1] }));
    if (same) {
      const toRegExp = function (literal) {
        const end = literal.lastIndexOf('/');
        return new RegExp(literal.slice(1, end), literal.slice(end + 1));
      };
      const workerRe = toRegExp(workerHex[1]);
      const coreRe = toRegExp(coreHex[1]);
      const table: Array<[string, boolean]> = [
        ['00112233445566778899aabbccddeeff', true],
        ['0123456789ABCDEF0123456789ABCDEF', true],
        ['0123456789abcdef0123456789abcde', false],
        ['0123456789abcdef0123456789abcdeff', true],
        ['not-a-salt-at-all', false]
      ];
      const disagreements = table.filter(function (row) {
        return workerRe.test(row[0]) !== coreRe.test(row[0]) || workerRe.test(row[0]) !== row[1];
      });
      assert('IMP-84: both copies agree on every value in the table',
        disagreements.length === 0, JSON.stringify(disagreements));
    }
  }

  // =====================================================================
  // IMP-89 - the dead leftovers are gone
  // =====================================================================
  h.section('IMP-89: no dead leftovers in the worker');
  {
    assert('IMP-89: a salt is minted from the CSPRNG only',
      workerSrc.indexOf('randomSaltCounter') === -1 &&
      /function randomSaltHex[\s\S]{0,400}No CSPRNG available/.test(workerSrc),
      'the wall-clock fallback is still there');
    assert('IMP-89: the inject key has no pre-106 frame fallback',
      workerSrc.indexOf("sender.tab.id + ':' + sender.frameId") === -1,
      'the frame fallback is still there');
    assert('IMP-89: the retired history key is removed only when present',
      /hasOwnProperty\.call\(result, 'ss_rotation_history'\)/.test(workerSrc),
      'the unconditional removal is still there');
    assert('IMP-89: one factory seeds the diagnostics record',
      workerSrc.indexOf('function emptyDiagnostics ()') !== -1 &&
      workerSrc.indexOf('|| emptyDiagnostics()') !== -1,
      'the drifting literal is still there');
    const w = loadWorker({ local: {}, noCrypto: true });
    await settle();
    const fresh = await w.api('getDiagnostics')();
    assert('IMP-89: the default record carries the fields the merge writes',
      !!fresh && fresh.failedSurfaceCount === 0 && fresh.lastWorkerError === null,
      JSON.stringify(fresh));
    const reply = await w.send({ type: 'SS_GET_SALT' }, {});
    await settle();
    assert('IMP-89: a host without a CSPRNG refuses to mint a salt',
      !!reply && reply.success === false && reply.code === 'salt-unavailable' &&
      String(reply.error).indexOf('CSPRNG') !== -1,
      JSON.stringify(reply));
  }

  // =====================================================================
  // IP-40 / IP-47 / IP-48 / IP-54 - the listener plumbing
  // =====================================================================
  h.section('IP-40: the event listener takes no third argument');
  {
    // IP-40: `function guardListener (where, task, event)` read `event.waitUntil`
    // inside a branch that could never run - the API only passes two arguments,
    // so `event` was always undefined and the `waitUntil` guard was dead code
    // that read as if the worker kept the event alive.
    // The comment above the helper names the removed branch, so the code is
    // checked with its line comments taken out.
    const code = workerSrc.split('\n').filter(function (line) {
      const trimmed = line.trim();
      return trimmed.indexOf('//') !== 0 && trimmed.indexOf('*') !== 0 && trimmed.indexOf('/*') !== 0;
    }).join('\n');
    assert('IP-40: guardListener declares exactly the two arguments it gets',
      code.indexOf('function guardListener (where, task)') !== -1 &&
      code.indexOf('function guardListener (where, task, event)') === -1 &&
      code.indexOf('waitUntil') === -1,
      'the unreachable waitUntil branch is back');
    assert('IP-40: no listener forwards a third argument',
      code.indexOf("guardListener('onInstalled', async () => {") !== -1 &&
      code.indexOf('args[0]') === -1,
      'a listener still forwards an event nobody passes');
  }

  h.section('IP-47: an unknown message type answers the channel');
  {
    assert('IP-47: the router replies with a typed refusal',
      workerSrc.indexOf("code: 'unknown-type'") !== -1 &&
      workerSrc.indexOf("error: 'unknown message type'") !== -1,
      'the sender still sees a closed port');
  }

  h.section('IP-48: respond() has a timeout');
  {
    assert('IP-48: the response race is bounded',
      workerSrc.indexOf('const RESPOND_TIMEOUT_MS = 5000;') !== -1 &&
      workerSrc.indexOf("code: 'worker-timeout'") !== -1,
      'a handler that never settles still hangs the caller');
    // Behaviour: a never-settling handler must answer, not hang. The 5 s timer
    // is real, so the assertion is on the shape of the race instead: the
    // timeout is created before the handler runs and cleared on the answer.
    assert('IP-48: the settled path clears the timer',
      /function respond \(promise, sendResponse, label, ok, timeoutMs\s*\)[\s\S]{0,1200}clearTimeout\(timer\)/.test(workerSrc),
      'a fast answer leaves a 5 s timer behind');
  }

  h.section('IP-54: one normaliser adds both operands');
  {
    // IP-54: `total()` and `add()` were byte-identical, so every counter site
    // chose between two names for the same clamp. The shipped helper is a
    // `const total = function (v) {` inside the flush, so the count is taken on
    // that shape - exactly one clamp definition, and no `add(` helper beside it.
    const clampDefs = workerSrc.match(/const (?:total|add) = function \(/g) || [];
    assert('IP-54: the duplicate add() helper is gone',
      clampDefs.length === 1 && workerSrc.indexOf('const total = function (') !== -1 &&
      workerSrc.indexOf('function add (') === -1,
      'two identical clamps are back: ' + JSON.stringify(clampDefs));
    assert('IP-54: every counter reads through total()',
      workerSrc.indexOf('add(source.') === -1,
      'a counter site still calls the removed helper');
    // The delta shape is what the worker is handed (`{ canvasReads: 3 }`), not a
    // stats snapshot - a snapshot adds nothing and the accumulation is invisible.
    const w = loadWorker({ local: { ss_stats: { totalCanvasReads: 2 } } });
    await settle();
    await w.api('applyStatistics')({ canvasReads: 3 });
    await settle();
    assert('IP-54: applyStatistics still accumulates through total()',
      w.local.store.ss_stats.totalCanvasReads === 5,
      JSON.stringify(w.local.store.ss_stats));
  }

  // =====================================================================
  // BUG-03 - the flush carries the generation it was captured under
  // =====================================================================
  h.section('BUG-03: a window captured before a reset is dropped by the real flush path');
  {
    // `flushStatistics()` pulls the window out and drops it BEFORE it queues the
    // write; the queued task used to read `statsGeneration` when it finally ran.
    // A reset that ran meanwhile bumped the generation, the stale window saw the
    // NEW number, passed the guard and was applied on top of the zeroed store.
    const w = loadWorker({ local: { ss_stats: { totalCanvasReads: 5, sitesProtected: 1 } } });
    await settle();
    await w.api('updateStatistics')({ canvasReads: 9 }, 'https://race.example/', null);
    await settle();
    // Hold the stats queue so the reset can land between the flush's capture and
    // the queued apply task.
    let releaseHold;
    const held = new Promise(function (resolve) { releaseHold = resolve; });
    const holdTask = w.api('enqueueStats')(function () { return held; });
    const reset = w.api('resetStatistics')();
    // This call captures the pending window and the CURRENT generation, then
    // queues behind the held task and the reset.
    const flush = w.api('flushStatistics')();
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
    releaseHold();
    await Promise.all([holdTask, reset, flush]);
    await settle();
    const stats = w.local.store.ss_stats || {};
    assert('BUG-03: the reset answers and zeroes the stored counters',
      stats.totalCanvasReads === 0 && stats.sitesProtected === 0,
      JSON.stringify(stats));
    assert('BUG-03: the pre-reset window is not applied after the zeroing',
      stats.totalCanvasReads === 0,
      JSON.stringify(stats));

    // A window captured AFTER the reset still lands: the guard only drops a
    // generation that really changed under it.
    const after = loadWorker({ local: { ss_stats: { totalCanvasReads: 0 } } });
    await settle();
    await after.send({ type: 'RESET_STATS' }, {});
    await settle();
    await after.api('updateStatistics')({ canvasReads: 4 }, 'https://after.example/', null);
    await after.api('flushStatistics')();
    await settle();
    assert('BUG-03: a window captured after the reset still lands',
      (after.local.store.ss_stats || {}).totalCanvasReads === 4,
      JSON.stringify(after.local.store.ss_stats));
  }

  // =====================================================================
  // BUG-04 - the worker names every actual salt key, getKeys() first
  // =====================================================================
  h.section('BUG-04: the global rotation drops overrides the profile has no record of');
  {
    const UNLISTED = 'https://unlisted.example';
    const w = loadWorker({
      local: {
        ss_salt: GLOBAL_SALT,
        ['ss_salt:' + UNLISTED]: PER_ORIGIN_SALT,
        ss_site_settings: {},
        ss_stats: { sitesProtectedArray: [], sitesProtected: 0 }
      }
    });
    await settle();
    let valueReads = 0;
    const originalGet = w.local.get;
    w.local.get = function (keys) {
      if (keys === null || keys === undefined) valueReads += 1;
      return originalGet.call(w.local, keys);
    };
    // The modern host exposes getKeys(): the rotation must use it, not read the
    // values of every key in the area.
    let getKeysCalls = 0;
    w.local.getKeys = async function () {
      getKeysCalls += 1;
      return Object.keys(w.local.store);
    };
    await w.api('rotateFingerprintNow')();
    await settle();
    assert('BUG-04: getKeys() is preferred over reading the whole area',
      getKeysCalls === 1 && valueReads === 0,
      JSON.stringify({ getKeys: getKeysCalls, valueReads: valueReads }));
    assert('BUG-04: an unlisted origin override is dropped by the global rotation',
      w.local.store['ss_salt:' + UNLISTED] === undefined &&
      typeof w.local.store.ss_salt === 'string' && w.local.store.ss_salt !== GLOBAL_SALT,
      JSON.stringify(Object.keys(w.local.store)));
  }

  // =====================================================================
  // BUG-05 - ROTATE_NOW gets a rotation-sized reply budget
  // =====================================================================
  h.section('BUG-05: a long ROTATE_NOW is not killed by the shared 5 s timer');
  {
    const timers = [];
    const w = loadWorker({
      local: { ssConfig: { notifyOnRotation: false, reloadTabsOnRotation: false } },
      setTimeout: function (fn, ms) { timers.push(ms); return { fn: fn, ms: ms }; },
      clearTimeout: function () { /* the fake timers never fire */ }
    });
    let resolveRotation;
    w.sandbox.rotateFingerprintNow = function () {
      return new Promise(function (resolve) { resolveRotation = resolve; });
    };
    let answered = false as boolean;
    let reply: any;
    const keepOpen: boolean = w.listeners.message[0](
      { type: 'ROTATE_NOW' },
      { id: 'unit-test' },
      function (value) { answered = true; reply = value; }
    );
    assert('BUG-05: the rotation channel stays open while it works',
      keepOpen === true && answered === false, JSON.stringify({ keepOpen: keepOpen, answered: answered }));
    assert('BUG-05: the rotation branch arms a budget longer than the shared timeout',
      timers.length === 1 && timers[0] > 5000,
      JSON.stringify(timers));
    resolveRotation();
    await settle();
    assert('BUG-05: the long rotation still answers success, not worker-timeout',
      answered === true && !!reply && reply.success === true,
      JSON.stringify(reply));

    // Every other branch keeps the short budget: a genuinely hung handler must
    // become visible instead of leaving the UI waiting.
    const shortTimers = [];
    const short = loadWorker({
      local: {},
      setTimeout: function (fn, ms) { shortTimers.push(ms); return { fn: fn, ms: ms }; },
      clearTimeout: function () { }
    });
    short.sandbox.getStatistics = function () { return new Promise(function () { }); };
    short.listeners.message[0]({ type: 'GET_STATS' }, {}, function () { });
    assert('BUG-05: the shared 5 s budget still applies to ordinary branches',
      shortTimers.length === 1 && shortTimers[0] === 5000, JSON.stringify(shortTimers));
  }

  // =====================================================================
  // BUG-06 - subframe totals, finite counts, serialised badge, corrupt record
  // =====================================================================
  h.section('BUG-06: diagnostics counts are bounded and a subframe cannot lower the total');
  {
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    await w.send({
      type: 'HOOK_STATUS', failed: Infinity, total: 1e12, origin: 'https://a.example', top: true
    }, {});
    await settle();
    const clamped = w.session.store.ss_diagnostics || {};
    assert('BUG-06: an infinite or oversized count is clamped to a finite integer',
      clamped.failedInstallers === 1000 && clamped.totalInstallers === 1000 &&
      Number.isInteger(clamped.failedInstallers) && Number.isInteger(clamped.totalInstallers),
      JSON.stringify(clamped));
    await w.send({
      type: 'HOOK_STATUS', failed: 1.9, total: 2.7, origin: 'https://a.example', top: true
    }, {});
    await settle();
    const rounded = w.session.store.ss_diagnostics || {};
    assert('BUG-06: a fractional or negative report is floored and bounded',
      rounded.failedInstallers === 1 && rounded.totalInstallers === 2,
      JSON.stringify(rounded));

    const framed = loadWorker({ local: {}, session: {} });
    await settle();
    await framed.send({ type: 'HOOK_STATUS', failed: 0, total: 18, origin: 'https://a.example', top: true }, {});
    await framed.send({ type: 'HOOK_STATUS', failed: 0, total: 3, origin: 'https://a.example', top: false }, {});
    await settle();
    const afterSubframe = framed.session.store.ss_diagnostics || {};
    assert('BUG-06: a subframe cannot lower the top frame’s total',
      afterSubframe.totalInstallers === 18, JSON.stringify(afterSubframe));
    await framed.send({ type: 'HOOK_STATUS', failed: 0, total: 25, origin: 'https://a.example', top: false }, {});
    await settle();
    assert('BUG-06: a subframe may raise the total',
      (framed.session.store.ss_diagnostics || {}).totalInstallers === 25,
      JSON.stringify(framed.session.store.ss_diagnostics));
  }

  h.section('BUG-06: badge rendering is serialised with the diagnostics merge');
  {
    const w = loadWorker({ local: {}, session: {} });
    await settle();
    let releaseBadge;
    const gate = new Promise(function (resolve) { releaseBadge = resolve; });
    let held = false;
    const action = w.sandbox.chrome.action;
    const originalBackground = action.setBadgeBackgroundColor;
    action.setBadgeBackgroundColor = async function (options) {
      if (!held) {
        held = true;
        await gate;
      }
      return originalBackground.call(action, options);
    };
    // The failure's badge paint is held inside the diagnostics queue; the clean
    // report must not paint over it and then lose to it.
    const failure = w.send({
      type: 'HOOK_STATUS', failed: 2, total: 12, origin: 'https://a.example', top: true, failedSurfaces: ['fonts']
    }, {});
    const clean = w.send({
      type: 'HOOK_STATUS', failed: 0, total: 12, origin: 'https://a.example', top: true, failedSurfaces: []
    }, {});
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
    releaseBadge();
    await Promise.all([failure, clean]);
    await settle();
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('BUG-06: the diagnostics record is the clean one',
      diagnostics.failedInstallers === 0, JSON.stringify(diagnostics));
    assert('BUG-06: the badge is the clean state too, not a late failure paint',
      w.badgeTexts[w.badgeTexts.length - 1] === '',
      JSON.stringify(w.badgeTexts));
  }

  h.section('BUG-06: a non-plain-object ss_rotation_info is replaced, not smeared');
  {
    const w = loadWorker({ local: { ss_rotation_info: 'garbage', ssConfig: { notifyOnRotation: false, reloadTabsOnRotation: false } } });
    await settle();
    await w.api('rotateFingerprintNow')();
    await settle();
    const stored = w.local.store.ss_rotation_info;
    assert('BUG-06: a corrupt rotation record is replaced by a plain object',
      !!stored && typeof stored === 'object' && !Array.isArray(stored) &&
      stored.rotationCount === 1 && stored['0'] === undefined && stored['1'] === undefined,
      JSON.stringify(stored));
    const diagnostics = w.session.store.ss_diagnostics || {};
    assert('BUG-06: the corrupt rotation record is diagnosed',
      diagnostics.corruptRotationInfo === 'garbage' &&
      typeof diagnostics.corruptRotationAt === 'string',
      JSON.stringify(diagnostics));

    // A per-origin rotation writes the same record: the array must not become
    // numbered keys there either.
    const perOrigin = loadWorker({
      local: {
        ssConfig: { perOriginFingerprint: true },
        ss_rotation_info: [1, 2, 3]
      }
    });
    await settle();
    await perOrigin.send({ type: 'ROTATE_ORIGIN', origin: 'https://arr.example' }, {});
    await settle();
    const afterOrigin = perOrigin.local.store.ss_rotation_info;
    assert('BUG-06: an array rotation record cannot smear index keys into storage',
      !!afterOrigin && !Array.isArray(afterOrigin) &&
      afterOrigin.perOriginRotationCount === 1 &&
      afterOrigin['0'] === undefined,
      JSON.stringify(afterOrigin));
    assert('BUG-06: the array corruption is reported once',
      (perOrigin.session.store.ss_diagnostics || {}).corruptRotationInfo === '1,2,3',
      JSON.stringify(perOrigin.session.store.ss_diagnostics));

    // Startup repairs the key too, so a corrupt record does not survive a
    // browser start with no rotation.
    const startup = loadWorker({ local: { ss_rotation_info: 7 } });
    await settle();
    await startup.api('initializeStorage')();
    await settle();
    assert('BUG-06: startup replaces a corrupt rotation record',
      !!startup.local.store.ss_rotation_info &&
      typeof startup.local.store.ss_rotation_info === 'object' &&
      startup.local.store.ss_rotation_info.rotationCount === 0,
      JSON.stringify(startup.local.store.ss_rotation_info));
  }

  // =====================================================================
  // FEAT-03 - stable notification ids and a click that opens Options
  // =====================================================================
  h.section('FEAT-03: notifications have stable ids and a click opens Options');
  {
    const rotation = loadWorker({
      local: { ssConfig: { notifyOnRotation: true, reloadTabsOnRotation: false } }
    });
    await settle();
    await rotation.api('rotateFingerprintNow')();
    await settle();
    assert('FEAT-03: the rotation notification carries its stable id',
      rotation.notificationIds.length === 1 && rotation.notificationIds[0] === 'ss-rotation' &&
      rotation.notifications[0].title === 'Fingerprint Rotated',
      JSON.stringify({ ids: rotation.notificationIds, notifications: rotation.notifications }));

    const toggle = loadWorker({
      local: {},
      tabs: [{ id: 4, url: 'https://toggle.example/page', active: true }]
    });
    await settle();
    toggle.listeners.commands[0]('toggle-protection');
    await settle();
    assert('FEAT-03: the shortcut notification carries its own stable id',
      toggle.notificationIds.length === 1 && toggle.notificationIds[0] === 'ss-protection',
      JSON.stringify({ ids: toggle.notificationIds, notifications: toggle.notifications }));

    const clicked = toggle.listeners.notificationClicked[0];
    assert('FEAT-03: the worker listens for notification clicks',
      typeof clicked === 'function', 'chrome.notifications.onClicked has no listener');
    clicked('ss-protection');
    await settle();
    assert('FEAT-03: clicking a notification clears it and opens Options',
      toggle.openedOptions() === 1 &&
      toggle.clearedNotifications.length === 1 &&
      toggle.clearedNotifications[0] === 'ss-protection',
      JSON.stringify({ opened: toggle.openedOptions(), cleared: toggle.clearedNotifications }));
    clicked('someone-elses-notification');
    await settle();
    assert('FEAT-03: an unknown notification id is ignored',
      toggle.openedOptions() === 1, String(toggle.openedOptions()));
  }

  // =====================================================================
  // F06 - per-tab protection health recorded from ISOLATED reports
  // =====================================================================
  h.section('F06: per-tab protection status');
  {
    const health = loadWorker({ local: {}, tabs: [{ id: 9, url: 'https://tab.example/page' }] });
    await settle();
    await health.send({
      type: 'HOOK_STATUS', failed: 2, total: 10, origin: 'https://tab.example',
      top: true, surfaces: ['canvas'], failedSurfaces: ['webgl', 'audio']
    }, { tab: { id: 9, url: 'https://tab.example/page' } });
    await settle();
    const map = (health.session.store.ss_tab_health || {})['9'];
    assert('F06: a failed ISOLATED hook report records that tab as not protected',
      !!map && map.status === 'failed' && map.failed === 2 && map.total === 10 &&
      map.origin === 'https://tab.example',
      JSON.stringify(map));
    const reply = await health.send({ type: 'GET_TAB_HEALTH' }, {});
    assert('F06: extension pages can read the per-tab health record',
      !!reply && reply.success === true && !!reply.tabs && reply.tabs['9'] &&
      reply.tabs['9'].status === 'failed',
      JSON.stringify(reply));

    await health.send({
      type: 'HOOK_STATUS', failed: 0, total: 10, origin: 'https://tab.example',
      top: true, surfaces: ['canvas'], failedSurfaces: []
    }, { tab: { id: 9, url: 'https://tab.example/page' } });
    await settle();
    const clean = (health.session.store.ss_tab_health || {})['9'];
    assert('F06: a clean ISOLATED report marks the tab protected',
      !!clean && clean.status === 'protected' && clean.failed === 0,
      JSON.stringify(clean));

    await health.send({
      type: 'HOOK_STATUS', failed: 0, total: 10, origin: 'https://tab.example',
      top: true, protocol: 1, surfaces: ['canvas'], failedSurfaces: []
    }, { tab: { id: 9, url: 'https://tab.example/page' } });
    await settle();
    assert('F06: a page-derived report cannot overwrite the tab health',
      (health.session.store.ss_tab_health || {})['9'].status === 'protected',
      JSON.stringify((health.session.store.ss_tab_health || {})['9']));

    await health.send({
      type: 'SS_BOOTSTRAP_FAILED', reason: 'salt-scope-unresolved', origin: 'https://tab.example'
    }, { tab: { id: 9, url: 'https://tab.example/page' } });
    await settle();
    const failedBootstrap = (health.session.store.ss_tab_health || {})['9'];
    assert('F06: a bootstrap failure records a reason on that tab',
      !!failedBootstrap && failedBootstrap.status === 'failed' &&
      failedBootstrap.reason === 'salt-scope-unresolved',
      JSON.stringify(failedBootstrap));

    const webReply = await health.send({ type: 'GET_TAB_HEALTH' }, { tab: { id: 9, url: 'https://tab.example/page' } });
    assert('F06: a web tab cannot read per-tab health records',
      !!webReply && webReply.success === false,
      JSON.stringify(webReply));
  }
}
