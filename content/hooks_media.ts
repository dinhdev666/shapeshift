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
      if (!hashString) return 1; // never flip when the hash is unavailable
      return hashString(seed + ':' + label + ':' + String(input)) / 4294967296;
    }

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'media');

    // IMP-20: `decodingInfo` is a data method of MediaCapabilities.prototype
    // natively (writable, enumerable, configurable), so assigning onto the
    // instance left `navigator.mediaCapabilities` owning a key real Chrome
    // never owns - `Object.keys()` answered ['decodingInfo'] where the native
    // answer is []. Define on the prototype, copy the flags off the descriptor
    // being replaced (AGENTS.md §3 rule 5), and fall back to the instance only
    // when the prototype is locked.
    function defineInterfaceMethod (holder, prop, wrapper) {
      const proto = Object.getPrototypeOf(holder) || holder;
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      const flags = {
        value: wrapper,
        writable: desc ? desc.writable : true,
        enumerable: desc ? desc.enumerable : false,
        configurable: true
      };
      try {
        Object.defineProperty(proto, prop, flags);
      } catch (e) {
        // A frozen prototype must not make the protection vanish silently.
        Object.defineProperty(holder, prop, flags);
      }
      return wrapper;
    }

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

          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
            globalThis.ssTimingUtils.executionJitter();
          }

          const result = origCanPlayType.call(this, type);

          // ORACLE-18: upgrade-only, from the SHARED per-codec record the
          // isTypeSupported hook below reads. The old 10 % maybe<->probably flip
          // could also DOWNGRADE a codec the engine really plays, and it used a
          // different key than isTypeSupported, so the two APIs contradicted
          // each other.
          const record = codecRecordFor(type);
          if (record && record.claimsSupport && result === 'maybe') {
            log(`[shapeshift][media] canPlayType: Changed "maybe" to "probably" for ${type}`);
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
          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
            globalThis.ssTimingUtils.executionJitter();
          }

          const result = origIsTypeSupported.call(this, type);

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
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(navigator.mediaCapabilities.decodingInfo)) {
        const installedDecodingInfo = defineInterfaceMethod(
          navigator.mediaCapabilities, 'decodingInfo', async function (configuration) {
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }

            const info = await origDecodingInfo.call(this, configuration);

            // Add subtle variations to the results.
            // Deterministic per configuration so two decodingInfo() calls for the
            // same input agree (10% of inputs flip).
            //
            // P1: `info` is the object the UA handed back and may be a cached or
            // shared instance, so flipping a field on it leaked the change into
            // every later caller (and into the page's own reads of the same
            // configuration). Copy it first, exactly like the MAIN-world hook.
            if (stableRoll('power', JSON.stringify(configuration)) < 0.1 && info.powerEfficient !== undefined) {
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
        const installedRequestMediaKeySystemAccess = defineInterfaceMethod(
          navigator, 'requestMediaKeySystemAccess',
          function requestMediaKeySystemAccess (keySystem, supportedConfigurations) {
            // Track statistics
            globalThis.ssHookTrack('drmReads');

            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }

            log(`[shapeshift][media] requestMediaKeySystemAccess called for ${keySystem}`);

            // Don't modify behavior, just add timing resistance and logging
            // Modifying DRM can break video playback
            return origRequestMediaKeySystemAccess.call(this, keySystem, supportedConfigurations);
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
        MediaRecorder.isTypeSupported = function(type) {
          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
          }

          // P0: `type` is caller-controlled and may be a Symbol or an object with
          // a throwing toString; calling .includes() on it threw TypeError where
          // the native method would simply return false. Coerce defensively.
          const typeStr = typeof type === 'string' ? type : String(type);
          const result = origIsTypeSupported.call(this, type);

          // Add very rare flips for uncommon formats (5% chance)
          const uncommonFormats = ['video/av1', 'audio/opus'];
          // P1: same rule as MediaSource - only upgrade absence to presence, so
          // a format the recorder really supports is never hidden.
          if (result === false &&
              uncommonFormats.some(fmt => typeStr.includes(fmt)) &&
              stableRoll('rectype', typeStr) < 0.05) {
            log(`[shapeshift][media] MediaRecorder.isTypeSupported: reported supported for ${typeStr}`);
            return true;
          }

          return result;
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(MediaRecorder.isTypeSupported);

        log('[shapeshift][media] MediaRecorder.isTypeSupported hooked');
      }
    });

    // Hook RTCRtpSender.getCapabilities (WebRTC codec fingerprinting)
    safeWrap(() => {
      if (!window.RTCRtpSender || !RTCRtpSender.getCapabilities) return;

      const origGetCapabilities = RTCRtpSender.getCapabilities;
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(RTCRtpSender.getCapabilities)) {
        RTCRtpSender.getCapabilities = function(kind) {
          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
          }

          const capabilities = origGetCapabilities.call(this, kind);

          // P1 2.3: the swap used to be drawn from a streaming PRNG on every
          // call and applied to the object the native method returned, so two
          // getCapabilities('video') calls disagreed and the shared native
          // result was mutated in place. Swap a private copy, indexed from
          // (seed, kind) so the order is stable across calls.
          if (capabilities && capabilities.codecs && capabilities.codecs.length > 1) {
            const codecs = capabilities.codecs.slice();
            const roll = stableRoll('rtp-sender', kind || '');
            const idx1 = Math.floor(roll * codecs.length);
            const idx2 = (idx1 + 1 + Math.floor(roll * 997) % (codecs.length - 1)) % codecs.length;
            [codecs[idx1], codecs[idx2]] = [codecs[idx2], codecs[idx1]];

            const copy = Object.assign({}, capabilities);
            copy.codecs = codecs;
            log(`[shapeshift][media] RTCRtpSender.getCapabilities: Shuffled codec order for ${kind}`);
            return copy;
          }

          return capabilities;
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(RTCRtpSender.getCapabilities);

        log('[shapeshift][media] RTCRtpSender.getCapabilities hooked');
      }
    });

    // Hook RTCRtpReceiver.getCapabilities
    safeWrap(() => {
      if (!window.RTCRtpReceiver || !RTCRtpReceiver.getCapabilities) return;

      const origGetCapabilities = RTCRtpReceiver.getCapabilities;
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(RTCRtpReceiver.getCapabilities)) {
        RTCRtpReceiver.getCapabilities = function(kind) {
          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
          }

          const capabilities = origGetCapabilities.call(this, kind);

          // Same fix as the sender above: copy, then swap deterministically.
          if (capabilities && capabilities.codecs && capabilities.codecs.length > 1) {
            const codecs = capabilities.codecs.slice();
            const roll = stableRoll('rtp-receiver', kind || '');
            const idx1 = Math.floor(roll * codecs.length);
            const idx2 = (idx1 + 1 + Math.floor(roll * 997) % (codecs.length - 1)) % codecs.length;
            [codecs[idx1], codecs[idx2]] = [codecs[idx2], codecs[idx1]];

            const copy = Object.assign({}, capabilities);
            copy.codecs = codecs;
            log(`[shapeshift][media] RTCRtpReceiver.getCapabilities: Shuffled codec order for ${kind}`);
            return copy;
          }

          return capabilities;
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(RTCRtpReceiver.getCapabilities);

        log('[shapeshift][media] RTCRtpReceiver.getCapabilities hooked');
      }
    });
  });
})();
