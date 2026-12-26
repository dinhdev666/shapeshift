// User agent and platform protection.
// Adds subtle variations to user agent and platform strings.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installUserAgentHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'useragent';
    installUserAgentHooks.surface = SURFACE;
    if (!env || !env.config?.enableUserAgentProtection) return;
    const { config } = env;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'useragent');

    // P1 2.9: the UA string, appVersion and the UA-CH fields used to draw their
    // own independent PRNG values, so the same browser advertised four
    // different Chrome versions - a trivial cross-check for any site that reads
    // both navigator.userAgent and navigator.userAgentData. Derive one persona
    // delta from (seed, platform) and reuse it everywhere.
    const uaSeed = (env.seed >>> 0) || 0;
    const uaHash = globalThis.ssHashString;
    // P1 5.3 (own-property leak): every navigator field below is defined on
    // Navigator.prototype rather than the navigator instance, so
    // Object.getOwnPropertyNames(navigator) stays empty exactly as in real
    // Chrome (and as the MAIN world now does). Defining on the instance was a
    // one-line detector and a cross-world disagreement.
    const navTarget = Object.getPrototypeOf(navigator) || navigator;
    // P-9: Chromium exposes these navigator fields as ENUMERABLE accessors on
    // Navigator.prototype (measured), so a literal `enumerable: false` deleted
    // the patched name from `Object.keys(Navigator.prototype)` - a one-line
    // detector built out of the patch. Copy the flag off the descriptor being
    // replaced; a member the browser genuinely lacks (`oscpu`) keeps
    // non-enumerable, which is AGENTS.md §3 rule 5 for a new shim.
    function nativeEnumerable (prop) {
      const desc = Object.getOwnPropertyDescriptor(navTarget, prop);
      return desc ? desc.enumerable === true : false;
    }
    // IMP-34: this installer was the one surface with no reversibility guard,
    // so a second content-script run redefined all six accessors and stacked
    // another timing wrapper on each. Guard on the object whose prototype gets
    // patched and mark it once; the marker is on Navigator.prototype, which no
    // other surface claims (navigator/screen/touch guard their own objects).
    if (globalThis.ssStealth && globalThis.ssStealth.isPatched(navTarget)) return;
    if (globalThis.ssStealth) globalThis.ssStealth.markPatched(navTarget);
    // IMP-19: Chromium names a prototype accessor `get <prop>` (`get
    // platform`); an anonymous `get: function () {}` answers 'get' and a
    // wrapper that keeps its variable's inferred name answers that instead -
    // both are one-descriptor tells.
    function namedGetter (prop: string, body: () => any) {
      Object.defineProperty(body, 'name', { value: 'get ' + prop });
      return body;
    }
    function personaRoll (label) {
      if (!uaHash) return 0.5;
      return uaHash(uaSeed + ':ua:' + label) / 4294967296;
    }
    // The `uaPatchVariation` / `uaBuildVariation` deltas that used to live here
    // were dead once the UA and UA-CH blocks were rebuilt from the shared
    // ':uabuild' pair: they only ever perturbed the REAL build/patch digits,
    // which is exactly the two-world divergence this round removed. Left as
    // unused constants they would be a trap for the next reader.

    // Common platform strings
    // P1: MacPPC and armv7l are PowerPC/32-bit ARM strings that no current
    // Chrome build reports; advertising one is a fingerprint that does not
    // exist in the real population.
    // P2 7.2 (coherent persona): exactly ONE variant per OS family, matching
    // the single string page_world_injector.js advertises. Offering 'Win64' or
    // 'Linux i686' here while MAIN says 'Win32' / 'Linux x86_64' gave the page
    // two different platforms for one machine depending on which world answered.
    const platforms = {
      windows: ['Win32'],
      mac: ['MacIntel'],
      linux: ['Linux x86_64'],
      other: ['Win32'] // Fallback
    };

    // P2 7.2: the OS family is owned by the shared ':persona' pick, the same
    // key page_world_injector.js and hooks_webgl.js use, so platform, UA-CH and
    // the WebGL renderer can never describe three different machines.
    const PERSONA_OS = ['windows', 'mac', 'linux'];
    let platformCategory = 'windows';
    // P2 7.4: an explicit profile pins the family in this world too, so
    // platform, UA-CH and the WebGL renderer stay one machine.
    const pinnedPersona = PERSONA_OS.indexOf(config.persona) !== -1 ? config.persona : null;
    // P1: `origPlatform` used to be declared inside the `else` branch below yet
    // was read by the log line that follows the if/else, so whenever a hash was
    // available (the normal path) this installer threw a ReferenceError before
    // it installed anything - navigator.platform, userAgent, appVersion and
    // userAgentData were all silently left real. Declare it once, up front.
    const origPlatform = navigator.platform;
    if (pinnedPersona) {
      platformCategory = pinnedPersona;
    } else if (uaHash) {
      platformCategory = PERSONA_OS[uaHash(uaSeed + ':persona') % PERSONA_OS.length];
    } else {
      if (origPlatform.includes('Mac')) platformCategory = 'mac';
      else if (origPlatform.includes('Linux')) platformCategory = 'linux';
    }

    // BUG-30: architecture/bitness follow the chosen GPU persona exactly as the
    // WebGL table selects it (same order, same ':gpu' key), so an Apple-silicon
    // Mac persona reports 'arm' and every other shipped desktop profile x86_64.
    // Keep this table in the same order as GPU_PERSONAS_ALL in hooks_webgl.js
    // and page_world_injector.js.
    const GPU_VENDORS_ALL = [
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)' },
      { os: 'windows', vendor: 'Google Inc. (Intel)' },
      { os: 'windows', vendor: 'Google Inc. (Intel)' },
      { os: 'windows', vendor: 'Google Inc. (AMD)' },
      { os: 'windows', vendor: 'Google Inc. (AMD)' },
      { os: 'windows', vendor: 'Google Inc. (AMD)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)' },
      { os: 'mac', vendor: 'Google Inc. (Intel)' },
      { os: 'linux', vendor: 'Google Inc. (Intel)' },
      { os: 'linux', vendor: 'Google Inc. (Intel)' },
      { os: 'linux', vendor: 'Google Inc. (AMD)' },
      { os: 'linux', vendor: 'Google Inc. (AMD)' },
      { os: 'linux', vendor: 'Google Inc. (NVIDIA)' }
    ];
    const GPU_VENDORS = GPU_VENDORS_ALL.filter((entry) => entry.os === platformCategory);
    const gpuVendor = (GPU_VENDORS[
      uaHash ? uaHash(uaSeed + ':gpu') % GPU_VENDORS.length : 0
    ] || GPU_VENDORS[0]).vendor;
    const personaHighEntropyHints = {
      architecture: gpuVendor.indexOf('Apple') !== -1 ? 'arm' : 'x86',
      bitness: '64',
      wow64: false,
      model: ''
    };

    // Select the platform variant for that family.
    const platformOptions = platforms[platformCategory] || platforms.other;
    // P1: this used to draw from the streaming PRNG, so two loads of the same
    // origin advertised a different platform each time. Key it on the seed
    // like every other surface so the persona is stable per origin.
    const spoofedPlatform = platformOptions[
      Math.floor(personaRoll('platform') * platformOptions.length) % platformOptions.length];

    log(`[shapeshift][useragent] Original platform: ${origPlatform}, Spoofed: ${spoofedPlatform}`);

    // The platform token navigator.userAgent and navigator.appVersion are both
    // built from. It is one definition because the two strings must describe
    // the same machine: two hand-copied ternaries could drift into a UA that
    // says macOS while appVersion says Windows.
    function platformUaString () {
      return platformCategory === 'mac'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : (platformCategory === 'linux'
          ? 'X11; Linux x86_64'
          : 'Windows NT 10.0; Win64; x64');
    }

    // Hook navigator.platform
    safeWrap(() => {
      try {
        Object.defineProperty(navTarget, 'platform', {
          get: namedGetter('platform', function () {
            // Track statistics
            globalThis.ssHookTrack('navigatorReads');

            globalThis.ssJitter();
            return spoofedPlatform;
          }),
          enumerable: nativeEnumerable('platform'),
          configurable: true
        });
        log('[shapeshift][useragent] navigator.platform hooked');
      } catch (e) {
        // R3-11: this was swallowed, so the installer returned normally and
        // content_main.js counted the whole `useragent` surface as installed
        // while the page kept the real platform. Route the failure through the
        // shared channel (which also owns the debug line) so HOOK_STATUS names
        // it instead of reporting coverage that is not there.
        safeWrap(() => { throw e; });
      }
    });

    // P1 4.2 (two-world divergence): MAIN rebuilt a full 4-part Chrome version
    // from the seed (major.0.(6000+n).(m)) while this ISOLATED copy merely bumped
    // the real patch number by -2..+2. A page reading navigator in both worlds
    // therefore saw two different build numbers for one machine - a cross-world
    // oracle. Derive the identical build/patch from the identical ':uabuild' key
    // and the same persona platform string as page_world_injector.js.
    //
    // P0 (Cloudflare UA check): the old 6000+(hash%500) / (hash>>>8)%200 pair
    // produced versions like `126.0.6234.187` that have never shipped. Bot
    // management keeps a database of real Chrome releases and binds
    // `cf_clearance` to the exact User-Agent that earned it, so a fabricated
    // build number both fails the plausibility check and invalidates the
    // clearance cookie on the next navigation - the "verify you are human"
    // loop after a rotation. Pick from core/chrome-versions.js instead.
    const uaBuildHash = uaHash ? uaHash(uaSeed + ':uabuild') : 0;
    const pickVersion = globalThis.ssPickChromeVersion;
    // SHAPE-11: the pick depends on the host's Chrome major as well as the seed,
    // so both worlds must feed it the same two inputs and must handle the
    // "host is newer than the table" answer the same way: keep the host's own
    // release instead of inventing a build number. Read the REAL user agent
    // before any hook replaces it.
    const realUaMatch = /Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(navigator.userAgent);
    const realMajor = realUaMatch ? Number(realUaMatch[1]) : null;
    const hostRelease = realUaMatch
      ? { major: realUaMatch[1], minor: realUaMatch[2], build: realUaMatch[3], patch: realUaMatch[4], full: realUaMatch[0].slice(7) }
      : { major: '126', minor: '0', build: '6478', patch: '127', full: '126.0.6478.127' };
    const uaVersion = (pickVersion ? pickVersion(uaBuildHash, realMajor) : null) || hostRelease;
    const uaBuild = uaVersion.build;
    const uaBuildPatch = uaVersion.patch;
    const uaVersionString = uaVersion.major + '.' + uaVersion.minor + '.' + uaBuild + '.' + uaBuildPatch;

    // Hook navigator.userAgent - rebuild the Chrome version like MAIN does
    safeWrap(() => {
      // Parse Chrome version if present. P1 4.2: this used to rebuild ONLY when
      // the real UA carried a `Chrome/<4-part>` token and otherwise returned the
      // REAL string, while page_world_injector.js rebuilds unconditionally with a
      // '126' fallback. On a UA-reduced build (Enterprise policy, a Chromium
      // derivative, or a UA with the token stripped) the two worlds therefore
      // answered one read with two different strings - the exact cross-world
      // oracle this pair of hooks exists to remove. Always rebuild, with the same
      // fallback major MAIN uses.
      // SHAPE-11: the major comes from the picked release itself, so
      // major/minor/build/patch are one coherent 4-part version. Splicing the
      // host's major over another release's build produced combinations that
      // never shipped (`141.0.6998.89`).
      const major = uaVersion.major;
      const platformUa = platformUaString();
      const modifiedUserAgent = 'Mozilla/5.0 (' + platformUa +
        ') AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
        major + '.' + uaVersion.minor + '.' + uaBuild + '.' + uaBuildPatch + ' Safari/537.36';

      log('[shapeshift][useragent] Rebuilt Chrome version: ' + major + '.' + uaVersion.minor + '.' + uaBuild + '.' + uaBuildPatch);

      try {
        Object.defineProperty(navTarget, 'userAgent', {
          get: namedGetter('userAgent', function () {
            // Track statistics
            globalThis.ssHookTrack('navigatorReads');

            globalThis.ssJitter();
            return modifiedUserAgent;
          }),
          enumerable: nativeEnumerable('userAgent'),
          configurable: true
        });
        log('[shapeshift][useragent] navigator.userAgent hooked');
      } catch (e) {
        // R3-11: report the failure instead of swallowing it - the page keeps
        // the real userAgent otherwise while the surface counts as installed.
        safeWrap(() => { throw e; });
      }
    });

    // Hook navigator.appVersion
    safeWrap(() => {
      // P1 4.2 (two-world divergence): this used to bump only the patch digit by
      // -2..+2 while the userAgent hook above rewrote the build AND patch to the
      // shared ':uabuild' values. A page reading navigator.userAgent and
      // navigator.appVersion therefore saw two different Chrome builds for one
      // machine - a one-line cross-check. Rebuild appVersion from the SAME
      // uaBuild/uaBuildPatch pair so the two strings can never disagree.
      //
      // The `indexOf(realToken)` guard that used to sit here was dead in
      // practice: Chrome's real appVersion never contains a `Chrome/<v>` token
      // (it is the UA minus the `Mozilla/` prefix), so the branch never ran and
      // appVersion stayed REAL in this world while MAIN advertised the rebuilt
      // string - a two-world oracle on one read. Derive the same string MAIN's
      // `uaGet().replace('Mozilla/', '')` produces, from the same platform and
      // the same ':uabuild' pair.
      // Same unconditional rebuild as the userAgent hook above, for the same
      // reason: a conditional rebuild left appVersion REAL whenever the real UA
      // had no `Chrome/<4-part>` token, while MAIN still advertised the rebuilt
      // string - one read, two answers.
      const major = uaVersion.major;
      const platformUa = platformUaString();
      const modifiedAppVersion = '5.0 (' + platformUa +
        ') AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
        major + '.' + uaVersion.minor + '.' + uaBuild + '.' + uaBuildPatch + ' Safari/537.36';

      try {
        Object.defineProperty(navTarget, 'appVersion', {
          get: namedGetter('appVersion', function () {
            globalThis.ssJitter();
            return modifiedAppVersion;
          }),
          enumerable: nativeEnumerable('appVersion'),
          configurable: true
        });
        log('[shapeshift][useragent] navigator.appVersion hooked');
      } catch (e) {
        // R3-11: same rule as the two above - a swallowed failure here left the
        // real appVersion in place while the surface reported coverage.
        safeWrap(() => { throw e; });
      }
    });

    // Hook navigator.oscpu (Firefox-specific)
    safeWrap(() => {
      if (!navigator.oscpu) return;

      const origOscpu = navigator.oscpu;

      try {
        Object.defineProperty(navTarget, 'oscpu', {
          get: namedGetter('oscpu', function () {
            globalThis.ssJitter();
            // Keep same OS but slight variation
            return origOscpu;
          }),
          // P-9: `oscpu` is the one member here the browser does not ship, so
          // `nativeEnumerable('oscpu')` answers false. Non-enumerable is
          // correct for a member that genuinely did not exist before
          // (AGENTS.md §3 rule 5) - do not "fix" this one to `true`.
          enumerable: nativeEnumerable('oscpu'),
          configurable: true
        });
        log('[shapeshift][useragent] navigator.oscpu hooked');
      } catch (_) {
        // R3-11: deliberately NOT reported. This wrapper is a pass-through - it
        // returns the host's own value with a timing delay - so a locked
        // prototype costs a jitter, not a spoofed surface. The four blocks that
        // DO change a value report their failures.
      }
    });

    // Hook navigator.vendor
    safeWrap(() => {
      const origVendor = navigator.vendor;

      try {
        Object.defineProperty(navTarget, 'vendor', {
          get: namedGetter('vendor', function () {
            globalThis.ssJitter();
            // Keep same vendor to avoid breaking sites
            return origVendor;
          }),
          enumerable: nativeEnumerable('vendor'),
          configurable: true
        });
        log('[shapeshift][useragent] navigator.vendor hooked');
      } catch (_) {
        // R3-11: deliberately NOT reported - see the oscpu block above. This
        // wrapper returns the host's own vendor, so nothing is left unspoofed.
      }
    });

    // Hook navigator.userAgentData (Chromium User-Agent Client Hints API)
    //
    // P1 4.2 (two-world divergence): this block used to PATCH the real values
    // instead of rebuilding the persona's values - it bumped one digit of the
    // real platformVersion, bumped the real fullVersionList patch digit, and
    // exposed the REAL brand list (occasionally swapping two entries). MAIN
    // (page_world_injector.js) replaces the whole hint set with the persona's
    // coherent values, so a page reading navigator.userAgentData in both worlds
    // saw two different machines - and `platform`/`mobile`/`brands` disagreed
    // with the UA string the same world had just spoofed. Rebuild the identical
    // values from the identical (persona, ':uabuild', major) inputs.
    safeWrap(() => {
      if (!navigator.userAgentData) return;

      const origUserAgentData = navigator.userAgentData;
      // BUG-30: the major is the one the UA string already advertises; the old
      // regex re-parsed navigator.userAgent here, which was both redundant and a
      // chance to read a different source than the chosen release.
      const major = uaVersion && uaVersion.major ? uaVersion.major : '126';

      // ORACLE-17: the brand triple used to be a fixed
      // ['Chromium', 'Google Chrome', 'Not-A.Brand'] with the grease entry
      // pinned to '99' in the third slot. Real Chrome greases a varying label in
      // a varying SLOT, and 'Not-A.Brand' is the spelling only Chrome 100-102
      // used - a page reading brands once could date the shim. The label, slot
      // and version are derived here exactly as page_world_injector.js derives
      // them, from (seed, ':uagrease'), so both worlds advertise one list.
      const UA_GREASE_LABELS = ['Not A(Brand', 'Not_A Brand', 'Not)A;Brand', 'Not;A=Brand'];
      const greaseHash = uaHash ? uaHash(uaSeed + ':uagrease') : 0;
      const greaseLabel = UA_GREASE_LABELS[greaseHash % UA_GREASE_LABELS.length];
      const greaseVersion = ['8', '24', '99'][Number(major) % 3];
      const greaseSlot = (greaseHash >>> 8) % 3;
      const personaBrands = ['Chromium', 'Google Chrome'];
      // IMP-04 (P0): the persona brands used to be indexed with `brands.length`,
      // and that length counts the grease entry too - so `greaseSlot === 1`
      // produced [Chromium, <grease>, Chromium]: one brand twice and no
      // 'Google Chrome' at all, an impossible list a page checks in one line.
      // Real Chrome always advertises both brands plus exactly one grease entry,
      // so advance a counter that only the non-grease slots touch.
      let personaBrandIndex = 0;
      const brands: Array<{ brand: string; version: string }> = [];
      for (let i = 0; i < 3; i++) {
        if (i === greaseSlot) {
          brands.push({ brand: greaseLabel, version: greaseVersion });
        } else {
          brands.push({
            brand: personaBrands[personaBrandIndex++],
            version: major
          });
        }
      }
      const fullVersionList = brands.map((b) => ({
        brand: b.brand,
        version: b.version === greaseVersion
          ? greaseVersion + '.0.0.0'
          : uaVersionString
      }));
      // R3-06 / BUG-30: the native arrays are frozen and shared, never mutable
      // per-call values.
      Object.freeze(brands);
      Object.freeze(fullVersionList);
      // OS-derived, like MAIN: a Windows platformVersion string on a macOS or
      // Linux persona is a cross-field contradiction no real Chrome emits.
      const platformVersion = platformCategory === 'windows' ? '10.0.0'
        : (platformCategory === 'mac' ? '10.15.7' : '6.6.0');
      const uaChPlatform = platformCategory === 'mac' ? 'macOS'
        : (platformCategory === 'windows' ? 'Windows' : 'Linux');

      // ORACLE-13 / BUG-30: one hoisted, native-arity member. The native method
      // is called first for validation/errors/arity, but the ANSWER is built
      // from a persona allowlist rather than copied from the host dictionary:
      // passing the host values through leaked uaFullVersion, model,
      // architecture and future unclassified hints.
      const getHighEntropyValues = function getHighEntropyValues (_hints) {
        globalThis.ssJitter();
        const nativePromise = origUserAgentData.getHighEntropyValues.apply(origUserAgentData, arguments);
        let requested: string[] = [];
        try {
          const list = arguments[0];
          if (list) {
            for (let i = 0; i < list.length; i++) requested.push(String(list[i]));
          }
        } catch (_) { requested = []; }
        return nativePromise.then(function () {
          const out: Record<string, any> = {
            brands: brands,
            platform: uaChPlatform
          };
          out.mobile = false;
          for (let i = 0; i < requested.length; i++) {
            const hint = requested[i];
            if (hint === 'architecture') out.architecture = personaHighEntropyHints.architecture;
            else if (hint === 'bitness') out.bitness = personaHighEntropyHints.bitness;
            else if (hint === 'wow64') out.wow64 = personaHighEntropyHints.wow64;
            else if (hint === 'model') out.model = personaHighEntropyHints.model;
            else if (hint === 'platformVersion') out.platformVersion = platformVersion;
            else if (hint === 'uaFullVersion') out.uaFullVersion = uaVersionString;
            else if (hint === 'fullVersionList') out.fullVersionList = fullVersionList;
            // Any other hint is deliberately omitted: an unknown high-entropy
            // field must not leak the host value.
          }
          return out;
        });
      };

      const uadBoundMembers = new Map();
      const handler = {
        get(target, prop) {
          if (prop === 'brands') return brands;
          if (prop === 'mobile') return false;
          if (prop === 'platform') return uaChPlatform;

          if (prop === 'getHighEntropyValues') return getHighEntropyValues;

          const v = Reflect.get(target, prop, target);
          if (typeof v !== 'function') return v;
          let bound = uadBoundMembers.get(prop);
          if (!bound) {
            bound = v.bind(target);
            uadBoundMembers.set(prop, bound);
          }
          return bound;
        }
      };

      try {
        // P1 identity stability: build the Proxy ONCE. Constructing it inside
        // the getter made `navigator.userAgentData === navigator.userAgentData`
        // false - a one-line oracle, and a divergence from the MAIN world.
        const proxiedUserAgentData = new Proxy(origUserAgentData, handler);
        Object.defineProperty(navTarget, 'userAgentData', {
          get: namedGetter('userAgentData', function () {
            globalThis.ssJitter();
            return proxiedUserAgentData;
          }),
          enumerable: nativeEnumerable('userAgentData'),
          configurable: true
        });
        log('[shapeshift][useragent] navigator.userAgentData hooked');
      } catch (e) {
        // R3-11: the client-hint surface is the one this file exists for; a
        // swallowed failure here left the real brand list and platform in place
        // while the installer reported success.
        safeWrap(() => { throw e; });
      }
    });
  });
})();
