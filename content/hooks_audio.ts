// Audio fingerprint mutation: add deterministic noise to channel data.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installAudioHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'audio';
    installAudioHooks.surface = SURFACE;
    // BUG-28: the master is the only key that decides this surface. The
    // retired enableAudioNoise flag is folded into it by core/config.js when the
    // config is read, and removed there, so a stored legacy `false` cannot
    // sit invisibly on top of the switch the control room renders.
    if (!env) return;
    if (!env.config?.enableAudioProtection) return;
    const { noise, config } = env;
    const strength = config.audioNoiseStrength ?? 1e-7;
    const seed = (env.seed >>> 0) || 0;

    // Same determinism contract as canvas: repeated getChannelData() on one
    // AudioBuffer must return the same samples, otherwise reading twice is
    // itself the detection signal.
    //
    // P1 (hot loop): this built a fresh string and re-hashed the whole
    // "seed:audio:ch:channel:" prefix for every sample - a 16k-sample buffer meant 16k
    // concatenations and ~16k * 20 character folds per read. FNV-1a is a pure
    // sequential fold, so the state after the constant prefix is computed once
    // per channel and only the index digits are folded per sample. The key is
    // the MAIN-world key (seed:audio:ch:<ch>:), so the ISOLATED copy and the
    // page-visible MAIN copy produce identical samples for one identity.
    const prefixCache = Object.create(null);
    function channelPrefix (channel) {
      let st = prefixCache[channel];
      if (st === undefined) {
        const init = globalThis.ssFnvInit;
        const upd = globalThis.ssFnvUpdate;
        st = (init && upd) ? upd(init(), seed + ':audio:ch:' + channel + ':') : null;
        prefixCache[channel] = st;
      }
      return st;
    }

    // IMP-37: the MAIN world derives 256 noise points from the channel prefix
    // once and picks a slot with a fixed integer mix, instead of hashing a
    // string per sample. This mirror MUST use the same table and the same mix,
    // or the two worlds answer different samples for one buffer.
    const noiseTables = new Map();

    function channelNoiseTable (channel, prefix) {
      let table = noiseTables.get(channel);
      if (table === undefined) {
        const upd = globalThis.ssFnvUpdate;
        table = new Float64Array(256);
        for (let i = 0; i < 256; i++) {
          table[i] = ((upd(prefix, i + '') / 4294967296) - 0.5) * strength;
        }
        noiseTables.set(channel, table);
      }
      return table;
    }

    function tableNoise (table, index) {
      let x = index | 0;
      x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
      x = Math.imul(x ^ (x >>> 13), 0x45d9f3b);
      x = (x ^ (x >>> 16)) >>> 0;
      return table[x & 0xff];
    }

    function sampleNoise (channel, index) {
      const upd = globalThis.ssFnvUpdate;
      const prefix = upd ? channelPrefix(channel) : null;
      if (prefix === null) {
        const hash = globalThis.ssHashString;
        if (!hash) return noise(strength);
        return (((hash(seed + ':audio:ch:' + channel + ':' + index)) / 4294967296) - 0.5) * strength;
      }
      // P0: the channel argument was ignored, so getChannelData(0) and
      // getChannelData(1) shared one noise stream. Key on (seed, channel,
      // index) so each channel stays deterministic and distinct, matching
      // the MAIN world formula (seed:audio:ch:<ch>:<i>).
      return tableNoise(channelNoiseTable(channel, prefix), index);
    }

    // Report an audio-hook installation failure so it is visible instead of
    // silent. GAP-41: this used to be a console line behind `config.debug` and
    // nothing else, so a failed install left Diagnostics reporting "0 of 18
    // installers failed" while the AudioBuffer hooks were absent. The push onto
    // the shared failure channel lives in content/hook_support.js; what stays
    // here is the part that is specific to this surface - a real message (the
    // thrown error's text, not a bare label) behind the debug gate. The wrapper
    // is told not to log, so this message stays the only one.
    function reportAudioError (e) {
      globalThis.ssHookWrap(function () { throw e; }, SURFACE);
      if (globalThis.ssConfig && globalThis.ssConfig.debug) {
        try {
          console.error('[shapeshift][audio] failed to patch getChannelData:',
            e && e.message ? e.message : String(e));
        } catch (_) { /* the console may be poisoned */ }
      }
    }

    // PROP-17 (B3 parity): the native `getChannelData()` returns the buffer's
    // LIVE Float32Array and writing into it is the documented way to fill an
    // AudioBuffer (`buf.getChannelData(0).set(...)`, `arr[i] = v`). This world
    // handed back a throw-away copy instead, so those writes silently did
    // nothing - and `buf.getChannelData(0) === buf.getChannelData(0)`, true
    // natively, was false here: a one-line oracle. The MAIN world already fixed
    // this in page_world_injector.js (B3) by keeping the live array and
    // perturbing on READ; this is the same approach, condensed: one cached proxy
    // per (buffer, channel), a per-index "the page wrote this" map so a
    // written sample reads back exactly what was written, and a snapshot for the
    // methods that build a new array.
    const channelViews = new WeakMap();
    const LEAF_WRITE_METHODS = ['set', 'fill', 'copyWithin', 'reverse', 'sort'];

    function channelViewFor (getData, buffer, channel) {
      let perBuffer = channelViews.get(buffer);
      if (!perBuffer) {
        perBuffer = new Map();
        channelViews.set(buffer, perBuffer);
      }
      const cached = perBuffer.get(channel);
      if (cached) return cached;

      const target = getData.call(buffer, channel);
      let snapshot = null;
      // One flag per sample index. A page write marks its range, exactly like
      // the native array would answer it back unchanged.
      const written = new Uint8Array(target.length);

      function readSample (index) {
        if (written[index]) return target[index];
        // Round to float32 like the backing store does, so a sample read here and
        // the same sample read out of the snapshot (which IS a Float32Array) are
        // bit-identical instead of differing by one float32 rounding step.
        return Math.fround(target[index] + sampleNoise(channel, index));
      }

      function markRange (from, to) {
        const start = Math.max(0, from | 0);
        const end = Math.min(target.length, to === undefined ? target.length : to | 0);
        for (let i = start; i < end; i++) written[i] = 1;
        snapshot = null;
        // A bound method closes over the snapshot it was built from.
        methodCache = new Map();
      }

      function readSnapshot () {
        if (snapshot) return snapshot;
        const out = new Float32Array(target.length);
        for (let i = 0; i < out.length; i++) out[i] = readSample(i);
        snapshot = out;
        return out;
      }

      // IMP-23: the leaf-write wrappers and the snapshot-bound methods used to
      // be built inside the `get` trap, so `view.fill === view.fill` was false
      // where it is true natively (typed-array methods are stable IDL
      // operations) - a one-line oracle. Both caches live per view; the method
      // cache is dropped whenever the snapshot is invalidated, because a bound
      // method holds the snapshot it was created from.
      const leafCache = new Map();
      let methodCache = new Map();
      const view = new Proxy(target, {
        // The descriptor path is a read path too: without this,
        // `Object.getOwnPropertyDescriptor(view, 7).value` (and the plural forms)
        // recovered the raw sample while every `view[7]` read was noised.
        getOwnPropertyDescriptor (t, prop) {
          if (typeof prop === 'string') {
            const index = prop as any >>> 0;
            if (String(index) === prop && index < t.length) {
              return { value: readSample(index), writable: true, enumerable: true, configurable: true };
            }
          }
          return Reflect.getOwnPropertyDescriptor(t, prop);
        },
        get (t, prop) {
          if (typeof prop === 'string') {
            const index = prop as any >>> 0;
            // Only canonical integer indices are samples; `length`, `byteOffset`,
            // `buffer` and the Symbol keys are not.
            if (String(index) === prop && index < t.length) return readSample(index);
            // `.buffer` is the whole channel in one call, so it answers the
            // noised snapshot rather than the raw backing store.
            if (prop === 'buffer') return readSnapshot().buffer;
            if (LEAF_WRITE_METHODS.indexOf(prop) !== -1) {
              let wrapper = leafCache.get(prop);
              if (!wrapper) {
                wrapper = function () {
                  const result = t[prop].apply(t, arguments);
                  if (prop === 'set') {
                    const source = arguments[0];
                    const offset = arguments[1] | 0;
                    const count = source && typeof source.length === 'number' ? source.length : 0;
                    markRange(offset, offset + count);
                  } else if (prop === 'fill') {
                    markRange(arguments[1] === undefined ? 0 : arguments[1],
                      arguments[2] === undefined ? t.length : arguments[2]);
                  } else {
                    // sort/reverse/copyWithin rearrange the whole range.
                    markRange(0, t.length);
                  }
                  return result === t ? view : result;
                };
                leafCache.set(prop, wrapper);
              }
              return wrapper;
            }
          }
          const value = Reflect.get(t, prop, t);
          if (typeof value !== 'function') return value;
          // Every other method (every/forEach/at/join/map/subarray/...) reads
          // samples, so it runs against the noised snapshot.
          const snap = readSnapshot();
          if (typeof snap[prop] !== 'function') return snap[prop];
          let bound = methodCache.get(prop);
          if (!bound) {
            bound = snap[prop].bind(snap);
            methodCache.set(prop, bound);
          }
          return bound;
        },
        // Write-through: the live array is the buffer, so an element write must
        // reach it and must read back unchanged.
        set (t, prop, value) {
          if (typeof prop === 'string') {
            const index = prop as any >>> 0;
            if (String(index) === prop && index < t.length) {
              t[index] = value;
              written[index] = 1;
              snapshot = null;
              methodCache = new Map();
              return true;
            }
          }
          return Reflect.set(t, prop, value);
        }
      });
      perBuffer.set(channel, view);
      return view;
    }

    function installAudioPatch () {
      const AudioBufferProto = window.AudioBuffer && window.AudioBuffer.prototype;
      if (!AudioBufferProto || !AudioBufferProto.getChannelData) return;

      // Guard against a second wrap (double-patch).
      if (globalThis.ssStealth && globalThis.ssStealth.isPatched(AudioBufferProto)) return;
      if (globalThis.ssStealth) globalThis.ssStealth.markPatched(AudioBufferProto);

      // GAP-08: native arities are 1 / 2 / 2 (measured on Chromium 156 -
      // `startInChannel` has an IDL default, so it does not count), and the
      // wrappers accepted calls the native rejects: `getChannelData()` answered
      // channel 0 where the native throws TypeError, and
      // `copyFromChannel({length: 1}, 0)` succeeded where the native throws.
      // Keep the arity and delegate every non-canonical call to the original.
      const origGetChannelData = AudioBufferProto.getChannelData;
      AudioBufferProto.getChannelData = function (channel) {
        // Track statistics
        globalThis.ssHookTrack('audioCalls');

        // Add timing resistance
        if (globalThis.ssTimingUtils) {
          globalThis.ssTimingUtils.randomDelaySync();
          globalThis.ssTimingUtils.executionJitter();
        }

        if (arguments.length === 0) return origGetChannelData.call(this);

        // PROP-17: the SAME proxy for every read of one (buffer, channel), so
        // `a === b.getChannelData(0)` keeps the native answer and the noise
        // cannot change between two reads of one sample.
        const view = channelViewFor(origGetChannelData, this, channel || 0);

        // Add exit jitter
        if (globalThis.ssTimingUtils) {
          globalThis.ssTimingUtils.executionJitter();
        }

        return view;
      };

      // ORACLE-06: `getChannelData()` was the only noised read, so the two
      // spec accessors that read the SAME samples bypassed it completely:
      //   const buf = new AudioBuffer({...});
      //   const arr = new Float32Array(buf.length);
      //   buf.copyFromChannel(arr, 0);       // raw samples, no noise
      // recovered the un-noised channel in one call, and a page that generated
      // audio through `copyToChannel()` never had its buffer protected at all.
      // Both now route through the patched getChannelData, so they answer
      // exactly what a direct read answers.
      if (AudioBufferProto.copyFromChannel) {
        const origCopyFromChannel = AudioBufferProto.copyFromChannel;
        AudioBufferProto.copyFromChannel = function (destination, channelNumber) {
          // Keep the native argument validation (TypeError for a bad
          // destination, TypeError for a missing channel) by deferring unless the
          // call is one we can fill exactly as the native would.
          if (arguments.length < 2 || !(destination instanceof Float32Array)) {
            return origCopyFromChannel.apply(this, arguments);
          }
          const startInChannel = arguments[2];
          // IMP-55: a negative offset is a call the native REJECTS (RangeError
          // from the Web IDL range check), so it must reach the original
          // instead of being clamped to 0 - clamping turned a rejected call
          // into a successful copy, which is a behaviour a page can observe.
          // The same rule is already used by the MAIN-world copy.
          if (typeof startInChannel === 'number' && startInChannel < 0) {
            return origCopyFromChannel.apply(this, arguments);
          }
          const view = AudioBufferProto.getChannelData.call(this, channelNumber || 0);
          const start = startInChannel > 0 ? startInChannel | 0 : 0;
          const count = Math.max(0, Math.min(destination.length, view.length - start));
          for (let i = 0; i < count; i++) destination[i] = view[start + i];
          return undefined;
        };
      }

      if (AudioBufferProto.copyToChannel) {
        const origCopyToChannel = AudioBufferProto.copyToChannel;
        // GAP-08: arity 2, matching the IDL; the optional start offset is read
        // from `arguments[2]`. A non-Float32Array source or a short argument
        // list reaches the native call, so the native TypeError answers for
        // itself.
        //
        // BUG-01: the accepted call used to be a bare pass-through
        // (`origCopyToChannel.apply(this, arguments)`), so the native write
        // never set the per-index `written` flag and never dropped the snapshot.
        // The read path then answered
        // `Math.fround(target[index] + sampleNoise(...))` for the index just
        // written: `buf.copyToChannel([0.5], 0); buf.getChannelData(0)[0]` was
        // `0.5 + noise` instead of `0.5`. No real browser fails
        // `write-then-read`, so that was a one-line extension detector, and the
        // two worlds disagreed about the same buffer - the MAIN copy
        // (page_world_injector.js `copyToChannel`) already routes the write
        // through the tracked view. This mirror does the same: `view.set` reaches
        // the live Float32Array AND marks the copied range as written, so the
        // samples just written read back exactly while every untouched index
        // stays noised.
        AudioBufferProto.copyToChannel = function (source, _channelNumber) {
          if (arguments.length < 2 || !(source instanceof Float32Array)) {
            return origCopyToChannel.apply(this, arguments);
          }
          const view = channelViewFor(origGetChannelData, this, _channelNumber || 0);
          view.set(source, arguments[2] || 0);
          return undefined;
        };
      }
    }

    try {
      installAudioPatch();
    } catch (e) {
      reportAudioError(e);
    }
  });
})();
