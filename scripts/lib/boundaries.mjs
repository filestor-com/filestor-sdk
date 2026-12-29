import ts from 'typescript';

// Shared TypeScript-AST helpers for the declared-module boundary checkers
// (scripts/check-cli-boundaries.mjs, scripts/check-client-boundaries.mjs and
// the MCP companion layer checker). Each checker owns its own module rules;
// these helpers only classify syntax. They are a regression guard, not a
// sandbox.

// Members and identifiers that reach constructors, prototypes, property
// descriptors or dynamic code from any value. They are never needed by these
// boundary modules and are refused on every receiver.
export const reflectiveMembers = new Set(['constructor', '__proto__', 'prototype', 'caller', 'callee', 'arguments',
  'getPrototypeOf', 'setPrototypeOf', 'defineProperty', 'defineProperties', 'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);
export const reflectiveIdentifiers = new Set(['Reflect', 'Proxy', 'globalThis', 'eval', 'Function', 'arguments']);

export function permittedAmbientUse(node, use) {
  const parent = node.parent;
  if (use === 'value') return true;
  if (use === 'new') return ts.isNewExpression(parent) && parent.expression === node;
  if (use === 'call') return ts.isCallExpression(parent) && parent.expression === node;
  return Array.isArray(use) && ts.isPropertyAccessExpression(parent) && parent.expression === node && use.includes(parent.name.text)
    && ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
}

export function staticName(name) {
  return ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined;
}

/** Refuse reflective reads in any declared module: no member or key can be computed at runtime. */
export function checkReflective(node, fail) {
  for (let parent = node.parent; parent; parent = parent.parent) if (ts.isTypeNode(parent)) return;
  if (ts.isPropertyAccessExpression(node) && reflectiveMembers.has(staticName(node.name))) fail('Reflective member access: ' + staticName(node.name));
  // Only numeric literal indexes are admitted. String keys must use dot access
  // so that every member name is visible to this checker.
  if (ts.isElementAccessExpression(node) && !ts.isNumericLiteral(node.argumentExpression)) fail('Computed or string-keyed member access');
  if (ts.isComputedPropertyName(node)) fail('Computed property key');
  if ((ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
    const key = ts.isBindingElement(node) ? node.propertyName ?? node.name : node.name;
    if (reflectiveMembers.has(staticName(key))) fail('Reflective property key: ' + staticName(key));
  }
  if (ts.isMetaProperty(node)) fail('Meta property access');
  if (ts.isIdentifier(node) && valueReference(node) && reflectiveIdentifiers.has(node.text)) fail('Reflective identifier: ' + node.text);
}

export function valueReference(node) {
  for (let parent = node.parent; parent; parent = parent.parent) if (ts.isTypeNode(parent)) return false;
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent)
    || ts.isMethodSignature(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === node) return false;
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent) || ts.isFunctionDeclaration(parent)
    || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) || ts.isClassExpression(parent) || ts.isTypeAliasDeclaration(parent)
    || ts.isInterfaceDeclaration(parent) || ts.isTypeParameterDeclaration(parent) || ts.isEnumDeclaration(parent) || ts.isEnumMember(parent)
    || ts.isImportClause(parent) || ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent)) && parent.name === node) return false;
  if ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent)) && parent.propertyName === node) return false;
  if ((ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node) return false;
  return true;
}

export function isolatedChecker(source) {
  const host = {
    getSourceFile: name => name === source.fileName ? source : undefined,
    getDefaultLibFileName: () => '', getCurrentDirectory: () => '/',
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
    fileExists: name => name === source.fileName, readFile: name => name === source.fileName ? source.text : undefined,
    directoryExists: () => false, getDirectories: () => [], readDirectory: () => [],
    writeFile: () => { throw new Error('Boundary analysis never emits files'); },
  };
  return ts.createProgram([source.fileName], { noLib: true, noResolve: true, allowJs: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }, host).getTypeChecker();
}

export function valueBinding(node, source, checker) {
  const symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
  if (!symbol) return 'ambient';
  const declarations = symbol.declarations ?? [];
  if (!declarations.length || !declarations.every(declaration => declaration.getSourceFile() === source)) return 'ambient';
  if (symbol.flags & ts.SymbolFlags.Alias) {
    return declarations.every(declaration => {
      if (ts.isImportClause(declaration)) return !declaration.isTypeOnly;
      if (ts.isImportSpecifier(declaration)) return !declaration.isTypeOnly && !declaration.parent.parent.isTypeOnly;
      if (ts.isNamespaceImport(declaration)) return !declaration.parent.isTypeOnly;
      return false;
    }) ? 'local' : 'type-only';
  }
  return (symbol.flags & ts.SymbolFlags.Value) !== 0 ? 'local' : 'type-only';
}

// Identifiers the generated standalone validators may never reference: module
// loading, dynamic code and the global object (typed-client.md section 8).
const generatedForbidden = new Set(['require', 'eval', 'Function', 'globalThis', 'module', 'exports', 'process']);

/** Violations in the generated validators module: imports, re-exports,
 * dynamic import, import.meta, require, eval, Function or globalThis. */
export function generatedValidatorViolations(text) {
  const source = ts.createSourceFile('/validators.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const errors = source.parseDiagnostics.map(() => 'Invalid syntax');
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) errors.push('Import declaration');
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) errors.push('Re-export');
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) errors.push('Dynamic import');
    if (ts.isMetaProperty(node)) errors.push('Meta property');
    if (ts.isIdentifier(node) && generatedForbidden.has(node.text) && valueReference(node)) errors.push('Forbidden identifier: ' + node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...new Set(errors)];
}
