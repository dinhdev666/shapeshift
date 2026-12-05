# ShapeShift — Architecture

*A visual + textual guide to how the extension's two-world model, salt/seed
chain, and message routing fit together. Ground-truth references name files and
identifiers, never line numbers (§10).*

---

## 1. The two-world model

```
┌─────────────────────────────────────┐  ┌──────────────────────────────────────────┐
│  ISOLATED world (content scripts)   │  │  MAIN world (page context)               │
│                                     │  │                                          │
│  ┌─────────────────────────────────┐  │  │  ┌──────────────────────────────────┐   │
│  │ manifest.json → content_scripts  │  │  │  │ page_world_injector.ts            │   │
│  │ (document_start, all_frames)     │  │  │  │ (single file, document_start)     │   │
│  │ core/config-schema.ts  ← SSOT    │  │  │  │ Inlines FNV-1a + Chrome table     │   │
│  │ core/config.ts          load     │  │  │  │ (cannot import core/ files)       │   │
│  │ core/hash.ts            derive   │  │  │  │                                   │   │
│  │ core/chrome-versions.ts  table   │  │  │  │ Hooks all page-visible APIs:      │   │
│  │ core/prng.ts             PRNG    │  │  │  │   canvas, webgl, audio, screen,   │   │
│  │ core/timing.ts         timing    │  │  │  │   navigator, webrtc, fonts, etc.  │   │
│  │ core/stealth.ts        patch     │  │  │  │   toString guard, worker shim     │   │
│  │ core/salts.ts          salt      │  │  │  │                                   │   │
│  │ hooks_*.ts (one per surface)     │  │  │  │ Non-enumerable props on page      │   │
│  │                                  │  │  │  │ prototypes via defineProperty     │   │
│  │ bootstrap.js           seed      │  │  │  │                                   │   │
│  │ stats_tracker.js       counts    │  │  │  │ IMP-16: private port, not a       │   │
│  │ hook_support.js        wrap      │  │  │  │  page-readable window payload     │   │
│  │ content_main.js       install    │  │  │  │                                   │   │
│  └─────────────────────────────────┘  │  │  └──────────────────────────────────┘   │
│                                     │  │                                          │
│  chrome.runtime.sendMessage ──────► │  │  window.postMessage: handshake + port2   │
│                                     │  │  (config + seed ride the port)           │
│  chrome.storage.local/session       │  │  (no access in MAIN world)               │
└─────────────────────────────────────┘  └──────────────────────────────────────────┘
```

**Invariant (AGENTS.md §3 rule 4):** anything a page can observe must be patched in
the MAIN world. The ISOLATED world only loads config and computes values; it
cannot `eval` page code or touch the DOM in a way the page could read.

Content scripts load at `document_start`. The ISOLATED script array runs in
dependency order, exactly as `manifest.json` lists it in
`content_scripts[0].js`:

```
core/config-schema.js → core/config.js → core/hash.js → core/chrome-versions.js
→ core/persona.js → core/prng.js → core/timing.js → core/stealth.js → core/salts.js
→ core/antibot.js → core/shared-tables.js → content/hook_support.js
→ content/stats_tracker.js → content/hooks_canvas.js → … → content/hooks_detection.js
→ content/bootstrap.js → content/content_main.js

MAIN script array: content/worker_shim.js → content/page_world_injector.js
```

`content/test_fingerprint.js` is **not** in that array: the self-test sampler is
injected on demand by the Options page (`chrome.scripting.executeScript` with
`files: ['content/test_fingerprint.js']`) when the user presses *Run self-test*,
so it never runs at `document_start` and never samples a page that did not ask
for it.

---

## 2. The MAIN-world init handshake (SECURITY.md, Known limitations)

There is **no nonce**, and there is no page-readable payload either. The ISOLATED
bootstrap creates a `MessageChannel`, keeps `port1` in a closure inside
`content/stats_tracker.js` (`openMainBridge()`), and posts exactly one window
message — `{type: 'SS_INIT_PAGE_HOOKS', protocol: 1}` — with `port2` in its
transfer list. A transferred port is not reachable from page script: the page
never receives an end of it, and a clone it could obtain is neutered, so a
page-forged handshake is refused for carrying no port and does not consume the
one-shot latch. The config and the seed travel on that port as
`{type: 'SS_CONFIG', protocol: 1, config, seed}`. What keeps the channel honest
is the combination of a protocol tag, a port the page holds no end of, a strict
completeness check on the port payload, a validating one-shot latch and a config
whitelist.

```
time →

MAIN world (page_world_injector.js)      ISOLATED world (stats_tracker.js → bootstrap.js)
─────────────────────────────────────      ─────────────────────────────────────────
listener registered at document_start
                                         load config → salt → seed
                                         tracker.openMainBridge({
                                           type: 'SS_CONFIG', protocol: 1,
                                           config, seed })
                                           ├─ new MessageChannel()
                                           ├─ port1 stays in the tracker closure
                                           └─ port2 is returned to bootstrap
                                         window.postMessage(
                                           { type: 'SS_INIT_PAGE_HOOKS',
                                             protocol: 1 },
                                           target, [port2] )
window message listener:
  1. event.source === window        ── else drop
  2. event.origin is accepted       ── else drop
  3. type === 'SS_INIT_PAGE_HOOKS'  ── else drop
  4. protocol === 1                 ── else drop
  5. ssInitialized / realmInstalled? ── if set, drop
  6. event.ports[0] present         ── else drop (a forgery carries no port)
  7. ssPort = event.ports[0]
port listener (ssPort.onmessage):
  8. type === 'SS_CONFIG' && protocol === 1  ── else drop
  9. sanitizeConfig(config)         ── reject if invalid
 10. seed is a finite number        ── else drop
 11. every boolean key the config schema declares is a boolean ── else drop
 12. ssInitialized = true   (flipped ONLY after all of the above)
 13. install every hook → "All hooks installed successfully" (debug only)
     → `__ssHooksReady` + `ss:hooks-ready` (debug only)
```

**Key points:**
- The one page-visible message is the handshake alone: no config, no seed, no
  counters, no surface names. A `message` listener the page installs learns
  nothing from it beyond "a port arrived", which every site on the web sees.
- The accepted origin set is `[location.origin]`, extended with
  `location.ancestorOrigins[0]` when the frame's own origin is opaque (a sandboxed
  or `srcdoc` document), so such a frame still accepts the bootstrap message from
  its ancestor. Every other origin is dropped. The same predicate guards the
  ISOLATED side's window listener in `content/stats_tracker.js`, so both ends
  agree on which frames count as their own.
- The latch (`ssInitialized`) is flipped **after** the port payload passes every
  check, not before. A malformed first message used to latch and made the genuine
  bootstrap message a no-op, leaving every MAIN-world hook uninstalled.
- The strict completeness check is what replaced the check that used to guard the
  window payload: every top-level boolean key of the real config
  (the injector's own boolean-key list) must be present with a `boolean` type, so `{}` or a
  truncated object is refused. It runs on the port payload because a truncated or
  corrupt config must still not install a half-spoofed realm — not because the
  page could reach it. A refused payload installs nothing and leaves both latches
  clear, so the genuine handshake still lands.
- The listener is deliberately **not** `{ once: true }` and is never removed:
  `bootstrap.js` posts asynchronously, so a one-shot listener could consume an
  unrelated message and silently uninstall everything. Re-init is prevented by
  the latch, not by the listener shape.
- `sanitizeConfig()` is a **whitelist**, not a merge: unknown keys are dropped,
  group booleans must be real booleans and group numbers are clamped to
  `CONFIG_GROUP_BOUNDS`. A payload that somehow forged the port therefore still
  cannot inject keys the injector does not already know about.
- The seed is not treated as a secret — it is only an input to values the page
  can read back through the hooked APIs — but it is no longer published to the
  page either: it crosses on the port, so a page `message` listener cannot read
  it off the handshake, and rotating the identity invalidates any seed a page
  captured earlier.
- In a realm with no `MessageChannel` (unit harnesses only — Chromium always
  provides one) the injector installs nothing rather than falling back to a
  page-readable channel, so a harness that models the old window payload sees no
  hooks. That is the documented direction: the fallback was the leak.
- The `SS_STAT` window listener in `content/stats_tracker.js` is disarmed the
  moment the port exists (`if (mainPort) return;`), so once the bridge is up the
  page can neither inject counters nor forge a hook-failure report.
- `protocol: 1` lets a future release change the payload shape without an old
  injector acting on a message it does not understand. `verify.ts` pins the tag,
  the latch order, the whitelist call and the listener shape.

---

## 3. Salt → seed → persona derivation chain

```
chrome.storage.local                      chrome.storage.session
  ss_salt / ss_salt:<origin>                ss_diagnostics
  ss_site_settings                          ss_tab_gen_<tabId>
  ssConfig, ss_stats                        ss_inject_<documentId>
  ss_rotation_info
  ss_salt_generation, ssConfigResetAt
         │
         ▼
  salts.js getSalt()
  (per-origin, cached + in-flight)
         │
         ▼
  hash.js deriveSeed(salt, origin)
  (FNV-1a chain, 1000 iterations by default)
  realm-independent: no crypto.subtle, so the
  document's security status cannot change it
         │
         ▼
  seed (uint32) ────► bootstrap.js builds env
  (env.seed)                  │
                              ▼
                    prng = createPRNG(seed)
                    noise = uniformNoise|gauss
                    prngFor = deriveSurfaceSeed
                              │
                    ┌─────────┴─────────┐
                    │ ISOLATED hooks    │
                    │ (read from env)   │
                    └─────────┬─────────┘
                              │
                              ▼
                    postMessage(SS_INIT_PAGE_HOOKS, [port2])
                    (config + seed ride the port)
                              │
                              ▼
                    MAIN world: hashString(seed + ':surface:field')
                    (inlined FNV-1a, same table as core/hash.js)
                              │
                    ┌─────────┴─────────┐
                    │ MAIN hooks        │
                    │ (apply to page    │
                    │  prototypes)      │
                    └───────────────────┘
```

`ss_site_settings` lives in `chrome.storage.local`, like `ss_salt`: the popup,
the options page and `content/bootstrap.js` all read it with
`chrome.storage.local.get`, and `ssOriginEnabled()` in `core/config.js` is the
single predicate that decides whether an origin is protected. Only
`ss_diagnostics` (installer failures), the per-tab `ss_tab_gen_<tabId>` stamps
and the short-lived `ss_inject_<documentId>` marker use `chrome.storage.session`,
because all three describe the current browser session rather than a persisted
identity. That area keeps its default access level —
trusted contexts only — so no content script can write a stamp, an injection
marker or a diagnostics record; the page half of a diagnostics report crosses
`SS_DIAGNOSTIC` and the worker does the write.

**Determinism (AGENTS.md §3 rule 3):** `(salt, origin, config)` → same seed → same
spoofed values every load. No `Math.random()` or `Date.now()` enters the
derivation path. `core/salts.js` uses `crypto.getRandomValues` (the only source
of entropy), and only at salt-creation time.

The chain is also a function of its inputs only, never of the realm it runs in.
`deriveScopedSalt` folds the install salt and the scope with the FNV-1a fold in
every document, and `ssDeriveStrongSeedAsync` resolves to the synchronous
`ssDeriveStrongSeed` value, so `crypto.subtle` — which is `[SecureContext]`, and
therefore absent in a `data:` or sandboxed frame — participates in neither. The
salt and the seed a frame derives are the same ones its parent derives for the
same `(install salt, origin)`, and a transient `deriveBits` failure can no longer
flip one load to a different identity.

---

## 4. Cross-world value derivation

The ISOLATED hooks compute values from `env.seed` (derived via
`ssDeriveSeed` / `ssDeriveSurfaceSeed` from `core/hash.js`). The MAIN-world
injector receives the `config` and the `seed` together, on the transferred port
(`{type: 'SS_CONFIG', protocol: 1, config, seed}`), and re-derives the same
per-surface values using the same `hashString` function (inlined at the top of
`page_world_injector.js`, because MAIN cannot load `core/hash.js`).

| Surface | ISOLATED hook file | MAIN world patch location |
|---|---|---|
| Canvas | `hooks_canvas.js` | `page_world_injector.js` (canvas block) |
| WebGL | `hooks_webgl.js` | `page_world_injector.js` (webgl block) |
| Audio | `hooks_audio.js` | `page_world_injector.js` (audio block) |
| Screen | `hooks_screen.js` | `page_world_injector.js` (screen block) |
| Navigator | `hooks_navigator.js` | `page_world_injector.js` (navigator block) |
| WebRTC | `hooks_webrtc.js` | `page_world_injector.js` (webrtc block) |
| Fonts | `hooks_fonts.js` | `page_world_injector.js` (fonts block) |
| Timezone | `hooks_timezone.js` | `page_world_injector.js` (timezone block) |
| Sensors | `hooks_sensors.js` | `page_world_injector.js` (sensors block) |
| Touch | `hooks_touch.js` | `page_world_injector.js` (touch block) |
| User Agent | `hooks_useragent.js` | `page_world_injector.js` (useragent block) |
| Media | `hooks_media.js` | `page_world_injector.js` (media block) |
| Geolocation | `hooks_geolocation.js` | `page_world_injector.js` (geolocation block) |
| Detection | `hooks_detection.js` | `page_world_injector.js` (detection block) |

**MAIN world only.** Five surfaces have no `hooks_<surface>.ts` file at all: the
page reads them straight off a prototype the ISOLATED world never touches, so
`content/page_world_injector.ts` is the only place they are patched. They are
listed here because a reader comparing this table against `README.md`'s
protected-surface list would otherwise conclude they are unprotected.

| Surface | MAIN world patch location | Gate |
|---|---|---|
| WebGPU | `page_world_injector.js` (webgpu block) — `GPUAdapter.info` reports the same persona the WebGL block reports | `enableWebGPUProtection` |
| Keyboard | `page_world_injector.js` (keyboard block) — `navigator.keyboard.getLayoutMap()` returns a `KeyboardLayoutMap` proxy over the native result | `enableKeyboardProtection` |
| Viewport | `page_world_injector.js` (viewport block) — `visualViewport` accessors re-asserted on the prototype, real values preserved | `enableVisualViewportProtection` |
| Speech | `page_world_injector.js` (speech block) — `speechSynthesis.getVoices()` filtered and rotated to the persona's platform family | `enableUserAgentProtection` |
| Display capabilities | `page_world_injector.js` (CSS-level probes inside the detection block) — `matchMedia` and `CSS.supports` answers for `color-gamut`, `dynamic-range`, `forced-colors`, `inverted-colors`, contrast, reduced transparency and reduced data, derived from the same spoofed pixel ratio the page sees | `enableDetectionResistance` |

**Invariant:** both worlds must use the same key. The ISOLATED hook reads
`env.seed` and the MAIN injector reads the same `seed` from the port payload.
Both derive `hashString(seed + ':canvas')` etc. The verify gate pins this by
extracting the `CHROME_STABLE_VERSIONS` table and FNV constants from both
files and asserting equality.

---

## 5. Service-worker message router

`background/service-worker.js` is the single message hub. All messages flow
through one `chrome.runtime.onMessage` listener whose handler dispatches on
`message.type` with an `if`/`else` chain (one early-returning `if` per type, so
a new type cannot fall through to the next handler):

| Message type | Direction | Handler |
|---|---|---|
| `UPDATE_STATS` | content → SW | `updateStatistics()` — increments `ss_stats` counters |
| `GET_STATS` | UI → SW | `getStatistics()` — returns the aggregated `ss_stats` object (no current caller; the UI reads `ss_stats` directly) |
| `RESET_STATS` | UI → SW | `resetStatistics()` — zeroes the counters and stamps `lastReset` (same: available, no current caller) |
| `HOOK_STATUS` | content → SW | `reportHookStatus()` — failed/total installer counts, the installed surface labels and the failed surface labels into `ss_diagnostics` (session storage); the top frame's report replaces the stored lists, a subframe only fills an empty one |
| `SS_DIAGNOSTIC` | content (every frame) → SW | `reportPageDiagnostics()` — `core/config.js` posts the page-side reports it used to write itself (invalid config keys, a corrupt pause, a corrupt salt) as a patch, merged under the worker's single writer. Answers `{success, diagnostics}` |
| `GET_DIAGNOSTICS` | popup/options → SW | `getDiagnostics()` — returns the installer failure record |
| `SS_BOOTSTRAP_FAILED` | content → SW | `reportBootstrapFailure()` — records a page whose environment could not be built |
| `SS_TAB_READY` | content → SW | `handleTabReady()` — stamps the salt generation the page actually derived under (fire-and-forget, no response) |
| `GET_ROTATION_STATUS` | popup → SW | `getRotationStatus()` — rotation alarm state + next fire time |
| `ROTATE_NOW` | popup/options → SW | `rotateFingerprintNow()` — removes all salts, bumps generation, reloads tabs |
| `UPDATE_ROTATION_CONFIG` | options → SW | Re-arms the rotation and salt-guard alarms after a config change |
| `ROTATE_ORIGIN` | popup → SW | Removes only the per-origin salt for one origin |
| `SS_INJECT_MAIN` | content (opaque-origin frames only) → SW | `injectMainWorld()` — `chrome.scripting.executeScript` into the sender's own frame, because Chromium will not inject a `world: "MAIN"` content script into a document with an opaque origin (`about:blank`, `srcdoc`). Deduplicated per document — `ss_inject_<documentId>` in session storage, falling back to tab+frame on a Chrome that does not report `documentId`, and swept after five seconds |
| `SS_GET_SALT` | content → SW | `getInstallSalt()` — the install-wide salt has one writer: a frame that finds no `ss_salt` asks here instead of generating its own, so a fresh install cannot end up deriving from two roots. `getInstallSalt()` is what puts the read inside the rotation queue: it calls `enqueueRotation(readOrCreateInstallSalt)` once and caches that in-flight promise for the worker's lifetime, so a burst of frames collapses into a single storage read while the CREATE still runs in the only critical section that removes salt keys. A rotation invalidates the cache instead of replaying a stale answer, and a rejected attempt is dropped so the next frame retries. Answers `{success, salt}`, or `{success: false, error, code: 'salt-unavailable'}` |
| `SS_UPDATE_SITE_SETTING` | popup/options → SW | `handleSiteSettingUpdate()` — the only writer of `ss_site_settings`. Callers send the *change* (`{origin, patch?, unset?, clear?}` or `{updates}`) and the worker merges it origin by origin inside one serialised read-modify-write, so two pages saving different fields for the same site cannot revert each other. Answers `{success, entry, applied, dropped}` or `{success:false, error, code}` |

`SS_RUN_SELF_TEST` is **not** part of this router: options sends it straight to
the tab with `chrome.tabs.sendMessage` and `content/content_main.js` answers it
with `ssTestFingerprintReport()`, so the service worker never sees it.

**Rotation paths (`rotateFingerprintNow` / `rotateOriginSalt`):**
- **Global rotation:** `ROTATE_NOW` → removes every `ss_salt:*` key → bumps
  `ss_salt_generation` → reloads open tabs → raises a notification.
- **Per-origin rotation:** `ROTATE_ORIGIN` → removes only `ss_salt:<origin>`.
  With `perOriginFingerprint: false` the whole profile shares the single
  `ss_salt` key, so there is no per-site identity to rotate: the handler answers
  `{success: false, error, code: 'per-origin-disabled'}` instead of reporting a
  rotation that changed nothing. The popup and the Identity pane surface that
  answer as "this needs per-origin fingerprints - use Generate new identity".

**bfcache guard (`stampTabGeneration` / `checkTabGeneration`):** `ss_salt_generation` + per-tab
`ss_tab_gen_<tabId>` stamps ensure a bfcached tab is reloaded on activation if
a rotation occurred while it was in the cache. The tab generation is stamped at
`document_start`; if the stored value is lower than the current
`ss_salt_generation`, the tab reloads before hooks install.

---

## 6. Global-to-file mapping

| Global | File | Purpose |
|---|---|---|
| `ssFlatDefaults`, `ssFlatToNested`, `ssConfigSchema`, `ssFlattenConfig` | `core/config-schema.js` | Single source of truth for config |
| `ssStatCategories`, `ssSumStats`, `ssRingCircumference` | `core/config-schema.js` | Shared counter list, its total, SVG ring length |
| `ssLoadConfig`, `ssNormalizeConfig`, `ssMigrateConfig`, `ssValidateConfig` | `core/config.js` | Load, merge, repair and validate stored config |
| `ssMergeOriginOverrides`, `ssOriginEnabled` | `core/config.js` | Per-origin override merge, "is this origin protected?" |
| `ssConfig`, `ssConfigNumericBounds` | `core/config.js` | Resolved config and the numeric bounds table the override clamp reads |
| `ssHashString`, `ssMixString`, `ssClampIterations`, `ssFnvInit`, `ssFnvUpdate` | `core/hash.js` | FNV-1a + KDF |
| `ssDeriveSeed`, `ssDeriveStrongSeed`, `ssDeriveSeedSimple`, `ssDeriveSurfaceSeed` | `core/hash.js` | Seed derivation |
| `ssDeriveStrongSeedAsync`, `ssDeriveSurfaceSeedAsync` | `core/hash.js` | Async wrappers that resolve to the synchronous value in every realm (no PBKDF2 branch) |
| `ssBumpSeedEpoch` | `core/hash.js` | Cache key that advances when the salt rotates |
| `ssCreatePRNG` | `core/prng.js` | Xoshiro128** |
| `ssPRNG`, `ssNoise` | `content/bootstrap.js` | The seeded stream and noise function the hooks read |
| `ssCreatePersona` | `core/persona.js` | The one persona table every surface derives from |
| `ssGetSalt`, `ssIsValidSaltScope` | `core/salts.js` | Per-origin persistent salt, and the shared salt-scope predicate |
| `ssTimingUtils` | `core/timing.js` | Timing jitter helpers |
| `ssStealth` | `core/stealth.js` | Patch tracking + global cleanup |
| `ssHookInstallers` | all `hooks_*.js` | Installer registration list |
| `ssHookFailures` | any `hooks_*.js` that throws | Surface ids whose installer threw, read by `content/content_main.js` |
| `ssHookWrap` | `content/hook_support.js` | The one wrapper every hook runs its install body through, so a failure swallowed inside a surface is still reported on `ssHookFailures` |
| `ssHookTrack` | `content/hook_support.js` | The per-surface read counter every hook calls; hidden by `core/stealth.js` with the other `ss*` globals |
| `ssReady`, `ssEnv` | `content/bootstrap.js` | Async env promise + resolved env |
| `ssStatsTracker` | `content/stats_tracker.js` | Counter batching, plus `openMainBridge()` — the accessor that hands `content/bootstrap.js` the MAIN world's end of the private port |
| `ssTestFingerprint`, `ssTestFingerprintReport` | `content/test_fingerprint.js` | Diagnostic self-test |
| `ssChromeStableVersions`, `ssPickChromeVersion` | `core/chrome-versions.js` | Real Chrome version table and the one pick policy both worlds use |
| `ssAntiBot` | `core/antibot.js` | Anti-bot challenge guard: the widget-frame / challenge-markup predicate `content/bootstrap.js` consults before installing anything |
| `ssSharedTables` | `core/shared-tables.js` | The lookup tables more than one surface reads, published once instead of copied per hook (IP-35) |
| `ssBuildWorkerShim` | `content/worker_shim.js` | Builds the worker-realm shim in the MAIN world; swept off the isolated global once the injector consumes it (or, on a challenge frame, dropped early) |

All `ss*` globals are made non-enumerable by `cleanupGlobals()` in
`core/stealth.js` so a single `Object.keys(globalThis)` cannot detect the
extension.

---

## 7. Rotation lifecycle

```
User clicks "Generate new identity"
  │
  ▼
popup.js / options.js → chrome.runtime.sendMessage({ type: 'ROTATE_NOW' })
  │
  ▼
background/service-worker.js
  1. chrome.storage.local.remove(['ss_salt', 'ss_salt:<origin>', …])
  2. ss_salt_generation++   (stored in chrome.storage.local)
  3. If reloadTabsOnRotation:
     chrome.tabs.query({}) → reload each tab's active tab
  4. chrome.notifications.create(...)  (unless suppressed)
  │
  ▼
Tab reloads → document_start → ISOLATED scripts re-run
  → bootstrap.js reads new generation stamp
  → if stale: reload again (bfcache guard)
  → salt regeneration → new seed → new persona
  → port handshake → MAIN-world hooks installed
```

---

## 8. Testing strategy

| Layer | File | What it checks |
|---|---|---|
| Syntax | `verify.ts` | Every runtime `.js` file passes `node --check` |
| Structure | `verify.ts` | Namespace, storage contract, manifest, hook coverage, config SSOT |
| Behaviour | `test.ts` | Core determinism (hash, PRNG, config sanitize) |
| Behavioural | `test.ts` | MAIN-world init handshake (vm context, transferred port, latch + whitelist + completeness check) |
| Behavioural | `scripts/tests/*.ts` | Rotation/salt-guard execution, diagnostics, per-frame coverage, config validation |
| Structural | `test.ts` | `toString` prefixes, method shims, cross-world parity |
| Build | `build.ts` | dist/ freshness (runs verify twice) |

**Gaps:** one, and it is the interesting kind — behaviour that is asserted by
reading source text rather than by running it:

- **Storage-path execution.** `scripts/test.ts` evaluates each core file with
  `chrome` bound to `undefined`, so `ssLoadConfig`, the `ssConfigVersion: 0`
  migration, per-origin salt creation and the sync-mirror adopt path never
  execute. They are pinned by substring checks, which pass even when the logic
  is broken. The suites under `scripts/tests/` drive the service worker and
  `content/bootstrap.js` against a stub `chrome`, so the rotation queue (and its
  serialisation), the bootstrap-failure diagnostics (`SS_BOOTSTRAP_FAILED`) and
  the bfcache staleness guard *are* executed there; `core/config.js` is the file
  that still only runs inside sandboxes that supply their own answers, never
  against a storage area it has to read.

Playwright covers the browser-level surfaces under `tests/e2e/`, but not that
code path.

---

## 9. File layout

```
shapeshift/
├── manifest.json                    MV3 manifest: permissions, content scripts, CSP
├── popup/                           Toolbar popup (html + css + controller)
├── options/                         Full-page settings UI (the control room)
├── core/                            Pure engine, no DOM assumptions (TypeScript)
│   ├── config-schema.ts             Defaults + schema + presets + ring constant
│   ├── config.ts                    Load/merge/migrate/validate stored config
│   ├── hash.ts                      FNV-1a KDF (realm-independent)
│   ├── chrome-versions.ts           Real Chrome stable version table
│   ├── prng.ts                      Xoshiro128**
│   ├── timing.ts                    Timing jitter
│   ├── stealth.ts                   Patch tracking + global cleanup
│   ├── persona.ts                   The one frozen persona record
│   ├── antibot.ts                   Anti-bot challenge guard: widget hosts, paths, interstitial markup
│   ├── salts.ts                     Per-origin salt management
│   ├── shared-tables.ts             Lookup tables more than one surface reads (ssSharedTables)
│   └── global-types.d.ts            Ambient types for the globals core/ publishes
├── content/                         Content scripts (TypeScript)
│   ├── hooks_*.ts                   One hook per protected surface (ISOLATED)
│   ├── hook_support.ts              Shared ssHookWrap used by every hook (ISOLATED)
│   ├── bootstrap.ts                 Seed + env + handshake (ISOLATED)
│   ├── stats_tracker.ts             Counter batching + the private MAIN bridge (ISOLATED)
│   ├── test_fingerprint.ts          Diagnostic sampler (Options injects it on demand)
│   ├── content_main.ts              Installs the registered hooks (ISOLATED)
│   ├── page_world_injector.ts       Page-visible patches + bridge (MAIN)
│   ├── worker_shim.ts               Worker-realm shim for the page (MAIN)
│   └── content-globals.d.ts         Ambient types for the globals content/ publishes
├── background/
│   └── service-worker.ts            Message router + rotation + bfcache guard
├── scripts/                         Node utilities (never shipped)
│   ├── verify.ts                   Structural gate
│   ├── compile.ts                  Strip the TypeScript sources into build/
│   ├── test.ts                     Inline assertions + the suite runner
│   ├── tests/                       One *.ts suite per area
│   ├── lib/                        Suite loader, emit, assets, fixtures, brand spec
│   ├── build.ts                    Package the runtime tree into dist/
│   ├── bench.ts                    Hot-path benchmark
│   ├── bump-version.ts             Sync version across manifest + package
│   ├── commit-msg.ts               Conventional Commits validator
│   ├── generate-icons.ts           Regenerate toolbar icons
│   ├── regen-zones.ts              Rebuild the timezone alias table
│   ├── rename-namespace.ts         One-shot fp* → ss* migration
│   └── watch.ts                    Rebuild dist/ on change
├── tests/e2e/                       Playwright + axe specs against dist/
├── images/                          Icon assets (16/32/48/128) + icon.png master + logo.svg
├── build/                           Compiled runtime tree Chrome loads (git-ignored)
├── _locales/en/                     Message catalog the manifest's __MSG_*__ tokens resolve against
├── dist/                            Built extension (git-ignored; freshness-checked)
├── BRAND.md                         Brand mark, aurora and numbers (human twin of scripts/lib/brand-spec.ts)
├── LICENSE                          MIT license text
├── package.json                     Scripts and the dev tooling (never shipped)
├── tsconfig.json                    Typecheck scope: the shipped runtime
├── tsconfig.scripts.json            Typecheck scope: scripts/ + the root configs
├── tsconfig.e2e.json                Typecheck scope: tests/e2e
├── eslint.config.ts                 ESLint flat config
├── playwright.config.ts             Playwright runner config
├── screenshot.png                   Store screenshot
├── README.md                        User-facing overview + protected-surface table
├── AGENTS.md                        Contribution rules + non-negotiable invariants
├── CONTRIBUTING.md                  Setup, coding standards, commit standard
├── ARCHITECTURE.md                  This file
├── BUILD.md                         Build, gate and troubleshooting notes
├── CHANGELOG.md                     Release history
├── SECURITY.md                      Threat model + known limitations
└── PRIVACY.md                       What is stored, and where
```

---

## 10. No line counts in prose

This file used to quote file sizes and line numbers — a size in parentheses
after a filename, `lines 23–37`, `verify.ts line 279`. Every one of them was
wrong within two releases, and a reader following them landed in unrelated code.

The rule now: **docs never quote line counts or line numbers.** Name the
function, the section or the constant instead — those survive refactors, and
`scripts/verify.ts` (§ "docs match code") fails the build if a count or a line
reference creeps back in. For sizes, use `wc -l`; for locations, grep the
identifier.
