// Persistent salt management using chrome.storage.local.
//
// P0 (per-origin salt): this used to keep ONE install-wide salt under the
// single key "ss_salt", so one rotation changed the identity of EVERY site at
// once - including sites holding a live login session. A brand-new device on an
// unchanged session is exactly the session-hijacking pattern anti-fraud systems
// challenge, so the salt is now keyed per origin ("ss_salt:<origin>"). A
// rotation then only invalidates the site it was asked to rotate, and every
// other site keeps the identity its session was created with.
//
// An empty scope keeps the legacy single key, so a caller that does not know
// its origin (or a user who disabled per-origin fingerprints) still works.
(function () {
  const STORAGE_KEY = "ss_salt";
  // One cache and one in-flight promise per storage key: concurrent getSalt()
  // calls for the same origin converge on a single salt, and calls for two
  // different origins never block or overwrite each other.
  const MAX_CACHE = 64;
  const cachedSalts = new Map();
  const inflightSalts = new Map();
  function evictCache(): void {
    while (cachedSalts.size > MAX_CACHE) {
      const firstKey = cachedSalts.keys().next().value as string;
      cachedSalts.delete(firstKey);
    }
  }

  function logDebug (...args: unknown[]): void {
    try {
      if (globalThis.ssConfig && globalThis.ssConfig.debug) {
        console.log("[shapeshift][salt]", ...args);
      }
    } catch (e) {
      // ignore logging errors
    }
  }

  // GAP-79: a stored salt was the root of every identity and nothing ever
  // checked it. Measured accepted inputs: `'a'`, `'zzzz-not-hex'`, a 1 MB
  // string, `1234`, `{a:1}` (which collapses to `[object Object]`) and
  // `[{},{}]` - every one of them silently seeded a persona, and two different
  // corruptions shared one identity root. The salt is now required to be 32+
  // hex digits; anything else is treated as absent so the worker regeneration
  // path repairs it, and the first bad value per context is reported once.
  const HEX_SALT_RE = /^[0-9a-f]{32,}$/i;
  let corruptSaltReported = null;
  function isValidSalt (value: unknown): boolean {
    return typeof value === 'string' && HEX_SALT_RE.test(value);
  }

  // GAP-91: the bootstrap's REAL_ORIGIN_RE (`/^[a-z][a-z0-9+.-]*:\/\/[^/]+$/`)
  // and this salt-scope regex disagreed on `chrome-extension://a` - the first
  // matched it, the second rejected it, so a scope the salt path refused was
  // handed to the derivation anyway and the mismatch wrote a "bootstrap
  // failure" into the shared diagnostics record. One predicate, exported, so
  // both consumers agree on a table of URLs.
  const SALT_SCOPE_RE = /^[a-z]+:\/\/[^/]+$/;
  function isValidSaltScope (value: unknown): boolean {
    return typeof value === 'string' && value !== 'null' && SALT_SCOPE_RE.test(value);
  }
  globalThis.ssIsValidSaltScope = isValidSaltScope;

  function reportCorruptSalt (value: unknown): void {
    let label = '';
    try { label = String(value).slice(0, 80); } catch (e) { label = '(unstringifiable)'; }
    if (label === corruptSaltReported) return;
    corruptSaltReported = label;
    // Route through the same diagnostic path the config module uses: message
    // the worker, never write ss_diagnostics from a page context.
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        const sent = chrome.runtime.sendMessage({
          type: 'SS_DIAGNOSTIC',
          // ss-lint-allow: wall-clock (a diagnostic timestamp, never a seed input)
          patch: { corruptSalt: label, corruptSaltAt: new Date().toISOString() }
        });
        if (sent && typeof sent.catch === 'function') sent.catch(function () { });
      }
    } catch (e) {
      // Best effort; fail-closed is the contract.
    }
  }

  function randomHex128 (): string {
    // crypto.getRandomValues exists in every MV3 content-script context.
    // Deliberately no Math.random fallback: the salt is the root of the seed
    // chain, so a weak salt would silently weaken every derived identity.
    //
    // P1: this used to throw straight out of getSalt(), where bootstrap.js
    // turned the rejection into "no protection at all" with no diagnostic. The
    // failure is still fatal for this load, but it now carries a name and a
    // message so it can be logged and reported instead of looking like a
    // silent no-op.
    const arr = new Uint32Array(4);
    try {
      if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
        throw new Error('crypto.getRandomValues is unavailable');
      }
      crypto.getRandomValues(arr);
    } catch (e) {
      const err = new Error('ShapeShift could not generate a salt: ' + (e && e.message ? e.message : String(e)));
      err.name = 'SsSaltError';
      logDebug('random source failed', err);
      throw err;
    }
    return Array.from(arr, n => n.toString(16).padStart(8, "0")).join("");
  }

  // P2: `chrome?.storage?.local` throws ReferenceError when the binding itself
  // is undeclared (unit tests, non-extension host). Test the name first.
  function hasStorage (): boolean {
    if (typeof chrome === 'undefined') return false;
    return !!(chrome.storage && chrome.storage.local);
  }

  function saltKey (scope?: string): string {
    return scope ? STORAGE_KEY + ':' + scope : STORAGE_KEY;
  }

  function readSalt (key: string): Promise<string | null> {
    return new Promise((resolve, reject) => {
      try {
        if (!hasStorage()) {
          resolve(null);
          return;
        }
        chrome.storage.local.get([key], (result: Record<string, string | undefined>) => {
          const err = chrome.runtime?.lastError;
          if (err) {
            logDebug("read error", err);
            reject(err);
            return;
          }
          logDebug("read", result?.[key]);
          resolve(result?.[key] || null);
        });
      } catch (e) {
        logDebug("read exception", e);
        reject(e);
      }
    });
  }

  function writeSalt (key: string, salt: string): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        if (!hasStorage()) {
          resolve();
          return;
        }
        chrome.storage.local.set({ [key]: salt }, () => {
          const err = chrome.runtime?.lastError;
          if (err) {
            logDebug("write error", err);
            reject(err);
            return;
          }
          logDebug("write success", key);
          resolve();
        });
      } catch (e) {
        logDebug("write exception", e);
        reject(e);
      }
    });
  }

  // CORE-14b (install salt race): the per-origin salt is derived from the
  // install-wide salt, so the only value two frames can still disagree about is
  // the install salt itself - the first load after a fresh install had two
  // frames generate two different ones, and every other frame then derived from
  // whichever write it happened to read. The worker is the single writer for the
  // rest of this profile, so creation is delegated to it: it answers with the
  // value that is actually stored, and a second request can only see that value.
  function requestWorkerSalt (): Promise<string | null> {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
          resolve(null);
          return;
        }
        chrome.runtime.sendMessage({ type: 'SS_GET_SALT' }, (response) => {
          const err = chrome.runtime && chrome.runtime.lastError;
          const answer = /** @type {{ success?: boolean, salt?: string } | null} */ (
            (response && typeof response === 'object' ? response : null) as { success?: boolean, salt?: string } | null
          );
          if (err || !answer || answer.success !== true || typeof answer.salt !== 'string' || !answer.salt) {
            logDebug('worker salt request failed', err || answer);
            resolve(null);
            return;
          }
          logDebug('worker supplied the install salt');
          resolve(answer.salt);
        });
      } catch (e) {
        logDebug("worker salt request threw", e);
        resolve(null);
      }
    });
  }

  async function createSalt (key: string): Promise<string> {
    // Validate scope to avoid orphaned salt keys.
    const scope = key === STORAGE_KEY ? '' : key.slice(STORAGE_KEY.length + 1);
    if (scope && !isValidSaltScope(scope)) {
      throw new Error('Invalid salt scope');
    }
    const newSalt = randomHex128();
    try {
      // P1 (determinism contract): the old order cached the fresh salt *before*
      // awaiting the write. If the write failed, the in-memory value was used
      // for this page load but never reached storage, so the next load derived a
      // different seed for the same (origin, config) - exactly the instability
      // this extension promises not to have. Persist first, then cache.
      await writeSalt(key, newSalt);
    } catch (e) {
      logDebug("write failed; using in-memory salt only", e);
      // Storage unavailable: keep the value for this page load only. Every tab
      // in this state derives independently, which is strictly better than
      // deriving from no salt at all.
      cachedSalts.set(key, newSalt);
      evictCache();
      return newSalt;
    }

    // Two tabs can race here: both read null, both generate a salt, and the
    // later write wins. Re-read after writing and adopt the stored value so
    // every tab converges on one salt per key (determinism contract).
    let adopted = newSalt;
    try {
      const confirmed = await readSalt(key);
      // GAP-79: only a well-formed value can be adopted. Otherwise a corrupt
      // stored salt would come straight back after the regeneration path had
      // just decided to replace it.
      if (confirmed && confirmed !== newSalt && isValidSalt(confirmed)) {
        adopted = confirmed;
        logDebug("another tab won the salt race; adopting stored salt");
      }
    } catch (e) {
      // Keep the value we just wrote.
    }
    cachedSalts.set(key, adopted);
    // CORE-15: evict here too. The cache was only ever trimmed by the
    // onChanged listener, which never fires in a context that is the only one
    // writing - so a page that touches many origins grew `cachedSalts` without
    // bound for as long as the context lived.
    evictCache();
    logDebug("using salt", key);
    return adopted;
  }

  // CORE-14 (identity race): the per-origin salt used to be generated and
  // written on first use, so every frame that started before the first write
  // landed generated its OWN salt and the last writer won. A page with four
  // frames then held four different personas - one document, four devices -
  // which is a stronger signal than no spoofing at all. Deriving the value from
  // the install-wide salt instead removes the race entirely: the derivation is a
  // pure function of (global salt, origin), so two frames that start in the same
  // millisecond compute the same salt and nothing is written for a plain visit.
  //
  // Four-fold FNV-1a over the secret global salt. Determined, per-origin unique
  // and never exposed to a page - the property that matters here is agreement
  // between frames, not cryptographic strength.
  function foldHex (base: string, scope: string): string | null {
    const hashString = globalThis.ssHashString;
    if (typeof hashString !== "function") return null;
    let out = "";
    for (let i = 0; i < 4; i++) {
      out += (hashString(String(base) + ":" + scope + ":" + i) >>> 0).toString(16).padStart(8, "0");
    }
    return out;
  }

  async function deriveScopedSalt (scope: string): Promise<string | null> {
    const base = await getSalt("");
    if (!base) return null;
    // GAP-27: this used to derive with Web Crypto PBKDF2 when the realm had
    // `crypto.subtle` and fold with FNV when it did not. `SubtleCrypto` is
    // [SecureContext], so the ALGORITHM was chosen by the document's security
    // status rather than by (install salt, origin, config): a `data:` iframe in
    // an https page resolves its scope to the parent origin (IMP-01), asks for
    // the same per-origin salt, and got a different value than its parent. One
    // origin then held two devices - the page's own parent/frame comparison, a
    // one-line detector, and the exact proof-of-spoofing the persona work exists
    // to prevent. The fold is realm-independent, so it is now the only
    // derivation: the value of a scope is a pure function of (install salt,
    // scope) in every realm, and this path can no longer fail halfway through an
    // async key import either.
    //
    // The fold is keyed with the same tuple the PBKDF2 branch used
    // ("<salt>:<scope>:<index>"), but its OUTPUT is not the PBKDF2 output, so
    // this fix rotates the derived salt of every origin that does not already
    // hold an explicit stored `ss_salt:<origin>` (a stored value still wins in
    // getSalt). That rotation is deliberate and user-visible - see the note on
    // the determinism vectors in scripts/tests/determinism.ts.
    const folded = foldHex(base, scope);
    if (folded) return folded;
    // No derivation primitive at all (core/hash.js absent): keep the old
    // behaviour rather than deriving from nothing.
    return randomHex128();
  }

  function getSalt (scope?: string): Promise<string> {
    if (scope && !isValidSaltScope(scope)) {
      return Promise.reject(new Error('Invalid salt scope'));
    }
    const key = saltKey(scope);
    if (cachedSalts.has(key)) return Promise.resolve(cachedSalts.get(key));
    if (inflightSalts.has(key)) return inflightSalts.get(key);

    const pending = (async () => {
      // GAP-79: a stored salt was the root of every identity and nothing ever
      // checked it. Measured accepted inputs: `'a'`, `'zzzz-not-hex'`, a 1 MB
      // string, `1234`, `{a:1}` (which collapses to `[object Object]`) and
      // `[{},{}]` - every one of them silently seeded a persona, two different
      // corruptions shared one identity root, and the 1 MB case folded a
      // megabyte per origin per realm. The salt is now required to be 32+ hex;
      // anything else is treated as absent so the regeneration path below
      // repairs it, and the first bad value per context is reported once.
      let corrupt = null;
      try {
        const existing = await readSalt(key);
        if (existing && isValidSalt(existing)) {
          cachedSalts.set(key, existing);
          // CORE-15: every insert trims, not just the change listener's.
          evictCache();
          return existing;
        }
        if (existing) {
          corrupt = existing;
          reportCorruptSalt(existing);
          logDebug("stored salt is not 32+ hex; repairing");
        }
      } catch (e) {
        logDebug("read failed, generating new salt", e);
        // Ignore read errors, will generate a fresh salt
      }
      // GAP-79: repairing needs a CSPRNG. A host without one (a unit harness)
      // cannot replace the value, and deriving from nothing would be worse than
      // deriving from the value that is there, so the stored value is kept as
      // the last resort rather than rejecting the load.
      const repairOrKeep = async (generate: () => Promise<string>): Promise<string> => {
        try {
          return await generate();
        } catch (e) {
          if (!corrupt) throw e;
          cachedSalts.set(key, corrupt);
          evictCache();
          return corrupt;
        }
      };
      if (scope) {
        // No stored value: derive instead of writing. A stored value is either a
        // legacy salt (an existing identity must not change) or an explicit
        // per-origin rotation, and both outrank the derivation.
        const derived = await repairOrKeep(async () => {
          const folded = await deriveScopedSalt(scope);
          if (folded) return folded;
          return createSalt(key);
        });
        if (derived) {
          cachedSalts.set(key, derived);
          evictCache();
          return derived;
        }
        return createSalt(key);
      }
      // The install-wide salt: one writer, so two frames cannot derive from two
      // different roots. The local generation below stays as the fallback for a
      // host with no worker (unit harnesses, a dead extension context).
      return repairOrKeep(async () => {
        const fromWorker = await requestWorkerSalt();
        if (fromWorker && isValidSalt(fromWorker)) {
          cachedSalts.set(key, fromWorker);
          evictCache();
          return fromWorker;
        }
        return createSalt(key);
      });
    })().finally(() => { inflightSalts.delete(key); });

    inflightSalts.set(key, pending);
    return pending;
  }

  // Cross-tab convergence (P0 1.5): the re-read in getSalt() closes the window
  // where two tabs race to create the first salt, but a tab that already cached
  // a value would keep it forever if another tab (or a rotation) replaced the
  // stored one. Adopting storage changes keeps one salt per origin, so the
  // "same (salt, origin, config) -> same values" contract holds across tabs.
  //
  // P0 (per-origin): this used to watch the single STORAGE_KEY only, so a
  // rotation that removed "ss_salt:<origin>" left every open tab advertising
  // the old salt until it was reloaded. Every key in the namespace is adopted
  // (and a removed one is dropped) now.
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        let touched = false;
        for (const key of Object.keys(changes)) {
          if (key !== STORAGE_KEY && key.indexOf(STORAGE_KEY + ':') !== 0) continue;
          const next = changes[key].newValue;
          const prev = cachedSalts.get(key);
          if (next === prev) continue; // no change; avoid spurious epoch bump
          if (next && isValidSalt(next)) {
            logDebug("stored salt changed; adopting", key);
            cachedSalts.set(key, next as string);
            evictCache();
          } else if (next) {
            // Round 6 (IMP-07): this adopted ANY truthy value. The read path
            // rejects a value that is not 32+ hex digits, but the listener did
            // not, so a write from the one-shot migrate, a hand-edited store or
            // a partially restored profile became the root of every seed: a
            // number or a short string seeded the persona, two different
            // corruptions collapsed onto one identity root, and nothing reached
            // ss_diagnostics - GAP-79 re-entered through the other door.
            logDebug("stored salt is unusable; dropping", key);
            cachedSalts.delete(key);
            reportCorruptSalt(next);
          } else {
            logDebug("stored salt removed", key);
            cachedSalts.delete(key);
          }
          touched = true;
        }
        if (touched && typeof globalThis.ssBumpSeedEpoch === 'function') globalThis.ssBumpSeedEpoch();
      });
    }
  } catch (e) {
    logDebug("onChanged listener unavailable", e);
  }

  globalThis.ssGetSalt = getSalt;
})();
