# Privacy policy

## Short version

ShapeShift does not collect, transmit, sell, or share any data. It has no
network permissions, no analytics, and no remote configuration.

Settings are stored locally; nothing leaves the device unless you turn on
**Sync settings**.

## What the extension stores

Everything is kept inside your browser's own extension storage. Two areas hold
your data and a third mirrors one setting between browsers only if you ask for
it: `chrome.storage.local` for anything that has to survive a restart —
your settings, the salt, the read counters and the per-site pause list — and
`chrome.storage.session` for the state that only describes the current browser
session: the hook diagnostics and the two internal markers the stale-tab guard
and the opaque-frame injector use. `chrome.storage.sync` is used for exactly
one thing — a mirror of `ssConfig` — and only while the **Sync settings** switch
(`syncConfig`) is on. That switch ships off: with it off, nothing is written to
sync and nothing is adopted from it. A local copy always wins over a synced one
when sync is on.

| Key | Area | What it is |
|---|---|---|
| `ss_salt` | local | A random hex salt: install-wide, or `ss_salt:<origin>` per site when per-origin fingerprints are on. It seeds the derived noise; removing the extension removes all salts. |
| `ssConfig` | local | The switches and strengths you chose in Settings, including `syncConfig` (the sync switch, default off). |
| `ss_stats` | local | Counters of how many fingerprint reads were intercepted, and the list of origins they came from. |
| `ss_site_settings` | local | Per-origin pauses and overrides (persona, rotation interval, noise strength). |
| `ss_rotation_info` | local | When the identity was last rotated and how many times. |
| `ss_rotation_history` | local | Retired: nothing writes it any more, and the extension deletes the key on startup, so a log kept by an earlier version is dropped rather than left behind. |
| `ssConfigResetAt` | local | When you last used **Reset all**, so a synced replica cannot undo it. |
| `ss_salt_generation` | local | A counter the salt-change guard compares against. |
| `ss_diagnostics` | session | Hook installer failure counts, the names of the surfaces that installed or failed to install, and the last worker error (session storage, never synced). |
| `ss_tab_gen_<tabId>` | session | The generation each tab was loaded under, so a tab restored from the back/forward cache is reloaded after a rotation. |
| `ss_inject_<documentId>` | session | A short-lived marker that stops one document being injected twice. |

The three generation/injection keys are implementation details of the stale-tab
guard and the opaque-frame injector. They are never surfaced in the UI.
`ss_salt_generation` lives in local storage because it has to survive a browser
restart, which is what makes it a generation counter rather than a session
stamp; only `ss_tab_gen_<tabId>` and `ss_inject_<documentId>` describe the
current session and live in session storage.

## What the extension does not do

- No `fetch`, `XMLHttpRequest`, WebSocket, or beacon calls from any runtime file.
- No use of `host_permissions` beyond the content script injection needed to
  perturb page APIs on the sites you visit. A document served by a CAPTCHA or
  anti-bot vendor is deliberately left untouched, because a challenge that cannot
  complete locks the page (see [When a site stops
  working](README.md#when-a-site-stops-working)).
- No external servers, no telemetry, no crash reporting, no advertising ID.
- No reading of browsing history, bookmarks, cookies, or form data.

## Permissions and why they exist

Every permission the manifest asks for is listed below. Each one exists for a
single, local purpose, and none of them sends anything off your device:

| Permission | Reason |
|---|---|
| `storage` | Save your settings, the salt, the counters, and the per-site pause list. |
| `alarms` | Schedule the automatic fingerprint rotation interval. |
| `notifications` | Announce that an automatic rotation happened. |
| `browsingData` | Clear the site data an identity was tied to when you rotate, so the new identity starts on a clean slate. |
| `scripting` | Inject the MAIN-world script into a page that navigated to an opaque origin, where a declared content script cannot run. |

It also declares `host_permissions: ["<all_urls>"]`. That is the content script
injection a fingerprint shield cannot work without: the extension has to run
before the page's own scripts on every site you visit. It is not used to fetch,
read, or upload page content. No other permission is requested: the origin of
the site you are looking at and the reload after a rotation both come from that
same host access, so nothing beyond it is granted.

## Removing your data

Disabling or removing the extension deletes all of the keys above. You can also
clear them at any time from `chrome://extensions` -> ShapeShift -> Site data, or
by removing the extension and loading it again.
