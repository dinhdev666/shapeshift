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
    } catch (e) { /* the report is best-effort */ }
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
    if (t && typeof t.increment === 'function') t.increment(counter);
  }
  globalThis.ssHookTrack = hookTrack;
})();