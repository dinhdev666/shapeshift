// WS-C suite: the options page (the "control room").
//
// The options page is a DOM controller: it cannot be imported into node as a
// module, so the assertions below fall into two kinds, and both are deliberate.
//
//   1. Behaviour assertions. The pure or self-contained parts of options.js -
//      the storage helpers, the reset path, the import envelope, the config
//      diff and the per-group restore - are sliced out of the real file and
//      executed against a fake `chrome` and fake globals. Those assertions fail
//      when the logic breaks, not when a comment moves.
//   2. Source assertions. Everything that needs a live DOM (row building, event
//      wiring, the CSS cascade) is pinned on the behaviour-bearing token - the
//      selector, the storage area, the API call - never on a vague substring.
//
// Write scope: this file and options/* only.
export const name = 'options page';

/**
 * Return the text between two markers, or '' when either is missing.
 * @param {string} source - File contents.
 * @param {string} start - Marker the slice begins after.
 * @param {string} end - Marker the slice ends before.
 * @returns {string} The slice, or '' when a marker is absent.
 */
function sliceBetween (source, start, end) {
  const from = source.indexOf(start);
  if (from === -1) return '';
  const to = source.indexOf(end, from + start.length);
  if (to === -1) return '';
  return source.slice(from + start.length, to);
}

/**
 * Run the WS-C assertions.
 * @param {{assert: Function, section: Function, read: Function, loadCore: Function}} h
 *   Host harness: assert(label, cond, detail), section(name), read(relPath),
 *   loadCore(relPath, sandbox).
 * @returns {Promise<void>} Resolves when every assertion has been recorded.
 */
export async function run (h) {
  h.section(name);

  const js = h.read('options/options.js');
  const css = h.read('options/options.css');
  const html = h.read('options/options.html');
  const popup = h.read('popup/popup.js');
  const popupHtml = h.read('popup/popup.html');
  // The helpers the two write surfaces share, in the module both pages load.
  const sharedSource = h.read('ui/site-settings.js');
  // A sandbox of its own: loadCore returns the object it evaluated into, and the
  // inline suite loads the same file, so reusing its sandbox would let a mutation
  // here leak into another section.
  const schema: any = h.loadCore('core/config-schema.js');

  // -------------------------------------------------------------------------
  // BUG-02: the Overview score must count the keys the Surfaces pane renders.
  //
  // IMPROVEMENTS-B6: the ordered surface list has ONE definition, in
  // core/config-schema.js (`ssConfigSchema.surfaceKeys`), which both pages load
  // before their controllers. Options scores it directly and the popup maps its
  // label/icon table over it, so neither page owns an order any more. The
  // assertions below therefore read the schema list and hold both views to it:
  // a chip that is missing, extra or out of the canonical order still fails,
  // and neither controller may bring a literal list back.
  // -------------------------------------------------------------------------
  const schemaSurfaceKeys: string[] = (schema.ssConfigSchema && schema.ssConfigSchema.surfaceKeys) || [];
  h.assert('BUG-02 the schema publishes one ordered, unique surface list',
    schemaSurfaceKeys.length >= 10 &&
    new Set(schemaSurfaceKeys).size === schemaSurfaceKeys.length,
    'ssConfigSchema.surfaceKeys = ' + JSON.stringify(schemaSurfaceKeys));
  h.assert('BUG-02 options scores the schema list instead of its own copy',
    js.indexOf('globalThis.ssConfigSchema.surfaceKeys') !== -1 &&
    js.indexOf('const MODULE_KEYS = [') === -1,
    'the ordered list is declared in options/options.js again');
  h.assert('BUG-02 the popup takes its order from the schema list, not its own',
    popup.indexOf('globalThis.ssConfigSchema.surfaceKeys') !== -1 &&
    popup.indexOf('const MODULES = [') === -1,
    'the ordered list is declared in popup/popup.js again');
  const optionKeys = schemaSurfaceKeys;
  // The popup keeps the labels and icons; the table's key order is what the
  // suite compares, so a chip that is added, dropped or moved is visible here.
  const popupBlock = sliceBetween(popup, 'const MODULE_CHIPS = [', '\n];');
  const popupKeys = (popupBlock.match(/key: '([A-Za-z0-9_]+)'/g) || [])
    .map((token) => token.replace(/^key: '/, '').replace(/'$/, ''));
  h.assert('BUG-02 the popup chip table is a marked, parsable table',
    popupKeys.length >= 10 && popupKeys.length === (popupBlock.match(/label:/g) || []).length,
    'the chip table moved, so the assertions below would test nothing');
  h.assert('BUG-02 the Overview score is computed from a non-empty key list',
    optionKeys.length >= 10, 'MODULE_KEYS has ' + optionKeys.length + ' entries');
  h.assert('BUG-02 the schema surface keys are exactly the popup chip keys, in order',
    JSON.stringify(optionKeys) === JSON.stringify(popupKeys),
    'schema: ' + optionKeys.join(',') + ' | popup: ' + popupKeys.join(','));
  const legacyKeys = ['enableCanvasNoise', 'enableWebGLMasking', 'enableAudioNoise'];
  h.assert('BUG-02 the legacy switches are no longer scored',
    legacyKeys.every((key) => optionKeys.indexOf(key) === -1),
    legacyKeys.filter((key) => optionKeys.indexOf(key) !== -1).join(', '));
  const groupsAt = js.indexOf('const GROUPS = {');
  const groupsBody = groupsAt === -1 ? '' : js.slice(groupsAt, js.indexOf('\n};', groupsAt));
  const unrendered = optionKeys.filter((key) => groupsBody.indexOf("key: '" + key + "'") === -1);
  h.assert('BUG-02 every scored key is a control the Surfaces pane renders',
    unrendered.length === 0, 'not rendered: ' + unrendered.join(', '));

  // IMPROVEMENTS-B6: the popup list stopped at 13 of the schema's 18 surfaces, so
  // the hero percentage under-reported coverage and five surfaces had no chip.
  // The scored list and the chip list must cover every protection toggle the
  // schema declares - the same drift the storage / globals gates exist to stop.
  const protectionKeys = Object.keys(schema.ssConfigSchema.defaults)
    .filter((key) => /^enable[A-Za-z0-9]+(Protection|Resistance)$/.test(key) || key === 'enableNavigatorFuzz')
    .sort();
  const missingChips = protectionKeys.filter((key) => popupKeys.indexOf(key) === -1);
  h.assert('BUG-02 the popup chips cover every protection toggle the schema declares',
    missingChips.length === 0,
    'no chip for: ' + missingChips.join(', '));
  const missingScore = protectionKeys.filter((key) => optionKeys.indexOf(key) === -1);
  h.assert('BUG-02 the Overview score covers every protection toggle the schema declares',
    missingScore.length === 0,
    'not scored: ' + missingScore.join(', '));
  const unknownChips = popupKeys.filter((key) => protectionKeys.indexOf(key) === -1);
  h.assert('BUG-02 every popup chip names a real schema toggle',
    unknownChips.length === 0,
    'not a schema toggle: ' + unknownChips.join(', '));

  // -------------------------------------------------------------------------
  // BUG-03: the filter could never hide a row because .row sets `display: flex`.
  // -------------------------------------------------------------------------
  h.assert('BUG-03 .row[hidden] hides the row instead of being overridden',
    /\.row\[hidden\]\s*\{\s*display:\s*none;?\s*\}/.test(css),
    'the filter still cannot hide a row');
  h.assert('BUG-03 the [hidden] rule follows the .row rule that overrode it',
    css.indexOf('.row[hidden]') > css.indexOf('.row {'),
    'cascade order is reversed');
  h.assert('BUG-03 the filter writes `row.hidden` on .row elements',
    js.indexOf('row.hidden =') !== -1 && (js.match(/className = 'row';/g) || []).length >= 2,
    'a row type is not a .row element');

  // -------------------------------------------------------------------------
  // IMP-08 + BUG-01: execute the real storage helpers and the reset path.
  // -------------------------------------------------------------------------
  const helpersBlock = sliceBetween(js, '// --- storage helpers (IMP-08) begin ---', '// --- storage helpers (IMP-08) end ---');
  const perOriginBlock = sliceBetween(js, '// --- per-origin state (BUG-13, IMP-09) begin ---', '// --- per-origin state (BUG-13, IMP-09) end ---');
  const writeBlock = sliceBetween(js, '// --- config write path (IMP-08, FEAT-03) begin ---', '// --- config write path (IMP-08, FEAT-03) end ---');
  const resetBlock = sliceBetween(js, '// --- reset (BUG-01) begin ---', '// --- reset (BUG-01) end ---');
  // The delta helpers both write surfaces share, sliced out of the module both
  // pages load. writeSiteSettings() calls them, so every factory below that
  // compiles the Options blocks needs this block in scope.
  const sharedDeltasBlock = sliceBetween(sharedSource,
    '// --- site-settings delta (CORE-02) begin ---', '// --- site-settings delta (CORE-02) end ---');
  h.assert('IMP-08 the storage helpers are executable outside the browser',
    helpersBlock.length > 0 && perOriginBlock.length > 0 && writeBlock.length > 0 && resetBlock.length > 0,
    'the marked blocks are missing, so nothing below can run');

  /**
   * Build a fake chrome.storage with local and sync areas plus a call log.
   * @param {{failSet?: string, failRemove?: string, failMessage?: boolean}} [options] -
   *   failSet makes every set() report that chrome.runtime.lastError message,
   *   like a quota rejection; failRemove does the same for remove(), which the
   *   reset's area clear runs; failMessage makes sendMessage throw like a
   *   sleeping worker.
   * @returns {{chrome: object, state: object}} The stub and its backing state.
   */
  function makeChrome (options?) {
    const opts = options || {};
    const state: any = { local: {}, sync: {}, calls: [], messages: [] };
    const chromeStub: any = {
      runtime: {
        lastError: null,
        sendMessage: function (msg, cb) {
          state.messages.push(msg && msg.type);
          if (opts.failMessage) throw new Error('Could not establish connection');
          if (typeof cb === 'function') cb({ ok: true });
          return Promise.resolve({ ok: true });
        }
      },
      storage: { local: {}, sync: {} }
    };
    ['local', 'sync'].forEach((area) => {
      chromeStub.storage[area] = {
        get: function (keys, cb) { cb(state[area]); },
        set: function (items, cb) {
          state.calls.push(area + ':set:' + Object.keys(items).join(','));
          Object.assign(state[area], items);
          if (opts.failSet) chromeStub.runtime.lastError = { message: opts.failSet };
          cb();
          // Chrome clears lastError after the callback returns; mirror that so a
          // later successful call is not reported as a failure.
          chromeStub.runtime.lastError = null;
        },
        remove: function (keys, cb) {
          const list = Array.isArray(keys) ? keys : [keys];
          state.calls.push(area + ':remove:' + list.join(','));
          list.forEach((key) => { delete state[area][key]; });
          if (opts.failRemove) chromeStub.runtime.lastError = { message: opts.failRemove };
          cb();
          // Chrome clears lastError after the callback returns; mirror that so a
          // later successful call is not reported as a failure.
          chromeStub.runtime.lastError = null;
        }
      };
    });
    return { chrome: chromeStub, state: state };
  }

  // The reset path now rewrites the defaults through persistConfig, so the
  // factory assembles the real helper + per-origin + write + reset blocks and
  // runs them against the REAL core/config-schema.js and core/config.js. Every
  // assertion below therefore exercises the shipping normalize/validate chain,
  // not a stand-in for it.
  const coreSandbox: any = h.loadCore('core/config-schema.js');
  h.loadCore('core/config.js', coreSandbox);
  const resetFactory = new Function('chrome', 'toast', 'globalThis', 'DEFAULTS',
    sharedDeltasBlock + '\n' + helpersBlock + '\n' + perOriginBlock + '\n' + writeBlock + '\n' + resetBlock
    + '\nreturn { set: set, remove: remove, resetAllSettings: resetAllSettings,'
    + ' writeSiteSettings: writeSiteSettings, pauseEntry: pauseEntry,'
    + ' persistConfig: persistConfig, writeSiteSettingsLocally: writeSiteSettingsLocally,'
    + ' readSiteSettingsForWrite: readSiteSettingsForWrite, clearAllSiteSettings: clearAllSiteSettings,'
    + ' lastReadError: function () { return lastReadError; } };');

  /**
   * Build one executing copy of the real storage/reset blocks.
   * @param {object} chromeStub - Fake chrome from makeChrome().
   * @returns {object} The exported block functions.
   */
  function makeApi (chromeStub) {
    return resetFactory(chromeStub, function () {}, coreSandbox, coreSandbox.ssFlatDefaults || {});
  }

  const happy = makeChrome();
  happy.state.local.ssConfig = { canvasNoiseStrength: 9 };
  happy.state.sync.ssConfig = { canvasNoiseStrength: 9 };
  happy.state.local.ss_site_settings = { 'https://a.example': { enabled: false } };
  const resetApi = makeApi(happy.chrome);
  const resetResult = await resetApi.resetAllSettings();
  h.assert('BUG-01 the reset removes the stored ssConfig from chrome.storage.local',
    resetResult.local === true &&
    happy.state.calls.indexOf('local:remove:ssConfig') !== -1 &&
    happy.state.local.ssConfig.canvasNoiseStrength !== 9,
    JSON.stringify(happy.state.calls));
  h.assert('BUG-01 the reset clears ssConfig from the chrome.storage.sync mirror',
    resetResult.sync === true && !Object.prototype.hasOwnProperty.call(happy.state.sync, 'ssConfig'),
    'a signed-in profile re-adopts the old config and the reset reverts');
  h.assert('BUG-01 the reset writes an ISO ssConfigResetAt marker',
    typeof happy.state.local.ssConfigResetAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(happy.state.local.ssConfigResetAt),
    String(happy.state.local.ssConfigResetAt));
  h.assert('BUG-01 the reset also clears the per-origin site settings',
    !Object.prototype.hasOwnProperty.call(happy.state.local, 'ss_site_settings'),
    '"reset all" would leave the paused sites behind');
  h.assert('BUG-01 the reset leaves stamped defaults behind, not an empty store',
    resetResult.rewritten === true &&
    !!happy.state.local.ssConfig &&
    happy.state.local.ssConfig.ssConfigVersion === coreSandbox.ssConfigSchema.version &&
    happy.state.local.ssConfig.canvasNoiseStrength === coreSandbox.ssFlatDefaults.canvasNoiseStrength,
    JSON.stringify(happy.state.local.ssConfig && happy.state.local.ssConfig.ssConfigVersion));
  h.assert('BUG-01 the reset reports a sync mirror it could not clear',
    js.indexOf('the sync mirror could not be cleared') !== -1,
    'a failed sync clear still toasts "All settings restored to defaults"');

  h.assert('IMP-08 a rejected storage write resolves false',
    (await makeApi(makeChrome({ failSet: 'QUOTA_BYTES quota exceeded' }).chrome).set({ ssConfig: {} })) === false,
    'a quota failure is still reported as a success');
  h.assert('IMP-08 a successful storage write still resolves true',
    (await makeApi(makeChrome().chrome).set({ ssConfig: {} })) === true,
    'the helper now fails every write');
  h.assert('IMP-08 the save path reports a failed write instead of "Settings saved"',
    js.indexOf("storageFailureToast('Saving settings')") !== -1 &&
    js.indexOf('if (!result.ok)') !== -1,
    'the save handler still toasts success unconditionally');
  // IMP-08: set(), remove() and the reset's area clear differed only in the one
  // chrome.storage call - the try/catch, the lastError read inside the callback
  // and the resolve were three copies, so a fix to one could miss the others.
  // One helper now runs all three, so pin its shape and its remove path too.
  h.assert('IMP-08 the write boilerplate has one definition',
    (helpersBlock.match(/function runStorageWrite/g) || []).length === 1 &&
    (helpersBlock.match(/runStorageWrite\(function/g) || []).length === 2 &&
    resetBlock.indexOf('runStorageWrite(function') !== -1,
    'a storage write path carries its own try/catch again');
  h.assert('IMP-08 a rejected remove resolves false like a rejected set',
    (await makeApi(makeChrome({ failRemove: 'QUOTA_BYTES quota exceeded' }).chrome).remove(['ssConfig'])) === false,
    'a failed remove is still reported as a success');
  h.assert('IMP-08 a successful remove still resolves true',
    (await makeApi(makeChrome().chrome).remove(['ssConfig'])) === true,
    'the helper now fails every removal');
  const failedClear = await makeApi(makeChrome({ failRemove: 'QUOTA_BYTES quota exceeded' }).chrome).resetAllSettings();
  h.assert('IMP-08 the reset reports the stores it could not clear',
    failedClear.local === false && failedClear.sync === false,
    JSON.stringify(failedClear));

  // -------------------------------------------------------------------------
  // IMP-09: one helper, called from every ss_site_settings write.
  // -------------------------------------------------------------------------
  const siteWriteCalls = (js.match(/set\(\{ ss_site_settings/g) || []).length;
  h.assert('IMP-09 exactly one ss_site_settings write exists, inside the shared helper',
    siteWriteCalls === 1, 'raw writes: ' + siteWriteCalls);
  // The marker carries the `(`: `writeSiteSettingsLocally` also starts with the
  // helper's name, and a bare-prefix slice would test the local wrapper instead.
  const siteHelperBody = sliceBetween(js, 'async function writeSiteSettings(', '\n}\n');
  h.assert('IMP-09 the site-settings helper re-arms the rotation alarm',
    siteHelperBody.indexOf('notifyRotationConfigChanged()') !== -1 &&
    siteHelperBody.indexOf('lastSiteSettingsDropped') !== -1,
    'a rotation schedule saved here never arms its alarm');
  h.assert('IMP-09 the notification sends UPDATE_ROTATION_CONFIG to the worker',
    js.indexOf("chrome.runtime.sendMessage({ type: 'UPDATE_ROTATION_CONFIG' })") !== -1,
    'the message type the worker listens for is not sent');
  const helperCallSites = (js.match(/writeSiteSettings\(/g) || []).length;
  h.assert('IMP-09 every site-settings write path goes through that helper',
    helperCallSites >= 6, 'call sites: ' + helperCallSites);
  const notifyBody = sliceBetween(js, 'async function notifyRotationConfigChanged', '\n}\n');
  h.assert('IMP-09 a missing worker listener is swallowed rather than thrown',
    /catch \([A-Za-z_$][\w$]*\)/.test(notifyBody) && notifyBody.indexOf('return false;') !== -1,
    'a sleeping service worker would surface as an error');
  const siteApi = makeApi(makeChrome().chrome);
  const siteChrome = makeChrome();
  const siteApi2 = makeApi(siteChrome.chrome);
  h.assert('IMP-09 writing site settings really sends UPDATE_ROTATION_CONFIG',
    (await siteApi2.writeSiteSettings({ 'https://b.example': { enabled: false } })) === true &&
    siteChrome.state.messages.indexOf('UPDATE_ROTATION_CONFIG') !== -1 &&
    !!siteChrome.state.local.ss_site_settings,
    'the message the worker needs never leaves the page');
  h.assert('IMP-09 a dead message channel does not lose the site-settings write',
    (await makeApi(makeChrome({ failMessage: true }).chrome).writeSiteSettings({ 'https://c.example': {} })) === true,
    'a sleeping worker makes the Sites pane report a failure it did not have');
  h.assert('IMP-09 the storage helper is untouched by the injection (sanity)',
    typeof siteApi.set === 'function', 'the executed copy is unusable');

  // -------------------------------------------------------------------------
  // BUG-13: a new indefinite pause must not inherit an old expiry.
  // -------------------------------------------------------------------------
  const pauseBody = sliceBetween(js, 'function pauseEntry', '\n}\n');
  h.assert('BUG-13 an indefinite pause drops any inherited pausedUntil',
    pauseBody.indexOf('delete next.pausedUntil') !== -1,
    'a new pause would auto-resume when the old timestamp lapses');
  h.assert('BUG-13 both pause paths build the entry through pauseEntry',
    (js.match(/pauseEntry\(/g) || []).length >= 3,
    'a pause path still merges the old entry directly');
  h.assert('BUG-13 the add-site pause drops the expiry explicitly',
    /delete store\[origin\]\.pausedUntil/.test(js),
    'pausing from the Sites pane keeps a stale expiry');
  h.assert('BUG-13 the timed pause still writes its own expiry',
    /current\[origin\]\.pausedUntil = until;/.test(js) && js.indexOf("'Pause 1h'") !== -1,
    'the one-hour pause would become indefinite');
  h.assert('BUG-13 the old Object.assign pause that kept the expiry is gone',
    !/Object\.assign\(\{\}, current\[origin\], \{ enabled: false/.test(js),
    'a non-timed pause still copies the previous entry verbatim');
  // P-11: this asserted the READINESS CHECK (`typeof globalThis.ssOriginEnabled
  // === 'function'`) as well as the call, which pinned the unreachable fallback in
  // place: deleting the local copy of the rule - the copy BUG-13 was about - would
  // have turned this red. The assertion is now the thing that matters: the call
  // site delegates, and the fallback `entry.enabled !== false` rule is gone from
  // the file entirely.
  h.assert('BUG-13 origin protection is read through the shared predicate',
    js.indexOf('function originEnabled(entry)') === -1 &&
    /globalThis\.ssOriginEnabled\(store\[origin\]\)/.test(js),
    'the options page decides "paused" on its own again');
  h.assert('P-11 the options page carries no local copy of the origin-enabled rule',
    !/entry\.enabled !== false\s*\?/.test(js) &&
    !/entry \? entry\.enabled !== false/.test(js),
    'a second definition of "is this origin protected?" is back');

  h.assert('BUG-13 resuming an origin leaves no pause residue behind',
    /delete current\[origin\]\.pausedUntil;\s*\n\s*delete current\[origin\]\.reason;/.test(js) &&
    /keys\.length === 1 && keys\[0\] === 'enabled'\) delete current\[origin\];/.test(js),
    'a resumed origin keeps its pause prose or a redundant entry');

  // -------------------------------------------------------------------------
  // BUG-12 + FEAT-04: the envelope is required and nothing is written before a
  // confirm. Both parsers are executed here.
  // -------------------------------------------------------------------------
  const importBlock = sliceBetween(js, '// --- import envelope (BUG-12) begin ---', '// --- import envelope (BUG-12) end ---');
  h.assert('BUG-12 the import envelope parser is executable outside the browser',
    importBlock.length > 0, 'the marked block is missing');
  const importApi = new Function(importBlock
    + '\nreturn { parseImportEnvelope: parseImportEnvelope, diffConfig: diffConfig,'
    + ' diffSiteSettings: diffSiteSettings, mergeImportedSiteEntry: mergeImportedSiteEntry,'
    + ' importConfigIsPartial: importConfigIsPartial };')();

  /**
   * Call a function and report whether it threw.
   * @param {Function} fn - Thunk to call.
   * @returns {Error|null} The thrown error, or null.
   */
  function thrownBy (fn) {
    try { fn(); return null; } catch (e) { return e; }
  }

  const emptyExport = thrownBy(() => importApi.parseImportEnvelope({
    app: 'ShapeShift', kind: 'ssConfig', schemaVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z', config: {}, siteSettings: {}
  }));
  h.assert('BUG-12 an empty-config export is rejected instead of wiping every setting',
    !!emptyExport && /no settings/i.test(emptyExport.message),
    emptyExport ? 'threw: ' + emptyExport.message : 'the empty envelope was accepted');
  h.assert('BUG-12 a bare config object is no longer mistaken for a config',
    !!thrownBy(() => importApi.parseImportEnvelope({ enableCanvasProtection: false })),
    'a non-envelope file still imports');
  const validEnvelope = importApi.parseImportEnvelope({
    app: 'ShapeShift', kind: 'ssConfig', schemaVersion: 1, config: { noiseLevel: 0.002 }, siteSettings: {}
  });
  h.assert('BUG-12 a real export envelope still imports',
    validEnvelope.config.noiseLevel === 0.002 && validEnvelope.schemaVersion === 1,
    JSON.stringify(validEnvelope));
  h.assert('BUG-12 new exports are stamped with the schema version',
    /const version = \(globalThis\.ssConfigSchema && globalThis\.ssConfigSchema\.version\) \|\| 1;/.test(js) &&
    /schemaVersion: version/.test(js) &&
    /ssConfigVersion: version/.test(js),
    'an exported file carries no schema stamp');

  const reviewDiff = importApi.diffConfig({ noiseLevel: 0.001, hideGamepads: true }, { noiseLevel: 0.5, hideGamepads: true });
  h.assert('FEAT-04 the review diff lists only the keys that would change',
    reviewDiff.length === 1 && reviewDiff[0].key === 'noiseLevel' && reviewDiff[0].to === 0.5,
    JSON.stringify(reviewDiff));
  const reviewBody = sliceBetween(js, 'function renderImportReview', '\n}\n');
  h.assert('FEAT-04 an import waits for an explicit confirm',
    reviewBody.indexOf("'Apply import'") !== -1 &&
    reviewBody.indexOf("'Cancel'") !== -1 &&
    reviewBody.indexOf('applyPendingImport(pending)') !== -1,
    'the review card applies without asking');
  const parseBody = sliceBetween(js, 'async function importConfigFromFile', '\n}\n');
  h.assert('FEAT-04 parsing an import writes nothing',
    parseBody.indexOf('set({ ssConfig') === -1 && parseBody.indexOf('writeSiteSettings(') === -1,
    'the parse step still persists the file');
  h.assert('FEAT-04 the review card is wired into the Advanced pane',
    html.indexOf('id="importReview"') !== -1 &&
    js.indexOf("$('importConfigFile')") !== -1,
    'no review host in the markup');

  // -------------------------------------------------------------------------
  // IMP-07: accessible names and a visible focus ring.
  // -------------------------------------------------------------------------
  // IMP-04: the text block moved into the shared rowTextNode helper, so makeRow
  // builds the <label> and mounts that block inside it. The binding is the same
  // label/control pair the assertion is about.
  h.assert('IMP-07 makeRow binds the row text to the control through <label for>',
    /label\.htmlFor = controlId\(item\.key\);/.test(js) &&
    /label\.appendChild\(rowTextNode\(item\.name, item\.desc\)\);/.test(js) &&
    /function controlId\(key\)/.test(js),
    'the words beside a control are still decorative');
  // a11y pass: the <label for> is the one naming mechanism on a generated row.
  // The count used to be >= 4 aria-label sites, which is exactly the duplicate
  // labelling this replaces - it passed with both mechanisms present and would
  // have failed the moment the redundancy was removed. What matters is that each
  // control is reachable from the label, asserted just below.
  const duplicateLabels = (js.match(/setAttribute\('aria-label', item\.name\)/g) || []).length;
  h.assert('a11y pass a generated row names its control once, through <label for>',
    duplicateLabels === 0,
    'aria-label sites on generated rows: ' + duplicateLabels);
  h.assert('IMP-07 every generated control carries the id its row label points at',
    (js.match(/= controlId\(item\.key\)/g) || []).length >= 4,
    'a control type is unreachable from its label');
  h.assert('IMP-07 the Sites pane controls are labelled in the markup',
    /id="newSiteInput"[^>]*aria-label=/.test(html) &&
    /id="overrideRotationHours"[^>]*aria-label=/.test(html) &&
    /id="overridePersona"[^>]*aria-label=/.test(html) &&
    /id="overrideNoiseLevel"[^>]*aria-label=/.test(html),
    'a static input or select has no accessible name');
  h.assert('IMP-07 the range slider has a :focus-visible ring using the accent token',
    /input\[type="range"\]:focus-visible\s*\{[^}]*outline:[^}]*var\(--accent\)/.test(css),
    'six sliders have outline: none and no focus indicator');
  h.assert('IMP-07 text, number and select controls share the focus ring',
    /input\[type="number"\]:focus-visible[^{]*\{[^}]*var\(--accent\)/.test(css),
    'the number input only changes border colour on focus');
  h.assert('IMP-07 new controls reuse the .btn interaction states',
    /\.btn\.ghost:hover/.test(css) && /\.btn:active/.test(css) && /\.btn:focus-visible/.test(css),
    'a new button has no hover/active/focus state');
  h.assert('IMP-07 the page still honours prefers-reduced-motion',
    /@media \(prefers-reduced-motion: reduce\)/.test(css),
    'the reduced-motion escape hatch was dropped');

  // -------------------------------------------------------------------------
  // FEAT-02: the declared keyboard commands are visible in the UI.
  // -------------------------------------------------------------------------
  h.assert('FEAT-02 the Advanced pane ships a keyboard shortcuts card',
    html.indexOf('id="shortcutsBody"') !== -1 && html.indexOf('Keyboard shortcuts') !== -1,
    'the bindings are not mentioned anywhere in the UI');
  h.assert('FEAT-02 the bindings are read live from chrome.commands',
    js.indexOf('chrome.commands.getAll') !== -1,
    'the card would show a hard-coded binding after a rebind');
  // GATE-10: the old assertion searched the source for six hard-coded strings,
  // so it was really testing that the test file knew the binding - rebinding the
  // command in manifest.json (the only place a default is declared) left it
  // green, and the UI would show a shortcut Chrome had never bound. Both sides
  // are read now: the fallback table is evaluated out of options.js and compared
  // with manifest.commands[*].suggested_key.
  const fallbackTable = new Function(
    'const COMMAND_FALLBACKS = [' + sliceBetween(js, 'const COMMAND_FALLBACKS = [', '\n];') + '\n];' +
    '\nreturn COMMAND_FALLBACKS;')();
  const manifestCommands = JSON.parse(h.read('manifest.json')).commands || {};
  /**
   * Report every command whose UI fallback disagrees with the manifest.
   * @param {Record<string, {suggested_key?: {default?: string, mac?: string}}>} commands
   * @param {Array<{name: string, shortcut?: string, mac?: string}>} fallbacks
   * @returns {string[]} One message per drifted or missing binding.
   */
  const commandDrift = (commands, fallbacks) => {
    const rows = Array.isArray(fallbacks) ? fallbacks : [];
    const drift = [];
    Object.keys(commands).forEach((name) => {
      const suggested = (commands[name] && commands[name].suggested_key) || {};
      const row = rows.filter((candidate) => candidate && candidate.name === name)[0];
      if (!row) { drift.push(name + ' is not offered in the UI'); return; }
      if (row.shortcut !== suggested.default) {
        drift.push(name + ': UI ' + String(row.shortcut) + ' vs manifest ' + String(suggested.default));
      }
      if (row.mac !== suggested.mac) {
        drift.push(name + ': UI mac ' + String(row.mac) + ' vs manifest ' + String(suggested.mac));
      }
    });
    return drift;
  };
  const manifestDrift = commandDrift(manifestCommands, fallbackTable);
  h.assert('FEAT-02 the shortcut fallbacks match manifest.json commands',
    Object.keys(manifestCommands).length >= 2 && manifestDrift.length === 0,
    manifestDrift.join(', ') || 'manifest.commands declares no commands to compare');
  // Positive control: a rebound manifest key must be reported, and a matching
  // table must not be, or the comparison above is vacuous.
  const seededCommands = { 'toggle-protection': { suggested_key: { default: 'Ctrl+Shift+U', mac: 'Command+Shift+U' } } };
  h.assert('FEAT-02 the shortcut comparison catches a rebound command',
    commandDrift(seededCommands, fallbackTable).length > 0 &&
    commandDrift(seededCommands, [{ name: 'toggle-protection', shortcut: 'Ctrl+Shift+U', mac: 'Command+Shift+U' }]).length === 0,
    'a manifest default that the UI does not match was not reported');
  h.assert('FEAT-02 the shortcuts page is offered as a copyable URL, not a fake link',
    js.indexOf("'chrome://extensions/shortcuts'") !== -1 &&
    html.indexOf('id="copyShortcutsUrlBtn"') !== -1 &&
    js.indexOf('navigator.clipboard.writeText') !== -1,
    'a chrome:// page cannot be opened, so it must be copyable');

  // -------------------------------------------------------------------------
  // FEAT-03: per-group reset. Executed against the real GROUPS table and the
  // real defaults.
  // -------------------------------------------------------------------------
  const groupsSrc = 'const GROUPS = {' + sliceBetween(js, 'const GROUPS = {', '\n};') + '\n};';
  const GROUPS = new Function(groupsSrc + '\nreturn GROUPS;')();
  const restoreBlock = sliceBetween(js, '// --- group reset (FEAT-03) begin ---', '// --- group reset (FEAT-03) end ---');
  const defaults = schema.ssFlatDefaults || {};
  const restoreGroupKeys = new Function('GROUPS', 'globalThis', restoreBlock
    + '\nreturn restoreGroupKeys;')(GROUPS, { ssFlatDefaults: defaults });
  h.assert('FEAT-03 the per-group reset reads globalThis.ssFlatDefaults',
    restoreBlock.indexOf('globalThis.ssFlatDefaults') !== -1,
    'the group reset keeps a private copy of the defaults');
  const flatBefore = {
    enableCanvasProtection: false,
    canvasNoiseStrength: 9,
    webrtcMode: 'off',
    noiseLevel: 0.9,
    hideGamepads: false
  };
  const afterSurfaces = restoreGroupKeys('groupSurfaces', flatBefore);
  h.assert('FEAT-03 resetting Surfaces restores that group\'s keys',
    afterSurfaces.enableCanvasProtection === defaults.enableCanvasProtection &&
    afterSurfaces.canvasNoiseStrength === defaults.canvasNoiseStrength,
    JSON.stringify(afterSurfaces));
  h.assert('FEAT-03 resetting Surfaces leaves the Network group untouched',
    afterSurfaces.webrtcMode === 'off' && afterSurfaces.noiseLevel === 0.9 && afterSurfaces.hideGamepads === false,
    'the per-group reset wiped another pane');
  const afterNetwork = restoreGroupKeys('groupNetwork', flatBefore);
  // The WebRTC policy control renders `webrtcMode`, while the flat defaults expose
  // the same value as `mode` (expanded from webrtc.mode), so the expected value
  // mirrors that alias rather than reading a key the defaults never carry.
  const expectedWebrtc = defaults.webrtcMode !== undefined ? defaults.webrtcMode : defaults.mode;
  h.assert('FEAT-03 resetting Network restores only Network',
    afterNetwork.webrtcMode === expectedWebrtc &&
    afterNetwork.enableWebRTCProtection === defaults.enableWebRTCProtection &&
    afterNetwork.enableCanvasProtection === false &&
    afterNetwork.canvasNoiseStrength === 9,
    JSON.stringify(afterNetwork));
  h.assert('FEAT-03 a restore control is installed for every settings group',
    js.indexOf('btn.dataset.groupReset = groupId') !== -1 &&
    js.indexOf("btn.textContent = 'Restore defaults'") !== -1 &&
    js.indexOf('installGroupResets();') !== -1,
    'the control is not built or not wired');
  h.assert('FEAT-03 clearing a per-site override is a named action',
    js.indexOf("'Clear overrides'") !== -1 &&
    /OVERRIDE_FIELDS = \['rotationHours', 'persona', 'noiseOverrides'\]/.test(js) &&
    js.indexOf('const next = withoutOverrides(current, origin);') !== -1,
    'the override editor still has no clear action');

  // -------------------------------------------------------------------------
  // FEAT-01: the self-test card shows real values beside the tab's digests.
  // -------------------------------------------------------------------------
  h.assert('FEAT-01 the self-test card samples the real values on this page',
    /function sampleRealValues/.test(js) && html.indexOf('id="selfTestRealBody"') !== -1,
    'the card still shows digests with nothing to compare them against');
  h.assert('FEAT-01 the real-value sampler reads the unhooked surfaces',
    js.indexOf('navigator.hardwareConcurrency') !== -1 &&
    js.indexOf('Intl.DateTimeFormat().resolvedOptions().timeZone') !== -1 &&
    js.indexOf("getExtension('WEBGL_debug_renderer_info')") !== -1,
    'the sampler does not cover the surfaces a page fingerprints');
  h.assert('FEAT-01 the card explains chrome:// cannot be sampled',
    js.indexOf('Chrome blocks content scripts on chrome:// and chrome-extension:// pages') !== -1,
    'an unreachable page still reads as a broken extension');
  h.assert('FEAT-01 the real values can be re-sampled on demand',
    html.indexOf('id="runLocalSelfTestBtn"') !== -1 && js.indexOf("$('runLocalSelfTestBtn')") !== -1,
    'the real-value column is frozen at load time');
  h.assert('FEAT-01 the self-test still drives the harness in a real tab',
    js.indexOf("chrome.tabs.sendMessage(tab.id, { type: 'SS_RUN_SELF_TEST' })") !== -1 &&
    js.indexOf('report.composite') !== -1,
    'the digest half of the card was lost');
  h.assert('FEAT-01 a paused origin is labelled, not reported as a failure',
    js.indexOf('Protection is paused on this tab') !== -1 &&
    /tabPaused = !globalThis\.ssOriginEnabled\(store\[origin\]\)/.test(js),
    'a paused tab answers with real values and would read as a broken extension');
  h.assert('FEAT-01 the new markup stays inside the Advanced pane',
    html.indexOf('id="panel-advanced"') !== -1 &&
    html.indexOf('id="selfTestRealBody"') > html.indexOf('id="panel-advanced"'),
    'the self-test card moved out of Advanced');

  // -------------------------------------------------------------------------
  // SHAPE-17: every diagnostics field with a writer has a reader in the pane.
  // -------------------------------------------------------------------------
  const workerSrc = h.read('background/service-worker.js');
  const configSrc = h.read('core/config.js');
  const diagnosticsPane = sliceBetween(js, '// --- hook health wording (GAP-83) begin ---', 'const clearBtn = document.createElement');
  const writtenKeys = new Set();
  // The worker writes through the `current` parameter of an updateDiagnostics
  // mutator; core/config.js writes through its own `d` diagnostics object. Both
  // patterns are word-bounded so `config.ssConfigVersion` is not mistaken for a
  // diagnostics field.
  [[workerSrc, /\bcurrent\.([A-Za-z_]+)\s*=(?!=)/g], [configSrc, /\bd\.([A-Za-z_]+)\s*=(?!=)/g]]
    .forEach(function (pair) {
      let match = pair[1].exec(pair[0]);
      while (match) {
        writtenKeys.add(match[1]);
        match = pair[1].exec(pair[0]);
      }
    });
  const unreadKeys = Array.from(writtenKeys).filter((key) => diagnosticsPane.indexOf('diagnostics.' + key) === -1);
  h.assert('SHAPE-17 every written diagnostics field is rendered by the pane',
    writtenKeys.size >= 8 && diagnosticsPane.length > 0 && unreadKeys.length === 0,
    'written but never shown: ' + unreadKeys.join(', '));
  h.assert('SHAPE-17 the bootstrap failure reason is rendered, not just the counter',
    /diagnosticRow\('Bootstrap failure', diagnostics\.bootstrapFailureReason\)/.test(diagnosticsPane),
    'a dead bootstrap reads as one anonymous failed installer');
  h.assert('SHAPE-17 a worker router error is visible in the pane',
    diagnosticsPane.indexOf("diagnosticRow('Last worker error', diagnostics.lastWorkerError)") !== -1,
    'the worker can fail on every message while Diagnostics stays green');
  h.assert('SHAPE-17 a discarded unreadable pause is visible in the pane',
    diagnosticsPane.indexOf('diagnostics.corruptPauseUntil') !== -1,
    'a pause thrown away as unparseable leaves no trace');
  h.assert('SHAPE-17 the rows are built through the shared textContent helper',
    (diagnosticsPane.match(/diagnosticRow\(/g) || []).length >= 9 &&
    diagnosticsPane.indexOf('innerHTML') === -1,
    'a diagnostics row is injected as markup');

  // -------------------------------------------------------------------------
  // PROP-22: the two loudest corruption channels are visible in the pane.
  // -------------------------------------------------------------------------
  // The worker records corruptSiteSettings/corruptSiteSettingsAt and
  // core/salts.js sends corruptSalt/corruptSaltAt, and AGENTS.md documents both -
  // but the pane rendered neither. A corrupt install salt changes every site's
  // fingerprint at once and a replaced site map reads as "protection active
  // everywhere" everywhere else on this page, so both read as a healthy install.
  h.assert('PROP-22 a corrupt install salt has a row, with the time it was seen',
    /if \(diagnostics\.corruptSalt\) \{\s*\n\s*host\.appendChild\(diagnosticRow\('Corrupt install salt', String\(diagnostics\.corruptSalt\)\)\)/.test(diagnosticsPane) &&
    diagnosticsPane.indexOf('diagnostics.corruptSaltAt') !== -1,
    'a corrupt salt silently reseeds every origin');
  h.assert('PROP-22 a replaced site map has a row, with the time it was seen',
    /if \(diagnostics\.corruptSiteSettings\) \{\s*\n\s*host\.appendChild\(diagnosticRow\('Corrupt site settings', String\(diagnostics\.corruptSiteSettings\)\)\)/.test(diagnosticsPane) &&
    diagnosticsPane.indexOf('diagnostics.corruptSiteSettingsAt') !== -1,
    'a replaced map still reads as "no sites paused"');
  h.assert('PROP-22 the new rows sit with the existing corruption rows',
    diagnosticsPane.indexOf('diagnostics.corruptPauseUntil') <
      diagnosticsPane.indexOf('diagnostics.corruptSalt') &&
    diagnosticsPane.indexOf('diagnostics.corruptSalt') <
      diagnosticsPane.indexOf('diagnostics.corruptSiteSettings'),
    'the corruption rows are scattered through the card');
  h.assert('PROP-22 both rows are rendered defensively, through the shared helper',
    (diagnosticsPane.match(/if \(diagnostics\.corruptSalt\)/g) || []).length === 1 &&
    (diagnosticsPane.match(/if \(diagnostics\.corruptSiteSettings\)/g) || []).length === 1 &&
    /diagnosticRow\('Corrupt install salt at', new Date\(diagnostics\.corruptSaltAt\)\.toLocaleString\(\)\)/.test(diagnosticsPane) &&
    diagnosticsPane.indexOf('innerHTML') === -1,
    'a record from an older worker throws instead of rendering');

  // -------------------------------------------------------------------------
  // SHAPE-19: every ssConfig write re-arms the rotation alarms.
  // -------------------------------------------------------------------------
  // The worker has no chrome.storage.onChanged listener, so an import or a
  // sync pull that changes a schedule was silently inert until a restart.
  const functionsWithConfigWrite = [];
  const functionStarts = [];
  const functionRe = /^(?:async )?function ([A-Za-z0-9_$]+)\s*\(/gm;
  let functionMatch = functionRe.exec(js);
  while (functionMatch) {
    functionStarts.push({ name: functionMatch[1], at: functionMatch.index });
    functionMatch = functionRe.exec(js);
  }
  functionStarts.forEach(function (entry, index) {
    const end = index + 1 < functionStarts.length ? functionStarts[index + 1].at : js.length;
    const body = js.slice(entry.at, end);
    if (body.indexOf('set({ ssConfig:') === -1) return;
    functionsWithConfigWrite.push({
      name: entry.name,
      notified: body.indexOf('notifyRotationConfigChanged(') !== -1
    });
  });
  const unarmedWrites = functionsWithConfigWrite.filter((entry) => !entry.notified).map((entry) => entry.name);
  h.assert('SHAPE-19 every ssConfig write path re-arms the rotation alarm',
    functionsWithConfigWrite.length >= 2 && unarmedWrites.length === 0,
    'written without notify: ' + unarmedWrites.join(', ') +
      ' | writers: ' + functionsWithConfigWrite.map((entry) => entry.name).join(', '));
  h.assert('SHAPE-19 the import path is one of the re-arming writers',
    /async function applyPendingImport[\s\S]*?persistConfig\(target\)/.test(js) &&
    /function persistConfig[\s\S]*?notifyRotationConfigChanged\(\)/.test(js),
    'the import path no longer goes through the re-arming persistConfig()');
  h.assert('SHAPE-19 the sync pull is one of the re-arming writers',
    functionsWithConfigWrite.some((entry) => entry.name === 'pullConfigFromSync' && entry.notified),
    'a pulled schedule looks applied and does nothing');

  // -------------------------------------------------------------------------
  // SHAPE-23: a site-settings write is never assumed to have succeeded.
  // -------------------------------------------------------------------------
  const siteSettingWrites = [];
  let writeAt = js.indexOf('await writeSiteSettings(');
  while (writeAt !== -1) {
    siteSettingWrites.push(writeAt);
    writeAt = js.indexOf('await writeSiteSettings(', writeAt + 1);
  }
  const uncheckedWrites = siteSettingWrites.filter(function (index) {
    const lineStart = js.lastIndexOf('\n', index) + 1;
    const line = js.slice(lineStart, js.indexOf('\n', index));
    if (line.indexOf('if (!(await writeSiteSettings(') !== -1) return false;
    if (line.indexOf('const written = await writeSiteSettings(') !== -1) {
      return js.slice(index, index + 600).indexOf('if (!written)') === -1;
    }
    return true;
  });
  h.assert('SHAPE-23 every site-settings write is branched on',
    siteSettingWrites.length >= 7 && uncheckedWrites.length === 0,
    'unchecked call sites at offsets: ' + uncheckedWrites.join(', '));
  h.assert('SHAPE-23 "Clear overrides" reports a refused write instead of toasting success',
    /if \(!\(await writeSiteSettings\(next, before\)\)\) \{\s*storageFailureToast\('Clearing overrides'\);/.test(js) &&
    js.indexOf("toast('Overrides cleared for '") !== -1,
    'the user is told an override is gone while the page keeps applying it');

  // -------------------------------------------------------------------------
  // IP-49: the Options rotation fallback writes no worker-owned state. The
  // generation and the rotation stamp belong to the worker (AGENTS.md §6), so
  // the page-local path is back to what only the page can do: wipe the salts
  // and reload the tabs.
  // -------------------------------------------------------------------------
  const rotationBlock = sliceBetween(js,
    '// --- rotation fallback (GAP-12) begin ---',
    '// --- rotation fallback (GAP-12) end ---');
  h.assert('IP-49 the fallback rotation block is marked and holds no writer',
    rotationBlock.length > 0 &&
    rotationBlock.indexOf('ss_salt_generation') === -1 &&
    rotationBlock.indexOf('ss_rotation_info') === -1,
    'the page-local generation bump or rotation stamp is back');
  h.assert('IP-49 the fallback rotation writes no history log',
    rotationBlock.indexOf('ss_rotation_history') === -1,
    'the retired rotation log is written again');
  const rotateHandler = sliceBetween(js, "if ($('rotateNowBtn'))", "if ($('addOverrideBtn'))");
  h.assert('IP-49 the rotate button wipes the salts and reloads, and nothing else',
    rotateHandler.indexOf('ss_salt_generation') === -1 &&
    rotateHandler.indexOf('ss_rotation_info') === -1 &&
    rotateHandler.indexOf('recordFallbackRotation') === -1 &&
    rotateHandler.indexOf('reloadRotationTabs()') !== -1,
    'the click handler is stamping worker-owned state again');

  // -------------------------------------------------------------------------
  // GAP-17: the numeric clamp resolves the bounds key a value really has.
  // -------------------------------------------------------------------------
  const clampBlock = sliceBetween(js,
    '// --- numeric clamp (GAP-17) begin ---', '// --- numeric clamp (GAP-17) end ---');
  h.assert('GAP-17 the clamp is a marked, executable block',
    clampBlock.length > 0 && clampBlock.indexOf('function boundsKeyFor') !== -1,
    'the bounds lookup moved back inline and cannot be exercised');
  const clampApi = new Function('DEFAULTS', 'globalThis',
    clampBlock + '\nreturn { clampNumber: clampNumber, boundsKeyFor: boundsKeyFor };')(
    coreSandbox.ssFlatDefaults || {}, coreSandbox);
  h.assert('GAP-17 a flat control name resolves to the dotted bounds key',
    clampApi.boundsKeyFor('noiseLevel') === 'geolocation.noiseLevel',
    'boundsKeyFor(noiseLevel) = ' + String(clampApi.boundsKeyFor('noiseLevel')));
  h.assert('GAP-17 the per-site noise override is clamped to the engine bounds',
    clampApi.clampNumber('geolocation.noiseLevel', 5) === 1 &&
    clampApi.clampNumber('geolocation.noiseLevel', -2) === 0 &&
    clampApi.clampNumber('noiseLevel', 5) === 1,
    JSON.stringify([
      clampApi.clampNumber('geolocation.noiseLevel', 5),
      clampApi.clampNumber('geolocation.noiseLevel', -2),
      clampApi.clampNumber('noiseLevel', 5)
    ]));
  h.assert('GAP-17 a key with no bounds is refused instead of passing unclamped',
    !Number.isFinite(clampApi.clampNumber('no.such.key', 0.5)),
    'a missing bounds key means "no clamp" again: ' +
      String(clampApi.clampNumber('no.such.key', 0.5)));
  h.assert('GAP-17 the override handler clamps against the key that exists',
    js.indexOf("clampNumber('geolocation.noiseLevel', noiseLevel)") !== -1 &&
    js.indexOf("clampNumber('noiseLevel', noiseLevel)") === -1,
    'the override path still looks up a key the bounds table does not carry');
  // Every numeric control the panes render must resolve to a real range; a new
  // numeric row without one would now be refused at collect() time.
  const unboundedControls = [];
  Object.keys(GROUPS).forEach(function (groupId) {
    (GROUPS[groupId] || []).forEach(function (item) {
      const numeric = !!item.range || item.number === true || (!!item.select && !item.enum);
      if (numeric && !clampApi.boundsKeyFor(item.key)) unboundedControls.push(item.key);
    });
  });
  h.assert('GAP-17 every numeric control resolves to a real bounds entry',
    unboundedControls.length === 0, unboundedControls.join(', '));

  // -------------------------------------------------------------------------
  // PROP-29: the audio strength field states its range and shows what is stored.
  // -------------------------------------------------------------------------
  // The free-form number branch set no min/max/step, so the control said nothing
  // about the range the engine enforces: typing 5 left "5" on screen while the save
  // stored 1, and clearing the field (Number('') === 0) switched audio noise off
  // with no message. The attributes come from the same table collect() clamps
  // against, and the clamped value is written back on change.
  // The two PROP-29 helpers are looked up rather than destructured, so this block
  // fails assertion by assertion instead of throwing the whole suite away when they
  // are missing.
  const fieldApi = new Function('DEFAULTS', 'globalThis', clampBlock + '\nreturn {'
    + ' numberBounds: typeof numberBounds === "function" ? numberBounds : null,'
    + ' syncNumberField: typeof syncNumberField === "function" ? syncNumberField : null };')(
    coreSandbox.ssFlatDefaults || {}, coreSandbox);
  const MISSING = 'not implemented';
  function numberBoundsOf (key) {
    return typeof fieldApi.numberBounds === 'function' ? fieldApi.numberBounds(key) : MISSING;
  }
  function syncField (value, key) {
    const input = { value: value };
    const stored = typeof fieldApi.syncNumberField === 'function'
      ? fieldApi.syncNumberField(input, key)
      : MISSING;
    return { stored: stored, shown: input.value };
  }
  const audioBounds = numberBoundsOf('audioNoiseStrength');
  h.assert('PROP-29 the audio strength field carries the engine bounds',
    !!audioBounds && audioBounds.min === 0 && audioBounds.max === 1,
    JSON.stringify(audioBounds));
  h.assert('PROP-29 a key with no bounds entry reports no range instead of inventing one',
    numberBoundsOf('no.such.key') === null, JSON.stringify(numberBoundsOf('no.such.key')));
  const overField = syncField('5', 'audioNoiseStrength');
  h.assert('PROP-29 an out-of-range entry shows the value that will be stored',
    overField.stored === 1 && overField.shown === '1', JSON.stringify(overField));
  const clearedField = syncField('', 'audioNoiseStrength');
  h.assert('PROP-29 a cleared field shows the zero it would save',
    clearedField.stored === 0 && clearedField.shown === '0', JSON.stringify(clearedField));
  const inRangeField = syncField('1e-7', 'audioNoiseStrength');
  h.assert('PROP-29 an in-range entry is left exactly as typed',
    inRangeField.stored === 1e-7 && inRangeField.shown === '1e-7', JSON.stringify(inRangeField));
  const garbageField = syncField('abc', 'audioNoiseStrength');
  h.assert('PROP-29 an unparseable entry shows the default that gets stored',
    garbageField.stored === defaults.audioNoiseStrength &&
    garbageField.shown === String(defaults.audioNoiseStrength),
    JSON.stringify(garbageField));
  const unknownField = syncField('3', 'no.such.key');
  h.assert('PROP-29 a key the store would refuse leaves the field alone',
    typeof unknownField.stored === 'number' && !Number.isFinite(unknownField.stored) &&
    unknownField.shown === '3',
    JSON.stringify(unknownField));
  const controlRowSrc = sliceBetween(js, 'function controlRow(item, config) {', 'function renderGroups(config) {');
  h.assert('PROP-29 the number branch sets min, max and step from the bounds table',
    controlRowSrc.indexOf('const bounds = numberBounds(item.key);') !== -1 &&
    controlRowSrc.indexOf('input.min = String(bounds.min);') !== -1 &&
    controlRowSrc.indexOf('input.max = String(bounds.max);') !== -1 &&
    controlRowSrc.indexOf("input.step = 'any';") !== -1,
    'the free-form number input still states no range at all');
  h.assert('PROP-29 leaving the field writes the clamped value back',
    /input\.addEventListener\('change', function \(\) \{ syncNumberField\(input, item\.key\); \}\)/.test(controlRowSrc),
    'the field and the store can disagree until the next reload');

  // -------------------------------------------------------------------------
  // IMP-04: one accessible-name write per slider, one row-text builder, no
  // duplicate webrtcMode alias.
  // -------------------------------------------------------------------------
  // (a) The slider wrote aria-valuetext from the raw stored value and then
  // overwrote it from the value the control really holds, so the first write was
  // dead and read as a second naming mechanism. Every surviving write names the
  // value the control actually holds.
  const sliderNamingWrites = controlRowSrc.match(/setAttribute\('aria-valuetext', ([^)]*)\)/g) || [];
  h.assert('IMP-04 the slider builder names itself from the value it holds, not the stored one',
    sliderNamingWrites.length === 2 &&
    sliderNamingWrites.every(function (write) { return write.indexOf('formatValue(') !== -1; }) &&
    controlRowSrc.indexOf("input.setAttribute('aria-valuetext', formatValue(shown));") !== -1 &&
    controlRowSrc.indexOf("input.setAttribute('aria-valuetext', formatValue(input.value));") !== -1,
    JSON.stringify(sliderNamingWrites));
  h.assert('IMP-04 no dead aria-valuetext write from the raw stored value survives',
    controlRowSrc.indexOf("input.setAttribute('aria-valuetext', String(value));") === -1,
    'the value that is overwritten before paint is back');
  // (c) Four row builders carried four copies of the <strong> + <span> block, and
  // the two Sites panes built theirs without the `row-text` class the stylesheet
  // targets. One helper owns it now, and every builder goes through it.
  const rowTextSrc = sliceBetween(js, 'function rowTextNode(name, desc) {', '\n}\n');
  h.assert('IMP-04 the shared row-text builder is a marked, executable block',
    rowTextSrc.length > 0 && rowTextSrc.indexOf("className = 'row-text'") !== -1 &&
    rowTextSrc.indexOf('strong.textContent = name') !== -1 &&
    rowTextSrc.indexOf('span.textContent = desc') !== -1,
    'a marker moved, so the row-text assertions below would test nothing');
  const rowBuilders = {
    makeRow: sliceBetween(js, 'function makeRow(item) {', '\n}\n'),
    diagnosticRow: sliceBetween(js, 'function diagnosticRow(label, value) {', '\n}\n'),
    renderSites: sliceBetween(js, 'async function renderSites() {', '// --- clear overrides (GAP-52) begin ---'),
    renderOverrides: sliceBetween(js, 'async function renderOverrides() {', '// FEAT-4: one filter box')
  };
  const privateBuilders = Object.keys(rowBuilders).filter(function (name) {
    return rowBuilders[name].indexOf('rowTextNode(') === -1;
  });
  h.assert('IMP-04 every settings row builds its text through the one helper',
    privateBuilders.length === 0, 'still building inline: ' + privateBuilders.join(', '));
  h.assert('IMP-04 the row-text block is built with textContent only',
    rowBuilders.makeRow.indexOf('inner' + 'HTML') === -1 &&
    rowBuilders.diagnosticRow.indexOf('inner' + 'HTML') === -1 &&
    rowBuilders.renderSites.indexOf('inner' + 'HTML') === -1 &&
    rowBuilders.renderOverrides.indexOf('inner' + 'HTML') === -1 &&
    rowTextSrc.indexOf('inner' + 'HTML') === -1,
    'a row injects markup instead of text');
  // (b) The Options-side webrtcMode alias is gone; the schema's ssFlatDefaults
  // owns it. Asserted in the GAP-66 block above (both spellings still resolve).
  h.assert('IMP-04 the page no longer re-derives the webrtcMode alias',
    js.indexOf('flat.webrtcMode !== undefined') === -1 &&
    js.indexOf("if (item.key === 'webrtcMode'") === -1,
    'the compensating alias is back, so one key has two definitions again');

  // -------------------------------------------------------------------------
  // GAP-24: cross-device config sync is an explicit, persisted choice.
  // -------------------------------------------------------------------------
  h.assert('GAP-24 the schema declares syncConfig and defaults it to off',
    coreSandbox.ssFlatDefaults.syncConfig === false,
    'ssFlatDefaults.syncConfig = ' + String(coreSandbox.ssFlatDefaults.syncConfig));
  const syncValidated = coreSandbox.ssValidateConfig({ syncConfig: true });
  h.assert('GAP-24 a saved sync toggle survives validation instead of being dropped',
    syncValidated.valid.syncConfig === true && syncValidated.dropped.indexOf('syncConfig') === -1,
    JSON.stringify(syncValidated));
  const syncWriteChrome = makeChrome();
  const syncWriteApi = resetFactory(syncWriteChrome.chrome, function () {}, coreSandbox,
    coreSandbox.ssFlatDefaults || {});
  const syncWrite = await syncWriteApi.persistConfig({
    syncConfig: true, debug: false, canvasNoiseStrength: 3
  });
  h.assert('GAP-24 the toggle is persisted as a plain boolean under ssConfig',
    syncWrite.ok === true && syncWrite.dropped.length === 0 &&
    syncWriteChrome.state.local.ssConfig.syncConfig === true,
    'written: ' + String(syncWriteChrome.state.local.ssConfig && syncWriteChrome.state.local.ssConfig.syncConfig) +
      ' | dropped: ' + syncWrite.dropped.join(','));
  const syncRow = (GROUPS.groupDebug || []).filter(function (item) {
    return item && item.key === 'syncConfig';
  })[0];
  h.assert('GAP-24 the sync switch is a real toggle row with the agreed label',
    !!syncRow && syncRow.name === 'Sync settings across devices' &&
    typeof syncRow.desc === 'string' && syncRow.desc.length > 20 &&
    !syncRow.range && !syncRow.select && !syncRow.number,
    JSON.stringify(syncRow));
  const debugGroupKeys = (GROUPS.groupDebug || []).map(function (item) { return item.key; });
  h.assert('GAP-24 the sync switch sits with the other data-handling switches',
    debugGroupKeys.indexOf('syncConfig') > debugGroupKeys.indexOf('clearSiteDataOnRotation') &&
    debugGroupKeys.indexOf('syncConfig') > debugGroupKeys.indexOf('saltGuardIntervalMinutes'),
    debugGroupKeys.join(', '));
  // P1 again, for this key: a toggle whose default the page does not know
  // renders ON, which for syncConfig means quietly claiming cross-device sync.
  const switchValueBlock = sliceBetween(js,
    '// --- switch state (P1, GAP-24) begin ---',
    '// --- switch state (P1, GAP-24) end ---');
  h.assert('GAP-24 the switch state helper is a marked, executable block',
    switchValueBlock.length > 0 && switchValueBlock.indexOf('function switchValue') !== -1,
    'switchRow computes the checked state inline again');
  const switchValueApi = new Function('DEFAULTS', switchValueBlock + '\nreturn switchValue;')(
    coreSandbox.ssFlatDefaults || {});
  h.assert('GAP-24 the sync toggle reads OFF on a fresh install',
    switchValueApi('syncConfig', {}) === false &&
    switchValueApi('syncConfig', undefined) === false,
    'an absent key renders as ON');
  h.assert('GAP-24 the toggle reads its checked state from the stored config',
    switchValueApi('syncConfig', { syncConfig: true }) === true &&
    switchValueApi('syncConfig', { syncConfig: false }) === false,
    'the stored value is ignored');
  h.assert('GAP-24 the other default-false switches still render off',
    switchValueApi('debug', {}) === false && switchValueApi('rotateOnStartup', {}) === false,
    'the P1 regression is back for every default-false switch');
  // -------------------------------------------------------------------------
  // GAP-51: an export is the EFFECTIVE config, and a failed read is not a save.
  // -------------------------------------------------------------------------
  // `config: stored.ssConfig || {}` exported `{}` on a fresh install and only the
  // keys the user happened to touch afterwards, so this page rejected its own
  // export ("this file has no settings in it") - a backup restored nothing.
  const exportBlock = sliceBetween(js, '// --- export payload (GAP-51) begin ---', '// --- export payload (GAP-51) end ---');
  h.assert('GAP-51 the export payload builder is a marked, executable block',
    exportBlock.indexOf('function buildExportPayload') !== -1 &&
    exportBlock.indexOf('async function exportConfigToFile') !== -1,
    'a marker moved, so the round trip below would test nothing');

  const exportFactory = new Function('chrome', 'toast', 'globalThis', 'DEFAULTS',
    'document', 'Blob', 'URL', 'setTimeout',
    helpersBlock + '\n' + exportBlock
    + '\nreturn { buildExportPayload: buildExportPayload, exportConfigToFile: exportConfigToFile,'
    + ' lastReadError: function () { return lastReadError; } };');

  /**
   * Build the `document` stub the export blocks run against.
   * @param {Array<object>} created - Receives every element the block created.
   * @returns {object} The stub document.
   */
  function makeDocumentStub (created) {
    return {
      createElement: function () {
        const node = { click: function () {}, remove: function () {} };
        created.push(node);
        return node;
      },
      body: { appendChild: function () {} }
    };
  }

  /**
   * Build one executing copy of the export path.
   * @param {object} chromeStub - Fake chrome from makeChrome().
   * @param {boolean} readFails - Make every storage read report lastError.
   * @returns {object} The exported block functions.
   */
  function makeExportApi (chromeStub, readFails) {
    if (readFails) {
      chromeStub.storage.local.get = function (keys, cb) {
        chromeStub.runtime.lastError = { message: 'storage is locked' };
        cb({});
        chromeStub.runtime.lastError = null;
      };
    }
    const created = [];
    const documentStub = makeDocumentStub(created);
    const api = exportFactory(
      chromeStub, function () {}, coreSandbox, coreSandbox.ssFlatDefaults || {},
      documentStub,
      function (parts) { this.parts = parts; },
      { createObjectURL: function () { return 'blob:unit'; }, revokeObjectURL: function () {} },
      function () { return 0; }
    );
    api.created = created;
    return api;
  }

  const freshExportChrome = makeChrome();
  const freshExportApi = makeExportApi(freshExportChrome.chrome, false);
  const freshEnvelope = freshExportApi.buildExportPayload({}, 1, '2026-01-01T00:00:00.000Z');
  const flatten = coreSandbox.ssFlattenConfig;
  const effectiveKeys = Object.keys(flatten ? flatten(freshEnvelope.config) : freshEnvelope.config);
  h.assert('GAP-51 a fresh install exports the effective config, not an empty object',
    effectiveKeys.length > 0 && freshEnvelope.config.enableCanvasProtection !== undefined,
    JSON.stringify(Object.keys(freshEnvelope.config)).slice(0, 200));
  h.assert('GAP-51 the exported config carries the stored values on top of the defaults',
    freshExportApi.buildExportPayload(
      { ssConfig: { canvasNoiseStrength: 7 } }, 1, '2026-01-01T00:00:00.000Z'
    ).config.canvasNoiseStrength === 7,
    'a stored edit was dropped from the backup');
  const roundTrip = thrownBy(() => importApi.parseImportEnvelope(freshEnvelope));
  h.assert('GAP-51 the page can import the file it just wrote',
    !roundTrip, roundTrip ? 'its own export was rejected: ' + roundTrip.message : 'no round trip');
  h.assert('GAP-51 the round trip restores the settings the file carried',
    !roundTrip && importApi.parseImportEnvelope(freshEnvelope).config.canvasNoiseStrength ===
      freshEnvelope.config.canvasNoiseStrength,
    JSON.stringify(roundTrip && roundTrip.message));

  const lockedExportApi = makeExportApi(makeChrome().chrome, true);
  const lockedResult = await lockedExportApi.exportConfigToFile();
  h.assert('GAP-51 a failed read makes the export report a failure instead of writing a file',
    lockedResult && lockedResult.ok === false &&
    /locked/.test(lockedResult.error) && lockedExportApi.created.length === 0,
    JSON.stringify({ result: lockedResult, created: lockedExportApi.created.length }));
  h.assert('GAP-51 the export handler cannot toast success over a failed read',
    /const result = await exportConfigToFile\(\);\s*\n\s*if \(!result \|\| !result\.ok\) \{/.test(js) &&
    js.indexOf("reportReadFailure('Exporting your settings')") !== -1,
    'an export built from a failed read still says "Configuration exported"');

  // -------------------------------------------------------------------------
  // PROP-25: the statistics and diagnostics exports report a failed read too.
  // -------------------------------------------------------------------------
  // Both exporters read storage without looking at lastReadError, so a locked
  // profile produced a file for a default install (zero counters, schema
  // defaults) and the handler toasted success over it. The diagnostics file is
  // the one a bug report is written from, so that default-install description is
  // actively misleading. The session read ignored chrome.runtime.lastError
  // outright, while the clipboard path beside it always read it.
  const reportExportBlock = sliceBetween(js,
    '// --- statistics and diagnostics export (PROP-25) begin ---',
    '// --- statistics and diagnostics export (PROP-25) end ---');
  h.assert('PROP-25 the statistics and diagnostics exporters are a marked, executable block',
    reportExportBlock.indexOf('async function exportStatsToFile') !== -1 &&
    reportExportBlock.indexOf('async function exportDiagnosticsToFile') !== -1,
    'a marker moved, so the failed-read assertions below would test nothing');

  /**
   * Build one executing copy of the two report exporters.
   * @param {{failLocal?: boolean, failSession?: boolean, localConfig?: object}} [options] -
   *   failLocal makes every local read report lastError (a locked profile);
   *   failSession does the same for the session read the diagnostics export
   *   performs; localConfig seeds the stored ssConfig (absent = a fresh install).
   * @returns {object} The block's functions plus the elements they created.
   */
  function makeReportExportApi (options) {
    const opts = options || {};
    const created = [];
    const chromeStub = {
      runtime: { lastError: null },
      storage: {
        local: {
          get: function (keys, cb) {
            if (opts.failLocal) chromeStub.runtime.lastError = { message: 'storage is locked' };
            cb(opts.failLocal ? {} : (opts.localConfig ? { ssConfig: opts.localConfig } : {}));
            chromeStub.runtime.lastError = null;
          }
        },
        session: {
          get: function (keys, cb) {
            if (opts.failSession) chromeStub.runtime.lastError = { message: 'session storage is gone' };
            cb(opts.failSession ? {} : { ss_diagnostics: { failedInstallers: 0, totalInstallers: 3 } });
            chromeStub.runtime.lastError = null;
          }
        }
      }
    };
    const documentStub = makeDocumentStub(created);
    let api = null;
    try {
      const diagPayloadBlock = sliceBetween(js,
        '// --- diagnostics payload (FEAT-03) begin ---', '// --- diagnostics payload end ---');
      api = new Function('chrome', 'toast', 'globalThis', 'DEFAULTS',
        'document', 'Blob', 'URL', 'setTimeout',
        helpersBlock + '\n' + diagPayloadBlock + '\n' + exportBlock + '\n' + reportExportBlock
        + '\nasync function resolveDiagnosticsScope(){return {origin:null,protected:null,persona:"auto",perOriginFingerprint:null,pausedSites:0,overrides:0};}\n'
        + '\nreturn { exportStatsToFile: exportStatsToFile,'
        + ' exportDiagnosticsToFile: exportDiagnosticsToFile,'
        + ' lastReadError: function () { return lastReadError; } };')(
        chromeStub, function () {}, coreSandbox, coreSandbox.ssFlatDefaults || {},
        documentStub,
        function (parts) { this.parts = parts; },
        { createObjectURL: function () { return 'blob:unit'; }, revokeObjectURL: function () {} },
        function () { return 0; }
      );
    } catch (_) {
      // The block is missing or unparsable. Answer with something that is not the
      // shape the assertions below accept, so each one reports itself instead of
      // this factory taking the whole suite down with it.
      api = {
        exportStatsToFile: async function () { return { ok: false, error: 'not implemented' }; },
        exportDiagnosticsToFile: async function () { return { ok: false, error: 'not implemented' }; },
        lastReadError: function () { return 'not implemented'; }
      };
    }
    api.created = created;
    return api;
  }

  const lockedStatsApi = makeReportExportApi({ failLocal: true });
  const lockedStats = await lockedStatsApi.exportStatsToFile();
  h.assert('PROP-25 a failed statistics read reports a failure and writes no file',
    lockedStats && lockedStats.ok === false && /locked/.test(lockedStats.error) &&
    lockedStatsApi.created.length === 0,
    JSON.stringify({ result: lockedStats, created: lockedStatsApi.created.length }));
  const lockedSessionApi = makeReportExportApi({ failSession: true });
  const lockedSession = await lockedSessionApi.exportDiagnosticsToFile();
  h.assert('PROP-25 a failed session read is reported, not skipped',
    lockedSession && lockedSession.ok === false && /session/.test(lockedSession.error) &&
    lockedSessionApi.created.length === 0,
    JSON.stringify({ result: lockedSession, created: lockedSessionApi.created.length }));
  h.assert('BUG-43 a session read failure is action-scoped, not a config read failure',
    lockedSession && lockedSession.configRead === false &&
    lockedSessionApi.lastReadError() === '',
    'the toast would blame the config read: ' + String(lockedSessionApi.lastReadError()));
  const lockedDiagApi = makeReportExportApi({ failLocal: true });
  const lockedDiag = await lockedDiagApi.exportDiagnosticsToFile();
  h.assert('PROP-25 a failed config read inside the diagnostics export is reported too',
    lockedDiag && lockedDiag.ok === false && /locked/.test(lockedDiag.error) &&
    lockedDiagApi.created.length === 0,
    JSON.stringify({ result: lockedDiag, created: lockedDiagApi.created.length }));
  const healthyReportApi = makeReportExportApi({});
  const healthyStats = await healthyReportApi.exportStatsToFile();
  const healthyDiag = await healthyReportApi.exportDiagnosticsToFile();
  h.assert('PROP-25 a healthy read still exports both reports',
    healthyStats.ok === true && healthyStats.payload.kind === 'ssStats' &&
    healthyDiag.ok === true && healthyDiag.payload.kind === 'ssDiagnostics' &&
    healthyReportApi.created.length === 2,
    JSON.stringify({
      stats: healthyStats.ok, diagnostics: healthyDiag.ok,
      created: healthyReportApi.created.length
    }));
  h.assert('PROP-25 both report handlers branch on the result',
    /const result = await exportStatsToFile\(\);\s*\n\s*if \(!result \|\| !result\.ok\) \{/.test(js) &&
    /const result = await exportDiagnosticsToFile\(\);\s*\n\s*if \(!result \|\| !result\.ok\) \{/.test(js) &&
    js.indexOf("reportActionFailure('Exporting statistics'") !== -1 &&
    js.indexOf("reportActionFailure('Exporting diagnostics'") !== -1,
    'a report export built from a failed read still toasts a success');

  // -------------------------------------------------------------------------
  // BUG-26: the diagnostics export ships the EFFECTIVE config, not the stored one.
  //
  // `config: validated.valid` only carries the keys that were present in the
  // stored object - `{}` on a fresh install, one key after one edit - under a
  // comment claiming it was what the hooks receive. A bug report then could not
  // be reproduced, and re-importing the file was rejected as "no settings to
  // import". The export now goes through the same helper a config backup uses.
  // -------------------------------------------------------------------------
  const freshDiagApi = makeReportExportApi({});
  const freshDiag = await freshDiagApi.exportDiagnosticsToFile();
  const freshDiagKeys = Object.keys((freshDiag.payload && freshDiag.payload.config) || {});
  h.assert('BUG-26 a fresh install exports the effective config, not an empty object',
    freshDiag.ok === true && freshDiagKeys.length >= 15 &&
    freshDiag.payload.config.enableCanvasProtection !== undefined,
    JSON.stringify({ ok: freshDiag.ok, keys: freshDiagKeys.length }));
  h.assert('BUG-26 the exported diagnostics config can be re-imported',
    !thrownBy(() => importApi.parseImportEnvelope(freshDiag.payload)),
    thrownBy(() => importApi.parseImportEnvelope(freshDiag.payload))?.message || 'accepted');
  const partialDiagApi = makeReportExportApi({ localConfig: { canvasNoiseStrength: 7 } });
  const partialDiag = await partialDiagApi.exportDiagnosticsToFile();
  h.assert('BUG-26 a partial store exports its edit on top of every schema default',
    partialDiag.payload.config.canvasNoiseStrength === 7 &&
    Object.keys(partialDiag.payload.config).length >= freshDiagKeys.length &&
    partialDiag.payload.config.enableCanvasProtection !== undefined,
    JSON.stringify({
      stored: partialDiag.payload.config.canvasNoiseStrength,
      keys: Object.keys(partialDiag.payload.config).length,
      fresh: freshDiagKeys.length
    }));
  h.assert('BUG-26 the diagnostics config comes from the same builder as a backup',
    js.indexOf('const effective = effectiveStoredConfig(storedConfig.ssConfig);') !== -1 &&
    js.indexOf('const config = effectiveStoredConfig(source.ssConfig);') !== -1,
    'the two exports can describe two different machines again');

  // -------------------------------------------------------------------------
  // PROP-26: the filter term survives every rebuild.
  // -------------------------------------------------------------------------
  // applySettingsFilter() was reachable only from its own `input` listener, and
  // every rebuild (a save, a site action, an external config change) replaced the
  // rows with unfiltered ones - so the box still read "webgl" while every row was
  // visible, and re-typing the same term fired no event. The rows the renderers
  // create while a term is active were never filtered either.
  const filterBlock = sliceBetween(js,
    '// --- settings filter (UI-12, PROP-26) begin ---',
    '// --- settings filter (UI-12, PROP-26) end ---');
  h.assert('PROP-26 the filter is a marked, executable block',
    filterBlock.indexOf('function applySettingsFilter') !== -1 &&
    filterBlock.indexOf('function reapplySettingsFilter') !== -1,
    'the term moved back into the input element and cannot be exercised');

  /**
   * The smallest DOM applySettingsFilter() needs: nodes with text, a hidden flag,
   * children and a class list, plus the two selector queries it makes.
   * @returns {object} The filter API bound to that document, plus a row builder.
   */
  function makeFilterApi () {
    const rows = [];
    const groups = [];
    function makeNode () {
      const node: any = {
        className: '',
        textContent: '',
        hidden: false,
        children: [],
        parentElement: null,
        appendChild: function (child) {
          child.parentElement = node;
          node.children.push(child);
          return child;
        },
        remove: function () {
          const parent = node.parentElement;
          if (!parent) return;
          const at = parent.children.indexOf(node);
          if (at !== -1) parent.children.splice(at, 1);
          node.parentElement = null;
        },
        querySelector: function (selector) {
          if (selector !== ':scope > .no-match') return null;
          for (let i = 0; i < node.children.length; i++) {
            if (node.children[i].classList.contains('no-match')) return node.children[i];
          }
          return null;
        }
      };
      node.classList = {
        contains: function (name) { return node.className.split(/\s+/).indexOf(name) !== -1; }
      };
      return node;
    }
    const documentStub = {
      createElement: function () { return makeNode(); },
      querySelectorAll: function (selector) {
        if (selector === '.row, .site-item, .preset') return rows;
        if (selector === '.rows, .preset-row') return groups;
        return [];
      }
    };
    let api = null;
    try {
      api = new Function('document', filterBlock
        + '\nreturn { applySettingsFilter: applySettingsFilter,'
        + ' reapplySettingsFilter: reapplySettingsFilter,'
        + ' term: function () { return filterTerm; } };')(documentStub);
    } catch (_) {
      // Missing or unparsable block: a filter that hides nothing and remembers no
      // term, so each assertion below fails on its own message.
      api = {
        applySettingsFilter: function () { return -1; },
        reapplySettingsFilter: function () { return -1; },
        term: function () { return ''; }
      };
    }
    api.makeGroup = function () {
      const group = makeNode();
      group.className = 'rows';
      groups.push(group);
      return group;
    };
    // A rebuild: the host's children are replaced with fresh, unfiltered rows,
    // exactly like every renderer does with host.textContent = ''.
    api.rebuild = function (group, texts) {
      group.children.slice().forEach(function (child) {
        const at = rows.indexOf(child);
        if (at !== -1) rows.splice(at, 1);
      });
      group.children = [];
      return texts.map(function (text) {
        const row = makeNode();
        row.textContent = text;
        group.appendChild(row);
        rows.push(row);
        return row;
      });
    };
    return api;
  }

  const filterApi = makeFilterApi();
  const filterGroup = filterApi.makeGroup();
  const avoidGroup = filterApi.makeGroup();
  const firstRows = filterApi.rebuild(filterGroup, ['Canvas noise', 'Audio strength', 'WebGL jitter']);
  h.assert('PROP-26 a term hides the rows that do not contain it',
    filterApi.applySettingsFilter('audio') === 1 &&
    firstRows[0].hidden === true && firstRows[1].hidden === false && firstRows[2].hidden === true,
    JSON.stringify(firstRows.map(function (row) { return row.hidden; })));
  const rebuiltRows = filterApi.rebuild(filterGroup, ['Canvas noise', 'Audio strength', 'WebGL jitter']);
  h.assert('PROP-26 the term is still the one on screen after a rebuild',
    filterApi.term() === 'audio', JSON.stringify(filterApi.term()));
  h.assert('PROP-26 a re-applied term filters the rows the renderer just created',
    filterApi.reapplySettingsFilter() === 1 &&
    rebuiltRows[0].hidden === true && rebuiltRows[1].hidden === false && rebuiltRows[2].hidden === true,
    JSON.stringify(rebuiltRows.map(function (row) { return row.hidden; })));
  filterApi.reapplySettingsFilter();
  const noMatchNote = avoidGroup.querySelector(':scope > .no-match');
  h.assert('PROP-26 a pane with no match says so, using the page-wide match count',
    !!noMatchNote && noMatchNote.textContent === 'No settings match here',
    noMatchNote ? noMatchNote.textContent : 'no note at all');
  filterApi.applySettingsFilter('nothing-matches-this');
  const zeroMatchNote = avoidGroup.querySelector(':scope > .no-match');
  h.assert('PROP-26 a term that matches nothing points at the filter itself',
    !!zeroMatchNote && /clear the filter/.test(zeroMatchNote.textContent),
    zeroMatchNote ? zeroMatchNote.textContent : 'no note at all');
  // Every row is hidden by the term that matched nothing, so clearing has to bring
  // all of them back: a note left behind or a row still hidden is the old bug.
  const hiddenByZeroMatchTerm = rebuiltRows.every(function (row) { return row.hidden; });
  filterApi.applySettingsFilter('');
  h.assert('PROP-26 clearing the term shows every row again',
    hiddenByZeroMatchTerm &&
    filterApi.term() === '' &&
    avoidGroup.querySelector(':scope > .no-match') === null &&
    rebuiltRows.every(function (row) { return row.hidden === false; }),
    'a cleared filter still leaves rows hidden or a note behind');

  const renderGroupsSrc = sliceBetween(js, 'function renderGroups(config) {', '// --- numeric clamp (GAP-17) begin ---');
  const renderSitesSrc = sliceBetween(js, 'async function renderSites() {', '// --- clear overrides (GAP-52) begin ---');
  const renderOverridesSrc = sliceBetween(js, 'async function renderOverrides() {', '// FEAT-4: one filter box');
  h.assert('PROP-26 every renderer re-applies the term it left on screen',
    renderGroupsSrc.indexOf('reapplySettingsFilter()') !== -1 &&
    renderSitesSrc.indexOf('reapplySettingsFilter()') !== -1 &&
    renderOverridesSrc.indexOf('reapplySettingsFilter()') !== -1,
    'a pane rebuilds unfiltered rows under a box that still shows the term: ' +
      [renderGroupsSrc, renderSitesSrc, renderOverridesSrc]
        .map(function (src) { return src.indexOf('reapplySettingsFilter()') !== -1; }).join(','));

  // -------------------------------------------------------------------------
  // PROP-27: a rebuild hands focus back to the control it was on.
  // -------------------------------------------------------------------------
  // renderSites() clears and re-creates every row, and four handlers call it from
  // a control inside that list; renderOverrides() and renderDiagnostics() do the
  // same from their own buttons, and the storage watch re-renders on every write.
  // Nothing captured or restored document.activeElement, so the focused node was
  // destroyed and the next Tab restarted at the sidebar. A key per control (not an
  // index, and not tabindex ordering) is what has to survive the rebuild.
  const focusBlock = sliceBetween(js,
    '// --- pane focus restoration (PROP-27) begin ---',
    '// --- pane focus restoration (PROP-27) end ---');
  h.assert('PROP-27 the focus helpers are a marked, executable block',
    focusBlock.indexOf('function paneFocusKey') !== -1 &&
    focusBlock.indexOf('function restorePaneFocus') !== -1 &&
    focusBlock.indexOf('function focusIsInsidePane') !== -1,
    'the capture/restore moved back inline and cannot be exercised');

  /**
   * Build the helpers against a two-level fake list: a host with rows, each row
   * holding one control, and a document whose activeElement is whichever control
   * was focused last.
   * @returns {object} The focus API plus the host and a row builder.
   */
  function makeFocusApi () {
    const hosts = { siteList: null, overrideList: null, diagnosticsBody: null };
    const documentStub = { activeElement: null, body: { id: 'body' } };
    function makeHost () {
      const host = {
        children: [],
        appendChild: function (child) {
          child.parentElement = host;
          host.children.push(child);
          return child;
        },
        contains: function (target) {
          let el = target;
          while (el) {
            if (el === host) return true;
            el = el.parentElement;
          }
          return false;
        },
        querySelectorAll: function (selector) {
          // Descendants carrying the attribute, like the real querySelectorAll: the
          // key sits on the control inside the row, never on the host itself.
          const found = [];
          if (selector !== '[data-focus-key]') return found;
          for (let i = 0; i < host.children.length; i++) {
            const row = host.children[i];
            if (row.dataset && row.dataset.focusKey) found.push(row);
            for (let j = 0; j < row.children.length; j++) {
              const control = row.children[j];
              if (control.dataset && control.dataset.focusKey) found.push(control);
            }
          }
          return found;
        }
      };
      return host;
    }
    let api = null;
    try {
      api = new Function('$', 'document', focusBlock
        + '\nreturn { focusKeyOf: focusKeyOf, paneFocusKey: paneFocusKey,'
        + ' restorePaneFocus: restorePaneFocus, focusIsInsidePane: focusIsInsidePane };')(
        function (id) { return hosts[id] || null; }, documentStub);
    } catch (_) {
      // Missing or unparsable block: no key is ever captured and nothing is ever
      // restored, so the restore assertions below fail on their own.
      api = {
        focusKeyOf: function () { return ''; },
        paneFocusKey: function () { return 'not implemented'; },
        restorePaneFocus: function () { return false; },
        focusIsInsidePane: function () { return false; }
      };
    }
    api.document = documentStub;
    api.host = function (id) {
      hosts[id] = makeHost();
      return hosts[id];
    };
    // One rebuilt row: a wrapper (which carries no key) around a keyed control, so
    // the ancestor walk is what finds the key, exactly as in the real markup.
    api.row = function (host, key) {
      const row = {
        dataset: {},
        parentElement: null,
        children: [],
        appendChild: function (child) {
          child.parentElement = row;
          row.children.push(child);
          return child;
        }
      };
      host.appendChild(row);
      if (!key) return row;
      const control = {
        dataset: { focusKey: key },
        parentElement: row,
        focus: function () { documentStub.activeElement = control; }
      };
      row.appendChild(control);
      return control;
    };
    return api;
  }

  const focusApi = makeFocusApi();
  const siteHost = focusApi.host('siteList');
  const personaControl = focusApi.row(siteHost, 'sites:https://a.example:persona');
  focusApi.row(siteHost, 'sites:https://a.example:toggle');
  personaControl.focus();
  h.assert('PROP-27 the key is read from the control focus is really on',
    focusApi.paneFocusKey('siteList') === 'sites:https://a.example:persona',
    JSON.stringify(focusApi.paneFocusKey('siteList')));
  h.assert('PROP-27 focus outside the list is not captured as a list key',
    focusApi.paneFocusKey('overrideList') === '' && focusApi.paneFocusKey('missingPane') === '',
    'a pane the user is not in reports a key');
  // The rebuild: every node is replaced, then focus is handed back by key.
  siteHost.children = [];
  const rebuiltToggle = focusApi.row(siteHost, 'sites:https://a.example:toggle');
  const rebuiltPersona = focusApi.row(siteHost, 'sites:https://a.example:persona');
  h.assert('PROP-27 focus is restored onto the rebuilt control with the same key',
    focusApi.restorePaneFocus('siteList', 'sites:https://a.example:persona') === true &&
    focusApi.document.activeElement === rebuiltPersona &&
    focusApi.document.activeElement !== rebuiltToggle,
    'focus landed on the wrong control or nowhere');
  h.assert('PROP-27 a control that the rebuild removed is not focused',
    (function () {
      const before = focusApi.document.activeElement;
      const restored = focusApi.restorePaneFocus('siteList', 'sites:https://gone.example:toggle');
      return restored === false && focusApi.document.activeElement === before;
    })(),
    'a key with no target still moved focus');
  h.assert('PROP-27 an empty key restores nothing',
    focusApi.restorePaneFocus('siteList', '') === false,
    'an empty capture still called focus()');
  h.assert('PROP-27 the storage watch can tell that focus is inside a list',
    focusApi.focusIsInsidePane('siteList') === true &&
    focusApi.focusIsInsidePane('overrideList') === false,
    JSON.stringify({
      siteList: focusApi.focusIsInsidePane('siteList'),
      overrideList: focusApi.focusIsInsidePane('overrideList')
    }));

  const renderDiagnosticsSrc = sliceBetween(js, 'async function renderDiagnostics() {', '// Feature 7.3 (self-test');
  const refreshSrc = sliceBetween(js, 'function refreshSitePanes() {', 'function applyExternalConfig(');
  h.assert('PROP-27 every pane that rebuilds from its own control captures and restores focus',
    renderSitesSrc.indexOf("paneFocusKey('siteList')") !== -1 &&
    renderSitesSrc.indexOf("restorePaneFocus('siteList', focusKey)") !== -1 &&
    renderOverridesSrc.indexOf("paneFocusKey('overrideList')") !== -1 &&
    renderOverridesSrc.indexOf("restorePaneFocus('overrideList', focusKey)") !== -1 &&
    renderDiagnosticsSrc.indexOf("paneFocusKey('diagnosticsBody')") !== -1 &&
    renderDiagnosticsSrc.indexOf("restorePaneFocus('diagnosticsBody', focusKey)") !== -1,
    'a rebuild still throws the focused node away');
  h.assert('PROP-27 the storage-driven rebuild is skipped while focus is in a list',
    refreshSrc.indexOf("focusIsInsidePane('siteList')") !== -1 &&
    refreshSrc.indexOf("focusIsInsidePane('overrideList')") !== -1 &&
    refreshSrc.indexOf('return;') !== -1,
    'the watch rebuilds the list under the button the user just pressed');
  const generatedControls = (js.match(/dataset\.focusKey =/g) || []).length;
  h.assert('PROP-27 every generated control carries a key derived from what it acts on',
    generatedControls >= 5 &&
    js.indexOf("btn.dataset.focusKey = 'sites:' + origin + ':toggle'") !== -1 &&
    js.indexOf("persona.dataset.focusKey = 'sites:' + origin + ':persona'") !== -1 &&
    js.indexOf("timedBtn.dataset.focusKey = 'sites:' + origin + ':pause-hour'") !== -1 &&
    js.indexOf("rotBtn.dataset.focusKey = 'sites:' + origin + ':rotate'") !== -1 &&
    js.indexOf("btn.dataset.focusKey = 'overrides:' + origin + ':clear'") !== -1 &&
    js.indexOf("clearBtn.dataset.focusKey = 'diagnostics:clear'") !== -1,
    'a generated control has no key, so a rebuild cannot find it again: ' + generatedControls);

  // -------------------------------------------------------------------------
  // GAP-52: clearing a site's overrides asks first.
  // -------------------------------------------------------------------------
  const clearBlock = sliceBetween(js, '// --- clear overrides (GAP-52) begin ---', '// --- clear overrides (GAP-52) end ---');
  h.assert('GAP-52 the clear-overrides helpers are a marked, executable block',
    clearBlock.indexOf('function withoutOverrides') !== -1 &&
    clearBlock.indexOf('function confirmClearOverrides') !== -1,
    'a marker moved, so the assertions below would test nothing');

  let confirmAnswer = false;
  const confirmCalls = [];
  const clearApi = new Function('window', clearBlock
    + '\nreturn { withoutOverrides: withoutOverrides, confirmClearOverrides: confirmClearOverrides,'
    + ' OVERRIDE_FIELDS: OVERRIDE_FIELDS };')({
    confirm: function (message) { confirmCalls.push(message); return confirmAnswer; }
  });

  h.assert('GAP-52 a declined confirmation performs no clear',
    clearApi.confirmClearOverrides('https://a.example') === false && confirmCalls.length === 1,
    JSON.stringify(confirmCalls));
  h.assert('GAP-52 the confirmation names the origin and what it destroys',
    confirmCalls.length === 1 &&
    confirmCalls[0].indexOf('https://a.example') !== -1 &&
    /rotation interval/i.test(confirmCalls[0]) &&
    /persona/i.test(confirmCalls[0]) &&
    /noise overrides/i.test(confirmCalls[0]),
    confirmCalls[0] || 'no prompt at all');
  const clearHandler = sliceBetween(js, '// GAP-52: one click used to delete', "toast('Overrides cleared for '");
  h.assert('GAP-52 the click handler asks before it reads or writes storage',
    clearHandler.indexOf('if (!confirmClearOverrides(origin)) return;') !== -1 &&
    clearHandler.indexOf('if (!confirmClearOverrides(origin)) return;') <
      clearHandler.indexOf('readSiteSettingsForWrite()'),
    'one click still destroys every override without asking');

  const siteStore = {
    'https://a.example': { enabled: false, reason: 'Disabled by user', rotationHours: 4, persona: 'mac', noiseOverrides: { geolocation: { noiseLevel: 2 } } },
    'https://b.example': { rotationHours: 2 },
    'https://c.example': { enabled: true }
  };
  const siteStoreBefore = JSON.stringify(siteStore);
  const clearedSite = clearApi.withoutOverrides(siteStore, 'https://a.example');
  h.assert('GAP-52 clearing drops every override field and keeps the pause',
    clearedSite['https://a.example'] &&
    clearedSite['https://a.example'].rotationHours === undefined &&
    clearedSite['https://a.example'].persona === undefined &&
    clearedSite['https://a.example'].noiseOverrides === undefined &&
    clearedSite['https://a.example'].enabled === false,
    JSON.stringify(clearedSite['https://a.example']));
  h.assert('GAP-52 clearing an origin leaves every other origin untouched',
    JSON.stringify(clearedSite['https://b.example']) === JSON.stringify(siteStore['https://b.example']) &&
    JSON.stringify(clearedSite['https://c.example']) === JSON.stringify(siteStore['https://c.example']),
    JSON.stringify(clearedSite));
  const clearedEmpty = clearApi.withoutOverrides(siteStore, 'https://b.example');
  h.assert('GAP-52 clearing an origin that had only overrides removes the entry',
    clearedEmpty['https://b.example'] === undefined &&
    clearedEmpty['https://a.example'].persona === 'mac',
    JSON.stringify(clearedEmpty));
  h.assert('GAP-52 clearing an origin that only said "enabled" removes the entry too',
    clearApi.withoutOverrides(siteStore, 'https://c.example')['https://c.example'] === undefined,
    JSON.stringify(clearApi.withoutOverrides(siteStore, 'https://c.example')['https://c.example']));
  h.assert('GAP-52 the pure helper does not mutate the map it was handed',
    JSON.stringify(siteStore) === siteStoreBefore, 'the store was edited in place');
  h.assert('GAP-52 clearing an origin that is not stored adds no key',
    JSON.stringify(clearApi.withoutOverrides(siteStore, 'https://missing.example')) === siteStoreBefore,
    'a clear invented an entry for an origin the user never visited');

  // R3-13: `lastRotation` is the schedule's anchor, not an override the
  // confirmation names - but leaving it behind kept the entry alive as an inert
  // `{ lastRotation }` row that Settings -> Sites listed and no control could
  // remove (the worker skips an entry without `rotationHours`, and the pause
  // sweep needs a `pausedUntil` it never had).
  const anchoredStore = {
    'https://anchored.example': { rotationHours: 6, lastRotation: '2026-01-01T00:00:00.000Z' }
  };
  const clearedAnchored = clearApi.withoutOverrides(anchoredStore, 'https://anchored.example');
  h.assert('R3-13 clearing the overrides also drops the rotation anchor',
    clearedAnchored['https://anchored.example'] === undefined,
    JSON.stringify(clearedAnchored));

  // -------------------------------------------------------------------------
  // GAP-66: an untouched Settings page is not dirty, and no slider moves the
  // value it renders. Two causes: the KDF slider's lattice did not contain the
  // shipped default, and the page's flat defaults lacked the `webrtcMode` alias
  // the WebRTC policy control renders.
  // -------------------------------------------------------------------------
  const ranged = [];
  Object.keys(GROUPS).forEach(function (groupId) {
    (GROUPS[groupId] || []).forEach(function (item) {
      if (item.range) ranged.push(item);
    });
  });
  const offLattice = ranged.filter(function (item) {
    const spread = defaults[item.key];
    if (spread === undefined) return false;
    const min = Number(item.range[0]);
    const step = Number(item.range[2]);
    const count = (Number(spread) - min) / step;
    return !isFinite(count) || Math.abs(count - Math.round(count)) > 1e-9;
  });
  h.assert('GAP-66 every slider default sits exactly on a step',
    ranged.length > 0 && offLattice.length === 0,
    'off the lattice: ' + offLattice.map(function (item) {
      return item.key + '=' + String(defaults[item.key]) + ' ' + JSON.stringify(item.range);
    }).join(', '));
  h.assert('GAP-66 the KDF slider contains 1000',
    (function () {
      const kdf = ranged.filter(function (item) { return item.key === 'kdfIterations'; })[0];
      if (!kdf) return false;
      const min = Number(kdf.range[0]);
      const max = Number(kdf.range[1]);
      const step = Number(kdf.range[2]);
      const count = (1000 - min) / step;
      return min <= 1000 && max >= 1000 && Math.abs(count - Math.round(count)) < 1e-9;
    })(),
    JSON.stringify((ranged.filter(function (item) { return item.key === 'kdfIterations'; })[0] || {}).range));

  // The page's own default view is sliced out of options.js and executed against
  // the real schema, so a revert of the alias fails here instead of in a browser.
  // IMP-04: the page no longer re-derives the `webrtcMode` alias - that alias now
  // lives in the schema's own ssFlatDefaults (core/config-schema.js sets
  // `flatDefaults.webrtcMode` beside the expanded webrtc.mode), and options.ts is
  // a plain copy of it. Both shapes are accepted so the assertion cannot rot with
  // the builder, but `webrtcMode` itself is still proved through ssFlatDefaults.
  const defaultsIife = sliceBetween(js, 'const DEFAULTS = (function () {', '})();');
  const defaultsOneLine = 'const DEFAULTS = Object.assign({}, globalThis.ssFlatDefaults || {});';
  const defaultsIsIife = defaultsIife.length > 0;
  const defaultsBlock = defaultsIsIife ? defaultsIife : defaultsOneLine;
  h.assert('GAP-66 the page default view is a marked, executable block',
    defaultsBlock.length > 0 && (defaultsIsIife || js.indexOf(defaultsOneLine) !== -1) &&
    defaultsBlock.indexOf('globalThis.ssFlatDefaults') !== -1,
    'the DEFAULTS builder was renamed, so the assertion below would test nothing');
  // Both shapes are reduced to the initialiser expression of the DEFAULTS
  // declaration, so the same evaluation works whether the page wraps it in an
  // IIFE or assigns the schema's flat view directly.
  const defaultsInitialiser = defaultsIsIife
    ? '(function () {' + defaultsBlock + '})()'
    : defaultsBlock.replace(/^\s*const DEFAULTS\s*=\s*/, '').replace(/;\s*$/, '');
  const pageDefaults = new Function('globalThis',
    'const DEFAULTS = ' + defaultsInitialiser + ';\nreturn DEFAULTS;')(schema);
  h.assert('GAP-66 the page default view carries the webrtcMode alias the policy control renders',
    schema.ssFlatDefaults.webrtcMode !== undefined &&
    pageDefaults.webrtcMode === schema.ssFlatDefaults.webrtcMode,
    'rendered default: ' + String(pageDefaults.webrtcMode) +
      ' | schema: ' + String(schema.ssFlatDefaults.webrtcMode));
  h.assert('GAP-66 both webrtc spellings still resolve to webrtc.mode on a fresh profile',
    pageDefaults.webrtcMode === schema.ssFlatDefaults.mode &&
    schema.ssFlatDefaults.mode === schema.ssConfigSchema.defaults.webrtc.mode,
    JSON.stringify({
      rendered: pageDefaults.webrtcMode,
      flatMode: schema.ssFlatDefaults.mode,
      nested: schema.ssConfigSchema.defaults.webrtc.mode
    }));
  // IMP-04: with the page-side alias deleted, every control the GROUPS table
  // renders must still be resolvable from the schema's flat view - otherwise the
  // "deleted alias" left a control with no default at all and the WebRTC select
  // would silently read its first option.
  const missingFlatDefaults = [];
  Object.keys(GROUPS).forEach(function (groupId) {
    (GROUPS[groupId] || []).forEach(function (item) {
      if (schema.ssFlatDefaults[item.key] === undefined) missingFlatDefaults.push(item.key);
    });
  });
  h.assert('IMP-04 the page default view resolves every rendered key from ssFlatDefaults',
    missingFlatDefaults.length === 0,
    'no schema flat default for: ' + missingFlatDefaults.join(', '));

  // -------------------------------------------------------------------------
  // GAP-83: an empty hook-health record is "no page has reported", not a success.
  // -------------------------------------------------------------------------
  const loadLabelBlock = sliceBetween(js, '// --- hook health wording (GAP-83) begin ---', '// --- hook health wording (GAP-83) end ---');
  h.assert('GAP-83 the hook-health wording is a marked, executable block',
    loadLabelBlock.indexOf('function diagnosticLoadLabel') !== -1,
    'a marker moved, so the wording assertions below would test nothing');
  const diagnosticLoadLabel = new Function(loadLabelBlock + '\nreturn diagnosticLoadLabel;')();
  h.assert('GAP-83 an untouched install does not read as a success',
    diagnosticLoadLabel({ failedInstallers: 0, totalInstallers: 0 }) === 'No page has reported yet',
    diagnosticLoadLabel({ failedInstallers: 0, totalInstallers: 0 }));
  h.assert('GAP-83 a missing record does not read as a success',
    diagnosticLoadLabel(null) === 'No page has reported yet',
    diagnosticLoadLabel(null));
  h.assert('GAP-83 a clean load names how many installers ran',
    diagnosticLoadLabel({ failedInstallers: 0, totalInstallers: 13 }) === 'All 13 installers succeeded',
    diagnosticLoadLabel({ failedInstallers: 0, totalInstallers: 13 }));
  h.assert('GAP-83 a failed load names both counts',
    diagnosticLoadLabel({ failedInstallers: 2, totalInstallers: 5 }) === '2 of 5 installers failed',
    diagnosticLoadLabel({ failedInstallers: 2, totalInstallers: 5 }));

  // -------------------------------------------------------------------------
  // GAP-67: the mask-font-list switch survives the real normalize/validate chain.
  // The fold lives in core/config-schema.js; this exercises it through the page's
  // own write path so a save with zero edits reports nothing dropped.
  // -------------------------------------------------------------------------
  const cleanChrome = makeChrome();
  const cleanApi = makeApi(cleanChrome.chrome);
  const cleanResult = await cleanApi.persistConfig(Object.assign({}, defaults));
  h.assert('GAP-67 saving an untouched config drops no key',
    cleanResult.ok && cleanResult.dropped.length === 0,
    'dropped: ' + JSON.stringify(cleanResult.dropped) +
      ' (the fold for these keys belongs in core/config-schema.js flatToNested)');
  const maskChrome = makeChrome();
  const maskApi2 = makeApi(maskChrome.chrome);
  const maskResult = await maskApi2.persistConfig(Object.assign({}, defaults, { maskFontList: false }));
  const storedFonts = (maskChrome.state.local.ssConfig && maskChrome.state.local.ssConfig.fonts) || {};
  h.assert('GAP-67 a switched-off maskFontList reaches fonts.maskFontList',
    maskResult.ok && storedFonts.maskFontList === false,
    JSON.stringify({ dropped: maskResult.dropped, fonts: storedFonts }));

  // -------------------------------------------------------------------------
  // GAP-96: the service-worker block is an opt-in switch the page can write.
  // -------------------------------------------------------------------------
  const swItems = (GROUPS.groupDebug || []).filter(function (item) { return item.key === 'blockServiceWorkers'; });
  h.assert('GAP-96 the service-worker block is a plain switch in the Advanced group',
    swItems.length === 1 && !swItems[0].range && !swItems[0].select && !swItems[0].number,
    'the toggle is missing or is not a plain switch');
  const groupedKeys = (groupsBody.match(/key: '([^']+)'/g) || [])
    .map((token) => token.replace(/^key: '|'$/g, ''));
  const undeclaredKeys = groupedKeys.filter((key) => !Object.prototype.hasOwnProperty.call(defaults, key));
  h.assert('GAP-96 a toggle for a key the schema has not declared is not rendered',
    groupedKeys.length > 0 && undeclaredKeys.length === 0 &&
    js.indexOf('item.requiresKey') === -1 && js.indexOf('function schemaKnowsKey') === -1,
    'undeclared keys: ' + undeclaredKeys.join(', '));
  h.assert('GAP-96 the block ships off by default',
    defaults.blockServiceWorkers === false,
    'blockServiceWorkers default = ' + String(defaults.blockServiceWorkers) +
      ' (the key belongs in core/config-schema.js defaults)');

  // -------------------------------------------------------------------------
  // IMP-94: the site-settings delta logic has exactly ONE definition.
  //
  // The two UIs used to carry a ~120-line copy each, kept in step by a suite
  // that diffed their bodies. A second copy is a contract that can drift - the
  // popup could send a delta the worker reads differently from the one Options
  // sends - so the logic now lives in ui/site-settings.js and both pages load it
  // before their controller. This section asserts that: the shared body is
  // sliced out of the shipped file, executed against the table below, and
  // neither controller may carry a private copy again.
  // -------------------------------------------------------------------------
  // label, next map, previous map, the delta the worker must receive.
  const deltaTable: Array<[string, any, any, any]> = [
    ['a new origin is a patch of the whole entry',
      { 'https://a': { enabled: false } }, null, { 'https://a': { patch: { enabled: false } } }],
    ['a removed origin is a clear',
      null, { 'https://a': { enabled: false } }, { 'https://a': { clear: true } }],
    ['an unchanged map yields no delta at all',
      { 'https://a': { enabled: false } }, { 'https://a': { enabled: false } }, {}],
    ['a changed field is a patch',
      { 'https://a': { enabled: false, persona: 'mac' } }, { 'https://a': { enabled: false } },
      { 'https://a': { patch: { persona: 'mac' } } }],
    ['a dropped field is an unset',
      { 'https://a': { enabled: false } }, { 'https://a': { enabled: false, persona: 'mac' } },
      { 'https://a': { unset: ['persona'] } }],
    ['two origins move independently',
      { 'https://a': { enabled: false }, 'https://b': { persona: 'win' } },
      { 'https://a': { enabled: false }, 'https://b': {} },
      { 'https://b': { patch: { persona: 'win' } } }],
    ['an empty map clears everything it held',
      {}, { 'https://a': {} }, { 'https://a': { clear: true } }]
  ];
  h.assert('IMP-94 ui/site-settings.js carries the marked delta block',
    sharedDeltasBlock.indexOf('function siteSettingDelta') !== -1 &&
    sharedDeltasBlock.indexOf('function siteSettingDeltas') !== -1 &&
    sharedDeltasBlock.indexOf('function applySiteSettingDeltas') !== -1,
    'the markers moved, so the assertions below would test nothing');
  function loadSharedDeltas () {
    try {
      return new Function(sharedDeltasBlock
        + '\nreturn { siteSettingDelta: siteSettingDelta, siteSettingDeltas: siteSettingDeltas,'
        + ' applySiteSettingDeltas: applySiteSettingDeltas };')();
    } catch (e) {
      h.assert('IMP-94 the shared delta helpers can be loaded', false, String(e));
      return null;
    }
  }
  const sharedDeltas = loadSharedDeltas();
  h.assert('IMP-94 the shared delta helpers load', !!sharedDeltas,
    'the block is not self-contained');
  if (sharedDeltas) {
    const mismatches: string[] = [];
    deltaTable.forEach(function (row) {
      const actual = JSON.stringify(sharedDeltas.siteSettingDeltas(row[1], row[2]));
      const expected = JSON.stringify(row[3]);
      if (actual !== expected) mismatches.push(row[0] + ': ' + actual + ' != ' + expected);
    });
    h.assert('IMP-94 the shared delta answers every case in the table',
      mismatches.length === 0, mismatches.join('; '));
    const single = sharedDeltas.siteSettingDelta({ enabled: false, persona: 'mac' }, { enabled: false });
    h.assert('IMP-94 the single-entry delta patches only the field that moved',
      JSON.stringify(single) === JSON.stringify({ patch: { persona: 'mac' } }),
      JSON.stringify(single));

    // The merge the dead-channel fallback runs was the second half of the same
    // copy: both controllers applied their deltas to a fresh read with their own
    // loop, including the contract's "absence means protected" rule. It is one
    // function now, so pin its cases the way the delta table is pinned.
    const mergeTable: Array<[string, any, any, any]> = [
      ['a clear drops the origin', { 'https://a': { enabled: false }, 'https://b': { persona: 'mac' } },
        { 'https://a': { clear: true } }, { 'https://b': { persona: 'mac' } }],
      ['a patch merges into the stored entry', { 'https://a': { enabled: false, reason: 'old' } },
        { 'https://a': { patch: { reason: 'new' } } }, { 'https://a': { enabled: false, reason: 'new' } }],
      ['an unset drops just that key', { 'https://a': { enabled: false, persona: 'mac' } },
        { 'https://a': { unset: ['persona'] } }, { 'https://a': { enabled: false } }],
      ['an entry holding only enabled:true is not state, so it is dropped',
        { 'https://a': { enabled: true } }, { 'https://a': { patch: { enabled: true } } }, {}],
      ['an entry holding enabled:false is state and is kept',
        {}, { 'https://a': { patch: { enabled: false } } }, { 'https://a': { enabled: false } }],
      ['an origin the delta does not name is untouched',
        { 'https://other': { enabled: false } }, { 'https://a': { patch: { enabled: false } } },
        { 'https://other': { enabled: false }, 'https://a': { enabled: false } }]
    ];
    const mergeMismatches: string[] = [];
    mergeTable.forEach(function (row) {
      const actual = JSON.stringify(sharedDeltas.applySiteSettingDeltas(row[1], row[2]));
      const expected = JSON.stringify(row[3]);
      if (actual !== expected) mergeMismatches.push(row[0] + ': ' + actual + ' != ' + expected);
    });
    h.assert('IMP-94 the shared merge applies the contract to every case in the table',
      mergeMismatches.length === 0, mergeMismatches.join('; '));
    const mergedFrom = { 'https://a': { enabled: false } };
    const mergedInto = sharedDeltas.applySiteSettingDeltas(mergedFrom, { 'https://b': { patch: { enabled: false } } });
    h.assert('IMP-94 the shared merge returns a new map instead of mutating the read',
      !Object.prototype.hasOwnProperty.call(mergedFrom, 'https://b') &&
      !!mergedInto['https://b'] && mergedInto !== mergedFrom,
      'the fallback would still hand the store it read back to storage');
  }
  // A private copy is what this section exists to prevent, so its absence is
  // asserted rather than assumed - and both HTML entries have to load the shared
  // module before their own controller, or the pages break at runtime.
  const privateCopies = [
    ['options/options.js', js],
    ['popup/popup.js', popup]
  ].filter(function (pair) {
    return pair[1].indexOf('function siteSettingDelta') !== -1 ||
      pair[1].indexOf('function siteSettingDeltas') !== -1 ||
      pair[1].indexOf('function applySiteSettingDeltas') !== -1;
  }).map(function (pair) { return pair[0]; });
  h.assert('IMP-94 neither controller keeps a private copy of the delta helpers',
    privateCopies.length === 0, privateCopies.join(', '));
  // Each controller's dead-channel fallback has to hand the freshly read map and
  // its own deltas to the shared merge - a controller that goes back to its own
  // loop is the copy this section exists to prevent.
  const localWrites = [
    ['options/options.js', js],
    ['popup/popup.js', popup]
  ].filter(function (pair) {
    return pair[1].indexOf('applySiteSettingDeltas(validSiteSettings(data.ss_site_settings)') === -1 ||
      pair[1].indexOf('function writeSiteSettingsLocally') === -1;
  }).map(function (pair) { return pair[0]; });
  h.assert('IMP-94 both controllers merge through the shared function in their fallback',
    localWrites.length === 0, localWrites.join(', '));
  // The delta SHAPE is shared too (type-only: this is the `.ts` source, because
  // the shapes are stripped from the compiled tree). A controller that declares
  // its own interface has re-created the drift one declaration at a time.
  const sharedDeltasSource = h.read('ui/site-settings.ts');
  const optionsSource = h.read('options/options.ts');
  const popupSource = h.read('popup/popup.ts');
  h.assert('IMP-94 the delta shape is declared once, beside its helpers',
    (sharedDeltasSource.match(/interface SiteSettingDelta \{/g) || []).length === 1 &&
    optionsSource.indexOf('interface SiteSettingDelta {') === -1 &&
    popupSource.indexOf('interface SiteSettingDelta {') === -1,
    'a controller declares the delta shape again');
  h.assert('IMP-94 both controllers use the shared ambient delta type',
    optionsSource.indexOf('Record<string, SsSiteSettingDelta>') !== -1 &&
    popupSource.indexOf('Record<string, SsSiteSettingDelta>') !== -1 &&
    optionsSource.indexOf('interface SsSiteSettingDelta {') === -1 &&
    popupSource.indexOf('interface SsSiteSettingDelta {') === -1,
    'a controller re-declares the ambient delta shape instead of using it');
  const loadsSharedBeforeController = [['options', html, 'options.js'], ['popup', popupHtml, 'popup.js']]
    .filter(function (pair) {
      return pair[1].indexOf('../ui/site-settings.js') === -1 ||
        pair[1].indexOf('../ui/site-settings.js') > pair[1].indexOf('src="' + pair[2] + '"');
    }).map(function (pair) { return pair[0]; });
  h.assert('IMP-94 both pages load ui/site-settings.js before their controller',
    loadsSharedBeforeController.length === 0, loadsSharedBeforeController.join(', '));

  // -------------------------------------------------------------------------
  // IMP-66 … IMP-100 / IMP-116: the control-room rows.
  //
  // Each one is a behaviour the suites never drove: an overlapped render, a
  // listener bound after an await, a toast that erased its own warning. They are
  // pinned on the token that carries the behaviour, so a revert fails here.
  // -------------------------------------------------------------------------
  const popupCss = h.read('popup/popup.css');

  h.assert('IMP-66 every pane render is claimed by one token per host',
    js.indexOf('const paneRenderTokens') !== -1 &&
    js.indexOf('function beginPaneRender') !== -1 &&
    js.indexOf('function isPaneRenderCurrent') !== -1 &&
    (js.match(/isPaneRenderCurrent\(/g) || []).length >= 3,
    'a renderer still appends without a token');
  h.assert('IMP-66 the renderers bail out before appending',
    /if \(!isPaneRenderCurrent\('siteList'/.test(js) &&
    /if \(!isPaneRenderCurrent\('overrideList'/.test(js) &&
    /if \(!isPaneRenderCurrent\('diagnosticsBody'/.test(js),
    'a stale render still appends into the winner\'s host');

  h.assert('IMP-67 the popup binds its controls before the status reads',
    popup.indexOf("const toggle = $('siteToggle');") <
      popup.indexOf('await loadDiagnostics();') &&
    /\/\/ IMP-67[\s\S]*await loadDiagnostics\(\);[\s\S]*await loadRotation\(\);\s*\}/.test(popup),
    'a listener is still bound after the awaits');

  h.assert('IMP-68 a dropped key is reported by the caller, not erased by it',
    js.indexOf('let lastSiteSettingsDropped') !== -1 &&
    js.indexOf('function siteSettingsDroppedNote') !== -1 &&
    js.indexOf('lastSiteSettingsDropped = response.dropped.slice()') !== -1 &&
    !/toast\('Ignored invalid site settings: /.test(js),
    'the warning is still toasted where the success toast overwrites it');
  h.assert('IMP-68 the callers append the dropped-key note',
    (js.match(/siteSettingsDroppedNote\(\)/g) || []).length >= 3,
    'a caller still toasts a bare success');

  h.assert('IMP-69 a refused write puts the persona select back',
    /IMP-69[\s\S]{0,600}persona\.value = /.test(js),
    'the row keeps the unsaved value while storage holds the old one');

  h.assert('IMP-70 the slider chip is formatted from the snapped value',
    js.indexOf('// IMP-70') !== -1 &&
    js.indexOf('function syncNumberField') !== -1 &&
    js.indexOf('const NUMBER_FIELD_SYNC_MS = 400;') !== -1 &&
    /input\.addEventListener\('input', debounce\(function \(\) \{\s*syncNumberField\(input, item\.key\);\s*\}, NUMBER_FIELD_SYNC_MS\)\)/.test(js) &&
    js.indexOf('input.min = String(bounds.min);') !== -1,
    'the chip and the slider still disagree after an import');

  h.assert('IMP-71 a failed sync read is not an empty mirror',
    js.indexOf('lastSyncPullError = storageErrorMessage();') !== -1 &&
    js.indexOf('if (lastSyncPullError) return false;') !== -1 &&
    /try \{\s*await chrome\.runtime\.openOptionsPage\(\);\s*\} catch \([A-Za-z_$][\w$]*\) \{/.test(popup),
    'the UI still claims there is nothing to pull, or the promise is dropped');

  h.assert('IMP-72 the reset clears site settings through the worker queue',
    js.indexOf('async function clearAllSiteSettings') !== -1 &&
    js.indexOf('updates[origin] = { clear: true }') !== -1 &&
    !/const sites = await remove\(\[\'ss_site_settings\'\]\)/.test(js),
    'a whole-key write outside the queue is back');

  h.assert('IMP-73 a new override entry is not seeded with enabled: true',
    js.indexOf("const existing = validSiteEntry(store[origin]);") !== -1 &&
    js.indexOf('const built = buildOverrideEntry(existing, fields, touched);') !== -1 &&
    !/entry\.enabled = true/.test(js) &&
    js.indexOf("if (keys.length === 0 || (keys.length === 1 && keys[0] === 'enabled' && entry.enabled !== false)) {") !== -1,
    'the contract says enabled is not state, so a fresh entry must not carry it');

  h.assert('IMP-95 the dead webrtcMode alias is gone',
    js.indexOf('flat.webrtcMode !== undefined') === -1,
    'the alias is back although ssFlatDefaults always carries mode');
  h.assert('IMP-95 NumberBounds holds numbers, not strings',
    /interface NumberBounds \{\s*min: number;\s*max: number;\s*\}/.test(
      h.read('options/options.ts')),
    'every caller has to cast again');
  h.assert('IMP-95 the export path reuses downloadJson',
    js.indexOf("downloadJson(payload, 'shapeshift-config.json')") !== -1 &&
    js.indexOf("downloadJson(payload, 'shapeshift-stats.json')") !== -1,
    'a copy of the create/click/remove/revoke sequence is back');

  // IMP-96: a variable the page's own markup consumes counts as used. IP-55's
  // ring stops are `stop-color="var(--ring-teal)"` in the HTML, so a scan that
  // only looks for `var()` in the sheet reports a live token as dead.
  const unusedVars = (source: string, page: string) => {
    const declared = (source.match(/^\s*--[a-z0-9-]+:/gm) || [])
      .map((line) => line.trim().replace(/:$/, ''));
    return declared.filter((name) =>
      source.indexOf('var(' + name + ')') === -1 &&
      page.indexOf('var(' + name + ')') === -1);
  };
  h.assert('IMP-96 both stylesheets declare no unused variable',
    unusedVars(css, html).length === 0 && unusedVars(popupCss, popupHtml).length === 0,
    JSON.stringify({ options: unusedVars(css, html), popup: unusedVars(popupCss, popupHtml) }));

  h.assert('IMP-97 the nav markup carries no duplicate aria-hidden',
    (html.match(/aria-hidden/g) || []).length ===
      (html.match(/aria-hidden/g) || []).length &&
    (popupHtml.match(/aria-hidden/g) || []).length ===
      (popupHtml.match(/aria-hidden="true"/g) || []).length,
    'a decorative icon is hidden twice');
  h.assert('IMP-97 every nav item is a real button and inactive ones drop aria-current',
    (html.match(/<button(?![^>]*type="button")[^>]*class="nav-item/g) || []).length === 0 &&
    js.indexOf("removeAttribute('aria-current')") !== -1 &&
    js.indexOf("setAttribute('aria-current', 'page')") !== -1,
    'a nav item submits a form, or aria-current="false" is back');

  const aboutRule = /\.about a:hover \{[^}]*\}[\s\S]*?\.about a:active \{[^}]*\}[\s\S]*?\.about a:focus-visible \{[^}]*\}/.exec(css);
  h.assert('IMP-98 the about links have :active and :focus-visible states',
    !!aboutRule && /outline: 2px solid var\(--accent\)/.test(aboutRule[0]),
    'AGENTS.md §5 wants all three states on anything clickable');

  h.assert('IMP-99 the site row buttons name their origin',
    js.indexOf("btn.setAttribute('aria-label', (paused ? 'Resume protection on ' : 'Pause protection on ') + origin)") !== -1 &&
    js.indexOf("rotBtn.setAttribute('aria-label', 'Rotate this site - ' + origin)") !== -1 &&
    // R3-20 (WCAG 2.5.3): the accessible name has to CONTAIN the visible text.
    // The old labels dropped it ("Rotate the identity for ...", "Pause
    // protection on ... for one hour"), which is what the axe rule
    // `label-content-name-mismatch` fails on for a speech-input user.
    js.indexOf("timedBtn.setAttribute('aria-label', 'Pause 1h on ' + origin)") !== -1 &&
    js.indexOf("btn.setAttribute('aria-label', 'Restore defaults (' + label + ')')") !== -1 &&
    js.indexOf("btn.setAttribute('aria-label', 'Pull settings from browser sync')") === -1,
    'a screen reader still lists identical Pause buttons, or a visible label is missing from the accessible name');

  h.assert('IMP-100 filtering moves focus to the filter box, not to <body>',
    js.indexOf('if (!visible && active && (row === active || row.contains(active))) activeHidden = true;') !== -1 &&
    /if \(activeHidden\) \{[\s\S]{0,200}filter\.focus\(\)/.test(js),
    'the keyboard user loses their place when their row is filtered away');

  h.assert('IMP-116 no comment promises the retired rotation history',
    js.indexOf('the capped history') === -1 && popup.indexOf('the history entry') === -1 &&
    js.indexOf('IMP-116') !== -1 && popup.indexOf('IMP-116') !== -1,
    'a comment describes a log nothing writes');

  // -------------------------------------------------------------------------
  // IP-43 / IP-44 / IP-45 / IP-53 - the panes and the tablist
  // -------------------------------------------------------------------------
  const originBlock = sliceBetween(js,
    '// --- origin keys (IP-44) begin ---', '// --- origin keys (IP-44) end ---');
  h.assert('IP-44 the origin key normaliser is a marked, executable block',
    originBlock.length > 0 && originBlock.indexOf('function normalizeOriginKey') !== -1,
    'the import path is back to keying on the literal string');
  const originApi = new Function(originBlock
    + '\nreturn { normalizeOriginKey: normalizeOriginKey, sanitizeSiteSettings: sanitizeSiteSettings };')();
  h.assert('IP-44 an imported origin is keyed canonically',
    originApi.normalizeOriginKey('https://example.com:443') === 'https://example.com' &&
    originApi.normalizeOriginKey('  https://example.com/path  ') === 'https://example.com' &&
    originApi.normalizeOriginKey('http://example.com:80') === 'http://example.com',
    originApi.normalizeOriginKey('https://example.com:443'));
  h.assert('IP-44 a non-http(s) or unparsable origin is dropped',
    originApi.normalizeOriginKey('ftp://example.com') === '' &&
    originApi.normalizeOriginKey('not an origin') === '' &&
    originApi.normalizeOriginKey(42) === '',
    'a forged import key reaches the settings map');
  h.assert('IP-44 the import path uses the normaliser for every key',
    js.indexOf('const origin = normalizeOriginKey(rawOrigin);') !== -1 &&
    js.indexOf("if (!/^https?:\/\/[^\/]+$/i.test(origin)) continue;") === -1,
    'one import path still keys on the raw string');

  // R3-14: the exporter copies site entries verbatim, so this sanitizer is the
  // only place `lastRotation` can survive an export -> import round trip. It was
  // dropped (while the worker's delta path accepts it and both documents list it
  // in the entry shape), so restoring a profile silently restarted every
  // per-origin schedule - and before R3-12 a missing anchor meant the schedule
  // never fired again. The anchor travels with the same ISO validation as
  // `pausedUntil`, and an anchor without a schedule is dropped as inert state.
  const roundTripped = originApi.sanitizeSiteSettings({
    'https://kept.example': { rotationHours: 6, lastRotation: '2026-01-02T03:04:05.000Z', persona: 'mac' },
    'https://garbage.example': { rotationHours: 6, lastRotation: 'not a date' },
    'https://inert.example': { lastRotation: '2026-01-02T03:04:05.000Z' }
  });
  h.assert('R3-14 an imported rotation anchor survives the round trip',
    roundTripped['https://kept.example'].lastRotation === '2026-01-02T03:04:05.000Z' &&
    roundTripped['https://kept.example'].rotationHours === 6 &&
    roundTripped['https://garbage.example'].lastRotation === undefined &&
    roundTripped['https://inert.example'].lastRotation === undefined,
    JSON.stringify(roundTripped));

  // -------------------------------------------------------------------------
  // BUG-27: the Sites pause/resume button branches on the map, not its snapshot.
  //
  // The handler re-read `ss_site_settings` and then branched on `paused` - a value
  // captured when the row was rendered. When another context moved the origin
  // since (Ctrl+Shift+Y, the popup, a second Options tab, a timed pause that
  // lapsed while the row sat there) the button did the opposite of its label and
  // toasted a change that never happened. The handler is a named function so this
  // can be executed, not just read.
  // -------------------------------------------------------------------------
  const toggleBody = sliceBetween(js,
    'async function siteToggleHandler(origin, _paused) {',
    '\n  renderSites();\n  refreshStats();\n}');
  const toggleBlock = 'async function siteToggleHandler(origin, _paused) {' +
    toggleBody + '\n}\n';
  h.assert('BUG-27 the pause/resume handler is a marked, executable block',
    toggleBody.length > 0 &&
    toggleBody.indexOf('const before = read.before;') !== -1 &&
    toggleBody.indexOf('const wasPaused = !globalThis.ssOriginEnabled(validSiteEntry(current[origin]));') !== -1,
    'the handler moved back inline, so the assertions below would test nothing');
  h.assert('BUG-27 the label keeps coming from the render snapshot',
    toggleBlock.indexOf('wasPaused') !== -1 &&
    /function siteToggleHandler\(origin, _paused\)/.test(js) &&
    js.indexOf("btn.textContent = paused ? 'Resume' : 'Pause';") !== -1 &&
    js.indexOf("(paused ? 'Resume protection on ' : 'Pause protection on ') + origin") !== -1,
    'the click-time value leaked into the label or the snapshot into the branch');

  // The real writeSiteSettings() runs here (it is in the per-origin block), so
  // the assertion is about the payload the page really sends - not a stub's idea
  // of it. The fake worker answers success, so the delta is applied and the page
  // is not left guessing.
  function makeToggleApi (seedStore) {
    const state: any = { local: { ss_site_settings: seedStore }, sync: {}, calls: [], messages: [] };
    const chromeStub: any = {
      runtime: {
        lastError: null,
        sendMessage: function (message, callback) {
          state.messages.push(message);
          if (sharedDeltas && message && message.type === 'SS_UPDATE_SITE_SETTING' && message.updates) {
            state.local.ss_site_settings = sharedDeltas.applySiteSettingDeltas(state.local.ss_site_settings, message.updates);
          }
          if (typeof callback === 'function') callback({ success: true });
          return Promise.resolve({ success: true });
        }
      },
      tabs: { query: function (query, cb) { cb([]); } },
      storage: {
        local: { get: function (keys, cb) { cb(state.local); }, set: function (items, cb) { Object.assign(state.local, items); cb(); }, remove: function (keys, cb) { cb(); } },
        sync: { get: function (keys, cb) { cb(state.sync); }, set: function (items, cb) { Object.assign(state.sync, items); cb(); }, remove: function (keys, cb) { cb(); } }
      }
    };
    let api = null;
    try {
      api = new Function('chrome', 'toast', 'globalThis', 'DEFAULTS', 'reloadTabsForOrigin', 'reloadSummary',
        sharedDeltasBlock + '\n' + helpersBlock + '\n' + perOriginBlock + '\n' + toggleBlock
        + '\nreturn { siteToggleHandler: siteToggleHandler };'
      )(chromeStub, function () {}, coreSandbox, coreSandbox.ssFlatDefaults || {},
        async function () { return 0; }, function () { return 'reload the page to apply'; });
    } catch (_) {
      api = { siteToggleHandler: async function () { return undefined; } };
    }
    api.state = state;
    api.siteSettingWrites = function () {
      return state.messages.filter(function (message) { return message && message.type === 'SS_UPDATE_SITE_SETTING'; });
    };
    return api;
  }

  // The row was rendered as "Pause" (not paused) and the origin was paused by
  // something else before the click: the action must be a RESUME.
  const resumeApi = makeToggleApi({ 'https://a.example': { enabled: false, reason: 'Paused in options' } });
  await resumeApi.siteToggleHandler('https://a.example', false);
  const resumeWrites = resumeApi.siteSettingWrites();
  h.assert('BUG-27 a stale "Pause" row resumes when the map says the origin is paused',
    resumeWrites.length === 1 &&
    resumeWrites[0].updates['https://a.example'].clear === true &&
    resumeApi.state.local.ss_site_settings['https://a.example'] === undefined,
    JSON.stringify({ writes: resumeWrites, store: resumeApi.state.local.ss_site_settings }));
  // The mirror case: rendered as "Resume" (the row believed it was paused) while
  // another context resumed it. The stale label must not re-pause the origin.
  const pausedApi = makeToggleApi({ 'https://a.example': { enabled: true } });
  await pausedApi.siteToggleHandler('https://a.example', true);
  const pausedWrites = pausedApi.siteSettingWrites();
  const pausedEntry = pausedApi.state.local.ss_site_settings['https://a.example'];
  h.assert('BUG-27 a stale "Resume" row pauses when the map says the origin is protected',
    pausedWrites.length === 1 &&
    pausedWrites[0].updates['https://a.example'].patch.enabled === false &&
    pausedEntry && pausedEntry.enabled === false,
    JSON.stringify({ writes: pausedWrites, store: pausedApi.state.local.ss_site_settings }));
  // A timed pause whose expiry lapsed while the row sat on screen reads as
  // protected through the shared predicate, so the stale "Resume" row must
  // re-pause rather than write a second resume.
  const lapsedApi = makeToggleApi({
    'https://a.example': { enabled: false, pausedUntil: '2000-01-01T00:00:00.000Z' }
  });
  await lapsedApi.siteToggleHandler('https://a.example', true);
  const lapsedWrites = lapsedApi.siteSettingWrites();
  const lapsedEntry = lapsedApi.state.local.ss_site_settings['https://a.example'];
  h.assert('BUG-27 a lapsed timed pause re-pauses instead of resuming again',
    lapsedWrites.length === 1 &&
    (lapsedWrites[0].updates['https://a.example'].unset || []).indexOf('pausedUntil') !== -1 &&
    lapsedEntry && lapsedEntry.enabled === false && lapsedEntry.pausedUntil === undefined,
    JSON.stringify({ writes: lapsedWrites, store: lapsedApi.state.local.ss_site_settings }));

  // -------------------------------------------------------------------------
  // FEAT-01: per-origin noiseOverrides.timingJitter gets a control and a
  // round-trip.
  //
  // core/config.js ssMergeOriginOverrides merges `noiseOverrides` over the
  // effective config and content/bootstrap.js hands that config to core/timing.js,
  // so the override really drives the jitter magnitude - but the only control
  // wrote geolocation.noiseLevel and the import sanitizer dropped every other key,
  // which made the feature unreachable from the product.
  // -------------------------------------------------------------------------
  const jitterBlock = sliceBetween(js,
    '// --- per-origin timing jitter (FEAT-01) begin ---', '// --- per-origin timing jitter (FEAT-01) end ---');
  h.assert('FEAT-01 the timing-jitter helpers are a marked, executable block',
    jitterBlock.indexOf('function setSiteTimingJitter') !== -1 &&
    jitterBlock.indexOf('function siteTimingJitterValue') !== -1,
    'a marker moved, so the assertions below would test nothing');
  const jitterApi = new Function('DEFAULTS', 'globalThis',
    clampBlock + '\n' + jitterBlock
    + '\nreturn { setSiteTimingJitter: setSiteTimingJitter, siteTimingJitterValue: siteTimingJitterValue,'
    + ' clampNumber: clampNumber };')(
    coreSandbox.ssFlatDefaults || {}, coreSandbox);
  const engineJitterBounds = coreSandbox.ssConfigNumericBounds.timingJitter;
  // The control clamps through the shared table, so its reachable range is the
  // engine's - not a literal copied into the page.
  h.assert('FEAT-01 the control is bounded by the engine table, not a local literal',
    jitterApi.clampNumber('timingJitter', 999) === engineJitterBounds[1] &&
    jitterApi.clampNumber('timingJitter', -5) === engineJitterBounds[0] &&
    /SITE_TIMING_JITTER/.test(js) === false,
    JSON.stringify({
      clamped: jitterApi.clampNumber('timingJitter', 999),
      engine: engineJitterBounds
    }));
  const storedJitter = jitterApi.setSiteTimingJitter({}, 'https://j.example', 5);
  h.assert('FEAT-01 an entered jitter is written as noiseOverrides.timingJitter',
    storedJitter['https://j.example'].noiseOverrides.timingJitter === 5,
    JSON.stringify(storedJitter['https://j.example']));
  const clampedJitter = jitterApi.setSiteTimingJitter({}, 'https://j.example', 999);
  h.assert('FEAT-01 an out-of-range jitter is clamped to the engine bounds',
    clampedJitter['https://j.example'].noiseOverrides.timingJitter === engineJitterBounds[1],
    JSON.stringify(clampedJitter['https://j.example']));
  const clearedJitter = jitterApi.setSiteTimingJitter(storedJitter, 'https://j.example', 0);
  h.assert('FEAT-01 clearing a jitter override leaves no inert entry behind',
    clearedJitter['https://j.example'] === undefined,
    JSON.stringify(clearedJitter));
  const keptGeo = jitterApi.setSiteTimingJitter(
    { 'https://j.example': { noiseOverrides: { geolocation: { noiseLevel: 0.4 } } } }, 'https://j.example', 0);
  h.assert('FEAT-01 clearing the jitter keeps a sibling override',
    keptGeo['https://j.example'].noiseOverrides.timingJitter === undefined &&
    keptGeo['https://j.example'].noiseOverrides.geolocation.noiseLevel === 0.4,
    JSON.stringify(keptGeo['https://j.example']));
  h.assert('FEAT-01 the stored override reads back as the control value',
    jitterApi.siteTimingJitterValue({ noiseOverrides: { timingJitter: 7.5 } }) === 7.5 &&
    jitterApi.siteTimingJitterValue({ noiseOverrides: { geolocation: { noiseLevel: 0.4 } } }) === 0 &&
    jitterApi.siteTimingJitterValue(null) === 0,
    'the row cannot show what the engine is applying');
  // The same row writes it, through the same bounds lookup the other numeric
  // override uses.
  const overrideHandler = sliceBetween(js, "if ($('addOverrideBtn'))", "if ($('addSiteBtn'))");
  const overrideFormBlock = sliceBetween(js,
    '// --- override form (BUG-42) begin ---', '// --- override form (BUG-42) end ---');
  h.assert('FEAT-01 the overrides row writes the jitter field it renders',
    overrideHandler.indexOf("$('overrideTimingJitter')") !== -1 &&
    overrideFormBlock.length > 0 &&
    /clampNumber\('timingJitter', fields\.timingJitter\)/.test(overrideFormBlock) &&
    /setSiteTimingJitter\(\{ __target: entry \}, '__target', jitterValue\)/.test(overrideFormBlock),
    'the control renders but nothing persists it');
  h.assert('FEAT-01 the overrides row resets the jitter field after a save',
    /overrideJitter\.value = '';/.test(overrideHandler),
    'the row keeps a value it already wrote');
  // The import sanitizer is the only path a site entry can take from a file, so a
  // backup has to carry the override and a hand-edited file has to be clamped.
  const jitterRoundTrip = originApi.sanitizeSiteSettings({
    'https://kept.example': { noiseOverrides: { timingJitter: 5 } },
    'https://both.example': { noiseOverrides: { geolocation: { noiseLevel: 0.5 }, timingJitter: 3 } },
    'https://over.example': { noiseOverrides: { timingJitter: 5000 } },
    'https://bad.example': { noiseOverrides: { timingJitter: 'lots' } }
  });
  h.assert('FEAT-01 an imported jitter override survives the round trip',
    jitterRoundTrip['https://kept.example'].noiseOverrides.timingJitter === 5 &&
    jitterRoundTrip['https://both.example'].noiseOverrides.timingJitter === 3 &&
    jitterRoundTrip['https://both.example'].noiseOverrides.geolocation.noiseLevel === 0.5,
    JSON.stringify(jitterRoundTrip));
  h.assert('FEAT-01 an imported jitter is clamped and a non-number is dropped',
    jitterRoundTrip['https://over.example'].noiseOverrides.timingJitter === engineJitterBounds[1] &&
    jitterRoundTrip['https://bad.example'].noiseOverrides === undefined,
    JSON.stringify(jitterRoundTrip));
  const clearedRoundTrip = originApi.sanitizeSiteSettings({
    'https://gone.example': { noiseOverrides: { timingJitter: 0 } }
  });
  h.assert('FEAT-01 an import cannot install an inert zero override',
    clearedRoundTrip['https://gone.example'].noiseOverrides === undefined,
    JSON.stringify(clearedRoundTrip));
  h.assert('FEAT-01 the new control is declared in the markup with an accessible name',
    /id="overrideTimingJitter"[^>]*class="input--small"[^>]*aria-label=/.test(html),
    'the field has no label for a screen reader');

  h.assert('IP-43 both site panes refuse to assert protection after a failed read',
    (js.match(/Site settings could not be read \(' \+ lastReadError/g) || []).length === 2 &&
    js.indexOf("note.setAttribute('role', 'alert');") !== -1,
    'a failed read still renders "Protection is active on every site."');
  h.assert('IP-43 the refusal keeps the pane focus restoration',
    js.indexOf("restorePaneFocus('siteList', focusKey);") !== -1 &&
    js.indexOf("restorePaneFocus('overrideList', focusKey);") !== -1,
    'the focus restoration is skipped on the error path');

  h.assert('IP-45 both controllers handle a main() rejection',
    /main\(\)\.catch\(reportInitFailure\)/.test(js) &&
    /main\(\)\.catch\(reportInitFailure\)/.test(popup),
    'a throw before the first paint is an unhandled rejection again');

  h.assert('IP-53 the sidebar is a tablist with one tab stop',
    /<nav[^>]*role="tablist"/.test(html) &&
    (html.match(/role="tab"/g) || []).length === 7 &&
    (html.match(/aria-controls="panel-/g) || []).length === 7 &&
    (html.match(/role="tabpanel"/g) || []).length === 7 &&
    js.indexOf("items[i].setAttribute('aria-selected', current ? 'true' : 'false');") !== -1,
    'the nav is a row of buttons with no selection model');
  h.assert('IP-53 the tablist moves with the arrow keys',
    js.indexOf("event.key === 'ArrowRight' || event.key === 'ArrowDown'") !== -1 &&
    js.indexOf("event.key === 'Home'") !== -1 &&
    js.indexOf('target.focus();') !== -1,
    'a keyboard user has to tab through all seven items');

  // -------------------------------------------------------------------------
  // Round 8: BUG-38 import review/apply, BUG-39 rotation status, BUG-40 tablist
  // separation, BUG-41 corrupt site settings, BUG-42 override form, BUG-43 read
  // failure scope, BUG-48 explicit-port reloads, FEAT-04 unsaved guard.
  // -------------------------------------------------------------------------
  const removedConfig = importApi.diffConfig({ noiseLevel: 0.001, hideGamepads: true }, { noiseLevel: 0.001 });
  h.assert('BUG-38 the review lists a config key the backup removed',
    removedConfig.length === 1 && removedConfig[0].key === 'hideGamepads' &&
    removedConfig[0].from === true && Object.prototype.hasOwnProperty.call(removedConfig[0], 'to') &&
    removedConfig[0].to === undefined,
    JSON.stringify(removedConfig));

  const storedSite = {
    enabled: false,
    reason: 'Paused by user',
    pausedUntil: '2099-01-01T00:00:00.000Z',
    rotationHours: 6,
    lastRotation: '2026-01-01T00:00:00.000Z',
    persona: 'mac',
    noiseOverrides: { geolocation: { noiseLevel: 0.4 }, timingJitter: 3 }
  };
  const mergedPersona = importApi.mergeImportedSiteEntry(storedSite, { persona: 'windows' });
  h.assert('BUG-38 an imported persona merges over a stored pause and keeps every other override',
    mergedPersona.persona === 'windows' && mergedPersona.enabled === false &&
    mergedPersona.reason === 'Paused by user' && mergedPersona.pausedUntil === storedSite.pausedUntil &&
    mergedPersona.rotationHours === 6 && mergedPersona.lastRotation === storedSite.lastRotation &&
    mergedPersona.noiseOverrides.geolocation.noiseLevel === 0.4 &&
    mergedPersona.noiseOverrides.timingJitter === 3,
    JSON.stringify(mergedPersona));
  const mergedJitter = importApi.mergeImportedSiteEntry(storedSite, { noiseOverrides: { timingJitter: 7 } });
  h.assert('BUG-38 an imported jitter keeps the stored geolocation override and the pause',
    mergedJitter.enabled === false && mergedJitter.noiseOverrides.timingJitter === 7 &&
    mergedJitter.noiseOverrides.geolocation.noiseLevel === 0.4 && mergedJitter.persona === 'mac',
    JSON.stringify(mergedJitter));
  const mergedResume = importApi.mergeImportedSiteEntry(storedSite, { enabled: true });
  h.assert('BUG-38 only an explicit enabled:true in the backup lifts the stored pause',
    mergedResume.enabled === true && mergedResume.reason === undefined &&
    mergedResume.pausedUntil === undefined && mergedResume.persona === 'mac' &&
    mergedResume.noiseOverrides.timingJitter === 3,
    JSON.stringify(mergedResume));
  const siteReview = importApi.diffSiteSettings(
    { 'https://a.example': storedSite },
    { 'https://a.example': { persona: 'windows' }, 'https://b.example': { persona: 'linux' } }
  );
  h.assert('BUG-38 the review lists site-settings changes per origin',
    siteReview.length === 2 &&
    siteReview[0].origin === 'https://a.example' && siteReview[0].to.persona === 'windows' &&
    siteReview[0].to.enabled === false && siteReview[1].origin === 'https://b.example' &&
    siteReview[1].to.persona === 'linux',
    JSON.stringify(siteReview));
  h.assert('BUG-38 an import that changes nothing in site settings lists no site row',
    importApi.diffSiteSettings(
      { 'https://a.example': { enabled: false, persona: 'mac' } },
      { 'https://a.example': { persona: 'mac' } }
    ).length === 0,
    'an identical site entry was reported as a change');
  h.assert('BUG-38 a partial config file is recognised and a complete one is not',
    importApi.importConfigIsPartial({ noiseLevel: 0.1 }, { noiseLevel: 0.1, hideGamepads: true }) === true &&
    importApi.importConfigIsPartial({ noiseLevel: 0.1, hideGamepads: true }, { noiseLevel: 0.1, hideGamepads: true }) === false,
    'partial detection disagrees with the schema defaults');

  const readGuardBlock = sliceBetween(js,
    '// --- config read guard (UI-05) begin ---', '// --- config read guard (UI-05) end ---');
  const applyImportBody = 'async function applyPendingImport(pending) {'
    + sliceBetween(js, 'async function applyPendingImport(pending) {', '\n// FEAT-04: the review list shown');
  h.assert('BUG-38 the reviewed-import applier is executable outside the browser',
    readGuardBlock.length > 0 && applyImportBody.indexOf('async function applyPendingImport') !== -1,
    'the apply path cannot be exercised');

  function makeApplyApi (options) {
    const opts = options || {};
    const state: any = { local: opts.local || {}, sync: {}, calls: [], messages: [] };
    const chromeStub: any = {
      runtime: {
        lastError: null,
        sendMessage: function (message, callback) {
          state.messages.push(message);
          if (message && message.type === 'SS_UPDATE_SITE_SETTING') {
            if (opts.failSites) {
              const refusal = { success: false, error: 'site write refused', code: 'write-failed' };
              if (typeof callback === 'function') callback(refusal);
              return Promise.resolve(refusal);
            }
            if (sharedDeltas && message.updates) {
              state.local.ss_site_settings = sharedDeltas.applySiteSettingDeltas(
                state.local.ss_site_settings, message.updates);
            }
          }
          const reply = { success: true };
          if (typeof callback === 'function') callback(reply);
          return Promise.resolve(reply);
        }
      },
      storage: {
        local: {
          get: function (keys, cb) { cb(state.local); },
          set: function (items, cb) {
            state.calls.push('local:set:' + Object.keys(items).join(','));
            Object.assign(state.local, items);
            cb();
          },
          remove: function (keys, cb) {
            (Array.isArray(keys) ? keys : [keys]).forEach(function (key) { delete state.local[key]; });
            cb();
          }
        },
        sync: {
          get: function (keys, cb) { cb(state.sync); },
          set: function (items, cb) { Object.assign(state.sync, items); cb(); },
          remove: function (keys, cb) { cb(); }
        }
      }
    };
    let api: any = null;
    try {
      api = new Function('chrome', 'toast', 'globalThis', 'DEFAULTS',
        sharedDeltasBlock + '\n' + helpersBlock + '\n' + perOriginBlock + '\n' + writeBlock + '\n'
        + readGuardBlock + '\n' + importBlock + '\n' + applyImportBody
        + '\nreturn { applyPendingImport: applyPendingImport };')(
        chromeStub, function () {}, coreSandbox, coreSandbox.ssFlatDefaults || {});
    } catch (_) {
      api = { applyPendingImport: async function () { return { ok: false, reason: 'not implemented' }; } };
    }
    return { api: api, state: state };
  }

  const partialApply = makeApplyApi({ local: { ssConfig: { canvasNoiseStrength: 2, enableCanvasProtection: false } } });
  const partialResult = await partialApply.api.applyPendingImport({
    config: { canvasNoiseStrength: 5 }, flatIncoming: { canvasNoiseStrength: 5 }, partial: true,
    siteSettings: null, dropped: []
  });
  h.assert('BUG-38 a partial backup merges over the stored config instead of resetting omitted keys',
    partialResult.ok === true && partialApply.state.local.ssConfig.canvasNoiseStrength === 5 &&
    partialApply.state.local.ssConfig.enableCanvasProtection === false,
    JSON.stringify({ result: partialResult, stored: partialApply.state.local.ssConfig }));
  const completeApply = makeApplyApi({ local: { ssConfig: { canvasNoiseStrength: 2, hideGamepads: true } } });
  const completeResult = await completeApply.api.applyPendingImport({
    config: { canvasNoiseStrength: 2 }, partial: false, siteSettings: null, dropped: []
  });
  h.assert('BUG-38 a complete backup replaces the config, dropping a key it no longer carries',
    completeResult.ok === true && completeApply.state.local.ssConfig.canvasNoiseStrength === 2 &&
    completeApply.state.local.ssConfig.hideGamepads === undefined,
    JSON.stringify({ result: completeResult, stored: completeApply.state.local.ssConfig }));

  const mergedApply = makeApplyApi({
    local: {
      ssConfig: { canvasNoiseStrength: 2 },
      ss_site_settings: { 'https://a.example': JSON.parse(JSON.stringify(storedSite)) }
    }
  });
  const mergedResult = await mergedApply.api.applyPendingImport({
    config: { canvasNoiseStrength: 2 }, partial: false, dropped: [],
    siteSettings: { 'https://a.example': { persona: 'windows' } }
  });
  const mergedStored = mergedApply.state.local.ss_site_settings['https://a.example'];
  h.assert('BUG-38 applying a site import merges field by field and keeps the pause and overrides',
    mergedResult.ok === true && mergedStored.persona === 'windows' && mergedStored.enabled === false &&
    mergedStored.reason === 'Paused by user' && mergedStored.rotationHours === 6 &&
    mergedStored.noiseOverrides.geolocation.noiseLevel === 0.4 &&
    mergedStored.noiseOverrides.timingJitter === 3,
    JSON.stringify({ result: mergedResult, entry: mergedStored }));

  const partialFailureApply = makeApplyApi({
    local: { ssConfig: { canvasNoiseStrength: 2 }, ss_site_settings: {} }, failSites: true
  });
  const partialFailure = await partialFailureApply.api.applyPendingImport({
    config: { canvasNoiseStrength: 4 }, partial: false, dropped: [],
    siteSettings: { 'https://a.example': { persona: 'mac' } }
  });
  h.assert('BUG-38 a failed second write reports partial success after the config already landed',
    partialFailure.ok === false && partialFailure.partial === true &&
    partialFailure.configApplied === true && /site write refused/.test(partialFailure.reason) &&
    partialFailureApply.state.local.ssConfig.canvasNoiseStrength === 4,
    JSON.stringify({ result: partialFailure, stored: partialFailureApply.state.local.ssConfig }));

  // BUG-41: corrupt maps/entries are never spread, and a failed read is never a
  // successful write.
  const corruptMapChrome = makeChrome({ failMessage: true });
  corruptMapChrome.state.local.ss_site_settings = 'garbage';
  const corruptMapApi = makeApi(corruptMapChrome.chrome);
  const corruptMapWrote = await corruptMapApi.writeSiteSettingsLocally({
    'https://a.example': { patch: { enabled: false, reason: 'Paused in popup' } }
  });
  const corruptMapStore = corruptMapChrome.state.local.ss_site_settings;
  h.assert('BUG-41 a corrupt site-settings string is cleared and replaced by a clean map',
    corruptMapWrote === true && corruptMapStore && typeof corruptMapStore === 'object' &&
    !Array.isArray(corruptMapStore) && Object.keys(corruptMapStore).join(',') === 'https://a.example' &&
    corruptMapStore['https://a.example'].enabled === false &&
    corruptMapChrome.state.calls.indexOf('local:remove:ss_site_settings') !== -1,
    JSON.stringify({ wrote: corruptMapWrote, store: corruptMapStore, calls: corruptMapChrome.state.calls }));
  const corruptEntryChrome = makeChrome({ failMessage: true });
  corruptEntryChrome.state.local.ss_site_settings = {
    'https://a.example': 'garbage',
    'https://b.example': { enabled: false, reason: 'Paused in options' }
  };
  const corruptEntryWrote = await makeApi(corruptEntryChrome.chrome).writeSiteSettingsLocally({
    'https://a.example': { patch: { persona: 'mac' } }
  });
  const corruptEntryStore = corruptEntryChrome.state.local.ss_site_settings;
  h.assert('BUG-41 a corrupt entry is replaced by the delta and never spread into character fields',
    corruptEntryWrote === true && corruptEntryStore['https://a.example'].persona === 'mac' &&
    corruptEntryStore['https://a.example']['0'] === undefined &&
    corruptEntryStore['https://b.example'].enabled === false,
    JSON.stringify(corruptEntryStore));
  const failedReadChrome = makeChrome({ failMessage: true });
  failedReadChrome.state.local.ss_site_settings = 'garbage';
  failedReadChrome.chrome.storage.local.get = function (keys, cb) {
    failedReadChrome.chrome.runtime.lastError = { message: 'storage is locked' };
    cb({});
    failedReadChrome.chrome.runtime.lastError = null;
  };
  const failedReadApi = makeApi(failedReadChrome.chrome);
  const failedReadWrote = await failedReadApi.writeSiteSettingsLocally({
    'https://a.example': { patch: { enabled: false } }
  });
  h.assert('BUG-41 a failed site-settings read refuses the write instead of reporting success',
    failedReadWrote === false && failedReadChrome.state.calls.indexOf('local:set:ss_site_settings') === -1 &&
    /storage is locked/.test(failedReadApi.lastReadError()),
    JSON.stringify({ wrote: failedReadWrote, calls: failedReadChrome.state.calls, error: failedReadApi.lastReadError() }));
  const corruptResetChrome = makeChrome({});
  corruptResetChrome.state.local.ss_site_settings = 'garbage';
  const corruptReset = await makeApi(corruptResetChrome.chrome).clearAllSiteSettings();
  h.assert('BUG-41 reset actually removes a corrupt site-settings key',
    corruptReset === true &&
    !Object.prototype.hasOwnProperty.call(corruptResetChrome.state.local, 'ss_site_settings') &&
    corruptResetChrome.state.calls.indexOf('local:remove:ss_site_settings') !== -1,
    JSON.stringify({ cleared: corruptReset, calls: corruptResetChrome.state.calls, local: corruptResetChrome.state.local }));

  // BUG-42: the override form only submits touched fields.
  const overrideFormSource = sliceBetween(js,
    '// --- override form (BUG-42) begin ---', '// --- override form (BUG-42) end ---');
  h.assert('BUG-42 the override form builder is a marked, executable block',
    overrideFormSource.length > 0 && overrideFormSource.indexOf('function buildOverrideEntry') !== -1,
    'the form logic moved back inline and cannot be exercised');
  const overrideApi = new Function('DEFAULTS', 'globalThis',
    helpersBlock + '\n' + clampBlock + '\n' + jitterBlock + '\n' + overrideFormSource
    + '\nreturn { buildOverrideEntry: buildOverrideEntry };')(
    coreSandbox.ssFlatDefaults || {}, coreSandbox);
  const formFields = { rotationHours: '', persona: '', noiseLevel: '', timingJitter: '' };
  const rotationOnly = overrideApi.buildOverrideEntry(
    storedSite, Object.assign({}, formFields, { rotationHours: '72' }), { rotationHours: true });
  h.assert('BUG-42 editing only the schedule keeps persona, geolocation, jitter and the pause',
    rotationOnly.ok === true && rotationOnly.entry.rotationHours === 72 &&
    rotationOnly.entry.persona === 'mac' && rotationOnly.entry.enabled === false &&
    rotationOnly.entry.reason === 'Paused by user' &&
    rotationOnly.entry.noiseOverrides.geolocation.noiseLevel === 0.4 &&
    rotationOnly.entry.noiseOverrides.timingJitter === 3,
    JSON.stringify(rotationOnly));
  const clearedRotation = overrideApi.buildOverrideEntry(
    storedSite, formFields, { rotationHours: true });
  h.assert('BUG-42 clearing rotationHours drops the orphaned lastRotation and keeps the rest',
    clearedRotation.ok === true && clearedRotation.entry.rotationHours === undefined &&
    clearedRotation.entry.lastRotation === undefined && clearedRotation.entry.persona === 'mac' &&
    clearedRotation.entry.noiseOverrides.timingJitter === 3,
    JSON.stringify(clearedRotation));
  const jitterClearedOverride = overrideApi.buildOverrideEntry(
    storedSite, formFields, { timingJitter: true });
  h.assert('BUG-42 clearing timing jitter removes only that override',
    jitterClearedOverride.ok === true && jitterClearedOverride.entry.noiseOverrides.timingJitter === undefined &&
    jitterClearedOverride.entry.noiseOverrides.geolocation.noiseLevel === 0.4 &&
    jitterClearedOverride.entry.persona === 'mac' && jitterClearedOverride.entry.rotationHours === 6,
    JSON.stringify(jitterClearedOverride));
  const clearedPersona = overrideApi.buildOverrideEntry(
    storedSite, formFields, { persona: true });
  h.assert('BUG-42 clearing the persona keeps the schedule and noise overrides',
    clearedPersona.ok === true && clearedPersona.entry.persona === undefined &&
    clearedPersona.entry.rotationHours === 6 &&
    clearedPersona.entry.noiseOverrides.timingJitter === 3,
    JSON.stringify(clearedPersona));
  const untouchedIgnored = overrideApi.buildOverrideEntry(
    storedSite, { rotationHours: '', persona: 'windows', noiseLevel: '0.9', timingJitter: '19' },
    { rotationHours: true });
  h.assert('BUG-42 an untouched control cannot overwrite the stored field',
    untouchedIgnored.ok === true && untouchedIgnored.entry.persona === 'mac' &&
    untouchedIgnored.entry.noiseOverrides.geolocation.noiseLevel === 0.4 &&
    untouchedIgnored.entry.noiseOverrides.timingJitter === 3,
    JSON.stringify(untouchedIgnored));
  const freshOverride = overrideApi.buildOverrideEntry(
    undefined, Object.assign({}, formFields, { persona: 'windows' }), { persona: true });
  h.assert('BUG-42 a fresh override never carries enabled:true',
    freshOverride.ok === true && freshOverride.entry.persona === 'windows' &&
    freshOverride.entry.enabled === undefined,
    JSON.stringify(freshOverride));
  h.assert('BUG-42 the form prefills from the stored entry and tracks touched controls',
    js.indexOf("overrideInput.addEventListener('input', async function ()") !== -1 &&
    js.indexOf("control.dataset.touched = '1'") !== -1 &&
    js.indexOf('overridePersona.value = sitePersonaValue(entry);') !== -1 &&
    js.indexOf('const touchedKeys = Object.keys(touched).filter') !== -1,
    'the form still submits every blank field as a deletion');

  // BUG-43: stats/session failures are action-scoped.
  const actionFailureBody = sliceBetween(js, 'function reportActionFailure(action, error) {', '\n}\n');
  h.assert('BUG-43 an action-scoped read failure never disables Save or adds the config banner',
    actionFailureBody.length > 0 &&
    actionFailureBody.indexOf('saveBtn') === -1 &&
    actionFailureBody.indexOf('configReadError') === -1 &&
    actionFailureBody.indexOf('sideStatus') === -1 &&
    actionFailureBody.indexOf("toast(action + ' failed: ' + message)") !== -1,
    'a failed statistics export still costs the user their unsaved edits');
  h.assert('BUG-43 only the config half of diagnostics export uses the config read-failure path',
    js.indexOf("if (result && result.configRead) reportReadFailure('Exporting diagnostics');") !== -1 &&
    js.indexOf("reportReadFailure('Exporting statistics')") === -1 &&
    js.indexOf("reportActionFailure('Exporting statistics'") !== -1 &&
    js.indexOf('configRead: false') !== -1 &&
    js.indexOf('configRead: true') !== -1,
    'a session or stats failure is still reported as unreadable config');

  // BUG-44: options diagnostics scope/rows/stats guard.
  h.assert('BUG-44 the diagnostics pane renders corrupt site-entry rows with their time',
    /if \(diagnostics\.corruptSiteEntry\) \{[\s\S]{0,500}Corrupt site entry at/.test(js) &&
    js.indexOf('corruptSiteEntryAt') !== -1,
    'a replaced corrupt entry stays invisible in Diagnostics');
  h.assert('BUG-44 refreshStats paints nothing after a failed read',
    /async function refreshStats\s*\(\) \{[\s\S]{0,600}if \(lastReadError\) return;/.test(js),
    'a failed stats read overwrites the counters with zeros');
  h.assert('BUG-44 diagnostics scope checks lastReadError and resolves perOriginFingerprint',
    /async function resolveDiagnosticsScope[\s\S]*?if \(lastReadError\) \{[\s\S]{0,300}scope\.protected = null;/.test(js) &&
    /scope\.perOriginFingerprint = typeof resolvedConfig\.perOriginFingerprint === 'boolean'/.test(js) &&
    js.indexOf('scope.readError = lastReadError;') !== -1,
    'a failed site-settings read is still reported as a confident scope');

  // BUG-48: explicit-port origins reload by parsed origin, not a match pattern.
  const reloadOriginBody = sliceBetween(js,
    'async function reloadTabsForOrigin(origin) {', '\n// UI-07: the worker honours');
  h.assert('BUG-48 reloadTabsForOrigin is a marked, executable block',
    reloadOriginBody.length > 0 && reloadOriginBody.indexOf('new URL(tab.url).origin') !== -1,
    'the explicit-port reload fix is missing');
  const reloadOriginApi = new Function('chrome', 'reloadTab',
    helpersBlock + '\n' + 'async function reloadTabsBounded(tabs){let n=0;for(const t of tabs){if(await reloadTab(t.id))n++;}return n;}\n'
    + 'async function reloadTabsForOrigin(origin) {' + reloadOriginBody
    + '\nreturn reloadTabsForOrigin;');
  const reloadQueries = [];
  const reloadedIds = [];
  const portTabs = [
    { id: 1, url: 'https://localhost:3000/a' },
    { id: 2, url: 'https://localhost:3000.evil.test/a' },
    { id: 3, url: 'http://localhost:3000/b' },
    { id: 4, url: 'https://other.test:8443/' }
  ];
  const portChrome = {
    runtime: { lastError: null },
    tabs: {
      query: function (query, cb) { reloadQueries.push(query); cb(portTabs); }
    }
  };
  const reloadTabsForOriginApi = reloadOriginApi(
    portChrome, async function (id) { reloadedIds.push(id); return true; });
  const portReloaded = await reloadTabsForOriginApi('https://localhost:3000');
  h.assert('BUG-48 an explicit-port origin reloads only the tabs whose parsed origin matches',
    portReloaded === 1 && reloadedIds.length === 1 && reloadedIds[0] === 1 &&
    reloadQueries.length === 1 && Array.isArray(reloadQueries[0].url) &&
    reloadQueries[0].url.indexOf('http://*/*') !== -1 &&
    reloadQueries[0].url.indexOf('https://*/*') !== -1,
    JSON.stringify({ reloaded: portReloaded, ids: reloadedIds, queries: reloadQueries }));
  const customPortReloaded = await reloadTabsForOriginApi('https://other.test:8443');
  h.assert('BUG-48 a non-default https port matches its own origin exactly',
    customPortReloaded === 1 && reloadedIds[reloadedIds.length - 1] === 4,
    JSON.stringify({ reloaded: customPortReloaded, ids: reloadedIds }));
  const failedQueryChrome = {
    runtime: { lastError: null },
    tabs: {
      query: function (query, cb) {
        failedQueryChrome.runtime.lastError = { message: 'tabs query failed' };
        cb([]);
        failedQueryChrome.runtime.lastError = null;
      }
    }
  };
  const failedQueryReloaded = await reloadOriginApi(
    failedQueryChrome, async function () { return true; })('https://localhost:3000');
  h.assert('BUG-48 a refused tabs query reloads nothing instead of throwing',
    failedQueryReloaded === 0, String(failedQueryReloaded));

  // FEAT-04: unsaved-edit guard, discard action and rounded per-origin intervals.
  h.assert('FEAT-04 per-origin rotation offers every 3 days and every 7 days',
    /<option value="72">Every 3 days<\/option>/.test(html) &&
    /<option value="168">Every 7 days<\/option>/.test(html),
    'the per-origin select still stops at 24 hours');
  h.assert('FEAT-04 the topbar offers a Discard changes action',
    /id="discardBtn"[^>]*disabled[^>]*>Discard changes<\/button>/.test(html) &&
    js.indexOf("$('discardBtn').addEventListener('click'") !== -1 &&
    js.indexOf("toast('Unsaved changes discarded')") !== -1 &&
    js.indexOf('if (discard) discard.disabled = pending.length === 0;') !== -1,
    'there is no way to restore stored values without reloading');
  h.assert('FEAT-04 beforeunload guards dirty edits but skips the page\'s own reloads',
    js.indexOf("window.addEventListener('beforeunload'") !== -1 &&
    js.indexOf('if (internalReloadPending) return;') !== -1 &&
    js.indexOf('event.preventDefault();') !== -1 &&
    js.indexOf('function reloadPageInternally') !== -1 &&
    (js.match(/location\.reload\(\)/g) || []).length === 1,
    'closing the page still drops unsaved edits, or an internal reload prompts');

  // BUG-39: the rotation card reads the worker status and keeps ticking.
  h.assert('BUG-39 options renders rotation status from the worker and refreshes it',
    js.indexOf("type: 'GET_ROTATION_STATUS'") !== -1 &&
    js.indexOf('async function refreshRotationStatus') !== -1 &&
    js.indexOf('function startRotationTicker') !== -1 &&
    js.indexOf("document.addEventListener('visibilitychange'") !== -1 &&
    js.indexOf('refreshRotationStatus();') !== -1,
    'the rotation card still derives its own schedule and never refreshes');
  const rotationCopyBlock = sliceBetween(js,
    '// --- rotation status copy (P-1) begin ---', '// --- rotation status copy (P-1) end ---');
  h.assert('BUG-39 the rotation copy no longer branches on the global auto-rotate flag',
    rotationCopyBlock.indexOf('autoRotateFingerprint') === -1 &&
    rotationCopyBlock.indexOf('rotationIntervalHours') === -1,
    'the card can still say rotation is off while a per-origin schedule is armed');

  // BUG-40: arrows move selection without stealing focus to the heading.
  h.assert('BUG-40 keyboard tab movement is separate from click activation',
    js.indexOf('function activateTab(btn, moveFocusToPanel)') !== -1 &&
    js.indexOf('activateTab(target, false);') !== -1 &&
    js.indexOf('activateTab(btn, true);') !== -1 &&
    js.indexOf('target.click();') === -1 &&
    css.indexOf('.panel h2[tabindex="-1"]:focus-visible') !== -1,
    'the arrow handler still clicks the tab and focus leaves the tablist');
}
