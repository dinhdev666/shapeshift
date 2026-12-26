// ShapeShift - dependency-free packaging build.
// Usage: node scripts/build.ts [--out dist] [--zip]
//
// ShapeShift ships as plain JavaScript and is loaded unpacked, so the "build"
// is: strip the TypeScript annotations into build/, check the result with the
// structural gate, then copy that runtime tree into dist/. No bundler, no
// minifier, no runtime dependency.
//
// The emitted `.js` is byte-identical to its `.ts` source apart from the
// removed annotations (see scripts/lib/emit.ts), so the gate's source-text
// checks and the unit suites validate exactly what Chrome loads.
//
// `--zip` additionally packages dist/ into a reproducible archive for the Web
// Store upload (IP-74). The archive is written beside dist/, never inside it, so
// the dist/ freshness check cannot see a file the build did not copy.
import { cpSync, rmSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileRuntime, ROOT } from './lib/emit.ts';
import { copyAssets } from './lib/assets.ts';
import { isSafeOutName, isDeletableOut, isPackageableOut } from './lib/out-guard.ts';
import { writeZip } from './lib/zip.ts';

const outArg = process.argv.indexOf('--out');
const outName = outArg !== -1 && process.argv[outArg + 1] ? process.argv[outArg + 1] : 'dist';
// Guard against path traversal / absolute escapes: output must stay in ROOT.
if (!isSafeOutName(outName)) {
  console.error('Refusing --out value that is empty, the project root itself, or outside the project root:', outName);
  process.exit(1);
}
const OUT = join(ROOT, outName);
const BUILD = join(ROOT, 'build');
// IP-56: `--out core`, `--out scripts`, `--out tests`, `--out .github` and
// `--out images` are names the string guard above accepts, and the recursive
// delete below would have removed the sources the build reads - while `build/`
// survived, the copy succeeded and the gate went green. An output directory that
// already exists must be dist/ itself, and a directory that does not exist yet is
// refused too (step 5 would package nothing); anything else is refused here,
// before the gate runs, so a typo cannot leave a green build behind it.
if (!isPackageableOut(OUT, ROOT)) {
  console.error('Refusing --out value that is not dist/ or an existing non-source directory:', outName);
  process.exit(1);
}

const DOCS = ['README.md', 'LICENSE'];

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
  runGate(['--out', outName]);

  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  console.log(`\nBuilt ShapeShift ${manifest.version} -> ${OUT}`);

  // 5. IP-74: the reproducible archive, written after the gate so a red build
  //    never leaves an archive behind that looks shippable.
  if (process.argv.indexOf('--zip') !== -1) {
    const zipPath = join(ROOT, 'shapeshift-' + manifest.version + '.zip');
    const written = writeZip(OUT, zipPath);
    console.log('Packaged ' + written.entries + ' entries (' + written.bytes + ' bytes) -> ' + written.outFile);
  }

  console.log('Load it with chrome://extensions -> Developer mode -> Load unpacked.');
}

main();
