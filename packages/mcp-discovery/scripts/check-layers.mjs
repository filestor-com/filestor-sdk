import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import { checkCliSource, checkReflective, isolatedChecker, permittedAmbientUse, staticName, valueBinding, valueReference } from '../../../scripts/check-cli-boundaries.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const rootFile = 'bin/filestor-mcp.mjs';
// Layering (docs/design/mcp-execution.md section 12 and Appendix A.9). Each
// declared file has one role:
// - formatter: the unchanged discovery formatter (`metadata`);
// - pure: configuration, policy, tool definitions, execution orchestration,
//   the check report and the Filestor-Client label cell, with no process, environment, filesystem,
//   network, timers or console; runtime values only from sibling modules
//   and, by exact name, the public `@filestor/sdk/helpers` entry; only
//   types from `@filestor/sdk` and `@filestor/sdk/contract`;
// - adapter: the official MCP server registration (`server`);
// - transport: response completion, cancellation ownership, EOF draining;
// - infra: the file tools' real-path containment and `@filestor/sdk/node`
//   calls (`node/files`), with an exact named import list, the bounded
//   `realpath.native` wrapper and a frozen primitive table;
// - root: the composition root, with exact process, environment, client,
//   file-tool and transport shapes.
const roles = {
  'src/metadata.ts': 'formatter',
  'src/config.ts': 'pure',
  'src/policy.ts': 'pure',
  'src/tools.ts': 'pure',
  'src/execute.ts': 'pure',
  'src/check.ts': 'pure',
  'src/paths.ts': 'pure',
  'src/label.ts': 'pure',
  'src/server.ts': 'adapter',
  'src/transport.ts': 'transport',
  'src/node/files.ts': 'infra',
  [rootFile]: 'root',
};
// The public package entries a pure module may import types from.
const typeOnlyEntries = ['@filestor/sdk', '@filestor/sdk/contract'];
const imports = {
  'src/metadata.ts': [],
  'src/config.ts': [...typeOnlyEntries, './paths.js', './policy.js'],
  'src/policy.ts': [...typeOnlyEntries, './config.js'],
  'src/tools.ts': [...typeOnlyEntries, './config.js', './metadata.js', './policy.js'],
  'src/execute.ts': [...typeOnlyEntries, '@filestor/sdk/helpers', './config.js', './policy.js'],
  'src/check.ts': [...typeOnlyEntries, './config.js', './execute.js', './policy.js'],
  'src/paths.ts': [...typeOnlyEntries],
  'src/label.ts': [],
  'src/server.ts': ['@modelcontextprotocol/sdk/server/index.js', '@modelcontextprotocol/sdk/types.js', './check.js', './config.js', './execute.js',
    './label.js', './metadata.js', './policy.js', './tools.js'],
  'src/transport.ts': ['@modelcontextprotocol/sdk/server/stdio.js', '@modelcontextprotocol/sdk/shared/stdio.js', '@modelcontextprotocol/sdk/types.js', 'node:stream'],
  'src/node/files.ts': ['node:fs', 'node:fs/promises', 'node:path', '@filestor/sdk/node', '../execute.js', '../paths.js'],
  [rootFile]: ['node:process', '@filestor/sdk/contract', '@filestor/sdk', '../dist/config.js', '../dist/server.js', '../dist/transport.js',
    '../dist/node/files.js', '../dist/label.js'],
};
// Exact named runtime imports of the infrastructure module, per specifier
// (A.9 and the Appendix B "#59 round 4" resolution): `realpath` from
// `node:fs` only for `realpath.native`, which `node:fs/promises` lacks.
// Every other import of a declared specifier is type-only.
const infraImports = {
  'src/node/files.ts': new Map([['node:fs', ['realpath']], ['node:fs/promises', ['lstat']], ['node:path', ['delimiter', 'sep']],
    ['@filestor/sdk/node', ['downloadToFile', 'uploadFile']], ['../paths.js', ['formatPath', 'parseLocalPath', 'within']], ['../execute.js', []]]),
};
// The infrastructure primitives, referenced only as shorthand entries of the
// module's one frozen table (`filePrimitives`), and the platform values, only
// in the frozen `localPlatform` record.
const tablePrimitives = new Set(['realPath', 'lstat', 'uploadFile', 'downloadToFile']);
const platformValues = new Set(['delimiter', 'sep']);
// Exact runtime names a pure module may import from the public helper entry:
// the shared public projection and outcome view (decision D7), the
// bulk-delete summary (decision D15) and the Board work context
// (board-agent-workflow.md section 3). Every other import of that entry is
// type-only.
const helperImports = { 'src/execute.ts': ['agentContextFor', 'boardWorkContext', 'outcomeView', 'projectResult', 'summarizeBulkDelete'] };
// Default-deny ambient values: exactly the builtins each module uses, each in
// its one use shape ('new', 'call', 'value' or direct calls of listed members).
const ambient = {
  'src/config.ts': { Object: ['freeze', 'keys', 'entries'], URL: 'new', Set: 'new', undefined: 'value' },
  'src/policy.ts': { Object: ['entries', 'keys', 'hasOwn', 'freeze'], Array: ['isArray'], Set: 'new', Error: 'new', undefined: 'value' },
  'src/tools.ts': { Object: ['keys', 'freeze'], Map: 'new', undefined: 'value' },
  'src/execute.ts': { Object: ['entries', 'fromEntries'], Array: ['isArray'], JSON: ['stringify'], TextEncoder: 'new', Map: 'new', undefined: 'value' },
  'src/check.ts': { Object: ['entries', 'fromEntries', 'hasOwn'], Array: ['isArray'], JSON: ['stringify'], Map: 'new', Error: 'new', undefined: 'value' },
  'src/paths.ts': { Object: ['freeze'], Set: 'new', undefined: 'value' },
  'src/label.ts': { Object: ['freeze'], Map: 'new', undefined: 'value' },
  'src/node/files.ts': { Object: ['freeze'], Promise: 'new', AbortSignal: ['timeout', 'any'], undefined: 'value' },
  'src/server.ts': { Object: ['keys', 'entries'], Map: 'new', Error: 'new', undefined: 'value' },
  'src/transport.ts': { Map: 'new', Set: 'new', Promise: 'new', Error: 'new', JSON: ['stringify'], Buffer: ['byteLength'],
    setTimeout: 'call', clearTimeout: 'call', queueMicrotask: 'call', undefined: 'value' },
  [rootFile]: { Error: 'new', undefined: 'value' },
};
const infrastructure = new Set(['globalThis', 'global', 'fetch', 'WebSocket', 'XMLHttpRequest', 'eval', 'Function', 'require', 'console', 'Deno', 'Bun', 'Reflect', 'Proxy',
  'createMemoryCookieJar']);
const terminal = call => ts.isCallExpression(call) && ts.isExpressionStatement(call.parent);
const arrow = node => node !== undefined && ts.isArrowFunction(node);
const literal = (node, values) => node !== undefined && ts.isStringLiteral(node) && (values === undefined || values.includes(node.text));
const isPropertyValue = node => ts.isPropertyAssignment(node.parent) && node.parent.initializer === node;

// The section 4.1 variables, each read only as `process.env.<NAME>` by static
// member, never enumerated or computed.
const environmentNames = new Set(['FILESTOR_BASE_URL', 'FILESTOR_ALLOW_LOCALHOST_HTTP', 'FILESTOR_API_TOKEN', 'FILESTOR_FRONTEND_ORIGIN',
  'FILESTOR_MCP_EXPOSURE', 'FILESTOR_MCP_RISKS', 'FILESTOR_MCP_OPERATIONS', 'FILESTOR_MCP_RETRY', 'FILESTOR_MCP_ROOTS']);
// The frozen configuration members the root may read, only to wire the client
// and to adopt the fixed startup diagnostic.
const configurationMembers = new Set(['diagnostic', 'mode', 'baseUrl', 'allowLocalhostHttp', 'frontendOrigin', 'roots']);
const clientConfigKeys = new Set(['baseUrl', 'allowLocalhostHttp', 'frontendOrigin', 'clientLabel', 'auth']);
// The Filestor-Client label getter (board-agent-workflow.md section 2): only
// the root's label cell's `current`, as a token client's `clientLabel`.
const labelGetter = node => node !== undefined && ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.expression)
  && node.expression.text === 'label' && node.name.text === 'current';
const labelConfigValue = node => labelGetter(node) && ts.isPropertyAssignment(node.parent) && staticName(node.parent.name) === 'clientLabel'
  && ts.isObjectLiteralExpression(node.parent.parent) && ts.isCallExpression(node.parent.parent.parent)
  && ts.isIdentifier(node.parent.parent.parent.expression) && node.parent.parent.parent.expression.text === 'createClient';

// The transport class must be the fixed compiled module's export, bound once.
function fixedTransport(identifier, checker) {
  const declarations = checker.getSymbolAtLocation(identifier)?.declarations ?? [];
  if (declarations.length !== 1) return false;
  const [binding] = declarations;
  if (!ts.isBindingElement(binding) || !ts.isObjectBindingPattern(binding.parent) || binding.name.getText() !== 'DiscoveryTransport'
    || (binding.propertyName && binding.propertyName.getText() !== 'DiscoveryTransport') || binding.dotDotDotToken) return false;
  const declaration = binding.parent.parent;
  if (!ts.isVariableDeclaration(declaration) || !(declaration.parent.flags & ts.NodeFlags.Const)) return false;
  const initializer = declaration.initializer;
  return initializer !== undefined && ts.isAwaitExpression(initializer) && ts.isCallExpression(initializer.expression)
    && initializer.expression.expression.kind === ts.SyntaxKind.ImportKeyword && initializer.expression.arguments.length === 1
    && literal(initializer.expression.arguments[0], ['../dist/transport.js']);
}

// `process.env.<NAME>` for the closed list, by static member only. Ordinary
// names are read as an object-literal property value. The token is admitted
// in exactly two shapes: its value-free length read
// (`process.env.FILESTOR_API_TOKEN?.length` as a property value) and the
// deferred provider (`getToken: async () => process.env.FILESTOR_API_TOKEN ?? ''`).
function environmentUse(env, counts) {
  const read = env.parent;
  if (!ts.isPropertyAccessExpression(read) || read.expression !== env || read.questionDotToken || !environmentNames.has(read.name.text)) return false;
  if (read.name.text !== 'FILESTOR_API_TOKEN') return isPropertyValue(read);
  const parent = read.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === read && parent.questionDotToken && parent.name.text === 'length' && isPropertyValue(parent)) {
    counts.tokenLength += 1;
    return true;
  }
  if (ts.isBinaryExpression(parent) && parent.left === read && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    && ts.isStringLiteral(parent.right) && parent.right.text === '') {
    const provider = parent.parent;
    if (ts.isArrowFunction(provider) && provider.body === parent && provider.parameters.length === 0 && provider.modifiers?.length === 1
      && provider.modifiers[0].kind === ts.SyntaxKind.AsyncKeyword && ts.isPropertyAssignment(provider.parent)
      && provider.parent.initializer === provider && staticName(provider.parent.name) === 'getToken') {
      counts.tokenProvider += 1;
      return true;
    }
  }
  return false;
}

// The exact process member uses of the reviewed composition root; nothing else.
function permittedProcessUse(node, checker, counts) {
  const member = node.parent;
  if (!ts.isPropertyAccessExpression(member) || member.expression !== node) return false;
  const name = member.name.text, outer = member.parent;
  if (name === 'env') return environmentUse(member, counts);
  if (name === 'exitCode') return ts.isBinaryExpression(outer) && outer.left === member && outer.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  if (name === 'exit') return ts.isCallExpression(outer) && outer.expression === member && terminal(outer) && outer.arguments.length === 1;
  if (name === 'once') return ts.isCallExpression(outer) && outer.expression === member && terminal(outer) && outer.arguments.length === 2
    && literal(outer.arguments[0], ['SIGTERM', 'SIGINT']) && arrow(outer.arguments[1]);
  if (name === 'argv') return ts.isPropertyAccessExpression(outer) && outer.expression === member && outer.name.text === 'length'
    && ts.isBinaryExpression(outer.parent) && outer.parent.left === outer
    && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(outer.parent.operatorToken.kind);
  if (name === 'stderr') {
    if (!ts.isPropertyAccessExpression(outer) || outer.expression !== member) return false;
    const call = outer.parent;
    if (!ts.isCallExpression(call) || call.expression !== outer || !terminal(call) || call.arguments.length !== 2) return false;
    // A fixed line: a literal, or the `diagnostic` binding, whose every
    // assignment is itself checked below.
    if (outer.name.text === 'write') return (literal(call.arguments[0]) || diagnosticReference(call.arguments[0])) && arrow(call.arguments[1]);
    return outer.name.text === 'on' && literal(call.arguments[0], ['error']) && arrow(call.arguments[1]);
  }
  if (name === 'stdin' || name === 'stdout') {
    const construction = outer;
    return ts.isNewExpression(construction) && construction.arguments?.length === 3
      && construction.arguments[name === 'stdin' ? 0 : 1] === member
      && ts.isIdentifier(construction.expression) && fixedTransport(construction.expression, checker);
  }
  return false;
}

const diagnosticReference = node => ts.isIdentifier(node) && node.text === 'diagnostic';
const configurationRead = (node, names = configurationMembers) => ts.isPropertyAccessExpression(node) && !node.questionDotToken
  && ts.isIdentifier(node.expression) && node.expression.text === 'configuration' && names.has(node.name.text);

// The root's only non-process member uses. The transport instance owns the
// standard streams, so it and the server may not be aliased, passed elsewhere
// or dereferenced beyond these exact uses (e.g. transport.input or the
// inherited transport._stdin would recover stdin/stdout). The frozen
// configuration is read only through its closed member list, never written.
function permittedRootMember(member) {
  const outer = member.parent;
  if (ts.isIdentifier(member.expression) && member.expression.text === 'configuration') {
    return configurationRead(member) && !(ts.isBinaryExpression(outer) && outer.left === member && outer.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && outer.operatorToken.kind <= ts.SyntaxKind.LastAssignment);
  }
  // Whether any file-tool root is configured.
  if (member.name.text === 'length' && configurationRead(member.expression, new Set(['roots']))) return true;
  // The token length, after environmentUse admitted its `process.env` read.
  if (member.name.text === 'length' && member.questionDotToken && ts.isPropertyAccessExpression(member.expression)
    && member.expression.name.text === 'FILESTOR_API_TOKEN' && ts.isPropertyAccessExpression(member.expression.expression)
    && ts.isIdentifier(member.expression.expression.expression) && member.expression.expression.expression.text === 'process') return true;
  if (!ts.isIdentifier(member.expression)) return false;
  const receiver = member.expression.text, name = member.name.text;
  if (receiver === 'transport' && name === 'fail') return ts.isCallExpression(outer) && outer.expression === member && outer.arguments.length === 0;
  if (receiver === 'server' && name === 'onerror') return ts.isBinaryExpression(outer) && outer.left === member && outer.operatorToken.kind === ts.SyntaxKind.EqualsToken && arrow(outer.right);
  if (receiver === 'label') return name === 'current' && labelConfigValue(member);
  if (receiver === 'server' && name === 'connect') return ts.isCallExpression(outer) && outer.expression === member && outer.arguments.length === 1
    && ts.isIdentifier(outer.arguments[0]) && outer.arguments[0].text === 'transport' && ts.isAwaitExpression(outer.parent);
  return false;
}
function permittedRootBinding(node) {
  const parent = node.parent;
  if ((ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === node) return true;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return permittedRootMember(parent);
  if (node.text === 'transport' && ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isNewExpression(parent.right)) return true;
  if (node.text === 'transport' && ts.isCallExpression(parent) && parent.arguments.includes(node)) return ts.isPropertyAccessExpression(parent.expression) && permittedRootMember(parent.expression);
  return false;
}

// The fixed binding `const { <names> } = await import('<entry>')`, with each
// name unaliased, undefaulted and exactly from `names`.
function fixedImportBinding(call, names) {
  const awaited = call.parent, declaration = awaited.parent;
  if (!ts.isAwaitExpression(awaited) || !ts.isVariableDeclaration(declaration) || declaration.initializer !== awaited
    || !(declaration.parent.flags & ts.NodeFlags.Const) || !ts.isObjectBindingPattern(declaration.name)) return false;
  const elements = declaration.name.elements;
  return elements.length === names.length && elements.every((element, index) => !element.propertyName && !element.dotDotDotToken
    && !element.initializer && ts.isIdentifier(element.name) && element.name.text === names[index]);
}

// The `createClient` configuration: one object literal of plain property
// assignments from a closed key set (so never `fetch`, a spread or a
// shorthand), whose `auth` is a literal `none` or `apiToken` mode, never a
// session or cookie jar; a token client has no frontend Origin.
function clientConfiguration(call) {
  if (call.arguments.length !== 1 || !ts.isObjectLiteralExpression(call.arguments[0])) return false;
  const members = call.arguments[0].properties;
  if (!members.every(member => ts.isPropertyAssignment(member) && !ts.isComputedPropertyName(member.name))) return false;
  const names = members.map(member => staticName(member.name));
  if (new Set(names).size !== names.length || !names.every(item => clientConfigKeys.has(item))) return false;
  // Every configuration value except `auth` and the label getter is the
  // matching configuration member.
  if (!members.every(member => staticName(member.name) === 'auth' || (staticName(member.name) === 'clientLabel' ? labelGetter(member.initializer)
    : configurationRead(member.initializer, new Set([staticName(member.name)]))))) return false;
  const auth = members.find(member => staticName(member.name) === 'auth')?.initializer;
  if (!auth || !ts.isObjectLiteralExpression(auth)) return false;
  if (!auth.properties.every(member => ts.isPropertyAssignment(member) && !ts.isComputedPropertyName(member.name))) return false;
  const authNames = auth.properties.map(member => staticName(member.name));
  const mode = auth.properties.find(member => staticName(member.name) === 'mode')?.initializer;
  if (!mode || !ts.isStringLiteral(mode)) return false;
  // The label is sent only beside the bearer token, so only a token client takes it.
  if (mode.text === 'none') return authNames.length === 1 && !names.includes('clientLabel');
  return mode.text === 'apiToken' && authNames.length === 2 && authNames.includes('token') && !names.includes('frontendOrigin');
}

// The label cell, created only as `const label = createClientLabel()` (the
// createClientLabel rule below), is used only as the token client's getter
// and the server's last argument: never aliased, passed elsewhere or settled.
function labelUse(node) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return labelConfigValue(parent);
  return ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === 'createFilestorServer' && parent.arguments[6] === node;
}

// Composition-root wiring: the client entry, the configuration and the
// server construction each in one fixed shape.
function checkRootWiring(node, fail) {
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && literal(node.arguments[0], ['@filestor/sdk'])
    && !fixedImportBinding(node, ['createClient'])) fail('client entry import outside the fixed createClient binding');
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && literal(node.arguments[0], ['../dist/node/files.js'])
    && !fixedImportBinding(node, ['createFileTools', 'localPlatform'])) fail('file-tool import outside the fixed binding');
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && literal(node.arguments[0], ['../dist/label.js'])
    && !fixedImportBinding(node, ['createClientLabel'])) fail('label import outside the fixed binding');
  if (ts.isIdentifier(node) && valueReference(node)) {
    const parent = node.parent;
    if (node.text === 'createClient' && !(ts.isCallExpression(parent) && parent.expression === node && clientConfiguration(parent))) {
      fail('createClient outside the none/apiToken configuration shape');
    }
    // The environment record and the bundled catalog (the allowlist vocabulary).
    // The environment record, the bundled catalog (the allowlist vocabulary)
    // and the platform's path rules (the roots grammar).
    if (node.text === 'operatorConfiguration' && !(ts.isCallExpression(parent) && parent.expression === node && parent.arguments.length === 3
      && ts.isIdentifier(parent.arguments[1]) && parent.arguments[1].text === 'operationCatalog'
      && ts.isIdentifier(parent.arguments[2]) && parent.arguments[2].text === 'localPlatform'
      && ts.isObjectLiteralExpression(parent.arguments[0]) && ts.isVariableDeclaration(parent.parent) && staticName(parent.parent.name) === 'configuration'
      && parent.arguments[0].properties.every(member => ts.isPropertyAssignment(member) && !ts.isComputedPropertyName(member.name)
        && ts.isPropertyAccessExpression(member.initializer) && (ts.isIdentifier(member.initializer.expression)
          ? false : ts.isPropertyAccessExpression(member.initializer.expression)))))
      fail('operatorConfiguration outside the environment-record shape');
    if (node.text === 'createFilestorServer' && !(ts.isCallExpression(parent) && parent.expression === node && parent.arguments.length === 7
      && parent.arguments.every((argument, index) => ts.isIdentifier(argument)
        && argument.text === ['operationCatalog', 'schemaComponents', 'operationInputSchemas', 'configuration', 'client', 'files', 'label'][index])))
      fail('createFilestorServer outside its fixed arguments');
    if (node.text === 'createClientLabel' && !(ts.isCallExpression(parent) && parent.expression === node && parent.arguments.length === 0
      && ts.isVariableDeclaration(parent.parent) && parent.parent.initializer === parent && ts.isIdentifier(parent.parent.name)
      && parent.parent.name.text === 'label' && Boolean(parent.parent.parent.flags & ts.NodeFlags.Const)))
      fail('createClientLabel outside the fixed label declaration');
    if (node.text === 'label' && !labelUse(node)) fail('label cell outside its fixed uses');
    // The file port: created only from the root's client and the configured
    // roots, awaited (the roots are resolved once at startup).
    if (node.text === 'createFileTools' && !(ts.isCallExpression(parent) && parent.expression === node && parent.arguments.length === 2
      && ts.isIdentifier(parent.arguments[0]) && parent.arguments[0].text === 'client' && configurationRead(parent.arguments[1], new Set(['roots']))
      && ts.isAwaitExpression(parent.parent)))
      fail('createFileTools outside its fixed arguments');
    if (node.text === 'localPlatform' && !(ts.isCallExpression(parent) && parent.arguments[2] === node && ts.isIdentifier(parent.expression)
      && parent.expression.text === 'operatorConfiguration'))
      fail('localPlatform outside the configuration call');
    if (node.text === 'diagnostic') {
      const declared = ts.isVariableDeclaration(parent) && parent.name === node && literal(parent.initializer);
      const assigned = ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && (configurationRead(parent.right, new Set(['diagnostic'])) || literal(parent.right));
      const written = ts.isCallExpression(parent) && parent.arguments[0] === node && ts.isPropertyAccessExpression(parent.expression)
        && parent.expression.name.text === 'write';
      if (!(declared || assigned || written)) fail('diagnostic outside its fixed shapes');
    }
    if (node.text === 'configuration' && !(ts.isPropertyAccessExpression(parent) && parent.expression === node)
      && !(ts.isCallExpression(parent) && parent.arguments.includes(node) && ts.isIdentifier(parent.expression) && parent.expression.text === 'createFilestorServer')) {
      fail('configuration outside its member reads');
    }
  }
}

function checkPureImport(file, node, helperValues, fail) {
  const name = node.moduleSpecifier.text, clause = node.importClause;
  const typeOnly = Boolean(clause?.isTypeOnly || (!clause?.name && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)
    && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(item => item.isTypeOnly)));
  if (typeOnlyEntries.includes(name) && !typeOnly) fail('runtime import of a type-only package entry');
  if (name === '@filestor/sdk/helpers' && !typeOnly) {
    const allowed = helperImports[file] ?? [];
    if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)
      || !clause.namedBindings.elements.every(item => item.isTypeOnly || (!item.propertyName && allowed.includes(item.name.text)))) {
      fail('helper import outside the exact names');
    } else for (const item of clause.namedBindings.elements) if (!item.isTypeOnly) helperValues.add(item.name.text);
  }
  if (!clause || (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))) fail('side-effect or namespace import');
}

// A top-level `const <name> = Object.freeze({...})` declaration.
function frozenTopLevel(declaration, name) {
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) || declaration.name.text !== name
    || !(declaration.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(declaration.parent.parent)
    || !ts.isSourceFile(declaration.parent.parent.parent)) return false;
  const call = declaration.initializer;
  return call !== undefined && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)
    && ts.isIdentifier(call.expression.expression) && call.expression.expression.text === 'Object' && call.expression.name.text === 'freeze'
    && call.arguments.length === 1 && ts.isObjectLiteralExpression(call.arguments[0]);
}
const enclosing = (node, predicate) => { for (let parent = node.parent; parent; parent = parent.parent) if (predicate(parent)) return parent; return undefined; };

// The bounded real-path wrapper, exactly:
//   const realPath = (target) => new Promise((resolve) => {
//     try { realpath.native(target, (error, resolved) => resolve(...)); } catch { resolve(undefined); }
//   });
// one native call whose path is the wrapper's own parameter and whose
// callback settles the one Promise; nothing else may reach `realpath`.
function boundedRealPath(node) {
  const member = node.parent;
  if (!ts.isPropertyAccessExpression(member) || member.expression !== node || member.name.text !== 'native') return false;
  const call = member.parent;
  if (!ts.isCallExpression(call) || call.expression !== member || call.arguments.length !== 2 || !ts.isExpressionStatement(call.parent)) return false;
  const [target, callback] = call.arguments;
  if (!arrow(callback) || callback.parameters.length !== 2 || !ts.isIdentifier(target)) return false;
  const block = call.parent.parent, attempt = block.parent;
  if (!ts.isBlock(block) || block.statements.length !== 1 || !ts.isTryStatement(attempt) || attempt.tryBlock !== block || attempt.finallyBlock) return false;
  const body = attempt.parent, executor = body.parent;
  if (!ts.isBlock(body) || body.statements.length !== 1 || !arrow(executor) || executor.body !== body || executor.parameters.length !== 1) return false;
  const promise = executor.parent;
  if (!ts.isNewExpression(promise) || !ts.isIdentifier(promise.expression) || promise.expression.text !== 'Promise'
    || promise.arguments?.length !== 1 || promise.arguments[0] !== executor) return false;
  const wrapper = promise.parent;
  if (!arrow(wrapper) || wrapper.body !== promise || wrapper.parameters.length !== 1 || !ts.isIdentifier(wrapper.parameters[0].name)
    || wrapper.parameters[0].name.text !== target.text) return false;
  const declaration = wrapper.parent;
  return ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.name.text === 'realPath'
    && Boolean(declaration.parent.flags & ts.NodeFlags.Const) && ts.isVariableStatement(declaration.parent.parent)
    && ts.isSourceFile(declaration.parent.parent.parent);
}

// Infrastructure imports: named only, exactly the listed runtime names per
// specifier, everything else type-only; and the exact uses of each value.
function checkInfra(file, source, fail) {
  const allowed = infraImports[file];
  const values = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const names = allowed.get(statement.moduleSpecifier.text), clause = statement.importClause;
    if (names === undefined || !clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
      fail('infrastructure import outside the exact named shape');
      continue;
    }
    for (const item of clause.namedBindings.elements) {
      if (clause.isTypeOnly || item.isTypeOnly) continue;
      if (item.propertyName || !names.includes(item.name.text)) fail('infrastructure import outside the exact names');
      else values.add(item.name.text);
    }
  }
  const uses = new Map();
  const count = name => uses.set(name, (uses.get(name) ?? 0) + 1);
  function visit(node) {
    if (ts.isIdentifier(node) && valueReference(node) && (values.has(node.text) || node.text === 'realPath')) {
      const parent = node.parent;
      if (node.text === 'realpath') {
        if (!boundedRealPath(node)) fail('realpath outside the bounded native wrapper');
        count('realpath');
      } else if (tablePrimitives.has(node.text)) {
        const table = ts.isShorthandPropertyAssignment(parent) ? enclosing(parent, ts.isVariableDeclaration) : undefined;
        if (table === undefined || !frozenTopLevel(table, 'filePrimitives') || parent.parent.parent !== table.initializer) {
          fail('file primitive outside the frozen primitive table');
        }
        count(node.text);
      } else if (platformValues.has(node.text)) {
        const record = enclosing(node, ts.isVariableDeclaration);
        if (record === undefined || !frozenTopLevel(record, 'localPlatform')) fail('platform value outside the frozen platform record');
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'filePrimitives') {
      const literalTable = frozenTopLevel(node, 'filePrimitives') ? node.initializer.arguments[0] : undefined;
      if (literalTable === undefined || !literalTable.properties.every(item => ts.isShorthandPropertyAssignment(item) && tablePrimitives.has(item.name.text))
        || literalTable.properties.length !== tablePrimitives.size) fail('primitive table outside its exact shape');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (uses.get('realpath') !== undefined && uses.get('realpath') !== 1) fail('realpath used more than once');
  for (const name of tablePrimitives) if ((uses.get(name) ?? 0) > 1) fail('file primitive used more than once: ' + name);
}

export function checkSource(file, text, { requireTokenShapes = false } = {}) {
  const errors = [], fail = x => errors.push(x);
  if (!Object.hasOwn(imports, file)) return ['undeclared source'];
  const role = roles[file];
  if (role === 'formatter') return checkCliSource(text, 'formatter');
  const source = ts.createSourceFile('/' + file, text, ts.ScriptTarget.Latest, true, file === rootFile ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const checker = isolatedChecker(source);
  for (const _ of source.parseDiagnostics) fail('invalid syntax');
  const counts = { tokenLength: 0, tokenProvider: 0 }, helperValues = new Set();
  // Collect bindings before checking uses: imports may follow their references.
  // Check names conservatively even when shadowed; never grant new authority.
  const processBindings = new Set(['process']), processDeclarations = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (role === 'pure') checkPureImport(file, statement, helperValues, fail);
    if (statement.moduleSpecifier.text !== 'node:process') continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly || clause.namedBindings && !ts.isNamespaceImport(clause.namedBindings)) fail('process import binding');
    if (clause?.name) { processBindings.add(clause.name.text); processDeclarations.add(clause.name); }
    if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      processBindings.add(clause.namedBindings.name.text); processDeclarations.add(clause.namedBindings.name);
    }
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      if (!ts.isStringLiteral(node.moduleSpecifier) || !imports[file].includes(node.moduleSpecifier.text)) fail('foreign import');
      if (node.moduleSpecifier.text === 'node:stream' && !node.importClause?.isTypeOnly) fail('stream runtime import');
      // The root imports only the process statically; everything else is a fixed dynamic import.
      if (file === rootFile && node.moduleSpecifier.text !== 'node:process') fail('root static import');
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier || ts.isImportEqualsDeclaration(node)) fail('indirect import');
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      (file !== rootFile || node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0]) || !imports[file].includes(node.arguments[0].text) || node.arguments[0].text === 'node:process')) fail('dynamic import');
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) fail('ambient declaration');
    if (file === rootFile && node.kind === ts.SyntaxKind.ThisKeyword) fail('implicit receiver in root');
    if ((role === 'pure' || role === 'infra') && node.kind === ts.SyntaxKind.ThisKeyword) fail('implicit receiver in pure or infrastructure module');
    if ((role === 'pure' || role === 'infra') && (ts.isClassDeclaration(node) || ts.isClassExpression(node))) fail('class in pure or infrastructure module');
    checkReflective(node, fail);
    if (ts.isIdentifier(node) && infrastructure.has(node.text)) fail('ambient infrastructure');
    if (ts.isIdentifier(node) && valueReference(node) && !processBindings.has(node.text)) {
      const binding = valueBinding(node, source, checker);
      if (binding === 'type-only' || (binding === 'ambient' && !(Object.hasOwn(ambient[file], node.text) && permittedAmbientUse(node, ambient[file][node.text]))))
        fail('unapproved ambient or type-only value: ' + node.text);
    }
    // An imported helper is only called directly, never aliased or passed on.
    if (role === 'pure' && ts.isIdentifier(node) && helperValues.has(node.text) && valueReference(node)
      && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) fail('helper value outside a direct call');
    if (file === rootFile) checkRootWiring(node, fail);
    if (file === rootFile && ts.isPropertyAccessExpression(node) && !(ts.isIdentifier(node.expression) && processBindings.has(node.expression.text))
      && !(ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && processBindings.has(node.expression.expression.text))
      && !permittedRootMember(node)) fail('root member access');
    if (file === rootFile && ts.isIdentifier(node) && ['transport', 'server'].includes(node.text) && !permittedRootBinding(node)) fail('root transport or server alias');
    if (ts.isIdentifier(node) && processBindings.has(node.text)) {
      if (file !== rootFile) fail('process outside root');
      else if (!(processDeclarations.has(node) || permittedProcessUse(node, checker, counts))) fail('process authority');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (role === 'infra') checkInfra(file, source, fail);
  if (counts.tokenLength > 1 || counts.tokenProvider > 1) fail('FILESTOR_API_TOKEN read outside its two admitted shapes');
  // The declared root must validate the token length and defer the value to
  // the provider exactly once each; isolated fixtures may opt out.
  if (requireTokenShapes && (counts.tokenLength !== 1 || counts.tokenProvider !== 1)) fail('FILESTOR_API_TOKEN shapes missing');
  return [...new Set(errors)];
}
// The declared regular sources under a directory; the only subdirectory is `src/node`.
async function sources(directory) {
  const found = [];
  for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
    const name = directory + '/' + entry.name;
    if (entry.isDirectory() && name === 'src/node') found.push(...await sources(name));
    else { assert(entry.isFile(), 'only declared regular sources'); found.push(name); }
  }
  return found;
}
export async function checkLayers() {
  for (const directory of ['src','bin']) {
    assert.deepEqual((await sources(directory)).sort(),Object.keys(imports).filter(x=>x.startsWith(directory+'/')).sort());
  }
  for(const file of Object.keys(imports)) assert.deepEqual(checkSource(file,await readFile(path.join(root,file),'utf8'),{requireTokenShapes:file===rootFile}),[],file);
}
if(process.argv[1]===fileURLToPath(import.meta.url)){await checkLayers();console.log('MCP layers verified');}
