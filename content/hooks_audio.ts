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
        st = (typeof init === 'function' && typeof upd === 'function') ? upd(init(), seed + ':audio:ch:' + channel + ':') : null;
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

    // BUG-22: MAIN uses lowbias32 (two `>>> 16` avalanche rounds). The second
    // round here used `>>> 13`, so the two worlds picked different slots from
    // the same table and answered different samples for one buffer.
    function tableNoise (table, index) {
      let x = index | 0;
      x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
      x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
      x = (x ^ (x >>> 16)) >>> 0;
      return table[x & 0xff];
    }

    function sampleNoise (channel, index) {
      const upd = globalThis.ssFnvUpdate;
      const prefix = typeof upd === 'function' ? channelPrefix(channel) : null;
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

    // WebIDL `unsigned long`: truncate toward zero and wrap modulo 2^32.
    // NaN and +/-Infinity become 0; -1 becomes 4294967295 (so a negative
    // copyFromChannel/copyToChannel offset copies zero samples, as Chromium
    // does, instead of being clamped to 0 or throwing RangeError).
    function toUnsignedLong (value) {
      const number = Number(value);
      if (!isFinite(number) || number === 0) return 0;
      return Math.trunc(number) >>> 0;
    }

    // BUG-21: `instanceof Float32Array` is realm-bound. The %TypedArray%
    // toStringTag getter performs the real brand check, which a same-origin
    // iframe view passes; fall back to instanceof/toStringTag only if the
    // intrinsic getter is unavailable.
    const typedArrayProto = typeof Float32Array === 'function'
      ? Object.getPrototypeOf(Float32Array.prototype)
      : null;
    const typedArrayTagDesc = typedArrayProto
      ? Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)
      : null;
    const typedArrayTagGetter = typedArrayTagDesc && typedArrayTagDesc.get;
    function isFloat32View (value) {
      if (!value || typeof value !== 'object') return false;
      try {
        if (typeof typedArrayTagGetter === 'function') {
          return typedArrayTagGetter.call(value) === 'Float32Array';
        }
        if (typeof Float32Array === 'function' && value instanceof Float32Array) return true;
        return Object.prototype.toString.call(value) === '[object Float32Array]';
      } catch (_) {
        return false;
      }
    }

    // TypedArray fill/copyWithin relative-index semantics: undefined uses the
    // fallback, NaN is 0, +/-Infinity clamps, negatives count from the end and
    // everything is truncated and clamped into [0, length].
    function relativeIndex (value, length, fallback) {
      if (value === undefined) return fallback;
      let number = Number(value);
      if (number !== number) number = 0;
      if (number === Infinity) return length;
      if (number === -Infinity) return 0;
      number = Math.trunc(number);
      if (number < 0) return Math.max(length + number, 0);
      return Math.min(number, length);
    }

    function channelViewFor (getData, buffer, channel) {
      let perBuffer = channelViews.get(buffer);
      if (!perBuffer) {
        perBuffer = new Map();
        channelViews.set(buffer, perBuffer);
      }
      const cached = perBuffer.get(channel);
      if (cached !== undefined) return cached;

      const target = getData.call(buffer, channel);
      if (!target) {
        perBuffer.set(channel, target);
        return target;
      }

      // One flag per ABSOLUTE sample index, shared by every subarray view of
      // this channel. A page write marks exactly the range it wrote, so the
      // written values read back exactly while untouched indices stay noised.
      const written = new Uint8Array(target.length);
      const prefix = typeof globalThis.ssFnvUpdate === 'function' ? channelPrefix(channel) : null;
      const noiseTable = prefix !== null ? channelNoiseTable(channel, prefix) : null;
      const noiseFor = (index) => {
        if (noiseTable !== null) return tableNoise(noiseTable, index);
        return sampleNoise(channel, index);
      };

      function makeView (live, base) {
        let snapshot: Float32Array | null = null;
        const methodCache = new Map();
        const leafCache = new Map();

        function readSample (index) {
          if (written[base + index]) return live[index];
          // BUG-22: Float32Array reads are float32; returning a raw float64
          // made `v[0] === Math.fround(v[0])` false in one world.
          return Math.fround(live[index] + noiseFor(base + index));
        }

        function invalidate () {
          snapshot = null;
        }

        function markRange (from, to) {
          const start = Math.max(0, from | 0);
          const end = Math.min(live.length, to === undefined ? live.length : to | 0);
          for (let i = start; i < end; i++) written[base + i] = 1;
          invalidate();
        }

        function readSnapshot () {
          if (snapshot) return snapshot;
          const out = new Float32Array(live.length);
          for (let i = 0; i < out.length; i++) out[i] = readSample(i);
          snapshot = out;
          return out;
        }

        let view = null;

        function makeLeaf (prop) {
          return function () {
            const args = arguments;
            if (prop === 'set') {
              const source = args[0];
              // Let the native method validate (negative/overflowing offset,
              // bad source) and perform the write; only a successful call marks
              // the range it actually wrote.
              const result = live.set.apply(live, args);
              const count = source && typeof source.length === 'number' ? source.length : 0;
              let offset = args[1] === undefined ? 0 : Number(args[1]);
              if (offset !== offset || !isFinite(offset)) offset = 0;
              offset = Math.trunc(offset);
              if (count > 0 && offset >= 0) markRange(offset, offset + count);
              return result === live ? view : result;
            }
            if (prop === 'fill') {
              const result = live.fill.apply(live, args);
              const from = relativeIndex(args[1], live.length, 0);
              const to = relativeIndex(args[2], live.length, live.length);
              if (to > from) markRange(from, to);
              return result === live ? view : result;
            }
            if (prop === 'copyWithin') {
              // BUG-21: operate on the NOISED view and commit only the
              // destination range. Marking the whole array (as the old code
              // did) exposed every untouched raw sample, and even a no-op
              // `copyWithin(0, 0, 0)` revealed the entire channel.
              const length = live.length;
              const snap = readSnapshot();
              const to = relativeIndex(args[0], length, 0);
              const from = relativeIndex(args[1], length, 0);
              const end = relativeIndex(args[2], length, length);
              const count = Math.max(0, Math.min(end - from, length - to));
              if (count > 0) {
                const values = new Float32Array(count);
                for (let i = 0; i < count; i++) values[i] = snap[from + i];
                for (let i = 0; i < count; i++) {
                  live[to + i] = values[i];
                  written[base + to + i] = 1;
                }
                invalidate();
              }
              return view;
            }
            if (prop === 'reverse') {
              // Reorder the noised samples, never the raw backing store: the
              // committed values are the permuted noised view.
              const snap = readSnapshot();
              const length = live.length;
              for (let i = 0; i < length; i++) {
                live[i] = snap[length - 1 - i];
                written[base + i] = 1;
              }
              invalidate();
              return view;
            }
            // sort: the comparator must see the noised values too, so sort a
            // copy of the snapshot and commit the whole result.
            const snap = readSnapshot();
            const sorted = snap.slice();
            sorted.sort.apply(sorted, args);
            for (let i = 0; i < sorted.length; i++) {
              live[i] = sorted[i];
              written[base + i] = 1;
            }
            invalidate();
            return view;
          };
        }

        // BUG-21: methods keep a stable identity for the life of the view and
        // their names match the native operations.
        function namedMethod (name, length, impl) {
          Object.defineProperty(impl, 'name', { value: name, configurable: true });
          Object.defineProperty(impl, 'length', { value: length, configurable: true });
          return impl;
        }

        const subarrayMethod = namedMethod('subarray', 2, function (begin, end) {
          const length = live.length;
          const from = relativeIndex(begin, length, 0);
          const to = relativeIndex(end, length, length);
          const stop = Math.max(from, to);
          let sub;
          try {
            sub = live.subarray(from, stop);
          } catch (_) {
            sub = live.subarray(begin, end);
          }
          return makeView(sub, base + from);
        });

        view = new Proxy(live, {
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
              // BUG-22: `constructor` is a function; returning it through the
              // generic snapshot wrapper replaced the real Float32Array.
              if (prop === 'constructor') return t.constructor;
              if (prop === 'subarray') return subarrayMethod;
              if (LEAF_WRITE_METHODS.indexOf(prop) !== -1) {
                let wrapper = leafCache.get(prop);
                if (!wrapper) {
                  let arity = 1;
                  if (prop === 'copyWithin') arity = 2;
                  else if (prop === 'reverse') arity = 0;
                  wrapper = namedMethod(prop, arity, makeLeaf(prop));
                  leafCache.set(prop, wrapper);
                }
                return wrapper;
              }
            }
            const value = Reflect.get(t, prop, t);
            if (typeof value !== 'function') return value;
            // Native typed arrays return the SAME function for `values` and
            // `[Symbol.iterator]`; keep that identity.
            if (prop === Symbol.iterator || prop === 'values') {
              let valuesFn = methodCache.get('values');
              if (!valuesFn) {
                valuesFn = namedMethod('values', 0, function () {
                  return readSnapshot().values();
                });
                methodCache.set('values', valuesFn);
              }
              return valuesFn;
            }
            // Every other method (every/forEach/at/join/map/...) reads
            // samples, so it runs against the CURRENT noised snapshot. The
            // wrapper closes over the snapshot getter rather than one snapshot,
            // so method identity survives a later write.
            let fn = methodCache.get(prop);
            if (!fn) {
              const key = prop;
              fn = namedMethod(String(prop), value.length, function () {
                const snap = readSnapshot();
                return snap[key].apply(snap, arguments);
              });
              methodCache.set(prop, fn);
            }
            return fn;
          },
          // Write-through: the live array is the buffer, so an element write must
          // reach it and must read back unchanged.
          set (t, prop, value) {
            if (typeof prop === 'string') {
              const index = prop as any >>> 0;
              if (String(index) === prop && index < t.length) {
                t[index] = value;
                written[base + index] = 1;
                invalidate();
                return true;
              }
            }
            return Reflect.set(t, prop, value);
          },
          // A define that actually writes a value is a write like any other;
          // without this, `Object.defineProperty(view, 7, {value: 5})` reached
          // the target without marking the sample and read back as 5 + noise.
          defineProperty (t, prop, descriptor) {
            const isIndex = typeof prop === 'string' &&
              String((prop as any) >>> 0) === prop && ((prop as any) >>> 0) < t.length;
            const wroteValue = isIndex && !!descriptor &&
              Object.prototype.hasOwnProperty.call(descriptor, 'value');
            const defined = Reflect.defineProperty(t, prop, descriptor);
            if (defined && wroteValue) {
              const index = (prop as any) >>> 0;
              markRange(index, index + 1);
            }
            return defined;
          },
          // A typed-array element is not deletable, so this is normally false
          // and nothing was removed; only clear the written flag if the engine
          // really dropped the element.
          deleteProperty (t, prop) {
            const isIndex = typeof prop === 'string' &&
              String((prop as any) >>> 0) === prop && ((prop as any) >>> 0) < t.length;
            const deleted = Reflect.deleteProperty(t, prop);
            if (deleted && isIndex) markRange((prop as any) >>> 0, ((prop as any) >>> 0) + 1);
            return deleted;
          }
        });
        return view;
      }

      const view = makeView(target, 0);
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
        globalThis.ssJitterFull();

        // BUG-28: a zero-argument call reaches the native method (TypeError).
        if (arguments.length === 0) return origGetChannelData.apply(this, arguments);

        // BUG-21: WebIDL converts the channel index to unsigned long once, so
        // getChannelData("0"), getChannelData(0) and getChannelData(1.5 -> 1)
        // share one proxy identity, one written bitmap and one noise stream.
        const channelIndex = toUnsignedLong(channel);
        const view = channelViewFor(origGetChannelData, this, channelIndex);

        // Add exit jitter
        globalThis.ssJitterExecution();

        return view;
      };

      // ORACLE-06: `getChannelData()` was the only noised read, so the two
      // spec accessors that read the SAME samples bypassed it completely.
      // Both now route through the same cached noised view.
      if (AudioBufferProto.copyFromChannel) {
        const origCopyFromChannel = AudioBufferProto.copyFromChannel;
        AudioBufferProto.copyFromChannel = function (destination, channelNumber) {
          globalThis.ssHookTrack('audioCalls');
          // Keep the native argument validation by deferring unless the call
          // is one we can fill exactly as the native would. BUG-21: a
          // cross-realm Float32Array view is accepted by brand, not instanceof.
          if (arguments.length < 2 || !isFloat32View(destination)) {
            return origCopyFromChannel.apply(this, arguments);
          }
          const channelIndex = toUnsignedLong(channelNumber);
          const view = channelViewFor(origGetChannelData, this, channelIndex);
          if (!view) return undefined;
          const start = arguments.length > 2 && arguments[2] !== undefined
            ? toUnsignedLong(arguments[2])
            : 0;
          const count = start >= view.length ? 0 : Math.min(destination.length, view.length - start);
          for (let i = 0; i < count; i++) destination[i] = view[start + i];
          return undefined;
        };
      }

      if (AudioBufferProto.copyToChannel) {
        const origCopyToChannel = AudioBufferProto.copyToChannel;
        AudioBufferProto.copyToChannel = function (source, channelNumber) {
          globalThis.ssHookTrack('audioCalls');
          if (arguments.length < 2 || !isFloat32View(source)) {
            return origCopyToChannel.apply(this, arguments);
          }
          const channelIndex = toUnsignedLong(channelNumber);
          const view = channelViewFor(origGetChannelData, this, channelIndex);
          if (!view) return undefined;
          // BUG-21: unsigned start; a negative offset wraps huge and copies
          // nothing, a start past the end is a successful no-op and a long
          // source is truncated rather than throwing RangeError.
          const start = arguments.length > 2 && arguments[2] !== undefined
            ? toUnsignedLong(arguments[2])
            : 0;
          if (start >= view.length) return undefined;
          const count = Math.min(source.length, view.length - start);
          if (count > 0) {
            const chunk = count === source.length ? source : source.subarray(0, count);
            view.set(chunk, start);
          }
          return undefined;
        };
      }

      // FEAT-02 + BUG-22: analyser reads. MAIN derives the noise points for
      // the frequency and time-domain methods from these exact prefixes with
      // the same lowbias32 lookup, so the two worlds answer one waveform.
      const analyserProto = window.AnalyserNode && window.AnalyserNode.prototype;
      if (analyserProto) {
        const fnvInit = globalThis.ssFnvInit;
        const fnvUpdate = globalThis.ssFnvUpdate;
        function analyserTable (prefixKey, scale) {
          const table = new Float64Array(256);
          if (typeof fnvInit !== 'function' || typeof fnvUpdate !== 'function') return table;
          const prefixState = fnvUpdate(fnvInit(), String(seed) + prefixKey);
          for (let i = 0; i < 256; i++) {
            table[i] = ((fnvUpdate(prefixState, i + ':') / 4294967296) - 0.5) * scale;
          }
          return table;
        }
        function installAnalyserMethod (name, impl) {
          const orig = analyserProto[name];
          if (typeof orig !== 'function') return;
          if (globalThis.ssStealth && globalThis.ssStealth.isPatched(orig)) return;
          Object.defineProperty(impl, 'name', { value: name, configurable: true });
          Object.defineProperty(impl, 'length', { value: 1, configurable: true });
          const installed = function (array) {
            globalThis.ssHookTrack('audioCalls');
            const result = orig.apply(this, arguments);
            if (array && typeof array.length === 'number') impl(array);
            return result;
          };
          Object.defineProperty(installed, 'name', { value: name, configurable: true });
          Object.defineProperty(installed, 'length', { value: 1, configurable: true });
          analyserProto[name] = installed;
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installed);
        }

        const floatTable = analyserTable(':audio:float:', strength);
        const byteTable = analyserTable(':audio:byte:', 1.5);
        const timeFloatTable = analyserTable(':audio:timefloat:', strength);
        const timeByteTable = analyserTable(':audio:timebyte:', 1.5);

        installAnalyserMethod('getFloatFrequencyData', function (array) {
          for (let i = 0; i < array.length; i++) {
            array[i] += tableNoise(floatTable, i);
          }
        });
        installAnalyserMethod('getByteFrequencyData', function (array) {
          for (let i = 0; i < array.length; i++) {
            const next = array[i] + Math.round(tableNoise(byteTable, i));
            array[i] = next < 0 ? 0 : (next > 255 ? 255 : next);
          }
        });
        installAnalyserMethod('getFloatTimeDomainData', function (array) {
          for (let i = 0; i < array.length; i++) {
            let next = array[i] + tableNoise(timeFloatTable, i);
            if (next > 1) next = 1;
            else if (next < -1) next = -1;
            array[i] = next;
          }
        });
        installAnalyserMethod('getByteTimeDomainData', function (array) {
          for (let i = 0; i < array.length; i++) {
            const next = array[i] + Math.round(tableNoise(timeByteTable, i));
            array[i] = next < 0 ? 0 : (next > 255 ? 255 : next);
          }
        });
      }
    }

    try {
      installAudioPatch();
    } catch (e) {
      reportAudioError(e);
    }
  });
})();
