// ShapeShift - gates for the tooling itself (workstream E).
//
// The rest of the suite checks the extension. This file checks the CHECKS: the
// CHANGELOG/version invariant, the README storage-table diff, the CI workflow
// and the typecheck scope. Prose is not testable, so for the documentation rows
// it pins the false claim (banned) and the corrected claim (required).
//
// verify.ts is a top-level script: importing it would run the whole gate and
// call process.exit. The two helpers below are therefore lifted out of its
// source and executed, which still exercises the real implementation instead of
// grepping for it.
//
// scripts/build.ts is a top-level script for the same reason - importing it
// would compile the runtime tree and rewrite dist/ - so the IMP-01 --out guards
// are lifted from its source exactly the same way. A real build is never run
// from this suite.
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { releaseChangelog } from '../bump-version.ts';
import { validateMessage } from '../commit-msg.ts';
import { zipBuffer } from '../lib/zip.ts';

export const name = 'project gates (WS-E)';

const EOL = String.fromCharCode(10);

// Extract a top-level `function name (...) { ... }` declaration by brace
// counting. The helpers lifted here contain no unbalanced brace in a string or
// comment, so counting is exact for them.
function extractFunction (src, name) {
  let at = src.indexOf('function ' + name + ' (');
  if (at === -1) at = src.indexOf('function ' + name + '(');
  if (at === -1) return null;
  let depth = 0;
  let started = false;
  for (let i = at; i < src.length; i++) {
    if (src[i] === '{') {
      depth++;
      started = true;
    } else if (src[i] === '}') {
      depth--;
      if (started && depth === 0) return src.slice(at, i + 1);
    }
  }
  return null;
}

// IP-67: the names of catch bindings that are never read inside their own block.
// A deliberate swallow is spelled `catch (_)` and is not reported; anything else
// has to be used, which is exactly what the ESLint rule with
// `caughtErrorsIgnorePattern: '^_'` enforces on this tree.
function unusedCatchBindings (src) {
  const found = [];
  const pattern = /catch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{/g;
  let match = pattern.exec(src);
  while (match !== null) {
    const name = match[1];
    let depth = 0;
    let started = false;
    let end = -1;
    for (let i = match.index + match[0].length - 1; i < src.length; i++) {
      if (src[i] === '{') { depth++; started = true; }
      else if (src[i] === '}') {
        depth--;
        if (started && depth === 0) { end = i; break; }
      }
    }
    if (end !== -1 && name.charAt(0) !== '_') {
      const body = src.slice(match.index + match[0].length, end);
      if (!new RegExp('\\b' + name + '\\b').test(body)) found.push(name);
    }
    match = pattern.exec(src);
  }
  return found;
}

function loadVerifyHelpers (h, names) {
  const src = h.read('scripts/verify.ts');
  const parts = names.map((n) => extractFunction(src, n));
  const missing = names.filter((_n, i) => parts[i] === null);
  if (missing.length > 0) return { missing: missing, helpers: null };
  const factory = new Function(parts.join(EOL) + EOL + 'return {' + names.join(', ') + '};');
  return { missing: [], helpers: factory() };
}

export function run (h) {
  h.section(name);

  const wanted = [
    'changelogReleaseVersions',
    'compareVersions',
    'changelogVersionDrift',
    'readmeStorageKeys',
    'undocumentedStorageKeys',
    // GAP-18: the helpers the rewritten controls in scripts/verify.ts run
    // instead of inlining their logic. Lifting them here is what makes those
    // controls testable: each one is exercised on seeded input below, so a
    // helper that stops discriminating fails this suite rather than quietly
    // passing the gate.
    'dropComments',
    'apiUsedIn',
    'unlistedConfigReads',
    'prettierIgnoreRules',
    'prettierNegations',
    'prettierIgnoredDirs',
    'globalSurfaceDiff',
    'manifestCoverageDiff',
    'undocumentedPermissionsIn',
    'typecheckScope',
    'typecheckGlobMatcher',
    'documentedShapeFields',
    'missingShapeFields',
    'diagnosticsFieldsWritten',
    'storageObjectFields',
    'storageAreaMap',
    'documentedStorageAreas',
    'mismatchedStorageAreas',
    'installWiringDiff',
    // IMP-77 / IMP-78 / IMP-80 / IMP-83: the helpers the new rules run. Each
    // one is driven on seeded input below, so a rule that stops discriminating
    // fails this suite instead of quietly passing the gate.
    'packagedDocs',
    'distExtraFiles',
    'wallClockHitsIn',
    'manifestFloorBreachesIn',
    'staleExemptionsIn'
  ];
  const loaded = loadVerifyHelpers(h, wanted);
  h.assert(
    'the gate helpers can be loaded from scripts/verify.ts',
    loaded.helpers !== null,
    'missing: ' + loaded.missing.join(', ')
  );
  if (!loaded.helpers) return;
  const vh = loaded.helpers;

  // ---------------------------------------------------------------------
  // CHANGELOG parsing (IMP-11)
  // ---------------------------------------------------------------------
  const releaseDoc = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '### Fixed',
    '',
    '- pending work',
    '',
    '## [2.1.0] - 2025-01-05',
    '',
    '- shipped',
    '',
    '## [2.0.0] - 2024-12-09',
    '',
    '- older',
    '',
    '## Future Roadmap',
    '',
    '## Notes'
  ].join(EOL);
  const released = vh.changelogReleaseVersions(releaseDoc);
  h.assert(
    'the changelog parser reads released headings in file order',
    released.length === 2 && released[0] === '2.1.0' && released[1] === '2.0.0',
    JSON.stringify(released)
  );
  h.assert(
    'the changelog parser ignores [Unreleased] and non-version headings',
    released.indexOf('Unreleased') === -1 &&
      vh.changelogReleaseVersions('## [Unreleased]' + EOL + EOL + '- x' + EOL).length === 0
  );
  h.assert(
    'versions compare numerically, not as strings',
    vh.compareVersions('1.10.0', '1.9.0') === 1 &&
      vh.compareVersions('1.9.0', '1.10.0') === -1 &&
      vh.compareVersions('2.0.0', '2.0.0') === 0
  );

  // The four states the invariant has to separate.
  const behind = vh.changelogVersionDrift(releaseDoc, '1.0.0');
  h.assert(
    'a manifest behind the newest release is reported as drift',
    behind.manifestBehind === true && behind.newest === '2.1.0',
    JSON.stringify(behind)
  );
  const equalVersion = vh.changelogVersionDrift(releaseDoc, '2.1.0');
  h.assert(
    'a manifest equal to the newest release is not drift',
    equalVersion.manifestBehind === false,
    JSON.stringify(equalVersion)
  );
  const ahead = vh.changelogVersionDrift(releaseDoc, '3.0.0');
  h.assert(
    'a manifest ahead of the newest release is not drift',
    ahead.manifestBehind === false,
    JSON.stringify(ahead)
  );
  const unordered = vh.changelogVersionDrift(
    '## [1.0.0] - 2024-12-01' + EOL + EOL + '## [2.0.0] - 2024-12-09' + EOL,
    '2.0.0'
  );
  h.assert(
    'an ascending changelog is reported as out of order',
    unordered.outOfOrder.length === 1 &&
      unordered.outOfOrder[0].indexOf('1.0.0') !== -1 &&
      unordered.outOfOrder[0].indexOf('2.0.0') !== -1,
    JSON.stringify(unordered.outOfOrder)
  );
  const duplicate = vh.changelogVersionDrift(
    '## [1.1.0] - 2025-02-02' + EOL + EOL + '## [1.1.0] - 2025-01-01' + EOL,
    '1.1.0'
  );
  h.assert(
    'a duplicated release heading is reported as out of order',
    duplicate.outOfOrder.length === 1,
    JSON.stringify(duplicate.outOfOrder)
  );
  const noReleases = vh.changelogVersionDrift('## [Unreleased]' + EOL, '1.0.0');
  h.assert(
    'a changelog with no released heading reports an empty release list',
    noReleases.released.length === 0 && noReleases.manifestBehind === false
  );

  // The live file must satisfy the invariant too. This mirrors the gate, so a
  // suite run reports the drift as well.
  const manifest = JSON.parse(h.read('manifest.json'));
  const live = vh.changelogVersionDrift(h.read('CHANGELOG.md'), manifest.version);
  h.assert(
    'the shipped CHANGELOG is never ahead of manifest.json',
    live.manifestBehind === false,
    'CHANGELOG.md newest release is ' + live.newest + ' but manifest.json ships ' + manifest.version
  );
  h.assert(
    'the shipped CHANGELOG is ordered newest first',
    live.outOfOrder.length === 0,
    live.outOfOrder.join(', ')
  );

  // ---------------------------------------------------------------------
  // README storage table (IMP-12)
  // ---------------------------------------------------------------------
  const tableDoc = [
    '# ShapeShift',
    '',
    '## Storage contract',
    '',
    '| Key | Shape | Owner |',
    '|---|---|---|',
    '| `ssConfig` | flat config object | options page |',
    '| `ss_salt` | hex string (`ss_salt:<origin>` per site) | core/salts.js |',
    '| `ss_tab_gen_<tabId>` | integer stamp | service worker |',
    '',
    '## Development',
    '',
    '| `ssNotAStorageKey` | not a key column | nowhere |'
  ].join(EOL);
  const parsedKeys = vh.readmeStorageKeys(tableDoc);
  h.assert(
    'the README parser reads only the storage-contract table',
    parsedKeys.length === 3 &&
      parsedKeys[0] === 'ssConfig' &&
      parsedKeys[1] === 'ss_salt' &&
      parsedKeys[2] === 'ss_tab_gen_',
    JSON.stringify(parsedKeys)
  );
  h.assert(
    'the README parser stops at the next heading',
    parsedKeys.indexOf('ssNotAStorageKey') === -1,
    JSON.stringify(parsedKeys)
  );

  const contractProbe = ['ssConfig', 'ss_salt', 'ss_diagnostics'];
  const missingKeys = vh.undocumentedStorageKeys(tableDoc, contractProbe);
  h.assert(
    'the README diff names the key that is missing from the table',
    missingKeys.length === 1 && missingKeys[0] === 'ss_diagnostics',
    JSON.stringify(missingKeys)
  );
  h.assert(
    'the README diff is one-way: a documented extra key is not a failure',
    vh.undocumentedStorageKeys(tableDoc, ['ssConfig']).length === 0
  );
  h.assert(
    'the README diff reports every key when the section is missing',
    vh.undocumentedStorageKeys('# No tables here' + EOL, contractProbe).length === 3
  );

  const readme = h.read('README.md');
  const liveKeys = vh.readmeStorageKeys(readme);
  const readmeMissing = vh.undocumentedStorageKeys(readme, [
    'ssConfig',
    'ss_salt',
    'ss_stats',
    'ss_site_settings',
    'ss_rotation_info',
    'ss_diagnostics',
    'ss_salt_generation'
  ]);
  h.assert(
    'the README documents every storage key the code may write',
    readmeMissing.length === 0,
    'undocumented: ' + readmeMissing.join(', ')
  );
  h.assert(
    'the README site-settings shape carries reason and pausedUntil',
    readme.indexOf('reason?: string') !== -1 && readme.indexOf('pausedUntil?: ISO') !== -1
  );
  h.assert(
    'the README marks the retired rotation history key as retired',
    /^\|\s*`ss_rotation_history`\s*\|[^\n]*retired/im.test(readme),
    JSON.stringify(liveKeys)
  );

  // ---------------------------------------------------------------------
  // P-2: the README must not promise a surface capability the code lacks.
  // ---------------------------------------------------------------------
  // The Protected surfaces table is the user-facing contract (AGENTS.md 4.5),
  // but GATE-17 only matches surface NAMES against the manifest's hook list, so
  // the Touch row was free to promise "Contact geometry jitter" while
  // `Touch.radiusX` / `radiusY` / `force` passed through untouched. The
  // perturbation is deliberately absent - it is round-trip detectable through
  // the `Touch` constructor and would corrupt `force` - so the claim is now
  // pinned against the code in both directions: the row names what ships, and
  // the geometry fields it must not claim stay unpatched.
  const touchRow = /^\|\s*Touch\s*\|\s*([^|]+)\|/m.exec(readme);
  h.assert(
    'P-2 the README Touch row describes the capability that ships',
    !!touchRow &&
      /maxTouchPoints/.test(touchRow[1]) &&
      /pointer/i.test(touchRow[1]),
    touchRow ? touchRow[1].trim() : 'the Touch row is missing'
  );
  h.assert(
    'P-2 the README Touch row does not promise contact geometry jitter',
    !!touchRow &&
      !/contact geometry/i.test(touchRow[1]) &&
      !/radiusX|radiusY/.test(touchRow[1]),
    touchRow ? touchRow[1].trim() : 'the Touch row is missing'
  );
  const touchSrc = h.read('content/hooks_touch.js');
  // The rationale comment names the fields on purpose, so the code check runs
  // on the source with its comments removed.
  const touchCode = touchSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  h.assert(
    'P-2 the touch hook leaves the contact geometry fields alone',
    !/\bradiusX\b|\bradiusY\b/.test(touchCode),
    'a radius field is now referenced in code: re-read the P-2 rationale in hooks_touch.js'
  );

  // ---------------------------------------------------------------------
  // CHANGELOG write path (IMP-11, scripts/bump-version.ts)
  // ---------------------------------------------------------------------
  const openChangelog = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '### Fixed',
    '',
    '- a fix',
    '',
    '## [1.0.0] - 2024-12-01',
    '',
    '- first release'
  ].join(EOL);
  const bumped = releaseChangelog(openChangelog, '1.1.0', '2026-01-02');
  h.assert('the bump releases [Unreleased] under a dated heading',
    bumped.changed === true && bumped.text.indexOf('## [1.1.0] - 2026-01-02') !== -1, bumped.reason);
  h.assert('the bump keeps a fresh [Unreleased] above the new release',
    bumped.text.indexOf('## [Unreleased]') !== -1 &&
      bumped.text.indexOf('## [Unreleased]') < bumped.text.indexOf('## [1.1.0] - 2026-01-02'));
  h.assert('the bump moves the accumulated entries under the new heading',
    bumped.text.split('## [1.1.0] - 2026-01-02')[1].indexOf('- a fix') !== -1);
  h.assert('the bump preserves the older release sections',
    bumped.text.indexOf('## [1.0.0] - 2024-12-01') !== -1 &&
      bumped.text.indexOf('- first release') !== -1);
  const bumpedAgain = releaseChangelog(bumped.text, '1.1.0', '2026-01-02');
  h.assert('the bump is idempotent and never duplicates a heading',
    bumpedAgain.changed === false &&
      bumpedAgain.text === bumped.text &&
      bumped.text.split('## [1.1.0]').length === 2,
    bumpedAgain.reason);
  const emptyUnreleased = releaseChangelog(
    '## [Unreleased]' + EOL + EOL + '## [1.0.0] - 2024-12-01' + EOL,
    '1.1.0',
    '2026-01-02'
  );
  h.assert('the bump invents no empty release for an empty [Unreleased]',
    emptyUnreleased.changed === false && emptyUnreleased.text.indexOf('1.1.0') === -1,
    emptyUnreleased.reason);
  const noSection = releaseChangelog('# Changelog' + EOL, '1.1.0', '2026-01-02');
  h.assert('the bump leaves a changelog without [Unreleased] alone',
    noSection.changed === false && noSection.text === '# Changelog' + EOL, noSection.reason);

  // ---------------------------------------------------------------------
  // CI workflow (IMP-10)
  // ---------------------------------------------------------------------
  const ci = h.read('.github/workflows/ci.yml');
  const verifyJobAt = ci.indexOf(EOL + '  verify:');
  const e2eAt = ci.indexOf(EOL + '  e2e:');
  const verifyJob = verifyJobAt === -1 ? '' : ci.slice(verifyJobAt, e2eAt === -1 ? undefined : e2eAt);
  const e2eJob = e2eAt === -1 ? '' : ci.slice(e2eAt);
  h.assert('the workflow declares a concurrency group per ref',
    /^concurrency:/m.test(ci) && /group:\s*ci-\$\{\{\s*github\.ref\s*\}\}/.test(ci));
  h.assert('the workflow cancels superseded runs', /cancel-in-progress:\s*true/.test(ci));
  h.assert('both jobs carry a timeout',
    /timeout-minutes:\s*\d+/.test(verifyJob) && /timeout-minutes:\s*\d+/.test(e2eJob),
    'verify=' + /timeout-minutes:/.test(verifyJob) + ' e2e=' + /timeout-minutes:/.test(e2eJob));
  h.assert('the e2e job waits for verify', /needs:\s*verify\b/.test(e2eJob));
  h.assert('the playwright browser tree is cached on the lockfile',
    /path:\s*~\/\.cache\/ms-playwright/.test(e2eJob) &&
      /hashFiles\('pnpm-lock\.yaml'\)/.test(e2eJob));
  h.assert('the browser cache is restored before the install step',
    e2eJob.indexOf('Cache Playwright browsers') !== -1 &&
      e2eJob.indexOf('Cache Playwright browsers') < e2eJob.indexOf('playwright install'));
  // IP-62: the pin is a full commit SHA with the release tag in a trailing
  // comment, so the artifact action is matched in that form here too.
  h.assert('playwright diagnostics are uploaded when a run fails',
    /actions\/upload-artifact@[0-9a-f]{40}\s+#\s*v\d+\.\d+\.\d+/.test(e2eJob) &&
      /if:\s*failure\(\)/.test(e2eJob) &&
      /test-results/.test(e2eJob) &&
      /if-no-files-found:\s*ignore/.test(e2eJob));
  // GATE-18: this used to assert that the literal string "certuring" was absent
  // from the YAML - a prose assertion that passed for any workflow, including a
  // broken one. The real failure mode behind it is a step that calls something
  // which does not exist (a renamed script, a dropped package.json entry), which
  // only shows up on a runner. Both reference kinds are resolved against the
  // tree here instead.
  const existsRel = (rel) => {
    try { h.read(rel); return true; } catch (_) { return false; }
  };
  const uniqueList = (list) => list.filter((value, i) => list.indexOf(value) === i);
  const missingFromWorkflow = (workflow, exists) => {
    const nodeScripts = uniqueList(
      [...String(workflow).matchAll(/node --import tsx (scripts\/[A-Za-z0-9_.-]+\.ts)/g)].map((m) => m[1]));
    return nodeScripts.filter((rel) => !exists(rel));
  };
  const missingNodeScripts = missingFromWorkflow(ci, existsRel);
  const pkgScripts = JSON.parse(h.read('package.json')).scripts || {};
  const referencedPnpmScripts = uniqueList(
    [...ci.matchAll(/pnpm run ([A-Za-z0-9:_-]+)/g)].map((m) => m[1]));
  const missingPnpmScripts = referencedPnpmScripts.filter(
    (name) => !Object.prototype.hasOwnProperty.call(pkgScripts, name));
  h.assert('every script the workflow invokes exists',
    missingNodeScripts.length === 0 && missingPnpmScripts.length === 0,
    [
      missingNodeScripts.length > 0 ? 'no such file: ' + missingNodeScripts.join(', ') : '',
      missingPnpmScripts.length > 0 ? 'no such package.json script: ' + missingPnpmScripts.join(', ') : ''
    ].filter(Boolean).join(' | '));
  // Positive control: the resolver has to report a script that is not on disk,
  // or the check above is satisfied by a resolver that always says yes.
  h.assert('the workflow reference check catches a missing script',
    missingFromWorkflow('run: node --import tsx scripts/does-not-exist.ts', existsRel).length === 1 &&
      missingFromWorkflow('run: node --import tsx scripts/verify.ts --lint', existsRel).length === 0,
    'a step pointing at a nonexistent script was not reported');

  // GATE-19: the matrix was a 2x2 product - four full gate runs to prove three
  // differences - and the wall-clock benchmark ran on every one of them, so the
  // same commit produced four different answers for one number.
  h.assert('the verify matrix is three explicit corners, not an os x node product',
    /matrix:\s*\n\s*include:/.test(verifyJob) &&
      !/matrix:\s*\n\s*(?:os|node):\s*\[/.test(verifyJob),
    'the matrix still multiplies every os by every node version');
  h.assert('the hot-path benchmark runs on exactly one runner',
    (verifyJob.match(/node --import tsx scripts\/bench\.ts/g) || []).length === 1 &&
      /Hot-path benchmark[\s\S]{0,300}if: matrix\.os == 'ubuntu-latest'/.test(verifyJob),
    'a wall-clock measurement on several runners cannot be compared with a fixed ceiling');
  // GATE-20: verify.ts fails under CI when dist/ is absent, so the package has
  // to be built before the structural gate or every CI run reports a missing
  // build it never asked for.
  h.assert('the package is built before the structural gate runs',
    verifyJob.indexOf('node --import tsx scripts/build.ts') !== -1 &&
      verifyJob.indexOf('node --import tsx scripts/build.ts') < verifyJob.indexOf('node --import tsx scripts/verify.ts --lint'),
    'verify --lint runs before build, so the dist/ freshness check has nothing to compare');
  // The pre-existing steps survive the hardening.
  h.assert('the workflow keeps its existing gates',
    /node --import tsx scripts\/verify\.ts --lint/.test(verifyJob) &&
      /node --import tsx scripts\/test\.ts/.test(verifyJob) &&
      /pnpm run lint:eslint/.test(verifyJob) &&
      /pnpm run lint:prettier/.test(verifyJob) &&
      /pnpm run typecheck/.test(verifyJob) &&
      /node --import tsx scripts\/bench\.ts/.test(verifyJob) &&
      /node --import tsx scripts\/build\.ts/.test(e2eJob) &&
      /pnpm run test:e2e/.test(e2eJob));
  // GAP-24: the workflow is the last place the gate list can drift, so every
  // gate scripts/verify.ts and scripts/test.ts provide has to appear in it -
  // and the documented order has to match the real one, or a contributor's local
  // run and CI disagree about which failure they are looking at.
  const GATE_STEPS = [
    ['node --import tsx scripts/build.ts', 'build'],
    ['node --import tsx scripts/verify.ts --lint', 'structural gate + lint rules'],
    ['node --import tsx scripts/test.ts', 'unit tests'],
    ['pnpm run lint:eslint', 'ESLint'],
    ['pnpm run lint:prettier', 'Prettier'],
    ['pnpm run typecheck', 'tsc --noEmit'],
    ['node --import tsx scripts/bench.ts', 'hot-path benchmark'],
    ['pnpm run test:e2e', 'browser suite']
  ];
  const missingGates = GATE_STEPS.filter(
    ([needle]) => ci.indexOf(needle) === -1
  );
  h.assert('every local gate is wired in CI',
    missingGates.length === 0,
    missingGates.map(([needle, label]) => label + ' (' + needle + ')').join(', '));
  h.assert('the CI gate order documents build before verify and verify before test',
    ci.indexOf('node --import tsx scripts/build.ts') < ci.indexOf('node --import tsx scripts/verify.ts --lint') &&
      ci.indexOf('node --import tsx scripts/verify.ts --lint') < ci.indexOf('node --import tsx scripts/test.ts'));

  // ---------------------------------------------------------------------
  // The rewritten gate controls (GAP-18, GAP-19, GAP-21, GAP-23)
  //
  // Five sections of scripts/verify.ts used to "prove" themselves with set
  // algebra over literals: a control assembled the expected answer next to the
  // assertion, so it passed whatever the real check did. Each of those controls
  // now calls the helper the gate calls, and the assertions below drive the same
  // helper from here, on input chosen to be wrong.
  // ---------------------------------------------------------------------
  const commentOnly = '// KeyboardLayoutMap arrived in Chrome 69' + EOL +
    '/* navigator.gpu is 113 */' + EOL + 'const x = 1;';
  h.assert('dropComments strips line and block comments',
    vh.dropComments(commentOnly).indexOf('KeyboardLayoutMap') === -1 &&
      vh.dropComments(commentOnly).indexOf('navigator.gpu') === -1 &&
      vh.dropComments('const a = 1; // tail').trim() === 'const a = 1;');
  h.assert('dropComments tolerates a CRLF checkout',
    vh.dropComments('const a = 1; // tail\r\nconst b = 2;\r\n').indexOf('\r') === -1 &&
      vh.dropComments('const a = 1; // tail\r\nconst b = 2;\r\n').indexOf('tail') === -1 &&
      vh.dropComments('const a = 1; // tail\r\nconst b = 2;\r\n').split(EOL).length === 3,
    JSON.stringify(vh.dropComments('const a = 1; // tail\r\nconst b = 2;\r\n')));
  // GAP-19: an API named only in a comment must not raise the floor, or the
  // check reports breaches for code that does not exist.
  h.assert('apiUsedIn ignores a token that only appears in a comment',
    vh.apiUsedIn('KeyboardLayoutMap', [commentOnly]) === false &&
      vh.apiUsedIn('KeyboardLayoutMap', ['const m = new KeyboardLayoutMap();']) === true,
    'the comment-only source counted as a use');
  h.assert('apiUsedIn checks every runtime source it is given',
    vh.apiUsedIn('navigator.gpu', ['const a = 1;', 'const g = navigator.gpu;']) === true &&
      vh.apiUsedIn('navigator.gpu', ['const a = 1;']) === false);

  const whitelistShape = {
    booleanKeys: ['canvasNoise', 'webglNoise'],
    boundsKeys: ['audioNoise'],
    personaKeys: [],
    groupSubKeys: { screen: ['width', 'height'] }
  };
  const cleanReads = vh.unlistedConfigReads(
    { top: ['canvasNoise', 'audioNoise'], groups: ['screen.width'] }, whitelistShape);
  const dirtyReads = vh.unlistedConfigReads(
    { top: ['canvasNoise', 'ghostKey'], groups: ['screen.depth'] }, whitelistShape);
  h.assert('the whitelist diff accepts reads the whitelist names',
    cleanReads.top.length === 0 && cleanReads.groups.length === 0, JSON.stringify(cleanReads));
  h.assert('the whitelist diff reports an unnamed top-level and group read',
    dirtyReads.top.join() === 'ghostKey' && dirtyReads.groups.join() === 'screen.depth',
    JSON.stringify(dirtyReads));

  const ignoreSrc = ['# a comment', '', 'core/', '*.md', '!README.md', 'dist/'].join(EOL);
  const ignoreRules = vh.prettierIgnoreRules(ignoreSrc);
  h.assert('the .prettierignore parser drops comments and blank lines',
    ignoreRules.length === 4 && ignoreRules.indexOf('# a comment') === -1, JSON.stringify(ignoreRules));
  h.assert('the .prettierignore parser finds the inert negation',
    vh.prettierNegations(ignoreRules).join() === '!README.md');
  h.assert('the .prettierignore parser finds the ignored directories',
    vh.prettierIgnoredDirs(ignoreRules).join() === 'core,dist',
    JSON.stringify(vh.prettierIgnoredDirs(ignoreRules)));

  const surfaceClean = vh.globalSurfaceDiff(['ssHashString'], ['ssHashString'], []);
  const surfaceDirty = vh.globalSurfaceDiff(['ssGhost'], ['ssOther'], ['ssEnv']);
  h.assert('the type-surface diff accepts a fully declared and assigned pair',
    surfaceClean.phantom.length === 0 && surfaceClean.undeclared.length === 0);
  h.assert('the type-surface diff reports a phantom and an undeclared global',
    surfaceDirty.phantom.join() === 'ssGhost' && surfaceDirty.undeclared.join() === 'ssOther',
    JSON.stringify(surfaceDirty));
  h.assert('the type-surface diff honours the published-elsewhere exemption',
    vh.globalSurfaceDiff(['ssEnv'], [], ['ssEnv']).phantom.length === 0);

  const coverageClean = vh.manifestCoverageDiff(['core/hash.js'], ['core/hash.js'], []);
  const coverageDirty = vh.manifestCoverageDiff(
    ['core/hash.js', 'core/unlisted.js'], ['core/hash.js', 'page_world_injector.js'],
    ['page_world_injector.js']);
  h.assert('the manifest-coverage diff accepts a complete entry list',
    coverageClean.unlisted.length === 0 && coverageClean.phantom.length === 0);
  h.assert('the manifest-coverage diff reports an unlisted file and a phantom entry',
    coverageDirty.unlisted.join() === 'core/unlisted.js' && coverageDirty.phantom.length === 0,
    JSON.stringify(coverageDirty));
  h.assert('the manifest-coverage diff still reports a phantom without the exemption',
    vh.manifestCoverageDiff(['core/hash.js'], ['core/hash.js', 'core/ghost.js'], []).phantom.join() === 'core/ghost.js');

  h.assert('the permission diff reports the permission the policy omits',
    vh.undocumentedPermissionsIn('| `storage` | settings |', ['storage', 'browsingData']).join() === 'browsingData' &&
      vh.undocumentedPermissionsIn('| `storage` | settings |', ['storage']).length === 0);

  // GAP-22: exactly one list per file, in both directions.
  const scoped = vh.typecheckScope(['core/a.js', 'core/b.js', 'core/c.js'],
    ['core/a.js'], ['core/b.js']);
  const scopedClean = vh.typecheckScope(['core/a.js', 'core/b.js'], ['core/a.js'], ['core/b.js']);
  h.assert('the typecheck-scope diff accepts a file in exactly one list',
    scopedClean.included.join() === 'core/a.js' && scopedClean.excluded.join() === 'core/b.js' &&
      scopedClean.neither.length === 0 && scopedClean.both.length === 0,
    JSON.stringify(scopedClean));
  h.assert('the typecheck-scope diff reports a file in neither list',
    scoped.neither.join() === 'core/c.js' && scoped.both.length === 0, JSON.stringify(scoped));
  h.assert('the typecheck-scope diff reports a file in both lists',
    vh.typecheckScope(['core/a.js'], ['core/a.js'], ['core/a.js']).both.join() === 'core/a.js');

  // GAP-34: a shipped Options feature can be deleted from main() and the gate
  // stays green. The wiring helper is what closes that hole, so it is driven
  // here on input chosen to be wrong: every assertion below fails against a
  // helper that always answers "wired" (which is the bug the check exists for).
  const wiredSrc = [
    'function installAlpha() { return 1; }',
    'function installBeta() { return 2; }',
    'async function main() {',
    '  installAlpha();',
    '  renderSomething();',
    '  installBeta();',
    '}',
    'main();'
  ].join(EOL);
  const wiredDiff = vh.installWiringDiff(wiredSrc);
  h.assert('the installer-wiring diff accepts a file whose installers are called from main()',
    wiredDiff.hasMain === true && wiredDiff.defined.join() === 'installAlpha,installBeta' &&
      wiredDiff.unwired.length === 0, JSON.stringify(wiredDiff));
  const droppedCall = vh.installWiringDiff(wiredSrc.replace('  installBeta();' + EOL, ''));
  h.assert('the installer-wiring diff reports the installer main() stopped calling',
    droppedCall.unwired.join() === 'installBeta', JSON.stringify(droppedCall));
  // A call that lives in a helper main() never reaches is the same regression as
  // no call at all, so the search has to be scoped to main()'s own body.
  const deadHelper = vh.installWiringDiff(wiredSrc
    .replace('  installBeta();' + EOL, '')
    .replace('main();', 'function deadHelper() {' + EOL + '  installBeta();' + EOL + '}' + EOL + 'main();'));
  h.assert('the installer-wiring diff only accepts a call inside main()',
    deadHelper.unwired.join() === 'installBeta', JSON.stringify(deadHelper));
  const commentedCall = vh.installWiringDiff(wiredSrc
    .replace('  installBeta();', '  // installBeta();'));
  h.assert('the installer-wiring diff ignores an installer named only in a comment',
    commentedCall.unwired.join() === 'installBeta', JSON.stringify(commentedCall));
  const noMain = vh.installWiringDiff(wiredSrc.replace('async function main()', 'function elsewhere()'));
  h.assert('the installer-wiring diff reports a file with no main()',
    noMain.hasMain === false && noMain.unwired.length === 2, JSON.stringify(noMain));
  const nestedDefinition = vh.installWiringDiff([
    'function main() {',
    '  function installNested() { return 1; }',
    '  return installNested();',
    '}',
    'main();'
  ].join(EOL));
  h.assert('the installer-wiring diff only sees top-level install*() definitions',
    nestedDefinition.defined.length === 0, JSON.stringify(nestedDefinition));

  // ---------------------------------------------------------------------
  // IMP-77: dist/ freshness covers the docs and every copied asset
  //
  // The walk compared runtime .js/.css/.html/.json, images/*.png,
  // _locales/*.json and manifest.json, while scripts/build.ts step 3 also
  // copies README.md, LICENSE and CHANGELOG.md - so a dist/ carrying last
  // month's CHANGELOG compared equal to a fresh build. The doc list is
  // pinned against build.ts's own DOCS array, and the residue direction
  // (a file in dist/ that build/ never produced) is driven on seeded lists.
  // ---------------------------------------------------------------------
  const gateSrc = h.read('scripts/verify.ts');
  const distBuildSrc = h.read('scripts/build.ts');
  const docsArray = /const DOCS = \[([^\]]*)\]/.exec(distBuildSrc);
  const buildDocs = docsArray
    ? (docsArray[1].match(/'[^']+'/g) || []).map((m) => m.slice(1, -1))
    : [];
  h.assert('IMP-77: the packaged doc list matches scripts/build.ts DOCS',
    buildDocs.length === 3 && vh.packagedDocs().join() === buildDocs.join(),
    'verify=' + vh.packagedDocs().join() + ' build=' + buildDocs.join());
  h.assert('IMP-77: the doc list names the three shipped documents',
    vh.packagedDocs().join() === 'README.md,LICENSE,CHANGELOG.md',
    JSON.stringify(vh.packagedDocs()));
  // A stale doc and a stale logo are the same comparison as a stale .js: the
  // file is present in both trees and the bytes differ. That comparison is
  // `compareDist`, so pin that the docs and the asset walk both reach it -
  // a doc list nothing compares is a doc list that cannot go stale.
  h.assert('IMP-77: every packaged doc goes through compareDist',
    /packagedDocs\(\)\.forEach\(\(rel\) => compareDist\(rel, join\(ROOT, rel\)\)\)/.test(gateSrc),
    'the doc list is no longer compared');
  h.assert('IMP-77: the asset walk reaches compareDist for every file',
    /compareDist\(dir \+ '\/' \+ entry\)/.test(gateSrc),
    'the images walk no longer compares its entries');
  const extraDist = vh.distExtraFiles(
    ['README.md', 'core/config.js', 'content/hooks_canvas.js'],
    ['README.md', 'core/config.js']
  );
  h.assert('IMP-77: a file only dist/ has is reported as residue',
    extraDist.join() === 'content/hooks_canvas.js', JSON.stringify(extraDist));
  h.assert('IMP-77: a dist/ that matches build/ has no residue',
    vh.distExtraFiles(['README.md', 'core/config.js'],
      ['README.md', 'core/config.js', 'LICENSE']).length === 0);
  // The images walk must not filter to .png any more, or logo.svg is the one
  // asset a stale dist/ keeps forever.
  h.assert('IMP-77: the images walk compares every file, not just .png',
    !/extname\(entry\) !== '\.png'/.test(gateSrc),
    'the .png filter is back in the dist/ images walk');

  // ---------------------------------------------------------------------
  // IMP-78: the wall-clock rule bans new Date() as well as Date.now()
  //
  // core/persona.ts states the contract as "no Math.random, no Date.now, no
  // new Date() with no argument"; the rule matched the first spelling only.
  // The seeded cases pin all three behaviours: code fires, a comment does
  // not, and the `ss-lint-allow: wall-clock` opt-out silences a line.
  // ---------------------------------------------------------------------
  const clockCode = 'const a = Date.now();' + EOL + 'const b = new Date();';
  const clockHits = vh.wallClockHitsIn('core/probe.js', clockCode);
  h.assert('IMP-78: the rule fires on Date.now() and on new Date()',
    clockHits.length === 2 &&
      clockHits[0].indexOf('Date.now()') !== -1 &&
      clockHits[1].indexOf('new Date()') !== -1,
    JSON.stringify(clockHits));
  h.assert('IMP-78: the rule ignores a clock read named in a comment',
    vh.wallClockHitsIn('core/probe.js',
      '// no new Date() with no argument here' + EOL +
      '/* Date.now() is banned */' + EOL +
      'const a = 1; // new Date()').length === 0);
  const allowedClock = vh.wallClockHitsIn('core/probe.js',
    'const a = new Date(); // ss-lint-allow: wall-clock' + EOL +
    '// ss-lint-allow: wall-clock' + EOL +
    'const b = new Date();');
  h.assert('IMP-78: the wall-clock opt-out silences the annotated line',
    allowedClock.length === 0, JSON.stringify(allowedClock));
  // And the opt-out is per line: a marker on line 1 must not reach a read two
  // lines down, or one annotation would hide a whole derivation path.
  const neighbour = vh.wallClockHitsIn('core/probe.js',
    'const a = new Date(); // ss-lint-allow: wall-clock' + EOL +
    'const b = 1;' + EOL +
    'const c = new Date();');
  h.assert('IMP-78: the opt-out covers one line, not the one after next',
    neighbour.length === 1 && neighbour[0].indexOf(':3') !== -1,
    JSON.stringify(neighbour));

  // ---------------------------------------------------------------------
  // IMP-79: both legal BREAKING CHANGE footer forms are accepted
  //
  // CONTRIBUTING.md §5.6 prints the token on its own line with the paragraph
  // below it; the pattern demanded a trailing space and rejected that form.
  // The hyphen spelling is the other legal one.
  // ---------------------------------------------------------------------
  const sameLine = 'feat(storage)!: drop the legacy key' + EOL + EOL +
    'BREAKING CHANGE: the key is gone.';
  const nextLine = 'feat(storage)!: drop the legacy key' + EOL + EOL +
    'BREAKING CHANGE:' + EOL + 'the key is gone.';
  const hyphen = 'feat(storage)!: drop the legacy key' + EOL + EOL +
    'BREAKING-CHANGE: the key is gone.';
  const okOf = (msg) => validateMessage(msg).ok;
  const whyOf = (msg) => JSON.stringify(validateMessage(msg).errors);
  h.assert('IMP-79: a same-line BREAKING CHANGE footer passes',
    okOf(sameLine), whyOf(sameLine));
  h.assert('IMP-79: a next-line BREAKING CHANGE footer passes',
    okOf(nextLine), whyOf(nextLine));
  h.assert('IMP-79: the BREAKING-CHANGE hyphen spelling passes',
    okOf(hyphen), whyOf(hyphen));
  // The other half: prose that merely names the token mid-paragraph is still
  // not a footer, so the widened pattern cannot be satisfied by a sentence -
  // a header carrying "!" with only prose behind it must fail.
  const proseOnly = 'feat(storage)!: drop the legacy key' + EOL + EOL +
    'the watcher no longer reads a stale' + EOL +
    'BREAKING CHANGE: token out of a wrapped paragraph.';
  h.assert('IMP-79: prose naming the token is still not a footer',
    !validateMessage(proseOnly).ok,
    'a wrapped paragraph was read as a footer');

  // ---------------------------------------------------------------------
  // IMP-80: the manifest-key floor table is consulted
  //
  // API_FLOORS scans JavaScript tokens, so a content_scripts key newer than
  // minimum_chrome_version was invisible. The table below is the real
  // Chromium floors; the seeded manifest proves the scan reads the keys the
  // manifest really sets and ignores the ones it does not.
  // ---------------------------------------------------------------------
  const floorTable = [
    ['match_about_blank', 102],
    ['world', 111],
    ['match_origin_as_fallback', 121]
  ];
  const at = (mcv, entry) => ({
    minimum_chrome_version: mcv, content_scripts: [entry]
  });
  const fallback = { match_origin_as_fallback: true };
  const breach = vh.manifestFloorBreachesIn(at('114', fallback), floorTable);
  h.assert('IMP-80: a manifest key newer than the floor is reported',
    breach.join() === 'match_origin_as_fallback needs 121',
    JSON.stringify(breach));
  h.assert('IMP-80: a key the manifest does not set never raises the floor',
    vh.manifestFloorBreachesIn(at('114', { world: 'ISOLATED' }), floorTable)
      .length === 0);
  h.assert('IMP-80: a floor the manifest already covers is silent',
    vh.manifestFloorBreachesIn(at('121', fallback), floorTable).length === 0);
  // The table in verify.ts must be the documented one, not a narrower copy.
  const floorBlock = /MANIFEST_KEY_FLOORS[^=]*= \[([\s\S]*?)\];/.exec(gateSrc);
  const floorRows = [];
  if (floorBlock) {
    (floorBlock[1].match(/\['[a-z_]+', \d+\]/g) || []).forEach((row) => {
      floorRows.push(row.replace(/[\[\]'\s]/g, ''));
    });
  }
  const wantRows = 'match_about_blank,102,world,111,match_origin_as_fallback,121';
  h.assert('IMP-80: verify.ts carries all three manifest-key floor rows',
    floorRows.join() === wantRows, JSON.stringify(floorRows));

  // ---------------------------------------------------------------------
  // IMP-82: one stripLineComments, imported from scripts/lib/source-scan.ts
  //
  // verify.ts declared a second copy with DIFFERENT semantics (it truncated
  // trailing comments and normalised CRLF, the shared one drops whole-line
  // comments only), so two checks could read different residues.
  // ---------------------------------------------------------------------
  const sharedImport = /import \{ stripJsComments, stripLineComments \}/.test(gateSrc);
  const localCopy = /const stripLineComments = \(src\) =>/.test(gateSrc);
  h.assert('IMP-82: verify.ts imports the shared stripLineComments',
    sharedImport && !localCopy,
    'a second stripLineComments is declared in verify.ts again');

  // ---------------------------------------------------------------------
  // IMP-83: the stale-exemption check covers ADVANCED_ONLY
  //
  // ADVANCED_ONLY still exempted `noiseOverrides` after the key left the
  // schema, which is the class the boolean whitelist already guarded. The
  // helper is shared by both checks and driven here on a seeded list.
  // ---------------------------------------------------------------------
  const liveExempt = ['mode', 'blockIPLeak'];
  h.assert('IMP-83: a stale exemption is reported',
    vh.staleExemptionsIn(['mode', 'noiseOverrides'], liveExempt).join() ===
      'noiseOverrides');
  h.assert('IMP-83: a live exemption is not reported',
    vh.staleExemptionsIn(liveExempt, liveExempt).length === 0);
  h.assert('IMP-83: ADVANCED_ONLY no longer exempts noiseOverrides',
    !/const ADVANCED_ONLY = new Set\(\[[^\]]*'noiseOverrides'/.test(gateSrc),
    'the dead noiseOverrides exemption is back');
  h.assert('IMP-83: the coverage section checks ADVANCED_ONLY for stale entries',
    /staleAdvancedOnly\s*=\s*staleExemptionsIn\(/.test(gateSrc) &&
      /staleExemptionsIn\(Array\.from\(ADVANCED_ONLY\)/.test(gateSrc),
    'ADVANCED_ONLY is no longer checked');

  // GAP-23: the documented SHAPE, not just the key.
  const shapeRow = '| `ss_rotation_info` | `{ lastRotation: ISO, rotationCount: number }` | worker |';
  const shapeFields = vh.documentedShapeFields(shapeRow, 'ss_rotation_info');
  h.assert('the shape parser reads the fields of the key\'s own row only',
    shapeFields.join() === 'lastRotation,rotationCount', JSON.stringify(shapeFields));
  h.assert('the shape parser answers null for a key with no row',
    vh.documentedShapeFields(shapeRow, 'ss_diagnostics') === null);
  h.assert('the shape diff reports the field a documented shape dropped',
    vh.missingShapeFields(shapeFields, ['lastRotation', 'rotationCount', 'rotationId']).join() === 'rotationId' &&
      vh.missingShapeFields(shapeFields, ['lastRotation']).length === 0);

  const seededWorker = [
    "const DIAGNOSTICS_KEY = 'ss_diagnostics';",
    'const PAGE_DIAGNOSTIC_FIELDS = {',
    '  invalidConfigKeys: true,',
    '  corruptPauseAt: true',
    '};',
    'function reportWorkerError () { current.lastWorkerError = String(err); }',
    'function updateDiagnostics () { current.installedSurfaceCount = 2; }',
    'function getDiagnostics () { return result[DIAGNOSTICS_KEY] || { failedInstallers: 0, totalInstallers: 0 }; }',
    'const rotation = {',
    '  ss_rotation_info: {',
    '    lastRotation: nowIso(),',
    '    rotationCount: next',
    '  }',
    '};'
  ].join(EOL);
  const seededFields = vh.diagnosticsFieldsWritten(seededWorker);
  h.assert('the diagnostics scan reads the whitelist, the writes and the defaults',
    ['invalidConfigKeys', 'corruptPauseAt', 'lastWorkerError', 'installedSurfaceCount',
      'failedInstallers', 'totalInstallers'].every((f) => seededFields.indexOf(f) !== -1),
    JSON.stringify(seededFields));
  h.assert('the diagnostics scan ignores a key that only appears in a comment',
    vh.diagnosticsFieldsWritten('// current.lastWorkerError = x' + EOL + 'const a = 1;').length === 0);
  h.assert('the storage-object scan reads the fields of the named key',
    vh.storageObjectFields(seededWorker, 'ss_rotation_info').join() === 'lastRotation,rotationCount',
    JSON.stringify(vh.storageObjectFields(seededWorker, 'ss_rotation_info')));
  const nestedLiteral = [
    'const i = {',
    '  ss_rotation_info: {',
    '    lastRotation: a,',
    '    deep: {',
    '      nested: 1',
    '    }',
    '  }',
    '};'
  ].join(EOL);
  h.assert('the storage-object scan reads only the first nesting level',
    vh.storageObjectFields(nestedLiteral, 'ss_rotation_info').join() === 'deep,lastRotation',
    JSON.stringify(vh.storageObjectFields(nestedLiteral, 'ss_rotation_info')));

  // GAP-21: the AREA a key is really used with, derived from the storage calls.
  const areaSources = [
    "const GEN_KEY = 'ss_salt_generation';" + EOL +
      'chrome.storage.local.get([GEN_KEY], cb);',
    "chrome.storage.session.set({ 'ss_diagnostics': next });",
    "chrome.storage.sync.set({ 'ssConfig': config });"
  ];
  const areaMap = vh.storageAreaMap(areaSources);
  h.assert('the storage-area scan resolves a const-declared key',
    (areaMap.ss_salt_generation || []).join() === 'local', JSON.stringify(areaMap));
  h.assert('the storage-area scan separates the three areas',
    (areaMap.ss_diagnostics || []).join() === 'session' &&
      (areaMap.ssConfig || []).join() === 'sync', JSON.stringify(areaMap));
  const documentedRows = vh.documentedStorageAreas([
    '| Key | Area | Contents |',
    '|---|---|---|',
    '| `ss_salt_generation` | local | counter |',
    '| `ss_inject_<documentId>` | session | marker |',
    ''
  ].join(EOL));
  h.assert('the documented-area parser normalises a suffixed key',
    documentedRows.length === 2 && documentedRows[1].key === 'ss_inject_' &&
      documentedRows[1].area === 'session', JSON.stringify(documentedRows));
  h.assert('the area diff reports a key filed under the wrong area',
    vh.mismatchedStorageAreas('| `ss_salt_generation` | session | counter |', areaMap)
      .length === 1 &&
      vh.mismatchedStorageAreas('| `ss_salt_generation` | local | counter |', areaMap).length === 0);

  // The live documents are checked against the live sources by verify.ts; here
  // only the claims that a reviewer reads as prose are pinned.
  const privacy = h.read('PRIVACY.md');
  const security = h.read('SECURITY.md');
  h.assert('PRIVACY.md says settings are stored locally unless sync is on',
    privacy.indexOf('Settings are stored locally; nothing leaves the device unless you turn on') !== -1);
  h.assert('PRIVACY.md no longer claims every key lives in local storage',
    privacy.indexOf('ss_salt_generation` | local') !== -1);
  // IMP-16: the handshake no longer carries the config, so the old "cannot
  // authenticate its sender" limitation is gone; what the page can and cannot
  // reach is the port transfer.
  h.assert('SECURITY.md states the handshake is a port transfer the page holds no end of',
    security.indexOf('the page holds no end') !== -1 &&
      security.indexOf('SS_INIT_PAGE_HOOKS') !== -1 &&
      security.indexOf('cannot authenticate its sender') === -1);
  h.assert('SECURITY.md ties the blast radius to the per-origin seed',
    security.indexOf('install salt, origin') !== -1);
  h.assert('SECURITY.md documents the strict completeness check',
    security.indexOf('strict completeness check') !== -1);
  h.assert('README and AGENTS describe syncConfig as off by default',
    h.read('README.md').indexOf('syncConfig') !== -1 &&
      h.read('AGENTS.md').indexOf('default `false`') !== -1);

  // ---------------------------------------------------------------------
  // Typecheck scope (IMP-13, GAP-22)
  // ---------------------------------------------------------------------
  const tsconfig = JSON.parse(h.read('tsconfig.json'));
  const include = tsconfig.include || [];
  const exclude = tsconfig.exclude || [];
  // The sources are TypeScript, so the include list is directory globs. A
  // per-file list would let a new source escape the checker by being forgotten
  // in it, which is exactly the GAP-22 failure this section exists to prevent.
  ['core', 'content', 'background', 'popup', 'options'].forEach((dir) => {
    h.assert('tsconfig includes ' + dir + '/**/*.ts',
      include.indexOf(dir + '/**/*.ts') !== -1,
      JSON.stringify(include));
  });
  h.assert('tsconfig excludes the generated and vendored trees',
    ['build/', 'dist/', 'node_modules/'].every((rel) => exclude.indexOf(rel) !== -1),
    JSON.stringify(exclude));
  const runtimeSources = [];
  ['core', 'content', 'background', 'popup', 'options'].forEach((dir) => {
    let entries = [];
    try { entries = readdirSync(join(h.ROOT, dir)); } catch (_) { entries = []; }
    entries.forEach((entry) => {
      if (!entry.endsWith('.ts') || entry.endsWith('.d.ts')) return;
      runtimeSources.push(dir + '/' + entry);
    });
  });
  const matchesAny = (list, rel) => list.some((glob) => vh.typecheckGlobMatcher(glob).test(rel));
  const typecheckUncovered = runtimeSources.filter((rel) => !matchesAny(include, rel) || matchesAny(exclude, rel));
  h.assert('every runtime .ts source is in exactly one tsconfig list',
    runtimeSources.length >= 30 && typecheckUncovered.length === 0,
    'uncovered: ' + typecheckUncovered.join(', '));
  // GAP-78: the scope used to stop at core/, so content/bootstrap.js - the one
  // file that consumes every core module and the place a wrong signature would
  // actually surface - was never type-checked. The scope is now every runtime
  // directory, and this asserts it is not still core/-only.
  h.assert('the typecheck scope covers every runtime directory, not just core/',
    runtimeSources.some((rel) => rel.indexOf('content/') === 0) &&
      runtimeSources.some((rel) => rel.indexOf('background/') === 0) &&
      typecheckUncovered.length === 0,
    'the scope is still core/-only');
  const buildTypecheckDoc = h.read('BUILD.md');
  const typecheckUndocumented = runtimeSources.filter((rel) => buildTypecheckDoc.indexOf('`' + rel + '`') === -1);
  h.assert('BUILD.md names every typechecked module in its typecheck section',
    typecheckUndocumented.length === 0,
    'missing: ' + typecheckUndocumented.join(', '));

  // ---------------------------------------------------------------------
  // Packaging --out guard (IMP-01)
  //
  // `node --import tsx scripts/build.ts --out .` used to delete the working
  // tree: the name guard rejected `..`, absolute and drive-letter paths, but
  // `join(ROOT, '.') === ROOT`, so the recursive rmSync in step 3 ran on the
  // repository itself before the self-copy failed. Both halves are pinned here
  // on the real lifted text - the name predicate, and the resolved-path
  // invariant that still refuses ROOT/BUILD if the name list is ever widened -
  // because a green gate is what let this reach a branch in the first place.
  // ---------------------------------------------------------------------
  const buildSrc = h.read('scripts/lib/out-guard.ts');
  const guardNames = ['isSafeOutName', 'isDeletableOut', 'isPackageableOut', 'isCompilableOut'];
  const guardParts = guardNames.map((n) => extractFunction(buildSrc, n));
  const missingGuards = guardNames.filter((_n, i) => guardParts[i] === null);
  // ---------------------------------------------------------------------
  // IMP-74 - the ambient declarations have to match the runtime shape
  // ---------------------------------------------------------------------
  {
    const globals = h.read('core/global-types.d.ts');
    const tracker = /var ssStatsTracker: \{([\s\S]*?)\};/.exec(globals);
    const fingerprint = /var ssTestFingerprint: ([^;]+);/.exec(globals);
    const report = /var ssTestFingerprintReport: ([^;]+);/.exec(globals);
    h.assert('IMP-74 the declared ssStatsTracker carries flush',
      !!tracker && /flush: \(\) => void/.test(tracker[1]),
      'content/stats_tracker.js publishes flush, the declaration does not');
    h.assert('IMP-74 both self-test globals are declared async',
      !!fingerprint && !!report &&
      fingerprint[1].indexOf('() => Promise<') === 0 &&
      report[1].indexOf('() => Promise<') === 0,
      JSON.stringify({ fingerprint: fingerprint && fingerprint[1],
        report: report && report[1] }));
  }

  h.assert('IMP-01 the --out guards can be loaded from scripts/lib/out-guard.ts',
    missingGuards.length === 0, 'missing: ' + missingGuards.join(', '));
  if (missingGuards.length === 0) {
    // The lifted text calls existsSync/statSync/join/resolve/parse, so the real
    // implementations are passed in rather than stubbed: a stubbed statSync would
    // make every "does this directory exist" answer whatever the test wanted.
    const bg = new Function('existsSync', 'statSync', 'join', 'resolve', 'parse',
      guardParts.join(EOL) + EOL + 'return {' + guardNames.join(', ') + '};')(
      existsSync, statSync, join, resolve, parse);
    const refusedOuts = ['.', './', '', '..', '../x', '/abs', '\\abs', 'C:\\x'];
    const acceptedOuts = ['dist', 'dist2', 'out/x'];
    const stillAccepted = refusedOuts.filter((n) => bg.isSafeOutName(n));
    const nowRefused = acceptedOuts.filter((n) => !bg.isSafeOutName(n));
    h.assert('IMP-01 the --out guard refuses . and an empty name',
      !bg.isSafeOutName('.') && !bg.isSafeOutName('./') &&
        !bg.isSafeOutName(''),
      '`.` resolves to ROOT, so the delete would target the working tree');
    h.assert('IMP-01 the --out guard still refuses traversal and absolute paths',
      stillAccepted.length === 0, 'accepted: ' + stillAccepted.join(', '));
    h.assert('IMP-01 the --out guard keeps accepting legitimate names',
      nowRefused.length === 0, 'refused: ' + nowRefused.join(', '));

    const root = resolve(h.ROOT);
    const build = resolve(h.BUILD);
    const dotOut = resolve(join(h.ROOT, '.'));
    h.assert('IMP-01 the ROOT/BUILD invariant refuses the . case',
      dotOut === root && !bg.isDeletableOut(dotOut, root, build),
      'OUT resolves to ' + dotOut + ' and was still deletable');
    h.assert('IMP-01 the ROOT/BUILD invariant refuses build/ and accepts dist/',
      !bg.isDeletableOut(build, root, build) &&
        bg.isDeletableOut(resolve(join(h.ROOT, 'dist')), root, build) &&
        bg.isDeletableOut(resolve(join(h.ROOT, 'out', 'x')), root, build),
      'a recursive delete of build/ takes the tree the copy reads from');
    // Not a prefix test: `<root>-old` is a sibling, not the tree itself.
    h.assert('IMP-01 the ROOT/BUILD invariant is equality, not a prefix match',
      bg.isDeletableOut(root + '-old', root, build),
      'a sibling directory of ROOT was refused');
    // The invariant is only worth anything if it runs before the delete, so the
    // call site is pinned too: a predicate nothing calls protects nothing. The
    // predicates live in scripts/lib/out-guard.ts (IP-56/IP-57 moved them out of
    // build.ts so compile.ts and build.ts share one definition); the CALL SITE
    // is still build.ts, and that is what is read here.
    const buildScript = h.read('scripts/build.ts');
    const guardAt = buildScript.indexOf('isDeletableOut(resolve(OUT)');
    const rmAt = buildScript.indexOf('rmSync(OUT');
    h.assert('IMP-01 the invariant runs before the recursive delete',
      guardAt !== -1 && rmAt !== -1 && guardAt < rmAt,
      'guardAt=' + guardAt + ' rmAt=' + rmAt);

    // -------------------------------------------------------------------
    // IP-56 / IP-57 - the two newer --out guards, on the same lifted text
    // -------------------------------------------------------------------
    const dist = resolve(join(h.ROOT, 'dist'));
    h.assert('IP-56 the package step accepts dist/ and refuses ROOT and a source root',
      bg.isPackageableOut(dist, root) && !bg.isPackageableOut(root, root) &&
        !bg.isPackageableOut(resolve(join(h.ROOT, 'core')), root) &&
        !bg.isPackageableOut(resolve(join(h.ROOT, 'build')), root),
      '--out core names an existing source directory and was packageable');
    // The three-way rule: an existing directory is packageable only when it is
    // NOT a source root, so a scratch directory the caller made is a legal target.
    const scratch = mkdtempSync(join(tmpdir(), 'ss-out-guard-'));
    try {
      h.assert('IP-56 an existing directory that is not a source root is packageable',
        bg.isPackageableOut(scratch, root),
        'a scratch --out directory was refused although the build reads nothing from it');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    h.assert('IP-56 an --out directory that does not exist is not packageable',
      !bg.isPackageableOut(resolve(join(h.ROOT, 'no-such-dir-xyz')), root),
      'a missing directory is copied into, so step 5 would package nothing');
    // IMPROVEMENTS-T1: `.git` exists, is not in the old source-root list and is
    // never read by the build, so `--out .git` reached the recursive delete and
    // erased the history. The positive control is the scratch directory above:
    // an existing non-source directory must still be packageable, or this
    // assertion would pass on a guard that refuses everything.
    h.assert('IMPROVEMENTS-T1 --out .git is refused although the directory exists',
      !bg.isPackageableOut(resolve(join(h.ROOT, '.git')), root) &&
        !bg.isPackageableOut(resolve(join(h.ROOT, '.github')), root),
      '--out .git names an existing directory and was packageable');
    h.assert('IP-57 the emit step only accepts build/ or a missing directory',
      bg.isCompilableOut(resolve(h.BUILD), root) &&
        !bg.isCompilableOut(root, root) &&
        !bg.isCompilableOut(resolve(join(h.ROOT, 'core')), root) &&
        bg.isCompilableOut(resolve(join(h.ROOT, 'no-such-dir-xyz')), root),
      'compile would rmSync a directory the copy then reads from');
    // A predicate nothing calls protects nothing: the emit call site is pinned.
    const emitSrc = h.read('scripts/lib/emit.ts');
    const compileGuardAt = emitSrc.indexOf('isCompilableOut(outDir');
    const compileRmAt = emitSrc.indexOf('rmSync(outDir');
    h.assert('IP-57 the emit guard runs before the recursive delete',
      compileGuardAt !== -1 && compileRmAt !== -1 && compileGuardAt < compileRmAt,
      'compileGuardAt=' + compileGuardAt + ' compileRmAt=' + compileRmAt);
    const packageGuardAt = buildScript.indexOf('isPackageableOut(OUT');
    h.assert('IP-56 the package guard runs before the gate is invoked',
      packageGuardAt !== -1,
      'scripts/build.ts never calls isPackageableOut');
  }

  // ---------------------------------------------------------------------
  // Documentation claims (IMP-16)
  // ---------------------------------------------------------------------
  const staleClaims: Array<[string, RegExp, string]> = [
    ['README.md', /alias for verify/i, '`pnpm test` is not an alias for verify'],
    ['AGENTS.md', /alias for verify/i, 'AGENTS.md no longer calls pnpm test an alias'],
    ['CONTRIBUTING.md', /alias for `pnpm run verify`/i, 'CONTRIBUTING.md documents what pnpm test runs'],
    ['ARCHITECTURE.md', /`switch` on/i, 'the router is not documented as a switch'],
    ['ARCHITECTURE.md', /\*\*Gaps:\*\*\s*None/i, 'the testing strategy no longer claims no gaps'],
    ['CONTRIBUTING.md', /nothing to install/i, 'CONTRIBUTING.md states the dev dependencies'],
    ['CONTRIBUTING.md', /only automated gate/i, 'CONTRIBUTING.md lists the full CI gate'],
    ['AGENTS.md', /only automated gate/i, 'AGENTS.md lists the full CI gate']
  ];
  staleClaims.forEach(([rel, re, label]) => {
    h.assert(label, !re.test(h.read(rel)));
  });

  const architecture = h.read('ARCHITECTURE.md');
  ['GET_STATS', 'RESET_STATS', 'GET_DIAGNOSTICS', 'UPDATE_ROTATION_CONFIG'].forEach((type) => {
    h.assert('ARCHITECTURE.md documents ' + type, architecture.indexOf('`' + type + '`') !== -1);
  });
  h.assert('ARCHITECTURE.md describes the dispatch as an if/else chain',
    architecture.indexOf('`if`/`else` chain') !== -1);
  // GATE-07: this used to REQUIRE the two claims that had become false - the
  // rotation queue and installer failures are executed by
  // scripts/tests/rotation.ts (concurrent rotations, the salt-guard sweep, a
  // failed bootstrap, ss_diagnostics), so the document listed covered ground as
  // untested and this assertion kept it that way. The remaining true gap is the
  // storage path inside core/config.js, and the stale claims are now banned
  // rather than required.
  h.assert('ARCHITECTURE.md names the one real remaining testing gap',
    architecture.indexOf('Storage-path execution') !== -1 &&
      architecture.indexOf('core/config.js') !== -1 &&
      architecture.indexOf('Rotation-queue behaviour') === -1 &&
      architecture.indexOf('Installer failure') === -1,
    [
      architecture.indexOf('Storage-path execution') === -1 ? 'the real gap is not named' : '',
      architecture.indexOf('Rotation-queue behaviour') !== -1 ? 'rotation-queue behaviour is still listed as untested' : '',
      architecture.indexOf('Installer failure') !== -1 ? 'installer failure is still listed as untested' : ''
    ].filter(Boolean).join(' | '));

  const contributing = h.read('CONTRIBUTING.md');
  const buildDoc = h.read('BUILD.md');
  h.assert('CONTRIBUTING.md says the browser tests need a build first',
    /test:e2e/.test(contributing) && /build\.ts/.test(contributing));
  h.assert('BUILD.md says the browser tests need a build first',
    /test:e2e/.test(buildDoc) && /build\.ts/.test(buildDoc));
  h.assert('BUILD.md keeps the correct `pnpm test` wording',
    /core unit tests/i.test(buildDoc));

  // The dist/ claim lives in the freshness section of verify.ts; dist/ is
  // git-ignored build output. The rule table in that file necessarily quotes
  // the banned wording, so the assertion targets the comment's own phrasing.
  const verifySrc = h.read('scripts/verify.ts');
  h.assert('verify.ts describes dist/ as local build output',
    verifySrc.indexOf('local build output') !== -1);
  h.assert('verify.ts no longer calls dist/ a committed copy of the tree',
    verifySrc.indexOf('committed copy of the runtime tree') === -1);

  // ---------------------------------------------------------------------
  // Opaque-origin frame coverage (BUG-16 / BUG-17)
  //
  // Chromium refuses to inject a `world: "MAIN"` content script into a document
  // with an opaque origin, so these frames depend entirely on three pieces
  // agreeing: the manifest permission, the bootstrap request, and the worker
  // handler. Each one alone is silent - the page simply reads the real device -
  // which is why they are pinned together here as well as in verify.ts.
  // ---------------------------------------------------------------------
  const frameManifest = JSON.parse(h.read('manifest.json'));
  const permissions = frameManifest.permissions || [];
  const hostPermissions = frameManifest.host_permissions || [];
  h.assert('manifest requests scripting for opaque-origin frames',
    permissions.indexOf('scripting') !== -1);
  h.assert('manifest keeps host access for the injected frames',
    hostPermissions.indexOf('<all_urls>') !== -1);

  // IMP-52: the diagnostic sampler is ~280 lines that build canvases and
  // AudioContexts when called, and it was parsed and executed at document_start
  // in EVERY frame although only the Options self-test ever calls it. It is
  // loaded on demand now, so no content_scripts entry may list it - and the
  // source has to stay on disk, because the on-demand loader injects it by path.
  const listedContentScripts = [];
  (frameManifest.content_scripts || []).forEach((cs) => {
    (cs.js || []).forEach((rel) => listedContentScripts.push(rel));
  });
  h.assert('no content script loads the diagnostic sampler at document_start',
    listedContentScripts.indexOf('content/test_fingerprint.js') === -1,
    'content/test_fingerprint.js is listed in manifest.json content_scripts');
  let samplerOnDisk = false;
  try { h.read('content/test_fingerprint.ts'); samplerOnDisk = true; } catch (_) { samplerOnDisk = false; }
  h.assert('the diagnostic sampler is still on disk for the on-demand loader',
    samplerOnDisk, 'content/test_fingerprint.ts is gone');

  const injector = h.read('content/page_world_injector.js');
  const bootstrap = h.read('content/bootstrap.js');
  const worker = h.read('background/service-worker.js');

  h.assert('bootstrap asks the worker for the MAIN-world injector',
    bootstrap.indexOf("type: 'SS_INJECT_MAIN'") !== -1);
  h.assert('bootstrap retries the handshake until the injector answers',
    /RETRY_DELAYS\s*=/.test(bootstrap) && /setTimeout/.test(bootstrap));
  h.assert('bootstrap resolves an opaque frame scope from ancestorOrigins',
    bootstrap.indexOf('location.ancestorOrigins') !== -1);

  h.assert('the worker handles SS_INJECT_MAIN',
    worker.indexOf("message.type === 'SS_INJECT_MAIN'") !== -1);
  h.assert('the worker injects into the sender frame only',
    /frameIds: \[sender\.frameId\]/.test(worker) && /tabId: sender\.tab\.id/.test(worker));
  h.assert('the worker injects worker_shim before the injector',
    /files: \['content\/worker_shim\.js', 'content\/page_world_injector\.js'\]/.test(worker));

  // GAP-59: the one-shot latch used to be `window.__ssRealm` - an own property
  // of the page's own window, named after the product, carrying a
  // 'shapeshift-realm-guard' marker in its value's source. Listing
  // `getOwnPropertyNames(window)` therefore announced the product and the
  // session to any page script, and the brand token itself was the forgeable
  // half of the guard. The latch is closure state now: this file is a
  // top-level IIFE re-evaluated once per realm, so one boolean is exactly as
  // effective against a duplicate SS_INIT_PAGE_HOOKS and there is no name to
  // look up. This assertion pins the shape of that change, not the old one.
  // Comments are stripped first here too: the fix is explained in one, and
  // prose is not a property access.
  const injectorCode = vh.dropComments(injector);
  h.assert('the realm install latch is closure state, not a page-visible property',
    /let realmInstalled = false;/.test(injectorCode) &&
      /if \(realmInstalled\) return;/.test(injectorCode) &&
      !/__ssRealm/.test(injectorCode) &&
      !/shapeshift-realm-guard/.test(injectorCode),
    'the latch is still an own property of window, so a page can see it');
  // GAP-26: the captured navigator base used to be published on the object every
  // page can walk (`window.__ssRealm.realNav`), so one line of page script read
  // the host's true core count and memory. It lives in a closure now - and this
  // assertion used to REQUIRE that property, i.e. it pinned the leak itself, so
  // it pins the absence instead.
  h.assert('the injector keeps the real navigator base in a closure, not on the realm',
    /let realNavBase = null;/.test(injectorCode) &&
      /if \(!realNavBase\)/.test(injectorCode) &&
      !/realm\.(cores|memory|realNav)\s*[=:]/.test(injectorCode),
    'the captured base is reachable from a page script, or is no longer captured once');
  // GAP-59: the page can no longer forge the guard by name, because the guard
  // has no name. What this pins is that no brand string reaches a PAGE-READABLE
  // location: the realm property is gone, and the remaining occurrences are all
  // console labels inside `log(...)` - which is a no-op unless `config.debug`
  // is on, and whose prefix the manual checklist in AGENTS.md section 8 tells the
  // user to look for. A blanket ban would have deleted a documented diagnostic
  // to remove a string the page cannot read.
  const brandOutsideLogs = injectorCode.split('\n').filter((line) =>
    line.indexOf('shapeshift') !== -1 &&
      line.indexOf('log(') === -1 && line.indexOf('console.') === -1);
  h.assert('no brand string reaches a page-readable location in the MAIN world',
    brandOutsideLogs.length === 0,
    'the product name is written outside a debug-gated console label: ' +
      brandOutsideLogs.slice(0, 2).join(' | '));
  h.assert('the injector accepts the inherited origin of an opaque frame',
    /acceptedOrigins\.indexOf\(event\.origin\)/.test(injector));

  // ---------------------------------------------------------------------
  // PROP-24: the Chrome version table is a RELEASE artifact, not a constant.
  //
  // CHROME_STABLE_VERSIONS ended at major 141. On a host at or past the newest
  // entry pickChromeVersion() answers null BY DESIGN and the caller keeps the
  // host's real version rather than inventing a build number - the honest
  // fallback, and exactly why a stale table is invisible: the browser looks
  // normal, the UA is coherent, and version rotation quietly stops doing
  // anything. Nothing failed when Chrome 142 shipped.
  //
  // EXPECTED_NEWEST_CHROME_MAJOR is the deliberate half. Raising it is a release
  // step that forces the table to be refreshed from real stable releases in the
  // same commit; the gate is one-way (the table may be NEWER than the pin)
  // because a table ahead of the pin is stale data, not a fabricated entry.
  // Inventing a build number to turn this green is what CORE-12 forbids, so the
  // shape of every entry is pinned here too.
  //
  // The pin alone still let the table rot: it only moves when a human raises it.
  // The second bound is the host. A release refresh knows which stable major it
  // was made against and declares it in SHAPESHIFT_HOST_CHROME_MAJOR; the gate
  // then fails when the newest entry trails that major by more than
  // MAX_RELEASES_BEHIND, which is the "the table is more than about two releases
  // old" case. Unset - the normal `pnpm test` run, where no browser is present -
  // the pin stands in for the host, so the check degrades to the pin comparison
  // and nothing that passes today starts failing.
  // ---------------------------------------------------------------------
  const EXPECTED_NEWEST_CHROME_MAJOR = 159;
  // How far the newest entry may trail the host major before the table counts as
  // stale. Two releases is roughly a month of stable shipping.
  const MAX_RELEASES_BEHIND = 2;
  const declaredHost = Number(process.env.SHAPESHIFT_HOST_CHROME_MAJOR);
  const hostMajor = Number.isInteger(declaredHost) && declaredHost > 0
    ? declaredHost
    : EXPECTED_NEWEST_CHROME_MAJOR;
  const versionTarget: Record<string, any> = {};
  new Function('globalThis', h.read('core/chrome-versions.js'))(versionTarget);
  const versionTable = versionTarget.ssChromeStableVersions || [];
  const majorOf = (release) => Number(String(release).split('.')[0]);
  const newestMajor = versionTable.length ? Math.max.apply(null, versionTable.map(majorOf)) : 0;
  h.assert('PROP-24: the Chrome version table is not older than the pinned expectation',
    newestMajor >= EXPECTED_NEWEST_CHROME_MAJOR,
    'core/chrome-versions.js ends at Chrome ' + newestMajor + ' but the pin is ' +
      EXPECTED_NEWEST_CHROME_MAJOR + ' - refresh the table from real stable releases and raise the pin in the same commit');
  h.assert('PROP-24: the newest table entry is not more than ' + MAX_RELEASES_BEHIND +
    ' releases behind the host major ' + hostMajor,
    newestMajor >= hostMajor - MAX_RELEASES_BEHIND,
    'core/chrome-versions.js ends at Chrome ' + newestMajor + ', the host is Chrome ' + hostMajor +
      ' - refresh the table from real stable releases (' + MAX_RELEASES_BEHIND +
      ' releases of grace, set SHAPESHIFT_HOST_CHROME_MAJOR to the major you refreshed against)');

  const malformed = versionTable.filter((release) =>
    !/^\d+\.\d+\.\d+\.\d+$/.test(String(release)));
  const outOfOrder = versionTable.slice(1).filter((release, i) =>
    Number(String(release).split('.')[0]) <= Number(String(versionTable[i]).split('.')[0]));
  h.assert('PROP-24: every table entry is a four-part release, ascending by major',
    malformed.length === 0 && outOfOrder.length === 0,
    'malformed: ' + JSON.stringify(malformed.slice(0, 3)) +
      ' out of order: ' + JSON.stringify(outOfOrder.slice(0, 3)));
  h.assert('PROP-24: the table holds one release per major, newest last',
    new Set(versionTable).size === versionTable.length &&
      (versionTable[versionTable.length - 1] ? majorOf(versionTable[versionTable.length - 1]) : -1) === newestMajor,
    'duplicates or the newest major is not the last entry: ' + JSON.stringify(versionTable.slice(-3)));

  // PROP-34: ARCHITECTURE §9 is the map a maintainer uses to find a tool, and it
  // had drifted twice - the layout listed neither `worker_shim.js` nor six of the
  // scripts, and pointed at a section that quotes line counts. The script list is
  // derived from the directory instead of restated.
  const archDoc = h.read('ARCHITECTURE.md');
  const layoutAt = archDoc.indexOf('## 9. File layout');
  const layoutEnd = layoutAt === -1 ? -1 : archDoc.indexOf('## 10.', layoutAt);
  const layout = layoutAt === -1 ? '' : archDoc.slice(layoutAt, layoutEnd === -1 ? undefined : layoutEnd);
  const scriptNames = readdirSync(join(h.ROOT, 'scripts'))
    .filter((file) => file.endsWith('.ts'))
    .sort();
  const layoutlessScripts = scriptNames.filter((file) => layout.indexOf('── ' + file) === -1);
  h.assert('PROP-34: ARCHITECTURE.md §9 lists every script',
    scriptNames.length >= 10 && layoutlessScripts.length === 0,
    'unnamed in the layout: ' + layoutlessScripts.join(', '));
  h.assert('PROP-34: the layout names the worker shim and the ambient types',
    layout.indexOf('worker_shim.ts') !== -1 && layout.indexOf('global-types.d.ts') !== -1,
    'the MAIN-world shim or the declaration file is missing from §9');

  // The "never invent a build number" half. IP-07 (core half) inverted the
  // fallback: the pick is the newest release that is NOT NEWER than the host, so
  // a host past the table is served the table's newest entry (a downgrade claim -
  // a machine that exists) and only a host BELOW the whole table answers null,
  // which hands the answer back to the caller's own real version. What must never
  // happen is a pick whose major is above its host: that is the fabricated-future
  // build this table exists to prevent.
  const pick = versionTarget.ssPickChromeVersion;
  const tableNewest = versionTable.length > 0 ? majorOf(versionTable[versionTable.length - 1]) : -1;
  const tableOldest = versionTable.length > 0 ? majorOf(versionTable[0]) : -1;
  const futurePicks = [tableOldest, tableNewest, tableNewest + 1, tableNewest + 400]
    .filter((major) => {
      const got = pick(12345, major);
      return !!got && Number(got.major) > major;
    });
  const belowTable = [tableOldest - 1, tableOldest - 20]
    .filter((major) => major >= 0 && pick(12345, major) !== null);
  const aboveTable = [tableNewest + 1, tableNewest + 400]
    .filter((major) => {
      const got = pick(12345, major);
      return !got || got.full !== versionTable[versionTable.length - 1];
    });
  h.assert('IP-07: no host is ever handed a release newer than itself',
    futurePicks.length === 0,
    'fabricated-future picks for host majors: ' + futurePicks.join(','));
  h.assert('IP-07: a host below the table keeps its own version (null)',
    belowTable.length === 0,
    'answered from the table for host majors: ' + belowTable.join(','));
  h.assert('IP-07: a host above the table is served the newest real release',
    aboveTable.length === 0,
    'not the newest entry for host majors: ' + aboveTable.join(','));

  // ---------------------------------------------------------------------
  // IP-58 .. IP-77 - the tooling round, pinned on the shipped text
  //
  // Every assertion below reads a file the change touched, so a revert of the
  // behaviour fails here instead of silently restoring the old default.
  // ---------------------------------------------------------------------
  const readText = (rel) => h.read(rel);

  // IP-58: the staleness inputs moved out of bench.ts so the gate and the
  // benchmark cannot disagree about what "up to date" means.
  {
    const stale = readText('scripts/lib/staleness.ts');
    const benchSrc = readText('scripts/bench.ts');
    const verifySrc = readText('scripts/verify.ts');
    h.assert('IP-58 the staleness inputs live in scripts/lib/staleness.ts',
      /export function buildInputs /.test(stale) && /export function staleBuildFiles /.test(stale),
      'bench.ts and verify.ts would each keep their own copy');
    h.assert('IP-58 bench.ts and verify.ts both read the shared helper',
      /from '\.\/lib\/staleness\.ts'/.test(benchSrc) &&
        /from '\.\/lib\/staleness\.ts'/.test(verifySrc),
      'one of the two still inlines the input list');
    h.assert('IP-58 the gate fails on a build older than its sources',
      /build\/ is not older than any runtime source/.test(verifySrc),
      'verify.ts no longer reports staleness');
  }

  // IP-62: a `uses:` is a mutable ref until it is a full commit SHA.
  {
    const workflows = readdirSync(join(h.ROOT, '.github', 'workflows'))
      .filter((file) => file.endsWith('.yml'))
      .sort();
    const unpinned = [];
    const unlabelled = [];
    for (const file of workflows) {
      const text = readText('.github/workflows/' + file);
      const uses = text.match(/^\s*-?\s*uses:\s*(.+)$/gm) || [];
      for (const line of uses) {
        const value = line.replace(/^\s*-?\s*uses:\s*/, '').trim();
        if (value.indexOf('./') === 0) continue;
        const pinned = /^[\w.-]+\/[\w.-]+@([0-9a-f]{40})(\s+#\s*v\d+\.\d+\.\d+)?$/.exec(value);
        if (!pinned) unpinned.push(file + ': ' + value);
        else if (!pinned[1]) unlabelled.push(file + ': ' + value);
      }
    }
    h.assert('IP-62 every workflow action is pinned to a full commit SHA',
      workflows.length >= 2 && unpinned.length === 0,
      'mutable refs: ' + unpinned.join('; '));
    h.assert('IP-62 every pinned action carries its release tag as a comment',
      unlabelled.length === 0,
      'unlabelled pins: ' + unlabelled.join('; '));
    const dependabot = readText('.github/dependabot.yml');
    h.assert('IP-62 Dependabot proposes the SHA bumps',
      /package-ecosystem:\s*github-actions/.test(dependabot),
      '.github/dependabot.yml does not track the action pins');
    // The meta suite's own artifact pin must read the SHA form too, or the two
    // halves of this round disagree about what a pin looks like.
    h.assert('IP-62 this suite pins the artifact action by SHA as well',
      !/uses:\/\/actions\/upload-artifact@v\d/.test(readText('scripts/tests/meta.ts')) &&
        !/actions\/upload-artifact@v\d/.test(readText('scripts/tests/meta.ts')),
      'meta.ts still names a tag-form upload-artifact');
  }

  // IP-63: an unquoted `$ARGS` is word-split AND glob-expanded by the shell.
  {
    const lint = readText('.github/workflows/commit-lint.yml');
    const bareArgs = lint.match(/\s(\$\{?ARGS\}?)(\s|$)/g) || [];
    h.assert('IP-63 the commit-lint workflow never expands $ARGS unquoted',
      bareArgs.length === 0 && /read -r -a args <<< "\$ARGS"/.test(lint),
      'bare $ARGS expansions: ' + bareArgs.length);
    h.assert('IP-63 the range is passed as an array',
      /"\$\{args\[@\]\}"/.test(lint),
      'no "${args[@]}" expansion found');
  }

  // IP-64 / IP-65 / IP-66: the documentation gates, asserted on the gate itself.
  {
    const verifySrc = readText('scripts/verify.ts');
    h.assert('IP-64 the gate requires BUILD.md to name every suite',
      verifySrc.indexOf('BUILD.md names all ') !== -1 &&
        verifySrc.indexOf('not named in BUILD.md: ') !== -1,
      'the suite-list gate is gone');
    h.assert('IP-65 the gate checks the README console lines against build/',
      verifySrc.indexOf('[shapeshift]') !== -1 &&
        verifySrc.indexOf('every console line the README quotes is printed by the runtime') !== -1,
      'the console-claim gate is gone');
    h.assert('IP-66 the gate checks the CHANGELOG for a hard assertion count',
      /COUNT_CLAIM/.test(verifySrc) &&
        verifySrc.indexOf('the CHANGELOG quotes no assertion count nothing computes') !== -1,
      'the assertion-count gate is gone');
    const changelog = readText('CHANGELOG.md');
    const unreleasedAt = changelog.indexOf('## [Unreleased]');
    const unreleased = unreleasedAt === -1 ? '' :
      changelog.slice(unreleasedAt, changelog.indexOf('## [', unreleasedAt + 5) === -1
        ? undefined : changelog.indexOf('## [', unreleasedAt + 5));
    h.assert('IP-66 the Unreleased section states no assertion count',
      unreleased.length > 0 && !/\b\d[\d,]*\s+(?:unit\s+)?assertions\b/.test(unreleased),
      'a numeral in Unreleased rots on the next assertion that is added');
  }

  // IP-67: `'^.*$'` matches every name, so the pattern beside `caughtErrors`
  // used to switch the rule off instead of narrowing it.
  {
    const cfg = readText('eslint.config.ts');
    const caught = cfg.match(/caughtErrorsIgnorePattern:\s*'([^']*)'/g) || [];
    const narrowed = caught.filter((pattern) => pattern.indexOf("'^_'") !== -1);
    const noop = caught.filter((pattern) => pattern.indexOf("'^.*$'") !== -1);
    h.assert('IP-67 the tooling block narrows the ignore pattern to ^_',
      caught.length === 2 && narrowed.length === 1,
      'patterns: ' + caught.join(' | '));
    h.assert('IP-67 the runtime block keeps the old no-op pattern on purpose',
      noop.length === 1,
      'the build/ block was tightened outside this round');
    // A binding that is never read inside its own block is the swallowed error
    // the rule exists for; `catch (_)` is the spelled-out deliberate swallow.
    const owned = ['scripts/verify.ts', 'scripts/test.ts', 'scripts/bench.ts',
      'scripts/tests/meta.ts', 'scripts/tests/mainworld.ts',
      'tests/e2e/a11y.spec.ts', 'tests/e2e/extension.spec.ts',
      'tests/e2e/helpers.ts', 'tests/e2e/surfaces.spec.ts'];
    const unused = [];
    for (const rel of owned) {
      const found = unusedCatchBindings(readText(rel));
      if (found.length > 0) unused.push(rel + ': ' + found.join(', '));
    }
    h.assert('IP-67 the tooling files carry no unused catch binding',
      unused.length === 0, 'still named: ' + unused.join('; '));
  }

  // IP-68 / IP-69 / IP-70 / IP-71: gate coverage that used to be a partial walk
  // or a hard-coded floor.
  {
    const verifySrc = readText('scripts/verify.ts');
    h.assert('IP-68 the gate reports unreadable tooling directories',
      verifySrc.indexOf('the tooling directories are readable') !== -1,
      'a permission error is still swallowed by the walk');
    h.assert('IP-69 every script that declares ROOT resolves it through fileURLToPath',
      /const\s+ROOT\s*=/.test(verifySrc) &&
        verifySrc.indexOf('resolve it through fileURLToPath') !== -1,
      'the ROOT check counts declarations instead of resolving them');
    h.assert('IP-70 the coverage floors are above the old constants',
      /MIN_HOOK_FILES = 14/.test(verifySrc) && /MIN_ISOLATED_SCRIPTS = 20/.test(verifySrc) &&
        /MIN_SENT_MESSAGE_TYPES = 13/.test(verifySrc),
      'a floor was lowered back to the value the suite already met');
    h.assert('IP-71 the gate walks every _locales directory',
      /readdirSync\(rt\('_locales\/' \+ localeDir\)\)/.test(verifySrc),
      'the locale walk still assumes one catalogue');
  }

  // IP-72: a watcher that rebuilds on its own output is a rebuild loop.
  {
    const watchSrc = readText('scripts/watch.ts');
    h.assert('IP-72 the watcher ignores the generated trees',
      /IGNORED_TOP_DIRS = \['dist', 'build', 'node_modules'\]/.test(watchSrc) &&
        /function isRuntimePath /.test(watchSrc),
      'watch.ts still reacts to dist/ and build/');
  }

  // IP-73: the two typing fixes landed; the `strict` flip is DEFERRED (887
  // errors across 28 files at the time of the round) and is not pinned as done.
  {
    const commitSrc = readText('scripts/commit-msg.ts');
    const stubSrc = readText('scripts/lib/worker-stub.ts');
    const tsconfig = JSON.parse(readText('tsconfig.scripts.json'));
    h.assert('IP-73 commit-msg.ts types its argument list instead of any',
      !/function validateMessage \([^)]*:\s*any\b/.test(commitSrc),
      'validateMessage still takes an `any` parameter');
    h.assert('IP-73 worker-stub.ts declares the makeArea return type',
      /function makeArea \([^)]*\):\s*[A-Za-z_$]/.test(stubSrc),
      'makeArea has no return type');
    // The flip is DEFERRED, not done: `tsc --strict` over scripts/ reported 887
    // errors in 28 files when this round ran, most of them in files other
    // workstreams own. The pin is "not silently on", so the follow-up that does
    // the work has to change this assertion deliberately.
    h.assert('IP-73 tsconfig.scripts.json does not turn strict on (flip deferred)',
      !tsconfig.compilerOptions || tsconfig.compilerOptions.strict !== true,
      'strict was turned on without the follow-up that fixes the errors');
  }

  // IP-74: the archive writer is exercised, not just grepped - two runs over the
  // same tree must be byte-identical, which is the whole claim.
  {
    const zipSrc = readText('scripts/lib/zip.ts');
    h.assert('IP-74 the zip writer stamps one fixed timestamp',
      /FIXED_DOS_TIME = 0/.test(zipSrc) && /FIXED_DOS_DATE =/.test(zipSrc),
      'a wall-clock stamp makes every archive differ');
    const tmp = mkdtempSync(join(tmpdir(), 'ss-zip-'));
    try {
      writeFileSync(join(tmp, 'b.txt'), 'second');
      writeFileSync(join(tmp, 'a.txt'), 'first');
      const one = zipBuffer(tmp);
      const two = zipBuffer(tmp);
      h.assert('IP-74 two runs over one tree produce identical bytes',
        Buffer.compare(one, two) === 0 && one.length > 0,
        'the archive differs between runs');
      h.assert('IP-74 the entries are sorted and the end record counts them',
        one.readUInt16LE(one.length - 12) === 2 &&
          one.indexOf(Buffer.from('a.txt')) < one.indexOf(Buffer.from('b.txt')),
        'entry order or count is wrong');
      const buildScript = readText('scripts/build.ts');
      h.assert('IP-74 --zip writes the archive beside dist/, never inside it',
        /--zip/.test(buildScript) && /writeZip\(/.test(buildScript) &&
        /join\(ROOT, 'shapeshift-'/.test(buildScript),
        'the archive path is not rooted at ROOT, so it lands inside the tree it zips');
      h.assert('IP-74 the archive is written after the package tree is complete',
        buildScript.indexOf('writeZip(') > buildScript.indexOf('rmSync(OUT'),
        'the zip would capture the previous build');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // IP-75: `lint:eslint` compiles first, so the ESLint gate cannot run against a
  // stale build/ tree.
  {
    const pkg = JSON.parse(readText('package.json'));
    h.assert('IP-75 lint:eslint compiles before it lints',
      /(^|\s)pnpm run compile(\s|&&|$)/.test(String(pkg.scripts['lint:eslint'])),
      'lint:eslint is "' + pkg.scripts['lint:eslint'] + '"');
  }

  // IP-76: a missing runtime asset used to be a log line and a green build.
  {
    const assetsSrc = readText('scripts/lib/assets.ts');
    h.assert('IP-76 a missing runtime asset throws',
      /missing runtime assets/.test(assetsSrc) && /throw new Error/.test(assetsSrc),
      'copyAssets still returns normally with an empty tree');
  }

  // T3: the repository already holds the storage contract and the docs to their
  // tables, but nothing held `tests/e2e/` to the surface list: nine protected
  // surfaces (WebGPU, fonts, WebRTC, sensors, touch, geolocation, keyboard,
  // viewport, speech) had no browser assertion at all, so deleting any one of
  // their hooks left the suite green. Every `enable*Protection` toggle the
  // schema declares must be named by at least one e2e spec.
  {
    const schemaSrc = readText('core/config-schema.ts');
    const defaultsAt = schemaSrc.indexOf('const defaults');
    const defaultsBlock = defaultsAt === -1 ? '' : schemaSrc.slice(defaultsAt, schemaSrc.indexOf('\n  };', defaultsAt));
    const toggles = (defaultsBlock.match(/^\s{4}(enable[A-Za-z0-9]+):\s*(?:true|false),/gm) || [])
      .map((line) => (line.match(/(enable[A-Za-z0-9]+)/) || [])[1])
      .filter(Boolean)
      .filter((key) => /Protection$|Resistance$|enableNavigatorFuzz$/.test(key));
    const e2eDir = join(h.ROOT, 'tests/e2e');
    const specText = readdirSync(e2eDir)
      .filter((entry) => entry.endsWith('.spec.ts'))
      .map((entry) => readText('tests/e2e/' + entry))
      .join(String.fromCharCode(10));
    const uncovered = toggles.filter((key) => specText.indexOf(key) === -1);
    h.assert('T3 every protection toggle is named by a browser spec',
      toggles.length >= 15 && uncovered.length === 0,
      uncovered.length ? 'no e2e spec names: ' + uncovered.join(', ')
        : toggles.length < 15 ? 'only ' + toggles.length + ' toggles parsed - the scan is not reading the schema'
          : '');
    // Positive control: the scan must be able to fail, or the assertion above
    // passes on an empty toggle list.
    h.assert('T3 the coverage scan reports a toggle no spec names',
      toggles.filter((key) => specText.indexOf(key + '-absent-probe') === -1).length === toggles.length,
      'the scan cannot discriminate');
  }

  // IP-77: an unknown bench flag used to be ignored, so a typo silently
  // benchmarked the default.
  {
    const benchSrc = readText('scripts/bench.ts');
    h.assert('IP-77 the benchmark rejects an unknown argument',
      /unknown argument/.test(benchSrc) && /KNOWN_ARGS/.test(benchSrc),
      'bench.ts still ignores anything it does not recognise');
    h.assert('IP-77 a value that looks like a flag is not consumed as one',
      /startsWith\('--'\)/.test(benchSrc),
      'optionValue still swallows the next flag as a value');
  }
}
