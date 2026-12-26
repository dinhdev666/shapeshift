// Deterministic assembly of the MAIN-world injector from focused fragments.
// The fragments are plain script halves (not standalone modules), concatenated
// in filename order into one IIFE. `--check` in scripts/assemble-injector.ts
// verifies the order and that every fragment is present exactly once.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PAGE_WORLD_DIR = 'src/page_world';
export const PAGE_WORLD_OUTPUT = 'content/page_world_injector.js';

export const PAGE_WORLD_ORDER = [
  '00-core',
  '01-handshake',
  '02-persona',
  '03-canvas',
  '04-screen',
  '05-navigator',
  '06-timezone-intl',
  '07-webgl',
  '08-webgpu',
  '09-audio',
  '10-fonts',
  '11-webrtc',
  '12-media-devices',
  '13-sensors',
  '14-touch',
  '15-useragent',
  '16-language-speech',
  '17-keyboard',
  '18-workers',
  '19-media-geo',
  '20-finalize'
];

export function assemblePageWorldInjector (root: string): { source: string; files: string[] } {
  const dir = join(root, PAGE_WORLD_DIR);
  if (!existsSync(dir)) throw new Error('missing page-world fragments directory: ' + PAGE_WORLD_DIR);
  const actual = readdirSync(dir).filter((name) => name.endsWith('.ts.part')).sort();
  const expected = PAGE_WORLD_ORDER.map((name) => name + '.ts.part');
  if (actual.join('\n') !== expected.join('\n')) {
    throw new Error('page-world fragment order/set mismatch: expected ' + expected.join(', ') + ' got ' + actual.join(', '));
  }
  const parts = expected.map((name) => readFileSync(join(dir, name), 'utf8'));
  return { source: parts.join(''), files: expected };
}
