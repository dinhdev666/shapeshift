// Round 8 real-Chromium seams.
//
// The Node VM fixtures model these APIs with plain JS stand-ins, so they miss
// the brand checks, iterators, event dispatch and JSON hooks a real page
// observes. Each spec below drives the built extension in Chromium and asserts
// those native semantics, with an explicit skip when the browser or device does
// not expose the API at all.
//
// Run with: npx playwright test --project=chromium-extension tests/e2e/round8.spec.ts
import type { CDPSession, Page } from '@playwright/test';
import { test, expect } from './fixtures.js';
import {
  openOrigin,
  optionsUrl,
  updateConfig,
  waitForHooks,
} from './helpers.js';

type MatchMediaEventRecord = {
  kind: 'function' | 'object';
  thisIsList: boolean;
  thisIsObject: boolean;
  thisMatches: boolean | null;
  targetIsList: boolean;
  currentIsList: boolean;
  targetMatches: boolean | null;
  currentMatches: boolean | null;
  eventMatches: boolean;
  media: string;
};

type MatchMediaProbeState = {
  orList: MediaQueryList;
  changingList: MediaQueryList;
  events: MatchMediaEventRecord[];
  functionListener: (this: MediaQueryList, event: MediaQueryListEvent) => void;
  objectListener: {
    handleEvent(this: unknown, event: MediaQueryListEvent): void;
  };
};

type Round8Window = Window & { __ssRound8MatchMedia?: MatchMediaProbeState };

type GpuAdapterInfoLike = {
  [key: string]: unknown;
  vendor?: unknown;
  architecture?: unknown;
  device?: unknown;
  description?: unknown;
  isFallbackAdapter?: unknown;
  subgroupMinSize?: unknown;
  subgroupMaxSize?: unknown;
};

type GpuLike = {
  requestAdapter: () => Promise<{ info?: GpuAdapterInfoLike } | null>;
};

type UserAgentDataLike = {
  platform?: string;
  getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>>;
};

/**
 * Send one CDP emulation command, turning a missing capability into a skip.
 * @param cdp - The page's CDP session.
 * @param method - Emulation method to call.
 * @param params - Method parameters.
 */
async function emulateOrSkip(
  cdp: CDPSession,
  method: string,
  params: Record<string, unknown>
): Promise<void> {
  try {
    await cdp.send(method as never, params as never);
  } catch (error) {
    test.skip(true, `${method} unavailable: ${String(error)}`);
  }
}

/**
 * The native CSS answer to `(pointer: coarse)`, independent of matchMedia.
 *
 * CDP touch emulation drives the style engine but not the extension's
 * matchMedia proxy, so this marker proves the native state actually changed
 * while the page-visible answer stayed spoofed.
 * @param page - Protected page.
 * @returns The marker element's computed colour.
 */
async function pointerMarkerColour(page: Page): Promise<string> {
  return page.evaluate(() => {
    const marker = document.getElementById('ssRound8PointerProbe');
    return marker ? getComputedStyle(marker).color : '';
  });
}

test.describe('round 8 real-Chromium seams', () => {
  test('document.fonts iteration yields FontFace objects through every form', async ({
    page,
  }) => {
    const origin = 'https://round8-fonts.test';
    await openOrigin(page, origin);

    const result = await page.evaluate(() => {
      if (typeof FontFace !== 'function' || !document.fonts) {
        return { available: false as const };
      }
      const probes = [
        new FontFace('ShapeShiftProbeOne', 'local(Arial)'),
        new FontFace('ShapeShiftProbeTwo', 'local(Times New Roman)'),
      ];
      for (const face of probes) document.fonts.add(face);
      try {
        const summarize = (faces: FontFace[]) =>
          faces.map((face) => ({
            isFontFace: face instanceof FontFace,
            tag: Object.prototype.toString.call(face),
            family: face.family,
          }));
        const forOf: FontFace[] = [];
        for (const face of document.fonts) forOf.push(face);
        const spread = [...document.fonts];
        const from = Array.from(document.fonts);
        const iterator = document.fonts.values();
        const steps: Array<{
          isFontFace: boolean;
          tag: string;
          family: string;
        }> = [];
        let guard = 0;
        let step = iterator.next();
        while (!step.done && guard < 100) {
          const value = step.value;
          steps.push({
            isFontFace: value instanceof FontFace,
            tag: Object.prototype.toString.call(value),
            family: value.family,
          });
          guard += 1;
          step = iterator.next();
        }
        return {
          available: true as const,
          size: document.fonts.size,
          forOf: summarize(forOf),
          spread: summarize(spread),
          from: summarize(from),
          steps,
          finalDone: step.done,
          guard,
          selfIterable: iterator[Symbol.iterator]() === iterator,
        };
      } finally {
        for (const face of probes) document.fonts.delete(face);
      }
    });

    if (!result.available) {
      test.skip(true, 'FontFaceSet/FontFace is unavailable in this browser');
      return;
    }

    const probeFamilies = ['ShapeShiftProbeOne', 'ShapeShiftProbeTwo'];
    expect(result.size).toBeGreaterThanOrEqual(probeFamilies.length);

    const assertFaces = (
      label: string,
      items: Array<{ isFontFace: boolean; tag: string; family: string }>
    ) => {
      expect(
        items,
        `${label} returned a different count than the live set`
      ).toHaveLength(result.size);
      for (const item of items) {
        expect(item.isFontFace, `${label} returned a non-FontFace`).toBe(true);
        expect(item.tag, `${label} brand tag`).toBe('[object FontFace]');
        expect(probeFamilies).toContain(item.family);
      }
      const families = new Set(items.map((item) => item.family));
      for (const family of probeFamilies) {
        expect(families, `${label} omitted ${family}`).toContain(family);
      }
    };

    assertFaces('for...of', result.forOf);
    assertFaces('spread', result.spread);
    assertFaces('Array.from', result.from);
    assertFaces('iterator.next()', result.steps);
    expect(result.finalDone).toBe(true);
    expect(result.guard).toBe(result.size);
    expect(result.selfIterable).toBe(true);
  });

  test('matchMedia listeners receive the spoofed list and removal maps back', async ({
    page,
    context,
  }) => {
    const origin = 'https://round8-matchmedia.test';
    await openOrigin(page, origin);

    const orQuery = '(pointer: coarse), (pointer: fine)';
    const changingQuery = '(pointer: coarse), (hover: none)';
    const initial = await page.evaluate(
      ({ orQuery: orText, changingQuery: changingText }) => {
        const style = document.createElement('style');
        style.textContent =
          '@media (pointer: coarse) { #ssRound8PointerProbe { color: rgb(1, 2, 3); } }';
        document.head.appendChild(style);
        const marker = document.createElement('div');
        marker.id = 'ssRound8PointerProbe';
        document.body.appendChild(marker);

        const orList = window.matchMedia(orText);
        const changingList = window.matchMedia(changingText);
        const state: MatchMediaProbeState = {
          orList,
          changingList,
          events: [],
          functionListener: function () {},
          objectListener: { handleEvent() {} },
        };
        const capture = (
          kind: MatchMediaEventRecord['kind'],
          thisValue: unknown,
          event: MediaQueryListEvent
        ) => {
          const target = event.target as MediaQueryList | null;
          const current = event.currentTarget as MediaQueryList | null;
          state.events.push({
            kind,
            thisIsList: thisValue === changingList,
            thisIsObject: thisValue === state.objectListener,
            thisMatches:
              thisValue &&
              typeof (thisValue as MediaQueryList).matches === 'boolean'
                ? (thisValue as MediaQueryList).matches
                : null,
            targetIsList: event.target === changingList,
            currentIsList: event.currentTarget === changingList,
            targetMatches: target ? target.matches : null,
            currentMatches: current ? current.matches : null,
            eventMatches: event.matches,
            media: event.media,
          });
        };
        state.functionListener = function (this: MediaQueryList, event) {
          capture('function', this, event);
        };
        state.objectListener = {
          handleEvent(this: unknown, event) {
            capture('object', this, event);
          },
        };
        changingList.addEventListener('change', state.functionListener);
        changingList.addEventListener('change', state.objectListener);
        (window as Round8Window).__ssRound8MatchMedia = state;
        return {
          orMatches: orList.matches,
          changingMatches: changingList.matches,
          coarse: window.matchMedia('(pointer: coarse)').matches,
          fine: window.matchMedia('(pointer: fine)').matches,
          hoverNone: window.matchMedia('(hover: none)').matches,
          markerColour: getComputedStyle(marker).color,
        };
      },
      { orQuery, changingQuery }
    );

    expect(
      initial.orMatches,
      'OR query should be true for a desktop persona'
    ).toBe(true);
    expect(initial.coarse).toBe(false);
    expect(initial.fine).toBe(true);
    expect(initial.hoverNone).toBe(false);
    expect(initial.changingMatches).toBe(false);
    expect(initial.markerColour).not.toBe('rgb(1, 2, 3)');

    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 5,
    });

    // The native CSS engine now sees a coarse pointer. Wait for that state and
    // for both wrapped listeners to receive the real MediaQueryList change.
    await expect
      .poll(() => pointerMarkerColour(page), { timeout: 5000 })
      .toBe('rgb(1, 2, 3)');
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as Round8Window).__ssRound8MatchMedia?.events.length ?? 0
          ),
        { timeout: 5000 }
      )
      .toBe(2);

    const afterTouch = await page.evaluate(
      ({ orQuery: orText }) => {
        const state = (window as Round8Window).__ssRound8MatchMedia!;
        return {
          events: state.events.slice(),
          orMatches: window.matchMedia(orText).matches,
          changingMatches: state.changingList.matches,
          coarse: window.matchMedia('(pointer: coarse)').matches,
          fine: window.matchMedia('(pointer: fine)').matches,
          hoverNone: window.matchMedia('(hover: none)').matches,
        };
      },
      { orQuery }
    );

    // Native coarse is true (the marker says so), but the desktop persona keeps
    // every page-visible answer on the spoofed side.
    expect(afterTouch.coarse).toBe(false);
    expect(afterTouch.fine).toBe(true);
    expect(afterTouch.hoverNone).toBe(false);
    expect(afterTouch.changingMatches).toBe(false);
    expect(afterTouch.orMatches).toBe(true);
    expect(afterTouch.events.map((event) => event.kind).sort()).toEqual([
      'function',
      'object',
    ]);
    for (const event of afterTouch.events) {
      if (event.kind === 'function') {
        expect(event.thisIsList, 'function listener this binding').toBe(true);
        expect(event.thisIsObject).toBe(false);
        expect(event.thisMatches, 'function listener this.matches').toBe(false);
      } else {
        // EventListener objects keep their own `this` by design; the wrapped
        // event is what carries the spoofed list/matches.
        expect(event.thisIsList).toBe(false);
        expect(event.thisIsObject, 'object listener this binding').toBe(true);
        expect(event.thisMatches).toBeNull();
      }
      expect(event.targetIsList, `${event.kind} event.target`).toBe(true);
      expect(event.currentIsList, `${event.kind} event.currentTarget`).toBe(
        true
      );
      expect(event.targetMatches, `${event.kind} target.matches`).toBe(false);
      expect(event.currentMatches, `${event.kind} currentTarget.matches`).toBe(
        false
      );
      expect(event.eventMatches, `${event.kind} event.matches`).toBe(false);
      expect(event.media).toBe(changingQuery);
    }
    const functionEvent = afterTouch.events.find(
      (event) => event.kind === 'function'
    );
    const objectEvent = afterTouch.events.find(
      (event) => event.kind === 'object'
    );
    expect(functionEvent?.thisIsObject).toBe(false);
    expect(
      objectEvent?.thisIsObject,
      'handleEvent this is the listener object'
    ).toBe(true);

    // Remove only the function listener: the next change delivered by the
    // native list must reach the object listener alone, proving the function
    // wrapper was mapped back.
    await page.evaluate(() => {
      const state = (window as Round8Window).__ssRound8MatchMedia!;
      state.changingList.removeEventListener('change', state.functionListener);
      state.events.length = 0;
    });
    // Removing the function wrapper has to leave the object wrapper mapped to
    // its native registration. Dispatch through the native MediaQueryList
    // rather than relying on a second CDP touch transition: Chromium on Linux
    // updates the CSS media state when touch emulation is disabled but does not
    // reliably emit a change event for this comma-OR list.
    await page.evaluate(() => {
      const state = (window as Round8Window).__ssRound8MatchMedia!;
      state.changingList.dispatchEvent(new Event('change'));
    });
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as Round8Window).__ssRound8MatchMedia?.events.length ?? 0
          ),
        { timeout: 5000 }
      )
      .toBeGreaterThanOrEqual(1);
    const afterFunctionRemoval = await page.evaluate(() =>
      (window as Round8Window).__ssRound8MatchMedia!.events.slice()
    );
    expect(
      afterFunctionRemoval.map((event) => event.kind),
      'the removed function listener still fired'
    ).toEqual(['object']);
    expect(afterFunctionRemoval[0].thisIsObject).toBe(true);
    expect(afterFunctionRemoval[0].thisMatches).toBeNull();
    expect(afterFunctionRemoval[0].targetMatches).toBe(false);
    expect(afterFunctionRemoval[0].currentMatches).toBe(false);
    expect(afterFunctionRemoval[0].eventMatches).toBe(false);

    // Remove the object listener too: a further native dispatch must deliver
    // nothing to either registration.
    await page.evaluate(() => {
      const state = (window as Round8Window).__ssRound8MatchMedia!;
      state.changingList.removeEventListener('change', state.objectListener);
      state.events.length = 0;
      state.changingList.dispatchEvent(new Event('change'));
    });
    await page.waitForTimeout(150);
    const afterObjectRemoval = await page.evaluate(
      () => (window as Round8Window).__ssRound8MatchMedia!.events.length
    );
    expect(afterObjectRemoval, 'a removed listener still fired').toBe(0);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });

  test('AudioBuffer write methods and channel copies never expose raw samples', async ({
    page,
  }) => {
    const origin = 'https://round8-audio.test';
    await openOrigin(page, origin);

    const result = await page.evaluate(async () => {
      const Offline =
        window.OfflineAudioContext || window.webkitOfflineAudioContext || null;
      if (
        typeof Offline !== 'function' ||
        typeof AudioBuffer !== 'function' ||
        !AudioBuffer.prototype.getChannelData
      ) {
        return { available: false as const };
      }

      const context = new Offline(1, 32, 44100);
      const fresh = () => context.createBuffer(1, 32, 44100);
      const f32 = Math.fround;
      const baselineBuffer = fresh();
      const baseline = Array.from(baselineBuffer.getChannelData(0));
      const baselineHasNoise = baseline.some((value) => value !== 0);

      // Identity and WebIDL channel-key coercion: "0" and 0 name one view and
      // share its write bitmap.
      const keyed = fresh();
      const keyedNumeric = keyed.getChannelData(0);
      const keyedString = keyed.getChannelData('0' as unknown as number);
      keyedNumeric[3] = 0.25;
      const keyedResult = {
        numericIdentity: keyed.getChannelData(0) === keyedNumeric,
        stringIdentity: keyedString === keyedNumeric,
        numericRead: keyedNumeric[3],
        stringRead: keyedString[3],
      };

      // A no-op copyWithin must leave the noised view untouched; the old path
      // marked the whole channel written and returned the raw zeros.
      const copyBuffer = fresh();
      const copyView = copyBuffer.getChannelData(0);
      const copyBefore = Array.from(copyView);
      copyView.copyWithin(0, 0, 0);
      const copyAfter = Array.from(copyView);

      // reverse() reorders the noised samples, not the raw backing store.
      const reverseBuffer = fresh();
      const reverseView = reverseBuffer.getChannelData(0);
      const reverseBefore = Array.from(reverseView);
      reverseView.reverse();
      const reverseAfter = Array.from(reverseView);

      // sort() must use the noised values numerically.
      const sortBuffer = fresh();
      const sortView = sortBuffer.getChannelData(0);
      const sortBefore = Array.from(sortView);
      sortView.sort();
      const sortAfter = Array.from(sortView);

      // Negative fill bounds are relative to the end and must mark exactly the
      // filled range as written, so filled samples read back exact values.
      const fillStartBuffer = fresh();
      const fillStartView = fillStartBuffer.getChannelData(0);
      fillStartView.fill(0.1, -8);
      const fillStartAfter = Array.from(fillStartView);

      const fillEndBuffer = fresh();
      const fillEndView = fillEndBuffer.getChannelData(0);
      fillEndView.fill(0.2, 0, -24);
      const fillEndAfter = Array.from(fillEndView);

      // Same-origin iframe supplies a cross-realm Float32Array; both copy
      // methods must accept it by brand rather than instanceof.
      const iframe = document.createElement('iframe');
      const loaded = new Promise<void>((resolve, reject) => {
        iframe.onload = () => resolve();
        iframe.onerror = () => reject(new Error('iframe failed to load'));
      });
      iframe.src = '/frame.html';
      document.body.appendChild(iframe);
      await loaded;
      const frameWindow = iframe.contentWindow as unknown as {
        Float32Array?: typeof Float32Array;
      } | null;
      if (!frameWindow || typeof frameWindow.Float32Array !== 'function') {
        iframe.remove();
        return { available: false as const };
      }
      const CrossFloat32Array = frameWindow.Float32Array;

      const fromBuffer = fresh();
      const fromExpected = Array.from(fromBuffer.getChannelData(0));
      const crossDestination = new CrossFloat32Array(6);
      fromBuffer.copyFromChannel(
        crossDestination as unknown as Float32Array<ArrayBuffer>,
        0,
        4
      );
      const crossDestinationValues = Array.from(crossDestination);

      const toBuffer = fresh();
      const crossSource = new CrossFloat32Array([0.1, 0.2, 0.3, 0.4]);
      toBuffer.copyToChannel(
        crossSource as unknown as Float32Array<ArrayBuffer>,
        0,
        2
      );
      const toAfter = Array.from(toBuffer.getChannelData(0));
      iframe.remove();

      return {
        available: true as const,
        baseline,
        baselineHasNoise,
        baselineAllFloat32: baseline.every((value) => value === f32(value)),
        keyed: keyedResult,
        copyBefore,
        copyAfter,
        reverseBefore,
        reverseAfter,
        sortBefore,
        sortAfter,
        fillStartAfter,
        fillEndAfter,
        crossDestinationValues,
        fromExpected,
        toAfter,
        crossSourceValues: Array.from(crossSource),
      };
    });

    if (!result.available) {
      test.skip(true, 'OfflineAudioContext/AudioBuffer/iframe is unavailable');
      return;
    }

    expect(result.baselineHasNoise, 'untouched samples were not noised').toBe(
      true
    );
    expect(result.baselineAllFloat32).toBe(true);

    expect(result.keyed.numericIdentity).toBe(true);
    expect(result.keyed.stringIdentity).toBe(true);
    expect(result.keyed.numericRead).toBe(Math.fround(0.25));
    expect(result.keyed.stringRead).toBe(Math.fround(0.25));

    expect(result.copyBefore).toEqual(result.baseline);
    expect(
      result.copyAfter,
      'no-op copyWithin(0,0,0) exposed raw samples'
    ).toEqual(result.baseline);
    expect(result.copyAfter.some((value) => value !== 0)).toBe(true);

    expect(result.reverseBefore).toEqual(result.baseline);
    expect(
      result.reverseAfter,
      'reverse() did not reorder the noised samples'
    ).toEqual(result.reverseBefore.slice().reverse());
    expect(result.reverseAfter.some((value) => value !== 0)).toBe(true);

    expect(result.sortBefore).toEqual(result.baseline);
    expect(
      result.sortAfter,
      'sort() did not sort the noised samples numerically'
    ).toEqual(result.sortBefore.slice().sort((a, b) => a - b));
    expect(result.sortAfter.some((value) => value !== 0)).toBe(true);

    const expectedFilledStart = result.baseline.slice();
    for (let i = 24; i < 32; i += 1) expectedFilledStart[i] = Math.fround(0.1);
    expect(
      result.fillStartAfter,
      'fill(0.1, -8) did not mark the trailing range written'
    ).toEqual(expectedFilledStart);
    expect(
      result.fillStartAfter.slice(24),
      'negative-start fill samples were not exact'
    ).toEqual(new Array(8).fill(Math.fround(0.1)));

    const expectedFilledEnd = result.baseline.slice();
    for (let i = 0; i < 8; i += 1) expectedFilledEnd[i] = Math.fround(0.2);
    expect(
      result.fillEndAfter,
      'fill(0.2, 0, -24) did not mark the leading range written'
    ).toEqual(expectedFilledEnd);
    expect(
      result.fillEndAfter.slice(0, 8),
      'negative-end fill samples were not exact'
    ).toEqual(new Array(8).fill(Math.fround(0.2)));

    expect(
      result.crossDestinationValues,
      'cross-realm copyFromChannel did not copy the noised samples'
    ).toEqual(result.fromExpected.slice(4, 10));

    const expectedTo = result.baseline.slice();
    for (let i = 0; i < result.crossSourceValues.length; i += 1) {
      expectedTo[2 + i] = result.crossSourceValues[i];
    }
    expect(
      result.toAfter,
      'cross-realm copyToChannel did not write exactly the copied range'
    ).toEqual(expectedTo);
    expect(result.toAfter.slice(2, 6)).toEqual([
      Math.fround(0.1),
      Math.fround(0.2),
      Math.fround(0.3),
      Math.fround(0.4),
    ]);
  });

  test('WebGPU adapter.info fields read cleanly and follow the UA-CH persona', async ({
    page,
    context,
  }) => {
    const origin = 'https://round8-webgpu.test';
    await updateConfig(context, {
      enableUserAgentProtection: true,
      persona: 'mac',
    });
    await openOrigin(page, origin);

    const result = await page.evaluate(async () => {
      const gpu = (navigator as unknown as { gpu?: GpuLike }).gpu;
      if (!gpu || typeof gpu.requestAdapter !== 'function') {
        return { status: 'no-gpu' as const };
      }
      const adapter = await gpu.requestAdapter();
      if (!adapter) return { status: 'no-adapter' as const };
      if (!adapter.info) return { status: 'no-info' as const };

      const fields = [
        'vendor',
        'architecture',
        'device',
        'description',
        'isFallbackAdapter',
        'subgroupMinSize',
        'subgroupMaxSize',
      ] as const;
      const reads: Record<
        string,
        { ok: boolean; value?: unknown; error?: string }
      > = {};
      for (const field of fields) {
        try {
          reads[field] = { ok: true, value: adapter.info[field] };
        } catch (error) {
          reads[field] = { ok: false, error: String(error) };
        }
      }

      const uad = (
        navigator as unknown as { userAgentData?: UserAgentDataLike }
      ).userAgentData;
      let high: Record<string, unknown> | null = null;
      try {
        if (uad && typeof uad.getHighEntropyValues === 'function') {
          high = await uad.getHighEntropyValues([
            'architecture',
            'bitness',
            'platform',
          ]);
        }
      } catch (error) {
        return { status: 'uad-error' as const, error: String(error) };
      }
      return {
        status: 'ok' as const,
        infoIdentity: adapter.info === adapter.info,
        reads,
        uadPlatform: uad && uad.platform,
        high,
      };
    });

    if (result.status === 'no-gpu') {
      test.skip(true, 'navigator.gpu is unavailable in this browser');
      return;
    }
    if (result.status === 'no-adapter') {
      test.skip(true, 'navigator.gpu.requestAdapter() returned no adapter');
      return;
    }
    if (result.status === 'no-info') {
      test.skip(true, 'GPUAdapter.info is unavailable in this browser');
      return;
    }
    if (result.status === 'uad-error') {
      test.skip(
        true,
        `navigator.userAgentData.getHighEntropyValues failed: ${result.error}`
      );
      return;
    }
    if (!result.high || !result.uadPlatform) {
      test.skip(true, 'User-Agent Client Hints are unavailable in this page');
      return;
    }

    expect(result.infoIdentity, 'adapter.info should be [SameObject]').toBe(
      true
    );
    const read = (field: string): unknown => {
      const entry = result.reads[field];
      expect(entry, `${field} was not read`).toBeDefined();
      expect(entry.ok, `${field} threw: ${entry.error || ''}`).toBe(true);
      return entry.value;
    };

    const vendor = read('vendor');
    const architecture = read('architecture');
    const device = read('device');
    const description = read('description');
    const isFallbackAdapter = read('isFallbackAdapter');
    const subgroupMinSize = read('subgroupMinSize');
    const subgroupMaxSize = read('subgroupMaxSize');

    for (const [field, value] of [
      ['vendor', vendor],
      ['architecture', architecture],
      ['device', device],
      ['description', description],
    ] as const) {
      expect(typeof value, `${field} should be a string`).toBe('string');
      expect(
        String(value).length,
        `${field} should not be empty`
      ).toBeGreaterThan(0);
    }
    expect(typeof isFallbackAdapter).toBe('boolean');
    expect(typeof subgroupMinSize).toBe('number');
    expect(typeof subgroupMaxSize).toBe('number');
    expect(Number.isFinite(subgroupMinSize)).toBe(true);
    expect(Number.isFinite(subgroupMaxSize)).toBe(true);
    expect(Number(subgroupMinSize)).toBeGreaterThan(0);
    expect(Number(subgroupMaxSize)).toBeGreaterThanOrEqual(
      Number(subgroupMinSize)
    );

    expect(result.uadPlatform, 'pinned macOS persona platform').toBe('macOS');
    expect(result.high.platform, 'UA-CH high-entropy platform').toBe('macOS');
    const uadArchitecture = result.high.architecture;
    expect(['arm', 'x86'], 'UA-CH persona architecture').toContain(
      uadArchitecture
    );
    const gpuArchitecture = String(architecture);
    if (uadArchitecture === 'arm') {
      expect(
        gpuArchitecture,
        'arm UA-CH persona must pair with an Apple-silicon WebGPU architecture'
      ).toMatch(/^apple-/);
      expect(vendor).toBe('apple');
    } else {
      expect(
        gpuArchitecture,
        'x86 UA-CH persona must pair with an x86 WebGPU architecture'
      ).not.toMatch(/^apple-/);
      expect(vendor).not.toBe('apple');
      expect(gpuArchitecture).toBe('gen-9');
    }
  });

  test('enumerateDevices JSON and toJSON report the same masked fields', async ({
    page,
  }) => {
    const origin = 'https://round8-devices.test';
    await openOrigin(page, origin);

    const result = await page.evaluate(async () => {
      if (
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.enumerateDevices !== 'function'
      ) {
        return { available: false as const };
      }
      const devices = await navigator.mediaDevices.enumerateDevices();
      type JsonDevice = Record<string, unknown>;
      const items = devices.map((device) => {
        const direct = {
          deviceId: device.deviceId,
          groupId: device.groupId,
          kind: device.kind,
          label: device.label,
        };
        const withToJSON = device as MediaDeviceInfo & {
          toJSON?: () => unknown;
        };
        let json: JsonDevice | null = null;
        let jsonError: string | null = null;
        try {
          const value = withToJSON.toJSON ? withToJSON.toJSON() : null;
          json =
            value && typeof value === 'object' ? (value as JsonDevice) : null;
        } catch (error) {
          jsonError = String(error);
        }
        let parsed: JsonDevice | null = null;
        let stringifyError: string | null = null;
        try {
          const value = JSON.parse(JSON.stringify(device)) as unknown;
          parsed =
            value && typeof value === 'object' ? (value as JsonDevice) : null;
        } catch (error) {
          stringifyError = String(error);
        }
        return {
          direct,
          toJSONType: typeof withToJSON.toJSON,
          json,
          jsonError,
          parsed,
          stringifyError,
        };
      });
      return { available: true as const, count: devices.length, items };
    });

    if (!result.available) {
      test.skip(true, 'navigator.mediaDevices.enumerateDevices is unavailable');
      return;
    }
    expect(result.count).toBeGreaterThan(0);
    expect(result.items).toHaveLength(result.count);
    expect(
      result.items.some((item) => item.direct.deviceId.length > 0),
      'no masked deviceId was reported'
    ).toBe(true);

    for (const [index, item] of result.items.entries()) {
      const prefix = `device ${index} (${item.direct.kind})`;
      expect(item.toJSONType, `${prefix} toJSON`).toBe('function');
      expect(item.jsonError, `${prefix} toJSON threw`).toBeNull();
      expect(item.stringifyError, `${prefix} JSON.stringify threw`).toBeNull();
      expect(item.json, `${prefix} toJSON result`).not.toBeNull();
      expect(item.parsed, `${prefix} JSON.parse result`).not.toBeNull();
      for (const field of ['deviceId', 'groupId', 'kind', 'label'] as const) {
        expect(item.json?.[field], `${prefix} toJSON().${field}`).toBe(
          item.direct[field]
        );
        expect(item.parsed?.[field], `${prefix} JSON.stringify ${field}`).toBe(
          item.direct[field]
        );
      }
    }
  });

  test('Intl explicit requests survive the persona and subclasses keep new.target', async ({
    page,
    context,
  }) => {
    // Capture native expectations on a page without the extension's hooks,
    // using CDP time-zone emulation to make the persona locale (en-AU) differ
    // from the host default locale Playwright gives its pages (en-US).
    const nativePage = await context.newPage();
    const nativeCdp = await context.newCDPSession(nativePage);
    await emulateOrSkip(nativeCdp, 'Emulation.setTimezoneOverride', {
      timezoneId: 'Australia/Sydney',
    });
    await nativePage.goto('about:blank');
    const native = await nativePage.evaluate(() => {
      const arNf = new Intl.NumberFormat('ar-EG');
      const thDtf = new Intl.DateTimeFormat('th-TH');
      const defaultDtf = new Intl.DateTimeFormat();
      const defaultNf = new Intl.NumberFormat();
      const hostLocale = defaultDtf.resolvedOptions().locale;
      const hostTimeZone = defaultDtf.resolvedOptions().timeZone;
      return {
        hostLocale,
        hostTimeZone,
        hostNfLocale: defaultNf.resolvedOptions().locale,
        arNumberingSystem: arNf.resolvedOptions().numberingSystem,
        arFormat: arNf.format(12345.67),
        thCalendar: thDtf.resolvedOptions().calendar,
        explicitHostNf: new Intl.NumberFormat(hostLocale).resolvedOptions(),
        explicitHostDtf: new Intl.DateTimeFormat(hostLocale, {
          timeZone: hostTimeZone,
        }).resolvedOptions(),
      };
    });
    await nativePage.close();

    expect(native.hostTimeZone, 'CDP time zone override did not apply').toBe(
      'Australia/Sydney'
    );
    expect(native.arNumberingSystem).toBe('arab');
    expect(native.thCalendar).toBe('buddhist');

    const origin = 'https://round8-intl.test';
    await updateConfig(context, { shuffleLanguages: true });
    const cdp = await context.newCDPSession(page);
    await emulateOrSkip(cdp, 'Emulation.setTimezoneOverride', {
      timezoneId: 'Australia/Sydney',
    });
    await openOrigin(page, origin);

    const result = await page.evaluate(
      ({ hostLocale, hostTimeZone }) => {
        const arNf = new Intl.NumberFormat('ar-EG');
        const thDtf = new Intl.DateTimeFormat('th-TH');
        const defaultDtf = new Intl.DateTimeFormat();
        const defaultNf = new Intl.NumberFormat();
        const explicitHostNf = new Intl.NumberFormat(hostLocale);
        const explicitHostDtf = new Intl.DateTimeFormat(hostLocale, {
          timeZone: hostTimeZone,
        });
        const explicitUtc = new Intl.DateTimeFormat('en-US', {
          timeZone: 'UTC',
        });
        class SubNumberFormat extends Intl.NumberFormat {}
        const subNf = new SubNumberFormat('ar-EG');
        class SubDateTimeFormat extends Intl.DateTimeFormat {}
        const subDtf = new SubDateTimeFormat('th-TH');
        return {
          defaultDtf: defaultDtf.resolvedOptions(),
          defaultNf: defaultNf.resolvedOptions(),
          arResolved: arNf.resolvedOptions(),
          arFormat: arNf.format(12345.67),
          thResolved: thDtf.resolvedOptions(),
          explicitHostNf: explicitHostNf.resolvedOptions(),
          explicitHostDtf: explicitHostDtf.resolvedOptions(),
          explicitUtcTimeZone: explicitUtc.resolvedOptions().timeZone,
          subNf: {
            instance: subNf instanceof SubNumberFormat,
            base: subNf instanceof Intl.NumberFormat,
            proto: Object.getPrototypeOf(subNf) === SubNumberFormat.prototype,
            ctor: subNf.constructor === SubNumberFormat,
            resolved: subNf.resolvedOptions(),
          },
          subDtf: {
            instance: subDtf instanceof SubDateTimeFormat,
            base: subDtf instanceof Intl.DateTimeFormat,
            proto:
              Object.getPrototypeOf(subDtf) === SubDateTimeFormat.prototype,
            ctor: subDtf.constructor === SubDateTimeFormat,
            resolved: subDtf.resolvedOptions(),
          },
        };
      },
      { hostLocale: native.hostLocale, hostTimeZone: native.hostTimeZone }
    );

    // The persona is active on unspecified defaults: the host default is en-US
    // while the protected page reports its own locale from the zone table.
    expect(
      result.defaultDtf.locale,
      'default DateTimeFormat locale should be the persona, not the host default'
    ).not.toBe(native.hostLocale);
    expect(
      result.defaultNf.locale,
      'default NumberFormat locale should be the persona, not the host default'
    ).not.toBe(native.hostNfLocale);

    // Explicit ar-EG keeps its numbering system and Arabic digits.
    expect(result.arResolved.locale).toBe('ar-EG');
    expect(result.arResolved.numberingSystem).toBe(native.arNumberingSystem);
    expect(result.arFormat).toBe(native.arFormat);
    expect(result.arFormat).toMatch(/[\u0660-\u0669]/);

    // Explicit th-TH keeps the Buddhist calendar.
    expect(result.thResolved.locale).toBe('th-TH');
    expect(result.thResolved.calendar).toBe(native.thCalendar);

    // Explicit host-default locale and time zone must not be rewritten to the
    // persona, and an explicit non-host zone stays put too.
    expect(result.explicitHostNf.locale).toBe(native.hostLocale);
    expect(result.explicitHostNf.locale).toBe(native.explicitHostNf.locale);
    expect(result.explicitHostDtf.locale).toBe(native.hostLocale);
    expect(result.explicitHostDtf.locale).toBe(native.explicitHostDtf.locale);
    expect(result.explicitHostDtf.timeZone).toBe(native.hostTimeZone);
    expect(result.explicitHostDtf.timeZone).toBe(
      native.explicitHostDtf.timeZone
    );
    expect(result.explicitUtcTimeZone).toBe('UTC');

    // Subclasses retain new.target and their own prototype.
    expect(result.subNf).toMatchObject({
      instance: true,
      base: true,
      proto: true,
      ctor: true,
    });
    expect(result.subNf.resolved.locale).toBe('ar-EG');
    expect(result.subNf.resolved.numberingSystem).toBe('arab');
    expect(result.subDtf).toMatchObject({
      instance: true,
      base: true,
      proto: true,
      ctor: true,
    });
    expect(result.subDtf.resolved.locale).toBe('th-TH');
    expect(result.subDtf.resolved.calendar).toBe('buddhist');
  });

  test('self-test page check reports matching page-world rows', async ({
    page,
    context,
    extensionId,
  }) => {
    const origin = 'https://round8-selftest.test';
    const site = await context.newPage();
    await openOrigin(site, origin);
    await waitForHooks(site);

    await page.goto(optionsUrl(extensionId));
    await page.click('[data-panel="advanced"]');
    await page.waitForSelector('#panel-advanced.active', { state: 'visible' });
    await page.click('#runSelfTestBtn');

    const body = page.locator('#selfTestBody');
    await expect(body).toContainText('Page check summary', { timeout: 30000 });
    await expect(body).toContainText(origin, { timeout: 30000 });

    const rows = page.locator('#selfTestBody .row');
    const texts = await rows.allTextContents();
    const summaryText = texts.find((text) =>
      text.includes('Page check summary')
    );
    expect(summaryText, 'no page-check summary row was rendered').toBeDefined();
    const summary =
      /Page check summary(\d+) match, (\d+) mismatch, (\d+) unavailable/.exec(
        summaryText || ''
      );
    expect(
      summary,
      `unrecognised page-check summary: ${summaryText}`
    ).not.toBeNull();
    const matched = Number(summary![1]);
    const mismatched = Number(summary![2]);
    const unavailable = Number(summary![3]);

    const verdictRows = texts.filter((text) => text.includes('Page check:'));
    expect(verdictRows.length).toBe(matched + mismatched + unavailable);
    expect(
      verdictRows.filter((text) => text.includes('matches the self-test'))
        .length
    ).toBe(matched);
    expect(verdictRows.filter((text) => text.includes('MISMATCH')).length).toBe(
      mismatched
    );
    expect(
      verdictRows.filter((text) =>
        text.includes('unavailable - the page world did not answer')
      ).length
    ).toBe(unavailable);

    expect(
      matched,
      'page check reported no matching rows; every row was unavailable or mismatched'
    ).toBeGreaterThan(0);
    expect(
      mismatched,
      'the page world disagreed with the ISOLATED self-test on a sampled surface'
    ).toBe(0);
    expect(unavailable).toBeLessThan(verdictRows.length);
    expect(
      texts.some((text) => text.includes('Page check: matches the self-test')),
      'no row reported a page-check match'
    ).toBe(true);
    await site.close();
  });
});
