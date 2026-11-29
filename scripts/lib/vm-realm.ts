// ShapeShift - shared fake-realm primitives for the node:vm suites.
//
// The suites that run a real content/ file inside a fake window all need the
// same browser-shaped detail: a page can only observe a patched accessor as an
// OWN key of the prototype when the stub it replaced was enumerable, so a realm
// that defines its Navigator members as non-enumerable would make a correct
// patch look like a leak (and the reverse). That flag pair is therefore one
// definition, not four copies.
//
// The patch tracker is the other shared piece: `isPatched`/`markPatched` are
// exactly what makes a second injection a no-op (PROP-15), so a realm that
// stubs them as no-ops cannot fail the assertion it is there for.
import { runInContext } from 'node:vm';

/**
 * Define a prototype accessor the way a browser does: enumerable and
 * configurable, so `Object.keys(Navigator.prototype)` counts it.
 * @param {object} proto - Prototype to define on (e.g. `Navigator.prototype`).
 * @param {string} prop - Member name.
 * @param {Function} getter - Accessor body.
 * @returns {void}
 */
export function defineNav (proto, prop, getter) {
  Object.defineProperty(proto, prop, {
    get: getter, enumerable: true, configurable: true
  });
}

/**
 * Install the stateful `ssStealth` patch tracker into a realm.
 * @param {object} sandbox - Contextified realm.
 * @returns {void}
 */
export function loadPatchTracker (sandbox) {
  runInContext('globalThis.ssStealth = { patched: [], ' +
    'isPatched: function (fn) { return this.patched.indexOf(fn) !== -1; }, ' +
    'markPatched: function (fn) { if (this.patched.indexOf(fn) === -1) this.patched.push(fn); } };',
  sandbox);
}