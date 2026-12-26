// WS-B suite: config schema, config validation and the shared "is this origin
// protected?" predicate.
//
// Everything here EXECUTES the real core/ modules through h.loadCore instead of
// grepping their source, because that is the only kind of assertion that fails
// when the logic breaks. The two source-level checks that remain are structural
// (the canvas debug gate and the MAIN-world enum whitelist), and both exist
// because the behaviour they guard lives in a file this suite cannot evaluate:
// content/hooks_canvas.js installs patches against live DOM prototypes and
// content/page_world_injector.js is a MAIN-world script.
//
// `h.loadCore(relPath, sandbox)` evaluates a file as an IIFE with globalThis and
// `chrome` parameters; chrome is undefined here, so only files that guard every
// chrome touch with `typeof chrome !== 'undefined'` can be loaded this way.
// core/config-schema.js and core/config.js both do (config.js:298, :341, :370).
export const name = 'config + validation';

/**
 * Run the WS-B assertions.
 * @param {{assert: Function, section: Function, read: Function, loadCore: Function}} h
 *   Host harness: assert(label, cond, detail), section(name), read(relPath),
 *   loadCore(relPath, sandbox).
 * @returns {Promise<void>} Resolves when the suite finishes.
 */
export async function run (h) {
  h.section(name);

  // A sandbox of this suite's own. The inline suite loads the same two files
  // into its own sandbox, and loadCore returns that object, so reusing it would
  // let a mutation in one suite leak into the other.
  const sandbox: any = h.loadCore('core/config-schema.js');
  h.loadCore('core/config.js', sandbox);

  h.assert('core/config-schema.js and core/config.js load without a chrome stub',
    !!sandbox.ssConfigSchema && typeof sandbox.ssValidateConfig === 'function' &&
    typeof sandbox.ssNormalizeConfig === 'function' && typeof sandbox.ssOriginEnabled === 'function',
    'one of them touched chrome outside a typeof guard, so this suite cannot execute it');

  // -------------------------------------------------------------------------
  // BUG-13: globalThis.ssOriginEnabled - the single definition of
  // "is this origin protected?". `now` is always injected so the assertions do
  // not change meaning on a machine with a different clock.
  // -------------------------------------------------------------------------
  const NOW = Date.parse('2026-01-01T00:00:00.000Z');
  const PAST = new Date(NOW - 60 * 1000).toISOString();
  const FUTURE = new Date(NOW + 60 * 1000).toISOString();
  const isOn = (entry) => sandbox.ssOriginEnabled(entry, NOW);

  h.assert('ssOriginEnabled: no entry means protected',
    isOn(undefined) === true && isOn(null) === true && isOn({}) === true,
    'an origin with no stored entry must be protected (AGENTS.md §6)');

  h.assert('ssOriginEnabled: an explicit pause is off',
    isOn({ enabled: false }) === false,
    'an indefinite pause read as protected');

  h.assert('ssOriginEnabled: a live timed pause is off',
    isOn({ enabled: false, pausedUntil: FUTURE }) === false,
    'a pause that has not lapsed yet read as protected');

  h.assert('ssOriginEnabled: a lapsed timed pause is protected again',
    isOn({ enabled: false, pausedUntil: PAST }) === true,
    'a lapsed timed pause stayed paused - the popup then says "paused" while the engine spoofs');

  h.assert('ssOriginEnabled: an unparseable pausedUntil keeps the pause',
    isOn({ enabled: false, pausedUntil: 'garbage' }) === false,
    'a corrupt timestamp silently lifted a pause the user asked for');

  h.assert('ssOriginEnabled: enabled true is protected even with a stale pausedUntil',
    isOn({ enabled: true, pausedUntil: PAST }) === true &&
    isOn({ enabled: true, pausedUntil: FUTURE }) === true,
    'a stale pausedUntil overrode an explicit enabled:true');

  h.assert('ssOriginEnabled: an entry without an enabled flag is protected',
    isOn({ persona: 'mac', rotationHours: 6 }) === true,
    'a per-site persona/rotation override was mistaken for a pause');

  h.assert('ssOriginEnabled: the deadline is inclusive at the boundary instant',
    isOn({ enabled: false, pausedUntil: new Date(NOW).toISOString() }) === true,
    'an entry expiring exactly now still read as paused');

  // A corrupt pausedUntil keeps the pause (conservative), so the only way the
  // user can learn WHY a site never comes back is ss_diagnostics. loadCore
  // passes chrome as undefined, so this one case is evaluated here with a
  // storage stub of our own - the same evaluation the runtime performs, plus a
  // place for the diagnostic to land.
  //
  // GAP-16: the page no longer writes ss_diagnostics itself. It reports the
  // fields to the worker, which is the only writer of the key, so the stub
  // records messages AND session writes - the second must stay empty.
  const diagnosticReports = [];
  const sessionWrites = [];
  const chromeStub = {
    storage: {
      session: {
        get: (keys, cb) => { cb({}); },
        set: (items, cb) => { sessionWrites.push(items.ss_diagnostics); if (typeof cb === 'function') cb(); }
      },
      local: { get: (keys, cb) => { cb({}); } },
      sync: { get: (keys, cb) => { cb({}); }, set: (items, cb) => { if (typeof cb === 'function') cb(); } },
      onChanged: { addListener: () => {} }
    },
    runtime: { sendMessage: (message) => { diagnosticReports.push(message); return Promise.resolve({ success: true }); } }
  };
  const stubbedSandbox: any = {};
  new Function('globalThis', 'chrome', h.read('core/config-schema.js'))(stubbedSandbox, chromeStub);
  new Function('globalThis', 'chrome', h.read('core/config.js'))(stubbedSandbox, chromeStub);
  const corruptOff = stubbedSandbox.ssOriginEnabled({ enabled: false, pausedUntil: 'garbage' }, NOW);
  h.assert('a corrupt pause stays paused with a chrome stub present too',
    corruptOff === false,
    'the chrome stub changed the pause decision');
  const corruptReport = diagnosticReports[0];
  h.assert('a corrupt pause is reported to the worker, not written by the page',
    diagnosticReports.length === 1 && !!corruptReport &&
    corruptReport.type === 'SS_DIAGNOSTIC' &&
    corruptReport.patch.corruptPauseUntil === 'garbage' &&
    typeof corruptReport.patch.corruptPauseAt === 'string' &&
    sessionWrites.length === 0,
    'messages: ' + JSON.stringify(diagnosticReports) + ' session writes: ' + String(sessionWrites.length));
  stubbedSandbox.ssOriginEnabled({ enabled: false, pausedUntil: 'garbage' }, NOW);
  h.assert('the same corrupt pause is reported once per page context, not per call',
    diagnosticReports.length === 1,
    'reports: ' + String(diagnosticReports.length));
  stubbedSandbox.ssOriginEnabled({ enabled: false }, NOW);
  stubbedSandbox.ssOriginEnabled({ enabled: false, pausedUntil: PAST }, NOW);
  h.assert('an indefinite pause and a lapsed pause are not reported as corrupt',
    diagnosticReports.length === 1,
    'reports: ' + String(diagnosticReports.length));

  // GAP-16: the dropped-key report takes the same route. A page context that
  // merged the key itself could write a stale copy over a field the worker had
  // recorded in between, so the fix is that config.js never touches the key at
  // all - pinned on the source as well, because a future edit could reintroduce
  // a second writer without changing anything this sandbox observes.
  const beforeDropped = diagnosticReports.length;
  stubbedSandbox.ssValidateConfig({ totallyMadeUp: 1, canvasNoiseStrength: 3 });
  const droppedReport = diagnosticReports[beforeDropped];
  h.assert('dropped config keys are reported to the worker with a whitelisted patch',
    !!droppedReport && droppedReport.type === 'SS_DIAGNOSTIC' &&
    Array.isArray(droppedReport.patch.invalidConfigKeys) &&
    droppedReport.patch.invalidConfigKeys.indexOf('totallyMadeUp') !== -1 &&
    typeof droppedReport.patch.invalidConfigAt === 'string' &&
    sessionWrites.length === 0,
    'messages: ' + JSON.stringify(diagnosticReports.slice(beforeDropped)) +
    ' session writes: ' + String(sessionWrites.length));
  h.assert('GAP-16: core/config.js never writes ss_diagnostics itself',
    !/chrome\.storage\.session\.(?:set|get)/.test(h.read('core/config.js')),
    'a page-side read-modify-write of ss_diagnostics is back, outside the worker queue');

  // PROP-19: ssValidateConfig runs once per document in EVERY frame and again on
  // every navigation, against the same stored config - so one permanently
  // invalid key cost one SS_DIAGNOSTIC message and one worker session write per
  // frame per navigation, forever. It mirrors reportCorruptPause now: the report
  // is skipped when its signature is the one this context already sent, and the
  // list it carries is capped. The `dropped` list handed BACK to the caller
  // stays complete, because that is the contract Options renders.
  const beforeRepeats = diagnosticReports.length;
  for (let i = 0; i < 40; i++) stubbedSandbox.ssValidateConfig({ permanentlyBadKey: 1 });
  h.assert('PROP-19: one permanently invalid key is reported once per page context',
    diagnosticReports.length - beforeRepeats === 1,
    'reports: ' + String(diagnosticReports.length - beforeRepeats));

  stubbedSandbox.ssValidateConfig({ aDifferentBadKey: 1 });
  h.assert('PROP-19: a different invalid key still reports, so a second corruption is not swallowed',
    diagnosticReports.length - beforeRepeats === 2,
    'reports: ' + JSON.stringify(diagnosticReports.slice(beforeRepeats)
      .map((message) => message.patch.invalidConfigKeys)));

  const manyBad = {};
  for (let i = 0; i < 40; i++) manyBad['strayKey' + i] = i;
  const manyBadResult = stubbedSandbox.ssValidateConfig(manyBad);
  const manyBadReport = diagnosticReports[diagnosticReports.length - 1];
  h.assert('PROP-19: the reported key list is capped while the returned `dropped` list stays whole',
    manyBadResult.dropped.length === 40 && !!manyBadReport &&
    manyBadReport.patch.invalidConfigKeys.length > 0 &&
    manyBadReport.patch.invalidConfigKeys.length <= 12,
    'returned ' + String(manyBadResult.dropped.length) + ' keys, reported ' +
    JSON.stringify(manyBadReport && manyBadReport.patch.invalidConfigKeys));

  // CORE-04 spirit: a report that never reaches the worker must not vanish
  // silently, and the same dead channel must not be logged on every page load.
  const deadWarns = [];
  const deadChrome = {
    storage: {
      local: { get: (k, cb) => { cb({}); } },
      sync: { get: (k, cb) => { cb({}); }, set: (v, cb) => { if (cb) cb(); } },
      onChanged: { addListener: () => {} }
    },
    runtime: { sendMessage: () => Promise.reject(new Error('Could not establish connection')) }
  };
  const deadBox: any = {};
  const deadConsole = { log () {}, error () {}, warn (line) { deadWarns.push(String(line)); } };
  new Function('globalThis', 'chrome', 'console', h.read('core/config-schema.js'))(deadBox, deadChrome, deadConsole);
  new Function('globalThis', 'chrome', 'console', h.read('core/config.js'))(deadBox, deadChrome, deadConsole);
  deadBox.ssOriginEnabled({ enabled: false, pausedUntil: 'garbage' }, NOW);
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  const deadAfterFirst = deadWarns.filter((line) => line.indexOf('diagnostic') !== -1).length;
  deadBox.ssValidateConfig({ alsoMadeUp: true });
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  h.assert('GAP-16: a dead diagnostics channel is logged once instead of vanishing',
    deadAfterFirst === 1 && deadWarns.filter((line) => line.indexOf('diagnostic') !== -1).length === 1,
    'a dropped report is invisible, or the same dead channel is logged on every page load: ' +
    JSON.stringify(deadWarns));

  // -------------------------------------------------------------------------
  // GAP-15: the ssConfig -> chrome.storage.sync mirror runs in ONE privileged
  // place, not in every frame of every tab. manifest.json loads this file through
  // content_scripts[0] with `all_frames: true`, so the old unconditional mirror
  // spent one storage.sync write per frame per save against a documented quota.
  // The two sandboxes below share one fake `chrome`, exactly like two frames of
  // one tab share one extension instance.
  // -------------------------------------------------------------------------
  /**
   * Build a chrome stub that records what a frame writes and hands back the
   * registered onChanged listener through `log.listeners`.
   * @param {{sync: object[], localWrites: object[], localReads: number,
   *   listeners: Function[], syncSeed: object|null, localSeed: object|null}} log
   *   Recorder plus the seeds the sync/local reads answer with.
   * @returns {{chrome: object}} The stub `chrome` namespace.
   */
  const syncChrome = (log) => {
    const chrome = {
      runtime: { lastError: undefined },
      storage: {
        local: {
          get (keys, cb) {
            log.localReads += 1;
            const seed = log.localSeed || {};
            const out = {};
            (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in seed) out[k] = seed[k]; });
            cb(out);
          },
          set (items, cb) { log.localWrites.push(items); if (cb) cb(); }
        },
        sync: {
          get (keys, cb) { cb(log.syncSeed ? { ssConfig: log.syncSeed } : {}); },
          set (items, cb) { log.sync.push(items); if (cb) cb(); }
        },
        session: { get (k, cb) { cb({}); }, set (v, cb) { if (cb) cb(); } },
        onChanged: { addListener (fn) { log.listeners.push(fn); } }
      }
    };
    return { chrome };
  };
  /**
   * Evaluate core/config.js in a sandbox with a given `location`.
   * @param {object} log - Recorder shared by both frames.
   * @param {{protocol: string}|null} loc - Frame location, or null for the worker realm.
   * @returns {object} The populated sandbox.
   */
  const frameSandbox = (log, loc) => {
    const stub = syncChrome(log);
    const box: any = {};
    if (loc) box.location = loc;
    new Function('globalThis', 'chrome', 'location', h.read('core/config-schema.js'))(box, stub.chrome, loc);
    new Function('globalThis', 'chrome', 'location', h.read('core/config.js'))(box, stub.chrome, loc);
    return box;
  };

  const mirrorLog = {
    sync: [], localWrites: [], localReads: 0, listeners: [], syncSeed: null, localSeed: null
  };
  frameSandbox(mirrorLog, { protocol: 'https:' });
  frameSandbox(mirrorLog, { protocol: 'chrome-extension:' });
  const frameListener = mirrorLog.listeners[0];
  const pageListener = mirrorLog.listeners[1];
  const change = {
    ssConfig: { oldValue: { syncConfig: true }, newValue: { syncConfig: true, profile: 'light' } }
  };
  const frameReadsBefore = mirrorLog.localReads;
  frameListener(change, 'local');
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  h.assert('GAP-15: a content-script frame never mirrors the config into storage.sync',
    mirrorLog.sync.length === 0,
    'a page frame wrote the config to the synced store: ' + JSON.stringify(mirrorLog.sync));
  h.assert('GAP-15: a content-script frame still reloads its live config on a change',
    mirrorLog.localReads > frameReadsBefore,
    'the P2 live-reload path was gated away together with the mirror');
  pageListener(change, 'local');
  h.assert('GAP-15: the extension page is the one writer of the synced config',
    mirrorLog.sync.length === 1 && mirrorLog.sync[0].ssConfig.profile === 'light',
    'sync writes: ' + JSON.stringify(mirrorLog.sync));

  // GAP-24: and only while the user asked for it. `syncConfig` defaults to
  // false, so with the key absent (an older store, or the default schema) the
  // mirror must stay silent - that is what makes "nothing leaves your device"
  // true by default.
  const quietLog = {
    sync: [], localWrites: [], localReads: 0, listeners: [], syncSeed: null, localSeed: null
  };
  frameSandbox(quietLog, { protocol: 'chrome-extension:' });
  const quietListener = quietLog.listeners[0];
  quietListener({ ssConfig: { newValue: { profile: 'maximum' } } }, 'local');
  h.assert('GAP-24: nothing is mirrored while syncConfig is absent (undefined is off)',
    quietLog.sync.length === 0,
    'a config without the switch still left the device: ' + JSON.stringify(quietLog.sync));
  quietListener({ ssConfig: { newValue: { syncConfig: false, profile: 'maximum' } } }, 'local');
  h.assert('GAP-24: syncConfig false keeps the config on this device',
    quietLog.sync.length === 0, JSON.stringify(quietLog.sync));
  quietListener({ ssConfig: { newValue: { syncConfig: true, profile: 'light' } } }, 'local');
  h.assert('GAP-24: syncConfig true turns the mirror back on',
    quietLog.sync.length === 1 && quietLog.sync[0].ssConfig.syncConfig === true,
    JSON.stringify(quietLog.sync));
  h.assert('GAP-24: the schema keeps cross-device sync off by default',
    sandbox.ssConfigSchema.defaults.syncConfig === false &&
    sandbox.ssConfig.syncConfig === false,
    'defaults.syncConfig=' + JSON.stringify(sandbox.ssConfigSchema.defaults.syncConfig) +
    ' live ssConfig.syncConfig=' + JSON.stringify(sandbox.ssConfig.syncConfig));
  h.assert('GAP-24: a stored syncConfig that is not a boolean normalises to off',
    sandbox.ssValidateConfig({ syncConfig: 'true' }).valid.syncConfig === false &&
    sandbox.ssValidateConfig({ syncConfig: 1 }).valid.syncConfig === false &&
    sandbox.ssValidateConfig({ syncConfig: true }).valid.syncConfig === true &&
    sandbox.ssValidateConfig({ syncConfig: 'true' }).dropped.length === 0,
    'a hand-edited value either enabled sync or was reported as an invalid key');

  // Header consistency: the two header-dependent surfaces ship OFF, and the reason is
  // the same for both - an MV3 content script cannot change the request headers,
  // so a JavaScript-only User-Agent or locale lies to a check that reads
  // `User-Agent` / `Sec-CH-UA*` / `Accept-Language` and the JavaScript on the
  // same request. Cloudflare names User-Agent-rewriting extensions as
  // unsupported, so the default-on behaviour was a "Just a moment..." loop. The
  // toggles keep working when a user opts in; only the default changed, so pin
  // the default here rather than in the UI copy alone.
  h.assert('Header consistency: the User-Agent surface is off by default',
    sandbox.ssConfigSchema.defaults.enableUserAgentProtection === false &&
    sandbox.ssFlatDefaults.enableUserAgentProtection === false,
    'defaults.enableUserAgentProtection=' +
    JSON.stringify(sandbox.ssConfigSchema.defaults.enableUserAgentProtection) +
    ' flat defaults=' + JSON.stringify(sandbox.ssFlatDefaults.enableUserAgentProtection));
  h.assert('Header consistency: language shuffling is off by default',
    sandbox.ssConfigSchema.defaults.navigator.shuffleLanguages === false &&
    sandbox.ssFlatDefaults.shuffleLanguages === false,
    'defaults.navigator.shuffleLanguages=' +
    JSON.stringify(sandbox.ssConfigSchema.defaults.navigator.shuffleLanguages) +
    ' flat defaults=' + JSON.stringify(sandbox.ssFlatDefaults.shuffleLanguages));
  // The opt-in half has to survive the save path, or the toggles would be dead.
  const uaValidated = sandbox.ssValidateConfig({ enableUserAgentProtection: true });
  h.assert('Header consistency: turning the User-Agent surface back on survives validation',
    uaValidated.valid.enableUserAgentProtection === true &&
    uaValidated.dropped.indexOf('enableUserAgentProtection') === -1,
    JSON.stringify(uaValidated));
  const langValidated = sandbox.ssValidateConfig({ navigator: { shuffleLanguages: true } });
  h.assert('Header consistency: turning language shuffling back on survives validation',
    langValidated.valid.navigator.shuffleLanguages === true &&
    langValidated.dropped.indexOf('navigator.shuffleLanguages') === -1,
    JSON.stringify(langValidated));

  // The adopt half: a fresh machine with no local config may take the replica -
  // but only when the replica itself says the user opted in.
  const adoptLog = {
    sync: [], localWrites: [], localReads: 0, listeners: [],
    syncSeed: { profile: 'maximum' }, localSeed: null
  };
  frameSandbox(adoptLog, { protocol: 'chrome-extension:' });
  h.assert('GAP-24: nothing is adopted from storage.sync when the replica does not opt in',
    adoptLog.localWrites.length === 0,
    'an unrequested replica replaced the local config: ' + JSON.stringify(adoptLog.localWrites));
  const optedLog = {
    sync: [], localWrites: [], localReads: 0, listeners: [],
    syncSeed: { syncConfig: true, profile: 'maximum' }, localSeed: null
  };
  frameSandbox(optedLog, { protocol: 'chrome-extension:' });
  const adoptedWrite = optedLog.localWrites[0];
  h.assert('GAP-24: an opted-in replica is still adopted on a machine with no local config',
    !!adoptedWrite && !!adoptedWrite.ssConfig && adoptedWrite.ssConfig.profile === 'maximum' &&
    adoptedWrite.ssConfig.ssConfigVersion === sandbox.ssConfig.ssConfigVersion,
    'adopted writes: ' + JSON.stringify(optedLog.localWrites));
  h.assert('GAP-15: a content-script frame does not even read the synced store',
    (() => {
      const frameOnly = {
        sync: [], localWrites: [], localReads: 0, listeners: [],
        syncSeed: { syncConfig: true, profile: 'maximum' }, localSeed: null
      };
      let syncReads = 0;
      const stub = syncChrome(frameOnly);
      stub.chrome.storage.sync.get = function (keys, cb) { syncReads += 1; cb({ ssConfig: { syncConfig: true } }); };
      const box = { location: { protocol: 'https:' } };
      new Function('globalThis', 'chrome', 'location', h.read('core/config-schema.js'))(box, stub.chrome, box.location);
      new Function('globalThis', 'chrome', 'location', h.read('core/config.js'))(box, stub.chrome, box.location);
      return syncReads === 0 && frameOnly.localWrites.length === 0;
    })(),
    'every frame of every tab still pays a chrome.storage.sync read per load');

  // -------------------------------------------------------------------------
  // IMP-06: closed string sets. The schema is the source of truth; config.js
  // derives its validator from it. Each declared member must survive and any
  // other string must be dropped, for top-level keys AND for the dotted
  // nested-group key (webrtc.mode), which goes through a different branch of
  // ssValidateConfig.
  // -------------------------------------------------------------------------
  const enums = sandbox.ssConfigSchema.stringEnums || {};
  const enumKeys = Object.keys(enums);
  h.assert('the schema declares the four string enum sets',
    enumKeys.length === 4 &&
    enumKeys.indexOf('persona') !== -1 && enumKeys.indexOf('profile') !== -1 &&
    enumKeys.indexOf('rotationReloadScope') !== -1 && enumKeys.indexOf('webrtc.mode') !== -1,
    'declared: ' + enumKeys.join(', '));

  /**
   * Wrap one enum value in the config shape ssValidateConfig expects.
   * @param {string} key - Flat key, or dotted `group.sub` for a nested value.
   * @param {string} value - Candidate value.
   * @returns {Record<string, unknown>} Minimal config object.
   */
  const wrap = (key, value) => {
    const parts = key.split('.');
    if (parts.length === 1) return { [key]: value };
    return { [parts[0]]: { [parts[1]]: value } };
  };

  /**
   * Read a validated value back out of the config shape `wrap` built.
   * @param {Record<string, unknown>} valid - Value returned by ssValidateConfig.
   * @param {string} key - Flat key, or dotted `group.sub`.
   * @returns {*} The validated value, or undefined when it was dropped.
   */
  const unwrap = (valid, key) => {
    const parts = key.split('.');
    if (parts.length === 1) return valid[key];
    const group = valid[parts[0]];
    return group && typeof group === 'object' ? group[parts[1]] : undefined;
  };

  const acceptedFailures = [];
  const droppedFailures = [];
  enumKeys.forEach((key) => {
    (enums[key] || []).forEach((value) => {
      const result = sandbox.ssValidateConfig(wrap(key, value));
      if (unwrap(result.valid, key) !== value || result.dropped.length !== 0) {
        acceptedFailures.push(key + '=' + value);
      }
    });
    const bogus = sandbox.ssValidateConfig(wrap(key, 'definitely-not-a-mode'));
    if (bogus.dropped.indexOf(key) === -1 || unwrap(bogus.valid, key) !== undefined) {
      droppedFailures.push(key);
    }
  });
  h.assert('ssValidateConfig keeps every declared enum value',
    acceptedFailures.length === 0,
    'dropped a valid value for: ' + acceptedFailures.join(', '));
  h.assert('ssValidateConfig drops an unknown value for every enum key and records it',
    droppedFailures.length === 0,
    'accepted a bogus value for: ' + droppedFailures.join(', '));

  const bogusProfile = sandbox.ssValidateConfig({ profile: 'bogus' });
  h.assert('a bogus profile is dropped and named in `dropped`',
    bogusProfile.dropped.indexOf('profile') !== -1 && bogusProfile.valid.profile === undefined,
    'dropped: ' + JSON.stringify(bogusProfile.dropped) + ' valid: ' + JSON.stringify(bogusProfile.valid));

  const bogusMode = sandbox.ssValidateConfig({ webrtc: { mode: 'nope' } });
  h.assert('a bogus webrtc.mode is dropped and named as a dotted key',
    bogusMode.dropped.indexOf('webrtc.mode') !== -1 &&
    !(bogusMode.valid.webrtc && bogusMode.valid.webrtc.mode === 'nope'),
    'dropped: ' + JSON.stringify(bogusMode.dropped));

  const bogusScope = sandbox.ssValidateConfig({ rotationReloadScope: 'some' });
  h.assert('a bogus rotationReloadScope is dropped',
    bogusScope.dropped.indexOf('rotationReloadScope') !== -1 &&
    bogusScope.valid.rotationReloadScope === undefined,
    'dropped: ' + JSON.stringify(bogusScope.dropped));

  // Guard against over-validation: widening the enum table must not start
  // rejecting values the schema itself ships.
  const fullDefaults = JSON.parse(JSON.stringify(sandbox.ssConfigSchema.defaults));
  const fullResult = sandbox.ssValidateConfig(fullDefaults);
  h.assert('a config built from the schema defaults is accepted unchanged',
    fullResult.dropped.length === 0 &&
    JSON.stringify(fullResult.valid) === JSON.stringify(fullDefaults),
    'dropped: ' + fullResult.dropped.join(', '));

  h.assert('core/config.js derives its enum table from the schema instead of hard-coding one',
    /const CONFIG_STRING_ENUM_KEYS = schema\.stringEnums \|\| \{\};/.test(h.read('core/config.js')),
    'config.js still carries its own enum list, which can drift from the schema');

  // -------------------------------------------------------------------------
  // Upgrade path: a stored config from an older build keeps working.
  // -------------------------------------------------------------------------
  const migrated = sandbox.ssNormalizeConfig({ ssConfigVersion: 0, webrtcMode: 'relay-only' });
  h.assert('a v0 config migrates to the current schema version',
    migrated.ssConfigVersion === 1,
    'ssConfigVersion: ' + String(migrated.ssConfigVersion));
  h.assert('migration folds the flat webrtcMode into webrtc.mode',
    !!migrated.webrtc && migrated.webrtc.mode === 'relay-only',
    'webrtc.mode: ' + JSON.stringify(migrated.webrtc && migrated.webrtc.mode));
  h.assert('the migrated config passes validation without losing the folded value',
    (() => {
      const result = sandbox.ssValidateConfig(migrated);
      return result.dropped.indexOf('webrtc.mode') === -1 &&
        !!result.valid.webrtc && result.valid.webrtc.mode === 'relay-only';
    })(),
    'the migrated mode was rejected by the validator the same release added');

  // -------------------------------------------------------------------------
  // SHAPE-25: a migration step may RETURN a replacement object. The contract in
  // ssMigrateConfig is `stored = step(stored)`, but ssNormalizeConfig called it
  // as a bare statement, so a step written that way was silently discarded -
  // including its version stamp, which meant the next save re-stamped the
  // current version and the migration could never run again.
  // -------------------------------------------------------------------------
  // The schema owns the migration table, so a step can be installed on a fresh
  // copy of it and the real one is left alone for the other assertions.
  const raisingSandbox = sandbox.ssConfigSchema;
  const realMigration = raisingSandbox.migrations[0];
  raisingSandbox.migrations[0] = function (stored) {
    // The shape a step uses when it has to rewrite keys: build a new object
    // instead of mutating the one it was handed.
    return Object.assign({}, stored, { ssConfigVersion: 1, debug: true, canvasNoiseStrength: 7 });
  };
  const returned = sandbox.ssNormalizeConfig({ ssConfigVersion: 0, canvasNoiseStrength: 1 });
  raisingSandbox.migrations[0] = realMigration;
  h.assert('a migration that returns a new object is not discarded',
    returned.debug === true && returned.canvasNoiseStrength === 7 &&
    returned.ssConfigVersion === 1,
    'the normalizer threw the returned object away: ' + JSON.stringify(returned));

  // -------------------------------------------------------------------------
  // SHAPE-26: an out-of-range number is CLAMPED to the schema bound, not reset
  // to the default. The per-origin override path already clamped against these
  // same bounds, so one stored 12 became 2 on the global path and 10 on the
  // override path - two answers for one number.
  // -------------------------------------------------------------------------
  const clampedScalar = sandbox.ssNormalizeConfig({ canvasNoiseStrength: 12, timingJitter: -1 });
  h.assert('an out-of-range scalar is clamped to the nearest legal value',
    clampedScalar.canvasNoiseStrength === 10 && clampedScalar.timingJitter === 0,
    'canvasNoiseStrength=' + String(clampedScalar.canvasNoiseStrength) +
    ' timingJitter=' + String(clampedScalar.timingJitter) +
    ' (defaults are 2 and 2 - a clamp must not look like a reset)');
  const clampedGroup = sandbox.ssNormalizeConfig({ geolocation: { noiseLevel: 1e9 } });
  h.assert('an out-of-range group scalar is clamped too',
    !!clampedGroup.geolocation && clampedGroup.geolocation.noiseLevel === 1,
    'geolocation.noiseLevel=' + JSON.stringify(clampedGroup.geolocation && clampedGroup.geolocation.noiseLevel));
  h.assert('a non-number is left to the validator instead of being coerced',
    sandbox.ssNormalizeConfig({ canvasNoiseStrength: 'lots' }).canvasNoiseStrength === 'lots' &&
    sandbox.ssValidateConfig({ canvasNoiseStrength: 'lots' }).dropped.indexOf('canvasNoiseStrength') !== -1,
    'normalize coerced a non-number; clamping must only touch numbers');
  h.assert('the validate contract still rejects rather than clamps',
    sandbox.ssValidateConfig({ canvasNoiseStrength: 1e9 }).dropped.indexOf('canvasNoiseStrength') !== -1,
    'ssValidateConfig started clamping, which breaks its documented contract');

  // -------------------------------------------------------------------------
  // P-10: `kdfIterations` is stored as a whole number, because that is what the
  // KDF uses. clampIterations in core/hash.js truncates the count it is handed,
  // so a stored 1000.7 passed validation and normalisation untouched while the
  // derivation ran 1000 rounds - Options showed one number and the engine used
  // another.
  // -------------------------------------------------------------------------
  const fractionalKdf = sandbox.ssNormalizeConfig({ kdfIterations: 1000.7 });
  const fractionalValidated = sandbox.ssValidateConfig(fractionalKdf);
  h.assert('P-10 a fractional kdfIterations is normalised to an integer',
    Number.isInteger(fractionalKdf.kdfIterations) && fractionalKdf.kdfIterations === 1000 &&
    fractionalValidated.dropped.length === 0,
    'kdfIterations=' + String(fractionalKdf.kdfIterations) +
    ' dropped: ' + JSON.stringify(fractionalValidated.dropped));
  const fractionalCeiling = sandbox.ssNormalizeConfig({ kdfIterations: 200000.4 });
  h.assert('P-10 the truncation happens inside the bounds, so a fraction cannot escape them',
    fractionalCeiling.kdfIterations === 200000 &&
    sandbox.ssNormalizeConfig({ kdfIterations: 0.6 }).kdfIterations === 1,
    'kdfIterations=' + String(fractionalCeiling.kdfIterations));
  h.assert('P-10 the other bounded scalars keep their fraction',
    sandbox.ssNormalizeConfig({ rotationIntervalHours: 0.5 }).rotationIntervalHours === 0.5 &&
    sandbox.ssNormalizeConfig({ timingJitter: 2.5 }).timingJitter === 2.5 &&
    sandbox.ssNormalizeConfig({ geolocation: { noiseLevel: 0.25 } }).geolocation.noiseLevel === 0.25,
    'the rounding is applied to keys that are fractional by contract');

  // The point of the fix: what is stored is what the derivation runs. The KDF
  // reads its count from the resolved config, so the seed derived from the STORED
  // value has to equal the seed derived from the raw fractional one - the raw one
  // is what the engine truncated, and the stored one now says so out loud.
  const hashBox = h.loadCore('core/hash.js', {});
  const kdfStored = sandbox.ssValidateConfig(sandbox.ssNormalizeConfig({ kdfIterations: 1000.7 }))
    .valid.kdfIterations;
  const seedFrom = (iterations) => hashBox.ssDeriveSeed('round-7-salt', 'https://kdf.example', {
    useStrongKDF: true, kdfIterations: iterations
  });
  const storedSeed = seedFrom(kdfStored);
  const rawSeed = seedFrom(1000.7);
  h.assert('P-10 the stored kdfIterations round-trips to what the KDF uses',
    kdfStored === 1000 && storedSeed === rawSeed,
    'stored=' + String(kdfStored) + ' storedSeed=' + String(storedSeed) + ' rawSeed=' + String(rawSeed));
  // Without this the assertion above would hold for any two counts that happen to
  // collide, so pin that the neighbouring count really derives a different seed.
  h.assert('P-10 one round apart derives a different seed, so the check above is not vacuous',
    rawSeed !== seedFrom(999),
    '999 and 1000 derive the same seed, so the assertion above proves nothing');

  // -------------------------------------------------------------------------
  // PROP-07: a stored NESTED group outranks every flat alias that targets it.
  // The fold ran legacy aliases LAST, so `{ webrtc: { mode: 'relay-only' },
  // mode: 'off' }` - an import from a newer build, a hand edit, a sync replica
  // merged beside a local store - silently turned a relay-only policy into
  // `off` and the IP the user asked to hide leaked. The `mode` key was consumed
  // by the fold before the validator saw it, so `dropped` was empty and nothing
  // anywhere said the value had been replaced.
  // -------------------------------------------------------------------------
  const shadowedMode = sandbox.ssValidateConfig(
    sandbox.ssNormalizeConfig({ mode: 'off', webrtc: { mode: 'relay-only' } }));
  h.assert('PROP-07: a stored nested webrtc.mode wins over a flat `mode` alias',
    !!shadowedMode.valid.webrtc && shadowedMode.valid.webrtc.mode === 'relay-only',
    'the flat alias overwrote the stored policy: webrtc.mode=' +
    JSON.stringify(shadowedMode.valid.webrtc && shadowedMode.valid.webrtc.mode));
  h.assert('PROP-07: the shadowed alias is named in `dropped` instead of vanishing',
    shadowedMode.dropped.indexOf('mode') !== -1,
    'dropped: ' + JSON.stringify(shadowedMode.dropped));

  const shadowedRealKey = sandbox.ssValidateConfig(
    sandbox.ssNormalizeConfig({ webrtcMode: 'off', webrtc: { mode: 'relay-only' } }));
  h.assert('PROP-07: the rule covers every alias targeting the group, not just `mode`',
    !!shadowedRealKey.valid.webrtc && shadowedRealKey.valid.webrtc.mode === 'relay-only' &&
    shadowedRealKey.dropped.indexOf('webrtcMode') !== -1,
    'webrtcMode=' + JSON.stringify(shadowedRealKey.valid.webrtc &&
      shadowedRealKey.valid.webrtc.mode) + ' dropped: ' + JSON.stringify(shadowedRealKey.dropped));

  const agreeingAlias = sandbox.ssValidateConfig(
    sandbox.ssNormalizeConfig({ mode: 'relay-only', webrtc: { mode: 'relay-only' } }));
  h.assert('PROP-07: an alias that repeats the stored value is dropped without a report',
    !!agreeingAlias.valid.webrtc && agreeingAlias.valid.webrtc.mode === 'relay-only' &&
    agreeingAlias.dropped.length === 0,
    'an ordinary save would toast "Dropped invalid keys": ' + JSON.stringify(agreeingAlias.dropped));

  const legacyFlatOnly = sandbox.ssValidateConfig(sandbox.ssNormalizeConfig({ webrtcMode: 'relay-only' }));
  h.assert('PROP-07: a legacy flat-only store still folds, reported as nothing',
    !!legacyFlatOnly.valid.webrtc && legacyFlatOnly.valid.webrtc.mode === 'relay-only' &&
    legacyFlatOnly.dropped.length === 0,
    'the fold itself was lost: ' + JSON.stringify(legacyFlatOnly.dropped));

  // -------------------------------------------------------------------------
  // PROP-20: the unsafe-name guard is silent by construction - which meant a
  // stored `constructor`/`__proto__` was cleaned before ssValidateConfig could
  // name it, so Diagnostics showed a healthy config while the value the user
  // thought was stored was gone. The names the normaliser refuses now ride with
  // the normalised object into the ONE dropped-key report.
  // -------------------------------------------------------------------------
  const unsafeTopLevel = sandbox.ssValidateConfig(
    sandbox.ssNormalizeConfig({ constructor: { x: 1 }, debug: true }));
  h.assert('PROP-20: an unsafe top-level key refused by normalisation is reported, not silent',
    unsafeTopLevel.dropped.indexOf('constructor') !== -1 && unsafeTopLevel.valid.debug === true,
    'dropped: ' + JSON.stringify(unsafeTopLevel.dropped) +
    ' debug=' + JSON.stringify(unsafeTopLevel.valid.debug));

  const unsafeNested = sandbox.ssValidateConfig(sandbox.ssNormalizeConfig(
    JSON.parse('{"webrtcMode":"relay-only","webrtc":{"constructor":1}}')));
  h.assert('PROP-20: an unsafe nested group key is reported as a dotted key',
    unsafeNested.dropped.indexOf('webrtc.constructor') !== -1 &&
    !!unsafeNested.valid.webrtc && unsafeNested.valid.webrtc.mode === 'relay-only',
    'dropped: ' + JSON.stringify(unsafeNested.dropped));
  h.assert('PROP-20: a safe config carries no report at all',
    sandbox.ssValidateConfig(sandbox.ssNormalizeConfig({ debug: true })).dropped.length === 0,
    'the carrier leaks a refusal into an unrelated config');

  // -------------------------------------------------------------------------
  // PROP-21: `timingJitter: true` is the boolean core/timing.js has always
  // accepted (`true` -> 5 ms) and ssValidateConfig only accepts a number - so
  // the documented affordance was repaired into a value the validator then
  // dropped. Normalised to the slider's own scale in the repair step, with the
  // numeric path untouched.
  // -------------------------------------------------------------------------
  const jitterTrue = sandbox.ssValidateConfig(sandbox.ssNormalizeConfig({ timingJitter: true }));
  const jitterFalse = sandbox.ssValidateConfig(sandbox.ssNormalizeConfig({ timingJitter: false }));
  h.assert('PROP-21: timingJitter true/false normalise to 5/0 and survive validation',
    jitterTrue.valid.timingJitter === 5 && jitterTrue.dropped.length === 0 &&
    jitterFalse.valid.timingJitter === 0 && jitterFalse.dropped.length === 0,
    'true=' + JSON.stringify(jitterTrue.valid.timingJitter) + ' dropped ' + JSON.stringify(jitterTrue.dropped) +
    ' false=' + JSON.stringify(jitterFalse.valid.timingJitter) + ' dropped ' + JSON.stringify(jitterFalse.dropped));
  h.assert('PROP-21: the numeric slider path is intact and still clamped',
    sandbox.ssNormalizeConfig({ timingJitter: 7 }).timingJitter === 7 &&
    sandbox.ssNormalizeConfig({ timingJitter: 40 }).timingJitter === 20,
    'a number stopped reaching the jitter path');

  // End to end: the normalised magnitude is what core/timing.js reports for the
  // config the frame resolved, so a boolean store turns jitter ON rather than
  // quietly leaving it off.
  const timingBox = h.loadCore('core/timing.js', {});
  timingBox.ssTimingUtils.init(() => 0.5, { timingJitter: jitterTrue.valid.timingJitter });
  h.assert('PROP-21: a normalised `true` really enables jitter in core/timing.js',
    timingBox.ssTimingUtils.magnitude() === 5,
    'magnitude=' + String(timingBox.ssTimingUtils.magnitude()));

  // -------------------------------------------------------------------------
  // IMP-17(b): the dead top-level noiseOverrides key is gone, and a stored
  // value under it is discarded WITHOUT taking the rest of the config with it.
  // -------------------------------------------------------------------------
  h.assert('the dead top-level noiseOverrides key is gone from the schema',
    !('noiseOverrides' in sandbox.ssConfigSchema.defaults) &&
    !('noiseOverrides' in sandbox.ssFlatDefaults),
    'a key no hook reads is still advertised as a default');

  const withDeadKey = sandbox.ssValidateConfig({ noiseOverrides: { canvasNoiseStrength: 9 }, canvasNoiseStrength: 3 });
  h.assert('a stored top-level noiseOverrides is dropped and the other settings survive',
    withDeadKey.dropped.indexOf('noiseOverrides') !== -1 &&
    withDeadKey.valid.canvasNoiseStrength === 3,
    'dropped: ' + JSON.stringify(withDeadKey.dropped) +
    ' canvasNoiseStrength: ' + String(withDeadKey.valid.canvasNoiseStrength));

  // -------------------------------------------------------------------------
  // SHAPE-14: the per-origin override merge is one function in core/config.js.
  // The inline copy it replaced replaced whole groups, so overriding one
  // sub-key reset its siblings - and because the hooks read `flag !== false`,
  // a surface switched off globally came back on for that one origin while
  // Options still showed it off.
  // -------------------------------------------------------------------------
  const merge = sandbox.ssMergeOriginOverrides;
  h.assert('ssMergeOriginOverrides is exported for bootstrap.js and for a test',
    typeof merge === 'function',
    'bootstrap.js still carries the inline merge, which cannot be exercised');

  const baseConfig = {
    navigator: { fuzzHardwareConcurrency: false, fuzzDeviceMemory: true, shuffleLanguages: true },
    webrtc: { mode: 'off', blockIPLeak: true, forceRelay: false },
    canvasNoiseStrength: 2
  };
  const partial = merge(baseConfig, { navigator: { fuzzDeviceMemory: false } });
  h.assert('a partial group override keeps its siblings',
    partial.config.navigator.fuzzDeviceMemory === false &&
    partial.config.navigator.fuzzHardwareConcurrency === false &&
    partial.config.navigator.shuffleLanguages === true,
    'siblings were reset (or the user\'s global off was undone): ' +
    JSON.stringify(partial.config.navigator));
  h.assert('the merge clones instead of mutating the caller’s config',
    baseConfig.navigator.fuzzDeviceMemory === true,
    'the effective config was mutated in place, so a second origin inherits it');
  h.assert('an unknown enum value for a group sub-key is refused',
    merge(baseConfig, { webrtc: { mode: 'nope' } }).dropped.indexOf('webrtc.mode') !== -1 &&
    merge(baseConfig, { webrtc: { mode: 'nope' } }).config.webrtc.mode === 'off',
    'webrtc.mode accepted a value the schema never allows');
  h.assert('a legal enum value for a group sub-key is applied',
    merge(baseConfig, { webrtc: { mode: 'relay-only' } }).config.webrtc.mode === 'relay-only',
    'a legal webrtc.mode was refused');
  h.assert('an undeclared group sub-key is refused instead of passed through',
    merge(baseConfig, { navigator: { totallyUnknown: 1 } }).dropped.indexOf('navigator.totallyUnknown') !== -1 &&
    merge(baseConfig, { navigator: { totallyUnknown: 1 } }).config.navigator.totallyUnknown === undefined,
    'an undeclared sub-key reached the hooks unvalidated');
  const clampedOverride = merge(baseConfig, { canvasNoiseStrength: 1e9 }).config.canvasNoiseStrength;
  h.assert('a numeric override is clamped against the schema bounds',
    clampedOverride === sandbox.ssConfigNumericBounds.canvasNoiseStrength[1],
    'an out-of-range override escaped the clamp: ' + String(clampedOverride));
  h.assert('an unknown top-level override key is dropped',
    merge(baseConfig, { totallyMadeUp: true }).dropped.indexOf('totallyMadeUp') !== -1,
    'an unknown top-level key survived the merge');
  h.assert('a non-object override is ignored without throwing',
    merge(baseConfig, null).config.canvasNoiseStrength === 2 &&
    merge(baseConfig, 'nonsense').config.canvasNoiseStrength === 2,
    'a corrupt stored override broke the merge');

  // -------------------------------------------------------------------------
  // BUG-14: content/hooks_canvas.js must not log outside the config.debug gate.
  // -------------------------------------------------------------------------
  const canvasSrc = h.read('content/hooks_canvas.js');
  const consoleLines = canvasSrc.split('\n')
    .filter((line) => /console\.(?:log|info|warn|debug|trace|error)\s*\(/.test(line));
  const ungated = consoleLines.filter((line) => !/if\s*\(\s*debug\s*\)/.test(line));
  h.assert('every console.* in hooks_canvas.js sits behind the debug gate',
    ungated.length === 0,
    'ungated: ' + ungated.join(' | '));
  h.assert('the OffscreenCanvas install log still exists, now gated',
    /if\s*\(\s*debug\s*\)\s*console\.log\('\[shapeshift\]\[canvas\] OffscreenCanvasRenderingContext2D/.test(canvasSrc),
    'the log was deleted instead of gated, or the gate variable is missing');

  // -------------------------------------------------------------------------
  // IMP-06 (second half): the MAIN world keeps its own whitelist because
  // core/config-schema.js is not loaded there. Compare it with the schema so
  // the two copies cannot drift into a mode the validator accepts and the
  // injector then ignores.
  // -------------------------------------------------------------------------
  const injectorSrc = h.read('content/page_world_injector.js');
  /**
   * Parse a string-array constant out of a source file.
   * @param {string} constName - Identifier to look for.
   * @param {string} src - File contents.
   * @returns {string[]|null} Parsed members, or null when the constant is absent.
   */
  const parseStringArray = (constName, src) => {
    const match = src.match(new RegExp('const\\s+' + constName + '\\s*=\\s*\\[([^\\]]*)\\]'));
    if (!match) return null;
    const members = match[1].split(',')
      .map((part) => part.trim().replace(/^'/, '').replace(/'$/, ''))
      .filter((part) => part.length > 0);
    return members.length > 0 ? members : null;
  };
  const mainModes = parseStringArray('WEBRTC_MODES', injectorSrc);
  const schemaModes = (enums['webrtc.mode'] || []).slice().sort();
  h.assert('page_world_injector.js still declares a WEBRTC_MODES whitelist',
    Array.isArray(mainModes),
    'the MAIN-world whitelist was renamed or removed, so this comparison is blind');
  h.assert('the WebRTC mode list agrees between config-schema.js and page_world_injector.js',
    Array.isArray(mainModes) && mainModes.slice().sort().join('|') === schemaModes.join('|'),
    'schema: ' + schemaModes.join(',') + ' / MAIN: ' + (mainModes || []).join(','));

  // PERSONA_MODES is the same kind of hand-maintained copy.
  // GATE-16: it used to be tolerated as missing (`!mainPersonas || ...`), which
  // made the comparison vacuous exactly when it mattered: renaming the constant
  // in page_world_injector.js left the assertion green and the MAIN-world
  // whitelist unchecked. It now has the same presence guard as WEBRTC_MODES
  // above, so a rename fails with "the comparison is blind" instead of passing.
  const mainPersonas = parseStringArray('PERSONA_MODES', injectorSrc);
  h.assert('page_world_injector.js still declares a PERSONA_MODES whitelist',
    Array.isArray(mainPersonas),
    'the MAIN-world persona whitelist was renamed or removed, so this comparison is blind');
  h.assert('the persona list agrees between config-schema.js and page_world_injector.js',
    Array.isArray(mainPersonas) && Array.isArray(enums.persona) &&
      mainPersonas.slice().sort().join('|') === enums.persona.slice().sort().join('|'),
    'schema: ' + (enums.persona || []).join(',') + ' / MAIN: ' + (mainPersonas || []).join(','));

  // -------------------------------------------------------------------------
  // IP-03 / IP-04: the stored salt is bounded, and the per-origin derivation
  // does not depend on which scripts a realm happened to load.
  // -------------------------------------------------------------------------
  {
    /**
     * Evaluate core/salts.js against a chrome.storage.local stub.
     * @param {Record<string, string>} stored - Initial `ss_salt*` contents.
     * @returns {{box: Record<string, any>, store: Record<string, string>, sent: any[]}}
     */
    const saltRealm = (stored) => {
      const store = Object.assign({}, stored);
      const sent = [];
      const stub = {
        storage: {
          local: {
            get: (keys, cb) => {
              const out = {};
              (keys || []).forEach((k) => { if (store[k] !== undefined) out[k] = store[k]; });
              cb(out);
            },
            set: (obj, cb) => { Object.assign(store, obj); if (cb) cb(); }
          },
          onChanged: { addListener: () => { /* no cross-tab events in a harness */ } }
        },
        runtime: {
          sendMessage: (msg, cb) => { sent.push(msg); if (typeof cb === 'function') cb(undefined); }
        }
      };
      // The realm object is created HERE and handed to the IIFE as its
      // `globalThis` parameter: core/salts.js is an IIFE that publishes onto
      // `globalThis` and returns nothing, so the value of the `new Function(...)`
      // call is `undefined`, not the realm. Returning that value left `box`
      // undefined and the whole suite threw on `box.ssGetSalt`.
      const box: any = {};
      new Function('globalThis', 'chrome', h.read('core/salts.js'))(box, stub);
      return { box, store, sent };
    };

    const longSalt = 'a'.repeat(128);
    const tooLongSalt = 'a'.repeat(129);
    const accepted = saltRealm({ ss_salt: longSalt });
    // The INSTALL salt is the stored value; a SCOPED call answers the 32-hex
    // fold of it (IP-04), so the adoption pin reads the install salt itself -
    // asking for an origin here would compare a derived value against the
    // stored one and fail on a correct module.
    const adopted = await accepted.box.ssGetSalt();
    const scopedAdopted = await accepted.box.ssGetSalt('https://a.test');
    h.assert('IP-03: a 128-hex-digit salt is still adopted unchanged',
      adopted === longSalt && /^[0-9a-f]{32}$/i.test(scopedAdopted),
      'got ' + String(adopted).slice(0, 40) + '... (' + String(adopted).length +
      ' chars), scoped ' + String(scopedAdopted));

    const refused = saltRealm({ ss_salt: tooLongSalt });
    const repaired = await refused.box.ssGetSalt('https://a.test');
    h.assert('IP-03: a 129-hex-digit salt is reported and replaced, not cached',
      repaired !== tooLongSalt && /^[0-9a-f]{32,128}$/i.test(repaired) &&
        refused.sent.some((m) => m && m.type === 'SS_DIAGNOSTIC' && m.patch && m.patch.corruptSalt),
      'repaired length ' + String(repaired).length + ', messages ' + refused.sent.length);

    // IP-04: the same (install salt, origin) pair must fold to the same value
    // whether or not core/hash.js was evaluated in that realm first. The old
    // fallback was a CSPRNG draw, so the two realms answered differently.
    const withHash = saltRealm({ ss_salt: longSalt });
    new Function('globalThis', 'chrome', h.read('core/hash.js'))(withHash.box, undefined);
    const foldedWithHash = await withHash.box.ssGetSalt('https://b.test');
    const withoutHash = saltRealm({ ss_salt: longSalt });
    const foldedWithoutHash = await withoutHash.box.ssGetSalt('https://b.test');
    h.assert('IP-04: the per-origin salt is the same fold with or without core/hash.js',
      /^[0-9a-f]{32}$/.test(foldedWithHash) && foldedWithHash === foldedWithoutHash,
      'with hash ' + foldedWithHash + ' / without ' + foldedWithoutHash);
    const otherOrigin = await withoutHash.box.ssGetSalt('https://c.test');
    h.assert('IP-04: the fold still separates two origins',
      otherOrigin !== foldedWithoutHash && /^[0-9a-f]{32}$/.test(otherOrigin),
      'both origins folded to ' + foldedWithoutHash);
  }

  // -------------------------------------------------------------------------
  // IP-05: the per-origin override path truncates integer-only keys, exactly
  // like the normalize/validate copies do.
  // -------------------------------------------------------------------------
  const truncOverride = merge(baseConfig, { kdfIterations: 1000.9 }).config.kdfIterations;
  h.assert('IP-05: a per-origin kdfIterations override is truncated, not clamped to a fraction',
    truncOverride === 1000,
    'the override reached the KDF as ' + String(truncOverride));
  const truncGlobal = sandbox.ssNormalizeConfig({ kdfIterations: 1000.9 }).kdfIterations;
  h.assert('IP-05: the global path and the override path now agree on the same value',
    truncGlobal === truncOverride,
    'global ' + String(truncGlobal) + ' / override ' + String(truncOverride));

  // -------------------------------------------------------------------------
  // IP-08: the configured magnitude scales the amount of work the jitter path
  // does. One PRNG draw either way, so the seeded stream is unchanged.
  // -------------------------------------------------------------------------
  {
    const jitterRealm = (ms) => {
      const box = h.loadCore('core/timing.js', {});
      box.ssTimingUtils.init(() => 0.5, { timingJitter: ms });
      return box;
    };
    const small = jitterRealm(1);
    const large = jitterRealm(20);
    const smallWork = small.ssTimingUtils.randomDelaySync();
    const largeWork = large.ssTimingUtils.randomDelaySync();
    h.assert('IP-08: timingJitter 1 and 20 produce different amounts of work',
      small.ssTimingUtils.magnitude() === 1 && large.ssTimingUtils.magnitude() === 20 &&
        typeof smallWork === 'number' && typeof largeWork === 'number' && largeWork > smallWork,
      'magnitude 1 -> ' + String(smallWork) + ', magnitude 20 -> ' + String(largeWork));
  h.assert('IP-08: executionJitter scales the same way',
      large.ssTimingUtils.executionJitter() > small.ssTimingUtils.executionJitter(),
      'the execution path ignored the magnitude');
  }

  // -------------------------------------------------------------------------
  // IP-13: a profile preset applies to the keys the store still holds at their
  // schema default; an explicit value always wins.
  // -------------------------------------------------------------------------
  {
    const defaults = sandbox.ssConfigSchema.defaults;
    const preset = sandbox.ssConfigSchema.presets.maximum;
    const storedAtDefaults = { profile: 'maximum' };
    Object.keys(preset).forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(defaults, k)) storedAtDefaults[k] = defaults[k];
    });
    const applied = sandbox.ssNormalizeConfig(storedAtDefaults);
    h.assert('IP-13: a stored profile re-applies to keys still at their default',
      applied.canvasNoiseStrength === preset.canvasNoiseStrength,
      'canvasNoiseStrength stayed ' + String(applied.canvasNoiseStrength) +
        ', preset says ' + String(preset.canvasNoiseStrength));
    const explicit = sandbox.ssNormalizeConfig(
      Object.assign({ profile: 'maximum' }, storedAtDefaults, { canvasNoiseStrength: 7 })
    );
    h.assert('IP-13: an explicit non-default value still beats the preset',
      explicit.canvasNoiseStrength === 7,
      'the preset overwrote an explicit choice: ' + String(explicit.canvasNoiseStrength));
    const noProfile = sandbox.ssNormalizeConfig({ canvasNoiseStrength: defaults.canvasNoiseStrength });
    h.assert('IP-13: without a profile nothing is re-applied',
      noProfile.canvasNoiseStrength === defaults.canvasNoiseStrength,
      'a preset leaked into a config with no profile');

    // IMPROVEMENTS-C5: the preset's only nested key is `webrtcMode`, and Options
    // always persists the whole `webrtc` group - so the fold-target guard used to
    // skip it unconditionally and both `light` and `maximum` left the WebRTC
    // policy untouched.
    const nestedDefault = defaults.webrtc.mode;
    const atNestedDefault = sandbox.ssNormalizeConfig(
      { profile: 'maximum', webrtc: { mode: nestedDefault } });
    h.assert('IMPROVEMENTS-C5: a profile applies its nested key at the nested default',
      atNestedDefault.webrtc && atNestedDefault.webrtc.mode === preset.webrtcMode,
      'webrtc.mode stayed ' + JSON.stringify(atNestedDefault.webrtc &&
        atNestedDefault.webrtc.mode) + ', preset says ' + String(preset.webrtcMode));
    const explicitNested = sandbox.ssNormalizeConfig(
      { profile: 'maximum', webrtc: { mode: 'off' } });
    h.assert('IMPROVEMENTS-C5: an explicit nested value still beats the profile',
      explicitNested.webrtc && explicitNested.webrtc.mode === 'off',
      'the profile overwrote an explicit nested choice: ' +
        JSON.stringify(explicitNested.webrtc && explicitNested.webrtc.mode));
    const lightNested = sandbox.ssNormalizeConfig(
      { profile: 'light', webrtc: { mode: nestedDefault } });
    h.assert('IMPROVEMENTS-C5: the light profile reaches the nested WebRTC policy too',
      lightNested.webrtc && lightNested.webrtc.mode ===
        sandbox.ssConfigSchema.presets.light.webrtcMode,
      'webrtc.mode stayed ' + JSON.stringify(lightNested.webrtc &&
        lightNested.webrtc.mode));
  }

  // -------------------------------------------------------------------------
  // IP-14: `ssConfigVersion` is a positive integer or it is dropped.
  // -------------------------------------------------------------------------
  [0, -3, 1.7, '2', null].forEach((bad) => {
    const result = sandbox.ssValidateConfig({ ssConfigVersion: bad });
    h.assert('IP-14: ssConfigVersion ' + JSON.stringify(bad) + ' is dropped',
      result.dropped.indexOf('ssConfigVersion') !== -1,
      'kept as ' + JSON.stringify(result.valid.ssConfigVersion));
  });
  const goodVersion = sandbox.ssValidateConfig({ ssConfigVersion: 2 });
  h.assert('IP-14: a positive integer version survives validation',
    goodVersion.valid.ssConfigVersion === 2 && goodVersion.dropped.length === 0,
    JSON.stringify(goodVersion));

  // -------------------------------------------------------------------------
  // IP-17: the patch guard never throws on a value it cannot inspect.
  // -------------------------------------------------------------------------
  {
    const stealthBox = h.loadCore('core/stealth.js', {});
    const guard = stealthBox.ssStealth.isPatched;
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    let threw = null;
    let answer = null;
    try {
      answer = [guard(null), guard(undefined), guard(42), guard('str'), guard(Object.create(null)), guard(proxy)];
    } catch (e) {
      threw = e;
    }
    h.assert('IP-17: isPatched answers false instead of throwing on an uninspectable value',
      threw === null && answer !== null && answer.every((v) => v === false),
      threw ? 'threw: ' + String(threw) : JSON.stringify(answer));
  }

  // -------------------------------------------------------------------------
  // BUG-28: a legacy per-surface flag must not be able to disable a surface
  // that no control can re-enable.
  //
  // enableCanvasNoise / enableWebGLMasking / enableAudioNoise used to be schema
  // keys with a default, written by the preset tables and honoured by each hook
  // through its own `=== false` early return - while no GROUPS entry rendered a
  // control for them. A stored or imported `enableCanvasNoise: false` therefore
  // turned canvas spoofing off on every origin with no way back from the UI, and
  // the Surfaces master read "on" while the hook had already returned.
  //
  // The fix is a read-time fold in core/config.ts (LEGACY_FLAG_MAP): an explicit
  // legacy value is copied into its enable<X>Protection master, the legacy name
  // is deleted, and only a value that DISAGREED with a stored master is
  // reported. These assertions execute the real normaliser.
  // -------------------------------------------------------------------------
  const legacyCanvasOnly = sandbox.ssNormalizeConfig({ enableCanvasNoise: false });
  h.assert('BUG-28: a legacy canvas flag is folded into its master',
    legacyCanvasOnly.enableCanvasProtection === false &&
    legacyCanvasOnly.enableCanvasNoise === undefined,
    JSON.stringify(legacyCanvasOnly));

  const legacyAll = sandbox.ssNormalizeConfig({
    enableCanvasNoise: false, enableWebGLMasking: false, enableAudioNoise: false });
  h.assert('BUG-28: every legacy surface flag folds and leaves one key per surface',
    legacyAll.enableCanvasProtection === false &&
    legacyAll.enableWebGlProtection === false &&
    legacyAll.enableAudioProtection === false &&
    !('enableCanvasNoise' in legacyAll) && !('enableWebGLMasking' in legacyAll) &&
    !('enableAudioNoise' in legacyAll),
    JSON.stringify(legacyAll));

  const legacyValidated = sandbox.ssValidateConfig(legacyAll);
  h.assert('BUG-28: the folded config validates clean, so a save cannot toast a dropped key',
    legacyValidated.dropped.length === 0 &&
    legacyValidated.valid.enableCanvasProtection === false,
    'dropped: ' + JSON.stringify(legacyValidated.dropped));

  const legacyBeatenByMaster = sandbox.ssValidateConfig(
    sandbox.ssNormalizeConfig({ enableCanvasNoise: false, enableCanvasProtection: true }));
  h.assert('BUG-28: a stored master wins over the legacy alias and the clash is reported',
    legacyBeatenByMaster.valid.enableCanvasProtection === true &&
    legacyBeatenByMaster.valid.enableCanvasNoise === undefined &&
    legacyBeatenByMaster.dropped.indexOf('enableCanvasNoise') !== -1,
    JSON.stringify(legacyBeatenByMaster));

  const legacyAgreeing = sandbox.ssValidateConfig(
    sandbox.ssNormalizeConfig({ enableCanvasNoise: true, enableCanvasProtection: true }));
  h.assert('BUG-28: a legacy flag that repeats its master is migrated without a report',
    legacyAgreeing.dropped.length === 0 && legacyAgreeing.valid.enableCanvasProtection === true,
    'an ordinary save would toast "Dropped invalid keys": ' + JSON.stringify(legacyAgreeing.dropped));

  h.assert('BUG-28: the legacy names are no longer schema keys',
    !Object.prototype.hasOwnProperty.call(sandbox.ssFlatDefaults, 'enableCanvasNoise') &&
    !Object.prototype.hasOwnProperty.call(sandbox.ssFlatDefaults, 'enableWebGLMasking') &&
    !Object.prototype.hasOwnProperty.call(sandbox.ssFlatDefaults, 'enableAudioNoise'),
    'a schema default no control renders is a default the engine can read behind the UI');

  h.assert('BUG-28: no preset reintroduces a legacy key',
    ['light', 'balanced', 'maximum'].every((preset) =>
      !Object.keys(sandbox.ssConfigSchema.presets[preset] || {}).some((key) =>
        key === 'enableCanvasNoise' || key === 'enableWebGLMasking' || key === 'enableAudioNoise')),
    'a preset key the schema does not declare is dropped on the save that applied it');

  // BUG-28: the hooks read the master and NOTHING else. The fold runs on the one
  // path that builds a config (ssLoadConfig), so a hook that also honoured the
  // legacy key would be exactly the invisible override this item exists to
  // close - and the MAIN-world completeness check would refuse every real
  // payload, because the schema no longer produces the legacy names.
  const legacySurfaceKeys = ['enableCanvasNoise', 'enableWebGLMasking', 'enableAudioNoise'];
  const hookReads = ['content/hooks_canvas.js', 'content/hooks_webgl.js', 'content/hooks_audio.js']
    .map((rel) => ({ rel: rel, src: h.read(rel) }));
  const hookOffenders = hookReads
    .filter((entry) => legacySurfaceKeys.some((key) => entry.src.indexOf('config?.' + key) !== -1 ||
      entry.src.indexOf('config.' + key) !== -1))
    .map((entry) => entry.rel);
  h.assert('BUG-28: no hook gates a surface on a folded-away legacy flag',
    hookOffenders.length === 0, 'still reading a legacy key: ' + hookOffenders.join(', '));
  h.assert('BUG-28: the hooks gate on the enable<X>Protection masters',
    hookReads.every((entry) => entry.src.indexOf('enable') !== -1) &&
    hookReads[0].src.indexOf('enableCanvasProtection') !== -1 &&
    hookReads[1].src.indexOf('enableWebGlProtection') !== -1 &&
    hookReads[2].src.indexOf('enableAudioProtection') !== -1,
    'a hook lost its master gate');

  // The MAIN world refuses a payload missing any of its own boolean list, so a
  // key the schema stopped producing is a key that kills the whole page world -
  // which is exactly what happened when the retired flags left the schema while
  // the injector still required them. Pin the two lists against each other.
  // The injector source is read through the suite's own `read`, which resolves
  // runtime paths inside build/ - the text Chrome actually loads.
  const injectorBooleanSrc = h.read('content/page_world_injector.js');
  const listStart = injectorBooleanSrc.indexOf('const CONFIG_BOOLEAN_KEYS');
  const listEnd = injectorBooleanSrc.indexOf('];', listStart);
  const injectorBooleanKeys = listStart === -1 || listEnd === -1 ? [] : Array.from(
    injectorBooleanSrc.slice(listStart, listEnd).matchAll(/'([A-Za-z][A-Za-z0-9]*)'/g), (m) => m[1]);
  const flat = sandbox.ssFlatDefaults;
  const unknownInjectorKeys = injectorBooleanKeys.filter((key) =>
    !Object.prototype.hasOwnProperty.call(flat, key) &&
    typeof sandbox.ssValidateConfig({ [key]: true }).valid[key] !== 'boolean');
  h.assert('BUG-28: every boolean the page world REQUIRES is a schema key',
    injectorBooleanKeys.length >= 20 && unknownInjectorKeys.length === 0,
    'the completeness check would refuse every payload over: ' + unknownInjectorKeys.join(', '));

  // -------------------------------------------------------------------------
  // BUG-07: legacy WebRTC booleans must materialize the tri-state before the
  // schema defaults are merged, and an explicit valid mode still wins.
  // -------------------------------------------------------------------------
  {
    const loadStored = async (stored) => {
      const chrome = {
        runtime: { lastError: undefined, sendMessage: () => Promise.resolve({ success: true }) },
        storage: {
          local: { get: (keys, cb) => { cb({ ssConfig: JSON.parse(JSON.stringify(stored)) }); }, set: (items, cb) => { if (cb) cb(); } },
          sync: { get: (keys, cb) => { cb({}); }, set: (items, cb) => { if (cb) cb(); }, remove: (keys, cb) => { if (cb) cb(); } },
          onChanged: { addListener: () => {} }
        }
      };
      const box: any = { location: { protocol: 'chrome-extension:' } };
      new Function('globalThis', 'chrome', 'location', h.read('core/config-schema.js'))(box, chrome, box.location);
      new Function('globalThis', 'chrome', 'location', h.read('core/config.js'))(box, chrome, box.location);
      return await box.ssLoadConfig();
    };
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['BUG-07: nested forceRelay alone materializes relay-only', { webrtc: { forceRelay: true } }, 'relay-only'],
      ['BUG-07: nested blockIPLeak:false alone materializes off', { webrtc: { blockIPLeak: false } }, 'off'],
      ['BUG-07: forceRelay wins over blockIPLeak:false', { webrtc: { forceRelay: true, blockIPLeak: false } }, 'relay-only'],
      ['BUG-07: flat forceRelay alone materializes relay-only', { forceRelay: true }, 'relay-only'],
      ['BUG-07: flat blockIPLeak:false alone materializes off', { blockIPLeak: false }, 'off'],
      ['BUG-07: explicit nested mode wins over legacy booleans', { webrtc: { mode: 'off', forceRelay: true } }, 'off'],
      ['BUG-07: explicit flat mode wins over legacy booleans', { webrtcMode: 'off', forceRelay: true }, 'off'],
      ['BUG-07: explicit phantom flat mode wins over legacy booleans', { mode: 'relay-only', blockIPLeak: false }, 'relay-only']
    ];
    for (const [label, stored, want] of cases) {
      const live = await loadStored(stored);
      h.assert(label, !!live.webrtc && live.webrtc.mode === want,
        'stored ' + JSON.stringify(stored) + ' -> ' + JSON.stringify(live.webrtc));
    }
    const preset = await loadStored({ profile: 'light', forceRelay: true });
    h.assert('BUG-07: a stored legacy policy beats a preset-generated default',
      preset.webrtc && preset.webrtc.mode === 'relay-only',
      JSON.stringify(preset.webrtc));
  }

  // -------------------------------------------------------------------------
  // BUG-11: normalize and flatten share one precedence rule, and the
  // normalize -> validate pipeline is idempotent.
  // -------------------------------------------------------------------------
  {
    const flatten = sandbox.ssFlattenConfig;
    const nestedWins = flatten({
      webrtc: { mode: 'relay-only', blockIPLeak: false, forceRelay: false },
      webrtcMode: 'off', mode: 'off', blockIPLeak: true, forceRelay: true
    });
    h.assert('BUG-11: flatten lets a stored nested webrtc group outrank stale flat aliases',
      nestedWins.webrtcMode === 'relay-only' && nestedWins.mode === 'relay-only' &&
      nestedWins.blockIPLeak === false && nestedWins.forceRelay === false,
      JSON.stringify(nestedWins));
    const flatOnly = flatten({ webrtcMode: 'relay-only', mode: 'relay-only' });
    h.assert('BUG-11: flatten keeps a flat-only valid mode',
      flatOnly.webrtcMode === 'relay-only' && flatOnly.mode === 'relay-only',
      JSON.stringify(flatOnly));
    const legacyFlat = flatten({ forceRelay: true });
    h.assert('BUG-11: flatten materializes the legacy policy like normalize does',
      legacyFlat.webrtcMode === 'relay-only' && legacyFlat.mode === 'relay-only',
      JSON.stringify(legacyFlat));

    const samples: Array<Record<string, unknown>> = [
      {},
      { profile: 'light' },
      { profile: 'maximum' },
      { profile: 'maximum', webrtc: { mode: 'off' } },
      { profile: 'maximum', webrtc: { mode: 'block-host-srflx' } },
      { profile: 'light', webrtc: { mode: 'off' }, webrtcMode: 'off' },
      { webrtcMode: 'relay-only' },
      { mode: 'relay-only' },
      { forceRelay: true },
      { blockIPLeak: false },
      { webrtc: { forceRelay: true }, mode: 'off' },
      { webrtc: { mode: 'relay-only' }, webrtcMode: 'off' },
      { webrtc: { mode: 'nope' } },
      { enableCanvasNoise: false, canvasNoiseStrength: 99 },
      { profile: 'maximum', canvasNoiseStrength: 7, timingJitter: true },
      { webrtcMode: 'nope', mode: 'relay-only' }
    ];
    const idempotenceFailures: string[] = [];
    const parityFailures: string[] = [];
    for (const raw of samples) {
      const n1 = sandbox.ssNormalizeConfig(raw);
      const v1 = sandbox.ssValidateConfig(n1);
      const n2 = sandbox.ssNormalizeConfig(JSON.parse(JSON.stringify(v1.valid)));
      const v2 = sandbox.ssValidateConfig(n2);
      if (JSON.stringify(v2.valid) !== JSON.stringify(v1.valid) || v2.dropped.length !== 0) {
        idempotenceFailures.push(JSON.stringify(raw) + ' -> ' + JSON.stringify(v1.valid) + ' -> ' + JSON.stringify(v2.valid) + ' dropped ' + JSON.stringify(v2.dropped));
      }
      const flatNorm = flatten(v1.valid);
      const wantMode = v1.valid.webrtc && v1.valid.webrtc.mode;
      if (wantMode !== undefined) {
        if (flatNorm.webrtcMode !== wantMode || flatNorm.mode !== wantMode) {
          parityFailures.push(JSON.stringify(raw) + ' normalize=' + wantMode + ' flatten=' + JSON.stringify({ webrtcMode: flatNorm.webrtcMode, mode: flatNorm.mode }));
        }
      } else if (flatNorm.webrtcMode !== undefined || flatNorm.mode !== undefined) {
        parityFailures.push(JSON.stringify(raw) + ' normalize kept no mode but flatten emitted ' + JSON.stringify({ webrtcMode: flatNorm.webrtcMode, mode: flatNorm.mode }));
      }
    }
    h.assert('BUG-11: normalize -> validate is idempotent across presets, aliases and legacy flags',
      idempotenceFailures.length === 0, idempotenceFailures.slice(0, 3).join(' | '));
    h.assert('BUG-11: flatten(normalized) reports the same WebRTC policy normalize chose',
      parityFailures.length === 0, parityFailures.slice(0, 3).join(' | '));
  }

  // -------------------------------------------------------------------------
  // BUG-09: a frame's per-origin overrides live on the one ssConfig object and
  // are re-applied when a global config change reloads it.
  // -------------------------------------------------------------------------
  {
    const stored: Record<string, any> = {
      persona: 'mac', canvasNoiseStrength: 2, webrtc: { mode: 'off', blockIPLeak: true, forceRelay: false }
    };
    let listener = null;
    const chrome = {
      runtime: { lastError: undefined, sendMessage: () => Promise.resolve({ success: true }) },
      storage: {
        local: {
          get: (keys, cb) => { cb({ ssConfig: JSON.parse(JSON.stringify(stored)) }); },
          set: (items, cb) => { if (items.ssConfig) Object.assign(stored, items.ssConfig); if (cb) cb(); }
        },
        sync: { get: (keys, cb) => { cb({}); }, set: (items, cb) => { if (cb) cb(); }, remove: (keys, cb) => { if (cb) cb(); } },
        onChanged: { addListener: (fn) => { listener = fn; } }
      }
    };
    const box: any = { location: { protocol: 'chrome-extension:' } };
    new Function('globalThis', 'chrome', 'location', h.read('core/config-schema.js'))(box, chrome, box.location);
    new Function('globalThis', 'chrome', 'location', h.read('core/config.js'))(box, chrome, box.location);
    const live = await box.ssLoadConfig();
    h.assert('BUG-09: the live ssConfig identity survives the first load',
      live === box.ssConfig && live.persona === 'mac' && live.canvasNoiseStrength === 2,
      JSON.stringify({ same: live === box.ssConfig, persona: live.persona, strength: live.canvasNoiseStrength }));
    const report = box.ssSetOriginOverrides({
      persona: 'windows',
      noiseOverrides: { canvasNoiseStrength: 7, webrtc: { mode: 'relay-only' }, bogusOverride: 1 }
    });
    h.assert('BUG-09: ssSetOriginOverrides applies persona and noise overrides to the live object',
      report.config === live && live.persona === 'windows' && live.canvasNoiseStrength === 7 &&
      live.webrtc.mode === 'relay-only' &&
      report.applied.indexOf('canvasNoiseStrength') !== -1 && report.applied.indexOf('webrtc') !== -1 &&
      report.dropped.indexOf('bogusOverride') !== -1 && report.persona === 'windows',
      JSON.stringify({ report: report, live: { persona: live.persona, strength: live.canvasNoiseStrength, mode: live.webrtc.mode } }));
    // Simulate a global Options save landing while this frame is open: core's
    // storage.onChanged listener calls ssLoadConfig(), which must re-apply the
    // registered origin overrides before publishing in place.
    stored.persona = 'linux';
    stored.canvasNoiseStrength = 5;
    stored.webrtc = { mode: 'block-host-srflx', blockIPLeak: true, forceRelay: false };
    listener({ ssConfig: { oldValue: {}, newValue: JSON.parse(JSON.stringify(stored)) } }, 'local');
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    h.assert('BUG-09: a global config change keeps the frame’s overrides on the same live object',
      box.ssConfig === live && live.persona === 'windows' && live.canvasNoiseStrength === 7 &&
      live.webrtc.mode === 'relay-only',
      JSON.stringify({ persona: live.persona, strength: live.canvasNoiseStrength, mode: live.webrtc.mode }));
    box.ssSetOriginOverrides(null);
    await box.ssLoadConfig();
    h.assert('BUG-09: clearing the registration returns the frame to the stored global config',
      box.ssConfig === live && live.persona === 'linux' && live.canvasNoiseStrength === 5 &&
      live.webrtc.mode === 'block-host-srflx',
      JSON.stringify({ persona: live.persona, strength: live.canvasNoiseStrength, mode: live.webrtc.mode }));
    const pure = box.ssApplySiteOverrides({ persona: 'mac', canvasNoiseStrength: 2 }, { persona: 'nope', noiseOverrides: { canvasNoiseStrength: 99 } });
    h.assert('BUG-09: ssApplySiteOverrides validates the pin and clamps the override without mutating its base',
      pure.persona === null && pure.config.persona === 'mac' && pure.config.canvasNoiseStrength === 10 &&
      pure.config !== undefined,
      JSON.stringify(pure));
  }

  // -------------------------------------------------------------------------
  // BUG-12: the config memo key is canonical and collision-free.
  // -------------------------------------------------------------------------
  {
    let current: Record<string, any> = { a: 'b;c=string:d', canvasNoiseStrength: 2 };
    const chrome = {
      runtime: { lastError: undefined, sendMessage: () => Promise.resolve({ success: true }) },
      storage: {
        local: {
          get: (keys, cb) => { cb({ ssConfig: JSON.parse(JSON.stringify(current)) }); },
          set: (items, cb) => { if (cb) cb(); }
        },
        sync: { get: (keys, cb) => { cb({}); }, set: (items, cb) => { if (cb) cb(); }, remove: (keys, cb) => { if (cb) cb(); } },
        onChanged: { addListener: () => {} }
      }
    };
    const box: any = { location: { protocol: 'chrome-extension:' } };
    new Function('globalThis', 'chrome', 'location', h.read('core/config-schema.js'))(box, chrome, box.location);
    new Function('globalThis', 'chrome', 'location', h.read('core/config.js'))(box, chrome, box.location);
    let normalizes = 0;
    const realNormalize = box.ssNormalizeConfig;
    box.ssNormalizeConfig = function (value) { normalizes += 1; return realNormalize(value); };
    await box.ssLoadConfig();
    h.assert('BUG-12: first load normalises once', normalizes === 1, String(normalizes));
    // Old delimiter-joined revision: {a:'b;c=string:d'} and {a:'b',c:'d'} both
    // folded to "{a=string:b;c=string:d;}". The canonical key must separate them.
    current = { a: 'b', c: 'd', canvasNoiseStrength: 4 };
    const second = await box.ssLoadConfig();
    h.assert('BUG-12: values containing revision delimiters cannot collide with a different config',
      normalizes === 2 && second.canvasNoiseStrength === 4,
      JSON.stringify({ normalizes, strength: second.canvasNoiseStrength }));
    // Different key insertion order is the same config: canonical sorted keys
    // must reuse the memo instead of re-normalising.
    current = { canvasNoiseStrength: 4, c: 'd', a: 'b' };
    await box.ssLoadConfig();
    h.assert('BUG-12: key insertion order does not invalidate the canonical memo key',
      normalizes === 2, JSON.stringify({ normalizes }));
    // The old depth-capped key collapsed everything below depth 4 to "object".
    current = { nested: { b: { c: { d: { e: 1 } } } }, canvasNoiseStrength: 6 };
    await box.ssLoadConfig();
    current = { nested: { b: { c: { d: { e: 2 } } } }, canvasNoiseStrength: 8 };
    const deep = await box.ssLoadConfig();
    h.assert('BUG-12: a change deeper than the old depth cap still invalidates the memo',
      normalizes === 4 && deep.canvasNoiseStrength === 8,
      JSON.stringify({ normalizes, strength: deep.canvasNoiseStrength }));
  }

  // -------------------------------------------------------------------------
  // BUG-10: disabling sync removes the opted-in replica, and adoption cannot
  // overwrite a local save that landed while the sync read was in flight.
  // -------------------------------------------------------------------------
  {
    /**
     * Load core/config.js in an extension page with scriptable storage.
     * @param {{localReads?: Function[], syncSeed?: object|null}} options Recorder.
     * @returns {object} The loaded sandbox plus what the stub saw.
     */
    const syncBox = (options) => {
      const log = { listeners: [], removed: [], syncWrites: [], localWrites: [], localReads: 0 };
      let readIndex = 0;
      const chrome = {
        runtime: { lastError: undefined, sendMessage: () => Promise.resolve({ success: true }) },
        storage: {
          local: {
            get: (keys, cb) => {
              const index = readIndex++;
              log.localReads += 1;
              const reader = options.localReads && options.localReads[index];
              cb(reader ? reader() : {});
            },
            set: (items, cb) => { log.localWrites.push(items); if (cb) cb(); }
          },
          sync: {
            get: (keys, cb) => { cb(options.syncSeed ? { ssConfig: options.syncSeed } : {}); },
            set: (items, cb) => { log.syncWrites.push(items); if (cb) cb(); },
            remove: (keys, cb) => { log.removed.push(keys); if (cb) cb(); }
          },
          onChanged: { addListener: (fn) => { log.listeners.push(fn); } }
        }
      };
      const box: any = { location: { protocol: 'chrome-extension:' } };
      new Function('globalThis', 'chrome', 'location', h.read('core/config-schema.js'))(box, chrome, box.location);
      new Function('globalThis', 'chrome', 'location', h.read('core/config.js'))(box, chrome, box.location);
      return { box, log };
    };

    const optOut = syncBox({ syncSeed: { syncConfig: true, profile: 'light' } });
    optOut.log.listeners[0]({
      ssConfig: {
        oldValue: { syncConfig: true, profile: 'light' },
        newValue: { syncConfig: false, profile: 'light' }
      }
    }, 'local');
    h.assert('BUG-10: an explicit sync opt-out removes the synced replica',
      optOut.log.removed.length === 1 && optOut.log.removed[0] === 'ssConfig' &&
      optOut.log.syncWrites.length === 0,
      JSON.stringify(optOut.log));
    const unrelated = syncBox({ syncSeed: { syncConfig: true } });
    unrelated.log.listeners[0]({ ssConfig: { oldValue: {}, newValue: { profile: 'maximum' } } }, 'local');
    h.assert('BUG-10: a change that was never opted in does not touch the synced store',
      unrelated.log.removed.length === 0 && unrelated.log.syncWrites.length === 0,
      JSON.stringify(unrelated.log));

    const racedSave = syncBox({
      syncSeed: { syncConfig: true, profile: 'light' },
      localReads: [() => ({}), () => ({ ssConfig: { profile: 'maximum', canvasNoiseStrength: 9 } })]
    });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    h.assert('BUG-10: a local save that lands during the sync read is not overwritten',
      racedSave.log.localWrites.length === 0,
      JSON.stringify(racedSave.log.localWrites));

    const racedReset = syncBox({
      syncSeed: { syncConfig: true, profile: 'light' },
      localReads: [() => ({}), () => ({ ssConfigResetAt: '2026-01-02T03:04:05.000Z' })]
    });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    h.assert('BUG-10: a reset marker that lands during the sync read vetoes adoption',
      racedReset.log.localWrites.length === 0,
      JSON.stringify(racedReset.log.localWrites));

    const normal = syncBox({
      syncSeed: { syncConfig: true, profile: 'maximum' },
      localReads: [() => ({}), () => ({})]
    });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    h.assert('BUG-10: a fresh device still adopts a replica that opted in',
      normal.log.localWrites.length === 1 &&
      normal.log.localWrites[0].ssConfig.profile === 'maximum',
      JSON.stringify(normal.log.localWrites));
  }

  // -------------------------------------------------------------------------
  // BUG-13: a transient salt read error never mints or overwrites a salt, and
  // a global salt change evicts cached derived scoped salts.
  // -------------------------------------------------------------------------
  {
    const validSalt = 'a'.repeat(32);
    const makeSaltRealm = (options) => {
      const store: Record<string, string> = Object.assign({}, options.store || {});
      const writes: Array<Record<string, string>> = [];
      const listeners: Function[] = [];
      const warns: string[] = [];
      let reads = 0;
      let randomCalls = 0;
      const stub: any = {
        runtime: {
          lastError: undefined,
          sendMessage: (msg, cb) => { if (typeof cb === 'function') cb(undefined); }
        },
        storage: {
          local: {
            get: (keys, cb) => {
              reads += 1;
              const behavior = options.read ? options.read(reads) : null;
              if (behavior && behavior.error) {
                stub.runtime.lastError = { message: behavior.error };
                cb({});
                stub.runtime.lastError = undefined;
                return;
              }
              const out: Record<string, string> = {};
              (keys || []).forEach((k) => { if (store[k] !== undefined) out[k] = store[k]; });
              cb(out);
            },
            set: (obj, cb) => {
              const behavior = options.write ? options.write() : null;
              if (behavior && behavior.error) {
                stub.runtime.lastError = { message: behavior.error };
                cb();
                stub.runtime.lastError = undefined;
                return;
              }
              writes.push(obj); Object.assign(store, obj); if (cb) cb();
            }
          },
          onChanged: { addListener: (fn) => { listeners.push(fn); } }
        }
      };
      const box: any = {
        crypto: {
          getRandomValues: (arr) => {
            randomCalls += 1;
            for (let i = 0; i < arr.length; i++) arr[i] = 0x11111111 + i;
            return arr;
          }
        }
      };
      const quietConsole = { log: () => {}, warn: (...args) => { warns.push(args.map(String).join(' ')); }, error: () => {} };
      new Function('globalThis', 'chrome', 'console', h.read('core/salts.js'))(box, stub, quietConsole);
      return { box, store, writes, listeners, warns, randomCalls: () => randomCalls, reads: () => reads };
    };

    const retried = makeSaltRealm({
      store: { ss_salt: validSalt },
      read: (n) => (n === 1 ? { error: 'storage busy' } : null)
    });
    const retriedSalt = await retried.box.ssGetSalt();
    h.assert('BUG-13: one transient read error is retried, not treated as an absent salt',
      retriedSalt === validSalt && retried.writes.length === 0 && retried.randomCalls() === 0 &&
      retried.reads() >= 2,
      JSON.stringify({ salt: retriedSalt, writes: retried.writes.length, random: retried.randomCalls(), reads: retried.reads() }));

    const failing = makeSaltRealm({
      store: { ss_salt: validSalt },
      read: () => ({ error: 'storage busy' })
    });
    let failure: any = null;
    let minted: any = null;
    try {
      minted = await failing.box.ssGetSalt();
    } catch (e) {
      failure = e;
    }
    h.assert('BUG-13: a persistent read error fails the load without minting or overwriting the salt',
      minted === null && failure && failure.name === 'SsSaltReadError' &&
      failing.writes.length === 0 && failing.randomCalls() === 0 && failing.store.ss_salt === validSalt,
      JSON.stringify({ minted, error: failure && String(failure), writes: failing.writes.length, random: failing.randomCalls(), stored: failing.store.ss_salt }));
    h.assert('BUG-13: the read failure is reported once on the console',
      failing.warns.some((line) => line.indexOf('refusing to mint') !== -1),
      JSON.stringify(failing.warns));

    const failClosedSalt = makeSaltRealm({
      store: {},
      write: () => ({ error: 'QUOTA_BYTES quota exceeded' })
    });
    failClosedSalt.box.ssConfig = { failClosedOnStorageError: true };
    let saltWriteError: any = null;
    try {
      await failClosedSalt.box.ssGetSalt('https://closed.test');
    } catch (e) {
      saltWriteError = e;
    }
    h.assert('F03: fail-closed mode refuses an unpersisted salt instead of using it in memory',
      !!saltWriteError && saltWriteError.name === 'SsSaltWriteError' &&
      failClosedSalt.writes.length === 0 && Object.keys(failClosedSalt.store).length === 0,
      JSON.stringify({ error: saltWriteError && String(saltWriteError), store: failClosedSalt.store }));

    const scopedFailing = makeSaltRealm({
      store: { ss_salt: validSalt },
      read: () => ({ error: 'storage busy' })
    });
    let scopedFailure: any = null;
    try { await scopedFailing.box.ssGetSalt('https://a.test'); } catch (e) { scopedFailure = e; }
    h.assert('BUG-13: a scoped salt request also fails rather than minting on a read error',
      !!scopedFailure && scopedFailing.writes.length === 0 && scopedFailing.randomCalls() === 0 &&
      Object.keys(scopedFailing.store).length === 1,
      JSON.stringify({ error: scopedFailure && String(scopedFailure), writes: scopedFailing.writes.length, store: scopedFailing.store }));

    const globalChange = makeSaltRealm({ store: { ss_salt: validSalt } });
    const before = await globalChange.box.ssGetSalt('https://a.test');
    const nextGlobal = 'b'.repeat(32);
    globalChange.store.ss_salt = nextGlobal;
    globalChange.listeners[0]({ ss_salt: { oldValue: validSalt, newValue: nextGlobal } }, 'local');
    const after = await globalChange.box.ssGetSalt('https://a.test');
    const fresh = await makeSaltRealm({ store: { ss_salt: nextGlobal } }).box.ssGetSalt('https://a.test');
  h.assert('BUG-13: a global salt change evicts cached derived scoped salts',
      before !== after && after === fresh,
      JSON.stringify({ before, after, fresh }));
  }
}
