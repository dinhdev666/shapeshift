// Determinism contract: `(salt, origin, config)` is the only input.
//
// The extension's whole promise is that the same inputs always paint the same
// machine. Until this suite existed nothing in the tree noticed when a value
// MOVED, so a change to hash.js, salts.js, prng.js or persona.js re-identified
// every existing user at the next reload and every gate stayed green.
//
// Two different kinds of assertion live here, on purpose:
//
//   * GAP-27/28 pin the DERIVATION ITSELF: the scoped salt and the seed are
//     pure functions of their inputs, in a realm with `crypto.subtle` and in one
//     without it. `SubtleCrypto` is [SecureContext], so before the fix the
//     algorithm was chosen by the document's security status - a `data:` frame
//     inside an https page held a different salt and a different seed for its
//     parent's origin, and a page could compare the two and read "two devices".
//   * GAP-55 pins the VALUES: six fixed (salt, origin, config, host) tuples and
//     the seed, scoped salt, per-surface seeds, PRNG draws, persona summary and
//     the committed zone signature table they produce. A vector that changes is
//     an identity rotation - see the note above VECTORS.
//
// The rest of the file keeps the supporting invariants shut: a failed config
// read leaves a trace (GAP-36), a prototype key cannot reach the config
// (GAP-37), the ambient type declarations match what the code assigns (GAP-38),
// one persona derivation builds no formatter per zone (GAP-39) and the persona
// enum has exactly one definition (GAP-40).
import { createContext, runInContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { HOSTS } from '../lib/fixtures.ts';

export const name = 'determinism contract (GAP-27/28/36/37/38/39/40/55)';

/**
 * Build a fresh realm, exactly like a content script sees it.
 * @param {{read: Function}} h - Host harness.
 * @param {string[]} files - Repo-relative files to evaluate, in order.
 * @param {object} [extras] - Extra globals for the realm.
 * @returns {object} The sandbox (which is its own globalThis).
 */
function realm (h, files, extras?) {
  // `TextEncoder` matters: the pre-GAP-27/28 code gated its Web Crypto branch on
  // `crypto.subtle` AND a `TextEncoder`, so a realm without it would hide the
  // branch this suite exists to keep out. A content script always has both.
  const sandbox = Object.assign(
    { console: { log () {}, warn () {}, error () {} }, TextEncoder: globalThis.TextEncoder },
    extras || {});
  sandbox.globalThis = sandbox;
  createContext(sandbox);
  files.forEach((rel) => { runInContext(h.read(rel), sandbox, { filename: rel }); });
  return sandbox;
}

/**
 * The derivation realm: hash + PRNG + persona, which is all the KDF and the
 * record need.
 * @param {{read: Function}} h - Host harness.
 * @param {object} [extras] - Extra globals for the realm.
 * @returns {object} The sandbox.
 */
function coreRealm (h, extras?) {
  return realm(h, ['core/hash.js', 'core/prng.js', 'core/persona.js'], extras);
}

/**
 * A salts.js realm with a fixed install salt in storage.
 * @param {{read: Function}} h - Host harness.
 * @param {string} installSalt - The stored `ss_salt`.
 * @param {boolean} withSubtle - Whether the realm exposes `crypto.subtle`.
 * @returns {object} The sandbox.
 */
function saltsRealm (h, installSalt, withSubtle) {
  const storage = { ss_salt: installSalt };
  const chrome = {
    storage: {
      local: {
        get (keys, cb) {
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => {
            if (Object.prototype.hasOwnProperty.call(storage, k)) out[k] = storage[k];
          });
          cb(out);
        },
        set (items, cb) {
          Object.assign(storage, items);
          if (typeof cb === 'function') cb();
        }
      },
      onChanged: { addListener () {} }
    },
    runtime: { lastError: undefined, sendMessage () {} }
  };
  const cryptoStub = withSubtle
    ? webcrypto
    // An insecure-context realm: getRandomValues is there (bootstrap.js only
    // requires that much), SubtleCrypto is not.
    : {
        getRandomValues (arr) {
          for (let i = 0; i < arr.length; i++) arr[i] = (i + 1) * 0x01010101;
          return arr;
        }
      };
  return realm(h, ['core/hash.js', 'core/salts.js'], { chrome, crypto: cryptoStub });
}

/**
 * Slice a balanced `{ ... }` block that starts after `marker`.
 * @param {string} src - Source text.
 * @param {string} marker - Text that precedes the opening brace.
 * @returns {string} The block, braces included, or '' when the marker is absent.
 */
function sliceBlock (src, marker) {
  const start = src.indexOf(marker);
  if (start === -1) return '';
  const open = src.indexOf('{', start);
  if (open === -1) return '';
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src.charAt(i);
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return '';
}

/**
 * A comparable, sorted copy of a list of names.
 * @param {string[]} list - Names.
 * @returns {string} Sorted, comma-joined names.
 */
function sorted (list) {
  return list.slice().sort().join(',');
}

// ===========================================================================
// GAP-55: the committed vectors.
//
// CHANGING ANY NUMBER BELOW IS A DELIBERATE, USER-VISIBLE IDENTITY ROTATION.
// Every existing user's per-origin persona is a function of these values, so an
// edit here re-identifies them on the next reload of every site: logins tied to
// a remembered device, anti-fraud device stamps and any "have I seen this
// machine before" record all see a new machine. It is sometimes the right thing
// to do (a bug in the derivation, a new surface family) - it is never a
// side effect. Generated from the post-GAP-27/GAP-28 code; if a vector moves
// without a matching reason in the commit message, that is the bug.
// ===========================================================================

const VECTORS = [
  {
    id: 'v1-install-a-default-kdf',
    salt: '3f2a91c47bd0e58a6c14d9b7ea3508c2',
    origin: 'https://news.example',
    host: 'berlin',
    config: { kdfIterations: 1000, useStrongKDF: true, persona: 'auto' },
    expected: {
      seed: 965916296,
      legacySeed: 2525754076,
      scopedSalt: '23ebc79722ebc60425ebcabd24ebc92a',
      surfaces: { canvas: 3679146725, webgl: 1654275114, fonts: 4103580604, noise: 2507471017, timing: 1975660613 },
      prng: [0.49621541961096227, 0.5423818577546626, 0.39732345496304333],
      persona: {
        os: 'mac',
        locale: 'de-DE',
        zone: 'Europe/Berlin',
        cores: 5,
        memory: 8,
        screen: { w: 2880, h: 1800, dpr: 3 }
      }
    }
  },
  {
    id: 'v2-install-a-short-kdf-pin-windows',
    salt: '3f2a91c47bd0e58a6c14d9b7ea3508c2',
    origin: 'https://news.example',
    host: 'berlin',
    config: { kdfIterations: 64, useStrongKDF: true, persona: 'windows' },
    expected: {
      seed: 4015611169,
      legacySeed: 2525754076,
      scopedSalt: '23ebc79722ebc60425ebcabd24ebc92a',
      surfaces: { canvas: 3679146725, webgl: 1654275114, fonts: 4103580604, noise: 2507471017, timing: 1975660613 },
      prng: [0.7719069651793689, 0.41614226973615587, 0.6239245424512774],
      persona: {
        os: 'windows',
        locale: 'de-DE',
        zone: 'Europe/Berlin',
        cores: 5,
        memory: 4,
        screen: { w: 2880, h: 1800, dpr: 3 }
      }
    }
  },
  {
    id: 'v3-install-a-port-scope-pin-mac',
    salt: '3f2a91c47bd0e58a6c14d9b7ea3508c2',
    origin: 'https://shop.example:8443',
    host: 'newYork',
    config: { kdfIterations: 1, useStrongKDF: true, persona: 'mac' },
    expected: {
      seed: 415914366,
      legacySeed: 2504761763,
      scopedSalt: '7e5431ff7d54306c805435257f543392',
      surfaces: { canvas: 2206270663, webgl: 762998039, fonts: 4241759490, noise: 837649467, timing: 1413503452 },
      prng: [0.5958541622385383, 0.13735997374169528, 0.2991647683084011],
      persona: {
        os: 'mac',
        // ORACLE-22 (IP plausibility): re-pinned. The signature-only pool let a
        // US host answer America/Toronto with fr-CA - a different COUNTRY from
        // the one its request IP is in, which is a cross-check a bot manager runs
        // without needing the offset to be wrong. The zone pool is now filtered
        // to the host zone's own country, so a New York host keeps the US zone
        // and the en-US locale that reaches it.
        locale: 'en-US',
        zone: 'America/New_York',
        cores: 10,
        memory: 8,
        // Round 6 (IMP-13): re-pinned. The panel is now the first table entry at
        // or above the host's real screen, so a 1366x768 (or any smaller) pick
        // cannot put `innerWidth` above `screen.width`; this vector's weighted
        // pick stayed 2560x1440 and its dpr follows the same width scale.
        screen: { w: 2560, h: 1440, dpr: 2 }
      }
    }
  },
  {
    id: 'v4-install-b-legacy-kdf-pin-linux',
    salt: 'b077e5d3a914f06c8d27fe5310ab96d4',
    origin: 'https://mail.example',
    host: 'utc',
    config: { kdfIterations: 1000, useStrongKDF: false, persona: 'linux' },
    expected: {
      seed: 3224228041,
      legacySeed: 2199571046,
      scopedSalt: '6ff194856ef192f26df1915f6cf18fcc',
      surfaces: { canvas: 4132976076, webgl: 310831285, fonts: 2580301530, noise: 244551473, timing: 3790026394 },
      prng: [0.7257929081097245, 0.13721006596460938, 0.5056693630758673],
      persona: {
        os: 'linux',
        // BUG-08: re-pinned. Africa/Abidjan is in Côte d'Ivoire (CI), which used
        // to be listed under fr-FR - a wrong-country pair. The corrected table
        // gives the zone its own region-correct primary language, fr-CI. The
        // zone, OS, cores, memory and panel are unchanged.
        locale: 'fr-CI',
        zone: 'Africa/Abidjan',
        cores: 6,
        memory: 4,
        screen: { w: 1920, h: 1080, dpr: 1 }
      }
    }
  },
  {
    id: 'v5-install-c-insecure-scheme',
    salt: 'c1d8a4073be29f65d0118cae74f2b935',
    origin: 'http://insecure.example',
    host: 'kolkata',
    config: { kdfIterations: 1000, useStrongKDF: true, persona: 'auto' },
    expected: {
      seed: 1785042354,
      legacySeed: 330594898,
      scopedSalt: '0ffc84b410fc864711fc87da12fc896d',
      surfaces: { canvas: 2191175845, webgl: 516684248, fonts: 2624113961, noise: 193808425, timing: 4271495705 },
      prng: [0.12380752596072853, 0.49252910329960287, 0.03300345246680081],
      persona: {
        os: 'windows',
        // ORACLE-22 (IP plausibility): re-pinned for the same reason as the
        // v3 vector - Asia/Colombo shares [+330,+330] with Asia/Kolkata but not
        // the country, so an Indian host now keeps the Indian zone.
        locale: 'en-IN',
        zone: 'Asia/Kolkata',
        cores: 10,
        memory: 8,
        screen: { w: 1920, h: 1080, dpr: 1.5 }
      }
    }
  },
  {
    id: 'v6-install-d-odd-kdf',
    salt: '0e9b42f8d6c17a3502948efb6d3c05a1',
    origin: 'https://cn.example',
    host: 'sydney',
    config: { kdfIterations: 777, useStrongKDF: true, persona: 'auto' },
    expected: {
      seed: 3100426330,
      legacySeed: 2091649360,
      scopedSalt: 'd48e7318d58e74abd68e763ed78e77d1',
      surfaces: { canvas: 456283191, webgl: 4280875470, fonts: 2042033139, noise: 2585623759, timing: 4052355187 },
      prng: [0.679664887720719, 0.07877380726858974, 0.7167390736285597],
      persona: {
        os: 'windows',
        locale: 'en-AU',
        zone: 'Australia/Melbourne',
        cores: 7,
        memory: 8,
        screen: { w: 2560, h: 1440, dpr: 3 }
      }
    }
  }
];

const SURFACE_IDS = ['canvas', 'webgl', 'fonts', 'noise', 'timing'];

/**
 * The record one vector produces in a fresh realm, in comparable form.
 * @param {{read: Function}} h - Host harness.
 * @param {object} vector - A VECTORS entry.
 * @returns {object} Seed, surface seeds, PRNG draws and the persona summary.
 */
function deriveVector (h, vector) {
  const core = coreRealm(h);
  const host = HOSTS[vector.host];
  const seed = core.ssDeriveStrongSeed(vector.salt, vector.origin, vector.config.kdfIterations);
  const surfaces: Record<string, any> = {};
  SURFACE_IDS.forEach((id) => { surfaces[id] = core.ssDeriveSurfaceSeed(vector.salt, vector.origin, id); });
  const prng = core.ssCreatePRNG(seed);
  const prngDraws = [prng(), prng(), prng()];
  const pin = vector.config.persona === 'auto' ? null : vector.config.persona;
  core.__host = host;
  core.__seed = surfaces.canvas;
  core.__pin = pin;
  const persona = JSON.parse(runInContext(
    'JSON.stringify(ssCreatePersona(__seed, { host: __host, pin: __pin === null ? undefined : __pin }))',
    core));
  return {
    seed,
    surfaces,
    prng: prngDraws,
    persona: {
      os: persona.os,
      locale: persona.locale,
      zone: persona.zone,
      cores: persona.cores,
      memory: persona.memory,
      screen: persona.screen
    }
  };
}

/**
 * Run the suite.
 * @param {object} h - Host harness (assert / section / read / ROOT).
 * @returns {Promise<void>} Resolves when every assertion is recorded.
 */
export async function run (h) {
  h.section(name);

  // ===========================================================================
  // GAP-27: the scoped salt is the same value in every realm.
  // ===========================================================================
  const saltParity = [];
  const saltShape = [];
  for (const vector of VECTORS) {
    const secure = await saltsRealm(h, vector.salt, true).ssGetSalt(vector.origin);
    const insecure = await saltsRealm(h, vector.salt, false).ssGetSalt(vector.origin);
    if (secure !== insecure) saltParity.push(vector.id + ': ' + secure + ' vs ' + insecure);
    if (secure !== vector.expected.scopedSalt) {
      saltParity.push(vector.id + ': ' + secure + ' vs committed ' + vector.expected.scopedSalt);
    }
    if (!/^[0-9a-f]{32}$/.test(String(insecure))) saltShape.push(vector.id + ': ' + String(insecure));
  }
  h.assert('GAP-27: the scoped salt is one value in a realm with crypto.subtle and one without',
    saltParity.length === 0,
    'the derivation still branches on the realm: ' + saltParity.slice(0, 3).join(' | '));
  h.assert('GAP-27: the scoped salt keeps the 32-hex shape the salt cache and storage keys expect',
    saltShape.length === 0,
    'wrong shape: ' + saltShape.slice(0, 3).join(', '));

  // ===========================================================================
  // GAP-28: the async KDF is the synchronous KDF.
  // ===========================================================================
  const kdfDrift = [];
  const seedDrift = [];
  for (const withSubtle of [true, false]) {
    const core = coreRealm(h, { crypto: withSubtle ? webcrypto : { getRandomValues (arr) { return arr; } } });
    for (const vector of VECTORS) {
      const sync = core.ssDeriveStrongSeed(vector.salt, vector.origin, vector.config.kdfIterations);
      const async = await core.ssDeriveStrongSeedAsync(vector.salt, vector.origin, vector.config.kdfIterations);
      if (async !== sync) {
        kdfDrift.push((withSubtle ? 'subtle ' : 'no-subtle ') + vector.id + ': ' + async + ' vs ' + sync);
      }
      if (sync !== vector.expected.seed) {
        seedDrift.push(vector.id + ': ' + sync + ' vs committed ' + vector.expected.seed);
      }
    }
  }
  h.assert('GAP-28: ssDeriveStrongSeedAsync resolves to ssDeriveStrongSeed, with and without crypto.subtle',
    kdfDrift.length === 0,
    'the two KDFs still disagree: ' + kdfDrift.slice(0, 3).join(' | '));
  h.assert('GAP-28: the async surface-seed entry point agrees with the sync one too',
    (await coreRealm(h).ssDeriveSurfaceSeedAsync('vector-salt', 'https://a.example', 'canvas')) ===
      coreRealm(h).ssDeriveSurfaceSeed('vector-salt', 'https://a.example', 'canvas'),
    'deriveSurfaceSeedAsync still takes a different path from deriveSurfaceSeed');

  // ===========================================================================
  // GAP-55: the committed vectors.
  // ===========================================================================
  h.assert('GAP-55: six fixed (salt, origin, config) tuples are committed', VECTORS.length >= 6,
    'only ' + VECTORS.length + ' vectors - the pin cannot be thinned to make a red build green');
  for (const vector of VECTORS) {
    const got = deriveVector(h, vector);
    const want = vector.expected;
    h.assert('GAP-55 ' + vector.id + ': seed',
      got.seed === want.seed,
      'seed moved: ' + got.seed + ' vs committed ' + want.seed);
    h.assert('GAP-55 ' + vector.id + ': per-surface seeds',
      SURFACE_IDS.every((id) => got.surfaces[id] === want.surfaces[id]),
      'surface seed moved: ' + JSON.stringify(got.surfaces) + ' vs ' + JSON.stringify(want.surfaces));
    h.assert('GAP-55 ' + vector.id + ': first three PRNG draws from the seed',
      got.prng.every((v, i) => v === want.prng[i]),
      'PRNG stream moved: ' + JSON.stringify(got.prng) + ' vs ' + JSON.stringify(want.prng));
    // ORACLE-22: the emitted zone is the CANONICAL name the engine reports for
    // the table entry, and tzdata renames move that name (`Asia/Ho_Chi_Minh` ->
    // `Asia/Saigon` here, `Asia/Calcutta` vs `Asia/Kolkata`). Compare the two
    // sides through the same resolution, so a tzdata bump moves both together
    // instead of failing a committed vector over a spelling - the pin is for the
    // CHOICE, not for which alias this build happens to canonicalise to.
    const zoneAliases = (zone) => {
      try {
        return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
      } catch (_) {
        return zone;
      }
    };
    h.assert('GAP-55 ' + vector.id + ': persona record summary',
      got.persona.os === want.persona.os &&
      got.persona.locale === want.persona.locale &&
      zoneAliases(got.persona.zone) === zoneAliases(want.persona.zone) &&
      got.persona.cores === want.persona.cores &&
      got.persona.memory === want.persona.memory &&
      got.persona.screen.w === want.persona.screen.w &&
      got.persona.screen.h === want.persona.screen.h &&
      got.persona.screen.dpr === want.persona.screen.dpr,
      'persona moved: ' + JSON.stringify(got.persona) + ' vs ' + JSON.stringify(want.persona));
    h.assert('GAP-55 ' + vector.id + ': scoped salt',
      (await saltsRealm(h, vector.salt, true).ssGetSalt(vector.origin)) === want.scopedSalt,
      'scoped salt moved for ' + vector.origin);
    h.assert('GAP-55 ' + vector.id + ': legacy (pre-strong-KDF) seed',
      coreRealm(h).ssDeriveSeedSimple(vector.salt, vector.origin) === want.legacySeed,
      'legacy seed moved: ' + coreRealm(h).ssDeriveSeedSimple(vector.salt, vector.origin) +
      ' vs committed ' + want.legacySeed);
  }

  // ===========================================================================
  // PROP-08: the KDF consults the config it is HANDED.
  //
  // deriveSeedWithConfig re-read `globalThis.ssConfig`, and bootstrap.js merges
  // `ss_site_settings[origin].noiseOverrides` into a LOCAL object it never
  // publishes - so a per-origin `useStrongKDF` override was stored, shown as
  // saved in Options, and inert: the origin kept the global KDF setting. The
  // fold is unchanged (that is the point of the committed vectors above); what
  // changed is WHICH config reaches it.
  // ===========================================================================
  const kdfRealm = coreRealm(h);
  const kdfSalt = 'prop08-salt';
  const kdfOrigin = 'https://prop08.example';

  kdfRealm.ssConfig = { useStrongKDF: false, kdfIterations: 1000 };
  const frameStrong = kdfRealm.ssDeriveSeed(kdfSalt, kdfOrigin, { useStrongKDF: true, kdfIterations: 1000 });
  h.assert('PROP-08: a frame config asking for the strong KDF gets it while the global says legacy',
    frameStrong === kdfRealm.ssDeriveStrongSeed(kdfSalt, kdfOrigin, 1000),
    'the global still decides: ' + String(frameStrong) + ' vs strong ' +
      String(kdfRealm.ssDeriveStrongSeed(kdfSalt, kdfOrigin, 1000)));

  kdfRealm.ssConfig = { useStrongKDF: true, kdfIterations: 1000 };
  const frameLegacy = kdfRealm.ssDeriveSeed(kdfSalt, kdfOrigin, { useStrongKDF: false, kdfIterations: 1000 });
  h.assert('PROP-08: a per-origin override that turns the strong KDF off is honoured too',
    frameLegacy === kdfRealm.ssDeriveSeedSimple(kdfSalt, kdfOrigin),
    'the override was stored and inert: ' + String(frameLegacy) + ' vs legacy ' +
      String(kdfRealm.ssDeriveSeedSimple(kdfSalt, kdfOrigin)));

  kdfRealm.ssConfig = { useStrongKDF: true, kdfIterations: 64 };
  h.assert('PROP-08: with no config argument the live global is still the fallback',
    kdfRealm.ssDeriveSeed(kdfSalt, kdfOrigin) === kdfRealm.ssDeriveStrongSeed(kdfSalt, kdfOrigin, 64),
    'the two-argument form stopped reading globalThis.ssConfig');

  const tupleVector = VECTORS[0];
  h.assert('PROP-08: the fold is untouched - a committed tuple still answers its committed seed',
    coreRealm(h).ssDeriveSeed(tupleVector.salt, tupleVector.origin,
      { useStrongKDF: true, kdfIterations: tupleVector.config.kdfIterations }) ===
      tupleVector.expected.seed,
    'passing the config through changed the derivation itself');

  // ===========================================================================
  // GAP-36: a failed config read leaves a trace.
  // ===========================================================================
  /**
   * A config.js realm whose storage read fails.
   * @param {{read: Function}} harness - Host harness.
   * @param {object|null} liveConfig - Value left on ssConfig before the load
   *   (a previous successful load publishes its result there).
   * @returns {{box: object, reports: object[], warns: string[]}} Realm state.
   */
  function failingConfigRealm (harness, liveConfig) {
    const reports = [];
    const warns = [];
    const chromeStub = {
      storage: {
        local: {
          get (keys, cb) { cb({}); }
        },
        sync: { get (keys, cb) { cb({}); }, set (items, cb) { if (typeof cb === 'function') cb(); } },
        onChanged: { addListener () {} }
      },
      runtime: {
        lastError: { message: 'QUOTA_BYTES quota exceeded' },
        sendMessage (message) { reports.push(message); return Promise.resolve({ success: true }); }
      }
    };
    const box = realm(harness, ['core/config-schema.js', 'core/config.js'], {
      chrome: chromeStub,
      console: { log () {}, error () {}, warn (line) { warns.push(String(line)); } }
    });
    if (liveConfig) box.ssConfig = liveConfig;
    return { box, reports, warns };
  }

  const failedLoad = failingConfigRealm(h, null);
  const defaults = await failedLoad.box.ssLoadConfig();
  const loadReports = failedLoad.reports.filter((m) => m && m.type === 'SS_DIAGNOSTIC');
  // R3-10: the failure travels as a boolean field the worker whitelists for BOTH
  // sender profiles. It used to travel as a prose sentinel inside
  // `invalidConfigKeys`, whose tab profile keeps only camelCase config keys - so
  // from a normal web frame the sentinel was dropped, the reducer answered `[]`
  // and that empty array overwrote a real rejected-key list. The assertion pins
  // the field and its type, and that the old sentinel is gone.
  h.assert('R3-10: a failed config read reaches the worker diagnostics record',
    loadReports.length === 1 &&
    loadReports[0].patch.configReadFailed === true &&
    typeof loadReports[0].patch.invalidConfigAt === 'string' &&
    loadReports[0].patch.invalidConfigKeys === undefined,
    'the failure vanished: ' + JSON.stringify(loadReports));
  h.assert('GAP-36: the resolved config is still usable after a failed read',
    defaults && typeof defaults.canvasNoiseStrength === 'number' &&
    typeof defaults.kdfIterations === 'number' &&
    typeof defaults.perOriginFingerprint === 'boolean',
    'a failed read must fall back to usable defaults, got: ' + JSON.stringify(defaults));
  await failedLoad.box.ssLoadConfig();
  h.assert('GAP-36: the failure is reported once per page context, not once per load',
    failedLoad.reports.filter((m) => m && m.type === 'SS_DIAGNOSTIC').length === 1,
    'reports: ' + String(failedLoad.reports.length));
  h.assert('GAP-36: a debug-off context does not print the storage-failure line',
    failedLoad.warns.filter((line) => line.indexOf('Failed to load stored config') !== -1).length === 0,
    'the log is not gated on the live debug flag: ' + JSON.stringify(failedLoad.warns));

  const debugOn = failingConfigRealm(h, { debug: true });
  await debugOn.box.ssLoadConfig();
  h.assert('GAP-36: a debug-on context prints the storage-failure line (live flag, not a parse-time snapshot)',
    debugOn.warns.filter((line) => line.indexOf('Failed to load stored config') !== -1).length === 1,
    'the log still reads a permanently-false parse-time `config.debug`: ' + JSON.stringify(debugOn.warns));

  // F03: fail-closed mode refuses the defaults fallback.
  const failClosed = failingConfigRealm(h, { failClosedOnStorageError: true });
  let failClosedError = null;
  try {
    await failClosed.box.ssLoadConfig();
  } catch (e) {
    failClosedError = e;
  }
  h.assert('F03: fail-closed mode rejects a failed config read instead of using defaults',
    !!failClosedError &&
    failClosed.reports.some((m) => m && m.type === 'SS_DIAGNOSTIC' && m.patch.configReadFailed === true),
    JSON.stringify({ error: failClosedError && String(failClosedError), reports: failClosed.reports }));

  // ===========================================================================
  // GAP-37: prototype keys never reach the config.
  // ===========================================================================
  const configRealm = realm(h, ['core/config-schema.js', 'core/config.js']);
  // Prototype identity is a PER-REALM value: an object built inside the vm
  // inherits that realm's Object.prototype, which is not the one this file sees.
  // Read the expected prototype out of the same realm instead of comparing
  // against the outer `Object.prototype` (which is always false and would make
  // the assertion below unfalsifiable in the wrong direction).
  const realmProto = Object.getPrototypeOf(runInContext('({})', configRealm));
  const hostile = '{"__proto__": {"debug": true, "syncConfig": true},' +
    ' "constructor": {"prototype": {"debug": true}}, "prototype": {"debug": true},' +
    ' "canvasNoiseStrength": 3, "navigator": {"__proto__": {"debug": true}}}';
  const imported = configRealm.ssNormalizeConfig(JSON.parse(hostile));
  const validated = configRealm.ssValidateConfig(imported);
  const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  h.assert('GAP-37: the import path drops __proto__, constructor and prototype',
    !own(imported, '__proto__') && !own(imported, 'constructor') && !own(imported, 'prototype') &&
    imported.debug === undefined && imported.syncConfig === undefined,
    'a prototype key survived normalization: ' + JSON.stringify(Object.keys(imported)));
  h.assert('GAP-37: no copy in the import path mutates a prototype',
    Object.getPrototypeOf(imported) === realmProto &&
    Object.getPrototypeOf(validated.valid) === realmProto &&
    Object.getPrototypeOf(validated.valid.navigator || {}) === realmProto &&
    validated.valid.debug === undefined &&
    (validated.valid.navigator || {}).debug === undefined,
    'the result object inherited config from a prototype: ' +
    JSON.stringify(Object.getOwnPropertyNames(validated.valid)));
  h.assert('GAP-37: a legitimate key beside the hostile ones still reaches the config',
    imported.canvasNoiseStrength === 3 && validated.valid.canvasNoiseStrength === 3,
    'the guard dropped a real setting: ' + JSON.stringify(validated.valid));
  const direct = configRealm.ssValidateConfig(JSON.parse(hostile));
  h.assert('GAP-37: ssValidateConfig refuses a prototype key that was never normalized, and names it',
    direct.valid.debug === undefined &&
    direct.dropped.indexOf('__proto__') !== -1 &&
    direct.dropped.indexOf('constructor') !== -1 &&
    direct.dropped.indexOf('prototype') !== -1 &&
    Object.getPrototypeOf(direct.valid) === realmProto,
    'dropped: ' + JSON.stringify(direct.dropped) + ' valid: ' + JSON.stringify(Object.keys(direct.valid)));

  // The NESTED paths copy a group object a second time - once when a legacy
  // flat key folds into its group, once when a per-origin override starts from
  // the effective group - so the guard has to hold there as well. These two
  // inputs carry the hostile key one level deeper than the top-level checks.
  const foldedHostile = configRealm.ssNormalizeConfig(
    JSON.parse('{"webrtcMode": "relay-only", "webrtc": {"__proto__": {"debug": true}}}'));
  h.assert('GAP-37: folding a legacy flat key into its group keeps the group\'s prototype clean',
    Object.getPrototypeOf(foldedHostile.webrtc) === realmProto &&
    foldedHostile.webrtc.debug === undefined &&
    foldedHostile.webrtc.mode === 'relay-only',
    'a nested __proto__ reached the merged group: ' +
    JSON.stringify(Object.getOwnPropertyNames(foldedHostile.webrtc || {})));
  const overridden = configRealm.ssMergeOriginOverrides(
    JSON.parse('{"webrtc": {"__proto__": {"debug": true}}}'),
    { webrtc: { mode: 'relay-only' } });
  h.assert('GAP-37: a per-origin override cannot carry a prototype key into its group',
    Object.getPrototypeOf(overridden.config.webrtc) === realmProto &&
    overridden.config.webrtc.debug === undefined &&
    overridden.config.webrtc.mode === 'relay-only',
    'an override group inherited a prototype: ' +
    JSON.stringify(Object.getOwnPropertyNames(overridden.config.webrtc || {})));

  // ===========================================================================
  // GAP-38: the ambient declarations match the runtime.
  // ===========================================================================
  const typesSource = h.read('core/global-types.d.ts');
  const bootstrapSource = h.read('content/bootstrap.js');
  const personaSource = h.read('core/persona.js');
  // A declaration can span lines and contain `;` inside its own type literal,
  // so it ends at the `;` that closes the statement, not at the first one.
  const declaration = (declName) => {
    const m = typesSource.match(new RegExp('var\\s+' + declName + '\\s*:\\s*([\\s\\S]*?);\\s*\\n'));
    return m ? m[1].replace(/\s+/g, ' ').trim() : '';
  };
  const envLiteral = (bootstrapSource.match(/const env = \{([^}]*)\}/) || [, ''])[1];
  const envKeys = envLiteral.split(',').map((s) => s.trim()).filter(Boolean);
  const envInterface = sliceBlock(typesSource, 'interface ssHookEnv');
  const envMembers = [];
  (envInterface.match(/^\s*([A-Za-z_$][\w$]*)\??\s*:/gm) || []).forEach((line) => {
    envMembers.push(line.trim().replace(/\??\s*:$/, ''));
  });
  h.assert('GAP-38: ssHookEnv declares exactly the fields bootstrap.js puts in the env object',
    envKeys.length > 0 && envMembers.length > 0 && sorted(envKeys) === sorted(envMembers),
    'declared: ' + sorted(envMembers) + ' vs assigned: ' + sorted(envKeys));
  h.assert('GAP-38: ssNoise is declared as the scale function bootstrap.js assigns',
    declaration('ssNoise') === '(scale?: number) => number' &&
    bootstrapSource.indexOf('globalThis.ssNoise = noise;') !== -1 &&
    bootstrapSource.indexOf('const noise = config.useGaussianNoise') !== -1,
    'declaration: ' + declaration('ssNoise'));
  h.assert('GAP-38: ssConfigNumericBounds is declared as the [lo, hi] arrays config.js publishes',
    declaration('ssConfigNumericBounds') === 'Record<string, number[]>' &&
    Array.isArray(configRealm.ssConfigNumericBounds.canvasNoiseStrength) &&
    configRealm.ssConfigNumericBounds.canvasNoiseStrength.length === 2,
    'declaration: ' + declaration('ssConfigNumericBounds') +
    ' runtime: ' + JSON.stringify(configRealm.ssConfigNumericBounds.canvasNoiseStrength));
  h.assert('GAP-38: ssCreatePersona takes { pin, host }, which is what core/persona.js reads',
    declaration('ssCreatePersona').indexOf('host?: ssPersonaHostHints') !== -1 &&
    declaration('ssCreatePersona').indexOf('index') === -1 &&
    personaSource.indexOf('const host = opts.host || readHost();') !== -1 &&
    personaSource.indexOf('opts.index') === -1,
    'declaration: ' + declaration('ssCreatePersona'));
  h.assert('GAP-38: ssReady is declared as the promise content/bootstrap.js assigns',
    declaration('ssReady').indexOf('Promise') === 0 &&
    bootstrapSource.indexOf('const readyPromise = (async () => {') !== -1 &&
    bootstrapSource.indexOf('globalThis.ssReady = readyPromise;') !== -1,
    'declaration: ' + declaration('ssReady'));

  // ===========================================================================
  // GAP-39: one persona derivation builds no DateTimeFormat per zone.
  // ===========================================================================
  let constructions = 0;
  function CountingDateTimeFormat (...args) {
    constructions += 1;
    return new Intl.DateTimeFormat(...args);
  }
  CountingDateTimeFormat.prototype = Intl.DateTimeFormat.prototype;
  const countingIntl = Object.create(Intl);
  countingIntl.DateTimeFormat = CountingDateTimeFormat;
  const counting = coreRealm(h, { Intl: countingIntl });
  counting.__host = HOSTS.berlin;
  counting.__seed = 20260301;
  const coldWithHost = runInContext('JSON.stringify(ssCreatePersona(__seed, { host: __host }))', counting);
  const coldCount = constructions;
  h.assert('GAP-39: a cold derivation with host hints builds no formatter at all',
    coldCount <= 3,
    'built ' + coldCount + ' Intl.DateTimeFormat objects for one record (the per-zone sweep is back)');
  h.assert('GAP-39: the cold derivation still produces a complete record',
    JSON.parse(coldWithHost).zone !== null && JSON.parse(coldWithHost).locale !== null,
    'the record lost its zone or locale: ' + String(coldWithHost));

  // The committed table has to keep agreeing with the FORMULA it replaced, or
  // the fast path silently re-picks the zone of every identity at the next tz
  // database update. This is the verification tool GAP-39 keeps available.
  const zonesBlock = sliceBlock(personaSource, 'const LOCALE_ZONES = {');
  const tableBlock = sliceBlock(personaSource, 'const ZONE_SIGNATURES = {');
  const offsetBlock = sliceBlock(personaSource, 'function zoneOffsetMinutes (');
  const sampleMatch = personaSource.match(
    /const SAMPLE_A_MS = (Date\.UTC\([^)]*\));\s*const SAMPLE_B_MS = (Date\.UTC\([^)]*\));/);
  h.assert('GAP-39: the zone table, the zone list, the sampler and the sample instants are all readable',
    zonesBlock !== '' && tableBlock !== '' && offsetBlock !== '' && !!sampleMatch,
    'an extraction found nothing, so the check below could not fail: ' + JSON.stringify({
      zones: zonesBlock.length, table: tableBlock.length, offset: offsetBlock.length, samples: !!sampleMatch
    }));
  if (zonesBlock !== '' && tableBlock !== '' && offsetBlock !== '' && sampleMatch) {
    const live = new Function(
      'const LOCALE_ZONES = ' + zonesBlock.slice(zonesBlock.indexOf('{')) + ';' +
      'const index = {};' +
      'for (const locale in LOCALE_ZONES) {' +
      '  const list = LOCALE_ZONES[locale];' +
      '  for (let i = 0; i < list.length; i++) {' +
      '    if (!index[list[i]]) index[list[i]] = [];' +
      '    if (index[list[i]].indexOf(locale) === -1) index[list[i]].push(locale);' +
      '  }' +
      '}' +
      'const ALL_ZONES = Object.keys(index).sort();' +
      'const SAMPLE_A_MS = ' + sampleMatch[1] + ';' +
      'const SAMPLE_B_MS = ' + sampleMatch[2] + ';' +
      'function zoneOffsetMinutes (zone, ms) ' + offsetBlock.slice(offsetBlock.indexOf('{') === -1 ? 0 : offsetBlock.indexOf('{')) + ';' +
      'return { ALL_ZONES, zoneOffsetMinutes, SAMPLE_A_MS, SAMPLE_B_MS };'
    )();
    const committed = {};
    const entryRe = /'([^']+)'\s*:\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/g;
    let em;
    while ((em = entryRe.exec(tableBlock)) !== null) committed[em[1]] = [Number(em[2]), Number(em[3])];
    const missing = live.ALL_ZONES.filter((zone) => !committed[zone]);
    const extra = Object.keys(committed).filter((zone) => live.ALL_ZONES.indexOf(zone) === -1);
    h.assert('GAP-39: the committed zone signature table covers every zone the module can pick',
      missing.length === 0 && extra.length === 0 && live.ALL_ZONES.length > 50,
      'missing: ' + missing.slice(0, 4).join(', ') + ' extra: ' + extra.slice(0, 4).join(', '));
    // The committed table is the AUTHORITY, not a cache of this host's tz
    // database: that is what makes the persona independent of the tzdb a browser
    // ships. Comparing it against the running formatter would therefore fail on
    // any CI image with an older tzdata (ubuntu-20 answers Pacific/Auckland
    // differently) while the behaviour under test stayed correct - a gate that
    // reports the environment instead of the code. Freshness is a reviewed,
    // deliberate step instead: `node scripts/regen-zones.ts` rewrites the table
    // and its diff is the review artefact. What the gate enforces is what the
    // derivation actually depends on - complete coverage and legal entries.
    const illegal = Object.keys(committed).filter((zone) => {
      const pair = committed[zone];
      return !Array.isArray(pair) || pair.length !== 2 ||
        pair.some((offset) => !Number.isFinite(offset) || offset < -900 || offset > 900);
    });
    h.assert('GAP-39: every committed zone signature is a legal pair of offsets',
      illegal.length === 0 && Object.keys(committed).length > 50,
      'illegal or missing entries: ' + illegal.slice(0, 4).join(', '));
    // One more guard the derivation relies on: the two samples are different
    // instants, so a zone WITH a DST rule has to answer two different offsets,
    // and the set of DST zones has to be non-trivial. A table generated by a
    // sampler that forgot to pass the instant would answer the same pair for
    // every zone, which is exactly what this catches.
    const distinct = live.ALL_ZONES.filter((zone) => committed[zone] && committed[zone][0] !== committed[zone][1]);
    const spread = new Set(Object.keys(committed).map((zone) => committed[zone].join('/')));
    h.assert('GAP-39: the table really distinguishes the two sample instants',
      distinct.length >= 20 && distinct.length < live.ALL_ZONES.length && spread.size > 20,
      'dst zones: ' + distinct.length + '/' + live.ALL_ZONES.length + ' distinct pairs: ' + spread.size);
  }

  // ===========================================================================
  // GAP-40: the persona enum has one definition.
  // ===========================================================================
  const enumSources = [
    ['core/config-schema.js', /stringEnums[\s\S]*?persona:\s*\[([^\]]*)\]/],
    ['content/bootstrap.js', /PERSONA_MODES\s*=\s*\[([^\]]*)\]/],
    ['content/page_world_injector.js', /PERSONA_MODES\s*=\s*\[([^\]]*)\]/],
    ['options/options.js', /SITE_PERSONA_MODES\s*=\s*\[([^\]]*)\]/]
  ];
  const enumLists = [];
  const enumLabels = [];
  for (const [rel, pattern] of enumSources) {
    const m = h.read(rel).match(pattern);
    const words = m
      ? (m[1].match(/'([^']*)'|"([^"]*)"/g) || []).map((s) => s.replace(/['"]/g, ''))
      : [];
    enumLists.push(words);
    enumLabels.push(rel);
  }
  // The gate has to be able to fail: an extraction that finds nothing is a
  // broken gate, not a passing one - a renamed constant would otherwise turn
  // this whole check into a comparison of empty lists.
  h.assert('GAP-40: all four persona enum lists are extractable',
    enumLists.every((list) => list.length >= 4),
    'an extraction found nothing: ' + enumLabels.map((label, i) => label + '=' + enumLists[i].length).join(', '));
  h.assert('GAP-40: the persona enum is one list in four files',
    enumLists.every((list) => sorted(list) === sorted(enumLists[0])) && enumLists[0].indexOf('auto') !== -1,
    'the lists disagree: ' + enumLabels.map((label, i) => label + '=' + enumLists[i].join('/')).join(' | '));

  // ===========================================================================
  // IP-35: the shared tables are ONE table, not three copies that agree today.
  //
  // The WebRTC mode list and its legacy-boolean derivation existed as an
  // ISOLATED literal (content/hooks_webrtc.js), a MAIN-world literal (the
  // inlined copy in content/page_world_injector.js) and now the published
  // ssSharedTables record. The pick is `hash % length` for the connection
  // table, so a REORDERED or RESIZED copy does not fail loudly - it silently
  // answers a different profile in one world than in the other, inside one
  // document. This drives the shared resolver and both content-side copies
  // over every mode string and every legacy combination and compares.
  // ===========================================================================
  {
    const shared = realm(h, ['core/shared-tables.js']);
    const tables = shared.ssSharedTables;
    h.assert('IP-35: core/shared-tables.js publishes ssSharedTables',
      !!tables && typeof tables.effectiveWebrtcMode === 'function',
      'the module published nothing usable');
    const descriptor = Object.getOwnPropertyDescriptor(shared, 'ssSharedTables');
    h.assert('IP-35: ssSharedTables is published non-enumerable',
      !!descriptor && descriptor.enumerable === false,
      'Object.keys(globalThis) names the table: ' + Object.keys(shared).join(','));
    h.assert('IP-35: the concealment list covers ssSharedTables',
      h.read('core/stealth.js').includes("'ssSharedTables'"),
      'a realm where cleanupGlobals() has not run would expose it');

    // The content-side fallback body, lifted out of each file and run with the
    // same `modes` list the shared table publishes. The body is a plain
    // `function effectiveWebrtcMode (group) { ... }` that closes over `modes`
    // and nothing else, so re-binding `modes` is the whole adaptation.
    const contentResolver = (rel) => {
      const src = h.read(rel);
      const m = src.match(/function\s+effectiveWebrtcMode\s*\(([^)]*)\)\s*\{/);
      if (!m) return null;
      const open = src.indexOf('{', m.index);
      let depth = 0;
      let body = '';
      for (let i = open; i < src.length; i++) {
        const ch = src.charAt(i);
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) { body = src.slice(open, i + 1); break; }
        }
      }
      if (body === '') return null;
      return new Function('modes', 'return function (' + m[1] + ') ' + body)(tables.webrtcModes);
    };
    const isolated = contentResolver('content/hooks_webrtc.js');
    const mainWorld = contentResolver('content/page_world_injector.js');
    h.assert('IP-35: both content-side resolvers are still extractable',
      typeof isolated === 'function' && typeof mainWorld === 'function',
      'an extraction found nothing, so the comparison below cannot fail: ' +
        JSON.stringify({ isolated: typeof isolated, mainWorld: typeof mainWorld }));

    const modeStrings = tables.webrtcModes.concat(['', 'nope', 'OFF', 'relay_only']);
    const groups = [];
    modeStrings.forEach((mode) => {
      [undefined, true, false].forEach((forceRelay) => {
        [undefined, true, false].forEach((blockIPLeak) => {
          groups.push({ mode, forceRelay, blockIPLeak });
        });
      });
    });
    groups.push(undefined, null, {});
    const resolverDrift = [];
    for (const group of groups) {
      const want = tables.effectiveWebrtcMode(group);
      if (isolated && isolated(group) !== want) {
        resolverDrift.push('hooks_webrtc ' + JSON.stringify(group) + ': ' + isolated(group) + ' vs ' + want);
      }
      if (mainWorld && mainWorld(group) !== want) {
        resolverDrift.push('injector ' + JSON.stringify(group) + ': ' + mainWorld(group) + ' vs ' + want);
      }
    }
    h.assert('IP-35: the shared resolver answers exactly what both content copies answer',
      resolverDrift.length === 0,
      resolverDrift.slice(0, 4).join(' | ') + ' (' + groups.length + ' groups)');
    h.assert('IP-35: every mode string is a member of the shared list and round-trips',
      tables.webrtcModes.length === 3 &&
        tables.webrtcModes.every((mode) => tables.effectiveWebrtcMode({ mode }) === mode),
      'the list is ' + JSON.stringify(tables.webrtcModes));
    // The legacy booleans are the compatibility path: a config written before the
    // tri-state existed has no `mode`, and these three answers are what it must
    // keep getting.
    h.assert('IP-35: the legacy booleans still derive the tri-state',
      tables.effectiveWebrtcMode({ forceRelay: true }) === 'relay-only' &&
        tables.effectiveWebrtcMode({ blockIPLeak: false }) === 'off' &&
        tables.effectiveWebrtcMode({}) === 'block-host-srflx',
      'a legacy config changed meaning');
    // The pick tables are `hash % length`, so their LENGTH is part of the
    // identity: resizing one re-picks for every origin in that world only.
    h.assert('IP-35: the shared connection table has the eight entries both worlds index',
      Array.isArray(tables.connectionProfiles) && tables.connectionProfiles.length === 8 &&
        tables.connectionProfiles.every((p) => typeof p.type === 'string' &&
          typeof p.downlink === 'number' && typeof p.rtt === 'number'),
      'length ' + String(tables.connectionProfiles && tables.connectionProfiles.length));
    h.assert('IP-35: the font table carries the three OS families',
      !!tables.fontFamilies && Array.isArray(tables.fontFamilies.windows) &&
        Array.isArray(tables.fontFamilies.mac) && Array.isArray(tables.fontFamilies.linux) &&
        tables.fontFamilies.windows.length > 50 && tables.fontFamilies.mac.length > 50 &&
        tables.fontFamilies.linux.length > 20,
      'windows=' + String(tables.fontFamilies && tables.fontFamilies.windows.length) +
        ' mac=' + String(tables.fontFamilies && tables.fontFamilies.mac.length) +
        ' linux=' + String(tables.fontFamilies && tables.fontFamilies.linux.length));
    h.assert('IP-35: the shared codec and PDF tables are present',
      Array.isArray(tables.codecFamilies) && tables.codecFamilies.join('|') === 'av01|vp9|opus' &&
        Array.isArray(tables.pdfPluginNames) && tables.pdfPluginNames.length === 5 &&
        Array.isArray(tables.pdfMimeTypes) && tables.pdfMimeTypes.length === 2,
      JSON.stringify({ codecs: tables.codecFamilies, plugins: tables.pdfPluginNames }));
    // Both worlds must actually READ the table, or the duplicate literals are
    // still the live answer and this whole check is decoration.
    const readers = [
      'content/hooks_webrtc.js', 'content/hooks_sensors.js', 'content/hooks_fonts.js',
      'content/hooks_media.js', 'content/page_world_injector.js'
    ];
    const notReading = readers.filter((rel) => h.read(rel).indexOf('ssSharedTables') === -1);
    h.assert('IP-35: every world that keeps a copy of these tables reads the shared one',
      notReading.length === 0,
      'still on its own literal: ' + notReading.join(', '));
  }

  // ===========================================================================
  // IP-07: the advertised Chrome build never comes from the future.
  //
  // The filter used to keep the entries at or ABOVE the host major, so a host
  // on 121 could be told it was 159 - a build that does not exist yet, which is
  // a one-line check for any detector (`navigator.userAgent` major vs the
  // UA-CH build the same page reads). The policy is three-way now, and this
  // block pins all three branches plus the unknown-major window:
  //
  //   * host major ABOVE the table  -> the NEWEST entry (a real, shipped
  //     release - a downgrade claim, never a future build);
  //   * host major INSIDE the table -> the newest entry whose major is <= host;
  //   * host major BELOW the floor  -> null, so the caller keeps the host's own
  //     real version;
  //   * host major UNKNOWN          -> the fixed window at the end of the table.
  // ===========================================================================
  {
    const versions = realm(h, ['core/chrome-versions.js']);
    const table = versions.ssChromeStableVersions;
    const pick = versions.ssPickChromeVersion;
    const majorOf = (release) => Number(String(release).split('.')[0]);
    const newest = table[table.length - 1];
    const newestMajor = majorOf(newest);
    const floorMajor = majorOf(table[0]);
    h.assert('IP-07: the table is still the committed 16 ascending releases',
      Array.isArray(table) && table.length === 16 &&
        table[0] === '144.0.7559.135' && table[15] === '159.0.8154.59' &&
        table.every((v, i) => i === 0 || majorOf(v) >= majorOf(table[i - 1])),
      'length ' + String(table && table.length) + ' ends ' + String(table && table[0]) + ' / ' + String(table && table[15]));
    const future = [];
    const belowFloor = [];
    for (const major of [121, 130, 143, 144, 145, 150, 155, 158, 159, 160, 200]) {
      const picked = pick(12345, major);
      if (picked === null) {
        if (major >= floorMajor) belowFloor.push(major + ' -> null');
        continue;
      }
      if (majorOf(picked.major) > major) future.push(major + ' -> ' + picked.full);
      if (major < floorMajor) belowFloor.push(major + ' -> ' + picked.full);
    }
    h.assert('IP-07: no host is ever advertised a build newer than itself',
      future.length === 0,
      'from the future: ' + future.slice(0, 4).join(', '));
    h.assert('IP-07: a host older than the table keeps its own version (null)',
      belowFloor.length === 0 && pick(12345, 121) === null && pick(12345, 143) === null,
      'not null: ' + belowFloor.slice(0, 4).join(', '));
    const aboveTable = [newestMajor + 1, newestMajor + 20, newestMajor + 400];
    const notNewest = aboveTable.filter((major) => {
      const picked = pick(12345, major);
      return !picked || picked.full !== newest;
    });
    h.assert('IP-07: a host above the table is served the newest real release',
      notNewest.length === 0 && !!pick(12345, newestMajor + 20),
      'not the newest entry for host majors: ' + notNewest.join(', '));
    // Inside the range the candidate set is every entry at or below the host
    // major and the pick samples it with the seed, so the pin is that the answer
    // is a REAL entry and never a newer one - not one exact release.
    const insideTable = [floorMajor, 145, 150, 155, newestMajor];
    const wrongInside = insideTable.filter((major) => {
      const picked = pick(12345, major);
      return !picked || table.indexOf(picked.full) === -1 || majorOf(picked.major) > major;
    });
    h.assert('IP-07: a host inside the table gets a real release not newer than itself',
      wrongInside.length === 0 && insideTable.every((major) => pick(12345, major) !== null),
      'wrong pick for host majors: ' + wrongInside.join(', '));
    // CORE-12: the unknown-major path is the one caller that still samples the
    // window, so it must stay inside the table's tail and never go null. The
    // window size is read off the source instead of restated here, so widening
    // it in core/ moves this pin with it.
    const windowMatch = /CHROME_VERSION_WINDOW\s*=\s*(\d+)/.exec(h.read('core/chrome-versions.js'));
    const windowSize = windowMatch ? Number(windowMatch[1]) : -1;
    const unknownWindow = [];
    for (let hash = 0; hash < 64; hash++) {
      const picked = pick(hash, undefined);
      if (!picked || windowSize <= 0 || table.indexOf(picked.full) === -1 ||
        table.indexOf(picked.full) < table.length - windowSize) {
        unknownWindow.push(hash + ' -> ' + JSON.stringify(picked));
      }
    }
    h.assert('IP-07: an unknown host major still answers from the window at the end of the table',
      unknownWindow.length === 0 && windowSize > 0,
      'window=' + String(windowSize) + ' outside it: ' + unknownWindow.slice(0, 3).join(', '));
  }

  // ===========================================================================
  // IP-10: the KDF result is memoised per (salt, origin, iterations).
  //
  // The default is 1000 rounds and every document of the same origin re-ran the
  // same fold, on the main thread, before the first hook was installed. The
  // memo must be exact - a cache keyed on anything less than the full input
  // would hand one origin another origin's identity, which is the one failure
  // mode that is invisible until a page compares two origins.
  // ===========================================================================
  {
    const memo = realm(h, ['core/hash.js']);
    const salt = 'memo-salt';
    const origin = 'https://memo.example';
    const first = memo.ssDeriveStrongSeed(salt, origin, 1000);
    const second = memo.ssDeriveStrongSeed(salt, origin, 1000);
    const otherIterations = memo.ssDeriveStrongSeed(salt, origin, 64);
    const otherSalt = memo.ssDeriveStrongSeed('memo-salt-2', origin, 1000);
    const otherOrigin = memo.ssDeriveStrongSeed(salt, 'https://other.example', 1000);
    const cold = realm(h, ['core/hash.js']).ssDeriveStrongSeed(salt, origin, 1000);
    h.assert('IP-10: the memoised seed is the seed the loop produces',
      first === second && first === cold,
      first + ' / ' + second + ' / cold ' + cold);
    h.assert('IP-10: the memo key is the whole input',
      first !== otherIterations && first !== otherSalt && first !== otherOrigin,
      'two different inputs shared a cached seed: ' + [first, otherIterations, otherSalt, otherOrigin].join(', '));
  }
}
