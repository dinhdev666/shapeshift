// Canvas fingerprint mutation using deterministic noise.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installCanvasHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'canvas';
    installCanvasHooks.surface = SURFACE;
    // BUG-28: the master is the only key that decides this surface. The
    // retired enableCanvasNoise flag is folded into it by core/config.js when the
    // config is read, and removed there, so a stored legacy `false` cannot
    // sit invisibly on top of the switch the control room renders.
    if (!env) return;
    if (!env.config?.enableCanvasProtection) return;

    // Default must match core/config.js (canvasNoiseStrength: 2) and the MAIN
    // world injector; a divergent literal here meant the same page received two
    // different noise magnitudes depending on which world read the canvas.
    const noiseStrength = env.config.canvasNoiseStrength ?? 2;
    const noise = env.noise;
    const seed = (env.seed >>> 0) || 0;

    // BUG-14: this file was the only hook that logged unconditionally, so every
    // page with OffscreenCanvasRenderingContext2D printed a line to the console
    // with debug off - noise for the user and a free "the extension is here"
    // signal for the page. Every sibling hook gates its logs on config.debug;
    // this file now does the same. Keep every console.* call in this file behind
    // `if (debug)` - scripts/tests/config.ts asserts it.
    const debug = env.config?.debug === true;

    // Deterministic per-pixel noise. The streaming PRNG advanced on every read,
    // so two getImageData() calls on the same canvas produced different pixels —
    // a page could detect the shim by simply reading twice. Keying the noise on
    // (seed, byte index) keeps the value stable across reads while still varying
    // per origin and per pixel.
    //
    // P1 (hot loop): this concatenated a fresh string and re-folded the whole
    // "<seed>:" prefix for every single byte - a 1920x1080 read meant ~8.3
    // million concatenations and ~90 million character folds on the main thread.
    // FNV-1a is a pure sequential fold, so the state after the constant prefix
    // is computed once and only the index digits are folded per byte. The fold
    // itself is preserved; which folded value a byte READS is BUG-02's change
    // (see below), so the per-byte stream is deliberately not the old one.
    // IMP-38: the ssFnvUpdate global used to be resolved inside pixelNoise(),
    // i.e. three times per pixel - ~8.3 million property reads on one
    // 1920x1080 readback, in the page's thread. FNV-1a is a pure sequential
    // fold, so the resolver is read once per install and the table derivation
    // below is one fold per slot, not one property read per byte.
    const fnvUpdate = globalThis.ssFnvUpdate;
    const prefixState = (function () {
      const init = globalThis.ssFnvInit;
      if (!init || !fnvUpdate) return null;
      return fnvUpdate(init(), seed + ':');
    })();

    // BUG-02: this world and the MAIN world derive the same 256 deltas from the
    // same `<seed>:` FNV prefix, but they SELECTED a slot differently - MAIN
    // through a fixed integer mix (`lowbias32(index) & 0xff`, the GAP-87
    // optimisation in page_world_injector.js) and this file by `index` directly
    // (`fnvUpdate(prefixState, index)`, the older per-byte fold). The two worlds
    // therefore drew the same set of deltas in a different order, so the byte at
    // offset i was noised differently in each - and content/test_fingerprint.js,
    // which runs in THIS realm, printed a digest that is not the stream the page
    // sees.
    //
    // One selection rule now, MAIN's: a 256-entry table derived once per install
    // and a slot picked by the same avalanche mix. The values stay uniform on
    // [-s/2, s/2), the per-byte cost stays one multiply and one table read, and
    // no string or closure is allocated on the hot path.
    const canvasNoiseTable = new Float64Array(256);
    if (fnvUpdate && prefixState !== null) {
      for (let i = 0; i < 256; i++) {
        canvasNoiseTable[i] = ((fnvUpdate(prefixState, i + '') / 4294967296) - 0.5) * noiseStrength;
      }
    }

    function lowbias32 (value) {
      // The "lowbias32" avalanche constants, identical to the MAIN copy. Written
      // as a named helper so the test can pin the rule instead of re-deriving it.
      let x = value | 0;
      x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
      x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
      return (x ^ (x >>> 16)) >>> 0;
    }

    function pixelNoise (index) {
      if (!fnvUpdate || prefixState === null) {
        const hash = globalThis.ssHashString;
        if (!hash) return noise(noiseStrength);
        return (((hash(seed + ':' + index)) / 4294967296) - 0.5) * noiseStrength;
      }
      return canvasNoiseTable[lowbias32(index) & 0xff];
    }

    // (JS merged) Keep same canvasPrefixState pattern in MAIN: prefix folded
    // once, table derived once, slot picked by the same lowbias32 mix - two
    // reads stable, both worlds equal.

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug);

    safeWrap(() => {
      // P1: this installer had no ssStealth guard at all, so a second install
      // (or a second content-script run) re-wrapped every entry point and the
      // page could count the wrappers. Guard both prototypes that get patched.
      const canvasProto = HTMLCanvasElement.prototype;
      const ctxProto = CanvasRenderingContext2D.prototype;
      if (globalThis.ssStealth) {
        if (globalThis.ssStealth.isPatched(canvasProto)) return;
        globalThis.ssStealth.markPatched(canvasProto);
        globalThis.ssStealth.markPatched(ctxProto);
      }

      const origToDataURL = canvasProto.toDataURL;
      const origToBlob = canvasProto.toBlob;
      const origGetImageData = ctxProto.getImageData;
      const origGetContext = canvasProto.getContext;

      // P1 (page-state hygiene): toDataURL()/toBlob() used to call
      // this.getContext("2d") purely to read pixels back. On a canvas the page
      // never used as 2d that CREATES a 2d context as a side effect of merely
      // exporting, and on a canvas whose context was created with other
      // attributes it logs a warning. Remember which canvases really do have a
      // 2d context and only perturb those.
      const twoDContexts = new WeakSet();
      canvasProto.getContext = function (type) {
        const ctx = origGetContext.apply(this, arguments);
        if (ctx && type === '2d') twoDContexts.add(this);
        return ctx;
      };

      function noisedImageData (ctx, x, y, w, h) {
        // Track statistics
        globalThis.ssHookTrack('canvasReads');

        // Add timing resistance
        if (globalThis.ssTimingUtils) {
          globalThis.ssTimingUtils.randomDelaySync();
          globalThis.ssTimingUtils.executionJitter();
        }

        const imgData = origGetImageData.call(ctx, x, y, w, h);
        const data = imgData.data;
        // B2: key the noise on the ABSOLUTE byte offset inside the canvas, not on
        // the offset inside the returned window. Index-keyed noise gave one
        // physical pixel different values depending on the crop it was read
        // through, so `getImageData(0,0,W,H)` and `getImageData(10,10,W,H)`
        // disagreed about the same pixel - a two-read oracle. A full-canvas read
        // (x = y = 0) keeps its old values, so existing identities do not shift.
        // Mirrors the formula in page_world_injector.js.
        const canvasWidth = (ctx && ctx.canvas && ctx.canvas.width) || w;
        const rowBytes = w * 4;
        const rowStride = canvasWidth * 4;
        let rowStart = (y * canvasWidth + x) * 4;
        let col = 0;
        for (let i = 0; i < data.length; i += 4) {
          const abs = rowStart + col;
          data[i] += pixelNoise(abs);
          data[i + 1] += pixelNoise(abs + 1);
          data[i + 2] += pixelNoise(abs + 2);
          col += 4;
          if (col >= rowBytes) { col = 0; rowStart += rowStride; }
        }

        // Add exit jitter
        if (globalThis.ssTimingUtils) {
          globalThis.ssTimingUtils.executionJitter();
        }

        return imgData;
      }

      ctxProto.getImageData = function (x, y, w, h) {
        return noisedImageData(this, x, y, w, h);
      };

      // FEAT-5: OffscreenCanvas is a page-visible surface (worker + main thread)
      // that the CanvasRenderingContext2D hooks never see. Patch the offscreen
      // 2d context's getImageData with the same pixelNoise() so the deterministic
      // noise is applied identically in both worlds. The page reads pixels from
      // an OffscreenCanvas, so the MAIN-world injector also patches this - the
      // ISOLATED copy is for consistency and self-test coverage.
      const offscreenCtor = globalThis.OffscreenCanvasRenderingContext2D;
      const offscreenCtxProto = offscreenCtor && offscreenCtor.prototype;
      // GAP-29: captured BEFORE the FEAT-5 wrapper below, so the snapshot
      // convertToBlob() takes is the pristine backing store. Reading through the
      // wrapper would stack a second noise pass on top of the first. Null when a
      // previous install already wrapped the reader.
      const rawOffscreenGetImageData = offscreenCtxProto &&
        offscreenCtxProto.getImageData &&
        !(globalThis.ssStealth && globalThis.ssStealth.isPatched(offscreenCtxProto))
        ? offscreenCtxProto.getImageData
        : null;
      if (offscreenCtxProto && offscreenCtxProto.getImageData) {
        if (globalThis.ssStealth && globalThis.ssStealth.isPatched(offscreenCtxProto)) {
          // already installed
        } else {
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(offscreenCtxProto);
          const offscreenProto = offscreenCtxProto;
          const origOffscreenGetImageData = offscreenProto.getImageData;
          offscreenProto.getImageData = function (x, y, w, h) {
            globalThis.ssHookTrack('canvasReads');
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
              globalThis.ssTimingUtils.executionJitter();
            }
            const imgData = origOffscreenGetImageData.call(this, x, y, w, h);
            const data = imgData.data;
            // B2: absolute-offset keying, same as the HTML canvas path above.
            const canvasWidth = (this && this.canvas && this.canvas.width) || w;
            const rowBytes = w * 4;
            const rowStride = canvasWidth * 4;
            let rowStart = (y * canvasWidth + x) * 4;
            let col = 0;
            for (let i = 0; i < data.length; i += 4) {
              const abs = rowStart + col;
              data[i] += pixelNoise(abs);
              data[i + 1] += pixelNoise(abs + 1);
              data[i + 2] += pixelNoise(abs + 2);
              col += 4;
              if (col >= rowBytes) { col = 0; rowStart += rowStride; }
            }
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.executionJitter();
            }
            return imgData;
          };
          if (debug) console.log('[shapeshift][canvas] OffscreenCanvasRenderingContext2D.getImageData hooked');
        }
      }

      // GAP-29: `OffscreenCanvas.convertToBlob()` was the one encoder this file
      // never patched, and it reads the backing store directly - so
      // `fillText` + `convertToBlob()` returned pristine PNG bytes and leaked
      // font rasterisation with no `getImageData` call at all. It needs the same
      // snapshot -> noised copy -> restore dance as toDataURL/toBlob, and it
      // needs a record of which offscreen canvases actually have a 2d context:
      // calling getContext('2d') on an untouched canvas would CREATE one, which
      // is a side effect a real page never sees.
      const offscreenTwoD = new WeakSet();
      const offscreenCanvasCtor = globalThis.OffscreenCanvas;
      if (offscreenCanvasCtor && offscreenCanvasCtor.prototype &&
          offscreenCanvasCtor.prototype.convertToBlob &&
          !(globalThis.ssStealth && globalThis.ssStealth.isPatched(offscreenCanvasCtor.prototype))) {
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(offscreenCanvasCtor.prototype);
        const offscreenCanvasProto = offscreenCanvasCtor.prototype;
        const origOffscreenConvertToBlob = offscreenCanvasProto.convertToBlob;
        const origOffscreenGetContext = offscreenCanvasProto.getContext;
        // `getContext` keeps its native shape: assignment to an existing
        // prototype member preserves the native flags, and the arity stays the
        // native one (2: contextId, options).
        offscreenCanvasProto.getContext = function (contextId, options) {
          const context = origOffscreenGetContext.call(this, contextId, options);
          if (context && contextId === '2d') offscreenTwoD.add(this);
          return context;
        };

        // Arity 0: the native convertToBlob() takes no required argument, so a
        // zero-parameter wrapper is the native shape (GAP-48).
        offscreenCanvasProto.convertToBlob = function () {
          const args = arguments;
          let ctx = null;
          let snapshot = null;
          function restore () {
            if (ctx && snapshot) {
              try { ctx.putImageData(snapshot, 0, 0); } catch (e) { /* ignore */ }
            }
            ctx = null;
            snapshot = null;
          }
          try {
            globalThis.ssHookTrack('canvasReads');
            if (offscreenTwoD.has(this)) ctx = origOffscreenGetContext.call(this, '2d');
            if (ctx && rawOffscreenGetImageData) {
              const noised = noisedCopyOf(ctx, this.width, this.height, rawOffscreenGetImageData);
              snapshot = noised.original;
              ctx.putImageData(noised.noised, 0, 0);
            }
          } catch (e) { /* ignore */ }
          let pending;
          try {
            pending = origOffscreenConvertToBlob.apply(this, args);
          } catch (e) {
            restore();
            throw e;
          }
          // The encoder reads the noised backing store asynchronously, so the
          // pristine pixels go back when the promise settles - on either path,
          // or a rejection would leave the canvas permanently noised.
          return Promise.resolve(pending).then(function (blob) {
            restore();
            return blob;
          }, function (error) {
            restore();
            throw error;
          });
        };
      }

      // Snapshot / noised copy / export / restore. Writing the noised pixels
      // straight back into the backing store permanently mutated the canvas, so
      // every subsequent toDataURL()/toBlob() stacked noise on top of the last
      // one and the drawn canvas drifted away from what the page painted.
      //
      // GAP-29: the reader is a parameter because an offscreen canvas has a
      // different prototype - `CanvasRenderingContext2D.prototype.getImageData`
      // called on an OffscreenCanvasRenderingContext2D throws "Illegal
      // invocation".
      function noisedCopyOf (ctx, width, height, reader?: any) {
        const read = reader || origGetImageData;
        const original = read.call(ctx, 0, 0, width, height);
        const copy = ctx.createImageData(original.width, original.height);
        copy.data.set(original.data);
        for (let i = 0; i < copy.data.length; i += 4) {
          copy.data[i] += pixelNoise(i);
          copy.data[i + 1] += pixelNoise(i + 1);
          copy.data[i + 2] += pixelNoise(i + 2);
        }
        return { original: original, noised: copy };
      }

      canvasProto.toDataURL = function () {
        let ctx = null;
        let snapshot = null;
        try {
          globalThis.ssHookTrack('canvasReads');
          // Only read back from a canvas that already has a 2d context; see
          // the twoDContexts note above. Passing willReadFrequently here would
          // also silently switch an existing canvas to software rendering.
          if (twoDContexts.has(this)) ctx = origGetContext.call(this, '2d');
          if (ctx && origGetImageData) {
            snapshot = noisedCopyOf(ctx, this.width, this.height);
            ctx.putImageData(snapshot.noised, 0, 0);
          }
        } catch (e) { /* ignore */ }
        try {
          return origToDataURL.apply(this, arguments);
        } finally {
          if (ctx && snapshot) {
            try { ctx.putImageData(snapshot.original, 0, 0); } catch (e) { /* ignore */ }
          }
        }
      };

      // GAP-30: this wrapper declared no parameters and forwarded only
      // `args[1]`, so `canvas.toBlob(cb, 'image/jpeg', 0.1)` was re-encoded at
      // the browser default quality - an upload page asking for 0.1 got a file
      // roughly nine times larger than the native answer. toDataURL two
      // functions above always forwarded `arguments` wholesale; this is the same
      // contract.
      // GAP-48: the native `HTMLCanvasElement.prototype.toBlob` has arity 1 (the
      // callback is required), so the wrapper declares one parameter too - a
      // zero-parameter wrapper is a one-line "this is patched" tell. Everything
      // else is read from `arguments` so the pass-through stays exact.
      canvasProto.toBlob = function (_callback) {
        const args = arguments;
        // P1: the pending 2d context and the pristine ImageData used to be
        // stashed on the canvas element itself as `__ssCtx` / `__ssSnapshot`.
        // That made them enumerable own properties of a DOM node the page can
        // walk (`Object.keys(canvas)`), and two overlapping toBlob calls on the
        // same canvas overwrote each other's stash, so the second callback
        // restored the wrong snapshot. Keep both in this call's closure.
        let pendingCtx = null;
        let pendingSnapshot = null;
        function restore () {
          if (pendingCtx && pendingSnapshot) {
            try { pendingCtx.putImageData(pendingSnapshot, 0, 0); } catch (e) { /* ignore */ }
          }
          pendingCtx = null;
          pendingSnapshot = null;
        }
        try {
          globalThis.ssHookTrack('canvasReads');
          const ctx = twoDContexts.has(this) ? origGetContext.call(this, '2d') : null;
          if (ctx && origGetImageData) {
            const snapshot = noisedCopyOf(ctx, this.width, this.height);
            pendingCtx = ctx;
            pendingSnapshot = snapshot.original;
            ctx.putImageData(snapshot.noised, 0, 0);
          }
        } catch (e) { /* ignore */ }
        // toBlob is asynchronous: the backing store must stay noised until the
        // encoder has read it, then be restored in the callback.
        const wrappedCallback = typeof args[0] === 'function'
          ? function (blob) { restore(); return args[0](blob); }
          : undefined;
        try {
          if (!wrappedCallback) return origToBlob.apply(this, args);
          // Forward the page's own argument list with only the callback
          // replaced, so `type` AND `quality` reach the native encoder and a
          // call that passed one argument still passes one.
          const forwarded = [];
          for (let i = 0; i < args.length; i++) forwarded.push(args[i]);
          forwarded[0] = wrappedCallback;
          return origToBlob.apply(this, forwarded);
        } catch (e) {
          restore();
          throw e;
        }
      };
    });
  });
})();
