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