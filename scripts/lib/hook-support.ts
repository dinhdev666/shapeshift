// Shared fixture for the suites that execute a real content/hooks_*.js file.
//
// SHAPE-13: every hook runs its install body through `ssHookWrap`, which lives in
// content/hook_support.js and is a manifest dependency of the hook files. A
// fixture that evaluates a hook file therefore has to load that dependency first,
// exactly like the content-script array does. Loading it from one place keeps
// each fixture from stubbing its own copy of the wrapper, which is how the real
// failure-reporting contract and the tested one would drift apart.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInContext } from 'node:vm';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/**
 * Evaluate content/hook_support.js inside a sandbox that has a vm context.
 * @param {object} sandbox - A context created by createContext().
 * @returns {void}
 */
export function loadHookSupport (sandbox) {
  runInContext(readFileSync(join(ROOT, 'build', 'content', 'hook_support.js'), 'utf8'), sandbox, {
    filename: 'hook_support.js'
  });
}
