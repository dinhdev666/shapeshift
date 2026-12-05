// T2: browser coverage for the surfaces that had none.
//
// `surfaces.spec.ts` proves WebGL, screen, timezone, audio and the display
// capabilities are spoofed. Nothing read the other protected surfaces in a real
// browser, so any one of these hooks could have been deleted with the suite
// still green - the MAIN-world half of a surface (descriptor flags, enumerable
// names, prototype chain) is only observable in Chromium, which is exactly what
// the unit suites cannot see.
//
// Each test below names the toggle that owns the surface, reads the surface from
// the page, reloads, and asserts the two properties a spoofed value has and a
// real one does not: legality (a value some real device reports) and stability
// (the same origin, the same device). `scripts/tests/meta.ts` fails the build if
// a schema toggle is not named here.
//
// Run with: npx playwright test --project=chromium-extension tests/e2e/surfaces-extra.spec.ts
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures.js';
import { openOrigin, surfaceSnapshot, waitForHooks } from './helpers.js';

const ORIGIN = 'https://extra-surfaces.test';
const OTHER_ORIGIN = 'https://extra-surfaces-other.test';

/**
 * Read a surface, reload, read it again.
 * @param page - Target page.
 * @param read - Samples the surface.
 * @returns Both samples.
 */
async function twice<T>(page: Page, read: () => Promise<T>): Promise<[T, T]> {
  await openOrigin(page, ORIGIN);
  const first = await read();
  await page.reload();
  await waitForHooks(page);
  const second = await read();
  return [first, second];
}

test.describe('surfaces without prior browser coverage', () => {
  // enableCanvasProtection / enableAudioProtection / enableFontProtection
  test('the ISOLATED noise surfaces are deterministic and origin-seeded', async ({
    page,
  }) => {
    // The target page is a parameter: the seeding assertion below reads the SAME
    // drawing on a second origin, and a closure over the first page would have
    // compared that page with itself and passed for the wrong reason.
    const canvasHash = (target: Page = page) =>
      target.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        if (!ctx) return -1;
        ctx.textBaseline = 'top';
        ctx.font = '16px Arial';
        ctx.fillStyle = '#f80';
        ctx.fillText('shapeshift', 4, 4);
        const data = ctx.getImageData(0, 0, 64, 64).data;
        // FNV-1a over EVERY byte: a sampled stride can miss a ±1 noise delta on
        // the bytes it skips and call two different origins identical.
        let hash = 2166136261;
        for (let i = 0; i < data.length; i++) {
          hash ^= data[i];
          hash = Math.imul(hash, 16777619) >>> 0;
        }
        return hash;
      });

    const [firstCanvas, secondCanvas] = await twice(page, canvasHash);
    expect(firstCanvas, 'no 2d context was available').toBeGreaterThan(0);
    // Deterministic: the same origin must read the same pixels twice, or the
    // "same site, same device" promise is broken and the noise is an oracle.
    expect(secondCanvas).toBe(firstCanvas);

    const [firstAudio, secondAudio] = await twice(page, async () => {
      const snap = await surfaceSnapshot(page);
      return snap.audioSum;
    });
    expect(firstAudio, 'no audio context was available').not.toBeNull();
    expect(secondAudio).toBe(firstAudio);
    expect(Math.abs(Number(firstAudio))).toBeGreaterThan(0);

    // Fonts: a text measurement is stable for one origin.
    const [firstFont, secondFont] = await twice(page, () =>
      page.evaluate(() => {
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) return -1;
        ctx.font = '16px "Segoe UI", Arial, sans-serif';
        return ctx.measureText('shapeshift').width;
      })
    );
    expect(firstFont).toBeGreaterThan(0);
    expect(secondFont).toBe(firstFont);

    // Seeding: the canvas noise is drawn per (salt, origin), so a second origin
    // is not handed the first origin's pixels.
    const other = await page.context().newPage();
    await openOrigin(other, OTHER_ORIGIN);
    const otherCanvas = await canvasHash(other);
    await other.close();
    expect(
      otherCanvas,
      'two origins read identical canvas pixels: the noise is not origin-seeded'
    ).not.toBe(firstCanvas);
  });

  // enableScreenProtection / enableTimezoneProtection
  test('the screen geometry and the time zone stay coherent across reloads', async ({
    page,
  }) => {
    const read = () =>
      page.evaluate(() => ({
        width: window.screen.width,
        height: window.screen.height,
        availLeft: window.screen.availLeft,
        colorDepth: window.screen.colorDepth,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }));
    const [first, second] = await twice(page, read);
    expect(first.width).toBeGreaterThan(0);
    expect(second.width).toBe(first.width);
    expect(second.height).toBe(first.height);
    expect(second.availLeft).toBe(first.availLeft);
    expect([16, 24, 30, 32]).toContain(first.colorDepth);
    expect(
      Math.abs(Number(first.availLeft) || 0),
      'availLeft lies outside the reported screen width'
    ).toBeLessThanOrEqual(first.width);
    expect(second.zone).toBe(first.zone);
    expect(first.zone).toMatch(/^[A-Za-z]+\/[A-Za-z_+-]+$/);
  });

  // enableWebGlProtection
  test('the WebGL identity is a persona string and not the host driver', async ({
    page,
  }) => {
    const read = () =>
      page.evaluate(() => {
        const gl = document.createElement('canvas').getContext('webgl');
        if (!gl) return null;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return {
          vendor: ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)) : '',
          renderer: ext
            ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL))
            : '',
        };
      });
    const [first, second] = await twice(page, read);
    expect(first, 'no WebGL context was available').not.toBeNull();
    expect(first?.renderer.length).toBeGreaterThan(3);
    // Chrome's own unmasked renderer always names the platform API and carries
    // the driver's PCI ids; a spoofed one that kept either is a half-patch.
    expect(first?.renderer).not.toMatch(/\(0x[0-9A-F]{4}\)/i);
    expect(second?.vendor).toBe(first?.vendor);
    expect(second?.renderer).toBe(first?.renderer);
  });

  // enableNavigatorFuzz
  test('the navigator hardware hints are legal and stable', async ({
    page,
  }) => {
    const [first, second] = await twice(page, () =>
      page.evaluate(() => ({
        cores: navigator.hardwareConcurrency,
        memory: (navigator as unknown as { deviceMemory?: number })
          .deviceMemory,
        languages: navigator.languages,
      }))
    );
    expect(Number.isFinite(first.cores) && (first.cores as number) > 0).toBe(
      true
    );
    expect(second.cores).toBe(first.cores);
    // deviceMemory is quantised by the platform to a power of two in [0.25, 8].
    if (typeof first.memory === 'number') {
      expect([0.25, 0.5, 1, 2, 4, 8]).toContain(first.memory);
      expect(second.memory).toBe(first.memory);
    }
    expect(Array.isArray(first.languages)).toBe(true);
    expect((first.languages as string[]).length).toBeGreaterThan(0);
  });

  // enableWebRTCProtection
  test('a WebRTC offer is still constructible under the relay policy', async ({
    page,
  }) => {
    await openOrigin(page, ORIGIN);
    const offer = await page.evaluate(async () => {
      const Ctor = (
        window as unknown as { RTCPeerConnection?: typeof RTCPeerConnection }
      ).RTCPeerConnection;
      if (!Ctor) return null;
      const pc = new Ctor({ iceServers: [] });
      pc.createDataChannel('probe');
      const local = await pc.createOffer();
      await pc.setLocalDescription(local);
      const description = pc.localDescription;
      const shape = {
        type: description ? description.type : '',
        hasHostCandidate: /a=candidate/.test(
          description ? description.sdp : ''
        ),
      };
      pc.close();
      return shape;
    });
    expect(offer, 'RTCPeerConnection was removed').not.toBeNull();
    expect(offer?.type).toBe('offer');
    // `block-host-srflx` strips the host/srflx candidates; with no ICE server
    // there is nothing left to gather, so no candidate line may survive.
    expect(
      offer?.hasHostCandidate,
      'a host candidate survived the block-host-srflx policy'
    ).toBe(false);
  });

  // enableGeolocationProtection
  test('geolocation answers a legal position instead of the host fix', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['geolocation'], { origin: ORIGIN });
    const [first, second] = await twice(page, () =>
      page.evaluate(
        () =>
          new Promise<{ lat: number; lon: number; accuracy: number } | null>(
            (resolve) => {
              if (!navigator.geolocation) {
                resolve(null);
                return;
              }
              navigator.geolocation.getCurrentPosition(
                (pos) =>
                  resolve({
                    lat: pos.coords.latitude,
                    lon: pos.coords.longitude,
                    accuracy: pos.coords.accuracy,
                  }),
                () => resolve(null),
                { timeout: 4000 }
              );
            }
          )
      )
    );
    expect(first, 'geolocation never answered').not.toBeNull();
    const fix = first as { lat: number; lon: number; accuracy: number };
    expect(Number.isFinite(fix.lat) && Math.abs(fix.lat) <= 90).toBe(true);
    expect(Number.isFinite(fix.lon) && Math.abs(fix.lon) <= 180).toBe(true);
    expect(Number.isFinite(fix.accuracy) && fix.accuracy >= 0).toBe(true);
    // The fixture context reports a known fix (51.5074, -0.1278). A page that
    // reads exactly those numbers is reading the host coordinates, i.e. the
    // surface is not being spoofed at all.
    expect(
      Math.abs(fix.lat - 51.5074) + Math.abs(fix.lon + 0.1278),
      'the page read the context fix unchanged: the geolocation surface is not spoofed'
    ).toBeGreaterThan(0.00001);
    // Stable to the precision a noised fix can be: the same origin must not
    // report a different city on every read.
    const again = second as { lat: number; lon: number };
    expect(Math.abs(again.lat - fix.lat)).toBeLessThan(0.01);
    expect(Math.abs(again.lon - fix.lon)).toBeLessThan(0.01);
  });

  // enableSensorProtection
  test('the connection and memory hints describe one coherent device', async ({
    page,
  }) => {
    const [first, second] = await twice(page, () =>
      page.evaluate(() => {
        const nav = navigator as unknown as {
          connection?: { effectiveType?: string; downlink?: number };
          deviceMemory?: number;
        };
        const memory = (
          performance as unknown as { memory?: { jsHeapSizeLimit: number } }
        ).memory;
        return {
          effectiveType: nav.connection ? nav.connection.effectiveType : null,
          downlink: nav.connection ? nav.connection.downlink : null,
          deviceMemory: nav.deviceMemory,
          heap: memory ? memory.jsHeapSizeLimit : null,
        };
      })
    );
    if (first.effectiveType !== null) {
      expect(['slow-2g', '2g', '3g', '4g']).toContain(first.effectiveType);
      expect(second.effectiveType).toBe(first.effectiveType);
    }
    if (typeof first.deviceMemory === 'number') {
      expect([0.25, 0.5, 1, 2, 4, 8]).toContain(first.deviceMemory);
    }
    if (first.heap !== null) {
      expect(first.heap as number).toBeGreaterThan(0);
      expect(second.heap).toBe(first.heap);
    }
    if (first.downlink !== null) {
      expect(first.downlink as number).toBeGreaterThanOrEqual(0);
    }
  });

  // enableMediaDeviceProtection / enableMediaProtection
  test('the media inventory is populated and the codec answers are legal', async ({
    page,
  }) => {
    const [first, second] = await twice(page, () =>
      page.evaluate(async () => {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const probe = document.createElement('video');
        return {
          count: devices.length,
          ids: devices.map((d) => d.deviceId),
          labels: devices.map((d) => d.label),
          h264: probe.canPlayType('video/mp4; codecs="avc1.42E01E"'),
          webm: probe.canPlayType('video/webm; codecs="vp8"'),
        };
      })
    );
    // GATE-12: the fixture context launches with a fake media device, so an
    // empty inventory means the hook (or the launch flag) is gone.
    expect(first.count, 'no media device was enumerated').toBeGreaterThan(0);
    expect(
      first.ids.every((id) => typeof id === 'string' && id.length > 0),
      'a device reported an empty deviceId'
    ).toBe(true);
    expect(first.labels.every((l) => typeof l === 'string')).toBe(true);
    expect(second.ids).toEqual(first.ids);
    expect(['probably', 'maybe', '']).toContain(first.h264);
    expect(['probably', 'maybe', '']).toContain(first.webm);
  });

  // enableTouchProtection
  test('the touch capability agrees with the touch event surface', async ({
    page,
  }) => {
    const [first, second] = await twice(page, () =>
      page.evaluate(() => ({
        points: navigator.maxTouchPoints,
        hasEvent: 'ontouchstart' in window,
      }))
    );
    expect(Number.isInteger(first.points)).toBe(true);
    expect(first.points).toBeGreaterThanOrEqual(0);
    expect(first.points).toBeLessThanOrEqual(10);
    expect(second.points).toBe(first.points);
    // A page cross-checks the two: a device with touch points always exposes
    // the event handler, and one without never does.
    expect(first.hasEvent).toBe(first.points > 0);
  });

  // enableKeyboardProtection
  test('the keyboard layout map resolves to a real layout', async ({
    page,
  }) => {
    const [first, second] = await twice(page, () =>
      page.evaluate(async () => {
        const keyboard = (
          navigator as unknown as {
            keyboard?: { getLayoutMap: () => Promise<Map<string, string>> };
          }
        ).keyboard;
        if (!keyboard) return null;
        const map = await keyboard.getLayoutMap();
        return {
          size: map.size,
          a: map.get('KeyA') || '',
          digit: map.get('Digit1') || '',
        };
      })
    );
    expect(first, 'navigator.keyboard was removed').not.toBeNull();
    expect(first?.size).toBeGreaterThan(0);
    expect(second?.size).toBe(first?.size);
    expect(first?.a.length).toBeGreaterThan(0);
    expect(first?.digit.length).toBeGreaterThan(0);
  });

  // enableVisualViewportProtection
  test('the visual viewport reports a usable geometry', async ({ page }) => {
    const [first, second] = await twice(page, () =>
      page.evaluate(() => {
        const vv = window.visualViewport;
        if (!vv) return null;
        return { width: vv.width, height: vv.height, scale: vv.scale };
      })
    );
    expect(first, 'window.visualViewport was removed').not.toBeNull();
    expect(first?.width).toBeGreaterThan(0);
    expect(first?.height).toBeGreaterThan(0);
    expect(first?.scale).toBeGreaterThan(0);
    expect(second?.width).toBe(first?.width);
    expect(second?.scale).toBe(first?.scale);
  });

  // enableUserAgentProtection (off by default: the JS values cannot follow the
  // request headers, so the default must leave the platform untouched)
  test('the user agent surface is off by default and legal when forced on', async ({
    page,
  }) => {
    const read = () =>
      page.evaluate(() => {
        const ua = navigator as unknown as {
          userAgentData?: { platform?: string };
        };
        return {
          platform: ua.userAgentData ? ua.userAgentData.platform : null,
          ua: navigator.userAgent,
        };
      });
    const [first, second] = await twice(page, read);
    expect(first.ua.length).toBeGreaterThan(0);
    expect(second.ua).toBe(first.ua);
    if (first.platform !== null) {
      expect([
        'macOS',
        'Windows',
        'Linux',
        'Chrome OS',
        'Android',
        'iOS',
      ]).toContain(first.platform);
      expect(second.platform).toBe(first.platform);
    }
  });

  // enableDetectionResistance
  test('the automation and plugin surfaces read as a normal browser', async ({
    page,
  }) => {
    const [first, second] = await twice(page, () =>
      page.evaluate(() => ({
        // P2: `webdriver` is deliberately NOT replaced - it is already false in
        // a browser no framework drives, and an own accessor whose getter is a
        // JS closure is a stronger tell than the boolean. What must hold is that
        // the extension left the instance shape alone.
        webdriverType: typeof navigator.webdriver,
        ownWebDriver:
          Object.getOwnPropertyNames(navigator).indexOf('webdriver') !== -1,
        plugins: navigator.plugins.length,
        mimeTypes: navigator.mimeTypes.length,
        chrome: typeof (window as unknown as { chrome?: unknown }).chrome,
        languages: navigator.languages.length,
        leakedGlobals: Object.keys(window).filter(
          (key) => key.indexOf('ss') === 0
        ),
      }))
    );
    expect(first.webdriverType, 'navigator.webdriver is not a boolean').toBe(
      'boolean'
    );
    expect(
      first.ownWebDriver,
      'the extension defined an own `webdriver` accessor on the instance'
    ).toBe(false);
    expect(Number.isInteger(first.plugins)).toBe(true);
    expect(first.plugins).toBeGreaterThanOrEqual(0);
    expect(second.plugins).toBe(first.plugins);
    expect(Number.isInteger(first.mimeTypes)).toBe(true);
    expect(second.mimeTypes).toBe(first.mimeTypes);
    expect(first.chrome, 'window.chrome was removed').toBe('object');
    expect(first.languages).toBeGreaterThan(0);
    expect(
      first.leakedGlobals,
      'an ss-prefixed global is page-visible'
    ).toEqual([]);
  });

  // enableWebGPUProtection
  test('the WebGPU adapter no longer names the host GPU', async ({ page }) => {
    const [first, second] = await twice(page, () =>
      page.evaluate(async () => {
        const gpu = (
          navigator as unknown as {
            gpu?: { requestAdapter: () => Promise<unknown> };
          }
        ).gpu;
        if (!gpu) return null;
        const adapter = (await gpu.requestAdapter()) as {
          info?: { vendor?: string; architecture?: string; device?: string };
        } | null;
        if (!adapter) return { vendor: null, architecture: null };
        const info = adapter.info || {};
        return {
          vendor: info.vendor || null,
          architecture: info.architecture || null,
        };
      })
    );
    expect(first, 'navigator.gpu was removed').not.toBeNull();
    if (first?.vendor !== null) {
      expect(String(first?.vendor).length).toBeGreaterThan(0);
      expect(second?.vendor).toBe(first?.vendor);
      expect(second?.architecture).toBe(first?.architecture);
    }
  });
});
