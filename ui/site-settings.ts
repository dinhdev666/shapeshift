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
 * Whether a stored map entry is an entry rather than corruption.
 *
 * `ss_site_settings` comes from storage, so a hand-edited profile (or a failed
 * write) can leave a string, an array or null where an origin's entry belongs.
 * Spreading such a value copies its characters/indexes into the entry instead
 * of replacing it; every path below treats a non-object as "no entry".
 * @param {*} value - The stored value.
 * @returns {boolean} True for a non-array object.
 */
function isSiteSettingEntry (value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Express one origin's change as the smallest delta the worker's merge accepts.
 * @param {Record<string, any>|null} nextEntry - The entry as the caller wants it.
 * @param {Record<string, any>|null} previousEntry - The entry as it was read.
 * @returns {SiteSettingDelta|null} The delta, or null when nothing moved.
 */
function siteSettingDelta (nextEntry: Record<string, any> | null, previousEntry: Record<string, any> | null): SiteSettingDelta | null {
  // BUG-18: a corrupt stored entry is not state. Treating a string as an entry
  // spread it character-by-character into `{0:'g',…}`; treating it as absent
  // lets the caller's next value replace it (or a removed corrupt entry clear).
  if (!isSiteSettingEntry(nextEntry)) return isSiteSettingEntry(previousEntry) ? { clear: true } : null;
  if (!isSiteSettingEntry(previousEntry)) return { patch: Object.assign({}, nextEntry) };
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
  const after = isSiteSettingEntry(next) ? next : {};
  const before = isSiteSettingEntry(previous) ? previous : null;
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

/**
 * Apply deltas to a settings map and return the new map.
 *
 * The popup and the Options page each carried this merge, byte for byte, in
 * their dead-channel fallback (GAP-14): re-read the key the worker owns, apply
 * only this page's deltas and write it back - never the snapshot the click
 * started from, which would revert every origin another context touched
 * meanwhile. The rule it enforces is the storage contract's: absence of an
 * origin means protection is ON, so an entry holding nothing but `enabled:true`
 * is not state and must not be written back as one.
 *
 * The caller keeps its own read and write: this is pure, so the two pages keep
 * their different error and latency semantics around it.
 * @param {Record<string, any>|null} store - The map as it was read.
 * @param {Record<string, SiteSettingDelta>} origins - The deltas to apply.
 * @returns {Record<string, any>} A new map; the input is not mutated.
 */
function applySiteSettingDeltas (store: Record<string, any> | null, origins: Record<string, SiteSettingDelta>): Record<string, any> {
  // BUG-18: the map itself can be corrupt too (a string/array/null), and so can
  // one origin's entry. Never spread either: a fresh object starts from the
  // valid entries only, and a corrupt entry is replaced by the delta's patch.
  const next = Object.assign({}, isSiteSettingEntry(store) ? store : {});
  Object.keys(origins).forEach(function (origin) {
    const delta = origins[origin];
    if (!delta || typeof delta !== 'object') return;
    if (delta.clear) { delete next[origin]; return; }
    const current = isSiteSettingEntry(next[origin]) ? next[origin] : {};
    const patch = isSiteSettingEntry(delta.patch) ? delta.patch : {};
    const entry = Object.assign({}, current, patch);
    (Array.isArray(delta.unset) ? delta.unset : []).forEach(function (key) { delete entry[key]; });
    const carriesState = Object.keys(entry).some(function (key) {
      return key !== 'enabled' || entry[key] === false;
    });
    if (carriesState) next[origin] = entry;
    else delete next[origin];
  });
  return next;
}
// --- site-settings delta (CORE-02) end ---
