// Source-text scanning helpers shared by the gate and the suites.
//
// Several checks are proofs of ABSENCE ("this identifier is gone from the
// injector"), and a comment is exactly where a retired identifier is most likely
// to be mentioned. Every such check therefore strips line comments first, and
// they all have to strip them the SAME way - a check that reads a different
// residue than another one is a check that can disagree with it.

/**
 * Strip `//` comments from JavaScript source.
 *
 * A whole-line comment is dropped outright rather than truncated at its `//`:
 * truncating left the indentation and a stray slash behind, and that residue
 * made two worlds' tables compare unequal purely because one of them documents
 * itself in a longer comment. A trailing comment keeps the code before it, and
 * `https://` survives because the `//` has to follow a non-colon.
 * @param {string} src - JavaScript source.
 * @returns {string} Source with line comments removed.
 */
export function stripJsComments (src: string): string {
  return src
    .split(String.fromCharCode(10))
    .map((l) => {
      if (l.trim().startsWith('//')) return '';
      const idx = l.search(/(^|[^:])\/\//);
      return idx === -1 ? l : l.slice(0, idx + 1);
    })
    .filter((l) => l.trim() !== '')
    .join(String.fromCharCode(10));
}

/**
 * Drop every line whose first non-space characters are `//`.
 *
 * Not `stripJsComments`: that one also drops blank lines and truncates trailing
 * comments, and the checks that call this one compare the residue against a
 * pattern that a blank line or a truncated tail would change. The body is kept
 * byte-for-byte identical to the inline expression it replaced so the residue
 * cannot drift.
 * @param {string} src - JavaScript source.
 * @returns {string} The source without its whole-line comments.
 */
export function stripLineComments (src: string): string {
  return src.split(String.fromCharCode(10)).filter((l) => !l.trim().startsWith('//')).join(String.fromCharCode(10));
}

/**
 * Split the argument list of a call whose opening paren is already consumed.
 *
 * The scanner `scripts/verify.ts` uses (it imports this one), so the traversal
 * below reads a call exactly the way the gate does: braces, brackets and strings are
 * tracked so an object literal or a nested call in one argument cannot end the
 * scan early. Every caller passes comment-free source, so no comment can contain
 * a paren.
 * @param {string} src - Comment-free JavaScript source.
 * @param {number} from - Index just past the call's opening paren.
 * @returns {{parts: string[], end: number}|null} The argument texts and the
 *   index just past the closing paren, or null when the parens never balance.
 */
export function callArgs (src: string, from: number): { parts: string[]; end: number } | null {
  let depth = 1;
  let braces = 0;
  let brackets = 0;
  let quote: string | null = null;
  let start = from;
  const parts: string[] = [];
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

/**
 * Walk every alias relation in a file and hand each one to `visitPair`.
 *
 * Two shapes make two names mean one object, and both rules that need the
 * relation - the prototype-receiver set and the descriptor-read set in
 * `scripts/verify.ts` - grew the same traversal around it:
 *
 *   - a helper parameter and the argument a call passes it: two names for one
 *     object, so the pair is visited in BOTH directions;
 *   - `const b = a` / `let b = a || c`: a plain identifier alias, visited from
 *     the right-hand side to the declared name only, which is the one direction
 *     the gate has always propagated.
 *
 * `visitPair(source, target)` means "if `source` is already known, `target` is
 * the same object". The callback only ADDS to its own collection: the traversal
 * runs the same four-pass cap the inline copies used, and a collection that has
 * settled is unchanged by the extra passes, so the result is identical to their
 * early-exit loop. A name that is not a bare identifier is never a `target`; a
 * destructured parameter is still passed through as the `source` spelling the
 * gate has always used.
 * @param {string} code - Comment-free JavaScript source.
 * @param {Function} visitPair - Receives each directed alias pair.
 * @returns {void}
 */
export function forEachAliasPair (
  code: string,
  visitPair: (source: string, target: string) => void
): void {
  const ident = (text: string): boolean => /^[A-Za-z_$][\w$]*$/.test(text);
  for (let pass = 0; pass < 4; pass++) {
    // A helper parameter and the argument it is called with are two names for one
    // object, so an entry on either side belongs to both.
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
          visitPair(names[i], actual);
          visitPair(actual, names[i]);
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
      visitPair(a[2], a[1]);
      if (a[3]) visitPair(a[3], a[1]);
      ALIAS.lastIndex = a.index + a[0].length;
      a = ALIAS.exec(code);
    }
  }
}