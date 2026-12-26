// Background service worker for ShapeShift
// Handles statistics tracking, aggregation, and automatic fingerprint rotation

// CORE-08: an async listener body used to reject unhandled. The rotation path
// rethrows by design (A2: a swallowed error made ROTATE_NOW answer success for a
// rotation that never happened), so a storage failure inside onInstalled,
// onStartup or the alarm surfaced as "Uncaught (in promise)" in the worker
// console and neither ss_diagnostics nor the toolbar badge moved. Every listener
// body runs through guardListener(), which logs the failure and records it on the
// same diagnostics channel the Diagnostics pane already renders. Registration
// itself stays synchronous at module top level (MV3 requirement).
//
// IMP-07: the body also started one microtask late
// IP-40: the third parameter and the `event.waitUntil()` branch are gone. Every
// call site passed the listener PAYLOAD, never the `Event` - `args[0]` is an
// InstallDetails on onInstalled, `undefined` on onStartup (which declares no
// argument) and an Alarm on alarms.onAlarm - so `typeof event.waitUntil` was
// never 'function' and the branch could not run. MV3 offers no waitUntil on
// these events at all: the task starts in the listener's own tick, so the first
// chrome.* call is issued before the listener returns, and the pending call is
// what keeps the worker alive. The events that can hold a worker open are the
// message channel that answers `return true` (IP-46); tabs.onRemoved and
// tabs.onActivated keep the old contract - report the failure, return nothing.
function guardListener (where: string, task: () => unknown): any {
  const report = function (error) {
    console.error('[ShapeShift] ' + where + ' failed:', error);
    reportWorkerError(where, error).catch(function () { /* the reporter itself failed */ });
  };
  let pending;
  try {
    pending = task();
  } catch (error) {
    // A task that throws before its first await never reaches a `.catch`.
    report(error);
    return undefined;
  }
  // `guarded` never rejects: the failure is reported once, here, and the promise
  // settles normally instead of surfacing as an uncaught rejection in a console
  // nobody has open.
  Promise.resolve(pending).catch(report);
  return undefined;
}

// One serialised promise chain, as a factory. Four paths in this file need the
// same thing - tasks run in the order they arrive, and a task that rejects does
// not poison the chain for the next one - and each had grown its own copy of the
// same three lines (diagnostics, statistics, site settings, rotation). The copies
// were identical apart from the queue's name, so the pattern lives here once and
// every queue is a one-line declaration over it.
function makeSerialQueue () {
  // The chain and the task are `any` on purpose: a queue that returns a value
  // (the salt generation) must hand that value back unchanged, and the file is
  // compiled with `strict: false`.
  let chain: Promise<any> = Promise.resolve();
  // The task's own type is the queue's type: a queue that returns a generation
  // number must stay `Promise<number>` to its caller.
  return function (task: () => any): Promise<any> {
    const run = chain.then(task, task);
    // Keep the chain alive after a failure without unhandled rejections: the
    // rejection stays visible to whoever holds `run`, and the next task still
    // runs.
    chain = run.catch(function () { /* keep the chain alive */ });
    return run;
  };
}

// IMP-63: the message a failed branch answers with. Ten branches carried their
// own `function (error) { return error.message; }`, which is `undefined` for a
// handler that threw a string - the reply then arrived as
// `{ success: false, error: undefined }`, JSON dropped the field and the UI's
// failure toast rendered empty, so a branch that had failed looked like one that
// had answered nothing. One expression, shared by every branch.
function errorText (error) {
  return error && error.message ? error.message : String(error);
}

/**
 * Answer one asynchronous branch of the message router. Every branch that does
 * real work repeated the same three lines - `then` the success payload into
 * `sendResponse`, `catch` the rejection into `{ success: false, error }` - and
 * the copies had already drifted on the error text (IMP-63). `ok` builds the
 * success payload from the resolved value and the rejection goes through
 * errorText(), so each call site states only what is specific to it.
 * @param {Promise<any>} promise - The branch's work.
 * @param {Function} sendResponse - The channel's reply function.
 * @param {string|null} label - Console prefix for a failure, or null for a
 *   branch that has never logged one (SS_INJECT_MAIN answers with the
 *   injector's own result).
 * @param {Function} ok - Builds the success payload from the resolved value.
 * @returns {undefined} The caller keeps its own `return true`.
 */
const RESPOND_TIMEOUT_MS = 5000;
// BUG-05: a global rotation can legitimately outlive the shared 5 s reply timer
// (an opted-in browsingData wipe plus a serial tab reload). Timing it out made
// the popup and Options treat a healthy worker as a dead channel and run their
// own fallback rotation, which removed the salt the worker had just minted. The
// rotation branch gets a budget that fits the work it was asked to do; every
// other branch keeps the short timeout that makes a genuinely hung handler
// visible.
const ROTATE_RESPOND_TIMEOUT_MS = 5 * 60 * 1000;

// FEAT-03: stable ids for the two notifications the worker raises. Clicking
// either one opens the Options page and clears it (see the onClicked listener
// below the command handler).
const ROTATION_NOTIFICATION_ID = 'ss-rotation';
const PROTECTION_NOTIFICATION_ID = 'ss-protection';

function respond (promise, sendResponse, label, ok, timeoutMs?) {
  // IP-48: a promise that never settles used to leave the caller awaiting
  // forever - the popup's control stayed disabled and the only symptom was a
  // spinner nobody could dismiss. The reply is raced against a timer, so the
  // worst case is a bounded wait and a machine-readable `worker-timeout` the UI
  // can name. `settled` makes the first answer the only one: a late resolution
  // can no longer double-answer a channel that already timed out.
  const budget = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
    ? timeoutMs
    : RESPOND_TIMEOUT_MS;
  let settled = false;
  let timer: any = null;
  if (budget > 0) {
    timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      sendResponse({ success: false, error: 'worker timeout', code: 'worker-timeout' });
    }, budget);
  }
  promise.then(function (value) {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    sendResponse(ok(value));
  }).catch(function (error) {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    if (label) console.error(label, error);
    sendResponse({ success: false, error: errorText(error) });
  });
}

// P-4: chrome.storage.session used to be opened to untrusted contexts here.
// CORE-04 needed that because core/config.js wrote the page half of the
// diagnostics record (invalidConfigKeys, corruptPauseUntil) straight from a
// content script, and session is TRUSTED_CONTEXTS-only by default. That consumer
// is gone - config.js now sends SS_DIAGNOSTIC and this worker does the write -
// so the widening protects nothing and only hands every content-script context
// a direct line to ss_tab_gen_*, ss_salt_generation, ss_inject_* and
// ss_diagnostics, past the queues that GAP-16 and CORE-10 centralised exactly
// to keep writes off that path. storage.session is closed again: the worker and
// the extension pages are the only remaining users, and both are already
// trusted. Re-open it only with a consumer that genuinely needs it.

// Initialize on install or startup
//
// IP-40: the listeners no longer take a rest parameter. It existed to reach the
// payload (`args[0]`) for a `waitUntil` that these MV3 events do not provide, so
// the rest parameter was read by nothing.
chrome.runtime.onInstalled.addListener(() => guardListener('onInstalled', async () => {
  await initializeStorage();
  await sweepExpiredPauses();
  await sweepOrphanInjectStamps();
  await checkAndRotateFingerprint();
  await setupRotationAlarm();
  await setupSaltGuardAlarm();
}));

chrome.runtime.onStartup.addListener(() => guardListener('onStartup', async () => {
  // Re-assert the storage contract on every browser start: a cleared profile,
  // a partial sync, or a manual wipe must not leave the UI with undefined keys.
  await initializeStorage();
  await sweepExpiredPauses();
  // R3-16: markers are per document and the session area has no TTL, so a
  // previous worker lifetime's `ss_inject_*` keys are unreachable by the
  // in-memory prune below and would otherwise live until the browser session
  // ends.
  await sweepOrphanInjectStamps();
  await checkRotateOnStartup();
  await setupRotationAlarm();
  await setupSaltGuardAlarm();
}));

// Initialize statistics storage
//
// CORE-09: this used to read and write ss_stats outside statsQueue, so a boot
// that ran while an UPDATE_STATS was in flight could observe "no ss_stats yet"
// and overwrite the counters that update had just written (or vice versa). It
// runs inside the same queue as every other statistics write now, so the seed
// only ever happens against a settled value.
async function initializeStorage() {
  return enqueueStats(initializeStorageInner);
}

// The zeroed counter record `ss_stats` starts from: written on first run and
// again by every "Reset statistics". Both paths need the same key set, so the
// literal lives here once instead of being copied into each of them.
function emptyStats() {
  return {
    sitesProtectedArray: [],
    sitesProtected: 0,
    totalCanvasReads: 0,
    totalWebGLCalls: 0,
    totalAudioCalls: 0,
    totalNavigatorReads: 0,
    totalWebRTCCalls: 0,
    totalScreenReads: 0,
    totalFontReads: 0,
    totalTimezoneReads: 0,
    totalSensorReads: 0,
    totalMediaCodecReads: 0,
    totalDrmReads: 0,
    totalGeolocationReads: 0,
    totalTouchReads: 0,
    lastReset: new Date().toISOString()
  };
}

async function initializeStorageInner() {
  const result = await chrome.storage.local.get([
    'ss_stats', 'ss_rotation_info', 'ss_rotation_history'
  ]);

  // The rotation log (`ss_rotation_history`) is retired: this extension runs with
  // high privileges, so it keeps the least it can and a per-rotation timeline is
  // not needed to debug anything `ss_diagnostics` does not already carry. A
  // profile that still holds the old array drops it here, once, instead of
  // leaving a log behind that nothing reads or clears.
  //
  // IMP-89: the removal used to be issued on EVERY startup although the comment
  // promised "once" - a profile that had already dropped the key paid a storage
  // round trip for a key it did not have, and the failed removal was swallowed
  // by a catch that read as "the normal case". The key is read with the rest and
  // removed only when it is actually still there.
  if (Object.prototype.hasOwnProperty.call(result, 'ss_rotation_history')) {
    try {
      await chrome.storage.local.remove('ss_rotation_history');
    } catch (_) {
      // A profile without the key is the normal case; nothing to report.
    }
  }

  if (!result.ss_stats) {
    await chrome.storage.local.set({
      ss_stats: emptyStats()
    });
  }

  const storedRotationInfo = result.ss_rotation_info;
  if (storedRotationInfo === undefined || storedRotationInfo === null) {
    await chrome.storage.local.set({
      ss_rotation_info: {
        lastRotation: new Date().toISOString(),
        rotationCount: 0
      }
    });
  } else if (!isPlainObject(storedRotationInfo)) {
    // BUG-06: `ss_rotation_info` is a record, but a hand-edited or partially
    // restored profile can hold a string or an array there. Every rotation used
    // to `Object.assign({}, value)` it straight into index keys ("0", "1", ...)
    // and write that shape back, so the corruption became permanent. Replace it
    // with a clean record and record the first corrupt read for Diagnostics.
    reportCorruptRotationInfo(storedRotationInfo);
    await chrome.storage.local.set({
      ss_rotation_info: {
        lastRotation: new Date().toISOString(),
        rotationCount: 0
      }
    });
  }
}

// Listen for statistics updates from content scripts
//
// CORE-08: the body is wrapped so a synchronous throw in one branch can never
// escape as an unhandled rejection and leave the caller's sendResponse pending
// forever (the UI then hangs on a promise that never settles).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  try {
    return handleMessage(message, sender, sendResponse);
  } catch (error) {
    console.error('[ShapeShift] message handler threw:', error);
    reportWorkerError('onMessage', error).catch(function () { /* reporter failed */ });
    try { sendResponse({ success: false, error: errorText(error) }); } catch (_) { /* channel already closed */ }
    return false;
  }
});

// IMP-47: write the pending counter window before the worker is evicted. MV3
// does not guarantee onSuspend fires (a crash or a hard eviction skips it),
// which is exactly why the window is 5 s and not the content script's 15 s
// cadence - what a missed suspend costs is bounded by one window.
const runtimeApi: any = chrome.runtime;
if (runtimeApi && typeof runtimeApi.onSuspend === 'function') {
  runtimeApi.onSuspend.addListener(function () {
    flushStatistics().catch(function () { /* reported by applyStatistics */ });
  });
}

// IMP-08: sender authorization for the message router.
//
// `handleMessage` used to run every branch for every caller, so any extension
// context could ROTATE_NOW, ROTATE_ORIGIN for an origin it is not on,
// SS_UPDATE_SITE_SETTING { origin: 'https://bank.example', patch:
// { enabled: false } } or RESET_STATS. The ISOLATED bridge is type-gated today,
// so this is defence in depth - but the manifest was the only thing standing
// between a page and those branches, and that is one edit away from nothing.
//
// The model, per message:
//   * `sender.id`, when the context reports one, must be this extension. A
//     message from another extension is refused before any branch runs.
//   * an ORIGIN-SCOPED request (SS_UPDATE_SITE_SETTING, ROTATE_ORIGIN) from a tab
//     must name the origin of that tab - `normalizeOrigin(sender.tab.url)`,
//     http/https only - so a frame can never reach another site's entry. A
//     content script may still rotate or configure its OWN origin: that is the
//     documented origin-scoped rule, and refusing even that would leave the rule
//     with no caller it exists for.
//   * a GLOBAL request (ROTATE_NOW, RESET_STATS, UPDATE_ROTATION_CONFIG) is
//     refused for a tab sender: those are control-room actions, and the popup and
//     the Options page have no `sender.tab` and keep working.
//   * everything else (reads, statistics, hook reports, the salt handshake, the
//     injector request) stays available to every context of this extension.
//
// A refusal answers `{ success: false, error, code }` and writes nothing. The
// error text is a constant here: a value the sender chose is never echoed into a
// response or a console line.
const AUTH_ERROR = 'not authorized';

function isTabSender (sender) {
  return !!sender && !!sender.tab;
}

// The URL a sender describes, most specific first. `sender.url` is the frame's
// own document; `sender.tab.url` is the tab's top document, which is all a
// file:// or opaque-origin frame reports.
function senderUrl (sender) {
  if (!sender) return '';
  if (typeof sender.url === 'string' && sender.url) return sender.url;
  if (sender.tab && typeof sender.tab.url === 'string') return sender.tab.url;
  return '';
}

// BUG-20: an extension page is identified POSITIVELY. This predicate used to be
// "a tab without an http(s) origin", i.e. `senderOrigin(sender) === ''`, and that
// is every scheme normalizeOrigin() refuses as well: a content script running on
// a `file://` document (which "Allow access to file URLs" makes possible) has a
// tab, no http(s) origin, and therefore satisfied `isWebTabSender() === false` -
// so it was granted the extension-page exemption and could rotate the profile,
// reset the counters and write another origin's site settings, which is exactly
// what the IMP-08 gates exist to prevent. Any scheme that is not this extension's
// own chrome-extension:// URL is now treated as a tab.
//
// The id is read live, so the popup and the Options page are matched even when
// they are called from a context whose `chrome.runtime.id` differs from the one
// the test harness seeded. A chrome-extension:// URL that is NOT this
// extension's id stays a foreign context and is refused below.
const EXTENSION_PAGE_SCHEME = 'chrome-extension://';
function isExtensionPageSender (sender) {
  const url = senderUrl(sender);
  if (!url) return !isTabSender(sender);
  if (url.indexOf(EXTENSION_PAGE_SCHEME) !== 0) return false;
  const id = chrome.runtime && typeof chrome.runtime.id === 'string' ? chrome.runtime.id : '';
  return id === '' || url.indexOf(EXTENSION_PAGE_SCHEME + id + '/') === 0;
}

// IMP-08: a non-extension sender that carries a `tab` is a content script - on
// http(s) or on any other scheme the manifest reaches - for the rules that are
// control-room-only.
function isWebTabSender (sender) {
  return isTabSender(sender) && !isExtensionPageSender(sender);
}

// The http(s) origin of the message's own frame, falling back to its tab. The
// frame URL wins when both are present - a subframe on another origin is that
// origin's content script - and either can be '' (an extension page with no tab,
// a file:// document, an opaque origin).
function senderOrigin (sender) {
  if (!isTabSender(sender)) return '';
  return normalizeOrigin(sender.url) || normalizeOrigin(sender.tab.url);
}

function isSenderThisExtension (sender) {
  // No `id` at all is a harness or a context that predates the field, not a
  // foreign extension: the check is "when present", as IMP-08 states.
  if (!sender || sender.id === undefined || sender.id === null) return true;
  return sender.id === chrome.runtime.id;
}

// Answer a refusal and close the channel. Always `false`: nothing is queued, so
// there is no async reply to wait for.
function refuseMessage (sendResponse, code) {
  sendResponse({ success: false, error: AUTH_ERROR, code: code });
  return false;
}

function handleMessage (message, sender, sendResponse) {
  if (!message || typeof message.type !== 'string') return false;
  if (!isSenderThisExtension(sender)) {
    return refuseMessage(sendResponse, 'unauthorized-sender');
  }

  if (message.type === 'UPDATE_STATS') {
    respond(updateStatistics(message.data, sender.tab?.url, sender.url), sendResponse,
      'Failed to update statistics:', function () { return { success: true }; });
    return true; // Keep channel open for async response
  }

  if (message.type === 'GET_STATS') {
    respond(getStatistics(), sendResponse, 'Failed to get statistics:',
      function (stats) { return { success: true, stats }; });
    return true;
  }

  if (message.type === 'RESET_STATS') {
    // IMP-08: global and destructive, so extension pages only - a tab that
    // could reset the counters would also be able to erase the record of what
    // it had read.
    if (isWebTabSender(sender)) {
      return refuseMessage(sendResponse, 'extension-page-only');
    }
    respond(resetStatistics(), sendResponse, 'Failed to reset statistics:',
      function () { return { success: true }; });
    return true;
  }

  if (message.type === 'HOOK_STATUS') {
    // PROP-10: a report that arrives through the page-writable window bridge
    // marks itself (`protocol: 1`, set by content/stats_tracker.js). The
    // ISOLATED install report from content_main.js carries no protocol and is
    // the only report that may describe what was installed or clear a failure.
    if (sender && sender.tab && message.pageDerived !== true && message.protocol !== 1) {
      recordTabHealth(sender.tab.id, {
        origin: normalizeOrigin(sender.tab.url) || null,
        status: diagnosticCount(message.failed) > 0 ? 'failed' : 'protected',
        failed: diagnosticCount(message.failed),
        total: diagnosticCount(message.total),
        failedSurfaces: sanitizeSurfaceLabels(message.failedSurfaces)
      });
    }
    respond(reportHookStatus(message.failed, message.total, message.origin, message.top, message.surfaces, message.failedSurfaces, message.pageDerived === true || message.protocol === 1), sendResponse,
      'Failed to record hook status:',
      function (diagnostics) { return diagnosticsReply(diagnostics); });
    return true;
  }

  // GAP-16: core/config.js runs in every frame, and its two page-side reports
  // (dropped config keys, a corrupt pause) used to read-modify-write the
  // diagnostics key themselves - outside the queue that exists to stop exactly
  // that. They now arrive here as a patch, so this worker stays the only writer
  // and the merge happens under its critical section.
  if (message.type === 'SS_DIAGNOSTIC') {
    // IMP-12: the text fields in this patch are rendered verbatim by the
    // Diagnostics pane, so a tab's copy is reduced to a fixed vocabulary or a
    // hex digest before the merge. An extension page (and the worker's own
    // corrupt-map report, which has no sender at all) is trusted as before.
    respond(reportPageDiagnostics(message.patch, isTabSender(sender)), sendResponse,
      'Failed to record a page diagnostic:',
      function (diagnostics) { return diagnosticsReply(diagnostics); });
    return true;
  }

  if (message.type === 'GET_DIAGNOSTICS') {
    // IMPROVEMENTS-L4: this branch used to answer through `diagnosticsReply()`
    // as well, which made the flag decorative on the read path: the record has
    // just been read out of storage.session, and the non-enumerable marker that
    // records a failed WRITE cannot survive the structured clone into the reply
    // - so this branch could only ever answer `success: true`. A read that
    // returns a record IS the answer; a read that fails throws and lands in the
    // `respond` error path below.
    respond(getDiagnostics(), sendResponse, 'Failed to read diagnostics:',
      function (diagnostics) { return { success: true, diagnostics: diagnostics }; });
    return true;
  }

  if (message.type === 'GET_TAB_HEALTH') {
    if (isWebTabSender(sender)) return refuseMessage(sendResponse, 'extension-page-only');
    respond(readTabHealth(), sendResponse, 'Failed to read tab health:',
      function (tabs) { return { success: true, tabs: tabs }; });
    return true;
  }

  // IMPROVEMENTS-L3: the Options pane's "Clear diagnostics" used to remove the
  // key straight out of storage.session, which made a second writer of a key the
  // contract assigns to this worker alone (AGENTS.md section 6) and raced an
  // in-flight merge. It is a message now, handled inside the same queue every
  // other mutation runs through.
  if (message.type === 'CLEAR_DIAGNOSTICS') {
    // Global and destructive, like RESET_STATS: extension pages only.
    if (isWebTabSender(sender)) {
      return refuseMessage(sendResponse, 'extension-page-only');
    }
    respond(enqueueDiagnostics(async function () {
      await chrome.storage.session.remove([DIAGNOSTICS_KEY]);
      return emptyDiagnostics();
    }), sendResponse, 'Failed to clear diagnostics:',
    function (diagnostics) { return diagnosticsReply(diagnostics); });
    return true;
  }

  // IMP-18: content/bootstrap.js failed to build an environment (unresolved salt
  // scope, missing crypto, unreadable config). Before this message the failure
  // was indistinguishable from a user pause: bootstrap returned null, the
  // content script returned silently, and the popup still said "protected".
  // Record it so Diagnostics and the popup reflect the page's real state.
  if (message.type === 'SS_BOOTSTRAP_FAILED') {
    // IMP-12/BUG-25: `reason` is tab-supplied text that Diagnostics renders, so
    // it gets the same two-profile reduction as every other page field: a
    // content script's label is clamped, and an extension page's is kept as it
    // always was.
    if (sender && sender.tab) {
      recordTabHealth(sender.tab.id, {
        origin: normalizeOrigin(reportedOrigin(message.origin, sender)) || null,
        status: 'failed',
        failed: 1,
        total: 0,
        reason: boundedBootstrapReason(message.reason)
      });
    }
    respond(reportBootstrapFailure(message.reason, reportedOrigin(message.origin, sender), isTabSender(sender)), sendResponse,
      'Failed to record bootstrap failure:',
      function (diagnostics) { return diagnosticsReply(diagnostics); });
    return true;
  }

  // BUG-11: the bootstrap reports the salt generation it actually derived under.
  // Stamping from that value (instead of sampling storage at `complete`) is what
  // makes a rotation that lands mid-load detectable - the tab keeps the
  // pre-rotation identity and the bfcache guard has to reload it. Bootstrap
  // sends this fire-and-forget, so answer nothing and close the channel.
  //
  // CORE-07: the manifest runs the content script in every frame (all_frames),
  // so a subframe reported too. A subframe that finished loading AFTER a
  // rotation stamped the tab at the new generation, which un-staled the stale
  // main document and meant the guard never reloaded it. Only the top frame
  // describes the tab's own document; `frameId` is 0 for it and absent when the
  // sender predates this message (a real extension page, not a web frame).
  if (message.type === 'SS_TAB_READY') {
    const fromTopFrame = !sender || typeof sender.frameId !== 'number' || sender.frameId === 0;
    // BUG-24: a subframe report used to return without ever calling
    // sendResponse, so the channel was closed with zero answers - which the
    // "every message type answers its channel exactly once" rule forbids, and
    // which surfaces to a caller that awaits the reply as `port closed`. The
    // subframe still does not stamp (only the top frame describes the tab's own
    // document), so it answers "received, nothing stamped" and closes.
    if (!fromTopFrame) {
      sendResponse({ success: true, stamped: false });
      return false;
    }
    // IP-46: the stamp write is tied to the channel lifetime now. The branch
    // used to answer `false` immediately, which tells MV3 no reply is coming and
    // frees the worker to be evicted while handleTabReady()'s `session.set` was
    // still queued - isTabStale() answers false for an unstamped tab, so the
    // document kept its pre-rotation identity for good. respond() holds the
    // channel open until the write settles, and the ack is the proof it landed.
    respond(
      handleTabReady(sender && sender.tab ? sender.tab.id : undefined, message.generation),
      sendResponse,
      '[ShapeShift] SS_TAB_READY failed:',
      function () { return { success: true, stamped: true }; }
    );
    return true;
  }

  // B01: authenticated MAIN-world config delivery. The sender is an extension
  // content script in the target frame; the page can observe window messages
  // and transferred ports but cannot observe executeScript arguments.
  if (message.type === 'SS_DELIVER_MAIN_CONFIG') {
    respond(deliverMainConfig(sender, message.payload, message.proof), sendResponse,
      '[ShapeShift] SS_DELIVER_MAIN_CONFIG failed:',
      function (result) { return result; });
    return true;
  }

  // BUG-16: Chromium never injects a `world: "MAIN"` content script into a
  // frame whose document has an opaque origin, so an `about:blank`/`srcdoc`
  // iframe kept the real device. The ISOLATED bootstrap in those frames (which
  // does run) asks for the injector here, and `chrome.scripting` can reach them
  // where declarative injection cannot. Both files are passed in manifest order:
  // the injector calls `globalThis.ssBuildWorkerShim`, which worker_shim.js
  // defines. Scoped to the sender's own frame so a page cannot ask for a patch
  // of anything but itself, and ignored when the sender is gone.
  if (message.type === 'SS_INJECT_MAIN') {
    // No log label: this branch has always answered with the injector's own
    // result and never written to the console.
    respond(injectMainWorld(sender), sendResponse, null,
      function (result) { return result; });
    return true;
  }

  // CORE-14b: the install-wide salt has ONE writer. A content script that does
  // not find `ss_salt` asks here instead of generating its own, so the first
  // load of a fresh install cannot end up with two frames deriving from two
  // different roots.
  //
  // IMP-65: this used to take a slot in the ROTATION queue, so every frame that
  // asked for the salt stood behind whatever rotation was running - and a
  // rotation reloads tabs, which makes every waiting frame ask again. The read
  // is single-flight instead (one promise per worker lifetime, shared by every
  // caller); the CREATE still runs inside the rotation queue, which is the only
  // critical section that removes salt keys.
  if (message.type === 'SS_GET_SALT') {
    getInstallSalt().then((result) => {
      sendResponse(result);
    }).catch((error) => {
      sendResponse({ success: false, error: errorText(error), code: 'salt-unavailable' });
    });
    return true;
  }

  if (message.type === 'GET_ROTATION_STATUS') {
    respond(getRotationStatus(), sendResponse, 'Failed to get rotation status:',
      function (status) { return { success: true, status }; });
    return true;
  }
  if (message.type === 'RELOAD_STALE_TABS') {
    if (isWebTabSender(sender)) return refuseMessage(sendResponse, 'extension-page-only');
    respond(reloadStaleTabs(), sendResponse, 'Failed to reload stale tabs:',
      function (reloaded) { return { success: true, reloaded: reloaded }; });
    return true;
  }

  if (message.type === 'ROTATE_NOW') {
    // IMP-08: a global rotation replaces every identity at once, so it is an
    // extension-page action. A tab that could trigger it would also be able to
    // reload every other tab the user has open.
    if (isWebTabSender(sender)) {
      return refuseMessage(sendResponse, 'extension-page-only');
    }
    respond(rotateFingerprintNow(), sendResponse, 'Failed to rotate fingerprint:',
      function () { return { success: true }; }, ROTATE_RESPOND_TIMEOUT_MS);
    return true;
  }

  if (message.type === 'UPDATE_ROTATION_CONFIG') {
    // IMP-08: global for the same reason - it re-arms the alarms that drive
    // every schedule in the profile, so it is not a tab's call.
    if (isWebTabSender(sender)) {
      return refuseMessage(sendResponse, 'extension-page-only');
    }
    respond(Promise.all([setupRotationAlarm(), setupSaltGuardAlarm()]), sendResponse,
      'Failed to update rotation config:',
      function () { return { success: true }; });
    return true;
  }

  // CORE-02: the ONE write path for ss_site_settings.
  //
  // The popup, the Options page and this worker each read the whole map, mutated
  // one origin and wrote the whole map back. A save based on a snapshot taken
  // before the await (the popup's pause) silently reverted a concurrent save
  // (a persona or rotationHours edit from Options) because the last writer's
  // snapshot knew nothing about it. Every writer now sends the *change* instead
  // of a snapshot and this handler merges it, origin by origin, inside one
  // serialised read-modify-write.
  //
  // Contract (documented in the report for the UI workstream):
  //   request  { type: 'SS_UPDATE_SITE_SETTING', origin, patch?, unset?, clear? }
  //            or { type: 'SS_UPDATE_SITE_SETTING', updates: { [origin]: {...} } }
  //   response { success: true, entry, applied, dropped }
  //            { success: false, error, code }
  if (message.type === 'SS_UPDATE_SITE_SETTING') {
    // IMP-08: origin-scoped. A tab may only write the origin it is on, so its
    // batch may name exactly one origin and that origin has to be the tab's own -
    // `updates` can name any number of origins, which is the whole point of the
    // form and the reason a tab cannot use it to reach another site.
    //
    // BUG-20: the gate is "a tab that is not this extension's own page", not
    // "a tab with a web origin". A `file://` content script has no http(s)
    // origin, which used to make it an extension page for this rule and let it
    // write any origin's entry; it is scoped here like every other tab, and its
    // own (unresolvable) origin can therefore match no target.
    if (isWebTabSender(sender)) {
      const tabOrigin = senderOrigin(sender);
      const targets = isPlainObject(message.updates)
        ? Object.keys(message.updates).map(function (origin) { return normalizeOrigin(origin); })
        : [normalizeOrigin(message.origin)];
      if (targets.length !== 1 || !tabOrigin || targets[0] !== tabOrigin) {
        return refuseMessage(sendResponse, 'origin-mismatch');
      }
    }
    handleSiteSettingUpdate(message).then((result) => {
      sendResponse(result);
    }).catch((error) => {
      console.error('Failed to update site settings:', error);
      sendResponse({ success: false, error: errorText(error), code: 'write-failed' });
    });
    return true;
  }

  // P2 IMP-4: per-origin identity rotation - remove only the salt for the
  // specific origin so the page-visible fingerprint changes on the next load
  // while every other site keeps its existing identity.
  if (message.type === 'ROTATE_ORIGIN') {
    const parsedOrigin = normalizeOrigin(message.origin);
    if (!parsedOrigin) {
      sendResponse({ success: false, error: 'invalid origin', code: 'invalid-origin' });
      return true;
    }
    // IMP-08: origin-scoped - a tab may rotate the origin it is on and no other.
    // Rotating one's own origin is the documented case (the per-site control in
    // the popup is the usual caller, but a frame asking for itself is the same
    // request about the same origin); reaching across to another site is not.
    // BUG-20: every non-extension tab is scoped here, whatever its scheme - a
    // `file://` frame resolves no http(s) origin and therefore matches no target.
    if (isWebTabSender(sender)) {
      const rotationTabOrigin = senderOrigin(sender);
      if (!rotationTabOrigin || rotationTabOrigin !== parsedOrigin) {
        return refuseMessage(sendResponse, 'origin-mismatch');
      }
    }
    rotateOriginSalt(parsedOrigin).then(async () => {
      // Record the rotation time on the site settings entry so the next
      // scheduled per-origin check measures from now, not from a stale
      // timestamp (P0-2). This goes through the same serialised merge as every
      // other site-settings write (CORE-02), so it cannot revert a concurrent
      // popup/Options edit.
      let entry: any = null;
      try {
        entry = await mutateSiteSetting(parsedOrigin, function (current) {
          // SHAPE-20: this used to insert `{ lastRotation }` for an origin with
          // no entry, so rotating an undisturbed site added a full row reading
          // "Protection on" to Options -> Sites and blurred the map's meaning as
          // pause/override state (AGENTS.md section 6). `null` means "no change".
          return current ? Object.assign({}, current, { lastRotation: new Date().toISOString() }) : null;
        });
      } catch (e) {
        console.error('Failed to record origin rotation time:', e);
      }
      // BUG-02: a manual per-origin rotation re-anchors that origin's schedule,
      // so re-arm when the entry still carries rotationHours. An entry without a
      // schedule changes no alarm.
      if (entry && entry.rotationHours != null) await rearmRotationAlarm('origin rotation');
      sendResponse({ success: true, origin: parsedOrigin, entry });
    }).catch(error => {
      console.error('Failed to rotate origin salt:', error);
      // CORE-06: pass the machine-readable reason through so the UI can say
      // "use Generate new identity" instead of "rotation failed".
      sendResponse({
        success: false,
        error: errorText(error),
        code: (error && error.code) || 'rotation-failed'
      });
    });
    return true;
  }

  // IP-47: an unknown type used to close the channel with no answer at all, so
  // the sender saw `chrome.runtime.lastError: "The message port closed before a
  // response was received."` - which popup.ts treats as a DEAD WORKER and
  // answers with the page-local whole-map write that AGENTS.md §6 allows only as
  // the last resort. A name mismatch therefore looked like an evicted worker.
  // Answer the channel instead: the caller can tell "not implemented" from "not
  // there".
  sendResponse({ success: false, error: 'unknown message type', code: 'unknown-type' });
  return false;
}

// Keyboard shortcuts (Feature 5.8): toggle protection or generate a new
// identity from the keyboard. Declared in manifest.json -> commands.
chrome.commands.onCommand.addListener((command) => {
  guardListener('onCommand', async () => {
    if (command === 'generate-identity') {
      try {
        await rotateFingerprintNow();
      } catch (e) {
        console.error('[ShapeShift Commands] rotate failed:', e);
      }
      return;
    }

    if (command === 'toggle-protection') {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tab = tabs[0];
        if (!tab || !tab.url) return;
        // R3-15: `new URL('chrome://extensions/').origin` and
        // `new URL('file:///C:/notes.txt').origin` are both the string `"null"`,
        // and this path used to write it into `ss_site_settings` as a site named
        // `null` reading "Protection paused". Every other write path runs the
        // value through `normalizeOrigin`, so the shortcut does too - and a page
        // there is nothing to protect, so it simply returns.
        const origin = normalizeOrigin(tab.url);
        if (!origin) return;

        // CORE-02: the toggle is a merge inside the site-settings queue, so it
        // cannot revert a popup/Options save that lands at the same moment.
        const entry = await mutateSiteSetting(origin, function (current) {
          // PROP-12: `current.enabled !== false` ignored `pausedUntil`, so a
          // pause whose deadline had lapsed was still read as "paused" and the
          // shortcut RESUMED a site the user had asked to pause. The single
          // definition of the question ("is this origin protected?") is
          // ssOriginEnabled in core/config.js; the worker cannot load that file,
          // so originEnabled() below mirrors it and both the decision and the
          // notification now read the same answer.
          const currentlyEnabled = originEnabled(current);
          const nextEnabled = !currentlyEnabled;
          // A4: this used to replace the whole entry (`store[origin] =
          // {enabled:false, reason}`), so toggling protection with the keyboard
          // silently dropped that origin's persona, rotationHours,
          // noiseOverrides and lastRotation. Mutate only the pause fields.
          if (nextEnabled) {
            if (!current) return null;
            const resumed = Object.assign({}, current, { enabled: true });
            delete resumed.pausedUntil;
            delete resumed.reason;
            // Absence of an entry means "protection on"; keep it that way unless
            // a per-origin override still needs the entry to exist.
            const remaining = Object.keys(resumed).filter(function (k) { return k !== 'enabled'; });
            return remaining.length === 0 ? null : resumed;
          }
          const paused = Object.assign({}, current || {}, {
            enabled: false,
            reason: 'Toggled off via shortcut'
          });
          delete paused.pausedUntil;
          return paused;
        });
        // IMP-61: the notification reads the entry that SURVIVED the merge
        // (mutateSiteSetting returns it) instead of re-reading the whole map
        // afterwards. The re-read was a second storage round trip whose answer
        // could differ from what the merge had just written - a concurrent
        // popup save landing in between made the worker tell the user the
        // opposite of what it had done. Same predicate (originEnabled), one
        // read.
        const nowEnabled = originEnabled(entry);

        // BUG-02: pausing or resuming an origin that carries a rotationHours
        // override changes which schedules are eligible, so the one-shot alarm
        // has to be re-armed from the same worker-owned path as every other
        // eligibility change. An entry without rotationHours leaves the alarm
        // exactly as it was, which also keeps the toggle to one map read.
        if (entry && entry.rotationHours != null) await rearmRotationAlarm('shortcut toggle');

        try {
          if (!chrome.notifications || typeof chrome.notifications.create !== 'function') {
            throw new Error('notifications permission not granted');
          }
          await chrome.notifications.create(PROTECTION_NOTIFICATION_ID, {
            type: 'basic',
            iconUrl: 'images/icon48.png',
            title: 'ShapeShift',
            message: nowEnabled ? 'Protection resumed for this site' : 'Protection paused for this site',
            priority: 0
          });
        } catch (_) { /* notifications are best-effort */ }

        if (typeof tab.id === 'number') {
          // IMP-62: the reload is awaited and its rejection absorbed. A bare
          // call left a rejected promise unhandled when the tab had already
          // navigated away, which the worker cannot report anywhere.
          try { await chrome.tabs.reload(tab.id); } catch (_) { /* tab gone */ }
        }
      } catch (e) {
        console.error('[ShapeShift Commands] toggle failed:', e);
      }
    }
  });
});

// FEAT-03: rotation and shortcut notifications are fire-and-forget unless a
// click opens something. Both are created with the stable ids above; clicking
// either one clears it and opens the Options page. An unknown id (a stale
// notification from another build) is ignored.
if (chrome.notifications && chrome.notifications.onClicked &&
    typeof chrome.notifications.onClicked.addListener === 'function') {
  chrome.notifications.onClicked.addListener(function (notificationId) {
    if (notificationId !== ROTATION_NOTIFICATION_ID && notificationId !== PROTECTION_NOTIFICATION_ID) return;
    guardListener('notifications.onClicked', async function () {
      try {
        if (typeof chrome.notifications.clear === 'function') await chrome.notifications.clear(notificationId);
      } catch (_) {
        // Clearing is best-effort; opening Options is the user-visible action.
      }
      await chrome.runtime.openOptionsPage();
    });
  });
}

// PROP-12: the worker is a standalone file - it cannot import core/config.js,
// which only ever runs in a page context - so it carries a local copy of
// `ssOriginEnabled`. The rules are the same ones AGENTS.md section 6 states:
// absence of an entry means protected, a pause is explicit (`enabled: false`),
// and a pause whose `pausedUntil` has lapsed counts as resumed. A garbage
// deadline (unparseable, or a pause that carries none) stays paused: a pause the
// user asked for is never lifted because a timestamp failed to parse. Keep this
// in step with core/config.js; scripts/tests/worker-state.ts pins both halves
// against the same table of entries.
function originEnabled (entry: any, now?: number): boolean {
  if (!entry || typeof entry !== 'object') return true;
  if (entry.enabled !== false) return true;
  // IMP-58: the deadline parse lives in parsePauseDeadline() so the sweep and
  // this predicate cannot disagree about a numeric or unparseable value.
  const untilMs = parsePauseDeadline(entry);
  if (untilMs === null) return false;
  const reference = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  return untilMs <= reference;
}

// Read-side helper kept for the notification copy above: the entry that survived
// the merge is the source of truth for what the user now has.
// IMPROVEMENTS-B1: the hot loop (applyStatistics) reads the map ONCE and calls
// originEnabled() per origin, instead of paying one storage read per origin
// through a helper like this. Nothing else needed the async wrapper, so it is
// gone rather than kept unused - ESLint's no-unused-vars is right that a helper
// nobody calls is a lie about what the module does.

// Diagnostics (P2): which hook installers failed on the most recent page load,
// and when. Lives in storage.session so it is per-browser-session state, never
// synced and never written to disk; the badge is the user-visible part.
const DIAGNOSTICS_KEY = 'ss_diagnostics';
// F06: per-tab protection state, written only by this worker from ISOLATED
// reports. Short-lived (one browser session) and keyed by tab id.
const TAB_HEALTH_KEY = 'ss_tab_health';

async function recordTabHealth (tabId, patch) {
  if (tabId === null || tabId === undefined) return;
  try {
    const stored = await chrome.storage.session.get([TAB_HEALTH_KEY]);
    const map = stored && stored[TAB_HEALTH_KEY] && typeof stored[TAB_HEALTH_KEY] === 'object'
      ? Object.assign({}, stored[TAB_HEALTH_KEY]) : {};
    map[String(tabId)] = Object.assign({}, map[String(tabId)] || {}, patch, {
      updatedAt: new Date().toISOString()
    });
    await chrome.storage.session.set({ [TAB_HEALTH_KEY]: map });
  } catch (_) { /* health display is best effort */ }
}

async function readTabHealth () {
  try {
    const stored = await chrome.storage.session.get([TAB_HEALTH_KEY]);
    const map = stored && stored[TAB_HEALTH_KEY] && typeof stored[TAB_HEALTH_KEY] === 'object'
      ? stored[TAB_HEALTH_KEY] : {};
    return map;
  } catch (_) { return {}; }
}

// CORE-10: three worker paths (hook status, bootstrap failure, worker error)
// merged into this one session key with their own read-modify-write, so two
// reports that overlapped lost whichever field the later write did not know
// about - a bootstrapFailureReason could vanish microseconds after it was
// recorded, and a concurrent failedInstaller count could be replaced by a clean
// load. One queue, one merge helper: the read, the merge and the write happen
// inside one critical section.
const diagnosticsQueue = makeSerialQueue();

function enqueueDiagnostics (task) {
  return diagnosticsQueue(task);
}

// The session write that carries a diagnostic. CORE-04 asked for the failure to
// stop being invisible: the promise form of chrome.storage resolves on success
// and REJECTS with the storage error, which is the same information `lastError`
// carries in the callback form and works in every context that has the API. A
// dropped diagnostic is logged and then rethrown; updateDiagnostics() decides
// whether that matters.
function writeSessionDiagnostics (diagnostics) {
  return (async function () {
    try {
      const pending = chrome.storage.session.set({ [DIAGNOSTICS_KEY]: diagnostics });
      // Promise form. A stub (or an older build) that returns nothing is fine:
      // the write is already queued by the API at that point.
      if (pending && typeof pending.then === 'function') await pending;
      return diagnostics;
    } catch (e) {
      console.warn('[ShapeShift] Could not record diagnostics:', (e as any) && (e as any).message ? (e as any).message : e);
      throw e;
    }
  })();
}

// IMPROVEMENTS-C8: a failed `storage.session` write used to be swallowed and the
// in-memory record returned, so HOOK_STATUS / SS_DIAGNOSTIC /
// SS_BOOTSTRAP_FAILED answered `success: true` for a save that never happened -
// the one failure direction the Diagnostics badge exists to surface. The record
// now carries a non-enumerable marker the three handlers read, so the reply can
// say `success: false` while still handing back what the session holds.
const DIAGNOSTICS_NOT_STORED = Symbol('diagnosticsNotStored');
function diagnosticsStored (record) {
  return !(record && record[DIAGNOSTICS_NOT_STORED] === true);
}

// IMPROVEMENTS-C2: one parse for `ss_rotation_info.lastRotation`, pure so the
// schedule evaluator can use it. A truthy but unparseable value (hand edit,
// legacy format, partial profile restore) used to become an Invalid Date, so the
// due-check compared NaN forever (rotation silently stopped for the profile) and
// the status reply threw RangeError. A non-finite parse reads as "not usable"
// and the callers report the raw value through reportCorruptRotationInfo().
function parseRotationTime (raw) {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

// BUG-06: `ss_rotation_info` is a record, not a list or a string. `null` and
// `undefined` mean "no record yet"; anything else that is not a plain object is
// corrupt. The record itself is never spread into a new one until it has passed
// this check.
function rotationInfoValue (raw) {
  if (raw === undefined || raw === null) return { rotationInfo: {}, corrupt: false };
  if (isPlainObject(raw)) return { rotationInfo: Object.assign({}, raw), corrupt: false };
  return { rotationInfo: {}, corrupt: true };
}

let corruptRotationReported = false;
// IMPROVEMENTS-M6: what the status reply shows as `lastRotation`. The engine's
// own answer for an unparseable value is "never rotated" (see parseRotationTime),
// and Options renders the same field through `Date.parse` - so echoing the raw
// string here made the popup claim a recorded rotation (and a future
// `nextRotation` derived from `Date.now()`) while Settings printed "No rotation
// recorded yet" for the same profile.
function reportedLastRotation (rotationInfo) {
  const raw = rotationInfo && rotationInfo.lastRotation;
  if (!raw) return null;
  return Number.isFinite(Date.parse(raw)) ? raw : null;
}

// BUG-21: a rotation count in `ss_rotation_info` is a number in the contract,
// but a hand-edited store, a partially restored profile or the one-shot migrate
// can hold a STRING - and `('5' || 0) + 1` is `'51'`, so the counter grew as a
// concatenation that got worse on every rotation and `GET_ROTATION_STATUS`
// handed the UI a string. One coercion, used by every writer and every reader:
// `Number()`, finite and `>= 0`, floored. Anything else is 0. The field is named
// by the caller because the record carries two counters (`rotationCount` and
// FEAT-02's `perOriginRotationCount`) and reading the wrong one would be silent.
function rotationCountValue (rotationInfo, field) {
  const n = Number(rotationInfo && rotationInfo[field]);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

// The recorded timestamp of the last per-origin rotation, or null when the
// stored value is missing or unusable - the same rule reportedLastRotation()
// applies to the global one.
function reportedOriginRotation (rotationInfo) {
  const raw = rotationInfo && rotationInfo.lastOriginRotation;
  return typeof raw === 'string' && Number.isFinite(Date.parse(raw)) ? raw : null;
}

function rotationMeta (rotationInfo) {
  return {
    lastRotation: reportedLastRotation(rotationInfo),
    rotationCount: rotationCountValue(rotationInfo, 'rotationCount'),
    perOriginRotationCount: rotationCountValue(rotationInfo, 'perOriginRotationCount'),
    lastOriginRotation: reportedOriginRotation(rotationInfo)
  };
}

// GET_ROTATION_STATUS: the two dated schedules - the global interval and the
// shortest per-origin one - answered with the same record, field for field, and
// the popup renders every field. `source`, `intervalHours` and `nextRotation`
// are the only things the two schedules say differently, so the record (and the
// order of its keys, which the popup walks) has one builder instead of two
// literals that a later edit could let drift apart.
// IMP-01/BUG-02: the additive fields every status reply carries so Diagnostics
// (and the UIs) can see the exact per-origin schedules and whether the alarm is
// actually armed. Existing fields stay in place; these are appended.
function originScheduleStatus (row) {
  return {
    origin: row.origin,
    eligible: row.eligible === true,
    paused: row.paused === true,
    intervalHours: row.intervalHours,
    lastRotation: row.lastRotationMs === null ? null : new Date(row.lastRotationMs).toISOString(),
    nextRotation: row.nextRotationMs === null ? null : new Date(row.nextRotationMs).toISOString(),
    due: row.due === true
  };
}

function rotationScheduleExtras (schedule, alarmArmed) {
  return {
    origins: schedule && Array.isArray(schedule.origins)
      ? schedule.origins.map(originScheduleStatus)
      : [],
    alarmArmed: alarmArmed === true
  };
}

function rotationStatus (source, intervalHours, nextRotation, rotationInfo, rotateOnStartup, schedule?, alarmArmed?) {
  return {
    enabled: true,
    source: source,
    intervalHours: intervalHours,
    nextRotation: nextRotation,
    ...rotationMeta(rotationInfo),
    rotateOnStartup: rotateOnStartup || false,
    ...rotationScheduleExtras(schedule, alarmArmed)
  };
}

// FEAT-02: the one writer of `ss_rotation_info`. Both rotation paths run inside
// the rotation queue with no await between their read and their write, so
// neither can lose the other's field - and neither drops a field it does not
// own: a profile written by an older build (or hand-edited) carries keys this
// function knows nothing about, and a rotation that rebuilt the object from
// scratch would erase them. The fields the caller names are the ones it owns;
// everything else the record already held is carried over, and the per-origin
// pair is carried over by default because any rotation may write the record.
function writeRotationInfo (rotationInfo, updates) {
  // The literal stays on ONE line: scripts/verify.ts's storage-key scan windows
  // the arguments of a storage call, and a nested object spread over several
  // lines puts the record's own field names inside that window as if they were
  // storage keys. One line keeps the shape the gate already reads.
  //
  // BUG-06: a non-plain-object value is never spread into the record. Callers
  // hand over a validated record; the guard here makes the writer safe even if
  // a future caller forgets.
  const base = isPlainObject(rotationInfo) ? rotationInfo : {};
  const next = Object.assign({}, base, { rotationCount: rotationCountValue(base, 'rotationCount'), perOriginRotationCount: rotationCountValue(base, 'perOriginRotationCount'), lastOriginRotation: reportedOriginRotation(base) }, updates);
  return chrome.storage.local.set({ ss_rotation_info: next });
}
function reportCorruptRotationInfo (raw) {
  if (corruptRotationReported) return;
  // IMPROVEMENTS-L5: the latch used to be set BEFORE the write, so a session
  // whose first `storage.session` write failed (the case IMPROVEMENTS-L4 makes
  // visible to the caller) never reported the corrupt value again for the life
  // of the worker - the Diagnostics pane stayed clean while rotations silently
  // ran on the "never rotated" fallback. Latch on a write that stuck.
  updateDiagnostics(function (current) {
    current.corruptRotationInfo = String(raw).slice(0, 80);
    current.corruptRotationAt = new Date().toISOString();
    return current;
  }).then(function (record) {
    if (diagnosticsStored(record)) corruptRotationReported = true;
  }).catch(function () { /* a diagnostic is best-effort */ });
}

// BUG-06: the validated read the rotation writers use. A corrupt stored record
// is reported once and read as empty, so the rotation that follows replaces it
// with a clean object instead of smearing its characters into index keys.
async function readRotationInfo (): Promise<Record<string, any>> {
  const result = await chrome.storage.local.get(['ss_rotation_info']);
  const checked = rotationInfoValue(result.ss_rotation_info);
  if (checked.corrupt) reportCorruptRotationInfo(result.ss_rotation_info);
  return checked.rotationInfo;
}

// The reply every diagnostics-mutating handler sends. `success` now answers the
// question the caller actually asked - "was this recorded?" - and the record
// still travels with a refusal so the UI can show what the session holds.
function diagnosticsReply (diagnostics) {
  if (diagnosticsStored(diagnostics)) return { success: true, diagnostics };
  return { success: false, code: 'diagnostics-write-failed', diagnostics };
}

// Merge a patch into the current diagnostics object under the queue. `mutator`
// receives a copy of the current value and returns the next one, so no caller
// can rewrite a field it does not own. A failed write is LOGGED and then
// swallowed: a diagnostic is best-effort, and it must never turn the message
// that produced it into a failure.
//
// IMP-02: with `all_frames: true` a page with 50 iframes produces 50 reports,
// and every one of them used to serialise a `storage.session` read-modify-write
// even when the merged record described exactly what was already stored. A
// report that changes nothing now answers the record that is already there and
// writes nothing - the same "no change, no write" rule IMP-49 applies to
// `ss_site_settings`.
//
// The comparison ignores the record's own `*At` stamps. Every reporter
// (`reportHookStatus`, `reportBootstrapFailure`, `reportPageDiagnostics`,
// `reportWorkerError`) stamps `now` and then compares, so a comparison that
// included them could never call two identical reports equal - which is the
// whole case this exists for, and `lastFailureAt` would then advance on every
// one of a 50-frame page's 50 reports.
const DIAGNOSTIC_STAMP_RE = /At$/;
function diagnosticsShape (record) {
  return JSON.stringify(record, function (key, value) {
    return DIAGNOSTIC_STAMP_RE.test(key) ? undefined : value;
  });
}

/**
 * Merge one diagnostics patch under the single diagnostics queue.
 * @param {Function} mutator - Receives a copy of the current record.
 * @param {object} [options] - `{ badge: true }` repaints the toolbar badge from
 *   the merged record INSIDE the same critical section (BUG-06), so an older
 *   failure write can never finish after a newer clean one and leave `!` on a
 *   diagnostics record that says zero failures.
 * @returns {Promise<object>} The merged record.
 */
function updateDiagnostics (mutator, options?) {
  return enqueueDiagnostics(async function () {
    const current = await getDiagnostics();
    const next = mutator(Object.assign({}, current));
    const written = Object.assign({}, current, next);
    let result = current;
    if (diagnosticsShape(current) !== diagnosticsShape(written)) {
      try {
        result = await writeSessionDiagnostics(written);
      } catch (_) {
        Object.defineProperty(written, DIAGNOSTICS_NOT_STORED, { value: true, enumerable: false });
        result = written;
      }
    }
    if (options && options.badge === true) await updateFailureBadge(result);
    return result;
  });
}

// IMP-89: the record a session that has no `ss_diagnostics` yet reads as. This
// used to be an inline literal inside getDiagnostics(), and it had drifted from
// the fields the merge paths actually write: `failedSurfaceCount`,
// `lastWorkerError` and `lastWorkerErrorAt` were missing, so a fresh session
// answered a record with three fewer keys than the one the first report stored -
// a reader (or a test) comparing the two shapes saw a field appear out of
// nowhere. One factory now seeds both the read and, through it, every merge.
function emptyDiagnostics () {
  return {
    failedInstallers: 0,
    totalInstallers: 0,
    lastFailureAt: null,
    lastFailureOrigin: null,
    // GAP-25: the ids of the surfaces the last report installed, so Diagnostics
    // can list what is actually patched instead of only counting what failed.
    installedSurfaces: [],
    installedSurfaceCount: 0,
    // GAP-56: the surfaces that did NOT install, by the label the hook file
    // pushed onto ssHookFailures ('fonts', 'sensors', ...), so Diagnostics can
    // name the broken surface instead of only counting failures.
    failedSurfaces: [],
    failedSurfaceCount: 0,
    lastWorkerError: null,
    lastWorkerErrorAt: null
  };
}

async function getDiagnostics() {
  const result = await chrome.storage.session.get([DIAGNOSTICS_KEY]);
  return result[DIAGNOSTICS_KEY] || emptyDiagnostics();
}

// GAP-25/GAP-56: `surfaces` and `failedSurfaces` arrive from a content script,
// so they are untrusted input on their way into a UI list: only lowercase
// entries matching the field's own pattern are kept, duplicates collapse, and
// the list is capped. `null` means "this frame said nothing about its surfaces"
// (an older content script), which must not erase what the worker already knows
// - an empty array is a real report ("nothing installed") and is stored as such.
const SURFACE_ID_RE = /^ss-[a-z0-9][a-z0-9-]{0,23}$/;
// The failure channel is keyed by the hook file's own label, which has no `ss-`
// prefix: hooks_fonts.js pushes 'fonts', hooks_detection.js pushes 'detection'.
// The same string with the namespace prefix on it names the same surface, so the
// pattern accepts both and the stored list strips the prefix - otherwise
// 'fonts' and 'ss-fonts' would be counted as two distinct broken surfaces.
const SURFACE_LABEL_RE = /^(?:ss-)?[a-z][a-z0-9-]{0,23}$/;
const SURFACE_LABEL_PREFIX = /^ss-/;
// A label is a hook file's name and nothing else. The prototype names fit the
// pattern, so they are refused by name rather than trusted to be inert once they
// are joined into a string the Options page renders.
const SURFACE_LABEL_BLOCKED = ['__proto__', 'constructor', 'prototype', 'hasownproperty'];
const MAX_SURFACE_IDS = 32;
function sanitizeSurfaceList (value: unknown, pattern: RegExp, stripPrefix?: boolean): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (let i = 0; i < value.length && ids.length < MAX_SURFACE_IDS; i++) {
    const raw = value[i];
    if (typeof raw !== 'string' || !pattern.test(raw)) continue;
    if (stripPrefix && SURFACE_LABEL_BLOCKED.indexOf(raw.toLowerCase().replace(SURFACE_LABEL_PREFIX, '')) !== -1) continue;
    const id = stripPrefix ? raw.replace(SURFACE_LABEL_PREFIX, '') : raw;
    if (ids.indexOf(id) !== -1) continue;
    ids.push(id);
  }
  return ids;
}
function sanitizeSurfaceIds (value: unknown): string[] | null {
  return sanitizeSurfaceList(value, SURFACE_ID_RE);
}
function sanitizeSurfaceLabels (value: unknown): string[] | null {
  return sanitizeSurfaceList(value, SURFACE_LABEL_RE, true);
}

// GAP-16: the fields a page context may report, and how each is clamped before
// it is merged. A whitelist rather than a spread of the incoming object: the
// diagnostics shape is what the Options pane renders and what
// `failedInstallers` drives the badge from, so a frame must not be able to write
// a field it does not own.
//
// IMP-12: every field now carries TWO reductions. `page` is the trusted one -
// an extension page (the popup, the Options page) and this worker's own
// corrupt-map report, which has no sender at all. `tab` is what a content script
// gets: the pane renders these values verbatim and a frame is not a source the
// user should be asked to trust, so page text becomes a fixed vocabulary or a
// hex digest instead of being stored as typed. What core/config.js and
// core/salts.js genuinely need still lands - a config key survives the
// conservative pattern below, every timestamp is normalised, and the corrupt
// salt becomes a digest that still tells two corruptions apart.
// The fixed vocabulary a tab's page text is reduced to: one of 'string',
// 'number', 'boolean', 'object', 'array', 'null', 'undefined', 'other'. The
// pane gets the SHAPE of what was stored, never the value itself.
function describeDiagnosticValue (value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean' || kind === 'undefined') return kind;
  if (kind === 'object') return 'object';
  return 'other';
}

// FNV-1a twice over the text, 16 hex digits: stable across worker lifetimes,
// different for two different corruptions, and no page text survives it.
function diagnosticDigest (value) {
  const text = String(value);
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    first = Math.imul(first ^ text.charCodeAt(i), 0x01000193) >>> 0;
    second = Math.imul(second ^ text.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  const hex = function (n) { return ('00000000' + n.toString(16)).slice(-8); };
  return hex(first) + hex(second);
}

// A timestamp is the one page-supplied value with a real grammar: keep it only
// when it parses, and store the canonical ISO form so two spellings of one
// instant cannot both reach the pane.
function diagnosticTimestamp (value) {
  if (typeof value !== 'string' || value === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

// Config keys are camelCase identifiers. A name outside that shape is not a key
// this extension could have dropped, so a tab's list is FILTERED rather than
// clamped: the pane still names the setting without carrying the frame's text.
const CONFIG_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,59}$/;
const CONFIG_KEY_BLOCKED = ['__proto__', 'constructor', 'prototype'];
function diagnosticConfigKeys (value) {
  if (!Array.isArray(value)) return null;
  const keys: string[] = [];
  for (let i = 0; i < value.length && keys.length < 50; i++) {
    const raw = value[i];
    if (typeof raw !== 'string' || !CONFIG_KEY_RE.test(raw)) continue;
    if (CONFIG_KEY_BLOCKED.indexOf(raw) !== -1 || keys.indexOf(raw) !== -1) continue;
    keys.push(raw);
  }
  return keys;
}

const PAGE_DIAGNOSTIC_FIELDS = {
  invalidConfigKeys: {
    page: function (value) {
      if (!Array.isArray(value)) return null;
      return value.filter(function (key) { return typeof key === 'string'; })
        .slice(0, 50)
        .map(function (key) { return key.slice(0, 60); });
    },
    tab: diagnosticConfigKeys
  },
  invalidConfigAt: { page: diagnosticTimestamp, tab: diagnosticTimestamp },
  // R3-10: the "this document could not read the stored ssConfig and ran every
  // hook against the schema defaults" flag. It used to travel as a prose
  // sentinel inside `invalidConfigKeys`, whose TAB profile filters everything
  // that is not a camelCase config key - so from a content-script frame (the
  // normal web page) the sentinel was dropped, the filter answered `[]` rather
  // than `null`, and that empty array overwrote a real rejected-key list
  // recorded a moment earlier. A boolean field cannot be filtered into
  // nothing.
  configReadFailed: {
    page: function (value) { return value === true ? true : null; },
    tab: function (value) { return value === true ? true : null; }
  },
  corruptPauseUntil: {
    page: function (value) { return typeof value === 'string' ? value.slice(0, 80) : null; },
    tab: function (value) { return describeDiagnosticValue(value); }
  },
  corruptPauseAt: { page: diagnosticTimestamp, tab: diagnosticTimestamp },
  // IMPROVEMENTS-C2: the first unparseable `ss_rotation_info.lastRotation`.
  // Without it a profile whose rotation stopped for good looked identical to one
  // that was simply not due yet.
  corruptRotationInfo: {
    page: function (value) { return typeof value === 'string' ? value.slice(0, 80) : null; },
    tab: function (value) { return describeDiagnosticValue(value); }
  },
  corruptRotationAt: { page: diagnosticTimestamp, tab: diagnosticTimestamp },
  // PROP-13: core/salts.js has been sending these two since GAP-79, but a patch
  // field the whitelist does not name is dropped by the merge below - so a
  // stored salt that is not 32+ hex digits was repaired silently and the
  // "reported once" record never reached the UI. A tab's copy is the page's own
  // text, so it is reduced to a digest; the timestamp beside it is normalised.
  corruptSalt: {
    page: function (value) { return typeof value === 'string' ? value.slice(0, 80) : null; },
    tab: function (value) { return diagnosticDigest(value); }
  },
  corruptSaltAt: { page: diagnosticTimestamp, tab: diagnosticTimestamp },
  // GAP-86: `ss_site_settings` is read by every path that touches it, and a
  // corrupt value (a string, a number, an array) used to be spread by
  // `Object.assign({}, value)` into index-keyed junk origins ("0".."6" for a
  // 7-character string) and written back, where it survived for the life of the
  // profile. The map is now rebuilt from a plain object only, and the first
  // corrupt read is recorded here so Diagnostics can show it instead of the
  // seven fake sites. Only this worker reports it, so a tab's value is reduced
  // to the type it found rather than stored.
  corruptSiteSettings: {
    page: function (value) { return typeof value === 'string' ? value.slice(0, 120) : null; },
    tab: function (value) { return describeDiagnosticValue(value); }
  },
  corruptSiteSettingsAt: { page: diagnosticTimestamp, tab: diagnosticTimestamp },
  // BUG-22: GAP-86 recorded a corrupt MAP (`ss_site_settings` replaced by a
  // string, a number, an array), but a corrupt *entry* inside a valid map was
  // spread into junk index keys by `Object.assign({}, entry)` and written back,
  // so a pause patch for a site whose entry was `"garbage"` left
  // `{"0":"g","1":"a",…,"enabled":false}` as permanent state. The entry is
  // refused and replaced, and the first such read is recorded here so the user
  // can see that an origin's settings were dropped instead of noticing fields
  // nobody wrote. Only this worker reports it; a tab's copy is reduced to the
  // type it found, like its neighbours.
  corruptSiteEntry: {
    page: function (value) { return typeof value === 'string' ? value.slice(0, 120) : null; },
    tab: function (value) { return describeDiagnosticValue(value); }
  },
  corruptSiteEntryAt: { page: diagnosticTimestamp, tab: diagnosticTimestamp }
};

/**
 * Merge a page-context diagnostics patch through the one diagnostics queue.
 * @param {object} patch - Whitelisted fields reported by core/config.js.
 * @param {boolean} [fromTab] - The sender is a content script, so its text is
 *   reduced to the fixed vocabulary/digest instead of being stored as typed.
 * @returns {Promise<object>} The merged diagnostics record.
 */
async function reportPageDiagnostics (patch, fromTab?) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return getDiagnostics();
  const profile = fromTab === true ? 'tab' : 'page';
  return updateDiagnostics(function (current) {
    for (const field in PAGE_DIAGNOSTIC_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
      const cleaned = PAGE_DIAGNOSTIC_FIELDS[field][profile](patch[field]);
      // `null` is "unusable value", not "clear the field": a diagnostic that
      // arrives garbled must not wipe a good one recorded a moment earlier.
      if (cleaned !== null) current[field] = cleaned;
    }
    return current;
  });
}

// CORE-08: one place to turn an unexpected listener failure into a diagnostic.
// The overflow message also lands in the worker console, because a failure that
// only shows up in a Diagnostics pane the user never opens is still invisible.
function reportWorkerError (where, error) {
  const detail = errorText(error);
  return updateDiagnostics(function (current) {
    current.lastWorkerError = String(where || 'worker') + ': ' + detail;
    current.lastWorkerErrorAt = new Date().toISOString();
    return current;
  });
}

// IMP-02: the last badge state this worker pushed. `updateFailureBadge` is
// called inside the diagnostics queue for every hook report and every bootstrap
// failure (BUG-06: serialised after the merge, so an older paint cannot land
// after a newer clean one), so a 50-iframe page
// issued ~100 `chrome.action` IPC calls for one page load, almost all of them
// re-applying the state the toolbar already showed. The worker remembers what it
// last set and calls the API only on a change.
const BADGE_FAILURE_COLOR = '#e5484d';
let badgeShown: boolean | null = null;
let badgeColored: boolean | null = null;

async function updateFailureBadge (diagnostics) {
  const failed = diagnosticCount(diagnostics && diagnostics.failedInstallers) > 0;
  if (failed === badgeShown) return;
  try {
    if (failed) {
      // The colour only has to be set when the badge is painted the first time;
      // a later failure with the badge already red is a text-only change.
      if (badgeColored !== true) {
        await chrome.action.setBadgeBackgroundColor({ color: BADGE_FAILURE_COLOR });
        badgeColored = true;
      }
      await chrome.action.setBadgeText({ text: '!' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
    badgeShown = failed;
  } catch (_) {
    // Badge updates are best-effort (no window may be open).
  }
}

// BUG-06: installer counts in the diagnostics record are finite non-negative
// integers. A report of `Infinity`, `NaN`, `-3`, `1.5` or `1e12` used to be
// stored as typed (`Number(failed) > 0` let Infinity through), so the pane and
// the badge could show a number no page could have produced. One clamp, applied
// to both the incoming report and the previous stored value.
const MAX_DIAGNOSTIC_COUNT = 1000;
function diagnosticCount (value) {
  const n = Number(value);
  if (Number.isNaN(n) || n <= 0) return 0;
  if (!Number.isFinite(n)) return MAX_DIAGNOSTIC_COUNT;
  return Math.min(Math.floor(n), MAX_DIAGNOSTIC_COUNT);
}

/**
 * Record how many installers failed on a page, and which surfaces installed.
 * @param {number} failed - Failures the reporting frame counted.
 * @param {number} total - Installers the reporting frame ran.
 * @param {string} [origin] - Origin the frame resolved.
 * @param {boolean} [isTop] - Whether the report came from the top frame.
 * @param {string[]} [surfaces] - ss-prefixed ids of the surfaces that installed.
 * @param {string[]} [failedSurfaces] - labels of the surfaces that did not.
 * @param {boolean} [pageDerived] - The report came through the page-writable
 *   window bridge (content/stats_tracker.js), so every number in it is
 *   attacker-controlled. Such a report is additive only: it may name a surface
 *   that failed, never clear or lower what the ISOLATED install path reported,
 *   and never describe what was installed or how many installers ran.
 * @returns {Promise<object>} The updated diagnostics record.
 */
async function reportHookStatus(failed, total, origin, isTop, surfaces, failedSurfaces, pageDerived) {
  const fromPageBridge = pageDerived === true;
  // The origin reaches this record from a content script's message, and
  // Diagnostics renders it, so it is reduced to a real http(s) origin here
  // rather than stored as typed: `normalizeOrigin()` returns '' for anything
  // else, and a row that says "null" is honest where a pasted URL with a path
  // or a `chrome://` string is not. Misleading output only - the value is
  // written with textContent, never as markup - but the pane is the one place a
  // user is asked to trust what they read.
  const originLabel = normalizeOrigin(origin) || null;
  // PROP-10: a page-derived report contributes no count of its own - the count
  // is derived below from the labels it actually carries, so a bare `failed: 18`
  // moves nothing.
  const failedCount = fromPageBridge ? 0 : diagnosticCount(failed);
  const reportedTotal = fromPageBridge ? 0 : diagnosticCount(total);
  // PROP-10: and it has no say in the installed-surface list either (a MAIN
  // report used to put its FAILURE labels into that field, so Diagnostics could
  // list a broken surface as installed).
  const installed = fromPageBridge ? null : sanitizeSurfaceIds(surfaces);
  // GAP-56: the same sanitiser and the same frame rule for the failure list. A
  // count cannot say WHICH surface is missing, so a page whose fonts hook threw
  // and a page that lost WebGL read identically in Diagnostics.
  const failedLabels = sanitizeSurfaceLabels(failedSurfaces);
  // Spread the previous value first: core/config.js records invalidConfigKeys /
  // invalidConfigAt in the same key, and rebuilding the object from scratch on
  // every page load erased them milliseconds after they were written, so the
  // Diagnostics pane could never show a config-validation problem.
  const diagnostics = await updateDiagnostics(function (current) {
    // PROP-10: a page-derived report is merged as an ADDITIVE UNION and then
    // returns. It cannot clear, lower or replace any part of the record, and the
    // count it contributes is the number of distinct names it actually carries -
    // not a number it typed. `lastFailure*` still moves, because a failure the
    // page named is a failure Diagnostics should be able to date.
    if (fromPageBridge) {
      // An empty list (or a list of junk) is not a claim about a surface, so it
      // does not even move `lastFailureAt`: only a NAMED failure is recorded.
      if (failedLabels && failedLabels.length > 0) {
        const storedPageFailed = Array.isArray(current.failedSurfaces) ? current.failedSurfaces.slice() : [];
        for (let i = 0; i < failedLabels.length; i++) {
          if (storedPageFailed.indexOf(failedLabels[i]) === -1) storedPageFailed.push(failedLabels[i]);
        }
        // The union is bounded like every other list in this record: a stream of
        // reports must not grow it without end.
        if (storedPageFailed.length > MAX_SURFACE_IDS) storedPageFailed.length = MAX_SURFACE_IDS;
        current.failedSurfaces = storedPageFailed;
        current.failedSurfaceCount = storedPageFailed.length;
        const previousPage = diagnosticCount(current.failedInstallers);
        // The count is the number of failures this report NAMED, never the number
        // it typed, and it can only go up. The page's worst case is therefore one
        // extra failure per surface it names - capped by the label budget - and
        // every one of those names is a row Diagnostics shows the user. That is
        // the floor the bridge can offer without a shared secret: a genuine MAIN
        // failure arrives as a name too, so refusing every name would restore the
        // silent failure GAP-89 exists to expose.
        const namedFailures = Math.min(failedLabels.length, MAX_SURFACE_IDS);
        current.failedInstallers = Math.max(previousPage, namedFailures);
        current.lastFailureAt = new Date().toISOString();
        current.lastFailureOrigin = originLabel;
      }
      return current;
    }
    // SHAPE-12: manifest.json loads the ISOLATED array with `all_frames: true`,
    // so every iframe of a page reports its own count and last-writer-wins: a
    // top frame that lost an installer reported 0 as soon as any subframe loaded
    // cleanly, and Diagnostics/the badge described a state no frame had. A
    // subframe may only RAISE the count; only a clean TOP-frame report clears it.
    const previous = diagnosticCount(current.failedInstallers);
    const fromTop = isTop !== false; // an older content script sends no flag
    if (fromTop) {
      current.failedInstallers = failedCount;
    } else {
      current.failedInstallers = Math.max(previous, failedCount);
    }
    // BUG-06: a subframe report used to overwrite totalInstallers, so a
    // one-installer iframe replaced the top frame's full count. A subframe may
    // only raise the total; only a top-frame report replaces it (and a report
    // with no positive count keeps the stored one, as before).
    const previousTotal = diagnosticCount(current.totalInstallers);
    if (fromTop) {
      current.totalInstallers = reportedTotal > 0 ? reportedTotal : previousTotal;
    } else {
      current.totalInstallers = Math.max(previousTotal, reportedTotal);
    }
    // GAP-25: the installed list follows the same frame rule as the count - the
    // top frame describes the tab's own document, so it REPLACES the list; a
    // subframe may only fill in when nothing is stored yet, because a clean
    // iframe listing its own partial set would otherwise overwrite the real one.
    if (installed) {
      const stored = Array.isArray(current.installedSurfaces) ? current.installedSurfaces : [];
      if (fromTop || stored.length === 0) {
        current.installedSurfaces = installed;
        current.installedSurfaceCount = installed.length;
      }
    }
    // GAP-56: the failure list follows the same rule, for the same reason - a
    // subframe's partial failure set must not erase the top frame's report.
    if (failedLabels) {
      const storedFailed = Array.isArray(current.failedSurfaces) ? current.failedSurfaces : [];
      if (fromTop || storedFailed.length === 0) {
        current.failedSurfaces = failedLabels;
        current.failedSurfaceCount = failedLabels.length;
      }
    }
    // Keep the last real failure around even after a clean load, so Diagnostics
    // can say when the problem was last seen instead of going blank.
    if (failedCount > 0) {
      current.lastFailureAt = new Date().toISOString();
      current.lastFailureOrigin = originLabel;
    }
    return current;
  }, { badge: true });
  return diagnostics;
}

// IMP-18: a bootstrap failure arrives as a reason label plus whatever origin the
// frame could resolve. The frame may have an opaque origin ('null') or a
// referrer that is not a URL, so every candidate is re-parsed and the first real
// origin wins; a frame with no resolvable origin records no origin at all rather
// than the string "null" in the diagnostics.
function reportedOrigin(reported, sender) {
  const candidates = [reported, sender && sender.url, sender && sender.tab && sender.tab.url];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (typeof candidate !== 'string' || !candidate || candidate === 'null') continue;
    try {
      return new URL(candidate).origin;
    } catch (_) {
      // Not a URL: try the next candidate.
    }
  }
  return null;
}

// IMP-18: reuse the same counters, timestamps and toolbar badge as
// reportHookStatus(), then attach the classified reason. One storage key, one
// diagnostic shape, so the Diagnostics pane and the popup's failed-installer
// counter treat a dead bootstrap exactly like a dead hook installer.
//
// CORE-10: this used to call reportHookStatus() and then merge the reason in a
// SECOND read-modify-write, so a hook-status report that landed between the two
// erased one of the two halves. Both fields are now written in one merge.
//
// BUG-25: `reason` is the one tab-supplied diagnostics field that had no
// reduction - it was stored verbatim, so a `tab` sender could put a 50 000
// character string into `chrome.storage.session` that Diagnostics then renders.
// Content/bootstrap.js sends a fixed vocabulary label, so clamping keeps every
// legitimate value intact while bounding what a hostile frame can store. The
// clamp is the same 80 characters the neighbouring text fields use, and a
// newline is stripped because the pane renders the value on one row.
const BOOTSTRAP_REASON_MAX = 80;
function boundedBootstrapReason (reason) {
  if (typeof reason !== 'string') return 'unknown';
  const label = reason.replace(/[\r\n]+/g, ' ').trim().slice(0, BOOTSTRAP_REASON_MAX);
  return label || 'unknown';
}

async function reportBootstrapFailure(reason, origin, fromTab?) {
  const label = fromTab === true ? boundedBootstrapReason(reason) : (typeof reason === 'string' && reason ? reason : 'unknown');
  // Same reduction as reportHookStatus: the caller passes `reportedOrigin()`,
  // which already produces a URL origin or null, so this is a second belt rather
  // than the only one - a future caller that hands over a raw message field
  // still cannot put a path or a non-http scheme into the Diagnostics pane.
  const originLabel = normalizeOrigin(origin) || null;
  const diagnostics = await updateDiagnostics(function (current) {
    // Round 6 (IMP-08): this wrote 1 unconditionally, for ANY frame (the
    // scripts run all_frames). A subframe bootstrap failure therefore LOWERED a
    // count the top frame had just reported: three failed surfaces plus one
    // failed iframe read as one, while failedSurfaces still named three, and the
    // toolbar badge carried the understated number. Same rule as
    // reportHookStatus: a frame may only raise the count; only a clean
    // top-frame report clears it.
    const failedCount = Math.max(diagnosticCount(current.failedInstallers), 1);
    const now = new Date().toISOString();
    current.failedInstallers = failedCount;
    current.lastFailureAt = now;
    current.lastFailureOrigin = originLabel;
    current.bootstrapFailureReason = label;
    current.bootstrapFailureAt = now;
    return current;
  }, { badge: true });
  return diagnostics;
}

// BUG-16: install the MAIN-world injector into the frame that asked for it. The
// `scripting` permission plus `<all_urls>` host access is what makes an opaque
// origin reachable at all; the target is always the SENDER's frame, so this can
// never be used to patch a frame the caller does not already run in.
//
// CORE-17: the dedupe used to be a module-level Map, so it died with the worker.
// A frame that matches both `match_about_blank` and `match_origin_as_fallback`
// runs the ISOLATED content script twice and asks twice; after an eviction
// between the two requests the map was empty, both requests reached
// `executeScript`, and only the injector's own realm latch stopped a second
// patch. The stamp now lives in storage.session and is keyed on the DOCUMENT, so
// it survives eviction, cannot leak across a navigation (a reloaded frame gets a
// new documentId and is injected normally), and needs no in-memory state.
const MAIN_INJECT_STAMP_PREFIX = 'ss_inject_';
const MAIN_INJECT_WINDOW_MS = 5000;
let mainInjectStampsWritten = 0;
// IMP-49: the marker keys this worker has written, so the periodic prune reads
// exactly those instead of the whole session area.
const mainInjectStampKeys = new Set<string>();
// GAP-98: the storage stamp alone is a read-then-write, and the two handshakes
// that an `about:blank` frame produces arrive together - both read "no stamp",
// both injected, and the second install derived its persona from the ALREADY
// spoofed `navigator.hardwareConcurrency`, so the subframe reported a core count
// one CORE_STEPS away from its parent. The injector's own realm latch used to
// absorb this, but GAP-59 removed that page-readable record, which is what
// exposed the race. Single-flight per document closes it inside one worker
// lifetime; the storage stamp still covers an eviction between requests.
const mainInjectInFlight = new Map();

function collapseMainInject (key, run) {
  const running = mainInjectInFlight.get(key);
  if (running) return running;
  const started = Promise.resolve().then(run);
  mainInjectInFlight.set(key, started);
  const settle = () => { mainInjectInFlight.delete(key); };
  started.then(settle, settle);
  return started;
}

function mainInjectStampKey (sender) {
  const documentId = sender && typeof sender.documentId === 'string' ? sender.documentId : '';
  // IMP-89: the pre-106 fallback (tab id + frameId) is gone. It keyed the stamp
  // on the FRAME, so a same-document handshake that arrived without a
  // documentId could be answered `skipped: true` for a frame that had already
  // navigated - and the manifest floor is above the version that stopped
  // reporting documentId. No documentId means no dedupe key, which is the
  // pre-existing behaviour for a sender that is not a document at all.
  if (documentId) return MAIN_INJECT_STAMP_PREFIX + documentId;
  return '';
}

async function mainInjectAlreadyRan (key) {
  if (!key) return false;
  try {
    const stored = await chrome.storage.session.get([key]);
    const at = stored ? stored[key] : undefined;
    return typeof at === 'number' && (Date.now() - at) < MAIN_INJECT_WINDOW_MS;
  } catch (_) {
    // Best effort: an unreadable stamp must not stop a frame being protected.
    return false;
  }
}

async function recordMainInject (key) {
  if (!key) return;
  try {
    await chrome.storage.session.set({ [key]: Date.now() });
    mainInjectStampKeys.add(key);
    mainInjectStampsWritten += 1;
    // Stamps are per document, so they accumulate across a long session and a
    // session area is not free. Drop the expired ones every so often instead of
    // on every call (the read is the expensive half).
    if (mainInjectStampsWritten % 32 === 0) await pruneMainInjectStamps();
  } catch (_) {
    // Best effort: a failed stamp only costs one dedupe round trip.
  }
}

// R3-16: `chrome.storage.session` has no TTL - `MAIN_INJECT_WINDOW_MS` only makes
// an old marker READ as "not run", it never removes the key - and the in-memory
// set the prune above uses is recreated empty on every MV3 cold start, so every
// marker written by a previous worker lifetime was unreachable forever. Opaque
// guards use `SS_INJECT_MAIN` on a page-controllable path, so a page churning
// frames could mint one permanent key per document until the session quota
// (10 MB) made the diagnostics and generation writes fail. One full-family sweep
// per worker lifetime, from onInstalled/onStartup, bounds it.
let mainInjectStampsSwept = false;
async function sweepOrphanInjectStamps () {
  if (mainInjectStampsSwept) return;
  mainInjectStampsSwept = true;
  try {
    const all = await chrome.storage.session.get(null);
    if (!all || typeof all !== 'object') return;
    const stale: any[] = [];
    const now = Date.now();
    for (const key in all) {
      if (key.indexOf(MAIN_INJECT_STAMP_PREFIX) !== 0) continue;
      const at = all[key];
      if (typeof at !== 'number' || (now - at) > MAIN_INJECT_WINDOW_MS) stale.push(key);
    }
    if (stale.length > 0) await chrome.storage.session.remove(stale);
  } catch (_) {
    // Best effort: an unreadable session area must not stop a frame being protected.
  }
}
// IMP-49: the prune read the WHOLE session area (`get(null)`) every 32nd
// injection - every `ss_tab_gen_*` stamp, `ss_diagnostics` and every other
// frame's marker came back with it, for a key set this worker had written
// itself moments earlier. The keys are tracked in memory now, so the read is
// scoped to them and a worker that has stamped nothing prunes nothing. A marker
// written by a previous worker lifetime is not in the set, which is what
// `sweepOrphanInjectStamps()` above is for - the session area has no TTL of its
// own (R3-16).
async function pruneMainInjectStamps () {
  if (mainInjectStampKeys.size === 0) return;
  try {
    const keys: string[] = Array.from(mainInjectStampKeys);
    const stored = await chrome.storage.session.get(keys);
    const stale: any[] = [];
    const now = Date.now();
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const at = stored ? stored[key] : undefined;
      if (typeof at !== 'number' || (now - at) > MAIN_INJECT_WINDOW_MS) {
        stale.push(key);
        mainInjectStampKeys.delete(key);
      }
    }
    if (stale.length > 0) await chrome.storage.session.remove(stale);
  } catch (_) {
    // Best effort.
  }
}

async function deliverMainConfig(sender, payload, proof) {
  if (!sender || !sender.tab || typeof sender.frameId !== 'number') {
    return { success: false, accepted: false, error: 'no target frame' };
  }
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    return { success: false, accepted: false, retry: true, error: 'scripting unavailable' };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
      world: 'MAIN',
      args: [payload, proof],
      func: (payload, proof) => {
        const receiver = (globalThis as any).ssDeliverPageHooks;
        if (typeof receiver !== 'function') {
          return { accepted: false, retry: true, reason: 'not-ready' };
        }
        return receiver(payload, proof);
      }
    });
    const result = results && results[0] && results[0].result;
    if (result && result.accepted) return { success: true, accepted: true };
    return {
      success: false,
      accepted: false,
      retry: !!(result && result.retry),
      reason: result && result.reason
    };
  } catch (e) {
    return { success: false, accepted: false, retry: true, error: errorText(e) };
  }
}

async function injectMainWorld(sender) {
  if (!sender || !sender.tab || typeof sender.frameId !== 'number') {
    return { success: false, error: 'no target frame' };
  }
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    return { success: false, error: 'scripting unavailable' };
  }
  // A frame that matches both `match_about_blank` and `match_origin_as_fallback`
  // runs the ISOLATED content script twice, so it asks for the injector twice.
  const stampKey = mainInjectStampKey(sender);
  if (stampKey) return collapseMainInject(stampKey, () => runMainInject(sender, stampKey));
  return runMainInject(sender, stampKey);
}

async function runMainInject(sender, stampKey) {
  // The second request reads the stamp the first one wrote. Both handshakes of
  // an `about:blank` frame arrive together, so this check alone used to let both
  // through - see the single-flight note on `mainInjectInFlight`.
  if (await mainInjectAlreadyRan(stampKey)) return { success: true, skipped: true };
  try {
    await chrome.scripting.executeScript({
      target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
      files: ['content/worker_shim.js', 'content/page_world_injector.js'],
      world: 'MAIN'
    });
  } catch (e) {
    // A frame that navigated away between the request and the call is normal;
    // report it so Diagnostics can show a page that stayed unprotected.
    return { success: false, error: errorText(e) };
  }
  // GAP-49: the stamp is written only AFTER the injection resolved. It used to
  // be written before the attempt, so a failed executeScript (a frame that
  // navigated away, a CSP-refused target) was remembered as a success and every
  // retry inside MAIN_INJECT_WINDOW_MS was answered `skipped: true` - the frame
  // stayed unpatched for the rest of that window with the worker insisting it
  // had been handled.
  await recordMainInject(stampKey);
  return { success: true };
}

// Serialize statistics read-modify-write. Content scripts flush on independent
// timers, so two overlapping updateStatistics() calls could both read the same
// snapshot and the later write silently discarded the earlier increments.
// Chaining every update onto one promise makes the cycle atomic per worker.
const statsQueue = makeSerialQueue();

// CORE-09: ONE entry point for every statistics write. RESET_STATS and
// initializeStorage() used to write ss_stats directly, outside this queue, so a
// reset that entered the queue earlier could be overwritten by an
// applyStatistics() already in flight (and a boot that ran during an update
// could re-seed the counters with zeros).
function enqueueStats (task) {
  return statsQueue(task);
}

// IMP-47: the counters are accumulated in memory and written once per window.
//
// Every content script flushes on its own 15 s timer, and every flush used to be
// a full read-modify-write of `ss_stats`: the whole record read, rebuilt and
// written back for a handful of increments, on the worker's single thread, with
// one turn of the stats queue per page. The deltas are merged into one pending
// record and flushed together instead.
//
// The trade-off is durability, and it is deliberate: a worker evicted between
// two flushes loses the pending window. `ss_stats` is a diagnostic counter, not
// user state - a lost window is a slightly low count, never a wrong one - and
// the pagehide flush plus onSuspend cover the ordinary cases. The window is
// short (5 s, against the content script's 15 s cadence) so what is lost is
// bounded by one window.
const STATS_FLUSH_WINDOW_MS = 5000;
let pendingStats: any = null;
let statsFlushTimer: any = null;

// BUG-18: a `RESET_STATS` and a flush captured before it can cross.
// `flushStatistics` captures the window and drops it BEFORE it queues the write,
// so a reset enqueued in the gap - or while the captured write is still waiting
// its turn in the queue - zeroes the store and the captured deltas are then
// applied on top of it. The reset answered `success: true` while the counter
// still read the pre-reset total.
//
// A generation counter closes it: every reset bumps the generation, a flush tags
// its captured window with the generation it saw, and `applyStatistics` drops a
// tag that no longer matches. A reset's zeroing therefore always wins, and the
// increments that arrive AFTER the reset belong to the next window and land
// normally.
let statsGeneration = 0;

// BUG-18: the generation the pending window was accumulated under - the value a
// flush tags its captured deltas with. The suite reads it to build the exact
// pair `flushStatistics()` captures (which is the race the fix closes), which is
// why it carries the `_` prefix: nothing in the worker calls it, and a test hook
// that reads as production code would be a lie about what the module does.
function _pendingStatsGeneration () {
  return statsGeneration;
}

function updateStatistics(data, tabUrl, senderUrl) {
  return enqueueStats(() => accumulateStatistics(data, tabUrl, senderUrl));
}

// Clamp ONE message's contribution. A content script is not a trustworthy
// counter source (A6): its channel is page-writable, so one message carrying
// { canvasReads: 1e15 } would pin the total forever. The ceiling belongs to the
// delta (GAP-63) - it is applied here, per message, and never to the stored
// total or to the accumulated window.
function statsDelta (value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, 100000);
}

// Whitelist of stat delta keys the worker accepts.
// IMPROVEMENTS-B2: accumulateStatistics() used to accept any key, so a forged or
// buggy sender could grow pending.deltas without bound inside the 5 s window.
//
// The list is a local literal, NOT a read of `globalThis.ssStatCategories`: the
// manifest loads this file as the only background script (no importScripts), so
// core/config-schema.js is not present in this realm and the global is undefined
// here. scripts/verify.ts holds this list to ssStatCategories and to the labels
// content/stats_tracker.js increments, so a new counter still has one
// declaration that all three sides are checked against.
const STAT_DELTA_KEYS = [
  'canvasReads', 'webglCalls', 'audioCalls', 'navigatorReads', 'webrtcCalls',
  'screenReads', 'fontReads', 'timezoneReads', 'sensorReads', 'mediaCodecReads',
  'drmReads', 'geolocationReads', 'touchReads'
];
const STAT_DELTA_KEY_SET = new Set(STAT_DELTA_KEYS);
const MAX_STAT_DELTA_KEYS = STAT_DELTA_KEYS.length;
const MAX_PENDING_ORIGINS = 500;

function accumulateStatistics (data, tabUrl, senderUrl) {
  if (!pendingStats) pendingStats = { deltas: {}, origins: [] };
  const pending = pendingStats;
  if (data && typeof data === 'object') {
    let keyCount = 0;
    for (const key in data) {
      if (!STAT_DELTA_KEY_SET.has(key)) continue;
      if (++keyCount > MAX_STAT_DELTA_KEYS) break;
      const add = statsDelta(data[key]);
      if (add === 0) continue;
      pending.deltas[key] = (Number(pending.deltas[key]) || 0) + add;
    }
  }
  // P2: sender.tab is undefined for messages from the popup/options pages, so
  // a future UI-originated UPDATE_STATS would silently skip this. Fall back to
  // sender.url, and only count http(s) origins: a chrome-extension:// URL is
  // the extension talking to itself, not a protected site. The origin is
  // resolved at flush time, where the pause check is a single read per
  // distinct origin instead of one per message.
  const sourceUrl = tabUrl || senderUrl;
  if (sourceUrl && pending.origins.indexOf(sourceUrl) === -1) {
    // IMPROVEMENTS-B3: cap the pending window so a flood of distinct URLs
    // cannot grow pending.origins without bound before the flush.
    if (pending.origins.length >= MAX_PENDING_ORIGINS) pending.origins.shift();
    pending.origins.push(sourceUrl);
  }
  if (statsFlushTimer === null) {
    statsFlushTimer = setTimeout(function () {
      statsFlushTimer = null;
      flushStatistics().catch(function () { /* reported by applyStatistics */ });
    }, STATS_FLUSH_WINDOW_MS);
  }
}

// Write the pending window, if any. Every caller goes through the stats queue,
// so the read-modify-write stays atomic against a concurrent reset or boot.
function flushStatistics () {
  const pending = pendingStats;
  pendingStats = null;
  if (statsFlushTimer !== null) {
    clearTimeout(statsFlushTimer);
    statsFlushTimer = null;
  }
  if (!pending) return Promise.resolve();
  // BUG-18/BUG-03: the generation this window was accumulated under is captured
  // HERE, when the window is taken, and travels with it. It used to be read
  // inside the queued task - so a reset that ran between capture and execution
  // bumped the generation, the stale window read the NEW number, passed the
  // guard and was applied on top of the zeroed store.
  const generation = statsGeneration;
  return enqueueStats(() => applyStatistics(pending.deltas, pending.origins, generation));
}

async function applyStatistics(deltas, origins, generation?) {
  // `undefined` is a caller that predates the tag (the tests drive this directly):
  // it is treated as "current", which is the untagged behaviour.
  if (typeof generation === 'number' && generation !== statsGeneration) {
    // A reset ran after this window was captured. Its zeroing is the newer
    // answer, so the window is dropped rather than applied over it.
    return;
  }
  try {
    const result = await chrome.storage.local.get(['ss_stats']);
    let stats: Record<string, any> = result.ss_stats || {};

    // Convert Set to Array for storage, then back to Set
    // IMPROVEMENTS-C6: a stored string is iterable, so
    // `new Set("garbage")` produced seven one-character "origins" that were
    // written back and counted. Only an array of strings is a visited-origin
    // record; anything else reads as empty.
    const visitedStats = Array.isArray(stats.sitesProtectedArray)
      ? stats.sitesProtectedArray.filter(function (value) { return typeof value === 'string'; })
      : [];
    let sitesProtected = new Set(visitedStats);

    // Add the current origins to sites protected.
    // IMP-02: this used to add the origin unconditionally, and
    // getProtectedOrigins() then handed every entry of
    // ss_stats.sitesProtectedArray to chrome.browsingData.remove - so a
    // single flush from a site the user had PAUSED put that site on the
    // rotation wipe list and signed them out of it. The array is a record of
    // "origins this profile has visited", not of "origins to wipe", so the
    // pause is honoured here: one definition of the question
    // (originEnabled, the worker's mirror of
    // ssOriginEnabled) decides, and a paused origin never enters the array.
    // IMPROVEMENTS-B1: read ss_site_settings ONCE per flush instead of once per
    // origin. The old isOriginEnabled() helper did a fresh
    // chrome.storage.local.get for every entry, so 20 tabs x 50 origins meant
    // thousands of reads an hour for a map that does not change inside one tick.
    const siteStore = await readSiteSettingsMap();
    for (let i = 0; i < (origins || []).length; i++) {
      let origin = '';
      try {
        const parsed = new URL(origins[i]);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          origin = parsed.origin;
        }
      } catch (_) {
        // Invalid URL, skip
      }
      // IMPROVEMENTS-B5: Set.add() on an existing member keeps its original
      // position, so the cap below used to evict by FIRST-visit order while the
      // comment promised most-recent. delete+add bumps the entry to the end.
      if (origin && originEnabled(siteStore[origin])) {
        sitesProtected.delete(origin);
        sitesProtected.add(origin);
      }
    }

    // P2 BUG-4: cap the visited-origins array so a power user does not bloat
    // chrome.storage.local or the worker's in-memory Set. Keep the most recent
    // MAX_PROTECTED_ORIGINS entries; the Set is rebuilt from the truncated array
    // so older entries are evicted first when the cap is exceeded.
    const MAX_PROTECTED_ORIGINS = 500;
    let sitesArray = Array.from(sitesProtected);
    if (sitesArray.length > MAX_PROTECTED_ORIGINS) {
      sitesArray = sitesArray.slice(sitesArray.length - MAX_PROTECTED_ORIGINS);
      sitesProtected = new Set(sitesArray);
    }

    // Update counters. `total()` only rejects a corrupt stored value and never
    // caps a real one (GAP-63); the per-message ceiling was applied when the
    // delta was accumulated.
    //
    // IP-54: a second helper `add()` was byte-identical to `total()` and was
    // applied to the same operands, so every counter below read as if two
    // different rules were in play. There is one rule - `total()` - and both
    // operands go through it.
    const total = function (v) {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const source = deltas || {};
    stats = {
      sitesProtectedArray: sitesArray,
      sitesProtected: sitesProtected.size,
      totalCanvasReads: total(stats.totalCanvasReads) + total(source.canvasReads),
      totalWebGLCalls: total(stats.totalWebGLCalls) + total(source.webglCalls),
      totalAudioCalls: total(stats.totalAudioCalls) + total(source.audioCalls),
      totalNavigatorReads: total(stats.totalNavigatorReads) + total(source.navigatorReads),
      totalWebRTCCalls: total(stats.totalWebRTCCalls) + total(source.webrtcCalls),
      totalScreenReads: total(stats.totalScreenReads) + total(source.screenReads),
      totalFontReads: total(stats.totalFontReads) + total(source.fontReads),
      totalTimezoneReads: total(stats.totalTimezoneReads) + total(source.timezoneReads),
      totalSensorReads: total(stats.totalSensorReads) + total(source.sensorReads),
      totalMediaCodecReads: total(stats.totalMediaCodecReads) + total(source.mediaCodecReads),
      totalDrmReads: total(stats.totalDrmReads) + total(source.drmReads),
      totalGeolocationReads: total(stats.totalGeolocationReads) + total(source.geolocationReads),
      totalTouchReads: total(stats.totalTouchReads) + total(source.touchReads),
      lastUpdate: new Date().toISOString(),
      lastReset: stats.lastReset || new Date().toISOString()
    };

    await chrome.storage.local.set({ ss_stats: stats });
  } catch (error) {
    console.error('Error updating statistics:', error);
    throw error;
  }
}

async function getStatistics() {
  // IMP-47: the UI reads the record, so the pending window is written first -
  // otherwise the popup could be up to one window behind the pages.
  await flushStatistics();
  const result = await chrome.storage.local.get(['ss_stats']);
  const stats: Record<string, any> = result.ss_stats || {};

  // Ensure sitesProtected is a number.
  // IMPROVEMENTS-L1: the fallback used to trust `sitesProtectedArray.length`
  // blindly, so a stored string answered 7 for "garbage" - the read half of the
  // C6 fix, which only guarded the write.
  if (!stats.sitesProtected && Array.isArray(stats.sitesProtectedArray)) {
    stats.sitesProtected = stats.sitesProtectedArray.length;
  }

  return stats;
}

async function resetStatistics() {
  return enqueueStats(resetStatisticsInner);
}

async function resetStatisticsInner() {
  // IMP-47: a reset drops the pending window with the stored record, or the
  // next flush would resurrect counts from before the reset.
  //
  // BUG-18: and it bumps the generation, so a window that was captured before
  // the reset (and is still waiting its turn in the queue) is dropped by
  // applyStatistics() instead of being applied on top of the zeroed record.
  statsGeneration += 1;
  pendingStats = null;
  if (statsFlushTimer !== null) {
    clearTimeout(statsFlushTimer);
    statsFlushTimer = null;
  }
  await chrome.storage.local.set({
    ss_stats: emptyStats()
  });
}

// ============================================================================
// SITE SETTINGS: ONE WRITE PATH (CORE-02)
// ============================================================================
//
// ss_site_settings is a single key holding a whole map of origins, and it used to
// be read-modify-written from the popup, the Options page and this worker (six
// call sites). A writer that captured its snapshot *before* its await and wrote
// the whole map back afterwards silently reverted any save that landed in
// between - pausing a site from the popup discarded a persona or rotationHours
// edit saved from Options a moment earlier.
//
// Two rules now hold for every writer:
//   1. inside the worker, every read-modify-write runs inside enqueueSiteSettingsWrite();
//   2. outside the worker, nobody writes the key at all: the UIs send
//      SS_UPDATE_SITE_SETTING and this worker merges the change.
//
const SITE_SETTINGS_KEY = 'ss_site_settings';
const SITE_SETTING_PERSONAS = ['auto', 'windows', 'mac', 'linux'];
const SITE_SETTING_ROTATION_HOURS = [0.5, 8760];
const SITE_SETTING_MAX_TEXT = 200;

const siteSettingsQueue = makeSerialQueue();

function enqueueSiteSettingsWrite (task: () => Promise<any>): Promise<any> {
  return siteSettingsQueue(task);
}

// Normalize an origin-shaped string to its bare origin, or '' when it is not a
// real http(s) origin. The runtime matches by page origin, so `example.com/` or
// `chrome-extension://...` must never reach the map.
function normalizeOrigin (value: unknown): string {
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

function isPlainObject (value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// GAP-86: every reader of `ss_site_settings` used to do
// `chrome.storage.local.get(...).then(r => r[SITE_SETTINGS_KEY] || {})` and then
// `Object.assign({}, value)`, which spreads a string into its characters. The
// corrupt value became seven fake origins ("0".."6") that every later reader
// had to filter and that the worker then wrote back. This helper is the one
// place the read is validated: anything that is not a plain object is replaced
// by an empty map, and the first such read is recorded in diagnostics so the
// user can see the key was broken instead of silently pretending the map is
// empty. It is async because the corruption report has to go through the
// diagnostics queue.
// Reported once per worker lifetime: a corrupt key stays corrupt until a write
// repairs it, and every read on the way there would otherwise raise the same
// diagnostic again (the popup, Options and the rotation loop all read the map).
let corruptSiteSettingsReported = false;
async function readSiteSettingsMap (): Promise<Record<string, any>> {
  const result = await chrome.storage.local.get([SITE_SETTINGS_KEY]);
  const raw = result[SITE_SETTINGS_KEY];
  if (isPlainObject(raw)) return Object.assign({}, raw);
  if (!corruptSiteSettingsReported) {
    // IMPROVEMENTS-L5: latch on a report the worker actually stored, so a
    // session that refuses the write retries on the next read instead of
    // staying silent for the worker's lifetime.
    // `reportPageDiagnostics` merges under the diagnostics queue and swallows a
    // write failure, so a broken storage.session cannot stall this read.
    try {
      const reported = await reportPageDiagnostics({
        corruptSiteSettings: String(raw === undefined || raw === null ? '' : raw).slice(0, 120),
        corruptSiteSettingsAt: new Date().toISOString()
      });
      if (diagnosticsStored(reported)) corruptSiteSettingsReported = true;
    } catch (_) { /* best-effort */ }
  }
  return {};
}

// BUG-22: the entry half of the GAP-86 read guard. A valid map can still hold an
// entry that is not an object (a hand-edited store, a partially restored
// profile), and every merge point used to `Object.assign({}, entry)` it - which
// spreads a string into index keys and makes those junk fields permanent state
// of that origin. `entryFor()` refuses such a value and calls this once per
// worker lifetime, so the drop is visible in Diagnostics instead of being a
// silently discarded pause. The first such read wins: later ones describe the
// same replaced entry.
let corruptSiteEntryReported = false;
function reportCorruptSiteEntry (value, origin) {
  if (corruptSiteEntryReported) return;
  corruptSiteEntryReported = true;
  reportPageDiagnostics({
    corruptSiteEntry: String(value === undefined || value === null ? '' : value).slice(0, 120),
    corruptSiteEntryAt: new Date().toISOString()
  }).then(function (reported) {
    // IMPROVEMENTS-L5: latch on a report the worker actually stored, so a
    // session that refuses the write retries on the next read.
    if (!diagnosticsStored(reported)) corruptSiteEntryReported = false;
  }).catch(function () {
    // Best-effort: an unrecordable diagnostic must not stop the merge, and the
    // next read retries.
    corruptSiteEntryReported = false;
  });
  console.warn('[ShapeShift] Discarded a corrupt site-settings entry for', origin);
}

// CORE-02: the merge is only as safe as the values that reach it, and this
// message is accepted from any extension page. Validate every field the storage
// contract in AGENTS.md §6 declares, drop anything else and report what was
// dropped, exactly like ssValidateConfig does for ssConfig.
//
// IMP-11: `noiseOverrides` is the one field with an open key set, and its copy
// used to take every key it was handed and `Object.assign` a nested object
// whole. A message could therefore bloat ss_site_settings without end, or write
// `__proto__` into the clone and set a prototype there - the config path has
// refused those three names since core/config.ts (isSafeConfigKey). The same
// three names are refused here, the key count is capped, and a nested object is
// copied one level deep with the same rules instead of being taken whole.
const UNSAFE_CONFIG_KEYS = ['__proto__', 'constructor', 'prototype'];
const MAX_NOISE_OVERRIDE_KEYS = 32;

// Copy one level of a noiseOverrides container. Scalars are kept, a nested
// object is copied one level with the same rules, and every key refused by
// UNSAFE_CONFIG_KEYS or by the budget is named in `dropped` so the UI can say
// what it discarded instead of silently storing less than it was given.
// `depth` 0 is the container the message named; depth 1 is the one nested level
// a real override uses (`noiseOverrides.geolocation.noiseLevel`), and anything
// object-shaped below that is dropped rather than copied.
function copyNoiseOverrides (value: any, prefix: string, dropped: string[], depth: number) {
  const cleaned: Record<string, any> = {};
  let taken = 0;
  for (const noiseKey in value) {
    const path = prefix + noiseKey;
    if (UNSAFE_CONFIG_KEYS.indexOf(noiseKey) !== -1 || taken >= MAX_NOISE_OVERRIDE_KEYS) {
      dropped.push(path);
      continue;
    }
    const noiseValue = value[noiseKey];
    if (typeof noiseValue === 'number' && Number.isFinite(noiseValue)) {
      cleaned[noiseKey] = noiseValue;
      taken++;
    } else if (typeof noiseValue === 'boolean') {
      cleaned[noiseKey] = noiseValue;
      taken++;
    } else if (isPlainObject(noiseValue) && depth === 0) {
      cleaned[noiseKey] = copyNoiseOverrides(noiseValue, path + '.', dropped, 1);
      taken++;
    } else {
      dropped.push(path);
    }
  }
  return cleaned;
}

function sanitizeSiteSettingUpdate (raw: any) {
  const update: { patch: Record<string, any>; unset: string[]; clear: boolean; dropped: string[] } = { patch: {}, unset: [], clear: false, dropped: [] };
  if (!isPlainObject(raw)) return update;
  if (raw.clear === true) update.clear = true;

  const patch = isPlainObject(raw.patch) ? raw.patch : {};
  for (const key in patch) {
    const value = patch[key];
    if (key === 'enabled') {
      if (typeof value === 'boolean') update.patch.enabled = value;
      else update.dropped.push(key);
    } else if (key === 'reason') {
      if (typeof value === 'string') update.patch.reason = value.slice(0, SITE_SETTING_MAX_TEXT);
      else update.dropped.push(key);
    } else if (key === 'pausedUntil' || key === 'lastRotation') {
      // IMPROVEMENTS-L6: `parsePauseDeadline()` and `ssOriginEnabled()` both
      // accept a finite NUMBER for `pausedUntil` (a legacy or hand-edited
      // store), so refusing one here made the first UI save drop a pause that
      // was being honoured - and, with IMPROVEMENTS-M1, toast success while
      // doing it. The stored shape stays the ISO string the contract names.
      if (typeof value === 'string' && Number.isFinite(Date.parse(value))) update.patch[key] = value;
      else if (key === 'pausedUntil' && typeof value === 'number' && Number.isFinite(value) && Number.isFinite(new Date(value).getTime())) {
        update.patch[key] = new Date(value).toISOString();
      } else update.dropped.push(key);
    } else if (key === 'persona') {
      if (SITE_SETTING_PERSONAS.indexOf(value) !== -1) update.patch.persona = value;
      else update.dropped.push(key);
    } else if (key === 'rotationHours') {
      const hours = Number(value);
      if (Number.isFinite(hours) && hours >= SITE_SETTING_ROTATION_HOURS[0] && hours <= SITE_SETTING_ROTATION_HOURS[1]) {
        update.patch.rotationHours = hours;
      } else {
        update.dropped.push(key);
      }
    } else if (key === 'noiseOverrides') {
      if (!isPlainObject(value)) { update.dropped.push(key); continue; }
      update.patch.noiseOverrides = copyNoiseOverrides(value, key + '.', update.dropped, 0);
    } else {
      update.dropped.push(key);
    }
  }

  if (Array.isArray(raw.unset)) {
    raw.unset.forEach(function (key) {
      if (typeof key === 'string' && key && key.indexOf('.') === -1) update.unset.push(key);
      else update.dropped.push(String(key));
    });
  }
  return update;
}

// Apply one origin's change to the map. `null` deletes the entry: absence means
// "protected", so an entry that only ever said enabled:true is not stored.
//
// BUG-22: GAP-86 fixed a corrupt *map* but never a corrupt *entry*, and
// `Object.assign({}, store[origin] || {}, update.patch || {})` spreads a string
// entry character by character - a pause patch then wrote
// `{"0":"g","1":"a",…,"enabled":false}` back and echoed it as `applied`, making
// seven junk fields permanent state of that origin. `entryFor()` is the one
// guard, applied here and in every other merge point (mutateSiteSetting,
// sweepExpiredPauses, the scheduled write-backs).
function entryFor (store: Record<string, any>, origin: string) {
  const value = store[origin];
  if (value === undefined || value === null) return null;
  if (isPlainObject(value)) return value;
  reportCorruptSiteEntry(value, origin);
  return null;
}

function mergeSiteSetting (store: Record<string, any>, origin: string, update: any) {
  if (update.clear) {
    delete store[origin];
    return null;
  }
  const entry = Object.assign({}, entryFor(store, origin) || {}, update.patch || {});
  (update.unset || []).forEach(function (key) { delete entry[key]; });
  const carriesState = Object.keys(entry).some(function (key) {
    return key !== 'enabled' || entry.enabled === false;
  });
  if (!carriesState) {
    delete store[origin];
    return null;
  }
  store[origin] = entry;
  return entry;
}

// CORE-02: the batch form the UIs use. Every origin in `updates` is merged into
// one fresh read, so a pause in one context and a persona save in another both
// survive regardless of which arrives first.
async function applySiteSettingUpdates (updates: Record<string, any>): Promise<{ applied: Record<string, any>; dropped: string[] }> {
  const normalized: Record<string, any> = {};
  const dropped: string[] = [];
  for (const rawOrigin in updates || {}) {
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) {
      dropped.push(String(rawOrigin));
      continue;
    }
    const clean = sanitizeSiteSettingUpdate(updates[rawOrigin]);
    clean.dropped.forEach(function (key) { dropped.push(origin + ':' + key); });
    // IMPROVEMENTS-M1: GAP-33's all-dropped test compares against the BARE
    // origin, and a field-level refusal only ever pushed `origin + ':' + key` -
    // so a delta whose every field this worker refuses answered `success: true`
    // and the UIs toasted "saved" for a store that was never written. Record the
    // origin itself when nothing survives sanitising.
    if (clean.dropped.length > 0 && !clean.clear && clean.unset.length === 0 && Object.keys(clean.patch).length === 0) {
      dropped.push(origin);
    }
    normalized[origin] = clean;
  }

  return enqueueSiteSettingsWrite(async function () {
    // GAP-86: validated read. A corrupt value used to be spread into junk
    // origins by Object.assign({}, 'garbage') and written back.
    const store = await readSiteSettingsMap();
    const applied: Record<string, any> = {};
    let changed = false;
    for (const origin in normalized) {
      const previous = store[origin];
      applied[origin] = mergeSiteSetting(store, origin, normalized[origin]);
      // IMP-49: a merge that changes nothing does not write. The queue used to
      // re-write the whole map on every request - a toggle that set the value
      // the entry already had, a `clear` for an origin that was not there - so
      // the most common UI action cost a full read-modify-write of a map that
      // can hold 500 origins. The read inside the critical section stays: that
      // is what keeps a concurrent popup/Options edit from being reverted
      // (CORE-02), so it is not replaceable by a snapshot taken earlier.
      if (!sameSiteEntry(previous, applied[origin])) changed = true;
    }
    if (changed) await chrome.storage.local.set({ [SITE_SETTINGS_KEY]: store });
    return { applied, dropped };
  });
}

// IMP-49: two entries are the same when their stored shape is. Used to skip a
// write that would store exactly what is already there.
// IMPROVEMENTS-L2: `null` and `undefined` both mean "absent", so a `clear` for
// an origin that was never in the map used to fall through to `changed = true`
// and rewrite every origin - the opposite of what the comment above claims.
function sameSiteEntry (a: any, b: any) {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

// The single-origin form used by the worker's own paths (rotation timestamps,
// the shortcut toggle). The mutator receives the freshly-read entry and returns
// the next one, or null to delete it.
function mutateSiteSetting (origin: string, mutator: (current: any, store: Record<string, any>) => any) {
  // R3-15: second belt behind the shortcut path. An origin that is not a real
  // http(s) origin must never create a row - the literal `"null"` a privileged
  // page produced is unremovable from Settings -> Sites once it exists.
  if (!normalizeOrigin(origin)) return Promise.resolve(null);
  return enqueueSiteSettingsWrite(async function () {
    const store = await readSiteSettingsMap();
    // BUG-22: the same entry guard the batch merge applies. A string entry used
    // to be assigned straight back and spread on the next merge.
    const previous = entryFor(store, origin);
    const next = mutator(previous, store);
    if (next === null || typeof next === 'undefined') delete store[origin];
    else store[origin] = next;
    // IMP-49: same rule as the batch form - no change, no write.
    if (sameSiteEntry(previous, store[origin])) return store[origin] || null;
    await chrome.storage.local.set({ [SITE_SETTINGS_KEY]: store });
    return store[origin] || null;
  });
}

async function handleSiteSettingUpdate (message: any) {
  const batch = isPlainObject(message.updates);
  const updates: Record<string, any> = {};
  if (batch) {
    for (const origin in message.updates) updates[origin] = message.updates[origin];
  } else {
    const origin = normalizeOrigin(message.origin);
    if (!origin) return { success: false, error: 'invalid origin', code: 'invalid-origin' };
    updates[origin] = { patch: message.patch, unset: message.unset, clear: message.clear === true };
  }
  if (Object.keys(updates).length === 0) return { success: false, error: 'no update supplied', code: 'no-update' };

  const result = await applySiteSettingUpdates(updates);
  // BUG-02: a settings save can add, change or clear a rotationHours schedule,
  // pause or resume an origin, or move pausedUntil. Re-arm from the one path so
  // the one-shot alarm describes the map that was just written. A failed re-arm
  // is reported on the diagnostics channel but does not undo the save.
  await rearmRotationAlarm('site settings');
  // GAP-33: the batch form used to answer `success: true` for a request whose
  // every origin was dropped, so the popup resolved its write as saved, left the
  // switch off and toasted "Protection paused" for a store it never touched
  // (ss_site_settings stayed empty). A batch that applied nothing is a refusal,
  // and it says so with the same code the single-origin form uses.
  const requested = Object.keys(updates);
  if (requested.length > 0 && requested.every((origin) => result.dropped.indexOf(origin) !== -1)) {
    return { success: false, error: 'no protectable origin', code: 'invalid-origin', dropped: result.dropped };
  }
  const response: Record<string, any> = { success: true, dropped: result.dropped, applied: result.applied };
  if (!batch) {
    const origin = normalizeOrigin(message.origin);
    response.origin = origin;
    response.entry = result.applied[origin] || null;
  }
  return response;
}

// IMP-03: the mutators both scheduled per-origin write-backs use. They are two
// because the two write-backs ask different questions, and sharing one made the
// second do nothing:
//
//   * `anchorLastRotation` (R3-12) runs when an origin has `rotationHours` and
//     no usable timestamp. It anchors ONCE and is idempotent - a timestamp that
//     already parses is left exactly as it is, which is also what IMP-49's
//     "unchanged means no write" rule needs.
//   * `stampLastRotation` runs after a rotation has actually happened, so it
//     ALWAYS writes a fresh timestamp. It rebuilds from the entry read inside
//     the settings queue, so a concurrent popup/Options edit survives (BUG-10),
//     and returns `null` for an entry that no longer exists (PROP-16).
function anchorLastRotation (entry) {
  if (!entry) return null;
  const parsed = entry.lastRotation ? Date.parse(entry.lastRotation) : NaN;
  if (entry.lastRotation && Number.isFinite(parsed)) return entry;
  return Object.assign({}, entry, { lastRotation: new Date().toISOString() });
}

function stampLastRotation (entry) {
  if (!entry) return null;
  return Object.assign({}, entry, { lastRotation: new Date().toISOString() });
}

// FEAT-1: the enforcement lives in content/bootstrap.js, which treats a lapsed
// pausedUntil as "not paused". This sweep only tidies storage so a lapsed pause
// does not linger as enabled:false forever and confuse the Sites pane. It is
// deliberately opportunistic (install, startup, salt-guard alarm) rather than a
// dedicated one-minute alarm: a pause must never be enforced by a timer.
// IMP-58: the ONE parser for a pause deadline. `originEnabled()` below and both
// halves of sweepExpiredPauses() each carried their own inline parse, and the
// sweep's copy only accepted a STRING - a pause recorded as a number (which
// core/config.js `ssOriginEnabled` has always understood, and which the
// PROP-12 table test pins) was therefore never swept: the entry stayed
// `enabled: false` for the life of the profile while the predicate that decides
// protection called the site resumed. One parser, three callers, one rule.
//
// Returns the deadline in epoch ms, or null when this entry is not a pause with
// a usable deadline - which covers "no entry", "protection on", and a pause
// whose `pausedUntil` cannot be read (an unparseable deadline stays indefinite
// on purpose: a pause the user asked for is never lifted because a timestamp
// failed to parse).
function parsePauseDeadline (entry: any): number | null {
  if (!entry || typeof entry !== 'object' || entry.enabled !== false) return null;
  const until = entry.pausedUntil;
  let untilMs: any = null;
  if (typeof until === 'number' && Number.isFinite(until)) {
    untilMs = until;
  } else if (typeof until === 'string' && until !== '') {
    const parsed = Date.parse(until);
    if (Number.isFinite(parsed)) untilMs = parsed;
  }
  return untilMs;
}

async function sweepExpiredPauses() {
  // GAP-86: a corrupt map is read as empty here - iterating a string would give
  // it seven fake index-keyed origins to consider (and, on the write half below,
  // to write back).
  const store = await readSiteSettingsMap();
  const now = Date.now();
  // Collect first, write later: BUG-10. The old version mutated the snapshot it
  // had just read and wrote the whole map back, so a popup toggle, a persona
  // edit or a rotation that landed during the sweep was silently reverted.
  const expired: any[] = [];
  Object.keys(store).forEach(function (origin) {
    // BUG-22: `parsePauseDeadline()` already refuses a non-object entry, which
    // is why this path never smeared one - but the write half below
    // `Object.assign()`s the entry it just read, so the guard is applied here
    // too rather than relied on. A corrupt entry is reported by entryFor() when
    // the sweep actually looks at it.
    const until = parsePauseDeadline(entryFor(store, origin));
    if (until === null || until > now) return;
    expired.push(origin);
  });
  if (expired.length === 0) return false;

  // CORE-02: the write half runs inside the shared site-settings queue. The scan
  // above is only a pre-filter; the authoritative re-check happens against a map
  // read inside the critical section, so the sweep cannot interleave with a
  // UI-driven merge or a rotation timestamp write either.
  const changed = await enqueueSiteSettingsWrite(async function () {
    const latest = await readSiteSettingsMap();
    let changed = false;
    expired.forEach(function (origin) {
      // Re-check against the fresh value: the user may have resumed the site or
      // set a new deadline while this sweep was awaiting storage.
      const until = parsePauseDeadline(latest[origin]);
      if (until === null || until > Date.now()) return;
      // BUG-22: the same entry guard as every other merge point. `expired` was
      // only ever populated from a plain object, so this cannot smear one today
      // - it is here so the next reader of this write half cannot either.
      const entry = isPlainObject(latest[origin]) ? latest[origin] : null;
      if (!entry) return;
      // Build a new object rather than deleting in place, so nothing else that
      // holds a reference to the old entry observes a half-swept pause.
      const next = Object.assign({}, entry);
      delete next.pausedUntil;
      delete next.enabled;
      delete next.reason;
      if (Object.keys(next).length === 0) delete latest[origin];
      else latest[origin] = next;
      changed = true;
    });
    if (changed) await chrome.storage.local.set({ ss_site_settings: latest });
    return changed;
  });
  // BUG-02: a lapsed pause makes its origin eligible again (and can make a
  // paused rotationHours schedule the earliest due one). The sweep used to
  // write the entry away and stop, so the alarm stayed cleared and the site
  // silently stopped rotating until the next browser start.
  if (changed) await rearmRotationAlarm('expired pause sweep');
  return changed;
}

// ============================================================================
// AUTOMATIC FINGERPRINT ROTATION
// ============================================================================

// Check if fingerprint should be rotated on startup
async function checkRotateOnStartup(): Promise<void> {
  const result = await chrome.storage.local.get(['ssConfig']);
  const config: Record<string, any> = result.ssConfig || {};

  if (config.rotateOnStartup === true) {
    await rotateFingerprintNow();
  }
}

// ============================================================================
// ROTATION SCHEDULE EVALUATOR (IMP-01)
// ============================================================================
//
// BUG-01/BUG-02/IMP-01: eligibility ("has a valid rotationHours", protected,
// anchored lastRotation, due arithmetic) used to be re-implemented in the
// checker, the alarm setup and the status reply, and the three copies drifted:
// the status advertised paused schedules, the alarm was periodic at half the
// interval while the checker rotated only at a whole one (so real stamping delay
// pushed every rotation to 1.5x the configured interval), and a pause that
// lapsed left no alarm behind. This evaluator is the single pure model: it reads
// no storage, no clock and no globals, and the checker, the alarm setup and the
// status reply all consume its answer.
const ROTATION_ALARM = 'fingerprint-rotation-check';
const ROTATION_MIN_INTERVAL_HOURS = 0.5;
const ROTATION_DEFAULT_INTERVAL_HOURS = 24;
const ROTATION_HOUR_MS = 60 * 60 * 1000;
// A one-shot alarm can fire a hair before its scheduled instant; a due instant
// within this tolerance is treated as due so a few milliseconds of clock skew
// cannot make the checker skip a tick the alarm was armed for.
const ROTATION_DUE_SKEW_MS = 1000;
// An overdue schedule (a rotation that failed, or a per-origin schedule the
// worker refuses) is retried on this cadence instead of spinning on an alarm
// whose `when` is already in the past.
const ROTATION_RETRY_MS = 5 * 60 * 1000;

// Same clamp every consumer has always applied: non-numeric or zero falls back
// to 24 h, and the floor is 30 minutes.
function rotationIntervalHours (value) {
  const n = Number(value);
  const base = Number.isFinite(n) && n !== 0 ? n : ROTATION_DEFAULT_INTERVAL_HOURS;
  return Math.max(ROTATION_MIN_INTERVAL_HOURS, base);
}

/**
 * Evaluate every rotation schedule at one instant.
 * @param {object} config - Stored `ssConfig`.
 * @param {object} siteSettings - Validated `ss_site_settings` map.
 * @param {object} rotationInfo - Validated `ss_rotation_info` record.
 * @param {number} nowMs - Current epoch milliseconds.
 * @returns {object} `{ now, global, origins, nextAlarmAt, corruptLastRotation }`.
 *   `global` is null when auto-rotation is off. Each origin row carries
 *   `eligible` (protected and valid interval), `paused`, `intervalHours`,
 *   `lastRotationMs`, `needsAnchor`, `dueAtMs`, `due` and `nextRotationMs`.
 *   `nextAlarmAt` is the earliest due instant across every active schedule, or
 *   null when nothing is scheduled.
 */
function evaluateRotationSchedule (config, siteSettings, rotationInfo, nowMs) {
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : 0;
  const settings = isPlainObject(siteSettings) ? siteSettings : {};
  const info = isPlainObject(rotationInfo) ? rotationInfo : {};
  let corruptLastRotation: string | null = null;
  const globalLast = parseRotationTime(info.lastRotation);
  if (info.lastRotation && globalLast === null) corruptLastRotation = String(info.lastRotation);
  let global: any = null;
  if (config && config.autoRotateFingerprint) {
    const hours = rotationIntervalHours(config.rotationIntervalHours);
    const intervalMs = hours * ROTATION_HOUR_MS;
    const dueAtMs = globalLast === null ? null : globalLast + intervalMs;
    global = {
      intervalHours: hours,
      intervalMs: intervalMs,
      lastRotationMs: globalLast,
      dueAtMs: dueAtMs,
      // A profile that never recorded a rotation is due now; the countdown
      // still reports "one interval from now" until that rotation is stamped.
      nextRotationMs: (globalLast === null ? now : globalLast) + intervalMs,
      due: globalLast === null || now >= dueAtMs! - ROTATION_DUE_SKEW_MS
    };
  }
  const origins: any[] = [];
  Object.keys(settings).forEach(function (origin) {
    const entry = settings[origin];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    if (entry.rotationHours == null) return;
    // BUG-23: a paused origin is not part of any schedule. `originEnabled()`
    // is the same pause-aware predicate the checker, alarm and status all read.
    const paused = !originEnabled(entry, now);
    const storedHours = Number(entry.rotationHours);
    const valid = Number.isFinite(storedHours);
    const intervalHours = valid ? Math.max(ROTATION_MIN_INTERVAL_HOURS, storedHours) : null;
    const intervalMs = intervalHours === null ? null : intervalHours * ROTATION_HOUR_MS;
    const lastMs = parseRotationTime(entry.lastRotation);
    // R3-12: a missing or unparseable timestamp is anchored ONCE by the checker
    // (never on every tick), and the interval is measured from that anchor.
    const needsAnchor = valid && !paused && lastMs === null;
    const dueAtMs = lastMs === null || intervalMs === null ? null : lastMs + intervalMs;
    origins.push({
      origin: origin,
      eligible: valid && !paused,
      paused: valid && paused,
      intervalHours: intervalHours,
      intervalMs: intervalMs,
      lastRotationMs: lastMs,
      needsAnchor: needsAnchor,
      dueAtMs: dueAtMs,
      due: valid && !paused && lastMs !== null && now >= dueAtMs! - ROTATION_DUE_SKEW_MS,
      nextRotationMs: valid && !paused ? (lastMs === null ? now + intervalMs! : dueAtMs) : null
    });
  });
  let nextAlarmAt: any = null;
  if (global) nextAlarmAt = global.lastRotationMs === null ? now : global.dueAtMs;
  origins.forEach(function (row) {
    if (!row.eligible) return;
    const dueAt = row.lastRotationMs === null ? now : row.dueAtMs;
    if (nextAlarmAt === null || dueAt < nextAlarmAt) nextAlarmAt = dueAt;
  });
  return {
    now: now,
    global: global,
    origins: origins,
    nextAlarmAt: nextAlarmAt,
    corruptLastRotation: corruptLastRotation
  };
}

// Check if scheduled rotation is needed
async function checkAndRotateFingerprint(): Promise<void> {
  const result = await chrome.storage.local.get(['ssConfig', 'ss_rotation_info']);
  const config: Record<string, any> = result.ssConfig || {};
  const checkedInfo = rotationInfoValue(result.ss_rotation_info);
  if (checkedInfo.corrupt) reportCorruptRotationInfo(result.ss_rotation_info);
  const rotationInfo: Record<string, any> = checkedInfo.rotationInfo;
  // IMP-48: the config is read ONCE per tick and handed down. Nothing is cached
  // ACROSS operations: a config the options page has just written has to be seen
  // by the next tick, so the context lives for one operation only.
  const context = { config: config };
  let nowMs = Date.now();
  // GAP-86: a corrupt map reads as empty rather than seven junk origins.
  let siteSettings = await readSiteSettingsMap();
  let schedule = evaluateRotationSchedule(config, siteSettings, rotationInfo, nowMs);
  if (schedule.corruptLastRotation) reportCorruptRotationInfo(schedule.corruptLastRotation);

  // Global scheduled rotation only. Per-origin rotation is independent and
  // must still run when global auto-rotation is off.
  if (schedule.global && schedule.global.due) {
    await rotateFingerprintNow(context);
    // The global rotation may have taken a while; evaluate the per-origin half
    // again from a fresh map and clock so an origin that became due meanwhile
    // is not missed until the next alarm.
    nowMs = Date.now();
    siteSettings = await readSiteSettingsMap();
    schedule = evaluateRotationSchedule(config, siteSettings, rotationInfo, nowMs);
  }

  // FEAT-3: per-origin rotation scheduling. Each origin in ss_site_settings can
  // override the global intervalHours. Origins that are not due are skipped;
  // those that are get rotateOriginSalt() (their salt is overwritten, the tab
  // generation is bumped, and the bfcache guard reloads the tab on next
  // activation). This is independent of the global rotation above.
  for (let i = 0; i < schedule.origins.length; i++) {
    const row = schedule.origins[i];
    // BUG-23/IMP-01: the evaluator already applied originEnabled() and the
    // finite rotationHours clamp, so a paused or invalid origin never reaches
    // the rotation call and the checker cannot disagree with the alarm.
    if (!row.eligible) continue;
    const origin = row.origin;
    if (row.needsAnchor) {
      // IMP-03: through the canonical mutator instead of an open-coded
      // read-merge-set. The R3-12 anchor is idempotent by construction - an
      // entry whose timestamp already parses is returned unchanged and IMP-49's
      // rule skips the write - so a tick that races another anchoring tick
      // cannot move the schedule.
      await mutateSiteSetting(origin, anchorLastRotation).catch(function () { /* reported by the queue */ });
      continue;
    }
    if (!row.due) continue;

    let rotationError: any = null;
    try {
      await rotateOriginSalt(origin, context);
      // CORE-02: the timestamp write happens inside the site-settings queue, so
      // it cannot interleave with a UI-driven merge (and vice versa).
      // BUG-10: the decision used the snapshot taken at tick start, but the
      // merge rebuilds from the entry read inside the critical section and sets
      // only the field this loop owns.
      //
      // IMP-03: the same canonical mutator path as the anchor above, so
      // BUG-22's entry guard and IMP-49's no-op skip exist in one place.
      // `stampLastRotation` always writes a fresh timestamp: the rotation just
      // happened.
      await mutateSiteSetting(origin, stampLastRotation).catch(function () { /* reported by the queue */ });
    } catch (e) {
      rotationError = e;
    }
    if (rotationError) {
      console.error('[ShapeShift Rotation] Per-origin rotation failed for', origin, rotationError);
      // SHAPE-24: this used to be console-only, so a site whose scheduled
      // rotation never happens showed an interval and an armed alarm while
      // Diagnostics stayed green. A scheduled failure is a worker failure.
      await reportWorkerError('per-origin rotation ' + origin, rotationError);
      // With per-origin fingerprints off, rotateOriginSaltInner refuses EVERY
      // call with this code, so continuing would report one identical failure
      // per origin on every tick. One report is the whole story.
      if (rotationError.code === 'per-origin-disabled') break;
    }
  }
}

// CORE-16: create-or-replace an alarm and skip the write when the period is
// already right. Never clear first: an eviction between clear and create would
// leave the profile with no alarm until the next install or browser start.
async function ensurePeriodicAlarm (alarmName: string, periodInMinutes: number): Promise<void> {
  const existing = typeof chrome.alarms.get === 'function' ? await chrome.alarms.get(alarmName) : null;
  if (existing && existing.periodInMinutes === periodInMinutes) return;
  await chrome.alarms.create(alarmName, { periodInMinutes });
}

// The currently armed rotation alarm, or null when none is armed (or the host
// has no alarms.get). CORE-16: read-only lookup used for idempotent re-arming
// and for the status reply's `alarmArmed`.
async function getRotationAlarm (): Promise<any> {
  if (!chrome.alarms || typeof chrome.alarms.get !== 'function') return null;
  try {
    return await chrome.alarms.get(ROTATION_ALARM);
  } catch (_) {
    return null;
  }
}

// BUG-01: the rotation alarm is ONE-SHOT and armed at the earliest due instant
// the evaluator computed, not periodic at some fraction of the interval.
//
// The old alarm fired every interval/2 while the checker only rotated once
// `now - lastRotation >= interval`; because `lastRotation` is stamped a few
// milliseconds AFTER the alarm fires, the next boundary tick saw
// `interval − δ` and skipped, so the rotation landed on the third half-tick -
// 1.5x the configured interval. A one-shot alarm at the exact due instant makes
// eligibility and the armed alarm agree: when it fires the schedule is due, the
// rotation stamp moves `lastRotation` to the stamping time, and the re-arm after
// the tick targets `lastRotation + interval` again.
//
// CORE-16: create-or-replace in place and skip the write when the alarm already
// points at this instant. Never clear first: an eviction between clear and
// create would leave the profile with no alarm until the next install/start.
async function ensureOneShotAlarm (alarmName: string, when: number, existing): Promise<void> {
  if (existing && existing.periodInMinutes === undefined && existing.scheduledTime === when) return;
  await chrome.alarms.create(alarmName, { when });
}

// Setup the one-shot alarm for the next due rotation, or clear it when no
// schedule has work. BUG-02: every eligibility change routes here through
// rearmRotationAlarm() (settings update, shortcut toggle, expired-pause sweep,
// each rotation, and the startup/install paths), so a schedule that becomes
// eligible after a pause lapses cannot be left with no wake-up.
async function setupRotationAlarm(): Promise<void> {
  const result = await chrome.storage.local.get(['ssConfig', 'ss_rotation_info']);
  const config: Record<string, any> = result.ssConfig || {};
  const checkedInfo = rotationInfoValue(result.ss_rotation_info);
  if (checkedInfo.corrupt) reportCorruptRotationInfo(result.ss_rotation_info);
  // GAP-86: a corrupt map reads as empty rather than seven junk origins.
  const siteSettings = await readSiteSettingsMap();
  const now = Date.now();
  // IMP-01: one evaluator decides the due instants for the checker, the alarm
  // and the status reply, paused-origin filtering included.
  const schedule = evaluateRotationSchedule(config, siteSettings, checkedInfo.rotationInfo, now);
  if (schedule.corruptLastRotation) reportCorruptRotationInfo(schedule.corruptLastRotation);
  const existing = await getRotationAlarm();
  if (schedule.nextAlarmAt === null) {
    // CORE-16: the ONLY case that clears. An alarm for a schedule that no longer
    // exists must not survive, but a live schedule must never be dropped.
    if (existing || !chrome.alarms || typeof chrome.alarms.get !== 'function') {
      await chrome.alarms.clear(ROTATION_ALARM);
    }
    return;
  }
  // A due instant in the past (overdue retry, or a rotation that just failed)
  // is retried on a bounded cadence rather than spinning an alarm in the past.
  const when = schedule.nextAlarmAt > now ? schedule.nextAlarmAt : now + ROTATION_RETRY_MS;
  await ensureOneShotAlarm(ROTATION_ALARM, when, existing);
}

// BUG-02: the one worker-owned re-arm path. A failure to arm the alarm is a
// worker failure (reported on the diagnostics channel) but never undoes the
// change that triggered it.
async function rearmRotationAlarm (where: string): Promise<void> {
  try {
    await setupRotationAlarm();
  } catch (error) {
    await reportWorkerError(where + ' alarm re-arm', error).catch(function () { /* reporter failed */ });
  }
}

// Listen for alarm
chrome.alarms.onAlarm.addListener((alarm) => guardListener('onAlarm', async () => {
  if (alarm.name === ROTATION_ALARM) {
    try {
      await checkAndRotateFingerprint();
    } finally {
      // BUG-01: the one-shot alarm is re-armed after EVERY tick at the new
      // earliest due instant, whether the tick rotated, anchored, failed, or
      // found nothing due (another schedule moved while this one fired).
      await rearmRotationAlarm('rotation check');
    }
  } else if (alarm.name === SALT_GUARD_ALARM) {
    await sweepExpiredPauses();
    await reloadStaleTabs();
  }
}));

// A1: the http(s) origins the extension actually protects. Used to scope
// chrome.browsingData.remove (a call with no `origins` filter wipes the entire
// profile) and to keep a per-origin wipe from touching anything else. Only
// web origins are returned: an entry can be a bare origin string written by the
// UI, so each candidate is re-parsed and normalized.
//
// IMP-02: "protected" is a property of the origin, not of the list it came
// from. This used to union every key of ss_site_settings with
// ss_stats.sitesProtectedArray and wipe all of them, so an origin the user had
// explicitly paused (`{ enabled: false }`) lost its cookies, localStorage and
// IndexedDB on the next rotation - the opposite of what the pause asks for.
// Every candidate is now filtered through originEnabled(), the worker's mirror
// of ssOriginEnabled, which is the one definition of the question (AGENTS.md
// §6: absence of an entry means protected, a pause is explicit, and a pause
// whose `pausedUntil` has lapsed counts as resumed).
async function getProtectedOrigins(): Promise<string[]> {
  const result = await chrome.storage.local.get(['ss_stats']);
  const stats: Record<string, any> = result.ss_stats || {};
  // GAP-86: `Object.keys('garbage')` answers '0'..'6'; the validated read makes
  // a corrupt map contribute nothing instead of seven unparseable candidates.
  const siteSettings = await readSiteSettingsMap();
  const candidates: Set<string> = new Set();
  const fromStats = Array.isArray(stats.sitesProtectedArray) ? stats.sitesProtectedArray : [];
  fromStats.forEach(function (o) { if (typeof o === 'string') candidates.add(o); });
  Object.keys(siteSettings).forEach(function (o) { candidates.add(o); });
  const origins: string[] = [];
  candidates.forEach(function (candidate) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const origin = parsed.origin;
        // The map is keyed by origin, but a hand-edited or legacy entry can be
        // keyed by the un-normalized string the candidate came from, so both
        // spellings are consulted before the origin is called protected.
        const entry = siteSettings[origin] === undefined
          ? siteSettings[candidate]
          : siteSettings[origin];
        if (!originEnabled(entry)) return;
        origins.push(origin);
      }
    } catch (_) {
      // Not a parseable URL: never hand it to browsingData.
    }
  });
  return origins;
}

// Round 6 (N): rotateFingerprintNow() and rotateOriginSalt() both do a
// read-modify-write of ss_rotation_info, and both can run from two triggers at
// once (the alarm plus "Generate new identity", or two origins in one sweep).
// Two concurrent read-modify-writes lose a rotationCount increment, so the whole
// rotation runs through one promise chain - the same pattern
// bumpSaltGeneration() already uses.
const rotationQueue = makeSerialQueue();

function enqueueRotation(task: () => Promise<any>): Promise<any> {
  return rotationQueue(task);
}

// BUG-04: the salt keys a rotation has to drop are the keys that ACTUALLY exist,
// not the ones derivable from ss_site_settings + ss_stats.sitesProtectedArray.
// A per-origin rotation writes `ss_salt:<origin>` for an origin that may have no
// settings row and may never have reported a read, so the old derived list left
// that override behind and core/salts.js kept serving it after a global
// rotation. `storage.local.getKeys()` names the whole area without reading its
// values; hosts that predate it fall back to `get(null)`. Both see every salt,
// including the ones the profile has no record of.
async function collectSaltKeys () {
  let localKeys: any = null;
  if (chrome.storage.local && typeof chrome.storage.local.getKeys === 'function') {
    const keys = await chrome.storage.local.getKeys();
    if (Array.isArray(keys)) localKeys = keys;
  }
  if (localKeys === null) {
    const all = await chrome.storage.local.get(null);
    localKeys = all && typeof all === 'object' ? Object.keys(all) : [];
  }
  const saltKeys: any[] = [];
  localKeys.forEach(function (key) {
    if (typeof key !== 'string') return;
    if (key !== 'ss_salt' && key.indexOf('ss_salt:') !== 0) return;
    if (saltKeys.indexOf(key) === -1) saltKeys.push(key);
  });
  // The rotation always mints a replacement install salt after removing the
  // old ones; including the key unconditionally keeps that contract explicit
  // even on a profile that never stored one.
  if (saltKeys.indexOf('ss_salt') === -1) saltKeys.push('ss_salt');
  return saltKeys;
}

// Perform fingerprint rotation
async function rotateFingerprintNow(context?) {
  return enqueueRotation(function () { return rotateFingerprintNowInner(context); });
}

async function rotateFingerprintNowInner(context?) {
  try {
    // Generate new salt (removes the old ones, forcing regeneration). Salts are
    // stored per origin ("ss_salt:<origin>"), so every salt key must go:
    // removing only the legacy "ss_salt" would rotate nothing at all.
    //
    // IMP-46: the key list used to come from `get(null)` - the whole of
    // chrome.storage.local, config and counters included, to find a handful of
    // key NAMES. It is derivable from what the profile records about the origins
    // it knows (see collectSaltKeys).
    const saltKeys = await collectSaltKeys();
    await chrome.storage.local.remove(saltKeys);
    // IMP-65: a rotation used to leave storage with NO install salt at all and
    // rely on the next SS_GET_SALT to re-mint one. Every frame that asked in
    // between was answered from the single-flight cache - the pre-rotation salt
    // - so the page kept the identity the user had just rotated away from, and a
    // rotation that ran while no page was open left an empty key behind. Mint
    // the replacement here, inside the same critical section that removed the
    // old one, and drop the cached answer so the next ask reads it.
    await chrome.storage.local.set({ ss_salt: randomSaltHex() });
    invalidateInstallSalt();

    // Feature 5.4: advance the generation so every already-stamped tab counts
    // as stale and is reloaded once it is next activated (see the salt guard
    // below). The stamp is what makes a bfcache restore detectable at all.
    await bumpSaltGeneration();

    // Update rotation info. BUG-21: the count is coerced to a number before it
    // is incremented; FEAT-02: the per-origin fields ride along through the one
    // writer, which also keeps the fields this build does not know about.
    // BUG-06: validated read, so a string/array stored at this key is reported
    // and replaced by the write below instead of being spread into index keys.
    const rotationInfo = await readRotationInfo();

    await writeRotationInfo(rotationInfo, {
      lastRotation: new Date().toISOString(),
      rotationCount: rotationCountValue(rotationInfo, 'rotationCount') + 1
    });

    // BUG-01/BUG-02: a manual rotation moves the global schedule's anchor, so
    // the one-shot alarm must target the new due instant instead of the one it
    // was armed for before the click.
    await rearmRotationAlarm('manual rotation');

    console.log('[ShapeShift Rotation] Fingerprint rotated successfully');

    // Both side effects are opt-in (Security 3): a background rotation used to
    // reload every open tab and raise an OS notification unconditionally, which
    // is invasive and impossible to decline. Read the switches here rather than
    // at the call sites so every rotation path honours them.
    // IMP-48: the tick that called this already holds the config.
    const cfg: Record<string, any> = context && context.config
      ? context.config
      : (await chrome.storage.local.get(['ssConfig'])).ssConfig || {};

    // Session coherence: a rotation that changes every
    // fingerprint surface but leaves the site's cookies and storage in place
    // presents a brand-new device on an unchanged session - the classic
    // session-hijacking pattern Cloudflare challenges. When the user opts in
    // (clearSiteDataOnRotation), wipe the browsable data for the origins we
    // protect so the new identity also gets a new session. This logs the user
    // out of those sites, which is why it is off by default and warned about
    // in the Options copy.
    if (cfg.clearSiteDataOnRotation === true) {
      try {
        if (!chrome.browsingData || typeof chrome.browsingData.remove !== 'function') {
          throw new Error('browsingData permission not granted');
        }
        // A1: this call used to pass only `originTypes: { unprotectedWeb: true }`,
        // which means "every site in the profile". One opt-in rotation therefore
        // signed the user out of every service and dropped the whole HTTP cache,
        // while the Options copy promises a wipe scoped to the pages ShapeShift
        // protects. Build the explicit origin list instead and never include
        // `cache` - the shared HTTP cache is not a per-origin resource.
        const protectedOrigins = await getProtectedOrigins();
        if (protectedOrigins.length > 0) {
          await chrome.browsingData.remove({
            // `since: 0` clears everything, not just recent history: a
            // cf_clearance cookie from months ago is exactly the token we need
            // gone.
            since: 0,
            origins: protectedOrigins as [string, ...string[]]
          }, {
            cookies: true,
            localStorage: true,
            indexedDB: true,
            cacheStorage: true,
            serviceWorkers: true
          });
        }
      } catch (e) {
        // browsingData can be unavailable on some builds; a failed wipe must
        // not abort the rest of the rotation.
        console.warn('[ShapeShift Rotation] Site-data wipe failed:', e);
      }
    }

    // Reload open http(s) tabs so they pick up the new identity. Only the pages
    // the extension actually protects are touched; chrome:// and other
    // privileged surfaces are left alone.
    //
    // Session coherence: the default scope is 'active' - only the focused tab of
    // each window. Reloading every tab made a single rotation look like a
    // hundred simultaneous device changes to every site the user had open, and
    // the salt guard would have reloaded them again on next activation. Users
    // who want the old behaviour can set rotationReloadScope to 'all'.
    if (cfg.reloadTabsOnRotation === true) {
      const reloadScope = cfg.rotationReloadScope === 'all' ? 'all' : 'active';
      const tabs = reloadScope === 'all'
        ? await chrome.tabs.query({})
        : await chrome.tabs.query({ active: true });
      const reloadable = tabs.filter((tab) => typeof tab.id === 'number' && isReloadable(tab.url));
      await reloadTabsWithConcurrency(reloadable);
    }

    // Send notification
    if (cfg.notifyOnRotation !== false) {
      try {
        await chrome.notifications.create(ROTATION_NOTIFICATION_ID, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('images/icon128.png'),
          title: 'Fingerprint Rotated',
          message: 'Your browser fingerprint has been automatically rotated.',
          priority: 1
        });
      } catch (_) {
        // Notifications might not be available
      }
    }
  } catch (error) {
    console.error('[ShapeShift Rotation] Failed to rotate fingerprint:', error);
    // A2: the catch used to swallow the error, so the promise always resolved,
    // ROTATE_NOW always answered { success: true }, and the popup/Options local
    // fallback (keyed on `!rotated`) could never run. A failed salt removal then
    // looked exactly like a successful rotation. Rethrow so the message router
    // reports the truth.
    throw error;
  }
}

// P2 IMP-4: per-origin identity rotation. Remove only the salt for the given
// origin so the page-visible fingerprint changes on the next load while every
// other site keeps its existing identity. The per-tab generation stamp is also
// bumped so the bfcache staleness guard reloads the tab. This reuses the same
// salt-key naming convention as salts.js ("ss_salt:<origin>") and the same
// bumpSaltGeneration() guard as the full rotation path, but skips the global
// salt wipe, the browsing-data clear, and the bulk tab reload.
async function rotateOriginSalt(origin, context?) {
  if (!origin) throw new Error('No origin provided for rotation');
  // N (round 6): serialised through the same chain as the global rotation, so
  // the two can never interleave their read-modify-writes.
  return enqueueRotation(function () { return rotateOriginSaltInner(origin, context); });
}

async function rotateOriginSaltInner(origin: string, context?): Promise<void> {

  // CORE-06: the salt key depends on the live config. With per-origin
  // fingerprints OFF the whole profile shares ONE salt under `ss_salt`, so
  // removing `ss_salt:<origin>` changed nothing at all while the handler bumped
  // the generation, reloaded tabs and answered { success: true }. There is no
  // honest per-origin rotation in that mode (rotating this site means rotating
  // every site), so fail explicitly with a code the UI can explain instead of
  // reporting a rotation that never happened.
  // IMP-48: the per-origin sweep already read the config for the whole tick.
  const storedConfig: Record<string, any> = context && context.config
    ? context.config
    : (await chrome.storage.local.get(['ssConfig'])).ssConfig || {};
  if (storedConfig.perOriginFingerprint === false) {
    const error = new Error('Per-origin rotation needs per-origin fingerprints - use "Generate new identity" instead') as Error & { code: string };
    error.code = 'per-origin-disabled';
    throw error;
  }

  // A3: the generation counter is global, so bumping it makes EVERY stamped tab
  // stale - the guard would then reload the whole browser (and every unrelated
  // tab on its next activation) although only one origin changed identity. Stamp
  // every tab that is NOT at this origin up to the new generation straight away,
  // which leaves exactly the rotated origin's tabs behind: they are the only
  // ones that still hold a seed derived from the removed salt.
  //
  // CORE-01: "every tab not at this origin" was the bug. A global rotation made
  // every tab stale but left it un-reloaded (reloadTabsOnRotation defaults to
  // false), and the next per-origin rotation then blanket-stamped all of them at
  // the NEW generation - permanently cancelling the earlier rotation for every
  // tab at another origin, which kept the pre-rotation persona forever. A tab is
  // only re-stamped when its stamp is still current (>= the generation before
  // this bump); one that was already stale stays stale.
  const previousGen = await getSaltGeneration();
  const saltKey = 'ss_salt:' + origin;
  // CORE-14: a per-origin salt is now DERIVED from the install salt, so removing
  // the key would regenerate exactly the same value and rotate nothing. A
  // rotation writes an explicit override instead; core/salts.js prefers a
  // stored salt over the derivation, so this origin - and only this origin -
  // moves to a new identity on its next load.
  await chrome.storage.local.set({ [saltKey]: randomSaltHex() });
  // FEAT-02: the per-origin path recorded nothing, so `ROTATE_ORIGIN` answered
  // `success: true` while "identities rotated" and the recorded date stayed
  // unchanged - the counters under-reported half of the rotations the product
  // performs. It gets its own count (the global `lastRotation` still drives the
  // global schedule, so a per-origin rotation must not move it) plus the date of
  // the last per-origin rotation. This runs inside the rotation queue and does
  // not await between the read and the write, so it cannot lose the pair with a
  // concurrent global rotation.
  // BUG-06: validated read; a corrupt record is reported and replaced by the
  // write below rather than spread into index keys.
  const rotationInfo = await readRotationInfo();
  await writeRotationInfo(rotationInfo, {
    perOriginRotationCount: rotationCountValue(rotationInfo, 'perOriginRotationCount') + 1,
    lastOriginRotation: new Date().toISOString()
  });
  const nextGen = await bumpSaltGeneration();
  const allTabs = await chrome.tabs.query({});
  const stampKeys = allTabs
    .filter(function (t) { return typeof t.id === 'number'; })
    .map(function (t) { return TAB_STAMP_PREFIX + t.id; });
  const existingStamps = stampKeys.length > 0 ? await chrome.storage.session.get(stampKeys) : {};
  // IMP-64: this used to be an object keyed by the stamp key whose value was the
  // tab id, so the key was only ever a container for the id and every reader had
  // to know that `tabStamps[key]` was a tab id rather than a stamp. The pair is
  // kept as a pair.
  const tabStamps: any[] = [];
  let rotatedTabs = 0;
  let preservedStale = 0;
  // B05: a frame of the rotated origin can live inside a tab whose top-level
  // URL is a different origin. Ask every frame for its origin and stamp that
  // whole tab stale so the embedded frame reloads with the new salt too.
  async function tabContainsOrigin (tabId: number): Promise<boolean> {
    try {
      const frames = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          try { return location.origin; } catch (_) { return ''; }
        }
      });
      return frames.some((frame) => frame && frame.result === origin);
    } catch (_) {
      return false;
    }
  }
  for (const t of allTabs) {
    if (typeof t.id !== 'number') continue;
    let tabOrigin = '';
    try { tabOrigin = t.url ? new URL(t.url).origin : ''; } catch (_) { tabOrigin = ''; }
    const containsOrigin = tabOrigin === origin || await tabContainsOrigin(t.id);
    if (containsOrigin) { rotatedTabs++; continue; }
    const stamp = existingStamps ? existingStamps[TAB_STAMP_PREFIX + t.id] : undefined;
    // Already stale from an earlier rotation: re-stamping it at the new
    // generation would silently declare a document current that never picked up
    // the earlier identity.
    if (typeof stamp === 'number' && stamp < previousGen) { preservedStale++; continue; }
    tabStamps.push({ key: TAB_STAMP_PREFIX + t.id, tabId: t.id });
  }
  // PROP-11: these stamps used to go out as one bare
  // `chrome.storage.session.set(tabStamps)` - outside the per-tab queueTabStamp
  // chain that exists (BUG-11) to stop a stale write landing after a newer one.
  // A tab whose SS_TAB_READY write was already in flight kept its OLD stamp when
  // the report landed last, so `isTabStale()` fired for an unrelated tab on its
  // next activation and the user's page was reloaded for a rotation that never
  // touched it. Each stamp now goes through that tab's own chain, and the value
  // it writes is re-read inside the critical section so a report that queued
  // AHEAD of this write is honoured instead of overwritten.
  const stampWrites: any[] = [];
  tabStamps.forEach(function (target) {
    stampWrites.push(queueTabStamp(target.tabId, async function () {
      const fresh = await chrome.storage.session.get([target.key]);
      const current = fresh ? fresh[target.key] : undefined;
      // PROP-11 (same rule as the snapshot above): a tab that is already stale
      // from an earlier rotation must stay stale - stamping it here would
      // cancel the identity change it never picked up.
      if (typeof current === 'number' && current < previousGen) return;
      await chrome.storage.session.set({ [target.key]: nextGen });
    }));
  });
  if (stampWrites.length > 0) {
    await Promise.all(stampWrites);
  }
  console.log('[ShapeShift Rotation] Per-origin rotation stamped', rotatedTabs, 'stale tab(s) at', origin,
    '- left', preservedStale, 'tab(s) stale from an earlier rotation');

  console.log('[ShapeShift Rotation] Per-origin salt rotated for:', origin);
}

// Get rotation status (for UI)
async function getRotationStatus(): Promise<Record<string, any>> {
  const result = await chrome.storage.local.get(['ssConfig', 'ss_rotation_info']);
  const config: Record<string, any> = result.ssConfig || {};
  const checkedInfo = rotationInfoValue(result.ss_rotation_info);
  if (checkedInfo.corrupt) reportCorruptRotationInfo(result.ss_rotation_info);
  const rotationInfo: Record<string, any> = checkedInfo.rotationInfo;
  // GAP-86: validated read, so a corrupt key cannot list junk origins here.
  const siteSettings = await readSiteSettingsMap();
  // IMP-01: the status consumes the same pure evaluator as the checker and the
  // alarm, so a paused origin cannot be advertised as the next schedule and the
  // countdown and the armed due instant cannot drift.
  const schedule = evaluateRotationSchedule(config, siteSettings, rotationInfo, Date.now());
  if (schedule.corruptLastRotation) reportCorruptRotationInfo(schedule.corruptLastRotation);
  const alarmArmed = (await getRotationAlarm()) !== null;

  // SHAPE-22: the check is armed when EITHER schedule has work and the checker
  // rotates per-origin schedules with global auto-rotation off, so report the
  // shortest ELIGIBLE per-origin schedule instead of hiding the section.
  let perOriginHours = Infinity;
  let perOriginNext: number | null = null;
  for (let i = 0; i < schedule.origins.length; i++) {
    const row = schedule.origins[i];
    // BUG-02: paused origins are listed in `origins` with their own flag, but
    // they never drive the summary or the next-alarm answer.
    if (!row.eligible || row.intervalHours === null) continue;
    if (row.intervalHours >= perOriginHours) continue;
    perOriginHours = row.intervalHours;
    // R3-12: a missing timestamp is anchored ONCE by checkAndRotateFingerprint()
    // on its next tick, and the origin is due one full interval after that
    // anchor - so `now + interval` is the honest "not before" answer.
    perOriginNext = row.nextRotationMs;
  }

  if (!config.autoRotateFingerprint) {
    if (!Number.isFinite(perOriginHours) || perOriginNext === null) {
      // Round 7 (P-1): `rotateOnStartup` is a THIRD way this engine replaces
      // identities - checkRotateOnStartup() calls rotateFingerprintNow() on
      // every browser start when it is true - and it used to fall through to
      // the "nothing is armed" answer. The popup then hid the whole schedule
      // strip and the Identity pane printed "Automatic rotation is off" while
      // the identity was replaced on every launch, so the UI actively lied
      // about the one mode the user had enabled.
      //
      // A startup rotation has no next-fire time (the next one is the next
      // browser start, which the worker cannot date), so it is reported with
      // `nextRotation: null` and `source: 'startup'`.
      if (config.rotateOnStartup === true) {
        return {
          enabled: true,
          source: 'startup',
          nextRotation: null,
          ...rotationMeta(rotationInfo),
          rotateOnStartup: true,
          ...rotationScheduleExtras(schedule, alarmArmed)
        };
      }
      return {
        enabled: false,
        nextRotation: null,
        ...rotationMeta(rotationInfo),
        ...rotationScheduleExtras(schedule, alarmArmed)
      };
    }
    return rotationStatus('per-origin', perOriginHours, new Date(perOriginNext).toISOString(), rotationInfo, config.rotateOnStartup, schedule, alarmArmed);
  }

  // Keep the status countdown consistent with the due instant that drives it.
  const global = schedule.global;
  return rotationStatus('global', global.intervalHours, new Date(global.nextRotationMs).toISOString(), rotationInfo, config.rotateOnStartup, schedule, alarmArmed);
}

// ============================================================================
// SALT-CHANGE GUARD (Feature 5.4)
//
// A tab restored from the back/forward cache is NOT re-executed: its content
// scripts keep the hooks and the seed they were given on the original load, so
// after a rotation that tab still advertises the previous identity. Nothing
// noticed, because no navigation event fires on a bfcache restore.
//
// The guard stamps every completed tab load with the salt generation that was
// current at that moment (storage.session, per browser session) and compares it
// again when the tab is activated and when the periodic alarm fires. A tab
// whose stamp is older than the live generation is reloaded so it re-derives
// the new identity.
// ============================================================================
// Mirrors HEX_SALT_RE in core/salts.js: 32..128 hex digits. Kept as a function
// so every reader of a stored salt can apply the same rule (round 6, IMP-02).
// IP-03: the upper bound is part of the contract - an oversized value is a
// corruption, not an identity root - so the two literals must stay identical.
const SALT_HEX_RE = /^[0-9a-f]{32,128}$/i;
function isValidSaltHex (value) {
  return typeof value === 'string' && SALT_HEX_RE.test(value);
}

// IMP-65: the single-flight answer to "what is the install salt?".
//
// Every frame of every page asks on load, so this is the hottest message the
// router takes. It used to be queued behind the rotation chain: a rotation that
// is reloading tabs made every frame that was waiting ask again, and each of
// those waits started another turn of the same queue. One promise per worker
// lifetime collapses the burst into one storage read; a failed attempt is
// dropped from the cache so the next frame retries instead of inheriting a
// rejected promise forever.
let installSaltRequest: any = null;

// BUG-19: single-flight is not enough on its own - the READ also has to be
// outside the rotation queue. A rotation legitimately takes longer than the 2 s
// a content script waits (a sequential `await chrome.tabs.reload` per tab plus
// `browsingData.remove`), so a read queued behind it timed out and
// core/salts.js minted a page-local salt: the second writer CORE-14b exists to
// eliminate, and one document derived a different identity than the rotation had
// chosen. The read is a plain storage read now; only create/repair takes the
// rotation queue, which is the only critical section that removes salt keys.
//
// The generation guards the other direction: a read that started before a
// rotation wrote the new salt must not cache the value it read and serve it for
// the rest of the worker's lifetime.
let installSaltGeneration = 0;

// Called whenever a rotation changes the stored salt, so the next SS_GET_SALT
// re-reads storage instead of replaying the cached promise.
function invalidateInstallSalt () {
  installSaltGeneration += 1;
  installSaltRequest = null;
}

function getInstallSalt () {
  if (!installSaltRequest) {
    const generation = installSaltGeneration;
    const request = readStoredInstallSalt().then(function (stored) {
      // B06: the generation can change while the storage read is in flight.
      // Re-check after the await so a pre-rotation value is never cached or
      // returned for a later request.
      if (installSaltGeneration !== generation) return getInstallSalt();
      if (stored) return { success: true, salt: stored };
      return repairInstallSalt();
    }).catch(function (error) {
      // A failed attempt is dropped from the cache so the next frame retries
      // instead of inheriting a rejected promise forever.
      if (installSaltRequest === request) installSaltRequest = null;
      throw error;
    });
    // Only publish the promise while it still describes the current salt: a read
    // that spanned a rotation re-reads against the new generation instead of
    // caching the pre-rotation salt.
    installSaltRequest = generation === installSaltGeneration ? request : null;
    return request;
  }
  return installSaltRequest;
}

// The plain read. A stored salt that is not 32+ hex digits is unusable and
// falls through to the repair path below.
async function readStoredInstallSalt () {
  const stored = await chrome.storage.local.get(['ss_salt']);
  return isValidSaltHex(stored && stored.ss_salt) ? stored.ss_salt : null;
}

// The create/repair half, in the rotation queue because that is the only
// critical section that removes salt keys. The re-read inside the queue is what
// makes two concurrent repairs one write: the second one finds the first one's
// salt and hands it back instead of minting a second identity root.
function repairInstallSalt () {
  return enqueueRotation(async function () {
    const stored = await chrome.storage.local.get(['ss_salt']);
    if (isValidSaltHex(stored && stored.ss_salt)) return { success: true, salt: stored.ss_salt };
    const corrupt = stored ? stored.ss_salt : undefined;
    const salt = randomSaltHex();
    await chrome.storage.local.set({ ss_salt: salt });
    if (corrupt !== undefined && corrupt !== null) {
      const label = typeof corrupt === 'string' ? corrupt.slice(0, 80) : typeof corrupt;
      await updateDiagnostics(function (current) {
        if (!current.corruptSalt) {
          current.corruptSalt = label;
          current.corruptSaltAt = new Date().toISOString();
        }
        return current;
      });
    }
    return { success: true, salt: salt };
  });
}

// IMPROVEMENTS-C4: the single-flight promise above used to be invalidated only
// by this worker's own rotation. A salt written by anyone else - the page
// fallback in core/salts.js, the popup's local "generate new identity", a
// profile restore - therefore left the worker answering the OLD salt for the
// rest of its lifetime, and two tabs of one origin derived different personas
// from one store. Any local write to `ss_salt` drops the promise; the next
// SS_GET_SALT re-reads storage.
if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged &&
    typeof chrome.storage.onChanged.addListener === 'function') {
  chrome.storage.onChanged.addListener(function (changes, areaName) {
    if (areaName && areaName !== 'local') return;
    if (!changes || !changes.ss_salt) return;
    invalidateInstallSalt();
  });
}

// CORE-14b (round 6): the answered salt used to be any truthy string, and
// core/salts.js rejects an answer that is not 32+ hex digits and falls back to
// createSalt() - a page-context write. A corrupt or legacy salt (a hand-edited
// store, a partially restored profile, the one-shot migrate) therefore became
// one salt PER FRAME: the top document and its iframes derived from different
// roots inside a single page, which is the parent/child contradiction the
// single-writer rule above exists to prevent. That validation and its
// corruption report live in repairInstallSalt() (BUG-19 split the read from the
// create/repair so a valid stored salt can answer while a rotation is in
// flight).

// 128 bits of hex from the platform CSPRNG. The same source core/salts.js uses
// for a fresh install salt, called by the one writer of `ss_salt` and by the
// per-origin rotation path.
//
// IMP-89: a second, non-CSPRNG branch used to run when `globalThis.crypto` was
// missing. It folded the PREVIOUS salt together with `Date.now()` and a counter,
// which is a wall-clock read on the path that mints an identity and a value
// anyone who already knows the old salt can predict - the new identity was
// derived from the identity it was supposed to replace. A Chrome service worker
// always has getRandomValues; a host that does not cannot mint a salt, so it
// fails with a clear error and the rotation reports the failure instead of
// quietly changing nothing.
function randomSaltHex () {
  const webCrypto = globalThis.crypto;
  if (!webCrypto || typeof webCrypto.getRandomValues !== 'function') {
    throw new Error('No CSPRNG available to mint a salt');
  }
  const arr = new Uint32Array(4);
  webCrypto.getRandomValues(arr);
  return Array.from(arr, (n) => n.toString(16).padStart(8, '0')).join('');
}

const SALT_GENERATION_KEY = 'ss_salt_generation';
const TAB_STAMP_PREFIX = 'ss_tab_gen_';
const SALT_GUARD_ALARM = 'salt-integrity-check';

async function getSaltGeneration() {
  const result = await chrome.storage.local.get([SALT_GENERATION_KEY]);
  return Number(result[SALT_GENERATION_KEY]) || 0;
}

// Bumped by rotateFingerprintNow(). A missing key means generation 0, which is
// exactly the state of a profile that has never rotated.
//
// A7: the increment is a read-modify-write, so two overlapping rotations both
// read N and both wrote N + 1. Tabs already stamped N + 1 were then treated as
// fresh and kept the pre-rotation identity after a bfcache restore - the exact
// staleness this guard exists to catch. Serialize it the same way the statistics
// path already serializes its own read-modify-write cycle.
const saltGenerationQueue = makeSerialQueue();

function bumpSaltGeneration(): Promise<number> {
  return saltGenerationQueue(() => incrementSaltGeneration());
}

async function incrementSaltGeneration() {
  const next = (await getSaltGeneration()) + 1;
  await chrome.storage.local.set({ [SALT_GENERATION_KEY]: next });
  return next;
}

// BUG-11: stamp writes for one tab are serialised so a `loading` clear can never
// land after the bootstrap report that replaced it - the two events are
// milliseconds apart on a fast page, and a losing clear would leave the tab
// unstamped (never reloaded) instead of stamped at the older generation.
const tabStampQueues = new Map();

function queueTabStamp(tabId, task) {
  const previous = tabStampQueues.get(tabId) || Promise.resolve();
  const run = previous.then(task, task).catch(() => {});
  tabStampQueues.set(tabId, run);
  // Forget the chain once it is the last one for this tab, so a long session
  // does not grow the map for the worker's lifetime.
  run.then(() => {
    if (tabStampQueues.get(tabId) === run) tabStampQueues.delete(tabId);
  });
  return run;
}

function clearTabStamp(tabId) {
  if (typeof tabId !== 'number') return Promise.resolve();
  return queueTabStamp(tabId, () => chrome.storage.session.remove([TAB_STAMP_PREFIX + tabId]));
}

// BUG-11: stamp from the generation the page reported, not from the counter read
// at `complete`. A rotation between document_start and complete used to stamp
// the NEW generation onto the OLD identity, after which isTabStale() never fired
// and the tab silently kept the pre-rotation fingerprint forever.
//
// An unknown or missing generation (a tab that predates this message, a
// hand-edited payload) is not a reason to leave the tab unstamped: fall back to
// the live counter, which is exactly the old behaviour.
async function handleTabReady(tabId, generation) {
  if (typeof tabId !== 'number') return;
  // GAP-75: only a NUMBER is a report. `Number(null)`, `Number('')` and
  // `Number(false)` are all 0 and all pass a finite/integer test, so the
  // documented fallback never ran for exactly the value the sender produces when
  // it could not read the counter: content/bootstrap.js `readSaltGeneration()`
  // resolves null on a storage error and forwards it verbatim. The tab was then
  // stamped generation 0, isTabStale() answered true for a current document and
  // the activation/alarm paths reloaded a page the user did not ask to reload.
  const reported = typeof generation === 'number' ? generation : NaN;
  const valid = Number.isFinite(reported) && reported >= 0 && Math.floor(reported) === reported;
  return queueTabStamp(tabId, async () => {
    const value = valid ? reported : await getSaltGeneration();
    await chrome.storage.session.set({ [TAB_STAMP_PREFIX + tabId]: value });
  });
}

// Fallback for tabs whose report never arrived (paused page, bootstrap failure,
// a tab loaded before this change): stamp at `complete`, but only when this
// navigation produced no report. The `loading` listener below clears the stamp
// at navigation start, so an existing stamp can only have come from the
// bootstrap - keep it instead of overwriting the identity with a newer counter.
async function stampTabIfUnreported(tabId) {
  if (typeof tabId !== 'number') return;
  return queueTabStamp(tabId, async () => {
    const key = TAB_STAMP_PREFIX + tabId;
    const existing = await chrome.storage.session.get([key]);
    if (existing && Object.prototype.hasOwnProperty.call(existing, key)) return;
    const generation = await getSaltGeneration();
    await chrome.storage.session.set({ [key]: generation });
  });
}

async function isTabStale(tabId) {
  if (typeof tabId !== 'number') return false;
  const key = TAB_STAMP_PREFIX + tabId;
  const result = await chrome.storage.session.get([key]);
  const stamped = result[key];
  // A tab we never stamped (pre-existing session, extension just updated) is
  // not reloaded: the guard must not start by closing the user's pages.
  if (typeof stamped !== 'number') return false;
  return stamped < (await getSaltGeneration());
}

function isReloadable(url) {
  return typeof url === 'string' && /^https?:/i.test(url);
}

// Bounded concurrency keeps a large rotation from opening one reload per tab at
// once while avoiding a sequential await per tab.
async function reloadTabsWithConcurrency(tabs, limit = 6) {
  let index = 0;
  let reloaded = 0;
  async function lane() {
    while (index < tabs.length) {
      const tab = tabs[index++];
      try {
        await chrome.tabs.reload(tab.id);
        reloaded++;
      } catch (_) { /* tab disappeared or is not reloadable */ }
    }
  }
  const lanes: any[] = [];
  for (let i = 0; i < Math.min(limit, tabs.length); i++) lanes.push(lane());
  await Promise.all(lanes);
  return reloaded;
}

// Reload every stamped-but-stale tab. Used by the periodic alarm; the activation
// path only ever reloads the tab the user just brought to the foreground.
async function reloadStaleTabs() {
  const generation = await getSaltGeneration();
  const tabs = (await chrome.tabs.query({})).filter(
    (tab) => typeof tab.id === 'number' && isReloadable(tab.url)
  );
  if (!tabs.length) return 0;
  // One batched read for every candidate tab. The per-tab await cost an IPC
  // round-trip each, inside an alarm handler - the exact place Chrome may kill
  // the worker mid-loop.
  const keys = tabs.map((tab) => TAB_STAMP_PREFIX + tab.id);
  const stamps = await chrome.storage.session.get(keys);
  const stale: any[] = [];
  for (const tab of tabs) {
    const stamped = stamps[TAB_STAMP_PREFIX + tab.id];
    if (typeof stamped !== 'number' || stamped >= generation) continue;
    stale.push(tab);
  }
  const reloaded = await reloadTabsWithConcurrency(stale);
  return reloaded;
}

async function setupSaltGuardAlarm(): Promise<void> {
  // BG-4: the period used to be hard-coded to 30 minutes. Read it from the
  // stored config (clamped to [1, 1440]) so the user can tune the bfcache
  // staleness check, falling back to 30 when no config or an invalid value.
  const result = await chrome.storage.local.get(['ssConfig']);
  const config: Record<string, any> = result.ssConfig || {};
  const period = Math.min(1440, Math.max(1, Number(config.saltGuardIntervalMinutes) || 30));
  // CORE-16: create-or-replace first and never clear a live alarm.
  await ensurePeriodicAlarm(SALT_GUARD_ALARM, period);
}

// A completed load refreshes the stamp so only a bfcache restore can leave a tab
// behind - but the stamp now comes from what the page reported (BUG-11), with
// `complete` only filling the gap when no report arrived.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (typeof tabId !== 'number' || !changeInfo) return;
  // A new main-frame navigation: the stamp describes a document that no longer
  // exists. Dropping it here is what lets `complete` tell a reported navigation
  // from an unreported one without persisting a per-tab flag.
  if (changeInfo.status === 'loading') {
    clearTabStamp(tabId).catch(() => {});
    return;
  }
  if (changeInfo.status !== 'complete') return;
  stampTabIfUnreported(tabId).catch(() => {});
});

// bfcache restores are invisible to onUpdated; activation is the hook we get.
chrome.tabs.onActivated.addListener((activeInfo) => {
  guardListener('tabs.onActivated', async () => {
    if (!(await isTabStale(activeInfo.tabId))) return;
    const tab = await chrome.tabs.get(activeInfo.tabId);
    if (!isReloadable(tab.url)) return;
    await chrome.tabs.reload(activeInfo.tabId);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove([TAB_STAMP_PREFIX + tabId]).catch(() => {});
});
