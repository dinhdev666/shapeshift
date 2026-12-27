// P1: ESLint flat config for ShapeShift.
//
// The project ships no bundler — content scripts are manifest-listed files that
// share one isolated-world global scope. This config uses the typescript-eslint
// parser for the Node tooling and SUPPLEMENTS (not replaces) the regex gates in
// scripts/verify.ts, which enforce project-specific invariants like no
// Math.random in seed paths and no network calls.
//
// Three trees, two parsers:
//   build/**/*.js     the COMPILED runtime - the exact text Chrome loads - which
//                     is plain ES2022 script and keeps the browser global set
//                     declared below. `pnpm run lint` compiles first, so the
//                     linted tree is always the current one.
//   scripts/**/*.ts   the Node tooling, which is TypeScript and is type-checked
//                     by `pnpm run typecheck:scripts` (tsc -p
//                     tsconfig.scripts.json). ESLint here only adds the rules
//                     tsc cannot express.
//
// IP-67: the tooling block's `caughtErrorsIgnorePattern` used to be `'^.*$'`,
// which matches every name and therefore switched the rule off; the deliberate
// swallow is `catch (_)` now. The build/ block carried the same no-op pattern
// for as long as the runtime sources held unused catch bindings; those are
// renamed, so both blocks enforce the same rule: a swallowed error is written
// `catch (_)` and anything else has to be used.
//   tests/**/*.ts     the Playwright suite, type-checked by
//                     `pnpm run typecheck:e2e` (tsc -p tsconfig.e2e.json) and
//                     linted by the same block as the tooling. It used to match
//                     no block at all, so `eslint .` skipped it in silence while
//                     tsc still checked it.
//
// The runtime `.ts` sources stay out of ESLint on purpose: tsc --noEmit owns
// them, and the shipped style (a space before every parameter list) is pinned by
// the substring gates in scripts/verify.ts.
import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      'core/**/*.ts',
      'content/**/*.ts',
      'background/**/*.ts',
      'popup/**/*.ts',
      'options/**/*.ts',
      'ui/**/*.ts',
      'dist/**',
    ],
  },
  {
    files: ['build/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      // The runtime scripts share globals via globalThis ss* assignments, so the
      // full browser global set must be declared or every file reports
      // hundreds of no-undef warnings and the gate becomes noise.
      globals: {
        chrome: 'readonly',
        globalThis: 'readonly',
        window: 'readonly',
        document: 'readonly',
        navigator: 'readonly',
        location: 'readonly',
        localStorage: 'readonly',
        sessionStorage: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        requestAnimationFrame: 'readonly',
        cancelAnimationFrame: 'readonly',
        queueMicrotask: 'readonly',
        console: 'readonly',
        Math: 'readonly',
        JSON: 'readonly',
        Object: 'readonly',
        Array: 'readonly',
        String: 'readonly',
        Number: 'readonly',
        Boolean: 'readonly',
        Date: 'readonly',
        Error: 'readonly',
        RegExp: 'readonly',
        Promise: 'readonly',
        Map: 'readonly',
        Set: 'readonly',
        WeakMap: 'readonly',
        WeakSet: 'readonly',
        Symbol: 'readonly',
        Proxy: 'readonly',
        Reflect: 'readonly',
        Infinity: 'readonly',
        NaN: 'readonly',
        undefined: 'readonly',
        isFinite: 'readonly',
        isNaN: 'readonly',
        parseInt: 'readonly',
        parseFloat: 'readonly',
        escape: 'readonly',
        unescape: 'readonly',
        encodeURIComponent: 'readonly',
        decodeURIComponent: 'readonly',
        Float32Array: 'readonly',
        Float64Array: 'readonly',
        Int32Array: 'readonly',
        Uint32Array: 'readonly',
        Uint8Array: 'readonly',
        Uint8ClampedArray: 'readonly',
        Int8Array: 'readonly',
        ArrayBuffer: 'readonly',
        DataView: 'readonly',
        Blob: 'readonly',
        File: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
        OfflineAudioContext: 'readonly',
        AudioContext: 'readonly',
        AudioWorkletGlobalScope: 'readonly',
        AudioBuffer: 'readonly',
        AnalyserNode: 'readonly',
        OffscreenCanvas: 'readonly',
        HTMLCanvasElement: 'readonly',
        HTMLMediaElement: 'readonly',
        CanvasRenderingContext2D: 'readonly',
        OffscreenCanvasRenderingContext2D: 'readonly',
        WebGLRenderingContext: 'readonly',
        WebGL2RenderingContext: 'readonly',
        RTCPeerConnection: 'readonly',
        RTCRtpSender: 'readonly',
        RTCRtpReceiver: 'readonly',
        RTCSessionDescription: 'readonly',
        mediaDevices: 'readonly',
        ClipboardItem: 'readonly',
        EventTarget: 'readonly',
        Event: 'readonly',
        CustomEvent: 'readonly',
        MessageEvent: 'readonly',
        MessageChannel: 'readonly',
        BroadcastChannel: 'readonly',
        SharedArrayBuffer: 'readonly',
        Atomics: 'readonly',
        WebGLShaderPrecisionFormat: 'readonly',
        performance: 'readonly',
        Document: 'readonly',
        DocumentFragment: 'readonly',
        MediaSource: 'readonly',
        MediaRecorder: 'readonly',
        TextMetrics: 'readonly',
        CSS: 'readonly',
        Notification: 'readonly',
        KeyboardEvent: 'readonly',
        crypto: 'readonly',
        Worker: 'readonly',
      },
    },
    rules: {
      // Project-specific: the seed chain must never call Math.random.
      // verify.ts pins this via regex; ESLint catches it during edit.
      'no-restricted-properties': [
        'error',
        {
          object: 'Math',
          property: 'random',
          message: 'Use the seeded PRNG from core/prng.js',
        },
      ],
      // General hygiene
      'no-undef': 'error',
      // A deliberately swallowed error is `catch (_)`; any other unused catch
      // binding is reported, exactly as the tooling block already does.
      'no-unused-vars': [
        'error',
        {
          args: 'after-used',
          argsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      'no-redeclare': 'error',
      'no-fallthrough': 'error',
    },
  },
  // The extension-page module ui/site-settings.js, ui/copy.js and ui/dom.js.
  //
  // popup.html and options.html load those three files before their controller,
  // so a top-level `function` declaration in them is a property of the page's
  // global object - the controllers call them by bare name, the same way they
  // call their own top-level helpers. `no-unused-vars` cannot see across files
  // in a script realm, and the declaration IS the exported surface here, so the
  // rule is off for this one directory. The controllers get the names declared
  // in the block below, which is what keeps `no-undef` meaningful for them.
  {
    files: ['build/ui/*.js'],
    rules: { 'no-unused-vars': 'off' },
  },
  {
    files: ['build/popup/*.js', 'build/options/*.js'],
    languageOptions: {
      globals: {
        // ui/site-settings.js: the one ss_site_settings delta protocol.
        siteSettingDelta: 'readonly',
        siteSettingDeltas: 'readonly',
        // ui/site-settings.js: the pure delta merge both page-local fallbacks run.
        applySiteSettingDeltas: 'readonly',
        // ui/copy.js: the copy both write surfaces share.
        formatCount: 'readonly',
        rotationRefusalMessage: 'readonly',
        // ui/dom.js: the toast and the awaited tab reload.
        toast: 'readonly',
        reloadTab: 'readonly',
        applyLocalRotationState: 'readonly',
        reloadTabsBounded: 'readonly',
        // ui/theme.js: the shared system/light/dark preference.
        ssThemeInit: 'readonly',
      },
    },
  },
  {
    files: [
      'scripts/**/*.ts',
      'tests/**/*.ts',
      'eslint.config.ts',
      'playwright.config.ts',
    ],
    languageOptions: {
      // The tooling is ESM TypeScript; the parser is the only thing that can
      // read the annotations. Type-aware rules are deliberately NOT enabled:
      // `tsc -p tsconfig.scripts.json` is the type checker, and a second,
      // slower one here would only duplicate it.
      parser: tseslint.parser,
      sourceType: 'module',
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      // `no-undef` cannot see TypeScript's own scope rules and reports every
      // type-only name; tsc owns undefined names in this tree.
      'no-undef': 'off',
      // The base rule and the TypeScript one disagree about what a "use" is
      // (a type annotation, a JSDoc type, an `import type`), so the base rule
      // is off and the TS-aware one replaces it.
      'no-unused-vars': 'off',
      // IP-67: `caughtErrorsIgnorePattern` was `'^.*$'`, which matches EVERY
      // name - so the pattern silently disabled the rule it sits beside and an
      // unused catch binding, the classic swallowed error, was never reported.
      // The deliberate swallow is now spelled `catch (_)`; anything else has to
      // be used or renamed.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          args: 'after-used',
          argsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      // I17: adopt the useful surface of typescript-eslint's recommended set;
      // explicit `any` and intentional empty object types remain allowed in the
      // existing tooling and generated fixtures.
      '@typescript-eslint/ban-ts-comment': 'error',
      '@typescript-eslint/no-extra-non-null-assertion': 'error',
      '@typescript-eslint/no-namespace': 'error',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'error',
      '@typescript-eslint/no-require-imports': 'error',
      '@typescript-eslint/no-unnecessary-type-constraint': 'error',
      '@typescript-eslint/no-unsafe-declaration-merging': 'error',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      '@typescript-eslint/prefer-namespace-keyword': 'error',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      'no-redeclare': 'off',
      '@typescript-eslint/no-redeclare': 'error',
      // I17: TypeScript-aware correctness rules that tsc alone does not report.
      '@typescript-eslint/no-misused-new': 'error',
      '@typescript-eslint/prefer-as-const': 'error',
      '@typescript-eslint/no-wrapper-object-types': 'error',
    },
  },
];
