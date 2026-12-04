// ShapeShift - compile the runtime TypeScript into build/.
// Usage: node --disable-warning=ExperimentalWarning scripts/compile.ts
//
// This is the only step between the `.ts` sources and the tree Chrome loads.
// It is intentionally not a general build: no bundling, no minification, no
// dependency graph. See scripts/lib/emit.ts for why the emit is a type strip
// rather than a tsc reprint.
//
// `build/` is a COMPLETE runtime tree: the compiled `.js` plus the files that
// are not TypeScript (the manifest, the stylesheets and markup, the icons, the
// locale catalogue). Everything downstream - the structural gate, the unit
// suites, `dist/` - reads that one tree, so a check can never pass against a
// file the browser does not get.
//
// IP-76: `copyAssets` THROWS on a missing runtime asset instead of returning a
// `missing[]` list this script used to discard, so an incomplete tree stops the
// compile rather than surfacing later as a gate failure about something else.
import { join } from 'node:path';
import { compileRuntime, ROOT } from './lib/emit.ts';
import { copyAssets } from './lib/assets.ts';

const BUILD = join(ROOT, 'build');

compileRuntime({ root: ROOT, outDir: BUILD });
copyAssets({ root: ROOT, outDir: BUILD });