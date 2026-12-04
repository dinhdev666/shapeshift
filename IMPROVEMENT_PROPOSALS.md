# Improvement proposals — round 2

This file is the working list for the next improvement round. It was produced by a
full read-only audit of `core/`, `content/`, `background/`, `popup/`, `options/`,
`scripts/`, `tests/e2e/`, `.github/workflows/` and every root document, on top of a
green baseline:

```
pnpm test         PASS - 1973/1973 tests passed
pnpm run lint     PASS - 164/164 checks passed (lint mode) + ESLint + Prettier
pnpm run typecheck  clean (runtime, scripts and e2e projects)
pnpm run bench    PASS - benchmark completed
pnpm run build    PASS - dist/ packaged
pnpm run test:e2e PASS - 31 passed (Playwright + axe)
```

So nothing below is a red build. Every item is a defect the gate cannot see, a
missing optimisation, or a gap worth closing. Each entry names the file and line,
quotes the offending code, and states the minimal fix, so the implementation round
can work straight down the list.

Severity legend:

- **bug** — the shipped behaviour is wrong or contradicts a documented rule.
- **improvement** — correct today, fragile or wasteful tomorrow.
- **feature** — a capability that is missing.
- **doc-diff** — a document that no longer matches the code.

Item ids are stable (`IP-nn`) so the implementation round and the pinning tests can
refer to them.

---

## 1. `core/` — engine, salts, persona, antibot

### IP-01 bug — the challenge-path rule matches a substring anywhere in the path

`core/antibot.ts:130`

```ts
    if (path.indexOf(CHALLENGE_PATH_PREFIX) !== -1) {
```

`CHALLENGE_PATH_PREFIX` is `'/cdn-cgi/'` (`core/antibot.ts:62`) and the test is a
substring search, so any path that merely contains it matches. A site that serves
its own bundle from `/assets/cdn-cgi/app.js` — the slash after `assets` plus the
trailing slash spell `/cdn-cgi/` — is classified `challenge-path` and installs **no
hooks at all**: silently unprotected, with no diagnostic. Only the challenge platform
owns that path, and only at the root.

**Fix:** anchor the rule at position 0:

```ts
    if (path.indexOf(CHALLENGE_PATH_PREFIX) === 0) {
```

**Pin:** `scripts/tests/antibot.ts` — `https://site.test/assets/cdn-cgi/app.js` is
not a challenge;
`https://site.test/cdn-cgi/challenge-platform/x/orchestrate/x.js` is.

### IP-02 bug — `funcaptcha.com` is guarded at runtime but injected by the manifest

`manifest.json:46-57` and `manifest.json:98-109` list 10 `exclude_matches` hosts;
`core/antibot.ts:30-43` (`WIDGET_HOSTS`) lists 12. `"funcaptcha.com"` is in the
runtime guard and absent from both manifest arrays, so `core/*.js`,
`content/worker_shim.js` and `content/page_world_injector.js` are all injected
into an Arkose/FunCaptcha frame — the one frame the antibot module exists to
leave alone.

**Fix:** add `"*://*.funcaptcha.com/*"` to both `exclude_matches` arrays, and
assert list parity in `scripts/tests/antibot.ts` so the two lists cannot drift
again.

### IP-03 bug — the salt pattern has no upper bound

`core/salts.ts:45`

```ts
  const HEX_SALT_RE = /^[0-9a-f]{32,}$/i;
```

The comment at `core/salts.ts:39-44` claims an oversized stored value is
rejected. A 1 MB *hex* string passes, and `foldHex` then folds it four times per
origin per realm.

**Fix:** bound the pattern: `/^[0-9a-f]{32,128}$/i`.
**Pin:** `scripts/tests/config.ts` or `worker-state.ts` — a 129-digit salt is
`corruptSalt`, a 128-digit one is adopted.

### IP-04 bug — a missing hash function makes each realm invent its own salt

`core/salts.ts:300`

```ts
    return randomHex128();
```

This is the per-origin fallback when `globalThis.ssHashString` is absent. Two
frames of one document then derive different personas — a determinism break
inside a seed path (`AGENTS.md` §3 rule 3).

**Fix:** inline a 4-round FNV-1a fold as the fallback (or reject the scope and
report a bootstrap failure) instead of inventing entropy.

### IP-05 bug — the origin-override path does not truncate integer keys

`core/config.ts:735`

```ts
      out[key] = b ? Math.min(Math.max(value, b[0]), b[1]) : value;
```

The global path truncates through `CONFIG_INTEGER_KEYS` (`core/config.ts:343`);
the per-origin `noiseOverrides` path only clamps, so
`noiseOverrides.kdfIterations = 1000.7` survives normalisation and is truncated
later by accident inside `ssClampIterations`. Two paths, two results.

**Fix:** truncate when `CONFIG_INTEGER_KEYS[key]` is true, exactly as `clampInto`
does.
**Pin:** `scripts/tests/config.ts` — an override of `1000.7` normalises to an
integer on both paths.

### IP-06 bug — the persona's country is read off the first locale that lists a zone

`core/persona.ts:221`

```ts
    const locales = ZONE_LOCALES[zoneKey(zone) as string];
```

`ZONE_LOCALES` is built in `LOCALE_ZONES` declaration order
(`core/persona.ts:193-204`), and `zoneCountry()` returns the region of the
**first** locale in that list. `en-GB` (`core/persona.ts:95-100`) lists 14
non-UK zones, so `Asia/Singapore → GB`, `Asia/Hong_Kong → GB`,
`Asia/Bangkok → GB`, `Asia/Dubai → GB`, `Asia/Karachi → GB`,
`Africa/Lagos → GB`, `America/Santiago → AR`, `Pacific/Pago_Pago → US`. The
ORACLE-22 same-country pool (`core/persona.ts:725`, `:741`) therefore compares
the wrong country: a Hong Kong host can be handed `Asia/Singapore`. That is
exactly the zone/IP contradiction the module exists to prevent.

**Fix:** derive the country from the zone's own territory (an explicit
`ZONE_COUNTRY` map), or intersect every locale's region and return `null` when
ambiguous so the caller falls back to the signature-only pool.
**Pin:** `scripts/tests/persona.ts` — `zoneCountry('Asia/Singapore') === 'SG'`
and the same-country pool for a `SG` host contains no `GB` zone.

### IP-07 bug — the advertised Chrome version can be newer than the browser

`core/chrome-versions.ts:99`

```ts
      return Number(v.split('.')[0]) >= hostMajor;
```

The table floor is `144.0.7559.135` while `manifest.json:10` allows
`"minimum_chrome_version": "121"`, so a host on 121–143 is advertised a build up
to 23 majors newer than the browser actually running — a version/feature
contradiction on the default install, not an edge case.

**Fix:** prefer `<= hostMajor` (never claim a future build) and fall back to the
newest entry only when the host is older than the whole table.

### IP-08 bug — the timing slider reports a magnitude it never applies

`core/timing.ts:55`

```ts
    const iterations = Math.floor(prng() * 32);
```

`jitterMs` is clamped at `core/timing.ts:39` and published through
`jitterMagnitude()` (`:46`), but the delay loop ignores it: every non-zero
slider value produces the identical distribution. The Options control is a 0/1
switch that claims a magnitude.

**Fix:** scale the loop by the magnitude
(`Math.floor(prng() * (1 + jitterMs * 16))`), or drop the magnitude plumbing and
make the control an explicit toggle.

### IP-09 improvement — the derived seed is 32 bits

`core/hash.ts:99`

```ts
  return seed >>> 0;
```

The whole identity is 32 bits and the "PBKDF2-style" loop (`core/hash.ts:96`)
iterates a 32-bit FNV chain, so the rounds add no entropy: cross-origin
collisions run at ~1.2 % by 10 k origins.

**Fix:** return two independent folds (64-bit seed) and feed both halves to
`ssCreatePRNG`.

### IP-10 improvement — `kdfIterations` is unbounded in practice

`core/hash.ts:64` `const MAX_ITERATIONS = 200000;` with the per-round string
build at `:96`: a stored `kdfIterations: 200000` costs 200 k concatenations and
folds per frame per origin at `document_start`.

**Fix:** cap at ~10 000 and memoise the derived seed per `(salt, origin)` in the
realm.

### IP-11 improvement — the antibot widget list misses reCAPTCHA's own frame hosts

`core/antibot.ts:30`

```ts
  const WIDGET_HOSTS: string[] = [
```

`recaptcha.google.com` and `www.google.com` (the `/recaptcha/api2/anchor` frame)
are not covered by `recaptcha.net`, and `altcha.org` is absent entirely.

**Fix:** add the missing hosts, path-scoping `www.google.com` to
`/recaptcha/`.

### IP-12 improvement — an ordinary site's Turnstile widget disables protection

`core/antibot.ts:54-58` — `'.cf-turnstile'` and
`'[name="cf-turnstile-response"]'` match a normal login page that embeds
Turnstile, so the whole document runs unprotected.

**Fix:** require `#challenge-form` / `#challenge-stage` / the orchestrate script
for the markup verdict; keep the widget selectors for frame hosts only.

### IP-13 improvement — a stored preset can never re-apply

`core/config.ts:202`

```ts
      if (Object.prototype.hasOwnProperty.call(out, pk)) continue;
```

`options/options.ts` persists the whole merged config, so every preset key is an
own property by the time the config is read back and the preset branch never
fires. `profile` is a label; re-applying a preset after the first save is a
no-op.

**Fix:** apply the preset first and overlay the stored keys on top, or keep
presets purely in the UI and drop the branch.

### IP-14 improvement — `ssConfigVersion` has no validation branch

`core/config.ts:658` `valid[key] = v;` — the key is in `knownKeys`
(`core/config.ts:564`) but has no `defaults` entry, so a stored object, array or
string is persisted and re-migrated on every load.

**Fix:** add an integer branch that drops and re-stamps a non-positive-integer
value.

### IP-15 improvement — the salt cache evicts FIFO, not LRU

`core/salts.ts:23`

```ts
  const firstKey = cachedSalts.keys().next().value as string;
```

A cache hit does not refresh insertion order, so the hottest origin is an
eviction candidate while cold ones stay resident.

**Fix:** `delete` then `set` on a hit.

### IP-16 improvement — the worker salt request has no timeout

`core/salts.ts:182` `const requestWorkerSalt = (scope?: string): Promise<string> => {`
— if the worker never answers (dead worker, no `lastError`), `bootstrap` awaits
forever and the page runs fully unprotected with no diagnostic.

**Fix:** reject after ~2 s and fall through to the existing failure path.

### IP-17 improvement — `isPatched` can throw on a revoked Proxy

`core/stealth.ts:13`

```ts
function isPatched(obj: any): boolean {
```

`any` leak, and `obj[patchedMarker]` throws for a revoked Proxy, turning a hook
guard into an install failure.

**Fix:** `obj: object` and wrap the symbol read in `try/catch`.

### IP-18 improvement — the manifest links incognito and normal browsing

`manifest.json` has no `"incognito"` key, so MV3 defaults to `spanning` and the
same `ss_salt` is used in both contexts, linking them.

**Fix:** add `"incognito": "not_allowed"` (or `"split"`) and state the choice in
`PRIVACY.md`.

### IP-19 improvement — command descriptions are not localisable

`manifest.json:125` and `:131` hardcode English `description` strings while
`name`/`description` elsewhere use `__MSG_*__` tokens.

**Fix:** add the two catalog keys and reference them.

### IP-20 improvement — the extension CSP has no `base-uri`/`form-action` fallback

`manifest.json:137`

```json
    "extension_pages": "script-src 'self'; object-src 'self'; style-src 'self'"
```

`"web_accessible_resources": []` (`:135`) is a no-op key.

**Fix:** `"script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'self'"`
and drop the empty array.

### IP-21 improvement — ambient declarations are wider/narrower than the code

`core/global-types.d.ts:45` declares `ssBumpSeedEpoch: () => void` while
`core/hash.ts:202` returns a number; `ssStealth.isPatched` is `any` in the
implementation; `ssAntiBot.detect` (`:173`) is called with possibly-null
arguments (`core/antibot.ts:148`).

**Fix:** `() => number`, `(target: unknown) => boolean`,
`(win: Window | null | undefined, doc: Document | null | undefined)`.

---

## 2. `content/` — hooks and the two worlds

### IP-22 bug — the ISOLATED battery proxy still has both defects MAIN fixed

`content/hooks_sensors.ts:103-111`

```ts
          get (target, prop, receiver) {
            …
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
```

`receiver` is the Proxy, so any name outside `level` / `chargingTime` /
`dischargingTime` reaches a `BatteryManager.prototype` accessor with `this` set
to the Proxy and throws `TypeError: Illegal invocation`; the fresh `.bind` per
read also makes `battery.addEventListener === battery.addEventListener` false.
MAIN fixed both at `content/page_world_injector.ts:4476-4487` (`Reflect.get(target, prop, target)`
plus a `boundMembers` Map). The ISOLATED mirror — the copy the Options self-test
and Diagnostics sample — was left behind.

**Fix:** mirror MAIN: forward against `target`, cache bound members in a `Map`.

### IP-23 bug — `maxTouchPoints` disagrees between the two worlds

`content/page_world_injector.ts:5080`

```ts
        const spoofedTouch = persona.mobile ? (persona.os === 'windows' ? 10 : 5) : 0;
```

`content/hooks_touch.ts:56`

```ts
    const spoofedMaxTouchPoints = personaRecord ? (personaRecord.mobile ? 5 : 0) : 0;
```

A Windows mobile persona reads 10 in the page and 5 in the ISOLATED world, and
`sampleTouch()` (`content/test_fingerprint.ts:137`) folds the ISOLATED 5 into the
composite digest — the self-test then describes a device the page never sees.

**Fix:** put the derivation on the persona record in `core/persona.ts` and read
that field in both worlds.

### IP-24 bug — the `MediaQueryList` proxy allocates a bound member per read

`content/page_world_injector.ts:5052-5053`

```ts
          const v = target[prop];
          return typeof v === 'function' ? v.bind(target) : v;
```

The comment at `:5013-5021` states "A member read therefore allocates nothing",
but only the four listed members are hoisted. `m.constructor === m.constructor`
is false and `String(m.constructor)` prints `bound …`. Every other proxy in the
file caches (`:4001`, `:4477`, `:5348`).

**Fix:** a per-proxy `Map` keyed on `prop`.

### IP-25 bug — `RTCStatsReport.forEach` drops the third callback argument

`content/page_world_injector.ts:3985-3989`

```ts
            const statsForEach = function forEach (callback, thisArg) {
              return report.forEach(function (value, key) {
                return callback.call(thisArg, maskStatsEntry(value), key);
              });
            };
```

Native `forEach` passes `(value, key, report)`; the standard third-argument idiom
receives `undefined`.

**Fix:** hoist the proxy into a `let` declared before the member closures and pass
it as the third argument.

### IP-26 bug — `toBlob` and `convertToBlob` do not count a canvas read

`content/page_world_injector.ts:1764` and `:1844`

```ts
        HTMLCanvasElement.prototype.toBlob = function (_callback) {
```

```ts
          offscreenCanvasProto.convertToBlob = function () {
```

`toDataURL` does count (`:1748` `bumpStat('canvasReads');`) and GAP-84 states the
rule — "an export IS a canvas read". A page that fingerprints with `toBlob()`
alone reports zero `canvasReads` while the popup claims the surface is protected.

**Fix:** `bumpStat('canvasReads');` as the first statement of both wrappers.

### IP-27 bug — the MAIN stat buffer discards its batch when the post fails

`content/page_world_injector.ts:494-509`

```ts
      statBuffer.clear();
      try {
        ssPort.postMessage({
```

The clear happens before the post, so a null or neutered port loses the counts for
good. `content/stats_tracker.ts:151-160` implements the opposite rule — "nothing is
subtracted unless the send actually settled".

**Fix:** post inside the `try` and clear only after a successful send.

### IP-28 improvement — `defineNavMethod` hard-codes `enumerable: true`

`content/hooks_sensors.ts:52`

```ts
          value: fn, writable: true, enumerable: true, configurable: true
```

`AGENTS.md` §3 rule 5 requires `nativeEnumerable(obj, prop)`; the sibling files
do this correctly (`content/hooks_useragent.ts:40`, `content/hooks_touch.ts:110`,
`content/page_world_injector.ts:578`). Correct for today's four
`Navigator.prototype` methods, silently wrong for the first one that is not.

**Fix:** `enumerable: protoDescriptor ? protoDescriptor.enumerable : false`.

### IP-29 improvement — the navigator fallback invents an own data property

`content/hooks_sensors.ts:56-58` (and `content/hooks_navigator.ts:83-93`) define
the method on the `navigator` instance when the prototype refuses. A real Chromium
keeps `Object.getOwnPropertyNames(navigator)` empty and every member an accessor on
`Navigator.prototype`.

**Fix:** keep the fallback but report it through `ssHookWrap`'s failure channel so
Diagnostics names the surface as degraded rather than installed.

### IP-30 improvement — both `getImageData` patches drop the fifth `options` argument

`content/page_world_injector.ts:1646` and `:1797`

```ts
        CanvasRenderingContext2D.prototype.getImageData = function(x, y, w, h) {
```

`getImageData(sx, sy, sw, sh, { colorSpace: 'display-p3' })` is legal and the
result's `colorSpace` reflects the request; the wrappers forward four positional
arguments only. Declared arity must stay 4, so read `arguments[4]`.

**Fix:** read `arguments[4]` and thread it into the hoisted original in both
wrappers.

### IP-31 improvement — `hooks_fonts.ts` still installs `check` on the instance

`content/hooks_fonts.ts:196`

```ts
        document.fonts.check = function (font) {
```

MAIN fixed this exact issue and documented it at
`content/page_world_injector.ts:6249` (BUG-07). The ISOLATED copy leaves an own
enumerable property where a real Chrome reports none.

**Fix:** define on `Object.getPrototypeOf(document.fonts)` with `enumerable`
copied from the descriptor, falling back to the instance only if that throws.

### IP-32 improvement — the WebRTC device proxy allocates a bound method per read

`content/hooks_webrtc.ts:399`

```ts
                  return typeof value === 'function' ? value.bind(target) : value;
```

Same class as IP-24; the `Reflect.get(target, prop, target)` above it is already
correct.

**Fix:** per-proxy `Map` cache, as at `content/page_world_injector.ts:4477`.

### IP-33 improvement — `mainWorldPatches` guards 3 of ~40 patch sites

`content/page_world_injector.ts:366` `const mainWorldPatches = new WeakSet();` is
consulted only at `:1864`, `:4136` and `:4166`, while the comments at `:347` and
`:7080` concede the permanent install latches are the real guard. A second copy of
the file in one realm still double-wraps canvas, audio, WebGL, `Date` and `Intl`.

**Fix:** either drop the WeakSet and document the latches as the only guard, or
route every prototype patch through one helper that consults it.

### IP-34 improvement — the persona record is duplicated between the engine and the injector

`content/page_world_injector.ts:902-1461` restates the whole persona table and
`createPersona` that `core/persona.ts` already publishes, because the MAIN world
cannot read ISOLATED globals. `scripts/tests/persona.ts` pins the copies, so drift
fails the build — but the coupling is a test, not a structure, and IP-23 is what
that looks like when a *derived* field is added to one side only.

**Fix:** have the worker shim carry the persona record into the MAIN world so the
injector consumes one source.

### IP-35 improvement — the WebRTC mode and codec/font tables are duplicated across worlds

`content/page_world_injector.ts:238` `function effectiveWebrtcMode(group) {` also
exists in `content/hooks_webrtc.ts`; the codec records, font table and
`CONNECTION_PROFILES` are restated between `content/page_world_injector.ts:4655`
and `content/hooks_sensors.ts`.

**Fix:** move the shared tables into a `core/` module, as `core/persona.ts` is the
precedent.

### IP-36 improvement — the production self-test samples nothing and logs a Before/After pair

`content/content_main.ts:77`

```ts
    const sampler = env.config?.debug ? runTest : async () => 0;
```

`:203` then logs `Before: ${before} After: ${after}`, which outside debug always
prints `Before: 0 After: 0`, while `runTest` and its seventeen samplers are parsed
on every page load for a path that never runs.

**Fix:** skip the sampler pair when `debug` is off and log only inside the debug
branch.

### IP-37 improvement — the self-test's fallback hash degrades to a length count

`content/test_fingerprint.ts:3`

```ts
  const hash = globalThis.ssHashString || (s => s.length);
```

Every surface digest becomes `s.length` in hex, the composite still looks like a
digest, and `warnings` stays empty — the report claims coverage it cannot have.

**Fix:** push a warning and mark the report degraded when the fallback is taken.

### IP-38 improvement — the opaque-frame handshake accepts any ancestor origin

`content/page_world_injector.ts:229-240` widens `acceptedOrigins` to
`[location.origin, ...location.ancestorOrigins]` for an opaque origin, while
`content/stats_tracker.ts:353` keeps the strict
`event.origin !== location.origin` comparison, so MAIN stats are dropped in exactly
those frames.

**Fix:** compare against `location.origin` or the single inherited origin
`bootstrap.ts` used, and align both ingress checks.

### IP-39 improvement — the bootstrap failure path recomputes the scope it had

`content/bootstrap.ts:629`

```ts
      reportBootstrapFailure(e, resolveScope());
```

`resolveScope()` already ran at the top of the same `try`, and the failure may
itself have been a scope-resolution throw, so the report can name a different
bucket than the one that failed.

**Fix:** hoist the resolved scope before the `try` and pass that.

---

## 3. `background/`, `popup/`, `options/`

### IP-40 bug — the `waitUntil` lifetime guard is unreachable

`background/service-worker.ts:41`

```ts
  if (event && typeof event.waitUntil === 'function') return event.waitUntil(guarded);
```

All three call sites pass the listener *payload*, never the `Event`: `args[0]` at
`:119` is an `InstallDetails`, `args[0]` at `:127` is `undefined` (`onStartup`
declares no argument), and `alarm` at `:2015` is an `Alarm`. None has `waitUntil`,
so the branch never runs and the comment at `:19-21` is false. A rotation or
salt-guard sweep can still be evicted mid-flight — the failure IMP-07 claims to
fix.

**Fix:** delete the third parameter, the branch and the comment; rely on the
pending `chrome.*` call (or an explicit keepalive) and document that MV3 offers no
`waitUntil` on these events.

### IP-41 bug — the rotation interval silently doubles

`background/service-worker.ts:1881`

```ts
    if (timeSinceRotation >= intervalMs) {
```

`:2004` arms the alarm with `periodInMinutes` equal to the configured interval,
while `lastRotation` is written a few milliseconds *after* the alarm fires. At the
next fire `timeSinceRotation` is `interval − δ`, so the check skips and the
following fire — `2 × interval` — rotates. The default 24 h becomes 48 h.

**Fix:** arm at half the interval (`Math.max(1, Math.round(shortestHours * 30))`),
or compare with a tolerance, or re-arm with `delayInMinutes` after each rotation.
**Pin:** `scripts/tests/rotation.ts` — two consecutive fires inside one interval
plus δ rotate exactly once.

### IP-42 bug — the popup renders a failed read as "0 sites, 0 signals, 0 rotations"

`popup/popup.ts:547-556` — `loadStats()` never inspects `lastStorageError`, and
`main()` awaits it at `:881` *after* the `readFailed` branch painted
`setHeroUnavailable()`. The popup shows "Status unavailable" above a stat strip
reading `0 / 0 / 0`.

**Fix:** return early from `loadStats()` when `lastStorageError` is set, leaving
the placeholders (or painting `—`).

### IP-43 bug — the Sites panes assert full protection after a failed read

`options/options.ts:2133` and `:2376`

```ts
  const store = (await get(['ss_site_settings'])).ss_site_settings || {};
```

Neither `renderSites()` nor `renderOverrides()` checks `lastReadError`, so a failed
read renders "Protection is active on every site." and "No per-origin overrides
set." — assertions about state the page failed to read, in the pane the user opens
to fix a pause.

**Fix:** append an error row naming the failure and return.

### IP-44 bug — imported origins are keyed non-canonically

`options/options.ts:1615`

```ts
    if (typeof origin !== 'string' || !/^https?:\/\/[^\/]+$/i.test(origin)) continue;
```

The worker canonicalises through `normalizeOrigin()` (`service-worker.ts:1509`),
while this regex accepts `https://EXAMPLE.com`, `https://host:443` and
`https://user@host`, so a restored backup writes `ss_site_settings` keys no runtime
lookup ever hits.

**Fix:** canonicalise with `new URL(origin).origin` (http/https only) before
storing.

### IP-45 bug — `main()` runs with no rejection handler

`popup/popup.ts:888` and `options/options.ts:3451`

```ts
  main();
```

A throw before the first paint leaves the static placeholder document in place with
an unhandled rejection in a console nobody has open.

**Fix:** `main().catch(...)` that logs and toasts the failure in both files.

### IP-46 improvement — `SS_TAB_READY` is not tied to the channel lifetime

`background/service-worker.ts:393`

```ts
      handleTabReady(sender && sender.tab ? sender.tab.id : undefined, message.generation).catch(() => {});
```

The branch returns `false` immediately, so nothing holds the worker open for the
`session.set` that stamps the tab; `isTabStale()` (`:2663`) returns `false` for an
unstamped tab and the document keeps its pre-rotation identity.

**Fix:** answer through `respond(...)` and `return true;`.

### IP-47 improvement — an unknown message type closes the channel with no answer

`background/service-worker.ts:555` `return false;` produces
`chrome.runtime.lastError: "The message port closed before a response was received."`,
which `popup.ts:191` treats as a dead worker and answers with a page-local
whole-map write — the documented last resort, triggered by a name mismatch.

**Fix:** `sendResponse({ success: false, error: 'unknown message type', code: 'unknown-type' });`.

### IP-48 improvement — `respond()` has no timeout

`background/service-worker.ts:93` `function respond (promise, sendResponse, label, ok) {`
— a promise that never settles leaves the popup awaiting forever with the control
disabled.

**Fix:** race against a ~5 s timer answering
`{ success: false, error: 'worker timeout', code: 'worker-timeout' }`.

### IP-49 improvement — the UIs write worker-owned rotation state outside the queue

`popup/popup.ts:341` and `options/options.ts:667`

```ts
  const rotation = (await storageGet(['ss_rotation_info'])).ss_rotation_info || {};
```

`AGENTS.md` §6 assigns `ss_rotation_info` and `ss_salt_generation` to the worker so
two rotations cannot lose an increment; the dead-channel fallback in both UIs does a
read-modify-write of both keys.

**Fix:** give the fallback one worker round trip (`ROTATE_NOW` with a
`localOnly: true` flag handled inside `enqueueRotation`), or drop the
counter/generation writes and keep the salt wipe plus reload.

### IP-50 improvement — the popup reads the whole store to find salt keys

`popup/popup.ts:331`

```ts
  const allSalts = await chrome.storage.local.get(null);
```

This is the pattern IMP-46 removed from the worker: config, stats and the whole
site-settings map are pulled into the popup to keep two or three `ss_salt*` keys.

**Fix:** read `['ss_salt']` plus `'ss_salt:' + origin` for the origins the popup
already knows.

### IP-51 improvement — the popup's static first paint claims 100 % protection

`popup/popup.html:24-25`

```html
<span class="hero-score" id="heroScore" role="img" aria-label="100 percent of surfaces on">100</span>
```

Together with "Protection active" and "Fingerprint is being shaped", the popup
asserts full coverage before the two awaited reads return, and a screen reader
announces "100 percent of surfaces on" first.

**Fix:** ship neutral placeholders (`—`, `Checking…`,
`aria-label="Surface coverage"`), or set `aria-busy="true"` on the hero card and
clear it in `setHero`/`setHeroUnavailable`.

### IP-52 improvement — the i18n catalog is wired to the manifest only

`_locales/en/messages.json` resolves the three `__MSG_*__` manifest tokens, but no
UI string goes through `chrome.i18n.getMessage`; every label in
`popup/popup.html` and `options/options.html` is hard-coded, so `default_locale`
implies a capability the product does not have.

**Fix:** route user-facing copy through `chrome.i18n.getMessage` with catalog keys,
or drop `default_locale`/`__MSG_*__` and state English-only in `AGENTS.md` §5.

### IP-53 improvement — the pane nav is not a tablist

`options/options.html:39`

```html
        <button type="button" class="nav-item active" data-panel="overview" aria-current="page">…
```

The seven buttons carry no `role="tablist"`/`role="tab"`, no `aria-controls`, no
`id` linkage to the `<section class="panel">` elements (hidden with `display:none`
only, `options/options.css:205`), and the handler at `options/options.ts:2985`
implements no Left/Right/Home/End navigation.

**Fix:** add the roles, `aria-controls`/`id`/`aria-labelledby`, and a `keydown`
handler that moves focus with the arrow keys.

### IP-54 improvement — `total()` and `add()` are the same function

`background/service-worker.ts:1411-1415` is byte-identical to `total()` at `:1411`.

**Fix:** delete `add` and use `total` for both operands.

### IP-55 improvement — palette hex and the ring constant live outside the token layer

`popup/popup.html:11` (and `:15`, plus `options/options.html`)

```html
<stop offset="0" stop-color="#5eead4"/><stop offset=".52" stop-color="#818cf8"/><stop offset="1" stop-color="#c084fc"/>
```

`--ring-circumference: 251.3` is declared independently in `popup/popup.css:70` and
`options/options.css:70` while `core/config-schema.ts:346` publishes
`ssRingCircumference = 251.3`.

**Fix:** add `--ring-teal/--ring-indigo/--ring-violet` and reference them as
`stop-color="var(--ring-teal)"`; set `stroke-dasharray` from
`globalThis.ssRingCircumference` (or drop the CSS copy and set both from JS).

---

## 4. `scripts/`, CI and docs

### IP-56 bug — `--out <source dir>` deletes the repository's sources

`scripts/build.ts:53-55`

```ts
export function isDeletableOut (out, root, build) {
  return out !== root && out !== build;
}
```

`isSafeOutName` only rejects `''`, `.`, `./`, `..`, absolute and drive-letter
paths, so `--out core`, `--out scripts`, `--out tests`, `--out .github` and
`--out images` pass both guards and reach
`rmSync(OUT, { recursive: true, force: true })` (`:95`). `build/` survives, the
copy succeeds, and the gate goes green against a repository whose TypeScript
sources are gone.

**Fix:** refuse any `outName` that resolves to an existing directory other than
`dist` (compare the source roots), and extend `refusedOuts` in
`scripts/tests/meta.ts` with `'core'`, `'scripts'`, `'.github'`.

### IP-57 bug — the compiler's recursive delete is unguarded

`scripts/lib/emit.ts:182`

```ts
  if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
```

`compileRuntime({ outDir })` accepts any path, so the protection `build.ts` applies
to its own `OUT` is bypassed by design: `compileRuntime({ outDir: ROOT })` erases
the checkout.

**Fix:** hoist `isSafeOutName`/`isDeletableOut` into a shared module and apply them
to `outDir` here so both callers share one guard.

### IP-58 bug — the gate passes on a stale `build/`

`scripts/verify.ts` has no `mtimeMs` comparison; the only staleness test in the
repository is `scripts/bench.ts:112-127`. `AGENTS.md` §7 says a bare
`scripts/verify.ts` "needs a `build/` tree and says so if one is missing" — it says
so only when missing. Edit a hook, skip the compile, and ~1000 source-text pins are
checked against the previous emission while the banner reads PASS. The `dist/`
freshness check (`:3749`) compares dist to build, not build to source.

**Fix:** export a shared `staleBuildFiles()` and `fail()` in verify's runtime-tree
section when it returns entries.

### IP-59 bug — the a11y render wait can never fail

`tests/e2e/a11y.spec.ts:128-134`

```ts
      await page
        .waitForFunction(
          () =>
            document.querySelectorAll('#groupSurfaces [data-key]').length > 0,
          { timeout: 10000 }
        )
        .catch(() => {});
```

The comment above calls the wait "the real 'this panel rendered' signal", but the
`catch` discards the timeout, so a panel that never renders is audited empty and
passes — the exact blindness GATE-08 was written to remove.

**Fix:** delete `.catch(() => {})`; where a panel legitimately has no rows, assert
that explicitly.

### IP-60 bug — a test that passes with the canvas hook deleted

`tests/e2e/extension.spec.ts:116-122`

```ts
  test('patched methods keep a native toString shape', async ({ page }) => {
    await openOrigin(page, 'https://to-string.test');
    const toStringResult = await page.evaluate(() => {
      const current = HTMLCanvasElement.prototype.toDataURL;
      return (current.toString() || '').includes('[native code]');
    });
    expect(toStringResult).toBe(true);
```

An unpatched `toDataURL` also stringifies to `[native code]`, so removing the canvas
patch leaves this green — the criticism the file's own GATE-12 header makes of the
old UA test.

**Fix:** take a baseline with the origin paused (the pattern
`tests/e2e/surfaces.spec.ts` uses) and assert the patched value differs, or assert
the specific spoofed behaviour.

### IP-61 improvement — the legality assertion is silently skipped

`tests/e2e/surfaces.spec.ts:210` `if (supported) {` — when
`Intl.supportedValuesOf` is absent the "zone is a real IANA name" assertion is
dropped with no skip marker, so a zone the regex accepts (`Foo/Bar`) ships.

**Fix:** assert `supported` is not null before the guard (the manifest targets
Chromium 121+, where it always exists).

### IP-62 improvement — CI actions are pinned by mutable tag

`.github/workflows/ci.yml:64,73,76,140,162,167,170,189,212` and
`commit-lint.yml:46,55,58`

```yaml
      - uses: actions/checkout@v4
```

A retagged upstream release executes in CI with `contents: read` and the pnpm store.

**Fix:** pin each action to a full commit SHA with a trailing `# vX.Y.Z` comment and
add a Dependabot `github-actions` entry to keep them current.

### IP-63 improvement — unquoted expansion in the commit-lint step

`.github/workflows/commit-lint.yml:178`

```yaml
        run: node --import tsx scripts/commit-msg.ts $ARGS
```

Word splitting is intended; globbing is not, so a range argument matching a filename
is expanded before `commit-msg.ts` sees it.

**Fix:** pass the argument through an array/quoted form rather than a bare `$ARGS`.

### IP-64 doc-diff — BUILD.md's suite list is missing `hooks-shapes`

`BUILD.md:236-239` enumerates 17 suites (`antibot`, `audio`, `commits`, `config`,
`determinism`, `hooks-detection`, `hooks-mirrors`, `mainworld`, `meta`, `options`,
`persona`, `rotation`, `selftest`, `sensors`, `stats`, `ui-contract`,
`worker-state`); `scripts/tests/` holds 18 and `EXPECTED_SUITES`
(`scripts/test.ts:1788-1792`) pins 18, including `hooks-shapes`. The paragraph
immediately claims the set is pinned by name — true of the gate, false of the doc.

**Fix:** add `hooks-shapes`, or replace the enumeration with a pointer to
`EXPECTED_SUITES`.

### IP-65 doc-diff — README quotes a console line no source prints

`README.md:296`

```
[shapeshift][page][timezone] Real offset: 480 Spoofed zone: America/Vancouver
```

No source file contains `Real offset`; the timezone hook logs
`content/hooks_timezone.ts:70`

```ts
    log(`[shapeshift][timezone] Spoofed timezone: ${spoofedTimezone}`);
```

The other three lines in the block are real (`core/config.ts:983`,
`content/page_world_injector.ts:1915`, `:1979`).

**Fix:** replace the line with the real string and add the block to the gate so a
renamed log line fails the build.

### IP-66 improvement — CHANGELOG quotes an assertion count nothing computes

`CHANGELOG.md:41` "the 1652 unit assertions" — nothing computes or checks the
number, every suite addition makes it wrong, and `ARCHITECTURE.md` §10 already
forbids this class of number.

**Fix:** drop the numeral.

### IP-67 improvement — unused catch bindings are never reported

`eslint.config.ts:206-207`

```ts
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^.*$',
```

A match-everything ignore makes the rule a no-op, so `catch (e) { return; }` bodies
(for example `scripts/verify.ts:3612`) are exempt from the rule the block appears to
enable.

**Fix:** `caughtErrorsIgnorePattern: '^_'` and rename the deliberate swallows to
`catch (_)`.

### IP-68 improvement — a failed directory read silently passes a gate check

`scripts/verify.ts:3612`

```ts
  try { entries = readdirSync(join(ROOT, dir), { withFileTypes: true }); } catch (e) { return; }
```

`scripts/lib/suites.ts` treats the same condition as a hard failure; here an
unreadable directory yields zero scripts and the "every root-resolving script uses
fileURLToPath" check passes on an empty set.

**Fix:** collect the error and `fail()` with the directory name.

### IP-69 improvement — a check label claims more than the condition tests

`scripts/verify.ts:3642`

```ts
  rootResolver.length >= 3 ? ok('every root-resolving script uses fileURLToPath') : fail(…)
```

The condition is a count floor; enforcement actually comes from the neighbouring
`BARE_PATHNAME` scan.

**Fix:** compare the number of scripts referencing `ROOT` against
`rootResolver.length`, or relabel to "at least three scripts resolve ROOT through
fileURLToPath".

### IP-70 improvement — magic floors that weaken silently

`scripts/verify.ts:2525` `sentTypes.length >= 13 && contract.unhandled.length === 0`,
plus `onDisk.length >= 14` (`:1537`) and `expectedIsolated.length >= 20` (`:1596`).
Each number is a hand-maintained proxy for "the scan still sees the senders".

**Fix:** derive the floors (for example
`expectedIsolated.length === hookIdsFromManifest(...).length`) or name the constant
and comment why 13/14/20.

### IP-71 improvement — dist freshness reads the source `_locales`

`scripts/verify.ts:3807`

```ts
        readdirSync(join(ROOT, '_locales', localeDir)).forEach((entry) => {
```

Every sibling comparison uses `rt(...)`; a catalog file added to `build/_locales`
but absent from the source is never noticed.

**Fix:** `readdirSync(rt('_locales/' + localeDir))`.

### IP-72 improvement — the watcher's `dist/` exclusion breaks on Windows

`scripts/watch.ts:64-67`

```ts
  if (path.includes('dist/') || path.includes('node_modules/')) return false;
```

`path.relative` yields `dist\…` on Windows, which the CI matrix gates
(`windows-latest`), and `build/` is not excluded either, so the watcher's own output
can retrigger it.

**Fix:** normalise with `path.split(sep).join('/')` and exclude `build/` too.

### IP-73 improvement — `any` in the tooling, and `strict` off for the scripts project

`scripts/commit-msg.ts:375`

```ts
  const args: any = { mode: null, spec: '', verbose: false, message: '', file: '' };
```

`scripts/lib/worker-stub.ts:35` `export function makeArea (seed?, runtime?): any {`
— both are what `tsconfig.scripts.json` would catch under `strict`.

**Fix:** type `args` with an explicit interface, give `makeArea` a return type, and
enable `"strict": true` in `tsconfig.scripts.json`.

### IP-74 improvement — `dist/` is not reproducible

`scripts/build.ts:97-100` copies the tree and the docs with `cpSync`, so every file
carries the build clock; `.gitignore` already reserves `*.zip` and the Web Store
upload needs one.

**Fix:** add a `--zip` step that walks `dist/` in sorted order with a fixed
timestamp, or state in `BUILD.md` that `dist/` is not byte-reproducible.

### IP-75 improvement — `lint:eslint` passes on a clean clone without linting the runtime

`package.json` `"lint:eslint": "eslint ."`, while `eslint.config.ts` scopes the
runtime block to `build/**/*.js`, which does not exist before a compile — the
shipped runtime is never linted and nothing says so.

**Fix:** make the script compile first, or have the config fail when `build/` is
absent.

### IP-76 improvement — missing runtime assets are reported, never raised

`scripts/lib/assets.ts:52-58` collects `missing[]` and returns normally;
`scripts/compile.ts` discards the return value.

**Fix:** `throw new Error('missing runtime assets: ' + missing.join(', '))`.

### IP-77 improvement — a following flag is consumed as a bench value

`scripts/bench.ts` `optionValue('runs')` returns the next argv element
unconditionally, so `--runs --verbose` yields `Number('--verbose')` → `NaN` → a
silent fallback to 5 runs, and a mistyped `--run 9` is ignored with no warning.

**Fix:** return `undefined` when the next token starts with `--`, and fail on an
unknown `--*` argument.

---

## 5. Suggested execution order

1. **Data-loss and safety first:** IP-56, IP-57 (a `--out` typo destroys the tree),
   then IP-01, IP-02, IP-04 (silent loss of protection or of identity).
2. **Determinism and world coherence:** IP-23, IP-22, IP-24, IP-25, IP-26, IP-27,
   IP-06, IP-05, IP-03.
3. **Wrong-state UI and worker lifetime:** IP-40, IP-41, IP-42, IP-43, IP-44,
   IP-45, IP-46, IP-47, IP-48.
4. **Gate strength:** IP-58, IP-59, IP-60, IP-61, IP-68, IP-69, IP-70, IP-71.
5. **Everything else**, grouped by area so each commit keeps one logical change and
   one scope from `CONTRIBUTING.md` §5.3.

Each item that changes observable behaviour gets a pinning assertion in
`scripts/tests/` (or `tests/e2e/` where the behaviour is page-visible) named after
its id, so the next audit can see the fix rather than re-report it.

## 6. Checked and clean

Recorded so the next round does not re-audit these:

- **Determinism:** no `Math.random`, `Date.now` or `new Date()` in any seed path in
  `core/` or `content/`; the only clock reads are pause expiry
  (`core/config.ts:501`) and diagnostic timestamps (`core/salts.ts:75`).
- **PRNG:** xoshiro128\*\* state transition and splitmix32 seeding are bit-correct;
  `mixString`'s length-prefix encoding is unambiguous.
- **Storage contract:** `core/salts.ts` writes only `ss_salt` / `ss_salt:<origin>`
  and reports through `SS_DIAGNOSTIC`; the manifest's ISOLATED `content_scripts`
  order satisfies every load-time dependency.
- **MAIN-world globals:** `ssBuildWorkerShim` is non-enumerable and deleted after
  consumption; `ssSpoofedPixelRatio` / `ssSpoofedScreen` / `ssDateZoneLabels` are
  closure state, not `window` properties; the `ss*` enumerability scan is derived
  rather than enumerated.
- **Router coverage:** every message type the content scripts send has a branch, and
  `handleMessage` returns a real boolean, so there is no missing-type hole and no
  promise-as-return-value channel bug. Sender authorization covers all global and
  origin-scoped branches.
- **UI hygiene:** no `innerHTML`/`insertAdjacentHTML` in `popup/`, `options/` or
  `background/`; `prefers-reduced-motion` and `:focus-visible` are present in both
  stylesheets.
- **Tooling:** every documented `pnpm run` command exists; `EXPECTED_SUITES` matches
  `scripts/tests/` exactly; the `manifest.json`/`package.json` version alignment is
  gated; the retired `fp` namespace scan and the `ss*` enumerability scan are both
  derived.