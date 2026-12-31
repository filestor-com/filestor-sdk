/**
 * Response decoding (docs/design/typed-client.md section 7): status
 * selection, success-header validation, kind-directed decoding, bounded JSON,
 * success-response validation, outcomes, the returned stream wrapper and HTTP
 * errors. Every path that rejects or abandons a response after its headers
 * arrive releases the body exactly once before throwing. No error keeps a
 * URL, `Location`, header value or body.
 */
import { schemaComponents } from '../contract.js';
import { agentContexts, FilestorHttpError, FilestorProtocolError, pointerTokens } from './errors.js';
import type { AgentContext, FilestorError, HttpConflict, ProtocolErrorCode, ValidationIssue } from './errors.js';
import { retryAfterMs } from './retry.js';
import type { ActionState, Outcome } from './types.js';
import { responseHeaderIssues, responseHeaderNames, responseIssues } from './validate.js';

/** The parts of a fetch response the decoder reads. */
export interface WireResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
}

export interface ActionProofRecord {
  readonly id: string;
  readonly operationId: string;
  readonly state: ActionState;
  readonly expiresAt: string;
  readonly approvalPath: string;
}
/** Internal schema branch and private callback; never a public call option. */
export interface ActionResponseContext {
  readonly receive?: (proof: ActionProofRecord) => void;
}

export interface ResponseContext {
  readonly contextEligible?: boolean;
  readonly action?: ActionResponseContext;
  readonly operationId: string;
  readonly operation: object;
  readonly retrySafe: boolean;
  readonly maxJsonBytes: number;
  readonly maxErrorBodyBytes: number;
  /** The error for a failed body read: timeout, caller abort or network. */
  readonly failure: () => FilestorError;
  /** The clock for an HTTP-date `Retry-After`; the system clock by default. */
  readonly now?: () => number;
}

/** Declared headers of the selected status, contract-cased, validated, and
 * never Set-Cookie. */
export type SelectedHeaders = Readonly<Record<string, string>>;

export type ClientResult =
  | { readonly kind: 'data'; readonly status: number; readonly data: unknown; readonly headers: SelectedHeaders; readonly outcome?: Outcome }
  | { readonly kind: 'stream'; readonly status: number; readonly body: ReadableStream<Uint8Array>; readonly contentType?: string; readonly headers: SelectedHeaders }
  | { readonly kind: 'redirect'; readonly status: number; readonly location: string; readonly headers: SelectedHeaders }
  | { readonly kind: 'empty'; readonly status: number; readonly headers: SelectedHeaders };

/** One response body, released (cancelled) at most once. */
interface BodyHandle {
  readonly reader: () => ReadableStreamDefaultReader<Uint8Array>;
  /** Cancels an unfinished body once; later calls do nothing. */
  readonly release: () => void;
  /** Marks a body read to completion, which needs no cancellation. */
  readonly finish: () => void;
}

const serverCodePattern = /^[A-Z][A-Z0-9_]{0,63}$/;
const decimal = /^[0-9]{1,15}$/;
const jsonMedia = 'application/json';

/** Own enumerable data of a contract record, looked up by exact key. */
function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  for (const [name, member] of Object.entries(value)) if (name === key) return member;
  return undefined;
}

const missing = { missing: true } as const;

/** A JSON value at a decoded pointer, or `missing`. */
function pointerValue(value: unknown, pointer: string): unknown {
  let current = value;
  for (const token of pointerTokens(pointer)) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, token)) return missing;
    current = field(current, token);
  }
  return current;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false;
  const a = Object.entries(left), b = new Map(Object.entries(right));
  if (a.length !== b.size) return false;
  for (const [key, value] of a) if (!b.has(key) || !jsonEqual(value, b.get(key))) return false;
  return true;
}

/** Resolves a `#/components/...` reference against the frozen contract. */
function resolved(value: unknown): unknown {
  for (let depth = 0; depth < 16; depth += 1) {
    const ref = field(value, '$ref');
    if (typeof ref !== 'string') return value;
    if (!ref.startsWith('#/components/')) return undefined;
    let target: unknown = schemaComponents;
    for (const token of pointerTokens(ref.slice('#/components'.length))) target = field(target, token);
    value = target;
  }
  return undefined;
}

function kindsOf(definition: unknown): string[] {
  const kind = field(definition, 'x-filestor-response-kind');
  const values: unknown[] = Array.isArray(kind) ? kind : [kind];
  return values.filter((value): value is string => typeof value === 'string');
}

/** The lowercased media type essence of a Content-Type value. */
function essence(value: string | null): string | undefined {
  if (value === null) return undefined;
  const type = (value.split(';')[0] ?? '').trim().toLowerCase();
  return type === '' ? undefined : type;
}

function mediaMatches(range: string, type: string): boolean {
  const lower = range.toLowerCase();
  return lower === '*/*' || lower === type || (lower.endsWith('/*') && type.startsWith(lower.slice(0, -1)));
}

function bodyHandle(stream: ReadableStream<Uint8Array> | null): BodyHandle {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let settled = stream === null;
  const ignore = (): undefined => undefined;
  return {
    // Only called for a non-null body; a null body throws, which callers
    // treat as a failed read.
    reader: () => {
      reader ??= (stream as ReadableStream<Uint8Array>).getReader();
      return reader;
    },
    release: () => {
      if (settled) return;
      settled = true;
      try {
        const pending = reader === undefined ? stream?.cancel() : reader.cancel();
        pending?.then(ignore, ignore);
      } catch {
        // A body that cannot be cancelled has nothing left to release.
      }
    },
    finish: () => { settled = true; },
  };
}

/** Releases the body of a response the client abandons before decoding it,
 * such as after a cookie-jar failure. */
export function discardBody(wire: WireResponse): void {
  bodyHandle(wire.body).release();
}

type BoundedRead ={ readonly state: 'ok'; readonly text: string } | { readonly state: 'oversize' } | { readonly state: 'malformed' }
  | { readonly state: 'failed'; readonly error: FilestorError };

/** Reads at most `limit` bytes and decodes them as strict UTF-8. A declared
 * Content-Length over the limit is refused before reading. */
async function readBounded(ctx: ResponseContext, wire: WireResponse, body: BodyHandle, limit: number): Promise<BoundedRead> {
  const declared = wire.headers.get('content-length');
  const length = declared === null ? '' : declared.trim();
  if (decimal.test(length) && +length > limit) {
    body.release();
    return { state: 'oversize' };
  }
  if (wire.body === null) return { state: 'ok', text: '' };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>;
    try {
      step = await body.reader().read();
    } catch {
      body.release();
      return { state: 'failed', error: ctx.failure() };
    }
    if (step.done) break;
    const chunk = step.value;
    let length: unknown;
    try {
      length = chunk.byteLength;
    } catch {
      length = undefined;
    }
    if (typeof length !== 'number' || !Number.isFinite(length)) {
      body.release();
      return { state: 'malformed' };
    }
    size += length;
    if (size > limit) {
      body.release();
      return { state: 'oversize' };
    }
    try {
      text += decoder.decode(chunk, { stream: true });
    } catch {
      body.release();
      return { state: 'malformed' };
    }
  }
  body.finish();
  try {
    text += decoder.decode();
  } catch {
    return { state: 'malformed' };
  }
  return { state: 'ok', text };
}

function protocol(ctx: ResponseContext, code: ProtocolErrorCode, status: number, issues: readonly ValidationIssue[] = []): FilestorProtocolError {
  return new FilestorProtocolError(code, ctx.operationId, !ctx.retrySafe, Number.isInteger(status) ? status : null, issues);
}

/** Declared success headers present on the response, validated. */
function selectedHeaders(ctx: ResponseContext, key: string, status: number, headers: Headers): SelectedHeaders {
  const selected: (readonly [string, string])[] = [];
  for (const name of responseHeaderNames(ctx.operationId, key, ctx.action !== undefined)) {
    const value = headers.get(name);
    if (value !== null) selected.push([name, value]);
  }
  const record = Object.fromEntries(selected);
  const issues = responseHeaderIssues(ctx.operationId, key, record, ctx.action !== undefined);
  if (issues.length) throw protocol(ctx, 'UNEXPECTED_REPRESENTATION', status, issues);
  return Object.freeze(record);
}

/** The first matching `x-filestor-outcomes` entry for a data result. */
function outcomeOf(operation: object, key: string, data: unknown): Outcome | undefined {
  const outcomes = field(operation, 'x-filestor-outcomes');
  if (!Array.isArray(outcomes)) return undefined;
  for (const entry of outcomes) {
    const when = field(entry, 'when'), kind = field(entry, 'kind'), reason = field(entry, 'reason');
    if (field(entry, 'status') !== key || !Array.isArray(when) || typeof kind !== 'string' || typeof reason !== 'string') continue;
    const matched = when.every((atom) => {
      const path = field(atom, 'path'), equals = field(atom, 'equals');
      return typeof path === 'string' && equals !== undefined && jsonEqual(pointerValue(data, path), equals);
    });
    if (matched) return Object.freeze({ kind, reason });
  }
  return undefined;
}

/** A stream that surfaces read failures as client errors and releases the
 * underlying body exactly once when cancelled. */
function wrapStream(ctx: ResponseContext, body: BodyHandle): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await body.reader().read();
      } catch {
        body.release();
        controller.error(ctx.failure());
        return;
      }
      if (step.done) {
        body.finish();
        controller.close();
      } else {
        controller.enqueue(step.value);
      }
    },
    cancel() {
      body.release();
    },
  }, { highWaterMark: 0 });
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
}

async function success(ctx: ResponseContext, wire: WireResponse, body: BodyHandle, key: string, definition: unknown): Promise<ClientResult> {
  const status = wire.status;
  const kinds = kindsOf(definition);
  const headers = selectedHeaders(ctx, key, status, wire.headers);
  const contentType = wire.headers.get('content-type');
  const type = essence(contentType);
  if (kinds.includes('json') && (type === jsonMedia || !kinds.includes('binary'))) {
    if (type !== jsonMedia) throw protocol(ctx, 'UNEXPECTED_REPRESENTATION', status);
    const read = await readBounded(ctx, wire, body, ctx.maxJsonBytes);
    if (read.state === 'failed') throw read.error;
    if (read.state === 'oversize') throw protocol(ctx, 'BODY_TOO_LARGE', status);
    if (read.state === 'malformed' || read.text === '') throw protocol(ctx, 'MALFORMED_BODY', status);
    const text = read.text;
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw protocol(ctx, 'MALFORMED_BODY', status);
    }
    const issues = responseIssues(ctx.operationId, key, data, ctx.action !== undefined);
    if (issues.length) throw protocol(ctx, 'UNEXPECTED_REPRESENTATION', status, issues);
    const outcome = outcomeOf(ctx.operation, key, data);
    return Object.freeze(outcome === undefined ? { kind: 'data', status, data, headers } as const : { kind: 'data', status, data, headers, outcome } as const);
  }
  if (kinds.includes('binary')) {
    // Wildcard media leaves Content-Type uninspected, so a downloaded JSON
    // file stays bytes; specific media types must match.
    const media = Object.keys(field(definition, 'content') ?? {});
    if (!media.includes('*/*') && (type === undefined || !media.some((range) => mediaMatches(range, type)))) {
      throw protocol(ctx, 'UNEXPECTED_REPRESENTATION', status);
    }
    const stream = wire.body === null ? emptyStream() : wrapStream(ctx, body);
    return Object.freeze(contentType === null ? { kind: 'stream', status, body: stream, headers } as const
      : { kind: 'stream', status, body: stream, contentType, headers } as const);
  }
  if (kinds.includes('redirect')) {
    // Returned exactly as sent; never resolved or fetched.
    const location = wire.headers.get('location');
    if (location === null) throw protocol(ctx, 'UNEXPECTED_REPRESENTATION', status);
    body.release();
    return Object.freeze({ kind: 'redirect', status, location, headers } as const);
  }
  if (kinds.includes('empty')) {
    body.release();
    return Object.freeze({ kind: 'empty', status, headers } as const);
  }
  throw protocol(ctx, 'UNEXPECTED_REPRESENTATION', status);
}

/** Contract-fixed `const`/`enum` strings of one property across a schema's
 * references and alternatives. */
function fixedTexts(schema: unknown, property: string, found: Set<string>, depth = 0): Set<string> {
  const target = resolved(schema);
  if (depth > 16 || target === null || typeof target !== 'object') return found;
  const member = resolved(field(field(target, 'properties'), property));
  const constant = field(member, 'const');
  if (typeof constant === 'string') found.add(constant);
  const members = field(member, 'enum');
  if (Array.isArray(members)) for (const value of members) if (typeof value === 'string') found.add(value);
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    const branches = field(target, keyword);
    if (Array.isArray(branches)) for (const branch of branches) fixedTexts(branch, property, found, depth + 1);
  }
  return found;
}

// Risks under which an operation may change server state (openapi-sdk.md, x-filestor-risk).
const stateRisks: readonly unknown[] = ['write', 'destructive'];

/**
 * The reviewed server codes that the server always returns before the
 * request has any effect (typed-client section 2.5, FIX-51), each with the
 * one status it is sent at. The design records the filestor-web source of
 * every entry; a code that can follow an effect anywhere is not listed.
 */
const preEffectRefusals: ReadonlyMap<string, number> = new Map([
  // Credential and token-policy refusals, before any handler.
  ['MIXED_CREDENTIALS', 400], ['INSUFFICIENT_SCOPE', 403], ['AUTH_METHOD_NOT_ALLOWED', 403],
  // Board refusals before the use case or inside its rolled-back transaction.
  ['BOARD_IDEMPOTENCY_KEY_REQUIRED', 400], ['BOARD_SETTINGS_CONFLICT', 409], ['BOARD_NOT_ARCHIVED', 409], ['BOARD_KEY_TAKEN', 409],
  ['BOARD_FIELD_CONFLICT', 409], ['BOARD_COMMENT_REDACTED', 409], ['BOARD_QUESTION_CHANGED', 409], ['BOARD_ANCHOR_CHANGED', 409],
  ['BOARD_ASSIGNEE_INELIGIBLE', 400],
]);

/**
 * `outcomeUnknown` of an HTTP error (section 2.5). A retry-safe read is
 * always known. A 4xx answer to an operation whose reviewed risks include
 * neither `write` nor `destructive` is known: the server refused a request
 * that changes no server state. So is a 4xx whose `serverCode` is a reviewed
 * pre-effect refusal at its status (FIX-51). Every other HTTP failure of a
 * non-retry-safe operation stays unknown, because a mutation can answer a
 * 4xx after effects and the contract has no per-status effect annotation.
 */
function httpOutcomeUnknown(ctx: ResponseContext, status: number, serverCode: string | null): boolean {
  if (ctx.retrySafe) return false;
  if (status >= 500) return true;
  if (serverCode !== null && preEffectRefusals.get(serverCode) === status) return false;
  const risks = field(ctx.operation, 'x-filestor-risk');
  return !Array.isArray(risks) || risks.some((risk) => stateRisks.includes(risk));
}

const revisionPattern = /^[0-9]{1,20}$/;
const conflictCodes: readonly string[] = ['BOARD_FIELD_CONFLICT', 'BOARD_SETTINGS_CONFLICT'];
/** The Board codes whose body's `conflict` is one UUID: the upload's asset
 * (FIX-50) or the issue's open question (FIX-55), with the one status the
 * server sends each at (filestor-web board-errors.ts) and the member. */
type IdMember = 'assetId' | 'openQuestionCommentId';
const asset = (status: number) => ({ status, member: 'assetId' as IdMember });
const idConflicts: ReadonlyMap<string, { readonly status: number; readonly member: IdMember }> = new Map([
  ['BOARD_ASSET_PENDING', asset(409)], ['BOARD_ASSET_FAILED', asset(409)], ['BOARD_IMAGE_TOO_LARGE', asset(413)], ['BOARD_IMAGE_UNSUPPORTED', asset(415)],
  ['BOARD_IMAGE_INVALID', asset(422)], ['BOARD_ASSET_STORE_UNAVAILABLE', asset(503)],
  ['BOARD_QUESTION_CHANGED', { status: 409, member: 'openQuestionCommentId' }],
]);
/** The contract's UUID pattern, which a declared ID member must carry verbatim. */
const uuidPattern = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-8][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$/;
const uuidSource = uuidPattern.source;
const plain = (value: unknown): value is object => value !== null && typeof value === 'object' && !Array.isArray(value);
const ownKeys = (value: object): string[] => Object.keys(value);

/** The declared error branch of `schema` whose `code` is the constant
 * `serverCode`, or, when `listed` is set, whose `code` enum lists it. */
function codeBranch(schema: unknown, serverCode: string, listed = false, depth = 0): unknown {
  const target = resolved(schema);
  if (depth > 16 || !plain(target)) return undefined;
  const code = resolved(field(field(target, 'properties'), 'code'));
  if (field(code, 'const') === serverCode) return target;
  const members = field(code, 'enum');
  if (listed && Array.isArray(members) && members.includes(serverCode)) return target;
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    const branches = field(target, keyword);
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      const found = codeBranch(branch, serverCode, listed, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * The one UUID a Board refusal names (section 2.5): the asset of a failed or
 * unfinished image upload (FIX-50), or the open question that replaced the
 * one a Mark answered named (FIX-55). Only for a code of `idConflicts` at
 * its status, only when the operation's declared branch for that code has a
 * `conflict` whose only property is that member with the contract's UUID
 * pattern, and only when the body's `conflict` is exactly that member
 * matching it. Anything else is null.
 */
function idConflictOf(status: number, serverCode: string, schema: unknown, parsed: unknown): HttpConflict | null {
  const expected = idConflicts.get(serverCode);
  if (expected === undefined || expected.status !== status) return null;
  const { member } = expected;
  const declared = resolved(field(field(codeBranch(schema, serverCode, true), 'properties'), 'conflict'));
  const properties = field(declared, 'properties');
  const conflict = field(parsed, 'conflict');
  if (!plain(properties) || !plain(conflict)) return null;
  const names = ownKeys(properties);
  if (names.length !== 1 || names[0] !== member || field(resolved(field(properties, member)), 'pattern') !== uuidSource) return null;
  const keys = ownKeys(conflict);
  const id = field(conflict, member);
  if (keys.length !== 1 || keys[0] !== member || typeof id !== 'string' || !uuidPattern.test(id)) return null;
  return member === 'assetId' ? Object.freeze({ assetId: id }) : Object.freeze({ openQuestionCommentId: id });
}

/**
 * The value-free conflict of a 409 `BOARD_FIELD_CONFLICT` or
 * `BOARD_SETTINGS_CONFLICT`, or the one UUID a Board image refusal or a
 * 409 `BOARD_QUESTION_CHANGED` names (`idConflictOf`) (section 2.5). A revision conflict is read only when the operation's 409
 * declares that code's branch, and only when the body's `conflict` has
 * exactly the declared shape. Field names come from the contract, revisions
 * are bounded decimal text, and values are never read. Anything else is
 * null; the error itself is unchanged.
 */
function conflictOf(status: number, serverCode: string | null, schema: unknown, parsed: unknown): HttpConflict | null {
  if (serverCode !== null && idConflicts.has(serverCode)) return idConflictOf(status, serverCode, schema, parsed);
  if (status !== 409 || serverCode === null || !conflictCodes.includes(serverCode)) return null;
  const declared = resolved(field(field(codeBranch(schema, serverCode), 'properties'), 'conflict'));
  const conflict = field(parsed, 'conflict');
  if (!plain(declared) || !plain(conflict)) return null;
  const keys = ownKeys(conflict);
  if (serverCode === 'BOARD_SETTINGS_CONFLICT') {
    const settingsRev = field(conflict, 'settingsRev');
    const known = field(field(declared, 'properties'), 'settingsRev') !== undefined;
    return known && keys.length === 1 && typeof settingsRev === 'string' && revisionPattern.test(settingsRev)
      ? Object.freeze({ settingsRev }) : null;
  }
  const names = field(resolved(field(field(declared, 'properties'), 'fields')), 'properties');
  const fields = field(conflict, 'fields');
  if (!plain(names) || !plain(fields) || keys.length !== 1 || keys[0] !== 'fields') return null;
  const declaredNames = ownKeys(names);
  const entries: [string, { readonly revision: string }][] = [];
  for (const [name, entry] of Object.entries(fields)) {
    const known = declaredNames.find((candidate) => candidate === name);
    if (known === undefined || !plain(entry) || ownKeys(entry).some((key) => key !== 'value' && key !== 'revision')) return null;
    const revision = field(entry, 'revision');
    if (typeof revision !== 'string' || !revisionPattern.test(revision)) return null;
    entries.push([known, Object.freeze({ revision })]);
  }
  return entries.length === 0 ? null : Object.freeze({ fields: Object.freeze(Object.fromEntries(entries)) });
}

function guidance(ctx: ResponseContext, parsed: unknown): AgentContext | undefined {
  if (!ctx.contextEligible || responseIssues(ctx.operationId, '428', parsed).length !== 0) return;
  const { items, revision } = parsed as AgentContext;
  const types = ctx.operationId === 'notes.graph' ? ['notes'] : ctx.operationId.startsWith('board') ? ['boards'] : ['notes', 'files'];
  // The validator admits empty items only on the labelled invalidation branch.
  const labelled = items.length === 0 || items[0]?.source !== undefined;
  let personal = false;
  let previous = -1, priority = 0;
  for (const item of items) {
    if (item.source === 'personal' && !personal) {
      personal = true;
      previous = -1;
      priority = 0;
    }
    if (personal && item.source === 'team') return;
    const index = types.indexOf(item.type);
    if (index < 0 || index < previous || (index === previous && item.priority < priority)
      || !item.instruction.trim() || item.instruction.length > 500 || item.instruction.includes('\0')) return;
    previous = index;
    priority = item.priority;
    Object.freeze(item);
  }
  return Object.freeze({ ...(labelled ? { precedence: 'team' as const } : {}), revision, items: Object.freeze(items) });
}

/** An HTTP error: `serverCode`, the contract-fixed message and a Board
 * conflict are read only from a bounded JSON body at a status whose
 * kind admits JSON. */
async function httpError(ctx: ResponseContext, wire: WireResponse, body: BodyHandle, definition: unknown): Promise<FilestorError> {
  const status = wire.status;
  const retryAfter = retryAfterMs(wire.headers.get('retry-after'), ctx.now);
  let parsed: unknown;
  if (kindsOf(definition).includes('json') && essence(wire.headers.get('content-type')) === jsonMedia && ctx.maxErrorBodyBytes > 0) {
    const read = await readBounded(ctx, wire, body, status === 428 && ctx.maxErrorBodyBytes > 65_536 ? 65_536 : ctx.maxErrorBodyBytes);
    // A network failure while reading an error body leaves it opaque; a
    // timeout or caller abort is still reported as such.
    if (read.state === 'failed' && read.error.code !== 'NETWORK') return read.error;
    if (read.state === 'ok' && read.text !== '') {
      const text = read.text;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
  }
  body.release();
  if (status === 403 && ctx.action?.receive !== undefined && responseIssues(ctx.operationId, '403', parsed, true).length === 0) {
    const proof = field(parsed, 'actionProof') as ActionProofRecord;
    if (proof.operationId === ctx.operationId && typeof proof.id === 'string'
      && proof.approvalPath === `/account/approvals/${proof.id}` && ['pending', 'approving', 'approved'].includes(proof.state)) {
      selectedHeaders(ctx, '403', status, wire.headers);
      ctx.action.receive(proof);
    }
  }
  let serverCode: string | null = null;
  let message: string | null = null;
  let conflict: HttpConflict | null = null;
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const code = field(parsed, 'code');
    if (typeof code === 'string' && serverCodePattern.test(code)) serverCode = code;
    const schema = field(field(field(definition, 'content'), jsonMedia), 'schema');
    for (const property of ['error', 'message']) {
      const text = field(parsed, property);
      if (message === null && typeof text === 'string' && fixedTexts(schema, property, new Set()).has(text)) message = text;
    }
    conflict = conflictOf(status, serverCode, schema, parsed);
  }
  const instructions = status === 428 ? guidance(ctx, parsed) : undefined;
  if (instructions) selectedHeaders(ctx, '428', status, wire.headers);
  const unavailable = ctx.contextEligible && status === 503 &&
    (serverCode === 'AGENT_CONTEXT_UNAVAILABLE' || serverCode === 'AGENT_CONTEXT_TOO_LARGE');
  const error = new FilestorHttpError(ctx.operationId, !instructions && !unavailable && httpOutcomeUnknown(ctx, status, serverCode),
    status, serverCode, message, retryAfter, conflict);
  if (instructions) agentContexts.set(error, instructions);
  return error;
}

/**
 * Decodes one response for the operation (section 7.1): an exact declared
 * status, `UNEXPECTED_STATUS` for an undeclared 1xx-3xx status, and `default`
 * for an undeclared 4xx/5xx status. Error statuses throw `FilestorHttpError`.
 */
export async function decodeResponse(ctx: ResponseContext, wire: WireResponse): Promise<ClientResult> {
  const body = bodyHandle(wire.body);
  const status = wire.status;
  try {
    if (!Number.isInteger(status) || status < 100 || status > 599) throw protocol(ctx, 'UNEXPECTED_STATUS', status);
    const key = `${status}`;
    const responses = field(ctx.operation, 'responses');
    const definition = Object.hasOwn(responses ?? {}, key) ? resolved(field(responses, key)) : undefined;
    if (status < 400) {
      // `default` never covers a success-range status.
      if (definition === undefined) throw protocol(ctx, 'UNEXPECTED_STATUS', status);
      return await success(ctx, wire, body, key, definition);
    }
    throw await httpError(ctx, wire, body, definition ?? resolved(field(responses, 'default')));
  } catch (error) {
    body.release();
    throw error;
  }
}
