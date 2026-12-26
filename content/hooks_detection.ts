// Detection resistance for ad blockers, extensions, and incognito mode.
// Protects against various detection techniques used to identify extensions and privacy tools.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installDetectionHooks (env) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'detection';
    installDetectionHooks.surface = SURFACE;
    if (!env || !env.config?.enableDetectionResistance) return;
    // P0: this file used a streaming `prng()` for every quota read, so two
    // consecutive estimate() calls disagreed and the "normalized" quota drifted
    // on each read - a one-line oracle. Key every value on its input instead.
    const seed = env.seed >>> 0;
    const hashString = globalThis.ssHashString || (() => 0);
    const { config } = env;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    // ORACLE-19: the ISOLATED copies of storage.estimate() and
    // queryUsageAndQuota() normalised from their own keys with their own
    // formulas - a 1 GB floor plus up to 1 MB from `:quota:used:<value>` here,
    // a 10-11 GB range plus up to 100 MB from `:quota:usage:<value>` in the
    // MAIN world - so a page that read both surfaces got two storage sizes and
    // two usage figures for one origin. Both worlds now share one helper and
    // one value-free key per field, which is what makes the two answers equal.
    const QUOTA_GB = 1024 * 1024 * 1024;
    const QUOTA_USAGE_SPREAD = 100 * 1024 * 1024;
    function normalizeQuota (granted) {
      const real = (typeof granted === 'number' && isFinite(granted) && granted > 0) ? granted : 0;
      if (real >= 10 * QUOTA_GB) return real;
      return Math.max(real, 10 * QUOTA_GB + (hashString(seed + ':quota:granted') % QUOTA_GB));
    }
    function normalizeUsage (used, quota) {
      const real = (typeof used === 'number' && isFinite(used) && used >= 0) ? used : 0;
      let candidate = real + (hashString(seed + ':quota:usage') % QUOTA_USAGE_SPREAD);
      // BUG-35: the added spread could push usage past a normalised quota (the
      // quota is left untouched when the host already granted >= 10 GiB, so a
      // near-full origin ended up with usage > quota). Cap within the granted
      // headroom; both worlds apply the same cap.
      if (typeof quota === 'number' && isFinite(quota) && quota >= 0 && candidate > quota) {
        candidate = quota;
      }
      return candidate;
    }
    // BUG-35: usageDetails used to be passed through untouched, so summing its
    // entries recovered the real usage while the top-level total had been
    // perturbed. Scale each numeric byte field by the same ratio and distribute
    // rounding by largest remainder (key order breaks ties), so the entries
    // still sum to exactly the reported total. Mirrors the MAIN-world rule.
    function scaleUsageDetails (details, usage) {
      const scaled = Object.assign({}, details);
      const keys: string[] = [];
      let realTotal = 0;
      for (const key in details) {
        if (!Object.prototype.hasOwnProperty.call(details, key)) continue;
        const value = details[key];
        if (typeof value === 'number' && isFinite(value) && value >= 0) {
          keys.push(key);
          realTotal += value;
        }
      }
      if (keys.length === 0) return scaled;
      const ratio = realTotal > 0 ? usage / realTotal : 0;
      const remainders: Array<{ key: string; remainder: number }> = [];
      let summed = 0;
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        const exact = details[key] * ratio;
        const floor = Math.floor(exact);
        scaled[key] = floor;
        summed += floor;
        remainders.push({ key: key, remainder: exact - floor });
      }
      remainders.sort(function (a, b) {
        return b.remainder - a.remainder || (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
      });
      let remaining = usage - summed;
      for (let r = 0; r < remainders.length && remaining > 0; r++) {
        scaled[remainders[r].key] += 1;
        remaining--;
      }
      if (remaining > 0) scaled[keys[0]] += remaining;
      return scaled;
    }

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'detection');

    // IMP-20: `estimate`, `query` and `decodingInfo` are data methods of their
    // interface PROTOTYPE natively (writable, enumerable, configurable), so
    // assigning onto `navigator.storage` / `navigator.permissions` left the
    // instance owning a key real Chrome never owns:
    // `Object.keys(navigator.permissions)` answered ['query'] where the native
    // answer is []. Define on the prototype, copy the flags off the descriptor
    // being replaced (AGENTS.md §3 rule 5), and fall back to the instance only
    // when the prototype is locked. The definer itself is shared with the other
    // hook files through content/hook_support.js (ssDefineInterfaceMethod), so
    // the descriptor written here is literally the same code.

    // Prevent FileSystem API quota checks (incognito detection)
    //
    // IMP-87 (deferred, deliberately): this branch is NOT a pass-through. It
    // rewrites the (used, granted) pair the callback receives, and that pair is
    // pinned by scripts/tests/hooks-detection.ts ORACLE-19 - the deprecated API
    // and `navigator.storage.estimate()` must report one set of numbers. The
    // block is dead in current Chrome (the API was removed), so deleting it
    // would be invisible to a page, but it would silently drop a gate assertion
    // that lives outside this file's write scope. Keep it until that assertion
    // moves with it.
    safeWrap(() => {
      if (!navigator.webkitTemporaryStorage && !navigator.webkitPersistentStorage) return;

      // Hook quota queries that can detect incognito mode
      if (navigator.webkitTemporaryStorage && navigator.webkitTemporaryStorage.queryUsageAndQuota) {
        const origQuery = navigator.webkitTemporaryStorage.queryUsageAndQuota;

        // GAP-85: guard the INSTALLED value and mark the wrapper. Marking the
        // captured "original" meant the check could never match on the second
        // ISOLATED injection (the "original" is then the previous wrapper), so
        // every read paid the wrapper chain twice.
        if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(navigator.webkitTemporaryStorage.queryUsageAndQuota)) {
          // R3-08: assignment put an own ENUMERABLE property on the storage
          // object where the native method lives on its prototype, so
          // `Object.keys(navigator.webkitTemporaryStorage)` answered
          // ['queryUsageAndQuota'] in this realm instead of []. The helper
          // defines on the prototype and copies the replaced flags, exactly like
          // `estimate` below.
          const installedQuery = globalThis.ssDefineInterfaceMethod(
            navigator.webkitTemporaryStorage, 'queryUsageAndQuota',
            function queryUsageAndQuota () {
              globalThis.ssJitter();

              log('[shapeshift][detection] queryUsageAndQuota called');

              const successCallback = arguments[0];
              const errorCallback = arguments[1];
              if (typeof successCallback !== 'function') {
                return origQuery.apply(this, arguments);
              }
              // Wrap success callback to normalize quota values
              const wrappedSuccess = function(usedBytes, grantedBytes) {
                // Normalize quota to appear as normal browsing
                // Incognito typically has lower quota
                // ORACLE-19: same helpers, same keys as the MAIN world, so this
                // surface and navigator.storage.estimate() report one figure.
                const normalizedGranted = normalizeQuota(grantedBytes);
                const normalizedUsed = normalizeUsage(usedBytes, normalizedGranted);

                log(`[shapeshift][detection] Normalized quota: ${grantedBytes} → ${normalizedGranted}`);

                if (successCallback) {
                  successCallback(normalizedUsed, normalizedGranted);
                }
              };

              return origQuery.call(this, wrappedSuccess, errorCallback);
            });
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedQuery);

          log('[shapeshift][detection] webkitTemporaryStorage.queryUsageAndQuota hooked');
        }
      }
    });

    // Prevent IndexedDB quota detection (incognito detection)
    safeWrap(() => {
      if (!navigator.storage || !navigator.storage.estimate) return;

      const origEstimate = navigator.storage.estimate;
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(navigator.storage.estimate)) {
        const installedEstimate = globalThis.ssDefineInterfaceMethod(
          navigator.storage, 'estimate', async function () {
            globalThis.ssJitter();

            const estimate = await origEstimate.call(this);

            // P0: never write into the object the UA handed back - it can be a
            // cached/shared record, and mutating it made the change leak into
            // later callers and into the page's own reads. Build a copy.
            const out = Object.assign({}, estimate);

            // Normalize quota to appear as normal mode
            // Incognito mode often has restricted quota
            // ORACLE-19: delegated to the shared helper. The old branch only
            // fired below 1 GB, so a browser that granted 2 GB kept its real
            // number here while queryUsageAndQuota() inflated the same value -
            // the two surfaces disagreed above the threshold.
            const normalizedQuota = normalizeQuota(out.quota);
            out.quota = normalizedQuota;
            log(`[shapeshift][detection] Normalized storage quota to ${(out.quota / QUOTA_GB).toFixed(2)} GB`);

            // Add a stable amount of usage, from the same key MAIN uses, and
            // keep a usageDetails breakdown consistent with the new total.
            if (out.usage !== undefined) {
              const normalizedUsage = normalizeUsage(out.usage, normalizedQuota);
              out.usage = normalizedUsage;
              if ((out as any).usageDetails && typeof (out as any).usageDetails === 'object' &&
                  !Array.isArray((out as any).usageDetails)) {
                (out as any).usageDetails = scaleUsageDetails((out as any).usageDetails, normalizedUsage);
              }
            }

            return out;
          });
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedEstimate);

        log('[shapeshift][detection] navigator.storage.estimate hooked');
      }
    });

    // IMP-87: the `navigator.permissions.query` block that used to live here is
    // gone. It awaited the native answer and returned it unchanged - the timing
    // jitter was its only effect, in a realm page script cannot observe - while
    // replacing an ENUMERABLE prototype method with a wrapper identity and a
    // patch registration. The prototype keeps the native method, so
    // `Object.keys(navigator.permissions)` is still [] and
    // `navigator.permissions.query` is still the value the realm started with.

    // P1 2.12: the chrome.runtime object visible here belongs to the ISOLATED
    // content-script world. A page script cannot observe it, so wrapping
    // sendMessage protected nothing while adding an artificial delay to every
    // internal message - including the stats_tracker UPDATE_STATS flush that
    // wakes the service worker. Removed entirely rather than slowed down.

    // P-9: `enumerable: false` here deleted `webdriver` from
    // `Object.keys(Navigator.prototype)` on top of the value change, which is
    // AGENTS.md §3 rule 5 turned into a one-key oracle. Chromium's prototype
    // getters are enumerable, so a patch that replaces one copies that flag -
    // the MAIN world already does (`nativeEnumerable` in
    // page_world_injector.js) and GAP-05 asserts it there. This copy now
    // asserts it here.
    // Prevent navigator.webdriver detection (automation detection)
    safeWrap(() => {
      try {
        // Always set webdriver to false/undefined.
        // P1 5.3 (own-property leak): define on Navigator.prototype, not the
        // instance, so Object.getOwnPropertyNames(navigator) stays empty like
        // a real Chrome. Matches page_world_injector.js.
        const navTarget = Object.getPrototypeOf(navigator) || navigator;
        const nativeDescriptor = Object.getOwnPropertyDescriptor(navTarget, 'webdriver');
        Object.defineProperty(navTarget, 'webdriver', {
          get: function() {
            globalThis.ssJitter();
            return false;
          },
          enumerable: nativeDescriptor ? nativeDescriptor.enumerable : false,
          configurable: true
        });
        log('[shapeshift][detection] navigator.webdriver hooked');
      } catch (_) {
        // May already be defined
      }
    });

    // chrome.app / chrome.loadTimes / chrome.csi are page-world globals. An
    // ISOLATED content script sees a *different* `window.chrome` object, so
    // deleting them here changed nothing the page could observe while giving a
    // false sense of protection. The MAIN-world injector owns that surface.

    // Error.prototype.stack is deliberately NOT overridden any more. Patching a
    // global prototype that every error path in every page uses cost real
    // performance and risked breaking frameworks' stack parsing for a marginal
    // gain. Extension URLs are never exposed to the page world in the first
    // place, so there was nothing to redact from a page-visible stack.

    // IMP-87: the `performance.getEntriesByType` block that used to live here is
    // gone. It called the native method and returned its array unchanged, so the
    // timing jitter was again the whole effect - in the ISOLATED realm, where the
    // page has its own `Performance` and can never see the wrapper. The native
    // method keeps its identity and its arity.

    // P-9: the `document.hidden` / `visibilityState` redefinitions that used
    // to live here are gone. They were pass-through wrappers - the returned
    // value was the native one - whose only effect was a timing jitter in the
    // ISOLATED world, where page script reads its own copy of the prototype
    // and can never observe them. That is the PROP-14 class exactly (compare
    // hooks_media.js sampleRate and hooks_sensors.js getModifierState), and
    // this pair did the same descriptor damage on the way: they redefined
    // two ENUMERABLE natives with `enumerable: false`, deleting `hidden` and
    // `visibilityState` from `Object.keys(Document.prototype)`. The MAIN
    // world already declined to patch them for the same reason (GAP-05).

    // IMP-35: the `Atomics.wait` pass-through block that used to live here is
    // gone. It returned the native result unchanged and only added a timing
    // jitter inside the ISOLATED world, where page script has its own Atomics
    // and can never observe the wrapper - the PROP-14 class again (compare the
    // `document.hidden` pair above). On the way it replaced an ENUMERABLE
    // native with a non-enumerable own property, deleting `wait` from
    // `Object.keys(Atomics)` - a one-line oracle for a surface that protects
    // nothing. The MAIN world never patched it either.
  });
})();
