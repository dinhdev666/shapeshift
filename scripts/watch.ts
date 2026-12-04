// P9: Development watch mode for ShapeShift.
//
// Watches the runtime tree (core/, content/, background/, popup/, options/,
// manifest.json, _locales/, images/) for changes and rebuilds dist/ on
// debounce. Run `pnpm run dev` during development to avoid manually
// reloading the extension on every edit.
import { watch, existsSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WATCH_DIRS = [
  'core',
  'content',
  'background',
  'popup',
  'options',
  'images',
  '_locales',
];
const WATCH_FILES = ['manifest.json', 'package.json'];

const watchPaths = WATCH_DIRS.filter((d) => existsSync(join(ROOT, d))).map(
  (d) => join(ROOT, d)
);
WATCH_FILES.forEach((f) => {
  const p = join(ROOT, f);
  if (existsSync(p)) watchPaths.push(p);
});

if (watchPaths.length === 0) {
  console.error('No source paths found to watch.');
  process.exit(1);
}

let timer = null;

function rebuild() {
  clearTimeout(timer);
  timer = setTimeout(doRebuild, 300);
}

function doRebuild() {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/build.ts'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  child.on('close', (code) => {
    if (code === 0) {
      console.log(
        '[' +
          new Date().toISOString() +
          '] Rebuilt dist/ — reload chrome://extensions'
      );
    } else {
      console.error(
        '[' + new Date().toISOString() + '] Build failed (exit ' + code + ')'
      );
    }
  });
}

// IP-72: the exclusion was a substring test on the raw relative path. Node
// reports `dist\…` on Windows - which the CI matrix gates - so the watcher's own
// output was never excluded there, and `build/` (the other generated tree) was
// not excluded on any platform, so a rebuild could retrigger the watcher.
// Paths are normalised to `/` before the comparison and both generated trees are
// excluded by their first path segment.
const IGNORED_TOP_DIRS = ['dist', 'build', 'node_modules'];

function isRuntimePath (path) {
  const normalised = String(path).split(sep).join('/');
  const first = normalised.split('/')[0];
  if (IGNORED_TOP_DIRS.indexOf(first) !== -1) return false;
  return true;
}

console.log('ShapeShift dev watch — watching: ' + watchPaths.length + ' paths');
console.log(
  'Edit a file, then reload the unpacked extension in chrome://extensions.'
);
console.log('First build:');
doRebuild();

watchPaths.forEach((dir) => {
  try {
    watch(dir, { recursive: true }, (_event, filename) => {
      if (!isRuntimePath(filename || dir)) return;
      rebuild();
    });
  } catch (_) {
    // On some Node versions recursive watching of a directory with subdirectories
    // throws; fall back to non-recursive.
    watch(dir, (_event, filename) => {
      if (!isRuntimePath(filename || dir)) return;
      rebuild();
    });
  }
});
