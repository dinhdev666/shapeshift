// Constant tables both worlds read (IP-35).
//
// Why this file exists: the WebRTC mode list and its legacy-boolean derivation,
// the connection-profile table, the codec families, the font families and the
// PDF plugin/mime lists each existed as TWO hand-kept literals - one in
// content/hooks_*.js (ISOLATED) and one inlined in
// content/page_world_injector.js (MAIN). The MAIN world cannot load a core
// module, so the duplicate was structural; but nothing made the two copies
// agree, and a table edited on one side only was a per-world difference in the
// values a page reads - the extension contradicting itself inside one document,
// which is a stronger oracle than the surface it was protecting.
//
// The tables are now written ONCE, here, and published on
// `globalThis.ssSharedTables`. The ISOLATED hooks read them directly. The MAIN
// world keeps its literals as a FALLBACK and prefers the shared table when it
// happens to be present (a MAIN-world script cannot load this file, so the
// bridge is best-effort by design - the fallback is what actually runs there).
//
// Contract for this file:
//  - pure data plus ONE pure function: no DOM, no storage, no chrome.*, no
//    clock, no PRNG - importing it can never change a derived value;
//  - the ISOLATED and MAIN-world copies are generated from this file by
//    scripts/generate-shared-tables.ts in the same order and spelling, because
//    the pick is `hash % length`: a reordered or resized table silently
//    re-identifies every origin;
//  - the global is published non-enumerable (core/stealth.js conceals it), so it
//    does not show up in Object.keys(globalThis).
(function () {
  'use strict';

  // P2 7.2 (WebRTC mode): the three overlapping booleans are collapsed into one
  // tri-state. `off` is the pass-through, `block-host-srflx` strips the
  // candidates that carry an address, and `relay-only` is the strictest.
  const WEBRTC_MODES: string[] = ['off', 'block-host-srflx', 'relay-only'];

  /**
   * The effective tri-state for a (possibly legacy) `webrtc` config group.
   * @param {Record<string, unknown>|null|undefined} group - The `webrtc` group.
   * @returns {string} One of WEBRTC_MODES.
   */
  function effectiveWebrtcMode (group: Record<string, unknown> | null | undefined): string {
    const g: Record<string, unknown> = group || {};
    // Verbatim copy of the content-side body (content/hooks_webrtc.js and the
    // inlined copy in content/page_world_injector.js): same comparisons, same
    // order, no coercion - a mode value the list does not hold is IGNORED and
    // the legacy booleans decide, which is what keeps an old stored config
    // working. scripts/tests/determinism.ts diffs the three bodies.
    const mode = g.mode as string;
    if (WEBRTC_MODES.indexOf(mode) !== -1) return mode;
    if (g.forceRelay === true) return 'relay-only';
    if (g.blockIPLeak === false) return 'off';
    return 'block-host-srflx';
  }

  // Each entry carries the downlink/rtt pair Chrome derives the type FROM, so the
  // three reported values cannot contradict each other. This table MUST stay
  // identical to CONNECTION_PROFILES in content/hooks_sensors.js and in
  // content/page_world_injector.js.
  const CONNECTION_PROFILES: Array<{ type: string; downlink: number; rtt: number }> = [
    { type: '4g', downlink: 10, rtt: 50 },
    { type: '4g', downlink: 10, rtt: 50 },
    { type: '4g', downlink: 10, rtt: 50 },
    { type: '4g', downlink: 5.2, rtt: 100 },
    { type: '3g', downlink: 0.55, rtt: 300 },
    { type: '3g', downlink: 0.4, rtt: 400 },
    { type: '2g', downlink: 0.06, rtt: 1500 },
    { type: 'slow-2g', downlink: 0.04, rtt: 2100 }
  ];

  // The codec families a codec string is matched against. The per-family ANSWER
  // (`claimsSupport`) is derived from the seed and stays per-world: it is a
  // function of the realm's PRNG, not a constant.
  const CODEC_FAMILIES: string[] = ['av01', 'vp9', 'opus'];

  const FONT_FAMILIES: { windows: string[]; mac: string[]; linux: string[] } = {
    windows: [
      'Arial', 'Arial Black', 'Bahnschrift', 'Calibri', 'Cambria', 'Cambria Math',
      'Candara', 'Comic Sans MS', 'Consolas', 'Constantia', 'Corbel', 'Courier New',
      'Ebrima', 'Franklin Gothic Medium', 'Gabriola', 'Gadugi', 'Georgia',
      'HoloLens MDL2 Assets', 'Impact', 'Ink Free', 'Javanese Text', 'Leelawadee UI',
      'Lucida Console', 'Lucida Sans Unicode', 'Malgun Gothic', 'Marlett',
      'Microsoft Himalaya', 'Microsoft JhengHei', 'Microsoft New Tai Lue',
      'Microsoft PhagsPa', 'Microsoft Sans Serif', 'Microsoft Tai Le',
      'Microsoft YaHei', 'Microsoft Yi Baiti', 'MingLiU-ExtB', 'Mongolian Baiti',
      'MS Gothic', 'MV Boli', 'Myanmar Text', 'Nirmala UI', 'Palatino Linotype',
      'Segoe MDL2 Assets', 'Segoe Print', 'Segoe Script', 'Segoe UI',
      'Segoe UI Emoji', 'Segoe UI Historic', 'Segoe UI Symbol', 'SimSun',
      'Sitka', 'Sylfaen', 'Symbol', 'Tahoma', 'Times New Roman', 'Trebuchet MS',
      'Verdana', 'Webdings', 'Wingdings', 'Yu Gothic'
    ],
    mac: [
      'American Typewriter', 'Andale Mono', 'Apple Chancery', 'Apple Color Emoji',
      'Apple SD Gothic Neo', 'Apple Symbols', 'AppleGothic', 'AppleMyungjo',
      'Arial', 'Arial Black', 'Arial Hebrew', 'Arial Narrow', 'Arial Rounded MT Bold',
      'Avenir', 'Avenir Next', 'Avenir Next Condensed', 'Baskerville', 'Big Caslon',
      'Bodoni 72', 'Bradley Hand', 'Brush Script MT', 'Chalkboard',
      'Chalkboard SE', 'Chalkduster', 'Cochin', 'Comic Sans MS', 'Copperplate',
      'Courier New', 'Didot', 'Futura', 'Geneva', 'Georgia', 'Gill Sans',
      'Helvetica', 'Helvetica Neue', 'Herculanum', 'Hoefler Text', 'Impact',
      'Lucida Grande', 'Luminari', 'Marker Felt', 'Menlo', 'Monaco',
      'Noteworthy', 'Optima', 'Palatino', 'Papyrus', 'Phosphate', 'Rockwell',
      'Savoye LET', 'SignPainter', 'Skia', 'Snell Roundhand', 'Tahoma',
      'Times New Roman', 'Trattatello', 'Trebuchet MS', 'Verdana',
      'Zapfino'
    ],
    linux: [
      'Bitstream Vera Sans', 'Cantarell', 'DejaVu Sans', 'DejaVu Sans Mono',
      'DejaVu Serif', 'Droid Sans', 'FreeMono', 'FreeSans', 'FreeSerif',
      'Liberation Mono', 'Liberation Sans', 'Liberation Serif', 'Nimbus Mono PS',
      'Nimbus Roman', 'Nimbus Sans', 'Noto Color Emoji', 'Noto Sans',
      'Noto Sans Mono', 'Noto Serif', 'Ubuntu', 'Ubuntu Condensed',
      'Ubuntu Mono'
    ]
  };

  // The CSS generic families, which a real `document.fonts.check()` accepts and
  // which are therefore never a fingerprint. hooks_fonts.js wraps this in a Set.
  const GENERIC_FAMILIES: string[] = [
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy',
    'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded',
    'math', 'emoji', 'fangsong', 'inherit', 'initial', 'unset', 'revert'
  ];

  // The five entries a real Chrome exposes for the built-in PDF viewer.
  const PDF_PLUGIN_NAMES: string[] = [
    'PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer',
    'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'
  ];

  const PDF_MIME_TYPES: Array<{ type: string; suffixes: string; description: string }> = [
    { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
    { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' }
  ];

  // GPU driver-family limits and the desktop-common extension allowlist.
  // Shared by content/hooks_webgl.ts and the MAIN-world WebGL fragment.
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

  globalThis.ssSharedTables = {
    webrtcModes: WEBRTC_MODES,
    effectiveWebrtcMode: effectiveWebrtcMode,
    connectionProfiles: CONNECTION_PROFILES,
    codecFamilies: CODEC_FAMILIES,
    fontFamilies: FONT_FAMILIES,
    genericFamilies: GENERIC_FAMILIES,
    pdfPluginNames: PDF_PLUGIN_NAMES,
    pdfMimeTypes: PDF_MIME_TYPES,
    glFamilies: GL_FAMILIES,
    glCommonExtensions: GL_COMMON_EXTENSIONS
  };

  // Publish concealed: core/stealth.js lists the name too, but this file can be
  // loaded in a realm where cleanupGlobals() has not run yet.
  try {
    const value = globalThis.ssSharedTables;
    delete (globalThis as any).ssSharedTables;
    Object.defineProperty(globalThis, 'ssSharedTables', {
      value: value,
      writable: true,
      enumerable: false,
      configurable: true
    });
  } catch (_) {
    // Ignore if the property cannot be redefined.
  }
})();