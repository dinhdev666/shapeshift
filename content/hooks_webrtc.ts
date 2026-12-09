// WebRTC fingerprint protection and IP leak prevention.
// Prevents real IP exposure even behind VPN, randomizes RTP fingerprints.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  // P2 7.2 (WebRTC mode): the three overlapping booleans are collapsed into one
  // tri-state. `off` is the pass-through, `block-host-srflx` strips the
  // candidates that carry an address, and `relay-only` is the strictest.
  // A config written by an older build has no `mode`, so the effective value is
  // derived from the legacy booleans. page_world_injector.js runs the identical
  // derivation, which is what keeps the two worlds from disagreeing.
  const WEBRTC_MODES = ['off', 'block-host-srflx', 'relay-only'];
  // IP-35: the live list and the live derivation are the ones
  // core/shared-tables.js publishes on `globalThis.ssSharedTables`, so this
  // world and the MAIN-world copy cannot drift. Both literals below stay as the
  // fallback (MAIN cannot load the core module at all), and the local function
  // body is the fallback derivation.
  const sharedTables = globalThis.ssSharedTables;
  const modes = (sharedTables && sharedTables.webrtcModes) || WEBRTC_MODES;
  function effectiveWebrtcMode (group) {
    const g = group || {};
    if (modes.indexOf(g.mode) !== -1) return g.mode;
    if (g.forceRelay === true) return 'relay-only';
    if (g.blockIPLeak === false) return 'off';
    return 'block-host-srflx';
  }
  const modeFor = (sharedTables && sharedTables.effectiveWebrtcMode) || effectiveWebrtcMode;

  installers.push(function installWebRTCHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'webrtc';
    installWebRTCHooks.surface = SURFACE;
    if (!env || !env.config?.enableWebRTCProtection) return;
    const { config } = env;
    // P2 7.2: one explicit policy replaces the overlapping booleans. `off` is a
    // real pass-through - the page keeps its native SDP - so the switch is no
    // longer a no-op that still looked active. The two protected modes both
    // strip address-bearing candidates; `relay-only` additionally pins
    // iceTransportPolicy so no host candidate is gathered at all.
    const webrtcMode = modeFor(config.webrtc);
    const blockIPLeak = webrtcMode !== 'off';
    const forceRelay = webrtcMode === 'relay-only';
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'webrtc');

    // R3-08: a native method lives on its interface PROTOTYPE, so assigning onto
    // the instance leaves an own enumerable key real Chrome never owns - one
    // `Object.keys(navigator.mediaDevices)` away from naming the extension.
    // Define on the prototype, copy the replaced flags, and fall back to the
    // instance only when the prototype is locked (the IMP-20 shape
    // hooks_media.js uses for `decodingInfo`).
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
        Object.defineProperty(holder, prop, flags);
      }
      return wrapper;
    }

    // P1 2.2/2.3: SDP fingerprint bytes, ICE credential suffixes and device
    // labels used to be drawn from the streaming PRNG inside each call, so two
    // setLocalDescription/enumerateDevices calls disagreed and the same SDP in
    // produced a different SDP out. Key them on (seed, input) instead, exactly
    // like the media and WebGL surfaces already do.
    const webrtcHash = globalThis.ssHashString;

    safeWrap(() => {
      if (!window.RTCPeerConnection) return;

      // GAP-44: this swap was the one patch in this file without the
      // ssStealth guard every sibling hook uses, so a second ISOLATED run (the
      // documented double install, or a second content-script execution)
      // wrapped the already wrapped constructor again - `webrtcCalls` then
      // counted twice per connection and the page could see two wrappers. Guard
      // on the constructor object itself, which is what gets replaced: the
      // marker goes on the wrapper BEFORE it is published, so the next run's
      // check finds it.
      if (globalThis.ssStealth && globalThis.ssStealth.isPatched(window.RTCPeerConnection)) return;

      const OrigRTCPeerConnection: any = window.RTCPeerConnection;

      // Proxy RTCPeerConnection constructor.
      //
      // IMP-27: the wrapper declares no formal parameters so `length` is 0,
      // exactly like the native constructor. The old
      // `(configuration, constraints)` signature reported length 2, a shape no
      // real RTCPeerConnection has, and the arguments are read from
      // `arguments` instead.
      window.RTCPeerConnection = function RTCPeerConnection () {
        const configuration = arguments[0];
        const constraints = arguments[1];

        // Track statistics
        globalThis.ssHookTrack('webrtcCalls');

        log('[shapeshift][webrtc] RTCPeerConnection created');

        // Never mutate the caller's configuration object: the page owns it, may
        // have frozen it, and may read it back to see what it passed. Build a
        // private copy when the relay policy has to be forced.
        let effectiveConfiguration = configuration;
        if (forceRelay) {
          effectiveConfiguration = Object.assign({}, configuration || {}, {
            iceTransportPolicy: 'relay'
          });
          log('[shapeshift][webrtc] Forced relay-only ICE');
        }

        const pc = new OrigRTCPeerConnection(effectiveConfiguration, constraints);

        // Hook createOffer
        const origCreateOffer = pc.createOffer;
        // R3-03: `pc.createOffer` on a fresh connection is the SHARED
        // `RTCPeerConnection.prototype.createOffer`, so marking the captured
        // native made this guard true for every LATER connection: the wrappers
        // were installed on connection #1 only and every later one silently kept
        // the native methods (no candidate stripping, no relay pin, no timing
        // resistance). Guard on the value in place and mark the INSTALLED
        // wrapper - the GAP-85 shape hooks_sensors.js already uses.
        if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(pc.createOffer)) {
          pc.createOffer = function (options) {
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }

            // Force relay candidates if configured. Same rule as the
            // constructor: pass a copy, never mutate the page's options object.
            if (forceRelay && options) {
              arguments[0] = Object.assign({}, options, { iceTransportPolicy: 'relay' });
            }

            log('[shapeshift][webrtc] createOffer called');
            return origCreateOffer.apply(this, arguments);
          };
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(pc.createOffer);
        }

        // Hook createAnswer
        const origCreateAnswer = pc.createAnswer;
        // R3-03: mark the installed wrapper, not the shared prototype native.
        if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(pc.createAnswer)) {
          pc.createAnswer = function (_options) {
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }

            log('[shapeshift][webrtc] createAnswer called');
            return origCreateAnswer.apply(this, arguments);
          };
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(pc.createAnswer);
        }

        // Hook setLocalDescription to filter SDP
        const origSetLocalDescription = pc.setLocalDescription;
        // R3-03: mark the installed wrapper, not the shared prototype native.
        if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(pc.setLocalDescription)) {
          pc.setLocalDescription = function (description) {
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }

            if (description && description.sdp) {
              let modifiedSdp = description.sdp;

              // Block IP leak: drop host and srflx candidates.
              // Replacing a whole line with '' leaves a blank line behind, which
              // both corrupts the SDP layout and makes the before/after line
              // count identical (so `removed` was always 0). Filter the lines
              // out instead and count what was actually dropped.
              if (blockIPLeak) {
                // SDP is CRLF-terminated; splitting on '\n' leaves a trailing
                // '\r' on every line, so / typ host( |$)/ never matched and no
                // candidate was ever removed. Split on both terminators.
                const lines = modifiedSdp.split(/\r?\n/);
                const kept = [];
                let removed = 0;
                for (const line of lines) {
                  if (/^a=candidate:/.test(line) && (/ typ host( |$)/.test(line) || / typ srflx( |$)/.test(line))) {
                    removed++;
                    continue;
                  }
                  kept.push(line);
                }
                if (removed > 0) {
                  // Round 6 (J): MAIN re-emits '\r\n' (B7) because an SDP whose
                  // lines are LF-only is not what any browser produces; this copy
                  // still joined with '\n', so the two worlds handed the page two
                  // shapes of the same description.
                  modifiedSdp = kept.join('\r\n');
                  log(`[shapeshift][webrtc] Removed ${removed} candidate lines to prevent IP leak`);
                }
              }

              // P0: the `a=fingerprint:` DTLS line and `a=ice-ufrag` / `a=ice-pwd`
              // are the handshake credentials themselves. Rewriting any of them
              // (as this file used to, and as MAIN world already stopped doing)
              // makes the SDP inconsistent with what the browser will actually
              // negotiate: ICE never authenticates, DTLS never validates the peer
              // certificate, and every real call silently fails. The SDP it can
              // still safely scrub is the candidate list above.

              // P1 2.13: hand back a real RTCSessionDescription. A plain
              // {type, sdp} object breaks libraries (adapter.js,
              // mediasoup-client) that check instanceof or call methods on the
              // description before passing it on.
              let modifiedDesc;
              try {
                modifiedDesc = new RTCSessionDescription({ type: description.type, sdp: modifiedSdp });
              } catch (e) {
                modifiedDesc = { type: description.type, sdp: modifiedSdp };
              }

              return origSetLocalDescription.call(this, modifiedDesc);
            }

            return origSetLocalDescription.apply(this, arguments);
          };
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(pc.setLocalDescription);
        }

        // Hook setRemoteDescription
        const origSetRemoteDescription = pc.setRemoteDescription;
        // R3-03: mark the installed wrapper, not the shared prototype native.
        if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(pc.setRemoteDescription)) {
          pc.setRemoteDescription = function () {
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }

            log('[shapeshift][webrtc] setRemoteDescription called');
            return origSetRemoteDescription.apply(this, arguments);
          };
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(pc.setRemoteDescription);
        }

        // Hook addIceCandidate to filter candidates
        const origAddIceCandidate = pc.addIceCandidate;
        // R3-03: mark the installed wrapper, not the shared prototype native.
        if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(pc.addIceCandidate)) {
          pc.addIceCandidate = function (candidate) {
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }

            // P1: the blocked path returned a bare Promise, so the caller could
            // not tell whether the candidate had actually been added and any
            // `await addIceCandidate(x)` resolved a tick early. Hand back the
            // native call's own promise when the candidate is allowed through,
            // and a resolved promise shaped like it when the candidate is
            // dropped - never a different thenable identity than the native one.
            const raw = candidate && typeof candidate === 'object' ? candidate.candidate : null;
            if (blockIPLeak && typeof raw === 'string' &&
                (raw.indexOf('typ host') !== -1 || raw.indexOf('typ srflx') !== -1)) {
              log('[shapeshift][webrtc] Blocked ICE candidate:', raw.substring(0, 50));
              // P1 3.3: this branch used to hand back a bare Promise.resolve(),
              // which is a different thenable identity than the native method's
              // promise and can never reject - a one-line shape oracle. Call the
              // native method with no candidate (a legal no-op that resolves) so
              // the caller still gets a real native promise; fall back only if
              // even that throws.
              try {
                return origAddIceCandidate.call(this);
              } catch (e) {
                return Promise.resolve();
              }
            }

            return origAddIceCandidate.apply(this, arguments);
          };
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(pc.addIceCandidate);
        }

        return pc;
      };

      // IMP-27: copy `prototype` only. `Object.setPrototypeOf(wrapper,
      // OrigRTCPeerConnection)` made `Object.getPrototypeOf(RTCPeerConnection)`
      // the native constructor where a real one answers
      // Function.prototype - a one-line tell, and it also inherited the
      // native's static members through a chain no page can produce.
      window.RTCPeerConnection.prototype = OrigRTCPeerConnection.prototype;
      // GAP-44: mark the wrapper that is now published as the constructor, so a
      // second install returns at the guard above instead of wrapping again.
      if (globalThis.ssStealth) globalThis.ssStealth.markPatched(window.RTCPeerConnection);

      log('[shapeshift][webrtc] RTCPeerConnection hooked successfully');
    });

    // Hook getUserMedia to prevent device enumeration fingerprinting
    safeWrap(() => {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        const origGetUserMedia = navigator.mediaDevices.getUserMedia;
        // R3-03/R3-08: guard on the INSTALLED value (which is the prototype
        // member this helper replaces) and define it on the prototype, so a
        // second ISOLATED install returns here instead of stacking a second
        // wrapper, and the realm owns no key its native does not.
        if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(navigator.mediaDevices.getUserMedia)) {
          const installedGetUserMedia = defineInterfaceMethod(
            navigator.mediaDevices, 'getUserMedia',
            function getUserMedia () {
              if (globalThis.ssTimingUtils) {
                globalThis.ssTimingUtils.randomDelaySync();
              }
              log('[shapeshift][webrtc] getUserMedia called');
              return origGetUserMedia.apply(this, arguments);
            });
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedGetUserMedia);
        }
      }
    });

    // Hook enumerateDevices to randomize device IDs and spoof labels
    if (config.enableMediaDeviceProtection) {
      safeWrap(() => {
        if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;

        const origEnumerateDevices = navigator.mediaDevices.enumerateDevices;
        // R3-03/R3-08: guard on the INSTALLED member and define the wrapper on
        // the prototype, so a second ISOLATED install returns here instead of
        // stacking a second layer, and the realm owns no key its native does not.
        if (globalThis.ssStealth && !globalThis.ssStealth.isPatched(navigator.mediaDevices.enumerateDevices)) {
          const installedEnumerateDevices = async function enumerateDevices () {
            if (globalThis.ssTimingUtils) {
              globalThis.ssTimingUtils.randomDelaySync();
            }

            const devices = await origEnumerateDevices.call(this);
            const randomizeIds = config.mediaDevices?.randomizeDeviceIds !== false;
            const spoofLabels = config.mediaDevices?.spoofDeviceLabels !== false;

            if (!randomizeIds && !spoofLabels) {
              return devices;
            }

            // ORACLE-07: a real MediaDeviceInfo id is 43 characters of
            // unpadded base64url, not eight hex digits. Eight FNV folds over
            // the same key give 32 bytes; the encoding is byte-identical to
            // `base64UrlFromHash()` in page_world_injector.js, so the two
            // worlds keep agreeing on the id while looking native.
            const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
            function base64UrlFromHash (value) {
              const bytes = new Uint8Array(32);
              for (let word = 0; word < 8; word++) {
                const s = String(value) + '#' + word;
                let hash = 0x811c9dc5;
                for (let i = 0; i < s.length; i++) {
                  hash ^= s.charCodeAt(i);
                  hash = Math.imul(hash, 0x01000193) >>> 0;
                }
                bytes[word * 4] = hash & 0xff;
                bytes[word * 4 + 1] = (hash >>> 8) & 0xff;
                bytes[word * 4 + 2] = (hash >>> 16) & 0xff;
                bytes[word * 4 + 3] = (hash >>> 24) & 0xff;
              }
              let out = '';
              for (let i = 0; i < bytes.length; i += 3) {
                const b0 = bytes[i];
                const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
                const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
                out += B64URL[b0 >>> 2];
                out += B64URL[((b0 & 0x03) << 4) | (b1 >>> 4)];
                if (i + 1 < bytes.length) out += B64URL[((b1 & 0x0f) << 2) | (b2 >>> 6)];
                if (i + 2 < bytes.length) out += B64URL[b2 & 0x3f];
              }
              return out;
            }

            // P1: a plain object literal loses MediaDeviceInfo, so
            // `devices[0] instanceof MediaDeviceInfo` was false for every
            // entry and the `.toJSON()` method disappeared - a one-line
            // oracle.
            //
            // IMP-22: a Proxy over the NATIVE device, not a copy. The copy was
            // `Object.create(proto)` plus four non-enumerable own accessors, so
            // `Object.getOwnPropertyNames(device)` answered
            // ['deviceId','groupId','kind','label'] where a native
            // MediaDeviceInfo owns nothing - and the own list was the same four
            // names on every entry. The proxy keeps the native target (so
            // `instanceof`, `toJSON` and the prototype are the real ones),
            // answers the spoofed fields from `get`, and reports no own keys.
            const modifiedDevices = devices.map((device, _index) => {
              let deviceId = device.deviceId;
              let groupId = device.groupId;
              let label = device.label;

              // Randomize device IDs deterministically.
              // P1 (world split): this used `env.seed + index`, so the ISOLATED
              // copy of enumerateDevices reported a different deviceId for the
              // same physical device than the MAIN-world hook - two answers for
              // one page. Key it on (seed, kind, deviceId), exactly like
              // page_world_injector.js does, so both worlds agree.
              if (randomizeIds && device.deviceId) {
                // Same key and same encoding as page_world_injector.js: ':dev:'
                // carries the kind, ':grp:' deliberately does not.
                //
                // ORACLE-07: both ids used to be an 'ss-' / 'ss-group-' prefix
                // followed by eight hex digits, which no browser produces - a
                // native MediaDeviceInfo id is a 43-character base64url string
                // with no vendor prefix. The prefix named the extension to any
                // page that called enumerateDevices once, so the id is now the
                // same 32-byte, unpadded base64url encoding the MAIN world uses.
                const salt = (env.seed >>> 0) || 0;
                deviceId = base64UrlFromHash(salt + ':dev:' + device.kind + ':' + device.deviceId);
                if (device.groupId) {
                  groupId = base64UrlFromHash(salt + ':grp:' + device.groupId);
                }
              }

              // Spoof device labels
              if (spoofLabels && device.label) {
                const genericLabels = {
                  audioinput: ['Microphone', 'Default Microphone', 'Internal Microphone'],
                  audiooutput: ['Speaker', 'Default Speaker', 'Internal Speaker'],
                  videoinput: ['Camera', 'Default Camera', 'Built-in Camera']
                };

                const labels = genericLabels[device.kind] || ['Device'];
                // Same key as MAIN: ':label:' over the real deviceId (or kind),
                // taken modulo the list. The old path rolled a 0..1 fraction off
                // a different ':webrtc:' stream, so the two worlds chose
                // different labels for one device.
                const labelHash = webrtcHash || globalThis.ssHashString;
                label = labels[labelHash(((env.seed >>> 0) || 0) + ':label:' + (device.deviceId || device.kind)) % labels.length];
                log(`[shapeshift][media] Spoofed label: ${device.label} → ${label}`);
              }

              // IP-32: the bound member is cached per property name. A fresh
              // `.bind(target)` per read made `device.toJSON === device.toJSON`
              // false, where a native MediaDeviceInfo keeps one stable member
              // per name - the same class of tell IP-24 fixed for
              // MediaQueryList. Forwarding against the target (not the receiver)
              // keeps `this` off the Proxy, which would raise Illegal
              // invocation on a native accessor.
              const boundMembers = new Map();
              return new Proxy(device, {
                get (target, prop) {
                  if (prop === 'deviceId') return deviceId;
                  if (prop === 'groupId') return groupId;
                  if (prop === 'label') return label;
                  const value = Reflect.get(target, prop, target);
                  if (typeof value !== 'function') return value;
                  let bound = boundMembers.get(prop);
                  if (!bound) {
                    bound = value.bind(target);
                    boundMembers.set(prop, bound);
                  }
                  return bound;
                },
                ownKeys () {
                  return [];
                }
              });
            });

            log(`[shapeshift][media] enumerateDevices: ${devices.length} devices, IDs randomized: ${randomizeIds}, labels spoofed: ${spoofLabels}`);
            return modifiedDevices;
          };
          defineInterfaceMethod(navigator.mediaDevices, 'enumerateDevices', installedEnumerateDevices);
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedEnumerateDevices);

          log('[shapeshift][media] enumerateDevices hooked successfully');
        }
      });
    }
  });
})();
