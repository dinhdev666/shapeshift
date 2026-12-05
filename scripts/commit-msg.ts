// ShapeShift - the Conventional Commits gate described in CONTRIBUTING.md
// section 5.
//
// Usage:
//   node scripts/commit-msg.ts --all                # every commit reachable from HEAD
//   node scripts/commit-msg.ts --range origin/main..HEAD
//   node scripts/commit-msg.ts --file <path>        # one message file (commit-msg hook)
//   node scripts/commit-msg.ts --message "fix(core): keep the seed stable"
//   node scripts/commit-msg.ts --all --verbose      # also print warnings
//
// Exit status: 0 when every message conforms, 1 when at least one does not,
// 2 when the arguments or the revision range cannot be resolved.
//
// The rules below are a direct transcription of CONTRIBUTING.md section 5:
// the type comes from the section 5.2 table, the scope from the section 5.3
// table, and the subject rules from section 5.4. The subject length is the
// whole first line, type, scope and separator included.
//
// Deliberately NOT enforced: whether a sentence is really in the imperative
// mood, and the 72-column body wrap. Both need judgement a script cannot make
// (a body line that is a URL or a shell command has no meaningful wrap), so
// they are reported as warnings under --verbose and never fail a build.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// CONTRIBUTING.md section 5.2.
export const TYPES = [
  'feat',
  'fix',
  'perf',
  'refactor',
  'docs',
  'test',
  'build',
  'ci',
  'chore',
  'style',
  'revert',
];

// CONTRIBUTING.md section 5.3. A scope outside this list is an error: the
// table is the contract, and a commit that needs a new area documents it in
// CONTRIBUTING.md first instead of inventing a scope that tooling cannot know.
export const SCOPES = [
  // Protected surfaces (content/hooks_*.js).
  'canvas',
  'webgl',
  'audio',
  'webrtc',
  'fonts',
  'screen',
  'navigator',
  'timezone',
  'sensors',
  'touch',
  'media',
  'geolocation',
  'detection',
  // PROP-32: content/hooks_useragent.js shipped without a scope, so the only
  // legal scope for a UA fix was a neighbouring surface's name.
  'useragent',
  // Areas.
  'core',
  'content',
  'background',
  'popup',
  'options',
  'storage',
  'manifest',
  'scripts',
  'deps',
  'release',
];

// CONTRIBUTING.md section 5.4: the limit covers the whole first line.
export const MAX_HEADER = 72;
// Section 5.1 / 5.5: the body wraps at 72 columns. A warning, not an error.
const MAX_BODY_LINE = 72;

const HEADER_RE = /^([a-z]+)(?:\(([^()]*)\))?(!)?: (.+)$/;
// Shapes git itself writes, so a failure names the real problem ("this is a
// GitHub merge commit") instead of the cryptic "expected type(scope): subject".
const GIT_GENERATED = [
  /^Merge (pull request|branch|remote-tracking branch|tag|commit) /,
  /^Revert "/,
  /^fixup! /,
  /^squash! /,
];
// Past-tense and third-person openings, the shapes that most often mean the
// subject is not imperative. Heuristic, so a warning.
const NON_IMPERATIVE = [
  'added',
  'adds',
  'adding',
  'bumped',
  'bumps',
  'changed',
  'changes',
  'changing',
  'cleaned',
  'created',
  'creates',
  'deleted',
  'deletes',
  'fixes',
  'fixed',
  'fixing',
  'implemented',
  'implements',
  'improved',
  'improves',
  'moved',
  'moves',
  'removed',
  'removes',
  'removing',
  'renamed',
  'renames',
  'refactored',
  'refactors',
  'reverted',
  'reverts',
  'updated',
  'updates',
  'updating',
];

// One footer line, in the shapes section 5.7 lists: a token followed by ": ",
// or a token followed by an issue reference. Used only to decide whether the
// line above a BREAKING CHANGE paragraph is a footer or ordinary prose.
const FOOTER_LINE = /^(?:[A-Za-z][A-Za-z-]*(?:[ -][A-Za-z-]+)*: |[A-Za-z][A-Za-z-]* #\d+)/;

/** True when a body line has the shape of a footer. */
function looksLikeFooterLine (line) {
  return FOOTER_LINE.test(line);
}

/**
 * Check one commit message against CONTRIBUTING.md section 5.
 *
 * The function is pure: it reads nothing but the string it is given, so the
 * unit suite can assert every rule without a repository.
 * @param {string} raw - The complete commit message, as `git log %B` returns it.
 * @returns {{ ok: boolean, errors: string[], warnings: string[], header: string }}
 *   The verdict, the reasons, and the first line that was judged.
 */
export function validateMessage (raw) {
  const errors = [];
  const warnings = [];
  // Strip only the newlines git appends. `replace(/\s+$/, '')` also removed a
  // trailing space on the subject, which made the trailing-whitespace rule
  // below impossible to trigger on a message that has no body.
  const text = String(raw)
    .replace(/\r\n?/g, String.fromCharCode(10))
    .replace(/[\n]+$/, '');
  const lines = text.split(String.fromCharCode(10));
  const header = lines[0] || '';
  const body = lines.slice(1);

  if (header.trim() === '') {
    return { ok: false, errors: ['the message is empty'], warnings, header };
  }

  // A message git generated for us: name it, then still check it as a message.
  const generated = GIT_GENERATED.some((re) => re.test(header));
  if (generated) {
    errors.push(
      'this is a git-generated message (' +
        JSON.stringify(header.slice(0, 40)) +
        '), not a conventional one; merges and reverts are subject to the same rules'
    );
  }

  // Section 5.4 counts characters, so an astral symbol (an emoji in a subject)
  // is one character, not the two UTF-16 units `String.length` reports.
  const headerLength = [...header].length;
  if (headerLength > MAX_HEADER) {
    errors.push(
      'the first line is ' +
        headerLength +
        ' characters, the limit is ' +
        MAX_HEADER +
        ': ' +
        JSON.stringify(header)
    );
  }

  const match = HEADER_RE.exec(header);
  if (!match) {
    if (!generated) {
      errors.push(
        'the first line is not "type(scope): subject" - expected one of ' +
          TYPES.join(', ') +
          ', then ": ", then a lowercase subject: ' +
          JSON.stringify(header)
      );
    }
  } else {
    const type = match[1];
    const scope = match[2];
    const subject = match[4];
    if (!TYPES.includes(type)) {
      errors.push(
        'unknown type ' +
          JSON.stringify(type) +
          '; allowed types are ' +
          TYPES.join(', ')
      );
    }
    if (scope !== undefined) {
      // Section 5.1 gives one slot for one area, and section 5.3's table is
      // one area per scope. A list is refused rather than tolerated, because
      // "feat(worker,ui)" is the shape that put seven out-of-table scopes into
      // this history in the first place.
      if (scope.includes(',')) {
        errors.push(
          'the scope is a list (' +
            JSON.stringify(scope) +
            '); section 5.1 takes one scope per commit - split the commit, or name the area it really touches'
        );
      } else if (scope.trim() === '') {
        errors.push('the scope is empty; drop the parentheses entirely');
      } else if (scope !== scope.trim()) {
        errors.push(
          'the scope has surrounding whitespace (' + JSON.stringify(scope) + ')'
        );
      } else if (!/^[a-z][a-z0-9-]*$/.test(scope)) {
        errors.push(
          'scope ' + JSON.stringify(scope) + ' is not lowercase kebab-case'
        );
      } else if (!SCOPES.includes(scope)) {
        errors.push(
          'scope ' +
            JSON.stringify(scope) +
            ' is not in the CONTRIBUTING.md section 5.3 table; use one of ' +
            SCOPES.join(', ') +
            ', or add the area to that table first'
        );
      }
    }
    if (subject !== subject.trim()) {
      errors.push('the subject has leading or trailing whitespace');
    }
    // ASCII "." plus the full-width and ideographic stops a non-English
    // subject can end with; section 5.4 forbids the period in any script.
    if (/[.\u3002\uFF0E\u06D4\u0964]$/u.test(subject)) {
      errors.push('the subject ends with a period; drop it');
    }
    // `\p{Lu}` rather than `[A-Z]`: "fix: Ändern der Zeitgeber" starts
    // uppercase too, and the ASCII-only class let it through.
    if (/^\p{Lu}/u.test(subject)) {
      errors.push(
        'the subject starts uppercase (' +
          JSON.stringify(subject.slice(0, 30)) +
          '); section 5.4 asks for a lowercase first letter'
      );
    }
    const firstWord = subject.split(/[\s:]/)[0].toLowerCase();
    if (NON_IMPERATIVE.includes(firstWord)) {
      warnings.push(
        'the subject may not be imperative (' +
          JSON.stringify(firstWord) +
          '); section 5.4 asks for "add", not "added"'
      );
    }
    if (subject.includes('  ')) {
      warnings.push('the subject has a double space');
    }
  }

  // Section 5.1: the body is separated from the subject by one blank line.
  if (body.length > 0 && body.some((line) => line.trim() !== '')) {
    if (body[0].trim() !== '') {
      errors.push(
        'the second line must be blank; it separates the subject from the body'
      );
    }
  }

  // A footer line starts a block: the line above it is blank, or is itself a
  // footer. Both halves matter. Without the first, prose that merely names the
  // token - "…and the BREAKING CHANGE: footer is checked…", wrapped mid-
  // paragraph - was read as a footer and demanded a "!" the subject correctly
  // did not have. Without the second, the ordering section 5.7 recommends
  // ("Refs #12" on its own line, then the BREAKING CHANGE paragraph) reported
  // the footer as missing.
  const breakingFooter = body.some((line, index) => {
    // IMP-79: the pattern used to demand a trailing SPACE, so the legal form
    // CONTRIBUTING.md §5.6 prints - the token on its own line and the paragraph
    // on the next one - was rejected as "no BREAKING CHANGE: footer" while the
    // header's "!" was reported as the error. `(\s|$)` accepts both shapes and
    // still refuses prose that merely names the token mid-paragraph, which is
    // what the block-boundary test below is for.
    if (!/^BREAKING[ -]CHANGE:(\s|$)/.test(line)) return false;
    if (index === 0) return true;
    const previous = body[index - 1];
    return previous.trim() === '' || looksLikeFooterLine(previous);
  });
  const bang = /^[a-z]+(?:\([a-z0-9,-]+\))?!/.test(header);
  if (bang && !breakingFooter) {
    errors.push(
      'the header carries "!" but there is no BREAKING CHANGE: footer; section 5.6 requires both'
    );
  }
  if (breakingFooter && !bang) {
    errors.push(
      'there is a BREAKING CHANGE: footer but no "!" after the type; section 5.6 requires both'
    );
  }

  // Section 5.2: a revert body must name the commit it reverts.
  if (match && match[1] === 'revert' && !/[0-9a-f]{7,40}/.test(body.join(' '))) {
    errors.push('a revert must reference the reverted commit SHA in the body');
  }

  const longLines = body.filter((line) => line.length > MAX_BODY_LINE);
  if (longLines.length > 0) {
    warnings.push(
      longLines.length +
        ' body line(s) exceed ' +
        MAX_BODY_LINE +
        ' columns; section 5.5 wraps the body at 72'
    );
  }

  return { ok: errors.length === 0, errors, warnings, header };
}

/**
 * Every commit in a revision range, oldest first.
 *
 * `git log %B` rather than `git show`: `%B` is the raw message with its body
 * and footers intact, which is what the rules above judge. `-z` separates the
 * commits with NUL, so a message that contains a control character still
 * arrives whole instead of being cut at the separator.
 * @param {string} spec - A revision or range, e.g. `HEAD` or `origin/main..HEAD`.
 * @returns {{ sha: string, short: string, merge: boolean, message: string }[]}
 * @throws {Error} When git cannot resolve the range at all.
 */
function readCommits (spec) {
  let out;
  try {
    out = execFileSync(
      'git',
      ['log', '-z', '--reverse', '--pretty=format:%H%x1f%P%x1f%B', spec, '--'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
  } catch (error) {
    throw new Error(
      'cannot read commits for ' +
        JSON.stringify(spec) +
        ': ' +
        String(error.stderr || error.message).trim()
    );
  }
  return out
    .replace(/^\u0000/, '')
    .split('\u0000')
    .filter((chunk) => chunk.trim() !== '')
    .map((chunk) => {
      const [sha, parents, ...rest] = chunk.split('\u001f');
      const message = rest.join('\u001f').replace(/^\u000a/, '');
      return {
        sha,
        short: sha.slice(0, 7),
        merge: parents.trim().split(/\s+/).filter(Boolean).length > 1,
        message,
      };
    });
}

/** Parse argv into the mode this run should use. */
function parseArgs (argv) {
  const args: any = { mode: null, spec: '', verbose: false, message: '', file: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--verbose' || arg === '-v') args.verbose = true;
    else if (arg === '--all') {
      args.mode = 'all';
      args.spec = 'HEAD';
    } else if (arg === '--range' || arg === '--rev') {
      args.mode = 'range';
      args.spec = argv[++i] || '';
    } else if (arg.startsWith('--range=') || arg.startsWith('--rev=')) {
      args.mode = 'range';
      args.spec = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--message' || arg === '-m') {
      args.mode = 'message';
      args.message = argv[++i] || '';
    } else if (arg.startsWith('--message=')) {
      args.mode = 'message';
      args.message = arg.slice('--message='.length);
    } else if (arg === '--file' || arg === '-F') {
      args.mode = 'file';
      args.file = argv[++i] || '';
    } else if (arg.startsWith('--file=')) {
      args.mode = 'file';
      args.file = arg.slice('--file='.length);
    } else if (arg === '--help' || arg === '-h') {
      args.mode = 'help';
    } else if (!args.mode && /\.{2,3}/.test(arg)) {
      args.mode = 'range';
      args.spec = arg;
    } else {
      process.stderr.write('commit-msg: unknown argument ' + JSON.stringify(arg) + '\n');
      args.mode = 'help';
      args.invalid = true;
    }
  }
  if (!args.mode) {
    // No mode means "check the branch being worked on", which is the useful
    // default for a human typing the command and harmless in CI, where an
    // explicit --range or --all is always passed.
    args.mode = 'all';
    args.spec = 'HEAD';
  }
  return args;
}

const HELP = [
  'Usage: node scripts/commit-msg.ts [--all | --range <rev-range> | --file <path> | --message <text>] [--verbose]',
  '',
  'Checks commit messages against CONTRIBUTING.md section 5 (Conventional Commits).',
  '  --all              every commit reachable from HEAD',
  '  --range <revs>     one revision range, e.g. origin/main..HEAD',
  '  --file <path>      one message file, e.g. from a commit-msg hook',
  '  --message <text>   one message on the command line',
  '  --verbose          print warnings as well as errors',
].join('\n');

/** Report one verdict; returns true when the message passed. */
function report (label, result, verbose) {
  if (result.ok) {
    if (verbose) console.log('  ok    ' + label + '  ' + result.header);
    else console.log('  ok    ' + label);
    if (verbose) for (const warning of result.warnings) console.log('        warn: ' + warning);
    return true;
  }
  console.log('  FAIL  ' + label + '  ' + result.header);
  for (const error of result.errors) console.log('        ' + error);
  if (verbose) for (const warning of result.warnings) console.log('        warn: ' + warning);
  return false;
}

/** Entry point. Returns the process exit code instead of calling exit(). */
export function main (argv) {
  const args = parseArgs(argv);
  if (args.mode === 'help') {
    process.stdout.write(HELP + '\n');
    return args.invalid ? 2 : 0;
  }

  if (args.mode === 'message' || args.mode === 'file') {
    const label = args.mode === 'file' ? args.file : '(command line)';
    let text = args.message;
    if (args.mode === 'file') {
      // A commit-msg hook pointed at a stale path must print the reason and
      // exit 2 ("could not check"), never a Node stack trace with exit 1,
      // which is the code that means "this message is non-conforming".
      try {
        text = readFileSync(args.file, 'utf8');
      } catch (error) {
        process.stderr.write(
          'commit-msg: cannot read ' +
            JSON.stringify(args.file) +
            ': ' +
            String(error.message).trim() +
            '\n'
        );
        return 2;
      }
    }
    const result = validateMessage(text);
    report(label, result, args.verbose);
    return result.ok ? 0 : 1;
  }

  if (args.mode === 'range' && args.spec === '') {
    process.stderr.write('commit-msg: --range needs a revision range\n');
    return 2;
  }

  let commits;
  try {
    commits = readCommits(args.spec);
  } catch (error) {
    process.stderr.write('commit-msg: ' + error.message + '\n');
    return 2;
  }
  if (commits.length === 0) {
    // IMPROVEMENTS-T6: an explicit range that resolves to nothing used to
    // print "nothing to check" and return 0 - a vacuous PASS, while a range
    // that could not be resolved at all returned 2. CI passes an explicit
    // range, so a wrong one (a base branch that does not exist yet, a
    // force-pushed history) reported green having linted no commit. `--all`
    // on a repository with no commits is the only empty case that is honest
    // to pass.
    if (args.mode === 'range') {
      process.stderr.write('commit-msg: range ' + JSON.stringify(args.spec) +
        ' resolved to no commits\n');
      return 2;
    }
    console.log('commit-msg: no commits in ' + JSON.stringify(args.spec) + ', nothing to check');
    return 0;
  }

  let failures = 0;
  let warnings = 0;
  for (const commit of commits) {
    const result = validateMessage(commit.message);
    warnings += result.warnings.length;
    const label = commit.short + (commit.merge ? ' (merge)' : '');
    if (!report(label, result, args.verbose)) failures++;
  }

  const checked = commits.length;
  const summary =
    (failures === 0 ? 'PASS' : 'FAIL') +
    ' - ' +
    (checked - failures) +
    '/' +
    checked +
    ' commit message' +
    (checked === 1 ? '' : 's') +
    ' conform to CONTRIBUTING.md section 5';
  console.log('');
  console.log(summary + (warnings > 0 ? ' (' + warnings + ' warning(s), --verbose to see them)' : ''));
  return failures === 0 ? 0 : 1;
}

// "Was this file executed, or imported?" Comparing `import.meta.url` with
// `pathToFileURL(process.argv[1])` answers it for a plain path and answers it
// WRONG through a symlinked one: on macOS `/tmp` is a link to `/private/tmp`, so
// a copy run from `/tmp/...` never entered main() and exited 0 with no output -
// a validator that silently passes is worse than one that fails. Both sides go
// through realpathSync, and a path that cannot be resolved is not "direct".
function invokedDirectly () {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = main(process.argv.slice(2));
}
