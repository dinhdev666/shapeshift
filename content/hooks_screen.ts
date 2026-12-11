// Screen and display property protection.
// Protects screen dimensions, pixel ratio, color depth to prevent stable fingerprints.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installScreenHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'screen';
    installScreenHooks.surface = SURFACE;
    if (!env || !env.config?.enableScreenProtection) return;
    // P1 (double-patch): canvas, fonts, webgl, navigator and media all guard
    // their install against a second wrap; this installer did not, so a second
    // content-script run re-wrapped every screen getter and the page could
    // count the wrappers. Guard on the object whose prototype gets patched.
    if (globalThis.ssStealth && globalThis.ssStealth.isPatched(window.screen)) return;
    if (globalThis.ssStealth) globalThis.ssStealth.markPatched(window.screen);
    // P1: every draw below used the streaming PRNG, so the advertised screen
    // changed on each load of the same origin and disagreed with the MAIN
    // world. Key each pick on (seed, field) so it is stable per origin.
    const screenSeed = (env.seed >>> 0) || 0;
    const screenRoll = (field) => {
      const h = globalThis.ssHashString;
      if (!h) return 0.5;
      return h(screenSeed + ':screen:' + field) / 4294967296;
    };
    const { config } = env;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'screen');

    // FEAT-02: the panel comes from the persona record (core/persona.js) - the
    // same 12-entry weighted table this file used to carry, sampled once per
    // identity - so this world and the page can no longer round the same roll
    // differently or answer two different screens.
    const persona: any = typeof globalThis.ssCreatePersona === 'function'
      ? globalThis.ssCreatePersona(screenSeed, { pin: config.persona })
      : null;

    safeWrap(() => {
      const baseWidth = window.screen.width;
      const baseHeight = window.screen.height;
      const basePixelRatio = window.devicePixelRatio || 1;

      // Sample or slightly modify real resolution
      const useRealDistribution = config.screen?.useRealDistribution !== false;
      let spoofedResolution;

      if (useRealDistribution && persona) {
        spoofedResolution = { width: persona.screen.w, height: persona.screen.h };
      } else if (useRealDistribution) {
        // No persona module in this harness: the real panel is the only value
        // that cannot contradict the page.
        spoofedResolution = { width: baseWidth, height: baseHeight };
      } else {
        // Slight modification of actual resolution
        const widthOffset = Math.floor((screenRoll('widthOffset') - 0.5) * 100);
        const heightOffset = Math.floor((screenRoll('heightOffset') - 0.5) * 100);
        spoofedResolution = {
          width: Math.max(800, baseWidth + widthOffset),
          height: Math.max(600, baseHeight + heightOffset)
        };
      }

      // P1 2.10: devicePixelRatio used to be snapped to 1 or 2 purely from the
      // spoofed width, while window.innerWidth stayed real. screen.width / dpr
      // then implied a CSS viewport unrelated to the actual window, which is a
      // cheap inconsistency check. Scale the real ratio by how much the spoofed
      // screen differs from the real one so the implied CSS screen size stays
      // close to the real one - the persona carries that number for the shared
      // table path, and it is snapped to a quarter step there, because no OS
      // display-scale setting produces 1.81.
      const realScreenWidth = baseWidth || spoofedResolution.width;
      const widthScale = realScreenWidth > 0 ? spoofedResolution.width / realScreenWidth : 1;
      const spoofedPixelRatio = useRealDistribution && persona
        ? persona.screen.dpr
        : Math.min(3, Math.max(1, Math.round(basePixelRatio * widthScale * 4) / 4));

      // Common color depths: 24 (most common), 30, 32
      const colorDepths = [24, 24, 24, 30, 32]; // Weighted toward 24
      const spoofedColorDepth = colorDepths[
        Math.floor(screenRoll('colorDepth') * colorDepths.length) % colorDepths.length];

      log(`[shapeshift][screen] Original: ${baseWidth}x${baseHeight}, Spoofed: ${spoofedResolution.width}x${spoofedResolution.height}`);
      log(`[shapeshift][screen] Pixel ratio: ${basePixelRatio} → ${spoofedPixelRatio}, Color depth: ${spoofedColorDepth}`);

      // Helper to define a getter that keeps the native descriptor's shape.
      // GAP-48: the descriptor fields were hard-coded. A hard non-enumerable is
      // right for a Screen.prototype accessor but WRONG for
      // window.devicePixelRatio, which is an enumerable own accessor natively -
      // the hook turned Object.keys(window).includes('devicePixelRatio') from
      // true to false. The native setter (arity 1) is carried over explicitly
      // instead of relying on defineProperty keeping unlisted fields, so the
      // property keeps BOTH accessors and every native flag.
      function defineGetter (obj, prop, getter) {
        try {
          const descriptor = Object.getOwnPropertyDescriptor(obj, prop);
          if (descriptor && !descriptor.configurable) {
            log(`[shapeshift][screen] Cannot redefine non-configurable property: ${prop}`);
            return;
          }

          // GAP-48: the descriptor fields used to be hard-coded. A hard
          // `enumerable: false` is the native shape of a Screen.prototype
          // accessor, but it is WRONG for window.devicePixelRatio, which real
          // Chrome exposes as an ENUMERABLE own accessor - the hook turned
          // Object.keys(window).includes('devicePixelRatio') from true to
          // false. Start from the native shape and carry over the flags the
          // native descriptor already has (enumerable, and the setter, whose
          // arity 1 the page can read).
          const flags: PropertyDescriptor = { enumerable: false, configurable: true };
          if (descriptor) {
            flags.enumerable = descriptor.enumerable;
            flags.set = descriptor.set;
          }

          // IMP-19: Chromium names this accessor `get <prop>` (e.g.
          // `get width`); an anonymous wrapper is a one-descriptor tell.
          const wrapper = function () {
            // Track statistics.
            // BUG-04: this was the open-coded tracker guard content/hook_support.js
            // exists to prevent - and it is not equivalent to `ssHookTrack`: a realm
            // whose tracker exists without `increment` threw a TypeError from
            // inside this patched getter instead of answering `screen.width`. One
            // guard, one call site, the same one every sibling hook uses.
            globalThis.ssHookTrack('screenReads');

            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
              globalThis.ssTimingUtils.executionJitter();
            }
            return getter.call(this);
          };
          Object.defineProperty(wrapper, 'name', {
            value: 'get ' + prop
          });

          Object.defineProperty(obj, prop, {
            ...flags,
            get: wrapper
          });
        } catch (e) {
          log(`[shapeshift][screen] Failed to define ${prop}:`, e.message);
        }
      }

      // P1 (own-property leak): the getters below used to be defined ON the
      // screen instance, so Object.getOwnPropertyNames(screen) returned
      // width/height/availWidth/availHeight/colorDepth/pixelDepth while a real
      // Chrome screen carries all of them as accessors on Screen.prototype and
      // its own property list is empty - a one-line detector. Patch the
      // prototype, exactly like the MAIN world re-asserts screen.orientation
      // on the Orientation constructor prototype.
      const screenTarget = Object.getPrototypeOf(window.screen) || window.screen;

      // Screen width and height
      defineGetter(screenTarget, 'width', () => spoofedResolution.width);
      defineGetter(screenTarget, 'height', () => spoofedResolution.height);

      // P1 2.10: availHeight used to be height - 40 on every platform, which is
      // wrong on macOS (no taskbar: availHeight === height) and wrong whenever
      // the real Windows taskbar is not 40px tall. Measure the real gap between
      // the screen and its work area (availHeight is still the native value at
      // this point) and scale that gap to the spoofed resolution.
      const realAvailHeight = Number(window.screen.availHeight);
      const realGap = Number.isFinite(realAvailHeight) && realAvailHeight > 0 && realAvailHeight <= baseHeight
        ? baseHeight - realAvailHeight
        : 0;
      const availOffset = realGap > 0
        ? Math.max(1, Math.round(realGap * (spoofedResolution.height / (baseHeight || spoofedResolution.height))))
        : 0;
      defineGetter(screenTarget, 'availWidth', () => spoofedResolution.width);
      defineGetter(screenTarget, 'availHeight', () => spoofedResolution.height - availOffset);

      // P-7: availLeft/availTop were pinned in the MAIN world only, and
      // verify.ts's check for them is labelled "both worlds" while it greps one
      // file - so on any path where MAIN does not install, the two fields still
      // carried the real monitor offsets. The rule is the same one the MAIN
      // world applies and it is not persona-derived: a real desktop reports 0
      // for both, and a non-zero value is a multi-monitor tell that also
      // contradicts the spoofed availWidth. Pinning 0 invents no offset that
      // could disagree with anything else.
      defineGetter(screenTarget, 'availLeft', () => 0);
      defineGetter(screenTarget, 'availTop', () => 0);

      // Color depth and pixel depth
      defineGetter(screenTarget, 'colorDepth', () => spoofedColorDepth);
      defineGetter(screenTarget, 'pixelDepth', () => spoofedColorDepth);

      // Device pixel ratio
      defineGetter(window, 'devicePixelRatio', () => spoofedPixelRatio);

      // Screen orientation (if exists)
      if (window.screen.orientation) {
        const origOrientation = window.screen.orientation.type;
        // Same own-property argument as the Screen getters above: type
        // belongs on ScreenOrientation.prototype.
        const orientationTarget = Object.getPrototypeOf(window.screen.orientation) || window.screen.orientation;
        defineGetter(orientationTarget, 'type', () => {
          // Keep original orientation but add consistency
          return origOrientation;
        });
      }

      // window.innerWidth/innerHeight are the live viewport of the actual
      // window. They were previously pinned to Math.min(real, spoofedScreen),
      // which froze responsive layouts (a resize never changed them) and made
      // the page smaller than its own viewport whenever the spoofed screen was
      // smaller than the real window. The viewport is not a fingerprinting
      // surface that needs masking, so it is deliberately left untouched.

      log('[shapeshift][screen] Screen properties hooked successfully');
    });
  });
})();
