// GATE-15: rotation, driven from the UI and observed on a live page.
//
// Rotation is the feature with the most moving parts (a new salt per origin, a
// generation counter, a bfcache guard, a history log, badge text) and the browser
// suite never exercised it: "generate a new identity" could have done nothing and
// every spec still passed. The property a user can check is stated here: values
// CHANGE after a rotation and then STAY STABLE across reloads.
//
// Run with: npx playwright test --project=chromium-extension tests/e2e/rotation.spec.ts
import { test, expect } from './fixtures.js';
import {
  canvasFingerprint,
  openOrigin,
  serviceWorker,
  surfaceSnapshot,
  waitForHooks,
} from './helpers.js';

/**
 * The rotation records the worker writes, as the storage contract in AGENTS.md §6
 * defines them. `chrome.storage.local.get` hands back `unknown` values, so the
 * reads below name the shape they expect through its type parameter instead of
 * casting at each use.
 */
type RotationStorage = {
  ss_rotation_info?: { rotationCount?: number; lastRotation?: string };
  ss_rotation_history?: Array<{ at: string; scope: string }>;
};

test.describe('rotation', () => {
  test('rotating from the Identity pane changes values, then they stay stable', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'https://rotation.test';
    await openOrigin(page, origin);
    const beforeFingerprint = await canvasFingerprint(page);
    const beforeSnapshot = await surfaceSnapshot(page);

    const worker = await serviceWorker(context);
    const startInfo = await worker.evaluate(async () => {
      const stored = await chrome.storage.local.get<RotationStorage>([
        'ss_rotation_info',
        'ss_rotation_history',
      ]);
      const history = stored.ss_rotation_history || [];
      const newest = history.length > 0 ? history[history.length - 1] : null;
      return {
        count: (stored.ss_rotation_info || {}).rotationCount || 0,
        lastRotation: (stored.ss_rotation_info || {}).lastRotation || null,
        history: history.length,
        newestAt: newest ? newest.at : null,
        newestScope: newest ? newest.scope : null,
      };
    });

    // The real control: Settings -> Identity -> "Rotate now".
    const options = await context.newPage();
    await options.goto(
      `chrome-extension://${extensionId}/options/options.html`
    );
    await options.click('[data-panel="identity"]');
    await options.waitForSelector('#panel-identity.active', {
      state: 'visible',
    });
    // Rotation is destructive and irreversible, so the shipped control asks for
    // confirmation. Playwright dismisses dialogs by default, which would make
    // this test assert that a cancelled action did nothing.
    options.on('dialog', (dialog) => dialog.accept());
    const rotateButton = options.locator('#rotateNowBtn');
    await expect(rotateButton, 'the Rotate now control is gone').toHaveCount(1);
    await rotateButton.click();

    // Wait on the recorded rotation, not on a sleep: the worker writes the
    // counter before it answers, so this is the completion signal.
    await expect
      .poll(
        async () =>
          worker.evaluate(async () => {
            const stored =
              await chrome.storage.local.get<RotationStorage>(
                'ss_rotation_info'
              );
            return (stored.ss_rotation_info || {}).rotationCount || 0;
          }),
        { timeout: 20000 }
      )
      .toBeGreaterThan(startInfo.count);

    const afterInfo = await worker.evaluate(async () => {
      const stored = await chrome.storage.local.get<RotationStorage>([
        'ss_rotation_info',
        'ss_rotation_history',
      ]);
      const history = stored.ss_rotation_history || [];
      const newest = history.length > 0 ? history[history.length - 1] : null;
      return {
        count: (stored.ss_rotation_info || {}).rotationCount || 0,
        lastRotation: (stored.ss_rotation_info || {}).lastRotation || null,
        history: history.length,
        newestAt: newest ? newest.at : null,
        newestScope: newest ? newest.scope : null,
      };
    });
    expect(afterInfo.lastRotation).not.toBe(startInfo.lastRotation);
    // SHAPE-35: this used to be `history.length >= startInfo.history`, and the
    // worker caps the array at ten - so once the log was full the assertion held
    // even if no entry was appended at all. Compare the newest entry instead: it
    // has to be a NEW one, scoped to the whole profile.
    expect(
      afterInfo.newestAt,
      'no rotation was appended to the history log'
    ).not.toBe(startInfo.newestAt);
    expect(afterInfo.newestScope).toBe('global');
    expect(afterInfo.history).toBe(Math.min(startInfo.history + 1, 10));

    // The user-visible half: a new identity means new derived values.
    await page.reload();
    await waitForHooks(page);
    const afterFingerprint = await canvasFingerprint(page);
    const afterSnapshot = await surfaceSnapshot(page);
    expect(
      afterFingerprint,
      'the canvas fingerprint did not change after a rotation'
    ).not.toBe(beforeFingerprint);

    // ... and the new identity is itself deterministic: reloading again must not
    // hand the page a third set of values.
    await page.reload();
    await waitForHooks(page);
    expect(await canvasFingerprint(page)).toBe(afterFingerprint);
    const settledSnapshot = await surfaceSnapshot(page);
    expect(settledSnapshot.timeZone).toBe(afterSnapshot.timeZone);
    expect(settledSnapshot.hardwareConcurrency).toBe(
      afterSnapshot.hardwareConcurrency
    );

    // At least one non-canvas surface must have moved, otherwise the rotation
    // only re-seeded one hook and the rest of the identity is stale.
    expect(
      [
        settledSnapshot.timeZone !== beforeSnapshot.timeZone,
        settledSnapshot.deviceMemory !== beforeSnapshot.deviceMemory,
        settledSnapshot.hardwareConcurrency !==
          beforeSnapshot.hardwareConcurrency,
        settledSnapshot.webglRenderer !== beforeSnapshot.webglRenderer,
      ].some(Boolean),
      'the rotation changed the canvas but not the rest of the identity'
    ).toBe(true);
    await options.close();
  });
});
