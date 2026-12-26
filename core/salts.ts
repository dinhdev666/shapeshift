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
    } catch (_) {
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
  //
  // IP-03: the upper bound is new. The rule was `32 or more`, so a 1 MB hex
  // string (or a 4096-digit hand edit) was a VALID salt: it was cached, folded
  // four times per origin per realm, and written into every diagnostic that
  // quotes it. 128 hex digits is 512 bits of salt - already far past the point
  // where more hex chars add anything - so anything longer is treated exactly
  // like a non-hex value: reported once and repaired by the worker.
  const HEX_SALT_RE = /^[0-9a-f]{32,128}$/i;
  let corruptSaltReported: string | null = null;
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
    try { label = String(value).slice(0, 80); } catch (_) { label = '(unstringifiable)'; }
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
        if (sent && typeof sent.then === 'function') {
          // IMPROVEMENTS-L4/L5: a refusal is a resolved promise, and the latch
          // above is set before the send - so release it when the worker says
          // the record was not stored, and the next corrupt salt is reported
          // again instead of being swallowed for the page's lifetime.
          sent.then(function (reply) {
            if (reply && reply.success === false) corruptSaltReported = null;
          }).catch(function () { });
        }
      }
    } catch (_) {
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
      const err = new Error('ShapeShift could not generate a salt: ' + ((e as any) && (e as any).message ? (e as any).message : String(e)));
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

  // BUG-13: a read failure is not evidence that the key is absent. Minting on
  // a transient error replaced a valid install salt (and every identity derived
  // from it) with a new one. Retry once, then fail the load; only a SUCCESSFUL
  // read that returns nothing (or an unusable value) may reach generation.
  const SALT_READ_ATTEMPTS = 2;
  let saltReadFailureWarned = false;
  function saltReadError (cause: unknown): Error {
    const detail = cause && (cause as { message?: string }).message
      ? (cause as { message?: string }).message : String(cause);
    const err = new Error('ShapeShift could not read the stored salt; refusing to mint a replacement: ' + detail);
    err.name = 'SsSaltReadError';
    if (!saltReadFailureWarned) {
      saltReadFailureWarned = true;
      try {
        console.warn('[shapeshift][salt] Could not read the stored salt; refusing to mint a replacement:', detail);
      } catch (_) { /* logging is best-effort */ }
    }
    return err;
  }

  // CORE-14b (install salt race): the per-origin salt is derived from the
  // install-wide salt, so the only value two frames can still disagree about is
  // the install salt itself - the first load after a fresh install had two
  // frames generate two different ones, and every other frame then derived from
  // whichever write it happened to read. The worker is the single writer for the
  // rest of this profile, so creation is delegated to it: it answers with the
  // value that is actually stored, and a second request can only see that value.
  //
  // IP-16: the request used to have NO timeout. A worker that was asleep, being
  // killed, or whose message port never opened left the promise pending for the
  // whole document: `await getSalt('')` never returned, so bootstrap never
  // installed a single hook and the page sat unprotected with no diagnostic and
  // no error - the exact silent failure this file exists to avoid. The request is
  // now abandoned after WORKER_SALT_TIMEOUT_MS and the caller falls back to the
  // local generation path. The timer is wall-clock only: it never feeds the
  // derivation, so it cannot move a seed.
  const WORKER_SALT_TIMEOUT_MS = 2000;
  function requestWorkerSalt (): Promise<string | null> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: string | null): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => {
        logDebug('worker salt request timed out', WORKER_SALT_TIMEOUT_MS);
        finish(null);
      }, WORKER_SALT_TIMEOUT_MS);
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
          finish(null);
          return;
        }
        chrome.runtime.sendMessage({ type: 'SS_GET_SALT' }, (response) => {
          const err = chrome.runtime && chrome.runtime.lastError;
          const answer = /** @type {{ success?: boolean, salt?: string } | null} */ (
            (response && typeof response === 'object' ? response : null) as { success?: boolean, salt?: string } | null
          );
          if (err || !answer || answer.success !== true || typeof answer.salt !== 'string' || !answer.salt) {
            logDebug('worker salt request failed', err || answer);
            finish(null);
            return;
          }
          logDebug('worker supplied the install salt');
          finish(answer.salt);
        });
      } catch (e) {
        logDebug("worker salt request threw", e);
        finish(null);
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
      // F03: fail-closed mode must not derive from an unpersisted salt, because
      // the next load would mint a different identity.
      if (globalThis.ssConfig && globalThis.ssConfig.failClosedOnStorageError === true) {
        const err = new Error('ShapeShift could not persist a new salt in fail-closed mode');
        err.name = 'SsSaltWriteError';
        throw err;
      }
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
    } catch (_) {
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
  //
  // IP-04: the fold used to be skipped entirely when core/hash.js had not run in
  // this realm, and the per-origin salt fell back to `randomHex128()`. That made
  // the salt a function of WHICH SCRIPTS LOADED rather than of (install salt,
  // origin): a frame that started before core/hash.js was evaluated derived a
  // CSPRNG value, wrote nothing, and reported a different device than its parent
  // for the same origin - the one-document/two-devices signal, reintroduced on
  // the cold path. The fold is four rounds of the same FNV-1a core/hash.js uses
  // (offset basis 0x811c9dc5, prime 0x01000193), inlined so the answer does not
  // depend on module load order. It is NOT the same function object, but it is
  // the same arithmetic, so the derived salt is identical either way.
  function inlineHashString (str: string): number {
    let h = 0x811c9dc5 >>> 0;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
      h >>>= 0;
    }
    return h >>> 0;
  }

  function foldHex (base: string, scope: string): string {
    const hashString = globalThis.ssHashString;
    const hash = typeof hashString === "function"
      ? hashString
      : inlineHashString;
    let out = "";
    for (let i = 0; i < 4; i++) {
      out += (hash(String(base) + ":" + scope + ":" + i) >>> 0).toString(16).padStart(8, "0");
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
    // IP-04: the fold is total now - it needs no module and no CSPRNG - so this
    // path always answers with a pure function of (install salt, scope).
    return foldHex(base, scope);
  }

  function getSalt (scope?: string): Promise<string> {
    if (scope && !isValidSaltScope(scope)) {
      return Promise.reject(new Error('Invalid salt scope'));
    }
    const key = saltKey(scope);
    // IP-15: a cache HIT must refresh recency. `Map` iterates in insertion order,
    // so a plain `set` on an existing key kept the ORIGINAL insertion position
    // and `evictCache()` threw out the oldest-INSERTED key - which, on a page
    // that keeps revisiting one origin while touching new ones, is the hot
    // origin. Delete + set moves the key to the newest position, so the cache is
    // a real LRU and the entry that survives is the one in use.
    if (cachedSalts.has(key)) {
      const hit = cachedSalts.get(key) as string;
      cachedSalts.delete(key);
      cachedSalts.set(key, hit);
      return Promise.resolve(hit);
    }
    if (inflightSalts.has(key)) return inflightSalts.get(key);

    const pending = (async () => {
      // GAP-79: a stored salt was the root of every identity and nothing ever
      // checked it. Measured accepted inputs: `'a'`, `'zzzz-not-hex'`, a 1 MB
      // string, `1234`, `{a:1}` (which collapses to `[object Object]`) and
      // `[{},{}]` - every one of them silently seeded a persona, two different
      // corruptions shared one identity root, and the 1 MB case folded a
      // megabyte per origin per realm. The salt is now required to be 32-128 hex;
      // anything else is treated as absent so the regeneration path below
      // repairs it, and the first bad value per context is reported once.
      let corrupt: string | null = null;
      let existing: string | null = null;
      let lastReadError: unknown = null;
      for (let attempt = 1; attempt <= SALT_READ_ATTEMPTS; attempt++) {
        try {
          existing = await readSalt(key);
          lastReadError = null;
          break;
        } catch (e) {
          lastReadError = e;
          logDebug("salt read failed", attempt, e);
        }
      }
      if (lastReadError !== null) {
        // BUG-13: do NOT fall through to createSalt(). A transient storage
        // error must fail this load rather than rotate the install identity.
        throw saltReadError(lastReadError);
      }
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
        for (const key of Object.keys(changes)) {
          if (key !== STORAGE_KEY && key.indexOf(STORAGE_KEY + ':') !== 0) continue;
          const next = changes[key].newValue;
          const prev = cachedSalts.get(key);
          if (next === prev) continue; // no change; avoid spurious epoch bump
          if (next && isValidSalt(next)) {
            logDebug("stored salt changed; adopting", key);
            // IP-15: adopt = use, so the key moves to the newest LRU position.
            cachedSalts.delete(key);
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
        }
        // BUG-13: every `ss_salt:<origin>` value is DERIVED from the install
        // salt, so a global salt change invalidates the whole scoped cache.
        // Without this a tab that kept an origin cached kept advertising the
        // previous identity until it reloaded, while a freshly opened tab used
        // the new fold - one profile, two devices for the same origin.
        if (Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) {
          for (const cachedKey of Array.from(cachedSalts.keys())) {
            if (cachedKey.indexOf(STORAGE_KEY + ':') === 0) cachedSalts.delete(cachedKey);
          }
          for (const inflightKey of Array.from(inflightSalts.keys())) {
            if (inflightKey.indexOf(STORAGE_KEY + ':') === 0) inflightSalts.delete(inflightKey);
          }
        }
      });
    }
  } catch (e) {
    logDebug("onChanged listener unavailable", e);
  }

  globalThis.ssGetSalt = getSalt;
})();
