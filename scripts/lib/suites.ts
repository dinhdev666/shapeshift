// ShapeShift - modular unit-test suite loader.
//
// scripts/test.ts is a single 1400-line script. It is also the only place new
// assertions could be added, which meant two people editing the same file for
// two unrelated workstreams. This loader lets a suite live in its own file under
// scripts/tests/ and still share the exact harness (assert / section / summary)
// the inline suite uses, so the output format and the exit code stay identical.
//
// Contract for a suite file:
//   export const name = 'human readable section title';
//   export function run (h: SuiteHost) { h.section(name); h.assert(label, cond, detail); }
//
// `SuiteHost` is the `h` the loader passes: { ok, fail, assert, section, ROOT,
// BUILD, loadCore, read }. Suites are loaded in filename order so the output is
// stable across runs.
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITE_DIR = join(HERE, '..', 'tests');

/**
 * The harness a suite receives as its only argument.
 *
 * Declaring it here - rather than leaving `h` implicitly `any` in all seventeen
 * suites - is what lets `pnpm run typecheck:scripts` catch a suite that calls
 * `h.assert` with a label and no condition, or reads a path that is not a
 * string.
 */
export interface SuiteHost {
  ok: (label: string) => void;
  fail: (label: string, detail?: string) => void;
  assert: (label: string, condition: unknown, detail?: string) => void;
  section: (name: string) => void;
  ROOT: string;
  BUILD: string;
  loadCore: (relPath: string, sandbox?: Record<string, any>) => Record<string, any>;
  read: (rel: string) => string;
}

/**
 * Discover and run every suite file in scripts/tests/, in filename order.
 * @param {{ok: Function, fail: Function, assert: Function, section: Function,
 *          ROOT: string, loadCore: Function}} parent
 *   The host harness. Counting is delegated to it, so the caller's own
 *   `checks`/`failures` totals already include these suites.
 * @returns {Promise<{ suites: number, names: string[], failed: string[] }>}
 */
export async function runSuites (parent): Promise<{ suites: number, names: string[], failed: string[] }> {
  let entries: string[] = [];
  let skipped: string[] = [];
  try {
    const present = readdirSync(SUITE_DIR).sort();
    // SHAPE-34: a suite saved under another extension (`.js`, `.ts.bak`) was
    // dropped by this filter without a word, which is indistinguishable from a
    // suite that passes. Report it instead of skipping it.
    // `.d.ts` is excluded first: it declares ambient types and is never a suite.
    skipped = present.filter((f) => !f.endsWith('.ts') || f.endsWith('.d.ts'));
    entries = present.filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  } catch (e) {
    // GATE-11: this used to `return { suites: 0, failed: [] }` silently, and
    // scripts/test.ts only asserted the suite count when it was non-zero - so a
    // renamed or moved scripts/tests/ directory dropped five suites, several
    // hundred assertions and their failures, and the run still printed PASS.
    // A directory that cannot be read is now a hard failure reported through the
    // host harness, and no suite file at all is a hard failure too.
    const message = e && e.message ? e.message : String(e);
    parent.fail('suite directory is readable', SUITE_DIR + ' - ' + message);
    return { suites: 0, names: [], failed: [] };
  }
  if (skipped.length > 0) {
    parent.fail('every file in scripts/tests/ is a *.ts suite', skipped.join(', '));
  }
  if (entries.length === 0) {
    parent.fail('suite directory holds at least one *.ts suite', SUITE_DIR + ' is empty');
    return { suites: 0, names: [], failed: [] };
  }

  const failed: string[] = [];
  const h: SuiteHost = {
    ok: parent.ok,
    fail: parent.fail,
    assert: parent.assert,
    section: parent.section,
    ROOT: parent.ROOT,
    // The compiled runtime tree. The sources are TypeScript; a suite that reads
    // `core/hash.js` must get the text Chrome loads, not the `.ts` it came from.
    BUILD: join(parent.ROOT, 'build'),
    loadCore: parent.loadCore,
    /**
     * Read a repo-relative file as UTF-8.
     *
     * Runtime paths (`core/…`, `content/…`, `background/…`, `popup/…`,
     * `options/…` ending in `.js`, `.css` or `.html`) resolve inside `build/`,
     * because that is the tree the extension actually loads. Everything else -
     * `core/global-types.d.ts`, the docs, `_locales/` - is read from the
     * repository root.
     * @param {string} rel - Path relative to the repository root.
     * @returns {string} File contents.
     */
    read: (rel) => {
      const runtime = /^(core|content|background|popup|options)\//.test(rel) && /\.(?:js|css|html)$/.test(rel);
      return readFileSync(join(runtime ? h.BUILD : parent.ROOT, rel), 'utf8');
    }
  };

  for (const file of entries) {
    let mod;
    try {
      // Resolve against the suite directory, not this loader's own directory:
      // `new URL('./' + file, import.meta.url)` pointed at scripts/lib/, so
      // every suite failed to load with MODULE_NOT_FOUND.
      mod = await import(new URL('../tests/' + file, import.meta.url).href);
    } catch (e) {
      failed.push(file);
      parent.fail('suite ' + file + ' failed to load', e && e.message ? e.message : String(e));
      continue;
    }
    const run = mod.run || mod.default;
    if (typeof run !== 'function') {
      failed.push(file);
      parent.fail(
        'suite ' + file + ' exports no run()',
        'expected `export function run (h)` and `export const name`'
      );
      continue;
    }
    // The suite prints its own heading via h.section(name) — the documented
    // contract — so the loader must not print it as well.
    try {
      await run(h, { titled: true });
    } catch (e) {
      failed.push(file);
      parent.fail('suite ' + file + ' threw', e && e.message ? e.message : String(e));
    }
  }

  // PROP-31: the caller used to get a count only, so a *renamed* suite looked
  // identical to a proper one. The basenames let scripts/test.ts compare the
  // discovered set against the list that ships.
  return { suites: entries.length, names: entries.map((f) => f.replace(/\.ts$/, '')), failed };
}
