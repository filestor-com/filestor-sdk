import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cookies, errors } from './fixtures/client-modules.mjs';
import { secret } from './fixtures/client-wire.mjs';

// Typed-client PR 4 (docs/design/typed-client.md section 4.2): the memory
// cookie jar's RFC 6265 storage model, ordering, bounds, origin binding,
// options and guarded clock, exercised directly.
const { createMemoryCookieJar, cookieDate, cookieStringValid } = cookies;
const { FilestorConfigError } = errors;
const site = 'https://app.filestor.example';
const at = (path = '/', origin = site) => new URL(origin + path);

/** A jar on a controllable clock, starting at 2026-10-03T00:00:00Z. */
function clocked(options = {}) {
  const clock = { time: Date.parse('2026-10-03T00:00:00Z') };
  const jar = createMemoryCookieJar({ now: () => clock.time, ...options });
  const apply = (lines, path = '/', origin = site) => jar.applySetCookie(at(path, origin), [lines].flat(), 0);
  const header = (path = '/', origin = site) => jar.cookieHeader(at(path, origin), 0);
  return { jar, clock, apply, header };
}

test('cookies are host-only by default and Domain is accepted only when the host domain-matches it', () => {
  const origin = 'https://app.filestor.example';
  const { apply, header } = clocked();
  apply(['host=1', 'parent=2; Domain=filestor.example', 'dotted=3; Domain=.FILESTOR.example', 'self=4; Domain=app.filestor.example',
    'other=5; Domain=other.example', 'child=6; Domain=deep.app.filestor.example', 'suffix=7; Domain=tor.example', 'empty=8; Domain='], '/', origin);
  assert.equal(header('/', origin), 'host=1; parent=2; dotted=3; self=4; empty=8');
  // A memory jar serves one origin, so domain cookies return to that host only.
  const sub = clocked();
  sub.apply('host=1', '/', 'https://sub.app.filestor.example');
  assert.equal(sub.header('/', 'https://app.filestor.example'), undefined);
});

test('IP hosts are always host-only', () => {
  const origin = 'http://127.0.0.1:3000';
  const { apply, header } = clocked();
  apply(['plain=1', 'same=2; Domain=127.0.0.1', 'other=3; Domain=0.0.1', 'name=4; Domain=localhost'], '/', origin);
  assert.equal(header('/', origin), 'plain=1; same=2');
  const v6 = clocked();
  v6.apply(['plain=1', 'other=2; Domain=::1'], '/', 'http://[::1]:8080');
  assert.equal(v6.header('/', 'http://[::1]:8080'), 'plain=1');
});

test('default-path and path-match follow RFC 6265 section 5.1.4', () => {
  const { apply, header } = clocked();
  apply('deflt=1', '/api/auth/sign-in/email');
  apply(['root=2; Path=/', 'rel=3; Path=relative', 'blank=4; Path=', 'exact=5; Path=/api/files'], '/x/y');
  // default-path of /api/auth/sign-in/email is /api/auth/sign-in; a relative
  // or empty Path means the default path of /x/y, which is /x.
  assert.equal(header('/api/auth/sign-in'), 'deflt=1; root=2');
  assert.equal(header('/api/auth/sign-in/other'), 'deflt=1; root=2');
  assert.equal(header('/api/auth/sign-inx'), 'root=2');
  assert.equal(header('/x'), 'rel=3; blank=4; root=2');
  assert.equal(header('/api/files/content'), 'exact=5; root=2');
  assert.equal(header('/api/filesystem'), 'root=2');
  const single = clocked();
  single.apply('top=1', '/login');
  assert.equal(single.header('/'), 'top=1');
});

test('Cookie order is longer path first, then earlier creation, and replacement keeps creation time', () => {
  const { apply, header } = clocked();
  apply(['sid=root; Path=/', 'a=1; Path=/', 'sid=specific; Path=/api/auth', 'b=2; Path=/']);
  assert.equal(header('/api/auth/get-session'), 'sid=specific; sid=root; a=1; b=2');
  // Rotating `a` keeps its original creation position.
  apply('a=rotated; Path=/');
  assert.equal(header('/api/auth/get-session'), 'sid=specific; sid=root; a=rotated; b=2');
  // Deleting and recreating moves it last.
  apply(['a=; Max-Age=0; Path=/', 'a=new; Path=/']);
  assert.equal(header('/'), 'sid=root; b=2; a=new');
});

test('Secure cookies are stored and sent over https only', () => {
  const secure = clocked();
  secure.apply(['s=1; Secure', 'p=2']);
  assert.equal(secure.header(), 's=1; p=2');
  const plain = clocked();
  plain.apply(['s=1; Secure', 'p=2'], '/', 'http://localhost:3000');
  assert.equal(plain.header('/', 'http://localhost:3000'), 'p=2');
});

test('the __Secure- and __Host- prefixes are enforced case-insensitively', () => {
  const { apply, header } = clocked();
  apply(['__Secure-a=1', '__secure-b=2; Path=/', '__Secure-c=3; Secure', '__Host-d=4; Secure; Path=/', '__Host-e=5; Secure',
    '__Host-f=6; Secure; Path=/; Domain=app.filestor.example', '__Host-g=7; Path=/', '__HOST-h=8; Secure; Path=/sub', '__host-i=9; Secure; Path=/']);
  assert.equal(header(), '__Secure-c=3; __Host-d=4; __host-i=9');
  const plain = clocked();
  plain.apply('__Secure-a=1; Secure', '/', 'http://localhost:3000');
  assert.equal(plain.header('/', 'http://localhost:3000'), undefined);
});

test('Max-Age takes precedence over Expires; zero, negative or past values delete', () => {
  const { apply, header, clock } = clocked();
  apply(['a=1; Max-Age=60', 'b=2; Expires=Sat, 03 Oct 2026 00:01:00 GMT', 'c=3', 'd=4; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'e=5; Expires=Sat, 03 Oct 2026 00:01:00 GMT; Max-Age=0', 'f=6; Max-Age=-5', 'g=7; Expires=Fri, 02 Oct 2026 23:59:59 GMT', 'h=8; Max-Age=1x']);
  assert.equal(header(), 'a=1; b=2; c=3; d=4; h=8');
  clock.time += 59_999;
  assert.equal(header(), 'a=1; b=2; c=3; d=4; h=8');
  clock.time += 1;
  assert.equal(header(), 'c=3; h=8', 'expiry is reached at exactly the deadline');
  for (const deletion of ['c=gone; Max-Age=0', 'h=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT']) apply(deletion);
  assert.equal(header(), undefined);
  // Deletion matches name, domain and path exactly.
  apply(['x=1; Path=/a', 'x=2; Path=/']);
  apply('x=; Max-Age=0; Path=/a');
  assert.equal(header('/a'), 'x=2');
  // A huge Max-Age stays finite and persistent.
  apply('far=1; Max-Age=99999999999999999999');
  clock.time += 1e12;
  assert.equal(header(), 'x=2; far=1');
});

test('Expires must match the RFC 6265 cookie-date grammar and ranges before it is parsed', () => {
  const ms = (text) => cookieDate(text);
  const utc = (text) => Date.parse(text);
  // Accepted cookie-date forms, including the obsolete HTTP-date forms and
  // two-digit years (70-99 -> 19xx, 0-69 -> 20xx).
  assert.equal(ms('Wed, 21 Oct 2015 07:28:00 GMT'), utc('2015-10-21T07:28:00Z'));
  assert.equal(ms('Sunday, 06-Nov-94 08:49:37 GMT'), utc('1994-11-06T08:49:37Z'));
  assert.equal(ms('Sun Nov  6 08:49:37 1994'), utc('1994-11-06T08:49:37Z'));
  assert.equal(ms('06 Nov 69 8:9:7'), utc('2069-11-06T08:09:07Z'));
  assert.equal(ms('6 nov 70 08:09:07'), utc('1970-11-06T08:09:07Z'));
  assert.equal(ms('Thu, 29 Feb 2024 23:59:59 GMT'), utc('2024-02-29T23:59:59Z'));
  assert.equal(ms('Mon, 01 Jan 1601 00:00:00 GMT'), utc('1601-01-01T00:00:00Z'));
  assert.equal(ms('Fri, 31 Dec 9999 23:59:59 GMT'), utc('9999-12-31T23:59:59Z'));
  assert.equal(ms('Sat, 03-Oct-2026 00:00:00 UTC'), utc('2026-10-03T00:00:00Z'));
  // JavaScript-parseable values that are not cookie-dates are ignored.
  for (const text of ['2026-10-03', '2026-10-03T12:00:00Z', '2026-10-03T12:00:00.000+02:00', '1970-01-01', '10/03/2026', 'October 3, 2026',
    'Sat Oct 03 2026', '1791078400000', 'Sat, 03 Oct 2026', 'Sat, 03 Oct 2026 GMT', 'tomorrow', '']) {
    assert.ok(Number.isFinite(Date.parse(text)) || ['tomorrow', '', '1791078400000'].includes(text), `probe ${text}`);
    assert.equal(ms(text), undefined, text);
  }
  // Semantic range checks: day 1-31 and real calendar days, year >= 1601,
  // hour <= 23, minute and second <= 59.
  for (const text of ['Sat, 00 Oct 2026 00:00:00 GMT', 'Sat, 32 Oct 2026 00:00:00 GMT', 'Thu, 31 Apr 2026 00:00:00 GMT', 'Sun, 29 Feb 2026 00:00:00 GMT',
    'Mon, 29 Feb 1900 00:00:00 GMT', 'Sat, 31 Dec 1600 23:59:59 GMT', 'Sat, 03 Oct 2026 24:00:00 GMT', 'Sat, 03 Oct 2026 23:60:00 GMT',
    'Sat, 03 Oct 2026 23:59:60 GMT', 'Sat, 03 Oct 100 00:00:00 GMT', 'Sat, 03 Oct 12345 00:00:00 GMT', 'Sat, 003 Oct 2026 00:00:00 GMT',
    'Sat, 03 Oct 2026 123:00:00 GMT', 'Sat, 03 Foo 2026 00:00:00 GMT']) {
    assert.equal(ms(text), undefined, text);
  }
});

test('an Expires value that is not a cookie-date is ignored as an attribute, not as a cookie', () => {
  const { apply, header, clock } = clocked();
  // A past-looking ISO date neither deletes an existing cookie nor drops the new one.
  apply(['sid=1', 'keep=1']);
  apply(['sid=2; Expires=1970-01-01', 'iso=3; Expires=2026-10-03T00:00:00Z', 'day=4; Expires=2026-10-03', 'keep=5; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
  assert.equal(header(), 'sid=2; iso=3; day=4');
  // They are session cookies: no clock advance expires them.
  clock.time += 10 * 365 * 24 * 3600 * 1000;
  assert.equal(header(), 'sid=2; iso=3; day=4');
  // A later valid Expires still applies; an invalid later one does not override it.
  apply('later=6; Expires=Fri, 31 Dec 9999 23:59:59 GMT; Expires=2000-01-01');
  assert.match(header(), /later=6/);
  apply('later=; Expires=2999-01-01; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  assert.doesNotMatch(header(), /later/);
});

test('malformed lines are ignored and never throw', () => {
  const { apply, header, jar } = clocked();
  apply(['', 'novalue', '=anonymous', ' =x', 'bad name=1', 'bad,name=1', 'name=has space', 'name="unterminated', 'name=a;b',
    'ctl=1\u0001', 'nul=1\u0000', 'lf=1\n', 'wide=Ā', 'quote=a"b', 'comma=a,b', 'semié=1', 'back=a\\b', 7, null, { toString() { return 'x=1'; } }]);
  assert.equal(header(), 'name=a');
  // Surrounding whitespace is trimmed; quoted values are kept verbatim.
  apply([' trimmed = v ;Path=/', 'quoted="v"', 'tab=\tv\t', 'eq=a=b==']);
  assert.equal(header(), 'name=a; trimmed=v; quoted="v"; tab=v; eq=a=b==');
  assert.doesNotThrow(() => jar.applySetCookie(at(), 'x=1', 0));
  assert.doesNotThrow(() => jar.applySetCookie(at(), [secret], 0));
  assert.doesNotThrow(() => jar.applySetCookie('not a url', ['x=1'], 0));
  assert.doesNotThrow(() => jar.applySetCookie(at('/', 'ftp://app.filestor.example'), ['x=1'], 0));
  assert.equal(jar.cookieHeader('not a url', 0), undefined);
  assert(cookieStringValid(header()));
});

test('line, name+value and jar bounds ignore the excess', () => {
  const { apply, header } = clocked({ maxCookies: 3 });
  const long = 'x'.repeat(4096 - 2);
  apply([`ok=${long}`, `big=${long}`, `line=1; Path=/${'p'.repeat(8192)}`]);
  assert.equal(header(), `ok=${long}`);
  apply(['a=1', 'b=2', 'c=3']);
  assert.equal(header(), `ok=${long}; a=1; b=2`, 'a full jar ignores new cookies');
  apply('a=replaced');
  assert.equal(header(), `ok=${long}; a=replaced; b=2`, 'replacement is not a new cookie');
  apply(['ok=; Max-Age=0', 'c=3']);
  assert.equal(header(), 'a=replaced; b=2; c=3');
  // Expired cookies free their slots.
  const small = clocked({ maxCookies: 1 });
  small.apply('a=1; Max-Age=1');
  small.clock.time += 1000;
  small.apply('b=2');
  assert.equal(small.header(), 'b=2');
});

test('a memory jar binds to the first origin it is used with and refuses others', () => {
  const { jar, apply, header } = clocked();
  jar.set('first=1; Path=/', site + '/anything');
  apply('second=2', '/', 'https://other.example');
  assert.equal(header('/', 'https://other.example'), undefined);
  assert.equal(header(), 'first=1');
  jar.set('third=3', new URL('https://other.example/'));
  jar.set('fourth=4', at('/'));
  jar.set('not-a-line', site);
  assert.equal(header(), 'first=1; fourth=4');
  jar.clear();
  assert.equal(header(), undefined);
  jar.set('again=1', 'https://other.example/');
  assert.equal(header('/', 'https://other.example'), undefined, 'clear keeps the origin binding');
  assert(Object.isFrozen(jar));
  assert.deepEqual(Object.keys(jar).sort(), ['applySetCookie', 'clear', 'cookieHeader', 'set']);
});

test('jar options are a closed own-property record', () => {
  for (const options of [{ maxCookies: 1 }, { maxCookies: 512 }, { now: () => 1 }, Object.create(null), {}]) createMemoryCookieJar(options);
  createMemoryCookieJar();
  let read = 0;
  const accessor = {}; Object.defineProperty(accessor, 'maxCookies', { enumerable: true, get() { read += 1; return 1; } });
  for (const options of [null, 1, 'x', [], { maxCookies: 0 }, { maxCookies: 513 }, { maxCookies: 1.5 }, { maxCookies: '2' }, { now: 1 },
    { now: undefined }, { maxCookies: undefined }, { extra: secret }, accessor, Object.create({ maxCookies: 1 }), new (class Options {})()]) {
    assert.throws(() => createMemoryCookieJar(options), (error) => error instanceof FilestorConfigError && error.code === 'INVALID_CONFIG'
      && !JSON.stringify(error).includes(secret));
  }
  assert.equal(read, 0);
});

test('a failing clock stores and sends nothing and never observes a returned promise', () => {
  let thenReads = 0;
  const thenable = {}; Object.defineProperty(thenable, 'then', { get() { thenReads += 1; return () => {}; } });
  const rejected = Promise.reject(new Error(secret)); rejected.catch(() => {});
  for (const failure of [() => { throw new Error(secret); }, () => Number.NaN, () => Infinity, () => '1', () => thenable, () => rejected, () => undefined, () => 1n]) {
    let fail = false;
    const jar = createMemoryCookieJar({ now: () => (fail ? failure() : 0) });
    jar.applySetCookie(at(), ['kept=1'], 0);
    fail = true;
    for (const run of [() => jar.cookieHeader(at(), 0), () => jar.applySetCookie(at(), ['new=1'], 0), () => jar.set('new=1', site)]) {
      assert.throws(run, (error) => error instanceof FilestorConfigError && error.code === 'COOKIE_JAR_FAILED' && !JSON.stringify(error).includes(secret)
        && !error.message.includes(secret));
    }
    fail = false;
    assert.equal(jar.cookieHeader(at(), 0), 'kept=1');
  }
  assert.equal(thenReads, 0);
});

test('cookie-string syntax for jar output', () => {
  for (const value of ['a=1', 'a=1; b=2', 'a=', 'a="q"', 'better-auth.session_token=abc.def+/=', '__Secure-x=1; y=2']) assert(cookieStringValid(value), value);
  for (const value of ['', 'a', '=1', 'a=1;b=2', 'a=1;  b=2', 'a=1; ', ' a=1', 'a=1\r\nX: y', 'a=1\u0000', 'a=b c', 'a=b,c', 'a="b', 'a b=1',
    'a=1; b', `a=${'x'.repeat(8191)}`]) assert(!cookieStringValid(value), value.slice(0, 40));
  assert(cookieStringValid(`a=${'x'.repeat(8190)}`), 'exactly 8 KiB is admitted');
});
