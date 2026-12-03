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
    const GENERIC_FAMILIES = new Set([
      'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy',
      'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded',
      'math', 'emoji', 'fangsong', 'inherit', 'initial', 'unset', 'revert'
    ]);
    const ALLOWED_FONTS = new Set();
    const OS_FONTS = FONT_FAMILIES[personaOs] || FONT_FAMILIES.windows;
    for (let i = 0; i < OS_FONTS.length; i++) ALLOWED_FONTS.add(OS_FONTS[i].toLowerCase());
    const maskFontList = !config.fonts || config.fonts.maskFontList !== false;

    function fontFamilyList (font) {
      const text = String(font || '');
      const marker = /\b\d+(?:\.\d+)?(?:px|pt|pc|em|rem|ex|ch|vw|vh|vmin|vmax|%)\b/;
      const match = marker.exec(text);
      if (!match) return null;
      const prefix = text.slice(0, match.index + match[0].length);
      const rest = text.slice(match.index + match[0].length);
      const slash = rest.indexOf('/');
      let familyPart = rest;
      if (slash !== -1) {
        const afterLineHeight = /\s+/.exec(rest.slice(slash));
        familyPart = afterLineHeight ? rest.slice(slash + afterLineHeight.index) : '';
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

    function isMaskedFontRequest (font) {
      const parsed = fontFamilyList(font);
      if (!parsed || parsed.families.length === 0) return false;
      for (let i = 0; i < parsed.families.length; i++) {
        const name = parsed.families[i].trim().toLowerCase();
        if (!name) continue;
        if (GENERIC_FAMILIES.has(name)) continue;
        if (!ALLOWED_FONTS.has(name)) return true;
      }
      return false;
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
        CanvasProto.measureText = function (text) {
          // Track statistics
          globalThis.ssHookTrack('fontReads');

          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
            globalThis.ssTimingUtils.executionJitter();
          }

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
            if (parsed && isMaskedFontRequest(this.font)) {
              const original = this.font;
              try {
                this.font = parsed.prefix + ' monospace';
                return origMeasureText.call(this, text);
              } catch (e) {
                /* fall through to the native measurement */
              } finally {
                try { this.font = original; } catch (e) { /* ignore */ }
              }
            }
          }
          return origMeasureText.call(this, text);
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
      if (!globalThis.ssStealth || !globalThis.ssStealth.isPatched(document.fonts.check)) {

        // GAP-48: `FontFaceSet.check(font, text)` has native arity 1 - `text` is
        // optional and does not count toward length - so the two-parameter
        // wrapper was a one-line arity tell. The optional argument is read from
        // `arguments` and forwarded exactly as given.
        document.fonts.check = function (font) {
          const text = arguments.length > 1 ? arguments[1] : undefined;
          if (globalThis.ssTimingUtils) {
            globalThis.ssTimingUtils.randomDelaySync();
            globalThis.ssTimingUtils.executionJitter();
          }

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
        if (globalThis.ssStealth) globalThis.ssStealth.markPatched(document.fonts.check);

        log('[shapeshift][fonts] FontFaceSet.check hooked');
      }
    });

    // Hook document.fonts iteration
    safeWrap(() => {
      if (!document.fonts) return;

      // P1: this hook site had no ssStealth guard at all, so a second install
      // (or a second content-script run) re-wrapped Symbol.iterator and the
      // page could see the wrap count change. Guard on the FontFaceSet object
      // itself, since the patched property is a well-known Symbol.
      if (globalThis.ssStealth && globalThis.ssStealth.isPatched(document.fonts)) return;
      if (globalThis.ssStealth) globalThis.ssStealth.markPatched(document.fonts);

      // P1: patch the PROTOTYPE, not the `document.fonts` instance. An own
      // Symbol.iterator on the instance is a property a real page never sees
      // (Chrome's FontFaceSet carries the iterator on its prototype).
      const FontFaceSetProto = Object.getPrototypeOf(document.fonts);
      const origIterator = FontFaceSetProto && FontFaceSetProto[Symbol.iterator];

      // Override the prototype iterator
      try {
        if (origIterator) {
          // IMP-24: `FontFaceSet.prototype[Symbol.iterator]` is ENUMERABLE in
          // Chromium, so the hard-coded `enumerable: false` deleted the Symbol
          // from the prototype's key list - `Object.getOwnPropertySymbols(
          // FontFaceSet.prototype).length` and the `propertyIsEnumerable`
          // answer both dated the shim. Copy the flag off the descriptor being
          // replaced (AGENTS.md §3 rule 5).
          const origDescriptor = Object.getOwnPropertyDescriptor(FontFaceSetProto, Symbol.iterator);
          Object.defineProperty(FontFaceSetProto, Symbol.iterator, {
            value: function () {
              // Return fonts in the browser's natural system order. Shuffling
              // the order made the font list disagree with a real device and is
              // itself a fingerprinting signal. Repeat iterations agree because
              // we read the live set through the original iterator every time.
              // C3: `origIterator.call(document.fonts)` ignored the receiver, so
              // any FontFaceSet other than `document.fonts` iterated the wrong
              // set (and got a detached `this` inside the iterator). Forward the
              // real receiver.
              return origIterator.call(this);
            },
            writable: origDescriptor ? origDescriptor.writable : true,
            enumerable: origDescriptor ? origDescriptor.enumerable : false,
            configurable: true
          });
          log('[shapeshift][fonts] Font iterator passed through (system order)');
        }
      } catch (e) {
        // May fail in some browsers
      }
    });
  });
})();
