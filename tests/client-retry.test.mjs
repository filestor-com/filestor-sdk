import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalog, client, config, origin as seamOrigin, prepareInput, retry, snapshot, transport } from './fixtures/client-modules.mjs';
import { fakeFetch, json, rejection, secret, timers, trackedBody } from './fixtures/client-wire.mjs';

// Typed-client PR 5 (docs/design/typed-client.md sections 2, 4.2, 7.3, 9 and
// 11): opt-in retry. Retry-safe operations only; full-jitter backoff and
// Retry-After; sleeps that end with the caller's signal; a fresh deadline,
// jar read and pre-dispatch abort check per attempt. Everything is offline:
// injected fetch fakes and, through the internal transport seam, injected
// randomness, clock and sleep.
const { createClient, createMemoryCookieJar, FilestorAbortError, FilestorHttpError, FilestorProtocolError, FilestorTimeoutError, FilestorTransportError } = client;
const origin = 'https://app.filestor.example';
const frontend = 'https://web.filestor.example';
const ids = Object.keys(catalog).sort();
const retrySafeIds = ids.filter((id) => catalog[id]['x-filestor-retry-safe'] === true);
const aggressive = { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 300_000 };
const listing = { entries: [], nextCursor: null };
const page = { query: { path: '' } };

/** Injected sources that record every sleep and resolve it at once. */
function fakeSources({ random = () => 0.5, now = () => 0, onSleep } = {}) {
  const sleeps = [];
  return {
    sleeps,
    sources: {
      random, now,
      sleep: async (ms, signal) => { sleeps.push({ ms, signal }); await onSleep?.(ms, signal); },
    },
  };
}

/** The internal transport seam with real catalog metadata, the options
 * snapshot (so retry defaults are filled) and injected sources. */
function run(id, input, fetch, { options, extra = {}, sources, auth } = {}) {
  const settings = config.clientSettings({ baseUrl: seamOrigin, auth: auth ?? { mode: 'none' }, fetch, ...(auth?.mode === 'session' ? { frontendOrigin: frontend } : {}), ...extra });
  return transport.send(settings, id, catalog[id], prepareInput(id, input), snapshot.snapshotOptions(id, options), sources);
}

/** A response for each retryable failure the design names. */
const failures = {
  408: () => new Response(null, { status: 408 }),
  429: () => new Response(null, { status: 429, headers: { 'retry-after': '0' } }),
  502: () => new Response('bad gateway ' + secret, { status: 502 }),
  503: () => new Response(null, { status: 503 }),
  504: () => new Response(null, { status: 504 }),
  network: () => { throw new TypeError('fetch failed ' + secret, { cause: { code: 'ECONNRESET' } }); },
};

test('the catalog has exactly the 50 retry-safe GET operations', () => {
  // L1c adds four: account.profile.get, account.linkedAccounts.list, apiToken.self.get and apiToken.owned.list; L1g adds account.organizations.list;
  // SDK update PR 4 adds account.sessions.list (decision U5: only the GET).
  // FIX-44 adds the 17 Board GETs (docs/design/board-read-retry.md section 3); the ae37e8a re-pin drops the two GitHub source reads; custom states add boards.getLayout.
  assert.equal(retrySafeIds.length, 50);
  assert(retrySafeIds.includes('account.sessions.list') && !retrySafeIds.includes('account.sessions.revokeAll'));
  const boardGets = ids.filter((id) => /^board/.test(id) && catalog[id].method === 'GET');
  assert.equal(boardGets.length, 16);
  for (const id of boardGets) assert(retrySafeIds.includes(id), id);
  assert(!retrySafeIds.includes('boardGitHub.previewImport'));
  for (const id of retrySafeIds) assert.equal(catalog[id].method, 'GET', id);
  assert(ids.some((id) => catalog[id].method === 'GET' && !retrySafeIds.includes(id)), 'some GETs are not retry-safe');
});

test('whole catalog: every non-retry-safe operation is dispatched exactly once under an aggressive policy and retryable failures', async () => {
  // A synthetic prepared request carries each real operation's metadata, so
  // all 176 operations are covered without per-operation inputs.
  const settings = config.clientSettings({ baseUrl: seamOrigin, auth: { mode: 'none' }, fetch: async () => assert.fail('unused'), retry: aggressive });
  for (const [kind, respond] of Object.entries(failures)) {
    for (const id of ids) {
      const operation = catalog[id];
      const prepared = { url: new URL(seamOrigin + '/api/probe'), method: operation.method, headers: {}, body: null };
      const { fetch, calls } = fakeFetch(respond);
      const { sources, sleeps } = fakeSources();
      // Client-level and per-call policies alike.
      for (const options of [{}, snapshot.snapshotOptions(id, { retry: aggressive })]) {
        calls.length = 0; sleeps.length = 0;
        let caught;
        try { await transport.send({ ...settings, fetch }, id, operation, prepared, options, sources); } catch (error) { caught = error; }
        const safe = operation['x-filestor-retry-safe'] === true;
        assert.equal(calls.length, safe ? 5 : 1, `${id} ${kind}`);
        assert.equal(sleeps.length, safe ? 4 : 0, `${id} ${kind}`);
        assert(caught instanceof (kind === 'network' ? FilestorTransportError : FilestorHttpError), `${id} ${kind}`);
        // Typed-client section 2.5: a 4xx answer to an operation whose risks
        // include neither write nor destructive is a known refusal.
        const changesState = operation['x-filestor-risk'].some((risk) => risk === 'write' || risk === 'destructive');
        const status = kind === 'network' ? null : Number(kind);
        const known = safe || (status !== null && status < 500 && !changesState);
        assert.equal(caught.outcomeUnknown, !known, `${id} ${kind}`);
      }
    }
  }
});

test('whole catalog: timeouts replay only retry-safe operations, each attempt with its own deadline', async () => {
  const settings = config.clientSettings({ baseUrl: seamOrigin, auth: { mode: 'none' }, fetch: async () => assert.fail('unused'), retry: { ...aggressive, maxAttempts: 2 } });
  const baseline = timers();
  for (const id of ids) {
    const operation = catalog[id];
    const prepared = { url: new URL(seamOrigin + '/api/probe'), method: operation.method, headers: {}, body: null };
    const signals = [];
    const fetch = (url, init) => new Promise((resolve, reject) => {
      signals.push(init.signal);
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
    const { sources } = fakeSources();
    const error = await rejection(transport.send({ ...settings, fetch }, id, operation, prepared, { timeoutMs: 1 }, sources), FilestorTimeoutError, 'TIMEOUT', { baseline });
    const safe = operation['x-filestor-retry-safe'] === true;
    assert.equal(signals.length, safe ? 2 : 1, id);
    if (safe) assert.notEqual(signals[0], signals[1], 'each attempt has its own deadline signal');
    assert.equal(error.outcomeUnknown, !safe, id);
  }
});

test('retry is off by default, and per-call false overrides a client policy', async () => {
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 503 }));
  const { sources, sleeps } = fakeSources();
  await rejection(run('system.health', {}, fetch, { sources }), FilestorHttpError);
  assert.equal(calls.length, 1);
  await rejection(run('system.health', {}, fetch, { sources, extra: { retry: aggressive }, options: { retry: false } }), FilestorHttpError);
  assert.equal(calls.length, 2);
  // A per-call policy replaces the client policy as a whole.
  await rejection(run('system.health', {}, fetch, { sources, extra: { retry: aggressive }, options: { retry: { maxAttempts: 2 } } }), FilestorHttpError);
  assert.equal(calls.length, 4);
  await rejection(run('system.health', {}, fetch, { sources, extra: { retry: { maxAttempts: 3 } } }), FilestorHttpError);
  assert.equal(calls.length, 7);
  assert.deepEqual(sleeps.map(({ ms }) => ms), [100, 100, 200], 'defaults: base 200 then a 400 ceiling, random 0.5 over [0, ceiling]');
  // Through the public client: off unless configured.
  const publicFetch = fakeFetch(() => new Response(null, { status: 503 }));
  await rejection(createClient({ baseUrl: origin, auth: { mode: 'none' }, fetch: publicFetch.fetch }).call('system.health'), FilestorHttpError);
  assert.equal(publicFetch.calls.length, 1);
});

test('a retry-safe read recovers through the public client; a mutation or a GET that is not retry-safe never replays', async () => {
  const baseline = timers();
  let count = 0;
  const { fetch, calls } = fakeFetch(() => (count += 1) < 3 ? new Response(null, { status: 503 }) : json(200, { status: 'ok' }));
  const filestor = createClient({ baseUrl: origin, auth: { mode: 'none' }, fetch, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 } });
  const health = await filestor.call('system.health');
  assert.deepEqual(health.data, { status: 'ok' }); assert.equal(calls.length, 3);
  for (const call of calls) assert.equal(call.url, origin + '/api/health');
  assert.equal(timers(), baseline, 'no sleep or attempt timer outlives the call');
  // Session GETs with x-filestor-retry-safe false, and session mutations.
  for (const [id, input] of [['organization.list', {}], ['stripe.getSubscription', {}], ['files.delete', { body: { path: '/root/a' } }],
    ['auth.signInEmail', { mediaType: 'application/json', body: { email: 'a@example.com', password: secret } }]]) {
    const failing = fakeFetch(() => new Response(null, { status: 503 }));
    const session = createClient({ baseUrl: origin, frontendOrigin: frontend, auth: { mode: 'session', cookies: createMemoryCookieJar() }, fetch: failing.fetch,
      retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 } });
    const error = await rejection(session.call(id, input, { retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 } }), FilestorHttpError);
    assert.equal(failing.calls.length, 1, id); assert.equal(error.outcomeUnknown, true, id);
  }
});

test('which failures retry: network errors with no response, timeouts and 408, 429, 502, 503, 504 only', async () => {
  for (const status of [400, 401, 402, 403, 404, 409, 413, 422, 425, 500, 501, 505, 599]) {
    const { fetch, calls } = fakeFetch(() => json(status, { code: 'NOPE' }, { 'retry-after': '0' }));
    const { sources, sleeps } = fakeSources();
    const error = await rejection(run('files.info', { query: { path: '/x' } }, fetch, { sources, auth: { mode: 'session', cookies: createMemoryCookieJar() }, options: { retry: aggressive } }), FilestorHttpError);
    assert.equal(error.status, status); assert.equal(calls.length, 1, `HTTP ${status} never retries`); assert.equal(sleeps.length, 0);
    assert.equal(error.outcomeUnknown, false);
  }
  for (const status of [408, 429, 502, 503, 504]) {
    const { fetch, calls } = fakeFetch(() => new Response(null, { status }));
    const { sources } = fakeSources();
    await rejection(run('system.health', {}, fetch, { sources, options: { retry: { maxAttempts: 2 } } }), FilestorHttpError);
    assert.equal(calls.length, 2, `HTTP ${status} retries`);
  }
  const final = [
    // A network failure after a response arrived: the success body breaks.
    ['body read failure', () => new Response(trackedBody(['{"sta'], { error: new TypeError('reset ' + secret) }).stream, { status: 200, headers: { 'content-type': 'application/json' } }), FilestorTransportError],
    // fetch resolved with something that is not a response.
    ['non-response', () => ({ status: 'nope' }), FilestorTransportError],
    // A protocol error.
    ['html success', () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }), FilestorProtocolError],
    ['undeclared 2xx', () => new Response(null, { status: 204 }), FilestorProtocolError],
  ];
  for (const [label, respond, Class] of final) {
    const { fetch, calls } = fakeFetch(respond);
    const { sources } = fakeSources();
    await rejection(run('system.health', {}, fetch, { sources, options: { retry: aggressive } }), Class);
    assert.equal(calls.length, 1, label);
  }
  // A caller abort during an attempt is final.
  const caller = new AbortController();
  const aborting = fakeFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    caller.abort();
  }));
  const { sources } = fakeSources();
  const aborted = await rejection(run('system.health', {}, aborting.fetch, { sources, options: { retry: aggressive, signal: caller.signal } }), FilestorAbortError);
  assert.equal(aborting.calls.length, 1); assert.equal(aborted.outcomeUnknown, false);
});

test('a retryable status stays retryable when its optional error body fails to read', async () => {
  // The status decides (section 9); the body only supplies serverCode and the
  // fixed message, so a broken 503 body yields an opaque FilestorHttpError 503.
  const bodies = [];
  const { fetch, calls } = fakeFetch(() => {
    const body = trackedBody(['{"code":"SEARCH_UN'], { error: new TypeError('reset ' + secret) });
    bodies.push(body);
    return new Response(body.stream, { status: 503, headers: { 'content-type': 'application/json' } });
  });
  const { sources } = fakeSources();
  const error = await rejection(run('files.info', { query: { path: '/x' } }, fetch, { sources, auth: { mode: 'session', cookies: createMemoryCookieJar() }, options: { retry: { maxAttempts: 3 } } }), FilestorHttpError);
  assert.equal(calls.length, 3); assert.equal(error.status, 503); assert.equal(error.serverCode, null);
  for (const body of bodies) assert(body.pulls > 0, 'each attempt read its error body until it failed');
});

test('a session 401 or 403 is never retried and triggers no login or refresh', async () => {
  for (const status of [401, 403]) {
    const jar = createMemoryCookieJar();
    const { fetch, calls } = fakeFetch(() => json(status, { code: 'UNAUTHORIZED' }, { 'set-cookie': 'better-auth.session_token=; Path=/; Max-Age=0' }));
    const filestor = createClient({ baseUrl: origin, frontendOrigin: frontend, auth: { mode: 'session', cookies: jar }, fetch, retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 } });
    await rejection(filestor.call('files.listPage', page), FilestorHttpError);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls.map((call) => new URL(call.url).pathname), ['/api/files/page']);
  }
});

test('full jitter over min(maxDelayMs, baseDelayMs * 2^(n-1))', () => {
  const policy = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1000, maxRetryAfterMs: 0 };
  const ceilings = [100, 200, 400, 800, 1000, 1000];
  for (const [index, ceiling] of ceilings.entries()) {
    const n = index + 1;
    assert.equal(retry.backoffMs(policy, n, () => 0), 0);
    assert.equal(retry.backoffMs(policy, n, () => 0.999_999_999), ceiling, `retry ${n} reaches its ceiling`);
    assert.equal(retry.backoffMs(policy, n, () => 0.5), Math.floor(0.5 * (ceiling + 1)));
  }
  // Out-of-range or non-numeric randomness counts as 0.
  for (const value of [NaN, 1, -0.1, Infinity, '0.5', undefined]) assert.equal(retry.backoffMs(policy, 3, () => value), 0, String(value));
  // Every sample lies in [0, ceiling].
  for (let i = 0; i < 1000; i += 1) {
    const delay = retry.backoffMs(policy, 3, Math.random);
    assert(Number.isInteger(delay) && delay >= 0 && delay <= 400);
  }
});

test('the attempt loop sleeps with the jittered backoff between attempts and not after the last', async () => {
  const samples = [0.25, 0.5, 0.75, 0.999];
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 503 }));
  const { sources, sleeps } = fakeSources({ random: () => samples.shift() });
  await rejection(run('system.health', {}, fetch, { sources, options: { retry: { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 300 } } }), FilestorHttpError);
  assert.equal(calls.length, 5);
  assert.deepEqual(sleeps.map(({ ms }) => ms), [Math.floor(0.25 * 101), Math.floor(0.5 * 201), Math.floor(0.75 * 301), 300]);
});

test('a valid Retry-After overrides the backoff; past HTTP-dates count as zero; too long stops retrying', async () => {
  const now = Date.parse('Sat, 03 Oct 2026 00:00:00 GMT');
  const cases = [
    ['7', 7000], ['0', 0], [' 2 ', 2000],
    ['Sat, 03 Oct 2026 00:00:07 GMT', 7000], ['Saturday, 03-Oct-26 00:00:07 GMT', 7000], ['Sat Oct  3 00:00:07 2026', 7000],
    ['Fri, 02 Oct 2026 23:59:00 GMT', 0], ['Friday, 02-Oct-26 23:59:00 GMT', 0], ['Fri Oct  2 23:59:00 2026', 0],
  ];
  for (const [value, delay] of cases) {
    const { fetch, calls } = fakeFetch(() => (calls.length === 1 ? new Response(null, { status: 429, headers: { 'retry-after': value } }) : json(200, { status: 'ok' })));
    const { sources, sleeps } = fakeSources({ now: () => now, random: () => assert.fail('Retry-After replaces the jitter') });
    // The Retry-After may exceed maxDelayMs: it is bounded by maxRetryAfterMs.
    await run('system.health', {}, fetch, { sources, options: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 7000 } } });
    assert.deepEqual(sleeps.map(({ ms }) => ms), [delay], value); assert.equal(calls.length, 2);
  }
  // JavaScript-parseable values that are not RFC 9110 HTTP-dates, and
  // malformed delta-seconds, are ignored: the jittered backoff applies.
  for (const value of ['2026-10-03', '2026-10-03T00:00:07Z', '2026-10-03T00:00:07.000+00:00', 'Sat Oct 03 2026', 'October 3, 2026 00:00:07',
    'Sat, 03 Oct 2026 00:00:07 +0000', 'Sat, 3 Oct 2026 00:00:07 GMT', 'sat, 03 oct 2026 00:00:07 gmt', 'Sat, 03 Oct 2026 00:00:07 UTC',
    'Saturday, 03 Oct 2026 00:00:07 GMT', 'Sat Oct 3 00:00:07 2026', '10/03/2026', '-1', '1.5', '+5', '1e3', '0x10', '', 'soon']) {
    const { fetch } = fakeFetch(() => new Response(null, { status: 503, headers: { 'retry-after': value } }));
    const { sources, sleeps } = fakeSources({ now: () => now, random: () => 0.5 });
    const error = await rejection(run('system.health', {}, fetch, { sources, options: { retry: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 100 } } }), FilestorHttpError);
    assert.equal(error.retryAfterMs, null, value);
    assert.deepEqual(sleeps.map(({ ms }) => ms), [50], value);
  }
  // Larger than maxRetryAfterMs: no sleep, the last error is thrown.
  for (const value of ['31', 'Sat, 03 Oct 2026 00:00:31 GMT', '9'.repeat(20)]) {
    const body = trackedBody(['busy']);
    const { fetch, calls } = fakeFetch(() => new Response(body.stream, { status: 503, headers: { 'retry-after': value } }));
    const { sources, sleeps } = fakeSources({ now: () => now });
    const error = await rejection(run('system.health', {}, fetch, { sources, options: { retry: { maxAttempts: 5 } } }), FilestorHttpError);
    assert.equal(calls.length, 1, value); assert.equal(sleeps.length, 0);
    assert.equal(error.status, 503); assert(error.retryAfterMs > 30_000); assert.equal(body.cancels, 1);
  }
  // maxRetryAfterMs is inclusive; zero admits only an immediate retry.
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 503, headers: { 'retry-after': '0' } }));
  const { sources, sleeps } = fakeSources();
  await rejection(run('system.health', {}, fetch, { sources, options: { retry: { maxAttempts: 3, maxRetryAfterMs: 0 } } }), FilestorHttpError);
  assert.equal(calls.length, 3); assert.deepEqual(sleeps.map(({ ms }) => ms), [0, 0]);
});

test('Retry-After parsing accepts only delta-seconds and the three HTTP-date forms', () => {
  const now = () => Date.parse('Sun, 06 Nov 1994 08:49:00 GMT');
  for (const date of ['Sun, 06 Nov 1994 08:49:37 GMT', 'Sunday, 06-Nov-94 08:49:37 GMT', 'Sun Nov  6 08:49:37 1994']) assert.equal(retry.retryAfterMs(date, now), 37_000, date);
  for (const value of ['1994-11-06', '1994-11-06T08:49:37Z', 'Sun Nov 06 1994 08:49:37 GMT+0000', 'November 6, 1994 08:49:37', 'Sun, 06 Nov 1994 08:49:37 EST',
    'Sun, 06-Nov-1994 08:49:37 GMT', 'Sun Nov 6 08:49:37 1994']) {
    assert.equal(retry.retryAfterMs(value, now), null, value);
  }
  assert.equal(retry.retryAfterMs(null, now), null);
  assert.equal(retry.retryAfterMs('Sun, 06 Nov 1994 08:49:37 GMT', () => NaN), null);
});

test('the default sleep resolves after its delay, ends on abort and leaves no timer or listener', async () => {
  const baseline = timers();
  const started = Date.now();
  await retry.sleep(20, undefined);
  assert(Date.now() - started >= 15);
  assert.equal(timers(), baseline);
  // A recording signal: the listener is removed when the timer fires.
  const added = [], removed = [];
  const recording = { aborted: false, addEventListener: (type, listener, options) => added.push({ type, listener, options }), removeEventListener: (type, listener) => removed.push({ type, listener }) };
  await retry.sleep(5, recording);
  assert.equal(added.length, 1); assert.equal(added[0].type, 'abort'); assert.deepEqual(added[0].options, { once: true });
  assert.deepEqual(removed, [{ type: 'abort', listener: added[0].listener }]);
  // Abort ends a long sleep at once and clears its timer.
  const controller = new AbortController();
  const sleeping = retry.sleep(60_000, controller.signal);
  assert.equal(timers(), baseline + 1);
  controller.abort();
  await sleeping;
  assert.equal(timers(), baseline);
  // An already aborted signal resolves without a timer.
  await retry.sleep(60_000, controller.signal);
  assert.equal(timers(), baseline);
  assert.equal(retry.systemRetrySources.sleep, retry.sleep);
  assert(Object.isFrozen(retry.systemRetrySources));
});

test('abort during a sleep ends the call with ABORTED and outcomeUnknown false, before another dispatch', async () => {
  // The real sleep through the public client: a 60 s Retry-After is cut short.
  const baseline = timers();
  const caller = new AbortController();
  let ownListener = 0;
  // A caller-defined listener method on the signal object is never run: the
  // sleep listens to a signal derived from it.
  caller.signal.addEventListener = () => { ownListener += 1; };
  const { fetch, calls } = fakeFetch(() => {
    setTimeout(() => caller.abort(), 5);
    return new Response(null, { status: 503, headers: { 'retry-after': '60' } });
  });
  const filestor = createClient({ baseUrl: origin, auth: { mode: 'none' }, fetch, retry: { maxAttempts: 5, maxRetryAfterMs: 60_000 } });
  const started = Date.now();
  const error = await rejection(filestor.call('system.health', {}, { signal: caller.signal }), FilestorAbortError, 'ABORTED');
  assert(Date.now() - started < 5000, 'the sleep ended with the abort');
  assert.equal(error.outcomeUnknown, false); assert.equal(calls.length, 1); assert.equal(ownListener, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers(), baseline, 'the sleep timer is cleared');
  // Through the seam: the injected sleep gets a derived signal, not the caller's.
  const second = new AbortController();
  const failing = fakeFetch(() => new Response(null, { status: 503 }));
  const { sources, sleeps } = fakeSources({ onSleep: (ms, signal) => { assert.equal(signal.aborted, false); second.abort(); assert.equal(signal.aborted, true); } });
  const aborted = await rejection(run('system.health', {}, failing.fetch, { sources, options: { retry: aggressive, signal: second.signal } }), FilestorAbortError);
  assert.equal(aborted.outcomeUnknown, false); assert.equal(failing.calls.length, 1, 'the pre-dispatch check runs before each retry');
  assert.equal(sleeps.length, 1); assert.notEqual(sleeps[0].signal, second.signal);
  // Without a caller signal the sleep gets none.
  const plain = fakeSources();
  await rejection(run('system.health', {}, failing.fetch, { sources: plain.sources, options: { retry: { maxAttempts: 2 } } }), FilestorHttpError);
  assert.equal(plain.sleeps[0].signal, undefined);
});

test('each attempt has its own deadline: a slow second attempt still completes', async () => {
  const baseline = timers();
  const { fetch, calls } = fakeFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    // The first attempt hangs past its 30 ms deadline; the second answers
    // after 20 ms, well past 30 ms of total elapsed time.
    if (calls.length === 2) setTimeout(() => resolve(json(200, { status: 'ok' })), 20);
  }));
  const { sources } = fakeSources();
  const result = await run('system.health', {}, fetch, { sources, options: { timeoutMs: 30, retry: { maxAttempts: 2 } } });
  assert.deepEqual(result.data, { status: 'ok' }); assert.equal(calls.length, 2);
  assert.notEqual(calls[0].init.signal, calls[1].init.signal);
  assert.equal(timers(), baseline);
  // A timeout while a JSON error body is read (files.info 400 admits JSON)
  // ends the attempt as a timeout, so it is retried although a 400 alone
  // never is; the second attempt's 404 is final.
  const stalled = [];
  const slowError = fakeFetch((url, init) => {
    if (slowError.calls.length === 2) return json(404, { code: 'NOT_FOUND' });
    const body = trackedBody(['{"code":'], { stall: true, signal: init.signal });
    stalled.push(body);
    return new Response(body.stream, { status: 400, headers: { 'content-type': 'application/json' } });
  });
  const final = await rejection(run('files.info', { query: { path: '/x' } }, slowError.fetch, { sources, auth: { mode: 'session', cookies: createMemoryCookieJar() },
    options: { timeoutMs: 20, retry: { maxAttempts: 3 } } }), FilestorHttpError);
  assert.equal(final.status, 404); assert.equal(slowError.calls.length, 2);
  assert.equal(stalled.length, 1); assert(stalled[0].pulls >= 1);
  assert.equal(timers(), baseline);
});

test('bodies of failed attempts are released exactly once', async () => {
  const bodies = [];
  const { fetch } = fakeFetch(() => {
    const body = trackedBody(['opaque ' + secret]);
    bodies.push(body);
    return new Response(body.stream, { status: 503, headers: { 'content-type': 'text/plain' } });
  });
  const { sources } = fakeSources();
  await rejection(run('system.health', {}, fetch, { sources, options: { retry: { maxAttempts: 4 } } }), FilestorHttpError);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bodies.length, 4);
  for (const body of bodies) { assert.equal(body.cancels, 1); assert.equal(body.pulls, 0); }
  // A JSON error body is read within its bound, then released once.
  const jsonBodies = [];
  const readable = fakeFetch(() => {
    const body = trackedBody([JSON.stringify({ code: 'RATE_LIMITED', secret })]);
    jsonBodies.push(body);
    return new Response(body.stream, { status: 503, headers: { 'content-type': 'application/json' } });
  });
  const error = await rejection(run('files.info', { query: { path: '/x' } }, readable.fetch, { sources, auth: { mode: 'session', cookies: createMemoryCookieJar() }, options: { retry: { maxAttempts: 3 } } }), FilestorHttpError);
  assert.equal(error.serverCode, 'RATE_LIMITED');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(jsonBodies.length, 3);
  for (const body of jsonBodies) assert(body.cancels <= 1 && body.pulls >= 1);
});

test('session cookies set or cleared by a failed attempt apply to the next attempt', async () => {
  const jar = createMemoryCookieJar();
  jar.set('stale=1; Path=/', origin);
  const { fetch, calls } = fakeFetch(() => {
    if (calls.length === 1) {
      const headers = new Headers({ 'retry-after': '0' });
      headers.append('set-cookie', 'better-auth.session_token=rotated; Path=/; HttpOnly; Secure');
      headers.append('set-cookie', 'stale=; Path=/; Max-Age=0');
      return new Response(null, { status: 503, headers });
    }
    return json(200, listing);
  });
  const filestor = createClient({ baseUrl: origin, frontendOrigin: frontend, auth: { mode: 'session', cookies: jar }, fetch, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } });
  const result = await filestor.call('files.listPage', page);
  assert.deepEqual(result.data, listing);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers.get('cookie'), 'stale=1');
  assert.equal(calls[1].init.headers.get('cookie'), 'better-auth.session_token=rotated');
  assert.equal(calls[0].url, calls[1].url);
});

test('every attempt dispatches from the same captured URL, whatever a caller jar does to its copies', async () => {
  const seen = [];
  let applied = 0;
  const jar = {
    cookieHeader(url) { seen.push(url.href); url.hostname = 'evil.example'; url.pathname = '/steal'; return applied ? 'sid=' + applied : undefined; },
    applySetCookie(url, lines) { url.hostname = 'evil.example'; applied += lines.length; },
  };
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 502, headers: { 'set-cookie': 'sid=x; Path=/' } }));
  const filestor = createClient({ baseUrl: origin, frontendOrigin: frontend, auth: { mode: 'session', cookies: jar }, fetch, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } });
  await rejection(filestor.call('files.listPage', page), FilestorHttpError);
  assert.equal(calls.length, 3);
  const expected = origin + '/api/files/page?path=';
  for (const call of calls) assert.equal(call.url, expected);
  assert.deepEqual(seen, [expected, expected, expected]);
  assert.deepEqual(calls.map((call) => call.init.headers.get('cookie')), [null, 'sid=1', 'sid=2']);
  // A jar failure after dispatch is final.
  const failing = { cookieHeader: () => undefined, applySetCookie: () => { throw new Error(secret); } };
  const once = fakeFetch(() => new Response(null, { status: 503, headers: { 'set-cookie': 'a=1' } }));
  const broken = createClient({ baseUrl: origin, frontendOrigin: frontend, auth: { mode: 'session', cookies: failing }, fetch: once.fetch, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } });
  await rejection(broken.call('files.listPage', page), FilestorTransportError, 'COOKIE_JAR_FAILED');
  assert.equal(once.calls.length, 1);
});

test('the retry decision is a pure function of the policy, attempt and failure', () => {
  const policy = { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 10, maxRetryAfterMs: 100 };
  const http = (status, after = null) => new FilestorHttpError('system.health', false, status, null, null, after);
  const half = () => 0.5;
  assert.equal(retry.retryDelay(policy, 1, http(503), false, half), 5);
  assert.equal(retry.retryDelay(policy, 2, http(503), false, half), 5);
  assert.equal(retry.retryDelay(policy, 3, http(503), false, half), null, 'maxAttempts counts every attempt');
  assert.equal(retry.retryDelay(policy, 1, http(503, 100), false, half), 100);
  assert.equal(retry.retryDelay(policy, 1, http(503, 101), false, half), null);
  assert.equal(retry.retryDelay(policy, 1, http(409, 0), false, half), null);
  assert.equal(retry.retryDelay(policy, 1, new FilestorTransportError('NETWORK', 'system.health', false), true, half), 5);
  assert.equal(retry.retryDelay(policy, 1, new FilestorTransportError('NETWORK', 'system.health', false), false, half), null);
  assert.equal(retry.retryDelay(policy, 1, new FilestorTransportError('COOKIE_JAR_FAILED', 'system.health', false), true, half), null);
  assert.equal(retry.retryDelay(policy, 1, new FilestorTimeoutError('system.health', false), false, half), 5);
  assert.equal(retry.retryDelay(policy, 1, new FilestorAbortError('system.health', false), true, half), null);
  assert.equal(retry.retryDelay(policy, 1, new Error('x'), true, half), null);
});
