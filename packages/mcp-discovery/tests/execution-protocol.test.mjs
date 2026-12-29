import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { operationCatalog as catalog, operationInputSchemas as inputSchemas } from '@filestor/sdk/contract';
import {
  connectClient, discoveryNote, defaultTokenTools, executionEnvelope, executionEnvironment, executionError, executionSmoke, initialize, initialized, lines, loopback,
  portSentinel, publicBodies, publicPaths, publicReads, raw, respondPublic, tokenSentinel, toolNameOf, validToken,
} from './protocol-helper.mjs';

// End-to-end execution through the real stdio server with the official MCP
// client, against a loopback node:http fixture under a sticky sentinel that
// admits only the fixture's port (docs/design/mcp-execution.md section 14).
// No live account or service is used.
const argumentSentinel = 'synthetic-MCP-ARGUMENT-SENTINEL-do-not-reflect';
const frontendOrigin = 'https://app.filestor.example';

/** Runs `body` with a fresh fixture, its port sentinel and an environment builder. */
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
/** Connects, runs `body` and asserts a clean exit with empty stderr and no sentinel. */
async function session(env, preload, body) {
  const connected = await connectClient(env, preload);
  let settled;
  try {
    await body(connected.client);
  } finally {
    settled = await connected.close();
  }
  assert.deepEqual(settled, { code: 0, signal: null }, connected.stderr());
  assert.equal(connected.stderr(), '');
}
const waitFor = async (predicate, message) => {
  const end = Date.now() + 5000;
  while (!predicate()) { assert(Date.now() < end, message); await new Promise((resolve) => setTimeout(resolve, 10)); }
};
const noSentinels = (value) => {
  const text = JSON.stringify(value);
  assert(!text.includes(tokenSentinel) && !text.includes(argumentSentinel) && !text.includes(validToken), text.slice(0, 300));
};

test('the five public reads run once each, with no credential, cookie or Origin, with and without a token', async () => {
  await withFixture(respondPublic, async ({ fixture, preload, env }) => {
    for (const token of [undefined, tokenSentinel]) {
      const values = token === undefined ? { FILESTOR_FRONTEND_ORIGIN: frontendOrigin } : { FILESTOR_API_TOKEN: token, FILESTOR_FRONTEND_ORIGIN: frontendOrigin };
      await session(env(values), preload, async (client) => {
        for (const id of [...publicReads, ...publicReads]) {
          const before = fixture.requests.length;
          const result = await client.callTool({ name: toolNameOf(id) });
          assert.deepEqual(executionEnvelope(result), { version: 1, operationId: id, mode: token === undefined ? 'none' : 'apiToken', contentTrust: 'untrusted',
            result: { kind: 'data', status: 200, data: publicBodies[id], headers: {} }, outcome: null, partialFailure: null, projection: { omitted: [] } });
          assert.equal(fixture.requests.length, before + 1);
          const request = fixture.requests.at(-1);
          assert.equal(request.method, 'GET'); assert.equal(publicPaths[request.url], id); assert.equal(request.body, '');
          // The Set-Cookie of the previous response is never replayed: there is no cookie jar.
          assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined); assert.equal(request.headers.origin, undefined);
          assert(!JSON.stringify(request.rawHeaders).includes(tokenSentinel));
          noSentinels(result);
        }
      });
    }
  });
});

test('tools/list is exactly the frozen table; hidden and unknown tools are UNKNOWN_TOOL with no fetch', async () => {
  await withFixture(respondPublic, async ({ fixture, preload, env }) => {
    // With a token the default read-safe table holds the five public reads and
    // the thirteen released token reads (typed-client section 15.5).
    await session(env({ FILESTOR_API_TOKEN: tokenSentinel }), preload, async (client) => {
      assert.match(client.getInstructions(), /untrusted/u);
      assert.doesNotMatch(client.getInstructions(), /No Filestor actions can be executed/u);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), ['filestor_operations_list', 'filestor_operations_describe', 'filestor_operations_check',
        ...defaultTokenTools.map(toolNameOf)]);
      assert.equal(tools.length, 3 + 18);
      for (const tool of tools.slice(3)) {
        const id = defaultTokenTools[tools.indexOf(tool) - 3];
        assert.deepEqual(tool.inputSchema, JSON.parse(JSON.stringify(inputSchemas[id])));
        assert.deepEqual(tool.annotations, { title: id, readOnlyHint: true, idempotentHint: catalog[id]['x-filestor-retry-safe'] === true, openWorldHint: true });
        assert.equal(tool.outputSchema, undefined);
      }
      for (const tool of tools.slice(0, 3)) assert.equal(tool.annotations.openWorldHint, false);
      assert(tools.slice(0, 2).every((tool) => tool.description.includes('filestor_operations_check')));
      for (const name of ['filestor_files_create', 'filestor_files_delete', 'filestor_principal_get', 'filestor_auth_signInEmail', 'filestor_files_content',
        'filestor_upload_local_file', 'filestor_download_to_local_file', 'filestor_call', 'system.health', argumentSentinel]) {
        const result = await client.callTool({ name, arguments: { token: argumentSentinel } });
        assert.equal(result.isError, true);
        assert.deepEqual(result.structuredContent, { version: 1, executionSupported: false, executionNote: discoveryNote, coverage: 'bundled-contract-only', error: { code: 'UNKNOWN_TOOL' } });
        noSentinels(result);
      }
      // Discovery results are unchanged by execution.
      const list = await client.callTool({ name: 'filestor_operations_list', arguments: {} });
      assert.equal(list.structuredContent.executionSupported, false); assert.equal(list.structuredContent.operations.length, 230);
      // The check tool agrees with the table for every operation.
      for (const id of Object.keys(catalog)) {
        const report = (await client.callTool({ name: 'filestor_operations_check', arguments: { operationId: id } })).structuredContent;
        assert.equal(report.tool, defaultTokenTools.includes(id) ? toolNameOf(id) : null, id);
        assert.equal(report.admission, defaultTokenTools.includes(id) ? 'admitted' : 'refused');
        assert.equal(report.tokenReleaseGated, false);
        assert.equal(report.mode, 'apiToken'); assert.equal(report.tokenConfigured, true);
        noSentinels(report);
      }
    });
    // Without a token the default table is the five public reads; a released
    // token read is API_TOKEN_REQUIRED, never an unauthenticated call.
    await session(env(), preload, async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), ['filestor_operations_list', 'filestor_operations_describe', 'filestor_operations_check',
        ...publicReads.map(toolNameOf)]);
      const hidden = await client.callTool({ name: 'filestor_files_listPage', arguments: {} });
      assert.deepEqual(hidden.structuredContent.error, { code: 'UNKNOWN_TOOL' });
      const report = (await client.callTool({ name: 'filestor_operations_check', arguments: { operationId: 'files.listPage' } })).structuredContent;
      assert.deepEqual([report.mode, report.tool, report.refusal], ['none', null, { code: 'API_TOKEN_REQUIRED', tokenConfigured: false }]);
    });
    assert.equal(fixture.requests.length, 0);
  });
});

/** Answers `roots.list` with `[]`, or with a 401 `INVALID_API_TOKEN` while `revoked` is set, and the public reads otherwise. */
function respondToken() {
  const state = { revoked: false };
  return { state, respond: (request, response, record) => {
    if (state.revoked && new URL(request.url, 'http://x').pathname === '/api/roots') {
      response.writeHead(401, { 'content-type': 'application/json', 'set-cookie': 'sid=' + tokenSentinel + '; Path=/' });
      response.end(JSON.stringify({ error: 'Invalid API token', code: 'INVALID_API_TOKEN' }));
      return;
    }
    respondPublic(request, response, record);
  } };
}
/** The values of every `Authorization` header line of a recorded request. */
const authorizations = (request) => request.rawHeaders.flatMap((value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization'
  ? [request.rawHeaders[index + 1]] : []);

test('a released token tool sends exactly the operator bearer token; a malformed token fails before any request', async () => {
  const token = respondToken();
  await withFixture(token.respond, async ({ fixture, preload, env }) => {
    // Operator retry and a frontend origin change neither the credential nor the attempt count of a 401.
    await session(env({ FILESTOR_API_TOKEN: validToken, FILESTOR_FRONTEND_ORIGIN: frontendOrigin, FILESTOR_MCP_RETRY: '1' }), preload, async (client) => {
      for (const name of ['filestor_roots_list', 'filestor_system_health', 'filestor_roots_list']) {
        const before = fixture.requests.length;
        const result = executionEnvelope(await client.callTool({ name }));
        assert.equal(result.mode, 'apiToken');
        assert.equal(fixture.requests.length, before + 1);
        const request = fixture.requests.at(-1);
        // The Set-Cookie of every earlier response is never replayed, and no Origin is sent.
        assert.equal(request.headers.cookie, undefined); assert.equal(request.headers.origin, undefined);
        if (name === 'filestor_roots_list') {
          assert.deepEqual([request.method, request.url, result.result.data], ['GET', '/api/roots', []]);
          assert.deepEqual(authorizations(request), ['Bearer ' + validToken]);
          // Board I-W: an unlisted MCP client name is labelled filestor-mcp.
          assert.equal(request.headers['filestor-client'], 'filestor-mcp');
        } else {
          assert.deepEqual(authorizations(request), []);
          assert.equal(request.headers['filestor-client'], undefined);
        }
        noSentinels(result);
      }
      // A revoked token is the server's 401: an authentication error, dispatched once, never refreshed or retried.
      token.state.revoked = true;
      const before = fixture.requests.length;
      const revoked = executionError(await client.callTool({ name: 'filestor_roots_list' }));
      assert.deepEqual([revoked.code, revoked.class, revoked.status, revoked.serverCode, revoked.operationId, revoked.outcomeUnknown],
        ['HTTP', 'authentication', 401, 'INVALID_API_TOKEN', 'roots.list', false]);
      assert.equal(fixture.requests.length, before + 1);
      assert.deepEqual(authorizations(fixture.requests.at(-1)), ['Bearer ' + validToken]);
      noSentinels(revoked);
      token.state.revoked = false;
    });
    // A token outside the server's grammar: the released call is TOKEN_PROVIDER_FAILED with no request; public reads still run.
    await session(env({ FILESTOR_API_TOKEN: tokenSentinel }), preload, async (client) => {
      const before = fixture.requests.length;
      for (const name of ['filestor_roots_list', 'filestor_files_listPage']) {
        const failed = executionError(await client.callTool({ name, arguments: name === 'filestor_files_listPage' ? { query: { path: '/' } } : {} }));
        assert.deepEqual(failed, { code: 'TOKEN_PROVIDER_FAILED', class: 'authentication', operationId: name === 'filestor_roots_list' ? 'roots.list' : 'files.listPage',
          outcomeUnknown: false });
        noSentinels(failed);
      }
      assert.equal(fixture.requests.length, before);
      executionEnvelope(await client.callTool({ name: 'filestor_system_health' }));
      assert.equal(fixture.requests.length, before + 1);
      assert.deepEqual(authorizations(fixture.requests.at(-1)), []);
    });
    assert(!fixture.requests.some((request) => JSON.stringify(request.rawHeaders).includes(tokenSentinel)));
  });
});

test('untrusted arguments are refused by the client before any fetch and never reflected', async () => {
  await withFixture(respondPublic, async ({ fixture, preload, env }) => {
    await session(env(), preload, async (client) => {
      let deep = { leaf: argumentSentinel };
      for (let index = 0; index < 150; index += 1) deep = { nested: deep };
      const refused = [{ baseUrl: argumentSentinel }, { headers: { Authorization: 'Bearer ' + argumentSentinel } }, { token: argumentSentinel },
        { retry: { maxAttempts: 5 } }, { timeoutMs: 1 }, JSON.parse(`{"__proto__":{"path":"${argumentSentinel}"}}`), { path: argumentSentinel },
        { query: 5 }, { body: deep }, { signal: argumentSentinel }];
      for (const args of refused) {
        const error = executionError(await client.callTool({ name: 'filestor_system_health', arguments: args }));
        assert.equal(error.code, 'INVALID_INPUT', JSON.stringify(args).slice(0, 80)); assert.equal(error.class, 'input');
        assert.equal(error.operationId, 'system.health'); assert.equal(error.outcomeUnknown, false);
        noSentinels(error);
      }
      // Absent arguments are `{}` (section 6.3); an empty object is the same call.
      executionEnvelope(await client.callTool({ name: 'filestor_system_health' }));
      executionEnvelope(await client.callTool({ name: 'filestor_system_health', arguments: {} }));
    });
    assert.equal(fixture.requests.length, 2);
  });
});

test('raw protocol: malformed params stay protocol errors and an oversized frame fails before any fetch', async () => {
  await withFixture(respondPublic, async ({ fixture, preload, env }) => {
    const call = (id, params) => ({ jsonrpc: '2.0', id, method: 'tools/call', params });
    const requests = [call(10, { name: 'filestor_system_health', arguments: argumentSentinel }), call(11, { name: 'filestor_system_health', arguments: [argumentSentinel] }),
      call(12, { name: 5 }), call(13, { name: 'filestor_system_health', arguments: {}, task: argumentSentinel }),
      call(14, { name: 'filestor_system_health', arguments: {}, extra: argumentSentinel }), call(15, { name: 'filestor_system_health' })];
    const result = await raw(lines(initialize, initialized, ...requests), { preload, env: env() });
    assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, ''); assert(!result.stdout.includes(argumentSentinel));
    const messages = new Map(result.stdout.trim().split('\n').map(JSON.parse).map((message) => [message.id, message]));
    for (const id of [10, 11, 12, 13]) assert.deepEqual(messages.get(id).error, { code: -32602, message: 'REQUEST_REJECTED' }, String(id));
    assert.deepEqual(messages.get(14).result.structuredContent, { version: 1, error: { code: 'INVALID_ARGUMENTS', class: 'input', operationId: 'system.health', outcomeUnknown: false } });
    assert.equal(messages.get(15).result.structuredContent.operationId, 'system.health');
    assert.equal(fixture.requests.length, 1);
    const oversized = await raw(lines(initialize, initialized) + JSON.stringify(call(20, { name: 'filestor_system_health', arguments: { body: 'x'.repeat(70000) } })) + '\n',
      { preload, env: env() });
    assert.equal(oversized.code, 1); assert.equal(oversized.stderr, 'MCP_DISCOVERY_FAILED\n');
    assert.equal(fixture.requests.length, 1);
  });
});

test('invalid configuration refuses to start, naming the variable but never its value', async () => {
  await withFixture(respondPublic, async ({ fixture, preload, env }) => {
    const cases = [
      [executionEnvironment({ FILESTOR_API_TOKEN: tokenSentinel }), 'FILESTOR_BASE_URL'],
      [env({ FILESTOR_BASE_URL: fixture.baseUrl + '/' + argumentSentinel }), 'FILESTOR_BASE_URL'],
      [env({ FILESTOR_BASE_URL: '' }), 'FILESTOR_BASE_URL'],
      [env({ FILESTOR_ALLOW_LOCALHOST_HTTP: argumentSentinel }), 'FILESTOR_ALLOW_LOCALHOST_HTTP'],
      [executionEnvironment({ FILESTOR_BASE_URL: fixture.baseUrl }), 'FILESTOR_BASE_URL'],
      [env({ FILESTOR_API_TOKEN: '' }), 'FILESTOR_API_TOKEN'],
      [env({ FILESTOR_API_TOKEN: tokenSentinel.repeat(1000) }), 'FILESTOR_API_TOKEN'],
      [env({ FILESTOR_FRONTEND_ORIGIN: frontendOrigin + '/?' + argumentSentinel }), 'FILESTOR_FRONTEND_ORIGIN'],
      [env({ FILESTOR_MCP_EXPOSURE: 'trusted-sdk' }), 'FILESTOR_MCP_EXPOSURE'],
      [env({ FILESTOR_MCP_RISKS: argumentSentinel }), 'FILESTOR_MCP_RISKS'],
      [env({ FILESTOR_MCP_OPERATIONS: 'files.' + argumentSentinel }), 'FILESTOR_MCP_OPERATIONS'],
      [env({ FILESTOR_MCP_RETRY: argumentSentinel }), 'FILESTOR_MCP_RETRY'],
      [env({ FILESTOR_MCP_ROOTS: '/' + argumentSentinel }), 'FILESTOR_MCP_ROOTS'],
    ];
    for (const [values, name] of cases) {
      const result = await raw(lines(initialize), { preload, env: values });
      assert.deepEqual([result.code, result.signal, result.stdout, result.stderr], [1, null, '', 'MCP_CONFIG_INVALID ' + name + '\n'], name);
    }
    // Discovery only: an unrelated FILESTOR_* variable is never read.
    const discovery = await raw(lines(initialize), { preload, env: executionEnvironment({ FILESTOR_CAPTURE_DIR: '/' + argumentSentinel }) });
    assert.equal(discovery.code, 0); assert.equal(discovery.stderr, '');
    assert.equal(fixture.requests.length, 0);
  });
});

/** A fixture that holds every response until `release()`. */
function holding() {
  const held = [];
  return { held, respond: (request, response, record) => held.push(() => respondPublic(request, response, record)),
    release: () => { for (const answer of held.splice(0)) answer(); } };
}

test('a cancelled call aborts its request and sends no response; later calls continue', async () => {
  const hold = holding();
  await withFixture(hold.respond, async ({ fixture, preload, env }) => {
    const connected = await connectClient(env(), preload);
    try {
      const controller = new AbortController();
      const cancelled = connected.client.callTool({ name: 'filestor_system_health' }, undefined, { signal: controller.signal });
      await waitFor(() => fixture.requests.length === 1, 'fixture request');
      controller.abort();
      await assert.rejects(cancelled);
      await waitFor(() => fixture.requests[0].aborted, 'the dispatched request must be aborted');
      hold.release();
      const next = connected.client.callTool({ name: 'filestor_auth_ok' });
      await waitFor(() => fixture.requests.length === 2, 'second request');
      hold.release();
      assert.equal(executionEnvelope(await next).operationId, 'auth.ok');
    } finally {
      assert.deepEqual(await connected.close(), { code: 0, signal: null });
    }
    assert.equal(connected.stderr(), '');
  });
});

test('raw cancellation: the cancelled ID never receives a response', async () => {
  const hold = holding();
  await withFixture(hold.respond, async ({ fixture, preload, env }) => {
    const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'filestor_system_health' } };
    let child;
    const running = raw(undefined, { preload, env: env(), onSpawn: (spawned) => { child = spawned; } });
    child.stdin.write(lines(initialize, initialized, call));
    await waitFor(() => fixture.requests.length === 1, 'fixture request');
    child.stdin.end(lines({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }, { jsonrpc: '2.0', id: 3, method: 'ping' }));
    const result = await running;
    assert.equal(result.code, 0); assert.equal(result.stderr, '');
    assert.deepEqual(result.stdout.trim().split('\n').map(JSON.parse).map((message) => message.id), [1, 3]);
    await waitFor(() => fixture.requests[0].aborted, 'the dispatched request must be aborted');
  });
});

test('at most eight execution calls are in flight; the ninth is BUSY before dispatch', async () => {
  const hold = holding();
  await withFixture(hold.respond, async ({ fixture, preload, env }) => {
    await session(env(), preload, async (client) => {
      const running = Array.from({ length: 8 }, () => client.callTool({ name: 'filestor_system_health' }));
      await waitFor(() => fixture.requests.length === 8, 'eight dispatched calls');
      const busy = executionError(await client.callTool({ name: 'filestor_system_health' }));
      assert.deepEqual(busy, { code: 'BUSY', class: 'local', operationId: 'system.health', outcomeUnknown: false });
      // Discovery and check calls are not counted.
      assert.equal((await client.callTool({ name: 'filestor_operations_check', arguments: { operationId: 'system.health' } })).isError, undefined);
      assert.equal(fixture.requests.length, 8);
      hold.release();
      for (const result of await Promise.all(running)) executionEnvelope(result);
      executionEnvelope(await (async () => { const next = client.callTool({ name: 'filestor_system_health' }); await waitFor(() => hold.held.length === 1, 'ninth'); hold.release(); return next; })());
    });
  });
});

test('EOF drains an in-flight call; a stalled one fails at the drain deadline and is aborted', async () => {
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'filestor_system_health' } };
  await withFixture((request, response, record) => setTimeout(() => respondPublic(request, response, record), 300), async ({ preload, env }) => {
    const result = await raw(lines(initialize, initialized, call), { preload, env: env() });
    assert.equal(result.code, 0); assert.equal(result.stderr, '');
    const response = result.stdout.trim().split('\n').map(JSON.parse).find((message) => message.id === 2);
    assert.equal(response.result.structuredContent.result.data.status, 'ok');
  });
  await withFixture(() => {}, async ({ fixture, preload, env }) => {
    const started = Date.now();
    const result = await raw(lines(initialize, initialized, call), { preload, env: env(), timeout: 12000 });
    assert.equal(result.code, 1); assert.equal(result.stderr, 'MCP_DISCOVERY_FAILED\n');
    assert(Date.now() - started >= 4500);
    assert.deepEqual(result.stdout.trim().split('\n').map(JSON.parse).map((message) => message.id), [1]);
    await waitFor(() => fixture.requests[0]?.aborted, 'the stalled request must be aborted');
  });
});

test('SIGINT and SIGTERM during an in-flight call close the server and abort the request', { skip: process.platform === 'win32' }, async () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    await withFixture(() => {}, async ({ fixture, preload, env }) => {
      let child;
      const running = raw(undefined, { preload, env: env(), onSpawn: (spawned) => { child = spawned; } });
      child.stdin.write(lines(initialize, initialized, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'filestor_system_health' } }));
      await waitFor(() => fixture.requests.length === 1, 'fixture request');
      child.kill(signal);
      const result = await running;
      assert.deepEqual([result.code, result.signal, result.stderr], [1, null, 'MCP_DISCOVERY_FAILED\n'], signal);
      await waitFor(() => fixture.requests[0].aborted, 'the request must be aborted');
    });
  }
});

test('the port sentinel is sticky: a caught attempt to any other port or host fails the process', async () => {
  await withFixture(respondPublic, async ({ fixture, preload }) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'mcp port probe '));
    try {
      for (const [name, code] of [['other port', `await fetch('http://127.0.0.1:${fixture.port === 1 ? 2 : 1}/').catch(() => {});`],
        ['other host', `await fetch('http://localhost:${fixture.port}/').catch(() => {});`],
        ['socket', "try { (await import('node:net')).connect(1, '10.0.0.1'); } catch {}"],
        ['fixture', `await (await fetch('${fixture.baseUrl}/api/health')).text();`]]) {
        const file = path.join(directory, name + '.mjs');
        await writeFile(file, code + '\n');
        const result = await raw('', { entry: file, preload, env: executionEnvironment() });
        assert.equal(result.code, name === 'fixture' ? 0 : 97, name);
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

test('the installed-package execution smoke passes against the source binary', () => executionSmoke());
