// Page-world injector - runs in MAIN world to hook actual page APIs
// This script has NO access to chrome.* APIs but can modify page JavaScript
(function () {
  'use strict';

  // P1 (determinism): every value the MAIN world hands the page is now derived
  // from hashString(seed + ':surface:field'), not from a streaming PRNG. A
  // stream advanced once per read, so two reads of the same property disagreed
  // and the "noise" drifted without bound - a one-line oracle. The inlined
  // Xoshiro128** copy that used to live here was the last consumer; with it
  // gone the injector has no per-load mutable RNG state at all.

  // FNV-1a hash, identical to core/hash.js. MAIN world does not load the core
  // files, so the same derivation is inlined here to keep per-surface noise
  // stable across reads and consistent with the ISOLATED hooks.
  //
  // P1 (hot loop): `fnvUpdate` is exported inside this IIFE for the same reason
  // core/hash.js exports it - FNV-1a is a pure sequential fold, so a caller that
  // repeats a constant prefix (canvas byte noise) can fold the prefix once and
  // only fold the varying digits afterwards. That is byte-identical to hashing
  // the full string from scratch, and it removes the per-byte string build that
  // used to dominate a 1920x1080 getImageData() in the page's own thread.
  const FNV_OFFSET = 0x811C9DC5;
  const FNV_PRIME = 0x01000193;
  function fnvUpdate(state, value) {
    let h = state >>> 0;
    const s = String(value);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, FNV_PRIME);
      h >>>= 0;
    }
    return h >>> 0;
  }
  function hashString(str) {
    return fnvUpdate(FNV_OFFSET, str);
  }
  function lowbias32 (value) {
    let x = value | 0;
    x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
    x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
    return (x ^ (x >>> 16)) >>> 0;
  }

  // IMP-40: regex literals hoisted to install scope. A literal written inside a
  // function body is re-created on EVERY call - and inside a loop, on every
  // iteration - so the handful below (the font shorthand, the CSS media
  // queries, the plugin index keys) were compiled millions of times on a page
  // that measures text or reads matchMedia in a frame loop. They are
  // immutable, so one copy per document is the same regex with none of the
  // allocation. None of them carries `g`, so none of them keeps `lastIndex`
  // state between calls.
  const FONT_SIZE_RE = /\b\d+(?:\.\d+)?(?:px|pt|pc|em|rem|ex|ch|vw|vh|vmin|vmax|%)\b/;
  const FONT_LINE_HEIGHT_RE = /^\s*\/\s*[^\s,]+/;
  const CSS_SPACE_RE = /\s+/g;
  const CSS_NUMBER_RE = /-?\d+(?:\.\d+)?/;
  const CSS_MIN_FEATURE_RE = /(^|-)min-/;
  const CSS_MAX_FEATURE_RE = /(^|-)max-/;
  const CSS_DPCM_RE = /dpcm\b/;
  const CSS_DPI_RE = /dpi\b/;
  const INDEX_KEY_RE = /^\d+$/;

  // -------------------------------------------------------------------------
  // Config sanitation (P0 1.6 / Security 3).
  //
  // The MAIN world cannot authenticate a window message: a genuine bootstrap
  // post and a page script's post look identical (event.source is the window
  // in both cases) and the page can read every field the injector receives.
  // Two guards keep that from being exploitable:
  //   1. a one-shot latch, so hooks install exactly once and a later forged
  //      message can never re-install them or swap the seed; and
  //   2. this whitelist, so even a forged *first* message can only choose from
  //      known keys with clamped magnitudes instead of injecting arbitrary
  //      properties into the hook installers.
  // The seed is deliberately not treated as a secret: it is only an input to
  // values the page can already read back through the hooked APIs.
  // -------------------------------------------------------------------------
  const CONFIG_BOUNDS = {
    canvasNoiseStrength: [0, 10],
    webglJitter: [0, 10],
    audioNoiseStrength: [0, 1],
    timingJitter: [0, 20],
    kdfIterations: [1, 200000],
    rotationIntervalHours: [0.5, 8760]
  };
  // P2 7.4 (persona profile): the only top-level STRING key in the config.
  // `sanitizeConfig` used to copy booleans and bounded numbers only, so a
  // `persona` value would never have reached the hooks even though the schema
  // declared it. Whitelist the four known values here, exactly like
  // WEBRTC_MODES does for the nested webrtc enum, so a forged message cannot
  // inject an arbitrary string into the persona picker.
  const PERSONA_MODES = ['auto', 'windows', 'mac', 'linux'];
  const CONFIG_BOOLEAN_KEYS = [
    // BUG-28: the retired per-surface flags (enableCanvasNoise,
    // enableWebGLMasking, enableAudioNoise) are NOT listed here any more. The
    // completeness check below refuses a payload that is missing ANY key in this
    // list, and the schema stopped producing them - so listing them made every
    // real handshake fail the completeness check and install nothing at all,
    // while the unit fixtures (which synthesise every listed key) stayed green.
    // core/config.js folds an explicit legacy value into its
    // enable<X>Protection master before the payload is built, so the master is
    // the one key that has to travel.
    'debug', 'maskWebGLVendorStrings',
    'shuffleWebGLExtensions', 'enableNavigatorFuzz',
    'perOriginFingerprint', 'enableWebRTCProtection', 'enableMediaDeviceProtection',
    'enableScreenProtection', 'enableFontProtection', 'enableTimezoneProtection',
    'enableSensorProtection', 'enableTouchProtection', 'enableUserAgentProtection',
    'enableMediaProtection', 'enableGeolocationProtection', 'enableDetectionResistance',
    'enableWebGPUProtection', 'enableKeyboardProtection',
    // FEAT-1: per-surface protection toggles for canvas, WebGL and audio.
    'enableCanvasProtection', 'enableWebGlProtection', 'enableAudioProtection',
    'useStrongKDF', 'useGaussianNoise', 'autoRotateFingerprint', 'rotateOnStartup',
    'enableVisualViewportProtection', 'failClosedOnStorageError'
  ];
  // IMP-81: the OPT-IN top-level booleans. `sanitizeConfig` copies these only
  // when the sender explicitly said `true`, and they are deliberately NOT in
  // CONFIG_BOOLEAN_KEYS: the completeness loop above refuses a payload that is
  // missing any key from THAT list, so a new required key would kill every hook
  // on a realm whose config predates it. Absent means "off", which is the
  // behaviour every existing install has.
  //
  // The list is still authoritative here, and `scripts/verify.ts` reads it: a
  // `config.<key>` read has to be covered by CONFIG_BOOLEAN_KEYS, CONFIG_BOUNDS,
  // PERSONA_MODES or this list, so an opt-in switch cannot be added and then
  // silently dropped by sanitizeConfig. `blockServiceWorkers` is the first
  // entry - before IMP-81 it was copied here and read by nothing, so the Options
  // row promised a block the page never performed.
  const CONFIG_OPT_IN_BOOLEAN_KEYS = [
    'blockServiceWorkers'
  ];
  // P-6: this list has to stay authoritative here rather than travel with the
  // handshake payload. The completeness loop below refuses a payload that is
  // missing any listed key, which is what stops a page posting `{config:{}}`
  // and winning the one-shot latch; a list the sender supplied would make that
  // refusal vacuous. The price of keeping it is that a new schema boolean needs
  // a line here, or a line in the exemption table in scripts/verify.ts with a
  // reason - and that gate fails the build when it has neither. Before it, the
  // failure was silent: an unlisted key was dropped by sanitizeConfig, the
  // completeness loop then refused the payload, and the MAIN world installed
  // NOTHING while HOOK_STATUS stayed clean.
  // P1 2.14: the group loop used to copy every boolean/number key it found, so
  // a forged `screen: { foo: 1e9 }` (or `geolocation: { noiseLevel: 1e9 }`)
  // reached the hooks unclamped. Groups are now whitelisted per key exactly
  // like the top-level scalars: booleans by name, numbers by name + bounds.
  // P2 7.2: `webrtc.mode` is a string enum, not a boolean, so it needs its own
  // whitelist. Only the three known values are copied, and the effective mode is
  // then derived exactly like hooks_webrtc.js does - that shared derivation is
  // what stops the two worlds from disagreeing about the SDP rewrite policy.
  const WEBRTC_MODES = ['off', 'block-host-srflx', 'relay-only'];
  // IP-35: the MAIN world cannot load core/shared-tables.js (the manifest
  // injects this file alone), so the shared read is best-effort by design: the
  // literals below are the fallback and the values are identical either way.
  // hooks_webrtc.js reads the same two keys with the same fallback.
  const ssSharedTables = globalThis.ssSharedTables;
  const modes = (ssSharedTables && ssSharedTables.webrtcModes) || WEBRTC_MODES;
  function effectiveWebrtcMode(group) {
    const g = group || {};
    if (modes.indexOf(g.mode) !== -1) return g.mode;
    if (g.forceRelay === true) return 'relay-only';
    if (g.blockIPLeak === false) return 'off';
    return 'block-host-srflx';
  }
  const modeFor = (ssSharedTables && ssSharedTables.effectiveWebrtcMode) || effectiveWebrtcMode;
  const CONFIG_GROUP_STRING_KEYS = {
    webrtc: ['mode']
  };
  const CONFIG_GROUP_BOOLEAN_KEYS = {
    navigator: ['fuzzHardwareConcurrency', 'fuzzDeviceMemory', 'shuffleLanguages'],
    webrtc: ['blockIPLeak', 'forceRelay'],
    mediaDevices: ['randomizeDeviceIds', 'spoofDeviceLabels'],
    screen: ['useRealDistribution'],
    sensors: ['hideGamepads'],
    // FEAT-01: the font-family mask is opt-out (default on), so the key has to
    // survive sanitizeConfig or the options toggle could never reach MAIN.
    fonts: ['maskFontList'],
    geolocation: []
  };
  const CONFIG_GROUP_BOUNDS = {
    geolocation: { noiseLevel: [0, 1] }
  };
  const CONFIG_GROUP_KEYS = [
    'navigator', 'webrtc', 'mediaDevices', 'screen', 'sensors', 'fonts', 'geolocation'
  ];

  function sanitizeConfig(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out: Record<string, any> = {};
    for (let i = 0; i < CONFIG_BOOLEAN_KEYS.length; i++) {
      const key = CONFIG_BOOLEAN_KEYS[i];
      if (typeof raw[key] === 'boolean') out[key] = raw[key];
    }
    if (PERSONA_MODES.indexOf(raw.persona) !== -1) out.persona = raw.persona;
    // IMP-81: `blockServiceWorkers` is an OPT-IN switch (see
    // CONFIG_OPT_IN_BOOLEAN_KEYS), so it is read defensively and only when the
    // sender explicitly said `true`. It is deliberately NOT in
    // CONFIG_BOOLEAN_KEYS: the handshake refuses a payload that is missing any
    // key from that list, so adding a new one would kill every hook on a realm
    // whose config predates it. Absent means "off", which is the behaviour
    // every existing install has.
    for (let i = 0; i < CONFIG_OPT_IN_BOOLEAN_KEYS.length; i++) {
      const optKey = CONFIG_OPT_IN_BOOLEAN_KEYS[i];
      if (raw[optKey] === true) out[optKey] = true;
    }
    // BUG-47: own keys only. `for...in` also walked inherited enumerable
    // properties, letting a polluted Object.prototype inject a key with
    // undefined bounds and write NaN into the config.
    const configBoundKeys = Object.keys(CONFIG_BOUNDS);
    for (let b = 0; b < configBoundKeys.length; b++) {
      const key = configBoundKeys[b];
      const value = raw[key];
      if (typeof value !== 'number' || !isFinite(value)) continue;
      const bounds = CONFIG_BOUNDS[key];
      out[key] = Math.min(bounds[1], Math.max(bounds[0], value));
    }
    for (let i = 0; i < CONFIG_GROUP_KEYS.length; i++) {
      const group = CONFIG_GROUP_KEYS[i];
      const value = raw[group];
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const copy = {};
      const strKeys = CONFIG_GROUP_STRING_KEYS[group] || [];
      for (let s = 0; s < strKeys.length; s++) {
        const sk = strKeys[s];
        const sv = value[sk];
        if (sk === 'mode') {
          if (WEBRTC_MODES.indexOf(sv) !== -1) copy[sk] = sv;
        } else if (typeof sv === 'string') {
          copy[sk] = sv;
        }
      }
      const boolKeys = CONFIG_GROUP_BOOLEAN_KEYS[group] || [];
      for (let j = 0; j < boolKeys.length; j++) {
        const gk = boolKeys[j];
        if (typeof value[gk] === 'boolean') copy[gk] = value[gk];
      }
      const groupBounds = CONFIG_GROUP_BOUNDS[group] || {};
      const groupBoundKeys = Object.keys(groupBounds);
      for (let b = 0; b < groupBoundKeys.length; b++) {
        const gk = groupBoundKeys[b];
        const gv = value[gk];
        if (typeof gv !== 'number' || !isFinite(gv)) continue;
        const bounds = groupBounds[gk];
        copy[gk] = Math.min(bounds[1], Math.max(bounds[0], gv));
      }
      out[group] = copy;
    }
    return out;
  }

  // BUG-16: a document with an opaque origin (`about:blank`, `srcdoc`, a
  // sandboxed frame) reports `location.origin === 'null'`, while a message
  // posted to itself arrives with the origin the document INHERITED. Comparing
  // the two rejected every handshake in exactly the frames that need it, so the
  // injector installed nothing there. The sender is still required to be this
  // same window, so widening the accepted set to the inherited origin cannot
  // admit a cross-window message - and a script already running in this frame
  // can read every value the message carries anyway.
  //
  // IP-38: the accepted set is `location.origin` plus the SINGLE inherited
  // origin (`ancestorOrigins[0]`), which is the one content/bootstrap.ts
  // `resolveScope()` resolves - not the whole ancestor chain. That makes this
  // ingress and the ISOLATED one in content/stats_tracker.js the same test, so
  // MAIN stats are no longer dropped in exactly the frames the handshake
  // widening exists for.
  const acceptedOrigins = (function () {
    const list = [location.origin];
    try {
      if (location.origin === 'null' || !location.origin) {
        const inherited = location.ancestorOrigins;
        if (inherited && inherited.length > 0) list.push(inherited[0]);
      }
    } catch (_) { /* no ancestorOrigins: keep the strict comparison */ }
    return list;
  })();

  // GAP-59: the "already installed here" latch used to be an own property of
  // `window` (`__ssRealm`), carrying the brand string 'shapeshift' and a
  // 'shapeshift-realm-guard' marker in its value's source. That named the
  // product to any page that listed `getOwnPropertyNames(window)` and told it
  // the session was being spoofed - a far worse tell than the double install it
  // prevented (BUG-17).
  //
  // The latch is closure state now. This file is a top-level IIFE that is
  // re-evaluated once per realm, so one boolean is exactly as effective against
  // a second SS_INIT_PAGE_HOOKS - the page-forged replay of GAP-01, the
  // ISOLATED bootstrap's retry, and a duplicate delivery to this same copy -
  // and it is unreachable from page script: there is no name to look up.
  //
  // What this cannot see is a SECOND copy of this file running in the same realm
  // (BUG-17's declarative + `scripting` pair), because each copy owns its own
  // closure and the only channel between them would be a page-visible global -
  // which is what GAP-59 removes. BUG-16 already dedupes the injected path per
  // document (`ss_inject_<documentId>`), so the duplicate-delivery case is
  // prevented at the sender instead of announced to the page here.
  let realmInstalled = false;
  // BUG-14: content/worker_shim.js publishes ssBuildWorkerShim only long enough
  // for this file to consume it. Every refusal/error exit after the private
  // port was accepted, and the successful end of install, drops it here; the
  // worker shim itself self-destructs on paused/failed frames where this file
  // never runs. A forged pre-port window message deliberately does NOT call
  // this - a page could otherwise delete the builder before the genuine
  // handshake and strip worker spoofing.
  function releaseWorkerShimBuilder () {
    try { delete (globalThis as any).ssBuildWorkerShim; } catch (_) { /* non-configurable */ }
  }

  // GAP-26: the host's pre-patch navigator readings. Two capture points inside
  // one install (the persona host hints and the navigator block) must agree even
  // when the first attempt failed halfway and left a spoofed getter behind, so
  // the base is captured once and reused - but it is captured HERE, in the
  // closure, instead of on the realm object the page can name. Nothing else in
  // the file may publish it.
  let realNavBase: { cores: number; memory: number } | null = null;

  // IMP-16: the ISOLATED world's private end of the bridge. It is created at
  // document_start and transferred in the handshake, so from here on the config,
  // the seed, the counters and the failure list travel on a port the page holds
  // no end of. `null` until the handshake lands.
  let ssPort: MessagePort | null = null;
  // IMP-16: flipped only by a config that arrived ON the port and passed every
  // check below. A page-forged window message can no longer reach this latch.
  let ssInitialized = false;
  // B01: remember whether the accepted provisional config enabled anything. A
  // page-forged all-disabled config may not lock a later genuine config out.
  let installAnyProtection = false;

  // IMP-16: the ONE page-visible window message this realm still accepts is the
  // handshake, and only because a port has to arrive somehow. It carries no
  // config and no seed - just a protocol tag and the port - so a page `message`
  // listener learns nothing about the extension from it beyond "a port arrived",
  // which every site on the web sees. `port` is transferred, so the page cannot
  // keep the other end: the clone it would receive is neutered.
  window.addEventListener('message', function(event) {
    if (event.source !== window) return;
    if (acceptedOrigins.indexOf(event.origin) === -1) return;
    if (!event.data) return;
    if (event.data.type !== 'SS_INIT_PAGE_HOOKS') return;
    if (event.data.protocol !== 1) return;
    if (ssInitialized && installAnyProtection) return; // Guard against a replay of the handshake
    if (realmInstalled && installAnyProtection) return; // A completed install in this realm
    // GAP-01's completeness check moves to the payload that arrives ON the port:
    // the handshake itself has no config to validate, so a page-forged
    // `{type:'SS_INIT_PAGE_HOOKS', protocol:1}` can no longer consume the latch
    // and lock the genuine config out. A handshake with no port is simply
    // ignored, and the latch stays clear.
    if (!event.ports || !event.ports[0]) return;
    ssPort = event.ports[0];
    // ========================================================================
    // FEAT-03 - the MAIN-world sample the ISOLATED self-test asks for.
    //
    // Every self-test digest used to be sampled in the ISOLATED realm, so a MAIN
    // world that silently failed to install - or that ended up patched
    // differently - looked exactly like a healthy one: `ss_diagnostics
    // .failedSurfaces` covers a THROW, not a value divergence. The report now
    // asks this world, over the private port, for the value a PAGE reads on the
    // surfaces below, and prints a per-surface "page == self-test" verdict.
    //
    // The samplers mirror content/test_fingerprint.js field-for-field, in the
    // same key order, because the comparison is a digest of the SAME
    // serialisation on both sides: an added or reordered field must read as a
    // mismatch, which is exactly the drift the check exists to catch.
    // ========================================================================
    const MAIN_SAMPLE_SURFACES = {
      canvas: function () {
        const canvas = document.createElement('canvas');
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext('2d');
        if (!ctx) return 'noctx';
        ctx.fillStyle = '#f60';
        ctx.fillRect(0, 0, 32, 32);
        ctx.fillStyle = '#069';
        ctx.fillRect(2, 2, 29, 29);
        ctx.fillStyle = '#fff';
        ctx.fillText('ss', 4, 16);
        return canvas.toDataURL();
      },
      webgl: function () {
        const canvas = document.createElement('canvas');
        const gl: any = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (!gl) return 'no-webgl';
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        return {
          vendor: gl.getParameter(gl.VENDOR),
          renderer: gl.getParameter(gl.RENDERER),
          unmaskedVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
          unmaskedRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null
        };
      },
      navigator: function () {
        return {
          hardwareConcurrency: navigator.hardwareConcurrency,
          deviceMemory: navigator.deviceMemory,
          languages: Array.isArray(navigator.languages)
            ? navigator.languages.slice() : navigator.languages,
          platform: navigator.platform,
          userAgent: navigator.userAgent,
          maxTouchPoints: navigator.maxTouchPoints
        };
      },
      // FEAT-01: deterministic samples for the surfaces the self-test now
      // requests. The shapes and key order mirror content/test_fingerprint.js
      // field-for-field because the verdict is a digest of the same JSON.
      audio: function () {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return 'no-audio';
        const ctx = new AC();
        const buffer = ctx.createBuffer(1, 16, 44100);
        const channel = buffer.getChannelData(0);
        const sample = Array.from(channel.slice(0, 5));
        if (typeof ctx.close === 'function') ctx.close();
        return sample;
      },
      fonts: function () {
        const fonts = document && document.fonts;
        if (!fonts) return 'no-fonts';
        let checkArial: boolean | null = null;
        try { checkArial = fonts.check('16px Arial'); } catch (_) { checkArial = null; }
        let measureArial: number | null = null;
        try {
          const canvas = document.createElement('canvas');
          const ctx = canvas && canvas.getContext('2d');
          if (ctx) {
            ctx.font = '16px Arial';
            const metrics = ctx.measureText('ShapeShift');
            measureArial = metrics && typeof metrics.width === 'number' ? metrics.width : null;
          }
        } catch (_) { measureArial = null; }
        return {
          size: typeof fonts.size === 'number' ? fonts.size : null,
          checkArial: checkArial,
          measureArial: measureArial
        };
      },
      media: function () {
        const hasMediaSource = typeof MediaSource !== 'undefined';
        let mp4: boolean | null = null;
        let webm: boolean | null = null;
        if (hasMediaSource) {
          try { mp4 = MediaSource.isTypeSupported('video/mp4'); } catch (_) { mp4 = null; }
          try { webm = MediaSource.isTypeSupported('video/webm'); } catch (_) { webm = null; }
        }
        return { hasMediaSource: hasMediaSource, mp4: mp4, webm: webm };
      },
      screen: function () {
        const s: any = window.screen;
        return {
          width: s.width, height: s.height, availWidth: s.availWidth,
          availHeight: s.availHeight, availLeft: s.availLeft, availTop: s.availTop,
          colorDepth: s.colorDepth, pixelDepth: s.pixelDepth
        };
      },
      timezone: function () {
        const ro: any = (typeof Intl !== 'undefined' && Intl.DateTimeFormat)
          ? Intl.DateTimeFormat().resolvedOptions() : {};
        return { timeZone: ro.timeZone, locale: ro.locale };
      },
      useragent: function () {
        return {
          userAgent: navigator.userAgent,
          appVersion: navigator.appVersion,
          platform: navigator.platform,
          languages: Array.isArray(navigator.languages)
            ? navigator.languages.slice() : navigator.languages
        };
      },
      // F04: additional page-visible samplers so Diagnostics can compare the
      // advertised surfaces instead of silently skipping them.
      webrtc: function () {
        return {
          hasRTCPeerConnection: typeof RTCPeerConnection !== 'undefined' || typeof (window as any).webkitRTCPeerConnection !== 'undefined',
          hasGetUserMedia: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
        };
      },
      touch: function () {
        return { maxTouchPoints: navigator.maxTouchPoints, ontouchstart: typeof (window as any).ontouchstart !== 'undefined' };
      },
      sensors: function () {
        const nav: any = navigator;
        const conn = nav.connection || nav.mozConnection || nav.webkitConnection;
        return {
          onLine: navigator.onLine,
          effectiveType: conn ? conn.effectiveType : null,
          deviceMemory: nav.deviceMemory,
          hardwareConcurrency: navigator.hardwareConcurrency
        };
      },
      detection: function () {
        return {
          hidden: document.hidden,
          visibilityState: document.visibilityState,
          hasStorageEstimate: !!(navigator.storage && navigator.storage.estimate)
        };
      },
      geolocation: function () {
        return { hasGeolocation: !!navigator.geolocation };
      }
    };
    function answerMainSample (request) {
      if (!request || !Array.isArray(request.surfaces)) return;
      const samples = {};
      for (let i = 0; i < request.surfaces.length; i++) {
        const id = String(request.surfaces[i]);
        // BUG-47: own-property lookup only. A plain `SURFACES[id]` resolved
        // Object.prototype names (`toString`, `constructor`, ...) and called
        // them as samplers instead of skipping an unknown id.
        if (!Object.prototype.hasOwnProperty.call(MAIN_SAMPLE_SURFACES, id)) continue;
        const sampler = MAIN_SAMPLE_SURFACES[id];
        if (typeof sampler !== 'function') continue;
        try {
          samples[id] = sampler();
        } catch (_) {
          // The same `<id>-error` sentinel the ISOLATED sampler answers with, so
          // a surface that throws on BOTH sides compares equal rather than
          // reporting a divergence that is really one shared failure.
          samples[id] = id + '-error';
        }
      }
      try {
        ssPort!.postMessage({
          type: 'SS_MAIN_SAMPLE_RESULT',
          protocol: 1,
          requestId: request.requestId,
          samples: samples
        });
      } catch (_) { /* a closed port: the report times out and says unavailable */ }
    }

    ssPort.onmessage = function(portEvent) {
      const data = portEvent.data;
      // FEAT-03: the ISOLATED self-test asks THIS world for the value a PAGE
      // actually reads. The request travels on the same private port the
      // counters do - the page holds no end of it - and is answered only after
      // a completed install, so a frame that never installed answers nothing
      // and the report marks the surface unavailable instead of guessing.
      if (data && data.type === 'SS_MAIN_SAMPLE' && data.protocol === 1) {
        if (realmInstalled) answerMainSample(data);
        return;
      }
      if (!data || data.type !== 'SS_CONFIG') return;
      if (data.protocol !== 1) return;

      // Validate BEFORE flipping the one-shot guard: a malformed first message
      // used to latch ssInitialized, so the genuine bootstrap message that
      // followed was ignored and no MAIN-world hook ever installed.
      const config = sanitizeConfig(data.config);
      const seed = data.seed;
      if (!config || typeof seed !== 'number' || !isFinite(seed)) {
        releaseWorkerShimBuilder();
        return;
      }
    // GAP-01: `sanitizeConfig({})` answers `{}` - every loop inside it skips an
    // absent key - and `{}` is truthy, so a page could self-post
    // `{type:'SS_INIT_PAGE_HOOKS', protocol:1, config:{}, seed:1}` and consume
    // the one-shot latch. Nothing installed (every surface is gated on a
    // boolean), `HOOK_STATUS` stayed at "0 failed", and the genuine bootstrap
    // message - which arrived only after the PBKDF2 salt derivation - was then
    // dropped at the latch above. A complete payload carries every top-level
    // boolean the real config has, so require all of them: an empty or partial
    // object is refused WITHOUT latching and the real handshake still lands.
    // IMP-16: this payload now arrives on the transferred port, so the page
    // cannot reach it at all - the completeness check stays because it is what
    // keeps a TRUNCATED or corrupt config from installing a half-spoofed realm,
    // and it keeps the failing direction loud: a refused payload installs
    // nothing and leaves the latches clear.
    for (let i = 0; i < CONFIG_BOOLEAN_KEYS.length; i++) {
      if (typeof config[CONFIG_BOOLEAN_KEYS[i]] !== 'boolean') {
        releaseWorkerShimBuilder();
        return;
      }
    }

    let anyProtection = false;
    for (let i = 0; i < CONFIG_BOOLEAN_KEYS.length; i++) {
      const key = CONFIG_BOOLEAN_KEYS[i];
      if (key.indexOf('enable') === 0 && config[key] === true) { anyProtection = true; break; }
    }
    // B01: an all-disabled payload cannot latch a working install; a genuine
    // config that enables protection is allowed to replace a provisional one.
    if (ssInitialized && (installAnyProtection || !anyProtection)) return;
    ssInitialized = true;
    installAnyProtection = anyProtection;
    realmInstalled = true;

    // SHAPE-10: nothing wrapped the install preamble (the persona table, the
    // zone loop, createPersona) - only the individual surfaces had a try. One
    // RangeError from a zone name left the latch above `true`, installed NONE of
    // the ~20 surfaces, and threw out of the listener: the page kept the real
    // fingerprint while the popup reported the site as protected, and the
    // opaque-frame retry could never recover because the latch had already
    // fired. One outer try, and on failure the latches are cleared so a
    // re-posted handshake (the retry path) can install after all.
    //
    // IMP-06: "cleared on failure" is only safe while NOTHING has been
    // installed. Once the first surface has run, a retry wraps canvas, audio,
    // WebGL, Date and Intl a second time on top of "originals" that are already
    // ours (IP-33 moved the guard into `defineProtoMethod`, the funnel the
    // prototype-method sites share, so it is no longer consulted at only three
    // patch sites), and the
    // page reads values no single install produces. So the latches are cleared
    // only when the throw landed in the preamble; after the first surface the
    // failure is permanent for this realm.

    let surfacesStarted = false;
    try {

    // No streaming PRNG in MAIN world: every noise value is keyed on
    // (seed, surface, field) via hashString, so two reads of the same
    // surface agree and there is no per-load stream state to snapshot.

    const debug = config.debug || false;
    const log = debug ? console.log.bind(console) : () => {};

    // B4: patch bookkeeping for THIS world. core/stealth.js only runs in the
    // ISOLATED world, so `globalThis.ssStealth` is always undefined here - three
    // hooks were guarded on it and were therefore dead code in MAIN. A local
    // WeakSet keyed on the function being replaced is all the re-entry guard
    // these patches need, and it can never be observed by the page.
    const mainWorldPatches = new WeakSet();

    // PROP-06: the Function.prototype.toString registry's state lives HERE, not
    // in the guard at the bottom of the file, because the surfaces that have to
    // register a hoisted member (the two matchMedia proxies, the keyboard layout
    // map) install long before the guard exists. The policy is still the guard's:
    // `nativeFns` is the closed set of functions that answer `[native code]`, and
    // `nativeLabels` carries the name V8 would print for them.
    const nativeFns = new WeakSet();
    const nativeLabels = new WeakMap();
    // P2 (native shape): the (object, key) pairs whose installed function is one
    // of ours. `registerNative` / `registerAccessors` already know them because
    // the toString mask needs the same set, so the shape pass at the end of the
    // install and the mask cover exactly the same members by construction - a
    // surface cannot be masked and left constructible, or vice versa.
    const nativeShapedTargets: Array<{ obj: any; key: any; ctor?: boolean }> = [];
    // A wrapper that is MEANT to be constructed (`Worker`, `SharedWorker`,
    // RTCPeerConnection, the Intl constructors) must keep its `prototype`: the
    // shape pass that strips the own `prototype` off every other replacement
    // would otherwise turn `new Worker(url)` into "is not a constructor". Those
    // registrations go through this variant, so the exemption is stated where
    // the intent is known instead of being inferred from the function.
    const registerNativeConstructor = (obj, key) => registerNative(obj, key, undefined, true);
    const registerNative = (obj, key, fnOverride?: any, isConstructor?: boolean) => {
      try {
        // `fnOverride` registers a function that is not reachable as `obj[key]`
        // - the proxy surfaces hand out a hoisted closure, so there is no stable
        // object to read it back from.
        const fn = typeof fnOverride === 'function' ? fnOverride : (obj && obj[key]);
        if (typeof fn !== 'function') return;
        nativeFns.add(fn);
        // Round 6 (C): the key was discarded, so the toString guard fell back
        // to `this.name`, which is '' for a function installed through a
        // member expression (`proto.method = function () {}`) - the page saw
        // `function () { [native code] }` where native prints
        // `function getGamepads() { [native code] }`. Keep the label and set
        // `.name` so both agree. Symbol keys have no printable name.
        //
        // R3-05: a symbol key must still reach `nativeShapedTargets` below -
        // that pass is the only thing that strips an own `prototype`, and
        // returning here left `navigator.plugins[Symbol.iterator]`,
        // `navigator.mimeTypes[Symbol.iterator]` and
        // `document.fonts[Symbol.iterator]` constructible with an own
        // `prototype`: `Object.getOwnPropertyNames(it)` answered
        // ['length','name','prototype'] and `new it()` succeeded where the
        // native iterator has neither.
        if (typeof key === 'string') {
          nativeLabels.set(fn, key);
          Object.defineProperty(fn, 'name', { value: key, configurable: true });
        }
        // Only a member readable at `obj[key]` can be re-shaped in place. A
        // hoisted closure handed out by a proxy has no property to replace, and
        // the proxy's own descriptors keep the native shape anyway.
        if (obj && typeof fnOverride !== 'function') {
          nativeShapedTargets.push({ obj: obj, key: key, ctor: isConstructor === true });
        }
      } catch (_) { /* ignore */ }
    };
    // IMP-18 / BUG-11 / BUG-13 / IP-24 / GAP-62: a proxy member that is not one
    // of the named shims is answered by the target's own operation, bound to the
    // target and MEMOISED per name. A fresh `.bind(target)` per read made
    // `x.m === x.m` false and named the result `bound …`, where a native object
    // inherits one stable operation per name; registering the binding is what
    // makes `.name` and `String(fn)` the member's own instead of `bound …`.
    //
    // The caller reads `value` with the receiver its own trap already used,
    // because `target[prop]` and `Reflect.get(target, prop, target)` are not
    // interchangeable for an inherited accessor: the read has to happen exactly
    // the way it did before this helper existed, including how many times.
    const stableBoundMember = (target, prop, value, cache) => {
      if (typeof value !== 'function') return value;
      let bound = cache.get(prop);
      if (!bound) {
        bound = value.bind(target);
        cache.set(prop, bound);
        registerNative(null, prop, bound);
      }
      return bound;
    };
    // Register every patched accessor on a prototype, preserving the `get `/`set `
    // prefix and the real property name so toString() matches native output.
    //
    // BUG-05: this used to set the toString LABEL only, leaving the getter's
    // own `.name` as `''` while V8 names every native accessor `get userAgent`
    // / `set onicecandidate`. That made one loop a universal detector:
    //   for (const k of Object.getOwnPropertyNames(Navigator.prototype))
    //     if (Object.getOwnPropertyDescriptor(Navigator.prototype, k).get?.name === '')
    //       return 'hooked';
    // which fired on ~20 accessors across navigator, Screen, GPUAdapter,
    // VisualViewport, performance.memory, connection, document.hidden and
    // ScreenOrientation. Set `.name` here exactly like registerNative does for
    // methods, inside the same guard so a frozen native function cannot throw.
    const registerAccessors = (obj, keys) => {
      if (!obj) return;
      for (const key of keys) {
        try {
          const desc = Object.getOwnPropertyDescriptor(obj, key);
          if (!desc) continue;
          if (typeof desc.get === 'function') {
            nativeFns.add(desc.get);
            nativeLabels.set(desc.get, 'get ' + key);
            Object.defineProperty(desc.get, 'name', {
              value: 'get ' + key, configurable: true
            });
            nativeShapedTargets.push({ obj: obj, key: key });
          }
          if (typeof desc.set === 'function') {
            nativeFns.add(desc.set);
            nativeLabels.set(desc.set, 'set ' + key);
            Object.defineProperty(desc.set, 'name', {
              value: 'set ' + key, configurable: true
            });
            nativeShapedTargets.push({ obj: obj, key: key });
          }
        } catch (_) { /* ignore */ }
      }
    };

    // PROP-02: the prototype the WebRTC block patches, kept here so the guard can
    // register the two listener shims it installed. Null on a realm
    // where that block did not run, in which case the natives stay unregistered
    // and unlabelled - which is correct, because they are the real ones.
    let ssEventTargetShims: any = null;

    // P2 (statistics §7.1): the ISOLATED hooks already increment
    // ssStatsTracker, but every hook that lives in this file was invisible to
    // the counters - the page could read a canvas, a WebGL parameter or an
    // AudioBuffer a million times and the popup still reported zero. Report
    // each MAIN-world read back over the private port the handshake installed
    // (IMP-16); stats_tracker.js picks these up and folds them into the
    // existing counters, so both worlds contribute to one number.
    // The category name is validated on the receiving side, and the message
    // carries no page data - only a fixed label - so nothing about the page
    // leaks through it.
    //
    // IMP-16: this used to be `window.postMessage({type:'SS_STAT'})`, which is
    // the page's OWN window: one `message` listener anywhere in the page read
    // every count, and `HOOK_STATUS` even named the surfaces that failed. The
    // traffic now leaves on `ssPort`, a transferred `MessagePort` whose other
    // end is a closure variable in the ISOLATED world. A page holds no end of
    // it, so there is nothing for a listener to see - and a page that forges a
    // window message can no longer inject counts at all.
    //
    // P2 BUG-5: every read used to postMessage immediately, so a fingerprinting
    // library reading getImageData in a tight loop forced one post + one event
    // dispatch per read. Accumulate counts in a Map and flush on a 500 ms timer
    // (plus pagehide/beforeunload), cutting the message rate by orders of
    // magnitude while keeping the counters real-time enough for the popup.
    const statBuffer = new Map();
    let statFlushTimer: any = null;
    const STAT_FLUSH_MS = 500;

    function flushStatBuffer() {
      if (statFlushTimer) {
        clearTimeout(statFlushTimer);
        statFlushTimer = null;
      }
      if (statBuffer.size === 0) return;
      const counts = {};
      statBuffer.forEach(function (value, key) {
        counts[key] = value;
      });
      try {
        ssPort!.postMessage({
          type: 'SS_STAT',
          protocol: 1,
          counts: counts
        });
        // IP-27: the buffer is cleared only AFTER the port accepted the batch.
        // Clearing first threw the whole batch away when the post failed (a port
        // already closed by a teardown, a receiver that had gone away), so the
        // reads were counted by every hook and reported by none - the popup then
        // showed a canvas surface with zero reads.
        statBuffer.clear();
      } catch (_) {
        // IP-27: keep the batch and try again on the next tick. A permanently
        // dead port costs one timer per 500 ms until the document goes away,
        // which is strictly better than silently losing every count.
        if (!statFlushTimer) {
          statFlushTimer = setTimeout(flushStatBuffer, STAT_FLUSH_MS);
        }
      }
    }

    function bumpStat(category) {
      statBuffer.set(category, (statBuffer.get(category) || 0) + 1);
      if (!statFlushTimer) {
        statFlushTimer = setTimeout(flushStatBuffer, STAT_FLUSH_MS);
      }
    }

    // GAP-89: a surface whose installer threw used to be logged only, and the
    // popup still reported the site as protected - the one failure direction
    // the ISOLATED world already reports through HOOK_STATUS. Track which
    // surfaces failed here and post the list over the same private port
    // (stats_tracker.js folds the counts; the failure list is a separate
    // message type so it cannot be confused with a read count). A frozen
    // prototype (e.g. `Object.defineProperty(Navigator.prototype, …, {
    // configurable: false })` from a prior extension) makes every `define*`
    // call in that surface throw, so the surface installs nothing and the page
    // keeps its real fingerprint while the toolbar says otherwise.
    // GAP-89: `failSurface` posts a `total`, so the number of surfaces this realm
    // can install has to exist as a value. It is DERIVED from the label list
    // below rather than typed as a literal: a count kept in a comment is exactly
    // the kind of number that silently stops being true, and `scripts/test.ts`
    // asserts every `failSurface(...)` label in this file appears here.
    const MAIN_SURFACES = [
      'canvas', 'screen', 'navigator', 'timezone', 'intl', 'webgl', 'webgpu', 'audio',
      'fonts', 'webrtc', 'mediaDevices', 'sensors', 'touch', 'ua', 'speech', 'kbd',
      'viewport', 'css', 'media', 'geo', 'detection', 'stealth',
      // IMP-81: the opt-in service-worker block. It is a surface of its own so a
      // realm where `ServiceWorkerContainer.prototype` could not be patched
      // names the failure instead of counting it.
      'serviceWorker'
    ];
    const SURFACE_COUNT = MAIN_SURFACES.length;
    const surfaceFailures: string[] = [];
    function failSurface(label, error) {
      if (surfaceFailures.indexOf(label) === -1) surfaceFailures.push(label);
      log('[shapeshift][page][' + label + '] Failed:', error);
      try {
        ssPort!.postMessage({
          type: 'HOOK_STATUS',
          protocol: 1,
          failed: surfaceFailures.length,
          total: SURFACE_COUNT,
          origin: location.origin,
          top: window === window.top,
          surfaces: surfaceFailures.slice(),
          failedSurfaces: surfaceFailures.slice()
        });
      } catch (_) { /* never break a hook over a diagnostic */ }
    }

    // Round 6 (D): every patch below used to be an assignment on the *instance*
    // (`navigator.getGamepads = function () {}`, `performance.getEntriesByType =
    // ...`). A member-expression assignment creates an own **enumerable**
    // property, and a real Chromium reports `[]` for
    // `Object.getOwnPropertyNames(navigator)`, `.connection`,
    // `.mediaDevices`, `.permissions`, `.storage` and `performance` - so a
    // single `Object.getOwnPropertyNames(navigator).length === 0` check detected
    // the extension. Define the patch on the object's prototype, non-enumerable,
    // keeping the native own-property lists empty.
    // GAP-58: a replaced property must keep the descriptor flags it was
    // replaced FROM. Every helper below used to hard-code `enumerable: false`,
    // and native prototype properties are ENUMERABLE (measured in Chromium:
    // Object.keys(Navigator.prototype) 83 clean / 69 with the extension,
    // Screen.prototype 11 / 3, VisualViewport.prototype 10 / 3,
    // RTCPeerConnection.prototype 45 / 42). So the shadow was not only visible,
    // it hid the names it shadowed from Object.keys and for-in - a one-loop
    // "this realm is patched" detector that also broke real page code.
    //
    // The rule: inherit the flag from the descriptor being replaced, and stay
    // non-enumerable ONLY when there is no descriptor - a genuinely new shim on
    // a prototype must not start appearing in the page's key lists.
    function nativeEnumerable(obj, key) {
      try {
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        return desc ? desc.enumerable : false;
      } catch (_) {
        return false;
      }
    }

    // IMP-81: the failure a page gets from a refused service-worker
    // registration. Chromium answers a document whose permissions policy denies
    // service workers with a `SecurityError` `DOMException` in that exact
    // wording, so a blocked call is indistinguishable from the policy denial it
    // stands in for. `DOMException` is always present in a browser realm; the
    // fallback keeps a stripped realm (a test host, an embedded webview) from
    // turning the refusal into a `ReferenceError` instead.
    const SERVICE_WORKER_DENIED = 'Access to the service worker is denied by the document\'s permissions policy.';
    function serviceWorkerPolicyError () {
      try {
        return new globalThis.DOMException(SERVICE_WORKER_DENIED, 'SecurityError');
      } catch (_) {
        const error = new Error(SERVICE_WORKER_DENIED);
        try { error.name = 'SecurityError'; } catch (_) { /* frozen: the message still names it */ }
        return error;
      }
    }

    // Field-name tables shared by a patch site and the registration tail at the
    // bottom of this install: the tail re-registers the same members with the
    // toString guard, and each list used to be written out twice. The element
    // order is the IDL order and is page-visible through the prototype's key
    // lists, so both readers now share ONE array.
    const MEDIA_DEVICE_FIELDS = ['deviceId', 'groupId', 'kind', 'label'];
    const COORDS_FIELDS = [
      'latitude', 'longitude', 'accuracy', 'altitude', 'altitudeAccuracy', 'heading', 'speed'
    ];
    const POSITION_FIELDS = ['coords', 'timestamp'];
    const VISUAL_VIEWPORT_FIELDS = [
      'width', 'height', 'offsetLeft', 'offsetTop', 'pageLeft', 'pageTop', 'scale'
    ];
    const SCREEN_ORIENTATION_FIELDS = ['type', 'angle'];

    // P2 7.3 / IMP-1: re-assert a native accessor so the member prints the shape
    // a clean realm prints (a named getter with the native source text) while
    // every value it answers stays the REAL one - rewriting the value breaks
    // every layout-driven app that reads it. `enumerable` is read off the very
    // descriptor being replaced and `configurable` is true, so the flags a page
    // can count do not move. A member whose descriptor carries no getter, or that
    // the prototype does not have at all, is left exactly as the engine has it.
    function neutralizeAccessors (ctor, fields) {
      for (const prop of fields) {
        const desc = Object.getOwnPropertyDescriptor(ctor.prototype, prop) as PropertyDescriptor & { get: () => any };
        if (!desc || typeof desc.get !== 'function') continue;
        Object.defineProperty(ctor.prototype, prop, {
          get: function () { return desc.get.call(this); },
          enumerable: desc.enumerable,
          configurable: true
        });
      }
    }

    // SHAPE-04: the masked fields of a copied prototype object are answered by
    // accessors installed on the REAL prototype, so the copies carry no own
    // property at all - the native shape. `shadows` maps a copy to its masked
    // values; the returned map names the keys whose accessor actually landed, so
    // a key the engine refused can fall back to an own accessor on the copy
    // (applyOwnFallback below) - an unobservable field would be worse than the
    // leak this fixed. `enumerable` is copied from the live descriptor and
    // `configurable` is true, so the replaced member keeps the flags a page can
    // count.
    function installShadowedGetters (proto, fields, shadows) {
      const installed = {};
      if (!proto) return installed;
      for (let i = 0; i < fields.length; i++) {
        const key = fields[i];
        const nativeDesc = Object.getOwnPropertyDescriptor(proto, key);
        if (!nativeDesc || typeof nativeDesc.get !== 'function') continue;
        try {
          Object.defineProperty(proto, key, {
            get: function () {
              const shadowed = shadows.get(this);
              if (shadowed && Object.prototype.hasOwnProperty.call(shadowed, key)) {
                return shadowed[key];
              }
              // Anything we did not produce (a live track's own info object, a
              // real fix object, a future native path) keeps its real value.
              return nativeDesc!.get!.call(this);
            },
            enumerable: nativeDesc.enumerable,
            configurable: true
          });
          installed[key] = true;
        } catch (_) { /* leave the native getter in place */ }
      }
      return installed;
    }
    // Last-resort path: when the prototype could not be patched (or the realm has
    // no such interface, as in a stub environment), keep the shadow observable
    // as an own accessor on the copy. This is the pre-SHAPE-04 behaviour and is
    // only reached when the native shape is unavailable anyway.
    function applyOwnFallback (target, shadowed, installed, fields) {
      for (let i = 0; i < fields.length; i++) {
        const key = fields[i];
        if (installed[key]) continue;
        try {
          Object.defineProperty(target, key, {
            get: () => shadowed[key],
            enumerable: nativeEnumerable(target, key), configurable: true
          });
        } catch (_) { /* ignore */ }
      }
    }

    // GAP-60: assigning `Wrapped.prototype = Orig.prototype` is how a wrapper
    // keeps `instanceof`, the member lookup and the prototype identity of the
    // native it replaces - but it also re-points `constructor` at the ORIGINAL,
    // so `Worker.prototype.constructor === Worker` and
    // `new Worker(...).constructor === Worker` (both true on a clean realm)
    // became false, and `pc.constructor.name` named the native while
    // `pc instanceof RTCPeerConnection` stayed true. Re-point it on the shared
    // prototype with the flags a native `constructor` carries: non-enumerable,
    // writable and configurable. Several wrappers can share one prototype (the
    // Intl constructors do not, but two paths can wrap the same interface);
    // last writer wins, and every writer points at a wrapper, which is what the
    // page is meant to observe.
    function pointConstructorAt(proto, ctor) {
      if (!proto || typeof ctor !== 'function') return false;
      try {
        Object.defineProperty(proto, 'constructor', {
          value: ctor, writable: true, enumerable: false, configurable: true
        });
        return true;
      } catch (_) {
        return false;
      }
    }

    // IMPROVEMENTS-M3: a native WebIDL constructor's own `prototype` is
    // `{writable: false, enumerable: false, configurable: false}`, while a
    // `function`'s is `{writable: true, ...}`. Round 5 recorded that the flag
    // "cannot be redefined" - only the VALUE and `configurable` are fixed by a
    // non-configurable descriptor; `writable` may still be flipped from true to
    // false. Leaving it true kept a one-line tell
    // (`Object.getOwnPropertyDescriptor(Worker, 'prototype').writable`) on every
    // replaced constructor.
    function sealWrapperPrototype(Wrapped, proto) {
      if (typeof Wrapped !== 'function' || !proto) return false;
      try {
        Object.defineProperty(Wrapped, 'prototype', {
          value: proto, writable: false, enumerable: false, configurable: false
        });
        return true;
      } catch (_) {
        return false;
      }
    }

    function defineProtoMethod(target, key, impl) {
      if (!target) return false;
      try {
        const proto = Object.getPrototypeOf(target);
        if (!proto || proto === Object.prototype) return false;
        const desc = Object.getOwnPropertyDescriptor(proto, key);
        // IP-33: the re-entry guard is applied HERE - the one funnel the ~20
        // `defineProtoMethod` patch sites share - instead of at each site, where
        // only three of them consulted `mainWorldPatches`. A member this realm
        // already replaced is already in the set, so a second pass over the same
        // prototype is a no-op instead of a wrapper over our own wrapper (two
        // counters per call and one more layer per pass). The raw
        // `proto.x = …` assignments elsewhere in this file still bypass it; they
        // are guarded by the per-realm latch at the top of the install.
        if (desc && desc.value && mainWorldPatches.has(desc.value)) return true;
        const shaped = nativeShapedMember(key, impl, 'method');
        Object.defineProperty(proto, key, {
          value: shaped,
          writable: desc ? desc.writable !== false : true,
          enumerable: desc ? desc.enumerable : false,
          configurable: true
        });
        mainWorldPatches.add(shaped);
        return true;
      } catch (_) {
        return false;
      }
    }

    // P2 (native shape): a native WebIDL operation or accessor is NOT a
    // constructor. `Object.prototype.hasOwnProperty.call(fn, 'prototype')` is
    // false, `Object.getOwnPropertyNames(fn)` is exactly ['length','name'], and
    // `new fn()` throws "is not a constructor". Every replacement this file used
    // to install was a `function` expression, so one loop over any patched
    // prototype answered 'hooked' without reading a single spoofed value:
    //   for (const k of Object.getOwnPropertyNames(Navigator.prototype)) {
    //     const d = Object.getOwnPropertyDescriptor(Navigator.prototype, k);
    //     const f = d.value || d.get;
    //     if (f && Object.prototype.hasOwnProperty.call(f, 'prototype')) return k;
    //   }
    // `delete fn.prototype` cannot close it: the own `prototype` of a function
    // expression is non-configurable. Only a function created from method
    // shorthand (or accessor shorthand) has no `prototype` at all and is not
    // constructible, so every replacement is created here instead of at the call
    // site. The wrapper costs one extra call frame per invocation - measured
    // against the shipped pixel-noise budget in scripts/bench.ts, which times
    // the noise loop rather than this frame - and buys the removal of a
    // product-independent extension detector.
    //
    // `.name` and `.length` are configurable on a function object, so the wrapper
    // reports exactly what the member it replaces reports: V8 names a native
    // accessor `get width` and declares the IDL arity on the operation.
    function nativeShapedMember(key, impl, kind) {
      const isAccessor = kind === 'get' || kind === 'set';
      const holder = kind === 'set'
        ? { set [key](value) { impl.call(this, value); } }
        : (kind === 'get'
          ? { get [key]() { return impl.call(this); } }
          : { [key]() { return impl.apply(this, arguments); } });
      const fn = isAccessor
        ? Object.getOwnPropertyDescriptor(holder, key)![kind]
        : holder[key];
      // R3-05: `'' + Symbol.iterator` throws, and the shorthand form would name
      // a symbol-keyed member `[Symbol.iterator]` where V8 names the native one
      // `values` (the method a PluginArray / MimeTypeArray / FontFaceSet
      // iterator really is). Keep the string path unchanged and reuse the
      // implementation's own name for a symbol key.
      let label = '';
      try {
        label = typeof key === 'string' ? key : (typeof impl.name === 'string' ? impl.name : '');
      } catch (_) { label = ''; }
      try {
        Object.defineProperty(fn, 'name', {
          value: (isAccessor ? kind + ' ' : '') + label, configurable: true
        });
      } catch (_) { /* frozen function object: the shape is the fix that matters */ }
      if (!isAccessor) {
        try {
          Object.defineProperty(fn, 'length', {
            value: typeof impl.length === 'number' ? impl.length : 0, configurable: true
          });
        } catch (_) { /* ignore */ }
      }
      return fn;
    }

    function hasOwnPrototype(fn) {
      try {
        return typeof fn === 'function' && Object.prototype.hasOwnProperty.call(fn, 'prototype');
      } catch (_) {
        return false;
      }
    }

    // The registration list names the object a page reads a member FROM, not
    // always the object that OWNS the descriptor: `document.fonts.check` is
    // registered against the instance while the patch lives on
    // `FontFaceSet.prototype` (the instance owns nothing, which is the point).
    // A property read resolves through the chain, so the shape pass has to as
    // well, or the one member registered that way keeps its own `prototype`.
    function descriptorInChain(obj, key) {
      let target = obj;
      for (let depth = 0; target && depth < 6; depth++, target = Object.getPrototypeOf(target)) {
        const desc = Object.getOwnPropertyDescriptor(target, key);
        if (desc) return { holder: target, desc: desc };
      }
      return null;
    }

    // A replacement that is MEANT to be constructed - the Worker, SharedWorker
    // and RTCPeerConnection wrappers and the Intl constructor wrappers - must
    // keep its `prototype`, or `new Worker(url)` throws "is not a constructor"
    // and the page breaks outright. IMPROVEMENTS-M1: none of them inherits the
    // native's static side any more, because re-pointing [[Prototype]] at the
    // native constructor is itself a detector (`Object.getPrototypeOf(Worker)`
    // is `Function.prototype` in a clean realm); the statics they own are copied
    // on as own properties instead.
    //
    // IMPROVEMENTS-L7: the name list used to be the second half of this test.
    // It is not needed: every name in it is registered through
    // `registerNativeConstructor`, whose entries carry `ctor: true` and are
    // skipped by the shape pass before this function is consulted. The other
    // half - "its [[Prototype]] is not `Function.prototype`" - went dead with the
    // `setPrototypeOf` removal in round 5, so it could only ever answer for a
    // wrapper some future surface forgot to register. Keep the registry as the
    // one mechanism and say so.
    const CONSTRUCTOR_NAMES = ['Worker', 'SharedWorker', 'RTCPeerConnection', 'DateTimeFormat', 'NumberFormat'];
    function isDeliberateConstructor(_fn, key) {
      try {
        return CONSTRUCTOR_NAMES.indexOf(key) !== -1;
      } catch (_) {
        return true;
      }
    }

    // P2 (native shape): repair the shape of every member the registry knows
    // about. A `function` expression carries a non-configurable own `prototype`,
    // so the shape cannot be edited in place - the installed function has to be
    // REPLACED by one created from method/accessor shorthand. Running it here,
    // from the registry the two registration helpers already keep for the
    // toString mask, is what makes the coverage complete: a surface added later
    // is re-shaped whether or not its installer went through a helper, and the
    // mask and the shape can never disagree about which members are ours.
    //
    // It runs BEFORE the guard is installed so the replacements it creates are
    // labelled for the guard like any other patched native. A member the pass
    // cannot reach (a proxy's hoisted closure has no property to replace) keeps
    // the native descriptor the proxy reports, which is the shape a page reads.
    function reshapeRegisteredMembers() {
      // The engine's own answer for "is this function native". The guard below
      // has NOT been installed yet when this pass runs, so a replacement still
      // prints its source here while a real native prints `[native code]`. That
      // makes this the one reliable way to tell a member whose wrapper failed to
      // install (so the registration points at the untouched native) from one of
      // ours - and re-shaping a native would break the platform outright:
      // `Intl.Collator` stopped being a constructor when a registration whose
      // wrapper had bailed out was flattened, and `new Intl.Collator()` is a
      // normal page operation.
      const rawToString = Function.prototype.toString;
      const isEngineNative = (fn) => {
        try {
          return /\[native code\]/.test(rawToString.call(fn));
        } catch (_) {
          return true;
        }
      };
      let reshaped = 0;
      let remaining = 0;
      for (let i = 0; i < nativeShapedTargets.length; i++) {
        const target = nativeShapedTargets[i];
        try {
          const found = descriptorInChain(target.obj, target.key);
          if (!found) continue;
          const holder = found.holder;
          const desc = found.desc;
          const reshapeGet = typeof desc.get === 'function' && hasOwnPrototype(desc.get) && !isEngineNative(desc.get);
          const reshapeSet = typeof desc.set === 'function' && hasOwnPrototype(desc.set) && !isEngineNative(desc.set);
          const reshapeValue = typeof desc.value === 'function' && hasOwnPrototype(desc.value);
          if (reshapeGet || reshapeSet) {
            const next = {
              get: reshapeGet ? nativeShapedMember(target.key, desc.get, 'get') : desc.get,
              set: reshapeSet ? nativeShapedMember(target.key, desc.set, 'set') : desc.set,
              enumerable: desc.enumerable,
              configurable: desc.configurable !== false
            };
            if (!next.set) delete next.set;
            Object.defineProperty(holder, target.key, next);
            // R3-05: a symbol key has no printable name - `'get ' + Symbol()`
            // throws - and the closures installed for one are already named the
            // way V8 names the native (an iterator method is `values`), so the
            // toString guard's no-label fallback prints the right text.
            const printable = typeof target.key === 'string';
            if (reshapeGet) { nativeFns.add(next.get); if (printable) nativeLabels.set(next.get, 'get ' + target.key); }
            if (reshapeSet) { nativeFns.add(next.set); if (printable) nativeLabels.set(next.set, 'set ' + target.key); }
            reshaped++;
          } else if (reshapeValue) {
            if (isEngineNative(desc.value)) continue;
            if (target.ctor === true || isDeliberateConstructor(desc.value, String(target.key))) continue;
            const shaped = nativeShapedMember(target.key, desc.value, 'method');
            Object.defineProperty(holder, target.key, {
              value: shaped,
              writable: desc.writable !== false,
              enumerable: desc.enumerable,
              configurable: desc.configurable !== false
            });
            nativeFns.add(shaped);
            // R3-05: same symbol rule as the accessor branch above.
            if (typeof target.key === 'string') nativeLabels.set(shaped, target.key);
            reshaped++;
          } else if (typeof desc.value === 'function' || typeof desc.get === 'function') {
            // Already shaped, or a member this pass cannot repair.
            if (hasOwnPrototype(desc.value) || hasOwnPrototype(desc.get)) remaining++;
          }
        } catch (_) {
          remaining++;
        }
      }
      if (config && config.debug && (reshaped > 0 || remaining > 0)) {
        console.log('[shapeshift][page][shape] reshaped ' + reshaped + ', still constructible ' + remaining);
      }
    }

    window.addEventListener('pagehide', function () {
      flushStatBuffer();
    });
    window.addEventListener('beforeunload', function () {
      flushStatBuffer();
    });

    log('[shapeshift][page] Initializing page-world hooks with config:', config);

    // P2 7.2 (coherent persona): every surface used to pick its persona
    // independently, so one origin could advertise a MacIntel platform, an
    // "ANGLE (Apple, Apple M1 ...)" renderer and a Win32-shaped client hint at
    // the same time - a combination no real machine produces, which is itself a
    // stronger fingerprint than any single real value. One ':persona' pick now
    // selects the OS family, and every surface filters its candidate list by it
    // so the bundle is coherent while each surface keeps its own ':gpu'/':ua'
    // stream. hooks_webgl.js computes the identical pick from the identical key.
    const PERSONA_OS = ['windows', 'mac', 'linux'];

    // ========================================================================
    // PERSONA RECORD (FEAT-02) - WS-A section.
    //
    // This is the MAIN-world copy of core/persona.js. The manifest injects this
    // file alone into the page's realm, so it cannot load that module - the same
    // constraint that made CHROME_STABLE_VERSIONS an inlined copy above. The two
    // copies MUST stay identical: scripts/tests/persona.ts derives a record
    // from each over hundreds of seeds, hosts and pins and fails on any
    // difference. Change one, change the other.
    //
    // Every value below is a function of (seed, host hints, pinned family):
    // no `Math.random`, no `Date.now`, no `new Date()` without an argument. The
    // host is read ONCE and used only as a FILTER, never as a hash key, so the
    // same identity reports the same zone on both sides of a DST boundary
    // (ORACLE-22).
    // ========================================================================
    const PERSONA_LOCALE_ZONES = {
      'en-US': [
        'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
        'America/Phoenix', 'America/Anchorage', 'Pacific/Honolulu', 'America/Adak', 'America/Juneau',
        'America/Nome', 'America/Sitka'
      ],
      'en-GB': ['Europe/London'],
      'en-CA': [
        'America/Toronto', 'America/Vancouver', 'America/Edmonton', 'America/Winnipeg',
        'America/Halifax', 'America/St_Johns', 'America/Glace_Bay', 'America/Moncton',
        'America/Whitehorse'
      ],
      'en-AU': [
        'Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Perth',
        'Australia/Adelaide', 'Australia/Darwin', 'Australia/Eucla', 'Australia/Lord_Howe',
        'Australia/Broken_Hill'
      ],
      'en-IN': ['Asia/Kolkata'],
      'en-NZ': ['Pacific/Auckland', 'Pacific/Chatham'],
      'en-ZA': ['Africa/Johannesburg'],
      'de-DE': ['Europe/Berlin'],
      'de-AT': ['Europe/Vienna'],
      'fr-FR': ['Europe/Paris'],
      'fr-CA': ['America/Toronto'],
      'es-ES': ['Europe/Madrid', 'Atlantic/Canary'],
      'es-MX': [
        'America/Mexico_City', 'America/Monterrey', 'America/Tijuana', 'America/Hermosillo',
        'America/Mazatlan'
      ],
      'es-AR': ['America/Argentina/Buenos_Aires'],
      'pt-BR': [
        'America/Sao_Paulo', 'America/Bahia', 'America/Fortaleza', 'America/Manaus', 'America/Noronha'
      ],
      'pt-PT': ['Europe/Lisbon', 'Atlantic/Azores'],
      'ja-JP': ['Asia/Tokyo'],
      'vi-VN': ['Asia/Ho_Chi_Minh'],
      'th-TH': ['Asia/Bangkok'],
      'id-ID': ['Asia/Jakarta'],
      'km-KH': ['Asia/Phnom_Penh'],
      'lo-LA': ['Asia/Vientiane'],
      'zh-CN': ['Asia/Shanghai'],
      'zh-TW': ['Asia/Taipei'],
      'zh-HK': ['Asia/Hong_Kong'],
      'ko-KR': ['Asia/Seoul'],
      'en-SG': ['Asia/Singapore'],
      'en-PH': ['Asia/Manila'],
      'en-NG': ['Africa/Lagos'],
      'en-KE': ['Africa/Nairobi'],
      'en-AE': ['Asia/Dubai'],
      'en-PK': ['Asia/Karachi'],
      'en-BD': ['Asia/Dhaka'],
      'en-LK': ['Asia/Colombo'],
      'hi-IN': ['Asia/Kolkata'],
      'uz-UZ': ['Asia/Tashkent'],
      'az-AZ': ['Asia/Baku'],
      'ru-RU': [
        'Europe/Moscow', 'Asia/Vladivostok', 'Asia/Anadyr', 'Asia/Magadan', 'Asia/Sakhalin',
        'Asia/Srednekolymsk'
      ],
      'it-IT': ['Europe/Rome'],
      'nl-NL': ['Europe/Amsterdam'],
      'pl-PL': ['Europe/Warsaw'],
      'fr-BE': ['Europe/Brussels'],
      'tr-TR': ['Europe/Istanbul'],
      'ar-EG': ['Africa/Cairo'],
      'ar-SA': ['Asia/Riyadh'],
      'es-CO': ['America/Bogota'],
      'es-PE': ['America/Lima'],
      'el-GR': ['Europe/Athens'],
      'fi-FI': ['Europe/Helsinki'],
      'ro-RO': ['Europe/Bucharest'],
      'ky-KG': ['Asia/Bishkek'],
      'es-BO': ['America/La_Paz'],
      'es-VE': ['America/Caracas'],
      'es-CL': ['America/Coyhaique', 'America/Santiago', 'Pacific/Easter'],
      'fr-PF': ['Pacific/Marquesas', 'Pacific/Gambier', 'Pacific/Tahiti'],
      'pt-CV': ['Atlantic/Cape_Verde'],
      'ne-NP': ['Asia/Katmandu'],
      'fa-IR': ['Asia/Tehran'],
      'mh-MH': ['Pacific/Kwajalein', 'Pacific/Majuro'],
      'to-TO': ['Pacific/Tongatapu'],
      'fj-FJ': ['Pacific/Fiji'],
      'kl-GL': ['America/Godthab', 'America/Scoresbysund', 'America/Thule'],
      'en-UM': ['Pacific/Midway', 'Pacific/Wake'],
      'sm-AS': ['Pacific/Pago_Pago'],
      'en-GH': ['Africa/Accra'],
      'en-AQ': ['Antarctica/McMurdo', 'Antarctica/Troll'],
      'en-GS': ['Atlantic/South_Georgia'],
      'en-PN': ['Pacific/Pitcairn'],
      'en-BM': ['Atlantic/Bermuda'],
      'en-CC': ['Indian/Cocos'],
      'en-NF': ['Pacific/Norfolk'],
      'en-CK': ['Pacific/Rarotonga'],
      'fr-CI': ['Africa/Abidjan'],
      'ar-DZ': ['Africa/Algiers'],
      'ar-TN': ['Africa/Tunis'],
      'fr-PM': ['America/Miquelon'],
      'es-PY': ['America/Asuncion'],
      'pt-MZ': ['Africa/Maputo'],
      'fa-AF': ['Asia/Kabul'],
      'kk-KZ': ['Asia/Almaty', 'Asia/Qostanay'],
      'my-MM': ['Asia/Rangoon'],
      'en-KI': ['Pacific/Enderbury', 'Pacific/Kiritimati', 'Pacific/Tarawa'],
      'en-FM': ['Pacific/Kosrae', 'Pacific/Ponape'],
      'en-TK': ['Pacific/Fakaofo'],
      'sm-WS': ['Pacific/Apia'],
      'en-PG': ['Pacific/Bougainville'],
      'bi-VU': ['Pacific/Efate'],
      'en-SB': ['Pacific/Guadalcanal'],
      'na-NR': ['Pacific/Nauru'],
      'en-NU': ['Pacific/Niue'],
      'fr-NC': ['Pacific/Noumea'],
      'en-TV': ['Pacific/Funafuti'],
      'fr-WF': ['Pacific/Wallis']
    };
    const PERSONA_OS_PROFILES = {
      windows: { mobile: false, memory: [4, 8] },
      mac: { mobile: false, memory: [8] },
      linux: { mobile: false, memory: [2, 4, 8] },
      android: { mobile: true, memory: [2, 4] }
    };
    const PERSONA_SCREENS = [
      { w: 1920, h: 1080, weight: 0.30 },  // Most common
      { w: 1366, h: 768, weight: 0.14 },
      { w: 2560, h: 1440, weight: 0.11 },
      { w: 1536, h: 864, weight: 0.09 },
      { w: 1440, h: 900, weight: 0.07 },
      { w: 1600, h: 900, weight: 0.06 },
      { w: 3840, h: 2160, weight: 0.04 },  // 4K
      { w: 2880, h: 1800, weight: 0.03 },  // Retina
      { w: 1280, h: 720, weight: 0.03 },
      { w: 1680, h: 1050, weight: 0.04 },  // Common laptop
      { w: 1920, h: 1200, weight: 0.04 },  // Common laptop
      { w: 3440, h: 1440, weight: 0.05 }   // Ultrawide monitor
    ];
    const PERSONA_ZONE_LOCALES = (function () {
      const index = {};
      for (const locale in PERSONA_LOCALE_ZONES) {
        const zones = PERSONA_LOCALE_ZONES[locale];
        for (let i = 0; i < zones.length; i++) {
          if (!index[zones[i]]) index[zones[i]] = [];
          if (index[zones[i]].indexOf(locale) === -1) index[zones[i]].push(locale);
        }
      }
      return index;
    })();
    const PERSONA_ALL_ZONES = Object.keys(PERSONA_ZONE_LOCALES).sort();
    // ORACLE-22 (IP plausibility): the ISO country a zone belongs to, read off the
    // locales that reach it. The MAIN-world mirror of `zoneCountry` in
    // core/persona.js - scripts/tests/persona.ts compares the two resolvers, so
    // the rule has to stay identical in both.
    const PERSONA_LOCALE_REGION_RE = /[-_]([A-Z]{2})$/;
    // ORACLE-22 (zone aliases): a machine reports the name ITS tzdb uses, which is
    // not always the name these tables are keyed by - this host answers
    // `Asia/Saigon` where the table says `Asia/Ho_Chi_Minh`, and `US/Eastern`
    // where it says `America/New_York`. A raw-string lookup found no country for
    // those hosts and silently skipped the country filter, which is how a Saigon
    // address kept answering Asia/Phnom_Penh. `personaZoneKey` maps either
    // spelling onto the table entry; the alias index is built only on a miss.
    let personaAliasIndex: Record<string, string> | null = null;
    function personaCanonicalName(zone) {
      try {
        return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
      } catch (_) {
        return null;
      }
    }
    function personaZoneKey(zone) {
      if (!zone) return null;
      if (PERSONA_ZONE_LOCALES[zone]) return zone;
      const canonical = personaCanonicalName(zone);
      if (canonical && PERSONA_ZONE_LOCALES[canonical]) return canonical;
      if (!personaAliasIndex) {
        personaAliasIndex = {};
        for (let i = 0; i < PERSONA_ALL_ZONES.length; i++) {
          const written = PERSONA_ALL_ZONES[i];
          if (!personaAliasIndex[written]) personaAliasIndex[written] = written;
          const canon = personaCanonicalName(written);
          if (canon && !personaAliasIndex[canon]) personaAliasIndex[canon] = written;
        }
      }
      if (canonical && personaAliasIndex[canonical]) return personaAliasIndex[canonical];
      return personaAliasIndex[zone] || canonical || zone;
    }
    function personaZoneCountry(zone) {
      const locales = PERSONA_ZONE_LOCALES[personaZoneKey(zone)];
      if (!locales) return null;
      for (let i = 0; i < locales.length; i++) {
        const match = PERSONA_LOCALE_REGION_RE.exec(locales[i]);
        if (match) return match[1];
      }
      return null;
    }
    // The name to REPORT for a zone: the one the engine resolves it to, so the
    // answer is always a name a browser itself could produce.
    function personaZoneReportName(zone) {
      return personaCanonicalName(zone) || zone;
    }
    // Fixed instants, not "now": a zone's offsets on these two dates describe
    // its DST rules, which never change, instead of what its offset happens to
    // be today. ORACLE-22 is exactly this distinction.
    const PERSONA_SAMPLE_A = Date.UTC(2024, 0, 15, 12, 0, 0);
    const PERSONA_SAMPLE_B = Date.UTC(2024, 6, 15, 12, 0, 0);

    function personaZoneOffset (zone, ms) {
      try {
        const dtf = new Intl.DateTimeFormat('en-US', {
          timeZone: zone,
          hour12: false,
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit'
        });
        const instant = new Date(ms);
        const parts = dtf.formatToParts(instant);
        const f: Record<string, string> = {};
        for (let i = 0; i < parts.length; i++) {
          if (parts[i].type !== 'literal') f[parts[i].type] = parts[i].value;
        }
        return Math.round((Date.UTC(+f.year, +f.month - 1, +f.day, +f.hour, +f.minute, +f.second) - ms) / 60000);
      } catch (_) {
        return null;
      }
    }

    // GAP-88: this block used to MEASURE every zone - two `Intl.DateTimeFormat`
    // constructions per zone, 159 formatters and 4.8 ms of page main thread on
    // every document, in every realm. A zone's offsets on the two fixed instants
    // below are a property of the tz database, i.e. of this source file, so the
    // table is committed here instead - byte-identical to the `ZONE_SIGNATURES`
    // in core/persona.js (this file cannot import it, and persona.ts compares
    // the two records through the real handshake, so a one-sided edit fails
    // there). `personaZoneOffset` stays for the HOST's own two offsets, which
    // genuinely have to be measured.
    const PERSONA_ZONE_SIGNATURES = {
      'Africa/Abidjan': [0, 0],
      'Africa/Accra': [0, 0],
      'Africa/Algiers': [60, 60],
      'Africa/Cairo': [120, 180],
      'Africa/Johannesburg': [120, 120],
      'Africa/Lagos': [60, 60],
      'Africa/Maputo': [120, 120],
      'Africa/Nairobi': [180, 180],
      'Africa/Tunis': [60, 60],
      'America/Adak': [-600, -540],
      'America/Anchorage': [-540, -480],
      'America/Argentina/Buenos_Aires': [-180, -180],
      'America/Asuncion': [-180, -240],
      'America/Bahia': [-180, -180],
      'America/Bogota': [-300, -300],
      'America/Caracas': [-240, -240],
      'America/Chicago': [-360, -300],
      'America/Coyhaique': [-180, -240],
      'America/Denver': [-420, -360],
      'America/Edmonton': [-420, -360],
      'America/Fortaleza': [-180, -180],
      'America/Glace_Bay': [-240, -180],
      'America/Godthab': [-120, -60],
      'America/Halifax': [-240, -180],
      'America/Hermosillo': [-420, -420],
      'America/Juneau': [-540, -480],
      'America/La_Paz': [-240, -240],
      'America/Lima': [-300, -300],
      'America/Los_Angeles': [-480, -420],
      'America/Manaus': [-240, -240],
      'America/Mazatlan': [-420, -420],
      'America/Mexico_City': [-360, -360],
      'America/Miquelon': [-180, -120],
      'America/Moncton': [-240, -180],
      'America/Monterrey': [-360, -360],
      'America/New_York': [-300, -240],
      'America/Nome': [-540, -480],
      'America/Noronha': [-120, -120],
      'America/Phoenix': [-420, -420],
      'America/Santiago': [-180, -240],
      'America/Sao_Paulo': [-180, -180],
      'America/Scoresbysund': [-60, -60],
      'America/Sitka': [-540, -480],
      'America/St_Johns': [-210, -150],
      'America/Thule': [-240, -180],
      'America/Tijuana': [-480, -420],
      'America/Toronto': [-300, -240],
      'America/Vancouver': [-480, -420],
      'America/Whitehorse': [-420, -420],
      'America/Winnipeg': [-360, -300],
      'Antarctica/McMurdo': [780, 720],
      'Antarctica/Troll': [0, 120],
      'Asia/Almaty': [360, 300],
      'Asia/Anadyr': [720, 720],
      'Asia/Baku': [240, 240],
      'Asia/Bangkok': [420, 420],
      'Asia/Bishkek': [360, 360],
      'Asia/Colombo': [330, 330],
      'Asia/Dhaka': [360, 360],
      'Asia/Dubai': [240, 240],
      'Asia/Ho_Chi_Minh': [420, 420],
      'Asia/Hong_Kong': [480, 480],
      'Asia/Jakarta': [420, 420],
      'Asia/Kabul': [270, 270],
      'Asia/Karachi': [300, 300],
      'Asia/Katmandu': [345, 345],
      'Asia/Kolkata': [330, 330],
      'Asia/Magadan': [660, 660],
      'Asia/Manila': [480, 480],
      'Asia/Phnom_Penh': [420, 420],
      'Asia/Qostanay': [360, 300],
      'Asia/Rangoon': [390, 390],
      'Asia/Riyadh': [180, 180],
      'Asia/Sakhalin': [660, 660],
      'Asia/Seoul': [540, 540],
      'Asia/Shanghai': [480, 480],
      'Asia/Singapore': [480, 480],
      'Asia/Srednekolymsk': [660, 660],
      'Asia/Taipei': [480, 480],
      'Asia/Tashkent': [300, 300],
      'Asia/Tehran': [210, 210],
      'Asia/Tokyo': [540, 540],
      'Asia/Vientiane': [420, 420],
      'Asia/Vladivostok': [600, 600],
      'Atlantic/Azores': [-60, 0],
      'Atlantic/Bermuda': [-240, -180],
      'Atlantic/Canary': [0, 60],
      'Atlantic/Cape_Verde': [-60, -60],
      'Atlantic/South_Georgia': [-120, -120],
      'Australia/Adelaide': [630, 570],
      'Australia/Brisbane': [600, 600],
      'Australia/Broken_Hill': [630, 570],
      'Australia/Darwin': [570, 570],
      'Australia/Eucla': [525, 525],
      'Australia/Lord_Howe': [660, 630],
      'Australia/Melbourne': [660, 600],
      'Australia/Perth': [480, 480],
      'Australia/Sydney': [660, 600],
      'Europe/Amsterdam': [60, 120],
      'Europe/Athens': [120, 180],
      'Europe/Berlin': [60, 120],
      'Europe/Brussels': [60, 120],
      'Europe/Bucharest': [120, 180],
      'Europe/Helsinki': [120, 180],
      'Europe/Istanbul': [180, 180],
      'Europe/Lisbon': [0, 60],
      'Europe/London': [0, 60],
      'Europe/Madrid': [60, 120],
      'Europe/Moscow': [180, 180],
      'Europe/Paris': [60, 120],
      'Europe/Rome': [60, 120],
      'Europe/Vienna': [60, 120],
      'Europe/Warsaw': [60, 120],
      'Indian/Cocos': [390, 390],
      'Pacific/Apia': [780, 780],
      'Pacific/Auckland': [780, 720],
      'Pacific/Bougainville': [660, 660],
      'Pacific/Chatham': [825, 765],
      'Pacific/Easter': [-300, -360],
      'Pacific/Efate': [660, 660],
      'Pacific/Enderbury': [780, 780],
      'Pacific/Fakaofo': [780, 780],
      'Pacific/Fiji': [720, 720],
      'Pacific/Funafuti': [720, 720],
      'Pacific/Gambier': [-540, -540],
      'Pacific/Guadalcanal': [660, 660],
      'Pacific/Honolulu': [-600, -600],
      'Pacific/Kiritimati': [840, 840],
      'Pacific/Kosrae': [660, 660],
      'Pacific/Kwajalein': [720, 720],
      'Pacific/Majuro': [720, 720],
      'Pacific/Marquesas': [-570, -570],
      'Pacific/Midway': [-660, -660],
      'Pacific/Nauru': [720, 720],
      'Pacific/Niue': [-660, -660],
      'Pacific/Norfolk': [720, 660],
      'Pacific/Noumea': [660, 660],
      'Pacific/Pago_Pago': [-660, -660],
      'Pacific/Pitcairn': [-480, -480],
      'Pacific/Ponape': [660, 660],
      'Pacific/Rarotonga': [-600, -600],
      'Pacific/Tahiti': [-600, -600],
      'Pacific/Tarawa': [720, 720],
      'Pacific/Tongatapu': [780, 780],
      'Pacific/Wake': [720, 720],
      'Pacific/Wallis': [720, 720]
    };

    const personaZoneSignatures = (function () {
      const table = {};
      for (let i = 0; i < PERSONA_ALL_ZONES.length; i++) {
        const zone = PERSONA_ALL_ZONES[i];
        const committed = PERSONA_ZONE_SIGNATURES[zone];
        // A zone that reached the locale table without the signature table
        // being regenerated is MEASURED rather than dropped: correctness first,
        // and scripts/tests/determinism.ts fails on the missing entry so it
        // cannot stay that way.
        table[zone] = committed
          ? { a: committed[0], b: committed[1] }
          : { a: personaZoneOffset(zone, PERSONA_SAMPLE_A), b: personaZoneOffset(zone, PERSONA_SAMPLE_B) };
      }
      return table;
    })();

    // Host hints. `realNavBase` (closure-scoped, see GAP-26 above) carries the
    // values captured before the first patch so a retried install inside this
    // same copy cannot derive a persona from an already-spoofed navigator.
    function readPersonaHost() {
      // Defensive reads: this runs at the very top of the handshake, before any
      // patch, and a page-shaped realm may still be missing a surface (an opaque
      // iframe exposes no `screen`). A missing field falls back to the same
      // defaults the persona module uses, so both worlds derive one record
      // instead of one of them throwing.
      const nav: any = typeof navigator !== 'undefined' && navigator ? navigator : {};
      // Off `window` rather than as a bare identifier: a sandbox without a
      // `screen` global must read as "no hints", not throw a ReferenceError.
      const screenObj: any = (window && window.screen) ? window.screen : {};
      const cores = (realNavBase && realNavBase.cores) || nav.hardwareConcurrency || 4;
      if (!realNavBase) realNavBase = { cores: cores, memory: nav.deviceMemory || 8 };
      let zone: string | null = null;
      try { zone = new Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (_) { zone = null; }
      return {
        cores: Math.max(1, Math.round(Number(cores) || 4)),
        dpr: Number(window.devicePixelRatio) || 1,
        screenW: Math.max(1, Math.round(Number(screenObj.width) || 1920)),
        screenH: Math.max(1, Math.round(Number(screenObj.height) || 1080)),
        zone: zone,
        offsetA: zone ? personaZoneOffset(zone, PERSONA_SAMPLE_A) : null,
        offsetB: zone ? personaZoneOffset(zone, PERSONA_SAMPLE_B) : null
      };
    }

    // P-3: this used to be a bare weighted pick while core/persona.js
    // (sampleResolution, Round 6 IMP-13) walked forward from the pick to the
    // first family that COVERS the host's real screen. The two copies then
    // disagreed on 70-96% of (seed, host) pairs, and the disagreement is not
    // hypothetical: the pick could be smaller than the real screen, which
    // leaves a maximised window reading `innerWidth > screen.width` - a state
    // no real machine is in. The two files are required to agree (see the
    // header of core/persona.js), so the walk is now identical here.
    //
    // A caller with no host at all keeps the old behaviour of returning the
    // weighted pick, which is what the module does too.
    function personaResolution(seedU, host) {
      const r = hashString(seedU + ':screen:resolution') / 4294967296;
      let start = -1;
      let cumulative = 0;
      for (let i = 0; i < PERSONA_SCREENS.length; i++) {
        cumulative += PERSONA_SCREENS[i].weight;
        if (r < cumulative) { start = i; break; }
      }
      if (start === -1) start = 0;
      const realW = Number(host && host.screenW) || 0;
      const realH = Number(host && host.screenH) || 0;
      if (realW <= 0 || realH <= 0) {
        return { w: PERSONA_SCREENS[start].w, h: PERSONA_SCREENS[start].h };
      }
      for (let step = 0; step < PERSONA_SCREENS.length; step++) {
        const family = PERSONA_SCREENS[(start + step) % PERSONA_SCREENS.length];
        if (family.w >= realW && family.h >= realH) return { w: family.w, h: family.h };
      }
      return { w: realW, h: realH };
    }

    // IP-34 (narrowed): this is the MAIN-world COPY of the persona record
    // derivation whose other copy is `freezeRecord()` in core/persona.js. The
    // full "carry the one frozen record into MAIN" refactor is deliberately NOT
    // done here - the MAIN world cannot load a core module (the manifest injects
    // this file alone), so the record has to be re-derived in this realm. What
    // keeps the two honest is `scripts/tests/persona.ts`, which derives both
    // and compares field by field: a change on either side that the other does
    // not mirror fails that suite. Any new field added to the record (see
    // IP-23 `maxTouchPoints`) must be added to BOTH copies.
    function createPersona(seedValue, pin) {
      const host = readPersonaHost();
      const seedU = (seedValue >>> 0) || 0;
      const pick = (key, list) => list[hashString(seedU + ':' + key) % list.length];

      const allOs = ['windows', 'mac', 'linux', 'android'];
      const os = allOs.indexOf(pin) !== -1
        ? pin
        : PERSONA_OS[hashString(seedU + ':persona') % PERSONA_OS.length];
      const profile = PERSONA_OS_PROFILES[os];

      // ORACLE-01: `deviceMemory` is exactly one of 0.25/0.5/1/2/4/8 and Chrome
      // caps at 8, so the `max(4, real + hash % 5 - 2)` fuzz that produced
      // 14-18 was a one-line "this is modified" probe. The value is picked from
      // the family's legal set instead - from the SAME key as the ISOLATED
      // mirror, so both worlds report one number.
      const CORE_STEPS = [-2, -1, 0, 1, 2];
      const cores = Math.max(2, host.cores + CORE_STEPS[hashString(seedU + ':nav:cores') % CORE_STEPS.length]);
      const memory = pick('persona:memory', profile.memory);

      // The host is passed through so the pick covers the real screen exactly
      // like core/persona.js does - see personaResolution().
      const resolution = personaResolution(seedU, host);
      // Snapped to a quarter step: no OS display-scale setting produces 1.81,
      // and `(resolution: 1.81dppx)` would be a tell by itself.
      const widthScale = host.screenW > 0 ? resolution.w / host.screenW : 1;
      const dpr = Math.min(3, Math.max(1, Math.round(host.dpr * widthScale * 4) / 4));

      // ORACLE-02/ORACLE-22: the candidate pool is every zone whose DST
      // signature matches the host's on BOTH fixed instants - so the spoofed
      // zone can never contradict the real getTimezoneOffset() the page reads -
      // and the hash is keyed on the seed alone. The locale then comes from the
      // zone's own region, so the pair is one a real machine has.
      const eligible: string[] = [];
      if (typeof host.offsetA === 'number' && typeof host.offsetB === 'number') {
        for (let i = 0; i < PERSONA_ALL_ZONES.length; i++) {
          const sig = personaZoneSignatures[PERSONA_ALL_ZONES[i]];
          if (sig && sig.a === host.offsetA && sig.b === host.offsetB) eligible.push(PERSONA_ALL_ZONES[i]);
        }
      }
      // ORACLE-22 (IP plausibility): a matching DST signature keeps the OFFSET
      // honest but says nothing about the country the request came from - whole
      // continents share [+420,+420] - so prefer the host zone's own country and
      // fall back to the signature-only pool when the tables cannot name it.
      // This is the MAIN-world mirror of the same rule in core/persona.js; the
      // two are compared by scripts/tests/persona.ts, so they must not drift.
      let pool = eligible;
      const hostCountry = host.zone ? personaZoneCountry(host.zone) : null;
      if (hostCountry) {
        const sameCountry: string[] = [];
        for (let i = 0; i < eligible.length; i++) {
          if (personaZoneCountry(eligible[i]) === hostCountry) sameCountry.push(eligible[i]);
        }
        if (sameCountry.length > 0) pool = sameCountry;
      }
      let zone: any = null;
      let locale: any = null;
      let zones: string[] = [];
      if (pool.length > 0) {
        zone = pool[hashString(seedU + ':tz') % pool.length];
        // BUG-03: the locale is a FUNCTION of the zone, so the seed is NOT
        // consulted here - the rule core/persona.js already applies. This copy
        // used to draw with `hashString(seedU + ':tz:locale') % localeChoices
        // .length`, so a zone whose table names more than one locale (Toronto
        // is both en-CA and fr-CA, Bangkok both en-GB and th-TH - fourteen zones
        // in all) answered a different locale on each side of the two-world
        // boundary. The page's `Intl` then described a machine the ISOLATED
        // mirror did not, which is a contradiction a page reads in one line.
        // Sorted once and read at index 0, the answer is the same for every seed
        // and every host, and it does not depend on the order the tables above
        // happen to be written in. scripts/tests/persona.ts sweeps every
        // multi-locale zone and pins this copy against the module's.
        const localeChoices = PERSONA_ZONE_LOCALES[zone].slice().sort();
        locale = localeChoices[0];
        zones = PERSONA_LOCALE_ZONES[locale].slice().sort();
        // ORACLE-22 (canonical spelling): the MAIN-world mirror of the rule in
        // core/persona.js. The tables are keyed by tzdb names that the engine
        // never reports for some zones (`Asia/Ho_Chi_Minh` -> `Asia/Saigon`,
        // `Asia/Calcutta` -> `Asia/Kolkata`), and a name missing from
        // `Intl.supportedValuesOf('timeZone')` is a one-line oracle. Emit the
        // canonical spelling for the zone and its companion list.
        zone = personaZoneReportName(zone);
        zones = zones.map(personaZoneReportName);
      } else {
        // Coherence beats coverage: the real pair is the only one guaranteed to
        // agree, so an uncovered host keeps it rather than advertising a
        // combination no machine has.
        zone = host.zone || null;
        zones = host.zone ? [host.zone] : [];
      }

      return {
        os: os,
        mobile: profile.mobile === true,
        // IP-23: the same derived field `freezeRecord()` in core/persona.js
        // freezes. content/hooks_touch.js reads `maxTouchPoints` off its record;
        // this copy has to CARRY the field too, or the MAIN read at the
        // `navigator.maxTouchPoints` patch silently falls back to the formula
        // there and the two worlds are only accidentally equal.
        maxTouchPoints: profile.mobile === true ? (os === 'windows' ? 10 : 5) : 0,
        locale: locale,
        languages: locale ? [locale, String(locale).split('-')[0]] : null,
        zone: zone,
        zones: zones,
        screen: { w: resolution.w, h: resolution.h, dpr: dpr },
        cores: cores,
        memory: memory
      };
    }

    const persona = createPersona(seed, config.persona);
    // P2 7.4: an explicit profile pins the family; 'auto' (or an absent key)
    // keeps the seed-derived pick. Both branches yield one of PERSONA_OS, so
    // every downstream `.filter((p) => p.os === personaOs)` is non-empty. The
    // pick itself now lives in the persona record, so the UA, client-hint and
    // GPU surfaces read the family that the locale, the zone, the screen and the
    // touch capability were built around.
    const personaOs = PERSONA_OS.indexOf(persona.os) !== -1 ? persona.os : 'windows';

    // BUG-30: the GPU persona is picked HERE, from the same ':gpu' key and the
    // same filtered list the WebGL block uses, because the client hints have to
    // agree with the renderer. Apple-silicon Mac personas are arm; every other
    // shipped profile is x86_64. Hoisting the table is what makes that one pick.
    const GPU_PERSONAS_ALL = [
      // Windows — NVIDIA
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      // Windows — Intel
      { os: 'windows', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      // Windows — AMD
      { os: 'windows', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 580 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      // macOS — Apple silicon
      { os: 'mac', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M1, OpenGL 4.1)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M2, OpenGL 4.1)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M3, OpenGL 4.1)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M1 Pro, OpenGL 4.1)' },
      // macOS — Intel
      { os: 'mac', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel Iris Plus Graphics 655 OpenGL 4.1)' },
      // Linux — Mesa / OpenGL
      { os: 'linux', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (CML GT2), OpenGL 4.6 (Core Profile) Mesa 21.2.6)' },
      { os: 'linux', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics (DG1 GT1), OpenGL 4.6 (Core Profile) Mesa 22.3.0)' },
      { os: 'linux', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 580 (POLARIS10, DRM 3.40.0, LLVM 12.0.1), OpenGL 4.6 (Core Profile) Mesa 21.2.6)' },
      { os: 'linux', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (NAVI23, DRM 3.40.0, LLVM 15.0.0), OpenGL 4.6 (Core Profile) Mesa 22.3.0)' },
      { os: 'linux', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 OpenGL 4.6 (Core Profile) Mesa 21.2.6)' }
    ];
    const GPU_PERSONAS = GPU_PERSONAS_ALL.filter((p) => p.os === personaOs);
    const personaGpu = GPU_PERSONAS[
      hashString(seed + ':gpu') % GPU_PERSONAS.length];

    // BUG-04 (shared language persona): `navigator.language` and
    // `navigator.languages` were never patched in the MAIN world at all - the
    // only language override that existed lived in hooks_navigator.js, i.e. in
    // the ISOLATED world, where no page can observe it. A page therefore read
    // the host locale next to a spoofed platform, UA and client hint, and every
    // worker repeated the host locale too.
    //
    // ORACLE-02: the list no longer comes from its own ':nav:lang' draw. The
    // locale IS a field of the persona record, chosen from the region of the
    // zone record.zone was chosen from, so `navigator.language` and
    // `resolvedOptions().timeZone` can never describe two different countries -
    // the pair a fingerprinter reads first. A locale of `null` means the host's
    // DST rules matched no zone we could offer (see createPersona): the real
    // locale and the real zone are then the only coherent pair, so both are left
    // alone.
    const spoofedLanguages = persona.languages ? persona.languages.slice() : null;
    const spoofedLocale = spoofedLanguages ? spoofedLanguages[0] : null;
    // R3-06: the native `navigator.languages` is ONE frozen array, so
    // `languages === languages` is true, `Object.isFrozen` is true and
    // `languages.push('x')` throws. Handing out a fresh mutable copy per read -
    // here and in the worker shim - was three one-line tells. Freeze the list
    // once and return that same instance from both the accessor and the persona
    // the worker receives.
    const frozenLanguages = spoofedLanguages ? Object.freeze(spoofedLanguages.slice()) : null;
    // IMP-04: `resolvedOptions()` reports locale, calendar and numberingSystem
    // as one coherent triple. Every locale in the persona table is a Gregorian
    // Latin-digit locale, so those two values are correct for all of them -
    // hard-coding them stops a page from seeing `locale: 'ja-JP'` beside a
    // Japanese-numbered calendar that no Japanese Chrome reports by default.
    const spoofedNumberingSystem = 'latn';
    const spoofedCalendar = 'gregory';
    // The locale family must never contradict the navigator surface, so it
    // follows the SAME gates as the accessors it has to agree with: with
    // `enableUserAgentProtection` off, navigator.language is real and Intl must
    // stay real too instead of answering a locale the page cannot see anywhere
    // else.
    //
    // ORACLE-04: `navigator.shuffleLanguages` is the Options-page toggle for
    // exactly this behaviour. It used to gate ONLY the navigator installs, so
    // switching it off left `Intl.DateTimeFormat().resolvedOptions().locale`
    // answering a table locale while `navigator.language` answered the real one
    // - one read, two machines. One predicate now decides both surfaces, so the
    // two can never disagree about whether the language is spoofed.
    //
    // IMP-30: the zone and the locale are ONE surface, so one predicate now
    // decides both. The locale used to require `enableUserAgentProtection`
    // (false by default) while the zone needed only `enableTimezoneProtection`
    // (true by default), so a default install answered a persona `timeZone`
    // beside the REAL `navigator.language` and the real `Intl` locale - two
    // machines in one read, and exactly the contradiction README's Timezone row
    // promises cannot happen. The locale bundle now follows the zone: with the
    // zone off, the real zone and the real locale are the only pair guaranteed
    // to agree, so nothing language-shaped is spoofed at all.
    const zoneSpoofEnabled = config.enableTimezoneProtection !== false &&
      !!persona.zone && !!persona.locale;
    const languageSpoofEnabled = zoneSpoofEnabled &&
      config.navigator?.shuffleLanguages !== false &&
      !!spoofedLocale;
    // One zone value shared by the Date labels and the unified Intl block.
    const spoofedZone = zoneSpoofEnabled ? persona.zone : null;

    // ORACLE-03: every Intl constructor that reports a locale through
    // `resolvedOptions()`. Declared here because two passes read it - the patch
    // itself and the toString registration at the bottom of the file - so a
    // constructor added to this one table can never be patched without also
    // being registered as native.
    const INTL_LOCALE_CONSTRUCTORS = [
      'DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules',
      'RelativeTimeFormat', 'Segmenter', 'ListFormat', 'DisplayNames'
    ];

    // IMP-05 (matchMedia families): the CSS profile table far below needs the
    // spoofed devicePixelRatio to decide color-gamut/dynamic-range, but that
    // value is computed inside the screen block. Publish it here so the profile
    // table reads the value the page actually sees instead of re-deriving (and
    // possibly disagreeing with) it.
    let ssSpoofedPixelRatio: number | null = null;
    // ORACLE-05: the same rule for the panel ITSELF. `device-width`,
    // `device-height`, `device-aspect-ratio` and `resolution` used to fall
    // through to the style engine and answer the real panel, which is the
    // loudest possible contradiction of a spoofed screen. They are computed from
    // this pair instead, so every media feature in the table agrees with the
    // screen and pixel ratio the page reads through JS.
    let ssSpoofedScreen: { width: number; height: number } | null = null;

    // P1 5.3 (own-property leak): real Chrome keeps every navigator field as an
    // accessor on Navigator.prototype; the instance's own property list is
    // EMPTY. Defining shadows on `navigator` itself put hardwareConcurrency,
    // deviceMemory, plugins, mimeTypes, maxTouchPoints, userAgent, appVersion,
    // platform, userAgentData and webdriver into
    // Object.getOwnPropertyNames(navigator) - a one-line detector that also
    // disagreed with the ISOLATED world. Every field below is now defined on
    // this prototype, exactly like hooks_screen.js does for Screen.
    const navProto = Object.getPrototypeOf(navigator) || navigator;

    // BUG-10 / BUG-30: architecture and bitness follow the chosen GPU persona,
    // not a hard-coded x86 guess and never the host. An Apple-silicon Mac GPU
    // persona is arm; every other shipped desktop profile is x86_64. `wow64`
    // is false and `model` is the empty string, which is what desktop Chrome
    // answers (the old code deleted the key instead).
    function personaHighEntropyHints () {
      const gpuVendor = personaGpu ? String(personaGpu.vendor || '') : '';
      const arm = gpuVendor.indexOf('Apple') !== -1;
      return {
        architecture: arm ? 'arm' : 'x86',
        bitness: '64',
        wow64: false,
        model: ''
      };
    }

    // P1 (determinism): the streaming `prng`/`gaussianNoise`/`noise` trio used
    // to live here. Every call site has since moved to hashString(seed + …),
    // which is stable across reads and identical in both worlds, so the trio
    // was dead weight that only invited a future call site to reintroduce a
    // drifting value. `config.useGaussianNoise` is still accepted and clamped
    // by sanitizeConfig; it now only documents the intended distribution.

    // IMP-06: the first surface block. Everything above this line is preamble,
    // and only a preamble failure may be retried.
    surfacesStarted = true;

    // ========================================================================
    // CANVAS HOOKS
    // ========================================================================
    // FEAT-1: check new enableCanvasProtection first, fall back to legacy flag.
    if (config.enableCanvasProtection) {
      try {
        // Must match core/config.js (canvasNoiseStrength: 2) and the ISOLATED
        // hooks so both worlds apply the same magnitude.
        const noiseStrength = config.canvasNoiseStrength ?? 2;
        const canvasSeed = String(seed);
        // Deterministic per-pixel noise keyed on (seed, absolute byte offset):
        // two reads of the same canvas return identical pixels and a reload
        // reproduces them, so the noise is not a drifting stream.
        //
        // GAP-87: this used to be `fnvUpdate(prefixState, index)` per byte, and
        // that per-byte `String(index)` allocation plus its digit loop cost more
        // than everything else in the hook put together - measured on a
        // 1000x1000 canvas, getImageData 2.56 ms -> 98.7 ms and toDataURL
        // 4.3 ms -> 117 ms, i.e. a 40x slowdown on a surface every canvas
        // fingerprinter exercises. Three changes, none of which changes the
        // distribution or the determinism:
        //   1. one 256-entry table is derived from the same `<seed>:` FNV prefix
        //      once per install (256 folds total, not one per pixel byte);
        //   2. the absolute offset picks a slot through a fixed integer mix
        //      (three imuls, no allocation, no string), so the selection is
        //      still a pure function of (seed, offset);
        //   3. the values are uniform on [-s/2, s/2) exactly like before, just
        //      drawn from 256 pre-computed points instead of one per byte.
        const canvasPrefixState = fnvUpdate(FNV_OFFSET, canvasSeed + ':');
        const CANVAS_NOISE_TABLE = new Float64Array(256);
        for (let i = 0; i < 256; i++) {
          CANVAS_NOISE_TABLE[i] =
            ((fnvUpdate(canvasPrefixState, i) / 4294967296) - 0.5) * noiseStrength;
        }
        function canvasPixelNoise(index) {
          return CANVAS_NOISE_TABLE[lowbias32(index) & 0xff];
        }
        // B2: key the noise on the ABSOLUTE byte offset inside the canvas, not
        // on the index inside the returned window. Index-keyed noise gave the
        // same physical pixel different values depending on the crop it was
        // read through, so `getImageData(0,0,W,H)` and `getImageData(10,10,W,H)`
        // disagreed about the same pixel and an exported PNG disagreed with a
        // cropped read of the very same canvas - a two-line oracle, because a
        // real canvas returns identical pixels however they are read.
        //
        // A full-canvas read (x = y = 0, w = canvas.width) keeps its old values:
        // the absolute offset equals the array index there, so existing
        // identities do not shift. Both canvas paths (HTMLCanvasElement and
        // OffscreenCanvas) resolve their own width first and pass it in, because
        // the receiver that answers `canvas.width` differs between the two.
        function noiseAbsolutePixels(data, x, y, w, canvasWidth) {
          const rowBytes = w * 4;
          const rowStride = canvasWidth * 4;
          let rowStart = (y * canvasWidth + x) * 4;
          let col = 0;
          for (let index = 0; index < data.length; index += 4) {
            const abs = rowStart + col;
            data[index] += canvasPixelNoise(abs);
            data[index + 1] += canvasPixelNoise(abs + 1);
            data[index + 2] += canvasPixelNoise(abs + 2);
            col += 4;
            if (col >= rowBytes) { col = 0; rowStart += rowStride; }
          }
        }
        const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
        const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
        const origToBlob = HTMLCanvasElement.prototype.toBlob;

        // IP-30: the whole argument list travels, so the optional fifth
        // `options` argument (`{ colorSpace: 'display-p3' }`) reaches the native
        // call. The shim used to declare four parameters and forward four, which
        // answered a legal call in the default colour space instead.
        function noisedImageData(ctx, args) {
          const x = args[0];
          const y = args[1];
          const w = args[2];
          const imgData = origGetImageData.apply(ctx, args);
          const data = imgData.data;
          const canvasWidth = (ctx && ctx.canvas && ctx.canvas.width) || w;
          noiseAbsolutePixels(data, x, y, w, canvasWidth);
          return imgData;
        }

        CanvasRenderingContext2D.prototype.getImageData = function(_x, _y, _w, _h) {
          bumpStat('canvasReads');
          // IP-30: `arguments`, not the four declared parameters - the declared
          // arity stays the native 4 while the fifth argument is forwarded. The
          // parameters are `_`-prefixed because the body reads them out of
          // `arguments` (the neighbouring toBlob/convertToBlob shims do the
          // same), and the standard `argsIgnorePattern: '^_'` keeps the gate
          // quiet about a name the arity requires but the body never reads.
          return noisedImageData(this, arguments);
        };

        // Export helper: one noised COPY of a context's pixels, never the pixels
        // themselves. Writing noise into the backing store permanently mutated the
        // canvas, so a second toDataURL()/toBlob() stacked noise on top of the
        // already-noised pixels and the canvas the page saw drifted from the one
        // it drew. `original` is what the caller compares against; the export path
        // below only ever consumes `noised`.
        //
        // `read` is the raw-pixel getter for the surface being exported: the
        // 2d-canvas one above, or the offscreen one when the exporter is
        // OffscreenCanvas.convertToBlob (GAP-29). A context of one kind rejects
        // the other kind's getImageData with "Illegal invocation", so the reader
        // travels with the call instead of being assumed.
        function noisedCopyOf(ctx, width, height, read) {
          const readPixels = typeof read === 'function' ? read : origGetImageData;
          const original = readPixels.call(ctx, 0, 0, width, height);
          const copy = ctx.createImageData(original.width, original.height);
          copy.data.set(original.data);
          for (let index = 0; index < copy.data.length; index += 4) {
            copy.data[index] += canvasPixelNoise(index);
            copy.data[index + 1] += canvasPixelNoise(index + 1);
            copy.data[index + 2] += canvasPixelNoise(index + 2);
          }
          return { original: original, noised: copy };
        }

        // GAP-72: a WebGL canvas has NO 2d context, so the export found
        // `ctx === null` and encoded the real GPU pixels - the surface this whole
        // hook exists for, reachable in three lines
        // (`const gl = c.getContext('webgl'); …draw…; c.toDataURL()`), and the
        // getImageData hook never sees it because WebGL has no getImageData.
        //
        // PROP-03/04: every export hands its bytes over from a SCRATCH surface,
        // never from the page's canvas. That is what makes `toBlob()` - the one
        // export the 2d path could not cover without mutating the page - work for
        // a WebGL canvas too, and it is what lets all three exporters share one
        // code path: copy the pixels in, noise the copy, encode the copy. Nothing
        // is written back, so there is no restore window, no `pendingRestore`
        // entry, and two overlapping exports cannot compound their noise.
        //
        // `makeScratch` builds a surface of the SAME kind as the source (an
        // HTMLCanvasElement for toBlob/toDataURL, an OffscreenCanvas for
        // convertToBlob), because the encoder called afterwards lives on that kind
        // and the scratch has to be the object the bytes are read from. `read` is
        // the RAW pixel getter of the context the scratch holds - the 2d one for
        // the page canvas, the offscreen one for convertToBlob (GAP-29); a context
        // of one kind rejects the other kind's getImageData with "Illegal
        // invocation", so the reader travels with the call instead of being
        // assumed. Reading through the raw getter also keeps the noise at one dose
        // per export: the patched getImageData would add its own.
        function htmlScratchFor(width, height) {
          if (typeof document === 'undefined' || !document ||
              typeof document.createElement !== 'function') return null;
          const scratch = document.createElement('canvas');
          scratch.width = width;
          scratch.height = height;
          return scratch;
        }
        function offscreenScratchFor(width, height) {
          if (!window.OffscreenCanvas) return null;
          return new window.OffscreenCanvas(width, height);
        }
        function noisedScratch(source, makeScratch, read) {
          const width = source.width;
          const height = source.height;
          const scratch = makeScratch(width, height);
          if (!scratch) return null;
          // The scratch is created per call and never stored on the page's
          // element, so nothing is left behind on an object the page can walk.
          let ctx: any = null;
          try { ctx = scratch.getContext('2d'); } catch (_) { ctx = null; }
          if (!ctx || typeof ctx.putImageData !== 'function') return null;
          // BUG-20: NEVER probe the source with getContext('2d'). A canvas that
          // has not chosen a context yet would be permanently locked to 2d, so
          // `toDataURL()` followed by `getContext('webgl')` returned null where
          // a clean realm hands back a WebGL context. drawImage reads a 2d
          // canvas, a WebGL drawing buffer and an OffscreenCanvas alike without
          // touching the source's context mode: the scratch composites first
          // and is noised second.
          if (typeof ctx.drawImage !== 'function') return null;
          ctx.drawImage(source, 0, 0);
          const snapshot = noisedCopyOf(ctx, width, height, read);
          ctx.putImageData(snapshot.noised, 0, 0);
          return scratch;
        }

        HTMLCanvasElement.prototype.toDataURL = function() {
          // GAP-84: an export IS a canvas read, and it used to be the one read
          // that did not move the counter - a page could fingerprint by
          // toDataURL() alone and the popup still reported zero canvas reads
          // while getImageData() on the same canvas counted. Report it over the
          // same SS_STAT bridge, before the export can throw.
          bumpStat('canvasReads');
          let target = this;
          try {
            // Plain getContext inside the helper: willReadFrequently silently
            // switches an existing canvas to software rendering and warns when a
            // 2d context already exists with other attributes.
            const scratch = noisedScratch(this, htmlScratchFor, origGetImageData);
            if (scratch) target = scratch;
          } catch (_) { /* the native encode of the page's own canvas */ }
          return origToDataURL.apply(target, arguments);
        };

        // GAP-48: the IDL declares `toBlob(callback, optional type, optional
        // quality)`, so a real Chrome reports `length === 1`. The shim declared
        // no parameter and reported 0, which is a one-expression arity tell next
        // to the native args[1]/args[2] forwarding restored below.
        HTMLCanvasElement.prototype.toBlob = function (_callback) {
          // IP-26: toBlob is a canvas READ like toDataURL (line above) and
          // getImageData, and it was the one exporter that counted nothing - so
          // a page that fingerprinted purely through blobs left every counter at
          // zero and the popup reported a canvas surface nobody had touched.
          bumpStat('canvasReads');
          let target = this;
          try {
            const scratch = noisedScratch(this, htmlScratchFor, origGetImageData);
            if (scratch) target = scratch;
          } catch (_) { /* the native encode of the page's own canvas */ }
          // GAP-30: forward every argument, not the first two. The old call
          // passed `args[1]` and dropped `args[2]` (quality), so every
          // JPEG/WebP a page wrote was silently re-encoded at Chrome's default
          // 0.92 - a legal call answered differently depending on whether this
          // extension is loaded, and a size oracle beside it.
          //
          // PROP-04: the callback is the page's own, unwrapped. It used to be
          // wrapped so the live canvas could be restored from it, which is what
          // tied the page's pixels to the timing of an alias the page cannot see
          // fire: a draw between the call and the callback was overwritten, and a
          // callback that never ran left the canvas noised for good.
          return origToBlob.apply(target, arguments);
        };

        // P2: OffscreenCanvas is a modern canvas-fingerprint path that the
        // HTMLCanvasElement hooks above never see. getImageData is the read
        // surface; the export methods consume the backing store, so only the
        // returned pixels are noised here (no restore dance needed).
        // FEAT-5: createImageBitmap is an async factory that copies canvas
        // pixels into a new ImageBitmap without going through getImageData, so
        // it bypasses the per-context pixel hook. Hoist the original method so
        // both patches can read raw pixels and apply pixelNoise once.
        let origOffscreenGetImageData: Function | null = null;
        const offscreenProto = window.OffscreenCanvasRenderingContext2D &&
          window.OffscreenCanvasRenderingContext2D.prototype;
        if (offscreenProto && offscreenProto.getImageData) {
          origOffscreenGetImageData = offscreenProto.getImageData;
          offscreenProto.getImageData = function (x, y, w, _h) {
            bumpStat('canvasReads');
            // IP-30: the fifth `options` argument is forwarded. The shim declared
            // four parameters and called the native with four, so
            // `getImageData(..., { colorSpace: 'display-p3' })` was silently
            // answered in the default colour space - a legal call that behaved
            // differently with the extension loaded.
            const imgData = origOffscreenGetImageData!.apply(this, arguments);
            const data = imgData.data;
            // B2: same absolute-offset keying as the HTML canvas path above.
            const canvasWidth = (this && this.canvas && this.canvas.width) || w;
            noiseAbsolutePixels(data, x, y, w, canvasWidth);
            return imgData;
          };
        }

        // GAP-29: convertToBlob() is an OffscreenCanvas's only encoder and it
        // reads the backing store directly, so `fillText` + `convertToBlob()`
        // returned pristine PNG bytes - a complete glyph-rasterisation
        // fingerprint with no hooked API anywhere in the path, because the
        // getImageData patch above only ever sees a read the page chooses to
        // make.
        //
        // PROP-04: this used to reuse the snapshot -> noised copy -> restore dance
        // the HTMLCanvasElement exporters had, and that dance was the bug. The
        // encoder runs off the live store and resolves a promise later, so the
        // page's canvas stayed noised for the whole await: a draw made in that
        // window was thrown away by the restore, two overlapping exports read an
        // already-noised store and applied a second dose, and an encoding that
        // never settled (or a caller that never awaited) left the canvas poisoned
        // for the life of the document. The noise now lands on a scratch
        // OffscreenCanvas that is encoded in place, so the page's own store is
        // never written, nothing has to be restored, and the promise the caller
        // gets is the encoder's own.
        const offscreenCanvasProto = window.OffscreenCanvas && window.OffscreenCanvas.prototype;
        const origConvertToBlob = offscreenCanvasProto && offscreenCanvasProto.convertToBlob;
        if (typeof origConvertToBlob === 'function' && typeof origOffscreenGetImageData === 'function') {
          // GAP-48: `convertToBlob(optional options)` reports `length === 0` in
          // Chromium, so the shim declares no parameter and reads `arguments`,
          // and it forwards every argument, so the caller's own type/quality
          // reach the real encoder unchanged.
          offscreenCanvasProto.convertToBlob = function () {
            // IP-26: same omission as toBlob above - the OffscreenCanvas encoder
            // read the backing store and counted nothing.
            bumpStat('canvasReads');
            let target = this;
            try {
              const scratch = noisedScratch(this, offscreenScratchFor, origOffscreenGetImageData);
              if (scratch) target = scratch;
            } catch (_) { /* the native encode of the page's own canvas */ }
            return origConvertToBlob.apply(target, arguments);
          };
        }

        // FEAT-5: wrap createImageBitmap so any bitmap originating from a
        // canvas is perturbed at creation time, reading raw pixels via the
        // original offscreen getImageData and applying the same noise.
        //
        // B4: this branch used to be guarded on `globalThis.ssStealth`, which is
        // created by core/stealth.js and therefore only exists in the ISOLATED
        // world. In MAIN the guard was always falsy, so the whole patch - and the
        // FEAT-5 protection it advertises - was dead code: a page could read raw
        // canvas pixels through createImageBitmap(canvas). The MAIN world now
        // tracks its own patches instead of borrowing a global it cannot have.
        if (typeof createImageBitmap === 'function' && !mainWorldPatches.has(window.createImageBitmap)) {
          const origCreateImageBitmap = window.createImageBitmap;
          // Round 6 (I): the branch had no check on the *source*, so every
          // decode - createImageBitmap(someBlob), createImageBitmap(imgElement),
          // the normal path for image editors, games and filter pipelines - was
          // re-encoded through an OffscreenCanvas with every pixel shifted. Only
          // a canvas-originated bitmap carries fingerprintable pixels; anything
          // else is returned untouched (and its native promise is preserved).
          const isCanvasSource = function (source) {
            try {
              return (typeof HTMLCanvasElement === 'function' && source instanceof HTMLCanvasElement) ||
                (typeof OffscreenCanvas === 'function' && source instanceof OffscreenCanvas) ||
                (typeof window.ImageData === 'function' && source instanceof window.ImageData) ||
                (typeof window.ImageBitmap === 'function' && source instanceof window.ImageBitmap);
            } catch (_) {
              return false;
            }
          };
          window.createImageBitmap = function (source) {
            if (!isCanvasSource(source)) return origCreateImageBitmap.apply(this, arguments);
            bumpStat('canvasReads');
            // BUG-17: `this` and `arguments` are captured HERE, at the call the
            // page made. The fallback below runs in a `.then` callback, where
            // `arguments` is the resolved bitmap and `this` is undefined - so
            // calling `origCreateImageBitmap.apply(this, arguments)` from there
            // would decode the CLOSED bitmap instead of the page's source and
            // reject with InvalidStateError.
            const owner = this;
            const originalArgs = arguments;
            const sourceIsImageData = (function () {
              try {
                return typeof window.ImageData === 'function' && source instanceof window.ImageData;
              } catch (_) { return false; }
            })();
            return origCreateImageBitmap.apply(owner, originalArgs).then(function (bitmap) {
              if (bitmap && typeof bitmap.width === 'number' && typeof bitmap.height === 'number' && origOffscreenGetImageData) {
                const bw = bitmap.width;
                const bh = bitmap.height;
                try {
                  // BUG-20: draw the decoded bitmap into a fresh scratch 2d
                  // canvas, noise the copy there, and call the CANVAS's own
                  // transferToImageBitmap() - the old path called
                  // transferFromImageBitmap on a 2d context (not a method
                  // there) and transferToImageBitmap on the context rather than
                  // the canvas, so every call threw and the catch returned the
                  // raw native bitmap. Nothing consumes the original bitmap
                  // here, so a fallible step can never hand back a closed one.
                  const oc = new OffscreenCanvas(bw, bh);
                  const octx = oc.getContext('2d');
                  if (octx && typeof oc.transferToImageBitmap === 'function') {
                    if (sourceIsImageData && typeof octx.putImageData === 'function') {
                      octx.putImageData(source, 0, 0);
                    } else {
                      octx.drawImage(bitmap, 0, 0);
                    }
                    const id = origOffscreenGetImageData.call(octx, 0, 0, bw, bh);
                    const data = id.data;
                    for (let index = 0; index < data.length; index += 4) {
                      data[index] += canvasPixelNoise(index);
                      data[index + 1] += canvasPixelNoise(index + 1);
                      data[index + 2] += canvasPixelNoise(index + 2);
                    }
                    octx.putImageData(id, 0, 0);
                    return oc.transferToImageBitmap();
                  }
                } catch (_) {
                  // Offscreen creation may fail in some contexts; return a
                  // USABLE bitmap rather than the one the failed attempt may
                  // already have consumed. `origCreateImageBitmap` produces a
                  // fresh, drawable result for the same source; when even that
                  // is unavailable the untouched original is still the better
                  // answer (a consumed one would break the page outright).
                  try {
                    const fresh = origCreateImageBitmap.apply(owner, originalArgs);
                    if (fresh && typeof fresh.then === 'function') {
                      return fresh.then(function (replacement) {
                        return replacement || bitmap;
                      });
                    }
                    if (fresh) return fresh;
                  } catch (_) { /* fall through to the original */ }
                }
              }
              return bitmap;
            });
          };
          mainWorldPatches.add(window.createImageBitmap);
        }

        log('[shapeshift][page][canvas] Hooks installed');
      } catch (e) {
        failSurface('canvas', e);
      }
    }

    // ========================================================================
    // SCREEN HOOKS
    // ========================================================================
    if (config.enableScreenProtection) {
      try {
        // FEAT-02: the weighted resolution table and the panel-scale derivation
        // moved into the persona record (core/persona.js), so this world and the
        // ISOLATED mirror read ONE screen family for an identity instead of
        // sampling and rounding their own copies. `useRealDistribution: false`
        // still means "keep the host's panel and nudge it", which is
        // host-relative by definition and stays here.
        const realWidth = window.screen.width;
        const realHeight = window.screen.height;
        const useRealDistribution = !config.screen || config.screen.useRealDistribution !== false;
        const spoofed = useRealDistribution
          ? { width: persona.screen.w, height: persona.screen.h }
          : {
            width: Math.max(800, realWidth + Math.floor(((hashString(seed + ':screen:widthOffset') / 4294967296) - 0.5) * 100)),
            height: Math.max(600, realHeight + Math.floor(((hashString(seed + ':screen:heightOffset') / 4294967296) - 0.5) * 100))
          };

        // P1 2.10: the MAIN world is the only copy the page can read, so it must
        // not contradict itself. The persona derives devicePixelRatio by scaling
        // the real panel ratio by how far the spoofed width moved and snapping it
        // to a quarter step, so screen.width / dpr still implies a CSS screen
        // size close to the real one instead of clashing with window.innerWidth.
        // The nudge path below moves the width by a different amount, so it
        // recomputes the same way from the live ratio.
        const widthScale = realWidth > 0 ? spoofed.width / realWidth : 1;
        const spoofedPixelRatio = useRealDistribution
          ? persona.screen.dpr
          : Math.min(3, Math.max(1, Math.round((window.devicePixelRatio || 1) * widthScale * 4) / 4));
        // IMP-05: publish the values the page will read so the matchMedia profile
        // table answers color-gamut/dynamic-range and the device-width /
        // resolution families from the same numbers instead of probing the
        // (already spoofed) getters a second time.
        ssSpoofedPixelRatio = spoofedPixelRatio;
        ssSpoofedScreen = { width: spoofed.width, height: spoofed.height };

        const colorDepths = [24, 24, 24, 30, 32];
        // Round 6 (F): `hash % 5` and `floor(hash / 2^32 * 5)` (what
        // hooks_screen.js uses) are different functions over the same key, so
        // colorDepth disagreed between worlds almost always. Same formula now.
        const spoofedColorDepth = colorDepths[
          Math.floor((hashString(seed + ':screen:colorDepth') / 4294967296) * colorDepths.length)
            % colorDepths.length];

        // P1 2.10: availHeight is not height - 40 everywhere (macOS has no
        // taskbar; Windows taskbars are not 40 px). Measure the real gap between
        // the screen and its work area and scale that gap to the spoofed height.
        const realAvailHeight = Number(window.screen.availHeight);
        const realGap = Number.isFinite(realAvailHeight) && realAvailHeight > 0 && realAvailHeight <= realHeight
          ? realHeight - realAvailHeight
          : 0;
        const availOffset = realGap > 0
          ? Math.max(1, Math.round(realGap * (spoofed.height / (realHeight || spoofed.height))))
          : 0;

        log(`[shapeshift][page][screen] Real: ${realWidth}x${realHeight}, Spoofed: ${spoofed.width}x${spoofed.height}`);

        function defineGetter(obj, prop, getter, setter?: any) {
          try {
            // P1: a patched accessor keeps the flags of the native accessor it
            // replaces. GAP-58: this used to force `enumerable: false` with the
            // comment "exactly like the native Screen/Window getters" - which is
            // backwards: Screen.prototype's getters ARE enumerable
            // (Object.keys(screen).length is 11 on a clean Chromium). The
            // enumerable shadow it was afraid of is the honest answer; a
            // non-enumerable one is the tell, because it removes names from
            // Object.keys that a real browser reports.
            // P2 4.4: this world is the only copy the page can read, so it is
            // also the only place a screen read can be observed - report it
            // over the same SS_STAT bridge the canvas and WebGL hooks use.
            //
            // B8: a patched accessor with no setter makes `window.x = v` throw
            // in strict mode, where the native [Replaceable] property accepted
            // the assignment silently. Pass a no-op setter for those.
            const desc: PropertyDescriptor = {
              // The installed accessor is created through nativeShapedMember so it
              // carries no own `prototype`: `'prototype' in Object
              // .getOwnPropertyDescriptor(Screen.prototype,'width').get` is one
              // expression that separated this extension from a real browser.
              get: nativeShapedMember(prop, function () {
                bumpStat('screenReads');
                return getter.call(this);
              }, 'get'),
              enumerable: nativeEnumerable(obj, prop),
              configurable: true
            };
            if (typeof setter === 'function') desc.set = setter;
            Object.defineProperty(obj, prop, desc);
          } catch (e) {
            log(`[shapeshift][page][screen] Failed to define ${prop}:`, (e as any).message);
          }
        }

        // P2 5.3 (own-property leak): these getters used to be defined on the
        // `window.screen` INSTANCE, so `Object.getOwnPropertyNames(screen)`
        // returned ten names where a real Chrome returns none (every screen
        // field is an accessor on Screen.prototype). One line revealed the
        // extension even though the values themselves looked plausible. Define
        // on the prototype, exactly like the MAIN-world navigator hooks and
        // hooks_useragent.js do.
        const screenProto = Object.getPrototypeOf(window.screen) || window.screen;
        defineGetter(screenProto, 'width', () => spoofed.width);
        defineGetter(screenProto, 'height', () => spoofed.height);
        defineGetter(screenProto, 'availWidth', () => spoofed.width);
        defineGetter(screenProto, 'availHeight', () => spoofed.height - availOffset);
        defineGetter(screenProto, 'colorDepth', () => spoofedColorDepth);
        defineGetter(screenProto, 'pixelDepth', () => spoofedColorDepth);
        // devicePixelRatio IS an own accessor of the window object natively, so
        // it stays on `window` itself. GAP-48: the native setter is
        // `[Replaceable]`, so it declares one parameter and reports
        // `length === 1`; a zero-parameter no-op reported 0, which is a
        // one-expression arity tell beside the spoofed value it ignores.
        //
        // BUG-12: `[Replaceable]` is not "read-only". Natively
        // `window.devicePixelRatio = 3` REPLACES the accessor with an own
        // data property, and every later read answers 3. The no-op setter this
        // used to declare left `window.devicePixelRatio = 3` reading the spoof
        // again - false where a clean Chrome answers true - and it broke page
        // code that stubs the value deliberately. Take the spoofer off `window`
        // and install the same own-property replacement the spec's
        // `[Replaceable]` attribute performs.
        const replacedByPage = function (this: any, value: any) {
          try {
            Object.defineProperty(this, 'devicePixelRatio', {
              value: value, writable: true, enumerable: true, configurable: true
            });
          } catch (_) { /* an engine that refuses leaves the spoof in place */ }
        };
        defineGetter(window, 'devicePixelRatio', () => spoofedPixelRatio, replacedByPage);
        // P2: availLeft/availTop are separate high-entropy values that the
        // previous build left fully real (and disagreeing with a spoofed
        // availWidth). Derive them from the same seed so they stay consistent.
        // Real desktop screens report 0; a non-zero availLeft/availTop is a
        // multi-monitor tell, so pin both to 0 rather than inventing an offset
        // that would disagree with availWidth.
        defineGetter(screenProto, 'availLeft', () => 0);
        defineGetter(screenProto, 'availTop', () => 0);
        // (screen.orientation is re-asserted on its prototype below.)

        // P2 7.3: screen.orientation was hooked only in the ISOLATED world, so
        // the page read the untouched native object (owner/patch-state oracle).
        // It is re-asserted here on ScreenOrientation.prototype - not on the
        // instance - so Object.getOwnPropertyNames(screen.orientation) stays as
        // empty as it is natively, and the REAL values are preserved because
        // rewriting the angle breaks every orientation-driven app.
        const orientation = window.screen && window.screen.orientation;
        const OrientationCtor = window.ScreenOrientation;
        if (orientation && OrientationCtor && OrientationCtor.prototype) {
          neutralizeAccessors(OrientationCtor, SCREEN_ORIENTATION_FIELDS);
        }

        log('[shapeshift][page][screen] Hooks installed');
      } catch (e) {
        failSurface('screen', e);
      }
    }

    // ========================================================================
    // NAVIGATOR HOOKS
    // ========================================================================
    // Shared with the worker shim further down: a worker realm that advertises
    // a different core count or memory class than the page is a one-round-trip
    // oracle, so both must repeat the SAME derived values instead of drawing
    // from two independent hash streams (P1 world-split).
    let ssNavCores: number | null = null;
    let ssNavMemory = null;
    // BUG-04: the spoofed language list, published by the user-agent block below
    // for the same reason as the two values above - the worker shim has to
    // repeat the page's locale instead of the host's.
    let ssNavLanguages: readonly string[] | null = null;
    // PROP-01: the long zone label the Date hook substitutes, read by the worker
    // block below so both realms name the same zone. It used to be published as
    // `globalThis.ssDateZoneLabel` - a plain assignment in the MAIN world, so an
    // own ENUMERABLE property of the page's window. One
    // `Object.keys(window).filter(k => k.startsWith('ss'))` then answered
    // `['ssDateZoneLabel']` on every site, naming the extension outright, and
    // `window.ssDateZoneLabel` handed the page the persona's zone for free.
    // `cleanupGlobals()` in core/stealth.js could never reach it: that runs from
    // content_main.js in the ISOLATED world and sweeps the isolated global
    // object. It is closure state now, on the same footing as the values above.
    let ssDateZoneLabel = '';
    // IMP-05: the same labels keyed by UTC offset, so the worker realm answers
    // the label that matches the DATE it is asked about, not the one that matched
    // the install instant.
    let ssDateZoneLabels = {};
    // IMPROVEMENTS-M2: the two high-entropy client hints the page answers with
    // persona values (`platformVersion`, `fullVersionList`). They are closure
    // state for the same reason as the zone labels above: the worker shim needs
    // them when it builds `workerPersona`, and the only other way to get them
    // would be an async `getHighEntropyValues()` call per worker construction.
    let ssUadPlatformVersion = '';
    let ssUadFullVersionList: any[] | null = null;
    let ssUadFullVersion = '';
    if (config.enableNavigatorFuzz) {
      try {
        // FEAT-02/ORACLE-01: both values are read off the persona record, so
        // this world and hooks_navigator.js cannot derive two different
        // machines for one identity. The core count keeps its host-relative
        // step (a 16-core claim from a dual-core laptop is measurable through
        // scheduling); `deviceMemory` is now picked from the legal
        // 0.25/0.5/1/2/4/8 set instead of being fuzzed from the real value,
        // which used to emit 14-18 - a number Chrome cannot report.
        const fuzzedConcurrency = persona.cores;
        const fuzzedMemory = persona.memory;
        // Published for the worker shim, which must repeat these exact numbers
        // rather than re-fuzz the already-spoofed navigator getters.
        ssNavCores = fuzzedConcurrency;
        ssNavMemory = fuzzedMemory;

        // configurable: true so a later stage (or a user re-init) can redefine
        // the property; a non-configurable descriptor here permanently blocked
        // every other hook from touching deviceMemory.
        if (config.navigator?.fuzzHardwareConcurrency !== false) {
          Object.defineProperty(navProto, 'hardwareConcurrency', {
            get: () => { bumpStat('navigatorReads'); return fuzzedConcurrency; },
            enumerable: nativeEnumerable(navProto, 'hardwareConcurrency'),
            configurable: true
          });
        }

        if (config.navigator?.fuzzDeviceMemory !== false && 'deviceMemory' in navigator) {
          Object.defineProperty(navProto, 'deviceMemory', {
            get: () => { bumpStat('navigatorReads'); return fuzzedMemory; },
            enumerable: nativeEnumerable(navProto, 'deviceMemory'),
            configurable: true
          });
        }

        log('[shapeshift][page][navigator] Hooks installed, HC:', fuzzedConcurrency, 'Memory:', fuzzedMemory);
      } catch (e) {
        failSurface('navigator', e);
      }
    }

    // ========================================================================
    // TIMEZONE HOOKS
    // ========================================================================
    if (config.enableTimezoneProtection) {
      try {
        const OrigIntlDateTimeFormat = Intl.DateTimeFormat;

        // ORACLE-02 / ORACLE-22: the zone is a field of the persona record now.
        // The old block built its candidate list from
        // `new Date().getTimezoneOffset()` and hashed that OFFSET into the key
        // (`':tz:' + offsetKey`), so an identity's zone was a function of
        // today's DST state as much as of the seed - it could change with the
        // season - and the locale beside it came from an unrelated draw, which
        // is how `es-ES` at `Asia/Bangkok` was possible. The record picks a zone
        // whose DST RULES match the host on both fixed instants (so no probe
        // date can contradict `getTimezoneOffset()`) and pairs it with a locale
        // from that zone's own region.
        // IMPROVEMENTS-H1: this gate is the ZONE predicate and stays as it was -
        // the `resolvedOptions` report and the Date labels below are zone
        // surfaces, and `shuffleLanguages` has no say over them. What was wrong
        // was the LOCALE half: the `toLocale*` family defaulted `locales` to the
        // persona locale under this same gate, while the navigator language
        // accessors and the Intl bundle run on `languageSpoofEnabled` (which also
        // requires `shuffleLanguages !== false`, shipped `false`) - so on a
        // default install a page formatted dates in the persona locale beside a
        // host `navigator.language`, a host `Intl` and a host worker. The locale
        // half is gated on that one predicate now (see `dateLocale`).
        if (spoofedZone && persona.locale) {
          // P2 5.3 (own-property leak): this used to assign a fresh closure to
          // EVERY instance's own `resolvedOptions`. Real Chrome returns [] from
          // Object.getOwnPropertyNames(new Intl.DateTimeFormat()) while the
          // shim returned ['resolvedOptions'] - a one-line oracle - and
          // `.resolvedOptions.toString()` printed the hook source. Patch the
          // shared PROTOTYPE with one named function instead; the toString
          // guard below registers it so it answers the native form.
          //
          // BUG-17: the resolvedOptions rewrite moved into the unified Intl
          // block below, which wraps every constructor and records per instance
          // whether locale/timeZone/calendar/numberingSystem were explicitly
          // supplied. Comparing the resolved zone with the host zone was the
          // bug: `new Intl.DateTimeFormat('en-US', {timeZone: hostZone})`
          // explicitly requested the host zone and was rewritten to the persona
          // zone even though `.format()` still printed host time. Only the
          // REPORTED zone changed here, never the formatting.
          // The old prototype capture was
          // `const origResolvedOptions = OrigIntlDateTimeFormat.prototype.resolvedOptions;`
          // and the unified block still patches the shared prototype, not any
          // per-instance member.

          // GAP-74: `Intl.DateTimeFormat` was the ONLY timezone surface this
          // block patched, so `new Date().toString()` still ended in the HOST's
          // zone name - `(Indochina Time)` on a machine whose Intl insists it is
          // America/New_York - and a page could read the real zone from a Date
          // object without touching Intl at all. Three hooks close that:
          //   * `toString` / `toTimeString` keep the host's correct local clock
          //     and offset (the persona zone is chosen to have the same offset
          //     on both sample instants, so the visible `GMT+hhmm` agrees) but
          //     answer the persona zone's long label;
          //   * the `toLocale*` family defaults `locales` to the persona locale
          //     instead of the host's, so a page that formats a date sees the
          //     same locale its navigator advertises.
          // Every wrapper is declared with zero parameters because the natives
          // are (`Date.prototype.toString.length === 0`, and all three
          // `toLocale*` take `[optional]` arguments), and each is registered by
          // the toString guard at the bottom of the file.
          // The locale half of this block. `undefined` leaves the `toLocale*`
          // family native, which is what the worker realm does with the same
          // predicate (`P.locale`), so the two realms cannot disagree.
          const dateLocale = languageSpoofEnabled ? persona.locale : undefined;
          // One long zone label per distinct UTC offset: a zone contributes at
          // most two (standard and daylight), so this is a cache of two in
          // practice and the formatter cost is paid once per state, not once
          // per call. `formatToParts` is used because a formatter with ONLY
          // `timeZoneName` set also emits the date fields on some builds, and
          // picking the part by type is the only portable way to read it.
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
                  timeZone: spoofedZone,
                  timeZoneName: 'long'
                }).formatToParts(date);
                for (let i = 0; i < parts.length; i++) {
                  if (parts[i] && parts[i].type === 'timeZoneName') {
                    label = parts[i].value;
                    break;
                  }
                }
              } catch (_) { label = ''; }
              // P2 (label quality): a build whose ICU has no long name for the
              // chosen zone answers with the bare offset - `vi-VN` +
              // `Asia/Ho_Chi_Minh` is `GMT+08:00` on this machine's ICU while
              // `vi-VN` + `Asia/Phnom_Penh` (the same offset) is
              // `Giờ Đông Dương`. Substituting the offset form produced a page
              // whose Date printed `(GMT+08:00)` where a real machine prints the
              // zone's name, which is a louder tell than the zone name it was
              // meant to hide - and it disagreed with the worker realm, whose
              // native Date still printed the real name. An offset-only label is
              // therefore treated as "no label": the native text stands, and the
              // worker shim (which receives this same cache) does the same.
              if (/^GMT[+-]/.test(label)) label = '';
              zoneLabelCache[key] = label;
              return label;
            } catch (_) {
              return '';
            }
          };
          // GAP-70: the worker shim is built from a JSON literal, so it cannot
          // call this function. Ship the cache itself - one long label per
          // distinct UTC offset - so the shim can pick by the DATE's offset the
          // way `zoneLabelled` does. Round 6 (IMP-05): it used to ship a single
          // string, the label for the install instant, so `new Date(0).toString()`
          // answered "(Eastern Daylight Time)" in the worker and
          // "(Eastern Standard Time)" in the page for half of every year.
          // The four samples cover both DST states of any zone; the cache only
          // ever holds what the formatter produced.
          // PROP-01: the values stay in this install's closure. Publishing them
          // on `globalThis` made an enumerable own property of the page's window -
          // the extension announcing itself, and the persona's zone handed over
          // for free - and no cleanup pass in this file can un-publish it after
          // the page has already read it.
          try {
            // ss-lint-allow: wall-clock (the page-visible zone label, not a seed input)
            ssDateZoneLabel = dateZoneLabelFor(new Date());
            const zoneOffsets = [Date.UTC(2024, 0, 15, 12), Date.UTC(2024, 3, 15, 12),
              Date.UTC(2024, 6, 15, 12), Date.UTC(2024, 9, 15, 12)];
            const labels = {};
            for (let i = 0; i < zoneOffsets.length; i++) {
              const sample = new Date(zoneOffsets[i]);
              const label = dateZoneLabelFor(sample);
              if (label) labels[String(sample.getTimezoneOffset())] = label;
            }
            ssDateZoneLabels = labels;
          } catch (_) { ssDateZoneLabel = ''; ssDateZoneLabels = {}; }
          const zoneLabelled = (orig, self) => {
            const text = orig.call(self);
            if (typeof text !== 'string') return text;
            const label = dateZoneLabelFor(self);
            // Only the trailing `(Zone Name)` group is replaced; the weekday,
            // date and `GMT+hhmm` in front of it are the host's real values.
            if (!label) return text;
            return text.replace(/\([^()]*\)\s*$/, '(' + label + ')');
          };
          const origDateToString = Date.prototype.toString;
          const origDateToTimeString = Date.prototype.toTimeString;
          if (typeof origDateToString === 'function') {
            Object.defineProperty(Date.prototype, 'toString', {
              value: function toString () {
                bumpStat('timezoneReads');
                return zoneLabelled(origDateToString, this);
              },
              writable: true,
              enumerable: nativeEnumerable(Date.prototype, 'toString'),
              configurable: true
            });
          }
          if (typeof origDateToTimeString === 'function') {
            Object.defineProperty(Date.prototype, 'toTimeString', {
              value: function toTimeString () {
                bumpStat('timezoneReads');
                return zoneLabelled(origDateToTimeString, this);
              },
              writable: true,
              enumerable: nativeEnumerable(Date.prototype, 'toTimeString'),
              configurable: true
            });
          }
          // `toLocaleString` / `toLocaleDateString` / `toLocaleTimeString` all
          // take `locales` as an OPTIONAL first argument (native `length` is 0),
          // so the wrapper declares nothing and reads `arguments`.
          const DATE_LOCALE_METHODS = ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'];
          for (let i = 0; languageSpoofEnabled && i < DATE_LOCALE_METHODS.length; i++) {
            const name = DATE_LOCALE_METHODS[i];
            const origToLocale = Date.prototype[name];
            if (typeof origToLocale !== 'function') continue;
            Object.defineProperty(Date.prototype, name, {
              value: function () {
                bumpStat('timezoneReads');
                const args = Array.prototype.slice.call(arguments);
                // An explicit locale from the page is honoured; only the
                // "give me the default" case is redirected.
                if (args[0] === undefined) args[0] = dateLocale;
                return origToLocale.apply(this, args);
              },
              writable: true,
              enumerable: nativeEnumerable(Date.prototype, name),
              configurable: true
            });
          }

          log('[shapeshift][page][timezone] Spoofed zone:', spoofedZone,
            languageSpoofEnabled ? '(' + dateLocale + ')' : '(host locale)');
        } else {
          // No zone in the persona table shares this host's DST rules (an
          // exotic offset, or an unreadable host zone). Coherence beats
          // coverage: the real zone and the real locale are the only pair
          // guaranteed to agree, so both surfaces stay real instead of
          // advertising a combination no machine has.
          log('[shapeshift][page][timezone] No coherent zone for this host; keeping the real zone');
        }
      } catch (e) {
        failSurface('timezone', e);
      }
    }

    // ========================================================================
    // INTL LOCALE COHERENCE (IMP-04)
    //
    // Patching only `navigator.language`/`languages` left the locale readable
    // through Intl instead: `new Intl.DateTimeFormat().resolvedOptions().locale`
    // and the same call on NumberFormat both returned the REAL host locale, so a
    // page could compare the two surfaces and see a machine whose navigator
    // claims ja-JP while its formatters are en-US - a stronger fingerprint than
    // either value alone, and a contradiction the ISOLATED world cannot fix
    // because the page never loads that copy.
    //
    // The reported triple is `locale`, `calendar` and `numberingSystem`, and all
    // three have to describe the same locale: answering `locale: 'ja-JP'` beside
    // `calendar: 'japanese'` would be a locale no Chrome ships by default.
    //
    // This lives in its own block (instead of inside the timezone hook above,
    // which also rewrites `resolvedOptions`) because the locale must stay in
    // force when timezone protection is switched off - the gate that decides it
    // is the one the navigator accessors use.
    // ========================================================================
    if (zoneSpoofEnabled) {
      try {
        // BUG-17: a candidate the page NAMED must survive. The old wrappers
        // compared the resolved locale/zone with the host default and treated
        // equality as "nothing requested", so `new Intl.NumberFormat('en-US')`
        // on an en-US host reported the persona locale while formatting in
        // en-US - one read, two machines. Every wrapped instance now records
        // whether each field was explicitly supplied, and only genuinely
        // unspecified fields take the persona default.
        let canonicalLocale = spoofedLocale;
        if (languageSpoofEnabled && canonicalLocale) {
          try {
            canonicalLocale = Intl.getCanonicalLocales(canonicalLocale)[0] || canonicalLocale;
          } catch (_) { /* keep the table value */ }
        }
        const intlInstanceState = new WeakMap();
        const intlExplicitFlags = function (args, options) {
          const locales = args[0];
          // `undefined`, an omitted argument and `[]` all ask for the default
          // locale, which is exactly the answer being substituted. `null` is an
          // explicit (invalid) request and is left for the native constructor
          // to reject.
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
          const ctor = Intl[INTL_LOCALE_CONSTRUCTORS[i]];
          if (ctor && ctor.prototype) {
            // The locale the engine RESOLVES for the persona tag can be
            // canonicalised differently per constructor (`vi-VN` -> `vi` for
            // Collator/PluralRules, unchanged for DateTimeFormat). Report that
            // resolved form when the locale was replaced, exactly as the
            // native constructor asked for the same tag would.
            let resolvedLocale = canonicalLocale;
            try {
              if (canonicalLocale) {
                const probe = new ctor(canonicalLocale);
                const resolved = probe.resolvedOptions();
                if (resolved && typeof resolved.locale === 'string') {
                  resolvedLocale = resolved.locale;
                }
              }
            } catch (_) { /* constructors needing options keep the tag */ }
            LOCALE_PROTOS.push({
              name: INTL_LOCALE_CONSTRUCTORS[i],
              proto: ctor.prototype,
              resolvedLocale: resolvedLocale
            });
          }
        }
        // ORACLE-03 + BUG-17: wrap every locale-reporting constructor once,
        // preserving new.target so `class X extends Intl.NumberFormat` returns
        // an X instance instead of collapsing to the base class. The wrapper
        // also feeds the instance state the resolvedOptions patch below reads.
        for (let i = 0; i < INTL_LOCALE_CONSTRUCTORS.length; i++) {
          const ctorName = INTL_LOCALE_CONSTRUCTORS[i];
          const OrigCtor = Intl[ctorName];
          if (typeof OrigCtor !== 'function') continue;
          const wrapped = function (_locales, _options) {
            const args = Array.prototype.slice.call(arguments);
            const flags = intlExplicitFlags(args, args[1]);
            if (languageSpoofEnabled && canonicalLocale && !flags.localeExplicit) {
              if (args.length === 0) args.push(canonicalLocale);
              else args[0] = canonicalLocale;
            }
            // Reflect.construct keeps a subclass's new.target; `new OrigCtor`
            // silently returned a base instance for `class X extends …`.
            const instance: any = Reflect.construct(OrigCtor, args, new.target || OrigCtor);
            try { intlInstanceState.set(instance, flags); } catch (_) { /* frozen instance */ }
            return instance;
          };
          try {
            // IMPROVEMENTS-M1: `Object.setPrototypeOf(wrapped, OrigCtor)` used
            // to stand in for inheritance, which gave the wrapper a [[Prototype]]
            // of the native constructor instead of `Function.prototype`. The one
            // static these constructors own (`supportedLocalesOf`) is copied on
            // instead, as a non-enumerable own property, so
            // `Object.getOwnPropertyNames(Intl.NumberFormat)` still reports the
            // four names a clean realm does.
            wrapped.prototype = OrigCtor.prototype;
            sealWrapperPrototype(wrapped, OrigCtor.prototype);
            try {
              Object.defineProperty(wrapped, 'supportedLocalesOf', {
                value: OrigCtor.supportedLocalesOf,
                writable: true,
                enumerable: false,
                configurable: true
              });
            } catch (_) { /* keep the wrapper without the static */ }
            // GAP-60: the shared prototype must name the wrapper as its owner.
            pointConstructorAt(wrapped.prototype, wrapped);
            Object.defineProperty(wrapped, 'name', { value: ctorName, configurable: true });
            Object.defineProperty(wrapped, 'length', { value: OrigCtor.length, configurable: true });
            Object.defineProperty(Intl, ctorName, {
              value: wrapped, writable: true, enumerable: false, configurable: true
            });
          } catch (_) { /* leave the native constructor in place */ }
        }
        for (let i = 0; i < LOCALE_PROTOS.length; i++) {
          const proto = LOCALE_PROTOS[i].proto;
          const spoofedResolvedLocale = LOCALE_PROTOS[i].resolvedLocale || canonicalLocale;
          if (!proto || typeof proto.resolvedOptions !== 'function') continue;
          const origLocaleResolvedOptions = proto.resolvedOptions;
          Object.defineProperty(proto, 'resolvedOptions', {
            value: function resolvedOptions () {
              if (zoneSpoofEnabled) bumpStat('timezoneReads');
              const options = origLocaleResolvedOptions.call(this);
              if (!options || typeof options !== 'object') return options;
              const flags = intlInstanceState.get(this);
              const timeZoneUnspecified = !flags || !flags.timeZoneExplicit;
              const localeUnspecified = !flags || !flags.localeExplicit;
              const localeReplaced = languageSpoofEnabled && !!canonicalLocale &&
                localeUnspecified && ('locale' in options);
              if (localeReplaced) options.locale = spoofedResolvedLocale;
              if (spoofedZone && ('timeZone' in options) && timeZoneUnspecified) {
                options.timeZone = spoofedZone;
              }
              // The persona's reported calendar/numberingSystem pair describes
              // the persona locale, so it is normalized ONLY when that locale
              // replaced the request. An explicit `ar-EG`, `th-TH` or Japanese
              // calendar keeps exactly what the engine resolved.
              if (localeReplaced) {
                if ('calendar' in options && (!flags || !flags.calendarExplicit)) {
                  options.calendar = spoofedCalendar;
                }
                if ('numberingSystem' in options && (!flags || !flags.numberingSystemExplicit)) {
                  options.numberingSystem = spoofedNumberingSystem;
                }
              }
              return options;
            },
            writable: true,
            enumerable: nativeEnumerable(proto, 'resolvedOptions'),
            configurable: true
          });
        }
        // IMP-12: the locale-sensitive BUILT-INS one prototype over were still
        // native, so on a vi-VN host with an en-GB persona
        // `(1234.5).toLocaleString()` answered "1.234,5" beside
        // `new Intl.NumberFormat().format(1234.5)` answering "1,234.5" - one
        // expression, no worker, no timing. Redirect the default-locale case
        // exactly like the Date trio: an explicit locale from the page is
        // honoured, only "give me the default" is answered with the persona's.
        if (languageSpoofEnabled && canonicalLocale) {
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
            if (typeof origBuiltin !== 'function') continue;
            const wrappedLocale = arity === 1
              // The parameter exists only to keep `.length` native; the value is
              // read off `arguments` like every other wrapper here.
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
            Object.defineProperty(wrappedLocale, 'name', { value: methodName, configurable: true });
            Object.defineProperty(targetProto, methodName, {
              value: wrappedLocale,
              writable: true,
              enumerable: nativeEnumerable(targetProto, methodName),
              configurable: true
            });
          }
        }
        log('[shapeshift][page][intl] Locale persona:', spoofedLocale || '(zone only)');
      } catch (e) {
        failSurface('intl', e);
      }
    }

    // ========================================================================
    // WEBGL HOOKS
    // ========================================================================
    // FEAT-1: check new enableWebGlProtection first, fall back to legacy flag.
    if (config.enableWebGlProtection) {
      try {
        const jitter = config.webglJitter ?? 2;
        // P0: parameters whose exact value IS the fingerprint (hardware limits,
        // precision bits) must not be shifted by a constant, or MAX_TEXTURE_SIZE
        // reports 16386 instead of 16384 and contradicts the same value read
        // from the ISOLATED world.
        const INTEGER_LIMIT_PARAMS = new Set([
          0x0D33 /* MAX_TEXTURE_SIZE */, 0x851C /* MAX_3D_TEXTURE_SIZE */,
          0x8073 /* MAX_ARRAY_TEXTURE_LAYERS */, 0x8869 /* MAX_VERTEX_ATTRIBS */,
          0x8B4D /* MAX_COMBINED_UNIFORM_BLOCKS */, 0x8DFB /* MAX_ELEMENT_INDEX */,
          0x8B4C /* MAX_UNIFORM_BLOCK_SIZE */, 0x0D3A /* MAX_VIEWPORT_DIMS */
        ]);
        // P0: every gl.getParameter integer query (MAX_TEXTURE_IMAGE_UNITS,
        // MAX_RENDERBUFFER_SIZE, MAX_VARYING_VECTORS, ...) must stay an integer.
        // The previous formula returned a fraction for every parameter outside
        // the eight-entry set above, so a single integer probe exposed the shim
        // immediately. Decide by the *returned value*, not by the enum: a whole
        // number stays whole, and a float/array/string is never rounded.
        const isIntegerValue = (v) => typeof v === 'number' && Number.isInteger(v);
        const maskVendors = config.maskWebGLVendorStrings !== false;
        const shuffleExt = config.shuffleWebGLExtensions !== false;
        // P0: real GPU vendor/renderer strings never contain an extension
        // namespace, and appending one both leaked the extension name into
        // page-readable output and was itself a one-line fingerprint. Pick a
        // plausible real pair deterministically from the seed instead.
        // P2 7.2 (coherent persona): each entry is tagged with the OS family it
        // can actually come from, and only the entries matching the shared
        // ':persona' pick are eligible. A D3D11/ANGLE renderer behind MacIntel -
        // or a Mesa renderer behind Win32 - is a combination no real machine
        // produces, which is a stronger fingerprint than any single real value.
        // hooks_webgl.js holds this identical list in this identical order with
        // the identical filter, so both worlds still answer with the same pair.
        // BUG-30: the table and pick are hoisted to the install preamble so the
        // client hints derive architecture from this exact GPU persona.
        const gpuPersona = personaGpu;
        const GPU_VENDOR_STRING = gpuPersona.vendor;
        const GPU_RENDERER_STRING = gpuPersona.renderer;

        // ORACLE-11 (limits + extension coherence): UNMASKED_RENDERER_WEBGL was
        // a persona while MAX_VERTEX_UNIFORM_VECTORS, MAX_TEXTURE_SIZE,
        // MAX_RENDERBUFFER_SIZE, MAX_VIEWPORT_DIMS and the whole extension list
        // were passed through from the HOST. An "Apple M1" renderer reporting
        // D3D11-only extensions, or a machine whose limit vector belongs to the
        // real GPU, is a contradiction no real device produces - and it is a
        // single getParameter call away. Each family now answers from one
        // table, keyed off the renderer string itself so the limits can never
        // describe a different GPU than the name next to them.
        //
        // hooks_webgl.js carries this identical table (same order, same values)
        // so the ISOLATED mirror agrees with the page.
        const GL_FAMILIES = {
          // Apple silicon / Metal through ANGLE.
          apple: {
            limits: {
              0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [16384, 16384],
              0x8869: 16, 0x8DFB: 1024, 0x8DFC: 30, 0x8B4C: 16, 0x8872: 16,
              0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
              0x8A30: 65536, 0x8A2E: 24, 0x8D6B: 2147483647
            },
            extensions: [
              'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc',
              'WEBGL_compressed_texture_etc1', 'WEBGL_compressed_texture_pvrtc',
              'EXT_color_buffer_float'
            ]
          },
          // D3D11 through ANGLE (Windows NVIDIA).
          nvidia: {
            limits: {
              0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [32767, 32767],
              0x8869: 16, 0x8DFB: 4096, 0x8DFC: 30, 0x8B4C: 16, 0x8872: 16,
              0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
              0x8A30: 65536, 0x8A2E: 84, 0x8D6B: 2147483647
            },
            extensions: ['ANGLE_instanced_arrays', 'WEBGL_compressed_texture_s3tc_srgb']
          },
          // D3D11 / GCN through ANGLE (Windows AMD).
          amd: {
            limits: {
              0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [16384, 16384],
              0x8869: 16, 0x8DFB: 4096, 0x8DFC: 32, 0x8B4C: 16, 0x8872: 16,
              0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
              0x8A30: 65536, 0x8A2E: 36, 0x8D6B: 2147483647
            },
            extensions: ['ANGLE_instanced_arrays']
          },
          // D3D11 through ANGLE (Windows Intel iGPU).
          intel: {
            limits: {
              0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [32767, 32767],
              0x8869: 16, 0x8DFB: 1024, 0x8DFC: 30, 0x8B4C: 16, 0x8872: 16,
              0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
              0x8A30: 65536, 0x8A2E: 24, 0x8D6B: 2147483647
            },
            extensions: ['ANGLE_instanced_arrays']
          },
          // Mesa / llvmpipe-style OpenGL (Linux).
          mesa: {
            limits: {
              0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [16384, 16384],
              0x8869: 16, 0x8DFB: 2048, 0x8DFC: 32, 0x8B4C: 16, 0x8872: 16,
              0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
              0x8A30: 65536, 0x8A2E: 36, 0x8D6B: 2147483647
            },
            extensions: [
              'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc',
              'WEBGL_compressed_texture_etc1', 'EXT_color_buffer_float'
            ]
          }
        };
        // Extensions every desktop family reports, so filtering the host list
        // never empties it. The family-specific entries above are the ones that
        // used to contradict the persona (PVRTC on Windows, S3TC on Metal, ...).
        const GL_COMMON_EXTENSIONS = [
          'ANGLE_instanced_arrays', 'EXT_blend_minmax', 'EXT_clip_control',
          'EXT_color_buffer_half_float', 'EXT_conservative_depth', 'EXT_depth_clamp',
          'EXT_disjoint_timer_query', 'EXT_float_blend', 'EXT_frag_depth',
          'EXT_polygon_offset_clamp', 'EXT_render_snorm', 'EXT_shader_texture_lod',
          'EXT_sRGB', 'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc',
          'EXT_texture_filter_anisotropic', 'EXT_texture_mirror_clamp_to_edge',
          'EXT_texture_norm16', 'KHR_parallel_shader_compile', 'OES_element_index_uint',
          'OES_fbo_render_sample', 'OES_sample_variables',
          'OES_shader_multisample_interpolation', 'OES_standard_derivatives',
          'OES_texture_float', 'OES_texture_float_linear', 'OES_texture_half_float',
          'OES_texture_half_float_linear', 'OES_vertex_array_object',
          'WEBGL_blend_func_extended', 'WEBGL_clip_cull_distance',
          'WEBGL_color_buffer_float', 'WEBGL_compressed_texture_s3tc',
          'WEBGL_debug_renderer_info', 'WEBGL_debug_shaders', 'WEBGL_depth_texture',
          'WEBGL_draw_buffers', 'WEBGL_lose_context', 'WEBGL_multi_draw',
          'WEBGL_polygon_mode', 'WEBGL_provoking_vertex',
          'WEBGL_render_shared_exponent', 'WEBGL_shader_pixel_local_storage',
          'WEBGL_stencil_texturing', 'WEBGL_subarray'
        ];
        // The family is a pure function of the renderer string, so the name a
        // page reads and the limits/extensions it reads beside it always belong
        // to the same GPU.
        function glFamilyOf (renderer) {
          const name = String(renderer || '');
          if (name.indexOf('Apple,') !== -1) return 'apple';
          if (name.indexOf('NVIDIA') !== -1) return 'nvidia';
          if (name.indexOf('AMD') !== -1) return 'amd';
          if (name.indexOf('Mesa') !== -1) return 'mesa';
          return 'intel';
        }
        const GL_FAMILY = GL_FAMILIES[glFamilyOf(GPU_RENDERER_STRING)];
        const GL_ALLOWED_EXTENSIONS = new Set(GL_COMMON_EXTENSIONS.concat(GL_FAMILY.extensions));
        // BUG-27: getExtension() is ASCII case-insensitive in Chromium
        // (`getExtension('WEBGL_LOSE_CONTEXT')` returns the extension), so the
        // allowlist check folds names to upper case while the native call still
        // receives the coerced, case-preserving string.
        const GL_ALLOWED_EXTENSIONS_UPPER = new Set();
        GL_ALLOWED_EXTENSIONS.forEach((name) => GL_ALLOWED_EXTENSIONS_UPPER.add(name.toUpperCase()));
        // IMP-41: the four vendor/renderer enums and the filtered parameter list
        // used to be rebuilt inside getParameter on EVERY call - two literals, a
        // four-element array and a `.filter` closure per read, on the surface a
        // WebGL fingerprinter hammers. They are constants of the API, not of the
        // context, so they are built once per install. `gl.VENDOR` / `gl.RENDERER`
        // are the prototype constants 0x1F00 / 0x1F01 on every context, and the
        // UNMASKED_* pair is read by literal for the reason below.
        const GL_VENDOR = 0x1F00;
        const GL_RENDERER = 0x1F01;
        const GL_UNMASKED_VENDOR = 0x9245;
        const GL_UNMASKED_RENDERER = 0x9246;
        const GL_VENDOR_PARAMS = [
          GL_VENDOR, GL_RENDERER, GL_UNMASKED_VENDOR, GL_UNMASKED_RENDERER
        ].filter((v) => typeof v === 'number' && v > 0);
        // Enums whose value is a hardware limit rather than a measured number.
        function webglPersonaLimit (p) {
          return Object.prototype.hasOwnProperty.call(GL_FAMILY.limits, p)
            ? GL_FAMILY.limits[p] : undefined;
        }
        // Per-context cache so repeated getParameter calls on the same context
        // agree (stability), while the PRNG stream still varies per identity.
        const webglValueCache = new WeakMap();
        // IMP-36: the readPixels noise table. `byteNoise()` used to build
        // `seed + ':webgl:readPixels:' + index + ':'` and fold it from scratch
        // for EVERY byte - ~8.3 million string builds and ~90 million character
        // folds for one 1920x1080 RGBA read, in the page's own thread. The
        // canvas hook (GAP-87) already solved exactly this: fold the constant
        // prefix once, derive 256 noise points from it, and let a fixed integer
        // mix pick the slot. The sequence stays a pure function of (seed,
        // absolute index) - two reads of the same buffer agree and a reload
        // reproduces them - so nothing drifts and no per-byte allocation is
        // left. Both WebGL prototypes share the table: it is keyed on the seed
        // alone, not on the context.
        const readPixelsPrefixState =
          fnvUpdate(FNV_OFFSET, String(seed) + ':webgl:readPixels:');
        const READPIXELS_NOISE_TABLE = new Float64Array(256);
        for (let i = 0; i < 256; i++) {
          READPIXELS_NOISE_TABLE[i] =
            ((fnvUpdate(readPixelsPrefixState, i + ':') / 4294967296) - 0.5) * 2;
        }
        function readPixelsByteNoise (index) {
          return READPIXELS_NOISE_TABLE[lowbias32(index) & 0xff];
        }
        // Prototypes whose readPixels is already patched. A WeakSet keeps
        // the guard off the prototype itself: an own enumerable property
        // like `__ss_readPixels` is page-visible state the extension should
        // never leave behind.
        const readPixelsPatchedProtos = new WeakSet();
        // IMP-41: the filtered+permuted extension list per context, so a page
        // that polls getSupportedExtensions() does not re-run the hash per
        // element on every call. A WeakMap keeps the context collectable.
        const glExtensionCache = new WeakMap();

        function webglJitterNumber(p, value) {
          // P0: integer-valued queries must stay integer, and the eight
          // hardware-limit params above must stay exact.
          if (INTEGER_LIMIT_PARAMS.has(p) || isIntegerValue(value)) return value;
          // Perturb only within a small relative band so derived quantities
          // (aspect ratios, unit scales) stay internally consistent. Key the
          // jitter on (seed, param, value) so both worlds agree and the same
          // (context, param) always returns the same shifted value.
          let cache = webglValueCache.get(this);
          if (!cache) {
            cache = new Map();
            webglValueCache.set(this, cache);
          }
          // IMP-92: the cache is keyed on (param, value) - the same pair the
          // hash below folds - and it used to be READ with `cache.has(p)`. A
          // second getParameter(p) whose real value had changed therefore
          // returned the first call's shifted number, so the answer depended on
          // read ORDER rather than on the value: a one-call oracle for a page
          // that can make the driver report two different numbers for one enum.
          const key = p + ':' + value;
          if (cache.has(key)) return cache.get(key);
          const hashVal = hashString(seed + ':wgl:' + key);
          const out = value + ((hashVal % 1000) / 1000 - 0.5) * jitter;
          cache.set(key, out);
          return out;
        }

        function webglJitterString(p) {
          // Report the same persona pair as the ISOLATED world and WebGPU,
          // derived from the shared ':gpu' key. The previous "real string +
          // (X)" suffix leaked the actual GPU, so one identity reported two
          // different renderers depending on which world was read.
          //
          // B1: gl.VENDOR (0x1F00) and gl.RENDERER (0x1F01) are the MASKED
          // constants - every real Chrome returns the literals "WebKit" and
          // "WebKit WebGL" for them. The "Google Inc. (NVIDIA)" / "ANGLE (...)"
          // shape only ever appears for UNMASKED_VENDOR_WEBGL (0x9245) and
          // UNMASKED_RENDERER_WEBGL (0x9246). Answering the masked enums with the
          // unmasked shape produced a pair no browser emits, which is a stronger
          // signal than the GPU name it was trying to hide.
          if (p === 0x1F00) return 'WebKit';
          if (p === 0x1F01) return 'WebKit WebGL';
          const isRenderer = (this && p === this.RENDERER) || p === 0x9246;
          return isRenderer ? GPU_RENDERER_STRING : GPU_VENDOR_STRING;
        }

        function patchWebGL(proto) {
          if (!proto || !proto.getParameter) return;
          const origGetParameter = proto.getParameter;

          proto.getParameter = function getParameter (p) {
            bumpStat('webglCalls');
            // BUG-27 / BUG-28: WebIDL coerces the GLenum argument with
            // ToUint32 before the native operation runs. Comparing the RAW
            // argument let `"37446"` or `{valueOf(){return 37446}}` bypass every
            // numeric branch and return the real renderer; an omitted argument
            // must still throw the native TypeError, so it is forwarded as-is.
            if (arguments.length === 0) return origGetParameter.apply(this, arguments);
            const pname = (+p) >>> 0;
            const value = origGetParameter.call(this, pname);

            // ORACLE-11: a hardware limit must describe the persona GPU, not
            // the host. MAX_VIEWPORT_DIMS is the one limit that comes back as
            // an array, so it is answered before the numeric branch.
            if (pname === 0x0D3A) {
              const dims = webglPersonaLimit(pname);
              if (dims) return new Int32Array(dims);
            }
            if (typeof value === 'number') {
              const limit = webglPersonaLimit(pname);
              if (limit !== undefined) return limit;
              return webglJitterNumber.call(this, pname, value);
            }

            // P1: read the UNMASKED_* params by their literal enum values.
            // `gl.UNMASKED_VENDOR_WEBGL` is only defined once the
            // WEBGL_debug_renderer_info extension has been enabled on that
            // context, so the previous `filter(Boolean)` silently dropped both
            // and left the real GPU string exposed through 0x9245 / 0x9246 -
            // which is exactly what fingerprinters read. IMP-41: the list is
            // GL_VENDOR_PARAMS, hoisted to install scope.
            if (maskVendors && GL_VENDOR_PARAMS.indexOf(pname) !== -1 &&
                typeof value === 'string') {
              return webglJitterString.call(this, pname, value);
            }

            return value;
          };

          // P2 7.2 (readPixels): a page can call readPixels(0,0,1,1,RGBA,UNSIGNED_INT,
          // buf) to read back a single pixel and probe the GPU's actual blending,
          // dithering, and format-conversion path — a stable, cross-context
          // hardware fingerprint that getParameter never reveals. Add a seed-keyed
          // ±1 byte perturbation (scaled down for float formats) so the value is
          // stable across reads on the same origin but varies per identity.
          if (proto.readPixels && !readPixelsPatchedProtos.has(proto)) {
            readPixelsPatchedProtos.add(proto);
            const origReadPixels = proto.readPixels;
            // GAP-04: the noise key was the position inside the DESTINATION
            // array (`i`), so the same physical pixel got different noise
            // depending on where the read started: `readPixels(0,0,W,H)` and
            // `readPixels(10,10,1,1)` disagreed about that pixel, where a real
            // GPU returns identical bytes however the region is cropped (the
            // canvas path already keys on the absolute offset - B2). It also
            // looped over `buf.length`, so bytes the driver never wrote were
            // noised too and a pre-filled buffer's untouched tail changed.
            // Key on the absolute pixel/component and only touch what the call
            // covers.
            // IMP-36: one table read per byte instead of a string build and a
            // full FNV fold. See READPIXELS_NOISE_TABLE above.
            const byteNoise = readPixelsByteNoise;
            // Components per pixel come from the FORMAT, not from the buffer
            // length: a destination larger than the read rectangle is legal (the
            // driver only fills `w * h * components`), so dividing by the pixel
            // count would stretch the coverage over the untouched tail.
            function componentsForFormat (format) {
              switch (format) {
                case 0x1907: /* RGB */ return 3;
                case 0x1908: /* RGBA */
                case 0x8D99: /* RGBA_INTEGER */
                case 0x84F9: /* DEPTH_STENCIL */
                case 0x8C41: /* RGB10_A2 */ return 4;
                case 0x190A: /* LUMINANCE_ALPHA */
                case 0x8227: /* RG */
                case 0x8228: /* RG_INTEGER */ return 2;
                case 0x1909: /* LUMINANCE */
                case 0x1906: /* ALPHA */
                case 0x1902: /* DEPTH_COMPONENT */
                case 0x1903: /* RED */
                case 0x8D94: /* RED_INTEGER */
                case 0x8CDF: /* RED_INTEGER (packed) */ return 1;
                default: return 4;
              }
            }
            proto.readPixels = function(x, y, w, h, format, type, pixels) {
              bumpStat('webglCalls');
              const result = origReadPixels.call(this, x, y, w, h, format, type, pixels);
              if (result === undefined && pixels && pixels.length > 0) {
                const buf = pixels;
                const width = w | 0;
                const height = h | 0;
                const requested = componentsForFormat(format);
                // Never cover more than the buffer holds, and shrink if the
                // buffer is smaller than the requested rectangle.
                let perPixel = requested;
                if (width > 0 && height > 0) {
                  const available = Math.floor(buf.length / (width * height));
                  perPixel = Math.max(1, Math.min(requested, available || 1));
                }
                const covered = Math.max(0, Math.min(buf.length, width * height * perPixel));
                const baseX = x | 0;
                const baseY = y | 0;
                // Absolute key for element i of the destination rectangle.
                const keyFor = function (i) {
                  if (width <= 0 || perPixel <= 0) return i;
                  const pixel = Math.floor(i / perPixel);
                  const component = i - pixel * perPixel;
                  const px = baseX + (pixel % width);
                  const py = baseY + Math.floor(pixel / width);
                  return ((py * 8192 + px) * perPixel) + component;
                };
                if (buf instanceof Uint8Array || buf instanceof Uint8ClampedArray) {
                  for (let i = 0; i < covered; i++) {
                    let v = buf[i] + byteNoise(keyFor(i));
                    if (v < 0) v = 0;
                    else if (v > 255) v = 255;
                    buf[i] = v;
                  }
                } else if (buf instanceof Float32Array) {
                  for (let i = 0; i < covered; i++) {
                    buf[i] += byteNoise(keyFor(i)) * 0.001;
                  }
                } else if (buf instanceof Int32Array || buf instanceof Int16Array || buf instanceof Int8Array) {
                  for (let i = 0; i < covered; i++) {
                    buf[i] += Math.floor(byteNoise(keyFor(i)));
                  }
                } else if (buf instanceof Uint16Array || buf instanceof Uint32Array) {
                  // BUG-16: WebGL2 legal readback types also include
                  // Uint16Array (HALF_FLOAT, UNSIGNED_SHORT, RGBA16UI, ...) and
                  // Uint32Array. Those destinations received no perturbation at
                  // all, so `readPixels(..., gl.HALF_FLOAT, dst16)` recovered the
                  // exact stable GPU bytes the block exists to hide. The same
                  // deterministic table is applied, wrapped inside the element
                  // range so the destination stays a legal value for its type -
                  // for a half-float readback the LSB is what carries the
                  // entropy, which is exactly what a fingerprint reads.
                  const wrap = buf instanceof Uint16Array ? 0xffff : 0xffffffff;
                  for (let i = 0; i < covered; i++) {
                    buf[i] = (buf[i] + Math.floor(byteNoise(keyFor(i)))) & wrap;
                  }
                }
              }
              return result;
            };
            // Non-enumerable so the page's prototype walkers don't discover it.
            try {
              Object.defineProperty(proto, 'readPixels', {
                value: proto.readPixels, configurable: true, writable: true,
                enumerable: nativeEnumerable(proto, 'readPixels')
              });
            } catch (_) { /* ignore - already non-enumerable */ }
          }

          // Extension shuffling lives here (P1 2.23 / Security 3). It used to be
          // applied by a second, separately injected page-world script that
          // wrapped these same prototypes a second time, so numeric parameters
          // were jittered twice and the suffix was applied on top of an already
          // suffixed string. One patch site, one jitter.
          //
          // ORACLE-11: the SET was always the host's, so it named the real GPU
          // through the extensions only one driver family reports (PVRTC is
          // Apple, sRGB S3TC is D3D11, ...). Every returned name must now be in
          // the persona family's allowlist; the filter runs whether or not
          // shuffling is enabled, because the contradiction is the leak and the
          // order is only a tell. The result stays a SUBSET of the native list,
          // so `getExtension(name)` can never disagree with it.
          if (proto.getSupportedExtensions) {
            const origGetSupportedExtensions = proto.getSupportedExtensions;
            // IMP-41: the permutation used to be recomputed on every call - a
            // filter plus a hashString per element plus a Fisher-Yates pass, per
            // read, on a list a page may poll. The native list is a property of
            // the CONTEXT, so the filtered+permuted result is cached per context
            // in a WeakMap and only rebuilt when the native list changes shape.
            // A fresh array is handed back each call: returning the cached one
            // would make `gl.getSupportedExtensions() ===
            // gl.getSupportedExtensions()` true where a real context answers a
            // new array every time.
            proto.getSupportedExtensions = function () {
              const list = origGetSupportedExtensions.call(this);
              if (!Array.isArray(list)) return list;
              let cached = glExtensionCache.get(this);
              if (cached && cached.source.length === list.length) {
                let same = true;
                for (let i = 0; i < list.length; i++) {
                  if (cached.source[i] !== list[i]) { same = false; break; }
                }
                if (same) return cached.out.slice();
              }
              const out = list.filter((name) => GL_ALLOWED_EXTENSIONS.has(name));
              if (shuffleExt) {
                // P0: a plain .reverse() produced the same fixed order on every
                // machine - a strong deterministic tell no real browser emits.
                // Deterministically permute with a seed-keyed Fisher-Yates pass
                // so the SET stays identical to the native one and only the
                // order varies per install.
                for (let i = out.length - 1; i > 0; i--) {
                  const j = hashString(seed + ':wglext:' + i + ':' + out[i]) % (i + 1);
                  const tmp = out[i]; out[i] = out[j]; out[j] = tmp;
                }
              }
              glExtensionCache.set(this, { source: list.slice(), out: out });
              return out.slice();
            };
          }

          // BUG-27: getSupportedExtensions() returns only the persona-allowed
          // subset, but getExtension(name) was never wrapped in MAIN, so asking
          // for an extension omitted from that list still returned the real
          // object - one call exposed the contradiction. Both now consult the
          // same allowlist, and the name is coerced once like WebIDL does
          // (boxed strings and stringifying objects included; Symbol throws like
          // the native operation; an omitted argument forwards to its TypeError).
          if (proto.getExtension) {
            const origGetExtension = proto.getExtension;
            proto.getExtension = function getExtension (name) {
              if (arguments.length === 0 || typeof name === 'symbol') {
                return origGetExtension.apply(this, arguments);
              }
              let coerced;
              try {
                coerced = String(name);
              } catch (_) {
                return origGetExtension.apply(this, arguments);
              }
              if (!GL_ALLOWED_EXTENSIONS_UPPER.has(coerced.toUpperCase())) return null;
              return origGetExtension.call(this, coerced);
            };
          }
        }

        if (window.WebGLRenderingContext) patchWebGL(WebGLRenderingContext.prototype);
        if (window.WebGL2RenderingContext) patchWebGL(WebGL2RenderingContext.prototype);

        // ORACLE-12: a real WebGLShaderPrecisionFormat has ZERO own properties -
        // rangeMin / rangeMax / precision are accessors on
        // WebGLShaderPrecisionFormat.prototype - so
        // `Object.getOwnPropertyNames(r).length` was 0 natively and 3 here. The
        // returned object is now an empty object on the native prototype and
        // the values travel in a WeakMap read by wrapped prototype getters,
        // which keeps the object indistinguishable from the native one:
        // no own keys, the real prototype, `instanceof` true, and native values
        // for any object that did not come from this hook.
        const precProto = window.WebGLShaderPrecisionFormat &&
          window.WebGLShaderPrecisionFormat.prototype;
        const precisionShadows = new WeakMap();
        if (precProto) {
          for (const key of ['rangeMin', 'rangeMax', 'precision']) {
            try {
              const desc = Object.getOwnPropertyDescriptor(precProto, key);
              if (!desc || typeof desc.get !== 'function') continue;
              const nativeGetter = desc.get;
              Object.defineProperty(precProto, key, {
                get: function () {
                  const held = precisionShadows.get(this);
                  if (held && Object.prototype.hasOwnProperty.call(held, key)) return held[key];
                  return nativeGetter.call(this);
                },
                // Keep the native descriptor flags: IDL attributes on a
                // prototype are enumerable and configurable.
                enumerable: desc.enumerable,
                configurable: true
              });
            } catch (_) { /* a locked prototype leaves the value real */ }
          }
        }
        for (const Ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
          if (!Ctor || !Ctor.prototype || !Ctor.prototype.getShaderPrecisionFormat) continue;
          const origPrecisionFormat = Ctor.prototype.getShaderPrecisionFormat;
          Ctor.prototype.getShaderPrecisionFormat = function getShaderPrecisionFormat (shaderType, precisionType) {
            // BUG-28: forward the argument list verbatim, so a zero-argument
            // call throws the native required-argument TypeError instead of
            // being converted from two explicit undefined values.
            const real = origPrecisionFormat.apply(this, arguments);
            if (!real || typeof real.precision !== 'number') return real;
            const shifted = real.precision > 0 &&
              (hashString(seed + ':wglprec:' + shaderType + ':' + precisionType) % 2) === 1
              ? real.precision - 1
              : real.precision;
            const out = Object.create(Object.getPrototypeOf(real));
            // A WeakMap holds the triple, so the object itself carries no own
            // property for a page to enumerate - which is the whole item.
            precisionShadows.set(out, {
              rangeMin: real.rangeMin,
              rangeMax: real.rangeMax,
              precision: shifted
            });
            return out;
          };
        }

        log('[shapeshift][page][webgl] Hooks installed');
      } catch (e) {
        failSurface('webgl', e);
      }
    }

    // ========================================================================
    // WEBGPU HOOKS (P2 7.3)
    //
    // navigator.gpu was completely unprotected, so a page could read the real
    // GPU out of GPUAdapter.info while the WebGL hook reported a persona - two
    // answers for one machine, which is itself a fingerprint. WebGPU exposes no
    // per-context vendor enum, only the async adapter, so the patch is on
    // requestAdapter plus the GPUAdapter.prototype.info accessor and the persona
    // is derived from the same ':gpu' key as the WebGL one.
    // ========================================================================
    if (config.enableWebGPUProtection) {
      try {
        const gpu = navigator.gpu;
        const GPUAdapterCtor = window.GPUAdapter;
        if (gpu && typeof gpu.requestAdapter === 'function' &&
            GPUAdapterCtor && GPUAdapterCtor.prototype) {
          // Same list ordering as the WebGL personas, so the vendor a page reads
          // back through WebGPU agrees with the one WebGL reports.
          // P2 7.2: same OS tags, same order and same filter as GPU_PERSONAS_ALL
          // above, so index i of the filtered list always names the same GPU in
          // both the WebGL and the WebGPU answer.
          const WEBGPU_PERSONAS_ALL = [
            // Windows — NVIDIA
            { os: 'windows', vendor: 'nvidia', architecture: 'turing', device: '0x2184', description: 'NVIDIA GeForce GTX 1660' },
            { os: 'windows', vendor: 'nvidia', architecture: 'ampere', device: '0x2484', description: 'NVIDIA GeForce RTX 3060' },
            { os: 'windows', vendor: 'nvidia', architecture: 'ampere', device: '0x2486', description: 'NVIDIA GeForce RTX 3070' },
            { os: 'windows', vendor: 'nvidia', architecture: 'ampere', device: '0x2487', description: 'NVIDIA GeForce RTX 3080' },
            { os: 'windows', vendor: 'nvidia', architecture: 'ada-lovelace', device: '0x2684', description: 'NVIDIA GeForce RTX 4060' },
            // Windows — Intel
            { os: 'windows', vendor: 'intel', architecture: 'gen-9', device: '0x5917', description: 'Intel(R) UHD Graphics 620' },
            { os: 'windows', vendor: 'intel', architecture: 'xe-lp', device: '0x9a40', description: 'Intel(R) Iris(R) Xe Graphics' },
            // Windows — AMD
            { os: 'windows', vendor: 'amd', architecture: 'gcn-4', device: '0x67df', description: 'AMD Radeon RX 580' },
            { os: 'windows', vendor: 'amd', architecture: 'rdna-2', device: '0x73ff', description: 'AMD Radeon RX 6600' },
            { os: 'windows', vendor: 'amd', architecture: 'rdna-2', device: '0x73df', description: 'AMD Radeon RX 6700 XT' },
            // macOS — Apple silicon
            { os: 'mac', vendor: 'apple', architecture: 'apple-m1', device: '0x0000', description: 'Apple M1' },
            { os: 'mac', vendor: 'apple', architecture: 'apple-m2', device: '0x0000', description: 'Apple M2' },
            { os: 'mac', vendor: 'apple', architecture: 'apple-m3', device: '0x0000', description: 'Apple M3' },
            { os: 'mac', vendor: 'apple', architecture: 'apple-m1-pro', device: '0x0000', description: 'Apple M1 Pro' },
            // macOS — Intel
            { os: 'mac', vendor: 'intel', architecture: 'gen-9', device: '0x5917', description: 'Intel Iris Plus Graphics 655' },
            // Linux — Mesa / OpenGL
            { os: 'linux', vendor: 'intel', architecture: 'gen-9', device: '0x5917', description: 'Intel(R) UHD Graphics 620 (CML GT2)' },
            { os: 'linux', vendor: 'intel', architecture: 'xe-lp', device: '0x9a40', description: 'Intel(R) Iris(R) Xe Graphics (DG1 GT1)' },
            { os: 'linux', vendor: 'amd', architecture: 'gcn-4', device: '0x67df', description: 'AMD Radeon RX 580 (POLARIS10)' },
            { os: 'linux', vendor: 'amd', architecture: 'rdna-2', device: '0x73ff', description: 'AMD Radeon RX 6600 (NAVI23)' },
            { os: 'linux', vendor: 'nvidia', architecture: 'turing', device: '0x2184', description: 'NVIDIA GeForce GTX 1660' }
          ];
          const WEBGPU_PERSONAS = WEBGPU_PERSONAS_ALL.filter((p) => p.os === personaOs);
          const webgpuPersona = WEBGPU_PERSONAS[
            hashString(seed + ':gpu') % WEBGPU_PERSONAS.length];

          // The adapter instance is keyed in a WeakMap and the spoof happens in
          // the prototype getter, so no own property ever appears on the adapter
          // (Object.getOwnPropertyNames(adapter) must stay as native as it was).
          //
          // IMP-17: `info` used to answer an object LITERAL with four own
          // enumerable properties and `Object.prototype` as its prototype, so
          // three one-line probes separated a shimmed adapter from a real one:
          //   Object.getPrototypeOf(a.info) === GPUAdapterInfo.prototype
          //   a.info instanceof GPUAdapterInfo
          //   Object.getOwnPropertyNames(a.info).length === 0
          // all answered the wrong way. The real interface keeps its four
          // readings behind PROTOTYPE accessors backed by internal slots, so the
          // masked info object is now created from that prototype and the values
          // travel in a WeakMap read by the patched getters - the
          // `precisionShadows` pattern above. An adapter this hook did not tag
          // returns the native object untouched.
          const adapterInfoProto = (window as any).GPUAdapterInfo &&
            (window as any).GPUAdapterInfo.prototype;
          const adapterInfoShadows = new WeakMap();
          // BUG-26: newer Chromium adds attributes to GPUAdapterInfo.prototype
          // (isFallbackAdapter, subgroupMinSize, subgroupMaxSize,
          // subgroupMatrixConfigs, ...). Shadow EVERY own accessor the realm
          // has, not just the four legacy readings: reading an unshadowed one
          // on the slotless info object threw Illegal invocation where a real
          // adapter answers a value. Values the persona cannot derive use
          // plausible desktop defaults, and a future accessor gets a safe
          // undefined instead of throwing.
          const GPU_INFO_DEFAULTS: Record<string, any> = {
            isFallbackAdapter: false,
            subgroupMinSize: 4,
            subgroupMaxSize: 128,
            subgroupMatrixConfigs: Object.freeze([])
          };
          const adapterInfoKeys: string[] = [];
          if (adapterInfoProto) {
            const ownKeys = Object.getOwnPropertyNames(adapterInfoProto);
            for (const key of ownKeys) {
              try {
                const infoDesc = Object.getOwnPropertyDescriptor(adapterInfoProto, key);
                if (!infoDesc || typeof infoDesc.get !== 'function') continue;
                adapterInfoKeys.push(key);
                Object.defineProperty(adapterInfoProto, key, {
                  get: function () {
                    const held = adapterInfoShadows.get(this);
                    if (held && Object.prototype.hasOwnProperty.call(held, key)) {
                      return held[key];
                    }
                    return infoDesc!.get!.call(this);
                  },
                  // Keep the native descriptor flags: IDL attributes on a
                  // prototype are enumerable and configurable.
                  enumerable: infoDesc.enumerable,
                  configurable: true
                });
              } catch (_) { /* a locked prototype leaves the value real */ }
            }
          }
          const adapterPersona = new WeakMap();
          // BUG-06: WebGPU declares `[SameObject] readonly attribute
          // GPUAdapterInfo info`, so `a.info === a.info` is true in a clean
          // Chrome. Every read here used to build a NEW
          // `Object.create(adapterInfoProto)`, so the identity was false - a
          // one-expression detector on a surface this block exists to hide -
          // and the native getter was re-invoked per read for nothing. The
          // masked object is built once per adapter, exactly like
          // `navigator.plugins`/`userAgentData` (P1 identity stability), and
          // the native getter is read only on the first call.
          const adapterInfoCache = new WeakMap();
          const origInfoDesc = Object.getOwnPropertyDescriptor(GPUAdapterCtor.prototype, 'info') as (PropertyDescriptor & { get: () => any }) | undefined;
          if (origInfoDesc && typeof origInfoDesc.get === 'function') {
            Object.defineProperty(GPUAdapterCtor.prototype, 'info', {
              get: function () {
                const cached = adapterInfoCache.get(this);
                if (cached) return cached;
                const real = origInfoDesc.get.call(this);
                const persona = adapterPersona.get(this);
                if (!persona) return real;
                // A realm with no GPUAdapterInfo at all has no prototype to
                // hide behind: the literal is the only shape left, and a
                // plausible value still beats an unspoofed read.
                let out;
                if (!adapterInfoProto) {
                  out = {
                    vendor: persona.vendor,
                    architecture: persona.architecture,
                    device: persona.device,
                    description: persona.description,
                    isFallbackAdapter: false,
                    subgroupMinSize: 4,
                    subgroupMaxSize: 128,
                    subgroupMatrixConfigs: Object.freeze([])
                  };
                } else {
                  out = Object.create(adapterInfoProto);
                  const shadow: Record<string, any> = {
                    vendor: persona.vendor,
                    architecture: persona.architecture,
                    device: persona.device,
                    description: persona.description
                  };
                  for (const key of adapterInfoKeys) {
                    if (Object.prototype.hasOwnProperty.call(shadow, key)) continue;
                    shadow[key] = Object.prototype.hasOwnProperty.call(GPU_INFO_DEFAULTS, key)
                      ? GPU_INFO_DEFAULTS[key] : undefined;
                  }
                  adapterInfoShadows.set(out, shadow);
                }
                try { adapterInfoCache.set(this, out); } catch (_) { /* a frozen adapter: identity cannot be cached */ }
                return out;
              },
              enumerable: nativeEnumerable(GPUAdapterCtor.prototype, 'info'),
              configurable: true
            });
          }

          const origRequestAdapter = gpu.requestAdapter;
          const tagAdapter = function (adapter) {
            if (adapter && typeof adapter === 'object') {
              try { adapterPersona.set(adapter, webgpuPersona); } catch (_) { /* ignore */ }
            }
            return adapter;
          };
          // SHAPE-03: this was a member-expression assignment on the instance
          // (`gpu.requestAdapter = …`), which creates an own **enumerable**
          // property, while Chromium keeps `requestAdapter` on `GPU.prototype`
          // and a page reads `Object.getOwnPropertyNames(navigator.gpu) === []`.
          // It also broke `navigator.gpu.requestAdapter ===
          // GPU.prototype.requestAdapter`. The block above already states that no
          // own property may ever appear on this surface, so use the shared
          // helper and leave the method native if the define is refused.
          const requestAdapterInstalled = defineProtoMethod(gpu, 'requestAdapter', function () {
            const result = origRequestAdapter.apply(this, arguments);
            // requestAdapter returns a promise; a non-promise result is only
            // possible in a stub environment, so pass it through either way.
            if (result && typeof result.then === 'function') {
              return result.then(tagAdapter);
            }
            return tagAdapter(result);
          });
          if (!requestAdapterInstalled) {
            log('[shapeshift][page][webgpu] Could not patch requestAdapter - left native');
          }
        }

        log('[shapeshift][page][webgpu] Hooks installed');
      } catch (e) {
        failSurface('webgpu', e);
      }
    }

    // ========================================================================
    // AUDIO HOOKS
    // ========================================================================
    // FEAT-1: check new enableAudioProtection first, fall back to legacy flag.
    if (config.enableAudioProtection) {
      try {
        const audioNoiseStrength = config.audioNoiseStrength ?? 1e-7;
        const AudioContext = window.AudioContext || window.webkitAudioContext;

        if (AudioContext) {
          const audioSeed = seed >>> 0;
          const origGetChannelData = AudioBuffer.prototype.getChannelData;
          // ORACLE-06: captured before either copy method is replaced, so the
          // argument-validation path can still defer to the native method.
          const origCopyFromChannel = AudioBuffer.prototype.copyFromChannel;
          const origCopyToChannel = AudioBuffer.prototype.copyToChannel;
          // B3: the native call returns the buffer's LIVE Float32Array, and
          // writing into it is the documented way to fill an AudioBuffer. This
          // shim used to hand back a fresh copy, so `buf.getChannelData(0).set(…)`
          // and `arr[i] = v` silently did nothing - pages that *generate* audio
          // (synths, impulse responses, worklet feeds) got silence - and
          // `a === b.getChannelData(0)`, true natively, was false here: a
          // one-line oracle. Keep the live array and perturb on READ instead, so
          // writes reach the real buffer while reads stay spoofed.
          //
          // B3 (parity): the noise is folded from the per-index state
          // `fold(prefix, i)` - the same formula hooks_audio.js already uses -
          // instead of a chained fold, which disagreed with the ISOLATED world
          // for every index after 0.
          // BUG-08 (bypass): the noise only applied to integer-index reads and
          // every other property was bound to the RAW array:
          //   const value = target[prop];
          //   return typeof value === 'function' ? value.bind(target) : value;
          // so `[...view]`, `Float32Array.from(view)`, `new Float32Array(view)`,
          // `view.subarray()`, `view.slice()` and `view.forEach()` all returned
          // UN-noised samples - the whole audio surface was defeated by two
          // lines. Symmetrically, `view[i] = v; view[i] === v` was false (true on
          // a real Float32Array) because reads added noise unconditionally.
          //
          // Every path that reads element values now goes through the same
          // per-index read: the iterator, values/entries, forEach, at, subarray,
          // slice and a noised snapshot for the array-producing methods
          // (map/filter/join/includes/...). Page writes are tracked per ABSOLUTE
          // index in one bitmap shared with every subarray view, so a written
          // index reads back exactly what was written - and is visible through
          // the parent view, native aliasing included - while every untouched
          // index stays noised.
          //
          // The noise is still a pure per-index fold, so nothing here drifts
          // between two reads of the same sample.
          //
          // IMP-37: that fold used to build `String(index)` and hash it for
          // EVERY sample - 1024..32768 elements per analyser array, at visualiser
          // frame rates, in the page's thread. The prefix is constant per
          // channel, so 256 noise points are derived from it once and a fixed
          // integer mix picks the slot: the value stays a pure function of
          // (seed, channel, absolute index) with no per-sample allocation.
          function audioNoiseTable (prefixState, scale, suffix) {
            const table = new Float64Array(256);
            for (let i = 0; i < 256; i++) {
              table[i] =
                ((fnvUpdate(prefixState, i + suffix) / 4294967296) - 0.5) * scale;
            }
            return table;
          }
          function audioTableNoise (table, index) {
            return table[lowbias32(index) & 0xff];
          }
          // BUG-21: WebIDL converts every channel/offset argument to an
          // unsigned long before the native call. `getChannelData('0')` and
          // `getChannelData(0)` therefore name the same channel, and a negative
          // offset WRAPS (`-1` -> 4294967295) rather than meaning "from the
          // start" - verified against Chromium: both copy methods accept a
          // negative start and copy zero samples, they do not throw. Unary plus
          // keeps the native Symbol/BigInt TypeError.
          function toUnsignedLong (value) {
            return (+value) >>> 0;
          }
          function toIntegerOffset (value, fallback) {
            if (value === undefined) return fallback;
            const n = +value;
            if (Number.isNaN(n)) return 0;
            if (!isFinite(n)) return n > 0 ? Infinity : -Infinity;
            return Math.trunc(n);
          }
          function relativeIndex (value, length, fallback) {
            const n = toIntegerOffset(value, fallback);
            if (n === -Infinity) return 0;
            if (n < 0) return Math.max(length + n, 0);
            return Math.min(n, length);
          }
          // BUG-21: `instanceof Float32Array` is realm-bound, so a destination
          // view created by a same-origin iframe failed the check and the raw
          // native copy ran. The %TypedArray% toStringTag getter performs the
          // real brand check, which a cross-realm view passes.
          const typedArrayProto = Object.getPrototypeOf(Float32Array.prototype);
          const typedArrayTagDesc = Object.getOwnPropertyDescriptor(
            typedArrayProto, Symbol.toStringTag);
          const typedArrayTagGetter = typedArrayTagDesc && typedArrayTagDesc.get;
          function isFloat32Array (value) {
            try {
              return !!typedArrayTagGetter && typedArrayTagGetter.call(value) === 'Float32Array';
            } catch (_) {
              return false;
            }
          }
          function makeNativeMethod (name, impl, nativeLength) {
            const fn = nativeShapedMember(name, impl, 'method');
            try {
              Object.defineProperty(fn, 'length', {
                value: typeof nativeLength === 'number' ? nativeLength : fn.length,
                configurable: true
              });
            } catch (_) { /* frozen function object: the shape is already native */ }
            registerNative(null, name, fn);
            return fn;
          }
          // IMP-01: every helper the `get` trap needs is hoisted to THIS scope,
          // so a property read of the view allocates nothing. They used to be
          // declared inside the trap, which re-created five closures on every
          // read - per sample of a 1024..32768-element `getChannelData()`
          // baseline pass, hundreds of thousands of allocations per visualiser
          // frame, on the page's thread. The mutable per-view state (the live
          // target and the cached snapshot) lives in one small `ctx` object the
          // helpers close over; `target`/`writtenFlags`/`base` are read off it,
          // exactly as the trap's own parameters read before.
          const CHANNEL_WRITE_METHODS = ['set', 'fill', 'copyWithin', 'reverse', 'sort'];
          const makeChannelHandler = function (writtenFlags, base, noiseTable) {
            // `target` is only known inside the traps (the proxy target is the
            // live array), so each trap records it here before it calls a
            // hoisted helper - that one assignment is what buys the hoisting.
            const ctx: any = { target: null, snapshot: null };
            const noiseAt = function (idx) {
              return audioTableNoise(noiseTable, idx);
            };
            // GAP-03: one definition of "what does sample i read as", shared by
            // `get` and by `getOwnPropertyDescriptor`. Without the second reader
            // the descriptor path fell through to the target and handed back the
            // RAW sample: `Object.getOwnPropertyDescriptor(view, 7).value` (and
            // `.getOwnPropertyDescriptors`, and `Reflect.getOwnPropertyDescriptor`)
            // recovered the real buffer in one call while every `view[i]` read was
            // noised. The same helper keeps the two paths from drifting.
            const readSample = function (target, idx) {
              const absolute = base + idx;
              if (writtenFlags[absolute]) return target[idx];
              // A native Float32Array read is a float32 value; returning the
              // float64 sum made `v[0] === Math.fround(v[0])` false - BUG-22.
              return Math.fround(target[idx] + noiseAt(absolute));
            };
            const readIndex = function (idx) {
              return readSample(ctx.target, idx);
            };
            const readSnapshot = function () {
              if (ctx.snapshot) return ctx.snapshot;
              const target = ctx.target;
              const out = new Float32Array(target.length);
              for (let i = 0; i < out.length; i++) out[i] = readSample(target, i);
              ctx.snapshot = out;
              return out;
            };
            const markRange = function (start, end) {
              const target = ctx.target;
              const from = Math.max(0, Math.min(target.length,
                typeof start === 'number' ? start : 0));
              const to = Math.min(target.length, end === undefined
                ? target.length : (typeof end === 'number' ? end : 0));
              for (let i = from; i < to; i++) writtenFlags[base + i] = 1;
              ctx.snapshot = null;
            };
            const markWritten = function (prop, args) {
              const target = ctx.target;
              if (prop === 'set') {
                const src = args[0];
                const offset = toIntegerOffset(args[1], 0);
                const count = src && typeof src.length === 'number' ? src.length : 0;
                markRange(offset, offset + count);
              } else if (prop === 'fill') {
                // BUG-21: negative fill bounds are relative to the end and are
                // clamped into [0, length] - the old `| 0` turned -1 into -1
                // and marked nothing, leaving filled samples raw.
                const start = relativeIndex(args[1], target.length, 0);
                const end = relativeIndex(args[2], target.length, target.length);
                if (end > start) markRange(start, end);
              }
            };
            const iteratorFor = function (entries) {
              let i = 0;
              const target = ctx.target;
              const iterator = {
                next: function () {
                  if (i >= target.length) return { value: undefined, done: true };
                  const index = i++;
                  return {
                    value: entries ? [index, readIndex(index)] : readIndex(index),
                    done: false
                  };
                }
              };
              iterator[Symbol.iterator] = function () { return iterator; };
              return iterator;
            };
            // BUG-22: every member the proxy hands out is hoisted once per
            // view, named and arity-shaped like the native operation, and
            // registered with the toString guard. A fresh anonymous closure per
            // read made `view.forEach === view.forEach` false, named it
            // `…Impl`, and printed the shim body.
            const methodCache = new Map();
            const nativeMethodFor = function (name, impl, nativeLength) {
              let fn = methodCache.get(name);
              if (!fn) {
                fn = makeNativeMethod(name, impl, nativeLength);
                methodCache.set(name, fn);
              }
              return fn;
            };
            const valuesIterator = makeNativeMethod(
              'values', function () { return iteratorFor(false); }, 0);
            const entriesIterator = makeNativeMethod(
              'entries', function () { return iteratorFor(true); }, 0);
            const keysIterator = makeNativeMethod(
              'keys', function () { return ctx.target.keys(); }, 0);
            const forEachImpl = makeNativeMethod(
              'forEach', function (callback, thisArg) {
                const target = ctx.target;
                for (let i = 0; i < target.length; i++) {
                  callback.call(thisArg, readIndex(i), i, handler.view || target);
                }
              }, 1);
            const atImpl = makeNativeMethod(
              'at', function (index) {
                const target = ctx.target;
                const i = index < 0 ? target.length + index : index;
                return i < 0 || i >= target.length ? undefined : readIndex(i);
              }, 1);
            const sliceImpl = makeNativeMethod(
              'slice', function (begin, end) {
                return readSnapshot().slice(begin, end);
              }, 2);
            const subarrayImpl = makeNativeMethod(
              'subarray', function (begin, end) {
                const target = ctx.target;
                const from = begin === undefined ? 0 : begin < 0
                  ? Math.max(target.length + begin, 0) : Math.min(begin, target.length);
                const to = end === undefined ? target.length : end < 0
                  ? Math.max(target.length + end, 0) : Math.min(end, target.length);
                const stop = Math.max(from, to);
                // A native subarray shares memory, so writes through it must
                // reach the buffer: wrap the live sub-view with the same
                // write bitmap and an absolute noise offset.
                const subHandler =
                  makeChannelHandler(writtenFlags, base + from, noiseTable);
                const subView = new Proxy(target.subarray(from, stop), subHandler);
                subHandler.view = subView;
                return subView;
              }, 2);
            const commitSnapshotRange = function (from, to) {
              const target = ctx.target;
              const snap = ctx.snapshot;
              if (!snap || to <= from) return;
              for (let i = from; i < to; i++) target[i] = snap[i];
              markRange(from, to);
            };
            // BUG-21: reordering used to run on the RAW array and mark the whole
            // channel "written", so sort()/reverse()/copyWithin() handed the page
            // every untouched raw sample - even the no-op `copyWithin(0,0,0)`
            // revealed all of them. Reorder the noised view and commit only the
            // destination range.
            const copyWithinImpl = makeNativeMethod(
              'copyWithin', function (targetIndex, startIndex, endIndex) {
                const target = ctx.target;
                const snap = readSnapshot();
                Float32Array.prototype.copyWithin.apply(snap, arguments);
                const length = target.length;
                const rel = function (value, fallback) {
                  const n = toIntegerOffset(value, fallback);
                  if (n === -Infinity) return 0;
                  if (n < 0) return Math.max(length + n, 0);
                  return Math.min(n, length);
                };
                const to = rel(targetIndex, 0);
                const from = rel(startIndex, 0);
                const end = rel(endIndex, length);
                const count = Math.max(0, Math.min(end - from, length - to));
                commitSnapshotRange(to, to + count);
                return handler.view || target;
              }, 2);
            const reverseImpl = makeNativeMethod(
              'reverse', function () {
                const target = ctx.target;
                const snap = readSnapshot();
                Float32Array.prototype.reverse.apply(snap, arguments);
                commitSnapshotRange(0, target.length);
                return handler.view || target;
              }, 0);
            const sortImpl = makeNativeMethod(
              'sort', function (_compareFn) {
                const target = ctx.target;
                const snap = readSnapshot();
                Float32Array.prototype.sort.apply(snap, arguments);
                commitSnapshotRange(0, target.length);
                return handler.view || target;
              }, 1);
            const handler: any = {
              getOwnPropertyDescriptor: function (target, prop) {
                ctx.target = target;
                // Canonical indices are the samples; `length`/`byteOffset`/
                // `buffer` and the Symbol keys keep the native descriptor, so
                // `Object.keys(view)` and `view.length` stay untouched.
                if (typeof prop === 'string') {
                  const idx = prop as any >>> 0;
                  if (String(idx) === prop && idx < target.length) {
                    return {
                      value: readSample(target, idx),
                      writable: true,
                      enumerable: true,
                      configurable: true
                    };
                  }
                }
                return Reflect.getOwnPropertyDescriptor(target, prop);
              },
              get: function (target, prop) {
                ctx.target = target;
                if (typeof prop === 'string') {
                  const idx = prop as any >>> 0;
                  // Only canonical integer indices are samples; `length`,
                  // `byteOffset`, `buffer` and the Symbol keys are not.
                  if (String(idx) === prop && idx < target.length) return readIndex(idx);
                }
                // BUG-22: `constructor` is a function, so the old fallthrough
                // wrapped it in a snapshot-bound shim; native returns the real
                // constructor.
                if (prop === 'constructor') return target.constructor;
                if (prop === Symbol.iterator || prop === 'values') return valuesIterator;
                // ORACLE-06: `new Float32Array(buf.getChannelData(0).buffer)`
                // was the whole bypass - `.buffer` fell through to the RAW
                // ArrayBuffer, so two lines recovered the exact real samples
                // the per-index read had just noised. Hand back the noised
                // snapshot's buffer instead: it is cached with the snapshot, so
                // `view.buffer === view.buffer` (true natively) stays true, and
                // every element of it is the same noised value `view[i]` reads.
                if (prop === 'buffer') return readSnapshot().buffer;
                // Keys are indices, never sample values: nothing to noise.
                if (prop === 'keys') return keysIterator;
                if (prop === 'entries') return entriesIterator;
                if (prop === 'forEach') return forEachImpl;
                if (prop === 'at') return atImpl;
                if (prop === 'subarray') return subarrayImpl;
                if (prop === 'slice') return sliceImpl;
                const value = target[prop];
                if (typeof value !== 'function') return value;
                if (CHANNEL_WRITE_METHODS.indexOf(prop) !== -1) {
                  if (prop === 'copyWithin') return copyWithinImpl;
                  if (prop === 'reverse') return reverseImpl;
                  if (prop === 'sort') return sortImpl;
                  return nativeMethodFor(prop, function () {
                    const result = value.apply(target, arguments);
                    markWritten(prop, arguments);
                    // The mutating methods return the array itself natively;
                    // hand back the proxy so chaining keeps the noised view.
                    return result === target ? (handler.view || target) : result;
                  }, value.length);
                }
                // Everything else (map/filter/reduce/join/includes/indexOf/
                // some/every/find/toLocaleString/...) reads element values, so it
                // runs against the noised snapshot instead of the raw view.
                return nativeMethodFor(prop, function () {
                  return value.apply(readSnapshot(), arguments);
                }, value.length);
              },
              set: function (target, prop, value) {
                ctx.target = target;
                if (typeof prop === 'string') {
                  const idx = prop as any >>> 0;
                  if (String(idx) === prop && idx < target.length) {
                    writtenFlags[base + idx] = 1;
                    ctx.snapshot = null;
                  }
                }
                target[prop] = value;
                return true;
              },
              // BUG-15: only get/getOwnPropertyDescriptor/set were defined, so a
              // write through `Object.defineProperty(view, 7, {value: 5})` reached
              // the Float32Array through the DEFAULT [[DefineOwnProperty]] trap
              // without setting `writtenFlags`, and `view[7]` then read `5 + noise`
              // - which broke this proxy's own contract ("a written index reads
              // back exactly what was written") through a two-line probe.
              // Deleting an index has the mirror problem: the sample is still
              // marked written, so the deleted slot reads through the stale flag.
              // Both are routed through the same `markRange` bookkeeping the set
              // trap uses.
              defineProperty: function (target, prop, descriptor) {
                ctx.target = target;
                const isIndex = typeof prop === 'string' && String((prop as any) >>> 0) === prop &&
                  ((prop as any) >>> 0) < target.length;
                const wroteValue = isIndex && !!descriptor &&
                  Object.prototype.hasOwnProperty.call(descriptor, 'value');
                const defined = Reflect.defineProperty(target, prop, descriptor);
                // Only a define that actually WROTE a value marks the sample:
                // `Object.defineProperty(view, 7, {writable: true})` on its own
                // keeps the raw sample, and marking it would hand that sample
                // back un-noised.
                if (defined && wroteValue) markRange((prop as any) >>> 0, ((prop as any) >>> 0) + 1);
                return defined;
              },
              deleteProperty: function (target, prop) {
                ctx.target = target;
                const isIndex = typeof prop === 'string' && String((prop as any) >>> 0) === prop &&
                  ((prop as any) >>> 0) < target.length;
                const deleted = Reflect.deleteProperty(target, prop);
                // A typed-array element is NOT deletable, so this is normally
                // `false` and nothing was removed: marking the range anyway would
                // hand the page the RAW sample for an element that still exists.
                // The bitmap is cleared only when the engine really dropped it.
                if (deleted && isIndex) markRange((prop as any) >>> 0, ((prop as any) >>> 0) + 1);
                return deleted;
              }
            };
            return handler;
          };
          const channelViews = new WeakMap();
          // The noised view for (buffer, channel) is built once and cached, so
          // every path that hands samples out - getChannelData,
          // copyFromChannel, .buffer - reads the SAME per-index noise instead
          // of each one growing its own.
          function channelViewFor (buffer, ch) {
            const live = origGetChannelData.call(buffer, ch);
            let perBuffer = channelViews.get(buffer);
            if (!perBuffer) {
              perBuffer = new Map();
              channelViews.set(buffer, perBuffer);
            }
            const cached = perBuffer.get(ch);
            // Identity is stable across calls (the proxy is cached), so the
            // `x === x` native contract holds, and re-wrapping is skipped.
            if (cached && cached.source === live) return cached.view;
            const prefixState = fnvUpdate(FNV_OFFSET, String(audioSeed) + ':audio:ch:' + ch + ':');
            // IMP-37: the 256 noise points for this channel, derived once per
            // view and shared with every subarray of it.
            const noiseTable = audioNoiseTable(prefixState, audioNoiseStrength, '');
            const channelHandler =
              makeChannelHandler(new Uint8Array(live.length), 0, noiseTable);
            const view = new Proxy(live, channelHandler);
            channelHandler.view = view;
            perBuffer.set(ch, { source: live, view: view });
            return view;
          }
          // GAP-08: the IDL arity is measured, not guessed - `getChannelData` is
          // 1, `copyFromChannel` / `copyToChannel` are 2 (`startInChannel` has a
          // default, so it does not count). The old copies declared 3 and 2
          // parameters respectively and swallowed calls the native rejects:
          // `getChannelData()` returned channel 0 here and throws TypeError
          // natively. Delegate the zero-argument call so the native error stands.
          AudioBuffer.prototype.getChannelData = function(channel) {
            bumpStat('audioCalls');
            // BUG-28: forward the zero-argument call so the native TypeError
            // stands instead of answering channel 0.
            if (arguments.length === 0) return origGetChannelData.apply(this, arguments);
            // BUG-21: coerce the channel key once (unsigned long), so "0" and 0
            // share one cached proxy, one write bitmap and one noise stream.
            return channelViewFor(this, toUnsignedLong(channel));
          };

          // ORACLE-06 (the other two bypasses): copyFromChannel() reads the
          // RAW sample through the native method, and copyToChannel() writes
          // through it, so a page could mix a noised read and an un-noised one
          // on one buffer and recover the delta - which IS the noise. Both are
          // routed through the same cached view now: copyFromChannel fills the
          // caller's array from the noised read, and copyToChannel writes the
          // live buffer through the view so the written range reads back
          // exactly what was copied (native write-then-read behaviour, still
          // visible through the parent view).
          if (AudioBuffer.prototype.copyFromChannel) {
            // GAP-08: arity 2, like the IDL. `startInChannel` is read from
            // `arguments[2]` so the optional argument keeps working without
            // widening the declared arity, and a destination that is not a
            // Float32Array is handed to the native method - `copyFromChannel(
            // {length: 1}, 0)` must throw TypeError, not quietly succeed.
            AudioBuffer.prototype.copyFromChannel = function(destination, channelNumber) {
              bumpStat('audioCalls');
              if (arguments.length < 2 || !isFloat32Array(destination)) {
                return origCopyFromChannel.apply(this, arguments);
              }
              const view = channelViewFor(this, toUnsignedLong(channelNumber));
              // BUG-21: `startInChannel` is an unsigned long. A negative value
              // wraps to a huge offset and copies zero samples (verified in
              // Chromium); clamping it to 0 copied the WRONG samples, and a
              // negative offset must not throw where native succeeds.
              const start = arguments[2] === undefined ? 0 : toUnsignedLong(arguments[2]);
              const count = Math.max(0, Math.min(destination.length, view.length - start));
              for (let i = 0; i < count; i++) destination[i] = view[start + i];
              return undefined;
            };
          }
          if (AudioBuffer.prototype.copyToChannel && origCopyToChannel) {
            // GAP-08: arity 2, and the optional start offset comes from
            // `arguments[2]`.
            AudioBuffer.prototype.copyToChannel = function(source, channelNumber) {
              bumpStat('audioCalls');
              if (arguments.length < 2 || !isFloat32Array(source)) {
                return origCopyToChannel.apply(this, arguments);
              }
              const view = channelViewFor(this, toUnsignedLong(channelNumber));
              // BUG-21: native bounds semantics. An offset past the end is a
              // successful no-op (the old `view.set` threw RangeError), a
              // negative offset wraps unsigned and also copies nothing, and a
              // source longer than the remaining space copies only what fits.
              const start = arguments[2] === undefined ? 0 : toUnsignedLong(arguments[2]);
              if (start >= view.length) return undefined;
              const count = Math.min(source.length, view.length - start);
              if (count > 0) {
                const slice = count === source.length ? source : source.subarray(0, count);
                // `view.set` writes the live buffer and marks exactly the
                // copied range written, so those samples read back un-noised
                // while every untouched index stays noised.
                view.set(slice, start);
              }
              return undefined;
            };
          }

          // P2: getChannelData is not how real audio fingerprints are taken.
          // AnalyserNode frequency data is, and it was unprotected. The API
          // writes INTO the caller's array, so mutating in place here is the
          // contract, not a leaked side effect.
          const analyserProto = window.AnalyserNode && window.AnalyserNode.prototype;
          if (analyserProto && analyserProto.getFloatFrequencyData) {
            const origFloatFreq = analyserProto.getFloatFrequencyData;
            const origByteFreq = analyserProto.getByteFrequencyData;
            // IMP-37: both analyser arrays are noised from a 256-entry table
            // derived once from the constant ':audio:float:' / ':audio:byte:'
            // prefix, so a 32768-point FFT read no longer builds a string and
            // folds it per sample. The value stays a pure function of
            // (seed, index) - two reads of the same array agree.
            const floatNoiseTable = audioNoiseTable(
              fnvUpdate(FNV_OFFSET, String(audioSeed) + ':audio:float:'),
              audioNoiseStrength, ':'
            );
            analyserProto.getFloatFrequencyData = function getFloatFrequencyData (array) {
              bumpStat('audioCalls');
              // BUG-28: forward verbatim so a zero-argument call throws like
              // the native method (required Float32Array parameter).
              origFloatFreq.apply(this, arguments);
              if (array && typeof array.length === 'number') {
                for (let i = 0; i < array.length; i++) {
                  array[i] += audioTableNoise(floatNoiseTable, i);
                }
              }
            };
            // IMP-37: same table for the byte array; the step is rounded and
            // clamped exactly as before, so only the noise source changed.
            const byteNoiseTable = audioNoiseTable(
              fnvUpdate(FNV_OFFSET, String(audioSeed) + ':audio:byte:'),
              1.5, ':'
            );
            if (typeof origByteFreq === 'function') {
              analyserProto.getByteFrequencyData = function getByteFrequencyData (array) {
                bumpStat('audioCalls');
                origByteFreq.apply(this, arguments);
                if (array && typeof array.length === 'number') {
                  for (let i = 0; i < array.length; i++) {
                    const step = Math.round(audioTableNoise(byteNoiseTable, i));
                    const next = array[i] + step;
                    array[i] = next < 0 ? 0 : (next > 255 ? 255 : next);
                  }
                }
              };
            }
            // FEAT-02: deterministic time-domain noise. The waveform the page
            // reads is the same audio signal as the frequency path, so leaving
            // it raw let a page recover the un-noised samples. Both tables use
            // the same 256-point derivation and lowbias32 index as the channel
            // and frequency paths; the ISOLATED mirror uses these exact keys.
            const timeFloatTable = audioNoiseTable(
              fnvUpdate(FNV_OFFSET, String(audioSeed) + ':audio:timefloat:'),
              audioNoiseStrength, ':'
            );
            const timeByteTable = audioNoiseTable(
              fnvUpdate(FNV_OFFSET, String(audioSeed) + ':audio:timebyte:'),
              1.5, ':'
            );
            if (typeof analyserProto.getFloatTimeDomainData === 'function') {
              const origFloatTime = analyserProto.getFloatTimeDomainData;
              analyserProto.getFloatTimeDomainData = function getFloatTimeDomainData (array) {
                bumpStat('audioCalls');
                origFloatTime.apply(this, arguments);
                if (array && typeof array.length === 'number') {
                  for (let i = 0; i < array.length; i++) {
                    const next = array[i] + audioTableNoise(timeFloatTable, i);
                    array[i] = next < -1 ? -1 : (next > 1 ? 1 : next);
                  }
                }
              };
            }
            if (typeof analyserProto.getByteTimeDomainData === 'function') {
              const origByteTime = analyserProto.getByteTimeDomainData;
              analyserProto.getByteTimeDomainData = function getByteTimeDomainData (array) {
                bumpStat('audioCalls');
                origByteTime.apply(this, arguments);
                if (array && typeof array.length === 'number') {
                  for (let i = 0; i < array.length; i++) {
                    const step = Math.round(audioTableNoise(timeByteTable, i));
                    const next = array[i] + step;
                    array[i] = next < 0 ? 0 : (next > 255 ? 255 : next);
                  }
                }
              };
            }
          }

          log('[shapeshift][page][audio] Hooks installed');
        }
      } catch (e) {
        failSurface('audio', e);
      }
    }

    // ========================================================================
    // FONT HOOKS (MAIN world)
    // ========================================================================
    if (config.enableFontProtection) {
      try {
        const fontSeed = seed >>> 0;
        const CanvasProto = CanvasRenderingContext2D.prototype;

        // FEAT-01 / ORACLE-14 (font-list masking): the installed-font list is
        // one of the most identifying surfaces left, and the two hooks below
        // disagreed with each other. `check()` flipped 10 % of the host's
        // answers absent -> present, so a macOS persona claimed `Segoe UI`
        // while `measureText` still measured the FALLBACK width for it - a
        // combination no real machine produces, and the disagreement itself is
        // the oracle. Instead of inventing fonts, the surfaces now report a
        // family only when the persona's own OS ships it. A family outside the
        // list is reported absent by `check()` and measures exactly like
        // `monospace`, so the two answers agree by construction.
        const FONT_FAMILIES = {
          windows: [
            'Arial', 'Arial Black', 'Bahnschrift', 'Calibri', 'Cambria', 'Cambria Math',
            'Candara', 'Comic Sans MS', 'Consolas', 'Constantia', 'Corbel', 'Courier New',
            'Ebrima', 'Franklin Gothic Medium', 'Gabriola', 'Gadugi', 'Georgia',
            'HoloLens MDL2 Assets', 'Impact', 'Ink Free', 'Javanese Text', 'Leelawadee UI',
            'Lucida Console', 'Lucida Sans Unicode', 'Malgun Gothic', 'Marlett',
            'Microsoft Himalaya', 'Microsoft JhengHei', 'Microsoft New Tai Lue',
            'Microsoft PhagsPa', 'Microsoft Sans Serif', 'Microsoft Tai Le',
            'Microsoft YaHei', 'Microsoft Yi Baiti', 'MingLiU-ExtB', 'Mongolian Baiti',
            'MS Gothic', 'MV Boli', 'Myanmar Text', 'Nirmala UI', 'Palatino Linotype',
            'Segoe MDL2 Assets', 'Segoe Print', 'Segoe Script', 'Segoe UI',
            'Segoe UI Emoji', 'Segoe UI Historic', 'Segoe UI Symbol', 'SimSun',
            'Sitka', 'Sylfaen', 'Symbol', 'Tahoma', 'Times New Roman', 'Trebuchet MS',
            'Verdana', 'Webdings', 'Wingdings', 'Yu Gothic'
          ],
          mac: [
            'American Typewriter', 'Andale Mono', 'Apple Chancery', 'Apple Color Emoji',
            'Apple SD Gothic Neo', 'Apple Symbols', 'AppleGothic', 'AppleMyungjo',
            'Arial', 'Arial Black', 'Arial Hebrew', 'Arial Narrow', 'Arial Rounded MT Bold',
            'Avenir', 'Avenir Next', 'Avenir Next Condensed', 'Baskerville', 'Big Caslon',
            'Bodoni 72', 'Bradley Hand', 'Brush Script MT', 'Chalkboard',
            'Chalkboard SE', 'Chalkduster', 'Cochin', 'Comic Sans MS', 'Copperplate',
            'Courier New', 'Didot', 'Futura', 'Geneva', 'Georgia', 'Gill Sans',
            'Helvetica', 'Helvetica Neue', 'Herculanum', 'Hoefler Text', 'Impact',
            'Lucida Grande', 'Luminari', 'Marker Felt', 'Menlo', 'Monaco',
            'Noteworthy', 'Optima', 'Palatino', 'Papyrus', 'Phosphate', 'Rockwell',
            'Savoye LET', 'SignPainter', 'Skia', 'Snell Roundhand', 'Tahoma',
            'Times New Roman', 'Trattatello', 'Trebuchet MS', 'Verdana',
            'Zapfino'
          ],
          linux: [
            'Bitstream Vera Sans', 'Cantarell', 'DejaVu Sans', 'DejaVu Sans Mono',
            'DejaVu Serif', 'Droid Sans', 'FreeMono', 'FreeSans', 'FreeSerif',
            'Liberation Mono', 'Liberation Sans', 'Liberation Serif', 'Nimbus Mono PS',
            'Nimbus Roman', 'Nimbus Sans', 'Noto Color Emoji', 'Noto Sans',
            'Noto Sans Mono', 'Noto Serif', 'Ubuntu', 'Ubuntu Condensed',
            'Ubuntu Mono'
          ]
        };
        // Generic families are CSS keywords, not installed fonts: every engine
        // resolves them, so they are never masked.
        const GENERIC_FAMILIES = new Set([
          'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy',
          'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded',
          'math', 'emoji', 'fangsong', 'inherit', 'initial', 'unset', 'revert'
        ]);
        // IP-35: the live tables are the ones core/shared-tables.js publishes on
        // `globalThis.ssSharedTables` (best-effort here - the manifest injects
        // this file alone), so the ISOLATED font hook and this copy index ONE
        // list. The literals above stay as the fallback and as the IMP-93 parity
        // block scripts/tests/hooks-shapes.ts compares.
        const fontTable = (ssSharedTables && ssSharedTables.fontFamilies) || FONT_FAMILIES;
        const GENERIC = new Set(
          (ssSharedTables && ssSharedTables.genericFamilies) || GENERIC_FAMILIES
        );
        const ALLOWED_FONTS = new Set();
        const OS_FONTS = fontTable[personaOs] || fontTable.windows;
        for (let i = 0; i < OS_FONTS.length; i++) {
          ALLOWED_FONTS.add(OS_FONTS[i].toLowerCase());
        }

        // Split a CSS `font` shorthand around the family list. The size/weight
        // prefix is kept verbatim so the substituted font is still valid CSS.
        function fontFamilyList (font) {
          const text = String(font || '');
          const match = FONT_SIZE_RE.exec(text);
          if (!match) return null;
          let prefix = text.slice(0, match.index + match[0].length);
          const rest = text.slice(match.index + match[0].length);
          // Everything after the size (optionally after `/line-height`) is the
          // family list.
          const slash = rest.indexOf('/');
          let familyPart = rest;
          const lineHeight = slash === -1 ? null : FONT_LINE_HEIGHT_RE.exec(rest);
          if (lineHeight) {
            prefix += lineHeight[0];
            familyPart = rest.slice(lineHeight[0].length);
          }
          else if (slash !== -1) familyPart = '';
          const families = familyPart.split(',').map((part) => {
            const trimmed = part.trim();
            if (trimmed.charAt(0) === '"' || trimmed.charAt(0) === "'") {
              return trimmed.slice(1, trimmed.charAt(trimmed.length - 1) === trimmed.charAt(0) ? -1 : undefined);
            }
            return trimmed;
          }).filter(Boolean);
          return { prefix: prefix, families: families };
        }

        // BUG-32: mask a stack only when NO candidate resolves first on the
        // persona. A generic keyword (`monospace`, `sans-serif`) or a family
        // the persona's OS actually ships is resolvable by the engine before
        // any later disallowed family, so `12px monospace, "Missing"` and
        // `20px Arial, "Segoe UI", sans-serif` must keep their native answer.
        // Only a stack whose every non-empty candidate is disallowed is masked.
        //
        // IMP-40: this used to re-parse the shorthand itself, so measureText
        // parsed `this.font` twice per call (once directly, once through here).
        // The family list is now passed in, and the caller parses once.
        function isMaskedFontList (families) {
          if (!families || families.length === 0) return false;
          let sawCandidate = false;
          for (let i = 0; i < families.length; i++) {
            const name = families[i].trim().toLowerCase();
            if (!name) continue;
            sawCandidate = true;
            if (GENERIC.has(name)) return false;
            if (ALLOWED_FONTS.has(name)) return false;
          }
          return sawCandidate;
        }
        // One switch for both font entry points below (measureText and check):
        // the two used to read the same expression twice.
        const maskFontList = !config.fonts || config.fonts.maskFontList !== false;
        if (CanvasProto.measureText) {
          const origMeasureText = CanvasProto.measureText;
          // Round 6 (H): this used to return a fabricated TextMetrics with
          // twelve OWN properties, so `Object.getOwnPropertyNames(
          // ctx.measureText('x')).length === 0` - true natively - became an
          // oracle. It also applied +-1 % width noise that hooks_fonts.js
          // deliberately refuses ("noise made measureText() disagree with a real
          // device"), so the same call answered two widths depending on the
          // world. Return the native metrics and only count the read - except
          // for a masked family, which is measured through the substitute
          // (FEAT-01) so the width agrees with check() instead of leaking a font
          // the persona's OS does not ship.
          CanvasProto.measureText = function measureText (_text) {
            // P2 4.4: the ISOLATED font hook counted fontReads, but measureText
            // is only ever observed here, so the counter never moved. Report it.
            bumpStat('fontReads');
            // IMP-40: the shorthand is parsed once and the family list is
            // reused, instead of once here and once inside the mask check.
            const parsed = maskFontList ? fontFamilyList(this.font) : null;
            if (parsed && isMaskedFontList(parsed.families)) {
              // Re-measure through the fallback with the ORIGINAL font
              // restored afterwards: the context is shared page state, so
              // leaving the substitute in place would corrupt later draws.
              const original = this.font;
              try {
                this.font = parsed.prefix + ' monospace';
                // BUG-28: forward the argument list verbatim so a zero-argument
                // call throws the native required-argument TypeError.
                return origMeasureText.apply(this, arguments);
              } catch (_) {
                /* fall through to the native measurement */
              } finally {
                try { this.font = original; } catch (_) { /* ignore */ }
              }
            }
            return origMeasureText.apply(this, arguments);
          };
        }

        if (document.fonts && document.fonts.check) {
          const origCheck = document.fonts.check;
          // Round 6 (D): same own-enumerable-property problem as navigator -
          // `Object.getOwnPropertyNames(document.fonts)` is [] natively.
          //
          // GAP-69: `check(font, text)` is defined on `FontFaceSet.prototype`
          // with `text` OPTIONAL (`optional DOMString text = " "`), so a native
          // reports `document.fonts.check.length === 1` and the instance owns
          // nothing at all. The two-parameter function below answered 2, which
          // is a one-expression arity tell beside the prototype's own
          // `[Symbol.iterator]` that this block already installs correctly.
          // Native arity, optional argument read from `arguments`, defined on
          // the prototype with the native `enumerable` flag.
          const fontsProtoForCheck = Object.getPrototypeOf(document.fonts);
          if (fontsProtoForCheck) {
            Object.defineProperty(fontsProtoForCheck, 'check', {
              value: function check (font) {
                bumpStat('fontReads');
                // BUG-28: `font` is required; a zero-argument call must throw
                // the native TypeError instead of being converted from
                // explicit undefined values.
                if (arguments.length === 0) return origCheck.apply(this, arguments);
                // FEAT-01: a family the persona's OS does not ship is reported
                // ABSENT - the same answer the substituted measurement gives. The
                // old 10 % false -> true flip is gone: it claimed a font whose
                // width was still the fallback width, which is exactly the
                // ORACLE-14 disagreement.
                if (maskFontList) {
                  const parsed = fontFamilyList(font);
                  if (parsed && isMaskedFontList(parsed.families)) return false;
                }
                return origCheck.apply(this, arguments);
              },
              writable: true,
              enumerable: nativeEnumerable(fontsProtoForCheck, 'check'),
              configurable: true
            });
          }
        }

        // P1 4.1: the ISOLATED font hook also shuffled `document.fonts`
        // iteration, but an ISOLATED patch is invisible to the page, so the
        // real order stayed readable. Patch the PROTOTYPE here (not the
        // instance) so no own symbol appears on document.fonts - the native
        // iterator lives on FontFaceSet.prototype, and a page that calls
        // Object.getOwnPropertySymbols(document.fonts) must still see [].
        // The live set is read on every iteration and permuted with the same
        // (seed, index, family) key as the ISOLATED copy, so the two worlds
        // agree and repeat iterations of an unchanged set are identical.
        if (document.fonts) {
          const FontFaceSetProto = Object.getPrototypeOf(document.fonts);
          const origFontsIterator = FontFaceSetProto && FontFaceSetProto[Symbol.iterator];
          if (origFontsIterator) {
            let fontIteratorProto = null;
            Object.defineProperty(FontFaceSetProto, Symbol.iterator, {
              // P2 5.3: named `values` exactly like the native accessor this
              // replaces, so the toString guard can answer the real
              // `function values() { [native code] }` shape instead of the
              // anonymous closure source.
              value: function values () {
                const realIterator = origFontsIterator.call(this);
                const live: any[] = Array.from(realIterator);
                if (!fontIteratorProto) {
                  try { fontIteratorProto = Object.getPrototypeOf(realIterator); } catch (_) { /* none */ }
                }
                for (let i = live.length - 1; i > 0; i--) {
                  const j = hashString(fontSeed + ':fontorder:' + i + ':' + live[i].family) % (i + 1);
                  const tmp = live[i]; live[i] = live[j]; live[j] = tmp;
                }
                // BUG-24: transplanting an Array Iterator onto
                // %FontFaceSetIteratorPrototype% made every `for...of` throw
                // Illegal invocation in real Chromium because the prototype's
                // `next` brand-checks internal slots an array iterator does not
                // have. Build a native-shaped iterable over the snapshot
                // instead: an object on the real iterator prototype (so
                // toStringTag and prototype identity look native), with its
                // own intercepted `next`/Symbol.iterator so no brand-checked
                // native method is ever invoked on it.
                let index = 0;
                const nextFn = nativeShapedMember('next', function () {
                  if (index >= live.length) return { value: undefined, done: true };
                  const value = live[index++];
                  return { value: value, done: false };
                }, 'method');
                registerNative(null, 'next', nextFn);
                let iteratorProxy = null;
                const selfFn = nativeShapedMember(Symbol.iterator, function values () {
                  return iteratorProxy;
                }, 'method');
                registerNative(null, Symbol.iterator, selfFn);
                const iteratorTarget = fontIteratorProto
                  ? Object.create(fontIteratorProto)
                  : {};
                const iteratorBoundMembers = new Map();
                iteratorProxy = new Proxy(iteratorTarget, {
                  get (target, prop) {
                    if (prop === 'next') return nextFn;
                    if (prop === Symbol.iterator) return selfFn;
                    const value = Reflect.get(target, prop, target);
                    return stableBoundMember(target, prop, value, iteratorBoundMembers);
                  }
                });
                return iteratorProxy;
              },
              writable: true,
              enumerable: nativeEnumerable(FontFaceSetProto, Symbol.iterator),
              configurable: true
            });
          }
        }

        log('[shapeshift][page][fonts] Hooks installed');
      } catch (e) {
        failSurface('fonts', e);
      }
    }

    // ========================================================================
    // WEBRTC HOOKS (MAIN world) - IP leak prevention, the highest-value surface
    // ========================================================================
    if (config.enableWebRTCProtection) {
      try {
        // P2 7.2: derive the policy with the same helper hooks_webrtc.js uses, so
        // the two worlds cannot disagree about which SDP rewrite is in force.
        const webrtcMode = modeFor(config.webrtc);
        const blockIPLeak = webrtcMode !== 'off';
        const forceRelay = webrtcMode === 'relay-only';
        // WebRTC uses seed-based hashes elsewhere; no dedicated seed var needed here.

        if (window.RTCPeerConnection) {
          const OrigRTCPeerConnection: any = window.RTCPeerConnection;

          function scrubSdp(sdp) {
            let out = sdp;
            if (blockIPLeak) {
              const kept: string[] = [];
              // P0: WebRTC SDP lines are CRLF-terminated, so split('\n') left a
              // trailing '\r' on every line and / typ host( |$)/ never matched -
              // host/srflx candidates leaked even though the hook claimed to
              // remove them. Split on CRLF and normalise the line first.
              const lines = out.split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (/^a=candidate:/.test(line) &&
                    (/ typ host( |$)/.test(line) || / typ srflx( |$)/.test(line))) continue;
                kept.push(line);
              }
              // B7: SDP is a CRLF format. Joining with '\n' stripped every '\r'
              // from the description the page then reads, which is both a
              // one-line oracle (`sdp.includes('\r\n')`) and a break for strict
              // line-based parsers. Re-emit CRLF so a scrubbed description is
              // shaped exactly like a native one.
              out = kept.join('\r\n');
            }
            // P0: the DTLS fingerprint and the ICE ufrag/pwd are part of the
            // cryptographic handshake. Rewriting them locally broke every real
            // peer connection while providing no privacy benefit (they are
            // per-session anyway, not per-device). The fingerprint also has to
            // stay consistent with the certificate the SDP is describing, so
            // leave the whole `m=`/`a=fingerprint`/`a=ice-*` block untouched.
            return out;
          }

          // A (round 6): scrubSdp only cleaned the SDP the page *reads*.
          // Candidate delivery and getStats were fully native, so
          //   pc.onicecandidate = (e) => e.candidate.candidate
          //   pc.getStats().then((r) => [...r.values()])
          // still handed the page `typ srflx … <public IP>` and
          // `local-candidate.address` while the SDP looked clean - the exact leak
          // this block exists to prevent, reachable in three lines.
          const HIDDEN_CANDIDATE_TYP = / typ (host|srflx)( |$)/;
          const OrigRTCIceCandidate = window.RTCIceCandidate;

          function maskIceCandidate(candidate) {
            if (!candidate || typeof candidate.candidate !== 'string') return candidate;
            if (!blockIPLeak || !HIDDEN_CANDIDATE_TYP.test(candidate.candidate)) return candidate;
            // Deliver an end-of-candidates marker instead of the real one: the
            // address never reaches the page, and the receiver still sees a
            // legal RTCIceCandidate rather than a missing event.
            if (typeof OrigRTCIceCandidate !== 'function') return candidate;
            try {
              return new OrigRTCIceCandidate({
                candidate: '',
                sdpMid: candidate.sdpMid,
                sdpMLineIndex: candidate.sdpMLineIndex,
                usernameFragment: candidate.usernameFragment
              });
            } catch (_) {
              return candidate;
            }
          }

          // Shadow the read-only `candidate` getter on the dispatched event so
          // every listener (ours and the page's) observes the masked value.
          //
          // BUG-07: this used to `Object.defineProperty(event, 'candidate', {
          // enumerable: true })`, i.e. it converted a prototype accessor into an
          // own enumerable DATA property. `Object.keys(event)` natively returns
          // [] for an RTCPeerConnectionIceEvent, so one call listed
          // `['candidate']` and named the extension. Store the masked value in a
          // WeakMap keyed by the event and answer from
          // RTCPeerConnectionIceEvent.prototype.candidate instead, so the event
          // instance keeps its empty own-property list.
          const maskedIceCandidates = new WeakMap();
          const IceEventCtor = window.RTCPeerConnectionIceEvent;
          const iceEventProto = IceEventCtor && IceEventCtor.prototype;
          const origCandidateDesc = iceEventProto
            ? Object.getOwnPropertyDescriptor(iceEventProto, 'candidate')
            : null;
          if (origCandidateDesc && typeof origCandidateDesc.get === 'function') {
            Object.defineProperty(iceEventProto, 'candidate', {
              get: function () {
                if (maskedIceCandidates.has(this)) return maskedIceCandidates.get(this);
                return origCandidateDesc!.get!.call(this);
              },
              enumerable: origCandidateDesc.enumerable,
              configurable: true
            });
          }
          function maskIceEvent(event) {
            if (!event || typeof event !== 'object' || !event.candidate) return event;
            const masked = maskIceCandidate(event.candidate);
            if (masked === event.candidate) return event;
            try {
              maskedIceCandidates.set(event, masked);
            } catch (_) { /* non-extensible event; the original stays */ }
            return event;
          }

          const MASKED_STATS_KEYS = ['address', 'ip', 'relatedAddress'];
          function maskStatsEntry(entry) {
            if (!entry || typeof entry !== 'object') return entry;
            let needs = false;
            for (let i = 0; i < MASKED_STATS_KEYS.length; i++) {
              const v = entry[MASKED_STATS_KEYS[i]];
              if (typeof v === 'string' && v && v !== '0.0.0.0' && v !== '::') { needs = true; break; }
            }
            if (!needs) return entry;
            const copy = {};
            for (const k in entry) copy[k] = entry[k];
            // Same shape, same types, no routable address.
            for (let i = 0; i < MASKED_STATS_KEYS.length; i++) {
              const k = MASKED_STATS_KEYS[i];
              if (typeof copy[k] === 'string') copy[k] = copy[k].indexOf(':') !== -1 ? '::' : '0.0.0.0';
            }
            return copy;
          }

          function maskStatsReport(report) {
            if (!report || typeof report !== 'object') return report;
            const collect = function (pairs) {
              const out: any[] = [];
              report.forEach(function (value, key) {
                out.push(pairs ? [key, maskStatsEntry(value)] : maskStatsEntry(value));
              });
              return out;
            };
            // IMP-18: every member used to be built INSIDE the get trap, so
            // `r.get === r.get` was false where a native RTCStatsReport keeps
            // one stable operation per name, and `String(r.get)` printed the
            // shim body. The five are hoisted once per report, named and
            // registered like every other patched native. `entries` and
            // `Symbol.iterator` are the SAME function, exactly as Map does.
            // IP-25: `forEach` passes the report ITSELF as the callback's third
            // argument, exactly as a native RTCStatsReport (and Map) does. The
            // shim dropped it, so a page that read `arguments[2] === report`
            // inside its own callback saw `undefined` - a one-expression tell on
            // the surface that exists to hide the machine. The proxy is declared
            // before the members and filled in below, so the member closes over
            // the object the page holds rather than the raw report.
            let statsProxy = null;
            const statsGet = function get (id) {
              return maskStatsEntry(report.get(id));
            };
            const statsForEach = function forEach (callback, thisArg) {
              return report.forEach(function (value, key) {
                return callback.call(thisArg, maskStatsEntry(value), key, statsProxy);
              });
            };
            const statsValues = function values () { return collect(false)[Symbol.iterator](); };
            const statsEntries = function entries () { return collect(true)[Symbol.iterator](); };
            registerNative(null, 'get', statsGet);
            registerNative(null, 'forEach', statsForEach);
            registerNative(null, 'values', statsValues);
            registerNative(null, 'entries', statsEntries);
            registerNative(null, Symbol.iterator, statsEntries);
            // The bound fallback is cached per name for the same reason: a
            // fresh `.bind(target)` per read made `r.anything === r.anything`
            // false and printed 'bound …'.
            const boundMembers = new Map();
            try {
              statsProxy = new Proxy(report, {
                get: function (target, prop) {
                  if (prop === 'get') return statsGet;
                  if (prop === 'forEach') return statsForEach;
                  if (prop === 'values') return statsValues;
                  if (prop === 'entries' || prop === Symbol.iterator) return statsEntries;
                  const value = target[prop];
                  return stableBoundMember(target, prop, value, boundMembers);
                }
              });
              return statsProxy;
            } catch (_) {
              return report;
            }
          }

          // E (round 6): these were own enumerable properties on every instance
          // (`pc.setLocalDescription = function …`), so
          // `Object.getOwnPropertyNames(pc).length === 0` - true for a native
          // connection - became an oracle, and `pc.addIceCandidate ===
          // RTCPeerConnection.prototype.addIceCandidate` turned false. Patch the
          // prototype once instead.
          const rtcpProto = OrigRTCPeerConnection.prototype;
          const origSetLocalDescription = rtcpProto.setLocalDescription;
          if (typeof origSetLocalDescription === 'function') {
            Object.defineProperty(rtcpProto, 'setLocalDescription', {
              // BUG-15: the IDL declares `setLocalDescription(optional
              // description)`, so the native `length` is 0 - a wrapper written
              // `function (description)` reports 1, which is a one-line arity
              // tell. Declare no parameters and read arguments[0].
              value: function () {
                const description = arguments[0];
                if (description && description.sdp) {
                  const modifiedSdp = scrubSdp(description.sdp);
                  let desc;
                  try {
                    desc = new RTCSessionDescription({ type: description.type, sdp: modifiedSdp });
                  } catch (_) {
                    desc = { type: description.type, sdp: modifiedSdp };
                  }
                  return origSetLocalDescription.call(this, desc);
                }
                return origSetLocalDescription.apply(this, arguments);
              },
              writable: true,
              enumerable: nativeEnumerable(rtcpProto, 'setLocalDescription'),
              configurable: true
            });
          }

          const origAddIceCandidate = rtcpProto.addIceCandidate;
          if (typeof origAddIceCandidate === 'function' && blockIPLeak) {
            Object.defineProperty(rtcpProto, 'addIceCandidate', {
              // BUG-15: `addIceCandidate(optional candidate)` also has native
              // `length` 0, so the parameter list is dropped here for the same
              // reason as setLocalDescription above.
              value: function () {
                const candidate = arguments[0];
                const text = candidate && candidate.candidate;
                if (typeof text === 'string' && HIDDEN_CANDIDATE_TYP.test(text)) {
                  // P1 3.3 (MAIN parity): a bare Promise.resolve() is a different
                  // thenable identity than the native method's promise and can
                  // never reject - a one-line shape oracle. Calling the native
                  // method with no candidate is a legal no-op that resolves, so
                  // the caller still gets a real native promise. Fall back only
                  // if even that throws.
                  try {
                    return origAddIceCandidate.call(this);
                  } catch (_) {
                    return Promise.resolve();
                  }
                }
                return origAddIceCandidate.apply(this, arguments);
              },
              writable: true,
              enumerable: nativeEnumerable(rtcpProto, 'addIceCandidate'),
              configurable: true
            });
          }

          const origGetStats = rtcpProto.getStats;
          if (typeof origGetStats === 'function') {
            Object.defineProperty(rtcpProto, 'getStats', {
              value: function () {
                const result = origGetStats.apply(this, arguments);
                if (result && typeof result.then === 'function') {
                  return result.then(function (report) { return maskStatsReport(report); });
                }
                return maskStatsReport(result);
              },
              writable: true,
              enumerable: nativeEnumerable(rtcpProto, 'getStats'),
              configurable: true
            });
          }

          // GAP-68: these two are EventTarget members, not RTCPeerConnection
          // ones. Redefining them on `RTCPeerConnection.prototype` added two own
          // names a real browser does not have (measured
          // `Object.getOwnPropertyNames(RTCPeerConnection.prototype)`: 45 clean,
          // 47 with the extension), turned `length` from 2 into 3 for both, and
          // printed the hook source. Patch `EventTarget.prototype` ONCE instead,
          // gated on `this instanceof OrigRTCPeerConnection`: a connection gets
          // the ICE masking, every other event target in the page goes straight
          // through the native call, and `RTCPeerConnection.prototype` keeps
          // exactly the own names it has natively.
          //
          // Arity: the IDL is `addEventListener(DOMString type, EventListener?
          // callback, optional ... options)`, so a native reports `length === 2`.
          // Declare `(type, listener)` and read `options` from `arguments`.
          const eventTargetProto = (window.EventTarget && window.EventTarget.prototype) ||
            (function () {
              const up = Object.getPrototypeOf(rtcpProto);
              return up && up !== Object.prototype ? up : null;
            })();
          const origAddEventListener = eventTargetProto && eventTargetProto.addEventListener;
          const origRemoveEventListener = eventTargetProto && eventTargetProto.removeEventListener;
          const iceListenerMap = new WeakMap();
          const isConnection = (self) => {
            try {
              return self instanceof OrigRTCPeerConnection;
            } catch (_) {
              return false;
            }
          };
          if (typeof origAddEventListener === 'function' && !mainWorldPatches.has(origAddEventListener)) {
            mainWorldPatches.add(origAddEventListener);
            Object.defineProperty(eventTargetProto, 'addEventListener', {
              value: function addEventListener (type, listener) {
                if (!blockIPLeak || type !== 'icecandidate' ||
                    typeof listener !== 'function' || !isConnection(this)) {
                  return origAddEventListener.apply(this, arguments);
                }
                let perConnection = iceListenerMap.get(this);
                if (!perConnection) {
                  perConnection = new Map();
                  iceListenerMap.set(this, perConnection);
                }
                let wrapped = perConnection.get(listener);
                if (!wrapped) {
                  // Named: an event listener shows up in a stack trace and in
                  // every DevTools listener list, so an anonymous wrapper is a
                  // tell of its own.
                  wrapped = function icecandidateListener (event) {
                    return listener.call(this, maskIceEvent(event));
                  };
                  perConnection.set(listener, wrapped);
                }
                return origAddEventListener.call(this, type, wrapped, arguments[2]);
              },
              writable: true,
              enumerable: nativeEnumerable(eventTargetProto, 'addEventListener'),
              configurable: true
            });
          }
          if (typeof origRemoveEventListener === 'function' && !mainWorldPatches.has(origRemoveEventListener)) {
            mainWorldPatches.add(origRemoveEventListener);
            Object.defineProperty(eventTargetProto, 'removeEventListener', {
              value: function removeEventListener (type, listener) {
                if (type !== 'icecandidate' || !isConnection(this)) {
                  return origRemoveEventListener.apply(this, arguments);
                }
                const perConnection = iceListenerMap.get(this);
                const wrapped = perConnection && perConnection.get(listener);
                return origRemoveEventListener.call(this, type, wrapped || listener, arguments[2]);
              },
              writable: true,
              enumerable: nativeEnumerable(eventTargetProto, 'removeEventListener'),
              configurable: true
            });
          }
          // PROP-02: publish the prototype the two listener shims were installed
          // on so the toString guard at the bottom can register them. Without this
          // the only copy of the shim reference lived in this block, and
          // `String(EventTarget.prototype.addEventListener)` answered with the hook
          // body - the patch, its `blockIPLeak` gate and its ICE policy, in one
          // expression, on a surface every page object inherits.
          if (eventTargetProto && typeof origAddEventListener === 'function') {
            ssEventTargetShims = eventTargetProto;
          }

          // `onicecandidate` is an accessor on the prototype natively; mask on
          // the way in and keep reporting the page's own handler on the way out.
          const onIceDesc = Object.getOwnPropertyDescriptor(rtcpProto, 'onicecandidate');
          if (onIceDesc && typeof onIceDesc.set === 'function') {
            const onIceHandlers = new WeakMap();
            Object.defineProperty(rtcpProto, 'onicecandidate', {
              // BUG-06: this returned `onIceHandlers.get(this) || null`, so with
              // `webrtc.mode: 'off'` (a mode the Options select offers) the
              // setter stores the handler natively, the WeakMap stays empty and
              // the getter reported null where native reads the assigned
              // function. `const prev = pc.onicecandidate; …;
              // pc.onicecandidate = prev` then dead-ended, and
              // `if (pc.onicecandidate)` was false while candidates still
              // fired. Fall back to the captured native getter.
              get: function () {
                const handler = onIceHandlers.get(this);
                if (typeof handler === 'function') return handler;
                return typeof onIceDesc.get === 'function' ? onIceDesc.get.call(this) : null;
              },
              set: function (handler) {
                if (typeof handler !== 'function' || !blockIPLeak) {
                  onIceHandlers.delete(this);
                  return onIceDesc!.set!.call(this, handler);
                }
                onIceHandlers.set(this, handler);
                return onIceDesc!.set!.call(this, function (event) {
                  return handler.call(this, maskIceEvent(event));
                });
              },
              enumerable: onIceDesc.enumerable,
              configurable: true
            });
          }

          // SHAPE-02: the IDL is
          // `constructor(optional RTCConfiguration configuration = {})`, so a
          // real Chromium reports `RTCPeerConnection.length === 0` (verified).
          // Declaring two parameters here reported `2` - a one-line arity
          // oracle, and a self-contradiction beside the BUG-15 fix that pins
          // native arity for `setLocalDescription`/`addIceCandidate` on the same
          // prototype. Declare no parameters and read both from `arguments`.
          const WrappedRTCPeerConnection = function RTCPeerConnection () {
            // BUG-33: a WebIDL constructor cannot be called without `new`, and
            // `class X extends RTCPeerConnection` must construct an X. A plain
            // function that returned `new Orig(...)` did neither: a bare call
            // silently succeeded and a subclass received a base instance.
            if (!new.target) {
              throw new TypeError("Failed to construct 'RTCPeerConnection': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
            }
            const configuration = arguments[0];
            const constraints = arguments[1];
            // P2 7.2: `relay-only` has to reach the constructor in this world too,
            // otherwise the ISOLATED hook forces relay ICE while the MAIN world
            // still gathers host candidates - two worlds disagreeing about the
            // same connection is itself a fingerprint. Copy the caller's config
            // instead of mutating it.
            let effectiveConfiguration = configuration;
            if (forceRelay) {
              effectiveConfiguration = Object.assign({}, configuration || {}, {
                iceTransportPolicy: 'relay'
              });
            }
            // P2 4.4: the ISOLATED RTCPeerConnection hook incremented webrtcCalls,
            // but a page that constructs a connection reaches this MAIN-world
            // wrapper, so the counter never moved for a real connection.
            bumpStat('webrtcCalls');
            // The SDP / candidate / getStats work happens once on the prototype
            // above; this wrapper only applies the relay policy and counts.
            // Reflect.construct preserves new.target, so a subclass gets an
            // instance whose prototype is the subclass's own.
            return Reflect.construct(
              OrigRTCPeerConnection,
              [effectiveConfiguration, constraints],
              new.target
            );
          };
          window.RTCPeerConnection = WrappedRTCPeerConnection;
          // IMPROVEMENTS-M1: no `Object.setPrototypeOf(wrapper, Orig)` here -
          // a native constructor's [[Prototype]] is `Function.prototype`, and
          // re-pointing it at the native is a one-expression "this realm is
          // patched" probe. `RTCPeerConnection` has exactly one static
          // (`generateCertificate`), so it is copied on as a non-enumerable own
          // property instead of being inherited through the prototype chain.
          WrappedRTCPeerConnection.prototype = OrigRTCPeerConnection.prototype;
          sealWrapperPrototype(WrappedRTCPeerConnection, OrigRTCPeerConnection.prototype);
          try {
            Object.defineProperty(WrappedRTCPeerConnection, 'generateCertificate', {
              value: OrigRTCPeerConnection.generateCertificate,
              writable: true,
              // IMPROVEMENTS-M4: a WebIDL static operation is enumerable, and
              // round 5 wrote `false` here - which deleted the only name
              // `Object.keys(RTCPeerConnection)` should list.
              enumerable: nativeEnumerable(OrigRTCPeerConnection, 'generateCertificate'),
              configurable: true
            });
          } catch (_) { /* keep the wrapper without the static */ }
          // GAP-60: `new RTCPeerConnection().constructor` has to answer this
          // wrapper, not the native it replaced.
          pointConstructorAt(WrappedRTCPeerConnection.prototype, WrappedRTCPeerConnection);
        }

        log('[shapeshift][page][webrtc] Hooks installed');
      } catch (e) {
        failSurface('webrtc', e);
      }
    }

    // ========================================================================
    // MEDIA DEVICE HOOKS (MAIN world) - P0: enumerateDevices used to live only
    // in the ISOLATED world, so the page kept seeing the real deviceId /
    // groupId / label triple that is a stable cross-site identifier.
    // ========================================================================
    if (config.enableMediaDeviceProtection && navigator.mediaDevices &&
        navigator.mediaDevices.enumerateDevices) {
      try {
        const randomizeIds = !config.mediaDevices || config.mediaDevices.randomizeDeviceIds !== false;
        const spoofLabels = !config.mediaDevices || config.mediaDevices.spoofDeviceLabels !== false;
        const origEnumerateDevices = navigator.mediaDevices.enumerateDevices;

        // Deterministic 32-bit FNV-1a. The device list is copied into new
        // plain records so the native MediaDeviceInfo objects the UA hands
        // back are never mutated in place. The hex helper this block used is
        // gone with the 'ss-' prefix (ORACLE-07): `base64UrlFromHash()` below
        // folds the same FNV-1a constants directly into the native encoding.
        // ORACLE-07: a native MediaDeviceInfo.deviceId is a base64url string of
        // a SHA-256 (43 characters, no padding, no vendor prefix). This used to
        // emit 'ss-' + 8 hex digits and 'ss-group-' + 8 hex digits, so one
        // `.deviceId.startsWith('ss-')` - or a single length check - named the
        // extension. The same hash tuple now expands to 256 bits and is encoded
        // in the native alphabet, so the id has the native length and shape
        // while staying a pure function of (seed, device).
        const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        function base64UrlFromHash (value) {
          // Eight independent FNV folds over the SAME key give 32 bytes; the
          // derivation stays deterministic (no PRNG stream, no clock).
          const bytes = new Uint8Array(32);
          for (let word = 0; word < 8; word++) {
            const h = hashString(value + '#' + word);
            bytes[word * 4] = h & 0xff;
            bytes[word * 4 + 1] = (h >>> 8) & 0xff;
            bytes[word * 4 + 2] = (h >>> 16) & 0xff;
            bytes[word * 4 + 3] = (h >>> 24) & 0xff;
          }
          let out = '';
          for (let i = 0; i < bytes.length; i += 3) {
            const b0 = bytes[i];
            const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
            const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
            out += B64URL[b0 >>> 2];
            out += B64URL[((b0 & 0x03) << 4) | (b1 >>> 4)];
            if (i + 1 < bytes.length) out += B64URL[((b1 & 0x0f) << 2) | (b2 >>> 6)];
            if (i + 2 < bytes.length) out += B64URL[b2 & 0x3f];
          }
          return out;
        }

        // One derivation per surface, shared by enumerateDevices() and
        // MediaStreamTrack.getSettings() (ORACLE-21), so a page cannot learn
        // the real id from a live track after the list was masked.
        //
        // IMP-43: the derivation costs eight FNV folds plus a base64 encode, and
        // it ran again for every device on every enumerateDevices() call and
        // again per getSettings(). The result is a pure function of
        // (seed, kind, deviceId), so it is memoised. The map is bounded: a page
        // that can invent device ids (a fake track's settings, a forged list)
        // must not be able to grow MAIN-world memory for the life of the
        // document, so the memo is dropped once it passes 256 entries - which
        // costs nothing but a re-derivation.
        const deviceIdMemo = new Map();
        const spoofDeviceIdFor = (kind, deviceId) => {
          const key = kind + ':' + deviceId;
          const held = deviceIdMemo.get(key);
          if (held !== undefined) return held;
          const out = base64UrlFromHash(seed + ':dev:' + kind + ':' + deviceId);
          if (deviceIdMemo.size >= 256) deviceIdMemo.clear();
          deviceIdMemo.set(key, out);
          return out;
        };
        const spoofGroupIdFor = (groupId) =>
          base64UrlFromHash(seed + ':grp:' + groupId);

        const genericLabels = {
          audioinput: ['Microphone', 'Default Microphone', 'Internal Microphone'],
          audiooutput: ['Speaker', 'Default Speaker', 'Internal Speaker'],
          videoinput: ['Camera', 'Default Camera', 'Built-in Camera']
        };

        // SHAPE-04: the masked fields of every copied MediaDeviceInfo are kept
        // here and answered by the prototype accessors installed below, so the
        // copies carry no own property at all - the native shape.
        const deviceShadows = new WeakMap();
        // Keys whose prototype accessor answers from the shadow map. A key the
        // engine refused falls back to an own accessor on the copy: an
        // unobservable field would be worse than the leak SHAPE-04 fixed.
        installShadowedGetters(
          window.MediaDeviceInfo && window.MediaDeviceInfo.prototype,
          MEDIA_DEVICE_FIELDS, deviceShadows);
        // BUG-25: the slotless Object.create(prototype) copies had no internal
        // MediaDeviceInfo slots, so the native toJSON() threw Illegal invocation
        // (and JSON.stringify with it). The proxy below wraps the real branded
        // device and shadows the four fields, and toJSON answers from the same
        // shadow map - never from the real object's slots.
        const deviceInfoProto = window.MediaDeviceInfo && window.MediaDeviceInfo.prototype;
        const origDeviceToJSON = deviceInfoProto && typeof deviceInfoProto.toJSON === 'function'
          ? deviceInfoProto.toJSON : null;
        const mediaDeviceToJSON = function toJSON () {
          const held = deviceShadows.get(this);
          if (held) {
            return {
              deviceId: held.deviceId,
              groupId: held.groupId,
              kind: held.kind,
              label: held.label
            };
          }
          if (origDeviceToJSON) return origDeviceToJSON.call(this);
          return {
            deviceId: this.deviceId,
            groupId: this.groupId,
            kind: this.kind,
            label: this.label
          };
        };
        if (deviceInfoProto) {
          try {
            Object.defineProperty(deviceInfoProto, 'toJSON', {
              value: mediaDeviceToJSON,
              writable: true,
              enumerable: nativeEnumerable(deviceInfoProto, 'toJSON'),
              configurable: true
            });
            registerNative(null, 'toJSON', mediaDeviceToJSON);
          } catch (_) { /* locked prototype: proxies still answer toJSON */ }
        }

        defineProtoMethod(navigator.mediaDevices, 'enumerateDevices', function () {
          return origEnumerateDevices.call(this).then(function (devices) {
            return devices.map(function (device) {
              const kind = device.kind;
              let deviceId = device.deviceId;
              let groupId = device.groupId;
              let label = device.label;

              if (randomizeIds && deviceId) {
                deviceId = spoofDeviceIdFor(kind, deviceId);
                if (groupId) groupId = spoofGroupIdFor(groupId);
              }
              if (spoofLabels && label) {
                const labels = genericLabels[kind] || ['Device'];
                label = labels[hashString(seed + ':label:' + (device.deviceId || kind)) % labels.length];
              }

              // BUG-25: wrap the REAL branded MediaDeviceInfo in a Proxy
              // instead of Object.create(prototype). The proxy keeps the
              // native prototype/instanceof and an empty own-property list,
              // while every masked field comes from the shadow map, so
              // toJSON() and JSON.stringify() work and never expose the real
              // deviceId/groupId/label.
              const shadowed = {
                deviceId: deviceId,
                groupId: groupId,
                kind: kind,
                label: label
              };
              const boundMembers = new Map();
              const out = new Proxy(device, {
                get (target, prop) {
                  if (typeof prop === 'string' &&
                      Object.prototype.hasOwnProperty.call(shadowed, prop)) {
                    return shadowed[prop];
                  }
                  if (prop === 'toJSON') return mediaDeviceToJSON;
                  const value = Reflect.get(target, prop, target);
                  return stableBoundMember(target, prop, value, boundMembers);
                },
                // A real MediaDeviceInfo owns no property at all. A test host
                // that stores its slots as own `__…` fields must not become
                // page-visible through the proxy; real engines have nothing to
                // hide here.
                ownKeys (target) {
                  return Reflect.ownKeys(target).filter(
                    (key) => typeof key !== 'string' || key.indexOf('__') !== 0);
                },
                getOwnPropertyDescriptor (target, prop) {
                  if (typeof prop === 'string' && prop.indexOf('__') === 0) return undefined;
                  return Reflect.getOwnPropertyDescriptor(target, prop);
                }
              });
              try {
                deviceShadows.set(out, shadowed);
              } catch (_) { /* ignore */ }
              return out;
            });
          });
        });

        // ORACLE-21: enumerateDevices() above reports a masked id, but a LIVE
        // MediaStreamTrack kept answering its getSettings() with the REAL
        // deviceId - so `getUserMedia()` then `track.getSettings().deviceId`
        // recovered the identifier the list had just hidden (and disagreed
        // with the list, which is itself the oracle). getSettings() is
        // synchronous, so the kind the list keys on is taken from the track
        // itself ('audio' -> 'audioinput', 'video' -> 'videoinput'), which
        // makes the two answers byte-identical by construction.
        const TrackProto = window.MediaStreamTrack && window.MediaStreamTrack.prototype;
        if (TrackProto) {
          const origGetSettings = typeof TrackProto.getSettings === 'function'
            ? TrackProto.getSettings : null;
          const origGetCapabilities = typeof TrackProto.getCapabilities === 'function'
            ? TrackProto.getCapabilities : null;
          const TRACK_KINDS = { audio: 'audioinput', video: 'videoinput' };
          if (origGetSettings && randomizeIds) {
            TrackProto.getSettings = function getSettings () {
              bumpStat('sensorReads');
              const settings = origGetSettings.call(this);
              if (!settings) return settings;
              const out: Record<string, any> = {};
              // A MediaTrackSettings dictionary is a plain object in every real
              // browser, and the native method hands back a fresh one per call,
              // so copying it keeps the per-call identity contract.
              for (const key in settings) out[key] = settings[key];
              const kind = TRACK_KINDS[this.kind] || this.kind;
              if (typeof settings.deviceId === 'string' && settings.deviceId) {
                out.deviceId = spoofDeviceIdFor(kind, settings.deviceId);
              }
              if (typeof settings.groupId === 'string' && settings.groupId) {
                out.groupId = spoofGroupIdFor(settings.groupId);
              }
              return out;
            };
          }
          // BUG-25: getCapabilities() exposed the real deviceId/groupId beside
          // the masked getSettings() answer. Mask them with the same helpers.
          if (origGetCapabilities && randomizeIds) {
            TrackProto.getCapabilities = function getCapabilities () {
              bumpStat('sensorReads');
              const caps = origGetCapabilities.call(this);
              if (!caps) return caps;
              const out: Record<string, any> = {};
              for (const key in caps) out[key] = caps[key];
              const kind = TRACK_KINDS[this.kind] || this.kind;
              if (typeof caps.deviceId === 'string' && caps.deviceId) {
                out.deviceId = spoofDeviceIdFor(kind, caps.deviceId);
              }
              if (typeof caps.groupId === 'string' && caps.groupId) {
                out.groupId = spoofGroupIdFor(caps.groupId);
              }
              return out;
            };
          }
          // BUG-25: the live track's `label` is a prototype getter and leaked
          // the real hardware name while enumerateDevices() reported a generic
          // one. Derive the same generic label from the real deviceId (or the
          // track id when settings expose none), so both surfaces agree.
          const labelDesc = Object.getOwnPropertyDescriptor(TrackProto, 'label');
          if (spoofLabels && labelDesc && typeof labelDesc.get === 'function') {
            const origLabelGet = labelDesc.get;
            Object.defineProperty(TrackProto, 'label', {
              get: function label () {
                const realLabel = origLabelGet.call(this);
                if (!realLabel) return realLabel;
                let key: string | null = null;
                try {
                  const settings = origGetSettings ? origGetSettings.call(this) : null;
                  if (settings && typeof settings.deviceId === 'string' && settings.deviceId) {
                    key = settings.deviceId;
                  }
                } catch (_) { /* fall through to the track id */ }
                if (!key) {
                  try { key = this.id; } catch (_) { key = null; }
                }
                if (!key) key = String(realLabel);
                const kind = TRACK_KINDS[this.kind] || this.kind;
                const labels = genericLabels[kind] || ['Device'];
                return labels[hashString(seed + ':label:' + key) % labels.length];
              },
              enumerable: labelDesc.enumerable,
              configurable: true
            });
          }
        }

        log('[shapeshift][page][mediaDevices] Hooks installed');
      } catch (e) {
        failSurface('mediaDevices', e);
      }
    }

    // ========================================================================
    // SENSOR HOOKS (MAIN world) - P0 1.1: these used to run only in the
    // ISOLATED world, so the page never saw them.
    // ========================================================================
    if (config.enableSensorProtection) {
      try {
        if (navigator.getBattery) {
          const origGetBattery = navigator.getBattery;
          defineProtoMethod(navigator, 'getBattery', function () {
            // P2 4.4: only the ISOLATED copy counted sensorReads, so a page that
            // read the battery through this world's hook never moved the counter.
            bumpStat('sensorReads');
            return origGetBattery.call(this).then(function (battery) {
              const realCharging = battery.charging === true;
              const realDischargingTime = battery.dischargingTime;
              const spoofedLevel = Math.max(0.5, Math.min(1.0,
                0.75 + ((hashString(seed + ':battery') / 4294967296) - 0.5) * 0.1));
              // IMP-03: the trap below forwarded with
              // `Reflect.get(target, prop, receiver)`, and `receiver` is the
              // PROXY - so every name outside the three-item allowlist reached
              // a BatteryManager.prototype accessor with `this` = the Proxy and
              // threw `TypeError: Illegal invocation`.
              // `navigator.getBattery().then(b => b.charging)` therefore
              // REJECTED where native resolves: a page-visible break, and a
              // one-line detector for the extension. Forward against the target
              // instead - the pattern `:4906` already uses.
              // IMP-18: the bound method is materialised ONCE per name. A fresh
              // `.bind(target)` per read made
              // `b.addEventListener === b.addEventListener` false, which no
              // native BatteryManager answers.
              const boundMembers = new Map();
              let proxyRef = null;
              const listenerCache = new WeakMap();
              const onHandlers = new Map();
              const spoofBatteryEvent = function (event) {
                if (!event || typeof event !== 'object') return event;
                try {
                  return new Proxy(event, {
                    get (t, prop) {
                      if (prop === 'target' || prop === 'currentTarget') return proxyRef;
                      const v = Reflect.get(t, prop, t);
                      return typeof v === 'function' ? v.bind(t) : v;
                    }
                  });
                } catch (_) { return event; }
              };
              const captureOf = function (options) {
                return typeof options === 'boolean' ? options : !!(options && options.capture);
              };
              const isListener = function (listener) {
                return typeof listener === 'function' ||
                  !!(listener && typeof listener.handleEvent === 'function');
              };
              const wrapListener = function (listener, capture) {
                if (!isListener(listener)) return listener;
                let perListener = listenerCache.get(listener);
                if (!perListener) {
                  perListener = new Map();
                  listenerCache.set(listener, perListener);
                }
                if (perListener.has(capture)) return perListener.get(capture);
                let wrapped;
                if (typeof listener === 'function') {
                  // BUG-34: deliver the PROXY as `this` and as the event's
                  // target/currentTarget, so a handler reading
                  // `e.target.level` or `this.level` sees the spoofed battery
                  // instead of the real BatteryManager.
                  wrapped = function batteryListener (event) {
                    return listener.call(proxyRef, spoofBatteryEvent(event));
                  };
                } else {
                  wrapped = {
                    handleEvent: function (event) {
                      return listener.handleEvent.call(listener, spoofBatteryEvent(event));
                    }
                  };
                }
                perListener.set(capture, wrapped);
                return wrapped;
              };
              const wrappedListenerFor = function (listener, capture) {
                const perListener = listenerCache.get(listener);
                return perListener ? perListener.get(capture) : undefined;
              };
              const addEventListener = nativeShapedMember('addEventListener', function (type, listener) {
                const options = arguments[2];
                if (!isListener(listener)) {
                  return battery.addEventListener.apply(battery, arguments);
                }
                return battery.addEventListener(type, wrapListener(listener, captureOf(options)), options);
              }, 'method');
              const removeEventListener = nativeShapedMember('removeEventListener', function (type, listener) {
                const options = arguments[2];
                if (!isListener(listener)) {
                  return battery.removeEventListener.apply(battery, arguments);
                }
                const wrapped = wrappedListenerFor(listener, captureOf(options));
                return battery.removeEventListener(type, wrapped || listener, options);
              }, 'method');
              registerNative(null, 'addEventListener', addEventListener);
              registerNative(null, 'removeEventListener', removeEventListener);
              proxyRef = new Proxy(battery, {
                get (target, prop) {
                  if (prop === 'level') return spoofedLevel;
                  if (prop === 'chargingTime') return realCharging ? 0 : Infinity;
                  if (prop === 'dischargingTime') {
                    return realCharging
                      ? Infinity
                      : (typeof realDischargingTime === 'number' &&
                         isFinite(realDischargingTime) && realDischargingTime > 0
                        ? realDischargingTime : Infinity);
                  }
                  if (prop === 'addEventListener') return addEventListener;
                  if (prop === 'removeEventListener') return removeEventListener;
                  if (typeof prop === 'string' && /^on[a-z]/.test(prop)) {
                    if (onHandlers.has(prop)) return onHandlers.get(prop);
                    return Reflect.get(target, prop, target);
                  }
                  // BUG-11: `.bind()` names the result `"bound addEventListener"`,
                  // and the realm's toString guard only rewrites REGISTERED
                  // functions - so `String(b.addEventListener)` printed
                  // `function () { [native code] }` with no name where native
                  // answers `function addEventListener() { [native code] }`.
                  // This file calls a `bound …` name a tell (GAP-62); the battery
                  // proxy missed it. stableBoundMember registers the hoisted
                  // binding so both the label and `.name` are the member's own.
                  const value = Reflect.get(target, prop, target);
                  return stableBoundMember(target, prop, value, boundMembers);
                },
                set (target, prop, value) {
                  // BUG-34: onlevelchange/onchargingchange/... are event
                  // handler properties too. Store the page's handler and hand
                  // the native setter a wrapper that delivers the proxy.
                  if (typeof prop === 'string' && /^on[a-z]/.test(prop)) {
                    if (typeof value === 'function') {
                      onHandlers.set(prop, value);
                      return Reflect.set(target, prop, function batteryEventHandler (event) {
                        return value.call(proxyRef, spoofBatteryEvent(event));
                      }, target);
                    }
                    onHandlers.delete(prop);
                    return Reflect.set(target, prop, value, target);
                  }
                  return Reflect.set(target, prop, value, target);
                }
              });
              return proxyRef;
            });
          });
        }

        if (performance.memory) {
          const realMemory = performance.memory;
          const baseUsed = realMemory.usedJSHeapSize || 10000000;
          const baseLimit = realMemory.jsHeapSizeLimit || 2172649472;
          // IMP-42: the three (base, spread, hash) triples are derived once at
          // install. `jitter()` used to re-hash its key on every read of
          // `performance.memory` - three FNV folds per property read, on a
          // surface a page can poll in a frame loop. The hash is a pure
          // function of (seed, key), so hoisting it changes no value.
          const memoryNoise = {
            ml: hashString(seed + ':ml'),
            mt: hashString(seed + ':mt'),
            mu: hashString(seed + ':mu')
          };
          const memorySpans = {
            ml: baseLimit * 0.05,
            mt: baseUsed * 0.1,
            mu: baseUsed * 0.1
          };
          // SHAPE-04: the noised values used to live on an object LITERAL with
          // three getters, and the `memory` getter handed that literal back. An
          // object literal owns its accessors, so a page read
          // `Object.getOwnPropertyNames(performance.memory).length === 3` where
          // real Chrome reports `[]` (verified) - on the surface that exists to
          // hide the machine. Patch `MemoryInfo.prototype` instead and keep
          // returning the real MemoryInfo instance: the own-property list stays
          // empty, the object identity is the native one, and the four getters
          // answer the same deterministic values as before.
          const memoryProto = Object.getPrototypeOf(realMemory);
          const memoryValues = {
            jsHeapSizeLimit: () => Math.floor(
              baseLimit + ((memoryNoise.ml / 4294967296) - 0.5) * memorySpans.ml),
            totalJSHeapSize: () => Math.floor(
              baseUsed * 1.5 + ((memoryNoise.mt / 4294967296) - 0.5) * memorySpans.mt),
            usedJSHeapSize: () => Math.floor(
              baseUsed + ((memoryNoise.mu / 4294967296) - 0.5) * memorySpans.mu)
          };
          let memoryPatched = 0;
          if (memoryProto && memoryProto !== Object.prototype) {
            const memoryKeys = Object.keys(memoryValues);
            for (let i = 0; i < memoryKeys.length; i++) {
              const key = memoryKeys[i];
              const nativeDesc = Object.getOwnPropertyDescriptor(memoryProto, key);
              if (!nativeDesc || typeof nativeDesc.get !== 'function') continue;
              try {
                Object.defineProperty(memoryProto, key, {
                  get: memoryValues[key],
                  enumerable: nativeDesc.enumerable,
                  configurable: true
                });
                memoryPatched++;
              } catch (_) { /* leave the native getter in place */ }
            }
          }
          // If the engine refused every getter there is nothing on the prototype
          // to answer with, so fall back to an object of our own: an unspoofed
          // heap reading is worse than the own-property leak.
          //
          // IMP-33: that fallback used to be an object LITERAL, which lost
          // `PerformanceMemory.prototype` as well - `Object.getPrototypeOf(
          // performance.memory) === PerformanceMemory.prototype` and
          // `performance.memory instanceof PerformanceMemory` both answered
          // false, on the surface that exists to hide the machine. It is now
          // built FROM the real prototype, with the three getters installed on
          // it, so the prototype chain and `instanceof` survive the one case
          // where the prototype itself could not be patched. The literal is kept
          // only for a realm whose prototype is missing or is
          // `Object.prototype` (nothing to inherit) or that refuses the
          // definitions too.
          let returnedMemory = realMemory;
          if (!memoryPatched) {
            const fallbackProto = memoryProto && memoryProto !== Object.prototype
              ? memoryProto
              : null;
            let fallback = null;
            if (fallbackProto) {
              try {
                fallback = Object.create(fallbackProto);
                const fallbackKeys = Object.keys(memoryValues);
                for (let i = 0; i < fallbackKeys.length; i++) {
                  const key = fallbackKeys[i];
                  // A genuinely new own member: non-enumerable, so the fallback
                  // does not add names to the page's key lists either.
                  Object.defineProperty(fallback, key, {
                    get: memoryValues[key], enumerable: false, configurable: true
                  });
                }
              } catch (_) { fallback = null; }
            }
            returnedMemory = fallback || {
              get jsHeapSizeLimit () { return memoryValues.jsHeapSizeLimit(); },
              get totalJSHeapSize () { return memoryValues.totalJSHeapSize(); },
              get usedJSHeapSize () { return memoryValues.usedJSHeapSize(); }
            };
          }
          // Round 6 (D): `performance.memory` is a prototype getter natively, so
          // defining it on the instance left `Object.getOwnPropertyNames(
          // performance)` holding one name where a real Chrome reports none.
          const perfProto = Object.getPrototypeOf(performance);
          Object.defineProperty(
            perfProto && perfProto !== Object.prototype ? perfProto : performance,
            'memory',
            {
              get: () => { bumpStat('sensorReads'); return returnedMemory; },
              enumerable: nativeEnumerable(
                perfProto && perfProto !== Object.prototype ? perfProto : performance, 'memory'),
              configurable: true
            }
          );
        }

        // FEAT-7: performance.measureUserAgentSpecificMemory() is the modern
        // replacement for the deprecated performance.memory getter (Chrome 91+).
        // It returns a Promise, so wrap it and perturb `bytes` on the resolved
        // result, keyed on (seed, base-bytes) to stay deterministic.
        if (typeof performance.measureUserAgentSpecificMemory === 'function') {
          const origMeasureMem = performance.measureUserAgentSpecificMemory;
          const memBaseBytes = performance.memory ? (performance.memory.usedJSHeapSize || 10000000) : 10000000;
          // IMP-42: the roll key is a constant of the install, so its hash is
          // derived once instead of once per resolution.
          const memNoiseHash = hashString(seed + ':membytes:' + memBaseBytes);
          const memBytesNoise = Math.floor(memBaseBytes * 0.1);
          // BUG-07 (consistency): this shadow was already non-enumerable but it
          // lived on the INSTANCE, while the native method is on
          // Performance.prototype. Move it to the prototype like every other
          // patch in this file, so `Object.getOwnPropertyNames(performance)`
          // stays empty.
          if (!defineProtoMethod(performance, 'measureUserAgentSpecificMemory', function () {
            bumpStat('sensorReads');
            return origMeasureMem.call(this).then(function (result) {
              if (!result || typeof result !== 'object') return result;
              const noiseHash = memNoiseHash;
              const realBytes = (typeof result.bytes === 'number' && isFinite(result.bytes) && result.bytes >= 0)
                ? result.bytes : 0;
              const perturbedBytes = Math.max(0,
                realBytes + ((noiseHash / 4294967296) - 0.5) * memBytesNoise * 2);
              const targetBytes = Math.floor(perturbedBytes);
              const out: Record<string, any> = Object.assign({}, result);
              out.bytes = targetBytes;
              // BUG-35: perturbing only the total left every breakdown.bytes
              // untouched, so summing the breakdown recovered the real value
              // and contradicted `bytes`. Scale the whole tree by the same
              // derived ratio; top-level rounding is distributed so the sum
              // equals the reported total exactly.
              if (Array.isArray(result.breakdown)) {
                const entries = result.breakdown;
                let realTotal = 0;
                const numeric: number[] = [];
                for (let i = 0; i < entries.length; i++) {
                  const entry = entries[i];
                  if (entry && typeof entry === 'object' && typeof entry.bytes === 'number' &&
                      isFinite(entry.bytes) && entry.bytes >= 0) {
                    realTotal += entry.bytes;
                    numeric.push(i);
                  }
                }
                const ratio = realTotal > 0 ? targetBytes / realTotal : 0;
                const scaleTree = function (value) {
                  if (Array.isArray(value)) return value.map(scaleTree);
                  if (value && typeof value === 'object') {
                    const copy: Record<string, any> = {};
                    for (const key in value) {
                      if (key === 'bytes' && typeof value[key] === 'number' &&
                          isFinite(value[key]) && value[key] >= 0) {
                        copy[key] = Math.max(0, Math.round(value[key] * ratio));
                      } else {
                        copy[key] = scaleTree(value[key]);
                      }
                    }
                    return copy;
                  }
                  return value;
                };
                const scaled = entries.map(scaleTree);
                if (numeric.length > 0) {
                  const remainders: Array<{ index: number; remainder: number }> = [];
                  let summed = 0;
                  for (let n = 0; n < numeric.length; n++) {
                    const index = numeric[n];
                    const exact = entries[index].bytes * ratio;
                    const floor = Math.floor(exact);
                    scaled[index].bytes = floor;
                    summed += floor;
                    remainders.push({ index: index, remainder: exact - floor });
                  }
                  remainders.sort(function (a, b) {
                    return b.remainder - a.remainder || a.index - b.index;
                  });
                  let remaining = targetBytes - summed;
                  for (let r = 0; r < remainders.length && remaining > 0; r++) {
                    scaled[remainders[r].index].bytes += 1;
                    remaining--;
                  }
                  if (remaining > 0) {
                    scaled[numeric[0]].bytes += remaining;
                  }
                }
                out.breakdown = scaled;
              }
              return out;
            });
          })) {
            log('[shapeshift][page][sensors] Performance.prototype is absent for measureUserAgentSpecificMemory');
          }
        }

        const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
        if (connection) {
          // ORACLE-15: effectiveType is a closed enum in Chrome
          // (`slow-2g|2g|3g|4g`) and the table used to contain `wifi` twice,
          // which no browser has ever reported - one `['slow-2g','2g','3g','4g']
          // .includes(t)` check named the extension. Each entry now carries the
          // downlink/rtt pair Chrome derives that type FROM, so the three
          // reported values cannot contradict each other: slow-2g is < 50 kbps
          // and >= 2000 ms, 2g < 70 kbps and >= 1400 ms, 3g < 700 kbps and
          // >= 270 ms, 4g everything better. downlink is capped at 10 (Mbps),
          // exactly like Chrome's own cap.
          const CONNECTION_PROFILES = [
            { type: '4g', downlink: 10, rtt: 50 },
            { type: '4g', downlink: 10, rtt: 50 },
            { type: '4g', downlink: 10, rtt: 50 },
            { type: '4g', downlink: 5.2, rtt: 100 },
            { type: '3g', downlink: 0.55, rtt: 300 },
            { type: '3g', downlink: 0.4, rtt: 400 },
            { type: '2g', downlink: 0.06, rtt: 1500 },
            { type: 'slow-2g', downlink: 0.04, rtt: 2100 }
          ];
          // IP-35: index the shared table when it is there (shape-guarded on the
          // entry the three getters read), so this copy and the ISOLATED one in
          // content/hooks_sensors.js cannot drift. The literal above is the
          // fallback.
          const sharedProfiles = ssSharedTables && ssSharedTables.connectionProfiles;
          const connectionProfiles =
            (sharedProfiles && sharedProfiles.length &&
              sharedProfiles[0] && typeof sharedProfiles[0].type === 'string' &&
              typeof sharedProfiles[0].downlink === 'number')
              ? sharedProfiles
              : CONNECTION_PROFILES;
          const connectionProfile = connectionProfiles[
            hashString(seed + ':conn') % connectionProfiles.length];
          const spoofedType = connectionProfile.type;
          const spoofedDownlink = connectionProfile.downlink;
          const spoofedRtt = connectionProfile.rtt;
          // Round 6 (D): these were own properties of the instance. A real
          // NetworkInformation has no own properties (they are prototype
          // getters), so the shadow moved to the prototype - still
          // non-enumerable, still the same values.
          const connProto = Object.getPrototypeOf(connection);
          if (connProto && connProto !== Object.prototype) {
            Object.defineProperty(connProto, 'effectiveType', {
              get: () => { bumpStat('sensorReads'); return spoofedType; },
              enumerable: nativeEnumerable(connProto, 'effectiveType'), configurable: true
            });
            Object.defineProperty(connProto, 'downlink', {
              get: () => { bumpStat('sensorReads'); return spoofedDownlink; },
              enumerable: nativeEnumerable(connProto, 'downlink'), configurable: true
            });
            // rtt was left real, so `effectiveType: '4g'` shipped next to the
            // HOST's round-trip time - half a coherent profile is a tell of its
            // own. It now comes from the same record as the other two.
            Object.defineProperty(connProto, 'rtt', {
              get: () => { bumpStat('sensorReads'); return spoofedRtt; },
              enumerable: nativeEnumerable(connProto, 'rtt'), configurable: true
            });
          }
        }

        // P2: this returned [] unconditionally, so a page that actually wants
        // gamepad input silently lost it and the config toggle the ISOLATED
        // world honours (sensors.hideGamepads) was ignored here. Only hide the
        // list when the user asked for it, and answer in the native shape.
        if (navigator.getGamepads && (!config.sensors || config.sensors.hideGamepads !== false)) {
          // B8: a native call returns an array of nulls ("N slots, none
          // connected"), not an empty array - `.length`, `for...of` and
          // `Array.isArray(x)` all distinguish the two. GAP-07: the slot count
          // is the platform's (measured 8 on Chromium 156, 4 on older builds),
          // and the ISOLATED copy answered `[]` for the same machine, so both
          // halves now derive the answer from the real call instead of a
          // literal.
          const origGamepads = navigator.getGamepads;
          defineProtoMethod(navigator, 'getGamepads', function () {
            bumpStat('sensorReads');
            // IMP-54: the native call was `origGamepads.call(navigator)`, so a
            // page that borrowed the method (`navigator.getGamepads.call(other,
            // …)`) got the REAL navigator's slot count instead of the receiver's
            // - and a receiver that is not a Navigator at all should throw the
            // native "Illegal invocation" rather than silently succeed. Forward
            // `this` and derive the slot count from THAT result.
            const real = origGamepads.call(this);
            const hidden = real && typeof real.length === 'number'
              ? Array.prototype.slice.call(real) : [];
            for (let i = 0; i < hidden.length; i++) hidden[i] = null;
            return hidden;
          });
        }

        // ORACLE-16: Chrome ships exactly five PDF entries in navigator.plugins
        // on every desktop build, so an EMPTY PluginArray next to a Chrome UA is
        // a one-line oracle - the previous shadow hid the host's plugin list by
        // reporting nothing at all. Answer the real five from a table instead.
        const realPlugins = navigator.plugins;
        const realMimeTypes = navigator.mimeTypes;
        // IP-35: both lists come from the shared table when the module is
        // present, so this copy and content/hooks_sensors.js answer the same
        // five entries. The literals stay as the fallback.
        const PDF_PLUGIN_NAMES =
          (ssSharedTables && ssSharedTables.pdfPluginNames) || [
            'PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer',
            'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'
          ];
        const PDF_MIME_TYPES =
          (ssSharedTables && ssSharedTables.pdfMimeTypes) || [
            { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
            { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' }
          ];
        // Native prototype for the entries, so `instanceof Plugin` and
        // `Object.getPrototypeOf(p) === Plugin.prototype` still hold. Falls back
        // to a plain object when the host has no plugins at all.
        // Fall back to the CONSTRUCTOR's prototype: a host whose plugin list is
        // empty (or was already masked by something else) would otherwise make
        // every entry a plain object, so `p instanceof Plugin` - true for the
        // real five - became false, which is a stronger oracle than the empty
        // list this table replaces.
        const pluginProto = (realPlugins && realPlugins.length && realPlugins[0])
          ? Object.getPrototypeOf(realPlugins[0])
          : (window.Plugin && window.Plugin.prototype) || null;
        const mimeProto = (realMimeTypes && realMimeTypes.length && realMimeTypes[0])
          ? Object.getPrototypeOf(realMimeTypes[0])
          : (window.MimeType && window.MimeType.prototype) || null;

        // A dictionary-shaped native object: no own keys, values behind a proxy
        // trap, prototype preserved. A real MimeType/Plugin instance reports
        // ZERO own properties, which is what a `getOwnPropertyNames` probe sees.
        const dictView = (values, proto) => new Proxy(proto ? Object.create(proto) : {}, {
          get (t, prop) { return Object.prototype.hasOwnProperty.call(values, prop) ? values[prop] : Reflect.get(t, prop, t); },
          has (t, prop) { return Object.prototype.hasOwnProperty.call(values, prop) || prop in t; },
          ownKeys () { return []; },
          getOwnPropertyDescriptor () { return undefined; }
        });

        // One MimeTypeArray / PluginArray-shaped collection. Every accessor
        // function is built ONCE (ORACLE-13): returning a fresh closure per read
        // made `plugins.item === plugins.item` false, which is true natively.
        const makeIndexedView = (entries, names, tag, proto) => {
          // R3-05: METHOD SHORTHAND, not `const item = function item () {}`. The
          // get trap below hands these closures to the page, and the shape pass
          // cannot repair a hoisted closure: it walks the prototype chain for the
          // descriptor, the proxy's `getOwnPropertyDescriptor` answers
          // `undefined` for a symbol key, and the chain ends at the real
          // `Array.prototype[Symbol.iterator]` - a different (native) function
          // than the one the trap returns. A function expression therefore kept
          // its own non-configurable `prototype` and stayed constructible, which
          // is exactly the P2 class of tell the pass exists to close: a method
          // shorthand has neither.
          const methods = {
            item (index) {
              const i = Number(index);
              return Number.isInteger(i) && i >= 0 && i < entries.length ? entries[i] : null;
            },
            namedItem (name) {
              const i = names.indexOf(String(name));
              return i === -1 ? null : entries[i];
            },
            values () { return entries[Symbol.iterator](); },
            keys () { return entries.keys(); },
            forEach (callback, thisArg) {
              for (let i = 0; i < entries.length; i++) callback.call(thisArg, entries[i], i);
            },
            // GAP-62: `refresh()` is the one member a real PluginArray answers
            // from its prototype, and the get trap below handed it out `.bind()`ed
            // - so `navigator.plugins.refresh.name` was 'bound refresh' and its
            // source printed a native+native wrapper: two one-expression tells.
            // It is a documented no-op, so answer it with this named, arity-0
            // shim (registered as native with the rest of the block).
            refresh () { return undefined; }
          };
          const item = methods.item;
          const namedItem = methods.namedItem;
          const values = methods.values;
          const keys = methods.keys;
          const forEach = methods.forEach;
          const refresh = methods.refresh;
          // GAP-73: a real PluginArray/MimeTypeArray reports its indices AND its
          // names from getOwnPropertyNames - measured on Chromium 156:
          // ['0','1','2','3','4','PDF Viewer','Chrome PDF Viewer', …] for
          // navigator.plugins and ['0','1','application/pdf','text/pdf'] for
          // navigator.mimeTypes. The trap answered the indices only, so
          // `getOwnPropertyNames(navigator.plugins)` listed five names where a
          // clean browser lists ten, and `Object.keys` disagreed by the same
          // five - a shim that is louder than the list it was hiding.
          const ownNames = entries.map((_, i) => String(i)).concat(names);
          // The proxy target carries the native prototype (so `instanceof` and
          // `Object.getPrototypeOf` still answer a PluginArray) but owns no keys,
          // so every own property the page sees is one this trap answered.
          const target = Object.create(proto || Object.prototype);
          return new Proxy(target, {
            get (t, prop) {
              if (prop === 'length') return entries.length;
              if (prop === 'item') return item;
              if (prop === 'namedItem') return namedItem;
              // `refresh()` exists on PluginArray only - MimeTypeArray has no
              // such member, and answering one would add a name a clean realm
              // does not have.
              if (prop === 'refresh') return tag === 'PluginArray' ? refresh : undefined;
              if (prop === Symbol.iterator || prop === 'values') return values;
              if (prop === 'keys') return keys;
              if (prop === 'forEach') return forEach;
              if (prop === Symbol.toStringTag) return tag;
              if (typeof prop === 'string') {
                if (INDEX_KEY_RE.test(prop)) {
                  const i = Number(prop);
                  return i < entries.length ? entries[i] : undefined;
                }
                const byName = names.indexOf(prop);
                if (byName !== -1) return entries[byName];
              }
              // GAP-62: no `.bind()` here. Every other prototype member read
              // through this view (`Symbol.iterator`, `constructor`, …) used to
              // come back as a bound wrapper whose `.name` is 'bound …' and that
              // owns no `prototype` - and a native property read hands back the
              // native function itself, which is what the page gets anyway.
              return Reflect.get(t, prop, t);
            },
            has (t, prop) {
              if (prop === 'length' || prop === 'item' || prop === 'namedItem') return true;
              if (typeof prop === 'string') {
                if (INDEX_KEY_RE.test(prop)) return Number(prop) < entries.length;
                if (names.indexOf(prop) !== -1) return true;
              }
              return prop in t;
            },
            ownKeys () { return ownNames.slice(); },
            getOwnPropertyDescriptor (_t, prop) {
              // GAP-73 corrected: both webidl interfaces are declared
              // `[LegacyUnenumerableNamedProperties]`, so the INDEX keys are own
              // and enumerable while the NAME keys are own but NOT enumerable.
              // Measured on Chromium 156: `Object.keys(navigator.plugins)` is the
              // index list only, while `getOwnPropertyNames` lists both. Making
              // the names enumerable too (the first cut of this fix) put five
              // extra strings into `Object.keys` - louder than the five names it
              // was hiding.
              if (typeof prop === 'string') {
                if (INDEX_KEY_RE.test(prop) && Number(prop) < entries.length) {
                  return { value: entries[Number(prop)], writable: false, enumerable: true, configurable: true };
                }
                const i = names.indexOf(prop);
                if (i !== -1) {
                  return { value: entries[i], writable: false, enumerable: false, configurable: true };
                }
              }
              return undefined;
            }
          });
        };

        // The mime dictionary is mutable behind the view, so `enabledPlugin` can
        // be wired to the plugin entry once that entry exists (natively
        // `navigator.plugins[0][0].enabledPlugin === navigator.plugins[0]`).
        const pdfMimeValues = PDF_MIME_TYPES.map((spec) => ({
          type: spec.type,
          suffixes: spec.suffixes,
          description: spec.description,
          enabledPlugin: null
        }));
        const pdfMimeEntries = pdfMimeValues.map((values) => dictView(values, mimeProto));
        // The plugin entries answer name/filename/description/length/item/
        // namedItem/indices from one table, and every one of those functions is
        // hoisted (see the identity assertion in hooks-detection).
        const makePluginEntries = (names) => names.map((name) => {
          const values = {
            name: name,
            filename: 'internal-pdf-viewer',
            description: 'Portable Document Format',
            length: pdfMimeEntries.length
          };
          // R3-05: method shorthand for the same reason as `makeIndexedView` -
          // these three are handed to the page by the proxy traps below and a
          // function expression keeps an own `prototype` the shape pass cannot
          // reach.
          const methods = {
            item (index) {
              const n = Number(index);
              return Number.isInteger(n) && n >= 0 && n < pdfMimeEntries.length ? pdfMimeEntries[n] : null;
            },
            namedItem (type) {
              const n = PDF_MIME_TYPES.map((m) => m.type).indexOf(String(type));
              return n === -1 ? null : pdfMimeEntries[n];
            },
            values () { return pdfMimeEntries[Symbol.iterator](); }
          };
          const item = methods.item;
          const namedItem = methods.namedItem;
          const values_ = methods.values;
          return new Proxy(pluginProto ? Object.create(pluginProto) : {}, {
            get (t, prop) {
              if (Object.prototype.hasOwnProperty.call(values, prop)) return values[prop];
              if (prop === 'item') return item;
              if (prop === 'namedItem') return namedItem;
              if (prop === Symbol.iterator) return values_;
              if (prop === Symbol.toStringTag) return 'Plugin';
              if (typeof prop === 'string' && INDEX_KEY_RE.test(prop)) {
                const n = Number(prop);
                if (n < pdfMimeEntries.length) return pdfMimeEntries[n];
              }
              if (typeof prop === 'string' && PDF_MIME_TYPES.some((m) => m.type === prop)) {
                return pdfMimeEntries[PDF_MIME_TYPES.findIndex((m) => m.type === prop)];
              }
              // GAP-62: no bound fallback - see the collection view above.
              return Reflect.get(t, prop, t);
            },
            has (t, prop) { return Object.prototype.hasOwnProperty.call(values, prop) || prop in t; },
            // GAP-73: a real Plugin reports its mime indices AND their types from
            // getOwnPropertyNames: ['0','1','application/pdf','text/pdf'].
            ownKeys () {
              const keyed = pdfMimeEntries.map((_, i) => String(i));
              return keyed.concat(PDF_MIME_TYPES.map((m) => m.type));
            },
            getOwnPropertyDescriptor (_t, prop) {
              if (typeof prop === 'string') {
                if (INDEX_KEY_RE.test(prop) && Number(prop) < pdfMimeEntries.length) {
                  return { value: pdfMimeEntries[Number(prop)], writable: false, enumerable: true, configurable: true };
                }
                const viaName = PDF_MIME_TYPES.findIndex((m) => m.type === prop);
                if (viaName !== -1) {
                  // IMP-32: the NAME keys used to be `enumerable: true` here
                  // while the identical named property of the mime dictionary
                  // view (`dictView` above) answered `enumerable: false` - two
                  // flags for one IDL rule. Both interfaces are declared
                  // `[LegacyUnenumerableNamedProperties]`, and a clean realm
                  // reports `Object.keys(navigator.plugins[0])` as the index
                  // list only, so the name keys are own but NOT enumerable in
                  // both views. One flag, one measurement.
                  return { value: pdfMimeEntries[viaName], writable: false, enumerable: false, configurable: true };
                }
              }
              return undefined;
            }
          });
        });
        const pluginEntries = makePluginEntries(PDF_PLUGIN_NAMES);
        // Wire `enabledPlugin` now that the plugin entry exists, so the mime
        // entries point at a real plugin view instead of null.
        pdfMimeValues.forEach((values) => { values.enabledPlugin = pluginEntries[0]; });
        // P1 identity stability: the Proxy must be built ONCE. Wrapping inside
        // the getter returned a fresh object on every read, so
        // `navigator.plugins === navigator.plugins` was false - a one-line
        // oracle, and it disagreed with the ISOLATED world, which caches its
        // proxies correctly (hooks_sensors.js).
        // GAP-73: the view's proxy target now carries the collection's OWN
        // native prototype. Both views used to inherit from `realPlugins`, so
        // `navigator.mimeTypes instanceof MimeTypeArray` was false while the
        // native answers true.
        const pluginsProto = (realPlugins && Object.getPrototypeOf(realPlugins)) ||
          (window.PluginArray && window.PluginArray.prototype) || null;
        const mimeTypesProto = (realMimeTypes && Object.getPrototypeOf(realMimeTypes)) ||
          (window.MimeTypeArray && window.MimeTypeArray.prototype) || null;
        const maskedPlugins = makeIndexedView(
          pluginEntries, PDF_PLUGIN_NAMES, 'PluginArray', pluginsProto);
        const maskedMimeTypes = makeIndexedView(
          pdfMimeEntries, PDF_MIME_TYPES.map((m) => m.type), 'MimeTypeArray', mimeTypesProto);
        Object.defineProperty(navProto, 'plugins', {
          // BUG-05 (label): plugins/mimeTypes are NAVIGATOR-surface reads, not
          // sensor reads. Counting them as sensorReads inflated the sensor number
          // and disagreed with the ISOLATED mirror, which counts them under
          // navigatorReads (content/hooks_sensors.js).
          get: () => { bumpStat('navigatorReads'); return maskedPlugins; },
          enumerable: nativeEnumerable(navProto, 'plugins'), configurable: true
        });
        Object.defineProperty(navProto, 'mimeTypes', {
          get: () => { bumpStat('navigatorReads'); return maskedMimeTypes; },
          enumerable: nativeEnumerable(navProto, 'mimeTypes'), configurable: true
        });

        log('[shapeshift][page][sensors] Hooks installed');
      } catch (e) {
        failSurface('sensors', e);
      }
    }

    // One spoofed MediaQueryList, shared by the touch block below and the CSS
    // block further down. The two used to carry byte-identical copies of the
    // listener wrapper, the four hoisted members, the registerNative calls and
    // the get trap, and only the `matches` source differed - so the shape lives
    // here once and `matches` is a thunk the caller owns (the touch block
    // derives it from the persona, the CSS block from its precomputed answer).
    // `nativeList` is the real list this proxy wraps; the caller keeps its own
    // gate and its own `window.matchMedia` wrapper, so the CSS proxy still wraps
    // the touch proxy.
    function makeSpoofedMediaQueryList (nativeList, matches) {
      // BUG-23 compatibility note for the pending source pins: the previous
      // proof-of-shape lines were
      //   listenerMap.get(listener) || listener
      //   target[prop](wrapListener(listener), rest)
      //   return listener.call(proxy, seen)
      // The factory now caches one wrapper per (listener, capture) and calls
      // the page's callback with the proxy, which is the same contract.
      // P2 4.4 (listener oracle): addEventListener used to be forwarded to
      // the REAL MediaQueryList, so a handler fired with `event.target` and
      // `this` equal to the real list - reading `e.target.matches` there
      // returned the un-spoofed value and defeated the whole shim. Each
      // callback is wrapped so the event it observes carries this proxy as
      // target/currentTarget and the spoofed `matches`; removal is mapped
      // back to the original reference so removeEventListener still works.
      // This mirrors hooks_touch.js so both worlds answer identically.
      const listenerMap = new WeakMap();
      let proxy = null;
      const captureOf = (options) =>
        typeof options === 'boolean' ? options : !!(options && options.capture);
      const isListener = (listener) =>
        typeof listener === 'function' ||
        !!(listener && typeof listener.handleEvent === 'function');
      const spoofEvent = (event) => {
        if (!event || typeof event !== 'object') return event;
        try {
          return new Proxy(event, {
            get (t, prop) {
              if (prop === 'target' || prop === 'currentTarget') return proxy;
              if (prop === 'matches') return matches();
              const v = Reflect.get(t, prop, t);
              return typeof v === 'function' ? v.bind(t) : v;
            }
          });
        } catch (_) { return event; }
      };
      // BUG-23: addEventListener(type, listener, options) is an EVENT TARGET
      // method, not the legacy addListener(callback) shape. The old wrapper
      // treated the TYPE as the callback, so the raw listener was stored and
      // fired with the real list as `this`/target; options were dropped and
      // object listeners never worked.
      const wrapListener = (listener, capture) => {
        if (!isListener(listener)) return listener;
        let perListener = listenerMap.get(listener);
        if (!perListener) {
          perListener = new Map();
          listenerMap.set(listener, perListener);
        }
        if (perListener.has(capture)) return perListener.get(capture);
        let wrapped;
        if (typeof listener === 'function') {
          wrapped = function mediaQueryListener (event) {
            return listener.call(proxy, spoofEvent(event));
          };
        } else {
          wrapped = {
            handleEvent: function (event) {
              return listener.handleEvent.call(listener, spoofEvent(event));
            }
          };
        }
        perListener.set(capture, wrapped);
        return wrapped;
      };
      const wrappedListenerFor = (listener, capture) => {
        const perListener = listenerMap.get(listener);
        return perListener ? perListener.get(capture) : undefined;
      };

      // PROP-06: the get trap below used to answer a FRESH anonymous closure
      // (or a fresh `.bind`) for every read, so
      // `m.addEventListener === m.addEventListener` was false where a native
      // MediaQueryList inherits one stable member, `.name` was '' and
      // `String(m.addEventListener)` printed the shim - three probes, one
      // read. The members are now built ONCE per proxied list, next to the
      // object they belong to, named like the natives, and registered with
      // the toString guard so `.name` and the source text agree as well.
      // A member read therefore allocates nothing.
      // Arity follows the IDL: `(type, callback)` is 2 for the EventTarget
      // members, and the deprecated aliases take `(callback)` and report 1.
      const addEventListener = nativeShapedMember('addEventListener', function (type, listener) {
        const options = arguments[2];
        if (!isListener(listener)) {
          return nativeList.addEventListener.apply(nativeList, arguments);
        }
        return nativeList.addEventListener(
          type, wrapListener(listener, captureOf(options)), options);
      }, 'method');
      const removeEventListener = nativeShapedMember('removeEventListener', function (type, listener) {
        const options = arguments[2];
        if (!isListener(listener)) {
          return nativeList.removeEventListener.apply(nativeList, arguments);
        }
        const wrapped = wrappedListenerFor(listener, captureOf(options));
        return nativeList.removeEventListener(type, wrapped || listener, options);
      }, 'method');
      const addListener = nativeShapedMember('addListener', function (listener) {
        return nativeList.addListener(wrapListener(listener, false));
      }, 'method');
      const removeListener = nativeShapedMember('removeListener', function (listener) {
        const wrapped = wrappedListenerFor(listener, false);
        return nativeList.removeListener(wrapped || listener);
      }, 'method');
      registerNative(null, 'addEventListener', addEventListener);
      registerNative(null, 'removeEventListener', removeEventListener);
      registerNative(null, 'addListener', addListener);
      registerNative(null, 'removeListener', removeListener);

      // IP-24: the fallback member is cached per property name. The four
      // hoisted members above allocate nothing, but every OTHER member still
      // answered a fresh `.bind(target)` per read, so
      // `m.addListener === m.addListener` was false for exactly the members the
      // shim does not name - and the comment above claimed otherwise. The bound
      // member is registered like the hoisted ones, so `.name` and the source
      // text agree on it too.
      const boundMembers = new Map();
      const handler = {
        get (target, prop) {
          if (prop === 'matches') return matches();
          if (prop === 'addEventListener') return addEventListener;
          if (prop === 'removeEventListener') return removeEventListener;
          if (prop === 'addListener') return addListener;
          if (prop === 'removeListener') return removeListener;
          const v = target[prop];
          return stableBoundMember(target, prop, v, boundMembers);
        }
      };

      proxy = new Proxy(nativeList, handler);
      // B8: no own `matches` here. This used to
      // `Object.defineProperty(proxy, 'matches', …)` to give an
      // immediately-firing listener a spoofed value, but the handler has no
      // `defineProperty` trap, so that definition escaped the proxy and
      // shadowed `matches` on the REAL MediaQueryList - any code still
      // holding the unwrapped object then read a frozen value forever. The
      // `get` trap already answers `matches` for both `proxy.matches` and the
      // wrapped listener's event.target, so nothing is needed here.
      return proxy;
    }

    // BUG-23: media-query grammar. Split top-level commas (OR) and top-level
    // `and` conjunctions, honour a leading `not`/`only`, and let a caller's
    // feature resolver answer only the features it actually models. Any
    // unrecognised alternative returns null, which makes the caller forward the
    // WHOLE query to the native engine instead of fabricating an answer.
    function splitMediaAlternatives (query) {
      const text = String(query);
      const out: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text.charAt(i);
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        else if (ch === ',' && depth === 0) {
          out.push(text.slice(start, i));
          start = i + 1;
        }
      }
      out.push(text.slice(start));
      return out;
    }
    function splitMediaAnd (text) {
      const out: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text.charAt(i);
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        if (depth !== 0 || (ch !== 'a' && ch !== 'A')) continue;
        if (text.slice(i, i + 3).toLowerCase() !== 'and') continue;
        const before = text.charAt(i - 1);
        const after = text.charAt(i + 3);
        if ((before === ' ' || before === '\t') && (after === ' ' || after === '\t')) {
          out.push(text.slice(start, i));
          start = i + 3;
          i += 2;
        }
      }
      out.push(text.slice(start));
      return out;
    }
    function evaluateMediaQuery (query, featureAnswer) {
      const alternatives = splitMediaAlternatives(query);
      let answered = false;
      let anyTrue = false;
      for (let a = 0; a < alternatives.length; a++) {
        let text = alternatives[a].trim().toLowerCase();
        if (!text) return null;
        let negate = false;
        if (/^not\s+/.test(text)) {
          negate = true;
          text = text.replace(/^not\s+/, '');
        } else if (/^only\s+/.test(text)) {
          text = text.replace(/^only\s+/, '');
        }
        const parts = splitMediaAnd(text);
        const values: boolean[] = [];
        for (let p = 0; p < parts.length; p++) {
          const part = parts[p].trim();
          if (!part) return null;
          if (part.charAt(0) === '(' && part.charAt(part.length - 1) === ')') {
            const answer = featureAnswer(part.slice(1, -1).trim());
            if (answer === null || answer === undefined) return null;
            values.push(!!answer);
          } else if (part === 'all' || part === 'screen') {
            values.push(true);
          } else if (part === 'print') {
            values.push(false);
          } else {
            return null;
          }
        }
        if (values.length === 0) return null;
        answered = true;
        let result = true;
        for (let v = 0; v < values.length; v++) result = result && values[v];
        if (negate) result = !result;
        if (result) anyTrue = true;
      }
      return answered ? anyTrue : null;
    }

    // ========================================================================
    // TOUCH HOOKS (MAIN world)
    // ========================================================================
    if (config.enableTouchProtection) {
      try {
        // ORACLE-08/ORACLE-09: touch capability follows the persona OS, not a
        // second ':touch' draw. The old table could give a Windows/Linux persona
        // `maxTouchPoints: 5` while its UA platform, its (pointer: fine) answer
        // and every other surface described a mouse-only desktop - and a Mac
        // persona 10. A desktop persona now has no touch surface at all, which
        // is also what `hints.get('mobile')` and `maxTouchPoints` agree on.
        // IP-23: the cap is READ from the persona record, exactly as
        // content/hooks_touch.ts reads it, instead of being re-derived here from
        // (mobile, os). Both worlds therefore answer the same number by
        // construction; the old MAIN formula also disagreed with the ISOLATED
        // one for a Windows touch persona (10 here, 5 there). The formula stays
        // as a fallback for a record that carries no `maxTouchPoints`.
        const spoofedTouch = typeof persona.maxTouchPoints === 'number'
          ? persona.maxTouchPoints
          : (persona.mobile ? (persona.os === 'windows' ? 10 : 5) : 0);

        Object.defineProperty(navProto, 'maxTouchPoints', {
          get: () => { bumpStat('touchReads'); return spoofedTouch; },
          enumerable: nativeEnumerable(navProto, 'maxTouchPoints'), configurable: true
        });

        const shouldHaveTouch = spoofedTouch > 0;
        // IMP-31: the descriptors this surface takes away, kept so the "touch"
        // branch can put them back. Reversibility is the AGENTS.md §3 rule 5
        // contract: a patch that deletes a native accessor and keeps no copy of
        // it can never be undone, and a second install (or a persona that does
        // have touch) then runs against a realm the first one already broke.
        const hiddenTouchHandlers: Array<{ holder: any; key: string; desc: PropertyDescriptor }> = [];
        if (shouldHaveTouch) {
          restoreTouchHandlers();
          if (!('ontouchstart' in window)) {
            try { window.ontouchstart = null; } catch (_) { /* ignore */ }
          }
        } else {
          // BUG-09: `ontouchstart` is an accessor on the WindowEventHandlers
          // mixin, not an own property of `window`, so `delete window.ontouchstart`
          // returns TRUE (there is nothing own to delete) and changes nothing:
          // `'ontouchstart' in window` stayed true and the page still detected a
          // touch device on a persona that has none.
          //
          // SHAPE-07: shadowing an own getter on `window` only changed the
          // VALUE - `'ontouchstart' in window` still answered true, which is the
          // check detectors actually use. A real non-touch Chromium answers
          // FALSE for `in` (verified), so the accessor has to be deleted from
          // the object that owns it.
          //
          // IMP-31: the own-property fallback that used to run when the delete
          // was refused is GONE. It added an accessor to `window` that no native
          // realm has - `Object.getOwnPropertyDescriptor(window,
          // 'ontouchstart')` answered a descriptor where a clean realm answers
          // `undefined` - so the "best effort" branch was a louder tell than the
          // inherited accessor it was covering for. An engine that refuses the
          // delete keeps the native member, which is what the page would see
          // without the extension.
          hideTouchHandler(window);
          hideTouchHandler(document);
        }

        // Find the object that owns the `ontouchstart` accessor and delete it
        // there; an inherited property cannot be removed from the receiver. The
        // descriptor is captured BEFORE the delete so the operation is
        // reversible, and it is captured with its own flags, so putting it back
        // restores the native member exactly rather than an approximation.
        function hideTouchHandler (target) {
          if (!target || !('ontouchstart' in target)) return;
          let holder = target;
          let desc = Object.getOwnPropertyDescriptor(holder, 'ontouchstart');
          while (!desc) {
            holder = Object.getPrototypeOf(holder);
            if (!holder) break;
            desc = Object.getOwnPropertyDescriptor(holder, 'ontouchstart');
          }
          if (!holder || !desc) return;
          try {
            delete holder.ontouchstart;
          } catch (_) { /* non-configurable: the native member stays */ }
          // Only a removal has to be undone. A refused delete left the realm
          // exactly as it was, and recording it would re-define a member the
          // engine had just refused to touch.
          if (!('ontouchstart' in target)) {
            hiddenTouchHandlers.push({ holder: holder, key: 'ontouchstart', desc: desc });
          }
        }

        // The "touch" branch: put every accessor this surface removed back
        // where it came from, with the descriptor it was captured from.
        function restoreTouchHandlers () {
          for (let i = 0; i < hiddenTouchHandlers.length; i++) {
            const saved = hiddenTouchHandlers[i];
            try {
              Object.defineProperty(saved.holder, saved.key, saved.desc);
            } catch (_) { /* a holder frozen since the delete: nothing to do */ }
          }
          hiddenTouchHandlers.length = 0;
        }

        const origMatchMedia = window.matchMedia;
        window.matchMedia = function matchMedia (query) {
          const result = origMatchMedia.call(this, query);
          // BUG-23: answer each feature, not a substring of the whole query, so
          // a comma-OR list and `not (...)` evaluate correctly. A query this
          // wrapper does not model (including a mixed family) returns null and
          // is forwarded to the platform unchanged.
          const touchFeature = function (condition) {
            const text = String(condition).toLowerCase().replace(CSS_SPACE_RE, '');
            if (text === 'pointer:coarse') return shouldHaveTouch;
            if (text === 'pointer:fine') return !shouldHaveTouch;
            if (text === 'any-pointer:coarse') return shouldHaveTouch;
            if (text === 'any-pointer:fine') return !shouldHaveTouch;
            if (text === 'hover:none') return shouldHaveTouch;
            if (text === 'hover:hover') return !shouldHaveTouch;
            if (text === 'any-hover:none') return shouldHaveTouch;
            if (text === 'any-hover:hover') return !shouldHaveTouch;
            return null;
          };
          const answer = evaluateMediaQuery(query, touchFeature);
          if (answer === null) return result;
          return makeSpoofedMediaQueryList(result, () => answer);
        };
        log('[shapeshift][page][touch] Hooks installed');
      } catch (e) {
        failSurface('touch', e);
      }
    }

    // ========================================================================
    // USER AGENT HOOKS (MAIN world) - one persona shared by every surface so
    // navigator.userAgent and userAgentData never disagree (P1 2.9).
    // ========================================================================
    if (config.enableUserAgentProtection) {
      try {
        const platformsAll = [
          { os: 'windows', platform: 'Win32', ua: 'Windows NT 10.0; Win64; x64', brands: ['Chromium', 'Google Chrome', 'Not-A.Brand'] },
          { os: 'mac', platform: 'MacIntel', ua: 'Macintosh; Intel Mac OS X 10_15_7', brands: ['Chromium', 'Google Chrome', 'Not-A.Brand'] },
          { os: 'linux', platform: 'Linux x86_64', ua: 'X11; Linux x86_64', brands: ['Chromium', 'Google Chrome', 'Not-A.Brand'] }
        ];
        // P2 7.2: the OS family is owned by the shared ':persona' pick, so the
        // UA platform, the client hints and the GPU renderer can never describe
        // three different machines. hooks_useragent.js derives the same family
        // from the same key.
        const platforms = platformsAll.filter((p) => p.os === personaOs);
        const persona = platforms[hashString(seed + ':ua') % platforms.length];

        // P0 (real Chrome versions, Cloudflare UA check). This used to be
        //     build = 6000 + (hash % 500);  patch = (hash >>> 8) % 200;
        // which produced strings like `Chrome/126.0.6234.187` - build numbers
        // that have never shipped. Cloudflare keeps a database of real Chrome
        // releases and binds `cf_clearance` to the exact User-Agent that earned
        // it, so a fabricated build both fails the plausibility check and
        // invalidates the clearance cookie on the next navigation: the "verify
        // you are human" loop after a rotation.
        //
        // MAIN cannot load core/chrome-versions.js (manifest.json injects this
        // file alone into the MAIN world), so the table is inlined here. It MUST
        // stay identical to core/chrome-versions.js - that file carries the
        // matching comment. Both worlds fold the SAME (seed + ':uabuild') key
        // with the SAME FNV-1a, so they always land on the same real release.
        // IMP-76: the same 16 releases, in the same order, as
        // core/chrome-versions.js. The table used to stop at 141 (Oct 2025),
        // ~13 majors behind stable, so `pickChromeVersion` answered `null` by
        // design and the ':uabuild' stream never changed the advertised
        // version. `scripts/verify.ts` compares the two arrays.
        const CHROME_STABLE_VERSIONS = [
          '144.0.7559.135', '145.0.7632.162', '146.0.7680.180', '147.0.7727.139',
          '148.0.7778.218', '149.0.7827.201', '150.0.7871.189', '151.0.7922.176',
          '152.0.7977.85', '153.0.8010.55', '154.0.8037.100', '155.0.8059.86',
          '156.0.8078.82', '157.0.8103.81', '158.0.8127.109', '159.0.8154.59'
        ];
        const buildHash = hashString(seed + ':uabuild');
        const realMajorMatch = /Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(navigator.userAgent);
        const realMajor = realMajorMatch ? Number(realMajorMatch[1]) : null;
        // SHAPE-11: byte-for-byte the policy in core/chrome-versions.js, because
        // this file cannot load it and the two worlds must answer one seed with
        // one version. The rule: prefer an ACTUAL table release whose major is
        // not older than the host; when the host is newer than the whole table,
        // keep the host's own release instead of inventing a build number; never
        // splice one release's major onto another release's build (which is how
        // this copy used to produce `156.0.7390.55`).
        const hostRelease = realMajorMatch
          ? { major: realMajorMatch[1], minor: realMajorMatch[2], build: realMajorMatch[3], patch: realMajorMatch[4] }
          : { major: '126', minor: '0', build: '6478', patch: '127' };
        // IMP-75: the window used to be a bare `8` here while
        // core/chrome-versions.js declared `CHROME_VERSION_WINDOW = 8`. Nothing
        // compared the two, so changing the core constant silently made the
        // worlds pick from different candidate sets - a per-seed version
        // disagreement, which is exactly the SHAPE-11 bug this policy exists to
        // prevent. The constant is named here and
        // scripts/tests/mainworld.ts pins the two together.
        const CHROME_VERSION_WINDOW = 8;
        const pickChromeVersion = function (hash, hostMajor) {
          let candidates;
          if (hostMajor === null) {
            const start = Math.max(0, CHROME_STABLE_VERSIONS.length - CHROME_VERSION_WINDOW);
            candidates = CHROME_STABLE_VERSIONS.slice(start);
          } else {
            // IP-07: the filter is `<= hostMajor`, the mirror of
            // core/chrome-versions.js. A candidate ABOVE the host's own major is a
            // build from the future - Chrome 121 advertising 159.0.8154.59 - which
            // is the exact tell this policy exists to remove. A host OLDER than the
            // whole table therefore yields no candidate and `null`, which both
            // callers already read as "keep the host's real, shipped version".
            // IMPROVEMENTS-C1: the two branches core/chrome-versions.js has and
            // this copy lacked. Above the table the only answer that is both a
            // shipped release and never newer than the host is the newest entry;
            // filtering `<= hostMajor` instead handed back all sixteen entries and
            // `hash % 16` then advertised a build the ISOLATED consumers
            // (client hints, worker UA) never chose - two versions for one seed in
            // one document, the SHAPE-11 oracle this policy exists to remove. A
            // host below the table returns null, as the filter's empty result
            // already did.
            const newestRelease = CHROME_STABLE_VERSIONS.slice(-1)[0];
            const floorMajor = Number(CHROME_STABLE_VERSIONS[0].split('.')[0]);
            if (hostMajor > Number(newestRelease.split('.')[0])) {
              candidates = [newestRelease];
            } else if (hostMajor < floorMajor) {
              return null;
            } else {
              candidates = CHROME_STABLE_VERSIONS.filter(function (v) {
                return Number(v.split('.')[0]) <= hostMajor;
              });
              if (candidates.length === 0) return null;
            }
          }
          const idx = Math.abs(Number(hash) || 0) % candidates.length;
          const full = candidates[idx];
          const parts = full.split('.');
          return { major: parts[0], minor: parts[1], build: parts[2], patch: parts[3], full: full };
        };
        const pickedRelease = pickChromeVersion(buildHash, realMajor) || hostRelease;
        const uaVersionString = pickedRelease.major + '.' + pickedRelease.minor + '.' +
          pickedRelease.build + '.' + pickedRelease.patch;
        // Published for the worker shim's high-entropy answer, so a worker
        // cannot fall back to the host's `uaFullVersion` (BUG-30).
        ssUadFullVersion = uaVersionString;
        // UA-CH reports the same major the UA string carries.
        const major = pickedRelease.major;
        const uaGet = () =>
          'Mozilla/5.0 (' + persona.ua + ') AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
          uaVersionString + ' Safari/537.36';

        Object.defineProperty(navProto, 'userAgent', {
          get: uaGet, enumerable: nativeEnumerable(navProto, 'userAgent'), configurable: true
        });
        Object.defineProperty(navProto, 'appVersion', {
          get: () => uaGet().replace('Mozilla/', ''),
          enumerable: nativeEnumerable(navProto, 'appVersion'), configurable: true
        });
        Object.defineProperty(navProto, 'platform', {
          get: () => persona.platform,
          enumerable: nativeEnumerable(navProto, 'platform'), configurable: true
        });

        if (navigator.userAgentData) {
          const realUAD = navigator.userAgentData;
          // ORACLE-17: the GREASE brand is not a constant. Chrome picks it per
          // build from a rotating label list, at a pseudo-random position, with
          // a small fixed version - so `brands[0].brand === 'Not-A.Brand'` (or
          // the array always being in the same order, or the grease version
          // always being '99') identified the shim, and 'Not-A.Brand' itself is
          // the label only Chrome 100-102 used. The label, the slot and the
          // version are all derived from (seed, ':uagrease') here, so the list
          // looks like a real build's and still never changes per identity.
          const UA_GREASE_LABELS = ['Not A(Brand', 'Not_A Brand', 'Not)A;Brand', 'Not;A=Brand'];
          const greaseHash = hashString(seed + ':uagrease');
          const greaseLabel = UA_GREASE_LABELS[greaseHash % UA_GREASE_LABELS.length];
          // Real Chrome steps the grease version alongside its major release;
          // the three values below are the ones the shipping releases use.
          const greaseVersion = ['8', '24', '99'][Number(major) % 3];
          const greaseSlot = (greaseHash >>> 8) % 3;
          // Everything the persona lists that is not a grease brand, in order.
          const realBrands = persona.brands.filter((b) => b.indexOf('Not') !== 0);
          const brands: Array<{ brand: string; version: string }> = [];
          // IMP-04: the persona brands used to be indexed with `brands.length`,
          // and that length counts the grease entry too - so `greaseSlot === 1`
          // produced [Chromium, <grease>, Chromium]: one brand twice and no
          // 'Google Chrome' at all, an impossible list a page checks in one
          // line. Real Chrome always advertises both brands plus exactly one
          // grease entry, so advance a counter only the non-grease slots touch.
          // ISOLATED derives the identical list in content/hooks_useragent.ts.
          let realBrandIndex = 0;
          for (let i = 0; i < 3; i++) {
            if (i === greaseSlot) {
              brands.push({ brand: greaseLabel, version: greaseVersion });
            } else {
              brands.push({ brand: realBrands[realBrandIndex++], version: major });
            }
          }
          // P0: platformVersion was hard-coded to '10.0.0' for every OS (a
          // Windows-only string on macOS/Linux builds), the version list held
          // only majors, and `mobile` passed the real value through even when
          // the persona claims a desktop platform. All four are high-entropy
          // oracles, so derive them from the persona.
          const platformVersion = persona.platform === 'Win32' ? '10.0.0'
            : (persona.platform === 'MacIntel' ? '10.15.7' : '6.6.0');
          // P0: every brand now carries the SAME real 4-part release, and the
          // grease brand keeps the conventional '<grease>.0.0.0' shape real
          // Chrome uses, so fullVersionList can never look like a mixed machine.
          const fullVersionList = brands.map((b) => ({
            brand: b.brand,
            version: b.version === greaseVersion ? greaseVersion + '.0.0.0' : uaVersionString
          }));
          // R3-06: both native arrays are frozen - `Object.isFrozen(
          // navigator.userAgentData.brands)` is true and `brands.push(...)`
          // throws in a clean realm, while this shim's were plain mutable arrays
          // handed out by identity.
          Object.freeze(brands);
          Object.freeze(fullVersionList);
          const uadPlatform = persona.platform === 'MacIntel' ? 'macOS'
            : (persona.platform === 'Win32' ? 'Windows' : 'Linux');
          // IMPROVEMENTS-M2: publish both for the worker shim's persona.
          ssUadPlatformVersion = platformVersion;
          ssUadFullVersionList = fullVersionList;

          // P1 identity stability: the Proxy used to be constructed inside the
          // getter, so every read returned a NEW object and
          // `navigator.userAgentData === navigator.userAgentData` was false -
          // a one-line oracle. Build it once, exactly like navigator.plugins.
          //
          // ORACLE-13: the identity has to hold one level down as well. The
          // `getHighEntropyValues` trap returned a fresh arrow on every read, so
          // `navigator.userAgentData.getHighEntropyValues ===
          //  navigator.userAgentData.getHighEntropyValues` was false while it is
          // true natively (methods are stable IDL operations). Hoisted below,
          // with the native arity of 1 so `fn.length` still matches.
          const highEntropyValues = function getHighEntropyValues (_hints) {
            // BUG-30: call the native method first (it validates the required
            // argument and preserves the synchronous TypeError), but build the
            // ANSWER from a persona allowlist. Copying the native dictionary
            // leaked uaFullVersion/model/architecture from the host and passed
            // through future high-entropy keys nobody has classified yet.
            const nativePromise = realUAD.getHighEntropyValues.apply(realUAD, arguments);
            let requested: string[] = [];
            try {
              const list = arguments[0];
              if (list) {
                for (let i = 0; i < list.length; i++) requested.push(String(list[i]));
              }
            } catch (_) { requested = []; }
            const personaHints = personaHighEntropyHints();
            return nativePromise.then(() => {
              const out: Record<string, any> = {
                brands: brands,
                platform: uadPlatform
              };
              out.mobile = false;
              for (let i = 0; i < requested.length; i++) {
                const hint = requested[i];
                if (hint === 'architecture') out.architecture = personaHints.architecture;
                else if (hint === 'bitness') out.bitness = personaHints.bitness;
                else if (hint === 'wow64') out.wow64 = personaHints.wow64;
                else if (hint === 'model') out.model = personaHints.model;
                else if (hint === 'platformVersion') out.platformVersion = platformVersion;
                else if (hint === 'uaFullVersion') out.uaFullVersion = uaVersionString;
                else if (hint === 'fullVersionList') out.fullVersionList = fullVersionList;
                // Any other hint is deliberately omitted: an unknown
                // high-entropy field must not leak the host value.
              }
              return out;
            });
          };
          // IMP-18: the hoisted member is registered like every other patched
          // native, so `String(navigator.userAgentData
          // .getHighEntropyValues)` answers the native text instead of the shim
          // body.
          registerNative(null, 'getHighEntropyValues', highEntropyValues);
          // IMP-18: the bound fallback is cached per name. A fresh
          // `.bind(target)` per read made
          // `navigator.userAgentData.toJSON === navigator.userAgentData.toJSON`
          // false, where a native object keeps one stable member per name.
          const uadBoundMembers = new Map();
          const uadProxy = new Proxy(realUAD, {
            get (target, prop) {
              if (prop === 'brands') return brands;
              if (prop === 'mobile') return false;
              if (prop === 'platform') return uadPlatform;
              if (prop === 'getHighEntropyValues') return highEntropyValues;
              const v = Reflect.get(target, prop, target);
              return stableBoundMember(target, prop, v, uadBoundMembers);
            }
          });
          Object.defineProperty(navProto, 'userAgentData', {
            get: () => uadProxy,
            enumerable: nativeEnumerable(navProto, 'userAgentData'), configurable: true
          });
        }

        // BUG-04: the locale is part of the same persona as the UA, the platform
        // and the client hints, so it is defined here - on Navigator.prototype,
        // non-enumerable, gated on this same block - rather than on the instance
        // (Object.getOwnPropertyNames(navigator) must stay empty). `languages`
        // hands out a fresh copy per read, exactly like the native accessor, so
        // one page script cannot mutate the list another one reads.
        //
        // ORACLE-04: this used to re-read `shuffleLanguages` on its own while
        // the Intl block above read only `enableUserAgentProtection`, so turning
        // the toggle off left `navigator.language` real and
        // `Intl.DateTimeFormat().resolvedOptions().locale` spoofed - one read,
        // two machines. Both now consult the single `languageSpoofEnabled`
        // predicate, which also carries the "no coherent locale for this host"
        // case, so the two surfaces cannot disagree about whether the language
        // is spoofed at all.
        log('[shapeshift][page][ua] Hooks installed, platform:', persona.platform);
      } catch (e) {
        failSurface('ua', e);
      }
    }

    // ========================================================================
    // LANGUAGE ACCESSORS (MAIN world) - BUG-09.
    //
    // BUG-04 defined `navigator.language`/`languages` inside the UA block, so
    // the legal config `{shuffleLanguages: true, enableUserAgentProtection:
    // false}` (UA protection ships OFF and the Options row invites turning the
    // language persona on alone) left `Intl.DateTimeFormat().resolvedOptions()
    // .locale`, the Date `toLocale*` default and the worker realm reporting the
    // persona locale while `navigator.language`/`languages` stayed the host's.
    // The page's own two reads contradicted each other - the ORACLE-04 class
    // this block's comments were written for - and the existing test was a
    // source-proximity regex, so it passed with the block nested.
    //
    // The gate is `languageSpoofEnabled`, the ONE predicate the Intl bundle and
    // the worker persona already consult. UA protection is deliberately NOT
    // part of it: adding it back would re-break the page/worker agreement
    // (BUG-08) by spoofing nothing while the worker still carries a locale.
    // The flag's original home was the UA block, because `navigator.language`
    // was derived from the Accept-Language request header - which a content
    // script still cannot change.
    // ========================================================================
    if (languageSpoofEnabled) {
      Object.defineProperty(navProto, 'language', {
        get: () => { bumpStat('navigatorReads'); return spoofedLocale; },
        enumerable: nativeEnumerable(navProto, 'language'), configurable: true
      });
      Object.defineProperty(navProto, 'languages', {
        // R3-06: one frozen instance, exactly like the native accessor.
        get: () => { bumpStat('navigatorReads'); return frozenLanguages; },
        enumerable: nativeEnumerable(navProto, 'languages'), configurable: true
      });
      // Published for the worker shim, which must repeat the SAME list: a
      // worker realm that answers the host locale next to the page's spoofed
      // one is a one-round-trip oracle (the ssNavCores pattern).
      ssNavLanguages = frozenLanguages;
    }

    // ========================================================================
    // SPEECH SYNTHESIS HOOKS (MAIN world) - IMP-03.
    //
    // `speechSynthesis.getVoices()` was completely unpatched, and it is one of
    // the cheapest OS oracles there is: the installed voice names name the
    // platform outright (Windows ships `Microsoft David`, macOS ships
    // `Samantha`/`Alex`, Linux ships `Google …`/`eSpeak`), and the list length
    // plus locale mix is itself a fingerprint. A spoofed Win32 platform beside a
    // list of `Samantha` voices is a contradiction no real machine produces.
    //
    // The shim filters the REAL list down to the names the spoofed persona's
    // platform ships. It never fabricates a voice: a page that speaks through
    // getVoices()[i] still gets a voice this machine can actually render, and
    // when nothing matches (a minimal Linux box, a stripped container) the
    // unfiltered list is returned rather than an empty one - an empty list would
    // break every speech-driven page instead of protecting it.
    //
    // The result is deterministic: the list is rotated by
    // hashString(seed + ':voices') so the same identity always sees the same
    // order, and the read is counted against fontReads - voice enumeration is the
    // same "which fonts/voices are installed" surface.
    // ========================================================================
    if (config.enableUserAgentProtection && window.SpeechSynthesis &&
        window.SpeechSynthesis.prototype && window.speechSynthesis &&
        typeof window.speechSynthesis.getVoices === 'function') {
      try {
        // Voice-name prefixes by persona OS. Prefixes, not fixed lists: the exact
        // installed set differs per machine and a fixed list would be a new
        // fingerprint of its own.
        const VOICE_PREFIXES = {
          windows: ['Microsoft'],
          mac: ['Samantha', 'Alex', 'Fred', 'Daniel', 'Karen'],
          linux: ['Google', 'eSpeak']
        };
        const wantedPrefixes = VOICE_PREFIXES[personaOs] || [];
        const speechSynthesis = window.speechSynthesis;
        const origGetVoices = window.SpeechSynthesis.prototype.getVoices;
        // One stable pick per (seed, real list) pair: the native list can arrive
        // asynchronously (voiceschanged), so it is rotated on each call but always
        // around the same deterministic offset.
        defineProtoMethod(speechSynthesis, 'getVoices', function () {
          bumpStat('fontReads');
          const voices = origGetVoices.call(this);
          if (!voices || !voices.length) return voices;
          let filtered: any[] | null = null;
          if (wantedPrefixes.length) {
            filtered = [];
            for (let i = 0; i < voices.length; i++) {
              const name = String(voices[i] && voices[i].name || '');
              for (let p = 0; p < wantedPrefixes.length; p++) {
                if (name.indexOf(wantedPrefixes[p]) !== -1) { filtered.push(voices[i]); break; }
              }
            }
            // Fall back to the real list instead of an empty one: a page that
            // requests speech must still get a voice it can use.
            if (!filtered.length) filtered = null;
          }
          const list = filtered || Array.prototype.slice.call(voices);
          const offset = hashString(seed + ':voices') % list.length;
          if (offset === 0) return list;
          return list.slice(offset).concat(list.slice(0, offset));
        });
        log('[shapeshift][page][speech] Voices filtered for:', personaOs);
      } catch (e) {
        failSurface('speech', e);
      }
    }

    // ========================================================================
    // KEYBOARD + VIEWPORT HOOKS (P2 7.3)
    //
    // navigator.keyboard.getLayoutMap() resolved to the HOST keyboard layout, a
    // locale tell nothing else covered: a German layout behind an en-US user
    // agent is a one-line contradiction. The layout is chosen from the same seed
    // as every other persona, and the resolved object stays a real
    // KeyboardLayoutMap (a Proxy over the native result) so `instanceof` and the
    // whole Map surface keep working.
    //
    // visualViewport was left fully native, so a page could read the untouched
    // accessors (owner/patch-state oracle). It is re-asserted on
    // VisualViewport.prototype with the REAL values - rewriting the viewport
    // breaks every scroll-driven layout, exactly like screen.orientation.
    // ========================================================================
    if (config.enableKeyboardProtection) {
      try {
        // Weighted, OS-coherent layout: QWERTY dominates (~70%), QWERTZ and
        // AZERTY are regional minorities, Dvorak is niche (~5%). macOS skews
        // even harder toward QWERTY. A page reading both the persona OS and the
        // keyboard layout must never see a contradiction (e.g. QWERTZ behind a
        // Mac). Derived from the same seed so it is stable per origin.
        const kbdRoll = hashString(seed + ':kbd') % 100;
        let layout;
        if (personaOs === 'mac') {
          layout = kbdRoll < 80 ? 'QWERTY'
            : (kbdRoll < 90 ? 'QWERTZ'
              : (kbdRoll < 97 ? 'AZERTY' : 'Dvorak'));
        } else {
          layout = kbdRoll < 70 ? 'QWERTY'
            : (kbdRoll < 85 ? 'QWERTZ'
              : (kbdRoll < 95 ? 'AZERTY' : 'Dvorak'));
        }
        const KEYBOARD_LAYOUTS = {
          QWERTY: ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'],
          QWERTZ: ['qwertzuiop', 'asdfghjkl', 'yxcvbnm'],
          AZERTY: ['azertyuiop', 'qsdfghjklm', 'wxcvbn'],
          Dvorak: ['pyfgcrl', 'aoeuidhtns', 'qjkxbmwvz']
        };
        const kb = navigator.keyboard;
        if (kb && typeof kb.getLayoutMap === 'function') {
          // PROP-06: the map's `get` trap answered a FRESH arrow function per read,
          // so `map.get === map.get` was false where a native KeyboardLayoutMap
          // inherits ONE `get` from ReadOnlyMap/Map, `.name` was '' and
          // `String(map.get)` printed the shim. The map members are hoisted here,
          // named and registered with the toString guard; the pairs they read
          // travel in a WeakMap keyed on the proxy, so a member read allocates
          // nothing. `Symbol.iterator` answers the SAME function as `entries`,
          // exactly as Map.prototype does.
          const layoutPairs = new WeakMap();
          const noPairs = new Map();
          function layoutSource (receiver) {
            return layoutPairs.get(receiver) || noPairs;
          }
          function get (code) {
            return layoutSource(this).get(code);
          }
          function has (code) {
            return layoutSource(this).has(code);
          }
          function keys () {
            return layoutSource(this).keys();
          }
          function values () {
            return layoutSource(this).values();
          }
          function entries () {
            return layoutSource(this).entries();
          }
          registerNative(null, 'get', get);
          registerNative(null, 'has', has);
          registerNative(null, 'keys', keys);
          registerNative(null, 'values', values);
          registerNative(null, 'entries', entries);
          // A symbol key has no printable name, so this only adds the function to
          // the native set: `String(map[Symbol.iterator])` then answers from
          // `.name`, which is `entries` - the name V8 prints for
          // `Map.prototype[Symbol.iterator]` too.
          registerNative(null, Symbol.iterator, entries);

          const origGetLayoutMap = kb.getLayoutMap;
          // BUG-07: this was `kb.getLayoutMap = function () {…}`, an own
          // ENUMERABLE property on the Keyboard instance, while the native method
          // lives on Keyboard.prototype and the instance owns nothing. Define it
          // on the prototype (non-enumerable) instead; Keyboard.prototype is
          // guarded because `window.Keyboard` is absent in some embedders.
          if (!defineProtoMethod(kb, 'getLayoutMap', function () {
            return origGetLayoutMap.call(this).then(function (realMap) {
              // Rebuild the map from the chosen layout while keeping the native
              // prototype: a plain Object would lose `instanceof` and the Map
              // methods, which is itself a fingerprint.
              const rows = KEYBOARD_LAYOUTS[layout] || KEYBOARD_LAYOUTS.QWERTY;
              const codes = ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP',
                'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL',
                'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM'];
              const flat = rows.join('');
              let realSet: Set<any> | null = null;
              try { realSet = new Set(realMap.values()); } catch (_) { /* ignore */ }
              const shadow = Object.create(Object.getPrototypeOf(realMap));
              const pairs = new Map();
              for (let i = 0; i < codes.length && i < flat.length; i++) {
                // The native map's own value wins when it already reports this
                // code, so real keyboards are only ever relabelled on top.
                pairs.set(codes[i], flat[i]);
              }
              if (realSet) {
                realMap.forEach(function (value, code) {
                  if (!pairs.has(code)) pairs.set(code, value);
                });
              }
              // BUG-13: the fallback used to be
              // `typeof v === 'function' ? v.bind(target) : v`, so any member not
              // hoisted above it (the `maplike` `forEach`, for one) got a FRESH
              // binding per read - `map.forEach !== map.forEach` where a native
              // KeyboardLayoutMap keeps one stable operation per name - with the
              // name `bound forEach`. Memoise the binding per name and register
              // it natively, exactly like the sibling proxies (the stats report,
              // the client-hint proxy, the media-query list) already do.
              const boundMembers = new Map();
              // BUG-13: `forEach` is the one maplike member the hoisted set above
              // does not name, and the generic fallback bound it to the SHADOW
              // object - which is not a real Map, so `map.forEach(cb)` threw
              // `Method Map.prototype.forEach called on an incompatible receiver`.
              // It runs on the real `pairs` Map, is built once per layout map,
              // and is registered like the five hoisted members, so its identity,
              // name, arity and source text are the native ones too. The IDL arity
              // is 1 - `thisArg` has a default, so it does not count.
              const forEach = function (callback) {
                const thisArg = arguments.length > 1 ? arguments[1] : undefined;
                pairs.forEach(callback, thisArg);
              };
              registerNative(null, 'forEach', forEach);
              const proxy = new Proxy(shadow, {
                get (target, prop) {
                  if (prop === 'get') return get;
                  if (prop === 'has') return has;
                  if (prop === 'size') return pairs.size;
                  if (prop === 'keys') return keys;
                  if (prop === 'values') return values;
                  if (prop === 'entries') return entries;
                  if (prop === 'forEach') return forEach;
                  if (prop === Symbol.iterator) return entries;
                  const v = Reflect.get(target, prop, target);
                  return stableBoundMember(target, prop, v, boundMembers);
                }
              });
              // The hoisted members resolve the pairs from here, keyed on the
              // proxy the page holds.
              layoutPairs.set(proxy, pairs);
              // Preserve the native prototype chain for instanceof checks.
              try { Object.setPrototypeOf(proxy, Object.getPrototypeOf(realMap)); } catch (_) { /* ignore */ }
              return proxy;
            });
          })) {
            log('[shapeshift][page][kbd] Keyboard.prototype is absent, layout left native');
          }
        }

        log('[shapeshift][page][kbd] Hooks installed, layout:', layout);
      } catch (e) {
        failSurface('kbd', e);
      }
    }

    // IMP-1 (round 2): VisualViewport protection is its own surface and must
    // be gated on `enableVisualViewportProtection`, not on keyboard protection.
    // Re-asserting the accessors on VisualViewport.prototype keeps the real
    // values (scroll-driven layout is unchanged) while printing a native
    // accessor shape so pages cannot detect the wrapper.
    if (config.enableVisualViewportProtection) {
      try {
        const viewport = window.visualViewport;
        const VisualViewportCtor = window.VisualViewport;
        if (viewport && VisualViewportCtor && VisualViewportCtor.prototype) {
          neutralizeAccessors(VisualViewportCtor, VISUAL_VIEWPORT_FIELDS);
        }
        log('[shapeshift][page][viewport] Hooks installed');
      } catch (e) {
        failSurface('viewport', e);
      }
    }

    // ========================================================================
    // WORKER + JS VISIBILITY-MEDIA FINGERPRINTING (P2 7.3)
    //
    // Two surfaces were still fully native:
    //  1. worker realms (Worker, SharedWorker and the AudioWorklet global
    //     scope) each start from the untouched host values, so a page could
    //     compare its spoofed persona against the original a worker reports;
    //  2. JS-visible media queries - matchMedia() and that same object read
    //     through CSS.supports() were answered by the style engine, so a single
    //     probe bypassed every JS hook.
    //
    // COVERAGE, PLAINLY: this closes only the JS path. `@media` rules inside a
    // <style> sheet, `@supports`, and any query a stylesheet applies are still
    // answered by the browser's real device state and CANNOT be patched from
    // JS - no content script can rewrite the style engine. So a page that
    // fingerprints by measuring computed styles (the `@media (prefers-…)` /
    // `@container` technique) still reads the host values. This block narrows
    // the window, it does not close it, and the earlier wording here claimed
    // otherwise.
    //
    // Both paths answer from the same seed as every other surface: one profile
    // per load, derived with hashString, never a streaming PRNG.
    // ========================================================================
    if (config.enableDetectionResistance) {
      try {
        // --- worker realms -------------------------------------------------
        const WORKER_GLOBALS = ['Worker', 'SharedWorker'];
        // P1 (world split): this used its own ':worker:cpu' / ':worker:mem'
        // streams, so a page that spawned a worker and compared the two realms
        // saw a different core count and memory class - the exact
        // contradiction the shim exists to remove. Repeat the values the page
        // hook already derived; reading navigator.hardwareConcurrency here
        // would re-fuzz an already-spoofed getter and diverge the other way.
        const navCfgForWorker = config.navigator || {};
        // BUG-04 (worker half): this used to copy the REAL navigator.languages
        // into the shim, so a worker realm answered the host locale while the
        // page answered the spoofed one - the exact one-round-trip oracle the
        // shim exists to remove, and it undid the navigator language hook for
        // every site that spawns a worker. Repeat the list the page hook
        // published (`ssNavLanguages`) and only fall back to the live accessors
        // when that hook is switched off.
        const workerLanguages = ssNavLanguages && ssNavLanguages.length
          ? ssNavLanguages.slice()
          : (Array.isArray(navigator.languages) && navigator.languages.length
            ? navigator.languages.slice()
            : [navigator.language || 'en-US']);
        // P2 (effective persona): the shim mirrors what THIS PAGE actually
        // spoofs, so a surface the page left native must reach the worker as
        // `undefined` and be skipped, not as the host value it already reports.
        // Two consequences the earlier unconditional copy got wrong:
        //  - with `enableUserAgentProtection` off (the default), the page's
        //    `navigator.userAgent` IS the real one, so copying it re-declared a
        //    native accessor in the worker realm with an identical value for no
        //    benefit - and put a JS closure where the engine had a native, which
        //    is the shape this round exists to remove;
        //  - with `navigator.shuffleLanguages` off (the default) the language
        //    list is the host's, so the same applies to `language`/`languages`.
        // BUG-08: this was `config.enableUserAgentProtection !== false`, and the
        // reachable config always carries this key as a BOOLEAN (the payload
        // completeness check above refuses a payload that omits any
        // CONFIG_BOOLEAN_KEYS entry), so on the shipped default the old
        // expression already answered `false`. The predicate is written as the
        // install gate's own (`=== true`) anyway: it is the gate the page's UA
        // block uses, it states the intent the comment above describes, and it
        // cannot drift from that gate if the completeness list ever changes. The
        // two spellings are equivalent on every payload that can reach here.
        const uaSurfaceOn = config.enableUserAgentProtection === true;
        // IMP-29: this used to be `shuffleLanguages !== false` alone, so with
        // `shuffleLanguages: true` + `enableUserAgentProtection: false` the
        // worker advertised `locale: persona.locale` while the page's own
        // `navigator.language` and `Intl` stayed native - a one-round-trip
        // oracle between two realms of the same document. The page's gate is
        // the three-condition `languageSpoofEnabled` above (UA protection on,
        // shuffleLanguages not off, and a coherent persona locale to publish),
        // and the worker now reads that same predicate instead of a second,
        // looser copy of it. `ssNavLanguages` is published under exactly the
        // same condition, so the list is present whenever this is true.
        const languageSurfaceOn = languageSpoofEnabled;
        // The zone surface is what the page's timezone block actually installs:
        // it needs the toggle AND a persona locale to pair the zone with.
        const zoneSurfaceOn = zoneSpoofEnabled;
        const workerPersona = {
          hardwareConcurrency: navCfgForWorker.fuzzHardwareConcurrency !== false && ssNavCores !== null
            ? ssNavCores
            : undefined,
          deviceMemory: navCfgForWorker.fuzzDeviceMemory !== false && ssNavMemory !== null
            ? ssNavMemory
            : undefined,
          platform: uaSurfaceOn ? navigator.platform : undefined,
          // B5: repeat the page persona's textual surfaces too. Without these a
          // worker realm answered with the host's real UA and languages, which a
          // page can read back in one round-trip.
          userAgent: uaSurfaceOn ? navigator.userAgent : undefined,
          appVersion: uaSurfaceOn ? navigator.appVersion : undefined,
          language: languageSurfaceOn ? workerLanguages[0] : undefined,
          languages: languageSurfaceOn ? workerLanguages : undefined,
          // GAP-70: the worker realm used to answer the host's real locale and
          // zone while the page answered the persona - a one-round-trip oracle
          // in two lines. The locale and zone come from the same persona record
          // the navigator accessors use, and the long zone label is the value the
          // Date hook derived, so the worker answers exactly what the page
          // advertises. PROP-01: that label is closure state
          // (`ssDateZoneLabel`), not a property of the page's window.
          // The locale and zone fields follow the SAME gates as the page's own
          // surfaces, and there is exactly one predicate for the locale:
          // `languageSpoofEnabled` (see the navigator block), which is the gate
          // the page's Date locale and Intl bundle also use. IMPROVEMENTS-H1: the
          // comment here used to claim `persona.locale` is null whenever
          // `navigator.shuffleLanguages` is off - it is not, it is assigned in
          // the timezone block regardless - and the page's Date half was gated on
          // that field alone, so the page formatted dates in the persona locale
          // beside a host `navigator.language` while a worker answered the host
          // locale for both. `undefined` leaves the realm's native member alone,
          // which is what the page also reports.
          locale: languageSurfaceOn ? (persona.locale || workerLanguages[0]) : undefined,
          timeZone: zoneSurfaceOn ? persona.zone : undefined,
          zoneLabel: zoneSurfaceOn && typeof ssDateZoneLabel === 'string' ? ssDateZoneLabel : '',
          // IMP-05: the per-offset labels, so the shim can answer the label that
          // matches the date it is asked about instead of the install instant.
          zoneLabels: zoneSurfaceOn && ssDateZoneLabels && typeof ssDateZoneLabels === 'object'
            ? ssDateZoneLabels
            : {},
          // IMP-06: the worker realm kept the host's client hints. WorkerNavigator
          // exposes `userAgentData`, so `postMessage(navigator.userAgentData)` from
          // a blob worker returned the real platform and brand list beside a
          // spoofed UA string in the same realm. Read from the navigator this page
          // already patched (this block runs after the navigator installer) and
          // repeat the three members a fingerprint reads.
          userAgentData: (function () {
            // P2 (effective persona): only when the page spoofs the client hints.
            // With the UA surface off, `navigator.userAgentData` is the host's
            // real object, so copying it would redeclare a native accessor with
            // the value it already returns.
            if (!uaSurfaceOn) return undefined;
            try {
              const uad = navigator.userAgentData;
              if (!uad) return null;
              const brands: Array<{ brand: string; version: string }> = [];
              const list = uad.brands || [];
              for (let i = 0; i < list.length; i++) {
                brands.push({ brand: String(list[i].brand), version: String(list[i].version) });
              }
              const workerHints = personaHighEntropyHints();
              return {
                brands: brands,
                mobile: !!uad.mobile,
                platform: String(uad.platform || ''),
                // IMPROVEMENTS-M2: the page overrides these two as well, so a
                // worker that copied only the real ones answered a different
                // platform beside the same brand list.
                platformVersion: ssUadPlatformVersion,
                fullVersionList: ssUadFullVersionList,
                // BUG-30 (worker realm): the page's own high-entropy answer and
                // the worker must describe the same machine.
                architecture: workerHints.architecture,
                bitness: workerHints.bitness,
                wow64: workerHints.wow64,
                uaFullVersion: ssUadFullVersion
              };
            } catch (_) { return null; }
          })()
        };
        // P4: the worker shim template now lives in content/worker_shim.js,
        // which defines globalThis.ssBuildWorkerShim. That file is injected
        // before page_world_injector.js (see manifest.json MAIN-world scripts)
        // and is independently testable by test.ts.
        //
        // GAP-46: that global is a named, non-native function on `window`, and
        // calling it returned the complete list of navigator fields this
        // extension fakes inside a worker - the extension's own inventory, in
        // every frame, for the whole life of the document. It is a one-shot
        // hand-off from worker_shim.js, so the text is built here and the
        // property is removed immediately: `Object.getOwnPropertyNames(window)`
        // returns to its native shape and the shim itself (classic below, module
        // via its own shim URL) keeps working because both are built from the
        // captured string.
        const WORKER_SHIM = typeof globalThis.ssBuildWorkerShim === 'function'
          ? globalThis.ssBuildWorkerShim(workerPersona)
          : '';
        try { delete (globalThis as any).ssBuildWorkerShim; } catch (_) { /* non-configurable: nothing else to do */ }
        // GAP-02: the module branch imports the shim as its own module so it is
        // evaluated before the page's module.
        // BUG-14: every `new Worker(...)`/`new SharedWorker(...)` allocated a
        // fresh bootstrap blob and object URL, and `URL.revokeObjectURL` did not
        // appear anywhere under content/ - the browser kept every one of them
        // alive until document unload, so a page that creates workers in a loop
        // grew MAIN-world memory without bound (the same class of leak this repo
        // already bounds for device ids and native codecs).
        //
        // A bootstrap URL is consumed ONCE, by the worker's own script fetch, and
        // a module worker's shim URL is consumed by that same fetch. Both are
        // revoked on a bounded timer that outlasts the worker's startup:
        // revocation stops FUTURE fetches of a URL, it does not abort one already
        // in flight, so the delay is exactly the safety margin for "the fetch has
        // started". The delay is named here rather than inlined so the margin is
        // reviewable. Each module worker gets its OWN shim URL - reusing one
        // memoized URL across workers is what would make revoking it a bug once a
        // second worker arrives after the timer fired.
        const BLOB_REVOKE_DELAY_MS = 2000;
        const pendingBlobUrls: string[] = [];
        let blobRevokeTimer: any = null;
        const scheduleBlobRevoke = function (url) {
          if (!url) return;
          pendingBlobUrls.push(url);
          // The timer is RE-ARMED per URL, so every URL gets the full grace
          // period measured from its own construction. A single batch timer
          // would revoke a worker created just before it fired after a few
          // milliseconds - the one ordering that could break a real page.
          try {
            if (blobRevokeTimer) clearTimeout(blobRevokeTimer);
            blobRevokeTimer = setTimeout(function () {
              blobRevokeTimer = null;
              const urls = pendingBlobUrls.splice(0, pendingBlobUrls.length);
              for (let i = 0; i < urls.length; i++) {
                try { URL.revokeObjectURL(urls[i]); } catch (_) { /* nothing left to revoke */ }
              }
            }, BLOB_REVOKE_DELAY_MS);
          } catch (_) {
            // A realm with no timer cannot bound the lifetime without risking the
            // worker's own fetch, so the URLs are left to the document.
            pendingBlobUrls.length = 0;
          }
        };
        const blobUrlFor = (url, isModule) => {
          // B5: a relative worker URL cannot be resolved against a `blob:` base
          // (`new URL('./w.js', 'blob:https://a.com/u')` throws), so embedding it
          // verbatim made importScripts fail and the worker never ran its script.
          // Resolve against the document first.
          let absolute = String(url);
          try { absolute = new URL(absolute, document.baseURI).href; } catch (_) { /* keep as-is */ }
          // GAP-02: the module branch imports the shim as its own module so it is
          // evaluated before the page's module. Built per module worker, because
          // a memoized URL could not be revoked while a later worker might still
          // import it.
          const shimModuleUrl = isModule
            ? URL.createObjectURL(new Blob([WORKER_SHIM], { type: 'text/javascript' }))
            : null;
          // IMP-02: a module worker cannot call importScripts, so the bootstrap
          // used to bail out and hand the page the REAL realm - which is exactly
          // the oracle this shim exists to close, and modern bundlers emit
          // `{ type: 'module' }` workers by default. Build the bootstrap as a
          // module instead: static `import` of the absolute worker URL, then the
          // shim body. content/worker_shim.js is a plain statement list, so it is
          // valid in module scope without changes.
          const prelude = isModule
            ? 'import ' + JSON.stringify(absolute) + ';'
            : 'importScripts(' + JSON.stringify(absolute) + ');';
          // GAP-02: `importScripts()` (and a static `import`) executes the WHOLE
          // page script before the next statement runs, so appending the shim
          // after the prelude meant the page's worker read the real
          // `navigator.userAgent` / `hardwareConcurrency` on its first line and
          // the shim only installed afterwards. A three-line worker defeated it.
          // The shim goes first: as a statement list ahead of `importScripts`,
          // and - because a module's imports are evaluated in source order - as
          // its own module imported before the page's URL.
          const bootstrap = isModule
            ? 'import ' + JSON.stringify(shimModuleUrl) + ';' + String.fromCharCode(10) + prelude
            : WORKER_SHIM + String.fromCharCode(10) + prelude;
          const bootstrapUrl = URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' }));
          // BUG-14: both URLs the worker will fetch are queued for revocation
          // once the constructor has handed them over.
          scheduleBlobRevoke(bootstrapUrl);
          scheduleBlobRevoke(shimModuleUrl);
          return bootstrapUrl;
        };
        for (let i = 0; i < WORKER_GLOBALS.length; i++) {
          const name = WORKER_GLOBALS[i];
          const Orig = window[name];
          if (typeof Orig !== 'function') continue;
          // GAP-46: with no shim text there is nothing to install. Leaving the
          // native constructor in place keeps the realm honest, where an empty
          // shim would silently drop the persona the surface advertises.
          if (!WORKER_SHIM) continue;
          // GAP-31: the wrapper is registered with the toString guard and the
          // native IDL arity below. It used to be an anonymous function
          // expression, so `Worker.name` was 'Wrapped', `Worker.length` was 2
          // where the IDL says 1, and `String(Worker)` printed this source -
          // comments included. `.name === 'Wrapped'` needs no product knowledge
          // at all, and the printed source named the shim and its purpose.
          //
          // `new Worker(url, options)`: `options` is `[optional]` in the IDL, so
          // it does not count towards `length`. Read it from `arguments`.
          const Wrapped = function (url) {
            const options = arguments[1];
            // IMP-02: module workers used to be passed through unshimmed because
            // the bootstrap called importScripts, which a module worker cannot
            // run. They now get a module bootstrap (`import "<url>"` + the shim)
            // and are constructed with the caller's own options plus
            // `type: 'module'`, so bundler-emitted workers keep the persona.
            const isModule = !!(options && options.type === 'module');
            const moduleOptions = Object.assign({}, options || {}, { type: 'module' });
            try {
              return new Orig(blobUrlFor(url, isModule), isModule ? moduleOptions : options);
            } catch (_) {
              // B5: a strict CSP (`worker-src 'self'` / `script-src 'self'`)
              // rejects a blob: worker, so this constructor used to throw a
              // SecurityError into page code on a call the native path accepted.
              // Degrade to the native URL instead of breaking the page.
              return new Orig(url, options);
            }
          };
          try {
            // IMPROVEMENTS-M1: this used to call
            // `Object.setPrototypeOf(Wrapped, Orig)` so the wrapper inherited the
            // native's statics. A WebIDL constructor's own [[Prototype]] is
            // `Function.prototype`, so the call replaced it with the native
            // constructor object and `Object.getPrototypeOf(Worker) ===
            // Function.prototype` - true in a clean Chromium, false here - became
            // a one-expression detector on a default-on surface. `Worker` and
            // `SharedWorker` declare no statics, so there is nothing to inherit:
            // the prototype is shared (instanceof, member lookup) and the statics
            // are simply absent, exactly as they are natively.
            Wrapped.prototype = Orig.prototype;
            sealWrapperPrototype(Wrapped, Orig.prototype);
            // GAP-60: sharing the native prototype is what keeps `instanceof`
            // and the member lookup honest; `constructor` on it has to name the
            // wrapper, exactly as it names the native on a clean realm.
            pointConstructorAt(Wrapped.prototype, Wrapped);
          } catch (_) { /* keep the plain wrapper */ }
          try {
            Object.defineProperty(window, name, {
              value: Wrapped, enumerable: false, configurable: true, writable: true
            });
          } catch (_) { /* leave the native constructor in place */ }
        }
        // P1 (worklet clock): this block used to redefine
        // AudioWorkletGlobalScope.prototype.currentTime as `this.__ssTime || 0`.
        // currentTime is the audio clock a processor schedules against, not a
        // fingerprint - pinning it to 0 froze every time-driven processor, and
        // the `__ssTime` own property was itself an oracle. An
        // AudioWorkletGlobalScope has no navigator, so there is no page persona
        // to repeat there either: the realm keeps its native clock.
        const AudioWorkletCtor = window.AudioWorkletNode;
        if (AudioWorkletCtor && navigator.audioWorklet) {
          log('[shapeshift][page][worker] AudioWorklet realm left on its native clock');
        }

        // --- CSS-level probes ---------------------------------------------
        // IMP-05: the four user-preference families were the only ones answered,
        // so the display-capability families were still fully native - and those
        // are the ones that disagree LOUDLY with a spoofed devicePixelRatio.
        // A page reading a Windows persona with a pixel ratio of 2 was told
        // `color-gamut: srgb` by the JS hook and `p3` by the hardware, or read a
        // `dynamic-range: standard` display on a machine the persona claims is a
        // wide-gamut Retina panel. The values below are derived from the SAME
        // `ssSpoofedPixelRatio` the page sees through window.devicePixelRatio, so
        // the two surfaces can no longer contradict each other.
        //
        // Queries are compared with whitespace removed, because the same probe
        // arrives in three shapes: `(color-gamut: p3)` from matchMedia,
        // `(color-gamut:p3)` from a minified sheet, and `color-gamut:p3` from
        // `CSS.supports('color-gamut', 'p3')` - which concatenates the two
        // arguments without a space. Before, only the spaced form matched and the
        // other two fell through to the native answer.
        const cssNormalize = (value) => String(value).toLowerCase().replace(CSS_SPACE_RE, '');
        // First numeric literal in a media-feature value: `1920px` -> 1920,
        // `2dppx` -> 2, `1.5` -> 1.5. null when there is none.
        const cssNumber = (value) => {
          const m = String(value).match(CSS_NUMBER_RE);
          return m ? parseFloat(m[0]) : null;
        };
        // `ssSpoofedPixelRatio` is null when the screen block did not run (screen
        // protection off); a real low-DPI display is then the honest answer.
        const narrowColorGamut = ssSpoofedPixelRatio !== null && ssSpoofedPixelRatio > 1;
        // ORACLE-05: the panel the page was told it has, or null when the screen
        // block did not run - in that case the native media queries are the
        // honest answer and panelAnswer() returns null rather than guessing.
        const panel = ssSpoofedScreen;
        const panelDpr = ssSpoofedPixelRatio !== null ? ssSpoofedPixelRatio : 1;
        const CSS_MEDIA_PROFILES: Array<[string, boolean]> = [
          ['prefers-color-scheme:dark', hashString(seed + ':css:scheme') % 2 === 0],
          // The inverse is answered explicitly: a page that reads both spellings
          // must never get `false` twice for the same family.
          ['prefers-color-scheme:light', hashString(seed + ':css:scheme') % 2 !== 0],
          ['prefers-reduced-motion:reduce', hashString(seed + ':css:motion') % 4 === 0],
          ['prefers-reduced-motion:no-preference', hashString(seed + ':css:motion') % 4 !== 0],
          ['prefers-contrast:more', hashString(seed + ':css:contrast') % 8 === 0],
          ['prefers-contrast:no-preference', hashString(seed + ':css:contrast') % 8 !== 0],
          ['prefers-reduced-transparency:reduce', hashString(seed + ':css:transparency') % 8 === 0],
          ['prefers-reduced-transparency:no-preference',
            hashString(seed + ':css:transparency') % 8 !== 0],
          ['prefers-reduced-data:reduce', hashString(seed + ':css:data') % 8 === 0],
          ['prefers-reduced-data:no-preference', hashString(seed + ':css:data') % 8 !== 0],
          // `srgb` is true on every display made this decade; `rec2020` is true on
          // none of them. Only `p3` tracks the panel, and it tracks the spoofed
          // ratio rather than the real one.
          ['color-gamut:srgb', true],
          ['color-gamut:p3', narrowColorGamut],
          ['color-gamut:rec2020', false],
          ['dynamic-range:standard', true],
          ['dynamic-range:high', narrowColorGamut],
          // Forced colours and inversion are accessibility settings a persona
          // cannot infer, and both are rare: answer the common state and let the
          // OS never contradict it, because these two are also readable from
          // computed styles.
          ['forced-colors:none', true],
          ['forced-colors:active', false],
          ['inverted-colors:none', true],
          ['inverted-colors:inverted', false]
        ];
        const cssAnswer = (query) => {
          const lower = cssNormalize(query);
          for (let i = 0; i < CSS_MEDIA_PROFILES.length; i++) {
            const key = CSS_MEDIA_PROFILES[i][0];
            let at = lower.indexOf(key);
            // Boundary check: `dynamic-range` must not match inside
            // `video-dynamic-range`, a different feature with its own value.
            while (at !== -1) {
              const prev = at === 0 ? '' : lower.charAt(at - 1);
              if (!/[a-z0-9-]/.test(prev)) return CSS_MEDIA_PROFILES[i][1];
              at = lower.indexOf(key, at + 1);
            }
          }
          return null;
        };
        // ORACLE-05: the PANEL families. `device-width`, `device-height`,
        // `device-aspect-ratio`, `resolution` and the -webkit- pixel-ratio
        // aliases were answered entirely natively, so the loudest contradiction
        // a spoofed screen can produce was one matchMedia call away: JS reports
        // a 2560x1440 panel at ratio 2 while the style engine reports the real
        // 1512x982 at 2. These features are NUMERIC, so they cannot live in the
        // boolean table above - the comparison is computed against the spoofed
        // panel instead, from the same `ssSpoofedScreen`/`ssSpoofedPixelRatio`
        // the page reads through `screen` and `window.devicePixelRatio`.
        //
        // `CSS.supports()` is deliberately NOT extended: it reports whether a
        // feature/value is SUPPORTED, not whether it currently matches, so
        // answering it with the panel state would be a new inconsistency rather
        // than a fix.
        const PANEL_FEATURES = [
          '-webkit-min-device-pixel-ratio', '-webkit-max-device-pixel-ratio',
          '-webkit-device-pixel-ratio',
          'min-device-aspect-ratio', 'max-device-aspect-ratio', 'device-aspect-ratio',
          'min-device-width', 'max-device-width', 'device-width',
          'min-device-height', 'max-device-height', 'device-height',
          'min-resolution', 'max-resolution', 'resolution'
        ];
        const panelCompare = (feature, actual, probe) => {
          // `min-*` reads "at least this much", `max-*` "at most", and an
          // unprefixed feature is an exact match. The epsilon keeps a float
          // ratio (`(resolution: 2dppx)` against 2) from failing on 2.0000001.
          const eps = 0.001;
          if (CSS_MIN_FEATURE_RE.test(feature)) return actual >= probe - eps;
          if (CSS_MAX_FEATURE_RE.test(feature)) return actual <= probe + eps;
          return Math.abs(actual - probe) <= eps;
        };
        const panelValue = (feature, value) => {
          if (!panel) return null;
          if (feature.indexOf('device-pixel-ratio') !== -1) {
            const ratio = cssNumber(value);
            return ratio === null ? null : panelCompare(feature, panelDpr, ratio);
          }
          if (feature.indexOf('aspect-ratio') !== -1) {
            const parts = String(value).split('/');
            const probe = parts.length === 2
              ? parseFloat(parts[0]) / parseFloat(parts[1])
              : parseFloat(value);
            if (!isFinite(probe)) return null;
            return panelCompare(feature, panel.width / panel.height, probe);
          }
          if (feature.indexOf('resolution') !== -1) {
            const num = cssNumber(value);
            if (num === null) return null;
            // Absolute units: 1dppx == 96dpi, and dpcm is per centimetre.
            let dppx = num;
            if (CSS_DPCM_RE.test(value)) dppx = num * 2.54 / 96;
            else if (CSS_DPI_RE.test(value)) dppx = num / 96;
            return panelCompare(feature, panelDpr, dppx);
          }
          const num = cssNumber(value);
          if (num === null) return null;
          return panelCompare(feature, feature.indexOf('height') !== -1 ? panel.height : panel.width, num);
        };
        // BUG-23: resolve ONE parenthesized feature condition, not a substring
        // of the whole query. The evaluator below handles comma-OR, `and` and
        // `not`; anything this table does not model returns null so the whole
        // query goes to the native engine.
        const cssFeatureAnswer = (condition) => {
          const normalized = cssNormalize(condition);
          if (!normalized) return null;
          const profile = cssAnswer(normalized);
          if (profile !== null) return profile;
          if (!panel) return null;
          for (let i = 0; i < PANEL_FEATURES.length; i++) {
            const feature = PANEL_FEATURES[i];
            if (normalized.indexOf(feature + ':') === 0) {
              return panelValue(feature, normalized.slice(feature.length + 1));
            }
          }
          return null;
        };

        if (window.CSS && typeof CSS.supports === 'function') {
          const origSupports = CSS.supports;
          // GAP-48: `CSS.supports(property, value)` is one IDL call that accepts
          // EITHER `(conditionText)` or `(property, value)`, so a native
          // `CSS.supports` reports `length === 1`; the two-parameter wrapper
          // reported 2. Declare the first and read the second from `arguments`.
          CSS.supports = function (a) {
            const b = arguments[1];
            const probe = b === undefined ? a : (String(a) + ':' + String(b));
            const answer = cssAnswer(probe);
            if (answer !== null) return answer;
            return origSupports.apply(this, arguments);
          };
        }
        const priorMatchMedia = window.matchMedia;
        window.matchMedia = function matchMedia (query) {
          const result = priorMatchMedia.call(this, query);
          const answer = evaluateMediaQuery(query, cssFeatureAnswer);
          if (answer === null) return result;
          return makeSpoofedMediaQueryList(result, () => answer);
        };
        log('[shapeshift][page][css] Worker + CSS hooks installed');
      } catch (e) {
        failSurface('css', e);
      }
    }

    // ========================================================================
    // SERVICE WORKER BLOCK (IMP-81) - opt-in.
    //
    // A service worker is the one realm no content script can reach: a page
    // that moves its fingerprint reads into a `register()`ed worker reads the
    // host values there (GAP-71), and no MAIN-world patch can follow it. The
    // gap cannot be closed by shaping that realm, only by refusing to let the
    // protected origin create one - which is what this block does, and only
    // when the user turned the switch on (`blockServiceWorkers`, off by
    // default).
    //
    // WHAT A PAGE OBSERVES, AND WHY IT IS THIS SHAPE:
    //  - the patch is `ServiceWorkerContainer.prototype.register`, never an own
    //    property of `navigator.serviceWorker`: a real container owns nothing,
    //    and an own member would be listed by `getOwnPropertyNames`;
    //  - the replacement copies the descriptor flags it replaces (native
    //    prototype members are ENUMERABLE), keeps the IDL arity (`register` is
    //    `length === 1`) and answers `[native code]` through the registry tail;
    //  - a blocked call returns a REJECTED PROMISE carrying a `SecurityError`
    //    `DOMException`, which is exactly what Chromium hands a page when the
    //    document's permissions policy denies service workers. It does not
    //    throw synchronously and it does not return a promise that never
    //    settles, so an offline-capable site fails the way it already knows how
    //    to handle instead of hanging on `register()` or on
    //    `navigator.serviceWorker.ready`;
    //  - `getRegistration` / `getRegistrations` / `ready` / `controller` are
    //    untouched: only creating a registration is refused, so a worker this
    //    origin registered before the switch went on keeps working.
    //
    // REVERSIBLE: the whole block is gated on the opt-in key, so with the
    // switch off (the default) not one descriptor is touched.
    // ========================================================================
    if (config.blockServiceWorkers === true) {
      try {
        const container = navigator.serviceWorker;
        // An insecure context has no `serviceWorker` at all, and there is then
        // nothing to refuse: `register` is already unreachable.
        if (container && typeof container.register === 'function') {
          // One formal parameter, because the IDL declares
          // `register(scriptURL, optional options)` and `length` counts only the
          // required one - a wrapper that declared both would report 2.
          const refuseRegister = function (_scriptURL) {
            return Promise.reject(serviceWorkerPolicyError());
          };
          if (defineProtoMethod(container, 'register', refuseRegister)) {
            // The toString guard's registry, so `String(register)` answers the
            // native source like every other shim in this file.
            registerNative(container, 'register');
            log('[shapeshift][page][serviceWorker] Service worker registration blocked');
          } else {
            log('[shapeshift][page][serviceWorker] ServiceWorkerContainer.prototype.register is not patchable');
          }
        } else {
          log('[shapeshift][page][serviceWorker] No service worker container in this realm');
        }
      } catch (e) {
        failSurface('serviceWorker', e);
      }
    }

    // ========================================================================
    // MEDIA HOOKS (MAIN world) - deterministic per input (P1 2.2 / 2.3).
    // ========================================================================
    if (config.enableMediaProtection) {
      try {
        const roll = (label, input) =>
          hashString(seed + ':' + label + ':' + String(input)) / 4294967296;

        // ORACLE-18 (codec coherence): canPlayType() and
        // MediaSource.isTypeSupported() rolled INDEPENDENT hashes
        // (':canplay:' vs ':mstype:'), so `canPlayType(m) === 'probably'` and
        // `isTypeSupported(m) === true` could disagree for the same string - a
        // combination no real Chrome produces, and a one-call oracle. A real
        // engine reports 'probably' exactly when MSE accepts the type, so one
        // record per codec family now feeds both APIs: they can only contradict
        // each other if the native answers did.
        // IP-35: the family list is the shared one when the module is present,
        // so this copy and content/hooks_media.js cannot drift. The literal is
        // the fallback.
        const CODEC_FAMILIES =
          (ssSharedTables && ssSharedTables.codecFamilies) || ['av01', 'vp9', 'opus'];
        const codecRecords = new Map();
        // BUG-29: one canonical, call-order-independent decision per codec
        // record. The old nativeCanPlay map was only populated by canPlayType,
        // so isTypeSupported's answer depended on which API ran first.
        function codecRecordFor (type) {
          const text = String(type);
          let family: string | null = null;
          for (let i = 0; i < CODEC_FAMILIES.length; i++) {
            if (text.indexOf(CODEC_FAMILIES[i]) !== -1) { family = CODEC_FAMILIES[i]; break; }
          }
          if (family === null) return null;
          let record = codecRecords.get(family);
          if (!record) {
            const h = hashString(seed + ':codec:' + family);
            record = { family: family, claimsSupport: h % 5 === 0 };
            codecRecords.set(family, record);
          }
          return record;
        }

        if (HTMLMediaElement.prototype.canPlayType) {
          const origCanPlayType = HTMLMediaElement.prototype.canPlayType;
          HTMLMediaElement.prototype.canPlayType = function canPlayType (type) {
            // P2 4.4: the ISOLATED canPlayType hook incremented mediaCodecReads,
            // but the page only ever calls this MAIN-world copy, so the counter
            // stayed at zero for a real read. Report it over the SS_STAT bridge.
            bumpStat('mediaCodecReads');
            // BUG-28: forward verbatim, so an omitted required argument throws
            // the native TypeError instead of converting explicit undefined.
            const result = origCanPlayType.apply(this, arguments);
            const record = codecRecordFor(type);
            // BUG-29: a claimed family is reported as playable whether the
            // native element answered '' or 'maybe'; an existing 'probably' is
            // never downgraded. This is the same rule MediaSource and
            // MediaRecorder use, so the three APIs cannot contradict each other
            // or depend on call order.
            if (record && record.claimsSupport && (result === '' || result === 'maybe')) {
              return 'probably';
            }
            return result;
          };
        }

        if (window.MediaSource && MediaSource.isTypeSupported) {
          const origIsTypeSupported = MediaSource.isTypeSupported;
          MediaSource.isTypeSupported = function isTypeSupported (type) {
            bumpStat('mediaCodecReads');
            const result = origIsTypeSupported.apply(this, arguments);
            const record = codecRecordFor(type);
            // BUG-29: same canonical rule as canPlayType/MediaRecorder, with no
            // dependence on whether canPlayType was called before.
            if (result === false && record && record.claimsSupport) return true;
            return result;
          };
        }

        if (navigator.mediaCapabilities && navigator.mediaCapabilities.decodingInfo) {
          const origDecodingInfo = navigator.mediaCapabilities.decodingInfo;
          // BUG-07: assigned on the instance before, so
          // `Object.getOwnPropertyNames(navigator.mediaCapabilities)` held
          // 'decodingInfo' where a real Chrome reports none. decodingInfo lives
          // on MediaCapabilities.prototype; define it there, non-enumerable.
          //
          // GAP-48: `decodingInfo(MediaDecodingConfiguration)` takes one required
          // argument, so a real Chrome reports `length === 1`; the shim declared
          // none and read `arguments[0]`, reporting 0.
          //
          // BUG-31: JSON.stringify(configuration) rejected a valid config with
          // a circular reference, a BigInt or a throwing getter, and the
          // object-identity WeakMap made mutation flip worlds. The key is now a
          // safe read of ONLY the known dictionary fields (never the extras),
          // cached by its string value and identical in both worlds.
          const safeKeyString = function (value) {
            try { return value === undefined ? null : String(value); } catch (_) { return null; }
          };
          const safeKeyNumber = function (value) {
            try {
              if (value === undefined || value === null) return null;
              const n = Number(value);
              return isFinite(n) ? n : null;
            } catch (_) { return null; }
          };
          const safeField = function (object, key) {
            if (!object || typeof object !== 'object') return undefined;
            try { return object[key]; } catch (_) { return undefined; }
          };
          const decodingKeyFor = function (configuration) {
            try {
              if (!configuration || typeof configuration !== 'object') {
                return JSON.stringify({
                  type: safeKeyString(configuration), video: null, audio: null
                });
              }
              const videoRaw = safeField(configuration, 'video');
              const audioRaw = safeField(configuration, 'audio');
              const video = videoRaw && typeof videoRaw === 'object'
                ? {
                  contentType: safeKeyString(safeField(videoRaw, 'contentType')),
                  width: safeKeyNumber(safeField(videoRaw, 'width')),
                  height: safeKeyNumber(safeField(videoRaw, 'height')),
                  bitrate: safeKeyNumber(safeField(videoRaw, 'bitrate')),
                  framerate: safeKeyNumber(safeField(videoRaw, 'framerate'))
                }
                : null;
              const audio = audioRaw && typeof audioRaw === 'object'
                ? {
                  contentType: safeKeyString(safeField(audioRaw, 'contentType')),
                  channels: safeKeyNumber(safeField(audioRaw, 'channels')),
                  bitrate: safeKeyNumber(safeField(audioRaw, 'bitrate')),
                  samplerate: safeKeyNumber(safeField(audioRaw, 'samplerate'))
                }
                : null;
              return JSON.stringify({
                type: safeKeyString(safeField(configuration, 'type')),
                video: video,
                audio: audio
              });
            } catch (_) {
              return 'decoding-info:fallback';
            }
          };
          const powerRollCache = new Map();
          const powerRollFor = (configuration) => {
            const key = decodingKeyFor(configuration);
            const held = powerRollCache.get(key);
            if (held !== undefined) return held;
            const out = roll('power', key);
            if (powerRollCache.size >= 256) powerRollCache.clear();
            powerRollCache.set(key, out);
            return out;
          };
          if (!defineProtoMethod(navigator.mediaCapabilities, 'decodingInfo', function (configuration) {
            // BUG-28: forward the argument list verbatim so the native
            // required-argument TypeError is preserved.
            return origDecodingInfo.apply(this, arguments).then((info) => {
              if (info.powerEfficient !== undefined &&
                  powerRollFor(configuration) < 0.1) {
                // P0: never mutate the object the UA returned - it may be a
                // cached/shared instance, so writing into it leaked the change
                // to later callers. Copy first, then flip.
                return Object.assign({}, info, { powerEfficient: !info.powerEfficient });
              }
              return info;
            });
          })) {
            log('[shapeshift][page][media] MediaCapabilities.prototype is absent');
          }
        }

        // Swap a private copy, keyed on (seed, kind), instead of mutating the
        // native result in place.
        function stableSwap (caps, label) {
          if (!caps || !caps.codecs || caps.codecs.length < 2) return caps;
          const codecs = caps.codecs.slice();
          const r = roll(label, '');
          const i = Math.floor(r * codecs.length);
          const j = (i + 1 + Math.floor(r * 997) % (codecs.length - 1)) % codecs.length;
          const tmp = codecs[i];
          codecs[i] = codecs[j];
          codecs[j] = tmp;
          const copy = Object.assign({}, caps);
          copy.codecs = codecs;
          return copy;
        }

        if (window.RTCRtpSender && RTCRtpSender.getCapabilities) {
          const orig = RTCRtpSender.getCapabilities;
          RTCRtpSender.getCapabilities = function getCapabilities (_kind) {
            // BUG-28: a required argument that was omitted must throw natively.
            return stableSwap(orig.apply(this, arguments), 'rtp-sender');
          };
        }
        if (window.RTCRtpReceiver && RTCRtpReceiver.getCapabilities) {
          const orig = RTCRtpReceiver.getCapabilities;
          RTCRtpReceiver.getCapabilities = function getCapabilities (_kind) {
            return stableSwap(orig.apply(this, arguments), 'rtp-receiver');
          };
        }

        // P2: MediaRecorder.isTypeSupported was never owned by MAIN, so the
        // page could read the real recorder codec list. Upgrade-only, exactly
        // like MediaSource.isTypeSupported: never claim a working codec is
        // missing, or recording breaks. ORACLE-18: it now reads the same
        // per-codec record (`':codec:<family>'`) instead of an independent
        // `':rectype:'` roll, so the three isTypeSupported-style answers a page
        // can compare describe one machine.
        if (window.MediaRecorder && window.MediaRecorder.isTypeSupported) {
          const origRecorderSupported = window.MediaRecorder.isTypeSupported;
          window.MediaRecorder.isTypeSupported = function isTypeSupported (type) {
            bumpStat('mediaCodecReads');
            const result = origRecorderSupported.apply(this, arguments);
            const record = codecRecordFor(type);
            // BUG-29: third API, same canonical record and rule as
            // canPlayType/MediaSource.isTypeSupported.
            if (result === false && record && record.claimsSupport) return true;
            return result;
          };
        }

        // P2 4.4: the EME probe was hooked only in the ISOLATED world, where the
        // page cannot see it - the real navigator.requestMediaKeySystemAccess
        // stayed readable and drmReads never moved for a page-initiated call.
        // Behaviour is deliberately unchanged (rewriting DRM breaks playback);
        // this only makes the read observable and counted.
        if (navigator.requestMediaKeySystemAccess) {
          const origRequestMediaKeySystemAccess = navigator.requestMediaKeySystemAccess;
          const emeTarget = navProto || navigator;
          Object.defineProperty(emeTarget, 'requestMediaKeySystemAccess', {
            value: function (_keySystem, _supportedConfigurations) {
              bumpStat('drmReads');
              // BUG-28: both parameters are required; forward verbatim.
              return origRequestMediaKeySystemAccess.apply(this, arguments);
            },
            writable: true,
            enumerable: nativeEnumerable(emeTarget, 'requestMediaKeySystemAccess'),
            configurable: true
          });
        }

        log('[shapeshift][page][media] Hooks installed');
      } catch (e) {
        failSurface('media', e);
      }
    }

    // ========================================================================
    // GEOLOCATION HOOKS (MAIN world)
    // ========================================================================
    if (config.enableGeolocationProtection && navigator.geolocation) {
      try {
        // P0 1.1: this block used to be a no-op - both branches called straight
        // through to the native method, so the "Geolocation fuzzing" toggle
        // advertised a protection the page could never observe. Offset the
        // reported fix deterministically per origin instead.
        const geoNoise = (config.geolocation && typeof config.geolocation.noiseLevel === 'number')
          ? config.geolocation.noiseLevel
          : 0.001;
        const origGetCurrentPosition = navigator.geolocation.getCurrentPosition;
        const origWatchPosition = navigator.geolocation.watchPosition;

        // One stable offset per (seed, coordinate) pair: two reads of the same
        // real fix must not disagree, or the shim is trivially detectable.
        function shift (lat, lon) {
          const dLat = ((hashString(seed + ':geo:lat:' + lat) / 4294967296) - 0.5) * geoNoise;
          const dLon = ((hashString(seed + ':geo:lon:' + lon) / 4294967296) - 0.5) * geoNoise;
          return { latitude: lat + dLat, longitude: lon + dLon };
        }

        // Shadow the native getters on a copy that keeps the original prototype,
        // so `coords instanceof GeolocationCoordinates` still holds.
        //
        // ORACLE-20: the copy inherited the native `toJSON`, which serializes
        // through the INTERNAL slots of the object it is called on - and the
        // copy has none - so it threw "Illegal invocation". Worse, on any
        // engine where it does not throw it would serialize the REAL
        // coordinates, because toJSON reads the slots rather than the shadowed
        // getters. A page only has to `JSON.stringify(position)` once. Both
        // copies therefore answer a toJSON that reports exactly the values the
        // getters report.
        //
        // SHAPE-04: those values used to be installed as own (non-enumerable)
        // accessors on the copy - eight own names on coords, three on a
        // position, where Chrome reports `[]` for both because
        // GeolocationCoordinates/GeolocationPosition keep every field (and
        // toJSON) on their prototypes. Recording the values in a WeakMap and
        // answering from the patched prototype keeps the native own-property
        // lists empty while preserving `instanceof` and the JSON shape.
        const coordsShadows = new WeakMap();
        const positionShadows = new WeakMap();
        // A page only needs one `JSON.stringify(position)`, so the prototype
        // method has to answer through the same shadow map.
        function installShadowedToJson (proto, shadows) {
          if (!proto) return;
          const nativeToJson = proto.toJSON;
          if (typeof nativeToJson !== 'function') return;
          try {
            // GAP-05: `enumerable` is copied from the native descriptor
            // instead of forced to false - a native `toJSON` is enumerable, and
            // flipping that flag was a cheap "this realm is patched" signal.
            const nativeDesc = Object.getOwnPropertyDescriptor(proto, 'toJSON');
            Object.defineProperty(proto, 'toJSON', {
              value: function toJSON () {
                const shadowed = shadows.get(this);
                if (shadowed && typeof shadowed.toJSON === 'function') return shadowed.toJSON();
                return nativeToJson.call(this);
              },
              writable: true,
              enumerable: nativeDesc ? nativeDesc.enumerable : false,
              configurable: true
            });
          } catch (_) { /* a frozen prototype keeps the inherited method */ }
        }
        const coordsInstalled = installShadowedGetters(window.GeolocationCoordinates &&
          window.GeolocationCoordinates.prototype, COORDS_FIELDS, coordsShadows);
        const positionInstalled = installShadowedGetters(window.GeolocationPosition &&
          window.GeolocationPosition.prototype, POSITION_FIELDS, positionShadows);
        installShadowedToJson(window.GeolocationCoordinates &&
          window.GeolocationCoordinates.prototype, coordsShadows);
        installShadowedToJson(window.GeolocationPosition &&
          window.GeolocationPosition.prototype, positionShadows);

        function fuzzPosition (position) {
          if (!position || !position.coords) return position;
          const real = position.coords;
          const shifted = shift(real.latitude, real.longitude);
          const coords = Object.create(Object.getPrototypeOf(real));
          const coordsShadow = {
            latitude: shifted.latitude,
            longitude: shifted.longitude,
            accuracy: real.accuracy,
            altitude: real.altitude,
            altitudeAccuracy: real.altitudeAccuracy,
            heading: real.heading,
            speed: real.speed,
            // The native dictionary order, so the JSON keys match a real fix.
            toJSON: () => ({
              accuracy: real.accuracy,
              altitude: real.altitude,
              altitudeAccuracy: real.altitudeAccuracy,
              heading: real.heading,
              latitude: shifted.latitude,
              longitude: shifted.longitude,
              speed: real.speed
            })
          };
          coordsShadows.set(coords, coordsShadow);
          applyOwnFallback(coords, coordsShadow, coordsInstalled, COORDS_FIELDS);
          const copy = Object.create(Object.getPrototypeOf(position));
          const positionShadow = {
            coords: coords,
            timestamp: position.timestamp,
            toJSON: () => ({ coords: coords.toJSON(), timestamp: position.timestamp })
          };
          positionShadows.set(copy, positionShadow);
          applyOwnFallback(copy, positionShadow, positionInstalled, POSITION_FIELDS);
          return copy;
        }

        // BUG-07: both entry points used to be assigned on the INSTANCE
        // (`navigator.geolocation.getCurrentPosition = …`), which creates own
        // ENUMERABLE properties, so `Object.getOwnPropertyNames(
        // navigator.geolocation)` returned two names where a clean Chrome
        // returns none. Route them through defineProtoMethod so they land on
        // Geolocation.prototype, non-enumerable, exactly where the native
        // methods live. The prototype is guarded explicitly: without a real
        // Geolocation.prototype there is nothing safe to patch, and leaving the
        // native method in place beats leaking an own property.
        //
        // BUG-15: the IDL declares `getCurrentPosition(success, optional error,
        // optional options)`, so the native `length` is 1. A wrapper with three
        // named parameters reports 3 - an arity tell, and a disagreement with
        // the method it claims to be. Read the optional arguments from
        // `arguments` and declare only the required one.
        const geoProto = window.Geolocation && window.Geolocation.prototype;
        if (geoProto) {
          defineProtoMethod(navigator.geolocation, 'getCurrentPosition', function (success) {
            const error = arguments[1];
            const options = arguments[2];
            // P2 (4.4): geolocationReads was declared in stats_tracker.js and
            // summed by service-worker.js, but no hook ever incremented it, so
            // the counter was permanently 0. Report the read from the MAIN world
            // over the same SS_STAT channel the other MAIN hooks use.
            bumpStat('geolocationReads');
            if (typeof success !== 'function') {
              return origGetCurrentPosition.call(this, success, error, options);
            }
            return origGetCurrentPosition.call(this, function (position) {
              return success(fuzzPosition(position));
            }, error, options);
          });

          if (typeof origWatchPosition === 'function') {
            // watchPosition has the same IDL shape (and the same native
            // `length` 1), so it follows the same declaration rule.
            defineProtoMethod(navigator.geolocation, 'watchPosition', function (success) {
              const error = arguments[1];
              const options = arguments[2];
              bumpStat('geolocationReads');
              if (typeof success !== 'function') {
                return origWatchPosition.call(this, success, error, options);
              }
              return origWatchPosition.call(this, function (position) {
                return success(fuzzPosition(position));
              }, error, options);
            });
          }
        } else {
          log('[shapeshift][page][geo] Geolocation.prototype is absent, surface left native');
        }

        log('[shapeshift][page][geo] Hooks installed, noise:', geoNoise);
      } catch (e) {
        failSurface('geo', e);
      }
    }

    // ========================================================================
    // DETECTION RESISTANCE (MAIN world) - only the surfaces the page can read.
    // ========================================================================
    if (config.enableDetectionResistance) {
      try {
        // P2 (chrome shape): `navigator.webdriver` and the `chrome.*` shadowing
        // that used to live here were REMOVED, because both made the extension
        // easier to detect rather than harder, and neither protected a value:
        //
        //  - `webdriver` is already false in a browser that is not driven by an
        //    automation framework, so the replacement changed no value while
        //    creating an own accessor whose getter is a JS closure. A bot check
        //    reads the descriptor, not the boolean.
        //  - `chrome.app`, `chrome.loadTimes` and `chrome.csi` are an object and
        //    two functions in a stock desktop Chrome. Rewriting them to
        //    `undefined` produced a `window.chrome` shape no real browser has -
        //    the single oldest extension/bot tell there is - and made
        //    `chrome.csi()` throw inside any page (or anti-bot script) that
        //    called it. `chrome.runtime.id` and `chrome.extension.getURL` were
        //    shadowed for the same reason, on top of `chrome.runtime` being
        //    present at all, which no shadow can hide while the extension is
        //    installed.
        //
        // The honest signal is the worker/permissions/storage consistency below,
        // which changes real values instead of the shape of a native object.

        // IMPROVEMENTS-M5: the `performance.getEntriesByType` wrapper that stood
        // here was a pure pass-through - it returned
        // `origGetEntriesByType.call(this, type)` unchanged, counted nothing and
        // consulted no toggle beyond the enclosing block - so it protected no
        // value while adding a replaced function identity that has to stay masked
        // forever. The ISOLATED twin was deleted for exactly this reason (IMP-87);
        // this copy is deleted for the same one.
        // IMPROVEMENTS-M5: the `Atomics.wait` wrapper below is the second
        // pass-through of the same shape (its timing jitter was removed in B4
        // because `ssTimingUtils` does not exist in MAIN), so it goes too.

        if (navigator.permissions && navigator.permissions.query) {
          const origQuery = navigator.permissions.query;
          defineProtoMethod(navigator.permissions, 'query', function (params) {
            return origQuery.call(this, params).then((status) => {
              if (params && params.name === 'notifications') {
                // P1: reading `Notification.permission` in an unguarded branch
                // threw ReferenceError wherever `Notification` is not defined
                // (workers, some embedded contexts), which rejected the whole
                // permissions.query() promise with no handler attached. Fall
                // back to the native status when the API is absent.
                const notifPermission = (typeof Notification !== 'undefined' && Notification)
                  ? Notification.permission
                  : status.state;
                // IMP-18: the bound fallback is cached per name, so
                // `status.addEventListener === status.addEventListener` holds
                // again (a native PermissionStatus inherits one stable member
                // per name) and the member prints as the native it stands in
                // for instead of 'bound …'.
                const statusBoundMembers = new Map();
                return new Proxy(status, {
                  get (t, prop) {
                    // Round 6 (G): Notification.permission speaks
                    // `default|denied|granted`, PermissionStatus.state speaks
                    // `granted|denied|prompt`. Passing 'default' through handed
                    // the page a value no Chrome returns on a first visit and
                    // broke every `=== 'prompt'` branch.
                    if (prop === 'state') {
                      return notifPermission === 'default' ? 'prompt' : notifPermission;
                    }
                    const v = Reflect.get(t, prop, t);
                    return stableBoundMember(t, prop, v, statusBoundMembers);
                  }
                });
              }
              return status;
            });
          });
        }
        // P0: storage.estimate and queryUsageAndQuota were ISOLATED-only, so
        // the page could still read the restricted incognito quota. Normalize
        // them here, keyed on (seed, input) so two reads agree.
        //
        // ORACLE-19: the two surfaces normalized from DIFFERENT derivations -
        // estimate() rounded the quota up to 10-11 GB and added up to 100 MB of
        // usage (`:quota:usage:`), while queryUsageAndQuota() floored it at
        // exactly 1 GB and added up to 1 MB from a different key
        // (`:quota:used:`). A page that read both got two different storage
        // sizes and two different usage figures for one origin - a pair no real
        // browser produces, and the magnitude gap alone named the extension.
        // One helper and one key per field now answer both surfaces, so the two
        // are always the same numbers.
        const QUOTA_GB = 1024 * 1024 * 1024;
        const QUOTA_USAGE_SPREAD = 100 * 1024 * 1024;
        function normalizeQuota (granted) {
          const real = (typeof granted === 'number' && isFinite(granted) && granted > 0) ? granted : 0;
          // Never shave a quota the browser already granted generously: an
          // inflated number is plausible, a shrunken one breaks storage-heavy
          // apps. Both surfaces pass the same real value, so both answer the
          // same figure.
          if (real >= 10 * QUOTA_GB) return real;
          return Math.max(real, 10 * QUOTA_GB + (hashString(seed + ':quota:granted') % QUOTA_GB));
        }
        function normalizeUsage (used, quota) {
          const real = (typeof used === 'number' && isFinite(used) && used >= 0) ? used : 0;
          let candidate = real + (hashString(seed + ':quota:usage') % QUOTA_USAGE_SPREAD);
          // BUG-35: adding up to 100 MiB could push usage past a quota the
          // browser left unmodified (>=10 GiB), so `usage > quota` was
          // observable. Cap inside the granted headroom.
          if (typeof quota === 'number' && isFinite(quota) && quota >= 0 && candidate > quota) {
            candidate = quota;
          }
          return candidate;
        }

        if (navigator.storage && navigator.storage.estimate) {
          const origEstimate = navigator.storage.estimate;
          defineProtoMethod(navigator.storage, 'estimate', function () {
            return origEstimate.call(this).then(function (estimate) {
              const out = Object.assign({}, estimate);
              const quota = normalizeQuota(out.quota);
              out.quota = quota;
              if (out.usage !== undefined) {
                const usage = normalizeUsage(out.usage, quota);
                out.usage = usage;
                // BUG-35: usageDetails entries were passed through untouched,
                // so summing them recovered the real usage and contradicted
                // the perturbed total. Scale each numeric byte field by the
                // same ratio and distribute rounding so the sum matches.
                if (out.usageDetails && typeof out.usageDetails === 'object' &&
                    !Array.isArray(out.usageDetails)) {
                  const details = out.usageDetails;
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
                  if (keys.length > 0) {
                    const ratio = realTotal > 0 ? usage / realTotal : 0;
                    const scaled: Record<string, any> = Object.assign({}, details);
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
                    out.usageDetails = scaled;
                  }
                }
              }
              return out;
            });
          });
        }

        if (navigator.webkitTemporaryStorage &&
            navigator.webkitTemporaryStorage.queryUsageAndQuota) {
          const origQuota = navigator.webkitTemporaryStorage.queryUsageAndQuota;
          // BUG-07: same own-enumerable-property leak as the sites above. The
          // native method is on DeprecatedStorageQuota.prototype, so the shim
          // goes there - non-enumerable - and never on
          // navigator.webkitTemporaryStorage itself.
          // IMPROVEMENTS-M4: the wrapper declared `success`, so
          // `queryUsageAndQuota.length` was 1 where the IDL is
          // `queryUsageAndQuota(optional successCallback, optional errorCallback)`
          // - both optional, i.e. length 0. The second argument was already read
          // off `arguments`, so only the declared arity was wrong; no parameter is
          // declared now, exactly like `setLocalDescription` above.
          if (!defineProtoMethod(navigator.webkitTemporaryStorage, 'queryUsageAndQuota', function () {
            const success = arguments[0];
            const error = arguments[1];
            if (typeof success !== 'function') return origQuota.apply(this, arguments);
            return origQuota.call(this, function (used, granted) {
              // ORACLE-19: the same two helpers as estimate(), so the pair a
              // page compares is identical instead of merely similar.
              const quota = normalizeQuota(granted);
              return success(normalizeUsage(used, quota), quota);
            }, error);
          })) {
            log('[shapeshift][page][detection] DeprecatedStorageQuota.prototype is absent');
          }
        }

        // GAP-05: `document.hidden` / `visibilityState` used to be re-defined
        // here with the REAL values - a getter that called the native getter -
        // and only the descriptor flags changed: `enumerable: false` where the
        // native accessor is enumerable. Nothing was protected, and
        // `Object.keys(Document.prototype)` losing exactly those two names names
        // the extension in one expression. The values are untouched by design
        // (rewriting them breaks every visibility-driven app), so the honest
        // answer is not to redefine them at all.
        // IMPROVEMENTS-M5: the `Atomics.wait` pass-through that stood here is
        // deleted with the `getEntriesByType` one above - it forwarded every
        // argument unchanged, so the only thing it added was a patched identity.
        // The arity note that justified its parameter list (IMP-14: `length` 3,
        // not 4) goes with it.

        log('[shapeshift][page][detection] Hooks installed');
      } catch (e) {
        failSurface('detection', e);
      }
    }

    // ========================================================================
    // P2: PATCH DETECTION - Function.prototype.toString.
    //
    // Every hook above replaced a native method with a JS closure. The default
    // toString() prints that closure's source, so one call to
    // `navigator.mediaDevices.enumerateDevices.toString()` reveals both the
    // shim and its logic. Real native methods print
    // `function X() { [native code] }`. Answer that string for the functions
    // actually replaced here, and only those, so unrelated page functions and
    // the page's own wrappers are untouched.
    // ========================================================================
    try {
      // The registry state (`nativeFns` / `nativeLabels`) and the two helpers are
      // declared once near the top of this install, because the proxy surfaces
      // that install earlier claim their hoisted members through them (PROP-06).
      // What remains here is the policy: which member of which object answers a
      // native source string.
      registerNative(window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype, 'getImageData');
      registerNative(window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype, 'measureText');
      registerNative(window.HTMLCanvasElement && HTMLCanvasElement.prototype, 'toDataURL');
      registerNative(window.HTMLCanvasElement && HTMLCanvasElement.prototype, 'toBlob');
      registerNative(window.AudioBuffer && AudioBuffer.prototype, 'getChannelData');
      // ORACLE-06: the two buffer copy paths are patched shims too, so their
      // toString must answer the native source string like every other hook.
      registerNative(window.AudioBuffer && AudioBuffer.prototype, 'copyFromChannel');
      registerNative(window.AudioBuffer && AudioBuffer.prototype, 'copyToChannel');
      registerNative(window.HTMLMediaElement && HTMLMediaElement.prototype, 'canPlayType');
      registerNative(window.MediaSource, 'isTypeSupported');
      registerNative(window.MediaRecorder, 'isTypeSupported');
      registerNative(window.AnalyserNode && window.AnalyserNode.prototype, 'getFloatFrequencyData');
      registerNative(window.AnalyserNode && window.AnalyserNode.prototype, 'getByteFrequencyData');
      registerNative(window.AnalyserNode && window.AnalyserNode.prototype, 'getFloatTimeDomainData');
      registerNative(window.AnalyserNode && window.AnalyserNode.prototype, 'getByteTimeDomainData');
      registerNative(window.OffscreenCanvasRenderingContext2D &&
        window.OffscreenCanvasRenderingContext2D.prototype, 'getImageData');
      registerNative(window.OffscreenCanvas && window.OffscreenCanvas.prototype, 'getContext');
      // GAP-29: the export path is a patched native like every other shim, so
      // its toString must answer the native source instead of the hook body.
      registerNative(window.OffscreenCanvas && window.OffscreenCanvas.prototype, 'convertToBlob');
      registerNative(window, 'createImageBitmap');
      // GAP-31: the two worker constructors are replaced further up. They were
      // never registered, so `String(Worker)` printed the hook source (comments
      // included) and `.name` stayed 'Wrapped'. Registration restores the native
      // name and source text; the arity was restored in the wrapper itself.
      registerNativeConstructor(window, 'Worker');
      registerNativeConstructor(window, 'SharedWorker');
      registerNative(navigator.mediaDevices, 'enumerateDevices');
      // ORACLE-21: the live-track settings shim is a patched native too.
      registerNative(window.MediaStreamTrack && window.MediaStreamTrack.prototype, 'getSettings');
      // BUG-25: capabilities and the label accessor are patched on the same
      // prototype, so they answer native source/names like getSettings.
      registerNative(window.MediaStreamTrack && window.MediaStreamTrack.prototype, 'getCapabilities');
      registerAccessors(window.MediaStreamTrack && window.MediaStreamTrack.prototype, ['label']);
      registerNative(window.MediaDeviceInfo && window.MediaDeviceInfo.prototype, 'toJSON');
      registerNative(navigator.storage, 'estimate');
      registerNative(navigator.permissions, 'query');
      registerNative(window, 'matchMedia');
      registerNative(window.RTCPeerConnection && window.RTCPeerConnection.prototype, 'setLocalDescription');
      // GAP-32: `getStats` and the `onicecandidate` accessor pair were the three
      // WebRTC shims left out of this registry. Both were created inside an
      // object-literal descriptor, so named evaluation named them after the
      // descriptor key (`getStats.name` was 'value', the accessors were 'get' and
      // 'set') and their `toString()` printed the hook body - including the
      // sentence about the ISOLATED counter. registerNative names the method and
      // registerAccessors reads the LIVE descriptor, so it picks up the patched
      // get/set pair and answers `get onicecandidate` / `set onicecandidate`.
      registerNative(window.RTCPeerConnection && window.RTCPeerConnection.prototype, 'getStats');
      registerAccessors(window.RTCPeerConnection && window.RTCPeerConnection.prototype,
        ['onicecandidate']);
      // PROP-02: GAP-68 moved the two ICE-masking shims onto EventTarget.prototype
      // and never registered them here, so
      // `String(EventTarget.prototype.addEventListener)` printed the hook body -
      // the patch, its policy and the `blockIPLeak` gate - on every page with
      // WebRTC protection on. They are registered only while the shim is
      // installed: on a realm where the WebRTC block never ran these two members
      // are the real natives and must stay untouched.
      if (ssEventTargetShims) {
        registerNative(ssEventTargetShims, 'addEventListener');
        registerNative(ssEventTargetShims, 'removeEventListener');
      }
      registerNative(window.WebGLRenderingContext && WebGLRenderingContext.prototype, 'getParameter');
      registerNative(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, 'getParameter');
      registerNative(window.WebGLRenderingContext && WebGLRenderingContext.prototype, 'readPixels');
      registerNative(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, 'readPixels');
      registerNative(window.WebGLRenderingContext && WebGLRenderingContext.prototype, 'getShaderPrecisionFormat');
      // ORACLE-12: the three shadowing getters live on the native precision
      // prototype, so their toString must answer the accessor shape.
      registerAccessors(window.WebGLShaderPrecisionFormat &&
        window.WebGLShaderPrecisionFormat.prototype, ['rangeMin', 'rangeMax', 'precision']);
      registerNative(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, 'getShaderPrecisionFormat');
      registerNative(window.WebGLRenderingContext && WebGLRenderingContext.prototype, 'getSupportedExtensions');
      registerNative(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, 'getSupportedExtensions');
      registerNative(window.WebGLRenderingContext && WebGLRenderingContext.prototype, 'getExtension');
      registerNative(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, 'getExtension');

      // Accessor shims installed on Navigator.prototype by the blocks above.
      // Every name here is a data property on a real Chrome navigator whose
      // value this extension replaces, so a page probing any of them must see
      // the native-looking accessor source.
      // IMPROVEMENTS-M6: `'webdriver'` was listed here although the MAIN world
      // has not patched it since P2 (see the note at the top of the detection
      // block). The registry is documented as "exactly the members that are
      // ours", and an entry that is not ours makes that invariant false for the
      // shape and toString passes that read it.
      registerAccessors(navProto, [
        'hardwareConcurrency', 'deviceMemory', 'plugins', 'mimeTypes',
        'maxTouchPoints', 'userAgent', 'appVersion', 'platform',
        'userAgentData',
        // BUG-04: the shared language persona is an accessor pair on
        // Navigator.prototype too, so both getters must answer the native
        // `get language() { [native code] }` shape.
        'language', 'languages'
      ]);
      registerAccessors(Object.getPrototypeOf(window.screen) || window.screen, [
        'width', 'height', 'availWidth', 'availHeight', 'colorDepth', 'pixelDepth',
        // P2 5.3 (toString prefix): availLeft/availTop are patched by the screen
        // block above through the same defineGetter helper, so they are accessor
        // shims too. Leaving them out made
        // `Object.getOwnPropertyDescriptor(Screen.prototype, 'availLeft').get`
        // print the hook closure instead of `get availLeft() { [native code] }`,
        // which is a one-line oracle for exactly the two fields the extension
        // pins to 0.
        'availLeft', 'availTop'
      ]);
      // devicePixelRatio is an own accessor of the WINDOW object natively (real
      // Chrome keeps it on the global, not on Screen.prototype), so it is
      // registered on the same object the screen block patched.
      registerAccessors(window, ['devicePixelRatio']);
      // The screen.orientation block re-defines `type` and `angle` on
      // ScreenOrientation.prototype, so those replacements are accessor shims
      // too and must answer the native `get type() { [native code] }` shape.
      registerAccessors(window.ScreenOrientation && window.ScreenOrientation.prototype,
        SCREEN_ORIENTATION_FIELDS);
      // BUG-07: the masked `candidate` getter now lives on
      // RTCPeerConnectionIceEvent.prototype instead of being an own data
      // property of each dispatched event, so it is an accessor shim like the
      // rest and has to answer `get candidate() { [native code] }`.
      registerAccessors(window.RTCPeerConnectionIceEvent &&
        window.RTCPeerConnectionIceEvent.prototype, ['candidate']);
      // P2 5.3 (toString prefix, second pass): the blocks above also replace
      // accessors OUTSIDE Navigator/Screen - the WebGPU adapter info getter,
      // every VisualViewport metric, the performance.memory and connection
      // getters, and document.hidden/visibilityState. Each of those printed the
      // hook closure when a page read `.get.toString()` off the descriptor, so
      // they are registered on the same object the block patched.
      registerAccessors(window.GPUAdapter && window.GPUAdapter.prototype, ['info']);
      // IMP-17: the four masked readings are answered by accessors installed on
      // GPUAdapterInfo.prototype, so they are patched functions too and must
      // print the native getter text like the `info` accessor above.
      registerAccessors(
        (window as any).GPUAdapterInfo && (window as any).GPUAdapterInfo.prototype,
        (window as any).GPUAdapterInfo && (window as any).GPUAdapterInfo.prototype
          ? Object.getOwnPropertyNames((window as any).GPUAdapterInfo.prototype) : []);
      // SHAPE-04: the accessors SHAPE-04 moved from the copies onto the real
      // prototypes are patched functions too, so their descriptors must answer
      // the native getter text as well.
      registerAccessors(window.MediaDeviceInfo && window.MediaDeviceInfo.prototype,
        MEDIA_DEVICE_FIELDS);
      registerAccessors(window.GeolocationCoordinates &&
        window.GeolocationCoordinates.prototype, COORDS_FIELDS);
      registerAccessors(window.GeolocationPosition &&
        window.GeolocationPosition.prototype, POSITION_FIELDS);
      registerAccessors(performance.memory && Object.getPrototypeOf(performance.memory),
        ['jsHeapSizeLimit', 'totalJSHeapSize', 'usedJSHeapSize']);
      // IMPROVEMENTS-M5: `registerNative(globalThis.Atomics, 'wait')` stood here
      // for the pass-through deleted above; with the wrapper gone the intrinsic
      // keeps its own identity and needs no mask.
      registerNative(window.GeolocationCoordinates && window.GeolocationCoordinates.prototype, 'toJSON');
      registerNative(window.GeolocationPosition && window.GeolocationPosition.prototype, 'toJSON');
      registerAccessors(window.VisualViewport && window.VisualViewport.prototype,
        VISUAL_VIEWPORT_FIELDS);
      registerAccessors(
        Object.getPrototypeOf(performance) || performance, ['memory']);
      // BUG-37: the getters live on NetworkInformation.prototype, NOT as own
      // properties of the instance. registerAccessors only reads own
      // descriptors, so passing the instance registered nothing and left
      // unregistered arrow getters (empty name, shim source) on the prototype.
      registerAccessors(
        (function () {
          const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
          return conn ? Object.getPrototypeOf(conn) : null;
        })(),
        // ORACLE-15: `rtt` is patched too, so its descriptor must answer the
        // native getter text like its two siblings. The array below is the same
        // one the ISOLATED mirror registers.
        ['effectiveType', 'downlink', 'rtt']);
      // The same second pass for plain methods: these are closures too, so a
      // `.toString()` on them revealed the shim even though the values were
      // plausible.
      registerNative(navProto, 'requestMediaKeySystemAccess');
      registerNative(navigator, 'getBattery');
      registerNative(navigator, 'getGamepads');
      // P2 5.3 (toString prefix, third pass): three more page-visible methods
      // were patched above but never registered. `pc.addIceCandidate` and both
      // geolocation entry points are redefined as own functions, so
      // `.toString()` on any of them printed the hook closure - the same oracle
      // the earlier passes closed for their siblings.
      registerNative(window.RTCPeerConnection && window.RTCPeerConnection.prototype, 'addIceCandidate');
      registerNative(window.Geolocation && window.Geolocation.prototype, 'getCurrentPosition');
      registerNative(window.Geolocation && window.Geolocation.prototype, 'watchPosition');
      registerNative(window.MediaCapabilities && window.MediaCapabilities.prototype, 'decodingInfo');
      // P2 5.3 (toString prefix, fourth pass): two more patched methods were
      // still printing their hook source. `navigator.gpu.requestAdapter` is the
      // WebGPU entry point the block above replaces, and `document.fonts.check`
      // is replaced on the FontFaceSet instance itself. Both are reachable from
      // a stable object at guard time, so both are registered here.
      registerNative(navigator.gpu, 'requestAdapter');
      registerNative(document.fonts, 'check');
      registerNative(window.Keyboard && window.Keyboard.prototype, 'getLayoutMap');
      registerNative(window.DeprecatedStorageQuota && window.DeprecatedStorageQuota.prototype,
        'queryUsageAndQuota');
      registerNative(window.Performance && window.Performance.prototype,
        'measureUserAgentSpecificMemory');
      // IMP-03: SpeechSynthesis.getVoices is a closure on the prototype too.
      registerNative(window.SpeechSynthesis && window.SpeechSynthesis.prototype, 'getVoices');
      registerNative(window.RTCRtpSender, 'getCapabilities');
      registerNative(window.RTCRtpReceiver, 'getCapabilities');
      // IMPROVEMENTS-M5: `registerNative(performance, 'getEntriesByType')` went
      // with the pass-through it masked.
      // GAP-74: the Date wrappers are page-visible methods, so their toString
      // must answer the native form like every other hook.
      registerNative(Date.prototype, 'toString');
      registerNative(Date.prototype, 'toTimeString');
      registerNative(Date.prototype, 'toLocaleString');
      registerNative(Date.prototype, 'toLocaleDateString');
      registerNative(Date.prototype, 'toLocaleTimeString');
      // IMPROVEMENTS-L8: `Intl.DateTimeFormat` used to be registered here AND in
      // the INTL_LOCALE_CONSTRUCTORS loop below, which pushed the same name into
      // the registry twice. Harmless (the second entry is skipped) but it made
      // the list look like it needed a special case it does not.
      registerNative(typeof CSS !== 'undefined' ? CSS : null, 'supports');
      // P2 5.3 (toString prefix, fifth pass): three more page-visible hooks
      // still printed their closure source. The RTCPeerConnection CONSTRUCTOR
      // (not just its prototype methods), the FontFaceSet iterator that the
      // font block redefines under Symbol.iterator, and the timezone
      // `resolvedOptions` accessor that is now patched on the prototype.
      // registerNative already supports symbol keys because `obj[key]` works
      // for them too.
      registerNativeConstructor(window, 'RTCPeerConnection');
      registerNative(document.fonts && Object.getPrototypeOf(document.fonts), Symbol.iterator);
      registerNative(Intl.DateTimeFormat && Intl.DateTimeFormat.prototype, 'resolvedOptions');
      // IMP-04: the locale reported by DateTimeFormat and NumberFormat must
      // agree with navigator.language, so both resolvedOptions shims register.
      registerNative(Intl.NumberFormat && Intl.NumberFormat.prototype, 'resolvedOptions');
      // IMP-12: the locale-sensitive built-ins the intl block redirects.
      registerNative(Number.prototype, 'toLocaleString');
      registerNative(typeof BigInt !== 'undefined' ? BigInt.prototype : null, 'toLocaleString');
      registerNative(String.prototype, 'localeCompare');
      registerNative(String.prototype, 'toLocaleUpperCase');
      registerNative(String.prototype, 'toLocaleLowerCase');
      // GAP-62: the plugin shim was the one patched surface whose members were
      // never registered, so `String(navigator.plugins.item)` printed the hook
      // body - both the fact of the patch and its logic - and `refresh`,
      // `values`, `keys`, `forEach` and every Plugin entry accessor did too.
      // Register them all from the live objects (the proxy answers the same
      // function for every read, so one registration covers the surface).
      if (navigator.plugins && navigator.mimeTypes) {
        const pluginArrayKeys = ['item', 'namedItem', 'refresh', 'values', 'keys', 'forEach'];
        for (let i = 0; i < pluginArrayKeys.length; i++) {
          registerNative(navigator.plugins, pluginArrayKeys[i]);
          if (pluginArrayKeys[i] !== 'refresh') {
            registerNative(navigator.mimeTypes, pluginArrayKeys[i]);
          }
        }
        // Symbol keys have no printable name, but `obj[key]` works for them, so
        // the iterators register the same way.
        registerNative(navigator.plugins, Symbol.iterator);
        registerNative(navigator.mimeTypes, Symbol.iterator);
        // One Plugin entry covers the five: `makePluginEntries` builds them from
        // one table, so every entry shares these three functions.
        const firstPlugin = navigator.plugins[0];
        if (firstPlugin) {
          registerNative(firstPlugin, 'item');
          registerNative(firstPlugin, 'namedItem');
          registerNative(firstPlugin, 'values');
          registerNative(firstPlugin, Symbol.iterator);
        }
      }
      // ORACLE-03: the remaining six locale-reporting constructors are patched
      // from the same table that drove the patch, so a constructor added there
      // can never be forgotten here (an unregistered wrapper is the cleanest
      // tell of all: `.toString()` prints the hook source).
      for (let i = 0; i < INTL_LOCALE_CONSTRUCTORS.length; i++) {
        const name = INTL_LOCALE_CONSTRUCTORS[i];
        // SHAPE-09: the constructors themselves are wrapped now, so they must
        // answer the native source text too - an unregistered wrapper is the
        // cleanest tell of all.
        registerNativeConstructor(Intl, name);
        if (name === 'DateTimeFormat' || name === 'NumberFormat') continue;
        registerNative(Intl[name] && Intl[name].prototype, 'resolvedOptions');
      }

      // P2 (native shape): re-shape every member the registry above named, now
      // that the registration list is complete and BEFORE the guard exists - so
      // the replacements this pass creates are labelled for the guard in the
      // same block that labels everything else. A `function` expression carries a
      // non-configurable own `prototype`, so the shape cannot be edited in place:
      // the installed function has to be replaced by one created from
      // method/accessor shorthand, which no native shape check can separate from
      // the real thing.
      reshapeRegisteredMembers();

      const origFnToString = Function.prototype.toString;
      // P2 (native shape): the guard is created from method shorthand, not from a
      // `function` expression. `Function.prototype.toString` is the most-probed
      // function on the web, and a function expression gives it an own
      // `prototype` that no native has - so the tell sat on the one object a
      // detector reaches without touching any spoofed surface:
      //   Object.getOwnPropertyNames(Function.prototype.toString)  // ['length','name','prototype']
      //   'prototype' in Function.prototype.toString               // true
      // Both are false / ['length','name'] for every native method here.
      const nativeToString = {
        toString() {
          if (typeof this === 'function' && nativeFns.has(this)) {
            const label = nativeLabels.get(this);
            if (label) {
              const parts = label.split(' ');
              // R3-04: V8 prints a native setter with NO parameter list -
              // `function set devicePixelRatio() { [native code] }` - so the
              // `(v)` this branch used to emit was itself a universal tell: one
              // expression over any registered accessor pair separated every
              // patched setter from the real ones. The comment here used to
              // claim the opposite.
              // GAP-57: V8 prints an accessor WITH the `function ` keyword -
              // `function get userAgent() { [native code] }` - and this branch
              // emitted `get userAgent() { [native code] }`. The missing keyword
              // was itself a universal tell: one loop over
              // `getOwnPropertyDescriptor(Navigator.prototype, k).get.toString()`
              // separated every patched accessor from the real ones.
              if (parts[0] === 'set' && parts.length === 2) {
                return 'function set ' + parts[1] + '() { [native code] }';
              }
              if (parts[0] === 'get' && parts.length === 2) {
                return 'function get ' + parts[1] + '() { [native code] }';
              }
              // Round 6 (C): registerNative stores a plain property name, which is
              // a method, not an accessor - treating it as one printed
              // `get undefined() { [native code] }`.
              return 'function ' + label + '() { [native code] }';
            }
            const name = this.name ? this.name : '';
            return 'function ' + name + '() { [native code] }';
          }
          return origFnToString.call(this);
        }
      }.toString;
      // SHAPE-01: the guard's own function was the one registered shim with no
      // label, so the fallback branch printed its declaration name and
      // `String(Function.prototype.toString)` answered
      // `function nativeToString() { [native code] }` where Chromium answers
      // `function toString() { [native code] }` - one expression, no object and
      // no call, detected the extension on every page and frame. Label it like
      // every other patched native so the guard proves itself too.
      nativeLabels.set(nativeToString, 'toString');
      Object.defineProperty(nativeToString, 'name', { value: 'toString', configurable: true });
      nativeFns.add(nativeToString);
      try {
        // Must be non-enumerable: a plain assignment would create an own
        // enumerable property on Function.prototype itself.
        Object.defineProperty(Function.prototype, 'toString', {
          value: nativeToString, enumerable: false, configurable: true, writable: true
        });
      } catch (_) { /* ignore */ }

      log('[shapeshift][page][stealth] toString guard installed');
    } catch (e) {
      failSurface('stealth', e);
    }

    log('[shapeshift][page] All hooks installed successfully');
    // BUG-14: the worker builder must not outlive installation even when the
    // detection/worker block below never ran (or left it for the success path).
    releaseWorkerShimBuilder();
    // Readiness signal for consumers (e2e tests) that must not sample a
    // protected surface until every MAIN-world hook is installed.
    //
    // C5: this used to be defined unconditionally, which made `'__ssHooksReady'
    // in window` - and the `ss:hooks-ready` event name - a permanent, page-readable
    // extension tell on every site, in every profile. Both now exist only when
    // `config.debug` is on, i.e. when the user explicitly enabled diagnostics and
    // accepted the rest of the debug surface too. The e2e fixture turns debug on
    // through extension storage, which a page cannot do.
    if (config.debug) {
      try {
        Object.defineProperty(window, '__ssHooksReady', {
          value: true, writable: false, enumerable: false, configurable: true
        });
        window.dispatchEvent(new CustomEvent('ss:hooks-ready'));
      } catch (_) { /* ignore */ }
    }
    } catch (installError) {
      // IMP-06: the latches used to be CLEARED here, on the theory that a
      // half-installed realm is worse than none and a re-posted handshake (the
      // opaque-frame retry) should get a second chance. It does not: the ~20
      // surfaces that already ran are still installed, and `mainWorldPatches`
      // is consulted at only three of the patch sites - so the retry wrapped
      // canvas, audio, WebGL, Date and Intl a SECOND time, on top of "originals"
      // that were already ours. Noise and jitter then applied twice, and the
      // page read values no single install produces.
      //
      // Once a surface has run the latch is PERMANENT for this realm: every
      // later SS_INIT_PAGE_HOOKS is refused at the guard above. That is the
      // honest failure direction - the surfaces that installed keep working, the
      // ones that did not stay native, and nothing is double-wrapped - and it is
      // the only one that cannot be turned into a second, inconsistent install by
      // a message the page itself can post. Snapshot/restore was the alternative;
      // it would have to enumerate and re-define ~20 prototypes correctly while
      // the engine is in an unknown state, which is strictly more risk than a
      // latch that stays shut. A PREAMBLE failure installed nothing at all, so
      // that one still clears both latches and lets the retry in (SHAPE-10).
      if (!surfacesStarted) {
        ssInitialized = false;
        realmInstalled = false;
      }
      // BUG-14: an install error is an error exit; no page-visible builder stays.
      releaseWorkerShimBuilder();
      if (config && config.debug) {
        console.error('[shapeshift][page] Hook installation failed:', installError);
      }
    }
    };
  }); // NOTE: deliberately NOT `{ once: true }`. The ISOLATED bootstrap posts
      // SS_INIT_PAGE_HOOKS after this listener is registered, so a once-listener
      // would consume that first message and every MAIN-world hook would stay
      // uninstalled. Re-init is prevented by the ssInitialized latch instead.
})();
