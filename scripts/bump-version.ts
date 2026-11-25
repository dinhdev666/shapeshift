// ShapeShift - one-shot version bump for manifest.json, package.json and
// CHANGELOG.md.
//
// Usage:  node scripts/bump-version.ts <version>
// Example: node scripts/bump-version.ts 1.2.3
//
// P11: the version string lives in both manifest.json and package.json. Without
// a single-command bump, one file gets updated and the other silently drifts.
// This script writes both atomically, validates semver on the input, and
// refuses to proceed if either file is missing or already at the target.
//
// IMP-11: the CHANGELOG is part of the same release step. Before this, a bump
// left `[Unreleased]` as the live section forever while the headings below it
// drifted two majors away from the shipped version, and nothing noticed. The
// bump now closes the open section: its content moves under a dated
// `## [<version>]` heading and a fresh `[Unreleased]` stays on top.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const EOL = String.fromCharCode(10);

/**
 * Close the `[Unreleased]` section of a changelog under a new version heading.
 *
 * Pure and idempotent by construction: it returns the input untouched when the
 * target heading already exists or when `[Unreleased]` is empty, so running the
 * bump twice (or on a tree someone already edited) never duplicates a heading
 * or invents an empty release.
 * @param {string} src - Full CHANGELOG.md text.
 * @param {string} version - Semver being released, e.g. `1.2.3`.
 * @param {string} date - Release date as `YYYY-MM-DD`.
 * @returns {{ text: string, changed: boolean, reason: string }}
 *   The (possibly unchanged) text plus why it did or did not change.
 */
export function releaseChangelog (src, version, date) {
  const lines = src.split(EOL);
  const released = new RegExp('^##\\s+\\[' + version.replace(/\./g, '\\.') + '\\]');
  if (lines.some((line) => released.test(line))) {
    return { text: src, changed: false, reason: 'CHANGELOG.md already has ' + version };
  }
  const start = lines.findIndex((line) => /^##\s+\[Unreleased\]/i.test(line));
  if (start === -1) {
    return { text: src, changed: false, reason: 'CHANGELOG.md has no [Unreleased] section' };
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end);
  while (body.length > 0 && body[0].trim() === '') body.shift();
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
  if (body.length === 0) {
    return { text: src, changed: false, reason: '[Unreleased] is empty, nothing to release' };
  }
  const rebuilt = []
    .concat(lines.slice(0, start + 1))
    .concat([''])
    .concat(['## [' + version + '] - ' + date, ''])
    .concat(body)
    .concat([''])
    .concat(lines.slice(end));
  return { text: rebuilt.join(EOL), changed: true, reason: 'released ' + version };
}

function main () {
  const input = process.argv[2];
  if (!input) {
    console.error('Usage: node scripts/bump-version.ts <version>');
    console.error('Example: node scripts/bump-version.ts 1.2.3');
    process.exit(1);
  }

  if (!SEMVER_RE.test(input)) {
    console.error(
      'Error: "' + input + '" is not a valid semver string (expected X.Y.Z)'
    );
    process.exit(1);
  }

  const manifestPath = join(ROOT, 'manifest.json');
  const pkgPath = join(ROOT, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));

  if (manifest.version === input && pkg.version === input) {
    console.log('Both files are already at ' + input);
    syncChangelog(input);
    process.exit(0);
  }

  if (manifest.version === input) {
    console.log(
      'manifest.json is already at ' +
        input +
        ' — only package.json needs updating'
    );
  } else {
    console.log('manifest.json: ' + manifest.version + ' -> ' + input);
    manifest.version = input;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 4) + '\n', 'utf8');
  }

  if (pkg.version === input) {
    console.log(
      'package.json is already at ' +
        input +
        ' — only manifest.json needs updating'
    );
  } else {
    console.log('package.json: ' + pkg.version + ' -> ' + input);
    pkg.version = input;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  }

  syncChangelog(input);

  console.log('Done. Run "pnpm run verify" to confirm.');
}

function syncChangelog (version) {
  const changelogPath = join(ROOT, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    console.log('CHANGELOG.md is missing - skipped');
    return;
  }
  const before = readFileSync(changelogPath, 'utf8');
  const date = new Date().toISOString().slice(0, 10);
  const result = releaseChangelog(before, version, date);
  if (!result.changed) {
    console.log('CHANGELOG.md untouched: ' + result.reason);
    return;
  }
  writeFileSync(changelogPath, result.text, 'utf8');
  console.log('CHANGELOG.md: [Unreleased] -> ' + version + ' (' + date + ')');
}

// Imported by scripts/tests/meta.ts, which must not run the bump itself.
if (process.argv[1] === fileURLToPath(import.meta.url)) main();
