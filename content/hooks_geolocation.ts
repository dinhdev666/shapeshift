// Geolocation API protection.
//
// P0 (world split): every hook in this file used to run in the ISOLATED world,
// where the page can never observe it - `navigator.geolocation` as read by page
// script is the MAIN-world object, so all of this was dead weight that still
// advertised a protection it did not provide. It also drew a fresh streaming
// `noise()` value on every read, so a page that *could* have seen it would have
// seen coordinates that changed on every single call.
//
// The real, page-visible implementation now lives in the MAIN world
// (content/page_world_injector.js, "GEOLOCATION HOOKS"): it keys the offset on
// (seed, coordinate) so repeated reads of the same fix agree, and it shadows the
// accessors on an object that keeps the native prototype so
// `coords instanceof GeolocationCoordinates` still holds.
//
// This installer is intentionally a no-op: running a second fuzz pass here would
// either be invisible (if applied to the ISOLATED copy of navigator) or would
// double-shift the coordinates the page finally receives.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installGeolocationHooks (env?: ssHookEnv) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'geolocation';
    installGeolocationHooks.surface = SURFACE;
    // GAP-41: a no-op installer still runs in the same failure-reporting
    // contract as the twelve that patch something. Anything that throws in this
    // file - a poisoned `env`, a wrapped console - used to escape into
    // content_main.js as an anonymous failure, so Diagnostics could not name the
    // surface; now it is reported on the shared channel like every other file.
    try {
      if (!env || !env.config?.enableGeolocationProtection) return;
      if (env.config.debug) {
        console.log('[shapeshift][geolocation] ISOLATED installer skipped; MAIN world owns this surface');
      }
    } catch (e) {
      globalThis.ssHookWrap(function () { throw e; }, SURFACE);
    }
  });
})();
