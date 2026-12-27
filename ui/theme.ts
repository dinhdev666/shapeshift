export type {};
// ShapeShift - the colour-theme preference shared by the popup and Options.
//
// One preference, three choices: system (follow the browser), light, dark.
// The choice lives in extension-page localStorage under an ss_ key so it is
// shared by both pages without touching the settings storage contract. The
// resolved theme is written to <html data-theme="light|dark"> before first
// paint, and a change to the OS preference repaints live while the choice is
// still "system".
//
// Two controls drive it: a single icon button that cycles system -> light ->
// dark (popup) and a three-state segmented group (Options). Both announce the
// current state in aria-label / aria-pressed, and the icon button also says
// what its next press will select.

// --- shared theme begin ---
type SsThemePreference = 'system' | 'light' | 'dark';
const SS_THEME_KEY = 'ss_theme';
const SS_THEME_ORDER: SsThemePreference[] = ['system', 'light', 'dark'];
const SS_THEME_LABEL: Record<SsThemePreference, string> = { system: 'System', light: 'Light', dark: 'Dark' };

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

/** The choice a cycling theme button moves to on its next press. */
function ssThemeNext (preference: SsThemePreference): SsThemePreference {
  return SS_THEME_ORDER[(SS_THEME_ORDER.indexOf(preference) + 1) % SS_THEME_ORDER.length];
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

/**
 * Bring one bound control in step with the stored preference. A cycling button
 * carries data-theme-cycle and its label names the state plus the next press;
 * a segmented group holds [data-theme-set] buttons with aria-pressed.
 */
function ssThemeSync (control: Element | null): void {
  if (!control) return;
  const pref = ssThemePreference();
  if (control.tagName === 'SELECT') {
    (control as HTMLSelectElement).value = pref;
    return;
  }
  if (control.hasAttribute('data-theme-cycle')) {
    const next = ssThemeNext(pref);
    const label = 'Color theme: ' + SS_THEME_LABEL[pref] + '. Switch to ' + SS_THEME_LABEL[next];
    control.setAttribute('aria-label', label);
    control.setAttribute('title', label);
    return;
  }
  const options = control.querySelectorAll('[data-theme-set]');
  for (let i = 0; i < options.length; i++) {
    const button = options[i];
    const value = button.getAttribute('data-theme-set');
    const on = value === pref;
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
    const glyph = button.querySelector('.theme-icon');
    if (glyph) glyph.setAttribute('data-active', on ? 'true' : 'false');
  }
}

/** Boot a page: apply the saved preference, bind its theme control, follow the OS. */
function ssThemeInit (controlArg?: Element | null): void {
  const control = controlArg || null;
  ssThemeApply();
  ssThemeSync(control);
  if (control) {
    if (control.tagName === 'SELECT') {
      const select = control as HTMLSelectElement;
      select.addEventListener('change', function () {
        ssThemeSet(select.value);
        ssThemeSync(select);
      });
    } else if (control.hasAttribute('data-theme-cycle')) {
      control.addEventListener('click', function () {
        ssThemeSet(ssThemeNext(ssThemePreference()));
        ssThemeSync(control);
      });
    } else {
      const options = control.querySelectorAll('[data-theme-set]');
      for (let i = 0; i < options.length; i++) {
        const button = options[i];
        button.addEventListener('click', function () {
          const value = button.getAttribute('data-theme-set');
          if (value) ssThemeSet(value);
          ssThemeSync(control);
        });
      }
    }
  }
  try {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', function () {
      if (ssThemePreference() === 'system') {
        ssThemeApply('system');
        ssThemeSync(control);
      }
    });
  } catch (_) { /* older engines: the initial resolution still paints */ }
  window.addEventListener('storage', function (event) {
    if (event.key !== SS_THEME_KEY) return;
    ssThemeApply();
    ssThemeSync(control);
  });
}
// --- shared theme end ---

// Paint before the body parses when this file is loaded from <head>.
try { ssThemeApply(); } catch (_) { /* pre-paint is best effort */ }
