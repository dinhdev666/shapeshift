// Install the local commit-msg hook so conventional-commit mistakes are caught
// before the commit exists. Run with: node --import tsx scripts/install-hooks.ts
import { writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const dir = join(root, '.git', 'hooks');
mkdirSync(dir, { recursive: true });
const target = join(dir, 'commit-msg');
writeFileSync(target, '#!/bin/sh\nexec node --import tsx "' + join(root, 'scripts', 'commit-msg.ts') + '" --file "$1"\n');
chmodSync(target, 0o755);
console.log('Installed commit-msg hook -> ' + target);
