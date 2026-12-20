# Improvement proposals — round 8

This is the working list for the next improvement round. It was produced by a
full read-only audit of `core/`, `content/`, `background/`, `popup/`, `options/`,
`ui/`, `scripts/`, `tests/e2e/`, `.github/workflows/` and every root document, on
top of a green baseline:

```
pnpm test           PASS - verify 157/157, tests 2327/2327
pnpm run lint       PASS - lint mode + ESLint + Prettier
pnpm run typecheck  PASS - runtime, scripts and e2e projects
pnpm run bench      PASS
pnpm run test:e2e   PASS - 50 passed (Playwright + axe)
```

Nothing below is a red build. Each item is a defect, waste or gap the existing
gate could not see. Every entry names the location, states the problem and its
evidence, and gives the fix direction plus the regression that pins it.

Status legend: `[ ]` open, `[x]` implemented and pinned by the listed tests.

## 1. Bugs

### [ ] BUG-01 — Automatic rotation fires every 1.5× the configured interval (high)

- **Location:** `background/service-worker.ts:2438-2446`, `:2598-2606`;
  `scripts/tests/rotation.ts:1065-1080`.
- **Problem:** The alarm is periodic at `interval / 2` and the checker rotates
  when `now - lastRotation >= interval`. `lastRotation` is stamped a few ms
  after the alarm fires, so the next boundary tick sees `interval - δ` and
  skips; the rotation lands on the third half-tick. A 24 h schedule fires at
  36 h. The tests seed synthetic timestamps exactly on the grid and hide it.
- **Fix:** Make eligibility and the armed alarm agree on the same due time, e.g.
  one-shot re-armed at the earliest due instant (or a tolerance no smaller than
  one period plus clock skew). Add a fake-clock test that lets every tick stamp
  its own `lastRotation` and asserts the long-run period and per-origin due
  times.

### [ ] BUG-02 — A per-origin rotation alarm is never re-armed after a pause ends; status reports paused schedules (medium)

- **Location:** `background/service-worker.ts:2348-2400`, `:2576-2592`,
  `:2999-3016`; `content/bootstrap` callers; `popup/popup.ts`.
- **Problem:** `setupRotationAlarm()` excludes paused origins and clears the
  alarm when none remain, but `sweepExpiredPauses()` and popup pause/resume do
  not re-arm it. A site with `rotationHours`, auto-rotate off, paused across a
  restart or resumed from the popup, silently stops rotating after the pause
  lapses. `GET_ROTATION_STATUS` also lacks the `originEnabled()` filter used by
  the checker and alarm, so it advertises the shortest paused schedule.
- **Fix:** Re-arm from one worker-owned path after any eligibility change
  (settings update, shortcut toggle, pause sweep, startup), and make status use
  the same eligibility predicate as the checker and alarm.

### [ ] BUG-03 — `RESET_STATS` can be undone by a pending flush captured before it (medium)

- **Location:** `background/service-worker.ts:1774-1795`, `:1917-1933`;
  `scripts/tests/worker-state.ts:1105-1134`.
- **Problem:** `flushStatistics()` reads `statsGeneration` when the queued task
  executes rather than when the pending window was captured. A reset queued
  between capture and execution bumps the generation, then the flush reads the
  new generation, passes the guard, and reapplies pre-reset deltas.
- **Fix:** Capture `const generation = statsGeneration` when the window is
  taken and pass that value to `applyStatistics`. Pin the real ordering through
  `flushStatistics()` behind a held stats task.

### [ ] BUG-04 — Global rotation leaves stored per-origin salt overrides behind (medium)

- **Location:** `background/service-worker.ts:2694-2711`, `:2908-2915`;
  `popup/popup.ts:248-262`; `comments at :2690-2693`.
- **Problem:** A per-origin rotation writes `ss_salt:<origin>` even when the
  origin has no settings row and is absent from `sitesProtectedArray`. A later
  global rotation only collects keys from those two lists, so the override
  survives and `core/salts.ts getSalt()` keeps serving it. The popup fallback
  has the same incomplete key collection.
- **Fix:** Enumerate the actual `ss_salt` / `ss_salt:*` keys (using
  `storage.local.getKeys` when present and a `get(null)` fallback), or maintain
  an explicit override index; use the same collection in worker and popup
  fallback.

### [ ] BUG-05 — `ROTATE_NOW` times out, reports failure, and the UI runs a second destructive rotation (medium)

- **Location:** `background/service-worker.ts:92-119`, `:545-555`;
  `popup/popup.ts:264-290`, `:740-762`; `options/options.ts:3484-3506`.
- **Problem:** Every request shares a 5 s response timer. A rotation doing an
  opted-in `browsingData.remove` or serial tab reloads can exceed it while still
  succeeding. Callers treat the timeout like a dead channel and run local
  fallback rotation, which deletes the worker's fresh salt again and can mint
  salts outside the rotation queue.
- **Fix:** Give long-running rotations a longer budget (or no synthetic timeout
  while the worker is alive), and restrict UI fallback to a genuinely absent /
  dead channel rather than `worker-timeout`; surface an honest pending/failed
  state otherwise.

### [ ] BUG-06 — Worker diagnostics can lie: subframe total, non-finite counts, badge race, smeared rotation record (low)

- **Location:** `background/service-worker.ts:933-940`, `:1262-1281`,
  `:1364-1371`, `:1400`, `:1470`, `:227-234`.
- **Problem:** (a) A subframe report overwrites `totalInstallers`; (b)
  `failed`/`total` are not bounded to finite non-negative integers; (c) badge
  updates run outside the diagnostics queue, so an older failure write can
  finish after a clean report and leave `!`; (d) a string/array
  `ss_rotation_info` is spread into index keys by `Object.assign` during a
  rotation.
- **Fix:** Keep subframe totals monotonic (`Math.max(previous, reported)`),
  clamp counts, serialize badge rendering after each diagnostics merge, and
  treat a non-plain-object rotation record as corrupt (replace, diagnose).

### [ ] BUG-07 — Legacy WebRTC booleans are ignored once schema defaults are merged (medium)

- **Location:** `core/config-schema.ts:69`, `core/config.ts:1055-1068`,
  `core/shared-tables.ts:47-51`.
- **Problem:** `effectiveWebrtcMode()` only falls back to `forceRelay` /
  `blockIPLeak` when `mode` is absent, but `ssLoadConfig()` merges the default
  `mode: 'block-host-srflx'` into every profile. A stored pre-tri-state
  `{forceRelay:true}` therefore runs `block-host-srflx`, and
  `{blockIPLeak:false}` still blocks.
- **Fix:** In normalization, materialize `mode` from stored legacy booleans
  when no explicit valid `mode` is stored, before defaults are merged. Test
  through `ssLoadConfig()` for nested and flat legacy keys.

### [ ] BUG-08 — Persona can emit invalid or wrong-country BCP-47 locales (medium)

- **Location:** `core/persona.ts:118`, `:161`, `:165-181`, `:894-896`.
- **Problem:** Thirteen `LOCALE_ZONES` tags use unassigned language subtags or
  mismatched countries (`mm-MM`, `ws-WS`, `ki-KI`, `nr-NR`, `as-AS`, `pg-PG`,
  `vu-VU`, `tv-TV`, `sb-SB`, `fm-FM`, `nu-NU`, `nc-NC`, `wf-WF`). The selection
  also sorts candidates alphabetically, so Chile gets `es-AR`, Paraguay only
  `es-AR`, Greenland `en-US`, American Samoa `as-AS`. With language shuffling
  on, the page reports a locale no real browser would pair with that zone.
- **Fix:** Use assigned, region-correct primary-language tags and select by the
  zone's country (explicit preferred locale table or country match with a
  deliberate fallback), never alphabetical first. Test all zones against
  `Intl.Locale(...).maximize()` and `ZONE_COUNTRY`.

### [ ] BUG-09 — Per-origin override sites stop live-reloading global config (medium)

- **Location:** `core/config.ts:930-958`, `:1158`;
  `content/bootstrap.ts:343-344`, `:377-378`, `:521-534`.
- **Problem:** For a site with `persona` or `noiseOverrides`, bootstrap builds
  a fresh merged clone for `env.config`. Later `publishConfig()` mutates only
  the original live object from stored config, dropping overrides; installed
  hooks keep reading the stale clone while `globalThis.ssConfig` diverges.
- **Fix:** Publish merged values into the one live object and point both
  `env.config` and the local `config` at it; re-apply the origin's overrides
  when a storage event reloads config for that frame. Add an integration test
  with an override plus a simulated global change.

### [ ] BUG-10 — Disabling Sync leaves an opted-in replica; adoption can overwrite a first local save (medium)

- **Location:** `core/config.ts:1165-1178`, `:1195-1206`, `:1215-1242`.
- **Problem:** Turning `syncConfig` off writes nothing to `storage.sync`, so the
  old replica keeps `syncConfig:true`; a fresh device adopts it and resumes
  mirroring. Separately, adoption decides "local is absent" before awaiting
  `sync.get`; if the user saves locally in that window, the late sync callback
  overwrites the local save.
- **Fix:** On `true → false`, tombstone or remove the synced replica (only
  while sync is being turned off by this profile). Inside the adoption callback,
  re-read local `ssConfig` / `ssConfigResetAt` and abort if local is now
  populated. Test opt-out, fresh-device non-adoption, and the save-vs-adopt
  ordering.

### [ ] BUG-11 — Config normalizer and flattener disagree; normalize/validate is not idempotent (low)

- **Location:** `core/config-schema.ts:347-360`, `core/config.ts:219-256`,
  `:277-297`, `:346-362`.
- **Problem:** `ssFlattenConfig` lets a stale flat `webrtcMode`/`mode` survive
  beside the authoritative nested group, so Options can show and save the wrong
  policy. Combined with presets and legacy aliases, normalization depends on
  whether a key was generated by the preset or stored, and a second pass
  changes the policy again.
- **Fix:** Give normalize and flatten one precedence rule (nested/valid stored
  value authoritative), fold legacy flags against stored input before
  preset-generated defaults, and make the validated result idempotent under a
  second normalize/validate pass. Add parity and idempotence property tests.

### [ ] BUG-12 — Config memo revision is delimiter-ambiguous (low)

- **Location:** `core/config.ts:981-992`, `:1044-1053`.
- **Problem:** `revisionOf` concatenates raw values with `=`, `:`, `;` without
  escaping or length prefixes. A malformed value containing the delimiters can
  collide with a corrected valid config, and the memo then returns the stale
  validated result.
- **Fix:** Use a canonical length-prefixed or sorted-key JSON encoding (or hash)
  for the memo key. Add a collision regression.

### [ ] BUG-13 — A transient salt read error can replace the stored install salt (low/medium)

- **Location:** `core/salts.ts:239-252`, `:391-407`, `:441-449`, `:466-500`.
- **Problem:** Any `readSalt()` rejection is treated as "no salt", so if the
  worker fallback also fails/times out, `createSalt()` mints and writes a new
  install salt over a valid one — silently rotating every identity. Also a
  global salt change does not evict cached derived `ss_salt:<origin>` entries.
- **Fix:** On read failure do not mint or write; retry or fail the load with a
  diagnostic. Only generate after a successful read proves the key absent or
  corrupt. On a global salt change, clear cached scoped entries.

### [ ] BUG-14 — `ssBuildWorkerShim` stays page-visible on paused/failed frames and during healthy bootstrap (medium)

- **Location:** `content/worker_shim.ts:499-524`,
  `content/page_world_injector.ts:6459-6462`, `content/bootstrap.ts` failure
  paths.
- **Problem:** The MAIN script publishes a named global so the injector can
  consume it, but only the successful injector install deletes it. On a
  user-paused site, bootstrap failure, late challenge or failure before the
  injector's cleanup, page script can see `ssBuildWorkerShim` and call it to
  mint the shim source — a named extension tell.
- **Fix:** Make the builder non-enumerable at definition, self-destruct it on a
  bounded timer when no injector consumed it, and delete it on every refusal or
  error exit. Test paused/failed/timed-out frames and the healthy path.

### [ ] BUG-15 — The page-vs-self-test check is dead in production; subframes race it; sentinel failures count as `match` (medium)

- **Location:** `content/content_main.ts:233-270`,
  `content/test_fingerprint.ts:267-283`, `:294-358`, `:386`,
  `options/options.ts:1466-1474`; `scripts/tests/mainworld.ts:4071-4112`.
- **Problem:** `content_main` binds `ssBindMainSampler` only at document-start,
  but `test_fingerprint` (the only publisher of that function) is injected
  later on click. The sampler is never bound and every page-check row is
  permanently `unavailable`. The self-test listener also runs in every frame,
  so a subframe's synchronous refusal can beat the top frame's async result.
  Identical `'webgl-error'`/`'no-webgl'` sentinels on both sides are reported
  as `match`.
- **Fix:** Publish a stable request function from `content_main` and have the
  self-test bind lazily to it (or look up the report lazily); answer only in
  the top frame (or target `frameId: 0`); treat sentinel/unavailable samples as
  unavailable, never `match`. Add an integration test that loads
  `content_main` first and injects the self-test afterwards, plus an iframe
  case.

### [ ] BUG-16 — The statistics bridge accepts page-forged counts before the port exists and throttles trusted counts afterwards (medium)

- **Location:** `content/stats_tracker.ts:115-133`, `:220-225`, `:243-245`,
  `:288-345`, `:422-459`.
- **Problem:** The window `message` fallback accepts `SS_STAT` from page script
  while `mainPort` is still null — paused/challenge/failed frames and the
  entire asynchronous bootstrap window. Page-triggered `pagehide` flushes reset
  the anti-forgery budget. Once the private port exists, it shares that same
  10k-per-category window budget, so heavy legitimate reads are silently
  truncated. `HOOK_STATUS` sends without a rejection handler; fractional window
  counts are accepted.
- **Fix:** Remove the page-writable stats path (the MAIN world sends only over
  the transferred port), apply the budget only to any remaining untrusted
  ingress, keep trusted port traffic uncapped, floor counts, and attach a
  rejection handler to the `HOOK_STATUS` forward. Test forged window messages
  before and after bridge creation, heavy port traffic, and disconnect.

### [ ] BUG-17 — Intl spoofing rewrites explicitly requested locales, zones, calendars and numbering systems (high)

- **Location:** `content/worker_shim.ts:182-193`; `content/hooks_timezone.ts:119-122`,
  `:204-211`; `content/page_world_injector.ts:2554-2560`, `:2768-2793`,
  `:2813-2829`.
- **Problem:** Wrappers treat "explicit argument equals host default" as "no
  argument", so `new Intl.NumberFormat('en-US')` on a host defaulting to
  another locale reports the persona locale while formatting in the requested
  one; the same happens to an explicit host time zone. `resolvedOptions()`
  unconditionally forces `calendar:'gregory'` and
  `numberingSystem:'latn'` even for `ar-EG`, `th-TH`, Japanese era or explicit
  options. The ISOLATED mirror also lacks MAIN's constructor/builtin/Date
  wrappers, so its actual formatting is the host's while its metadata claims
  the persona. `Intl` constructors also drop `new.target`, breaking subclasses.
- **Fix:** Record per instance whether locale, timeZone, calendar or
  numberingSystem were explicitly supplied; only substitute persona defaults
  for genuinely unspecified fields, and only normalize calendar/numberingSystem
  when the locale itself was replaced. Preserve `new.target` with
  `Reflect.construct`. Bring the ISOLATED mirror into parity (or share the
  wrapper helper). Test explicit default-equal requests, `ar-EG`, `th-TH`,
  Japanese calendar, explicit calendar options, subclassing, and both worlds.

### [ ] BUG-18 — Shared UI helpers corrupt entries and mis-format 999,950+ (low)

- **Location:** `ui/site-settings.ts:95-108`, `ui/copy.ts:18-23`.
- **Problem:** Dead-channel fallback spreads a non-object stored entry
  character-by-character into `{0:'g',…}` instead of replacing it.
  `formatCount(999999)` produces `"1000K"` because thresholds are checked
  before rounding.
- **Fix:** Guard plain objects in `siteSettingDeltas`/`applySiteSettingDeltas`
  before spreading; round/promote compact units correctly. Add boundary tests.

### [ ] BUG-19 — Timing helpers call methods on a partially present `ssTimingUtils` (low)

- **Location:** `content/hook_support.ts:81-129`.
- **Problem:** Unlike the hardened tracker guard, `ssJitter*` only checks that
  `ssTimingUtils` exists, then calls `.randomDelaySync()` / `.executionJitter()`.
  A stub or partial realm throws inside every hooked getter.
- **Fix:** Check each method is callable before invoking, matching the
  `increment` guard. Add partial-object tests.

### [ ] BUG-20 — `createImageBitmap(canvas)` never noises pixels; canvas exporters lock the source to a 2d context (high)

- **Location:** `content/page_world_injector.ts:2023-2051`, `:2113-2121`,
  `:2219-2255`.
- **Problem:** The bitmap path calls `transferFromImageBitmap` on a 2d context
  (not a method there) and `transferToImageBitmap` on the context rather than
  the canvas; every canvas-sourced call throws into a catch that returns a raw
  native bitmap. Canvas exporters probe `source.getContext('2d')` before
  drawing to scratch, permanently locking a canvas that has not chosen its
  context, so later `getContext('webgl')` returns null.
- **Fix:** Never context-probe the source: draw the source/bitmap into a fresh
  scratch 2d canvas, noise/read/write there, and call
  `scratchCanvas.transferToImageBitmap()` for bitmaps. Test with faithful
  fixtures and real Chromium that pixels differ from the source and that a
  canvas still acquires WebGL after `toDataURL`/`toBlob`.

### [ ] BUG-21 — Audio proxies expose raw samples through bulk writes, coercion and copy methods (high)

- **Location:** `content/page_world_injector.ts:3723-3760`, `:3925-4001`,
  `content/hooks_audio.ts:120-150`, `:190-207`, `:243-311`.
- **Problem:** `copyWithin`, `reverse` and `sort` mark the whole channel as
  "written", and `readSample()` returns written indices raw; even the no-op
  `copyWithin(0,0,0)` reveals all samples. Negative `fill` bounds are clamped
  wrongly so untouched samples go raw or written samples stay noised. Channel
  keys are not coerced to unsigned long (`getChannelData("0")` returns a second
  proxy with separate writes/noise stream). `copyFromChannel` uses realm-bound
  `instanceof Float32Array` and falls back to the native raw buffer for a
  same-origin iframe view; negative offsets are wrong in both worlds.
  `copyToChannel` throws `RangeError` on offsets/lengths native tolerates.
- **Fix:** Normalize channel and relative indices per TypedArray/WebIDL
  semantics once; track written values without exposing untouched raw indices
  for reordering/no-op methods; make reordering operate on the noised view and
  commit consistently; accept cross-realm Float32Array views and route both copy
  directions through the noised channel with native bounds semantics. Add
  cross-world behavioral tests for each trigger.

### [ ] BUG-22 — Audio worlds disagree on noise and method shapes (high)

- **Location:** `content/hooks_audio.ts:65-71`, `:140`;
  `content/page_world_injector.ts:3695-3697`, `:3723-3793`, `:3853-3867`,
  `:4021-4046`.
- **Problem:** ISOLATED `tableNoise` uses a different second avalanche shift
  (`>>>13` vs `>>>16`) than MAIN, so the self-test audio digest samples another
  stream. MAIN returns an unrounded float64 where a real `Float32Array` read is
  float32, making `v[0] === Math.fround(v[0])` false. MAIN allocates fresh
  anonymous write/generic wrappers per read: methods are not stable, have empty
  or `…Impl` names, and print shim source under `toString()`. Analyser reads
  never increment `audioCalls`.
- **Fix:** Share one avalanche mix (MAIN's two `>>>16` rounds) and apply
  `Math.fround` in MAIN; hoist/register method wrappers with native names,
  arities and stable identity (return the real constructor for `constructor`);
  bump `audioCalls` in both analyser methods. Add golden cross-world vectors
  and shape assertions for every function property.

### [ ] BUG-23 — `matchMedia` listener wrappers pass the event type instead of the callback (high)

- **Location:** `content/page_world_injector.ts:5556-5565`,
  `content/hooks_touch.ts:256-264`, `:198-212`,
  `content/page_world_injector.ts:5715-5721`.
- **Problem:** Modern `addEventListener(type, listener, options)` is wrapped as
  `wrapListener(listener)` where the first parameter is actually `type`; the
  raw callback is stored, so its `this`, `event.target` and
  `event.currentTarget` expose real `matches`. Options are dropped and object
  listeners are not handled. The query evaluator also substring-matches the
  whole query, so comma-OR lists and `not (...)` return wrong answers.
- **Fix:** Wrap the actual callback for both modern and legacy APIs, preserve
  type/capture/options identity for removal and `{handleEvent}` objects. Split
  top-level comma alternatives and handle `not` for the spoofed features,
  falling back to native for unsupported grammar. Test with an active persona
  whose spoofed answer differs from the native answer, plus OR/`not` queries.

### [ ] BUG-24 — Iterating `document.fonts` throws in real Chromium (high)

- **Location:** `content/page_world_injector.ts:4275-4295`.
- **Problem:** The wrapper takes a native Array Iterator and swaps its
  prototype for `%FontFaceSetIteratorPrototype%`, whose `next` brand-checks for
  FontFaceSet iterator slots. `for…of`, spread and `Array.from(document.fonts)`
  all throw `TypeError: Illegal invocation`, breaking normal font-loading code.
- **Fix:** Return a native-shaped iterable/iterator over the snapshot without
  transplanting an Array Iterator onto a brand-checked prototype. Add a real
  Chromium e2e assertion.

### [ ] BUG-25 — Media devices and tracks leak real identifiers or throw on native serialization (high)

- **Location:** `content/page_world_injector.ts:4873-4919`,
  `content/hooks_webrtc.ts:37`, `:303-452`.
- **Problem:** MAIN `enumerateDevices` returns `Object.create(prototype)` copies
  without internal slots, so native `toJSON()` throws `Illegal invocation`.
  ISOLATED's Proxy binds all methods to the real device, so `toJSON()` and
  `JSON.stringify()` expose the real deviceId/groupId/label. Live
  `MediaStreamTrack` leaks the real `label` and real `deviceId`/`groupId` from
  `getCapabilities()`, contradicting `getSettings()` and enumeration. ISOLATED
  `enumerateDevices` is gated inside the `enableWebRTCProtection` early return
  even though MAIN gates only on `enableMediaDeviceProtection`.
- **Fix:** Proxy real branded objects/shadows and patch `toJSON` in both worlds
  with native descriptor flags; spoof track `label` and capability IDs
  consistently; gate ISOLATED enumeration on media-device protection
  independently of WebRTC. Add `JSON.stringify`/`toJSON` and fake-capture
  e2e tests.

### [ ] BUG-26 — Spoofed WebGPU `adapter.info` throws on newer native attributes (high)

- **Location:** `content/page_world_injector.ts:3523-3545`, `:3579-3586`.
- **Problem:** The fake adapter info object only shadows four legacy getters.
  Chromium 156 also has `isFallbackAdapter`, `subgroupMinSize`,
  `subgroupMaxSize` and `subgroupMatrixConfigs`; reading any on the slotless
  object throws `Illegal invocation`, while real adapters return values.
- **Fix:** Shadow every own accessor of `GPUAdapterInfo.prototype` with
  persona-consistent values/derived defaults, and add a real-Chromium
  regression asserting none throws.

### [ ] BUG-27 — WebGL masking bypassable via coerced names; enabled extensions contradict the filtered list (high)

- **Location:** `content/hooks_webgl.ts:291-337`, `:384-387`;
  `content/page_world_injector.ts:3199-3219`, `:3351-3388`.
- **Problem:** `getParameter` compares the raw pname to numbers, so
  `gl.getParameter("37446")` or `{valueOf(){return 37446}}` returns the real
  renderer. `getExtension` accepts boxed/stringifiable names (ISOLATED), and
  MAIN never wraps `getExtension` at all, so an extension omitted from the
  filtered `getSupportedExtensions()` list is still returned by
  `getExtension(name)`.
- **Fix:** Coerce pname once to unsigned long (after preserving Symbol/BigInt
  throws) and extension name to string; use the coerced values everywhere.
  Wrap `getExtension` in both worlds so enablement can never disagree with the
  persona-filtered list. Test string/boxed/object arguments and allow/deny lists.

### [ ] BUG-28 — Wrappers change native required-argument errors into return values (medium)

- **Location:** `content/hooks_media.ts:83-89`, `:117-120`, `:241-248`,
  `:276-279`; `content/hooks_webgl.ts:273-280`, `:384-387`, `:406-408`;
  `content/hooks_fonts.ts:213-227`, `:242-248`;
  `content/page_world_injector.ts:3192-3194`, `:3429-3430`, `:4237-4248`,
  `:6908-6913`, `:6936-6938`, `:7018-7019`, `:7038-7040`.
- **Problem:** Calling the native method as `orig.call(this, param)` passes one
  explicit `undefined` even when the caller supplied no arguments. WebIDL then
  converts it to `"undefined"` or satisfies the arity check, so
  `canPlayType()`, `isTypeSupported()`, `getCapabilities()`, `getParameter()`,
  `getExtension()`, `getShaderPrecisionFormat()` and `fonts.check()` return
  values/null where native throws `TypeError`.
- **Fix:** Delegate through `orig.apply(this, arguments)` (or explicitly when
  `arguments.length` is below required arity) in both worlds. Pin zero-argument
  error contracts.

### [ ] BUG-29 — Media codec answers disagree between APIs and worlds (medium)

- **Location:** `content/hooks_media.ts:96-100`, `:134-138`, `:250-259`;
  `content/page_world_injector.ts:6922-6951`, `:6973-6994`, `:7036-7044`.
- **Problem:** ISOLATED `MediaRecorder.isTypeSupported` still rolls its own
  `:rectype:` stream while MAIN uses `codecRecordFor().claimsSupport`, so the
  same type can be claimed in one world and not the other. `canPlayType` only
  upgrades `maybe`, while MSE upgrades native `false` on a claimed family, so
  `MediaSource.isTypeSupported(t) === true` can coexist with
  `canPlayType(t) === ''`; MAIN's answer also depends on which API was called
  first because its guard map is only populated by `canPlayType`.
- **Fix:** Use the shared codec record in the ISOLATED MediaRecorder hook and a
  single canonical, call-order-independent decision for `canPlayType` and both
  `isTypeSupported` APIs. Test seeds where `claimsSupport` is true in both call
  orders and both worlds.

### [ ] BUG-30 — User-Agent hints leak the real full version and contradict the chosen persona (medium)

- **Location:** `content/page_world_injector.ts:1847-1855`, `:2964-2967`,
  `:5928-5974`; `content/hooks_useragent.ts:368-411`.
- **Problem:** MAIN `getHighEntropyValues` copies the native dictionary and
  overwrites only selected fields: `uaFullVersion` remains the real host build,
  `model` is deleted where native Chrome returns `""` (or the persona device),
  and architecture/bitness can say Intel x86 while the selected GPU/WebGPU
  persona is Apple Silicon. ISOLATED returns host `brands`/architecture/model
  values, mutable arrays and fresh bound functions per read, so the self-test
  reports the host while the page reports the persona.
- **Fix:** Build the response from a persona allowlist (`uaFullVersion` from the
  selected Chrome release, `model:''` for desktop, architecture derived from
  the same GPU persona), freeze shared arrays, cache bound members, and mirror
  the same values in ISOLATED. Add cross-surface coherence tests including an
  ARM persona and a future high-entropy hint key.

### [ ] BUG-31 — `decodingInfo` rejects valid configurations whose extras cannot be JSON-serialized (low/medium)

- **Location:** `content/hooks_media.ts:156-169`;
  `content/page_world_injector.ts:6973-6994`.
- **Problem:** `stableRoll('power', JSON.stringify(configuration))` runs after
  the native promise resolves. A circular reference, BigInt extra property or
  throwing getter makes the hook reject with `TypeError` where native resolves.
  MAIN also caches the roll by object identity, so mutating and reusing one
  config flips between worlds.
- **Fix:** Derive the roll only from a safe read of the known dictionary fields
  wrapped in try/catch, with a deterministic fallback; use the same value-based
  key in both worlds. Test circular/BigInt/throwing extras and config mutation.

### [ ] BUG-32 — Font masking taints a whole fallback stack when one later family is disallowed (medium)

- **Location:** `content/hooks_fonts.ts:122-131`, `:163-168`;
  `content/page_world_injector.ts:4171-4179`, `:4202-4209`.
- **Problem:** `isMaskedFontRequest` returns true on the first non-generic
  family outside `ALLOWED_FONTS`, ignoring earlier generic or allowed families
  that a real engine resolves first. `document.fonts.check('12px monospace,
  "Missing"')` becomes false and
  `'20px Arial, "Segoe UI", sans-serif'` is measured through the substitute.
- **Fix:** Mask only when the stack contains no generic family and no
  persona-allowed family (every resolvable candidate is disallowed). Test
  allowed-first, generic-first and disallowed-only stacks in both worlds.

### [ ] BUG-33 — `RTCPeerConnection` is callable without `new` and breaks subclassing (low/medium)

- **Location:** `content/hooks_webrtc.ts:91-111`, `:265`;
  `content/page_world_injector.ts:4699-4720`.
- **Problem:** Both wrappers are plain functions returning
  `new OrigRTCPeerConnection(...)`. Native throws when called without `new`,
  and `class X extends RTCPeerConnection { new X() instanceof X }` must hold;
  the wrapper returns a base instance instead.
- **Fix:** Throw/delegate to the native constructor when `new.target` is absent
  and use `Reflect.construct(Orig, args, new.target)` when constructed, keeping
  name/arity/prototype/statics and the ISOLATED mirror's native shape. Test bare
  call throws and subclass instance/prototype identity.

### [ ] BUG-34 — Battery proxy event listeners deliver the real battery target and values (medium)

- **Location:** `content/page_world_injector.ts:4957-4979`,
  `content/hooks_sensors.ts:120-135`.
- **Problem:** The battery proxy binds `addEventListener`/removal to the real
  `BatteryManager`; a `levelchange` callback therefore reads real
  `this.level`, `event.target.level` and so on, bypassing the spoof and making
  `event.target` not the proxy. `onlevelchange` etc. are not intercepted.
- **Fix:** Wrap listeners (including `{handleEvent}` objects) and deliver an
  event whose `target`/`currentTarget` is the proxy with spoofed fields;
  intercept `on*` handler properties consistently. Test a fired event in both
  worlds.

### [ ] BUG-35 — Storage estimate and memory breakdowns contradict their totals (medium)

- **Location:** `content/hooks_detection.ts:33-41`;
  `content/page_world_injector.ts:5112-5122`, `:7333-7354`, `:7347-7354`.
- **Problem:** `storage.estimate()` adds up to 100 MiB to usage even when the
  real quota is already ≥10 GiB and left unmodified, so `usage > quota` is
  possible. Memory `measureUserAgentSpecificMemory` and storage `usageDetails`
  perturb only the top-level total and pass nested breakdown byte counts
  through untouched, so summing the breakdown recovers the real value and
  contradicts the total.
- **Fix:** Cap usage within granted headroom and scale nested byte fields by
  the same derived ratio so sums remain consistent; preserve native keys. Add
  near-quota and breakdown-sum tests.

### [ ] BUG-36 — ISOLATED `navigator.languages` is a fresh mutable array per read (medium)

- **Location:** `content/hooks_navigator.ts:167-169`.
- **Problem:** Native and MAIN return one frozen array instance
  (`navigator.languages === navigator.languages`, `Object.isFrozen` true);
  ISOLATED returns `languages.slice()` every read, an allocation and a
  world/self-test split.
- **Fix:** Freeze the persona list once at install and return that same
  instance. Add identity/frozenness/in-place-push tests in both worlds.

### [ ] BUG-37 — NetworkInformation getters bypass the native-shape registry (medium)

- **Location:** `content/page_world_injector.ts:5170-5186`, `:597-608`,
  `:7569-7574`.
- **Problem:** Getters live on `NetworkInformation.prototype`, but registration
  runs `registerAccessors(navigator.connection, …)` which only reads own
  descriptors of the instance. Real Chromium returns unregistered arrow
  functions whose `name`/`toString()` reveal the shim; the fake fixture used
  own data properties so tests missed it.
- **Fix:** Register (and install native-named getters on) the prototype that
  actually owns them. Add a prototype-getter fixture/real-Chromium assertion.

### [ ] BUG-38 — Import review ignores site settings and removals; applying can unpause a site and lose overrides (high)

- **Location:** `options/options.ts:1792-1805`, `:1824-1844`, `:1864-1873`,
  `options/options.html:192`.
- **Problem:** The review diffs only `Object.keys(after)` of config. A backup
  with only site-setting changes reports "Nothing would change" yet Apply
  changes them. Applying uses `Object.assign({}, existing, pending.siteSettings)`
  at entry level, so an imported `{persona:'mac'}` replaces an existing pause
  and deletes its other overrides; the worker then unsets `enabled/reason`,
  silently resuming protection. Partial config files pass as complete and
  silently reset omitted settings. A second-write failure is reported as total
  failure after config already changed.
- **Fix:** Diff and show site settings per origin plus removed config keys;
  merge imported entries field-by-field and never drop an existing pause unless
  the backup explicitly says so; treat partial config as a merge against current
  or reject it; report partial-apply state honestly. Add review/apply tests for
  each case.

### [ ] BUG-39 — Options rotation text ignores per-origin schedules and differs from popup/worker (medium)

- **Location:** `options/options.ts:1100-1105`, `:1139`;
  `popup/popup.ts:545-550`.
- **Problem:** Options prints "Automatic rotation is off" whenever global
  auto-rotate is false, while the worker's `GET_ROTATION_STATUS` reports the
  shortest enabled per-origin schedule and actually rotates it. With a global
  schedule and no stored timestamp Options says none exists while popup counts
  from now; the Options countdown never refreshes.
- **Fix:** Render Options from the worker status (the same source popup uses),
  or pass validated per-origin schedules into one shared formatter and tick it.
  Test per-origin-only, no-timestamp and paused schedule states.

### [ ] BUG-40 — Options tablist arrow keys work only once; focus is stolen to the heading (medium, accessibility)

- **Location:** `options/options.ts:3157-3172`, `:3201-3206`.
- **Problem:** Arrow handling calls `target.focus(); target.click();`, and the
  click handler moves focus to the panel `<h2 tabindex="-1">`. The next arrow
  event sees `activeElement === heading`, index `-1`, and does nothing. Home,
  End, Left and Right have the same single-step behaviour; heading focus has no
  visible style.
- **Fix:** Separate keyboard activation from pointer click: arrows/Home/End
  move selection and focus among tabs and leave focus in the tablist; only
  pointer/Enter/Space activation may move focus to the panel. Add an e2e
  repeated-arrow/Home/End test with activeElement assertions and visible focus.

### [ ] BUG-41 — Corrupt `ss_site_settings` is unsafe in both UIs; popup Resume reports success after a failed read (medium)

- **Location:** `popup/popup.ts:161-163`, `:626`, `:629`, `:679-707`;
  `options/options.ts:663`, `:2244-2261`, `:2413-2445`, `:2584-2595`,
  `:3618-3628`; `ui/site-settings.ts:95-108`.
- **Problem:** Raw UI reads accept a string/number/array as the settings map.
  Assigning `store[origin]` on a primitive is a silent no-op, so popup/Options
  actions report success with nothing stored; `renderSites` lists characters
  as origins; Reset reports success without clearing the corrupt key; the
  dead-channel fallback spreads characters into fields. Separately, popup's
  Resume ignores `lastStorageError` on its click-time fresh read, sees `{}` and
  reports "Protection resumed" while the pause remains.
- **Fix:** Validate the map/entry as plain objects at every UI read and inside
  the shared delta helper (display as empty, write through worker/whole-key
  removal to heal), check `lastStorageError` after every read before writing,
  and keep controls locked while a write is pending. Test string/array/map-with-
  corrupt-entry stores and a failed read on pause/resume/reset.

### [ ] BUG-42 — "Add override" on an existing origin deletes unspecified persona/geolocation fields (medium)

- **Location:** `options/options.ts:3545-3589`.
- **Problem:** Submitting the blank form for an existing origin deletes
  `persona` and `noiseOverrides.geolocation` whenever those inputs are blank,
  but leaves `timingJitter` alone when blank; clearing rotation also leaves an
  orphaned `lastRotation`. Editing only the schedule silently drops other
  overrides.
- **Fix:** Prefill the form from the existing entry and submit only touched
  fields (or provide explicit clear controls); drop `lastRotation` when
  `rotationHours` is removed. Test editing only one field preserves the rest.

### [ ] BUG-43 — A failed stats/diagnostics export disables Save and falsely claims settings were unreadable (medium)

- **Location:** `options/options.ts:2000-2050`, `:3002-3025`, `:3391-3413`.
- **Problem:** `lastReadError` is shared by config, stats and session reads.
  Export handlers call `reportReadFailure`, which unconditionally disables
  Save and inserts the "Your saved settings could not be read" banner, even
  though config loaded fine. A transient session error costs the user their
  unsaved edits.
- **Fix:** Scope read failures: only config read failures disable Save/show the
  config banner; stats/session failures toast their own action and keep the
  form usable. Test each failing export path with a healthy config.

### [ ] BUG-44 — Diagnostics UI misstates scope, hides corrupt entries, paints zeros after failed reads, and popup init rejection is unhandled (low)

- **Location:** `options/options.ts:528-532`, `:1117-1140`, `:1282-1313`,
  `:2106-2127`; `popup/popup.ts:852-866`.
- **Problem:** A copied report always defaults to `per-origin` and reports
  `protected: true` even with no web tab open; `lastReadError` is ignored when
  building the report and by `refreshStats()`, which overwrites real counters
  with zeros. `corruptSiteEntry`/`corruptSiteEntryAt` are recorded and
  documented but never rendered. Popup registers `main` for DOMContentLoaded
  without a rejection handler (the `.catch` branch only runs when the document
  is already loaded), so early failure leaves the popup stuck at "Checking…".
- **Fix:** Pass the effective `perOriginFingerprint` and use
  `protected:null/false` when no origin exists; guard stats/report reads on
  error; render the two corruption rows; wrap both popup init paths in one
  `.catch(reportInitFailure)`. Add tests.

### [ ] BUG-45 — `--out` guard protects only exact source-root names, not their descendants (high, tooling data loss)

- **Location:** `scripts/lib/out-guard.ts:92-119`; `scripts/build.ts:40`.
- **Problem:** `isPackageableOut` refuses `tests`, `images`, `.git` exactly,
  but an existing descendant such as `tests/e2e`, `images/tmp`, `.git/hooks`
  or `.git/config` is not equal to any protected name. `build.ts` then runs
  `rmSync(OUT, {recursive:true,force:true})`, deleting source/tests or git
  internals before the gate runs. The comment claims every source root is
  protected.
- **Fix:** Refuse any path equal to or inside a protected root (and `dist`
  elsewhere), using a separator-aware relative path check after resolving.
  Test every listed root and nested descendants as refused, and a scratch
  sibling as accepted.

### [ ] BUG-46 — Dev watcher ignores `ui/` and allows overlapping builds (medium, tooling)

- **Location:** `scripts/watch.ts:11-29`, `:34-72`.
- **Problem:** `ui/` is compiled at runtime and loaded by both pages, but is
  absent from `WATCH_DIRS`, so editing shared UI helpers never rebuilds
  `dist/`. A change during a running build starts another build that deletes
  and rewrites `build/`/`dist/` concurrently.
- **Fix:** Watch `ui/`, and serialize rebuilds (mark dirty and rerun once after
  the current child exits instead of spawning in parallel). Add a source/unit
  test for the watch list and scheduling helper where practical.

### [ ] BUG-47 — MAIN-world hardening: prototype-chain sampler lookup and inherited config keys (low)

- **Location:** `content/page_world_injector.ts:205-237`, `:404-412`.
- **Problem:** `MAIN_SAMPLE_SURFACES[id]` resolves inherited `Object.prototype`
  names (`toString`, `constructor`, …) and calls them as samplers instead of
  skipping unknown ids. `sanitizeConfig` uses `for…in` over bounds tables, so
  inherited enumerable properties can enter config with `undefined` bounds and
  write `NaN`.
- **Fix:** Use own-property checks/null-prototype tables for both. Add forged
  request and polluted-prototype tests.

### [ ] BUG-48 — Pause/resume/override never reloads tabs on non-default ports (low)

- **Location:** `options/options.ts:548-563`.
- **Problem:** `chrome.tabs.query({url: origin + '/*'})` uses a match pattern
  that cannot contain an explicit port, so `https://localhost:3000/*` matches
  nothing and the callback ignores the error. Those origins never auto-reload
  after a setting change.
- **Fix:** Query http/https tabs and compare `new URL(tab.url).origin` to the
  target origin. Add a fixture with explicit-port origins.

## 2. Improvements and optimizations

### [ ] IMP-01 — One rotation-schedule model shared by checker, alarm and status

- **Location:** `background/service-worker.ts:2438-2514`, `:2576-2606`,
  `:2999-3016`; `GET_ROTATION_STATUS`.
- **Problem:** Eligibility ("has valid rotationHours", enabled, lastRotation
  anchor, due arithmetic) is re-implemented at each call site; BUG-01/02/39 are
  the direct result of that drift.
- **Direction:** Extract a pure schedule evaluator that returns the effective
  global/per-origin due instants and next alarm time; have checker, alarm,
  status and Options copy consume it. Extend `GET_ROTATION_STATUS` with the
  per-origin schedule rows and armed state for Diagnostics (no new storage
  keys). Pin parity across the three consumers.

### [ ] IMP-02 — Cache persona derivation and canonical zone names per realm

- **Location:** `core/persona.ts:394-426`, `:871-906`; ISOLATED callers.
- **Problem:** Every `createPersona()` builds several `Intl.DateTimeFormat`
  objects and rebuilds locale/zone candidate lists; four ISOLATED hooks call it
  with identical `(seed, pin)` per frame. On an alias host the first call also
  probes 146 zones (~13 ms measured).
- **Direction:** Memoize `zoneReportName` results and `createPersona` by
  `(seed, pin)` when no host override is supplied, and replace the cold linear
  alias probe with a static canonical-name map generated beside the tables.
  Keep host-dependent test paths uncached/memo keyed by host. Pin call counts
  and alias-host behaviour.

### [ ] IMP-03 — Remove avoidable hot-path allocations in ISOLATED hooks and media helpers

- **Location:** `content/hooks_webgl.ts:315-320`, `:349-371`;
  `content/hooks_fonts.ts:98`; `content/page_world_injector.ts:4822-4823`;
  `content/hooks_media.ts:27`, `:283-286`.
- **Problem:** ISOLATED `getSupportedExtensions` re-filters and re-shuffles on
  every call, `getParameter` rebuilds its vendor-param list per call, font
  parsing recompiles regex literals, MAIN does not memoize group IDs while it
  memoizes device IDs, and `stableRoll` returns `1` when the hash helper is
  absent (which produces `undefined` codec entries in `getCapabilities`).
- **Direction:** Cache per-context extension output behind a fresh slice,
  hoist constants/lists, memoize group IDs, and return a bounded safe roll
  fallback. Add equivalence tests against the previous outputs and a missing-
  hash robustness test.

### [ ] IMP-04 — Add real-browser and behavioral regression coverage for the fixed seams

- **Location:** `tests/e2e/`, `scripts/tests/mainworld.ts`,
  `scripts/tests/worker-state.ts`, `scripts/tests/options.ts`.
- **Problem:** The VM fixtures model impossible APIs (no native brand checks,
  always-false matchMedia, JS-accessor `toJSON`, name-parameterized wrappers),
  so BUG-15/17/20-37 pass the unit suite. UI tests are largely source regexes,
  so BUG-38-44 pass too.
- **Direction:** Add focused unit suites with native-shaped fixtures and a
  small Playwright spec against the built extension exercising the real
  Chromium seams: font iteration, MQL listener with active mobile persona,
  audio write/copy round-trips, WebGPU info fields, media `JSON.stringify`/
  track IDs, Intl formatting, self-test page-check `match`, repeated Options
  tablist keys and import review. Keep tests independent of wall-clock values.

### [ ] IMP-05 — Keep every document and comment in step with the fixed behaviour

- **Location:** `README.md`, `AGENTS.md`, `SECURITY.md`, `CONTRIBUTING.md`,
  `manifest.json`, code comments.
- **Problem:** Several docs currently describe the intended contract while the
  code violates it (page-vs-self-test check, stats bridge anti-forgery,
  rotation scheduling, import review, notification click, `syncConfig` opt-out,
  watcher/runtime layout). Fixes will also change storage/message details.
- **Direction:** After the implementation pass, update the storage table,
  message contract, security/residual notes and UI copy to match the code;
  extend `scripts/verify.ts`/meta suites where a documented invariant can be
  pinned automatically. Final verification must start from a clean compile.

## 3. Features

### [ ] FEAT-01 — Extend the page-vs-self-test check to navigator, audio, fonts and media

- **Location:** `content/test_fingerprint.ts:267`, `MAIN_SAMPLE_SURFACES` in
  `content/page_world_injector.ts:343-403`, ISOLATED samplers.
- **Problem:** Page-check covers only canvas, WebGL, screen, timezone and UA,
  so audio noise parity (BUG-22), font stacks (BUG-32) and codec answers
  (BUG-29) can drift unseen. The injector already has a navigator sampler that
  the self-test never requests.
- **Direction:** Add `navigator` to the request ids, implement deterministic
  MAIN/ISOLATED samplers for a small audio buffer, font `check`/`measureText`
  and media codec answers, keep sentinel/unavailable rows out of `match`, and
  show the per-surface result in the existing Diagnostics card. No new globals
  beyond the existing concealed bridge; fully offline.

### [ ] FEAT-02 — Deterministic time-domain noise for `AnalyserNode`

- **Location:** `content/page_world_injector.ts:4008-4047`,
  `content/hooks_audio.ts` counterpart.
- **Problem:** Only frequency-domain analyser reads are shaped; a page can
  read the un-noised `getFloatTimeDomainData` / `getByteTimeDomainData`
  waveform and compare it with the noised frequency path.
- **Direction:** Wrap both methods on `AnalyserNode.prototype` using the same
  seeded audio tables/indexing as the existing analyser path, clamp float/byte
  outputs to native ranges, register native shape and count `audioCalls`.
  Pure function of `(seed, index)`; add golden vectors in both worlds.

### [ ] FEAT-03 — Make rotation notifications open Settings on click

- **Location:** `background/service-worker.ts:746-753`, `:2839-2845`;
  `manifest.json` notifications permission.
- **Problem:** Rotation and shortcut notifications are fire-and-forget: no
  notification id is set and there is no `chrome.notifications.onClicked`
  listener, so clicking the opt-in notification does nothing.
- **Direction:** Give rotation/toggle notifications stable ids, add an
  `onClicked` handler that opens the Options page via
  `chrome.runtime.openOptionsPage()` (and clears the notification), and pin
  listener registration + id mapping in worker tests. No new permissions or
  network access.

### [ ] FEAT-04 — Guard unsaved Options edits and round out per-origin intervals

- **Location:** `options/options.ts:2980-2997`, `options/options.html:132-139`.
- **Problem:** Dirty tracking exists but closing/reloading the control room
  silently drops "Unsaved changes (N)". Per-origin rotation offers only
  0.5/1/6/12/24 h while global rotation also offers 72/168 h and the worker
  accepts up to 8760 h.
- **Direction:** Add a `beforeunload` guard while dirty (skipped for the
  page's own intentional reload paths) plus a "Discard changes" action that
  restores stored values; add "Every 3 days" and "Every 7 days" to the
  per-origin select and keep validation/copy in sync. Add source/e2e coverage.

## 4. Notes

- Every item is intended to ship with a regression pinned in the listed suite;
  status boxes are ticked only after the fix and its test pass locally.
- Lower-priority observations that were not selected for this round are left
  out rather than listed as commitments.
