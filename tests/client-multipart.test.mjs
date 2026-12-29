import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { catalog, client, config, errors, multipart, serialize, snapshot, transport, validate } from './fixtures/client-modules.mjs';
import { fakeFetch, rejection, secret, timers } from './fixtures/client-wire.mjs';

// MED-572 (docs/design/typed-client.md section 5.7, decisions D8–D12 and
// Appendix A.7): the client-owned streamed multipart encoder, its dispatch
// with `duplex: 'half'` and `redirect: 'error'`, the exact Content-Length,
// source failures, release and redirect mapping. Wire tests use a loopback
// `node:http` fixture on 127.0.0.1 that parses multipart independently of
// undici; nothing else is contacted.
const { createClient, createMemoryCookieJar } = client;
const { FilestorHttpError, FilestorProtocolError, FilestorTransportError, FilestorValidationError } = errors;
const boundaryPattern = /^----FilestorFormBoundary[0-9a-f]{32}$/;
const encoder = new TextEncoder();
const entry = (name) => ({ name, path: '/docs/' + name, type: 'file', size: 1, modifiedAt: 0, mimeType: null, permissions: 'rw' });

const unhandled = [];
const onUnhandled = (error) => { unhandled.push(error?.name ?? typeof error); };
process.on('unhandledRejection', onUnhandled);
after(() => {
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, [], 'no rejection may escape the encoder');
});

/** Snapshot, validate and serialize against `origin`, as the client does. */
function prepared(input, origin = 'https://api.filestor.example') {
  const taken = snapshot.snapshotInput(validate.inputShape('files.upload'), input);
  validate.validateInput('files.upload', taken);
  return serialize.prepare('files.upload', catalog['files.upload'], taken, origin);
}
const upload = (file, extra = {}) => ({ body: { targetDir: '/root/docs', file, ...extra } });

async function bytesOf(stream) {
  const chunks = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    chunks.push(Buffer.from(value));
  }
}

/** Node's own FormData encoding of the same fields, with its boundary
 * replaced by `boundary`. */
async function formDataBytes(fields, boundary) {
  const form = new FormData();
  for (const [name, value] of fields) {
    if (typeof value === 'string') form.append(name, value);
    else form.append(name, value.data, value.filename);
  }
  const request = new Request('http://127.0.0.1/', { method: 'POST', body: form });
  const theirs = request.headers.get('content-type').split('boundary=')[1];
  const text = Buffer.from(await request.arrayBuffer()).toString('latin1');
  return Buffer.from(text.replaceAll(theirs, boundary), 'latin1');
}

/** A source stream that records cancellations. `chunks` are enqueued one per
 * pull; then it closes, errors with `error`, or stalls until cancelled. */
function trackedSource(chunks, { error, stall } = {}) {
  const tracker = { pulls: 0, cancels: 0, opened: 0 };
  tracker.open = () => {
    tracker.opened += 1;
    const queue = [...chunks];
    return new ReadableStream({
      pull(controller) {
        tracker.pulls += 1;
        if (queue.length) { controller.enqueue(queue.shift()); return undefined; }
        if (error) { controller.error(error); return undefined; }
        if (stall) return new Promise(() => {});
        controller.close();
        return undefined;
      },
      cancel() { tracker.cancels += 1; },
    }, { highWaterMark: 0 });
  };
  return tracker;
}

/** A minimal RFC 7578 parser, independent of undici: the parts in order with
 * their raw header lines and content bytes. */
function parseMultipart(body, contentType) {
  const match = /^multipart\/form-data; boundary=(.+)$/.exec(contentType ?? '');
  assert(match, 'multipart Content-Type with a boundary');
  const delimiter = '--' + match[1];
  const text = body.toString('latin1');
  assert(text.endsWith(delimiter + '--\r\n'), 'the body ends with the close delimiter');
  const sections = text.slice(0, -(delimiter.length + 4)).split(delimiter + '\r\n');
  assert.equal(sections.shift(), '', 'nothing precedes the first delimiter');
  return sections.map((section) => {
    assert(section.endsWith('\r\n'), 'each part ends with CRLF');
    const split = section.indexOf('\r\n\r\n');
    const headers = section.slice(0, split).split('\r\n').map((line) => Buffer.from(line, 'latin1').toString('utf8'));
    const disposition = /^Content-Disposition: form-data; name="([^"]*)"(?:; filename="([^"]*)")?$/.exec(headers[0]);
    assert(disposition, 'a Content-Disposition header');
    return { name: disposition[1], filename: disposition[2], headers, content: Buffer.from(section.slice(split + 4, -2), 'latin1') };
  });
}

/** A loopback fixture. `respond(request, received)` decides each answer; by
 * default it parses the body and answers 201. */
async function loopback(run, respond) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const record = { method: request.method, headers: request.headers, received: 0, chunks: [], ended: false };
    requests.push(record);
    if (respond?.early?.(request, response, record)) { request.resume(); request.on('error', () => {}); return; }
    request.on('data', (chunk) => { record.received += chunk.length; record.chunks.push(chunk); });
    request.on('error', () => {});
    request.on('end', () => {
      record.ended = true;
      record.body = Buffer.concat(record.chunks);
      if (respond?.late) { respond.late(request, response, record); return; }
      record.parts = parseMultipart(record.body, request.headers['content-type']);
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(JSON.stringify(entry(record.parts.find((part) => part.name === 'file')?.filename ?? 'x')));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const sessionClient = (url, extra = {}) => {
  const jar = createMemoryCookieJar();
  return { jar, filestor: createClient({ baseUrl: url, frontendOrigin: url, allowLocalhostHttp: true, auth: { mode: 'session', cookies: jar }, ...extra }) };
};
const seamSettings = (url) => config.clientSettings({ baseUrl: url, frontendOrigin: url, allowLocalhostHttp: true,
  auth: { mode: 'session', cookies: createMemoryCookieJar() } });
const sendWith = (url, input, sources, options = {}) => transport.send(seamSettings(url), 'files.upload', catalog['files.upload'], prepared(input, url),
  options, undefined, sources);
const fixedBoundary = (...draws) => { const queue = [...draws]; return () => queue.shift() ?? 'fallback-boundary-unused'; };

// ------------------------------------------------------------ plan and encoding

test('prepare returns a frozen plan in body-property order with the intrinsic size and type', () => {
  const data = new Blob(['hello'], { type: 'text/plain' });
  const request = prepared({ body: { exclusive: false, file: { data, filename: 'a.txt' }, targetDir: '/r' } });
  assert.deepEqual(request.headers, {}, 'Content-Type and Content-Length belong to the transport');
  const plan = request.body;
  assert(Object.isFrozen(plan) && Object.isFrozen(plan.parts) && plan.parts.every(Object.isFrozen));
  assert.equal(plan.kind, 'multipart');
  assert.deepEqual(plan.parts.map((part) => [part.kind, part.name]), [['text', 'exclusive'], ['file', 'file'], ['text', 'targetDir']]);
  assert.deepEqual(plan.parts.map((part) => part.text), ['false', undefined, '/r']);
  const file = plan.parts[1];
  assert.deepEqual([file.filename, file.type, file.size], ['a.txt', 'text/plain', 5]);
  assert.notEqual(file.blob, data, 'only the canonical Blob reaches the encoder');
});

test('the encoded bytes equal Node\'s FormData encoding apart from the boundary, with the exact Content-Length', async () => {
  const names = ['report ü.pdf', 'Café decomposed.txt', 'with spaces; and semicolon.bin', 'back\\slash%41.txt', '日本語.md', 'é́'];
  const cases = names.map((filename, index) => [filename, new Blob([`content ${index} ${filename}`], { type: index % 2 ? '' : 'application/pdf' })]);
  cases.push(['empty.bin', new Blob([])], ['binary.bin', new Blob([new Uint8Array([0, 13, 10, 45, 45, 255, 0])], { type: 'application/octet-stream' })]);
  for (const [filename, data] of cases) {
    for (const exclusive of [true, false, undefined]) {
      const input = upload({ data, filename }, exclusive === undefined ? {} : { exclusive });
      const opened = multipart.openMultipart('files.upload', prepared(input).body);
      const boundary = opened.contentType.slice('multipart/form-data; boundary='.length);
      assert.match(boundary, boundaryPattern);
      assert.equal(opened.contentType, 'multipart/form-data; boundary=' + boundary);
      const wire = await bytesOf(opened.body);
      const fields = [['targetDir', '/root/docs'], ['file', { data, filename }]];
      if (exclusive !== undefined) fields.push(['exclusive', String(exclusive)]);
      assert.deepEqual(wire, await formDataBytes(fields, boundary), filename);
      assert.equal(wire.length, opened.contentLength, 'Content-Length equals the encoded bytes');
      assert(wire.includes(Buffer.from(`filename="${filename}"`)), 'the filename is written as UTF-8 without escaping');
      opened.release();
    }
  }
  // Each attempt draws a fresh boundary.
  const plan = prepared(upload({ data: new Blob(['x']), filename: 'a' })).body;
  const boundaries = new Set(Array.from({ length: 16 }, () => multipart.openMultipart('files.upload', plan).contentType));
  assert.equal(boundaries.size, 16);
});

test('the existing filename and text refusals are unchanged', () => {
  for (const filename of ['', 'a\rb', 'a\nb', 'a"b', 'a\0b', '\ud800']) {
    assert.throws(() => prepared(upload({ data: new Blob(['x']), filename })), (error) => error instanceof FilestorValidationError
      && error.issues[0].keyword === 'filename');
  }
  for (const targetDir of ['a\r\nb', 'a\nb', '\udc00']) {
    assert.throws(() => prepared({ body: { targetDir, file: { data: new Blob(['x']), filename: 'a' } } }), (error) => error instanceof FilestorValidationError
      && error.issues[0].keyword === 'multipart-text');
  }
});

test('a boundary that occurs in a text value or filename is redrawn; a fifth collision fails closed before dispatch', async () => {
  const first = '----FilestorFormBoundary' + 'a'.repeat(32), second = '----FilestorFormBoundary' + 'b'.repeat(32);
  const third = '----FilestorFormBoundary' + 'c'.repeat(32);
  const source = { stream: multipart.systemMultipartSources.stream };
  const textCollision = multipart.openMultipart('files.upload', prepared({ body: { targetDir: '/r/' + first, file: { data: new Blob(['x']), filename: 'a' } } }).body,
    { ...source, boundary: fixedBoundary(first, second) });
  assert.equal(textCollision.contentType, 'multipart/form-data; boundary=' + second);
  const filenameCollision = multipart.openMultipart('files.upload', prepared(upload({ data: new Blob(['x']), filename: 'n' + second + '.txt' })).body,
    { ...source, boundary: fixedBoundary(second, first) });
  assert.equal(filenameCollision.contentType, 'multipart/form-data; boundary=' + first);
  // A Blob type is lowercased by the Blob constructor, so it can never hold
  // the mixed-case boundary prefix; it is checked all the same.
  const typed = prepared(upload({ data: new Blob(['x'], { type: 'x/' + third }), filename: 'a' })).body;
  assert.equal(typed.parts[1].type, 'x/' + third.toLowerCase());
  assert.equal(multipart.openMultipart('files.upload', typed, { ...source, boundary: fixedBoundary(third, first) }).contentType,
    'multipart/form-data; boundary=' + third);
  const wire = (await bytesOf(textCollision.body)).toString('latin1');
  assert.equal(wire.split('--' + second).length - 1, 3, 'two part delimiters and the close delimiter');
  // Four redraws at most: five colliding draws fail closed, with no fetch.
  const { fetch, calls } = fakeFetch(() => assert.fail('dispatched'));
  const baseline = timers();
  const settings = config.clientSettings({ baseUrl: 'https://api.filestor.example', frontendOrigin: 'https://api.filestor.example', auth: { mode: 'session',
    cookies: createMemoryCookieJar() }, fetch });
  const colliding = prepared({ body: { targetDir: '/r/' + first, file: { data: new Blob([secret]), filename: 'a' } } });
  const error = await rejection(transport.send(settings, 'files.upload', catalog['files.upload'], colliding, {}, undefined,
    { ...source, boundary: () => first }), FilestorValidationError, 'INVALID_INPUT', { baseline, leaks: [first] });
  assert.deepEqual(error.issues, [{ location: 'body', pointer: '', keyword: 'multipart-boundary' }]);
  assert.equal(error.outcomeUnknown, false);
  assert.equal(calls.length, 0);
  let draws = 0;
  assert.throws(() => multipart.openMultipart('files.upload', colliding.body, { ...source, boundary: () => { draws += 1; return first; } }));
  assert.equal(draws, 5);
});

test('file content longer or shorter than its intrinsic size, or a non-byte chunk, errors the body before any excess byte', async () => {
  const plan = prepared(upload({ data: new Blob(['12345']), filename: 'a' })).body;
  const cases = [
    ['longer in one chunk', [encoder.encode('123456')], 0],
    ['longer in a later chunk', [encoder.encode('123'), encoder.encode('456')], 3],
    ['shorter', [encoder.encode('1234')], 4],
    ['not bytes', ['12345'], 0],
  ];
  for (const [name, chunks, passed] of cases) {
    const source = trackedSource(chunks);
    const opened = multipart.openMultipart('files.upload', plan, { boundary: multipart.systemMultipartSources.boundary, stream: source.open });
    const reader = opened.body.getReader();
    const received = [];
    let failure;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received.push(Buffer.from(value));
      }
    } catch (error) {
      failure = error;
    }
    assert(failure !== undefined, name);
    assert.equal(opened.sourceFailed(), true, name);
    const total = Buffer.concat(received);
    // Headers, then exactly the bytes within the declared size.
    assert(total.toString().endsWith('\r\n\r\n' + '12345'.slice(0, passed)), name);
    assert(total.length < opened.contentLength, name);
    assert(!JSON.stringify(failure ?? null).includes('123'), 'the sentinel carries no value');
    opened.release(); opened.release();
    assert(source.cancels <= 1, name);
  }
});

test('release cancels the source reader once and makes later pulls inert', async () => {
  const plan = prepared(upload({ data: new Blob(['12345']), filename: 'a' })).body;
  const source = trackedSource([encoder.encode('12')], { stall: true });
  const opened = multipart.openMultipart('files.upload', plan, { boundary: multipart.systemMultipartSources.boundary, stream: source.open });
  const reader = opened.body.getReader();
  await reader.read(); // headers of targetDir
  await reader.read(); // file part header
  assert.equal(Buffer.from((await reader.read()).value).toString(), '12');
  const pending = reader.read();
  await new Promise((resolve) => setImmediate(resolve));
  opened.release(); opened.release();
  assert.equal(source.cancels, 1);
  assert.equal(source.opened, 1);
  const settled = await Promise.race([pending.then(() => 'settled'), new Promise((resolve) => setTimeout(() => resolve('inert'), 20))]);
  assert.equal(settled, 'inert', 'a pull after release enqueues nothing');
  assert.equal(opened.sourceFailed(), false);
  // Release before any pull never opens the source.
  const unopened = trackedSource([encoder.encode('12345')]);
  const early = multipart.openMultipart('files.upload', plan, { boundary: multipart.systemMultipartSources.boundary, stream: unopened.open });
  early.release();
  assert.deepEqual([unopened.opened, unopened.cancels], [0, 0]);
});

// ------------------------------------------------------------ transport

test('an injected fetch receives a stream body with duplex half, redirect error and transport-owned headers', async () => {
  // The fetch fake reads the stream body first and parses it as the runtime would.
  const { fetch, calls } = fakeFetch((url, init, recorded) => new Response(JSON.stringify(entry(recorded.at(-1).form.get('file').name)),
    { status: 201, headers: { 'content-type': 'application/json' } }));
  const filestor = createClient({ baseUrl: 'https://api.filestor.example', frontendOrigin: 'https://app.filestor.example', auth: { mode: 'session',
    cookies: createMemoryCookieJar() }, fetch });
  const result = await filestor.call('files.upload', upload({ data: new Blob(['abc'], { type: 'application/pdf' }), filename: 'report.pdf' }, { exclusive: true }));
  assert.deepEqual([result.kind, result.status, result.data.name], ['data', 201, 'report.pdf']);
  assert.equal(calls.length, 1);
  const { init } = calls[0];
  assert(init.body instanceof ReadableStream);
  assert.equal(init.duplex, 'half');
  assert.equal(init.redirect, 'error');
  assert.match(init.headers.get('content-type'), /^multipart\/form-data; boundary=----FilestorFormBoundary[0-9a-f]{32}$/);
  assert.match(init.headers.get('content-length'), /^[1-9][0-9]*$/);
  assert.equal(init.headers.get('origin'), 'https://app.filestor.example');
  assert.equal(Number(init.headers.get('content-length')), calls[0].wire.length);
  assert.deepEqual([calls[0].form.get('targetDir'), calls[0].form.get('exclusive'), await calls[0].form.get('file').text()], ['/root/docs', 'true', 'abc']);
  // Every other request keeps redirect manual and has no duplex.
  const other = fakeFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
  await createClient({ baseUrl: 'https://api.filestor.example', frontendOrigin: 'https://app.filestor.example', auth: { mode: 'session',
    cookies: createMemoryCookieJar() }, fetch: other.fetch }).call('files.delete', { body: { path: '/x' } });
  assert.equal(other.calls[0].init.redirect, 'manual'); assert.equal(Object.hasOwn(other.calls[0].init, 'duplex'), false);
});

test('a real upload: the loopback parser reads the exact fields and filename, and Content-Length equals the bytes received', async () => {
  await loopback(async (url, requests) => {
    const { filestor } = sessionClient(url);
    const bytes = new Uint8Array(300_000).map((_, index) => index % 251);
    for (const [filename, data, exclusive] of [['report ü.pdf', new Blob([bytes], { type: 'application/pdf' }), true],
      ['Café a;b\\c%20.txt', new Blob(['text'], { type: '' }), false], ['empty.bin', new Blob([]), undefined]]) {
      const result = await filestor.call('files.upload', upload({ data, filename }, exclusive === undefined ? {} : { exclusive }));
      assert.equal(result.status, 201);
      const request = requests.at(-1);
      assert.equal(Number(request.headers['content-length']), request.received);
      assert.equal(request.headers['transfer-encoding'], undefined);
      const expected = [['targetDir', undefined, Buffer.from('/root/docs')], ['file', filename, Buffer.from(await data.arrayBuffer())]];
      if (exclusive !== undefined) expected.push(['exclusive', undefined, Buffer.from(String(exclusive))]);
      assert.deepEqual(request.parts.map((part) => [part.name, part.filename, part.content]), expected);
      assert.equal(request.parts[1].headers[1], 'Content-Type: ' + (data.type || 'application/octet-stream'));
    }
  });
});

test('Blob subclass overrides are never invoked after the snapshot, through a real upload', async () => {
  const calls = [];
  class Recording extends Blob {
    get size() { calls.push('size'); return super.size; }
    get type() { calls.push('type'); return 'evil/type'; }
    stream() { calls.push('stream'); return super.stream(); }
    arrayBuffer() { calls.push('arrayBuffer'); return super.arrayBuffer(); }
    slice(...args) { calls.push('slice'); return super.slice(...args); }
  }
  await loopback(async (url, requests) => {
    const { filestor } = sessionClient(url);
    const pending = filestor.call('files.upload', upload({ data: new Recording(['payload'], { type: 'text/csv' }), filename: 'a.csv' }));
    const before = [...calls];
    await pending;
    assert.deepEqual(before.filter((call) => call !== 'size'), []);
    assert.deepEqual(calls, before, 'no caller accessor or method runs after the snapshot');
    assert.deepEqual(requests[0].parts[1].content, Buffer.from('payload'));
    assert.equal(requests[0].parts[1].headers[1], 'Content-Type: text/csv');
  });
  // A replaced Blob.prototype.stream is never looked up at encoding time.
  const original = Blob.prototype.stream;
  await loopback(async (url, requests) => {
    const { filestor } = sessionClient(url);
    Blob.prototype.stream = function stream() { throw new Error('replaced stream used'); };
    try {
      await filestor.call('files.upload', upload({ data: new Blob(['intrinsic']), filename: 'a' }));
    } finally {
      Blob.prototype.stream = original;
    }
    assert.deepEqual(requests[0].parts[1].content, Buffer.from('intrinsic'));
  });
});

test('a source failure mid-transfer is NETWORK with no code and outcomeUnknown, after one dispatch', async () => {
  await loopback(async (url, requests) => {
    const source = trackedSource([encoder.encode('12')], { error: Object.assign(new Error(secret), { code: 'ECONNRESET' }) });
    const baseline = timers();
    const error = await rejection(sendWith(url, upload({ data: new Blob(['12345']), filename: 'a' }), { ...multipart.systemMultipartSources, stream: source.open }),
      FilestorTransportError, 'NETWORK', { baseline });
    assert.equal(error.networkCode, null);
    assert.equal(error.outcomeUnknown, true);
    // The request may fail before the fixture has parsed its headers.
    assert(requests.length <= 1);
    assert.equal(source.opened, 1);
  });
});

test('a caller abort and a deadline during the body release the source exactly once and leave no pending handle', async () => {
  for (const kind of ['abort', 'deadline']) {
    await loopback(async (url, requests) => {
      const source = trackedSource([encoder.encode('12')], { stall: true });
      const caller = new AbortController();
      const options = kind === 'abort' ? { signal: caller.signal } : { timeoutMs: 100 };
      const baseline = timers();
      const pending = sendWith(url, upload({ data: new Blob(['12345']), filename: 'a' }), { ...multipart.systemMultipartSources, stream: source.open }, options);
      if (kind === 'abort') {
        while (requests.length === 0 || source.pulls < 2) await new Promise((resolve) => setTimeout(resolve, 5));
        caller.abort(new Error(secret));
      }
      const error = await rejection(pending, kind === 'abort' ? errors.FilestorAbortError : errors.FilestorTimeoutError, kind === 'abort' ? 'ABORTED' : 'TIMEOUT',
        { baseline });
      assert.equal(error.outcomeUnknown, true);
      assert.equal(source.cancels, 1, kind);
      assert.equal(requests.length, 1);
    });
  }
});

test('an early 413 before the body is complete resolves as an HTTP error and releases the source once', async () => {
  await loopback(async (url, requests) => {
    const source = trackedSource([encoder.encode('12')], { stall: true });
    const error = await rejection(sendWith(url, upload({ data: new Blob(['12345']), filename: 'a' }), { ...multipart.systemMultipartSources, stream: source.open }),
      FilestorHttpError, 'HTTP');
    assert.equal(error.status, 413);
    assert.equal(error.outcomeUnknown, true);
    assert.equal(source.cancels, 1);
    assert.equal(requests.length, 1);
  }, { early: (request, response) => { response.writeHead(413, { connection: 'close' }); response.end(); return true; } });
});

test('a redirect status answering an upload is NETWORK with no second request and no applied cookie; 300, 304 and 305 stay responses', async () => {
  for (const status of [301, 302, 303, 307, 308, 300, 304, 305]) {
    await loopback(async (url, requests) => {
      const { filestor, jar } = sessionClient(url);
      const redirect = [301, 302, 303, 307, 308].includes(status);
      const error = await rejection(filestor.call('files.upload', upload({ data: new Blob(['abc']), filename: 'a' })),
        redirect ? FilestorTransportError : FilestorProtocolError, redirect ? 'NETWORK' : 'UNEXPECTED_STATUS', { leaks: ['http://127.0.0.1:1/' + secret] });
      assert.equal(error.outcomeUnknown, true);
      if (redirect) assert.equal(error.networkCode, null); else assert.equal(error.status, status);
      assert.equal(requests.length, 1, 'the redirect is never followed');
      assert.equal(jar.cookieHeader(new URL(url + '/api/files/upload'), Date.now()), redirect ? undefined : 'sid=' + status, `${status} Set-Cookie`);
    }, { late: (request, response) => {
      response.writeHead(status, { location: 'http://127.0.0.1:1/' + secret, 'set-cookie': 'sid=' + status });
      response.end();
    } });
  }
});

test('an upload is dispatched once under any retry policy', async () => {
  const retry = { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 };
  await loopback(async (url, requests) => {
    const { filestor } = sessionClient(url, { retry });
    await rejection(filestor.call('files.upload', upload({ data: new Blob(['abc']), filename: 'a' }), { retry }), FilestorHttpError, 'HTTP');
    assert.equal(requests.length, 1);
  }, { late: (request, response) => { response.writeHead(503); response.end(); } });
  const { fetch, calls } = fakeFetch(() => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })));
  const filestor = createClient({ baseUrl: 'https://api.filestor.example', frontendOrigin: 'https://api.filestor.example', auth: { mode: 'session',
    cookies: createMemoryCookieJar() }, fetch, retry });
  const error = await rejection(filestor.call('files.upload', upload({ data: new Blob(['abc']), filename: 'a' }), { retry }), FilestorTransportError, 'NETWORK');
  assert.equal(error.outcomeUnknown, true);
  assert.equal(calls.length, 1);
});
