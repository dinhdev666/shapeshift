// Fingerprint sampler utilities for debugging/testing.
(function () {
  // IP-37: the fallback used to be `s => s.length`, so in any realm that evaluated
  // this file before core/hash.js (or without it) every per-surface digest was the
  // character count of its sample and the composite digest was a list of lengths -
  // two surfaces with the same-length sample hashed identically, and the digest
  // changed with a value it was supposed to fingerprint. The fallback is now the
  // real FNV-1a fold, byte-identical to core/hash.js `hashString`, so a report
  // produced without the module is comparable with one produced with it.
  const hash = globalThis.ssHashString || function (s) {
    let h = 0x811C9DC5;
    const text = String(s);
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
      h >>>= 0;
    }
    return h >>> 0;
  };
  // GAP-11: `debug` used to be snapshotted here, at parse time - and when this
  // file evaluates, `globalThis.ssConfig` is still the DEFAULTS object; the
  // merged stored config is assigned later, inside the async ssLoadConfig() that
  // bootstrap.js awaits. So `debug` was always false and the sample log below
  // could never print, even with debug enabled in Options. Read the live config
  // at the call site instead.
  function debugEnabled () {
    return !!(globalThis.ssConfig && globalThis.ssConfig.debug);
  }
  function dlog (label: unknown, detail?: unknown) {
    if (!debugEnabled()) return;
    try {
      if (detail === undefined) console.log(label);
      else console.log(label, detail);
    } catch (_) { /* a console that refuses must not break the sample */ }
  }

  function safe (fn, fallback) {
    try {
      return fn();
    } catch (_) {
      return fallback;
    }
  }

  function toHex (num) {
    return (num >>> 0).toString(16);
  }

  function sampleCanvas () {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "noctx";
    ctx.fillStyle = "#f60";
    ctx.fillRect(0, 0, 32, 32);
    ctx.fillStyle = "#069";
    ctx.fillRect(2, 2, 29, 29);
    ctx.fillStyle = "#fff";
    ctx.fillText("ss", 4, 16);
    return canvas.toDataURL();
  }

  function sampleAudio () {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return "no-audio";
    const ctx = new AC();
    const buffer = ctx.createBuffer(1, 16, 44100);
    const channel = buffer.getChannelData(0);
    const sample = Array.from(channel.slice(0, 5));
    if (typeof ctx.close === "function") ctx.close();
    return sample;
  }

  function sampleNavigator () {
    const nav: any = window.navigator || {};
    return {
      hardwareConcurrency: nav.hardwareConcurrency,
      deviceMemory: nav.deviceMemory,
      languages: Array.isArray(nav.languages) ? nav.languages.slice() : nav.languages,
      platform: nav.platform,
      userAgent: nav.userAgent,
      maxTouchPoints: nav.maxTouchPoints
    };
  }

  // P0 1.3: the old path injected <script src="chrome-extension://..."> into
  // the page DOM so a MAIN-world helper could sample WebGL. That was observable
  // by any page script (MutationObserver, resource timing entries, message
  // listeners) and it ran on every load. MAIN world now owns the WebGL hooks,
  // and manifest.json exposes no web_accessible_resources, so the injection is
  // gone: a dangling chrome.runtime.getURL() would only produce a failed
  // request plus a 1s timeout. Sample from the ISOLATED copy instead.
  function sampleWebGL () {
    const canvas = document.createElement("canvas");
    const gl = safe(
      () => canvas.getContext("webgl") || canvas.getContext("experimental-webgl"),
      null
    );
    if (!gl) return "no-webgl";
    const dbg = safe(() => gl.getExtension("WEBGL_debug_renderer_info"), null);
    return {
      vendor: safe(() => gl.getParameter(gl.VENDOR), null),
      renderer: safe(() => gl.getParameter(gl.RENDERER), null),
      unmaskedVendor: dbg ? safe(() => gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL), null) : null,
      unmaskedRenderer: dbg ? safe(() => gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL), null) : null
    };
  }

  function sampleScreen () {
    const s: any = window.screen || {};
    return {
      width: s.width, height: s.height, availWidth: s.availWidth, availHeight: s.availHeight,
      // P-7: availLeft/availTop are patched in both worlds now; sampling them is
      // what would show a regression instead of leaving the claim unverified.
      availLeft: s.availLeft, availTop: s.availTop,
      colorDepth: s.colorDepth, pixelDepth: s.pixelDepth
    };
  }

  function sampleTimezone () {
    const ro: any = (typeof Intl !== 'undefined' && Intl.DateTimeFormat)
      ? Intl.DateTimeFormat().resolvedOptions() : {};
    return { timeZone: ro.timeZone, locale: ro.locale };
  }

  function sampleFonts () {
    const fonts = (document && document.fonts) ? document.fonts : null;
    if (!fonts) return "no-fonts";
    // FEAT-01: FontFaceSet.check() is only half the surface. A font the page
    // cannot use is also visible through the width a 2D context measures for it,
    // so the page-check asks both worlds for the same deterministic
    // check/measureText pair. The MAIN sampler mirrors this shape/key order.
    const measureArial = safe(function () {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.font = '16px Arial';
      const metrics = ctx.measureText('ShapeShift');
      const width = metrics ? metrics.width : null;
      return typeof width === 'number' ? width : null;
    }, null);
    return {
      size: (typeof fonts.size === 'number') ? fonts.size : null,
      checkArial: safe(() => fonts.check('16px Arial'), null),
      measureArial: measureArial
    };
  }

  function sampleWebRTC () {
    return {
      hasRTCPeerConnection: typeof RTCPeerConnection !== 'undefined' || typeof webkitRTCPeerConnection !== 'undefined',
      hasGetUserMedia: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
    };
  }

  function sampleSensors () {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    return {
      onLine: navigator.onLine,
      effectiveType: conn ? conn.effectiveType : null,
      deviceMemory: navigator.deviceMemory,
      hardwareConcurrency: navigator.hardwareConcurrency
    };
  }

  function sampleTouch () {
    return {
      maxTouchPoints: navigator.maxTouchPoints,
      ontouchstart: typeof ontouchstart !== 'undefined'
    };
  }

  function sampleUserAgent () {
    return {
      userAgent: navigator.userAgent,
      appVersion: navigator.appVersion,
      platform: navigator.platform,
      languages: Array.isArray(navigator.languages) ? navigator.languages.slice() : navigator.languages
    };
  }

  function sampleMedia () {
    return {
      hasMediaSource: typeof MediaSource !== 'undefined',
      mp4: (typeof MediaSource !== 'undefined') ? safe(() => MediaSource.isTypeSupported('video/mp4'), null) : null,
      webm: (typeof MediaSource !== 'undefined') ? safe(() => MediaSource.isTypeSupported('video/webm'), null) : null
    };
  }

  function sampleGeolocation () {
    return { hasGeolocation: !!(navigator.geolocation) };
  }

  function sampleDetection () {
    return {
      hidden: document.hidden,
      visibilityState: document.visibilityState,
      hasStorageEstimate: !!(navigator.storage && navigator.storage.estimate)
    };
  }

  function sampleWebGPU () {
    return { hasGPU: !!(navigator.gpu) };
  }

  function sampleKeyboard () {
    return { hasKeyboard: !!(navigator.keyboard) };
  }

  function sampleViewport () {
    const vv = window.visualViewport;
    if (!vv) return "no-viewport";
    return { width: vv.width, height: vv.height, scale: vv.scale };
  }

  // Feature 7.3: a surface is only really covered when the sampler reached it.
  // Hashing the literal string "no-webgl"/"no-audio" produced a perfectly plausible
  // digest, so the self-test reported success on a tab where nothing had been shaped.
  // Name the reason instead of burying it in a hash.
  //
  // SHAPE-15: the sampler call, the composite letter, the sentinel it produces
  // and the text shown for it used to be four hand-maintained lists in this one
  // function. Seventeen samplers produced a sentinel but only eleven had a
  // message, and the sole consumer was `UNAVAILABLE[sample]` - so a THROWN
  // screen, timezone, webrtc, sensors, touch, useragent, media, geolocation,
  // detection, webgpu or keyboard sampler answered success with a digest and no
  // warning at all. One table now drives all four, and `<id>-error` text is
  // derived, so a new surface cannot be added without a label.
  //
  // IMP-85: `world: 'MAIN'` marks a surface with NO ISOLATED installer - the page
  // observes it directly, so content/page_world_injector.js patches it in the MAIN
  // world. The ISOLATED sample below still reads this world's own copy of
  // `navigator.gpu` / `navigator.keyboard` / `visualViewport`, which is NOT the
  // value a page sees after the patch. Folding those samples into the composite
  // without saying so implied an ISOLATED coverage this world does not have, so the
  // report returns their ids as `mainWorldOnly`. The rows stay in the table on
  // purpose: dropping them would change the composite digest, which is compared
  // across versions.
  const SURFACES = [
    { id: 'canvas', letter: 'C', error: 'canvas-error', sample: sampleCanvas, raw: true,
      unavailable: { 'noctx': 'Canvas 2D context is not available in this tab' } },
    { id: 'webgl', letter: 'W', error: 'webgl-error', sample: sampleWebGL,
      unavailable: { 'no-webgl': 'WebGL is not available in this tab' } },
    { id: 'audio', letter: 'A', error: 'audio-error', sample: sampleAudio,
      unavailable: { 'no-audio': 'Web Audio is not available in this tab' } },
    { id: 'navigator', letter: 'N', error: 'nav-error', sample: sampleNavigator },
    { id: 'screen', letter: 'S', error: 'screen-error', sample: sampleScreen },
    { id: 'timezone', letter: 'T', error: 'timezone-error', sample: sampleTimezone },
    { id: 'fonts', letter: 'F', error: 'fonts-error', sample: sampleFonts,
      unavailable: { 'no-fonts': 'FontFaceSet is not available in this tab' } },
    { id: 'webrtc', letter: 'R', error: 'webrtc-error', sample: sampleWebRTC },
    { id: 'sensors', letter: 'E', error: 'sensors-error', sample: sampleSensors },
    { id: 'touch', letter: 'H', error: 'touch-error', sample: sampleTouch },
    { id: 'useragent', letter: 'U', error: 'useragent-error', sample: sampleUserAgent },
    { id: 'media', letter: 'M', error: 'media-error', sample: sampleMedia },
    { id: 'geolocation', letter: 'G', error: 'geolocation-error', sample: sampleGeolocation },
    { id: 'detection', letter: 'D', error: 'detection-error', sample: sampleDetection },
    { id: 'webgpu', letter: 'P', error: 'webgpu-error', sample: sampleWebGPU, world: 'MAIN' },
    { id: 'keyboard', letter: 'K', error: 'keyboard-error', sample: sampleKeyboard, world: 'MAIN' },
    { id: 'viewport', letter: 'V', error: 'viewport-error', sample: sampleViewport, world: 'MAIN',
      unavailable: { 'no-viewport': 'visualViewport is not available in this tab' } }
  ];

  /**
   * The sentence shown for a sentinel a sampler returned.
   * @param {object} surface - One SURFACES entry.
   * @param {string} sentinel - The string the sampler answered with.
   * @returns {string|null} Warning text, or null when the sentinel is unknown.
   */
  function unavailableText (surface, sentinel) {
    if (surface.unavailable && surface.unavailable[sentinel]) return surface.unavailable[sentinel];
    if (sentinel === surface.error) return 'The ' + surface.id + ' sampler threw';
    return null;
  }

  /**
   * Whether a top-level sample means "this world could not answer".
   * A sentinel/error string or a missing value is never comparable parity.
   * @param {object|undefined} surface - One SURFACES entry.
   * @param {*} sample - The sample a world returned.
   * @returns {boolean} True when the sample is unavailable rather than a value.
   */
  function isUnavailableSample (surface, sample) {
    if (sample === undefined || sample === null) return true;
    if (typeof sample !== 'string') return false;
    if (surface && surface.error === sample) return true;
    return !!(surface && surface.unavailable &&
      Object.prototype.hasOwnProperty.call(surface.unavailable, sample));
  }

  // FEAT-03 / FEAT-01: the surfaces content/page_world_injector.js can sample in
  // the MAIN world. Audio noise parity, font stacks and codec answers were the
  // surfaces that could silently drift because the page-check never asked the
  // page world for them. The order is stable: it is the order the report prints
  // and the order the MAIN sampler is expected to answer. The remaining table
  // F04: the page-visible samplers for webrtc, sensors, touch, detection and
  // geolocation were extended alongside the original nine, so the comparison
  // matrix covers every ISOLATED sampler the MAIN world can mirror.
  const MAIN_SAMPLE_IDS = [
    'canvas', 'webgl', 'screen', 'timezone', 'useragent',
    'navigator', 'audio', 'fonts', 'media',
    'webrtc', 'sensors', 'touch', 'detection', 'geolocation'
  ];

  // FEAT-03 / BUG-15: an explicit MAIN-world sampler override. Production does
  // not set it: content/content_main.js publishes the stable request (it owns
  // the private MAIN bridge) and resolveMainSampler() looks it up lazily. `null`
  // in a realm with neither, in which case every verdict is `unavailable` -
  // never a silent "match" for a world that was never asked.
  let mainSampler: ((ids: string[]) => Promise<Record<string, unknown> | null>) | null = null;
  /**
   * Bind the MAIN-world sampler the report uses.
   * @param {Function|null} fn - `(ids) => Promise<samples|null>`.
   * @returns {boolean} Whether a sampler was bound.
   */
  function bindMainSampler (fn) {
    mainSampler = typeof fn === 'function' ? fn : null;
    return mainSampler !== null;
  }

  // BUG-15: content_main.js runs at document_start and owns the private MAIN
  // bridge, while this file is injected later on demand. The production request
  // function therefore cannot be read when this file parses: content_main.js
  // publishes it as `globalThis.ssRequestMainSample` (and as
  // `ssStatsTracker.requestMainSample`), and it is looked up here at REPORT
  // time. `mainSampler` remains an explicit override for a caller/test that
  // supplies its own transport.
  function resolveMainSampler () {
    if (typeof mainSampler === 'function') return mainSampler;
    const host = globalThis as unknown as {
      ssRequestMainSample?: (ids: string[]) => Promise<Record<string, unknown> | null>;
      ssStatsTracker?: {
        requestMainSample?: (ids: string[]) => Promise<Record<string, unknown> | null>;
      };
    };
    if (typeof host.ssRequestMainSample === 'function') return host.ssRequestMainSample;
    const tracker = host.ssStatsTracker;
    return tracker && typeof tracker.requestMainSample === 'function'
      ? tracker.requestMainSample
      : null;
  }

  // Structured form used by the Options self-test: the composite digest plus the
  // per-surface digests and the list of surfaces the sampler could not reach.
  // IP-36: the report takes an optional per-surface sample override. The
  // production self-test could only sample the LIVE surfaces, so a surface that
  // silently stopped being reachable was indistinguishable from one that answered
  // correctly - and the only way to exercise the digest path for, say, a blocked
  // canvas was to run the whole extension. A caller (the Options self-test, a
  // unit suite) can now pin one surface's sample and read the digest the real
  // path would produce. Omitting the argument is exactly the old behaviour.
  async function testFingerprintReport (samples?: Record<string, unknown>) {
    const overrides = samples || {};
    const parts: Record<string, string> = {};
    const warnings: string[] = [];
    // IMP-85: the ids whose sample came from a MAIN-world-patched surface, so the
    // reader can tell an ISOLATED digest part from a page-world one.
    const mainWorldOnly: string[] = [];
    // The collected samples stay LOCAL: the argument is the caller's override map
    // and must not be written through.
    const collected: Record<string, unknown> = {};
    let composite = '';
    for (let i = 0; i < SURFACES.length; i++) {
      const surface = SURFACES[i];
      const sample = Object.prototype.hasOwnProperty.call(overrides, surface.id)
        ? overrides[surface.id]
        : safe(surface.sample, surface.error);
      collected[surface.id] = sample;
      if (surface.world === 'MAIN') mainWorldOnly.push(surface.id);
      // Canvas is hashed as its raw data URL; the others as JSON, exactly as
      // before - the composite digest is compared across versions, so the
      // refactor must not change a single byte of it.
      parts[surface.id] = toHex(hash(surface.raw ? String(sample) : JSON.stringify(sample)));
      composite += surface.letter + parts[surface.id];
      if (typeof sample === 'string') {
        const text = unavailableText(surface, sample);
        if (text) warnings.push(text);
      }
    }

    dlog("[shapeshift][test] samples", {
      canvas: typeof collected.canvas === "string" ? collected.canvas.slice(0, 32) + "..." : collected.canvas,
      webgl: collected.webgl,
      audio: collected.audio,
      navigator: collected.navigator
    });

    // FEAT-03: ask the MAIN world for the page-visible value of the surfaces it
    // can sample, and compare each one's digest with THIS world's digest of the
    // same surface. A `mismatch` is the case the old report could not see: the
    // composite looks healthy because the ISOLATED samplers all answered, while
    // the world the page actually reads was never patched (or was patched
    // differently). The request travels on the private MAIN bridge; a realm with
    // no bridge, or a MAIN world that does not answer, yields `unavailable`.
    let mainSamples: Record<string, unknown> | null = null;
    const samplerForMain = resolveMainSampler();
    if (typeof samplerForMain === 'function') {
      try {
        mainSamples = await samplerForMain(MAIN_SAMPLE_IDS.slice());
      } catch (_) {
        mainSamples = null;
      }
    }
    const mainWorld: Record<string, string> = {};
    for (let i = 0; i < MAIN_SAMPLE_IDS.length; i++) {
      const id = MAIN_SAMPLE_IDS[i];
      const pageSample = mainSamples && Object.prototype.hasOwnProperty.call(mainSamples, id)
        ? mainSamples[id]
        : undefined;
      const surface = SURFACES.filter(function (entry) { return entry.id === id; })[0];
      const selfSample = Object.prototype.hasOwnProperty.call(collected, id)
        ? collected[id]
        : undefined;
      // BUG-15: identical sentinels ('webgl-error', 'no-webgl', ...) on both
      // sides used to hash equal and print as a MATCH - the one case where the
      // comparison must say "unavailable" instead of claiming parity. A null or
      // undefined side is unavailable for the same reason.
      if (isUnavailableSample(surface, selfSample) || isUnavailableSample(surface, pageSample)) {
        mainWorld[id] = 'unavailable';
        continue;
      }
      const pageDigest = toHex(hash(surface && surface.raw
        ? String(pageSample) : JSON.stringify(pageSample)));
      mainWorld[id] = pageDigest === parts[id] ? 'match' : 'mismatch';
    }

    return {
      composite: composite,
      parts: parts,
      warnings: warnings,
      mainWorldOnly: mainWorldOnly,
      // FEAT-03: per-surface "page == self-test" verdict for every surface the
      // MAIN world can sample: 'match' | 'mismatch' | 'unavailable'.
      mainWorld: mainWorld
    };
  }

  // IP-36: the override travels through the digest-only entry point too, so a
  // caller that pins one surface's sample gets the composite the live path would
  // have produced for it.
  async function testFingerprint (samples?: Record<string, unknown>) {
    const report = await testFingerprintReport(samples);
    return report.composite;
  }

  globalThis.ssTestFingerprint = testFingerprint;
  globalThis.ssTestFingerprintReport = testFingerprintReport;
  // BUG-15: production no longer reads this name from content_main - it
  // publishes the stable `ssRequestMainSample` and this file resolves it
  // lazily. `ssBindMainSampler` remains as a non-enumerable explicit override
  // for tests/embedding that supply their own transport. This file runs only
  // in the ISOLATED realm; the page never sees this global.
  try {
    Object.defineProperty(globalThis, 'ssBindMainSampler', {
      value: bindMainSampler,
      writable: true,
      enumerable: false,
      configurable: true
    });
  } catch (_) {
    (globalThis as unknown as { ssBindMainSampler?: unknown }).ssBindMainSampler = bindMainSampler;
  }
})();
