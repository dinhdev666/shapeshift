// ShapeShift - dependency-free packaging build.
// Usage: node scripts/build.ts [--out dist]
//
// ShapeShift ships as plain JavaScript and is loaded unpacked, so the "build"
// is: strip the TypeScript annotations into build/, check the result with the
// structural gate, then copy that runtime tree into dist/. No bundler, no
// minifier, no runtime dependency.
//
// The emitted `.js` is byte-identical to its `.ts` source apart from the
// removed annotations (see scripts/lib/emit.ts), so the gate's source-text
// checks and the unit suites validate exactly what Chrome loads.
import { cpSync, rmSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileRuntime, ROOT } from './lib/emit.ts';
import { copyAssets } from './lib/assets.ts';

/**
 * Is this `--out` value a name the packaging step may delete and recreate?
 *
 * IMP-01: the guard used to reject `..`, absolute and drive-letter paths only.
 * `.` and `''` slipped through, and `join(ROOT, '.') === ROOT` - so
 * `node --import tsx scripts/build.ts --out .` aimed the recursive `rmSync`
 * below at the working tree and deleted the repository before the self-copy
 * failed. A name that resolves back onto ROOT is therefore refused here, by
 * name, because that is the one check that can still name the bad value in the
 * error message.
 *
 * Exported so scripts/tests/meta.ts can lift this exact text and run it: build.ts
 * is a top-level script and importing it would run a real build.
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
 * May the packaging step recursively replace this directory?
 *
 * The second, independent half of IMP-01: the name guard above is a string list
 * and a later edit can widen it, so the resolved paths are compared immediately
 * before the `rmSync`. ROOT is the repository and BUILD is the compiled runtime
 * tree the package is copied FROM - deleting either takes the tree with it, and
 * neither can be rebuilt by a step that has already deleted its own source.
 * Callers pass RESOLVED paths; the comparison is deliberately not a prefix test,
 * so a sibling like `<root>-old` stays a legal target.
 */
export function isDeletableOut (out, root, build) {
  return out !== root && out !== build;
}

const outArg = process.argv.indexOf('--out');
const outName = outArg !== -1 && process.argv[outArg + 1] ? process.argv[outArg + 1] : 'dist';
// Guard against path traversal / absolute escapes: output must stay in ROOT.
if (!isSafeOutName(outName)) {
  console.error('Refusing --out value that is empty, the project root itself, or outside the project root:', outName);
  process.exit(1);
}
const OUT = join(ROOT, outName);
const BUILD = join(ROOT, 'build');

const DOCS = ['README.md', 'LICENSE', 'CHANGELOG.md'];

function runGate (args) {
  console.log('Running verify gate' + (args.length ? ' (' + args.join(' ') + ')' : '') + '...');
  execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'scripts', 'verify.ts')].concat(args), { stdio: 'inherit' });
}

function main () {
  // 1. Compile the TypeScript sources and assemble the complete runtime tree.
  //    This is the only producer of build/.
  compileRuntime({ root: ROOT, outDir: BUILD });
  copyAssets({ root: ROOT, outDir: BUILD });

  // 2. The gate must pass before anything is packaged. The first pass ignores
  // dist/ freshness: it still holds the previous build, and the structural
  // checks are what we want to validate pre-copy.
  runGate(['--no-dist']);

  // 3. Package.
  //
  // IMP-01 invariant: refuse before the recursive delete even if the name guard
  // above is ever widened. OUT === ROOT destroys the repository and OUT ===
  // BUILD destroys the tree the copy below reads from; both are resolved first
  // so `--out .`, `--out ./` or a symlinked ROOT cannot spell them differently.
  if (!isDeletableOut(resolve(OUT), resolve(ROOT), resolve(BUILD))) {
    console.error('Refusing to replace the project tree or build/:', OUT);
    process.exit(1);
  }
  if (existsSync(OUT)) rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  cpSync(BUILD, OUT, { recursive: true });
  for (const doc of DOCS) {
    const src = join(ROOT, doc);
    if (existsSync(src)) cpSync(src, join(OUT, doc));
  }

  // 4. Second pass now that dist/ has been rewritten: this is what actually
  // enforces "dist/ matches the compiled runtime tree".
  runGate([]);

  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  console.log(`\nBuilt ShapeShift ${manifest.version} -> ${OUT}`);
  console.log('Load it with chrome://extensions -> Developer mode -> Load unpacked.');
}

main();