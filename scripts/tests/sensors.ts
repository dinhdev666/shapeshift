// ISOLATED-world sensor hooks: where the patched properties LAND.
//
// GAP-06: battery, gamepads, `performance.memory` and the three connection
// fields are prototype members natively - a real Navigator owns nothing, a real
// NetworkInformation owns nothing, and `memory` is an enumerable accessor on
// Performance.prototype. The hooks used to assign onto the instances, so
// `Object.getOwnPropertyNames(navigator)` listed this extension and the native
// prototype getters still answered the host's real downlink/rtt.
//
// GAP-07: `getGamepads()` answered `[]` here and a four-null array in the MAIN
// world, while every shipping Chrome answers an array of N nulls (8 slots on
// Chromium 156). The length is part of the contract the page reads.
import { createContext, runInContext } from 'node:vm';
import { loadHookSupport } from '../lib/hook-support.ts';
import { loadPatchTracker } from '../lib/vm-realm.ts';
import { SEED } from '../lib/fixtures.ts';

export const name = 'sensor hooks (ISOLATED)';


function buildRealm () {
  function Navigator () {}
  function NetworkInformation () {}
  function Performance () {}

  // Native shapes: the connection fields are enumerable accessors on the
  // prototype, `getBattery`/`getGamepads` are enumerable data methods on
  // Navigator.prototype, and `memory` is an enumerable accessor on
  // Performance.prototype.
  const connProto = NetworkInformation.prototype;
  ['effectiveType', 'downlink', 'rtt'].forEach((key) => {
    Object.defineProperty(connProto, key, {
      get: function () {
        if (key === 'effectiveType') return '4g';
        if (key === 'downlink') return 9.5;
        return 25;
      },
      enumerable: true,
      configurable: true
    });
  });
  // PROP-18: the modern memory API is a method of Performance.prototype natively
  // (a writable, enumerable data property) - never an own property of the
  // `performance` instance, which is what the shim used to add.
  Object.defineProperty(Performance.prototype, 'measureUserAgentSpecificMemory', {
    value: function () {
      // BUG-35: a breakdown plus an extra native key, so the hook's scaling and
      // key preservation are observable.
      return Promise.resolve({
        bytes: 12345678,
        breakdown: [
          { bytes: 10000000, types: ['JavaScript'], attribution: [{ url: '', scope: 'Window' }] },
          { bytes: 2345678, types: ['DOM'], attribution: [{ url: '', scope: 'Window', nested: { bytes: 500000 } }] }
        ],
        callable: false,
        extraNativeKey: 'kept'
      });
    },
    writable: true, enumerable: true, configurable: true
  });
  // PROP-14: `getModifierState` is a documented no-op in this world now, so the
  // realm has to carry the native method for the hooks to leave alone.
  function KeyboardEvent () {}
  Object.defineProperty(KeyboardEvent.prototype, 'getModifierState', {
    value: function (key) { return key === 'NumLock'; },
    writable: true, enumerable: true, configurable: true
  });
  Object.defineProperty(Performance.prototype, 'memory', {
    get: function () {
      return { jsHeapSizeLimit: 4294705152, totalJSHeapSize: 30000000, usedJSHeapSize: 20000000 };
    },
    enumerable: true,
    configurable: true
  });
  Object.defineProperty(Navigator.prototype, 'getBattery', {
    value: function () {
      // BUG-34: a real BatteryManager is an EventTarget. The fixture keeps the
      // listener list and can fire an event, so the hook's wrapped target and
      // on* delivery are observable instead of assumed.
      var listeners = [];
      function battery () {}
      var manager = {
        charging: true, chargingTime: 0, dischargingTime: Infinity, level: 0.98,
        onchargingchange: null, onlevelchange: null,
        onchargingtimechange: null, ondischargingtimechange: null,
        __listeners: listeners,
        addEventListener (type, listener, options) { listeners.push([type, listener, options]); },
        removeEventListener (type, listener) {
          for (var i = 0; i < listeners.length; i++) {
            if (listeners[i][0] === type && listeners[i][1] === listener) { listeners.splice(i, 1); return; }
          }
        },
        addListener (listener) { listeners.push(['change', listener, undefined]); },
        removeListener (listener) {
          for (var i = 0; i < listeners.length; i++) {
            if (listeners[i][1] === listener) { listeners.splice(i, 1); return; }
          }
        },
        __fire (type) {
          var event = { type: type, target: this, currentTarget: this, level: 0.98 };
          listeners.slice().forEach(function (entry) {
            if (entry[0] !== type) return;
            var listener = entry[1];
            if (typeof listener === 'function') listener.call(this, event);
            else if (listener && typeof listener.handleEvent === 'function') {
              listener.handleEvent.call(listener, event);
            }
          }, this);
          var handler = this['on' + type];
          if (typeof handler === 'function') handler.call(this, event);
        }
      };
      return Promise.resolve(manager);
    },
    writable: true, enumerable: true, configurable: true
  });
  const SLOTS = 8;                        // Chromium 156 answers eight nulls
  Object.defineProperty(Navigator.prototype, 'getGamepads', {
    value: function () {
      const list = [];
      for (let i = 0; i < SLOTS; i++) list.push(null);
      return list;
    },
    writable: true, enumerable: true, configurable: true
  });

  // Native `navigator.connection` is an accessor on Navigator.prototype, and a
  // real Navigator instance owns nothing at all - the realm has to model that or
  // the "no own properties" assertions would fail for the wrong reason.
  const connection = new NetworkInformation();
  Object.defineProperty(Navigator.prototype, 'connection', {
    get: function () { return connection; },
    enumerable: true,
    configurable: true
  });
  const navigator = new Navigator();
  const performance = new Performance();

  const sandbox: Record<string, any> = {
    Navigator, NetworkInformation, Performance, KeyboardEvent,
    navigator, performance, connection,
    console: { log: () => {}, error: () => {}, warn: () => {} },
    setTimeout, clearTimeout, queueMicrotask,
    Promise, Object, Array, Math, Number, String, JSON, Date, Error, Infinity
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  return sandbox;
}

/**
 * Run the sensor assertions.
 * @param {{assert: Function, section: Function, read: Function}} h - Host harness.
 * @returns {Promise<void>}
 */
export async function run (h) {
  h.section(name);

  /**
   * Build one sensor realm with the real hook file already evaluated.
   * @param {string} hashString - Source of the `ssHashString` the realm gets.
   * @returns {object} The contextified sandbox.
   */
  function buildSensorRealm (hashString) {
    const sandbox = buildRealm();
    createContext(sandbox);
    runInContext('globalThis.ssHookInstallers = [];', sandbox);
    loadPatchTracker(sandbox);
    // BUG-05 needs both categories: `performance.memory` must land on
    // sensorReads and `navigator.plugins` on navigatorReads, and the assertion
    // is the DIFFERENCE between them.
    runInContext('globalThis.ssSensorReads = 0; globalThis.ssNavigatorReads = 0;', sandbox);
    runInContext('globalThis.ssStatsTracker = { increment: function (category) { ' +
      'if (category === "sensorReads") globalThis.ssSensorReads++; ' +
      'if (category === "navigatorReads") globalThis.ssNavigatorReads++; } };', sandbox);
    runInContext('globalThis.ssHashString = ' + hashString + ';', sandbox);
    loadHookSupport(sandbox);
    runInContext(h.read('content/hooks_sensors.js'), sandbox, {
      filename: 'hooks_sensors.js'
    });
    return sandbox;
  }

  // FNV-1a, identical to core/hash.js, so the per-surface noise is live rather
  // than the `noise()` fallback.
  const FNV = 'function (s) { var h = 2166136261; ' +
    'for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); ' +
    'h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; }';
  const sandbox = buildSensorRealm(FNV);
  // GAP-54: capture the navigator/navigator-prototype property lists BEFORE the
  // installer runs, so "the hooks change nothing they are not supposed to" can be
  // asserted as a real before/after difference. The old form of that assertion
  // was `Object.getOwnPropertyNames(navProto).length >= 0`, which is true for
  // every possible object (and for a string, a number and undefined as well), so
  // the check it was meant to be could not fail.
  const navOwnBefore = runInContext(
    'Object.getOwnPropertyNames(navigator).join(",")', sandbox);
  const navProtoBefore = runInContext(
    'Object.getOwnPropertyNames(Object.getPrototypeOf(navigator)).join(",")', sandbox);
  const modifierBefore = runInContext('KeyboardEvent.prototype.getModifierState', sandbox);
  const installerCount = runInContext('globalThis.ssHookInstallers.length', sandbox);
  h.assert('GAP-06: hooks_sensors registers exactly one installer',
    installerCount === 1, 'installers=' + installerCount);

  runInContext(
    'globalThis.ssHookInstallers[0]({ seed: ' + SEED + ', config: {' +
    ' debug: false, enableSensorProtection: true, sensors: { hideGamepads: true } } })',
    sandbox
  );

  const conn = runInContext('navigator.connection', sandbox);

  // --- GAP-06: nothing on the instances -----------------------------------
  h.assert('GAP-06: navigator owns no properties after the hooks',
    runInContext('Object.getOwnPropertyNames(navigator).length', sandbox) === 0,
    'navigator owns ' +
      JSON.stringify(runInContext('Object.getOwnPropertyNames(navigator)', sandbox)));
  // GAP-54: the literal invariant the tautology stood in for. Every sensor hook
  // REPLACES an existing Navigator.prototype member, so the prototype's own
  // property list is unchanged - with one documented exception: the fake realm
  // has no plugins/mimeTypes, which real Chromium exposes as accessors on
  // Navigator.prototype, so the hook installs them there. Pin the whole list, so
  // any hook that starts defining a NEW name on the prototype fails this line.
  const navProtoAfter = runInContext(
    'Object.getOwnPropertyNames(Object.getPrototypeOf(navigator)).join(",")', sandbox);
  h.assert('GAP-54: Navigator.prototype keeps its own names plus the two accessors the realm lacks',
    navProtoAfter === 'constructor,getBattery,getGamepads,connection,plugins,mimeTypes',
    'before=' + navProtoBefore + ' after=' + navProtoAfter);
  h.assert('GAP-54: the navigator instance gained no own property either',
    runInContext('Object.getOwnPropertyNames(navigator).join(",")', sandbox) === navOwnBefore,
    'before=' + navOwnBefore);
  h.assert('GAP-06: the connection object owns no properties',
    runInContext('Object.getOwnPropertyNames(navigator.connection).length', sandbox) === 0,
    'connection owns ' +
      JSON.stringify(runInContext('Object.getOwnPropertyNames(navigator.connection)', sandbox)));
  h.assert('GAP-06: performance owns no properties',
    runInContext('Object.getOwnPropertyNames(performance).length', sandbox) === 0,
    'performance owns ' +
      JSON.stringify(runInContext('Object.getOwnPropertyNames(performance)', sandbox)));

  // --- GAP-06: the values are spoofed, and the native getter is replaced ---
  const spoofedType = runInContext('navigator.connection.effectiveType', sandbox);
  const spoofedDownlink = runInContext('navigator.connection.downlink', sandbox);
  const spoofedRtt = runInContext('navigator.connection.rtt', sandbox);
  const connDesc = runInContext(
    "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator.connection), 'downlink')",
    sandbox
  );
  h.assert('GAP-06: the connection values come from the profile table',
    spoofedType !== '4g' || spoofedDownlink !== 9.5 || spoofedRtt !== 25,
    'the host values survived: ' + spoofedType + '/' + spoofedDownlink + '/' + spoofedRtt);
  h.assert('GAP-06: the prototype accessor now answers the spoofed value',
    !!connDesc && connDesc.enumerable === true &&
    connDesc.get.call(conn) === spoofedDownlink,
    'the native prototype getter still reports the host downlink');
  const memDesc = runInContext(
    "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(performance), 'memory')",
    sandbox
  );
  h.assert('GAP-06: performance.memory is an enumerable prototype accessor',
    !!memDesc && memDesc.enumerable === true && typeof memDesc.get === 'function',
    'memory was left on the instance or lost its native flags');
  h.assert('GAP-06: the memory triple is noised',
    runInContext('performance.memory.usedJSHeapSize', sandbox) !== 20000000,
    'the heap size was reported verbatim');

  // --- BUG-05: the two read counters name the surface they belong to -------
  // The ISOLATED copy of `performance.memory` returned the same shaped triple
  // as the MAIN world without counting anything, while the MAIN copy counts a
  // read of the object as `sensorReads` (`page_world_injector.js`, the `memory`
  // accessor). One README-listed surface, two answers about whether it had been
  // read. Separately, `navigator.plugins`/`mimeTypes` are NAVIGATOR-surface
  // reads and must not inflate the sensor number.
  {
    const before = runInContext(
      '({ sensor: globalThis.ssSensorReads, navigator: globalThis.ssNavigatorReads })', sandbox);
    runInContext('performance.memory.usedJSHeapSize', sandbox);
    const afterMemory = runInContext(
      '({ sensor: globalThis.ssSensorReads, navigator: globalThis.ssNavigatorReads })', sandbox);
    h.assert('BUG-05: a performance.memory read is counted as a sensor read',
      afterMemory.sensor === before.sensor + 1 && afterMemory.navigator === before.navigator,
      'sensorReads ' + before.sensor + ' -> ' + afterMemory.sensor +
      ', navigatorReads ' + before.navigator + ' -> ' + afterMemory.navigator);

    runInContext('navigator.plugins.length + navigator.mimeTypes.length', sandbox);
    const afterPlugins = runInContext(
      '({ sensor: globalThis.ssSensorReads, navigator: globalThis.ssNavigatorReads })', sandbox);
    h.assert('BUG-05: a navigator.plugins read is counted as a navigator read, not a sensor read',
      afterPlugins.navigator === afterMemory.navigator + 2 &&
      afterPlugins.sensor === afterMemory.sensor,
      'navigatorReads ' + afterMemory.navigator + ' -> ' + afterPlugins.navigator +
      ', sensorReads ' + afterMemory.sensor + ' -> ' + afterPlugins.sensor);
  }
  h.assert('GAP-06: getBattery/getGamepads live on Navigator.prototype',
    runInContext(
      "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), 'getBattery').enumerable",
      sandbox
    ) === true &&
    runInContext(
      "typeof Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), 'getGamepads').value",
      sandbox
    ) === 'function',
    'a method landed on the instance or lost its native flags');

  // --- GAP-07: the gamepad list keeps the platform's shape ----------------
  const pads = runInContext('navigator.getGamepads()', sandbox);
  h.assert('GAP-07: hidden gamepads keep the native slot count',
    Array.isArray(pads) && pads.length === 8,
    'getGamepads() answered ' + JSON.stringify(pads));
  h.assert('GAP-07: every slot is null',
    pads.every((pad) => pad === null),
    'a device survived the hook');
  const battery = await runInContext('navigator.getBattery()', sandbox);
  h.assert('GAP-06: getBattery still answers a spoofed level through the prototype',
    !!battery && typeof battery.level === 'number' && battery.level !== 0.98,
    'level was ' + (battery && battery.level));

  // BUG-34: listeners and on* handlers observe THIS proxy, not the real
  // BatteryManager, and the event's level is the spoofed one.
  const batteryEvents = await runInContext(`(function () {
    return navigator.getBattery().then(function (b) {
      var seen = null;
      var objectSeen = null;
      var handlerSeen = null;
      var options = { once: true };
      function listener (event) {
        seen = {
          self: this === b,
          target: event.target === b,
          currentTarget: event.currentTarget === b,
          level: event.target.level,
          eventLevel: event.level
        };
      }
      b.addEventListener('levelchange', listener, options);
      var stored = b.__listeners[b.__listeners.length - 1];
      b.__fire('levelchange');
      b.removeEventListener('levelchange', listener, options);
      var objectListener = { handleEvent: function (event) {
        objectSeen = {
          self: this === objectListener,
          target: event.target === b,
          level: event.target.level
        };
      } };
      b.addEventListener('levelchange', objectListener);
      b.__fire('levelchange');
      b.removeEventListener('levelchange', objectListener);
      b.onlevelchange = function (event) {
        handlerSeen = {
          self: this === b,
          target: event.target === b,
          level: event.target.level,
          reading: b.level
        };
      };
      var readBack = b.onlevelchange;
      b.__fire('levelchange');
      b.onlevelchange = null;
      return {
        seen: seen,
        objectSeen: objectSeen,
        handlerSeen: handlerSeen,
        optionsSame: stored[2] === options,
        storedType: stored[0],
        remaining: b.__listeners.length,
        readBack: typeof readBack === 'function',
        level: b.level
      };
    });
  })()`, sandbox);
  h.assert('BUG-34: a battery listener observes the proxy as this/target/currentTarget',
    batteryEvents.seen && batteryEvents.seen.self && batteryEvents.seen.target &&
    batteryEvents.seen.currentTarget &&
    batteryEvents.seen.level === batteryEvents.level &&
    batteryEvents.seen.level !== 0.98 &&
    batteryEvents.seen.eventLevel === batteryEvents.level,
    JSON.stringify(batteryEvents.seen));
  h.assert('BUG-34: addEventListener keeps the options object verbatim and remove unmaps it',
    batteryEvents.optionsSame === true && batteryEvents.storedType === 'levelchange' &&
    batteryEvents.remaining === 0,
    JSON.stringify(batteryEvents));
  h.assert('BUG-34: {handleEvent} listeners are wrapped and receive the spoofed target',
    batteryEvents.objectSeen && batteryEvents.objectSeen.self &&
    batteryEvents.objectSeen.target &&
    batteryEvents.objectSeen.level === batteryEvents.level,
    JSON.stringify(batteryEvents.objectSeen));
  h.assert('BUG-34: on* handler properties deliver the proxy and read back the handler',
    batteryEvents.handlerSeen && batteryEvents.handlerSeen.self &&
    batteryEvents.handlerSeen.target &&
    batteryEvents.handlerSeen.level === batteryEvents.level &&
    batteryEvents.handlerSeen.reading === batteryEvents.level &&
    batteryEvents.readBack === true,
    JSON.stringify(batteryEvents.handlerSeen));

  // --- PROP-14: getModifierState is left native ----------------------------
  // The keyboard block used to replace `KeyboardEvent.prototype.getModifierState`
  // with a jitter-only wrapper - in the ISOLATED world, where page script reads
  // its own prototype and can never see it. It still logged "hooked" and counted
  // as an installed surface, so a protection the page can measurably lack was
  // advertised. There is nothing to spoof in a modifier state: the answer is
  // derived from the event the page already holds.
  h.assert('PROP-14: KeyboardEvent.getModifierState is still the native function',
    runInContext('KeyboardEvent.prototype.getModifierState', sandbox) === modifierBefore,
    'the prototype method was replaced by a pass-through wrapper');
  h.assert('PROP-14: the dead modifier patch is not reported as installed',
    runInContext('globalThis.ssStealth.patched.indexOf(KeyboardEvent.prototype.getModifierState)', sandbox) === -1,
    'the no-op patch was still marked as an installed hook');
  h.assert('PROP-14: getModifierState still answers what the event says',
    runInContext("new KeyboardEvent().getModifierState('NumLock')", sandbox) === true,
    'the native answer changed');

  // --- PROP-18: the memory shim replaces the prototype method --------------
  const memApiDesc = runInContext(
    "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(performance), 'measureUserAgentSpecificMemory')",
    sandbox
  );
  h.assert('PROP-18: the memory shim lands on Performance.prototype, not the instance',
    !!memApiDesc && typeof memApiDesc.value === 'function' &&
    runInContext('Object.getOwnPropertyNames(performance).length', sandbox) === 0,
    'the shim added an own property to the performance instance');
  h.assert('PROP-18: the replaced method keeps the native flags, including writable',
    !!memApiDesc && memApiDesc.writable === true && memApiDesc.enumerable === true &&
    memApiDesc.configurable === true,
    JSON.stringify({ writable: memApiDesc && memApiDesc.writable, enumerable: memApiDesc && memApiDesc.enumerable,
      configurable: memApiDesc && memApiDesc.configurable }));
  const measured = await runInContext('performance.measureUserAgentSpecificMemory()', sandbox);
  h.assert('PROP-18: the shim still noises the reported bytes',
    !!measured && typeof measured.bytes === 'number' && measured.bytes !== 12345678,
    'bytes=' + (measured && measured.bytes));

  // BUG-35: the breakdown is scaled with the total, so summing it still agrees
  // and the nested byte counts no longer recover the real values.
  const breakdownBytes = Array.isArray(measured.breakdown)
    ? measured.breakdown.reduce((sum, entry) => sum + entry.bytes, 0)
    : -1;
  const ratio = measured.bytes / 12345678;
  h.assert('BUG-35: the memory breakdown sums to the perturbed total',
    breakdownBytes === measured.bytes && measured.breakdown.length === 2 &&
    measured.breakdown.every((entry) => Number.isInteger(entry.bytes)),
    'sum=' + breakdownBytes + ' total=' + measured.bytes);
  h.assert('BUG-35: nested breakdown bytes are scaled by the same ratio and native keys survive',
    measured.breakdown[1].attribution[0].nested.bytes === Math.round(500000 * ratio) &&
    measured.extraNativeKey === 'kept' && measured.callable === false,
    'nested=' + measured.breakdown[1].attribution[0].nested.bytes + ' ratio=' + ratio +
    ' extra=' + measured.extraNativeKey);

  // The increment inside the patched function used to be unguarded, so a realm
  // without the tracker (an early bootstrap return, the diagnostic page) threw a
  // TypeError instead of answering a memory report.
  runInContext('globalThis.ssStatsTracker = undefined;', sandbox);
  let noTrackerError = null;
  let noTrackerResult = null;
  try {
    noTrackerResult = await runInContext('performance.measureUserAgentSpecificMemory()', sandbox);
  } catch (e) {
    noTrackerError = e;
  }
  h.assert('PROP-18: the shim answers with no statistics tracker in scope',
    !noTrackerError && !!noTrackerResult && typeof noTrackerResult.bytes === 'number',
    'the patched API threw ' + (noTrackerError && noTrackerError.message));
  runInContext('globalThis.ssStatsTracker = { increment: function () {} };', sandbox);

  // --- PROP-15: a second injection does not stack a second wrapper ---------
  // The guards tested (and marked) the CAPTURED native, so they could never hold:
  // the installed wrapper was unmarked, and every injection stacked one more
  // layer - two `sensorReads` per call, and one more layer per injection.
  const twice = buildSensorRealm('function () { return 1; }');
  const installTwice = 'globalThis.ssHookInstallers[0]({ seed: ' + SEED + ', config: {' +
    ' debug: false, enableSensorProtection: true, sensors: { hideGamepads: true } } });';
  runInContext(installTwice, twice);
  const batteryFirst = runInContext('navigator.getBattery', twice);
  const gamepadsFirst = runInContext('navigator.getGamepads', twice);
  runInContext(installTwice, twice);
  h.assert('PROP-15: a second injection does not wrap getBattery again',
    runInContext('navigator.getBattery', twice) === batteryFirst,
    'the second injection installed a different getBattery');
  h.assert('PROP-15: a second injection does not wrap getGamepads again',
    runInContext('navigator.getGamepads', twice) === gamepadsFirst,
    'the second injection installed a different getGamepads');
  // BUG-05 put a counter on the `performance.memory` accessor, and the
  // assertions above read the triple several times, so the total is no longer
  // "0 before this block". Measure the DELTA around the battery read instead:
  // the property under test is exactly one increment per call, however many
  // reads preceded it.
  const sensorReadsBefore = runInContext('globalThis.ssSensorReads', twice);
  await runInContext('navigator.getBattery()', twice);
  runInContext('navigator.getGamepads()', twice);
  h.assert('PROP-15: one battery read is still counted once after two injections',
    runInContext('globalThis.ssSensorReads', twice) === sensorReadsBefore + 1,
    'the read was counted ' + (runInContext('globalThis.ssSensorReads', twice) - sensorReadsBefore) +
    ' times (' + sensorReadsBefore + ' -> ' + runInContext('globalThis.ssSensorReads', twice) + ')');
  h.assert('PROP-15: the installed wrapper is the value that is marked as patched',
    runInContext('globalThis.ssStealth.isPatched(navigator.getBattery)', twice) === true &&
    runInContext('globalThis.ssStealth.isPatched(navigator.getGamepads)', twice) === true,
    'the guard marks the native it replaced instead of the wrapper it installed');
}
