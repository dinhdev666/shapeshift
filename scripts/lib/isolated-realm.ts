// ShapeShift - the ISOLATED-world hook realm the shape suites share.
//
// `scripts/tests/hooks-mirrors.ts` and `scripts/tests/hooks-shapes.ts` both have
// to run a REAL content/hooks_*.js file inside a fresh node:vm context, because
// what they assert - a descriptor flag, an accessor `name`, a second injection
// that must be a no-op - is invisible to a source grep. Both built the realm,
// loaded the manifest dependencies and drove the installers by hand, so the two
// copies could drift apart and make one suite measure something the other does
// not. The natives stay with each suite: they are the fixture that makes its own
// assertions meaningful.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { loadHookSupport } from './hook-support.ts';
import { loadPatchTracker } from './vm-realm.ts';

/**
 * Build one ISOLATED-shaped realm with the natives the calling suite replaces.
 *
 * Every fixture is defined INSIDE the context on purpose: a realm seeded with
 * host-realm objects hands the hooks the host's own `Object.prototype`, and
 * `Object.getPrototypeOf(navigator)` is then a prototype every later suite in the
 * same process shares. The touch hook defines `maxTouchPoints` on whatever owns
 * it, so a host-realm navigator leaked a getter-only `maxTouchPoints` onto the
 * host's `Object.prototype` and the next suite's `Object.assign(target, {...})`
 * threw "Cannot set property maxTouchPoints of #<Object> which has only a
 * getter". Native shapes, one realm.
 * @returns {object} The vm sandbox, ready for `createContext`.
 */
export function buildRealm () {
  return {
    console: { log: function () { }, error: function () { }, warn: function () { } },
    setTimeout,
    clearTimeout,
    queueMicrotask
  };
}

/**
 * Evaluate the given runtime files into a realm and hand back the installers.
 * @param {object} h - Host harness (`h.read`, `h.BUILD`).
 * @param {object} sandbox - Realm from `buildRealm()`.
 * @param {Array<string>} files - Repo-relative paths, in load order.
 * @param {string} natives - Source of the realm's native fixtures.
 * @returns {object} The realm.
 */
export function loadInto (h, sandbox, files, natives) {
  createContext(sandbox);
  runInContext(natives, sandbox, { filename: 'natives.js' });
  // content/hook_support.js is a manifest dependency of every hook file, so the
  // realm has to carry it before any hook is evaluated.
  loadHookSupport(sandbox);
  runInContext('globalThis.ssHookInstallers = [];', sandbox);
  loadPatchTracker(sandbox);
  runInContext('globalThis.ssStatsTracker = { increment: function () {} };', sandbox);
  for (const file of files) {
    runInContext(readFileSync(join(h.BUILD, file), 'utf8'), sandbox, { filename: file });
  }
  return sandbox;
}

/**
 * Run the installer registered by a file, N times, the way a double injection
 * would.
 * @param {object} sandbox - Realm holding `ssHookInstallers`.
 * @param {string} envLiteral - Source of the `env` object.
 * @param {number} times - How many injections to simulate.
 * @returns {void}
 */
export function install (sandbox, envLiteral, times) {
  const script = 'globalThis.ssHookInstallers.slice().forEach(function (installer) {' +
    ' installer(' + envLiteral + '); });';
  for (let i = 0; i < times; i++) runInContext(script, sandbox, { filename: 'drive-installers.js' });
}
