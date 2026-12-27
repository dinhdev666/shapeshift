// Ambient declarations for the helpers ui/ publishes to the two extension pages.
//
// popup/ and options/ are TypeScript modules (each starts with `export type {};`,
// which is stripped from the emitted `.js`), so a bare `toast()` call is not
// visible to `tsc --noEmit` from inside them. The emitted scripts are classic
// scripts sharing one global scope - popup.html and options.html load
// ui/site-settings.js, ui/copy.js and ui/dom.js before their controller - so the
// functions really are globals at runtime. This file is type-only: it does not
// ship in dist/, and it is never emitted (scripts/compile.ts skips `.d.ts`).
//
// core/global-types.d.ts keeps the globals core/ owns, content/content-globals.d.ts
// the ones content/ owns; this is the third and last owner.
//
// The trailing `export {};` is what makes this file a module, which is what
// `declare global` requires. It is type-only syntax in a `.d.ts`, so it cannot
// reach a shipped file.
declare global {
  // ui/site-settings.js: one origin's change as the smallest delta the worker's
  // merge understands (CORE-02).
  interface SsSiteSettingDelta {
    clear?: boolean;
    patch?: Record<string, unknown>;
    unset?: string[];
  }
  var siteSettingDelta: (nextEntry: Record<string, any> | null, previousEntry: Record<string, any> | null) => SsSiteSettingDelta | null;
  var siteSettingDeltas: (next: Record<string, any> | null, previous: Record<string, any> | null) => Record<string, SsSiteSettingDelta>;
  // The pure merge both controllers run in their dead-channel fallback (GAP-14),
  // so neither carries its own copy.
  var applySiteSettingDeltas: (store: Record<string, any> | null, origins: Record<string, SsSiteSettingDelta>) => Record<string, any>;

  // ui/copy.js: the user-facing copy both write surfaces share (GAP-53).
  var formatCount: (value: unknown) => string;
  var rotationRefusalMessage: (code: string, scope?: string) => string;

  // ui/dom.js: the toast and the awaited tab reload.
  var toast: (message: string) => void;
  var reloadTab: (tabId: number | null | undefined) => Promise<boolean>;
  // ui/rotation.js: shared dead-worker fallback and bounded tab reloading.
  var applyLocalRotationState: () => Promise<void>;
  var reloadTabsBounded: (tabs: Array<Record<string, any>>, limit?: number) => Promise<number>;
  // ui/theme.js: the shared system/light/dark preference.
  var ssThemePreference: () => 'system' | 'light' | 'dark';
  var ssThemeResolve: (preference?: 'system' | 'light' | 'dark') => 'light' | 'dark';
  var ssThemeApply: (preference?: 'system' | 'light' | 'dark') => 'light' | 'dark';
  var ssThemeSet: (preference: string) => void;
  var ssThemeInit: (select?: HTMLSelectElement | null) => void;
}

export {};
