// P10: ambient type declarations for the ss* globals that core/ files publish
// onto globalThis. Without these, `tsc --noEmit` reports TS7017 for every
// `globalThis.ssFoo` access because the global scope has no index signature.
// This file is consumed only by the typecheck pass; it does not ship in dist/.

declare global {
  // The chrome.* surface comes from `@types/chrome` (a devDependency, so it is
  // a type-only dependency and never reaches the shipped tree). It used to be
  // hand-declared here, which meant every API the service worker calls that the
  // table did not happen to list was an error waiting to happen; the real
  // definitions cover the whole extension API instead.
  var ssConfig: Record<string, unknown>;
  var ssConfigSchema: {
    version: number;
    defaults: Record<string, unknown>;
    flatDefaults: Record<string, unknown>;
    // flatToNested is the legacy-key -> [group, key] path table, not a function.
    flatToNested: Record<string, string[]>;
    migrations: Record<string, (v: Record<string, unknown>) => Record<string, unknown>>;
    presets: Record<string, Record<string, unknown>>;
    // IMP-06: the closed string sets core/config.js validates against.
    stringEnums: Record<string, string[]>;
    // IMPROVEMENTS-B6: the ordered surface list the Overview score and the
    // popup chips both render, so neither page can carry its own order.
    surfaceKeys: string[];
    flattenConfig: (v: Record<string, unknown>) => Record<string, unknown>;
  };
  var ssFlatDefaults: Record<string, unknown>;
  var ssFlatToNested: Record<string, string[]>;
  var ssFlattenConfig: (v: Record<string, unknown>) => Record<string, unknown>;

  var ssHashString: (str: string) => number;
  var ssMixString: (...parts: unknown[]) => number;
  var ssClampIterations: (value: number, fallback: number) => number;
  // PROP-08: the third argument is the config the caller resolved for its own
  // frame. Without it the function re-read `globalThis.ssConfig`, so a per-origin
  // `useStrongKDF` override never reached the KDF it was supposed to select.
  var ssDeriveSeed: (baseSalt: string, origin: string, config?: Record<string, unknown>) => number;
  var ssDeriveSeedSimple: (baseSalt: string, origin: string) => number;
  var ssDeriveStrongSeed: (baseSalt: string, origin: string, iterations?: number) => number;
  var ssDeriveSurfaceSeed: (baseSalt: string, origin: string, surfaceId: string, iterations?: number) => number;
  // SHAPE-36: `ssDeriveSeedWithConfig` and `ssSaltGeneration` were declared here
  // and assigned nowhere in core/ - a typed consumer could import them and get
  // `undefined` at runtime. The async derivations and the seed-epoch bump are the
  // globals that actually exist.
  var ssDeriveStrongSeedAsync: (baseSalt: string, origin: string, iterations?: number) => Promise<number>;
  var ssDeriveSurfaceSeedAsync: (baseSalt: string, origin: string, surfaceId: string, iterations?: number) => Promise<number>;
  // IP-21: `bumpSeedEpoch()` RETURNS the new epoch (core/hash.js:
  // `function bumpSeedEpoch (): number`). Declaring `void` described a call whose
  // result a typed caller could not read.
  var ssBumpSeedEpoch: () => number;
  var ssFnvInit: () => number;
  var ssFnvUpdate: (hash: number, str: string) => number;

  // SHAPE-36: the real signature. core/salts.js:getSalt is async and takes an
  // optional scope, so `const salt: string = ssGetSalt()` type-checked and then
  // returned a Promise at runtime.
  var ssGetSalt: (scope?: string) => Promise<string>;
  // GAP-91: one predicate decides whether a string is a usable salt scope. The
  // bootstrap's old REAL_ORIGIN_RE disagreed with the salt module's own regex on
  // `chrome-extension://a`, so a scope the salt path refused was handed to the
  // derivation anyway. content/bootstrap.js reads this instead of its own copy.
  var ssIsValidSaltScope: (value: unknown) => boolean;

  var ssCreatePRNG: (seed: number) => () => number;
  var ssPRNG: () => number;
  // GAP-38: the real signature. content/bootstrap.js assigns a SCALE function
  // (`noise = (scale = 1) => ...`) and every caller passes a noise strength
  // (`env.noise(config.canvasNoiseStrength)`); the old `(stream: string) => number`
  // described a keyed lookup no assignment produces.
  var ssNoise: (scale?: number) => number;
  // Shape of the env object passed to every hook installer. Keep this in sync
  // with the object bootstrap.js sends via SS_INIT_PAGE_HOOKS and with what
  // each hooks_*.js reads. Adding a field here without updating every hook is
  // a type error under `strict` mode.
  //
  // GAP-38: this interface described `{ origin, debug, noise(stream) }` and
  // missed the three fields the hooks actually use, so a typed consumer read
  // `env.origin` (always undefined) and called `env.noise('canvas')` (a scale
  // function taking a number). It now mirrors the object literal bootstrap.js
  // builds: salt, seed, prng, prngFor, noise, gaussianNoise, uniformNoise,
  // config. `scripts/tests/determinism.ts` compares this member list against
  // that literal so the two cannot drift again.
  interface ssHookEnv {
    salt: string;
    seed: number;
    prng: () => number;
    prngFor: (surfaceId: string) => () => number;
    noise: (scale?: number) => number;
    gaussianNoise: (mean?: number, stddev?: number) => number;
    uniformNoise: (scale?: number) => number;
    config: Record<string, unknown>;
  }
  var ssEnv: ssHookEnv;
  // GAP-38: content/bootstrap.js assigns the ready PROMISE
  // (`globalThis.ssReady = readyPromise`), which content/content_main.js awaits.
  // The old `boolean` made `ssReady === true` type-check and always be false.
  var ssReady: Promise<ssHookEnv | null>;

  var ssChromeStableVersions: string[];
  // SHAPE-11: the host major is part of the pick, and null means "the caller
  // keeps the host's own release".
  var ssPickChromeVersion: (hash: number, realMajor?: number | null) => {
    major: string; minor: string; build: string; patch: string; full: string
  } | null;

  var ssHookInstallers: Array<(env?: ssHookEnv) => void>;
  // SHAPE-36: `unpatchAll()` was declared and never implemented - core/stealth.js
  // exposes isPatched/markPatched/cleanupGlobals, so a consumer
  // calling the declared entry point type-checked and threw.
  var ssStealth: {
    // IP-21/IP-17: the argument is the caller's value, which is not trusted -
    // every hook install body passes whatever the surface found. `object` made
    // `isPatched(someUnknown)` a type error at the one call site that most needs
    // to be defensive, and the implementation never throws.
    isPatched(target: unknown): boolean;
    markPatched(target: object | null | undefined): void;
    cleanupGlobals: () => void;
  };
  // IMP-74: `flush` exists at runtime (content/stats_tracker.js publishes it
  // next to `increment`) and both self-test globals are async, so declaring
  // them as synchronous answers described calls that always returned a Promise
  // as if the value were already there.
  var ssStatsTracker: {
    increment(surface: string): void;
    flush: () => void;
    // IMP-16: hands the ISOLATED bootstrap the near end of a fresh
    // MessageChannel; the far end is transferred to the MAIN world, so the
    // config and the seed never cross the page's own message channel.
    openMainBridge: (payload: unknown) => MessagePort | null;
  };
  // BUG-15: ISOLATED self-test asks the MAIN world for the page-visible value
  // of a few surfaces on the private port. Published by content/content_main.js.
  var ssRequestMainSample: (ids: string[]) => Promise<Record<string, unknown> | null>;
  var ssTestFingerprint: () => Promise<unknown>;
  var ssTestFingerprintReport: () => Promise<unknown>;
  // GAP-78: `Record<string, unknown>` described no member, so every
  // `ssTimingUtils.init(...)` was "this expression is not callable". Declared
  // from core/timing.js's own export shape.
  var ssTimingUtils: {
    init: (prng: () => number, config?: Record<string, unknown>) => void;
    magnitude: () => number;
    randomDelaySync: () => number | undefined;
    executionJitter: () => number | undefined;
  };
  var ssBuildWorkerShim: (persona: Record<string, unknown>) => string;
  var ssRingCircumference: number;

  var ssMigrateConfig: (stored: Record<string, unknown>) => Record<string, unknown>;
  var ssNormalizeConfig: (stored: Record<string, unknown>) => Record<string, unknown>;
  var ssValidateConfig: (cfg: Record<string, unknown>) => { valid: Record<string, unknown>; dropped: string[] };
  var ssMergeOriginOverrides: (base: Record<string, unknown>, overrides: unknown) => {
    config: Record<string, unknown>; applied: string[]; dropped: string[]
  };
  // BUG-09: per-origin persona/noise overrides are applied to the one live
  // config object and re-applied by every ssLoadConfig() reload for this frame.
  var ssApplySiteOverrides: (base: Record<string, unknown>, entry: unknown) => {
    config: Record<string, unknown>; applied: string[]; dropped: string[]; persona: string | null
  };
  var ssSetOriginOverrides: (entry: unknown) => {
    config: Record<string, unknown>; applied: string[]; dropped: string[]; persona: string | null
  };
  var ssOriginEnabled: (entry: unknown, now?: number) => boolean;
  var ssLoadConfig: () => Promise<Record<string, unknown>>;
  // GAP-38: the tables are `[lo, hi]` ARRAYS, not `{min, max}` objects -
  // options/options.js indexes `bounds[0]` / `bounds[1]`, so a consumer written
  // against the old declaration read `undefined` for both ends and silently
  // skipped its clamp.
  var ssConfigNumericBounds: Record<string, number[]>;
  // IP-35: the constant tables more than one surface reads, published by
  // core/shared-tables.js. Every member is a VERBATIM copy of a table the
  // content hooks used to keep twice (ISOLATED + inlined in the MAIN world), so
  // the order and the spelling are part of the contract: the pick is
  // `hash % length`. `effectiveWebrtcMode` is the one pure function. A MAIN-world
  // reader must stay defensive (`t && t.webrtcModes`) - that world cannot load
  // the core module, so the literals there remain the real fallback.
  var ssSharedTables: {
    webrtcModes: string[];
    effectiveWebrtcMode: (group: Record<string, unknown> | null | undefined) => string;
    connectionProfiles: Array<{ type: string; downlink: number; rtt: number }>;
    codecFamilies: string[];
    fontFamilies: { windows: string[]; mac: string[]; linux: string[] };
    genericFamilies: string[];
    pdfPluginNames: string[];
    pdfMimeTypes: Array<{ type: string; suffixes: string; description: string }>;
  };
  var ssStatCategories: Array<{ id: string; field: string }>;
  var ssSumStats: (stats: Record<string, number>) => number;
  // GAP-38: the options object is `{ pin?, host? }`. There is no `index` - that
  // name came from an older derivation that picked a record by ordinal, and a
  // typed caller passing it type-checked and then had no effect at all.
  var ssCreatePersona: (
    seed: number,
    options?: { pin?: string; host?: ssPersonaHostHints }
  ) => Record<string, unknown>;
  // The host hints `readHost()` returns and `createPersona()` accepts, as a
  // named interface so the parameter type and the reader cannot drift apart.
  interface ssPersonaHostHints {
    cores: number;
    dpr: number;
    screenW: number;
    screenH: number;
    zone: string | null;
    offsetA: number | null;
    offsetB: number | null;
  }
  // The anti-bot challenge guard (core/antibot.js). `detect` reads the live
  // frame and never throws; `classify` is the pure decision it delegates to, so
  // the same rule can be unit tested without a DOM.
  var ssAntiBot: {
    // IP-21: both parameters are nullable in the implementation (`win` may be an
    // opaque/absent frame, `doc` may be missing in a non-DOM realm) and `detect`
    // is documented never to throw. The old non-null types described a call the
    // guard actually handles.
    detect: (win: Window | null | undefined, doc: Document | null | undefined) => ssAntiBotVerdict;
    classify: (input: {
      host?: string;
      path?: string;
      ancestors?: string[];
      markup?: string;
    }) => ssAntiBotVerdict;
    isWidgetHost: (host: string) => boolean;
    // IP-11: the path-scoped widget hosts (`www.google.com` + `/recaptcha/`).
    isPathWidgetFrame: (host: string, path: string) => boolean;
    hasChallengeMarkup: (doc: Document | null | undefined) => string;
    hostFromOrigin: (origin: string) => string;
    WIDGET_HOSTS: string[];
    PATH_WIDGET_HOSTS: Array<{ host: string; path: string }>;
    DOC_SELECTORS: string[];
    WIDGET_MARKUP_SELECTORS: string[];
  };
  interface ssAntiBotVerdict {
    challenge: boolean;
    reason: string;
  }
}

export {};
