/**
 * The pure request serializer (docs/design/typed-client.md section 5).
 * `prepare` turns a validated snapshot into a URL, method, schema-declared
 * headers and a body. It performs no I/O and attaches no credentials,
 * Origin or other transport-owned header. A multipart body is a frozen plan,
 * which the transport opens as a streamed body at dispatch (section 5.7).
 */
import { FilestorConfigError, FilestorValidationError } from './errors.js';
import type { IssueLocation } from './errors.js';
import type { MultipartPart, MultipartPlan } from './multipart.js';
import { blobFacts } from './snapshot.js';
import type { InputSnapshot } from './snapshot.js';
import type { FilePart } from '../generated/client.js';

export interface PreparedRequest {
  readonly url: URL;
  readonly method: string;
  /** Schema-declared header parameters plus Content-Type for JSON and form
   * bodies. A multipart plan's Content-Type and Content-Length are set by the
   * transport, which chooses the boundary. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | MultipartPlan | null;
}

// Headers the transport alone sets or derives (section 4.5).
const transportOwned: readonly string[] = ['cookie', 'authorization', 'origin', 'host', 'content-length', 'x-agent-id',
  'x-agent-secret', 'content-type', 'transfer-encoding', 'connection', 'referer', 'filestor-client'];
// Visible ASCII with internal spaces or tabs; `Headers` would trim
// surrounding whitespace and reject non-Latin-1 text instead.
const headerValue = /^(?:[\x21-\x7e](?:[\x20\x21-\x7e\t]*[\x21-\x7e])?)?$/;
const lineBreak = /[\r\n]/;

interface Parameter {
  readonly name: string;
  readonly location: string;
  readonly content: boolean;
}

function invalid(operationId: string, location: IssueLocation, pointer: string, keyword: string): never {
  throw new FilestorValidationError(operationId, [{ location, pointer, keyword }]);
}

function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  for (const [name, member] of Object.entries(value)) if (name === key) return member;
  return undefined;
}

function parameters(operation: object): Parameter[] {
  const declared = field(operation, 'parameters');
  const result: Parameter[] = [];
  for (const parameter of Array.isArray(declared) ? declared : []) {
    const name = field(parameter, 'name'), location = field(parameter, 'in');
    if (typeof name === 'string' && typeof location === 'string') result.push({ name, location, content: field(parameter, 'content') !== undefined });
  }
  return result;
}

const valuesOf = (record: Readonly<Record<string, unknown>> | undefined): Map<string, unknown> => new Map(Object.entries(record ?? {}));
const escapeToken = (token: string): string => token.replaceAll('~', '~0').replaceAll('/', '~1');

/** A well-formed string, or a finite number serialized without exponent. */
function scalarText(operationId: string, value: unknown, pointer: string): string {
  if (typeof value === 'string') {
    // URLSearchParams would silently replace lone surrogates with U+FFFD.
    if (!value.isWellFormed()) invalid(operationId, 'query', pointer, 'well-formed');
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  // Booleans, null and objects have no query encoding in this contract.
  return invalid(operationId, 'query', pointer, 'type');
}

function expandPath(operationId: string, template: string, values: Map<string, unknown>): string {
  return template.split('/').map((segment) => {
    const match = /^\{([^{}]+)\}$/.exec(segment);
    if (match === null) {
      if (segment.includes('{') || segment.includes('}')) throw new FilestorConfigError('INVALID_CONFIG', operationId);
      return segment;
    }
    const name = match[1] ?? '';
    const value = values.get(name);
    const pointer = '/' + escapeToken(name);
    if (typeof value !== 'string') return invalid(operationId, 'path', pointer, 'type');
    // A '/' becomes %2F and stays inside its own segment.
    if (!value.isWellFormed()) return invalid(operationId, 'path', pointer, 'well-formed');
    return encodeURIComponent(value);
  }).join('/');
}

function querySearch(operationId: string, declared: readonly Parameter[], values: Map<string, unknown>): string {
  const search = new URLSearchParams();
  // Contract declaration order; an omitted parameter is not sent.
  for (const parameter of declared) {
    if (parameter.location !== 'query' || !values.has(parameter.name)) continue;
    const value = values.get(parameter.name);
    const pointer = '/' + escapeToken(parameter.name);
    if (parameter.content) {
      // A content parameter is validated as a decoded value and JSON-encoded once.
      const encoded = JSON.stringify(value);
      search.append(parameter.name, encoded);
    } else if (Array.isArray(value)) {
      // Repeated pairs in order; arrays are never comma-joined.
      for (const item of value) search.append(parameter.name, scalarText(operationId, item, pointer));
    } else {
      search.append(parameter.name, scalarText(operationId, value, pointer));
    }
  }
  return search.toString();
}

function headerPairs(operationId: string, declared: readonly Parameter[], values: Map<string, unknown>): (readonly [string, string])[] {
  const pairs: (readonly [string, string])[] = [];
  for (const parameter of declared) {
    if (parameter.location !== 'header' || !values.has(parameter.name)) continue;
    const value = values.get(parameter.name);
    const pointer = '/' + escapeToken(parameter.name);
    if (transportOwned.includes(parameter.name.toLowerCase())) invalid(operationId, 'headers', pointer, 'transport-owned');
    if (typeof value !== 'string' || !headerValue.test(value)) invalid(operationId, 'headers', pointer, 'header-value');
    pairs.push([parameter.name, value]);
  }
  return pairs;
}

function formBody(operationId: string, body: unknown): string {
  const search = new URLSearchParams();
  // String-valued own properties in insertion order.
  for (const [name, value] of valuesOf(body as Record<string, unknown>)) {
    // URLSearchParams would replace a lone surrogate in a name or value with U+FFFD.
    if (!name.isWellFormed() || typeof value !== 'string' || !value.isWellFormed()) invalid(operationId, 'body', '', 'well-formed');
    search.append(name, value);
  }
  return search.toString();
}

// After the snapshot guard and validation, the only objects in a multipart
// body are the FilePart records the guard canonicalized at binary fields.
const isFilePart = (value: unknown): value is FilePart => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The frozen multipart plan (section 5.7): the parts in body-property
 * order, with each file part's canonical Blob, explicit filename and
 * intrinsic type and size. It holds no randomness, stream or reader. */
function multipartPlan(operationId: string, body: unknown): MultipartPlan {
  const parts: MultipartPart[] = [];
  for (const [name, value] of valuesOf(body as Record<string, unknown>)) {
    if (isFilePart(value)) {
      // The canonical Blob and explicit filename from the snapshot guard.
      const { size, type } = blobFacts(value.data);
      if (!Number.isInteger(size) || size < 0) invalid(operationId, 'body', '', 'file-part');
      parts.push(Object.freeze({ kind: 'file', name, blob: value.data, filename: value.filename, type, size }));
    } else if (typeof value === 'boolean') {
      parts.push(Object.freeze({ kind: 'text', name, text: value ? 'true' : 'false' }));
    } else if (typeof value === 'string') {
      // Multipart encoding normalizes line breaks and replaces lone
      // surrogates, so either would silently change the sent value.
      if (lineBreak.test(value) || !value.isWellFormed()) invalid(operationId, 'body', '', 'multipart-text');
      parts.push(Object.freeze({ kind: 'text', name, text: value }));
    } else {
      invalid(operationId, 'body', '', 'type');
    }
  }
  return Object.freeze({ kind: 'multipart', parts: Object.freeze(parts) });
}

// An origin with an optional single trailing slash: no userinfo, port-only
// authority syntax, path, query, fragment, backslash, control character or
// whitespace (section 4.4). The URL parser then confirms it.
const originText = /^https?:\/\/[^/?#\\@\x00-\x20\x7f]+\/?$/i;
const loopbackHosts: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** The normalized origin of a configured `baseUrl` or `frontendOrigin`, or
 * undefined when the raw string or the parsed URL breaks a section 4.4 rule.
 * `http:` is admitted only for loopback hosts with the explicit opt-in. */
export function normalizedOrigin(raw: string, allowLocalhostHttp: boolean): string | undefined {
  if (!originText.test(raw) || !raw.isWellFormed()) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const secure = url.protocol === 'https:';
  const loopback = url.protocol === 'http:' && allowLocalhostHttp && loopbackHosts.includes(url.hostname);
  if (!(secure || loopback) || url.username !== '' || url.password !== '' || url.hostname === '' || url.pathname !== '/'
    || url.search !== '' || url.hash !== '') return undefined;
  return url.origin;
}

/**
 * Serializes a validated snapshot for `operation` against the trusted,
 * normalized `origin` (a URL origin with no path). The URL is asserted to
 * stay on that origin with exactly the expected encoded path and query.
 */
export function prepare(operationId: string, operation: object, snapshot: InputSnapshot, origin: string): PreparedRequest {
  const method = field(operation, 'method');
  const template = field(operation, 'path');
  if (typeof method !== 'string' || typeof template !== 'string' || !template.startsWith('/')) throw new FilestorConfigError('INVALID_CONFIG', operationId);
  const declared = parameters(operation);
  const path = expandPath(operationId, template, valuesOf(snapshot.path));
  const search = querySearch(operationId, declared, valuesOf(snapshot.query));
  const pairs = headerPairs(operationId, declared, valuesOf(snapshot.headers));
  let body: string | MultipartPlan | null = null;
  if (snapshot.mediaType === 'application/json') {
    // The method comes from the catalog, so a body-bearing DELETE keeps its body.
    const value = snapshot.body;
    body = JSON.stringify(value);
    pairs.push(['Content-Type', 'application/json']);
  } else if (snapshot.mediaType === 'application/x-www-form-urlencoded') {
    body = formBody(operationId, snapshot.body);
    pairs.push(['Content-Type', 'application/x-www-form-urlencoded']);
  } else if (snapshot.mediaType === 'multipart/form-data') {
    // The transport opens the plan at dispatch, chooses the boundary and
    // sets Content-Type and the exact Content-Length (section 5.7).
    body = multipartPlan(operationId, snapshot.body);
  } else if (snapshot.mediaType !== undefined) {
    invalid(operationId, 'input', '/mediaType', 'enum');
  }
  const target = origin + path + (search === '' ? '' : '?' + search);
  const url = new URL(target);
  if (url.origin !== origin || url.pathname !== path || url.search !== (search === '' ? '' : '?' + search) || url.hash !== '') {
    invalid(operationId, 'path', '', 'url');
  }
  return { url, method, headers: Object.freeze(Object.fromEntries(pairs)), body };
}
