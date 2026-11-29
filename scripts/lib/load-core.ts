// Load a compiled core module into a sandbox object that plays the role of
// globalThis.
//
// The core files are plain IIFEs that publish onto `globalThis`, so evaluating
// one against a fresh object is how the tooling gets at `ssHashString` and
// friends without a browser. Pass an existing sandbox to stack files that depend
// on each other - `core/config-schema.js` must be loaded before `core/config.js`,
// exactly as manifest.json orders them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Evaluate one compiled core file against a sandbox.
 * @param {string} buildDir - The compiled runtime tree (`<root>/build`).
 * @param {string} relPath - Path relative to that tree, e.g. `core/hash.js`.
 * @param {Record<string, any>} [sandbox] - Receives the module's assignments.
 * @returns {Record<string, any>} The sandbox.
 */
export function loadCore (buildDir: string, relPath: string, sandbox?: Record<string, any>): Record<string, any> {
  const target = sandbox || {};
  const code = readFileSync(join(buildDir, relPath), 'utf8');
  new Function('globalThis', 'chrome', code)(target, undefined);
  return target;
}