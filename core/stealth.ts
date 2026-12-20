// Stealth utilities to hide extension fingerprinting.
// Prevents detection via Symbol-based tracking and minimal global pollution.
(function () {
  // Use Symbols instead of string properties to avoid detection. The
  // description is only a debugging label, but it must not resurrect the
  // retired fp* namespace (AGENTS.md rule 1).
  const patchedMarker = Symbol('ss.patched');

  // WeakMap to track patched objects without adding properties
  const patchedObjects = new WeakMap<object, boolean>();

  // Check if an object/function has been patched
  //
  // IP-17: the parameter used to be `any` and the body read `obj[patchedMarker]`
  // unguarded. `isPatched` is called from every hook install body with whatever
  // the surface found - a revoked Proxy, a cross-realm object whose getters throw,
  // a primitive a buggy hook passed through - and a throw there aborted the whole
  // install, i.e. the guard turned a recoverable surface into a failed one. The
  // type is `unknown` (the caller's value is not trusted) and the symbol read is
  // wrapped: an object that cannot be inspected is simply "not patched", which is
  // the same answer as before and never throws.
  function isPatched(obj: unknown): boolean {
    if (!obj) return false;
    try {
      // IP-17: narrow before the symbol read. Only an object - a function is
      // one too - can carry `patchedMarker`, so every primitive answers "not
      // patched" here instead of reaching the WeakMap or the property read. A
      // revoked Proxy still throws on the read and is swallowed below, so the
      // guard stays total without `any`.
      if (typeof obj !== 'object' && typeof obj !== 'function') return false;
      const target = /** @type {object} */ (obj);
      const marked = /** @type {Record<symbol, unknown>} */ (target);
      return patchedObjects.has(target) || marked[patchedMarker] === true;
    } catch (_) {
      return false;
    }
  }

  // Mark an object/function as patched
  function markPatched(obj: object | null | undefined): void {
    if (!obj) return;
    try {
      // Try WeakMap first (cleaner)
      patchedObjects.set(obj, true);
    } catch (_) {
      // Fallback to Symbol if WeakMap fails
      try {
        Object.defineProperty(obj, patchedMarker, {
          value: true,
          writable: false,
          enumerable: false,
          configurable: false
        });
      } catch (_) {
        // If both fail, silently continue
      }
    }
  }

  // Clean up globals to minimize fingerprinting surface
  function cleanupGlobals(): void {
    // The real non-enumerable list lives in makeNonEnumerable below.

    // P2: ssStatsTracker was missing from this list, so it stayed an
    // enumerable own property of globalThis and was trivially discoverable.
    // P2: the list was a partial enumeration, so every `ss*` global added after
    // it was written stayed an enumerable own property of globalThis - one
    // `Object.keys(globalThis)` away from revealing the extension. The whole
    // namespace is now covered, including the KDF/PRNG helpers that leaked
    // (ssDeriveStrongSeed, ssDeriveSeedSimple, ssDeriveSurfaceSeed) and the
    // config/salt loaders.
    // P2: the list is now the *complete* set of ss* globals the runtime
    // assigns, verified by scripts/verify.ts. The schema aliases
    // (ssConfigSchema, ssFlatDefaults, ssFlatToNested) and
    // ssNormalizeConfig were added after this list was written and stayed
    // enumerable, which is exactly the drift the gate now prevents.
    const makeNonEnumerable: string[] = [
      'ssConfig', 'ssLoadConfig', 'ssValidateConfig', 'ssMigrateConfig', 'ssNormalizeConfig', 'ssFlattenConfig',
      'ssApplySiteOverrides', 'ssSetOriginOverrides',
      'ssGetSalt', 'ssConfigSchema', 'ssFlatDefaults',
      'ssFlatToNested', 'ssDeriveSeed', 'ssDeriveSeedSimple',
      'ssDeriveStrongSeed', 'ssDeriveSurfaceSeed', 'ssDeriveStrongSeedAsync', 'ssDeriveSurfaceSeedAsync', 'ssHashString', 'ssMixString',
      'ssClampIterations', 'ssFnvInit', 'ssFnvUpdate', 'ssCreatePRNG',
      'ssPRNG', 'ssNoise', 'ssEnv', 'ssReady',
      // BUG-15: content_main.js publishes the self-test's MAIN-world sample
      // request under this stable name; it is a namespace global like the rest.
      'ssRequestMainSample',
      // SHAPE-13: the surface labels the shared ssHookWrap recorded. It is a
      // global because the hooks run in separate files; it must be as invisible
      // as the rest of the namespace.
      'ssHookFailures',
      // SHAPE-13: the one wrapper every hooks_*.js file runs its install body
      // through lives in content/hook_support.js. It is a global because the
      // hooks run in separate files, so it must be as invisible as the rest of
      // the namespace.
      'ssHookWrap',
      // The shared counter wrapper content/hook_support.js publishes for every
      // hook install body; a global for the same reason as ssHookWrap.
      'ssHookTrack',
      // The timing-jitter guards and the interface-method definer that
      // content/hook_support.js publishes for the hooks. Globals for the same
      // reason as ssHookWrap, and three more names Object.keys(globalThis)
      // would otherwise expose.
      'ssJitter', 'ssJitterFull', 'ssJitterExecution', 'ssDefineInterfaceMethod',
      'ssMergeOriginOverrides',
      'ssHookInstallers', 'ssTestFingerprint', 'ssTestFingerprintReport', 'ssTimingUtils', 'ssStatsTracker',      // P2 7.1: the seed-epoch bump is part of the same namespace and
      // would otherwise be the only ss* globals visible to Object.keys().
      // IMP-17(a): the epoch is a SIGNAL only - it is bumped on a config or
      // salt change and nothing re-derives from it yet, so a rotated identity
      // is picked up on the next navigation, not on an already-installed hook.
      'ssBumpSeedEpoch',
      // Session coherence: core/chrome-versions.js exposes the real-Chrome version
      // table and its picker to the ISOLATED world (page_world_injector.js
      // inlines its own copy for the MAIN world). Both names would otherwise
      // be enumerable and give the extension away in one Object.keys() call.
      'ssChromeStableVersions', 'ssPickChromeVersion',
      // P7: the ring circumference constant is a UI layout value, not a config
      // knob, but it is still an ss-prefixed global that Object.keys() would
      // expose. It belongs in the same non-enumerable set.
      'ssRingCircumference',
      // IMP-4: the shared counter list and its summing helper are ss-prefixed
      // globals read by the popup and the Options page; leaving them enumerable
      // would put two more names in Object.keys(globalThis).
      'ssStatCategories', 'ssSumStats',
      // P4: the worker shim builder is a content/worker_shim.js global that
      // must not appear in Object.keys(globalThis).
      'ssBuildWorkerShim',
      // IMP-3: the schema's numeric bounds table is exposed from core/config.js
      // so a reader can inspect the clamp ssMergeOriginOverrides applies. It is
      // an ss-prefixed global and must stay non-enumerable like the rest of the
      // namespace.
      'ssConfigNumericBounds',
      // BUG-13: the single "is this origin protected?" predicate lives in
      // core/config.js and is the definition the popup, the Options page and
      // content/bootstrap.js must call instead of re-deriving the rule. It is
      // an ss* global like the rest, so it belongs in the same concealed set -
      // scripts/verify.ts fails the build if an assigned ss* name is missing
      // from this list.
      'ssOriginEnabled',
      // FEAT-02: the persona derivation lives in core/persona.js and is read by
      // every surface in the ISOLATED world (navigator, timezone, screen). One
      // more ss-prefixed global on the window object, so it belongs in the same
      // concealed set as the rest of the namespace.
      'ssCreatePersona',
      // GAP-91: the shared salt-scope predicate lives in core/salts.js and is
      // read by content/bootstrap.js so both agree on what a usable scope is.
      'ssIsValidSaltScope',
      // Anti-bot guard: core/antibot.js publishes one predicate set that
      // content/bootstrap.js calls before installing anything. An enumerable
      // `ssAntiBot` would put the extension's name in Object.keys(globalThis) on
      // every challenged page - the one document where staying invisible matters
      // most.
      'ssAntiBot',
      // IP-35: the shared constant tables (WebRTC modes, connection profiles,
      // codec/font families) live in core/shared-tables.js and are read by the
      // hooks in this world. They are an ss-prefixed global like the rest, and
      // `Object.keys(globalThis)` is the first thing a detector prints.
      'ssSharedTables'
      // PROP-01: `ssDateZoneLabel` was listed here, but the value it described was
      // published by page_world_injector.js in the MAIN world - and this list is
      // swept by cleanupGlobals() from content_main.js in the ISOLATED world, so
      // the entry never concealed anything. The label is closure state in the
      // injector now and there is no name left to hide.
    ];

    makeNonEnumerable.forEach(prop => {
      if (prop in globalThis) {
        try {
          const value = globalThis[prop];
          delete globalThis[prop];
          Object.defineProperty(globalThis, prop, {
            value: value,
            writable: true,
            enumerable: false, // Hide from Object.keys(), for..in, etc.
            configurable: true
          });
        } catch (_) {
          // Ignore if property is non-configurable
        }
      }
    });
  }

  // Expose stealth utilities
  globalThis.ssStealth = {
    isPatched,
    markPatched,
    cleanupGlobals
  };

  // Make ssStealth itself non-enumerable
  try {
    const value = globalThis.ssStealth;
    delete globalThis.ssStealth;
    // P2: configurable: false made cleanupGlobals() (or any later stage that
    // needs to replace the helper) fail silently forever. It stays
    // non-enumerable, which is the part that actually hides it from the page.
    Object.defineProperty(globalThis, 'ssStealth', {
      value: value,
      writable: true,
      enumerable: false,
      configurable: true
    });
  } catch (_) {
    // Ignore if fails
  }
})();
