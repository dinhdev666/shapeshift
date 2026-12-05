// Playwright fixtures that boot Chromium with the unpacked ShapeShift
// extension installed.
//
// Playwright's default `browser`/`page` fixtures launch a plain browser with
// no extension, so every MV3 test needs its own persistent context. The
// extension id is not stable for an unpacked build, so it is derived from the
// background service worker URL instead of being hard-coded.
import { test as base, chromium, expect } from '@playwright/test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = resolve(__dirname, '../../dist');

export const test = base.extend<{ extensionId: string }>({
  // Overriding `context` makes the built-in `page` fixture use this
  // extension-enabled context as well.
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        // GATE-12: `enumerateDevices()` in a bare headless Chromium returns
        // entries with EMPTY deviceId strings (and often none at all), so the
        // spec looped over an empty list and passed whether the hook ran or not.
        // Fake media devices give the page real ids to be spoofed.
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
      ],
      // T2: the geolocation hook OFFSETS the fix the browser reports rather than
      // inventing one, so a context with no provider answered through the error
      // callback and the spec could not read a coordinate at all. A known fix
      // makes the assertion meaningful: the page must not read these numbers.
      geolocation: { latitude: 51.5074, longitude: -0.1278 },
    });
    // C5: the MAIN world publishes `window.__ssHooksReady` (and the
    // `ss:hooks-ready` event) only in debug mode, because otherwise both were
    // page-readable extension tells on every site. A page cannot write extension
    // storage, so turning debug on from the service worker keeps the specs'
    // readiness wait without re-exposing the signal to sites.
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    await worker.evaluate(async () => {
      const stored = await chrome.storage.local.get('ssConfig');
      const config = Object.assign({}, stored.ssConfig || {}, { debug: true });
      await chrome.storage.local.set({ ssConfig: config });
    });
    await use(context);
    await context.close();
  },

  extensionId: async ({ context }, use) => {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    await use(new URL(worker.url()).host);
  },
});

export { expect };
