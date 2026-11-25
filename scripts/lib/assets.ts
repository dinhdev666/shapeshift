// ShapeShift - the runtime files that are not TypeScript.
//
// The compiled `.js` comes from the `.ts` sources; these are copied verbatim
// into `build/` so the compiled tree is a complete runtime tree. Keeping the
// list in one place means `scripts/compile.ts` and `scripts/build.ts` cannot
// disagree about what the package contains.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT } from './emit.ts';

export const ASSET_DIRS = ['images', '_locales'];

export const ASSET_FILES = [
  'manifest.json',
  'popup/popup.css',
  'popup/popup.html',
  'options/options.css',
  'options/options.html'
];

/**
 * Copy the non-TypeScript runtime files next to a compiled tree.
 *
 * Both producers of `build/` - `scripts/compile.ts` and `scripts/build.ts` -
 * used to carry their own copy of this loop, so a new asset could be added to
 * one and forgotten by the other. A missing entry is reported and skipped
 * rather than thrown: the structural gate is what turns a missing runtime path
 * into a failure, and it reports it with the check that reads the file.
 * @param {{ root?: string, outDir: string, quiet?: boolean }} options
 *   `root` is the repository the assets are read from, `outDir` the tree they
 *   are copied into.
 * @returns {{ files: string[], dirs: string[], missing: string[] }}
 */
export function copyAssets (options) {
  const root = (options && options.root) || ROOT;
  const outDir = options && options.outDir;
  const quiet = Boolean(options && options.quiet);
  const files = [];
  const dirs = [];
  const missing = [];

  ASSET_FILES.forEach((rel) => {
    const src = join(root, rel);
    if (!existsSync(src)) { missing.push(rel); return; }
    const target = join(outDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(src, target);
    files.push(rel);
  });

  ASSET_DIRS.forEach((rel) => {
    const src = join(root, rel);
    if (!existsSync(src)) { missing.push(rel); return; }
    cpSync(src, join(outDir, rel), { recursive: true });
    dirs.push(rel);
  });

  if (!quiet) {
    console.log('Copied ' + files.length + ' asset file' + (files.length === 1 ? '' : 's') +
      ' and ' + dirs.length + ' asset director' + (dirs.length === 1 ? 'y' : 'ies') + ' -> ' + outDir);
  }
  return { files, dirs, missing };
}