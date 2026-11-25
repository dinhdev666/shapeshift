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
    'recaptcha.net',
    'arkoselabs.com',
    'funcaptcha.com',
    'perimeterx.net',
    'px-cdn.net',
    'datadome.co',
    'kasada.io',
    'geetest.com',
    'challenges.hcaptcha.com'
  ];

  // A managed challenge is rendered by Cloudflare's challenge platform. These are
  // the markers the interstitial itself carries, in the order they appear.
  // NOTE: a normal Cloudflare-protected page also carries a
  // `/cdn-cgi/challenge-platform/` snippet for JavaScript Detections. That path is
  // `/scripts/jsd/`, never `/orchestrate/`, which is why the script rule requires
  // BOTH - otherwise every Cloudflare site would lose protection.
  const DOC_SELECTORS: string[] = [
    '#challenge-form',
    '#challenge-stage',
    '[name="cf-turnstile-response"]',
    '[id^="cf-chl-widget-"]',
    '.cf-turnstile'
  ];
  const ORCHESTRATE_SCRIPT_SELECTOR =
    'script[src*="/cdn-cgi/challenge-platform/"][src*="/orchestrate/"]';

  // The challenge platform's own paths are never a page we protect.
  const CHALLENGE_PATH_PREFIX: string = '/cdn-cgi/';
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
    } catch (e) {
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

  // Whether a document carries the challenge interstitial's markup.
  function hasChallengeMarkup (doc: Document | null | undefined): string {
    if (!doc || typeof doc.querySelector !== 'function') return '';
    for (let i = 0; i < DOC_SELECTORS.length; i++) {
      try {
        if (doc.querySelector(DOC_SELECTORS[i])) return DOC_SELECTORS[i];
      } catch (e) { /* invalid selector in an exotic document: keep looking */ }
    }
    try {
      if (doc.querySelector(ORCHESTRATE_SCRIPT_SELECTOR)) return 'orchestrate-script';
    } catch (e) { /* ignore */ }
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
    if (path.indexOf(CHALLENGE_PATH_PREFIX) !== -1) {
      return { challenge: true, reason: 'challenge-path' };
    }

    if (source.markup) return { challenge: true, reason: 'challenge-markup' };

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
      } catch (e) { /* opaque location: fall through to the widget check below */ }
      try {
        const inherited = location && location.ancestorOrigins;
        for (let i = 0; inherited && i < inherited.length; i++) ancestors.push(String(inherited[i]));
      } catch (e) { /* no ancestorOrigins: no ancestor evidence either way */ }
      return classify({
        host: host,
        path: path,
        ancestors: ancestors,
        markup: hasChallengeMarkup(doc)
      });
    } catch (e) {
      return { challenge: false, reason: 'error' };
    }
  }

  globalThis.ssAntiBot = {
    detect: detect,
    classify: classify,
    isWidgetHost: isWidgetHost,
    hasChallengeMarkup: hasChallengeMarkup,
    hostFromOrigin: hostFromOrigin,
    WIDGET_HOSTS: WIDGET_HOSTS,
    DOC_SELECTORS: DOC_SELECTORS
  };
})();