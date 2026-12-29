import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { client, compiledDirectory, errors, nodeDestination, nodeHelpers, nodePaths, nodeUpload } from './fixtures/client-modules.mjs';
import { fakeFetch, json, rejection, secret, trackedBody } from './fixtures/client-wire.mjs';

// Transfer helpers PR 2 (docs/design/transfer-helpers.md sections 7.2, 8.2,
// 8.3 and 12): the Node file helpers driven through real `session` clients
// with injected fetch fakes, in real temporary directories whose paths
// contain spaces, non-ASCII characters and a sentinel. Primitive results that
// a test cannot produce on this host (a file system without hard links, a
// failing write or sync, Windows directory-sync and rename behavior) are
// injected through the internal file-system seams. Everything is offline.
const { createClient, createMemoryCookieJar, FilestorAbortError, FilestorHttpError, FilestorTimeoutError, FilestorTransportError } = client;
const { FilestorHelperError, downloadToFile, reserveDestination, uploadFile } = nodeHelpers;
const posix = process.platform !== 'win32';
const origin = 'https://app.filestor.example';
const session = (fetch, extra = {}) => createClient({ baseUrl: origin, frontendOrigin: origin, auth: { mode: 'session', cookies: createMemoryCookieJar() }, fetch, ...extra });
const entry = (name) => ({ name, path: '/docs/' + name, type: 'file', size: 1, modifiedAt: 0, mimeType: null, permissions: 'rw' });
const created = (name = 'a.txt') => json(201, entry(name));
const content = (body, headers = {}) => new Response(body, { status: 200, headers });

const workspace = await mkdtemp(path.join(os.tmpdir(), `filestor node helpers ${secret} `));
after(() => rm(workspace, { recursive: true, force: true }));
let cases = 0;
/** A fresh directory for one case, with a space, non-ASCII and the sentinel in its path. */
async function caseDirectory() {
  cases += 1;
  const directory = path.join(workspace, `case ${cases} é ${secret}`);
  await mkdir(directory);
  return directory;
}
/** Temporary files left in a directory. */
const leftovers = async (directory) => (await readdir(directory)).filter((name) => name.startsWith('.filestor-'));
const exists = (file) => lstat(file).then(() => true, () => false);
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Asserts a helper error: class, code, flags and value-free JSON. */
function helperError(error, code, { operationId, outcomeUnknown = false, performed = false, localCode = null, temporaryRemains = false, clientCode = null,
  reason = null } = {}) {
  assert(error instanceof FilestorHelperError, `expected FilestorHelperError, got ${error?.constructor?.name}: ${error?.message}`);
  assert(error instanceof errors.FilestorError);
  assert.equal(error.code, code);
  if (operationId !== undefined) assert.equal(error.operationId, operationId);
  assert.equal(error.outcomeUnknown, outcomeUnknown);
  assert.equal(error.performed, performed);
  assert.equal(error.localCode, localCode);
  assert.equal(error.temporaryRemains, temporaryRemains);
  assert.equal(error.clientCode, clientCode);
  assert.equal(error.reason, reason);
  assert(!Object.hasOwn(error, 'cause'));
  const text = JSON.stringify(error) + error.message + String(error.stack);
  for (const leak of [secret, workspace, 'é']) assert(!text.includes(leak), `helper error must not contain ${leak}`);
  return error;
}
async function helperRejection(promise, code, options) {
  let caught;
  try { await promise; } catch (error) { caught = error; }
  return helperError(caught, code, options);
}
const fsError = (code) => Object.assign(new Error(`${code}: failed at ${workspace}`), { code, path: workspace });

/** The real destination primitives with some replaced. `handle` overrides
 * methods of the temporary file's handle, `directoryHandle` of the handle
 * opened on the directory for the post-commit sync. */
function destinationFs({ handle = {}, directoryHandle, ...overrides } = {}) {
  const real = nodeDestination.nodeFileSystem;
  return {
    ...real,
    async open(file, flags, mode) {
      if (flags === 'r' && directoryHandle?.open) return directoryHandle.open();
      const opened = await real.open(file, flags, mode);
      const replace = flags === 'r' ? directoryHandle ?? {} : handle;
      return {
        write: replace.write ?? ((...args) => opened.write(...args)),
        datasync: replace.datasync ?? (() => opened.datasync()),
        sync: replace.sync ?? (() => opened.sync()),
        close: replace.close ? () => replace.close(opened) : () => opened.close(),
      };
    },
    ...overrides,
  };
}

// ------------------------------------------------------------ upload from a path

// The fetch fake reads a streamed multipart body before it answers.
const multipart = (call) => call.wire;

test('uploadFile: a regular file is sent through a file-backed Blob with its basename and an explicit exclusive', async () => {
  const directory = await caseDirectory();
  const source = path.join(directory, 'notes draft é.txt');
  const bytes = Buffer.from([0, 1, 2, 255, 0x7b, 0x7d]);
  await writeFile(source, bytes);
  for (const [extra, exclusive, filename] of [[{}, 'true', 'notes draft é.txt'], [{ overwrite: false }, 'true', 'notes draft é.txt'],
    [{ overwrite: true, filename: 'renamed.bin' }, 'false', 'renamed.bin'], [{ maxBytes: bytes.length }, 'true', 'notes draft é.txt']]) {
    const { fetch, calls } = fakeFetch(() => created());
    const result = await uploadFile(session(fetch), { sourcePath: source, targetDir: '/docs', ...extra });
    assert.deepEqual([result.kind, result.status], ['data', 201]);
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).pathname, '/api/files/upload');
    const form = calls[0].form;
    assert.deepEqual([form.get('targetDir'), form.get('exclusive'), form.get('file').name], ['/docs', exclusive, filename]);
    const body = multipart(calls[0]);
    assert(body.includes(bytes), 'the multipart body carries the exact file bytes');
  }
  // The source is never written.
  assert.deepEqual(await readFile(source), bytes);
});

test('uploadFile: a symlink to a regular file is followed; the default name is the path given', { skip: !posix }, async () => {
  const directory = await caseDirectory();
  const real = path.join(directory, 'real.txt');
  await writeFile(real, 'linked');
  const alias = path.join(directory, 'alias.txt');
  await symlink(real, alias);
  const { fetch, calls } = fakeFetch(() => created());
  await uploadFile(session(fetch), { sourcePath: alias, targetDir: '/docs' });
  assert.equal(calls[0].form.get('file').name, 'alias.txt');
  assert.equal(await calls[0].form.get('file').text(), 'linked');
});

test('uploadFile: a directory, FIFO, symlink to a directory, missing or dangling source is SOURCE_NOT_FILE before dispatch', async () => {
  const directory = await caseDirectory();
  // FIX-64: `reason` tells a missing source from one that is not a regular file.
  const sources = [[directory, 'not-regular-file'], [path.join(directory, 'missing.txt'), 'missing'],
    [path.join(directory, 'missing', 'below.txt'), 'missing']];
  if (posix) {
    const fifo = path.join(directory, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const toDirectory = path.join(directory, 'to-directory');
    await symlink(directory, toDirectory);
    const dangling = path.join(directory, 'dangling');
    await symlink(path.join(directory, 'nowhere'), dangling);
    const file = path.join(directory, 'file.txt');
    await writeFile(file, 'x');
    sources.push([fifo, 'not-regular-file'], [toDirectory, 'not-regular-file'], [dangling, 'missing'], [path.join(file, 'below'), 'missing']);
  }
  const { fetch, calls } = fakeFetch(() => created());
  for (const [sourcePath, reason] of sources) {
    await helperRejection(uploadFile(session(fetch), { sourcePath, targetDir: '/docs' }), 'SOURCE_NOT_FILE', { operationId: 'files.upload', reason });
  }
  assert.equal(calls.length, 0);
});

test('uploadFile: relative paths and malformed input are INVALID_OPTIONS; maxBytes is SOURCE_TOO_LARGE, both before any read', async () => {
  const directory = await caseDirectory();
  const source = path.join(directory, 'five.txt');
  await writeFile(source, 'hello');
  const { fetch, calls } = fakeFetch(() => created());
  const opened = [];
  const fs = { ...nodeUpload.nodeSourceFileSystem, openAsBlob: (file) => { opened.push(file); return openAsBlob(file); } };
  const upload = (input, options) => nodeUpload.uploadFileWith(fs, session(fetch), input, options);
  for (const [input, options] of [[{ sourcePath: 'five.txt', targetDir: '/docs' }], [{ sourcePath: './five.txt', targetDir: '/docs' }],
    [{ sourcePath: '', targetDir: '/docs' }], [{ sourcePath: source + '\0', targetDir: '/docs' }], [{ sourcePath: 1, targetDir: '/docs' }],
    [{ targetDir: '/docs' }], [{ sourcePath: source, targetDir: '/docs', extra: 1 }], [{ sourcePath: source, targetDir: '/docs', overwrite: 'yes' }],
    [{ sourcePath: source, targetDir: '/docs', maxBytes: -1 }], [{ sourcePath: source, targetDir: '/docs', filename: undefined }],
    [{ sourcePath: source, targetDir: '/docs' }, { maxBytes: 1 }], [null]]) {
    await helperRejection(upload(input, options), 'INVALID_OPTIONS', { operationId: 'files.upload' });
  }
  await helperRejection(upload({ sourcePath: source, targetDir: '/docs', maxBytes: 4 }), 'SOURCE_TOO_LARGE', { operationId: 'files.upload' });
  assert.deepEqual([calls.length, opened.length], [0, 0]);
  await upload({ sourcePath: source, targetDir: '/docs', maxBytes: 5 });
  assert.deepEqual([calls.length, opened.length], [1, 1]);
});

test('uploadFile: value rules on targetDir and filename stay the client\'s validation, before dispatch', async () => {
  const directory = await caseDirectory();
  const source = path.join(directory, 'a.txt');
  await writeFile(source, 'a');
  const { fetch, calls } = fakeFetch(() => created());
  for (const input of [{ sourcePath: source }, { sourcePath: source, targetDir: '/docs', filename: '' }, { sourcePath: source, targetDir: '/docs', filename: 'a\r\nb' }]) {
    await rejection(uploadFile(session(fetch), input), client.FilestorValidationError, 'INVALID_INPUT');
  }
  assert.equal(calls.length, 0);
});

test('local paths: POSIX absolute paths; on Windows only drive-qualified or UNC paths (path.win32 rules)', async () => {
  const { absoluteLocalPath, windowsPaths } = nodePaths;
  assert.equal(windowsPaths, path.sep === '\\');
  for (const value of ['/a', '/a b/é.txt', '//a']) assert.equal(absoluteLocalPath(value, false), true, value);
  for (const value of ['a', './a', '', 'C:\\a', '/a\0b', 7, null]) assert.equal(absoluteLocalPath(value, false), false, String(value));
  for (const value of ['C:\\a.txt', 'c:/a.txt', 'C:\\', 'Z:\\dir with space\\é.txt', '\\\\server\\share\\a.txt', '//server/share/a.txt',
    '\\\\server\\share', '\\\\?\\C:\\a.txt']) {
    assert.equal(absoluteLocalPath(value, true), true, value);
  }
  for (const value of ['\\a.txt', '/a.txt', 'C:a.txt', 'C:', 'a.txt', '.\\a.txt', '\\\\server', '\\\\server\\', '', 'C:\\a\0b']) {
    assert.equal(absoluteLocalPath(value, true), false, value);
  }
  // Both helpers refuse a root- or drive-relative Windows path before any file-system call.
  const touched = [];
  const record = (name) => async () => { touched.push(name); throw fsError('EACCES'); };
  const sourceFs = { open: record('open'), openAsBlob: record('openAsBlob'), stat: record('stat') };
  const destinationPrimitives = { ...nodeDestination.nodeFileSystem, realpath: record('realpath'), stat: record('stat'), lstat: record('lstat'), open: record('open') };
  const { fetch, calls } = fakeFetch(() => created());
  for (const value of ['\\file.txt', '/file.txt', 'C:file.txt']) {
    await helperRejection(nodeUpload.uploadFileWith(sourceFs, session(fetch), { sourcePath: value, targetDir: '/docs' }, undefined, true), 'INVALID_OPTIONS',
      { operationId: 'files.upload' });
    await helperRejection(nodeDestination.reserveWith(destinationPrimitives, value, undefined, true), 'INVALID_OPTIONS', { operationId: null });
    await helperRejection(nodeDestination.downloadToFileWith(destinationPrimitives, session(fetch), { path: '/a' }, value, undefined, true), 'INVALID_OPTIONS',
      { operationId: 'files.content' });
  }
  // A drive-qualified path passes the policy and reaches the file system.
  await helperRejection(nodeUpload.uploadFileWith(sourceFs, session(fetch), { sourcePath: 'C:\\file.txt', targetDir: '/docs' }, undefined, true), 'LOCAL_IO',
    { localCode: 'EACCES' });
  assert.deepEqual(touched, ['stat']);
  assert.equal(calls.length, 0);
});

test('uploadFile: a source changed between the metadata checks is SOURCE_CHANGED before dispatch', async () => {
  const directory = await caseDirectory();
  const source = path.join(directory, 'changing.txt');
  const realStat = nodeUpload.nodeSourceFileSystem.stat;
  const { fetch, calls } = fakeFetch(() => created());
  const cases = [
    // Appended to (size and modification time change).
    async (file) => { await appendFile(file, 'more'); return openAsBlob(file); },
    // Replaced by another file (a new inode).
    async (file) => { const blob = await openAsBlob(file); const other = file + '.new'; await writeFile(other, 'other'); await rename(other, file); return blob; },
    // Removed after the Blob was opened.
    async (file) => { const blob = await openAsBlob(file); await unlink(file); return blob; },
    // Removed before the Blob was opened.
    async (file) => { await unlink(file); return openAsBlob(file); },
    // A Blob whose size differs from the checked file.
    async () => new Blob(['different length']),
  ];
  for (const openWith of cases) {
    await writeFile(source, 'original');
    await helperRejection(nodeUpload.uploadFileWith({ ...nodeUpload.nodeSourceFileSystem, openAsBlob: openWith }, session(fetch), { sourcePath: source, targetDir: '/docs' }),
      'SOURCE_CHANGED', { operationId: 'files.upload' });
  }
  // A file swapped for a directory between the checks.
  await writeFile(source, 'original');
  let first = true;
  const swapping = { ...nodeUpload.nodeSourceFileSystem, stat: async (file, options) => { const info = await realStat(first ? file : directory, options); first = false; return info; } };
  await helperRejection(nodeUpload.uploadFileWith(swapping, session(fetch), { sourcePath: source, targetDir: '/docs' }), 'SOURCE_CHANGED');
  assert.equal(calls.length, 0);
});

test('uploadFile: other local failures are LOCAL_IO with an allowlisted code only', async () => {
  const { fetch, calls } = fakeFetch(() => created());
  const sourcePath = path.join(workspace, 'any.txt');
  for (const [code, localCode] of [['EACCES', 'EACCES'], ['EIO', 'EIO'], ['ESOMETHING', null]]) {
    const fs = { ...nodeUpload.nodeSourceFileSystem, stat: async () => { throw fsError(code); } };
    await helperRejection(nodeUpload.uploadFileWith(fs, session(fetch), { sourcePath, targetDir: '/docs' }), 'LOCAL_IO',
      { operationId: 'files.upload', localCode });
  }
  // A path that does not resolve is SOURCE_NOT_FILE `missing` (FIX-64).
  for (const code of ['ENOENT', 'ENOTDIR', 'ELOOP']) {
    const fs = { ...nodeUpload.nodeSourceFileSystem, stat: async () => { throw fsError(code); } };
    await helperRejection(nodeUpload.uploadFileWith(fs, session(fetch), { sourcePath, targetDir: '/docs' }), 'SOURCE_NOT_FILE',
      { operationId: 'files.upload', reason: 'missing' });
  }
  const directory = await caseDirectory();
  const source = path.join(directory, 'a.txt');
  await writeFile(source, 'a');
  const failingOpen = { ...nodeUpload.nodeSourceFileSystem, openAsBlob: async () => { throw fsError('EMFILE'); } };
  await helperRejection(nodeUpload.uploadFileWith(failingOpen, session(fetch), { sourcePath: source, targetDir: '/docs' }), 'LOCAL_IO', { localCode: 'EMFILE' });
  // The readability probe's open and close failures are LOCAL_IO too.
  for (const [probe, localCode] of [[async () => { throw fsError('EACCES'); }, 'EACCES'], [async () => ({ close: async () => { throw fsError('EIO'); } }), 'EIO']]) {
    await helperRejection(nodeUpload.uploadFileWith({ ...nodeUpload.nodeSourceFileSystem, open: probe }, session(fetch), { sourcePath: source, targetDir: '/docs' }),
      'LOCAL_IO', { operationId: 'files.upload', localCode });
  }
  // A failed probe close is retried once, so the real descriptor is closed;
  // the probe still reports the first failure.
  for (const failures of [1, 2]) {
    let closes = 0;
    let real;
    const probe = async (file, flags) => {
      real = await nodeUpload.nodeSourceFileSystem.open(file, flags);
      return { close: async () => { closes += 1; if (closes <= failures) throw fsError('EIO'); return real.close(); } };
    };
    await helperRejection(nodeUpload.uploadFileWith({ ...nodeUpload.nodeSourceFileSystem, open: probe }, session(fetch), { sourcePath: source, targetDir: '/docs' }),
      'LOCAL_IO', { operationId: 'files.upload', localCode: 'EIO' });
    assert.equal(closes, 2, 'the second close is called');
    if (failures === 1) assert.equal(real.fd, -1);
    else await real.close();
  }
  assert.equal(calls.length, 0);
});

test('uploadFile: dispatched once under any retry policy; client errors pass through with outcomeUnknown', async () => {
  const directory = await caseDirectory();
  const source = path.join(directory, 'a.txt');
  await writeFile(source, 'a');
  const retry = { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 };
  for (const respond of [() => new Response(null, { status: 503 }), () => json(409, { error: 'File already exists' }),
    () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))]) {
    const { fetch, calls } = fakeFetch(respond);
    const caught = await uploadFile(session(fetch, { retry }), { sourcePath: source, targetDir: '/docs' }, { retry }).then(() => assert.fail('resolved'), (error) => error);
    assert(caught instanceof FilestorHttpError || caught instanceof FilestorTransportError);
    assert.equal(caught.outcomeUnknown, true);
    assert.equal(calls.length, 1);
  }
});

// A body-discarding loopback fixture in a child process, so a resident-set
// measurement covers the client alone (typed-client.md Appendix A.7). It
// answers 201 with the number of bytes received as the entry size.
const discardingFixture = `
  import http from 'node:http';
  const server = http.createServer((request, response) => {
    let received = 0;
    request.on('data', (chunk) => { received += chunk.length; });
    request.on('error', () => {});
    request.on('end', () => {
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ name: 'big.bin', path: '/docs/big.bin', type: 'file', size: received, modifiedAt: 0, mimeType: null, permissions: 'rw' }));
    });
  });
  server.listen(0, '127.0.0.1', () => process.send(server.address().port));
  process.on('disconnect', () => { server.closeAllConnections(); server.close(); });
`;

async function childFixture(run) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', discardingFixture], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    const port = await new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); child.once('exit', reject); });
    await run(`http://127.0.0.1:${port}`);
  } finally {
    child.kill();
  }
}

// Appendix A.3 as revised by typed-client.md Appendix A.7: a 512 MiB sparse
// file goes through uploadFile, client.call and the real fetch to a fixture
// in a child process, and the client's peak resident-set growth must stay
// below 64 MiB. The client's streamed multipart body, sent with
// `redirect: 'error'`, keeps it bounded on Node 22 and 24 (MED-572).
test('uploadFile: a 512 MiB file-backed upload through the real fetch stays within 64 MiB of resident growth (Appendix A.3)', { timeout: 120_000 }, async () => {
  const directory = await caseDirectory();
  const source = path.join(directory, 'sparse.bin');
  const size = 512 * 1024 * 1024;
  await writeFile(source, '');
  await truncate(source, size);
  try {
    await childFixture(async (url) => {
      const filestor = createClient({ baseUrl: url, frontendOrigin: url, allowLocalhostHttp: true, auth: { mode: 'session', cookies: createMemoryCookieJar() } });
      globalThis.gc?.();
      const baseline = process.memoryUsage.rss();
      let peak = baseline;
      const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5);
      let result;
      try {
        result = await uploadFile(filestor, { sourcePath: source, targetDir: '/docs' }, { timeoutMs: 600_000 });
      } finally {
        clearInterval(sampler);
      }
      peak = Math.max(peak, process.memoryUsage.rss());
      assert.equal(result.status, 201);
      assert(result.data.size > size, 'the fixture received the whole multipart body');
      const growth = peak - baseline;
      process.stdout.write(`# uploadFile 512 MiB peak RSS growth on Node ${process.version}: ${(growth / 1024 / 1024).toFixed(1)} MiB\n`);
      assert(growth < 64 * 1024 * 1024, `peak resident-set growth ${growth} must stay below 64 MiB`);
    });
  } finally {
    await rm(source);
  }
});

test('uploadFile: a source modified during the transfer is NETWORK with outcomeUnknown, no unhandled rejection and the source released (subprocess, real fetch)', { timeout: 60_000 }, async () => {
  // Node's file-backed Blob fails its read once the file changes. The client's
  // encoder catches that failure, so fetch rejects and the client reports
  // NETWORK on Node 22 and 24 (typed-client.md section 5.7). It runs in a
  // subprocess so an escaped rejection could not affect this test process.
  const directory = await caseDirectory();
  const source = path.join(directory, 'growing.bin');
  await writeFile(source, Buffer.alloc(4 * 1024 * 1024, 1));
  const script = `
    import http from 'node:http';
    import { appendFileSync, readdirSync, readlinkSync } from 'node:fs';
    const unhandled = [];
    process.on('unhandledRejection', (error) => unhandled.push(error?.name ?? typeof error));
    const { createClient, createMemoryCookieJar } = await import(${JSON.stringify(pathToFileURL(path.join(compiledDirectory, 'client/index.js')).href)});
    const { uploadFile } = await import(${JSON.stringify(pathToFileURL(path.join(compiledDirectory, 'node/index.js')).href)});
    const source = process.argv[1];
    let changed = false;
    let requests = 0;
    const server = http.createServer((request, response) => {
      requests += 1;
      request.resume();
      request.on('end', () => { response.writeHead(201, { 'content-type': 'application/json' }); response.end('{}'); });
      request.on('error', () => {});
    });
    // The source changes after the checks, as the request is dispatched.
    const fetch = (url, init) => { changed = true; appendFileSync(source, 'x'); return globalThis.fetch(url, init); };
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    const client = createClient({ baseUrl: url, frontendOrigin: url, allowLocalhostHttp: true, auth: { mode: 'session', cookies: createMemoryCookieJar() }, fetch });
    let outcome;
    try { await uploadFile(client, { sourcePath: source, targetDir: '/docs' }, { timeoutMs: 20000 }); outcome = { resolved: true }; }
    catch (error) { outcome = { ...error.toJSON() }; }
    // Let any escaped rejection surface before reporting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    // On Linux, no file descriptor still refers to the source once the call has settled.
    let open = null;
    if (process.platform === 'linux') {
      open = readdirSync('/proc/self/fd').filter((fd) => { try { return readlinkSync('/proc/self/fd/' + fd) === source; } catch { return false; } }).length;
    }
    server.closeAllConnections(); server.close();
    process.stdout.write(JSON.stringify({ ...outcome, changed, unhandled, open, requests }));
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, source], { encoding: 'utf8', timeout: 50_000 });
  const outcome = JSON.parse(output);
  assert.equal(outcome.changed, true, 'the fixture modified the source during the transfer');
  assert.equal(outcome.code, 'NETWORK');
  assert.equal(outcome.networkCode, null);
  assert.equal(outcome.outcomeUnknown, true);
  assert.equal(outcome.operationId, 'files.upload');
  assert.deepEqual(outcome.unhandled, [], 'no rejection escapes the encoder');
  if (process.platform === 'linux') assert.equal(outcome.open, 0, 'the source reader was released');
  assert(outcome.requests <= 1);
  assert(!output.includes(secret) && !output.includes(directory));
  process.stdout.write(`# modified during transfer on Node ${process.version}: ${outcome.code}, unhandled ${JSON.stringify(outcome.unhandled)}\n`);
});

test('uploadFile: an unreadable regular file, empty or not, is LOCAL_IO before dispatch', { skip: !posix || process.getuid?.() === 0 }, async () => {
  const directory = await caseDirectory();
  const { fetch, calls } = fakeFetch(() => created());
  // An empty Blob is never read, so only an open of the source finds this.
  for (const [name, contents] of [['locked.txt', 'secret contents'], ['locked-empty.txt', '']]) {
    const source = path.join(directory, name);
    await writeFile(source, contents, { mode: 0o000 });
    try {
      await helperRejection(uploadFile(session(fetch), { sourcePath: source, targetDir: '/docs' }), 'LOCAL_IO', { operationId: 'files.upload', localCode: 'EACCES' });
    } finally {
      await chmod(source, 0o600);
    }
  }
  assert.equal(calls.length, 0);
  // A readable empty file uploads.
  const empty = path.join(directory, 'empty.txt');
  await writeFile(empty, '');
  await uploadFile(session(fetch), { sourcePath: empty, targetDir: '/docs' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].form.get('file').size, 0);
});

// ---------------------------------------------------------- download to a path

test('downloadToFile: a new file is committed with a hard link, owner-only, with no temporary file left', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'report é.json');
  const text = '{"looks":"like json"}';
  const { fetch, calls } = fakeFetch(() => content(trackedBody(['{"looks":', '"like json"}']).stream,
    { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="../../evil.sh"' }));
  const result = await downloadToFile(session(fetch), { path: '/docs/report.json' }, destination);
  assert(Object.isFrozen(result));
  assert.deepEqual({ ...result, headers: undefined }, { kind: 'file', status: 200, bytes: text.length, synced: posix ? true : null,
    contentType: 'application/json', headers: undefined });
  assert.equal(result.headers['Content-Disposition'], 'attachment; filename="../../evil.sh"');
  assert.equal(await readFile(destination, 'utf8'), text);
  assert.deepEqual(await readdir(directory), ['report é.json'], 'the server never chooses the local name');
  assert.equal(calls.length, 1);
  assert.deepEqual([...new URL(calls[0].url).searchParams], [['path', '/docs/report.json'], ['inline', '1']]);
  if (posix) assert.equal((await stat(destination)).mode & 0o777, 0o600);
  // An empty body commits an empty file.
  const { fetch: emptyFetch } = fakeFetch(() => content(null));
  const empty = await downloadToFile(session(emptyFetch), { path: '/a' }, path.join(directory, 'empty'));
  assert.equal(empty.bytes, 0);
  assert.equal(empty.contentType, undefined);
  assert.equal((await readFile(path.join(directory, 'empty'))).length, 0);
  assert.deepEqual(await leftovers(directory), []);
});

test('downloadToFile: an existing destination is refused before dispatch; one created after the reservation is never replaced', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'taken.txt');
  await writeFile(destination, 'theirs');
  const { fetch, calls } = fakeFetch(() => content('ours'));
  await helperRejection(downloadToFile(session(fetch), { path: '/a' }, destination), 'DESTINATION_EXISTS',
    { operationId: 'files.content', performed: false });
  assert.equal(calls.length, 0);
  // The race: the destination appears between the reservation and the commit.
  const raced = path.join(directory, 'raced.txt');
  const { fetch: racing } = fakeFetch(async () => { await writeFile(raced, 'theirs'); return content('ours'); });
  await helperRejection(downloadToFile(session(racing), { path: '/a' }, raced), 'DESTINATION_EXISTS',
    { operationId: 'files.content', outcomeUnknown: false, performed: true });
  assert.equal(await readFile(raced, 'utf8'), 'theirs');
  assert.equal(await readFile(destination, 'utf8'), 'theirs');
  assert.deepEqual(await leftovers(directory), []);
});

test('downloadToFile: overwrite replaces an existing regular file with rename', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'replace.txt');
  await writeFile(destination, 'old contents', { mode: 0o644 });
  const { fetch } = fakeFetch(() => content('new'));
  const result = await downloadToFile(session(fetch), { path: '/a' }, destination, { overwrite: true });
  assert.equal(result.bytes, 3);
  assert.equal(await readFile(destination, 'utf8'), 'new');
  if (posix) assert.equal((await stat(destination)).mode & 0o777, 0o600);
  // overwrite also creates a missing destination.
  const fresh = path.join(directory, 'fresh.txt');
  await downloadToFile(session(fakeFetch(() => content('fresh')).fetch), { path: '/a' }, fresh, { overwrite: true });
  assert.equal(await readFile(fresh, 'utf8'), 'fresh');
  assert.deepEqual(await leftovers(directory), []);
});

test('downloadToFile: symlink, directory and special destinations, a missing or non-directory parent and relative paths are refused before dispatch', async () => {
  const directory = await caseDirectory();
  const target = path.join(directory, 'target.txt');
  await writeFile(target, 'keep');
  const file = path.join(directory, 'plain.txt');
  await writeFile(file, 'x');
  // FIX-64: each refusal says why with `reason`.
  const invalid = [[path.join(directory, 'sub'), 'not-regular-file'], [path.join(directory, 'missing', 'a.txt'), 'parent-missing'],
    [path.join(file, 'a.txt'), 'parent-not-directory'], [directory + path.sep, 'not-a-file-name'], [path.join(directory, '..'), 'not-regular-file'],
    [path.parse(directory).root, 'not-a-file-name']];
  await mkdir(path.join(directory, 'sub'));
  if (posix) {
    await symlink(target, path.join(directory, 'link-to-file'));
    await symlink(path.join(directory, 'nowhere'), path.join(directory, 'dangling'));
    execFileSync('mkfifo', [path.join(directory, 'pipe')]);
    invalid.push([path.join(directory, 'link-to-file'), 'not-regular-file'], [path.join(directory, 'dangling'), 'not-regular-file'],
      [path.join(directory, 'pipe'), 'not-regular-file']);
  }
  const { fetch, calls } = fakeFetch(() => content('x'));
  for (const [destination, reason] of invalid) {
    for (const overwrite of [false, true]) {
      await helperRejection(downloadToFile(session(fetch), { path: '/a' }, destination, { overwrite }), 'DESTINATION_INVALID',
        { operationId: 'files.content', performed: false, reason });
    }
  }
  for (const destination of ['relative.txt', './relative.txt', '', 'nul\0.txt', path.join(directory, 'a\0b'), 7]) {
    await helperRejection(downloadToFile(session(fetch), { path: '/a' }, destination), 'INVALID_OPTIONS', { operationId: 'files.content' });
  }
  for (const [input, options] of [[{ path: '/a', inline: '1' }], [{ path: '/a' }, { overwrite: 'yes' }], [{ path: '/a' }, { maxBytes: -1 }],
    [{ path: '/a' }, { extra: 1 }], [null]]) {
    await helperRejection(downloadToFile(session(fetch), input, path.join(directory, 'ok.txt'), options), 'INVALID_OPTIONS', { operationId: 'files.content' });
  }
  assert.equal(calls.length, 0);
  assert.equal(await readFile(target, 'utf8'), 'keep');
  assert.deepEqual(await leftovers(directory), []);
});

test('downloadToFile: a symlinked parent directory is resolved once with realpath', { skip: !posix }, async () => {
  const directory = await caseDirectory();
  const real = path.join(directory, 'real dir');
  await mkdir(real);
  await symlink(real, path.join(directory, 'alias dir'));
  await downloadToFile(session(fakeFetch(() => content('via alias')).fetch), { path: '/a' }, path.join(directory, 'alias dir', 'a.txt'));
  assert.equal(await readFile(path.join(real, 'a.txt'), 'utf8'), 'via alias');
  assert.deepEqual(await leftovers(real), []);
});

test('downloadToFile: a 302 writes nothing, removes the temporary file and is never fetched', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'never.txt');
  const location = `https://signed.example/object?sig=${secret}`;
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } }));
  const result = await downloadToFile(session(fetch), { path: '/a' }, destination, { maxBytes: 1 });
  assert.deepEqual([result.kind, result.status, result.location], ['redirect', 302, location]);
  assert.equal(calls.length, 1);
  assert.equal(await exists(destination), false);
  assert.deepEqual(await readdir(directory), []);
});

test('downloadToFile: maxBytes exceeded mid-stream is DOWNLOAD_TOO_LARGE with performed, one cancellation and nothing written', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'big.bin');
  const tracker = trackedBody(['abc', 'def', 'ghi']);
  const { fetch } = fakeFetch(() => content(tracker.stream));
  await helperRejection(downloadToFile(session(fetch), { path: '/a' }, destination, { maxBytes: 5 }), 'DOWNLOAD_TOO_LARGE',
    { operationId: 'files.content', outcomeUnknown: false, performed: true });
  await settle();
  assert.equal(tracker.cancels, 1);
  assert.equal(await exists(destination), false);
  assert.deepEqual(await readdir(directory), []);
  // Exactly at the cap commits.
  const exact = await downloadToFile(session(fakeFetch(() => content(trackedBody(['abc', 'de']).stream)).fetch), { path: '/a' }, destination, { maxBytes: 5 });
  assert.equal(exact.bytes, 5);
  assert.deepEqual(await leftovers(directory), []);
});

test('downloadToFile: an abort during the body or before dispatch removes the temporary file', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'aborted.bin');
  const controller = new AbortController();
  let tracker;
  const { fetch } = fakeFetch((url, init) => { tracker = trackedBody(['ab'], { stall: true, signal: init.signal }); return content(tracker.stream); });
  const pending = downloadToFile(session(fetch), { path: '/a' }, destination, { signal: controller.signal });
  // Abort once the first chunk was delivered and the stream is waiting.
  while (tracker === undefined || tracker.pulls < 2) await settle();
  controller.abort();
  const error = await pending.then(() => assert.fail('resolved'), (caught) => caught);
  assert.equal(error.code, 'ABORTED');
  assert(error instanceof FilestorAbortError || error instanceof FilestorHelperError);
  assert.equal(await exists(destination), false);
  assert.deepEqual(await readdir(directory), []);
  // A signal aborted before the call is the client's pre-dispatch abort.
  const { fetch: never, calls } = fakeFetch(() => content('x'));
  await rejection(downloadToFile(session(never), { path: '/a' }, destination, { signal: AbortSignal.abort() }), FilestorAbortError, 'ABORTED');
  assert.equal(calls.length, 0);
  assert.deepEqual(await readdir(directory), []);
});

test('downloadToFile: client errors pass through unchanged after the temporary file is removed', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'a.txt');
  for (const [respond, Class] of [[() => json(404, { error: 'Not found' }), FilestorHttpError],
    [() => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })), FilestorTransportError]]) {
    const { fetch } = fakeFetch(respond);
    const error = await rejection(downloadToFile(session(fetch), { path: '/a' }, destination), Class);
    assert.equal(error.outcomeUnknown, false);
    assert.equal(error.performed, undefined);
    assert.deepEqual(await readdir(directory), []);
  }
  // A body that fails mid-stream is the client's transport error.
  const { fetch } = fakeFetch(() => content(trackedBody(['ab'], { error: new TypeError('terminated') }).stream));
  await rejection(downloadToFile(session(fetch), { path: '/a' }, destination), FilestorTransportError);
  assert.deepEqual(await readdir(directory), []);
  // A deadline before the response is the client's timeout.
  const { fetch: slow } = fakeFetch((url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))));
  await rejection(downloadToFile(session(slow), { path: '/a' }, destination, { timeoutMs: 20 }), FilestorTimeoutError, 'TIMEOUT');
  assert.deepEqual(await readdir(directory), []);
});

test('downloadToFile: a file system without hard links is NO_REPLACE_UNAVAILABLE, never a check-then-rename', async () => {
  for (const code of ['ENOTSUP', 'EPERM', 'EXDEV']) {
    const directory = await caseDirectory();
    const destination = path.join(directory, 'a.txt');
    const renamed = [];
    const fs = destinationFs({ link: async () => { throw fsError(code); }, rename: async (...args) => { renamed.push(args); return rename(...args); } });
    await helperRejection(nodeDestination.downloadToFileWith(fs, session(fakeFetch(() => content('x')).fetch), { path: '/a' }, destination),
      'NO_REPLACE_UNAVAILABLE', { operationId: 'files.content', performed: true });
    assert.deepEqual(renamed, []);
    assert.deepEqual(await readdir(directory), []);
  }
  // A destination that appeared before the failed link stays DESTINATION_EXISTS.
  const directory = await caseDirectory();
  const destination = path.join(directory, 'a.txt');
  const fs = destinationFs({ link: async () => { await writeFile(destination, 'theirs'); throw fsError('EPERM'); } });
  await helperRejection(nodeDestination.downloadToFileWith(fs, session(fakeFetch(() => content('x')).fetch), { path: '/a' }, destination),
    'DESTINATION_EXISTS', { performed: true });
  assert.equal(await readFile(destination, 'utf8'), 'theirs');
  assert.deepEqual(await leftovers(directory), []);
});

test('downloadToFile: injected write, sync, link and rename failures are LOCAL_IO after the response, with cleanup', async () => {
  for (const [label, overrides, localCode, overwrite] of [
    ['write', { handle: { write: async () => { throw fsError('ENOSPC'); } } }, 'ENOSPC', false],
    ['short write', { handle: { write: async () => ({ bytesWritten: 0 }) } }, null, false],
    ['datasync', { handle: { datasync: async () => { throw fsError('EIO'); } } }, 'EIO', false],
    ['link', { link: async () => { throw fsError('EACCES'); } }, 'EACCES', false],
    // Windows: a destination held open by another process.
    ['rename', { rename: async () => { throw fsError('EBUSY'); } }, 'EBUSY', true],
  ]) {
    const directory = await caseDirectory();
    const destination = path.join(directory, 'a.txt');
    if (overwrite) await writeFile(destination, 'kept');
    const tracker = trackedBody(['abc', 'def']);
    await helperRejection(nodeDestination.downloadToFileWith(destinationFs(overrides), session(fakeFetch(() => content(tracker.stream)).fetch), { path: '/a' },
      destination, { overwrite }), 'LOCAL_IO', { operationId: 'files.content', performed: true, localCode });
    await settle();
    assert(tracker.cancels <= 1, label);
    assert.deepEqual(await readdir(directory), overwrite ? ['a.txt'] : [], label);
    if (overwrite) assert.equal(await readFile(destination, 'utf8'), 'kept');
  }
});

test('downloadToFile: a failed close of the temporary file is retried by cleanup before the file is removed', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'a.txt');
  const handles = [];
  let closes = 0;
  // The first close fails without closing (as a Windows close can); a later
  // close closes the real handle.
  const close = async (opened) => {
    handles.push(opened);
    closes += 1;
    if (closes === 1) throw fsError('EIO');
    return opened.close();
  };
  await helperRejection(nodeDestination.downloadToFileWith(destinationFs({ handle: { close } }), session(fakeFetch(() => content('abc')).fetch), { path: '/a' },
    destination), 'LOCAL_IO', { operationId: 'files.content', performed: true, localCode: 'EIO' });
  assert.equal(closes, 2, 'cleanup closes the handle again');
  assert.equal(handles[1], handles[0]);
  assert.equal(handles[0].fd, -1, 'the temporary file handle is closed');
  assert.deepEqual(await readdir(directory), []);
  // A close that keeps failing still ends with the temporary file removed.
  const stuck = await caseDirectory();
  const opened = [];
  const failing = async (handle) => { opened.push(handle); throw fsError('EIO'); };
  await helperRejection(nodeDestination.downloadToFileWith(destinationFs({ handle: { close: failing } }), session(fakeFetch(() => content('abc')).fetch),
    { path: '/a' }, path.join(stuck, 'a.txt')), 'LOCAL_IO', { performed: true, localCode: 'EIO' });
  assert.equal(opened.length, 3, 'the commit close and two cleanup closes');
  if (posix) assert.deepEqual(await readdir(stuck), []);
  await opened[0].close();
});

test('downloadToFile: a failed close of the post-commit directory handle is retried and the sync result is kept', async () => {
  const directory = await caseDirectory();
  const handles = [];
  const close = async (opened) => { handles.push(opened); if (handles.length === 1) throw fsError('EIO'); return opened.close(); };
  const result = await nodeDestination.downloadToFileWith(destinationFs({ directoryHandle: { close } }), session(fakeFetch(() => content('ok')).fetch), { path: '/a' },
    path.join(directory, 'a.txt'));
  assert.equal(result.synced, posix ? true : null);
  if (posix) {
    assert.equal(handles.length, 2, 'the second close is called');
    assert.equal(handles[1], handles[0]);
    assert.equal(handles[0].fd, -1);
  }
});

test('a temporary file that cannot be removed before the commit point is reported, value-free', async () => {
  const fsWith = (state) => destinationFs({ unlink: async (file) => { if (state.stuck) throw fsError('EBUSY'); return unlink(file); } });
  // discard() rejects with LOCAL_IO and temporaryRemains, and a later discard retries.
  {
    const directory = await caseDirectory();
    const toggle = { stuck: true };
    const state = await nodeDestination.reserveWith(fsWith(toggle), path.join(directory, 'a.txt'));
    await helperRejection(nodeDestination.discardWith(state), 'LOCAL_IO', { operationId: null, performed: false, localCode: 'EBUSY', temporaryRemains: true });
    assert.equal((await leftovers(directory)).length, 1);
    await helperRejection(nodeDestination.discardWith(state), 'LOCAL_IO', { localCode: 'EBUSY', temporaryRemains: true });
    toggle.stuck = false;
    await nodeDestination.discardWith(state);
    await nodeDestination.discardWith(state);
    assert.deepEqual(await readdir(directory), []);
  }
  // A pre-commit helper error keeps its code and records the leftover.
  {
    const directory = await caseDirectory();
    await helperRejection(nodeDestination.downloadToFileWith(fsWith({ stuck: true }), session(fakeFetch(() => content('abcdef')).fetch), { path: '/a' },
      path.join(directory, 'a.txt'), { maxBytes: 2 }), 'DOWNLOAD_TOO_LARGE', { operationId: 'files.content', performed: true, temporaryRemains: true });
    assert.equal((await leftovers(directory)).length, 1);
    assert.equal(await exists(path.join(directory, 'a.txt')), false);
  }
  // Inside downloadToFile the reservation is internal, so a client error
  // whose temporary file remains becomes LOCAL_IO with its code as
  // clientCode: performed is false for a failed request ...
  {
    const directory = await caseDirectory();
    await helperRejection(nodeDestination.downloadToFileWith(fsWith({ stuck: true }), session(fakeFetch(() => json(404, { error: 'Not found' })).fetch),
      { path: '/a' }, path.join(directory, 'a.txt')), 'LOCAL_IO', { operationId: 'files.content', performed: false, localCode: 'EBUSY', temporaryRemains: true,
      clientCode: 'HTTP' });
    assert.equal((await leftovers(directory)).length, 1);
  }
  // Typed-client section 15: a token provider failure before dispatch keeps its
  // code as clientCode when the reservation cannot be removed.
  {
    const directory = await caseDirectory();
    const spy = fakeFetch(() => assert.fail('fetch must not be called'));
    const token = client.createClient({ baseUrl: 'https://app.filestor.example', auth: { mode: 'apiToken', token: { getToken: () => 'not-a-token' } }, fetch: spy.fetch });
    await helperRejection(nodeDestination.downloadToFileWith(fsWith({ stuck: true }), token, { path: '/a' }, path.join(directory, 'a.txt')), 'LOCAL_IO',
      { operationId: 'files.content', performed: false, localCode: 'EBUSY', temporaryRemains: true, clientCode: 'TOKEN_PROVIDER_FAILED' });
    assert.equal(spy.calls.length, 0);
    assert.equal((await leftovers(directory)).length, 1);
  }
  // ... and true for a streamed 200 body that fails with a client error.
  for (const [respond, clientCode, options] of [
    [() => content(trackedBody(['ab'], { error: new TypeError('terminated') }).stream), 'NETWORK', {}],
  ]) {
    const directory = await caseDirectory();
    await helperRejection(nodeDestination.downloadToFileWith(fsWith({ stuck: true }), session(fakeFetch(respond).fetch), { path: '/a' },
      path.join(directory, 'a.txt'), options), 'LOCAL_IO', { operationId: 'files.content', performed: true, localCode: 'EBUSY', temporaryRemains: true, clientCode });
    assert.equal((await leftovers(directory)).length, 1);
    assert.equal(await exists(path.join(directory, 'a.txt')), false);
  }
  // An abort during the body is the helper's ABORTED or the client's abort
  // (whichever settles first); either way the leftover is reported.
  {
    const directory = await caseDirectory();
    // Abort explicitly once the stalled body is waiting. (An
    // `AbortSignal.timeout` timer is unref'd, and the fake body holds no
    // handle, so nothing would keep the event loop alive until it fired.)
    const controller = new AbortController();
    let tracker;
    const pending = nodeDestination.downloadToFileWith(fsWith({ stuck: true }), session(fakeFetch((url, init) => {
      tracker = trackedBody(['ab'], { stall: true, signal: init.signal });
      return content(tracker.stream);
    }).fetch), { path: '/a' }, path.join(directory, 'a.txt'), { signal: controller.signal });
    while (tracker === undefined || tracker.pulls < 2) await settle();
    controller.abort();
    const error = await pending.then(() => assert.fail('resolved'), (caught) => caught);
    if (error.code === 'ABORTED') helperError(error, 'ABORTED', { operationId: 'files.content', performed: true, temporaryRemains: true });
    else helperError(error, 'LOCAL_IO', { operationId: 'files.content', performed: true, localCode: 'EBUSY', temporaryRemains: true, clientCode: 'ABORTED' });
    assert.equal((await leftovers(directory)).length, 1);
  }
  // When the removal succeeds, the same client errors pass through unchanged.
  {
    const directory = await caseDirectory();
    const error = await rejection(nodeDestination.downloadToFileWith(fsWith({ stuck: false }), session(fakeFetch(() => json(404, { error: 'Not found' })).fetch),
      { path: '/a' }, path.join(directory, 'a.txt')), FilestorHttpError, 'HTTP');
    assert.equal(error.status, 404);
    await rejection(nodeDestination.downloadToFileWith(fsWith({ stuck: false }), session(fakeFetch(() => content(trackedBody(['ab'], { error: new TypeError('terminated') }).stream)).fetch),
      { path: '/a' }, path.join(directory, 'a.txt')), FilestorTransportError, 'NETWORK');
    assert.deepEqual(await readdir(directory), []);
  }
  // A caller's own commit keeps passing the client error through: the caller
  // holds the reservation, and discard() reports and retries the leftover.
  {
    const directory = await caseDirectory();
    const toggle = { stuck: true };
    const state = await nodeDestination.reserveWith(fsWith(toggle), path.join(directory, 'a.txt'));
    const failing = new ReadableStream({ pull(c) { c.error(new FilestorTransportError('NETWORK', 'files.content', false)); } });
    await rejection(nodeDestination.commitWith(state, failing, undefined, undefined, null), FilestorTransportError, 'NETWORK');
    await helperRejection(nodeDestination.discardWith(state), 'LOCAL_IO', { localCode: 'EBUSY', temporaryRemains: true });
    toggle.stuck = false;
    await nodeDestination.discardWith(state);
    assert.deepEqual(await readdir(directory), []);
  }
  // A 302 whose temporary file cannot be removed is LOCAL_IO after the response.
  {
    const directory = await caseDirectory();
    const location = `https://signed.example/object?sig=${secret}`;
    await helperRejection(nodeDestination.downloadToFileWith(fsWith({ stuck: true }), session(fakeFetch(() => new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } })).fetch),
      { path: '/a' }, path.join(directory, 'a.txt')), 'LOCAL_IO', { operationId: 'files.content', performed: true, localCode: 'EBUSY', temporaryRemains: true });
    assert.equal((await leftovers(directory)).length, 1);
  }
  // Invalid commit options on a reservation whose file cannot be removed.
  {
    const directory = await caseDirectory();
    const state = await nodeDestination.reserveWith(fsWith({ stuck: true }), path.join(directory, 'a.txt'));
    await helperRejection(nodeDestination.commitWith(state, 'not a stream', undefined, undefined, null), 'INVALID_OPTIONS',
      { operationId: null, performed: true, temporaryRemains: true });
  }
});

test('downloadToFile: a symlink or directory created at the destination after the reservation is DESTINATION_INVALID', async () => {
  for (const kind of posix ? ['symlink', 'directory'] : ['directory']) {
    const directory = await caseDirectory();
    const destination = path.join(directory, 'a.txt');
    const target = path.join(directory, 'target.txt');
    await writeFile(target, 'keep');
    const { fetch } = fakeFetch(async () => {
      if (kind === 'symlink') await symlink(target, destination); else await mkdir(destination);
      return content('ours');
    });
    await helperRejection(downloadToFile(session(fetch), { path: '/a' }, destination), 'DESTINATION_INVALID',
      { operationId: 'files.content', performed: true, reason: 'not-regular-file' });
    assert.equal(await readFile(target, 'utf8'), 'keep');
    const info = await lstat(destination);
    assert(kind === 'symlink' ? info.isSymbolicLink() : info.isDirectory());
    assert.deepEqual(await leftovers(directory), []);
  }
  // A link that fails without link support while a non-regular entry appeared is DESTINATION_INVALID too.
  const directory = await caseDirectory();
  const destination = path.join(directory, 'a.txt');
  const fs = destinationFs({ link: async () => { await mkdir(destination); throw fsError('EPERM'); } });
  await helperRejection(nodeDestination.downloadToFileWith(fs, session(fakeFetch(() => content('x')).fetch), { path: '/a' }, destination),
    'DESTINATION_INVALID', { performed: true, reason: 'not-regular-file' });
  assert.deepEqual(await leftovers(directory), []);
});

test('downloadToFile: reservation failures are refused before dispatch', async () => {
  const directory = await caseDirectory();
  const { fetch, calls } = fakeFetch(() => content('x'));
  for (const [overrides, code, localCode, reason = null] of [
    [{ realpath: async () => { throw fsError('EACCES'); } }, 'LOCAL_IO', 'EACCES'],
    [{ lstat: async () => { throw fsError('EIO'); } }, 'LOCAL_IO', 'EIO'],
    [{ open: async () => { throw fsError('EROFS'); } }, 'LOCAL_IO', 'EROFS'],
    // FIX-64: a missing or looping parent and a parent component that is a file are told apart.
    [{ realpath: async () => { throw fsError('ELOOP'); } }, 'DESTINATION_INVALID', null, 'parent-missing'],
    [{ realpath: async () => { throw fsError('ENOENT'); } }, 'DESTINATION_INVALID', null, 'parent-missing'],
    [{ realpath: async () => { throw fsError('ENOTDIR'); } }, 'DESTINATION_INVALID', null, 'parent-not-directory'],
    [{ stat: async () => { throw fsError('ENOENT'); } }, 'DESTINATION_INVALID', null, 'parent-missing'],
    [{ lstat: async () => { throw fsError('ENOTDIR'); } }, 'DESTINATION_INVALID', null, 'parent-not-directory'],
  ]) {
    await helperRejection(nodeDestination.downloadToFileWith(destinationFs(overrides), session(fetch), { path: '/a' }, path.join(directory, 'a.txt')),
      code, { operationId: 'files.content', performed: false, localCode, reason });
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await readdir(directory), []);
});

test('downloadToFile: the post-commit directory sync reports true, false or null and never undoes the commit', async () => {
  for (const [label, directoryHandle, synced] of [
    ['real', undefined, posix ? true : null],
    ['sync failure', { sync: async () => { throw fsError('EIO'); } }, false],
    ['open failure', { open: async () => { throw fsError('EACCES'); } }, false],
    // Windows refuses to flush a directory handle (EPERM); some file systems answer EINVAL.
    ['windows', { sync: async () => { throw fsError('EPERM'); } }, null],
    ['no directory open', { open: async () => { throw fsError('EISDIR'); } }, null],
    ['einval', { sync: async () => { throw fsError('EINVAL'); } }, null],
  ]) {
    const directory = await caseDirectory();
    const destination = path.join(directory, 'a.txt');
    const result = await nodeDestination.downloadToFileWith(destinationFs({ directoryHandle }), session(fakeFetch(() => content('done')).fetch), { path: '/a' }, destination);
    assert.equal(result.synced, synced, label);
    assert.equal(await readFile(destination, 'utf8'), 'done', label);
    assert.deepEqual(await leftovers(directory), [], label);
  }
});

test('downloadToFile: a failed removal of the linked temporary name is retried once and the download still succeeds', async () => {
  const directory = await caseDirectory();
  let attempts = 0;
  const flaky = destinationFs({ unlink: async (file) => { attempts += 1; if (attempts === 1) throw fsError('EBUSY'); return unlink(file); } });
  const result = await nodeDestination.downloadToFileWith(flaky, session(fakeFetch(() => content('ok')).fetch), { path: '/a' }, path.join(directory, 'a.txt'));
  assert.equal(result.bytes, 2);
  assert.equal(attempts, 2);
  assert.deepEqual(await leftovers(directory), []);
  // A removal that keeps failing leaves a second link to the same complete file.
  const stuckDirectory = await caseDirectory();
  const stuck = destinationFs({ unlink: async () => { throw fsError('EBUSY'); } });
  const kept = await nodeDestination.downloadToFileWith(stuck, session(fakeFetch(() => content('ok')).fetch), { path: '/a' }, path.join(stuckDirectory, 'a.txt'));
  assert.equal(kept.bytes, 2);
  const [extra] = await leftovers(stuckDirectory);
  assert.equal(await readFile(path.join(stuckDirectory, extra), 'utf8'), 'ok');
  if (posix) assert.equal((await stat(path.join(stuckDirectory, 'a.txt'))).ino, (await stat(path.join(stuckDirectory, extra))).ino);
});

// ----------------------------------------------------- reservation and commit

test('reserveDestination: commit a stream obtained another way, discard, and one use only', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'preview.pdf');
  // A reservation holds an owner-only temporary file and nothing else.
  const reservation = await reserveDestination(destination);
  assert(Object.isFrozen(reservation));
  const [temporary] = await leftovers(directory);
  assert.match(temporary, /^\.filestor-[0-9a-f]{32}\.part$/);
  if (posix) assert.equal((await stat(path.join(directory, temporary))).mode & 0o777, 0o600);
  assert.equal(await exists(destination), false);
  const committed = await reservation.commit(new Response('%PDF-1.7').body, { maxBytes: 100, signal: new AbortController().signal });
  assert.deepEqual({ ...committed }, { bytes: 8, synced: posix ? true : null });
  assert.equal(await readFile(destination, 'utf8'), '%PDF-1.7');
  // A second commit is refused and its body is released; discard never removes the committed file.
  const second = trackedBody(['x']);
  await helperRejection(reservation.commit(second.stream), 'INVALID_OPTIONS', { operationId: null, performed: true });
  await settle();
  assert.equal(second.cancels, 1);
  await reservation.discard();
  assert.equal(await readFile(destination, 'utf8'), '%PDF-1.7');
  assert.deepEqual(await leftovers(directory), []);
  // Discard is idempotent and a discarded reservation cannot commit.
  const discarded = await reserveDestination(path.join(directory, 'discarded.txt'));
  await discarded.discard();
  await discarded.discard();
  assert.deepEqual(await leftovers(directory), []);
  await helperRejection(discarded.commit(new Response('x').body), 'INVALID_OPTIONS', { performed: true });
  // Invalid commit options discard the reservation.
  for (const options of [{ maxBytes: -1 }, { signal: {} }, { extra: 1 }, null]) {
    const reserved = await reserveDestination(path.join(directory, 'options.txt'));
    const body = trackedBody(['x']);
    await helperRejection(reserved.commit(body.stream, options), 'INVALID_OPTIONS', { operationId: null, performed: true });
    await settle();
    assert.equal(body.cancels, 1);
    assert.deepEqual(await leftovers(directory), []);
  }
  // A value that is not a stream is refused and the reservation discarded.
  const reserved = await reserveDestination(path.join(directory, 'nostream.txt'));
  await helperRejection(reserved.commit('bytes'), 'INVALID_OPTIONS', { performed: true });
  assert.deepEqual(await leftovers(directory), []);
  // Reservation options are closed.
  for (const options of [{ overwrite: 1 }, { extra: true }, { overwrite: undefined }]) {
    await helperRejection(reserveDestination(path.join(directory, 'x.txt'), options), 'INVALID_OPTIONS', { operationId: null });
  }
  assert.deepEqual((await readdir(directory)).sort(), ['preview.pdf']);
});

test('reserveDestination: commit aborts, caps and refuses non-byte chunks before the commit point', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'a.bin');
  const aborted = await reserveDestination(destination);
  await helperRejection(aborted.commit(trackedBody(['x']).stream, { signal: AbortSignal.abort() }), 'ABORTED', { operationId: null, performed: true });
  const controller = new AbortController();
  const stalled = await reserveDestination(destination);
  const body = trackedBody(['ab'], { stall: true });
  const pending = stalled.commit(body.stream, { signal: controller.signal });
  await settle();
  controller.abort();
  const error = await helperRejection(pending, 'ABORTED', { performed: true });
  assert.equal(error.message, 'The local file operation was aborted');
  await settle();
  assert.equal(body.cancels, 1);
  const capped = await reserveDestination(destination);
  await helperRejection(capped.commit(trackedBody(['abc', 'd']).stream, { maxBytes: 3 }), 'DOWNLOAD_TOO_LARGE', { operationId: null, performed: true });
  const strings = await reserveDestination(destination);
  await helperRejection(strings.commit(new ReadableStream({ start(c) { c.enqueue('text'); c.close(); } })), 'UNEXPECTED_RESULT', { performed: true });
  const failing = await reserveDestination(destination);
  await helperRejection(failing.commit(new ReadableStream({ pull(c) { c.error(new Error(secret)); } })), 'UNEXPECTED_RESULT', { performed: true });
  assert.deepEqual(await readdir(directory), []);
});

test('reserveDestination: a reservation does not reserve the name; a later commit still refuses a file created meanwhile', async () => {
  const directory = await caseDirectory();
  const destination = path.join(directory, 'a.txt');
  const first = await reserveDestination(destination);
  const second = await reserveDestination(destination);
  assert.equal((await leftovers(directory)).length, 2);
  await first.commit(new Response('first').body);
  await helperRejection(second.commit(new Response('second').body), 'DESTINATION_EXISTS', { performed: true });
  assert.equal(await readFile(destination, 'utf8'), 'first');
  assert.deepEqual(await leftovers(directory), []);
});

test('FilestorHelperError: local codes, allowlisted localCode and fixed messages', () => {
  const messages = new Set();
  for (const code of ['SOURCE_NOT_FILE', 'SOURCE_CHANGED', 'DESTINATION_EXISTS', 'DESTINATION_INVALID', 'NO_REPLACE_UNAVAILABLE', 'LOCAL_IO', 'ABORTED']) {
    const error = new FilestorHelperError(code, null, false, false, 'EACCES');
    assert.equal(error.code, code);
    assert.equal(error.localCode, code === 'LOCAL_IO' ? 'EACCES' : null);
    messages.add(error.message);
  }
  assert.equal(messages.size, 7);
  assert.deepEqual(Object.keys(new FilestorHelperError('LOCAL_IO', 'files.content', false, true, 'EIO').toJSON()),
    ['name', 'code', 'message', 'operationId', 'outcomeUnknown', 'performed', 'localCode', 'temporaryRemains', 'clientCode', 'reason']);
  // FIX-64: `reason` keeps only a word from its code's closed list.
  for (const [code, reason, kept] of [['SOURCE_NOT_FILE', 'missing', 'missing'], ['SOURCE_NOT_FILE', 'not-regular-file', 'not-regular-file'],
    ['SOURCE_NOT_FILE', 'parent-missing', null], ['DESTINATION_INVALID', 'not-a-file-name', 'not-a-file-name'],
    ['DESTINATION_INVALID', 'parent-missing', 'parent-missing'], ['DESTINATION_INVALID', 'parent-not-directory', 'parent-not-directory'],
    ['DESTINATION_INVALID', 'not-regular-file', 'not-regular-file'], ['DESTINATION_INVALID', 'missing', null], ['DESTINATION_EXISTS', 'missing', null],
    ['LOCAL_IO', 'not-regular-file', null], ['SOURCE_NOT_FILE', secret, null], ['SOURCE_NOT_FILE', { toString: () => 'missing' }, null]]) {
    const error = new FilestorHelperError(code, null, false, false, null, false, null, reason);
    assert.equal(error.reason, kept, `${code} ${String(reason)}`);
    assert.equal(error.toJSON().reason, kept);
  }
  assert.equal(new FilestorHelperError('LOCAL_IO', null, false, false, 'EBUSY', true, 'HTTP').clientCode, 'HTTP');
  for (const [code, value] of [['LOCAL_IO', secret], ['LOCAL_IO', 'INVALID_OPTIONS'], ['DESTINATION_EXISTS', 'HTTP']]) {
    assert.equal(new FilestorHelperError(code, null, false, false, null, true, value).clientCode, null);
  }
  assert.equal(new FilestorHelperError('LOCAL_IO', null, false, false, 'EBUSY', 'yes').temporaryRemains, false);
  for (const value of [secret, 'ELOOP', undefined, 7]) assert.equal(new FilestorHelperError('LOCAL_IO', null, false, false, value).localCode, null);
  assert.equal(client.FilestorHelperError, FilestorHelperError, 'the root and node entries export one class');
  assert.deepEqual(Object.keys(nodeHelpers).sort(), ['FilestorHelperError', 'downloadToFile', 'reserveDestination', 'uploadBoardImageFile', 'uploadFile']);
});
