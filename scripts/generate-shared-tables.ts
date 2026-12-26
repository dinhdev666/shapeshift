#!/usr/bin/env node
// Generate the ISOLATED and MAIN-world copies of tables that must never drift.
//
// The canonical data lives in core/shared-tables.ts and core/chrome-versions.ts.
// The MAIN world cannot import those modules, so the runtime copies are kept as
// generated literals rather than hand-maintained duplicates.
//
// Usage:
//   node --import tsx scripts/generate-shared-tables.ts          # rewrite copies
//   node --import tsx scripts/generate-shared-tables.ts --check  # CI gate
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function extractInitializer(source: string, name: string, file: string): string {
  const pattern = new RegExp('(?:^|\\n)[ \\t]*const ' + name + '(?:\\s*:[^=\\n]+)?\\s*=');
  const match = pattern.exec(source);
  if (!match) throw new Error('missing const ' + name + ' in ' + file);
  let i = match.index + match[0].length;
  let depth = 0;
  let quote: string | null = null;
  for (; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ';' && depth === 0) {
      const raw = source.slice(match.index + match[0].length, i).trim();
      const lines = raw.split('\n');
      const rest = lines.slice(1).filter((line) => line.trim() !== '');
      if (rest.length === 0) return raw;
      const floor = Math.min(...rest.map((line) => line.match(/^[ \t]*/)![0].length));
      return [
        lines[0],
        ...lines.slice(1).map((line) => line.slice(Math.min(floor, line.length)))
      ].join('\n');
    }
  }
  throw new Error('unterminated const ' + name + ' in ' + file);
}

function replaceConst(
  source: string,
  name: string,
  expression: string,
  marker: string
): string {
  const pattern = new RegExp('(?:^|\\n)[ \\t]*const ' + name + '(?:\\s*:[^=\\n]+)?\\s*=');
  const match = pattern.exec(source);
  if (!match) throw new Error('target const ' + name + ' was not found');
  const declStart = source.indexOf('const ' + name, match.index);
  let i = match.index + match[0].length;
  let depth = 0;
  let quote: string | null = null;
  for (; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ';' && depth === 0) break;
  }
  if (i >= source.length) throw new Error('unterminated target const ' + name);
  const lineStart = source.lastIndexOf('\n', declStart) + 1;
  const indent = source.slice(lineStart, declStart);
  let start = lineStart;
  if (lineStart > 0) {
    const prevStart = source.lastIndexOf('\n', lineStart - 2) + 1;
    if (source.slice(prevStart, lineStart - 1).trimStart().startsWith('// Generated from ')) {
      start = prevStart;
    }
  }
  const indented = expression
    .split('\n')
    .map((line, index) => (index === 0 || line === '' ? line : indent + line))
    .join('\n');
  const comment = indent + '// Generated from ' + marker + '; do not edit by hand.';
  const statement = indent + 'const ' + name + ' = ' + indented + ';';
  return source.slice(0, start) + comment + '\n' + statement + source.slice(i + 1);
}

async function main(): Promise<void> {
  const shared = readFileSync(join(ROOT, 'core/shared-tables.ts'), 'utf8');
  const chrome = readFileSync(join(ROOT, 'core/chrome-versions.ts'), 'utf8');
  const table = (name: string): string => extractInitializer(shared, name, 'core/shared-tables.ts');
  const chromeTable = (name: string): string =>
    extractInitializer(chrome, name, 'core/chrome-versions.ts');

  const edits = new Map<string, Array<{ name: string; expression: string; marker: string }>>();
  const add = (file: string, name: string, expression: string, marker: string): void => {
    const list = edits.get(file) || [];
    list.push({ name, expression, marker });
    edits.set(file, list);
  };
  for (const file of ['content/hooks_fonts.ts', 'src/page_world/10-fonts.ts.part']) {
    add(file, 'FONT_FAMILIES', table('FONT_FAMILIES'), 'core/shared-tables.ts');
    add(file, 'GENERIC_FAMILIES', 'new Set(' + table('GENERIC_FAMILIES') + ')', 'core/shared-tables.ts');
  }
  for (const file of ['content/hooks_sensors.ts', 'src/page_world/13-sensors.ts.part']) {
    add(file, 'CONNECTION_PROFILES', table('CONNECTION_PROFILES'), 'core/shared-tables.ts');
    add(file, 'PDF_PLUGIN_NAMES', table('PDF_PLUGIN_NAMES'), 'core/shared-tables.ts');
    add(file, 'PDF_MIME_TYPES', table('PDF_MIME_TYPES'), 'core/shared-tables.ts');
  }
  for (const file of ['content/hooks_webgl.ts', 'src/page_world/07-webgl.ts.part']) {
    add(file, 'GL_FAMILIES', table('GL_FAMILIES'), 'core/shared-tables.ts');
    add(file, 'GL_COMMON_EXTENSIONS', table('GL_COMMON_EXTENSIONS'), 'core/shared-tables.ts');
  }
  add(
    'src/page_world/15-useragent.ts.part',
    'CHROME_STABLE_VERSIONS',
    chromeTable('CHROME_STABLE_VERSIONS'),
    'core/chrome-versions.ts'
  );
  add(
    'src/page_world/15-useragent.ts.part',
    'CHROME_VERSION_WINDOW',
    chromeTable('CHROME_VERSION_WINDOW'),
    'core/chrome-versions.ts'
  );
  add(
    'content/hooks_media.ts',
    'CODEC_FAMILIES',
    '(globalThis.ssSharedTables && globalThis.ssSharedTables.codecFamilies) || ' +
      table('CODEC_FAMILIES'),
    'core/shared-tables.ts'
  );
  add(
    'src/page_world/19-media-geo.ts.part',
    'CODEC_FAMILIES',
    '(ssSharedTables && ssSharedTables.codecFamilies) || ' + table('CODEC_FAMILIES'),
    'core/shared-tables.ts'
  );

  const check = process.argv.includes('--check');
  let drift = 0;
  for (const [file, replacements] of edits) {
    const path = join(ROOT, file);
    const original = readFileSync(path, 'utf8');
    let next = original;
    for (const r of replacements) next = replaceConst(next, r.name, r.expression, r.marker);
    if (next !== original) {
      drift++;
      if (check) {
        console.error('drift: ' + file);
      } else {
        writeFileSync(path, next);
        console.log('regenerated ' + file);
      }
    }
  }
  if (check) {
    if (drift > 0) {
      console.error(drift + ' file(s) drifted from the shared-table sources');
      process.exit(1);
    }
    console.log('shared tables match their canonical sources');
  } else if (drift === 0) {
    console.log('shared tables already match their canonical sources');
  }
}

await main();
