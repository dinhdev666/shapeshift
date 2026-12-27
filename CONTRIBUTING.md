# Contributing to ShapeShift

Thanks for taking the time to contribute. This document explains how to set up the project, what the code standards are, and — most importantly — **how to write commit messages** in this repository.

ShapeShift is a Chromium Manifest V3 extension that gives every website a different, stable device fingerprint. It is deliberately small, offline, and deterministic. Contributions that respect those three properties are welcome.

---

## Table of contents

1. [Before you start](#1-before-you-start)
2. [Setting up](#2-setting-up)
3. [Project layout](#3-project-layout)
4. [Coding standards](#4-coding-standards)
5. [Commit message standard](#5-commit-message-standard)
6. [Branch naming](#6-branch-naming)
7. [Pull request process](#7-pull-request-process)
8. [Reporting bugs](#8-reporting-bugs)
9. [License](#9-license)

---

## 1. Before you start

Read [`AGENTS.md`](AGENTS.md) first. It is the authoritative description of the architecture, the non-negotiable rules, and the storage contract. If a change conflicts with `AGENTS.md`, the change is wrong — or `AGENTS.md` must be updated in the same commit.

The rules below are absolute; [`AGENTS.md`](AGENTS.md) section 3 lists the architecture-level ones:

- **No network calls.** No `fetch`, no `XMLHttpRequest`, no analytics. The extension is fully offline.
- **Determinism.** The same `(salt, origin, config)` must always produce the same spoofed values. Never introduce `Math.random()` or `Date.now()` into a seed-derivation path.
- **Original work only.** Do not copy code, data or documentation from a third-party project into this repository. Reference material may be read, but nothing derived from it may be committed; `.gitignore` keeps a local `refers/` checkout out of a commit as a backstop, not as permission.

---

## 2. Setting up

```bash
# 1. Clone
git clone git@github.com:dinhdev666/shapeshift.git
cd shapeshift

# 2. Install the tooling
pnpm install --frozen-lockfile

# 3. Verify the working tree is healthy
pnpm run verify

# 4. Load it in Chrome
#    chrome://extensions -> Developer mode -> Load unpacked -> select build/
```

There are no runtime dependencies. Chrome loads `build/` (or `dist/` for the
packaged tree), which `pnpm run compile` produces; the dev dependencies
(`pnpm install`) exist only for the tooling — ESLint with `typescript-eslint`,
Prettier, `tsc`, `tsx` and Playwright. Step 2 is not optional on a clean clone:
every script runs through `tsx` (`node --import tsx scripts/<name>.ts`), so
`pnpm run verify` fails before it reaches the first check until `tsx` is
installed. The
scripts in `scripts/` are TypeScript and are TypeScript-only at the type level:
they still use nothing but Node's standard library, and `tsx` is the loader that
lets Node run them.

### Commands

| Command | What it does |
|---|---|
| `pnpm run verify` | Structural + syntax gate. **Run before every commit.** |
| `pnpm run lint` | Same gate in lint mode, then ESLint + Prettier. |
| `pnpm test` | Runs the structural gate **and** the core unit tests. |
| `pnpm run build` | Runs the gate, then packages the runtime tree into `dist/`. |
| `pnpm run test:e2e` | Playwright browser tests. Run `node --import tsx scripts/build.ts` first. |
| `pnpm run icons` | Regenerate `images/icon*.png`. |
| `pnpm run migrate` | One-shot `fp*` -> `ss*` migration. Idempotent. |

`pnpm run verify` is the gate every change must pass, and a pull request that
does not pass it will not be merged. It is not the only automated check: CI also
runs `node --import tsx scripts/test.ts`, ESLint, Prettier, `tsc --noEmit`, the hot-path
benchmark and the Playwright/axe suite.

### Browser tests

`pnpm run test:e2e` loads the **packaged** extension: `tests/e2e/fixtures.ts`
points Chromium at `dist/`, so the suite fails with a 60-second launch timeout
on a clean clone until `node --import tsx scripts/build.ts` has run. Build first, then test.

---

## 3. Project layout

```
manifest.json                 MV3 manifest
background/service-worker.ts  Rotation alarms, stats aggregation, message router
core/                         Pure engine, no DOM assumptions
content/                      Content scripts (ISOLATED world) + MAIN-world patches
popup/                        Toolbar popup
options/                      Full-page settings UI
ui/                           Helpers both pages load (site-settings delta, copy, toast, reload)
scripts/                      Node utilities (verify, compile, build, icons, migration)
  lib/                          Shared script helpers
  tests/                        One unit-test suite per area (`pnpm test`)
tests/                        Playwright/axe specs only; its sole directory is e2e/
  e2e/                          Browser specs against dist/ (`pnpm run test:e2e`)
images/                       Icon assets
_locales/en/                  Message catalog the manifest resolves __MSG_*__ against
```

---

## 4. Coding standards

### JavaScript

- TypeScript (ES2022 target), type-stripped into `build/` by `pnpm run compile`; no bundler and no runtime dependency. `scripts/` may use ES modules.
- No `innerHTML` in `popup/` or `options/`. Build DOM with `document.createElement` and `textContent`. `pnpm run verify` enforces this.
- Register hooks through `globalThis.ssHookInstallers`; guard with `ssStealth.isPatched()` / `markPatched()`.
- Copy the descriptor flags off the member a patch replaces (`nativeEnumerable(obj, prop)` in `content/page_world_injector.ts`); a hard-coded `enumerable: false` on a shadowed native deletes its name from `Object.keys` and is a one-line tell. Reserve `enumerable: false` for a member that genuinely did not exist before.
- Namespace everything with `ss`: storage keys (`ssConfig`, `ss_salt`, ...), globals (`ssPRNG`, `ssEnv`, ...), message types (`UPDATE_STATS`, `SS_INIT_PAGE_HOOKS`, ... — the MAIN-world statistics bridge is the singular `SS_STAT`). The legacy `fp` prefix is retired.
- A deliberately swallowed error is written `catch (_)`; any other catch binding has to be read. `eslint.config.ts` enforces this on both the runtime tree and the tooling, and `scripts/tests/meta.ts` pins the rule itself (IP-67).

### UI

The UI is opinionated: Graphite & Cobalt enterprise glass, a solid cobalt accent (no neon gradients), Inter for text, JetBrains Mono for numerics.

- Reuse the CSS variables in `options/options.css` and `popup/popup.css`. Do not hard-code new hex colors unless you also add a variable.
- Interactive elements need `:hover`, `:active`, and `:focus-visible` states.
- Respect `@media (prefers-reduced-motion: reduce)`.
- All user-facing copy is English, sentence case, no trailing period on labels.

### Adding a protected surface

1. Create `content/hooks_<surface>.ts` following the existing file shape.
2. Add it to the ISOLATED `content_scripts[0].js` array in `manifest.json`, **before** `bootstrap.js`.
3. If the page must observe the patch, add a MAIN-world counterpart: `content/page_world_injector.ts` for page APIs, `content/worker_shim.ts` for worker realms. The manifest declares no `web_accessible_resources` at all (IP-20, `SECURITY.md`, Known limitations), so nothing is injected by URL.
4. Add the default to `core/config-schema.ts`, a `GROUPS` entry (which renders the toggle) in `options/options.ts`, and a chip in `popup/popup.ts` if it deserves one.
5. Document it in `README.md` (feature list + Protected surfaces table).

---

## 5. Commit message standard

This repository uses **[Conventional Commits v1.0.0](https://www.conventionalcommits.org/en/v1.0.0/)**. Every commit on `main` must follow the format below. Commit messages are read by humans and by tooling; treat them as part of the product.

### 5.1 Format

```
<type>(<scope>): <subject>

<body>

<footer>
```

- **`type`** — required, lowercase, from the list below.
- **`scope`** — optional, lowercase, names the area you touched.
- **`subject`** — required, imperative mood, no trailing period, max 72 characters, first letter lowercase.
- **`body`** — optional, wrapped at 72 characters, separated from the subject by one blank line. Explain **what** and **why**, not how.
- **`footer`** — optional. Breaking changes and issue references live here.

### 5.2 Types

| Type | Use for |
|---|---|
| `feat` | A new user-facing capability or a new protected surface. |
| `fix` | A bug fix that changes observable behavior. |
| `perf` | A change that improves speed or memory without changing behavior. |
| `refactor` | A change that neither fixes a bug nor adds a feature. |
| `docs` | Documentation only — `README.md`, `AGENTS.md`, `CONTRIBUTING.md`, `SECURITY.md`, code comments. |
| `test` | Adding or correcting tests, including the self-test harness in `content/`. |
| `build` | Build system, packaging, `scripts/build.ts`, `package.json` scripts. |
| `ci` | Continuous integration configuration. |
| `chore` | Maintenance that does not fit any of the above — dependency bumps, `.gitignore` edits. |
| `style` | Formatting only, no change in meaning. |
| `revert` | Reverts a previous commit. The body must reference the reverted SHA. |

### 5.3 Scopes

Use a scope when the change is confined to one area. Omit it when the change is repo-wide.

| Scope | Area |
|---|---|
| `canvas`, `webgl`, `audio`, `webrtc`, `fonts`, `screen`, `navigator`, `useragent`, `timezone`, `sensors`, `touch`, `media`, `geolocation`, `detection` | A single protected surface (`content/hooks_*.ts`). |
| `core` | `core/` — PRNG, hashing, salts, stealth, timing, persona, config, antibot, shared-tables, chrome-versions. |
| `content` | Content-script infrastructure that is not a single surface. |
| `background` | The service worker. |
| `popup` | The toolbar popup. |
| `options` | The settings page. |
| `storage` | The storage contract itself. |
| `manifest` | `manifest.json`. |
| `scripts` | `scripts/`. |
| `deps` | `package.json` dependencies. |
| `release` | Version bumps and release preparation. |

### 5.4 Subject line rules

- **Imperative mood.** Write `add geolocation hook`, not `added` or `adds`.
- **No trailing period.**
- **Lowercase after the colon.**
- **Max 72 characters** for the whole first line, including the type and scope.
- **Be specific.** `fix: bug` is not acceptable. `fix(webgl): stop NaN leaking from getParameter` is.

Good:

```
feat(timezone): add IANA zone aliasing per origin
fix(canvas): keep toDataURL stable across reloads
perf(core): skip PRNG warm-up when the seed is unchanged
docs: document the storage contract in CONTRIBUTING.md
```

Bad:

```
Update stuff                     <- no type
feat: Added a new thing.         <- past tense, trailing period
fix:bug                          <- missing space
docs(README) Fix typo            <- capitalised subject, no colon
```

### 5.5 Body

The body is required when the subject alone does not explain the change. Wrap at 72 characters. Cover:

- **What** changed.
- **Why** it was needed — the bug, the limitation, the user report.
- **Anything a reviewer must know** — a tradeoff, a rejected alternative, a follow-up.

```
fix(webrtc): stop leaking the local IP through mDNS candidates

The SDP filter only rewrote host candidates, so mDNS hostnames still
resolved to the real address on networks without a resolver. The filter
now drops mDNS candidates entirely and rewrites the rest.

Verified against the WebRTC leak test in the manual checklist.
```

### 5.6 Breaking changes

A breaking change must be called out twice: once with `!` after the type or scope, and once in a `BREAKING CHANGE:` footer.

```
feat(storage)!: rename ssConfig keys to the new surface names

All per-surface keys are now `<surface>Enabled` instead of `enable<Surface>`.
Existing installs are migrated on first run.

BREAKING CHANGE: configs written by v2.0.0 are read-only until the
migration in core/config.ts runs. Downgrading requires clearing
chrome.storage.local.
```

The footer may also be written as `BREAKING-CHANGE:`.

### 5.7 Footers

- Close issues with `Closes #12` or `Fixes #12` on their own line.
- Reference related work with `Refs #34`.
- Attribute co-authors with `Co-authored-by: Name <email>`.
- Multiple footers may be separated by blank lines; consecutive footer lines
  are read the same way.

```
fix(screen): use the real device pixel ratio when spoofing bounds

Fixes #18
Co-authored-by: Nguyen Van A <a@example.com>
```

### 5.8 Commit hygiene

- **One logical change per commit.** If you need the word "and" in the subject, split the commit.
- **Never commit** `node_modules/`, `dist/`, `build/`, `*.zip`, or any `.env` file. `.gitignore` already covers these.
- **Run `pnpm run verify` before committing.** It must print `PASS`.
- **Keep the tree clean.** `git status` must show only files you intend to commit.
- **Do not rewrite history on `main`.** Rebase your feature branch instead.
  The one sanctioned exception is a message-only correction of commits that
  already violate this section: it must leave every tree, author, committer
  and date untouched, keep the old history reachable as a local backup ref,
  and pass `pnpm run lint:commits` afterwards. Adding, splitting or reordering
  commits is never part of it.

### 5.9 Examples for this repository

```
feat(sensors): add deviceorientation noise for per-origin bearings
fix(options): persist the preset selection across reloads
docs: clarify the MAIN-world patching rule
refactor(core): extract seed derivation into core/hash.ts
test(canvas): assert the same origin yields identical pixels
chore(deps): bump prettier to 3.4.0
build: emit manifest.json into dist during packaging
```

### 5.10 The automated check

The standard above is enforced, not merely documented. `scripts/commit-msg.ts`
is the single implementation of the rules: the type and scope lists are the
tables in sections 5.2 and 5.3, the subject limit is 72 characters (counted as
characters, not bytes, so an emoji is one), and a `BREAKING CHANGE:` footer and
the `!` marker are checked against each other. `scripts/tests/commits.ts` keeps
the script and this document from drifting apart — it compares both tables in
both directions and runs every example in sections 5.4 and 5.9 through the
validator, so a sentence here that the script would reject fails `pnpm test`.

```bash
pnpm run lint:commits                            # every commit reachable from HEAD
node --import tsx scripts/commit-msg.ts --all --verbose      # the same, showing warnings too
node --import tsx scripts/commit-msg.ts --range origin/main..HEAD
node --import tsx scripts/commit-msg.ts --message 'fix(core): keep the seed stable'
```

One scope per commit, from the section 5.3 table: a list such as
`feat(worker,ui)` is refused, because it is the shape that puts areas outside
that table into the history.

`.github/workflows/commit-lint.yml` runs the same check in CI over every commit
a push or a pull request adds. On a pull request it also validates the pull
request title, because a squash merge uses that title as the commit subject.
What fails is what the sections above forbid:
an unknown or missing type, a scope outside the section 5.3 table or a list of
them, an uppercase or over-long subject, a trailing period (in any script's
punctuation), a body that starts on the second line, and a
`!`/`BREAKING CHANGE:` mismatch. Two things are reported as warnings and never
fail a build, because they need judgement a script cannot supply: a subject that
reads as past tense rather than imperative, and body lines past 72 columns
(`--verbose` prints them).

For a pull request the CI job reads the validator from the **base** commit, not
from the branch, so a contribution cannot weaken the rule that judges it; the
branch's own copy is used only while the base branch does not have one yet. A
push is judged by the copy it carries, so a change to the rule and the first
message that needs it can land in the same push.

**Merge commits are not exempt.** GitHub writes `Merge pull request #7 from
dinhdev666/fix/audit-round-4` when you use the merge button, and that message
fails the check like any other. Use **Squash and merge** with a conventional
pull request title — the title becomes the commit subject — or write
`chore: merge pull request #7 from <branch>` by hand.

`git revert` writes `Revert "..."`, which fails like a merge message. Rewrite the
header to `revert: <what you undid>` and keep the body git generated, which names
the reverted SHA.

---

## 6. Branch naming

Use a prefix that matches the commit type, then a short kebab-case description:

```
feat/timezone-aliasing
fix/canvas-reload-stability
docs/contributing-guide
chore/drop-legacy-namespace
```

---

## 7. Pull request process

1. Branch off `main` with a name from [section 6](#6-branch-naming).
2. Make your change. Keep commits atomic and conventional.
3. Run `pnpm run verify`. It must print `PASS - n/n checks passed`.
4. Complete the manual checklist in [`AGENTS.md`](AGENTS.md) section 8 for any change that touches a hook.
5. Open the pull request against `main`. In the description, state what changed, why, and how you verified it.
6. A maintainer reviews. Address feedback with new commits — do not force-push during review.

A pull request is ready to merge when:

- `pnpm run verify` passes.
- The manual checklist passes for hook changes.
- Documentation is updated in the same pull request.
- The commit history follows the standard in [section 5](#5-commit-message-standard).

---

## 8. Reporting bugs

Open an issue at <https://github.com/dinhdev666/shapeshift/issues> and include:

- Chrome version and operating system.
- ShapeShift version, from the About panel in Settings.
- The site where the problem occurs, if it is site-specific.
- Console output with **Settings -> Advanced -> Debug logging** enabled. Lines are prefixed `[shapeshift]`.
- Whether the problem disappears when you pause protection for that site.

For a fingerprint mismatch, include the before/after output from the AmIUnique procedure in `README.md`.

---

## 9. License

By contributing, you agree that your contributions are licensed under the MIT License that covers this project. See [`LICENSE`](LICENSE).
