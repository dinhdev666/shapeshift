# AGENTS.md — ShapeShift

Guidance for AI coding agents (and humans acting like them) working in this repository.

## 1. What this project is

**ShapeShift** is a Chromium Manifest V3 extension that gives every website a different, stable device fingerprint. Created by **Phạm Văn Định**, it ships with a premium control-room UI.

Core idea: derive a deterministic PRNG seed from `(persistent salt, page origin)` and use it to perturb every fingerprinting surface in the **Protected surfaces** table in `README.md`. A surface that a page can read through a `content/hooks_<surface>.ts` file gets an ISOLATED installer; the ones the page observes directly are patched in the MAIN world as well.

## 2. Repository layout

```
manifest.json                 MV3 manifest (permissions, content scripts, CSP)
background/service-worker.ts  Rotation alarms, stats aggregation, message router
core/                         Pure engine, no DOM assumptions
  config-schema.ts              Defaults, group table, presets and the ordered surface list (the one source)
  config.ts                     Config load/merge/defaults from chrome.storage
  hash.ts                       Deterministic seed derivation (KDF)
  prng.ts                       Xoshiro128** PRNG
  persona.ts                    One frozen persona record per (salt, origin)
  antibot.ts                    Anti-bot challenge guard consulted before any install
  salts.ts                      Persistent per-install salt management
  timing.ts                     Timing/jitter helpers used by hooks
  stealth.ts                    Patch tracking + global cleanup
  chrome-versions.ts            Chrome version table shared by UA and WebGL
  shared-tables.ts              Lookup tables more than one surface reads (ssSharedTables)
  global-types.d.ts             Ambient types for the globals core/ publishes
content/                      Content scripts (ISOLATED world unless noted)
  hooks_*.ts                    One file per protected surface
  hook_support.ts               The shared helpers every hook runs through: ssHookWrap,
                                ssHookTrack, ssJitter / ssJitterFull / ssJitterExecution,
                                ssDefineInterfaceMethod
  bootstrap.ts                  Builds PRNG/env from config + origin
  stats_tracker.ts              Counts intercepted reads
  test_fingerprint.ts           Self-test harness (diagnostic only; injected on demand by
                                the Diagnostics pane, never listed in manifest.json)
  content_main.ts               Installs all registered hooks
  page_world_injector.ts        GENERATED MAIN-world bundle, assembled from src/page_world/*.ts.part
  worker_shim.ts                MAIN world: worker-realm shim
  content-globals.d.ts          Ambient types for the globals content/ publishes
popup/                        Toolbar popup — status, per-site toggle, rotation
options/                      Full-page settings UI (the "control room")
ui/                           Extension-page module both write surfaces load before their controller
  site-settings.ts              The one ss_site_settings delta protocol: build a delta, apply it to
                                the map a page just read (CORE-02)
  copy.ts                       The counters and refusal wording both pages print (GAP-53)
  dom.ts                        The toast and the awaited tab reload
  ui-globals.d.ts               Ambient types for the globals these three publish
scripts/                      Node utilities (verify, compile, test, bench, build, icons, migration)
  lib/                          Shared script helpers
  tests/                        Node unit suites, one per area (discovered by scripts/lib/suites.ts)
_locales/en/                  Message catalog the manifest's __MSG_*__ tokens resolve against
images/                       Icon assets (16/32/48/128) + icon.png master + logo.svg
src/page_world/                 Ordered MAIN-world injector fragments (assembled by scripts/assemble-injector.ts)
tests/                        Playwright/axe specs only; its sole directory is e2e/
  e2e/                          Browser specs against dist/ (`pnpm run test:e2e`)
.github/workflows/            CI: the gate, ESLint, Prettier, typecheck, bench, e2e, commit lint
build/                        GENERATED: the type-stripped .js Chrome loads
dist/                         GENERATED: packaged build/ + docs, git-ignored
```

The tooling is TypeScript too: `scripts/**/*.ts` plus `eslint.config.ts` and
`playwright.config.ts` are type-checked by `tsconfig.scripts.json` and run
through `tsx` (`node --import tsx scripts/<name>.ts`). `tsconfig.json` covers the
shipped runtime only, `tsconfig.e2e.json` the Playwright suite.

The runtime sources are TypeScript; `build/` holds the `.js` that the manifest
actually loads. `scripts/compile.ts` produces it by stripping the type
annotations and nothing else (see `scripts/lib/emit.ts`), so the emitted text
is the source text minus the types. Never edit `build/` or `dist/` by hand, and
never commit them.

## 3. Non-negotiable rules

1. **Namespace is `ss` / `ss`-prefixed.** The retired `fp`-prefixed namespace must not come back. New globals, storage keys, and message types must use the `ss` prefix. This rule governs the content-script realm and the storage/message contracts; `ui/` is extension-page code only, and the plain function names it publishes are globals of the popup and options documents, which no page can observe.
   - Storage keys: `ssConfig`, `ss_salt`, `ss_stats`, `ss_site_settings`, `ss_rotation_info`, `ss_diagnostics` — the full contract is section 6
   - Globals: `ssConfig`, `ssPRNG`, `ssNoise`, `ssEnv`, `ssReady`, `ssStealth`, ...
   - Messages: `UPDATE_STATS` (ISOLATED → worker counters), `SS_STAT` (MAIN → ISOLATED statistics bridge, on the transferred port), `SS_MAIN_SAMPLE` (ISOLATED → MAIN: the self-test asking for the page-visible value of a few surfaces, on that same port), `SS_MAIN_SAMPLE_RESULT` (MAIN → ISOLATED: those page samples, so Diagnostics can print a per-surface page-vs-self-test verdict), `SS_INIT_PAGE_HOOKS` (ISOLATED → MAIN handshake: `{type, protocol}` plus the statistics port transfer; it carries no config), `SS_DELIVER_MAIN_CONFIG` (ISOLATED → worker: signed config payload, injected into MAIN with `chrome.scripting.executeScript`), `HOOK_STATUS` (install report), `SS_BOOTSTRAP_FAILED` (a page that could not build an environment), `SS_TAB_READY` (the generation a tab loaded under), `SS_UPDATE_SITE_SETTING` (a site-settings delta), `SS_INJECT_MAIN` (opaque-frame injection request), `SS_GET_SALT` (a frame asking the worker for the install salt), `GET_TAB_HEALTH` (extension pages reading the sanitised per-tab protection record)
2. **No network calls, ever.** The extension is fully offline and collects nothing. Do not add `fetch`/`XMLHttpRequest`/analytics to runtime code.
3. **Determinism is the product.** The same `(salt, origin, config)` must always produce the same spoofed values. Never introduce `Math.random()` or `Date.now()` into a seed-derivation path — use the seeded PRNG from `core/prng.ts`.
4. **Isolated vs MAIN world.** Anything a page can observe must be patched in the MAIN world (`content/page_world_injector.ts` for page APIs, `content/worker_shim.ts` for worker realms). ISOLATED-world files only load config and compute values. Do not `eval` page code from an ISOLATED script.
5. **Every hook is reversible and descriptor-faithful.** Register through `globalThis.ssHookInstallers` and guard with `ssStealth.isPatched()` / `markPatched()`.
   A patch that REPLACES an existing member must copy the flags off the descriptor it replaces — Chromium's prototype getters and methods are **enumerable**, so redefining a shadowed native as `enumerable: false` deletes its name from `Object.keys`: one `Object.keys(Navigator.prototype)` count then tells a page the extension is installed. Use `nativeEnumerable(obj, prop)` in `content/page_world_injector.ts` rather than a literal flag.
   `enumerable: false` is correct only for a member that genuinely did not exist before (a new shim). Keep it non-enumerable and, where it shadows nothing, leave the global budget alone: every new `ss*` name is a tell.

## 4. Adding a new protected surface

1. Create `content/hooks_<surface>.ts` following the existing file shape: push an installer onto `globalThis.ssHookInstallers`, guard with `ssStealth`, read values from `ssConfig`, perturb using `ssPRNG`, and call `globalThis.ssHookTrack('<surface>Reads')` (the tracker call is guarded once, in `content/hook_support.ts`).
2. Add the file to the **ISOLATED** `content_scripts[0].js` array in `manifest.json`, before `bootstrap.js`. A core helper the surface needs goes in that same array with the other `core/` entries, ahead of the hooks (`core/antibot.ts` is the example).
3. If the page must see the patch, add a MAIN-world counterpart: `content/page_world_injector.ts` for page APIs, `content/worker_shim.ts` for worker realms. The manifest declares no `web_accessible_resources` at all (IP-20), so nothing is injected by URL.
4. Add the default to `core/config-schema.ts`, a `GROUPS` entry (which renders the toggle) in `options/options.ts`, and a chip in the `popup/popup.ts` module list if it deserves one.
5. Document it in `README.md` (feature list + Protected surfaces table).

## 5. UI conventions

The UI is intentionally opinionated: Graphite & Cobalt enterprise glass (quiet translucent sheets, solid cobalt accent, no neon gradients), Inter for text and JetBrains Mono for numerics.

- Reuse the CSS variables in `options/options.css` and `popup/popup.css` (`--bg-0`, `--surface`, `--stroke`, `--accent`, `--text-dim`, ...). Do not hard-code new hex colors unless you also add a variable.
- Accent gradient = `linear-gradient(120deg, var(--accent), var(--accent-2))`.
- Interactive elements need `:hover`, `:active`, and `:focus-visible` states.
- Respect `@media (prefers-reduced-motion: reduce)`.
- Build DOM with `document.createElement` + `textContent`. Never inject user or page-derived strings via `innerHTML`.
- All user-facing copy is English, sentence case, no trailing period on labels.

## 6. Storage contract

| Key | Shape | Owner |
|---|---|---|
| `ssConfig` | flat config object (see `options/options.ts` `DEFAULTS` and `core/config-schema.ts`), including `syncConfig` (boolean, default `false`) | options page |
| `ss_salt` | hex string (install-wide `ss_salt`, or `ss_salt:<origin>` per site) | `core/salts.ts` |
| `ss_stats` | counters, e.g. `totalCanvasReads`, `sitesProtected`, plus `sitesProtectedArray` (the origins that reported reads, capped at the most recent 500) | `stats_tracker.ts` / service worker |
| `ss_site_settings` | `{ "<origin>": { enabled: boolean, reason?: string, pausedUntil?: ISO, persona?: string, rotationHours?: number, lastRotation?: ISO, noiseOverrides?: { geolocation?: { noiseLevel: number }, timingJitter?: number } } }` | written by `background/service-worker.ts` (`SS_UPDATE_SITE_SETTING`, serialised through one queue), read by popup + options. A controller sends a delta (`patch` / `unset` / `clear`) rather than the whole map, so two open UIs cannot revert each other. The only exception is a page-local write when the worker answers nothing at all (a dead channel); it is never used for an explicit `success: false` |
| `ss_rotation_info` | `{ lastRotation: ISO, rotationCount: number, perOriginRotationCount: number, lastOriginRotation: number \| null }` | service worker; shared `ui/rotation.ts` fallback only when the worker channel is dead |
| `ss_rotation_history` | **retired.** Nothing writes it: a per-rotation timeline is more log than a high-privilege extension should keep, and `ss_diagnostics` already carries what debugging needs. `initializeStorageInner()` removes the key on every startup, so a profile that still holds the old array drops it | service worker (removal only) |
| `ss_diagnostics` | `{ failedInstallers, totalInstallers, installedSurfaces, installedSurfaceCount, failedSurfaces, failedSurfaceCount, lastFailureAt, lastFailureOrigin, lastWorkerError, lastWorkerErrorAt, invalidConfigKeys?, invalidConfigAt?, configReadFailed?, corruptPauseUntil?, corruptPauseAt?, corruptSalt?, corruptSaltAt?, corruptSiteSettings?, corruptSiteSettingsAt?, corruptSiteEntry?, corruptSiteEntryAt?, corruptRotationInfo?, corruptRotationAt?, bootstrapFailureReason?, bootstrapFailureAt? }` (storage.session). `corruptSalt`/`corruptSaltAt` record the first time `core/salts.ts` found an unusable stored salt (a legacy or hand-edited value that is not a 32-hex-digit string) and had to replace it, so a silently regenerated identity is visible instead of looking like a first-run install; `corruptSiteSettings`/`corruptSiteSettingsAt` record the first read that found `ss_site_settings` was not a plain object (a string, an array, `null`), so a map that has been replaced by garbage is visible instead of reading as "no sites"; `corruptSiteEntry`/`corruptSiteEntryAt` record the first time an origin's entry in that map was not a plain object (the map itself can be valid while one origin holds a string), so an entry that had to be replaced instead of merged is visible; `lastWorkerError`/`lastWorkerErrorAt` record an unexpected throw inside a router handler, so Diagnostics can show a worker that is failing silently; `installedSurfaces`/`installedSurfaceCount` are the surface labels the last page installed, so a surface that never ran is visible instead of counted; `failedSurfaces` is the distinct, sanitised list of surface labels whose installer threw (top-frame report replaces, a subframe only fills it while empty), so the UI can name the failure instead of counting it | `background/service-worker.ts` (sole writer; `core/config.ts` and `core/salts.ts` only send `SS_DIAGNOSTIC`) |
| `ss_salt_generation` | integer generation counter (chrome.storage.local) | `background/service-worker.ts`; shared `ui/rotation.ts` fallback on a dead channel |
| `ss_tab_gen_<tabId>` | integer generation stamp (chrome.storage.session) | `background/service-worker.ts` (salt-change guard) |
| `ss_tab_health` | `{ "<tabId>": { origin, status: "protected" \\| "failed", failed, total, reason?, updatedAt } }` (storage.session) | `background/service-worker.ts`, from ISOLATED `HOOK_STATUS` / `SS_BOOTSTRAP_FAILED` reports |
| `ss_inject_<documentId>` | short-lived marker (chrome.storage.session) | `background/service-worker.ts` — dedupes `SS_INJECT_MAIN` so one opaque-origin document is not injected twice |
| `ssConfigResetAt` | ISO timestamp of the last deliberate "Reset all" (chrome.storage.local) | `options/options.ts`, honoured by `core/config.ts` |

`ss_rotation_info` is written by the worker through the rotation queue and the
one `writeRotationInfo()` helper. The shared `ui/rotation.ts` local fallback
writes it only when the worker channel is completely dead, and replaces salts
with fresh values instead of deleting them (B04/I01). Otherwise two rotations cannot lose an
increment. `rotationCount`/`lastRotation` describe profile-wide rotations and
`perOriginRotationCount`/`lastOriginRotation` the per-site ones (the two are
recorded separately so "identities rotated" is not a blend of both), and every
field is coerced to a number on write, so a hand-edited string cannot turn the
next increment into a concatenation.

`syncConfig` is the only switch that decides whether `chrome.storage.sync` is
used at all. It ships `false`: nothing is written to `.sync` and nothing is
adopted from it, so settings stay on this device. With it on, `ssConfig` is
mirrored and a local copy still wins; the salt never travels through sync.
Turning it off removes this extension's synced replica, and the adoption path
re-reads local `ssConfig`/`ssConfigResetAt` after `sync.get` so a save made
during that read is never overwritten. The per-origin override helpers
`ssApplySiteOverrides` / `ssSetOriginOverrides` keep the one live config object
in step across reloads for sites with a persona or noise override.

Absence of an origin in `ss_site_settings` means **protection is ON** for that origin. A pause is recorded explicitly as `{ enabled: false }`, and `ssOriginEnabled(entry, now)` in `core/config.ts` is the single definition of "is this origin protected?" — a pause whose `pausedUntil` has lapsed counts as resumed.

The `ss_salt_generation` counter and `ss_tab_gen_<tabId>` per-tab stamps are
internal implementation details of the bfcache staleness guard: they ensure a
tab restored from the back/forward cache is reloaded after a salt rotation.
They are not surfaced to the UI.

`ss_stats.sitesProtectedArray` is capped at the most recent 500 origins (the same
bound the pending-origin queue uses), so a long-lived profile cannot grow the
record without limit; `sitesProtected` is that array's length.

## 7. Commands

```bash
pnpm run compile      # strip the TypeScript sources into build/ (the runtime tree)
pnpm run verify       # compile, then structural + syntax check of the whole extension
pnpm run lint         # compile, then the gate in lint mode, ESLint and Prettier
pnpm test             # compile, the gate, then the core unit tests
pnpm run typecheck    # tsc --noEmit over every runtime .ts source, then the tooling and the e2e project
pnpm run typecheck:strict-ui # strict-mode gate for the shared extension-page modules
pnpm run typecheck:strict-popup # strict-mode gate for the toolbar popup controller
pnpm run typecheck:strict-background # strict-mode gate for the service worker
pnpm run typecheck:strict-core # strict-mode gate for the pure engine modules
pnpm run typecheck:strict-options # strict-mode gate for the Options page controller
pnpm run typecheck:strict-content # strict-mode gate for content scripts (this-binding checks relaxed)
pnpm run typecheck:strict-scripts # strict-mode gate for converted Node tooling modules (runner/test suites are temporary exceptions)
pnpm run typecheck:scripts # tsc -p tsconfig.scripts.json over scripts/ + the root configs
pnpm run typecheck:e2e # tsc -p tsconfig.e2e.json over tests/e2e only
pnpm run build        # compile, gate, then package build/ into dist/
pnpm run bench        # hot-path benchmark (deterministic derivations)
pnpm run icons        # regenerate images/icon*.png
pnpm run regen:zones  # rebuild ZONE_SIGNATURES from the host tz database (--check to diff)
pnpm run regen:tables # regenerate shared ISOLATED/MAIN tables from core one-source data
pnpm run check:tables # verify generated shared-table copies have not drifted
pnpm run migrate      # one-shot fp* -> ss* migration (idempotent)
pnpm run bump         # stamp a new version into manifest.json and package.json
pnpm run dev          # watch the runtime tree and rebuild dist/ on change
pnpm run format       # prettier --write .
pnpm run lint:eslint # compile, then ESLint alone
pnpm run lint:prettier # Prettier alone
pnpm run lint:docs     # check relative documentation links and anchors
pnpm run test:e2e     # Playwright + axe; run `node --import tsx scripts/build.ts` first
pnpm run test:a11y    # the axe accessibility specs alone
pnpm run lint:commits # Conventional Commits check over the branch history
```

`verify`, `lint` and `test` compile first, so a plain `pnpm run verify` always
checks the current sources. `node --import tsx scripts/verify.ts` on its own does not: it
needs a `build/` tree and says so if one is missing.

Run `pnpm run verify` before every commit. CI also runs `scripts/test.ts`,
ESLint, Prettier, `tsc --noEmit` (runtime sources plus the tooling and
`tests/e2e` projects),
the hot-path benchmark and the Playwright/axe
suite, so "verify is green" is the floor, not the whole gate. Browser tests load
`dist/` (see `tests/e2e/fixtures.ts`), so they fail on a clean clone until
`node --import tsx scripts/build.ts` has run. The build needs Node 22.13+ for
`module.stripTypeScriptTypes`, and every script runs through `tsx`
(`node --import tsx scripts/<name>.ts`), which is a devDependency.

## 8. Manual verification checklist

1. `chrome://extensions` → Developer mode → **Load unpacked** → pick `build/` (or `dist/` for the packaged tree).
2. Open https://amiunique.org/fingerprint and confirm the console shows `[shapeshift][page] All hooks installed successfully`.
3. Toggle the popup switch off, reload, confirm the site now sees real values.
4. Press **Generate new identity** in Settings → Identity, reload, confirm the fingerprint changed but stays stable across further reloads.
5. Verify no `fp`-prefixed keys remain in `chrome.storage.local`.

## 9. Commit conventions

The full standard — types, scopes, body and footer rules, breaking changes — lives in
[`CONTRIBUTING.md`](CONTRIBUTING.md) section 5. The short version:

- Conventional Commits: `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`, `perf:`, `build:`, `ci:`, `style:`, `revert:`.
- Scope by area where useful: `feat(options): ...`, `fix(webgl): ...`.
- Subject is imperative, lowercase, no trailing period, max 72 characters.
- `BREAKING CHANGE:` footer plus `!` after the type for breaking changes.
- One logical change per commit. Never commit `node_modules/` or build output.
- Keep the working tree clean: `git status` must show only intended files.
- The standard is enforced: `pnpm run lint:commits` checks the branch history and
  `.github/workflows/commit-lint.yml` checks every commit a push or PR adds.
  Merge commits are not exempt — squash-merge with a conventional PR title, or
  write `chore: merge pull request #N from <branch>`.
