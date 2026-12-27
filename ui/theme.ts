export type {};
// ShapeShift - the colour-theme preference shared by the popup and Options.
//
// One preference, three choices: system (follow the browser), light, dark.
// The choice lives in extension-page localStorage under an ss_ key so it is
// shared by both pages without touching the settings storage contract. The
// resolved theme is written to <html data-theme="light|dark"> before first
// paint, and a change to the OS preference repaints live while the choice is
// still "system".

// --- shared theme begin ---
type SsThemePreference = 'system' | 'light' | 'dark';
const SS_THEME_KEY = 'ss_theme';

/** Normalise a stored value; anything unknown follows the browser. */
function ssThemePreference (): SsThemePreference {
  try {
    const stored = window.localStorage.getItem(SS_THEME_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch (_) { /* localStorage can be unavailable on restricted pages */ }
  return 'system';
}

/** Resolve a preference to the palette that should paint right now. */
function ssThemeResolve (preference?: SsThemePreference): 'light' | 'dark' {
  const pref = preference || ssThemePreference();
  if (pref === 'light' || pref === 'dark') return pref;
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch (_) {
    return 'dark';
  }
}

/** Paint one preference now: resolve system, stamp <html>, sync color-scheme. */
function ssThemeApply (preference?: SsThemePreference): 'light' | 'dark' {
  const pref = preference || ssThemePreference();
  const resolved = ssThemeResolve(pref);
  const root = document.documentElement;
  root.setAttribute('data-theme', resolved);
  root.setAttribute('data-theme-pref', pref);
  root.style.colorScheme = resolved;
  return resolved;
}

/** Persist a preference and paint it. */
function ssThemeSet (preference: string): void {
  const pref: SsThemePreference = preference === 'light' || preference === 'dark' ? preference : 'system';
  try { window.localStorage.setItem(SS_THEME_KEY, pref); } catch (_) { /* paint still applies */ }
  ssThemeApply(pref);
}

/** Boot a page: apply the saved preference, bind the selector, follow the OS. */
function ssThemeInit (select?: HTMLSelectElement | null): void {
  ssThemeApply();
  if (select) {
    select.value = ssThemePreference();
    select.addEventListener('change', function () { ssThemeSet(select.value); });
  }
  try {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', function () {
      if (ssThemePreference() === 'system') ssThemeApply('system');
    });
  } catch (_) { /* older engines: the initial resolution still paints */ }
  window.addEventListener('storage', function (event) {
    if (event.key !== SS_THEME_KEY) return;
    ssThemeApply();
    if (select) select.value = ssThemePreference();
  });
}
// --- shared theme end ---

// Paint before the body parses when this file is loaded from <head>.
try { ssThemeApply(); } catch (_) { /* pre-paint is best effort */ }
