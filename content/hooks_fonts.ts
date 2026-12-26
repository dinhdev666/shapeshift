// Font fingerprinting protection.
// Protects against font enumeration and canvas font measurement techniques.
(function () {
  const installers = (globalThis.ssHookInstallers = globalThis.ssHookInstallers || []);

  installers.push(function installFontsHooks (env: SsHookEnvAny) {
    // GAP-42: this label is the ONE source of truth for this surface:
    // content_main.js derives the ss-* surface id from it ('ss-' + SURFACE)
    // instead of from this installer's name, which used to disagree for
    // fonts/sensors/detection. It is attached first so the id exists even
    // when an early return below skips the patch.
    const SURFACE = 'fonts';
    installFontsHooks.surface = SURFACE;
    if (!env || !env.config?.enableFontProtection) return;
    const { config } = env;
    const debug = config.debug ? true : false;
    const log = debug ? console.log : () => {};

    const safeWrap = (fn) => globalThis.ssHookWrap(fn, SURFACE, debug, 'fonts');

    // FEAT-01 (font-list masking), ISOLATED mirror. page_world_injector.js owns
    // the page-visible copy; this one exists so test_fingerprint.js (which
    // samples the ISOLATED world) reports the same font list the page sees.
    // The tables below MUST stay identical to FONT_FAMILIES /
    // GENERIC_FAMILIES / the parsing helpers in page_world_injector.js.
    const PERSONA_OS = ['windows', 'mac', 'linux'];
    const personaOs = PERSONA_OS.indexOf(config.persona) !== -1
      ? config.persona
      : (globalThis.ssHashString
        ? PERSONA_OS[globalThis.ssHashString((((env.seed >>> 0) || 0)) + ':persona') % PERSONA_OS.length]
        : 'windows');
    // Generated from core/shared-tables.ts; do not edit by hand.
    const FONT_FAMILIES = {
      windows: [
        'Arial', 'Arial Black', 'Bahnschrift', 'Calibri', 'Cambria', 'Cambria Math',
        'Candara', 'Comic Sans MS', 'Consolas', 'Constantia', 'Corbel', 'Courier New',
        'Ebrima', 'Franklin Gothic Medium', 'Gabriola', 'Gadugi', 'Georgia',
        'HoloLens MDL2 Assets', 'Impact', 'Ink Free', 'Javanese Text', 'Leelawadee UI',
        'Lucida Console', 'Lucida Sans Unicode', 'Malgun Gothic', 'Marlett',
        'Microsoft Himalaya', 'Microsoft JhengHei', 'Microsoft New Tai Lue',
        'Microsoft PhagsPa', 'Microsoft Sans Serif', 'Microsoft Tai Le',
        'Microsoft YaHei', 'Microsoft Yi Baiti', 'MingLiU-ExtB', 'Mongolian Baiti',
        'MS Gothic', 'MV Boli', 'Myanmar Text', 'Nirmala UI', 'Palatino Linotype',
        'Segoe MDL2 Assets', 'Segoe Print', 'Segoe Script', 'Segoe UI',
        'Segoe UI Emoji', 'Segoe UI Historic', 'Segoe UI Symbol', 'SimSun',
        'Sitka', 'Sylfaen', 'Symbol', 'Tahoma', 'Times New Roman', 'Trebuchet MS',
        'Verdana', 'Webdings', 'Wingdings', 'Yu Gothic'
      ],
      mac: [
        'American Typewriter', 'Andale Mono', 'Apple Chancery', 'Apple Color Emoji',
        'Apple SD Gothic Neo', 'Apple Symbols', 'AppleGothic', 'AppleMyungjo',
        'Arial', 'Arial Black', 'Arial Hebrew', 'Arial Narrow', 'Arial Rounded MT Bold',
        'Avenir', 'Avenir Next', 'Avenir Next Condensed', 'Baskerville', 'Big Caslon',
        'Bodoni 72', 'Bradley Hand', 'Brush Script MT', 'Chalkboard',
        'Chalkboard SE', 'Chalkduster', 'Cochin', 'Comic Sans MS', 'Copperplate',
        'Courier New', 'Didot', 'Futura', 'Geneva', 'Georgia', 'Gill Sans',
        'Helvetica', 'Helvetica Neue', 'Herculanum', 'Hoefler Text', 'Impact',
        'Lucida Grande', 'Luminari', 'Marker Felt', 'Menlo', 'Monaco',
        'Noteworthy', 'Optima', 'Palatino', 'Papyrus', 'Phosphate', 'Rockwell',
        'Savoye LET', 'SignPainter', 'Skia', 'Snell Roundhand', 'Tahoma',
        'Times New Roman', 'Trattatello', 'Trebuchet MS', 'Verdana',
        'Zapfino'
      ],
      linux: [
        'Bitstream Vera Sans', 'Cantarell', 'DejaVu Sans', 'DejaVu Sans Mono',
        'DejaVu Serif', 'Droid Sans', 'FreeMono', 'FreeSans', 'FreeSerif',
        'Liberation Mono', 'Liberation Sans', 'Liberation Serif', 'Nimbus Mono PS',
        'Nimbus Roman', 'Nimbus Sans', 'Noto Color Emoji', 'Noto Sans',
        'Noto Sans Mono', 'Noto Serif', 'Ubuntu', 'Ubuntu Condensed',
        'Ubuntu Mono'
      ]
    };
    // Generated from core/shared-tables.ts; do not edit by hand.
    const GENERIC_FAMILIES = new Set([
      'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy',
      'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded',
      'math', 'emoji', 'fangsong', 'inherit', 'initial', 'unset', 'revert'
    ]);
    // IP-35: the live tables are the ones core/shared-tables.js publishes on
    // `globalThis.ssSharedTables`, so this world and the MAIN-world copy share
    // ONE font list instead of two hand-kept duplicates. The literals above and
    // below stay as the fallback, so a missing module degrades to today's
    // values and the IMP-93 parity pins keep a block to compare.
    const sharedTables = globalThis.ssSharedTables;
    const fontTable = (sharedTables && sharedTables.fontFamilies) || FONT_FAMILIES;
    const GENERIC = new Set(
      (sharedTables && sharedTables.genericFamilies) || GENERIC_FAMILIES
    );
    // IMP-39: the allowed-family lookup is a Set built ONCE per install (the
    // O(60) `indexOf` over the persona's font list and the two array literals
    // it used to build per call are gone), so `measureText()` - which sits in
    // text-layout hot loops - does one Set probe per requested family.
    const ALLOWED_FONTS = new Set();
    const OS_FONTS = fontTable[personaOs] || fontTable.windows;
    for (let i = 0; i < OS_FONTS.length; i++) ALLOWED_FONTS.add(OS_FONTS[i].toLowerCase());
    const maskFontList = !config.fonts || config.fonts.maskFontList !== false;
    // IMP-03: both patterns were literals inside fontFamilyList, so every
    // measureText/check call compiled them again. Neither carries `g`, so one
    // hoisted copy per install is the same regex with no per-call allocation.
    const FONT_SIZE_RE = /\b\d+(?:\.\d+)?(?:px|pt|pc|em|rem|ex|ch|vw|vh|vmin|vmax|%)\b/;
    const FONT_LINE_HEIGHT_RE = /^\s*\/\s*[^\s,]+/;

    function fontFamilyList (font) {
      const text = String(font || '');
      const match = FONT_SIZE_RE.exec(text);
      if (!match) return null;
      let prefix = text.slice(0, match.index + match[0].length);
      const rest = text.slice(match.index + match[0].length);
      const slash = rest.indexOf('/');
      let familyPart = rest;
      const lineHeight = rest.indexOf('/') === -1 ? null : FONT_LINE_HEIGHT_RE.exec(rest);
      if (lineHeight) {
        prefix += lineHeight[0];
        familyPart = rest.slice(lineHeight[0].length);
      } else if (slash !== -1) {
        familyPart = '';
      }
      const families = familyPart.split(',').map((part) => {
        const trimmed = part.trim();
        if (trimmed.charAt(0) === '"' || trimmed.charAt(0) === "'") {
          return trimmed.slice(1, trimmed.charAt(trimmed.length - 1) === trimmed.charAt(0) ? -1 : undefined);
        }
        return trimmed;
      }).filter(Boolean);
      return { prefix: prefix, families: families };
    }

    // IMP-39: `parsed` is passed in by the caller that already split the font
    // shorthand, so one `measureText()` parses the request once instead of
    // twice (the second parse was the per-call cost this row is about).
    function isMaskedFontRequest (font, parsedIn: any = undefined) {
      const parsed = parsedIn || fontFamilyList(font);
      if (!parsed || parsed.families.length === 0) return false;
      // BUG-32: mask only when EVERY named family is one the persona does not
      // resolve. A generic anywhere in the stack (`monospace, "Missing"`) or an
      // allowed family (`Arial, "Segoe UI", sans-serif`) is a candidate a real
      // engine resolves first, so the whole request stays native.
      for (let i = 0; i < parsed.families.length; i++) {
        const name = parsed.families[i].trim().toLowerCase();
        if (!name) continue;
        if (GENERIC.has(name)) return false;
        if (ALLOWED_FONTS.has(name)) return false;
      }
      return true;
    }

    // Hook canvas text measurement (used for font fingerprinting)
    safeWrap(() => {
      const CanvasProto = CanvasRenderingContext2D.prototype;
      if (!CanvasProto.measureText) return;

      const origMeasureText = CanvasProto.measureText;
      // GAP-85: guard the INSTALLED value and mark the wrapper. Marking the
      // captured original meant the guard could never match on the second
      // ISOLATED injection (the "original" is then the previous wrapper), so one
      // measureText() read counted 2 fontReads.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(CanvasProto.measureText)) {
        // IMP-56: the wrapper forwards `arguments`, so the parameter is unused - it
        // stays declared (arity 1) and named `_text` for the lint rule.
        CanvasProto.measureText = function (_text) {
          // Track statistics
          globalThis.ssHookTrack('fontReads');

          globalThis.ssJitterFull();

          // Return the native TextMetrics exactly as the browser computed it.
          // Adding noise made measureText() values disagree with a real device
          // and could break text layout on sites that depend on precise metrics.
          //
          // FEAT-01: a masked family is measured through the SAME substitute the
          // MAIN world uses, so a page that measures `Segoe UI` on a macOS
          // persona gets the `monospace` width in both worlds - and the font
          // that was just reported absent by check() does not produce a
          // distinct width. The context font is restored in a finally block: it
          // is shared page state.
          if (maskFontList && typeof this.font === 'string') {
            const parsed = fontFamilyList(this.font);
            if (parsed && isMaskedFontRequest(this.font, parsed)) {
              const original = this.font;
              try {
                this.font = parsed.prefix + ' monospace';
                // IMP-56: `arguments` is forwarded verbatim, so the no-argument
                // call reaches the native `measureText` and the native TypeError
                // stands. Forwarding the named `text` parameter instead measured
                // the string "undefined" and answered a width for a call the
                // browser rejects.
                return origMeasureText.apply(this, arguments);
              } catch (_) {
                /* fall through to the native measurement */
              } finally {
                try { this.font = original; } catch (_) { /* ignore */ }
              }
            }
          }
          // IMP-56: verbatim here too - one argument stays one argument.
          return origMeasureText.apply(this, arguments);
        };
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(CanvasProto.measureText);

        log('[shapeshift][fonts] measureText hooked');
      }
    });

    // Hook FontFaceSet.check() to prevent font enumeration
    safeWrap(() => {
      if (!document.fonts || !document.fonts.check) return;

      const origCheck = document.fonts.check;
      // GAP-85: guard and mark the installed wrapper, not the captured native.
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(origCheck)) {
        // IP-31: `check` is installed on `FontFaceSet.prototype`, where the
        // native lives, instead of on the instance. The instance define left
        // `Object.getOwnPropertyNames(document.fonts)` naming this extension
        // where a real FontFaceSet owns nothing, and it left the prototype's own
        // `check` readable straight past the shim - the MAIN-world copy
        // (page_world_injector.js) already patches the prototype. The flags are
        // copied off the descriptor being replaced (AGENTS.md §3 rule 5).
        const fontsProto = Object.getPrototypeOf(document.fonts);
        if (!fontsProto) return;
        const nativeDesc = Object.getOwnPropertyDescriptor(fontsProto, 'check');

        // GAP-48: `FontFaceSet.check(font, text)` has native arity 1 - `text` is
        // optional and does not count toward length - so the two-parameter
        // wrapper was a one-line arity tell. The optional argument is read from
        // `arguments` and forwarded exactly as given.
        const installedCheck = function (font) {
          const text = arguments.length > 1 ? arguments[1] : undefined;
          globalThis.ssJitterFull();

          // BUG-28: `font` is required. A zero-argument call used to be
          // forwarded as one explicit undefined (which WebIDL turns into the
          // string "undefined"), answering a boolean where native throws
          // TypeError. Delegate the short call untouched.
          if (arguments.length === 0) return origCheck.apply(this, arguments);
          // FEAT-01: the old blanket false -> true upgrade claimed every font
          // the page asked about, which is itself the fingerprint (and it
          // contradicted measureText, which still measured the fallback width).
          // A family the persona's OS does not ship is now reported ABSENT, so
          // both surfaces agree. Everything the persona does ship keeps the
          // real answer, and an unparseable request is never masked.
          if (maskFontList && isMaskedFontRequest(font)) return false;
          return arguments.length > 1
            ? origCheck.call(this, font, text)
            : origCheck.call(this, font);
        };
        try {
          Object.defineProperty(fontsProto, 'check', {
            value: installedCheck,
            writable: nativeDesc ? nativeDesc.writable : true,
            enumerable: nativeDesc ? nativeDesc.enumerable : false,
            configurable: true
          });
        } catch (_) {
          // A frozen prototype must never mean the protection silently
          // disappears from the log, but inventing an own property on the
          // instance is the leak IP-31 removed, so the native stays.
          log('[shapeshift][fonts] FontFaceSet.prototype is frozen, check left native');
          return;
        }
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(installedCheck);

        log('[shapeshift][fonts] FontFaceSet.check hooked');
      }
    });

    // IMP-87: the `document.fonts` iteration block that used to live here is
    // gone. It redefined `FontFaceSet.prototype[Symbol.iterator]` with a
    // wrapper that only called the original with the real receiver - the
    // descriptor flip was its whole effect, so it added a patch registration
    // and a wrapper identity without shaping a single value. The native
    // iterator already answers in system order, which is what the block
    // claimed to preserve, and `FontFaceSet.check()` above is the surface that
    // actually masks the list.
  });
})();
