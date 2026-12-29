import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createClientLabel, fallbackClientLabel, mcpClientLabel } from '../dist/label.js';
import { binary, connectClient, executionEnvelope, executionEnvironment, loopback, portSentinel, validToken } from './protocol-helper.mjs';

// The MCP Filestor-Client label (docs/design/board-agent-workflow.md section
// 2): the initialize clientInfo.name mapped through the allowlist, confirmed
// by recorded initialize fixtures, fixed per process once the client has
// initialized, and never settable by a tool argument or the environment.
const fixture = async (name) => JSON.parse(await readFile(new URL(`./fixtures/initialize/${name}.json`, import.meta.url), 'utf8'));
const recorded = { 'claude-code': await fixture('claude-code'), codex: await fixture('codex') };

test('the recorded initialize fixtures map to their allowlisted labels, with the recorded version', () => {
  assert.equal(fallbackClientLabel, 'filestor-mcp');
  for (const [name, record] of Object.entries(recorded)) {
    assert.equal(record.initialize.method, 'initialize', name);
    assert.equal(mcpClientLabel(record.initialize.params.clientInfo), record.expectedLabel, name);
  }
  assert.equal(recorded['claude-code'].initialize.params.clientInfo.name, 'claude-code');
  assert.equal(recorded.codex.initialize.params.clientInfo.name, 'codex-mcp-client');
  assert.deepEqual([recorded['claude-code'].expectedLabel, recorded.codex.expectedLabel], ['claude-code/2.1.330', 'codex/0.169.0']);
});

test('only allowlisted names are kept; anything else, or a missing clientInfo, is filestor-mcp', () => {
  // A version outside the server grammar is dropped, never rewritten.
  assert.equal(mcpClientLabel({ name: 'claude-code', version: '2.1.330 beta' }), 'claude-code');
  assert.equal(mcpClientLabel({ name: 'codex-mcp-client', version: '' }), 'codex');
  assert.equal(mcpClientLabel({ name: 'codex-mcp-client' }), 'codex');
  assert.equal(mcpClientLabel({ name: 'claude-code', version: 'v'.repeat(33) }), 'claude-code');
  assert.equal(mcpClientLabel({ name: 'claude-code', version: 2 }), 'claude-code');
  // The label vocabulary is not itself a client name, and names match exactly.
  for (const name of ['codex', 'Claude-Code', 'claude-code ', 'claude', 'filestor-test', 'filestor-cli', 'filestor-mcp', '', 'constructor', '__proto__',
    'toString']) {
    assert.equal(mcpClientLabel({ name, version: '1.0.0' }), 'filestor-mcp', name);
  }
  for (const clientInfo of [undefined, null, 'claude-code', 1, [], {}, { name: 1 }, { version: '1' }]) {
    assert.equal(mcpClientLabel(clientInfo), 'filestor-mcp', JSON.stringify(clientInfo));
  }
});

test('the label cell is filestor-mcp until settled, then fixed for the process', () => {
  const cell = createClientLabel();
  assert(Object.isFrozen(cell));
  assert.equal(cell.current(), 'filestor-mcp');
  cell.settle(recorded.codex.initialize.params.clientInfo);
  assert.equal(cell.current(), 'codex/0.169.0');
  cell.settle(recorded['claude-code'].initialize.params.clientInfo);
  cell.settle(undefined);
  assert.equal(cell.current(), 'codex/0.169.0');
  // An unknown first client fixes filestor-mcp.
  const unknown = createClientLabel();
  unknown.settle({ name: 'other', version: '1' });
  unknown.settle(recorded.codex.initialize.params.clientInfo);
  assert.equal(unknown.current(), 'filestor-mcp');
  // The getter takes no receiver: the client calls it as a plain function.
  const { current } = createClientLabel();
  assert.equal(current(), 'filestor-mcp');
});

const respond = (request, response) => {
  const pathname = new URL(request.url, 'http://x').pathname;
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  response.end(JSON.stringify(pathname === '/api/roots' ? [] : { status: 'ok' }));
};
async function withServer(body) {
  const server = await loopback(respond);
  const { file, cleanup } = await portSentinel(server.port);
  try {
    // FILESTOR_CLIENT_LABEL is a CLI variable; the MCP server never reads it.
    const env = executionEnvironment({ FILESTOR_BASE_URL: server.baseUrl, FILESTOR_ALLOW_LOCALHOST_HTTP: '1', FILESTOR_API_TOKEN: validToken,
      FILESTOR_CLIENT_LABEL: 'filestor-cli' });
    return await body({ server, preload: file, env });
  } finally {
    await server.close(); await cleanup();
  }
}

test('an official MCP client announcing a recorded clientInfo is labelled on token requests only', async () => {
  await withServer(async ({ server, preload, env }) => {
    const cases = [[recorded['claude-code'].initialize.params.clientInfo, 'claude-code/2.1.330'], [recorded.codex.initialize.params.clientInfo, 'codex/0.169.0'],
      [{ name: 'some-other-agent', version: '9.9.9' }, 'filestor-mcp']];
    for (const [clientInfo, expected] of cases) {
      const session = await connectClient(env, preload, binary, clientInfo);
      try {
        // A tool argument cannot reach the label: it is refused as unknown input.
        const refused = await session.client.callTool({ name: 'filestor_roots_list', arguments: { headers: { 'Filestor-Client': 'evil' } } });
        assert.equal(refused.isError, true);
        for (const name of ['filestor_roots_list', 'filestor_system_health']) {
          const before = server.requests.length;
          executionEnvelope(await session.client.callTool({ name }));
          assert.equal(server.requests.length, before + 1);
          const request = server.requests.at(-1);
          assert.equal(request.headers['filestor-client'], name === 'filestor_roots_list' ? expected : undefined, name);
        }
      } finally {
        const settled = await session.close();
        assert.equal(settled.code, 0); assert.equal(session.stderr(), '');
      }
    }
    assert(!server.requests.some((request) => request.headers['filestor-client'] === 'evil' || request.headers['filestor-client'] === 'filestor-cli'));
  });
});

/** A raw stdio session that writes one message at a time and waits for each response. */
function rawSession(env, preload) {
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, binary], { stdio: ['pipe', 'pipe', 'pipe'], env });
  let buffer = '', stderr = '';
  const waiting = new Map();
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
      waiting.get(message.id)?.(message); waiting.delete(message.id);
    }
  });
  const closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  return {
    notify: (method) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'); },
    request: (id, method, params) => new Promise((resolve) => {
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }),
    end: async () => { child.stdin.end(); return { code: await closed, stderr }; },
  };
}

test('before initialize completes the label is filestor-mcp; the first initialized client fixes it for the process', async () => {
  await withServer(async ({ server, preload, env }) => {
    const session = rawSession(env, preload);
    const roots = async (id) => {
      const before = server.requests.length;
      const response = await session.request(id, 'tools/call', { name: 'filestor_roots_list', arguments: {} });
      assert.equal(response.result.isError, undefined, JSON.stringify(response));
      assert.equal(server.requests.length, before + 1);
      return server.requests.at(-1).headers['filestor-client'];
    };
    const claude = recorded['claude-code'].initialize, codex = recorded.codex.initialize;
    await session.request(1, 'initialize', claude.params);
    // Initialize answered, but the client has not reported initialized yet.
    assert.equal(await roots(2), 'filestor-mcp');
    session.notify('notifications/initialized');
    assert.equal(await roots(3), 'claude-code/2.1.330');
    // A second initialize from another client cannot change it.
    await session.request(4, 'initialize', codex.params);
    session.notify('notifications/initialized');
    assert.equal(await roots(5), 'claude-code/2.1.330');
    const { code, stderr } = await session.end();
    assert.equal(code, 0); assert.equal(stderr, '');
  });
});
