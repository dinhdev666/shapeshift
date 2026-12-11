# ShapeShift — improvement proposals (round 7)

Status legend: `open` · `in progress` · `done`.

**Round 7 is closed.** All thirty-six numbered items below are `done`. The section
at the end records what was deliberately left to a later round, the proposals
whose stated premise turned out to be wrong when the fix was written, and the
work the round needed that this file did not anticipate. The file is deleted once
the whole gate - unit suites, structural gate, typecheck, ESLint, Prettier, the
hot-path benchmark and the Playwright/axe suite - is green on the merged tree.

This file is a work list, not a release note. Every item below was found by a
read of the shipped sources and is expected to be closed before the file is
deleted: the tree only sheds it once `pnpm test`, `pnpm run verify`,
`pnpm run typecheck`, `pnpm run lint` and the Playwright suite are green on the
result. Each item names the file/module to touch, the problem, the direction of
the fix and the test that has to prove it.

Ten items were found and then **deliberately deferred** (they are listed at the
bottom as "not in this round" rather than promised here): a proposal this file
cannot close is worse than no proposal.

Owners are workstream labels, not people: **A** `content/hooks_*.ts` +
`scripts/tests/{audio,hooks-shapes,sensors}.ts`, **B** the MAIN world
(`content/page_world_injector.ts`, `content/worker_shim.ts`) +
`scripts/tests/mainworld.ts`, **C** `background/service-worker.ts` +
`scripts/tests/{worker-state,rotation}.ts`, **D** `options/` + `popup/` +
`scripts/tests/{options,ui-contract}.ts`, **R** repo-wide (`core/`,
`manifest.json`, docs, `scripts/verify.ts`).

## Summary

| ID | Class | Owner | One line | Status |
|---|---|---|---|---|
| BUG-01 | Bug | A | ISOLATED `copyToChannel` writes natively, so a write reads back noised | done |
| BUG-02 | Bug | A | ISOLATED canvas noise is a permutation of the MAIN world's | done |
| BUG-03 | Bug | A | Persona locale disagrees between `core/persona.ts` and the MAIN copy on 14 zones | done |
| BUG-04 | Bug | A | `hooks_screen.ts` bypasses `ssHookTrack` | done |
| BUG-05 | Bug | A | ISOLATED `performance.memory` reads are not counted; plugin reads are counted as sensor reads | done |
| BUG-06 | Bug | B | `navigator.gpu` `adapter.info` returns a fresh object on every read | done |
| BUG-07 | Bug | B | The worker shim's replaced accessors stringify as `get [k]()` | done |
| BUG-08 | Bug | B | `uaSurfaceOn` is true on a default install, so worker realms get JS shims around real values | done |
| BUG-09 | Bug | B | `navigator.language` is gated on UA protection but `Intl` is not | done |
| BUG-10 | Bug | B | `getHighEntropyValues` still answers the host's architecture/model | done |
| BUG-11 | Bug | B | The battery proxy's bound methods are named `bound addEventListener` | done |
| BUG-12 | Bug | B | `window.devicePixelRatio` is `[Replaceable]`, not read-only | done |
| BUG-13 | Bug | B | `KeyboardLayoutMap` proxy binds (and renames) methods it does not hoist | done |
| BUG-14 | Bug | B | Every worker bootstrap leaks a blob URL that is never revoked | done |
| BUG-15 | Bug | B | The audio view proxy has no `defineProperty` trap, so a legal write is noised | done |
| BUG-16 | Bug | B | `readPixels` ignores `Uint16Array`/`Uint32Array` destinations | done |
| BUG-17 | Bug | B | The `createImageBitmap` fallback can return an ImageBitmap it already consumed | done |
| BUG-18 | Bug | C | A `RESET_STATS` can be undone by a flush captured before it | done |
| BUG-19 | Bug | C | `SS_GET_SALT` still waits behind the rotation queue and a 2 s timeout mints a page-local salt | done |
| BUG-20 | Bug | C | A `file://` content-script sender is treated as an extension page | done |
| BUG-21 | Bug | C | `rotationCount` is concatenated, not incremented, when the stored value is a string | done |
| BUG-22 | Bug | C | A non-object `ss_site_settings` entry is spread into junk index keys | done |
| BUG-23 | Bug | C | A paused origin with `rotationHours` keeps rotating on the alarm | done |
| BUG-24 | Bug | C | `SS_TAB_READY` from a subframe answers its channel zero times | done |
| BUG-25 | Bug | C | `SS_BOOTSTRAP_FAILED` stores an unbounded tab-supplied string | done |
| BUG-26 | Bug | D | The diagnostics export ships the *stored* config, not the effective one | done |
| BUG-27 | Bug | D | The Sites pause/resume button branches on its render-time state | done |
| BUG-28 | Bug | D | A legacy per-surface flag can disable a surface that no control can re-enable | done |
| IMP-01 | Improvement | B | The audio view proxy allocates five closures on every read | done |
| IMP-02 | Improvement | B | Every hook report rewrites `ss_diagnostics` and calls the badge API even when nothing changed | done |
| IMP-03 | Improvement | C | A dead `context.siteSettings` and two open-coded copies of the site-settings write-back | done |
| IMP-04 | Improvement | D | A dead `aria-valuetext` write, a duplicated `webrtcMode` alias, four row builders | done |
| IMP-05 | Improvement | D | `.input--small` / `.persona-select` are applied but have no stylesheet rule | done |
| FEAT-01 | Feature | D | Per-origin `noiseOverrides.timingJitter` is honoured by the engine but no UI can set it | done |
| FEAT-02 | Feature | C | Per-origin rotations are never recorded, so the rotation counters under-report | done |
| FEAT-03 | Feature | B | The self-test samples the ISOLATED world, so it cannot see a MAIN-world failure | done |

---

## 1. Bugs

### BUG-01 — ISOLATED `copyToChannel` writes natively, so a write reads back noised

- **Location:** `content/hooks_audio.ts` (`copyToChannel` wrapper, ~`:325-340`); the
  written-index bookkeeping at `:136-153`; the correct MAIN-world counterpart in
  `content/page_world_injector.ts` (`~:3702-3716`).
- **Problem:** the wrapper's body is
  `return origCopyToChannel.apply(this, arguments);`. The read path answers
  `written[index] ? target[index] : Math.fround(target[index] + sampleNoise(...))`,
  so the native write never sets `written[index]` and never clears the `snapshot`:
  `buf.copyToChannel([0.5], 0); buf.getChannelData(0)[0] !== 0.5`. No real browser
  fails that probe, so it is a one-line extension detector, and the two worlds
  disagree about the same buffer.
- **Fix:** mirror MAIN — keep the native validation for a non-`Float32Array` or a
  short argument list, and for the accepted call route the copy through the
  tracked view: `view.set(source, arguments[2] || 0)` with the same
  `markRange`/snapshot invalidation MAIN uses, then `return undefined`.
- **Proof:** `scripts/tests/audio.ts` — after `copyToChannel([0.5], 0)`, assert
  `getChannelData(0)[0] === 0.5`, assert the `buffer` snapshot path agrees, and
  assert an untouched neighbour is still noised.
- **Status:** done

### BUG-02 — ISOLATED canvas noise is a permutation of the MAIN world's

- **Location:** `content/hooks_canvas.ts` `pixelNoise` (~`:57-72`) versus
  `content/page_world_injector.ts` `CANVAS_NOISE_TABLE` / `canvasPixelNoise`
  (~`:1692-1712`).
- **Problem:** both derive the same 256 deltas from the same `<seed>:` FNV prefix,
  but MAIN selects the slot through `lowbias32(index) & 0xff` while ISOLATED uses
  `index` directly. The value at byte *i* therefore differs: the two worlds draw
  from the same set in a different order. `content/test_fingerprint.ts` runs in
  the ISOLATED world, so the digest the Options self-test prints is not the
  stream the page sees, even though `hooks_canvas.ts` carries a comment claiming
  "both worlds equal".
- **Fix:** give both worlds one selection rule. Keep MAIN's table (it exists for
  speed) and make `pixelNoise` select with the same fixed integer mix
  (`lowbias32(index) & 0xff`) after filling the same 256-entry table. No
  distribution change; the per-byte cost stays one multiply and one table read.
- **Proof:** `scripts/tests/hooks-shapes.ts` — a cross-world vector: for the same
  seed and strength, the ISOLATED `pixelNoise(i)` equals the MAIN
  `canvasPixelNoise(i)` for `i = 0 … 255` and for a handful of larger offsets.
  Update the existing golden vector in the same commit and say so in the body.
- **Status:** done

### BUG-03 — Persona locale disagrees between `core/persona.ts` and the MAIN copy on 14 zones

- **Location:** `core/persona.ts` (~`:894-895`) versus
  `content/page_world_injector.ts` (~`:1530-1531`).
- **Problem:** core deliberately does **not** consult the seed when it picks one of
  a zone's locales — `ZONE_LOCALES[zone].slice().sort()[0]`, because a zone that
  answered two locales depending on the seed would disagree with itself. The MAIN
  copy still uses `localeChoices[hashString(seedU + ':tz:locale') % length]`. For
  the 14 zones whose table names more than one locale (`America/Toronto`,
  `Africa/Lagos`, `Asia/Bangkok`, `Asia/Singapore`, `Asia/Dubai`, …) the page
  reports a different locale than the module, so `Intl` in the page and the
  ISOLATED mirror describe two different machines.
- **Fix:** replace the hash draw in the MAIN copy with the same
  `slice().sort()[0]` rule, keeping the comment that explains why the seed is not
  consulted.
- **Proof:** `scripts/tests/persona.ts` — sweep the multi-locale zones × several
  seeds and assert `MAIN.persona.locale === core persona locale`.
- **Status:** done

### BUG-04 — `hooks_screen.ts` bypasses `ssHookTrack`

- **Location:** `content/hooks_screen.ts` (`~:124-127`).
- **Problem:** `if (globalThis.ssStatsTracker) globalThis.ssStatsTracker.increment('screenReads')`
  is the copy `content/hook_support.ts` says it exists to prevent. It is not
  equivalent: `ssHookTrack` guards both the tracker and a partial tracker, so this
  copy throws `TypeError` when `ssStatsTracker` exists without `increment` — the
  exact failure `hooks_sensors.ts` documents having fixed — from inside a patched
  `screen.width` getter.
- **Fix:** one line, `globalThis.ssHookTrack('screenReads');`.
- **Proof:** `scripts/tests/selftest.ts` or `hooks-shapes.ts` — install the screen
  hook in a realm whose `ssStatsTracker` is `{}` and assert `screen.width` still
  answers.
- **Status:** done

### BUG-05 — ISOLATED `performance.memory` reads are not counted; plugin reads are counted as sensor reads

- **Location:** `content/hooks_sensors.ts` (`performance.memory` getters ~`:150-235`,
  `navigator.plugins`/`mimeTypes` ~`:232-260`) versus MAIN
  (`content/page_world_injector.ts` ~`:4809-4815`, `:5203-5214`).
- **Problem:** the MAIN world counts a `performance.memory` read as
  `sensorReads`; the ISOLATED copy returns the same shaped values without a
  counter, so the two halves disagree about one README-listed surface.
  Separately, `navigator.plugins`/`mimeTypes` reads are counted as sensor reads
  even though they are navigator-surface reads, which inflates the sensor number.
- **Fix:** add `globalThis.ssHookTrack('sensorReads')` to the memory getters; count
  `plugins`/`mimeTypes` under `navigatorReads` so the label matches the surface.
- **Proof:** `scripts/tests/sensors.ts` — a `performance.memory` read increments
  `sensorReads`; a `navigator.plugins` read does not.
- **Status:** done

### BUG-06 — `navigator.gpu` `adapter.info` returns a fresh object on every read

- **Location:** `content/page_world_injector.ts` (the `GPUAdapter.prototype.info`
  getter, ~`:3326-3356`).
- **Problem:** WebGPU declares `[SameObject] readonly attribute GPUAdapterInfo info;`,
  so `a.info === a.info` is `true` in a clean Chrome. Every read here builds a new
  `Object.create(adapterInfoProto)`, so the identity is `false` — a one-expression
  detector on a surface the block exists to hide — and the native getter is
  re-invoked on every read for nothing. The file already fixed this class of bug
  for `navigator.plugins`/`userAgentData` ("P1 identity stability").
- **Fix:** cache the masked object per adapter in a `WeakMap<GPUAdapter, object>`
  and answer the cached one; read the native descriptor only on the first call.
- **Proof:** `scripts/tests/mainworld.ts` (IMP-17 block) — two reads of
  `adapter.info` are `===`, keep an empty own-property list, and still answer the
  persona strings.
- **Status:** done

### BUG-07 — The worker shim's replaced accessors stringify as `get [k]()`

- **Location:** `content/worker_shim.ts` (`mkget`/`shadow`, ~`:57-58` and `:70-80`;
  the `labs` identity map at `:108-135`, `:340`).
- **Problem:** `mkget` builds the getter from accessor shorthand and `shadow`
  installs it, but nothing labels it in the realm's `toString` guard, which only
  knows the functions passed to `labs.set`. A worker that runs
  `String(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator),'userAgent').get)`
  gets `get [k](){return read();}` where native answers
  `function get userAgent() { [native code] }`. The file's own comments require
  both shape *and* source to look native.
- **Fix:** `labs.set(getter, nativeText('get ' + k))` for each installed accessor
  (`nativeText` builds `function <k>() { [native code] }`; extend it for the
  accessor prefix), or teach `nativeText` the accessor form and label in `shadow`.
- **Proof:** `scripts/tests/mainworld.ts` (PROP-05 block, which already runs the
  shim in a fake `WorkerNavigator` realm) — assert the exact
  `function get userAgent() { [native code] }` source for all seven keys.
- **Status:** done

### BUG-08 — `uaSurfaceOn` is true on a default install, so worker realms get JS shims around real values

- **Location:** `content/page_world_injector.ts` (`const uaSurfaceOn = …`,
  ~`:6029`; the actual install gate at ~`:5464`).
- **Problem:** `uaSurfaceOn = config.enableUserAgentProtection !== false` evaluates
  **true** when the key is absent, and the shipped default is `false`. So on every
  default install the worker persona copies the host's real
  `userAgent`/`appVersion`/`platform` and rebuilds `userAgentData` from the real
  object — replacing seven native worker accessors with JavaScript shims that only
  re-answer the host values. The comment directly above requires the opposite.
- **Fix:** use the same predicate as the install gate
  (`config.enableUserAgentProtection === true`).
- **Proof:** `scripts/tests/mainworld.ts` — build the worker persona from a config
  with `enableUserAgentProtection: false` and assert it carries no
  `userAgent`/`appVersion`/`platform`/`userAgentData` overrides.
- **Status:** done as hardening - **the stated premise did not reproduce.** The
  handshake refuses a payload that omits any `CONFIG_BOOLEAN_KEYS` entry, so a
  reachable payload always carries this key as a boolean and `!== false` already
  answered `false` on the shipped default. The predicate was aligned with the
  install gate anyway and the test is a regression pin, not a pre-fix failure.
  Kept in this record so the next auditor knows why it did not reproduce.

### BUG-09 — `navigator.language` is gated on UA protection but `Intl` is not

- **Location:** `content/page_world_injector.ts` — the `navigator.language` /
  `languages` `defineProperty` calls at ~`:5715-5729` sit inside
  `if (config.enableUserAgentProtection)` (~`:5464`), while
  `languageSpoofEnabled` (~`:1631-1635`) and the `Intl` block (~`:2531`) and the
  worker persona (~`:6040`) are gated only on `languageSpoofEnabled`.
- **Problem:** the legal config `{shuffleLanguages: true, enableUserAgentProtection: false}`
  (UA protection ships off, and the Options row invites turning the language
  persona on alone) makes `Intl.DateTimeFormat().resolvedOptions().locale`, the
  `Date.toLocale*` default and the worker realm report the persona locale while
  `navigator.language`/`languages` stay the host's. The page's own two reads
  contradict each other — the ORACLE-04 class the comments were written for. The
  existing test is a source-proximity regex, so it passes with the block nested.
- **Fix:** move the accessor block out of the UA gate into its own
  `if (languageSpoofEnabled)` block. Do **not** add UA protection to
  `languageSpoofEnabled` — that re-breaks the worker/page agreement BUG-08 covers.
- **Proof:** `scripts/tests/mainworld.ts` — with UA protection off and
  `shuffleLanguages: true`, `navigator.language` equals
  `Intl.DateTimeFormat().resolvedOptions().locale`, and the worker persona language
  matches.
- **Status:** done

### BUG-10 — `getHighEntropyValues` still answers the host's architecture/model

- **Location:** `content/page_world_injector.ts` (~`:5656-5666`) and
  `content/worker_shim.ts` (~`:257-268`).
- **Problem:** both copies rebuild the client hints by `Object.assign`-ing the real
  dictionary and overriding only brands/platform/platformVersion/fullVersionList.
  `getHighEntropyValues(['architecture','bitness','wow64','model'])` therefore
  returns the host's answers, so an Apple-silicon host advertising a Windows
  persona answers `platform:'Windows', architecture:'arm'` — a machine no real
  browser produces, in one call, on a surface whose purpose is persona coherence.
- **Fix:** derive `architecture`/`bitness`/`wow64` from the persona OS family
  (win/mac/linux ⇒ x86/64, arm only where the persona says arm) and drop or zero
  `model` for a persona that cannot answer it.
- **Proof:** `scripts/tests/mainworld.ts` — the resolved high-entropy dictionary's
  `architecture` matches the persona family in page and worker realms.
- **Status:** done

### BUG-11 — The battery proxy's bound methods are named `bound addEventListener`

- **Location:** `content/page_world_injector.ts` (`boundMembers` map,
  ~`:4684-4704`).
- **Problem:** `bound = value.bind(target)` produces `Function.prototype.bind`'s
  derived name, `"bound addEventListener"`, and the realm's `toString` guard only
  rewrites registered functions, so `String(b.addEventListener)` is
  `function () { [native code] }` (no name) where native answers
  `function addEventListener() { [native code] }`. The file calls `'bound …'` a
  tell in GAP-62 and fixed it for the stats report and client-hint proxies; the
  battery proxy was missed.
- **Fix:** `registerNative(null, prop, bound)` when the bound member is created —
  the map already keeps it stable per name.
- **Proof:** `scripts/tests/mainworld.ts` (IMP-03 block) — `.name === 'addEventListener'`
  and the exact native-shaped source string.
- **Status:** done

### BUG-12 — `window.devicePixelRatio` is `[Replaceable]`, not read-only

- **Location:** `content/page_world_injector.ts` (~`:2175-2177`).
- **Problem:** CSSOM View declares
  `[Replaceable] readonly attribute double devicePixelRatio;`, so natively
  `window.devicePixelRatio = 3` **replaces** the property and later reads return
  `3`. The shim's setter is a no-op, so
  `window.devicePixelRatio = 3; window.devicePixelRatio === 3` is false where it is
  true in Chrome — a one-line detector that also breaks page code which stubs the
  value intentionally.
- **Fix:** implement the `[Replaceable]` setter: on assignment define an own
  `{ value, writable: true, enumerable: true, configurable: true }` property on
  `window`, exactly as the spec's replaceable attribute does.
- **Proof:** `scripts/tests/mainworld.ts` (GAP-48 block) — assign, read back the
  own value, and assert `Object.getOwnPropertyDescriptor(window,'devicePixelRatio')`
  has the native flags.
- **Status:** done

### BUG-13 — `KeyboardLayoutMap` proxy binds (and renames) methods it does not hoist

- **Location:** `content/page_world_injector.ts` (~`:5915-5926`).
- **Problem:** the proxy's fallback is
  `typeof v === 'function' ? v.bind(target) : v`, so any member not hoisted above
  it (the `maplike` `forEach`, for one) gets a fresh binding per read
  (`map.forEach !== map.forEach`) with the name `bound forEach`. The suite only
  covers the five hoisted members.
- **Fix:** memoise the bound member per name and `registerNative` it, the same way
  the sibling proxies (`:4206-4209`, `:5686-5689`, `:6936-6940`) already do.
- **Proof:** `scripts/tests/mainworld.ts` (PROP-06 block) — `forEach` identity is
  stable, its name is `forEach`, and `size`/`constructor` keep native shape.
- **Status:** done

### BUG-14 — Every worker bootstrap leaks a blob URL that is never revoked

- **Location:** `content/page_world_injector.ts` (`URL.createObjectURL(new Blob([…]))`
  at ~`:6148` and ~`:6171`).
- **Problem:** `URL.revokeObjectURL` does not appear anywhere under `content/`.
  Every `new Worker(...)`/`new SharedWorker(...)` allocates a fresh bootstrap blob
  and object URL that the browser keeps alive until document unload, so a page
  that creates workers in a loop grows MAIN-world memory without bound — the same
  class the repo already bounds for device ids and native codecs.
- **Fix:** revoke after the constructor has consumed the URL. A classic worker
  runs `importScripts` synchronously inside the constructor, so revoking
  immediately after `new OrigWorker(...)` returns is safe there; for a module
  worker revoke on a bounded timer/`onerror`. Do not revoke a URL a second worker
  may still be constructed from.
- **Proof:** `scripts/tests/mainworld.ts` — the fake `URL` records created and
  revoked URLs; assert every created bootstrap URL is revoked exactly once and a
  repeated construction does not grow the live set.
- **Status:** done

### BUG-15 — The audio view proxy has no `defineProperty` trap, so a legal write is noised

- **Location:** `content/page_world_injector.ts` (the channel-view proxy,
  ~`:3485-3633`; the `set` trap at ~`:3623-3633`).
- **Problem:** only `get`/`getOwnPropertyDescriptor`/`set` are defined. A write
  through `Object.defineProperty(view, 7, { value: 5 })` reaches the
  Float32Array through the default trap without setting `writtenFlags`, so
  `view[7]` reads `5 + noise` — which breaks the proxy's own contract
  ("a written index reads back exactly what was written", BUG-08) through a
  two-line probe. Deleting an index has the mirror problem.
- **Fix:** add `defineProperty` and `deleteProperty` traps that route index
  writes/deletes through the same `markRange` bookkeeping the `set` trap uses.
- **Proof:** `scripts/tests/mainworld.ts` (BUG-08 block) — after a
  `defineProperty` write, the index reads back exactly and untouched neighbours
  are still noised; after `delete`, the index reads native.
- **Status:** done

### BUG-16 — `readPixels` ignores `Uint16Array`/`Uint32Array` destinations

- **Location:** `content/page_world_injector.ts` (`readPixels` perturbation,
  ~`:3061-3104`).
- **Problem:** the branches cover `Uint8Array`/`Uint8ClampedArray`,
  `Float32Array` and the signed integers. WebGL2 legal readback types also include
  `Uint16Array` (`HALF_FLOAT`, `UNSIGNED_SHORT`, `RGBA16UI`, …) and
  `Uint32Array`, and those destinations receive no perturbation, so a
  fingerprinter that reads with `type = gl.HALF_FLOAT` recovers the exact stable
  GPU bytes the block exists to hide.
- **Fix:** branch on `ArrayBuffer.isView(buf)`/`BYTES_PER_ELEMENT` and apply the
  existing deterministic noise clamped to the element range — for `Uint16Array`,
  `buf[i] = (buf[i] + delta) & 0xffff` keeps the half-float LSB noised; for
  `Uint32Array`, wrap the same way.
- **Proof:** `scripts/tests/mainworld.ts` (IMP-36 block) — a `Uint16Array`
  destination differs between two seeds, is stable between two reads, and stays
  inside the element range.
- **Status:** done

### BUG-17 — The `createImageBitmap` fallback can return an ImageBitmap it already consumed

- **Location:** `content/page_world_injector.ts` (~`:2025-2049`).
- **Problem:** the fallback calls `octx.transferFromImageBitmap(bitmap)`, which
  consumes the bitmap, then `return octx.transferToImageBitmap()`. If anything
  between the two throws (context loss, an allocation failure), the `catch` falls
  through to `return bitmap` — handing the page a **closed** ImageBitmap, so its
  `drawImage` throws `InvalidStateError` where the native result works.
- **Fix:** only transfer once every fallible step has run, and on any failure call
  `origCreateImageBitmap.apply(this, arguments)` for a fresh bitmap instead of
  returning the consumed one.
- **Proof:** `scripts/tests/mainworld.ts` — a fake `OffscreenCanvas` whose
  `getImageData` throws after `transferFromImageBitmap`; the resolved bitmap must
  still be drawable (or be a fresh native result), not the consumed one.
- **Status:** done

### BUG-18 — A `RESET_STATS` can be undone by a flush captured before it

- **Location:** `background/service-worker.ts` (`flushStatistics` ~`:1567-1576`,
  `resetStatisticsInner` ~`:1700-1711`).
- **Problem:** `flushStatistics` captures and drops the window *before* queueing the
  write: `const pending = pendingStats; pendingStats = null; … return enqueueStats(() => applyStatistics(pending.deltas, pending.origins))`.
  A reset enqueued after that capture but before the captured write runs zeroes
  the store and then the captured deltas are applied on top, so the pre-reset
  counts come back: reset answers `success:true` while the counter still reads the
  old total. The existing CORE-09 test only covers update-then-reset.
- **Fix:** give the stats queue a generation counter — `resetStatisticsInner`
  increments it, `flushStatistics` tags its captured window with the generation it
  saw, and `applyStatistics` drops a stale tag. A reset's zeroing then always wins.
- **Proof:** `scripts/tests/worker-state.ts` (CORE-09) — `RESET_STATS` and
  `GET_STATS` in one tick: the reply and the stored record are both zero.
- **Status:** done

### BUG-19 — `SS_GET_SALT` still waits behind the rotation queue and a 2 s timeout mints a page-local salt

- **Location:** `background/service-worker.ts` (`getInstallSalt` ~`:2799-2807`, and
  the contradictory IMP-65 comment ~`:479-484`); `core/salts.ts`
  (`WORKER_SALT_TIMEOUT_MS`, ~`:199`, `:210-213`, `:441-449`).
- **Problem:** the read is `enqueueRotation(readOrCreateInstallSalt)`, so it is
  serialised behind a rotation that legitimately takes longer than the 2 s the
  content script waits (sequential `await chrome.tabs.reload` per tab plus
  `browsingData.remove`). When the read times out, `core/salts.ts` writes a
  page-minted salt — the second writer CORE-14b exists to eliminate — so one
  document can derive a different identity than the worker's rotation chose.
- **Fix:** perform the read outside the rotation chain (single-flight over a plain
  read, with only create/repair inside `enqueueRotation`), so a valid stored salt
  answers immediately even while a rotation is in flight.
- **Proof:** `scripts/tests/worker-state.ts` (IMP-65) — with a valid `ss_salt`,
  hold `chrome.tabs.reload` unresolved, start a rotation and assert `SS_GET_SALT`
  answers the stored salt inside the budget.
- **Status:** done

### BUG-20 — A `file://` content-script sender is treated as an extension page

- **Location:** `background/service-worker.ts` (`isWebTabSender`/`senderOrigin`,
  ~`:304-312`; the gates at `:350-352`, `:405-407`, `:504-506`, `:515-517`, and the
  scoping at `:544-556`).
- **Problem:** `senderOrigin` returns `''` for any URL that is not `http(s)`, so a
  content script running on a `file://` document (available once "Allow access to
  file URLs" is on) satisfies `isWebTabSender() === false` and is granted the
  extension-page exemption: it can rotate the profile, reset the counters and
  write another origin's site settings. That is exactly what IMP-08's
  defence-in-depth gates exist to prevent.
- **Fix:** identify an extension page positively —
  `sender.url`/`sender.tab.url` starting with `chrome-extension://<runtime.id>/` —
  and treat every other sender that carries a `tab` as a tab, whatever its scheme.
- **Proof:** `scripts/tests/worker-state.ts` (IMP-08) — a `file://` tab sender gets
  `extension-page-only` for `ROTATE_NOW`/`RESET_STATS` and `origin-mismatch` for a
  cross-origin `SS_UPDATE_SITE_SETTING`; the popup/Options senders keep working.
- **Status:** done

### BUG-21 — `rotationCount` is concatenated, not incremented, when the stored value is a string

- **Location:** `background/service-worker.ts` (`rotationCount: (rotationInfo.rotationCount || 0) + 1`,
  ~`:2441-2446`; the raw reads at `:2717`, `:2725`, `:2734`, `:2754`).
- **Problem:** a stored `'5'` (hand edit, a partially restored profile) makes the
  counter grow as a string: after one rotation the record holds `'51'`, and
  `GET_ROTATION_STATUS` hands the UI a string that keeps growing. Every later
  rotation makes it worse.
- **Fix:** coerce once (`Number(...)`, finite and `>= 0`, floored) in the writer and
  in `getRotationStatus`.
- **Proof:** `scripts/tests/worker-state.ts` — seed `rotationCount: '5'`, rotate,
  assert `rotationCount === 6` and `typeof === 'number'`.
- **Status:** done

### BUG-22 — A non-object `ss_site_settings` entry is spread into junk index keys

- **Location:** `background/service-worker.ts` (`mergeSiteSetting` ~`:1901`; the map
  validator ~`:1774-1793`; the merge at `:596`, `:671`, `:679`, `:2089`).
- **Problem:** GAP-86 fixed a corrupt *map* but never a corrupt *entry*:
  `Object.assign({}, store[origin] || {}, update.patch || {})` spreads a string
  entry character by character, so a pause patch writes
  `{"0":"g","1":"a",…,"enabled":false}` back and echoes it as `applied`. Seven junk
  fields become permanent state of that origin.
- **Fix:** normalise at the one merge point —
  `const previous = isPlainObject(store[origin]) ? store[origin] : {}` — and apply
  the same guard in `mutateSiteSetting`, `sweepExpiredPauses` and the shortcut
  mutator; report the replaced entry like GAP-86 does.
- **Proof:** `scripts/tests/worker-state.ts` (GAP-86) — a string entry plus a pause
  patch leaves exactly `['enabled']` on the entry.
- **Status:** done

### BUG-23 — A paused origin with `rotationHours` keeps rotating on the alarm

- **Location:** `background/service-worker.ts` (the scheduled per-origin loop,
  ~`:2163-2164`; the rotation side effects at `:2207`, `:2608-2656`).
- **Problem:** the loop checks `!entry || entry.rotationHours == null` and never
  consults `originEnabled(entry)`, although the same file honours it in
  `applyStatistics` and `getProtectedOrigins`. A site the user paused that still
  carries `rotationHours` (a pause keeps the overrides) rotates forever: a salt is
  written, the profile-wide generation is bumped, and every unrelated tab is
  re-stamped on every interval, for a site the user asked to be left alone.
- **Fix:** `if (!originEnabled(entry)) continue;` after the `rotationHours` check,
  and skip paused entries in `setupRotationAlarm()`'s shortest-interval scan.
- **Proof:** `scripts/tests/worker-state.ts` — a paused entry with a lapsed
  `rotationHours`/`lastRotation` leaves no `ss_salt:<origin>`, does not move
  `ss_salt_generation`, and does not arm the alarm.
- **Status:** done

### BUG-24 — `SS_TAB_READY` from a subframe answers its channel zero times

- **Location:** `background/service-worker.ts` (~`:440-442`).
- **Problem:** `if (!fromTopFrame) return false;` closes the channel without ever
  calling `sendResponse`. The manifest runs the content script in every frame, so
  every subframe produces a zero-answer message, which violates the "each message
  type answers exactly once" rule and surfaces to any sender that awaits it as
  `lastError: port closed`. Today `content/bootstrap.ts` fires it
  fire-and-forget, so nothing hangs — the contract is still broken, and the next
  caller that awaits it will.
- **Fix:** answer before closing:
  `sendResponse({ success: true, stamped: false }); return false;`.
- **Proof:** `scripts/tests/rotation.ts` (IP-46) — a `frameId: 3` report gets exactly
  one reply with `success: true`, and the top frame still stamps.
- **Status:** done

### BUG-25 — `SS_BOOTSTRAP_FAILED` stores an unbounded tab-supplied string

- **Location:** `background/service-worker.ts` (`~:421-426`, `:1262-1264`, `:1282`;
  the page-field reduction at `:1006-1065`).
- **Problem:** `bootstrapFailureReason` is the one tab-sent diagnostics field with
  no reduction: `typeof reason === 'string' && reason ? reason : 'unknown'` is
  stored verbatim, while its neighbours are sliced or digested. A `tab` sender can
  store a 50 000-character string in `chrome.storage.session`, which Diagnostics
  then renders. IMP-12's premise is that a tab's copy of this record is reduced to
  a fixed vocabulary.
- **Fix:** give the field the same two-profile treatment as its neighbours — a
  short slice/newline-stripped label for a tab sender, the current clamp for an
  extension page.
- **Proof:** `scripts/tests/worker-state.ts` (IMP-12) — a 50 KB reason from a tab
  sender is stored at ≤ 80 characters (or a digested label).
- **Status:** done

### BUG-26 — The diagnostics export ships the *stored* config, not the effective one

- **Location:** `options/options.ts` (`exportDiagnosticsToFile`, ~`:1939-1960`).
- **Problem:** the payload sets `config: validated.valid`, and
  `ssValidateConfig` only returns keys present in the stored object — it does not
  merge the schema defaults. A diagnostics file from a fresh install or a partial
  store therefore ships `config:{}` or one key, so a bug report cannot be
  reproduced, and re-importing that file is rejected as "no settings to import".
  The comment above it claims the opposite, and the sibling config export already
  does it correctly (`Object.assign({}, DEFAULTS, ssFlattenConfig(raw))`,
  ~`:1518-1531`).
- **Fix:** build the exported config the way `buildExportPayload` does — merge
  `DEFAULTS` under the flattened stored config before validating.
- **Proof:** `scripts/tests/options.ts` (PROP-25) — the exported payload has one key
  per schema default and a never-stored key (e.g. `enableCanvasProtection`) is
  present and valid.
- **Status:** done

### BUG-27 — The Sites pause/resume button branches on its render-time state

- **Location:** `options/options.ts` (`renderSites`, ~`:2156`, `:2177`, `:2211-2213`).
- **Problem:** the handler re-reads `ss_site_settings` but branches on `paused`, a
  value captured when the row was rendered. When another context has changed the
  state since (`Ctrl+Shift+Y`, the popup, a second Options tab, a timed pause that
  lapsed while the row was on screen) the button does the opposite of its label:
  one that still reads **Pause** after the origin was paused elsewhere writes a
  pause again instead of resuming, and the toast reports a change that did not
  happen.
- **Fix:** derive the branch from the map read at click time —
  `const wasPaused = !globalThis.ssOriginEnabled(current[origin]);` — and keep
  `paused` for the label/aria text only.
- **Proof:** `scripts/tests/options.ts` — drive the click body with a chrome stub
  whose `ss_site_settings` disagrees with the render snapshot and assert the write
  is a resume (`enabled: true`/entry removed), not a re-pause.
- **Status:** done

### BUG-28 — A legacy per-surface flag can disable a surface that no control can re-enable

- **Location:** `core/config-schema.ts` (legacy keys ~`:14`, `:94-95`, `:183-184`,
  `:204`); the hook gate in `content/hooks_canvas.ts` (~`:20-21`, and the same
  shape in `hooks_webgl.ts`/`hooks_audio.ts`); `scripts/verify.ts` `ADVANCED_ONLY`
  (~`:2858`).
- **Problem:** `enableCanvasNoise`/`enableWebGLMasking`/`enableAudioNoise` are still
  valid schema keys, still written by the preset tables, and still gate the hooks
  with an early `return` when they are `false` — but no `GROUPS` row renders them.
  An imported or synced config carrying `enableCanvasNoise: false` therefore
  disables canvas spoofing for every origin with no switch anywhere in the product
  to turn it back on; the Surfaces master reads "on" while the hook has bailed out.
  `scripts/tests/options.ts` only asserts they are not *scored*.
- **Fix:** fold the legacy keys into their masters in `ssNormalizeConfig` (via the
  existing `migrations`/`flatToNested` table) and report the rewritten key in
  `dropped`, so a stored legacy `false` cannot sit invisibly on top of the master,
  and the hooks read one key. Keep the hooks' master-first fallback for stored
  configs until the migration has run.
- **Proof:** `scripts/tests/config.ts` — `ssNormalizeConfig({enableCanvasNoise:false})`
  leaves no key that changes the canvas decision while `GROUPS` renders no
  control, and names the rewritten key; `scripts/verify.ts`'s coverage gate keeps
  its exemption only while the key is still in the schema.
- **Status:** done

---

## 2. Improvements and optimisations

### IMP-01 — The audio view proxy allocates five closures on every read

- **Location:** `content/page_world_injector.ts` (the channel-view proxy `get` trap,
  ~`:3508-3553`).
- **Problem:** `readIndex`, `readSnapshot`, `markRange`, `markWritten` and
  `iteratorFor` are declared *inside* the trap, so they are re-created on every
  property read of the view — per sample of a 1024–32768-element
  `getChannelData()` baseline pass, hundreds of thousands of allocations per
  visualiser frame, on the page's thread. The sibling media-query/indexed-view
  proxies were rewritten to allocate nothing per read (PROP-06, ORACLE-13) and
  IMP-37 only removed the per-sample hashing.
- **Fix:** hoist the helpers into `makeChannelHandler`'s scope, closing over a
  small mutable state object for the snapshot, and pass
  `target`/`writtenFlags`/`base` explicitly.
- **Proof:** `scripts/tests/mainworld.ts` (IMP-37 block) — index/iterator/`forEach`/
  `buffer`/write-back behaviour unchanged (the existing assertions become the
  regression pin); `scripts/bench.ts` gains an audio-view line so the allocation
  drop is measured, not asserted by a surrogate.
- **Status:** done

### IMP-02 — Every hook report rewrites `ss_diagnostics` and calls the badge API even when nothing changed

- **Location:** `background/service-worker.ts` (`updateDiagnostics` ~`:854-866`;
  `reportHookStatus` ~`:1156-1232`; `updateFailureBadge` ~`:1101-1112`, `:1231`).
- **Problem:** `updateDiagnostics` always writes the merged record and
  `updateFailureBadge` always calls `setBadgeBackgroundColor`/`setBadgeText`. With
  `all_frames: true` a page with 50 iframes produces 50 serialised session
  read-modify-writes and ~100 `chrome.action` IPC calls, almost all writing the
  value that is already there. `sameSiteEntry`-style comparison is already the
  pattern used for site settings.
- **Fix:** skip the session write when the merged record equals the current one
  (a small structural comparison), and cache the last badge text/colour in the
  worker so the API is called only on a change.
- **Proof:** `scripts/tests/worker-state.ts` (GAP-25/PROP-10) — two identical
  reports produce one `session.set` and one badge call; a changed report still
  writes and re-badges.
- **Status:** done

### IMP-03 — A dead `context.siteSettings` and two open-coded copies of the site-settings write-back

- **Location:** `background/service-worker.ts` (`context.siteSettings` ~`:2127`,
  `:2152`; the duplicated blocks ~`:2190-2198`, `:2214-2226`; the canonical helper
  `mutateSiteSetting` ~`:1977-1993`).
- **Problem:** `context.siteSettings` is assigned and never read, which reads as
  state the rotation depends on when it does not. Both scheduled write-backs do
  `readSiteSettingsMap()` → merge one field → `set(whole map)` inline, so the next
  fix (BUG-22's entry guard, IMP-02's no-op write skip) has to be applied three
  times.
- **Fix:** delete the field and express both write-backs through
  `mutateSiteSetting(origin, current => …)`.
- **Proof:** `scripts/tests/worker-state.ts` — the BUG-10/PROP-16/R3-12 assertions
  stay green, and a source-shape assertion pins one `readSiteSettingsMap()`-then-set
  site.
- **Status:** done

### IMP-04 — A dead `aria-valuetext` write, a duplicated `webrtcMode` alias, four row builders

- **Location:** `options/options.ts` (`aria-valuetext` ~`:811` overwritten at
  `:829`; the `webrtcMode` alias ~`:16-23` versus `core/config-schema.ts:299`;
  `makeRow` ~`:735-752`, `diagnosticRow` ~`:1138-1151`, the inline copies at
  `:2159-2173` and `:2420-2436`).
- **Problem:** three small copies of decisions that already have one home. (a) The
  value at `:811` is unconditionally overwritten at `:829`, so it is dead and
  reads as a second accessible-name writer. (b) The schema already computes
  `flatDefaults.webrtcMode` from `webrtc.mode`, so the Options copy can only ever
  be dead — until someone removes the schema line, at which point the pages
  silently diverge. (c) The two site panes build row text without the `row-text`
  class the stylesheet targets, so the four near-identical builders have drifted
  from each other as well as from `makeRow`.
- **Fix:** delete `:811`; delete the Options alias and the `groupDefault` special
  case that compensates for it; add one `rowShell`/`siteRowText` helper and use it
  in all four places, carrying `row-text` where it was missing.
- **Proof:** `scripts/tests/options.ts` — exactly one `aria-valuetext` write in the
  slider builder, no `flat.webrtcMode = flat.mode` in `options.js`, and every
  rendered row's text node carries `row-text`.
- **Status:** done

### IMP-05 — `.input--small` / `.persona-select` are applied but have no stylesheet rule

- **Location:** `options/options.html` (`:132`, `:140`, `:146`);
  `options/options.ts` (~`:2298`); `options/options.css` (no matching rule).
- **Problem:** the three per-origin override controls and the per-row persona select
  carry classes that no rule defines, so the compact sizing they were written for
  was lost in a refactor and they fall back to the base `input[type=number]`
  width inside a flex row. Not an accessibility violation — a layout regression
  with a class that lies about its existence.
- **Fix:** restore the rule (`max-width`, small `font-size`, compact padding) or
  drop the classes and size the controls explicitly; then pin every class the two
  surfaces apply against the stylesheets.
- **Proof:** `scripts/tests/ui-contract.ts` — every class name applied in
  `options.ts`/`options.html` resolves to a rule in `options.css` (the inverse of
  the existing unused-variable check).
- **Status:** done

---

## 3. Features

### FEAT-01 — Per-origin `noiseOverrides.timingJitter` is honoured by the engine but no UI can set it

- **Location:** `core/timing.ts` (~`:19-40`), `content/bootstrap.ts` (~`:509`); the
  sanitizer at `options/options.ts` (~`:1621-1629`); the overrides row
  `options/options.ts` (~`:3411-3434`).
- **Problem:** `ss_site_settings[origin].noiseOverrides` is a documented part of the
  storage contract and the engine reads a per-origin `timingJitter` from it, but
  the only control writes `geolocation.noiseLevel` and the import sanitizer drops
  everything except that one key. The effective feature is unreachable: neither
  the Sites pane nor a backup round trip can carry it.
- **Fix:** add a **Timing jitter** field to the per-origin overrides row, bounded by
  `ssConfigNumericBounds.timingJitter`, and whitelist `noiseOverrides.timingJitter`
  in `sanitizeSiteSettings`.
- **Proof:** `scripts/tests/options.ts` — a `sanitizeSiteSettings({…noiseOverrides:{timingJitter:5}})`
  round trip keeps the value, the override handler clamps it against the bounds,
  and the export/import envelope preserves it.
- **Status:** done

### FEAT-02 — Per-origin rotations are never recorded, so the rotation counters under-report

- **Location:** `background/service-worker.ts` — the `ss_rotation_info` write at
  ~`:2441-2446` (global path only); `rotateOriginSaltInner` ~`:2567-2661`; the
  consumers ~`:2717`, `:2725`, `:2734`, `:2754`.
- **Problem:** the comment above the queue says both `rotateFingerprintNow()` and
  `rotateOriginSalt()` do a read-modify-write of `ss_rotation_info`, but the
  per-origin path writes nothing. `ROTATE_ORIGIN` answers `success:true` while
  "identities rotated" and the countdown stay unchanged, so the UI under-reports
  half of the rotations the product performs.
- **Fix:** record per-origin rotations inside the same rotation queue — either bump
  `rotationCount` for both paths or add `perOriginRotationCount`/`lastOriginRotation`
  — and surface the recorded field in `GET_ROTATION_STATUS` and Diagnostics.
- **Proof:** `scripts/tests/worker-state.ts` (CORE-06) — `ROTATE_ORIGIN` moves the
  recorded count exactly once, `ROTATE_ORIGIN` + `ROTATE_NOW` in one tick lose no
  increment, and the status reply carries the new field.
- **Status:** done

### FEAT-03 — The self-test samples the ISOLATED world, so it cannot see a MAIN-world failure

- **Location:** `content/test_fingerprint.ts` (`~:49-62`, `:226-248`, `:272-314`);
  the report renderer `options/options.ts` (`~:1351-1457`); the existing private
  port `content/content_main.ts` (`~:226-246`).
- **Problem:** the README's promise is that the page cannot tell it is patched, but
  every self-test digest is sampled in the ISOLATED realm, and the report already
  computes `mainWorldOnly` ids that the Options card never reads. The composite can
  look healthy while the MAIN world silently failed to install (a `failSurface`),
  because `ss_diagnostics.failedSurfaces` covers throws, not value divergence.
- **Fix:** add a `MAIN_SAMPLE` request over the existing private port (the pattern
  IMP-16 established) that asks the MAIN world for the page-visible value of a few
  cheap surfaces (canvas digest, UA, screen, timezone, WebGL vendor), and have the
  Diagnostics card print a per-surface "page == self-test" verdict, plus render
  `mainWorldOnly` instead of dropping it.
- **Proof:** `scripts/tests/mainworld.ts` — drive the handshake, answer the sample,
  and assert a deliberately diverged surface is marked `mismatch` in the report;
  `scripts/tests/ui-contract.ts` — the card renders every `mainWorldOnly` id.
- **Status:** done

---

## Not in this round (found, deliberately deferred)

These are real, but each needs a migration, a schema change with its own release
note, or a browser experiment this round cannot ship with proof. They are listed
so the next audit starts from them instead of rediscovering them.

- **Detection surface has no read counter.** `content/hooks_detection.ts` calls no
  `ssHookTrack`, `localStats` has no `detectionReads`, `ssStatCategories` has no
  entry, and the MAIN detection block never bumps a stat. Every other surface is
  counted; detection is the one that cannot appear in the popup. Wiring it needs
  the category table, the worker aggregate list and both UIs in one change.
- **`core/persona.ts` duplicates ~300 lines of zone tables into
  `content/page_world_injector.ts`** (`PERSONA_LOCALE_ZONES` et al.). BUG-03
  closes the drift; shipping the frozen persona record over the existing
  `SS_CONFIG` port would delete the duplicate entirely. Deferred because it
  changes the handshake payload shape and needs its own compatibility round.
- **`perOriginFingerprint: false` still advertises a per-origin schedule.**
  `getRotationStatus()` and `setupRotationAlarm()` promise a countdown that the
  engine refuses with `per-origin-disabled`. Deferred to the same round that
  revisits the rotation status shape for FEAT-02.
- **Orphan `ss_inject_*` markers are swept only on install/startup**, not once per
  worker lifetime as the comment claims; a worker eviction leaves a previous
  lifetime's markers unreachable. A lazy sweep on the first `SS_INJECT_MAIN`
  closes it, but it touches the injection critical path and needs its own
  regression test.
- **Cross-origin subframe reads are recorded against the top-frame origin**
  (`respond(updateStatistics(message.data, sender.tab?.url, sender.url))` prefers
  the tab URL). The engine's "prefer the reporting frame" fix is small, but
  `ss_stats` is user-visible and the change needs a migration note for the 500-
  entry array.
- **The MAIN-world language block draws a locale per seed** while the ISOLATED
  copy does not (the remaining half of BUG-03 if only one side is changed).
  Folded into BUG-03's proof, listed here so it is not mistaken for new scope.
- **Canvas noise is added into a `Uint8ClampedArray` with no reflection**, so
  saturated pixels clamp and the delta histogram is one-sided at the extremes —
  a statistical tell on a deliberately stretched canvas. Needs a fixture that can
  prove the distribution change; the WebGL `readPixels` path already has the
  clamp rule to copy.
- **`AudioContext.sampleRate`/`baseLatency`/`outputLatency` are unprotected.**
  A real audio-hardware fingerprint outside every noised path; needs the audio
  persona (44.1 vs 48 kHz) kept consistent with `AudioBuffer.sampleRate`.
- **`hooks_detection.ts` reports a MAIN-only geolocation exemption through a
  hand-maintained `MAIN_WORLD_SURFACES` literal** (`content/content_main.ts:22`),
  which will not scale to the next MAIN-only surface. Deriving it from the
  installer's own `world` property is mechanical but renames the diagnostics
  contract.
- **`performance.now()`/`Date.now()`-adjacent review is clean** — no nondeterminism
  was found in any seed-derivation path this round; recorded here so the next
  audit does not repeat the sweep.
## Closure notes

Work the round needed that this file did not anticipate:

- **BUG-28's first landing was itself a page-breaking bug, and only the browser
  suite caught it.** Removing the three retired flags from the schema left them
  in the MAIN world's `CONFIG_BOOLEAN_KEYS`, and the handshake refuses a payload
  missing ANY key in that list - so every real payload was refused and the page
  world installed nothing at all (36 of 49 Playwright specs failed on
  `window.__ssHooksReady`). All 2283 unit checks stayed green, because
  `scripts/lib/handshake-fixture.ts` synthesises every key the injector lists
  instead of asking where the key comes from. The fix drops the retired names
  from that list and makes the hooks and the injector read the
  `enable<X>Protection` master alone; the gate that would have caught it on the
  spot is new: `scripts/verify.ts` now proves every boolean the MAIN world
  REQUIRES is a schema boolean (the check that already existed went the other
  way only), and `scripts/tests/config.ts` pins the same two lists against each
  other. A fixture that manufactures its own input cannot detect input drift.

- **The two new port messages were renamed to the `ss` prefix.** They landed as
  `MAIN_SAMPLE` / `MAIN_SAMPLE_RESULT`, which AGENTS.md §3 rule 1 forbids for a
  new message type ("new globals, storage keys, and message types must use the
  `ss` prefix"). They are `SS_MAIN_SAMPLE` / `SS_MAIN_SAMPLE_RESULT`, and the
  AGENTS.md message list carries them.
- **`scripts/bench.ts` had to be retargeted for BUG-02.** It extracted
  `pixelNoise` from the shipped hook and required the literal
  `fnvUpdate(prefixState, index)`, which the table-based selection deletes. It now
  extracts the 256-entry table and `lowbias32` too, and gates what the shipped
  source can prove on its own: stable per offset, never silent, and really taking
  the table branch rather than falling through to the retired per-sample hash.
  Cross-world agreement of the selection rule stays pinned in
  `scripts/tests/hooks-shapes.ts`, where both worlds' code is evaluated.
- **`content/hook_support.ts` needed the guard BUG-04 claimed.** `ssHookTrack`
  was `if (t) t.increment(...)`, so a realm publishing a partial tracker threw
  from inside a patched getter; it now checks `typeof t.increment === 'function'`.
- **Two source-shape gates had to accept the new shapes** rather than one
  implementation of them: the ISOLATED screen-reads gate now accepts
  `ssHookTrack('screenReads')`, and the config-coverage gate no longer exempts
  the three retired surface flags (they left the schema entirely).

Proposals whose stated fix direction needed correcting while being implemented:

- **IMP-03:** the two scheduled write-backs ask different questions (anchor "only
  if no usable timestamp" vs stamp "the rotation just happened"), so one shared
  mutator silently stopped recording the timestamp. The fix is one
  `mutateSiteSetting` call site per write-back, with two named mutators.
- **FEAT-02:** bumping the shared `rotationCount` would have moved the global
  schedule for a per-origin rotation, because `lastRotation` drives the
  countdown. The record carries a separate `perOriginRotationCount` /
  `lastOriginRotation` pair instead.
- **BUG-20:** reading the extension id literally refused the test harness's own
  control-room sender; the predicate reads the live `chrome.runtime.id` and
  treats a chrome-extension-scheme URL as an extension page only when the id is
  unavailable. The `file://` refusal and the foreign-id case are asserted
  separately.
- **IMP-02:** a plain structural comparison can never be equal while every
  mutator stamps a `*At` field first, so the comparison ignores the record's own
  timestamps - otherwise two identical reports would always write.
- **BUG-13:** memoising and registering `forEach` was not enough; the generic
  fallback binds to the `Map.prototype` shadow, which has no `[[MapData]]`, so
  the hoisted `forEach` runs on the real `Map` the layout map reads from.
- **BUG-15:** a typed-array element cannot be deleted, so the mirror problem only
  exists if a `deleteProperty` trap marks the index anyway; the trap marks only
  what the engine really deleted.
- **BUG-26:** the re-import half of the symptom only holds for the empty-config
  case; the real property is that a fresh install now exports the effective
  config.
