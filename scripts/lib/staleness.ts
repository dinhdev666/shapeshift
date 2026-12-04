// ShapeShift - is build/ older than the sources it is emitted from?
//
// IP-58: the only staleness test in the repository lived in `scripts/bench.ts`,
// while `scripts/verify.ts` - the gate that pins about a thousand substrings of
// the emitted text - compared them against whatever `build/` happened to hold.
// Edit a hook, skip the compile, and the gate went green against the previous
// emission: AGENTS.md section 7 says a bare `scripts/verify.ts` "needs a `build/`
// tree and says so", and it only ever said so when the tree was MISSING.
//
// The walk lives here so the benchmark and the gate read one definition: a
// source the gate does not know is a source the gate cannot be stale against.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RUNTIME_DIRS } from './emit.ts';
import { ASSET_FILES } from './assets.ts';

/**
 * The `[source, emitted]` pairs `build/` must hold: every runtime `.ts` file and
 * every asset copied verbatim next to it.
 * @param {string} root - Repository root.
 * @returns {Array<[string, string]>} Repo-relative source and build paths.
 */
export function buildInputs (root) {
  const pairs = [];
  RUNTIME_DIRS.forEach((dir) => {
    const abs = join(root, dir);
    if (!existsSync(abs)) return;
    readdirSync(abs).forEach((entry) => {
      if (!entry.endsWith('.ts') || entry.endsWith('.d.ts')) return;
      const rel = dir + '/' + entry;
      pairs.push([rel, rel.slice(0, -'.ts'.length) + '.js']);
    });
  });
  ASSET_FILES.forEach((rel) => pairs.push([rel, rel]));
  return pairs;
}

/**
 * The `build/` files that are missing, or older than the source they come from.
 * @param {string} root - Repository root.
 * @param {string} build - Compiled runtime tree.
 * @returns {string[]} Emitted paths, in buildInputs() order.
 */
export function staleBuildFiles (root, build) {
  const stale = [];
  buildInputs(root).forEach((pair) => {
    const src = join(root, pair[0]);
    const out = join(build, pair[1]);
    if (!existsSync(src)) return;
    if (!existsSync(out)) { stale.push(pair[1] + ' (missing)'); return; }
    // One millisecond of slack: some filesystems timestamp with 1s granularity
    // and a source written in the same tick as its output is not stale.
    if (statSync(src).mtimeMs > statSync(out).mtimeMs + 1) stale.push(pair[1]);
  });
  return stale;
}