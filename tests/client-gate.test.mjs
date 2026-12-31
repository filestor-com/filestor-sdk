import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalog, errors, gate, thrown } from './fixtures/client-modules.mjs';

// Typed-client PR 2 (and the PR 3 none-mode flip): the pure decide gate (docs/design/typed-client.md
// section 3.3) and the error classes for config, unsupported and validation
// (section 2.5).
const { FilestorConfigError, FilestorError, FilestorUnsupportedError, FilestorValidationError } = errors;
const modes = ['none', 'session', 'apiToken'];
const secret = 'synthetic-SECRET-do-not-reflect';

test('the real catalog admits exactly 25 none, 210 session and 139 apiToken operations and refuses the rest with their reviewed reason', () => {
  const counts = Object.fromEntries(modes.map((mode) => [mode, {}]));
  const supported = Object.fromEntries(modes.map((mode) => [mode, []]));
  // The credentials each mode attaches: none for none clients, the session
  // jar for session clients, and for apiToken clients none on public
  // operations and the bearer token on token-mapped ones (section 15).
  const credentials = (operation, mode) => mode === 'session' ? 'session-cookies' : operation['x-filestor-execution'].modes[mode].credentials;
  // Discovery links: supported v2 operations whose relatedLegacy names the refused one.
  const relatedTo = (id, mode) => Object.entries(catalog).flatMap(([other, value]) => value['x-filestor-execution'].modes[mode].state === 'supported'
    ? (value['x-filestor-logical-action']?.relatedLegacy ?? []).filter((link) => link.operationId === id)
      .map((link) => ({ operationId: other, relationship: link.relationship, substitutable: false })) : [])
    .sort((a, b) => a.operationId < b.operationId ? -1 : 1);
  for (const [id, operation] of Object.entries(catalog)) for (const mode of modes) {
    if (operation['x-filestor-execution'].modes[mode].state === 'supported') {
      const decision = gate.decide(catalog, id, mode);
      assert.deepEqual({ ...decision, operation: undefined }, { operationId: id, operation: undefined, mode, credentials: credentials(operation, mode) });
      assert.equal(decision.operation, catalog[id]);
      supported[mode].push(id);
      counts[mode].supported = (counts[mode].supported ?? 0) + 1;
      continue;
    }
    const error = thrown(() => gate.decide(catalog, id, mode), FilestorUnsupportedError, 'UNSUPPORTED_AUTH_MODE');
    assert.equal(error.reason, operation['x-filestor-execution'].modes[mode].reason, `${id} ${mode}`);
    assert.equal(error.operationId, id); assert.equal(error.mode, mode); assert.equal(error.outcomeUnknown, false);
    assert.deepEqual(error.related, relatedTo(id, mode), `${id} ${mode}`);
    counts[mode][error.reason] = (counts[mode][error.reason] ?? 0) + 1;
  }
  assert.deepEqual(supported.none.filter((id) => !supported.apiToken.includes(id)), []);
  assert.equal(supported.apiToken.filter((id) => catalog[id]['x-filestor-execution'].modes.apiToken.credentials === 'api-token').length, 114);
  assert.deepEqual(Object.keys(catalog).filter((id) => !supported.session.includes(id)).sort(), ['account.organizationSlugs.check', 'account.organizations.create', 'account.organizations.leave', 'account.organizations.list', 'account.sessions.list', 'account.sessions.revoke', 'account.sessions.revokeAll', 'agents.enroll', 'apiToken.actionProof.cancel', 'apiToken.actionProof.get',
    'apiToken.owned.list', 'apiToken.owned.rename', 'apiToken.owned.revoke', 'apiToken.self.get', 'apiToken.self.revoke', 'invitation.startGoogle', 'organization.bound.delete', 'organization.bound.update',
    'organization.invitations.cancel', 'organization.invitations.create', 'signup.startGoogle']);
  // L1d (action-proof-token-mappings.md section 11): 188 operations per mode; SDK update 3.4: 187; SDK update PR 4: 190; PR 5: 192; PR 6: 196; PR 7: 197; Board I2a: 212; I2b: 222; I2c: 232; the ae37e8a re-pin: 227; custom states: 230. Team Context adds one read.
  assert.deepEqual(counts, {
    none: { supported: 25, 'principal-not-accepted': 190, 'session-transport-required': 13, 'browser-only': 2, infrastructure: 1 },
    session: { supported: 210, 'principal-not-accepted': 18, 'browser-only': 2, infrastructure: 1 },
    // Section 15: the 72 formerly release-gated token mappings are supported with api-token credentials (75 with SDK update PR 4, 78 with PR 5, 80 with PR 6, 95 with Board I2a, 105 with I2b, 115 with I2c, 110 after the ae37e8a re-pin, 114 with the custom-states layout operations).
    apiToken: { supported: 139, 'principal-not-accepted': 56, 'session-transport-required': 13,
      'api-token-proof-blocked': 20, 'browser-only': 2, infrastructure: 1 },
  });
});

test('unknown IDs are checked with typeof first and never retained', () => {
  let coerced = 0;
  const hostile = { toString() { coerced += 1; return 'system.health'; }, [Symbol.toPrimitive]() { coerced += 1; return 'system.health'; } };
  for (const id of [hostile, 1, null, undefined, Symbol('id'), ['system.health'], secret, 'toString', '__proto__', 'constructor', 'hasOwnProperty']) {
    const error = thrown(() => gate.decide(catalog, id, 'session'), FilestorUnsupportedError, 'UNKNOWN_OPERATION');
    assert.equal(error.operationId, null); assert.equal(error.reason, null);
    assert(!JSON.stringify(error).includes(secret));
  }
  assert.equal(coerced, 0);
  thrown(() => gate.decide(catalog, 'system.health', 'agent'), FilestorConfigError, 'INVALID_CONFIG');
});

const synthetic = (modesFor, extra = {}) => ({
  'legacy.read': { method: 'GET', path: '/legacy', 'x-filestor-execution': { version: 1, modes: modesFor('legacy') } },
  'v2.read': {
    method: 'GET', path: '/v2', 'x-filestor-execution': { version: 1, modes: modesFor('v2') },
    'x-filestor-logical-action': { relatedLegacy: [{ operationId: 'legacy.read', relationship: 'partial-projection', substitutable: false }] },
  },
  ...extra,
});
const unsupported = (reason) => ({ state: 'unsupported', reason });
const allModes = (entry) => ({ none: entry, session: entry, apiToken: entry });

test('a supported entry yields its credentials, and related counterparts are discovery links', () => {
  const ready = synthetic((name) => name === 'v2'
    ? { none: { state: 'supported', credentials: 'none' }, session: { state: 'supported', credentials: 'session-cookies' }, apiToken: { state: 'supported', credentials: 'none' } }
    : { none: unsupported('principal-not-accepted'), session: unsupported('runtime-pending'), apiToken: unsupported('api-token-release-gated') });
  assert.deepEqual(Object.keys(gate.decide(ready, 'v2.read', 'session')).sort(), ['credentials', 'mode', 'operation', 'operationId']);
  assert.equal(gate.decide(ready, 'v2.read', 'session').credentials, 'session-cookies');
  assert.equal(gate.decide(ready, 'v2.read', 'none').credentials, 'none');
  const error = thrown(() => gate.decide(ready, 'legacy.read', 'apiToken'), FilestorUnsupportedError);
  assert.equal(error.reason, 'api-token-release-gated');
  assert.deepEqual(error.related, [{ operationId: 'v2.read', relationship: 'partial-projection', substitutable: false }]);
  assert(Object.isFrozen(error.related) && Object.isFrozen(error.related[0]));
  // A counterpart that is not supported in the current mode is not listed.
  const pending = synthetic((name) => allModes(unsupported(name === 'v2' ? 'runtime-pending' : 'principal-not-accepted')));
  assert.deepEqual(thrown(() => gate.decide(pending, 'legacy.read', 'session'), FilestorUnsupportedError).related, []);
});

test('unknown metadata versions, misplaced credentials and malformed entries fail closed', () => {
  const supportedSession = { none: unsupported('principal-not-accepted'), session: { state: 'supported', credentials: 'session-cookies' }, apiToken: { state: 'supported', credentials: 'api-token' } };
  const base = { method: 'GET', path: '/x', 'x-filestor-execution': { version: 1, modes: supportedSession } };
  const decideOne = (operation, mode = 'session') => gate.decide({ 'x.op': operation }, 'x.op', mode);
  assert.equal(decideOne(base).credentials, 'session-cookies');
  assert.equal(decideOne({ ...base, 'x-filestor-proof': { version: 1, facts: [], branches: [] } }).credentials, 'session-cookies');
  for (const operation of [{ ...base, 'x-filestor-proof': { version: 2 } }, { ...base, 'x-filestor-execution': { version: 2, modes: supportedSession } },
    { ...base, 'x-filestor-execution': undefined }, { ...base, 'x-filestor-execution': { version: 1, modes: { ...supportedSession, session: { state: 'supported', credentials: 'api-token' } } } },
    { ...base, 'x-filestor-execution': { version: 1, modes: { ...supportedSession, session: { state: 'unsupported', reason: 'invented' } } } }]) {
    assert.equal(thrown(() => decideOne(operation), FilestorUnsupportedError).reason, 'runtime-pending');
  }
  // Section 15: an apiToken client attaches the bearer token for an api-token entry.
  assert.equal(decideOne(base, 'apiToken').credentials, 'api-token');
  // api-token credentials in another mode, or none credentials claimed in session mode, fail closed.
  assert.equal(thrown(() => decideOne({ ...base, 'x-filestor-execution': { version: 1, modes: { ...supportedSession, none: { state: 'supported', credentials: 'api-token' } } } }, 'none'), FilestorUnsupportedError).reason, 'runtime-pending');
  thrown(() => gate.decide({ 'x.op': 'not an operation' }, 'x.op', 'session'), FilestorUnsupportedError, 'UNKNOWN_OPERATION');
});

test('errors have fixed messages, allowlisted toJSON fields and no cause', () => {
  const config = new FilestorConfigError();
  const jar = new FilestorConfigError('COOKIE_JAR_FAILED', 'auth.getSession');
  const unsupportedError = new FilestorUnsupportedError('UNSUPPORTED_AUTH_MODE', 'files.listPage', 'none', 'principal-not-accepted');
  const issues = Array.from({ length: 25 }, (_, index) => ({ location: 'body', pointer: '/path', keyword: 'type', value: secret + index }));
  const validation = new FilestorValidationError('files.delete', issues);
  for (const error of [config, jar, unsupportedError, validation]) {
    assert(error instanceof FilestorError && error instanceof Error);
    assert(!Object.hasOwn(error, 'cause'));
    assert.equal(error.outcomeUnknown, false);
    for (const value of Object.values(error.toJSON())) assert(value === null || ['string', 'number', 'boolean'].includes(typeof value) || Object.isFrozen(value));
  }
  assert.deepEqual(config.toJSON(), { name: 'FilestorConfigError', code: 'INVALID_CONFIG', message: 'Invalid Filestor client configuration', operationId: null, outcomeUnknown: false });
  assert.equal(jar.code, 'COOKIE_JAR_FAILED'); assert.equal(jar.message, 'The configured cookie jar failed');
  assert.deepEqual(Object.keys(unsupportedError.toJSON()).sort(), ['code', 'message', 'mode', 'name', 'operationId', 'outcomeUnknown', 'reason', 'related']);
  assert.equal(validation.issues.length, 20);
  assert.deepEqual(validation.issues[0], { location: 'body', pointer: '/path', keyword: 'type' });
  assert(Object.isFrozen(validation.issues) && Object.isFrozen(validation.issues[0]));
  assert(!JSON.stringify(validation).includes(secret));
  assert.equal(validation.message, 'Invalid Filestor operation input');
  assert.equal(new FilestorUnsupportedError('UNKNOWN_OPERATION', secret, 'none', 'runtime-pending').operationId, null);
});

test('pointer projection keeps only declared names and escapes them', () => {
  const names = new Set(['a/b', 'c~d', 'items']);
  assert.equal(errors.truncatedPointer(['a/b', 'c~d', secret], names), '/a~1b/c~0d');
  assert.equal(errors.truncatedPointer(['items', '0', 'items'], names), '/items');
  assert.equal(errors.truncatedPointer([secret, 'items'], names), '');
  assert.deepEqual(errors.pointerTokens('/a~1b/c~0d/0'), ['a/b', 'c~d', '0']);
  assert.deepEqual(errors.pointerTokens(''), []);
});
