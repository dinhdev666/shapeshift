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

const FIXTURE_HTML = '<!doctype html><html><body><p>fixture</p></body></html>';

/**
 * The extension's own options page URL.
 *
 * Every spec that opens the control room needs the same
 * `chrome-extension://<id>/options/options.html` string; it lives here so a
 * change to the manifest's page path is one edit, not nine.
 * @param extensionId - The unpacked extension's id.
 * @returns The options page URL.
 */
export const optionsUrl = (extensionId: string): string =>
  `chrome-extension://${extensionId}/options/options.html`;

/**
 * The extension's own toolbar popup URL.
 *
 * A Playwright page cannot be an action popup, so the specs open the popup as a
 * tab; every one of them needs this same URL.
 * @param extensionId - The unpacked extension's id.
 * @returns The popup URL.
 */
export const popupUrl = (extensionId: string): string =>
  `chrome-extension://${extensionId}/popup/popup.html`;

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
  // IMPROVEMENTS-T1: the timeout belongs in the THIRD argument. The signature is
  // waitForFunction(pageFunction, arg?, options?), so the previous
  // `waitForFunction(fn, { timeout })` passed the object as `arg` and the wait
  // silently used Playwright's 30 s default instead of the caller's budget.
  await page.waitForFunction(() => window.__ssHooksReady === true, undefined, {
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
 * Open an origin, read a surface, reload and read it again.
 * @param page - Target page.
 * @param origin - Fake origin to serve.
 * @param read - Samples the surface on the current document.
 * @returns Both samples, in reload order.
 */
export async function sampleAcrossReload<T>(
  page: Page,
  origin: string,
  read: () => Promise<T>
): Promise<[T, T]> {
  await openOrigin(page, origin);
  const first = await read();
  await page.reload();
  await waitForHooks(page);
  const second = await read();
  return [first, second];
}

/**
 * Wait until a frame whose URL starts with `urlPrefix` is attached.
 *
 * A reload replaces every child frame with a fresh document, and `page.frames()`
 * can be asked before the new child exists - the previous frame object belongs
 * to a destroyed document, so `frame.waitForFunction` on it can never settle.
 * Polling the live frame list is the only way to get a handle the readiness wait
 * below can run in.
 * @param page - Target page.
 * @param urlPrefix - Frame URL prefix, e.g. https://frame.test.
 * @param timeout - Milliseconds before giving up.
 * @returns The matching frame.
 */
export async function waitForFrame(
  page: Page,
  urlPrefix: string,
  timeout = 15000
): Promise<Frame> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const frame = page
      .frames()
      .find((candidate) => candidate.url().startsWith(urlPrefix));
    if (frame) return frame;
    if (Date.now() > deadline) {
      throw new Error(
        'no frame starting with ' + urlPrefix + ' after ' + timeout + ' ms'
      );
    }
    await page.waitForTimeout(50);
  }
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
  await page.waitForFunction(() => document.readyState === 'complete');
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
  // I14: write through the same serialized delta protocol the popup uses. A
  // service worker has no receiver for its own runtime.sendMessage, so the
  // call goes through an extension page and the message reaches its listener.
  const extensionPage = await context.newPage();
  let reply: unknown;
  try {
    await extensionPage.goto(
      `chrome-extension://${new URL(worker.url()).host}/options/options.html`
    );
    reply = await extensionPage.evaluate(
      async ({ target, on }) => {
        return chrome.runtime.sendMessage(
          on
            ? { type: 'SS_UPDATE_SITE_SETTING', origin: target, clear: true }
            : {
                type: 'SS_UPDATE_SITE_SETTING',
                origin: target,
                patch: { enabled: false, reason: 'Paused by test' },
              }
        );
      },
      { target: origin, on: enabled }
    );
  } finally {
    await extensionPage.close();
  }
  if (!reply || (reply as { success?: boolean }).success !== true) {
    throw new Error('setSiteEnabled refused: ' + JSON.stringify(reply));
  }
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
    ctx!.textBaseline = 'top';
    ctx!.font = '14px Arial';
    ctx!.fillText('ShapeShift fingerprint probe', 2, 2);
    return canvas.toDataURL();
  });
}

/**
 * Poll `read` until it stops reporting `baseline`.
 *
 * A post-enable read cannot be a single sample. The frame that just loaded can
 * take its first reading BEFORE the enabled state is observable to it:
 * `__ssHooksReady` only proves the MAIN hooks ran, not that the config they read
 * was the enabled one, so one read straight after `waitForHooks` races the
 * config merge and intermittently returns the unpatched value. Sampling again is
 * not a weaker assertion - a hook that never applies still has no sample that
 * differs, and the caller's `.not.toBe(baseline)` then fails on the last sample
 * after the timeout instead of failing at random.
 * @param page - Target page, used for the settle between samples.
 * @param read - Takes one reading of the surface under test.
 * @param baseline - The value an unprotected surface reports.
 * @param timeout - Milliseconds to keep sampling before giving up.
 * @param key - Projects a reading onto the value compared with `baseline`.
 *   Defaults to identity; pass it when `read` returns a fresh object, so the
 *   poll compares what the assertion compares instead of object identity.
 * @returns The last sample taken.
 */
export async function waitForChange<T>(
  page: Page,
  read: () => Promise<T>,
  baseline: T,
  timeout = 5000,
  key: (value: T) => unknown = (value) => value
): Promise<T> {
  const deadline = Date.now() + timeout;
  let sample = await read();
  while (key(sample) === key(baseline) && Date.now() < deadline) {
    await page.waitForTimeout(100);
    sample = await read();
  }
  return sample;
}

/**
 * Poll the canvas probe until it stops reporting `baseline`.
 * @param page - Target page.
 * @param baseline - The value an unprotected surface reports.
 * @param timeout - Milliseconds to keep sampling before giving up.
 * @returns The last sample taken.
 */
export async function canvasFingerprintChanged(
  page: Page,
  baseline: string,
  timeout = 5000
): Promise<string> {
  return waitForChange(page, () => canvasFingerprint(page), baseline, timeout);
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
      } catch (_) {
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

/**
 * Run `source` as a Blob worker in the page and resolve its first message.
 *
 * The worker-realm specs all need the same probe shape: the extension's Worker
 * wrapper only sees a worker that a page really constructs, so the code is
 * handed over as a Blob (the manifest declares no web_accessible_resources, so
 * a URL-loaded worker cannot be used) and the realm's own `postMessage` is
 * awaited. The worker is terminated on its first message and the wait is
 * bounded, so a wrapper that swallows the message fails the spec instead of
 * hanging it.
 * @param page - Target page.
 * @param source - The worker script text.
 * @returns The value the worker posted, or a rejection after 5 s.
 */
export async function runInWorker<T>(page: Page, source: string): Promise<T> {
  const data = await page.evaluate(
    (code) =>
      new Promise((resolve, reject) => {
        const worker = new Worker(
          URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
        );
        worker.onmessage = (event) => {
          worker.terminate();
          resolve(event.data);
        };
        setTimeout(() => reject(new Error('worker did not answer')), 5000);
      }),
    source
  );
  return data as T;
}

/**
 * The popup shell's scroll and client heights plus the document height.
 *
 * The popup is documented as 380x600 without scrolling, so two specs measure
 * the same three numbers against that contract: `.shell` is the scroll
 * container (a clipped tail shows up as `scroll > client`) and the document
 * must not grow past the 600px window Chrome clips it at.
 * @param popup - The open popup page.
 * @returns The shell's `scrollHeight`/`clientHeight` and the document's.
 */
export async function popupShellMetrics(
  popup: Page
): Promise<{ scroll: number; client: number; doc: number }> {
  return popup.evaluate(() => {
    const node = document.querySelector('.shell')!;
    return {
      scroll: node.scrollHeight,
      client: node.clientHeight,
      doc: document.documentElement.scrollHeight,
    };
  });
}

/**
 * Read the rotation record the worker writes, as the storage contract in
 * AGENTS.md §6 defines it.
 *
 * Both reads in the rotation spec are the same two fields of
 * `ss_rotation_info` (the profile-wide counter and its timestamp), so the
 * shape is coerced in one place; a hand-edited string cannot leak in here any
 * more than it can in the worker's own writer.
 * @param worker - The extension's background service worker.
 * @returns The rotation count and the last rotation timestamp.
 */
export async function readRotationInfo(
  worker: Worker
): Promise<{ count: number; lastRotation: string | null }> {
  return worker.evaluate(async () => {
    const stored = await chrome.storage.local.get<{
      ss_rotation_info?: { rotationCount?: number; lastRotation?: string };
    }>('ss_rotation_info');
    return {
      count: (stored.ss_rotation_info || {}).rotationCount || 0,
      lastRotation: (stored.ss_rotation_info || {}).lastRotation || null,
    };
  });
}
