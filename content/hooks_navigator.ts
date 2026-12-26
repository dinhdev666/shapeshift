// Navigator property masking with deterministic fuzz.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installNavigatorHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'navigator';
    installNavigatorHooks.surface = SURFACE;
    if (!env || !env.config?.enableNavigatorFuzz) return;
    // P2 (5.2): every other surface guards against a second install; this one
    // did not, so a re-run re-defined the same accessors and left two stacked
    // timing wrappers on navigator. Skip when this object is already patched.
    if (globalThis.ssStealth && globalThis.ssStealth.isPatched(navigator)) return;
    if (globalThis.ssStealth) globalThis.ssStealth.markPatched(navigator);
    // P1: these draws used the streaming PRNG, so hardwareConcurrency,
    // deviceMemory and the language order changed on every load while the rest
    // of the persona stayed put. Key them on the seed instead.
    // BUG-04: the `:nav:langorder` fraction helper that used to live here is
    // gone with the rotation it fed - the language persona is picked by an
    // integer hash modulo a table now, exactly like the MAIN world, so a
    // fractional draw has no caller left.
    const navSeed = (env.seed >>> 0) || 0;
    const { config } = env;
    const navCfg: any = config.navigator || {};

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, false);

    function defineGetter (obj, prop, getter, fallbackObj) {
      let resistantGetter: (() => any) | null = null;
      try {
        // Wrap getter with timing resistance
        resistantGetter = function() {
          // Track statistics
          globalThis.ssHookTrack('navigatorReads');

          globalThis.ssJitterFull();
          return getter.call(this);
        };

        // IMP-19: a native accessor is named 'get <prop>' (`get
        // hardwareConcurrency`), so an anonymous wrapper - or one that keeps
        // the inferred name of the variable it was assigned to - is a
        // one-descriptor tell. `name` is configurable, so it is restamped
        // here rather than spelled into the function expression.
        Object.defineProperty(resistantGetter, 'name', {
          value: 'get ' + prop
        });

        // configurable: true so a later stage (re-init, another surface) can
        // redefine the property. A non-configurable descriptor here permanently
        // blocked every other hook from touching the same navigator field.
        // P1 5.3 (own-property leak): a shadow defined on the navigator
        // INSTANCE shows up in Object.getOwnPropertyNames(navigator), while
        // real Chrome keeps hardwareConcurrency/deviceMemory/languages as
        // accessors on Navigator.prototype and the instance owns nothing.
        // Define on the prototype so the own-property list stays empty.
        //
        // P-9: the enumerable flag comes off the descriptor being replaced.
        // This comment used to claim the native accessors are non-enumerable;
        // measured in Chromium, `Navigator.prototype` exposes
        // hardwareConcurrency / language / languages / maxTouchPoints /
        // platform / userAgent / appVersion / vendor / plugins / mimeTypes /
        // webdriver as ENUMERABLE accessors, so a literal `false` deleted the
        // name from `Object.keys(Navigator.prototype)` - a one-line detector
        // built out of the patch (AGENTS.md §3 rule 5).
        const nativeDescriptor = Object.getOwnPropertyDescriptor(obj, prop);
        Object.defineProperty(obj, prop, {
          get: resistantGetter!,
          configurable: true,
          enumerable: nativeDescriptor ? nativeDescriptor.enumerable : false
        });
      } catch (e) {
        // Some props may be non-configurable on the prototype: fall back to
        // defining on the navigator instance itself so the field is still
        // patched rather than silently left at the real value.
        const target = fallbackObj && fallbackObj !== obj ? fallbackObj : null;
        if (target) {
          try {
            // P-9: same rule as the prototype path - copy the flag instead of
            // inventing one.
            const targetDescriptor = Object.getOwnPropertyDescriptor(target, prop);
            Object.defineProperty(target, prop, {
              get: getter,
              configurable: true,
              enumerable: targetDescriptor ? targetDescriptor.enumerable : false
            });
            if (globalThis.ssConfig && globalThis.ssConfig.debug) {
              console.log('[shapeshift][navigator] patched', prop, 'on instance fallback');
            }
            return;
          } catch (_) {
            // leave unpatched; reported below
          }
        }
        if (globalThis.ssConfig && globalThis.ssConfig.debug) {
          console.log('[shapeshift][navigator] could not patch', prop, ((e as any) && (e as any).message ? (e as any).message : String(e)));
        }
      }
    }

    safeWrap(() => {
      const nav = window.navigator;
      // Every navigator field belongs on Navigator.prototype, not on the
      // instance (see defineGetter's own-property note below).
      const navTarget = Object.getPrototypeOf(nav) || nav;

      // FEAT-02: the core count, the memory class and the locale now come from
      // the persona record (core/persona.js) - the SAME record the MAIN world
      // derives from the same seed - so this world cannot answer a different
      // machine than the page sees. That split was real: this side used a
      // +/-1 choice table for cores while MAIN used `max(2, real + hash % 5 - 2)`
      // and `max(4, ...)` for memory, which emitted 14-18, a value
      // `Navigator.deviceMemory` cannot hold.
      //
      // The module is a manifest dependency loaded before this file; when it is
      // absent (a bare harness), the fields are left native rather than guessed,
      // because a guessed value here is exactly the world-split bug.
      const persona = typeof globalThis.ssCreatePersona === 'function'
        ? globalThis.ssCreatePersona(navSeed, { pin: config.persona })
        : null;

      // P1 (default mismatch): every branch used a truthy test, so an absent
      // config key meant "off" here while the MAIN world treats absent as "on"
      // (`!== false`). A fresh install with no stored config therefore got the
      // fuzz in one world and the real value in the other - a one-line oracle.
      // Both worlds now share the same opt-out semantics.
      if (persona && navCfg.fuzzHardwareConcurrency !== false &&
          typeof nav.hardwareConcurrency === "number") {
        defineGetter(navTarget, "hardwareConcurrency", () => persona.cores, nav);
      }

      // ORACLE-01: the memory class is picked from the legal
      // 0.25/0.5/1/2/4/8 set on the persona, not fuzzed from the real value.
      if (persona && navCfg.fuzzDeviceMemory !== false &&
          typeof nav.deviceMemory === "number") {
        defineGetter(navTarget, "deviceMemory", () => persona.memory, nav);
      }

      // BUG-04 (world split): this side used to ROTATE the real
      // navigator.languages by a ':nav:langorder' draw while the MAIN world
      // installed a spoofed list keyed on ':nav:lang' - so the two worlds
      // disagreed about the page's languages, and the spoofed list (the one the
      // worker shim repeats) was the one the page actually saw.
      //
      // ORACLE-02/ORACLE-04: the list now comes from the persona record, which
      // pairs the locale with the timezone, and the condition is the same
      // `shuffleLanguages` gate the MAIN world applies to BOTH the navigator and
      // the Intl surface - a `null` locale means the host's DST rules matched no
      // zone we could offer, and then the real locale is the only coherent one.
      // IMP-30: the language list is part of the zone+locale bundle, so it
      // reads the same toggle the Intl mirror does. Gating it on
      // `enableUserAgentProtection` (false by default) while the zone was
      // spoofed by default is what let `navigator.language` answer the host
      // locale next to a persona `Intl` zone.
      if (config.enableTimezoneProtection &&
          navCfg.shuffleLanguages !== false &&
          persona && persona.languages) {
        // BUG-36: native `navigator.languages` is ONE frozen array instance -
        // `navigator.languages === navigator.languages` is true,
        // `Object.isFrozen` is true, and `push` throws. A fresh mutable slice
        // per read was an allocation and a one-line oracle (and the self-test
        // saw a different array than the page). Freeze the persona list once at
        // install and return that same instance.
        const languages = Object.freeze((persona.languages as string[]).slice());
        // A real browser keeps `language === languages[0]`; reporting the host's
        // primary language beside a spoofed list is a one-line oracle, so
        // `language` is served from the same tuple rather than left native.
        defineGetter(navTarget, "language", () => languages[0], nav);
        defineGetter(navTarget, "languages", () => languages, nav);
      }
    });
  });
})();
