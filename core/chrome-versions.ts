// Shared table of REAL Chrome desktop stable versions.
//
// Why this file exists: hooks_useragent.js and page_world_injector.js used to
// synthesise a Chrome version from the seed as
//
//     build = 6000 + (hash % 500);  patch = (hash >>> 8) % 200;
//
// which produced strings like `Chrome/126.0.6234.187` - a build number that
// has never shipped. Cloudflare (and every other bot-management vendor) keeps a
// database of real Chrome releases and binds `cf_clearance` to the exact
// User-Agent that earned it, so a fabricated build number both fails the UA
// plausibility check and invalidates the clearance cookie on the next
// navigation. That is the direct cause of the "verify you are human" loop after
// a rotation.
//
// The fix is to stop inventing versions and pick from a list of versions that
// actually shipped. Every entry is a full 4-part stable release: a page that
// cross-checks navigator.userAgent against navigator.userAgentData.fullVersionList
// now sees one real version in both places.
//
// MAIN world note: page_world_injector.js cannot load this file (manifest.json
// injects it alone into the MAIN world), so the identical table is inlined
// there. The two copies MUST stay in sync - page_world_injector.js carries a
// pointer back to this comment.
(function () {
  'use strict';

  // Ascending order, stable desktop releases only. Keep the array sorted by
  // major: pickChromeVersion() filters it by the host major and answers `null`
  // when the host is newer than every entry, so the caller keeps the browser's
  // own version rather than a release that never shipped.
  const CHROME_STABLE_VERSIONS: string[] = [
    '144.0.7559.135',
    '145.0.7632.162',
    '146.0.7680.180',
    '147.0.7727.139',
    '148.0.7778.218',
    '149.0.7827.201',
    '150.0.7871.189',
    '151.0.7922.176',
    '152.0.7977.85',
    '153.0.8010.55',
    '154.0.8037.100',
    '155.0.8059.86',
    '156.0.8078.82',
    '157.0.8103.81',
    '158.0.8127.109',
    '159.0.8154.59'
  ];

  // CORE-12: how many of the NEWEST entries are eligible when the browser's own
  // Chrome major is unknown (a UA-reduced build, or a string with no Chrome
  // token). A fixed slice keeps the claim recent without depending on the live
  // browser.
  const CHROME_VERSION_WINDOW: number = 8;

  // SHAPE-11: ONE policy, used by both worlds.
  //
  // The two copies of this decision used to disagree. core/ picked from the
  // fixed window and then SPLICED the host major onto the picked release
  // (`141.0.6998.89` - build 6998 belongs to 134), while the inlined MAIN copy
  // filtered the table by the live major and fell back to the newest entry, so
  // on a newer browser it advertised `156.0.7390.55` (build 7390 belongs to
  // 141). Both comments claimed the worlds always agreed; for one seed they did
  // not, and neither string was a release that shipped. A browser-management
  // database that binds a clearance cookie to the real UA is exactly what
  // CORE-12 exists to satisfy, so a fabricated build is the worst possible
  // answer.
  //
  // The rule, now shared:
  //   * prefer an ACTUAL table release whose major is not older than the host;
  //   * when the host is newer than the whole table, answer `null` - the caller
  //     keeps the host's real version rather than inventing a build number;
  //   * never splice one release's major onto another release's build.
  //
  // The tradeoff is deliberate: stability is guaranteed per browser release,
  // not across a browser update. A downgrade claim (a Chrome/141 client
  // reporting Chrome/126) is a louder tell than a version that moves with the
  // host, and the host-version fallback keeps the two worlds coherent either way.
  //
  // `hash` must be the SAME value in both worlds (both derive it from the same
  // seed with the same FNV-1a fold), and `realMajor` is the same browser major
  // in both, so the two worlds can never advertise two different versions.
  //
  // @param {number} hash - Fold of (seed + ':uabuild').
  // @param {number|null} realMajor - Chrome major the host reports, or null.
  // @returns {{major: string, minor: string, build: string, patch: string, full: string}|null}
  //   A real release, or null when the caller must use the host's own version.
  function pickChromeVersion (hash: number, realMajor?: number | null): {
    major: string; minor: string; build: string; patch: string; full: string
  } | null {
    const hostMajor: number | null = (typeof realMajor === 'number' && isFinite(realMajor)) ? realMajor : null;
    let candidates: string[];
    if (hostMajor === null) {
      const start = Math.max(0, CHROME_STABLE_VERSIONS.length - CHROME_VERSION_WINDOW);
      candidates = CHROME_STABLE_VERSIONS.slice(start);
    } else {
      candidates = CHROME_STABLE_VERSIONS.filter(function (v) {
        return Number(v.split('.')[0]) >= hostMajor;
      });
      if (candidates.length === 0) return null;
    }
    const idx = Math.abs(Number(hash) || 0) % candidates.length;
    const full = candidates[idx];
    const parts = full.split('.');
    return { major: parts[0], minor: parts[1], build: parts[2], patch: parts[3], full: full };
  }

  globalThis.ssChromeStableVersions = CHROME_STABLE_VERSIONS;
  globalThis.ssPickChromeVersion = pickChromeVersion;
})();
