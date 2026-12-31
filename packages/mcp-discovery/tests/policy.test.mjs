import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@filestor/sdk';
import { operationCatalog as catalog, operationInputSchemas as inputSchemas } from '@filestor/sdk/contract';
import { defaultPolicy, maxEnvironmentValue, operatorConfiguration } from '../dist/config.js';
import { enableableRisks, mcpTiers, restrictedRisks, restrictedTiers, toolTable } from '../dist/policy.js';
import { operationAnnotations, toolList } from '../dist/tools.js';
import { callCheck, checkReport } from '../dist/check.js';
import { createExecutor, partialFailure } from '../dist/execute.js';
import { envelopeKeys } from './protocol-helper.mjs';

// Pure units for the operator exposure policy (docs/design/mcp-execution.md
// sections 5, 6.2, 7.3 and 10, decisions D5, D12, D15 and D16, Appendix A.1
// and A.3): the value grammars, the whole-catalog policy matrix against an
// independent oracle, the check report, annotations, retry and the
// bulk-delete partial failure.
const sentinel = 'synthetic-MCP-POLICY-SENTINEL-do-not-reflect';
const base = 'https://api.filestor.example';
const empty = { baseUrl: undefined, allowLocalhostHttp: undefined, apiTokenLength: undefined, frontendOrigin: undefined, exposure: undefined,
  risks: undefined, operations: undefined, retry: undefined, roots: undefined };
const configure = (values, source = catalog) => operatorConfiguration({ ...empty, baseUrl: base, ...values }, source, { windows: false, delimiter: ':' });
const ids = (table) => table.map((entry) => entry.operationId);
const signal = new AbortController().signal;

/** A synthetic copy of the catalog as it was before the token release
 * (typed-client section 15.2): every `apiToken` entry released with
 * `credentials:"api-token"` is marked `api-token-release-gated` again. */
function gatedCatalog() {
  const copy = structuredClone(catalog);
  for (const operation of Object.values(copy)) {
    const entry = operation['x-filestor-execution'].modes.apiToken;
    if (entry.state === 'supported' && entry.credentials === 'api-token') operation['x-filestor-execution'].modes.apiToken = { reason: 'api-token-release-gated', state: 'unsupported' };
  }
  return copy;
}
const gated = gatedCatalog();

/** Every subset of `items`, in item order. */
const subsets = (items) => items.reduce((all, item) => [...all, ...all.map((subset) => [...subset, item])], [[]]);

/**
 * An independent oracle for the section 5.2 admission rule, written from the
 * design text and driven by the subsets the environment strings were built
 * from, not by the parsed configuration.
 */
function oracle(source, { mode, tiers, risks, allowlist }) {
  return Object.keys(source).sort().filter((id) => {
    const operation = source[id];
    if (!tiers.includes(operation['x-filestor-exposure'])) return false;
    if (!operation['x-filestor-risk'].every((risk) => risks.includes(risk))) return false;
    if (allowlist !== undefined && !allowlist.includes(id) && !allowlist.includes(operation['x-filestor-domain'])) return false;
    if (operation['x-filestor-execution'].modes[mode].state !== 'supported') return false;
    const successes = Object.entries(operation.responses).filter(([status]) => /^[23]/u.test(status)).map(([, response]) => response['x-filestor-response-kind']);
    if (successes.some((kind) => kind === undefined || kind === 'binary' || (Array.isArray(kind) && kind.includes('binary')))) return false;
    return !Object.keys(operation.requestBody?.content ?? {}).some((media) => media.startsWith('multipart/'));
  });
}

test('the enableable and never-enableable vocabularies partition the contract vocabulary', () => {
  const exposures = new Set(Object.values(catalog).map((operation) => operation['x-filestor-exposure']));
  const risks = new Set(Object.values(catalog).flatMap((operation) => operation['x-filestor-risk']));
  assert.deepEqual(new Set([...mcpTiers, ...restrictedTiers]), exposures);
  assert.deepEqual(new Set([...enableableRisks, ...restrictedRisks]), risks);
  assert(!mcpTiers.some((tier) => restrictedTiers.includes(tier)));
  assert(!enableableRisks.some((risk) => restrictedRisks.includes(risk)));
  assert.deepEqual(mcpTiers, ['read-safe', 'read-sensitive', 'opt-in']);
  assert.deepEqual(enableableRisks, ['write', 'destructive', 'public-sharing', 'access-control', 'billing', 'administration']);
});

test('valid policy values: exact tiers, independent risks, a narrowing allowlist and retry', () => {
  const defaults = configure({});
  assert.equal(defaults.policy, defaultPolicy);
  const policy = configure({ exposure: 'opt-in,read-safe', risks: 'destructive,write', operations: 'files,system.health,principal.get', retry: '1' }).policy;
  assert.deepEqual(policy, { tiers: ['opt-in', 'read-safe'], risks: ['destructive', 'write'], operations: ['files', 'system.health', 'principal.get'], retry: true });
  assert(Object.isFrozen(policy) && Object.isFrozen(policy.tiers) && Object.isFrozen(policy.risks) && Object.isFrozen(policy.operations));
  // Each list names exactly what it enables: opt-in alone does not enable read-safe.
  assert.deepEqual(configure({ exposure: 'opt-in' }).policy, { tiers: ['opt-in'], risks: [], operations: undefined, retry: false });
  assert.deepEqual(configure({ risks: 'billing' }).policy, { tiers: ['read-safe'], risks: ['billing'], operations: undefined, retry: false });
  assert.deepEqual(configure({ retry: '1' }).policy, { tiers: ['read-safe'], risks: [], operations: undefined, retry: true });
  for (const tier of mcpTiers) assert.equal(configure({ exposure: tier }).diagnostic, undefined, tier);
  for (const risk of enableableRisks) assert.equal(configure({ risks: risk }).diagnostic, undefined, risk);
  assert.equal(configure({ exposure: mcpTiers.join(','), risks: enableableRisks.join(',') }).diagnostic, undefined);
  // Every catalog operation ID and every domain is an allowlist item, including
  // operations that are never operation tools (the file tools use theirs).
  const domains = [...new Set(Object.values(catalog).map((operation) => operation['x-filestor-domain']))];
  assert.equal(configure({ operations: [...Object.keys(catalog), ...domains].join(',') }).diagnostic, undefined);
  for (const item of ['files.content', 'files.upload', 'principal.get', 'admin', 'invitation']) assert.equal(configure({ operations: item }).diagnostic, undefined, item);
});

test('invalid policy values refuse startup, naming the variable but never the value', () => {
  const long = (item) => Array.from({ length: Math.ceil(maxEnvironmentValue / item.length) + 1 }, () => item).join(',');
  const lists = {
    FILESTOR_MCP_EXPOSURE: ['exposure', ['', ' ', ',', 'read-safe,', ',read-safe', 'read-safe,,opt-in', 'read-safe, opt-in', ' read-safe', 'read-safe ',
      'read-safe\n', 'read-safe;opt-in', 'read-safe,read-safe', 'READ-SAFE', 'Read-Safe', 'read_safe', 'readsafe', 'all', '*', 'none', 'default',
      ...restrictedTiers, 'read-safe,trusted-sdk', 'opt-in,browser-only', 'infrastructure,read-safe', sentinel, 'read-safe,' + sentinel,
      long('read-safe')]],
    FILESTOR_MCP_RISKS: ['risks', ['', ' ', ',', 'write,', 'write,,destructive', 'write, destructive', 'write ', 'write,write', 'WRITE', 'Write',
      'all', '*', 'none', 'read', ...restrictedRisks, 'write,secret-output', 'credential-input,write', 'billing,infrastructure', sentinel,
      'write,' + sentinel, long('write')]],
    FILESTOR_MCP_OPERATIONS: ['operations', ['', ' ', ',', 'files,', 'files,,notes', 'files, notes', 'files ', 'files,files',
      'system.health,system.health', 'FILES', 'Files', 'files.Delete', 'files.', '.files', 'files.*', '*', 'files.delete.x', 'system_health',
      'filestor_system_health', 'toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf', 'files.' + sentinel, sentinel,
      'system.health,' + sentinel, long('system.health')]],
    FILESTOR_MCP_RETRY: ['retry', ['', ' ', '0', '2', '01', '1 ', ' 1', '1\n', 'true', 'yes', 'on', 'TRUE', sentinel]],
  };
  for (const [name, [field, values]] of Object.entries(lists)) {
    for (const value of values) {
      for (const token of [undefined, 40]) {
        const result = configure({ [field]: value, apiTokenLength: token });
        assert.equal(result.diagnostic, 'MCP_CONFIG_INVALID ' + name + '\n', name + ' ' + JSON.stringify(value).slice(0, 60));
        assert.equal(result.mode, null);
        assert.deepEqual(result.policy, defaultPolicy);
        assert(!JSON.stringify(result).includes(sentinel));
      }
    }
  }
  // Section 4.1 order: the first invalid variable is named; a policy variable
  // without a base URL names the base URL; an invalid roots grammar is named last.
  const order = [
    [{ frontendOrigin: 'ftp://' + sentinel, exposure: sentinel }, 'FILESTOR_FRONTEND_ORIGIN'],
    [{ exposure: sentinel, risks: sentinel, operations: sentinel, retry: sentinel }, 'FILESTOR_MCP_EXPOSURE'],
    [{ risks: sentinel, operations: sentinel, retry: sentinel }, 'FILESTOR_MCP_RISKS'],
    [{ operations: sentinel, retry: sentinel, roots: sentinel }, 'FILESTOR_MCP_OPERATIONS'],
    [{ retry: sentinel, roots: sentinel }, 'FILESTOR_MCP_RETRY'],
    [{ exposure: 'opt-in', risks: 'write', operations: 'files', retry: '1', roots: '/' + sentinel + '/' }, 'FILESTOR_MCP_ROOTS'],
    [{ baseUrl: undefined, exposure: 'read-safe' }, 'FILESTOR_BASE_URL'],
    [{ baseUrl: undefined, retry: '1' }, 'FILESTOR_BASE_URL'],
  ];
  for (const [values, name] of order) {
    const result = configure(values);
    assert.equal(result.diagnostic, 'MCP_CONFIG_INVALID ' + name + '\n', name);
    assert(!JSON.stringify(result).includes(sentinel));
  }
  // An allowlist is validated against the catalog it is given, by own keys only.
  assert.equal(configure({ operations: 'synthetic.op' }, { 'synthetic.op': catalog['system.health'] }).diagnostic, undefined);
  assert.equal(configure({ operations: 'system.health' }, { 'synthetic.op': catalog['system.health'] }).diagnostic, 'MCP_CONFIG_INVALID FILESTOR_MCP_OPERATIONS\n');
  assert.equal(configure({ operations: 'system' }, Object.create({ 'system.health': catalog['system.health'] })).diagnostic,
    'MCP_CONFIG_INVALID FILESTOR_MCP_OPERATIONS\n');
  assert.throws(() => configure({ operations: 'system' }, { 'x.y': { ...catalog['system.health'], 'x-filestor-domain': 5 } }), /INVALID_METADATA/u);
});

const allowlists = [undefined, ['files'], ['auth', 'publish.getPublicPageBySlug', 'system.health'], ['notes.graph', 'files.delete', 'stripe', 'search'],
  ['principal.get', 'files.content', 'files.upload']];

test('the whole-catalog policy matrix equals the independent oracle, with and without a token and an allowlist', () => {
  const tierChoices = [undefined, ...subsets(mcpTiers).filter((subset) => subset.length > 0)];
  const riskChoices = [undefined, ...subsets(enableableRisks).filter((subset) => subset.length > 0)];
  let tables = 0, reports = 0;
  for (const source of [catalog, gated]) {
    for (const token of [undefined, 40]) {
      const everything = toolTable(source, inputSchemas, configure({ apiTokenLength: token, exposure: mcpTiers.join(','), risks: enableableRisks.join(',') }, source));
      for (const tiers of tierChoices) {
        for (const risks of riskChoices) {
          const unlisted = toolTable(source, inputSchemas, configure({ apiTokenLength: token, exposure: tiers?.join(','), risks: risks?.join(',') }, source));
          for (const allowlist of allowlists) {
            const configuration = configure({ apiTokenLength: token, exposure: tiers?.join(','), risks: risks?.join(','), operations: allowlist?.join(',') }, source);
            assert.equal(configuration.diagnostic, undefined);
            const table = toolTable(source, inputSchemas, configuration);
            const expected = oracle(source, { mode: token === undefined ? 'none' : 'apiToken', tiers: tiers ?? ['read-safe'], risks: risks ?? [], allowlist });
            assert.deepEqual(ids(table), expected, JSON.stringify([tiers, risks, allowlist, token]));
            tables += 1;
            // Never-enableable tiers and risks are never operation tools.
            for (const { operation } of table) {
              assert(mcpTiers.includes(operation['x-filestor-exposure']));
              assert(operation['x-filestor-risk'].every((risk) => enableableRisks.includes(risk)));
            }
            // The allowlist only narrows, and enabling more never removes a tool.
            assert(ids(table).every((id) => ids(unlisted).includes(id)));
            assert(ids(unlisted).every((id) => ids(everything).includes(id)));
            // The check report agrees with the table for every operation in the
            // configurations with no risk, every risk, or a single risk.
            if (risks === undefined || risks.length === 1 || risks.length === enableableRisks.length) {
              for (const id of Object.keys(source)) {
                const report = checkReport(id, source[id], configuration, table);
                const entry = table.find((item) => item.operationId === id);
                assert.equal(report.tool, entry?.name ?? null);
                const operation = source[id];
                assert.equal(report.exposureEnabled, (tiers ?? ['read-safe']).includes(operation['x-filestor-exposure']));
                assert.deepEqual(report.risksNotEnabled, operation['x-filestor-risk'].filter((risk) => !(risks ?? []).includes(risk)));
                assert.equal(report.allowlisted, allowlist === undefined || allowlist.includes(id) || allowlist.includes(operation['x-filestor-domain']));
                assert.equal(report.retryEnabled, false);
                reports += 1;
              }
            }
          }
        }
      }
    }
  }
  console.log(`policy matrix: ${tables} tool tables equal to the oracle; ${reports} check reports agree`);
});

test('section 5.3 counts through the environment, with and without a token, and before the release', () => {
  // [policy, without a token, with a token]. L1e.3: the two K/1a platform reads (opt-in, administration) are among the 83, SDK update PR 5 adds organization.setPlan (opt-in; write, billing, administration) Board I2a its fourteen read-sensitive reads I2b nine writes (eight opt-in write and the destructive image delete) and I2c ten management operations; the ae37e8a re-pin removes pause and resume from the 38 (36) and five from the 83 (78); custom states add Set default view to the 36 (37) and the layout read and its two writes to the 78 (81).
  const rows = [[{}, 5, 18], [{ exposure: 'read-safe,opt-in', risks: 'write' }, 9, 37],
    [{ exposure: mcpTiers.join(','), risks: enableableRisks.join(',') }, 10, 82]];
  for (const [values, publicOnly, released] of rows) {
    assert.equal(toolTable(catalog, inputSchemas, configure({ ...values, apiTokenLength: 40 })).length, released);
    // A released token-mapped operation never becomes an unauthenticated call.
    assert.equal(toolTable(catalog, inputSchemas, configure(values)).length, publicOnly);
    // Before the release (the synthetic gated catalog) a token admitted only the public operations.
    for (const token of [undefined, 40]) assert.equal(toolTable(gated, inputSchemas, configure({ ...values, apiTokenLength: token }, gated)).length, publicOnly);
  }
  const publicTable = ['auth.getConfig', 'auth.ok', 'auth.requestPasswordReset', 'publish.getPublicPageByDomain', 'publish.getPublicPageBySlug', 'setup.getStatus',
    'signup.sendVerification', 'stripe.getConfig', 'system.health'];
  assert.deepEqual(ids(toolTable(catalog, inputSchemas, configure({ exposure: 'read-safe,opt-in', risks: 'write' }))), publicTable);
  assert.deepEqual(ids(toolTable(catalog, inputSchemas, configure({ apiTokenLength: 40, exposure: 'read-safe,opt-in', risks: 'write' }))),
    [...publicTable, 'agents.list', 'files.create', 'files.info', 'files.list', 'files.listPage', 'files.listVersions', 'files.preview', 'files.undelete',
      'notes.graph', 'organization.getPlan', 'roots.bootstrap', 'roots.list', 'search.query', 'search.status', 'shares.listForPath', 'shares.listMine',
      // Board I2b: the eight opt-in write mutations; the image delete also needs destructive.
      'boardComments.create', 'boardComments.markAnswered', 'boardComments.update', 'boardIssues.archive', 'boardIssues.create', 'boardIssues.move',
      'boardIssues.restore', 'boardIssues.update',
      // Board I2c: the three opt-in write management operations; Hide also needs destructive.
      'boards.archive', 'boards.create', 'boards.restore',
      // Custom states: Set default view; Replace states also needs destructive (it removes states and moves their issues).
      'boards.setDefaultView'].sort());
  // Enabling write admits files.create but not files.delete, which also carries destructive.
  const writeOnly = ids(toolTable(catalog, inputSchemas, configure({ apiTokenLength: 40, exposure: 'opt-in', risks: 'write' })));
  assert(writeOnly.includes('files.create') && writeOnly.includes('files.undelete') && !writeOnly.includes('files.delete'));
  // Custom states: Set default view needs write; Replace states, which removes states and moves their issues, also destructive.
  assert(writeOnly.includes('boards.setDefaultView') && !writeOnly.includes('boards.replaceStates'));
  const layoutEdits = ids(toolTable(catalog, inputSchemas, configure({ apiTokenLength: 40, exposure: 'read-sensitive,opt-in', risks: 'write,destructive',
    operations: 'boards.getLayout,boards.replaceStates,boards.setDefaultView' })));
  assert.deepEqual(layoutEdits, ['boards.getLayout', 'boards.replaceStates', 'boards.setDefaultView']);
  // The layout read is read-sensitive: the default read-safe tier leaves it out.
  assert(!ids(toolTable(catalog, inputSchemas, configure({ apiTokenLength: 40 }))).includes('boards.getLayout'));
  // The design's file-edit example: write and destructive, narrowed by the allowlist.
  const edits = { exposure: 'read-safe,opt-in', risks: 'write,destructive', operations: 'files.listPage,files.info,files.create,files.updateText,files.rename' };
  assert.deepEqual(ids(toolTable(catalog, inputSchemas, configure({ ...edits, apiTokenLength: 40 }))),
    ['files.create', 'files.info', 'files.listPage', 'files.rename', 'files.updateText']);
  // Without a token the same policy lists none of them.
  assert.deepEqual(ids(toolTable(catalog, inputSchemas, configure(edits))), []);
});

test('check reports name the disabled tier, the risks not enabled, the allowlist and retry', () => {
  const report = (id, values, source = catalog) => {
    const configuration = configure(values, source);
    return checkReport(id, source[id], configuration, toolTable(source, inputSchemas, configuration));
  };
  const reset = report('auth.requestPasswordReset', { exposure: 'opt-in' });
  assert.deepEqual([reset.refusal, reset.exposureEnabled, reset.risksNotEnabled, reset.allowlisted], [{ code: 'RISK_NOT_ENABLED' }, true, ['write'], true]);
  const hiddenTier = report('auth.requestPasswordReset', { risks: 'write' });
  assert.deepEqual([hiddenTier.refusal, hiddenTier.exposureEnabled, hiddenTier.risksNotEnabled], [{ code: 'EXPOSURE_NOT_ENABLED' }, false, []]);
  const listed = report('publish.getPublicPageBySlug', { exposure: 'opt-in', risks: 'write', operations: 'auth' });
  assert.deepEqual([listed.refusal, listed.allowlisted, listed.tool], [{ code: 'NOT_IN_ALLOWLIST' }, false, null]);
  const admitted = report('publish.getPublicPageBySlug', { exposure: 'opt-in', risks: 'write', operations: 'publish' });
  assert.deepEqual([admitted.admission, admitted.tool, admitted.refusal, admitted.allowlisted], ['admitted', 'filestor_publish_getPublicPageBySlug', null, true]);
  const destructive = report('files.delete', { apiTokenLength: 40, exposure: 'opt-in', risks: 'write' });
  assert.deepEqual([destructive.refusal, destructive.risksNotEnabled], [{ code: 'RISK_NOT_ENABLED' }, ['destructive']]);
  // Every gate passed: with a token the released operation is admitted; without one it is API_TOKEN_REQUIRED.
  const deletes = report('files.delete', { apiTokenLength: 40, exposure: 'opt-in', risks: 'write,destructive' });
  assert.deepEqual([deletes.admission, deletes.tool, deletes.tokenReleaseGated], ['admitted', 'filestor_files_delete', false]);
  assert.deepEqual(report('files.delete', { exposure: 'opt-in', risks: 'write,destructive' }).refusal, { code: 'API_TOKEN_REQUIRED', tokenConfigured: false });
  const legacy = report('files.delete', { apiTokenLength: 40, exposure: 'opt-in', risks: 'write,destructive' }, gated);
  assert.deepEqual([legacy.refusal, legacy.tokenReleaseGated], [{ code: 'API_TOKEN_RELEASE_GATED', tokenConfigured: true }, true]);
  // A never-enableable risk is always listed as not enabled. Since L1e.3 the K/1b release delete is
  // trusted-sdk, so its restricted tier is the first refusal and its three never-enableable risks are listed.
  const infrastructure = report('agentReleases.delete', { exposure: 'opt-in', risks: enableableRisks.join(',') });
  assert.deepEqual([infrastructure.refusal, infrastructure.risksNotEnabled], [{ code: 'EXPOSURE_RESTRICTED' }, ['infrastructure', 'credential-input', 'secret-output']]);
  // A restricted tier is refused before the allowlist, which may still name it.
  const principal = report('principal.get', { exposure: mcpTiers.join(','), risks: enableableRisks.join(','), operations: 'principal.get' });
  assert.deepEqual([principal.refusal, principal.allowlisted, principal.exposureEnabled], [{ code: 'EXPOSURE_RESTRICTED' }, true, false]);
  // Retry applies only to retry-safe operations, and only when the operator enabled it.
  assert.equal(report('system.health', { retry: '1' }).retryEnabled, true);
  assert.equal(report('system.health', {}).retryEnabled, false);
  assert.equal(report('auth.requestPasswordReset', { exposure: 'opt-in', risks: 'write', retry: '1' }).retryEnabled, false);
  // Values never appear in a report.
  const front = configure({ frontendOrigin: 'https://' + sentinel.toLowerCase() + '.example', exposure: 'opt-in', risks: 'write', operations: 'auth' });
  const table = toolTable(catalog, inputSchemas, front);
  for (const id of Object.keys(catalog)) {
    const result = callCheck({ operationId: id }, catalog, front, table);
    assert.equal(result.isError, undefined);
    assert(!JSON.stringify(result).includes(sentinel.toLowerCase()) && !JSON.stringify(result).includes(base));
  }
});

test('write annotations: readOnlyHint false for write, destructiveHint for destructive, idempotentHint for retry safety', () => {
  const configuration = configure({ apiTokenLength: 40, exposure: mcpTiers.join(','), risks: enableableRisks.join(',') });
  const table = toolTable(catalog, inputSchemas, configuration);
  const annotations = (id) => operationAnnotations(table.find((entry) => entry.operationId === id));
  assert.deepEqual(annotations('files.delete'), { title: 'files.delete', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(annotations('files.create'), { title: 'files.create', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(annotations('publish.getPublicPageBySlug'), { title: 'publish.getPublicPageBySlug', readOnlyHint: false, destructiveHint: false,
    idempotentHint: false, openWorldHint: true });
  assert.deepEqual(annotations('notes.graph'), { title: 'notes.graph', readOnlyHint: true, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(annotations('files.listPage'), { title: 'files.listPage', readOnlyHint: true, idempotentHint: true, openWorldHint: true });
  for (const entry of table) {
    const risks = entry.operation['x-filestor-risk'];
    const value = operationAnnotations(entry);
    assert.equal(value.readOnlyHint, !risks.includes('write'));
    assert.equal(value.destructiveHint, risks.includes('write') ? risks.includes('destructive') : undefined);
    assert.equal(value.idempotentHint, entry.operation['x-filestor-retry-safe'] === true);
  }
  // A.5: tools/list with a token and every enableable tier and risk.
  const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: toolList(catalog, table, configuration) } }) + '\n');
  assert.equal(table.length, 82);
  assert(bytes < 512 * 1024, String(bytes));
  console.log(`tools/list with a token and every enableable tier and risk: ${bytes} bytes, ${table.length} operation tools`);
});

/** A fake client recording its calls; `answer(operationId, input, options)` returns or throws. */
function fakeClient(answer) {
  const calls = [];
  return { calls, call: async (operationId, input, options) => { calls.push({ operationId, input, options }); return answer(operationId, input, options); } };
}
const entryOf = (source, configuration, id) => toolTable(source, inputSchemas, configuration).find((entry) => entry.operationId === id);

test('retry: the client default policy for retry-safe operations only, and only when the operator enabled it', async () => {
  const everything = { exposure: mcpTiers.join(','), risks: enableableRisks.join(',') };
  for (const [values, expected] of [[{ ...everything, retry: '1' }, {}], [everything, false]]) {
    const configuration = configure(values);
    const client = fakeClient(() => ({ kind: 'data', status: 200, data: {}, headers: {} }));
    const execute = createExecutor(client, configuration);
    await execute(entryOf(catalog, configuration, 'system.health'), {}, signal);
    await execute(entryOf(catalog, configuration, 'auth.requestPasswordReset'), { body: { email: 'a@example.com' } }, signal);
    assert.deepEqual(client.calls.map((call) => call.options.retry), [expected, false]);
    assert(client.calls.every((call) => call.options.signal === signal && Object.keys(call.options).length === 2));
  }
});

test('retry through the real client: a 503 is retried once for a retry-safe tool, never for any other', async () => {
  for (const retry of ['1', undefined]) {
    const configuration = configure({ exposure: 'read-safe,opt-in', risks: 'write', retry });
    const requests = [];
    const fetch = async (url, init) => {
      requests.push({ url: String(url), method: init.method });
      if (requests.length % 2 === 1) return new Response('{}', { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
      const path = new URL(String(url)).pathname;
      const body = path === '/api/health' ? { status: 'ok' } : { status: true, message: 'If this email exists in our system, check your email for the reset link' };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const client = createClient({ baseUrl: base, auth: { mode: 'none' }, fetch });
    const execute = createExecutor(client, configuration);
    const health = await execute(entryOf(catalog, configuration, 'system.health'), {}, signal);
    if (retry === '1') {
      assert.equal(health.isError, undefined, JSON.stringify(health));
      assert.equal(requests.length, 2);
    } else {
      assert.equal(health.structuredContent.error.status, 503);
      assert.equal(requests.length, 1);
    }
    requests.length = 0;
    const reset = await execute(entryOf(catalog, configuration, 'auth.requestPasswordReset'), { body: { email: 'user@example.com' } }, signal);
    assert.equal(reset.isError, true);
    assert.deepEqual([reset.structuredContent.error.code, reset.structuredContent.error.status], ['HTTP', 503]);
    assert.equal(requests.length, 1);
  }
});

test('files.bulkDelete: a partial failure is a successful result carrying partialFailure, with every entry kept', async () => {
  const configuration = configure({ apiTokenLength: 40, exposure: 'opt-in', risks: 'write,destructive' });
  const entry = entryOf(catalog, configuration, 'files.bulkDelete');
  assert(entry !== undefined);
  const paths = ['/a.md', '/b.md'];
  const ok = (path) => ({ path, ok: true });
  const failed = (path) => ({ path, ok: false, error: 'Delete failed' });
  const cases = [
    [[ok('/a.md'), ok('/b.md')], false],
    [[ok('/a.md'), failed('/b.md')], true],
    [[failed('/a.md'), failed('/b.md')], true],
    [[ok('/a.md')], true],
    [[ok('/b.md'), ok('/a.md')], true],
    [[ok('/a.md'), ok('/b.md'), ok('/c.md')], true],
    [[], true],
  ];
  for (const [results, expected] of cases) {
    const data = { results };
    const client = fakeClient(() => ({ kind: 'data', status: 200, data, headers: {} }));
    const result = await createExecutor(client, configuration)(entry, { body: { paths } }, signal);
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.deepEqual(Object.keys(result.structuredContent), envelopeKeys);
    assert.equal(result.structuredContent.partialFailure, expected, JSON.stringify(results));
    assert.deepEqual(result.structuredContent.result.data, { results });
    assert.equal(result.structuredContent.outcome, null);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.deepEqual(client.calls[0].input, { body: { paths } });
  }
  // Results the rule cannot apply to fail closed as performed, never as a retryable error.
  for (const [input, value] of [
    [{ body: { paths } }, { kind: 'redirect', status: 302, headers: {} }],
    [{ body: { paths } }, { kind: 'data', status: 200, data: null, headers: {} }],
    [{ body: {} }, { kind: 'data', status: 200, data: { results: [] }, headers: {} }],
    [{}, { kind: 'data', status: 200, data: { results: [] }, headers: {} }],
    [{ body: { paths: [, '/b.md'] } }, { kind: 'data', status: 200, data: { results: [] }, headers: {} }],
  ]) {
    const result = await createExecutor(fakeClient(() => value), configuration)(entry, input, signal);
    assert.deepEqual(result.structuredContent, { version: 1, error: { code: 'INTERNAL', class: 'internal', operationId: 'files.bulkDelete', performed: true,
      outcomeUnknown: false } }, JSON.stringify(input));
  }
  // Every other operation reports null.
  const health = entryOf(catalog, configure({}), 'system.health');
  assert.equal(partialFailure(health, {}, { kind: 'data', status: 200, data: { results: [{ ok: false }] }, headers: {} }), null);
});

test('accepted work and outcomes are successful results', async () => {
  const front = 'https://app.filestor.example';
  const configuration = configure({ apiTokenLength: 40, exposure: 'opt-in', risks: 'write,administration,billing', frontendOrigin: front });
  const reindex = await createExecutor(fakeClient(() => ({ kind: 'data', status: 202, data: { ok: true, accepted: true, alreadyRunning: false }, headers: {} })),
    configuration)(entryOf(catalog, configuration, 'search.reindex'), { body: { rootId: 'r1' } }, signal);
  assert.equal(reindex.isError, undefined);
  assert.deepEqual([reindex.structuredContent.result.status, reindex.structuredContent.partialFailure, reindex.structuredContent.outcome], [202, null, null]);
  const declared = catalog['stripe.reactivateSubscription']['x-filestor-outcomes'][0];
  const reactivate = await createExecutor(fakeClient(() => ({ kind: 'data', status: 200, data: { ok: true, plan: 'team', requiresCheckout: true }, headers: {},
    outcome: { kind: declared.kind, reason: declared.reason } })), configuration)(entryOf(catalog, configuration, 'stripe.reactivateSubscription'), {}, signal);
  assert.equal(reactivate.isError, undefined);
  assert.deepEqual(reactivate.structuredContent.outcome, { kind: 'user-action-required', reason: 'checkout-required', message: declared.message,
    continuationOrigin: front });
});
