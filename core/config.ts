// Basic configuration knobs for fingerprint perturbation.
// P10: JSDoc annotations enable `tsc --noEmit` type-checking on the core engine.
//
// Architecture §4: defaults, schema version and the legacy flat-key map live
// in core/config-schema.js, which manifest.json loads first. This file builds
// the live config object from that schema and keeps the storage load/merge
// logic, so there is exactly one definition of what a default value is.
(function () {
  // GAP-78: `globalThis.ssConfigSchema || {}` degrades the inferred type to `{}`
  // whenever the file is checked on its own, so every `schema.defaults`,
  // `schema.presets`, ... read below reported a property that "does not exist"
  // and the file was excluded from `tsc --noEmit` instead of being fixed. The
  // cast teaches the checker the declared `ssConfigSchema` shape; the `|| {}`
  // fallback still runs at runtime for a load order that skipped the schema.
  const schema = /** @type {typeof globalThis.ssConfigSchema} */ (globalThis.ssConfigSchema || {}) as typeof globalThis.ssConfigSchema;
  const defaults = schema.defaults || {};
  // P1: this used to be a shallow copy, so every nested group
  // (`config.navigator`, `config.webrtc`, ...) was the SAME object as
  // `schema.defaults.navigator`. A hook that mutated its group in place
  // therefore edited the process-wide defaults, and the next
  // ssLoadConfig() call merged the mutated values back in as if the user
  // had chosen them. Deep-clone the groups so defaults stay pristine.
  /**
   * Deep-clone a nested config group so defaults stay pristine.
   * @param {Record<string, unknown>|*} v
   * @returns {Record<string, unknown>|*}
   */
  const cloneGroup = (v: unknown): unknown => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const out = {} as Record<string, unknown>;
    for (const gk in v) {
      const val = v[gk];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        out[gk] = cloneGroup(val);
      } else {
        out[gk] = val;
      }
    }
    return out;
  };
  /** @type {Record<string, unknown>} */
  const config = {} as Record<string, unknown>;
  for (const k in defaults) config[k] = cloneGroup(defaults[k]);

  // GAP-24: `syncConfig` decides whether the settings follow the signed-in
  // account. The literal default lives in core/config-schema.js, not here, but
  // a stored config written by an older build has no such key at all - so the
  // live config always carries it, read through the schema when it is declared
  // there and normalised to a boolean either way. Anything that is not exactly
  // `true` means "keep this device's settings local", which is the safe
  // direction for a switch that controls whether data leaves the device.
  const SYNC_CONFIG_KEY = 'syncConfig';
  if (typeof config[SYNC_CONFIG_KEY] !== 'boolean') config[SYNC_CONFIG_KEY] = false;

  // IMP-59: the schema version is stamped on the live config BEFORE the
  // pristine copy below is taken. It used to be assigned ~55 lines later, so
  // `pristineDefaults` - the base every ssLoadConfig() merges from - had no
  // version key at all, and a fresh profile published a live config without it
  // (publishConfig deletes every live key the merge did not produce).
  const CONFIG_VERSION = schema.version || 1;
  config.ssConfigVersion = CONFIG_VERSION;

  // Round 6 (IMP-03): `config` is also the LIVE config - it is published as
  // `globalThis.ssConfig` and mutated in place by publishConfig(), which is why
  // ssLoadConfig rebuilt its "defaults" base from this same object and thereby
  // made the previous USER config the base. Any key the validator drops, or that
  // storage is missing, then resolved to the stale user value instead of the
  // schema default, and a later failed read published old settings AS defaults.
  // Keep one pristine copy that nothing publishes and nothing mutates.
  /** @type {Record<string, unknown>} */
  const pristineDefaults = {} as Record<string, unknown>;
  for (const k in config) pristineDefaults[k] = cloneGroup(config[k]);
  /**
   * Whether a stored config object asks for cross-device config sync.
   * @param {*} cfg - Stored (unvalidated) config object.
   * @returns {boolean} True only when the flag is exactly `true`.
   */
  // GAP-37: the read is own-property only. With an own "__proto__" member (what
  // `JSON.parse('{"__proto__": {"syncConfig": true}}')` produces) a bare read
  // answered `true` for a flag the user never set, and this predicate gates the
  // one path that copies settings between devices.
  const syncConfigWanted = (cfg: any): boolean => !!cfg && typeof cfg === 'object' &&
    Object.prototype.hasOwnProperty.call(cfg, SYNC_CONFIG_KEY) &&
    cfg[SYNC_CONFIG_KEY] === true;

  const LEGACY_FLAT_TO_NESTED = schema.flatToNested || {};

  // GAP-37: `{"__proto__": {...}}` in a stored or imported config used to be
  // applied as a PROTOTYPE SET rather than as a key. `JSON.parse` produces an
  // own "__proto__" data property, so `out[k] = stored[k]` in the copy loops
  // below ran the inherited setter, the next `for...in` then enumerated the
  // inherited members as if they were config keys, and Options Import could
  // therefore persist `debug: true` (or `syncConfig: true`) without the key ever
  // appearing in the UI. `constructor` was already dropped by the known-key
  // check in ssValidateConfig, so these three names are skipped everywhere a
  // key from an untrusted object is copied - which is the only outcome that
  // cannot mutate a prototype.
  const UNSAFE_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  /**
   * True when a key from an untrusted config object may be copied.
   * @param {string} key - Config key.
   * @returns {boolean} False for the names that would mutate a prototype.
   */
  const isSafeConfigKey = (key: string): boolean => !UNSAFE_CONFIG_KEYS.has(key);

  // PROP-20 (and PROP-07 below): the guard above is silent, and it has to be -
  // a rejected name must never be copied. The consequence was that a stored
  // config carrying `constructor` or `__proto__` was cleaned before
  // ssValidateConfig ever saw it, so the one place that names a bad key and
  // reports it never ran, and Diagnostics showed a healthy config while the
  // value the user thought was stored was gone. ssNormalizeConfig now records
  // each name it refuses, keyed on the object it returns, and ssValidateConfig
  // folds that list into the SAME `dropped` report - one path, one diagnostic.
  //
  // The carrier is a WeakMap rather than a property on the returned object: the
  // normalised config is persisted, JSON-serialised and diffed by the Options
  // page, and any extra own key - even a non-enumerable one - would be a shape
  // change in a value that every frame reads. A caller that normalises and then
  // validates a COPY simply gets no carry-over, which is correct: that copy
  // never went through the guard.
  /** @type {WeakMap<object, string[]>} */
  const normalizeRefusedKeys = new WeakMap();

  // Config schema version (Architecture §4). Storing the version lets a future
  // release migrate an old ssConfig instead of silently reading keys that no
  // longer mean what they used to. The constant and the stamp on the live
  // config are declared above, before the pristine defaults are cloned
  // (IMP-59).

  // One-shot migrations keyed by the version they upgrade *from*. Each entry
  // rewrites a stored config object in place and the chain runs until the
  // stored version reaches CONFIG_VERSION.
  const CONFIG_MIGRATIONS = schema.migrations || {};

  /**
   * Run one-shot config version migrations.
   * @param {Record<string, unknown>} stored - Stored config object.
   * @returns {Record<string, unknown>} Migrated config.
   */
  globalThis.ssMigrateConfig = function (stored: Record<string, unknown>): Record<string, unknown> {
    if (!stored || typeof stored !== 'object') return stored;
    // GAP-78: `stored.ssConfigVersion` is `unknown`; narrowing it with
    // Number.isInteger does not carry the number type through the ternary, so
    // `version + 1` looked like arithmetic on `unknown`. The Number() cast is a
    // pure type aid - the target is already a number when it is reachable.
    /** @type {number} */
    let version = Number.isInteger(stored.ssConfigVersion) ? Number(stored.ssConfigVersion) : 0;
    while (version < CONFIG_VERSION) {
      const step = CONFIG_MIGRATIONS[version];
      if (typeof step !== 'function') { stored.ssConfigVersion = CONFIG_VERSION; break; }
      stored = step(stored);
      const next = Number.isInteger(stored.ssConfigVersion) ? Number(stored.ssConfigVersion) : version + 1;
      if (next <= version) { stored.ssConfigVersion = CONFIG_VERSION; break; }
      version = next;
    }
    return stored;
  };

  /**
   * Normalize a stored config: migrate, fold legacy flat keys into nested
   * groups, apply profile preset overrides, and map legacy flags.
   * @param {Record<string, unknown>} stored - Raw stored config.
   * @returns {Record<string, unknown>} Normalized config.
   */
  globalThis.ssNormalizeConfig = function (stored: Record<string, unknown>): Record<string, unknown> {
    if (!stored || typeof stored !== 'object') return {};
    /** @type {Record<string, unknown>} */
    let out = {} as Record<string, unknown>;
    // PROP-20/PROP-07: the names this pass refused, folded into the single
    // ssValidateConfig report once the object is final. Collected locally
    // because the migration step below may RETURN a different object, so the
    // carrier is attached to whatever object actually leaves this function.
    /** @type {string[]} */
    const refused = [];
    const refuse = (key: string): void => { if (refused.indexOf(key) === -1) refused.push(key); };
    // GAP-37: skip the names that would set a prototype instead of a key (the
    // Import path reaches this line with a JSON.parsed object that can carry
    // an own "__proto__").
    for (const k in stored) {
      if (isSafeConfigKey(k)) out[k] = stored[k];
      else refuse(k);
    }
    // SHAPE-25: the migration contract allows a step to RETURN a new object
    // (`stored = step(stored)`), but this call was a bare statement, so a step
    // written that way was silently discarded - including its version stamp, so
    // the next save re-stamped the current version and the migration could never
    // run again. Keep the returned object.
    out = globalThis.ssMigrateConfig(out) || out;

    // BUG-07/BUG-11: resolve the WebRTC policy from the STORED input before a
    // profile preset or the schema defaults can fill it in. `effectiveWebrtcMode`
    // only consults the legacy booleans when `webrtc.mode` is absent, but
    // ssLoadConfig merges the default `mode` into every profile - so a stored
    // pre-tri-state `{ forceRelay: true }` used to run `block-host-srflx` and
    // `{ blockIPLeak: false }` still blocked. This pass materializes the stored
    // policy into `webrtc.mode`, with one precedence rule shared with
    // ssFlattenConfig: valid nested mode, then valid flat `webrtcMode`, then
    // valid flat `mode`, then the legacy booleans folded exactly the way the
    // hooks read them. A value that still equals the schema default stays a
    // persisted default, so a profile preset may still replace it below; a
    // non-default stored value is an explicit choice and blocks the preset.
    const ownsConfigKey = (obj: Record<string, unknown> | null | undefined, key: string): boolean =>
      !!obj && Object.prototype.hasOwnProperty.call(obj, key);
    const storesWithDifferentValue = (value: unknown, expected: unknown): boolean =>
      value !== undefined && value !== expected;
    const WEBRTC_MODES = ((schema.stringEnums && schema.stringEnums['webrtc.mode']) ||
      ['off', 'block-host-srflx', 'relay-only']) as string[];
    const isWebrtcMode = (value: unknown): value is string =>
      typeof value === 'string' && WEBRTC_MODES.indexOf(value) !== -1;
    const storedWebrtcGroup = (out.webrtc && typeof out.webrtc === 'object' && !Array.isArray(out.webrtc))
      ? out.webrtc as Record<string, unknown> : null;
    const storedNestedMode = ownsConfigKey(storedWebrtcGroup, 'mode') ? storedWebrtcGroup!.mode : undefined;
    const storedFlatMode = ownsConfigKey(out, 'webrtcMode') ? out.webrtcMode : undefined;
    const storedFlatAlias = ownsConfigKey(out, 'mode') ? out.mode : undefined;
    const nestedValidMode = isWebrtcMode(storedNestedMode) ? storedNestedMode : undefined;
    const flatValidMode = isWebrtcMode(storedFlatMode) ? storedFlatMode : undefined;
    const aliasValidMode = isWebrtcMode(storedFlatAlias) ? storedFlatAlias : undefined;
    const nestedForceRelay = ownsConfigKey(storedWebrtcGroup, 'forceRelay')
      ? storedWebrtcGroup!.forceRelay : undefined;
    const nestedBlockIPLeak = ownsConfigKey(storedWebrtcGroup, 'blockIPLeak')
      ? storedWebrtcGroup!.blockIPLeak : undefined;
    const flatForceRelay = ownsConfigKey(out, 'forceRelay') ? out.forceRelay : undefined;
    const flatBlockIPLeak = ownsConfigKey(out, 'blockIPLeak') ? out.blockIPLeak : undefined;
    const legacyForceRelay = nestedForceRelay !== undefined ? nestedForceRelay : flatForceRelay;
    const legacyBlockIPLeak = nestedBlockIPLeak !== undefined ? nestedBlockIPLeak : flatBlockIPLeak;
    let storedWebrtcMode: string | undefined =
      nestedValidMode !== undefined ? nestedValidMode
        : flatValidMode !== undefined ? flatValidMode
          : aliasValidMode;
    if (storedWebrtcMode === undefined &&
        (legacyForceRelay !== undefined || legacyBlockIPLeak !== undefined)) {
      storedWebrtcMode = legacyForceRelay === true ? 'relay-only'
        : (legacyBlockIPLeak === false ? 'off' : 'block-host-srflx');
    }
    if (ownsConfigKey(out, 'webrtcMode') || ownsConfigKey(out, 'mode')) {
      // The alias that lost is named, exactly like the generic fold below; an
      // alias that repeats the authoritative value is consumed silently.
      if (nestedValidMode !== undefined) {
        if (storesWithDifferentValue(storedFlatMode, nestedValidMode)) refuse('webrtcMode');
        if (storesWithDifferentValue(storedFlatAlias, nestedValidMode)) refuse('mode');
      } else if (storedFlatMode !== undefined && storedFlatAlias !== undefined &&
                 storedFlatMode !== storedFlatAlias) {
        // Round 6 (K): the real flat spelling wins when it is valid; an invalid
        // webrtcMode must not hide a valid `mode` the user stored.
        refuse(flatValidMode !== undefined ? 'mode' : 'webrtcMode');
      }
      delete out.webrtcMode;
      delete out.mode;
    }
    // Keep the nested group copy safe even when no flat alias remains to make
    // the generic fold below rebuild it (GAP-37): a JSON-parsed own
    // "__proto__" must be dropped and reported, never kept as a key.
    let cleanWebrtcGroup: Record<string, unknown> | null = null;
    if (storedWebrtcGroup) {
      cleanWebrtcGroup = {};
      for (const gk in storedWebrtcGroup) {
        if (isSafeConfigKey(gk)) cleanWebrtcGroup[gk] = storedWebrtcGroup[gk];
        else refuse('webrtc.' + gk);
      }
    }
    if (storedWebrtcMode !== undefined) {
      const group = cleanWebrtcGroup || {};
      group.mode = storedWebrtcMode;
      out.webrtc = group;
    } else if (cleanWebrtcGroup) {
      out.webrtc = cleanWebrtcGroup;
    }

    // FEAT-2: apply profile preset overrides BEFORE the flat-key fold. A preset
    // key can itself be a legacy flat name (`webrtcMode`), and applying it after
    // the fold left it as an unknown top-level key that ssValidateConfig()
    // dropped on the next save. The fold below writes the user's stored flat
    // value over the preset, so an explicit choice still wins.
    const PROFILE_PRESETS = schema.presets || {};
    // GAP-78: `out.profile` is `unknown`; narrowing to a string keeps the
    // preset lookup indexable and is exactly the old truthiness test for every
    // value that could ever be a profile name.
    const profileName = typeof out.profile === 'string' ? out.profile : '';
    // IP-13: "did the user explicitly choose this key?" used to be answered with
    // `hasOwnProperty`, which is true for every key Options persists - it saves
    // the whole merged config, not a diff. The preset branch was therefore dead
    // code in practice: picking Light or Maximum stored `profile` and left every
    // other value exactly where it was, with no toast and no report. A stored
    // value that still EQUALS the schema default is a persisted default, not a
    // choice, so the preset applies to it; a value that differs from the default
    // is an explicit choice and still wins.
    //
    // A preset key with no top-level schema default (`webrtcMode`, whose home is
    // the nested group) has nothing to compare against, so it stays governed by
    // the fold-target guard below - which is what protects the nested value.
    const isPersistedDefault = (key: string, value: unknown): boolean =>
      Object.prototype.hasOwnProperty.call(defaults, key) && defaults[key] === value;
    // IMPROVEMENTS-C5: the flat aliases this run of the preset branch actually
    // wrote. The PROP-07 rule below drops a flat alias whenever the STORED
    // nested group owns the sub-key, which is right for a user's alias and wrong
    // for one the preset just produced from a nested value still at its default.
    const presetApplied = new Set<string>();
    if (profileName && PROFILE_PRESETS[profileName] && profileName !== 'balanced') {
      const preset = PROFILE_PRESETS[profileName];
      for (const pk in preset) {
        if (Object.prototype.hasOwnProperty.call(out, pk) && !isPersistedDefault(pk, out[pk])) continue;
        // GAP-64: a preset key can itself be a legacy flat alias whose real
        // home is a NESTED group (`webrtcMode` -> `webrtc.mode`). The
        // hasOwnProperty test above only sees top-level spellings, and no
        // persisted config ever carries one - Options saves the nested group,
        // so `webrtcMode` is always absent and the alias was always admitted.
        // The fold below then wrote `light.webrtcMode: 'off'` straight over the
        // user's stored `webrtc.mode: 'relay-only'`: selecting the Light profile
        // silently dropped WebRTC protection and the IP the user asked to hide
        // leaked, with no toast and no dropped-key report. Skip the preset key
        // when its fold target is already an own sub-key of the stored group.
        const foldTarget = LEGACY_FLAT_TO_NESTED[pk];
        if (foldTarget) {
          const group = out[foldTarget[0]];
          if (group && typeof group === 'object' && !Array.isArray(group) &&
              Object.prototype.hasOwnProperty.call(group, foldTarget[1])) {
            // IMPROVEMENTS-C5: the guard skipped the preset key whenever the
            // stored group owned the sub-key - and Options persists the WHOLE
            // nested group, so it always does. `light` (`webrtcMode: 'off'`) and
            // `maximum` (`'relay-only'`) were therefore both no-ops for the one
            // surface where the WebRTC policy actually lives, while the toast
            // said the profile was applied. A stored sub-key that still equals
            // the nested schema default is a persisted default, not a choice -
            // the same rule `isPersistedDefault` applies to top-level keys - so
            // only a value that differs is protected.
            const groupDefaults = defaults[foldTarget[0]];
            const nestedDefault = (groupDefaults && typeof groupDefaults === 'object')
              ? groupDefaults[foldTarget[1]] : undefined;
            if (group[foldTarget[1]] !== nestedDefault) continue;
          }
        }
        out[pk] = preset[pk];
        presetApplied.add(pk);
      }
    }

    for (const flatKey in LEGACY_FLAT_TO_NESTED) {
      if (!Object.prototype.hasOwnProperty.call(out, flatKey)) continue;
      const pair = LEGACY_FLAT_TO_NESTED[flatKey];
      // Round 6 (K): `webrtcMode` and the phantom `mode` alias fold into the
      // same target, and `mode` is declared last - so a save payload that
      // carried both (the Options page rebuilds `config` from the flat defaults,
      // which expand `webrtc.mode` into `mode`) always ended with the STALE
      // alias winning. The WebRTC policy select therefore never persisted while
      // the UI said "Settings saved". When both are STORED keys the real key is
      // authoritative and the alias is dropped. This must test `stored`, not
      // `out`: the loop deletes `out.webrtcMode` as soon as it folds it, so a
      // guard reading `out` here would never see it.
      if (flatKey === 'mode' &&
          Object.prototype.hasOwnProperty.call(stored, 'webrtcMode') &&
          stored.webrtcMode !== stored.mode) {
        delete out[flatKey];
        refuse(flatKey);
        continue;
      }
      // PROP-07: the STORED NESTED GROUP outranks any flat alias that targets
      // it. The rule above settled the two flat spellings of one group; this one
      // settles the flat-vs-nested case, and it is a privacy bug rather than a
      // UI one: a config carrying `{ webrtc: { mode: 'relay-only' }, mode: 'off' }`
      // (an import from a newer build, a hand edit, a sync replica merged beside
      // a local store) folded the alias LAST, so the stored `relay-only` policy
      // silently became `off` and the IP the user asked to hide leaked - with an
      // empty `dropped`, because the fold had already consumed the key. The
      // nested group is the shape Options actually saves (AGENTS.md §6), so it is
      // the authoritative spelling everywhere; the alias is dropped, and named
      // only when it disagreed. An alias that merely repeats the stored value
      // changes nothing, and reporting it would toast "Dropped invalid keys" on
      // an ordinary save.
      const storedTarget = stored[pair[0]];
      if (!presetApplied.has(flatKey) &&
          storedTarget && typeof storedTarget === 'object' && !Array.isArray(storedTarget) &&
          Object.prototype.hasOwnProperty.call(storedTarget, pair[1])) {
        if (storedTarget[pair[1]] !== out[flatKey]) refuse(flatKey);
        delete out[flatKey];
        continue;
      }
      // CORE-05: read the value from the normalized object, not from `stored`.
      // A preset that writes a legacy flat name (profile 'maximum' sets
      // `webrtcMode: 'relay-only'`) only exists on `out`; gating on
      // `hasOwnProperty(stored, flatKey)` skipped it, so selecting the profile
      // applied nothing and ssValidateConfig then reported the preset key as an
      // unknown top-level key - the user saw "Dropped invalid keys" on save and
      // the WebRTC policy never changed.
      const value = out[flatKey];
      /** @type {Record<string, unknown>} */
      const src = (out[pair[0]] && typeof out[pair[0]] === 'object' && !Array.isArray(out[pair[0]]))
        ? /** @type {Record<string, unknown>} */ (out[pair[0]] as Record<string, unknown>)
        : /** @type {Record<string, unknown>} */ (config[pair[0]] || {}) as Record<string, unknown>;
      const merged = {} as Record<string, unknown>;
      // GAP-37 (nested path): a group carried in a stored/imported config can
      // hold an own "__proto__" too, and copying it would set the merged group's
      // prototype instead of a key - invisible in the UI, readable by every hook.
      // PROP-20: it is also recorded, as `group.subKey` - the spelling
      // ssValidateConfig already uses for a nested drop - so the refusal reaches
      // Diagnostics instead of vanishing here.
      for (const gk in src) {
        if (isSafeConfigKey(gk)) merged[gk] = src[gk];
        else refuse(pair[0] + '.' + gk);
      }
      merged[pair[1]] = value;
      out[pair[0]] = merged;
      // The legacy flat key has been folded into its nested group; remove it
      // so ssValidateConfig() never sees the flat name as an unknown top-level
      // key and wrongly drops it (and toasts "Dropped invalid keys" on save).
      delete out[flatKey];
    }

    // FEAT-1: backward-compat mapping from legacy surface flags to the
    // consistent enable*Protection convention. If the stored config has the
    // old flag and not the new one, copy the value to the new key so both
    // worlds (which check the new key) see the same state. This runs AFTER
    // the preset so a legacy override beats a preset default.
    //
    // BUG-28: the legacy key is then DELETED (it is no longer a schema key, so
    // leaving it in the object would make ssValidateConfig drop it and toast
    // "Dropped invalid keys" on an ordinary save), and the delete goes through
    // `refuse()` only when the fold actually changed something - a stored legacy
    // value that agreed with its master is migrated silently, one that disagreed
    // is named. The old flags used to gate the hooks with their own `=== false`
    // early return while no control rendered them, so a stored
    // `enableCanvasNoise: false` disabled the surface with no way back from the
    // UI. Folding it into the master and dropping the legacy name means the
    // stored config that leaves this function has exactly one key per surface,
    // and that key is the one Options renders.
    const LEGACY_FLAG_MAP = {
      enableCanvasNoise: 'enableCanvasProtection',
      enableWebGLMasking: 'enableWebGlProtection',
      enableAudioNoise: 'enableAudioProtection',
    };
    for (const oldKey in LEGACY_FLAG_MAP) {
      if (!Object.prototype.hasOwnProperty.call(out, oldKey)) continue;
      const masterKey = LEGACY_FLAG_MAP[oldKey];
      // A stored master always wins over the legacy alias, the same rule
      // PROP-07 applies to a flat alias over its nested group.
      if (!Object.prototype.hasOwnProperty.call(out, masterKey)) {
        out[masterKey] = out[oldKey];
      } else if (out[oldKey] !== out[masterKey]) {
        refuse(oldKey);
      }
      delete out[oldKey];
    }

    // PROP-21: `timingJitter` is a 0-20 ms magnitude, and core/timing.js has
    // always accepted the BOOLEAN spelling too (`true` -> 5 ms), because that is
    // what an older build wrote and what a hand-edited config still carries.
    // ssValidateConfig only accepts a number, so `{ timingJitter: true }` was
    // repaired here into a value validate then dropped - the documented
    // affordance was accepted by the engine and refused by the gate that guards
    // it. Normalise the boolean in this step, before the clamp below, so both
    // spellings reach the hooks as the same number. The numeric path is
    // untouched: a slider value is already a number and only gets clamped.
    if (out.timingJitter === true) out.timingJitter = 5;
    else if (out.timingJitter === false) out.timingJitter = 0;

    // SHAPE-26: an out-of-range number used to be dropped by ssValidateConfig,
    // so ssLoadConfig fell back to the schema DEFAULT (`canvasNoiseStrength: 12`
    // became 2) while the per-origin override path clamped the identical value
    // against the identical bounds (becoming 10). Same number, two outcomes, and
    // the user's intent was thrown away rather than moved to the boundary. Clamp
    // here, in the repair step, so validate still sees a legal value and the
    // documented "validate rejects, sanitize clamps" split stays true.
    //
    // P-10: this is also where an integer-only numeric key is TRUNCATED.
    // core/hash.js hands its loop `Math.trunc(kdfIterations)`, so a stored 1000.7
    // passed ssValidateConfig and this clamp untouched while the KDF ran 1000
    // rounds - the number Options showed was not the number the derivation used.
    // Truncating here (rather than rounding) is deliberate: it is the same
    // operation the KDF performs, so the stored value IS the effective one by
    // construction and not by two implementations agreeing. The other bounded keys
    // are fractional by contract (rotationIntervalHours 0.5, audioNoiseStrength
    // 1e-7), so the integer set is named explicitly.
    const clampInto = (target: Record<string, unknown>, key: string, bounds: number[], dottedKey: string): void => {
      const v = target[key];
      if (typeof v !== 'number' || !Number.isFinite(v)) return;
      const clamped = (v < bounds[0]) ? bounds[0] : ((v > bounds[1]) ? bounds[1] : v);
      target[key] = CONFIG_INTEGER_KEYS[dottedKey] ? Math.trunc(clamped) : clamped;
    };
    for (const key in out) {
      const bounds = CONFIG_NUMERIC_BOUNDS[key];
      if (bounds) { clampInto(out, key, bounds, key); continue; }
      const group = out[key] as Record<string, unknown>;
      if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
      for (const gk in group) {
        const gBounds = CONFIG_NUMERIC_BOUNDS[key + '.' + gk];
        if (gBounds) clampInto(group, gk, gBounds, key + '.' + gk);
      }
    }
    // PROP-20/PROP-07: hand the names this pass refused to the validator, which
    // owns the one diagnostic. Attached to the final object (after migration and
    // the preset/fold repairs), because that is the object its caller validates.
    if (refused.length > 0) normalizeRefusedKeys.set(out, refused);
    return out;
  };

  // -------------------------------------------------------------------------
  // BUG-13: one definition of "is this origin protected?".
  //
  // The popup read `siteEntry.enabled !== false` and ignored `pausedUntil`,
  // while content/bootstrap.js treated a lapsed pause as active. A timed pause
  // that had already expired therefore showed "Protection paused / real
  // fingerprint visible" in the popup on a page the engine was spoofing - the
  // UI contradicted the engine about the one thing the user trusts it for.
  // Both call sites ask this function instead of re-deriving the rule, so they
  // cannot disagree again.
  // -------------------------------------------------------------------------

  // A corrupt `pausedUntil` keeps the origin paused - the conservative
  // direction, because the entry is an explicit user pause and a data problem
  // must not silently undo it. That decision used to be invisible: the popup
  // says "paused", bootstrap skips its hooks, and nothing anywhere explains why
  // the site never comes back. Record it on the same session-scoped
  // ss_diagnostics channel ssValidateConfig already uses for dropped keys, so
  // the Diagnostics pane can name the bad entry instead of the user guessing.
  // Only the raw value travels: this predicate is called per origin and does not
  // know (or need) which origin it is answering for.
  // GAP-16: this file runs in every frame of every tab, and it used to
  // read-modify-write `ss_diagnostics` itself for its two page-side reports.
  // That bypassed the worker's serialised queue (enqueueDiagnostics /
  // updateDiagnostics exist precisely because overlapping merges lose fields): a
  // frame that had read `{ failedInstallers: 4 }` a moment before the worker
  // recorded a `lastWorkerError` wrote its stale copy back, the worker error
  // vanished, and Diagnostics went green after a bad load. The page now SENDS
  // the fields it knows about and the worker - the only writer of the key -
  // merges them under its queue. Nothing here touches session storage.
  let diagnosticReportWarned = false;
  // CORE-04: a diagnostic that never reaches the worker is exactly the blind
  // spot these fields exist to close, so a dead channel - or a worker that
  // answered `success: false` - is logged once per page context, because this
  // runs on every page load.
  const warnOnce = (error?: unknown): void => {
    if (diagnosticReportWarned) return;
    diagnosticReportWarned = true;
    console.warn('[shapeshift][config] Could not report a diagnostic to the worker:',
      (error && (error as Error).message) ? (error as Error).message : String(error));
  };
  /**
   * Ask the worker to merge a diagnostics patch into ss_diagnostics.
   * @param {Record<string, unknown>} patch - Fields to record; the worker
   *   whitelists them, so an unexpected key can never reach the pane.
   * @returns {void}
   */
  const reportDiagnostic = (patch: Record<string, unknown>): void => {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime) return;
      if (typeof chrome.runtime.sendMessage !== 'function') return;
      const pending = chrome.runtime.sendMessage({ type: 'SS_DIAGNOSTIC', patch: patch });
      if (!pending || typeof pending.then !== 'function') return;
      // IMPROVEMENTS-L4: a REFUSAL is a resolved promise, so `.catch()` alone
      // never fired for the one failure this warning exists for - the worker
      // answered `{success:false, code:'diagnostics-write-failed'}` because the
      // session area would not take the write. Read the flag.
      pending.then(function (reply) {
        if (reply && reply.success === false) warnOnce();
      }).catch(function (error) {
        warnOnce(error);
      });
    } catch (_) { /* diagnostics are best-effort */ }
  };

  let corruptPauseReported = null;
  /**
   * Best-effort: report an unusable `pausedUntil` for the Diagnostics pane.
   * @param {unknown} raw - The stored pausedUntil value that failed to parse.
   * @returns {void}
   */
  const reportCorruptPause = (raw: unknown): void => {
    let value = '';
    try {
      value = String(raw).slice(0, 80);
    } catch (_) {
      value = '(unstringifiable)';
    }
    // One report per page context: ssOriginEnabled runs on every navigation, so a
    // corrupt entry would otherwise message the worker on every load.
    if (value === corruptPauseReported) return;
    corruptPauseReported = value;
    // ss-lint-allow: wall-clock (a diagnostic timestamp, never a seed input)
    reportDiagnostic({ corruptPauseUntil: value, corruptPauseAt: new Date().toISOString() });
  };

  // PROP-19: this mirrors reportCorruptPause for the dropped-key report.
  // ssValidateConfig runs once per document in EVERY frame (and again on every
  // navigation) against the same stored config, and this file runs in all of
  // them - so one permanently invalid stored key cost one SS_DIAGNOSTIC message
  // and one worker session write per frame per navigation, forever. Two rules
  // fix that without hiding the problem: the LIST that travels is capped, so a
  // hand-edited store with fifty stray keys cannot write fifty entries, and a
  // report is skipped when its (sorted, capped) signature is the one this
  // context already sent. A different set of bad keys still reports, so a second
  // corruption is not swallowed by the first - the gate sits on the signature,
  // not on "have I ever reported".
  const MAX_REPORTED_INVALID_KEYS = 12;
  let invalidKeysReported = null;
  /**
   * Best-effort: report the keys ssValidateConfig refused, once per signature.
   * @param {string[]} dropped - Every dropped key, in discovery order.
   * @returns {void}
   */
  const reportInvalidConfigKeys = (dropped: string[]): void => {
    const shown = dropped.slice().sort().slice(0, MAX_REPORTED_INVALID_KEYS);
    // `String()` because the type of a name that came out of an untrusted object
    // is not a string by construction; a NUL separator because no config key can
    // contain one, so two different lists cannot fold onto one signature.
    const signature = shown.map((k) => String(k)).join('\u0000');
    if (signature === invalidKeysReported) return;
    invalidKeysReported = signature;
    // ss-lint-allow: wall-clock (a diagnostic timestamp, never a seed input)
    reportDiagnostic({ invalidConfigKeys: shown, invalidConfigAt: new Date().toISOString() });
  };

  /**
   * Decide whether protection is ON for a stored site entry.
   * Absence of an entry means protected. A pause is explicit
   * ({ enabled: false }) and a timed pause carries pausedUntil; once that
   * instant has passed the origin is protected again.
   * @param {Record<string, unknown>|undefined} entry - ss_site_settings[origin].
   * @param {number} [now] - Epoch ms, injectable for tests.
   * @returns {boolean} True when protection is on for this origin.
   */
  globalThis.ssOriginEnabled = function (entry: Record<string, unknown> | undefined, now?: number): boolean {
    // No entry at all is the normal, protected state (AGENTS.md §6).
    if (!entry || typeof entry !== 'object') return true;
    if (entry.enabled !== false) return true;

    // An indefinite pause carries no usable deadline, so it stays paused. A
    // garbage timestamp is treated the same way: a pause the user asked for is
    // never silently lifted because the timestamp failed to parse. It is
    // reported instead, so the UI can explain the stuck pause.
    const until = entry.pausedUntil;
    let untilMs = null;
    if (typeof until === 'number' && Number.isFinite(until)) {
      untilMs = until;
    } else if (typeof until === 'string' && until !== '') {
      const parsed = Date.parse(until);
      if (Number.isFinite(parsed)) untilMs = parsed;
    }
    if (untilMs === null) {
      if (typeof until !== 'undefined') reportCorruptPause(until);
      return false;
    }

    // A pause must expire against real time; nothing here feeds seed
    // derivation, which is what the lint exception says.
    const reference = typeof now === 'number' && Number.isFinite(now) ? now : Date.now(); // ss-lint-allow: wall-clock
    return untilMs <= reference;
  };

  // -------------------------------------------------------------------------
  // IMP-2: Config schema validation at load time.
  //
  // A stored ssConfig can contain unknown keys, wrong types, or out-of-range
  // numbers (hand-edited, synced from an older build, or corrupted). Hooks
  // silently ignore unknown keys, so the corruption is invisible until a
  // surface misbehaves. Validate after normalization and drop anything that
  // does not match the schema, recording dropped keys in ss_diagnostics so the
  // Diagnostics pane can surface it.
  // -------------------------------------------------------------------------
  const CONFIG_NUMERIC_BOUNDS = {
    canvasNoiseStrength: [0, 10],
    webglJitter: [0, 10],
    audioNoiseStrength: [0, 1],
    'geolocation.noiseLevel': [0, 1],
    kdfIterations: [1, 200000],
    rotationIntervalHours: [0.5, 8760],
    timingJitter: [0, 20],
    saltGuardIntervalMinutes: [1, 1440],
  };
  // P-10: the numeric keys whose contract is a whole number, in the same dotted
  // spelling CONFIG_NUMERIC_BOUNDS uses. Every other bounded key is fractional by
  // design (`rotationIntervalHours: 0.5`, `audioNoiseStrength: 1e-7`), so the
  // truncation in ssNormalizeConfig must not be a blanket Math.trunc.
  const CONFIG_INTEGER_KEYS = { kdfIterations: true };
  // IMP-06: derived from core/config-schema.js, not re-declared here. The local
  // map this replaces listed `persona` only, so `webrtc.mode`, `profile` and
  // `rotationReloadScope` accepted any string: `{ profile: 'bogus' }` passed
  // validation, was persisted, and was then silently replaced by a hard-coded
  // fallback in the hooks. Nested groups are addressed with a dotted key
  // (`webrtc.mode`): that is the shape the nested-group branch of
  // ssValidateConfig looks up, and the shape CONFIG_NUMERIC_BOUNDS already uses
  // for `geolocation.noiseLevel`.
  const CONFIG_STRING_ENUM_KEYS = schema.stringEnums || {};

  /**
   * Validate a normalized config against the schema. Unknown keys, wrong
   * types, out-of-range numbers, and unknown string enums are dropped.
   * @param {Record<string, unknown>} cfg - Normalized config object.
   * @returns {{ valid: Record<string, unknown>, dropped: string[] }}
   */
  globalThis.ssValidateConfig = function (cfg: Record<string, unknown>): { valid: Record<string, unknown>; dropped: string[] } {
    if (!cfg || typeof cfg !== 'object') return { valid: {}, dropped: [] };
    /** @type {Record<string, unknown>} */
    const valid = {} as Record<string, unknown>;
    /** @type {string[]} */
    const dropped = [];
    // PROP-07/PROP-20: the keys ssNormalizeConfig refused are not visible to the
    // loop below - it deletes a shadowed alias and never copies an unsafe name -
    // so they enter the report here, from the carrier the normaliser left on this
    // very object. They are DROPPED keys, not invalid values: the caller's
    // `dropped` list is what tells Options to say "N keys were ignored".
    const refusedByNormalize = normalizeRefusedKeys.get(cfg);
    if (refusedByNormalize) {
      for (const refusedKey of refusedByNormalize) {
        if (dropped.indexOf(refusedKey) === -1) dropped.push(refusedKey);
      }
    }
    const knownKeys = new Set(Object.keys(defaults));
    knownKeys.add('ssConfigVersion');

    for (const key in cfg) {
      // GAP-37: a prototype key is refused here too, and refused VISIBLY (as a
      // dropped key) rather than silently - a stored config that carries one is
      // a hand-edited or imported file, and the Diagnostics pane should name it.
      if (!isSafeConfigKey(key)) {
        dropped.push(key);
        continue;
      }
      if (!knownKeys.has(key)) {
        dropped.push(key);
        continue;
      }
      const v = cfg[key] as Record<string, unknown> | boolean | number | string | undefined;
      const def = defaults[key] as Record<string, unknown> | number | boolean | string | undefined;

      // GAP-24: the sync switch is NORMALISED, not rejected. A hand-edited or
      // older store can carry `"true"`, `1` or nothing at all, and dropping the
      // key would (a) report it through the invalidConfigKeys diagnostic and
      // (b) leave the live config without a value for the one flag that decides
      // whether preferences leave the device. Only the literal `true` enables
      // sync; everything else is the documented off state.
      if (key === SYNC_CONFIG_KEY) {
        valid[key] = v === true;
        continue;
      }

      // IP-14: `ssConfigVersion` is the migration stamp ssLoadConfig writes, and
      // it used to fall through to the "keep as-is" tail: `0`, `-3`, `1.7`, `'2'`
      // and `null` were all persisted back, so ssMigrateConfig's
      // `Number.isInteger(...)` read them as "no version" and the migration chain
      // either re-ran forever or never ran at all. A version is a positive
      // integer by definition; anything else is dropped here, and the caller
      // re-stamps CONFIG_VERSION, so the stored value and the effective one agree.
      if (key === 'ssConfigVersion') {
        if (typeof v !== 'number' || !Number.isFinite(v) || Math.trunc(v) !== v || v < 1) {
          dropped.push(key);
          continue;
        }
        valid[key] = Math.trunc(v);
        continue;
      }

      // Numeric scalar: type + bounds.
      if (typeof def === 'number') {
        if (typeof v !== 'number' || !Number.isFinite(v)) { dropped.push(key); continue; }
        const bounds = CONFIG_NUMERIC_BOUNDS[key];
        if (bounds && (v < bounds[0] || v > bounds[1])) { dropped.push(key); continue; }
        valid[key] = v;
        continue;
      }

      // Boolean scalar.
      if (typeof def === 'boolean') {
        if (typeof v !== 'boolean') { dropped.push(key); continue; }
        valid[key] = v;
        continue;
      }

      // String enum (persona).
      if (typeof def === 'string') {
        const allowed = CONFIG_STRING_ENUM_KEYS[key];
        if (typeof v !== 'string' || (allowed && allowed.indexOf(v) === -1)) { dropped.push(key); continue; }
        valid[key] = v;
        continue;
      }

      // Nested group: validate each known sub-key.
      if (def && typeof def === 'object' && !Array.isArray(def)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const g = {} as Record<string, unknown>;
          for (const gk in def) {
            const gv = v[gk];
            if (typeof gv === 'undefined') continue;
            const gDef = def[gk];
            if (typeof gDef === 'boolean') {
              if (typeof gv !== 'boolean') { dropped.push(key + '.' + gk); continue; }
              g[gk] = gv;
            } else if (typeof gDef === 'number') {
              if (typeof gv !== 'number' || !Number.isFinite(gv)) { dropped.push(key + '.' + gk); continue; }
              const gBounds = CONFIG_NUMERIC_BOUNDS[key + '.' + gk];
              if (gBounds && (gv < gBounds[0] || gv > gBounds[1])) { dropped.push(key + '.' + gk); continue; }
              g[gk] = gv;
            } else if (typeof gDef === 'string') {
              const gAllowed = CONFIG_STRING_ENUM_KEYS[key + '.' + gk];
              if (typeof gv !== 'string' || (gAllowed && gAllowed.indexOf(gv) === -1)) { dropped.push(key + '.' + gk); continue; }
              g[gk] = gv;
            } else {
              g[gk] = gv;
            }
          }
          // GAP-90: the loop above walks the SCHEMA, not the input, so a
          // sub-key the schema does not declare disappeared without a word -
          // the exact silent drop the top-level branch was fixed for, just one
          // level down. A nested key written by a newer build (or a typo in a
          // hand-edited store) is now named in invalidConfigKeys as
          // `group.subKey`, so Diagnostics says which value went missing.
          for (const gk of Object.keys(v)) {
            if (!isSafeConfigKey(gk)) { dropped.push(key + '.' + gk); continue; }
            if (!Object.prototype.hasOwnProperty.call(def, gk)) dropped.push(key + '.' + gk);
          }
          valid[key] = g;
        } else {
          dropped.push(key);
        }
        continue;
      }

      // Fallback: keep the value as-is.
      valid[key] = v;
    }

    // Report dropped keys so the UI can show them. GAP-16: through the worker's
    // merge, not by rewriting the key here - see reportDiagnostic above.
    // PROP-19: capped and deduped per context; the returned list stays complete.
    if (dropped.length > 0) reportInvalidConfigKeys(dropped);

    return { valid, dropped };
  };

  // -------------------------------------------------------------------------
  // SHAPE-14: the per-origin `noiseOverrides` merge, in one place.
  //
  // content/bootstrap.js used to do this inline: it collected only the
  // override's own sub-keys and then REPLACED the group, so an override of
  // `navigator.hardwareConcurrency` reset every sibling flag for that origin -
  // and because the hooks read `flag !== false`, a globally disabled surface came
  // back on for that one site while Options still showed it off. The `else` arm
  // also admitted any value (`webrtc: { mode: 'nonsense' }`) and the numeric key
  // set was the hand-maintained bounds table instead of the schema.
  //
  // The merge lives here so it has one definition, can be tested directly, and
  // inherits the schema the rest of the loader already enforces.
  // -------------------------------------------------------------------------

  /**
   * Apply a stored per-origin override object to an effective config.
   * @param {Record<string, unknown>} base - Effective config (cloned, not mutated).
   * @param {Record<string, unknown>} overrides - Stored `noiseOverrides` (untrusted).
   * @returns {{config: Record<string, unknown>, applied: string[], dropped: string[]}}
   *   The patched config plus which keys were applied and which were refused.
   */
  globalThis.ssMergeOriginOverrides = function (base: Record<string, unknown>, overrides: Record<string, unknown>): {
    config: Record<string, unknown>;
    applied: string[];
    dropped: string[];
  } {
    /** @type {Record<string, unknown>} */
    const src = (base && typeof base === 'object') ? base : {} as Record<string, unknown>;
    /** @type {Record<string, unknown>} */
    const out = {} as Record<string, unknown>;
    // GAP-37: the same prototype-key guard as the normalize/validate copies, so
    // no path in this file can turn a key from an untrusted object into a
    // prototype.
    for (const k in src) { if (isSafeConfigKey(k)) out[k] = src[k]; }
    /** @type {string[]} */
    const applied = [];
    /** @type {string[]} */
    const dropped = [];
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
      return { config: out, applied, dropped };
    }
    const defaults = schema.defaults || {};
    const enums = schema.stringEnums || {};
    const bounds = CONFIG_NUMERIC_BOUNDS;
    const kindOf = function (key: string): string {
      if (!Object.prototype.hasOwnProperty.call(defaults, key)) return 'unknown';
      const d = defaults[key];
      if (typeof d === 'boolean') return 'boolean';
      if (typeof d === 'number') return 'number';
      if (typeof d === 'string') return 'string';
      if (d && typeof d === 'object' && !Array.isArray(d)) return 'group';
      return 'unknown';
    };

    for (const key in overrides) {
      const value = overrides[key] as Record<string, unknown> | boolean | number | string | undefined;
      const kind = kindOf(key);
      if (kind === 'unknown') { dropped.push(key); continue; }
      if (kind === 'boolean') {
        if (typeof value === 'boolean') { out[key] = value; applied.push(key); } else dropped.push(key);
        continue;
      }
      if (kind === 'number') {
        if (typeof value !== 'number' || !Number.isFinite(value)) { dropped.push(key); continue; }
        const b = bounds[key];
        // IP-05: this clamp never TRUNCATED an integer-only key, while the
        // normalize/validate copies (clampInto, P-10) do. A per-origin
        // `kdfIterations: 1000.9` was clamped to 1000.9 here and handed to the
        // KDF, which runs Math.trunc -> 1000 rounds: the number the override
        // reported was not the number the derivation used, and the same value
        // stored globally DID truncate. Truncation is the KDF's own operation,
        // so the stored value is the effective one by construction.
        const clamped = b ? Math.min(Math.max(value, b[0]), b[1]) : value;
        out[key] = CONFIG_INTEGER_KEYS[key] ? Math.trunc(clamped) : clamped;
        applied.push(key);
        continue;
      }
      if (kind === 'string') {
        const allowed = enums[key];
        if (typeof value !== 'string' || (allowed && allowed.indexOf(value) === -1)) { dropped.push(key); continue; }
        out[key] = value;
        applied.push(key);
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) { dropped.push(key); continue; }
      const gDef: Record<string, unknown> = defaults[key] as Record<string, unknown> | undefined || {};
      const current: Record<string, unknown> = (src[key] && typeof src[key] === 'object' && !Array.isArray(src[key])) ? src[key] as Record<string, unknown> : {};
      // Start from the EFFECTIVE group: an override that sets one sub-key must
      // not silently reset its siblings.
      const merged = {} as Record<string, unknown>;
      for (const gk in current) { if (isSafeConfigKey(gk)) merged[gk] = current[gk]; }
      let touched = false;
      for (const gk in value) {
        const gv = value[gk];
        const gKey = key + '.' + gk;
        const gDefault = gDef[gk];
        if (typeof gDefault === 'boolean') {
          if (typeof gv === 'boolean') { merged[gk] = gv; touched = true; } else dropped.push(gKey);
        } else if (typeof gDefault === 'number') {
          if (typeof gv !== 'number' || !Number.isFinite(gv)) { dropped.push(gKey); continue; }
          const gb = bounds[gKey];
          // IP-05: same truncation rule as the top-level branch above.
          const gClamped = gb ? Math.min(Math.max(gv, gb[0]), gb[1]) : gv;
          merged[gk] = CONFIG_INTEGER_KEYS[gKey] ? Math.trunc(gClamped) : gClamped;
          touched = true;
        } else if (typeof gDefault === 'string') {
          const gAllowed = enums[gKey];
          if (typeof gv === 'string' && (!gAllowed || gAllowed.indexOf(gv) !== -1)) { merged[gk] = gv; touched = true; } else dropped.push(gKey);
        } else {
          // No schema declaration for this sub-key: refuse it instead of handing
          // the hooks a value the schema never validates.
          dropped.push(gKey);
        }
      }
      if (touched) { out[key] = merged; applied.push(key); }
    }
    return { config: out, applied, dropped };
  };

  // BUG-09: per-origin overrides (persona pin + noiseOverrides) used to be
  // merged into a CLONE in content/bootstrap.js. publishConfig() and the
  // storage.onChanged reload then overwrote the live ssConfig with the stored
  // base, so installed hooks kept reading the stale clone while local config
  // drifted. These two helpers let a frame register its origin overrides once;
  // every ssLoadConfig() reload re-applies them to the freshly merged base
  // before publishing in place. `ssApplySiteOverrides` is the pure half, also
  // used by tests and a caller that wants the merged report.
  const SITE_PERSONA_MODES = ((schema.stringEnums && schema.stringEnums.persona) ||
    ['auto', 'windows', 'mac', 'linux']) as string[];
  const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  /** @type {{ persona: string | null, noiseOverrides: Record<string, unknown> | null } | null} */
  let originOverrideRegistration: { persona: string | null; noiseOverrides: Record<string, unknown> | null } | null = null;
  // B16: keep the pre-override snapshot so clearing an origin's overrides can
  // republish it immediately rather than leaving stale values in the live object.
  let originOverrideBase: Record<string, unknown> | null = null;
  const cloneSafeRecord = (value: Record<string, unknown>): Record<string, unknown> => {
    const out = {} as Record<string, unknown>;
    for (const k in value) {
      if (!isSafeConfigKey(k)) continue;
      const v = value[k];
      out[k] = isPlainRecord(v) ? cloneSafeRecord(v) : v;
    }
    return out;
  };
  globalThis.ssApplySiteOverrides = function (base: Record<string, unknown>, entry: unknown): {
    config: Record<string, unknown>;
    applied: string[];
    dropped: string[];
    persona: string | null;
  } {
    /** @type {Record<string, unknown>} */
    let working = {} as Record<string, unknown>;
    if (isPlainRecord(base)) {
      for (const k in base) { if (isSafeConfigKey(k)) working[k] = base[k]; }
    }
    let applied: string[] = [];
    let dropped: string[] = [];
    let persona: string | null = null;
    if (isPlainRecord(entry)) {
      if (typeof entry.persona === 'string' && SITE_PERSONA_MODES.indexOf(entry.persona) !== -1) {
        persona = entry.persona;
      }
      if (isPlainRecord(entry.noiseOverrides)) {
        const merged = globalThis.ssMergeOriginOverrides(working, entry.noiseOverrides);
        working = merged.config;
        applied = merged.applied;
        dropped = merged.dropped;
      }
    }
    if (persona !== null) working.persona = persona;
    return { config: working, applied: applied, dropped: dropped, persona: persona };
  };
  const applyRegisteredSiteOverrides = (base: Record<string, unknown>): Record<string, unknown> => {
    if (!originOverrideRegistration) return base;
    return globalThis.ssApplySiteOverrides(base, originOverrideRegistration).config;
  };

  globalThis.ssConfig = config;

  // The numeric bounds table is published so a reader can inspect the same
  // clamp ssMergeOriginOverrides applies below, instead of re-deriving the
  // limits. scripts/tests/config.ts reads it as the oracle for that clamp.
  globalThis.ssConfigNumericBounds = CONFIG_NUMERIC_BOUNDS;

  // GAP-36: a failed `ssConfig` read used to resolve to the defaults with a log
  // gated on `config.debug` - the MODULE-LEVEL defaults object, which
  // ssLoadConfig never writes (it publishes the merged result to
  // globalThis.ssConfig), so the condition was permanently false and the one
  // diagnostic in this path could not print. A document whose read failed then
  // ran every hook against the schema defaults (canvas noise 2 instead of the
  // user's 10, a surface the user switched off back on) while Options kept
  // showing the saved values, and nothing anywhere recorded that this document
  // ignored them.
  //
  // Two decisions here are deliberate:
  //
  //   * R3-10: the report field is `configReadFailed`, a boolean the worker's
  //     PAGE_DIAGNOSTIC_FIELDS whitelists for BOTH profiles. GAP-36 sent this as
  //     a prose sentinel inside `invalidConfigKeys`; that field's tab profile
  //     keeps only camelCase config keys, so from a normal web frame the sentinel
  //     was dropped, the reducer answered `[]` (not `null`) and the empty array
  //     overwrote a real rejected-key list. The whole failure was invisible
  //     again - the one thing this report exists to prevent. A boolean has no
  //     text to filter.
  //   * The console line is gated on the LIVE flag, read off
  //     globalThis.ssConfig at call time - never the parse-time snapshot that
  //     made the old log unreachable. The worker report above it is
  //     unconditional, so a debug-off page still leaves a trace in Diagnostics.
  let configLoadFailureReported = false;
  /**
   * Make a failed ssConfig read visible once per page context.
   * @param {unknown} error - The storage error.
   * @returns {void}
   */
  const reportConfigLoadFailure = (error: unknown): void => {
    // GAP-78: `error` is `unknown`, so reading `.message` off it is not a legal
    // property read; casting to the one shape every rejection in this file
    // carries keeps the typecheck honest without changing the runtime message.
    const errObj = /** @type {{ message?: string }} */ (error as { message?: string });
    const message = (error && errObj.message) ? errObj.message : String(error);
    // Once per page context: a broken store fails on every load and on every
    // config change (the onChanged listener reloads), and a report per call
    // would bury the pane's other fields.
    if (configLoadFailureReported) return;
    configLoadFailureReported = true;
    const live = globalThis.ssConfig;
    if (live && typeof live === 'object' && live.debug === true) {
      console.warn('[shapeshift][config] Failed to load stored config, running on defaults:', message);
    }
    reportDiagnostic({
      // R3-10: the boolean field, not a prose sentinel in `invalidConfigKeys` -
      // see the comment above `reportConfigLoadFailure`.
      configReadFailed: true,
      // ss-lint-allow: wall-clock (a diagnostic timestamp, never a seed input)
      invalidConfigAt: new Date().toISOString()
    });
  };

  // GAP-77: publishing a config used to REPLACE globalThis.ssConfig with a new
  // object. Hooks capture the config reference at install time
  // (content/hooks_canvas.js:26 keeps `env.config`), so after a Settings save
  // `ssConfig.canvasNoiseStrength` read 9 while the installed hook kept reading
  // 2 from the object nobody had touched again - switching a surface off did
  // nothing to an open tab, and the toast still said "Settings saved". The live
  // object is now mutated IN PLACE: keys that disappeared are deleted, the rest
  // are assigned, and the identity every installed hook holds survives. The
  // function returns the live object, so a caller (content/bootstrap.js) can
  // assert `env.config === globalThis.ssConfig`.
  /**
   * Merge `next` into the live ssConfig object without replacing it.
   * @param {Record<string, unknown>} next - The freshly merged config.
   * @returns {Record<string, unknown>} The live config object.
   */
  const publishConfig = (next: Record<string, unknown>): Record<string, unknown> => {
    const live = globalThis.ssConfig;
    if (!live || typeof live !== 'object' || Array.isArray(live)) {
      globalThis.ssConfig = next;
      return next;
    }
    for (const k in live) {
      if (isSafeConfigKey(k) && !Object.prototype.hasOwnProperty.call(next, k)) delete live[k];
    }
    for (const k in next) {
      if (isSafeConfigKey(k)) live[k] = next[k];
    }
    return live;
  };

  globalThis.ssSetOriginOverrides = function (entry: unknown): {
    config: Record<string, unknown>;
    applied: string[];
    dropped: string[];
    persona: string | null;
  } {
    let next: { persona: string | null; noiseOverrides: Record<string, unknown> | null } | null = null;
    if (isPlainRecord(entry)) {
      const persona = typeof entry.persona === 'string' && SITE_PERSONA_MODES.indexOf(entry.persona) !== -1
        ? entry.persona : null;
      const noiseOverrides = isPlainRecord(entry.noiseOverrides)
        ? cloneSafeRecord(entry.noiseOverrides) : null;
      if (persona !== null || noiseOverrides !== null) {
        next = { persona: persona, noiseOverrides: noiseOverrides };
      }
    }
    const live = globalThis.ssConfig;
    if (!isPlainRecord(live)) {
      originOverrideRegistration = next;
      return { config: live, applied: [], dropped: [], persona: next ? next.persona : null };
    }
    if (!next) {
      originOverrideRegistration = null;
      if (originOverrideBase) {
        const restored = publishConfig(originOverrideBase);
        originOverrideBase = null;
        return { config: restored, applied: [], dropped: [], persona: null };
      }
      return { config: live, applied: [], dropped: [], persona: null };
    }
    if (!originOverrideRegistration) originOverrideBase = Object.assign({}, live);
    originOverrideRegistration = next;
    const report = globalThis.ssApplySiteOverrides(live, next);
    return {
      config: publishConfig(report.config),
      applied: report.applied,
      dropped: report.dropped,
      persona: report.persona
    };
  };

  // IMP-50: a cheap deterministic revision for a stored config object.
  //
  // ssLoadConfig() runs on every navigation in every frame and again on every
  // ssConfig change, and both halves of the work - the migration / preset /
  // flat-key fold in ssNormalizeConfig() and the schema walk in
  // ssValidateConfig() - are pure functions of the stored value. So the pair is
  // memoised against this key: an unchanged store is normalised and validated
  // once, not once per load.
  //
  // The key is one allocation-free pass over the top level and its groups. It
  // uses no clock and no RNG, so two equal stores always produce the same key
  // and a store that differs in any value produces a different one. A value
  // that cannot be walked (a throwing Proxy, a cycle) answers null, which only
  // means "do not memoise this load".
  const MAX_REVISION_DEPTH = 8;
  /**
   * Build the canonical revision string of a stored config value.
   *
   * BUG-12: the old key concatenated keys and values with `=`, `:`, `;` and
   * `}`, so a malformed value could imitate a key/value boundary and make two
   * different stores produce the same revision - the memo then returned the
   * previous validated result for a changed config. Values are now type-tagged
   * and length-prefixed, object keys are sorted, arrays keep their order, and
   * an unsupported value (function, symbol, cycle, too deep) returns null so
   * the caller does not memoise at all rather than risk a collision.
   * @param {*} value - Stored value.
   * @param {number} depth - Current recursion depth.
   * @param {Set<object>} seen - Objects on the current recursion path.
   * @returns {string|null} The revision, or null when it cannot be canonical.
   */
  const revisionOf = (value: unknown, depth: number, seen: Set<object>): string | null => {
    if (value === null) return 'null';
    const type = typeof value;
    if (type === 'undefined') return 'u';
    if (type === 'boolean') return value === true ? 'b1' : 'b0';
    if (type === 'number') {
      const n = value as number;
      if (Number.isNaN(n)) return 'nNaN';
      if (n === Infinity) return 'nInfinity';
      if (n === -Infinity) return 'n-Infinity';
      if (Object.is(n, -0)) return 'n-0';
      return 'n' + String(n);
    }
    if (type === 'string') {
      const s = value as string;
      return 's' + s.length + ':' + s;
    }
    if (type === 'bigint') return 'i' + String(value);
    if (type !== 'object') return null;
    if (depth >= MAX_REVISION_DEPTH) return null;
    const obj = value as object;
    if (seen.has(obj)) return null;
    seen.add(obj);
    try {
      if (Array.isArray(value)) {
        let out = 'a' + value.length + '[';
        for (let i = 0; i < value.length; i++) {
          const part = revisionOf(value[i], depth + 1, seen);
          if (part === null) return null;
          out += part.length + ':' + part;
        }
        return out + ']';
      }
      const tag = Object.prototype.toString.call(value);
      const keys = Object.keys(value as Record<string, unknown>).sort();
      let out = 'o' + tag.length + ':' + tag + keys.length + '{';
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const part = revisionOf((value as Record<string, unknown>)[key], depth + 1, seen);
        if (part === null) return null;
        out += key.length + ':' + key + part.length + ':' + part;
      }
      return out + '}';
    } finally {
      seen.delete(obj);
    }
  };
  /**
   * The revision of a stored config, or null when it cannot be computed.
   * @param {*} value - Stored config.
   * @returns {string|null} Revision, or null.
   */
  const configRevision = (value: unknown): string | null => {
    try {
      return revisionOf(value, 0, new Set());
    } catch (_) {
      return null;
    }
  };

  // IMP-50: the memo itself. `validated` is the expensive half; `normalized` is
  // kept beside it because that is the object the row names. Neither is ever
  // handed to the live config by reference: the merge below rebuilds `merged`
  // from the pristine defaults and clones every group into a fresh object.
  /** @typedef {{revision: string|null, normalized: Record<string, unknown>,
   *   validated: {valid: Record<string, unknown>,
   *   dropped: string[]}}} ConfigMemo */
  /** @type {ConfigMemo|null} */
  let configMemo = null;

  /**
   * Load stored config from chrome.storage.local, merge with defaults.
   * @returns {Promise<Record<string, unknown>>} Resolved merged config.
   */
  globalThis.ssLoadConfig = async function (): Promise<Record<string, unknown>> {
    // GAP-93: this used to be a SHALLOW copy, so `defaultConfig.navigator` (and
    // every other group) was the module's own default object. A caller that
    // mutated `ssConfig.navigator.fuzzDeviceMemory` in place therefore edited
    // the defaults themselves, and the next ssLoadConfig() handed the mutation
    // back as if the user had chosen it. Deep-copy on every read so the schema
    // defaults stay pristine - from `pristineDefaults`, not from `config`, which
    // publishConfig() overwrites with the last user config (round 6, IMP-03).
    const defaultConfig = /** @type {Record<string, unknown>} */ ({});
    for (const k in pristineDefaults) defaultConfig[k] = cloneGroup(pristineDefaults[k]);
    try {
      const hasStorage = typeof chrome !== "undefined" && !!chrome.storage && !!chrome.storage.local;
      if (!hasStorage) return publishConfig(applyRegisteredSiteOverrides(defaultConfig));
      const result = await new Promise<{ ssConfig?: Record<string, unknown> }>((resolve, reject) => {
        chrome.storage.local.get(['ssConfig'], (r) => {
          if (chrome.runtime && chrome.runtime.lastError) reject(chrome.runtime.lastError);
          else resolve(r);
        });
      });
      // IMP-50: reuse the previous normalise+validate pair while the stored
      // value is unchanged. `result.ssConfig` is a fresh object on every read,
      // so the memo is keyed on the deterministic revision of its contents, not
      // on identity.
      const storedValue = result.ssConfig || {};
      const revision = configRevision(storedValue);
      if (!configMemo || revision === null ||
          configMemo.revision !== revision) {
        const normalized = globalThis.ssNormalizeConfig(storedValue);
        configMemo = {
          revision: revision,
          normalized: normalized,
          validated: globalThis.ssValidateConfig(normalized)
        };
      }
      const validated = configMemo.validated;
      const merged = /** @type {Record<string, unknown>} */ ({});
      for (const k in defaultConfig) merged[k] = cloneGroup(defaultConfig[k]);
      for (const key in validated.valid) {
        const v = validated.valid[key];
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const base = (defaultConfig[key] && typeof defaultConfig[key] === 'object') ? defaultConfig[key] : {};
          const g = {};
          for (const gk in base) g[gk] = base[gk];
          for (const gk in v) g[gk] = v[gk];
          merged[key] = g;
        } else {
          merged[key] = v;
        }
      }
      // BUG-09: re-apply this frame's per-origin overrides after every reload.
      // The registered entry is applied to the freshly merged stored base, so
      // an onChanged reload keeps the origin's persona/noiseOverrides instead
      // of silently replacing them with the global values.
      const live = publishConfig(applyRegisteredSiteOverrides(merged));
      // Report dropped keys AFTER `merged` exists: reading it here used to hit
      // the temporal dead zone, throw, and hand back bare defaults - so one
      // unknown key reset every stored setting on every page load.
      if (validated.dropped.length > 0 && live.debug) {
        console.log('[shapeshift][config] Dropped invalid keys:', validated.dropped);
      }
      if (live.debug) console.log('[shapeshift][config] Loaded config:', live);
      return live;
    } catch (e) {
      // GAP-36: record it and log once per page context (see
      // reportConfigLoadFailure above), then hand back a usable config - a
      // failed read must not leave the page unprotected.
      reportConfigLoadFailure(e);
      // GAP-77: publish in place here too, so a document that fell back to
      // defaults still runs on the same object every installed hook holds.
      return publishConfig(applyRegisteredSiteOverrides(defaultConfig));
    }
  };

  // CORE-11: the sync mirror is best-effort, but a SILENT failure was not: a
  // user signed into a second browser simply never received the settings and
  // nothing explained why. Log once per page context (the listener fires on every
  // change, so an unconditional log would bury the console).
  let syncMirrorWarned = false;
  const reportSyncFailure = (error: unknown): void => {
    if (syncMirrorWarned) return;
    syncMirrorWarned = true;
    // GAP-78: same `unknown` cast as reportConfigLoadFailure.
    const errObj = /** @type {{ message?: string }} */ (error as { message?: string });
    const message = (error && errObj.message) ? errObj.message : String(error);
    console.warn('[shapeshift][config] Settings sync unavailable, profile mirror skipped:', message);
  };
  // CORE-11: adopting a synced config writes it to local, which re-triggers the
  // onChanged mirror and echoed the object straight back into sync - a write per
  // page load on the quota. The flag suppresses exactly that echo.
  //
  // IMP-60: the flag is cleared inside the onChanged listener, at the moment
  // the adopted value comes back as `newValue` - not on a setTimeout(…, 0) in
  // the write callback. The timer and the event dispatch are two independent
  // tasks, so a change event that landed after the timer saw a cleared flag and
  // mirrored the adopted config back into chrome.storage.sync: the exact write
  // the flag exists to prevent. The adopted object is recognised by its
  // revision, because Chrome hands the listener a structured clone and `===`
  // would never match.
  let suppressSyncMirror = false;
  let adoptedRevision: string | null = null;

  // GAP-15: manifest.json loads this file through content_scripts[0] with
  // `all_frames: true`, so every frame of every tab registered the mirror below
  // and pushed the same object into chrome.storage.sync - one Settings save on a
  // page with 30 iframes cost 30+ writes against Chrome's documented quota, and
  // once a quota was spent the mirror failed and cross-device sync stopped
  // silently for the whole window. Only the extension's own pages own the
  // setting, so only they mirror it. A frame whose protocol is http/https/file/
  // about reports false and never writes; the worker realm has no Location at
  // all, and is privileged by definition.
  const ownsSyncMirror = (): boolean => {
    try {
      if (typeof location === 'undefined' || !location) return true;
      return location.protocol === 'chrome-extension:';
    } catch (_) {
      return false;
    }
  };

  // P2: changing a setting in Options used to leave every already-open tab on
  // the stale config until a manual reload, because only the salt had a
  // storage.onChanged listener. Rebuild the live config whenever ssConfig
  // changes so the next read on an open page sees the new values.
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.ssConfig) return;
      // IMP-60: consume the adoption suppression here, once, on the event that
      // carries the adopted value. Any other change clears it too: a flag that
      // outlived its echo would silently stop mirroring every later edit.
      const adoptedEcho = suppressSyncMirror && adoptedRevision !== null &&
        configRevision(changes.ssConfig.newValue) === adoptedRevision;
      suppressSyncMirror = false;
      adoptedRevision = null;
      // P2 7.1 (seed epoch): the epoch is the single observer of "the
      // derivation inputs moved". It was defined in core/hash.js but never
      // bumped anywhere, so a hook that recorded the epoch it derived under
      // would have waited forever. A config edit changes which surfaces are on
      // and with what magnitude, so it must advance the epoch before the new
      // config is published.
      if (typeof globalThis.ssBumpSeedEpoch === 'function') globalThis.ssBumpSeedEpoch();
      // Every frame still reloads its live config (that is the P2 fix), but only
      // the mirror below is gated - see ownsSyncMirror.
      globalThis.ssLoadConfig().catch(() => {});
      // Feature 5.2: mirror the new config into chrome.storage.sync so another
      // signed-in browser picks the same settings up. Only the config travels;
      // ss_salt never leaves chrome.storage.local, so syncing a profile cannot
      // clone this machine's identity. Best-effort: sync may be unavailable or
      // disabled, and that must never break the local load path.
      //
      // GAP-24: and only when the user asked for it. `syncConfig` defaults to
      // false, so the mirror is off until it is switched on - which is what
      // the policy doc claimed while the mirror ran unconditionally.
      //
      // BUG-10: turning the switch off used to leave the old replica in
      // storage.sync with `syncConfig: true`. A fresh device then adopted that
      // replica and resumed mirroring settings the user had explicitly stopped
      // sharing. An explicit true -> false transition now removes the replica
      // at the same moment it stops future writes - this extension owns the
      // key it wrote, so leaving it was never the safe direction.
      try {
        const wantsMirror = !adoptedEcho && ownsSyncMirror() &&
          syncConfigWanted(changes.ssConfig.newValue) && !!chrome.storage.sync;
        const turningSyncOff = !adoptedEcho && ownsSyncMirror() &&
          syncConfigWanted(changes.ssConfig.oldValue) &&
          !syncConfigWanted(changes.ssConfig.newValue) &&
          !!chrome.storage.sync && typeof chrome.storage.sync.remove === 'function';
        if (turningSyncOff) {
          chrome.storage.sync.remove('ssConfig', function () {
            const error = chrome.runtime && chrome.runtime.lastError;
            if (error) reportSyncFailure(error);
          });
        }
        if (wantsMirror) {
          chrome.storage.sync.set({ ssConfig: changes.ssConfig.newValue }, function () {
            const error = chrome.runtime && chrome.runtime.lastError;
            if (error) reportSyncFailure(error);
          });
        }
      } catch (e) { reportSyncFailure(e); }
    });
  }

  // Feature 5.2: a fresh machine that signs into the same profile has no local
  // ssConfig yet but may have one in sync. Adopt it once, and only when local
  // is absent, so an offline edit on this machine is never overwritten.
  //
  // IMP-50: the local area is read FIRST and the synced store is not touched at
  // all when this device already has a config - which is every page load after
  // the first one. The probe used to open with a chrome.storage.sync read, so
  // every options page and every popup paid for a synced read it could never
  // use, against the sync quota.
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local &&
      chrome.storage.sync && ownsSyncMirror()) {
    try {
      chrome.storage.local.get(['ssConfig', 'ssConfigResetAt'], function (local) {
        // IMPROVEMENTS-C3: a failed read hands back an empty object, which is
        // indistinguishable from "a fresh machine" - so one transient error
        // wrote the synced replica over this device's real settings (pauses,
        // per-site overrides and all). Every other read in this file checks
        // lastError; this one has to as well, before the emptiness is believed.
        const readError = chrome.runtime && chrome.runtime.lastError;
        if (readError) {
          reportSyncFailure(readError);
          return;
        }
        if (local && local.ssConfig) return;
        // BUG-01: "Reset all" clears both areas and then writes the defaults
        // back to local. If that final write fails, local stays empty - which
        // is the exact state this adopt path treats as "a fresh machine, take
        // the synced copy". A deliberate reset must not be resurrected by a
        // sync replica, so the marker the reset leaves behind vetoes adoption.
        // No clock is involved: the marker only says "this device was reset on
        // purpose", and the local write path is the thing that clears it.
        if (local && local.ssConfigResetAt) return;
        chrome.storage.sync.get(['ssConfig'], function (synced) {
          if (!synced || !synced.ssConfig) return;
          // GAP-24: this machine has no local config to ask, so the replica's
          // own flag is the only witness to whether the user ever opted in.
          // With the default (false) nothing is adopted anywhere, and a store
          // that holds a stale replica can no longer hand a new browser
          // settings the user never agreed to share.
          if (!syncConfigWanted(synced.ssConfig)) return;
          // BUG-10 (TOCTOU): the "local is absent" decision was made before
          // this async sync read. A user save (or a deliberate reset) that
          // landed in that window was overwritten by the late replica. Re-read
          // local now and abort if this device has a config or a reset marker.
          chrome.storage.local.get(['ssConfig', 'ssConfigResetAt'], function (confirm) {
            const confirmError = chrome.runtime && chrome.runtime.lastError;
            if (confirmError) {
              reportSyncFailure(confirmError);
              return;
            }
            if (confirm && (confirm.ssConfig || confirm.ssConfigResetAt)) return;
          // P1: the adopted object used to be written verbatim. A config that
          // came from an older build (or a hand-edited sync store) then kept its
          // old schema version and flat legacy keys, so the very next
          // ssLoadConfig() call had to repair it - and any hook that read the
          // raw store in between saw un-normalized values. Run it through the
          // same normalize+migrate path the local read uses, and stamp the
          // current schema version before it is persisted.
          // GAP-78: `synced.ssConfig` is `unknown` off the storage read; the
          // guard above proved it is truthy, and ssNormalizeConfig re-checks it
          // is an object, so the cast only teaches the typechecker what the
          // runtime already enforces.
          const adopted = globalThis.ssNormalizeConfig(
            /** @type {Record<string, unknown>} */ (synced.ssConfig as Record<string, unknown>));
          adopted.ssConfigVersion = CONFIG_VERSION;
          // CORE-11: mark this write as an adoption so the onChanged listener
          // does not mirror it straight back. IMP-60: the flag is cleared by
          // that listener when the adopted value arrives, never on a timer.
          adoptedRevision = configRevision(adopted);
          suppressSyncMirror = true;
          chrome.storage.local.set({ ssConfig: adopted }, function () {
            const error = chrome.runtime && chrome.runtime.lastError;
            // CORE-04: this used to be an empty catch. A failed adoption is the
            // one case where the user's settings vanish without a trace.
            if (error) {
              const errObj = /** @type {{ message?: string }} */ (error);
              console.warn('[shapeshift][config] Could not adopt the synced settings:', errObj.message || error);
              // IMP-60: nothing was written, so no echo can arrive. Clear the
              // flag now or the next real edit would not be mirrored at all.
              suppressSyncMirror = false;
              adoptedRevision = null;
            }
          });
          });
        });
      });
    } catch (_) { /* sync unavailable */ }
  }
})();
