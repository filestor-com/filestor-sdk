import assert from 'node:assert/strict';
import test from 'node:test';
import { operationCatalog as catalog, operationInputSchemas as inputSchemas } from '@filestor/sdk/contract';
import {
  connectClient, discoveryNote, executionEnvelope, executionEnvironment, executionError, initialize, lines, loopback, policyBodies, policyOperation, policySmoke,
  portSentinel, publicReads, raw, respondPolicy, tokenSentinel, toolNameOf, validToken,
} from './protocol-helper.mjs';
import { releasedPackage } from './released-package.mjs';

// End-to-end runs of the operator exposure policy through the real stdio
// server with the official MCP client, against a loopback node:http fixture
// under a sticky sentinel that admits only the fixture's port
// (docs/design/mcp-execution.md sections 5, 7.3, 10 and 14). No live account
// or service is used.
const personal = 'synthetic-mcp-personal-sentinel';
const argumentSentinel = 'synthetic-MCP-POLICY-ARGUMENT-SENTINEL';
const frontendOrigin = 'https://app.filestor.example';
const fixed = ['filestor_operations_list', 'filestor_operations_describe', 'filestor_operations_check'];
const everyTier = 'read-safe,read-sensitive,opt-in';
const everyRisk = 'write,destructive,public-sharing,access-control,billing,administration';

async function withFixture(respond, body) {
  const fixture = await loopback(respond);
  const { file, cleanup } = await portSentinel(fixture.port);
  try {
    const env = (values = {}) => executionEnvironment({ FILESTOR_BASE_URL: fixture.baseUrl, FILESTOR_ALLOW_LOCALHOST_HTTP: '1', ...values });
    return await body({ fixture, preload: file, env });
  } finally {
    await fixture.close(); await cleanup();
  }
}
async function session(env, preload, body, entry) {
  const connected = await connectClient(env, preload, entry);
  let settled;
  try {
    await body(connected.client);
  } finally {
    settled = await connected.close();
  }
  assert.deepEqual(settled, { code: 0, signal: null }, connected.stderr());
  assert.equal(connected.stderr(), '');
}
const noSentinels = (value) => {
  const text = JSON.stringify(value);
  for (const item of [tokenSentinel, personal, argumentSentinel]) assert(!text.includes(item), text.slice(0, 300));
};
const check = async (client, operationId) => (await client.callTool({ name: 'filestor_operations_check', arguments: { operationId } })).structuredContent;

/** The public operations outside the default tier and their calls. */
const optInCalls = [
  ['auth.isUsernameAvailable', { body: { username: personal } }, 'POST', '/api/auth/is-username-available', { username: personal }],
  ['auth.requestPasswordReset', { body: { email: personal + '@example.com' } }, 'POST', '/api/auth/request-password-reset', { email: personal + '@example.com' }],
  ['publish.getPublicPageByDomain', { path: { domain: 'notes.example.com', note: 'Welcome' } }, 'GET', '/api/publish/by-domain/notes.example.com/Welcome', undefined],
  ['publish.getPublicPageBySlug', { path: { slug: 'team', note: 'Welcome' } }, 'GET', '/api/publish/by-slug/team/Welcome', undefined],
  ['signup.sendVerification', { body: { email: personal + '@example.com', name: personal } }, 'POST', '/api/signup/send-verification',
    { email: personal + '@example.com', name: personal }],
];

/** The released token-mapped operations every tier with `write` admits with a token (typed-client section 15.5). */
// Board I2a: the thirteen read-sensitive boards:read reads with the layout (the image download is trusted-sdk).
const boardReads = ['boardAssets.get', 'boardComments.get', 'boardComments.list', 'boardIssues.get', 'boardIssues.list', 'boardIssues.listActivity',
  'boardPullRequests.list', 'boards.get', 'boards.getLayout', 'boards.getWorkSummary', 'boards.list', 'boards.listActivity', 'boards.listAssignees'];
// Board I2b: the eight opt-in write mutations (the image delete is also destructive; the upload is trusted-sdk).
const boardWrites = ['boardComments.create', 'boardComments.markAnswered', 'boardComments.update', 'boardIssues.archive', 'boardIssues.create', 'boardIssues.move',
  'boardIssues.restore', 'boardIssues.update'];
// Board I2c: the three opt-in write and three read-sensitive management operations (Hide is also destructive),
// and custom states' opt-in write Set default view (Replace states is also destructive).
const boardManage = ['boardGitHub.getBinding', 'boardGitHub.listBindings', 'boardGitHub.previewImport',
  'boards.archive', 'boards.create', 'boards.restore', 'boards.setDefaultView'];
const releasedWithWrite = ['agents.list', 'files.create', 'files.info', 'files.list', 'files.listPage', 'files.listVersions', 'files.preview',
  'files.undelete', 'notes.graph', 'organization.getPlan', 'roots.bootstrap', 'roots.list', 'search.query', 'search.status', 'shares.listForPath',
  'shares.listMine'];

test('the public opt-in and read-sensitive operations run end to end once each, with write annotations and no credential', async () => {
  await withFixture(respondPolicy(), async ({ fixture, preload, env }) => {
    // The token is outside the server's grammar: a public operation never calls the provider, so it still runs.
    for (const token of [undefined, tokenSentinel]) {
      const values = { FILESTOR_MCP_EXPOSURE: everyTier, FILESTOR_MCP_RISKS: 'write', FILESTOR_FRONTEND_ORIGIN: frontendOrigin,
        ...(token === undefined ? {} : { FILESTOR_API_TOKEN: token }) };
      await session(env(values), preload, async (client) => {
        const { tools } = await client.listTools();
        // Ten public operations without a token; with one, also the sixteen released token-mapped ones, the thirteen read-sensitive Board reads, the eight Board writes and seven Board management operations and Team Context (55).
        const admitted = [...publicReads, ...optInCalls.map(([id]) => id), ...(token === undefined ? [] : [...releasedWithWrite, 'agentContext.listTeam', ...boardReads, ...boardWrites, ...boardManage])].sort();
        assert.equal(admitted.length, token === undefined ? 10 : 55);
        // With a token every Board read is admitted, so the Board work-context tool is listed after the fixed tools (board-agent-workflow.md section 3).
        assert.deepEqual(tools.map((tool) => tool.name), [...fixed, ...(token === undefined ? [] : ['filestor_board_work_context']), ...admitted.map(toolNameOf)]);
        for (const [id] of optInCalls) {
          const tool = tools.find((item) => item.name === toolNameOf(id));
          const write = catalog[id]['x-filestor-risk'].includes('write');
          assert.deepEqual(tool.annotations, { title: id, readOnlyHint: !write, ...(write ? { destructiveHint: false } : {}), idempotentHint: false, openWorldHint: true });
          assert.deepEqual(tool.inputSchema, JSON.parse(JSON.stringify(inputSchemas[id])));
          assert(tool.description.includes('Not retry-safe') && tool.description.includes('untrusted'));
          assert(tool.description.includes(write ? 'Risk: write.' : 'Risk: none.'));
        }
        for (const [id, args, method, url, body] of optInCalls) {
          const before = fixture.requests.length;
          const result = executionEnvelope(await client.callTool({ name: toolNameOf(id), arguments: args }));
          assert.deepEqual(result, { version: 1, operationId: id, mode: token === undefined ? 'none' : 'apiToken', contentTrust: 'untrusted',
            result: { kind: 'data', status: 200, data: policyBodies[id], headers: {} }, outcome: null, partialFailure: null, projection: { omitted: [] } });
          assert.equal(fixture.requests.length, before + 1, id);
          const request = fixture.requests.at(-1);
          assert.deepEqual([request.method, request.url], [method, url]);
          assert.deepEqual(body === undefined ? request.body : JSON.parse(request.body), body ?? '');
          assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined);
          // The frontend Origin goes only to a `none`-mode client, and only on non-GET requests.
          assert.equal(request.headers.origin, token === undefined && method !== 'GET' ? frontendOrigin : undefined);
          assert(!JSON.stringify(request.rawHeaders).includes(tokenSentinel));
          // Personal-data inputs are accepted as arguments but never echoed.
          noSentinels(result);
        }
      });
    }
  });
});

test('policy enforcement: hidden tiers, risks and allowlisted-out operations are unknown tools with no fetch, and the check tool names why', async () => {
  await withFixture(respondPolicy(), async ({ fixture, preload, env }) => {
    // opt-in alone, no risk: every public opt-in operation carries write.
    await session(env({ FILESTOR_MCP_EXPOSURE: 'opt-in' }), preload, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), fixed);
      for (const name of ['filestor_auth_requestPasswordReset', 'filestor_system_health', 'filestor_auth_isUsernameAvailable']) {
        const result = await client.callTool({ name, arguments: { body: { email: argumentSentinel } } });
        assert.deepEqual(result.structuredContent, { version: 1, executionSupported: false, executionNote: discoveryNote, coverage: 'bundled-contract-only', error: { code: 'UNKNOWN_TOOL' } });
        noSentinels(result);
      }
      const reset = await check(client, 'auth.requestPasswordReset');
      assert.deepEqual([reset.refusal, reset.exposureEnabled, reset.risksNotEnabled], [{ code: 'RISK_NOT_ENABLED' }, true, ['write']]);
      const health = await check(client, 'system.health');
      assert.deepEqual([health.refusal, health.exposureEnabled], [{ code: 'EXPOSURE_NOT_ENABLED' }, false]);
    });
    // Every tier with write, narrowed to the auth domain and one operation.
    await session(env({ FILESTOR_MCP_EXPOSURE: everyTier, FILESTOR_MCP_RISKS: 'write', FILESTOR_MCP_OPERATIONS: 'auth,system.health' }), preload, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name),
        [...fixed, ...['auth.getConfig', 'auth.isUsernameAvailable', 'auth.ok', 'auth.requestPasswordReset', 'system.health'].map(toolNameOf)]);
      const hidden = await client.callTool({ name: 'filestor_publish_getPublicPageBySlug', arguments: { path: { slug: 'team', note: 'Welcome' } } });
      assert.equal(hidden.structuredContent.error.code, 'UNKNOWN_TOOL');
      const slug = await check(client, 'publish.getPublicPageBySlug');
      assert.deepEqual([slug.refusal, slug.allowlisted, slug.tool], [{ code: 'NOT_IN_ALLOWLIST' }, false, null]);
      // Never-enableable tiers and risks stay refused whatever the allowlist names.
      assert.deepEqual((await check(client, 'auth.signInEmail')).refusal, { code: 'EXPOSURE_RESTRICTED' });
      // Discovery still describes every operation.
      const list = await client.callTool({ name: 'filestor_operations_list', arguments: {} });
      assert.equal(list.structuredContent.operations.length, 231);
      for (const id of Object.keys(catalog)) {
        const report = await check(client, id);
        assert.equal(report.allowlisted, id === 'system.health' || catalog[id]['x-filestor-domain'] === 'auth', id);
      }
    });
    assert.equal(fixture.requests.length, 0);
  });
});

/** Answers 503 with `Retry-After: 0` to every odd request for each path and the policy fixture otherwise. */
const flaky = () => {
  const counts = new Map();
  const answer = respondPolicy();
  return (request, response, record) => {
    const count = (counts.get(request.url) ?? 0) + 1;
    counts.set(request.url, count);
    if (count % 2 === 1) {
      response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
      response.end('{}');
      return;
    }
    answer(request, response, record);
  };
};

test('FILESTOR_MCP_RETRY=1 retries a retry-safe tool once after a 503; other tools and an unset retry dispatch once', async () => {
  for (const retry of ['1', undefined]) {
    await withFixture(flaky(), async ({ fixture, preload, env }) => {
      const values = { FILESTOR_MCP_EXPOSURE: 'read-safe,opt-in', FILESTOR_MCP_RISKS: 'write', ...(retry === undefined ? {} : { FILESTOR_MCP_RETRY: retry }) };
      await session(env(values), preload, async (client) => {
        const health = await client.callTool({ name: 'filestor_system_health' });
        if (retry === '1') {
          assert.equal(executionEnvelope(health).result.data.status, 'ok');
          assert.equal(fixture.requests.length, 2);
        } else {
          assert.deepEqual([executionError(health).code, executionError(health).status], ['HTTP', 503]);
          assert.equal(fixture.requests.length, 1);
        }
        const report = await check(client, 'system.health');
        assert.equal(report.retryEnabled, retry === '1');
        // A non-retry-safe mutation is dispatched once, whatever the configuration.
        const before = fixture.requests.length;
        const reset = executionError(await client.callTool({ name: 'filestor_auth_requestPasswordReset', arguments: { body: { email: 'user@example.com' } } }));
        assert.deepEqual([reset.code, reset.status], ['HTTP', 503]);
        assert.equal(fixture.requests.length, before + 1);
        assert.equal((await check(client, 'auth.requestPasswordReset')).retryEnabled, false);
      });
    });
  }
});

test('invalid or never-enableable policy values refuse startup, naming the variable but never the value', async () => {
  await withFixture(respondPolicy(), async ({ fixture, preload, env }) => {
    const cases = [
      ...['trusted-sdk', 'browser-only', 'infrastructure', 'read-safe,trusted-sdk', 'read-safe, opt-in', 'read-safe,read-safe', '', 'READ-SAFE',
        argumentSentinel].map((value) => [{ FILESTOR_MCP_EXPOSURE: value }, 'FILESTOR_MCP_EXPOSURE']),
      ...['credential-input', 'secret-output', 'infrastructure', 'write,secret-output', 'write,', 'none', argumentSentinel]
        .map((value) => [{ FILESTOR_MCP_RISKS: value }, 'FILESTOR_MCP_RISKS']),
      ...['files.' + argumentSentinel, 'toString', '__proto__', 'files,files', '*', ''].map((value) => [{ FILESTOR_MCP_OPERATIONS: value }, 'FILESTOR_MCP_OPERATIONS']),
      ...['0', 'true', ' 1', argumentSentinel].map((value) => [{ FILESTOR_MCP_RETRY: value }, 'FILESTOR_MCP_RETRY']),
      [{ FILESTOR_MCP_EXPOSURE: 'opt-in', FILESTOR_MCP_RISKS: 'write', FILESTOR_MCP_ROOTS: '/' + argumentSentinel }, 'FILESTOR_MCP_ROOTS'],
    ];
    for (const [values, name] of cases) {
      const result = await raw(lines(initialize), { preload, env: env(values) });
      assert.deepEqual([result.code, result.signal, result.stdout, result.stderr], [1, null, '', 'MCP_CONFIG_INVALID ' + name + '\n'], JSON.stringify(values));
    }
    // A policy variable without a base URL names the base URL.
    const missing = await raw(lines(initialize), { preload, env: executionEnvironment({ FILESTOR_MCP_EXPOSURE: 'opt-in' }) });
    assert.deepEqual([missing.code, missing.stdout, missing.stderr], [1, '', 'MCP_CONFIG_INVALID FILESTOR_BASE_URL\n']);
    assert.equal(fixture.requests.length, 0);
  });
});

test('the installed-package policy smoke passes against the source binary', () => policySmoke());

test('the real released package: a destructive token tool sends the bearer token once and keeps the partial failure', async () => {
  await withFixture(respondPolicy(['/b.md']), async ({ fixture, preload, env }) => {
    const values = { FILESTOR_MCP_EXPOSURE: 'opt-in', FILESTOR_MCP_RISKS: 'write,destructive', FILESTOR_MCP_OPERATIONS: 'files.bulkDelete', FILESTOR_MCP_RETRY: '1' };
    await session(env({ ...values, FILESTOR_API_TOKEN: validToken }), preload, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), [...fixed, 'filestor_files_bulkDelete']);
      const envelope = executionEnvelope(await client.callTool({ name: 'filestor_files_bulkDelete', arguments: { body: { paths: ['/a.md', '/b.md'] } } }));
      assert.deepEqual([envelope.mode, envelope.partialFailure, envelope.result.data], ['apiToken', true,
        { results: [{ path: '/a.md', ok: true }, { path: '/b.md', ok: false, error: 'Delete failed' }] }]);
      // A mutation is dispatched once, with exactly the operator's bearer token and no cookie.
      assert.equal(fixture.requests.length, 1);
      const [request] = fixture.requests;
      assert.deepEqual([request.method, request.url, request.headers.authorization, request.headers.cookie], ['POST', '/api/files/bulk-delete',
        'Bearer ' + validToken, undefined]);
      assert(!JSON.stringify(envelope).includes(validToken));
    });
    // Without a token the released mutation is not a tool and is never an unauthenticated call.
    await session(env(values), preload, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), fixed);
      const hidden = await client.callTool({ name: 'filestor_files_bulkDelete', arguments: { body: { paths: ['/a.md'] } } });
      assert.equal(hidden.structuredContent.error.code, 'UNKNOWN_TOOL');
      assert.deepEqual((await check(client, 'files.bulkDelete')).refusal, { code: 'API_TOKEN_REQUIRED', tokenConfigured: false });
    });
    assert.equal(fixture.requests.length, 1);
  });
});

test('credential-free synthetic catalog: destructive annotations, the bulk-delete partial failure, outcomes and accepted work', async () => {
  const released = await releasedPackage();
  try {
    await withFixture(respondPolicy(['/b.md']), async ({ fixture, preload, env }) => {
      // write and destructive with a token: the released file mutations are tools.
      await session(env({ FILESTOR_API_TOKEN: tokenSentinel, FILESTOR_MCP_EXPOSURE: 'read-safe,opt-in', FILESTOR_MCP_RISKS: 'write,destructive' }), preload,
        async (client) => {
          const { tools } = await client.listTools();
          const names = tools.map((tool) => tool.name);
          for (const id of ['files.bulkDelete', 'files.create', 'files.delete', 'files.listPage']) assert(names.includes(toolNameOf(id)), id);
          assert(!names.includes('filestor_search_reindex') && !names.includes('filestor_stripe_reactivateSubscription'));
          const annotations = (id) => tools.find((tool) => tool.name === toolNameOf(id)).annotations;
          assert.deepEqual(annotations('files.bulkDelete'), { title: 'files.bulkDelete', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
          assert.deepEqual(annotations('files.delete'), { title: 'files.delete', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
          assert.deepEqual(annotations('files.create'), { title: 'files.create', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
          assert.deepEqual(annotations('files.listPage'), { title: 'files.listPage', readOnlyHint: true, idempotentHint: true, openWorldHint: true });
          for (const [paths, partialFailure, results] of [
            [['/a.md', '/b.md'], true, [{ path: '/a.md', ok: true }, { path: '/b.md', ok: false, error: 'Delete failed' }]],
            [['/a.md', '/c.md'], false, [{ path: '/a.md', ok: true }, { path: '/c.md', ok: true }]],
          ]) {
            const before = fixture.requests.length;
            const result = await client.callTool({ name: 'filestor_files_bulkDelete', arguments: { body: { paths } } });
            // A performed destructive call is never an error result (decision D15).
            const envelope = executionEnvelope(result);
            assert.deepEqual([envelope.partialFailure, envelope.outcome, envelope.result], [partialFailure, null,
              { kind: 'data', status: 200, data: { results }, headers: {} }]);
            assert.equal(fixture.requests.length, before + 1);
            const request = fixture.requests.at(-1);
            assert.deepEqual([request.method, request.url, JSON.parse(request.body)], ['POST', '/api/files/bulk-delete', { paths }]);
            assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined);
            noSentinels(result);
          }
        }, released.bin);
      // write alone: the destructive operations are hidden, with no fetch.
      await session(env({ FILESTOR_MCP_EXPOSURE: 'opt-in', FILESTOR_MCP_RISKS: 'write' }), preload, async (client) => {
        const before = fixture.requests.length;
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        assert(names.includes('filestor_files_create') && !names.includes('filestor_files_bulkDelete') && !names.includes('filestor_files_delete'));
        const hidden = await client.callTool({ name: 'filestor_files_bulkDelete', arguments: { body: { paths: ['/a.md'] } } });
        assert.equal(hidden.structuredContent.error.code, 'UNKNOWN_TOOL');
        const report = await check(client, 'files.bulkDelete');
        assert.deepEqual([report.refusal, report.risksNotEnabled, report.tokenReleaseGated], [{ code: 'RISK_NOT_ENABLED' }, ['destructive'], false]);
        assert.equal(fixture.requests.length, before);
      }, released.bin);
      // Billing and administration: an outcome and accepted work are successful results.
      await session(env({ FILESTOR_MCP_EXPOSURE: 'opt-in', FILESTOR_MCP_RISKS: 'write,billing,administration', FILESTOR_FRONTEND_ORIGIN: frontendOrigin }),
        preload, async (client) => {
          const reactivate = executionEnvelope(await client.callTool({ name: 'filestor_stripe_reactivateSubscription' }));
          const declared = catalog['stripe.reactivateSubscription']['x-filestor-outcomes'][0];
          assert.deepEqual(reactivate.outcome, { kind: 'user-action-required', reason: 'checkout-required', message: declared.message,
            continuationOrigin: frontendOrigin });
          assert.deepEqual(reactivate.result.data, policyBodies['stripe.reactivateSubscription']);
          const reindex = executionEnvelope(await client.callTool({ name: 'filestor_search_reindex', arguments: { body: { rootId: 'root-1' } } }));
          assert.deepEqual([reindex.result.status, reindex.result.data, reindex.outcome, reindex.partialFailure], [202, policyBodies['search.reindex'], null, null]);
          assert.deepEqual(fixture.requests.slice(-2).map(policyOperation), ['stripe.reactivateSubscription', 'search.reindex']);
        }, released.bin);
      // Every enableable tier and risk: the released tools and the public ones, and no more.
      await session(env({ FILESTOR_MCP_EXPOSURE: everyTier, FILESTOR_MCP_RISKS: everyRisk, FILESTOR_MCP_OPERATIONS: 'files,search,stripe' }), preload,
        async (client) => {
          assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), [...fixed,
            ...['files.bulkDelete', 'files.create', 'files.delete', 'files.listPage', 'search.reindex', 'stripe.getConfig', 'stripe.reactivateSubscription']
              .map(toolNameOf)]);
        }, released.bin);
    });
  } finally {
    await released.cleanup();
  }
});
