// ShapeShift - the MAIN-world injector realm the handshake suites share.
//
// `scripts/tests/mainworld.ts`, `scripts/tests/hooks-detection.ts` and
// `scripts/tests/persona.ts` all have to run the REAL content/worker_shim.js
// and content/page_world_injector.js inside a fresh node:vm context, because the
// handshake they assert (SS_INIT_PAGE_HOOKS) is invisible to a source grep: the
// injector rejects any message whose `event.source` is not the contextified
// window, so a stand-in realm silently passes a broken source check.
//
// The three copies were byte-for-byte identical apart from what the caller does
// with the inner global afterwards, so that part is a parameter.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

/**
 * Contextify `sandbox`, load the worker shim and the page-world injector into it
 * and hand back the inner global the injector closed over.
 * @param {string} root - Repository root (the `build/` tree lives under it).
 * @param {object} sandbox - Fake window to contextify; the caller builds it.
 * @param {object} [handlerProto] - Prototype to put on the inner global's chain,
 *   for a suite that models `ontouchstart` as a WindowEventHandlers member.
 * @returns {{sandbox: object, innerGlobal: object}} Realm handles.
 */
export function loadInjectorRealm (root, sandbox, handlerProto?) {
  createContext(sandbox);
  // content/worker_shim.js is injected before the injector in the manifest (it
  // defines globalThis.ssBuildWorkerShim), and the worker block needs it: load
  // the real file rather than a stand-in, so a broken template fails here.
  runInContext(
    readFileSync(join(root, 'build', 'content/worker_shim.js'), 'utf8'),
    sandbox,
    { filename: 'worker_shim.js' }
  );
  runInContext(
    readFileSync(join(root, 'build', 'content/page_world_injector.js'), 'utf8'),
    sandbox,
    { filename: 'page_world_injector.js' }
  );
  // The contextified inner global is NOT the outer sandbox object, and the
  // injector rejects any message whose `event.source` is not `window`.
  const innerGlobal = runInContext('globalThis', sandbox);
  // `ontouchstart` lives on the window's PROTOTYPE CHAIN in a browser (the
  // WindowEventHandlers mixin), which is why `delete window.ontouchstart` is a
  // no-op there. Put it on the contextified global's chain for the same reason -
  // the vm global does not inherit the outer sandbox object's prototype.
  if (handlerProto) Object.setPrototypeOf(innerGlobal, handlerProto);
  return { sandbox: sandbox, innerGlobal: innerGlobal };
}