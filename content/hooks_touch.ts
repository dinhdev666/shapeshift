// Touch capability and pointer detection protection.
// Protects against touch screen detection and pointer type fingerprinting.
//
// P-2: README used to describe this surface as "contact geometry jitter", which
// no code anywhere implemented - `Touch.radiusX` / `radiusY` / `force` were
// passed through untouched. That is deliberate, not an oversight, and it is
// worth writing down so a later audit does not "fix" it:
//
//   * The value carries almost no entropy. A real contact radius is a small
//     integer that varies from touch to touch on the same finger, so it is a
//     poor long-term identifier to begin with.
//   * Any deterministic perturbation is detectable in one line. `Touch` is
//     constructible - `new Touch({ identifier: 1, target: el, radiusX: 4242 })`
//     reads back exactly `4242` on an unpatched browser - so a page that
//     round-trips a value it chose and gets a different one back knows the
//     extension is installed. For an extension whose whole value is not being
//     detected, that trade is a loss.
//   * `force` is user-facing input. Perturbing it would corrupt pressure
//     sensitive drawing and would be a functional regression, not protection.
//
// The README now describes what this file actually does.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installTouchHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'touch';
    installTouchHooks.surface = SURFACE;
    if (!env || !env.config?.enableTouchProtection) return;
    const { config } = env;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'touch');

    // ORACLE-08: touch points used to come from a weighted table
    // ([0,0,0,0,1,5,10]) keyed on ':touch', completely independent of the OS
    // persona - so a page could read `platform: 'MacIntel'` beside
    // `maxTouchPoints: 5`, which no Mac reports, and this copy could disagree
    // with the MAIN world's answer. The value now comes from the same persona
    // record MAIN reads (`core/persona.js`), so deskops report 0 and only a
    // mobile persona reports touch at all.
    const touchSeed = (env.seed >>> 0) || 0;
    // SHAPE-08: this passed `config.persona` as the second argument, but
    // createPersona reads `options.pin`, so a string silently dropped the pin
    // and the touch answer came from a different persona than the three sibling
    // mirrors (navigator, screen, timezone all pass `{ pin: config.persona }`).
    // With a pinned identity the page could then see `platform: 'MacIntel'`
    // beside `maxTouchPoints: 5` - exactly the contradiction ORACLE-08 removed.
    const personaRecord = (globalThis.ssCreatePersona &&
      globalThis.ssCreatePersona(touchSeed, { pin: config.persona })) || null;
    // IP-23: the cap is READ from the persona record instead of re-derived here.
    // The old `mobile ? 5 : 0` ignored the OS, so a Windows touch persona
    // advertised 5 while the MAIN-world mirror advertised 10 - one
    // `navigator.maxTouchPoints` read told the page which world it was talking
    // to. core/persona.js now freezes `maxTouchPoints` (Windows mobile 10, other
    // mobile 5, desktop 0); the literal formula survives only as a fallback for
    // a record that predates the field.
    const spoofedMaxTouchPoints = personaRecord
      ? (typeof personaRecord.maxTouchPoints === 'number'
        ? personaRecord.maxTouchPoints
        : (personaRecord.mobile ? 5 : 0))
      : 0;

    // Find the object that actually owns the `ontouchstart` accessor and delete
    // it there; an inherited property cannot be removed from the receiver.
    function hideTouchHandler (target) {
      if (!target || !('ontouchstart' in target)) return;
      let holder = target;
      let desc = Object.getOwnPropertyDescriptor(holder, 'ontouchstart');
      while (!desc) {
        holder = Object.getPrototypeOf(holder);
        if (!holder) break;
        desc = Object.getOwnPropertyDescriptor(holder, 'ontouchstart');
      }
      try {
        if (holder) delete holder.ontouchstart;
      } catch (_) { /* non-configurable: shadow below */ }
      if ('ontouchstart' in target) {
        try {
          Object.defineProperty(target, 'ontouchstart', {
            get: () => undefined, configurable: true, enumerable: false
          });
        } catch (_) { /* best effort */ }
      }
    }

    log(`[shapeshift][touch] Spoofed maxTouchPoints: ${spoofedMaxTouchPoints}`);

    // Hook navigator.maxTouchPoints
    safeWrap(() => {
      try {
        // P1 5.3 (own-property leak): the accessor used to be defined on the
        // navigator INSTANCE, so Object.getOwnPropertyNames(navigator) listed
        // maxTouchPoints while real Chrome keeps every navigator field as an
        // accessor on Navigator.prototype and its own property list is empty -
        // a one-line detector. Patch the prototype instead, which is also what
        // the MAIN world does for screen.orientation.
        const navProto = Object.getPrototypeOf(navigator) || navigator;
        // P-9: `maxTouchPoints` is an ENUMERABLE accessor on
        // Navigator.prototype in Chromium (measured), so the flag is copied
        // off the descriptor being replaced rather than hard-coded to false,
        // which deleted the name from `Object.keys(Navigator.prototype)`
        // (AGENTS.md §3 rule 5).
        const nativeMaxTouchPoints = Object.getOwnPropertyDescriptor(navProto, 'maxTouchPoints');
        Object.defineProperty(navProto, 'maxTouchPoints', {
          get: function() {
            // Track statistics
            globalThis.ssHookTrack('touchReads');

            globalThis.ssJitter();
            return spoofedMaxTouchPoints;
          },
          enumerable: nativeMaxTouchPoints ? nativeMaxTouchPoints.enumerable : false,
          configurable: true
        });
        log('[shapeshift][touch] maxTouchPoints hooked');
      } catch (e) {
        // May fail if property is non-configurable
        if (debug) console.error('[shapeshift][touch] Failed to hook maxTouchPoints:', e);
      }
    });

    // Hook ontouchstart detection (common fingerprinting technique)
    safeWrap(() => {
      const shouldHaveTouch = spoofedMaxTouchPoints > 0;

      if (shouldHaveTouch) {
        // Touch device: make sure the touch event handler properties exist.
        if (!('ontouchstart' in window)) {
          try {
            window.ontouchstart = null;
            document.ontouchstart = null;
            log('[shapeshift][touch] Added ontouchstart support');
          } catch (_) {
            // May fail on some browsers
          }
        }
      } else {
        // P2: on a real touch laptop, maxTouchPoints is spoofed to 0 but
        // 'ontouchstart' in window stayed true — a contradiction a detector can
        // read directly. Hide the property to match the spoofed non-touch story.
        //
        // SHAPE-07: `delete window.ontouchstart` alone never worked. The
        // attribute is an accessor inherited from the WindowEventHandlers mixin,
        // so `delete` returns TRUE, removes nothing, and the old `catch`
        // fallback never ran - the page still read `'ontouchstart' in window ===
        // true` beside `maxTouchPoints: 0`. Deleting it from the object that
        // actually owns it is what makes `in` answer false, which is exactly how
        // a real non-touch Chromium answers (verified: `'ontouchstart' in
        // window === false` with `maxTouchPoints === 0`). Shadow it on the
        // receiver only when the owner refuses.
        hideTouchHandler(window);
        hideTouchHandler(document);
      }
    });

    // Hook pointer events (CSS media query detection)
    // Note: Can't override CSS media queries, but we can hook the matchMedia API
    safeWrap(() => {
      // PROP-15 (GAP-85): guard on the INSTALLED function and mark the INSTALLED
      // function. This used to mark the captured native instead, so on a second
      // injection the guard saw an unmarked `window.matchMedia` (the first
      // wrapper) and wrapped it again - one more layer per injection, and the
      // second copy's proxy answered from a stale capture. hooks_media.js is the
      // reference shape: guard and mark the value that is actually there.
      if (globalThis.ssStealth && globalThis.ssStealth.isPatched(window.matchMedia)) return;
      const origMatchMedia = window.matchMedia;
      if (!origMatchMedia) return;

      // Top-level comma alternatives are OR; `and` joins conditions inside
      // one alternative, and a leading `not` negates the alternative. Only the
      // touch/persona features this hook owns are evaluated: anything the
      // evaluator cannot parse exactly is left to the native MediaQueryList.
      function splitTopLevel (text, separator) {
        const parts = [];
        let depth = 0;
        let start = 0;
        for (let i = 0; i < text.length; i++) {
          const ch = text.charAt(i);
          if (ch === '(') depth++;
          else if (ch === ')') depth--;
          else if (depth === 0) {
            if (separator === ',' && ch === ',') {
              parts.push(text.slice(start, i));
              start = i + 1;
            } else if (separator === 'and' && (i === 0 || /\s/.test(text.charAt(i - 1))) &&
                text.slice(i, i + 3) === 'and' && (i + 3 >= text.length || /\s/.test(text.charAt(i + 3)))) {
              parts.push(text.slice(start, i));
              start = i + 3;
            }
          }
        }
        parts.push(text.slice(start));
        return parts;
      }
      function evaluateTouchQuery (lowerQuery, shouldHaveTouch) {
        const alternatives = splitTopLevel(lowerQuery, ',');
        if (alternatives.length === 0) return { supported: false, value: false };
        let value = false;
        for (let a = 0; a < alternatives.length; a++) {
          let text = alternatives[a].trim();
          if (!text) return { supported: false, value: false };
          let negate = false;
          if (text.slice(0, 4) === 'not ') {
            negate = true;
            text = text.slice(4).trim();
          } else if (text.slice(0, 4) === 'not(') {
            negate = true;
            text = text.slice(3).trim();
          }
          if (text.slice(0, 5) === 'only ') text = text.slice(5).trim();
          const conditions = splitTopLevel(text, 'and');
          let alternative = true;
          for (let c = 0; c < conditions.length; c++) {
            const condition = conditions[c].trim();
            if (!condition) return { supported: false, value: false };
            if (condition === 'all' || condition === 'screen') continue;
            if (condition === 'print') { alternative = false; continue; }
            const feature = /^\(\s*([a-z-]+)\s*:\s*([a-z0-9-]+)\s*\)$/.exec(condition);
            if (!feature) return { supported: false, value: false };
            const name = feature[1];
            const setting = feature[2];
            if (name === 'pointer' || name === 'any-pointer') {
              if (setting === 'coarse') alternative = alternative && shouldHaveTouch;
              else if (setting === 'fine') alternative = alternative && !shouldHaveTouch;
              else return { supported: false, value: false };
            } else if (name === 'hover' || name === 'any-hover') {
              if (setting === 'none') alternative = alternative && shouldHaveTouch;
              else if (setting === 'hover') alternative = alternative && !shouldHaveTouch;
              else return { supported: false, value: false };
            } else {
              return { supported: false, value: false };
            }
          }
          if (negate) alternative = !alternative;
          value = value || alternative;
        }
        return { supported: true, value: value };
      }

      window.matchMedia = function(query) {
        const result = origMatchMedia.call(this, query);

        // P0: `query` is caller-controlled; the native matchMedia coerces it
        // to a string, so a null/Symbol argument must not throw here.
        const lowerQuery = String(query).toLowerCase();

        if (lowerQuery.includes('pointer') || lowerQuery.includes('hover')) {
          globalThis.ssJitter();

          // Create a proxy for the MediaQueryList
          const shouldHaveTouch = spoofedMaxTouchPoints > 0;

          // (pointer: coarse) = touch device
          // (pointer: fine) = mouse/stylus
          // (hover: none) = touch device
          // (hover: hover) = mouse
          //
          // BUG-23: the old evaluator substring-matched the whole query, so a
          // top-level comma OR list or a `not (...)` alternative answered from
          // the wrong half of the string. Split the top-level alternatives and
          // evaluate each one; any grammar this evaluator does not understand
          // falls back to the native MediaQueryList untouched.
          const evaluated = evaluateTouchQuery(lowerQuery, shouldHaveTouch);

          if (evaluated.supported) {
            const spoofedMatches = () => evaluated.value;

            // P2 4.4 (listener oracle): addEventListener was forwarded to the
            // REAL MediaQueryList, so a handler fired with `event.target` and
            // `this` equal to the real list - reading `e.target.matches` there
            // returned the un-spoofed value and defeated the whole shim. Each
            // callback is wrapped so the event it observes carries this proxy as
            // target/currentTarget and the spoofed `matches`; removal is mapped
            // back to the original reference so removeEventListener still works.
            //
            // BUG-23: the modern EventTarget API is (type, listener, options).
            // The old wrappers treated the first argument as the listener, so
            // the real callback was stored unwrapped, options were dropped and
            // {handleEvent} objects never wrapped at all. Build native-shaped
            // members once per proxy; forward every argument verbatim.
            const listenerMap = new WeakMap();
            const captureOf = (options) =>
              typeof options === 'boolean' ? options : !!(options && options.capture);
            const wrappedListenerFor = (listener, capture) => {
              const perListener = listenerMap.get(listener);
              return perListener ? perListener.get(capture) : undefined;
            };
            let proxy = null;

            const wrapEvent = (event) => {
              if (!event || (typeof event !== 'object' && typeof event !== 'function')) return event;
              try {
                return new Proxy(event, {
                  get (t, prop) {
                    if (prop === 'target' || prop === 'currentTarget') return proxy;
                    if (prop === 'matches') return spoofedMatches();
                    const v = t[prop];
                    return typeof v === 'function' ? v.bind(t) : v;
                  }
                });
              } catch (_) {
                return event;
              }
            };

            const wrapListener = (listener, capture) => {
              if (typeof listener !== 'function' &&
                  !(listener && typeof listener === 'object' &&
                    typeof listener.handleEvent === 'function')) {
                return listener;
              }
              let perListener = listenerMap.get(listener);
              if (!perListener) {
                perListener = new Map();
                listenerMap.set(listener, perListener);
              }
              if (perListener.has(capture)) return perListener.get(capture);
              let wrapped;
              if (typeof listener === 'function') {
                wrapped = function (event) {
                  return listener.call(proxy, wrapEvent(event));
                };
              } else {
                wrapped = {
                  handleEvent: function (event) {
                    return listener.handleEvent.call(listener, wrapEvent(event));
                  }
                };
              }
              perListener.set(capture, wrapped);
              return wrapped;
            };

            // BUG-23: a listener registered for capture: true and the same
            // listener registered for capture: false are two native entries;
            // cache one wrapper per (listener, capture) so removal maps to the
            // exact registration and options identity is preserved.
            const addEventListener = function addEventListener (type, listener) {
              const args = Array.prototype.slice.call(arguments);
              if (args.length > 1) args[1] = wrapListener(listener, captureOf(args[2]));
              return result.addEventListener.apply(result, args);
            };
            const removeEventListener = function removeEventListener (type, listener) {
              const args = Array.prototype.slice.call(arguments);
              if (args.length > 1) {
                args[1] = wrappedListenerFor(listener, captureOf(args[2])) || listener;
              }
              return result.removeEventListener.apply(result, args);
            };
            const addListener = function addListener (listener) {
              return result.addListener(wrapListener(listener, false));
            };
            const removeListener = function removeListener (listener) {
              return result.removeListener(wrappedListenerFor(listener, false) || listener);
            };

            // IMP-23: the wrapper functions used to be built inside the `get`
            // trap, so `mql.addEventListener === mql.addEventListener` was false
            // where it is true natively (methods are stable IDL operations) - a
            // one-line oracle. One cache per proxy, keyed by property, keeps the
            // identity stable for the lifetime of that MediaQueryList.
            const boundCache = new Map();
            const handler = {
              get(target, prop) {
                if (prop === 'matches') return spoofedMatches();
                if (prop === 'addEventListener') return addEventListener;
                if (prop === 'removeEventListener') return removeEventListener;
                if (prop === 'addListener') return addListener;
                if (prop === 'removeListener') return removeListener;
                const value = target[prop];
                if (typeof value !== 'function') return value;
                let fn = boundCache.get(prop);
                if (!fn) {
                  fn = value.bind(target);
                  boundCache.set(prop, fn);
                }
                return fn;
              }
            };

            proxy = new Proxy(result, handler);
            // B8: defining `matches` on the proxy escaped it (the handler has no
            // `defineProperty` trap), so it shadowed the live property on the
            // REAL MediaQueryList for every other holder of that object. The
            // `get` trap already answers `matches`.
            return proxy;
          }
        }

        return result;
      };

      if (globalThis.ssStealth) globalThis.ssStealth.markPatched(window.matchMedia);
      log('[shapeshift][touch] matchMedia hooked for pointer queries');
    });

    // IMP-88: the ISOLATED-only `PointerEvent` / `EventTarget` listener wrapper
    // used to sit here. It replaced EventTarget.prototype.addEventListener in a
    // realm the page cannot read, so it bought no protection and cost a
    // per-listener WeakMap on every touch-capable page. The `ontouchstart` half
    // above stays: SHAPE-07 pins that a touch-free persona hides the inherited
    // handler in BOTH worlds, and the self-test samples this realm.
  });
})();
