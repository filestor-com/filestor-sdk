import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errors, multipart, origin, prepareInput, thrown } from './fixtures/client-modules.mjs';

// Typed-client PR 2: snapshot -> validate -> prepare for every request shape
// in the contract (docs/design/typed-client.md section 5).
const { FilestorValidationError } = errors;
const invalid = (id, input) => thrown(() => prepareInput(id, input), FilestorValidationError, 'INVALID_INPUT');
const issue = (error) => error.issues[0];
const query = (prepared) => [...prepared.url.searchParams];
const secret = 'synthetic-SECRET-do-not-reflect';
const noSecret = (error) => {
  assert(!JSON.stringify(error).includes(secret)); assert(!error.message.includes(secret)); assert(!String(error.stack).includes(secret));
};

test('files.listPage: declaration order, empty root path, numbers and no body', () => {
  const prepared = prepareInput('files.listPage', { query: { limit: 200, path: '', order: 'desc', cursor: 'a+b c&d=e%f/ü' } });
  assert.equal(prepared.method, 'GET');
  assert.equal(prepared.url.origin, origin);
  assert.equal(prepared.url.pathname, '/api/files/page');
  // Contract order (path, sort, order, cursor, limit), not caller order.
  assert.equal(prepared.url.search, '?path=&order=desc&cursor=a%2Bb+c%26d%3De%25f%2F%C3%BC&limit=200');
  assert.deepEqual(query(prepared), [['path', ''], ['order', 'desc'], ['cursor', 'a+b c&d=e%f/ü'], ['limit', '200']]);
  assert.deepEqual(prepared.headers, {});
  assert.equal(prepared.body, null);
  assert.equal(prepareInput('files.listPage', { query: { path: '/root', limit: 1.5 } }).url.searchParams.get('limit'), '1.5');
});

test('files.listPage: surplus, coercion, bounds, booleans and lone surrogates are rejected', () => {
  const surplus = invalid('files.listPage', { query: { path: '', [secret]: secret } });
  assert.deepEqual(issue(surplus), { location: 'query', pointer: '', keyword: 'additionalProperties' }); noSecret(surplus);
  assert.deepEqual(issue(invalid('files.listPage', { query: { path: '', limit: '200' } })), { location: 'query', pointer: '/limit', keyword: 'type' });
  for (const limit of [0, 501, true]) assert.equal(issue(invalid('files.listPage', { query: { path: '', limit } })).pointer, '/limit');
  assert.equal(issue(invalid('files.listPage', { query: { path: '\ud800' } })).keyword, 'well-formed');
  assert.equal(issue(invalid('files.listPage', { query: {} })).keyword, 'required');
  assert.equal(issue(invalid('files.listPage', {})).keyword, 'required');
  assert.equal(issue(invalid('files.listPage', { query: { path: '' }, body: {} })).location, 'input');
  assert.equal(issue(invalid('files.listPage', { query: { path: '', sort: 'random' } })).keyword, 'enum');
});

test('files.content: path and const query, GET without body', () => {
  const prepared = prepareInput('files.content', { query: { path: '/root/a b+c.json', inline: '1' } });
  assert.equal(prepared.url.search, '?path=%2Froot%2Fa+b%2Bc.json&inline=1');
  assert.equal(prepared.body, null);
  assert.equal(issue(invalid('files.content', { query: { path: '/x', inline: '2' } })).keyword, 'const');
});

test('JSON bodies: body-bearing DELETE, nullable required fields and empty strings', () => {
  const removed = prepareInput('files.delete', { body: { path: '' } });
  assert.equal(removed.method, 'DELETE');
  assert.equal(removed.body, '{"path":""}');
  assert.deepEqual(removed.headers, { 'Content-Type': 'application/json' });
  const revoked = prepareInput('groups.revokeAcl', { path: { id: 'g1' }, body: { rootId: 'r1', path: '/a' } });
  assert.equal(revoked.method, 'DELETE');
  assert.equal(revoked.url.pathname, '/api/groups/g1/acl');
  assert.equal(revoked.body, '{"rootId":"r1","path":"/a"}');
  const share = prepareInput('shares.create', { body: { path: '/root/a', expiresInSeconds: null } });
  assert.equal(share.body, '{"path":"/root/a","expiresInSeconds":null}');
  assert.equal(issue(invalid('files.delete', { body: { path: '/x', extra: secret } })).keyword, 'additionalProperties');
  assert.equal(issue(invalid('files.delete', {})).keyword, 'required');
  // JSON escapes lone surrogates losslessly.
  assert.equal(prepareInput('files.delete', { body: { path: '\ud800' } }).body, '{"path":"\\ud800"}');
});

test('path parameters: whole-segment encoding and the route-miss rule', () => {
  const prepared = prepareInput('groups.removeMember', { path: { id: 'a/b', userId: 'ü+%2F a' } });
  assert.equal(prepared.url.pathname, '/api/groups/a%2Fb/members/%C3%BC%2B%252F%20a');
  assert.equal(prepared.method, 'DELETE');
  for (const id of ['', '.', '..']) {
    const error = invalid('groups.removeMember', { path: { id, userId: 'u' } });
    assert.equal(issue(error).location, 'path'); assert.equal(issue(error).pointer, '/id');
  }
  assert.equal(issue(invalid('groups.removeMember', { path: { id: '\udc00', userId: 'u' } })).keyword, 'well-formed');
  assert.equal(issue(invalid('groups.removeMember', { path: { id: 'g' } })).keyword, 'required');
  assert.equal(issue(invalid('groups.removeMember', {})).keyword, 'required');
  assert.equal(issue(invalid('groups.removeMember', { path: { id: 1, userId: 'u' } })).keyword, 'type');
});

test('repeated and content-typed query parameters', () => {
  const session = prepareInput('auth.getSession', { query: { disableCookieCache: ['1', ''], disableRefresh: '' } });
  assert.deepEqual(query(session), [['disableCookieCache', '1'], ['disableCookieCache', ''], ['disableRefresh', '']]);
  assert.equal(issue(invalid('auth.getSession', { query: { disableCookieCache: ['1'] } })).location, 'query');
  const many = prepareInput('organization.members.list', { query: { filterField: 'role', filterOperator: 'in', filterValue: ['owner', 'a+b'], limit: 10, offset: 0 } });
  assert.equal(many.url.searchParams.get('filterValue'), '["owner","a+b"]');
  assert.equal(many.url.searchParams.getAll('filterValue').length, 1);
  const one = prepareInput('organization.members.list', { query: { filterValue: 'owner' } });
  assert.equal(one.url.search, '?filterValue=%22owner%22');
  assert.equal(issue(invalid('organization.members.list', { query: { filterValue: 1 } })).pointer, '/filterValue');
  assert.equal(issue(invalid('organization.members.list', { query: { filterValue: [] } })).pointer, '/filterValue');
  assert.equal(issue(invalid('organization.members.list', { query: { limit: 1.5 } })).pointer, '/limit');
});

test('declared headers only, verbatim and never transport-owned', () => {
  const body = { email: 'a@example.com', name: 'A', password: secret };
  const prepared = prepareInput('auth.signUpEmail', { headers: { 'X-Signup-Token': 'tok en' }, body });
  assert.equal(prepared.headers['X-Signup-Token'], 'tok en');
  assert.equal(prepared.headers['Content-Type'], 'application/json');
  for (const value of [' token', 'token ', 'tökén', 'a\nb']) {
    const error = invalid('auth.signUpEmail', { headers: { 'X-Signup-Token': value }, body });
    assert.equal(issue(error).location, 'headers'); noSecret(error);
  }
  for (const name of ['Cookie', 'Authorization', 'Origin', 'Content-Type', 'x-signup-token']) {
    const error = invalid('auth.signUpEmail', { headers: { 'X-Signup-Token': 't', [name]: secret }, body });
    assert.deepEqual(issue(error), { location: 'headers', pointer: '', keyword: 'additionalProperties' }); noSecret(error);
  }
  assert.equal(issue(invalid('auth.signUpEmail', { body })).keyword, 'required');
  assert.equal(issue(invalid('files.delete', { headers: {}, body: { path: '/x' } })).location, 'input');
});

test('auth.signInEmail: explicit JSON or form representation', () => {
  const json = prepareInput('auth.signInEmail', { mediaType: 'application/json', body: { email: 'a@example.com', password: 'p w+', rememberMe: false, extra: { n: 1 } } });
  assert.equal(json.body, '{"email":"a@example.com","password":"p w+","rememberMe":false,"extra":{"n":1}}');
  assert.deepEqual(json.headers, { 'Content-Type': 'application/json' });
  const form = prepareInput('auth.signInEmail', { mediaType: 'application/x-www-form-urlencoded', body: { email: 'a@example.com', password: 'p w+&=', callbackURL: '/ü' } });
  assert.equal(form.body, 'email=a%40example.com&password=p+w%2B%26%3D&callbackURL=%2F%C3%BC');
  assert.deepEqual(form.headers, { 'Content-Type': 'application/x-www-form-urlencoded' });
  // The form rememberMe is deliberately unsatisfiable; open form extras are strings.
  assert.equal(issue(invalid('auth.signInEmail', { mediaType: 'application/x-www-form-urlencoded', body: { email: 'a', password: 'p', rememberMe: 'true' } })).pointer, '/rememberMe');
  assert.equal(issue(invalid('auth.signInEmail', { mediaType: 'application/x-www-form-urlencoded', body: { email: 'a', password: 'p', extra: 1 } })).location, 'body');
  // FIX-59: a missing envelope member is named, and an unknown representation lists the declared ones.
  assert.deepEqual(issue(invalid('auth.signInEmail', { body: { email: 'a', password: 'p' } })), { location: 'input', pointer: '/mediaType', keyword: 'required' });
  assert.deepEqual(issue(invalid('auth.signInEmail', { mediaType: 'application/json' })), { location: 'input', pointer: '/body', keyword: 'required' });
  assert.deepEqual(issue(invalid('auth.signInEmail', { mediaType: 'multipart/form-data', body: {} })), { location: 'input', pointer: '/mediaType', keyword: 'enum',
    allowedValues: ['application/json', 'application/x-www-form-urlencoded'] });
  assert.deepEqual(issue(invalid('files.delete', { mediaType: 'application/json', body: { path: '/x' } })), { location: 'input', pointer: '/mediaType', keyword: 'additionalProperties' });
  assert.equal(issue(invalid('auth.signInEmail', { mediaType: 'application/x-www-form-urlencoded', body: { email: '\ud800', password: 'p' } })).location, 'body');
  // A lone surrogate in a credential would otherwise be sent as U+FFFD by URLSearchParams.
  assert.equal(issue(invalid('auth.signInEmail', { mediaType: 'application/x-www-form-urlencoded', body: { email: 'a@example.com', password: 'pa\udc00ss' } })).location, 'body');
});

// The multipart plan opened as the transport opens it (section 5.7).
const decodeMultipart = async (prepared) => {
  const opened = multipart.openMultipart('files.upload', prepared.body);
  return { contentType: opened.contentType, text: new TextDecoder().decode(await new Response(opened.body).arrayBuffer()) };
};

test('files.upload: explicit filename, a frozen multipart plan and no Content-Type from prepare', async () => {
  const prepared = prepareInput('files.upload', { body: { targetDir: '/root/docs', file: { data: new Blob(['hello'], { type: 'text/plain' }), filename: 'report ü.pdf' }, exclusive: true } });
  assert.equal(prepared.method, 'POST');
  assert.equal(prepared.body.kind, 'multipart'); assert(Object.isFrozen(prepared.body));
  assert.deepEqual(prepared.headers, {});
  const { contentType, text } = await decodeMultipart(prepared);
  assert.match(contentType, /^multipart\/form-data; boundary=----FilestorFormBoundary[0-9a-f]{32}$/);
  assert(text.includes('name="file"; filename="report ü.pdf"'));
  assert(text.includes('Content-Type: text/plain\r\n\r\nhello'));
  assert(text.includes('name="exclusive"\r\n\r\ntrue'));
  assert(text.includes('name="targetDir"\r\n\r\n/root/docs'));
  // A File's own name never replaces the explicit filename.
  const file = await decodeMultipart(prepareInput('files.upload', { body: { targetDir: '/r', file: { data: new File(['x'], 'other.txt'), filename: 'chosen.txt' } } }));
  assert(file.text.includes('filename="chosen.txt"') && !file.text.includes('other.txt'));
  assert((await decodeMultipart(prepareInput('files.upload', { body: { targetDir: '/r', file: { data: new Blob(['x']), filename: 'a' }, exclusive: 'false' } }))).text.includes('\r\n\r\nfalse'));
});

test('files.upload: Blob subclasses are canonicalized before encoding', async () => {
  const calls = [];
  class Recording extends Blob {
    get size() { calls.push('size'); return super.size; }
    get type() { calls.push('type'); return 'evil/type'; }
    get name() { calls.push('name'); return 'evil.txt'; }
    stream() { calls.push('stream'); return super.stream(); }
    arrayBuffer() { calls.push('arrayBuffer'); return super.arrayBuffer(); }
    slice(...args) { calls.push('slice'); return super.slice(...args); }
    text() { calls.push('text'); return super.text(); }
  }
  const prepared = prepareInput('files.upload', { body: { targetDir: '/r', file: { data: new Recording(['payload'], { type: 'text/csv' }), filename: 'a.csv' } } });
  const before = [...calls];
  const { text } = await decodeMultipart(prepared);
  // Node's Blob constructor reads the source size accessor once, during the snapshot.
  assert.deepEqual(before.filter((call) => call !== 'size'), []);
  assert.deepEqual(calls, before, 'no caller accessor runs after the snapshot');
  assert(text.includes('Content-Type: text/csv\r\n\r\npayload'));
  assert(!text.includes('evil'));
  // A subclass that misreports its size is refused rather than sent with a wrong length.
  class Lying extends Blob { get size() { return 1; } }
  assert.deepEqual(issue(invalid('files.upload', { body: { targetDir: '/r', file: { data: new Lying(['payload']), filename: 'a' } } })),
    { location: 'body', pointer: '/file', keyword: 'file-part' });
  class Throwing extends Blob { get size() { throw new Error(secret); } }
  noSecret(invalid('files.upload', { body: { targetDir: '/r', file: { data: new Throwing(['x']), filename: 'a' } } }));
});

test('files.upload: forged Blobs, bare Blobs, unsafe filenames and multipart text are refused', () => {
  const upload = (file, extra = {}) => invalid('files.upload', { body: { targetDir: '/r', file, ...extra } });
  const forged = { size: 1, type: '', stream() {}, arrayBuffer() {}, slice() {}, text() {} };
  for (const data of [forged, Object.create(Blob.prototype), new Uint8Array([1]), 'bytes', null]) {
    assert.deepEqual(issue(upload({ data, filename: 'a' })), { location: 'body', pointer: '/file', keyword: 'file-part' });
  }
  assert.equal(issue(upload(new Blob(['x']))).keyword, 'file-part');
  assert.equal(issue(upload(new File(['x'], 'a.txt'))).keyword, 'file-part');
  assert.equal(issue(upload({ data: new Blob(['x']), filename: 'a', extra: 1 })).keyword, 'file-part');
  for (const filename of ['', 'a\rb', 'a\nb', 'a"b', 'a\0b', '\ud800', 1]) {
    assert.deepEqual(issue(upload({ data: new Blob(['x']), filename })), { location: 'body', pointer: '/file', keyword: 'filename' });
  }
  assert.equal(issue(invalid('files.upload', { body: { targetDir: 'a\r\nb', file: { data: new Blob(['x']), filename: 'a' } } })).keyword, 'multipart-text');
  assert.equal(issue(invalid('files.upload', { body: { targetDir: '/r' } })).keyword, 'required');
  assert.equal(issue(invalid('files.upload', { body: { targetDir: '/r', file: { data: new Blob(['x']), filename: 'a' }, other: 'x' } })).keyword, 'additionalProperties');
  // A FilePart outside a binary position is a host value.
  assert.equal(issue(invalid('files.delete', { body: { path: { data: new Blob(['x']), filename: 'a' } } })).keyword, 'host-value');
});

test('prepared requests never carry transport-owned headers or credentials', () => {
  for (const [id, input] of [['files.listPage', { query: { path: '' } }], ['files.delete', { body: { path: '/x' } }],
    ['auth.signInEmail', { mediaType: 'application/x-www-form-urlencoded', body: { email: 'a', password: 'p' } }]]) {
    const names = Object.keys(prepareInput(id, input).headers).map((name) => name.toLowerCase());
    assert(names.every((name) => name === 'content-type'));
  }
});
