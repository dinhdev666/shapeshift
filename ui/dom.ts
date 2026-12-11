export type {};
// ShapeShift - the DOM/chrome helpers the two write surfaces share.
//
// The popup and the Options page each carried their own copy of the toast and
// the awaited tab reload. Both are one definition now, loaded by both pages
// before their controller (popup.html, options.html). The two marker blocks are
// separate because a suite executes `reloadTab()` on its own with a stubbed
// `toast` in scope.

// --- shared page helpers begin ---
let toastTimer: number | null = null;

/**
 * Show the page's status toast for four seconds.
 * @param {string} message - The line to show.
 * @returns {void}
 */
function toast (message: string): void {
  const el = document.getElementById('toast') as HTMLElement | null;
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.classList.remove('show'); }, 4000);
}
// --- shared page helpers end ---

// --- shared tab reload begin ---
/**
 * Reload one tab and report whether the browser accepted it.
 *
 * UI-16: chrome.tabs.reload returns a promise and rejects on a chrome:// page,
 * a discarded tab or a tab that navigated away mid-call. Every reload waits for
 * it so a toast describes what happened instead of promising it.
 *
 * Round 6 (IMP-09): the Options page's copy used to carry an inner
 * `.catch(function () {})` and return true unconditionally, so a tab closed
 * between the query and the reload still counted as reloaded and the summary
 * announced it. The popup's copy never had the swallow; this one definition is
 * the popup's behaviour, and both pages now report what the browser accepted.
 * @param {number|null|undefined} tabId - The tab to reload.
 * @returns {Promise<boolean>} True when the tab really reloaded.
 */
async function reloadTab (tabId: number | null | undefined): Promise<boolean> {
  if (tabId == null) return false;
  try {
    await chrome.tabs.reload(tabId);
    return true;
  } catch (_) {
    return false;
  }
}
// --- shared tab reload end ---
