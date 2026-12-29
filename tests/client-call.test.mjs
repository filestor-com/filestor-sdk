import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { catalog, client, compiledDirectory, config, serialize, transport } from './fixtures/client-modules.mjs';
import { fakeFetch, json, rejection, secret, timers } from './fixtures/client-wire.mjs';

// Typed-client PR 3 (docs/design/typed-client.md sections 2, 3.3, 4.1, 4.4,
// 8 and 11): createClient in none mode and the public call, configuration
// validation, runtime feature checks and loopback wire behavior.
const { createClient, FilestorConfigError, FilestorUnsupportedError, FilestorValidationError, FilestorAbortError } = client;
const origin = 'https://app.filestor.example';
const base = (fetch, extra = {}) => ({ baseUrl: origin, auth: { mode: 'none' }, fetch, ...extra });
const publicIds = Object.entries(catalog).filter(([, operation]) => operation['x-filestor-execution'].modes.none.state === 'supported').map(([id]) => id).sort();

test('exactly the 25 public operations are executable in none mode', () => {
  assert.equal(publicIds.length, 25);
  for (const id of ['system.health', 'auth.getConfig', 'shares.getPublicInfo', 'shares.getPublicDownload', 'setup.create', 'stripe.createSignupCheckout']) assert(publicIds.includes(id), id);
});

test('public calls run end to end with no credentials', async () => {
  const { fetch, calls } = fakeFetch((url) => url.endsWith('/api/health') ? json(200, { status: 'ok' })
    : json(200, { filename: 'a.txt', size: null, expiresAt: null }, { 'set-cookie': 'sid=' + secret }));
  const filestor = createClient(base(fetch));
  assert(Object.isFrozen(filestor)); assert.deepEqual(Object.keys(filestor), ['call']);
  const health = await filestor.call('system.health');
  assert.deepEqual({ ...health }, { kind: 'data', status: 200, data: { status: 'ok' }, headers: {} });
  const info = await filestor.call('shares.getPublicInfo', { path: { token: 'tok/en' } }, { timeoutMs: 1000 });
  assert.deepEqual(info.data, { filename: 'a.txt', size: null, expiresAt: null });
  assert.deepEqual(info.headers, {}, 'Set-Cookie is never returned');
  assert.equal(calls[1].url, origin + '/api/share/tok%2Fen/info');
  for (const call of calls) for (const name of ['cookie', 'authorization', 'origin', 'referer']) assert.equal(call.init.headers.get(name), null);
});

test('Origin is sent on non-GET requests only when a frontend Origin is configured, and outcomes are attached', async () => {
  const checkout = { clientSecret: 'cs', sessionId: 'sess' };
  const { fetch, calls } = fakeFetch(() => json(200, checkout));
  const input = { body: { intentToken: 'A'.repeat(43), plan: 'team' } };
  const withOrigin = createClient(base(fetch, { frontendOrigin: 'https://web.filestor.example/' }));
  const result = await withOrigin.call('stripe.createSignupCheckout', input);
  assert.deepEqual(result.outcome, { kind: 'user-action-required', reason: 'elements-checkout-required' });
  assert.equal(calls[0].init.headers.get('origin'), 'https://web.filestor.example');
  await createClient(base(fetch)).call('stripe.createSignupCheckout', input);
  assert.equal(calls[1].init.headers.get('origin'), null);
  const reads = fakeFetch(() => json(200, { status: 'ok' }));
  await createClient(base(reads.fetch, { frontendOrigin: 'https://web.filestor.example' })).call('system.health');
  assert.equal(reads.calls[0].init.headers.get('origin'), null);
});

test('an HTTP error for a public mutation leaves its outcome unknown and copies no server text', async () => {
  const { fetch } = fakeFetch(() => json(409, { error: 'Setup already completed for ' + secret }));
  const error = await rejection(createClient(base(fetch)).call('setup.create', { body: { email: 'a@example.com', username: 'a', password: secret, organizationName: 'o' } }),
    client.FilestorHttpError, 'HTTP');
  assert.equal(error.status, 409); assert.equal(error.outcomeUnknown, true); assert.equal(error.message, 'HTTP 409');
});

test('unknown, non-string and gated operations fail before the network and never keep the caller value', async () => {
  const { fetch, calls } = fakeFetch(() => assert.fail('fetch must not be called'));
  const filestor = createClient(base(fetch));
  let coerced = 0;
  const hostile = { toString() { coerced += 1; return 'system.health'; } };
  for (const id of [secret, hostile, 1, null, undefined, Symbol('x'), 'toString', '__proto__', 'constructor']) {
    const error = await rejection(filestor.call(id), FilestorUnsupportedError, 'UNKNOWN_OPERATION');
    assert.equal(error.operationId, null); assert.equal(error.mode, 'none');
  }
  assert.equal(coerced, 0);
  for (const [id, reason] of [['files.listPage', 'principal-not-accepted'], ['auth.signInEmail', 'session-transport-required'], ['auth.getSession', 'session-transport-required'],
    ['signup.startGoogle', 'browser-only'], ['agents.enroll', 'infrastructure'], ['principal.get', 'principal-not-accepted']]) {
    const error = await rejection(filestor.call(id, {}), FilestorUnsupportedError, 'UNSUPPORTED_AUTH_MODE');
    assert.equal(error.reason, reason); assert.equal(error.operationId, id); assert.equal(error.outcomeUnknown, false);
  }
  // Input and options are validated before the network.
  await rejection(filestor.call('shares.getPublicInfo', { path: { token: '..' } }), FilestorValidationError, 'INVALID_INPUT');
  await rejection(filestor.call('system.health', {}, { extra: secret }), FilestorValidationError, 'INVALID_INPUT');
  const retryError = await rejection(filestor.call('system.health', {}, { retry: { maxAttempts: 6 } }), FilestorValidationError, 'INVALID_INPUT');
  assert.deepEqual(retryError.issues, [{ location: 'options', pointer: '/retry/maxAttempts', keyword: 'range' }]);
  await filestor.call('system.health', {}, { retry: false }).catch(() => {});
  // A policy on a non-retry-safe operation is accepted and has no effect.
  await filestor.call('auth.requestPasswordReset', { body: { email: 'a@example.com' } }, { retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 } }).catch(() => {});
  assert.equal(calls.length, 2, 'only the valid retry:false and retry-policy calls reach fetch, once each');
});

test('a pre-aborted caller signal fails after validation and before fetch', async () => {
  const baseline = timers();
  const { fetch, calls } = fakeFetch(() => assert.fail('fetch must not be called'));
  const caller = new AbortController(); caller.abort();
  const error = await rejection(createClient(base(fetch)).call('auth.requestPasswordReset', { body: { email: 'a@example.com' } }, { signal: caller.signal }),
    FilestorAbortError, 'ABORTED', { baseline });
  assert.equal(error.outcomeUnknown, false); assert.equal(calls.length, 0);
  // Validation still comes first.
  await rejection(createClient(base(fetch)).call('auth.requestPasswordReset', { body: {} }, { signal: caller.signal }), FilestorValidationError);
  // A forged signal is refused by the snapshot brand check.
  await rejection(createClient(base(fetch)).call('system.health', {}, { signal: { aborted: false } }), FilestorValidationError);
});

test('configuration accept and reject matrix', () => {
  const fetch = async () => json(200, { status: 'ok' });
  for (const config of [base(fetch), base(fetch, { baseUrl: 'https://app.filestor.example/' }), base(fetch, { baseUrl: 'https://app.filestor.example:8443' }),
    base(fetch, { baseUrl: 'http://localhost:3000', allowLocalhostHttp: true }), base(fetch, { baseUrl: 'http://127.0.0.1:1', allowLocalhostHttp: true }),
    base(fetch, { baseUrl: 'http://[::1]:8080/', allowLocalhostHttp: true }), base(fetch, { frontendOrigin: 'https://web.example' }),
    base(fetch, { timeoutMs: 1, maxJsonBytes: 1024, maxErrorBodyBytes: 0, retry: false }), base(fetch, { timeoutMs: 600_000, maxJsonBytes: 268_435_456, maxErrorBodyBytes: 1_048_576 }),
    base(fetch, { retry: { maxAttempts: 2 } }), base(fetch, { retry: {} }), base(fetch, { retry: Object.assign(Object.create(null), { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 0 }) }),
    Object.assign(Object.create(null), base(fetch))]) {
    assert.equal(typeof createClient(config).call, 'function');
  }
  const invalid = [
    undefined, null, 'https://app.filestor.example', [], base(fetch, { baseUrl: undefined }), { auth: { mode: 'none' }, fetch },
    base(fetch, { baseUrl: 'http://app.filestor.example' }), base(fetch, { baseUrl: 'http://localhost:3000' }), base(fetch, { baseUrl: 'http://10.0.0.1', allowLocalhostHttp: true }),
    base(fetch, { baseUrl: 'https://user:' + secret + '@app.filestor.example' }), base(fetch, { baseUrl: 'https://app.filestor.example?' }),
    base(fetch, { baseUrl: 'https://app.filestor.example#' }), base(fetch, { baseUrl: 'https://app.filestor.example/api' }),
    base(fetch, { baseUrl: 'https://app.filestor.example/./' }), base(fetch, { baseUrl: 'https://app.filestor.example\\' }),
    base(fetch, { baseUrl: ' https://app.filestor.example' }), base(fetch, { baseUrl: 'https://app.filestor.example\n' }), base(fetch, { baseUrl: 'https://app\tfilestor.example' }),
    base(fetch, { baseUrl: 'ftp://app.filestor.example' }), base(fetch, { baseUrl: 'https:app.filestor.example' }), base(fetch, { baseUrl: 'https://' }),
    base(fetch, { frontendOrigin: 'https://web.example/path' }), base(fetch, { frontendOrigin: 1 }), base(fetch, { allowLocalhostHttp: 'yes' }),
    base(fetch, { fetch: 'fetch' }), base(fetch, { fetch: undefined }), base(fetch, { timeoutMs: 0 }), base(fetch, { timeoutMs: 600_001 }), base(fetch, { timeoutMs: 1.5 }),
    base(fetch, { maxJsonBytes: 1023 }), base(fetch, { maxErrorBodyBytes: -1 }), base(fetch, { maxErrorBodyBytes: 1_048_577 }),
    base(fetch, { retry: true }), base(fetch, { retry: null }), base(fetch, { retry: undefined }), base(fetch, { retry: { maxAttempts: 1 } }),
    base(fetch, { retry: { maxAttempts: 2.5 } }), base(fetch, { retry: { baseDelayMs: 10, maxDelayMs: 5 } }), base(fetch, { retry: { baseDelayMs: 10_000 } }),
    base(fetch, { retry: { maxRetryAfterMs: -1 } }), base(fetch, { retry: { [secret]: 1 } }), base(fetch, { retry: Object.create({ maxAttempts: 2 }) }),
    base(fetch, { extra: 1 }), base(fetch, { token: secret }),
    // Mixed or misplaced auth fields (session and apiToken matrices are in
    // client-session.test.mjs).
    base(fetch, { auth: { mode: 'none', cookies: {} } }), base(fetch, { auth: { mode: 'none', token: {} } }), base(fetch, { auth: {} }), base(fetch, { auth: 'none' }),
    base(fetch, { auth: Object.assign(Object.create({ mode: 'none' })) }),
  ];
  for (const config of invalid) {
    let caught;
    try { createClient(config); } catch (error) { caught = error; }
    assert(caught instanceof FilestorConfigError, `expected INVALID_CONFIG for ${String(config?.baseUrl)}`);
    assert.equal(caught.code, 'INVALID_CONFIG'); assert.equal(caught.operationId, null);
    assert(!JSON.stringify(caught).includes(secret));
  }
  // Accessors are refused without being called; inherited fields are never read.
  let read = 0;
  const accessor = base(fetch); Object.defineProperty(accessor, 'baseUrl', { enumerable: true, get() { read += 1; return origin; } });
  assert.throws(() => createClient(accessor), FilestorConfigError);
  assert.equal(read, 0);
  const inherited = Object.create({ baseUrl: origin }); inherited.auth = { mode: 'none' }; inherited.fetch = fetch;
  assert.throws(() => createClient(inherited), FilestorConfigError);
  class Config { constructor() { Object.assign(this, base(fetch)); } }
  assert.throws(() => createClient(new Config()), FilestorConfigError);
});

test('the default fetch is captured once at construction', async () => {
  const original = globalThis.fetch;
  const seen = [];
  try {
    globalThis.fetch = async (url) => { seen.push(['first', url]); return json(200, { status: 'ok' }); };
    const filestor = createClient({ baseUrl: origin, auth: { mode: 'none' } });
    globalThis.fetch = async () => assert.fail('a replaced global fetch must not be used');
    await filestor.call('system.health');
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(seen, [['first', origin + '/api/health']]);
});

test('importing succeeds on a runtime missing a required global, and createClient fails closed', () => {
  const entry = pathToFileURL(path.join(compiledDirectory, 'client/index.js')).href;
  // Members first, so removing every global at once can delete them all.
  const removals = {
    getSetCookie: 'delete Headers.prototype.getSetCookie', 'AbortSignal.any': 'delete AbortSignal.any', fetch: 'delete globalThis.fetch',
    'Blob.prototype.stream': 'delete Blob.prototype.stream', 'crypto.getRandomValues': 'delete Crypto.prototype.getRandomValues',
    Headers: 'delete globalThis.Headers', Blob: 'delete globalThis.Blob', AbortSignal: 'delete globalThis.AbortSignal',
    AbortController: 'delete globalThis.AbortController', ReadableStream: 'delete globalThis.ReadableStream',
    URL: 'delete globalThis.URL', URLSearchParams: 'delete globalThis.URLSearchParams', TextDecoder: 'delete globalThis.TextDecoder',
    TextEncoder: 'delete globalThis.TextEncoder', crypto: 'delete globalThis.crypto', isWellFormed: 'delete String.prototype.isWellFormed',
  };
  const script = `
    const removals = ${JSON.stringify(removals)};
    const results = {};
    const Crypto = globalThis.crypto.constructor;
    const saved = { fetch: globalThis.fetch, Headers, getSetCookie: Headers.prototype.getSetCookie, Blob, stream: Blob.prototype.stream, AbortSignal,
      any: AbortSignal.any, AbortController, ReadableStream, URL, URLSearchParams, TextDecoder, TextEncoder, isWellFormed: String.prototype.isWellFormed,
      crypto: Object.getOwnPropertyDescriptor(globalThis, 'crypto'), getRandomValues: Crypto.prototype.getRandomValues };
    const restore = () => {
      Object.assign(globalThis, { fetch: saved.fetch, Headers: saved.Headers, Blob: saved.Blob, AbortSignal: saved.AbortSignal,
        AbortController: saved.AbortController, ReadableStream: saved.ReadableStream, URL: saved.URL, URLSearchParams: saved.URLSearchParams, TextDecoder: saved.TextDecoder,
        TextEncoder: saved.TextEncoder });
      Object.defineProperty(globalThis, 'crypto', saved.crypto);
      saved.Headers.prototype.getSetCookie = saved.getSetCookie; saved.AbortSignal.any = saved.any; String.prototype.isWellFormed = saved.isWellFormed;
      saved.Blob.prototype.stream = saved.stream; Crypto.prototype.getRandomValues = saved.getRandomValues;
    };
    // Import with every global removed at once.
    for (const removal of Object.values(removals)) eval(removal);
    const sdk = await import(${JSON.stringify(entry)});
    restore();
    const config = { baseUrl: 'https://app.filestor.example', auth: { mode: 'none' }, fetch: async () => { throw new Error('no network'); } };
    for (const [name, removal] of Object.entries(removals)) {
      eval(removal);
      try { sdk.createClient(config); results[name] = 'created'; } catch (error) { results[name] = error.code; }
      restore();
    }
    results.restored = typeof sdk.createClient(config).call;
    process.stdout.write(JSON.stringify(results));
  `;
  const output = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }));
  assert.deepEqual(output, { ...Object.fromEntries(Object.keys(removals).map((name) => [name, 'INVALID_CONFIG'])), restored: 'function' });
});

async function loopback(handler, run) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
      handler(request, response);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    await run(`http://127.0.0.1:${port}`, requests);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('loopback: manual redirect is returned and never followed by the real fetch', async () => {
  const destination = 'http://10.255.255.1/private?capability=' + secret;
  await loopback((request, response) => { response.writeHead(302, { Location: destination }); response.end('moved'); }, async (url, requests) => {
    const filestor = createClient({ baseUrl: url, allowLocalhostHttp: true, auth: { mode: 'none' } });
    const result = await filestor.call('shares.getPublicDownload', { path: { token: 'tok' } });
    assert.deepEqual({ ...result }, { kind: 'redirect', status: 302, location: destination, headers: { Location: destination } });
    assert.equal(requests.length, 1); assert.equal(requests[0].url, '/api/share/tok/download');
  });
});

test('loopback: body-bearing DELETE and Origin reach the server through the real fetch', async () => {
  await loopback((request, response) => { response.writeHead(500, { 'content-type': 'text/plain' }); response.end(secret); }, async (url, requests) => {
    const settings = config.clientSettings({ baseUrl: url, allowLocalhostHttp: true, auth: { mode: 'none' }, frontendOrigin: 'https://web.filestor.example' });
    const prepared = serialize.prepare('files.delete', catalog['files.delete'], { body: { path: '/root/a.txt' }, mediaType: 'application/json' }, url);
    await rejection(transport.send(settings, 'files.delete', catalog['files.delete'], prepared, {}), client.FilestorHttpError);
    assert.equal(requests[0].method, 'DELETE'); assert.equal(requests[0].body, '{"path":"/root/a.txt"}');
    assert.equal(requests[0].headers['content-type'], 'application/json');
    assert.equal(requests[0].headers.origin, 'https://web.filestor.example');
    assert.equal(requests[0].headers.cookie, undefined); assert.equal(requests[0].headers.authorization, undefined);
    const filestor = createClient({ baseUrl: url, allowLocalhostHttp: true, auth: { mode: 'none' }, frontendOrigin: 'https://web.filestor.example' });
    await rejection(filestor.call('auth.requestPasswordReset', { body: { email: 'a@example.com' } }), client.FilestorHttpError);
    assert.equal(requests[1].headers.origin, 'https://web.filestor.example'); assert.equal(requests[1].headers.referer, undefined);
  });
});

// FIX-65: a delegated status whose handler throws fixed Better Auth codes
// declares them, so the {code, message} body's code and fixed text survive.
test('declared Better Auth {code, message} errors keep serverCode and the fixed message; opaque statuses stay code-free', async () => {
  const cases = [
    ['auth.isUsernameAvailable', { body: { username: 'a-b' } }, 422, 'INVALID_USERNAME', 'Username is invalid'],
    ['auth.isUsernameAvailable', { body: { username: 'ab' } }, 422, 'USERNAME_TOO_SHORT', 'Username is too short'],
    ['auth.resetPassword', { body: { newPassword: 'synthetic-new', token: 'synthetic-reset' } }, 400, 'INVALID_TOKEN', 'Invalid token'],
    ['auth.requestPasswordReset', { body: { email: 'a@example.com' } }, 400, 'RESET_PASSWORD_DISABLED', 'Reset password isn\'t enabled'],
    ['auth.resetPasswordRecovery', { body: { token: 'synthetic-reset', newPassword: 'synthetic-new', revokeAllApiTokens: false } }, 500,
      'PASSWORD_RESET_UNAVAILABLE', 'Password reset could not be completed'],
  ];
  for (const [id, input, status, code, text] of cases) {
    const filestor = createClient(base(fakeFetch(() => json(status, { message: text, code })).fetch));
    const error = await rejection(filestor.call(id, input), client.FilestorHttpError, 'HTTP');
    assert.deepEqual([error.status, error.serverCode, error.message], [status, code, text], id);
  }
  // A code outside the declared branches still passes the pattern check, but its text is not contract-fixed, so it is not copied.
  const other = createClient(base(fakeFetch(() => json(422, { message: 'Synthetic ' + secret, code: 'SYNTHETIC_CODE' })).fetch));
  const unlisted = await rejection(other.call('auth.isUsernameAvailable', { body: { username: 'a-b' } }), client.FilestorHttpError, 'HTTP');
  assert.deepEqual([unlisted.serverCode, unlisted.message], ['SYNTHETIC_CODE', 'HTTP 422']);
  // A status that stays opaque reads no code from a JSON body.
  const opaque = createClient(base(fakeFetch(() => json(400, { message: 'Synthetic', code: 'VALIDATION_ERROR' })).fetch));
  const unread = await rejection(opaque.call('auth.isUsernameAvailable', { body: { username: 'a-b' } }), client.FilestorHttpError, 'HTTP');
  assert.deepEqual([unread.status, unread.serverCode, unread.message], [400, null, 'HTTP 400']);
  // A code that fails the pattern is dropped.
  const odd = createClient(base(fakeFetch(() => json(422, { message: 'Username is invalid', code: 'invalid username' })).fetch));
  assert.equal((await rejection(odd.call('auth.isUsernameAvailable', { body: { username: 'a-b' } }), client.FilestorHttpError, 'HTTP')).serverCode, null);
});
