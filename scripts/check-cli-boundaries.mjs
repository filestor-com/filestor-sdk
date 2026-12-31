import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { checkReflective, isolatedChecker, permittedAmbientUse, staticName, valueBinding, valueReference } from './lib/boundaries.mjs';

// The shared AST helpers live in scripts/lib/boundaries.mjs. They stay
// re-exported here unchanged for the MCP companion layer checker.
export { checkReflective, isolatedChecker, permittedAmbientUse, reflectiveIdentifiers, reflectiveMembers, staticName,
  valueBinding, valueReference } from './lib/boundaries.mjs';

// CLI layering (docs/design/cli-execution.md section 8 and A.8). Each
// declared file has one role:
// - formatter: the discovery presentation module (unchanged rules, also used
//   by the MCP companion checker);
// - pure: argv grammar, configuration validation, admission, the
//   partial-failure rule, run orchestration and the file-command adapters,
//   with no process, environment, filesystem, network, timers or console;
//   the only runtime values they take from the package are their exact
//   `@filestor/sdk/helpers` functions (transfer-helpers section 10), which
//   include the shared public projection (mcp-execution.md decision D7);
// - infra: bounded Node adapters, each with an exact node: import list;
// - root: the composition root, with exact process, environment, platform,
//   user-ID, signal, stdin, working-directory and client and Node-helper
//   wiring shapes.
const declarations = new Map([
  ['src/cli/discovery.ts', { role: 'formatter' }],
  ['src/cli/args.ts', { role: 'pure', module: 'args' }],
  ['src/cli/config.ts', { role: 'pure', module: 'config' }],
  ['src/cli/admission.ts', { role: 'pure', module: 'admission' }],
  ['src/cli/project.ts', { role: 'pure', module: 'project' }],
  // The query scalar mapping of `call` (section 2.3.1, FIX-42).
  ['src/cli/query.ts', { role: 'pure', module: 'query' }],
  ['src/cli/run.ts', { role: 'pure', module: 'run' }],
  ['src/cli/transfer.ts', { role: 'pure', module: 'transfer' }],
  ['src/cli/board.ts', { role: 'pure', module: 'board' }],
  // The filestor-board skill renderer (board-skill.md section 2): pure text.
  ['src/cli/skill.ts', { role: 'pure', module: 'skill' }],
  // The skill installer (board-skill.md section 3): pure planning, and its
  // one filesystem adapter.
  ['src/cli/install.ts', { role: 'pure', module: 'install' }],
  // The command help table that help and usage errors cite (FIX-41).
  ['src/cli/usage.ts', { role: 'pure', module: 'usage' }],
  ['src/cli/node/input.ts', { role: 'infra', module: 'input' }],
  ['src/cli/node/capture.ts', { role: 'infra', module: 'capture' }],
  ['src/cli/node/skill-files.ts', { role: 'infra', module: 'skillFiles' }],
  ['bin/filestor.mjs', { role: 'root' }],
]);
const roles = new Set(['formatter', 'pure', 'infra', 'root']);

const forbidden = new Set(['globalThis', 'global', 'window', 'self', 'fetch', 'WebSocket', 'XMLHttpRequest',
  'eval', 'Function', 'require', 'module', 'exports', 'Deno', 'Bun', 'console']);
const pureSiblings = ['./args.js', './config.js', './admission.js', './project.js', './query.js', './run.js', './transfer.js', './board.js', './skill.js',
  './install.js', './usage.js'];
// Exact named runtime imports from the public helper entry per pure module:
// the bulk-delete summary for the partial-failure rule, the shared public
// projection and outcome view for `call` (mcp-execution.md decision D7), and
// the directory iterator and projection for `list`, and the Board work context
// for `board context` (board-agent-workflow.md section 3). Every other pure module
// imports helper types only.
const pureHelperImports = new Map([['project', ['summarizeBulkDelete']], ['run', ['agentContextFor', 'outcomeView', 'projectResult']],
  ['transfer', ['directoryPages', 'projectResult']], ['board', ['boardWorkContext']]]);
// The root's static imports, each with its exact binding: the process
// default and `resolve` from node:path (the working-directory resolver).
const rootStaticImports = new Map([['node:process', 'process'], ['node:path', 'resolve']]);
const rootDynamicImports = new Set(['@filestor/sdk', '@filestor/sdk/contract', '@filestor/sdk/node', '../dist/cli/discovery.js',
  '../dist/cli/args.js', '../dist/cli/usage.js', '../dist/cli/run.js', '../dist/cli/transfer.js', '../dist/cli/board.js', '../dist/cli/install.js', '../dist/cli/node/input.js', '../dist/cli/node/capture.js', '../dist/cli/node/skill-files.js']);
// The Node file helpers the root wires as the transfer port, by name only.
const nodeHelpers = new Set(['downloadToFile', 'reserveDestination', 'uploadBoardImageFile', 'uploadFile']);
// Exact named runtime imports per infrastructure module (A.8).
const infraImports = new Map([
  ['input', new Map([['node:fs/promises', ['open']], ['node:fs', ['constants']]])],
  ['capture', new Map([['node:fs/promises', ['lstat', 'realpath', 'open', 'unlink']], ['node:fs', ['constants']],
    ['node:crypto', ['randomBytes']], ['node:path', ['join', 'isAbsolute']]])],
  // The skill installer's filesystem port: lstat-checked reads, an exclusive
  // temporary file renamed over the target, unlink and rmdir of managed
  // entries, and SHA-256 digests.
  ['skillFiles', new Map([['node:fs/promises', ['lstat', 'mkdir', 'open', 'readFile', 'rename', 'rmdir', 'unlink']], ['node:fs', ['constants']],
    ['node:crypto', ['createHash', 'randomBytes']], ['node:path', ['dirname', 'join']]])],
]);
// FILESTOR_CLIENT_LABEL is the Filestor-Client label (board-agent-workflow.md
// section 2), passed to the client in apiToken mode only.
const envNames = new Set(['FILESTOR_BASE_URL', 'FILESTOR_ALLOW_LOCALHOST_HTTP', 'FILESTOR_FRONTEND_ORIGIN', 'FILESTOR_API_TOKEN',
  'FILESTOR_CAPTURE_DIR', 'FILESTOR_CLIENT_LABEL', 'FILESTOR_CONTEXT_REVISION', 'HOME', 'USERPROFILE']);
const signals = new Set(['SIGINT', 'SIGTERM']);
const clientConfigKeys = new Set(['baseUrl', 'allowLocalhostHttp', 'frontendOrigin', 'clientLabel', 'auth']);

// Default-deny ambient values: each admitted builtin has one exact use shape.
// 'new' admits only construction, 'value' only a plain value, an array only
// direct calls of those static members (never the member as a value), and
// 'new-instanceof' construction or the right operand of instanceof.
const pureGlobals = new Map([['Object', ['hasOwn', 'keys', 'values', 'entries', 'fromEntries', 'create']],
  ['Array', ['isArray']], ['JSON', ['stringify']], ['Map', 'new'], ['Set', 'new'], ['WeakSet', 'new'],
  ['TextEncoder', 'new'], ['Error', 'new'], ['undefined', 'value'], ['NaN', 'value'], ['Infinity', 'value']]);
const moduleGlobals = new Map([
  // config normalizes the operator frontend origin by URL construction only.
  ['config', new Map([['URL', 'new']])],
  ['run', new Map([['JSON', ['stringify', 'parse']]])],
  // The query scalar mapping writes a safe integer's decimal text (section 2.3.1).
  ['query', new Map([['Number', ['isSafeInteger']], ['String', 'call']])],
  // The installer reads back the manifest it wrote.
  ['install', new Map([['JSON', ['stringify', 'parse']]])],
  ['input', new Map([['Promise', 'new'], ['Uint8Array', 'new-instanceof'], ['TextDecoder', 'new']])],
  ['root', new Map([['AbortController', 'new']])],
]);
function ambientUse(node, use) {
  if (use !== 'new-instanceof') return permittedAmbientUse(node, use);
  const parent = node.parent;
  return permittedAmbientUse(node, 'new') || (ts.isBinaryExpression(parent) && parent.right === node
    && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword);
}

const isPropertyValue = node => ts.isPropertyAssignment(node.parent) && node.parent.initializer === node;
const specifier = node => node && ts.isStringLiteral(node) ? node.text : undefined;
const isImportCall = (node, name) => ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
  && node.arguments.length === 1 && specifier(node.arguments[0]) === name;

// `process.env.<NAME>` for the closed section 3.1 list, by static member only.
// Ordinary names are read once as an object-literal property value. The
// token is admitted in exactly two shapes: its value-free length read
// (`process.env.FILESTOR_API_TOKEN?.length` as a property value) and the
// deferred provider (`getToken: async () => process.env.FILESTOR_API_TOKEN ?? ''`).
function environmentUse(env, counts) {
  const read = env.parent;
  if (!ts.isPropertyAccessExpression(read) || read.expression !== env || read.questionDotToken || !envNames.has(read.name.text)) return false;
  if (read.name.text !== 'FILESTOR_API_TOKEN') return isPropertyValue(read);
  const parent = read.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === read && parent.questionDotToken && parent.name.text === 'length'
    && isPropertyValue(parent)) {
    counts.tokenLength += 1;
    return true;
  }
  if (ts.isBinaryExpression(parent) && parent.left === read && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    && ts.isStringLiteral(parent.right) && parent.right.text === '') {
    const arrow = parent.parent;
    if (ts.isArrowFunction(arrow) && arrow.body === parent && arrow.parameters.length === 0
      && arrow.modifiers?.length === 1 && arrow.modifiers[0].kind === ts.SyntaxKind.AsyncKeyword
      && ts.isPropertyAssignment(arrow.parent) && arrow.parent.initializer === arrow && staticName(arrow.parent.name) === 'getToken') {
      counts.tokenProvider += 1;
      return true;
    }
  }
  return false;
}

function permittedProcessUse(node, counts) {
  const property = node.parent;
  if (!ts.isPropertyAccessExpression(property) || property.expression !== node || property.questionDotToken) return false;
  const name = property.name.text;
  if (name === 'exitCode') {
    const assignment = property.parent;
    return ts.isBinaryExpression(assignment) && assignment.left === property && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  }
  if (name === 'env') return environmentUse(property, counts);
  // The platform only in a strict comparison with a string literal (A.8).
  if (name === 'platform') {
    const comparison = property.parent;
    return ts.isBinaryExpression(comparison) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]
      .includes(comparison.operatorToken.kind) && [comparison.left, comparison.right].includes(property)
      && ts.isStringLiteral(comparison.left === property ? comparison.right : comparison.left);
  }
  // The user ID only as a direct call passed as an argument (A.8): the POSIX
  // capture sink receives the value, never the process handle.
  if (name === 'getuid') {
    const call = property.parent;
    const consumer = call.parent;
    return ts.isCallExpression(call) && call.expression === property && call.arguments.length === 0
      && ts.isCallExpression(consumer) && consumer.arguments.includes(call);
  }
  // The working directory only as `resolve(process.cwd(), <local>)`: the
  // root alone turns a relative local path into an absolute one
  // (transfer-helpers D12).
  if (name === 'cwd') {
    const call = property.parent;
    const consumer = call.parent;
    return ts.isCallExpression(call) && call.expression === property && call.arguments.length === 0 && resolveCall(consumer)
      && consumer.arguments[0] === call;
  }
  // The stdin handle only as an argument to the bounded input reader.
  if (name === 'stdin') {
    const call = property.parent;
    return ts.isCallExpression(call) && call.arguments.includes(property) && ts.isIdentifier(call.expression)
      && call.expression.text === 'readInputStream';
  }
  // Persistent terminal-signal handlers, registered and removed by identifier
  // as terminal statements, so cleanup cannot be skipped by a repeat signal.
  if (name === 'on' || name === 'off') {
    const call = property.parent;
    return ts.isCallExpression(call) && call.expression === property && call.arguments.length === 2
      && ts.isStringLiteral(call.arguments[0]) && signals.has(call.arguments[0].text) && ts.isIdentifier(call.arguments[1])
      && ts.isExpressionStatement(call.parent);
  }
  if (!['argv', 'stdout', 'stderr'].includes(name)) return false;
  const method = property.parent;
  if (!ts.isPropertyAccessExpression(method) || method.expression !== property) return false;
  const call = method.parent;
  if (!ts.isCallExpression(call) || call.expression !== method) return false;
  if (name === 'argv') return method.name.text === 'slice';
  // on() returns its stream. No permitted stream-call result may escape,
  // including through chaining, assignment, argument passing or a return.
  if (!ts.isExpressionStatement(call.parent)) return false;
  if (method.name.text === 'write') return call.arguments.length >= 1 && call.arguments.length <= 2;
  return method.name.text === 'on' && call.arguments.length === 2 && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === 'error';
}

/** `resolve(process.cwd(), <identifier>)`: the only node:path call. */
function resolveCall(call) {
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== 'resolve' || call.arguments.length !== 2) return false;
  const [cwd, local] = call.arguments;
  return ts.isCallExpression(cwd) && cwd.arguments.length === 0 && ts.isPropertyAccessExpression(cwd.expression) && !cwd.expression.questionDotToken
    && ts.isIdentifier(cwd.expression.expression) && cwd.expression.expression.text === 'process' && cwd.expression.name.text === 'cwd'
    && ts.isIdentifier(local);
}

// The Node file helpers: one fixed destructuring of the public
// `@filestor/sdk/node` entry, and each helper only as a shorthand property
// of the `transfer` port, never called, aliased or passed elsewhere by the
// root.
function checkNodeHelperWiring(node, fail) {
  if (isImportCall(node, '@filestor/sdk/node')) {
    const awaited = node.parent, declaration = awaited.parent;
    const elements = ts.isVariableDeclaration(declaration) && ts.isObjectBindingPattern(declaration.name) ? declaration.name.elements : [];
    const names = elements.map(element => ts.isIdentifier(element.name) ? element.name.text : '');
    if (!ts.isAwaitExpression(awaited) || declaration.initializer !== awaited || elements.length === 0
      || elements.some(element => element.propertyName || element.dotDotDotToken || element.initializer || !ts.isIdentifier(element.name))
      || new Set(names).size !== names.length || !names.every(name => nodeHelpers.has(name))) {
      fail('Node helper entry import outside the fixed binding');
    }
  }
  if (ts.isIdentifier(node) && nodeHelpers.has(node.text) && valueReference(node)) {
    const property = node.parent;
    const port = ts.isShorthandPropertyAssignment(property) ? property.parent : undefined;
    if (!port || !ts.isObjectLiteralExpression(port) || !ts.isPropertyAssignment(port.parent) || port.parent.initializer !== port
      || staticName(port.parent.name) !== 'transfer') fail('Node helper used outside the transfer port');
  }
  // node:path's resolve consults the working directory for a relative
  // argument, so it is admitted only in the one explicit shape.
  if (ts.isIdentifier(node) && node.text === 'resolve' && valueReference(node) && !(ts.isCallExpression(node.parent)
    && node.parent.expression === node && resolveCall(node.parent))) fail('Path resolution outside resolve(process.cwd(), <local>)');
}

// The packaged skill source (board-skill.md section 3): the one admitted use
// of `import.meta` and of `URL` in the root, exactly
// `skillFiles: createSkillFiles(new URL('../skills/filestor-board/SKILL.src.md', import.meta.url))`,
// so the installer reads only the source the package ships beside this binary.
export const packagedSkillSource = '../skills/filestor-board/SKILL.src.md';
function packagedSkillSourceUrl(node) {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'URL' || node.arguments?.length !== 2) return false;
  const [file, base] = node.arguments;
  if (!ts.isStringLiteral(file) || file.text !== packagedSkillSource || !ts.isPropertyAccessExpression(base) || base.name.text !== 'url'
    || !ts.isMetaProperty(base.expression) || base.expression.keywordToken !== ts.SyntaxKind.ImportKeyword || base.expression.name.text !== 'meta') return false;
  const call = node.parent;
  return ts.isCallExpression(call) && call.arguments.length === 1 && call.arguments[0] === node && ts.isIdentifier(call.expression)
    && call.expression.text === 'createSkillFiles' && ts.isPropertyAssignment(call.parent) && call.parent.initializer === call
    && staticName(call.parent.name) === 'skillFiles';
}
/** The nodes the packaged-source shape admits in the root. */
function packagedSkillSourceNodes(source) {
  const nodes = new Set();
  const walk = (node) => {
    if (packagedSkillSourceUrl(node)) {
      const meta = node.arguments[1].expression;
      nodes.add(node.expression); nodes.add(meta); nodes.add(meta.name);
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return nodes;
}

// The `createClient` configuration: one object literal of plain property
// assignments from a closed key set (so never `fetch`, a spread or a
// shorthand), whose `auth` is a literal `none` or `apiToken` mode with no
// cookie jar; a token client has no frontend Origin.
function clientConfiguration(call) {
  if (call.arguments.length !== 1 || !ts.isObjectLiteralExpression(call.arguments[0])) return false;
  const members = call.arguments[0].properties;
  if (!members.every(member => ts.isPropertyAssignment(member) && !ts.isComputedPropertyName(member.name))) return false;
  const names = members.map(member => staticName(member.name));
  if (new Set(names).size !== names.length || !names.every(item => clientConfigKeys.has(item))) return false;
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

function checkClientWiring(node, fail) {
  if (ts.isIdentifier(node) && node.text === 'createMemoryCookieJar') fail('Cookie jar reference in the CLI');
  if (isImportCall(node, '@filestor/sdk')) {
    const awaited = node.parent, declaration = awaited.parent;
    const element = ts.isVariableDeclaration(declaration) && ts.isObjectBindingPattern(declaration.name)
      && declaration.name.elements.length === 1 ? declaration.name.elements[0] : undefined;
    if (!ts.isAwaitExpression(awaited) || declaration.initializer !== awaited || !element || element.propertyName || element.dotDotDotToken
      || element.initializer || !ts.isIdentifier(element.name) || element.name.text !== 'createClient') {
      fail('Client entry import outside the fixed createClient binding');
    }
  }
  if (ts.isIdentifier(node) && node.text === 'createClient' && valueReference(node)) {
    const call = node.parent;
    if (!ts.isCallExpression(call) || call.expression !== node) fail('createClient used outside a direct call');
    else if (!clientConfiguration(call)) fail('createClient configuration outside the none/apiToken shape');
  }
}

/**
 * Violations of one CLI source file. `role` is formatter, pure, infra or
 * root; `module` names a pure or infrastructure module for its exact extra
 * ambient and import allowances.
 */
export function checkCliSource(text, role, module, { requireTokenShapes = false } = {}) {
  assert(roles.has(role));
  const source = ts.createSourceFile(role === 'root' ? '/filestor.mjs' : '/module.ts', text,
    ts.ScriptTarget.Latest, true, role === 'root' ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const checker = isolatedChecker(source);
  const errors = source.parseDiagnostics.map(() => 'Invalid syntax');
  const fail = message => errors.push(message);
  const extra = moduleGlobals.get(role === 'root' ? 'root' : module) ?? new Map();
  const counts = { tokenLength: 0, tokenProvider: 0 };
  const helperValues = new Set();
  const admitted = role === 'root' ? packagedSkillSourceNodes(source) : new Set();
  function importAllowed(node, typeOnly) {
    const name = specifier(node.moduleSpecifier);
    const clause = node.importClause;
    if (role === 'formatter') return typeOnly && ['../contract.js', '@filestor/sdk/contract'].includes(name);
    if (role === 'root') {
      const binding = rootStaticImports.get(name);
      if (binding === 'process') return true;
      return binding !== undefined && !clause.name && clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.length === 1 && !clause.namedBindings.elements[0].propertyName
        && !clause.namedBindings.elements[0].isTypeOnly && clause.namedBindings.elements[0].name.text === binding;
    }
    if (role === 'pure') {
      if (pureSiblings.includes(name)) return true;
      if (typeOnly) return ['@filestor/sdk', '@filestor/sdk/contract', '@filestor/sdk/helpers'].includes(name);
      // Runtime values only from the public helper entry, by exact name.
      const allowed = name === '@filestor/sdk/helpers' ? pureHelperImports.get(module) ?? [] : [];
      if (allowed.length === 0 || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return false;
      const elements = clause.namedBindings.elements;
      if (!elements.every(item => item.isTypeOnly || (!item.propertyName && allowed.includes(item.name.text)))) return false;
      for (const item of elements) if (!item.isTypeOnly) helperValues.add(item.name.text);
      return true;
    }
    // infra: type-only imports of pure siblings, and the exact named node: list.
    if (typeOnly) return pureSiblings.map(item => '.' + item).includes(name);
    const allowed = infraImports.get(module)?.get(name);
    return allowed !== undefined && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
      && clause.namedBindings.elements.every(item => !item.propertyName && allowed.includes(item.name.text));
  }
  function visit(node) {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) fail('Classes are outside the declared CLI source grammar');
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) fail('Ambient declarations cannot grant runtime authority');
    if (node.kind === ts.SyntaxKind.ThisKeyword) fail('Implicit receiver outside declared pure/output boundary');
    if (admitted.has(node)) return;
    checkReflective(node, fail);
    // The skill file port is created only from the packaged source URL.
    if (role === 'root' && ts.isIdentifier(node) && node.text === 'createSkillFiles' && valueReference(node)
      && !(ts.isCallExpression(node.parent) && node.parent.expression === node && packagedSkillSourceUrl(node.parent.arguments[0]))) {
      fail('createSkillFiles outside the packaged source shape');
    }
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const typeOnly = Boolean(clause?.isTypeOnly || (!clause?.name && clause?.namedBindings &&
        ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every(item => item.isTypeOnly)));
      if (!clause || !importAllowed(node, typeOnly)) {
        fail(role === 'formatter' ? 'Formatter runtime or foreign import' : role === 'root' ? 'Root import outside composition boundary'
          : 'Import outside the declared ' + role + ' module boundary');
      }
      if (specifier(node.moduleSpecifier) === 'node:process' && (clause?.name?.text !== 'process' || clause.namedBindings)) fail('Process binding must remain explicit');
    }
    if (ts.isImportEqualsDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) fail('Re-export or import alias');
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      if (role !== 'root' || node.arguments.length !== 1 || !rootDynamicImports.has(specifier(node.arguments[0]))) fail('Dynamic import outside fixed composition');
    }
    if (role === 'root') {
      checkClientWiring(node, fail);
      checkNodeHelperWiring(node, fail);
    }
    // An imported helper is only called directly, never aliased or passed on.
    if (role === 'pure' && ts.isIdentifier(node) && helperValues.has(node.text) && valueReference(node)
      && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) fail('Helper value used outside a direct call');
    if (ts.isIdentifier(node)) {
      if (valueReference(node)) {
        const binding = valueBinding(node, source, checker);
        const use = extra.get(node.text) ?? pureGlobals.get(node.text);
        if (binding === 'type-only' || (binding === 'ambient' && node.text !== 'process'
          && (forbidden.has(node.text) || !ambientUse(node, use)))) fail('Unapproved ambient or type-only value: ' + node.text);
      }
      if (node.text === 'process' && (valueReference(node) || ts.isImportClause(node.parent))) {
        if (role !== 'root') fail(role === 'formatter' ? 'Process access in pure formatter' : 'Process access outside the composition root');
        else {
          const parent = node.parent;
          const binding = ts.isImportClause(parent) && parent.name === node;
          if (!binding && !permittedProcessUse(node, counts)) fail('Process use outside output/argv/exit boundary');
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (counts.tokenLength > 1 || counts.tokenProvider > 1) fail('FILESTOR_API_TOKEN read outside its two admitted shapes');
  // The declared root must validate the token length and defer the value to
  // the provider exactly once each; isolated fixtures may opt out.
  if (requireTokenShapes && counts.tokenLength !== 1) fail('FILESTOR_API_TOKEN length validation read missing');
  if (requireTokenShapes && counts.tokenProvider !== 1) fail('FILESTOR_API_TOKEN deferred provider read missing');
  return [...new Set(errors)];
}

export async function checkCliBoundaries(root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')) {
  async function files(directory, prefix) {
    const result = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink(), 'CLI source symlink is outside declared file set');
      const name = prefix + '/' + entry.name;
      if (entry.isDirectory()) result.push(...await files(path.join(directory, entry.name), name));
      else if (entry.isFile()) result.push(name);
      else assert.fail('Unexpected CLI source entry');
    }
    return result;
  }
  const actual = [...await files(path.join(root, 'src/cli'), 'src/cli'), ...await files(path.join(root, 'bin'), 'bin')].sort();
  assert.deepEqual(actual, [...declarations.keys()].sort(), 'Review ownership before adding CLI sources');
  for (const [file, { role, module }] of declarations) {
    const errors = checkCliSource(await readFile(path.join(root, file), 'utf8'), role, module, { requireTokenShapes: role === 'root' });
    assert.deepEqual(errors, [], file + ': ' + errors.join('; '));
  }
  console.log('Validated all ' + declarations.size + ' declared CLI source boundaries');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await checkCliBoundaries();
