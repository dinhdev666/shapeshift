export type {};
// ShapeShift - the shared ss_site_settings delta protocol (CORE-02).
//
// Both write surfaces - the popup and the Options page - express "this origin
// changed from X to Y" as the smallest delta the worker's merge understands: the
// keys that actually differ go in `patch`, the keys that disappeared go in
// `unset`, and a removed entry is `clear`. A key the user never touched is never
// in the delta, so a copy of the map that went stale while a surface was open
// cannot revert somebody else's edit.
//
// The two controllers used to carry byte-identical copies of this code, kept in
// step by a contract suite that compared their bodies. A second copy is a
// contract that can drift, so there is now ONE definition here and both pages
// load this file before their controller (popup.html, options.html).
// scripts/tests/options.ts asserts that the definition is unique and that
// neither controller carries a local copy.
// --- site-settings delta (CORE-02) begin ---
interface SiteSettingDelta {
  clear?: boolean;
  patch?: Record<string, unknown>;
  unset?: string[];
}

/**
 * Express one origin's change as the smallest delta the worker's merge accepts.
 * @param {Record<string, any>|null} nextEntry - The entry as the caller wants it.
 * @param {Record<string, any>|null} previousEntry - The entry as it was read.
 * @returns {SiteSettingDelta|null} The delta, or null when nothing moved.
 */
function siteSettingDelta (nextEntry: Record<string, any> | null, previousEntry: Record<string, any> | null): SiteSettingDelta | null {
  if (!nextEntry) return previousEntry ? { clear: true } : null;
  if (!previousEntry) return { patch: Object.assign({}, nextEntry) };
  const patch: Record<string, unknown> = {};
  const unset: string[] = [];
  Object.keys(nextEntry).forEach(function (key) {
    if (JSON.stringify(previousEntry[key]) !== JSON.stringify(nextEntry[key])) {
      patch[key] = nextEntry[key];
    }
  });
  Object.keys(previousEntry).forEach(function (key) {
    if (!Object.prototype.hasOwnProperty.call(nextEntry, key)) unset.push(key);
  });
  if (Object.keys(patch).length === 0 && unset.length === 0) return null;
  const delta: SiteSettingDelta = {};
  if (Object.keys(patch).length) delta.patch = patch;
  if (unset.length) delta.unset = unset;
  return delta;
}

/**
 * Deltas for the whole map.
 *
 * `previous` is the snapshot the caller started from; without it the caller is
 * declaring a complete entry for each origin and the delta may only add, never
 * remove.
 * @param {Record<string, any>|null} next - The map as the caller wants it.
 * @param {Record<string, any>|null} previous - The map as it was read.
 * @returns {Record<string, SiteSettingDelta>} One delta per origin that moved.
 */
function siteSettingDeltas (next: Record<string, any> | null, previous: Record<string, any> | null): Record<string, SiteSettingDelta> {
  const after = next || {};
  const before = previous || null;
  const origins: Record<string, SiteSettingDelta> = {};
  Object.keys(after).forEach(function (origin) {
    const delta = siteSettingDelta(after[origin], before ? before[origin] : null);
    if (delta && (delta.clear || Object.keys(delta.patch || {}).length || (delta.unset || []).length)) {
      origins[origin] = delta;
    }
  });
  if (before) {
    Object.keys(before).forEach(function (origin) {
      if (!Object.prototype.hasOwnProperty.call(after, origin)) origins[origin] = { clear: true };
    });
  }
  return origins;
}
// --- site-settings delta (CORE-02) end ---
