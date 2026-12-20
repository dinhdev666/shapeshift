// ShapeShift - the one guard that decides which directory a tool may delete.
//
// Two callers recursively replace a directory: `scripts/build.ts` (it swaps the
// package directory) and `compileRuntime()` in `scripts/lib/emit.ts` (it swaps
// the compiled runtime tree). Both used to carry their own idea of what is safe,
// so the protection `build.ts` applied to its own output was bypassed by design
// the moment a caller passed `compileRuntime({ outDir })` - and
// `compileRuntime({ outDir: ROOT })` erases the checkout.
//
// IP-56 / IP-57: the guards live here so both callers share one definition, and
// the definition is deliberately conservative: a name is safe only when the path
// it resolves to is NOT an existing directory, with the single exception of the
// output directory the tool is allowed to own (`dist` for packaging, `build` for
// the compiler). `--out core`, `--out scripts`, `--out .github` and `--out tests`
// all name a directory that exists, so all four are refused - which is the case
// the old string list (`''`, `.`, `..`, absolute, drive letter) never saw.
import { existsSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

/**
 * Is this `--out` value a name the tool may resolve at all?
 *
 * The first, string-only half of the guard. It rejects the shapes that escape the
 * repository or resolve back onto it before any filesystem call happens, so the
 * error can still name the bad value.
 * @param {string} outName - The raw `--out` argument.
 * @returns {boolean} True when the name may be resolved against the root.
 */
export function isSafeOutName (outName) {
  if (outName === '' || outName === '.' || outName === './') return false;
  return !(
    outName.includes('..') ||
    outName.startsWith('/') ||
    outName.startsWith('\\') ||
    /^[a-zA-Z]:/.test(outName)
  );
}

/**
 * May this tool recursively replace the resolved directory `out`?
 *
 * The second, path-based half. ROOT is the repository and BUILD is the compiled
 * runtime tree the package is copied FROM - deleting either takes the tree with
 * it, and neither can be rebuilt by a step that has already deleted its own
 * source. Callers pass RESOLVED paths; the comparison is deliberately not a
 * prefix test, so a sibling like `<root>-old` stays a legal target.
 * @param {string} out - Resolved output directory.
 * @param {string} root - Resolved repository root.
 * @param {string} build - Resolved compiled runtime tree.
 * @returns {boolean} True when the directory may be replaced.
 */
export function isDeletableOut (out, root, build) {
  return out !== root && out !== build;
}

/**
 * May `scripts/build.ts` package into this directory?
 *
 * IP-56: the name guard is a string list and `isDeletableOut` only knows ROOT and
 * BUILD, so `--out core` passed both and reached the recursive `rmSync` - the
 * build survived, the copy succeeded, and the gate went green against a
 * repository whose TypeScript sources were gone.
 *
 * The rule has three outcomes, and the middle one is the reason this predicate
 * is not just a name list:
 *
 *   * `dist` is the package directory, so it is always accepted;
 *   * a directory that does NOT exist is refused - step 3 would `mkdirSync` it
 *     and step 5 would package an empty tree, which is a green build that ships
 *     nothing (the failure this gate reports as "step 5 would package nothing");
 *   * a directory that exists is accepted only when it is a real directory and
 *     lies outside every protected root and outside `dist/`. Protected roots
 *     cover their whole subtree, not just the exact root name: `tests/e2e`,
 *     `ui/shared`, `.git/hooks` and `images/tmp` are all part of the checkout
 *     the build or the repository needs.
 *
 * The source-root list is spelled out here rather than imported from
 * `scripts/lib/emit.ts` because emit.ts imports this file: the dependency runs
 * one way only.
 * @param {string} out - Resolved `--out` target.
 * @param {string} root - Resolved repository root.
 * @returns {boolean} True when the target may be deleted and recreated.
 */
export function isPackageableOut (out, root) {
  const resolved = resolve(out);
  const base = resolve(root);
  if (resolved === base) return false;
  const dist = resolve(join(base, 'dist'));
  if (resolved === dist) {
    return !existsSync(resolved) || statSync(resolved).isDirectory();
  }
  const SOURCE_ROOTS = [
    'core', 'content', 'background', 'popup', 'options',
    'scripts', 'tests', 'images', '_locales', '.github', 'ui',
    'build', 'node_modules',
    // IMPROVEMENTS-T1: `.git` is the one existing directory whose loss the step
    // that deleted it cannot repair and the build never reads, so the old
    // "every other existing directory holds something the build reads" rule
    // accepted it: `--out .git` passed all three guards and `rmSync` erased the
    // repository history before the gate went green over the wreckage.
    '.git'
  ];
  // A relative path that does not climb out of `base` tells us whether the
  // target sits inside a protected subtree. The separator-aware relative form
  // is what keeps `<root>-old` and `tests-old` legal while refusing every
  // descendant of `tests`, `images`, `.git` and the rest.
  const rel = relative(base, resolved);
  const insideBase = rel !== '' && rel !== '..' && !rel.startsWith('..' + sep);
  if (insideBase) {
    const top = rel.split(sep)[0];
    if (top === 'dist' || SOURCE_ROOTS.indexOf(top) !== -1) return false;
  }
  if (!existsSync(resolved)) return false;
  try {
    return statSync(resolved).isDirectory();
  } catch (_) {
    return false;
  }
}

/**
 * May `compileRuntime()` emit into this directory?
 *
 * IP-57: the compiler's recursive delete was unguarded, so the protection
 * `build.ts` applied to its own OUT was bypassed by design. The compiler owns
 * exactly one directory - `build/` - and may create a fresh one; anything else
 * that already exists is a source tree.
 * @param {string} outDir - Caller-supplied output directory.
 * @param {string} root - Repository root the sources are read from.
 * @returns {boolean} True when the directory may be deleted and recreated.
 */
export function isCompilableOut (outDir, root) {
  const resolved = resolve(outDir);
  const base = resolve(root);
  if (resolved === base) return false;
  if (resolved === resolve(join(base, 'build'))) return true;
  return !existsSync(resolved);
}
