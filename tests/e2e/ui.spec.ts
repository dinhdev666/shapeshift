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
  openOrigin,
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
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);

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
    const spoofed = await canvasFingerprint(page);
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
    await page.goto(`chrome-extension://${extensionId}/options/options.html`);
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
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);

    await expect(
      popup.locator('#heroHeadline'),
      'a chrome:// page still reports a fingerprint being shaped'
    ).toHaveText('This page cannot be protected');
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
    ).toHaveText('0 / 13');
    await expect(popup.locator('.module-state').first()).toHaveText('—');

    // A disabled switch cannot be clicked through its own track; drive the input
    // the way an attacker-with-devtools would and confirm nothing is written.
    await popup.evaluate(() => {
      const toggle = document.getElementById('siteToggle') as HTMLInputElement;
      toggle.disabled = false;
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change'));
    });
    await popup.waitForTimeout(400);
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

  // GAP-35: the popup is documented as 380x600 with no scrolling, but the two
  // optional strips can push it to ~705px while body{overflow:hidden} removed
  // the scrollbar - the tail, including #retryHooksBtn, was unreachable.
  test('the popup keeps every control reachable inside the 380x600 contract', async ({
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

    const popup = await context.newPage();
    await popup.setViewportSize({ width: 380, height: 600 });
    await stubActiveTab(
      popup,
      (target) => target + '/index.html',
      'https://popup-layout.test'
    );
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);

    await expect(popup.locator('#rotationSection')).toBeVisible();
    await expect(popup.locator('#failedHooksSection')).toBeVisible();

    // The popup itself must not grow past the contract: the shell is the scroll
    // container, so the document stays at 600 and the shell scrolls inside it.
    const documentHeight = await popup.evaluate(
      () => document.documentElement.scrollHeight
    );
    expect(
      documentHeight,
      'the popup document grows past the 600px Chrome clips it at'
    ).toBeLessThanOrEqual(600);

    const shellOverflows = await popup.evaluate(() => {
      const shell = document.querySelector('.shell');
      return { scroll: shell.scrollHeight, client: shell.clientHeight };
    });
    expect(
      shellOverflows.scroll,
      'the fixture did not reproduce the overflow the fix is for'
    ).toBeGreaterThan(shellOverflows.client);

    // The retry control lives at the tail of the popup: it has to be scrollable
    // into view and clickable, not merely present in the DOM.
    const retry = popup.locator('#retryHooksBtn');
    await retry.scrollIntoViewIfNeeded();
    const box = await retry.boundingBox();
    expect(box, 'the retry button has no box').not.toBeNull();
    expect(
      box.y + box.height,
      'the retry button sits below the 600px popup window'
    ).toBeLessThanOrEqual(600);
    await expect(retry).toBeVisible();
    await popup.close();
  });
});

// Round 4: the popup and the Settings page could state a protection status they
// had not verified. Each spec below drives the shipped control and asserts the
// state the user actually reads.
test.describe('round 4 — honest state in the two write surfaces', () => {
  const optionsUrl = (extensionId: string) =>
    `chrome-extension://${extensionId}/options/options.html`;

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
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);

    await expect(popup.locator('#heroStatus')).toHaveText('Status unavailable');
    await expect(popup.locator('#heroHeadline')).toHaveText(
      'Could not read your settings'
    );
    await expect(popup.locator('#heroScore')).toHaveText('—');
    await expect(popup.locator('#heroScore')).toHaveAttribute(
      'aria-label',
      'Surface status unavailable'
    );
    await expect(popup.locator('#moduleCounter')).toHaveText('— / 13');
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

// UI-22: a full rotation log pushed "Clear history" past the fold of the Identity
// pane, and clearing it announced "No rotations yet" twice - the click's render
// and the storage watcher's render for the same write both appended into the
// list. The card pages its rows, keeps the clear control in the head, and lets
// only the newest render touch the list.
test.describe('rotation history card', () => {
  const optionsUrl = (extensionId: string) =>
    `chrome-extension://${extensionId}/options/options.html`;

  test('a full log pages its rows and clears to a single empty state', async ({
    page,
    context,
    extensionId,
  }) => {
    const worker = await serviceWorker(context);
    await worker.evaluate(async () => {
      // 12 entries, not 10: the worker caps the log at 10, and a page holds 10,
      // so the pager is only exercised by a log longer than the cap. The
      // renderer must not assume the stored array obeys the cap.
      const history = [];
      for (let i = 0; i < 12; i++) {
        history.push({
          at: new Date(Date.UTC(2024, 0, i + 1, 12, 0, 0)).toISOString(),
          scope: i % 2 === 0 ? 'global' : 'https://rotation.test',
          reason: 'scheduled',
        });
      }
      await chrome.storage.local.set({ ss_rotation_history: history });
    });

    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="identity"]');
    await page.waitForSelector('#panel-identity.active', { state: 'visible' });
    const body = page.locator('#rotationHistoryBody');
    await expect(body.locator('.row')).toHaveCount(10);
    await expect(page.locator('#rotationHistoryCount')).toContainText(
      '12 rotations'
    );

    // The clear control is in the card head, above the rows it clears; the
    // count and the pager sit under the last row.
    const head = await page
      .locator('#rotationHistoryCard .card-head')
      .boundingBox();
    const clear = await page.locator('#clearRotationHistoryBtn').boundingBox();
    expect(head, 'the card head has no box').not.toBeNull();
    expect(clear, 'the clear control has no box').not.toBeNull();
    expect(clear!.y, 'the clear control sits below the rows').toBeLessThan(
      (await body.boundingBox())!.y
    );
    const bar = await page.locator('.rotation-history-bar').boundingBox();
    expect(bar, 'the pager bar has no box').not.toBeNull();
    const bodyBox = (await body.boundingBox())!;
    expect(bar!.y, 'the pager bar sits above the rows').toBeGreaterThan(
      bodyBox.y + bodyBox.height - 1
    );
    // UI-22: the three controls are the shared `.btn` box, so they are the same
    // height as each other and as the page's other buttons.
    const next = (await page.locator('#rotationHistoryNext').boundingBox())!;
    const prev = (await page.locator('#rotationHistoryPrev').boundingBox())!;
    const save = (await page.locator('#saveBtn').boundingBox())!;
    expect(
      Math.abs(clear!.height - save.height),
      'Clear history is not a `.btn` height'
    ).toBeLessThan(1);
    expect(
      Math.abs(next.height - save.height),
      'Next is not a `.btn` height'
    ).toBeLessThan(1);
    expect(
      Math.abs(prev.height - save.height),
      'Previous is not a `.btn` height'
    ).toBeLessThan(1);

    await page.locator('#rotationHistoryNext').click();
    await expect(page.locator('#rotationHistoryPageLabel')).toHaveText(
      'Page 2 of 2'
    );
    await expect(body.locator('.row')).toHaveCount(2);
    await expect(page.locator('#rotationHistoryPrev')).toBeEnabled();

    await page.locator('#clearRotationHistoryBtn').click();
    await expect(page.locator('#toast')).toContainText(
      'Rotation history cleared'
    );
    await expect(
      body.locator('.row'),
      'the cleared log announced the empty state more than once'
    ).toHaveCount(1);
    await expect(body).toContainText('No rotations yet');
    await expect(page.locator('#clearRotationHistoryBtn')).toBeDisabled();
    await expect(page.locator('#rotationHistoryPager')).toBeHidden();

    // A log at the cap is one page: the pager stays visible with both buttons
    // disabled, and every entry is on screen at once.
    await worker.evaluate(async () => {
      const history = [];
      for (let i = 0; i < 10; i++) {
        history.push({
          at: new Date(Date.UTC(2024, 0, i + 1, 12, 0, 0)).toISOString(),
          scope: 'global',
          reason: 'scheduled',
        });
      }
      await chrome.storage.local.set({ ss_rotation_history: history });
    });
    await page.reload();
    await page.click('[data-panel="identity"]');
    await page.waitForSelector('#panel-identity.active', { state: 'visible' });
    await expect(body.locator('.row')).toHaveCount(10);
    await expect(page.locator('#rotationHistoryPageLabel')).toHaveText(
      'Page 1 of 1'
    );
    await expect(page.locator('#rotationHistoryPager')).toBeVisible();
    await expect(page.locator('#rotationHistoryPrev')).toBeDisabled();
    await expect(page.locator('#rotationHistoryNext')).toBeDisabled();
    await expect(page.locator('#clearRotationHistoryBtn')).toBeEnabled();

    // Leave the log empty for the specs that follow.
    await page.locator('#clearRotationHistoryBtn').click();
    await expect(body.locator('.row')).toHaveCount(1);
  });

  // UI-22: the Manual-rotation status line is the card's last row and
  // `.card-note` only carries a bottom margin, so it sat flush against the
  // generate button above it.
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
