// Shared helpers for the Playwright specs.
//
// Every spec needs the same four things: a fake origin served from route
// interception (the extension is offline-only, so there is no test server), a
// wait for the MAIN-world hooks, a way to reach the extension's own storage from
// the service worker, and a canvas probe. They live here so a change to the
// readiness signal or the storage contract is a one-file edit.
import type {
  BrowserContext,
  Frame,
  Page,
  Route,
  Worker,
} from '@playwright/test';

export const FIXTURE_HTML =
  '<!doctype html><html><body><p>fixture</p></body></html>';

/**
 * Wait until the MAIN world has installed its hooks.
 * @param page - Target page or frame.
 * @param timeout - Milliseconds before giving up.
 * @returns Resolves when the hooks are in place.
 */
export async function waitForHooks(
  page: Page | Frame,
  timeout = 15000
): Promise<void> {
  // The flag is published only while `ssConfig.debug` is on, which
  // tests/e2e/fixtures.ts sets from the service worker.
  await page.waitForFunction(() => window.__ssHooksReady === true, {
    timeout: timeout || 15000,
  });
}

/**
 * Serve one origin from a route and open it with protection ON.
 * @param page - Target page.
 * @param origin - Fake origin, e.g. https://stable.test.
 * @returns Resolves once the hooks report ready.
 */
export async function openOrigin(page: Page, origin: string): Promise<void> {
  await page.route(`${origin}/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: FIXTURE_HTML,
    })
  );
  await page.goto(`${origin}/index.html`);
  await waitForHooks(page);
}

/**
 * Serve a parent page plus its `/frame.html` child on each of `origins`.
 *
 * The frame specs need the same split - the parent document is the markup the
 * test built, every `/frame.html` under it is the plain fixture - on two or more
 * fake origins at once, so the route handler is one helper rather than a copy per
 * spec.
 * @param page - Target page.
 * @param origins - Fake origins to intercept, e.g. https://frames.test.
 * @param parentHtml - Markup served for every other path.
 * @returns Resolves once every route is registered.
 */
export async function serveFramePage(
  page: Page,
  origins: string[],
  parentHtml: string
): Promise<void> {
  const serve = (route: Route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: route.request().url().endsWith('/frame.html')
        ? FIXTURE_HTML
        : parentHtml,
    });
  await Promise.all(origins.map((origin) => page.route(`${origin}/**`, serve)));
}

/**
 * Reload a page whose origin is PAUSED.
 *
 * There is no readiness flag to wait for here: a paused origin never installs
 * hooks, so `window.__ssHooksReady` is never published. Sampling immediately
 * after `load` would then read the real device simply because nothing had run
 * yet, and the "protection is off" assertions would pass for the wrong reason.
 * The settle is deliberately a settle, not a readiness signal.
 * @param page - Target page.
 * @returns Resolves after the document has settled.
 */
export async function reloadUnprotected(page: Page): Promise<void> {
  await page.reload();
  await page.waitForLoadState('load');
  await page.waitForTimeout(500);
}

/**
 * Make `chrome.tabs.query({ active: true })` answer with one fixture tab.
 *
 * The popup asks chrome.tabs for the ACTIVE tab. A Playwright page cannot be
 * an action popup, so the popup is opened as its own tab - which makes IT the
 * active tab and would point the switch at chrome-extension://. The query is
 * therefore stubbed; everything else in the popup (its storage read, the merge
 * in the toggle handler, the write, the re-render and the toast) is the shipped
 * code.
 * @param page - The popup page to patch before it loads.
 * @param urlFor - Maps the target origin to the URL the stubbed tab reports.
 * @param target - Origin the popup should believe it is acting on.
 * @returns Resolves once the init script is registered.
 */
export async function stubActiveTab(
  page: Page,
  urlFor: (target: string) => string,
  target = ''
): Promise<void> {
  await page.addInitScript((url) => {
    const realQuery = chrome.tabs.query.bind(chrome.tabs);
    (chrome.tabs as unknown as { query: unknown }).query = (
      query: chrome.tabs.QueryInfo,
      callback: (tabs: unknown[]) => void
    ) => {
      if (query && query.active) {
        const answer = [{ id: 1, url: url, active: true }];
        if (typeof callback === 'function') {
          callback(answer);
          return undefined;
        }
        return Promise.resolve(answer);
      }
      return realQuery(query, callback);
    };
  }, urlFor(target));
}

/**
 * The extension's background service worker, which is the only context that can
 * read and write extension storage for a test.
 * @param context - Persistent context.
 * @returns The service worker.
 */
export async function serviceWorker(context: BrowserContext): Promise<Worker> {
  const [worker] = context.serviceWorkers();
  if (worker) return worker;
  return context.waitForEvent('serviceworker');
}

/**
 * Pause or resume one origin by writing the storage contract directly.
 *
 * The specs drive storage rather than the popup toggle where the point is the
 * CONTENT behaviour ("a paused origin reads the real device"), because a test
 * that fails inside the popup UI would not tell us which half broke.
 * @param context - Persistent context.
 * @param origin - Origin to pause or resume.
 * @param enabled - False pauses protection.
 * @returns Resolves once the write is committed.
 */
export async function setSiteEnabled(
  context: BrowserContext,
  origin: string,
  enabled: boolean
): Promise<void> {
  const worker = await serviceWorker(context);
  await worker.evaluate(
    async ({ target, on }) => {
      const stored = await chrome.storage.local.get('ss_site_settings');
      const store = Object.assign({}, stored.ss_site_settings || {});
      if (on) {
        delete store[target];
      } else {
        store[target] = Object.assign({}, store[target] || {}, {
          enabled: false,
          reason: 'Paused by test',
        });
      }
      await chrome.storage.local.set({ ss_site_settings: store });
    },
    { target: origin, on: enabled }
  );
}

/**
 * Patch the stored config (e.g. switch one surface off).
 * @param context - Persistent context.
 * @param patch - Keys to merge into ssConfig.
 * @returns The merged config.
 */
export async function updateConfig(
  context: BrowserContext,
  patch: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const worker = await serviceWorker(context);
  return worker.evaluate(async (changes: Record<string, unknown>) => {
    const stored = await chrome.storage.local.get('ssConfig');
    const config: Record<string, unknown> = Object.assign(
      {},
      stored.ssConfig || {},
      changes
    );
    await chrome.storage.local.set({ ssConfig: config });
    return config;
  }, patch);
}

/**
 * Read the stored config.
 * @param context - Persistent context.
 * @returns The stored config object.
 */
export async function readConfig(
  context: BrowserContext
): Promise<Record<string, unknown>> {
  const worker = await serviceWorker(context);
  return worker.evaluate(async () => {
    const stored = await chrome.storage.local.get('ssConfig');
    return (stored.ssConfig || {}) as Record<string, unknown>;
  });
}

/**
 * The canvas fingerprint probe used by the determinism specs.
 * @param page - Target page.
 * @returns A data URL of the same drawing every time.
 */
export async function canvasFingerprint(page: Page): Promise<string> {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 50;
    document.body.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    ctx.textBaseline = 'top';
    ctx.font = '14px Arial';
    ctx.fillText('ShapeShift fingerprint probe', 2, 2);
    return canvas.toDataURL();
  });
}

/**
 * A snapshot of the derived surfaces the specs compare across origins,
 * reloads and rotations.
 * @param page - Target page.
 * @returns One object per protected surface.
 */
export async function surfaceSnapshot(
  page: Page
): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const gl = (() => {
      const canvas = document.createElement('canvas');
      const context =
        canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      return (context || null) as WebGLRenderingContext | null;
    })();
    const read = <T>(fn: () => T, fallback: T): T => {
      try {
        return fn();
      } catch (e) {
        return fallback;
      }
    };
    const debugInfo = gl
      ? read(() => gl.getExtension('WEBGL_debug_renderer_info'), null)
      : null;
    const vendor = gl
      ? debugInfo
        ? gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL)
        : gl.getParameter(gl.VENDOR)
      : null;
    const renderer = gl
      ? debugInfo
        ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
        : gl.getParameter(gl.RENDERER)
      : null;
    const audio = read(() => {
      const Ctor =
        window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!Ctor) return null;
      const ctx = new Ctor(1, 5000, 44100);
      const buffer = ctx.createBuffer(1, 128, 44100);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.sin(i / 7);
      // getChannelData is the patched read; summing it proves the noise is
      // applied to the view the page is handed.
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i];
      return sum;
    }, null);
    return {
      webglVendor: vendor,
      webglRenderer: renderer,
      screenWidth: screen.width,
      screenHeight: screen.height,
      availLeft: screen.availLeft,
      availTop: screen.availTop,
      colorDepth: screen.colorDepth,
      timeZone: read(
        () => Intl.DateTimeFormat().resolvedOptions().timeZone,
        null
      ),
      audioSum: audio,
      languages: Array.prototype.slice.call(navigator.languages),
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory,
      userAgent: navigator.userAgent,
      colorGamutP3: window.matchMedia('(color-gamut: p3)').matches,
      dynamicRangeHigh: window.matchMedia('(dynamic-range: high)').matches,
      ownedNavigatorKeys: Object.getOwnPropertyNames(navigator).length,
    };
  });
}
