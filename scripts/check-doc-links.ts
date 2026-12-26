// I18: fail on a relative Markdown link that points at a missing file or
// heading. External links are not fetched (the extension is offline and CI
// should not depend on third-party uptime); only repository-local links are
// verified.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'build', 'dist', '.git', '.superpowers', 'test-results', 'playwright-report']);

function markdownFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) markdownFiles(full, out);
    else if (extname(name).toLowerCase() === '.md') out.push(full);
  }
  return out;
}

function slug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function headings(file: string): Set<string> {
  const source = readFileSync(file, 'utf8').split(/\r?\n/);
  const seen = new Map<string, number>();
  const out = new Set<string>();
  let fenced = false;
  for (const line of source) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const match = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = slug(match[1]);
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    out.add(count === 0 ? base : base + '-' + count);
  }
  return out;
}

const failures: string[] = [];
const cache = new Map<string, Set<string>>();
for (const file of markdownFiles(ROOT)) {
  const source = readFileSync(file, 'utf8').split(/\r?\n/);
  let fenced = false;
  source.forEach((line, index) => {
    if (/^\s*```/.test(line)) { fenced = !fenced; return; }
    if (fenced) return;
    const links = line.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g);
    for (const match of links) {
      const target = match[1].replace(/^<|>$/g, '');
      if (!target || /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target) && !target.startsWith('#')) continue;
      if (/^(?:mailto:|https?:)/i.test(target)) continue;
      const [rawPath, anchor] = target.split('#');
      const pathPart = decodeURIComponent(rawPath || '');
      const targetPath = pathPart ? resolve(dirname(file), pathPart) : file;
      let exists = true;
      try { statSync(targetPath); } catch { exists = false; }
      if (!exists) {
        failures.push(relative(ROOT, file) + ':' + (index + 1) + ' missing file ' + target);
        continue;
      }
      if (anchor && extname(targetPath).toLowerCase() === '.md') {
        if (!cache.has(targetPath)) cache.set(targetPath, headings(targetPath));
        if (!cache.get(targetPath)!.has(decodeURIComponent(anchor).toLowerCase())) {
          failures.push(relative(ROOT, file) + ':' + (index + 1) + ' missing heading ' + target);
        }
      }
    }
  });
}

if (failures.length > 0) {
  console.error('FAIL - broken documentation links:\n' + failures.join('\n'));
  process.exit(1);
}
console.log('PASS - all relative documentation links resolve');
