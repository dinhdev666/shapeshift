# Build and packaging

ShapeShift is TypeScript and loads unpacked. There is **no bundler, no
transpiler and no runtime dependency**: the build strips the type annotations
from the sources in `core/`, `content/`, `background/`, `popup/` and `options/`
and writes plain `.js` into `build/`, which is the tree Chrome loads.

The strip is deliberately not a `tsc` re-emit. `tsc` reprints the file (it
reindents, and rewrites `function name (x)` as `function name(x)`), and the
structural gate in `scripts/verify.ts` pins about a thousand substrings of the
real source text. `module.stripTypeScriptTypes` removes the annotations and
touches nothing else, so the emitted `.js` is the source text minus the types —
which is what lets the gate and the unit suites keep testing the code that
actually ships. `tsc` is still the type checker: `pnpm run typecheck` runs
`tsc --noEmit` over every source.

## Prerequisites

- Node.js >= 22.13.0 (used only for the scripts in `scripts/`; the emit needs
  `module.stripTypeScriptTypes`)
- pnpm >= 10.0.0 (to run the script shortcuts and install the dev tooling; the
  repository pins `pnpm@10.0.0` in `packageManager`, so a pnpm 9 toolchain is
  refused by Corepack)
- Chrome (or any Chromium browser) 121 or newer: `minimum_chrome_version` is
  `"121"` in the manifest, and the manifest sets `"incognito": "not_allowed"`, so
  the extension never runs in an incognito window

The extension ships no runtime dependencies: every file Chrome loads uses only
the browser platform. The **tooling** does have devDependencies — ESLint with
`typescript-eslint` and `jiti`, Prettier, TypeScript, the Chrome API type
definitions, `tsx` (which runs the TypeScript scripts), the Playwright runner and
axe-core — so install them once after cloning:

```bash
pnpm install --frozen-lockfile
```

The tooling is TypeScript and runs through `tsx` (`node --import tsx scripts/…`),
so `tsx` must be installed for anything in `scripts/` to start; the ESLint,
Prettier, `tsc` and `playwright` commands need `node_modules/` too. The shipped
runtime itself still has zero dependencies — `tsx`, `typescript-eslint` and
`jiti` are devDependencies and never reach `build/` or `dist/`.

## Commands

| Command | What it does |
|---|---|
| `pnpm run compile` | Strips the TypeScript sources into `build/`, the runtime tree. |
| `pnpm run verify` | Compiles, then runs the structural + syntax gate. **Run before every commit.** |
| `pnpm run lint` | Compiles, then the gate in lint mode, ESLint and Prettier. |
| `pnpm test` | Compiles, runs the gate, then the core unit tests: the assertions inline in `scripts/test.ts` and the suites under `scripts/tests/`. |
| `pnpm run build` | Compiles, runs the gate, then packages `build/` into `dist/`. |
| `pnpm run bench` | Measures the canvas/audio noise hot path against `build/`. |
| `pnpm run test:e2e` | Playwright + axe against the packaged extension. Run `node --import tsx scripts/build.ts` first — the command itself only runs `playwright test`. |
| `pnpm run icons` | Regenerates `images/icon*.png` (pure Node, no image libraries). |
| `pnpm run migrate` | One-shot `fp*` -> `ss*` namespace migration. Idempotent. |
| `pnpm run dev` | Watches the runtime tree and rebuilds `dist/` on every change (no dev server). |
| `pnpm run bump` | Bumps `manifest.json`, `package.json` and `CHANGELOG.md` together. |
| `pnpm run typecheck` | `tsc --noEmit` over every runtime `.ts` source, then `tsconfig.scripts.json` (the Node tooling) and `tsconfig.e2e.json`. |
| `pnpm run typecheck:scripts` | `tsc -p tsconfig.scripts.json` — the tooling under `scripts/` and the two root configs. |
| `pnpm run typecheck:e2e` | `tsc -p tsconfig.e2e.json` — the Playwright suite under `tests/e2e` alone. |
| `pnpm run lint:eslint` | Compiles, then ESLint alone, over the same scope as `pnpm run lint`. |
| `pnpm run lint:prettier` | Prettier alone, over the checked set (the Playwright suite and the root `tsconfig*.json`). |
| `pnpm run lint:commits` | Conventional Commits check over every commit reachable from `HEAD`. |
| `pnpm run format` | `prettier --write` over the checked set. |
| `pnpm run regen:zones` | Rebuilds the timezone alias table from the host tz database (`--check` to diff). |
| `pnpm run test:a11y` | The axe accessibility specs alone. |

## Packaging

```bash
pnpm run build           # -> dist/
node --import tsx scripts/build.ts --out /tmp/shapeshift-dist   # any existing non-source directory
node --import tsx scripts/build.ts --zip   # -> dist/ + shapeshift-<version>.zip
```

The build compiles the sources, runs `scripts/verify.ts` and aborts if the gate
fails. It then packages `build/` — the compiled `background/`, `core/`,
`content/`, `popup/` and `options/` trees plus the files that are not
TypeScript: `manifest.json`, `popup/popup.css`, `popup/popup.html`,
`options/options.css`, `options/options.html`, `images/` and `_locales/` — plus
`README.md`, `LICENSE` and `CHANGELOG.md` into `dist/`. `dist/` is git-ignored.

`--out` names the package directory, and the guard (`scripts/lib/out-guard.ts`)
applies three rules before the gate runs (IP-56, IMPROVEMENTS-M7): `dist` is
always accepted; a value that does not name an existing directory is refused
(there is nothing to package into yet - create it first); and an existing
directory is refused only when it is a source root, `node_modules`, `build` or
`.git`. `--out core` used to pass the name guard, delete the TypeScript sources
and still produce a green build.

### The store archive

`--zip` writes `shapeshift-<version>.zip` beside `dist/` (never inside it, so the
`dist/` freshness check cannot see a file the build did not copy). The archive is
reproducible (IP-74): `scripts/lib/zip.ts` walks `dist/` in sorted order and
stamps every entry with one fixed timestamp, so the same tree always yields
byte-identical bytes and a re-run produces no diff. It is STORE-only — no
compression — which is what the Web Store accepts and what keeps the writer
dependency-free.

`build/` is a complete runtime tree, not just the compiled `.js`:
`scripts/compile.ts` copies the non-TypeScript runtime files in as well, so the
gate, the unit suites and `dist/` all read one tree and no check can pass
against a file the browser does not get.

`_locales/` is part of the package, not documentation: the manifest names the
extension with `__MSG_appName__` and sets `"default_locale": "en"`, so a tree
assembled without it is one Chrome refuses to load. `scripts/verify.ts` fails
when the copied `_locales/` catalogue is missing for that reason.

## Browser tests

`pnpm run test:e2e` (and `test:a11y`) load the packaged extension: the Playwright
fixtures hard-code `../../dist` in `tests/e2e/fixtures.ts`. Run the build first,
or the browser starts without an extension and the suite times out instead of
reporting a useful error:

```bash
node --import tsx scripts/build.ts
pnpm run test:e2e
```

The build step is not optional and not folded into the script: `pnpm run test:e2e`
is `playwright test` alone, so a tree that was never packaged has no `dist/` for the
fixtures to load. Chrome 121+ is required for the run itself
(`minimum_chrome_version`), and the extension does not load in an incognito window
(`"incognito": "not_allowed"`), so the suite must use a regular one.

## Loading the extension

### Chrome / Edge

1. Run `pnpm run verify`.
2. Open `chrome://extensions/`.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select either `build/` (development) or `dist/` (packaged). The repository
   root is no longer loadable: the manifest lists `.js` files that only exist
   after the compile step.

Firefox and Safari are not supported: the manifest targets Chromium MV3 and the
hooks rely on `world: "MAIN"` content scripts.

## Project layout

```
manifest.json                 MV3 manifest (permissions, content scripts, CSP)
background/service-worker.ts  Rotation alarms, stats aggregation, message router
core/                         Pure engine, no DOM assumptions
  config-schema.ts              Defaults, groups and presets (the one source)
  config.ts                     Config load/merge/repair/defaults from chrome.storage
  hash.ts                       Deterministic seed derivation (KDF)
  prng.ts                       Xoshiro128** PRNG
  salts.ts                      Persistent per-install salt management
  timing.ts                     Timing/jitter helpers
  stealth.ts                    Patch tracking + global cleanup
  persona.ts                    One frozen persona record per (salt, origin)
  chrome-versions.ts            Chrome version table shared by UA and WebGL
  antibot.ts                    Anti-bot challenge guard consulted before any install
  shared-tables.ts              Lookup tables more than one surface reads (ssSharedTables)
  global-types.d.ts             Ambient types for the globals core/ publishes
content/                      Content scripts (ISOLATED world unless noted)
  hooks_*.ts                    One file per protected surface
  hook_support.ts               Shared ssHookWrap every hook install body runs through
  bootstrap.ts                  Builds PRNG/env from config + origin
  stats_tracker.ts              Counts intercepted reads
  test_fingerprint.ts           Self-test harness (diagnostic only)
  content_main.ts               Installs all registered hooks
  page_world_injector.ts        MAIN world: page-visible patches + bridge
  worker_shim.ts                MAIN world: worker-realm shim
  content-globals.d.ts          Ambient types for the globals content/ publishes
popup/                        Toolbar popup
options/                      Full-page settings UI
scripts/                      Node utilities (verify, compile, test, bench, build, icons, migration, watch, regen-zones, bump-version, commit-msg); lib/ holds the shared helpers, tests/ the unit suites
tests/e2e/                    Playwright + axe specs against dist/
build/                        GENERATED: the compiled runtime tree (git-ignored)
dist/                         GENERATED: packaged build/ + docs (git-ignored)
_locales/en/                  Message catalog the manifest resolves __MSG_*__ against
```

## Verification gate

`scripts/verify.ts` is the structural gate. It checks:

- `build/` exists, so a checkout that was never compiled cannot report green
- `manifest.json` parses, uses MV3, and every referenced path exists in `build/`
- hooks load before `bootstrap.js`, and `content_main.js` loads last
- every compiled runtime file parses (`node --check`)
- no retired `fp*` identifiers
- no `innerHTML` in the popup or options controllers
- every storage key — `.local`, `.session` and `.sync` — matches the documented
  storage contract
- every `globalThis.ss*` global a hook assigns is declared in
  `core/global-types.d.ts` — the ambient declaration file the gate diffs against the
  code. `core/stealth.ts` holds the separate list of globals the cleanup pass deletes;
  it is not the declaration surface
- required project files are present

### Typecheck scope

`pnpm run typecheck` (`tsc --noEmit`) type-checks every runtime source file —
the `.ts` files under `core/`, `content/`, `background/`, `popup/` and
`options/` — against `@types/chrome` and the ambient declarations in
`core/global-types.d.ts` and `content/content-globals.d.ts`.

The include list is a set of directory globs (`core/**/*.ts`, `content/**/*.ts`,
…) rather than one entry per file, so a new source cannot escape the checker by
being forgotten in a list; `scripts/verify.ts` expands the globs and compares
them with the files on disk in both directions.

- `core/hash.ts` — the KDF; pure, and the one place a wrong type becomes a wrong
  seed.
- `core/prng.ts` — the seeded PRNG; integer arithmetic only, no DOM.
- `core/config-schema.ts` — the defaults/group/preset tables every other file
  reads.
- `core/config.ts` — the load/merge/repair path. It narrows `unknown` payloads
  field by field, and `core/global-types.d.ts` pins the shape of every storage
  hop it takes, so a payload that stops matching is a type error instead of an
  `any` cast.
- `core/salts.ts` — salt generation and storage; the `chrome.storage` surface it
  uses comes from `@types/chrome`.
- `core/persona.ts` — the frozen persona record every surface reads. It is pure,
  and `readHost()` returns the host hints the derivation is allowed to filter
  on, so its shape is part of the contract.
- `core/stealth.ts` — builds a Proxy and redefines descriptors on arbitrary
  targets; the declaration file types the targets it accepts.
- `core/timing.ts` — feature-detects browser timing APIs (`performance.memory`)
  that are not in the ambient lib set, so the declaration file supplies them.
- `core/chrome-versions.ts` — a data table plus one pure function; its
  declaration is checked against the MAIN-world copy by the unit suite.
- `core/antibot.ts` — the anti-bot challenge guard `content/bootstrap.ts` calls
  before it installs anything. Its `classify()` takes a plain input object and
  is the pure decision `detect()` delegates to, so the rule is testable without
  a DOM.
- `core/shared-tables.ts` — the tables more than one surface reads (IP-35). It
  publishes `globalThis.ssSharedTables` and is pure data plus lookups, so the
  declaration in `core/global-types.d.ts` is the whole contract.
- `content/bootstrap.ts` — builds the PRNG, the noise function and the environment
  record from the stored config, and posts the MAIN-world handshake.
- `content/content_main.ts` — installs every registered hook, in manifest order.
- `content/hook_support.ts` — `ssHookWrap`, the wrapper every install body runs
  through.
- `content/hooks_audio.ts` — the Web Audio noise surface.
- `content/hooks_canvas.ts` — the canvas readback noise surface.
- `content/hooks_detection.ts` — the automation/webdriver detection surface.
- `content/hooks_fonts.ts` — the font enumeration surface.
- `content/hooks_geolocation.ts` — the one owner of the geolocation offset.
- `content/hooks_media.ts` — the media device and codec surface.
- `content/hooks_navigator.ts` — the ISOLATED mirror of the MAIN-world navigator
  patch.
- `content/hooks_screen.ts` — the screen and window geometry surface.
- `content/hooks_sensors.ts` — the device sensor surface.
- `content/hooks_timezone.ts` — the timezone and locale surface.
- `content/hooks_touch.ts` — the touch support surface.
- `content/hooks_useragent.ts` — the User-Agent and client hints surface.
- `content/hooks_webgl.ts` — the WebGL vendor/renderer and parameter surface.
- `content/hooks_webrtc.ts` — the WebRTC device and IP surface.
- `content/page_world_injector.ts` — the MAIN-world patch table and the
  ISOLATED/MAIN handshake.
- `content/stats_tracker.ts` — the read counters and the MAIN-world statistics
  bridge.
- `content/test_fingerprint.ts` — the diagnostic self-test harness.
- `content/worker_shim.ts` — the MAIN-world shim for worker realms.
- `background/service-worker.ts` — the message router, rotation alarms, stats
  aggregation and the site-settings queue.
- `popup/popup.ts` — the toolbar controller.
- `options/options.ts` — the settings controller and the `GROUPS` table that
  renders every toggle.

The rest of the unit tests live in `scripts/tests/*.ts` — one suite per
area (`antibot`, `audio`, `commits`, `config`, `determinism`, `hooks-detection`,
`hooks-mirrors`, `hooks-shapes`, `mainworld`, `meta`, `options`, `persona`,
`rotation`, `selftest`, `sensors`, `stats`, `ui-contract`, `worker-state`) —
loaded by `scripts/lib/suites.ts`. `scripts/test.ts` pins the set by name, so a
suite that is renamed or removed fails the build instead of quietly losing its
assertions, and `scripts/verify.ts` fails when this list and `scripts/tests/`
drift apart (IP-64).