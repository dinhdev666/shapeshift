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
    // key are gone. The zone was picked from today's offset and paired with an
    // unrelated locale; the persona filters candidate zones by their DST RULES
    // and pairs the pick with a locale from that zone's own region.
    //
    // IMP-30 / R3-01: the zone and the locale are two halves of one persona, but
    // they do NOT share one gate. The ZONE is the `enableTimezoneProtection`
    // surface; the LOCALE mirror keeps the extra `shuffleLanguages` gate, because
    // the locale is the surface `navigator.language` describes and it has to
    // move with it.
    const langConfig: any = config.navigator || {};
    const zoneSpoofEnabled = !!config.enableTimezoneProtection &&
      !!persona && !!persona.zone && !!persona.locale;
    const localeSpoofEnabled = zoneSpoofEnabled &&
      langConfig.shuffleLanguages !== false;
    const spoofedTimezone = zoneSpoofEnabled ? persona.zone : null;

    if (config.enableTimezoneProtection && !spoofedTimezone) {
      // Coherence beats coverage: with no zone that shares the host's country and
      // DST signature there is nothing to report, so the real zone stays.
      log('[shapeshift][timezone] No coherent zone for this host, protection left off');
    }
    if (spoofedTimezone) {
      log(`[shapeshift][timezone] Spoofed timezone: ${spoofedTimezone}`);
    }

    // DO NOT HOOK getTimezoneOffset() - it must return the real offset!
    // This ensures calendars, time pickers, and time-based functionality work correctly.

    // ========================================================================
    // UNIFIED INTL WRAPPER (BUG-17, mirrors page_world_injector.js)
    //
    // The old wrappers compared the resolved locale/zone with the host default
    // and treated equality as "nothing was requested", so
    // `new Intl.NumberFormat('en-US')` on an en-US host reported the persona
    // locale while formatting in en-US. `resolvedOptions` also forced
    // calendar:'gregory' / numberingSystem:'latn' even for explicit ar-EG,
    // th-TH or Japanese-era requests. Every wrapped instance now records
    // whether each field was explicitly supplied, and only genuinely
    // unspecified fields take the persona default. Explicit host-default-equal
    // arguments are honoured in BOTH the report and the formatting.
    // ========================================================================
    if (zoneSpoofEnabled) safeWrap(() => {
      const OrigIntlDateTimeFormat = Intl.DateTimeFormat;
      const spoofedLocale = (persona.languages && persona.languages[0]) || persona.locale;
      const spoofedCalendar = 'gregory';
      const spoofedNumberingSystem = 'latn';
      const INTL_LOCALE_CONSTRUCTORS = [
        'DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules',
        'RelativeTimeFormat', 'Segmenter', 'ListFormat', 'DisplayNames'
      ];
      let canonicalLocale = spoofedLocale;
      if (localeSpoofEnabled && canonicalLocale) {
        try {
          canonicalLocale = Intl.getCanonicalLocales(canonicalLocale)[0] || canonicalLocale;
        } catch (_) { /* keep the table value */ }
      }
      function nativeEnumerable (target, prop) {
        const desc = Object.getOwnPropertyDescriptor(target, prop);
        return desc ? desc.enumerable === true : false;
      }
      const markPatched = (fn) => {
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(fn);
      };
      const isPatched = (fn) => !!(globalThis.ssStealth && globalThis.ssStealth.isPatched(fn));

      const intlInstanceState = new WeakMap<object, any>();
      const intlExplicitFlags = function (args, options) {
        const locales = args[0];
        // `undefined`, an omitted argument and `[]` ask for the default locale,
        // which is exactly the answer being substituted. `null` is an explicit
        // (invalid) request left for the native constructor to reject.
        const localeExplicit = !(args.length === 0 || locales === undefined ||
          (Array.isArray(locales) && locales.length === 0));
        const flags = {
          localeExplicit: localeExplicit,
          timeZoneExplicit: false,
          calendarExplicit: false,
          numberingSystemExplicit: false
        };
        try {
          if (options && typeof options === 'object') {
            if (options.timeZone !== undefined) flags.timeZoneExplicit = true;
            if (options.calendar !== undefined) flags.calendarExplicit = true;
            if (options.numberingSystem !== undefined) flags.numberingSystemExplicit = true;
          }
        } catch (_) { /* a throwing options getter reaches the native call */ }
        return flags;
      };

      const LOCALE_PROTOS: Array<{ name: string; proto: any; resolvedLocale: any }> = [];
      for (let i = 0; i < INTL_LOCALE_CONSTRUCTORS.length; i++) {
        const ctorName = INTL_LOCALE_CONSTRUCTORS[i];
        const ctor = Intl[ctorName];
        if (!ctor || !ctor.prototype) continue;
        // The locale the engine RESOLVES for the persona tag can be
        // canonicalised differently per constructor (vi-VN -> vi for
        // Collator/PluralRules, unchanged for DateTimeFormat). Report that
        // resolved form when the locale was replaced, exactly as the native
        // constructor asked for the same tag would.
        let resolvedLocale = canonicalLocale;
        try {
          if (canonicalLocale) {
            const probe = new ctor(canonicalLocale);
            const resolved = probe.resolvedOptions();
            if (resolved && typeof resolved.locale === 'string') resolvedLocale = resolved.locale;
          }
        } catch (_) { /* constructors needing options keep the tag */ }
        LOCALE_PROTOS.push({ name: ctorName, proto: ctor.prototype, resolvedLocale: resolvedLocale });
      }

      // Wrap every locale-reporting constructor once, preserving new.target so
      // `class X extends Intl.NumberFormat` returns an X instance.
      for (let i = 0; i < INTL_LOCALE_CONSTRUCTORS.length; i++) {
        const ctorName = INTL_LOCALE_CONSTRUCTORS[i];
        const OrigCtor = Intl[ctorName];
        if (typeof OrigCtor !== 'function') continue;
        if (isPatched(OrigCtor)) continue;
        const wrapped = function (_locales, _options) {
          const args = Array.prototype.slice.call(arguments);
          const flags = intlExplicitFlags(args, args[1]);
          if (localeSpoofEnabled && canonicalLocale && !flags.localeExplicit) {
            if (args.length === 0) args.push(canonicalLocale);
            else args[0] = canonicalLocale;
          }
          // Reflect.construct keeps a subclass's new.target; `new OrigCtor`
          // silently returned a base instance for `class X extends ...`.
          const instance: any = Reflect.construct(OrigCtor, args, new.target || OrigCtor);
          try { intlInstanceState.set(instance, flags); } catch (_) { /* frozen instance */ }
          return instance;
        };
        try {
          wrapped.prototype = OrigCtor.prototype;
          try {
            const staticDesc = Object.getOwnPropertyDescriptor(OrigCtor, 'supportedLocalesOf');
            if (staticDesc && typeof staticDesc.value === 'function') {
              Object.defineProperty(wrapped, 'supportedLocalesOf', {
                value: staticDesc.value,
                writable: staticDesc.writable === true,
                enumerable: staticDesc.enumerable === true,
                configurable: true
              });
            }
          } catch (_) { /* keep the wrapper without the static */ }
          // GAP-60: the shared prototype must name the wrapper as its owner.
          try {
            const ctorDesc = Object.getOwnPropertyDescriptor(OrigCtor.prototype, 'constructor');
            Object.defineProperty(OrigCtor.prototype, 'constructor', {
              value: wrapped,
              writable: true,
              enumerable: ctorDesc ? ctorDesc.enumerable === true : false,
              configurable: true
            });
          } catch (_) { /* frozen prototype: instanceof still holds */ }
          Object.defineProperty(wrapped, 'name', { value: ctorName, configurable: true });
          Object.defineProperty(wrapped, 'length', { value: OrigCtor.length, configurable: true });
          const intlDesc = Object.getOwnPropertyDescriptor(Intl, ctorName);
          Object.defineProperty(Intl, ctorName, {
            value: wrapped,
            writable: intlDesc ? intlDesc.writable === true : true,
            enumerable: intlDesc ? intlDesc.enumerable === true : false,
            configurable: true
          });
          markPatched(wrapped);
        } catch (_) { /* leave the native constructor in place */ }
      }

      // One resolvedOptions patch per constructor prototype, chained over
      // whatever is in force now. Explicit locale/timeZone/calendar/
      // numberingSystem values survive untouched; persona defaults fill only
      // genuinely unspecified fields, and calendar/numberingSystem are
      // normalised ONLY when the locale itself was replaced.
      for (let i = 0; i < LOCALE_PROTOS.length; i++) {
        const proto = LOCALE_PROTOS[i].proto;
        const spoofedResolvedLocale = LOCALE_PROTOS[i].resolvedLocale || canonicalLocale;
        if (!proto || typeof proto.resolvedOptions !== 'function') continue;
        const currentResolved = proto.resolvedOptions;
        if (isPatched(currentResolved)) continue;
        const origLocaleResolvedOptions = currentResolved;
        const installed = function resolvedOptions () {
          globalThis.ssHookTrack('timezoneReads');
          const options = origLocaleResolvedOptions.call(this);
          if (!options || typeof options !== 'object') return options;
          const flags = intlInstanceState.get(this);
          const timeZoneUnspecified = !flags || !flags.timeZoneExplicit;
          const localeUnspecified = !flags || !flags.localeExplicit;
          const localeReplaced = localeSpoofEnabled && !!canonicalLocale &&
            localeUnspecified && ('locale' in options);
          if (localeReplaced) options.locale = spoofedResolvedLocale;
          if (spoofedTimezone && ('timeZone' in options) && timeZoneUnspecified) {
            options.timeZone = spoofedTimezone;
          }
          if (localeReplaced) {
            if ('calendar' in options && (!flags || !flags.calendarExplicit)) {
              options.calendar = spoofedCalendar;
            }
            if ('numberingSystem' in options && (!flags || !flags.numberingSystemExplicit)) {
              options.numberingSystem = spoofedNumberingSystem;
            }
          }
          return options;
        };
        Object.defineProperty(proto, 'resolvedOptions', {
          value: installed,
          writable: true,
          enumerable: nativeEnumerable(proto, 'resolvedOptions'),
          configurable: true
        });
        markPatched(installed);
      }

      // GAP-74: Date labels and locale built-ins default to the persona too, so
      // the ISOLATED formatters agree with the page and the worker.
      const dateLocale = localeSpoofEnabled ? canonicalLocale : undefined;
      const zoneLabelCache = {};
      const dateZoneLabelFor = (date) => {
        try {
          const key = String(date.getTimezoneOffset());
          if (Object.prototype.hasOwnProperty.call(zoneLabelCache, key)) {
            return zoneLabelCache[key];
          }
          let label = '';
          try {
            const parts = new OrigIntlDateTimeFormat(dateLocale, {
              timeZone: spoofedTimezone,
              timeZoneName: 'long'
            }).formatToParts(date);
            for (let i = 0; i < parts.length; i++) {
              if (parts[i] && parts[i].type === 'timeZoneName') {
                label = parts[i].value;
                break;
              }
            }
          } catch (_) { label = ''; }
          if (/^GMT[+-]/.test(label)) label = '';
          zoneLabelCache[key] = label;
          return label;
        } catch (_) {
          return '';
        }
      };
      const zoneLabelled = (orig, self) => {
        const text = orig.call(self);
        if (typeof text !== 'string') return text;
        const label = dateZoneLabelFor(self);
        if (!label) return text;
        return text.replace(/\([^()]*\)\s*$/, '(' + label + ')');
      };
      const DATE_ZONE_METHODS = ['toString', 'toTimeString'];
      for (let i = 0; i < DATE_ZONE_METHODS.length; i++) {
        const name = DATE_ZONE_METHODS[i];
        const orig = Date.prototype[name];
        if (typeof orig !== 'function' || isPatched(orig)) continue;
        const desc = Object.getOwnPropertyDescriptor(Date.prototype, name);
        const installed = name === 'toString'
          ? function toString () {
            globalThis.ssHookTrack('timezoneReads');
            return zoneLabelled(orig, this);
          }
          : function toTimeString () {
            globalThis.ssHookTrack('timezoneReads');
            return zoneLabelled(orig, this);
          };
        try {
          Object.defineProperty(Date.prototype, name, {
            value: installed,
            writable: desc ? desc.writable === true : true,
            enumerable: desc ? desc.enumerable === true : false,
            configurable: true
          });
          markPatched(installed);
        } catch (_) { /* locked Date prototype */ }
      }

      if (localeSpoofEnabled && canonicalLocale) {
        const DATE_LOCALE_METHODS = ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'];
        for (let i = 0; i < DATE_LOCALE_METHODS.length; i++) {
          const name = DATE_LOCALE_METHODS[i];
          const origToLocale = Date.prototype[name];
          if (typeof origToLocale !== 'function' || isPatched(origToLocale)) continue;
          const desc = Object.getOwnPropertyDescriptor(Date.prototype, name);
          const installed = function () {
            globalThis.ssHookTrack('timezoneReads');
            const args = Array.prototype.slice.call(arguments);
            // An explicit locale from the page is honoured; only the "give me
            // the default" case is redirected.
            if (args[0] === undefined) args[0] = canonicalLocale;
            return origToLocale.apply(this, args);
          };
          try {
            Object.defineProperty(installed, 'name', { value: name, configurable: true });
            Object.defineProperty(Date.prototype, name, {
              value: installed,
              writable: desc ? desc.writable === true : true,
              enumerable: desc ? desc.enumerable === true : false,
              configurable: true
            });
            markPatched(installed);
          } catch (_) { /* locked Date prototype */ }
        }

        // Locale-sensitive built-ins one prototype over: default only when the
        // page supplied no locale; explicit arguments pass through verbatim.
        const LOCALE_BUILTIN_METHODS: Array<[any, string, number]> = [
          [Number.prototype, 'toLocaleString', 0],
          [typeof BigInt !== 'undefined' && BigInt.prototype, 'toLocaleString', 0],
          [String.prototype, 'localeCompare', 1],
          [String.prototype, 'toLocaleUpperCase', 0],
          [String.prototype, 'toLocaleLowerCase', 0]
        ];
        for (let i = 0; i < LOCALE_BUILTIN_METHODS.length; i++) {
          const targetProto = LOCALE_BUILTIN_METHODS[i][0];
          const methodName = LOCALE_BUILTIN_METHODS[i][1];
          const arity = LOCALE_BUILTIN_METHODS[i][2];
          if (!targetProto) continue;
          const origBuiltin = targetProto[methodName];
          if (typeof origBuiltin !== 'function' || isPatched(origBuiltin)) continue;
          const desc = Object.getOwnPropertyDescriptor(targetProto, methodName);
          const wrappedLocale = arity === 1
            ? function (_locales) {
              const args = Array.prototype.slice.call(arguments);
              if (args[0] === undefined) args[0] = canonicalLocale;
              return origBuiltin.apply(this, args);
            }
            : function () {
              const args = Array.prototype.slice.call(arguments);
              if (args[0] === undefined) args[0] = canonicalLocale;
              return origBuiltin.apply(this, args);
            };
          try {
            Object.defineProperty(wrappedLocale, 'name', { value: methodName, configurable: true });
            Object.defineProperty(targetProto, methodName, {
              value: wrappedLocale,
              writable: desc ? desc.writable === true : true,
              enumerable: desc ? desc.enumerable === true : false,
              configurable: true
            });
            markPatched(wrappedLocale);
          } catch (_) { /* locked built-in prototype */ }
        }
      }

      log('[shapeshift][timezone] Intl mirror installed:', localeSpoofEnabled ? canonicalLocale : '(zone only)');
      // The README quotes this line; keep it alongside the unified log.
      log('[shapeshift][timezone] Intl.DateTimeFormat hooked');
    });

    // Date.prototype.getTimezoneOffset stays native: the persona zone is chosen
    // to have the host's DST signature, so the real offset already agrees.
  });
})();
