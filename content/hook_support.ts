// Shared install plumbing for the hooks_<surface>.js files.
//
// SHAPE-13: a hook that wraps its whole surface in a local try/catch swallows a
// whole-surface failure, and content_main.js only counts an installer that
// THROWS out of its own call - so one poisoned `Object.defineProperty` could
// leave a surface entirely unprotected while Diagnostics reported that nothing
// had failed. Every hook runs its install body through ssHookWrap, which records
// the surface on the shared failure channel; content_main.js folds that list
// into the count it sends to the worker.
//
// This lives here, once, rather than being copy-pasted into each hook file. The
// wrapper takes the surface label as an argument instead of closing over it, so
// a hook file only declares a one-line alias:
//
//   const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'canvas');
//
// `debug` and `label` are optional: a surface that never logs omits the label.
//
// The read counter lives here for the same reason. Eighteen hook sites carried
// their own copy of the `if (globalThis.ssStatsTracker)` guard, and the tracker
// is installed by content/stats_tracker.js - after this file, and not at all on
// an early bootstrap return or in a stripped test realm - so every copy had to
// stay a guard rather than a bare call. One shared guard cannot drift.
(function () {
  /**
   * Record one surface on the shared failure channel.
   *
   * GAP-41: the three hooks files that caught a whole-surface failure each
   * carried their own copy of this push. A copy is a contract that can drift, so
   * the push lives here and both callers below go through it. The channel is a
   * global because the hooks run in separate files; the push itself is
   * best-effort, so a realm where `globalThis` cannot be written still reports
   * the failure through the console line instead of throwing a second error.
   * @param {string} surface - Surface label pushed onto ssHookFailures.
   * @returns {void}
   */
  function reportSurfaceFailure (surface: string): void {
    try {
      const failures = globalThis.ssHookFailures || (globalThis.ssHookFailures = []);
      failures.push(surface);
    } catch (_) { /* the report is best-effort */ }
  }

  /**
   * Run one hook's install body, recording its surface if the body throws.
   * @param {() => void} fn - The install body.
   * @param {string} surface - Surface label pushed onto ssHookFailures.
   * @param {boolean} [debug] - Whether config.debug is on.
   * @param {string} [label] - Log label; omit for a surface that never logs.
   * @returns {void}
   */
  function hookWrap (fn: () => void, surface: string, debug?: boolean, label?: string): void {
    try {
      fn();
    } catch (e) {
      reportSurfaceFailure(surface);
      if (debug && label) console.error('[shapeshift][' + label + '] Hook failed:', e);
    }
  }
  globalThis.ssHookWrap = hookWrap;
  // Not published: every new `ss*` name is a tell (AGENTS.md §3 rule 4), and
  // this one has no caller outside this file. The hooks reach it through
  // ssHookWrap, which is already part of the concealed namespace.

  /**
   * Count one intercepted read on the shared stats tracker.
   *
   * The tracker may not be installed yet (content/stats_tracker.js runs after
   * this file, and an early bootstrap return or a stripped test realm leaves it
   * absent), so the guard lives here once instead of in eighteen hook copies.
   * BUG-04: the guard covers a tracker that exists without `increment` too. The
   * hand-written copy this helper replaced was
   * `if (globalThis.ssStatsTracker) globalThis.ssStatsTracker.increment(...)`,
   * which throws a TypeError from inside a patched getter when the realm
   * publishes a partial tracker - a page-triggerable break on a surface the
   * hook exists to keep invisible. A counter that cannot be counted is not
   * worth a thrown exception.
   * @param {string} counter - Counter name, e.g. 'canvasReads'.
   * @returns {void}
   */
  function hookTrack (counter: string): void {
    const t = globalThis.ssStatsTracker;
    if (t && typeof t.increment === 'function') {
      try { t.increment(counter); } catch (_) { /* a broken tracker never breaks the page */ }
    }
  }
  globalThis.ssHookTrack = hookTrack;

  /**
   * Run the delay-only timing jitter a hook would otherwise open-code.
   *
   * The guard is the part that has to live here. `ssTimingUtils` is published
   * by core/timing.js, but the hooks also run in realms where it is absent (an
   * early bootstrap return, a stripped test realm), so every call site carried
   * its own `if (globalThis.ssTimingUtils)` wrapper. One helper cannot drift.
   *
   * The three shapes stay THREE helpers on purpose: a site that only called
   * `randomDelaySync()` before must not start calling `executionJitter()`, and
   * a site that only called `executionJitter()` must not start delaying - each
   * is a different amount of work inside a patched getter and therefore a
   * different observable timing.
   * @returns {void}
   */
  function jitter (): void {
    // BUG-19: existence alone is not enough - a stub or partial realm can
    // publish `ssTimingUtils` without one of the methods, and calling it threw
    // from inside every hooked getter. Check each method is callable, the same
    // guard `hookTrack` applies to `increment`.
    const t = globalThis.ssTimingUtils;
    if (t && typeof t.randomDelaySync === 'function') {
      try { t.randomDelaySync(); } catch (_) { /* timing jitter is best effort */ }
    }
  }
  globalThis.ssJitter = jitter;

  /**
   * Run the full timing jitter (delay + execution) a hook would otherwise
   * open-code. Same guard and same reason as ssJitter above.
   * @returns {void}
   */
  function jitterFull (): void {
    const t = globalThis.ssTimingUtils;
    if (!t) return;
    if (typeof t.randomDelaySync === 'function') {
      try { t.randomDelaySync(); } catch (_) { /* best effort */ }
    }
    if (typeof t.executionJitter === 'function') {
      try { t.executionJitter(); } catch (_) { /* best effort */ }
    }
  }
  globalThis.ssJitterFull = jitterFull;

  /**
   * Run the execution-path jitter alone, the shape a hook uses on the exit of an
   * expensive read. Same guard and same reason as ssJitter above; separate for
   * the reason in its comment.
   * @returns {void}
   */
  function jitterExecution (): void {
    const t = globalThis.ssTimingUtils;
    if (t && typeof t.executionJitter === 'function') {
      try { t.executionJitter(); } catch (_) { /* best effort */ }
    }
  }
  globalThis.ssJitterExecution = jitterExecution;

  /**
   * Define one interface method on the prototype that natively owns it.
   *
   * IMP-20/R3-08: `estimate`, `queryUsageAndQuota`, `decodingInfo`,
   * `requestMediaKeySystemAccess`, `getUserMedia` and `enumerateDevices` are
   * data methods of their interface PROTOTYPE natively, so assigning onto the
   * instance leaves an own key real Chrome never owns -
   * `Object.keys(navigator.permissions)` then answers ['query'] where the
   * native answer is []. Define on the prototype, copy the flags off the
   * descriptor being replaced (AGENTS.md §3 rule 5), and fall back to the
   * instance only when the prototype is locked.
   *
   * This function was copy-pasted into hooks_detection.js, hooks_media.js and
   * hooks_webrtc.js before it lived here; the descriptor it writes and the
   * value it returns are identical at every call site.
   * @param {object} holder - The instance whose prototype owns the member.
   * @param {string} prop - Member name.
   * @param {Function} wrapper - The replacement.
   * @returns {Function} `wrapper`, so the caller can mark it patched.
   */
  function defineInterfaceMethod (holder: any, prop: string, wrapper: any): any {
    const proto = Object.getPrototypeOf(holder) || holder;
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    const flags = {
      value: wrapper,
      writable: desc ? desc.writable : true,
      enumerable: desc ? desc.enumerable : false,
      configurable: true
    };
    try {
      Object.defineProperty(proto, prop, flags);
    } catch (_) {
      // A frozen prototype must not make the protection vanish silently.
      Object.defineProperty(holder, prop, flags);
    }
    return wrapper;
  }
  globalThis.ssDefineInterfaceMethod = defineInterfaceMethod;
})();
