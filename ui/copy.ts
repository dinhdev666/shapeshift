export type {};
// ShapeShift - the user-facing copy the two write surfaces share (GAP-53).
//
// The popup and the Options page used to carry byte-identical copies of both
// formatters, kept in step by a contract suite that executed and diffed them.
// The wording had already drifted once while the comments claimed it agreed -
// the popup pointed at "the round button" and the control room at "Generate new
// identity" - so the copies were the drift risk rather than the protection.
// There is one definition here, loaded by both pages before their controller
// (popup.html, options.html).

// --- shared copy formatters (GAP-53) begin ---
/**
 * Format a counter the way both surfaces print it: 1200 -> "1.2K".
 * @param {unknown} value - The raw counter.
 * @returns {string} The compact label.
 */
function formatCount (value: unknown): string {
  const n = Number(value) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace('.0', '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace('.0', '') + 'K';
  return String(n);
}

/**
 * Explain a refused rotation (CORE-06).
 *
 * The worker refuses a per-origin rotation with a machine-readable code
 * (per-origin fingerprints off is the common one). "Rotation failed - see
 * diagnostics" sent the user to look at hook health for a setting they own.
 * @param {string} code - The worker's refusal code.
 * @param {string} [scope] - The origin or scope the refusal is about.
 * @returns {string} The sentence to show.
 */
function rotationRefusalMessage (code: string, scope?: string): string {
  if (code === 'per-origin-disabled') {
    return 'Per-origin fingerprints are off - turn them on in Settings > Identity, or use "Generate new identity" to rotate every site';
  }
  if (code === 'invalid-origin') return 'No protectable origin to rotate' + (scope ? ' for ' + scope : '');
  return 'Rotation failed for ' + (scope || 'this site');
}
// --- shared copy formatters (GAP-53) end ---
