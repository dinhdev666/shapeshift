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
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileRuntime, ROOT } from './lib/emit.ts';
import { copyAssets } from './lib/assets.ts';

const outArg = process.argv.indexOf('--out');
const outName = outArg !== -1 && process.argv[outArg + 1] ? process.argv[outArg + 1] : 'dist';
// Guard against path traversal / absolute escapes: output must stay in ROOT.
if (outName.includes('..') || outName.startsWith('/') || outName.startsWith('\\') || /^[a-zA-Z]:/.test(outName)) {
  console.error('Refusing --out path outside the project root:', outName);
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