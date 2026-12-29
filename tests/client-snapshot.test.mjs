import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errors, freshImport, prepareInput, snapshot, thrown, validate } from './fixtures/client-modules.mjs';

// Typed-client PR 2: snapshot and host-value guard (docs/design/typed-client.md
// sections 2.2 and 6.1). Accessors and Proxy get traps are never invoked.
const { FilestorConfigError, FilestorValidationError } = errors;
const secret = 'synthetic-SECRET-do-not-reflect';
const take = (id, input) => snapshot.snapshotInput(validate.inputShape(id), input);
const refused = (id, input) => thrown(() => take(id, input), FilestorValidationError, 'INVALID_INPUT').issues[0];
const json = (value) => ({ mediaType: 'application/json', body: { email: 'a', password: 'p', extra: value } });
const nested = (depth) => { let value = 'leaf'; for (let index = 0; index < depth; index += 1) value = [value]; return value; };

test('getters are refused without being called', () => {
  let called = 0;
  const body = { get path() { called += 1; throw new Error(secret); } };
  assert.deepEqual(refused('files.delete', { body }), { location: 'body', pointer: '/path', keyword: 'accessor' });
  const input = {}; Object.defineProperty(input, 'body', { enumerable: true, get() { called += 1; return { path: '/x' }; } });
  assert.deepEqual(refused('files.delete', input), { location: 'input', pointer: '/body', keyword: 'accessor' });
  assert.equal(called, 0);
});

test('Proxy get traps never run, and throwing traps reveal nothing', () => {
  const trapped = [];
  const proxy = new Proxy({ path: '/x' }, { get(target, key) { trapped.push(key); return secret; } });
  assert.equal(take('files.delete', { body: proxy }).body.path, '/x');
  assert.deepEqual(trapped, []);
  const throwing = new Proxy({}, { ownKeys() { throw new Error(secret); } });
  const error = thrown(() => take('files.delete', { body: throwing }), FilestorValidationError);
  assert.deepEqual(error.issues[0], { location: 'body', pointer: '', keyword: 'host-value' });
  assert(!JSON.stringify(error).includes(secret) && !error.message.includes(secret));
  const { proxy: revoked, revoke } = Proxy.revocable({}, {}); revoke();
  assert.equal(refused('files.delete', { body: revoked }).keyword, 'host-value');
});

test('the snapshot is a copy: later caller mutation changes nothing', () => {
  const body = { path: '/before' };
  const taken = take('files.delete', { body });
  body.path = '/after';
  assert.equal(taken.body.path, '/before');
  assert.notEqual(taken.body, body);
});

test('host values: undefined, non-finite, functions, symbols, bigint and class instances', () => {
  assert.equal(refused('files.delete', { body: { path: undefined } }).keyword, 'undefined');
  assert.equal(refused('files.delete', { body: undefined }).keyword, 'undefined');
  for (const value of [NaN, Infinity, -Infinity]) assert.equal(refused('auth.signInEmail', json(value)).keyword, 'non-finite');
  for (const value of [() => secret, Symbol('s'), 1n, new Date(), new Map(), new String('s'), /x/, new (class Value {})()]) {
    assert.equal(refused('auth.signInEmail', json(value)).keyword, 'host-value');
  }
  // toJSON is never consulted: a function-valued toJSON is itself refused.
  assert.equal(refused('auth.signInEmail', json({ toJSON() { return 'replaced'; } })).keyword, 'host-value');
  // Null-prototype records are plain data.
  const bare = Object.assign(Object.create(null), { n: 1 });
  assert.equal(prepareInput('auth.signInEmail', json(bare)).body, '{"email":"a","password":"p","extra":{"n":1}}');
  // A data property named toJSON is ordinary data.
  assert.equal(prepareInput('auth.signInEmail', json({ toJSON: 'x' })).body, '{"email":"a","password":"p","extra":{"toJSON":"x"}}');
});

test('cycles, depth and arrays', () => {
  const cycle = { a: {} }; cycle.a.self = cycle;
  assert.equal(refused('auth.signInEmail', json(cycle)).keyword, 'cycle');
  const shared = { n: 1 };
  assert(take('auth.signInEmail', json({ a: shared, b: shared })));
  // The body root is depth 0 and its `extra` member depth 1: containers up to
  // depth 100 are admitted, and nesting deeper than that is refused.
  assert(take('auth.signInEmail', json(nested(100))));
  assert.equal(refused('auth.signInEmail', json(nested(101))).keyword, 'max-depth');
  assert.equal(refused('auth.signInEmail', json([1, , 3])).keyword, 'sparse-array');
  assert.equal(refused('auth.signInEmail', json(new Array(2))).keyword, 'sparse-array');
  const extra = [1, 2]; extra.label = secret;
  assert.equal(refused('auth.signInEmail', json(extra)).keyword, 'sparse-array');
  const getter = [1]; Object.defineProperty(getter, 0, { get() { throw new Error(secret); }, enumerable: true });
  assert.equal(refused('auth.signInEmail', json(getter)).keyword, 'accessor');
});

test('pointers stop at the first name the schema does not declare', () => {
  // `extra` and every caller-chosen key below it are not declared names.
  assert.deepEqual(refused('auth.signInEmail', json({ [secret]: { deeper: undefined } })), { location: 'body', pointer: '', keyword: 'undefined' });
  assert.deepEqual(refused('files.delete', { body: { [secret]: undefined } }), { location: 'body', pointer: '', keyword: 'undefined' });
  assert.deepEqual(refused('files.delete', { [secret]: 1 }), { location: 'input', pointer: '', keyword: 'additionalProperties' });
});

test('top-level input is closed to declared namespaces', () => {
  assert.deepEqual(take('system.health', undefined), {});
  assert.deepEqual(take('system.health', {}), {});
  for (const key of ['path', 'query', 'headers', 'body', 'mediaType']) {
    assert.deepEqual(refused('system.health', { [key]: {} }), { location: 'input', pointer: '/' + key, keyword: 'additionalProperties' });
  }
  for (const input of [null, 'x', [], new (class Input {})()]) assert.equal(refused('system.health', input).keyword, 'host-value');
  assert.equal(refused('files.listPage', { query: [] }).keyword, 'type');
});

test('call options: closed records, timeout range, retry limits and a branded signal', () => {
  const options = (value) => snapshot.snapshotOptions('files.listPage', value);
  const optionIssue = (value) => thrown(() => options(value), FilestorValidationError, 'INVALID_INPUT').issues[0];
  const controller = new AbortController();
  assert.deepEqual(options(undefined), {});
  // The per-call maximum is 86,400,000 ms (transfer-helpers.md decision D9 (b)).
  const taken = options({ signal: controller.signal, timeoutMs: 86_400_000, retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 0 } });
  assert.deepEqual(taken.retry, { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 0 });
  assert.equal(taken.signal, controller.signal);
  assert.equal(taken.timeoutMs, 86_400_000);
  assert.equal(options({ timeoutMs: 600_001 }).timeoutMs, 600_001);
  assert.deepEqual(options({ retry: false }), { retry: false });
  for (const timeoutMs of [0, 86_400_001, 1.5, '10', undefined]) assert.deepEqual(optionIssue({ timeoutMs }), { location: 'options', pointer: '/timeoutMs', keyword: 'range' });
  assert.deepEqual(optionIssue({ [secret]: 1 }), { location: 'options', pointer: '', keyword: 'additionalProperties' });
  // Missing fields take their section 9 defaults.
  assert.deepEqual(options({ retry: {} }).retry, { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 5000, maxRetryAfterMs: 30000 });
  assert.deepEqual(options({ retry: { maxAttempts: 2, maxDelayMs: 300000, maxRetryAfterMs: 300000 } }).retry,
    { maxAttempts: 2, baseDelayMs: 200, maxDelayMs: 300000, maxRetryAfterMs: 300000 });
  assert.deepEqual(options({ retry: { baseDelayMs: 60000, maxDelayMs: 60000 } }).retry.baseDelayMs, 60000);
  const bad = { maxAttempts: [1, 6, 2.5, '3', NaN], baseDelayMs: [0, 60001, 1.5, Infinity, null], maxDelayMs: [0, 300001, 2.5, -1], maxRetryAfterMs: [-1, 300001, 0.5, undefined] };
  for (const [field, values] of Object.entries(bad)) for (const value of values) {
    assert.deepEqual(optionIssue({ retry: { [field]: value } }), { location: 'options', pointer: '/retry/' + field, keyword: 'range' });
  }
  // maxDelayMs is at least baseDelayMs, including against a defaulted field.
  assert.deepEqual(optionIssue({ retry: { baseDelayMs: 10, maxDelayMs: 5 } }), { location: 'options', pointer: '/retry', keyword: 'range' });
  assert.deepEqual(optionIssue({ retry: { baseDelayMs: 10000 } }), { location: 'options', pointer: '/retry', keyword: 'range' });
  assert.equal(optionIssue({ retry: { get maxAttempts() { return 3; } } }).keyword, 'accessor');
  assert.equal(optionIssue({ retry: Object.assign(Object.create({ inherited: 1 }), {}) }).keyword, 'host-value');
  assert.equal(optionIssue({ retry: { [secret]: 1 } }).pointer, '/retry');
  assert.equal(optionIssue({ retry: true }).keyword, 'host-value');
  // The signal brand check uses the intrinsic aborted getter, not instanceof.
  const forged = Object.create(AbortSignal.prototype);
  for (const signal of [forged, { aborted: false, addEventListener() {} }, null, 'signal']) {
    assert.deepEqual(optionIssue({ signal }), { location: 'options', pointer: '/signal', keyword: 'type' });
  }
  let called = 0;
  assert.equal(optionIssue({ get timeoutMs() { called += 1; return 1; } }).keyword, 'accessor');
  assert.equal(called, 0);
  const error = thrown(() => options({ timeoutMs: secret }), FilestorValidationError);
  assert(!JSON.stringify(error).includes(secret));
  assert.equal(thrown(() => snapshot.snapshotOptions(null, 1), FilestorValidationError).operationId, null);
});

test('intrinsics are captured lazily: importing without Blob or AbortSignal never throws', async () => {
  for (const global of ['Blob', 'AbortSignal']) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, global);
    delete globalThis[global];
    let fresh;
    try {
      fresh = await freshImport('client/snapshot.js', 'missing-' + global);
      assert.equal(fresh.initIntrinsics(), false);
      thrown(() => fresh.snapshotOptions(null, {}), FilestorConfigError, 'INVALID_CONFIG');
    } finally { Object.defineProperty(globalThis, global, saved); }
    // Capture succeeds once the runtime provides the globals.
    assert.equal(fresh.initIntrinsics(), true);
    assert.equal(fresh.initIntrinsics(), true);
  }
});
