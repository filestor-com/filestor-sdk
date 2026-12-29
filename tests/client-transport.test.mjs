import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errors, retry } from './fixtures/client-modules.mjs';
import { bytes, encoder, fakeFetch, json, rejection, secret, send, timers, trackedBody } from './fixtures/client-wire.mjs';

// Typed-client PR 3 (docs/design/typed-client.md sections 7 and 11): the
// transport seam with real catalog metadata, injected fetch fakes and no
// network. Session-only operations are driven through the seam; PR 4 repeats
// the session cases through the public call.
const { FilestorAbortError, FilestorHttpError, FilestorProtocolError, FilestorTimeoutError, FilestorTransportError } = errors;
const privateLocation = 'http://169.254.169.254/latest/meta-data?token=' + secret;

test('files.content 200 returns the bytes of a JSON file as a stream, and the header deadline is cleared before return', async () => {
  const baseline = timers();
  const file = JSON.stringify({ looks: 'like json', secret });
  const body = trackedBody([file.slice(0, 10), file.slice(10)]);
  const { fetch, calls } = fakeFetch(() => new Response(body.stream, { status: 200, headers: {
    'content-type': 'application/json', 'content-disposition': 'attachment; filename="a.json"', 'set-cookie': 'sid=' + secret,
    'x-content-type-options': 'nosniff', 'x-unrelated': '1',
  } }));
  const result = await send('files.content', { query: { path: '/root/a.json' } }, fetch, { options: { timeoutMs: 20 } });
  // The 20 ms header deadline is already cleared: no attempt timer is pending.
  assert.equal(timers(), baseline);
  assert.equal(result.kind, 'stream'); assert.equal(result.status, 200); assert.equal(result.contentType, 'application/json');
  assert.deepEqual(result.headers, { 'Content-Disposition': 'attachment; filename="a.json"', 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
  assert(Object.isFrozen(result) && Object.isFrozen(result.headers));
  // Reading after the header deadline would have fired still succeeds.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal((await bytes(result.body)).toString('utf8'), file);
  assert.equal(body.cancels, 0);
  assert.equal(calls.length, 1); assert.equal(typeof calls[0].url, 'string');
  assert.equal(calls[0].url, 'https://api.filestor.example/api/files/content?path=%2Froot%2Fa.json');
  assert.equal(calls[0].init.redirect, 'manual'); assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.body, undefined);
  for (const name of ['cookie', 'authorization', 'origin', 'referer']) assert.equal(calls[0].init.headers.get(name), null);
});

test('files.content 302 returns the Location without a second fetch, even to a private address', async () => {
  const body = trackedBody(['ignored']);
  const { fetch, calls } = fakeFetch(() => new Response(body.stream, { status: 302, headers: { location: privateLocation, 'cache-control': 'no-store' } }));
  const result = await send('files.content', { query: { path: '/root/a.bin' } }, fetch);
  assert.deepEqual({ ...result }, { kind: 'redirect', status: 302, location: privateLocation, headers: { 'Cache-Control': 'no-store', Location: privateLocation } });
  assert.equal(calls.length, 1); assert.equal(body.cancels, 1);
  // The required Cache-Control and Location headers are validated; violations
  // release the body exactly once and never echo the Location.
  for (const headers of [{ location: privateLocation }, { location: privateLocation, 'cache-control': 'max-age=60' }, { 'cache-control': 'no-store' },
    { location: 'not a uri ' + secret, 'cache-control': 'no-store' }]) {
    const tracked = trackedBody(['x']);
    const failing = fakeFetch(() => new Response(tracked.stream, { status: 302, headers }));
    const error = await rejection(send('files.content', { query: { path: '/x' } }, failing.fetch), FilestorProtocolError, 'UNEXPECTED_REPRESENTATION', { leaks: [privateLocation] });
    assert.equal(error.status, 302); assert.equal(error.outcomeUnknown, false);
    assert(error.issues.every((issue) => issue.location === 'headers' && ['', '/Cache-Control', '/Location'].includes(issue.pointer)));
    assert.equal(tracked.cancels, 1); assert.equal(failing.calls.length, 1);
  }
  // A redirect response kind needs Location even where no header schema exists.
  const share = trackedBody(['x']);
  const missing = fakeFetch(() => new Response(share.stream, { status: 302 }));
  await rejection(send('shares.getPublicDownload', { path: { token: 't' } }, missing.fetch), FilestorProtocolError, 'UNEXPECTED_REPRESENTATION');
  assert.equal(share.cancels, 1);
});

test('binary media: wildcard is not inspected, specific types must match', async () => {
  const pdf = trackedBody(['%PDF-1.7']);
  const ok = fakeFetch(() => new Response(pdf.stream, { status: 200, headers: { 'content-type': 'Application/PDF; qs=1' } }));
  const result = await send('files.previewPdf', { query: { path: '/root/a.docx' } }, ok.fetch);
  assert.equal(result.kind, 'stream'); assert.equal((await bytes(result.body)).toString(), '%PDF-1.7');
  for (const headers of [{ 'content-type': 'text/html' }, {}]) {
    const html = trackedBody(['<html>' + secret]);
    const wrong = fakeFetch(() => new Response(html.stream, { status: 200, headers }));
    const error = await rejection(send('files.previewPdf', { query: { path: '/x' } }, wrong.fetch), FilestorProtocolError, 'UNEXPECTED_REPRESENTATION');
    assert.equal(error.outcomeUnknown, true, 'previewPdf is not retry-safe');
    assert.equal(html.cancels, 1); assert.equal(html.pulls, 0);
  }
  // Wildcard media with no Content-Type at all, and a null body, stay bytes.
  const empty = fakeFetch(() => new Response(null, { status: 200 }));
  const none = await send('files.content', { query: { path: '/x' } }, empty.fetch);
  assert.equal(none.contentType, undefined); assert.equal(Object.hasOwn(none, 'contentType'), false);
  assert.equal((await bytes(none.body)).length, 0);
});

test('the stream wrapper surfaces read failures and caller aborts, and releases the body exactly once', async () => {
  const failing = trackedBody(['a'], { error: new Error(secret) });
  const result = await send('files.content', { query: { path: '/x' } }, fakeFetch(() => new Response(failing.stream, { status: 200 })).fetch);
  const reader = result.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'a');
  const readError = await rejection(reader.read(), FilestorTransportError, 'NETWORK');
  assert.equal(readError.outcomeUnknown, false);
  const caller = new AbortController();
  const aborted = fakeFetch((url, init) => new Response(trackedBody(['b'], { stall: true, signal: init.signal }).stream, { status: 200 }));
  const stream = await send('files.previewPdf', { query: { path: '/x' } }, aborted.fetch, { options: { signal: caller.signal } }).catch((error) => error);
  assert(stream instanceof FilestorProtocolError, 'previewPdf needs application/pdf');
  const abortable = fakeFetch((url, init) => new Response(trackedBody(['b'], { stall: true, signal: init.signal }).stream, { status: 200, headers: { 'content-type': 'application/pdf' } }));
  const pdf = await send('files.previewPdf', { query: { path: '/x' } }, abortable.fetch, { options: { signal: caller.signal } });
  const pdfReader = pdf.body.getReader();
  await pdfReader.read();
  const pending = pdfReader.read();
  caller.abort(new Error(secret));
  const abortError = await rejection(pending, FilestorAbortError, 'ABORTED');
  assert.equal(abortError.outcomeUnknown, true, 'an aborted non-retry-safe read leaves the outcome unknown');
  // Cancelling the returned stream cancels the underlying body once.
  const cancelled = trackedBody(['a', 'b']);
  const download = await send('files.content', { query: { path: '/x' } }, fakeFetch(() => new Response(cancelled.stream, { status: 200 })).fetch);
  await download.body.cancel(); await download.body.cancel();
  assert.equal(cancelled.cancels, 1);
});

test('body-bearing DELETE and JSON bodies are sent as declared', async () => {
  for (const [id, input, path, body] of [
    ['files.delete', { body: { path: '/root/docs/a.txt' } }, '/api/files/delete', '{"path":"/root/docs/a.txt"}'],
    ['groups.revokeAcl', { path: { id: 'g/1' }, body: { rootId: 'r1', path: '' } }, '/api/groups/g%2F1/acl', '{"rootId":"r1","path":""}'],
  ]) {
    const { fetch, calls } = fakeFetch(() => json(200, { ok: true }));
    const result = await send(id, input, fetch);
    assert.deepEqual({ ...result }, { kind: 'data', status: 200, data: { ok: true }, headers: {} });
    assert.equal(calls[0].init.method, 'DELETE'); assert.equal(calls[0].init.body, body);
    assert.equal(calls[0].url, 'https://api.filestor.example' + path);
    assert.equal(calls[0].init.headers.get('content-type'), 'application/json');
  }
});

test('multipart uploads are a client-encoded stream with its boundary, exact length and the explicit filename', async () => {
  // The fetch fake reads the stream body before answering (calls[0].wire).
  const { fetch, calls } = fakeFetch(() => json(201, { name: 'report.pdf', path: '/root/docs/report.pdf', type: 'file', size: 3, modifiedAt: 1, mimeType: null,
    permissions: 'rw' }));
  const file = { data: new Blob(['abc'], { type: 'application/pdf' }), filename: 'report.pdf' };
  const result = await send('files.upload', { body: { targetDir: '/root/docs', file, exclusive: true } }, fetch);
  assert.equal(result.status, 201); assert.equal(result.data.name, 'report.pdf');
  const { init } = calls[0];
  assert(init.body instanceof ReadableStream); assert.equal(init.duplex, 'half'); assert.equal(init.redirect, 'error');
  const type = init.headers.get('content-type');
  assert.match(type, /^multipart\/form-data; boundary=----FilestorFormBoundary[0-9a-f]{32}$/);
  assert.equal(Number(init.headers.get('content-length')), calls[0].wire.length);
  const wire = calls[0].wire.toString('utf8');
  assert(wire.includes('name="file"; filename="report.pdf"'));
  assert(wire.includes('Content-Type: application/pdf'));
  assert(wire.includes('name="exclusive"\r\n\r\ntrue'));
  assert(wire.includes(type.split('boundary=')[1]));
});

test('201 and 202 data, and null JSON data', async () => {
  const accepted = await send('search.reindex', { body: { rootId: 'r1' } }, fakeFetch(() => json(202, { ok: true, accepted: true, alreadyRunning: false })).fetch);
  assert.equal(accepted.kind, 'data'); assert.equal(accepted.status, 202); assert.equal(accepted.data.accepted, true);
  const session = await send('auth.getSession', {}, fakeFetch(() => json(200, 'null')).fetch);
  assert.equal(session.kind, 'data'); assert.equal(session.data, null);
});

test('undeclared success-range statuses are protocol errors that release the body once and omit Location', async () => {
  for (const [status, headers] of [[204, {}], [206, {}], [301, { location: privateLocation }], [302, { location: privateLocation }], [304, {}]]) {
    const body = trackedBody(status === 204 || status === 304 ? [] : ['x']);
    const { fetch, calls } = fakeFetch(() => ({ status, headers: new Headers(headers), body: body.stream }));
    const error = await rejection(send('system.health', {}, fetch), FilestorProtocolError, 'UNEXPECTED_STATUS', { leaks: [privateLocation] });
    assert.equal(error.status, status); assert.equal(error.outcomeUnknown, false);
    assert.equal(body.cancels, 1); assert.equal(calls.length, 1);
  }
  const informational = trackedBody(['x']);
  await rejection(send('system.health', {}, fakeFetch(() => ({ status: 103, headers: new Headers(), body: informational.stream })).fetch), FilestorProtocolError, 'UNEXPECTED_STATUS');
  assert.equal(informational.cancels, 1);
  // A non-retry-safe mutation's unexpected status leaves its outcome unknown.
  const mutation = await rejection(send('files.delete', { body: { path: '/x' } }, fakeFetch(() => new Response(null, { status: 204 })).fetch), FilestorProtocolError, 'UNEXPECTED_STATUS');
  assert.equal(mutation.outcomeUnknown, true);
});

test('JSON success representations: content type, malformed, empty, schema mismatch and structural bounds', async () => {
  const cases = [
    [{ 'content-type': 'text/html' }, '<html>' + secret, 'UNEXPECTED_REPRESENTATION', 0],
    [{}, '{"status":"ok"}', 'UNEXPECTED_REPRESENTATION', 0],
    [{ 'content-type': 'application/json' }, '{"status":', 'MALFORMED_BODY'],
    [{ 'content-type': 'application/json' }, '', 'MALFORMED_BODY'],
    [{ 'content-type': 'application/json' }, encoder.encode('{"status":"\xff"}').map((byte) => byte === 0xc3 ? 0xff : byte), 'MALFORMED_BODY'],
    [{ 'content-type': 'application/json' }, `{"status":"degraded","detail":"${secret}"}`, 'UNEXPECTED_REPRESENTATION'],
    [{ 'content-type': 'application/json' }, '['.repeat(200) + ']'.repeat(200), 'UNEXPECTED_REPRESENTATION'],
  ];
  for (const [headers, text, code, pulls] of cases) {
    const body = trackedBody([text]);
    const error = await rejection(send('system.health', {}, fakeFetch(() => new Response(body.stream, { status: 200, headers })).fetch), FilestorProtocolError, code);
    assert.equal(error.outcomeUnknown, false);
    if (pulls === 0) { assert.equal(body.pulls, 0); assert.equal(body.cancels, 1); }
    for (const issue of error.issues) assert.deepEqual(Object.keys(issue).sort(), ['keyword', 'location', 'pointer']);
  }
  const deep = await rejection(send('system.health', {}, fakeFetch(() => json(200, '['.repeat(200) + ']'.repeat(200))).fetch), FilestorProtocolError);
  assert.deepEqual(deep.issues, [{ location: 'body', pointer: '', keyword: 'max-depth' }]);
});

test('size limits apply to Content-Length before reading and to streamed bytes', async () => {
  const declared = trackedBody(['{}']);
  // A declared Content-Length is presented through a raw response-shaped object.
  const raw = fakeFetch(() => ({ status: 200, headers: new Headers({ 'content-type': 'application/json', 'content-length': '2048' }), body: declared.stream }));
  await rejection(send('system.health', {}, raw.fetch, { extra: { maxJsonBytes: 1024 } }), FilestorProtocolError, 'BODY_TOO_LARGE');
  assert.equal(declared.pulls, 0); assert.equal(declared.cancels, 1);
  const chunks = Array.from({ length: 8 }, () => 'x'.repeat(200));
  const streamed = trackedBody(['{"status":"', ...chunks]);
  await rejection(send('system.health', {}, fakeFetch(() => new Response(streamed.stream, { status: 200, headers: { 'content-type': 'application/json' } })).fetch,
    { extra: { maxJsonBytes: 1024 } }), FilestorProtocolError, 'BODY_TOO_LARGE');
  assert(streamed.pulls < 9); assert.equal(streamed.cancels, 1);
});

test('HTTP errors: serverCode and contract-fixed messages from bounded JSON only', async () => {
  const cases = [
    ['files.listPage', { query: { path: '' } }, 402, { error: 'Subscription required for ' + secret, code: 'SUBSCRIPTION_REQUIRED' }, 'SUBSCRIPTION_REQUIRED', 'HTTP 402', false],
    ['search.query', { query: { q: 'x' } }, 503, { error: 'Search down ' + secret, code: 'SEARCH_UNAVAILABLE' }, 'SEARCH_UNAVAILABLE', 'HTTP 503', null],
    ['search.query', { query: { q: 'x' } }, 503, { error: 'Billing ' + secret, code: 'BILLING_CHECK_UNAVAILABLE' }, 'BILLING_CHECK_UNAVAILABLE', 'HTTP 503', null],
    ['files.content', { query: { path: '/x' } }, 400, { error: 'Use exactly one authentication method', code: 'MIXED_CREDENTIALS' }, 'MIXED_CREDENTIALS', 'Use exactly one authentication method', false],
    ['files.upload', { body: { targetDir: '/r', file: { data: new Blob(['a']), filename: 'a' }, exclusive: true } }, 409, { error: 'File exists: /r/' + secret, code: 'FILE_EXISTS' }, 'FILE_EXISTS', 'HTTP 409', true],
    ['roots.updateVersioning', { path: { id: 'r' }, body: { enabled: true } }, 501, { error: 'Not supported by ' + secret, code: 'VERSIONING_NOT_SUPPORTED' }, 'VERSIONING_NOT_SUPPORTED', 'HTTP 501', true],
    ['files.listPage', { query: { path: '' } }, 402, { error: 'x', code: 'lowercase_code' }, null, 'HTTP 402', false],
    ['files.listPage', { query: { path: '' } }, 402, { error: 'x', code: 'A'.repeat(65) }, null, 'HTTP 402', false],
  ];
  for (const [id, input, status, body, serverCode, message, outcomeUnknown] of cases) {
    const error = await rejection(send(id, input, fakeFetch(() => json(status, body)).fetch), FilestorHttpError, 'HTTP');
    assert.equal(error.status, status); assert.equal(error.serverCode, serverCode); assert.equal(error.message, message);
    if (outcomeUnknown !== null) assert.equal(error.outcomeUnknown, outcomeUnknown, id);
    assert.deepEqual(Object.keys(error.toJSON()).sort(), ['code', 'conflict', 'message', 'name', 'operationId', 'outcomeUnknown', 'retryAfterMs', 'serverCode', 'status']);
    assert.equal(error.conflict, null);
  }
  // Unsupported versioning reads as data; the 501 update is an HttpError.
  const versioning = await send('roots.getVersioning', { path: { id: 'r' } }, fakeFetch(() => json(200, { supported: false, status: 'Disabled', reason: 'provider' })).fetch);
  assert.equal(versioning.data.supported, false);
});

test('opaque, non-JSON, oversized and undeclared error bodies are never read for values', async () => {
  // default (opaque binary) for an undeclared 4xx/5xx status: the body is cancelled unread.
  for (const status of [418, 500, 502, 504]) {
    const body = trackedBody([JSON.stringify({ code: 'LEAKED', error: secret })]);
    const error = await rejection(send('system.health', {}, fakeFetch(() => new Response(body.stream, { status, headers: { 'content-type': 'application/json' } })).fetch), FilestorHttpError);
    assert.equal(error.serverCode, null); assert.equal(error.message, `HTTP ${status}`); assert.equal(error.outcomeUnknown, false);
    assert.equal(body.pulls, 0); assert.equal(body.cancels, 1);
  }
  // A declared JSON status answered with HTML, an oversized body, an echo-prone 422 and a zero error-body limit.
  const html = trackedBody(['<html>' + secret]);
  assert.equal((await rejection(send('files.listPage', { query: { path: '' } }, fakeFetch(() => new Response(html.stream, { status: 402, headers: { 'content-type': 'text/html' } })).fetch), FilestorHttpError)).serverCode, null);
  assert.equal(html.pulls, 0); assert.equal(html.cancels, 1);
  const large = trackedBody([JSON.stringify({ code: 'SUBSCRIPTION_REQUIRED', error: 'x'.repeat(100) })]);
  assert.equal((await rejection(send('files.listPage', { query: { path: '' } }, fakeFetch(() => new Response(large.stream, { status: 402, headers: { 'content-type': 'application/json' } })).fetch,
    { extra: { maxErrorBodyBytes: 16 } }), FilestorHttpError)).serverCode, null);
  assert.equal(large.cancels, 1);
  const echo = trackedBody([JSON.stringify({ code: 'ECHO', error: secret })]);
  await rejection(send('files.content', { query: { path: '/x' } }, fakeFetch(() => new Response(echo.stream, { status: 422, headers: { 'content-type': 'application/json' } })).fetch), FilestorHttpError);
  assert.equal(echo.pulls, 0); assert.equal(echo.cancels, 1);
  const zero = trackedBody([JSON.stringify({ code: 'SUBSCRIPTION_REQUIRED' })]);
  assert.equal((await rejection(send('files.listPage', { query: { path: '' } }, fakeFetch(() => new Response(zero.stream, { status: 402, headers: { 'content-type': 'application/json' } })).fetch,
    { extra: { maxErrorBodyBytes: 0 } }), FilestorHttpError)).serverCode, null);
  assert.equal(zero.pulls, 0); assert.equal(zero.cancels, 1);
  // Retry-After is reported in milliseconds; invalid values are ignored.
  const limited = await rejection(send('shares.getPublicDownload', { path: { token: 't' } }, fakeFetch(() => json(429, { error: 'slow' }, { 'retry-after': '5' })).fetch), FilestorHttpError);
  assert.equal(limited.retryAfterMs, 5000); assert.equal(limited.outcomeUnknown, true);
});

test('Retry-After accepts delta-seconds and RFC 9110 HTTP-dates only', () => {
  const now = () => Date.parse('Sun, 06 Nov 1994 08:49:00 GMT');
  assert.equal(retry.retryAfterMs('0', now), 0);
  assert.equal(retry.retryAfterMs(' 120 ', now), 120_000);
  assert.equal(retry.retryAfterMs('9'.repeat(20), now), 9_007_199_254_740_991);
  for (const date of ['Sun, 06 Nov 1994 08:49:37 GMT', 'Sunday, 06-Nov-94 08:49:37 GMT', 'Sun Nov  6 08:49:37 1994']) assert.equal(retry.retryAfterMs(date, now), 37_000, date);
  assert.equal(retry.retryAfterMs('Sat, 05 Nov 1994 08:49:37 GMT', now), 0);
  for (const value of [null, '', '-1', '1.5', '2026-10-03', '1994-11-06T08:49:37Z', 'Sun, 06 Nov 1994 08:49:37 PST', 'tomorrow']) {
    assert.equal(retry.retryAfterMs(value, now), null, String(value));
  }
});

test('Retry-After rejects impossible HTTP-dates instead of normalizing them', () => {
  const now = () => Date.parse('Sun, 06 Nov 1994 08:49:00 GMT');
  // Date.parse alone would roll each of these over into a valid later date.
  for (const value of ['Wed, 31 Feb 2027 08:49:37 GMT', 'Mon, 29 Feb 2027 08:49:37 GMT', 'Mon, 31 Apr 1995 08:49:37 GMT',
    'Sun, 00 Nov 1994 08:49:37 GMT', 'Sun, 06 Nov 1994 24:00:00 GMT', 'Sun, 06 Nov 1994 08:60:00 GMT', 'Sun, 06 Nov 1994 08:49:60 GMT',
    'Wednesday, 31-Feb-27 08:49:37 GMT', 'Wed Feb 31 08:49:37 2027']) {
    assert.equal(retry.retryAfterMs(value, now), null, value);
  }
  // A real leap day is accepted.
  assert.equal(retry.retryAfterMs('Tue, 29 Feb 2028 00:00:00 GMT', now), Date.parse('2028-02-29T00:00:00Z') - now());
  assert.equal(retry.retryAfterMs('Sat, 29 Feb 1992 00:00:00 GMT', now), 0);
});

test('a two-digit rfc850 year more than 50 years ahead is the most recent past year', () => {
  const now = () => Date.parse('2026-10-03T00:00:00Z');
  // 27 is next year; 99 would be 2099, more than 50 years ahead, so it is 1999 and in the past.
  assert.equal(retry.retryAfterMs('Sunday, 03-Oct-27 00:00:00 GMT', now), Date.parse('2027-10-03T00:00:00Z') - now());
  assert.equal(retry.retryAfterMs('Sunday, 03-Oct-99 00:00:00 GMT', now), 0);
});

test('timeout versus caller abort, during headers and during a consumed JSON body, with no pending timer', async () => {
  const baseline = timers();
  const hang = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  for (const [id, input, outcomeUnknown] of [['system.health', {}, false], ['auth.requestPasswordReset', { body: { email: 'a@example.com' } }, true]]) {
    const timeout = await rejection(send(id, input, hang, { options: { timeoutMs: 15 } }), FilestorTimeoutError, 'TIMEOUT', { baseline });
    assert.equal(timeout.outcomeUnknown, outcomeUnknown);
    const caller = new AbortController();
    const pending = send(id, input, hang, { options: { signal: caller.signal, timeoutMs: 10_000 } });
    setTimeout(() => caller.abort(new Error(secret)), 5);
    const abort = await rejection(pending, FilestorAbortError, 'ABORTED', { baseline });
    assert.equal(abort.outcomeUnknown, outcomeUnknown);
    // During the body of a JSON response the client consumes itself.
    const stalled = (url, init) => new Response(trackedBody(['{"status":'], { stall: true, signal: init.signal }).stream, { status: 200, headers: { 'content-type': 'application/json' } });
    await rejection(send('system.health', {}, stalled, { options: { timeoutMs: 15 } }), FilestorTimeoutError, 'TIMEOUT', { baseline });
    const bodyCaller = new AbortController();
    const bodyPending = send('system.health', {}, stalled, { options: { signal: bodyCaller.signal, timeoutMs: 10_000 } });
    setTimeout(() => bodyCaller.abort(), 5);
    await rejection(bodyPending, FilestorAbortError, 'ABORTED', { baseline });
  }
});

test('a pre-aborted caller signal fails before fetch with outcomeUnknown false', async () => {
  const baseline = timers();
  const caller = new AbortController();
  caller.abort(new Error(secret));
  const { fetch, calls } = fakeFetch(() => assert.fail('fetch must not be invoked'));
  const error = await rejection(send('auth.requestPasswordReset', { body: { email: 'a@example.com' } }, fetch, { options: { signal: caller.signal } }), FilestorAbortError, 'ABORTED', { baseline });
  assert.equal(error.outcomeUnknown, false); assert.equal(calls.length, 0);
});

test('network failures keep only an allowlisted code and never the URL or cause', async () => {
  const url = 'https://api.filestor.example/api/share/' + secret;
  const cases = [
    [{ code: 'ECONNREFUSED' }, 'ECONNREFUSED'], [{ code: 'UND_ERR_CONNECT_TIMEOUT' }, 'ETIMEDOUT'], [{ code: 'CERT_HAS_EXPIRED' }, 'CERT_INVALID'],
    [{ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'CERT_INVALID'], [{ code: 'EPIPE' }, null], [{ code: secret }, null], [undefined, null],
  ];
  for (const [cause, networkCode] of cases) {
    const fetch = async () => { throw new TypeError('fetch failed ' + url, cause ? { cause: Object.assign(new Error(url), cause) } : undefined); };
    for (const [id, input, outcomeUnknown] of [['shares.getPublicInfo', { path: { token: secret } }, true], ['system.health', {}, false]]) {
      const error = await rejection(send(id, input, fetch), FilestorTransportError, 'NETWORK', { leaks: [url] });
      assert.equal(error.networkCode, networkCode); assert.equal(error.outcomeUnknown, outcomeUnknown, id);
    }
  }
  // Something that is not a response is a network failure after dispatch.
  for (const value of [null, 'text', { status: '200' }, { status: 200, body: 'not a stream' }]) {
    await rejection(send('auth.requestPasswordReset', { body: { email: 'a@example.com' } }, async () => value), FilestorTransportError, 'NETWORK');
  }
  // A synchronous throw from fetch counts as dispatched.
  const sync = await rejection(send('auth.requestPasswordReset', { body: { email: 'a@example.com' } }, () => { throw new Error(secret); }), FilestorTransportError);
  assert.equal(sync.outcomeUnknown, true);
});

test('outcomeUnknown follows retry safety for every post-dispatch failure', async () => {
  const mutation = ['auth.requestPasswordReset', { body: { email: 'a@example.com' } }];
  const read = ['system.health', {}];
  const failures = [
    [() => json(500, {}), FilestorHttpError], [() => new Response(null, { status: 204 }), FilestorProtocolError],
    [() => { throw new Error('x'); }, FilestorTransportError],
  ];
  for (const [respond, Class] of failures) {
    assert.equal((await rejection(send(...mutation, async () => respond()), Class)).outcomeUnknown, true, Class.name);
    assert.equal((await rejection(send(...read, async () => respond()), Class)).outcomeUnknown, false, Class.name);
  }
});

test('outcomes match only their declared status and pointer values; partial bulk results are unchanged', async () => {
  const required = { ok: false, plan: 'team', paymentActionRequired: true, paymentStatus: 'requires_action', invoiceId: null, portalUrl: 'https://billing.stripe.com/p/session' };
  const changed = await send('stripe.changePlan', { body: { plan: 'team' } }, fakeFetch(() => json(200, required)).fetch).catch((error) => error);
  if (changed instanceof errors.FilestorProtocolError) assert.fail(`changePlan payload must validate: ${JSON.stringify(changed.issues)}`);
  assert.deepEqual(changed.outcome, { kind: 'user-action-required', reason: 'payment-action-required' });
  assert.deepEqual(changed.data, required);
  const upgrade = { ok: true, plan: 'team', immediateInvoice: true, scheduledDowngrade: false, effectiveAt: null, invoiceId: null, paymentStatus: 'paid' };
  const done = await send('stripe.changePlan', { body: { plan: 'team' } }, fakeFetch(() => json(200, upgrade)).fetch);
  assert.equal(Object.hasOwn(done, 'outcome'), false);
  const results = { results: [{ path: '/a', ok: true }, { path: '/b', ok: false, error: 'Delete failed' }] };
  const bulk = await send('files.bulkDelete', { body: { paths: ['/a', '/b'] } }, fakeFetch(() => json(200, results)).fetch);
  assert.deepEqual(bulk.data, results); assert.equal(Object.hasOwn(bulk, 'outcome'), false);
});
