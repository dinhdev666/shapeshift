// Anti-bot challenge compatibility guard.
//
// A Cloudflare managed challenge is served AT the destination URL: the browser
// receives the interstitial as a document whose URL is the page the user asked
// for. No `matches` / `exclude_matches` pattern can single it out, and Cloudflare
// documents (developers.cloudflare.com/cloudflare-challenges/concepts/
// how-challenges-work) that extensions which rewrite the User-Agent or the
// Canvas/WebGL APIs are not supported, and that a challenge which "fails or
// cannot be completed" simply serves another interstitial - the visible loop.
//
// The only reliable way for a fingerprint-shaping extension to coexist with a
// challenge is to stay completely out of the way for that one document: install
// no hook and post no handshake, so the challenge sees the same pristine browser
// it would see with no extension installed. Protection resumes on the real page
// the challenge unlocks, because that navigation is a fresh document.
//
// What is deliberately NOT here:
//  - no network, no storage write, no `chrome.*` call;
//  - no page-visible global beyond the ISOLATED `ssAntiBot` this file publishes
//    in its own world (the page cannot see it);
//  - no "pause this site" side effect. A challenge load must not teach the
//    extension that the origin is unprotected: the very next load of that origin
//    is the real page, and it must be protected.
(function () {
  'use strict';

  // Hosts that serve a challenge widget in a frame. A frame on one of these is
  // never the document the user asked for, and patching a vendor's own challenge
  // frame is the classic way to break the widget (its script runs in that realm).
  const WIDGET_HOSTS: string[] = [
    'challenges.cloudflare.com',
    'challenges.cloudflare-cn.com',
    'hcaptcha.com',
    'challenges.hcaptcha.com',
    'recaptcha.net',
    // IP-11: reCAPTCHA Enterprise serves its widget from its own origin, and the
    // bare `recaptcha.net` entry never matched it - a frame on this host was
    // patched like any other page, which is the case that breaks the widget.
    'recaptcha.google.com',
    'arkoselabs.com',
    'funcaptcha.com',
    'perimeterx.net',
    'px-cdn.net',
    'datadome.co',
    'kasada.io',
    'geetest.com',
    // IP-11: ALTCHA is a proof-of-work widget a page embeds; its own origin only
    // ever serves the widget, so the same rule applies.
    'altcha.org'
  ];

  // IP-11: some vendors serve the widget from a path on a host that also serves
  // ordinary pages. `www.google.com` is the case that matters: listing the host
  // in WIDGET_HOSTS would stop protecting every Google property, so the rule is
  // scoped to the path instead. A match here is a widget frame, not a challenge
  // document.
  const PATH_WIDGET_HOSTS: Array<{ host: string; path: string }> = [
    { host: 'www.google.com', path: '/recaptcha/' }
  ];

  // IP-12: only the interstitial's OWN markers may decide "this document is a
  // challenge". `#challenge-form` / `#challenge-stage` and the challenge-platform
  // orchestrate script are rendered by Cloudflare's challenge platform and
  // nothing else; a `.cf-turnstile` element is an ordinary reCAPTCHA/Turnstile
  // widget a normal page embeds, and treating one as a challenge silently
  // disabled protection on every site that uses a captcha.
  const DOC_SELECTORS: string[] = [
    '#challenge-form',
    '#challenge-stage'
  ];
  // The widget markers are still recognised, but reported as `widget-markup` so
  // a caller can tell "a captcha is embedded here" from "this document IS a
  // challenge". They never produce a challenge verdict on their own.
  const WIDGET_MARKUP_SELECTORS: string[] = [
    '[name="cf-turnstile-response"]',
    '[id^="cf-chl-widget-"]',
    '.cf-turnstile'
  ];
  const ORCHESTRATE_SCRIPT_SELECTOR =
    'script[src*="/cdn-cgi/challenge-platform/"][src*="/orchestrate/"]';

  // The challenge platform's own paths are never a page we protect.
  const CHALLENGE_PATH_PREFIX: string = '/cdn-cgi/challenge-platform/';
  function lower (value: unknown): string {
    return typeof value === 'string' ? value.toLowerCase() : '';
  }

  // `https://challenges.cloudflare.com` -> `challenges.cloudflare.com`.
  // Returns '' for anything unparseable (including the opaque `null` origin).
  function hostFromOrigin (origin: string): string {
    const raw = lower(origin);
    if (!raw || raw === 'null') return '';
    try {
      const parsed = new URL(raw.indexOf('://') === -1 ? 'https://' + raw : raw);
      return lower(parsed.hostname);
    } catch (_) {
      return '';
    }
  }

  // Exact host or any subdomain of a listed host.
  function isWidgetHost (host: string): boolean {
    const name = lower(host);
    if (!name) return false;
    for (let i = 0; i < WIDGET_HOSTS.length; i++) {
      const listed = WIDGET_HOSTS[i];
      if (name === listed || name.endsWith('.' + listed)) return true;
    }
    return false;
  }

  // IP-11: the path-scoped widget hosts. The path is a prefix of the frame's
  // pathname, so `/recaptcha/` covers `/recaptcha/api.js` and friends.
  function isPathWidgetFrame (host: string, path: string): boolean {
    const name = lower(host);
    const p = lower(path);
    if (!name || !p) return false;
    for (let i = 0; i < PATH_WIDGET_HOSTS.length; i++) {
      const rule = PATH_WIDGET_HOSTS[i];
      const rulePath = lower(rule.path);
      if (name === rule.host && p.indexOf(rulePath) === 0) return true;
    }
    return false;
  }

  // Whether a document carries the challenge interstitial's markup.
  //
  // IP-12: the return value distinguishes the two verdicts - an interstitial
  // marker (or the orchestrate script) is a challenge, a bare widget marker is
  // only `widget-markup`.
  function hasChallengeMarkup (doc: Document | null | undefined): string {
    if (!doc || typeof doc.querySelector !== 'function') return '';
    for (let i = 0; i < DOC_SELECTORS.length; i++) {
      try {
        if (doc.querySelector(DOC_SELECTORS[i])) return DOC_SELECTORS[i];
      } catch (_) { /* invalid selector in an exotic document: keep looking */ }
    }
    try {
      if (doc.querySelector(ORCHESTRATE_SCRIPT_SELECTOR)) return 'orchestrate-script';
    } catch (_) { /* ignore */ }
    for (let i = 0; i < WIDGET_MARKUP_SELECTORS.length; i++) {
      try {
        if (doc.querySelector(WIDGET_MARKUP_SELECTORS[i])) return 'widget-markup';
      } catch (_) { /* invalid selector in an exotic document: keep looking */ }
    }
    return '';
  }

  /**
   * Pure decision function: everything it needs is passed in, so it can be unit
   * tested without a DOM (scripts/tests).
   *
   * @param {{host?: string, path?: string, ancestors?: string[], markup?: string}} input
   * @returns {{challenge: boolean, reason: string}}
   */
  function classify (input: {
    host?: string;
    path?: string;
    ancestors?: string[];
    markup?: string;
  }): ssAntiBotVerdict {
    const source = input || {};
    const host = lower(source.host);
    if (isWidgetHost(host)) return { challenge: true, reason: 'widget-frame' };

    const ancestors = Array.isArray(source.ancestors) ? source.ancestors : [];
    for (let i = 0; i < ancestors.length; i++) {
      if (isWidgetHost(hostFromOrigin(ancestors[i]))) {
        return { challenge: true, reason: 'widget-ancestor' };
      }
    }

    const path = lower(source.path);
    // IP-11: a path-scoped widget frame is decided before the challenge-path
    // rule, so `/recaptcha/` on a listed host reads as a widget, not as a
    // challenge document.
    if (isPathWidgetFrame(host, path)) return { challenge: true, reason: 'widget-frame' };

    // IP-01: the prefix has to ANCHOR at the start of the pathname. A substring
    // test matched any path that merely contained `/cdn-cgi/` - `/assets/
    // cdn-cgi/app.js`, `/blog/2024/06/cdn-cgi/`, a CDN mirror path - and every
    // such document silently lost all protection. Only a path that IS a
    // challenge-platform path is a challenge.
    if (path.indexOf(CHALLENGE_PATH_PREFIX) === 0) {
      return { challenge: true, reason: 'challenge-path' };
    }

    // B02: page-writable markup is never sufficient evidence on an ordinary
    // origin. Only a verified challenge host may use markup as confirmation.
    if (host === 'challenges.cloudflare.com' && source.markup && source.markup !== 'widget-markup') {
      return { challenge: true, reason: 'challenge-markup' };
    }

    return { challenge: false, reason: 'none' };
  }

  /**
   * Live decision for the current frame. Never throws: this runs inside the
   * bootstrap's failure-sensitive path, and a guard that can throw would turn a
   * challenge document into a "bootstrap failed" diagnostic on every load.
   *
   * @param {Window} win
   * @param {Document} doc
   * @returns {{challenge: boolean, reason: string}}
   */
  function detect (win: Window | null | undefined, doc: Document | null | undefined): ssAntiBotVerdict {
    try {
      const location: Location | null = (win && win.location) || (typeof globalThis.location !== 'undefined' ? globalThis.location : null);
      let host: string = '';
      let path: string = '';
      let ancestors: string[] = [];
      try {
        host = lower(location && location.hostname);
        path = lower(location && location.pathname);
      } catch (_) { /* opaque location: fall through to the widget check below */ }
      try {
        const inherited = location && location.ancestorOrigins;
        for (let i = 0; inherited && i < inherited.length; i++) ancestors.push(String(inherited[i]));
      } catch (_) { /* no ancestorOrigins: no ancestor evidence either way */ }
      return classify({
        host: host,
        path: path,
        ancestors: ancestors,
        markup: hasChallengeMarkup(doc)
      });
    } catch (_) {
      return { challenge: false, reason: 'error' };
    }
  }

  globalThis.ssAntiBot = {
    detect: detect,
    classify: classify,
    isWidgetHost: isWidgetHost,
    isPathWidgetFrame: isPathWidgetFrame,
    hasChallengeMarkup: hasChallengeMarkup,
    hostFromOrigin: hostFromOrigin,
    WIDGET_HOSTS: WIDGET_HOSTS,
    PATH_WIDGET_HOSTS: PATH_WIDGET_HOSTS,
    DOC_SELECTORS: DOC_SELECTORS,
    WIDGET_MARKUP_SELECTORS: WIDGET_MARKUP_SELECTORS
  };
})();
