# Security policy

## Reporting a vulnerability

Open a private security advisory on the GitHub repository
(`https://github.com/dinhdev666/shapeshift/security/advisories/new`) rather than a
public issue. Include the extension version, the browser build, and a minimal
reproduction. You should receive an acknowledgement within seven days.

Please do not open a public issue for anything that lets a page:

- read the per-origin salt or the derived seed,
- force the extension to adopt an attacker-chosen seed or config,
- distinguish a ShapeShift-protected browser from an unprotected one, or
- make the extension perform a network request.

## Threat model

ShapeShift defends against **passive fingerprinting**: a site reading Canvas,
WebGL, Audio, WebRTC, Navigator, Screen, Fonts, Timezone, Sensor, Touch, Media,
Geolocation, User-Agent, WebGPU, Keyboard, Viewport, Display capabilities, Speech
and Detection APIs in order to build a stable device identifier.

It does **not** defend against:

- a site that already knows your real fingerprint from another context,
- server-side correlation of IP address, TLS fingerprint, and request timing,
- extension enumeration by other extensions,
- a compromised browser profile or a malicious extension with broader
  permissions.

The perturbation is intentionally **stable per origin**: the same
`(salt, origin, config)` always produces the same spoofed values. A site cannot
detect the shim by reading twice, and an identity survives reloads until the
salt is rotated.

That stability is a property of the *inputs alone*, not of the document the
derivation runs in. The per-origin salt and the seed are both derived by the
same pure, synchronous fold in every realm: `crypto.subtle` is not consulted on
either path, because `SubtleCrypto` is `[SecureContext]` and would otherwise let
a document's security status pick the algorithm. An opaque-origin frame (a
`data:` or sandboxed document inheriting its ancestor's scope) is not a secure
context and has no `crypto.subtle`; before this rule it derived a *different*
salt and a different seed from its own parent, so one origin painted two
machines inside one page. A transient `deriveBits` rejection could flip a single
load the same way. Now a realm that has `crypto.subtle` and one that does not
answer identically for the same `(install salt, origin)`, and the only entropy
in the whole chain is `crypto.getRandomValues` at salt-creation time.

Frame handling is part of that guarantee rather than an afterthought. Chromium
does not inject a `world: "MAIN"` content script into a document with an opaque
origin, so `about:blank` and `srcdoc` frames - the cheapest way for a page to
get a fresh realm - used to read the real device. Those frames now ask the
service worker for injection through `chrome.scripting`, and the injector keeps
its one-shot latch on the realm itself, so a second delivery of the same file is
a no-op rather than a second application of the fuzz. A child frame therefore
reports the same values as its parent, which is what stops a page from using
`frames[0].navigator` as an oracle.

## Data handling

ShapeShift is fully offline. It makes no network requests, contains no
analytics, and has no remote code. Everything it stores stays in this browser
profile, in one of two `chrome.storage` areas — `local` for anything that is part
of your persistent identity, `session` for the record of the current browser
session:

| Key | Area | Contents |
|---|---|---|
| `ss_salt` | local | Random hex salt — install-wide, or `ss_salt:<origin>` per site when per-origin fingerprints are on — and the root of every derived seed |
| `ssConfig` | local | Your settings |
| `ss_stats` | local | Local counters of intercepted reads |
| `ss_site_settings` | local | Per-origin pauses and overrides (`enabled`, `reason`, `pausedUntil`, `persona`, `rotationHours`, `noiseOverrides`) |
| `ss_rotation_info` | local | Last rotation timestamp and count |
| `ss_rotation_history` | local | Retired: no rotation log is kept, and the key an earlier version wrote is deleted on startup |
| `ss_salt_generation` | local | Integer generation counter for the bfcache staleness guard |
| `ssConfigResetAt` | local | Timestamp of your last deliberate **Reset all** |
| `ss_diagnostics` | session | Hook installer failure counts and the last bootstrap failure |
| `ss_tab_gen_<tabId>` | session | The generation each tab was loaded under (staleness guard) |
| `ss_inject_<documentId>` | session | Short-lived marker that stops one opaque-origin document being injected twice |

Only `ss_diagnostics`, the per-tab generation stamps and the injection marker use
`chrome.storage.session`, because all three describe the current browser session
rather than an identity that has to survive a restart. That area stays at its
default access level: `chrome.storage.session` is readable and writable from
the extension's own contexts (the service worker and the extension pages) and
from **no** content script, so a page's script cannot forge a generation stamp,
a salt-generation counter or a diagnostics record. The one content-script
writer that once justified widening it (`core/config.js` posting the page half
of the diagnostics record) sends `SS_DIAGNOSTIC` to the worker instead. `ss_salt_generation` and
`ss_tab_gen_<tabId>` are internal details of the salt-change guard: together they
ensure a tab restored from the back/forward cache is reloaded after a rotation.
The salt never travels through `chrome.storage.sync`. Only `ssConfig` is ever
mirrored there, and only while the **Sync settings** switch (`syncConfig`) is
on — it ships `false`, so by default nothing is written to sync and nothing is
adopted from it. When sync is on, a local config always wins over a synced one.

Removing the extension removes all of it.

## Known limitations

- **The MAIN-world handshake cannot authenticate its sender.** The injector
  installs its hooks from a `window.postMessage` payload
  (`type: 'SS_INIT_PAGE_HOOKS'`, `protocol: 1`, `config`, `seed`), and a script
  running in the page shares that channel. Any page script can post its own
  `SS_INIT_PAGE_HOOKS` message carrying a config payload it chose, and the
  injector has no way to tell it apart from the genuine one. This is inherent to
  a page-realm injector under MV3: both worlds share one `window`, so any value
  that crosses the boundary — a nonce, a token, a signature key — is readable by
  the page and therefore forgeable. The extension cannot fix that with a
  handshake, only design around it.
  - What the injector *does* enforce (`page_world_injector.js`, message
    listener) is documented below and includes a **strict completeness check**:
    a payload is only accepted when every top-level boolean key of the real
    config is present with a `boolean` type. That bounds the damage — a refused
    payload installs nothing and leaves both latches clear, so the genuine
    handshake still lands — but it does not, and cannot, prove who sent an
    accepted payload.
  - This never weakens the protection of *other* origins. The installed values
    are derived from `(install salt, origin)`, so a page that forces its own
    config payload only mismanages its own realm's presentation: it cannot read
    another origin's seed, cannot change the derivation, cannot add config keys,
    and cannot make a second origin observe the first one's values. A
    self-inflicted bad payload is also strictly worse for the page than a good
    one — it can only make the reported device *less* coherent, which is exactly
    the signal a fingerprinter treats as suspicious.
- The MAIN-world injector receives the per-origin seed through
  `window.postMessage(..., location.origin)`. A script running in the page can
  observe that message, so the seed is not treated as a secret: it is only an
  input to values the page can already read back through the hooked APIs.
  Rotating the identity (`Generate new identity`, or auto rotation) invalidates
  any seed a page captured earlier.
- A page script cannot force the injector to adopt an attacker-chosen **seed**
  or to re-initialise the hooks. Earlier revisions of this document described a
  per-load nonce (`SS_PAGE_WORLD_READY` / `SS_PAGE_WORLD_HELLO`); no such
  handshake exists in the code, and it cannot work as written: the only channel
  between the two worlds is `window.postMessage`, which page script can both
  read and post to, so a value echoed over it is not a secret. What the injector
  actually enforces (`page_world_injector.js`, message listener) is:

  1. `event.source === window` and `event.origin` is in the accepted set
     (`location.origin`, plus `location.ancestorOrigins` for an opaque-origin
     frame);
  2. `type === 'SS_INIT_PAGE_HOOKS'` **and** `protocol === 1`;
  3. `sanitizeConfig()` — a whitelist that drops unknown keys and clamps every
     known numeric field — plus a finite-number check on `seed`;
  4. the strict completeness check: every top-level boolean of the real config
     must be present and `boolean`, so `{}` or a truncated object is refused
     instead of winning the race;
  5. a latch (`ssInitialized`) flipped **after** those checks pass, so a
     malformed first message cannot lock out the genuine one and a second
     message cannot re-install anything.

  Residual, accepted limitation: hooks are installed from the first *valid*
  message, so a page script that runs before the ISOLATED bootstrap (which is
  the normal `document_start` ordering, but not something MV3 guarantees against
  an already-running inline script in every case) can make the injector install
  with attacker-chosen values of *known, clamped* fields. It cannot change the
  seed derivation, cannot add config keys, and cannot hook anything twice. This
  is limitation-shaped, not vulnerability-shaped — but it is a limitation, and
  it is why the latch is documented as a value whitelist rather than a
  cryptographic gate.
- `web_accessible_resources` is empty. It used to expose a page-world self-test
  helper to `https://*/*`, which let any site that guessed the URL probe for the
  extension. That helper has been deleted outright: the MAIN-world injector owns
  the WebGL surface now, so the self-test samples it from the ISOLATED world
  (`content/test_fingerprint.js`) and nothing needs to be web-accessible.
