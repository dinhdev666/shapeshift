// Media codec and DRM capabilities protection.
// Protects against media codec enumeration and DRM capability fingerprinting.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installMediaHooks (env) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'media';
    installMediaHooks.surface = SURFACE;
    if (!env || !env.config?.enableMediaProtection) return;
    const { config } = env;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    // P1 2.2: capability answers must be stable for a given input. The old code
    // drew from a streaming PRNG on every call, so canPlayType('...') could
    // answer "maybe" on one call and "probably" on the next — a trivial detect
    // signal, and a real hazard for a player that picks a codec from the first
    // answer. Derive the decision from (seed, input) instead.
    const seed = (env.seed >>> 0) || 0;
    const hashString = globalThis.ssHashString;
    function stableRoll (label, input) {
      // IMP-03: the fallback used to be 1, which made the RTP codec swap index
      // `floor(1 * length)` - one past the end, so `getCapabilities()` could
      // answer an array with `undefined` entries when the hash was absent. A
      // mid-range value keeps every derived index inside the array; callers
      // that must NOT flip without a hash (decodingInfo) gate on hashString
      // themselves.
      if (!hashString) return 0.5;
      return hashString(seed + ':' + label + ':' + String(input)) / 4294967296;
    }

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'media');

    // IMP-20: `decodingInfo` is a data method of MediaCapabilities.prototype
    // natively (writable, enumerable, configurable), so assigning onto the
    // instance left `navigator.mediaCapabilities` owning a key real Chrome
    // never owns - `Object.keys()` answered ['decodingInfo'] where the native
    // answer is []. Define on the prototype, copy the flags off the descriptor
    // being replaced (AGENTS.md §3 rule 5), and fall back to the instance only
    // when the prototype is locked. The definer itself is shared with the other
    // hook files through content/hook_support.js (ssDefineInterfaceMethod), so
    // the descriptor written here is literally the same code.

    // ORACLE-18 (codec coherence), ISOLATED mirror: canPlayType() and
    // MediaSource.isTypeSupported() rolled independent keys (':canplay:' vs
    // ':mstype:'), so for one message string one API could answer 'probably'
    // while the other answered false - a pair no real engine produces. A real
    // engine reports 'probably' exactly when MSE accepts the type, so one
    // record per codec family feeds both APIs here too, keyed exactly like
    // page_world_injector.js (`:codec:<family>`) so the two worlds agree.
    // IP-35: the family list is the shared one when the module is present, so
    // this copy and page_world_injector.js cannot drift. The literal is the
    // fallback.
    const CODEC_FAMILIES =
      (globalThis.ssSharedTables && globalThis.ssSharedTables.codecFamilies) ||
      ['av01', 'vp9', 'opus'];
    const codecRecords = new Map();
    function codecRecordFor (type) {
      const text = typeof type === 'string' ? type : String(type);
      let family = null;
      for (let i = 0; i < CODEC_FAMILIES.length; i++) {
        if (text.indexOf(CODEC_FAMILIES[i]) !== -1) { family = CODEC_FAMILIES[i]; break; }
      }
      if (family === null) return null;
      let record = codecRecords.get(family);
      if (!record) {
        const h = hashString ? hashString(seed + ':codec:' + family) : 0;
        record = { family: family, claimsSupport: hashString ? h % 5 === 0 : false };
        codecRecords.set(family, record);
      }
      return record;
    }

    // Hook HTMLMediaElement.canPlayType
    safeWrap(() => {
      if (!HTMLMediaElement.prototype.canPlayType) return;

      const origCanPlayType = HTMLMediaElement.prototype.canPlayType;
      // GAP-85: guard the INSTALLED value and mark the wrapper. Marking the
      // captured original meant the guard could never match on the second
      // ISOLATED injection (the "original" is then the previous wrapper), so one
      // canPlayType() read counted 2 mediaCodecReads.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(HTMLMediaElement.prototype.canPlayType)) {
        HTMLMediaElement.prototype.canPlayType = function(type) {
          // Track statistics
          globalThis.ssHookTrack('mediaCodecReads');

          globalThis.ssJitterFull();

          // BUG-28: forward the argument list verbatim so a zero-argument call
          // reaches the native method and throws its own TypeError.
          const result = origCanPlayType.apply(this, arguments);

          // ORACLE-18 / BUG-29: one canonical, call-order-independent answer.
          // A record that claims support is reported as 'probably' for both ''
          // and 'maybe'; a native 'probably' is never downgraded. MediaSource
          // and MediaRecorder read the SAME record below, so the three APIs can
          // only agree.
          const record = codecRecordFor(type);
          if (record && record.claimsSupport &&
              (result === '' || result === 'maybe')) {
            log(`[shapeshift][media] canPlayType: Changed "${result}" to "probably" for ${type}`);
            return 'probably';
          }

          return result;
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(HTMLMediaElement.prototype.canPlayType);

        log('[shapeshift][media] HTMLMediaElement.canPlayType hooked');
      }
    });

    // Hook MediaSource.isTypeSupported
    safeWrap(() => {
      if (!window.MediaSource || !MediaSource.isTypeSupported) return;

      const origIsTypeSupported = MediaSource.isTypeSupported;
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(MediaSource.isTypeSupported)) {
        MediaSource.isTypeSupported = function(type) {
          globalThis.ssHookTrack('mediaCodecReads');

          globalThis.ssJitterFull();

          // BUG-28: a zero-argument call must throw like the native method.
          const result = origIsTypeSupported.apply(this, arguments);

          // P0: `type` is caller-controlled and may be a Symbol or an object with
          // a throwing toString; calling .includes() on it threw TypeError where
          // the native method would simply return false. codecRecordFor coerces
          // defensively.
          const typeStr = typeof type === 'string' ? type : String(type);
          // P1: only ever upgrade "unsupported" to "supported", never the
          // reverse. Reporting a codec the browser really can decode as
          // unsupported makes the player fall back to a worse format (or
          // fail), while the opposite merely keeps the page on a format it
          // can already handle.
          // ORACLE-18: the SAME per-codec record canPlayType reads, so the two
          // answers cannot diverge.
          const record = codecRecordFor(typeStr);
          if (result === false && record && record.claimsSupport) {
            log(`[shapeshift][media] isTypeSupported: reported supported for ${typeStr}`);
            return true;
          }

          return result;
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(MediaSource.isTypeSupported);

        log('[shapeshift][media] MediaSource.isTypeSupported hooked');
      }
    });

    // Hook MediaCapabilities API
    safeWrap(() => {
      if (!navigator.mediaCapabilities || !navigator.mediaCapabilities.decodingInfo) return;

      const origDecodingInfo = navigator.mediaCapabilities.decodingInfo;
      // BUG-31: the roll key is a safe read of ONLY the known dictionary
      // fields - the same value string MAIN derives. `JSON.stringify(configuration)`
      // after the native promise resolved threw on a circular reference, a
      // BigInt extra or a throwing getter, turning a valid native resolution
      // into a hook rejection.
      const safeKeyString = function (value) {
        try { return value === undefined ? null : String(value); } catch (_) { return null; }
      };
      const safeKeyNumber = function (value) {
        try {
          if (value === undefined || value === null) return null;
          const n = Number(value);
          return isFinite(n) ? n : null;
        } catch (_) { return null; }
      };
      const safeField = function (object, key) {
        if (!object || typeof object !== 'object') return undefined;
        try { return object[key]; } catch (_) { return undefined; }
      };
      function decodingKey (configuration) {
        try {
          if (!configuration || typeof configuration !== 'object') {
            return JSON.stringify({
              type: safeKeyString(configuration), video: null, audio: null
            });
          }
          const videoRaw = safeField(configuration, 'video');
          const audioRaw = safeField(configuration, 'audio');
          const video = videoRaw && typeof videoRaw === 'object'
            ? {
              contentType: safeKeyString(safeField(videoRaw, 'contentType')),
              width: safeKeyNumber(safeField(videoRaw, 'width')),
              height: safeKeyNumber(safeField(videoRaw, 'height')),
              bitrate: safeKeyNumber(safeField(videoRaw, 'bitrate')),
              framerate: safeKeyNumber(safeField(videoRaw, 'framerate'))
            }
            : null;
          const audio = audioRaw && typeof audioRaw === 'object'
            ? {
              contentType: safeKeyString(safeField(audioRaw, 'contentType')),
              channels: safeKeyNumber(safeField(audioRaw, 'channels')),
              bitrate: safeKeyNumber(safeField(audioRaw, 'bitrate')),
              samplerate: safeKeyNumber(safeField(audioRaw, 'samplerate'))
            }
            : null;
          return JSON.stringify({
            type: safeKeyString(safeField(configuration, 'type')),
            video: video,
            audio: audio
          });
        } catch (_) {
          return 'decoding-info:fallback';
        }
      }
      // Value-keyed, per the MAIN rule: mutating and reusing one configuration
      // object answers the new values, and the bounded cache means a reused
      // dictionary string never re-hashes.
      const powerRolls = new Map();
      function powerRollForKey (key) {
        let roll = powerRolls.get(key);
        if (roll === undefined) {
          roll = hashString ? hashString(seed + ':power:' + key) / 4294967296 : 1;
          if (powerRolls.size >= 256) powerRolls.clear();
          powerRolls.set(key, roll);
        }
        return roll;
      }
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(MediaSource.isTypeSupported)) {
        MediaSource.isTypeSupported = function(type) {
          globalThis.ssHookTrack('mediaCodecReads');

          globalThis.ssJitterFull();

          // BUG-28: a zero-argument call must throw like the native method.
          const result = origIsTypeSupported.apply(this, arguments);

          // P0: `type` is caller-controlled and may be a Symbol or an object with
          // a throwing toString; calling .includes() on it threw TypeError where
          // the native method would simply return false. codecRecordFor coerces
          // defensively.
          const typeStr = typeof type === 'string' ? type : String(type);
          // P1: only ever upgrade "unsupported" to "supported", never the
          // reverse. Reporting a codec the browser really can decode as
          // unsupported makes the player fall back to a worse format (or
          // fail), while the opposite merely keeps the page on a format it
          // can already handle.
          // ORACLE-18: the SAME per-codec record canPlayType reads, so the two
          // answers cannot diverge.
          const record = codecRecordFor(typeStr);
          if (result === false && record && record.claimsSupport) {
            log(`[shapeshift][media] isTypeSupported: reported supported for ${typeStr}`);
            return true;
          }

          return result;
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(MediaSource.isTypeSupported);

        log('[shapeshift][media] MediaSource.isTypeSupported hooked');
      }
    });

    // Hook MediaCapabilities API
    safeWrap(() => {
      if (!navigator.mediaCapabilities || !navigator.mediaCapabilities.decodingInfo) return;

      const origDecodingInfo = navigator.mediaCapabilities.decodingInfo;
      // BUG-31: the roll key is a safe read of the KNOWN dictionary fields.
      // `JSON.stringify(configuration)` after the native promise resolved threw
      // on a circular reference, a BigInt extra or a throwing getter, turning a
      // valid native resolution into a hook rejection.
      const readable = (value, coerce) => {
        try {
          if (value === undefined) return null;
          const out = coerce(value);
          if (typeof out === 'number') return isFinite(out) ? out : null;
          return out;
        } catch (_) { return null; }
      };
      const readableField = (holder, key, coerce) => {
        try {
          if (!holder || (typeof holder !== 'object' && typeof holder !== 'function')) return null;
          return readable(holder[key], coerce);
        } catch (_) { return null; }
      };
      function decodingKey (configuration) {
        try {
          const video = readableField(configuration, 'video', (v) => v);
          const audio = readableField(configuration, 'audio', (v) => v);
          return JSON.stringify({
            type: readableField(configuration, 'type', String),
            video: {
              contentType: readableField(video, 'contentType', String),
              width: readableField(video, 'width', Number),
              height: readableField(video, 'height', Number),
              bitrate: readableField(video, 'bitrate', Number),
              framerate: readableField(video, 'framerate', Number)
            },
            audio: {
              contentType: readableField(audio, 'contentType', String),
              channels: readableField(audio, 'channels', Number),
              bitrate: readableField(audio, 'bitrate', Number),
              samplerate: readableField(audio, 'samplerate', Number)
            }
          });
        } catch (_) {
          return 'decoding-info:fallback';
        }
      }
      // Value-keyed, per the MAIN rule: mutating and reusing one configuration
      // object answers the new values, and a cached Map means a reused
      // dictionary string never re-hashes.
      const powerRolls = new Map();
      function powerRollForKey (key) {
        let roll = powerRolls.get(key);
        if (roll === undefined) {
          roll = hashString ? hashString(seed + ':power:' + key) / 4294967296 : 1;
          powerRolls.set(key, roll);
        }
        return roll;
      }
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(navigator.mediaCapabilities.decodingInfo)) {
        const installedDecodingInfo = globalThis.ssDefineInterfaceMethod(
          navigator.mediaCapabilities, 'decodingInfo', async function (configuration) {
            globalThis.ssJitter();

            // BUG-28: required argument; let the native method answer a short
            // call (including its own TypeError/rejection).
            if (arguments.length === 0) return origDecodingInfo.apply(this, arguments);
            const info = await origDecodingInfo.apply(this, arguments);

            // Add subtle variations to the results.
            // Deterministic per configuration so two decodingInfo() calls for the
            // same input agree (10% of inputs flip). The key is value-based, so a
            // mutated/reused dictionary cannot disagree with a fresh one.
            //
            // P1: `info` is the object the UA handed back and may be a cached or
            // shared instance, so flipping a field on it leaked the change into
            // every later caller (and into the page's own reads of the same
            // configuration). Copy it first, exactly like the MAIN-world hook.
            const roll = powerRollForKey(decodingKey(configuration));
            if (roll < 0.1 && info.powerEfficient !== undefined) {
              const copy = Object.assign({}, info);
              copy.powerEfficient = !copy.powerEfficient;
              log('[shapeshift][media] decodingInfo: Flipped powerEfficient');
              return copy;
            }

            // Keep supported and smooth as-is to avoid breaking playback
            return info;
          });
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedDecodingInfo);

        log('[shapeshift][media] navigator.mediaCapabilities.decodingInfo hooked');
      }
    });

    // Hook Encrypted Media Extensions (EME) - DRM capabilities
    safeWrap(() => {
      if (!navigator.requestMediaKeySystemAccess) return;

      const origRequestMediaKeySystemAccess = navigator.requestMediaKeySystemAccess;
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(navigator.requestMediaKeySystemAccess)) {
        // R3-08: assignment left an own enumerable `requestMediaKeySystemAccess`
        // on `navigator`, where the native method lives on `Navigator.prototype`.
        const installedRequestMediaKeySystemAccess = globalThis.ssDefineInterfaceMethod(
          navigator, 'requestMediaKeySystemAccess',
          function requestMediaKeySystemAccess (keySystem, supportedConfigurations) {
            // Track statistics
            globalThis.ssHookTrack('drmReads');

            globalThis.ssJitter();

            log(`[shapeshift][media] requestMediaKeySystemAccess called for ${keySystem}`);

            // Don't modify behavior, just add timing resistance and logging
            // Modifying DRM can break video playback
            return origRequestMediaKeySystemAccess.apply(this, arguments);
          });
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedRequestMediaKeySystemAccess);

        log('[shapeshift][media] navigator.requestMediaKeySystemAccess hooked');
      }
    });

    // AudioContext.sampleRate: deliberately NOT hooked.
    //
    // PROP-14: this block redefined `AudioContext.prototype.sampleRate` with a
    // pass-through getter that only added timing jitter - in the ISOLATED world,
    // where page script reads its own copy of the prototype and can never
    // observe it. So it shaped no surface, yet it installed, logged "hooked" and
    // made "media" count as an installed surface: a protection the page could
    // measure as absent. It also redefined an ENUMERABLE native accessor (real
    // Chromium has it on the prototype, enumerable) as `enumerable: false`,
    // deleting the name from `Object.keys(AudioContext.prototype)` - a one-line
    // detector.
    //
    // The rate is hardware-derived and there is nothing worth spoofing: a
    // mismatched rate breaks AudioContext construction for every legitimate
    // page. The rest of this file's media surface (canPlayType, codec support,
    // MediaRecorder, RTC codec order) stays patched, and the page-visible audio
    // sample data is handled by the audio hook in both worlds. Keeping a dead
    // wrapper is the one option this invariant forbids: an installer must not
    // report a surface it cannot actually shape.

    // Hook MediaRecorder to add timing resistance
    safeWrap(() => {
      if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return;

      const origIsTypeSupported = MediaRecorder.isTypeSupported;
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(MediaRecorder.isTypeSupported)) {
        // BUG-29: MediaRecorder used to roll its own ':rectype:' stream, so the
        // same type could be supported here and not in MediaSource (or the
        // reverse). It now reads the same per-codec record as both other APIs.
        MediaRecorder.isTypeSupported = function(type) {
          globalThis.ssHookTrack('mediaCodecReads');

          globalThis.ssJitter();

          // P0: `type` is caller-controlled and may be a Symbol or an object with
          // a throwing toString; calling .includes() on it threw TypeError where
          // the native method would simply return false. Coerce defensively.
          const typeStr = typeof type === 'string' ? type : String(type);
          // BUG-28: forward arguments verbatim (zero-argument call must throw).
          const result = origIsTypeSupported.apply(this, arguments);

          // P1: same rule as MediaSource - only upgrade absence to presence, so
          // a format the recorder really supports is never hidden.
          const record = codecRecordFor(typeStr);
          if (result === false && record && record.claimsSupport) {
            log(`[shapeshift][media] MediaRecorder.isTypeSupported: reported supported for ${typeStr}`);
            return true;
          }

          return result;
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(MediaRecorder.isTypeSupported);

        log('[shapeshift][media] MediaRecorder.isTypeSupported hooked');
      }
    });

    // P1 2.3: swap a private copy, indexed from (seed, kind), so two calls agree
    // and the shared native result is never mutated in place.
    function installRtpCapabilityHook (ctor, label, rollKey) {
      if (!ctor || !ctor.getCapabilities) return;
      const origGetCapabilities = ctor.getCapabilities;
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(ctor.getCapabilities)) {
        ctor.getCapabilities = function(kind) {
          globalThis.ssJitter();

          // BUG-28: `kind` is required; delegate a short call so the native
          // method throws its own TypeError.
          if (arguments.length === 0) return origGetCapabilities.apply(this, arguments);
          const capabilities = origGetCapabilities.apply(this, arguments);

          if (capabilities && capabilities.codecs && capabilities.codecs.length > 1) {
            const codecs = capabilities.codecs.slice();
            const roll = stableRoll(rollKey, kind || '');
            const idx1 = Math.floor(roll * codecs.length);
            const idx2 = (idx1 + 1 + Math.floor(roll * 997) % (codecs.length - 1)) % codecs.length;
            [codecs[idx1], codecs[idx2]] = [codecs[idx2], codecs[idx1]];

            const copy = Object.assign({}, capabilities);
            copy.codecs = codecs;
            log(`[shapeshift][media] ${label}.getCapabilities: Shuffled codec order for ${kind}`);
            return copy;
          }

          return capabilities;
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(ctor.getCapabilities);

        log(`[shapeshift][media] ${label}.getCapabilities hooked`);
      }
    }

    // Hook RTCRtpSender.getCapabilities (WebRTC codec fingerprinting)
    safeWrap(() => installRtpCapabilityHook(window.RTCRtpSender, 'RTCRtpSender', 'rtp-sender'));

    // Hook RTCRtpReceiver.getCapabilities
    safeWrap(() => installRtpCapabilityHook(window.RTCRtpReceiver, 'RTCRtpReceiver', 'rtp-receiver'));
  });
})();
