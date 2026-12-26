// I04: tests for the structural helpers that replaced substring pins. These
// assertions establish that the helper interprets code structure and ignores
// formatting, comments and unrelated local declarations.
import {
  globalWrites,
  nonEnumerableGlobals,
  callPositions,
  assignmentPositions,
  validatesBeforeLatch
} from '../lib/ast-contracts.ts';

export const name = 'AST contracts';

export function run (h: { assert: Function; section: Function }): void {
  h.section(name);
  const source = [
    '// globalThis.ssCommented = 1;',
    'globalThis.ssAlpha = true;',
    'Object.defineProperty(globalThis, "ssBeta", { value: 1 });',
    'function local () { const ssLocal = 2; return ssLocal; }'
  ].join('\n');
  const names = globalWrites(source);
  h.assert('I04: AST global writes include assignments and defineProperty',
    names.includes('ssAlpha') && names.includes('ssBeta'), JSON.stringify(names));
  h.assert('I04: comments and local identifiers are not global writes',
    !names.includes('ssCommented') && !names.includes('ssLocal'), JSON.stringify(names));

  h.assert('I04: helper finds explicit non-enumerable globals',
    nonEnumerableGlobals('Object.defineProperty(globalThis, "ssHidden", { enumerable: false, value: 1 });').includes('ssHidden'),
    'hidden global was not found');
  h.assert('I04: helper does not count enumerable definitions as concealed',
    !nonEnumerableGlobals('Object.defineProperty(globalThis, "ssShown", { enumerable: true, value: 1 });').includes('ssShown'),
    'enumerable global was treated as concealed');

  const order = [
    'function install (payload) {',
    '  const clean = sanitizeConfig(payload.config);',
    '  const ok = verifyProof(payload);',
    '  if (ok && clean) ssInitialized = true;',
    '}'
  ].join('\n');
  h.assert('I04: helper records call positions inside a function',
    callPositions(order, 'install', 'sanitizeConfig').length === 1,
    'sanitizeConfig call not found');
  h.assert('I04: helper records latch assignment positions',
    assignmentPositions(order, 'install', 'ssInitialized').length === 1,
    'latch assignment not found');
  h.assert('I04: validator requires every prerequisite before the latch',
    validatesBeforeLatch(order, 'install', 'ssInitialized', ['sanitizeConfig', 'verifyProof']),
    'ordered validation was not recognised');
  const bad = order.replace('const ok = verifyProof(payload);', '').replace('const clean = sanitizeConfig(payload.config);', '')
    .replace('if (ok && clean) ssInitialized = true;', 'ssInitialized = true; sanitizeConfig(payload.config);');
  h.assert('I04: validator rejects a latch placed before validation',
    !validatesBeforeLatch(bad, 'install', 'ssInitialized', ['sanitizeConfig']),
    'out-of-order latch was accepted');
}
