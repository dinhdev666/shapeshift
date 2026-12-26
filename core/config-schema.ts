// Single source of truth for the ShapeShift configuration schema.
//
// Architecture §4: the defaults used to be copy-pasted into core/config.js,
// popup/popup.js and options/options.js with drifting contents, which is what
// made the Options switches silently disagree with the hooks. This file is
// loaded before core/config.js (see manifest.json) and exposes the defaults,
// the schema version plus its migrations, and the legacy flat-key -> nested
// group map that keeps older stored configs readable.
(function () {
  'use strict';

  const defaults = {
    debug: false,
    // BUG-28: the legacy per-surface switches (enableCanvasNoise,
    // enableWebGLMasking, enableAudioNoise) are deliberately NOT schema keys any
    // more. They were declared here, written by the preset tables and honoured
    // by every hook through an `=== false` early return, while no GROUPS entry
    // rendered a control for them - so an imported or synced config carrying
    // `enableCanvasNoise: false` disabled canvas spoofing on every origin with
    // no switch anywhere in the product to turn it back on, and the Surfaces
    // master read "on" while the hook had already bailed out. They are now a
    // READ-TIME migration in core/config.ts (LEGACY_FLAG_MAP), which folds an
    // explicit legacy value into its master and deletes the legacy key, so the
    // stored config that leaves the normaliser carries exactly one key per
    // surface. A stored legacy key is therefore migrated on the first read after
    // this build, and `ssValidateConfig` reports it as an unknown key only if a
    // caller hands it an unnormalised object.
    canvasNoiseStrength: 2,
    webglJitter: 2, maskWebGLVendorStrings: true, shuffleWebGLExtensions: true,
    // P2 7.3: navigator.gpu was completely unprotected, so a page could read
    // the real GPU out of GPUAdapter.info while WebGL reported a persona.
    enableWebGPUProtection: true,
    // P2 7.3: navigator.keyboard.getLayoutMap() resolved to the HOST keyboard
    // layout, a locale tell nothing else covered - a German layout behind an
    // en-US user agent is a one-line contradiction.
    enableKeyboardProtection: true,
    // IMP-1 (round 2): visualViewport accessors are re-asserted on the
    // prototype with real values preserved, gated on their own toggle so a
    // user can disable keyboard protection without losing viewport protection.
    enableVisualViewportProtection: true,
    audioNoiseStrength: 1e-7,
    enableNavigatorFuzz: true,
    navigator: {
      fuzzHardwareConcurrency: true, fuzzDeviceMemory: true,
      // Header consistency: language shuffling is OFF by default. `navigator.language`
      // and `navigator.languages` are derived from the `Accept-Language` header,
      // which an MV3 content script cannot change, so a shuffled list is a
      // self-declared mismatch: a bot check that reads the header and then the
      // JavaScript sees two different locales on the very same request. Off by
      // default only - the toggle still shuffles when the user turns it on, and
      // the navigator, Intl and worker realms stay gated on the same predicate
      // (ORACLE-04) so they cannot disagree with each other either way.
      shuffleLanguages: false
    },
    perOriginFingerprint: true,
    // GAP-24: cross-device config sync is now an explicit choice. The
    // storage.sync mirror and the adopt/pull path both run only when this is
    // true, so the default keeps every setting on this device - which is what
    // the policy doc claimed all along while the mirror ran unconditionally.
    syncConfig: false,
    enableWebRTCProtection: true,
    // P2 7.2: one explicit tri-state replaces the three overlapping WebRTC
    // booleans. `off` leaves the session description untouched,
    // `block-host-srflx` strips the candidates that carry a local or public
    // address, and `relay-only` additionally forces iceTransportPolicy so no
    // host candidate is gathered at all. The legacy booleans stay declared so a
    // stored config from an older build keeps working: both worlds derive the
    // same effective mode from them when `mode` is absent.
    webrtc: { mode: 'block-host-srflx', blockIPLeak: true, forceRelay: false },
    enableMediaDeviceProtection: true,
    mediaDevices: { randomizeDeviceIds: true, spoofDeviceLabels: true },
    enableScreenProtection: true,
    screen: { useRealDistribution: true },
    enableFontProtection: true,
    // FEAT-01: FontFaceSet.check() used to claim every family the page asked
    // about while measureText kept measuring the fallback, so the two surfaces
    // disagreed. The mask now answers from the persona's own font list; the key
    // is declared here so the toggle is readable and defaultable rather than an
    // undeclared cousin of enableFontProtection.
    fonts: { maskFontList: true },
    enableTimezoneProtection: true,
    enableSensorProtection: true,
    sensors: { hideGamepads: true },
    enableTouchProtection: true,
    // Header consistency: the User-Agent surface is OFF by default. An MV3 content
    // script cannot change the request headers, so a JavaScript-only
    // User-Agent/Client-Hints lie means `navigator.userAgent` and
    // `navigator.userAgentData.platform` disagree with the `User-Agent` and
    // `Sec-CH-UA-Platform` headers on the very same request. Cloudflare's
    // challenge documentation names extensions that modify the User-Agent as
    // unsupported, and a challenge that cannot be completed is answered with
    // another interstitial (the "Just a moment..." loop). The persona's OS family
    // is drawn from a hash, so on this machine two of three origins would claim
    // Windows or Linux behind macOS headers. The toggle still exists and still
    // patches every one of those members when the user turns it on; only the
    // default changed.
    enableUserAgentProtection: false,
    enableMediaProtection: true,
    enableGeolocationProtection: true,
    geolocation: { noiseLevel: 0.001 },
    // FEAT-1: canvas, WebGL and audio previously used the inconsistent
    // enableCanvasNoise / enableWebGLMasking / enableAudioNoise flags. The new
    // enable*Protection flags follow the same convention as every other
    // surface, so the hooks check a single key. The old flags are BUG-28's
    // read-time migration in core/config.ts (LEGACY_FLAG_MAP), which is the
    // only place that knows about them - there is no clamp helper to keep in
    // sync, and no schema default to render, because a key that no control can
    // reach must not be able to disable a surface on its own.
    enableCanvasProtection: true,
    enableWebGlProtection: true,
    enableAudioProtection: true,
    enableDetectionResistance: true,
    // GAP-96: service workers are the one realm the MAIN-world patch cannot
    // reach - a page that moves its fingerprint reads into a `register()`ed
    // worker escapes every surface this extension shapes (GAP-71). The gap
    // cannot be closed by patching, only by refusing, so this is an explicit
    // opt-in that blocks `navigator.serviceWorker.register()` for a protected
    // origin. Off by default because blocking is a visible behaviour change:
    // an offline-capable site stops working offline. The key is top-level and a
    // boolean so core/config.js derives it into CONFIG_BOOLEAN_KEYS (the
    // ISOLATED list) without a second declaration; the MAIN-world mirror in
    // content/page_world_injector.js has its own copy of that list.
    //
    // IMP-81: the block itself is MAIN-world and lives in
    // content/page_world_injector.js. It is an OPT-IN key there
    // (CONFIG_OPT_IN_BOOLEAN_KEYS), not a required one: `sanitizeConfig` copies
    // it only when it is `true`, so a payload from a realm whose config
    // predates the key still installs every hook instead of being refused by the
    // completeness loop. `scripts/verify.ts` holds both lists to this schema.
    blockServiceWorkers: false,
    // P2: the Options page and the hooks both referenced a timing-jitter knob
    // that never existed in the schema, so reading it always produced
    // `undefined` and the switch silently did nothing. Declare it once here.
    timingJitter: 0,
    useStrongKDF: true, kdfIterations: 1000, useGaussianNoise: true,
    // P2 7.4 (persona profile): the coherent OS family used to be derivable
    // only from the seed, so a user could not ask for a specific one. 'auto'
    // keeps the derived pick; the three explicit values pin the family in BOTH
    // worlds, which is what makes the UA platform, the WebGL renderer, the
    // WebGPU adapter and the keyboard layout agree by construction.
    persona: 'auto',
    autoRotateFingerprint: false, rotationIntervalHours: 24, rotateOnStartup: false,
    // BG-4: how often the bfcache salt-integrity guard re-checks tabs. Chrome
    // clamps packed-extension alarms to a 1-minute floor, so values below 1 are
    // raised to 1; 1440 (one day) is the upper bound offered by the UI.
    saltGuardIntervalMinutes: 30,
    // Security §3: rotation used to reload every open tab and raise an OS
    // notification with no way to opt out. Both are now explicit switches so
    // the extension never acts on tabs the user did not ask it to touch.
    //
    // Session coherence: reloadTabsOnRotation defaults to FALSE. Reloading every
    // open tab made one rotation look like a hundred device changes to every
    // site the user had open - including sites with a live login session - so
    // each tab presented a brand-new fingerprint on an unchanged session
    // cookie. That is precisely the session-hijacking pattern Cloudflare
    // challenges. When the user does opt in, only the ACTIVE tab of each
    // window is reloaded (see rotationReloadScope), so the blast radius of one
    // rotation stays one page.
    notifyOnRotation: true, reloadTabsOnRotation: false,
    // 'active' (default) reloads only the focused tab of each window; 'all'
    // restores the old, invasive behaviour for users who ask for it.
    rotationReloadScope: 'active',
    // Session coherence: a rotation that leaves the session cookies untouched is
    // the strongest hijack signal there is - a new machine on an old session.
    // Clearing the site's cookies and storage makes the new identity coherent
    // (new device AND new session), at the cost of logging the user out. It is
    // therefore opt-in and defaults to false.
    clearSiteDataOnRotation: false,
    // F03: when storage cannot be read or written, the default mode keeps the
    // page working on schema defaults. Turning this on refuses to install on
    // untrusted config/salt instead, so the real fingerprint is never exposed
    // under a fake-protection pretence.
    failClosedOnStorageError: false,
    // FEAT-2: profile presets (Light / Balanced / Maximum) adjust multiple
    // surface knobs at once without requiring the user to flip 12 switches.
    // 'balanced' is the default behaviour described above; the other values
    // are defined in ssConfigSchema.presets and applied by ssNormalizeConfig().
    profile: 'balanced'
    // IMP-17(b): a top-level `noiseOverrides: null` used to be declared here.
    // No hook ever read it - the per-origin overrides that actually apply live
    // at ss_site_settings[origin].noiseOverrides and are merged by
    // content/bootstrap.js for that origin only - so a value stored under the
    // global key passed validation and could never take effect. Removed rather
    // than kept as decoration; the per-site path is the only one.
  };

  // FEAT-2: per-profile override maps. Each key is merged ON TOP of the
  // balanced defaults, so only the values that actually change per profile
  // need to appear here. The hooks read the final merged config, so the
  // override takes effect on the next tab load without any hook-level changes.
  // BUG-3: this is the ONLY preset table. options/options.js used to keep a
  // second copy that disagreed with this one on canvasNoiseStrength (0.6 vs 1),
  // webglJitter and audioNoiseStrength, so the profile dropdown and the preset
  // buttons wrote different values for the same profile name. The Options page
  // now reads ssConfigSchema.presets instead of carrying its own map.
  const presets = {
    light: {
      canvasNoiseStrength: 1,
      enableCanvasProtection: true,
      webglJitter: 1,
      audioNoiseStrength: 1e-8,
      enableAudioProtection: true,
      timingJitter: 2,
      useGaussianNoise: false,
      enableDetectionResistance: false,
      webrtcMode: 'off',
      enableWebGPUProtection: false,
      enableKeyboardProtection: false
    },
    // 'balanced' stays empty on purpose: it *is* the defaults, so it needs no
    // overrides, and ssNormalizeConfig() treats it as a no-op. The Options
    // button restores the schema defaults for every key the others touch.
    balanced: {},
    maximum: {
      canvasNoiseStrength: 4,
      enableCanvasProtection: true,
      webglJitter: 5,
      maskWebGLVendorStrings: true,
      shuffleWebGLExtensions: true,
      audioNoiseStrength: 5e-7,
      enableAudioProtection: true,
      timingJitter: 5,
      useGaussianNoise: true,
      perOriginFingerprint: true,
      useStrongKDF: true,
      enableDetectionResistance: true,
      webrtcMode: 'relay-only',
      enableWebGPUProtection: true,
      enableKeyboardProtection: true
    }
  };

  // IMPROVEMENTS-B6 / BUG-02: the ordered surface list both write surfaces
  // render - the Overview score and the popup chips must agree, in this order.
  // Each page used to carry its own copy: the Options list stopped at 13 keys
  // while the popup's chips covered 18, so the score under-reported coverage and
  // a key added to one page could be missing from the other with nothing to
  // notice. The list is published once, as a property of `ssConfigSchema`
  // (below), so neither page owns an order and neither can drift. Options
  // renders the Surfaces pane's rows from GROUPS; every key here is one of those
  // rows, and scripts/tests/options.ts holds both pages to this list.
  const surfaceKeys = [
    'enableCanvasProtection',
    'enableWebGlProtection',
    'enableWebGPUProtection',
    'enableAudioProtection',
    'enableScreenProtection',
    'enableFontProtection',
    'enableTimezoneProtection',
    'enableNavigatorFuzz',
    'enableWebRTCProtection',
    'enableGeolocationProtection',
    'enableSensorProtection',
    'enableMediaDeviceProtection',
    'enableMediaProtection',
    'enableTouchProtection',
    'enableKeyboardProtection',
    'enableVisualViewportProtection',
    'enableUserAgentProtection',
    'enableDetectionResistance'
  ];

  // Legacy flat option keys -> nested config groups. The Options page still
  // writes these flat names, so ssNormalizeConfig() folds them into the groups
  // the hooks actually read.
  const flatToNested = {
    fuzzHardwareConcurrency: ['navigator', 'fuzzHardwareConcurrency'],
    fuzzDeviceMemory: ['navigator', 'fuzzDeviceMemory'],
    shuffleLanguages: ['navigator', 'shuffleLanguages'],
    blockIPLeak: ['webrtc', 'blockIPLeak'],
    webrtcMode: ['webrtc', 'mode'],
    // `mode` is a phantom top-level key created when flatDefaults expands the
    // nested `webrtc` group. Fold it into `webrtc.mode` too so it is never
    // saved as an invalid top-level key (and dropped on save).
    mode: ['webrtc', 'mode'],
    forceRelay: ['webrtc', 'forceRelay'],
    randomizeDeviceIds: ['mediaDevices', 'randomizeDeviceIds'],
    spoofDeviceLabels: ['mediaDevices', 'spoofDeviceLabels'],
    useRealDistribution: ['screen', 'useRealDistribution'],
    hideGamepads: ['sensors', 'hideGamepads'],
    noiseLevel: ['geolocation', 'noiseLevel'],
    // GAP-67: `fonts.maskFontList` was the one nested sub-key with no fold
    // entry, so the Options switch wrote a top-level `maskFontList` that
    // ssValidateConfig dropped on every save: the toggle flipped back on after a
    // reload and "Dropped invalid keys: maskFontList" replaced "Settings saved"
    // even on a save with zero edits. Declared here like every other nested
    // sub-key the Options page renders.
    maskFontList: ['fonts', 'maskFontList']
  };

  // IMP-06: closed string sets. These were validated as "any string", so
  // `{ profile: 'bogus' }` or `{ webrtc: { mode: 'nope' } }` survived
  // ssValidateConfig, reached the hooks, and was then silently replaced by a
  // hard-coded fallback - the stored value looked saved and did nothing. The
  // table lives here, next to the defaults, because the members ARE the
  // documented values of those defaults; core/config.js derives its validator
  // from it (dotted keys address nested groups) and the MAIN-world whitelists
  // in content/page_world_injector.js are asserted against it by
  // scripts/tests/config.ts. A local copy in config.js had already drifted:
  // it listed `persona` only.
  const stringEnums = {
    persona: ['auto', 'windows', 'mac', 'linux'],
    profile: ['balanced', 'light', 'maximum'],
    rotationReloadScope: ['active', 'all'],
    'webrtc.mode': ['off', 'block-host-srflx', 'relay-only']
  };

  // Bump `version` whenever a key is renamed or a group is restructured, and
  // add a step below keyed by the version it upgrades *from*.
  const version = 1;

  const migrations = {
    0: function (stored: Record<string, unknown>): Record<string, unknown> {
      // v0 had no ssConfigVersion field; flat option keys were the norm and
      // ssNormalizeConfig() already folds them into their nested groups.
      stored.ssConfigVersion = 1;
      return stored;
    }
  };

  // Flat view of the defaults: top-level scalars stay as-is and every nested
  // group is expanded into its flat key. The Options page renders flat keys
  // (fuzzDeviceMemory, blockIPLeak, ...) while the hooks read the nested
  // groups, so both sides now derive from this one file instead of keeping
  // three drifting copies of DEFAULTS.
  // IMP-13: the annotation is what lets `tsc --noEmit` see the flat view as a
  // keyed record; an empty object literal infers `{}`, which has no index
  // signature and cannot be assigned to the declared Record type.
  /** @type {Record<string, unknown>} */
  const flatDefaults = {} as Record<string, unknown>;
  for (const k in defaults) {
    const v = defaults[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const gk in v) flatDefaults[gk] = v[gk];
    } else {
      flatDefaults[k] = v;
    }
  }
  // GAP-66: the expansion above turns `webrtc: { mode }` into the phantom flat
  // key `mode`, but the Options page renders the WebRTC select from
  // `webrtcMode` - the alias `ssFlattenConfig` produces. Because that alias was
  // missing from the flat defaults, the rendered value never equalled the
  // default and a fresh profile opened "dirty" with nothing edited. Both
  // spellings now exist here and both fold into `webrtc.mode` (flatToNested),
  // so the value the UI shows and the value the hooks read are one key.
  flatDefaults.webrtcMode = defaults.webrtc.mode;

  // Reverse of flatToNested: expand nested groups into the flat keys the Options
  // page and popup render. Without this, a stored ssConfig (nested groups) is
  // merged straight into DEFAULTS (flat keys) and every nested-group control
  // silently shows its default value.
  globalThis.ssFlattenConfig = function (stored: Record<string, unknown>): Record<string, unknown> {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
    const out = {} as Record<string, unknown>;
    // BUG-11: flatten scalars first and nested groups second, so a stored
    // nested group always outranks a stale flat alias that targets it - the
    // same precedence ssNormalizeConfig applies. The old single pass copied
    // whatever came last in key order, so a stale flat `webrtcMode`/`mode`
    // could survive beside the authoritative `webrtc` group and Options showed
    // (and later saved) the wrong policy.
    for (const k in stored) {
      const v = stored[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) continue;
      out[k] = v;
    }
    for (const k in stored) {
      const v = stored[k];
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      for (const gk in v) out[gk] = (v as Record<string, unknown>)[gk];
    }
    // BUG-07/BUG-11: the WebRTC policy has two flat spellings (`webrtcMode`
    // and the phantom `mode`) plus the legacy booleans. Resolve them with the
    // one precedence rule: a valid nested `webrtc.mode`, then a valid flat
    // `webrtcMode`, then a valid flat `mode`, then the legacy booleans folded
    // the way `effectiveWebrtcMode` reads them. Both flat spellings are then
    // emitted as that one authoritative value.
    const hasOwn = (obj: Record<string, unknown>, key: string): boolean =>
      Object.prototype.hasOwnProperty.call(obj, key);
    const modes = (stringEnums['webrtc.mode'] || []) as string[];
    const validMode = (value: unknown): string | undefined =>
      (typeof value === 'string' && modes.indexOf(value) !== -1) ? value : undefined;
    const nested = (stored.webrtc && typeof stored.webrtc === 'object' && !Array.isArray(stored.webrtc))
      ? stored.webrtc as Record<string, unknown> : null;
    let mode: string | undefined;
    if (nested) mode = validMode(nested.mode);
    if (mode === undefined) mode = validMode(stored.webrtcMode);
    if (mode === undefined) mode = validMode(stored.mode);
    if (mode === undefined) {
      const forceRelay = nested && hasOwn(nested, 'forceRelay')
        ? nested.forceRelay : (hasOwn(stored, 'forceRelay') ? stored.forceRelay : undefined);
      const blockIPLeak = nested && hasOwn(nested, 'blockIPLeak')
        ? nested.blockIPLeak : (hasOwn(stored, 'blockIPLeak') ? stored.blockIPLeak : undefined);
      if (forceRelay !== undefined || blockIPLeak !== undefined) {
        if (forceRelay === true) mode = 'relay-only';
        else if (blockIPLeak === false) mode = 'off';
        else mode = 'block-host-srflx';
      }
    }
    if (mode !== undefined) {
      out.mode = mode;
      out.webrtcMode = mode;
    } else {
      // An invalid stored mode is not a value Options should render as saved;
      // validation drops it and the defaults supply the effective policy.
      delete out.mode;
      delete out.webrtcMode;
    }
    return out;
  };

  globalThis.ssConfigSchema = {
    version: version,
    defaults: defaults,
    flatDefaults: flatDefaults,
    flatToNested: flatToNested,
    migrations: migrations,
    presets: presets,
    // IMP-06: the closed string sets core/config.js validates against. Exposed
    // through the schema object rather than as a new top-level ss* global so it
    // needs no extra entry in the core/stealth.js concealment list.
    stringEnums: stringEnums,
    // IMPROVEMENTS-B6: the ordered surface list both write surfaces render, so
    // the Overview score and the popup chips cannot disagree (see surfaceKeys).
    surfaceKeys: surfaceKeys,
    flattenConfig: globalThis.ssFlattenConfig
  };

  // Convenience aliases so popup.js / options.js can render defaults without
  // keeping their own copy.
  globalThis.ssFlatDefaults = flatDefaults;
  globalThis.ssFlatToNested = flatToNested;

  // P7: centralize the SVG ring circumference. Every progress ring in the popup
  // and options UI uses the same 40-radius circle (r=40 → C = 2π·40 ≈ 251.3).
  // Hard-coding the literal in CSS and JS meant a radius change required updates
  // in four places, and a mismatched literal made the ring arc jump by a full
  // turn at 100 %. Expose it as a single ss* global so JS and CSS share one value.
  globalThis.ssRingCircumference = 251.3;

  // IMP-4: the ordered counter list, shared by the popup, the Options page and
  // the gates. Both UIs hand-summed the same thirteen `total*` fields, so a new
  // counter meant editing three places and any missed copy silently displayed a
  // different total. `id` is the label stats_tracker.js increments and the MAIN
  // world posts; `field` is the aggregate the service worker writes.
  globalThis.ssStatCategories = [
    { id: 'canvasReads', field: 'totalCanvasReads' },
    { id: 'webglCalls', field: 'totalWebGLCalls' },
    { id: 'audioCalls', field: 'totalAudioCalls' },
    { id: 'navigatorReads', field: 'totalNavigatorReads' },
    { id: 'webrtcCalls', field: 'totalWebRTCCalls' },
    { id: 'screenReads', field: 'totalScreenReads' },
    { id: 'fontReads', field: 'totalFontReads' },
    { id: 'timezoneReads', field: 'totalTimezoneReads' },
    { id: 'sensorReads', field: 'totalSensorReads' },
    { id: 'mediaCodecReads', field: 'totalMediaCodecReads' },
    { id: 'drmReads', field: 'totalDrmReads' },
    { id: 'geolocationReads', field: 'totalGeolocationReads' },
    { id: 'touchReads', field: 'totalTouchReads' }
  ];

  // Sum every aggregate into the single "signals" number both UIs show.
  globalThis.ssSumStats = function (stats: Record<string, number>): number {
    const source = stats && typeof stats === 'object' ? stats as Record<string, number> : {};
    return globalThis.ssStatCategories.reduce(function (sum, entry) {
      const value = Number(source[entry.field]);
      return sum + (Number.isFinite(value) ? value : 0);
    }, 0);
  };
})();
