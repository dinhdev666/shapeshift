// Sensor and performance API protection.
// Protects battery, performance memory, and other sensor APIs.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installSensorsHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'sensors';
    installSensorsHooks.surface = SURFACE;
    if (!env || !env.config?.enableSensorProtection) return;
    // P0: memory/downlink getters used the streaming `noise()` helper, so every
    // read of performance.memory returned a different value and the "jitter"
    // drifted without bound - a trivial oracle. Key each field on (seed, field,
    // base) so repeated reads agree, exactly like the MAIN world does.
    const sensorSeed = (env.seed >>> 0) || 0;
    const hashString = globalThis.ssHashString;
    const fieldNoise = (field, scale) => {
      if (!hashString) return 0;
      // Round 6 (J): MAIN keys battery on ':battery' and the heap triple on
      // ':ml' / ':mt' / ':mu'. Hashing ':sensor:<field>:<base>' here meant the two
      // worlds reported different battery levels and heap sizes for one
      // identity, so the key is now passed in whole.
      const h = hashString(sensorSeed + ':' + field);
      return ((h / 4294967296) - 0.5) * scale;
    };
    const { config } = env;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    // GAP-06: a native Navigator method is an enumerable data property of
    // Navigator.prototype, never an own property of `navigator`. Assigning
    // `navigator.getBattery = ...` left the page with
    // `Object.getOwnPropertyNames(navigator) === ['getBattery','getGamepads']`
    // and the real prototype method still callable. Define on the prototype and
    // fall back to the instance only if that throws, so a frozen prototype can
    // never make the protection vanish silently.
    //
    // PROP-15 (GAP-85): the function actually installed is now returned, so the
    // caller can mark THAT. Marking the captured native (as every caller below
    // used to) left the installed wrapper unmarked, so a second injection saw
    // "not patched" and stacked a second wrapper over the first - two
    // `sensorReads` per call and one more layer per injection. The
    // hooks_media.js pattern is guard-and-mark-the-installed-value.
    // IP-28: the prototype define copies the flags off the member it replaces
    // instead of asserting `enumerable: true`. Chromium's Navigator methods are
    // enumerable, writable and configurable, so the copy is the same shape for
    // every member that exists - and a member that does NOT exist keeps the
    // non-enumerable new-shim shape rather than gaining a name `Object.keys`
    // would show.
    //
    // IP-29: the instance fallback no longer invents an own data property. A
    // real `navigator` owns nothing at all, so an own `getBattery` was readable
    // through `Object.getOwnPropertyNames(navigator)` on the one path a frozen
    // prototype takes. When the prototype cannot be patched the native is left
    // in place and `null` is returned, which every caller already treats as
    // "nothing installed" and therefore does not mark.
    function defineNavMethod (name, fn) {
      const proto = Object.getPrototypeOf(navigator) || navigator;
      const nativeDesc = Object.getOwnPropertyDescriptor(proto, name);
      try {
        Object.defineProperty(proto, name, {
          value: fn,
          writable: nativeDesc ? nativeDesc.writable : true,
          enumerable: nativeDesc ? nativeDesc.enumerable : false,
          configurable: true
        });
        if (proto[name] === fn) return fn;
      } catch (_) { /* leave the native in place */ }
      return null;
    }
    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'sensors');

    // Battery API protection
    safeWrap(() => {
      if (!navigator.getBattery) return;

      // PROP-15 (GAP-85): guard on what was INSTALLED and mark what was
      // installed. The old code tested - and marked - the captured native, so
      // the guard never held: a second injection stacked a second wrapper and
      // every `getBattery()` counted two `sensorReads`.
      if (globalThis.ssStealth && globalThis.ssStealth.isPatched(navigator.getBattery)) return;

      const origGetBattery = navigator.getBattery;
      const spoofedGetBattery = async function () {
        // Track statistics
        globalThis.ssHookTrack('sensorReads');

        globalThis.ssJitter();

        const battery = await origGetBattery.call(this);

        // Return a Proxy over the real BatteryManager so the brand, prototype,
        // event-target identity and the other listeners stay intact. A plain
        // object literal failed `instanceof BatteryManager` and dropped every
        // property this file did not enumerate by hand.
        const spoofedLevel = Math.max(0.5, Math.min(1.0, 0.75 + fieldNoise('battery', 0.1)));
        // P1 2.6: chargingTime/dischargingTime used to be hard-coded to
        // 0 / Infinity regardless of the real state, which contradicted the
        // chargingchange and levelchange events this proxy still forwards
        // from the real BatteryManager. Derive both from the real charging
        // flag so the whole picture stays coherent.
        const realCharging = battery.charging === true;
        const realDischargingTime = battery.dischargingTime;
        const spoofedChargingTime = realCharging ? 0 : Infinity;
        const spoofedDischargingTime = realCharging
          ? Infinity
          : (typeof realDischargingTime === 'number' && isFinite(realDischargingTime) && realDischargingTime > 0
            ? realDischargingTime
            : Infinity);
        // IP-22: the bound member is cached per property name, and the read is
        // forwarded against the TARGET rather than the receiver. A fresh
        // `.bind(target)` per read made `battery.addEventListener ===
        // battery.addEventListener` false, where a native object keeps one
        // stable member per name; forwarding against the receiver handed the
        // Proxy to a native accessor, which raises Illegal invocation.
        const batteryBoundMembers = new Map();
        // BUG-34: forwarding listeners to the real BatteryManager delivered an
        // event whose target/currentTarget was the REAL battery, so a
        // levelchange handler read the real level through `this`/`event.target`.
        // Wrap every listener shape (function and {handleEvent}) so the event
        // it sees has this proxy as target/currentTarget and the spoofed
        // fields; removal maps back to the wrapper actually registered.
        const batteryListenerMap = new WeakMap();
        const BATTERY_ON_HANDLERS = [
          'onchargingchange', 'onlevelchange', 'onchargingtimechange', 'ondischargingtimechange'
        ];
        const batteryOnHandlers = new Map();
        let spoofedBattery = null;

        const wrapBatteryEvent = (event) => {
          if (!event || (typeof event !== 'object' && typeof event !== 'function')) return event;
          try {
            return new Proxy(event, {
              get (t, prop) {
                if (prop === 'target' || prop === 'currentTarget') return spoofedBattery;
                if (prop === 'level') return spoofedLevel;
                if (prop === 'chargingTime') return spoofedChargingTime;
                if (prop === 'dischargingTime') return spoofedDischargingTime;
                const v = t[prop];
                return typeof v === 'function' ? v.bind(t) : v;
              }
            });
          } catch (_) {
            return event;
          }
        };
        const wrapBatteryListener = (listener) => {
          if (typeof listener === 'function') {
            let wrapped = batteryListenerMap.get(listener);
            if (wrapped) return wrapped;
            wrapped = function (event) {
              return listener.call(spoofedBattery, wrapBatteryEvent(event));
            };
            batteryListenerMap.set(listener, wrapped);
            return wrapped;
          }
          if (listener && typeof listener === 'object' &&
              typeof listener.handleEvent === 'function') {
            let wrapped = batteryListenerMap.get(listener);
            if (wrapped) return wrapped;
            wrapped = {
              handleEvent: function (event) {
                return listener.handleEvent.call(listener, wrapBatteryEvent(event));
              }
            };
            batteryListenerMap.set(listener, wrapped);
            return wrapped;
          }
          return listener;
        };
        const batteryAddEventListener = function addEventListener (type, listener) {
          const args = Array.prototype.slice.call(arguments);
          if (args.length > 1) args[1] = wrapBatteryListener(listener);
          return battery.addEventListener.apply(battery, args);
        };
        const batteryRemoveEventListener = function removeEventListener (type, listener) {
          const args = Array.prototype.slice.call(arguments);
          if (args.length > 1) args[1] = batteryListenerMap.get(listener) || listener;
          return battery.removeEventListener.apply(battery, args);
        };
        const batteryAddListener = function addListener (listener) {
          return battery.addListener(wrapBatteryListener(listener));
        };
        const batteryRemoveListener = function removeListener (listener) {
          return battery.removeListener(batteryListenerMap.get(listener) || listener);
        };

        spoofedBattery = new Proxy(battery, {
          get (target, prop) {
            if (prop === 'level') return spoofedLevel;
            if (prop === 'chargingTime') return spoofedChargingTime;
            if (prop === 'dischargingTime') return spoofedDischargingTime;
            if (prop === 'addEventListener') return batteryAddEventListener;
            if (prop === 'removeEventListener') return batteryRemoveEventListener;
            if (prop === 'addListener') return batteryAddListener;
            if (prop === 'removeListener') return batteryRemoveListener;
            if (typeof prop === 'string' && BATTERY_ON_HANDLERS.indexOf(prop) !== -1) {
              if (batteryOnHandlers.has(prop)) return batteryOnHandlers.get(prop);
              return Reflect.get(target, prop, target);
            }
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            let bound = batteryBoundMembers.get(prop);
            if (!bound) {
              bound = value.bind(target);
              batteryBoundMembers.set(prop, bound);
            }
            return bound;
          },
          set (target, prop, value) {
            if (typeof prop === 'string' && BATTERY_ON_HANDLERS.indexOf(prop) !== -1) {
              batteryOnHandlers.set(prop, value);
              // Register a wrapper with the native accessor so a fired event
              // reaches the page handler with this proxy and the spoofed event.
              try {
                target[prop] = typeof value === 'function'
                  ? function (event) { return value.call(spoofedBattery, wrapBatteryEvent(event)); }
                  : value;
              } catch (_) { /* a locked accessor: the page still reads the stored handler */ }
              return true;
            }
            return Reflect.set(target, prop, value, target);
          }
        });

        log('[shapeshift][sensors] Battery API spoofed, level:', spoofedLevel.toFixed(2));
        return spoofedBattery;
      };

      const installedGetBattery = defineNavMethod('getBattery', spoofedGetBattery);
      if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedGetBattery);
      // R3-11: `defineNavMethod` answers null when the prototype could not be
      // patched (a frozen or locked Navigator), which leaves the real battery in
      // place. The installer still returned normally, so `sensors` counted as
      // installed while nothing was spoofed - report it on the shared channel
      // instead of logging "hooked" over a no-op.
      if (!installedGetBattery) {
        safeWrap(() => { throw new Error('getBattery could not be installed'); });
        log('[shapeshift][sensors] Battery API left native: getBattery is not configurable');
      } else {
        log('[shapeshift][sensors] Battery API hooked');
      }
    });

    // Performance memory protection
    safeWrap(() => {
      if (!performance.memory) return;

      const origMemory = performance.memory;
      const baseUsed = origMemory.usedJSHeapSize || 10000000;
      const baseLimit = origMemory.jsHeapSizeLimit || 2172649472;

      // Add noise to memory values.
      //
      // IMP-21: a Proxy over the NATIVE object, not a fresh literal. The
      // literal owned three enumerable accessors where a real PerformanceMemory
      // owns nothing, so `Object.keys(performance.memory)` answered
      // ['jsHeapSizeLimit', 'totalJSHeapSize', 'usedJSHeapSize'] and
      // `getOwnPropertyNames` answered the same three - two one-line tells on
      // top of a prototype that was Object.prototype instead of
      // PerformanceMemory.prototype. The target keeps the native prototype and
      // the native own-property list (empty); `ownKeys` answers [] so both
      // `Object.keys` and `Object.getOwnPropertyNames` stay empty, and `get`
      // answers the noised triple.
      const noisedMemory = new Proxy(origMemory, {
        get (target, prop) {
          if (prop === 'jsHeapSizeLimit') {
            globalThis.ssJitter();
            return Math.floor(baseLimit + fieldNoise('ml', baseLimit * 0.05));
          }
          if (prop === 'totalJSHeapSize') {
            globalThis.ssJitter();
            return Math.floor(baseUsed * 1.5 + fieldNoise('mt', baseUsed * 0.1));
          }
          if (prop === 'usedJSHeapSize') {
            globalThis.ssJitter();
            return Math.floor(baseUsed + fieldNoise('mu', baseUsed * 0.1));
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
        ownKeys () {
          return [];
        }
      });

      // GAP-06: `memory` is an enumerable accessor on Performance.prototype
      // natively, not an own property of `performance`. Defining it on the
      // instance left `Object.getOwnPropertyNames(performance)` naming this
      // extension and kept the native getter readable.
      // BUG-05: the MAIN copy counts a `performance.memory` READ as
      // `sensorReads` - `bumpStat('sensorReads')` sits on the PATTERN
      // `memory` accessor in page_world_injector.js, one bump per read of the
      // object, not one per field of the triple. This world returned the same
      // shaped values without counting anything, so the two halves of one
      // README-listed surface disagreed about whether it had been read. Count on
      // the accessor itself, through the shared guard, so the category matches
      // MAIN and the count matches the number of reads the page made.
      const readMemory = () => {
        globalThis.ssHookTrack('sensorReads');
        return noisedMemory;
      };
      try {
        const perfProto = Object.getPrototypeOf(performance) || performance;
        try {
          Object.defineProperty(perfProto, 'memory', {
            get: readMemory,
            enumerable: true,
            configurable: true
          });
        } catch (_) {
          Object.defineProperty(performance, 'memory', {
            get: readMemory,
            enumerable: false,
            configurable: true
          });
        }
        log('[shapeshift][sensors] performance.memory hooked');
      } catch (_) {
        // May fail in some browsers
      }
    });

    // FEAT-7: performance.measureUserAgentSpecificMemory() is the modern
    // replacement for the deprecated performance.memory getter. It returns a
    // Promise<{ bytes, breakdown, callable }> and is available in Chrome 91+.
    // The page can read `bytes` directly, so the MAIN world owns the patch;
    // the ISOLATED copy mirrors it for the self-test report.
    safeWrap(() => {
      if (typeof performance.measureUserAgentSpecificMemory !== 'function') return;
      // PROP-15 (GAP-85): same rule as the two methods above - a second
      // injection must not wrap the first wrapper again.
      if (globalThis.ssStealth && globalThis.ssStealth.isPatched(performance.measureUserAgentSpecificMemory)) return;

      const origMeasureMem = performance.measureUserAgentSpecificMemory;
      const baseBytes = performance.memory ? (performance.memory.usedJSHeapSize || 10000000) : 10000000;
      const memBytesNoise = Math.floor(baseBytes * 0.1);

      // BUG-35: scale nested `bytes` fields by the same ratio as the total,
      // rounding nested values and assigning the top-level breakdown rounding
      // leftover so its entries still sum to exactly the reported bytes.
      function scaleNestedBytes (value, ratio) {
        if (Array.isArray(value)) return value.map(function (item) { return scaleNestedBytes(item, ratio); });
        if (!value || typeof value !== 'object') return value;
        const copy = Object.assign({}, value);
        const keys = Object.keys(copy);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const held = copy[key];
          if (key === 'bytes' && typeof held === 'number' && isFinite(held)) {
            copy[key] = Math.round(held * ratio);
          } else if (held && typeof held === 'object') {
            copy[key] = scaleNestedBytes(held, ratio);
          }
        }
        return copy;
      }
      function scaleMemoryBreakdown (breakdown, target) {
        if (!Array.isArray(breakdown) || breakdown.length === 0) return breakdown;
        let total = 0;
        const entries = [];
        for (let i = 0; i < breakdown.length; i++) {
          const entry = breakdown[i];
          if (entry && typeof entry === 'object' && typeof entry.bytes === 'number' &&
              isFinite(entry.bytes) && entry.bytes > 0) {
            total += entry.bytes;
            entries.push({ index: i, exact: 0, value: 0, frac: 0 });
          }
        }
        if (!(total > 0)) return breakdown;
        const ratio = target / total;
        let floorSum = 0;
        for (let i = 0; i < entries.length; i++) {
          const entry = breakdown[entries[i].index];
          const exact = entry.bytes * ratio;
          const floor = Math.floor(exact);
          entries[i].exact = exact;
          entries[i].value = floor;
          entries[i].frac = exact - floor;
          floorSum += floor;
        }
        let residual = target - floorSum;
        const order = entries.slice().sort(function (a, b) {
          return (b.frac - a.frac) || (a.index - b.index);
        });
        let guard = 0;
        while (residual !== 0 && order.length > 0 && guard < 100000) {
          const count = Math.min(Math.abs(residual), order.length);
          for (let i = 0; i < count; i++) {
            const part = residual > 0
              ? order[i]
              : order[order.length - 1 - i];
            part.value += residual > 0 ? 1 : -1;
          }
          residual -= residual > 0 ? count : -count;
          guard++;
        }
        const assigned = new Map();
        for (let i = 0; i < entries.length; i++) assigned.set(entries[i].index, entries[i].value);
        const out = new Array(breakdown.length);
        for (let i = 0; i < breakdown.length; i++) {
          const entry = breakdown[i];
          if (!entry || typeof entry !== 'object') { out[i] = entry; continue; }
          const copy = scaleNestedBytes(entry, ratio);
          if (assigned.has(i)) copy.bytes = assigned.get(i);
          out[i] = copy;
        }
        return out;
      }

      const spoofedMeasureMem = function () {
        globalThis.ssJitter();
        // PROP-18: this was an unguarded `ssStatsTracker.increment()` inside a
        // function the page calls on demand, so with the tracker absent (an
        // early bootstrap return, a stripped test realm) the patched API threw
        // a TypeError instead of returning a memory report. ssHookTrack carries
        // that guard now.
        globalThis.ssHookTrack('sensorReads');
        return origMeasureMem.call(this).then(function (result) {
          if (!result || typeof result !== 'object') return result;
          const noiseHash = hashString ? hashString(sensorSeed + ':membytes:' + baseBytes) : 0;
          const perturbedBytes = Math.max(0, result.bytes + ((noiseHash / 4294967296) - 0.5) * memBytesNoise * 2);
          const target = Math.floor(perturbedBytes);
          // BUG-35: copy the native record, preserve every key it carried, and
          // scale the breakdown so summing it still gives the total.
          const out = Object.assign({}, result);
          out.bytes = target;
          if (Array.isArray(result.breakdown)) {
            out.breakdown = scaleMemoryBreakdown(result.breakdown, target);
          } else if (result.breakdown === undefined) {
            out.breakdown = [];
          }
          if (!Object.prototype.hasOwnProperty.call(result, 'callable')) out.callable = result.callable;
          return out;
        });
      };

      // PROP-18: native `measureUserAgentSpecificMemory` is a method of
      // `Performance.prototype`, never an own property of the `performance`
      // instance - so defining it on the instance put an own name on an object
      // real Chrome reports as owning nothing (one
      // `Object.getOwnPropertyNames(performance)` away from naming the
      // extension), and the native prototype method stayed callable beside it.
      // It also omitted `writable: true`, so the code that replaced a writable
      // method left a read-only one behind. Define on the prototype, copy the
      // flags of the descriptor being replaced, and fall back to the instance
      // only if the prototype is frozen.
      const perfTarget = Object.getPrototypeOf(performance) || performance;
      const nativeDesc = Object.getOwnPropertyDescriptor(perfTarget, 'measureUserAgentSpecificMemory') ||
        Object.getOwnPropertyDescriptor(performance, 'measureUserAgentSpecificMemory');
      const installedDesc = {
        value: spoofedMeasureMem,
        writable: true,
        enumerable: nativeDesc ? nativeDesc.enumerable === true : true,
        configurable: true
      };
      let installedMeasure = false;
      try {
        Object.defineProperty(perfTarget, 'measureUserAgentSpecificMemory', installedDesc);
        installedMeasure = perfTarget.measureUserAgentSpecificMemory === spoofedMeasureMem;
      } catch (_) { installedMeasure = false; }
      if (!installedMeasure) {
        Object.defineProperty(performance, 'measureUserAgentSpecificMemory', {
          value: spoofedMeasureMem, writable: true, enumerable: false, configurable: true
        });
        installedMeasure = performance.measureUserAgentSpecificMemory === spoofedMeasureMem;
      }
      if (installedMeasure && globalThis.ssStealth) globalThis.ssStealth.markPatched(spoofedMeasureMem);
      log('[shapeshift][sensors] performance.measureUserAgentSpecificMemory hooked');
    });

    // P1 2.4: performance.now() jittering was removed entirely. It ran in the
    // ISOLATED world, where the page never observes it - so it protected
    // nothing. Porting it to the MAIN world would be worse than useless: a
    // +/-0.05 ms zero-mean offset is far below the resolution a timing attack
    // needs to defeat (and a detector can average it away over a few hundred
    // samples), while it actively corrupts performance.now() deltas for
    // legitimate pages - animation frames, benchmark harnesses, RUM beacons.
    // the wall-clock is deliberately not hooked either: it is coarsened by the
    // browser and patching it breaks every clock on the page.

    // Connection API protection (network information)
    safeWrap(() => {
      if (!navigator.connection && !navigator.mozConnection && !navigator.webkitConnection) return;

      const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (!connection) return;

      // ORACLE-15: `effectiveType` is a closed enum in Chrome
      // (`slow-2g|2g|3g|4g`) and this table carried `wifi` twice, which no
      // browser has ever reported - one `['slow-2g','2g','3g','4g'].includes(t)`
      // check named the extension. Each entry now carries the downlink/rtt pair
      // Chrome derives that type FROM, so the three reported values cannot
      // contradict each other. This table MUST stay identical to
      // CONNECTION_PROFILES in page_world_injector.js.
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
      // P0: the streaming PRNG made the advertised connection type change on
      // every load of the same origin, and it disagreed with the MAIN world
      // (which keys on the seed). Derive the pick from the shared hash instead.
      const connSeed = (env.seed >>> 0) || 0;
      const connHash = globalThis.ssHashString
        ? globalThis.ssHashString(connSeed + ':conn')
        : connSeed;
      // IP-35: the live table is the one core/shared-tables.js publishes on
      // `globalThis.ssSharedTables`, so this world and the MAIN-world copy index
      // ONE list instead of two hand-kept duplicates. The literal above stays
      // as the fallback, so a missing module degrades to today's values.
      //
      // The read is SHAPE-GUARDED: this table's entries are
      // `{type, downlink, rtt}` and a differently-shaped shared list would make
      // `spoofedType` undefined, so an entry that does not carry `type` and a
      // numeric `downlink` is ignored rather than indexed.
      const sharedTables = globalThis.ssSharedTables;
      const sharedProfiles = sharedTables && sharedTables.connectionProfiles;
      const connectionProfiles =
        (sharedProfiles && sharedProfiles.length &&
          sharedProfiles[0] && typeof sharedProfiles[0].type === 'string' &&
          typeof sharedProfiles[0].downlink === 'number')
          ? sharedProfiles
          : CONNECTION_PROFILES;
      const connectionProfile = connectionProfiles[connHash % connectionProfiles.length];
      const spoofedType = connectionProfile.type;
      const spoofedDownlink = connectionProfile.downlink;
      const spoofedRtt = connectionProfile.rtt;

      // GAP-06: the three getters used to land on the INSTANCE, so
      // `Object.getOwnPropertyNames(navigator.connection)` answered
      // ['effectiveType','downlink','rtt'] where a real NetworkInformation owns
      // nothing - and the native prototype getters stayed live, so
      // `getOwnPropertyDescriptor(NetworkInformation.prototype,'downlink').get
      // .call(connection)` still read the host's real value. Measured natively:
      // all three are enumerable accessors on NetworkInformation.prototype.
      const connProto = Object.getPrototypeOf(connection) || connection;
      // One wrapper per getter: define on the prototype, and fall back to the
      // instance only if that throws (a frozen prototype must never mean the
      // protection silently disappears).
      const defineConnGetter = (key, getter) => {
        try {
          Object.defineProperty(connProto, key, {
            get: getter, enumerable: true, configurable: true
          });
          if (connection[key] !== undefined) return;
        } catch (_) { /* fall through to the instance */ }
        Object.defineProperty(connection, key, {
          get: getter, enumerable: false, configurable: true
        });
      };
      try {
        defineConnGetter('effectiveType', () => {
          globalThis.ssJitter();
          return spoofedType;
        });

        defineConnGetter('downlink', () => {
          globalThis.ssJitter();
          return spoofedDownlink;
        });

        // ORACLE-15: rtt was left real, so a spoofed `4g` shipped beside the
        // HOST's round-trip time. Same record as the other two.
        defineConnGetter('rtt', () => {
          globalThis.ssJitter();
          return spoofedRtt;
        });

        log(`[shapeshift][sensors] Connection API hooked, type: ${spoofedType}`);
      } catch (_) {
        // May fail in some browsers
      }
    });

    // Keyboard layout detection via KeyboardEvent
    //
    // PROP-14: `KeyboardEvent.prototype.getModifierState` is deliberately left
    // native - in the ISOLATED world page script reads its own copy of the
    // prototype and can never observe a wrapper, and the answer is
    // `event`-derived and already correct, so there is nothing to spoof. Same
    // shape as content/hooks_geolocation.js: the label and the failure channel
    // stay, and no surface is pretended into shape.

    // Gamepad API protection
    safeWrap(() => {
      if (!navigator.getGamepads) return;

      // PROP-15 (GAP-85): guard on the installed wrapper, not on the native it
      // replaced - see the battery block above for the whole story.
      if (globalThis.ssStealth && globalThis.ssStealth.isPatched(navigator.getGamepads)) return;

      const origGetGamepads = navigator.getGamepads;
      // GAP-07: this world answered `[]` while the MAIN copy answered a
      // four-null list, and every shipping Chrome answers an array of N
      // nulls (measured: 8 slots on Chromium 156) with `Array.isArray` true.
      // `.length` is part of that contract, so both the shape and the length
      // have to come from the platform: call the original and null the
      // entries. A hard-coded 4 was wrong on any build with a different slot
      // count, and `[]` was wrong on every build.
      const spoofedGetGamepads = function () {
        globalThis.ssJitter();

        const gamepads = origGetGamepads.call(this);
        if (config.sensors?.hideGamepads === false) return gamepads;

        // Null the entries in place: the native object is a plain Array (not
        // a Gamepad[]), so this keeps `.length`, `Array.isArray` and the
        // prototype while hiding every connected device.
        const hidden = gamepads && typeof gamepads.length === 'number'
          ? gamepads.slice()
          : [];
        for (let i = 0; i < hidden.length; i++) hidden[i] = null;
        return hidden;
      };

      const installedGetGamepads = defineNavMethod('getGamepads', spoofedGetGamepads);
      if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedGetGamepads);
      // R3-11: same rule as the battery block above - a null answer means the
      // real gamepad list is still readable, so the surface must not report
      // itself as installed.
      if (!installedGetGamepads) {
        safeWrap(() => { throw new Error('getGamepads could not be installed'); });
        log('[shapeshift][sensors] Gamepad API left native: getGamepads is not configurable');
      } else {
        log('[shapeshift][sensors] Gamepad API hooked');
      }
    });

    // Plugin enumeration (legacy, but still used).
    // ORACLE-16: an EMPTY PluginArray beside a Chrome UA is a one-line oracle -
    // every shipping desktop Chrome exposes the same five PDF entries. This
    // block used to report length 0. It now answers the real five from a table,
    // with the native prototypes (so `instanceof Plugin` still holds), zero own
    // keys on each entry (a real Plugin/MimeType reports none) and hoisted
    // accessor functions (ORACLE-13: `plugins.item === plugins.item` is true
    // natively and was false when a fresh closure was returned per read).
    // The tables MUST stay identical to page_world_injector.js.
    safeWrap(() => {
      try {
        const realPlugins = navigator.plugins;
        const realMimeTypes = navigator.mimeTypes;
        // IP-35: both lists come from the shared table when the module is
        // present, so the MAIN-world copy and this one cannot drift. The
        // literals stay as the fallback.
        const sharedTables = globalThis.ssSharedTables;
        const PDF_PLUGIN_NAMES =
          (sharedTables && sharedTables.pdfPluginNames) || [
            'PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer',
            'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'
          ];
        const PDF_MIME_TYPES =
          (sharedTables && sharedTables.pdfMimeTypes) || [
            { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
            { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' }
          ];
        // Same fallback as page_world_injector.js: without it, a host whose
        // plugin list reads empty makes `entry instanceof Plugin` false for
        // every entry, which is a louder oracle than the empty list.
        const pluginProto = (realPlugins && realPlugins.length && realPlugins[0])
          ? Object.getPrototypeOf(realPlugins[0])
          : (globalThis.Plugin && globalThis.Plugin.prototype) || null;
        const mimeProto = (realMimeTypes && realMimeTypes.length && realMimeTypes[0])
          ? Object.getPrototypeOf(realMimeTypes[0])
          : (globalThis.MimeType && globalThis.MimeType.prototype) || null;

        const dictView = (values, proto) => new Proxy(proto ? Object.create(proto) : {}, {
          get (t, prop) {
            return Object.prototype.hasOwnProperty.call(values, prop)
              ? values[prop] : Reflect.get(t, prop, t);
          },
          has (t, prop) {
            return Object.prototype.hasOwnProperty.call(values, prop) || prop in t;
          },
          ownKeys () { return []; },
          getOwnPropertyDescriptor () { return undefined; }
        });

        const makeIndexedView = (entries, names, tag, target) => {
          const item = function item (index) {
            const i = Number(index);
            return Number.isInteger(i) && i >= 0 && i < entries.length ? entries[i] : null;
          };
          const namedItem = function namedItem (name) {
            const i = names.indexOf(String(name));
            return i === -1 ? null : entries[i];
          };
          const values = function values () { return entries[Symbol.iterator](); };
          const keys = function keys () { return entries.keys(); };
          const forEach = function forEach (callback, thisArg) {
            for (let i = 0; i < entries.length; i++) callback.call(thisArg, entries[i], i);
          };
          return new Proxy(target || {}, {
            get (t, prop) {
              if (prop === 'length') return entries.length;
              if (prop === 'item') return item;
              if (prop === 'namedItem') return namedItem;
              if (prop === Symbol.iterator || prop === 'values') return values;
              if (prop === 'keys') return keys;
              if (prop === 'forEach') return forEach;
              if (prop === Symbol.toStringTag) return tag;
              if (typeof prop === 'string') {
                if (/^\d+$/.test(prop)) {
                  const i = Number(prop);
                  return i < entries.length ? entries[i] : undefined;
                }
                const byName = names.indexOf(prop);
                if (byName !== -1) return entries[byName];
              }
              const v = Reflect.get(t, prop, t);
              return typeof v === 'function' ? v.bind(t) : v;
            },
            has (t, prop) {
              if (prop === 'length' || prop === 'item' || prop === 'namedItem') return true;
              if (typeof prop === 'string') {
                if (/^\d+$/.test(prop)) return Number(prop) < entries.length;
                if (names.indexOf(prop) !== -1) return true;
              }
              return prop in t;
            },
            ownKeys () { return entries.map((_, i) => String(i)); },
            getOwnPropertyDescriptor (_t, prop) {
              if (typeof prop === 'string' && /^\d+$/.test(prop) && Number(prop) < entries.length) {
                return { value: entries[Number(prop)], writable: false, enumerable: true, configurable: true };
              }
              return undefined;
            }
          });
        };

        const pdfMimeValues = PDF_MIME_TYPES.map((spec) => ({
          type: spec.type,
          suffixes: spec.suffixes,
          description: spec.description,
          enabledPlugin: null
        }));
        const pdfMimeEntries = pdfMimeValues.map((values) => dictView(values, mimeProto));
        const pluginEntries = PDF_PLUGIN_NAMES.map((name) => {
          const values = {
            name: name,
            filename: 'internal-pdf-viewer',
            description: 'Portable Document Format',
            length: pdfMimeEntries.length
          };
          const item = function item (index) {
            const n = Number(index);
            return Number.isInteger(n) && n >= 0 && n < pdfMimeEntries.length ? pdfMimeEntries[n] : null;
          };
          const namedItem = function namedItem (type) {
            const n = PDF_MIME_TYPES.map((m) => m.type).indexOf(String(type));
            return n === -1 ? null : pdfMimeEntries[n];
          };
          const iterate = function values () { return pdfMimeEntries[Symbol.iterator](); };
          return new Proxy(pluginProto ? Object.create(pluginProto) : {}, {
            get (t, prop) {
              if (Object.prototype.hasOwnProperty.call(values, prop)) return values[prop];
              if (prop === 'item') return item;
              if (prop === 'namedItem') return namedItem;
              if (prop === Symbol.iterator) return iterate;
              if (prop === Symbol.toStringTag) return 'Plugin';
              if (typeof prop === 'string' && /^\d+$/.test(prop)) {
                const n = Number(prop);
                if (n < pdfMimeEntries.length) return pdfMimeEntries[n];
              }
              const v = Reflect.get(t, prop, t);
              return typeof v === 'function' ? v.bind(t) : v;
            },
            has (t, prop) {
              return Object.prototype.hasOwnProperty.call(values, prop) || prop in t;
            },
            ownKeys () { return []; },
            getOwnPropertyDescriptor () { return undefined; }
          });
        });
        pdfMimeValues.forEach((values) => { values.enabledPlugin = pluginEntries[0]; });

        const emptyPlugins = makeIndexedView(
          pluginEntries, PDF_PLUGIN_NAMES, 'PluginArray', realPlugins);
        const emptyMimeTypes = makeIndexedView(
          pdfMimeEntries, PDF_MIME_TYPES.map((m) => m.type), 'MimeTypeArray', realMimeTypes);

        // P1 5.3 (own-property leak): defining these getters on the navigator
        // INSTANCE put plugins/mimeTypes into Object.getOwnPropertyNames(
        // navigator), which real Chrome never does - both are accessors on
        // Navigator.prototype. Patch the prototype so the instance's own
        // property list stays empty.
        //
        // P-9: both are ENUMERABLE accessors on Navigator.prototype in
        // Chromium, so the flag is copied off the descriptor being replaced
        // instead of hard-coded to false - the literal deleted the two names
        // from `Object.keys(Navigator.prototype)` (AGENTS.md §3 rule 5).
        const navTarget = Object.getPrototypeOf(navigator) || navigator;
        const nativePlugins = Object.getOwnPropertyDescriptor(navTarget, 'plugins');
        const nativeMimeTypes = Object.getOwnPropertyDescriptor(navTarget, 'mimeTypes');
        // IMP-34: this block was guarded by try/catch alone, so a second
        // content-script run redefined both accessors and stacked another pair
        // of proxies. Guard on the object that is actually patched - the
        // installed `plugins` view - and mark it, so the second run is a no-op.
        if (globalThis.ssStealth && globalThis.ssStealth.isPatched(navTarget.plugins)) return;
        // BUG-05 (label): both are NAVIGATOR-surface reads, so they are counted
        // under `navigatorReads` - the label the surface actually has - and not
        // under `sensorReads`, which inflated the sensor number. The MAIN copy
        // counts them the same way now, so the two worlds agree on the category
        // as well as the value.
        Object.defineProperty(navTarget, 'plugins', {
          get: () => { globalThis.ssHookTrack('navigatorReads'); return emptyPlugins; },
          enumerable: nativePlugins ? nativePlugins.enumerable : false,
          configurable: true
        });
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(emptyPlugins);
        Object.defineProperty(navTarget, 'mimeTypes', {
          get: () => { globalThis.ssHookTrack('navigatorReads'); return emptyMimeTypes; },
          enumerable: nativeMimeTypes ? nativeMimeTypes.enumerable : false,
          configurable: true
        });

        log('[shapeshift][sensors] Plugins/mimeTypes hidden');
      } catch (_) {
        // May fail if already defined
      }
    });
  });
})();
