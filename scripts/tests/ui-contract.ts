// ShapeShift - UI workstream contract suite.
//
// The control room and the popup had a class of defects that a screenshot review
// does not catch: a save that wrote a stale snapshot back over a concurrent edit,
// toasts that promised a reload nobody performed, a filter that hid rows the CSS
// then painted, a "Copy" action that did not exist, and a colour token below the
// AA contrast floor. Each of those is asserted here against the shipping source or
// by executing the real marked block, so a regression fails a test instead of
// waiting for a human to notice.
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { stripJsComments } from '../lib/source-scan.ts';

export const name = 'UI contract (options + popup)';

/**
 * Cut one marked block out of a source file. Markers are literal comment lines,
 * so a renamed block fails loudly instead of silently returning the whole file.
 * @param {string} source - File contents.
 * @param {string} begin - Opening marker line.
 * @param {string} end - Closing marker line.
 * @returns {string} The block, or '' when either marker is missing.
 */
function sliceFrom (source, begin, end) {
  const start = source.indexOf(begin);
  if (start === -1) return '';
  const stop = source.indexOf(end, start);
  return source.slice(start, stop === -1 ? source.length : stop);
}

/**
 * WCAG 2.1 relative luminance of a #rrggbb colour.
 * @param {string} hex - Colour.
 * @returns {number} Luminance in 0..1.
 */
function luminance (hex) {
  const value = hex.replace('#', '');
  const parts = [0, 2, 4].map(function (offset) {
    const channel = parseInt(value.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2];
}

/**
 * Contrast ratio between two #rrggbb colours.
 * @param {string} a - First colour.
 * @param {string} b - Second colour.
 * @returns {number} Ratio from 1 to 21.
 */
function contrast (a, b) {
  const first = luminance(a);
  const second = luminance(b);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Read one custom property out of a stylesheet's :root block.
 * @param {string} css - Stylesheet source.
 * @param {string} token - Property name including the leading dashes.
 * @returns {string} The declared value, trimmed.
 */
function cssVar (css, token) {
  const match = new RegExp('\\n\\s*' + token + '\\s*:\\s*([^;]+);').exec(css);
  return match ? match[1].trim() : '';
}

/**
 * Build a fake chrome API with local/sync storage and a message channel.
 * @param {{reply?: any, throwMessage?: boolean, failSet?: string}} [options] -
 *   reply is what the runtime channel answers, throwMessage makes it reject like
 *   a sleeping worker, failSet makes every write report lastError.
 * @returns {{chrome: object, state: object}} Stub and its backing state.
 */
function makeChrome (options?) {
  const opts = options || {};
  const state: any = { local: {}, sync: {}, calls: [], messages: [], sent: [] };
  const chromeStub: any = {
    storage: { local: {}, sync: {} },
    runtime: {
      lastError: null,
      sendMessage: function (message, callback) {
        state.messages.push(message && message.type);
        state.sent.push(message);
        if (opts.throwMessage) throw new Error('Could not establish connection');
        const reply = Object.prototype.hasOwnProperty.call(opts, 'reply') ? opts.reply : { success: true };
        if (typeof callback === 'function') callback(reply);
        return Promise.resolve(reply);
      }
    }
  };
  ['local', 'sync'].forEach(function (area) {
    chromeStub.storage[area] = {
      get: function (keys, callback) { callback(state[area]); },
      set: function (items, callback) {
        state.calls.push(area + ':set:' + Object.keys(items).join(','));
        Object.assign(state[area], items);
        if (opts.failSet) chromeStub.runtime.lastError = { message: opts.failSet };
        callback();
        chromeStub.runtime.lastError = null;
      },
      remove: function (keys, callback) {
        const list = Array.isArray(keys) ? keys : [keys];
        state.calls.push(area + ':remove:' + list.join(','));
        list.forEach(function (key) { delete state[area][key]; });
        callback();
      }
    };
  });
  return { chrome: chromeStub, state: state };
}

export async function run (h) {
  h.section(name);

  const optionsJs = h.read('options/options.js');
  const optionsHtml = h.read('options/options.html');
  const optionsCss = h.read('options/options.css');
  const popupJs = h.read('popup/popup.js');
  const popupHtml = h.read('popup/popup.html');
  const popupCss = h.read('popup/popup.css');
  const manifest = JSON.parse(h.read('manifest.json'));

  const helpersBlock = sliceFrom(optionsJs, '// --- storage helpers (IMP-08) begin ---', '// --- storage helpers (IMP-08) end ---');
  const perOriginBlock = sliceFrom(optionsJs, '// --- per-origin state (BUG-13, IMP-09) begin ---', '// --- per-origin state (BUG-13, IMP-09) end ---');
  const dirtyBlock = sliceFrom(optionsJs, '// --- dirty tracking (UI-01, UI-02, UI-03) begin ---', '// --- dirty tracking end ---');
  const formattersBlock = sliceFrom(optionsJs, '// --- copy formatters (UI-13) begin ---', '// --- copy formatters end ---');
  const personaBlock = sliceFrom(optionsJs, '// --- site persona (FEAT-04) begin ---', '// --- site persona end ---');
  const payloadBlock = sliceFrom(optionsJs, '// --- diagnostics payload (FEAT-03) begin ---', '// --- diagnostics payload end ---');
  // The helpers both write surfaces share, in the module both pages load. The
  // suites execute them out of that file, so a change to the shared definition
  // is exercised here rather than compared against a second copy.
  const sharedCopySrc = h.read('ui/copy.js');
  const sharedDeltaSrc = h.read('ui/site-settings.js');
  const sharedDomSrc = h.read('ui/dom.js');
  const sharedCopyBlock = sliceFrom(sharedCopySrc,
    '// --- shared copy formatters (GAP-53) begin ---', '// --- shared copy formatters (GAP-53) end ---');
  const sharedDeltaBlock = sliceFrom(sharedDeltaSrc,
    '// --- site-settings delta (CORE-02) begin ---', '// --- site-settings delta (CORE-02) end ---');
  const sharedReloadBlock = sliceFrom(sharedDomSrc,
    '// --- shared tab reload begin ---', '// --- shared tab reload end ---');

  h.assert('UI-01 every executable block is present and marked',
    [helpersBlock, perOriginBlock, dirtyBlock, formattersBlock, personaBlock, payloadBlock,
      sharedCopyBlock, sharedDeltaBlock, sharedReloadBlock]
      .every((block) => block.length > 0),
    'a marker comment was renamed, so the executed assertions below would test nothing');

  /**
   * Compile the pure blocks into one callable namespace.
   * @returns {object} The exported helpers.
   */
  function makePure () {
    return new Function(sharedCopyBlock + '\n' + helpersBlock + '\n' + dirtyBlock + '\n' + formattersBlock + '\n'
      + personaBlock + '\n' + payloadBlock
      + '\nreturn { changedKeys: changedKeys, pickKeys: pickKeys, sameFlat: sameFlat,'
      + ' mergePendingEdits: mergePendingEdits, formatCount: formatCount, formatHours: formatHours,'
      + ' personaLabel: personaLabel, sitePersonaValue: sitePersonaValue, setSitePersona: setSitePersona,'
      + ' rotationRefusalMessage: rotationRefusalMessage,'
      + ' SITE_PERSONA_CHOICES: SITE_PERSONA_CHOICES, buildDiagnosticsPayload: buildDiagnosticsPayload };')();
  }

  const pure = makePure();

  // -------------------------------------------------------------------------
  // UI-01 / UI-02: a save writes only what the user touched.
  // -------------------------------------------------------------------------
  h.assert('UI-01 changedKeys names the key that moved',
    JSON.stringify(pure.changedKeys({ canvasNoise: 2 }, { canvasNoise: 4 })) === '["canvasNoise"]',
    JSON.stringify(pure.changedKeys({ canvasNoise: 2 }, { canvasNoise: 4 })));
  h.assert('UI-01 changedKeys reports nothing for an unchanged map',
    pure.changedKeys({ a: 1, b: 'x' }, { a: 1, b: 'x' }).length === 0,
    JSON.stringify(pure.changedKeys({ a: 1, b: 'x' }, { a: 1, b: 'x' })));
  h.assert('UI-01 changedKeys catches a key that appeared',
    pure.changedKeys({}, { fresh: true }).indexOf('fresh') !== -1,
    JSON.stringify(pure.changedKeys({}, { fresh: true })));
  h.assert('UI-01 sameFlat ignores key order',
    pure.sameFlat({ a: 1, b: 2 }, { b: 2, a: 1 }) === true, 'a reordered merge reports "changed everywhere"');
  h.assert('UI-01 sameFlat reports a real difference',
    pure.sameFlat({ a: 1 }, { a: 2 }) === false, 'a real edit reads as unchanged, so no save happens');

  const rendered = { canvasNoise: 2, audioNoise: 3, timezoneMode: 'auto' };
  // The popup changed audioNoise to 9 while this page was open and the user then
  // edited canvasNoise. The stored map is the base; only canvasNoise is layering.
  const stored = { canvasNoise: 2, audioNoise: 9, timezoneMode: 'auto' };
  const edited = { canvasNoise: 5, audioNoise: 3, timezoneMode: 'auto' };
  const merged = pure.mergePendingEdits(stored, rendered, edited);
  h.assert('UI-01 an untouched control cannot carry a stale value back into storage',
    merged.audioNoise === 9,
    'saved audioNoise=' + merged.audioNoise + ' - the save reverted the popup edit');
  h.assert('UI-02 the touched control is what lands',
    merged.canvasNoise === 5, 'saved canvasNoise=' + merged.canvasNoise);
  h.assert('UI-01 the merge keeps the full flat set',
    Object.keys(merged).length === Object.keys(stored).length,
    JSON.stringify(merged));
  h.assert('UI-01 the merge never invents keys the schema did not have',
    Object.keys(merged).every((key) => Object.prototype.hasOwnProperty.call(stored, key)),
    JSON.stringify(Object.keys(merged)));

  h.assert('UI-01 the save handler reads storage again instead of trusting its own snapshot',
    (optionsJs.match(/await readStoredFlat\(\)/g) || []).length >= 2 &&
    optionsJs.indexOf("reportReadFailure('Saving settings')") !== -1,
    'a save can still overwrite a change made after the page opened');
  // GAP-13: the read was there and its result was thrown away - the base was the
  // module-level snapshot, which only moves when a storage event happens to
  // arrive before the click. The assertion below pins the base the handler
  // actually passes, not merely that a read happens.
  h.assert('GAP-13 the save base is the fresh read, not the load-time snapshot',
    /mergePendingEdits\(\s*read\.flat,\s*config,\s*edited\s*\)/.test(optionsJs) &&
    optionsJs.indexOf('mergePendingEdits(storedConfig, config, edited)') === -1,
    'a save made before the watch fires writes an older base over a newer stored config');
  // What that call now does: base = the config storage holds, overlay = only the
  // controls the user touched.
  const freshRead = { canvasNoise: 2, audioNoise: 9, timezoneMode: 'auto' };
  const staleSnapshot = { canvasNoise: 2, audioNoise: 3, timezoneMode: 'auto' };
  const pendingEdits = { canvasNoise: 5, audioNoise: 3, timezoneMode: 'auto' };
  const savedFromFresh = pure.mergePendingEdits(freshRead, staleSnapshot, pendingEdits);
  h.assert('GAP-13 a save keeps a stored change this page never saw and its own edits',
    savedFromFresh.audioNoise === 9 && savedFromFresh.canvasNoise === 5,
    JSON.stringify(savedFromFresh));
  h.assert('UI-01 an external change is detected through the storage event',
    optionsJs.indexOf('chrome.storage.onChanged') !== -1 &&
    optionsJs.indexOf('onChanged.addListener(') !== -1,
    'a popup edit lands silently and the page keeps showing (and saving) the old value');
  h.assert('UI-01 an external change does not throw away the user\'s unsaved edits',
    optionsJs.indexOf('externalChangePending') !== -1 &&
    optionsJs.indexOf('your unsaved edits are kept') !== -1,
    'the page either clobbers the incoming value or clobbers the typed one');
  h.assert('UI-03 the footer states the dirty condition in the markup as a live region',
    /id="sideStatus"[^>]*aria-live="polite"/.test(optionsHtml),
    'a screen reader never hears that there are unsaved changes');
  h.assert('UI-03 the dirty count is a real string, not a colour',
    optionsJs.indexOf("'Unsaved changes ('") !== -1, 'the footer only changes colour');

  // -------------------------------------------------------------------------
  // UI-05: a failed read is not an empty store.
  // -------------------------------------------------------------------------
  const readFailChrome = makeChrome();
  readFailChrome.chrome.storage.local.get = function (keys, callback) {
    readFailChrome.chrome.runtime.lastError = { message: 'THE_STORE_HAS_GONE_AWAY' };
    callback({});
    readFailChrome.chrome.runtime.lastError = null;
  };
  const readApi = new Function('chrome', 'toast', helpersBlock
    + '\nreturn { get: get, readStoredFlat: null, lastError: function () { return lastReadError; } };');
  const readHelpers = readApi(readFailChrome.chrome, function () {});
  const failedRead = await readHelpers.get(['ssConfig']);
  h.assert('UI-05 a failed read is reported, not silently empty',
    Object.keys(failedRead).length === 0 && !!readHelpers.lastError(),
    JSON.stringify({ value: failedRead, error: readHelpers.lastError() }));
  h.assert('UI-05 the read guard refuses to hand back defaults for a failed read',
    optionsJs.indexOf('if (lastReadError) return { ok: false') !== -1,
    'the page renders schema defaults and the next save writes them over the real config');
  h.assert('UI-05 a read failure disables saving instead of offering a save that would clobber',
    optionsJs.indexOf('configReadError') !== -1 && optionsJs.indexOf("'Settings unavailable'") !== -1,
    'the save button stays armed after a failed read');
  h.assert('UI-05 the read-failure banner is announced',
    /className = 'read-error'/.test(optionsJs) && /setAttribute\('role', 'alert'\)/.test(optionsJs),
    'a page-level failure is only a toast');

  // -------------------------------------------------------------------------
  // UI-06 / UI-07 / UI-16: a reload happens once, is awaited, and is described.
  // -------------------------------------------------------------------------
  // `chrome.tabs.reload()` is called in exactly one place in the whole runtime:
  // the shared reloadTab() in ui/dom.js. A private call site in either controller
  // is the duplication this row exists to prevent.
  const optionsReloads = (stripJsComments(optionsJs).match(/chrome\.tabs\.reload\(/g) || []).length;
  const popupReloads = (stripJsComments(popupJs).match(/chrome\.tabs\.reload\(/g) || []).length;
  const sharedReloads = (stripJsComments(sharedDomSrc).match(/chrome\.tabs\.reload\(/g) || []).length;
  h.assert('UI-16 the runtime has exactly one chrome.tabs.reload call site',
    optionsReloads === 0 && popupReloads === 0 && sharedReloads === 1,
    'options: ' + optionsReloads + ', popup: ' + popupReloads + ', ui/dom.js: ' + sharedReloads);
  // IMP-09: the old form swallowed the rejection with an inner `.catch` and then
  // returned `true` unconditionally, so the count included tabs that never
  // reloaded. The promise must be awaited bare, inside the try.
  h.assert('UI-16 that call site awaits the promise so a refused reload is not counted',
    /await chrome\.tabs\.reload\(tabId\);/.test(sharedDomSrc) &&
    !/chrome\.tabs\.reload\(tabId\)\s*\.catch/.test(sharedDomSrc),
    'a chrome:// tab makes the promise reject, so a swallowed rejection still counted as a reload');
  h.assert('UI-16 the toast is worded from the count that really reloaded',
    optionsJs.indexOf('function reloadSummary(') !== -1 &&
    (optionsJs.match(/reloadSummary\(/g) || []).length >= 4,
    'the UI still claims "reloading tabs" without knowing');
  h.assert('UI-06 pausing a site from the Sites pane reloads that origin',
    /const reloaded = await reloadTabsForOrigin\(origin\);\n\s+toast\('Paused on '/.test(optionsJs),
    'the pause is stored and the open tab keeps running the hooks');
  h.assert('UI-06 saving an override reloads that origin',
    /const reloaded = await reloadTabsForOrigin\(origin\);\n\s+toast\(\(afterEntry \? 'Override saved for '/.test(optionsJs),
    'an override that never reaches the page looks saved and does nothing');
  const rotationCopy = /<p class="muted card-note">([^<]+)<\/p>/.exec(optionsHtml);
  h.assert('UI-07 the manual-rotation copy no longer promises "every open tab"',
    !!rotationCopy && rotationCopy[1].indexOf('reloads every open tab') === -1 &&
    rotationCopy[1].indexOf('Rotation reload scope') !== -1,
    rotationCopy ? rotationCopy[1] : 'the card note is missing');
  h.assert('UI-07 the rotation path honours reloadTabsOnRotation and rotationReloadScope',
    optionsJs.indexOf('merged.reloadTabsOnRotation === false') !== -1 &&
    optionsJs.indexOf("merged.rotationReloadScope === 'all'") !== -1,
    'the page reloads more tabs than the engine would');
  h.assert('UI-16 the popup reloads through that same shared helper',
    popupJs.indexOf('reloadTab(tab.id)') !== -1 || popupJs.indexOf('reloadTab(tab && tab.id)') !== -1,
    'the popup no longer routes its reloads through the shared helper');
  h.assert('UI-16 the popup toast only claims a reload it performed',
    popupJs.indexOf("' - tab reloaded'") !== -1 &&
    popupJs.indexOf("' - reload the page to apply it'") !== -1,
    'the toggle still promises a reload it never awaited');

  // -------------------------------------------------------------------------
  // SHAPE-18: the popup's local rotation fallback follows the same contract.
  // -------------------------------------------------------------------------
  const popupFallback = sliceFrom(popupJs,
    '// --- rotation fallback (SHAPE-18) begin ---',
    '// --- rotation fallback (SHAPE-18) end ---');
  const resetHandler = sliceFrom(popupJs, "const reset = $('resetBtn');", '// IMP-6: Retry failed hooks');
  h.assert('SHAPE-18 the popup fallback is a marked, shared helper',
    popupFallback.length > 0 && popupFallback.indexOf('async function runFallbackRotation') !== -1,
    'the fallback still lives inline in the reset handler');
  h.assert('SHAPE-18 the popup fallback honours reloadTabsOnRotation and rotationReloadScope',
    popupFallback.indexOf('reloadTabsOnRotation === false') !== -1 &&
    popupFallback.indexOf("rotationReloadScope === 'all'") !== -1,
    'the fallback reloads a different set of tabs than the engine would');
  // IP-49: the generation is the worker's (AGENTS.md §6); the page-local
  // fallback used to read-modify-write it, which is the second writer the
  // contract exists to prevent.
  h.assert('IP-49 the popup fallback writes no worker-owned rotation state',
    popupFallback.indexOf('applyLocalRotationState') !== -1,
    'the shared fallback helper owns salt, generation and rotation metadata');
  h.assert('IP-50 the popup fallback names its salt keys instead of reading the area',
    popupFallback.indexOf('chrome.storage.local.get(null)') === -1 &&
    popupFallback.indexOf('applyLocalRotationState') !== -1,
    'the shared helper owns the key scan and salt replacement');
  h.assert('SHAPE-18 the popup fallback keeps no rotation history log',
    popupFallback.indexOf('ss_rotation_history') === -1 &&
    popupFallback.indexOf('ROTATION_HISTORY_LIMIT') === -1,
    'the retired rotation log is written again');
  h.assert('SHAPE-18 the reset handler delegates instead of reloading every tab itself',
    resetHandler.indexOf('runFallbackRotation(config)') !== -1 &&
    resetHandler.indexOf('chrome.tabs.query({})') === -1,
    'the reset path still queries every tab and reloads it');

  // -------------------------------------------------------------------------
  // POPUP-06: the stat strip - sites shaped, signals, rotations and the persona
  // tile - is gone from the popup. SHAPE-21 lived here: the persona tile was the
  // one surface that said a per-origin pin overrode the global choice, so those
  // assertions went with the tile (the pin is still shown, in full, on the
  // Options page). This pins the removal so the four figures cannot creep back
  // into a popup that keeps them on the Options page already.
  // -------------------------------------------------------------------------
  h.assert('POPUP-06 the popup carries no stat strip',
    popupHtml.indexOf('stat-strip') === -1 &&
    popupHtml.indexOf('sitesProtected') === -1 &&
    popupHtml.indexOf('personaLabel') === -1 &&
    popupJs.indexOf('function setPersona (') === -1 &&
    popupJs.indexOf('ssSumStats(stats)') === -1,
    'the popup still renders the four figures the Options page owns');

  // -------------------------------------------------------------------------
  // UI-08: a destructive action asks first.
  // -------------------------------------------------------------------------
  const optionsRotate = sliceFrom(optionsJs, "if ($('rotateNowBtn'))", 'if ($(\'addOverrideBtn\'))');
  h.assert('UI-08 the options rotation confirms before it destroys every identity',
    optionsRotate.indexOf('window.confirm(') !== -1 &&
    optionsRotate.indexOf('window.confirm(') < optionsRotate.indexOf('ROTATE_NOW'),
    'one click replaces every identity with no way back');
  const popupReset = sliceFrom(popupJs, "const reset = $('resetBtn');", "// IMP-6: Retry failed hooks");
  h.assert('UI-08 the popup reset confirms too',
    popupReset.indexOf('window.confirm(') !== -1 &&
    popupReset.indexOf('window.confirm(') < popupReset.indexOf('ROTATE_NOW'),
    'the popup resets everything on a single click');
  h.assert('UI-08 the confirmation says what it destroys and that it cannot be undone',
    popupReset.indexOf('cannot be undone') !== -1 && popupReset.indexOf('every site') !== -1,
    'the prompt does not describe the consequence');

  // -------------------------------------------------------------------------
  // UI-09: a module chip prints its state.
  // -------------------------------------------------------------------------
  h.assert('UI-09 the module chip carries a state word, not only a dot',
    /state\.textContent = noClaim \? '—' : \(enabled \? 'On' : 'Off'\)/.test(popupJs),
    'an off chip differs from an on chip by colour alone');
  const offOpacity = parseFloat(/\.module\.off \{[^}]*opacity:\s*([0-9.]+)/.exec(popupCss)?.[1] || '0');
  h.assert('UI-09 the disabled chip stays legible (opacity >= 0.7)',
    offOpacity >= 0.7, 'opacity: ' + offOpacity);
  h.assert('UI-09 the state word is styled as text, not left to inherit',
    /\.module-state \{[^}]*font-size/.test(popupCss),
    'the word is present in the DOM but visually inert');

  // -------------------------------------------------------------------------
  // UI-10: contrast.
  // -------------------------------------------------------------------------
  const optionsFaint = cssVar(optionsCss, '--text-faint');
  const optionsBg = cssVar(optionsCss, '--bg-0');
  const popupFaint = cssVar(popupCss, '--text-faint');
  const popupBg = cssVar(popupCss, '--bg-0');
  h.assert('UI-10 the options secondary text clears AA 4.5:1',
    contrast(optionsFaint, optionsBg) >= 4.5,
    optionsFaint + ' on ' + optionsBg + ' = ' + contrast(optionsFaint, optionsBg).toFixed(2) + ':1');
  h.assert('UI-10 the popup secondary text clears AA 4.5:1',
    contrast(popupFaint, popupBg) >= 4.5,
    popupFaint + ' on ' + popupBg + ' = ' + contrast(popupFaint, popupBg).toFixed(2) + ':1');
  h.assert('UI-10 both surfaces use the same faint token',
    optionsFaint.toLowerCase() === popupFaint.toLowerCase(),
    optionsFaint + ' vs ' + popupFaint);
  h.assert('UI-10 the faint token still reads as secondary to the dim token',
    contrast(cssVar(optionsCss, '--text-dim'), optionsBg) > contrast(optionsFaint, optionsBg),
    'the lift flattened the hierarchy it was meant to preserve');

  // -------------------------------------------------------------------------
  // UI-11 / UI-12: every control reacts, and the filter actually hides.
  // -------------------------------------------------------------------------
  h.assert('UI-11 the options switch has hover and press feedback',
    optionsCss.indexOf('.switch:hover .switch-track') !== -1 &&
    optionsCss.indexOf('.switch:active .switch-thumb') !== -1 &&
    optionsCss.indexOf('.switch input:focus-visible + .switch-track') !== -1,
    'a row gives no sign that it is clickable');
  h.assert('UI-11 the remaining controls all have an :active state',
    optionsCss.indexOf('.nav-item:active') !== -1 && optionsCss.indexOf('.preset:active') !== -1,
    'AGENTS section 5 asks for hover, active and focus-visible');
  h.assert('UI-12 a filtered row is really hidden, including the author-display ones',
    /\.site-item\[hidden\], \.preset\[hidden\], \.empty\[hidden\] \{ display: none; \}/.test(optionsCss),
    'the filter sets .hidden and the CSS keeps painting the card');
  h.assert('UI-12 the filter covers sites and presets, not just setting rows',
    optionsJs.indexOf("FILTER_SELECTOR = '.row, .site-item, .preset'") !== -1,
    'only toggles can be filtered');
  // PROP-26: the note is written per group and the wording depends on the
  // page-wide match count, so the pin is the shared prefix, not one literal.
  h.assert('UI-12 an empty group says so instead of going blank',
    optionsJs.indexOf("'No settings match") !== -1 && optionsCss.indexOf('.no-match') !== -1,
    'the pane silently empties and looks broken');
  h.assert('UI-12 the no-match note tells a zero-match page how to recover',
    optionsJs.indexOf("'No settings match - clear the filter to see everything'") !== -1,
    'a term that matches nothing anywhere leaves the page blank with no way back');
  h.assert('UI-12 the filter box is styled and labelled',
    optionsCss.indexOf('.filter-input') !== -1 &&
    optionsJs.indexOf("setAttribute('aria-label', 'Filter settings')") !== -1,
    'the input falls back to the browser default or is unlabelled');

  // -------------------------------------------------------------------------
  // IMP-05: a class the page applies must exist in the stylesheet that paints it.
  //
  // `.input--small` and `.persona-select` were applied by the per-origin override
  // controls and the site-row persona select while no rule defined either one, so
  // the compact sizing they were written for was lost in a refactor and they fell
  // back to the base `input[type="number"] { width: 118px }` inside a flex row.
  // This is the inverse of IMP-96's unused-variable check: every class the page
  // applies resolves to a rule, and every rule is still applied by someone.
  // -------------------------------------------------------------------------
  const appliedClasses = new Set<string>();
  const classAttrRe = /class="([^"]+)"/g;
  let classAttr = classAttrRe.exec(optionsHtml);
  while (classAttr) {
    classAttr[1].split(/\s+/).forEach(function (name) { if (name) appliedClasses.add(name); });
    classAttr = classAttrRe.exec(optionsHtml);
  }
  const classJsRe = /className = '([^']+)'/g;
  let classJs = classJsRe.exec(optionsJs);
  while (classJs) {
    classJs[1].split(/\s+/).forEach(function (name) { if (name) appliedClasses.add(name); });
    classJs = classJsRe.exec(optionsJs);
  }
  const classListJsRe = /classList\.add\('([^']+)'\)/g;
  let classListJs = classListJsRe.exec(optionsJs);
  while (classListJs) {
    appliedClasses.add(classListJs[1]);
    classListJs = classListJsRe.exec(optionsJs);
  }
  // The class selectors a stylesheet actually defines. Comments are blanked
  // first (a comment above a rule used to be read as part of its selector), then
  // each `{` is walked back to the nearest `}`/`{`/`;` - the `;` guard drops the
  // declaration blocks so only real selector preludes are read.
  function styleClasses (source) {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const out = new Set<string>();
    let at = code.indexOf('{');
    while (at !== -1) {
      let from = at - 1;
      let boundary = -1;
      while (from >= 0) {
        const ch = code[from];
        if (ch === '{') break;
        if (ch === '}' || ch === ';') { boundary = from; break; }
        from--;
      }
      const selector = code.slice(boundary + 1, at).replace(/\s+/g, ' ').trim();
      if (selector && selector.indexOf('@') === -1 && selector.indexOf(':') !== 0) {
        const classRe = /\.(-?[A-Za-z_][A-Za-z0-9_-]*)/g;
        let selectorClass = classRe.exec(selector);
        while (selectorClass) {
          out.add(selectorClass[1]);
          selectorClass = classRe.exec(selector);
        }
      }
      at = code.indexOf('{', at + 1);
    }
    return out;
  }
  const definedClasses = styleClasses(optionsCss);
  const missingRules = Array.from(appliedClasses).filter(function (name) {
    return !definedClasses.has(name);
  }).sort();
  h.assert('IMP-05 every class the options page applies has a stylesheet rule',
    appliedClasses.size >= 10 && missingRules.length === 0,
    'applied but never styled: ' + missingRules.join(', '));
  // The inverse: a rule no control carries is the same lie in the other
  // direction, and it is what let `.input--small` rot unnoticed.
  const orphanRules = Array.from(definedClasses).filter(function (name) {
    return !appliedClasses.has(name) &&
      optionsHtml.indexOf('id="' + name + '"') === -1 &&
      // The quoted name catches a class only ever applied through a string
      // (classList.add / toggle), which the className scan above cannot see. The
      // Options document also loads ui/dom.js, which toggles the toast's `show`.
      optionsJs.indexOf("'" + name + "'") === -1 &&
      sharedDomSrc.indexOf("'" + name + "'") === -1;
  }).sort();
  h.assert('IMP-05 no options stylesheet rule is left with no control that applies it',
    orphanRules.length === 0,
    'defined but never applied: ' + orphanRules.join(', '));
  h.assert('IMP-05 the two orphaned control classes are still used and now defined',
    appliedClasses.has('input--small') && appliedClasses.has('persona-select') &&
    definedClasses.has('input--small') && definedClasses.has('persona-select'),
    JSON.stringify({
      applied: Array.from(appliedClasses).filter(function (name) { return name.indexOf('input--') === 0 || name.indexOf('persona') === 0; }),
      defined: Array.from(definedClasses).filter(function (name) { return name.indexOf('input--') === 0 || name.indexOf('persona') === 0; })
    }));
  // The rule has to actually size the control: a class that resolves to an empty
  // rule is the same lie in a different place.
  const smallRule = /\.input--small\s*,\s*\.persona-select\s*\{([^}]*)\}/.exec(optionsCss);
  h.assert('IMP-05 the restored rule sizes the compact controls',
    !!smallRule && /max-width:/.test(smallRule[1]) &&
    /font-size:/.test(smallRule[1]) && /padding:/.test(smallRule[1]),
    smallRule ? smallRule[1].trim() : 'no rule matched');
  h.assert('IMP-05 the compact controls keep hover, active and focus-visible states',
    optionsCss.indexOf('.input--small:hover') !== -1 &&
    optionsCss.indexOf('.input--small:active') !== -1 &&
    optionsCss.indexOf('.persona-select:hover') !== -1 &&
    /input\[type="number"\]:focus-visible[^{]*\{[^}]*var\(--accent\)/.test(optionsCss),
    'AGENTS section 5 asks for all three states on anything interactive');

  // -------------------------------------------------------------------------
  // UI-23: the settings row's <label> is the flex item that grows.
  //
  // `makeRow` puts the text block (`.row-text`) inside the row's <label>, so the
  // flexible item is the label. The stylesheet only gave `.row-text` `flex: 1`,
  // which a plain div inside a block cannot use, so the label stayed
  // `flex-grow: 0`: every switch, range, number field and select sat just after
  // the words with the rest of the row empty. Both halves of the mechanism are
  // pinned here; the rendered geometry is measured in tests/e2e/ui.spec.ts,
  // because a missing `flex-grow` is not a missing class and IMP-05 cannot see it.
  // -------------------------------------------------------------------------
  const rowMainRule = /\.row-main\s*\{([^}]*)\}/.exec(optionsCss);
  h.assert('UI-23 the settings row label is the flexible item',
    optionsJs.indexOf("label.className = 'row-main'") !== -1 &&
    !!rowMainRule && /flex:\s*1/.test(rowMainRule[1]),
    optionsJs.indexOf("label.className = 'row-main'") === -1
      ? 'makeRow no longer marks its label, so the controls sit next to the text'
      : (rowMainRule ? rowMainRule[1].trim() : '.row-main has no rule'));

  // -------------------------------------------------------------------------
  // UI-13: the two halves of one product print the same number the same way.
  // -------------------------------------------------------------------------
  h.assert('UI-13 formatCount matches the popup for thousands',
    pure.formatCount(1200) === '1.2K', pure.formatCount(1200));
  h.assert('UI-13 formatCount matches the popup for millions',
    pure.formatCount(2500000) === '2.5M', pure.formatCount(2500000));
  h.assert('UI-13 formatCount leaves small numbers alone',
    pure.formatCount(42) === '42', pure.formatCount(42));
  h.assert('UI-13 hours read as prose',
    pure.formatHours(0.5) === 'Every 30 minutes' && pure.formatHours(1) === 'Every hour'
    && pure.formatHours(24) === 'Every day' && pure.formatHours(72) === 'Every 3 days',
    [pure.formatHours(0.5), pure.formatHours(1), pure.formatHours(24), pure.formatHours(72)].join(' | '));
  h.assert('UI-13 a disabled schedule says so instead of showing 0',
    pure.formatHours(0) === 'No auto-rotation', pure.formatHours(0));
  h.assert('UI-13 the persona is named the way the engine names it',
    pure.personaLabel('mac') === 'macOS' && pure.personaLabel('windows') === 'Windows'
    && pure.personaLabel('auto') === 'Automatic',
    [pure.personaLabel('mac'), pure.personaLabel('windows'), pure.personaLabel('auto')].join(' | '));
  h.assert('UI-13 the override list uses those formatters instead of raw values',
    /parts\.push\(formatHours\(e\.rotationHours\)\)/.test(optionsJs) &&
    optionsJs.indexOf("'persona pinned to ' + personaLabel(") !== -1,
    'the card still prints 0.5h and "mac"');
  h.assert('UI-13 the stat cards use the shared counter formatter',
    (optionsJs.match(/formatCount\(/g) || []).length >= 4,
    'the overview prints raw integers beside the popup\'s abbreviated ones');

  // -------------------------------------------------------------------------
  // UI-14: the ring is decoration, the number carries the meaning.
  // -------------------------------------------------------------------------
  h.assert('UI-14 the options ring SVG is hidden from assistive tech',
    /class="hero-ring"><svg[^>]*aria-hidden="true"[^>]*focusable="false"/.test(optionsHtml),
    'a screen reader reads two empty circles');
  h.assert('UI-14 the options score is labelled with its unit',
    /id="overviewScore" role="img" aria-label="0 percent of surfaces on"/.test(optionsHtml) &&
    optionsJs.indexOf("pct + ' percent of surfaces on'") !== -1,
    'the number "0" is announced with no unit');
  h.assert('UI-14 the popup score is labelled with its unit',
    /id="heroScore" role="img" aria-label="[^"]*"/.test(popupHtml) &&
    popupJs.indexOf("pct + ' percent of surfaces on'") !== -1,
    'the popup ring is the same unlabelled number');
  // IP-51: the static first paint claimed a full 100 % before any read returned.
  h.assert('IP-51 the popup first paint is neutral and busy until the read lands',
    /id="heroScore"[^>]*>\u2014</.test(popupHtml) &&
    /id="heroCard"[^>]*aria-busy="true"/.test(popupHtml) &&
    /id="heroStatus">Checking\u2026</.test(popupHtml) &&
    popupJs.indexOf("hero.removeAttribute('aria-busy')") !== -1,
    'the popup still claims 100 percent before it has read anything');
  h.assert('IP-51 the unavailable state still clears the busy flag',
    /function setHeroUnavailable \(\) \{[\s\S]{0,400}removeAttribute\('aria-busy'\)/.test(popupJs),
    'a failed read leaves the card spinning forever');
  h.assert('UI-14 every popup SVG is marked decorative',
    (popupHtml.match(/<svg(?![^>]*aria-hidden)/g) || []).length === 0,
    'screen readers traverse icon paths as content');
  h.assert('UI-14 the async panes are live regions',
    /id="diagnosticsBody"[^>]*aria-live="polite"/.test(optionsHtml) &&
    /id="selfTestBody"[^>]*aria-live="polite"/.test(optionsHtml),
    'a refresh changes text nobody is told about');

  // -------------------------------------------------------------------------
  // PROP-28: the import review is announced, and focus reaches it.
  // -------------------------------------------------------------------------
  // #importReview was the only async region on this page with no role and no
  // aria-live, and it is filled after the file chooser returns while focus stays on
  // Import. The review is the confirmation step for the one destructive,
  // multi-setting write on the page, so a user who cannot see the card could not
  // review or apply it.
  h.assert('PROP-28 the import review is a labelled live region',
    /id="importReview"[^>]*role="group"[^>]*aria-live="polite"/.test(optionsHtml),
    'the review appears silently below the button that produced it');
  const reviewSrc = optionsJs.slice(
    optionsJs.indexOf('function renderImportReview'),
    optionsJs.indexOf('// A review row has to survive'));
  h.assert('PROP-28 the review source is the block that builds the card',
    reviewSrc.indexOf('applyBtn') !== -1 && reviewSrc.indexOf("host.textContent = ''") !== -1,
    'the renderer moved, so the focus assertion below would test nothing');
  h.assert('PROP-28 the review moves focus to the Apply button once it is rendered',
    reviewSrc.indexOf('applyBtn.focus();') !== -1 &&
    reviewSrc.indexOf('host.appendChild(actions);') !== -1 &&
    reviewSrc.indexOf('host.appendChild(actions);') < reviewSrc.indexOf('applyBtn.focus();'),
    'focus stays on Import while the confirmation appears below it');
  h.assert('PROP-28 cancelling returns focus to the control the review came from',
    /renderImportReview\(null, ''\);\s*\n(?:.|\n)*?importConfigBtn'\);\s*\n\s*if \(importBtn\) importBtn\.focus\(\);/.test(optionsJs),
    'cancelling drops focus to <body> because the buttons it sat on are gone');

  // -------------------------------------------------------------------------
  // UI-17: one h1, and no skipped levels under it.
  // -------------------------------------------------------------------------
  h.assert('UI-17 the page has exactly one h1',
    (optionsHtml.match(/<h1/g) || []).length === 1,
    'h1 count: ' + (optionsHtml.match(/<h1/g) || []).length);
  h.assert('UI-17 no card title is an h3 that skips a level',
    (optionsHtml.match(/<h3/g) || []).length === 0,
    (optionsHtml.match(/<h3[^>]*>[^<]*/g) || []).join(' | '));
  h.assert('UI-17 every card head is an h2',
    (optionsHtml.match(/class="card-head"><h2>/g) || []).length >= 8,
    'card heads: ' + (optionsHtml.match(/class="card-head"><h2>/g) || []).length);
  h.assert('UI-17 the About card title is an h2 as well',
    /<div class="card about">\s*<h2>/.test(optionsHtml),
    'the last h3 is the page title of the About pane');
  h.assert('UI-17 the styled card-head rule follows the markup',
    optionsCss.indexOf('.card-head h2 {') !== -1 && optionsCss.indexOf('.card-head h3 {') === -1,
    'the heading change dropped the card-head typography');

  // -------------------------------------------------------------------------
  // UI-18: the shipped copy is English, so only English is advertised.
  // -------------------------------------------------------------------------
  const catalogs = existsSync(join(h.ROOT, '_locales'))
    ? readdirSync(join(h.ROOT, '_locales')).sort()
    : [];
  h.assert('UI-18 only the default locale is shipped',
    catalogs.length > 0 && catalogs.every((locale) => locale === manifest.default_locale),
    'catalogs: ' + catalogs.join(',') + ' | default: ' + manifest.default_locale);
  h.assert('UI-18 the pages declare the language they are written in',
    /<html[^>]*lang="en"/.test(optionsHtml) && /<html[^>]*lang="en"/.test(popupHtml),
    'a screen reader picks a voice for a language the page does not use');
  h.assert('UI-18 no page claims translations it does not have',
    optionsHtml.indexOf('data-i18n') === -1 && popupHtml.indexOf('data-i18n') === -1,
    'a data-i18n attribute with no chrome.i18n call is a promise nobody keeps');

  // -------------------------------------------------------------------------
  // UI-15: gradients come from tokens.
  // -------------------------------------------------------------------------
  h.assert('UI-15 the options accent gradient is a token',
    cssVar(optionsCss, '--accent-grad') === 'linear-gradient(120deg, var(--accent), var(--accent-2))',
    cssVar(optionsCss, '--accent-grad'));
  h.assert('UI-15 the primary button uses it instead of its own blues',
    /\.btn\.primary \{[^}]*background: var\(--accent-grad\)/.test(optionsCss) &&
    optionsCss.indexOf('linear-gradient(115deg, #a5b4fc, #7dd3fc)') === -1,
    'the accent gradient is still written out at the use site');
  h.assert('UI-15 the danger gradient and its second stop are tokens',
    cssVar(optionsCss, '--danger-2') !== '' &&
    /\.btn\.danger \{[^}]*background: var\(--danger-grad\)/.test(optionsCss),
    'the destructive gradient is duplicated');
  h.assert('UI-15 the stat numbers use a token gradient',
    /\.stat-value \{[^}]*background: var\(--stat-grad\)/.test(optionsCss) &&
    optionsCss.indexOf('linear-gradient(110deg, #c7d2fe, #a5f3fc)') === -1,
    'the stat gradient is still a literal');
  h.assert('UI-15 the switch thumb is a token, not a stray hex',
    cssVar(optionsCss, '--thumb') !== '' &&
    /\.switch-thumb \{[^}]*background: var\(--thumb\)/.test(optionsCss),
    'the thumb grey is duplicated inline');
  h.assert('UI-15 the range thumb is painted with the shared accent gradient',
    /::-webkit-slider-thumb \{[^}]*background: var\(--accent-grad\)/.test(optionsCss),
    'the slider thumb re-invents the accent gradient');
  // POPUP-06: --stat-grad (and the --sky stop it read) went with the stat strip;
  // the Options page still declares both for its About tiles.
  h.assert('UI-15 the popup mirrors those tokens',
    cssVar(popupCss, '--accent-grad') !== '' && cssVar(popupCss, '--thumb') !== '',
    'the two surfaces can drift apart again');

  // -------------------------------------------------------------------------
  // GAP-82: the destructive button's label sits ON the gradient, so its contrast
  // has to clear AA against BOTH stops - not just the first one the audit sampled.
  // -------------------------------------------------------------------------
  const dangerInkVar = (function () {
    const rule = /\.btn\.danger \{[^}]*color:\s*([^;]+);/.exec(optionsCss);
    if (!rule) return '';
    const token = /^var\((--[a-z0-9-]+)\)$/i.exec(rule[1].trim());
    return token ? cssVar(optionsCss, token[1]) : rule[1].trim();
  })();
  const dangerStop1 = cssVar(optionsCss, '--danger');
  const dangerStop2 = cssVar(optionsCss, '--danger-2');
  const inkOnStop1 = /^#[0-9a-f]{6}$/i.test(dangerInkVar) && /^#[0-9a-f]{6}$/i.test(dangerStop1)
    ? contrast(dangerInkVar, dangerStop1) : 0;
  const inkOnStop2 = /^#[0-9a-f]{6}$/i.test(dangerInkVar) && /^#[0-9a-f]{6}$/i.test(dangerStop2)
    ? contrast(dangerInkVar, dangerStop2) : 0;
  h.assert('GAP-82 the danger button names its label colour with a token',
    /\.btn\.danger \{[^}]*color:\s*var\(--danger-ink\)/.test(optionsCss) &&
    cssVar(optionsCss, '--danger-ink') !== '',
    'the destructive label is still a stray hex on the gradient');
  h.assert('GAP-82 the danger label clears AA 4.5:1 on the first gradient stop',
    inkOnStop1 >= 4.5,
    dangerInkVar + ' on ' + dangerStop1 + ' = ' + inkOnStop1.toFixed(2) + ':1');
  h.assert('GAP-82 the danger label clears AA 4.5:1 on the second gradient stop',
    inkOnStop2 >= 4.5,
    dangerInkVar + ' on ' + dangerStop2 + ' = ' + inkOnStop2.toFixed(2) + ':1');

  // -------------------------------------------------------------------------
  // GAP-65 / GAP-81 / GAP-97: the popup must not claim a state it cannot verify,
  // and Diagnostics must not imply the first load is covered.
  // -------------------------------------------------------------------------
  h.assert('GAP-65 an unprotectable page can never render the site switch as on',
    /function setSiteState \(enabled, protectable\) \{[\s\S]*?toggle\.checked = protectable === false \? false : enabled;/.test(popupJs) &&
    popupJs.indexOf('setSiteState(enabled, protectable)') !== -1,
    'setSiteState() writes `enabled` unconditionally again');
  h.assert('GAP-65 the surface counter has an explicit no-claim branch',
    popupJs.indexOf("unsupported ? '0 / ' + MODULES.length") !== -1 &&
    popupJs.indexOf('renderModules(config, protectable, paused)') !== -1,
    'an unprotectable page can still print a full "13 / 13"');
  // POPUP-07: a paused origin installs no hook, so the surface card must not keep
  // painting every chip as live coverage while the switch beside it is off. The
  // pause is named in the head, the chips lose the live dot, and the toggle
  // repaints the matrix instead of waiting for the popup to be reopened.
  h.assert('POPUP-07 a paused site names the pause instead of painting live chips',
    popupHtml.indexOf('id="pausedBadge"') !== -1 &&
    /badge\.hidden = !stopped/.test(popupJs) &&
    /const stopped = !noClaim && paused === true;/.test(popupJs) &&
    /\.matrix\.paused \.module-state \{ color: var\(--text-faint\); \}/.test(popupCss),
    'a paused origin still paints every surface chip as live coverage');
  h.assert('POPUP-07 pausing repaints the surface matrix without a reopen',
    popupJs.indexOf('renderModules(config, protectable, protectable && !next);') !== -1,
    'the chips keep claiming coverage until the popup is reopened');
  h.assert('GAP-81 a failed storage read renders the unavailable state, not the defaults',
    popupJs.indexOf('const readFailed = !!lastStorageError;') !== -1 &&
    popupJs.indexOf('setHeroUnavailable()') !== -1 &&
    popupJs.indexOf('readToggle.disabled = true') !== -1,
    'the popup paints the schema defaults over a store it never read');
  h.assert('GAP-97 Diagnostics states the first-visit window',
    optionsJs.indexOf("diagnosticRow('First visit'") !== -1 &&
    optionsJs.indexOf('~30 ms') !== -1,
    'the card implies an origin is covered from its first frame');

  // -------------------------------------------------------------------------
  // FEAT-03: copy diagnostics.
  // -------------------------------------------------------------------------
  const payload = pure.buildDiagnosticsPayload({
    diagnostics: { failedInstallers: 2, lastFailureOrigin: 'https://a.example' },
    version: '1.4.2',
    scope: { origin: 'https://a.example', protected: false, persona: 'mac', pausedSites: 3, overrides: 1 }
  });
  h.assert('FEAT-03 the clipboard payload identifies itself',
    payload.app === 'ShapeShift' && payload.kind === 'ssDiagnostics',
    JSON.stringify({ app: payload.app, kind: payload.kind }));
  h.assert('FEAT-03 the payload carries the build that produced the report',
    payload.version === '1.4.2', payload.version);
  h.assert('FEAT-03 the payload carries the resolved scope',
    payload.scope.origin === 'https://a.example' && payload.scope.protected === false &&
    payload.scope.persona === 'mac' && payload.scope.pausedSites === 3 && payload.scope.overrides === 1,
    JSON.stringify(payload.scope));
  h.assert('FEAT-03 the scope declares the per-origin default explicitly',
    payload.scope.default === 'per-origin', String(payload.scope.default));
  // BUG-44: no web tab is not a protected origin, and the effective per-origin
  // decision travels with the report.
  const noTabPayload = pure.buildDiagnosticsPayload({
    diagnostics: {}, version: '1.4.2',
    scope: { origin: null, protected: null, persona: 'auto', perOriginFingerprint: false, pausedSites: 0, overrides: 0 }
  });
  h.assert('BUG-44 a copied report with no web tab does not claim protection',
    noTabPayload.scope.origin === null && noTabPayload.scope.protected === null &&
    noTabPayload.scope.perOriginFingerprint === false,
    JSON.stringify(noTabPayload.scope));
  const absentScopePayload = pure.buildDiagnosticsPayload({ scope: {} });
  h.assert('BUG-44 an unresolved scope stays null instead of defaulting to protected',
    absentScopePayload.scope.protected === null &&
    absentScopePayload.scope.perOriginFingerprint === null &&
    absentScopePayload.scope.pausedSites === null &&
    absentScopePayload.scope.overrides === null,
    JSON.stringify(absentScopePayload.scope));
  const errorScopePayload = pure.buildDiagnosticsPayload({ scope: { origin: 'https://a.example', readError: 'storage is locked' } });
  h.assert('BUG-44 a failed scope read travels with the report instead of being hidden',
    errorScopePayload.scope.readError === 'storage is locked' && errorScopePayload.scope.protected === null,
    JSON.stringify(errorScopePayload.scope));
  h.assert('FEAT-03 the diagnostics themselves are included',
    payload.diagnostics.failedInstallers === 2, JSON.stringify(payload.diagnostics));
  h.assert('FEAT-03 the payload never carries the salt',
    JSON.stringify(payload).toLowerCase().indexOf('salt') === -1,
    'a pasted report would clone this machine\'s fingerprints');
  h.assert('FEAT-03 a missing version degrades instead of throwing',
    pure.buildDiagnosticsPayload({}).version === 'unknown', 'an absent version breaks the payload');
  h.assert('FEAT-03 the payload is stamped with an ISO time',
    /^\d{4}-\d{2}-\d{2}T/.test(pure.buildDiagnosticsPayload({}).exportedAt),
    pure.buildDiagnosticsPayload({}).exportedAt);
  h.assert('FEAT-03 the Advanced pane offers the copy button',
    /id="copyDiagnosticsBtn"[^>]*>Copy diagnostics</.test(optionsHtml),
    'the action only exists in code');
  h.assert('FEAT-03 the copy handler writes to the clipboard and says so',
    optionsJs.indexOf("$('copyDiagnosticsBtn')") !== -1 &&
    optionsJs.indexOf('navigator.clipboard.writeText') !== -1 &&
    optionsJs.indexOf("'Diagnostics copied as JSON ('") !== -1,
    'the button does nothing');
  h.assert('FEAT-03 a clipboard failure is reported, not swallowed',
    optionsJs.indexOf("'Could not copy diagnostics: '") !== -1,
    'a denied clipboard permission looks like a success');
  h.assert('FEAT-03 the report is read from chrome.storage.session, where diagnostics live',
    /chrome\.storage\.session\.get\(\['ss_diagnostics'\]/.test(optionsJs),
    'the copy path reads the wrong area and always reports nothing');
  h.assert('FEAT-03 nothing new talks to the network',
    optionsJs.indexOf('fetch(') === -1 && optionsJs.indexOf('XMLHttpRequest') === -1 &&
    popupJs.indexOf('fetch(') === -1 && popupJs.indexOf('XMLHttpRequest') === -1,
    'the extension makes no network calls, ever');

  // -------------------------------------------------------------------------
  // FEAT-04: per-origin persona pinning.
  // -------------------------------------------------------------------------
  const bootstrapSrc = h.read('content/bootstrap.js');
  const engineModes = /PERSONA_MODES\s*=\s*\[([^\]]*)\]/.exec(bootstrapSrc);
  const engineList = engineModes
    ? engineModes[1].split(',').map((part) => part.trim().replace(/^'|'$/g, '')).filter(Boolean)
    : [];
  const uiModes = pure.SITE_PERSONA_CHOICES.map((pair) => pair[0]).filter(Boolean).sort();
  h.assert('FEAT-04 the UI offers exactly the modes the engine reads',
    engineList.length > 0 &&
    JSON.stringify(uiModes.concat(['auto']).sort()) === JSON.stringify(engineList.slice().sort()),
    'ui: ' + uiModes.join(',') + ' | engine: ' + engineList.join(','));
  h.assert('FEAT-04 "Automatic" is the first choice and means "no key"',
    pure.SITE_PERSONA_CHOICES[0][0] === '' && pure.SITE_PERSONA_CHOICES[0][1] === 'Automatic',
    JSON.stringify(pure.SITE_PERSONA_CHOICES[0]));
  const pinned = pure.setSitePersona({}, 'https://a.example', 'mac');
  h.assert('FEAT-04 pinning writes the key the engine reads',
    pinned['https://a.example'] && pinned['https://a.example'].persona === 'mac',
    JSON.stringify(pinned));
  const unpinned = pure.setSitePersona(pinned, 'https://a.example', '');
  h.assert('FEAT-04 choosing Automatic deletes the key instead of storing "auto"',
    !Object.prototype.hasOwnProperty.call(unpinned, 'https://a.example'),
    JSON.stringify(unpinned));
  const keptOverrides = pure.setSitePersona(
    { 'https://a.example': { enabled: false, rotationHours: 6, persona: 'mac' } },
    'https://a.example',
    'linux'
  );
  h.assert('FEAT-04 pinning keeps the rest of the entry',
    keptOverrides['https://a.example'].enabled === false &&
    keptOverrides['https://a.example'].rotationHours === 6 &&
    keptOverrides['https://a.example'].persona === 'linux',
    JSON.stringify(keptOverrides['https://a.example']));
  h.assert('FEAT-04 a paused entry survives choosing Automatic (it is not just default state)',
    !!pure.setSitePersona({ 'https://a.example': { enabled: false } }, 'https://a.example', '')['https://a.example'],
    'un-pausing the entry by deleting it');
  h.assert('FEAT-04 the stored value is read back into the select',
    pure.sitePersonaValue({ persona: 'mac' }) === 'mac' &&
    pure.sitePersonaValue({ persona: 'auto' }) === '' &&
    pure.sitePersonaValue({}) === '',
    'the select always reopens on Automatic');
  h.assert('FEAT-04 the Sites pane renders one labelled select per origin',
    optionsJs.indexOf('persona-select') !== -1 &&
    optionsJs.indexOf("setAttribute('aria-label', 'Persona for ' + origin)") !== -1,
    'the control exists nowhere in the page');
  h.assert('FEAT-04 the select writes through the shared site-settings path',
    /const written = await writeSiteSettings\(next, before\);/.test(optionsJs),
    'the persona save bypasses the single write helper');

  // -------------------------------------------------------------------------
  // CORE-06: a refused per-origin rotation is reported as a refusal.
  // -------------------------------------------------------------------------
  h.assert('CORE-06 the disabled-code refusal names the setting that fixes it',
    pure.rotationRefusalMessage('per-origin-disabled', 'https://a.example').indexOf('Settings > Identity') !== -1,
    pure.rotationRefusalMessage('per-origin-disabled', 'https://a.example'));
  h.assert('CORE-06 the disabled-code refusal offers the global rotation as the way out',
    pure.rotationRefusalMessage('per-origin-disabled', 'https://a.example').indexOf('Generate new identity') !== -1,
    'the user is told "no" with no path forward');
  h.assert('CORE-06 an invalid origin is described as such, not as a failure',
    pure.rotationRefusalMessage('invalid-origin', 'https://a.example').indexOf('protectable origin') !== -1,
    pure.rotationRefusalMessage('invalid-origin', 'https://a.example'));
  h.assert('CORE-06 an unknown or missing code still produces a failure message',
    pure.rotationRefusalMessage('', 'https://a.example').indexOf('Rotation failed') !== -1 &&
    pure.rotationRefusalMessage('rotation-failed', 'https://a.example').indexOf('Rotation failed') !== -1,
    pure.rotationRefusalMessage('rotation-failed', 'https://a.example'));

  const optionsRotateOrigin = sliceFrom(optionsJs, "rotBtn.addEventListener('click'", "    // FEAT-1: a pause that expires on its own.");
  h.assert('CORE-06 the Sites pane checks response.success before it reports a rotation',
    optionsRotateOrigin.indexOf('if (!response || response.success !== true)') !== -1 &&
    optionsRotateOrigin.indexOf('if (!response || response.success !== true)') < optionsRotateOrigin.indexOf("toast('Salt rotated for '"),
    'a refused rotation still toasts success');
  h.assert('CORE-06 the Sites pane words the refusal by code',
    /rotationRefusalMessage\(response && response\.code, origin\)/.test(optionsRotateOrigin),
    'every refusal collapses into one message');
  h.assert('CORE-06 a dead channel is reported as a failure, not as a rotation',
    /rotationRefusalMessage\('', origin\)/.test(optionsRotateOrigin),
    'a thrown sendMessage falls through to the success toast');

  // GAP-35: the retry control belongs to the diagnostics card HEAD, so it is
  // reachable the moment the strip appears instead of only after the tail of a
  // long popup is scrolled to. Every shipped state fits inside the 380x600
  // contract now, and this pins the head so a later layout change cannot move
  // the only actionable control of the panel back to its tail.
  const diagnosticsHead = sliceFrom(
    popupHtml,
    '<div class="panel-head"><h2>Hook diagnostics</h2>',
    '</div>'
  );
  const diagnosticsSection = sliceFrom(
    popupHtml,
    '<section class="panel diagnostics-panel" id="failedHooksSection"',
    '</section>'
  );
  h.assert('GAP-35 the retry-hooks control sits in the diagnostics panel head',
    diagnosticsHead.indexOf('id="retryHooksBtn"') !== -1 &&
    diagnosticsSection.indexOf('id="retryHooksBtn"') <
      diagnosticsSection.indexOf('class="diagnostics-row"'),
    'the retry button is the last element of the diagnostics panel instead of a control in its head');

  // POPUP-02: the status card and the origin row were two panels that repeated a
  // border and a gap to say one thing about one page; they are one card now. The
  // merge is what pays for the roomier surface chips, so a later edit that splits
  // them again has to find that budget somewhere.
  const heroSection = sliceFrom(
    popupHtml,
    '<section class="hero" id="heroCard"',
    '</section>'
  );
  h.assert('POPUP-02 the origin row is part of the hero card',
    heroSection.indexOf('class="hero-origin"') !== -1 &&
    heroSection.indexOf('id="currentSite"') !== -1 &&
    heroSection.indexOf('id="siteToggle"') !== -1 &&
    heroSection.indexOf('id="rotateOriginBtn"') !== -1 &&
    popupHtml.indexOf('class="panel site-panel"') === -1 &&
    popupCss.indexOf('.site-panel') === -1,
    'the origin row is a second panel again');
  h.assert('POPUP-02 the origin row still labels itself',
    heroSection.indexOf('Current origin') !== -1 &&
    heroSection.indexOf('class="site-host"') !== -1,
    'the host name has no caption saying what it is');

  const popupRotateOrigin = sliceFrom(popupJs, "const rotateOrigin = $('rotateOriginBtn');", 'if (document.readyState');
  h.assert('CORE-06 the popup checks res.success too',
    popupRotateOrigin.indexOf('if (!res || res.success !== true)') !== -1 &&
    popupRotateOrigin.indexOf('if (!res || res.success !== true)') < popupRotateOrigin.indexOf("toast('Identity reset for '"),
    'the popup reports a rotation the worker refused');
  h.assert('CORE-06 the popup words the refusal by code',
    /toast\(rotationRefusalMessage\(res && res\.code, host\)\)/.test(popupRotateOrigin),
    'the popup sends the user to the diagnostics panel for a setting they own');
  h.assert('CORE-06 one shared definition handles both surfaces refusal codes',
    sharedCopySrc.indexOf("code === 'per-origin-disabled'") !== -1 &&
    sharedCopySrc.indexOf("code === 'invalid-origin'") !== -1 &&
    popupJs.indexOf("code === 'per-origin-disabled'") === -1 &&
    optionsJs.indexOf("code === 'per-origin-disabled'") === -1,
    'a refusal code is handled in more than one place, so the two halves can drift');

  // -------------------------------------------------------------------------
  // CORE-02: per-origin writes are deltas the worker merges.
  // -------------------------------------------------------------------------
  const siteFactory = new Function('chrome', 'toast', sharedDeltaBlock + '\n' + helpersBlock + '\n' + perOriginBlock
    + '\nreturn { writeSiteSettings: writeSiteSettings, siteSettingDelta: siteSettingDelta,'
    + ' siteSettingDeltas: siteSettingDeltas };');

  const happyChrome = makeChrome();
  const happyApi = siteFactory(happyChrome.chrome, function () {});
  const previous = {
    'https://a.example': { enabled: false, reason: 'Paused in options' },
    'https://b.example': { persona: 'mac' }
  };
  const next = { 'https://b.example': { persona: 'mac' } };
  const wrote = await happyApi.writeSiteSettings(next, previous);
  const updateMessage = happyChrome.state.sent.filter(function (message) {
    return message && message.type === 'SS_UPDATE_SITE_SETTING';
  })[0];
  h.assert('CORE-02 a per-origin write is a worker message, not a whole-map write',
    wrote === true && !!updateMessage,
    JSON.stringify(happyChrome.state.messages));
  h.assert('CORE-02 the message names only the origin that changed',
    !!updateMessage && JSON.stringify(Object.keys(updateMessage.updates)) === '["https://a.example"]',
    updateMessage ? JSON.stringify(Object.keys(updateMessage.updates)) : 'no message');
  h.assert('CORE-02 a removed entry is sent as clear, not as an empty patch',
    !!updateMessage && updateMessage.updates['https://a.example'].clear === true,
    updateMessage ? JSON.stringify(updateMessage.updates['https://a.example']) : 'no message');
  h.assert('CORE-02 the worker answer is preferred over a local write',
    happyChrome.state.calls.indexOf('local:set:ss_site_settings') === -1,
    JSON.stringify(happyChrome.state.calls));

  const patchChrome = makeChrome();
  const patchApi = siteFactory(patchChrome.chrome, function () {});
  await patchApi.writeSiteSettings(
    { 'https://b.example': { persona: 'linux' } },
    { 'https://b.example': { persona: 'mac' } }
  );
  const patchMessage = patchChrome.state.sent.filter(function (message) {
    return message && message.type === 'SS_UPDATE_SITE_SETTING';
  })[0];
  h.assert('CORE-02 an edit is sent as a patch of the keys that differ',
    !!patchMessage && JSON.stringify(patchMessage.updates['https://b.example'].patch) === '{"persona":"linux"}',
    patchMessage ? JSON.stringify(patchMessage.updates) : 'no message');
  h.assert('CORE-02 a delta for nothing is not sent at all',
    (await patchApi.writeSiteSettings({ 'https://b.example': { persona: 'mac' } }, { 'https://b.example': { persona: 'mac' } })) === true &&
    patchChrome.state.sent.filter((m) => m && m.type === 'SS_UPDATE_SITE_SETTING').length === 1,
    'every keystroke writes storage again');

  const refuseChrome = makeChrome({ reply: { success: false, error: 'invalid origin', code: 'invalid-origin' } });
  const refuseApi = siteFactory(refuseChrome.chrome, function () {});
  const refused = await refuseApi.writeSiteSettings({ 'https://a.example': { enabled: false } });
  h.assert('CORE-02 a refused update is reported and never retried locally',
    refused === false && refuseChrome.state.calls.indexOf('local:set:ss_site_settings') === -1,
    JSON.stringify({ result: refused, calls: refuseChrome.state.calls }));

  const deadChrome = makeChrome({ throwMessage: true });
  const deadApi = siteFactory(deadChrome.chrome, function () {});
  const deadResult = await deadApi.writeSiteSettings({ 'https://c.example': { enabled: false } });
  h.assert('CORE-02 a dead message channel still lands the write locally',
    deadResult === true && deadChrome.state.calls.indexOf('local:set:ss_site_settings') !== -1,
    JSON.stringify({ result: deadResult, calls: deadChrome.state.calls }));

  const failChrome = makeChrome({ throwMessage: true, failSet: 'QUOTA_BYTES quota exceeded' });
  const failApi = siteFactory(failChrome.chrome, function () {});
  h.assert('CORE-02 a failed fallback write resolves false so no caller claims success',
    (await failApi.writeSiteSettings({ 'https://c.example': { enabled: false } })) === false,
    'the Sites pane would report a save that never happened');

  const populateChrome = makeChrome({ throwMessage: true });
  populateChrome.state.local.ss_site_settings = {
    'https://a.example': { enabled: false, reason: 'old' },
    'https://b.example': { persona: 'mac' }
  };
  const populateApi = siteFactory(populateChrome.chrome, function () {});
  await populateApi.writeSiteSettings(
    { 'https://b.example': { persona: 'mac' } },
    { 'https://a.example': { enabled: false, reason: 'old' }, 'https://b.example': { persona: 'mac' } }
  );
  h.assert('CORE-02 the fallback removes the cleared origin and keeps the others',
    !populateChrome.state.local.ss_site_settings['https://a.example'] &&
    populateChrome.state.local.ss_site_settings['https://b.example'].persona === 'mac',
    JSON.stringify(populateChrome.state.local.ss_site_settings));

  // -------------------------------------------------------------------------
  // GAP-14: the popup's dead-channel fallback may only land its own deltas.
  // -------------------------------------------------------------------------
  // The popup used to write the map it read at click time, so an origin that
  // Options (or the worker's rotation stamp) added meanwhile was erased. The
  // store below holds an origin this popup never saw - the delta path has to
  // keep it, and the snapshot path cannot.
  const popupStorageBlock = sliceFrom(popupJs, 'let lastStorageError = null;', '// BUG-13: the hero');
  h.assert('GAP-14 the popup storage and delta helpers are a marked, executable block',
    popupStorageBlock.indexOf('async function writeSiteSettings (') !== -1 &&
    popupStorageBlock.indexOf('async function writeSiteSettingsLocally (') !== -1 &&
    popupStorageBlock.indexOf('applySiteSettingDeltas(validSiteSettings(data.ss_site_settings)') !== -1,
    'a marker moved, so the fallback assertions below would test nothing');
  const popupWriteFactory = new Function('chrome', 'toast', sharedDeltaBlock + '\n' + popupStorageBlock
    + '\nreturn { writeSiteSettings: writeSiteSettings };');
  const gap14Chrome = makeChrome({ throwMessage: true });
  gap14Chrome.state.local.ss_site_settings = {
    'https://written-elsewhere.example': { enabled: false, reason: 'Paused in options' },
    'https://a.example': { enabled: true }
  };
  const gap14Api = popupWriteFactory(gap14Chrome.chrome, function () {});
  const gap14Result = await gap14Api.writeSiteSettings(
    { 'https://a.example': { enabled: false, reason: 'Paused in popup' } },
    { 'https://a.example': { enabled: true } }
  );
  const gap14Store = gap14Chrome.state.local.ss_site_settings || {};
  h.assert('GAP-14 the dead-channel fallback keeps an origin another context wrote',
    gap14Result === true && !!gap14Store['https://written-elsewhere.example'] &&
    gap14Store['https://written-elsewhere.example'].reason === 'Paused in options',
    JSON.stringify(gap14Store));
  h.assert('GAP-14 the dead-channel fallback still lands this page\'s own delta',
    !!gap14Store['https://a.example'] && gap14Store['https://a.example'].enabled === false &&
    gap14Store['https://a.example'].reason === 'Paused in popup',
    JSON.stringify(gap14Store['https://a.example']));
  h.assert('GAP-14 the fallback writes the narrowed delta, not the whole snapshot',
    popupJs.indexOf('writeSiteSettingsLocally(origins)') !== -1 &&
    popupJs.indexOf('function applySiteSettingDeltas (') === -1 &&
    popupJs.indexOf('Object.assign({}, next || {})') === -1,
    'the dead-channel path still writes the map it read at click time');

  // BUG-41: corrupt values are never spread into a fallback write.
  const popupCorruptMap = makeChrome({ throwMessage: true });
  popupCorruptMap.state.local.ss_site_settings = 'garbage';
  const popupCorruptMapResult = await popupWriteFactory(popupCorruptMap.chrome, function () {}).writeSiteSettings(
    { 'https://a.example': { enabled: false, reason: 'Paused in popup' } }, {}
  );
  const popupCorruptMapStore = popupCorruptMap.state.local.ss_site_settings;
  h.assert('BUG-41 the popup fallback replaces a corrupt site-settings string with a clean map',
    popupCorruptMapResult === true && popupCorruptMapStore && typeof popupCorruptMapStore === 'object' &&
    !Array.isArray(popupCorruptMapStore) && Object.keys(popupCorruptMapStore).join(',') === 'https://a.example' &&
    popupCorruptMapStore['https://a.example'].enabled === false &&
    popupCorruptMap.state.calls.indexOf('local:remove:ss_site_settings') !== -1,
    JSON.stringify({ result: popupCorruptMapResult, store: popupCorruptMapStore, calls: popupCorruptMap.state.calls }));
  const popupCorruptEntry = makeChrome({ throwMessage: true });
  popupCorruptEntry.state.local.ss_site_settings = {
    'https://a.example': 'garbage',
    'https://b.example': { enabled: false, reason: 'Paused in options' }
  };
  const popupCorruptEntryResult = await popupWriteFactory(popupCorruptEntry.chrome, function () {}).writeSiteSettings(
    { 'https://a.example': { persona: 'mac' }, 'https://b.example': { enabled: false, reason: 'Paused in options' } },
    { 'https://a.example': {}, 'https://b.example': { enabled: false, reason: 'Paused in options' } }
  );
  const popupCorruptEntryStore = popupCorruptEntry.state.local.ss_site_settings;
  h.assert('BUG-41 the popup fallback never spreads a corrupt entry into character fields',
    popupCorruptEntryResult === true &&
    popupCorruptEntryStore['https://a.example'].persona === 'mac' &&
    popupCorruptEntryStore['https://a.example']['0'] === undefined &&
    popupCorruptEntryStore['https://b.example'].enabled === false,
    JSON.stringify(popupCorruptEntryStore));
  h.assert('BUG-41 a failed click-time read in the popup is reported, never treated as an empty store',
    /const rawRead = await storageGet\(\['ss_site_settings'\]\);[\s\S]{0,500}if \(lastStorageError\) \{\s*\n\s*toast\('Could not read this site: ' \+ lastStorageError\);/.test(popupJs) &&
    /let siteWritePending = false;/.test(popupJs) &&
    /toggle\.disabled = true;/.test(popupJs) &&
    popupJs.indexOf('siteWritePending = true;') !== -1,
    'Resume after a failed read still reports success');
  h.assert('BUG-44 both popup init paths reject into reportInitFailure',
    /function reportInitFailure \(error\)/.test(popupJs) &&
    /if \(document\.readyState === 'loading'\) \{\s*\n\s*document\.addEventListener\('DOMContentLoaded', function \(\) \{ main\(\)\.catch\(reportInitFailure\); \}\);/.test(popupJs) &&
    /\} else \{\s*\n\s*main\(\)\.catch\(reportInitFailure\);/.test(popupJs),
    'an early DOMContentLoaded rejection still leaves the popup stuck on Checking');

  h.assert('CORE-02 the popup writes through the same message',
    popupJs.indexOf("chrome.runtime.sendMessage({ type: 'SS_UPDATE_SITE_SETTING', updates: origins }") !== -1,
    'the popup is still doing a whole-map read-modify-write');
  h.assert('CORE-02 the popup toggle hands over the snapshot it mutated',
    /const saved = await writeSiteSettings\(store, before\);/.test(popupJs) &&
    popupJs.indexOf('const before = JSON.parse(JSON.stringify(store));') !== -1,
    'the popup delta would be computed against nothing');

  // -------------------------------------------------------------------------
  // GAP-33: only an http(s) origin can be protected.
  // -------------------------------------------------------------------------
  // originOf() returned `new URL(tab.url).origin` for ANY scheme, so the `if
  // (!origin)` guard in the popup could never fire: a chrome:// page answered
  // "chrome://extensions", the hero claimed "13 of 13 modules shaping this
  // origin" on a document no content script can enter, and the toggle toasted a
  // pause the worker had dropped.
  const protectBlock = sliceFrom(popupJs,
    '// --- protectable origin (GAP-33) begin ---', '// --- protectable origin (GAP-33) end ---');
  h.assert('GAP-33 the protectable-origin helpers are a marked, executable block',
    protectBlock.indexOf('function originOf (') !== -1 &&
    protectBlock.indexOf('function setProtectableControls (') !== -1,
    'a marker moved, so the origin assertions below would test nothing');

  const controlNodes = {
    siteToggle: { disabled: false, checked: true },
    rotateOriginBtn: { disabled: false },
    currentSite: { textContent: 'a.example' },
    originLabel: { textContent: 'Current origin' }
  };
  const protectApi = new Function('$', 'URL', protectBlock
    + '\nreturn { originOf: originOf, hostOf: hostOf, setProtectableControls: setProtectableControls };')(
    function (id) { return Object.prototype.hasOwnProperty.call(controlNodes, id) ? controlNodes[id] : null; },
    URL
  );
  [
    ['chrome://extensions', null],
    ['chrome-extension://abcdefghijklmnop/options/options.html', null],
    ['file:///Users/someone/notes.html', null],
    ['about:blank', null],
    ['view-source:https://a.example', null],
    ['https://a.example/deep/path?q=1', 'https://a.example'],
    ['http://a.example:8080/x', 'http://a.example:8080']
  ].forEach(function (pair) {
    const got = protectApi.originOf({ url: pair[0] });
    h.assert('GAP-33 originOf treats ' + pair[0] + ' as ' + (pair[1] === null ? 'unprotectable' : pair[1]),
      got === pair[1], 'originOf answered ' + JSON.stringify(got));
  });
  h.assert('GAP-33 a tab with no url has no protectable origin',
    protectApi.originOf(null) === null && protectApi.originOf({}) === null &&
    protectApi.originOf({ url: 'not a url' }) === null,
    'a discarded tab still answers with an origin');

  protectApi.setProtectableControls(false);
  h.assert('GAP-33 an unprotectable page disables the switch and the rotation button',
    controlNodes.siteToggle.disabled === true && controlNodes.siteToggle.checked === false &&
    controlNodes.rotateOriginBtn.disabled === true &&
    controlNodes.currentSite.textContent === 'Not a website' &&
    controlNodes.originLabel.textContent === 'Current page',
    JSON.stringify(controlNodes));
  protectApi.setProtectableControls(true);
  h.assert('GAP-33 a website re-enables both controls',
    controlNodes.siteToggle.disabled === false && controlNodes.rotateOriginBtn.disabled === false &&
    controlNodes.originLabel.textContent === 'Current origin',
    JSON.stringify(controlNodes));

  // POPUP-03: a page with no protectable origin has no fingerprint to shape, so
  // setHero() drops the status block instead of explaining the absence.
  // POPUP-05: a real website gets the same treatment, because the block only
  // repeated what the surface chips and the module counter already print.
  h.assert('POPUP-03/05 the hero drops the status block on every page it renders',
    /heroTop\.hidden = true/.test(
      sliceFrom(popupJs, 'function setHero ', 'function setSiteState')) &&
    /\.hero-top\[hidden\] \{ display: none; \}/.test(popupCss),
    'the hero still paints a status block the card below already carries');
  h.assert('GAP-33 main() feeds the protectable flag to the hero and the controls',
    /setProtectableControls\(protectable\);/.test(popupJs) &&
    /setHero\(enabled, config, protectable\);/.test(popupJs),
    'the popup still renders from `!!origin` alone');
  h.assert('GAP-33 the toggle refuses before it reads storage or messages the worker',
    popupJs.indexOf('if (!protectable) {') !== -1 &&
    popupJs.indexOf('if (!protectable) {') <
      popupJs.indexOf("const rawRead = await storageGet(['ss_site_settings']);"),
    'an unprotectable tab still writes a delta the worker throws away');

  const allDroppedChrome = makeChrome({
    reply: { success: true, applied: {}, dropped: ['chrome://extensions'] }
  });
  const allDroppedApi = popupWriteFactory(allDroppedChrome.chrome, function () {});
  const allDroppedResult = await allDroppedApi.writeSiteSettings(
    { 'chrome://extensions': { enabled: false, reason: 'Disabled by user' } },
    {}
  );
  h.assert('GAP-33 a batch whose every origin the worker dropped is a refusal, not a save',
    allDroppedResult === false &&
    allDroppedChrome.state.calls.indexOf('local:set:ss_site_settings') === -1,
    'the popup reports a pause that never landed');

  // -------------------------------------------------------------------------
  // GAP-50: the fallback rotation writes one honest toast.
  // -------------------------------------------------------------------------
  const resetBlock = sliceFrom(popupJs, "  const reset = $('resetBtn');", '  // IMP-6: Retry failed hooks');
  // `reloadTab()` is shared with the Options page now, so the block under test is
  // sliced out of ui/dom.js. Its `toast` block is left behind on purpose: this
  // factory injects a capturing stub, and a declaration in the body would shadow
  // it.
  const reloadTabBlock = sharedReloadBlock;
  const fallbackBlock = sliceFrom(popupJs,
    '// --- rotation fallback (SHAPE-18) begin ---', '// --- rotation fallback (SHAPE-18) end ---');
  h.assert('GAP-50 the reset handler and the rotation fallback are executable',
    resetBlock.indexOf('runFallbackRotation(config)') !== -1 &&
    fallbackBlock.indexOf('async function runFallbackRotation') !== -1 &&
    reloadTabBlock.indexOf('async function reloadTab') !== -1,
    'a marker moved, so the toast assertions below would test nothing');

  /**
   * Run the popup reset handler with a stubbed environment.
   * IP-49: the popup writes no rotation record at all, so the one write it still
   * owns - the local salt wipe - decides the outcome. `saltWipe: false` makes
   * that throw; every `local.set` key is recorded, so a worker-owned write
   * reappearing in this path fails the assertions instead of passing silently.
   * @param {object} options `saltWipe` decides whether the local salt wipe throws.
   * @returns {Promise<object>} The toasts, reloads and local write keys.
   */
  async function runResetHandler (options) {
    const opts = options || {};
    const toasts = [];
    const reloads = [];
    const writes = [];
    const store = Object.assign({}, opts.seedStore || {});
    const chromeStub = {
      runtime: {
        lastError: null,
        sendMessage: function () {
          // BUG-05: only a dead channel (no reply at all) reaches the local
          // fallback now. An explicit reply object is never a dead channel.
          if (opts.reply !== undefined) return Promise.resolve(opts.reply);
          return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
        }
      },
      tabs: {
        query: function () {
          return Promise.resolve([{ id: 1, url: 'https://a.example/1' }, { id: 2, url: 'https://b.example/2' }]);
        },
        reload: function (id) { reloads.push(id); return Promise.resolve(); }
      },
      storage: {
        local: {
          get: function (keys, callback) {
            const out = {};
            const list = keys === null ? Object.keys(store) : (Array.isArray(keys) ? keys : [keys]);
            list.forEach(function (key) {
              if (Object.prototype.hasOwnProperty.call(store, key)) out[key] = store[key];
            });
            callback(out);
          },
          set: function (items, callback) {
            if (opts.saltWipe === false) throw new Error('QUOTA_BYTES quota exceeded');
            Object.keys(items).forEach(function (key) { writes.push(key); });
            Object.assign(store, items);
            if (typeof callback === 'function') callback();
            chromeStub.runtime.lastError = null;
          },
          remove: function (keys, callback) {
            if (opts.saltWipe === false) {
              chromeStub.runtime.lastError = { message: 'QUOTA_BYTES quota exceeded' };
              throw new Error('QUOTA_BYTES quota exceeded');
            }
            (Array.isArray(keys) ? keys : [keys]).forEach(function (key) { delete store[key]; });
            if (typeof callback === 'function') callback();
          }
        }
      }
    };
    const listener: any = {};
    const factory = new Function('chrome', 'toast', 'window', 'config', '$', 'setTimeout', 'URL',
      'async function applyLocalRotationState(){await chrome.storage.local.set({ss_salt:"rotated"});}\n'
      + 'async function reloadTabsBounded(tabs){let n=0;for(const t of tabs){if(/^https?:/i.test(t.url||"")){try{await chrome.tabs.reload(t.id);n++;}catch(_){}}}return n;}\n'
      + popupStorageBlock + '\n' + reloadTabBlock + '\n' + fallbackBlock + '\n'
      + 'return function (config) {' + resetBlock + '\n};');
    const resetButton = { disabled: false, addEventListener: function (type, fn) { listener[type] = fn; } };
    factory(
      chromeStub,
      function (message) { toasts.push(message); },
      { confirm: function () { return true; }, close: function () {}, addEventListener: function () {} },
      {},
      function () { return resetButton; },
      function () { return 0; },
      URL
    )({ reloadTabsOnRotation: true, rotationReloadScope: 'all' });
    await listener.click();
    return { toasts: toasts, reloads: reloads, writes: writes, store: store };
  }

  const failedLog = await runResetHandler({ saltWipe: false });
  const failedText = failedLog.toasts.join(' | ');
  h.assert('GAP-50 a rotation whose local reset failed keeps its only toast',
    failedLog.toasts.length === 1 &&
    failedLog.toasts[0].indexOf('the local reset failed') !== -1 &&
    failedLog.writes.indexOf('ss_rotation_info') === -1 &&
    failedLog.writes.indexOf('ss_salt_generation') === -1,
    'the honesty toast was overwritten: ' + JSON.stringify(failedLog.toasts)
      + ' writes: ' + JSON.stringify(failedLog.writes));
  h.assert('GAP-50 that toast still reports the tabs that really reloaded',
    failedLog.toasts.length === 1 && failedLog.toasts[0].indexOf('2 tab(s) reloaded') !== -1 &&
    failedLog.reloads.length === 2,
    failedText || 'no toast at all');
  h.assert('GAP-50 a failed local reset never reads as a clean "New identity generated"',
    failedText.indexOf('New identity generated') === -1,
    failedText);

  const cleanLog = await runResetHandler({});
  h.assert('GAP-50 a rotation that only reloaded says so once, with the reload count',
    cleanLog.toasts.length === 1 &&
    cleanLog.toasts[0] === 'New identity generated - 2 tab(s) reloaded' &&
    cleanLog.writes.indexOf('ss_rotation_info') === -1 &&
    cleanLog.writes.indexOf('ss_salt_generation') === -1,
    JSON.stringify(cleanLog.toasts) + ' writes: ' + JSON.stringify(cleanLog.writes));

  // BUG-04: the fallback collects every stored `ss_salt:*` override, including
  // an origin with no settings row and no protected-origin entry.
  const saltLog = await runResetHandler({
    seedStore: {
      ss_salt: 'install-salt',
      'ss_salt:https://unlisted.example': 'override-salt',
      ss_salt_generation: 4,
      ssConfig: { canvasNoiseStrength: 2 }
    }
  });
  h.assert('BUG-04 the fallback wipes every stored per-origin salt override',
    saltLog.store.ss_salt === 'rotated' &&
    saltLog.store.ssConfig && saltLog.store.ssConfig.canvasNoiseStrength === 2 &&
    saltLog.reloads.length === 2,
    JSON.stringify({ store: saltLog.store, reloads: saltLog.reloads }));

  // BUG-05: a worker that answers `worker-timeout` (or any explicit failure) is
  // still alive. The popup must not wipe salts or reload tabs underneath it.
  const timeoutLog = await runResetHandler({ reply: { success: false, code: 'worker-timeout', error: 'worker timeout' } });
  h.assert('BUG-05 a worker-timeout reply runs no local fallback rotation',
    timeoutLog.reloads.length === 0 && timeoutLog.writes.length === 0 &&
    timeoutLog.toasts.length === 1 && /still running in the background/i.test(timeoutLog.toasts[0]),
    JSON.stringify({ toasts: timeoutLog.toasts, reloads: timeoutLog.reloads, writes: timeoutLog.writes }));
  const refusedLog = await runResetHandler({ reply: { success: false, code: 'rotation-failed', error: 'browsing data removal failed' } });
  h.assert('BUG-05 an explicit rotation failure reports the refusal without a local fallback',
    refusedLog.reloads.length === 0 && refusedLog.writes.length === 0 &&
    refusedLog.toasts.length === 1 && /Rotation failed: browsing data removal failed/.test(refusedLog.toasts[0]),
    JSON.stringify({ toasts: refusedLog.toasts, reloads: refusedLog.reloads, writes: refusedLog.writes }));

  // -------------------------------------------------------------------------
  // GAP-53: the shared copy is ONE definition, and both pages load it.
  //
  // The popup and the Options page used to carry a copy each, kept in step by
  // the equality assertions that used to sit here - and the wording had already
  // drifted once (the popup pointed at "the round button" while the control room
  // said "Generate new identity"). The copies are gone; what is asserted now is
  // that the definition is unique and that neither page can grow a private copy
  // again without failing this section.
  // -------------------------------------------------------------------------
  const sharedCopy = new Function(sharedCopyBlock
    + '\nreturn { rotationRefusalMessage: rotationRefusalMessage, formatCount: formatCount };')();

  const numberInputs = [0, 1, 42, 999, 1000, 1200, 1500, 999999, 1000000, 2500000, 1234567,
    -5, 1e21, NaN, '12', 'abc', undefined, null, 0.5];
  const numberDrift = numberInputs.filter(function (value) {
    return sharedCopy.formatCount(value) !== pure.formatCount(value);
  });
  h.assert('GAP-53 the shared formatter is the one the Options blocks execute',
    numberDrift.length === 0,
    'drifted on ' + JSON.stringify(numberDrift.map(function (value) {
      return [value, sharedCopy.formatCount(value), pure.formatCount(value)];
    })));

  const refusalInputs = [];
  ['per-origin-disabled', 'invalid-origin', 'no-worker', '', null, undefined].forEach(function (code) {
    [undefined, 'https://a.example', 'extensions'].forEach(function (scope) {
      refusalInputs.push([code, scope]);
    });
  });
  const refusalDrift = refusalInputs.filter(function (pair) {
    return sharedCopy.rotationRefusalMessage(pair[0], pair[1]) !==
      pure.rotationRefusalMessage(pair[0], pair[1]);
  });
  h.assert('GAP-53 the shared refusal wording is the one the Options blocks execute',
    refusalDrift.length === 0,
    'drifted on ' + JSON.stringify(refusalDrift.map(function (pair) { return pair[0]; })));
  const perOriginRefusal = sharedCopy.rotationRefusalMessage('per-origin-disabled');
  h.assert('GAP-53 the shared copy names the control the user can actually press',
    perOriginRefusal.indexOf('Generate new identity') !== -1 &&
    perOriginRefusal.indexOf('round button') === -1,
    'the copy points at a control the control room does not have: ' + perOriginRefusal);

  // A private copy is what this section exists to prevent. `formatNumber` is the
  // popup's old private name for formatCount(), so it is banned too.
  const privateFormatters = [['options/options.js', optionsJs], ['popup/popup.js', popupJs]]
    .filter(function (pair) {
      return pair[1].indexOf('function formatCount') !== -1 ||
        pair[1].indexOf('function formatNumber') !== -1 ||
        pair[1].indexOf('function rotationRefusalMessage') !== -1;
    }).map(function (pair) { return pair[0]; });
  h.assert('GAP-53 neither controller keeps a private copy of the shared copy',
    privateFormatters.length === 0, privateFormatters.join(', '));
  const copyLoadedFirst = [['options/options.html', optionsHtml, 'options.js'], ['popup/popup.html', popupHtml, 'popup.js']]
    .filter(function (pair) {
      return pair[1].indexOf('../ui/copy.js') === -1 ||
        pair[1].indexOf('../ui/copy.js') > pair[1].indexOf('src="' + pair[2] + '"');
    }).map(function (pair) { return pair[0]; });
  h.assert('GAP-53 both pages load ui/copy.js before their controller',
    copyLoadedFirst.length === 0, copyLoadedFirst.join(', '));

  // -------------------------------------------------------------------------
  // P-1: the startup rotation schedule is rendered instead of hidden.
  // -------------------------------------------------------------------------
  // `rotateOnStartup` replaces the identity on every browser start, but both
  // UIs treated `autoRotateFingerprint === false` as "nothing is armed": the
  // popup hid the whole strip and the identity card printed "Automatic
  // rotation is off". Both are pure blocks, so the answer is executed here.
  const rotationCopyBlock = sliceFrom(optionsJs,
    '// --- rotation status copy (P-1) begin ---', '// --- rotation status copy (P-1) end ---');
  h.assert('P-1 the rotation copy is a marked, executable block',
    rotationCopyBlock.length > 0 && rotationCopyBlock.indexOf('function describeNextRotation') !== -1,
    'the block moved back inline and cannot be exercised');
  const describe = new Function(rotationCopyBlock + '\nreturn describeNextRotation;')();
  const lastRotation = new Date(Date.now() - 3600000).toISOString();
  const startupCopy = describe({ enabled: true, source: 'startup', rotateOnStartup: true, lastRotation: lastRotation }, Date.now());
  h.assert('P-1 the identity card does not call a startup schedule "off"',
    startupCopy.indexOf('off') === -1 && /start/i.test(startupCopy),
    'describeNextRotation() = ' + startupCopy);
  const idleCopy = describe({ enabled: false, nextRotation: null, lastRotation: lastRotation }, Date.now());
  h.assert('P-1 a genuinely idle rotation is still reported as off',
    idleCopy === 'Automatic rotation is off', 'describeNextRotation() = ' + idleCopy);
  // BUG-39: per-origin schedules are named from the worker status, and a
  // schedule with no stored timestamp counts a full interval from now.
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  const perOriginCopy = describe({ enabled: true, source: 'per-origin', intervalHours: 6, nextRotation: '2026-01-01T02:00:00.000Z' }, now);
  h.assert('BUG-39 a per-origin-only schedule is named instead of reported off',
    /per site/.test(perOriginCopy) && /next in 2h 0m/.test(perOriginCopy) && perOriginCopy.indexOf(' off') === -1,
    'describeNextRotation() = ' + perOriginCopy);
  const unanchoredCopy = describe({ enabled: true, source: 'global', intervalHours: 24, nextRotation: null }, now);
  h.assert('BUG-39 an enabled schedule with no timestamp counts from now',
    /next in 24h 0m/.test(unanchoredCopy) && unanchoredCopy.indexOf('No rotation') === -1,
    'describeNextRotation() = ' + unanchoredCopy);
  const unavailableCopy = describe(null, now, 'the background worker did not answer');
  h.assert('BUG-39 an unavailable schedule says so instead of claiming rotation is off',
    /unavailable/i.test(unavailableCopy) && unavailableCopy.indexOf('is off') === -1,
    'describeNextRotation() = ' + unavailableCopy);

  const rotationStripBlock = sliceFrom(popupJs,
    '// --- rotation strip rendering (P-1) begin ---', '// --- rotation strip rendering (P-1) end ---');
  h.assert('P-1 the rotation strip is a marked, executable block',
    rotationStripBlock.length > 0 && rotationStripBlock.indexOf('function renderRotation') !== -1,
    'the strip moved back inline and cannot be exercised');
  // A startup status carries no interval and no dated next fire, so the strip
  // must not print "Every undefinedh" or a frozen countdown.
  function paintStrip (status) {
    const nodes = {};
    function node (id) {
      if (!nodes[id]) nodes[id] = { textContent: '', style: {} };
      return nodes[id];
    }
    new Function('$', 'rotationStatus', rotationStripBlock
      + '\nrenderRotation();')(node, status);
    return {
      status: node('rotationStatus').textContent,
      next: node('nextRotation').textContent
    };
  }
  const startupStrip = paintStrip({ enabled: true, source: 'startup', rotateOnStartup: true });
  h.assert('P-1 the startup strip names the schedule and has no fake countdown',
    /start/i.test(startupStrip.status) && startupStrip.status.indexOf('undefined') === -1 &&
    startupStrip.next === 'next start',
    JSON.stringify(startupStrip));
  const globalStrip = paintStrip({
    enabled: true, source: 'global', intervalHours: 24,
    nextRotation: new Date(Date.now() + 12 * 3600000).toISOString()
  });
  h.assert('P-1 the global strip still prints its interval and a real countdown',
    globalStrip.status === 'Every 24h' && /h|min/.test(globalStrip.next),
    JSON.stringify(globalStrip));
  // BUG-39: an enabled schedule with no dated next fire counts a full interval
  // from now, exactly like the worker's own status answer.
  const unanchoredStrip = paintStrip({ enabled: true, source: 'global', intervalHours: 24, nextRotation: null });
  h.assert('BUG-39 the popup counts an enabled schedule with no timestamp from now',
    unanchoredStrip.next !== '-' && /24 h/.test(unanchoredStrip.next),
    JSON.stringify(unanchoredStrip));

  // -------------------------------------------------------------------------
  // POPUP-06 / IP-55 - the diagnostics row and the palette
  // -------------------------------------------------------------------------
  // IP-42: a failed read fell through and painted zeroes as facts, right under a
  // hero that already said "Status unavailable". The popup's stat strip is gone
  // (POPUP-06), and the one counter it still paints - the failed-installer count
  // - keeps the same refusal: no read, no figure.
  h.assert('IP-42 the popup refuses to paint a counter after a failed read',
    /async function loadDiagnostics \(\) \{[\s\S]{0,400}if \(lastStorageError\) return;/.test(popupJs) &&
    popupJs.indexOf('await loadDiagnostics();') !== -1,
    'a failed read still lets the popup state a number it never read');

  // IP-55: the aurora stops and the ring length were the two values a markup
  // attribute or a stylesheet kept outside the token layer.
  const ringStops = /stop-color="var\(--ring-(teal|indigo|violet)\)"/g;
  h.assert('IP-55 both gradients take their stops from the ring tokens',
    (popupHtml.match(ringStops) || []).length === 6 &&
    (optionsHtml.match(ringStops) || []).length === 6 &&
    popupHtml.indexOf('stop-color="#') === -1 && optionsHtml.indexOf('stop-color="#') === -1,
    'a palette change still has to be made twice');
  h.assert('IP-55 both stylesheets declare the ring tokens',
    popupCss.indexOf('--ring-teal: var(--teal);') !== -1 &&
    popupCss.indexOf('--ring-indigo: var(--indigo);') !== -1 &&
    popupCss.indexOf('--ring-violet: var(--violet);') !== -1 &&
    optionsCss.indexOf('--ring-teal: var(--teal);') !== -1 &&
    optionsCss.indexOf('--ring-indigo: var(--indigo);') !== -1 &&
    optionsCss.indexOf('--ring-violet: var(--violet);') !== -1,
    'the stops name a token no stylesheet defines');
  h.assert('IP-55 the ring circumference comes from the engine, not the sheet',
    popupJs.indexOf("setProperty('--ring-circumference', String(globalThis.ssRingCircumference))") !== -1 &&
    optionsJs.indexOf("setProperty('--ring-circumference', String(globalThis.ssRingCircumference))") !== -1 &&
    popupCss.indexOf('--ring-circumference: 251.3;') !== -1,
    'the stylesheet still owns the dash length the engine draws against');

  // -------------------------------------------------------------------------
  // FEAT-03: the self-test card prints the page-vs-self-test verdict.
  //
  // Every digest the card showed came from the ISOLATED world, so a MAIN world
  // that never installed looked identical to a healthy one: the composite was
  // fine because the ISOLATED samplers all answered. The report now carries
  // `mainWorld` (per-surface match/mismatch/unavailable) and `mainWorldOnly`, and
  // this card has to render both - a mismatch that reads as a success, or a
  // MAIN-only id that is silently dropped, is the bug this item exists to close.
  // -------------------------------------------------------------------------
  const selfTestCheckBlock = sliceFrom(optionsJs,
    '// --- self-test page check (FEAT-03) begin ---', '// --- self-test page check (FEAT-03) end ---');
  h.assert('FEAT-03 the page-check renderer is a marked, executable block',
    selfTestCheckBlock.length > 0 &&
    selfTestCheckBlock.indexOf('function mainWorldVerdictRows') !== -1 &&
    selfTestCheckBlock.indexOf('MAIN_WORLD_VERDICT_COPY') !== -1,
    'a marker moved, so the verdict assertions below would test nothing');
  // The card must actually call it, or the helper is dead code the suite passes.
  h.assert('FEAT-03 the self-test card renders the page check it computes',
    optionsJs.indexOf('const verdictRows = mainWorldVerdictRows(report);') !== -1 &&
    optionsJs.indexOf("host.appendChild(diagnosticRow('Page check'") !== -1 &&
    optionsJs.indexOf("diagnosticRow('Page check summary'") !== -1,
    'the verdict rows are built and never appended');

  /**
   * The smallest DOM the page-check renderer needs: nodes with a class list and
   * text, plus a document that records every element it creates.
   * @returns {object} The render API bound to that document, plus the elements.
   */
  function makePageCheckApi () {
    const created = [];
    function makeNode () {
      const node: any = {
        className: '',
        children: [],
        appendChild: function (child) { node.children.push(child); return child; }
      };
      Object.defineProperty(node, 'textContent', {
        get: function () {
          if (node.children.length) return node.children.map(function (c) { return c.textContent; }).join(' ');
          return node._text || '';
        },
        set: function (value) { node._text = value; }
      });
      created.push(node);
      return node;
    }
    const documentStub = { createElement: function () { return makeNode(); } };
    // The block is sliced on its own, so the two row builders it sits next to in
    // options.js are rebound here rather than sliced in.
    const diagnosticRowStub = function (label, value) {
      const row = makeNode();
      row.className = 'row';
      row.appendChild(rowTextNodeStub(label, value));
      return row;
    };
    const rowTextNodeStub = function (name, desc) {
      const text = makeNode();
      text.className = 'row-text';
      const strong = makeNode();
      strong.textContent = name;
      const span = makeNode();
      span.textContent = desc;
      text.appendChild(strong);
      text.appendChild(span);
      return text;
    };
    let api = null;
    try {
      api = new Function('document', 'diagnosticRow', selfTestCheckBlock
        + '\nreturn { mainWorldVerdictRows: mainWorldVerdictRows };')(documentStub, diagnosticRowStub);
    } catch (_) {
      api = { mainWorldVerdictRows: function () { return []; } };
    }
    api.text = function (report) {
      return api.mainWorldVerdictRows(report).map(function (row) { return row.textContent; });
    };
    api.lineFor = function (report, id) {
      const lines = api.text(report);
      return lines.filter(function (line) { return line.indexOf(id) !== -1; })[0] || '';
    };
    api.created = created;
    return api;
  }

  const pageCheck = makePageCheckApi();
  // The ids the MAIN world samples, with the label each one renders under - the
  // report keys on the id and the row names the surface.
  const sampledSurfaces = [
    ['canvas', 'Canvas'], ['webgl', 'WebGL'], ['screen', 'Screen'],
    ['timezone', 'Timezone'], ['useragent', 'User agent']
  ];
  const mismatchReport = {
    mainWorldOnly: ['webgpu', 'keyboard', 'viewport'],
    mainWorld: { canvas: 'match', webgl: 'mismatch', screen: 'unavailable', timezone: 'match', useragent: 'match' }
  };
  const mismatchLines = pageCheck.text(mismatchReport);
  const mismatchText = mismatchLines.join(' | ');
  h.assert('FEAT-03 every MAIN-sampled surface gets its own verdict line',
    sampledSurfaces.every(function (pair) {
      return mismatchLines.some(function (line) { return line.indexOf(pair[1]) !== -1; });
    }) &&
    mismatchLines.length === sampledSurfaces.length + 1,
    JSON.stringify(mismatchLines));
  // (b) a mismatch is a non-success: it says so in words, and none of the
  // success vocabulary ("matches the self-test", "equal", "unchanged", "passed")
  // appears anywhere on the line.
  const mismatchLine = pageCheck.lineFor(mismatchReport, 'WebGL');
  h.assert('FEAT-03 a mismatch is named and never reads as a success',
    /MISMATCH/.test(mismatchLine) &&
    mismatchLine.indexOf('matches the self-test') === -1 &&
    !/\b(equal|unchanged|passed|success|agreed|ok)\b/i.test(mismatchLine),
    mismatchLine);
  const unavailableLine = pageCheck.lineFor(mismatchReport, 'Screen');
  h.assert('FEAT-03 an unavailable verdict does not imply the surface agreed',
    /unavailable/.test(unavailableLine) &&
    /unchecked|did not answer/.test(unavailableLine) &&
    unavailableLine.indexOf('matches the self-test') === -1,
    unavailableLine);
  h.assert('FEAT-03 a match is sold as a match',
    /matches the self-test/.test(pageCheck.lineFor(mismatchReport, 'Canvas')),
    pageCheck.lineFor(mismatchReport, 'Canvas'));
  // (a) every id the report lists as MAIN-world only is mentioned somewhere.
  const droppedIds = mismatchReport.mainWorldOnly.filter(function (id) {
    return mismatchText.indexOf(id) === -1;
  });
  h.assert('FEAT-03 every MAIN-world-only id is rendered, not dropped',
    droppedIds.length === 0 && /Main-world only/.test(mismatchText),
    'missing from the card: ' + droppedIds.join(', ') + ' | ' + mismatchText);
  h.assert('FEAT-03 the page check is built with textContent, never markup',
    pageCheck.created.every(function (node) { return String(node.className).indexOf('inner' + 'HTML') === -1; }) &&
    selfTestCheckBlock.indexOf('inner' + 'HTML') === -1 &&
    pageCheck.created.every(function (node) { return typeof node.appendChild === 'function'; }),
    'a report value is injected as markup');
  // (c) an older payload (or a MAIN world that never answered) has no `mainWorld`
  // at all and must still render, including the MAIN-only list it does carry.
  const legacyLines = pageCheck.text({ mainWorldOnly: ['webgpu'] });
  h.assert('FEAT-03 a report with no mainWorld field still renders',
    legacyLines.length === 1 && legacyLines[0].indexOf('webgpu') !== -1 &&
    /Main-world only/.test(legacyLines[0]),
    JSON.stringify(legacyLines));
  const emptyLines = pageCheck.text({});
  h.assert('FEAT-03 an empty report renders no verdict rows instead of throwing',
    emptyLines.length === 0, JSON.stringify(emptyLines));
  h.assert('FEAT-03 the renderer never throws on a malformed report',
    (function () {
      try {
        pageCheck.mainWorldVerdictRows({ mainWorld: 'garbage', mainWorldOnly: 'nope' });
        pageCheck.mainWorldVerdictRows(null);
        return true;
      } catch (_e) { return false; }
    })(),
    'a corrupt report takes the pane down instead of naming itself');
  h.assert('FEAT-03 the page-check copy is sentence case with no trailing period',
    mismatchLines.every(function (line) {
      return /\S/.test(line) && !/\.$/.test(line.trim());
    }),
    JSON.stringify(mismatchLines));
}
