// Bootstrap: load salt, derive seed, initialize PRNG/noise helpers.
(function () {
  // IMP-01 (scope resolution). The manifest now declares all_frames +
  // match_about_blank + match_origin_as_fallback, so this file also runs inside
  // frames that used to be entirely unprotected. A frame with an opaque origin
  // (a `sandbox`ed iframe without allow-same-origin, a data:/blob: document)
  // reports `location.origin === 'null'`, and core/salts.js rejects that as a
  // salt scope - so without a resolver the hooks would run and every value they
  // derive would fall back to the real realm. One `<iframe src="/">` was
  // previously enough to defeat the extension; a `srcdoc` frame whose origin
  // reads as opaque is the case this resolver exists for.
  //
  // GAP-91: this regex used to be written inline here and disagreed with the
  // salt-scope regex in core/salts.js (`chrome-extension://a` passed this one
  // and failed the other), so a scope the salt path refused was handed to the
  // derivation anyway and the mismatch wrote a "bootstrap failure" into the
  // shared diagnostics record with the badge raised. Both consumers now share
  // `ssIsValidSaltScope`, exported from core/salts.js.
  function isRealOrigin (value) {
    return typeof globalThis.ssIsValidSaltScope === 'function'
      ? globalThis.ssIsValidSaltScope(value)
      : (typeof value === 'string' && value !== 'null' && /^[a-z]+:\/\/[^/]+$/.test(value));
  }

  // Anti-bot challenge guard (see core/antibot.js).
  //
  // A Cloudflare managed challenge is served at the destination URL, so it cannot
  // be excluded by a match pattern, and Cloudflare documents that extensions
  // rewriting the User-Agent or Canvas/WebGL APIs are unsupported - a challenge
  // that cannot be completed simply serves another interstitial, which is the
  // "Just a moment..." loop users see. The one reliable way to coexist is to
  // install nothing for that document: no ISOLATED hook, no MAIN handshake.
  //
  // The guard is called twice on purpose. The early call (before the salt and the
  // KDF) is an optimization. The late call, immediately before the handshake, is
  // the authoritative one: it runs after the storage + KDF awaits, by which time
  // the interstitial's markup is parsed. Both are cheap and read only
  // location/DOM.
  //
  // Fail-open by design: a missing module or a throwing guard answers "not a
  // challenge", so a broken guard degrades to today's behaviour instead of
  // silently disabling every page.
  function challengeVerdict () {
    try {
      const antiBot = globalThis.ssAntiBot;
      if (!antiBot || typeof antiBot.detect !== 'function') {
        return { challenge: false, reason: 'no-module' };
      }
      return antiBot.detect(window, document);
    } catch (_) {
      return { challenge: false, reason: 'error' };
    }
  }

  // Resolution order: own origin, then same-origin ancestors, then the referrer.
  // The ancestor walk runs inside try/catch because reading `.location` on a
  // cross-origin parent throws - that throw is the signal to keep walking, not
  // an error. Returns null when nothing resolves; the caller decides whether
  // that is fatal (per-origin mode) or harmless (global identity).
  function resolveScope () {
    try {
      if (isRealOrigin(location.origin)) return location.origin;
    } catch (_) {
      // No readable location (detached frame); keep going.
    }

    // `location.ancestorOrigins` is the one API that reports a parent's origin
    // even when the parent is cross-origin OR when this document has an opaque
    // origin (about:blank, srcdoc, sandboxed) - in which case reading the
    // parent's location throws and the referrer is often empty, so the walk
    // below finds nothing and the BUG-16 injection request never runs.
    // Index 0 is the immediate parent, which is the scope this frame inherited.
    try {
      const inherited = location.ancestorOrigins;
      if (inherited) {
        for (let i = 0; i < inherited.length; i++) {
          if (isRealOrigin(inherited[i])) return inherited[i];
        }
      }
    } catch (_) {
      // Not supported (older Chrome) or blocked: fall through to the walk.
    }

    const ancestors = [];
    try { if (window.parent && window.parent !== window) ancestors.push(window.parent); } catch (_) { }
    try { if (window.top && window.top !== window && window.top !== window.parent) ancestors.push(window.top); } catch (_) { }
    for (let i = 0; i < ancestors.length; i++) {
      try {
        const ancestorOrigin = ancestors[i].location.origin;
        if (isRealOrigin(ancestorOrigin)) return ancestorOrigin;
      } catch (_) {
        // Cross-origin ancestor: unreadable, try the next one.
      }
    }

    // A `srcdoc` / about:blank frame is same-origin with its parent, so the
    // ancestor walk above normally wins. The referrer is the last resort for
    // frames whose parent is cross-origin but whose document came from a
    // readable http(s) URL.
    try {
      if (typeof document !== 'undefined' && typeof document.referrer === 'string' && document.referrer) {
        const parsed = new URL(document.referrer);
        if (isRealOrigin(parsed.origin)) return parsed.origin;
      }
    } catch (_) {
      // Unparseable referrer: no scope.
    }

    return null;
  }

  // IMP-18: a bootstrap failure used to be indistinguishable from a user pause -
  // bootstrap returned null, content_main.js returned silently, and the popup
  // kept saying "protected" while the page was fully real. Classify the failure
  // so the diagnostic says which of the four buckets it fell into.
  let debugEnabled = false;

  // Internal tag -> the reason label recorded in ss_diagnostics. The short tags
  // are what the thrown message carries (so a log line stays readable); the
  // labels are the four buckets the diagnostics pane and the tests speak.
  const FAILURE_LABELS = {
    'ss-scope': 'salt-scope-unresolved',
    'ss-crypto': 'crypto-unavailable',
    'ss-config': 'bad-config'
  };

  function tagged (kind, detail) {
    const text = String((detail && detail.message) || detail || 'unknown');
    // GAP-78: `ssFailureKind` is a marker this file adds to its own Error; the
    // declared type is what lets classifyBootstrapFailure read it back.
    /** @type {Error & { ssFailureKind?: string }} */
    const error: Error & { ssFailureKind?: string } = new Error(kind + ': ' + text);
    error.ssFailureKind = FAILURE_LABELS[kind] || 'unknown';
    return error;
  }

  function classifyBootstrapFailure (error) {
    const kind = error && error.ssFailureKind;
    if (kind) return kind;
    const message = String((error && error.message) || error || '');
    // Prefixes below come from tagged(); the regexes catch errors raised by the
    // shared core files (an "Invalid salt scope" rejection from core/salts.js
    // is the same failure as an unresolved frame scope).
    if (message.indexOf('ss-scope:') === 0 || message.indexOf('Invalid salt scope') !== -1) return 'salt-scope-unresolved';
    if (message.indexOf('ss-crypto:') === 0 || /crypto|subtle/i.test(message)) return 'crypto-unavailable';
    if (message.indexOf('ss-config:') === 0) return 'bad-config';
    return 'unknown';
  }

  // Send the failure to the service worker, which records it in ss_diagnostics
  // (and raises the badge) so the popup stops claiming the page is protected.
  // Best effort: a missing receiver must not change the fail-closed behaviour.
  function reportBootstrapFailure (error, origin) {
    const reason = classifyBootstrapFailure(error);
    if (debugEnabled) {
      console.warn('[shapeshift][bootstrap] Hook installation skipped (' + reason + '):',
        (error && error.message) || error);
    }
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        const sent = chrome.runtime.sendMessage({
          type: 'SS_BOOTSTRAP_FAILED',
          reason: reason,
          origin: typeof origin === 'string' ? origin : ''
        });
        if (sent && typeof sent.catch === 'function') sent.catch(function () { });
      }
    } catch (_) {
      // Diagnostics are optional; fail-closed is the contract.
    }
    return reason;
  }

  // BUG-11: report the salt generation this document actually derived under, so
  // the service worker stamps the tab with the truth instead of sampling storage
  // at `complete`. A rotation that lands while the page is loading used to stamp
  // the NEW generation onto an OLD identity, which made the bfcache staleness
  // guard consider the tab fresh forever.
  function reportTabReady (generation) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        const sent = chrome.runtime.sendMessage({ type: 'SS_TAB_READY', generation: generation });
        if (sent && typeof sent.catch === 'function') sent.catch(function () { });
      }
    } catch (_) {
      // The service worker falls back to stamping at `complete`.
    }
  }

  // Read the guard counter directly from the same key the service worker owns
  // (background/service-worker.js SALT_GENERATION_KEY). Deliberately read BEFORE
  // the salt: if a rotation lands in between, this document reports the OLDER
  // generation and is treated as stale (one extra reload) rather than reporting
  // a NEWER one and keeping the pre-rotation identity forever.
  function readSaltGeneration () {
    return new Promise(function (resolve) {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
          resolve(null);
          return;
        }
        chrome.storage.local.get(['ss_salt_generation'], function (result) {
          const error = chrome.runtime && chrome.runtime.lastError;
          if (error) {
            resolve(null);
            return;
          }
          const value = result ? result.ss_salt_generation : undefined;
          resolve(typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  // IMP-16: the private MAIN bridge is owned by `content/stats_tracker.js`,
  // which loads before this file and keeps its end in a closure. Nothing is
  // published here: the handshake asks the tracker for the far end and transfers
  // it, so no config, seed or counter passes through a window message.

  const readyPromise = (async () => {
    // IP-39: the resolved scope is hoisted out of the `try` so the failure path
    // below can report the scope this frame ACTUALLY used. It used to call
    // `resolveScope()` again inside the catch, which is a second walk of
    // `ancestorOrigins` / the referrer on a frame that has just failed - a
    // different answer is possible (the referrer can be gone, the parent
    // detached), and then the diagnostic named an origin the seed was never
    // derived from, which is the one field a reader uses to reproduce the bug.
    let resolvedScope = null;
    try {
      const getSalt = globalThis.ssGetSalt;
      const loadConfig = globalThis.ssLoadConfig;
      // PROP-08: the KDF entry point takes the config this frame resolved, so a
      // per-origin `useStrongKDF` override reaches the fold instead of losing to
      // whatever `globalThis.ssConfig` happened to hold.
      const deriveSeed = globalThis.ssDeriveSeed;
      const hashString = globalThis.ssHashString;
      const createPRNG = globalThis.ssCreatePRNG;

      if (!getSalt || !deriveSeed || !hashString || !createPRNG || !loadConfig) {
        throw new Error("Fingerprint bootstrap missing prerequisites");
      }

      // Load stored config first (merges with defaults). A config load failure is
      // tagged so IMP-18 can report it as `bad-config` rather than "unknown".
      let config;
      try {
        config = await loadConfig();
      } catch (e) {
        throw tagged('ss-config', e);
      }
      debugEnabled = !!config.debug;

      // IMP-01: one resolved scope for this frame, used for the salt, the seed,
      // the pause check and the MAIN-world handshake, so the ISOLATED and MAIN
      // worlds cannot end up on two different origins inside the same frame.
      const scope = resolveScope();
      resolvedScope = scope;

      // GAP-92: `<all_urls>` matches `file://` documents, which used to run the
      // whole bootstrap, derive nothing, and still write a "bootstrap failure"
      // into the shared diagnostics record with the badge raised. A file://
      // document has no origin to salt and no user-facing protection to offer,
      // so stop before deriving - and write NO diagnostic, because a clean
      // badge is the honest signal for a surface that never ran.
      let docOrigin = null;
      try { docOrigin = typeof location !== 'undefined' ? location.origin : null; } catch (_) { docOrigin = null; }
      if (docOrigin && docOrigin !== 'null' && !/^https?:\/\//.test(docOrigin)) {
        if (config.debug) console.log('[shapeshift][bootstrap] Non-http(s) document; skipping derivation');
        return null;
      }

      // Early anti-bot check: skip the salt read and the KDF for a document that
      // already names itself as a challenge. The authoritative re-check runs
      // right before the MAIN-world handshake (see the second call below).
      const earlyChallenge = challengeVerdict();
      if (earlyChallenge.challenge) {
        if (config.debug) {
          console.log('[shapeshift][bootstrap] Anti-bot challenge frame; no hooks installed:', earlyChallenge.reason);
        }
        return null;
      }

      // Check if current site is whitelisted (protection disabled)
      // P2: optional chaining does NOT protect an undeclared identifier - if
      // `chrome` is undefined (unit tests, non-extension context) `chrome?.x`
      // throws ReferenceError instead of yielding undefined. Guard the name
      // itself, exactly like config.js already does.
      if (typeof chrome !== 'undefined' && chrome?.storage?.local) {
        try {
          // IMPROVEMENTS-B4: the read used to trust the stored value blindly.
          // `ss_site_settings` can be a string, an array or null (the worker
          // already records that as `corruptSiteSettings`), and indexing such a
          // value answered `undefined` for every origin - a paused site silently
          // installed its hooks again with no diagnostic anywhere. A non-object
          // store is treated as "no entry", and an unresolvable origin is never
          // looked up at all: `scope` used to be `null` on a non-http(s) frame,
          // so the key became the string "null".
          const siteResult: any = await new Promise((resolve) => {
            chrome.storage.local.get(['ss_site_settings'], (result) => {
              resolve(result);
            });
          });

          const rawSettings = siteResult ? siteResult.ss_site_settings : undefined;
          const siteSettings = rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)
            ? rawSettings
            : {};
          const currentOrigin = scope;
          const siteSetting = currentOrigin ? siteSettings[currentOrigin] : undefined;

          // CORE-03: ask ssOriginEnabled() instead of re-deriving the rule here.
          // This block used to parse `pausedUntil` on its own: it accepted only a
          // string, treated an unparseable one as an ACTIVE pause (the predicate
          // does the same, but silently - it also records corruptPauseUntil for
          // Diagnostics), and it could not see a numeric deadline at all, so a
          // `pausedUntil` written as epoch ms by a sync replica or an older build
          // made the popup say "protected" while this frame skipped its hooks.
          // One implementation, one answer for both call sites.
          const pauseActive = typeof globalThis.ssOriginEnabled === 'function'
            ? !globalThis.ssOriginEnabled(siteSetting)
            : !!(siteSetting && siteSetting.enabled === false);

          if (pauseActive) {
            if (config.debug) {
              console.log('[shapeshift][bootstrap] Protection disabled for this site (whitelisted)');
            }
            return null; // Skip hook installation
          }

          // FEAT-4: per-origin persona override. The global `persona` setting
          // applies to every site, but some contexts need a specific OS family
          // (e.g., a Windows-only web app). The per-origin value is read here
          // and merged into the config BEFORE the env object is constructed so
          // every downstream surface (UA-CH, WebGL, WebGPU, keyboard, etc.)
          // sees the same override. The `:persona` seed key is unchanged — the
          // persona only selects which tagged record to read, not how it is
          // derived.
          if (siteSetting && siteSetting.persona) {
            const PERSONA_MODES = ['auto', 'windows', 'mac', 'linux'];
            if (PERSONA_MODES.indexOf(siteSetting.persona) !== -1) {
              const prevPersona = config.persona;
              config = Object.assign({}, config, { persona: siteSetting.persona });
              if (config.debug) {
                console.log('[shapeshift][bootstrap] Per-origin persona override for', currentOrigin, ':', prevPersona, '→', siteSetting.persona);
              }
            }
          }

          // FEAT-1: per-origin noise-strength overrides merge on top of the
          // global config for this origin only. Values are surface scalars
          // keyed by surface name (canvasNoiseStrength, webglJitter,
          // audioNoiseStrength, ...). Each hook reads its own key from config,
          // so an override takes effect wherever that surface's noise strength
          // is consulted.
          if (siteSetting && siteSetting.noiseOverrides && typeof siteSetting.noiseOverrides === 'object') {
            // Sanitize the per-origin override before it lands in the effective
            // config: clamp every numeric scalar to its schema bounds, keep only
            // whitelisted keys, and drop unknown / wrong-typed values. A corrupt
            // or hand-edited ss_site_settings entry must not be able to push a
            // surface noise strength outside the range ssValidateConfig enforces
            // at config load (this merge runs after that clamp).
            //
            // SHAPE-14: one definition of the merge, in core/config.js. The
            // inline copy this replaced replaced WHOLE groups (an override of one
            // sub-key reset its siblings, re-enabling a surface the user had
            // switched off globally), admitted any value for an undeclared
            // sub-key, and used a hand-maintained numeric table instead of the
            // schema. ssMergeOriginOverrides clones the effective config, keeps
            // the siblings, and validates against the same schema the loader uses.
            // IMP-57: snapshot the pre-merge values BEFORE the merge, and
            // before `config` is reassigned. The old order computed this line
            // after both, so the debug output printed the post-merge value on
            // each side of the `→` and an override looked like a no-op.
            const prevOverrides = Object.keys(siteSetting.noiseOverrides).map(function (k) { return k + ':' + config[k]; });
            const appliedMerge = globalThis.ssMergeOriginOverrides(config, siteSetting.noiseOverrides);
            config = appliedMerge.config;
            const dropped = appliedMerge.dropped;
            if (config.debug) {
              const nextOverrides = appliedMerge.applied.map(function (k) { return k + ':' + config[k]; });
              console.log('[shapeshift][bootstrap] Per-origin noise overrides for', currentOrigin, ':', prevOverrides.join(', '), '→', nextOverrides.join(', '));
              if (dropped.length) console.log('[shapeshift][bootstrap] Dropped invalid override keys:', dropped.join(', '));
            }
          }
        } catch (e) {
          // Continue with protection if whitelist check fails
          if (config.debug) {
            console.error('[shapeshift][bootstrap] Failed to check whitelist:', e);
          }
        }
      }

      // IMP-01: with per-origin salting a scope is mandatory - core/salts.js
      // rejects anything that is not a real origin, and deriving without one
      // would hand the frame the real realm's values. Without per-origin salting
      // the seed is global, so an unresolvable scope is harmless.
      if (config.perOriginFingerprint && !scope) {
        throw tagged('ss-scope', 'no origin could be resolved for this frame');
      }

      // IMP-18: salt generation is the one hard dependency on Web Crypto in this
      // path (core/salts.js uses crypto.getRandomValues); classify it instead of
      // letting the frame fail with a generic error.
      if (typeof crypto === 'undefined' || !crypto || typeof crypto.getRandomValues !== 'function') {
        throw tagged('ss-crypto', 'crypto.getRandomValues is unavailable in this frame');
      }

      const generation = await readSaltGeneration();

      // P0 (per-origin salt): pass the origin so a rotation for one site does
      // not invalidate the identity every other site already has a session for.
      const salt = await getSalt(config.perOriginFingerprint ? scope : '');
      // GAP-78: `config.kdfIterations` is `unknown`; ssClampIterations validates
      // it at runtime, so the cast only tells the typechecker the input type.
      const iterations = globalThis.ssClampIterations
        ? globalThis.ssClampIterations(/** @type {number} */ (config.kdfIterations), 1000)
        : 1000;
      const strongAsync = typeof globalThis.ssDeriveStrongSeedAsync === 'function'
        ? globalThis.ssDeriveStrongSeedAsync
        : null;
      const baseSeed = hashString(String(salt));
      let seed;
      if (config.perOriginFingerprint) {
        // GAP-28: the async form is awaited here because several call sites
        // expect a promise, but it now RESOLVES to ssDeriveStrongSeed's value
        // for the same tuple - `typeof ... === 'function'` is always true in
        // every realm, so while the two functions disagreed this branch picked
        // the algorithm by the document's security-context status instead of by
        // (salt, origin, config). One seed per tuple, in both realms.
        if (config.useStrongKDF !== false && strongAsync) {
          seed = await strongAsync(salt, scope, iterations);
        } else {
          // PROP-08: pass THIS frame's config. The legacy fold read
          // `globalThis.ssConfig`, which never carries a per-origin override, so
          // an override of `useStrongKDF` was stored, merged and inert.
          seed = deriveSeed(salt, scope, config);
        }
      } else if (config.useStrongKDF !== false && strongAsync) {
        // GAP-80: with per-origin fingerprints off this branch used a bare
        // `hashString(String(salt))` FNV fold, so `useStrongKDF` and
        // `kdfIterations` - two knobs the Options page renders and persists -
        // were completely inert here: the same 32-bit seed came out of
        // {strong:true, iterations:5000} and {strong:false, iterations:1}.
        // The global identity now goes through the same strong KDF as the
        // per-origin one, with an EMPTY origin (that is what "one identity for
        // every site" means in the KDF input). `useStrongKDF: false` deliberately
        // keeps the legacy fold, which is the one thing that switch is for.
        seed = await strongAsync(salt, '', iterations);
      } else {
        seed = baseSeed;
      }
      const prng = createPRNG(seed);

      // BUG-11: report the generation this document derived under, now that the
      // seed is fixed. Sent before hook installation so a slow installer set
      // cannot widen the window in which the tab carries no stamp at all.
      reportTabReady(generation);

      // Independent PRNG per protected surface (P1 2.26): enabling or disabling
      // one module must not shift the values another module reports. Each hook
      // asks for its own stream keyed on (salt, origin, surfaceId); the shared
      // `prng` stays for timing jitter and as a fallback.
      const deriveSurfaceSeed = globalThis.ssDeriveSurfaceSeed;
      const surfaceOrigin = config.perOriginFingerprint ? scope : '';
      // Surface streams are consumed synchronously at hook-install time, so the
      // synchronous per-surface KDF is the only form usable here. The async
      // binding used to be read purely as a truthiness guard while both
      // branches returned the sync value - a branch that could never run.
      const surfaceSeedFor = (surfaceId) =>
        typeof deriveSurfaceSeed === 'function'
          ? deriveSurfaceSeed(salt, surfaceOrigin, surfaceId)
          : seed;
      const prngFor = (surfaceId) => createPRNG(surfaceSeedFor(surfaceId));

      // Noise gets its own surface stream so canvas/audio reads do not consume
      // the shared prng (and so enabling one module cannot shift another).
      const noisePrng = prngFor('noise');

      // Uniform noise distribution
      const uniformNoise = (scale = 1) => (noisePrng() - 0.5) * scale;

      // Gaussian/Normal noise distribution (Box-Muller transform)
      let spareGaussian = null;
      const gaussianNoise = (mean = 0, stddev = 1) => {
        if (spareGaussian !== null) {
          const value = spareGaussian;
          spareGaussian = null;
          return mean + stddev * value;
        }
        let u1 = noisePrng();
        if (!(u1 > 0)) u1 = Number.MIN_VALUE;
        const u2 = noisePrng();
        const radius = Math.sqrt(-2 * Math.log(u1));
        const theta = 2 * Math.PI * u2;
        spareGaussian = radius * Math.sin(theta);
        return mean + stddev * (radius * Math.cos(theta));
      };

      // Choose noise function based on config
      const noise = config.useGaussianNoise
        ? (scale = 1) => gaussianNoise(0, scale)
        : uniformNoise;

      // Initialize timing utilities with an independent surface PRNG so timing
      // jitter no longer consumes the shared noise stream, and with THIS frame's
      // resolved config - the per-origin persona and noiseOverrides above only
      // exist on the local `config`, so passing it is what makes
      // noiseOverrides.timingJitter apply at all (CORE-14).
      if (globalThis.ssTimingUtils) {
        globalThis.ssTimingUtils.init(prngFor('timing'), config);
      }

      // IMPROVEMENTS-B7: the per-origin persona / noiseOverrides merges above
      // rebind the LOCAL `config`; `globalThis.ssConfig` kept the base object, so
      // any ISOLATED consumer that reads the global (stats_tracker's debug flag,
      // the audio / navigator debug logs) saw the un-merged values. Publish the
      // effective config back onto the live object, in place, exactly the way
      // core/config.js publishConfig() does: the identity every installed hook
      // holds survives and the keys the merge did not produce are dropped.
      const liveConfig = globalThis.ssConfig;
      if (liveConfig && typeof liveConfig === 'object' && !Array.isArray(liveConfig) && liveConfig !== config) {
        for (const liveKey in liveConfig) {
          if (Object.prototype.hasOwnProperty.call(config, liveKey)) continue;
          try { delete liveConfig[liveKey]; } catch (_) { /* frozen in a test sandbox */ }
        }
        for (const configKey in config) {
          try { liveConfig[configKey] = config[configKey]; } catch (_) { /* frozen */ }
        }
      } else if (!liveConfig) {
        globalThis.ssConfig = config;
      }

      const env = { salt, seed, prng, prngFor, noise, gaussianNoise, uniformNoise, config };

      globalThis.ssPRNG = prng;
      globalThis.ssNoise = noise;
      globalThis.ssEnv = env;

      // IMP-16: send the config to the page-world injector (MAIN world) over a
      // transferred `MessagePort` instead of the page's own window.
      //
      // A window message is readable by ANY `message` listener the page installs,
      // so the old handshake published the seed, the whole config, every counter
      // and the names of the surfaces that failed - a page needed one listener to
      // identify the extension. A `MessagePort` is a private channel: the page
      // holds no end of it, so nothing that crosses here is observable. The one
      // window message left is the handshake below, and it carries only a protocol
      // tag plus the transferred port - no config, no seed, no counters.
      //
      // The port is created by `content/stats_tracker.js`, which loads first and
      // keeps this world's end in its own closure. The MAIN world receives the
      // other end and sends its counters back on it; the tracker reads them from
      // this end. `protocol` lets a future release change the payload shape
      // without old injectors acting on a message they do not understand.
      //
      // Post immediately without waiting for a nonce: page inline scripts see
      // real APIs for the shortest possible window, and the injector installs
      // hooks on the first valid message it receives.
      // IMP-01: target the resolved scope so the ISOLATED and MAIN worlds agree
      // on one origin inside a frame that has no readable origin of its own.
      // A self-post to an opaque-origin document can only be matched with '*':
      // passing the inherited scope here would drop the message and leave every
      // MAIN-world hook uninstalled in exactly the frame IMP-01 protects. The
      // injector still rejects any message whose source is not this window and
      // whose origin is not its own, so '*' widens nothing the page could not
      // already observe from its own document.
      const postTarget = isRealOrigin(location.origin) ? location.origin : '*';
      // CORE-13 (accepted limitation, now closed): the payload used to carry the
      // raw numeric `seed` and the whole config in a window message any page
      // listener could read. Both travel on the private port instead, so the key
      // every spoofed value is derived from is no longer published to the page.
      // The injector still hard-requires a finite numeric seed that matches what
      // the hooks already derive (page_world_injector.js rejects the config
      // otherwise).
      // Anti-bot challenge guard, authoritative pass. This is the last gate before
      // anything becomes page-visible: the ISOLATED hooks install from this
      // promise's return value and the MAIN world installs only from the
      // handshake below. By now the storage round-trips and the KDF have run, so
      // the interstitial's markup - and its orchestrate script - are parsed and
      // the early check's race is closed. Returning null here is what makes a
      // challenge load indistinguishable from a browser with no extension
      // installed.
      const lateChallenge = challengeVerdict();
      if (lateChallenge.challenge) {
        if (config.debug) {
          console.log('[shapeshift][bootstrap] Anti-bot challenge detected before handshake; no hooks installed:', lateChallenge.reason);
        }
        return null;
      }

      // The private bridge. `content/stats_tracker.js` owns this world's end and
      // keeps it in a closure; the MAIN world gets the other end in the handshake
      // and never sees this variable. Where no `MessageChannel` exists the bridge
      // stays closed rather than falling back to a channel the page can read.
      // IMP-01's single page-visible post happens either way.
      //
      // IMP-16: `openMainBridge` is read through a local structural type because
      // the ambient declaration for `ssStatsTracker` lives in
      // core/global-types.d.ts, which this change does not own. The property is
      // published by content/stats_tracker.js next to `increment` and `flush`.
      //
      // `SS_CONFIG` is a contract (AGENTS.md section 3): the type, the protocol
      // version and the two fields the injector hard-requires, and nothing else.
      // Both send sites below - the first attempt and the opaque-origin retry -
      // hand `openMainBridge` this one shape, so a change to it cannot update one
      // path and leave the other answering an older payload. It is a builder, not
      // a shared object: each call still produces a fresh message, exactly as the
      // two inline literals did.
      const buildConfigMessage = () => ({
        type: 'SS_CONFIG',
        protocol: 1,
        config: config,
        seed: seed
      });
      const tracker = globalThis.ssStatsTracker;
      const mainPort = typeof MessageChannel === 'undefined' || !tracker ||
        typeof tracker.openMainBridge !== 'function'
        ? null
        : tracker.openMainBridge(buildConfigMessage());
      const initMessage = {
        type: 'SS_INIT_PAGE_HOOKS',
        protocol: 1
      };
      // The config has already been posted on the near end of that port by
      // openMainBridge(), so it is readable only through the end the MAIN world
      // holds. The handshake itself is posted either way: a frame that cannot
      // have a port still gets the one page-visible message the opaque-origin
      // retry is counted by, and the MAIN world simply installs nothing without
      // a port (IMP-16's direction).
      window.postMessage(initMessage, postTarget, mainPort ? [mainPort] : []);

      if (config.debug) {
        console.log('[shapeshift][bootstrap] Sent config to page-world injector over a private port');
      }

      // BUG-16: Chromium does not inject a `world: "MAIN"` content script into
      // a frame whose document has an opaque origin, so an `about:blank` or
      // `srcdoc` iframe - one appended element away from any page - kept the
      // real device while this ISOLATED half ran and computed a persona nobody
      // could see. The `scripting` API CAN reach those frames (measured
      // on Chromium 156), so the worker installs the injector there and this
      // side re-posts until it lands. Both halves are limited to the opaque case
      // so a real-URL frame keeps the single `document_start` post and no page
      // ever sees a second message.
      if (!isRealOrigin(location.origin)) {
        try {
          chrome.runtime.sendMessage({ type: 'SS_INJECT_MAIN' }, function () {
            if (chrome.runtime.lastError) { /* worker gone; the posts below still run */ }
          });
        } catch (_) { /* no runtime (unit harness): retries below still run */ }
        const RETRY_DELAYS = [0, 120, 350, 800, 1500];
        RETRY_DELAYS.forEach(function (delay) {
          setTimeout(function () {
            try {
              // IMP-16: a retry needs a FRESH channel. A transferred port is
              // neutered on the sender, so re-posting the same one would hand the
              // MAIN world a dead end and the handshake would be lost for good.
              const retry = !tracker || typeof tracker.openMainBridge !== 'function'
                ? null
                : tracker.openMainBridge(buildConfigMessage());
              window.postMessage(initMessage, postTarget, retry ? [retry] : []);
            } catch (_) { /* detached */ }
          }, delay);
        });
      }

      return env;
    } catch (e) {
      // Fail closed: do not break the page if bootstrap fails - but do not stay
      // silent either (IMP-18), or the popup keeps reporting "protected" for a
      // page that is fully real.
      reportBootstrapFailure(e, resolvedScope);
      return null;
    }
  })();

  globalThis.ssReady = readyPromise;
})();
