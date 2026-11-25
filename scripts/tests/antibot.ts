// Anti-bot challenge guard suite (core/antibot.js).
//
// The guard decides whether content/bootstrap.js installs anything at all for the
// current document. It is the one code path where a wrong answer is invisible:
// a false negative ships a spoofed browser into a Cloudflare managed challenge
// (the loop this module exists to prevent), and a false positive silently
// unprotects a page that never asked to be. Both directions are asserted here,
// and the decision is exercised as the pure `classify()` the live `detect()`
// delegates to, so no DOM is needed.
export const name = 'anti-bot challenge guard';

/**
 * Run the anti-bot guard assertions.
 * @param {{assert: Function, section: Function, loadCore: Function}} h
 *   Host harness: assert(label, cond, detail), section(name),
 *   loadCore(relPath, sandbox).
 * @returns {Promise<void>} Resolves when the suite finishes.
 */
export async function run (h) {
  h.section(name);

  const sandbox = h.loadCore('core/antibot.js');
  const antiBot = sandbox.ssAntiBot;

  h.assert('core/antibot.js publishes ssAntiBot', !!(antiBot && typeof antiBot.classify === 'function'));

  // --- the pure decision ----------------------------------------------------
  const cases = [
    [
      'a Cloudflare challenge widget frame is skipped',
      { host: 'challenges.cloudflare.com', path: '/cdn-cgi/challenge-platform/h/b/turnstile/f/av0' },
      true,
      'widget-frame'
    ],
    [
      'a subdomain of a listed widget host is skipped',
      { host: 'foo.hcaptcha.com', path: '/1/api.js' },
      true,
      'widget-frame'
    ],
    [
      'a frame whose ANCESTOR is a widget host is skipped',
      { host: 'example.com', path: '/', ancestors: ['https://challenges.cloudflare.com'] },
      true,
      'widget-ancestor'
    ],
    [
      'a challenge-platform path is skipped',
      { host: 'example.com', path: '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1' },
      true,
      'challenge-path'
    ],
    [
      'the interstitial markup is skipped',
      { host: 'example.com', path: '/login', markup: '#challenge-form' },
      true,
      'challenge-markup'
    ],
    [
      'an ordinary page is NOT skipped',
      { host: 'example.com', path: '/login', markup: '' },
      false,
      'none'
    ],
    [
      'a page with no input at all is NOT skipped',
      {},
      false,
      'none'
    ],
    [
      'a host that merely CONTAINS a listed name is NOT skipped',
      { host: 'notcloudflare.com', path: '/', markup: '' },
      false,
      'none'
    ]
  ];
  cases.forEach(([label, input, expected, reason]) => {
    const verdict = antiBot.classify(input);
    h.assert(
      label,
      verdict.challenge === expected && verdict.reason === reason,
      JSON.stringify(verdict)
    );
  });

  // `hostFromOrigin` must not be fooled by a suffix match, and must survive the
  // opaque `null` origin that about:blank / srcdoc documents report.
  h.assert('hostFromOrigin parses an origin', antiBot.hostFromOrigin('https://challenges.cloudflare.com') === 'challenges.cloudflare.com');
  h.assert('hostFromOrigin rejects the opaque origin', antiBot.hostFromOrigin('null') === '');
  h.assert('hostFromOrigin rejects a non-string', antiBot.hostFromOrigin(undefined) === '');
  h.assert('isWidgetHost matches an exact host', antiBot.isWidgetHost('challenges.cloudflare.com') === true);
  h.assert('isWidgetHost rejects a lookalike suffix', antiBot.isWidgetHost('evilchallenges.cloudflare.com.evil.test') === false);

  // --- the live wrapper, against a minimal fake frame ------------------------
  // `detect()` must never throw: bootstrap calls it on the failure-sensitive path,
  // and a throw there would turn every challenge load into a "bootstrap failed"
  // diagnostic instead of a clean skip.
  //
  // The fake location is built field by field rather than from `new URL(...)`:
  // scripts/verify.ts bans a bare `<dot>pathname` in any script under scripts/
  // and tests/ (it is the Windows-breaking way to resolve ROOT), and reading the
  // path off a parsed URL would trip that rule.
  const fakeWin = (host, path, ancestors?) => ({
    location: {
      hostname: host,
      pathname: path,
      origin: 'https://' + host,
      ancestorOrigins: ancestors || []
    }
  });
  const fakeDoc = (selector) => ({
    querySelector: (sel) => (sel === selector ? {} : null)
  });

  const live = antiBot.detect(fakeWin('capskip.com', '/captcha-demo/cloudflare-challenge/'), fakeDoc('#challenge-form'));
  h.assert('detect() sees the interstitial markup', live.challenge === true && live.reason === 'challenge-markup', JSON.stringify(live));

  const clean = antiBot.detect(fakeWin('capskip.com', '/'), fakeDoc('#never-matches'));
  h.assert('detect() leaves an ordinary page alone', clean.challenge === false, JSON.stringify(clean));

  const broken = antiBot.detect(null, null);
  h.assert('detect() survives a missing window and document', broken.challenge === false, JSON.stringify(broken));

  // --- the guard is concealed like the rest of the namespace -----------------
  // An enumerable `ssAntiBot` would put the extension's name in
  // Object.keys(globalThis) on exactly the pages where invisibility matters most.
  const stealthSource = h.read('core/stealth.js');
  h.assert(
    'core/stealth.js conceals ssAntiBot',
    stealthSource.indexOf("'ssAntiBot'") !== -1
  );

  // --- worker_shim.js mirrors these lists, and the mirror must not drift -------
  //
  // content/worker_shim.js is a MAIN-world content script, so it cannot import
  // core/antibot.js; it carries a copy of the widget-host list, of the document
  // selectors and of the challenge path prefix, and uses them to delete its own
  // page-visible `ssBuildWorkerShim` global in a challenge frame the injector
  // never reaches. A copy that drifts is worse than no copy: a host added here
  // and not there leaves the builder on `window` in exactly the frame where
  // invisibility matters most, and section 3 of AGENTS.md treats the leak as a
  // tell. These assertions fail on any difference, including order.

  /**
   * Pull one single-quoted string-array literal out of a source file, by the
   * name of its declaration. Deliberately literal (no `+` concatenation, no
   * template literals) so a drift is a test failure rather than a silently
   * skipped parse.
   *
   * The slice runs to the `];` that closes the declaration, not to the first
   * `]` in the text: `[id^="cf-chl-widget-"]` carries a bracket of its own, and
   * closing on that one silently truncated the list to two entries.
   * @param {string} source - File contents.
   * @param {string} declaration - Full `const NAME = [` prefix to read from.
   * @returns {string[]|null} The literal's entries in source order, or null when
   *   the declaration is absent.
   */
  const stringList = (source, declaration) => {
    const start = source.indexOf(declaration);
    if (start === -1) return null;
    const tail = source.slice(start + declaration.length);
    const end = tail.indexOf('];');
    if (end === -1) return null;
    const entries = [];
    tail.slice(0, end).split('\n').forEach((line) => {
      const value = line.trim();
      if (value.length > 1 && value.charAt(0) === "'" && value.charAt(value.length - 1) === "'") {
        entries.push(value.slice(1, -1));
      } else if (value.length > 1 && value.charAt(0) === "'" && value.charAt(value.length - 2) === "'") {
        entries.push(value.slice(1, -2));
      }
    });
    return entries;
  };

  const shimSource = h.read('content/worker_shim.js');
  const shimHosts = stringList(shimSource, 'var CHALLENGE_WIDGET_HOSTS = [');
  const shimSelectors = stringList(shimSource, 'var CHALLENGE_SELECTORS = [');
  // The path prefix is a single string constant, not a list; read it with the
  // same literal shape the shim uses so `shimPathPrefix` is either the value the
  // shim ships or null.
  const pathPrefixMatch = /var CHALLENGE_PATH_PREFIX = '([^']*)'/.exec(shimSource);
  const shimPathPrefix = pathPrefixMatch ? pathPrefixMatch[1] : null;
  h.assert(
    'worker_shim.js declares the widget-host list it mirrors',
    shimHosts !== null, 'no CHALLENGE_WIDGET_HOSTS literal found in content/worker_shim.js');
  h.assert(
    'worker_shim.js declares the selector list it mirrors',
    shimSelectors !== null, 'no CHALLENGE_SELECTORS literal found in content/worker_shim.js');
  h.assert(
    'the widget-host list is exactly the one core/antibot.js ships',
    JSON.stringify(shimHosts) === JSON.stringify(antiBot.WIDGET_HOSTS),
    'shim=' + JSON.stringify(shimHosts) + ' core=' + JSON.stringify(antiBot.WIDGET_HOSTS));
  h.assert(
    'the selector list is exactly the one core/antibot.js ships',
    JSON.stringify(shimSelectors) === JSON.stringify([].concat(
      antiBot.DOC_SELECTORS,
      ['script[src*="/cdn-cgi/challenge-platform/"][src*="/orchestrate/"]']
    )),
    'shim=' + JSON.stringify(shimSelectors) +
      ' core=' + JSON.stringify(antiBot.DOC_SELECTORS) + ' + the orchestrate selector');
  const challengePath = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1';
  h.assert(
    'the challenge path prefix the shim mirrors is the one the guard uses',
    shimPathPrefix !== null &&
      antiBot.classify({ host: 'example.test', path: challengePath }).challenge ===
        (challengePath.indexOf(shimPathPrefix) !== -1) &&
      antiBot.classify({ host: 'example.test', path: '/account/login' }).challenge ===
        ('/account/login'.indexOf(shimPathPrefix) !== -1),
    JSON.stringify({ mirrored: shimPathPrefix, guard: antiBot.classify({ host: 'example.test', path: challengePath }) }));
}
