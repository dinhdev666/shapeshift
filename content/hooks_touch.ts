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
    const spoofedMaxTouchPoints = personaRecord ? (personaRecord.mobile ? 5 : 0) : 0;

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
      } catch (e) { /* non-configurable: shadow below */ }
      if ('ontouchstart' in target) {
        try {
          Object.defineProperty(target, 'ontouchstart', {
            get: () => undefined, configurable: true, enumerable: false
          });
        } catch (e2) { /* best effort */ }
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

            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }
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
          } catch (e) {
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

      window.matchMedia = function(query) {
        const result = origMatchMedia.call(this, query);

        // P0: `query` is caller-controlled; the native matchMedia coerces it
        // to a string, so a null/Symbol argument must not throw here.
        const lowerQuery = String(query).toLowerCase();

        if (lowerQuery.includes('pointer') || lowerQuery.includes('hover')) {
          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
          }

          // Create a proxy for the MediaQueryList
          const shouldHaveTouch = spoofedMaxTouchPoints > 0;

          // (pointer: coarse) = touch device
          // (pointer: fine) = mouse/stylus
          // (hover: none) = touch device
          // (hover: hover) = mouse

          // Platform methods must be invoked with the real MediaQueryList as
          // `this`; calling them through a Proxy throws "Illegal invocation".
          // Every function is therefore returned already bound to `result`,
          // and the getters are read from `result` so `matches` and the
          // change listeners stay consistent with each other.
          function spoofedMatches () {
            if (lowerQuery.includes('pointer:') && lowerQuery.includes('coarse')) {
              // Touch device query
              return shouldHaveTouch;
            } else if (lowerQuery.includes('pointer:') && lowerQuery.includes('fine')) {
              // Mouse/precise pointer query
              return !shouldHaveTouch;
            } else if (lowerQuery.includes('hover:') && lowerQuery.includes('none')) {
              // No hover capability (touch)
              return shouldHaveTouch;
            } else if (lowerQuery.includes('hover:') && lowerQuery.includes('hover')) {
              // Hover capability (mouse)
              return !shouldHaveTouch;
            }
            return result.matches;
          }

          // P2 4.4 (listener oracle): addEventListener was forwarded to the
          // REAL MediaQueryList, so a handler fired with `event.target` and
          // `this` equal to the real list - reading `e.target.matches` there
          // returned the un-spoofed value and defeated the whole shim. Each
          // callback is wrapped so the event it observes carries this proxy as
          // target/currentTarget and the spoofed `matches`; removal is mapped
          // back to the original reference so removeEventListener still works.
          const listenerMap = new WeakMap();
          let proxy = null;

          const wrapListener = (listener) => {
            if (typeof listener !== 'function') return listener;
            let wrapped = listenerMap.get(listener);
            if (wrapped) return wrapped;
            wrapped = function (event) {
              let seen = event;
              try {
                seen = new Proxy(event, {
                  get (t, prop) {
                    if (prop === 'target' || prop === 'currentTarget') return proxy;
                    if (prop === 'matches') return spoofedMatches();
                    const v = t[prop];
                    return typeof v === 'function' ? v.bind(t) : v;
                  }
                });
              } catch (err) { seen = event; }
              return listener.call(proxy, seen);
            };
            listenerMap.set(listener, wrapped);
            return wrapped;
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
              if (prop === 'addEventListener' || prop === 'addListener') {
                let fn = boundCache.get(prop);
                if (!fn) {
                  fn = function (listener, rest) {
                    return target[prop](wrapListener(listener), rest);
                  };
                  boundCache.set(prop, fn);
                }
                return fn;
              }
              if (prop === 'removeEventListener' || prop === 'removeListener') {
                let fn = boundCache.get(prop);
                if (!fn) {
                  fn = function (listener, rest) {
                    return target[prop](listenerMap.get(listener) || listener, rest);
                  };
                  boundCache.set(prop, fn);
                }
                return fn;
              }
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

        return result;
      };

      if (globalThis.ssStealth) globalThis.ssStealth.markPatched(window.matchMedia);
      log('[shapeshift][touch] matchMedia hooked for pointer queries');
    });

    // Hook PointerEvent detection
    safeWrap(() => {
      if (!window.PointerEvent) return;

      // Can't easily modify pointer events without breaking functionality
      // Just add timing resistance
      const origPointerEvent = window.PointerEvent;
      if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(origPointerEvent)) {
        globalThis.ssStealth.markPatched(origPointerEvent);

        // Add event listener wrapper to add timing jitter.
        // Wrapped listeners are registered in a WeakMap so removeEventListener
        // still resolves the original listener and actually detaches it.
        const origAddEventListener = EventTarget.prototype.addEventListener;
        const origRemoveEventListener = EventTarget.prototype.removeEventListener;
        const listenerMap = new WeakMap();

        if (!globalThis.ssStealth.isPatched(origAddEventListener)) {
          globalThis.ssStealth.markPatched(origAddEventListener);
          globalThis.ssStealth.markPatched(origRemoveEventListener);

          // IMP-28: the native pair is declared `(type, callback)` - length 2.
          // The old `(type, listener, options)` signature reported length 3,
          // and the third argument was captured by name instead of read from
          // `arguments`, so the arity was a one-descriptor tell.
          EventTarget.prototype.addEventListener = function(type, listener) {
            const options = arguments[2];
            // P0: `type` is caller-controlled; .startsWith on a non-string threw
            // where the native addEventListener would have coerced it.
            const typeStr = typeof type === 'string' ? type : String(type);
            if ((typeStr.startsWith('pointer') || typeStr.startsWith('touch')) && typeof listener === 'function') {
              let perTarget = listenerMap.get(listener);
              if (!perTarget) {
                perTarget = new WeakMap();
                listenerMap.set(listener, perTarget);
              }
              let wrappedListener = perTarget.get(this);
              if (!wrappedListener) {
                wrappedListener = function(event) {
                  if (globalThis.ssTimingUtils) {
                    globalThis.ssTimingUtils.executionJitter();
                  }
                  return listener.call(this, event);
                };
                perTarget.set(this, wrappedListener);
              }
              return origAddEventListener.call(this, type, wrappedListener, options);
            }
            return origAddEventListener.call(this, type, listener, options);
          };

          EventTarget.prototype.removeEventListener = function(type, listener) {
            const options = arguments[2];
            const typeStr = typeof type === 'string' ? type : String(type);
            if ((typeStr.startsWith('pointer') || typeStr.startsWith('touch')) && typeof listener === 'function') {
              const perTarget = listenerMap.get(listener);
              const wrappedListener = perTarget && perTarget.get(this);
              if (wrappedListener) {
                return origRemoveEventListener.call(this, type, wrappedListener, options);
              }
            }
            return origRemoveEventListener.call(this, type, listener, options);
          };

          log('[shapeshift][touch] Pointer/touch event listeners wrapped with timing jitter');
        }
      }
    });
  });
})();
