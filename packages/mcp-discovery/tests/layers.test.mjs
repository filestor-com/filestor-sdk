import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { checkSource } from '../scripts/check-layers.mjs';

// Negative fixtures for the execution-core checker rules
// (docs/design/mcp-execution.md section 12 and Appendix A.9).
const rootFile = 'bin/filestor-mcp.mjs';
const pure = ['src/config.ts', 'src/policy.ts', 'src/tools.ts', 'src/execute.ts', 'src/check.ts', 'src/paths.ts'];
const labelFile = 'src/label.ts';
const infraFile = 'src/node/files.ts';
const declared = [...pure, labelFile, 'src/server.ts', 'src/transport.ts', infraFile, rootFile];
const actualRoot = await readFile(new URL('../' + rootFile, import.meta.url), 'utf8');

test('the real root needs both token shapes and passes', () => {
  assert.deepEqual(checkSource(rootFile, actualRoot, { requireTokenShapes: true }), []);
  const withoutProvider = actualRoot.replace("getToken: async () => process.env.FILESTOR_API_TOKEN ?? ''", "getToken: async () => ''");
  assert(checkSource(rootFile, withoutProvider, { requireTokenShapes: true }).some((error) => /FILESTOR_API_TOKEN shapes missing/u.test(error)));
});

test('root environment reads: closed static names only, never enumerated or computed', () => {
  const head = "import process from 'node:process'; const { operationCatalog } = await import('@filestor/sdk/contract'); const { operatorConfiguration } = await import('../dist/config.js'); const { createFileTools, localPlatform } = await import('../dist/node/files.js'); ";
  assert.deepEqual(checkSource(rootFile, head + 'const configuration = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL, apiTokenLength: process.env.FILESTOR_API_TOKEN?.length }, operationCatalog, localPlatform);'), []);
  for (const code of [
    'const configuration = operatorConfiguration({ all: Object.keys(process.env) }, operationCatalog, localPlatform);',
    "const configuration = operatorConfiguration({ value: process.env['FILESTOR_BASE_URL'] }, operationCatalog, localPlatform);",
    'const name = "FILESTOR_BASE_URL"; const configuration = operatorConfiguration({ value: process.env[name] }, operationCatalog, localPlatform);',
    'const { env } = process;',
    'const configuration = operatorConfiguration({ home: process.env.HOME }, operationCatalog, localPlatform);',
    'const configuration = operatorConfiguration({ capture: process.env.FILESTOR_CAPTURE_DIR }, operationCatalog, localPlatform);',
    'const configuration = operatorConfiguration({ token: process.env.FILESTOR_API_TOKEN }, operationCatalog, localPlatform);',
    'const configuration = operatorConfiguration({ a: process.env.FILESTOR_API_TOKEN?.length, b: process.env.FILESTOR_API_TOKEN?.length }, operationCatalog, localPlatform);',
    'const token = process.env.FILESTOR_API_TOKEN;',
    'const configuration = operatorConfiguration({ baseUrl: process.env?.FILESTOR_BASE_URL }, operationCatalog, localPlatform);',
    'const env = process.env; const configuration = operatorConfiguration({ baseUrl: env.FILESTOR_BASE_URL }, operationCatalog, localPlatform);',
    'const configuration = operatorConfiguration(process.env, operationCatalog, localPlatform);',
    'const other = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL }, operationCatalog, localPlatform);',
    // The second argument is exactly the bundled catalog binding (the allowlist vocabulary).
    'const configuration = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL });',
    'const configuration = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL }, {});',
    'const configuration = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL }, process.env);',
    'const configuration = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL }, schemaComponents);',
    'const configuration = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL }, operationCatalog, operationCatalog, localPlatform);',
  ]) assert(checkSource(rootFile, head + code).length, code);
});

test('root client wiring: none or apiToken, no cookie jar, session, fetch key or internal entry', () => {
  const head = "import process from 'node:process'; const { operationCatalog } = await import('@filestor/sdk/contract'); const { createClient } = await import('@filestor/sdk'); const { operatorConfiguration } = await import('../dist/config.js'); const { createFileTools, localPlatform } = await import('../dist/node/files.js'); "
    + 'const configuration = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL }, operationCatalog, localPlatform); ';
  const none = 'const client = createClient({ baseUrl: configuration.baseUrl, allowLocalhostHttp: configuration.allowLocalhostHttp, auth: { mode: \'none\' } });';
  const token = "const client = createClient({ baseUrl: configuration.baseUrl, auth: { mode: 'apiToken', token: { getToken: async () => process.env.FILESTOR_API_TOKEN ?? '' } } });";
  assert.deepEqual(checkSource(rootFile, head + none), []);
  assert.deepEqual(checkSource(rootFile, head + token), []);
  for (const code of [
    "const client = createClient({ baseUrl: configuration.baseUrl, fetch: (u) => u, auth: { mode: 'none' } });",
    "const client = createClient({ baseUrl: configuration.baseUrl, auth: { mode: 'session', cookies: jar } });",
    "const client = createClient({ baseUrl: configuration.baseUrl, frontendOrigin: configuration.frontendOrigin, auth: { mode: 'apiToken', token: { getToken: async () => '' } } });",
    "const client = createClient({ ...configuration, auth: { mode: 'none' } });",
    "const client = createClient({ baseUrl: process.env.FILESTOR_BASE_URL, auth: { mode: 'none' } });",
    "const client = createClient({ baseUrl: 'https://x.example', auth: { mode: 'none' } });",
    "const client = createClient({ baseUrl: configuration.frontendOrigin, auth: { mode: 'none' } });",
    "const client = createClient({ baseUrl: configuration.baseUrl, timeoutMs: 5, auth: { mode: 'none' } });",
    "const client = createClient({ baseUrl: configuration.baseUrl, auth: { mode: 'none', extra: 1 } });",
    "const client = createClient({ baseUrl: configuration.baseUrl, auth: { mode: 'apiToken', token: provider, extra: 1 } });",
    'const make = createClient;',
    'const jar = createMemoryCookieJar();',
    "const configuration2 = configuration.policy;",
    'configuration.mode = null;',
    'send(configuration);',
  ]) assert(checkSource(rootFile, head + code).length, code);
  for (const code of [
    "const { createClient, createMemoryCookieJar } = await import('@filestor/sdk');",
    "const { createClient: make } = await import('@filestor/sdk');",
    "const sdk = await import('@filestor/sdk');",
    "const { createClient } = await import('@filestor/sdk/dist/client/transport.js');",
    "const { runCall } = await import('@filestor/sdk/dist/cli/run.js');",
    "const { runCall } = await import('../../../dist/cli/run.js');",
    "const { uploadFile } = await import('@filestor/sdk/node');",
    "const { projectResult } = await import('@filestor/sdk/helpers');",
    "import { createClient } from '@filestor/sdk';",
  ]) assert(checkSource(rootFile, "import process from 'node:process'; " + code).length, code);
});

test('root diagnostic: a literal or the configuration diagnostic, never a value', () => {
  const head = "import process from 'node:process'; const { operationCatalog } = await import('@filestor/sdk/contract'); const { operatorConfiguration } = await import('../dist/config.js'); const { createFileTools, localPlatform } = await import('../dist/node/files.js'); "
    + "let diagnostic = 'FAILED\\n'; const configuration = operatorConfiguration({ baseUrl: process.env.FILESTOR_BASE_URL }, operationCatalog, localPlatform); ";
  assert.deepEqual(checkSource(rootFile, head + 'diagnostic = configuration.diagnostic; process.stderr.write(diagnostic, () => {});'), []);
  for (const code of [
    'diagnostic = configuration.baseUrl;',
    "diagnostic = 'x' + configuration.diagnostic;",
    'diagnostic = process.env.FILESTOR_BASE_URL;',
    'process.stderr.write(configuration.baseUrl, () => {});',
    'process.stderr.write(configuration.diagnostic, () => {});',
    'const other = diagnostic;',
    'let diagnostic2 = configuration.baseUrl; process.stderr.write(diagnostic2, () => {});',
  ]) assert(checkSource(rootFile, head + code).length, code);
  assert(checkSource(rootFile, "let diagnostic = process.argv; ").length);
});

test('pure modules: no node:, internal, CLI or runtime client imports; helpers by exact name only', () => {
  for (const file of pure) {
    assert.deepEqual(checkSource(file, "import type { Client } from '@filestor/sdk'; import type { OperationId } from '@filestor/sdk/contract'; export type X = Client<'none'> | OperationId;"), [], file);
    for (const code of [
      "import fs from 'node:fs';", "import { readFile } from 'node:fs/promises';", "import http from 'node:http';", "import os from 'node:os';",
      "import { createClient } from '@filestor/sdk';", "import { operationCatalog } from '@filestor/sdk/contract';",
      "import { uploadFile } from '@filestor/sdk/node';", "import type { X } from '@filestor/sdk/node';",
      "import { prepare } from '@filestor/sdk/dist/client/serialize.js';", "import { runCall } from '../../../src/cli/run.js';",
      "import { discover } from '../../../dist/cli/discovery.js';", "import * as helpers from '@filestor/sdk/helpers';",
      "import { directoryPages } from '@filestor/sdk/helpers';", "import { projectResult as project } from '@filestor/sdk/helpers';",
      "import { summarizeBulkDelete as summarize } from '@filestor/sdk/helpers';",
      "import '@filestor/sdk/helpers';", "import { Server } from '@modelcontextprotocol/sdk/server/index.js';",
      'export const e = process.env.FILESTOR_BASE_URL;', "fetch('https://x.example');", 'setTimeout(() => {}, 1);', 'console.log(1);',
      'export const n = Date.now();', 'export class A {}', "export const f = () => import('node:fs');", 'export const g = globalThis;',
      'export const c = createMemoryCookieJar;', "export const j = JSON.parse('{}');",
    ]) assert(checkSource(file, code).length, file + ': ' + code);
  }
  assert.deepEqual(checkSource('src/execute.ts', "import { outcomeView, projectResult } from '@filestor/sdk/helpers'; export const v = (o: object, r: object) => [projectResult(o, r), outcomeView(o, 200, r)];"), []);
  for (const code of ["import { projectResult } from '@filestor/sdk/helpers'; export const p = projectResult;",
    "import { projectResult } from '@filestor/sdk/helpers'; export const p = [projectResult];"]) assert(checkSource('src/execute.ts', code).length, code);
  for (const file of ['src/config.ts', 'src/policy.ts', 'src/tools.ts', 'src/check.ts']) {
    assert(checkSource(file, "import { projectResult } from '@filestor/sdk/helpers'; export const v = projectResult({}, {});").length, file);
    assert(checkSource(file, "import { summarizeBulkDelete } from '@filestor/sdk/helpers'; export const v = summarizeBulkDelete([], { results: [] });").length, file);
  }
  // The bulk-delete summary (decision D15) is admitted in execute only, as a direct call.
  assert.deepEqual(checkSource('src/execute.ts', "import { summarizeBulkDelete } from '@filestor/sdk/helpers'; import type { BulkDeleteResponse } from '@filestor/sdk/helpers'; "
    + "export const v = (data: BulkDeleteResponse) => summarizeBulkDelete([], data);"), []);
  for (const code of ["import { summarizeBulkDelete } from '@filestor/sdk/helpers'; export const s = summarizeBulkDelete;",
    "import { summarizeBulkDelete } from '@filestor/sdk/helpers'; export const s = [1].map(summarizeBulkDelete);",
    "import { bulkDelete } from '@filestor/sdk/helpers'; export const s = bulkDelete;"]) assert(checkSource('src/execute.ts', code).length, code);
  // Configuration may import the policy vocabulary; it still has no node: or client access.
  assert.deepEqual(checkSource('src/config.ts', "import { mcpTiers } from './policy.js'; export const t = mcpTiers.includes('read-safe');"), []);
  assert(checkSource('src/config.ts', "import { createExecutor } from './execute.js';").length);
});

// The file tools' infrastructure (mcp-execution.md A.9 and the Appendix B
// "#59 round 4" resolution): exact named imports, the bounded
// `realpath.native` wrapper and the frozen primitive table.
const actualFiles = await readFile(new URL('../' + infraFile, import.meta.url), 'utf8');
const wrapper = 'realpath.native(target, (error, resolved) => resolve(error === null ? resolved : undefined));';
const table = 'export const filePrimitives: FilePrimitives = Object.freeze({ realPath, lstat, uploadFile, downloadToFile });';
const platform = "export const localPlatform: PathPlatform = Object.freeze({ windows: sep === '\\\\', delimiter });";

test('node/files: the real module passes; imports, the realpath wrapper, the primitive table and ambient authority are exact', () => {
  assert.deepEqual(checkSource(infraFile, actualFiles), []);
  for (const fragment of [wrapper, table, platform]) assert(actualFiles.includes(fragment), fragment);
  const mutated = (from, to) => {
    assert(actualFiles.includes(from), from);
    return checkSource(infraFile, actualFiles.replace(from, to));
  };
  const cases = [
    // Imports: exact names per specifier, no aliases, no other module.
    ["import { realpath } from 'node:fs';", "import { realpath, readFileSync } from 'node:fs';"],
    ["import { realpath } from 'node:fs';", "import { realpath as rp } from 'node:fs';"],
    ["import { realpath } from 'node:fs';", "import * as fs from 'node:fs';"],
    ["import { lstat } from 'node:fs/promises';", "import { lstat, realpath as promised } from 'node:fs/promises';"],
    ["import { lstat } from 'node:fs/promises';", "import { lstat, readFile } from 'node:fs/promises';"],
    ["import { delimiter, sep } from 'node:path';", "import { delimiter, sep, resolve } from 'node:path';"],
    ["import { downloadToFile, uploadFile } from '@filestor/sdk/node';", "import { downloadToFile, reserveDestination, uploadFile } from '@filestor/sdk/node';"],
    ["import { downloadToFile, uploadFile } from '@filestor/sdk/node';", "import { downloadToFile, uploadFile as send } from '@filestor/sdk/node';"],
    ["import { realpath } from 'node:fs';", "import { realpath } from 'node:fs'; import os from 'node:os';"],
    ["import { realpath } from 'node:fs';", "import { realpath } from 'node:fs'; import http from 'node:http';"],
    ["import { realpath } from 'node:fs';", "import { realpath } from 'node:fs'; import { spawn } from 'node:child_process';"],
    ["import { realpath } from 'node:fs';", "import { realpath } from 'node:fs'; import { createClient } from '@filestor/sdk';"],
    ["import { realpath } from 'node:fs';", "import { realpath } from 'node:fs'; import { createExecutor } from '../execute.js';"],
    // The bounded wrapper: one native call on the wrapper's own parameter, inside the one Promise.
    [wrapper, "realpath.native('/etc', (error, resolved) => resolve(error === null ? resolved : undefined));"],
    [wrapper, 'realpath(target, (error, resolved) => resolve(error === null ? resolved : undefined));'],
    [wrapper, wrapper + ' ' + wrapper],
    [wrapper, 'const native = realpath.native; native(target, (error, resolved) => resolve(error === null ? resolved : undefined));'],
    [wrapper, 'realpath.native(target, resolve);'],
    ['  } catch {\n    resolve(undefined);\n  }\n});', '  } catch {\n    resolve(undefined);\n  }\n}).then((x) => x);'],
    ['const realPath = (target: string)', 'let realPath = (target: string)'],
    ['export const filePrimitives', 'export const other = realpath; export const filePrimitives'],
    // The primitive table: only the four primitives, shorthand, frozen, referenced nowhere else.
    [table, 'export const filePrimitives: FilePrimitives = { realPath, lstat, uploadFile, downloadToFile };'],
    [table, 'export const filePrimitives: FilePrimitives = Object.freeze({ realPath, lstat: lstat, uploadFile, downloadToFile });'],
    [table, 'export const filePrimitives: FilePrimitives = Object.freeze({ realPath, lstat, uploadFile, downloadToFile, extra: realPath });'],
    [table, table + ' export const direct = () => uploadFile;'],
    [table, table + " export const peek = () => lstat('/');"],
    [table, table + " export const peek = () => realPath('/');"],
    // Platform values only in the frozen platform record; no process, timers, network or classes.
    [platform, platform + ' export const separator = sep;'],
    [platform, "export const localPlatform: PathPlatform = Object.freeze({ windows: process.platform === 'win32', delimiter });"],
    [platform, platform + ' setTimeout(() => {}, 1);'],
    [platform, platform + " fetch('https://x.example');"],
    [platform, platform + ' export class Port {}'],
    [platform, platform + ' export const now = Date.now();'],
    [platform, platform + ' console.log(1);'],
  ];
  for (const [from, to] of cases) assert(mutated(from, to).length, to);
  // The checker refuses an undeclared source under src/node.
  assert.deepEqual(checkSource('src/node/other.ts', 'export const x = 1;'), ['undeclared source']);
});

test('root file-tool wiring: the fixed import, the platform rules, the awaited port and the startup diagnostic', () => {
  assert(actualRoot.includes("const { createFileTools, localPlatform } = await import('../dist/node/files.js');"));
  const mutated = (from, to) => {
    assert(actualRoot.includes(from), from);
    return checkSource(rootFile, actualRoot.replace(from, to), { requireTokenShapes: true });
  };
  const cases = [
    ["const { createFileTools, localPlatform } = await import('../dist/node/files.js');", "const { createFileTools: make, localPlatform } = await import('../dist/node/files.js');"],
    ["const { createFileTools, localPlatform } = await import('../dist/node/files.js');", "const files2 = await import('../dist/node/files.js'); const { createFileTools, localPlatform } = files2;"],
    ["const { createFileTools, localPlatform } = await import('../dist/node/files.js');", "const { createFileTools, localPlatform, filePrimitives } = await import('../dist/node/files.js');"],
    ['}, operationCatalog, localPlatform);', '}, operationCatalog);'],
    ['}, operationCatalog, localPlatform);', "}, operationCatalog, { windows: false, delimiter: ':' });"],
    ['await createFileTools(client, configuration.roots)', 'await createFileTools(client, process.env.FILESTOR_MCP_ROOTS)'],
    ['await createFileTools(client, configuration.roots)', "await createFileTools(client, ['/'])"],
    ['await createFileTools(client, configuration.roots)', 'createFileTools(client, configuration.roots)'],
    ['await createFileTools(client, configuration.roots)', 'await createFileTools(undefined, configuration.roots)'],
    ["diagnostic = 'MCP_CONFIG_INVALID FILESTOR_MCP_ROOTS\\n';", 'diagnostic = configuration.roots;'],
    ["diagnostic = 'MCP_CONFIG_INVALID FILESTOR_MCP_ROOTS\\n';", "diagnostic = 'MCP_CONFIG_INVALID ' + configuration.roots;"],
    ['configuration, client, files, label);', 'configuration, client, label);'],
    ['configuration, client, files, label);', 'configuration, client, localPlatform, label);'],
    ['configuration, client, files, label);', 'configuration, client, files);'],
    ['configuration, client, files, label);', 'configuration, client, files, label, label);'],
    ['configuration.roots.length === 0', 'configuration.roots.at(0) === undefined'],
  ];
  for (const [from, to] of cases) assert(mutated(from, to).length, to);
});

test('reflection and ambient authority are refused in every declared execution module', () => {
  for (const file of declared) {
    for (const body of ["obj['constructor'];", 'Object.getPrototypeOf(obj);', 'Reflect.get(obj, "x");', 'new Proxy(obj, {});', 'obj.__proto__;',
      'Function("x");', 'globalThis;', 'import.meta.url;']) {
      assert(checkSource(file, 'const obj = {}; ' + body).length, file + ': ' + body);
    }
  }
});

test('root label wiring: one cell, its getter only as the token client clientLabel, and the server argument (board-agent-workflow.md section 2)', () => {
  assert(actualRoot.includes("const { createClientLabel } = await import('../dist/label.js');"));
  assert(actualRoot.includes('const label = createClientLabel();'));
  assert(actualRoot.includes('clientLabel: label.current,'));
  const mutated = (from, to) => {
    assert(actualRoot.includes(from), from);
    return checkSource(rootFile, actualRoot.replace(from, to), { requireTokenShapes: true });
  };
  const cases = [
    ["const { createClientLabel } = await import('../dist/label.js');", "const { createClientLabel: make } = await import('../dist/label.js');"],
    ["const { createClientLabel } = await import('../dist/label.js');", "const { createClientLabel, mcpClientLabel } = await import('../dist/label.js');"],
    ["const { createClientLabel } = await import('../dist/label.js');", "const labels = await import('../dist/label.js'); const { createClientLabel } = labels;"],
    ['const label = createClientLabel();', "const label = createClientLabel('codex');"],
    ['const label = createClientLabel();', 'let label = createClientLabel();'],
    ['const label = createClientLabel();', 'const label = createClientLabel(); const other = createClientLabel();'],
    ['const label = createClientLabel();', 'const label = createClientLabel(); label.settle({ name: process.env.FILESTOR_CLIENT_LABEL });'],
    ['const label = createClientLabel();', 'const label = createClientLabel(); label.settle(process.argv);'],
    ['const label = createClientLabel();', 'const label = createClientLabel(); const alias = label;'],
    ['clientLabel: label.current,', "clientLabel: 'codex',"],
    ['clientLabel: label.current,', 'clientLabel: () => process.env.FILESTOR_CLIENT_LABEL,'],
    ['clientLabel: label.current,', 'clientLabel: label.settle,'],
    ['clientLabel: label.current,', 'clientLabel: configuration.clientLabel,'],
    ['clientLabel: label.current,', 'clientLabel: label?.current,'],
    // The none-mode clients never take the label.
    ["allowLocalhostHttp: configuration.allowLocalhostHttp, auth: { mode: 'none' } })", "allowLocalhostHttp: configuration.allowLocalhostHttp, clientLabel: label.current, auth: { mode: 'none' } })"],
  ];
  for (const [from, to] of cases) assert(mutated(from, to).length, to);
  // FILESTOR_CLIENT_LABEL is a CLI variable: the MCP root never reads it.
  assert(!actualRoot.includes('FILESTOR_CLIENT_LABEL'));
  assert(mutated('    roots: process.env.FILESTOR_MCP_ROOTS,', '    roots: process.env.FILESTOR_MCP_ROOTS, label: process.env.FILESTOR_CLIENT_LABEL,').length);
});

test('the label cell module is pure and imports nothing: no environment, process, network, package entry or protocol', async () => {
  assert.deepEqual(checkSource(labelFile, await readFile(new URL('../' + labelFile, import.meta.url), 'utf8')), []);
  for (const code of ["import type { Client } from '@filestor/sdk';", "import { createClient } from '@filestor/sdk';", "import { tools } from './tools.js';",
    "import { Server } from '@modelcontextprotocol/sdk/server/index.js';", "import fs from 'node:fs';", 'export const e = process.env.FILESTOR_CLIENT_LABEL;',
    "fetch('https://x.example');", 'setTimeout(() => {}, 1);', 'console.log(1);', 'export class A {}', 'export const g = globalThis;',
    "export const j = JSON.parse('{}');", 'export const s = new Set();', 'export const k = Object.keys({});', 'export const f = function () { return this; };',
  ]) assert(checkSource(labelFile, code).length, code);
});
