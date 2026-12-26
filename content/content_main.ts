(function () {
  const ready = globalThis.ssReady;
  const installers = globalThis.ssHookInstallers || [];
  // BUG-15: do NOT return early when there is nothing to install. The
  // self-test listener and the stable MAIN-sample request must be published in
  // every frame that loaded this file (it runs at document_start), because
  // test_fingerprint.js is injected much later, on demand, by Diagnostics.
  const installReady = !!ready && installers.length > 0;

  // GAP-42: the ss-prefixed surface id for one registered installer. The id and
  // the label a hooks_*.js file pushes to ssHookFailures are one string: every
  // hook file attaches the exact label it reports (fn.surface), so the derived
  // id can never drift from it - 'ss-fonts' cannot become 'ss-font',
  // 'ss-sensors' cannot become 'ss-sensor'.
  // An installer registered by a test or by third-party code carries no label,
  // so the function name is the documented fallback ('installFontsHooks' ->
  // 'ss-fonts'); an anonymous installer with neither reports no id rather than a
  // made-up one. scripts/tests/hooks-detection.ts drives the REAL hook files and
  // asserts that both rules agree for every surface.
  // IMP-88: surfaces this ISOLATED file does not actually patch, because the
  // page observes them through the MAIN-world injector. Their installers still
  // run (they publish values the bootstrap reads), but they must not be counted
  // as installed surfaces, or Diagnostics claims a coverage this realm lacks.
  const MAIN_WORLD_SURFACES = ['ss-geolocation'];

  const surfaceId = function (fn) {
    if (!fn) return '';
    const attached = typeof fn.surface === 'string' ? fn.surface : '';
    const label = typeof fn.name === 'string' ? fn.name : '';
    const core = attached ||
      label.replace(/^install/, '').replace(/Hooks$/, '').toLowerCase();
    return core ? 'ss-' + core.toLowerCase() : '';
  };

  // P0 1.2/1.3: the self-test used to run on EVERY page load and sample the
  // ISOLATED world (canvas/audio/navigator), which is not what the page sees -
  // it produced a "Before/After" pair that proved nothing while costing two
  // full fingerprint sweeps per load. It is diagnostic output, so it is now
  // opt-in behind the debug flag; in normal browsing the sampler is never
  // called and the page-visible DOM/console surface stays untouched.
  // BUG-15: test_fingerprint.js is not loaded at document_start, so reading
  // ssTestFingerprint at parse time always found undefined. Look it up at call
  // time instead.
  const runTest = async (samples?: Record<string, unknown>) => {
    const fn = (globalThis as unknown as {
      ssTestFingerprint?: (s?: Record<string, unknown>) => Promise<unknown>;
    }).ssTestFingerprint;
    return typeof fn === 'function' ? await fn(samples) : 0;
  };
  // The sampler is only invoked under the debug flag. Passing a no-op keeps the
  // call sites below simple without paying for two fingerprint sweeps a load.

  // IMPROVEMENTS-L4: one warning per page context for a refused install report.
  let diagnosticReportWarned = false;

  // C1: `ready` cannot reject (bootstrap catches everything), but this callback
  // can - the debug sampler, `cleanupGlobals()` or any unexpected throw. Without
  // a handler that produced an unhandled rejection AND skipped the cleanup, so
  // `ssConfig`, `ssPRNG`, `ssNoise`, `ssEnv` and `ssReady` stayed enumerable on
  // globalThis: one `Object.keys(globalThis)` from detecting the extension, which
  // is exactly what core/stealth.js exists to prevent. Clean up on every path.
  const cleanupGlobals = function () {
    try {
      if (globalThis.ssStealth && globalThis.ssStealth.cleanupGlobals) {
        globalThis.ssStealth.cleanupGlobals();
      }
    } catch (_) {
      // Cleanup is best-effort; never throw from a finally path.
    }
  };

  if (installReady) {
    ready.then(async env => {
    if (!env) {
      // Deliberately silent: bootstrap can legitimately return null when the
      // origin is paused, and a console line here leaked the extension to the
      // page on every load.
      return;
    }
    const log = env.config?.debug ? console.log : () => { };

    log('[shapeshift] Starting hook installation...');
    log('[shapeshift] Config:', 'redacted (hook installers only)');
    log('[shapeshift] Installers count:', installers.length);

    // P0 1.2/1.3: sampling only happens in debug mode. The Before/After pair
    // measured the ISOLATED world, not what the page sees, so it was never a
    // real safety signal - just two extra fingerprint sweeps per page load.
    const sampler = env.config?.debug ? runTest : async () => 0;
    const before = await sampler();

    // Installers are independent surfaces. One throwing must not stop the rest,
    // but it must not vanish either: a silent failure used to look identical to
    // a hook that was switched off in Settings. Every outcome is recorded here
    // (and reported below) regardless of the debug flag.
    // GAP-43: this is a per-surface FLAG map, not a push counter - the count is
    // derived from it below, so one surface can never be counted twice.
    // GAP-25: `failed`/`total` cannot say WHICH surface is missing, so Diagnostics
    // could not tell "WebGPU unavailable in this realm" from "canvas hook threw".
    // Keep the per-installer outcome here and turn it into surface ids below; the
    // id derives from the installer's own name, which every hooks_*.js file
    // already carries, instead of a second registry that could drift.
    const installedFlag = installers.map(() => false);
    const tasks = installers.map((fn, index) => {
      try {
        const result = fn(env);
        installedFlag[index] = true;
        return result;
      } catch (e) {
        console.error('[shapeshift] Hook installer failed:', e);
        return null;
      }
    });

    for (let i = 0; i < tasks.length; i++) {
      const t: any = tasks[i];
      if (t && typeof t.then === "function") {
        try { await t; } catch (e) {
          // An installer that rejected after returning a promise did not install.
          installedFlag[i] = false;
          console.error('[shapeshift] Async hook installer failed:', e);
        }
      }
    }

    // GAP-43: the failure count is per SURFACE, not per push. Summing pushes let
    // one surface be counted twice (its installer threw AND its safeWrap reported
    // it, or its safeWrap reported the same label twice) so Options could print
    // the impossible "3 of 2 installers failed". Both halves of the signal are
    // folded into sets of surface ids first, and a label only counts as a
    // swallowed failure when the installer that threw is not already counted.
    const pushedLabels = Array.isArray(globalThis.ssHookFailures) ? globalThis.ssHookFailures : [];
    const thrownSurfaceIds: string[] = [];
    const swallowedSurfaceIds: string[] = [];
    let unnamedFailures = 0;
    for (let i = 0; i < installers.length; i++) {
      if (installedFlag[i]) continue;
      const id = surfaceId(installers[i]);
      if (!id) { unnamedFailures++; continue; }
      if (thrownSurfaceIds.indexOf(id) === -1) thrownSurfaceIds.push(id);
    }
    for (let i = 0; i < pushedLabels.length; i++) {
      const label = String(pushedLabels[i] || '');
      if (!label) continue;
      const id = 'ss-' + label.toLowerCase();
      if (thrownSurfaceIds.indexOf(id) !== -1) continue;
      if (swallowedSurfaceIds.indexOf(id) === -1) swallowedSurfaceIds.push(id);
    }
    const failed = thrownSurfaceIds.length + unnamedFailures;
    const surfaceFailures = swallowedSurfaceIds.length;
    const reportedFailures = failed + surfaceFailures;
    // GAP-56: name the surfaces that failed, not just how many. The worker
    // stores this list and Options lists it, so a user sees "canvas, webrtc"
    // next to the count instead of a bare number. Same label strings the hooks
    // push to ssHookFailures, so the two agree by construction.
    const failedSurfaces = thrownSurfaceIds.concat(swallowedSurfaceIds).map(function (id) {
      return id.replace(/^ss-/, '');
    });
    const reportedSurfaceIds = pushedLabels.map(function (label) {
      return 'ss-' + String(label).toLowerCase();
    });
    const installedSurfaces: string[] = [];
    for (let i = 0; i < installers.length; i++) {
      if (!installedFlag[i]) continue;
      const id = surfaceId(installers[i]);
      if (!id || installedSurfaces.indexOf(id) !== -1 || reportedSurfaceIds.indexOf(id) !== -1) continue;
      // IMP-88: the geolocation installer is a no-op in this world - the page
      // observes the MAIN-world patch - so counting it as an installed surface
      // implied a coverage this realm does not have.
      if (MAIN_WORLD_SURFACES.indexOf(id) !== -1) continue;
      installedSurfaces.push(id);
    }

    if (reportedFailures > 0) {
      console.warn(`[shapeshift] ${reportedFailures} of ${installers.length} hook installers failed`);
    }

    // P2: a failed installer used to be visible only in the console. Report the
    // count to the service worker so it can raise the toolbar badge and the
    // Diagnostics pane can show it without the user opening devtools. This is a
    // runtime message, not a page-visible signal, so it cannot fingerprint the
    // extension. Best-effort: a missing receiver must never break installation.
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        const report = chrome.runtime.sendMessage({
          type: 'HOOK_STATUS',
          failed: reportedFailures,
          total: installers.length,
          origin: location.origin,
          // SHAPE-12: every frame runs this array (`all_frames: true`), and the
          // worker used to take the last report as final - so a clean iframe
          // erased the top frame's failure count. Say which frame is talking.
          top: window === window.top,
          // GAP-25: which surfaces DID install, so the worker can store the last
          // set and Diagnostics can list it.
          surfaces: installedSurfaces,
          // GAP-56: and which ones FAILED, by the same label strings the hooks
          // push onto ssHookFailures, so Diagnostics can name a failure instead
          // of printing a bare count. `failed`/`total`/`surfaces` keep their
          // existing shape: an older worker that ignores this field reads the
          // message exactly as before.
          failedSurfaces: failedSurfaces
        });
        // IMPROVEMENTS-L4: the worker answers `{success:false}` when the
        // diagnostics write itself failed. That is a resolved promise, so the
        // `.catch()` below never saw it and the install report's one failure
        // mode was silent. Log it once per page context.
        if (report && typeof report.then === 'function') {
          report.then((reply) => {
            if (reply && reply.success === false && !diagnosticReportWarned) {
              diagnosticReportWarned = true;
              console.warn('[shapeshift] The worker refused the hook-status report:',
                reply.code || 'diagnostics-write-failed');
            }
          }).catch(() => {});
        }
      }
    } catch (_) {
      // Diagnostics are optional; installation already succeeded.
    }

    const after = await sampler();
    // P0 1.3: this used to run unconditionally, so every page load wrote a
    // ShapeShift banner to the console that any page script could observe by
    // wrapping console.log. It is diagnostic output, so it belongs behind the
    // debug flag like every other log in this file.
    log(`[shapeshift] applied. Before: ${before} After: ${after}`);

    // Clean up globals to hide extension fingerprinting
    cleanupGlobals();
  }).catch(function (error) {
    console.error('[shapeshift] Hook installation failed:', error);
    cleanupGlobals();
    });
  }

  // Feature 7.3 (self-test surface): the Options diagnostics button asks the
  // active tab to sample every surface on demand, instead of the user digging
  // the composite hash out of the console. The listener lives in the ISOLATED
  // world, so the page can neither see nor call it, and it answers with the
  // per-surface digests plus warnings for surfaces the sampler could not reach
  // on this tab (no WebGL, no Web Audio, ...).
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener(function (message, _sender, sendResponse) {
      if (!message || message.type !== 'SS_RUN_SELF_TEST') return;
      // BUG-15: every frame receives a tab-wide runtime message. A subframe's
      // synchronous "self-test not available" refusal used to race the top
      // frame's asynchronous report and win. Only the top frame answers.
      let isTop = false;
      try { isTop = !window.top || window === window.top; } catch (_) { isTop = false; }
      if (!isTop) return;
      const report = globalThis.ssTestFingerprintReport;
      if (typeof report !== 'function') {
        sendResponse({ success: false, error: 'self-test not available' });
        return true;
      }
      Promise.resolve()
        .then(report)
        .then(function (r) { sendResponse({ success: true, report: r }); })
        .catch(function (e) { sendResponse({ success: false, error: String((e && e.message) || e) }); });
      return true; // keep the channel open for the async reply
    });
  }

  // FEAT-03: the MAIN-world half of the self-test. Every digest the report used
  // to print was sampled HERE, in the ISOLATED realm, so a MAIN world that never
  // installed - or that was patched differently - looked identical to a healthy
  // one. The report now asks the page world, over the SAME private port the
  // counters use (IMP-16), for the value a page reads on the cheap surfaces, and
  // prints a per-surface "page == self-test" verdict.
  //
  // `ssStatsTracker` owns this world's end of that port; `postToMain` /
  // `onMainMessage` are the additive request/reply pair content/stats_tracker.js
  // publishes for exactly this. The page holds no end of the port, so the
  // request and its reply are unreachable from page script. A realm with no
  // bridge (a challenge frame, an opaque-origin document before its retry)
  // resolves `null` and the report marks every surface `unavailable`.
  const MAIN_SAMPLE_TIMEOUT_MS = 1000;
  type MainBridge = {
    onMainMessage?: (listener: (data: any) => boolean | void) => (() => void) | void;
    postToMain?: (message: unknown) => boolean;
  };
  // BUG-15: publish ONE stable request function from this file, which loads at
  // document_start. test_fingerprint.js is injected later on demand and looks
  // this up lazily when its report runs. It is published as
  // `globalThis.ssRequestMainSample` (concealed by core/stealth.js's sweep like
  // every other ss* global in this ISOLATED world) and mirrored onto the
  // existing `ssStatsTracker` namespace object for callers that already hold it.
  type MainTracker = MainBridge & {
    requestMainSample?: (ids: string[]) => Promise<Record<string, unknown> | null>;
  };
  let mainSampleRequestSeq = 0;
  function requestMainSample (ids: string[]) {
    return new Promise<Record<string, unknown> | null>(function (resolve) {
      const bridge = globalThis.ssStatsTracker as unknown as MainBridge | undefined;
      if (!Array.isArray(ids) || ids.length === 0 || !bridge ||
          typeof bridge.onMainMessage !== 'function' || typeof bridge.postToMain !== 'function') {
        resolve(null);
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const requestId = ++mainSampleRequestSeq;
      let unsubscribe: (() => void) | void = undefined;
      const finish = function (value: Record<string, unknown> | null) {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (typeof unsubscribe === 'function') unsubscribe();
        resolve(value);
      };
      unsubscribe = bridge.onMainMessage(function (data) {
        if (!data || data.type !== 'SS_MAIN_SAMPLE_RESULT' || data.protocol !== 1 ||
            data.requestId !== requestId) return false;
        finish(data.samples && typeof data.samples === 'object' ? data.samples : null);
        return true;
      });
      if (!bridge.postToMain({ type: 'SS_MAIN_SAMPLE', protocol: 1, requestId: requestId, surfaces: ids })) {
        finish(null);
        return;
      }
      // A MAIN world that never installed answers nothing at all, so the
      // diagnostic has to give up rather than hold the Options request open.
      timer = setTimeout(function () { finish(null); }, MAIN_SAMPLE_TIMEOUT_MS);
    });
  }
  const mainTracker = globalThis.ssStatsTracker as unknown as MainTracker | undefined;
  if (mainTracker && typeof mainTracker === 'object') {
    try { mainTracker.requestMainSample = requestMainSample; } catch (_) { /* frozen tracker: report stays unavailable */ }
  }
  try {
    // Non-enumerable from the start. core/stealth.js also conceals the name
    // after install, but the self-test request must never be an enumerable
    // global even before that sweep runs.
    Object.defineProperty(globalThis, 'ssRequestMainSample', {
      value: requestMainSample,
      writable: true,
      enumerable: false,
      configurable: true
    });
  } catch (_) { /* non-extensible realm: the tracker alias remains */ }
})();
