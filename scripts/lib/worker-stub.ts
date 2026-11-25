// ShapeShift - shared stubs for the suites that execute the service worker.
//
// `scripts/tests/rotation.ts` and `scripts/tests/worker-state.ts` both run the
// real background/service-worker.js inside a node:vm context against a stub
// `chrome`, and both had their own copy of the two helpers that stub needs no
// matter what it is testing: the deep copy a storage area hands out (so a read
// is a snapshot the worker cannot mutate in place, the way chrome.storage
// serializes) and the tick loop that lets the worker's promise chains drain.
//
// The area builders themselves stay in the suites: worker-state.ts injects
// failures through `chrome.runtime.lastError` and the callback form of `set`,
// which rotation.ts deliberately does not model. Only the parts that were
// byte-for-byte identical moved here.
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
 * Let every pending promise chain in the worker settle. All stub calls resolve
 * immediately, so a handful of timer ticks drains the rotation queue and the
 * per-tab stamp queues.
 * @returns {Promise<void>} Resolves after the queues drain.
 */
export async function settle () {
  for (let i = 0; i < 30; i++) await new Promise(function (resolve) { setTimeout(resolve, 1); });
}