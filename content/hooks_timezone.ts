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
    //
    // IMP-30 / R3-01: the zone and the locale are two halves of one persona, but
    // they do NOT share one gate. The ZONE is the `enableTimezoneProtection`
    // surface - README's Timezone row: a zone is only replaced by one whose DST
    // signature and ISO country both match the host's, so it cannot contradict
    // the request's IP - and the MAIN world has always patched it on that
    // predicate alone (`zoneSpoofEnabled` in page_world_injector.js). IMP-30
    // folded the mirror into the language predicate, so with the schema defaults
    // (`shuffleLanguages: false`) this world answered the HOST zone while the
    // page answered the persona's: one identity, two zones, and the Options
    // self-test - which samples THIS world - printed the host one. The LOCALE
    // mirror keeps the extra gate, because the locale is the surface
    // `navigator.language` describes and it has to move with it.
    const langConfig: any = config.navigator || {};
    const zoneSpoofEnabled = !!config.enableTimezoneProtection &&
      !!persona && !!persona.zone && !!persona.locale;
    const localeSpoofEnabled = zoneSpoofEnabled &&
      langConfig.shuffleLanguages !== false;
    const spoofedTimezone = zoneSpoofEnabled ? persona.zone : null;

    if (config.enableTimezoneProtection && !spoofedTimezone) {
      // Coherence beats coverage: with no zone that shares the host's country and
      // DST signature there is nothing to report, so the real zone stays - which
      // is the only value guaranteed to agree with the real locale.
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
        // IMP-05: what the HOST answers for a formatter built with no options,
        // read before the patch goes in. `resolvedOptions()` takes no arguments,
        // so this is the only way the wrapper can tell "the caller named a zone"
        // from "the caller named nothing" without touching the constructor -
        // GAP-09 removed that replacement because it broke
        // `Object.getPrototypeOf(Intl.DateTimeFormat) === Function.prototype`
        // and `new Intl.DateTimeFormat().constructor === Intl.DateTimeFormat`,
        // and the MAIN world never replaced it. A WeakMap keyed on the instance
        // would need the same constructor patch to be filled, and an own property
        // on the instance is the leak P2 5.5 just removed.
        let hostZone = null;
        try {
          hostZone = origResolvedOptions.call(new OrigDateTimeFormat()).timeZone || null;
        } catch (e) { hostZone = null; }
        OrigDateTimeFormat.prototype.resolvedOptions = function () {
          // Track statistics
          globalThis.ssHookTrack('timezoneReads');

          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
          }

          const options = origResolvedOptions.call(this);
          // Only spoof the timezone name, offset remains unchanged.
          // IMP-05: and only when the caller did not name one. A request that
          // names no zone resolves to the HOST zone, so that is the value which
          // means "nothing was requested" (the host zone itself counts: asking
          // for the zone the machine is in is the same request). Substituting
          // unconditionally reported the persona zone while `.format()` still
          // printed Tokyo wall clock - a one-line detector and a functional
          // break for every page that formats in a zone of its own.
          if (options && typeof options === 'object' &&
              (!options.timeZone || options.timeZone === hostZone)) {
            options.timeZone = spoofedTimezone;
          }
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
    // the locale must stay real on BOTH surfaces instead of only one. R3-01: the
    // LOCALE half is the one that reads `shuffleLanguages` - the zone half above
    // is the `enableTimezoneProtection` surface and follows the page world.
    // ========================================================================
    safeWrap(() => {
      if (!localeSpoofEnabled) return;

      let canonicalLocale = persona.locale;
      try {
        canonicalLocale = Intl.getCanonicalLocales(persona.locale as string)[0] || persona.locale;
      } catch (e) { /* keep the table value */ }

      // IMP-05: the host's own default locale, read before the first mirror goes
      // in. A request that names no locale resolves to it, so it is the value
      // that means "the caller named nothing" - the same rule the zone block
      // above applies to `timeZone`. The zone wrapper leaves `locale` alone, so
      // this read still answers the host default.
      let hostLocale = null;
      try {
        hostLocale = new Intl.DateTimeFormat().resolvedOptions().locale || null;
      } catch (e) { hostLocale = null; }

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
            // IMP-05: only a request that resolved to the host default is
            // rewritten. `new Intl.NumberFormat('ja-JP').resolvedOptions()
            // .locale` has to keep answering 'ja-JP' - reporting the persona
            // locale beside Japanese-formatted output is the same one-line
            // detector the zone substitution was.
            if (!options.locale || options.locale === hostLocale) {
              options.locale = canonicalLocale;
            }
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
