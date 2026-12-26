// ShapeShift - TypeScript emit.
//
// The runtime is TypeScript (`core/*.ts`, `content/*.ts`, ...), but Chrome loads
// plain `.js` from the manifest. There is no bundler and no transpiler in the
// dependency tree: the emit step strips the type annotations and writes the
// result to `build/`, leaving every other byte of the source untouched.
//
// Why not `tsc` for emit? `tsc` reprints the file: it reindents and rewrites
// `function name (x)` as `function name(x)`. The structural gate in
// scripts/verify.ts pins ~1000 substrings of the real source text (the
// project's style is a space before every parameter list), so a reprinting
// emitter would fail the gate on formatting alone. `stripTypeScriptTypes` only
// removes annotations, which keeps the emitted `.js` byte-identical to the
// source it came from - so the gate and the unit suites keep testing the code
// that actually ships.
//
// `tsc` is still the type checker: `pnpm run typecheck` runs `tsc --noEmit`.
// The two tools do what each is good at - tsc proves the types, the stripper
// preserves the text.
import { stripTypeScriptTypes } from 'node:module';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCompilableOut } from './out-guard.ts';
import { assemblePageWorldInjector, PAGE_WORLD_DIR, PAGE_WORLD_OUTPUT } from './page-world-assembly.ts';

export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

// The directories that hold runtime TypeScript, in the order the manifest lists
// them, then the extension-page module both write surfaces load. `core/` and
// `content/` are manifest content scripts; `background/` is the service worker;
// `popup/` and `options/` are page controllers loaded by their own HTML;
// `ui/` holds the helpers those two pages share. Anything else in the repository
// is either tooling or documentation.
export const RUNTIME_DIRS = ['core', 'content', 'background', 'popup', 'options', 'ui'];

/**
 * Remove the whitespace the stripper leaves where a type annotation was.
 *
 * `stripTypeScriptTypes` replaces an erased annotation with spaces of the same
 * width, so `function f (env: Env)` becomes `function f (env     )` - the text
 * is right but the padding is not in the original, and the gate pins exact
 * substrings such as `installers.push(function installXHooks (env)`. Collapsing
 * the padding restores the contract the build documents: the emitted `.js` is
 * the source text minus the annotations.
 *
 * Only a run of two or more spaces immediately before `)`, `,`, `;`, `=`, `{`,
 * `>` or `]` is collapsed, and only in code - a small scanner skips strings,
 * template literals, comments and regular expressions so a `'a  )'` inside a string is
 * never touched. `>` covers a cast that feeds a shift or a comparison
 * (`prop as any >>> 0`), `]` an erased type argument on an index expression. The
 * repository has no aligned assignment and no aligned parameter list, so no real
 * formatting is lost; `scripts/verify.ts` and the unit suites are the check on
 * that claim.
 * @param {string} code - Stripped JavaScript.
 * @returns {string} The same code without annotation padding.
 */
function collapseAnnotationPadding (code) {
  const isRegexStart = (prev) => prev === '' || '(,=:[!&|?{};+-*%~^<>'.indexOf(prev) !== -1;
  let out = '';
  let i = 0;
  let prev = '';
  let atLineStart = true;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    if (ch === '/' && code[i + 1] === '/') {
      const end = code.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      out += code.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += code.slice(i, stop);
      prev = '/';
      atLineStart = false;
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && code[j] !== ch) {
        if (code[j] === '\\') j++;
        j++;
      }
      out += code.slice(i, j + 1);
      prev = ch;
      atLineStart = false;
      i = j + 1;
      continue;
    }
    if (ch === '`') {
      // A template literal can nest `${ ... }` blocks that hold arbitrary code,
      // including more template literals, so the scan is a small state machine.
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        if (code[j] === '\\') { j += 2; continue; }
        if (depth === 0 && code[j] === '`') break;
        if (code[j] === '$' && code[j + 1] === '{') { depth++; j += 2; continue; }
        if (depth > 0 && code[j] === '}') { depth--; j++; continue; }
        j++;
      }
      out += code.slice(i, j + 1);
      prev = '`';
      atLineStart = false;
      i = j + 1;
      continue;
    }
    if (ch === '/' && isRegexStart(prev)) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        if (code[j] === '\\') { j += 2; continue; }
        if (code[j] === '[') inClass = true;
        else if (code[j] === ']') inClass = false;
        else if (code[j] === '/' && !inClass) break;
        else if (code[j] === '\n') break;
        j++;
      }
      out += code.slice(i, j + 1);
      prev = '/';
      atLineStart = false;
      i = j + 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      let j = i;
      while (j < n && (code[j] === ' ' || code[j] === '\t')) j++;
      const nextCh = code[j];
      const padding = !atLineStart && j - i >= 2 && prev !== '' &&
        ('),;={>]'.indexOf(nextCh) !== -1 || nextCh === '\n' || nextCh === '\r' || j >= n);
      // `=` and `{` keep the single space the original had; a parameter list
      // separator does not (`f (a, b)`, never `f (a , b)`), and padding that
      // reaches the end of the line is the trailing space an erased annotation
      // left behind.
      if (!padding) out += code.slice(i, j);
      else if (nextCh === '=' || nextCh === '{' || nextCh === '>') out += ' ';
      i = j;
      continue;
    }
    out += ch;
    prev = ch;
    atLineStart = ch === '\n';
    i++;
  }
  return out;
}

/**
 * Strip the type annotations from one TypeScript source.
 *
 * The filename is deliberately NOT handed to `stripTypeScriptTypes`: it would
 * append a `//# sourceURL=<file>.ts` line to the output, which is both a line
 * the original did not have and a `.ts` path inside code Chrome loads. Errors
 * are re-thrown with the filename attached instead.
 * @param {string} source - The `.ts` file contents.
 * @param {string} filename - Used in diagnostics only.
 * @returns {string} The `.js` the browser will load.
 */
function stripTypes (source, filename) {
  // `mode: 'strip'` refuses the constructs that need code generation (enum,
  // namespace, parameter properties). That is deliberate: the runtime must stay
  // a set of plain scripts, and a construct the stripper cannot erase has to
  // fail the build here instead of silently shipping a `.ts`-only file.
  try {
    return collapseAnnotationPadding(stripTypeScriptTypes(source, { mode: 'strip' }));
  } catch (e) {
    (e as Error).message = filename + ': ' + (e as Error).message;
    throw e;
  }
}

/**
 * Compile every runtime `.ts` file into `outDir`, mirroring the source layout.
 * A stale output tree is removed first, so a deleted source cannot leave a
 * `.js` behind that the manifest still loads.
 *
 * IP-57: the recursive delete is guarded by `isCompilableOut` from
 * `scripts/lib/out-guard.ts`, the same module `scripts/build.ts` uses for its own
 * output. `compileRuntime({ outDir: ROOT })` used to erase the checkout, and no
 * caller had to be malicious - only wrong.
 * @param {{ root?: string, outDir?: string }} [options]
 * @returns {{ files: number, outDir: string }}
 */
export function compileRuntime (options) {
  const root = (options && options.root) || ROOT;
  const outDir = (options && options.outDir) || join(root, 'build');

  if (!isCompilableOut(outDir, root)) {
    throw new Error('refusing to compile into ' + outDir + ' - the emit step may only replace build/ or a directory that does not exist yet');
  }
  if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  let files = 0;
  const walk = (dir) => {
    const abs = join(root, dir);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const rel = dir + '/' + entry.name;
      if (entry.isDirectory()) { walk(rel); continue; }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) continue;
      const source = readFileSync(join(root, rel), 'utf8');
      const emitted = stripTypes(source, rel);
      const target = join(outDir, rel.slice(0, -'.ts'.length) + '.js');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, emitted);
      files++;
    }
  };
  for (const dir of RUNTIME_DIRS) walk(dir);
  // I03: the MAIN-world injector is assembled from ordered surface fragments
  // rather than shipped as one mega-file. The assembled text is type-stripped
  // exactly like every other runtime source, so build/ still holds a single
  // content/page_world_injector.js the manifest can load.
  const assembled = assemblePageWorldInjector(root);
  const injectorTarget = join(outDir, PAGE_WORLD_OUTPUT);
  mkdirSync(dirname(injectorTarget), { recursive: true });
  writeFileSync(injectorTarget, stripTypes(assembled.source, PAGE_WORLD_DIR + '/*.ts.part'));
  files++;
  console.log('Compiled ' + files + ' TypeScript file' + (files === 1 ? '' : 's') + ' -> ' + outDir);
  return { files, outDir };
}