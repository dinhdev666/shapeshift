// WebGL fingerprint mutation: jitter numeric params and mask vendor strings.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installWebGLHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'webgl';
    installWebGLHooks.surface = SURFACE;
    // BUG-28: the master is the only key that decides this surface. The
    // retired enableWebGLMasking flag is folded into it by core/config.js when the
    // config is read, and removed there, so a stored legacy `false` cannot
    // sit invisibly on top of the switch the control room renders.
    if (!env) return;
    if (!env.config?.enableWebGlProtection) return;
    const { config, seed } = env;

    // P1 2.1: every read must be stable. Two getParameter(VENDOR) calls used to
    // return two different strings because the value was drawn from a streaming
    // PRNG - a one-line detector. All derivations below are keyed on
    // (seed, param, value) instead, exactly like canvas/audio already do.
    //
    // The `stableSuffix(param, value)` helper that used to sit here was dead
    // code: no call site ever invoked it, and it hashed a different key
    // (`:webgl:`) than the live jitter path (`:wgl:`), so it could only ever
    // have re-introduced a divergence from the MAIN world. Removed rather than
    // left as a trap.
    const hashString = globalThis.ssHashString;
    // Must match page_world_injector.js (webglJitter ?? 2). A divergent default
    // made the two worlds perturb by different magnitudes.
    const jitter = config.webglJitter ?? 2;
    const maskVendors = config.maskWebGLVendorStrings !== false;
    const shuffleExt = config.shuffleWebGLExtensions !== false;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    // Parameters whose exact value IS the fingerprint (hardware limits).
    const INTEGER_LIMIT_PARAMS = new Set([
      0x0D33 /* MAX_TEXTURE_SIZE */, 0x851C /* MAX_3D_TEXTURE_SIZE */,
      0x8073 /* MAX_ARRAY_TEXTURE_LAYERS */, 0x8869 /* MAX_VERTEX_ATTRIBS */,
      0x8B4D /* MAX_COMBINED_UNIFORM_BLOCKS */, 0x8DFB /* MAX_ELEMENT_INDEX */,
      0x8B4C /* MAX_UNIFORM_BLOCK_SIZE */, 0x0D3A /* MAX_VIEWPORT_DIMS */
    ]);
    const isIntegerValue = (v) => typeof v === 'number' && Number.isInteger(v);

    // Read the UNMASKED_* params by their literal enum values: the gl.UNMASKED_*
    // constants are undefined until WEBGL_debug_renderer_info is enabled, so a
    // `filter(Boolean)` silently dropped both and left 0x9245 / 0x9246 exposed.
    const UNMASKED_VENDOR = 0x9245;
    const UNMASKED_RENDERER = 0x9246;

    // Same GPU personas and the same seed key as the MAIN world, so both worlds
    // report the identical vendor/renderer pair.
    // P2 7.2 (coherent persona): page_world_injector.js owns one ':persona' OS
    // pick that the UA platform, the WebGL renderer and the WebGPU adapter all
    // share. This world must filter with the SAME key over the SAME list, or
    // the ISOLATED copy (which test_fingerprint.js samples) would report a
    // different renderer than the page - a cross-world divergence that is
    // itself a fingerprint.
    const PERSONA_OS = ['windows', 'mac', 'linux'];
    // P2 7.4: an explicit profile pins the family; 'auto' keeps the derived
    // pick. Must mirror page_world_injector.js exactly, or the ISOLATED copy
    // (which test_fingerprint.js samples) would report a different renderer
    // than the page.
    const personaOs = PERSONA_OS.indexOf(config.persona) !== -1
      ? config.persona
      : (hashString
        ? PERSONA_OS[hashString(((seed >>> 0) || 0) + ':persona') % PERSONA_OS.length]
        : 'windows');
    const GPU_PERSONAS_ALL = [
      // Windows — NVIDIA
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      // Windows — Intel
      { os: 'windows', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      // Windows — AMD
      { os: 'windows', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 580 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { os: 'windows', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      // macOS — Apple silicon
      { os: 'mac', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M1, OpenGL 4.1)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M2, OpenGL 4.1)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M3, OpenGL 4.1)' },
      { os: 'mac', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, Apple M1 Pro, OpenGL 4.1)' },
      // macOS — Intel
      { os: 'mac', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel Iris Plus Graphics 655 OpenGL 4.1)' },
      // Linux — Mesa / OpenGL
      { os: 'linux', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (CML GT2), OpenGL 4.6 (Core Profile) Mesa 21.2.6)' },
      { os: 'linux', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics (DG1 GT1), OpenGL 4.6 (Core Profile) Mesa 22.3.0)' },
      { os: 'linux', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 580 (POLARIS10, DRM 3.40.0, LLVM 12.0.1), OpenGL 4.6 (Core Profile) Mesa 21.2.6)' },
      { os: 'linux', vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (NAVI23, DRM 3.40.0, LLVM 15.0.0), OpenGL 4.6 (Core Profile) Mesa 22.3.0)' },
      { os: 'linux', vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 OpenGL 4.6 (Core Profile) Mesa 21.2.6)' }
    ];
    const GPU_PERSONAS = GPU_PERSONAS_ALL.filter((p) => p.os === personaOs);
    const gpuPersona = hashString
      ? GPU_PERSONAS[hashString(((seed >>> 0) || 0) + ':gpu') % GPU_PERSONAS.length]
      : GPU_PERSONAS[0];
    const GPU_VENDOR_STRING = gpuPersona.vendor;
    const GPU_RENDERER_STRING = gpuPersona.renderer;

    // ORACLE-11 (limits + extension coherence): the renderer string was a
    // persona while the hardware limits and the extension list were the HOST's,
    // so one getParameter call could name an "Apple M1" beside D3D11-only
    // extensions. Each driver family answers from one table, picked from the
    // renderer string itself so the limits can never describe a different GPU.
    // This table MUST stay identical to GL_FAMILIES in page_world_injector.js.
    // Generated from core/shared-tables.ts; do not edit by hand.
    const GL_FAMILIES = {
      apple: {
        limits: {
          0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [16384, 16384],
          0x8869: 16, 0x8DFB: 1024, 0x8DFC: 30, 0x8B4C: 16, 0x8872: 16,
          0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
          0x8A30: 65536, 0x8A2E: 24, 0x8D6B: 2147483647
        },
        extensions: [
          'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc',
          'WEBGL_compressed_texture_etc1', 'WEBGL_compressed_texture_pvrtc',
          'EXT_color_buffer_float'
        ]
      },
      nvidia: {
        limits: {
          0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [32767, 32767],
          0x8869: 16, 0x8DFB: 4096, 0x8DFC: 30, 0x8B4C: 16, 0x8872: 16,
          0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
          0x8A30: 65536, 0x8A2E: 84, 0x8D6B: 2147483647
        },
        extensions: ['ANGLE_instanced_arrays', 'WEBGL_compressed_texture_s3tc_srgb']
      },
      amd: {
        limits: {
          0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [16384, 16384],
          0x8869: 16, 0x8DFB: 4096, 0x8DFC: 32, 0x8B4C: 16, 0x8872: 16,
          0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
          0x8A30: 65536, 0x8A2E: 36, 0x8D6B: 2147483647
        },
        extensions: ['ANGLE_instanced_arrays']
      },
      intel: {
        limits: {
          0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [32767, 32767],
          0x8869: 16, 0x8DFB: 1024, 0x8DFC: 30, 0x8B4C: 16, 0x8872: 16,
          0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
          0x8A30: 65536, 0x8A2E: 24, 0x8D6B: 2147483647
        },
        extensions: ['ANGLE_instanced_arrays']
      },
      mesa: {
        limits: {
          0x0D33: 16384, 0x851C: 16384, 0x84E8: 16384, 0x0D3A: [16384, 16384],
          0x8869: 16, 0x8DFB: 2048, 0x8DFC: 32, 0x8B4C: 16, 0x8872: 16,
          0x8B4D: 32, 0x8DFD: 1024, 0x8073: 2048, 0x88FF: 2048,
          0x8A30: 65536, 0x8A2E: 36, 0x8D6B: 2147483647
        },
        extensions: [
          'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc',
          'WEBGL_compressed_texture_etc1', 'EXT_color_buffer_float'
        ]
      }
    };
    // Extensions every desktop family reports, so filtering never empties the
    // list. Must stay identical to GL_COMMON_EXTENSIONS in the MAIN world.
    // Generated from core/shared-tables.ts; do not edit by hand.
    const GL_COMMON_EXTENSIONS = [
      'ANGLE_instanced_arrays', 'EXT_blend_minmax', 'EXT_clip_control',
      'EXT_color_buffer_half_float', 'EXT_conservative_depth', 'EXT_depth_clamp',
      'EXT_disjoint_timer_query', 'EXT_float_blend', 'EXT_frag_depth',
      'EXT_polygon_offset_clamp', 'EXT_render_snorm', 'EXT_shader_texture_lod',
      'EXT_sRGB', 'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc',
      'EXT_texture_filter_anisotropic', 'EXT_texture_mirror_clamp_to_edge',
      'EXT_texture_norm16', 'KHR_parallel_shader_compile', 'OES_element_index_uint',
      'OES_fbo_render_sample', 'OES_sample_variables',
      'OES_shader_multisample_interpolation', 'OES_standard_derivatives',
      'OES_texture_float', 'OES_texture_float_linear', 'OES_texture_half_float',
      'OES_texture_half_float_linear', 'OES_vertex_array_object',
      'WEBGL_blend_func_extended', 'WEBGL_clip_cull_distance',
      'WEBGL_color_buffer_float', 'WEBGL_compressed_texture_s3tc',
      'WEBGL_debug_renderer_info', 'WEBGL_debug_shaders', 'WEBGL_depth_texture',
      'WEBGL_draw_buffers', 'WEBGL_lose_context', 'WEBGL_multi_draw',
      'WEBGL_polygon_mode', 'WEBGL_provoking_vertex',
      'WEBGL_render_shared_exponent', 'WEBGL_shader_pixel_local_storage',
      'WEBGL_stencil_texturing', 'WEBGL_subarray'
    ];
    function glFamilyOf (renderer) {
      const name = String(renderer || '');
      if (name.indexOf('Apple,') !== -1) return 'apple';
      if (name.indexOf('NVIDIA') !== -1) return 'nvidia';
      if (name.indexOf('AMD') !== -1) return 'amd';
      if (name.indexOf('Mesa') !== -1) return 'mesa';
      return 'intel';
    }
    const GL_FAMILY = GL_FAMILIES[glFamilyOf(GPU_RENDERER_STRING)];
    const GL_ALLOWED_EXTENSIONS = new Set(GL_COMMON_EXTENSIONS.concat(GL_FAMILY.extensions));
    // Extension names are matched case-insensitively (the MAIN world checks the
    // coerced name uppercased), so the allowlist gets one uppercased mirror.
    const GL_ALLOWED_EXTENSIONS_UPPER = new Set();
    GL_ALLOWED_EXTENSIONS.forEach(function (name) { GL_ALLOWED_EXTENSIONS_UPPER.add(String(name).toUpperCase()); });
    // IMP-03: the vendor parameter set used to be rebuilt from `gl` on every
    // getParameter call. The four enums are fixed constants; one Set at install
    // is the same membership test with no per-call allocation.
    const VENDOR_PARAMS = new Set([0x1F00, 0x1F01, UNMASKED_VENDOR, UNMASKED_RENDERER]);
    const webglPersonaLimit = (p) =>
      Object.prototype.hasOwnProperty.call(GL_FAMILY.limits, p) ? GL_FAMILY.limits[p] : undefined;

    // GAP-41: this file was one of three that caught a whole-surface failure and
    // dropped it on the floor (`catch (e) { /* ignore */ }`), which
    // content_main.js cannot tell from a surface that installed cleanly - so
    // Diagnostics printed "0 of 18 installers failed" while WebGL stayed real.
    // The push onto the shared failure channel lives in
    // content/hook_support.js; what stays here is the surface's own log line, so
    // the wrapper is told not to log and this message stays the only one.
    function reportFailure (e) {
      globalThis.ssHookWrap(function () { throw e; }, SURFACE);
      if (debug) {
        console.error('[shapeshift][webgl] failed to patch the WebGL surface:',
          e && e.message ? e.message : String(e));
      }
    }

    // ORACLE-12: the WeakMap behind the shadowed precision triple, plus the
    // wrapped getters that read it. Mirrors page_world_injector.js.
    const precisionShadows = new WeakMap();
    const PrecisionProto = window.WebGLShaderPrecisionFormat &&
      window.WebGLShaderPrecisionFormat.prototype;
    if (PrecisionProto) {
      ['rangeMin', 'rangeMax', 'precision'].forEach((key) => {
        try {
          const desc = Object.getOwnPropertyDescriptor(PrecisionProto, key);
          if (!desc || typeof desc.get !== 'function') return;
          // R3-09: this block runs at installer-body time, BEFORE `patchSelf`
          // below installs its own guard, so nothing protected it: a second
          // ISOLATED install stacked one more getter layer per key and
          // `isPatched` never answered true for a value this file had installed.
          // Guard on the getter in place and mark the one installed - the
          // GAP-85 shape the rest of this file uses.
          if (globalThis.ssStealth && globalThis.ssStealth.isPatched(desc.get)) return;
          const nativeGetter = desc.get;
          // IMP-19: the native accessor is named `get rangeMin` (likewise
          // rangeMax / precision); an anonymous wrapper answers ''. ACCESSOR
          // SHORTHAND gives exactly that name AND no own `prototype` - a
          // function expression cannot avoid one, because its `prototype` is
          // non-configurable, so a single `'prototype' in wrapper` probe
          // separated the patched accessor from every real one.
          const holder = {
            get [key]() {
              const held = precisionShadows.get(this);
              if (held && Object.prototype.hasOwnProperty.call(held, key)) return held[key];
              return nativeGetter.call(this);
            }
          };
          const wrapper = Object.getOwnPropertyDescriptor(holder, key)!.get;
          Object.defineProperty(PrecisionProto, key, {
            get: wrapper,
            enumerable: desc.enumerable,
            configurable: true
          });
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(wrapper);
        } catch (e) { reportFailure(e); /* a locked prototype leaves the value real */ }
      });
    }

    function patchSelf (proto) {
      if (!proto || !proto.getParameter) return;
      // GAP-85: guard on the value that is INSTALLED, not on the one captured
      // before wrapping. A frame that matches both `match_about_blank` and
      // `match_origin_as_fallback` runs this ISOLATED file twice; on the second
      // run the "original" is the previous run's wrapper, which was never marked,
      // so the check could never match: getParameter was wrapped twice, one read
      // counted 2 webglCalls, and ssStealth.isPatched() answered false for a
      // value this file had installed. The wrapper is marked below for the same
      // reason.
      if (globalThis.ssStealth && globalThis.ssStealth.isPatched(proto.getParameter)) return;
      const origGetParameter = proto.getParameter;

      proto.getParameter = function () {
        // Track statistics
        globalThis.ssHookTrack('webglCalls');

        // Add timing resistance
        globalThis.ssJitterFull();

        // BUG-28: forward a zero-argument call so the native required-argument
        // TypeError stands (an explicit undefined used to satisfy WebIDL).
        if (arguments.length === 0) return origGetParameter.apply(this, arguments);

        // BUG-27: GLenum is converted to unsigned long by WebIDL ONCE. Comparing
        // the raw pname let `getParameter("37446")` or a `{valueOf}` box bypass
        // every branch below and return the real renderer; converting here and
        // passing the number to the native method keeps the page's valueOf side
        // effects to a single conversion and preserves Symbol/BigInt throws.
        const p = (+arguments[0]) >>> 0;
        const value = origGetParameter.call(this, p);

        // ORACLE-11: a hardware limit must describe the persona GPU, not the
        // host. MAX_VIEWPORT_DIMS is the one limit that comes back as an array.
        //
        // IMP-25: the persona answer is substituted only for a value the
        // native call actually produced. `getParameter(0x84E8)` on a context
        // without EXT_texture_filter_anisotropic is null natively, and
        // answering 16384 there is a one-call oracle - so the numeric branch
        // below is gated on `typeof value === 'number'` and the array branch
        // on the native value being an array.
        if (p === 0x0D3A) {
          if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
            const dims = webglPersonaLimit(p);
            if (dims) return new Int32Array(dims);
          }
        }
        if (typeof value === "number") {
          const limit = webglPersonaLimit(p);
          if (limit !== undefined) return limit;
          // Integer queries must stay integer, and the hardware-limit params
          // above must stay exact. The old `value + delta` reported
          // MAX_TEXTURE_SIZE = 16385, a number no real GPU ever returns.
          if (INTEGER_LIMIT_PARAMS.has(p) || isIntegerValue(value)) return value;
          if (!hashString) return value;
          // IMP-25: a non-positive value is never jittered - no GL context
          // returns a negative parameter, and `value + delta` turned a 0
          // negative. The result is clamped to the legal range (>= 0) too.
          if (!(value > 0)) return value;
          const key = (((seed >>> 0) || 0) + ':wgl:' + p + ':' + value);
          const out = value + (((hashString(key) % 1000) / 1000) - 0.5) * jitter;
          return out > 0 ? out : value;
        }

        if (maskVendors && VENDOR_PARAMS.has(p) && typeof value === "string") {
          // Return a coherent persona string. Appending ' (ss-...)' leaked the
          // extension name into page-readable output and is itself a
          // fingerprint no real GPU emits.
          //
          // B1: gl.VENDOR (0x1F00) / gl.RENDERER (0x1F01) are the MASKED
          // constants and every real Chrome answers "WebKit" / "WebKit WebGL".
          // The "Google Inc. (...)" / "ANGLE (...)" shape belongs to
          // UNMASKED_VENDOR_WEBGL / UNMASKED_RENDERER_WEBGL only, so returning it
          // for the masked enums made an impossible pair. Keep both worlds on the
          // identical rule.
          if (p === 0x1F00) return 'WebKit';
          if (p === 0x1F01) return 'WebKit WebGL';
          const isRenderer = p === 0x1F01 || p === UNMASKED_RENDERER;
          return isRenderer ? GPU_RENDERER_STRING : GPU_VENDOR_STRING;
        }

        return value;
      };
      if (globalThis.ssStealth) globalThis.ssStealth.markPatched(proto.getParameter);

      if (proto.getSupportedExtensions) {
        const origGetSupportedExtensions = proto.getSupportedExtensions;
        // GAP-85: same rule as getParameter above - the guard looks at the
        // installed value and the wrapper is marked, so a second ISOLATED
        // injection cannot wrap it again.
        if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(proto.getSupportedExtensions)) {
          // IMP-03: the filtered + shuffled list is a pure function of the
          // context's native list and the seed. It used to be rebuilt (and
          // re-hashed once per extension) on every call; cache it per context
          // and hand back a fresh slice so one caller's mutation cannot poison
          // the next read.
          const extensionCache = new WeakMap();
          proto.getSupportedExtensions = function () {
            const list = origGetSupportedExtensions.apply(this, arguments);
            if (!Array.isArray(list)) return list;
            let cached = extensionCache.get(this);
            let same = !!cached && cached.source.length === list.length;
            if (same) {
              for (let i = 0; i < list.length; i++) {
                if (cached.source[i] !== list[i]) { same = false; break; }
              }
            }
            if (!same) {
              // ORACLE-11: the SET came from the host, so it named the real GPU
              // through the family-specific names (PVRTC is Apple, sRGB S3TC is
              // D3D11). Only names in the persona family's allowlist survive, and
              // the filter runs whether or not shuffling is on - the order is only
              // a tell, the contradiction is the leak. getExtension() filters by
              // the SAME allowlist below, so the two answers cannot disagree.
              const out = list.filter((name) => GL_ALLOWED_EXTENSIONS.has(name));
              if (shuffleExt && hashString) {
                // Seed-keyed Fisher-Yates: the SET is identical to native, only the
                // order varies. A plain .reverse() produced the same order on every
                // machine, which no real browser does.
                const s = (seed >>> 0) || 0;
                for (let i = out.length - 1; i > 0; i--) {
                  const j = hashString(s + ':wglext:' + i + ':' + out[i]) % (i + 1);
                  const tmp = out[i]; out[i] = out[j]; out[j] = tmp;
                }
              }
              cached = { source: list.slice(), value: out };
              extensionCache.set(this, cached);
            }
            return cached.value.slice();
          };
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(proto.getSupportedExtensions);
        }
      }

      // IMP-26: getSupportedExtensions() is filtered to the persona allowlist,
      // so getExtension(name) must not hand back a live object for a name the
      // list no longer advertises - the old comment claimed the two agreed
      // while only the list was filtered, and probing one filtered-out name
      // was enough to see the real GPU.
      if (proto.getExtension) {
        const origGetExtension = proto.getExtension;
        if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(proto.getExtension)) {
          proto.getExtension = function () {
            // BUG-28: a zero-argument call must reach the native method and
            // throw its own TypeError instead of being coerced to "undefined".
            if (arguments.length === 0) return origGetExtension.apply(this, arguments);
            const name = arguments[0];
            // BUG-27: WebIDL converts the name with ToString. A Symbol still
            // throws (delegate so the native TypeError stands), while strings,
            // boxed strings and `{toString}` objects are coerced ONCE and the
            // coerced value decides allowlist membership. `getExtension` and
            // `getSupportedExtensions` now answer from the same set.
            if (typeof name === 'symbol') return origGetExtension.apply(this, arguments);
            let extensionName;
            try {
              extensionName = String(name);
            } catch (_) {
              return origGetExtension.apply(this, arguments);
            }
            if (!GL_ALLOWED_EXTENSIONS_UPPER.has(extensionName.toUpperCase())) return null;
            return origGetExtension.call(this, extensionName);
          };
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(proto.getExtension);
        }
      }

      // P2 (world split, audit 3.2): getShaderPrecisionFormat leaked the GPU's
      // float precision triple. page_world_injector.js already shifted
      // `precision` by at most one under the ':wglprec:' key, but this world
      // left it fully real - so a page that reads the triple from the ISOLATED
      // copy (test_fingerprint.js does exactly that) saw a different answer than
      // the MAIN world for one machine. Same key, same shift rule, same shape on
      // the native prototype: the object handed back is built on the real
      // result's own prototype with non-enumerable own accessors, so
      // `instanceof WebGLShaderPrecisionFormat` and the property list still look
      // native.
      if (proto.getShaderPrecisionFormat) {
        const origPrecisionFormat = proto.getShaderPrecisionFormat;
        // GAP-85: same rule as getParameter above.
        if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(proto.getShaderPrecisionFormat)) {
          proto.getShaderPrecisionFormat = function (shaderType, precisionType) {
            // BUG-28: both arguments are required by the IDL; a short call must
            // hit the native method and throw its TypeError.
            if (arguments.length < 2) return origPrecisionFormat.apply(this, arguments);
            const real = origPrecisionFormat.apply(this, arguments);
            if (!real || typeof real.precision !== 'number' || !hashString) return real;
            const shifted = real.precision > 0 &&
              (hashString(((seed >>> 0) || 0) + ':wglprec:' + shaderType + ':' + precisionType) % 2) === 1
              ? real.precision - 1
              : real.precision;
            if (shifted === real.precision) return real;
            // ORACLE-12: mirror page_world_injector.js - the native object has
            // ZERO own properties, so the shifted triple travels in a WeakMap
            // read by the wrapped native prototype getters instead of three own
            // accessors (`Object.getOwnPropertyNames(r).length` was 0 natively
            // and 3 in this world).
            const out = Object.create(Object.getPrototypeOf(real));
            precisionShadows.set(out, {
              rangeMin: real.rangeMin,
              rangeMax: real.rangeMax,
              precision: shifted
            });
            return out;
          };
          if (globalThis.ssStealth) globalThis.ssStealth.markPatched(proto.getShaderPrecisionFormat);
        }
      }

      log("[shapeshift][webgl][cs] patched", proto.constructor && proto.constructor.name);
    }

    // Patch content-script world so testFingerprint (which runs here) sees changes.
    try {
      if (window.WebGLRenderingContext) patchSelf(WebGLRenderingContext.prototype);
      if (window.WebGL2RenderingContext) patchSelf(WebGL2RenderingContext.prototype);
    } catch (e) { reportFailure(e); }

    // The page world is patched once, by content/page_world_injector.js in the
    // MAIN world. This installer used to also inject content/webgl_page_patch.js
    // into the page context, which wrapped the *same* prototypes a second time:
    // numeric parameters were jittered twice and vendor strings received two
    // suffixes. That duplicate script also forced a second entry into
    // web_accessible_resources, widening the extension's detectable surface.
    // patchSelf() above is still needed: the ISOLATED world has its own
    // WebGLRenderingContext prototypes, which page_world_injector.js cannot
    // reach, and content/test_fingerprint.js samples them from this world.
  });
})();
