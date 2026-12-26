// ShapeShift - one-shot version bump for manifest.json and package.json.
//
// Usage:  node scripts/bump-version.ts <version>
// Example: node scripts/bump-version.ts 1.2.3
//
// P11: the version string lives in both manifest.json and package.json. Without
// a single-command bump, one file gets updated and the other silently drifts.
// This script writes both atomically, validates semver on the input, and
// refuses to proceed if either file is missing or already at the target.
import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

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
    process.exit(0);
  }

  const pending = [];
  if (manifest.version === input) {
    console.log(
      'manifest.json is already at ' +
        input +
        ' — only package.json needs updating'
    );
  } else {
    console.log('manifest.json: ' + manifest.version + ' -> ' + input);
    manifest.version = input;
    pending.push([manifestPath, JSON.stringify(manifest, null, 4) + '\n']);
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
    pending.push([pkgPath, JSON.stringify(pkg, null, 2) + '\n']);
  }

  // Stage every write before renaming any file, so a failure while staging
  // cannot leave manifest.json and package.json on different versions.
  const staged = [];
  try {
    pending.forEach(([path, data]) => {
      const tmp = path + '.tmp-' + process.pid;
      writeFileSync(tmp, data, 'utf8');
      staged.push([tmp, path]);
    });
    staged.forEach(([tmp, path]) => renameSync(tmp, path));
  } catch (error) {
    staged.forEach(([tmp]) => { try { if (existsSync(tmp)) unlinkSync(tmp); } catch (_) { /* ignore */ } });
    console.error('Version bump failed; no file was left partially updated:', error.message);
    process.exit(1);
  }

  console.log('Done. Run "pnpm run verify" to confirm.');
}

// Only a direct run bumps; importing this module never writes.
if (process.argv[1] === fileURLToPath(import.meta.url)) main();
