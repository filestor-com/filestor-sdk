/**
 * The session-mode memory cookie jar (docs/design/typed-client.md section
 * 4.2). It implements the RFC 6265 storage model for one origin: host-only
 * cookies by default, `Domain` only when the request host domain-matches it,
 * default-path and path-match, `Secure` over `https:` only, the `__Secure-`
 * and `__Host-` prefixes, `Max-Age` before `Expires` (a cookie-date checked
 * against the section 5.1.1 grammar before it is parsed), and the section 5.4
 * `Cookie` order. Malformed or oversized lines are ignored, as user agents
 * ignore them; apart from a failing caller clock the jar never throws.
 *
 * The jar has no export or import and no notion of a logged-in principal: it
 * never inspects cookie names to infer one.
 */
import { FilestorConfigError } from './errors.js';
import { configRecord } from './snapshot.js';

/** A caller-supplied cookie jar. Callbacks must be synchronous: a returned
 * promise is a failure. They receive a fresh copy of the request URL. */
export interface CookieJar {
  cookieHeader(url: URL, now: number): string | undefined;
  applySetCookie(url: URL, setCookieLines: readonly string[], now: number): void;
}

/** The SDK's in-memory jar, bound to the first origin it is used with. */
export interface MemoryCookieJar extends CookieJar {
  /** Applies one operator-supplied Set-Cookie line, with exactly the checks
   * a response line gets. */
  set(line: string, url: URL | string): void;
  /** Removes every cookie. The origin binding is kept. */
  clear(): void;
}

export interface MemoryCookieJarOptions {
  /** Clock in milliseconds since the epoch; `Date.now()` by default. */
  readonly now?: () => number;
  /** At most this many cookies are kept, 1 to 512; 64 by default. */
  readonly maxCookies?: number;
}

interface StoredCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly hostOnly: boolean;
  readonly path: string;
  readonly secure: boolean;
  /** Expiry in milliseconds, or undefined for a session cookie. */
  readonly expiry: number | undefined;
  /** Creation order, kept when a cookie is replaced. */
  readonly created: number;
}

interface ParsedCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string | undefined;
  readonly path: string | undefined;
  readonly secure: boolean;
  /** Seconds as digits, or a negative or zero delta that deletes. */
  readonly maxAge: string | undefined;
  readonly expires: number | undefined;
}

interface RequestTarget {
  readonly origin: string;
  readonly host: string;
  readonly path: string;
  readonly secure: boolean;
}

export const maxLineLength = 8 * 1024;
export const maxCookieHeaderLength = 8 * 1024;
const maxNameValueLength = 4 * 1024;
const defaultMaxCookies = 64;
const maxMaxCookies = 512;
const farFuture = 8.64e15;

// A line with a control character other than HTAB, or a character outside
// Latin-1, is ignored entirely (RFC 6265bis section 5.6).
const invalidLine = /[^\t\x20-\x7e\x80-\xff]/;
// Stored and sent names are RFC 9110 tokens and values RFC 6265 cookie-octets,
// optionally quoted, so every Cookie header the jar builds is a valid
// cookie-string.
const tokenPattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const valuePattern = /^(?:[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*|"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*")$/;
// cookie-string = cookie-pair *( "; " cookie-pair ) with the same pairs. No
// pair character is `;` or SP, so matching is linear.
const cookieStringPattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=(?:[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*|"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*")(?:; [!#$%&'*+\-.^_`|~0-9A-Za-z]+=(?:[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*|"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*"))*$/;
const maxAgePattern = /^-?[0-9]+$/;
const ipv4Pattern = /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/;

// RFC 6265 section 5.1.1 cookie-date productions, matched per date-token.
const timePattern = /^([0-9]{1,2}):([0-9]{1,2}):([0-9]{1,2})(?:[^0-9][^]*)?$/;
const dayPattern = /^([0-9]{1,2})(?:[^0-9][^]*)?$/;
const yearPattern = /^([0-9]{2,4})(?:[^0-9][^]*)?$/;
const monthPattern = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;
const months: readonly string[] = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The current time for a caller-supplied jar's `now` argument. */
export function systemNow(): number {
  return Date.now();
}

/** Whether `value` is a Cookie header the transport may send: `name=value`
 * pairs separated by `; `, at most 8 KiB, with no CR, LF or NUL. */
export function cookieStringValid(value: string): boolean {
  return value.length <= maxCookieHeaderLength && cookieStringPattern.test(value);
}

/** Removes leading and trailing SP and HTAB (RFC 6265 WSP). */
function trimWhitespace(text: string): string {
  let start = 0, end = text.length;
  while (start < end && (text.charCodeAt(start) === 0x20 || text.charCodeAt(start) === 0x09)) start += 1;
  while (end > start && (text.charCodeAt(end - 1) === 0x20 || text.charCodeAt(end - 1) === 0x09)) end -= 1;
  return text.slice(start, end);
}

const isDelimiter = (code: number): boolean => code === 0x09 || (code >= 0x20 && code <= 0x2f) || (code >= 0x3b && code <= 0x40)
  || (code >= 0x5b && code <= 0x60) || (code >= 0x7b && code <= 0x7e);

const pad = (value: number): string => value < 10 ? `0${value}` : `${value}`;

function daysInMonth(month: number, year: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * Milliseconds for an `Expires` value that matches the RFC 6265 section 5.1.1
 * cookie-date grammar and its range checks, else undefined. Only a value that
 * passes is parsed, so a JavaScript-parseable non-cookie date such as
 * `2026-10-03` or an ISO timestamp is ignored.
 */
export function cookieDate(text: string): number | undefined {
  const tokens: string[] = [];
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    if (isDelimiter(text.charCodeAt(index))) {
      if (current !== '') tokens.push(current);
      current = '';
    } else {
      current += text.charAt(index);
    }
  }
  if (current !== '') tokens.push(current);
  let time: RegExpExecArray | undefined, day: number | undefined, month: number | undefined, year: number | undefined;
  for (const token of tokens) {
    const timeMatch = time === undefined ? timePattern.exec(token) : null;
    if (timeMatch !== null) { time = timeMatch; continue; }
    const dayMatch = day === undefined ? dayPattern.exec(token) : null;
    if (dayMatch !== null) { day = +(dayMatch[1] ?? ''); continue; }
    const monthMatch = month === undefined ? monthPattern.exec(token) : null;
    if (monthMatch !== null) { month = months.indexOf((monthMatch[1] ?? '').toLowerCase()) + 1; continue; }
    const yearMatch = year === undefined ? yearPattern.exec(token) : null;
    if (yearMatch !== null) year = +(yearMatch[1] ?? '');
  }
  if (time === undefined || day === undefined || month === undefined || year === undefined) return undefined;
  if (year >= 70 && year <= 99) year += 1900;
  else if (year >= 0 && year <= 69) year += 2000;
  const hour = +(time[1] ?? ''), minute = +(time[2] ?? ''), second = +(time[3] ?? '');
  if (day < 1 || day > 31 || year < 1601 || hour > 23 || minute > 59 || second > 59) return undefined;
  if (month < 1 || day > daysInMonth(month, year)) return undefined;
  // An exact UTC date-time in the ECMAScript date-time string format.
  const iso = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}Z`;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at : undefined;
}

/** Parses one Set-Cookie line (RFC 6265 section 5.2), or undefined when the
 * line is ignored. Attributes the client does not use are skipped. */
function parseLine(line: string): ParsedCookie | undefined {
  if (line.length > maxLineLength || invalidLine.test(line)) return undefined;
  const semicolon = line.indexOf(';');
  const nameValue = semicolon < 0 ? line : line.slice(0, semicolon);
  const equals = nameValue.indexOf('=');
  if (equals < 0) return undefined;
  const name = trimWhitespace(nameValue.slice(0, equals)), value = trimWhitespace(nameValue.slice(equals + 1));
  if (name.length + value.length > maxNameValueLength || !tokenPattern.test(name) || !valuePattern.test(value)) return undefined;
  let domain: string | undefined, path: string | undefined, maxAge: string | undefined, expires: number | undefined, secure = false;
  if (semicolon >= 0) {
    for (const attribute of line.slice(semicolon + 1).split(';')) {
      const separator = attribute.indexOf('=');
      const key = trimWhitespace(separator < 0 ? attribute : attribute.slice(0, separator)).toLowerCase();
      const text = separator < 0 ? '' : trimWhitespace(attribute.slice(separator + 1));
      if (key === 'expires') {
        // A value that fails the cookie-date grammar ignores the attribute,
        // not the cookie.
        const at = cookieDate(text);
        if (at !== undefined) expires = at;
      } else if (key === 'max-age') {
        if (maxAgePattern.test(text)) maxAge = text;
      } else if (key === 'domain') {
        if (text !== '') domain = (text.startsWith('.') ? text.slice(1) : text).toLowerCase();
      } else if (key === 'path') {
        // An empty or relative Path means the default path.
        path = text.startsWith('/') ? text : undefined;
      } else if (key === 'secure') {
        secure = true;
      }
    }
  }
  return { name, value, domain, path, secure, maxAge, expires };
}

const isIpHost = (host: string): boolean => host.startsWith('[') || ipv4Pattern.test(host);

/** RFC 6265 section 5.1.3; IP hosts match only themselves. */
function domainMatch(host: string, domain: string): boolean {
  if (domain === '') return false;
  return host === domain || (!isIpHost(host) && host.endsWith('.' + domain));
}

/** RFC 6265 section 5.1.4 default-path. */
function defaultPath(path: string): string {
  if (!path.startsWith('/')) return '/';
  const last = path.lastIndexOf('/');
  return last === 0 ? '/' : path.slice(0, last);
}

/** RFC 6265 section 5.1.4 path-match. */
function pathMatch(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  return requestPath.startsWith(cookiePath) && (cookiePath.endsWith('/') || requestPath.charAt(cookiePath.length) === '/');
}

/** The parts of an http(s) URL the jar uses, or undefined. */
function requestTarget(url: unknown): RequestTarget | undefined {
  try {
    const parsed = new URL(url as string);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    return { origin: parsed.origin, host: parsed.hostname.toLowerCase(), path: parsed.pathname, secure: parsed.protocol === 'https:' };
  } catch {
    return undefined;
  }
}

const integerIn = (value: unknown, minimum: number, maximum: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;

// The binder of every jar createMemoryCookieJar returned, so createClient can
// bind a memory jar to its origin at construction.
const memoryJars = new WeakMap<object, (origin: string) => boolean>();

/** Binds a memory jar to `origin`: `bound` when it is now bound to it,
 * `conflict` when it is already bound to another origin, and `foreign` for a
 * caller-supplied jar, which owns its own scoping. */
export function bindMemoryJar(jar: object, origin: string): 'bound' | 'conflict' | 'foreign' {
  const bind = memoryJars.get(jar);
  if (bind === undefined) return 'foreign';
  return bind(origin) ? 'bound' : 'conflict';
}

/** Creates an empty in-memory cookie jar. Options are snapshotted as a closed
 * own-property record; violations throw `INVALID_CONFIG`. */
export function createMemoryCookieJar(options?: MemoryCookieJarOptions): MemoryCookieJar {
  let clock: (() => unknown) | undefined;
  let maxCookies = defaultMaxCookies;
  if (options !== undefined) {
    const record = configRecord(options);
    if (record === undefined) throw new FilestorConfigError('INVALID_CONFIG');
    for (const [key, value] of record) {
      if (key === 'now' && typeof value === 'function') clock = value as () => unknown;
      else if (key === 'maxCookies' && integerIn(value, 1, maxMaxCookies)) maxCookies = value;
      else throw new FilestorConfigError('INVALID_CONFIG');
    }
  }
  const cookies = new Map<string, StoredCookie>();
  let bound: string | undefined;
  let sequence = 0;

  const bind = (origin: string): boolean => {
    bound ??= origin;
    return bound === origin;
  };

  /** The guarded clock. A throw, a non-number, a non-finite number or a
   * returned promise (dropped untouched) is a failure, and no cookie is
   * stored or sent on it. */
  const now = (): number => {
    let value: unknown;
    try {
      value = clock === undefined ? Date.now() : clock();
    } catch {
      throw new FilestorConfigError('COOKIE_JAR_FAILED');
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new FilestorConfigError('COOKIE_JAR_FAILED');
    return value;
  };

  const purge = (time: number): void => {
    for (const [key, cookie] of cookies) if (cookie.expiry !== undefined && cookie.expiry <= time) cookies.delete(key);
  };

  /** RFC 6265 section 5.3 for one line received from `target`. */
  const store = (target: RequestTarget, line: unknown, time: number): void => {
    if (typeof line !== 'string') return;
    const parsed = parseLine(line);
    if (parsed === undefined) return;
    let domain = target.host, hostOnly = true;
    if (parsed.domain !== undefined) {
      if (!domainMatch(target.host, parsed.domain)) return;
      // IP hosts are always host-only.
      if (!isIpHost(target.host)) { domain = parsed.domain; hostOnly = false; }
    }
    const path = parsed.path ?? defaultPath(target.path);
    if (parsed.secure && !target.secure) return;
    const lower = parsed.name.toLowerCase();
    if (lower.startsWith('__secure-') && !parsed.secure) return;
    if (lower.startsWith('__host-') && (!parsed.secure || parsed.domain !== undefined || parsed.path !== '/')) return;
    let expiry: number | undefined;
    if (parsed.maxAge !== undefined) {
      const digits = parsed.maxAge;
      const seconds = digits.startsWith('-') ? 0 : +digits;
      expiry = seconds <= 0 ? time : seconds > 1e12 ? farFuture : time + seconds * 1000;
    } else {
      expiry = parsed.expires;
    }
    const key = `${parsed.name}\n${domain}\n${path}`;
    purge(time);
    const existing = cookies.get(key);
    // A zero, negative or past expiry deletes the matching entry.
    if (expiry !== undefined && expiry <= time) {
      cookies.delete(key);
      return;
    }
    if (existing === undefined && cookies.size >= maxCookies) return;
    const created = existing?.created ?? sequence;
    if (existing === undefined) sequence += 1;
    cookies.set(key, { name: parsed.name, value: parsed.value, domain, hostOnly, path, secure: parsed.secure, expiry, created });
  };

  /** The target for `url`, binding the jar on first use; undefined for a URL
   * of another origin, which the jar refuses. */
  const boundTarget = (url: unknown): RequestTarget | undefined => {
    const target = requestTarget(url);
    return target !== undefined && bind(target.origin) ? target : undefined;
  };

  function cookieHeader(url: URL): string | undefined {
    const time = now();
    const target = boundTarget(url);
    if (target === undefined) return undefined;
    purge(time);
    const matching = [...cookies.values()].filter((cookie) => (cookie.hostOnly ? target.host === cookie.domain : domainMatch(target.host, cookie.domain))
      && pathMatch(target.path, cookie.path) && (!cookie.secure || target.secure));
    // RFC 6265 section 5.4: longer paths first, then earlier creation.
    matching.sort((a, b) => b.path.length - a.path.length || a.created - b.created);
    const header = matching.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
    return header === '' ? undefined : header;
  }

  function applySetCookie(url: URL, setCookieLines: readonly string[]): void {
    const time = now();
    const target = boundTarget(url);
    if (target === undefined || !Array.isArray(setCookieLines)) return;
    try {
      for (const line of setCookieLines) store(target, line, time);
    } catch {
      // A malformed argument is ignored like a malformed line.
    }
  }

  function set(line: string, url: URL | string): void {
    applySetCookie(url as URL, [line]);
  }

  function clear(): void {
    cookies.clear();
  }

  const jar: MemoryCookieJar = Object.freeze({ cookieHeader, applySetCookie, set, clear });
  memoryJars.set(jar, bind);
  return jar;
}
