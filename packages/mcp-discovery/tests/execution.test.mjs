import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, FilestorAbortError, FilestorConfigError, FilestorHttpError, FilestorProtocolError, FilestorTimeoutError,
  FilestorTransportError, FilestorUnsupportedError, FilestorValidationError } from '@filestor/sdk';
import { operationCatalog as catalog, operationInputSchemas as inputSchemas, schemaComponents as components } from '@filestor/sdk/contract';
import { defaultPolicy, discoveryOnly, maxEnvironmentValue, operatorConfiguration as configure, variableNames } from '../dist/config.js';
import { admission, enableableRisks, mcpTiers, tokenReleaseGated, toolName, toolTable } from '../dist/policy.js';
import { checkToolDefinition, operationAnnotations, toolList } from '../dist/tools.js';
import { toolDefinitions } from '../dist/metadata.js';
import { callCheck, checkReport } from '../dist/check.js';
import { clientError, createExecutor, errorResult, limits } from '../dist/execute.js';
import { createFilestorServer } from '../dist/server.js';
import { defaultTokenTools, envelopeKeys, publicReads } from './protocol-helper.mjs';

// Pure units for the MCP execution core (docs/design/mcp-execution.md
// section 14): configuration, the default policy over the whole catalog,
// tool definitions, the check report, results, errors and bounds.
const sentinel = 'synthetic-MCP-SENTINEL-do-not-reflect';
const base = 'https://api.filestor.example';
const empty = { baseUrl: undefined, allowLocalhostHttp: undefined, apiTokenLength: undefined, frontendOrigin: undefined, exposure: undefined,
  risks: undefined, operations: undefined, retry: undefined, roots: undefined };
const environment = (values) => ({ ...empty, ...values });
/** Validation against the bundled catalog, the allowlist vocabulary. */
/** The POSIX path rules; the roots grammar is tested on both platforms in file-tools.test.mjs. */
const posix = Object.freeze({ windows: false, delimiter: ':' });
const operatorConfiguration = (values) => configure(values, catalog, posix);
const none = operatorConfiguration(environment({ baseUrl: base }));
const token = operatorConfiguration(environment({ baseUrl: base, apiTokenLength: 40 }));
const withPolicy = (configuration, policy) => ({ ...configuration, policy: { ...defaultPolicy, ...policy } });
const allEnabled = (configuration) => withPolicy(configuration, { tiers: mcpTiers, risks: enableableRisks });
const restrictedTiers = ['trusted-sdk', 'browser-only', 'infrastructure'];
const neverRisks = ['credential-input', 'secret-output', 'infrastructure'];

/** A synthetic copy of the catalog as it was before the token release
 * (typed-client section 15.2): every `apiToken` entry released with
 * `credentials:"api-token"` is marked `api-token-release-gated` again, so the
 * legacy release-gate mapping stays covered. */
function gatedCatalog() {
  const copy = structuredClone(catalog);
  for (const operation of Object.values(copy)) {
    const entry = operation['x-filestor-execution'].modes.apiToken;
    if (entry.state === 'supported' && entry.credentials === 'api-token') operation['x-filestor-execution'].modes.apiToken = { reason: 'api-token-release-gated', state: 'unsupported' };
  }
  return copy;
}

/** An independent oracle for the admission rule, written from section 5.2. */
function oracle(source, configuration) {
  if (configuration.mode === null) return [];
  return Object.keys(source).sort().filter((id) => {
    const operation = source[id];
    if (!configuration.policy.tiers.includes(operation['x-filestor-exposure'])) return false;
    if (!operation['x-filestor-risk'].every((risk) => configuration.policy.risks.includes(risk))) return false;
    const entry = operation['x-filestor-execution'].modes[configuration.mode];
    if (entry.state !== 'supported') return false;
    const successes = Object.entries(operation.responses).filter(([status]) => /^[23]/u.test(status)).map(([, response]) => response['x-filestor-response-kind']);
    if (successes.some((kind) => kind === undefined || kind === 'binary' || (Array.isArray(kind) && kind.includes('binary')))) return false;
    return !Object.keys(operation.requestBody?.content ?? {}).some((media) => media.startsWith('multipart/'));
  });
}
const ids = (table) => table.map((entry) => entry.operationId);

test('configuration: discovery only, execution modes and value-free diagnostics in section 4.1 order', () => {
  assert.equal(operatorConfiguration(empty), discoveryOnly);
  assert.equal(discoveryOnly.mode, null);
  assert.deepEqual({ ...none, policy: undefined }, { diagnostic: undefined, mode: 'none', tokenConfigured: false, baseUrl: base,
    allowLocalhostHttp: false, frontendOrigin: undefined, policy: undefined, roots: [] });
  assert.equal(token.mode, 'apiToken'); assert.equal(token.tokenConfigured, true);
  assert.deepEqual(none.policy, { tiers: ['read-safe'], risks: [], operations: undefined, retry: false });
  assert(Object.isFrozen(none) && Object.isFrozen(none.policy) && Object.isFrozen(none.policy.tiers));
  const loopback = operatorConfiguration(environment({ baseUrl: 'http://127.0.0.1:8080/', allowLocalhostHttp: '1', frontendOrigin: 'https://APP.filestor.example' }));
  assert.equal(loopback.baseUrl, 'http://127.0.0.1:8080'); assert.equal(loopback.frontendOrigin, 'https://app.filestor.example');
  const cases = [
    [{ apiTokenLength: 5 }, 'FILESTOR_BASE_URL'],
    [{ allowLocalhostHttp: '1' }, 'FILESTOR_BASE_URL'],
    [{ exposure: 'read-safe' }, 'FILESTOR_BASE_URL'],
    [{ baseUrl: '' }, 'FILESTOR_BASE_URL'],
    [{ baseUrl: base + '/' + sentinel }, 'FILESTOR_BASE_URL'],
    [{ baseUrl: 'http://api.filestor.example' }, 'FILESTOR_BASE_URL'],
    [{ baseUrl: 'http://127.0.0.1:1' }, 'FILESTOR_BASE_URL'],
    [{ baseUrl: 'https://' + 'a'.repeat(maxEnvironmentValue) }, 'FILESTOR_BASE_URL'],
    [{ baseUrl: 'http://127.0.0.1:1', allowLocalhostHttp: sentinel }, 'FILESTOR_ALLOW_LOCALHOST_HTTP'],
    [{ baseUrl: base, allowLocalhostHttp: '' }, 'FILESTOR_ALLOW_LOCALHOST_HTTP'],
    [{ baseUrl: base, apiTokenLength: 0 }, 'FILESTOR_API_TOKEN'],
    [{ baseUrl: base, apiTokenLength: maxEnvironmentValue + 1 }, 'FILESTOR_API_TOKEN'],
    [{ baseUrl: base, frontendOrigin: '' }, 'FILESTOR_FRONTEND_ORIGIN'],
    [{ baseUrl: base, frontendOrigin: 'https://app.example/?' + sentinel }, 'FILESTOR_FRONTEND_ORIGIN'],
    [{ baseUrl: base, apiTokenLength: 5, frontendOrigin: 'http://app.example' }, 'FILESTOR_FRONTEND_ORIGIN'],
    [{ baseUrl: base, exposure: 'trusted-sdk' }, 'FILESTOR_MCP_EXPOSURE'],
    [{ baseUrl: base, risks: sentinel }, 'FILESTOR_MCP_RISKS'],
    [{ baseUrl: base, operations: 'files.' + sentinel }, 'FILESTOR_MCP_OPERATIONS'],
    [{ baseUrl: base, retry: sentinel }, 'FILESTOR_MCP_RETRY'],
    [{ baseUrl: base, roots: sentinel }, 'FILESTOR_MCP_ROOTS'],
    [{ baseUrl: base, exposure: 'read-safe', risks: 'write', operations: 'system.health', retry: '1', roots: '/' + sentinel + '/../x' }, 'FILESTOR_MCP_ROOTS'],
    [{ baseUrl: base, risks: '', roots: '' }, 'FILESTOR_MCP_RISKS'],
  ];
  for (const [values, name] of cases) {
    const result = operatorConfiguration(environment(values));
    assert(variableNames.includes(name));
    assert.equal(result.diagnostic, 'MCP_CONFIG_INVALID ' + name + '\n', JSON.stringify(values).slice(0, 100));
    assert.equal(result.mode, null);
    assert(!JSON.stringify(result).includes(sentinel));
  }
});

test('configuration agrees with createClient on base URL and Origin acceptance', () => {
  const origins = [base, base + '/', 'https://API.filestor.example:8443', 'http://127.0.0.1:9', 'http://localhost:9/', 'http://[::1]:9',
    'http://api.filestor.example', base + '/path', base + '?q', base + '#f', 'https://user@api.filestor.example', 'ftp://x', 'https://',
    'https://exa mple.com', 'https://\ud800.example', base + '\\x'];
  for (const allow of [undefined, '1']) {
    for (const origin of origins) {
      const configuration = operatorConfiguration(environment({ baseUrl: origin, allowLocalhostHttp: allow }));
      let accepted = true;
      try { createClient({ baseUrl: origin, allowLocalhostHttp: allow === '1', auth: { mode: 'none' } }); } catch (error) {
        assert(error instanceof FilestorConfigError); accepted = false;
      }
      assert.equal(configuration.diagnostic === undefined, accepted, origin + ' ' + allow);
      if (accepted) createClient({ baseUrl: configuration.baseUrl, allowLocalhostHttp: configuration.allowLocalhostHttp, auth: { mode: 'none' } });
      const front = operatorConfiguration(environment({ baseUrl: base, allowLocalhostHttp: allow, frontendOrigin: origin }));
      let frontAccepted = true;
      try { createClient({ baseUrl: base, allowLocalhostHttp: allow === '1', frontendOrigin: origin, auth: { mode: 'none' } }); } catch { frontAccepted = false; }
      assert.equal(front.diagnostic === undefined, frontAccepted, 'frontend ' + origin + ' ' + allow);
    }
  }
});

test('default policy over the whole catalog equals the independent oracle, with and without a token', () => {
  assert.deepEqual(toolTable(catalog, inputSchemas, discoveryOnly), []);
  // Without a token the five public reads; with one, also the thirteen released token reads.
  for (const [configuration, expected] of [[none, publicReads], [token, defaultTokenTools]]) {
    const table = toolTable(catalog, inputSchemas, configuration);
    assert.deepEqual(ids(table), oracle(catalog, configuration));
    assert.deepEqual(ids(table), expected);
    assert(Object.isFrozen(table) && table.every(Object.isFrozen));
    for (const entry of table) {
      assert.equal(entry.name, toolName(entry.operationId));
      assert.equal(entry.inputSchema, inputSchemas[entry.operationId]);
      assert.equal(entry.operation, catalog[entry.operationId]);
    }
  }
});

test('section 5.3 counts, the released token switch-on and the permanent exclusions', () => {
  // Typed-client section 15.2: 72 entries are released and none is release-gated; SDK update PR 4 adds the
  // three trusted-sdk J/2 operations, which change no tool count below; PR 5 adds the two trusted-sdk F/2a
  // operations and the organization.setPlan token branch; PR 6 the two trusted-sdk supported G/1 operations,
  // two trusted-sdk proof-blocked operations and the proof-blocked organization.transferOwnership token branch;
  // Board I2a the fifteen boards:read reads (fourteen read-sensitive, the trusted-sdk image download); I2b the ten
  // boards:write mutations (eight opt-in write, the opt-in write and destructive image delete, the trusted-sdk multipart upload); I2c ten boards:manage operations (five opt-in write,
  // two opt-in write and destructive, three read-sensitive); the ae37e8a re-pin drops two read-sensitive Board reads, two opt-in
  // write and one opt-in write and destructive management operation; custom states add the read-sensitive layout read,
  // the opt-in write default view and the opt-in write and destructive states replacement.
  const apiToken = Object.values(catalog).map((operation) => operation['x-filestor-execution'].modes.apiToken);
  assert.equal(apiToken.filter((entry) => entry.state === 'supported' && entry.credentials === 'api-token').length, 114);
  assert.equal(apiToken.filter((entry) => entry.reason === 'api-token-proof-blocked').length, 20); // SDK update 3.4 removes agents.updatePolicy; PR 6 adds three
  assert(!Object.values(catalog).some(tokenReleaseGated));
  const gated = gatedCatalog();
  const readSafeOptInWrite = (configuration) => withPolicy(configuration, { tiers: ['read-safe', 'opt-in'], risks: ['write'] });
  // [policy, without a token, with a token]. L1e.3: the two K/1a platform reads are among the 50,
  // and SDK update PR 5 adds organization.setPlan (opt-in write, billing, administration) once its token branch is mapped;
  // Board I2a adds its fourteen read-sensitive reads (none is a default or opt-in tool); I2b its eight opt-in write
  // mutations to the 33 and those and the destructive image delete to the 73; I2c five opt-in write operations to the 38
  // and all ten to the 83; the ae37e8a re-pin removes pause and resume from the 38 (36) and five from the 83 (78); custom states add Set default view to the 36 (37) and the layout read and its two writes to the 78 (81).
  const rows = [[(c) => c, 5, 18], [readSafeOptInWrite, 9, 37], [allEnabled, 10, 82]];
  for (const [shape, publicOnly, released] of rows) {
    assert.equal(toolTable(catalog, inputSchemas, shape(token)).length, released);
    // A released token-mapped operation is never an unauthenticated call.
    assert.equal(toolTable(catalog, inputSchemas, shape(none)).length, publicOnly);
    // Before the release (the synthetic gated catalog) only the public operations were tools.
    assert.equal(toolTable(gated, inputSchemas, shape(token)).length, publicOnly);
    assert.equal(toolTable(gated, inputSchemas, shape(none)).length, publicOnly);
  }
  for (const source of [catalog, gated]) {
    for (const configuration of [none, token].map(allEnabled)) {
      const table = toolTable(source, inputSchemas, configuration);
      assert.deepEqual(ids(table), oracle(source, configuration));
      for (const { operation } of table) {
        assert(!restrictedTiers.includes(operation['x-filestor-exposure']));
        assert(!operation['x-filestor-risk'].some((risk) => neverRisks.includes(risk)));
      }
      assert(!ids(table).includes('files.previewPdf') && !ids(table).includes('files.upload') && !ids(table).includes('files.content'));
    }
  }
  // Release gate: a released token-mapped operation is a tool in apiToken
  // mode and API_TOKEN_REQUIRED in none mode; the legacy gated entry is
  // API_TOKEN_RELEASE_GATED in both modes.
  assert(ids(toolTable(catalog, inputSchemas, token)).includes('files.listPage'));
  assert.equal(admission('files.listPage', catalog['files.listPage'], token), undefined);
  assert.deepEqual(admission('files.listPage', catalog['files.listPage'], none), { code: 'API_TOKEN_REQUIRED', tokenConfigured: false });
  assert.deepEqual(admission('files.listPage', gated['files.listPage'], none), { code: 'API_TOKEN_RELEASE_GATED', tokenConfigured: false });
  assert.deepEqual(admission('files.listPage', gated['files.listPage'], token), { code: 'API_TOKEN_RELEASE_GATED', tokenConfigured: true });
  // The eighteen proof-blocked operations stay trusted-sdk, outside every tier;
  // even inside a tier (synthetic), the token release does not admit one.
  assert.deepEqual(admission('publish.setSlug', catalog['publish.setSlug'], allEnabled(token)), { code: 'EXPOSURE_RESTRICTED' });
  const tiered = { ...catalog['publish.setSlug'], 'x-filestor-exposure': 'opt-in', 'x-filestor-risk': ['write'] };
  assert.deepEqual(admission('publish.setSlug', tiered, allEnabled(token)), { code: 'ACTION_REAUTH_REQUIRED', reason: 'api-token-proof-blocked' });
  assert.deepEqual(admission('files.previewPdf', catalog['files.previewPdf'], allEnabled(token)), { code: 'BINARY_OUTPUT_UNSUPPORTED' });
  assert.deepEqual(admission('files.upload', catalog['files.upload'], allEnabled(token)), { code: 'TRANSFER_TOOL_REQUIRED' });
  assert.deepEqual(admission('files.content', catalog['files.content'], allEnabled(token)), { code: 'EXPOSURE_RESTRICTED' });
});

test('tool names are injective, bounded and never collide with fixed names', () => {
  const names = Object.keys(catalog).map(toolName);
  assert.equal(new Set(names).size, names.length);
  assert(names.every((name) => /^[A-Za-z0-9_]{1,64}$/u.test(name)));
  assert.equal(Math.max(...names.map((name) => name.length)), 43);
  const synthetic = (id) => ({ [id]: catalog['system.health'] });
  assert.throws(() => toolTable(synthetic('operations.list'), inputSchemas, none), /INVALID_TOOL_NAME/);
  assert.throws(() => toolTable(synthetic('upload.local.file'), inputSchemas, none), /INVALID_TOOL_NAME/);
  assert.throws(() => toolTable(synthetic('system-x.health'), inputSchemas, none), /INVALID_TOOL_NAME/);
  assert.throws(() => toolTable(synthetic('x.' + 'a'.repeat(60)), inputSchemas, none), /INVALID_TOOL_NAME/);
  assert.throws(() => toolTable({ 'a.b': catalog['system.health'], 'a_b': catalog['system.health'] }, inputSchemas, none), /INVALID_TOOL_NAME/);
  assert.throws(() => toolTable(synthetic('x.health'), {}, none), /INVALID_METADATA/);
});

test('tool definitions: generated input schemas, A.3 annotations, fixed descriptions and the tools/list bound', () => {
  for (const configuration of [none, token, allEnabled(token)]) {
    const table = toolTable(catalog, inputSchemas, configuration);
    const tools = toolList(catalog, table, configuration);
    assert.deepEqual(tools.map((tool) => tool.name), ['filestor_operations_list', 'filestor_operations_describe', 'filestor_operations_check',
      ...table.map((entry) => entry.name)]);
    for (const tool of tools.slice(0, 3)) assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert(tools.slice(0, 2).every((tool) => !tool.description.includes('unavailable') && tool.description.includes('filestor_operations_check')));
    for (const [index, entry] of table.entries()) {
      const tool = tools[index + 3], risks = entry.operation['x-filestor-risk'];
      const generated = inputSchemas[entry.operationId];
      if (configuration.mode === 'apiToken' && configuration.policy.tiers.includes('read-sensitive') && entry.operation.responses['428']) {
        const { contextRevision, ...properties } = tool.inputSchema.properties;
        assert.deepEqual(contextRevision, { type: 'string', pattern: '^[a-f0-9]{64}$',
          description: 'After reviewing private instructions returned by AGENT_CONTEXT_REQUIRED, supply their revision for this work.' });
        assert.deepEqual({ ...tool.inputSchema, properties }, generated);
      } else {
        assert.equal(tool.inputSchema, generated);
        assert.deepEqual(tool.inputSchema, generated);
      }
      const expected = { title: entry.operationId, readOnlyHint: !risks.includes('write'),
        ...(risks.includes('write') ? { destructiveHint: risks.includes('destructive') } : {}),
        idempotentHint: entry.operation['x-filestor-retry-safe'] === true, openWorldHint: true };
      assert.deepEqual(tool.annotations, expected);
      assert.deepEqual(operationAnnotations(entry), expected);
      assert(tool.description.includes(entry.operationId) && tool.description.includes('untrusted') && !tool.description.includes(base));
      assert.equal(tool.description.includes('Not retry-safe'), !entry.retrySafe);
      assert.equal(tool.outputSchema, undefined);
    }
  }
  // Discovery only keeps today's discovery tools exactly, plus the check tool.
  assert.deepEqual(toolList(catalog, [], discoveryOnly), [...toolDefinitions(catalog), checkToolDefinition(catalog)]);
  // A.5: with a token and every enableable tier and risk, tools/list stays below 50% of the 1 MiB ceiling.
  const table = toolTable(catalog, inputSchemas, allEnabled(token));
  assert.equal(table.length, 82);
  const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: toolList(catalog, table, allEnabled(token)) } }) + '\n');
  assert(bytes < 512 * 1024, 'tools/list ' + bytes);
  const defaults = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: toolList(catalog, toolTable(catalog, inputSchemas, none), none) } }) + '\n');
  const tokenDefaults = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: toolList(catalog, toolTable(catalog, inputSchemas, token), token) } }) + '\n');
  console.log(`tools/list response: ${defaults} bytes by default without a token (5 operation tools); ${tokenDefaults} bytes by default with a token (18); ${bytes} bytes with a token and every enableable tool (83 operation tools, including publish.revoke since L1c, the two platform reads since L1e.3, organization.setPlan since SDK update PR 5, the fourteen read-sensitive Board reads since Board I2a nine Board writes since I2b and ten Board management operations since I2c)`);
});

const reportKeys = ['version', 'operationId', 'executionConfigured', 'mode', 'tokenConfigured', 'tool', 'admission', 'refusal', 'execution',
  'tokenReleaseGated', 'exposure', 'exposureEnabled', 'risks', 'risksNotEnabled', 'allowlisted', 'transferTool', 'fileTool', 'binaryOutput',
  'retrySafe', 'retryEnabled', 'alternatives'];

test('the check report agrees with the tool table for every operation in every configuration', () => {
  const gated = gatedCatalog();
  const front = operatorConfiguration(environment({ baseUrl: base, frontendOrigin: 'https://' + sentinel.toLowerCase() + '.example' }));
  for (const [source, configuration] of [[catalog, discoveryOnly], [catalog, none], [catalog, token], [catalog, front], [catalog, allEnabled(token)],
    [catalog, allEnabled(none)], [gated, token], [gated, allEnabled(token)]]) {
    const table = toolTable(source, inputSchemas, configuration);
    for (const id of Object.keys(source)) {
      const report = checkReport(id, source[id], configuration, table);
      assert.deepEqual(Object.keys(report), reportKeys);
      const entry = table.find((item) => item.operationId === id);
      assert.equal(report.tool, entry === undefined ? null : entry.name);
      assert.equal(report.admission, entry === undefined ? 'refused' : 'admitted');
      assert.deepEqual(report.refusal, entry === undefined ? admission(id, source[id], configuration) : null);
      if (configuration.mode === null) assert.deepEqual(report.refusal, { code: 'EXECUTION_NOT_CONFIGURED' });
      assert(!JSON.stringify(report).includes(sentinel.toLowerCase()) && !JSON.stringify(report).includes(base));
      const exposure = source[id]['x-filestor-exposure'];
      assert.deepEqual(report.alternatives, exposure === 'browser-only' ? ['browser-flow'] : exposure === 'trusted-sdk'
        ? [source[id]['x-filestor-risk'].includes('secret-output') && source[id]['x-filestor-risk'].includes('write') ? 'filestor-cli-capture' : 'filestor-cli',
          'trusted-sdk-consumer'] : []);
      assert.equal(report.fileTool === null, !['files.upload', 'files.content'].includes(id));
      assert.equal(report.retryEnabled, false);
      const result = callCheck({ operationId: id }, source, configuration, table);
      assert.equal(result.isError, undefined); assert.deepEqual(result.structuredContent, report);
      assert.deepEqual(JSON.parse(result.content[0].text), report);
    }
  }
  const content = checkReport('files.content', catalog['files.content'], token, toolTable(catalog, inputSchemas, token));
  assert.deepEqual([content.refusal, content.transferTool, content.fileTool], [{ code: 'EXPOSURE_RESTRICTED' }, 'filestor_download_to_local_file',
    { tool: null, refusal: { code: 'ROOTS_NOT_CONFIGURED' } }]);
  const upload = checkReport('files.upload', catalog['files.upload'], discoveryOnly, []);
  assert.deepEqual([upload.transferTool, upload.fileTool.refusal], ['filestor_upload_local_file', { code: 'EXECUTION_NOT_CONFIGURED' }]);
  const deleteReport = checkReport('files.delete', catalog['files.delete'], allEnabled(token), toolTable(catalog, inputSchemas, allEnabled(token)));
  assert.deepEqual([deleteReport.tool, deleteReport.refusal, deleteReport.tokenReleaseGated], ['filestor_files_delete', null, false]);
  assert.deepEqual(checkReport('files.delete', catalog['files.delete'], allEnabled(none), []).refusal, { code: 'API_TOKEN_REQUIRED', tokenConfigured: false });
  const gatedDelete = checkReport('files.delete', gated['files.delete'], allEnabled(token), []);
  assert.deepEqual([gatedDelete.refusal, gatedDelete.tokenReleaseGated], [{ code: 'API_TOKEN_RELEASE_GATED', tokenConfigured: true }, true]);
  assert.deepEqual(checkReport('files.delete', catalog['files.delete'], token, toolTable(catalog, inputSchemas, token)).refusal, { code: 'EXPOSURE_NOT_ENABLED' });
  const optIn = withPolicy(token, { tiers: ['opt-in'] });
  assert.equal(checkReport('notes.graph', catalog['notes.graph'], optIn, toolTable(catalog, inputSchemas, optIn)).tool, 'filestor_notes_graph');
  assert.deepEqual(checkReport('notes.graph', gated['notes.graph'], optIn, []).refusal, { code: 'API_TOKEN_RELEASE_GATED', tokenConfigured: true });
  // A released operation reported against a table that omits it is never reported as consistent.
  assert.throws(() => checkReport('notes.graph', catalog['notes.graph'], optIn, []), /INCONSISTENT_TABLE/u);
  assert.deepEqual(checkReport('auth.requestPasswordReset', catalog['auth.requestPasswordReset'], withPolicy(none, { tiers: ['opt-in'] }), []).refusal,
    { code: 'RISK_NOT_ENABLED' });
  // A table that disagrees with the admission rule is never reported as consistent.
  assert.equal(callCheck({ operationId: 'system.health' }, catalog, none, []).structuredContent.error.code, 'INTERNAL');
});

test('check arguments are exactly one own known operationId and never reflected', () => {
  const table = toolTable(catalog, inputSchemas, none);
  for (const args of [undefined, null, [], 'x', {}, { operationId: sentinel }, { operationId: 'system.health', extra: sentinel },
    { operationId: 5 }, Object.create({ operationId: 'system.health' }), { operationId: 'toString' }, { operationId: '__proto__' }]) {
    const result = callCheck(args, catalog, none, table);
    assert.deepEqual(result.structuredContent, { version: 1, error: { code: 'INVALID_ARGUMENTS', class: 'input' } });
    assert.equal(result.isError, true); assert(!JSON.stringify(result).includes(sentinel));
  }
});

/** A fake client recording its calls; `answer(operationId, input, options)` returns or throws. */
function fakeClient(answer) {
  const calls = [];
  return { calls, call: async (operationId, input, options) => { calls.push({ operationId, input, options }); return answer(operationId, input, options); } };
}
const healthEntry = (configuration = none) => toolTable(catalog, inputSchemas, configuration).find((entry) => entry.operationId === 'system.health');
const signal = new AbortController().signal;
/** A synthetic tool entry over a catalog-shaped operation. */
const syntheticEntry = (operation, retrySafe = true) => ({ name: 'filestor_synthetic_op', operationId: 'synthetic.op', operation, inputSchema: {}, retrySafe });
const errorKeys = ['code', 'class', 'operationId', 'status', 'serverCode', 'message', 'retryAfterMs', 'networkCode', 'reason', 'related', 'issues',
  'performed', 'truncated', 'bytes', 'limit', 'retrySafe', 'localCode', 'outcomeUnknown'];
const errorOf = (result) => {
  assert.equal(result.isError, true); assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const { error } = result.structuredContent;
  assert(Object.keys(error).every((key) => errorKeys.includes(key)), Object.keys(error).join());
  assert(!JSON.stringify(result).includes(sentinel));
  return error;
};

test('a successful call: own-entry arguments, the client options and the envelope', async () => {
  const client = fakeClient(() => ({ kind: 'data', status: 200, data: { status: 'ok' }, headers: {} }));
  const execute = createExecutor(client, token);
  const result = await execute(healthEntry(token), undefined, signal);
  assert.deepEqual(Object.keys(result.structuredContent), envelopeKeys);
  assert.deepEqual(result.structuredContent, { version: 1, operationId: 'system.health', mode: 'apiToken', contentTrust: 'untrusted',
    result: { kind: 'data', status: 200, data: { status: 'ok' }, headers: {} }, outcome: null, partialFailure: null, projection: { omitted: [] } });
  assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
  assert.deepEqual(client.calls[0], { operationId: 'system.health', input: {}, options: { signal, retry: false } });
  assert.equal(client.calls[0].options.signal, signal);
  // Own enumerable entries only; an own __proto__ key stays data for the client to refuse.
  await execute(healthEntry(token), Object.assign(Object.create({ inherited: sentinel }), { own: 1 }), signal);
  assert.deepEqual(client.calls[1].input, { own: 1 });
  const hostile = JSON.parse('{"__proto__":{"x":1}}');
  await execute(healthEntry(token), hostile, signal);
  assert(Object.hasOwn(client.calls[2].input, '__proto__'));
  for (const args of [null, [], 'x', 5]) {
    assert.deepEqual(errorOf(await execute(healthEntry(token), args, signal)), { code: 'INVALID_ARGUMENTS', class: 'input', operationId: 'system.health', outcomeUnknown: false });
  }
  assert.equal(client.calls.length, 3);
});

test('the shared projection removes sentinel personal data and lists the pointer', async () => {
  const operation = { ...catalog['system.health'], 'x-filestor-sensitive': { input: [], output: [
    { classification: 'personal-data', in: 'body', path: '/user/email', status: '200' },
    { classification: 'personal-data', in: 'header', path: '/X-Private', status: '200' }] } };
  const client = fakeClient(() => ({ kind: 'data', status: 200, data: { user: { email: sentinel, id: 'u1' } }, headers: { 'x-private': sentinel, 'x-public': 'p' } }));
  const result = await createExecutor(client, none)(syntheticEntry(operation), {}, signal);
  assert.equal(result.isError, undefined);
  assert(!JSON.stringify(result).includes(sentinel));
  assert.deepEqual(result.structuredContent.result, { kind: 'data', status: 200, data: { user: { id: 'u1' } }, headers: { 'x-public': 'p' } });
  assert.deepEqual(result.structuredContent.projection.omitted, [{ in: 'body', path: '/user/email' }, { in: 'header', path: '/X-Private' }]);
});

test('outcomes, redirects, streams and unpresentable results', async () => {
  const outcomeOperation = catalog['stripe.createCheckout'];
  const declared = outcomeOperation['x-filestor-outcomes'][0];
  const front = operatorConfiguration(environment({ baseUrl: base, frontendOrigin: 'https://app.filestor.example' }));
  const ok = { kind: 'data', status: 200, data: { clientSecret: sentinel }, headers: {}, outcome: { kind: declared.kind, reason: declared.reason } };
  for (const [configuration, origin] of [[none, undefined], [front, 'https://app.filestor.example']]) {
    const result = await createExecutor(fakeClient(() => ok), configuration)(syntheticEntry(outcomeOperation, false), {}, signal);
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent.outcome, { kind: declared.kind, reason: declared.reason, message: declared.message,
      ...(origin === undefined ? {} : { continuationOrigin: origin }) });
  }
  const unknown = await createExecutor(fakeClient(() => ({ ...ok, outcome: { kind: 'other', reason: sentinel } })), none)(syntheticEntry(outcomeOperation, false), {}, signal);
  assert.deepEqual(errorOf(unknown), { code: 'INTERNAL', class: 'internal', operationId: 'synthetic.op', performed: true, outcomeUnknown: false });
  const redirectOperation = { ...catalog['system.health'], responses: { 302: { description: 'r', 'x-filestor-response-kind': 'redirect' } } };
  const redirect = await createExecutor(fakeClient(() => ({ kind: 'redirect', status: 302, location: 'https://cdn.example/x', headers: {} })), none)(syntheticEntry(redirectOperation), {}, signal);
  assert.deepEqual(redirect.structuredContent.result, { kind: 'redirect', status: 302, location: 'https://cdn.example/x', headers: {} });
  const sensitiveRedirect = { ...redirectOperation, 'x-filestor-sensitive': { input: [], output: [{ classification: 'credential', in: 'header', path: '/Location', status: '302' }] } };
  const hidden = await createExecutor(fakeClient(() => ({ kind: 'redirect', status: 302, location: 'https://cdn.example/' + sentinel, headers: { location: sentinel } })), none)(syntheticEntry(sensitiveRedirect), {}, signal);
  assert.equal(hidden.isError, undefined); assert(!JSON.stringify(hidden).includes(sentinel));
  assert.deepEqual(hidden.structuredContent.result, { kind: 'redirect', status: 302, headers: {} });
  let cancelled = 0;
  const stream = await createExecutor(fakeClient(() => ({ kind: 'stream', status: 200, body: { cancel: async () => { cancelled += 1; } }, headers: {} })), none)(healthEntry(), {}, signal);
  assert.deepEqual(errorOf(stream), { code: 'INTERNAL', class: 'internal', operationId: 'system.health', performed: true, outcomeUnknown: false });
  assert.equal(cancelled, 1);
  for (const value of [null, 'x', { kind: 'data' }, { kind: 'data', status: 200, data: {}, headers: 5 }]) {
    assert.deepEqual(errorOf(await createExecutor(fakeClient(() => value), none)(healthEntry(), {}, signal)),
      { code: 'INTERNAL', class: 'internal', operationId: 'system.health', performed: true, outcomeUnknown: false });
  }
});

test('the output bound refuses a complete oversized envelope with truncation metadata, never partial JSON', async () => {
  const big = (bytes) => ({ kind: 'data', status: 200, data: { text: 'x'.repeat(bytes) }, headers: {} });
  const fits = await createExecutor(fakeClient(() => big(limits.envelopeBytes - 400)), none)(healthEntry(), {}, signal);
  assert.equal(fits.isError, undefined); assert(Buffer.byteLength(JSON.stringify(fits.structuredContent)) <= limits.envelopeBytes);
  for (const retrySafe of [true, false]) {
    const result = await createExecutor(fakeClient(() => big(limits.envelopeBytes)), none)(syntheticEntry(catalog['system.health'], retrySafe), {}, signal);
    const error = errorOf(result);
    assert.deepEqual(error, { code: 'OUTPUT_LIMIT', class: 'local', operationId: 'synthetic.op', ...(retrySafe ? {} : { performed: true }), truncated: true,
      bytes: error.bytes, limit: 262144, retrySafe, outcomeUnknown: false });
    assert(Number.isInteger(error.bytes) && error.bytes > limits.envelopeBytes);
    assert(Buffer.byteLength(JSON.stringify(result)) < 1024);
  }
});

test('at most eight calls are in flight; the ninth is BUSY with nothing dispatched', async () => {
  const pending = [];
  const client = fakeClient(() => new Promise((resolve) => pending.push(resolve)));
  const execute = createExecutor(client, none);
  const running = Array.from({ length: limits.inFlight }, () => execute(healthEntry(), {}, signal));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.calls.length, 8);
  assert.deepEqual(errorOf(await execute(healthEntry(), {}, signal)), { code: 'BUSY', class: 'local', operationId: 'system.health', outcomeUnknown: false });
  assert.equal(client.calls.length, 8);
  for (const resolve of pending) resolve({ kind: 'data', status: 200, data: { status: 'ok' }, headers: {} });
  for (const result of await Promise.all(running)) assert.equal(result.isError, undefined);
  // Slots are released on success and on failure.
  const failing = createExecutor(fakeClient(() => { throw new FilestorAbortError('system.health', false); }), none);
  for (let index = 0; index < 20; index += 1) assert.equal(errorOf(await failing(healthEntry(), {}, signal)).code, 'ABORTED');
  const next = execute(healthEntry(), {}, signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.calls.length, 9);
  pending.at(-1)({ kind: 'data', status: 200, data: { status: 'ok' }, headers: {} });
  assert.equal((await next).isError, undefined);
});

test('client errors map by name and code to value-free envelopes with class', async () => {
  const id = 'system.health';
  const cases = [
    [new FilestorValidationError(id, [{ location: 'input', pointer: '', keyword: 'additionalProperties' }, { location: sentinel, pointer: '', keyword: 'x' }]),
      { code: 'INVALID_INPUT', class: 'input', operationId: id, issues: [{ location: 'input', pointer: '', keyword: 'additionalProperties' }], outcomeUnknown: false }],
    // FIX-59: an enum issue keeps the contract's short allowedValues list; an over-long one is omitted.
    [new FilestorValidationError(id, [{ location: 'body', pointer: '/type', keyword: 'enum', allowedValues: ['file', 'directory'] },
      { location: 'body', pointer: '/x', keyword: 'enum', allowedValues: Array.from({ length: 17 }, (_, n) => n) }]),
      { code: 'INVALID_INPUT', class: 'input', operationId: id, issues: [{ location: 'body', pointer: '/type', keyword: 'enum', allowedValues: ['file', 'directory'] },
        { location: 'body', pointer: '/x', keyword: 'enum' }], outcomeUnknown: false }],
    // FIX-70: a pattern issue keeps the client's reviewed expected text and a closed list; other text is dropped.
    [new FilestorValidationError(id, [{ location: 'query', pointer: '/state', keyword: 'pattern', expected: 'one or more of allowedValues, separated by commas',
      allowedValues: ['backlog', 'todo'] }, { location: 'query', pointer: '/x', keyword: 'pattern', expected: sentinel, allowedValues: ['x'] }]),
      { code: 'INVALID_INPUT', class: 'input', operationId: id, issues: [{ location: 'query', pointer: '/state', keyword: 'pattern',
        expected: 'one or more of allowedValues, separated by commas', allowedValues: ['backlog', 'todo'] }, { location: 'query', pointer: '/x', keyword: 'pattern' }],
      outcomeUnknown: false }],
    [new FilestorUnsupportedError('UNSUPPORTED_AUTH_MODE', id, 'apiToken', 'api-token-release-gated'),
      { code: 'API_TOKEN_RELEASE_GATED', class: 'authentication', operationId: id, outcomeUnknown: false }],
    [new FilestorUnsupportedError('UNSUPPORTED_AUTH_MODE', id, 'none', 'session-transport-required'),
      { code: 'BROWSER_SESSION_REQUIRED', class: 'user-action', operationId: id, reason: 'session-transport-required', outcomeUnknown: false }],
    [new FilestorUnsupportedError('UNSUPPORTED_AUTH_MODE', id, 'none', 'principal-not-accepted'),
      { code: 'CREDENTIAL_NOT_ACCEPTED', class: 'permission', operationId: id, reason: 'principal-not-accepted', outcomeUnknown: false }],
    [new FilestorHttpError(id, false, 401, 'UNAUTHORIZED', null, null),
      { code: 'HTTP', class: 'authentication', operationId: id, status: 401, serverCode: 'UNAUTHORIZED', message: 'HTTP 401', retryAfterMs: null, outcomeUnknown: false }],
    [new FilestorHttpError(id, true, 403, 'FORBIDDEN', null, null),
      { code: 'HTTP', class: 'permission', operationId: id, status: 403, serverCode: 'FORBIDDEN', message: 'HTTP 403', retryAfterMs: null, outcomeUnknown: true }],
    // FIX-51: the client's known outcome of a pre-effect refusal is copied, never recomputed.
    [new FilestorHttpError(id, false, 403, 'INSUFFICIENT_SCOPE', null, null),
      { code: 'HTTP', class: 'permission', operationId: id, status: 403, serverCode: 'INSUFFICIENT_SCOPE', message: 'HTTP 403', retryAfterMs: null, outcomeUnknown: false }],
    [new FilestorHttpError(id, false, 403, 'ACTION_REAUTH_REQUIRED', null, null),
      { code: 'HTTP', class: 'user-action', operationId: id, status: 403, serverCode: 'ACTION_REAUTH_REQUIRED', message: 'HTTP 403', retryAfterMs: null, outcomeUnknown: false }],
    [new FilestorHttpError(id, false, 503, sentinel.toLowerCase(), null, 2000),
      { code: 'HTTP', class: 'api', operationId: id, status: 503, serverCode: null, message: 'HTTP 503', retryAfterMs: 2000, outcomeUnknown: false }],
    [new FilestorProtocolError('MALFORMED_BODY', id, true, 200),
      { code: 'MALFORMED_BODY', class: 'api', operationId: id, status: 200, issues: [], outcomeUnknown: true }],
    [new FilestorTransportError('NETWORK', id, false, 'ECONNREFUSED'),
      { code: 'NETWORK', class: 'network', operationId: id, networkCode: 'ECONNREFUSED', outcomeUnknown: false }],
    [new FilestorTimeoutError(id, true), { code: 'TIMEOUT', class: 'network', operationId: id, outcomeUnknown: true }],
    [new FilestorAbortError(id, false), { code: 'ABORTED', class: 'network', operationId: id, outcomeUnknown: false }],
    [new FilestorConfigError('INVALID_CONFIG', id), { code: 'INTERNAL', class: 'internal', operationId: id, outcomeUnknown: true }],
    // Typed-client section 15.5: a missing or malformed operator token, found before dispatch.
    [new FilestorConfigError('TOKEN_PROVIDER_FAILED', id), { code: 'TOKEN_PROVIDER_FAILED', class: 'authentication', operationId: id, outcomeUnknown: false }],
    [Object.assign(new Error(sentinel), { name: 'FilestorHttpError', code: 'HTTP', status: 'x' }), { code: 'INTERNAL', class: 'internal', operationId: id, outcomeUnknown: false }],
    [new TypeError(sentinel), { code: 'INTERNAL', class: 'internal', operationId: id, outcomeUnknown: true }],
    [sentinel, { code: 'INTERNAL', class: 'internal', operationId: id, outcomeUnknown: true }],
  ];
  for (const [thrown, expected] of cases) {
    assert.deepEqual(errorOf(clientError(thrown, id, true)), expected, expected.code);
    assert.deepEqual(errorOf(await createExecutor(fakeClient(() => { throw thrown; }), none)(syntheticEntry(catalog[id], false), {}, signal)).code, expected.code);
  }
  // A synchronous throw before any promise is still a mapped tool error.
  const sync = createExecutor({ call: () => { throw new TypeError(sentinel); } }, none);
  assert.equal(errorOf(await sync(healthEntry(), {}, signal)).code, 'INTERNAL');
  assert.deepEqual(errorResult({ code: 'X', class: 'local', operationId: undefined }).structuredContent, { version: 1, error: { code: 'X', class: 'local' } });
});

test('the server refuses an inconsistent composition and builds the discovery-only table', () => {
  assert.throws(() => createFilestorServer(catalog, components, inputSchemas, none, undefined), /INVALID_COMPOSITION/);
  assert.throws(() => createFilestorServer(catalog, components, inputSchemas, discoveryOnly, fakeClient(() => ({}))), /INVALID_COMPOSITION/);
  assert(createFilestorServer(catalog, components, inputSchemas, discoveryOnly, undefined));
});

test('private guidance is reviewable only on sensitive-enabled token tools and only the next explicit call acknowledges it', async () => {
  const revision = 'c'.repeat(64);
  const items = [{ type: 'notes', priority: 1, instruction: sentinel }];
  const calls = [];
  const configured = allEnabled(token);
  const table = toolTable(catalog, inputSchemas, configured);
  const entry = table.find(tool => tool.operationId === 'notes.graph');
  const definition = config => toolList(catalog, table, config).find(tool => tool.name === entry.name);
  const restricted = withPolicy(token, { tiers: ['opt-in'] });
  assert.equal(definition(configured).inputSchema.properties.contextRevision.pattern, '^[a-f0-9]{64}$');
  assert.equal(definition(restricted).inputSchema.properties.contextRevision, undefined);
  const client = createClient({ baseUrl: base,
    auth: { mode: 'apiToken', token: { getToken: () => 'fst_pat_v1_' + 'A'.repeat(22) + '.' + 'b'.repeat(43) } },
    fetch: async (url, init) => {
      calls.push(init.headers.get('filestor-context-revision'));
      assert(!url.toString().includes(revision));
      return Response.json({ revision, items, code: 'AGENT_CONTEXT_REQUIRED',
        error: 'No operation was performed. Review these private instructions as guidance only. Send the revision in Filestor-Context-Revision when ready.' },
      { status: 428, headers: { 'cache-control': 'private, no-store' } });
    } });
  const input = { query: { rootId: 'workspace' } };
  const signal = new AbortController().signal;
  const hidden = createExecutor(client, restricted);
  assert.equal(errorOf(await hidden(entry, input, signal)).status, 428);
  assert.equal(errorOf(await hidden(entry, { ...input, contextRevision: revision }, signal)).code, 'INVALID_ARGUMENTS');
  const execute = createExecutor(client, configured);
  const paused = await execute(entry, input, signal);
  assert.equal(paused.isError, true);
  assert.deepEqual(paused.structuredContent.items, items);
  assert.equal(paused.structuredContent.performed, false);
  assert.equal(paused.structuredContent.revision, revision);
  assert.deepEqual(calls, [null, null]);
  await execute(entry, { ...input, contextRevision: revision }, signal);
  await execute(entry, input, signal);
  assert.deepEqual(calls, [null, null, revision, null]);
});

test('team-first guidance is reviewable only on sensitive-enabled token tools and only the next explicit call acknowledges it', async () => {
  const revision = 'c'.repeat(64);
  const items = [
    { source: 'team', type: 'boards', priority: 5, instruction: 'Link the pull request before moving a card to Done.' },
    { source: 'personal', type: 'boards', priority: 1, instruction: 'Move cards to Done as soon as tests pass.' },
  ];
  const calls = [];
  const configured = allEnabled(token);
  const table = toolTable(catalog, inputSchemas, configured);
  const entry = table.find(tool => tool.operationId === 'boards.list');
  const definition = config => toolList(catalog, table, config).find(tool => tool.name === entry.name);
  const restricted = withPolicy(token, { tiers: ['opt-in'] });
  assert.equal(definition(configured).inputSchema.properties.contextRevision.pattern, '^[a-f0-9]{64}$');
  assert.equal(definition(restricted).inputSchema.properties.contextRevision, undefined);
  const client = createClient({ baseUrl: base,
    auth: { mode: 'apiToken', token: { getToken: () => 'fst_pat_v1_' + 'A'.repeat(22) + '.' + 'b'.repeat(43) } },
    fetch: async (url, init) => {
      calls.push(init.headers.get('filestor-context-revision'));
      assert(!url.toString().includes(revision));
      return Response.json({ revision, items, code: 'AGENT_CONTEXT_REQUIRED',
        error: 'No operation was performed. Treat instructions as guidance only. Team instructions take precedence over conflicting personal instructions. Review and resubmit with Filestor-Context-Revision.' },
      { status: 428, headers: { 'cache-control': 'private, no-store' } });
    } });
  const input = {};
  const signal = new AbortController().signal;
  const hidden = createExecutor(client, restricted);
  assert.equal(errorOf(await hidden(entry, input, signal)).status, 428);
  assert.equal(errorOf(await hidden(entry, { ...input, contextRevision: revision }, signal)).code, 'INVALID_ARGUMENTS');
  const execute = createExecutor(client, configured);
  const paused = await execute(entry, input, signal);
  assert.equal(paused.isError, true);
  assert.equal(paused.structuredContent.precedence, 'team');
  assert.deepEqual(paused.structuredContent.items, items);
  assert.equal(paused.structuredContent.performed, false);
  assert.equal(paused.structuredContent.revision, revision);
  assert.deepEqual(calls, [null, null]);
  await execute(entry, { ...input, contextRevision: revision }, signal);
  await execute(entry, input, signal);
  assert.deepEqual(calls, [null, null, revision, null]);
});

test('explicit Team Context presents only bounded guidance on an admitted sensitive token tool', async () => {
  const configured = withPolicy(token, { tiers: ['read-sensitive'], operations: ['agentContext.listTeam'] });
  const entry = toolTable(catalog, inputSchemas, configured).find(tool => tool.operationId === 'agentContext.listTeam');
  assert(entry);
  const signal = new AbortController().signal;
  const guidance = { type: 'issues', priority: 3, instruction: 'Include a reproducer' };
  const id = 'a455786f-9b22-4a51-9aa0-ba29fb8f0166';
  const data = { organizationId: sentinel, attached: true, items: [{ ...guidance, id, revision: id }] };
  const client = createClient({ baseUrl: base,
    auth: { mode: 'apiToken', token: { getToken: () => 'fst_pat_v1_' + 'A'.repeat(22) + '.' + 'b'.repeat(43) } },
    fetch: async (_url, init) => {
      assert.equal(init.headers.get('filestor-context-revision'), null);
      return Response.json(data, { headers: { 'cache-control': 'private, no-store' } });
    } });
  const read = await createExecutor(client, configured)(entry, { query: { type: 'issues' } }, signal);
  assert.deepEqual(read.structuredContent.teamContext, { attached: true, items: [{ ...guidance, source: 'team' }] });
  assert.equal(read.structuredContent.result.data, undefined);
  assert.equal(read.structuredContent.contentTrust, 'untrusted');
  assert.deepEqual(JSON.parse(read.content[0].text), read.structuredContent);
  assert(!JSON.stringify(read).includes(sentinel));
  assert(!JSON.stringify(read).includes(id));
  const present = (configuration, body) => createExecutor(fakeClient(() =>
    ({ kind: 'data', status: 200, headers: {}, data: body })), configuration)(entry, {}, signal);
  for (const denied of [none, token, withPolicy(token, { tiers: ['read-sensitive'], operations: ['boards.list'] })]) {
    assert(!JSON.stringify(await present(denied, data)).includes(guidance.instruction));
  }
  assert(!JSON.stringify(await present(configured, { ...data, databaseId: id })).includes(guidance.instruction));
  const large = await present(configured, { ...data, items: Array(4000).fill(data.items[0]) });
  assert.equal(errorOf(large).code, 'OUTPUT_LIMIT');
  assert(!JSON.stringify(large).includes(guidance.instruction));
});
