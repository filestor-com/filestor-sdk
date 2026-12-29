import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalog, client, serialize } from './fixtures/client-modules.mjs';
import { fakeFetch, json, rejection, secret, timers } from './fixtures/client-wire.mjs';

// The Filestor-Client label (docs/design/board-agent-workflow.md section 2):
// one closed configuration key, the server's grammar, and the header sent
// exactly where the bearer token is, over injected fetch fakes.
const { createActionClient, createClient, createMemoryCookieJar, FilestorConfigError, FilestorUnsupportedError, FilestorValidationError } = client;
const origin = 'https://app.filestor.example';
const token = 'fst_pat_v1_' + 'A'.repeat(22) + '.' + 'b'.repeat(43);
const organizations = { organizations: [] };
const privateHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const tokenClient = (fetch, clientLabel, extra = {}) => createClient({ baseUrl: origin, auth: { mode: 'apiToken', token: { getToken: () => token } }, fetch,
  ...(clientLabel === undefined ? {} : { clientLabel }), ...extra });
const ok = () => json(200, organizations, privateHeaders);
const label = (call) => call.init.headers.get('filestor-client');

const accepted = ['a', 'claude-code', 'codex', 'filestor-cli', 'filestor-mcp', 'a' + 'b'.repeat(31), 'x9-', 'claude-code/2.1.330', 'codex/0.169.0',
  'n/1.0.0-rc.1+build.5', 'n/' + 'V'.repeat(32), 'n/A', 'n/...'];
const refused = ['', 'A', 'Claude-code', '9lives', '-a', 'a' + 'b'.repeat(32), 'a_b', 'a b', ' a', 'a ', 'a\n', 'a/', 'a/' + '1'.repeat(33),
  'a/1/2', 'a/1 2', 'a/1_2', 'a/ü', 'ä', '/1', 'a//1', 'filestor-cli\r\nX-Injected: 1', 'x/' + secret + '_', 'X' + secret];

test('a string label in the server grammar is accepted; anything else is INVALID_CONFIG at construction, value-free', () => {
  const { fetch } = fakeFetch(ok);
  for (const value of accepted) assert.equal(typeof tokenClient(fetch, value).call, 'function', value);
  for (const value of [...refused, 1, null, true, {}, [], Symbol('x')]) {
    let caught;
    try { tokenClient(fetch, value); } catch (error) { caught = error; }
    assert(caught instanceof FilestorConfigError, String(typeof value === 'symbol' ? 'symbol' : value));
    assert.equal(caught.code, 'INVALID_CONFIG'); assert.equal(caught.operationId, null);
    assert(!JSON.stringify(caught).includes(secret) && !caught.message.includes(secret));
  }
  // An explicit undefined is not an omission, as for every configuration key.
  assert.throws(() => createClient({ baseUrl: origin, auth: { mode: 'none' }, fetch, clientLabel: undefined }), FilestorConfigError);
  // An accessor is never run.
  let reads = 0;
  const config = { baseUrl: origin, auth: { mode: 'apiToken', token: { getToken: () => token } }, fetch };
  Object.defineProperty(config, 'clientLabel', { enumerable: true, get: () => { reads += 1; return 'codex'; } });
  assert.throws(() => createClient(config), FilestorConfigError);
  assert.equal(reads, 0);
  // Every mode accepts the key; only apiToken ever sends it (below).
  createClient({ baseUrl: origin, auth: { mode: 'none' }, fetch, clientLabel: 'codex' });
  createClient({ baseUrl: origin, frontendOrigin: origin, auth: { mode: 'session', cookies: createMemoryCookieJar() }, fetch, clientLabel: 'codex' });
});

test('apiToken mode sends Filestor-Client beside Authorization on a token-executable operation, verbatim', async () => {
  for (const value of ['claude-code', 'codex/0.169.0', 'filestor-cli']) {
    const { fetch, calls } = fakeFetch(ok);
    await tokenClient(fetch, value).call('account.organizations.list');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers.get('authorization'), 'Bearer ' + token);
    assert.equal(label(calls[0]), value);
  }
  // No label configured: no header.
  const { fetch, calls } = fakeFetch(ok);
  await tokenClient(fetch).call('account.organizations.list');
  assert.equal(label(calls[0]), null);
});

test('the label is never sent without the bearer token: public operations, none and session modes', async () => {
  const health = () => json(200, { status: 'ok' });
  // A public operation of an apiToken client carries no credential and no label.
  const pub = fakeFetch(health);
  await tokenClient(pub.fetch, 'codex').call('system.health');
  assert.equal(pub.calls[0].init.headers.get('authorization'), null); assert.equal(label(pub.calls[0]), null);
  // A none client never sends it.
  const none = fakeFetch(health);
  await createClient({ baseUrl: origin, auth: { mode: 'none' }, fetch: none.fetch, clientLabel: 'codex' }).call('system.health');
  assert.equal(label(none.calls[0]), null);
  // A session client never sends it, on a session-only or a shared operation.
  const sessionOnly = 'auth.getSession';
  assert.deepEqual(catalog[sessionOnly]['x-filestor-execution'].modes.session, { credentials: 'session-cookies', state: 'supported' });
  assert.equal(catalog[sessionOnly]['x-filestor-execution'].modes.apiToken.state, 'unsupported');
  const jar = createMemoryCookieJar();
  jar.set('better-auth.session_token=tok.sig; Path=/; Secure; HttpOnly', origin);
  const session = fakeFetch(ok);
  const sessionClient = createClient({ baseUrl: origin, frontendOrigin: origin, auth: { mode: 'session', cookies: jar }, fetch: session.fetch, clientLabel: 'codex' });
  for (const id of [sessionOnly, 'roots.list']) await sessionClient.call(id).catch(() => undefined);
  assert.equal(session.calls.length, 2);
  for (const call of session.calls) { assert.notEqual(call.init.headers.get('cookie'), null); assert.equal(label(call), null); }
  // The same session-only operation is refused in apiToken mode before any fetch.
  const refusedFetch = fakeFetch(() => assert.fail('fetch must not be called'));
  await rejection(tokenClient(refusedFetch.fetch, 'codex').call(sessionOnly), FilestorUnsupportedError, 'UNSUPPORTED_AUTH_MODE');
  assert.equal(refusedFetch.calls.length, 0);
});

test('a getter is called per attempt with no receiver; an invalid result is INVALID_CONFIG before the provider and fetch', async () => {
  const receivers = [];
  let value = 'filestor-mcp';
  const { fetch, calls } = fakeFetch(ok);
  const filestor = tokenClient(fetch, function () { receivers.push(this); return value; });
  await filestor.call('account.organizations.list');
  value = 'claude-code/2.1.330';
  await filestor.call('account.organizations.list');
  assert.deepEqual(calls.map(label), ['filestor-mcp', 'claude-code/2.1.330']);
  assert.deepEqual(receivers, [undefined, undefined]);
  // Not called for a request that carries no bearer token.
  await tokenClient(fakeFetch(() => json(200, { status: 'ok' })).fetch, () => assert.fail('getter must not run')).call('system.health');
  // Retry attempts each resolve the label.
  let reads = 0;
  const flaky = fakeFetch((url, init, all) => all.length === 1
    ? json(503, { error: 'Organization operation is temporarily unavailable', code: 'ACCOUNT_ORGANIZATIONS_UNAVAILABLE' }) : ok());
  await tokenClient(flaky.fetch, () => { reads += 1; return 'codex'; }, { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }).call('account.organizations.list');
  assert.equal(reads, 2); assert.deepEqual(flaky.calls.map(label), ['codex', 'codex']);
  // Invalid getter results: never sent, never retried, never echoed.
  const baseline = timers();
  const thenable = { then: () => assert.fail('a returned promise must never be observed') };
  for (const getter of [() => secret, () => 'Codex', () => '', () => undefined, () => 1, () => thenable, async () => 'codex',
    () => { throw new Error(secret); }]) {
    let providerCalls = 0;
    const spy = fakeFetch(() => assert.fail('fetch must not be called'));
    const filestorBad = createClient({ baseUrl: origin, auth: { mode: 'apiToken', token: { getToken: () => { providerCalls += 1; return token; } } },
      fetch: spy.fetch, clientLabel: getter, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } });
    const error = await rejection(filestorBad.call('account.organizations.list'), FilestorConfigError, 'INVALID_CONFIG', { baseline });
    assert.equal(error.operationId, 'account.organizations.list'); assert.equal(error.outcomeUnknown, false);
    assert.equal(spy.calls.length, 0); assert.equal(providerCalls, 0);
  }
});

test('operation input can never set Filestor-Client', async () => {
  const { fetch, calls } = fakeFetch(ok);
  const filestor = tokenClient(fetch, 'codex');
  for (const name of ['Filestor-Client', 'filestor-client', 'FILESTOR-CLIENT']) {
    const error = await rejection(filestor.call('account.organizations.list', { headers: { [name]: 'evil' } }), FilestorValidationError, 'INVALID_INPUT');
    assert.equal(error.issues[0].location, 'input');
  }
  assert.equal(calls.length, 0);
  // No operation declares it, so no input namespace can name it.
  for (const [id, operation] of Object.entries(catalog)) {
    for (const parameter of operation.parameters ?? []) assert.notEqual(parameter.name.toLowerCase(), 'filestor-client', id);
  }
  // Even a declared header parameter of that name is refused by the serializer.
  for (const name of ['Filestor-Client', 'filestor-client']) {
    const operation = { method: 'GET', path: '/api/x', parameters: [{ name, in: 'header', required: true, schema: { type: 'string' } }] };
    assert.throws(() => serialize.prepare('synthetic.op', operation, { headers: { [name]: 'codex' } }, origin), (error) => {
      assert(error instanceof FilestorValidationError);
      assert.deepEqual(error.issues[0], { location: 'headers', pointer: '/' + name, keyword: 'transport-owned' });
      return true;
    });
  }
});

test('the trusted action client sends the label wherever it sends the bearer token', async () => {
  const proofRecord = { id: 'secret_proof_ref_1234A', operationId: 'groups.delete', state: 'pending', expiresAt: '2030-01-01T00:00:00Z',
    approvalPath: '/account/approvals/secret_proof_ref_1234A' };
  const wire = fakeFetch((_url, _init, all) => all.length === 1
    ? json(403, { error: 'Fresh human authentication is required', code: 'ACTION_REAUTH_REQUIRED', actionProof: proofRecord }, privateHeaders)
    : all.length === 2 ? json(200, { ...proofRecord, state: 'approved' }, privateHeaders) : json(200, { ok: true }, privateHeaders));
  const sdk = createActionClient({ baseUrl: 'https://api.filestor.test', frontendOrigin: 'https://ui.filestor.test',
    auth: { mode: 'apiToken', token: { getToken: () => token } }, fetch: wire.fetch, clientLabel: 'codex' });
  const handle = sdk.prepare('groups.delete', { path: { id: 'g' } });
  await handle.request(); await handle.status(); await handle.redeem();
  assert.equal(wire.calls.length, 3);
  for (const call of wire.calls) { assert.equal(call.init.headers.get('authorization'), 'Bearer ' + token); assert.equal(label(call), 'codex'); }
  assert.throws(() => createActionClient({ baseUrl: 'https://api.filestor.test', frontendOrigin: 'https://ui.filestor.test',
    auth: { mode: 'apiToken', token: { getToken: () => token } }, fetch: wire.fetch, clientLabel: 'Codex' }), FilestorConfigError);
});
