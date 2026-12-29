import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { client } from './fixtures/client-modules.mjs';
import { fakeFetch, json } from './fixtures/client-wire.mjs';

const tokenA = 'fst_pat_v1_' + 'A'.repeat(22) + '.' + 'B'.repeat(43);
const tokenB = 'fst_pat_v1_' + 'C'.repeat(22) + '.' + 'D'.repeat(43);
const reference = 'secret_proof_ref_1234A';
const otherReference = 'other__proof_ref_1234A';
const privateHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const retry = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 };
const proof = (operationId = 'groups.delete', state = 'pending', extra = {}) => ({
  id: reference, operationId, state, expiresAt: '2030-01-01T00:00:00Z', approvalPath: `/account/approvals/${reference}`, ...extra,
});
const refusal = (record = proof()) => json(403, { error: 'Fresh human authentication is required', code: 'ACTION_REAUTH_REQUIRED', actionProof: record }, privateHeaders);
const success = (id = 'groups.delete') => id === 'groups.delete' ? json(200, { ok: true }, privateHeaders) : new Response(null, { status: 204, headers: privateHeaders });
const make = (fetch, getToken = () => tokenA, extra = {}) => client.createActionClient({ baseUrl: 'https://api.filestor.test', frontendOrigin: 'https://ui.filestor.test',
  auth: { mode: 'apiToken', token: { getToken } }, fetch, retry, ...extra });
const action = (sdk, id = 'groups.delete') => sdk.prepare(id, id === 'groups.delete' ? { path: { id: 'private-group' } } : {});
const code = (expected) => (error) => { assert.equal(error.code, expected); return true; };
const stateError = code('ACTION_STATE');

for (const operationId of ['groups.delete', 'organization.bound.delete']) test(`${operationId}: private handoff, observed approval, one pinned-token redemption`, async () => {
  let providers = 0;
  const input = operationId === 'groups.delete' ? { path: { id: 'private-group' } } : {};
  const wire = fakeFetch((_url, _init, calls) => calls.length === 1 ? refusal(proof(operationId)) : calls.length === 2 ? json(200, proof(operationId, 'approved'), privateHeaders) : success(operationId));
  const sdk = make(wire.fetch, () => ++providers === 1 ? tokenA : tokenB);
  const handle = sdk.prepare(operationId, input);
  if (input.path) input.path.id = 'changed-group';
  assert.equal(wire.calls.length, 0); assert.equal(providers, 0);
  const requested = await handle.request();
  assert.equal(requested.kind, 'approval-required');
  assert.equal(requested.handoff.reference(), reference);
  assert.equal(requested.handoff.approvalUrl(), `https://ui.filestor.test/account/approvals/${reference}`);
  for (const rendering of [JSON.stringify(handle), inspect(handle), JSON.stringify(requested), inspect(requested)]) {
    for (const secret of [tokenA, reference, 'https://ui.filestor.test', 'private-group']) assert(!rendering.includes(secret));
  }
  await assert.rejects(handle.redeem(), stateError);
  const observed = await handle.status(); assert.equal(observed.state, 'approved');
  const result = await handle.redeem(); assert.equal(result.status, operationId === 'groups.delete' ? 200 : 204);
  await assert.rejects(handle.redeem(), stateError); await assert.rejects(handle.request(), stateError);
  assert.equal(wire.calls.length, 3); assert.equal(providers, 1);
  const [first, status, last] = wire.calls;
  assert.equal(first.url, last.url); assert.equal(first.init.method, 'DELETE');
  if (input.path) assert(first.url.endsWith('/api/groups/private-group'));
  assert(status.url.endsWith(`/api/token/action-proofs/${reference}`));
  assert.equal(first.init.headers.get('x-filestor-action-proof'), null);
  assert.equal(last.init.headers.get('x-filestor-action-proof'), reference);
  for (const call of wire.calls) {
    assert.equal(call.init.headers.get('authorization'), 'Bearer ' + tokenA);
    assert.equal(call.init.headers.get('cookie'), null); assert.equal(call.init.headers.get('origin'), null);
    assert.equal(call.init.redirect, 'manual');
  }
});

test('prepare refuses non-registry operations, untrusted configuration and all caller headers without I/O', () => {
  let reached = 0;
  const sdk = make(() => { reached++; }, () => { reached++; return tokenA; });
  assert.throws(() => sdk.prepare('roots.delete', { path: { id: 'x' } }), code('ACTION_NOT_SUPPORTED'));
  assert.throws(() => sdk.prepare('secret-unknown', {}), (error) => { assert.equal(error.operationId, null); return error.code === 'UNKNOWN_OPERATION'; });
  for (const headers of [{}, { 'X-Filestor-Action-Proof': reference }, { 'x-filestor-action-proof': reference }]) {
    assert.throws(() => sdk.prepare('groups.delete', { path: { id: 'x' }, headers }), code('INVALID_INPUT'));
  }
  for (const frontendOrigin of [undefined, 'http://ui.filestor.test', 'https://ui.filestor.test/path', 'https://user:password@ui.filestor.test']) {
    assert.throws(() => make(() => {}, () => tokenA, { frontendOrigin }), code('INVALID_CONFIG'));
  }
  assert.equal(reached, 0);
});

for (const operationId of ['groups.delete', 'organization.bound.delete']) test(`${operationId}: a headerless success is performed, never replayed`, async () => {
  const wire = fakeFetch(() => success(operationId));
  const handle = action(make(wire.fetch), operationId);
  const result = await handle.request(); assert.equal(result.kind, 'performed');
  assert.equal(result.result.status, operationId === 'groups.delete' ? 200 : 204);
  for (const method of ['request', 'redeem', 'status', 'cancel']) await assert.rejects(handle[method](), stateError);
  assert.equal(wire.calls.length, 1);
});

for (const changed of [
  { operationId: 'roots.delete' }, { approvalPath: `/account/approvals/${otherReference}` }, { approvalPath: 'https://evil.invalid/' },
  { id: 'invalid' }, { state: 'redeemed' }, { state: 'denied' }, { state: 'expired' }, { state: 'invalid' }, { state: 'unknown' }, { extra: 'secret' },
]) test(`malformed or foreign continuation is an ordinary sanitized refusal: ${JSON.stringify(changed)}`, async () => {
  const wire = fakeFetch(() => refusal(proof('groups.delete', 'pending', changed)));
  const handle = action(make(wire.fetch));
  await assert.rejects(handle.request(), (error) => {
    assert.equal(error.code, 'HTTP'); assert.equal(error.status, 403);
    for (const text of [JSON.stringify(error), inspect(error)]) assert(!text.includes(reference));
    return true;
  });
  await assert.rejects(handle.status(), stateError); await assert.rejects(handle.request(), stateError); assert.equal(wire.calls.length, 1);
});

for (const failure of [false, true]) test(`cancel disables redemption permanently, including failure=${failure}`, async () => {
  const wire = fakeFetch((_url, init, calls) => calls.length === 1 ? refusal() : init.method === 'DELETE'
    ? failure ? Promise.reject(new Error('lost')) : new Response(null, { status: 204, headers: privateHeaders })
    : json(200, proof('groups.delete', 'approved'), privateHeaders));
  const handle = action(make(wire.fetch)); await handle.request(); await handle.status();
  if (failure) await assert.rejects(handle.cancel(), code('NETWORK')); else assert.equal((await handle.cancel()).status, 204);
  await handle.status(); await assert.rejects(handle.redeem(), stateError);
  assert.equal(wire.calls.length, 4); assert.equal(wire.calls[2].init.method, 'DELETE');
});

for (const state of ['denied', 'canceled', 'expired', 'invalid', 'redeemed']) test(`terminal ${state} remains terminal after a later approved response`, async () => {
  const wire = fakeFetch((_url, _init, calls) => calls.length === 1 ? refusal() : json(200, proof('groups.delete', calls.length === 2 ? state : 'approved'), privateHeaders));
  const handle = action(make(wire.fetch)); await handle.request(); await handle.status(); await handle.status();
  await assert.rejects(handle.redeem(), stateError); assert.equal(wire.calls.length, 3);
});

test('failed or foreign status clears prior approval admission', async () => {
  for (const answer of [() => json(500, {}), () => json(200, proof('groups.delete', 'approved', { id: otherReference, approvalPath: `/account/approvals/${otherReference}` }), privateHeaders)]) {
    const wire = fakeFetch((_url, _init, calls) => calls.length === 1 ? refusal() : calls.length === 2 ? json(200, proof('groups.delete', 'approved'), privateHeaders) : answer());
    const handle = action(make(wire.fetch)); await handle.request(); await handle.status(); await assert.rejects(handle.status());
    await assert.rejects(handle.redeem(), stateError); assert.equal(wire.calls.length, 3);
  }
});

test('overlapping operations are refused before dispatch', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const wire = fakeFetch((_url, _init, calls) => calls.length === 1 ? refusal() : pending);
  const handle = action(make(wire.fetch)); await handle.request();
  const status = handle.status();
  for (const method of ['request', 'status', 'cancel', 'redeem']) await assert.rejects(handle[method](), stateError);
  release(json(200, proof('groups.delete', 'approved'), privateHeaders)); await status;
  assert.equal(wire.calls.length, 2);
});

for (const failure of ['lost', 'malformed', 'missing-header', 'pre-abort']) test(`redemption is consumed before ${failure} failure and never retries`, async () => {
  const wire = fakeFetch((_url, _init, calls) => {
    if (calls.length === 1) return refusal();
    if (calls.length === 2) return json(200, proof('groups.delete', 'approved'), privateHeaders);
    if (failure === 'lost') throw new Error('secret network details');
    return failure === 'malformed' ? json(200, {}, privateHeaders) : json(200, { ok: true });
  });
  const handle = action(make(wire.fetch)); await handle.request(); await handle.status();
  const options = failure === 'pre-abort' ? { signal: AbortSignal.abort() } : { retry };
  await assert.rejects(handle.redeem(options), error => { assert.equal(error.outcomeUnknown, failure !== 'pre-abort'); return true; });
  await assert.rejects(handle.redeem(), stateError); assert.equal(wire.calls.length, failure === 'pre-abort' ? 2 : 3);
});

for (const answer of [() => json(403, { code: 'ACTION_REAUTH_REQUIRED', error: 'Fresh human authentication is required' }),
  () => new Response('{', { status: 403, headers: { 'content-type': 'application/json' } }),
  () => json(403, { padding: 'x'.repeat(5000) }), () => json(200, {}, privateHeaders)]) test('invalid or oversized request reply yields no usable handoff', async () => {
  const wire = fakeFetch(answer); const handle = action(make(wire.fetch, () => tokenA, { maxErrorBodyBytes: 1024 }));
  await assert.rejects(handle.request()); await assert.rejects(handle.status(), stateError); assert.equal(wire.calls.length, 1);
});

test('token provider failure and timeout cannot dispatch or resume the one-shot request', async () => {
  for (const getToken of [() => { throw new Error(tokenA); }, () => new Promise(() => {})]) {
    const wire = fakeFetch(() => success()); const handle = action(make(wire.fetch, getToken, { timeoutMs: 10 }));
    await assert.rejects(handle.request()); await assert.rejects(handle.request(), stateError); assert.equal(wire.calls.length, 0);
  }
});
