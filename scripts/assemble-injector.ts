#!/usr/bin/env node
// Assemble the MAIN-world injector fragments. With --out, write the combined
// TypeScript for the typecheck project; with --check, verify fragments parse
// and assemble without writing. Runtime build uses the same assembler in
// scripts/lib/emit.ts, so the source and shipped text cannot diverge.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ROOT } from './lib/emit.ts';
import { assemblePageWorldInjector } from './lib/page-world-assembly.ts';

const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const { source, files } = assemblePageWorldInjector(ROOT);

if (args.includes('--check')) {
  console.log('Page-world assembly OK: ' + files.length + ' fragments, ' + source.split('\n').length + ' lines');
  process.exit(0);
}
if (outAt !== -1) {
  const out = resolve(ROOT, args[outAt + 1] || '.typecheck/page_world_injector.ts');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, source);
  console.log('Assembled ' + files.length + ' fragments -> ' + out);
} else {
  process.stdout.write(source);
}
