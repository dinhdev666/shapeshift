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
    if (!env) return;
    const { config } = env;
    // BUG-25: media-device protection is its own surface gate. The whole
    // installer used to return unless enableWebRTCProtection was on, so a
    // config with only enableMediaDeviceProtection left enumerateDevices real
    // in this world while the MAIN world spoofed it. Run when either gate is
    // on and keep the two halves under their own predicates.
    const webrtcEnabled = !!config.enableWebRTCProtection;
    const mediaDevicesEnabled = !!config.enableMediaDeviceProtection;
    if (!webrtcEnabled && !mediaDevicesEnabled) return;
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
    // hooks_media.js uses for `decodingInfo`). The definer itself is shared
    // with the other hook files through content/hook_support.js
    // (ssDefineInterfaceMethod), so the descriptor written here is literally the
    // same code.

    // P1 2.2/2.3: SDP fingerprint bytes, ICE credential suffixes and device
    // labels used to be drawn from the streaming PRNG inside each call, so two
    // setLocalDescription/enumerateDevices calls disagreed and the same SDP in
    // produced a different SDP out. Key them on (seed, input) instead, exactly
    // like the media and WebGL surfaces already do.
    const webrtcHash = globalThis.ssHashString;

    if (webrtcEnabled) {
      safeWrap(() => {
        if (!window.RTCPeerConnection) return;

        // GAP-44 / BUG-33: guard on the constructor actually in place and mark
        // the installed wrapper. A second ISOLATED run must not stack another
        // layer around the constructor or its prototype methods.
        if (globalThis.ssStealth && globalThis.ssStealth.isPatched(window.RTCPeerConnection)) return;

        const OrigRTCPeerConnection: any = window.RTCPeerConnection;
        const rtcpProto = OrigRTCPeerConnection.prototype;

        // BUG-33 / MAIN parity: patch the prototype methods once, with native
        // names, arities and descriptor flags - never own enumerable wrappers on
        // every connection. `no own enumerable methods` and
        // `pc.createOffer === RTCPeerConnection.prototype.createOffer` are both
        // native invariants.
        function installProtoMethod (name, arity, factory) {
          const desc = Object.getOwnPropertyDescriptor(rtcpProto, name);
          if (!desc || typeof desc.value !== 'function') return;
          if (globalThis.ssStealth && globalThis.ssStealth.isPatched(desc.value)) return;
          const orig = desc.value;
          const installed = factory(orig);
          Object.defineProperty(installed, 'name', { value: name, configurable: true });
          Object.defineProperty(installed, 'length', { value: arity, configurable: true });
          Object.defineProperty(rtcpProto, name, {
            value: installed,
            writable: desc.writable === true,
            enumerable: desc.enumerable === true,
            configurable: true
          });
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installed);
        }

        // createOffer(options?) - native length 0.
        installProtoMethod('createOffer', 0, (orig) => function () {
          globalThis.ssJitter();
          if (forceRelay && arguments.length > 0 && arguments[0]) {
            const options = arguments[0];
            const copy = Object.assign({}, options, { iceTransportPolicy: 'relay' });
            log('[shapeshift][webrtc] createOffer called');
            return orig.call(this, copy);
          }
          log('[shapeshift][webrtc] createOffer called');
          return orig.apply(this, arguments);
        });

        // createAnswer(options?) - native length 0.
        installProtoMethod('createAnswer', 0, (orig) => function () {
          globalThis.ssJitter();
          log('[shapeshift][webrtc] createAnswer called');
          return orig.apply(this, arguments);
        });

        // setLocalDescription(description?) - native length 0. Scrub host and
        // srflx candidate lines from the SDP and hand back a real
        // RTCSessionDescription so instanceof/method checks keep working.
        installProtoMethod('setLocalDescription', 0, (orig) => function () {
          globalThis.ssJitter();
          const description = arguments[0];
          if (description && description.sdp) {
            let modifiedSdp = description.sdp;
            let changed = false;
            if (blockIPLeak) {
              // SDP is CRLF-terminated; split on both terminators and re-emit
              // CRLF so the scrubbed description keeps the native shape.
              const lines = modifiedSdp.split(/\r?\n/);
              const kept: string[] = [];
              let removed = 0;
              for (const line of lines) {
                if (/^a=candidate:/.test(line) && (/ typ host( |$)/.test(line) || / typ srflx( |$)/.test(line))) {
                  removed++;
                  continue;
                }
                kept.push(line);
              }
              if (removed > 0) {
                modifiedSdp = kept.join('\r\n');
                changed = true;
                log(`[shapeshift][webrtc] Removed ${removed} candidate lines to prevent IP leak`);
              }
            }
            let modifiedDesc;
            try {
              modifiedDesc = new RTCSessionDescription({ type: description.type, sdp: modifiedSdp });
            } catch (_) {
              modifiedDesc = { type: description.type, sdp: modifiedSdp };
            }
            if (!changed && arguments.length === 1) return orig.call(this, modifiedDesc);
            const callArgs = Array.prototype.slice.call(arguments);
            callArgs[0] = modifiedDesc;
            return orig.apply(this, callArgs);
          }
          return orig.apply(this, arguments);
        });

        // setRemoteDescription(description) - required argument, native length 1.
        installProtoMethod('setRemoteDescription', 1, (orig) => function () {
          globalThis.ssJitter();
          log('[shapeshift][webrtc] setRemoteDescription called');
          return orig.apply(this, arguments);
        });

        // addIceCandidate(candidate?) - native length 0. A blocked candidate is
        // answered with the native no-argument call's own promise so the caller
        // still gets a real thenable, never a bare Promise.resolve.
        installProtoMethod('addIceCandidate', 0, (orig) => function () {
          globalThis.ssJitter();
          const candidate = arguments[0];
          const raw = candidate && typeof candidate === 'object' ? candidate.candidate : null;
          if (blockIPLeak && typeof raw === 'string' &&
              (raw.indexOf('typ host') !== -1 || raw.indexOf('typ srflx') !== -1)) {
            log('[shapeshift][webrtc] Blocked ICE candidate:', raw.substring(0, 50));
            try {
              return orig.call(this);
            } catch (_) {
              return Promise.resolve();
            }
          }
          return orig.apply(this, arguments);
        });

        // BUG-33: a plain function wrapper made bare calls succeed where the
        // native constructor throws, and returned a base instance for
        // subclasses. Delegate the bare call (native TypeError stands), and use
        // Reflect.construct with new.target so `class X extends RTCPeerConnection`
        // produces an X instance whose prototype chain ends at the shared native
        // prototype.
        const installedConstructor = function RTCPeerConnection () {
          // BUG-33: a WebIDL constructor cannot be called without `new`; throw
          // the same TypeError the native constructor raises.
          if (!new.target) {
            throw new TypeError("Failed to construct 'RTCPeerConnection': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
          }
          // Track statistics
          globalThis.ssHookTrack('webrtcCalls');
          log('[shapeshift][webrtc] RTCPeerConnection created');

          // Never mutate the caller's configuration object: the page owns it,
          // may have frozen it, and may read it back to see what it passed.
          let effectiveConfiguration = arguments[0];
          if (forceRelay) {
            effectiveConfiguration = Object.assign({}, effectiveConfiguration || {}, {
              iceTransportPolicy: 'relay'
            });
            log('[shapeshift][webrtc] Forced relay-only ICE');
          }
          const args: any[] = [];
          if (arguments.length === 0) {
            if (forceRelay) args.push(effectiveConfiguration);
          } else {
            args.push(effectiveConfiguration);
            for (let i = 1; i < arguments.length; i++) args.push(arguments[i]);
          }
          return Reflect.construct(OrigRTCPeerConnection, args, new.target);
        };

        window.RTCPeerConnection = installedConstructor;
        // Copy `prototype` only: a native constructor's [[Prototype]] is
        // Function.prototype, not the constructor it replaces.
        installedConstructor.prototype = OrigRTCPeerConnection.prototype;
        // Static generateCertificate, with the native descriptor flags.
        try {
          const staticDesc = Object.getOwnPropertyDescriptor(OrigRTCPeerConnection, 'generateCertificate');
          if (staticDesc && typeof staticDesc.value === 'function') {
            Object.defineProperty(installedConstructor, 'generateCertificate', {
              value: staticDesc.value,
              writable: staticDesc.writable === true,
              enumerable: staticDesc.enumerable === true,
              configurable: true
            });
          }
        } catch (_) { /* keep the wrapper without the static */ }
        // GAP-60: `new RTCPeerConnection().constructor` must name this wrapper.
        try {
          const ctorDesc = Object.getOwnPropertyDescriptor(rtcpProto, 'constructor');
          Object.defineProperty(rtcpProto, 'constructor', {
            value: installedConstructor,
            writable: true,
            enumerable: ctorDesc ? ctorDesc.enumerable === true : false,
            configurable: true
          });
        } catch (_) { /* frozen prototype: instanceof still holds */ }
        // GAP-44: mark the wrapper now published as the constructor.
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedConstructor);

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
          const installedGetUserMedia = globalThis.ssDefineInterfaceMethod(
            navigator.mediaDevices, 'getUserMedia',
            function getUserMedia () {
              globalThis.ssJitter();
              log('[shapeshift][webrtc] getUserMedia called');
              return origGetUserMedia.apply(this, arguments);
            });
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedGetUserMedia);
        }
      }
    });

    }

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
            globalThis.ssJitter();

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

              // IP-32 / BUG-25: the bound member is cached per property name. A
              // fresh `.bind(target)` per read made `device.toJSON ===
              // device.toJSON` false, where a native MediaDeviceInfo keeps one
              // stable member per name. Binding toJSON to the real target was
              // also a leak: it serialized the real deviceId/groupId/label, so
              // `JSON.stringify(device)` defeated the proxy. toJSON is hoisted
              // once with the native name/arity and answers the spoofed fields.
              const toJSON = function toJSON () {
                return {
                  deviceId: deviceId,
                  groupId: groupId,
                  kind: device.kind,
                  label: label
                };
              };
              const boundMembers = new Map();
              return new Proxy(device, {
                get (target, prop) {
                  if (prop === 'deviceId') return deviceId;
                  if (prop === 'groupId') return groupId;
                  if (prop === 'label') return label;
                  if (prop === 'toJSON') return toJSON;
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
          globalThis.ssDefineInterfaceMethod(navigator.mediaDevices, 'enumerateDevices', installedEnumerateDevices);
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedEnumerateDevices);

          log('[shapeshift][media] enumerateDevices hooked successfully');
        }
      });
    }
  });
})();
