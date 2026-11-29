// ShapeShift - shared stubs for the suites that execute the service worker.
//
// `scripts/tests/rotation.ts` and `scripts/tests/worker-state.ts` both run the
// real background/service-worker.js inside a node:vm context against a stub
// `chrome`, and both had their own copy of the storage area that stub needs no
// matter what it is testing: the deep copy a read hands out (so a read is a
// snapshot the worker cannot mutate in place, the way chrome.storage
// serializes), the call hook a test uses to interleave with an awaited call, and
// the tick loop that lets the worker's promise chains drain.
//
// The area is one builder with optional failure controls: worker-state.ts passes
// the stub `chrome.runtime` and drives `failNext` / `failMode` / `failOn` plus
// the callback form of `set`, while rotation.ts passes neither and so keeps the
// plain promise-only area it always had.

/**
 * Deep copy for a storage stub, so a read hands out a snapshot the worker
 * cannot mutate in place (chrome.storage serializes its values the same way).
 * @param {unknown} value - Value to copy.
 * @returns {unknown} Structured clone of `value`.
 */
export function clone (value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * Build one chrome.storage area backed by a plain object.
 * @param {object} [seed] - Initial contents.
 * @param {object} [runtime] - The stub `chrome.runtime` of the same sandbox, so
 *   a callback-form failure can be reported through `lastError` like Chrome
 *   does. Omit it for an area that cannot fail.
 * @returns {object} Area stub with get/set/remove/clear, a `store` view and the
 *   `failNext` / `failMode` / `failOn` failure controls.
 */
export function makeArea (seed?, runtime?): any {
  const store = Object.create(null);
  if (seed) Object.keys(seed).forEach(function (key) { store[key] = clone(seed[key]); });
  const api = {
    store: store,
    // Number of upcoming calls that must fail: `failOn` picks the operation
    // ('any' unless a test needs to fail only the write, because a failing read
    // would abort the path before it ever reached the write under test).
    failNext: 0,
    failMode: 'promise',
    failOn: 'any',
    // Test hook: observe or interleave with a call at a precise point.
    onCall: null,
    async get (keys) {
      if (api.onCall) api.onCall('get', keys);
      if (api.failNext > 0 && api.failMode === 'promise' && (api.failOn === 'any' || api.failOn === 'get')) {
        api.failNext -= 1;
        throw new Error('stub storage failure');
      }
      if (keys === null || keys === undefined) return clone(store);
      const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(keys));
      const out = {};
      for (let i = 0; i < list.length; i++) {
        if (Object.prototype.hasOwnProperty.call(store, list[i])) out[list[i]] = clone(store[list[i]]);
      }
      return out;
    },
    set (items, callback) {
      const keys = Object.keys(items);
      if (api.onCall) api.onCall('set', keys, items);
      if (api.failNext > 0 && (api.failOn === 'any' || api.failOn === 'set')) {
        api.failNext -= 1;
        if (typeof callback === 'function') {
          // Callback form: Chrome reports the failure through runtime.lastError
          // for the duration of the callback, which is exactly what the worker's
          // P-4 checks look at.
          if (runtime) runtime.lastError = { message: 'stub storage failure' };
          callback();
          if (runtime) runtime.lastError = undefined;
          return undefined;
        }
        return Promise.reject(new Error('stub storage failure'));
      }
      for (let i = 0; i < keys.length; i++) store[keys[i]] = clone(items[keys[i]]);
      if (typeof callback === 'function') { callback(); return undefined; }
      return Promise.resolve();
    },
    async remove (keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      if (api.onCall) api.onCall('remove', list);
      if (api.failNext > 0 && api.failMode === 'promise') {
        api.failNext -= 1;
        throw new Error('stub storage failure');
      }
      for (let i = 0; i < list.length; i++) delete store[list[i]];
    },
    async clear () {
      Object.keys(store).forEach(function (key) { delete store[key]; });
    }
  };
  return api;
}

/**
 * Let every pending promise chain in the worker settle. All stub calls resolve
 * immediately, so a handful of timer ticks drains the rotation queue and the
 * per-tab stamp queues.
 * @returns {Promise<void>} Resolves after the queues drain.
 */
export async function settle () {
  for (let i = 0; i < 30; i++) await new Promise(function (resolve) { setTimeout(resolve, 1); });
}