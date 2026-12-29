import assert from 'node:assert/strict';
import { test } from 'node:test';
import { client, errors, helpers } from './fixtures/client-modules.mjs';
import { bytes, encoder, fakeFetch, json, rejection, secret, trackedBody } from './fixtures/client-wire.mjs';

// Transfer helpers PR 1 (docs/design/transfer-helpers.md sections 4–8 and
// 12): the pure helpers driven through real `session` clients with injected
// fetch fakes. Everything is offline.
const { createClient, createMemoryCookieJar, FilestorAbortError, FilestorHttpError, FilestorTimeoutError, FilestorTransportError, FilestorUnsupportedError,
  FilestorValidationError } = client;
const { FilestorHelperError, bulkDelete, directoryEntries, directoryPages, downloadFile, readBounded, summarizeBulkDelete, uploadBlob } = helpers;
const origin = 'https://app.filestor.example';
const session = (fetch, extra = {}) => createClient({ baseUrl: origin, frontendOrigin: origin, auth: { mode: 'session', cookies: createMemoryCookieJar() }, fetch, ...extra });
const entry = (name) => ({ name, path: '/docs/' + name, type: 'file', size: 1, modifiedAt: 0, mimeType: null, permissions: 'rw' });
const page = (names, nextCursor) => json(200, { entries: names.map(entry), nextCursor });
const query = (call) => new URL(call.url).searchParams;
const cursorSentinel = 'cursor-' + secret;
const pathSentinel = '/private/' + secret;
const locationSentinel = 'https://signed.example/object?sig=' + secret;

/** Asserts a helper error: class, code, flags and value-free JSON. */
function helperError(error, code, { operationId, outcomeUnknown = false, performed = false, leaks = [] } = {}) {
  assert(error instanceof FilestorHelperError, `expected FilestorHelperError, got ${error?.constructor?.name}: ${error?.message}`);
  assert(error instanceof errors.FilestorError);
  assert.equal(error.code, code);
  if (operationId !== undefined) assert.equal(error.operationId, operationId);
  assert.equal(error.outcomeUnknown, outcomeUnknown);
  assert.equal(error.performed, performed);
  assert(!Object.hasOwn(error, 'cause'));
  const text = JSON.stringify(error) + error.message + String(error.stack);
  for (const leak of [secret, cursorSentinel, pathSentinel, locationSentinel, ...leaks]) assert(!text.includes(leak), `helper error must not contain ${leak}`);
  return error;
}
async function helperRejection(promise, code, options) {
  let caught;
  try { await promise; } catch (error) { caught = error; }
  return helperError(caught, code, options);
}
function helperThrow(fn, code, options) {
  let caught;
  try { fn(); } catch (error) { caught = error; }
  return helperError(caught, code, options);
}
async function collect(iterable) {
  const items = [];
  for await (const item of iterable) items.push(item);
  return items;
}

// ---------------------------------------------------------------- iterator

test('iterator: multi-page exhaustion sends each opaque cursor verbatim with a fixed query', async () => {
  const cursors = ['a+b/=&?#%20 ' + cursorSentinel, 'é next'];
  const { fetch, calls } = fakeFetch((url, init, all) => all.length === 1 ? page(['a', 'b'], cursors[0]) : all.length === 2 ? page(['c'], cursors[1]) : page([], null));
  const pages = await collect(directoryPages(session(fetch), { path: '/docs', sort: 'modified', order: 'desc', limit: 2 }));
  assert.deepEqual(pages.map(({ entries, nextCursor, pageIndex }) => [entries.map(({ name }) => name), nextCursor, pageIndex]),
    [[['a', 'b'], cursors[0], 0], [['c'], cursors[1], 1], [[], null, 2]]);
  assert(pages.every((item) => Object.isFrozen(item)));
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(new URL(call.url).pathname, '/api/files/page');
    assert.equal(call.init.method, 'GET');
    const params = query(call);
    assert.deepEqual([params.get('path'), params.get('sort'), params.get('order'), params.get('limit')], ['/docs', 'modified', 'desc', '2']);
  }
  assert.deepEqual(calls.map((call) => query(call).getAll('cursor')), [[], [cursors[0]], [cursors[1]]]);
});

test('iterator: ACL-emptied pages with a cursor are yielded and the iteration continues', async () => {
  const { fetch, calls } = fakeFetch((url, init, all) => all.length < 3 ? page([], 'c' + all.length) : page(['visible'], null));
  const pages = await collect(directoryPages(session(fetch), { path: '' }));
  assert.deepEqual(pages.map(({ entries, nextCursor, pageIndex }) => [entries.length, nextCursor, pageIndex]), [[0, 'c1', 0], [0, 'c2', 1], [1, null, 2]]);
  assert.equal(calls.length, 3);
  // An omitted limit keeps the server default; no other query key is sent.
  assert.deepEqual([...query(calls[0]).keys()], ['path']);
});

test('iterator: a starting cursor resumes, and repeats of the start, previous or an earlier cursor are refused before another request', async () => {
  const start = 'start-' + cursorSentinel;
  {
    const { fetch, calls } = fakeFetch(() => page(['x'], 'next'));
    const iterator = directoryPages(session(fetch), { path: '/docs', cursor: start }, { maxPages: 10 });
    const first = await iterator.next();
    assert.equal(first.value.nextCursor, 'next');
    assert.equal(query(calls[0]).get('cursor'), start);
    assert.equal(query(calls[0]).get('path'), '/docs');
  }
  for (const [label, sequence, yielded] of [
    ['start', [start], 0],
    ['previous', ['c1', 'c1'], 1],
    ['earlier', ['c1', 'c2', 'c1'], 2],
    ['start later', ['c1', start], 1],
    ['empty string', ['', ''], 1],
  ]) {
    const { fetch, calls } = fakeFetch((url, init, all) => page(['e'], sequence[all.length - 1]));
    const seen = [];
    const iterator = directoryPages(session(fetch), { path: '/docs', cursor: start });
    const error = await helperRejection((async () => { for await (const item of iterator) seen.push(item); })(), 'REPEATED_CURSOR',
      { operationId: 'files.listPage' });
    assert.equal(seen.length, yielded, label);
    assert.equal(calls.length, sequence.length, label + ': no request after the repeat');
    assert.deepEqual(await iterator.next(), { value: undefined, done: true });
    assert.equal(calls.length, sequence.length);
    void error;
  }
});

test('iterator: maxPages bounds the pages, refuses the next pull without a request and leaves a resumable cursor', async () => {
  const { fetch, calls } = fakeFetch((url, init, all) => page(['p' + all.length], 'c' + all.length));
  const client = session(fetch);
  const seen = [];
  const iterator = directoryPages(client, { path: '/docs' }, { maxPages: 2 });
  await helperRejection((async () => { for await (const item of iterator) seen.push(item); })(), 'PAGE_LIMIT_EXCEEDED', { operationId: 'files.listPage' });
  assert.equal(seen.length, 2);
  assert.equal(calls.length, 2);
  const resume = seen.at(-1).nextCursor;
  const resumed = directoryPages(client, { path: '/docs', cursor: resume }, { maxPages: 1 });
  const next = await resumed.next();
  assert.equal(query(calls[2]).get('cursor'), resume);
  assert.equal(next.value.pageIndex, 0);
  // A bound reached on the last page is not an error.
  const { fetch: finite, calls: finiteCalls } = fakeFetch((url, init, all) => page(['x'], all.length === 2 ? null : 'c' + all.length));
  assert.equal((await collect(directoryPages(session(finite), { path: '' }, { maxPages: 2 }))).length, 2);
  assert.equal(finiteCalls.length, 2);
  // The default bound is 1,000 pages.
  const { fetch: endless, calls: endlessCalls } = fakeFetch((url, init, all) => page([], 'c' + all.length));
  let count = 0;
  await helperRejection((async () => { for await (const item of directoryPages(session(endless), { path: '' })) { void item; count += 1; } })(), 'PAGE_LIMIT_EXCEEDED');
  assert.equal(count, 1_000);
  assert.equal(endlessCalls.length, 1_000);
});

test('iterator: lazy, one request per pull, and break or return sends nothing further', async () => {
  const { fetch, calls } = fakeFetch((url, init, all) => page(['e' + all.length], 'c' + all.length));
  const iterator = directoryPages(session(fetch), { path: '' });
  assert.equal(calls.length, 0, 'creating the iterator sends nothing');
  await iterator.next();
  assert.equal(calls.length, 1);
  await iterator.next();
  assert.equal(calls.length, 2);
  // Concurrent pulls are queued, never parallel or prefetched.
  const [a, b] = await Promise.all([iterator.next(), iterator.next()]);
  assert.deepEqual([a.value.pageIndex, b.value.pageIndex], [2, 3]);
  assert.equal(calls.length, 4);
  assert.deepEqual(await iterator.return(), { value: undefined, done: true });
  assert.deepEqual(await iterator.next(), { value: undefined, done: true });
  assert.equal(calls.length, 4);
  let broke = 0;
  for await (const item of directoryPages(session(fetch), { path: '' })) { void item; broke += 1; break; }
  assert.equal(broke, 1);
  assert.equal(calls.length, 5);
  const entries = directoryEntries(session(fetch), { path: '' });
  for await (const item of entries) { assert.equal(item.name, 'e6'); break; }
  assert.equal(calls.length, 6);
  // A consumer error ends the iteration with no further request.
  await assert.rejects((async () => { for await (const item of directoryPages(session(fetch), { path: '' })) { void item; throw new Error('consumer'); } })(), /consumer/);
  assert.equal(calls.length, 7);
});

test('iterator: aborts during a page and between pages are the client\'s abort errors', async () => {
  const controller = new AbortController();
  const { fetch, calls } = fakeFetch((url, init, all) => {
    if (all.length === 1) return page(['a'], 'c1');
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      controller.abort();
    });
  });
  const iterator = directoryPages(session(fetch), { path: '' }, { signal: controller.signal });
  await iterator.next();
  const during = await rejection(iterator.next(), FilestorAbortError, 'ABORTED', { leaks: ['c1'] });
  assert.equal(during.outcomeUnknown, false);
  assert.equal(calls.length, 2);
  // Between pages: the client's pre-dispatch check refuses the next page.
  const between = new AbortController();
  const { fetch: listing, calls: listingCalls } = fakeFetch((url, init, all) => page(['a'], 'c' + all.length));
  const second = directoryPages(session(listing), { path: '' }, { signal: between.signal });
  await second.next();
  between.abort();
  const error = await rejection(second.next(), FilestorAbortError, 'ABORTED');
  assert.equal(error.outcomeUnknown, false);
  assert.equal(listingCalls.length, 1);
  assert.deepEqual(await second.next(), { value: undefined, done: true });
});

test('iterator: a 403, 503 or network error mid-iteration passes through unchanged after earlier pages', async () => {
  for (const [failure, Class, code] of [
    [() => json(403, { error: 'Forbidden' }), FilestorHttpError, 'HTTP'],
    [() => json(503, { error: 'Unavailable', code: 'SEARCH_UNAVAILABLE' }), FilestorHttpError, 'HTTP'],
    [() => Promise.reject(Object.assign(new TypeError('fetch failed ' + cursorSentinel), { cause: { code: 'ECONNRESET' } })), FilestorTransportError, 'NETWORK'],
  ]) {
    const { fetch, calls } = fakeFetch((url, init, all) => all.length === 1 ? page(['a'], cursorSentinel) : failure());
    const seen = [];
    const error = await rejection((async () => { for await (const item of directoryPages(session(fetch), { path: pathSentinel })) seen.push(item); })(),
      Class, code, { leaks: [cursorSentinel, pathSentinel] });
    assert.equal(error.outcomeUnknown, false, 'files.listPage is retry-safe');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].nextCursor, cursorSentinel, 'the last yielded cursor is the resume point');
    assert.equal(calls.length, 2);
  }
});

test('iterator: an opt-in retry policy applies to each page call through the client; the iterator never retries itself', async () => {
  const { fetch, calls } = fakeFetch((url, init, all) => all.length === 1 ? new Response(null, { status: 503 }) : all.length === 2 ? page(['a'], 'c') : page(['b'], null));
  const pages = await collect(directoryPages(session(fetch), { path: '' }, { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }));
  assert.equal(pages.length, 2);
  assert.equal(calls.length, 3);
  assert.equal(query(calls[1]).get('cursor'), null);
  // Without a policy a 503 ends the iteration after one dispatch.
  const { fetch: failing, calls: failingCalls } = fakeFetch(() => new Response(null, { status: 503 }));
  await rejection(collect(directoryPages(session(failing), { path: '' })), FilestorHttpError, 'HTTP');
  assert.equal(failingCalls.length, 1);
});

test('iterator: options and query are closed snapshots, refused before any request', () => {
  const { fetch, calls } = fakeFetch(() => page([], null));
  const client = session(fetch);
  const getter = { path: '' }; Object.defineProperty(getter, 'cursor', { enumerable: true, get() { throw new Error('getter ran'); } });
  const optionGetter = {}; Object.defineProperty(optionGetter, 'maxPages', { enumerable: true, get() { throw new Error('getter ran'); } });
  class Query { constructor() { this.path = ''; } }
  for (const [input, options] of [
    [{ path: '' }, { maxPages: 0 }], [{ path: '' }, { maxPages: 100_001 }], [{ path: '' }, { maxPages: 1.5 }], [{ path: '' }, { maxPages: '2' }],
    [{ path: '' }, { maxPages: undefined }], [{ path: '' }, { extra: 1 }], [{ path: '' }, optionGetter], [{ path: '' }, null], [{ path: '' }, []],
    [{ path: '' }, { retry: new Map() }], [{ path: '', extra: secret }], [getter], [new Query()], [null], ['/docs'], [{ path: '', cursor: undefined }],
    [Object.create({ path: '' })],
  ]) {
    helperThrow(() => directoryPages(client, input, options), 'INVALID_OPTIONS', { operationId: 'files.listPage' });
    helperThrow(() => directoryEntries(client, input, options), 'INVALID_OPTIONS', { operationId: 'files.listPage' });
  }
  for (const maxPages of [1, 100_000]) directoryPages(client, { path: '' }, { maxPages });
  directoryPages(client, Object.assign(Object.create(null), { path: '' }));
  assert.equal(calls.length, 0);
});

test('iterator: the query snapshot is taken when called; later caller mutation changes nothing', async () => {
  const { fetch, calls } = fakeFetch((url, init, all) => page([], all.length === 1 ? 'c' : null));
  const input = { path: '/a', limit: 5 };
  const options = { retry: { maxAttempts: 2 } };
  const iterator = directoryPages(session(fetch), input, options);
  input.path = '/b'; input.limit = 'x'; options.retry.maxAttempts = 'x';
  await collect(iterator);
  assert.deepEqual(calls.map((call) => [query(call).get('path'), query(call).get('limit')]), [['/a', '5'], ['/a', '5']]);
});

test('iterator: client errors such as gating and validation pass through unchanged, before the network', async () => {
  const { fetch, calls } = fakeFetch(() => page([], null));
  const none = createClient({ baseUrl: origin, auth: { mode: 'none' }, fetch });
  const gated = await rejection(directoryPages(none, { path: '' }).next(), FilestorUnsupportedError, 'UNSUPPORTED_AUTH_MODE');
  assert.equal(gated.reason, 'principal-not-accepted');
  await rejection(directoryPages(session(fetch), { path: '', limit: 501 }).next(), FilestorValidationError, 'INVALID_INPUT');
  await rejection(directoryPages(session(fetch), { path: '', cursor: 7 }).next(), FilestorValidationError, 'INVALID_INPUT');
  await rejection(directoryPages(session(fetch), { path: '' }, { timeoutMs: 0 }).next(), FilestorValidationError, 'INVALID_INPUT');
  assert.equal(calls.length, 0);
});

test('iterator: entries flatten pages with the same bounds and errors', async () => {
  const { fetch } = fakeFetch((url, init, all) => all.length === 1 ? page(['a', 'b'], 'c1') : all.length === 2 ? page([], 'c2') : page(['c'], null));
  assert.deepEqual((await collect(directoryEntries(session(fetch), { path: '' }))).map(({ name }) => name), ['a', 'b', 'c']);
  const { fetch: endless } = fakeFetch((url, init, all) => page(['x'], 'c' + all.length));
  const names = [];
  await helperRejection((async () => { for await (const item of directoryEntries(session(endless), { path: '' }, { maxPages: 3 })) names.push(item.name); })(), 'PAGE_LIMIT_EXCEEDED');
  assert.equal(names.length, 3);
  const { fetch: looping } = fakeFetch(() => page(['x'], 'same'));
  await helperRejection(collect(directoryEntries(session(looping), { path: '' })), 'REPEATED_CURSOR');
});

// ------------------------------------------------------------- bulk delete

const bulkResponse = (results) => json(200, { results });
const ok = (path) => ({ path, ok: true });
const failed = (path) => ({ path, ok: false, error: 'Delete failed' });

test('bulk delete: one call, summary beside the unchanged payload', async () => {
  for (const [label, paths, results, expected] of [
    ['all succeeded', ['/a', '/b'], [ok('/a'), ok('/b')], { partialFailure: false, succeeded: 2, failed: 0, matchesRequest: true }],
    ['mixed', ['/a', '/b'], [ok('/a'), failed('/b')], { partialFailure: true, succeeded: 1, failed: 1, matchesRequest: true }],
    ['all failed', ['/a', '/b'], [failed('/a'), failed('/b')], { partialFailure: true, succeeded: 0, failed: 2, matchesRequest: true }],
    ['empty', [], [], { partialFailure: false, succeeded: 0, failed: 0, matchesRequest: true }],
    ['duplicates by position', ['/a', '/a'], [ok('/a'), failed('/a')], { partialFailure: true, succeeded: 1, failed: 1, matchesRequest: true }],
    ['missing entry', ['/a', '/b'], [ok('/a')], { partialFailure: true, succeeded: 1, failed: 0, matchesRequest: false }],
    ['reordered', ['/a', '/b'], [ok('/b'), ok('/a')], { partialFailure: true, succeeded: 2, failed: 0, matchesRequest: false }],
    ['extra entry', ['/a'], [ok('/a'), ok('/b')], { partialFailure: true, succeeded: 2, failed: 0, matchesRequest: false }],
    ['other path', ['/a'], [ok('/z')], { partialFailure: true, succeeded: 1, failed: 0, matchesRequest: false }],
    ['results for an empty request', [], [ok('/a')], { partialFailure: true, succeeded: 1, failed: 0, matchesRequest: false }],
  ]) {
    const { fetch, calls } = fakeFetch(() => bulkResponse(results));
    const summary = await bulkDelete(session(fetch), { paths });
    assert.deepEqual({ partialFailure: summary.partialFailure, succeeded: summary.succeeded, failed: summary.failed, matchesRequest: summary.matchesRequest }, expected, label);
    assert.equal(summary.status, 200);
    assert.deepEqual(summary.data, { results }, label + ': no entry dropped, reordered or rewritten');
    assert(Object.isFrozen(summary));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(new URL(calls[0].url).pathname, '/api/files/bulk-delete');
    assert.deepEqual(JSON.parse(calls[0].init.body), { paths });
  }
});

test('bulk delete: the requested paths are snapshotted before the call', async () => {
  const paths = ['/a', '/b'];
  const { fetch } = fakeFetch(() => { paths.reverse(); paths.push('/c'); return bulkResponse([ok('/a'), ok('/b')]); });
  const summary = await bulkDelete(session(fetch), { paths });
  assert.equal(summary.matchesRequest, true);
  assert.equal(summary.partialFailure, false);
});

test('bulk delete: summarizeBulkDelete is pure and keeps the payload identical and unmutated', () => {
  const data = { results: [ok('/a'), failed('/b')] };
  const before = structuredClone(data);
  const summary = summarizeBulkDelete(['/a', '/b'], data);
  assert.equal(summary.data, data);
  assert.deepEqual(data, before);
  assert(!Object.isFrozen(data), 'the payload is neither copied nor frozen');
  assert.deepEqual({ ...summary }, { status: 200, data, partialFailure: true, succeeded: 1, failed: 1, matchesRequest: true });
  // A payload without a results array is never reported as a full success.
  for (const odd of [{}, { results: null }, { results: [null] }, { results: [{ path: '/a' }] }, null]) {
    const derived = summarizeBulkDelete(['/a'], odd);
    assert.equal(derived.matchesRequest, false);
    assert.equal(derived.partialFailure, true);
  }
  assert.equal(summarizeBulkDelete([], {}).partialFailure, true);
  const sparse = ['/a']; sparse.length = 2;
  const accessor = ['/a']; Object.defineProperty(accessor, 0, { get() { throw new Error('getter ran'); } });
  for (const requested of ['/a', null, { length: 0 }, sparse, accessor]) {
    helperThrow(() => summarizeBulkDelete(requested, data), 'INVALID_OPTIONS', { operationId: 'files.bulkDelete' });
  }
});

test('bulk delete: a failure after dispatch is the client\'s error with outcomeUnknown, dispatched exactly once', async () => {
  const retry = { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 };
  for (const respond of [() => new Response(null, { status: 503 }), () => json(400, { error: 'Too many paths' }),
    () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))]) {
    for (const extra of [{}, { retry }]) {
      const { fetch, calls } = fakeFetch(respond);
      const caught = await bulkDelete(session(fetch, extra), { paths: [pathSentinel] }, { retry }).then(() => assert.fail('resolved'), (error) => error);
      assert(caught instanceof FilestorHttpError || caught instanceof FilestorTransportError);
      assert.equal(caught.outcomeUnknown, true);
      assert(!JSON.stringify(caught).includes(secret));
      assert.equal(calls.length, 1);
    }
  }
  const { fetch, calls } = fakeFetch((url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })));
  const timeout = await rejection(bulkDelete(session(fetch), { paths: ['/a'] }, { timeoutMs: 20, retry }), FilestorTimeoutError, 'TIMEOUT');
  assert.equal(timeout.outcomeUnknown, true);
  assert.equal(calls.length, 1);
});

test('bulk delete: input is a closed record; the client validates the paths and the 500-path limit', async () => {
  const { fetch, calls } = fakeFetch(() => bulkResponse([]));
  for (const input of [{}, { paths: '/a' }, { paths: ['/a'], extra: 1 }, null, { paths: undefined }]) {
    await helperRejection(bulkDelete(session(fetch), input), 'INVALID_OPTIONS', { operationId: 'files.bulkDelete' });
  }
  await helperRejection(bulkDelete(session(fetch), { paths: [] }, { maxPages: 1 }), 'INVALID_OPTIONS');
  await rejection(bulkDelete(session(fetch), { paths: Array.from({ length: 501 }, (_, i) => '/' + i) }), FilestorValidationError, 'INVALID_INPUT');
  await rejection(bulkDelete(session(fetch), { paths: [1] }), FilestorValidationError, 'INVALID_INPUT');
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------------ upload

const created = (name = 'notes.txt') => json(201, entry(name));
// The fetch fake reads a streamed multipart body before it answers.
const multipart = (call) => call.wire.toString('latin1');

test('upload: one multipart call with the exact filename and an explicit exclusive', async () => {
  for (const [overwrite, exclusive] of [[undefined, 'true'], [false, 'true'], [true, 'false']]) {
    const { fetch, calls } = fakeFetch(() => created());
    const input = { targetDir: '/docs', filename: 'notes draft.txt', data: new Blob(['hello']) };
    if (overwrite !== undefined) input.overwrite = overwrite;
    const result = await uploadBlob(session(fetch), input);
    assert.deepEqual({ kind: result.kind, status: result.status, name: result.data.name }, { kind: 'data', status: 201, name: 'notes.txt' });
    assert.equal(calls.length, 1);
    const form = calls[0].form;
    assert(calls[0].init.body instanceof ReadableStream);
    assert.deepEqual([form.get('targetDir'), form.get('exclusive'), form.get('file').name], ['/docs', exclusive, 'notes draft.txt']);
    assert.match(calls[0].init.headers.get('content-type'), /^multipart\/form-data; boundary=----FilestorFormBoundary[0-9a-f]{32}$/,
      'the client chooses the multipart boundary');
    const text = multipart(calls[0]);
    assert(text.includes('filename="notes draft.txt"'));
    assert(text.includes('name="exclusive"\r\n\r\n' + exclusive + '\r\n'));
  }
});

test('upload: a 409 conflict is the client\'s error, with outcomeUnknown', async () => {
  const { fetch, calls } = fakeFetch(() => json(409, { error: 'File already exists' }));
  const error = await rejection(uploadBlob(session(fetch), { targetDir: '/docs', filename: 'a.txt', data: new Blob(['x']) }), FilestorHttpError, 'HTTP');
  assert.equal(error.status, 409);
  assert.equal(error.outcomeUnknown, true);
  assert.equal(calls.length, 1);
});

test('upload: maxBytes refuses a larger Blob by its intrinsic size before dispatch', async () => {
  const { fetch, calls } = fakeFetch(() => created());
  const client = session(fetch);
  await helperRejection(uploadBlob(client, { targetDir: '/docs', filename: 'a.txt', data: new Blob(['hello']), maxBytes: 4 }), 'SOURCE_TOO_LARGE',
    { operationId: 'files.upload', outcomeUnknown: false, performed: false });
  // A subclass that misreports its size is measured intrinsically.
  class Lying extends Blob { get size() { return 1; } }
  await helperRejection(uploadBlob(client, { targetDir: '/docs', filename: 'a.txt', data: new Lying(['hello']), maxBytes: 4 }), 'SOURCE_TOO_LARGE');
  assert.equal(calls.length, 0);
  await uploadBlob(client, { targetDir: '/docs', filename: 'a.txt', data: new Blob(['hello']), maxBytes: 5 });
  await uploadBlob(client, { targetDir: '/docs', filename: 'a.txt', data: new Blob([]), maxBytes: 0 });
  assert.equal(calls.length, 2);
  // A value that is not a Blob is left to the client's FilePart guard.
  await rejection(uploadBlob(client, { targetDir: '/docs', filename: 'a.txt', data: { size: 1 }, maxBytes: 4 }), FilestorValidationError, 'INVALID_INPUT');
  assert.equal(calls.length, 2);
});

test('upload: never replayed under any retry policy; failures after dispatch have outcomeUnknown', async () => {
  const retry = { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 };
  for (const respond of [() => new Response(null, { status: 503 }), () => new Response(null, { status: 413 }),
    () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))]) {
    const { fetch, calls } = fakeFetch(respond);
    const caught = await uploadBlob(session(fetch, { retry }), { targetDir: '/docs', filename: 'a.txt', data: new Blob(['x']) }, { retry })
      .then(() => assert.fail('resolved'), (error) => error);
    assert(caught instanceof FilestorHttpError || caught instanceof FilestorTransportError);
    assert.equal(caught.outcomeUnknown, true);
    assert.equal(calls.length, 1);
  }
});

test('upload: options are closed and checked before dispatch; the client owns FilePart rules', async () => {
  const { fetch, calls } = fakeFetch(() => created());
  const client = session(fetch);
  const base = { targetDir: '/docs', filename: 'a.txt', data: new Blob(['x']) };
  for (const [input, options] of [[{ ...base, overwrite: 'true' }], [{ ...base, overwrite: 1 }], [{ ...base, maxBytes: -1 }], [{ ...base, maxBytes: 1.5 }],
    [{ ...base, maxBytes: 2 ** 53 }], [{ ...base, maxBytes: '4' }], [{ ...base, exclusive: false }], [{ ...base, extra: 1 }], [base, { maxBytes: 1 }],
    [base, { extra: 1 }], [null]]) {
    await helperRejection(uploadBlob(client, input, options), 'INVALID_OPTIONS', { operationId: 'files.upload' });
  }
  for (const input of [{ targetDir: '/docs', data: new Blob(['x']) }, { ...base, filename: '' }, { ...base, filename: 'a\r\nb' }, { ...base, data: 'x' },
    { filename: 'a.txt', data: new Blob(['x']) }]) {
    await rejection(uploadBlob(client, input), FilestorValidationError, 'INVALID_INPUT');
  }
  assert.equal(calls.length, 0);
});

test('typed-client D9 (b): the per-call deadline maximum is 86,400,000 ms; the client-level range is unchanged', async () => {
  const { fetch, calls } = fakeFetch(() => created());
  const result = await uploadBlob(session(fetch), { targetDir: '/docs', filename: 'a.txt', data: new Blob(['x']) }, { timeoutMs: 86_400_000 });
  assert.equal(result.status, 201);
  await rejection(uploadBlob(session(fetch), { targetDir: '/docs', filename: 'a.txt', data: new Blob(['x']) }, { timeoutMs: 86_400_001 }),
    FilestorValidationError, 'INVALID_INPUT');
  assert.throws(() => session(fetch, { timeoutMs: 600_001 }), (error) => error.code === 'INVALID_CONFIG');
  assert.equal(calls.length, 1);
});

// ---------------------------------------------------------------- download

const content = (body, headers = {}) => new Response(body, { status: 200, headers });

test('download: inline=1, and a 200 stream stays bytes whatever its Content-Type', async () => {
  const text = '{"looks":"like json"}';
  const { fetch, calls } = fakeFetch(() => content(text, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="x.json"' }));
  const result = await downloadFile(session(fetch), { path: '/docs/x.json' });
  assert.equal(result.kind, 'stream');
  assert.equal(result.status, 200);
  assert.equal(result.contentType, 'application/json');
  assert.equal(result.headers['Content-Disposition'], 'attachment; filename="x.json"');
  assert.equal((await bytes(result.body)).toString(), text);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/api/files/content');
  assert.deepEqual([...url.searchParams], [['path', '/docs/x.json'], ['inline', '1']]);
});

test('download: a 302 is returned as metadata and never fetched, whatever its Location', async () => {
  for (const location of [locationSentinel, 'http://169.254.169.254/latest/meta-data', 'http://127.0.0.1:9/private', 'https://app.filestor.example/api/files/content?path=x']) {
    const { fetch, calls } = fakeFetch(() => new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } }));
    const result = await downloadFile(session(fetch), { path: '/docs/a' }, { maxBytes: 1, retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } });
    assert.deepEqual({ ...result }, { kind: 'redirect', status: 302, location, headers: { 'Cache-Control': 'no-store', Location: location } });
    assert.equal(calls.length, 1, 'no second request to the redirect target');
    assert.equal(calls[0].init.redirect, 'manual');
  }
});

test('download: maxBytes errors the stream on the read that would exceed it, cancelling the body exactly once', async () => {
  const tracker = trackedBody(['abc', 'def', 'ghi']);
  const { fetch } = fakeFetch(() => content(tracker.stream));
  const result = await downloadFile(session(fetch), { path: pathSentinel }, { maxBytes: 5 });
  assert.equal(tracker.pulls, 0, 'nothing is read before the caller pulls');
  const reader = result.body.getReader();
  assert.deepEqual(Buffer.from((await reader.read()).value).toString(), 'abc');
  const error = await reader.read().then(() => assert.fail('read past the cap'), (caught) => caught);
  helperError(error, 'DOWNLOAD_TOO_LARGE', { operationId: 'files.content', outcomeUnknown: false, performed: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tracker.cancels, 1);
  await reader.cancel().catch(() => {});
  assert.equal(tracker.cancels, 1);
  // Exactly at the cap is accepted.
  const exact = trackedBody(['abc', 'de']);
  const { fetch: exactFetch } = fakeFetch(() => content(exact.stream));
  assert.equal((await bytes((await downloadFile(session(exactFetch), { path: '/a' }, { maxBytes: 5 })).body)).toString(), 'abcde');
  assert.equal(exact.cancels, 0);
  // A caller cancelling the bounded stream releases the body once.
  const abandoned = trackedBody(['abc', 'def']);
  const { fetch: abandonFetch } = fakeFetch(() => content(abandoned.stream));
  const stream = (await downloadFile(session(abandonFetch), { path: '/a' }, { maxBytes: 100 })).body;
  await stream.cancel();
  await stream.cancel();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(abandoned.cancels, 1);
});

test('download: readBounded collects within its cap and refuses beyond it', async () => {
  assert.deepEqual(Buffer.from(await readBounded(trackedBody(['ab', 'cd']).stream, 4)).toString(), 'abcd');
  assert.equal((await readBounded(trackedBody([]).stream, 0)).byteLength, 0);
  const over = trackedBody(['ab', 'cd', 'ef']);
  helperError(await readBounded(over.stream, 3).then(() => assert.fail('resolved'), (error) => error), 'DOWNLOAD_TOO_LARGE',
    { operationId: null, performed: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(over.cancels, 1);
  for (const maxBytes of [undefined, -1, 1.5, '4', 2 ** 53]) {
    await helperRejection(readBounded(trackedBody(['a']).stream, maxBytes), 'INVALID_OPTIONS', { operationId: null });
  }
  const locked = trackedBody(['a']).stream; locked.getReader();
  await helperRejection(readBounded(locked, 4), 'INVALID_OPTIONS');
  await helperRejection(readBounded(null, 4), 'INVALID_OPTIONS');
  const strings = new ReadableStream({ start(controller) { controller.enqueue('text'); controller.close(); } });
  await helperRejection(readBounded(strings, 100), 'UNEXPECTED_RESULT');
  // A bounded download read through readBounded keeps the download's error.
  const tracker = trackedBody(['abc', 'def']);
  const { fetch } = fakeFetch(() => content(tracker.stream));
  const result = await downloadFile(session(fetch), { path: '/a' }, { maxBytes: 4 });
  await helperRejection(readBounded(result.body, 100), 'DOWNLOAD_TOO_LARGE', { operationId: 'files.content', performed: true });
});

test('download: an abort during the body is the client\'s abort error through the bounded stream', async () => {
  const controller = new AbortController();
  let tracker;
  const { fetch } = fakeFetch((url, init) => { tracker = trackedBody(['ab'], { stall: true, signal: init.signal }); return content(tracker.stream); });
  const result = await downloadFile(session(fetch), { path: '/a' }, { maxBytes: 100, signal: controller.signal });
  const reader = result.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'ab');
  const pending = reader.read();
  controller.abort();
  await rejection(pending, FilestorAbortError, 'ABORTED');
  // Without a cap the client's stream is returned unchanged.
  const plain = new AbortController();
  const { fetch: plainFetch } = fakeFetch((url, init) => content(trackedBody(['ab'], { stall: true, signal: init.signal }).stream));
  const unbounded = await downloadFile(session(plainFetch), { path: '/a' }, { signal: plain.signal });
  const plainReader = unbounded.body.getReader();
  await plainReader.read();
  const waiting = plainReader.read();
  plain.abort();
  await rejection(waiting, FilestorAbortError, 'ABORTED');
});

test('download: client errors pass through; a retry policy applies before a result only', async () => {
  const { fetch, calls } = fakeFetch(() => json(404, { error: 'Not found' }));
  const error = await rejection(downloadFile(session(fetch), { path: pathSentinel }), FilestorHttpError, 'HTTP', { leaks: [pathSentinel] });
  assert.deepEqual([error.status, error.outcomeUnknown], [404, false]);
  assert.equal(calls.length, 1);
  const { fetch: flaky, calls: flakyCalls } = fakeFetch((url, init, all) => all.length === 1 ? new Response(null, { status: 503 }) : content('ok'));
  const result = await downloadFile(session(flaky), { path: '/a' }, { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } });
  assert.equal((await bytes(result.body)).toString(), 'ok');
  assert.equal(flakyCalls.length, 2);
  for (const [input, options] of [[{ path: '/a', inline: '1' }], [{}, { maxBytes: -1 }], [{ path: '/a' }, { maxPages: 1 }], [null]]) {
    await helperRejection(downloadFile(session(fetch), input, options), 'INVALID_OPTIONS', { operationId: 'files.content' });
  }
  assert.equal(calls.length, 1);
});

// ------------------------------------------------- forged clients and errors

test('a result the operation cannot produce is UNEXPECTED_RESULT, with its body released', async () => {
  const tracker = trackedBody(['x']);
  const forged = (result) => Object.freeze({ call: async () => result });
  const stream = () => ({ kind: 'stream', status: 200, body: trackedBody(['x']).stream, headers: {} });
  await helperRejection(directoryPages(forged({ kind: 'stream', status: 200, body: tracker.stream, headers: {} }), { path: '' }).next(), 'UNEXPECTED_RESULT',
    { operationId: 'files.listPage', outcomeUnknown: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tracker.cancels, 1);
  await helperRejection(directoryPages(forged({ kind: 'data', status: 200, data: { entries: [] } }), { path: '' }).next(), 'UNEXPECTED_RESULT');
  await helperRejection(directoryPages(forged({ kind: 'data', status: 201, data: { entries: [], nextCursor: null } }), { path: '' }).next(), 'UNEXPECTED_RESULT');
  await helperRejection(bulkDelete(forged(stream()), { paths: [] }), 'UNEXPECTED_RESULT', { operationId: 'files.bulkDelete', outcomeUnknown: true });
  await helperRejection(bulkDelete(forged(null), { paths: [] }), 'UNEXPECTED_RESULT', { outcomeUnknown: true });
  await helperRejection(uploadBlob(forged({ kind: 'data', status: 200, data: {} }), { targetDir: '/', filename: 'a', data: new Blob([]) }), 'UNEXPECTED_RESULT',
    { operationId: 'files.upload', outcomeUnknown: true });
  await helperRejection(downloadFile(forged({ kind: 'data', status: 200, data: {} }), { path: '/a' }), 'UNEXPECTED_RESULT', { operationId: 'files.content' });
  await helperRejection(downloadFile(forged({ kind: 'redirect', status: 301, location: locationSentinel }), { path: '/a' }), 'UNEXPECTED_RESULT');
  await helperRejection(downloadFile(forged({ kind: 'stream', status: 200, body: 'not a stream', headers: {} }), { path: '/a' }, { maxBytes: 1 }), 'UNEXPECTED_RESULT');
  // A trusted caller-supplied call is used as is, with the literal operation ID.
  const seen = [];
  const recording = { call: async (id, input, options) => { seen.push([id, input, options]); return { kind: 'data', status: 200, data: { results: [] } }; } };
  await bulkDelete(recording, { paths: [] }, { timeoutMs: 5 });
  assert.deepEqual(seen, [['files.bulkDelete', { body: { paths: [] } }, { timeoutMs: 5 }]]);
});

test('FilestorHelperError: closed codes, fixed messages, own data properties and an allowlisted toJSON', () => {
  assert.equal(client.FilestorHelperError, FilestorHelperError, 'the root and helper entries export one class');
  const error = new FilestorHelperError('PAGE_LIMIT_EXCEEDED', 'files.listPage', false, false);
  assert.equal(error.name, 'FilestorHelperError');
  assert.equal(error.message, 'The directory listing reached its page limit');
  assert.deepEqual(Object.keys(error.toJSON()), ['name', 'code', 'message', 'operationId', 'outcomeUnknown', 'performed', 'localCode', 'temporaryRemains', 'clientCode',
    'reason']);
  assert.deepEqual(JSON.parse(JSON.stringify(new FilestorHelperError('DOWNLOAD_TOO_LARGE', 'files.content', false, true))),
    { name: 'FilestorHelperError', code: 'DOWNLOAD_TOO_LARGE', message: 'The download exceeds the byte limit', operationId: 'files.content', outcomeUnknown: false, performed: true,
      localCode: null, temporaryRemains: false, clientCode: null, reason: null });
  for (const key of ['code', 'operationId', 'outcomeUnknown', 'performed', 'reason']) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    assert(descriptor && Object.hasOwn(descriptor, 'value'), key + ' is an own data property');
  }
  const messages = new Set();
  for (const code of ['INVALID_OPTIONS', 'PAGE_LIMIT_EXCEEDED', 'REPEATED_CURSOR', 'SOURCE_TOO_LARGE', 'DOWNLOAD_TOO_LARGE', 'UNEXPECTED_RESULT']) {
    const each = new FilestorHelperError(code, null, false, false);
    assert.equal(each.code, code);
    messages.add(each.message);
  }
  assert.equal(messages.size, 6);
  // An unknown code or non-boolean flag is never kept.
  const odd = new FilestorHelperError(secret, null, 'yes', 1);
  assert.deepEqual([odd.code, odd.outcomeUnknown, odd.performed], ['UNEXPECTED_RESULT', false, false]);
  assert(!JSON.stringify(odd).includes(secret));
});
