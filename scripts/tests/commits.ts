// ShapeShift - gates for the commit-message standard (CONTRIBUTING.md §5).
//
// The CI job in .github/workflows/commit-lint.yml is only as good as the
// validator behind it: a rule that silently stopped matching would report every
// commit as conforming and nobody would notice. Each rule in
// scripts/commit-msg.ts is therefore pinned here with a message that must fail
// it, and the type and scope lists are compared against the tables in
// CONTRIBUTING.md so the prose and the code cannot drift apart.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TYPES,
  SCOPES,
  validateMessage,
  MAX_HEADER,
  main,
} from '../commit-msg.ts';

export const name = 'commit message standard (CONTRIBUTING §5)';

const EOL = String.fromCharCode(10);

/** One row's first cell plus any backticked tokens inside it. */
function tableCells (src, from, to) {
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  if (start === -1 || end === -1) return null;
  const cells = [];
  for (const line of src.slice(start, end).split(EOL)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const first = trimmed.split('|')[1];
    if (!first) continue;
    // Drop the header row and the `|---|---|` separator.
    if (/^-+:?$/.test(first.trim()) || /^:?-+$/.test(first.trim())) continue;
    if (/^(type|scope)$/i.test(first.trim())) continue;
    cells.push(first);
  }
  return cells;
}

/**
 * The fenced code blocks inside one section, as arrays of lines.
 *
 * The examples in CONTRIBUTING.md are the other half of the standard: a "Good"
 * example the validator rejects would send a contributor into a red CI run
 * while the documentation says the commit is correct.
 * @param {string} src - CONTRIBUTING.md text.
 * @param {string} from - Heading that opens the section.
 * @param {string} to - Heading that closes it.
 * @returns {string[][]} One array of non-empty lines per block, in order.
 */
function fencedBlocks (src, from, to) {
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  if (start === -1 || end === -1) return [];
  const blocks = [];
  let current = null;
  for (const line of src.slice(start, end).split(EOL)) {
    if (line.trim().startsWith('```')) {
      if (current) blocks.push(current);
      current = current ? null : [];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current);
  return blocks
    .map((lines) => lines.filter((line) => line.trim() !== ''))
    .filter((lines) => lines.length > 0);
}

function tokens (cells) {
  const found = [];
  for (const cell of cells) {
    for (const match of cell.matchAll(/`([^`]+)`/g)) found.push(match[1]);
  }
  return found;
}

const failing = (message) => {
  const verdict = validateMessage(message);
  return { verdict, failed: !verdict.ok };
};

export function run (h) {
  h.section(name);

  // --- the lists are the documented lists -------------------------------
  const contributing = h.read('CONTRIBUTING.md');
  const typeCells = tableCells(contributing, '### 5.2 Types', '### 5.3 Scopes');
  const scopeCells = tableCells(contributing, '### 5.3 Scopes', '### 5.4 Subject line rules');
  h.assert('CONTRIBUTING.md has a 5.2 types table', Boolean(typeCells && typeCells.length));
  h.assert('CONTRIBUTING.md has a 5.3 scopes table', Boolean(scopeCells && scopeCells.length));

  const documentedTypes = tokens(typeCells || []).sort();
  const documentedScopes = tokens(scopeCells || []).sort();
  h.assert(
    'the type list matches CONTRIBUTING.md section 5.2',
    documentedTypes.join(',') === [...TYPES].sort().join(','),
    'documented: ' + documentedTypes.join(',') + ' / script: ' + [...TYPES].sort().join(',')
  );
  h.assert(
    'the scope list matches CONTRIBUTING.md section 5.3',
    documentedScopes.join(',') === [...SCOPES].sort().join(','),
    'documented: ' + documentedScopes.join(',') + ' / script: ' + [...SCOPES].sort().join(',')
  );

  // PROP-32: the surface scopes are the hook files, and `content/hooks_useragent.js`
  // shipped for four rounds with no scope of its own - the only legal scope for a
  // UA fix was a neighbouring surface's name. The list is derived from the files
  // rather than restated, so adding a hook without a scope fails here.
  const hookSurfaces = readdirSync(join(h.ROOT, 'content'))
    .filter((file) => file.indexOf('hooks_') === 0 && file.endsWith('.ts'))
    .map((file) => file.slice('hooks_'.length, -'.ts'.length))
    .sort();
  const scopelessSurfaces = hookSurfaces.filter((surface) => SCOPES.indexOf(surface) === -1);
  h.assert(
    'every content/hooks_*.js surface has a commit scope',
    hookSurfaces.length >= 14 && scopelessSurfaces.length === 0,
    'no scope for: ' + scopelessSurfaces.join(', ') + ' (add it to SCOPES and CONTRIBUTING.md §5.3)'
  );

  // --- messages that must pass ------------------------------------------
  const good = [
    'fix(canvas): keep toDataURL stable across reloads',
    'feat: add per-origin noise to the sensors surface',
    'chore: merge pull request #7 from dinhdev666/fix/audit-round-4',
    'revert: restore the previous WebGL precision path' + EOL + EOL + 'This reverts commit 3d395350a072319f251814a1e3f5cc47fd24e245.',
    'feat(storage)!: rename ssConfig keys' + EOL + EOL + 'BREAKING CHANGE: configs written by v2.0.0 are migrated on first run.',
    'fix(screen): use the real device pixel ratio' + EOL + EOL + 'Fixes #18' + EOL + 'Co-authored-by: Nguyen Van A <a@example.com>',
    // Prose that names the token mid-paragraph is not a footer, so it must not
    // demand a "!" the subject does not need.
    'fix(core): keep the seed stable' +
      EOL +
      EOL +
      'The watcher no longer reads a stale' +
      EOL +
      'BREAKING CHANGE: token out of a wrapped paragraph.',
    // Section 5.7 puts "Refs #12" on its own line and the breaking paragraph
    // after it; a footer that follows a footer is still a footer.
    'feat(storage)!: rename the keys' +
      EOL +
      EOL +
      'Refs #12' +
      EOL +
      'BREAKING CHANGE: configs written by v2.0.0 are read-only until the' +
      EOL +
      'migration runs.',
  ];
  for (const message of good) {
    const verdict = validateMessage(message);
    h.assert(
      'accepts ' + JSON.stringify(message.split(EOL)[0]),
      verdict.ok,
      verdict.errors.join('; ')
    );
  }

  // --- messages that must fail, one rule each ---------------------------
  const bad: Array<[string, string, RegExp]> = [
    ['an empty message', '', /empty/],
    ['a missing type', 'Update stuff', /not "type\(scope\): subject"/],
    ['an unknown type', 'improvement: speed up the PRNG', /unknown type/],
    ['a missing colon-space', 'fix:bug', /not "type\(scope\): subject"/],
    ['an unknown scope', 'fix(frames): inject the page world', /not in the CONTRIBUTING/],
    ['an uppercase subject', 'fix: Added a new thing', /starts uppercase/],
    ['a trailing period', 'fix: add a new thing.', /ends with a period/],
    ['an over-long first line', 'fix(canvas): ' + 'a'.repeat(MAX_HEADER), /the limit is 72/],
    [
      'a body without a blank line',
      'fix: add a new thing' + EOL + 'why: because it was missing',
      /second line must be blank/,
    ],
    ['"!" without a footer', 'feat(core)!: rename the seed fields', /no BREAKING CHANGE: footer/],
    [
      'a footer without "!"',
      'feat(core): rename the seed fields' + EOL + EOL + 'BREAKING CHANGE: keys moved.',
      /no "!" after the type/,
    ],
    ['a revert without a SHA', 'revert: undo the canvas change', /must reference the reverted commit SHA/],
    [
      'a GitHub merge commit',
      'Merge pull request #7 from dinhdev666/fix/audit-round-4',
      /git-generated message/,
    ],
  ];
  for (const [label, message, expected] of bad) {
    const { verdict, failed } = failing(message);
    const hit = verdict.errors.some((error) => expected.test(error));
    h.assert('rejects ' + label, failed && hit, verdict.errors.join('; ') || 'the message passed');
  }

  // --- warnings never fail a build --------------------------------------
  const longBody =
    'fix(core): keep the seed stable' +
    EOL +
    EOL +
    'x'.repeat(200);
  const warned = validateMessage(longBody);
  h.assert('a long body line is a warning, not an error', warned.ok, warned.errors.join('; '));
  h.assert(
    'a long body line is still reported',
    warned.warnings.some((warning) => /exceed 72/.test(warning)),
    warned.warnings.join('; ')
  );
  const pastTense = validateMessage('fix: added a new hook');
  h.assert('a past-tense subject is a warning, not an error', pastTense.ok, pastTense.errors.join('; '));

  // --- documented examples are really conforming ------------------------
  const limits = /max (\d+) characters/i.exec(
    contributing.slice(
      contributing.indexOf('### 5.1 Format'),
      contributing.indexOf('### 5.2 Types')
    )
  );
  h.assert('CONTRIBUTING.md states the subject limit', Boolean(limits));
  h.assert(
    'the documented subject limit is the enforced one',
    limits && Number(limits[1]) === MAX_HEADER,
    'documented: ' + (limits ? limits[1] : '?') + ' / script: ' + MAX_HEADER
  );

  const subjectBlocks = fencedBlocks(
    contributing,
    '### 5.4 Subject line rules',
    '### 5.5 Body'
  );
  h.assert('section 5.4 has a Good and a Bad example block', subjectBlocks.length >= 2);
  for (const line of subjectBlocks[0] || []) {
    const verdict = validateMessage(line);
    h.assert(
      'the documented good example passes: ' + JSON.stringify(line),
      verdict.ok,
      verdict.errors.join('; ')
    );
  }
  for (const line of subjectBlocks[1] || []) {
    const verdict = validateMessage(line.split('<-')[0].trim());
    h.assert(
      'the documented bad example fails: ' + JSON.stringify(line.slice(0, 34)),
      !verdict.ok,
      'the validator accepted a message the document calls bad'
    );
  }

  const repositoryExamples = fencedBlocks(
    contributing,
    '### 5.9 Examples for this repository',
    '### 5.10'
  );
  h.assert(
    'section 5.9 has the repository example block',
    repositoryExamples.length === 1 && repositoryExamples[0].length > 0
  );
  for (const line of repositoryExamples[0] || []) {
    const verdict = validateMessage(line);
    h.assert(
      'the repository example passes: ' + JSON.stringify(line),
      verdict.ok,
      verdict.errors.join('; ')
    );
  }

  // --- the edge cases a review of this gate surfaced ---------------------
  const edge = [
    // An astral character is one character, so this header is exactly 72.
    ['a 72-character header with an emoji', 'fix: ' + 'a'.repeat(66) + '\u{1F389}', true],
    ['a 73-character header with an emoji', 'fix: ' + 'a'.repeat(67) + '\u{1F389}', false],
    ['an uppercase first letter outside ASCII', 'fix: \u00C4ndern der Zeitgeber', false],
    ['an ideographic full stop', 'fix: add the clock\u3002', false],
    ['a scope list without spaces', 'fix(canvas,webgl): split the paint path', false],
    ['a scope list with a space', 'fix(canvas, webgl): split the paint path', false],
    ['an empty scope', 'fix(): keep the seed stable', false],
    ['a padded scope', 'fix( canvas ): keep the seed stable', false],
    ['a subject with a trailing space and no body', 'fix: keep the seed stable ', false],
  ];
  for (const [label, message, expected] of edge) {
    const verdict = validateMessage(message);
    h.assert(
      (expected ? 'accepts ' : 'rejects ') + label,
      verdict.ok === expected,
      verdict.ok ? 'the message passed' : verdict.errors.join('; ')
    );
  }

  // An unreadable message file is "could not check" (2), never the "this
  // message is non-conforming" code (1) a commit-msg hook acts on.
  const missingFile = main(['--file', 'no-such-commit-message.txt']);
  h.assert('a missing --file exits 2, not a stack trace', missingFile === 2, 'exit ' + missingFile);
  // HEAD..HEAD, not HEAD~1..HEAD: CI checks out with the default depth of one,
  // where a parent commit does not exist and this assertion would fail the unit
  // job on a clone that is perfectly fine.
  //
  // IMPROVEMENTS-T6: an explicit range that resolves to NO commits is "could
  // not check" (2), not a vacuous pass - it used to print "nothing to check"
  // and return 0, so a CI run with a wrong base branch reported green having
  // linted nothing. `--all` is the mode where an empty history is honest.
  const equalsForm = main(['--range=HEAD..HEAD']);
  h.assert('an empty explicit --range exits 2, not 0', equalsForm === 2, 'exit ' + equalsForm);
  // No `--all` counterpart here: on CI the checked-out commit is the merge of
  // the branch into its base, whose message is not a Conventional Commit, so
  // `--all` legitimately exits 1 there and 0 on a branch.
  // IMPROVEMENTS-L11: the positive control for the range form is the case
  // BELOW, not the one above - a non-conforming message through `--range HEAD`
  // must exit 1 (a blanket exit 2 would fail it), while an empty range is 2.


  // The list rule must be the reason, not an accident of the kebab-case regex.
  const listVerdict = validateMessage('fix(canvas,webgl): split the paint path');
  h.assert(
    'a scope list is refused for being a list',
    listVerdict.errors.some((error) => /one scope per commit/.test(error)),
    listVerdict.errors.join('; ')
  );

  // A message that contains the field separator `git log` used before `-z` must
  // arrive whole: a truncated message loses the footer after it, and a lost
  // footer turns a broken message into a pass.
  const repo = mkdtempSync(join(tmpdir(), 'ss-commit-msg-repo-'));
  try {
    const git = (args, input?) =>
      execFileSync(
        'git',
        ['-c', 'user.name=A', '-c', 'user.email=a@b.c', ...args],
        { cwd: repo, encoding: 'utf8', input }
      );
    git(['init', '-q']);
    // The separator sits in the body; the footer after it decides the verdict.
    // The header has no "!", so a footer read as present is a failure (exit 1)
    // and a truncated message is a pass (exit 0).
    git(
      ['commit', '-q', '--allow-empty', '-F', '-'],
      'feat(storage): rename the keys' +
        EOL +
        EOL +
        'body with a stray separator \u001f and more text' +
        EOL +
        'and a paragraph break next' +
        EOL +
        EOL +
        'BREAKING CHANGE: keys moved.'
    );
    const framed = spawnSync(
      process.execPath,
      ['--import', 'tsx', join(h.ROOT, 'scripts', 'commit-msg.ts'), '--range', 'HEAD'],
      { cwd: repo, encoding: 'utf8' }
    );
    h.assert(
      'a message containing the field separator is judged whole',
      framed.status === 1,
      'exit ' + framed.status + ', stdout ' + JSON.stringify(framed.stdout || '')
    );
  } catch (error) {
    h.assert(
      'a message containing the field separator is judged whole',
      false,
      'could not build the fixture: ' + String(error.message)
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }


  // A validator that exits 0 without output is the worst failure this gate can
  // have, and it happened: on macOS `/tmp` is a symlink to `/private/tmp`, so
  // `argv[1] === import.meta.url` never matched, `main()` never ran, and a copy
  // invoked from a linked path passed every message. The copy below is reached
  // through a directory link to reproduce exactly that, and a non-conforming
  // message must still exit 1.
  const realDir = mkdtempSync(join(tmpdir(), 'ss-commit-msg-real-'));
  const linkRoot = mkdtempSync(join(tmpdir(), 'ss-commit-msg-link-'));
  const linkDir = join(linkRoot, 'link');
  try {
    symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(
      join(realDir, 'copy.ts'),
      readFileSync(join(h.ROOT, 'scripts', 'commit-msg.ts'))
    );
    const throughLink = spawnSync(
      process.execPath,
      ['--import', 'tsx', join(linkDir, 'copy.ts'), '--message', 'Update stuff'],
      { encoding: 'utf8' }
    );
    h.assert(
      'the validator still judges a message when run through a symlinked path',
      throughLink.status === 1,
      'exit ' + throughLink.status + ', stdout ' + JSON.stringify(throughLink.stdout || '')
    );
  } catch (error) {
    // A sandbox that forbids links cannot exercise this; say so rather than
    // reporting a pass that was never checked.
    h.assert(
      'the validator resolves its own path through realpathSync',
      /realpathSync\(fileURLToPath\(import\.meta\.url\)\)/.test(
        readFileSync(join(h.ROOT, 'scripts', 'commit-msg.ts'), 'utf8')
      ),
      'could not create a link: ' + String(error.message)
    );
  } finally {
    rmSync(realDir, { recursive: true, force: true });
    rmSync(linkRoot, { recursive: true, force: true });
  }

  // --- the gate is actually wired into CI and pnpm ----------------------
  const workflow = h.read('.github/workflows/commit-lint.yml');
  // IP-63: the range is word-split into an ARRAY and expanded as `"${args[@]}"`,
  // so a range argument that happens to match a filename is never globbed. The
  // assertion pins both the array read and the quoted expansion, because the
  // unquoted `$ARGS` it replaced is exactly the shape that globbed. The second
  // command sits in a block `run:` scalar, so it has no `run:` prefix on its own
  // line - matching one would pin a spelling the workflow does not use.
  h.assert(
    'the CI workflow runs the validator',
    /read -r -a args <<< "\$ARGS"/.test(workflow) &&
      /node --import tsx "\$VALIDATOR" "\$\{args\[@\]\}"/.test(workflow) &&
      /node --import tsx scripts\/commit-msg\.ts "\$\{args\[@\]\}"/.test(workflow),
    'commit-lint.yml does not invoke scripts/commit-msg.ts for both events'
  );
  // A rule change and the message that needs it must be able to land in one
  // push: only a pull request is judged by the base copy.
  h.assert(
    'only a pull request is judged by the base validator',
    /if: github\.event_name == 'pull_request'/.test(workflow),
    'the base validator must not judge a push that changes the rule'
  );
  // A pull request carries its own scripts. Judging it with them would let a
  // contribution loosen the rule that checks it and still pass.
  h.assert(
    'the CI workflow judges a pull request with the base validator',
    /git cat-file -e "\$BASE_SHA:\$candidate"/.test(workflow) &&
      /BASE_VALIDATOR="\$candidate"/.test(workflow) &&
      /scripts\/commit-msg\.mjs/.test(workflow),
    'the base copy of the validator must be preferred over the branch copy'
  );
  h.assert(
    'the CI workflow fetches the full history it judges',
    /fetch-depth:\s*0/.test(workflow),
    'without fetch-depth 0 a shallow clone cannot resolve the range'
  );
  h.assert(
    'the CI workflow runs on pull requests and on main',
    /pull_request:/.test(workflow) && /branches:\s*\[main/.test(workflow),
    'commit-lint.yml must run on pull_request and on pushes to main'
  );
  // A `pull_request` checkout is the synthetic "Merge <sha> into <sha>" commit
  // GitHub builds, whose message nobody wrote. Judging `github.sha` there would
  // fail every pull request, so the head must come from the pull ref.
  h.assert(
    'the CI workflow judges the pull request head, not the synthetic merge',
    /refs\/pull\/\$PR_NUMBER\/head/.test(workflow),
    'a pull request range must end at refs/pull/<n>/head'
  );
  // A force-push reports a `before` the pushed history no longer contains.
  // Without the resolvability fallback that push resolves no range and the job
  // paints a red X on a correct history.
  h.assert(
    'the CI workflow handles an all-zero and an unreachable `before`',
    /0000000000000000000000000000000000000000/.test(workflow) &&
      /rev-parse --verify --quiet/.test(workflow),
    'a new branch and a force-push both need the --all fallback'
  );
  // IMPROVEMENTS-H3: an explicit range that resolves to no commits is an error
  // (exit 2) since round 5, and a rewind push or a pull request already contained
  // in its base produces exactly that - a red X no commit message can fix.
  h.assert(
    'the CI workflow falls back when the range resolves to no commits',
    /empty_range \(\)/.test(workflow) &&
      /rev-list --count/.test(workflow) &&
      (workflow.match(/empty_range "\$BASE_SHA"/g) || []).length === 2,
    'both the push and the pull request range need the empty-range fallback'
  );
  const pkg = JSON.parse(h.read('package.json'));
  h.assert(
    'package.json exposes the gate as lint:commits',
    typeof pkg.scripts['lint:commits'] === 'string' &&
      pkg.scripts['lint:commits'].includes('scripts/commit-msg.ts'),
    'expected "lint:commits": "node --import tsx scripts/commit-msg.ts ..." in package.json'
  );
}
