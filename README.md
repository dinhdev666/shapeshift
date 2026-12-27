# ShapeShift

<p><img src="images/logo.svg" alt="ShapeShift logo" width="88" height="88"></p>

<img src="screenshot.png" alt="ShapeShift" width="380" height="600">

**ShapeShift** gives every website a different, stable device fingerprint. It is a Manifest V3 Chromium extension that applies deterministic, per-origin noise to the APIs fingerprinters read. The [Protected surfaces](#protected-surfaces) table below is the list: a surface a page reaches through a `content/hooks_<surface>.ts` installer is covered there, and the surfaces a page reads directly from a native object are patched in the MAIN world as well.

Built from the ground up with a premium control-room interface: Graphite &amp; Cobalt enterprise glass, a responsive sidebar, and a live surface readout.

- Repository: `git@github.com:dinhdev666/shapeshift.git`
- Author: **Phạm Văn Định**
- License: MIT
- Security policy: [SECURITY.md](SECURITY.md)

## Highlights

- **Deterministic by design** — one persistent salt plus the page origin seeds a Xoshiro128** PRNG, so the same site always sees the same spoofed values until you rotate.
- **Per-origin identities** — each origin gets its own noise profile; a tracker cannot correlate two sites.
- **Offline and silent** — no network calls, no telemetry, nothing leaves the browser unless you turn on **Sync settings** (off by default, and then one setting is mirrored through your own browser profile).
- **Reversible hooks** — every patch is tracked, keeps the descriptor flags of the member it replaces, and the `ss*` globals it installs are non-enumerable, so neither the wrapper nor the tracking shows up in a key count.

## Protected surfaces

| API | Protection method |
|-----|-------------------|
| Canvas | Pixel-level Gaussian noise, including `OffscreenCanvas` |
| WebGL | Parameter jittering, vendor masking, extension shuffling, `readPixels` byte perturbation |
| WebGPU | `GPUAdapter.info` reports the same GPU persona WebGL reports |
| Audio | `AudioBuffer` channel sample noise (reads, writes and copy/reorder operations kept consistent) plus deterministic `AnalyserNode` frequency- and time-domain reads |
| Fonts | Measurement substitution — a masked family is measured through the same substitute in both worlds |
| Screen | Resolution spoofing plus `availLeft` / `availTop` / color depth |
| Navigator | Hardware concurrency, memory, plugins, mime types and the opt-in language persona (`navigator.language` / `languages`, mirrored into worker realms and `Intl`, off by default) |
| User-Agent | One persona-chosen Chrome version and platform family across `navigator.userAgent`, `appVersion`, `navigator.platform`, `userAgentData` brands and the `Chrome/…` token, so the string and the client hints cannot contradict each other, including the high-entropy
hints `getHighEntropyValues()` answers (`architecture`, `bitness`, `wow64`; a `model` the persona cannot answer is dropped) (off by default) |
| Timezone | IANA zone switching that keeps the host's UTC offset **and its country**: a zone is only replaced by one whose DST signature and ISO country both match the host's, and the reported name is the canonical one the engine itself answers, with `Intl.DateTimeFormat.resolvedOptions()` reporting a matching locale, calendar and numbering system. Explicitly requested locales, time zones, calendars and numbering systems are preserved, including requests equal to the host default, so `resolvedOptions()` never contradicts `.format()`. A machine in a single-zone country therefore keeps its own zone name, because an offset-compatible zone from another country contradicts the request's IP |
| WebRTC | Tri-state policy (`block-host-srflx` / `relay-only` / `off`), candidate filtering, device enumeration masking |
| Sensors | Battery, network and `performance.memory` / `measureUserAgentSpecificMemory` shaping |
| Touch | Touch-capability and pointer-type masking (`maxTouchPoints`, `ontouchstart`, `pointer` / `hover` queries) |
| Media | Device enumeration and live-track label/capability ID masking with native-shaped `toJSON`, and one codec record shared by `canPlayType`, `MediaSource` and `MediaRecorder` so their answers cannot contradict each other |
| Geolocation | Coarse coordinate perturbation |
| Keyboard | `navigator.keyboard.getLayoutMap()` reports a layout that matches the UA persona, with native-shaped `maplike` members (`forEach`, `size`, stable identity) |
| Viewport | `visualViewport` accessors re-asserted on the prototype, real values preserved (guarded by `enableVisualViewportProtection`) |
| Display capabilities | `matchMedia` and `CSS.supports` answers for `color-gamut`, `dynamic-range`, `forced-colors`, `inverted-colors`, contrast, reduced transparency and reduced data, derived from the same persona as the screen |
| Speech | `speechSynthesis.getVoices()` filtered and rotated to the persona's platform family |
| Detection | Storage quota normalization with usage capped inside the quota and nested usage/memory breakdowns scaled with their totals, `document.hidden` / `visibilityState` left native (rewriting them breaks visibility-driven apps), and a `Function.prototype.toString` guard whose replacements are shaped like natives (no own `prototype`, not constructible). `navigator.webdriver` and the `chrome.*` globals are deliberately left alone in the MAIN world — both are already correct on a non-automated browser, and rewriting them produced a shape no real Chrome has — while the ISOLATED hook only re-asserts the native `false` |

## Installation

1. **Clone the repository**

   ```bash
   git clone git@github.com:dinhdev666/shapeshift.git
   cd shapeshift
   ```

2. **Load it in Chrome**

   - Open `chrome://extensions/`
   - Enable **Developer mode**
   - Click **Load unpacked** and select `build/` (run `pnpm run compile` first)

3. **Confirm it is running**

   - Visit `https://amiunique.org/fingerprint`
   - Open DevTools and look for `[shapeshift][page] All hooks installed successfully`
   - Toggle the popup switch off and reload — the page must see its real values again

## Using ShapeShift

### Popup

- Per-site protection switch — turning it off pauses this origin (see
  [When a site stops working](#when-a-site-stops-working))
- **Generate new identity** — rotate the salt immediately, after a confirmation
- **Reset identity for this site** — give one origin a new identity. It needs
  per-origin fingerprints (Settings → Identity); with that off the whole profile
  shares one salt, so the popup and the Sites panel both report that this site
  cannot be rotated on its own and point at **Generate new identity** instead of
  doing nothing
- A chip per protected surface, each printing its shipped state (`On`, `Off`, or
  `—` for a state the popup cannot check). A paused origin drops the live dot
  from every chip and the card head carries a **Paused** badge, so the count can
  never read as this origin's coverage while nothing is running here
- The auto-rotation countdown, and a hook-diagnostics row with a reload button
  when an installer failed. Clicking an opt-in rotation notification opens
  Settings
- No counters of its own: sites shaped, signals intercepted, identities rotated
  and the persona are all on the Options page

### Settings — the control room

| Panel | What it controls |
|-------|------------------|
| Overview | Protection score, surface counters, one-click presets |
| Surfaces | Canvas / WebGL / WebGPU masking, keyboard layout, VisualViewport, audio, fonts and the masked font list |
| Network & media | WebRTC policy, media devices, geolocation offset, sensors and gamepads |
| Identity | Per-origin fingerprints, protection profile, persona (OS family), Gaussian noise, navigator fuzzing, screen, timezone, auto-rotation and rotate-on-startup |
| Sites | Per-origin enable/pause list, plus per-origin persona, rotation interval, geolocation and timing-jitter overrides |
| Advanced | KDF strength, touch, user agent, codecs, detection resistance, timing jitter, sync across devices, block service workers, rotation reload scope, salt guard check, clear site data on rotation, notifications, debug logging, hook health, live self-test with a page-world check across nine surfaces, shortcuts, configuration backup |
| About | Version, repository, license |

### When a site stops working

Some pages break under any fingerprint change. Bot checks, CAPTCHA widgets,
payment frames and single-sign-on buttons compare the values JavaScript reports
against what their own server saw in the HTTP request, and this extension cannot
change request headers (see [Limitations](#limitations)).

The two surfaces whose values come straight from a header — the User-Agent and
the language list — ship **off** for that reason; see
[Protected surfaces](#protected-surfaces). Turning either one on is what makes a
bot check see the mismatch, so if a page starts failing after you enable one,
that is the switch to turn back off.

One class of those pages is handled for you. A Cloudflare managed challenge is
served **at the destination URL** — the browser receives the "Just a moment..."
interstitial as a document whose address is the page you asked for — so no match
pattern can single it out, and Cloudflare's [challenge
documentation](https://developers.cloudflare.com/cloudflare-challenges/concepts/how-challenges-work/)
states that extensions which rewrite the User-Agent or the Canvas and WebGL APIs
are not supported, and that a challenge which cannot be completed is answered
with another interstitial. `core/antibot.ts` therefore decides before anything is
installed: the vendor widget hosts (`challenges.cloudflare.com`,
`challenges.cloudflare-cn.com`, `hCaptcha`, `reCAPTCHA`, Arkose, PerimeterX,
DataDome, Kasada, GeeTest, `funcaptcha.com`, ALTCHA), the challenge-platform
path, and the interstitial's own markup and
`/cdn-cgi/challenge-platform/…/orchestrate/` script. On a match the bootstrap
returns before the salt read, before the KDF and before the page-world handshake,
so the challenge sees exactly the browser it would see with the extension
uninstalled — and protection resumes on the real page the challenge unlocks,
because that is a fresh document. The check reads the URL and the DOM only, it
writes no storage, and it never pauses the origin.

Pause protection for that origin:

1. Open the page and click the ShapeShift toolbar icon.
2. Turn the switch off. The tab reloads with the real device values.

The switch pauses **the origin in the address bar only**, and that is deliberate:
a frame served from a different origin is seeded on its own origin and gets its
own identity rather than its parent's. A third-party widget embedded in a page is
therefore a separate entry, and it stays protected after you pause the page
around it.

So when a page still misbehaves, find the origin of the frame that is failing —
DevTools → Elements, the failing `<iframe>`'s `src` — and add it in
**Settings → Sites**, field **Pause on this site**. A bare domain is accepted:
`example.com` is stored as `https://example.com`. The same panel lists every
origin you have paused and lets you resume one.

The pause list is a single `chrome.storage.local` key. It is never sent anywhere,
and it is included in the export from **Configuration backup**.

### Keyboard shortcuts

Chrome reserves `Ctrl+Shift+Y` and `Ctrl+Shift+P` for the extension, so the two
most frequent actions do not need a trip through the popup. Both are rebindable
at `chrome://extensions/shortcuts`.

| Shortcut (Windows/Linux) | macOS | What it does |
|---|---|---|
| `Ctrl+Shift+Y` | `Command+Shift+Y` | Toggle protection for the current site |
| `Ctrl+Shift+P` | `Command+Shift+P` | Generate a new identity |

The toggle works on the site you are looking at, not on a background tab: it
records the same `{ enabled: false }` pause the popup writes, and resumes a pause
whose deadline has already lapsed.

### Presets

- **Light** — minimal noise for fragile applications
- **Balanced** — everyday privacy, nothing breaks
- **Maximum** — maximum divergence, some sites may misbehave

### Configuration backup

The control room can export your full configuration (`ssConfig`) and per-origin
site settings (`ss_site_settings`) to a JSON file, and import them back later.
The persistent salt (`ss_salt`) is deliberately excluded from config export so
an exported profile cannot clone this machine's identity on another browser.

Importing first shows a review of every config value and per-origin site
setting the file would change or remove. A partial backup (one that does not
carry the full config key set) is merged over your current settings; a full
backup replaces them. Site entries are merged field by field, so importing a
persona or rotation interval never drops an existing pause unless the backup
explicitly sets `enabled: true`. If the config write succeeds and the site
write fails, the page reports a partial import instead of claiming nothing
changed. Unsaved edits in the control room are protected by a leave-page guard
and can be dropped with **Discard changes**.

An older profile is read through the same normaliser: the retired per-surface
switches (`enableCanvasNoise`, `enableWebGLMasking`, `enableAudioNoise`) are
folded into their `enableCanvasProtection` / `enableWebGlProtection` /
`enableAudioProtection` masters and removed, so a legacy `false` cannot disable a
surface that the control room has no switch left to turn back on. A legacy value
that disagreed with a stored master is migrated in the master's favour and named
in Diagnostics; an agreeing one is migrated silently.

## How it works

ShapeShift runs in two worlds:

1. **ISOLATED world** — content scripts load configuration from storage, derive the seed and compute spoofed values.
2. **MAIN world** — `content/page_world_injector.ts` applies the patches to the APIs the page actually reads.

Every hook registers on `globalThis.ssHookInstallers`, guards itself with `ssStealth`, and derives its values from the seeded PRNG:

```
seed = KDF(persistent salt, page origin)
value = PRNG(seed, surface, call index)
```

Both script sets run in every frame, and the ISOLATED entry also matches
`about:blank` and `srcdoc` documents. A frame whose own origin is opaque (a sandboxed iframe, a `data:` or
`blob:` document) inherits the scope of an ancestor origin or its referrer, so
`document.write('<iframe src="…">')` cannot be used to read the real device. An
unresolved scope fails closed rather than silently falling back to the real
realm.

Chromium will not inject a `world: "MAIN"` content script into a document with
an opaque origin, so for those frames the ISOLATED bootstrap asks the service
worker to inject the page-world script through `chrome.scripting`, and repeats
its handshake until the injector answers. That is the only reason the extension
requests the `scripting` permission and the `<all_urls>` host access it needs for
it; neither grants network access, and the content scripts already match every
URL, so the install warning is unchanged. The other permissions (`storage`,
`alarms`, `notifications`, `browsingData`) cover settings, statistics, rotation
alarms and the opt-in site-data wipe. Nothing else is requested: the active tab's
origin and the reload after a rotation both come from the `<all_urls>` host
access the content scripts need anyway. A frame that ends up injected twice is
ignored on the second pass, so a child frame can never advertise a value derived
from an already-spoofed base while its parent advertises the single-pass one.

Because the same inputs always produce the same outputs, a site sees a stable device — and a different device on every other origin.

## Storage contract

| Key | Shape | Owner |
|---|---|---|
| `ssConfig` | flat config object, including `syncConfig` (boolean, default `false`) | options page |
| `ss_salt` | hex string (install-wide, or `ss_salt:<origin>` per site) | `core/salts.ts` |
| `ss_stats` | counters such as `totalCanvasReads`, plus `sitesProtectedArray` (the origins that reported reads, capped at the most recent 500) | stats tracker / service worker |
| `ss_site_settings` | `{ "<origin>": { enabled: boolean, reason?: string, pausedUntil?: ISO, persona?: string, rotationHours?: number, lastRotation?: ISO, noiseOverrides?: { geolocation?: { noiseLevel: number }, timingJitter?: number } } }` | `background/service-worker.ts` (sole writer, `SS_UPDATE_SITE_SETTING`); popup + options send a delta |
| `ss_rotation_info` | `{ lastRotation, rotationCount, perOriginRotationCount, lastOriginRotation }` | service worker |
| `ss_rotation_history` | retired: nothing writes it, and the service worker removes the key on startup so an old log is dropped | service worker (removal only) |
| `ss_diagnostics` | `{ failedInstallers, totalInstallers, installedSurfaces, installedSurfaceCount, failedSurfaces, failedSurfaceCount, lastFailureAt, lastFailureOrigin, lastWorkerError, lastWorkerErrorAt, invalidConfigKeys?, invalidConfigAt?, configReadFailed?, corruptPauseUntil?, corruptPauseAt?, corruptSalt?, corruptSaltAt?, corruptSiteSettings?, corruptSiteSettingsAt?, corruptSiteEntry?, corruptSiteEntryAt?, corruptRotationInfo?, corruptRotationAt?, bootstrapFailureReason?, bootstrapFailureAt? }` | `background/service-worker.ts` (sole writer; `core/config.ts` and `core/salts.ts` only send `SS_DIAGNOSTIC`) (session) |
| `ssConfigResetAt` | ISO timestamp of the last deliberate "Reset all", cleared by the next save | options page |
| `ss_salt_generation` | integer generation counter (local) | service worker (bfcache guard) |
| `ss_tab_gen_<tabId>` | integer generation stamp (session) | service worker (bfcache guard) |
| `ss_tab_health` | per-tab protection report (session) | service worker (from isolated hook/bootstrap reports) |
| `ss_inject_<documentId>` | short-lived injection marker (session) | service worker (dedupes one opaque-origin document) |
| `ss_theme` | `system` \| `light` \| `dark` (extension-page localStorage, local-only UI preference) | popup + options (`ui/theme.ts`) |

An origin missing from `ss_site_settings` is protected; pausing is recorded
explicitly as `{ enabled: false }`, and a pause that carries a lapsed
`pausedUntil` counts as resumed. The two generation keys and the injection
marker are internal state and are never surfaced in the UI. `ssConfigResetAt`
exists because a deliberate reset must not be undone by a `chrome.storage.sync`
replica the moment the local copy is absent.

`ss_diagnostics` lives in `chrome.storage.session`, alongside the per-tab
generation stamps and the injection marker (both internal):
`lastWorkerError` / `lastWorkerErrorAt` name the last unexpected throw inside a
worker handler, and `installedSurfaces` / `installedSurfaceCount` are the surface
labels the last page actually installed, so Diagnostics can show a hook that
never ran instead of a green count. `failedSurfaces` (and `failedSurfaceCount`,
its length) is the other half of that report: the distinct surface labels whose
installer threw, so the pane names the surface that did not install instead of
only counting it. Both lists are sanitised strings, and the top frame's report
replaces the stored one while a subframe only fills it when it is still empty -
a child frame cannot overwrite what its parent reported. It is never synced.

`syncConfig` defaults to `false`, and while it is off the extension never
touches `chrome.storage.sync`: nothing is written there and nothing is adopted
from it. Settings stay on this device. Turning the switch off removes this
extension's synced replica, so a fresh device cannot adopt the old opted-in
copy and start mirroring again.

## Project layout

```
manifest.json                 MV3 manifest (permissions, content scripts, CSP)
background/service-worker.ts  Rotation alarms, stats aggregation, message router
core/                         Pure engine, no DOM assumptions
  config-schema.ts              Defaults, group table, presets and the ordered surface list
  config.ts                     Config load/merge/validate from chrome.storage
  hash.ts                       Deterministic seed derivation (KDF)
  prng.ts                       Xoshiro128** PRNG (splitmix32 seeding)
  persona.ts                    One frozen persona record per (salt, origin)
  salts.ts                      Persistent per-install salt management
  timing.ts                     Timing/jitter helpers
  stealth.ts                    Patch tracking + global cleanup
  chrome-versions.ts            Chrome version table shared by UA and WebGL
  antibot.ts                    Anti-bot challenge guard consulted before any install
  shared-tables.ts              Lookup tables more than one surface reads (ssSharedTables)
  global-types.d.ts             Ambient types for the globals core/ publishes
content/                      Content scripts (ISOLATED world) + MAIN-world patches
  hooks_*.ts                    One file per protected surface
  hook_support.ts               The shared helpers every hook runs through: ssHookWrap,
                                ssHookTrack, ssJitter / ssJitterFull / ssJitterExecution,
                                ssDefineInterfaceMethod
popup/                        Toolbar popup — status, per-site toggle, rotation
options/                      Full-page settings UI (the "control room")
ui/                           Extension-page module both write surfaces load:
  site-settings.ts              The ss_site_settings delta protocol: build a delta, apply it to
                                the map a page just read
  copy.ts                       The counters and refusal wording both pages print
  dom.ts                        The toast and the awaited tab reload
  ui-globals.d.ts               Ambient types for the three files above
scripts/                      Node utilities (verify, compile, test, bench, build, icons, migration)
  lib/                          Shared script helpers
  tests/                        Node unit suites, one per area (discovered by scripts/lib/suites.ts)
tests/                        Playwright/axe specs only; the sole directory is e2e/
  e2e/                          Browser specs against the built dist/ (`pnpm run test:e2e`)
images/                       Icon assets (16/32/48/128) + icon.png master + logo.svg
_locales/en/                  Message catalog the manifest's __MSG_*__ tokens resolve against
.github/workflows/            CI: the verify matrix, the browser suite and the commit-message check
```
The three `tsconfig*.json` projects, `eslint.config.ts`, `playwright.config.ts` and the four
repository documents (`README.md`, `AGENTS.md`, `CONTRIBUTING.md`, `SECURITY.md`) sit at the
repository root next to `manifest.json` and `package.json`.

`core/persona.ts` decides *which machine* every surface describes: OS family,
locale, timezone, screen geometry, core count, memory class and touch
capability, derived from `(salt, origin)` and never from today's clock.


## Development

```bash
pnpm run verify     # structural + syntax gate (run before every commit)
pnpm run lint       # same gate in lint mode, then ESLint + Prettier
pnpm test           # the gate plus the core unit tests
pnpm run build      # package the runtime tree into dist/
pnpm run icons      # regenerate images/icon*.png
pnpm run migrate    # one-shot fp* -> ss* namespace migration (idempotent)
```

`pnpm run test:e2e` drives Playwright against the packaged extension, so run
`node --import tsx scripts/build.ts` first — the fixtures load `dist/`, not the repo root.

Enable verbose logging in **Settings → Advanced → Debug logging**. Console output is prefixed:

```
[shapeshift][config] Loaded config: {...}
[shapeshift][page][canvas] Hooks installed
[shapeshift][page][screen] Real: 5120x1440, Spoofed: 1920x1080
[shapeshift][timezone] Intl.DateTimeFormat hooked
```

`scripts/verify.ts` fails the build if a line quoted here stops matching what the
runtime prints (IP-65).

See [CONTRIBUTING.md](CONTRIBUTING.md) for the contributor guide and the commit message standard, and [AGENTS.md](AGENTS.md) for the full agent and architecture guide.

## Testing

**AmIUnique before/after**

1. Visit https://amiunique.org/fingerprint and export the fingerprint
2. Press **Generate new identity** in the popup
3. Export again and compare — canvas and screen must differ. The time zone only changes if another zone in your country shares your UTC offset, so a machine in a single-zone country keeps its own zone name by design (see [Protected surfaces](#protected-surfaces))

**Console verification**

```javascript
console.log('Screen:', screen.width, 'x', screen.height);
console.log('Timezone:', Intl.DateTimeFormat().resolvedOptions().timeZone);

const c = document.createElement('canvas');
c.width = 200; c.height = 50;
const ctx = c.getContext('2d');
ctx.fillText('test', 10, 20);
console.log('Canvas:', c.toDataURL().substring(0, 50));
```

Run the snippet twice — the canvas and screen values must be identical both times, and different on another origin. The timezone only changes when the origin's locale has more than one plausible zone, so a single-zone country keeps its real zone on purpose.

## Privacy and security

- No data collection — fingerprints never leave local storage
- No network requests — the extension is entirely offline
- Deterministic — stable per site until you rotate
- Per-origin isolation — different device per website

## Limitations

- Cannot modify HTTP request headers (`User-Agent`, `Sec-CH-UA*`,
  `Accept-Language`). Every surface below is patched in JavaScript only, so a
  server-side check still sees the real platform and the real browser version.
  The User-Agent and language surfaces ship **off** for exactly that reason:
  their headers cannot follow the JavaScript. Turn either one on and a page that
  compares what JavaScript reports against the headers it received — which is
  what a bot check or a CAPTCHA does — sees the two disagree. Pausing the origin
  is the way through; see
  [When a site stops working](#when-a-site-stops-working).
- A pause applies to one origin. A frame served from another origin is not
  covered by pausing the page that embeds it.
- Incognito windows are not covered: the manifest sets `"incognito":
  "not_allowed"`, so Chrome does not run the extension there at all and a
  private window keeps the real device.
- Chrome 121 or newer is required (`minimum_chrome_version` in the manifest);
  older Chromium builds cannot load the extension.
- WebGL shader fingerprinting is mitigated by readPixels byte perturbation but not fully defeated
- Timezone spoofing affects JavaScript only, not the system clock

## License

MIT — see [LICENSE](LICENSE).

Copyright (c) **Phạm Văn Định**.

## Settings sync

Settings are stored locally and nothing leaves the device unless you turn on
**Sync settings**. The switch is `syncConfig` in the config object, and it ships
**off**: while it is off, nothing is written to `chrome.storage.sync` and nothing
is adopted from it.

With it on, ShapeShift mirrors `ssConfig` into `chrome.storage.sync` so another
browser signed into the same profile can pick the settings up. The rule stays
**local settings win**: a synced config is adopted automatically only when this
machine has never saved its own. Once it has, the sync store is never read again
on its own. Turning the switch off stops the mirror and leaves the local copy
untouched; it also removes this extension's synced replica so another device
cannot adopt an old opted-in copy. Before adopting, the page re-checks that no
local config was saved in the meantime.

To override that deliberately, open **Advanced** and press
**Pull settings from sync**. The pulled config goes through the same
normalize + validate path as every other write, so a config from an older
build cannot reach the hooks raw. The salt never travels through sync.
