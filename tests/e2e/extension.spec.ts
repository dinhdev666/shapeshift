// P5: Browser-level integration tests for ShapeShift.
//
// These tests load the unpacked extension (dist/) in Chromium and verify that
// the hooks actually *behave* rather than merely existing in the source. The
// extension is offline-only, so pages are served from route interception on
// fake origins: no network access and no test web server are required.
//
// Run with: npx playwright test --project=chromium-extension
import { test, expect } from './fixtures.js';
import {
  canvasFingerprint,
  canvasFingerprintChanged,
  openOrigin,
  reloadUnprotected,
  serveFramePage,
  setSiteEnabled,
  updateConfig,
  waitForFrame,
  waitForHooks,
} from './helpers.js';

test.describe('ShapeShift extension behavior', () => {
  // GATE-12: this used to assert only that the UA matched /Chrome\/\d+\.\d+\.\d+/,
  // which the REAL Chrome UA also matches - deleting the User-Agent hook left it
  // green. It now compares the same page with protection on and off, so it can
  // only pass if the hook actually rewrote the string: a spoofed value that
  // equals the un-spoofed one means no spoofing happened.
  // Header consistency: the User-Agent surface ships OFF, because the request headers
  // cannot follow the JavaScript values. This test pins BOTH directions: the
  // default must leave the real UA in place, and turning the toggle on must
  // actually rewrite it (so the hook cannot silently die while the default
  // assertion keeps passing).
  test('the User-Agent hook is off by default and rewrites the UA when enabled', async ({
    page,
    context,
  }) => {
    const origin = 'https://ua.test';
    await openOrigin(page, origin);
    const byDefault = await page.evaluate(() => ({
      ua: navigator.userAgent,
      platform: navigator.platform,
      brands: (navigator.userAgentData && navigator.userAgentData.brands) || [],
    }));
    expect(byDefault.ua).toMatch(/Chrome\/\d+\.\d+\.\d+/);
    expect(byDefault.ua).not.toMatch(/ss_/);

    // The un-spoofed baseline: the same origin with protection paused reports the
    // real values, so any difference below is the hook's doing and nothing else.
    await setSiteEnabled(context, origin, false);
    await reloadUnprotected(page);
    const real = await page.evaluate(() => ({
      ua: navigator.userAgent,
      appVersion: navigator.appVersion,
      platform: navigator.platform,
      brands: (navigator.userAgentData && navigator.userAgentData.brands) || [],
    }));
    expect(real.ua).toMatch(/Chrome\/\d+\.\d+\.\d+/);
    expect(
      [byDefault.ua, byDefault.platform, JSON.stringify(byDefault.brands)],
      'the User-Agent surface is off by default, so the page must report the ' +
        'same values as an unprotected page'
    ).toEqual([real.ua, real.platform, JSON.stringify(real.brands)]);

    // Now turn it back on: the hook must rewrite all four fields it owns.
    await setSiteEnabled(context, origin, true);
    await updateConfig(context, { enableUserAgentProtection: true });
    await openOrigin(page, origin);
    await waitForHooks(page);
    const spoofed = await page.evaluate(() => ({
      ua: navigator.userAgent,
      appVersion: navigator.appVersion,
      platform: navigator.platform,
      brands: (navigator.userAgentData && navigator.userAgentData.brands) || [],
    }));
    expect(spoofed.ua).toMatch(/Chrome\/\d+\.\d+\.\d+/);
    expect(spoofed.ua).not.toMatch(/ss_/);
    // appVersion is the UA minus the leading "Mozilla/" token; a hook that only
    // patched userAgent would leave the two disagreeing.
    expect(spoofed.appVersion).toContain(spoofed.ua.replace(/^Mozilla\//, ''));
    expect(
      [spoofed.appVersion, spoofed.platform, JSON.stringify(spoofed.brands)],
      'an enabled User-Agent surface must differ from the real values - if these ' +
        'match, the hook did not run'
    ).not.toEqual([
      real.appVersion,
      real.platform,
      JSON.stringify(real.brands),
    ]);
  });

  test('same origin yields stable spoofed values across reloads', async ({
    page,
  }) => {
    await openOrigin(page, 'https://stable.test');
    await waitForHooks(page, 10000);
    const first = await canvasFingerprint(page);
    await page.reload();
    await waitForHooks(page, 10000);
    const second = await canvasFingerprint(page);
    // Same origin + same salt + same generation = same data URL.
    expect(first).toBe(second);
  });

  test('different origins yield different spoofed values', async ({
    context,
  }) => {
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    await openOrigin(pageA, 'https://origin-a.test');
    await openOrigin(pageB, 'https://origin-b.test');
    const ssA = await canvasFingerprint(pageA);
    const ssB = await canvasFingerprint(pageB);
    expect(ssA).not.toBe(ssB);
    await pageA.close();
    await pageB.close();
  });

  // IP-60: this used to assert only that `toDataURL.toString()` contained
  // '[native code]' - a condition a REAL, unpatched browser satisfies, so
  // deleting every canvas patch left it green. The shape is still pinned (a
  // replacement that leaks its source is its own oracle), but the test now also
  // takes the paused baseline and requires the patched page to report a
  // DIFFERENT canvas value: that is the half only the hook can produce.
  //
  // Order matters here. Absence of an origin in `ss_site_settings` means
  // protection is ON, so the first read is the PATCHED value and the paused read
  // is the baseline. Both steps are proved rather than assumed: the paused read
  // must differ from the patched one (otherwise the pause never reached the
  // document and the comparison below would run the hook against itself), it
  // must be stable across two samples, and re-enabling must bring back exactly
  // the value this profile produced before - the noise is deterministic per
  // (salt, origin), so a hook that ran but derived a different stream passes the
  // inequality and fails the equality.
  test('patched methods keep a native toString shape and change the value', async ({
    page,
    context,
  }) => {
    const origin = 'https://to-string.test';
    await openOrigin(page, origin);

    const patched = await canvasFingerprint(page);
    const patchedShape = await page.evaluate(() =>
      (HTMLCanvasElement.prototype.toDataURL.toString() || '').includes(
        '[native code]'
      )
    );
    expect(
      patchedShape,
      'a patched toDataURL must keep the native source shape'
    ).toBe(true);

    // The paused read is the baseline, and it has to PROVE it is the paused
    // read. The canvas noise is deterministic per (salt, origin), so a document
    // that read the pre-pause config answers the same value as `patched`; the
    // poll reports that instead of silently comparing the hook with itself,
    // which is how this test used to fail for a reason that said nothing about
    // the hook.
    await setSiteEnabled(context, origin, false);
    await page.reload();
    await page.waitForLoadState('load');
    const unprotected = await canvasFingerprintChanged(page, patched, 10000);
    expect(
      unprotected,
      'the pause never reached the document: the paused read still equals the ' +
        'patched value, so the baseline is not a baseline'
    ).not.toBe(patched);
    // A paused origin must report the same value twice: the baseline is the
    // real device, not a drifting sample.
    expect(await canvasFingerprint(page)).toBe(unprotected);

    await setSiteEnabled(context, origin, true);
    await page.reload();
    await waitForHooks(page, 10000);
    // The read is a bounded poll, not a single sample: the frame can evaluate its
    // first `toDataURL` before the enabled state is observable to it, and
    // `__ssHooksReady` only proves the MAIN hooks ran - not that the config they
    // read was the enabled one. A hook that never applies still fails, after the
    // timeout, on the last sample.
    expect(
      await canvasFingerprintChanged(page, unprotected),
      'an enabled canvas surface must change the value - if this equals the ' +
        'unprotected read, the hook did not run'
    ).not.toBe(unprotected);
    // Same salt, same origin, same drawing: the enabled value is the one this
    // profile produced before the pause. A hook that ran but derived a different
    // stream passes the inequality above and fails here.
    expect(await canvasFingerprint(page)).toBe(patched);
  });

  // P2 (native shape): a native WebIDL operation or accessor is NOT a
  // constructor. Every replacement this extension installs used to be a
  // `function` expression, so this loop answered "hooked" on a clean profile's
  // worth of native state without reading one spoofed value:
  //   'prototype' in Object.getOwnPropertyDescriptor(Navigator.prototype, k).get
  // The list of members below is exactly the page-reachable surface the
  // injector patches; each must report the shape a real browser reports, while
  // the constructors a page legitimately constructs (Worker, RTCPeerConnection,
  // Intl) must keep theirs.
  test('patched members are not constructible, real constructors stay constructible', async ({
    page,
  }) => {
    await openOrigin(page, 'https://native-shape.test');
    const seen = await page.evaluate(() => {
      const constructible = (fn) => {
        try {
          return Object.prototype.hasOwnProperty.call(fn, 'prototype');
        } catch (_) {
          return 'threw';
        }
      };
      const offenders = [];
      const scan = (label, obj) => {
        let target = obj;
        for (
          let depth = 0;
          target && depth < 2;
          depth++, target = Object.getPrototypeOf(target)
        ) {
          if (target === Object.prototype) break;
          for (const key of Object.getOwnPropertyNames(target)) {
            // `constructor` is a real constructor on a clean browser too.
            if (key === 'constructor') continue;
            const desc = Object.getOwnPropertyDescriptor(target, key);
            if (!desc) continue;
            for (const slot of ['value', 'get', 'set']) {
              if (constructible(desc[slot]) === true)
                offenders.push(`${label}.${key}:${slot}`);
            }
          }
        }
      };
      const proto = (Ctor) =>
        typeof Ctor === 'function' ? Ctor.prototype : null;
      scan('Navigator', proto(Navigator));
      scan('Screen', proto(Screen));
      scan('ScreenOrientation', proto(ScreenOrientation));
      scan('CanvasRenderingContext2D', proto(CanvasRenderingContext2D));
      scan('WebGLRenderingContext', proto(WebGLRenderingContext));
      scan('AudioBuffer', proto(AudioBuffer));
      scan('Date', proto(Date));
      scan('Intl.DateTimeFormat', proto(Intl.DateTimeFormat));
      scan('Performance', proto(Performance));
      scan('VisualViewport', proto(window.VisualViewport));
      scan('EventTarget', proto(EventTarget));
      scan('Function', proto(Function));
      return {
        offenders,
        maskOwnProps: Object.getOwnPropertyNames(Function.prototype.toString)
          .sort()
          .join(','),
        maskHasPrototype: Object.prototype.hasOwnProperty.call(
          Function.prototype.toString,
          'prototype'
        ),
        workerConstructs: (() => {
          try {
            const w = new Worker(
              URL.createObjectURL(
                new Blob(['postMessage(1)'], { type: 'text/javascript' })
              )
            );
            w.terminate();
            return true;
          } catch (e) {
            return String(e.message);
          }
        })(),
        peerConnectionPrototype: typeof RTCPeerConnection.prototype,
        collatorPrototype: typeof Intl.Collator.prototype,
        // The chrome object used to be rewritten into a shape no real browser has
        // (`chrome.app`/`chrome.loadTimes`/`chrome.csi` replaced by own getters
        // returning undefined). Whatever those members are here must be the
        // browser's own descriptor, never an own accessor we installed.
        chromeOwnAccessors: ['app', 'loadTimes', 'csi', 'runtime'].filter(
          (key) => {
            const desc = window.chrome
              ? Object.getOwnPropertyDescriptor(window.chrome, key)
              : null;
            return !!(desc && typeof desc.get === 'function');
          }
        ),
      };
    });
    expect(
      seen.offenders,
      `constructible replacements: ${seen.offenders.join(', ')}`
    ).toEqual([]);
    expect(seen.maskHasPrototype).toBe(false);
    expect(seen.maskOwnProps).toBe('length,name');
    expect(seen.workerConstructs).toBe(true);
    expect(seen.peerConnectionPrototype).toBe('object');
    expect(seen.collatorPrototype).toBe('object');
    expect(seen.chromeOwnAccessors).toEqual([]);
  });

  // ORACLE-22: the persona zone is pinned to the host zone's own COUNTRY, so the
  // page's `Intl` zone, its Date zone label and the worker realm's copies must all
  // describe the same place. A VM suite cannot assert the label TEXT (each realm
  // there has its own native locale); this one runs both realms in the same
  // browser, so exact equality is the right invariant.
  test('the worker realm reports the same zone and a real Date label', async ({
    page,
  }) => {
    await openOrigin(page, 'https://zone-label.test');
    // The Worker wrapper is installed by the detection-resistance block near the
    // END of the injector's install, so a worker constructed before that point is
    // the raw one and reports the host's own zone label - a race, not a mismatch.
    await waitForHooks(page);
    const seen = await page.evaluate(async () => {
      const parts = (text) => {
        const match = /\(([^()]*)\)\s*$/.exec(text);
        return {
          offset: text.replace(/\([^()]*\)\s*$/, ''),
          label: match ? match[1] : null,
        };
      };
      const source = [
        'postMessage({',
        '  zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,',
        '  locale: new Intl.DateTimeFormat().resolvedOptions().locale,',
        '  date: new Date(0).toString()',
        '});',
      ].join(String.fromCharCode(10));
      const worker = new Worker(
        URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      );
      const fromWorker = await new Promise<{
        zone: string;
        locale: string;
        date: string;
      }>((resolve, reject) => {
        worker.onmessage = (event) => {
          worker.terminate();
          resolve(event.data);
        };
        setTimeout(() => reject(new Error('worker did not answer')), 5000);
      });
      return {
        pageZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
        pageParts: parts(new Date(0).toString()),
        worker: fromWorker,
        workerParts: parts(fromWorker.date),
      };
    });
    // The zone name is the one invariant that must hold across realms: the same
    // machine, the same answer. The label TEXT is deliberately NOT compared byte
    // for byte - Chromium prints a zone name in the browser UI locale on a page
    // and in the system locale inside a worker, so the two legitimately differ by
    // language (verified: `Indochina Time` beside `Giờ Đông Dương` for one zone,
    // with no extension involved). Comparing them would test Chromium's locale
    // plumbing, not this extension. The unit suite pins the substitution itself
    // (`scripts/tests/mainworld.ts` IMP-05), including that the page's label is
    // its persona zone's label.
    expect(seen.worker.zone, JSON.stringify(seen)).toBe(seen.pageZone);
    expect(seen.pageParts.offset, JSON.stringify(seen)).toBe(
      seen.workerParts.offset
    );
    for (const label of [seen.pageParts.label, seen.workerParts.label]) {
      expect(label, JSON.stringify(seen)).toBeTruthy();
      // "(GMT+08:00)" is what a build prints when it cannot name the zone; no
      // real machine prints that for its own zone, so it would be its own oracle.
      expect(label, JSON.stringify(seen)).not.toMatch(/^GMT[+-]/);
    }
  });

  // The worker realm is a separate realm with its own Function.prototype, so the
  // shape rules have to hold there too - and with the User-Agent surface off by
  // default, the shim must leave the realm's native accessors alone instead of
  // redeclaring them with the same host value.
  test('the worker realm keeps native shapes and mirrors only spoofed surfaces', async ({
    page,
  }) => {
    await openOrigin(page, 'https://worker-shape.test');
    const seen = await page.evaluate(async () => {
      const source = [
        'var out = {',
        '  maskOwnProps: Object.getOwnPropertyNames(Function.prototype.toString).sort().join(","),',
        '  offenders: []',
        '};',
        'var N = Object.getPrototypeOf(navigator) || navigator;',
        'var scan = function (label, obj) {',
        '  if (!obj) return;',
        '  var names = Object.getOwnPropertyNames(obj);',
        '  for (var i = 0; i < names.length; i++) {',
        '    if (names[i] === "constructor") continue;',
        '    var d = Object.getOwnPropertyDescriptor(obj, names[i]);',
        '    if (!d) continue;',
        '    ["value", "get", "set"].forEach(function (slot) {',
        '      var fn = d[slot];',
        '      if (typeof fn === "function" && Object.prototype.hasOwnProperty.call(fn, "prototype")) {',
        '        out.offenders.push(label + "." + names[i] + ":" + slot);',
        '      }',
        '    });',
        '  }',
        '};',
        'scan("WorkerNavigator", N);',
        'scan("Date", Date.prototype);',
        'scan("Intl.DateTimeFormat", Intl.DateTimeFormat.prototype);',
        'out.ua = navigator.userAgent;',
        'out.platform = navigator.platform;',
        'postMessage(out);',
      ].join(String.fromCharCode(10));
      const worker = new Worker(
        URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
      );
      return await new Promise<{
        maskOwnProps: string;
        offenders: string[];
        ua: string;
        platform: string;
      }>((resolve, reject) => {
        worker.onmessage = (event) => {
          worker.terminate();
          resolve(event.data);
        };
        setTimeout(() => reject(new Error('worker did not answer')), 5000);
      });
    });
    expect(seen.maskOwnProps).toBe('length,name');
    expect(
      seen.offenders,
      `constructible worker replacements: ${seen.offenders.join(', ')}`
    ).toEqual([]);
    // The User-Agent surface is off by default, so the realm reports the host's
    // own string - the same one the request header carries.
    const pageUa = await page.evaluate(() => navigator.userAgent);
    expect(seen.ua).toBe(pageUa);
  });

  // Round 6 (C + D + E): a patched surface must not leave page-visible traces.
  // Each of these lists is empty on an unpatched Chromium, so a single
  // `Object.getOwnPropertyNames(...).length` check is enough to detect a naive
  // extension - and the patched methods must still print a native shape.
  test('patched objects keep empty own-property lists', async ({ page }) => {
    await openOrigin(page, 'https://own-props.test');
    const seen = await page.evaluate(() => {
      const own = (obj) => (obj ? Object.getOwnPropertyNames(obj) : []);
      const connection = navigator.connection || navigator.mozConnection;
      return {
        navigator: own(navigator),
        performance: own(performance),
        mediaDevices: own(navigator.mediaDevices),
        permissions: own(navigator.permissions),
        storage: own(navigator.storage),
        connection: own(connection),
        peerConnection:
          typeof RTCPeerConnection === 'function'
            ? own(new RTCPeerConnection())
            : [],
      };
    });
    for (const [name, keys] of Object.entries(seen)) {
      expect(
        keys,
        `${name} carries own properties: ${keys.join(', ')}`
      ).toEqual([]);
    }
  });

  test('patched methods report their own name and a native toString', async ({
    page,
  }) => {
    await openOrigin(page, 'https://method-name.test');
    const shape = await page.evaluate(() => ({
      gamepadsName: navigator.getGamepads && navigator.getGamepads.name,
      gamepadsText: navigator.getGamepads && navigator.getGamepads.toString(),
      imageDataName: CanvasRenderingContext2D.prototype.getImageData.name,
      imageDataText: CanvasRenderingContext2D.prototype.getImageData.toString(),
    }));
    expect(shape.gamepadsName).toBe('getGamepads');
    expect(shape.imageDataName).toBe('getImageData');
    expect(shape.gamepadsText).toBe('function getGamepads() { [native code] }');
    expect(shape.imageDataText).toBe(
      'function getImageData() { [native code] }'
    );
  });

  test('measureText and canvas bitmaps keep native shapes', async ({
    page,
  }) => {
    await openOrigin(page, 'https://metrics.test');
    const result = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 20;
      canvas.height = 20;
      const ctx = canvas.getContext('2d');
      const metrics = ctx.measureText('ShapeShift');
      return {
        metricKeys: Object.getOwnPropertyNames(metrics),
        isTextMetrics: metrics instanceof TextMetrics,
      };
    });
    expect(result.metricKeys).toEqual([]);
    expect(result.isTextMetrics).toBe(true);
  });

  // IMP-01: the manifest used to declare no `all_frames`, so a single
  // `<iframe>` read the real device - the hook installation was invisible to it.
  // The check is a comparison against the TOP frame, whose spoofing the tests
  // above already pin: a frame that ran no hooks reports the host values and
  // therefore disagrees with its own parent.
  //
  // BUG-16/BUG-17: the srcdoc and about:blank frames are the interesting half.
  // Chromium does not inject a `world: "MAIN"` content script into a document
  // with an opaque origin, so those frames used to read the real device while
  // reporting `location.origin === 'null'`; the ISOLATED bootstrap now asks the
  // worker to inject, and the worker's executeScript can reach them.
  //
  // The two halves must stay mutually exclusive. Declaring
  // `match_about_blank`/`match_origin_as_fallback` on the MAIN entry would make
  // Chromium inject the injector into those frames ITSELF as well, and the two
  // copies are separate evaluations with separate closures: the second one
  // re-reads an already-spoofed `navigator.hardwareConcurrency`, applies the
  // `CORE_STEPS` offset a second time and reports a core count one step away
  // from its own parent. That is why every frame below is compared exactly, and
  // why `scripts/tests/rotation.ts` pins the manifest to exactly one injector
  // per frame kind.
  test('subframes inherit the top frame persona', async ({ page, context }) => {
    const origin = 'https://frames.test';
    const otherOrigin = 'https://frames-other.test';
    const parentHtml = [
      '<!doctype html><html><body><p>parent</p>',
      '<iframe id="same" src="/frame.html"></iframe>',
      `<iframe id="cross" src="${otherOrigin}/frame.html"></iframe>`,
      '<iframe id="blank" src="about:blank"></iframe>',
      '<iframe id="srcdoc" srcdoc="<p>srcdoc</p>"></iframe>',
      '</body></html>',
    ].join('');
    await serveFramePage(page, [origin, otherOrigin], parentHtml);
    await page.goto(`${origin}/index.html`);
    await waitForHooks(page);

    const snapshot = () => {
      return {
        userAgent: navigator.userAgent,
        languages: Array.prototype.slice.call(navigator.languages),
        hardwareConcurrency: navigator.hardwareConcurrency,
        ownProperties: Object.getOwnPropertyNames(navigator).length,
        platform: navigator.platform,
        uaPlatform:
          (navigator.userAgentData && navigator.userAgentData.platform) || null,
        zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
        screen: [screen.width, screen.height, devicePixelRatio].join('x'),
      };
    };

    // A cross-origin frame is seeded on its OWN origin, so it must match a
    // top-level document at that origin rather than its parent. Sampling that
    // separately is what separates "hooks installed" from "hooks installed with
    // the parent's identity", which is the bug this test exists for.
    const sibling = await context.newPage();
    await serveFramePage(sibling, [otherOrigin], parentHtml);
    await sibling.goto(`${otherOrigin}/index.html`);
    await waitForHooks(sibling);
    const otherTop = await sibling.evaluate(snapshot);
    await sibling.close();

    const top = await page.evaluate(snapshot);
    const childFrames = page.frames().filter((f) => f !== page.mainFrame());
    expect(childFrames.length).toBe(4);

    for (const frame of childFrames) {
      // A frame that ran no hooks never sets this, so the wait also fails fast
      // when the manifest stops matching subframes again.
      await waitForHooks(frame);
      const child = await frame.evaluate(snapshot);
      const expected = frame.url().startsWith(otherOrigin) ? otherTop : top;
      const where =
        'frame ' +
        (frame.url() || '(blank/srcdoc)') +
        ' expected ' +
        JSON.stringify(expected) +
        ' got ' +
        JSON.stringify(child);
      expect(child.userAgent, 'ua ' + where).toBe(expected.userAgent);
      expect(child.languages, 'languages ' + where).toEqual(expected.languages);
      expect(child.hardwareConcurrency, 'cores ' + where).toBe(
        expected.hardwareConcurrency
      );
      expect(child.ownProperties, 'ownProps ' + where).toBe(0);
    }
  });

  // README "When a site stops working": the popup switch pauses the origin in
  // the address bar, and a frame served from a DIFFERENT origin keeps its own
  // protection. That is the documented reason a third-party widget (a bot check,
  // a CAPTCHA, a payment frame) can still fail after the page around it is
  // paused, so it has to be pinned rather than merely described.
  //
  // The control is what makes this non-vacuous: the top frame must LOSE its
  // hooks when paused, otherwise the child "staying protected" would prove
  // nothing about the pause and everything about the pause never arriving.
  test('pausing an origin leaves a cross-origin frame on it protected', async ({
    page,
    context,
  }) => {
    const parentOrigin = 'https://pause-parent.test';
    const childOrigin = 'https://pause-child.test';
    const parentHtml = [
      '<!doctype html><html><body><p>parent</p>',
      `<iframe id="child" src="${childOrigin}/frame.html"></iframe>`,
      '</body></html>',
    ].join('');
    await serveFramePage(page, [parentOrigin, childOrigin], parentHtml);

    // `__ssHooksReady` is published by the MAIN world only while debug logging
    // is on, which tests/e2e/fixtures.ts sets from the service worker. It is the
    // one signal that distinguishes "no hooks ran" from "hooks ran and happened
    // to agree with the host".
    const installState = () => ({
      hooksReady: window.__ssHooksReady === true,
      userAgent: navigator.userAgent,
      cores: navigator.hardwareConcurrency,
      screen: [screen.width, screen.height, devicePixelRatio].join('x'),
    });
    const childFrame = () =>
      page.frames().find((frame) => frame.url().startsWith(childOrigin));

    await page.goto(`${parentOrigin}/index.html`);
    await waitForHooks(page);
    await waitForHooks(childFrame());

    const parentBefore = await page.evaluate(installState);
    const childBefore = await childFrame().evaluate(installState);
    expect(childBefore.hooksReady, 'the cross-origin frame ran no hooks').toBe(
      true
    );

    // Pause the origin in the address bar only.
    await setSiteEnabled(context, parentOrigin, false);
    await page.reload();
    await page.waitForLoadState('load');

    // Control: the pause reached the top frame.
    const parentAfter = await page.evaluate(installState);
    expect(
      parentAfter.hooksReady,
      'the pause never reached the top frame: ' +
        JSON.stringify({ before: parentBefore, after: parentAfter })
    ).toBe(false);

    // The reload replaced the child frame with a fresh document whose hooks
    // install asynchronously. Waiting for the new frame and then for ITS
    // readiness is what makes the comparison below a statement about protection
    // rather than about how fast the runner booted the iframe: a child that is
    // still booting reports the real device and `hooksReady: false`, which is
    // indistinguishable from a child that lost its protection.
    const refreshedChild = await waitForFrame(page, childOrigin);
    await waitForHooks(refreshedChild);

    // The cross-origin frame is a separate entry and must be untouched.
    const childAfter = await refreshedChild.evaluate(installState);
    expect(
      childAfter,
      'pausing the parent origin changed the cross-origin frame'
    ).toEqual(childBefore);
  });

  // GATE-12: `spoofed` could be empty (headless Chromium reports no media
  // devices, or only the '' placeholder id), and the loop over an empty array
  // passed. The list must be non-empty, every real id must be replaced, and the
  // same page with protection off must show the untouched ids.
  //
  // The shape asserted here is the NATIVE one: a real MediaDeviceInfo.deviceId is
  // a 43-character unpadded base64url string. The old 'ss-'-prefixed 8-hex id was
  // itself the oracle (one `startsWith('ss-')` named the extension), so a spec
  // that pinned the prefix would pin the leak.
  // Chromium builds differ: the id is either 43 characters of unpadded
  // base64url (SHA-256 encoded) or 64 hex characters. The spoofed ids must land
  // in one of the real shapes - the point of the check is that the extension
  // marker is gone and the length is native, not that every build agrees.
  const NATIVE_ID = /^(?:[A-Za-z0-9_-]{43}|[0-9a-f]{64})$/;
  test('enumerateDevices returns native-shaped device ids', async ({
    page,
    context,
  }) => {
    const origin = 'https://devices.test';
    const readIds = () =>
      page.evaluate(async () => {
        if (
          !navigator.mediaDevices ||
          !navigator.mediaDevices.enumerateDevices
        ) {
          return [];
        }
        const devices = await navigator.mediaDevices.enumerateDevices();
        return devices.map((device) => device.deviceId);
      });
    await openOrigin(page, origin);
    const spoofed = (await readIds()).filter(
      (id) => id !== 'default' && id !== 'communications' && id !== ''
    );
    expect(
      spoofed.length,
      'no media device was reported, so the shape assertion cannot fail ' +
        '(tests/e2e/fixtures.js launches with --use-fake-device-for-media-stream)'
    ).toBeGreaterThan(0);
    for (const id of spoofed) {
      expect(id).toMatch(NATIVE_ID);
      expect(id).not.toMatch(/^ss/);
    }

    await setSiteEnabled(context, origin, false);
    await reloadUnprotected(page);
    const real = (await readIds()).filter(
      (id) => id !== 'default' && id !== 'communications' && id !== ''
    );
    expect(real.length).toBeGreaterThan(0);
    // The real ids keep their native shape too - so the comparison that proves
    // the hook ran is inequality, not shape.
    for (const id of real) expect(id).toMatch(NATIVE_ID);
    expect(spoofed.join(',')).not.toBe(real.join(','));
  });
});
