import assert from 'node:assert/strict';
import { link, lstat as lstatNative, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createClient, createMemoryCookieJar, FilestorHelperError, FilestorHttpError, FilestorTimeoutError } from '@filestor/sdk';
import { operationCatalog as catalog, operationInputSchemas as inputSchemas } from '@filestor/sdk/contract';
import { operatorConfiguration } from '../dist/config.js';
import { formatPath, maxRoots, parseLocalPath, rootList, validName, within } from '../dist/paths.js';
import { enableableRisks, fileToolAdmission, fileToolTable, fileTools, mcpTiers, toolTable } from '../dist/policy.js';
import { callCheck, checkReport } from '../dist/check.js';
import { fileToolDefinition, serverInstructions, toolList } from '../dist/tools.js';
import { createExecutor, limits } from '../dist/execute.js';
import { createFilestorServer } from '../dist/server.js';
import {
  containedDestination, containedSource, createFileTools, filePrimitives, fileToolsWith, localPlatform, resolveRoots, transferLimits,
} from '../dist/node/files.js';

// The file tools (docs/design/mcp-execution.md sections 6.1, 11, 13 and 14,
// Appendix A.6 and A.8): the path grammar on both platforms, the
// FILESTOR_MCP_ROOTS grammar, the file-tool gates and their agreement with
// the check tool, definitions, executor mapping, real-path containment in
// real temporary directories (paths with spaces and non-ASCII names), a
// simulated Windows platform and case-preserving or per-directory
// case-sensitive file systems through injected real paths, the real Node
// helpers, and the MCP-owned download deadline against a stalled loopback
// body. No live account or service is used.
const sentinel = 'synthetic-MCP-FILE-SENTINEL-do-not-reflect';
const posix = Object.freeze({ windows: false, delimiter: ':' });
const windows = Object.freeze({ windows: true, delimiter: ';' });
const base = 'https://api.filestor.example';
const empty = { baseUrl: undefined, allowLocalhostHttp: undefined, apiTokenLength: undefined, frontendOrigin: undefined, exposure: undefined,
  risks: undefined, operations: undefined, retry: undefined, roots: undefined };
const configure = (values, platform = posix) => operatorConfiguration({ ...empty, baseUrl: base, ...values }, catalog, platform);
const withPolicy = (configuration, policy) => ({ ...configuration, policy: { ...configuration.policy, ...policy } });
const signal = new AbortController().signal;
const noSentinel = (value) => assert(!JSON.stringify(value).includes(sentinel), JSON.stringify(value).slice(0, 300));

/** A synthetic copy of the catalog with the two transfer operations'
 * released `apiToken` entries marked `api-token-release-gated` again, as
 * before the token release (typed-client section 15.2). */
function gatedCatalog() {
  const copy = structuredClone(catalog);
  for (const id of ['files.upload', 'files.content']) copy[id]['x-filestor-execution'].modes.apiToken = { reason: 'api-token-release-gated', state: 'unsupported' };
  return copy;
}
const gated = gatedCatalog();

test('the path grammar: canonical absolute paths on POSIX and Windows, exact containment', () => {
  assert.deepEqual(parseLocalPath('/srv/my files/ü.txt', posix), { root: '/', segments: ['srv', 'my files', 'ü.txt'] });
  assert.deepEqual(parseLocalPath('/', posix), { root: '/', segments: [] });
  for (const value of ['', 'srv/a', './a', '/srv/../etc', '/srv/./a', '/srv//a', '/srv/a/', '/srv/a\0b', 'C:\\a', undefined, 5]) {
    assert.equal(parseLocalPath(value, posix), undefined, String(value));
  }
  assert.deepEqual(parseLocalPath('C:\\Users\\a b\\ü.txt', windows), { root: 'C:\\', segments: ['Users', 'a b', 'ü.txt'] });
  assert.deepEqual(parseLocalPath('\\\\server\\share\\dir\\f.txt', windows), { root: '\\\\server\\share\\', segments: ['dir', 'f.txt'] });
  assert.deepEqual(parseLocalPath('\\\\server\\share', windows), { root: '\\\\server\\share\\', segments: [] });
  for (const value of ['C:/Users/a', 'C:\\Users/a', '\\Users\\a', 'C:a', 'Users\\a', '\\\\?\\C:\\a', '\\\\.\\pipe\\x', 'C:\\a\\..\\b', 'C:\\a\\\\b',
    'C:\\a\\', 'C:\\a\\f.txt:stream', 'C:\\a\\CON', 'C:\\a\\nul.txt', 'C:\\a\\con .txt', 'C:\\a\\COM1', 'C:\\a\\LPT9.log', 'C:\\a\\f.', 'C:\\a\\f ',
    'C:\\a\\f?', 'C:\\a\\f*', 'C:\\a\\f<', 'C:\\a\\f|', 'C:\\a\\f"', 'C:\\a\\f\u0001', '\\\\server\\CON\\a', '/srv/a']) {
    assert.equal(parseLocalPath(value, windows), undefined, value);
  }
  for (const name of ['CONSOLE', 'NULL.txt', 'COM10', 'a.b.c', 'file name.txt']) assert(validName(name, true), name);
  assert(validName('a:b', false) && validName('a\\b', false) && !validName('..', false));
  const root = parseLocalPath('/srv/Root', posix);
  assert(within(parseLocalPath('/srv/Root', posix), root) && within(parseLocalPath('/srv/Root/a/b', posix), root));
  // Exact segments: never a prefix of a name, never case-folded.
  for (const value of ['/srv/Root2/a', '/srv/root/a', '/srv/ROOT', '/srv', '/other/Root/a']) assert(!within(parseLocalPath(value, posix), root), value);
  assert(!within(parseLocalPath('c:\\Root\\a', windows), parseLocalPath('C:\\Root', windows)));
  assert(!within(parseLocalPath('C:\\root\\a', windows), parseLocalPath('C:\\Root', windows)));
  assert.equal(formatPath(parseLocalPath('C:\\a\\b', windows), windows), 'C:\\a\\b');
});

test('FILESTOR_MCP_ROOTS: a closed list of canonical absolute directories, refused value-free', () => {
  assert.deepEqual(rootList('/srv/a:/srv/b c', posix), ['/srv/a', '/srv/b c']);
  assert.deepEqual(rootList('C:\\Data;\\\\server\\share\\x', windows), ['C:\\Data', '\\\\server\\share\\x']);
  const list = Array.from({ length: maxRoots }, (_, index) => '/srv/r' + index).join(':');
  assert.equal(rootList(list, posix).length, 16);
  for (const [value, platform] of [[list + ':/srv/extra', posix], ['/srv/a:/srv/a', posix], ['/srv/a:', posix], [':/srv/a', posix], ['/', posix],
    ['srv/a', posix], ['/srv/a/', posix], ['/srv/../a', posix], ['C:\\', windows], ['\\\\server\\share', windows], ['C:/Data', windows],
    ['C:\\Data;', windows], ['C:\\Data\\NUL', windows], ['/srv/a', windows]]) {
    assert.equal(rootList(value, platform), undefined, value);
  }
  const valid = configure({ roots: '/srv/a:/srv/b' });
  assert.deepEqual([valid.diagnostic, valid.roots], [undefined, ['/srv/a', '/srv/b']]);
  assert(Object.isFrozen(valid.roots));
  assert.deepEqual(configure({ roots: 'C:\\Data;D:\\Other data' }, windows).roots, ['C:\\Data', 'D:\\Other data']);
  assert.deepEqual(configure({}).roots, []);
  for (const roots of ['', sentinel, '/' + sentinel + '/', '/' + sentinel + ':/' + sentinel, '/', 'x'.repeat(16 * 1024 + 1)]) {
    const result = configure({ roots });
    assert.equal(result.diagnostic, 'MCP_CONFIG_INVALID FILESTOR_MCP_ROOTS\n');
    noSentinel(result);
  }
  // Roots without a base URL name the base URL; roots are validated after every other variable.
  assert.equal(operatorConfiguration({ ...empty, roots: '/srv/a' }, catalog, posix).diagnostic, 'MCP_CONFIG_INVALID FILESTOR_BASE_URL\n');
  assert.equal(configure({ retry: '2', roots: sentinel }).diagnostic, 'MCP_CONFIG_INVALID FILESTOR_MCP_RETRY\n');
});

/** An independent oracle for the file-tool gates, written from sections 6.1 and 11.1. */
function fileOracle(source, configuration, operationId) {
  if (configuration.mode === null) return 'EXECUTION_NOT_CONFIGURED';
  if (configuration.roots.length === 0) return 'ROOTS_NOT_CONFIGURED';
  const modes = source[operationId]['x-filestor-execution'].modes;
  if (modes[configuration.mode].state !== 'supported') {
    return configuration.mode === 'none' && modes.apiToken.state === 'supported' ? 'API_TOKEN_REQUIRED' : 'API_TOKEN_RELEASE_GATED';
  }
  if (operationId === 'files.upload') {
    if (!configuration.policy.tiers.includes('opt-in')) return 'EXPOSURE_NOT_ENABLED';
    if (!['write', 'destructive'].every((risk) => configuration.policy.risks.includes(risk))) return 'RISK_NOT_ENABLED';
  }
  const list = configuration.policy.operations;
  if (list !== undefined && !list.includes(operationId) && !list.includes('files')) return 'NOT_IN_ALLOWLIST';
  return null;
}

test('file-tool gates: the frozen file-tool table, the check tool and tools/list agree with an independent oracle', () => {
  assert.deepEqual(fileTools, [['filestor_upload_local_file', 'files.upload', 'upload'], ['filestor_download_to_local_file', 'files.content', 'download']]);
  // The upload tool's own gate is the contract's: opt-in with write and destructive.
  assert.deepEqual([catalog['files.upload']['x-filestor-exposure'], catalog['files.upload']['x-filestor-risk']], ['opt-in', ['write', 'destructive']]);
  assert.equal(catalog['files.content']['x-filestor-exposure'], 'trusted-sdk');
  const tierSets = [[], ['read-safe'], ['opt-in'], mcpTiers];
  const riskSets = [[], ['write'], ['destructive'], ['write', 'destructive'], enableableRisks];
  const allowlists = [undefined, ['files'], ['files.content'], ['files.upload'], ['system']];
  let compared = 0;
  // Both transfers are released: supported with the API token in apiToken mode only.
  for (const id of ['files.upload', 'files.content']) {
    assert.deepEqual(catalog[id]['x-filestor-execution'].modes.apiToken, { credentials: 'api-token', state: 'supported' });
    assert.equal(catalog[id]['x-filestor-execution'].modes.none.state, 'unsupported');
  }
  for (const source of [catalog, gated]) {
    for (const token of [undefined, 40]) {
      for (const roots of [undefined, '/srv/files root']) {
        const baseConfiguration = configure({ apiTokenLength: token, roots });
        for (const tiers of tierSets) for (const risks of riskSets) for (const operations of allowlists) {
          const configuration = withPolicy(baseConfiguration, { tiers, risks, operations });
          const table = toolTable(source, inputSchemas, configuration);
          const fileTable = fileToolTable(source, configuration);
          const names = toolList(source, table, configuration, fileTable).map((tool) => tool.name);
          for (const [name, id, transfer] of fileTools) {
            const expected = fileOracle(source, configuration, id);
            assert.equal(fileToolAdmission(transfer, id, source[id], configuration)?.code ?? null, expected);
            assert.equal(fileTable.some((entry) => entry.name === name), expected === null);
            assert.equal(names.includes(name), expected === null);
            const report = checkReport(id, source[id], configuration, table, fileTable);
            assert.deepEqual(report.fileTool.tool, expected === null ? name : null);
            assert.equal(report.fileTool.refusal?.code ?? null, expected);
            // The operation itself is never an operation tool.
            assert.equal(report.tool, null);
            assert.equal(report.transferTool, name);
            compared += 1;
          }
          // File tools follow the check tool, before every operation tool.
          if (fileTable.length > 0) assert.deepEqual(names.slice(3, 3 + fileTable.length), fileTable.map((entry) => entry.name));
        }
      }
    }
  }
  assert.equal(compared, 2 * 2 * 2 * tierSets.length * riskSets.length * allowlists.length * 2);
  // Released: roots and a token list the download tool; roots without a token report API_TOKEN_REQUIRED.
  const roots = configure({ roots: '/srv/a', apiTokenLength: 40 });
  const content = checkReport('files.content', catalog['files.content'], roots, [], fileToolTable(catalog, roots));
  assert.deepEqual([content.fileTool, content.refusal], [{ tool: 'filestor_download_to_local_file', refusal: null }, { code: 'EXPOSURE_RESTRICTED' }]);
  const rootsOnly = configure({ roots: '/srv/a' });
  assert.deepEqual(checkReport('files.content', catalog['files.content'], rootsOnly, [], fileToolTable(catalog, rootsOnly)).fileTool,
    { tool: null, refusal: { code: 'API_TOKEN_REQUIRED', tokenConfigured: false } });
  // Before the token release (synthetic), roots alone reported the release gate, with the token flag.
  const legacy = checkReport('files.content', gated['files.content'], roots, [], []);
  assert.deepEqual(legacy.fileTool, { tool: null, refusal: { code: 'API_TOKEN_RELEASE_GATED', tokenConfigured: true } });
  assert.deepEqual(legacy.refusal, { code: 'EXPOSURE_RESTRICTED' });
  // A table that disagrees with the gates is INTERNAL, never a false report.
  assert.throws(() => checkReport('files.content', catalog['files.content'], roots, [], []), /INCONSISTENT_TABLE/u);
  assert.equal(callCheck({ operationId: 'files.content' }, catalog, roots, [], []).structuredContent.error.code, 'INTERNAL');
  assert.equal(callCheck({ operationId: 'files.content' }, catalog, roots, [], fileToolTable(catalog, roots)).structuredContent.fileTool.tool,
    'filestor_download_to_local_file');
});

test('file-tool definitions: closed schemas, A.3 annotations and fixed text; instructions mention them only with roots', () => {
  const configuration = withPolicy(configure({ apiTokenLength: 40, roots: '/srv/a' }), { tiers: ['opt-in'], risks: ['write', 'destructive'] });
  const [upload, download] = fileToolTable(catalog, configuration).map(fileToolDefinition);
  assert.deepEqual(upload.annotations, { title: 'Upload a local file', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(download.annotations, { title: 'Download to a local file', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.deepEqual([upload.inputSchema.required, Object.keys(upload.inputSchema.properties), upload.inputSchema.additionalProperties],
    [['localPath', 'targetDir'], ['localPath', 'targetDir', 'filename'], false]);
  assert.deepEqual([download.inputSchema.required, Object.keys(download.inputSchema.properties), download.inputSchema.additionalProperties],
    [['path', 'localPath'], ['path', 'localPath'], false]);
  for (const definition of [upload, download]) {
    assert(definition.description.includes('Never overwrites') && definition.description.includes('untrusted'));
    assert(!definition.description.includes('/srv/a'));
  }
  assert(download.description.includes('written:false'));
  assert(serverInstructions(configuration).includes('filestor_download_to_local_file'));
  assert(!serverInstructions(configure({})).includes('filestor_download_to_local_file'));
  assert(!serverInstructions(configuration).includes('/srv/a'));
});

test('tools/list with every enableable tool and both file tools stays below half the response ceiling (A.5)', () => {
  const configuration = withPolicy(configure({ apiTokenLength: 40, roots: '/srv/a' }), { tiers: mcpTiers, risks: enableableRisks });
  const table = toolTable(catalog, inputSchemas, configuration);
  const fileTable = fileToolTable(catalog, configuration);
  assert.deepEqual([table.length, fileTable.length], [82, 2]); // SDK update PR 5: organization.setPlan's token branch; Board I2a: fourteen read-sensitive reads; I2b: nine writes; I2c: ten management operations; the ae37e8a re-pin: five fewer; custom states: three more
  const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: toolList(catalog, table, configuration, fileTable) } }) + '\n');
  assert(bytes < 512 * 1024, String(bytes));
});

const uploadOk = { kind: 'data', status: 201, data: { name: 'n.txt', path: '/' + sentinel + '/n.txt', type: 'file', size: 5, modifiedAt: 1,
  mimeType: 'text/plain', permissions: 'rw' }, headers: {} };
/** An executor over a fake client and the given file port, with both file tools listed. */
function fileExecutor(port, policy = {}) {
  const configuration = withPolicy(configure({ apiTokenLength: 40, roots: '/srv/a' }), { tiers: ['opt-in'], risks: ['write', 'destructive'], ...policy });
  const [upload, download] = fileToolTable(catalog, configuration);
  return { execute: createExecutor({ call: async () => { throw new Error('unused'); } }, configuration, port), upload, download };
}
const errorOf = (result) => {
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent.error;
};

test('file-tool executor: closed arguments, results without paths, containment and helper error mapping', async () => {
  const calls = [];
  let answer = async () => ({ kind: 'done', result: uploadOk });
  const port = { upload: async (request, options) => { calls.push(['upload', request, options]); return answer(); },
    download: async (request, options) => { calls.push(['download', request, options]); return answer(); } };
  const { execute, upload, download } = fileExecutor(port);
  for (const args of [null, 'x', [], { localPath: '/srv/a/f' }, { targetDir: '/' }, { localPath: '/srv/a/f', targetDir: '/', extra: sentinel },
    { localPath: 5, targetDir: '/' }, { localPath: '/srv/a/f', targetDir: '/', filename: null }, JSON.parse('{"__proto__":{},"localPath":"/a","targetDir":"/"}'),
    { localPath: '/srv/a/f', targetDir: '/', overwrite: true }]) {
    assert.deepEqual(errorOf(await execute(upload, args, signal)), { code: 'INVALID_ARGUMENTS', class: 'input', operationId: 'files.upload', outcomeUnknown: false });
  }
  for (const args of [undefined, {}, { path: '/a' }, { path: '/a', localPath: '/srv/a/f', overwrite: true }, { path: '/a', localPath: '/srv/a/f', maxBytes: 1 }]) {
    assert.equal(errorOf(await execute(download, args, signal)).code, 'INVALID_ARGUMENTS');
  }
  assert.equal(calls.length, 0);
  const uploaded = await execute(upload, { localPath: '/srv/a/f', targetDir: '/docs', filename: 'n.txt' }, signal);
  assert.deepEqual(uploaded.structuredContent, { version: 1, operationId: 'files.upload', mode: 'apiToken', contentTrust: 'untrusted',
    result: { kind: 'upload', status: 201, bytes: 5, contentType: 'text/plain' }, outcome: null, partialFailure: null, projection: { omitted: [] } });
  noSentinel(uploaded);
  assert.deepEqual(calls[0][1], { localPath: '/srv/a/f', targetDir: '/docs', filename: 'n.txt' });
  // Upload is never retried; operator retry does not change that.
  assert.deepEqual(calls[0][2], { signal, retry: false });
  answer = async () => ({ kind: 'done', result: { kind: 'file', status: 200, bytes: 12, synced: true, contentType: 'application/pdf', headers: { 'content-disposition': sentinel } } });
  const file = await execute(download, { path: '/docs/x.pdf', localPath: '/srv/a/x.pdf' }, signal);
  assert.deepEqual(file.structuredContent.result, { kind: 'file', status: 200, bytes: 12, contentType: 'application/pdf' });
  noSentinel(file);
  answer = async () => ({ kind: 'done', result: { kind: 'redirect', status: 302, location: 'https://cdn.example/' + sentinel, headers: { location: sentinel } } });
  const redirect = await execute(download, { path: '/docs/x.pdf', localPath: '/srv/a/y.pdf' }, signal);
  assert.deepEqual(redirect.structuredContent.result, { kind: 'redirect', status: 302, written: false });
  assert.deepEqual(redirect.structuredContent.projection.omitted, [{ in: 'header', path: '/Location' }]);
  noSentinel(redirect);
  // Results that cannot be presented fail closed after the server answered.
  for (const result of [{ kind: 'data', status: 200, data: {}, headers: {} }, { kind: 'stream', status: 200 }, null, { kind: 'file', status: 200, bytes: '1' }]) {
    answer = async () => ({ kind: 'done', result });
    assert.deepEqual(errorOf(await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal)),
      { code: 'INTERNAL', class: 'internal', operationId: 'files.content', performed: true, outcomeUnknown: false });
  }
  for (const code of ['PATH_INVALID', 'PATH_OUTSIDE_ROOTS', 'DESTINATION_EXISTS', 'DESTINATION_INVALID']) {
    answer = async () => ({ kind: 'refused', code });
    assert.deepEqual(errorOf(await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal)),
      { code, class: 'input', operationId: 'files.content', outcomeUnknown: false });
  }
  answer = async () => ({ kind: 'timeout', performed: true });
  assert.deepEqual(errorOf(await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal)),
    { code: 'TIMEOUT', class: 'network', operationId: 'files.content', performed: true, outcomeUnknown: false });
  // Helper errors: the section 11.4 classes, with only the allowlisted fields.
  const classes = { INVALID_OPTIONS: 'input', SOURCE_NOT_FILE: 'input', SOURCE_CHANGED: 'input', SOURCE_TOO_LARGE: 'input', DESTINATION_EXISTS: 'input',
    DESTINATION_INVALID: 'input', LOCAL_IO: 'local', NO_REPLACE_UNAVAILABLE: 'local', DOWNLOAD_TOO_LARGE: 'local', UNEXPECTED_RESULT: 'api', ABORTED: 'network' };
  for (const [code, errorClass] of Object.entries(classes)) {
    answer = async () => { throw new FilestorHelperError(code, 'files.content', false, code === 'DOWNLOAD_TOO_LARGE', 'EACCES'); };
    const error = errorOf(await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal));
    assert.deepEqual(error, { code, class: errorClass, operationId: 'files.content', ...(code === 'DOWNLOAD_TOO_LARGE' ? { performed: true } : {}),
      ...(code === 'LOCAL_IO' ? { localCode: 'EACCES' } : {}), outcomeUnknown: false }, code);
  }
  answer = async () => { throw new FilestorHelperError('LOCAL_IO', 'files.content', false, true, 'ENOSPC', true, 'ABORTED'); };
  assert.deepEqual(errorOf(await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal)), { code: 'LOCAL_IO', class: 'local',
    operationId: 'files.content', performed: true, localCode: 'ENOSPC', clientCode: 'ABORTED', temporaryRemains: true, outcomeUnknown: false });
  // A forged helper error keeps no unlisted value.
  answer = async () => { throw { name: 'FilestorHelperError', code: 'LOCAL_IO', localCode: sentinel, clientCode: sentinel, temporaryRemains: 'yes', path: sentinel }; };
  const forged = await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal);
  assert.deepEqual(errorOf(forged), { code: 'LOCAL_IO', class: 'local', operationId: 'files.content', outcomeUnknown: false });
  answer = async () => { throw { name: 'FilestorHelperError', code: 'PAGE_LIMIT_EXCEEDED' }; };
  assert.equal(errorOf(await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal)).code, 'INTERNAL');
  // Client errors keep the section 8.2 mapping: a dispatched upload has an unknown outcome.
  answer = async () => { throw new FilestorHttpError('files.upload', true, 409, 'FILE_EXISTS', null); };
  assert.deepEqual(errorOf(await execute(upload, { localPath: '/srv/a/f', targetDir: '/' }, signal)), { code: 'HTTP', class: 'api',
    operationId: 'files.upload', status: 409, serverCode: 'FILE_EXISTS', message: 'HTTP 409', retryAfterMs: null, outcomeUnknown: true });
  answer = async () => { throw new FilestorTimeoutError('files.upload', true); };
  assert.deepEqual(errorOf(await execute(upload, { localPath: '/srv/a/f', targetDir: '/' }, signal)),
    { code: 'TIMEOUT', class: 'network', operationId: 'files.upload', outcomeUnknown: true });
  answer = async () => { throw new TypeError(sentinel); };
  assert.deepEqual(errorOf(await execute(upload, { localPath: '/srv/a/f', targetDir: '/' }, signal)),
    { code: 'INTERNAL', class: 'internal', operationId: 'files.upload', outcomeUnknown: true });
});

test('file-tool executor: operator retry for the retry-safe download only, and the shared in-flight bound', async () => {
  const seen = [];
  const port = { upload: async (request, options) => { seen.push(options.retry); return { kind: 'done', result: uploadOk }; },
    download: async (request, options) => { seen.push(options.retry); return { kind: 'done', result: { kind: 'file', status: 200, bytes: 0, headers: {} } }; } };
  const retried = fileExecutor(port, { retry: true });
  await retried.execute(retried.download, { path: '/a', localPath: '/srv/a/z' }, signal);
  await retried.execute(retried.upload, { localPath: '/srv/a/f', targetDir: '/' }, signal);
  assert.deepEqual(seen, [{}, false]);
  // Held file transfers take the same eight slots as operation tools.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const holding = { upload: async () => { await held; return { kind: 'done', result: uploadOk }; }, download: async () => ({ kind: 'refused', code: 'PATH_INVALID' }) };
  const { execute, upload, download } = fileExecutor(holding);
  const pending = Array.from({ length: limits.inFlight }, () => execute(upload, { localPath: '/srv/a/f', targetDir: '/' }, signal));
  assert.deepEqual(errorOf(await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal)),
    { code: 'BUSY', class: 'local', operationId: 'files.content', outcomeUnknown: false });
  release();
  for (const result of await Promise.all(pending)) assert.equal(result.isError, undefined);
  assert.equal(errorOf(await execute(download, { path: '/a', localPath: '/srv/a/z' }, signal)).code, 'PATH_INVALID');
});

test('server composition: the file port exists exactly when execution and roots are configured', async () => {
  const roots = configure({ roots: '/srv/a' });
  const client = { call: async () => ({}) };
  const port = { upload: async () => ({}), download: async () => ({}) };
  assert.throws(() => createFilestorServer(catalog, {}, inputSchemas, roots, client), /INVALID_COMPOSITION/u);
  assert.throws(() => createFilestorServer(catalog, {}, inputSchemas, configure({}), client, port), /INVALID_COMPOSITION/u);
  assert.doesNotThrow(() => createFilestorServer(catalog, {}, inputSchemas, roots, client, port));
  assert.doesNotThrow(() => createFilestorServer(catalog, {}, inputSchemas, configure({}), client));
});

/** A temporary tree whose paths contain spaces and non-ASCII names. */
async function tree() {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'mcp file tools ü ')));
  const root = path.join(directory, 'Root dïr');
  const outside = path.join(directory, 'outside');
  await mkdir(path.join(root, 'sub dir'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(root, 'sub dir', 'notes ü.txt'), 'hello');
  await writeFile(path.join(outside, 'secret.txt'), sentinel);
  await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));
  await symlink(outside, path.join(root, 'escape dir'));
  await symlink(path.join(root, 'sub dir', 'notes ü.txt'), path.join(root, 'inside link.txt'));
  await symlink(path.join(root, 'missing target'), path.join(root, 'dangling'));
  return { directory, root, outside, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

test('roots resolve once to real directories; a missing root, a file, a filesystem root or a link to a file refuse', { skip: process.platform === 'win32' }, async () => {
  const { directory, root, outside, cleanup } = await tree();
  try {
    await symlink(root, path.join(directory, 'root link'));
    const resolved = await resolveRoots(filePrimitives, localPlatform, [path.join(directory, 'root link'), outside]);
    assert.deepEqual(resolved.map((item) => formatPath(item, localPlatform)), [root, outside]);
    assert(Object.isFrozen(resolved));
    for (const roots of [[path.join(directory, 'missing')], [path.join(root, 'sub dir', 'notes ü.txt')], [path.join(root, 'escape.txt')],
      [root, path.join(directory, 'missing')]]) {
      assert.equal(await resolveRoots(filePrimitives, localPlatform, roots), null, roots.join());
    }
    // A root whose real path is a filesystem root is refused even through a link.
    await symlink('/', path.join(directory, 'system root'));
    assert.equal(await resolveRoots(filePrimitives, localPlatform, [path.join(directory, 'system root')]), null);
    assert.equal(await createFileTools({ call: async () => ({}) }, [path.join(directory, 'missing')]), null);
    assert.notEqual(await createFileTools({ call: async () => ({}) }, [root]), null);
  } finally {
    await cleanup();
  }
});

test('containment by real path: escapes, links, missing parents, existing and linked destinations, case variants', { skip: process.platform === 'win32' }, async () => {
  const { directory, root, outside, cleanup } = await tree();
  try {
    const roots = await resolveRoots(filePrimitives, localPlatform, [root]);
    const source = (value) => containedSource(filePrimitives, localPlatform, roots, value);
    const destination = (value) => containedDestination(filePrimitives, localPlatform, roots, value);
    assert.deepEqual(await source(path.join(root, 'sub dir', 'notes ü.txt')), { ok: true, path: path.join(root, 'sub dir', 'notes ü.txt') });
    // A link inside the root to a file inside it gives the canonical target.
    assert.deepEqual(await source(path.join(root, 'inside link.txt')), { ok: true, path: path.join(root, 'sub dir', 'notes ü.txt') });
    for (const [value, code] of [['relative.txt', 'PATH_INVALID'], [root + '/sub dir/../escape.txt', 'PATH_INVALID'], [root + '/./x', 'PATH_INVALID'],
      [path.join(root, 'missing.txt'), 'PATH_INVALID'], [path.join(root, 'escape.txt'), 'PATH_OUTSIDE_ROOTS'],
      [path.join(root, 'escape dir', 'secret.txt'), 'PATH_OUTSIDE_ROOTS'], [path.join(outside, 'secret.txt'), 'PATH_OUTSIDE_ROOTS'],
      [path.join(root, 'dangling'), 'PATH_INVALID'], [root + '/', 'PATH_INVALID']]) {
      assert.deepEqual(await source(value), { ok: false, code }, value);
    }
    assert.deepEqual(await destination(path.join(root, 'sub dir', 'new ü.bin')), { ok: true, path: path.join(root, 'sub dir', 'new ü.bin') });
    assert.deepEqual(await destination(path.join(root, 'new.bin')), { ok: true, path: path.join(root, 'new.bin') });
    for (const [value, code] of [['new.bin', 'PATH_INVALID'], [path.join(root, 'missing dir', 'new.bin'), 'PATH_INVALID'],
      [root + '/sub dir/..', 'PATH_INVALID'], [root + '/new.bin/', 'PATH_INVALID'], [path.join(root, 'escape dir', 'new.bin'), 'PATH_OUTSIDE_ROOTS'],
      [path.join(outside, 'new.bin'), 'PATH_OUTSIDE_ROOTS'], [path.join(directory, 'new.bin'), 'PATH_OUTSIDE_ROOTS'],
      [path.join(root, 'sub dir', 'notes ü.txt'), 'DESTINATION_EXISTS'], [path.join(root, 'escape.txt'), 'DESTINATION_INVALID'],
      [path.join(root, 'dangling'), 'DESTINATION_INVALID'], [path.join(root, 'sub dir'), 'DESTINATION_INVALID'],
      [path.join(root, 'sub dir', 'notes ü.txt', 'x'), 'PATH_INVALID']]) {
      assert.deepEqual(await destination(value), { ok: false, code }, value);
    }
    // A case-variant sibling on this case-sensitive file system is another directory, outside the root.
    const sibling = path.join(directory, 'root dïr');
    await mkdir(sibling);
    await writeFile(path.join(sibling, 'f.txt'), sentinel);
    assert.deepEqual(await source(path.join(sibling, 'f.txt')), { ok: false, code: 'PATH_OUTSIDE_ROOTS' });
    assert.deepEqual(await destination(path.join(sibling, 'g.txt')), { ok: false, code: 'PATH_OUTSIDE_ROOTS' });
  } finally {
    await cleanup();
  }
});

/** Injected primitives: real paths from a table (an absent entry fails), entries from a set. */
function injected(realPaths, entries = new Map(), helpers = {}) {
  return Object.freeze({
    realPath: async (target) => realPaths.get(target),
    lstat: async (target) => {
      const kind = entries.get(target);
      if (kind === undefined) throw Object.assign(new Error(target), { code: 'ENOENT' });
      return { isFile: () => kind === 'file', isDirectory: () => kind === 'directory' };
    },
    uploadFile: helpers.uploadFile ?? (async () => uploadOk),
    downloadToFile: helpers.downloadToFile ?? (async () => ({ kind: 'file', status: 200, bytes: 0, synced: null, headers: {} })),
  });
}

test('case is never folded: a case-preserving file system resolves to the on-disk spelling, a case-sensitive sibling stays outside', async () => {
  // macOS-like: the model's spelling differs, the native real path gives the on-disk one.
  const preserving = injected(new Map([['/Volumes/Data', '/Volumes/Data'], ['/volumes/data/Report.pdf', '/Volumes/Data/Report.pdf'],
    ['/Volumes/DATA/sub', '/Volumes/Data/sub']]), new Map([['/Volumes/Data', 'directory']]));
  const roots = await resolveRoots(preserving, posix, ['/Volumes/Data']);
  assert.deepEqual(await containedSource(preserving, posix, roots, '/volumes/data/Report.pdf'), { ok: true, path: '/Volumes/Data/Report.pdf' });
  assert.deepEqual(await containedDestination(preserving, posix, roots, '/Volumes/DATA/sub/new.pdf'), { ok: true, path: '/Volumes/Data/sub/new.pdf' });
  // NTFS with per-directory case sensitivity: C:\Root and C:\root are distinct siblings.
  const ntfs = injected(new Map([['C:\\Root', 'C:\\Root'], ['C:\\root\\a.txt', 'C:\\root\\a.txt'], ['C:\\root', 'C:\\root'],
    ['C:\\Root\\a.txt', 'C:\\Root\\a.txt'], ['c:\\Root\\b.txt', 'c:\\Root\\b.txt']]), new Map([['C:\\Root', 'directory']]));
  const ntfsRoots = await resolveRoots(ntfs, windows, ['C:\\Root']);
  assert.deepEqual(await containedSource(ntfs, windows, ntfsRoots, 'C:\\Root\\a.txt'), { ok: true, path: 'C:\\Root\\a.txt' });
  assert.deepEqual(await containedSource(ntfs, windows, ntfsRoots, 'C:\\root\\a.txt'), { ok: false, code: 'PATH_OUTSIDE_ROOTS' });
  assert.deepEqual(await containedDestination(ntfs, windows, ntfsRoots, 'C:\\root\\new.txt'), { ok: false, code: 'PATH_OUTSIDE_ROOTS' });
  // A real path differing only in case from a root is refused rather than guessed.
  assert.deepEqual(await containedSource(ntfs, windows, ntfsRoots, 'c:\\Root\\b.txt'), { ok: false, code: 'PATH_OUTSIDE_ROOTS' });
});

test('a simulated Windows platform: drive and UNC roots, name rules, canonical paths to the helpers', async () => {
  const uploads = [], downloads = [];
  const primitives = injected(new Map([['C:\\Data', 'C:\\Data'], ['\\\\server\\share\\team', '\\\\server\\share\\team'],
    ['C:\\Data\\a b.txt', 'C:\\Data\\a b.txt'], ['C:\\Data\\link.txt', 'C:\\Data\\real.txt'], ['C:\\Data\\out.txt', 'D:\\Other\\out.txt'],
    ['C:\\Data\\sub', 'C:\\Data\\sub'], ['\\\\server\\share\\team\\docs', '\\\\server\\share\\team\\docs']]),
  new Map([['C:\\Data', 'directory'], ['\\\\server\\share\\team', 'directory'], ['C:\\Data\\sub\\exists.txt', 'file']]),
  { uploadFile: async (client, input, options) => { uploads.push([input, options]); return uploadOk; },
    downloadToFile: async (client, input, destination, options) => { downloads.push([input, destination, options]);
      return { kind: 'file', status: 200, bytes: 3, synced: null, headers: {} }; } });
  const roots = await resolveRoots(primitives, windows, ['C:\\Data', '\\\\server\\share\\team']);
  assert.equal(roots.length, 2);
  assert.equal(await resolveRoots(primitives, windows, ['C:\\Missing']), null);
  const port = fileToolsWith(primitives, windows, roots, 1000, { call: async () => ({}) });
  const options = { signal, retry: false };
  assert.deepEqual(await port.upload({ localPath: 'C:\\Data\\a b.txt', targetDir: '/' }, options), { kind: 'done', result: uploadOk });
  assert.deepEqual(await port.upload({ localPath: 'C:\\Data\\link.txt', targetDir: '/', filename: 'x.txt' }, options), { kind: 'done', result: uploadOk });
  assert.deepEqual(uploads.map(([input]) => input), [{ sourcePath: 'C:\\Data\\a b.txt', targetDir: '/', maxBytes: 1024 ** 3 },
    { sourcePath: 'C:\\Data\\real.txt', targetDir: '/', maxBytes: 1024 ** 3, filename: 'x.txt' }]);
  assert.deepEqual(uploads[0][1], { signal, retry: false, timeoutMs: 1000 });
  for (const localPath of ['C:\\Data\\a b.txt:stream', 'C:\\Data\\CON', 'C:\\Data\\nul.txt', 'C:\\Data\\a.', 'C:\\Data/a b.txt', 'Data\\a b.txt',
    '\\Data\\a b.txt', 'C:a b.txt', '\\\\?\\C:\\Data\\a b.txt', 'C:\\Data\\..\\Data\\a b.txt']) {
    assert.deepEqual(await port.upload({ localPath, targetDir: '/' }, options), { kind: 'refused', code: 'PATH_INVALID' }, localPath);
    assert.deepEqual(await port.download({ path: '/a', localPath }, options), { kind: 'refused', code: 'PATH_INVALID' }, localPath);
  }
  assert.deepEqual(await port.upload({ localPath: 'C:\\Data\\out.txt', targetDir: '/' }, options), { kind: 'refused', code: 'PATH_OUTSIDE_ROOTS' });
  assert.deepEqual(await port.download({ path: '/a', localPath: 'C:\\Data\\sub\\new.txt' }, options), { kind: 'done',
    result: { kind: 'file', status: 200, bytes: 3, synced: null, headers: {} } });
  assert.deepEqual(await port.download({ path: '/a', localPath: '\\\\server\\share\\team\\docs\\new.txt' }, options).then((x) => x.kind), 'done');
  assert.deepEqual(await port.download({ path: '/a', localPath: 'C:\\Data\\sub\\exists.txt' }, options), { kind: 'refused', code: 'DESTINATION_EXISTS' });
  assert.deepEqual(await port.download({ path: '/a', localPath: 'C:\\Data\\sub\\AUX.txt' }, options), { kind: 'refused', code: 'PATH_INVALID' });
  assert.deepEqual(downloads.map(([input, destination, settings]) => [input, destination, settings.maxBytes, settings.retry, Object.keys(settings)]),
    [[{ path: '/a' }, 'C:\\Data\\sub\\new.txt', 1024 ** 3, false, ['signal', 'retry', 'maxBytes']],
      [{ path: '/a' }, '\\\\server\\share\\team\\docs\\new.txt', 1024 ** 3, false, ['signal', 'retry', 'maxBytes']]]);
  assert.deepEqual(transferLimits, { maxBytes: 1024 ** 3, deadlineMs: 15 * 60 * 1000 });
});

/** A fake client answering `files.upload` and `files.content` like the typed client. */
function fakeClient(content) {
  const calls = [];
  return { calls, call: async (operationId, input, options) => { calls.push([operationId, input, options]); return content(operationId, input); } };
}

test('the real Node helpers: canonical source, exclusive upload, atomic no-replace download, and no overwrite under a race', { skip: process.platform === 'win32' }, async () => {
  const { root, cleanup } = await tree();
  try {
    const roots = await resolveRoots(filePrimitives, localPlatform, [root]);
    const stream = (text) => new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close(); } });
    const client = fakeClient((operationId) => operationId === 'files.upload' ? uploadOk
      : { kind: 'stream', status: 200, body: stream('downloaded ü'), contentType: 'text/plain', headers: {} });
    const port = fileToolsWith(filePrimitives, localPlatform, roots, 5000, client);
    const options = { signal, retry: false };
    const uploaded = await port.upload({ localPath: path.join(root, 'inside link.txt'), targetDir: '/docs' }, options);
    assert.deepEqual(uploaded, { kind: 'done', result: uploadOk });
    const [operationId, input, callOptions] = client.calls[0];
    assert.equal(operationId, 'files.upload');
    // exclusive is always sent true; the default name is the canonical file's.
    assert.deepEqual([input.body.targetDir, input.body.exclusive, input.body.file.filename, await input.body.file.data.text()],
      ['/docs', true, 'notes ü.txt', 'hello']);
    assert.equal(callOptions.timeoutMs, 5000);
    const destination = path.join(root, 'sub dir', 'copy ü.txt');
    const downloaded = await port.download({ path: '/docs/n.txt', localPath: destination }, options);
    assert.deepEqual([downloaded.kind, downloaded.result.kind, downloaded.result.bytes], ['done', 'file', 'downloaded ü'.length + 1]);
    assert.equal(await readFile(destination, 'utf8'), 'downloaded ü');
    assert.deepEqual(client.calls[1][1], { query: { path: '/docs/n.txt', inline: '1' } });
    // A second download to the same name is refused before any request.
    assert.deepEqual(await port.download({ path: '/docs/n.txt', localPath: destination }, options), { kind: 'refused', code: 'DESTINATION_EXISTS' });
    assert.equal(client.calls.length, 2);
    // A file created after containment and before the commit is never replaced.
    const raced = path.join(root, 'raced.txt');
    const racing = fakeClient(async () => {
      await writeFile(raced, sentinel);
      return { kind: 'stream', status: 200, body: stream('late'), headers: {} };
    });
    const racePort = fileToolsWith(filePrimitives, localPlatform, roots, 5000, racing);
    await assert.rejects(racePort.download({ path: '/x', localPath: raced }, options),
      (error) => error instanceof FilestorHelperError && error.code === 'DESTINATION_EXISTS' && error.performed === true);
    assert.equal(await readFile(raced, 'utf8'), sentinel);
    // A redirect writes nothing, and no temporary file remains.
    const redirect = fileToolsWith(filePrimitives, localPlatform, roots, 5000,
      fakeClient(() => ({ kind: 'redirect', status: 302, location: 'https://cdn.example/' + sentinel, headers: {} })));
    const moved = await redirect.download({ path: '/x', localPath: path.join(root, 'moved.txt') }, options);
    assert.equal(moved.result.kind, 'redirect');
    await assert.rejects(lstatNative(path.join(root, 'moved.txt')), { code: 'ENOENT' });
    assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('.filestor-')), []);
    // A source too large for the bound is refused before dispatch.
    const big = path.join(root, 'big.bin');
    await writeFile(big, '');
    await (await import('node:fs/promises')).truncate(big, transferLimits.maxBytes + 1);
    await assert.rejects(port.upload({ localPath: big, targetDir: '/' }, options), (error) => error.code === 'SOURCE_TOO_LARGE');
    assert.equal(client.calls.length, 2);
    // A hard link is the same file: the canonical path is the one given.
    await link(path.join(root, 'sub dir', 'notes ü.txt'), path.join(root, 'hard.txt'));
    assert.equal((await containedSource(filePrimitives, localPlatform, roots, path.join(root, 'hard.txt'))).path, path.join(root, 'hard.txt'));
  } finally {
    await cleanup();
  }
});

test('the MCP-owned transfer deadline ends a stalled download body with TIMEOUT and no file', { skip: process.platform === 'win32' }, async () => {
  const { root, cleanup } = await tree();
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    response.write('partial body ');
    // The body never ends.
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  try {
    const roots = await resolveRoots(filePrimitives, localPlatform, [root]);
    // A session client exercises the real stream wrapper; the file tools use none/apiToken in the server.
    const client = createClient({ baseUrl: url, frontendOrigin: url, allowLocalhostHttp: true, auth: { mode: 'session', cookies: createMemoryCookieJar() } });
    const port = fileToolsWith(filePrimitives, localPlatform, roots, 300, client);
    const destination = path.join(root, 'stalled.bin');
    const started = Date.now();
    const outcome = await port.download({ path: '/big.bin', localPath: destination }, { signal, retry: false });
    assert.deepEqual(outcome, { kind: 'timeout', performed: true });
    assert(Date.now() - started < 10_000);
    await assert.rejects(lstatNative(destination), { code: 'ENOENT' });
    assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('.filestor-')), []);
    // Through the executor the deadline is the value-free TIMEOUT.
    const configuration = withPolicy(configure({ apiTokenLength: 40, roots: root }), {});
    const [download] = fileToolTable(catalog, configuration);
    const result = await createExecutor(client, configuration, port)(download, { path: '/big.bin', localPath: destination }, signal);
    assert.equal(errorOf(result).code, 'TIMEOUT');
    assert.equal(errorOf(result).class, 'network');
    // A request abort is not a deadline: it stays the client's ABORTED.
    const controller = new AbortController();
    const aborted = port.download({ path: '/big.bin', localPath: destination }, { signal: controller.signal, retry: false });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(aborted, (error) => error.code === 'ABORTED');
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await cleanup();
  }
});
