// P9: Development watch mode for ShapeShift.
//
// Watches the runtime tree (core/, content/, background/, popup/, options/,
// ui/, manifest.json, _locales/, images/) for changes and rebuilds dist/ on
// debounce. Run `pnpm run dev` during development to avoid manually
// reloading the extension on every edit.
import { watch, existsSync, readdirSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { RUNTIME_WATCH_DIRS, createRebuildQueue } from './lib/watch-queue.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WATCH_DIRS = RUNTIME_WATCH_DIRS;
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

function spawnBuild() {
  return new Promise((resolveBuild, rejectBuild) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/build.ts'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    child.on('error', rejectBuild);
    child.on('close', (code) => resolveBuild(code));
  });
}

// BUG-46: one debounced, single-flight queue. `ui/` is runtime source loaded by
// both pages; before this it was absent from the watch list, so editing a
// shared helper never rebuilt dist/. Events that arrive while a child is
// running set the dirty flag and queue exactly one follow-up build.
const queue = createRebuildQueue(spawnBuild, {
  debounceMs: 300,
  onSettled: (result) => {
    const stamp = '[' + new Date().toISOString() + '] ';
    if (result.ok && result.value === 0) {
      console.log(stamp + 'Rebuilt dist/ — reload chrome://extensions');
    } else if (result.ok) {
      console.error(stamp + 'Build failed (exit ' + result.value + ')');
    } else {
      console.error(stamp + 'Build failed (' + String((result.error && result.error.message) || result.error) + ')');
    }
  },
});

// IP-72: the exclusion was a substring test on the raw relative path. Node
// reports `dist\…` on Windows - which the CI matrix gates - so the watcher's own
// output was never excluded there, and `build/` (the other generated tree) was
// not excluded on any platform, so a rebuild could retrigger the watcher.
// Paths are normalised to `/` before the comparison and both generated trees are
// excluded by their first path segment.
const IGNORED_TOP_DIRS = ['dist', 'build', 'node_modules'];

function isRuntimePath (path) {
  if (path == null) return true;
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
queue.schedule();

watchPaths.forEach((dir) => {
  try {
    watch(dir, { recursive: true }, (_event, filename) => {
      if (filename != null && !isRuntimePath(filename)) return;
      queue.schedule();
    });
  } catch (_) {
    // Fallback for platforms without recursive fs.watch: watch the tree and
    // every existing subdirectory, adding new directories as they appear.
    const watchOne = (target) => {
      try {
        watch(target, (_event, filename) => {
          if (filename != null && !isRuntimePath(filename)) return;
          queue.schedule();
        });
      } catch (_) { /* directory vanished */ }
    };
    const walk = (target) => {
      watchOne(target);
      try {
        readdirSync(target, { withFileTypes: true }).forEach((entry) => {
          if (entry.isDirectory()) walk(join(target, entry.name));
        });
      } catch (_) { /* unreadable directory */ }
    };
    walk(dir);
  }
});
