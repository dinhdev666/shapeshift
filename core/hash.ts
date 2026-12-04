// Hashing helpers to derive deterministic seeds with PBKDF2-style strengthening.
// P10: JSDoc annotations enable `tsc --noEmit` type-checking on the core engine.
(function () {
  const FNV_OFFSET = 0x811C9DC5;
  const FNV_PRIME = 0x01000193;

  /**
   * FNV-1a hash of a string from the offset basis.
   * @param {string} str - Input string.
   * @returns {number} Unsigned 32-bit hash.
   */
  function hashString (str: string): number {
    return fnvUpdate(FNV_OFFSET, str);
  }

  // P1 (hot loops): Canvas and Audio built a fresh string per sample and hashed
  // it from scratch - a 1920x1080 getImageData() meant ~2 million concatenations
  // plus ~30 million character folds on the main thread. FNV-1a is a pure
  // sequential fold, so the state after a constant prefix can be computed once
  // and carried forward. `fnvUpdate` is exported so hooks can reuse a prefix
  // state and hash only the varying digits, producing byte-identical results
  // without allocating.
  /**
   * FNV-1a fold: update an existing hash state with another string.
   * @param {number} state - Existing hash state (uint32).
   * @param {string} str - Input string.
   * @returns {number} Updated uint32 hash.
   */
  function fnvUpdate (state: number, str: string): number {
    let h = state >>> 0;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, FNV_PRIME);
      h >>>= 0;
    }
    return h >>> 0;
  }

  // P1 (KDF collisions): the old derivation concatenated its inputs with no
  // separator, so ("ab", "c") and ("a", "bc") hashed to the same value, and a
  // numeric counter could be absorbed by the salt (i=1 with salt "2" produced
  // the same string as i=12 with an empty tail). Every field is now
  // length-prefixed and delimiter-terminated, so two different tuples can never
  // flatten onto the same byte stream.
  /**
   * Length-prefixed, delimiter-terminated string mix before hashing.
   * Prevents collision tuples like ("ab", "c") vs ("a", "bc").
   * @param {...*} parts
   * @returns {number} Unsigned 32-bit hash of the length-prefixed tuple.
   */
  function mixString (...parts: unknown[]): number {
    let out = '';
    for (const part of parts) {
      const s = String(part);
      out += s.length + ':' + s + '|';
    }
    return hashString(out);
  }

  // A config typo used to reach the derivation loop verbatim: a negative,
  // fractional, NaN or absurd `kdfIterations` either hung the page or silently
  // collapsed the KDF to a single round. Clamp once, here, so both worlds agree.
  const MAX_ITERATIONS = 200000;
  /**
   * Clamp a KDF iteration count to [1, 200000], falling back on invalid input.
   * @param {number} value - Requested iterations.
   * @param {number} fallback - Fallback when value is non-finite or < 1.
   * @returns {number} Safe iteration count.
   */
  function clampIterations (value: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    const i = Math.trunc(n);
    if (i < 1) return fallback;
    if (i > MAX_ITERATIONS) return MAX_ITERATIONS;
    return i;
  }

  // IP-10: the KDF is a pure function of (baseSalt, origin, iterations) and the
  // DEFAULT iteration count is 1000, so every document that loads the same origin
  // re-ran the same 1000-round fold - measured at ~4.8 ms for the first derivation
  // in a realm and paid again by every frame, on the main thread, before a single
  // hook was installed. The value is memoised per realm: same tuple, same number,
  // without the loop. The cache is bounded and cleared wholesale rather than LRU,
  // because the tuple set is tiny (one origin per document) and a wrong answer is
  // impossible - the key is the entire input.
  const seedCache = new Map<string, number>();
  const SEED_CACHE_MAX = 64;

  // PBKDF2-style iterative key derivation for stronger seed
  /**
   * PBKDF2-style iterative key derivation with length-prefixed mixing.
   * @param {*} baseSalt - The persistent salt (hex string) or a pre-mixed hash.
   * @param {string} origin - The page origin (or "" for global).
   * @param {number} [iterations=1000] - KDF rounds (clamped).
   * @returns {number} Unsigned 32-bit derived seed.
   */
  function deriveStrongSeed(baseSalt: string | number, origin: string, iterations: number = 1000): number {
    const iters = clampIterations(iterations, 1000);
    const cacheKey = String(baseSalt) + '\u0000' + String(origin || "") + '\u0000' + iters;
    const cached = seedCache.get(cacheKey);
    if (cached !== undefined) return cached;
    // Initial mix
    let seed = mixString('ss.kdf.v2', baseSalt, origin || "");

    // Iterative strengthening (PBKDF2-like)
    for (let i = 0; i < iters; i++) {
      // Mix current seed with salt and origin again
      seed = mixString(seed, baseSalt, i);
    }

    const result = seed >>> 0;
    if (seedCache.size >= SEED_CACHE_MAX) seedCache.clear();
    seedCache.set(cacheKey, result);
    return result;
  }

  // Per-surface seed derivation (P1 2.26). A single PRNG shared by every
  // surface meant the value a surface reported depended on how many draws the
  // *other* surfaces had already made, so toggling one module silently shifted
  // every other surface. Deriving an independent seed per
  // (salt, origin, surfaceId) removes that coupling while keeping each surface
  // deterministic on its own.
  /**
   * Per-surface independent seed: each protected surface gets its own
   * derivation key so enabling/disabling one does not shift another.
   * @param {string} baseSalt - The persistent salt.
   * @param {string} origin - The page origin.
   * @param {string} surfaceId - Surface identifier (e.g. "canvas", "webgl").
   * @param {number} [iterations=64] - KDF rounds (clamped).
   * @returns {number} Unsigned 32-bit per-surface seed.
   */
  function deriveSurfaceSeed (baseSalt: string, origin: string, surfaceId: string, iterations: number = 64): number {
    const mixed = mixString('ss.surface.v2', baseSalt, origin || "", surfaceId);
    return deriveStrongSeed(mixed, "", clampIterations(iterations, 64));
  }

  // Legacy derivation for backwards compatibility. The retired version XORed
  // the two FNV hashes, which made it order-insensitive
  // (deriveSeed(A, B) === deriveSeed(B, A)) and folded the whole tuple into 32
  // bits. Keep the name for callers that opt out of the strong KDF, but derive
  // it order-sensitively.
  /**
   * Legacy order-sensitive derivation (fallback when strongKDF is disabled).
   * @param {string} baseSalt - The persistent salt.
   * @param {string} origin - The page origin (or "").
   * @returns {number} Unsigned 32-bit seed.
   */
  function deriveSeed (baseSalt: string, origin: string): number {
    return mixString('ss.legacy', baseSalt, origin || "");
  }

  // Use strong derivation by default, but allow legacy mode
  /**
   * Derive a seed respecting the config's useStrongKDF flag.
   *
   * PROP-08: `config` is the config the CALLER resolved for this frame, and the
   * global is only the fallback. This read `globalThis.ssConfig` unconditionally,
   * so a per-origin override - bootstrap.js merges
   * `ss_site_settings[origin].noiseOverrides` into a local object and never
   * writes it back - was stored, shown as saved in Options, and inert: the
   * origin kept the global KDF setting and the one value the override exists
   * for never reached the fold. Exactly the same bug CORE-14 fixed for
   * `timingJitter` in core/timing.js. The fold itself is unchanged, so every
   * fixed (salt, origin, config) tuple still answers the same number.
   * @param {string} baseSalt - The persistent salt.
   * @param {string} origin - The page origin (or "").
   * @param {Record<string, unknown>} [config] - The frame's resolved config.
   * @returns {number} Unsigned 32-bit seed.
   */
  function deriveSeedWithConfig(baseSalt: string, origin: string, config?: Record<string, unknown>): number {
    const source: Record<string, unknown> = (config && typeof config === 'object') ? config : (globalThis.ssConfig || {});
    if (source.useStrongKDF !== false) {
      // Default to strong KDF (1000 iterations); clamped in deriveStrongSeed.
      return deriveStrongSeed(baseSalt, origin, clampIterations(/** @type {number} */ (source.kdfIterations as number), 1000));
    }
    // Fallback to simple derivation if disabled
    return deriveSeed(baseSalt, origin);
  }

  // P2 7.1 (seed epoch): a config or salt change used to leave every already
  // installed hook on a seed derived from the OLD inputs. A monotonic epoch is
  // the obvious observation point for "the derivation inputs moved".
  //
  // The epoch is a SIGNAL only: core/config.js and core/salts.js bump it, and a
  // page picks its new identity up on the next navigation (bootstrap re-derives
  // the seed per document), not on an already-installed hook. Nothing reads the
  // counter itself, so only the bump is published - wiring the re-derive is a
  // hook-level change; until then, treat rotation as needing a reload.
  let seedEpoch: number = 1;
  function bumpSeedEpoch (): number { seedEpoch += 1; return seedEpoch; }

  // Async KDF entry point. The call sites await it, so it stays a promise - but
  // it resolves to EXACTLY deriveStrongSeed's value for every tuple.
  //
  // GAP-28: this used to run Web Crypto PBKDF2 when `crypto.subtle` existed and
  // the synchronous FNV chain when it did not, which made it a second, unrelated
  // seed function selected by the REALM instead of by (salt, origin, config).
  // `SubtleCrypto` is [SecureContext], so one origin derived two seeds: a
  // `data:` frame inside an https page (opaque origin, `isSecureContext` false,
  // no `crypto.subtle`) reported a different machine than its parent for the
  // same origin, and a single transient `deriveBits` rejection flipped one page
  // load to the other value for good. The async form now delegates, so there is
  // one seed per tuple in every realm and the failure mode is gone by
  // construction rather than by a fallback path nobody tests.
  async function deriveStrongSeedAsync(baseSalt: string | number, origin: string, iterations: number = 1000): Promise<number> {
    return deriveStrongSeed(baseSalt, origin, clampIterations(iterations, 1000));
  }

  async function deriveSurfaceSeedAsync(baseSalt: string, origin: string, surfaceId: string, iterations: number = 64): Promise<number> {
    const mixed = mixString('ss.surface.v2', baseSalt, origin || '', surfaceId);
    return deriveStrongSeedAsync(mixed, '', clampIterations(iterations, 64));
  }

  globalThis.ssDeriveStrongSeedAsync = deriveStrongSeedAsync;
  globalThis.ssDeriveSurfaceSeedAsync = deriveSurfaceSeedAsync;

  globalThis.ssBumpSeedEpoch = bumpSeedEpoch;
  globalThis.ssHashString = hashString;
  globalThis.ssMixString = mixString;
  globalThis.ssClampIterations = clampIterations;
  globalThis.ssFnvInit = function () { return FNV_OFFSET >>> 0; };
  globalThis.ssFnvUpdate = fnvUpdate;
  globalThis.ssDeriveSeed = deriveSeedWithConfig; // Use strong version by default
  globalThis.ssDeriveSeedSimple = deriveSeed; // Expose legacy for testing
  globalThis.ssDeriveStrongSeed = deriveStrongSeed; // Expose strong version directly
  globalThis.ssDeriveSurfaceSeed = deriveSurfaceSeed; // Per-surface seed (P1 2.26)
})();
