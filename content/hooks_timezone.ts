// Timezone and locale protection (ISOLATED mirror of the MAIN-world block).
// Spoofs the timezone NAME and the Intl locale, and nothing else:
// IMPORTANT: Does NOT modify getTimezoneOffset() to avoid breaking time-based functionality.
//
// Both values come from the shared persona record (core/persona.js), which pairs
// a zone with a locale from the same region and filters candidate zones by DST
// RULES rather than by today's offset - so this copy and the page agree, and
// neither changes with the season (ORACLE-02 / ORACLE-22).
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installTimezoneHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'timezone';
    installTimezoneHooks.surface = SURFACE;
    if (!env) return;
    const { config } = env;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'timezone');

    // FEAT-02: one persona record per identity (core/persona.js), derived from
    // the same seed the page world uses. Changing the zone here can no longer
    // contradict `navigator.language` there: the locale IS a field of the same
    // record, and the zone was chosen from the region that locale names.
    const tzSeed = (env.seed >>> 0) || 0;
    const persona: any = typeof globalThis.ssCreatePersona === 'function'
      ? globalThis.ssCreatePersona(tzSeed, { pin: config.persona })
      : null;

    // ORACLE-02 / ORACLE-22: the candidate table and the `getTimezoneOffset()`
    // key are gone. They were the bug: the zone was picked from
    // `':tz:' + new Date().getTimezoneOffset()`, so an identity's zone was a
    // function of today's DST state as much as of the seed, and the locale
    // beside it came from an unrelated draw - `es-ES` at `Asia/Bangkok`. The
    // persona filters candidate zones by their DST RULES (offsets on two fixed
    // instants) and pairs the pick with a locale from that zone's own region.
    const spoofedTimezone = config.enableTimezoneProtection &&
      persona && persona.zone && persona.locale
      ? persona.zone
      : null;

    if (config.enableTimezoneProtection && !spoofedTimezone) {
      // Coherence beats coverage: the real zone and the real locale are the only
      // pair guaranteed to agree, so nothing is spoofed for this host.
      log('[shapeshift][timezone] No coherent zone for this host, protection left off');
    }
    if (spoofedTimezone) {
      log(`[shapeshift][timezone] Spoofed timezone: ${spoofedTimezone}`);
    }

    // DO NOT HOOK getTimezoneOffset() - it must return the real offset!
    // This ensures calendars, time pickers, and time-based functionality work correctly.

    // Hook Intl.DateTimeFormat to return spoofed timezone name
    if (spoofedTimezone) safeWrap(() => {
      const OrigDateTimeFormat = Intl.DateTimeFormat;
      if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(OrigDateTimeFormat)) {
        globalThis.ssStealth.markPatched(OrigDateTimeFormat);

        // P2 5.5 (own-property leak / cross-world parity): this used to assign a
        // fresh closure to EVERY formatter instance, so
        // `Object.getOwnPropertyNames(new Intl.DateTimeFormat())` reported
        // ['resolvedOptions'] where real Chrome reports [] - a one-line oracle -
        // and it disagreed with page_world_injector.js, which patches the shared
        // prototype. One prototype patch keeps both worlds presenting the same
        // surface, and the instance's own property list stays empty.
        const origResolvedOptions = OrigDateTimeFormat.prototype.resolvedOptions;
        OrigDateTimeFormat.prototype.resolvedOptions = function () {
          // Track statistics
          if (globalThis.ssStatsTracker) {
            globalThis.ssStatsTracker.increment('timezoneReads');
          }

          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
          }

          const options = origResolvedOptions.call(this);
          // Only spoof the timezone name, offset remains unchanged
          options.timeZone = spoofedTimezone;
          return options;
        };

        // GAP-09: the constructor replacement that used to sit here returned
        // `new OrigDateTimeFormat(...arguments)`, i.e. exactly what the native
        // constructor returns - it protected nothing while breaking both
        // measured identity facts: `Object.getPrototypeOf(Intl.DateTimeFormat)
        // === Function.prototype` became false and
        // `new Intl.DateTimeFormat().constructor === Intl.DateTimeFormat` became
        // false. The MAIN world never replaced the constructor (it patches
        // `resolvedOptions` on the prototype only), so this also made the two
        // worlds present different realm shapes. The prototype patch above is
        // the whole protection.
        log('[shapeshift][timezone] Intl.DateTimeFormat hooked');
      }
    });

    // ========================================================================
    // INTL LOCALE MIRROR (IMP-04 / ORACLE-03)
    //
    // The page cannot observe this world, but the diagnostic self-test does, and
    // it has to sample the same surface the page sees. The MAIN world patches
    // `resolvedOptions` on EVERY locale-reporting Intl constructor - the six it
    // used to leave native were one `new Intl.Collator()` away from contradicting
    // `navigator.language` - and this is the identical patch over the identical
    // table, chained over whatever the timezone block above already installed.
    //
    // The gate is the same single predicate the navigator accessors and the MAIN
    // world use (ORACLE-04), including `shuffleLanguages`: with the toggle off,
    // the locale must stay real on BOTH surfaces instead of only one.
    // ========================================================================
    safeWrap(() => {
      const langConfig: any = config.navigator || {};
      const localeSpoofEnabled = !!config.enableUserAgentProtection &&
        langConfig.shuffleLanguages !== false &&
        persona && persona.locale;
      if (!localeSpoofEnabled) return;

      let canonicalLocale = persona.locale;
      try {
        canonicalLocale = Intl.getCanonicalLocales(persona.locale as string)[0] || persona.locale;
      } catch (e) { /* keep the table value */ }

      const LOCALE_CONSTRUCTORS = [
        'DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules',
        'RelativeTimeFormat', 'Segmenter', 'ListFormat', 'DisplayNames'
      ];
      for (let i = 0; i < LOCALE_CONSTRUCTORS.length; i++) {
        const ctor = Intl[LOCALE_CONSTRUCTORS[i]];
        const proto = ctor && ctor.prototype;
        if (!proto || typeof proto.resolvedOptions !== 'function') continue;
        // PROP-15 (GAP-85): this loop had NO guard at all, so a second injection
        // chained a second mirror over the first - two locale rewrites per call
        // and one more layer per injection. Guard on, and mark, the function that
        // is about to be installed.
        if (globalThis.ssStealth && globalThis.ssStealth.isPatched(proto.resolvedOptions)) continue;
        // Chain over what is in force NOW: the timezone block above may already
        // have replaced this one, and the wrapper has to call THAT so the zone
        // stays overridden too.
        const origLocaleResolvedOptions = proto.resolvedOptions;
        // Descriptor-faithful: `resolvedOptions` is an ENUMERABLE native method,
        // so a hard-coded `enumerable: false` would delete its name from
        // `Object.keys(Intl.NumberFormat.prototype)` (AGENTS.md section 3). Copy
        // the flags off the descriptor being replaced.
        const nativeScaleDesc = Object.getOwnPropertyDescriptor(proto, 'resolvedOptions');
        const installedLocaleMirror = function resolvedOptions () {
          const options = origLocaleResolvedOptions.call(this);
          if (options && typeof options === 'object') {
            options.locale = canonicalLocale;
            // Only the fields this constructor actually reports: a Collator
            // has no `calendar` key, and adding one would be an own property
            // the native never returns.
            if ('calendar' in options) options.calendar = 'gregory';
            if ('numberingSystem' in options) options.numberingSystem = 'latn';
          }
          return options;
        };
        Object.defineProperty(proto, 'resolvedOptions', {
          value: installedLocaleMirror,
          writable: nativeScaleDesc ? nativeScaleDesc.writable === true : true,
          enumerable: nativeScaleDesc ? nativeScaleDesc.enumerable === true : false,
          configurable: true
        });
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedLocaleMirror);
      }
      log('[shapeshift][timezone] Intl locale mirror installed:', canonicalLocale);
    });

    // Date.prototype.toLocaleString / toLocaleDateString / toLocaleTimeString
    // are deliberately NOT overridden any more. Injecting a timeZone into every
    // call rewrote date and time formatting for the whole page (calendars, time
    // pickers, log output), and it contradicted the getTimezoneOffset() contract
    // this file already relies on: the real offset stays real, so the formatted
    // wall-clock time must stay real too. The zone NAME exposed through
    // Intl.DateTimeFormat().resolvedOptions() is the surface that is spoofed.
  });
})();
