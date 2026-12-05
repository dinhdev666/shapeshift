# Changelog

All notable changes to ShapeShift will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Removed

- **The rotation log is gone, and with it the Rotation history card** — the
  extension runs with high privileges, so it now keeps the least it can: the
  per-rotation timeline (`ss_rotation_history`, capped at ten) was more log than
  debugging needs, and `ss_diagnostics` already carries the failures worth
  reporting. The worker records nothing, the popup and the Options fallback
  record nothing, and the Identity pane has no card, no "Clear history" and no
  pager. `initializeStorageInner()` removes the key on every startup, so a
  profile that still holds the old array drops it instead of leaving a log
  behind that nothing reads. `ss_rotation_info` (last rotation, lifetime count)
  is unchanged: it is one record the countdown needs, not a log.

### Changed

- **A refactor pass that removes duplication without touching behavior** — the
  service worker's four identical serialised-promise queues (diagnostics,
  statistics, site settings, rotation) and the eleven copies of the
  async-response boilerplate in the message router are one factory and one
  `respond()` helper now, each call site keeping the exact payload and error
  expression it had; the eighteen copies of the statistics counter guard across
  the hook files go through `globalThis.ssHookTrack` in
  `content/hook_support.js`; the MAIN world's two byte-identical `matchMedia`
  proxies share one factory and its two shadowed-accessor installers share one
  pair, with the descriptor flags, the property order and the `registerNative`
  labels unchanged; the Playwright and unit suites share the fixtures they had
  copied (`makeArea`, the injector realm loader, the audio fake, `defineNav`,
  the tab-query stub); `scripts/brand-spec.ts` moved to `scripts/lib/` next to
  the other libraries. The write-only `ssSeedEpoch` global is gone — 3.0.0 kept
  it as the signal a hook-level change was meant to consume, and nothing ever
  read it; `ssBumpSeedEpoch` stays. No behavior, wire format, storage layout or
  emitted fingerprint changes: `pnpm run verify`, the unit assertions,
  ESLint, Prettier, `tsc` and the benchmark all pass, and the documentation
  claims the audit found false (the loadable directory, the `ss_site_settings`
  owner, the Advanced panel, the accepted-origin set, the salt's scope) are
  corrected in the same pass.

- **The Playwright suite is TypeScript now** — `tests/e2e/` was the last
  hand-written JavaScript in the repository: six `.js` files (1976 lines) that
  carried their types in JSDoc instead of in the language. They are `.ts` now,
  with the JSDoc `@param`/`@returns` tags replaced by real annotations and the
  prose kept. Playwright transpiles the specs itself, so no build step changed.
  Two supporting pieces came with it: `tests/e2e/globals.d.ts` declares the
  page-side members the specs read but the DOM lib does not (`__ssHooksReady`,
  `webkitOfflineAudioContext`, `axe`, `navigator.deviceMemory`), and
  `tsconfig.e2e.json` is a second `tsc` project (`pnpm run typecheck:e2e`, also
  run by `pnpm run typecheck`) so the suite is type-checked rather than merely
  transpiled. `@types/node` is the one devDependency this adds.

- **The ISOLATED/MAIN handshake moves onto a private port (IMP-16)** — the two
  worlds used to talk through the page's own `window`: `SS_INIT_PAGE_HOOKS`
  carried the config and the seed in the clear, and the MAIN world posted its
  counters and its failed-surface list back as `window.postMessage`. Any
  `message` listener the page already had read all of it, and a page that forged
  the same messages could inject counts or consume the one-shot install latch.
  The handshake is now `{type:'SS_INIT_PAGE_HOOKS', protocol:1}` plus a
  transferred `MessagePort` — no config, no seed, nothing a listener can use —
  and the config and seed go over that port as `SS_CONFIG`, so the page holds no
  end of the channel and cannot read or write either direction. The
  `window`-message listener for `SS_STAT` is disarmed for good once the port
  exists, which closes the launderable statistics path rather than clamping it.
  Where no `MessageChannel` exists the bridge stays closed instead of falling
  back to a channel the page can read, and the opaque-frame retry opens a FRESH
  channel each time because a transferred port is dead on the sender.

### Fixed

- **The Manual-rotation status line clears the generate button** — the line under
  "Generate new identity" is the card's last row and `.card-note` carries only a
  bottom margin, so it sat flush against the button above it. It has the top
  margin it was missing now.

### Deferred

- **Six proposals from the round 2 audit are recorded here instead of in a
  proposals file, because they were deliberately not implemented.** Widening the
  seed from 64 to 128 bits would rotate every existing identity, so the
  determinism contract wins over the extra headroom. A hard ceiling on the
  derived per-surface seed is likewise not enforced: the value is already
  memoised per surface, and the ceiling it would duplicate lives in the MAIN
  world's config bounds, the Options slider and the tooling, so a fourth copy
  would be a rule with three spellings. The MAIN-world sweep that replaces
  ad-hoc `defineProperty` calls with the shared `defineProtoMethod` helper
  covers the sites where the descriptor flags are load-bearing and leaves the
  rest alone rather than churning every shim. The narrow phase of the
  worker-context audit was reduced to the channels a page can actually reach.
  The Options export snapshot is still a live read rather than a stored one.
  Finally, turning the tooling's type rules from a warning into a build block
  is deferred: the runtime sources are clean, the tooling and the suites are
  not, and a gate that fails on arrival would be switched off within a week.

## [3.0.0] - 2026-11-22

### Added

- **The page-reachable members are shaped like natives (P2 native shape)** — a
  native WebIDL operation or accessor is not a constructor: it owns no
  `prototype` and `Object.getOwnPropertyNames(fn)` is exactly
  `['length','name']`. Every replacement this extension installed was a
  `function` expression, so one loop over any patched prototype answered
  "hooked" without reading a single spoofed value, and `delete fn.prototype`
  cannot fix it (the property is non-configurable). Replacements are created from
  method/accessor shorthand now, through one factory plus a re-shape pass that
  runs over the same registry the `toString` guard uses — so the mask and the
  shape cover exactly the same members by construction. The `toString` guard
  itself is the first beneficiary: `Function.prototype.toString` is the most
  probed function on the web. Constructors the page legitimately constructs
  (`Worker`, `SharedWorker`, `RTCPeerConnection`, the `Intl` constructors) are
  exempt explicitly, and a member whose wrapper failed to install is recognised
  by the engine's own `[native code]` answer and left alone. Measured against a
  no-extension baseline over 2331 page-reachable members: zero constructible
  members added, zero removed.

- **The timezone persona is pinned to the host's country (ORACLE-22, IP
  plausibility)** — the zone pool matched DST signatures only, and whole
  continents share one: `Asia/Bangkok`, `Asia/Jakarta`, `Asia/Phnom_Penh` and
  `Asia/Vientiane` all answer `[+420,+420]` like `Asia/Ho_Chi_Minh`, so a
  Vietnamese address could claim Indonesia beside a Vietnamese IP. Candidates now
  also have to be in the host zone's own ISO country, which leaves the offset
  (and therefore `getTimezoneOffset()`) honest and makes the IANA name match the
  network. Two related fixes ride along: a host zone spelled as a tzdb alias
  (`Asia/Saigon` where the table says `Asia/Ho_Chi_Minh`) is resolved through
  `Intl` before the country lookup, and the REPORTED zone is the canonical name
  the engine itself answers — a name missing from
  `Intl.supportedValuesOf('timeZone')` is a one-line oracle. The Date zone label
  is suppressed when ICU can only answer the bare offset (`GMT+08:00`), and the
  worker shim mirrors the page's gates for locale and zone, so neither realm
  reports a persona the other leaves native.

- **The worker realm is native-shaped, carries only the surfaces the page
  spoofs, and cleans up after itself** — the generated shim builds every
  replacement from shorthand (no `prototype`), copies the live accessor's
  `enumerable` flag, and defines an accessor only when the persona carries a
  usable value, so a build with the User-Agent surface off cannot make a worker
  answer `undefined` beside a page answering the host value. On a positively
  identified anti-bot challenge frame it deletes the `ssBuildWorkerShim` global
  it published, which used to survive on exactly the document where invisibility
  matters most (`core/antibot.js` is the source of truth for the lists, and a
  parity assertion fails if they drift).

- **`navigator.webdriver` and the `chrome.*` shadowing are gone (P2)** — both
  changed the SHAPE of a native object to hide a value that was already correct:
  `webdriver` is false on any non-automated browser, and rewriting
  `chrome.app` / `chrome.loadTimes` / `chrome.csi` to `undefined` produced a
  `window.chrome` no real Chrome has while making `chrome.csi()` throw inside
  page code. They were removed rather than gated, because the honest signal
  (worker/permissions/storage consistency) changes values, not shapes.

- **A Cloudflare challenge is no longer patched (the "Just a moment..." loop)** —
  a managed challenge is served at the destination URL, so no match pattern can
  single it out, and the interstitial is a document the extension used to hook
  like any other page. The result was a browser whose JavaScript `navigator`
  values were rewritten while the HTTP request headers still described the real
  machine, which Cloudflare's own documentation names as an unsupported
  configuration and answers with another interstitial. `core/antibot.js` decides
  before anything is installed: the widget hosts
  (`challenges.cloudflare.com`, `hCaptcha`, `reCAPTCHA`, Arkose, PerimeterX,
  DataDome, Kasada, GeeTest), the challenge-platform path, and the interstitial's
  own markup and `/cdn-cgi/challenge-platform/…/orchestrate/` script. On a match
  the bootstrap returns before the salt read, the KDF and the page-world
  handshake, so the challenge sees exactly the browser it would see with the
  extension uninstalled, and protection resumes on the page the challenge
  unlocks. The guard reads the URL and the DOM only, writes no storage, and
  never pauses the origin. `scripts/tests/antibot.ts` pins both directions
  (a missed challenge and an over-eager skip).

- **The keyboard shortcuts are documented (PROP-38)** — `Ctrl+Shift+Y` (pause
  this site) and `Ctrl+Shift+P` (new identity) shipped in the manifest and were
  named nowhere, so the only way to discover them was
  `chrome://extensions/shortcuts`. The README has a shortcut table now, and
  `scripts/verify.ts` fails when a manifest command key is undocumented.
- **A `useragent` commit scope (PROP-32)** — `content/hooks_useragent.js` shipped
  for four rounds without one, so a UA fix had to borrow a neighbouring surface's
  name. The scope table in CONTRIBUTING.md and `scripts/commit-msg.ts` both
  gained it, and `scripts/tests/commits.ts` now derives the surface scopes from
  the hook files so the next hook cannot land scopeless.
- **The commit message standard is a gate now** — `scripts/commit-msg.ts`
  checks a message against CONTRIBUTING.md section 5 (type, scope, subject,
  blank-line, breaking-change and revert rules) and
  `.github/workflows/commit-lint.yml` runs it over every commit a push or a pull
  request adds, so a non-conventional message is reported in seconds instead of
  surviving in the history. A pull request is judged by the validator on the
  base branch, not by the copy it carries, so a contribution cannot loosen the
  rule that checks it, while a push is judged by the copy it carries, so a rule
  change and the message that needs it can land together. The subject limit
  counts characters rather than UTF-16 units, one scope per commit is enforced,
  and a range that `git` cannot resolve (a new branch, a manual run, a
  force-push) falls back to the whole reachable history instead of failing the
  job. `pnpm run lint:commits` runs the same check locally, and
  `scripts/tests/commits.ts` pins every rule, the examples printed in
  CONTRIBUTING.md sections 5.4 and 5.9, and the agreement between the type and
  scope tables and the script's lists.

### Changed

- **Duplicated install plumbing and unreferenced exports were removed** — every
  `content/hooks_<surface>.js` file carried its own byte-identical copy of the
  same `safeWrap` wrapper and of the SHAPE-13 comment that explains it. The
  wrapper now lives once in `content/hook_support.js` as `ssHookWrap`, a manifest
  dependency the hook files alias in one line; the surface label and the debug
  flag are arguments, so the two hooks that never logged still never log. The
  service worker's zeroed `ss_stats` record is one `emptyStats()` factory instead
  of two identical literals. Five `ss*` globals that nothing in the runtime, the
  gate or the suites read are gone — `ssCreateMulberry32` (and the superseded
  Mulberry32 implementation behind it), `ssConfigDefaults`,
  `ssConfigBooleanKeys`, `ssConfigGroupKeys` and `ssPersonaHost` — along with the
  schema-derived key lists that existed only to publish two of them. No
  behaviour, wire format or storage layout changes. `core/hash.js`'s seed-epoch
  accessor (`ssSeedEpoch`) is deliberately kept: it is the signal the salt- and
  config-change paths bump, and the comment there records that consuming it is a
  pending hook-level change.

- **`tests/e2e/.gitkeep` was dropped** — the directory has held real specs for
  several releases, so the placeholder was the one file in the tree nothing
  referenced.

- **The User-Agent and language surfaces ship off by default (header
  consistency)** — both are derived from request headers an MV3 content script
  cannot change, so a JavaScript-only value is a self-declared mismatch beside
  the `User-Agent` / `Sec-CH-UA-Platform` / `Accept-Language` the server already
  received. `enableUserAgentProtection` and `navigator.shuffleLanguages` both
  default to `false`; the toggles still patch when turned on, and the Options
  copy states the trade-off. See **Protected surfaces** and **Limitations** in
  `README.md`.

- **Thirteen commit messages were rewritten to the standard** — the six
  GitHub-generated "Merge pull request #N ..." merges became
  `chore: merge pull request #N from <branch>`, and seven commits whose scope was
  outside the section 5.3 table (`docs(changelog)`, `feat(privacy)`,
  `feat(worker,ui)`, `fix(frames)`, `fix(salts)`, `fix(test,audio)`,
  `test(persona)`) took the documented scope for the area they touch. The rewrite
  changed messages only: every tree, author, committer and date is byte-identical
  to the history it replaces.

- **The gates pin what they used to sample (PROP-30, PROP-31, PROP-33, PROP-35,
  PROP-37)** — BUILD.md's typecheck list is parsed and compared with
  `tsconfig.json` in both directions (it said five files while nine were
  checked, and never named `content/bootstrap.js`); the unit suite pins the
  suite set by name instead of by count, so a renamed suite cannot quietly drop
  its assertions; the ghost-message-type scan reads every UPPER_SNAKE code span
  in the documents instead of one hand-written name; BUILD.md lists the suites
  that ship; and the CI icon step reports an *added* image too, which
  `git diff --exit-code` could not see.
- **The documentation follows the code it describes (PROP-34, PROP-36, PROP-39)**
  — ARCHITECTURE.md §9 lists every script, the MAIN-world worker shim and the
  ambient declaration file (a suite now derives the script list and fails on a
  missing entry), §5 documents `SS_DIAGNOSTIC` and `SS_GET_SALT` and describes
  the `SS_INJECT_MAIN` dedupe as it really works (per document, not per
  tab+frame); README.md and AGENTS.md no longer open with a thirteen-surface list
  beside a nineteen-row table; and the README's "Debug mode" now names the switch
  that exists, "Debug logging". Both stale phrasings are banned clauses in the
  gate.
### Fixed

- **The audit round emptied the remaining shortcut paths (IMP-01 … IMP-26)** —
  the worker reloaded every open tab on a rotation unless
  `reloadTabsOnRotation` was explicitly off, while the schema default is off
  (`!== false` instead of `=== true`); a stored salt that failed validation was
  returned to a page without a word, and a salt that turned unusable in place was
  cached forever; the reuse-partitioned salt key was adopted without the check
  the first read applies; `DEVICE_MEMORY` reported 1 installer failure per report
  instead of at least one; the sites pane re-read the whole settings map once per
  origin inside a loop; a rejected `chrome.tabs.reload` still counted as a
  reloaded tab (options) and a persona pin never reloaded the tab it applied to,
  so the open page kept the old OS family while the toast said otherwise; the
  options page watched `ssConfig` and the site map but not `ss_rotation_history`,
  `ss_rotation_info` or `ss_stats`, so a page sitting on Identity kept saying "No
  rotations yet" while the schedule worked; the popup hid the whole rotation strip
  on a failed read, which a user cannot tell apart from "auto-rotation is off";
  two domain fields ignored Enter (`IMP-26`); and an empty field answered with
  silence instead of a message. `IMP-16` (splitting the 5,967-line MAIN-world
  injector) and `IMP-27` (a `declarativeNetRequest` rule for `Sec-CH-UA`) are
  deliberately not in this round — the first is a pure refactor with no
  observable change and no test that could fail it, and the second needs a
  manifest permission the remaining high-entropy headers do not justify.
- **The worker realm could be interrogated for the host identity (IMP-04, IMP-05,
  IMP-06)** — the shim shadowed `navigator.platform`, `language` and `userAgent`
  but never `Intl`, so a blob worker answered the host's real
  `Intl.DateTimeFormat().resolvedOptions()` — the exact probe the shim's own
  GAP-70 note names — beside a spoofed UA in the same realm; `WorkerNavigator`
  exposes `userAgentData` and that member still reported the host's brand list
  and platform; and the `Date.toString` substitution used one zone label frozen at
  install time, so `new Date(0).toString()` named the summer zone in winter. The
  shim now reports the persona's locale/zone on all eight `Intl` constructors
  (registered with the same native-text guard the Date members use), shadows the
  client hints with the native name, flags and source text, and picks the zone
  label by the date's own offset.
- **Three locale and arity tells closed in the page realm (IMP-12, IMP-14, IMP-13)**
  — `(1234.5).toLocaleString()` and `"a".localeCompare("b")` still formatted with
  the HOST locale while `new Intl.NumberFormat().format()` beside them used the
  persona's, in one expression and no worker; the `Atomics.wait` wrapper declared
  a fourth parameter, so `.length` was 4 where the platform says 3; and the screen
  persona could pick a panel smaller than the real display, which lets a maximised
  window read `innerWidth > screen.width` — a state no real machine is in. The
  panel pick now walks its weighted table from the seed's choice to the first
  family that covers the host's real screen (falling back to the host's own size),
  so it stays deterministic per origin.
- **The gates and the docs say what is true (IMP-17 … IMP-22)** — `onStartup`'s
  whole body (salt, stats, expired pauses, both alarms) had no test at all: the
  stub accepted the listener and threw it away, so the harness now records it and
  the suite fires it; `GET_ROTATION_STATUS` gained its first test, covering the
  global, per-origin and nothing-armed answers; the CHANGELOG check only caught a
  manifest version BEHIND the newest release, so a bump that skipped the release
  notes passed and now fails the other way too; the `URL.pathname` scan read one
  non-recursive directory and missed the one occurrence left, in
  `tests/e2e/helpers.js` (which resolved `D:\D:\...` on Windows) — the scan is
  recursive and the helper uses `fileURLToPath`; CONTRIBUTING.md's launch-timeout
  line said 30 s where `playwright.config.js` says 60 s; and BUILD.md now lists
  `dev`, `bump` and `typecheck`.
- **The panels announce themselves (IMP-23, IMP-25)** — the identity card is where
  the rotation interval is chosen and said nothing about when the schedule would
  fire, so it now prints the last and next rotation from the same read the other
  counters use; a pane switch replaced the whole accessible subtree and left focus
  on the sidebar button, so the new panel's heading takes focus and the header
  block is a live region; and a disabled popup switch painted exactly like a live
  "off" one, kept its hover accent and its "Toggle protection for this site"
  promise while firing no `change` at all.
- **The page could read the real machine off the realm object (GAP-26)** — the
  MAIN install shared its pre-patch navigator values on `window.__ssRealm`, so one
  property read answered the host's true core count and memory beside a persona
  that claimed different ones. The captured base is a closure variable now and the
  exposed object carries only what sibling hooks need.
- **One origin could hold two devices depending on a frame's security status
  (GAP-27, GAP-28)** — the scoped salt and the seed used `crypto.subtle` when the
  realm had it and a plain fold when it did not. `SubtleCrypto` is `[SecureContext]`,
  so a `data:` iframe inside an https page (whose scope resolves to the parent
  origin) derived a different salt and a different seed from its own parent: two
  machines inside one page, stable for the life of the frame. Both derivations are
  realm-independent now, and a transient `deriveBits` failure can no longer flip a
  single load.
- **`OffscreenCanvas.convertToBlob()` answered pristine pixels (GAP-29)** —
  glyph rasterisation through an offscreen canvas bypassed the noise entirely, in
  both worlds. It runs the same snapshot/noise/restore dance as `toDataURL`.
- **`toBlob` dropped the encoder's `quality` argument (GAP-30)** and
  **`RTCPeerConnection`, `Worker` and `SharedWorker` introduced themselves
  (GAP-31, GAP-32, GAP-57)** — a page asking for a 0.3-quality JPEG got 0.92,
  `String(Worker)` printed hook source, `getStats` was named `'value'`, and every
  patched accessor printed `get x() { [native code] }` where Chromium prints
  `function get x() { [native code] }`.
- **A page-visible bookmark named the protection (GAP-46)** — the worker shim
  builder survived the install as `window.ssBuildWorkerShim`.
- **Reads in opaque frames were never counted (GAP-47)** — the statistics bridge
  posted to `location.origin`, which is `'null'` in a `data:` or `srcdoc` frame,
  so `postMessage` threw and 100 canvas reads added nothing.
- **Three surfaces swallowed their own failures (GAP-41)** and the diagnostics
  record could not name a failing surface (GAP-42, GAP-43, GAP-56) — WebGL, Audio
  and Geolocation never pushed to `ssHookFailures` while the other eleven did, three
  name-derived ids disagreed with the labels the same file pushed, one failure could
  count twice and print "3 of 2 installers failed", and the record stored only a
  number.
- **A pending statistics batch was posted twice (GAP-45)** — `pagehide` and
  `beforeunload` both flushed, so every counter read exactly 2x.
- **The WebRTC constructor was wrapped twice (GAP-44)** — the one patch in its file
  without `isPatched`/`markPatched`, on frames that match both `match_about_blank`
  and `match_origin_as_fallback`.
- **The popup reported protection, and a pause that was never stored, on
  `chrome://` and `file://` tabs (GAP-33)** — the origin guard could never fire, so
  the hero claimed "13 of 13 modules shaping this origin" and the toggle toasted a
  pause while the worker had refused the write. Only `http(s)` pages are
  protectable now; everything else renders an explicit unsupported state.
- **A failed injection was recorded as a skip (GAP-49)**, **the popup's fallback
  rotation overwrote its own error toast (GAP-50)**, **"Export config" wrote a file
  its own importer rejects and toasted success after a failed read (GAP-51)**, and
  **"Clear overrides" destroyed a site's persona, rotation and noise overrides from
  one click (GAP-52)**.
- **A config read failure was silent (GAP-36)**, and **`__proto__` survived
  validation (GAP-37)** — a page that could not read storage ran on defaults with
  nothing recorded, and an imported `{"__proto__": {...}}` set a key the UI never
  shows.

- **The handshake accepted a config that was missing keys (GAP-01)** — the MAIN
  world installed whatever `SS_INIT_PAGE_HOOKS` carried, so any page script could
  post a partial payload and reshape one surface at a time. The payload must now
  carry every top-level boolean the config declares or the install is refused
  without latching, and `SECURITY.md` states plainly that the sender still cannot
  be authenticated.
- **A module worker still reached the page unshimmed (GAP-02)** — the classic
  branch prepended the worker shim before `importScripts`, the module branch
  forwarded the call and the shim never ran, so an audio or canvas read inside a
  module worker was native. The module branch now emits its own shim blob first.
- **Two audio reads bypassed the noise (GAP-03, GAP-04)** — a channel view handed
  back the raw sample through `Object.getOwnPropertyDescriptor`, and `readPixels`
  keyed its noise on the position inside the destination array, so one pixel
  answered differently depending on how the region was cropped (a real GPU does
  not) and bytes the driver never wrote were perturbed too.
- **Three patches changed only descriptor flags and protected nothing (GAP-05,
  GAP-09)** — `document.hidden`, `document.visibilityState` and the ISOLATED
  `Intl.DateTimeFormat` wrapper re-defined natives with the real values, and the
  enumerability flip (or the replaced constructor) was a one-line proof that the
  extension was installed. `navigator.webdriver` kept its value but lost the
  native enumerable flag; all four now match the platform, and the visibility
  accessors are no longer re-defined at all.
- **The two worlds disagreed about the same machine (GAP-06, GAP-07)** — the
  battery, gamepad, `performance.memory` and connection hooks landed on the
  INSTANCES, so `Object.getOwnPropertyNames(navigator)` listed the extension while
  the native prototype getters still answered the host's real downlink and rtt,
  and `getGamepads()` answered `[]` in one world and four nulls in the other where
  Chromium reports eight slots.
- **The audio wrappers changed the native arity and error contract (GAP-08)** —
  `fn.length` was 3 where the IDL says 2, and `getChannelData()` or
  `copyFromChannel({length: 1}, 0)` succeeded here where the native throws
  `TypeError`; non-canonical calls are delegated now.
- **One statistics shape was uncapped (GAP-10)** — the single-category
  `SS_STAT` branch skipped the per-window budget entirely, so a page could inflate
  a counter the popup displays by posting the same message in a loop.
- **The self-test's debug log could never print (GAP-11)** — `debug` was snapshotted
  before the stored config existed, so `dlog` was a permanent no-op even with debug
  enabled in Options.
- **The Options fallback rotation skipped half of a rotation (GAP-12)** — when the
  worker did not answer, the page removed the salts and stamped the rotation info
  but never advanced `ss_salt_generation` (so a bfcache-restored tab kept serving
  the old identity) and never appended to `ss_rotation_history`.
- **A save merged onto the load-time snapshot (GAP-13)** and **the popup's
  dead-channel fallback wrote the whole site map (GAP-14)** — the first could
  revert a change another context had made since the page opened, the second could
  overwrite every other origin's settings; both now apply a delta on the freshest
  read.
- **The config mirror ran in every frame of every tab (GAP-15)**, **page contexts
  read-modify-wrote `ss_diagnostics` outside the worker's queue (GAP-16)**, and a
  **per-site noise override was clamped against a key that does not exist
  (GAP-17)**, which meant "no clamp" for the one control it was written for.

- **A patched function still introduced itself (SHAPE-01, SHAPE-04, SHAPE-05)** —
  `Function.prototype.toString` answered `function toString() { [native code] }`
  for its own patched body, a spoofed copy carried its own accessors where the
  real object has none, and `Atomics.wait` was replaced without being registered
  with the patch guard. Each one is a single line a page can read to prove the
  extension is installed.
- **`RTCPeerConnection.length`, `requestAdapter` and `ontouchstart` disagreed with
  the browser (SHAPE-02, SHAPE-03, SHAPE-07, SHAPE-09)** — the WebRTC wrapper
  reported arity 2 where Chromium reports 0, `navigator.gpu.requestAdapter` was an
  own enumerable property instead of a prototype accessor, a non-touch persona
  still answered `'ontouchstart' in window === true` beside `maxTouchPoints: 0`,
  and the spoofed `Intl` formatters reported a locale their own options
  contradicted. The ISOLATED touch hook also passed a string where
  `ssCreatePersona` expects `{ pin }`, so it drew a different identity from its
  three siblings.
- **One throw in the page preamble could switch off every surface (SHAPE-10)** —
  the MAIN install set its `installed` latch before running the patch list, so a
  failure half-way left the page native while the realm still claimed success.
  The install is all-or-nothing now: a failure un-arms the latch, reports itself,
  and a later handshake can retry.
- **The two worlds could name two different Chrome releases (SHAPE-11)** — the
  ISOLATED hook and the MAIN injector picked from different candidate sets and
  spliced the host's major onto another release's build, so
  `navigator.userAgent` and the User-Agent client hints could describe builds
  that never shipped. One shared policy picks a real release and keeps the host's
  own version when the table is older than the browser.
- **A clean subframe erased the failures of a broken one (SHAPE-12)** — every
  frame wrote `ss_diagnostics.failedInstallers`, so a page whose top frame was
  failing reported 0 as soon as any healthy frame loaded. Only the top frame sets
  the count; a subframe may raise it, never lower it.
- **The control room hid the channels the worker writes (SHAPE-13, SHAPE-17)** —
  `safeWrap` swallowed a whole-surface failure without naming the surface, and
  Diagnostics never rendered `bootstrapFailureReason`, `lastWorkerError` or a
  failed per-origin rotation. All three are visible now, and a failed scheduled
  rotation is reported instead of only logged.
- **The per-origin override merge replaced whole groups (SHAPE-14)** — pinning one
  sub-key of `navigator` dropped the other two, and unknown sub-keys travelled
  into the hooks. The merge is per key and whitelisted.
- **An out-of-range number was reset instead of clamped (SHAPE-26)** — a config
  value just outside its bound snapped to the default, so a deliberate 0.95 noise
  level became the shipped default. It is clamped to the bound it exceeded.
- **A migration step that returned a new object was discarded (SHAPE-25)**, and
  **the persona tables advertised an OS family validation rejects (SHAPE-27)**.
- **The popup and the Options page disagreed about rotation (SHAPE-18, SHAPE-19,
  SHAPE-20, SHAPE-21, SHAPE-22, SHAPE-23)** — the rotation fallback broke the
  reload contract and skipped the salt guard, an import or a sync pull wrote
  `ssConfig` without re-arming the alarms, rotating a site with no entry created a
  phantom one, the persona tile ignored a per-origin pin, the rotation state was
  hidden while only per-site schedules were armed, and "Clear overrides" reported
  success without checking its write.
- **The self-test's failure sentinels had no explanation (SHAPE-15)**, and **the
  `SS_STAT` clamp was applied per message instead of per flush window
  (SHAPE-16)**, so a burst could inflate one counter past the cap.

- **One page could advertise several devices (CORE-14)** — a per-origin salt was
  generated and written on first use, so every frame that started before the
  first write landed generated its own and the last writer won. A document with
  four frames then held four personas: a top page reporting macOS beside a
  `srcdoc` frame reporting Linux, measured by
  `tests/e2e/extension.spec.js`. A per-origin salt is now *derived* from the
  install salt (PBKDF2, fixed iteration count), so frames compute the same value
  without a write, and the install salt itself has one writer: a content script
  that does not find it asks the worker (`SS_GET_SALT`) instead of creating a
  second root. A per-origin rotation now writes an explicit override, because
  re-deriving after a *delete* would reproduce the same identity.
- **Two settings pages could undo each other's site rules (CORE-02)** — the
  popup, the Options page and the service worker each read the whole
  `ss_site_settings` map, changed one origin and wrote the map back. A save based
  on a snapshot taken before an `await` reverted whatever else had landed in
  between, so pausing a site from the popup could delete a persona pin saved
  seconds earlier in Options. Every writer now sends the *change*
  (`SS_UPDATE_SITE_SETTING`) and the worker merges it origin by origin inside one
  serialised read-modify-write, answering with the entry it stored and the fields
  it dropped.
- **"Rotate this site" reported a rotation that never happened (CORE-06)** — with
  per-origin fingerprints off, the whole profile shares one salt, so removing the
  per-origin key changed nothing while the handler still bumped the generation,
  reloaded tabs and answered `{ success: true }`. It now refuses with
  `code: 'per-origin-disabled'`, and the popup and the Sites panel turn that
  refusal into "this needs per-origin fingerprints - use Generate new identity"
  instead of a success toast.
- **A paused site was decided in two places (CORE-03)** — the content bootstrap
  re-derived "is this origin protected?" by parsing `pausedUntil` itself, so it
  disagreed with the popup for a numeric deadline or an unparseable timestamp and
  either skipped hooks on a protected site or installed them on a paused one. It
  asks `ssOriginEnabled()` in `core/config.js` now, which is also where a corrupt
  deadline is recorded for Diagnostics.
- **The audio hook could be read around (ORACLE-06)** — `AudioBuffer` exposes the
  same samples three ways. `getChannelData()` was noised, but `copyFromChannel()`
  and `copyToChannel()` reached the untouched buffer, so a few lines of page code
  produced the real device's audio fingerprint while the hook looked healthy. All
  three paths now share one noised view.
- **`navigator.plugins` and device enumeration answered with structures the
  platform never builds (ORACLE-16)** — the spoofed plugin list was a plain array
  with the right contents and the wrong shape (`Object.keys` listed one index, the
  `Plugin` entries had no methods), which is a stronger tell than the mismatch it
  was meant to hide. The list now has a real `PluginArray` shape, and
  `enumerateDevices()` answers with `ss-`-prefixed ids that stay stable per
  origin.
- **A desktop persona reported touch points and `ontouchstart` (ORACLE-08)** —
  the touch hook and the navigator hook each decided touch support from their own
  hash, so a Windows persona could carry `maxTouchPoints: 5` and a Mac persona
  could advertise `ontouchstart` while reporting zero points. Both follow the OS
  family in the persona record now.
- **A spoofed time zone could not survive a daylight-saving boundary
  (ORACLE-22)** — hashing today's UTC offset returned a different zone on the
  other side of the change, so the same site saw two identities a few months
  apart. The zone comes from the seed plus the host's plausible zone list, so the
  current offset never reaches the derivation.
- **`resolvedOptions()` leaked the patch (ORACLE-03)** — the `Intl` formatters
  returned a plain object from `resolvedOptions()`, and their own `toString()`
  named the wrapper, which told a page exactly which constructors had been
  patched. The returned object keeps the native prototype and the wrappers report
  `[native code]`.
- **The font hook could only add fonts, never hide one (ORACLE-14)** — masking a
  font list was implemented as "upgrade absence to presence", so a page probing
  for a font the persona should not have still measured it.
- **The WebRTC policy select reverted on save** — Options also wrote the legacy
  `mode` key, the flat config won, and the chosen policy silently returned to its
  default on the next load.
- **A `Proxy` around an audio buffer changed its identity (BUG-08)** — the patched
  view lost `instanceof`, `byteLength` or its typed-array surface, which is both a
  broken buffer and an oracle. The wrapper preserves the view contract.
- **An unexpected throw inside a router handler was invisible** — the worker
  records `lastWorkerError` / `lastWorkerErrorAt` in `ss_diagnostics`, so
  Diagnostics can show a handler that is failing silently instead of a worker that
  merely looks idle.

- **Frames with an opaque origin read the real device (round 1, P0)** —
  Chromium never injects a `world: "MAIN"` content script into a document whose
  origin is opaque, so a single `document.write('<iframe srcdoc=…>')` produced a
  realm where the ISOLATED half ran and the hooks did not: `about:blank` and
  `srcdoc` frames answered with the host CPU count and the host language list
  while their parent answered with the spoofed ones. The bootstrap now resolves
  the frame's inherited scope from `location.ancestorOrigins`, asks the service
  worker to inject the page-world script through `chrome.scripting`, and repeats
  its handshake until the injector answers. This is the only reason the manifest
  requests the `scripting` permission and `<all_urls>` host access; both grant
  no network access and the content scripts already match every URL.
- **A frame could be injected twice (round 1)** — two delivery paths to the same
  realm meant two closures, so the per-closure latch each one kept could not see
  the other. The second pass re-installed every hook on top of the first and
  re-derived the relative navigator fuzz from an already-spoofed base, leaving
  the child frame one core count away from its parent — a cross-frame oracle.
  The latch now lives on the realm, the real navigator values are captured once,
  and the worker deduplicates injection requests per tab and frame.
- **The injector rejected its own handshake in an opaque frame (round 1)** — an
  opaque document reports `location.origin === 'null'` while a message posted to
  itself arrives with the origin it inherited, so the strict equality check
  discarded the genuine `SS_INIT_PAGE_HOOKS` message. The sender must still be
  this same window; the accepted set is now built from the document's own origin
  plus the origins it inherited.

- **The patch itself was the fingerprint (GAP-58)** — every shadowed native was
  redefined `enumerable: false`, but Chromium's prototype getters and methods are
  enumerable, so one `Object.keys(Navigator.prototype)` count answered 69 where a
  clean browser answers 83 and named the extension outright. Every replacement now
  copies the flags off the descriptor it replaces.
- **`window.__ssRealm` named the product (GAP-59)** — the install latch was an own
  property on `window`, so `'__ssRealm' in window` was `true` and its value carried
  the brand string. The latch is closure state now.
- **A wrapped constructor lost its prototype (GAP-60)** and **two own methods
  appeared on `RTCPeerConnection.prototype` (GAP-68)** — a wrapped constructor did
  not carry `constructor`/`prototype` the way a native class does, and the patched
  methods were own properties where the natives live on the prototype. Both land
  with native flags now.
- **A plugin shim printed its own source (GAP-62)** and **the `plugins` and
  `mimeTypes` proxies hid native own keys (GAP-73)** — the shim's `toString` was
  not registered as native, and the proxies answered `ownKeys` without the native
  index and name entries, so `Object.keys(navigator.plugins)` disagreed.
- **`document.fonts.check` was an own property of the instance (GAP-69)** — the
  patch sat on the object instead of `FontFaceSet.prototype`.
- **`Date.prototype.toString()` kept the host zone label (GAP-74)** — the persona
  moved the zone but the rendered label still read the host's, which disagreed with
  `Intl.DateTimeFormat().resolvedOptions().timeZone` in the same realm.
- **A WebGL canvas exported un-noised pixels (GAP-72)** and **`toDataURL` never
  counted (GAP-84)** — `HTMLCanvasElement.prototype.toDataURL` did not take the
  snapshot path the 2D hooks use, so a WebGL canvas's output escaped, and the
  counter Diagnostics reads was never incremented.
- **The persona was not stable within one document (GAP-76)** — `readHost()` re-read
  the live DOM on every call, so a surface that installed after another had already
  spoofed `navigator` derived a second persona in the same page. The host readings
  are memoised per document now.
- **A settings change never reached an installed hook (GAP-77)** — the hooks
  snapshotted `ssConfig` at install time, so toggling a surface off kept
  intercepting until reload.
- **The type gate skipped five of the eleven content files (GAP-78)** — files with
  no `// @ts-check` pragma were never checked, so a type error in them was
  invisible. All eleven are covered.
- **A stored salt was used without validation (GAP-79)** and **`perOriginFingerprint:
  false` bypassed the KDF (GAP-80)** — a non-hex or truncated salt silently seeded
  every origin, and with per-origin off the seed did not include the origin at all,
  so every site shared one device. Both paths validate and derive now.
- **The popup reported protection on unprotectable pages (GAP-65)** and **lied again
  when its storage read failed (GAP-81)** — `chrome://`, `file://` and extension
  pages cannot be shaped, and an unreadable store read as "protected". Both say so.
- **Settings opened dirty on a fresh profile (GAP-66)**, **"Mask font list" could
  not be turned off (GAP-67)**, and **a save silently dropped nested keys
  (GAP-90)**. A save now persists exactly the toggle that was changed.
- **"Light" silently turned WebRTC protection off (GAP-64)** — a preset that reads
  as "less noise" disabled a whole surface. It no longer does.
- **Statistics totals were re-clamped on every flush (GAP-63)** — a counter past
  100 000 was clamped back on each write, so the number moved backwards.
- **The most destructive button had the least legible label (GAP-82)** and **hook
  health reported success with no data (GAP-83)** — an empty diagnostics record is
  no longer counted as healthy.
- **Half the hook files re-wrapped their natives on a second install (GAP-85)** —
  a second ISOLATED injection is real Chromium behaviour, and the files without an
  `isPatched` guard wrapped their own wrapper.
- **A corrupt `ss_site_settings` string was smeared into junk origins (GAP-86)**,
  **the bootstrap's origin regex diverged from the salt scope (GAP-91)**,
  **`file://` dirtied the diagnostics (GAP-92)**, and **the config defaults aliased
  the module's group objects (GAP-93)**. One read now decides the shape, and each
  write reports what it dropped.
- **A frozen prototype disabled every MAIN hook silently (GAP-89)** and **13 % of
  the IANA zones had an empty eligible pool (GAP-94)** — a define that threw took
  the whole install down with no report, and a zone with no DST-compatible
  alternative could not be used. Both are recorded instead of swallowed.
- **The MAIN copy of the zone table was never migrated (GAP-88)** — only the
  ISOLATED copy was regenerated, so the two worlds offered different zones.
  `scripts/regen-zones.ts` writes both.
- **A null salt-generation report forced a page reload (GAP-75)** — a worker that
  answered nothing read as "the salt rotated" and reloaded. Unknown is not changed.
- **Two injectors ran in one opaque-origin frame (BUG-17)** — declaring
  `match_about_blank`/`match_origin_as_fallback` on the `world: "MAIN"` entry made
  Chromium inject the injector itself AND the worker's `executeScript` inject a
  second copy. They are separate evaluations with separate closures, so the second
  one re-read an already-spoofed `navigator.hardwareConcurrency`, applied the
  persona's `CORE_STEPS` offset again and advertised a core count one step away
  from its own parent. The declarative entry no longer matches opaque frames, so
  exactly one injector reaches each one, and `scripts/tests/rotation.ts` pins that.

### Added

- **Committed determinism vectors, checked by a gate (GAP-55)** — six fixed
  `(salt, origin, config)` triples now pin the seed, the per-surface seeds, the
  PRNG stream and the persona summary, so a change to the derivation fails loudly
  instead of silently re-identifying every user.
- **Diagnostics names the surfaces that failed (GAP-56)** — a page reports the
  distinct labels whose installer threw, beside the installed list.

- **Cross-device config sync is an explicit switch (GAP-24)** — `syncConfig` ships
  `false`, so nothing is written to or adopted from `chrome.storage.sync` and
  settings stay on this device; the Options page exposes it as "Sync settings
  across devices" beside the other data-handling switches, and the mirror only
  ever runs from the extension's own pages.
- **Diagnostics lists the surfaces that installed (GAP-25)** — the page reports the
  surfaces it actually installed as `ss-`-prefixed ids, the worker stores them in
  `ss_diagnostics.installedSurfaces` / `installedSurfaceCount`, and the Diagnostics
  pane shows them, so a surface that silently never ran is visible instead of
  counted as healthy.

- **`core/persona.js`: one frozen record per identity (FEAT-02)** — OS family,
  locale, timezone, screen geometry, core count, memory class and touch
  capability were each chosen by a different surface from its own hash stream, so
  a page could always find two values that no single machine produces
  (`deviceMemory: 16` beside a maximum of 8, `MacIntel` beside five touch points).
  The record is a pure function of the seed and the host, the page world carries
  an inlined copy (it cannot load a shared file), and `scripts/tests/persona.ts`
  compares the two implementations over hundreds of seeds, hosts and pins so the
  copies cannot drift.
- **Browser coverage for the surfaces, the UI and rotation** —
  `tests/e2e/surfaces.spec.js` reads WebGL, screen geometry, the time zone, the
  audio samples and the display-capability media queries and checks that each one
  is legal, stable for one origin and different from another origin's;
  `tests/e2e/ui.spec.js` clicks the popup switch and the Options Save button and
  reads the storage contract back; `tests/e2e/rotation.spec.js` rotates from the
  Identity pane and asserts that the values change and then stay stable. The axe
  audit opens all seven Options panels instead of only the visible one.
- **`scripts/bench.ts` gates the shipped hot path** — it extracts the canvas
  noise loop out of `content/hooks_canvas.js`, runs it against the real
  `core/hash.js`, proves the prefix-carrying fold is bit-identical to a naive
  re-hash on a 997-stride grid, and fails when the per-sample cost crosses the
  ceiling. A correct but slow rewrite of the hot path can no longer pass every
  other check.
- **New structural gates in `scripts/verify.ts`** — the message contract is
  compared in both directions (every type a runtime file sends has a handler,
  every handler has a sender, and the caller-less exceptions are declared and
  checked), the manifest's hook list must equal the files on disk, the README's
  protected-surface table must match the same list, every claim in the
  stale-documentation table needs a live probe, and a missing `dist/` is a CI
  failure rather than a silent skip. Each gate ships with a seeded positive
  control so a broken pattern cannot read as "clean".
- **The test runner can no longer skip a suite silently** — the suites are
  discovered through `scripts/lib/suites.ts`, which fails on an unreadable or
  empty suite directory, the runner asserts that every discovered suite ran, and
  the ISOLATED hook list comes from `content/hooks_*.js` instead of a hard-coded
  array that skipped a new file's assertions.

- **An opt-in service-worker block (GAP-96)** — `blockServiceWorkerRegistration`
  ships off and, when enabled, refuses `ServiceWorkerContainer.register()` for a
  protected origin, so a page cannot move its fingerprint reads into a realm the
  extension does not shape.
- **A first-visit honesty banner (GAP-97)** — the first load of an origin exposes
  native values until the handshake lands. Diagnostics states that window plainly
  instead of implying it does not exist.

### Changed

- **The scoped salt is derived by one realm-independent fold (GAP-27)** — this is a
  deliberate, one-time identity rotation for any origin that has no explicitly
  stored salt: the old value depended on the realm's security status and could not
  be kept. A stored per-origin salt still wins.
- **The first persona derivation no longer builds 159 formatters (GAP-39)** — a
  committed zone-signature table replaces the per-zone sweep, measured at 4.8 ms
  per realm before and none after, on every document at `document_start`.

- **CI runs three legs instead of four, and the benchmark runs on one** — the
  verify matrix was a 2x2 product of OS and Node version, so four full gate runs
  proved three differences, and the wall-clock benchmark reported four different
  numbers for one commit against a fixed ceiling. The legs are explicit now
  (Linux on both LTS releases, Windows on the shipped one) and the benchmark runs
  on exactly one of them.
- **CI builds before it verifies** — the freshness check fails when `dist/` is
  absent, so packaging runs first. `scripts/build.ts` still runs the structure
  gate before it copies anything, so a structural failure stops the job before
  any packaging happens.

- **Canvas hot paths were ~40x slower than they should be (GAP-87)** — the noise
  loop re-derived its PRNG per pixel. The benchmark pins the ceiling at 150 ns and
  the shipped path measures ~19.8 ns.

### Documentation

- **Determinism is documented as one pure function** — `SECURITY.md` and
  `ARCHITECTURE.md` state that the salt and the seed come from one synchronous fold
  in every realm and that a document's security status does not participate;
  `README.md`, `AGENTS.md`, `ARCHITECTURE.md` and `PRIVACY.md` document
  `failedSurfaces`/`failedSurfaceCount` and the frame precedence rule; the core
  globals table and `core/global-types.d.ts` now describe what the code assigns
  (`GAP-38`).
- **The committed timezone table has a regeneration path (GAP-39)** —
  `node --import tsx scripts/regen-zones.ts` rewrites `ZONE_SIGNATURES` from the running tz
  database and `--check` prints the diff, so keeping the table current is a
  reviewed step instead of a test that fails on whichever tzdata a CI image
  carries (ubuntu-20 answers one Pacific zone differently from current tzdata
  while the shipped behaviour is unaffected).
- **The Options wiring is gated (GAP-34)** — `scripts/verify.ts` asserts every
  `install*()` a controller defines is called from `main()`, with a seeded positive
  control, because two shipped features could be deleted while the whole gate
  stayed green.

- **`SECURITY.md` states the limitation the handshake cannot fix** — the MAIN-world
  install cannot authenticate its sender, so a page script can post a complete
  configuration of its own; the strict completeness check only bounds the damage,
  and this is inherent to a page-realm injector in MV3 (round 2, `GAP-01`).
- Doc drift closed against the code (`GAP-18` to `GAP-23`): `PRIVACY.md` describes
  sync as the opt-in choice it now is and names the right storage area for
  `ss_salt_generation`, `README.md` and `AGENTS.md` document `ss_diagnostics`'
  worker-error and installed-surface fields plus `ss_rotation_history`, the
  typecheck includes `core/persona.js` with a stated reason, the display-capability
  browser test asserts spoofed values instead of passing with the feature deleted,
  and two `scripts/verify.ts` checks that were set algebra on literals now read
  the real lists.

- The storage and permission tables name what the code actually writes:
  `PRIVACY.md` lists all eleven keys and every permission the manifest requests,
  including `browsingData` and `scripting`, and `README.md`, `SECURITY.md` and
  `PRIVACY.md` all carry the `ss_inject_<documentId>` marker. `BUILD.md` names the
  locale folder the package needs and states which files the typecheck covers,
  with a reason for each exclusion, and `ARCHITECTURE.md`'s global table names
  every `ss*` global `core/` publishes (SHAPE-30, SHAPE-33, SHAPE-36).
- Corrected the claims that had drifted from the code: `BUILD.md` no longer says
  there is nothing to install (ESLint, Prettier and axe are dev dependencies and
  CI runs `pnpm install --frozen-lockfile`), `SECURITY.md` and `AGENTS.md`
  separate `chrome.storage.local` from `chrome.storage.session` key by key,
  `ARCHITECTURE.md` lists `SS_UPDATE_SITE_SETTING` and the
  `per-origin-disabled` refusal and states the one testing gap that is still real
  instead of the two that `scripts/tests/rotation.ts` covers, and `README.md`
  says that "Rotate this site" needs per-origin fingerprints. Line references to
  files that move (`manifest.json` line numbers, per-file hook counts) are gone.
- **Three canvas exports disagreed with each other and with the page (PROP-03,
  PROP-04)** — `toBlob()` and `OffscreenCanvas.convertToBlob()` copied the live
  backing store through a 2D `getContext` hop, so a WebGL canvas exported
  pristine pixels while `toDataURL()` was noised, and the asynchronous paths
  wrote the noise back into the page's canvas: a draw between `toBlob()` and its
  callback was erased, two overlapping exports compounded the noise, and a page
  could not recover. Every export now encodes a scratch copy, so the page's
  canvas is never touched, one export carries exactly one dose of noise, and a
  WebGL canvas answers the same noised frame through all three entry points.
- **The MAIN world still had five identity tells (PROP-01, PROP-02, PROP-05,
  PROP-06)** — `ssDateZoneLabel` was an enumerable `window` property; the
  `EventTarget.addEventListener`/`removeEventListener` shims were missing from
  the `toString` registry so their source was readable; the worker shim invented
  `navigator.locale`/`timeZone`/`zoneLabel` (names a real worker navigator does
  not have) and leaked its own `Date` bodies; and the `matchMedia` proxies, the
  touch block and `KeyboardLayoutMap` handed out a fresh anonymous closure per
  read, so identity, `.name` and `toString()` disagreed with native. All five
  now match the platform shape, with the label kept in the install closure and
  the shims registered as named natives.
- **A stored WebRTC mode could be overwritten by a shadow alias (PROP-07)** —
  `{ mode: 'off', webrtc: { mode: 'relay-only' } }` validated as `off`, so a
  saved privacy choice was silently rewritten on the next save. The stored
  nested group is authoritative now, the disagreeing alias is named in
  `dropped`, and an *agreeing* alias is still folded silently so an ordinary
  save does not raise a diagnostic. A per-origin `useStrongKDF` override now
  reaches the KDF it selects (PROP-08) instead of losing to the ambient config,
  unsafe keys such as `constructor` are reported instead of vanishing
  (PROP-20), `timingJitter: true` works as the 0-20 slider's boolean spelling
  (PROP-21), and the invalid-key report is deduped per frame and capped
  (PROP-19).
- **Statistics, rotation and the shortcut each had one accounting hole
  (PROP-09, PROP-11, PROP-12, PROP-16)** — a stats flush that overlapped a read
  re-counted the whole in-flight batch (`4 → flush → 1 read → flush` counted 9
  for 5 reads); a per-origin rotation wrote tab stamps outside the per-tab
  queue, so an in-flight `SS_TAB_READY` could re-stale unrelated tabs; the
  keyboard toggle ignored a `pausedUntil` that had already lapsed, so it
  *resumed* a site the user had paused and said so in the notification; and a
  scheduled per-origin rotation recreated a phantom `{ lastRotation }` row for
  an origin whose entry had been cleared while the rotation was queued.
- **An installer could report a surface it never shaped (PROP-14, PROP-15,
  PROP-18)** — `KeyboardEvent.getModifierState` and
  `AudioContext.sampleRate` were patched only in the ISOLATED world, so no page
  could observe them while they installed, logged and counted as live; the
  battery, gamepad, `matchMedia` and timezone locale installers marked what they
  *captured* rather than what they *installed*, so a second injection stacked
  wrappers and doubled counters (the class GAP-85 only widened); and the
  `performance.memory` shim landed on the instance, dropped `writable`, and
  crashed its own counter when no tracker was in scope. The two dead wrappers
  are gone (the README no longer advertises them), every installer guards and
  marks the value it actually installed, and the shim is a faithful
  `Performance.prototype` member.
- **An audio channel was a copy, not the buffer (PROP-17)** —
  `getChannelData(0) === getChannelData(0)` was false and a write was lost, so a
  page could tell a shim from a real buffer and a legitimate edit did nothing.
  Reads now share one cached view over the live array and written ranges read
  back exactly, matching what the MAIN world already did (B3).
- **The settings page could export a healthy install that does not exist
  (PROP-25, PROP-26, PROP-27, PROP-28, PROP-29)** — both exporters reported
  success over a failed storage read; the settings filter detached after any
  re-render and ignored rows added while it was active; rebuilding the Sites,
  Overrides or Hook-health panes destroyed keyboard focus; the import review was
  the only async region with no `role`/live region and left focus on the Import
  button; and the audio-strength field was the one numeric control with no
  range, so a typed out-of-range value was clamped invisibly and an emptied
  field saved `0` (noise off). Each now behaves the way its neighbours do, and
  Diagnostics finally renders the `corruptSalt` and `corruptSiteSettings`
  records the worker has been writing (PROP-22).
- **Two tables had drifted from the values they claim to describe (PROP-23,
  PROP-24)** — `core/persona.js` carried a second font list that nothing read
  and that had already diverged from the live tables (6 windows fonts against
  59), and the Chrome version table ended at 141 with no gate on its freshness,
  so on any host at or past 142 the UA version fallback kept the real release
  and version rotation was silently inert. The duplicate table is deleted, and
  a suite now fails when the shipped table lags the current major, making a
  refresh a deliberate release step.


### Security

- **A page could forge the hook-failure report (PROP-10)** — the ISOLATED
  statistics bridge forwarded whatever a same-origin `window.postMessage`
  carried, so a page script could claim every installer had failed, or clear a
  real failure, and the Diagnostics pane believed it. The report now crosses the
  bridge as sanitised surface *names* only, and the worker's page branch is an
  additive union: it can raise the count but never lower it, never move the
  installer totals and never rewrite the record. The residual gap is structural
  and documented — MAIN and ISOLATED share no nonce yet, so a page can still
  name a real surface as failed (bounded, additive, capped at 32 rows).

- **Rotation that only runs at browser start reported itself as off (P-1)** —
  `autoRotateFingerprint: false` with `rotateOnStartup: true` is a live schedule:
  `checkRotateOnStartup()` replaced every identity on each launch. But
  `getRotationStatus()` described the pair the same way it describes "nothing is
  armed", so the popup hid its whole rotation strip and the Options identity card
  said automatic rotation was off — the UI denied a schedule the engine was
  running. The status now carries a `source: 'startup'` answer with a null
  `nextRotation`, and both surfaces name it ("On every browser start", "next
  start") instead of falling through to the idle copy.

- **The MAIN and ISOLATED worlds could disagree about the screen (P-3, P-7)** —
  the injector inlines its own copy of the screen family table because the MAIN
  world cannot load `core/`, and the copy had drifted: `core/persona.js` walks
  forward to the first family that covers the real screen (IMP-13) while the
  injector returned the bare weighted pick. Over identical `(seed, host)` pairs
  the two disagreed on 70–96% of inputs, and a panel smaller than the host lets a
  maximised window read `innerWidth > screen.width`. The resolver now matches, and
  the parity suite drives five panels × six seeds instead of the single
  `(1920×1080, one seed)` shape where the two algorithms coincide. Separately,
  `availLeft` / `availTop` were pinned to 0 in the MAIN world only — the verify
  check for them is labelled "both worlds" while grepping one file — so any path
  where MAIN did not install still exposed the real monitor offsets.

- **The page could count the extension from descriptor flags (P-9)** — ten
  prototype members were redefined with a hard-coded `enumerable: false` on
  natives Chromium exposes as **enumerable** accessors (`navigator.webdriver`,
  `platform`, `userAgent`, `appVersion`, `vendor`, `userAgentData`,
  `hardwareConcurrency`, `language`, `languages`, `plugins`, `mimeTypes`,
  `maxTouchPoints`, and the two document visibility accessors). Each one deleted
  its own name from `Object.keys(Navigator.prototype)` /
  `Object.keys(Document.prototype)` — a one-line detector built out of the patch,
  and AGENTS.md §3 rule 5 says the flag comes off the descriptor being replaced.
  Every site now copies it (`oscpu`, the one member the browser does not ship,
  stays non-enumerable on purpose). The ISOLATED `hidden` / `visibilityState`
  wrappers are gone entirely: they returned the native value and only added a
  timing jitter in a world page script cannot read, which is the PROP-14 class.

- **A stored `kdfIterations` fraction was silently truncated (P-10)** — the key
  is declared `[1, 200000]`, so `1000.7` passed validation and the numeric clamp
  left it alone while `core/hash.js` handed the KDF `Math.trunc(...)`. The number
  Options showed was not the number the derivation used. Integer-contract keys
  are normalised with the same truncation the KDF performs, so stored equals
  effective by construction rather than by two implementations agreeing.

- **`storage.session` was open to content scripts on a stale justification
  (P-4)** — `TRUSTED_AND_UNTRUSTED_CONTEXTS` existed so `core/config.js` could
  write the page half of the diagnostics record. That consumer is gone (config.js
  sends `SS_DIAGNOSTIC` and the worker writes), so the widening gave every
  content-script context a direct line to `ss_tab_gen_*`, `ss_salt_generation`,
  `ss_inject_*` and `ss_diagnostics`, bypassing the queues GAP-16 and CORE-10 were
  introduced to keep writes off that path. The access level is no longer set.

- **Two pages kept a second definition of "is this origin protected?" (P-11)** —
  the popup and the Options page each carried an `entry.enabled !== false`
  fallback behind a readiness check, on pages that load `core/config.js` before
  their own script. The fallback could not run, and it ignored `pausedUntil`,
  which is exactly the rule BUG-13 was about.

- **Each generated control was named twice (a11y)** — every generated Options row
  set an `aria-label` repeating the string of the `<label for>` already pointing
  at the same control, so the wording lived in two places that could drift. The
  `<label for>` is the single naming mechanism on a generated row now;
  `aria-label` stays where nothing else names the control.

## [2.1.0] - 2026-11-15

### Fixed

- **WebRTC candidates and `getStats` leaked the real IP (round 6, P0)** — only
  the SDP the page *read* was scrubbed; `onicecandidate`/`icecandidate`
  listeners still received `typ srflx … <public IP>` and `getStats()` still
  reported `local-candidate.address`. Candidate delivery (event handler and
  `addEventListener`), `addIceCandidate` and `getStats` are now masked on
  `RTCPeerConnection.prototype`, non-enumerably, so a connection carries no own
  properties where a native one carries none.
- **Advertised Chrome version could be a downgrade (round 6)** — when the
  release table was older than the browser the MAIN world kept the whole list, so
  a Chrome/156 client could claim Chrome/126. It now falls back to the newest
  entry and floors the major at the real one, exactly like
  `core/chrome-versions.js` and `hooks_useragent.js`.
- **`toString` lost the method name (round 6)** — `registerNative` discarded the
  property key and the guard fell back to `this.name`, which is empty for a
  function installed through a member expression; patched methods printed
  `function () { [native code] }` and were named `''`. They now carry the real
  name and print the native shape.
- **Hooks created own enumerable properties on `navigator` (round 6)** —
  `navigator.getGamepads`, `getBattery`, `mediaDevices.enumerateDevices`,
  `permissions.query`, `storage.estimate`, `performance.getEntriesByType`,
  `performance.memory` and `document.fonts.check` were assigned on the
  instances, where a real Chromium reports no own properties. All of them are
  now non-enumerable prototype definitions.
- **Screen sampled two different tables (round 6)** — MAIN used nine resolutions
  and `hash % 5` for colour depth while `hooks_screen.js` used twelve and
  `floor(hash / 2³² × 5)`, so one identity advertised two screens depending on
  the world, and `useRealDistribution` was read only by the invisible copy. Both
  worlds now share the table, the picker, the colour-depth formula and the
  "modify the real resolution" branch.
- **`PermissionStatus.state` could be `'default'` (round 6)** — the notification
  permission was passed through verbatim although the vocabulary is
  `granted|denied|prompt`; it is now mapped to `prompt`.
- **`measureText` returned a synthetic object (round 6)** — twelve own properties
  where a real `TextMetrics` has none, plus ±1 % width noise that
  `hooks_fonts.js` refuses. It returns the native metrics again.
- **`createImageBitmap` noised every decode (round 6)** — blobs, images and
  bitmaps were re-encoded with shifted pixels; only canvas-originated sources are
  perturbed now.
- **Sensor keys disagreed between worlds (round 6)** — `hooks_sensors.js` keyed
  battery and heap noise on `:sensor:<field>:<base>` while MAIN used `:battery`,
  `:ml`, `:mt`, `:mu`, so the two worlds reported different battery levels and
  heap sizes for one identity. The ISOLATED SDP scrub also emitted LF where MAIN
  emits CRLF.
- **The WebRTC policy select never saved (round 6)** — the phantom flat `mode`
  alias was folded after the real `webrtcMode` and always won, so choosing
  "Relay only" or "Off" showed "Settings saved" and kept the previous policy.
- **Per-site rotation never ran (round 6)** — the rotation alarm was created only
  when global auto-rotation was on, while the per-origin check documents the
  opposite; the alarm now arms for whichever schedule needs the shortest
  interval. A freshly added `rotationHours` no longer counts as overdue since
  1970, and both rotation paths are serialised so a concurrent rotation cannot
  lose a `rotationCount` increment or a history row.
- **Per-site overrides were destroyed by the switches (round 6)** — the popup
  toggle and the Options pause list replaced the whole site entry, dropping the
  persona, rotation schedule and noise overrides; both merge now.
- **Duplicate surface switches (round 6)** — `enableCanvasNoise`,
  `enableWebGLMasking` and `enableAudioNoise` sat next to the `enable<X>Protection`
  masters and were dead (the master always has a value), while the popup chips
  reported protection from them. The legacy keys are no longer rendered, are
  still honoured when set to `false`, and the chips read the masters.
- **"Sites shaped" counted paused sites (round 6)** — the Options tile used the
  length of `ss_site_settings`, which only holds paused or overridden origins.

- **Documentation drift (C4)** — `ARCHITECTURE.md` §2 and `SECURITY.md` §3
  described a per-load nonce handshake (`SS_PAGE_WORLD_READY` /
  `SS_PAGE_WORLD_HELLO`) that does not exist in the code and could not work over
  a channel the page can read. Both now document the real design, and
  `ARCHITECTURE.md` §10 makes the rule explicit: documentation names functions,
  constants and sections, never line counts or line numbers, and
  `scripts/verify.ts` fails the build when a stale number reappears.
- **`gl.VENDOR` / `gl.RENDERER` (B1)** — the masked WebGL constants are answered
  with the literals `WebKit` / `WebKit WebGL` in both worlds; the
  `Google Inc. (...)` / `ANGLE (...)` persona shape is returned only for
  `UNMASKED_VENDOR_WEBGL` / `UNMASKED_RENDERER_WEBGL`.
- **Canvas noise crop dependence (B2)** — canvas noise is keyed on the absolute
  pixel offset, so `getImageData(0, 0, W, H)` and a cropped read of the same
  canvas now agree about every shared pixel. Full-canvas reads keep their old
  values.
- **AudioBuffer writes (B3)** — `getChannelData()` returns a live `Proxy` over
  the native `Float32Array` instead of a detached copy, so pages that fill
  buffers keep working and `buf.getChannelData(0) === buf.getChannelData(0)`
  holds. The per-index noise formula now matches the ISOLATED hook for every
  sample, not just sample 0.
- **`createImageBitmap` was unprotected (B4)** — the patch was guarded on
  `globalThis.ssStealth`, a global that only exists in the ISOLATED world, so the
  branch never ran and raw canvas pixels were readable through a bitmap. The
  MAIN world now tracks its own patches, and the three other dead `ssStealth` /
  `ssTimingUtils` guards in that file are gone.
- **Worker realm persona (B5)** — the worker shim repeats `userAgent`,
  `appVersion`, `language` and `languages` from the page persona, resolves
  relative worker URLs against `document.baseURI` (a `blob:` base cannot resolve
  them), and falls back to the native URL when a CSP blocks a `blob:` worker
  instead of throwing into page code.
- **Intl.DateTimeFormat (B6)** — the MAIN-world timezone hook no longer calls
  `Object.setPrototypeOf(Intl.DateTimeFormat, Intl.DateTimeFormat)` (a cyclic
  `TypeError`) or assigns the non-writable `prototype`; the patch is applied
  through the shared prototype, as in the ISOLATED world.
- **SDP line endings (B7)** — scrubbed SDP is re-emitted with CRLF, not `\n`.
- **Native shapes (B8)** — `getGamepads()` answers `[null, null, null, null]`,
  `window.devicePixelRatio = x` no longer throws in strict mode, and the
  `matchMedia` shim no longer defines `matches` on the real
  `MediaQueryList`.
- **Unhandled install rejection (C1)** — `content/content_main.js` cleans its
  globals on the failure path too, so a throw cannot leave `ssConfig`,
  `ssPRNG`, `ssNoise`, `ssEnv` and `ssReady` enumerable on `globalThis`.
- **Missing re-entrancy guards (C2, C3)** — the visibility patch in
  `hooks_detection.js` is `ssStealth`-guarded like every other hook, and the font
  iterator forwards its real receiver instead of always iterating
  `document.fonts`.

- **Content script load order (P0 1.1)** — `content/test_fingerprint.js` is now
  listed in `manifest.json`, so `content_main.js` no longer bails out before
  installing any ISOLATED-world hook.
- **Flat vs nested config (P0 1.2)** — a single `core/config-schema.js` now owns
  the defaults, the schema version and the flat-key map. `core/config.js`,
  `popup/popup.js` and `options/options.js` all derive from it, so the Options
  switches that write flat keys (`blockIPLeak`, `forceRelay`,
  `randomizeDeviceIds`, `spoofDeviceLabels`, `useRealDistribution`,
  `hideGamepads`, `fuzzHardwareConcurrency`, ...) actually reach the hooks that
  read the nested groups.
- **Statistics counters (P0 1.3)** — `content/stats_tracker.js` tracks all 13
  signals, and `background/service-worker.js` aggregates
  `totalMediaCodecReads`, `totalDrmReads`, `totalGeolocationReads` and
  `totalTouchReads` for the popup and Options page.
- **Salt race between tabs (P0 1.5)** — `core/salts.js` re-reads `ss_salt` after
  writing and adopts the stored value when another tab won the race, and it
  follows `chrome.storage.onChanged` so a rotation propagates to open tabs.
- **MAIN-world re-initialisation (P0 1.6 / Security §3)** — the MAIN-world
  injector validates `event.source`, `event.origin`, the message type and
  `protocol: 1`, whitelists the config payload through `sanitizeConfig()` and
  only then flips its one-shot latch, so a malformed or repeated
  `SS_INIT_PAGE_HOOKS` message can neither lock out the genuine one nor
  re-install the hooks. (This entry previously described a per-load nonce
  handshake that was never implemented; see the round-5 note below.)
- **Notification icon (P0 1.7)** — `chrome.notifications.create` uses the
  existing `images/icon128.png`.
- **Per-read noise stability (P1 2.1)** — Canvas and Audio noise is index-keyed
  instead of PRNG-streamed, so reading the same canvas or `AudioBuffer` twice
  returns identical samples.
- **`removeEventListener` mapping (P1 2.2)** and the `matchMedia` proxy (P1 2.3)
  in `content/hooks_touch.js`; `measureText` now returns a real `TextMetrics`
  (P1 2.4); `performance.now`, `navigator.plugins`/`mimeTypes` and
  `getBattery` keep their native shapes (P1 2.5-2.7); WebRTC SDP candidate
  removal keeps newline structure and device IDs derive from a full 32-bit hash
  (P1 2.8-2.9).
- **Timezone, screen and detection hooks (P1 2.10-2.13)** — `Intl` statics are
  preserved, `Date.prototype.toLocale*` is left alone, screen getters stay
  configurable and `window.innerWidth`/`innerHeight` follow the live viewport,
  and `Error.prototype.stack` is no longer patched.
- **Timing jitter is opt-in (P1 2.14)** — `core/timing.js` short-circuits the
  synchronous delay helpers unless `config.timingJitter === true`, and the
  remaining helper is iteration-based rather than a busy-wait.
- **Options numeric bounds (P1 2.15)** and tab reload after
  `Generate new identity` (P1 2.16).
- **Protection score alignment (P1 2.17)** — popup and Options score the same
  module set.
- **Statistics serialisation (P1 2.18)** and storage re-initialisation on
  browser startup (P1 2.19).
- **Rotation alarm interval (P1 2.20)** — the alarm period follows
  `rotationIntervalHours` with a 0.5-hour floor instead of a fixed 60 minutes.
- **Hook failure reporting (P1 2.22)** — `content/content_main.js` counts failed
  installers and always reports them, even when `debug` is off.
- **Per-surface seeds (P1 2.26)** — `env.prngFor(surfaceId)` derives an
  independent stream from `(salt, origin, surfaceId)`, so toggling one module no
  longer shifts another module's reported values.

#### Round 7 audit fixes

- **Subframes ran no hooks at all (critical)** — `manifest.json` declared no
  `all_frames`, `match_about_blank` or `match_origin_as_fallback`, so a single
  `<iframe>` was enough to read the real fingerprint. All three flags are now
  set, and `content/bootstrap.js` resolves a scope for frames whose own origin
  is opaque (sandboxed iframes, `srcdoc`, `data:`/`blob:` documents): own origin
  first, then a same-origin ancestor, then `document.referrer`, and fail closed
  in per-origin mode when nothing resolves.
- **The language persona reached nobody (BUG-04)** — `hooks_navigator.js`
  patched `navigator.language`/`languages` in the ISOLATED world, which no page
  can read, while the MAIN world only spoofed the user agent. Both worlds now
  pick from one shared table on one seed key, so `navigator.language` is
  `languages[0]` and the two lists cannot disagree.
- **Instance patches left own properties (BUG-07)** — geolocation,
  `navigator.keyboard`, `mediaCapabilities.decodingInfo`,
  `webkitTemporaryStorage`, `measureUserAgentSpecificMemory` and the ICE
  candidate were assigned on objects where a real Chromium reports none, which
  is a one-line patch oracle. All of them moved to their prototypes through
  `defineProtoMethod`, non-enumerably, with the ICE payload held in a `WeakMap`
  and served by an accessor that keeps the native `enumerable`.
- **Accessor shims printed their hook source (BUG-05)** — the
  `toString` guard reinstalled the native source but not the native name, so
  `Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get.name`
  read as an empty string. Captured getters and setters now carry
  `get <key>` / `set <key>`.
- **`onicecandidate` could not be written (BUG-06)** — the accessor only read
  the `WeakMap`, so assigning a handler returned `undefined` on read-back. It
  now falls back to the captured native getter.
- **The audio `getChannelData` proxy disagreed with itself (BUG-08)** — index
  reads were noised but the iterator, `values`, `entries`, `forEach`, `at`,
  `slice` and `Float32Array.from` returned untouched samples, so the same buffer
  produced two fingerprints. All read paths share one per-channel write bitmap.
- **`ontouchstart` advertised the patch (BUG-09)** — `delete window.ontouchstart`
  removes an own property but not one inherited from the prototype chain, and
  the code trusted its `true` return. The absence is now re-checked with
  `'ontouchstart' in window` and a non-enumerable `undefined` shadow applied.
- **Optional-description methods declared no parameters (BUG-15)** — the
  geolocation, `setLocalDescription` and `addIceCandidate` wrappers were
  `.length === 0` where the native ones report 1-3.
- **Module workers bypassed the shim (IMP-02)** — a `{ type: 'module' }` worker
  was handed the untouched constructor because the bootstrap called
  `importScripts`. It now gets a module bootstrap (`import "<url>"` plus the shim)
  and `{ type: 'module' }`, so bundler-emitted workers keep the persona.
- **Options "Reset all" was undone by the sync mirror (BUG-01)** — only
  `storage.local` was cleared, and `core/config.js` adopts `sync.ssConfig`
  whenever the local copy is absent, so the next load restored the old settings.
  Both areas are cleared, a reset marker is written and defaults are stamped
  back; a sync failure is reported instead of being counted as success.
- **The protection score counted keys the pane never renders (BUG-02)**, the
  search filter was a no-op because `.row` had no `[hidden]` rule (BUG-03), and
  importing an empty config wiped every setting after a success toast (BUG-12).
- **A lapsed pause still read as paused (BUG-13)** — the popup, the options page
  and `bootstrap.js` each had their own idea of `pausedUntil`. They now share
  `globalThis.ssOriginEnabled(entry, now)`, and a corrupt timestamp is reported
  through `ss_diagnostics` instead of failing silently.
- **Rotation reverted concurrent edits (BUG-10)** — the per-origin write and the
  pause sweep replaced the whole entry from a snapshot taken before an `await`,
  losing a persona or schedule saved in between. Both re-read and mutate only
  their own fields.
- **A tab loaded across a rotation kept the old identity (BUG-11)** — the tab
  stamp was sampled at `complete`, after the page had already derived its seed.
  The content script now reports `SS_TAB_READY` with the generation it booted
  under, and the worker stamps or clears it under a per-tab queue.
- **Config string enums were not validated (BUG-14, IMP-06)** — `persona`,
  `profile`, `rotationReloadScope` and `webrtc.mode` accepted any string. The
  closed sets now live in `core/config-schema.js` as `ssConfigSchema.stringEnums`
  and validation reads them from there.
- **An ungated `console.log` in `hooks_canvas.js` (BUG-14)** announced the
  `OffscreenCanvas` hook on every page.
- **A failed bootstrap was invisible (IMP-18)** — the bare `catch` returned
  `null` with no signal. Failures are now classified (`ss-scope`, `ss-crypto`,
  bad config), reported to the worker, surfaced in `ss_diagnostics` and logged
  once behind the `debug` flag.

### Added

- **Keyboard layout protection (P2 7.3)** — `navigator.keyboard.getLayoutMap()`
  used to resolve to the HOST keyboard layout, so a German QWERTZ keyboard behind
  an en-US user agent was a one-line contradiction. The layout is now chosen from
  the same per-origin seed as every other persona, and the resolved object stays a
  real `KeyboardLayoutMap` (a `Proxy` over the native result, prototype preserved)
  so `instanceof` and every `Map` method keep working.
- **Viewport ownership (P2 7.3)** — `visualViewport` was left fully native, so a
  page could read the untouched accessors as an owner/patch-state oracle. The
  accessors are re-asserted on `VisualViewport.prototype` with the REAL values,
  because rewriting the viewport breaks every scroll-driven layout.
- **Hot-path benchmark (`pnpm run bench`)** — `scripts/bench.ts` measures the
  canvas/audio noise loop and fails when the carried-prefix FNV-1a state is no
  longer faster than rebuilding the string per sample. CI runs it alongside the
  other gates so a slow-but-correct rewrite cannot land unnoticed.

#### Round 7 audit additions

- **Self-test beside real values** — the Advanced card runs
  `SS_RUN_SELF_TEST` and samples the same properties from the options page, so
  the spoofed digest and the real one are visible side by side, with a
  re-sample button and a clear "paused origin" state instead of a false failure.
- **Keyboard shortcuts card** — reads `chrome.commands.getAll()` (with a
  manifest-mirroring fallback) and shows the live bindings with platform glyphs.
- **Per-group restore and Clear overrides** — every settings card can return its
  own keys to the schema defaults, and the per-site override list can be cleared
  without touching the rest.
- **Import review** — parsing an import no longer writes anything; it renders an
  old → new diff of the keys that would change with Apply and Cancel. Exports now
  carry a schema envelope and are rejected when they contain no settings.
- **Screen and GPU capability families (IMP-05)** — `matchMedia` answers for
  `color-gamut`, `dynamic-range`, `forced-colors`, `inverted-colors`,
  `prefers-contrast`, `prefers-reduced-transparency` and
  `prefers-reduced-data` now agree with `devicePixelRatio`, `CSS.supports` and
  each other instead of falling through to the host.
- **`Intl` locale coherence (IMP-04)** — `Intl.DateTimeFormat` and
  `Intl.NumberFormat` reported the host locale and calendar next to a spoofed
  `navigator.language`. `resolvedOptions` now reports the persona locale with
  `calendar: 'gregory'` and `numberingSystem: 'latn'`, chained over the timezone
  hook so `timeZone` survives.
- **Speech synthesis voices (IMP-03)** — `speechSynthesis.getVoices()` listed the
  host OS voices, which named the real platform. The list is now filtered and
  rotated to the persona's platform family.

### Changed

- `web_accessible_resources` is now empty, and the page-world self-test helper
  it used to expose has been deleted. That helper was a free extension-detection
  oracle for any site that guessed the URL; the self-test now samples WebGL from
  the ISOLATED world instead, so no page-visible helper is needed.
- `content/test_fingerprint.js` is a diagnostic only: `content/content_main.js`
  installs the hooks even when the self-test failed to load.
- The dead top-level `noiseOverrides` config key is gone (IMP-17). Per-site
  noise overrides live in `ss_site_settings` and were the only ones ever read;
  a stored top-level copy is now dropped by validation while its siblings
  survive. The seed-epoch comment in `core/hash.js` now states that the epoch is
  a rotation signal nothing reads yet, instead of claiming a re-derive.
- **Test suites are modular** — `scripts/lib/suites.ts` discovers
  `scripts/tests/*.ts`, so a new area adds a file instead of growing
  `scripts/test.ts`. Five suites (main world, config, options, rotation, project
  gates) carry 230 assertions that execute the real code in `node:vm`.
- **The gate caught up with the docs** — `scripts/verify.ts` now fails when
  `CHANGELOG.md` claims a release newer than `manifest.json`, when the README
  storage table misses a contract key, or when a corrected documentation claim
  comes back. `scripts/bump-version.ts` releases the `[Unreleased]` section so
  the two cannot drift again.
- **CI hardening** — workflow-level `concurrency`, per-job `timeout-minutes`,
  `needs: verify` on the browser job so a red gate no longer installs Chromium
  first, a Playwright browser cache keyed on the resolved version, and
  `test-results/` plus `playwright-report/` uploaded on failure.
- `tsc --noEmit` now covers `core/config-schema.js` and `core/salts.js` in
  addition to `core/hash.js` and `core/prng.js`, backed by a real
  `core/global-types.d.ts` instead of per-call-site casts.

### Security

- Rotation notifications and the automatic tab reload after a rotation are now
  explicit switches (`notifyOnRotation`, `reloadTabsOnRotation`).
- `SECURITY.md` and `PRIVACY.md` document the threat model, the
  `chrome.storage` contract, the real init handshake (protocol tag + validating
  one-shot latch + config whitelist) and the remaining known limitations.

---

## [2.0.0] - 2024-12-09

> ⚠️ **Note:** This section describes an unreleased branch direction (TypeScript +
> webpack build pipeline, `fp_` storage keys) that was superseded. The current
> codebase is plain JavaScript at version 1.0.0 with `ss_` prefixed keys and a
> Node-based verify/build pipeline (see `scripts/verify.ts`, `scripts/build.ts`).
> The `1.0.0` section below reflects the current state.

This release represents a complete transformation of the extension from a basic fingerprint shuffler into an enterprise-grade privacy protection tool.

### Added

#### Core Security Enhancements
- **Timing Attack Resistance** (`core/timing.js`)
  - Random micro-delays (0-5ms) on all hook operations
  - Execution jitter to prevent timing-based detection
  - Synchronous and asynchronous delay support
- **Extension Fingerprinting Protection** (`core/stealth.js`)
  - Symbol-based patching tracking (replacing `__ss_patched` flags)
  - WeakMap for non-intrusive object tracking
  - Non-enumerable global properties
  - Automatic cleanup of fingerprinting surfaces
- **Upgraded PRNG**: Mulberry32 → Xoshiro128**
  - Cryptographically stronger random number generation
  - SplitMix32 seed initialization
  - Better statistical properties
- **Strengthened Key Derivation**
  - PBKDF2-style iterative hash function (1000 iterations)
  - Configurable iteration count
  - Resistant to correlation attacks
- **Gaussian Noise Distribution**
  - Box-Muller transform for natural noise
  - Configurable vs uniform distribution
  - More realistic fingerprint variations

#### WebRTC & Media Protection
- **WebRTC IP Leak Prevention** (`hooks_webrtc.js`)
  - Blocks host/srflx ICE candidates
  - Prevents real IP exposure even with VPN
  - Optional relay-only mode
- **SDP Fingerprint Randomization**
  - Modifies RTP fingerprints deterministically
  - Randomizes ICE credentials (ufrag, pwd)
  - Configurable SDP modification
- **Media Device Protection**
  - Randomizes device IDs (cameras, microphones)
  - Spoofs device labels with generic names
  - Prevents device enumeration fingerprinting

#### Additional Fingerprint Surfaces
- **Screen & Display Protection** (`hooks_screen.js`)
  - Real-world resolution sampling (1920x1080, 2560x1440, etc.)
  - devicePixelRatio spoofing
  - colorDepth and pixelDepth protection
  - Consistent innerWidth/Height modifications
- **Font Fingerprinting Protection** (`hooks_fonts.js`)
  - measureText() noise injection
  - FontFaceSet.check() randomization
  - Font iterator shuffling
  - Prevents font enumeration attacks
- **Timezone & Locale Protection** (`hooks_timezone.js`)
  - Timezone spoofing from 10 common zones
  - getTimezoneOffset() override
  - Intl.DateTimeFormat protection
  - toLocaleString methods hooking
- **Sensor & Performance API Protection** (`hooks_sensors.js`)
  - Battery API spoofing (level, charging status)
  - performance.memory noise injection
  - performance.now() jitter
  - Network information masking
  - Gamepad API hiding
  - Plugin/mimeType enumeration blocking

#### TypeScript & Build System
- **Full TypeScript Infrastructure**
  - `tsconfig.json` with strict type checking
  - `src/types/index.ts` with 200+ lines of interfaces
  - Type definitions for all core modules
  - Chrome API type declarations
- **Webpack Build System**
  - Production and development builds
  - Source maps for debugging
  - Multi-browser support (Chrome, Firefox)
  - CopyWebpackPlugin for assets
- **pnpm Scripts**
  - `pnpm run build` - Production build
  - `pnpm run lint` - Code linting
  - `pnpm test` - Run tests
- **Build Documentation** (`BUILD.md`)
  - Complete setup instructions
  - Development workflow guide
  - Troubleshooting section

#### User Interface
- **Modern Popup UI** (`popup/`)
  - Beautiful gradient header design
  - Real-time protection status indicator
  - Per-site enable/disable toggle
  - Visual overview of 8 protection types
  - Statistics dashboard (sites protected, calls intercepted)
  - Quick access to settings
  - Reset fingerprint button
- **Comprehensive Options Page** (`options/`)
  - 6 tabbed sections (General, Canvas & WebGL, WebRTC & Media, Advanced, Sites, About)
  - 30+ configurable settings
  - Real-time setting validation
  - Site whitelist management
  - Import/Export settings (planned)
  - Reset to defaults functionality
  - Status bar with save confirmation

#### Configuration Options
- **General Settings**
  - Per-origin fingerprints (enabled by default)
  - Gaussian noise distribution
  - Strong KDF with configurable iterations
  - Debug logging mode
- **Protection Toggles**
  - Individual enable/disable for each protection type
  - Strength/intensity controls for noise
  - Advanced timing options
- **WebRTC Settings**
  - Block IP leak (recommended)
  - Randomize SDP fingerprints
  - Force relay-only connections
- **Site Management**
  - Whitelist/blacklist per domain
  - Custom settings per site
  - Bulk operations

### Changed

- **Configuration Format** - Moved from flat structure to nested objects for better organization
- **Storage Keys** - Standardized with `ss_` prefix
- **Manifest Version** - Updated to v3 with proper permissions
- **Version Numbering** - Jumped to 2.0.0 to reflect massive overhaul

### Improved

- **Performance**
  - Optimized noise generation algorithms
  - Lazy loading of protection modules
  - Efficient WeakMap-based tracking
- **Security**
  - Multiple layers of defense against detection
  - Cryptographically secure randomness
  - Stealth mode by default
- **Compatibility**
  - Better handling of edge cases
  - Graceful fallbacks when APIs unavailable
  - Extensive error handling
- **Developer Experience**
  - Structural verification via scripts/verify.ts
  - Modern Node-based build pipeline
  - Comprehensive documentation
  - Clear code organization

### Technical Details

#### Files Added (35+)
- Core: `timing.js`, `stealth.js`
- Hooks: `hooks_webrtc.js`, `hooks_screen.js`, `hooks_fonts.js`, `hooks_timezone.js`, `hooks_sensors.js`
- UI: `popup/popup.html`, `popup/popup.css`, `popup/popup.js`
- Options: `options/options.html`, `options/options.css`, `options/options.js`
- Build: `package.json`, `BUILD.md`, `scripts/`
- Types: `core/config-schema.js` (structural schema)
- Docs: `CHANGELOG.md`

#### Statistics
- **Lines of Code**: 500 → 4,500+ (+800%)
- **Protected APIs**: 5 → 50+ (+900%)
- **Configuration Options**: 10 → 30+ (+200%)
- **Files**: 13 → 40+ (+200%)
- **Security Layers**: 1 → 6 (+500%)

### Security

- ✅ Prevents WebRTC IP leaks (even with VPN)
- ✅ Resists timing attack detection
- ✅ Hides extension presence from websites
- ✅ Uses cryptographically strong PRNG
- ✅ Natural noise distributions
- ✅ 50+ API hooks with complete coverage
- ✅ Per-origin deterministic fingerprints
- ✅ Complete stealth mode

### Breaking Changes

⚠️ **This release includes breaking changes from v1.0.0:**

1. **Configuration Structure** - Settings are now nested objects. Old flat configs need migration.
2. **Storage Keys** - All storage keys now use `ss_` prefix.
3. **Global Variables** - Some internal globals have been renamed or removed.

**Migration**: Simply reload the extension. Old settings will be replaced with new defaults.

---

## [1.0.0] - 2024-12-01

### Initial Release

- Basic canvas fingerprinting protection
- WebGL parameter masking
- Audio context noise
- Navigator property fuzzing
- Deterministic PRNG (Mulberry32)
- Per-origin seed derivation
- Simple configuration system

---

## Future Roadmap

### Planned Features
- [ ] Firefox manifest v2 build
- [ ] Safari extension port
- [x] Statistics persistence and export
- [x] Advanced profiles (Light, Balanced, Maximum)
- [x] Import/Export settings
- [x] Keyboard shortcuts
- [ ] Dark mode for UI
- [x] Real-time fingerprint testing page
- [x] Automated testing suite
- [x] CI/CD pipeline

### Under Consideration
- [ ] Machine learning-based device mimicking
- [ ] Browser extension update notifications
- [ ] Community-contributed protection modules
- [ ] Integration with other privacy tools
- [ ] Mobile browser support

---

## Notes

- This extension is under active development
- Report issues at: https://github.com/dinhdev666/shapeshift/issues
- Contributions welcome!
- MIT License - Free and Open Source

---

**Legend:**
- 🎉 Major milestone
- ✅ Completed feature
- ⚠️ Breaking change
- 🔒 Security enhancement
- 📊 Statistics/metrics
