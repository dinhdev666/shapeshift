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
      { host: 'challenges.cloudflare.com', path: '/cdn-cgi/challenge-platform/h/b', markup: '#challenge-form' },
      true,
      'widget-frame'
    ],
    [
      'page-controlled markup on an ordinary site is NOT skipped',
      { host: 'example.com', path: '/login', markup: '#challenge-form' },
      false,
      'none'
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

  const live = antiBot.detect(fakeWin('challenges.cloudflare.com', '/cdn-cgi/challenge-platform/h/b'), fakeDoc('#challenge-form'));
  h.assert('detect() skips a verified challenge host', live.challenge === true && live.reason === 'widget-frame', JSON.stringify(live));
  const forged = antiBot.detect(fakeWin('capskip.com', '/captcha-demo/cloudflare-challenge/'), fakeDoc('#challenge-form'));
  h.assert('detect() ignores page-writable markup on an ordinary host', forged.challenge === false, JSON.stringify(forged));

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
        (challengePath.indexOf(shimPathPrefix) === 0) &&
      antiBot.classify({ host: 'example.test', path: '/account/login' }).challenge ===
        ('/account/login'.indexOf(shimPathPrefix) === 0),
    JSON.stringify({ mirrored: shimPathPrefix, guard: antiBot.classify({ host: 'example.test', path: challengePath }) }));

  // --- IP-01: the challenge path rule is ANCHORED ----------------------------
  //
  // A substring test (`indexOf(prefix) !== -1`) matched any path that merely
  // CONTAINED `/cdn-cgi/`: a CDN mirror path, a blog post about Cloudflare, an
  // asset bundle named after it. Every such document was silently unproteced -
  // no hooks, no handshake - which is a protection hole a page can trigger by
  // choosing its own URL.
  [
    ['/assets/cdn-cgi/app.js', false],
    ['/blog/2024/06/cdn-cgi/page', false],
    ['/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1', true],
    ['/CDN-CGI/challenge-platform/x', true]
  ].forEach(([path, expected]) => {
    const verdict = antiBot.classify({ host: 'example.test', path });
    h.assert(
      'IP-01: ' + path + (expected ? ' is a challenge' : ' is not a challenge'),
      verdict.challenge === expected,
      JSON.stringify(verdict)
    );
  });

  // --- IP-02: manifest exclude_matches and WIDGET_HOSTS agree ----------------
  //
  // The two lists are the same decision expressed twice: the manifest keeps the
  // content scripts out of a widget frame, and WIDGET_HOSTS keeps the guard out
  // of one it still runs in. A host added to one and not the other is a frame
  // that is either patched by the hooks (widget broken) or skipped by the
  // manifest for no reason (protection silently off).
  {
    const manifest = JSON.parse(h.read('manifest.json'));
    const entries = manifest.content_scripts || [];
    const lists = entries.map((entry) => entry.exclude_matches || []);
    // IP-02: the two sides spell the same host differently. manifest.json writes
    // match PATTERNS (`*://*.hcaptcha.com/*`, `*://www.google.com/recaptcha/*`)
    // while core/antibot.ts writes bare hosts (`hcaptcha.com`), so a raw string
    // comparison reported every wildcard entry as missing on one side or the
    // other. Both sides are normalised to a bare lowercase host first - a
    // leading `*.` and a trailing `/*` are match-pattern syntax, not part of the
    // host - and the parity assertion then compares HOST SETS.
    const normaliseHost = (value) =>
      String(value).trim().toLowerCase().replace(/^\*\./, '').replace(/\/\*$/, '');
    // `*://*.hcaptcha.com/*` -> { host: 'hcaptcha.com', path: '/*' }
    const parsePattern = (pattern) => {
      const raw = String(pattern).replace(/^\*:\/\//, '');
      const slash = raw.indexOf('/');
      return slash === -1
        ? { host: normaliseHost(raw), path: '' }
        : { host: normaliseHost(raw.slice(0, slash)), path: raw.slice(slash) };
    };
    // A normalised pattern host covers itself and its subdomains, which is what
    // the manifest's `*.` wildcard means: `hcaptcha.com` excludes
    // `challenges.hcaptcha.com` as well.
    const covers = (patternHost, host) => {
      const want = normaliseHost(host);
      return patternHost === want || want.endsWith('.' + patternHost);
    };
    const parsed = lists[0].map(parsePattern);
    const listed = parsed.map((p) => p.host);
    const widgetHosts = (antiBot.WIDGET_HOSTS || []).map(normaliseHost);
    const pathRules = antiBot.PATH_WIDGET_HOSTS || [];
    h.assert(
      'IP-02: both content_scripts entries carry the same exclude_matches',
      lists.length === 2 && JSON.stringify(lists[0]) === JSON.stringify(lists[1]),
      JSON.stringify(lists.map((l) => l.length))
    );
    const uncovered = widgetHosts.filter((host) =>
      !listed.some((patternHost) => covers(patternHost, host)));
    h.assert(
      'IP-02: every WIDGET_HOSTS entry is excluded in manifest.json',
      uncovered.length === 0,
      'not excluded: ' + uncovered.join(', ')
    );
    // A pattern is explained when it is a widget host, or when it is exactly the
    // path-scoped rule the guard applies (host + path prefix).
    const unexplained = parsed.filter((p) =>
      !widgetHosts.some((host) => covers(p.host, host)) &&
      !pathRules.some((rule) => normaliseHost(rule.host) === p.host &&
        rule.path.indexOf(p.path.replace(/\*$/, '')) === 0)).map((p) => p.host + p.path);
    h.assert(
      'IP-02: every manifest exclusion is a widget host the guard knows',
      unexplained.length === 0,
      'unexplained: ' + unexplained.join(', ')
    );
    h.assert(
      'IP-02: funcaptcha.com is excluded (it was missing from both lists)',
      listed.some((patternHost) => covers(patternHost, 'funcaptcha.com')) &&
        antiBot.isWidgetHost('funcaptcha.com'),
      JSON.stringify(listed)
    );
    // The path-scoped rule cannot be expressed as a bare host, so it is checked
    // as the exact pattern the manifest must carry.
    const pathScoped = antiBot.PATH_WIDGET_HOSTS || [];
    h.assert(
      'IP-11: every path-scoped widget host has a path-scoped manifest entry',
      pathScoped.length > 0 && pathScoped.every((rule) =>
        lists[0].indexOf('*://' + rule.host + rule.path + '*') !== -1),
      JSON.stringify(lists[0])
    );
  }

  // --- IP-11: the widget hosts that were missing -----------------------------
  h.assert(
    'IP-11: recaptcha.google.com is a widget host',
    antiBot.isWidgetHost('recaptcha.google.com') === true
  );
  h.assert(
    'IP-11: altcha.org is a widget host',
    antiBot.isWidgetHost('altcha.org') === true
  );
  h.assert(
    'IP-11: a www.google.com/recaptcha/ frame is a widget frame',
    antiBot.classify({ host: 'www.google.com', path: '/recaptcha/api2/anchor' }).reason === 'widget-frame'
  );
  h.assert(
    'IP-11: www.google.com is NOT a widget host (only its /recaptcha/ path is)',
    antiBot.isWidgetHost('www.google.com') === false &&
      antiBot.classify({ host: 'www.google.com', path: '/search?q=x' }).challenge === false
  );

  // --- IP-12: only the interstitial's own markup is a challenge --------------
  //
  // `.cf-turnstile` / `[name="cf-turnstile-response"]` are ordinary captcha
  // widgets a normal page embeds. Treating one as an interstitial disabled
  // protection on every site that uses a captcha - the false-positive direction
  // this suite exists to catch.
  [
    ['#challenge-form', 'none'],
    ['#challenge-stage', 'none'],
    ['orchestrate-script', 'none'],
    ['widget-markup', 'none']
  ].forEach(([markup, expected]) => {
    const verdict = antiBot.classify({ host: 'example.test', path: '/login', markup });
    h.assert(
      'IP-12: markup ' + markup + ' is ' + (expected === 'none' ? 'NOT a challenge' : 'a challenge'),
      verdict.challenge === (expected !== 'none'),
      JSON.stringify(verdict)
    );
  });
  const widgetDoc = fakeDoc('.cf-turnstile');
  h.assert(
    'IP-12: hasChallengeMarkup reports a bare widget as widget-markup',
    antiBot.hasChallengeMarkup(widgetDoc) === 'widget-markup',
    antiBot.hasChallengeMarkup(widgetDoc)
  );
  h.assert(
    'IP-12: the widget selectors are no longer challenge selectors',
    antiBot.DOC_SELECTORS.indexOf('.cf-turnstile') === -1 &&
      antiBot.WIDGET_MARKUP_SELECTORS.indexOf('.cf-turnstile') !== -1
  );

  // --- IP-18 / IP-19 / IP-20: the manifest surface ---------------------------
  {
    const manifest = JSON.parse(h.read('manifest.json'));
    const messages = JSON.parse(h.read('_locales/en/messages.json'));

    // IP-18: an incognito window is a fingerprint surface the extension cannot
    // partition - the same salt would otherwise be shared by a normal and a
    // private window, which is exactly the linkage a private window exists to
    // break. Refusing to run there is the honest answer.
    h.assert(
      'IP-18: incognito is not_allowed',
      manifest.incognito === 'not_allowed',
      'incognito is ' + JSON.stringify(manifest.incognito)
    );

    // IP-19: a __MSG_*__ token with no catalog entry renders as the raw token
    // in the context menu, and verify.ts already enforces catalog parity - this
    // pins the manifest half so a command added without copy fails here too.
    const commands = manifest.commands || {};
    const names = Object.keys(commands);
    const tokens = names.map((n) => String(commands[n].description || ''));
    const missing = tokens.filter((t) => {
      const m = /^__MSG_(.+)__$/.exec(t);
      return !m || !messages[m[1]];
    });
    h.assert(
      'IP-19: every command description is a localised message that exists',
      names.length >= 2 && missing.length === 0,
      'commands ' + JSON.stringify(names) + ' unresolved ' + JSON.stringify(missing)
    );

    // IP-20: no web_accessible_resources means no extension URL a page can
    // probe, and a CSP without a relaxed script/style source means an injected
    // inline handler cannot run even if one slipped through.
    // MV3 names the key `extension_pages` (an older build used `extension`);
    // read whichever is there so a rename fails loudly instead of comparing ''.
    const policy = manifest.content_security_policy || {};
    const csp = String(policy.extension_pages || policy.extension || '');
    h.assert(
      'IP-20: the manifest declares an extension_pages CSP',
      csp !== '',
      'content_security_policy is ' + JSON.stringify(policy)
    );
    h.assert(
      'IP-20: no web_accessible_resources are declared',
      !('web_accessible_resources' in manifest),
      'the manifest still exposes ' + JSON.stringify(manifest.web_accessible_resources)
    );
    h.assert(
      'IP-20: the CSP allows no inline or remote script/style source',
      csp.indexOf('unsafe-inline') === -1 && csp.indexOf('unsafe-eval') === -1 &&
        csp.indexOf('http:') === -1 && csp.indexOf('https:') === -1 &&
        csp.indexOf("object-src 'none'") !== -1,
      'CSP is ' + JSON.stringify(csp)
    );
  }
}
