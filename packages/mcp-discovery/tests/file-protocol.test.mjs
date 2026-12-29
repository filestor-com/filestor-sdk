import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  connectClient, executionEnvelope, executionEnvironment, executionError, fileSmoke, initialize, lines, loopback, portSentinel, raw, tokenSentinel, validToken,
} from './protocol-helper.mjs';
import { releasedPackage } from './released-package.mjs';

// End-to-end runs of the two file tools through the real stdio server with
// the official MCP client (docs/design/mcp-execution.md sections 11 and 14):
// operator roots in real temporary directories whose paths contain spaces
// and non-ASCII names, a loopback node:http fixture under a sticky sentinel
// that admits only the fixture's port. The real package runs both transfers
// with the operator's bearer token since the token release (typed-client
// section 15); a synthetic credential-free copy of the built companion also
// runs them in both modes. No live account or service is used.
const sentinel = 'synthetic-MCP-FILE-PROTOCOL-SENTINEL';
const fixed = ['filestor_operations_list', 'filestor_operations_describe', 'filestor_operations_check'];
const upload = 'filestor_upload_local_file';
const download = 'filestor_download_to_local_file';
const downloaded = 'downloaded bytes ü\n';

/** The fixture: an exclusive-upload collision for `exists.txt`, a 302 for
 * `/moved`, and file bytes for every other path. */
function respondFiles(request, response, record) {
  const url = new URL(request.url, 'http://x');
  if (request.method === 'POST' && url.pathname === '/api/files/upload') {
    const name = /filename="([^"]*)"/u.exec(record.body)?.[1] ?? '';
    if (name === 'exists.txt') {
      response.writeHead(409, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'File exists' }));
      return;
    }
    response.writeHead(201, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ name, path: '/docs/' + name, type: 'file', size: 5, modifiedAt: 1, mimeType: 'text/plain', permissions: 'rw' }));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/files/content') {
    if (url.searchParams.get('path') === '/moved') {
      response.writeHead(302, { location: 'https://cdn.example/' + sentinel + '?signature=' + sentinel, 'cache-control': 'no-store' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="' + sentinel + '.txt"' });
    response.end(downloaded);
    return;
  }
  response.writeHead(404, { 'content-type': 'application/json' });
  response.end('{}');
}

async function withFixture(body) {
  const fixture = await loopback(respondFiles);
  const { file, cleanup } = await portSentinel(fixture.port);
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'mcp file protocol ü ')));
  const root = path.join(directory, 'Operator root ñ');
  const outside = path.join(directory, 'outside');
  await mkdir(path.join(root, 'sub dir'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(root, 'report ü.txt'), 'hello');
  await writeFile(path.join(root, 'exists.txt'), 'local');
  await writeFile(path.join(outside, 'secret.txt'), sentinel);
  await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));
  await symlink(outside, path.join(root, 'escape dir'));
  try {
    const env = (values = {}) => executionEnvironment({ FILESTOR_BASE_URL: fixture.baseUrl, FILESTOR_ALLOW_LOCALHOST_HTTP: '1', FILESTOR_MCP_ROOTS: root,
      ...values });
    return await body({ fixture, preload: file, env, directory, root, outside });
  } finally {
    await fixture.close(); await cleanup(); await rm(directory, { recursive: true, force: true });
  }
}
async function session(env, preload, entry, body) {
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
const noValues = (value, ...values) => {
  const text = JSON.stringify(value);
  for (const item of [sentinel, tokenSentinel, validToken, ...values]) assert(!text.includes(item), text.slice(0, 300));
};
const check = async (client, operationId) => (await client.callTool({ name: 'filestor_operations_check', arguments: { operationId } })).structuredContent;

test('credential-free synthetic file tools end to end: canonical upload with exclusive create, no-replace download, redirects never fetched, containment', async () => {
  const released = await releasedPackage();
  try {
    await withFixture(async ({ fixture, preload, env, directory, root, outside }) => {
      for (const token of [undefined, tokenSentinel]) {
        const values = { FILESTOR_MCP_EXPOSURE: 'read-safe,opt-in', FILESTOR_MCP_RISKS: 'write,destructive', FILESTOR_MCP_OPERATIONS: 'files.upload,files.content',
          ...(token === undefined ? {} : { FILESTOR_API_TOKEN: token }) };
        await session(env(values), preload, released.bin, async (client) => {
          const { tools } = await client.listTools();
          assert.deepEqual(tools.map((tool) => tool.name), [...fixed, upload, download]);
          for (const tool of tools.slice(3)) {
            assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.idempotentHint, tool.annotations.openWorldHint],
              [false, false, false, true]);
            assert.equal(tool.inputSchema.additionalProperties, false);
          }
          noValues(tools, root, directory);
          // The check tool agrees with the table, and names no configured value.
          for (const [id, name] of [['files.upload', upload], ['files.content', download]]) {
            const report = await check(client, id);
            assert.deepEqual([report.tool, report.transferTool, report.fileTool], [null, name, { tool: name, refusal: null }]);
            noValues(report, root);
          }
          const before = fixture.requests.length;
          const uploaded = executionEnvelope(await client.callTool({ name: upload, arguments: { localPath: path.join(root, 'report ü.txt'), targetDir: '/docs' } }));
          assert.deepEqual(uploaded, { version: 1, operationId: 'files.upload', mode: token === undefined ? 'none' : 'apiToken', contentTrust: 'untrusted',
            result: { kind: 'upload', status: 201, bytes: 5, contentType: 'text/plain' }, outcome: null, partialFailure: null, projection: { omitted: [] } });
          assert.equal(fixture.requests.length, before + 1);
          const request = fixture.requests.at(-1);
          assert.deepEqual([request.method, request.url], ['POST', '/api/files/upload']);
          assert.match(request.body, /name="exclusive"\r\n\r\ntrue\r\n/u);
          assert.match(request.body, /name="targetDir"\r\n\r\n\/docs\r\n/u);
          assert(request.body.includes('filename="report ü.txt"') && request.body.includes('\r\n\r\nhello\r\n'));
          assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined);
          noValues(uploaded, root, '/docs/');
          // The server's exclusive-create collision is the 409 error, with an unknown outcome.
          const collision = executionError(await client.callTool({ name: upload, arguments: { localPath: path.join(root, 'exists.txt'), targetDir: '/docs' } }));
          assert.deepEqual([collision.code, collision.status, collision.class, collision.outcomeUnknown], ['HTTP', 409, 'api', true]);
          const destination = path.join(root, 'sub dir', (token === undefined ? 'none' : 'token') + ' copy ü.txt');
          const file = executionEnvelope(await client.callTool({ name: download, arguments: { path: '/docs/report.txt', localPath: destination } }));
          assert.deepEqual(file.result, { kind: 'file', status: 200, bytes: Buffer.byteLength(downloaded), contentType: 'text/plain' });
          assert.equal(await readFile(destination, 'utf8'), downloaded);
          assert.equal(fixture.requests.at(-1).url, '/api/files/content?path=%2Fdocs%2Freport.txt&inline=1');
          noValues(file, root);
          // No overwrite: the same destination is refused before any request.
          const count = fixture.requests.length;
          assert.deepEqual(executionError(await client.callTool({ name: download, arguments: { path: '/docs/report.txt', localPath: destination } })),
            { code: 'DESTINATION_EXISTS', class: 'input', operationId: 'files.content', outcomeUnknown: false });
          // A 302 writes nothing, is never fetched and never surfaces its Location.
          const moved = path.join(root, 'moved ' + (token === undefined ? 'none' : 'token') + '.txt');
          const redirect = executionEnvelope(await client.callTool({ name: download, arguments: { path: '/moved', localPath: moved } }));
          assert.deepEqual([redirect.result, redirect.projection.omitted], [{ kind: 'redirect', status: 302, written: false }, [{ in: 'header', path: '/Location' }]]);
          assert.equal(fixture.requests.length, count + 1);
          await assert.rejects(lstat(moved), { code: 'ENOENT' });
          noValues(redirect, 'cdn.example');
          // Containment refusals reach no server and name no path.
          const refusals = [
            [upload, { localPath: 'report ü.txt', targetDir: '/docs' }, 'PATH_INVALID'],
            [upload, { localPath: root + '/sub dir/../report ü.txt', targetDir: '/docs' }, 'PATH_INVALID'],
            [upload, { localPath: path.join(root, 'escape.txt'), targetDir: '/docs' }, 'PATH_OUTSIDE_ROOTS'],
            [upload, { localPath: path.join(root, 'escape dir', 'secret.txt'), targetDir: '/docs' }, 'PATH_OUTSIDE_ROOTS'],
            [upload, { localPath: path.join(outside, 'secret.txt'), targetDir: '/docs' }, 'PATH_OUTSIDE_ROOTS'],
            [download, { path: '/docs/a', localPath: path.join(outside, 'new.txt') }, 'PATH_OUTSIDE_ROOTS'],
            [download, { path: '/docs/a', localPath: path.join(root, 'escape dir', 'new.txt') }, 'PATH_OUTSIDE_ROOTS'],
            [download, { path: '/docs/a', localPath: path.join(root, 'missing', 'new.txt') }, 'PATH_INVALID'],
            [download, { path: '/docs/a', localPath: path.join(root, 'escape.txt') }, 'DESTINATION_INVALID'],
            [download, { path: '/docs/a', localPath: path.join(directory, 'beside root.txt') }, 'PATH_OUTSIDE_ROOTS'],
          ];
          for (const [name, args, code] of refusals) {
            const error = executionError(await client.callTool({ name, arguments: args }));
            assert.deepEqual([error.code, error.class, error.outcomeUnknown], [code, 'input', false], JSON.stringify(args));
            noValues(error, root, outside);
          }
          // Surplus or model-chosen overwrite arguments are refused before anything.
          for (const [name, args] of [[upload, { localPath: path.join(root, 'report ü.txt'), targetDir: '/docs', overwrite: true }],
            [download, { path: '/docs/a', localPath: path.join(root, 'x.txt'), baseUrl: sentinel }]]) {
            assert.equal(executionError(await client.callTool({ name, arguments: args })).code, 'INVALID_ARGUMENTS');
          }
          assert.equal(fixture.requests.length, count + 1);
          assert.deepEqual((await readdir(path.join(root, 'sub dir'))).filter((name) => name.startsWith('.filestor-')), []);
          assert.equal(await readFile(path.join(outside, 'secret.txt'), 'utf8'), sentinel);
        });
      }
      // Roots alone: the download tool only; the upload tool needs its own tier and risks.
      await session(env(), preload, released.bin, async (client) => {
        assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), [...fixed, download, 'filestor_auth_getConfig', 'filestor_auth_ok',
          'filestor_files_listPage', 'filestor_setup_getStatus', 'filestor_stripe_getConfig', 'filestor_system_health']);
        const before = fixture.requests.length;
        const hidden = await client.callTool({ name: upload, arguments: { localPath: path.join(root, 'report ü.txt'), targetDir: '/docs' } });
        assert.equal(hidden.structuredContent.error.code, 'UNKNOWN_TOOL');
        assert.deepEqual((await check(client, 'files.upload')).fileTool, { tool: null, refusal: { code: 'EXPOSURE_NOT_ENABLED' } });
        assert.equal(fixture.requests.length, before);
      });
      // Write without destructive keeps the upload tool hidden; an allowlist hides the download tool.
      await session(env({ FILESTOR_MCP_EXPOSURE: 'opt-in', FILESTOR_MCP_RISKS: 'write', FILESTOR_MCP_OPERATIONS: 'files.upload' }), preload, released.bin,
        async (client) => {
          assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), fixed);
          assert.deepEqual((await check(client, 'files.upload')).fileTool.refusal, { code: 'RISK_NOT_ENABLED' });
          assert.deepEqual((await check(client, 'files.content')).fileTool.refusal, { code: 'NOT_IN_ALLOWLIST' });
        });
    });
  } finally {
    await released.cleanup();
  }
});

test('the real released package: with roots and a token both file tools carry the bearer token; a malformed token or none mode never sends a request', async () => {
  await withFixture(async ({ fixture, preload, env, root }) => {
    const values = { FILESTOR_MCP_EXPOSURE: 'opt-in', FILESTOR_MCP_RISKS: 'write,destructive', FILESTOR_MCP_OPERATIONS: 'files.upload,files.content' };
    await session(env({ ...values, FILESTOR_API_TOKEN: validToken }), preload, undefined, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), [...fixed, upload, download]);
      for (const [id, name] of [['files.upload', upload], ['files.content', download]]) {
        const report = await check(client, id);
        assert.deepEqual([report.mode, report.tokenReleaseGated, report.fileTool], ['apiToken', false, { tool: name, refusal: null }]);
      }
      const uploaded = executionEnvelope(await client.callTool({ name: upload, arguments: { localPath: path.join(root, 'report ü.txt'), targetDir: '/docs' } }));
      assert.deepEqual([uploaded.mode, uploaded.result], ['apiToken', { kind: 'upload', status: 201, bytes: 5, contentType: 'text/plain' }]);
      const destination = path.join(root, 'sub dir', 'bearer copy.txt');
      const file = executionEnvelope(await client.callTool({ name: download, arguments: { path: '/docs/report.txt', localPath: destination } }));
      assert.deepEqual(file.result, { kind: 'file', status: 200, bytes: Buffer.byteLength(downloaded), contentType: 'text/plain' });
      assert.equal(await readFile(destination, 'utf8'), downloaded);
      // Each transfer is one request with exactly the operator's bearer token and no cookie.
      assert.deepEqual(fixture.requests.map((request) => [request.method, request.url.split('?')[0], request.headers.authorization, request.headers.cookie]),
        [['POST', '/api/files/upload', 'Bearer ' + validToken, undefined], ['GET', '/api/files/content', 'Bearer ' + validToken, undefined]]);
      assert.match(fixture.requests[0].body, /name="exclusive"\r\n\r\ntrue\r\n/u);
      noValues([uploaded, file], root);
    });
    // A token outside the server's grammar: both tools are listed, and each call is TOKEN_PROVIDER_FAILED before any request or file.
    await session(env({ ...values, FILESTOR_API_TOKEN: tokenSentinel }), preload, undefined, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), [...fixed, upload, download]);
      const target = path.join(root, 'sub dir', 'never written.txt');
      for (const [name, args, operationId] of [[upload, { localPath: path.join(root, 'report ü.txt'), targetDir: '/docs' }, 'files.upload'],
        [download, { path: '/docs/report.txt', localPath: target }, 'files.content']]) {
        const error = executionError(await client.callTool({ name, arguments: args }));
        assert.deepEqual(error, { code: 'TOKEN_PROVIDER_FAILED', class: 'authentication', operationId, outcomeUnknown: false });
        noValues(error, root);
      }
      await assert.rejects(lstat(target), { code: 'ENOENT' });
      assert.deepEqual((await readdir(path.join(root, 'sub dir'))).filter((name) => name.startsWith('.filestor-')), []);
    });
    // Without a token (none mode) neither tool is listed, and the check tool names API_TOKEN_REQUIRED.
    await session(env(values), preload, undefined, async (client) => {
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), fixed);
      for (const id of ['files.upload', 'files.content']) {
        assert.deepEqual((await check(client, id)).fileTool, { tool: null, refusal: { code: 'API_TOKEN_REQUIRED', tokenConfigured: false } });
      }
      const hidden = await client.callTool({ name: download, arguments: { path: '/docs/a', localPath: path.join(root, 'new.txt') } });
      assert.equal(hidden.structuredContent.error.code, 'UNKNOWN_TOOL');
    });
    assert.equal(fixture.requests.length, 2);
  });
});

test('invalid roots refuse startup naming FILESTOR_MCP_ROOTS, never the value', async () => {
  await withFixture(async ({ fixture, preload, env, directory, root }) => {
    await symlink('/', path.join(directory, 'system root ' + sentinel));
    await writeFile(path.join(directory, 'plain ' + sentinel + '.txt'), '');
    for (const roots of [path.join(directory, 'missing ' + sentinel), path.join(directory, 'plain ' + sentinel + '.txt'),
      path.join(directory, 'system root ' + sentinel), '/', 'relative ' + sentinel, root + '/', root + ':' + root, root + ':', '']) {
      const result = await raw(lines(initialize), { preload, env: env({ FILESTOR_MCP_ROOTS: roots }) });
      assert.deepEqual([result.code, result.signal, result.stdout, result.stderr], [1, null, '', 'MCP_CONFIG_INVALID FILESTOR_MCP_ROOTS\n'], roots);
    }
    // Roots without a base URL name the base URL.
    const missing = await raw(lines(initialize), { preload, env: executionEnvironment({ FILESTOR_MCP_ROOTS: root }) });
    assert.deepEqual([missing.code, missing.stdout, missing.stderr], [1, '', 'MCP_CONFIG_INVALID FILESTOR_BASE_URL\n']);
    assert.equal(fixture.requests.length, 0);
  });
});

test('the installed-package file-tool smoke passes against the source binary', () => fileSmoke());
