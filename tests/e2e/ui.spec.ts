// GATE-15: the two UI write paths, driven through the real controls.
//
// Nothing in the browser suite ever clicked a control. The popup toggle, the
// options Save button and the storage round trip between them were covered only
// by source assertions in scripts/test.ts, which pass for a button that does
// nothing. These two specs click the shipped control, read the storage contract
// back from the service worker, and then confirm the effect on a live page.
//
// Run with: npx playwright test --project=chromium-extension tests/e2e/ui.spec.ts
import { test, expect } from './fixtures.js';
import {
  canvasFingerprint,
  canvasFingerprintChanged,
  openOrigin,
  optionsUrl,
  popupShellMetrics,
  popupUrl,
  readConfig,
  reloadUnprotected,
  serviceWorker,
  setSiteEnabled,
  stubActiveTab,
  waitForHooks,
} from './helpers.js';

test.describe('control-room write paths', () => {
  test('the popup switch pauses the current origin', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'https://popup-toggle.test';
    await openOrigin(page, origin);

    const popup = await context.newPage();
    await stubActiveTab(popup, (target) => target + '/index.html', origin);
    await popup.goto(popupUrl(extensionId));

    // The header shows the host the popup believes it is acting on; if the stub
    // did not take effect this fails here instead of writing to a bogus origin.
    await expect(popup.locator('#currentSite')).toHaveText('popup-toggle.test');
    await expect(popup.locator('#siteToggle')).toBeChecked();

    // The checkbox itself is visually hidden - the visible control is the
    // track painted by its label, which is exactly what a user clicks. Driving
    // the input directly (or force-clicking an invisible element) would claim to
    // test a control the user never sees.
    await popup.locator('#siteToggle + .switch-track').click();
    await expect(popup.locator('#siteToggle')).not.toBeChecked();

    // The storage contract, read from the extension's own context.
    const worker = await serviceWorker(context);
    await expect
      .poll(
        () =>
          worker.evaluate(async (target) => {
            const stored = await chrome.storage.local.get('ss_site_settings');
            const entry = (stored.ss_site_settings || {})[target];
            return entry ? entry.enabled : null;
          }, origin),
        { timeout: 10000 }
      )
      .toBe(false);

    // And the effect the user asked for: the page now reads the real device.
    //
    // The surface compared here is the canvas, not the User-Agent. SHAPE-11 made
    // the version pick honest: a browser NEWER than the shipped release table
    // keeps its own real version instead of being handed a fabricated build
    // number, so on a host like this one - and on any current Chrome once the
    // table ages - a same-OS persona legitimately rebuilds the very string the
    // browser already reports. The canvas is unconditionally perturbed, so it
    // still proves that resuming protection re-installed the hooks.
    await reloadUnprotected(page);
    const real = await canvasFingerprint(page);
    await setSiteEnabled(context, origin, true);
    await page.reload();
    await waitForHooks(page);
    // Bounded poll, not a single sample: the frame can read the canvas before the
    // enabled state is observable to it, and `__ssHooksReady` only proves the MAIN
    // hooks ran - not that the config they read was the enabled one.
    const spoofed = await canvasFingerprintChanged(page, real);
    expect(
      spoofed,
      'resuming protection did not restore the spoofed surface'
    ).not.toBe(real);
    await popup.close();
  });

  test('the options page saves a surface toggle that survives a reload', async ({
    page,
    context,
    extensionId,
  }) => {
    await page.goto(optionsUrl(extensionId));
    // The panels are tabs: only the active one is visible, so the surface switch
    // is in the DOM but not clickable until its panel is open.
    await page.click('[data-panel="surfaces"]');
    await page.waitForSelector('#panel-surfaces.active', { state: 'visible' });
    const canvasSwitch = page.locator('[data-key="enableCanvasProtection"]');
    await expect(
      canvasSwitch,
      'the Options page no longer renders a control for enableCanvasProtection'
    ).toHaveCount(1);

    // Turn canvas protection OFF through the real control, then save. As in the
    // popup, the checkbox is visually hidden and its label paints the switch, so
    // the click lands on the track a user actually sees.
    const canvasTrack = page.locator(
      '.switch:has([data-key="enableCanvasProtection"]) .switch-track'
    );
    await canvasTrack.click();
    await expect(canvasSwitch).not.toBeChecked();
    const saveButton = page.locator('#saveBtn');
    await expect(saveButton, 'the Save button is gone').toHaveCount(1);
    await saveButton.click();

    await expect
      .poll(async () => (await readConfig(context)).enableCanvasProtection, {
        timeout: 10000,
      })
      .toBe(false);

    // Persistence: a reload of the settings page must render the saved value,
    // which is what proves the write survived rather than living in the DOM.
    await page.reload();
    await page.click('[data-panel="surfaces"]');
    await page.waitForSelector('#panel-surfaces.active', { state: 'visible' });
    await expect(
      page.locator('[data-key="enableCanvasProtection"]')
    ).not.toBeChecked();

    // Restore the default so a later spec in the same context is unaffected.
    // The reload above landed back on the first panel, so re-open Surfaces.
    await page.click('[data-panel="surfaces"]');
    await page.waitForSelector('#panel-surfaces.active', { state: 'visible' });
    await page
      .locator('.switch:has([data-key="enableCanvasProtection"]) .switch-track')
      .click();
    await expect(
      page.locator('[data-key="enableCanvasProtection"]')
    ).toBeChecked();
    await page.locator('#saveBtn').click();
  });

  // GAP-33: a page with no protectable origin must say so instead of reporting a
  // protection state it cannot have. originOf() used to answer
  // "chrome://extensions" for a chrome page, so the `if (!origin)` guard in the
  // toggle never fired and the switch wrote a delta the worker dropped while
  // still answering success.
  test('the popup refuses an unprotectable page instead of reporting it as protected', async ({
    context,
    extensionId,
  }) => {
    const popup = await context.newPage();
    await stubActiveTab(popup, (target) => target, 'chrome://extensions/');
    await popup.goto(popupUrl(extensionId));

    // POPUP-03: an unprotectable page has no fingerprint to shape, so the status
    // block (ring, pill, headline and the explanation) is not rendered at all -
    // the card keeps the origin row and "Not a website" is the whole statement.
    await expect(
      popup.locator('#heroTop'),
      'a chrome:// page still renders the status block it cannot back up'
    ).toBeHidden();
    await expect(popup.locator('#heroCard')).toBeVisible();
    await expect(popup.locator('#currentSite')).toHaveText('Not a website');
    await expect(popup.locator('#siteToggle')).toBeDisabled();
    await expect(popup.locator('#rotateOriginBtn')).toBeDisabled();

    // GAP-65: the switch is the popup's only state indicator, so it must not be
    // painted in the "on" gradient next to a hero that says the page cannot be
    // protected - and the surface card must not claim a full 13 / 13 either.
    await expect(
      popup.locator('#siteToggle'),
      'the switch still reads as ON for a page that receives no protection'
    ).not.toBeChecked();
    await expect(
      popup.locator('#moduleCounter'),
      'the surface card claims full coverage on an unprotectable page'
    ).toHaveText('0 / 18');
    await expect(popup.locator('.module-state').first()).toHaveText('—');

    // A disabled switch cannot be clicked through its own track; drive the input
    // the way an attacker-with-devtools would and confirm nothing is written.
    await popup.evaluate(() => {
      const toggle = document.getElementById('siteToggle') as HTMLInputElement;
      toggle.disabled = false;
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change'));
    });
    await popup.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => resolve(undefined))
          )
        )
    );
    const stored = await popup.evaluate(async () => {
      const data = await chrome.storage.local.get('ss_site_settings');
      return data.ss_site_settings || {};
    });
    expect(
      stored,
      'an unprotectable origin was written into the site settings'
    ).toEqual({});
    await popup.close();
  });

  // POPUP-07: a paused origin installs no hook either, but the popup used to
  // paint the same green "live" chips it paints for a protected one - the only
  // cue was the switch. The surface card names the pause now, drops the live dot
  // from every chip, and the shipped switch repaints it without a reopen.
  test('a paused origin is named and stops claiming live surface coverage', async ({
    context,
    extensionId,
  }) => {
    const origin = 'https://popup-paused-ui.test';
    await setSiteEnabled(context, origin, true);

    const popup = await context.newPage();
    await stubActiveTab(popup, (target) => target + '/index.html', origin);
    await popup.goto(popupUrl(extensionId));

    const badge = popup.locator('#pausedBadge');
    const panel = popup.locator('#surfacesPanel');
    const liveChip = popup.locator('.module:not(.off) .module-state').first();
    await expect(badge).toBeHidden();
    await expect(panel).not.toHaveClass(/paused/);
    await expect
      .poll(() =>
        liveChip.evaluate((el) => getComputedStyle(el, '::before').boxShadow)
      )
      .not.toBe('none');

    // Pause through the shipped control, the way the user does.
    await popup.locator('#siteToggle + .switch-track').click();
    await expect(popup.locator('#siteToggle')).not.toBeChecked();
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText('Paused');
    await expect(panel).toHaveClass(/paused/);
    // The chip keeps the shipped setting in words; the green dot is gone, so
    // colour can no longer say "this surface is shaping this origin".
    await expect(liveChip).toHaveText('On');
    await expect
      .poll(() =>
        liveChip.evaluate((el) => getComputedStyle(el, '::before').boxShadow)
      )
      .toBe('none');
    await expect(popup.locator('#moduleCounter')).toHaveAttribute(
      'title',
      /paused for this site/
    );

    await setSiteEnabled(context, origin, true);
    await popup.close();
  });

  // The default popup is documented as not scrolling, and it measured 599-606px
  // of content inside a 600px cap: one line of difference in the host's font
  // metrics was enough to show a scrollbar and clip the footer, on a page that
  // has neither optional strip. The state test below covers both optional
  // strips; this pins the plain default one.
  test('the default popup fits the 380x600 contract without scrolling', async ({
    context,
    extensionId,
  }) => {
    const worker = await serviceWorker(context);
    await worker.evaluate(async () => {
      await chrome.storage.local.set({
        ssConfig: { autoRotateFingerprint: false },
        ss_rotation_info: undefined,
      });
      await chrome.storage.session.set({ ss_diagnostics: {} });
    });

    const popup = await context.newPage();
    await popup.setViewportSize({ width: 380, height: 600 });
    await stubActiveTab(
      popup,
      (target) => target + '/index.html',
      'https://popup-default-fit.test'
    );
    await popup.goto(popupUrl(extensionId));
    await expect(popup.locator('#currentSite')).toHaveText(
      'popup-default-fit.test'
    );

    const shell = await popupShellMetrics(popup);
    expect(
      shell.doc,
      'the popup document grows past the 600px cap'
    ).toBeLessThanOrEqual(600);
    expect(
      shell.scroll,
      'the default popup scrolls without either optional strip'
    ).toBeLessThanOrEqual(shell.client);

    // The Surfaces card is the tail of the default state now that the footer row
    // and the stat strip (POPUP-06) are gone: it has to be inside the window, not
    // merely reachable by a gesture, and its last chip with it.
    const tail = (await popup.locator('.matrix-panel').boundingBox())!;
    expect(
      tail.y + tail.height,
      'the last card sits below the 600px popup window'
    ).toBeLessThanOrEqual(600);
    const lastChip = (await popup.locator('.module').last().boundingBox())!;
    expect(
      lastChip.y + lastChip.height,
      'the last surface chip sits below the 600px popup window'
    ).toBeLessThanOrEqual(600);
    await popup.close();
  });

  // GAP-35: the popup is documented as 380x600 with no scrolling. The first fix
  // made .shell the scroll container so a clipped tail became a scrollbar - and
  // the two states users hit most still scrolled: a chrome:// tab with auto
  // rotation on measured 627px and with hook diagnostics as well 712px. The
  // density in popup.css now fits every shipped state, so this asserts the
  // strongest form: with both optional strips visible, on the tallest hero copy
  // (the unprotectable page), nothing overflows and the tail is inside the
  // window without a gesture.
  test('the popup fits the 380x600 contract in every shipped state', async ({
    context,
    extensionId,
  }) => {
    const worker = await serviceWorker(context);
    // Both optional strips visible at once: a scheduled rotation and a page with
    // failed installers.
    await worker.evaluate(async () => {
      const stored = await chrome.storage.local.get('ssConfig');
      await chrome.storage.local.set({
        ssConfig: Object.assign({}, stored.ssConfig || {}, {
          autoRotateFingerprint: true,
          rotationIntervalHours: 24,
        }),
        ss_rotation_info: {
          lastRotation: new Date(Date.now() - 3600 * 1000).toISOString(),
          rotationCount: 3,
        },
      });
      await chrome.storage.session.set({
        ss_diagnostics: {
          failedInstallers: 2,
          totalInstallers: 5,
          lastFailureAt: new Date().toISOString(),
          lastFailureOrigin: 'https://popup-layout.test',
        },
      });
    });

    const fixtures = [
      {
        name: 'a protectable origin',
        target: 'https://popup-layout.test',
        urlFor: (target: string) => target + '/index.html',
        host: 'popup-layout.test',
      },
      {
        name: 'an unprotectable page',
        target: 'chrome://extensions/',
        urlFor: (target: string) => target,
        host: 'Not a website',
      },
    ];

    for (const fixture of fixtures) {
      const popup = await context.newPage();
      await popup.setViewportSize({ width: 380, height: 600 });
      await stubActiveTab(popup, fixture.urlFor, fixture.target);
      await popup.goto(popupUrl(extensionId));

      await expect(popup.locator('#rotationSection')).toBeVisible();
      await expect(popup.locator('#failedHooksSection')).toBeVisible();
      await expect(popup.locator('#currentSite')).toHaveText(fixture.host);

      // POPUP-03/05: the status block could not be backed up on an unprotectable
      // page and only repeated the surface card on a real one, so the hero is the
      // origin row in both shipped states.
      await expect(
        popup.locator('#heroTop'),
        `the hero still paints a status block it cannot back up (${fixture.name})`
      ).toBeHidden();

      const shell = await popupShellMetrics(popup);
      expect(
        shell.doc,
        `the popup document grows past the 600px Chrome clips it at (${fixture.name})`
      ).toBeLessThanOrEqual(600);
      expect(
        shell.scroll,
        `the popup scrolls with both optional strips visible (${fixture.name})`
      ).toBeLessThanOrEqual(shell.client);

      // The shell is a flex column, so its items shrink by default: the cards
      // were squashed instead of the popup scrolling, and the hero - which
      // clips - cut its own copy against the top and bottom edges. A child that
      // hides more than it shows is that bug coming back.
      const squashed = await popup.evaluate(() =>
        [...document.querySelectorAll('.shell > *')]
          .filter((node) => node.scrollHeight > node.clientHeight + 1)
          .map(
            (node) =>
              `${node.className || node.tagName} ${node.clientHeight}/${node.scrollHeight}`
          )
      );
      expect(
        squashed,
        `a card was shrunk by the flex layout and clipped its own content (${fixture.name})`
      ).toEqual([]);

      // The retry control lives at the tail of the popup: it has to be inside
      // the window, not merely reachable by a gesture.
      const retry = popup.locator('#retryHooksBtn');
      const box = await retry.boundingBox();
      expect(box, 'the retry button has no box').not.toBeNull();
      expect(
        box!.y + box!.height,
        `the retry button sits below the 600px popup window (${fixture.name})`
      ).toBeLessThanOrEqual(600);
      await expect(retry).toBeVisible();
      await popup.close();
    }
  });
});

// Round 4: the popup and the Settings page could state a protection status they
// had not verified. Each spec below drives the shipped control and asserts the
// state the user actually reads.
test.describe('round 4 — honest state in the two write surfaces', () => {
  // GAP-81: storageGet() resolves the same empty object for a failed read as for
  // a fresh store, so the popup used to render the schema defaults - "Protection
  // active", 100, "13 of 13" - over a store it never saw.
  test('the popup reports an unreadable store instead of claiming protection', async ({
    context,
    extensionId,
  }) => {
    const popup = await context.newPage();
    const readFailUrl = 'https://popup-readfail.test/index.html';
    await stubActiveTab(popup, () => readFailUrl);
    // A locked profile or an I/O error: the callback path never runs and
    // storageGet() records the thrown message in lastStorageError.
    await popup.addInitScript(() => {
      chrome.storage.local.get = () => {
        throw new Error('storage read failed');
      };
    });
    await popup.goto(popupUrl(extensionId));

    await expect(popup.locator('#heroStatus')).toHaveText('Status unavailable');
    await expect(popup.locator('#heroHeadline')).toHaveText(
      'Could not read your settings'
    );
    await expect(popup.locator('#heroScore')).toHaveText('—');
    await expect(popup.locator('#heroScore')).toHaveAttribute(
      'aria-label',
      'Surface status unavailable'
    );
    await expect(popup.locator('#moduleCounter')).toHaveText('— / 18');
    await expect(popup.locator('#siteToggle')).toBeDisabled();
    await expect(popup.locator('#siteToggle')).not.toBeChecked();
    await expect(popup.locator('#toast')).toContainText(
      'Could not read your settings: storage read failed'
    );
    await popup.close();
  });

  // GAP-66: the KDF slider's lattice did not contain its own default and the
  // WebRTC policy default was not in the page's flat view, so a fresh profile
  // opened "Unsaved changes (2)" and a Save wrote kdfIterations: 1001.
  test('a fresh Settings page reports no pending change and keeps the KDF default', async ({
    page,
    context,
    extensionId,
  }) => {
    const worker = await serviceWorker(context);
    await worker.evaluate(async () => {
      await chrome.storage.local.remove(['ssConfig', 'ssConfigResetAt']);
    });

    await page.goto(optionsUrl(extensionId));
    await expect(
      page.locator('#sideStatus'),
      'a page nobody touched opens dirty'
    ).toHaveText('All changes saved', { timeout: 10000 });
    await expect(page.locator('[data-key="kdfIterations"]')).toHaveValue(
      '1000'
    );
    await expect(page.locator('[data-key="webrtcMode"]')).toHaveValue(
      'block-host-srflx'
    );

    await page.locator('#saveBtn').click();
    await expect
      .poll(async () => (await readConfig(context)).kdfIterations, {
        timeout: 10000,
      })
      .toBe(1000);
    await expect(page.locator('#sideStatus')).toHaveText('All changes saved');
  });

  // GAP-67: the mask-font-list key has to fold into fonts.maskFontList, or every
  // save reports it as dropped and the switch flips back on after a reload.
  test('the mask-font-list switch persists and a save reports no dropped key', async ({
    page,
    context,
    extensionId,
  }) => {
    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="surfaces"]');
    await page.waitForSelector('#panel-surfaces.active', { state: 'visible' });
    const mask = page.locator('[data-key="maskFontList"]');
    await expect(mask).toHaveCount(1);
    await expect(mask).toBeChecked();

    await page
      .locator('.switch:has([data-key="maskFontList"]) .switch-track')
      .click();
    await expect(mask).not.toBeChecked();
    await page.locator('#saveBtn').click();

    await expect(page.locator('#toast')).toContainText('Settings saved');
    await expect(
      page.locator('#toast'),
      'the save still reports a dropped maskFontList'
    ).not.toContainText('Dropped invalid keys');
    await expect
      .poll(
        async () => {
          const config = await readConfig(context);
          const fonts = config.fonts as { maskFontList?: unknown } | undefined;
          return fonts ? fonts.maskFontList : null;
        },
        { timeout: 10000 }
      )
      .toBe(false);

    await page.reload();
    await page.click('[data-panel="surfaces"]');
    await page.waitForSelector('#panel-surfaces.active', { state: 'visible' });
    await expect(
      page.locator('[data-key="maskFontList"]'),
      'the switch flipped back on after a reload'
    ).not.toBeChecked();

    // Restore the shipped default for later specs.
    await page
      .locator('.switch:has([data-key="maskFontList"]) .switch-track')
      .click();
    await page.locator('#saveBtn').click();
  });

  // GAP-83 + GAP-97: an empty hook-health record is not a success, and the card
  // has to state the first-visit window instead of implying full coverage.
  test('hook health states the first-visit window and an empty record is not a success', async ({
    page,
    context,
    extensionId,
  }) => {
    const worker = await serviceWorker(context);
    await worker.evaluate(async () => {
      await chrome.storage.session.remove(['ss_diagnostics']);
    });
    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="advanced"]');
    await page.waitForSelector('#panel-advanced.active', { state: 'visible' });
    const body = page.locator('#diagnosticsBody');

    await expect(body).toContainText('First visit');
    await expect(body).toContainText(
      'exposes native values for ~30 ms before the hooks install'
    );
    await expect(
      body,
      'an empty diagnostics record still reads as a clean install'
    ).toContainText('No page has reported yet');
    await expect(body).not.toContainText('All installers succeeded');
  });

  // GAP-96: the service-worker block is opt-in, off by default, and the page
  // writes exactly the key the engine reads.
  test('the service-worker block is an opt-in the Advanced pane persists', async ({
    page,
    context,
    extensionId,
  }) => {
    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="advanced"]');
    await page.waitForSelector('#panel-advanced.active', { state: 'visible' });
    const sw = page.locator('[data-key="blockServiceWorkers"]');
    await expect(
      sw,
      'the schema does not declare blockServiceWorkers, so the toggle is not rendered'
    ).toHaveCount(1);
    await expect(sw).not.toBeChecked();

    await page
      .locator('.switch:has([data-key="blockServiceWorkers"]) .switch-track')
      .click();
    await expect(sw).toBeChecked();
    await page.locator('#saveBtn').click();
    await expect
      .poll(async () => (await readConfig(context)).blockServiceWorkers, {
        timeout: 10000,
      })
      .toBe(true);

    await page.reload();
    await page.click('[data-panel="advanced"]');
    await page.waitForSelector('#panel-advanced.active', { state: 'visible' });
    await expect(
      page.locator('[data-key="blockServiceWorkers"]'),
      'the toggle did not survive a reload'
    ).toBeChecked();

    // Restore the shipped default for later specs.
    await page
      .locator('.switch:has([data-key="blockServiceWorkers"]) .switch-track')
      .click();
    await page.locator('#saveBtn').click();
    await expect
      .poll(async () => (await readConfig(context)).blockServiceWorkers, {
        timeout: 10000,
      })
      .toBe(false);
  });
});

// UI-22: the Manual-rotation status line is the card's last row and
// `.card-note` only carries a bottom margin, so it sat flush against the
// generate button above it.
test.describe('manual rotation card', () => {
  test('the manual-rotation status line clears the generate button', async ({
    page,
    context,
    extensionId,
  }) => {
    const worker = await serviceWorker(context);
    await worker.evaluate(async () => {
      const stored = await chrome.storage.local.get(['ssConfig']);
      const config = (stored.ssConfig || {}) as Record<string, unknown>;
      config.autoRotateFingerprint = false;
      config.rotateOnStartup = true;
      await chrome.storage.local.set({ ssConfig: config });
    });

    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="identity"]');
    await page.waitForSelector('#panel-identity.active', { state: 'visible' });
    const note = page.locator('#nextRotation');
    await expect(note).toHaveText(
      'Automatic rotation runs on every browser start'
    );
    // The gap is asserted through the computed margin, not through the rendered
    // boxes: the box distance also contains the line box and the font's
    // descender, so the same stylesheet measured 11.96px on Windows and 8.38px
    // on the Linux runner and a pixel threshold there was a font test.
    const marginTop = await note.evaluate(
      (el) => parseFloat(getComputedStyle(el).marginTop) || 0
    );
    expect(
      marginTop,
      'the status line has no top margin, so it sits flush against the button'
    ).toBeGreaterThanOrEqual(12);
    const button = (await page.locator('#rotateNowBtn').boundingBox())!;
    const noteBox = (await note.boundingBox())!;
    expect(
      noteBox.y - (button.y + button.height),
      'the status line overlaps the generate button'
    ).toBeGreaterThan(0);

    // Restore the shipped defaults for later specs.
    await worker.evaluate(async () => {
      const stored = await chrome.storage.local.get(['ssConfig']);
      const config = (stored.ssConfig || {}) as Record<string, unknown>;
      config.autoRotateFingerprint = true;
      config.rotateOnStartup = false;
      await chrome.storage.local.set({ ssConfig: config });
    });
  });
});

// R3-18 / R3-19: the Settings page has to act on the page the user is looking at,
// but `chrome.tabs.query({ active: true, currentWindow: true })` answers the
// Options page itself - a chrome-extension:// document, and the active tab of its
// own window. The old self-test only fell back to a wider query when that result
// was EMPTY (it never is), so "Run self-test" printed "No http(s) tab is open" on
// a machine full of websites, and the copied diagnostics could never name the page
// the report was about.
test.describe('round 5 — the Settings page acts on a real page', () => {
  test('Run self-test samples an open website', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'https://self-test.test';
    const site = await context.newPage();
    await openOrigin(site, origin);
    await waitForHooks(site);

    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="advanced"]');
    await page.waitForSelector('#panel-advanced.active', { state: 'visible' });
    await page.click('#runSelfTestBtn');
    const body = page.locator('#selfTestBody');
    await expect(body).toContainText('Composite', { timeout: 20000 });
    await expect(body).toContainText(origin, { timeout: 20000 });
    await expect(body).not.toContainText('No http(s) tab is open');
    await site.close();
  });

  test('Copy diagnostics names the page it describes', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'https://diagnostics-scope.test';
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const site = await context.newPage();
    await openOrigin(site, origin);
    await waitForHooks(site);

    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="advanced"]');
    await page.waitForSelector('#panel-advanced.active', { state: 'visible' });
    await page.click('#copyDiagnosticsBtn');
    // The write is asynchronous, so poll the clipboard until it holds the report
    // rather than sleeping on it.
    let scope: Record<string, unknown> | null = null;
    await expect
      .poll(
        async () => {
          const text = await page.evaluate(() =>
            navigator.clipboard.readText()
          );
          try {
            scope = JSON.parse(text).scope;
          } catch {
            scope = null;
          }
          return scope && scope.origin;
        },
        { timeout: 10000 }
      )
      .toBe(origin);
    expect(scope, 'the report asserts protection about no page').toMatchObject({
      origin,
      protected: true,
    });
    await site.close();
  });
});

test.describe('settings row alignment', () => {
  // UI-23: the row's text block lives inside the row's <label>, so the flexible
  // item is the label. It stayed `flex-grow: 0` while the stylesheet set
  // `flex: 1` on the inner div - which a block cannot use - so every switch,
  // range, number field and select sat just after the words and the rest of the
  // row was empty. The class rule is pinned in scripts/tests/ui-contract.ts; this
  // measures what the user sees, because the failure was missing geometry rather
  // than a missing class.
  const PANES: Array<[string, string]> = [
    ['#tab-surfaces', '#groupSurfaces'],
    ['#tab-network', '#groupNetwork'],
    ['#tab-identity', '#groupIdentity'],
    ['#tab-advanced', '#groupCrypto'],
    ['#tab-advanced', '#groupDebug'],
  ];

  test('every settings control sits on the right edge of its row', async ({
    page,
    extensionId,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(optionsUrl(extensionId));

    const offenders: string[] = [];
    let measured = 0;
    for (const [tab, group] of PANES) {
      await page.click(tab);
      await page.waitForSelector(`${group} .row`, { timeout: 15000 });
      const rows = await page.$$eval(`${group} .row`, (nodes) =>
        nodes.map((row) => {
          const control = row.querySelector('.row-control, .switch');
          if (!control) return null;
          const rowBox = row.getBoundingClientRect();
          const controlBox = control.getBoundingClientRect();
          const text = row.querySelector('.row-text');
          const textBox = text ? text.getBoundingClientRect() : null;
          return {
            label: row.querySelector('strong')?.textContent || group,
            kind: control.querySelector('select')
              ? 'select'
              : control.querySelector('input[type="range"]')
                ? 'range'
                : control.querySelector('input[type="number"]')
                  ? 'number'
                  : control.classList.contains('switch')
                    ? 'switch'
                    : 'control',
            gapRight: Math.round(rowBox.right - controlBox.right),
            gapText: textBox
              ? Math.round(controlBox.left - textBox.right)
              : Number.POSITIVE_INFINITY,
          };
        })
      );
      for (const row of rows) {
        if (!row) continue;
        measured += 1;
        // The row's `gap` is 16px, so a control pushed to the right edge leaves
        // exactly that between itself and the text block. A control that sits
        // after the words has no gap to the right edge of the row at all.
        if (row.gapRight > 1 || row.gapText < 8) {
          offenders.push(
            `${row.label} (${row.kind}): ${row.gapRight}px from the right edge, ` +
              `${row.gapText}px after the text`
          );
        }
      }
    }

    expect(
      measured,
      'no settings row was measured, so the assertion proves nothing'
    ).toBeGreaterThan(20);
    expect(
      offenders,
      'a settings control is not right-aligned: the row label has to be the flex ' +
        'item that grows (.row-main in options.css)'
    ).toEqual([]);
  });
});

test.describe('round 8 — keyboard, corrupt stores and honest imports', () => {
  test('the settings tablist keeps focus in the tablist across repeated arrow, Home and End moves', async ({
    page,
    extensionId,
  }) => {
    await page.goto(optionsUrl(extensionId));
    await page.waitForSelector('#groupSurfaces [data-key]', {
      state: 'attached',
    });
    await page.locator('[data-panel="overview"]').focus();

    const activePanel = () =>
      page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        return active ? active.getAttribute('data-panel') : null;
      });

    // BUG-40: every one of these once moved focus to a panel heading and the
    // next arrow event saw activeElement === heading (index -1) and did nothing.
    for (const [key, panel] of [
      ['ArrowRight', 'surfaces'],
      ['ArrowRight', 'network'],
      ['ArrowRight', 'identity'],
      ['ArrowLeft', 'network'],
      ['End', 'about'],
      ['ArrowUp', 'advanced'],
      ['Home', 'overview'],
      ['ArrowLeft', 'about'],
    ]) {
      await page.keyboard.press(key);
      await expect(
        page.locator(`#panel-${panel}.active`),
        `panel ${panel} is not the selected tabpanel after ${key}`
      ).toHaveCount(1);
      await expect.poll(activePanel).toBe(panel);
      await expect(
        page.locator(`[data-panel="${panel}"]`),
        `the tab ${panel} is not the only selected tab`
      ).toHaveAttribute('aria-selected', 'true');
    }

    // Enter is an activation, not a movement: it is allowed to move focus into
    // the newly shown panel. The heading carries the visible focus ring.
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          return active ? active.tagName : '';
        })
      )
      .toBe('H2');
    expect(
      await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        const panel = active ? active.closest('.panel') : null;
        return panel ? panel.id : '';
      })
    ).toBe('panel-surfaces');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          return active ? getComputedStyle(active).outlineStyle : '';
        })
      )
      .not.toBe('none');

    // A pointer click also moves to the heading.
    await page.click('[data-panel="sites"]');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          const panel = active ? active.closest('.panel') : null;
          return panel ? panel.id : '';
        })
      )
      .toBe('panel-sites');
  });

  test('a corrupt site-settings store cannot block the popup or survive a pause', async ({
    context,
    extensionId,
  }) => {
    const origin = 'https://corrupt-popup.test';
    const worker = await serviceWorker(context);
    await worker.evaluate(async () => {
      await chrome.storage.local.set({ ss_site_settings: 'garbage' });
    });

    const popup = await context.newPage();
    await stubActiveTab(popup, (target) => target + '/index.html', origin);
    await popup.goto(popupUrl(extensionId));
    // The corrupt value is the empty map for display: this origin is protected.
    await expect(popup.locator('#siteToggle')).toBeChecked();
    await expect(popup.locator('#moduleCounter')).toHaveText(/\/ 18$/);
    await expect(popup.locator('#toast')).not.toContainText('Could not read');

    await popup.locator('#siteToggle + .switch-track').click();
    await expect(popup.locator('#siteToggle')).not.toBeChecked();
    await expect
      .poll(async () => {
        return worker.evaluate(async (target) => {
          const data = await chrome.storage.local.get('ss_site_settings');
          const store = data.ss_site_settings;
          return (
            !!store &&
            typeof store === 'object' &&
            !Array.isArray(store) &&
            Object.keys(store).every((key) => key.indexOf('http') === 0) &&
            !!store[target] &&
            store[target].enabled === false
          );
        }, origin);
      })
      .toBe(true);
    await popup.close();
  });

  test('Reset all removes a corrupt site-settings key instead of claiming success', async ({
    page,
    context,
    extensionId,
  }) => {
    const worker = await serviceWorker(context);
    await worker.evaluate(async () => {
      await chrome.storage.local.set({ ss_site_settings: ['garbage'] });
    });

    await page.goto(optionsUrl(extensionId));
    await page.waitForSelector('#groupSurfaces [data-key]', {
      state: 'attached',
    });
    await page.click('[data-panel="sites"]');
    await page.waitForSelector('#panel-sites.active', { state: 'visible' });
    await expect(page.locator('#siteList')).toContainText(
      'Protection is active on every site.'
    );

    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#resetAllBtn');
    await expect
      .poll(async () => {
        return worker.evaluate(async () => {
          const data = await chrome.storage.local.get('ss_site_settings');
          return !Object.prototype.hasOwnProperty.call(
            data,
            'ss_site_settings'
          );
        });
      })
      .toBe(true);
  });

  test('the override form prefills and only submits the touched field', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'https://override-form.test';
    const lastRotation = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const worker = await serviceWorker(context);
    await worker.evaluate(
      async ({ target, rotatedAt }) => {
        await chrome.storage.local.set({
          ss_site_settings: {
            [target]: {
              enabled: false,
              reason: 'Paused by test',
              pausedUntil: '2099-01-01T00:00:00.000Z',
              rotationHours: 6,
              lastRotation: rotatedAt,
              persona: 'mac',
              noiseOverrides: {
                geolocation: { noiseLevel: 0.4 },
                timingJitter: 3,
              },
            },
          },
        });
      },
      { target: origin, rotatedAt: lastRotation }
    );

    await page.goto(optionsUrl(extensionId));
    await page.waitForSelector('#groupSurfaces [data-key]', {
      state: 'attached',
    });
    await page.click('[data-panel="sites"]');
    await page.waitForSelector('#panel-sites.active', { state: 'visible' });

    const fillOrigin = async (rotation = '6', persona = 'mac') => {
      await page.fill('#overrideSiteInput', origin);
      await expect(page.locator('#overrideRotationHours')).toHaveValue(
        rotation
      );
      await expect(page.locator('#overridePersona')).toHaveValue(persona);
      await expect(page.locator('#overrideNoiseLevel')).toHaveValue('0.4');
      await expect(page.locator('#overrideTimingJitter')).toHaveValue('3');
    };
    const readEntry = async () =>
      worker.evaluate(async (target) => {
        const data = await chrome.storage.local.get('ss_site_settings');
        return (data.ss_site_settings || {})[target] || null;
      }, origin);

    // BUG-42: edit the schedule only. Every other field is prefilled and
    // untouched, so the stored pause, persona and noise overrides survive.
    await fillOrigin('6', 'mac');
    await page.selectOption('#overrideRotationHours', '72');
    await page.click('#addOverrideBtn');
    await expect(page.locator('#toast')).toContainText('Override saved for');
    await expect.poll(readEntry).toMatchObject({
      enabled: false,
      reason: 'Paused by test',
      rotationHours: 72,
      lastRotation,
      persona: 'mac',
      noiseOverrides: {
        geolocation: { noiseLevel: 0.4 },
        timingJitter: 3,
      },
    });

    // Clearing a prefilled control is the explicit removal of that field.
    await fillOrigin('72', 'mac');
    await page.selectOption('#overridePersona', '');
    await page.click('#addOverrideBtn');
    await expect(page.locator('#toast')).toContainText('Override saved for');
    await expect
      .poll(async () => {
        const entry = await readEntry();
        return (
          entry &&
          entry.persona === undefined &&
          entry.rotationHours === 72 &&
          entry.noiseOverrides.geolocation.noiseLevel === 0.4 &&
          entry.noiseOverrides.timingJitter === 3 &&
          entry.enabled === false
        );
      })
      .toBe(true);

    // Removing the schedule drops its orphaned anchor too.
    await fillOrigin('72', '');
    await page.selectOption('#overrideRotationHours', '');
    await page.click('#addOverrideBtn');
    await expect(page.locator('#toast')).toContainText('Override saved for');
    await expect
      .poll(async () => {
        const entry = await readEntry();
        return (
          entry &&
          entry.rotationHours === undefined &&
          entry.lastRotation === undefined &&
          entry.persona === undefined &&
          entry.noiseOverrides.geolocation.noiseLevel === 0.4 &&
          entry.noiseOverrides.timingJitter === 3 &&
          entry.enabled === false &&
          entry.reason === 'Paused by test'
        );
      })
      .toBe(true);
  });

  test('an import review lists site rules and merges them field by field', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'https://import-merge.test';
    const lastRotation = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const worker = await serviceWorker(context);
    await worker.evaluate(
      async ({ target, rotatedAt }) => {
        await chrome.storage.local.set({
          ssConfig: { canvasNoiseStrength: 2, enableCanvasProtection: false },
          ss_site_settings: {
            [target]: {
              enabled: false,
              reason: 'Paused before import',
              rotationHours: 6,
              lastRotation: rotatedAt,
              noiseOverrides: { geolocation: { noiseLevel: 0.4 } },
            },
          },
        });
      },
      { target: origin, rotatedAt: lastRotation }
    );

    await page.goto(optionsUrl(extensionId));
    await page.waitForSelector('#groupSurfaces [data-key]', {
      state: 'attached',
    });
    await page.click('[data-panel="advanced"]');
    await page.waitForSelector('#panel-advanced.active', { state: 'visible' });
    const envelope = {
      app: 'ShapeShift',
      kind: 'ssConfig',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      config: { persona: 'windows' },
      siteSettings: { [origin]: { persona: 'windows' } },
    };
    await page.locator('#importConfigFile').setInputFiles({
      name: 'partial-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(envelope)),
    });
    const review = page.locator('#importReview');
    await expect(review).toContainText('Partial backup');
    await expect(review).toContainText('Site ' + origin);
    await expect(review).toContainText('persona');
    await page.locator('#importReview .btn.primary').click();
    await expect(page.locator('#toast')).toContainText('Import applied');

    await expect
      .poll(
        async () => {
          return worker.evaluate(
            async ({ target }) => {
              const data = (await chrome.storage.local.get([
                'ssConfig',
                'ss_site_settings',
              ])) as {
                ssConfig?: Record<string, any>;
                ss_site_settings?: Record<string, Record<string, any>>;
              };
              const entry = (data.ss_site_settings || {})[target] || {};
              return {
                configPersona: (data.ssConfig || {}).persona,
                strength: (data.ssConfig || {}).canvasNoiseStrength,
                canvas: (data.ssConfig || {}).enableCanvasProtection,
                persona: entry.persona,
                enabled: entry.enabled,
                reason: entry.reason,
                rotationHours: entry.rotationHours,
                lastRotation: entry.lastRotation,
                noise: entry.noiseOverrides,
              };
            },
            { target: origin }
          );
        },
        { timeout: 15000 }
      )
      .toMatchObject({
        configPersona: 'windows',
        strength: 2,
        canvas: false,
        persona: 'windows',
        enabled: false,
        reason: 'Paused before import',
        rotationHours: 6,
        lastRotation,
        noise: { geolocation: { noiseLevel: 0.4 } },
      });
  });

  test('the rotation card and popup name a per-origin schedule instead of claiming rotation is off', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'https://rotation-status.test';
    const worker = await serviceWorker(context);
    const rotatedAt = new Date().toISOString();
    await worker.evaluate(
      async ({ target, lastRotation }) => {
        await chrome.storage.local.set({
          ssConfig: { autoRotateFingerprint: false },
          ss_site_settings: {
            [target]: { rotationHours: 6, lastRotation },
          },
        });
      },
      { target: origin, lastRotation: rotatedAt }
    );

    await page.goto(optionsUrl(extensionId));
    await page.waitForSelector('#groupSurfaces [data-key]', {
      state: 'attached',
    });
    await page.click('[data-panel="identity"]');
    await page.waitForSelector('#panel-identity.active', { state: 'visible' });
    const note = page.locator('#nextRotation');
    await expect(note).toContainText('per site');
    await expect(note).not.toContainText('Automatic rotation is off');
    await expect(note).toContainText('next in');

    const popup = await context.newPage();
    await stubActiveTab(popup, (target) => target + '/index.html', origin);
    await popup.goto(popupUrl(extensionId));
    await expect(popup.locator('#rotationSection')).toBeVisible();
    await expect(popup.locator('#rotationStatus')).toHaveText(
      'Every 6h per site'
    );
    await expect(popup.locator('#nextRotation')).not.toHaveText('-');
    await expect(popup.locator('#nextRotation')).toHaveText(/h|min/);
    await popup.close();
  });

  test('discard restores stored values and a dirty page asks before unloading', async ({
    page,
    extensionId,
  }) => {
    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="surfaces"]');
    await page.waitForSelector('#panel-surfaces.active', { state: 'visible' });
    const canvasSwitch = page.locator('[data-key="enableCanvasProtection"]');
    const canvasTrack = page.locator(
      '.switch:has([data-key="enableCanvasProtection"]) .switch-track'
    );
    await canvasTrack.click();
    await expect(canvasSwitch).not.toBeChecked();
    await expect(page.locator('#sideStatus')).toContainText('Unsaved changes');
    await expect(page.locator('#discardBtn')).toBeEnabled();

    expect(
      await page.evaluate(() => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      }),
      'a dirty page lets the tab close without asking'
    ).toBe(true);

    await page.click('#discardBtn');
    await expect(canvasSwitch).toBeChecked();
    await expect(page.locator('#sideStatus')).toHaveText('All changes saved');
    await expect(page.locator('#discardBtn')).toBeDisabled();
    expect(
      await page.evaluate(() => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      }),
      'the guard still fires after every edit was discarded'
    ).toBe(false);

    // FEAT-04: the per-origin select covers the same 3/7-day options the worker
    // and the sanitizer accept.
    await page.click('[data-panel="sites"]');
    await page.waitForSelector('#panel-sites.active', { state: 'visible' });
    await expect(
      page.locator('#overrideRotationHours option[value="72"]')
    ).toHaveText('Every 3 days');
    await expect(
      page.locator('#overrideRotationHours option[value="168"]')
    ).toHaveText('Every 7 days');
  });

  test('a pause reloads a tab on a non-default port', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'http://localhost:3000';
    const site = await context.newPage();
    await openOrigin(site, origin);
    await waitForHooks(site);
    let navigations = 0;
    site.on('framenavigated', (frame) => {
      if (frame === site.mainFrame()) navigations += 1;
    });

    await page.goto(optionsUrl(extensionId));
    await page.waitForSelector('#groupSurfaces [data-key]', {
      state: 'attached',
    });
    await page.click('[data-panel="sites"]');
    await page.waitForSelector('#panel-sites.active', { state: 'visible' });
    await page.fill('#newSiteInput', origin);
    await page.click('#addSiteBtn');
    await expect(page.locator('#toast')).toContainText('Paused on ' + origin);
    await expect.poll(() => navigations, { timeout: 10000 }).toBeGreaterThan(0);
    await site.close();
  });

  test('copy diagnostics reports an unresolved scope instead of claiming protection', async ({
    page,
    context,
    extensionId,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(optionsUrl(extensionId));
    await page.waitForSelector('#groupSurfaces [data-key]', {
      state: 'attached',
    });
    await page.click('[data-panel="advanced"]');
    await page.waitForSelector('#panel-advanced.active', { state: 'visible' });
    await page.click('#copyDiagnosticsBtn');
    let report: Record<string, any> | null = null;
    await expect
      .poll(
        async () => {
          const text = await page.evaluate(() =>
            navigator.clipboard.readText()
          );
          try {
            report = JSON.parse(text);
          } catch {
            report = null;
          }
          return report && report.kind;
        },
        { timeout: 10000 }
      )
      .toBe('ssDiagnostics');
    expect((report as any) && (report as any).scope).toMatchObject({
      origin: null,
      protected: null,
    });
    expect(typeof report!.scope.perOriginFingerprint).toBe('boolean');
  });
});
