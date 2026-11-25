// Ambient declarations for the page-side globals the specs read.
//
// The specs evaluate code inside the browser, so they touch a few properties
// that the DOM lib does not declare: the debug-only readiness flag the MAIN
// world publishes, the legacy prefixed OfflineAudioContext constructor, the
// non-standard `navigator.deviceMemory`, and the axe object the a11y spec
// injects. Declaring them here keeps `tsc` honest about the page contract
// instead of silencing it with `as any` at every call site.
interface Window {
  /** Published by content/page_world_injector.ts while `ssConfig.debug` is on. */
  __ssHooksReady?: boolean;
  /** Legacy alias the audio surface still has to cover. */
  webkitOfflineAudioContext?: typeof OfflineAudioContext;
  /** Injected by axe-playwright before the a11y audit runs. */
  axe?: {
    run: (
      context: unknown,
      options: unknown
    ) => Promise<{
      violations: Array<{
        id: string;
        impact: string | null | undefined;
        help: string;
        nodes: Array<{ target: unknown[] }>;
      }>;
    }>;
  };
}

interface Navigator {
  /** Non-standard device-memory hint, absent from the DOM lib. */
  deviceMemory?: number;
  /** Chromium's User-Agent Client Hints object; the DOM lib declares none. */
  userAgentData?: {
    brands: Array<{ brand: string; version: string }>;
    platform?: string;
  };
  /** Network Information API, non-standard in the DOM lib. */
  connection?: unknown;
  /** Legacy prefixed alias of `connection` the UA surface still has to cover. */
  mozConnection?: unknown;
}

interface Screen {
  /** Non-standard multi-monitor offsets the screen surface spoofs. */
  availLeft: number;
  availTop: number;
}
