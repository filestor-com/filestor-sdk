import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalog, client } from './fixtures/client-modules.mjs';
import { fakeFetch, json, rejection, secret, timers } from './fixtures/client-wire.mjs';

// Typed-client section 15 (the token release, L/2): the apiToken provider,
// bearer attachment and confinement, through the public call with injected
// fetch fakes. No live server or real credential is used.
const { createClient, FilestorAbortError, FilestorConfigError, FilestorHttpError, FilestorTimeoutError, FilestorUnsupportedError, FilestorValidationError } = client;
const origin = 'https://app.filestor.example';
const tokenA = 'fst_pat_v1_' + 'AbCdEfGhIjKlMnOpQrStUv' + '.' + 'a'.repeat(21) + '_-' + 'Z'.repeat(20);
const tokenB = 'fst_pat_v1_' + 'B'.repeat(22) + '.' + '9'.repeat(43);
const tokenClient = (fetch, getToken, extra = {}) => createClient({ baseUrl: origin, auth: { mode: 'apiToken', token: { getToken } }, fetch, ...extra });
const organizations = { organizations: [] };
const privateHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const released = Object.keys(catalog).filter((id) => catalog[id]['x-filestor-execution'].modes.apiToken.credentials === 'api-token').sort();
const blocked = Object.keys(catalog).filter((id) => catalog[id]['x-filestor-execution'].modes.apiToken.reason === 'api-token-proof-blocked').sort();

test('the 114 released operations and the 20 proof-blocked ones are exactly the token-mapped operations', () => {
  // 72 at the token release; SDK update PR 4 adds the three J/2 operations, PR 5 the three F/2a token branches, PR 6 the G/1 list and cancel, Board I2a the fifteen reads, I2b the ten writes, I2c the ten management operations; the ae37e8a re-pin drops two reads and three management operations.
  assert.equal(released.length, 114); assert.equal(blocked.length, 20);
  const mapped = Object.keys(catalog).filter((id) => catalog[id]['x-filestor-auth'].accepted.includes('apiToken')).sort();
  assert.deepEqual([...released, ...blocked].sort(), mapped);
  for (const id of released) assert.equal(catalog[id]['x-filestor-logical-action'].executionSupported, true, id);
  for (const id of blocked) assert.equal(catalog[id]['x-filestor-logical-action'].executionSupported, false, id);
});

test('a released operation carries exactly Authorization: Bearer <token>, and nothing else credential-bearing', async () => {
  const contexts = [];
  const receivers = [];
  const { fetch, calls } = fakeFetch(() => json(200, organizations, { ...privateHeaders, 'set-cookie': 'sid=' + secret }));
  const filestor = tokenClient(fetch, function (context) { receivers.push(this); contexts.push(context); return tokenA; });
  const result = await filestor.call('account.organizations.list');
  assert.deepEqual(result.data, organizations);
  assert.equal(calls.length, 1);
  const headers = calls[0].init.headers;
  assert.equal(headers.get('authorization'), 'Bearer ' + tokenA);
  for (const name of ['cookie', 'origin', 'referer', 'x-agent-id', 'x-agent-secret', 'x-filestor-action-proof']) assert.equal(headers.get(name), null, name);
  assert.equal(calls[0].init.redirect, 'manual');
  // Called once, as a plain function, with the origin and the attempt signal.
  assert.deepEqual(receivers, [undefined]);
  assert.equal(contexts.length, 1);
  assert.deepEqual(Object.keys(contexts[0]).sort(), ['origin', 'signal']);
  assert.equal(contexts[0].origin, origin); assert(contexts[0].signal instanceof AbortSignal); assert(Object.isFrozen(contexts[0]));
  // The token appears in no result field.
  assert(!JSON.stringify(result).includes(tokenA));
});

test('the provider is called per attempt only for api-token operations; a retry attempt sends the rotated token', async () => {
  const tokens = [tokenA, tokenB];
  let calls = 0;
  const provider = async () => tokens[calls++];
  const flaky = fakeFetch((url, init, all) => all.length === 1 ? json(503, { error: 'Organization operation is temporarily unavailable', code: 'ACCOUNT_ORGANIZATIONS_UNAVAILABLE' }) : json(200, organizations, privateHeaders));
  const filestor = tokenClient(flaky.fetch, provider, { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } });
  await filestor.call('account.organizations.list');
  assert.deepEqual(flaky.calls.map((call) => call.init.headers.get('authorization')), ['Bearer ' + tokenA, 'Bearer ' + tokenB]);
  assert.equal(calls, 2);
  // Public, gated, proof-blocked and invalid-input calls never reach the provider.
  let reached = 0;
  const spy = fakeFetch(() => json(200, { status: 'ok' }));
  const counting = tokenClient(spy.fetch, () => { reached += 1; return tokenA; });
  await counting.call('system.health');
  assert.equal(spy.calls[0].init.headers.get('authorization'), null);
  for (const id of ['roots.create', 'publish.setSlug', 'agentReleases.publish', 'auth.getSession', 'organization.list', 'signup.startGoogle', 'agents.enroll']) {
    await rejection(counting.call(id, {}), FilestorUnsupportedError, 'UNSUPPORTED_AUTH_MODE');
  }
  await rejection(counting.call('account.organizationSlugs.check', { body: { slug: 'Not A Slug' } }), FilestorValidationError, 'INVALID_INPUT');
  await rejection(counting.call('account.organizations.list', { query: { extra: '1' } }), FilestorValidationError, 'INVALID_INPUT');
  assert.equal(reached, 0); assert.equal(spy.calls.length, 1);
});

test('every proof-blocked operation is refused before the provider and fetch', async () => {
  let reached = 0;
  const spy = fakeFetch(() => assert.fail('fetch must not be called'));
  const filestor = tokenClient(spy.fetch, () => { reached += 1; return tokenA; });
  for (const id of blocked) {
    const error = await rejection(filestor.call(id, {}), FilestorUnsupportedError, 'UNSUPPORTED_AUTH_MODE');
    assert.equal(error.reason, 'api-token-proof-blocked', id);
  }
  assert.equal(reached, 0); assert.equal(spy.calls.length, 0);
});

test('X-Filestor-Action-Proof is never sent: a released operation refuses it as undeclared input', async () => {
  const spy = fakeFetch(() => assert.fail('fetch must not be called'));
  let reached = 0;
  const filestor = tokenClient(spy.fetch, () => { reached += 1; return tokenA; });
  const reference = 'A'.repeat(21) + 'Q';
  for (const id of ['account.organizations.list', 'principal.get', 'files.listPage']) {
    const input = id === 'files.listPage' ? { query: { path: '' }, headers: { 'X-Filestor-Action-Proof': reference } } : { headers: { 'X-Filestor-Action-Proof': reference } };
    await rejection(filestor.call(id, input), FilestorValidationError, 'INVALID_INPUT');
  }
  // Nor can input name Authorization or Cookie to mix credentials.
  for (const name of ['Authorization', 'Cookie', 'X-Agent-Id']) {
    await rejection(filestor.call('account.organizations.list', { headers: { [name]: 'x' } }), FilestorValidationError, 'INVALID_INPUT');
  }
  assert.equal(reached, 0); assert.equal(spy.calls.length, 0);
});

test('provider failures are value-free TOKEN_PROVIDER_FAILED before dispatch, never retried', async () => {
  const malformed = ['', tokenA + ' ', ' ' + tokenA, 'Bearer ' + tokenA, tokenA.toUpperCase(), 'FST_PAT_V1_' + tokenA.slice(11), tokenA.replace('.', ''),
    'fst_pat_v1_' + 'A'.repeat(21) + '.' + 'a'.repeat(43), 'fst_pat_v1_' + 'A'.repeat(22) + '.' + 'a'.repeat(44), tokenA.replace('Ab', 'A+'),
    'fst_pat_v2_' + tokenA.slice(11), secret];
  const providers = [
    () => { throw new Error(secret); }, async () => { throw new Error(secret); }, () => Promise.reject(secret), () => 42, async () => null,
    () => ({ token: tokenA }), () => ({ then: (resolve) => resolve(7) }), ...malformed.map((value) => async () => value), ...malformed.map((value) => () => value),
  ];
  for (const provider of providers) {
    const spy = fakeFetch(() => assert.fail('fetch must not be called'));
    const filestor = tokenClient(spy.fetch, provider, { retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } });
    const error = await rejection(filestor.call('account.organizations.list'), FilestorConfigError, 'TOKEN_PROVIDER_FAILED', { leaks: [tokenA, 'Bearer'] });
    assert.equal(error.operationId, 'account.organizations.list'); assert.equal(error.outcomeUnknown, false);
    assert.equal(error.message, 'The configured API token provider failed');
    assert.deepEqual(Object.keys(error.toJSON()).sort(), ['code', 'message', 'name', 'operationId', 'outcomeUnknown']);
    assert.equal(spy.calls.length, 0);
  }
});

test('a provider pending past the deadline or the caller abort fails before dispatch, and a late rejection is absorbed', async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const before = timers();
    const spy = fakeFetch(() => assert.fail('fetch must not be called'));
    let rejectLate;
    const slow = tokenClient(spy.fetch, () => new Promise((resolve, reject) => { rejectLate = reject; }));
    const timeout = await rejection(slow.call('account.organizations.create', { body: { name: 'Acme', slug: 'acme' } }, { timeoutMs: 20 }), FilestorTimeoutError, 'TIMEOUT');
    assert.equal(timeout.outcomeUnknown, false);
    rejectLate(new Error(secret));
    const controller = new AbortController();
    let signalSeen;
    const aborting = tokenClient(spy.fetch, ({ signal }) => { signalSeen = signal; return new Promise(() => {}); });
    const pending = aborting.call('account.organizations.list', undefined, { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    const aborted = await rejection(pending, FilestorAbortError, 'ABORTED');
    assert.equal(aborted.outcomeUnknown, false);
    assert.equal(signalSeen.aborted, true, 'the provider sees the attempt signal abort');
    // A provider that honours the signal and rejects is the same timeout.
    const honouring = tokenClient(spy.fetch, ({ signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error(secret)))));
    await rejection(honouring.call('account.organizations.list', undefined, { timeoutMs: 10 }), FilestorTimeoutError, 'TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(spy.calls.length, 0); assert.equal(unhandled, 0); assert.equal(timers(), before);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('revocation, scope and proof refusals are never retried, re-call no provider and leak no token', async () => {
  for (const [status, body] of [
    [401, { error: 'Invalid API token', code: 'INVALID_API_TOKEN' }],
    [403, { error: 'API token has insufficient scope', code: 'INSUFFICIENT_SCOPE' }],
    [403, { error: 'Authentication method is not allowed for this operation', code: 'AUTH_METHOD_NOT_ALLOWED' }],
  ]) {
    let provided = 0;
    const { fetch, calls } = fakeFetch(() => json(status, body, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }));
    const filestor = tokenClient(fetch, () => { provided += 1; return tokenA; }, { retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 } });
    const error = await rejection(filestor.call('account.organizations.list'), FilestorHttpError, 'HTTP', { leaks: [tokenA] });
    assert.deepEqual([error.status, error.serverCode, error.message, error.outcomeUnknown], [status, body.code, body.error, false]);
    assert.equal(calls.length, 1); assert.equal(provided, 1);
  }
  // A released mutation is dispatched once whatever the policy; its failure is outcome-unknown.
  let provided = 0;
  const { fetch, calls } = fakeFetch(() => json(503, { error: 'Organization operation is temporarily unavailable', code: 'ACCOUNT_ORGANIZATIONS_UNAVAILABLE' },
    { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }));
  const filestor = tokenClient(fetch, () => { provided += 1; return tokenA; }, { retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 } });
  const error = await rejection(filestor.call('account.organizations.create', { body: { name: 'Acme', slug: 'acme' } }), FilestorHttpError, 'HTTP', { leaks: [tokenA] });
  assert.deepEqual([error.status, error.serverCode, error.outcomeUnknown], [503, 'ACCOUNT_ORGANIZATIONS_UNAVAILABLE', true]);
  assert.equal(calls.length, 1); assert.equal(provided, 1);
});

test('a redirect answering a released read is returned, never followed, and the bearer is sent once', async () => {
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/signed?sig=' + secret, 'cache-control': 'no-store' } }));
  const filestor = tokenClient(fetch, () => tokenA);
  const result = await filestor.call('files.content', { query: { path: '/root/a.bin' } });
  assert.equal(result.kind, 'redirect');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.get('authorization'), 'Bearer ' + tokenA);
  assert.equal(calls[0].init.redirect, 'manual');
});
