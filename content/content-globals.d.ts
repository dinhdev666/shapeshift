// Ambient declarations the content/ scripts need on top of core/global-types.d.ts.
//
// The content scripts are classic scripts sharing one global scope through
// `globalThis.ss*`; they have no imports, so everything they publish or read
// across files is declared here. This file is type-only - scripts/compile.ts
// skips `.d.ts`, so not one byte of it reaches the tree Chrome loads.
//
// core/global-types.d.ts stays the home of the globals core/ publishes. This
// file adds the globals content/ owns, plus the DOM members the hooks patch that
// the stock lib.dom.d.ts does not declare (Chromium's non-standard navigator
// aliases, the prefixed AudioContext constructor, ...).

declare global {
  /**
   * A hook installer's `env` as the hooks actually receive it: the same shape
   * core/ publishes, except the config bag is the untrusted stored blob it
   * really is. A member the schema does not model then reads as `any` instead
   * of `unknown`, so a hook can probe an optional key without a cast that would
   * survive the strip and change the emitted text. Type-only.
   */
  interface SsHookEnvAny extends ssHookEnv {
    config: Record<string, any>;
  }
  // Every hooks_<surface>.js installer attaches its surface label to the
  // function object (`installCanvasHooks.surface = SURFACE`) and
  // content/content_main.js reads it back to derive the `ss-*` surface id. A
  // function type has the apparent members of `Function`, so declaring the
  // property once here is what makes that read type-check without a cast in
  // every hook file.
  interface Function {
    surface?: string;
  }

  // The shared failure channel: a hook installer and ssHookWrap push surface
  // labels onto it, content_main.js folds the list into the count it reports.
  var ssHookFailures: string[];
  // content/hook_support.js: run one install body, recording its surface if the
  // body throws. `debug` and `label` are optional.
  var ssHookWrap: (fn: () => void, surface: string, debug?: boolean, label?: string) => void;
  // content/hook_support.js: count one intercepted read, tolerating a tracker
  // that is not installed yet (the hooks run before content/stats_tracker.js).
  var ssHookTrack: (counter: string) => void;
  // content/hook_support.js: the three timing-jitter guards the hooks call
  // instead of open-coding `if (globalThis.ssTimingUtils) ...`. ssJitter is the
  // delay-only shape, ssJitterFull adds executionJitter and ssJitterExecution is
  // the execution-only shape; they stay separate so no site gains work it did
  // not do before.
  var ssJitter: () => void;
  var ssJitterFull: () => void;
  var ssJitterExecution: () => void;
  // content/hook_support.js: define one interface method on the prototype that
  // natively owns it, copying the flags off the descriptor being replaced
  // (AGENTS.md §3 rule 5) and falling back to the instance when the prototype
  // is locked. Returns the wrapper so the caller can mark it patched.
  var ssDefineInterfaceMethod: (holder: any, prop: string, wrapper: any) => any;

  // The DOM members the hooks patch that lib.dom.d.ts does not declare:
  // Chromium's non-standard navigator aliases and the prefixed constructors.
  // They are read with a `typeof x === 'function'` / truthiness guard at every
  // use site, so the optional `any` here is exactly what the runtime does.
  interface Navigator {
    deviceMemory?: number;
    audioWorklet?: any;
    connection?: any;
    mozConnection?: any;
    webkitConnection?: any;
    getBattery?: () => Promise<any>;
    oscpu?: string;
    userAgentData?: any;
    gpu?: any;
    keyboard?: any;
    webkitTemporaryStorage?: any;
    webkitPersistentStorage?: any;
  }
  interface Performance {
    memory?: {
      usedJSHeapSize: number;
      totalJSHeapSize: number;
      jsHeapSizeLimit: number;
    };
    measureUserAgentSpecificMemory?: (options?: any) => Promise<any>;
  }
  interface Window {
    webkitAudioContext?: typeof AudioContext;
    GPUAdapter?: any;
    Keyboard?: any;
    DeprecatedStorageQuota?: any;
    // Both worlds replace the constructor with a plain function wrapper (a page
    // must not be able to read a class shape off it), which the lib.dom
    // constructor type rejects even though `new` still works on the wrapper.
    RTCPeerConnection: any;
  }
  interface OffscreenCanvasRenderingContext2D {
    transferFromImageBitmap?: (bitmap: ImageBitmap) => void;
    transferToImageBitmap?: () => ImageBitmap;
  }
  var webkitRTCPeerConnection: typeof RTCPeerConnection;
}

export {};