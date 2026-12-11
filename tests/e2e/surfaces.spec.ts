// GATE-15: per-surface browser coverage.
//
// The determinism specs prove that the canvas looks stable and origin-seeded.
// They do not prove that any OTHER surface was spoofed at all: WebGL, screen,
// timezone and audio could each have been deleted and the suite would still pass,
// because nothing read them. Each assertion below is a property of the protected
// surface itself - a legal value, stability across reloads for one origin, and a
// difference between origins - which is the shape a spoofed value has and a real
// one does not.
//
// Run with: npx playwright test --project=chromium-extension tests/e2e/surfaces.spec.ts
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures.js';
import {
  openOrigin,
  reloadUnprotected,
  setSiteEnabled,
  surfaceSnapshot,
  waitForChange,
  waitForHooks,
} from './helpers.js';

const ORIGINS = [
  'https://surface-a.test',
  'https://surface-b.test',
  'https://surface-c.test',
  'https://surface-d.test',
];

// GAP-20: the panel table core/persona.ts samples, read out of the compiled
// engine (build/core/persona.js) rather than restated here, so the assertion
// below cannot drift from the values the extension can actually report. The
// repository root holds TypeScript; build/ is the tree Chrome loads.
const PERSONA_PANELS = (() => {
  const src = readFileSync(
    new URL('../../build/core/persona.js', import.meta.url),
    'utf8'
  );
  return [
    ...src.matchAll(/\{\s*w:\s*(\d+),\s*h:\s*(\d+),\s*weight:\s*[0-9.]+\s*\}/g),
  ].map((match) => `${Number(match[1])}x${Number(match[2])}`);
})();

/**
 * The surfaceSnapshot readings these specs assert on. The helper returns
 * `Record<string, unknown>`; naming the fields the assertions use keeps them
 * typed - a screen size is a number, a zone a string - without loosening the
 * helper's own signature.
 */
type Snapshot = {
  webglVendor: unknown;
  webglRenderer: unknown;
  screenWidth: number;
  screenHeight: number;
  availLeft: number;
  availTop: number;
  colorDepth: number;
  timeZone: string;
  audioSum: number;
};

/**
 * Every display capability the persona describes, read from the page.
 * @param page - Target page.
 * @returns The screen geometry, pixel ratio and media answers.
 */
async function readDisplay(page: Page) {
  return page.evaluate(() => ({
    width: window.screen.width,
    height: window.screen.height,
    availWidth: window.screen.availWidth,
    availHeight: window.screen.availHeight,
    availTop: window.screen.availTop,
    colorDepth: window.screen.colorDepth,
    dpr: window.devicePixelRatio,
    srgb: window.matchMedia('(color-gamut: srgb)').matches,
    p3: window.matchMedia('(color-gamut: p3)').matches,
    rec2020: window.matchMedia('(color-gamut: rec2020)').matches,
    highRange: window.matchMedia('(dynamic-range: high)').matches,
  }));
}

/**
 * Open an origin, snapshot every surface, reload, snapshot again.
 * @param page - Target page.
 * @param origin - Fake origin to serve.
 * @returns Both snapshots.
 */
async function snapshotTwice(
  page: Page,
  origin: string
): Promise<{ first: Snapshot; second: Snapshot }> {
  await openOrigin(page, origin);
  const first = (await surfaceSnapshot(page)) as Snapshot;
  await page.reload();
  await waitForHooks(page);
  const second = (await surfaceSnapshot(page)) as Snapshot;
  return { first, second };
}

test.describe('protected surfaces', () => {
  test('WebGL vendor and renderer are spoofed, stable and origin-seeded', async ({
    page,
  }) => {
    const { first, second } = await snapshotTwice(page, ORIGINS[0]);
    expect(first.webglVendor, 'no WebGL context was available').not.toBeNull();
    expect(
      first.webglRenderer,
      'no WebGL context was available'
    ).not.toBeNull();

    // Stability: a rotating value would break the "same site, same device"
    // promise and is trivially detectable on its own.
    expect(second.webglVendor).toBe(first.webglVendor);
    expect(second.webglRenderer).toBe(first.webglRenderer);

    // A spoofed pair is one of the persona strings, never a bare driver name.
    expect(String(first.webglVendor)).not.toBe('');
    expect(String(first.webglRenderer).length).toBeGreaterThan(3);
    // Chrome's own unmasked renderer always names the platform API; a spoofed
    // one that kept that token would be a half-patch.
    expect(String(first.webglRenderer)).not.toMatch(/\(0x[0-9A-F]{4}\)/i);

    // Seeding: the GPU persona is `GPU_PERSONAS[hash(seed + ':gpu') % length]`
    // over a FINITE table (5 linux, 5 mac, 10 windows entries), so two origins
    // can legitimately be handed the same pair. The old pairwise assertion here
    // failed on a fresh install roughly one run in four - the table doing its
    // job, not a defect - because the persistent context gets a new random salt
    // each run and the draw is then a coin flip. What must hold is that the
    // value DEPENDS on the origin: across the four origins this spec serves, it
    // is not one constant. Same shape as the time-zone test below.
    const webglIdentities = new Set([
      `${first.webglVendor}|${first.webglRenderer}`,
    ]);
    for (const origin of ORIGINS.slice(1)) {
      const otherPage = await page.context().newPage();
      await openOrigin(otherPage, origin);
      const other = await surfaceSnapshot(otherPage);
      webglIdentities.add(`${other.webglVendor}|${other.webglRenderer}`);
      await otherPage.close();
    }
    expect(
      webglIdentities.size,
      'every origin was handed the same WebGL identity: ' +
        Array.from(webglIdentities).join(' / ')
    ).toBeGreaterThan(1);
  });

  test('the screen geometry the page reads is coherent', async ({ page }) => {
    const { first, second } = await snapshotTwice(page, ORIGINS[0]);
    expect(first.screenWidth).toBeGreaterThan(0);
    expect(first.screenHeight).toBeGreaterThan(0);
    // Same origin, same panel: a resolution that changes on reload would make
    // every responsive layout the page renders inconsistent with its own reads.
    expect(second.screenWidth).toBe(first.screenWidth);
    expect(second.screenHeight).toBe(first.screenHeight);
    expect(second.availLeft).toBe(first.availLeft);

    // availLeft/availTop are the offsets of the usable area (taskbar, dock). A
    // spoofed screen must keep them inside the screen it reports, or a page can
    // conclude the values were fabricated by comparing the two.
    for (const snap of [first, second]) {
      expect(
        Math.abs(Number(snap.availLeft) || 0),
        'availLeft lies outside the reported screen width'
      ).toBeLessThanOrEqual(snap.screenWidth);
      expect(
        Math.abs(Number(snap.availTop) || 0),
        'availTop lies outside the reported screen height'
      ).toBeLessThanOrEqual(snap.screenHeight);
      expect([16, 24, 30, 32]).toContain(snap.colorDepth);
    }
  });

  test('Intl reports a legal IANA time zone, stable per origin', async ({
    page,
  }) => {
    const { first, second } = await snapshotTwice(page, ORIGINS[0]);
    expect(typeof first.timeZone).toBe('string');
    // An IANA zone name, not "UTC" for everybody and not an empty string: a
    // spoofed zone that no browser would report is its own oracle.
    expect(first.timeZone).toMatch(/^[A-Za-z]+\/[A-Za-z_+-]+$/);
    expect(second.timeZone).toBe(first.timeZone);

    const zones = [first.timeZone];
    for (const origin of ORIGINS.slice(1)) {
      const scratch = await page.context().newPage();
      await openOrigin(scratch, origin);
      const snap = (await surfaceSnapshot(scratch)) as Snapshot;
      zones.push(snap.timeZone);
      await scratch.close();
    }
    // ORACLE-22: the zone is pinned to the host zone's own COUNTRY, so two
    // origins on a machine whose country has ONE zone (Vietnam, most of the
    // world) legitimately answer the same name - the old "every origin must
    // differ" premise was the IP-implausible behaviour this pins against. What
    // must hold for every origin is legality and stability; diversity is only
    // required where the host country offers more than one candidate, which the
    // unit suite covers with a multi-zone host.
    //
    // Legality is checked against the engine's own list: a name missing from
    // `Intl.supportedValuesOf('timeZone')` is a one-line oracle, and the tzdb
    // keeps backward aliases (`Asia/Ho_Chi_Minh`) that the engine never reports.
    const supported = await page.evaluate(() =>
      typeof Intl.supportedValuesOf === 'function'
        ? Intl.supportedValuesOf('timeZone')
        : null
    );
    // IP-61: the `if (supported)` guard used to SKIP the legality assertion on
    // a host without `Intl.supportedValuesOf`, so the only check that the
    // reported zone is a real one silently vanished. The API ships in every
    // Chromium the extension supports; if it is absent the test must say so
    // instead of passing without having compared anything.
    expect(
      supported,
      'Intl.supportedValuesOf is required: without it the spoofed zone is never ' +
        'checked against the IANA list'
    ).not.toBeNull();
    zones.forEach((zone) => expect(zone).toMatch(/^[A-Za-z]+\/[A-Za-z_+-]+$/));
    zones.forEach((zone) =>
      expect(
        supported,
        `zone not in Intl.supportedValuesOf: ${zone}`
      ).toContain(zone)
    );
  });

  test('audio samples are noised deterministically', async ({ page }) => {
    const { first, second } = await snapshotTwice(page, ORIGINS[0]);
    expect(first.audioSum, 'no audio context was available').not.toBeNull();
    // Deterministic means the same buffer twice, not "close enough".
    expect(second.audioSum).toBe(first.audioSum);
    // A sum of a sine over 128 samples is distinctly non-zero; an all-zero
    // result would mean getChannelData returned a blank buffer.
    expect(Math.abs(first.audioSum)).toBeGreaterThan(0);
  });

  test('the display capabilities describe the spoofed persona, not the host', async ({
    page,
    context,
  }) => {
    const origin = ORIGINS[0];
    // Baseline first: pause the origin and take the same readings, because those
    // are the values a deleted screen hook leaves behind. GAP-20: the previous
    // version of this test asserted `p3 === devicePixelRatio > 1`, an identity
    // that holds on an UNPATCHED browser too (real ratio 1, real p3 false), so
    // deleting the whole display surface kept the suite green.
    await openOrigin(page, origin);
    await setSiteEnabled(context, origin, false);
    await reloadUnprotected(page);
    const real = await readDisplay(page);
    await setSiteEnabled(context, origin, true);
    await page.reload();
    await waitForHooks(page);
    // Bounded poll, not a single sample: the frame can read the display before the
    // enabled state is observable to it, and `__ssHooksReady` only proves the MAIN
    // hooks ran - not that the config they read was the enabled one.
    const spoofed = await waitForChange(
      page,
      () => readDisplay(page),
      real,
      5000,
      (snap) => `${snap.width}x${snap.height}|${snap.dpr}`
    );

    expect(
      PERSONA_PANELS.length,
      'the persona panel table could not be read from core/persona.js'
    ).toBeGreaterThan(1);

    // Each origin draws its own persona, so every reading below is checked on its
    // own rather than on the first one only: a spoof that lands coherently for one
    // origin and incoherently for another is exactly the failure mode a
    // single-sample assertion misses.
    const draws = [{ origin, snap: spoofed }];
    for (const other of ORIGINS.slice(1, 3)) {
      const scratch = await page.context().newPage();
      await openOrigin(scratch, other);
      draws.push({ origin: other, snap: await readDisplay(scratch) });
      await scratch.close();
    }

    draws.forEach(({ origin: at, snap }) => {
      // 1. The geometry is a panel the persona table can produce. Any other size
      //    is a value no persona can describe - the cheapest possible tell.
      expect(
        PERSONA_PANELS,
        `${at}: screen ${snap.width}x${snap.height} is not a persona panel`
      ).toContain(`${snap.width}x${snap.height}`);

      // 2. The pixel ratio follows the persona's rule exactly: the REAL ratio
      //    scaled by how far the panel moved, snapped to the quarter steps a real
      //    display-scale setting produces, clamped to [1, 3]. 1.81 is a ratio no
      //    OS offers, so the quarter-step check is a tell in its own right - and
      //    the rule is recomputed from the host values the baseline measured, so a
      //    ratio that does not belong to this panel fails here.
      const expectedDpr = Math.min(
        3,
        Math.max(
          1,
          Math.round(real.dpr * (snap.width / (real.width || snap.width)) * 4) /
            4
        )
      );
      expect(
        snap.dpr,
        `${at}: pixel ratio ${snap.dpr} does not match panel ${snap.width} (expected ${expectedDpr})`
      ).toBe(expectedDpr);
      expect(
        Number.isInteger(Number(snap.dpr) * 4),
        `${at}: ${snap.dpr} is not a quarter step`
      ).toBe(true);
      expect(snap.dpr).toBeGreaterThanOrEqual(1);
      expect(snap.dpr).toBeLessThanOrEqual(3);

      // 3. Coherence: the reported work area has to fit inside the reported
      //    screen, and the colour depth has to be one a real panel reports.
      expect(
        snap.availWidth,
        `${at}: availWidth ${snap.availWidth} does not match width ${snap.width}`
      ).toBe(snap.width);
      expect(snap.availHeight).toBeLessThanOrEqual(snap.height);
      expect(Math.abs(Number(snap.availTop))).toBeLessThanOrEqual(snap.height);
      expect([24, 30, 32]).toContain(snap.colorDepth);

      // 4. The CSS families answer from the SPOOFED ratio, not from the hardware:
      //    srgb is true on every display made this decade, rec2020 on none, and
      //    only p3 and dynamic-range track the panel.
      expect(snap.srgb, `${at}: color-gamut: srgb is not true`).toBe(true);
      expect(snap.rec2020, `${at}: color-gamut: rec2020 is not false`).toBe(
        false
      );
      expect(
        snap.p3,
        `${at}: color-gamut: p3 disagrees with the spoofed ratio`
      ).toBe(snap.dpr > 1);
      expect(
        snap.highRange,
        `${at}: dynamic-range: high disagrees with the spoofed ratio`
      ).toBe(snap.dpr > 1);
    });

    // 5. And the spoof is really applied: a deleted hook leaves EVERY field at the
    //    host's value. The comparison is therefore the whole display signature, not
    //    just the panel and the ratio. One origin can draw the host's own panel by
    //    chance - 1920x1080 carries 30% of the persona weight and the emulated
    //    window is 1920x1080, which measured at about one origin in two - and a
    //    panel-only comparison failed the suite on those draws even though the hook
    //    had run. Measured on this host, the colour depth and the capability
    //    answers cut the coincidence to about one origin in ten, so three
    //    independent draws are enough evidence while a deleted surface still
    //    matches the host in every field on every draw.
    const signature = (snap) =>
      [
        snap.width,
        snap.height,
        snap.dpr,
        snap.colorDepth,
        snap.availHeight,
        snap.availTop,
        snap.srgb,
        snap.p3,
        snap.rec2020,
        snap.highRange,
      ].join('|');
    expect(
      draws.map(({ snap }) => signature(snap)),
      `all three protected origins reported the host display (${signature(real)}): ` +
        'the screen surface is not being spoofed'
    ).not.toEqual(draws.map(() => signature(real)));
  });
});
