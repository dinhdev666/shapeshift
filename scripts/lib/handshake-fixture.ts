// Shared handshake fixture for the suites that run content/page_world_injector.js
// in a fake realm and drive its real `SS_INIT_PAGE_HOOKS` message.
//
// GAP-01: the injector refuses a payload that does not carry every top-level
// boolean the real config has, because `sanitizeConfig({})` answers `{}` (truthy)
// and an empty handshake used to consume the one-shot latch while installing
// nothing. The key list is therefore read from the injector itself instead of
// being repeated in each suite: a boolean added to the injector cannot silently
// leave a fixture that no longer matches what `content/bootstrap.js` posts.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export const INJECTOR_BOOLEAN_KEYS = (function () {
  const src = readFileSync(join(ROOT, 'build', 'content/page_world_injector.js'), 'utf8');
  const start = src.indexOf('const CONFIG_BOOLEAN_KEYS');
  const end = src.indexOf('];', start);
  if (start === -1 || end === -1) {
    throw new Error('CONFIG_BOOLEAN_KEYS is missing from the injector');
  }
  return Array.from(src.slice(start, end).matchAll(/'([A-Za-z][A-Za-z0-9]*)'/g),
    (match) => match[1]);
})();

/**
 * Build a handshake-shaped config: every injector boolean present (default
 * `false`, the implicit default a partial fixture used to have) plus the
 * overrides the caller needs.
 * @param {object} [overrides] - Config keys for this realm.
 * @returns {object} A complete config payload.
 */
export function completeConfig (overrides?: Record<string, any>): Record<string, any> {
  const config = {};
  INJECTOR_BOOLEAN_KEYS.forEach((key) => { config[key] = false; });
  return Object.assign(config, overrides || {});
}

/**
 * A synchronous `MessagePort` pair standing in for a transferred
 * `MessageChannel`.
 *
 * IMP-16 moved the MAIN<->ISOLATED bridge onto a transferred port, so a realm
 * has to hand one over. The stub keeps the two properties every handshake suite
 * relies on: `postMessage` delivers SYNCHRONOUSLY (a suite drives a handshake
 * and asserts on the install in the same tick), and the ends are
 * indistinguishable from the page's point of view - there is no name for either
 * one.
 *
 * Shared here rather than repeated per suite: `scripts/test.ts` carried one
 * copy and `scripts/tests/mainworld.ts` another (it re-exports the shared one
 * for `scripts/tests/persona.ts` and `scripts/tests/hooks-detection.ts`).
 * @returns {{local: any, remote: any}} This world's end and the MAIN end.
 */
export function makePortPair (): { local: any; remote: any } {
  const make = () => ({
    onmessage: null,
    postMessage: null,
    close () { this.onmessage = null; }
  });
  const local = make();
  const remote = make();
  local.postMessage = (data) => { if (remote.onmessage) remote.onmessage({ data }); };
  remote.postMessage = (data) => { if (local.onmessage) local.onmessage({ data }); };
  return { local, remote };
}


/**
 * B01: compute the keyed SHA-256 proof the ISOLATED bootstrap attaches to the
 * MAIN-world config delivery. Mirrors core/trust.ts.
 * @param {{config?: object, seed?: unknown}} payload - Delivered payload.
 * @returns {string} Hex proof.
 */
export function mainConfigProof (payload: { config?: Record<string, unknown>; seed?: unknown }): string {
  function canonicalJson (value: unknown): string | undefined {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return '[' + value.map((entry) => {
        const encoded = canonicalJson(entry);
        return encoded === undefined ? 'null' : encoded;
      }).join(',') + ']';
    }
    const object = value as Record<string, unknown>;
    const entries: string[] = [];
    Object.keys(object).sort().forEach((key) => {
      const encoded = canonicalJson(object[key]);
      if (encoded !== undefined) entries.push(JSON.stringify(key) + ':' + encoded);
    });
    return '{' + entries.join(',') + '}';
  }
  const body = canonicalJson({ config: (payload && payload.config) || {},
    seed: payload ? payload.seed : undefined });
  return createHash('sha256')
    .update('ss-main-config-v1:7f3c9a2e5b814d06a91e6c2f4d8b7305|' + body, 'utf8')
    .digest('hex');
}
