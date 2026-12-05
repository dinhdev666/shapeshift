// ShapeShift - structural + syntax verification for the MV3 extension.
// Usage: node scripts/verify.ts [--lint]
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, extname, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import { stripJsComments, stripLineComments } from './lib/source-scan.ts';
import { RUNTIME_DIRS } from './lib/emit.ts';
import { buildInputs, staleBuildFiles } from './lib/staleness.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LINT = process.argv.includes('--lint');
// The packaging build runs this gate *before* it copies the runtime tree into
// dist/, so the freshness comparison would always fail on a stale dist/ and
// make the build impossible to run. build.ts passes --no-dist for that first
// pass and then runs the full gate against the freshly written dist/.
const SKIP_DIST = process.argv.includes('--no-dist');
let failures = 0;
let checks = 0;
let skips = 0;

const ok = (label) => { checks++; console.log('  ok   ' + label); };
const fail = (label, detail?) => { failures++; checks++; console.log('  FAIL ' + label + (detail ? ' - ' + detail : '')); };
// A check that cannot run here is reported as skipped, not as passed: "nothing
// compared anything" and "the comparison found nothing" are different results
// and the banner must not merge them. `--no-dist` and a missing dist/ are the
// only skips, and a missing dist/ under CI is a failure instead (GATE-20).
const skip = (label, detail) => { skips++; checks++; console.log('  skip ' + label + (detail ? ' - ' + detail : '')); };
const section = (name) => { console.log(''); console.log(name); };
// GitHub Actions sets CI=true for every runner. The dist/ freshness check needs
// the real answer there, because CI is what builds and ships the package.
const IN_CI = String(process.env.CI || '').toLowerCase() === 'true' || process.env.GITHUB_ACTIONS === 'true';
const text = (file) => readFileSync(file, 'utf8');
// The sources are TypeScript; the runtime is the compiled tree under build/.
// Every check that reads "what the browser actually runs" reads it from there,
// so a check can never pass against a file Chrome does not get. Repo-relative
// paths stay repo-relative in labels and failure messages.
const BUILD = join(ROOT, 'build');
const rt = (rel) => join(BUILD, rel);
// The repo-relative form of an absolute path under build/, for labels.
const rtRel = (file) => (file.indexOf(BUILD + sep) === 0 ? file.slice(BUILD.length + 1) : file.slice(ROOT.length + 1));
// A source `.ts` path and the runtime `.js` path it compiles to.
const toJs = (rel) => rel.replace(/\.ts$/, '.js');
// Comments out of a source file, for the checks that read declarations rather
// than prose. `stripLineComments` (scripts/lib/source-scan.ts) is the same job
// for the sections that only need line comments gone; this one also drops block
// comments and is usable from the top of the file.
// It is a function declaration, not an arrow, so scripts/tests/meta.ts can lift
// it out of this file together with the helpers that call it and exercise the
// real implementation instead of a copy (GAP-19).
function dropComments (src) {
  return String(src)
    .replace(/\r\n?/g, String.fromCharCode(10))
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(String.fromCharCode(10))
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join(String.fromCharCode(10));
}
// GAP-19: an API name that appears only in a comment is not a use of that API.
// The floor table below used to be matched against a raw `text()` read, so
// `KeyboardLayoutMap` (a comment in page_world_injector.js) and `formatRange`
// (a comment in hooks_timezone.js) kept their rows "covered" after the code that
// called them was deleted. Match against the comment-stripped source instead, so
// deleting the only executable reference turns the row off.
function apiUsedIn (token, sources) {
  return (sources || []).some((src) => dropComments(String(src)).indexOf(token) !== -1);
}

// GAP-18: a positive control that asserts two literals differ is not a control.
// Each of the filters below is a top-level function so the seeded case runs the
// REAL comparison the gate runs: stub the filter and its own control goes red.

// The MAIN-world whitelist diff: which config reads does sanitizeConfig() not
// cover? `reads` is { top: [...], groups: [...] }; `whitelist` is the parsed
// CONFIG_BOOLEAN_KEYS / CONFIG_BOUNDS / PERSONA_MODES / group sub-key tables.
function unlistedConfigReads (reads, whitelist) {
  const topReads = (reads && reads.top) || [];
  const groupReads = (reads && reads.groups) || [];
  const w = whitelist || {};
  const booleanKeys = new Set(w.booleanKeys || []);
  const boundsKeys = w.boundsKeys || [];
  const personaKeys = new Set(w.personaKeys || []);
  // IMP-81: the opt-in top-level booleans (CONFIG_OPT_IN_BOOLEAN_KEYS). They are
  // copied by sanitizeConfig only when the payload says `true` and they stay out
  // of CONFIG_BOOLEAN_KEYS on purpose, so they need their own coverage here or
  // the diff would report a read the injector really does handle.
  const optInKeys = new Set(w.optInKeys || []);
  const groupSubKeys = w.groupSubKeys || {};
  // `persona` is whitelisted by VALUE (PERSONA_MODES) rather than by name, so it
  // counts as covered as long as that list parsed.
  const unlistedTop = topReads.filter((key) => {
    if (key === 'persona') return personaKeys.size === 0;
    if (optInKeys.has(key)) return false;
    return !booleanKeys.has(key) && boundsKeys.indexOf(key) === -1;
  });
  const unlistedGroups = groupReads.filter((pair) => {
    const parts = String(pair).split('.');
    return (groupSubKeys[parts[0]] || []).indexOf(parts[1]) === -1;
  });
  return { top: unlistedTop, groups: unlistedGroups };
}

// P-6: the schema booleans MAIN deliberately does NOT copy into the page realm,
// each with the reason it needs none of them. A key lands here only when no hook
// reads it: sanitizeConfig drops it, the completeness loop never requires it, and
// the page behaves identically whether the toggle is on or off.
const NON_PAGE_BOOLEAN_KEYS = {
  // The chrome.storage.sync mirror. A page has no sync engine, and the worker
  // owns every read of .sync.
  syncConfig: true,
  // Rotation behaviour. The service worker acts on these while the page is
  // simply reloaded; no hook reads any of them.
  notifyOnRotation: true,
  reloadTabsOnRotation: true,
  clearSiteDataOnRotation: true
};

// P-6: the schema-to-whitelist direction. `schemaKeys` is every top-level
// boolean core/config-schema.js declares; `mainKeys` is the injector's
// CONFIG_BOOLEAN_KEYS plus its CONFIG_OPT_IN_BOOLEAN_KEYS (IMP-81 - both are
// copied by sanitizeConfig, one required and one opt-in); `nonPageKeys` is the
// documented set it deliberately does not copy. A key in none of the three is a
// toggle the page silently ignores - dropped by sanitizeConfig, then the
// completeness loop refuses the payload and installs nothing at all.
function unhandledSchemaBooleans (schemaKeys, mainKeys, nonPageKeys) {
  const main = new Set(mainKeys || []);
  const nonPage = new Set(nonPageKeys || []);
  return (schemaKeys || []).filter((key) => !main.has(key) && !nonPage.has(key));
}

// P-5: the extension's page-reachable surface, as the manifest states it. The
// router authorises every message (IMP-08: `sender.id`, plus the origin match
// for origin-scoped ops and extension-page-only for the global ones), so what
// keeps a web page out of it is that check plus two manifest lines:
// `web_accessible_resources` absent (nothing of ours can be fetched by URL) and
// no `externally_connectable` (no site may post into the router at all).
// A path LISTED in WAR merely has to exist on disk - see the check at the
// referenced-path block - which an added entry satisfies by definition. Return
// every published resource plus the connect matches, so both lists can be
// asserted empty instead of searched.
function pageReachableSurface (manifestData) {
  const data = manifestData || {};
  const warList = data.web_accessible_resources;
  const resources = [];
  // Tolerates both the MV3 entry shape and the flat MV2 one: the question is
  // only ever "is anything published", so the stricter shape check is the
  // caller's, not this helper's.
  (Array.isArray(warList) ? warList : []).forEach((entry) => {
    if (typeof entry === 'string') { resources.push(entry); return; }
    (entry && entry.resources ? entry.resources : []).forEach((rel) => resources.push(rel));
  });
  // `{ matches: [...] }` and the legacy `{ origins: [...] }` are the two shapes
  // Chrome has accepted for this key; a match pattern is a site allowed to
  // reach the router, so every one of them is a widened surface.
  const external = data.externally_connectable || {};
  const matches = []
    .concat(Array.isArray(external.matches) ? external.matches : [])
    .concat(Array.isArray(external.origins) ? external.origins : []);
  return { declared: Array.isArray(warList), resources: resources, matches: matches };
}

// ---------------------------------------------------------------------------
// P-8: the descriptor-fidelity rule of AGENTS.md section 3, as data.
//
// A patch that REPLACES an existing member must carry the enumerable flag of the
// descriptor it replaces: Chromium's prototype getters are enumerable, so
// redefining a shadowed native as `enumerable: false` deletes its name from
// `Object.keys` and one count then names the extension. The old gate searched
// the file's TEXT for the string `enumerable: false` - satisfied by the comment
// explaining the rule, by the `flags = { enumerable: false }` default that
// hooks_screen.js overwrites from the native descriptor on the next line, and by
// a genuinely new shim. It could not tell a faithful copy from a hard-coded flag,
// so it passed on exactly the drift it exists to catch. These helpers read the
// calls instead.
//
// Split the argument list of a call whose opening paren is already consumed.
// Returns null when the parens never balance. Braces, brackets and strings are
// tracked so an object literal or a nested call in one argument cannot end the
// scan early; every caller passes `dropComments` output, so no comment can
// contain a paren.
function callArgs (src, from) {
  let depth = 1;
  let braces = 0;
  let brackets = 0;
  let quote = null;
  let start = from;
  const parts = [];
  for (let i = from; i < src.length; i++) {
    const c = src.charAt(i);
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) { parts.push(src.slice(start, i)); return { parts: parts, end: i + 1 }; }
    } else if (c === '{') braces++;
    else if (c === '}') braces--;
    else if (c === '[') brackets++;
    else if (c === ']') brackets--;
    else if (c === ',' && depth === 1 && braces === 0 && brackets === 0) {
      parts.push(src.slice(start, i));
      start = i + 1;
    }
  }
  return null;
}

// The body of a top-level `function name (...) { ... }`, by brace counting.
// Only used to look inside a local `defineGetter` / `defineSetter` wrapper, which
// is where such a helper builds the descriptor it passes to defineProperty.
function functionBody (src, name) {
  const at = src.search(new RegExp('function\\s+' + name + '\\s*\\('));
  if (at === -1) return null;
  const open = src.indexOf('{', at);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src.charAt(i) === '{') depth++;
    else if (src.charAt(i) === '}') {
      depth--;
      if (depth === 0) return { start: open, text: src.slice(open, i + 1) };
    }
  }
  return null;
}

// Every identifier the file BINDS: declarations, function parameters, function
// names, catch bindings. A bare identifier that is bound is a variable, never a
// property name - `Object.defineProperty(proto, key, ...)` inside a loop defines
// a different member on each pass, and reading `key` as a member would invent one
// that the file never names. Only an UNBOUND identifier is treated as a key.
function boundNames (code) {
  const bound = new Set();
  const add = (raw) => {
    String(raw).split(',').forEach((part) => {
      const name = part.trim().replace(/^\.\.\./, '').split('=')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) bound.add(name);
    });
  };
  const patterns = [
    /\b(?:const|let|var)\s+([^;\n]+)/g,
    /\bfunction\s+[A-Za-z_$][\w$]*\s*\(([^)]*)\)/g,
    /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g,
    /\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g
  ];
  patterns.forEach((re) => {
    let m = re.exec(code);
    while (m) { add(m[1]); re.lastIndex = m.index + m[0].length; m = re.exec(code); }
  });
  return bound;
}

// A property key as the source wrote it: a quoted string, or a bare identifier
// the file never binds. Anything computed, any `Symbol.x` key, and any bound name
// returns null, because the member it names is not knowable here.
function stringKey (raw, bound) {
  const text = String(raw === undefined ? '' : raw).trim();
  const quoted = /^(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(text);
  if (quoted) return quoted[2];
  if (/^[A-Za-z_$][\w$]*$/.test(text)) return bound && bound.has(text) ? null : text;
  return null;
}

// The top-level keys of an object literal, each with the text of its value.
// Returns null for anything that is not a literal - a variable, a call, a spread
// - because there is no literal flag to read. Depth is tracked so a nested
// `{ enumerable: false }` in a value is not mistaken for the descriptor's own
// flag: `Object.defineProperty(o, p, { ...flags, get })` carries no literal flag
// at all and has to pass.
function descriptorKeys (text) {
  const t = String(text === undefined ? '' : text).trim();
  if (t.charAt(0) !== '{') return null;
  const inner = t.slice(1, t.lastIndexOf('}'));
  const keys = new Map();
  let depth = 0;
  let start = 0;
  let quote = null;
  const parts = [];
  for (let i = 0; i < inner.length; i++) {
    const c = inner.charAt(i);
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { parts.push(inner.slice(start, i)); start = i + 1; }
  }
  parts.push(inner.slice(start));
  parts.forEach((part) => {
    const m = /^\s*(?:(['"])((?:\\[\s\S]|(?!\1)[^\\])*)\1|([A-Za-z_$][\w$]*))\s*:([\s\S]*)$/.exec(part);
    if (!m) return;                       // a shorthand such as `get`
    keys.set(m[2] !== undefined ? m[2] : m[3], m[4].trim());
  });
  return keys;
}

// A receiver that IS a prototype: `Object.getPrototypeOf(x)` at the head of the
// expression, or `SomeType.prototype`. `Object.create(Object.getPrototypeOf(x))`
// is a COPY of a prototype, not a prototype - the object itself is the file's own,
// so a literal flag there is a new shim, which the rule allows.
function prototypeExpression (text) {
  const t = String(text === undefined ? '' : text).trim();
  return /^\s*Object\s*\.\s*getPrototypeOf\s*\(/.test(t) || /^\s*[A-Za-z_$][\w$]*\s*\.\s*prototype\b/.test(t);
}

// The names in a file that are bound to a prototype: a declaration whose
// right-hand side is a prototype expression, and every helper parameter that a
// call passes one of those receivers to (`defineGetter(navTarget, ...)` makes the
// helper's `obj` the prototype for that call). Iterated to a fixed point, because
// `const b = a` after `const a = Object.getPrototypeOf(x)` is still the prototype.
// An instance is deliberately absent: an own property on an instance is a new
// property, and hiding it is the right call - see the own-property-leak note in
// content/hooks_sensors.js.
function prototypeReceivers (code) {
  const proto = new Set();
  const ident = (text) => /^[A-Za-z_$][\w$]*$/.test(String(text).trim());
  const BIND = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g;
  let m = BIND.exec(code);
  while (m) {
    if (prototypeExpression(m[2])) proto.add(m[1]);
    BIND.lastIndex = m.index + m[0].length;
    m = BIND.exec(code);
  }
  for (let pass = 0; pass < 4; pass++) {
    const before = proto.size;
    // A helper parameter and the argument it is called with are two names for one
    // object, so a prototype on either side belongs to both.
    const HELPERS = /function\s+([A-Za-z_$][\w$]*)\s*\(/g;
    let h = HELPERS.exec(code);
    while (h) {
      const params = callArgs(code, h.index + h[0].length);
      if (!params) break;
      const names = params.parts.map((part) => part.trim());
      const callRe = new RegExp('(?<![.\\w$])' + h[1] + '\\s*\\(', 'g');
      callRe.lastIndex = h.index + h[0].length;
      let call = callRe.exec(code);
      while (call) {
        const passed = callArgs(code, call.index + call[0].length);
        if (!passed) break;
        passed.parts.forEach((part, i) => {
          if (names[i] === undefined) return;
          const actual = part.trim();
          if (!ident(actual)) return;
          if (proto.has(names[i])) proto.add(actual);
          else if (proto.has(actual)) proto.add(names[i]);
        });
        callRe.lastIndex = passed.end;
        call = callRe.exec(code);
      }
      HELPERS.lastIndex = params.end;
      h = HELPERS.exec(code);
    }
    // `const b = a` / `let b = a || a`: a plain identifier alias.
    const ALIAS = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*(?:\|\|\s*([A-Za-z_$][\w$]*))?\s*$/gm;
    let a = ALIAS.exec(code);
    while (a) {
      if (proto.has(a[2])) proto.add(a[1]);
      if (a[3] && proto.has(a[3])) proto.add(a[1]);
      ALIAS.lastIndex = a.index + a[0].length;
      a = ALIAS.exec(code);
    }
    if (proto.size === before) break;
  }
  return proto;
}

// The member names the MAIN injector treats as native and copies the enumerable
// flag of. MAIN is the reference implementation of AGENTS.md section 3 - it reads
// the descriptor and carries `desc.enumerable` - so a name MAIN preserves is a
// name a real Chromium exposes as an enumerable prototype member. That covers
// members an ISOLATED hook patches without ever reading a descriptor for them:
// `webdriver` is one, and the P-9 finding names it.
function nativeMembersInInjector (src) {
  const code = String(src || '');
  const names = new Set();
  const addFrom = (args) => {
    if (!args || args.parts.length < 2) return;
    const key = args.parts[1].trim();
    const quoted = /^(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(key);
    if (quoted) names.add(quoted[2]);
  };
  const CALLS = /\bnativeEnumerable\s*\(/g;
  let call = CALLS.exec(code);
  while (call) {
    const args = callArgs(code, call.index + call[0].length);
    if (!args) break;
    addFrom(args);
    CALLS.lastIndex = args.end;
    call = CALLS.exec(code);
  }
  // A descriptor MAIN reads by name and then reads `.enumerable` off - either
  // inline or through the variable it stored it in. A descriptor read for some
  // other purpose (a `writable` probe) does not say the member is enumerable.
  const READS = /\b(?:Object|Reflect)\s*\.\s*get(?:OwnProperty)?Descriptor\s*\(/g;
  let read = READS.exec(code);
  while (read) {
    const args = callArgs(code, read.index + read[0].length);
    if (!args) break;
    const quoted = args.parts.length >= 2 ? /^(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(args.parts[1].trim()) : null;
    if (quoted) {
      const after = code.slice(args.end, args.end + 2);
      const inline = /^\s*\.\s*enumerable\b/.test(after);
      const stored = new RegExp('(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*Object\\s*\\.\\s*get(?:OwnProperty)?Descriptor\\s*\\(\\s*[^,)]+,\\s*([\'"])' + quoted[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\2\\s*\\)');
      const m = stored.exec(code);
      const used = m ? new RegExp('\\b' + m[1] + '\\s*\\.\\s*enumerable\\b').test(code) : false;
      if (inline || used) names.add(quoted[2]);
    }
    READS.lastIndex = args.end;
    read = READS.exec(code);
  }
  return names;
}

// Every descriptor define in one hook file, as data. Three shapes produce one:
//   - `Object.defineProperty(target, 'member', { ...literal })` at the call site;
//   - `Object.defineGetter(...)` / `Object.defineSetter(...)`, same shape;
//   - a local wrapper - `defineGetter`, `patchProto`, `hide` - that forwards an
//     object and a member to defineProperty inside its own body. The wrapper's
//     call site names the member, its body carries the descriptor, and the body's
//     defineProperty line is reported: that is the line a fix changes.
// Only a wrapper whose first two defineProperty arguments ARE its first two
// parameters counts. A helper that resolves the object or the member itself
// (`defineNavMethod(navTarget, name, fn)`) says nothing about the flag of any
// particular member, and one that takes a descriptor argument has no literal to
// read - both are left to the direct call sites.
// A site carries the flag the call ended up with, so the caller only tests `false`.
function hookDefineSites (code, bound) {
  const sites = [];
  // The literal `enumerable` a descriptor carries, or null when it carries none.
  const literalFlag = (descriptor) => {
    const keys = descriptorKeys(descriptor);
    return keys && keys.has('enumerable') ? keys.get('enumerable') : null;
  };
  // A helper that builds the descriptor in a variable first carries the flag on
  // an assignment: `flags.enumerable = false` then `{ ...flags, get }`. Reading
  // only the literal would call that a faithful copy.
  const assignedFlag = (body) => {
    const found = /\b[A-Za-z_$][\w$]*\s*\.\s*enumerable\s*=\s*(false|true)\s*;/.exec(body.text);
    return found ? { enumerable: found[1], at: body.start + found.index } : null;
  };

  // A descriptor that is a variable rather than a literal: `const installedDesc
  // = { ... }; Object.defineProperty(target, name, installedDesc)`. The literal
  // still has to be read, or the flag would be invisible in the commonest shape
  // hooks_sensors.js uses. A name that is only ever a parameter has no
  // declaration to resolve, and a shadowed one is ambiguous - both read as null.
  const variableFlag = (name) => {
    const key = String(name).trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(key)) return null;
    const found = new RegExp('(?:const|let|var)\\s+' + key + '\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*;').exec(code);
    return found ? literalFlag(found[1]) : null;
  };

  const DEFINE = /(?:\b[\w$.]*\.)?\b(defineProperty|defineGetter|defineSetter)\s*\(/g;
  let m = DEFINE.exec(code);
  while (m) {
    const callee = m[0].replace(/\s*\($/, '');
    const short = callee.split('.').pop();
    const args = callArgs(code, m.index + m[0].length);
    if (!args) break;
    if (args.parts.length >= 2 && short === 'defineProperty') {
      const receiver = /^(Object|Reflect)\s*\.\s*$/.test(callee.slice(0, callee.length - short.length));
      const descriptor = args.parts.slice(2).join(',');
      const flag = receiver ? (literalFlag(descriptor) || variableFlag(descriptor)) : null;
      const prop = stringKey(args.parts[1], bound);
      if (prop && flag !== null) {
        sites.push({
          callee: callee, via: short, target: args.parts[0].trim(), prop: prop, enumerable: flag, at: m.index
        });
      }
    }
    // `defineGetter` / `defineSetter` and every other wrapper are handled below,
    // once per call, so a helper called for four members is reported four times.
    DEFINE.lastIndex = args.end;
    m = DEFINE.exec(code);
  }

  // The wrapper shape. Every `function NAME (...) { ... }` in the file is a
  // candidate; a wrapper that qualifies yields one site per call.
  const HELPERS = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let helper = HELPERS.exec(code);
  while (helper) {
    const params = callArgs(code, helper.index + helper[0].length);
    if (!params) break;
    const names = params.parts.map((part) => part.trim());
    const body = functionBody(code, helper[1]);
    if (body) {
      const inner = /(?:Object|Reflect)\s*\.\s*defineProperty\s*\(/g;
      const found = inner.exec(body.text);
      if (found) {
        const innerArgs = callArgs(body.text, found.index + found[0].length);
        if (innerArgs && innerArgs.parts.length > 2) {
          const objIndex = names.indexOf(innerArgs.parts[0].trim());
          const propIndex = names.indexOf(innerArgs.parts[1].trim());
          const literal = literalFlag(innerArgs.parts.slice(2).join(','));
          const assigned = literal === null ? assignedFlag(body) : null;
          if (objIndex !== -1 && propIndex !== -1 && objIndex !== propIndex && (literal !== null || assigned)) {
            const flag = literal !== null ? literal : assigned.enumerable;
            const at = literal !== null ? body.start + found.index : assigned.at;
            const calls = new RegExp('(?<![.\\w$])' + helper[1] + '\\s*\\(', 'g');
            calls.lastIndex = helper.index + helper[0].length;
            let call = calls.exec(code);
            while (call) {
              const passed = callArgs(code, call.index + call[0].length);
              if (!passed) break;
              const prop = stringKey(passed.parts[propIndex], bound);
              const target = passed.parts[objIndex] === undefined ? null : passed.parts[objIndex].trim();
              if (prop && target) {
                sites.push({
                  callee: 'Object.defineProperty', via: helper[1], target: target, prop: prop,
                  enumerable: flag, at: at
                });
              }
              calls.lastIndex = passed.end;
              call = calls.exec(code);
            }
          }
        }
      }
    }
    HELPERS.lastIndex = params.end;
    helper = HELPERS.exec(code);
  }
  return sites;
}

// Native members the hooks shadow that MAIN deliberately leaves alone, so the
// injector cannot vouch for them. Each is an enumerable accessor on its prototype
// in Chromium, and each is defined here without the file reading a descriptor:
//   hidden / visibilityState - MAIN stopped redefining them on purpose (GAP-05,
//     content/page_world_injector.js:5880): the patch protected nothing and was
//     itself a one-line detector, so MAIN now restores the native descriptor;
//   vendor - MAIN has no vendor patch at all, so nothing copies the native flag.
// A hook that shadows a native MAIN does not preserve has to be listed here, or
// the rule cannot tell it from a member the browser never had (navigator.oscpu,
// which hooks_useragent.js only defines behind `if (!navigator.oscpu) return`).
const SHADOWED_NATIVE_MEMBERS = ['hidden', 'visibilityState', 'vendor'];

// The descriptor defines in `hookSources` that hard-code `enumerable: false` on a
// native prototype member. A site is reported when both hold:
//   - its receiver is a prototype (see prototypeReceivers), so the member's
//     enumerability is observable as `Object.keys` of that prototype, and
//   - the member is native, either because MAIN preserves its flag (the injector
//     set) or because this file read its descriptor (the proof it replaced).
// Findings are { rel, line, target, prop, via }.
function hardCodedEnumerableFlags (hookSources, nativeMembers) {
  const EOL = String.fromCharCode(10);
  const lineAt = (code, index) => {
    let line = 1;
    for (let i = 0; i < index && i < code.length; i++) {
      if (code.charAt(i) === EOL) line++;
    }
    return line;
  };
  const findings = [];
  (hookSources || []).forEach((entry) => {
    const rel = entry && entry.rel;
    // Comments are stripped first: a note that explains the rule, or a descriptor
    // read quoted in prose, is not evidence. dropComments only deletes
    // characters, so an offset still maps to its own physical line.
    const code = dropComments(String((entry && entry.src) || ''));
    const bound = boundNames(code);
    const proto = prototypeReceivers(code);

    // (receiver, member) pairs whose descriptor this file read, per name. A read
    // on a helper's parameter then has to answer for the receiver each call
    // passed, which the alias pass below resolves.
    const proved = new Set<string>();
    const mark = (receiver, member) => {
      if (!member) return;
      proved.add(String(receiver).trim() + '\u0000' + member);
    };
    const READS = /\b(?:Object|Reflect)\s*\.\s*get(?:OwnProperty)?Descriptor\s*\(/g;
    let read = READS.exec(code);
    while (read) {
      const args = callArgs(code, read.index + read[0].length);
      if (!args) break;
      if (args.parts.length >= 2) mark(args.parts[0], stringKey(args.parts[1], bound));
      READS.lastIndex = args.end;
      read = READS.exec(code);
    }
    // The same alias relation prototypeReceivers uses: a helper parameter and the
    // argument it is called with are two names for one object. Iterated because a
    // second helper may forward the receiver a third name.
    for (let pass = 0; pass < 4; pass++) {
      const before = proved.size;
      const HELPERS = /function\s+([A-Za-z_$][\w$]*)\s*\(/g;
      let h = HELPERS.exec(code);
      while (h) {
        const params = callArgs(code, h.index + h[0].length);
        if (!params) break;
        const names = params.parts.map((part) => part.trim());
        const callRe = new RegExp('(?<![.\\w$])' + h[1] + '\\s*\\(', 'g');
        callRe.lastIndex = h.index + h[0].length;
        let call = callRe.exec(code);
        while (call) {
          const passed = callArgs(code, call.index + call[0].length);
          if (!passed) break;
          passed.parts.forEach((part, i) => {
            const actual = part.trim();
            if (names[i] === undefined || !/^[A-Za-z_$][\w$]*$/.test(actual)) return;
            Array.from(proved).forEach((key) => {
              const at = key.indexOf('\u0000');
              if (key.slice(0, at) === names[i]) proved.add(actual + key.slice(at));
              else if (key.slice(0, at) === actual) proved.add(names[i] + key.slice(at));
            });
          });
          callRe.lastIndex = passed.end;
          call = callRe.exec(code);
        }
        HELPERS.lastIndex = params.end;
        h = HELPERS.exec(code);
      }
      const ALIAS = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*(?:\|\|\s*([A-Za-z_$][\w$]*))?\s*$/gm;
      let a = ALIAS.exec(code);
      while (a) {
        Array.from(proved).forEach((key) => {
          const at = key.indexOf('\u0000');
          if (key.slice(0, at) === a[2]) proved.add(a[1] + key.slice(at));
          if (a[3] && key.slice(0, at) === a[3]) proved.add(a[1] + key.slice(at));
        });
        ALIAS.lastIndex = a.index + a[0].length;
        a = ALIAS.exec(code);
      }
      if (proved.size === before) break;
    }

    hookDefineSites(code, bound).forEach((site) => {
      if (site.enumerable !== 'false') return;
      const isPrototype = prototypeExpression(site.target) || proto.has(site.target);
      if (!isPrototype) return;
      const native = (nativeMembers && nativeMembers.has(site.prop)) ||
        proved.has(site.target + '\u0000' + site.prop);
      if (!native) return;
      findings.push({
        rel: rel,
        line: lineAt(code, site.at),
        target: site.target,
        prop: site.prop,
        via: site.via
      });
    });
  });
  return findings;
}

// The active rule lines of a .prettierignore: comments and blank lines dropped.
function prettierIgnoreRules (src) {
  return String(src)
    .split(String.fromCharCode(10))
    .map((line) => line.trim())
    .filter((line) => line !== '' && line.charAt(0) !== '#');
}
// gitignore semantics: a `!` line can never re-include a file whose parent
// directory is excluded, so any negation left in the file is an inert claim.
function prettierNegations (rules) {
  return (rules || []).filter((line) => line.charAt(0) === '!');
}
function prettierIgnoredDirs (rules) {
  return (rules || []).filter((line) => /^[a-z_]+\/$/.test(line)).map((line) => line.slice(0, -1));
}

// core/global-types.d.ts against the code, in both directions.
function globalSurfaceDiff (declared, assigned, exempt) {
  const allowed = exempt || [];
  return {
    phantom: (declared || []).filter((name) => (assigned || []).indexOf(name) === -1 && allowed.indexOf(name) === -1),
    undeclared: (assigned || []).filter((name) => (declared || []).indexOf(name) === -1)
  };
}

// The manifest against the filesystem, in both directions. `extraAllowed` holds
// the files the MAIN world loads, which must not be expected in the ISOLATED
// content-script array.
function manifestCoverageDiff (expected, listed, extraAllowed) {
  const allowed = extraAllowed || [];
  return {
    unlisted: (expected || []).filter((rel) => (listed || []).indexOf(rel) === -1),
    phantom: (listed || []).filter((rel) => (expected || []).indexOf(rel) === -1 && allowed.indexOf(rel) === -1)
  };
}

// Permissions the manifest declares that the privacy policy never names.
function undocumentedPermissionsIn (markdown, permissions) {
  const body = String(markdown);
  return (permissions || []).filter((perm) => body.indexOf('`' + perm + '`') === -1);
}

// The runtime source files, repo-relative, `.d.ts` excluded: those declare
// ambient types and are never emitted.
function typecheckCandidates () {
  const out = [];
  RUNTIME_DIRS.forEach((dir) => {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) return;
    readdirSync(abs).forEach((entry) => {
      if (!entry.endsWith('.ts') || entry.endsWith('.d.ts')) return;
      if (statSync(join(abs, entry)).isFile()) out.push(dir + '/' + entry);
    });
  });
  return out.sort();
}

// A tsconfig include/exclude glob as a matcher. Only the forms this project
// uses are supported (`dir/**/*.ts`, `dir/*.ts`); anything else is a literal.
function typecheckGlobMatcher (glob) {
  const body = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp('^' + body + '$');
}

function expandTypecheckGlobs (globs, candidates) {
  const matchers = (globs || []).map(typecheckGlobMatcher);
  return (candidates || []).filter((rel) => matchers.some((re) => re.test(rel)));
}

// GAP-22: every runtime source file has to be in exactly one of tsconfig's
// include/exclude. `core/persona.js` was in NEITHER - tsc never saw it and no
// document said so, because the old check iterated the exclude list only.
// The sources are TypeScript now, so the unit is a `.ts` file; the helper itself
// is extension-agnostic and is driven with synthetic lists by meta.ts.
function typecheckScope (coreFiles, includeList, excludeList) {
  const included = (coreFiles || []).filter((rel) => (includeList || []).indexOf(rel) !== -1);
  const excluded = (coreFiles || []).filter((rel) => (excludeList || []).indexOf(rel) !== -1);
  return {
    included: included,
    excluded: excluded,
    both: included.filter((rel) => excluded.indexOf(rel) !== -1),
    neither: (coreFiles || []).filter((rel) => included.indexOf(rel) === -1 && excluded.indexOf(rel) === -1)
  };
}

// PROP-30: the body of one Markdown section, from its heading to the next
// heading of the same or a higher level. Used to read a documented list (the
// typecheck scope) instead of searching the whole document for a filename.
function buildDocSection (markdown, heading) {
  const body = String(markdown);
  const start = body.indexOf(heading);
  if (start === -1) return '';
  const rest = body.slice(start + heading.length);
  const nextAt = rest.search(/\n#{1,3} /);
  return nextAt === -1 ? rest : rest.slice(0, nextAt);
}

// PROP-33: message types the documents name, as backticked UPPER_SNAKE tokens.
// A type is written as a code span in every table that documents the router, so
// requiring the backticks keeps prose ("MV3") and identifiers (`ssConfig`) out.
function messageTypeTokens (markdown) {
  const found = [];
  const re = /`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/g;
  let match = re.exec(String(markdown));
  while (match) {
    if (found.indexOf(match[1]) === -1) found.push(match[1]);
    match = re.exec(String(markdown));
  }
  return found;
}

// Compare a code-span file list against the files tsconfig.json checks. Both
// directions matter: a checked file the document omits, and a documented file
// nothing checks.
function typecheckDocScope (section, includeList) {
  const named = [];
  // Every runtime directory is documented, and a `.d.ts` is an ambient
  // declaration that is never emitted, so it is not part of the scope.
  const re = /`((?:core|content|background|popup|options)\/[^`\s]+\.(?:js|ts))`/g;
  let match = re.exec(String(section));
  while (match) {
    if (named.indexOf(match[1]) === -1 && !match[1].endsWith('.d.ts') && match[1].indexOf('*') === -1) named.push(match[1]);
    match = re.exec(String(section));
  }
  return {
    missing: (includeList || []).filter((rel) => named.indexOf(rel) === -1),
    stale: named.filter((rel) => (includeList || []).indexOf(rel) === -1)
  };
}

// GAP-23: the documented shape of a storage key, as a field list. The row's
// second cell is the shape, e.g. `{ lastRotation: ISO, rotationCount: number }`;
// the type words a shape may carry are not fields.
function documentedShapeFields (markdown, key) {
  // Kept inside the function so scripts/tests/meta.ts can lift this helper on
  // its own (it only lifts `function name (` declarations).
  const SHAPE_WORDS = ['ISO', 'Array', 'Record', 'boolean', 'string', 'number', 'object',
    'null', 'true', 'false', 'and', 'capped', 'at', 'or', 'session', 'local', 'sync'];
  const row = String(markdown)
    .split(String.fromCharCode(10))
    .filter((line) => new RegExp('^\\|\\s*`' + key + '`\\s*\\|').test(line))[0];
  if (!row) return null;
  const cells = row.split('|');
  const cell = cells.length > 2 ? cells[2] : '';
  const body = (/[{<]([\s\S]*)[}>]/.exec(cell) || [])[1] || cell;
  const fields = [];
  (body.match(/\b[A-Za-z][A-Za-z0-9_]*\b/g) || []).forEach((token) => {
    if (SHAPE_WORDS.indexOf(token) === -1 && fields.indexOf(token) === -1) fields.push(token);
  });
  return fields;
}
// The diff itself: every field the code writes must be documented.
function missingShapeFields (documented, written) {
  const doc = documented || [];
  return (written || []).filter((field) => doc.indexOf(field) === -1);
}
// The ss_diagnostics fields the worker can write: the page-report whitelist, the
// default record getDiagnostics() seeds, and every `current.<field> =` merge.
function diagnosticsFieldsWritten (src) {
  const code = dropComments(String(src));
  const fields = [];
  const add = (name) => { if (name && fields.indexOf(name) === -1) fields.push(name); };
  const whitelist = /PAGE_DIAGNOSTIC_FIELDS\s*=\s*\{([\s\S]*?)\n\};/.exec(code);
  if (whitelist) {
    (whitelist[1].match(/^\s{2}([A-Za-z0-9_]+)\s*:/gm) || [])
      .forEach((line) => add(line.trim().replace(/:$/, '')));
  }
  (code.match(/\bcurrent\.([A-Za-z0-9_]+)\s*=/g) || [])
    .forEach((match) => add(match.replace(/^current\./, '').replace(/\s*=$/, '')));
  // IMP-89: the default record is a factory now, so the seed literal has to be
  // read from `emptyDiagnostics()` as well - otherwise the gate reports the
  // fields the merge paths write as undocumented. The factory body is located by
  // name and brace counting: a regex with literal braces here would unbalance
  // the brace count `scripts/tests/meta.ts` uses to lift this function.
  const OPEN = String.fromCharCode(123);
  const CLOSE = String.fromCharCode(125);
  const factoryAt = code.indexOf('function emptyDiagnostics ()');
  const returnAt = factoryAt === -1 ? -1 : code.indexOf('return ' + OPEN, factoryAt);
  let body = null;
  if (returnAt !== -1) {
    let depth = 0;
    for (let i = returnAt; i < code.length; i++) {
      if (code[i] === OPEN) depth++;
      else if (code[i] === CLOSE) {
        depth--;
        if (depth === 0) { body = code.slice(returnAt, i + 1); break; }
      }
    }
  } else {
    const defaults = /return result\[DIAGNOSTICS_KEY\] \|\| \{([\s\S]*?)\};/.exec(code);
    if (defaults) body = defaults[1];
  }
  if (body) {
    (body.match(/([A-Za-z0-9_]+)\s*:/g) || []).forEach((match) => add(match.replace(/\s*:$/, '')));
  }
  return fields.sort();
}
// Top-level fields of every `<key>: { ... }` object literal in a source file,
// which is how the worker seeds and rewrites ss_rotation_info.
// The braces are spelled with fromCharCode on purpose: scripts/tests/meta.ts
// lifts this function by brace counting, and an unmatched brace inside a string
// literal (`': {'`) would make the lift run past the end of the function.
function storageObjectFields (src, key) {
  const CODE_OPEN = String.fromCharCode(123);
  const CODE_CLOSE = String.fromCharCode(125);
  const code = dropComments(String(src));
  const marker = key + ': ' + CODE_OPEN;
  const fields = [];
  let from = 0;
  for (let guard = 0; guard < 40; guard++) {
    const at = code.indexOf(marker, from);
    if (at === -1) break;
    from = at + marker.length;
    let depth = 1;
    let i = from;
    for (; i < code.length && depth > 0; i++) {
      if (code[i] === CODE_OPEN) depth++;
      else if (code[i] === CODE_CLOSE) depth--;
    }
    let level = 0;
    code.slice(from, i - 1).split(String.fromCharCode(10)).forEach((line) => {
      if (level === 0) {
        const m = /^\s*([A-Za-z0-9_]+)\s*:/.exec(line);
        if (m && fields.indexOf(m[1]) === -1) fields.push(m[1]);
      }
      level += line.split(CODE_OPEN).length - line.split(CODE_CLOSE).length;
    });
  }
  return fields.sort();
}
// GAP-21: which chrome.storage area each documented key is actually used with.
// The docs claimed everything lived in storage.local while listing a session key,
// and filed ss_salt_generation under session while bootstrap.js and the worker
// read it from local. Scan the storage calls and resolve the const-declared keys
// the call sites pass by reference.
function storageAreaMap (sources) {
  const map = {};
  const add = (key, area) => {
    if (!key || !/^ss[A-Za-z0-9_]*$/.test(key)) return;
    map[key] = map[key] || [];
    if (map[key].indexOf(area) === -1) map[key].push(area);
  };
  (sources || []).forEach((raw) => {
    const code = dropComments(String(raw));
    const consts = {};
    const declRe = /(?:const|let)\s+(\w+)\s*=\s*(?:'([^']*)'|"([^"]*)")/g;
    let dm;
    while ((dm = declRe.exec(code)) !== null) consts[dm[1]] = dm[2] !== undefined ? dm[2] : dm[3];
    const lines = code.split(String.fromCharCode(10));
    lines.forEach((line, li) => {
      const areaMatch = /chrome\.storage\.(local|session|sync)/.exec(line);
      if (!areaMatch) return;
      const area = areaMatch[1];
      const window = lines.slice(li, li + 6).join(String.fromCharCode(10));
      (window.match(/'([^']*)'|"([^"]*)"/g) || []).forEach((literal) => {
        add(literal.slice(1, -1), area);
      });
      (window.match(/\[\s*(\w+)\s*\]/g) || []).forEach((ref) => {
        add(consts[ref.replace(/[\[\s\]]/g, '')], area);
      });
    });
  });
  return map;
}
// The (key, area) pairs a document claims, from the `| Key | Area | ... |` rows.
function documentedStorageAreas (markdown) {
  const rows = [];
  String(markdown).split(String.fromCharCode(10)).forEach((line) => {
    const m = /^\|\s*`(ss[A-Za-z0-9_:<>]*)`\s*\|\s*(local|session|sync)\s*\|/.exec(line);
    if (!m) return;
    rows.push({ key: m[1].split(':')[0].split('<')[0], area: m[2] });
  });
  return rows;
}
// A documented area the key is never used with is a false claim. Returns the
// mismatched rows, so the caller can report which document said what.
function mismatchedStorageAreas (markdown, areaMap) {
  return documentedStorageAreas(markdown).filter((row) => {
    const used = (areaMap && areaMap[row.key]) || [];
    return used.length > 0 && used.indexOf(row.area) === -1;
  });
}
// GAP-34: a feature that is DEFINED but never INSTALLED is not shipped, and
// nothing could see that. Deleting `installSettingsFilter();` and
// `installSyncPull();` from `options/options.js` `main()` removed the settings
// filter and the cross-device pull while the whole gate stayed green (138/138
// verify, 1091/1091 tests), because every check that mentions them asserts a
// literal inside the function body - which survives when nobody calls it. The
// invariant is the one the single `installGroupResets` call-site assertion
// already states: every top-level `function install*()` in the controller has to
// be called from `main()`, the only entry point the page runs.
// Call detection is scoped to `main()`'s body on purpose: a call inside a helper
// that `main()` never reaches is the same regression as no call at all.
function installWiringDiff (src) {
  const OPEN = String.fromCharCode(123);
  const CLOSE = String.fromCharCode(125);
  const raw = String(src);
  const code = dropComments(raw);
  const defined = [];
  (code.match(/^function (install[A-Za-z0-9_]+) ?\(/gm) || []).forEach((line) => {
    const name = line.replace(/^function /, '').replace(/ ?\($/, '');
    if (defined.indexOf(name) === -1) defined.push(name);
  });
  // `main` is `async function main() { ... }` in options/options.js; the bare
  // form is accepted so a controller may drop the `async`. The braces are
  // counted on the RAW source: dropping comments also truncates a `//` inside a
  // string literal (every `https://` URL), which unbalances anything counted
  // afterwards. Only the extracted body is comment-stripped, for the call scan.
  const mainAt = raw.search(/(?:async )?function main ?\(/);
  let body = '';
  if (mainAt !== -1) {
    const open = raw.indexOf(OPEN, mainAt);
    let depth = 0;
    for (let i = open; open !== -1 && i < raw.length; i++) {
      if (raw[i] === OPEN) depth++;
      else if (raw[i] === CLOSE) {
        depth--;
        if (depth === 0) { body = dropComments(raw.slice(open, i + 1)); break; }
      }
    }
  }
  const called = defined.filter((name) => new RegExp('\\b' + name + ' ?\\(').test(body));
  return {
    defined: defined.slice().sort(),
    called: called.slice().sort(),
    unwired: defined.filter((name) => called.indexOf(name) === -1).sort(),
    hasMain: mainAt !== -1
  };
}

// Read once, at the top: the manifest section needs both to prove that the
// permission which reaches opaque-origin frames is actually used by the code
// that asks for it.
const bootstrapSrc = text(rt('content/bootstrap.js'));
const workerSrc = text(rt('background/service-worker.js'));

// IMP-11 helpers. Declared at module scope so the meta suite can load and
// execute them (see scripts/tests/meta.ts) instead of grepping this file. They
// are self-contained on purpose: a helper that reads a module-level constant
// cannot be lifted out and run on its own.
function changelogReleaseVersions (src) {
  const heading = /^##\s+\[(\d+\.\d+\.\d+)\]/;
  const versions = [];
  src.split(String.fromCharCode(10)).forEach((line) => {
    const m = line.match(heading);
    if (m) versions.push(m[1]);
  });
  return versions;
}
// Numeric comparison, segment by segment: string comparison would sort 1.10.0
// below 1.9.0, which is exactly the drift this pair of checks is meant to catch.
function compareVersions (a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}
// The invariant itself, in one place: is the shipped version BEHIND the newest
// released heading (that is a release the manifest does not ship), is it AHEAD of
// it (a version shipped with no release notes), and is the file ordered
// newest-first? `[Unreleased]` is not a release and is ignored.
function changelogVersionDrift (changelogText, manifestVersion) {
  const released = changelogReleaseVersions(changelogText);
  if (released.length === 0) {
    return { released: [], newest: null, manifestBehind: false, manifestAhead: false, outOfOrder: [] };
  }
  const newest = released.reduce((hi, v) => (compareVersions(v, hi) > 0 ? v : hi), released[0]);
  const outOfOrder = [];
  for (let i = 1; i < released.length; i++) {
    if (compareVersions(released[i - 1], released[i]) <= 0) {
      outOfOrder.push(released[i - 1] + ' is listed above ' + released[i]);
    }
  }
  return {
    released: released,
    newest: newest,
    manifestBehind: compareVersions(manifestVersion, newest) < 0,
    // IMP-19: the gate only caught one direction. A bump that ran while
    // `[Unreleased]` was empty wrote both version files and left the changelog
    // untouched, so a version could ship with no release notes and still pass.
    manifestAhead: compareVersions(manifestVersion, newest) > 0,
    outOfOrder: outOfOrder
  };
}

// GATE-01: a hook file on disk that no manifest entry loads is dead weight, and
// a manifest entry with no file is an extension that fails to load. Both were
// invisible: verify.ts derived the hook list FROM the manifest, so a new
// content/hooks_<surface>.js that nobody added to the manifest still passed
// every check. The list now comes from the filesystem, and the two sets have to
// be equal. Kept as top-level functions so scripts/tests/meta.ts can drive them
// with synthetic sets (a gate that cannot fail on a seeded difference is not a
// gate).
function hookIdsFromFiles (entries) {
  return entries
    .filter((name) => name.indexOf('hooks_') === 0 && name.endsWith('.ts'))
    .map((name) => name.slice('hooks_'.length, -'.ts'.length))
    .sort();
}
function hookIdsFromManifest (jsEntries) {
  return (jsEntries || [])
    .map((rel) => String(rel))
    .filter((rel) => /(^|\/)hooks_[^/]+\.js$/.test(rel))
    .map((rel) => rel.slice(rel.lastIndexOf('hooks_') + 'hooks_'.length, -'.js'.length))
    .sort();
}
function hookSetDiff (diskIds, manifestIds) {
  return {
    missing: diskIds.filter((id) => manifestIds.indexOf(id) === -1),
    extra: manifestIds.filter((id) => diskIds.indexOf(id) === -1)
  };
}
// A surface label in prose ("User-Agent", "WebGL", "Display capabilities") and a
// hook id ("useragent", "webgl") have to be compared by something other than
// spelling: punctuation and case differ on purpose. Normalizing both sides to
// lowercase alphanumerics is the comparison the README table gate uses.
function surfaceLabelKey (label) {
  return String(label).toLowerCase().replace(/[^a-z0-9]+/g, '');
}
// GATE-09: the message contract. A `type: 'X'` that nothing handles is a silent
// no-op at runtime; a `type === 'X'` branch that nothing sends is dead code that
// hides the type it thinks it is serving. ADR: two exceptions are structural and
// documented - a handler may exist for a caller that does not exist yet
// (GET_STATS/RESET_STATS), and the MAIN-world stats bridge (SS_STAT) travels
// over a transferred MessagePort (IMP-16), not chrome.runtime, so it is handled
// by content/stats_tracker.js rather than the service worker.
const MESSAGE_HANDLED_WITHOUT_SENDER = ['GET_STATS', 'RESET_STATS'];
// PROP-33: the ghost-type scan now reads every backticked UPPER_SNAKE token out of
// the documents, so the few that are not message types are named here instead of
// being silently exempt by a narrower regex. A constant documented in prose is
// not a type; the two `SS_PAGE_WORLD_*` names are mentioned only to say that a
// per-load nonce handshake does NOT exist, which is the opposite of advertising.
const DOC_TOKENS_NOT_MESSAGE_TYPES = [
  'CONFIG_GROUP_BOUNDS',
  'CHROME_STABLE_VERSIONS',
  'EXPECTED_NEWEST_CHROME_MAJOR',
  'SS_PAGE_WORLD_READY',
  'SS_PAGE_WORLD_HELLO'
];
const MESSAGE_SENT_WITHOUT_HANDLER = [];
const SENT_TYPE_RE = /\btype:\s*'([A-Z][A-Z0-9_]*)'/g;
const HANDLED_TYPE_RE = /\b(?:message|msg|request|response|event\.data|data)\.type\s*[!=]==?\s*'([A-Z][A-Z0-9_]*)'/g;
function collectMatches (src, re) {
  const out = [];
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(src)) !== null) {
    if (out.indexOf(m[1]) === -1) out.push(m[1]);
  }
  return out.sort();
}
function messageTypesSent (src) {
  return collectMatches(src, SENT_TYPE_RE);
}
function messageTypesHandled (src) {
  return collectMatches(src, HANDLED_TYPE_RE);
}
function messageContractDiff (sent, handled, handledWithoutSender?, sentWithoutHandler?) {
  const callerless = handledWithoutSender || MESSAGE_HANDLED_WITHOUT_SENDER;
  const handlerless = sentWithoutHandler || MESSAGE_SENT_WITHOUT_HANDLER;
  return {
    unhandled: sent.filter((t) => handled.indexOf(t) === -1 && handlerless.indexOf(t) === -1),
    uncalled: handled.filter((t) => sent.indexOf(t) === -1 && callerless.indexOf(t) === -1)
  };
}

// The runtime is compiled from TypeScript into build/ before anything else is
// checked. A missing tree used to be indistinguishable from a clean run on a
// machine that never built, so it is its own reported check: "nothing compared
// anything" must not read as "the comparison found nothing".
section('runtime tree');
existsSync(join(BUILD, 'manifest.json'))
  ? ok('build/ holds the compiled runtime tree')
  : fail('build/ holds the compiled runtime tree',
    'build/ is missing - run `pnpm run compile` (or `pnpm run verify`, which compiles first)');
// IP-58: a MISSING tree was the only staleness the gate could see. The check
// below is the other half - the tree exists but is older than a source - and it
// runs the same walk the benchmark uses (scripts/lib/staleness.ts), so "the gate
// is green" can no longer mean "the gate read the previous emission". Editing a
// hook and skipping the compile is exactly the case that used to pass.
const staleInputs = staleBuildFiles(ROOT, BUILD);
staleInputs.length === 0
  ? ok('build/ is not older than any runtime source (' + buildInputs(ROOT).length + ' inputs)')
  : fail('build/ is not older than any runtime source',
    staleInputs.length + ' stale or missing: ' + staleInputs.slice(0, 5).join(', ') +
    (staleInputs.length > 5 ? ' ... and ' + (staleInputs.length - 5) + ' more' : '') +
    ' - run `pnpm run compile`');

section('manifest.json');
const manifestPath = join(ROOT, 'manifest.json');
let manifest = null;
if (!existsSync(manifestPath)) {
  fail('manifest exists');
} else {
  try { manifest = JSON.parse(text(manifestPath)); ok('parses as JSON'); }
  catch (err) { fail('parses as JSON', err.message); }
}

if (manifest) {
  manifest.manifest_version === 3 ? ok('manifest_version is 3') : fail('manifest_version is 3');
  // Architecture section 4 / i18n: the visible name lives in _locales/<locale>/messages.json.
  // The manifest must reference it through __MSG_*__ and declare a default locale,
  // otherwise Chrome refuses to load the extension.
  const LOCALE_MSG = /^__MSG_[A-Za-z0-9_]+__$/;
  const i18nReady = manifest.default_locale === 'en' && LOCALE_MSG.test(String(manifest.name));
  i18nReady ? ok('name is localized via default_locale') : fail('name is localized via default_locale', String(manifest.name));
  (manifest.short_name === undefined || LOCALE_MSG.test(String(manifest.short_name)))
    ? ok('short_name is localized or absent')
    : fail('short_name is localized or absent', String(manifest.short_name));
  (manifest.description === undefined || LOCALE_MSG.test(String(manifest.description)))
    ? ok('description is localized or absent')
    : fail('description is localized or absent');
  manifest.author === 'Phạm Văn Định' ? ok('author is Phạm Văn Định') : fail('author is Phạm Văn Định', String(manifest.author));
  /^[0-9]+[.][0-9]+[.][0-9]+$/.test(String(manifest.version)) ? ok('version is semver') : fail('version is semver');

  // browsingData is required by the opt-in "clear site data on rotation"
  // switch (service-worker.js -> rotateFingerprintNow): without it the wipe
  // silently failed and a rotation kept the old session cookies, which is the
  // hijack shape Cloudflare challenges. It is listed here because an
  // unexpected permission must still fail the gate.
  // 'scripting' + `<all_urls>` host access exist for one reason: BUG-16.
  // Chromium refuses to inject a `world: "MAIN"` content script into a frame
  // whose document has an opaque origin, so `about:blank` and `srcdoc` iframes
  // stayed unprotected until the worker could reach them with executeScript.
  // Both grant no network access, and the content scripts already match
  // `<all_urls>`, so the install warning is unchanged.
  const allowed = new Set(['storage', 'alarms', 'notifications', 'browsingData', 'scripting']);
  const extra = (manifest.permissions || []).filter((p) => !allowed.has(p));
  extra.length === 0 ? ok('no unexpected permissions') : fail('no unexpected permissions', extra.join(', '));
  // The two halves of BUG-16 are pinned together: the permission is worthless
  // without the request, and the request silently fails without the permission.
  const scriptingDeclared = (manifest.permissions || []).indexOf('scripting') !== -1;
  const hostDeclared = (manifest.host_permissions || []).indexOf('<all_urls>') !== -1;
  const asksForInjection = workerSrc.indexOf("message.type === 'SS_INJECT_MAIN'") !== -1;
  const bootstrapAsks = bootstrapSrc.indexOf("type: 'SS_INJECT_MAIN'") !== -1;
  const frameScoped = /target: \{ tabId: sender\.tab\.id, frameIds: \[sender\.frameId\] \}/.test(workerSrc);
  scriptingDeclared && hostDeclared && asksForInjection && bootstrapAsks && frameScoped
    ? ok('opaque-origin frames can be given the MAIN-world injector')
    : fail('opaque-origin frames can be given the MAIN-world injector',
      [
        scriptingDeclared ? '' : 'scripting permission missing',
        hostDeclared ? '' : 'host_permissions missing',
        asksForInjection ? '' : 'worker does not handle SS_INJECT_MAIN',
        bootstrapAsks ? '' : 'bootstrap never asks for the injection',
        frameScoped ? '' : 'the injection is not scoped to the sender frame'
      ].filter(Boolean).join(', '));

  // P15: a CSP that is too broad lets the page inject its own scripts into a
  // content-script context, and a missing CSP means Chrome uses its default
  // which may be wider than intended. Pin the extension to its own scripts only.
  if (manifest.content_security_policy && manifest.content_security_policy.extension_pages) {
    ok('CSP present in manifest');
    const csp = manifest.content_security_policy.extension_pages;
    csp.includes('script-src') ? ok('CSP pins script-src') : fail('CSP pins script-src', csp);
    /script-src[^;]*'self'/.test(csp) ? ok('CSP scopes script-src to self') : fail('CSP scopes script-src to self', csp);
    // 'unsafe-inline' is legitimate in style-src, but never in script-src.
    !/script-src[^;]*'unsafe-inline'/.test(csp) ? ok('CSP bans unsafe-inline in script-src') : fail('CSP bans unsafe-inline in script-src', csp);
  } else {
    fail('CSP present in manifest', 'content_security_policy.extension_pages missing');
  }

  // P11: the version in manifest.json and package.json must be the same, or the
  // build step silently ships a stale label. The semver bump script (bump)
  // writes both; this gate pins the write path together.
  const pkgPath = join(ROOT, 'package.json');
  const pkgVersion = (existsSync(pkgPath) && (JSON.parse(text(pkgPath)).version)) || null;
  if (pkgVersion) {
    manifest.version === pkgVersion
      ? ok('manifest and package.json versions align')
      : fail('manifest and package.json versions align', manifest.version + ' !== ' + pkgVersion);
  } else {
    fail('package.json exists for version check');
  }

  // IMP-11: nothing tied CHANGELOG.md to the shipped version, so the file
  // carried a `## [2.0.0]` release while manifest.json and package.json said
  // 1.0.0 and every gate stayed green. Exact equality is the wrong invariant:
  // `[Unreleased]` legitimately sits above the current version while fixes
  // accumulate. The rule is one-directional - the manifest must never be
  // BEHIND the newest released heading - plus "the file reads newest first",
  // because a release appended at the bottom is what lets the drift hide.
  const changelogPath = join(ROOT, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    fail('CHANGELOG.md exists for the version check');
  } else {
    const drift = changelogVersionDrift(text(changelogPath), manifest.version);
    if (drift.released.length === 0) {
      fail('CHANGELOG.md records at least one released version');
    } else {
      !drift.manifestBehind
        ? ok('CHANGELOG.md claims no release newer than the shipped version')
        : fail('CHANGELOG.md claims no release newer than the shipped version',
          'CHANGELOG.md newest release is ' + drift.newest + ' but manifest.json ships ' + manifest.version);
      !drift.manifestAhead
        ? ok('the shipped version has a matching CHANGELOG.md release')
        : fail('the shipped version has a matching CHANGELOG.md release',
          'manifest.json ships ' + manifest.version + ' but the newest CHANGELOG.md release is '
          + drift.newest + ' - close the [Unreleased] section before bumping');
      drift.outOfOrder.length === 0
        ? ok('CHANGELOG.md is ordered newest first')
        : fail('CHANGELOG.md is ordered newest first', drift.outOfOrder.join(', '));
    }
  }

  const referenced = [];
  if (manifest.background && manifest.background.service_worker) referenced.push(manifest.background.service_worker);
  if (manifest.action && manifest.action.default_popup) referenced.push(manifest.action.default_popup);
  if (manifest.options_page) referenced.push(manifest.options_page);
  (manifest.content_scripts || []).forEach((cs) => {
    (cs.js || []).forEach((f) => referenced.push(f));
    (cs.css || []).forEach((f) => referenced.push(f));
  });
  (manifest.web_accessible_resources || []).forEach((war) => (war.resources || []).forEach((f) => referenced.push(f)));
  Object.keys(manifest.icons || {}).forEach((k) => referenced.push(manifest.icons[k]));
  if (manifest.action && manifest.action.default_icon) Object.keys(manifest.action.default_icon).forEach((k) => referenced.push(manifest.action.default_icon[k]));

  const missing = referenced.filter((rel) => !existsSync(rt(rel)));
  missing.length === 0 ? ok('all ' + referenced.length + ' referenced paths exist') : fail('all referenced paths exist', missing.join(', '));

  // P-5: the check above only proves that paths LISTED in WAR exist on disk, and
  // an added entry satisfies it by definition - so nothing protected the surface
  // itself. The router's `sender.id` gate (IMP-08) only trusts extension
  // contexts, so what a WAR entry would add is the fetchable URL, not a message
  // path; publishing
  // content/page_world_injector.js to WAR hands any page the whole MAIN-world
  // persona derivation; one `externally_connectable` match lets a listed site
  // drive the router outright. Pin all three halves: nothing may be published,
  // and the worker must not listen on the external channel. This is deliberately
  // NOT a --lint rule: it is a structural contract, and a widened surface is a
  // security change, not a style one.
  //
  // IP-20 (core half): the closed surface is now stated by ABSENCE - the key is
  // gone from manifest.json rather than present-and-empty, which is the same
  // contract with one less line that can be talked into holding something. Both
  // spellings are accepted here; a non-empty list is not, in either.
  const reach = pageReachableSurface(manifest);
  reach.declared === false || reach.resources.length === 0
    ? ok('web_accessible_resources publishes nothing')
    : fail('web_accessible_resources publishes nothing',
      'listed: ' + reach.resources.join(', ') + ' - any page could fetch it by URL');
  manifest.externally_connectable === undefined && reach.matches.length === 0
    ? ok('no externally_connectable matches')
    : fail('no externally_connectable matches',
      reach.matches.length === 0
        ? 'the key is present with an empty list - an empty allowlist is still an allowlist; drop the key'
        : 'listed: ' + reach.matches.join(', ') + ' - those sites could drive the message router');
  // Comments stripped first: a note that explains why the channel stays closed
  // is exactly the kind of line that must not trip this.
  /onMessageExternal/.test(dropComments(workerSrc))
    ? fail('the worker does not listen on the external channel',
      'background/service-worker.js registers onMessageExternal - any listed site could reach handleMessage()')
    : ok('the worker does not listen on the external channel');
  // Positive control: the same scan must still see a listener when one is there,
  // or the rule above is just a search that can no longer match (GAP-18).
  /onMessageExternal/.test(dropComments('chrome.runtime.onMessageExternal.addListener(fn);'))
    ? ok('the external-channel scan can still see a listener')
    : fail('the external-channel scan can still see a listener', 'the probe did not match');
  // The same for the manifest half: a helper that reads nothing would report an
  // empty surface on a manifest that publishes the world.
  const seededReach = pageReachableSurface({
    web_accessible_resources: [{ resources: ['content/page_world_injector.js'], matches: ['<all_urls>'] }],
    externally_connectable: { matches: ['https://example.com/*'] }
  });
  const absentReach = pageReachableSurface({});
  const emptyReach = pageReachableSurface({ web_accessible_resources: [] });
  // IP-20: the scan must report a published file, and must read BOTH closed
  // spellings - the key absent and the key present-and-empty - as closed.
  seededReach.resources.length === 1 && seededReach.matches.length === 1 &&
    absentReach.declared === false && absentReach.resources.length === 0 &&
    emptyReach.declared === true && emptyReach.resources.length === 0
    ? ok('the page-reachable surface scan still sees a published file')
    : fail('the page-reachable surface scan still sees a published file',
      'seeded manifest read ' + seededReach.resources.length + ' resources and ' + seededReach.matches.length + ' matches');

  // _locales is a manifest-referenced directory that the generic path check
  // above cannot see: it is loaded by convention, not by an explicit path.
  if (manifest.default_locale) {
    existsSync(join(ROOT, '_locales', manifest.default_locale, 'messages.json'))
      ? ok('default locale catalog is referenced correctly')
      : fail('default locale catalog is referenced correctly', manifest.default_locale);
  }

  const isolated = (manifest.content_scripts || []).filter((cs) => cs.world === 'ISOLATED')[0];
  if (!isolated) {
    fail('ISOLATED content script present');
  } else {
    const js = isolated.js || [];
    const bootIdx = js.indexOf('content/bootstrap.js');
    const mainIdx = js.indexOf('content/content_main.js');
    const hooks = js.map((f, i) => (f.indexOf('content/hooks_') === 0 ? i : -1)).filter((i) => i >= 0);
    bootIdx > 0 && hooks.every((i) => i < bootIdx) ? ok('hooks load before bootstrap.js') : fail('hooks load before bootstrap.js');
    mainIdx > bootIdx ? ok('content_main.js loads last') : fail('content_main.js loads last');

    // P0 1.2/1.3: the debug self-test reads globalThis.ssTestFingerprint, which
    // only content/test_fingerprint.js defines. The file used to be listed here,
    // so ~280 lines that build canvases and AudioContexts were parsed and
    // executed at document_start in EVERY frame (IMP-52). It is loaded on demand
    // by the Diagnostics pane instead, so the manifest must NOT list it and the
    // Options page must be the thing that injects it.
    const testIdx = js.indexOf('content/test_fingerprint.js');
    const injectsSampler = text(rt('options/options.js')).indexOf("files: ['content/test_fingerprint.js']") !== -1;
    testIdx === -1 && injectsSampler
      ? ok('test_fingerprint.js loads on demand, not at document_start')
      : fail('test_fingerprint.js loads on demand, not at document_start',
        (testIdx === -1 ? '' : 'still listed at ' + testIdx) +
        (injectsSampler ? '' : 'options does not inject it'));

    // Architecture §4: core/config.js builds its defaults from the schema, so
    // the schema has to be loaded first. Leaving it out silently gave every
    // content script an empty default config (all protection at 0).
    const schemaIdx = js.indexOf('core/config-schema.js');
    const cfgIdx = js.indexOf('core/config.js');
    schemaIdx >= 0 && cfgIdx >= 0 && schemaIdx < cfgIdx
      ? ok('config-schema.js loads before config.js')
      : fail('config-schema.js loads before config.js', 'schema=' + schemaIdx + ' config=' + cfgIdx);
  }
}

// SHAPE-32: sanitizeConfig() is the MAIN-world whitelist, and nothing compared
// it with what the injector actually reads. A toggle added to the schema, the
// Options page and the injector - but not to CONFIG_BOOLEAN_KEYS - passed every
// gate and did exactly nothing in the page while the popup counted it as
// protected. Every literal `config.<key>` read is now checked against the
// whitelist that gates it.
{
  const injectorRel = 'content/page_world_injector.js';
  if (!existsSync(rt(injectorRel))) {
    fail('the MAIN-world config whitelist covers every key the injector reads');
  } else {
    const code = dropComments(text(rt(injectorRel)));
    const literalsOf = (name) => {
      const m = new RegExp(name + '\\s*=\\s*\\[([\\s\\S]*?)\\]').exec(code);
      return m ? (m[1].match(/'([^']+)'/g) || []).map((x) => x.slice(1, -1)) : [];
    };
    const objectLiteralOf = (name) => {
      const m = new RegExp(name + '\\s*=\\s*\\{([\\s\\S]*?)\\n  \\};').exec(code);
      return m ? m[1] : '';
    };
    const booleanKeys = new Set(literalsOf('CONFIG_BOOLEAN_KEYS'));
    // IMP-81: the opt-in list is a second whitelist, not an exemption - a read it
    // names really is copied by sanitizeConfig, so it must count as covered.
    const optInKeys = literalsOf('CONFIG_OPT_IN_BOOLEAN_KEYS');
    const personaKeys = new Set(literalsOf('PERSONA_MODES'));
    const groupNames = new Set(literalsOf('CONFIG_GROUP_KEYS'));
    const boundsKeys = (objectLiteralOf('CONFIG_BOUNDS').match(/^\s{4}([a-zA-Z0-9_]+)\s*:/gm) || [])
      .map((line) => line.trim().replace(':', ''));
    const groupSubKeys = {};
    ['CONFIG_GROUP_BOOLEAN_KEYS', 'CONFIG_GROUP_STRING_KEYS'].forEach((name) => {
      const body = objectLiteralOf(name);
      (body.match(/(\w+)\s*:\s*\[([^\]]*)\]/g) || []).forEach((row) => {
        const parsed = /(\w+)\s*:\s*\[([^\]]*)\]/.exec(row);
        const subs = (parsed[2].match(/'([^']+)'/g) || []).map((x) => x.slice(1, -1));
        groupSubKeys[parsed[1]] = (groupSubKeys[parsed[1]] || []).concat(subs);
      });
    });
    (objectLiteralOf('CONFIG_GROUP_BOUNDS').match(/([a-zA-Z0-9_]+)\s*:\s*\{([^}]*)\}/g) || []).forEach((row) => {
      const parsed = /([a-zA-Z0-9_]+)\s*:\s*\{([^}]*)\}/.exec(row);
      groupSubKeys[parsed[1]] = (groupSubKeys[parsed[1]] || [])
        .concat((parsed[2].match(/([a-zA-Z0-9_]+)\s*:/g) || []).map((x) => x.replace(/\s*:$/, '')));
    });
    const topReads = new Set();
    const groupReads = new Set();
    const readRe = /config\.([a-zA-Z0-9_]+)(?:\.([a-zA-Z0-9_]+))?/g;
    let rm;
    while ((rm = readRe.exec(code)) !== null) {
      const key = rm[1];
      const sub = rm[2];
      if (groupNames.has(key)) {
        if (sub) groupReads.add(key + '.' + sub);
        continue;
      }
      if (sub) topReads.add(key + '.' + sub);
      else topReads.add(key);
    }
    const unlisted = unlistedConfigReads(
      { top: Array.from(topReads), groups: Array.from(groupReads) },
      { booleanKeys: Array.from(booleanKeys), boundsKeys: boundsKeys, personaKeys: Array.from(personaKeys), optInKeys: optInKeys, groupSubKeys: groupSubKeys }
    );
    booleanKeys.size > 20 && boundsKeys.length > 0 && groupNames.size > 0 &&
      unlisted.top.length === 0 && unlisted.groups.length === 0
      ? ok('the MAIN-world whitelist covers every config key the injector reads')
      : fail('the MAIN-world whitelist covers every config key the injector reads',
        unlisted.top.concat(unlisted.groups).join(', ') || 'the whitelist itself was not parsed');
    // IMP-81: positive control for the opt-in half of that whitelist. The same
    // read is reported when no list names it and accepted when the opt-in list
    // does, so a filter that ignores `optInKeys` fails its own control instead
    // of passing as a filter that found nothing.
    const optInCovered = unlistedConfigReads(
      { top: ['blockServiceWorkers'], groups: [] },
      { booleanKeys: ['enableCanvasNoise'], boundsKeys: [], personaKeys: [], optInKeys: ['blockServiceWorkers'], groupSubKeys: {} }
    );
    const optInUncovered = unlistedConfigReads(
      { top: ['blockServiceWorkers'], groups: [] },
      { booleanKeys: ['enableCanvasNoise'], boundsKeys: [], personaKeys: [], optInKeys: [], groupSubKeys: {} }
    );
    optInCovered.top.length === 0 && optInUncovered.top.join(',') === 'blockServiceWorkers'
      ? ok('the whitelist check accepts a read the opt-in list names')
      : fail('the whitelist check accepts a read the opt-in list names',
        JSON.stringify({ covered: optInCovered, uncovered: optInUncovered }));
    // Positive control: the same filter runs on a read the whitelist does not
    // name and on two it does, so a stubbed filter fails its own control
    // (GAP-18 - the control used to compare two literals and stayed green even
    // when the gate body returned nothing).
    const seededUnlisted = unlistedConfigReads(
      { top: ['enableSpeechProtection'], groups: [] },
      { booleanKeys: ['enableCanvasNoise'], boundsKeys: [], personaKeys: ['balanced'], groupSubKeys: {} }
    );
    const seededCovered = unlistedConfigReads(
      { top: ['enableCanvasNoise'], groups: ['webrtc.mode'] },
      { booleanKeys: ['enableCanvasNoise'], boundsKeys: [], personaKeys: ['balanced'], groupSubKeys: { webrtc: ['mode'] } }
    );
    seededUnlisted.top.length === 1 && seededUnlisted.top[0] === 'enableSpeechProtection' &&
      seededCovered.top.length === 0 && seededCovered.groups.length === 0
      ? ok('the whitelist check reports a read the whitelist does not name')
      : fail('the whitelist check reports a read the whitelist does not name',
        JSON.stringify({ unlisted: seededUnlisted, covered: seededCovered }));

    // P-6: the check above proves the whitelist covers what the injector READS.
    // The opposite direction was the silent hazard: a boolean added to
    // core/config-schema.js and not to CONFIG_BOOLEAN_KEYS is dropped by
    // sanitizeConfig, the completeness loop then refuses the whole payload, and
    // the MAIN world installs nothing while HOOK_STATUS stays clean and the
    // popup still says the origin is protected. MAIN has to keep the
    // authoritative list (see the comment there), so the schema is compared
    // against it here and a new key fails the build until it is either copied or
    // declared non-page with a reason.
    const schemaDefaults = (function () {
      try {
        const sandbox: any = { chrome: undefined };
        sandbox.globalThis = sandbox;
        vm.createContext(sandbox);
        vm.runInContext(text(rt('core/config-schema.js')), sandbox,
          { filename: 'core/config-schema.js' });
        const declared = sandbox.ssConfigSchema && sandbox.ssConfigSchema.defaults;
        return declared && typeof declared === 'object' ? declared : null;
      } catch (_) {
        return null;
      }
    })();
    const schemaBooleans = schemaDefaults
      ? Object.keys(schemaDefaults).filter((k) => typeof schemaDefaults[k] === 'boolean')
      : [];
    const missingInMain = unhandledSchemaBooleans(schemaBooleans, Array.from(booleanKeys).concat(optInKeys), Object.keys(NON_PAGE_BOOLEAN_KEYS));
    // IMP-83: the same "exemption outlives the key" question, asked of both
    // exemption lists in this file. `staleExemptionsIn` is shared with the
    // ADVANCED_ONLY check below so the two cannot drift apart.
    const staleExemptions = staleExemptionsIn(
      Object.keys(NON_PAGE_BOOLEAN_KEYS), schemaBooleans);
    schemaBooleans.length > 20 && missingInMain.length === 0 && staleExemptions.length === 0
      ? ok('every schema boolean is a MAIN-world whitelist entry or a declared non-page key')
      : fail('every schema boolean is a MAIN-world whitelist entry or a declared non-page key',
        (missingInMain.length ? 'unhandled: ' + missingInMain.join(', ') + ' ' : '') +
        (staleExemptions.length ? 'stale exemption: ' + staleExemptions.join(', ') : '') ||
        'the schema was not loaded');
    // IMP-81: the opt-in list is a whitelist, so it is held to the schema the
    // same way CONFIG_BOOLEAN_KEYS is - and to one rule the required list does
    // not have: the two must be DISJOINT. A key in both would be simultaneously
    // required by the completeness loop and optional, which is a contradiction
    // no comment can resolve.
    const optInOverlap = optInKeys.filter((key) => booleanKeys.has(key));
    const undeclaredOptIn = optInKeys.filter((key) => schemaBooleans.indexOf(key) === -1);
    optInKeys.length > 0 && schemaBooleans.length > 0 &&
      optInOverlap.length === 0 && undeclaredOptIn.length === 0
      ? ok('every opt-in MAIN-world boolean is a schema key and not a required one')
      : fail('every opt-in MAIN-world boolean is a schema key and not a required one',
        (optInOverlap.length ? 'in both lists: ' + optInOverlap.join(', ') + ' ' : '') +
        (undeclaredOptIn.length ? 'not in the schema: ' + undeclaredOptIn.join(', ') + ' ' : '') +
        (optInKeys.length === 0 ? 'CONFIG_OPT_IN_BOOLEAN_KEYS did not parse' : '') ||
        'the schema was not loaded');
    // Positive control (GAP-18): the same function, run on a key neither list
    // declares and on one each list covers, so a filter that returns nothing
    // cannot pass as a filter that found nothing.
    const controlUnhandled = unhandledSchemaBooleans(
      ['enableCanvasNoise', 'clearSiteDataOnRotation'], ['enableCanvasNoise'], ['clearSiteDataOnRotation']);
    const controlClean = unhandledSchemaBooleans(
      ['enableCanvasNoise', 'clearSiteDataOnRotation'], ['enableCanvasNoise', 'debug'], ['clearSiteDataOnRotation']);
    controlUnhandled.length === 0 && controlClean.length === 0 &&
      unhandledSchemaBooleans(['aBrandNewToggle'], ['debug'], ['syncConfig']).join(',') === 'aBrandNewToggle'
      ? ok('the schema drift check reports a boolean neither list declares')
      : fail('the schema drift check reports a boolean neither list declares',
        JSON.stringify({ controlUnhandled: controlUnhandled, controlClean: controlClean }));
  }
}

section('hook coverage');
// IP-70: the three floors in this file (hook files, ISOLATED runtime files,
// sent message types) were bare literals inline in a boolean, so the number a
// reader had to trust was invisible and its reason was unstated. Each one is a
// named constant here with the reason it holds: the floor is not the contract -
// the set comparison beside it is - it is the guard against the SCAN silently
// seeing nothing, which a set comparison over an empty list cannot report.
//
// 14 = the protected surfaces content/hooks_*.ts held when the floor was set.
// A drop means a hook file was deleted or the walk stopped reading content/;
// either way the manifest comparison below would otherwise pass on a shorter
// list and the gate would report fewer protected surfaces without saying so.
const MIN_HOOK_FILES = 14;
// 20 = the ISOLATED runtime files (core/ + content/, minus the MAIN-world
// entries and the on-demand sampler) at the same time. A drop means the walk
// stopped descending into a runtime directory.
const MIN_ISOLATED_SCRIPTS = 20;
// 13 = the distinct `type: 'X'` senders across the runtime. A drop means the
// sender scan stopped reading one of the controllers.
const MIN_SENT_MESSAGE_TYPES = 13;
// GATE-01: the hook list is derived from the FILESYSTEM, not from the manifest.
// Deriving it from the manifest made the gate blind to its own subject: the
// previous section proves the listed files exist, so a hook file that nobody
// listed was simply never examined, and `content/hooks_webgpu.js` on disk with
// no manifest entry left every check green while the surface never installed.
{
  const hooksDir = join(ROOT, 'content');
  const onDisk = existsSync(hooksDir)? hookIdsFromFiles(readdirSync(hooksDir)) : [];
  const isolatedScripts = manifest && (manifest.content_scripts || []).filter((cs) => cs.world === 'ISOLATED')[0];
  const listedHooks = hookIdsFromManifest(isolatedScripts ? isolatedScripts.js : []);
  const hookDiff = hookSetDiff(onDisk, listedHooks);
  onDisk.length >= MIN_HOOK_FILES && hookDiff.missing.length === 0 && hookDiff.extra.length === 0
    ? ok('manifest.json loads every one of the ' + onDisk.length + ' hook files on disk')
    : fail('manifest.json loads every one of the ' + onDisk.length + ' hook files on disk',
      [
        hookDiff.missing.length > 0 ? 'on disk, not in content_scripts[0].js: ' + hookDiff.missing.join(', ') : '',
        hookDiff.extra.length > 0 ? 'in content_scripts[0].js, no file on disk: ' + hookDiff.extra.join(', ') : ''
      ].filter(Boolean).join(' | ') || 'no hooks_*.js found in content/');
  // A hook listed twice would install twice (the ssStealth guard makes that a
  // no-op, so the duplicate is invisible) and skew every count derived from the
  // list. Set equality above cannot see a duplicate, so check it directly.
  const duplicatedHooks = listedHooks.filter((id, i) => listedHooks.indexOf(id) !== i);
  duplicatedHooks.length === 0
    ? ok('no hook is listed twice in content_scripts[0].js')
    : fail('no hook is listed twice in content_scripts[0].js', duplicatedHooks.join(', '));
  // Positive control: the diff has to report a hook that only exists on disk,
  // and a manifest entry with no file, or a broken comparison reads as "clean".
  const seededDisk = hookSetDiff(['canvas', 'webgpu'], ['canvas']);
  const seededManifest = hookSetDiff(['canvas'], ['canvas', 'webgpu']);
  seededDisk.missing.indexOf('webgpu') !== -1 && seededManifest.extra.indexOf('webgpu') !== -1 &&
    hookSetDiff(['canvas'], ['canvas']).missing.length === 0
    ? ok('the hook set comparison catches a file with no manifest entry')
    : fail('the hook set comparison catches a file with no manifest entry',
      JSON.stringify({ missing: seededDisk.missing, extra: seededManifest.extra }));
}

// SHAPE-31: the manifest->disk direction above only proves listed files exist.
// The reverse direction was enforced for `hooks_*` alone, so `core/persona.js`,
// `core/timing.js`, `content/bootstrap.js`, `content/stats_tracker.js`,
// `content/content_main.js` and `content/test_fingerprint.js` could be dead on
// disk and every check stayed green - and this class of bug has shipped here
// once already (test_fingerprint.js was never listed, so the sampler was always
// undefined). The expected ISOLATED list is now derived from the filesystem.
{
  const mainWorldFiles = [];
  (manifest && manifest.content_scripts ? manifest.content_scripts : [])
    .filter((cs) => cs.world === 'MAIN')
    .forEach((cs) => (cs.js || []).forEach((f) => mainWorldFiles.push(f)));
  const expectedIsolated = [];
  ['core', 'content'].forEach((dir) => {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) return;
    readdirSync(abs).sort().forEach((entry) => {
      // The sources are `.ts`; the manifest loads the compiled `.js`, so the
      // comparison is between the emitted path and the listed path.
      if (!entry.endsWith('.ts') || entry.endsWith('.d.ts')) return;
      const rel = toJs(dir + '/' + entry);
      if (mainWorldFiles.indexOf(rel) !== -1) return;
      // IMP-52: the sampler is injected on demand by the Diagnostics pane, so
      // its absence from the manifest is the intended state, not a dead file.
      if (rel === 'content/test_fingerprint.js') return;
      expectedIsolated.push(rel);
    });
  });
  const isolatedScript = (manifest && manifest.content_scripts ? manifest.content_scripts : [])
    .filter((cs) => cs.world === 'ISOLATED')[0];
  const listedIsolated = isolatedScript ? (isolatedScript.js || []).slice() : [];
  const coverage = manifestCoverageDiff(expectedIsolated, listedIsolated, mainWorldFiles);
  const unlisted = coverage.unlisted;
  const phantom = coverage.phantom;
  expectedIsolated.length >= MIN_ISOLATED_SCRIPTS && unlisted.length === 0 && phantom.length === 0
    ? ok('manifest.json loads every ISOLATED runtime file on disk (' + expectedIsolated.length + ')')
    : fail('manifest.json loads every ISOLATED runtime file on disk (' + expectedIsolated.length + ')',
      [unlisted.length > 0 ? 'on disk, not listed: ' + unlisted.join(', ') : '',
        phantom.length > 0 ? 'listed, no file: ' + phantom.join(', ') : ''].filter(Boolean).join(' | '));
  // Positive control: the same derivation must report a file that only exists on
  // disk and a manifest entry with no file behind it, and must NOT report a
  // MAIN-world file it is told to expect (GAP-18: run the helper, do not compare
  // two literals - a stubbed helper has to fail its own control).
  const seededCoverage = manifestCoverageDiff(
    ['core/hash.js', 'core/scoring.js'],
    ['core/hash.js', 'page_world_injector.js'],
    ['page_world_injector.js']
  );
  seededCoverage.unlisted.join() === 'core/scoring.js' && seededCoverage.phantom.length === 0 &&
    manifestCoverageDiff(['core/hash.js'], ['core/hash.js'], []).phantom.length === 0
    ? ok('the reverse-coverage check catches a file no manifest entry loads')
    : fail('the reverse-coverage check catches a file no manifest entry loads',
      JSON.stringify(seededCoverage));
}

section('localization');
// A manifest that uses __MSG_*__ without a matching catalog loads as a broken
// extension, and Chrome silently falls back to the raw placeholder string.
if (manifest && manifest.default_locale) {
  const messagesPath = join(ROOT, '_locales', manifest.default_locale, 'messages.json');
  if (!existsSync(messagesPath)) {
    fail('default locale catalog exists', '_locales/' + manifest.default_locale + '/messages.json');
  } else {
    let catalog = null;
    try { catalog = JSON.parse(text(messagesPath)); ok('default locale catalog parses as JSON'); }
    catch (err) { fail('default locale catalog parses as JSON', err.message); }
    if (catalog) {
      // P2 7.4: the scan used to look only at manifest.name / short_name /
      // description, so `action.default_title: "__MSG_appName__"` - and any
      // placeholder in the popup/options markup - slipped through. A missing
      // catalog entry there renders the raw __MSG_*__ token in the toolbar
      // tooltip, which every other check happily passed. Collect every
      // placeholder from the manifest, the popup/options markup and their
      // controllers instead of enumerating three fields by hand.
      const PLACEHOLDER_G = /__MSG_([A-Za-z0-9_]+)__/g;
      const placeholderSources = [text(manifestPath)];
      ['popup', 'options'].forEach((dir) => {
        const abs = rt(dir);
        if (!existsSync(abs)) return;
        readdirSync(abs).forEach((entry) => {
          const full = join(abs, entry);
          if (!statSync(full).isFile()) return;
          if (['.html', '.js', '.css'].indexOf(extname(full)) === -1) return;
          placeholderSources.push(text(full));
        });
      });
      const placeholders = [];
      const seenPlaceholder = new Set();
      placeholderSources.forEach((src) => {
        let m;
        PLACEHOLDER_G.lastIndex = 0;
        while ((m = PLACEHOLDER_G.exec(src)) !== null) {
          if (seenPlaceholder.has(m[1])) continue;
          seenPlaceholder.add(m[1]);
          placeholders.push(m[1]);
        }
      });
      const missingMsgs = placeholders.filter((k) => !catalog[k] || typeof catalog[k].message !== 'string');
      missingMsgs.length === 0
        ? ok('every __MSG_*__ placeholder resolves in the catalog')
        : fail('every __MSG_*__ placeholder resolves in the catalog', missingMsgs.join(', '));

      // P2 (i18n drift): nothing compared the shipped locales with each other,
      // so a key added to _locales/en/ but not _locales/vi/ shipped a catalog
      // that silently renders the raw __MSG_*__ placeholder in that language.
      const localeDirs = readdirSync(join(ROOT, '_locales'))
        .filter((d) => statSync(join(ROOT, '_locales', d)).isDirectory());
      const localeKeys = {};
      localeDirs.forEach((d) => {
        const p = join(ROOT, '_locales', d, 'messages.json');
        if (!existsSync(p)) { localeKeys[d] = null; return; }
        try { localeKeys[d] = Object.keys(JSON.parse(text(p))).sort(); }
        catch (_) { localeKeys[d] = null; }
      });
      const unreadable = localeDirs.filter((d) => localeKeys[d] === null);
      unreadable.length === 0
        ? ok('every _locales/<locale>/messages.json parses')
        : fail('every _locales/<locale>/messages.json parses', unreadable.join(', '));
      const baseKeys = localeKeys[manifest.default_locale] || [];
      const drifted = localeDirs.filter((d) => {
        const keys = localeKeys[d] || [];
        return keys.length !== baseKeys.length || keys.some((k, i) => k !== baseKeys[i]);
      });
      drifted.length === 0
        ? ok('all locale catalogs define the same keys')
        : fail('all locale catalogs define the same keys', drifted.join(', '));

      // P2 7.4: Chrome caps the manifest description at 132 characters, and the
      // localized string is what actually ships. A catalog entry that is over
      // the cap is rejected by the Web Store at upload time, not at load time,
      // so nothing local caught it.
      const tooLongDesc = [];
      localeDirs.forEach((d) => {
        const p = join(ROOT, '_locales', d, 'messages.json');
        if (!existsSync(p)) return;
        try {
          const c = JSON.parse(text(p));
          const msg = c.appDescription && c.appDescription.message;
          if (typeof msg === 'string' && msg.length > 132) tooLongDesc.push(d + '=' + msg.length);
        } catch (_) { /* parse failure already reported above */ }
      });
      tooLongDesc.length === 0
        ? ok('appDescription fits the 132-character store limit')
        : fail('appDescription fits the 132-character store limit', tooLongDesc.join(', '));
    }
  }
}

// The manifest declares the oldest Chrome the hooks may run on. A missing or
// malformed value silently means "any Chrome", which is how storage.session and
// the other APIs the hooks rely on could ship against a browser that lacks them.
if (manifest) {
  const mcv = String(manifest.minimum_chrome_version || '');
  /^[0-9]+$/.test(mcv) && Number(mcv) >= 114
    ? ok('minimum_chrome_version pins a supported floor')
    : fail('minimum_chrome_version pins a supported floor', mcv || '(missing)');
}

section('config single source of truth');
// The defaults used to be copy-pasted into popup.js and options.js; a drifted
// copy is what made the Options switches disagree with the hooks. Both pages
// now read globalThis.ssFlatDefaults from core/config-schema.js, and each HTML
// entry has to load that file before its controller.
const controllers = [
  ['popup/popup.html', 'popup/popup.js'],
  ['options/options.html', 'options/options.js']
];
const badDefaults = [];
const badOrder = [];
controllers.forEach(([htmlRel, jsRel]) => {
  const js = text(rt(jsRel));
  if (!js.includes('globalThis.ssFlatDefaults')) badDefaults.push(jsRel);
  if (/const\s+DEFAULTS\s*=\s*\{/.test(js)) badDefaults.push(jsRel + ' (inline literal)');
  const html = text(rt(htmlRel));
  const schemaAt = html.indexOf('../core/config-schema.js');
  const ctrlAt = html.indexOf(jsRel.split('/')[1]);
  if (schemaAt < 0 || ctrlAt < 0 || schemaAt > ctrlAt) badOrder.push(htmlRel);
});
badDefaults.length === 0
  ? ok('popup/options derive DEFAULTS from the shared schema')
  : fail('popup/options derive DEFAULTS from the shared schema', badDefaults.join(', '));
badOrder.length === 0
  ? ok('popup/options load config-schema.js first')
  : fail('popup/options load config-schema.js first', badOrder.join(', '));

section('MAIN-world init handshake');
// Security §3: the MAIN-world injector is fed config and seed over
// window.postMessage, a channel page script can read AND post to. There is no
// per-load secret here - this section pins what actually keeps the channel
// honest: a protocol tag, a validating one-shot latch and a config whitelist.
//
// C4: the previous version of this section accepted EITHER a full nonce
// handshake OR no nonce at all (`noncePresent || nonceAbsent`), which is how the
// docs kept describing a handshake the code never had. The checks below name the
// real design, so documentation and code fail together.
const injectorSrc = text(rt('content/page_world_injector.js'));

const injectorCode = stripJsComments(injectorSrc);

([['injector', injectorCode], ['bootstrap', stripJsComments(bootstrapSrc)]].every(
  ([, src]) => !src.includes('SS_PAGE_WORLD_READY') &&
    !src.includes('SS_PAGE_WORLD_HELLO') &&
    !src.includes('ssPageWorldNonce')
))
  ? ok('no phantom nonce handshake in the runtime')
  : fail('no phantom nonce handshake in the runtime',
    'SS_PAGE_WORLD_READY / SS_PAGE_WORLD_HELLO is back without an implementation');

// BUG-16: the origin half used to be a strict `event.origin !== location.origin`.
// An opaque-origin document reports `location.origin === 'null'` while a
// self-post arrives with the inherited origin, so the strict form rejected the
// genuine handshake and installed nothing in those frames. The sender must still
// be this same window, and the accepted set is still built from the document's
// own origin (`acceptedOrigins`) rather than being dropped altogether - a page
// cannot post from another window into this realm.
const originGuardOk =
  injectorCode.includes('event.source !== window') &&
  injectorCode.includes('acceptedOrigins.indexOf(event.origin) === -1') &&
  injectorCode.includes('const acceptedOrigins') &&
  /list\.push\(location\.origin\)|const list = \[location\.origin\]/.test(injectorCode);
originGuardOk
  ? ok('injector only accepts same-window messages from its own origin set')
  : fail('injector only accepts same-window messages from its own origin set', 'message source/origin is not checked');

injectorCode.includes("event.data.protocol !== 1") && bootstrapSrc.includes('protocol: 1')
  ? ok('init payload is protocol-tagged on both sides')
  : fail('init payload is protocol-tagged on both sides', 'protocol tag missing or mismatched');

// The latch must be flipped AFTER sanitizeConfig() and the seed check, else a
// malformed first message locks out the genuine one (P0 1.6).
// IMP-16: the payload arrives on the transferred port, so the sanitize call
// reads `data.config` rather than `event.data.config`.
const latchAt = injectorCode.indexOf('ssInitialized = true;');
const sanitizeAt = injectorCode.indexOf('sanitizeConfig(data.config)');
latchAt > sanitizeAt && sanitizeAt !== -1
  ? ok('the one-shot latch flips only after the payload validates')
  : fail('the one-shot latch flips only after the payload validates', 'ssInitialized is set before validation');

injectorCode.includes('function sanitizeConfig') && injectorCode.includes('CONFIG_GROUP_BOUNDS')
  ? ok('the init payload is whitelisted, not merged')
  : fail('the init payload is whitelisted, not merged', 'sanitizeConfig/CONFIG_GROUP_BOUNDS missing');

// A one-shot listener consumed the bootstrap message and silently uninstalled
// every MAIN-world hook (P0 1.6), so both static guards stay.
(!/addEventListener\s*\(\s*['"]message['"]\s*,[^\n]*once\s*:\s*true/.test(injectorCode) &&
  !/removeEventListener\s*\(\s*['"]message['"]/.test(injectorCode))
  ? ok('injector keeps its message listener attached across messages')
  : fail('injector keeps its message listener attached across messages',
    'the listener is one-shot or gets removed');

section('docs match code');
// C4: prose is not testable, so the two claims most likely to rot are pinned:
// no document may describe the nonce handshake, and every line count published
// in ARCHITECTURE.md §10 must equal the real file length.
const docFiles = ['README.md', 'ARCHITECTURE.md', 'SECURITY.md', 'PRIVACY.md', 'CONTRIBUTING.md', 'AGENTS.md'];
// A document may MENTION the retired names as long as it says they are gone
// (that is the useful part of the correction), so a hit only counts as drift
// when the surrounding lines do not carry a negation.
const PHANTOM = /SS_PAGE_WORLD_READY|SS_PAGE_WORLD_HELLO|ssPageWorldNonce/;
const NEGATED = /no such|never|not implemented|does not|doesn't|phantom|removed|retired/;
const docDrift = docFiles.filter((name) => {
  const lines = text(join(ROOT, name)).split(String.fromCharCode(10));
  return lines.some((line, i) => {
    if (!PHANTOM.test(line)) return false;
    const window = lines.slice(Math.max(0, i - 2), i + 3).join(' ').toLowerCase();
    return !NEGATED.test(window);
  });
});
docDrift.length === 0
  ? ok('no document claims a nonce handshake')
  : fail('no document claims a nonce handshake', docDrift.join(', '));

// IMP-16: prose that describes a design which no longer exists. Each row is a
// claim the audit found false; the corrected wording is deliberately not pinned
// (prose churns), only the false claim is banned. One command table said
// `pnpm test` was an alias for verify, the router was documented as a switch,
// and the test strategy claimed there were no gaps - all three survived several
// rounds because nothing read the docs.
const DOC_FILES = docFiles.concat(['BUILD.md']);
const STALE_DOC_CLAIMS: Array<[string, RegExp]> = [
  ['`pnpm test` is described as an alias for verify', /alias for `?pnpm run verify`?|alias for verify/i],
  ['the message router is described as a switch', /`switch` on/i],
  ['the testing strategy claims there are no gaps', /\*\*Gaps:\*\*\s*None/i],
  ['a document calls verify the only automated gate', /only automated gate/i],
  ['a document calls dist\/ a committed copy', /committed copy of the runtime/i],
  // GATE-05: BUILD.md claimed there was nothing to install while CI installs the
  // devDependencies that ESLint, Prettier and Playwright need. The ban has to
  // match every phrasing of that claim ("nothing to install", "nothing to run
  // pnpm install", "no dependencies to install"), not just one spelling.
  ['a document claims there is nothing to install', /nothing to (?:run )?`?pnpm install|nothing to (?:be )?install|no (?:runtime )?dependencies to (?:install|add)/i],
  // GATE-14: SECURITY.md said everything lives in storage.local and then listed
  // a session key two lines later.
  ['a document claims every stored key lives in storage.local', /everything it stores lives in `?chrome\.storage\.local`?/i],
  // SHAPE-30: PRIVACY.md carried the same claim in the third person
  // ("Everything is kept in `chrome.storage.local`") while listing a session key
  // in the same table.
  ['a document claims everything is kept in storage.local', /everything is kept in `?chrome\.storage\.local`?/i],
  // GATE-13: ss_site_settings is read and written through chrome.storage.local
  // by every reader; the architecture diagram filed it under session.
  ['a document files ss_site_settings under storage.session', /ss_site_settings[^\n]{0,80}(?:storage\.)?session|(?:storage\.)?session[^\n]{0,80}ss_site_settings/i],
  // The permission list is a manifest fact. A count in prose is wrong the day a
  // permission is added or removed (it said five while the manifest had six).
  ['a document hard-codes the number of permissions or content scripts', /\b(?:\d+|two|three|four|five|six|seven)\s+(?:permissions|content scripts)\b/i],
  // PROP-36: the README and AGENTS.md both opened by enumerating thirteen
  // surfaces while the protected-surface table carried nineteen rows, so the
  // first sentence a reader saw was already wrong. The list lives in the table,
  // which a gate compares against the manifest.
  ['a document enumerates the protected surfaces in prose', /\bCanvas, WebGL, Audio\b/],
  // PROP-39: the switch is labelled "Debug logging" in Settings; the README
  // pointed at a "Debug mode" that does not exist, so following the docs found
  // nothing.
  ['a document calls the debug switch "Debug mode"', /Debug mode\b/i]
];
const staleDocHits = [];
STALE_DOC_CLAIMS.forEach(([label, re]) => {
  DOC_FILES.forEach((name) => {
    if (!existsSync(join(ROOT, name))) return;
    // IMPROVEMENTS-T3: the bans used to be matched one line at a time, so a
    // claim that merely WRAPPED (`Canvas, WebGL,\nAudio`) slipped past every
    // row - which is how SECURITY.md kept the prose list this table exists to
    // remove. The whole document is matched, so wrapping is not an evasion.
    if (re.test(text(join(ROOT, name)))) staleDocHits.push(label + ' (' + name + ')');
  });
});
// Positive control: every ban has to flag a seeded claim, otherwise a broken
// regex reads as "every document is correct" and the row is decoration. One
// probe per row keeps the whole table honest instead of only the first entry.
const STALE_PROBES = [
  'pnpm test       # alias for verify',
  'the router is a `switch` on message.type',
  '**Gaps:** None',
  'verify is the only automated gate',
  'dist/ is a committed copy of the runtime',
  'There is nothing to `pnpm install`.',
  'Everything it stores lives in `chrome.storage.local`:',
  'Everything is kept in `chrome.storage.local`, which never leaves your device:',
  'chrome.storage.session holds `ss_site_settings`',
  'manifest.json - MV3 manifest, 5 permissions, 2 content scripts',
  'applies per-origin noise to the APIs fingerprinters read - Canvas, WebGL, Audio, WebRTC',
  // IMPROVEMENTS-T3: the same claim, wrapped the way SECURITY.md wrapped it. A
  // probe that spans a newline is the only thing that keeps the ban honest now
  // that the scan is whole-document rather than per-line.
  'applies per-origin noise to the APIs fingerprinters read - Canvas, WebGL,' + String.fromCharCode(10) + 'Audio, WebRTC',
  'Enable verbose logging in Settings - Advanced - Debug mode.'
];
const unprobedClaims = STALE_DOC_CLAIMS.filter(([, re]) => !STALE_PROBES.some((probe) => re.test(probe)));
unprobedClaims.length === 0 && staleDocHits.length === 0
  ? ok('no document repeats a corrected claim')
  : fail('no document repeats a corrected claim',
    staleDocHits.length > 0
      ? staleDocHits.join(', ')
      : 'no seeded probe matched: ' + unprobedClaims.map(([label]) => label).join(', '));
// The correction must also be present, not merely absent: "nothing says the
// wrong thing" is satisfied by a document set that says nothing at all.
const unitTestWording = ['CONTRIBUTING.md', 'BUILD.md'].filter((name) => /core unit tests/i.test(text(join(ROOT, name))));
unitTestWording.length === 2
  ? ok('the docs state what `pnpm test` actually runs')
  : fail('the docs state what `pnpm test` actually runs', unitTestWording.join(', ') || 'no doc mentions the unit tests');
// tests/e2e/fixtures.ts resolves ../../dist, so a browser test on a clean clone
// cannot start until the build has run. Nothing said so, and the result was a
// 30-second launch timeout instead of a fixable message.
const e2eBuildNote = ['CONTRIBUTING.md', 'BUILD.md'].filter((name) => /build\.ts/.test(text(join(ROOT, name))) && /test:e2e/.test(text(join(ROOT, name))));
e2eBuildNote.length === 2
  ? ok('the docs say the browser tests need a build first')
  : fail('the docs say the browser tests need a build first', e2eBuildNote.join(', ') || 'no doc pairs test:e2e with the build');

// SHAPE-28: the Prettier gate was vacuous. `.prettierignore` excluded whole
// directories and then "re-included" three files with `!` lines - gitignore
// semantics, where a file cannot be re-included once its parent directory is
// excluded - so `prettier --check .` validated nothing under core/, content/,
// background/, popup/, options/ or scripts/, and the comment above those lines
// described a scope the tool never used. Two things are checked here: the ignore
// file may not carry an inert `!` line (a claim that can never take effect), and
// the set it leaves visible must not be empty.
if (existsSync(join(ROOT, '.prettierignore'))) {
  const prettierIgnore = prettierIgnoreRules(text(join(ROOT, '.prettierignore')));
  const negations = prettierNegations(prettierIgnore);
  negations.length === 0
    ? ok('.prettierignore carries no inert `!` re-include line')
    : fail('.prettierignore carries no inert `!` re-include line', negations.join(', '));
  // The directories that are excluded deliberately. A file outside them must be
  // visible to the formatter, or the gate is checking nothing.
  const ignoredDirs = prettierIgnoredDirs(prettierIgnore);
  const visibleDirs = ['tests'];
  const invisible = visibleDirs.filter((dir) => ignoredDirs.indexOf(dir) !== -1);
  const checkableFiles = [];
  visibleDirs.forEach((dir) => {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) return;
    const walk = (rel) => {
      readdirSync(join(ROOT, rel)).forEach((entry) => {
        const childRel = rel + '/' + entry;
        if (statSync(join(ROOT, childRel)).isDirectory()) { walk(childRel); return; }
        if (!/\.(?:js|mjs|cjs|jsx|ts|tsx|json)$/.test(entry)) return;
        if (prettierIgnore.indexOf('*' + extname(entry)) !== -1) return;
        checkableFiles.push(childRel);
      });
    };
    walk(dir);
  });
  invisible.length === 0 && checkableFiles.length >= 5
    ? ok('the Prettier gate has a non-empty scope (' + checkableFiles.length + ' files under tests/)')
    : fail('the Prettier gate has a non-empty scope',
      invisible.length > 0
        ? 'ignored but meant to be checked: ' + invisible.join(', ')
        : 'only ' + checkableFiles.length + ' files would be checked');
  // Positive control: the negation rule must flag the exact line shape that used
  // to sit in the file, and a deliberately ignored directory must be visible in
  // the parsed list - otherwise the two checks above read as green on a file
  // this loop never understood. GAP-18: the seeded text is run through the same
  // parser the gate uses, not through a second literal comparison.
  const seededIgnore = prettierIgnoreRules('# comment' + String.fromCharCode(10) +
    'core/' + String.fromCharCode(10) + '!core/hash.js' + String.fromCharCode(10));
  prettierNegations(seededIgnore).length === 1 &&
    prettierIgnoredDirs(seededIgnore).indexOf('core') !== -1 &&
    prettierNegations(prettierIgnoreRules('tests/' + String.fromCharCode(10))).length === 0
    ? ok('the .prettierignore check flags a `!` line and reads a directory rule')
    : fail('.prettierignore check', 'the parser did not read the seeded file');
} else {
  // IMPROVEMENTS-T2: the whole block used to be skipped silently, so deleting
  // the file removed three checks (including the one that caught the vacuous
  // gate SHAPE-28 was written for) and the gate stayed green. The file is also
  // required in section('project files') below; this is the specific failure.
  fail('.prettierignore present');
}

// SHAPE-36: the ambient declaration file is the type surface core/ publishes on
// globalThis, and nothing compared it with the code. It promised
// `ssDeriveSeedWithConfig` and `ssSaltGeneration` (assigned nowhere),
// `ssGetSalt()` returning a string (it is async and scoped), and
// `ssStealth.unpatchAll()` (no such method). Both directions are checked, so a
// new global cannot be published undeclared and a declaration cannot outlive its
// implementation.
// IMPROVEMENTS-M9: the SHAPE-36 block below used to be skipped silently when
// the file was gone, so the whole ambient-type comparison could pass vacuously -
// the same hole round 5 closed for .prettierignore. The file is in the
// project-files list above now, so this is a second line, not the only one.
if (existsSync(join(ROOT, 'core/global-types.d.ts'))) {
  // The declarations are read without their comments: the file names the
  // removed APIs when it explains why they went.
  const typesCode = dropComments(text(join(ROOT, 'core/global-types.d.ts')));
  const declared = [];
  const declRe = /var\s+(ss[A-Za-z0-9]*)\s*[:,]/g;
  let dm;
  while ((dm = declRe.exec(typesCode)) !== null) {
    if (declared.indexOf(dm[1]) === -1) declared.push(dm[1]);
  }
  const assigned = [];
  // The sources are `.ts` now; the published names are the same identifiers.
  readdirSync(join(ROOT, 'core')).forEach((entry) => {
    if (!entry.endsWith('.ts') || entry.endsWith('.d.ts')) return;
    const code = dropComments(text(join(ROOT, 'core', entry)));
    const re = /globalThis\.(ss[A-Za-z0-9]*)\s*=/g;
    let am;
    while ((am = re.exec(code)) !== null) {
      if (assigned.indexOf(am[1]) === -1) assigned.push(am[1]);
    }
  });
  // The globals the ISOLATED world and the MAIN world publish but that live
  // outside core/, so core/ has nothing to assign them from.
  const PUBLISHED_ELSEWHERE = ['ssEnv', 'ssPRNG', 'ssNoise', 'ssReady', 'ssHookInstallers',
    'ssStatsTracker', 'ssTestFingerprint', 'ssTestFingerprintReport', 'ssBuildWorkerShim', 'ssConfig'];
  const surface = globalSurfaceDiff(declared, assigned, PUBLISHED_ELSEWHERE);
  const phantom = surface.phantom;
  const undeclared = surface.undeclared;
  phantom.length === 0
    ? ok('every ss* global declared in core/global-types.d.ts is assigned in core/')
    : fail('every ss* global declared in core/global-types.d.ts is assigned in core/', phantom.join(', '));
  undeclared.length === 0
    ? ok('every ss* global core/ assigns is declared in core/global-types.d.ts')
    : fail('every ss* global core/ assigns is declared in core/global-types.d.ts', undeclared.join(', '));
  // Positive control for both directions, run through the same helper (GAP-18).
  const seededSurface = globalSurfaceDiff(
    ['ssGhostApi', 'ssHashString'],
    ['ssHashString', 'ssOtherApi'],
    []
  );
  seededSurface.phantom.join() === 'ssGhostApi' && seededSurface.undeclared.join() === 'ssOtherApi' &&
    globalSurfaceDiff(['ssHashString'], ['ssHashString'], []).phantom.length === 0
    ? ok('the type-surface check catches a phantom and an undeclared global')
    : fail('the type-surface check catches a phantom and an undeclared global', JSON.stringify(seededSurface));
  // The global-to-file table in ARCHITECTURE.md is the map a maintainer reads to
  // find where a global comes from, and it had drifted: ten of the globals core/
  // publishes were missing. Every ss* global core/ assigns has to be named there.
  if (existsSync(join(ROOT, 'ARCHITECTURE.md'))) {
    const architecture = text(join(ROOT, 'ARCHITECTURE.md'));
    const unnamed = assigned.filter((name) => architecture.indexOf('`' + name + '`') === -1);
    unnamed.length === 0
      ? ok('ARCHITECTURE.md names every ss* global core/ publishes')
      : fail('ARCHITECTURE.md names every ss* global core/ publishes', unnamed.join(', '));
  }

  // GAP-22: the exclusion list has to justify every file it hides, and - more
  // importantly - every core file has to be in exactly ONE of the two lists.
  // `core/persona.js` was in neither: `pnpm run typecheck` never saw the file the
  // whole identity record is derived in, and no document said so, because the
  // old check iterated the exclude list and could not see a file missing from
  // both. tsconfig.json stays pure JSON (scripts/tests/meta.ts and every other
  // tool parse it), so the reasons live in BUILD.md and every core file has to be
  // named there.
  const tsconfig = JSON.parse(text(join(ROOT, 'tsconfig.json')));
  // The include/exclude lists are directory globs (`core/**/*.ts`) rather than
  // one entry per file: a new source file must not be able to escape the
  // type checker by being forgotten in a list. So the lists are expanded
  // against the sources on disk and the comparison is still per-file.
  const typecheckInclude = expandTypecheckGlobs(tsconfig.include || [], typecheckCandidates());
  const typecheckExclude = expandTypecheckGlobs(tsconfig.exclude || [], typecheckCandidates());
  const coreFiles = typecheckCandidates();
  const scope = typecheckScope(coreFiles, typecheckInclude, typecheckExclude);
  scope.included.length > 0 && scope.both.length === 0 && scope.neither.length === 0
    ? ok('every runtime .ts source is in exactly one tsconfig list (' + scope.included.length + ' checked, ' +
      scope.excluded.length + ' excluded)')
    : fail('every runtime .ts source is in exactly one tsconfig list',
      [scope.neither.length > 0 ? 'in neither list: ' + scope.neither.join(', ') : '',
        scope.both.length > 0 ? 'in both lists: ' + scope.both.join(', ') : '',
        scope.included.length === 0 ? 'nothing is included' : ''].filter(Boolean).join(' | '));
  // The identity record is the one module the whole persona contract rests on,
  // so it is type-checked rather than excluded.
  typecheckInclude.indexOf('core/persona.ts') !== -1 && typecheckExclude.indexOf('core/persona.ts') === -1
    ? ok('core/persona.ts is type-checked, not excluded')
    : fail('core/persona.ts is type-checked, not excluded', 'tsconfig.json does not include it');
  // PROP-30: this used to be a substring test, so a BUILD.md that named a file
  // once in passing counted as documenting the list - and it did: the document
  // said "five core files" while tsconfig.json checked nine, and it never
  // mentioned `content/bootstrap.js` at all. The list is now parsed out of the
  // section and compared with the include list in both directions.
  const buildDoc = existsSync(join(ROOT, 'BUILD.md')) ? text(join(ROOT, 'BUILD.md')) : '';
  const typecheckDoc = buildDocSection(buildDoc, '### Typecheck scope');
  const typecheckDocInclude = typecheckInclude;
  const typecheckDocDiff = typecheckDocScope(typecheckDoc, typecheckDocInclude);
  typecheckDocDiff.missing.length === 0 && typecheckDocDiff.stale.length === 0
    ? ok('the BUILD.md typecheck list matches tsconfig.json (' + typecheckDocInclude.length + ' files)')
    : fail('the BUILD.md typecheck list matches tsconfig.json',
      [typecheckDocDiff.missing.length > 0 ? 'missing from BUILD.md: ' + typecheckDocDiff.missing.join(', ') : '',
        typecheckDocDiff.stale.length > 0 ? 'named in BUILD.md but not checked: ' + typecheckDocDiff.stale.join(', ') : ''
      ].filter(Boolean).join(' | ') + ' - see BUILD.md, Typecheck scope');
  // Positive control: a list that misses a checked file, and one that names a
  // file nothing checks, both have to be reported.
  const seededDocDiff = typecheckDocScope('- `core/hash.js`\n- `core/ghost.js`', ['core/hash.js', 'core/prng.js']);
  seededDocDiff.missing.join() === 'core/prng.js' && seededDocDiff.stale.join() === 'core/ghost.js'
    ? ok('the typecheck-scope document check catches a missing and a stale entry')
    : fail('the typecheck-scope document check catches a missing and a stale entry', JSON.stringify(seededDocDiff));
  // Positive control: dropping a file from both lists, or listing it twice, has
  // to be reported (GAP-18: the seeded case runs the real helper).
  const seededScope = typecheckScope(['core/hash.js', 'core/persona.js'],
    ['core/hash.js'], ['core/hash.js']);
  seededScope.both.join() === 'core/hash.js' && seededScope.neither.join() === 'core/persona.js' &&
    typecheckScope(['core/hash.js'], ['core/hash.js'], []).neither.length === 0
    ? ok('the typecheck-scope check catches a file in neither list and one in both')
    : fail('the typecheck-scope check catches a file in neither list and one in both', JSON.stringify(seededScope));
}

// SHAPE-33: BUILD.md documents how to assemble a package by hand, and its copy
// list omitted `_locales/` - the manifest names the extension with
// `__MSG_appName__` and sets `default_locale`, so a tree built from that list is
// one Chrome refuses to load. The list is parsed from scripts/build.ts so the
// document and the build cannot disagree again.
if (existsSync(join(ROOT, 'BUILD.md')) && existsSync(join(ROOT, 'scripts/lib/assets.ts'))) {
  // The copy list lives in scripts/lib/assets.ts so compile.ts and build.ts
  // cannot disagree about what the package contains; the document is checked
  // against that one list.
  const assetsSrc = text(join(ROOT, 'scripts/lib/assets.ts'));
  const listBlock = (name) => {
    const found = new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\];').exec(assetsSrc);
    return found ? (found[1].match(/'([^']+)'/g) || []).map((m) => m.slice(1, -1)) : [];
  };
  const runtimeEntries = listBlock('ASSET_FILES').concat(listBlock('ASSET_DIRS'));
  const buildDoc = text(join(ROOT, 'BUILD.md'));
  const undocumentedRuntime = runtimeEntries.filter((entry) => buildDoc.indexOf(entry) === -1);
  runtimeEntries.length > 0 && undocumentedRuntime.length === 0
    ? ok('BUILD.md documents every entry the build copies')
    : fail('BUILD.md documents every entry the build copies',
      undocumentedRuntime.join(', ') || 'no asset entries parsed from scripts/lib/assets.ts');
  // Positive control: an entry the document does not name must be reported, or
  // the check would pass on a document that mentions nothing at all.
  const probeDoc = 'copies manifest.json and core/ into dist/';
  const probeMissing = ['manifest.json', 'core', '_locales'].filter((entry) => probeDoc.indexOf(entry) === -1);
  probeMissing.indexOf('_locales') !== -1 && probeMissing.indexOf('manifest.json') === -1
    ? ok('the build-copy check flags a missing entry')
    : fail('the build-copy check flags a missing entry', JSON.stringify(probeMissing));
}

// Line counts and line numbers are the two claims that rot fastest: this file
// used to quote a size for `service-worker.js` that was two releases stale and to
// point at a `verify.ts` section that had moved. A maintained table of counts
// only moves the problem (every unrelated edit turns the gate red), so the rule
// is structural: names, not numbers.
// The policy section itself (§10) quotes the banned shapes as examples, so scan
// everything above it.
//
// GATE-06: the old pattern required `\bline \d`, so "manifest.json lines 71, 81"
// and "lines 43-69" both slipped through - the two references that had in fact
// rotted. A line reference is now any of `lines 71, 81`, `lines 43-69`,
// `line 12`, `(310 lines)`, `1234 lines` or `file.js:12`.
const LINE_NUMBER_RE = new RegExp(
  '\\(\\s*\\d+\\s+lines?\\s*\\)' +
  '|\\b\\d+\\s+lines?\\b' +
  '|\\blines?\\s+\\d+(?:\\s*(?:,|&|and|to|[-\\u2013\\u2014])\\s*\\d+)*' +
  '|\\b[A-Za-z0-9_./-]+\\.(?:js|ts|md|json|mjs|yml|yaml|css|html):\\d+(?:\\s*[-\\u2013]\\s*\\d+)?',
  'i'
);
const archBody = text(join(ROOT, 'ARCHITECTURE.md')).split('## 10.')[0];
const lineRefLines = archBody.split(String.fromCharCode(10))
  .filter((line) => LINE_NUMBER_RE.test(line))
  .map((line) => line.trim());
// Positive control: the shapes that used to slip through must be caught, and a
// filename must not be mistaken for a line reference.
const LINE_REF_PROBES = [
  'Content scripts load at `document_start` (manifest.json lines 71, 81).',
  'The ISOLATED script array (manifest.json lines 43-69) runs in order.',
  'see ARCHITECTURE.md:46-47',
  'a 310-line section (310 lines)'
];
const uncaughtRefs = LINE_REF_PROBES.filter((probe) => !LINE_NUMBER_RE.test(probe));
uncaughtRefs.length === 0 && !LINE_NUMBER_RE.test('hooks_*.js run before bootstrap.js') &&
  !LINE_NUMBER_RE.test('page_world_injector.js owns the MAIN world')
  ? ok('the line-reference scan catches every documented shape')
  : fail('the line-reference scan catches every documented shape',
    uncaughtRefs.length > 0 ? 'not caught: ' + uncaughtRefs.join(' | ') : 'a filename was read as a line reference');
lineRefLines.length === 0
  ? ok('ARCHITECTURE.md quotes no line counts or line numbers')
  : fail('ARCHITECTURE.md quotes no line counts or line numbers', lineRefLines.slice(0, 3).join(' | '));

// IP-64: BUILD.md enumerated seventeen suites and called the set "pinned by
// name" - true of EXPECTED_SUITES in scripts/test.ts, false of the paragraph a
// reader actually reads. `hooks-shapes` was the eighteenth. The enumeration is
// now checked against the directory, so a suite that is added, renamed or
// removed fails the build until the document follows.
{
  const buildDoc = text(join(ROOT, 'BUILD.md'));
  const suiteNames = readdirSync(join(ROOT, 'scripts', 'tests'))
    .filter((entry) => entry.endsWith('.ts'))
    .map((entry) => entry.slice(0, -'.ts'.length))
    .sort();
  const undocumentedSuites = suiteNames.filter((name) => buildDoc.indexOf('`' + name + '`') === -1);
  suiteNames.length > 0 && undocumentedSuites.length === 0
    ? ok('BUILD.md names all ' + suiteNames.length + ' unit suites')
    : fail('BUILD.md names all ' + suiteNames.length + ' unit suites',
      undocumentedSuites.length > 0
        ? 'not named in BUILD.md: ' + undocumentedSuites.join(', ')
        : 'no suite files found under scripts/tests/');
}

// T4: the ISOLATED load-order block in ARCHITECTURE.md is the map an agent
// follows when it adds a surface (AGENTS.md §4 points at it), and it had drifted:
// `core/shared-tables.js` was missing, `content/stats_tracker.js` was shown after
// `bootstrap.js` instead of before the hooks, and `content/test_fingerprint.js`
// was listed as a document_start script when options injects it on demand. The
// manifest is the fact, so the doc's inline-code block is compared to it.
{
  const manifestList = (manifest && Array.isArray(manifest.content_scripts) && manifest.content_scripts[0] &&
    Array.isArray(manifest.content_scripts[0].js)) ? manifest.content_scripts[0].js : [];
  const archSrc = text(join(ROOT, 'ARCHITECTURE.md'));
  // The block is fenced and introduced by the sentence above it; it ends at the
  // MAIN-world line, which is a different array.
  const blockStart = archSrc.indexOf('The ISOLATED script array runs in');
  const fenceStart = blockStart === -1 ? -1 : archSrc.indexOf('```', blockStart);
  const fenceEnd = fenceStart === -1 ? -1 : archSrc.indexOf('```', fenceStart + 3);
  const block = fenceStart === -1 ? '' : archSrc.slice(fenceStart + 3, fenceEnd);
  const mainAt = block.indexOf('MAIN script array');
  const isolatedBlock = mainAt === -1 ? block : block.slice(0, mainAt);
  // Names are compared by basename: the doc writes `hooks_canvas.js` where the
  // manifest writes `content/hooks_canvas.js`, and both name the same file.
  const base = (rel) => String(rel).split('/').pop();
  const docOrder = (isolatedBlock.match(/[A-Za-z0-9_/.-]+\.js/g) || []).map(base);
  const manifestBases = manifestList.map(base);
  // The doc elides the middle of the hook list with an ellipsis (`hooks_canvas.js
  // → … → hooks_detection.js`); that is documentation, not drift, so the
  // completeness half only applies to a block that lists every script.
  const elided = /…|\.\.\./.test(isolatedBlock);
  const missingFromDoc = elided ? [] : manifestBases.filter((rel) => docOrder.indexOf(rel) === -1);
  const notInManifest = docOrder.filter((rel) => manifestBases.indexOf(rel) === -1);
  // Order: the doc's names must appear in the manifest in the same relative order.
  let cursor = -1;
  let orderBroken = false;
  docOrder.forEach((rel) => {
    const at = manifestBases.indexOf(rel, cursor + 1);
    if (at === -1) orderBroken = true;
    else cursor = at;
  });
  // A doc that elides must still name both ends of the array, or it says nothing.
  const endsNamed = !elided || (docOrder.indexOf(manifestBases[0]) !== -1 &&
    docOrder.indexOf(manifestBases[manifestBases.length - 1]) !== -1);
  manifestBases.length > 0 && missingFromDoc.length === 0 && notInManifest.length === 0 &&
    !orderBroken && endsNamed
    ? ok('ARCHITECTURE.md load order matches the manifest ISOLATED array (' + manifestBases.length + ' scripts)')
    : fail('ARCHITECTURE.md load order matches the manifest ISOLATED array',
      (missingFromDoc.length ? 'not in the doc: ' + missingFromDoc.join(', ') + ' ' : '') +
      (notInManifest.length ? 'in the doc but not in the manifest: ' + notInManifest.join(', ') + ' ' : '') +
      (orderBroken ? 'the doc lists them out of order' : '') ||
      'the doc quotes no load-order block - the scan is not reading it');
}

// IP-65: the README's console block quoted a line no source prints
// (`[shapeshift][page][timezone] Real offset: ...`), while the other three were
// real - so a reader who enabled debug logging and looked for that line found
// nothing, and nothing failed. Every `[shapeshift]` line the README quotes must
// have its STATIC text (the part before the first value) in the compiled
// runtime, so a renamed log line fails the build. The static prefix is what a
// reader searches for; the values after it are per-install.
{
  const readmeSrc = text(join(ROOT, 'README.md'));
  const quoted = readmeSrc.split(String.fromCharCode(10))
    .map((line) => line.trim())
    .filter((line) => line.indexOf('[shapeshift]') === 0);
  const runtimeText = RUNTIME_DIRS
    .map((dir) => (existsSync(rt(dir)) ? readdirSync(rt(dir)) : []))
    .map((entries, i) => entries
      .filter((entry) => extname(entry) === '.js')
      .map((entry) => text(rt(RUNTIME_DIRS[i] + '/' + entry)))
      .join(String.fromCharCode(10)))
    .join(String.fromCharCode(10));
  const unprinted = quoted.filter((line) => {
    const message = line.slice(line.lastIndexOf(']') + 1).trim();
    // The static prefix ends at the first value: a digit or a `{...}` payload.
    const prefix = message.split(/\d|\{/, 1)[0].trim();
    return prefix.length < 5 || runtimeText.indexOf(prefix) === -1;
  });
  quoted.length >= 4 && unprinted.length === 0
    ? ok('every console line the README quotes is printed by the runtime (' + quoted.length + ')')
    : fail('every console line the README quotes is printed by the runtime',
      unprinted.length > 0
        ? 'no source prints: ' + unprinted.join(' | ')
        : 'the README quotes no console output - the scan is not reading it');
}

// IP-66: CHANGELOG.md claimed "the 1652 unit assertions" and nothing computes
// that number, so every suite addition made it wrong - the class of number
// ARCHITECTURE.md §10 already forbids for line counts. The rule is scoped to
// the [Unreleased] section: a released section is the record of what shipped
// then, and a count in it is history rather than a claim about today.
{
  const COUNT_CLAIM = /\b\d[\d,.]*\s+(?:unit\s+)?(?:assertions?|tests?|checks?)\s+(?:that\s+)?(?:pass|passed|execute|run)\b|\b\d[\d,.]*\s+unit\s+assertions\b/i;
  const changelog = text(join(ROOT, 'CHANGELOG.md'));
  const unreleasedAt = changelog.indexOf('## [Unreleased]');
  const nextRelease = unreleasedAt === -1 ? -1 : changelog.indexOf(String.fromCharCode(10) + '## [', unreleasedAt + 1);
  const unreleased = unreleasedAt === -1 ? '' : changelog.slice(unreleasedAt, nextRelease === -1 ? undefined : nextRelease);
  const claims = unreleased.split(String.fromCharCode(10))
    .filter((line) => COUNT_CLAIM.test(line))
    .map((line) => line.trim());
  // Positive control: the scan has to flag the exact sentence IP-66 removed and
  // leave a count-free line alone.
  const seeded = 'the 1652 unit assertions, ESLint and Prettier all pass';
  COUNT_CLAIM.test(seeded) && !COUNT_CLAIM.test('ESLint, Prettier, `tsc` and the benchmark all pass')
    ? ok('the assertion-count scan reads the claim IP-66 removed')
    : fail('the assertion-count scan reads the claim IP-66 removed', 'a seeded claim was not classified');
  claims.length === 0
    ? ok('the CHANGELOG quotes no assertion count nothing computes')
    : fail('the CHANGELOG quotes no assertion count nothing computes', claims.slice(0, 2).join(' | '));
}

// GATE-17: the README's protected-surface table is the user-facing promise, and
// nothing tied it to the files that ship. Fourteen hook files existed while the
// table had no User-Agent row - a surface the extension does protect and the
// documentation did not claim. The expected rows are derived from the manifest
// hook list (AGENTS.md §4 step 5 makes documenting a new surface part of adding
// it), and compared after normalizing case and punctuation so "User-Agent" can
// stand for `hooks_useragent.js`.
{
  const isolatedScripts = manifest && (manifest.content_scripts || []).filter((cs) => cs.world === 'ISOLATED')[0];
  const expectedSurfaces = hookIdsFromManifest(isolatedScripts ? isolatedScripts.js : []);
  const readmeSrc = text(join(ROOT, 'README.md'));
  const sectionAt = readmeSrc.indexOf('## Protected surfaces');
  const sectionEnd = sectionAt === -1 ? -1 : readmeSrc.indexOf(String.fromCharCode(10) + '## ', sectionAt + 1);
  const surfaceBlock = sectionAt === -1 ? '' : readmeSrc.slice(sectionAt, sectionEnd === -1 ? undefined : sectionEnd);
  const documentedSurfaces = surfaceBlock
    .split(String.fromCharCode(10))
    .map((line) => line.match(/^\|\s*([^|]+?)\s*\|/))
    .filter((m) => m && !/^-+$/.test(m[1]) && m[1].toLowerCase() !== 'api')
    .map((m) => surfaceLabelKey(m[1]));
  const undocumentedSurfaces = expectedSurfaces.filter((id) => documentedSurfaces.indexOf(surfaceLabelKey(id)) === -1);
  expectedSurfaces.length >= 14 && undocumentedSurfaces.length === 0
    ? ok('README documents every protected surface the manifest ships (' + expectedSurfaces.length + ')')
    : fail('README documents every protected surface the manifest ships',
      undocumentedSurfaces.length > 0
        ? 'no row for: ' + undocumentedSurfaces.join(', ')
        : 'the protected-surface table could not be read (' + documentedSurfaces.length + ' rows)');
  // Positive control: the seeded table has no User-Agent row, and the label
  // normalizer has to treat "User-Agent" and `hooks_useragent.js` as the same
  // surface or every row would look missing.
  const probeBlock = '| API | Protection method |' + String.fromCharCode(10) + '|---|---|' +
    String.fromCharCode(10) + '| Canvas | noise |';
  const probeRows = probeBlock.split(String.fromCharCode(10))
    .map((line) => line.match(/^\|\s*([^|]+?)\s*\|/))
    .filter((m) => m && !/^-+$/.test(m[1]) && m[1].toLowerCase() !== 'api')
    .map((m) => surfaceLabelKey(m[1]));
  probeRows.length === 1 && probeRows[0] === 'canvas' &&
    surfaceLabelKey('User-Agent') === surfaceLabelKey('useragent') &&
    expectedSurfaces.filter((id) => probeRows.indexOf(surfaceLabelKey(id)) === -1).indexOf('useragent') !== -1
    ? ok('the protected-surface table comparison catches a missing row')
    : fail('the protected-surface table comparison catches a missing row', JSON.stringify(probeRows));
}

// PROP-38: two keyboard commands shipped in the manifest and no document named
// them - the only way to learn `Ctrl+Shift+Y` pauses the current site was
// `chrome://extensions/shortcuts`. Each suggested key now has to appear in the
// README, and both spellings of a platform split count.
{
  const commands = (manifest && manifest.commands) || {};
  const commandKeys = [];
  Object.keys(commands).forEach((id) => {
    const key = (commands[id] && commands[id].suggested_key) || {};
    ['default', 'mac'].forEach((slot) => {
      if (key[slot] && commandKeys.indexOf(key[slot]) === -1) commandKeys.push(key[slot]);
    });
  });
  const readmeSrc = text(join(ROOT, 'README.md'));
  const missingKeys = commandKeys.filter((key) => readmeSrc.indexOf(key) === -1);
  const probeKeys = ['Ctrl+Shift+Y', 'Command+Shift+P'].filter(
    (key) => '| `Ctrl+Shift+Y` | `Command+Shift+Y` | toggle |'.indexOf(key) === -1
  );
  commandKeys.length >= 4 && missingKeys.length === 0
    ? ok('README documents every manifest keyboard shortcut (' + commandKeys.length + ' keys)')
    : fail('README documents every manifest keyboard shortcut',
      missingKeys.length > 0 ? 'not documented: ' + missingKeys.join(', ') : 'no suggested keys parsed from manifest.json');
  // Positive control: a document that names one platform and not the other has
  // to be reported, or the check would pass on a single shared sentence.
  probeKeys.length === 1 && probeKeys[0] === 'Command+Shift+P'
    ? ok('the keyboard-shortcut check catches an undocumented key')
    : fail('the keyboard-shortcut check catches an undocumented key', JSON.stringify(probeKeys));
}

section('cross-world constant parity');
// ISOLATED (hooks_*.js, bootstrap.js) and MAIN (page_world_injector.js) worlds
// must agree on the constants that parameterize spoofed values, else the page
// sees a different spoof than the extension reports. Both worlds load the
// shared core/ files at runtime, but page_world_injector.js inlines its own
// copies of the Chrome version table and the FNV seed constants for self-
// containment. Those inlined copies drift silently unless a gate pins them.
const chromeVersions = text(rt('core/chrome-versions.js'));
const injectorVersionMatch = chromeVersions.match(/CHROME_STABLE_VERSIONS\s*=\s*(\[[\s\S]*?\])/);
const injectedVersionMatch = injectorSrc.match(/CHROME_STABLE_VERSIONS\s*=\s*(\[[\s\S]*?\])/);
// The array uses single-quoted JS strings, so normalize to JSON for comparison.
const parseJsArray = (match) => match ? JSON.parse(match[1].replace(/'/g, '"')) : null;
const coreVersions = parseJsArray(injectorVersionMatch);
const injVersions = parseJsArray(injectedVersionMatch);
if (coreVersions && injVersions) {
  coreVersions.length === injVersions.length && coreVersions.every((v, i) => v === injVersions[i])
    ? ok('CHROME_STABLE_VERSIONS matches between core and injector')
    : fail('CHROME_STABLE_VERSIONS matches between core and injector',
      'core has ' + coreVersions.length + ', injector has ' + injVersions.length);
} else {
  fail('CHROME_STABLE_VERSIONS matches between core and injector', 'parse error');
}

// P6: the FNV offset basis and prime used by page_world_injector.js for WebGL
// ID hashing must match the canonical values in core/hash.js. The injector
// inlines its own copy; if it diverges the WebGL vendor/renderer hash no
// longer matches what the ISOLATED world computes for its own checks.
const coreHash = text(rt('core/hash.js'));
const fnvOffsetCore = coreHash.match(/FNV_OFFSET\s*=\s*(0x[0-9a-fA-F]+)/);
const fnvPrimeCore = coreHash.match(/FNV_PRIME\s*=\s*(0x[0-9a-fA-F]+)/);
const fnvOffsetInj = injectorSrc.match(/FNV_OFFSET\s*=\s*(0x[0-9a-fA-F]+)/);
const fnvPrimeInj = injectorSrc.match(/FNV_PRIME\s*=\s*(0x[0-9a-fA-F]+)/);
const fnvOk = fnvOffsetCore && fnvOffsetInj && fnvPrimeCore && fnvPrimeInj
  && parseInt(fnvOffsetCore[1], 16) === parseInt(fnvOffsetInj[1], 16)
  && parseInt(fnvPrimeCore[1], 16) === parseInt(fnvPrimeInj[1], 16);
fnvOk ? ok('FNV constants match between core and injector') : fail('FNV constants match between core and injector');

section('MAIN-world statistics bridge');
// P2 7.1: the counters used to be ISOLATED-only, so a page that only ever read
// the MAIN-world patched prototypes showed zero in the popup. The injector now
// reports each read as an SS_STAT message on the private port and
// stats_tracker.js folds it into the same counter the ISOLATED hooks use. Pin both halves plus the validating
// receiver: dropping either side leaves every gate green while the popup
// silently reports nothing for page-visible reads.
const trackerSrc = text(rt('content/stats_tracker.js'));
const statCategories = (injectorSrc.match(/bumpStat\('([a-zA-Z]+)'\)/g) || [])
  .map((m) => m.slice(10, -2));
const unknownCategories = statCategories.filter((c) => trackerSrc.indexOf(c + ': 0') === -1);
// P2 7.1 (coverage): the bridge is only worth anything if EVERY counter the
// popup shows can move from a page-visible read. Derive the counter list from
// the tracker itself so a new counter cannot be added without a MAIN-world
// reporter, and so a reporter cannot be dropped while the gates stay green.
const localStatsBlock = (trackerSrc.match(/const localStats = \{([\s\S]*?)\};/) || [])[1] || '';
const counterNames = (localStatsBlock.match(/([a-zA-Z]+): 0,/g) || [])
  .map((m) => m.slice(0, -4));
const uncoveredCounters = counterNames.filter((c) => statCategories.indexOf(c) === -1);
const statChecks = [
  ['injector reports MAIN-world reads', injectorSrc.indexOf("type: 'SS_STAT'") !== -1 && statCategories.length >= 4],
  ['every reported category is a real counter', unknownCategories.length === 0],
  ['every counter has a MAIN-world reporter', counterNames.length >= 10 && uncoveredCounters.length === 0],
  ['tracker listens for SS_STAT', trackerSrc.indexOf("'SS_STAT'") !== -1],
  ['tracker validates the protocol', trackerSrc.indexOf('data.protocol !== 1') !== -1],
  ['tracker folds the label into a counter', trackerSrc.indexOf('increment(data.category)') !== -1],
  ['tracker rejects an unknown category', trackerSrc.indexOf('hasOwnProperty.call(localStats, category)') !== -1]
];
const statFailures = statChecks.filter(([, pass]) => !pass).map(([label]) => label);
statFailures.length === 0
  ? ok('MAIN-world reads reach the shared counters')
  : fail('MAIN-world reads reach the shared counters', statFailures.concat(unknownCategories, uncoveredCounters).join(', '));

// P-8: the descriptor-fidelity rule of AGENTS.md section 3, checked on the CALL
// instead of on the file's text. The old gate searched hooks_screen.js for the
// substring `enumerable: false`, which the file contains in three harmless places
// - a comment explaining the rule, and the `flags = { enumerable: false }` default
// that the next line overwrites from the native descriptor - while a hook that
// hard-codes the flag on a shadowed native would satisfy it just as well. The
// structural reading below reports a literal `false` only where a prototype member
// is provably native: MAIN preserves its flag, or this file read its descriptor.
section('Descriptor fidelity');
// A hook file on disk that nobody reads is a hook file the rule cannot cover, so
// the list comes from the filesystem, the same way hook coverage gets its set.
const descriptorHookSources = existsSync(join(ROOT, 'content'))
  ? readdirSync(rt('content'))
    .filter((name) => /^hooks_.*\.js$/.test(name))
    .sort()
    .map((name) => ({ rel: 'content/' + name, src: text(rt('content/' + name)) }))
  : [];
const descriptorNativeMembers = new Set(
  Array.from(nativeMembersInInjector(injectorSrc)).concat(SHADOWED_NATIVE_MEMBERS));
const descriptorFindings = descriptorHookSources.length === 0
  ? []
  : hardCodedEnumerableFlags(descriptorHookSources, descriptorNativeMembers);

// One line per offending define, because a shared `defineGetter` helper is a
// single line that several members are defined through - the fix is in one place,
// so the report should not read like four separate defects.
const descriptorGroups = [];
descriptorFindings.forEach((finding) => {
  const key = finding.rel + ':' + finding.line;
  let group = descriptorGroups.filter((g) => g.key === key)[0];
  if (!group) {
    group = { key: key, line: finding.line, rel: finding.rel, props: [], targets: [] };
    descriptorGroups.push(group);
  }
  if (group.props.indexOf(finding.prop) === -1) group.props.push(finding.prop);
  const label = finding.target + '.' + finding.prop;
  if (group.targets.indexOf(label) === -1) group.targets.push(label);
});

// Positive control: the rule has to fire on a seeded re-hardcode of a shadowed
// native, and to stay quiet on the three shapes the current hooks get right - a
// comment that quotes the flag, a genuinely new `ss*` shim, and a copy of a
// prototype (`Object.create(Object.getPrototypeOf(x))`, which is the file's own
// object and not a prototype). Without the control the gate could pass by never
// reporting anything, which is what the substring test effectively did.
const seededEnumerableFlags = hardCodedEnumerableFlags([{
  rel: 'content/hooks_seeded.js',
  src: [
    '(function () {',
    '  // A hard-coded `enumerable: false` here is the old bug; the descriptor wins.',
    "  const navProto = Object.getPrototypeOf(navigator);",
    "  const nativeDesc = Object.getOwnPropertyDescriptor(navProto, 'platform');",
    "  Object.defineProperty(navProto, 'platform', {",
    '    get: function () { return nativeDesc.get.call(navigator); },',
    '    enumerable: false,',
    '    configurable: true',
    '  });',
    "  Object.defineProperty(Document.prototype, 'hidden', {",
    '    get: function () { return false; }, enumerable: false, configurable: true',
    '  });',
    "  Object.defineProperty(navProto, 'ssSeededProbe', {",
    '    value: 1, enumerable: false, configurable: true',
    '  });',
    '  const copy = Object.create(Object.getPrototypeOf(navigator));',
    "  Object.defineProperty(copy, 'deviceId', {",
    "    get: () => 'seeded', enumerable: false, configurable: true",
    '  });',
    // A wrapper under its own name, with the flag on an assignment: the shape
    // hooks_screen.js uses, so a regression there is still reported.
    '  function hide(obj, prop) {',
    '    const flags = { configurable: true };',
    '    flags.enumerable = false;',
    '    Object.defineProperty(obj, prop, { ...flags, get: function () { return 1; } });',
    '  }',
    "  hide(navProto, 'deviceMemory');",
    "  Object.defineProperty(navProto, 'userAgent', {",
    '    get: function () { return nativeDesc.get.call(navigator); },',
    '    enumerable: nativeDesc.enumerable,',
    '    configurable: true',
    '  });',
    '})();'
  ].join(String.fromCharCode(10))
}], descriptorNativeMembers);
// Three findings, one per shape: the direct literal on a prototype member MAIN
// preserves (platform, line 5), the direct literal on a member only the table
// vouches for (hidden, line 10), and the wrapper whose flag sits on an
// assignment, reported at the assignment (deviceMemory, line 22). The other three
// defines in the fixture - the comment, the `ss*` shim, the Object.create copy -
// must stay unreported.
const seededProps = seededEnumerableFlags.map((f) => f.prop).sort();
const seededLines = seededEnumerableFlags.map((f) => f.prop + '@' + f.line).sort();
const seededOk = seededEnumerableFlags.length === 3 &&
  seededProps.join(',') === 'deviceMemory,hidden,platform' &&
  seededLines.join(' ') === 'deviceMemory@22 hidden@10 platform@5';
seededOk
  ? ok('the descriptor-fidelity rule fires on a seeded re-hardcode')
  : fail('the descriptor-fidelity rule fires on a seeded re-hardcode',
    'seeded findings: ' + (seededEnumerableFlags.length === 0
      ? 'none - the rule cannot fail'
      : seededEnumerableFlags.map((f) => f.prop + '@' + f.line).join(', ')) +
    ' - wanted deviceMemory@22, hidden@10, platform@5');
descriptorHookSources.length === 0
  ? fail('every hook file keeps the native descriptor flags', 'no hooks_*.js found in content/')
  : descriptorGroups.length === 0
    ? ok('every hook file keeps the native descriptor flags (' + descriptorHookSources.length + ' files)')
    : fail('every hook file keeps the native descriptor flags',
      descriptorGroups.map((g) => g.rel + ':' + g.line + ' ' + g.props.join('/')).join(', '));

section('Screen world ownership');
// P2 5.3/5.5: the screen getters must live on Screen.prototype in BOTH worlds.
// Defining them on the window.screen INSTANCE left Object.getOwnPropertyNames(screen)
// returning width/height/... where a real Chrome returns [] - a one-line detector.
// screenReads must also be observable from the page-visible copy, not only from the
// ISOLATED one the page can never read.
const screenSrc = text(rt('content/hooks_screen.js'));
const screenChecks = [
  ['ISOLATED defines screen getters on the prototype',
    /const screenTarget = Object\.getPrototypeOf\(window\.screen\)/.test(screenSrc)],
  ['ISOLATED getters carry the native descriptor flags',
    /const descriptor = Object\.getOwnPropertyDescriptor\(obj, prop\)/.test(screenSrc) &&
    /flags\.enumerable = descriptor\.enumerable/.test(screenSrc) &&
    descriptorFindings.filter((f) => f.rel === 'content/hooks_screen.js').length === 0],
  ['MAIN defines screen getters on the prototype',
    /const screenProto = Object\.getPrototypeOf\(window\.screen\)/.test(injectorSrc)],
  ['MAIN screen getters report the read',
    /bumpStat\('screenReads'\)/.test(injectorSrc)],
  ['ISOLATED screen getters report the read',
    /increment\('screenReads'\)/.test(screenSrc)],
  // P-7: this label said "both worlds" while grepping the injector alone, so the
  // ISOLATED half was asserted nowhere and the literal was false - the ISOLATED
  // hook left the real monitor offsets in place. Both halves are checked now.
  ['both worlds pin availLeft/availTop to 0',
    /defineGetter\(screenProto, 'availLeft', \(\) => 0\)/.test(injectorSrc) &&
    /defineGetter\(screenProto, 'availTop', \(\) => 0\)/.test(injectorSrc) &&
    /defineGetter\(screenTarget, 'availLeft', \(\) => 0\)/.test(screenSrc) &&
    /defineGetter\(screenTarget, 'availTop', \(\) => 0\)/.test(screenSrc)]
];
const screenFailures = screenChecks.filter(([, pass]) => !pass).map(([label]) => label);
screenFailures.length === 0
  ? ok('screen getters live on the prototype and report their reads')
  : fail('screen getters live on the prototype and report their reads', screenFailures.join(', '));

section('Geolocation world ownership');
// P0 1.1 / P1 4.2: the ISOLATED geolocation installer is a deliberate no-op,
// because the page can never observe an ISOLATED patch of navigator.geolocation
// - the object page script reads is the MAIN-world one. MAIN therefore has to be
// the single owner of the surface, and the two files must not disagree about the
// offset that owner applies.
const geoSrc = text(rt('content/hooks_geolocation.js'));
const schemaSrc = text(rt('core/config-schema.js'));
const geoChecks = [
  ['ISOLATED installer stays a no-op',
    geoSrc.indexOf('navigator.geolocation =') === -1 &&
    geoSrc.indexOf('defineProperty(navigator') === -1],
  ['MAIN world owns the page-visible surface',
    // BUG-07: these two used to be plain assignments on the
    // `navigator.geolocation` instance, which left own enumerable properties
    // where a real Chrome reports none. They are now defined on
    // Geolocation.prototype (through defineProtoMethod) and registered so
    // `.name`/`toString()` stay native. Pin the prototype form AND the absence
    // of the instance assignment, so the orable cannot come back.
    injectorSrc.indexOf("defineProtoMethod(navigator.geolocation, 'getCurrentPosition'") !== -1 &&
    injectorSrc.indexOf("defineProtoMethod(navigator.geolocation, 'watchPosition'") !== -1 &&
    injectorSrc.indexOf('navigator.geolocation.getCurrentPosition = function') === -1 &&
    injectorSrc.indexOf('navigator.geolocation.watchPosition = function') === -1],
  ['MAIN reports the read', /bumpStat\('geolocationReads'\)/.test(injectorSrc)],
  ['MAIN fallback matches the schema default',
    injectorSrc.indexOf(': 0.001') !== -1 && schemaSrc.indexOf('noiseLevel: 0.001') !== -1],
  ['MAIN refuses a non-number offset',
    /typeof config\.geolocation\.noiseLevel === 'number'/.test(injectorSrc)],
  ['MAIN clamps the offset group',
    /geolocation: \{ noiseLevel: \[0, 1\] \}/.test(injectorSrc)]
];
const geoFailures = geoChecks.filter(([, pass]) => !pass).map(([label]) => label);
geoFailures.length === 0
  ? ok('geolocation has one owner and one offset policy')
  : fail('geolocation has one owner and one offset policy', geoFailures.join(', '));

section('JavaScript syntax');
const jsFiles = [];
RUNTIME_DIRS.forEach((dir) => {
  // The compiled tree, not the sources: `node --check` has to parse the text
  // Chrome actually loads.
  const abs = rt(dir);
  if (!existsSync(abs)) return;
  readdirSync(abs).forEach((entry) => {
    const full = join(abs, entry);
    if (statSync(full).isFile() && extname(full) === '.js') jsFiles.push(full);
  });
});
let syntaxErrors = 0;
jsFiles.forEach((file) => {
  try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); }
  catch (err) { syntaxErrors++; fail('syntax: ' + rtRel(file), String(err.stderr || err.message).split(String.fromCharCode(10))[0]); }
});
if (syntaxErrors === 0) ok('all ' + jsFiles.length + ' runtime files parse');

section('message type contract');
// GATE-09: a `type: 'X'` send and a `type === 'X'` branch are the two halves of
// one contract, and nothing compared them. A renamed handler left a sender
// posting into a router that falls through to `undefined` (the caller saw
// `undefined` instead of a response), and a handler with no sender looked like
// live code. Both directions are checked against the real sources; the two
// documented exceptions are declared with the helpers above.
{
  const runtimeSources = jsFiles.filter((file) => file.indexOf(join(ROOT, 'scripts')) !== 0);
  const sentTypes = [];
  const handledTypes = [];
  const addUnique = (list, value) => { if (list.indexOf(value) === -1) list.push(value); };
  runtimeSources.forEach((file) => {
    const code = stripJsComments(text(file));
    messageTypesSent(code).forEach((type) => addUnique(sentTypes, type));
    messageTypesHandled(code).forEach((type) => addUnique(handledTypes, type));
  });
  const contract = messageContractDiff(sentTypes.sort(), handledTypes.sort());
  sentTypes.length >= MIN_SENT_MESSAGE_TYPES && contract.unhandled.length === 0
    ? ok('every message type sent by the runtime has a handler (' + sentTypes.length + ' types)')
    : fail('every message type sent by the runtime has a handler',
      contract.unhandled.length > 0
        ? 'sent but never handled: ' + contract.unhandled.join(', ')
        : 'only ' + sentTypes.length + ' message types found - the scan is not reading the senders');
  contract.uncalled.length === 0
    ? ok('every message handler has a sender')
    : fail('every message handler has a sender',
      'handled but never sent: ' + contract.uncalled.join(', ') +
      ' (add a sender, delete the branch, or declare it in MESSAGE_HANDLED_WITHOUT_SENDER)');
  // The declared exceptions must still be the real ones: an allowlisted type
  // that has since gained a caller hides the next drift behind a stale note.
  const staleExceptions = MESSAGE_HANDLED_WITHOUT_SENDER.filter((type) => sentTypes.indexOf(type) !== -1);
  staleExceptions.length === 0
    ? ok('the documented caller-less handlers are still caller-less')
    : fail('the documented caller-less handlers are still caller-less',
      'these now have a sender, so remove them from MESSAGE_HANDLED_WITHOUT_SENDER: ' + staleExceptions.join(', '));
  // Positive control: the two diffs must be able to fire.
  const seeded = messageContractDiff(['SENT_ONLY'], ['HANDLED_ONLY'], [], []);
  seeded.unhandled.indexOf('SENT_ONLY') !== -1 && seeded.uncalled.indexOf('HANDLED_ONLY') !== -1
    ? ok('the message contract catches a send with no handler and a handler with no send')
    : fail('the message contract catches a send with no handler and a handler with no send',
      JSON.stringify(seeded));
  // The ghost type the docs shipped: `SS_STATS` appeared in no runtime file (the
  // real types are UPDATE_STATS, GET_STATS and the MAIN-world SS_STAT bridge).
  // PROP-33: the check then only knew that one name, so the next ghost needed
  // another hand-written row. Every code-span token shaped like a message type is
  // now extracted from the documents and must be a type the runtime really sends
  // or handles.
  const documentedTypes = [];
  docFiles.concat(['BUILD.md', 'PRIVACY.md']).forEach((name) => {
    if (!existsSync(join(ROOT, name))) return;
    messageTypeTokens(text(join(ROOT, name))).forEach((type) => {
      documentedTypes.push({ doc: name, type: type });
    });
  });
  const knownTypes = sentTypes.concat(handledTypes).concat(MESSAGE_HANDLED_WITHOUT_SENDER);
  const accounted = knownTypes.concat(DOC_TOKENS_NOT_MESSAGE_TYPES);
  const ghostHits = documentedTypes
    .filter((entry) => accounted.indexOf(entry.type) === -1)
    .map((entry) => entry.doc + ' names ' + entry.type);
  ghostHits.length === 0
    ? ok('no document advertises a message type the runtime never sends (' + documentedTypes.length + ' documented)')
    : fail('no document advertises a message type the runtime never sends', ghostHits.join(', '));
  // Positive control: the extractor has to find the type the docs got wrong and
  // leave prose, code identifiers and lowercase storage keys alone.
  const seededTokens = messageTypeTokens(
    '`SS_STATS` is not sent; `SS_INJECT_MAIN` is; `ssConfig` is a key, `hooks_detection.js` a file.');
  seededTokens.indexOf('SS_STATS') !== -1 && seededTokens.indexOf('SS_INJECT_MAIN') !== -1 &&
    seededTokens.indexOf('ssConfig') === -1 && seededTokens.indexOf('hooks_detection.js') === -1
    ? ok('the ghost-type scan reads message-shaped code spans only')
    : fail('the ghost-type scan reads message-shaped code spans only', JSON.stringify(seededTokens));
}

section('API version floor');
// P2 7.4: minimum_chrome_version was only checked as "a plausible number", never
// against the APIs the runtime actually calls. Bumping an API (storage.session,
// WebGPU, userAgentData) without raising the floor ships code that throws on the
// oldest Chrome the manifest claims to support. Each entry pairs a source token
// with the Chrome release that introduced it; the manifest floor must be at
// least the highest one any runtime file uses.
// GAP-19: the table used to carry four entries the runtime never calls
// (`chrome.offscreen`, `chrome.declarativeNetRequest`, `KeyboardLayoutMap`,
// `formatRange`) and they were all below the manifest floor anyway, so they could
// never fire: the gate read as broader coverage than it had. An entry has to name
// a live call, which the check below enforces, and the floor is 114 - so an API
// introduced at or below that needs no entry at all.
const API_FLOORS: Array<[string, number]> = [
  ['chrome.storage.session', 102],
  ['chrome.storage.sync', 73],
  ['chrome.action.', 88],
  ['chrome.scripting', 88],
  ['navigator.userAgentData', 90],
  ['navigator.gpu', 113],
  ['GPUAdapter', 113],
  ['AudioWorklet', 66],
  ['visualViewport', 61]
];
const mcvNum = Number(String((manifest && manifest.minimum_chrome_version) || '0')) || 0;
// GAP-19: the scan used to be `indexOf(token)` on the raw file text, so a token
// that appeared only in a COMMENT raised the floor - and a comment is where a
// retired API is most likely to be mentioned. `apiUsedIn()` strips comments
// first, so only real code counts.
const runtimeCode = jsFiles.map((f) => text(f));
const floorBreaches = [];
API_FLOORS.forEach(([token, floor]) => {
  const used = apiUsedIn(token, runtimeCode);
  if (used && mcvNum < floor) floorBreaches.push(token + ' needs ' + floor);
});
floorBreaches.length === 0
  ? ok('minimum_chrome_version covers every API the runtime uses')
  : fail('minimum_chrome_version covers every API the runtime uses', floorBreaches.join(', '));
// The floor has to be derived from code the runtime really has, so a floor of
// "whatever the manifest says" would be vacuous. Prove both directions on seeded
// sources: the token in a comment must not count, the token in code must.
const commentOnlySrc = '// KeyboardLayoutMap ships in 69\n/* navigator.gpu is 113 */\nconst x = 1;';
const realUseSrc = 'const map = new KeyboardLayoutMap();';
apiUsedIn('KeyboardLayoutMap', [commentOnlySrc]) === false &&
  apiUsedIn('KeyboardLayoutMap', [realUseSrc]) === true &&
  apiUsedIn('navigator.gpu', [commentOnlySrc]) === false
  ? ok('the API-floor scan ignores a token that only appears in a comment')
  : fail('the API-floor scan ignores a token that only appears in a comment',
    'comment=' + apiUsedIn('KeyboardLayoutMap', [commentOnlySrc]) +
    ' code=' + apiUsedIn('KeyboardLayoutMap', [realUseSrc]));
// And every entry of the table must be a token the runtime can plausibly use, or
// the entry is dead weight that silently never fires.
const unusedFloorEntries = API_FLOORS.filter(([token]) => !apiUsedIn(token, runtimeCode));
unusedFloorEntries.length === 0
  ? ok('every API floor entry names an API the runtime calls (' + API_FLOORS.length + ')')
  : fail('every API floor entry names an API the runtime calls',
    unusedFloorEntries.map(([t]) => t).join(', ') + ' - drop the entry or restore the call');

// IMP-80: the table above scans JavaScript API tokens, so a manifest key newer
// than `minimum_chrome_version` was invisible - Chromium rejects the whole
// content_scripts entry, or silently ignores the key, on a browser that is too
// old, and the gate said nothing. These are the keys THIS manifest sets whose
// introduction is newer than the floor it declares; each row is the key name in
// `content_scripts[]` and the Chrome release that first honoured it.
//
// The floors are the real Chromium ones, not guesses:
//   match_about_blank        102 - crbug.com/1332004, shipped in M102
//   world                    111 - the `world: "MAIN"` content-script key, M111
//   match_origin_as_fallback 121 - the fallback-match key, M121
// An entry has to name a key the manifest really sets, which the check below
// enforces, so a row cannot survive as dead weight the way the GAP-19 API rows
// did.
const MANIFEST_KEY_FLOORS: Array<[string, number]> = [
  ['match_about_blank', 102],
  ['world', 111],
  ['match_origin_as_fallback', 121]
];
/**
 * Manifest content_scripts keys that need a newer Chrome than the declared floor.
 *
 * IMP-80: kept as a function so scripts/tests/meta.ts can drive the real table on
 * a seeded manifest instead of a copy - a floor table nothing exercises is a
 * table that can be edited into vacuity.
 * @param {Record<string, any>} manifest - The parsed manifest.
 * @param {Array<[string, number]>} table - Key -> Chrome floor rows.
 * @returns {string[]} One `<key> needs <floor>` entry per breach.
 */
function manifestFloorBreachesIn (manifest, table) {
  const scripts = (manifest && manifest.content_scripts) || [];
  const mcvNum = Number(String((manifest && manifest.minimum_chrome_version) || '0')) || 0;
  const breaches = [];
  (table || []).forEach(([key, floor]) => {
    const used = scripts.some((entry) => entry && entry[key] !== undefined);
    if (used && mcvNum < floor) breaches.push(key + ' needs ' + floor);
  });
  return breaches;
}
const manifestFloorBreaches = manifestFloorBreachesIn(manifest, MANIFEST_KEY_FLOORS);
manifestFloorBreaches.length === 0
  ? ok('minimum_chrome_version covers every manifest key the runtime sets')
  : fail('minimum_chrome_version covers every manifest key the runtime sets',
    manifestFloorBreaches.join(', '));
// Both directions, or the table is decorative: a key the manifest does not set
// must not raise the floor, and one it does must.
const floorProbeManifest = { minimum_chrome_version: '100', content_scripts: [{ world: 'MAIN' }] };
manifestFloorBreachesIn(floorProbeManifest, [['world', 111]]).join(',') === 'world needs 111' &&
  manifestFloorBreachesIn(
    { minimum_chrome_version: '114', content_scripts: [{ world: 'ISOLATED' }] },
    [['match_origin_as_fallback', 121]]
  ).length === 0
  ? ok('the manifest-key floor scan reads the keys the manifest really sets')
  : fail('the manifest-key floor scan reads the keys the manifest really sets',
    manifestFloorBreachesIn(floorProbeManifest, [['world', 111]]).join(', '));
// And every row must name a key this manifest actually sets (the GAP-19 rule):
// a row for a key nobody uses can never fire.
const unusedManifestFloorRows = MANIFEST_KEY_FLOORS
  .filter(([key]) => !((manifest && manifest.content_scripts) || [])
    .some((entry) => entry && entry[key] !== undefined))
  .map(([key]) => key);
unusedManifestFloorRows.length === 0
  ? ok('every manifest-key floor row names a key the manifest sets (' + MANIFEST_KEY_FLOORS.length + ')')
  : fail('every manifest-key floor row names a key the manifest sets',
    unusedManifestFloorRows.join(', ') + ' - drop the row or set the key');

section('namespace discipline');
// P2: this only listed five exact tokens (fpConfig, fp_, fpHook, fpPRNG, __fp),
// so a bare `fp` identifier - or any other prefixed name such as fpSeed - slipped
// through even though `fp` is the retired namespace. Match the prefix with a word
// boundary instead of enumerating spellings.
const LEGACY_FP = /\bfp[A-Za-z0-9_]*\b|__fp/;
const legacyHits = [];
// Only executable sources are scanned for the retired prefix. README.md and
// AGENTS.md necessarily *name* the retired namespace when they state the rule,
// so scanning prose would make the rule unstateable. Comments inside code are
// stripped for the same reason.
// CRLF matters: with Windows line endings a trailing \r defeats the end-anchor
// used below (there is no `m` flag), so normalize the endings first - which is
// what dropComments above already does.
jsFiles.concat([join(ROOT, 'manifest.json')]).forEach((file) => {
  if (!existsSync(file)) return;
  dropComments(text(file)).split(String.fromCharCode(10)).forEach((line, i) => {
    if (LEGACY_FP.test(line)) legacyHits.push(rtRel(file) + ':' + (i + 1));
  });
});
legacyHits.length === 0 ? ok('no legacy fp* identifiers') : fail('no legacy fp* identifiers', legacyHits.slice(0, 10).join(', '));

// Architecture section 2: every ss* global must be non-enumerable, otherwise a
// single Object.keys(globalThis) exposes the extension. The list in
// core/stealth.js was a partial enumeration that drifted silently - each helper
// added after it was written stayed enumerable. Derive the names the runtime
// actually assigns and require each to be concealed.
const ASSIGN_RE = /globalThis\.(ss[A-Za-z0-9_]*)\s*=/g;
const assigned = new Set();
jsFiles.forEach((file) => {
  if (file.endsWith('stealth.js')) return;
  const src = text(file);
  let m;
  while ((m = ASSIGN_RE.exec(src)) !== null) assigned.add(m[1]);
});
const stealthSrc = text(rt('core/stealth.js'));
const leaked = [];
assigned.forEach((name) => {
  if (stealthSrc.indexOf("'" + name + "'") !== -1) return;
  const at = Math.max(stealthSrc.indexOf('globalThis, "' + name + '"'), stealthSrc.indexOf("globalThis, '" + name + "'"));
  if (at !== -1 && stealthSrc.slice(at, at + 400).indexOf('enumerable: false') !== -1) return;
  leaked.push(name);
});
leaked.length === 0
  ? ok('every ss* global is concealed from enumeration')
  : fail('every ss* global is concealed from enumeration', leaked.join(', '));

section('network guard');
// Project rule: the runtime never talks to the network. Nothing scanned for it,
// so a fetch() or a WebSocket could have landed in a content script unnoticed.
// The rule table below is the same shape used by the lint pass; the URLs in
// comments are ignored by stripping line comments first.
const NETWORK_API = /(^|[^.\w])(fetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon\s*\(|navigator\.serviceWorker\s*\.register)/;
// IMP-82: this section used to declare its own `stripLineComments`, a second
// implementation of the helper scripts/lib/source-scan.ts exports - and a
// DIFFERENT one: it truncated trailing comments and normalised CRLF, while the
// shared one drops whole-line comments and keeps the body byte-for-byte. Two
// spellings of "comments are gone" is how one check reads a residue another one
// does not, so the shared helper is the only one left. CRLF still matters (there
// is no `m` flag, so a trailing \r defeats an end-anchor), and the shared helper
// normalises the endings for the whole-line form it drops.
const networkHits = [];
jsFiles.forEach((file) => {
  const src = stripLineComments(text(file));
  src.split(String.fromCharCode(10)).forEach((line, i) => {
    if (NETWORK_API.test(line)) networkHits.push(rtRel(file) + ':' + (i + 1));
  });
});
networkHits.length === 0
  ? ok('no network APIs in the runtime')
  : fail('no network APIs in the runtime', networkHits.slice(0, 10).join(', '));

// P7: the ring circumference must be read from the centralized
// globalThis.ssRingCircumference constant, not hard-coded as the literal 251.3.
// A bare literal in popup.js or options.js means a radius change silently breaks
// the progress arc while every other check stays green.
section('ring circumference');
const ringJsFiles = ['popup/popup.js', 'options/options.js'];
const ringLeaks = ringJsFiles.filter((rel) => {
  const src = stripLineComments(text(rt(rel)));
  // Allow the defensive `|| 251.3` fallback that guards against a failed
  // config-schema.js load; flag any other bare literal.
  const cleaned = src.replace(/ssRingCircumference\s*\|\|\s*251\.3/g, '');
  return /\b251\.3\b/.test(cleaned);
});
ringLeaks.length === 0
  ? ok('no raw 251.3 literal in popup/options JS')
  : fail('no raw 251.3 literal in popup/options JS', ringLeaks.join(', '));

section('preset single source');
// BUG-3: the Options page used to keep its own preset table beside the schema's
// and the two disagreed on canvasNoiseStrength, webglJitter and
// audioNoiseStrength, so the profile dropdown and the preset buttons wrote
// different values for one profile name. Pin that options.js reads the schema
// table and declares no second copy.
const optionsPresetSrc = text(rt('options/options.js'));
const presetChecks = [
  ['options.js reads the schema preset table', optionsPresetSrc.includes('ssConfigSchema.presets')],
  ['options.js declares no second preset table', !/const\s+presets\s*=\s*\{/.test(optionsPresetSrc)]
];
const presetFailures = presetChecks.filter(([, pass]) => !pass).map(([label]) => label);
presetFailures.length === 0
  ? ok('the preset table has exactly one definition')
  : fail('the preset table has exactly one definition', presetFailures.join(', '));

section('config coverage');
// IMP-1: saltGuardIntervalMinutes and rotationReloadScope were read by the
// service worker but rendered by no control, so they could only be changed by
// hand-editing storage. A new schema key must not repeat that: every default
// has to be rendered by a GROUPS entry or listed in ADVANCED_ONLY with a
// reason.
const optionsSrcForCoverage = text(rt('options/options.js'));
const groupsAt = optionsSrcForCoverage.indexOf('const GROUPS = {');
const groupsEnd = groupsAt === -1 ? -1 : optionsSrcForCoverage.indexOf('\n};', groupsAt);
const groupsBlock = groupsAt !== -1 && groupsEnd !== -1
  ? optionsSrcForCoverage.slice(groupsAt, groupsEnd)
  : '';
const renderedKeys = new Set((groupsBlock.match(/key:\s*'([A-Za-z0-9_]+)'/g) || [])
  .map((m) => m.replace(/^key:\s*'/, '').replace(/'$/, '')));
// Deliberately not a UI control:
//   mode           - schema's flat alias for webrtc.mode; the UI renders webrtcMode
//   blockIPLeak    - legacy WebRTC boolean, superseded by the webrtcMode tri-state
//   forceRelay     - legacy WebRTC boolean, superseded by the webrtcMode tri-state
//   enableCanvasNoise / enableWebGLMasking / enableAudioNoise
//                  - legacy per-surface flags, superseded by the
//                    enable<X>Protection masters they duplicated; the hooks
//                    still honour an explicit `false` so old configs work
// IMP-83: `noiseOverrides` used to be listed here. The key left the schema in
// IMP-17(b) - it lives at ss_site_settings[origin].noiseOverrides now - and the
// exemption outlived it, which is the exact class the stale-exemption check
// below exists for. The per-origin container is edited in the Sites/overrides
// panes, so it needs no exemption from a FLAT-key coverage check at all.
const ADVANCED_ONLY = new Set(['mode', 'blockIPLeak', 'forceRelay',
  'enableCanvasNoise', 'enableWebGLMasking', 'enableAudioNoise']);
const schemaSandbox: any = {};
try {
  new Function('globalThis', text(rt('core/config-schema.js')))(schemaSandbox);
} catch (err) {
  fail('config-schema.js loads for the coverage check', err.message);
}
const schemaFlatKeys = Object.keys(schemaSandbox.ssFlatDefaults || {});
const unrenderedKeys = schemaFlatKeys.filter((k) => !renderedKeys.has(k) && !ADVANCED_ONLY.has(k));
schemaFlatKeys.length >= 30
  ? ok('config coverage reads every schema default')
  : fail('config coverage reads every schema default', String(schemaFlatKeys.length));
// A positive control: an empty GROUPS scan would make the next check vacuous.
renderedKeys.size >= 25
  ? ok('the rendered-key scan found the GROUPS table')
  : fail('the rendered-key scan found the GROUPS table', String(renderedKeys.size));
unrenderedKeys.length === 0
  ? ok('every schema setting is rendered in Options or explicitly excluded')
  : fail('every schema setting is rendered in Options or explicitly excluded', unrenderedKeys.join(', '));
// IMP-83: and the exemption list itself must not outlive the keys it excuses. A
// stale ADVANCED_ONLY entry reads as a reviewed decision while widening the set
// of keys the coverage check refuses to look at, so it is a failure - the same
// rule the MAIN-world boolean whitelist above already enforces.
const staleAdvancedOnly = staleExemptionsIn(Array.from(ADVANCED_ONLY), schemaFlatKeys);
staleAdvancedOnly.length === 0
  ? ok('every ADVANCED_ONLY entry still names a schema key (' + ADVANCED_ONLY.size + ')')
  : fail('every ADVANCED_ONLY entry still names a schema key',
    staleAdvancedOnly.join(', ') + ' - drop the entry or restore the key');

section('statistics contract');
// IMP-4: the ordered counter list lives in core/config-schema.js so the popup,
// the Options page and these gates share one definition. It has to agree with
// the labels stats_tracker.js increments and with the aggregates the service
// worker writes, or a surface silently stops being counted.
const ssStatCats = schemaSandbox.ssStatCategories || [];
const ssStatIds = ssStatCats.map((entry) => entry && entry.id);
const trackerLocalBlock = (trackerSrc.match(/const localStats = \{([\s\S]*?)\};/) || [])[1] || '';
// Parse the block line by line: the last entry in localStats (`touchReads: 0`)
// has no trailing comma, so a `: 0,` pattern counted only 12 of the 13
// counters and reported a mismatch that did not exist.
const trackerLocalIds = trackerLocalBlock
  .split(String.fromCharCode(10))
  .map((line) => (line.match(/^\s*([a-zA-Z]+):\s*0\b/) || [])[1])
  .filter(Boolean);
const serviceWorkerSrc = text(rt('background/service-worker.js'));
const statContractChecks = [
  ['the shared counter list is exported', ssStatCats.length >= 10],
  ['every category has a service-worker aggregate',
    ssStatCats.every((entry) => entry && typeof entry.field === 'string' && serviceWorkerSrc.indexOf(entry.field + ':') !== -1)],
  ['the shared list matches the tracker labels',
    ssStatIds.length === trackerLocalIds.length && ssStatIds.every((id, i) => id === trackerLocalIds[i])],
  ['the summing helper is exported', typeof schemaSandbox.ssSumStats === 'function'],
  // IMPROVEMENTS-B2: accumulateStatistics() now drops any key outside this list,
  // so the worker's copy has to be the schema's list. The worker realm loads no
  // core/ file (the manifest declares a single background script), which is why
  // the list is a literal there and a gate here.
  ['the worker accepts exactly the shared delta keys',
    (() => {
      const block = (serviceWorkerSrc.match(/const STAT_DELTA_KEYS = \[([\s\S]*?)\];/) || [])[1] || '';
      const workerIds = (block.match(/'([A-Za-z0-9_]+)'/g) || []).map((t) => t.slice(1, -1));
      return workerIds.length === ssStatIds.length &&
        workerIds.every((id, i) => id === ssStatIds[i]);
    })()],
  ['the worker caps the pending origins window',
    /const MAX_PENDING_ORIGINS = \d+;/.test(serviceWorkerSrc)],
  ['the popup sums through the shared helper', text(rt('popup/popup.js')).includes('ssSumStats(stats)')],
  ['the options page sums through the shared helper', text(rt('options/options.js')).includes('ssSumStats(stats)')],
  ['neither UI hand-sums the totals',
    !/totalCanvasReads \|\| 0\) \+/.test(text(rt('popup/popup.js'))) &&
    !/totalCanvasReads \|\| 0\) \+/.test(text(rt('options/options.js')))]
];
const statContractFailures = statContractChecks.filter(([, pass]) => !pass).map(([label]) => label);
statContractFailures.length === 0
  ? ok('the statistics list has one definition across UI, tracker and worker')
  : fail('the statistics list has one definition across UI, tracker and worker', statContractFailures.join(', '));

section('diagnostics export');
// FEAT-3: a diagnostics export used to ship hook health only, so a reported
// bug could not be reproduced against the settings that produced it. The
// export now carries the normalized+validated config. The salt is the one
// thing that must never travel: it is the root of every derived identity, so
// a file containing it would clone the exporter fingerprints onto any browser
// it was imported into. Scope the salt assertion to this one function - other
// code in the file legitimately mentions storage keys.
const diagnosticsExportSrc = text(rt('options/options.js'));
const diagStart = diagnosticsExportSrc.indexOf('async function exportDiagnosticsToFile');
const diagEnd = diagnosticsExportSrc.indexOf('async function renderSites');
const diagBody = diagStart === -1 ? '' : diagnosticsExportSrc.slice(diagStart, diagEnd === -1 ? undefined : diagEnd);
const diagnosticsExportChecks = [
  ['the diagnostics export function is present', diagBody.length > 0],
  ['the diagnostics export carries the effective config', diagBody.indexOf('config: validated.valid') !== -1],
  ['the exported config is normalized and validated first',
    diagBody.indexOf('ssNormalizeConfig') !== -1 && diagBody.indexOf('ssValidateConfig') !== -1],
  // Scan executable code only: the function explains in prose that the salt
  // is never included, and a raw substring scan flagged that very comment.
  ['the diagnostics export never reads the salt',
    stripLineComments(diagBody).indexOf('ss_salt') === -1]
];
const diagnosticsExportFailures = diagnosticsExportChecks.filter(([, pass]) => !pass).map(([label]) => label);
diagnosticsExportFailures.length === 0
  ? ok('the diagnostics export carries the config but never the salt')
  : fail('the diagnostics export carries the config but never the salt', diagnosticsExportFailures.join(', '));

section('timed pause');
// FEAT-1: a pause that expires on its own. Enforcement must live in the content
// script (a timer cannot be relied on), cleanup in the worker, and the control
// in Options - so all three halves are pinned together. An unparseable value
// must stay indefinite, otherwise a hand-edited entry disables protection.
const pauseBootSrc = text(rt('content/bootstrap.js'));
const pauseOptionsSrc = text(rt('options/options.js'));
const pauseOptionsCss = text(rt('options/options.css'));
const popupSrc = text(rt('popup/popup.js'));
const pauseConfigSrc = text(rt('core/config.js'));
const timedPauseChecks = [
  // CORE-03: bootstrap no longer re-implements the rule; it asks the predicate.
  ['bootstrap asks the shared predicate', pauseBootSrc.includes('globalThis.ssOriginEnabled')],
  ['bootstrap no longer re-parses pausedUntil', !pauseBootSrc.includes('Date.parse(siteSetting.pausedUntil)')],
  ['a lapsed pause resumes protection', pauseConfigSrc.includes('return untilMs <= reference')],
  ['a numeric pausedUntil is understood', pauseConfigSrc.includes("typeof until === 'number'")],
  ['an unparseable pause stays indefinite', pauseConfigSrc.includes('reportCorruptPause(until)')],
  ['the worker sweeps lapsed pauses', serviceWorkerSrc.includes('sweepExpiredPauses')],
  ['the sweep runs on the salt-guard alarm', /SALT_GUARD_ALARM[\s\S]{0,200}sweepExpiredPauses\(\)/.test(serviceWorkerSrc)],
  ['options offers a timed pause', pauseOptionsSrc.includes("'Pause 1h'")],
  ['the status label shows the expiry', pauseOptionsSrc.includes('Protection paused until')],
  ['the import sanitizer normalizes pausedUntil', pauseOptionsSrc.includes('cleaned.pausedUntil = new Date(pausedUntilMs).toISOString()')],
  ['resuming clears the expiry', pauseOptionsSrc.includes('delete current[origin].pausedUntil')]
];
const timedPauseFailures = timedPauseChecks.filter(([, pass]) => !pass).map(([label]) => label);
timedPauseFailures.length === 0
  ? ok('a timed pause is enforced, swept and reversible')
  : fail('a timed pause is enforced, swept and reversible', timedPauseFailures.join(', '));

section('rotation history is not kept');
// The rotation log (`ss_rotation_history`) is retired on purpose: this extension
// runs with high privileges, so it persists the least it can and a per-rotation
// timeline is not what debugging needs - `ss_diagnostics` already carries the
// failures. Pin the removal at both ends, so a log nobody renders cannot come
// back as a key nobody clears, and pin the startup sweep that drops the array a
// profile still holds.
// The sweep has to live inside the startup seeding, not anywhere in the worker:
// a removal in a rotation path would run on every rotation instead of once.
const initStart = serviceWorkerSrc.indexOf('async function initializeStorageInner');
const initBody = initStart === -1
  ? ''
  : serviceWorkerSrc.slice(initStart, initStart + 1200);
const historyChecks = [
  ['the worker no longer declares the history key', !serviceWorkerSrc.includes('ss_rotation_history') || serviceWorkerSrc.includes("remove('ss_rotation_history')")],
  // IMP-116: both UIs name the retired key once, in a comment saying nothing
  // writes it, so the check is for a write rather than for the word.
  ['no rotation history is recorded',
    !serviceWorkerSrc.includes('recordRotationHistory') &&
    !/set\(\s*\{[\s\S]{0,40}ss_rotation_history/.test(popupSrc)],
  // IMP-116: the options page mentions the retired key once, in the comment that
  // says nothing writes it - so the check is for a READ, not for the word.
  ['the options page neither reads nor renders the log',
    !/storage\.local\.get\(\[?\s*'ss_rotation_history'/.test(pauseOptionsSrc) &&
    !pauseOptionsSrc.includes('rotationHistoryBody')],
  ['the retired key is swept on startup', initBody.indexOf("remove('ss_rotation_history')") !== -1],
  ['the history card styles are gone', !pauseOptionsCss.includes('rotation-history')],
  ['the manual-rotation status line clears the button', /#nextRotation\s*\{[^}]*margin-top/.test(pauseOptionsCss)]
];
const historyFailures = historyChecks.filter(([, pass]) => !pass).map(([label]) => label);
historyFailures.length === 0
  ? ok('no rotation history is recorded, rendered or left behind')
  : fail('no rotation history is recorded, rendered or left behind', historyFailures.join(', '));

section('settings filter');
// FEAT-4: one filter box across every pane. It must stay a pure DOM filter: the
// typed value is compared against textContent, never written to storage and
// never injected as markup.
const filterChecks = [
  ['the filter input exists', pauseOptionsSrc.includes("input.id = 'settingsFilter'")],
  ['the filter is labelled for assistive tech', pauseOptionsSrc.includes("setAttribute('aria-label', 'Filter settings')")],
  ['the filter hides non-matching rows', pauseOptionsSrc.includes('row.hidden =')],
  ['the filter matches on textContent', pauseOptionsSrc.includes('row.textContent.toLowerCase()')],
  ['the filter writes nothing to storage', !/settingsFilter[\s\S]{0,400}chrome\.storage/.test(pauseOptionsSrc)]
];
const filterFailures = filterChecks.filter(([, pass]) => !pass).map(([label]) => label);
filterFailures.length === 0
  ? ok('the settings filter is a pure, labelled DOM filter')
  : fail('the settings filter is a pure, labelled DOM filter', filterFailures.join(', '));

section('settings sync');
// IMP-5: chrome.storage.sync is a write-only mirror unless the user can pull it
// back, and a mirror whose semantics are undocumented is a trap - a second
// machine silently keeps its own settings forever. Pin the validated pull path
// and the documented local-wins rule together.
const syncOptionsSrc = text(rt('options/options.js'));
const syncChecks = [
  ['options can pull the synced config', syncOptionsSrc.includes('pullConfigFromSync')],
  ['the pull normalizes then validates',
    // IMP-71 added the lastError read inside the callback, so the normalize and
    // validate calls sit further from the function head than they used to.
    /pullConfigFromSync[\s\S]{0,1600}ssNormalizeConfig[\s\S]{0,900}ssValidateConfig/.test(syncOptionsSrc)],
  ['the pull writes only ssConfig', syncOptionsSrc.includes('set({ ssConfig: cleaned })')],
  ['the pull control exists and is labelled',
    syncOptionsSrc.includes("'pullSyncBtn'") && syncOptionsSrc.includes('Pull settings from sync')],
  ['the pull never reads the salt',
    !/pullConfigFromSync[\s\S]{0,900}ss_salt/.test(syncOptionsSrc)]
];
const syncFailures = syncChecks.filter(([, pass]) => !pass).map(([label]) => label);
syncFailures.length === 0
  ? ok('the synced config can be pulled back through the validated path')
  : fail('the synced config can be pulled back through the validated path', syncFailures.join(', '));

section('options wiring');
// GAP-34: the two sections above check that the filter and the sync pull are
// IMPLEMENTED; neither could see that they are no longer CALLED. This is the
// same assertion `scripts/tests/options.ts` already makes for
// `installGroupResets`, generalised to every installer in the file, and it fails
// on an empty install list as well: deleting the features outright must not look
// like a clean sweep.
const wiring = installWiringDiff(pauseOptionsSrc);
const wiringFailures = [];
if (!wiring.hasMain) wiringFailures.push('no main() found');
if (wiring.defined.length === 0) wiringFailures.push('no install*() feature found, so nothing was compared');
if (wiring.unwired.length > 0) wiringFailures.push('defined but never called from main(): ' + wiring.unwired.join(', '));
wiringFailures.length === 0
  ? ok('every Options installer is called from main() (' + wiring.defined.length + ')')
  : fail('every Options installer is called from main()', wiringFailures.join('; '));
// Positive control: the same helper on a mutated COPY of the real file, with the
// `installSyncPull();` call line deleted. A helper that reported nothing here
// would make the check above vacuous - and this is exactly the edit the audit
// performed to prove the old gate was blind to it.
const unwiredCopy = pauseOptionsSrc.replace(/^ *installSyncPull\(\);$/m, '');
const unwiredDiff = installWiringDiff(unwiredCopy);
unwiredCopy !== pauseOptionsSrc && unwiredDiff.unwired.join() === 'installSyncPull'
  ? ok('the wiring check names an installer main() stopped calling')
  : fail('the wiring check names an installer main() stopped calling',
    unwiredCopy === pauseOptionsSrc ? 'the seeded edit did not apply' : unwiredDiff.unwired.join() || '(nothing reported)');
// Second control: a call that sits in a function main() never reaches is not
// wiring. Without this, moving every call into a dead helper would pass.
const elsewhere = [
  'function installAlpha() { return 1; }',
  'function deadHelper() { installAlpha(); }',
  'async function main() {',
  '  return 0;',
  '}'
].join(String.fromCharCode(10));
installWiringDiff(elsewhere).unwired.join() === 'installAlpha'
  ? ok('the wiring check requires the call inside main(), not anywhere in the file')
  : fail('the wiring check requires the call inside main(), not anywhere in the file',
    JSON.stringify(installWiringDiff(elsewhere)));

section('UI safety');
const innerHtmlHits = jsFiles.filter((f) => (f.indexOf('popup') !== -1 || f.indexOf('options') !== -1) && text(f).indexOf('innerHTML') !== -1);
innerHtmlHits.length === 0 ? ok('no innerHTML in popup/options controllers') : fail('no innerHTML in popup/options', innerHtmlHits.join(', '));

section('per-site allowlist');
// Feature 7.6: ss_site_settings was named in the storage contract from the
// start, but nothing in the UI ever wrote it - the documented "pause protection
// on this site" flow simply did not exist, and no gate would have noticed
// because the key itself was legal. The options page now owns the list, so pin
// both halves: the markup the handler binds to, and the fact that it stores a
// normalized ORIGIN rather than the raw typed string (the runtime matches by
// page origin, so `example.com/` or `http://example.com` would never match).
const optionsHtmlSrc = text(join(ROOT, 'options', 'options.html'));
const optionsJsSrc = text(rt('options/options.js'));
const siteChecks = [
  ['options markup ships the site list and the add control',
    optionsHtmlSrc.includes('id="siteList"') &&
    optionsHtmlSrc.includes('id="newSiteInput"') &&
    optionsHtmlSrc.includes('id="addSiteBtn"')],
  ['the add handler normalizes the typed value to an origin',
    optionsJsSrc.includes('new URL(') && optionsJsSrc.includes('.origin')],
  ['the add handler writes a disabled entry into ss_site_settings',
    optionsJsSrc.includes('ss_site_settings') && /enabled:\s*false/.test(optionsJsSrc)],
  ['the list offers a resume path that clears the entry',
    /delete current\[origin\]/.test(optionsJsSrc)]
];
const siteFailures = siteChecks.filter(([, pass]) => !pass).map(([label]) => label);
siteFailures.length === 0
  ? ok('per-site allowlist UI writes and clears ss_site_settings')
  : fail('per-site allowlist UI writes and clears ss_site_settings', siteFailures.join(', '));

section('storage contract');
// Per AGENTS.md §6: the only storage keys the extension may write.
// 'ss_salt:' is the per-origin form: core/salts.js stores one salt per origin as
// 'ss_salt:<origin>', so the prefix itself is a legal key token.
// 'ss_salt_generation' and 'ss_tab_gen_' are internal bfcache-guard keys
// (background/service-worker.js Feature 5.4) used as variables, not literals.
// 'ss_rotation_history' is retired: nothing writes it any more, and the only
// remaining use is the startup sweep that removes it from a profile that still
// holds the old array. It stays in this set so that sweep is a known key rather
// than a contract violation.
const ALLOWED_KEYS = new Set(['ssConfig', 'ss_salt', 'ss_salt:', 'ss_stats', 'ss_site_settings', 'ss_rotation_info', 'ss_rotation_history', 'ss_diagnostics', 'ss_salt_generation', 'ssConfigResetAt']);
// Keys constructed by appending a variable suffix (e.g. ss_tab_gen_<tabId>).
// SHAPE-29: 'ss_inject_' was missing while background/service-worker.js wrote
// `MAIN_INJECT_STAMP_PREFIX + documentId`, i.e. `ss_inject_<documentId>`. The
// scan below also missed it, because it only resolved literals declared as
// `const NAME = 'literal'` inside a storage-call window - so the gate reported
// "every storage key matches the contract" about a key family it never saw.
const ALLOWED_PREFIXES = ['ss_tab_gen_', 'ss_inject_'];
function isAllowedKey (key) {
  if (ALLOWED_KEYS.has(key)) return true;
  return ALLOWED_PREFIXES.some(function (p) { return key.startsWith(p); });
}
// P2: this used to look only at chrome.storage.local with single-quoted
// literals. A stray key written to .sync or .session broke the same contract,
// and core/salts.js writes its keys with double quotes, so the old check never
// saw them at all. Scan every area and both quote styles.
const AREA_RE = /chrome\.storage\.(local|session|sync)/;
const KEY_TOKEN_RE = /'([^']*)'|"([^"]*)"/g;
// Quoted tokens that appear on a storage line but are provably not keys:
// the `typeof chrome !== "undefined"` guards and the area names themselves.
const NOT_A_KEY = new Set(['undefined', 'function', 'object', 'boolean', 'string', 'number', 'symbol', 'local', 'session', 'sync', 'managed']);
// P2: keys defined as const/let declarations (e.g.
// const SALT_GENERATION_KEY = 'ss_salt_generation') never appear as literals
// on chrome.storage.* lines — they are passed as [VAR] references instead, so
// the old scan never examined them. Pre-scan every direct assignment so those
// keys are resolved and checked too.
const CONST_DECL_RE = /(?:const|let)\s+(\w+)\s*=\s*(?:'([^']*)'|"([^"]*)")/g;
// [VAR_NAME] patterns in storage calls: chrome.storage.local.get([VAR]).
const BRACKET_RE = /\[(\w+)\]/g;
// { [VAR_NAME form in computed property keys: chrome.storage.local.set({ [VAR]: ... }).
const COMPUTED_PROP_RE = /\{\s*\[(\w+)/g;
// The scan lives in a function so the positive control below can exercise it
// with known-bad input. A gate that cannot fail on a seeded violation is not a
// gate, it is decoration.
function strayKeysIn (src) {
  const found = [];
  // Collect const/let -> literal mappings so we can resolve [VAR] references.
  const constDecls = new Map();
  let cm;
  CONST_DECL_RE.lastIndex = 0;
  while ((cm = CONST_DECL_RE.exec(src)) !== null) {
    const varName = cm[1];
    const literal = cm[2] !== undefined ? cm[2] : cm[3];
    if (literal && !NOT_A_KEY.has(literal) && !/[\s/.#]/.test(literal)) {
      constDecls.set(varName, literal);
    }
  }
  const lines = src.split(String.fromCharCode(10));
  lines.forEach((line, li) => {
    if (!AREA_RE.test(line)) return;
    // P2 (multi-line calls): a storage call split across lines put the area on
    // one line and the key literal on the next, so the old per-line skip never
    // examined the literal at all. Join a short forward window from each
    // chrome.storage.* reference before scanning it, so the key is seen even
    // when it does not share a line with the area token.
    // Clip the window to the storage call own arguments. A fixed 4-line
    // forward window also swallowed unrelated string literals on the lines
    // after a storage call, so a reason label such as origin-rotation was
    // reported as a stray storage key. Balance parentheses from the
    // chrome.storage token instead, and fall back to the fixed window when the
    // call does not close within the cap.
    let window = '';
    let depth = 0;
    let opened = false;
    const areaAt = line.search(AREA_RE);
    for (let j = li; j < Math.min(lines.length, li + 8); j++) {
      const seg = j === li ? line.slice(areaAt) : lines[j];
      window += (j === li ? seg : String.fromCharCode(10) + seg);
      for (let ci = 0; ci < seg.length; ci++) {
        const ch = seg[ci];
        if (ch === '(') { depth++; opened = true; }
        else if (ch === ')') depth--;
      }
      if (opened && depth <= 0) break;
    }
    if (!opened || depth > 0) window = lines.slice(li, li + 4).join(String.fromCharCode(10));
    let m;
    KEY_TOKEN_RE.lastIndex = 0;
    while ((m = KEY_TOKEN_RE.exec(window)) !== null) {
      const key = m[1] !== undefined ? m[1] : m[2];
      // Skip empty strings, prose, and anything path- or selector-shaped: the
      // only literals that can be storage keys are bare identifiers.
      if (!key || /[\s/.#]/.test(key)) continue;
      // A literal that is the right-hand side of an equality/typeof test is not
      // a storage key (e.g. the "undefined" in `typeof chrome !== "undefined"`).
      if (NOT_A_KEY.has(key)) continue;
      if (/(===|!==|typeof\s+)$/.test(window.slice(0, m.index))) continue;
      if (!isAllowedKey(key)) found.push(key);
    }
    // Resolve [VAR_NAME] and { [VAR_NAME references against const declarations:
    // e.g. chrome.storage.local.get([SALT_GENERATION_KEY]) where
    // SALT_GENERATION_KEY = 'ss_salt_generation', or
    // chrome.storage.session.set({ [TAB_STAMP_PREFIX + id]: value }) where
    // TAB_STAMP_PREFIX = 'ss_tab_gen_' (matched via prefix).
    let bm;
    BRACKET_RE.lastIndex = 0;
    while ((bm = BRACKET_RE.exec(window)) !== null) {
      const varName = bm[1];
      if (constDecls.has(varName)) {
        const resolved = constDecls.get(varName);
        if (!isAllowedKey(resolved)) found.push(resolved);
      }
    }
    let pm;
    COMPUTED_PROP_RE.lastIndex = 0;
    while ((pm = COMPUTED_PROP_RE.exec(window)) !== null) {
      const varName = pm[1];
      if (constDecls.has(varName)) {
        const resolved = constDecls.get(varName);
        if (!isAllowedKey(resolved)) found.push(resolved);
      }
    }
  });
  return found;
}

const strayKeys = [];
jsFiles.forEach((file) => {
  strayKeysIn(text(file)).forEach((key) => {
    strayKeys.push(rtRel(file) + ' -> ' + key);
  });
});
strayKeys.length === 0 ? ok('every storage key matches the contract') : fail('storage key contract', strayKeys.slice(0, 10).join(', '));

// SHAPE-29: the window scan above only sees keys that sit next to a
// chrome.storage call. A key assembled by a helper (`stampKey(id)` returning
// `'ss_inject_' + id`) or passed to a wrapper (`readKey('ss_salt')`) is invisible
// to it, and `ss_inject_` proved the hole was real: the family was written by
// the worker, documented in AGENTS.md, absent from ALLOWED_PREFIXES and absent
// from the docs, while the gate reported success. This second scan is
// deliberately blunt - EVERY `ss`-prefixed string literal in a runtime file must
// be a contract key or a contract prefix, wherever it appears - so a new key
// family cannot exist without the contract knowing about it.
// Only the snake_case family (`ss_...`) can be a storage key: `ssLoadConfig` and
// `ssConfigSchema` are the lowerCamel API globals, and `ss:`-prefixed tokens are
// message and event names. Its two camel-cased members, `ssConfig` and
// `ssConfigResetAt`, are covered by the storage-call scan above.
const KEY_LITERAL_RE = /'(ss_[A-Za-z0-9_]*)'|"(ss_[A-Za-z0-9_]*)"/g;
function strayKeyLiteralsIn (src) {
  const found = [];
  const body = stripLineComments(src);
  let m;
  KEY_LITERAL_RE.lastIndex = 0;
  while ((m = KEY_LITERAL_RE.exec(body)) !== null) {
    const key = m[1] !== undefined ? m[1] : m[2];
    if (!isAllowedKey(key)) found.push(key);
  }
  return found;
}
const literalKeys = [];
jsFiles.forEach((file) => {
  strayKeyLiteralsIn(text(file)).forEach((key) => {
    const rel = rtRel(file);
    if (literalKeys.indexOf(rel + ' -> ' + key) === -1) literalKeys.push(rel + ' -> ' + key);
  });
});
literalKeys.length === 0
  ? ok('every ss-prefixed literal in the runtime is a contract key')
  : fail('every ss-prefixed literal in the runtime is a contract key', literalKeys.slice(0, 10).join(', '));
// Both directions of the new scan need a positive control: an undeclared family
// must be reported, and a declared prefix must not be.
const literalProbe = strayKeyLiteralsIn('const k = stampKey(sender.documentId);\nconst s = \'ss_ghost_key\';');
const prefixProbe = strayKeyLiteralsIn('const n = \'ss_inject_\';\nconst c = \'ss_salt_generation\';');
// A global API name must not be read as a key, or every `globalThis.ss*`
// reference in core/ would be reported.
const globalProbe = strayKeyLiteralsIn('makeNonEnumerable(target, [\'ssLoadConfig\', \'ssConfigSchema\']);');
literalProbe.indexOf('ss_ghost_key') !== -1 && prefixProbe.length === 0 && globalProbe.length === 0
  ? ok('the literal scan flags an undeclared key family and ignores API globals')
  : fail('the literal scan flags an undeclared key family and ignores API globals',
    'ghost=' + JSON.stringify(literalProbe) + ' known=' + JSON.stringify(prefixProbe) +
    ' globals=' + JSON.stringify(globalProbe));

// Positive control: the scan must catch stray keys in three shapes:
// 1. a literal on a storage line (same-line),
// 2. a literal on a storage line (multi-line forward window),
// 3. a const-declared key resolved through a [VAR] reference.
const srcSame = 'chrome.storage.local.get(["ss_typo"], cb);';
const srcMulti = 'chrome.storage.local.get(\n  ["ss_typo"],\n  cb\n);';
const srcConst = 'const K = \'ss_typo\';\nchrome.storage.local.get([K], cb);';
const controlSameLine = strayKeysIn(srcSame).indexOf('ss_typo') !== -1;
const controlMultiLine = strayKeysIn(srcMulti).indexOf('ss_typo') !== -1;
const controlConstRef = strayKeysIn(srcConst).indexOf('ss_typo') !== -1;
controlSameLine && controlMultiLine && controlConstRef
  ? ok('the storage scan catches literal and const-declared stray keys')
  : fail('the storage scan catches literal and const-declared stray keys',
    'same=' + controlSameLine + ' multi=' + controlMultiLine + ' const=' + controlConstRef);

section('storage docs');
// IMP-12: the README table is the documented half of the same contract, and it
// drifted exactly as far as prose always does - `ss_rotation_history` was
// written by the worker and rendered by Options while the README listed six
// keys, and the `ss_site_settings` shape had lost `reason` and `pausedUntil`.
// The diff is deliberately ONE-WAY: every key the code may write has to be
// documented, because that is the direction that leaves a maintainer guessing.
// A documented key the code never writes is not failed here - ALLOWED_KEYS is
// the contract and the scan above already holds the code to it.
function readmeStorageKeys (md) {
  // GATE-14: SECURITY.md's key table is the same contract under a different
  // heading, and it had drifted further than the README's - it omitted
  // `ss_rotation_history` and `ssConfigResetAt` while claiming everything lived
  // in one storage area. Both documents are parsed by this one function, so a
  // new key cannot be documented in one place and forgotten in the other.
  // SHAPE-30: PRIVACY.md ships to users and its table is called `## What the
  // extension stores`, a third heading this parser did not know, so the one
  // document a reviewer actually reads was the one document no check read.
  const headings = ['## Storage contract', '## Data handling', '## What the extension stores'];
  let heading = -1;
  for (let i = 0; i < headings.length && heading === -1; i++) heading = md.indexOf(headings[i]);
  if (heading === -1) return [];
  const after = md.slice(heading + 1);
  const next = after.indexOf(String.fromCharCode(10) + '## ');
  const block = next === -1 ? after : after.slice(0, next);
  const keys = [];
  block.split(String.fromCharCode(10)).forEach((line) => {
    // The key column of a markdown table row, e.g. | `ss_salt` | hex | owner |.
    const m = line.match(/^\|\s*`([^`]+)`\s*\|/);
    if (!m) return;
    // Normalize the documented variants to the canonical key: `ss_salt:<origin>`
    // is the per-origin form of ss_salt and `ss_tab_gen_<tabId>` is a prefix.
    const key = m[1].split(':')[0].split('<')[0].trim();
    if (keys.indexOf(key) === -1) keys.push(key);
  });
  return keys;
}
// The one-way diff the gate reports on. Kept separate from the parse so
// scripts/tests/meta.ts can drive it with synthetic tables and a synthetic
// key list (see that file for the seeded cases).
function undocumentedStorageKeys (markdown, contractKeys) {
  const documented = readmeStorageKeys(markdown);
  return contractKeys.filter((key) => documented.indexOf(key) === -1);
}
if (!existsSync(join(ROOT, 'README.md'))) {
  fail('README.md exists for the storage docs check');
} else {
  // 'ss_salt:' is the scan's token for the per-origin form; the table documents
  // it inside the ss_salt row, so only the canonical key counts.
  const contractKeys = [];
  ALLOWED_KEYS.forEach((key) => { if (key !== 'ss_salt:') contractKeys.push(key); });
  const undocumentedKeys = undocumentedStorageKeys(text(join(ROOT, 'README.md')), contractKeys);
  undocumentedKeys.length === 0
    ? ok('README storage table documents every contract key')
    : fail('README storage table documents every contract key', undocumentedKeys.join(', '));
  // GATE-14: the security policy ships the same table to users who never read
  // the README, so it is held to the same contract.
  if (!existsSync(join(ROOT, 'SECURITY.md'))) {
    fail('SECURITY.md exists for the storage docs check');
  } else {
    const securityKeys = undocumentedStorageKeys(text(join(ROOT, 'SECURITY.md')), contractKeys);
    securityKeys.length === 0
      ? ok('SECURITY.md data-handling table documents every contract key')
      : fail('SECURITY.md data-handling table documents every contract key', securityKeys.join(', '));
  }
  // SHAPE-30: PRIVACY.md is the policy the store listing links to, and it
  // under-declared both halves of the contract - two permissions and two storage
  // keys were missing while it claimed everything lived in storage.local.
  if (!existsSync(join(ROOT, 'PRIVACY.md'))) {
    fail('PRIVACY.md exists for the policy checks');
  } else {
    const privacyText = text(join(ROOT, 'PRIVACY.md'));
    const privacyKeys = undocumentedStorageKeys(privacyText, contractKeys);
    privacyKeys.length === 0
      ? ok('PRIVACY.md documents every contract key')
      : fail('PRIVACY.md documents every contract key', privacyKeys.join(', '));
    // The permission list is a manifest fact, so it is derived from the manifest
    // instead of being trusted to prose. A permission the policy does not name
    // is a permission the user was never told about.
    const declaredPermissions = (manifest && Array.isArray(manifest.permissions)) ? manifest.permissions : [];
    const undocumentedPermissions = undocumentedPermissionsIn(privacyText, declaredPermissions);
    declaredPermissions.length > 0 && undocumentedPermissions.length === 0
      ? ok('PRIVACY.md names every permission the manifest declares')
      : fail('PRIVACY.md names every permission the manifest declares',
        undocumentedPermissions.join(', ') || 'manifest declares no permissions');
    // Positive control: the same helper must flag a policy table that omits a
    // permission the manifest declares (GAP-18: run the helper, not a copy).
    const probePolicy = '| Permission | Reason |\n|---|---|\n| `storage` | Save settings. |';
    const probePermissions = undocumentedPermissionsIn(probePolicy, ['storage', 'browsingData']);
    probePermissions.join() === 'browsingData' &&
      undocumentedPermissionsIn(probePolicy, ['storage']).length === 0
      ? ok('the permission check flags a policy that omits one')
      : fail('the permission check flags a policy that omits one', JSON.stringify(probePermissions));
    // The reverse direction. The check above only proves the manifest is a subset
    // of the policy, so a permission the manifest does NOT declare could be named
    // in PRIVACY.md or the README forever: `tabs` was documented in both while
    // the manifest never asked for it (the tab URL arrives with host_permissions).
    // A user reading a permission the extension does not hold is told the wrong
    // thing about their own browser.
    const declaredSet = new Set(declaredPermissions);
    const knownChromeApis = new Set(['tabs', 'scripting', 'storage', 'alarms', 'notifications', 'browsingData']);
    const phantomPermissions = (doc) => {
      const named = (String(doc).match(/`([a-z][a-z0-9_-]*)`/g) || [])
        .map((token) => token.slice(1, -1))
        .filter((token) => knownChromeApis.has(token) && !declaredSet.has(token));
      return Array.from(new Set(named));
    };
    const phantomPrivacy = phantomPermissions(privacyText);
    const readmeText = text(join(ROOT, 'README.md'));
    const phantomReadme = phantomPermissions(readmeText);
    phantomPrivacy.length === 0 && phantomReadme.length === 0
      ? ok('no doc names a permission the manifest does not declare')
      : fail('no doc names a permission the manifest does not declare',
        'PRIVACY.md: ' + (phantomPrivacy.join(', ') || '-') + ' | README.md: ' + (phantomReadme.join(', ') || '-'));
    // Positive control: the same scan must flag a policy that names `tabs` while
    // the manifest declares only `storage`.
    phantomPermissions('`tabs` reads the tab URL.').join() === 'tabs' &&
      phantomPermissions('`storage` saves settings.').length === 0
      ? ok('the phantom-permission check flags an undeclared permission')
      : fail('the phantom-permission check flags an undeclared permission', 'the scan is vacuous');
  }
  // Positive control: the parse must be able to fail. A parser that silently
  // returned [] for a table it did not understand would make the check above
  // fail loudly, but a parser that injected the expected keys would make it
  // vacuous - so exercise it on a seeded table.
  const probeTable = [
    '## Storage contract',
    '',
    '| Key | Shape | Owner |',
    '|---|---|---|',
    '| `ssConfig` | flat config object | options page |',
    ''
  ].join(String.fromCharCode(10));
  const probeMissing = undocumentedStorageKeys(probeTable, contractKeys);
  readmeStorageKeys(probeTable).length === 1 && probeMissing.indexOf('ss_salt_generation') !== -1
    ? ok('the README key parser catches a drifted table')
    : fail('the README key parser catches a drifted table', probeMissing.join(', ') || '(no keys reported missing)');
  // And the same parser has to read the SECURITY.md heading, or the check above
  // passes on an empty key list.
  const probeSecurity = [
    '## Data handling',
    '',
    '| Key | Contents |',
    '|---|---|',
    '| `ssConfig` | Your settings |',
    ''
  ].join(String.fromCharCode(10));
  readmeStorageKeys(probeSecurity).length === 1
    ? ok('the key parser reads the SECURITY.md data-handling table')
    : fail('the key parser reads the SECURITY.md data-handling table',
      'the parser only knows the README heading, so SECURITY.md is unchecked');

  // GAP-23: the KEY list was checked, the SHAPE was not - so the docs could name
  // a key and describe the wrong object. README's `ss_diagnostics` row was
  // missing the two lastWorkerError fields the worker writes, and AGENTS.md's
  // `ss_rotation_info` row omitted lastRotation. Derive the written fields from
  // the source and diff them against the shape cell of every document that
  // publishes the table.
  const SHAPE_DOCS = ['README.md', 'AGENTS.md'];
  const shapeWritten = {
    ss_diagnostics: diagnosticsFieldsWritten(workerSrc),
    ss_rotation_info: storageObjectFields(workerSrc, 'ss_rotation_info')
  };
  SHAPE_DOCS.forEach((doc) => {
    const body = existsSync(join(ROOT, doc)) ? text(join(ROOT, doc)) : '';
    Object.keys(shapeWritten).forEach((key) => {
      const documented = documentedShapeFields(body, key);
      const written = shapeWritten[key];
      const missing = missingShapeFields(documented, written);
      written.length > 0 && documented !== null && missing.length === 0
        ? ok(doc + ' documents every ' + key + ' field the code writes (' + written.length + ')')
        : fail(doc + ' documents every ' + key + ' field the code writes',
          documented === null
            ? 'no ' + key + ' row in the storage table'
            : 'undocumented: ' + missing.join(', ') || 'the source scan found no fields');
    });
  });
  // Positive control: a shape cell that drops a written field must be reported,
  // and a complete one must not be (GAP-23's proof, run through the real diff).
  const seededShapeDoc = '| `ss_rotation_info` | `{ lastRotation: ISO, rotationCount: number }` | worker |';
  const driftedShapeDoc = '| `ss_rotation_info` | `{ rotationCount: number }` | worker |';
  const writtenProbe = ['lastRotation', 'rotationCount'];
  missingShapeFields(documentedShapeFields(driftedShapeDoc, 'ss_rotation_info'), writtenProbe).join() === 'lastRotation' &&
    missingShapeFields(documentedShapeFields(seededShapeDoc, 'ss_rotation_info'), writtenProbe).length === 0 &&
    documentedShapeFields(seededShapeDoc, 'ss_rotation_info').length === 2
    ? ok('the storage-shape diff catches a documented shape that dropped a field')
    : fail('the storage-shape diff catches a documented shape that dropped a field',
      JSON.stringify(documentedShapeFields(driftedShapeDoc, 'ss_rotation_info')));

  // GAP-21: the AREA claim, the same way. PRIVACY.md said everything lived in
  // local storage while listing a session key, and then filed
  // `ss_salt_generation` under session while `core/salts.js` and the worker read
  // it from local. The area a key is really used with is derived from the
  // storage calls; a documented area the key never appears with is a false claim.
  const runtimeSources = jsFiles.map((file) => text(file));
  const areaMap = storageAreaMap(runtimeSources);
  ['SECURITY.md', 'PRIVACY.md'].forEach((doc) => {
    if (!existsSync(join(ROOT, doc))) return;
    const body = text(join(ROOT, doc));
    const rows = documentedStorageAreas(body);
    const wrong = mismatchedStorageAreas(body, areaMap);
    rows.length > 0 && wrong.length === 0
      ? ok(doc + ' documents the area each stored key really uses (' + rows.length + ' rows)')
      : fail(doc + ' documents the area each stored key really uses',
        wrong.length > 0
          ? wrong.map((row) => row.key + ' is not ' + row.area + ' (' + (areaMap[row.key] || []).join('/') + ')').join(', ')
          : 'no `| Key | Area |` rows found');
  });
  // Positive control: the salt generation counter is a LOCAL key, so a table that
  // files it under session has to be flagged - every other row must not be.
  const seededAreaDoc = [
    '| Key | Area | Contents |',
    '|---|---|---|',
    '| `ss_salt_generation` | session | counter |',
    ''
  ].join(String.fromCharCode(10));
  const correctedAreaDoc = seededAreaDoc.replace('| session |', '| local |');
  mismatchedStorageAreas(seededAreaDoc, areaMap).length === 1 &&
    mismatchedStorageAreas(correctedAreaDoc, areaMap).length === 0
    ? ok('the storage-area check catches a key filed under the wrong area')
    : fail('the storage-area check catches a key filed under the wrong area',
      JSON.stringify(mismatchedStorageAreas(seededAreaDoc, areaMap)));

  // GAP-23: `syncConfig` decides whether anything ever leaves the device, so both
  // the config surface and the privacy story have to name it, and the schema has
  // to ship it OFF - the wording "nothing leaves the device unless you turn on
  // Sync settings" is only true while the default is false.
  const schemaDefaults = (schemaSandbox.ssFlatDefaults || {});
  schemaDefaults.syncConfig === false
    ? ok('the schema ships syncConfig off by default')
    : fail('the schema ships syncConfig off by default', String(schemaDefaults.syncConfig));
  ['README.md', 'AGENTS.md'].forEach((doc) => {
    const body = existsSync(join(ROOT, doc)) ? text(join(ROOT, doc)) : '';
    body.indexOf('syncConfig') !== -1
      ? ok(doc + ' documents the syncConfig switch')
      : fail(doc + ' documents the syncConfig switch', 'the key is not named');
  });
}

section('project files');
// SECURITY.md and PRIVACY.md are part of the contract, not optional docs: the
// extension touches every page the user visits and stores data locally, so a
// missing policy file must fail the gate rather than silently disappear.
['README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'LICENSE', 'CHANGELOG.md', 'BUILD.md', 'SECURITY.md', 'PRIVACY.md', 'package.json', '.gitignore', '.prettierignore', 'core/global-types.d.ts'].forEach((file) => {
  existsSync(join(ROOT, file)) ? ok(file + ' present') : fail(file + ' present');
});

section('branding');
if (existsSync(join(ROOT, 'README.md'))) {
  const readme = text(join(ROOT, 'README.md'));
  readme.indexOf('# ShapeShift') !== -1 ? ok('README titled ShapeShift') : fail('README titled ShapeShift');
  readme.indexOf('dinhdev666/shapeshift') !== -1 ? ok('README links the ShapeShift repo') : fail('README links the ShapeShift repo');
  // The preset names are a user-visible contract: options.html ships the
  // buttons, options.js maps data-preset -> patch, and the README documents the
  // same three levels. The README once still advertised the retired
  // balanced/strict/compat names after the UI moved to light/balanced/maximum,
  // so the docs described profiles that did not exist. Derive the expected
  // labels from the buttons and require each one in the README.
  if (existsSync(join(ROOT, 'options', 'options.html'))) {
    const presetNames = (text(join(ROOT, 'options', 'options.html')).match(/data-preset="([a-z]+)"/g) || [])
      .map((m) => m.slice(13, -1));
    const labels = { light: 'Light', balanced: 'Balanced', maximum: 'Maximum' };
    const missing = presetNames.filter((n) => !new RegExp('\\*\\*' + (labels[n] || n) + '\\*\\*').test(readme));
    presetNames.length >= 3 && missing.length === 0
      ? ok('README documents every preset the options page ships')
      : fail('README documents every preset the options page ships', missing.join(', ') || 'no presets found');
    // Retired names must not survive in the docs, exactly like the retired
    // palette tokens in the brand gate.
    const retiredPresets = ['Compatibility', 'Strict'];
    const stale = retiredPresets.filter((n) => new RegExp('\\*\\*' + n + '\\*\\*').test(readme));
    stale.length === 0
      ? ok('README drops the retired preset names')
      : fail('README drops the retired preset names', stale.join(', '));
  }
}

section('brand unification');
// The mark has exactly one definition: scripts/lib/brand-spec.ts. The PNG icons
// and images/logo.svg are regenerated from it, and the inline HTML copies must
// carry the same geometry and the same aurora stops. This gate exists because
// the popup once shipped #46e3d0/#7c8cff at the old coordinates while the
// options page shipped the new ones, so the two headers visibly disagreed.
const brand = await import('./lib/brand-spec.ts');
const parts = brand.markParts();
const geometry = [
  parts.transform,
  parts.rect,
  parts.circle,
  `stroke-width="${brand.MARK.stroke}"`
];
const surfaces = [
  ['popup/popup.html', 'ssMarkPopup', 'ssRingPopup'],
  ['options/options.html', 'ssMarkOptions', 'ssRingOptions']
];
// IP-55: a stop may be written as the literal spec hex OR as a `var(--ring-*)`
// token, so the aurora ramp moves with the palette instead of carrying a hex
// inside a markup attribute. The token is resolved through the page's OWN
// stylesheet, so what is compared is the colour the page actually paints - and
// the RAW form is compared too, because "unified" means both headers spell the
// stop the same way, not merely that they happen to resolve to the same hex.
const cssVars = (rel) => {
  const vars = new Map();
  (text(join(ROOT, rel)).match(/^\s*--[a-z0-9-]+\s*:\s*[^;]+;/gm) || []).forEach((line) => {
    const m = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/.exec(line);
    if (m && !vars.has(m[1])) vars.set(m[1], m[2].trim());
  });
  return vars;
};
const resolveStop = (raw, vars, depth) => {
  const value = String(raw).trim();
  const ref = /^var\(\s*(--[a-z0-9-]+)\s*\)$/.exec(value);
  if (!ref) return value;
  if (depth > 8 || !vars.has(ref[1])) return value;
  return resolveStop(vars.get(ref[1]), vars, depth + 1);
};
// offset -> Map(raw stop-color -> resolved colour), across every gradient in the page.
const pageStops = (rel, vars) => {
  const stops = new Map();
  (text(join(ROOT, rel)).match(/offset="[^"]*" stop-color="[^"]*"/g) || []).forEach((tag) => {
    const m = /^offset="([^"]*)" stop-color="([^"]*)"/.exec(tag);
    if (!stops.has(m[1])) stops.set(m[1], new Map());
    stops.get(m[1]).set(m[2], resolveStop(m[2], vars, 0));
  });
  return stops;
};
const stopSignature = (stops) => brand.AURORA
  .map((stop) => stop.offset + '=' + [...(stops.get(stop.offset) || new Map())].join('|'))
  .join(' ');
const brandFails = [];
const brandStops = new Map();
surfaces.forEach(([rel, markId, ringId]) => {
  const html = text(join(ROOT, rel));
  geometry.forEach((frag) => { if (!html.includes(frag)) brandFails.push(rel + ' geometry ' + frag); });
  const vars = cssVars(rel.replace(/\.html$/, '.css'));
  const stops = pageStops(rel, vars);
  brandStops.set(rel, stops);
  brand.AURORA.forEach((stop) => {
    const forms = stops.get(stop.offset);
    const resolved = forms ? [...forms.values()] : [];
    if (!forms || forms.size !== 1 || resolved[0] !== stop.color) {
      brandFails.push(rel + ' stop ' + stop.offset + ' ' + stop.color +
        ' (page declares ' + (forms ? [...forms.keys()].join('|') : 'nothing') + ')');
    }
  });
  [markId, ringId].forEach((id) => {
    if (!html.includes(`id="${id}"`)) brandFails.push(rel + ' gradient ' + id);
  });
});
// Unified means spelled the same way on both pages: a literal hex on one page and
// a token on the other is the drift this gate exists to catch, even when both
// resolve to the same colour today.
const [firstStops, secondStops] = surfaces.map(([rel]) => brandStops.get(rel));
if (stopSignature(firstStops) !== stopSignature(secondStops)) {
  brandFails.push('popup/options spell the aurora stops differently: ' +
    stopSignature(firstStops) + ' vs ' + stopSignature(secondStops));
}
// The CSS must reference the ring gradients the HTML defines.
[['popup/popup.css', 'ssRingPopup'], ['options/options.css', 'ssRingOptions']].forEach(([rel, id]) => {
  if (!text(join(ROOT, rel)).includes(`url(#${id})`)) brandFails.push(rel + ' url(#' + id + ')');
});
// Retired concepts, palettes and geometry must not come back.
const retired = ['#46e3d0', '#7c8cff', 'x="5.2"', 'width="21.6"', 'x="12.6"', 'x="4.4"', 'x="13.4"', 'rx="7"', 'rx="3.6"'];
['popup/popup.html', 'options/options.html'].forEach((rel) => {
  const html = text(join(ROOT, rel));
  retired.forEach((needle) => { if (html.includes(needle)) brandFails.push(rel + ' retired ' + needle); });
});
brandFails.length === 0
  ? ok('popup/options/rings share the canonical mark and aurora')
  : fail('brand mark is unified', brandFails.slice(0, 8).join(', '));
existsSync(join(ROOT, 'images', 'logo.svg')) ? ok('logo master present') : fail('logo master present');
// generate-icons.ts writes a 256px store/readme master that manifest.json does
// not reference, so no other check would notice if it went missing - and the
// numbered toolbar sizes are what the manifest loads.
existsSync(join(ROOT, 'images', 'icon.png')) ? ok('icon master present') : fail('icon master present');
const missingIcons = ['16', '32', '48', '128'].filter((size) => !existsSync(join(ROOT, 'images', 'icon' + size + '.png')));
missingIcons.length === 0
  ? ok('all four toolbar icon sizes present')
  : fail('all four toolbar icon sizes present', missingIcons.join(', '));
existsSync(join(ROOT, 'BRAND.md')) ? ok('BRAND.md present') : fail('BRAND.md present');

section('scripts tooling');
// Every helper in scripts/ resolves the repo root through fileURLToPath. A bare
// `URL.pathname` is percent-encoded and keeps the Windows drive slash, so a
// checkout under "C:/Users/My Name/..." (or any path with a space) produced a
// ROOT no fs call could open - and because these are the tools that rewrite and
// verify the tree, the failure looked like a permissions problem, not a bug.
// Pin the form so it cannot regress in one script while the others stay fixed.
// IMP-20: this used to enumerate `scripts/*.ts` only - one level, no recursion -
// so the same Windows-breaking form was invisible in `scripts/tests/`,
// `scripts/lib/` and `tests/e2e/`, where it sat in a helper nobody called.
const scriptFiles = [];
// IP-68: an unreadable directory used to `return` in silence, which yields zero
// scripts and makes the "every root-resolving script uses fileURLToPath" check
// pass on an empty set - the same condition scripts/lib/suites.ts treats as a
// hard failure. The error is collected and reported with the directory name.
const scriptDirErrors = [];
function collectScripts (dir) {
  let entries = [];
  try { entries = readdirSync(join(ROOT, dir), { withFileTypes: true }); } catch (e) {
    scriptDirErrors.push(dir + ' (' + (e && e.message ? e.message : String(e)) + ')');
    return;
  }
  for (const entry of entries) {
    const rel = dir + '/' + entry.name;
    if (entry.isDirectory()) collectScripts(rel);
    else if (entry.name.endsWith('.d.ts')) continue;
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.js')) scriptFiles.push(rel);
  }
}
collectScripts('scripts');
collectScripts('tests');
scriptDirErrors.length === 0
  ? ok('the tooling directories are readable (' + scriptFiles.length + ' scripts)')
  : fail('the tooling directories are readable', scriptDirErrors.join(', '));
// The pattern is assembled at runtime and comments are stripped first: verify.ts
// itself has to mention the banned form to explain the rule, and a literal here
// would otherwise make the check fail on its own source.
const BARE_PATHNAME = new RegExp('\\.' + 'path' + 'name' + '\\b');
const pathnameHits = scriptFiles.filter((rel) => {
  if (rel === 'scripts/verify.ts') return false;
  return stripLineComments(text(join(ROOT, rel)))
    .split(String.fromCharCode(10))
    .some((line) => BARE_PATHNAME.test(line));
});
pathnameHits.length === 0
  ? ok('scripts resolve ROOT without URL.pathname')
  : fail('scripts resolve ROOT without URL.pathname', pathnameHits.join(', '));
// Positive control for the false positive the Windows runner reported: the same
// rule must still strip a line comment when the checkout carries CRLF endings.
const crlfProbe = 'const a = 1;' + String.fromCharCode(13) + String.fromCharCode(10) +
  '// see the ' + '.' + 'path' + 'name' + ' note' + String.fromCharCode(13) + String.fromCharCode(10);
!BARE_PATHNAME.test(stripLineComments(crlfProbe))
  ? ok('line comments are stripped on a CRLF checkout')
  : fail('line comments are stripped on a CRLF checkout');
const rootResolver = scriptFiles.filter((rel) => /fileURLToPath\s*\(/.test(text(join(ROOT, rel))));
// IP-69: the label used to claim "every root-resolving script uses fileURLToPath"
// while the condition was a count floor (>= 3) - a claim the code did not test.
// The real invariant is derivable: every script that DECLARES ROOT resolves it
// through fileURLToPath, because a bare `URL.pathname` keeps the Windows drive
// slash and percent-encodes a checkout path with a space. The floor is gone; the
// positive control below is what stops the check going vacuous.
const rootDeclaring = scriptFiles.filter((rel) => /const\s+ROOT\s*=/.test(text(join(ROOT, rel))));
const rootDeclaredBadly = rootDeclaring.filter((rel) => rootResolver.indexOf(rel) === -1);
rootDeclaring.length > 0 && rootDeclaredBadly.length === 0
  ? ok('all ' + rootDeclaring.length + ' scripts that declare ROOT resolve it through fileURLToPath')
  : fail('every script that declares ROOT resolves it through fileURLToPath',
    rootDeclaredBadly.length > 0
      ? 'declares ROOT without fileURLToPath: ' + rootDeclaredBadly.join(', ')
      : 'no script declares ROOT - the scan is not reading the tooling');

/**
 * Exemption keys that no longer name a live schema key.
 *
 * IMP-83: the "exemption outlives the key" class was only guarded for the
 * MAIN-world boolean whitelist, while `ADVANCED_ONLY` - the list of schema
 * defaults deliberately rendered by no Options control - still carried
 * `noiseOverrides` two rounds after the key was removed from the schema. An
 * exemption for a key that no longer exists is worse than no exemption: it reads
 * as a reviewed decision and it silently widens the set of keys the coverage
 * check refuses to see.
 * @param {string[]} exemptKeys - Keys declared exempt by a list in this file.
 * @param {string[]} liveKeys - Keys the schema really declares.
 * @returns {string[]} The exempt keys that no live key justifies.
 */
function staleExemptionsIn (exemptKeys, liveKeys) {
  return (exemptKeys || []).filter((k) => (liveKeys || []).indexOf(k) === -1);
}

/**
 * The documents scripts/build.ts copies into the package beside the runtime.
 *
 * IMP-77: `compareDist` walked the runtime tree, `images/*.png`,
 * `_locales/*.json` and `manifest.json`, while build.ts step 3 also copies
 * README.md, LICENSE and CHANGELOG.md - so a dist/ holding last month's
 * CHANGELOG, or none at all, compared equal to a fresh build. The list is a
 * function rather than a literal so scripts/tests/meta.ts can lift this exact
 * text and pin it against the `DOCS` array in scripts/build.ts: two spellings of
 * "what ships" is how a doc silently stops being packaged or checked.
 * @returns {string[]} Repo-relative document paths, in build.ts order.
 */
function packagedDocs () {
  return ['README.md', 'LICENSE', 'CHANGELOG.md'];
}

/**
 * Files present in dist/ that the build never produced.
 *
 * IMP-77: the freshness walk was one-way (build -> dist), so anything left behind
 * by an older build - a renamed hook, a deleted locale catalog, a stale icon -
 * shipped to the user and no check ever named it. `dist/` is a recursive copy of
 * `build/` plus `packagedDocs()`, so a dist/-only file is by definition residue.
 * @param {string[]} distFiles - Repo-relative paths found under dist/.
 * @param {string[]} buildFiles - Repo-relative paths the build produced.
 * @returns {string[]} The dist/-only paths, in dist/ order.
 */
function distExtraFiles (distFiles, buildFiles) {
  return (distFiles || []).filter((rel) => (buildFiles || []).indexOf(rel) === -1);
}

/**
 * Wall-clock reads in one seed-bearing source, as `rel:line label` strings.
 *
 * IMP-78: the rule banned `Date.now(` alone, while core/persona.ts states the
 * contract as "no `Math.random`, no `Date.now`, no `new Date()` with no
 * argument" - so the second spelling of "read the real clock" was invisible and
 * a `new Date()` could enter a derivation path with every gate green. Both
 * spellings are matched here, with the SAME `ss-lint-allow: wall-clock` opt-out
 * the `Date.now(` rule already had.
 *
 * The opt-out is read off the RAW line (it is a comment, so a comment-stripped
 * line would have deleted the marker), while the patterns are matched against
 * the line with its comments removed - a comment is exactly where a retired
 * clock read is most likely to be mentioned, and prose is not a clock read.
 * Line count is preserved either way, so the reported line numbers are the
 * reader's line numbers.
 * @param {string} rel - Repo-relative path, for the hit label.
 * @param {string} src - The source text.
 * @returns {string[]} One `rel:line label` entry per unannotated read.
 */
function wallClockHitsIn (rel, src) {
  const WALL_CLOCK_ALLOW = /ss-lint-allow:\s*wall-clock/;
  // No type annotation on this local: scripts/tests/meta.ts lifts the body into
  // `new Function`, which parses plain JavaScript only.
  const WALL_CLOCK_READS = [
    [/\bDate\.now\s*\(/, 'Date.now()'],
    [/\bnew Date\s*\(\s*\)/, 'new Date()']
  ];
  const codeOf = (line) => {
    if (line.trim().startsWith('//')) return '';
    // A same-line block comment is prose too; a multi-line one is rare enough
    // that the rule accepts it rather than tracking comment state.
    const withoutBlock = line.replace(/\/\*[\s\S]*?\*\//g, '');
    const idx = withoutBlock.search(/(^|[^:])\/\//);
    return idx === -1 ? withoutBlock : withoutBlock.slice(0, idx + 1);
  };
  const hits = [];
  const lines = String(src).split(String.fromCharCode(10));
  lines.forEach((line, i) => {
    const allowed =
      WALL_CLOCK_ALLOW.test(line) || WALL_CLOCK_ALLOW.test(lines[i - 1] || '');
    if (allowed) return;
    const code = codeOf(line);
    WALL_CLOCK_READS.forEach(([re, label]) => {
      // `code.match(re)` rather than `re.test(code)`: the local above has no
      // type annotation (meta.ts lifts this body into `new Function`), so `re`
      // is inferred as string | RegExp and only `match` accepts both.
      if (code.match(re)) hits.push(rel + ':' + (i + 1) + ' ' + label);
    });
  });
  return hits;
}

section('dist freshness');
// dist/ is local build output: it is git-ignored and untracked, and CI
// regenerates it with `node scripts/build.ts`. Nothing compared it against
// the sources, so a local rebuild could be skipped while dist/ silently kept
// the old behaviour. When dist/ exists, every runtime file must be
// byte-identical there.
//
// IP-58 divided the chain in two, and this section is the second half only:
// `runtime tree` above proves build/ is not older than any source, and the
// comparison below proves dist/ is byte-identical to build/ (plus the docs
// build.ts copies from the repository root). Composing the two is what makes
// "dist/ matches the runtime sources" true - neither half can be dropped
// without the claim quietly becoming "dist/ matches whatever build/ held".
//
// GATE-20: a missing dist/ used to print `ok`, which on a CI runner that never
// built anything meant "the packaged tree was never checked" wore the same green
// tick as "the packaged tree matches". Local runs without a build report a
// neutral `skip` (loading the extension unpacked does not need dist/); under CI
// a missing dist/ is a failure, because CI is exactly where the packaged tree
// is produced and shipped.
if (SKIP_DIST) {
  skip('dist/ freshness', '--no-dist');
} else if (!existsSync(join(ROOT, 'dist'))) {
  IN_CI
    ? fail('dist/ matches the runtime sources', 'dist/ does not exist - run node scripts/build.ts (CI must never skip packaging)')
    : skip('dist/ freshness', 'dist/ not built - run node scripts/build.ts to check it');
} else {
  const drift = [];
  // IMP-77: `srcPath` is for the files that do not come from build/ - the docs
  // are copied from the repository root, so `rt(rel)` would not exist for them.
  const compareDist = (rel, srcPath = null) => {
    const distPath = join(ROOT, 'dist', rel);
    if (!existsSync(distPath)) { drift.push(rel + ' missing'); return; }
    if (text(srcPath || rt(rel)) !== text(distPath)) drift.push(rel + ' stale');
  };
  RUNTIME_DIRS.forEach((dir) => {
    const abs = rt(dir);
    if (!existsSync(abs)) return;
    readdirSync(abs).forEach((entry) => {
      const full = join(abs, entry);
      if (!statSync(full).isFile()) return;
      if (['.js', '.css', '.html', '.json'].indexOf(extname(full)) === -1) return;
      compareDist(dir + '/' + entry);
    });
  });
  // P13: images/ and _locales/ are non-JS assets but still ship in dist/.
  // A stale icon or a missing locale catalog in dist/ means the user sees
  // the old branding or raw __MSG_*__ tokens until someone re-runs build.ts.
  // IMP-77: `images/` used to be filtered to `.png`, so `images/logo.svg` -
  // which scripts/lib/assets.ts copies with the whole directory - was the one
  // asset a stale dist/ could keep forever. Every file in the directory ships,
  // so every file in the directory is compared.
  ['images'].forEach((dir) => {
    const abs = rt(dir);
    if (!existsSync(abs)) return;
    readdirSync(abs).forEach((entry) => {
      if (!statSync(join(abs, entry)).isFile()) return;
      compareDist(dir + '/' + entry);
    });
  });
  if (existsSync(rt('_locales'))) {
    const localesAbs = join(ROOT, 'dist', '_locales');
    if (existsSync(localesAbs)) {
      readdirSync(rt('_locales')).forEach((localeDir) => {
        if (!statSync(rt('_locales/' + localeDir)).isDirectory()) return;
        readdirSync(rt('_locales/' + localeDir)).forEach((entry) => {
          if (extname(entry) !== '.json') return;
          compareDist('_locales/' + localeDir + '/' + entry);
        });
      });
    } else {
      drift.push('_locales/ missing from dist/');
    }
  }
  compareDist('manifest.json');
  // IMP-77: the docs build.ts copies in step 3 were never compared, so a stale
  // README or a missing LICENSE in dist/ read as a fresh package. They are read
  // from the repository root, not from build/.
  packagedDocs().forEach((rel) => compareDist(rel, join(ROOT, rel)));
  // IMP-77: and the comparison was one-way. A file an older build left behind
  // ships to the user untouched, so dist/ is walked and every path the build did
  // not produce is reported. `dist/` is `build/` + the docs above, so the
  // expected set is derived rather than restated.
  const walkFiles = (abs, prefix, out) => {
    let entries = [];
    try { entries = readdirSync(abs, { withFileTypes: true }); } catch (_) { return out; }
    entries.forEach((entry) => {
      const rel = prefix + entry.name;
      if (entry.isDirectory()) walkFiles(join(abs, entry.name), rel + '/', out);
      else out.push(rel);
    });
    return out;
  };
  const distFiles = walkFiles(join(ROOT, 'dist'), '', []);
  const buildFiles = walkFiles(BUILD, '', []).concat(packagedDocs());
  const extraFiles = distExtraFiles(distFiles, buildFiles);
  if (extraFiles.length > 0) drift.push('not in build/: ' + extraFiles.join(', '));
  drift.length === 0
    ? ok('dist/ matches the runtime sources')
    : fail('dist/ matches the runtime sources', drift.slice(0, 8).join(', '));
}

// --lint adds the static checks that a plain `verify` run deliberately keeps
// out: they are style/hazard rules, not structural contract checks. Before
// this section existed the flag only changed the final banner.
if (LINT) {
  section('lint rules');
  // Only the shipped runtime dirs are scanned: scripts/ holds the tooling
  // itself, and verify.ts necessarily contains the rule patterns as literals
  // (scanning it would make every lint run report its own rule table).
  const RUNTIME = jsFiles.filter((f) => f.indexOf(join(ROOT, 'scripts')) !== 0);
  // P4: Date.now() is banned only in the seed-derivation path (content/ +
  // core/). The service worker and popup use it for rotation timing and UI
  // diffs, which is not seed-bearing, so they are excluded from this rule.
  // jsFiles are build/-relative, so the comparison is on the repo-relative form.
  const SEED_PATH = RUNTIME.filter((f) => {
    const rel = rtRel(f);
    return rel.indexOf('content/') === 0 || rel.indexOf('core/') === 0;
  });
  const RULES: Array<[RegExp, string]> = [
    [/Math\.random\s*\(/, 'Math.random() in a seed-bearing path'],
    [/\beval\s*\(/, 'eval()'],
    [/new Function\s*\(/, 'new Function()'],
    [/document\.write\s*\(/, 'document.write()'],
    [/\bdebugger\b/, 'debugger statement'],
    [/\bTODO\b|\bFIXME\b/, 'TODO/FIXME left in shipped code']
  ];
  // P4: Date.now() / new Date() in the seed-derivation path would break the
  // determinism contract (same salt + origin + config => same spoofed values).
  //
  // Some wall-clock reads are legitimate and provably outside derivation - the
  // timed-pause check in bootstrap.js compares an ISO `pausedUntil` against the
  // current time, which must be real (a deterministic clock would make a pause
  // permanent or never expire). Such a line opts out with
  // `ss-lint-allow: wall-clock` on itself or on the line above, so the exception
  // is visible in review instead of hidden behind a broader regex.
  // IMP-78: the scan itself lives in `wallClockHitsIn` so this suite can drive
  // the real rule on seeded code instead of a copy of it.
  const lintHits = [];
  RUNTIME.forEach((file) => {
    const rel = rtRel(file);
    text(file).split(String.fromCharCode(10)).forEach((line, i) => {
      RULES.forEach(([re, label]) => {
        if (re.test(line)) lintHits.push(rel + ':' + (i + 1) + ' ' + label);
      });
    });
  });
  SEED_PATH.forEach((file) => {
    wallClockHitsIn(rtRel(file), text(file)).forEach((hit) => lintHits.push(hit));
  });
  lintHits.length === 0 ? ok('no lint hazards in ' + RUNTIME.length + ' files') : fail('lint hazards', lintHits.slice(0, 10).join(' | '));
}

console.log('');
// The banner has to show skips separately: "N/N checks passed" over a skipped
// check reads as if it had been compared. A skipped check is not a failure, so
// it stays inside the numerator only after being named.
console.log((failures === 0 ? 'PASS' : 'FAIL') + ' - ' + (checks - failures - skips) + '/' + (checks - skips) + ' checks passed' +
  (skips > 0 ? ' (' + skips + ' skipped)' : '') + (LINT ? ' (lint mode)' : ''));
process.exit(failures === 0 ? 0 : 1);
