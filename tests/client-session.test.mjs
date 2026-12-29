import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { catalog, client, config, transport } from './fixtures/client-modules.mjs';
import { fakeFetch, json, rejection, secret, timers, trackedBody } from './fixtures/client-wire.mjs';

// Typed-client PR 4 (docs/design/typed-client.md sections 3.3, 4, 7, 10 and
// 11): session and apiToken configuration, the session jar on every status,
// Origin, caller-supplied jar guards, URL isolation and the token client,
// through the public call with injected fetch fakes and a loopback server.
const {
  createClient, createMemoryCookieJar, FilestorConfigError, FilestorHttpError, FilestorProtocolError, FilestorTransportError, FilestorUnsupportedError,
} = client;
const origin = 'https://app.filestor.example';
const frontend = 'https://web.filestor.example';
const sessionConfig = (fetch, cookies = createMemoryCookieJar(), extra = {}) => ({ baseUrl: origin, frontendOrigin: frontend, auth: { mode: 'session', cookies }, fetch, ...extra });
const tokenConfig = (fetch, token = { getToken: async () => assert.fail('the token provider must never be called') }, extra = {}) => ({ baseUrl: origin, auth: { mode: 'apiToken', token }, fetch, ...extra });
const ids = (mode) => Object.entries(catalog).filter(([, operation]) => operation['x-filestor-execution'].modes[mode].state === 'supported').map(([id]) => id).sort();
const listing = { entries: [], nextCursor: null };
const signIn = { mediaType: 'application/json', body: { email: 'a@example.com', password: secret } };
const noHeader = (call, name) => assert.equal(call.init.headers.get(name), null, `${name} must not be sent`);

test('exact supported sets: 209 session, 138 apiToken (25 with no credentials, 113 with the token)', () => {
  const session = ids('session');
  assert.equal(session.length, 209);
  assert.deepEqual(Object.keys(catalog).filter((id) => !session.includes(id)).sort(), ['account.organizationSlugs.check', 'account.organizations.create', 'account.organizations.leave', 'account.organizations.list', 'account.sessions.list', 'account.sessions.revoke', 'account.sessions.revokeAll', 'agents.enroll', 'apiToken.actionProof.cancel', 'apiToken.actionProof.get', 'apiToken.owned.list', 'apiToken.owned.rename',
    'apiToken.owned.revoke', 'apiToken.self.get', 'apiToken.self.revoke', 'invitation.startGoogle', 'organization.bound.delete', 'organization.bound.update',
    'organization.invitations.cancel', 'organization.invitations.create', 'signup.startGoogle']);
  const publicIds = ids('apiToken').filter((id) => catalog[id]['x-filestor-execution'].modes.apiToken.credentials === 'none');
  assert.deepEqual(publicIds, ids('none'));
  assert.equal(ids('apiToken').length, 138);
  for (const operation of Object.values(catalog)) {
    const { session: s, apiToken: t } = operation['x-filestor-execution'].modes;
    if (s.state === 'supported') assert.equal(s.credentials, 'session-cookies');
    // Section 15: api-token exactly for operations that accept an API token.
    if (t.state === 'supported') assert.equal(t.credentials, operation['x-filestor-auth'].accepted.includes('apiToken') ? 'api-token' : 'none');
  }
});

test('session and apiToken configuration accept and reject matrix', () => {
  const fetch = async () => json(200, { status: 'ok' });
  const jar = { cookieHeader: () => undefined, applySetCookie: () => undefined };
  for (const value of [sessionConfig(fetch), sessionConfig(fetch, jar), sessionConfig(fetch, Object.assign(Object.create(null), jar)),
    sessionConfig(fetch, { ...jar, extra: 1 }), sessionConfig(fetch, undefined, { frontendOrigin: 'https://app.filestor.example/' }),
    sessionConfig(fetch, undefined, { baseUrl: 'http://localhost:3000', frontendOrigin: 'http://localhost:5173', allowLocalhostHttp: true }),
    tokenConfig(fetch), tokenConfig(fetch, { getToken() { return Promise.resolve('t'); }, extra: 1 })]) {
    assert.equal(typeof createClient(value).call, 'function');
  }
  let getterReads = 0;
  const accessorJar = { applySetCookie: () => undefined }; Object.defineProperty(accessorJar, 'cookieHeader', { enumerable: true, get() { getterReads += 1; return () => undefined; } });
  const accessorToken = {}; Object.defineProperty(accessorToken, 'getToken', { enumerable: true, get() { getterReads += 1; return async () => secret; } });
  class Jar { cookieHeader() { return undefined; } applySetCookie() {} }
  const invalid = [
    // session needs a jar and a trusted frontend Origin.
    { baseUrl: origin, auth: { mode: 'session', cookies: jar }, fetch }, sessionConfig(fetch, undefined, { frontendOrigin: 'https://web.example/path' }),
    sessionConfig(fetch, undefined, { frontendOrigin: 'http://web.example' }), sessionConfig(fetch, {}), sessionConfig(fetch, null), sessionConfig(fetch, 'jar'),
    sessionConfig(fetch, { cookieHeader: () => undefined }), sessionConfig(fetch, { applySetCookie: () => undefined }),
    sessionConfig(fetch, { cookieHeader: 'x', applySetCookie: () => undefined }), sessionConfig(fetch, accessorJar), sessionConfig(fetch, new Jar()),
    sessionConfig(fetch, Object.create(jar)),
    // Mixed fields of another mode.
    { ...sessionConfig(fetch), auth: { mode: 'session', cookies: jar, token: { getToken: async () => secret } } },
    { ...sessionConfig(fetch), auth: { mode: 'session' } }, { ...sessionConfig(fetch), auth: { mode: 'none', cookies: jar } },
    { ...tokenConfig(fetch), auth: { mode: 'apiToken', token: { getToken: async () => secret }, cookies: jar } },
    { ...tokenConfig(fetch), auth: { mode: 'apiToken' } }, { ...tokenConfig(fetch), auth: { mode: 'none', token: { getToken: async () => secret } } },
    tokenConfig(fetch, undefined, { frontendOrigin: frontend }), tokenConfig(fetch, {}), tokenConfig(fetch, { getToken: secret }), tokenConfig(fetch, accessorToken),
    tokenConfig(fetch, null), tokenConfig(fetch, secret), { ...tokenConfig(fetch), token: secret }, { ...sessionConfig(fetch), cookies: jar },
    { ...sessionConfig(fetch), auth: { mode: 'Session', cookies: jar } }, { ...sessionConfig(fetch), auth: { mode: 'session', cookies: jar, extra: 1 } },
  ];
  for (const value of invalid) {
    let caught;
    try { createClient(value); } catch (error) { caught = error; }
    assert(caught instanceof FilestorConfigError, `expected INVALID_CONFIG for ${JSON.stringify(Object.keys(value.auth ?? {}))}`);
    assert.equal(caught.code, 'INVALID_CONFIG'); assert.equal(caught.operationId, null);
    assert(!JSON.stringify(caught).includes(secret) && !caught.message.includes(secret));
  }
  assert.equal(getterReads, 0);
});

test('a memory jar is bound to the client origin at construction and cannot serve two origins', async () => {
  const fetch = async () => json(200, listing);
  const jar = createMemoryCookieJar();
  createClient(sessionConfig(fetch, jar));
  createClient(sessionConfig(fetch, jar, { baseUrl: 'https://app.filestor.example/' }));
  assert.throws(() => createClient(sessionConfig(fetch, jar, { baseUrl: 'https://other.filestor.example' })), FilestorConfigError);
  // A jar first used elsewhere is refused too.
  const used = createMemoryCookieJar();
  used.set('sid=1', 'https://other.filestor.example/');
  assert.throws(() => createClient(sessionConfig(fetch, used)), FilestorConfigError);
  // An invalid configuration never binds the jar.
  const fresh = createMemoryCookieJar();
  assert.throws(() => createClient(sessionConfig(fetch, fresh, { baseUrl: 'https://other.filestor.example', timeoutMs: 0 })), FilestorConfigError);
  createClient(sessionConfig(fetch, fresh));
});

test('the session jar sends cookies, receives Set-Cookie and sends Origin on unsafe methods only, never Referer or Authorization', async () => {
  const jar = createMemoryCookieJar();
  jar.set('better-auth.session_token=tok.sig; Path=/; Secure; HttpOnly', origin);
  const { fetch, calls } = fakeFetch((url) => url.includes('/api/files/page')
    ? json(200, listing, { 'set-cookie': 'better-auth.session_token=rotated.sig; Path=/; Secure; HttpOnly' })
    : json(200, { success: true }));
  const filestor = createClient(sessionConfig(fetch, jar));
  const page = await filestor.call('files.listPage', { query: { path: '' } });
  assert.deepEqual(page.data, listing);
  assert.equal(calls[0].init.headers.get('cookie'), 'better-auth.session_token=tok.sig');
  noHeader(calls[0], 'origin');
  const list = await filestor.call('files.listPage', { query: { path: '/root' } });
  assert.deepEqual(list.headers, {}, 'Set-Cookie is never returned');
  assert.equal(calls[1].init.headers.get('cookie'), 'better-auth.session_token=rotated.sig');
  await filestor.call('auth.signOut').catch(() => {});
  assert.equal(calls[2].init.method, 'POST');
  assert.equal(calls[2].init.headers.get('origin'), frontend);
  for (const call of calls) { noHeader(call, 'referer'); noHeader(call, 'authorization'); assert.equal(call.init.redirect, 'manual'); }
  // Origin comes only from frontendOrigin, never from baseUrl.
  assert(!calls.some((call) => call.init.headers.get('origin') === origin));
});

test('Set-Cookie applies on redirects, error statuses and protocol errors, before the result or error', async () => {
  const jar = createMemoryCookieJar();
  const responses = [
    new Response(null, { status: 302, headers: { location: '/welcome', 'set-cookie': 'from302=1; Path=/' } }),
    json(401, { code: 'UNAUTHORIZED' }, { 'set-cookie': 'from401=1; Path=/' }),
    new Response(null, { status: 299, headers: { 'set-cookie': 'from299=1; Path=/' } }),
    json(200, listing),
  ];
  const { fetch, calls } = fakeFetch(() => responses.shift());
  const filestor = createClient(sessionConfig(fetch, jar));
  const redirect = await filestor.call('auth.verifyEmail', { query: { token: 'verify' } });
  assert.equal(redirect.kind, 'redirect'); assert.equal(calls.length, 1, 'the redirect is never followed');
  const unauthorized = await rejection(filestor.call('files.listPage', { query: { path: '' } }), FilestorHttpError, 'HTTP', { leaks: ['from401'] });
  assert.equal(unauthorized.status, 401);
  await rejection(filestor.call('files.listPage', { query: { path: '' } }), FilestorProtocolError, 'UNEXPECTED_STATUS', { leaks: ['from299'] });
  await filestor.call('files.listPage', { query: { path: '' } });
  assert.equal(calls[3].init.headers.get('cookie'), 'from302=1; from401=1; from299=1');
});

test('MFA challenge then verify, and a post-MFA 402 that clears the session cookie', async () => {
  const jar = createMemoryCookieJar();
  const { fetch, calls } = fakeFetch((url) => {
    if (url.endsWith('/api/auth/sign-in/email')) {
      return json(200, { twoFactorRedirect: true, twoFactorMethods: ['totp'] }, { 'set-cookie': 'better-auth.two_factor=challenge; Path=/; Max-Age=600' });
    }
    if (url.endsWith('/api/auth/two-factor/verify-totp')) {
      const headers = new Headers({ 'content-type': 'application/octet-stream' });
      headers.append('set-cookie', 'better-auth.two_factor=; Path=/; Max-Age=0');
      headers.append('set-cookie', 'better-auth.session_token=session.sig; Path=/');
      headers.append('set-cookie', 'better-auth.session_token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
      return new Response(secret, { status: 402, headers });
    }
    return json(401, { code: 'UNAUTHORIZED' });
  });
  const filestor = createClient(sessionConfig(fetch, jar));
  const challenge = await filestor.call('auth.signInEmail', signIn);
  assert.deepEqual(challenge.data, { twoFactorRedirect: true, twoFactorMethods: ['totp'] });
  assert.equal(calls[0].init.headers.get('cookie'), null);
  const error = await rejection(filestor.call('auth.verifyTotp', { body: { code: '123456' } }), FilestorHttpError, 'HTTP', { leaks: ['session.sig', 'challenge'] });
  assert.equal(error.status, 402); assert.equal(error.outcomeUnknown, true);
  assert.equal(calls[1].init.headers.get('cookie'), 'better-auth.two_factor=challenge');
  // The 402 cleared both cookies; the next call carries none and is a plain 401.
  const unauthorized = await rejection(filestor.call('files.listPage', { query: { path: '' } }), FilestorHttpError, 'HTTP');
  assert.equal(unauthorized.status, 401); assert.equal(unauthorized.outcomeUnknown, false);
  assert.equal(calls[2].init.headers.get('cookie'), null);
  assert.equal(calls.length, 3, 'no retry and no automatic login');
});

test('an omitted or expired session yields a 401 with no retry and no login', async () => {
  const clock = { time: 0 };
  const jar = createMemoryCookieJar({ now: () => clock.time });
  jar.set('better-auth.session_token=s; Path=/; Max-Age=60', origin);
  const { fetch, calls } = fakeFetch((url, init) => init.headers.get('cookie') ? json(200, listing) : json(401, { code: 'UNAUTHORIZED' }));
  const filestor = createClient(sessionConfig(fetch, jar));
  await filestor.call('files.listPage', { query: { path: '' } });
  clock.time = 60_000;
  const error = await rejection(filestor.call('files.listPage', { query: { path: '' } }), FilestorHttpError);
  assert.equal(error.status, 401); assert.equal(calls.length, 2);
  assert.equal(calls[1].init.headers.get('cookie'), null);
});

test('caller jar cookieHeader failures happen before dispatch and carry no values', async () => {
  let thenReads = 0;
  const thenable = {}; Object.defineProperty(thenable, 'then', { get() { thenReads += 1; return () => {}; } });
  const rejected = Promise.reject(new Error(secret)); rejected.catch(() => {});
  const failures = [() => { throw new Error(secret); }, () => thenable, () => rejected, () => Promise.resolve('a=1'), () => 1, () => null, () => ({ toString: () => 'a=1' }),
    () => 'a=1\r\nAuthorization: Bearer ' + secret, () => 'a=1;b=2', () => secret + ' x', () => 'a=' + 'x'.repeat(8191), () => 'a=1; ', () => 'a=\u0000'];
  for (const cookieHeader of failures) {
    const baseline = timers();
    const { fetch, calls } = fakeFetch(() => assert.fail('fetch must not be called'));
    const filestor = createClient(sessionConfig(fetch, { cookieHeader, applySetCookie: () => undefined }));
    const error = await rejection(filestor.call('files.delete', { body: { path: '/root/a.txt' } }), FilestorConfigError, 'COOKIE_JAR_FAILED', { baseline });
    assert.equal(error.outcomeUnknown, false); assert.equal(error.operationId, 'files.delete'); assert.equal(calls.length, 0);
  }
  assert.equal(thenReads, 0);
  // undefined and the empty string send no Cookie header.
  for (const value of [undefined, '']) {
    const { fetch, calls } = fakeFetch(() => json(200, listing));
    await createClient(sessionConfig(fetch, { cookieHeader: () => value, applySetCookie: () => undefined })).call('files.listPage', { query: { path: '' } });
    noHeader(calls[0], 'cookie');
  }
  // A memory jar whose clock fails is the same pre-dispatch failure.
  const { fetch, calls } = fakeFetch(() => assert.fail('fetch must not be called'));
  const broken = createMemoryCookieJar({ now: () => { throw new Error(secret); } });
  await rejection(createClient(sessionConfig(fetch, broken)).call('files.listPage', { query: { path: '' } }), FilestorConfigError, 'COOKIE_JAR_FAILED');
  assert.equal(calls.length, 0);
});

test('caller jar applySetCookie failures release the body once and follow retry safety', async () => {
  let thenReads = 0;
  const thenable = {}; Object.defineProperty(thenable, 'then', { get() { thenReads += 1; return () => {}; } });
  const rejected = Promise.reject(new Error(secret)); rejected.catch(() => {});
  for (const applySetCookie of [() => { throw new Error(secret); }, () => thenable, () => rejected, () => Promise.resolve(), () => ({}), () => () => {}]) {
    for (const [id, input, outcomeUnknown] of [['files.delete', { body: { path: '/root/a.txt' } }, true], ['files.listPage', { query: { path: '' } }, false]]) {
      const baseline = timers();
      const body = trackedBody([JSON.stringify(listing)]);
      const { fetch, calls } = fakeFetch(() => new Response(body.stream, { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'sid=' + secret } }));
      const filestor = createClient(sessionConfig(fetch, { cookieHeader: () => undefined, applySetCookie }));
      const error = await rejection(filestor.call(id, input), FilestorTransportError, 'COOKIE_JAR_FAILED', { baseline });
      assert.equal(error.outcomeUnknown, outcomeUnknown, id); assert.equal(error.networkCode, null); assert.equal(calls.length, 1);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(body.cancels, 1, 'the body is released exactly once'); assert.equal(body.pulls, 0);
    }
  }
  assert.equal(thenReads, 0);
  // Primitive returns are ignored; no Set-Cookie means the callback is not run.
  let applied = 0;
  const { fetch } = fakeFetch((url) => url.includes('page') ? json(200, listing, { 'set-cookie': 'a=1' }) : json(200, listing));
  const filestor = createClient(sessionConfig(fetch, { cookieHeader: () => undefined, applySetCookie: () => { applied += 1; return true; } }));
  await filestor.call('files.listPage', { query: { path: '' } });
  assert.equal(applied, 1);
  // A memory jar whose clock fails after dispatch is a transport failure.
  let fail = false;
  const jar = createMemoryCookieJar({ now: () => { if (fail) throw new Error(secret); return 0; } });
  const failing = createClient(sessionConfig(async () => { fail = true; return json(200, listing, { 'set-cookie': 'a=1' }); }, jar));
  const error = await rejection(failing.call('files.listPage', { query: { path: '' } }), FilestorTransportError, 'COOKIE_JAR_FAILED');
  assert.equal(error.outcomeUnknown, false);
});

test('jar callbacks receive fresh URL copies and cannot redirect the request', async () => {
  const seen = [];
  const jar = {
    cookieHeader(url, now) {
      seen.push(url); assert(url instanceof URL); assert.equal(typeof now, 'number');
      url.hostname = 'evil.example'; url.pathname = '/steal'; url.search = '?x=1';
      return 'a=1';
    },
    applySetCookie(url, lines, now) {
      seen.push(url); assert.deepEqual(lines, ['b=2', 'c=3']); assert.equal(typeof now, 'number');
      url.protocol = 'http:'; url.host = 'evil.example:1';
      return undefined;
    },
  };
  const headers = new Headers({ 'content-type': 'application/json' }); headers.append('set-cookie', 'b=2'); headers.append('set-cookie', 'c=3');
  const { fetch, calls } = fakeFetch(() => new Response(JSON.stringify(listing), { status: 200, headers }));
  const filestor = createClient(sessionConfig(fetch, jar));
  await filestor.call('files.listPage', { query: { path: '/root/a b' } });
  await filestor.call('files.listPage', { query: { path: '/root/a b' } });
  const expected = origin + '/api/files/page?path=%2Froot%2Fa+b';
  assert.deepEqual(calls.map((call) => call.url), [expected, expected]);
  assert.equal(seen.length, 4); assert.equal(new Set(seen).size, 4, 'every callback gets its own URL object');
  assert.equal(seen[0].href.startsWith('https://evil.example/steal'), true, 'mutations stay on the copy');
});

test('callbacks run detached from the jar object and are captured at construction', async () => {
  let receiver = 'unset';
  const jar = { cookieHeader() { receiver = this; return undefined; }, applySetCookie() {} };
  const { fetch } = fakeFetch(() => json(200, listing));
  const filestor = createClient(sessionConfig(fetch, jar));
  jar.cookieHeader = () => assert.fail('a replaced callback must not run');
  await filestor.call('files.listPage', { query: { path: '' } });
  assert.equal(receiver, undefined);
});

test('session-only transport cases through the public call', async () => {
  const jar = createMemoryCookieJar();
  const bytes = new TextEncoder().encode('{"not":"parsed"}');
  const routes = new Map([
    ['/api/files/content', () => new Response(bytes, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })],
    ['/api/search/reindex', () => json(202, { ok: true, accepted: true, alreadyRunning: false }, { 'cache-control': 'no-store' })],
    ['/api/roots/r1/versioning', () => json(501, { code: 'NOT_IMPLEMENTED', error: secret })],
    ['/api/files/bulk-delete', () => json(200, { results: [{ path: '/root/a', ok: true }, { path: '/root/b', ok: false, error: 'Delete failed' }] }, { 'cache-control': 'no-store' })],
  ]);
  const { fetch, calls } = fakeFetch((url) => routes.get(new URL(url).pathname)());
  const filestor = createClient(sessionConfig(fetch, jar));
  const content = await filestor.call('files.content', { query: { path: '/root/a.json' } });
  assert.equal(content.kind, 'stream');
  assert.deepEqual(Buffer.from(await new Response(content.body).arrayBuffer()), Buffer.from(bytes));
  const reindex = await filestor.call('search.reindex', { body: { rootId: 'r1' } }).catch((error) => error);
  if (reindex instanceof Error) assert.fail(`reindex: ${reindex.code} ${JSON.stringify(reindex.issues ?? [])}`);
  assert.equal(reindex.status, 202);
  const versioning = await rejection(filestor.call('roots.updateVersioning', { path: { id: 'r1' }, body: { enabled: true } }), FilestorHttpError, 'HTTP');
  assert.equal(versioning.status, 501); assert.equal(versioning.serverCode, 'NOT_IMPLEMENTED'); assert.equal(versioning.outcomeUnknown, true);
  const bulk = await filestor.call('files.bulkDelete', { body: { paths: ['/root/a', '/root/b'] } }).catch((error) => error);
  if (bulk instanceof Error) assert.fail(`bulkDelete: ${bulk.code} ${JSON.stringify(bulk.issues ?? [])}`);
  assert.equal(bulk.data.results.length, 2);
  for (const call of calls) noHeader(call, 'authorization');
  assert.deepEqual(calls.map((call) => call.init.headers.get('origin')), [null, frontend, frontend, frontend]);
});

// L1e.2 (docs/design/platform-token-mappings.md section 11.6): the busy 503
// and the save's concurrent-deletion 404 are closed constant members, so the
// session client surfaces their contract-fixed text instead of HTTP <status>.
test('session clients surface the #246 busy message and the save 404 message (L1e.2)', async () => {
  const busy = { error: 'Custom domain is busy; try again', code: 'CUSTOM_DOMAIN_BUSY' };
  const routes = new Map([
    ['/api/publish/domain', () => json(404, { error: 'Publishing profile not found' })],
    ['/api/publish/domain/verify', () => json(503, busy, { 'retry-after': '5', 'cache-control': 'no-store' })],
    ['/api/publish/domain/refresh', () => json(503, busy, { 'retry-after': '5', 'cache-control': 'no-store' })],
  ]);
  const { fetch, calls } = fakeFetch((url) => routes.get(new URL(url).pathname)());
  const filestor = createClient(sessionConfig(fetch));
  for (const id of ['publish.verifyCustomDomain', 'publish.refreshCustomDomainRouting']) {
    const error = await rejection(filestor.call(id), FilestorHttpError, 'HTTP');
    assert.deepEqual([error.status, error.serverCode, error.message, error.retryAfterMs, error.outcomeUnknown], [503, 'CUSTOM_DOMAIN_BUSY', busy.error, 5000, true], id);
  }
  const missing = await rejection(filestor.call('publish.setCustomDomain', { body: { domain: 'docs.example.test' } }), FilestorHttpError, 'HTTP');
  assert.deepEqual([missing.status, missing.serverCode, missing.message], [404, null, 'Publishing profile not found']);
  // A body that matches no fixed text still reports the generic message.
  const other = createClient(sessionConfig(fakeFetch(() => json(503, { error: 'database detail' })).fetch));
  const generic = await rejection(other.call('publish.verifyCustomDomain'), FilestorHttpError, 'HTTP');
  assert.equal(generic.message, 'HTTP 503');
  assert.equal(calls.length, 3);
});

// L1e.3 (docs/design/platform-token-mappings.md section 11.6): the session
// delete-ID 400 is a closed constant member, and the platform aggregates now
// declare "Forbidden" as a fixed text at 403, so a session client surfaces both.
test('session clients surface the platform delete-ID message and the fixed 403 text (L1e.3)', async () => {
  const routes = new Map([
    ['/api/agent-releases/r%00', () => json(400, { error: 'id must be 1-4096 bytes without control characters' })],
    ['/api/agent-releases', () => json(403, { error: 'Forbidden' })],
    ['/api/admin/audit-settings', () => json(403, { error: 'Not an operator' })],
  ]);
  const { fetch, calls } = fakeFetch((url) => routes.get(new URL(url).pathname)());
  const filestor = createClient(sessionConfig(fetch));
  const invalid = await rejection(filestor.call('agentReleases.delete', { path: { id: 'r\u0000' } }), FilestorHttpError, 'HTTP');
  assert.deepEqual([invalid.status, invalid.serverCode, invalid.message], [400, null, 'id must be 1-4096 bytes without control characters']);
  const forbidden = await rejection(filestor.call('agentReleases.list'), FilestorHttpError, 'HTTP');
  assert.deepEqual([forbidden.status, forbidden.message], [403, 'Forbidden']);
  // A body that matches no fixed text keeps the generic message.
  const other = await rejection(filestor.call('audit.getRetention'), FilestorHttpError, 'HTTP');
  assert.equal(other.message, 'HTTP 403');
  assert.equal(calls.length, 3);
});

// L1f (docs/design/publishing-account-events-check-limit.md section 7): the
// MED-595 check-budget 429 is a closed constant member, so a session client
// surfaces its fixed text, server code and Retry-After instead of HTTP 429.
test('session clients surface the custom-domain check-budget 429 (L1f)', async () => {
  const limited = { error: 'Too many custom-domain checks; try again later', code: 'CUSTOM_DOMAIN_CHECK_RATE_LIMITED' };
  const { fetch, calls } = fakeFetch(() => json(429, limited, { 'retry-after': '120', 'cache-control': 'no-store' }));
  const filestor = createClient(sessionConfig(fetch));
  for (const id of ['publish.verifyCustomDomain', 'publish.refreshCustomDomainRouting']) {
    const error = await rejection(filestor.call(id), FilestorHttpError, 'HTTP');
    assert.deepEqual([error.status, error.serverCode, error.message, error.retryAfterMs, error.outcomeUnknown], [429, 'CUSTOM_DOMAIN_CHECK_RATE_LIMITED', limited.error, 120000, true], id);
  }
  // Not retry-safe: one dispatch each, even with an opt-in retry policy.
  assert.equal(calls.length, 2);
  const once = fakeFetch(() => json(429, limited, { 'retry-after': '1' }));
  const retrying = createClient(sessionConfig(once.fetch, undefined, { retry: {} }));
  await rejection(retrying.call('publish.verifyCustomDomain'), FilestorHttpError, 'HTTP');
  assert.equal(once.calls.length, 1);
});

test('apiToken clients run public operations with no credentials and refuse unsupported ones before the provider or network', async () => {
  let providerCalls = 0;
  const token = { getToken: async () => { providerCalls += 1; return secret; } };
  const { fetch, calls } = fakeFetch(() => json(200, { status: 'ok' }, { 'set-cookie': 'sid=' + secret }));
  const filestor = createClient(tokenConfig(fetch, token));
  const health = await filestor.call('system.health');
  assert.deepEqual(health.data, { status: 'ok' }); assert.deepEqual(health.headers, {});
  await filestor.call('system.health');
  const reset = fakeFetch(() => json(200, { status: true }));
  await createClient(tokenConfig(reset.fetch, token)).call('auth.requestPasswordReset', { body: { email: 'a@example.com' } }).catch(() => {});
  for (const call of [...calls, ...reset.calls]) for (const name of ['cookie', 'authorization', 'origin', 'referer']) noHeader(call, name);
  assert.equal(reset.calls[0].init.method, 'POST');
  const spy = fakeFetch(() => assert.fail('fetch must not be called'));
  const gated = createClient(tokenConfig(spy.fetch, token));
  for (const [id, input, reason] of [['roots.create', {}, 'api-token-proof-blocked'], ['publish.setSlug', {}, 'api-token-proof-blocked'], ['auth.getSession', {}, 'session-transport-required'], ['auth.signInEmail', signIn, 'session-transport-required'],
    ['auth.listSessions', {}, 'principal-not-accepted'], ['organization.list', {}, 'principal-not-accepted'], ['signup.startGoogle', {}, 'browser-only'],
    ['agents.enroll', {}, 'infrastructure']]) {
    const error = await rejection(gated.call(id, input), FilestorUnsupportedError, 'UNSUPPORTED_AUTH_MODE');
    assert.equal(error.reason, reason, id); assert.equal(error.mode, 'apiToken'); assert.equal(error.outcomeUnknown, false);
  }
  assert.equal(spy.calls.length, 0); assert.equal(providerCalls, 0, 'the token provider is never called for public or refused operations');
});

test('session mode refuses only browser-only and infrastructure operations', async () => {
  const spy = fakeFetch(() => assert.fail('fetch must not be called'));
  const filestor = createClient(sessionConfig(spy.fetch));
  for (const [id, reason] of [['signup.startGoogle', 'browser-only'], ['invitation.startGoogle', 'browser-only'], ['agents.enroll', 'infrastructure']]) {
    const error = await rejection(filestor.call(id, {}), FilestorUnsupportedError, 'UNSUPPORTED_AUTH_MODE');
    assert.equal(error.reason, reason); assert.equal(error.mode, 'session');
  }
  assert.equal(spy.calls.length, 0);
});

test('only an apiToken client sends Authorization, exactly the bearer token on api-token operations', async () => {
  const bearer = 'fst_pat_v1_' + 'A'.repeat(22) + '.' + 'b'.repeat(43);
  const token = { getToken: () => bearer };
  const modes = [['none', { baseUrl: origin, auth: { mode: 'none' }, frontendOrigin: frontend }], ['session', sessionConfig(undefined)], ['apiToken', tokenConfig(undefined, token)]];
  for (const [mode, base] of modes) {
    let expected = null;
    const settings = config.clientSettings({ ...base, fetch: async (url, init) => {
      assert.equal(init.headers.get('authorization'), expected, `${mode} ${url}`);
      if (mode !== 'session') assert.equal(init.headers.get('cookie'), null);
      if (mode === 'apiToken') assert.equal(init.headers.get('origin'), null);
      throw new TypeError('offline');
    } });
    for (const id of ids(mode)) {
      expected = mode === 'apiToken' && catalog[id]['x-filestor-execution'].modes.apiToken.credentials === 'api-token' ? 'Bearer ' + bearer : null;
      const prepared = { url: new URL(origin + '/api/probe'), method: catalog[id].method, headers: {}, body: null };
      await rejection(transport.send(settings, id, catalog[id], prepared, {}), FilestorTransportError, 'NETWORK');
    }
  }
});

async function loopback(handler, run) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
      handler(request, response, requests.length);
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

test('loopback: the real fetch exposes Set-Cookie on 302 and 401, and the jar round-trips cookies with Origin', async () => {
  await loopback((request, response, count) => {
    if (count === 1) {
      response.writeHead(302, { Location: 'http://10.255.255.1/next?token=' + secret, 'Set-Cookie': ['a=1; Path=/; HttpOnly', 'b=2; Path=/api'] });
      response.end('moved');
    } else if (count === 2) {
      response.writeHead(401, { 'content-type': 'application/json', 'Set-Cookie': 'a=; Path=/; Max-Age=0' });
      response.end(JSON.stringify({ code: 'UNAUTHORIZED' }));
    } else {
      response.writeHead(200, { 'content-type': 'application/json', 'Set-Cookie': 'c=3; Path=/; Secure' });
      response.end(JSON.stringify({ success: true }));
    }
  }, async (url, requests) => {
    const jar = createMemoryCookieJar();
    const filestor = createClient({ baseUrl: url, frontendOrigin: 'http://localhost:5173', allowLocalhostHttp: true, auth: { mode: 'session', cookies: jar }, fetch: globalThis.fetch });
    const redirect = await filestor.call('auth.verifyEmail', { query: { token: 'v' } });
    assert.equal(redirect.kind, 'redirect');
    await rejection(filestor.call('auth.listSessions'), FilestorHttpError);
    await filestor.call('auth.signOut').catch(() => {});
    assert.equal(requests.length, 3, 'no redirect was followed and nothing retried');
    assert.equal(requests[0].headers.cookie, undefined); assert.equal(requests[0].headers.origin, undefined);
    assert.equal(requests[1].headers.cookie, 'b=2; a=1');
    assert.equal(requests[2].headers.cookie, 'b=2', 'the 401 deleted a; the Secure cookie was refused over http');
    assert.equal(requests[2].method, 'POST'); assert.equal(requests[2].headers.origin, 'http://localhost:5173');
    for (const request of requests) { assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.referer, undefined); }
    assert.equal(jar.cookieHeader(new URL(url + '/api/x'), 0), 'b=2');
  });
});
