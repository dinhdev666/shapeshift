// I04: structural contracts that should not depend on formatting, variable
// spelling or comment text. The verifier and server-side tests can ask the
// TypeScript AST questions such as "which ss* globals does this source write?"
// or "does this function validate before it latches?".
import ts from 'typescript';

export interface SourceSpan {
  start: number;
  end: number;
}

/** Parse a source file without executing it. */
export function parseSource(source: string, fileName = 'source.ts'): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function walk(node: ts.Node, visit: (child: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function isGlobalThis(node: ts.Node): boolean {
  return ts.isIdentifier(node) && node.text === 'globalThis';
}

/** Property names assigned directly to `globalThis` or via defineProperty. */
export function globalWrites(source: string, fileName?: string): string[] {
  const names = new Set<string>();
  walk(parseSource(source, fileName), (node) => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      isGlobalThis(node.left.expression)
    ) {
      names.add(node.left.name.text);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Object' &&
      node.expression.name.text === 'defineProperty' &&
      node.arguments.length >= 2 &&
      isGlobalThis(node.arguments[0]) &&
      ts.isStringLiteralLike(node.arguments[1])
    ) {
      names.add(node.arguments[1].text);
    }
  });
  return Array.from(names).sort();
}

function functionNode(source: ts.SourceFile | string, name: string): ts.FunctionLikeDeclaration | null {
  const file = typeof source === 'string' ? parseSource(source) : source;
  let found: ts.FunctionLikeDeclaration | null = null;
  walk(file, (node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name && node.name.text === name) {
      found = node;
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      found = node.initializer;
    }
  });
  return found;
}

/** Source range of a named function declaration or const function expression. */
export function functionSpan(source: string, name: string): SourceSpan | null {
  const node = functionNode(source, name);
  if (!node) return null;
  return { start: node.getStart(), end: node.getEnd() };
}

function nodesInFunction<T extends ts.Node>(
  source: string,
  name: string,
  predicate: (node: ts.Node) => node is T
): T[] {
  const file = parseSource(source);
  const fn = functionNode(file, name);
  if (!fn) return [];
  const result: T[] = [];
  walk(fn, (node) => {
    if (predicate(node)) result.push(node);
  });
  return result;
}

/** Absolute offsets of identifier calls to `callee` inside a named function. */
export function callPositions(source: string, fnName: string, callee: string): number[] {
  const calls = nodesInFunction(source, fnName, ts.isCallExpression);
  return calls
    .filter((call) => ts.isIdentifier(call.expression) && call.expression.text === callee)
    .map((call) => call.getStart());
}

/** Absolute offsets where an identifier is assigned (`name = ...`). */
export function assignmentPositions(source: string, fnName: string, name: string): number[] {
  const assignments = nodesInFunction(source, fnName, ts.isBinaryExpression);
  return assignments
    .filter((expr) =>
      expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(expr.left) &&
      expr.left.text === name)
    .map((expr) => expr.getStart());
}

/** True when every listed call before `name = true` occurs earlier in `fnName`. */
export function validatesBeforeLatch(
  source: string,
  fnName: string,
  latchName: string,
  requiredCalls: string[]
): boolean {
  const latches = assignmentPositions(source, fnName, latchName);
  if (latches.length === 0) return false;
  const latch = latches[0];
  return requiredCalls.every((callName) => {
    const calls = callPositions(source, fnName, callName);
    return calls.length > 0 && calls.some((position) => position < latch);
  });
}

/** Names defined on globalThis with an explicit `enumerable: false` descriptor. */
export function nonEnumerableGlobals(source: string, fileName?: string): string[] {
  const names = new Set<string>();
  walk(parseSource(source, fileName), (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
        !ts.isIdentifier(node.expression.expression) || node.expression.expression.text !== 'Object' ||
        node.expression.name.text !== 'defineProperty' || node.arguments.length < 3 ||
        !isGlobalThis(node.arguments[0])) return;
    const descriptor = node.arguments[2];
    if (!ts.isObjectLiteralExpression(descriptor)) return;
    const hidden = descriptor.properties.some((property) => {
      if (!ts.isPropertyAssignment(property)) return false;
      const key = property.name;
      const keyText = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : '';
      return keyText === 'enumerable' && property.initializer.kind === ts.SyntaxKind.FalseKeyword;
    });
    if (hidden && ts.isStringLiteralLike(node.arguments[1])) names.add(node.arguments[1].text);
  });
  return Array.from(names).sort();
}
