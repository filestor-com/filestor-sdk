/**
 * Snapshot and host-value guard (docs/design/typed-client.md sections 2.2,
 * 5.5 and 6.1). Input and call options are copied into fresh plain data
 * before validation, so later caller mutation, accessors and `toJSON` cannot
 * change what is validated and sent. Property values are read from data
 * descriptors only, so no getter runs. Proxy traps may run while the snapshot
 * is taken, but only the copied values are used afterwards. No caller hook
 * runs after the snapshot.
 */
import { FilestorConfigError, FilestorValidationError, truncatedPointer } from './errors.js';
import type { IssueLocation } from './errors.js';
import type { FilePart } from '../generated/client.js';

// Intrinsics, captured lazily and once by initIntrinsics(), never when the
// module loads, so importing the package cannot throw on a runtime that lacks
// Blob or AbortSignal: the getters Blob `size` and `type` and AbortSignal
// `aborted`, and the method Blob `stream` (section 5.7). Each is applied only
// with Reflect.apply to a local value; a forged object fails their brand
// checks, and a later change to Blob.prototype cannot replace them.
let blobSizeGetter: (() => unknown) | undefined;
let blobTypeGetter: (() => unknown) | undefined;
let abortedGetter: (() => unknown) | undefined;
let blobStreamMethod: (() => unknown) | undefined;
let intrinsicsReady = false;

/** Captures the four intrinsics once. Returns false, without throwing, when
 * the runtime lacks them. createClient calls this after its feature checks;
 * until then the snapshot functions call it lazily. */
export function initIntrinsics(): boolean {
  if (intrinsicsReady) return true;
  try {
    blobSizeGetter = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')?.get;
    blobTypeGetter = Object.getOwnPropertyDescriptor(Blob.prototype, 'type')?.get;
    abortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get;
    blobStreamMethod = Object.getOwnPropertyDescriptor(Blob.prototype, 'stream')?.value;
  } catch {
    return false;
  }
  intrinsicsReady = typeof blobSizeGetter === 'function' && typeof blobTypeGetter === 'function' && typeof abortedGetter === 'function'
    && typeof blobStreamMethod === 'function';
  return intrinsicsReady;
}

/** The intrinsic size and type of a canonical Blob from the snapshot, for the
 * multipart plan (section 5.7). No accessor of the value runs. */
export function blobFacts(blob: Blob): { readonly size: number; readonly type: string } {
  const size: unknown = Reflect.apply(blobSizeGetter!, blob, []);
  const type: unknown = Reflect.apply(blobTypeGetter!, blob, []);
  return { size: typeof size === 'number' ? size : -1, type: typeof type === 'string' ? type : '' };
}

/** A canonical Blob's byte stream, through the captured intrinsic
 * `Blob.prototype.stream`; it is never looked up on the Blob at encoding
 * time (section 5.7, Appendix A.7). */
export function blobStream(blob: Blob): ReadableStream<Uint8Array> {
  const stream: unknown = Reflect.apply(blobStreamMethod!, blob, []);
  return stream as ReadableStream<Uint8Array>;
}

export const maxDepth = 100;
const inputKeys: readonly string[] = ['path', 'query', 'headers', 'body', 'mediaType'];
const optionKeys: readonly string[] = ['signal', 'timeoutMs', 'retry', 'contextRevision'];
const retryKeys: readonly string[] = ['maxAttempts', 'baseDelayMs', 'maxDelayMs', 'maxRetryAfterMs'];
// Per-call deadline maximum: 24 hours, so a large upload whose body transfer
// the deadline spans can finish (transfer-helpers.md decision D9 (b)). The
// client-level `timeoutMs` keeps its 1 to 600,000 range and 60,000 default.
const maxTimeoutMs = 86_400_000;
const unsafeFilename = /[\r\n"\0]/;

export type ParameterNamespace = 'path' | 'query' | 'headers';

/** What one operation accepts, derived from its generated validators. */
export interface InputShape {
  readonly operationId: string;
  readonly namespaces: ReadonlyMap<ParameterNamespace, ReadonlySet<string>>;
  /** Body media types with their declared names and top-level binary fields. */
  readonly bodies: ReadonlyMap<string, { readonly names: ReadonlySet<string>; readonly files: readonly string[] }>;
}

export interface InputSnapshot {
  readonly path?: Readonly<Record<string, unknown>>;
  readonly query?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
  /** The selected body representation, set whenever a body is present. */
  readonly mediaType?: string;
}

/** A complete retry policy (section 9); a snapshot fills missing fields. */
export interface RetrySettings {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxRetryAfterMs: number;
}

export const retryDefaults: RetrySettings = Object.freeze({ maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 5_000, maxRetryAfterMs: 30_000 });

export interface OptionsSnapshot {
  readonly contextRevision?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly retry?: RetrySettings | false;
}

interface GuardState {
  readonly operationId: string | null;
  location: IssueLocation;
  names: ReadonlySet<string>;
  readonly tokens: string[];
  readonly ancestors: Set<object>;
}

const noNames: ReadonlySet<string> = new Set();

function fail(state: GuardState, keyword: string, allowedValues?: readonly string[]): never {
  throw new FilestorValidationError(state.operationId, [{ location: state.location, pointer: truncatedPointer(state.tokens, state.names), keyword,
    ...(allowedValues === undefined ? {} : { allowedValues }) }]);
}

const plainPrototype = (value: object): boolean => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;

/** The value of an own data property; accessors are refused without being called. */
function dataValue(state: GuardState, record: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) fail(state, 'accessor');
  return descriptor.value;
}

/** Own enumerable string-keyed data properties of a plain record, in order. */
function recordEntries(state: GuardState, value: unknown): (readonly [string, unknown])[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !plainPrototype(value)) fail(state, 'host-value');
  const entries: (readonly [string, unknown])[] = [];
  for (const key of Object.keys(value)) {
    state.tokens.push(key);
    entries.push([key, dataValue(state, value, key)]);
    state.tokens.pop();
  }
  return entries;
}

function copyValue(state: GuardState, value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : fail(state, 'non-finite');
  if (value === undefined) return fail(state, 'undefined');
  if (typeof value !== 'object') return fail(state, 'host-value');
  if (depth > maxDepth) return fail(state, 'max-depth');
  if (state.ancestors.has(value)) return fail(state, 'cycle');
  state.ancestors.add(value);
  let copy: unknown;
  if (Array.isArray(value)) {
    const length = dataValue(state, value, 'length');
    const keys = Object.keys(value);
    // Dense arrays only, with no extra enumerable properties.
    if (typeof length !== 'number' || keys.length !== length) fail(state, 'sparse-array');
    const items: unknown[] = [];
    for (const [index, key] of keys.entries()) {
      if (key !== `${index}`) fail(state, 'sparse-array');
      state.tokens.push(key);
      items.push(copyValue(state, dataValue(state, value, key), depth + 1));
      state.tokens.pop();
    }
    copy = items;
  } else {
    const entries: (readonly [string, unknown])[] = [];
    for (const [key, member] of recordEntries(state, value)) {
      state.tokens.push(key);
      entries.push([key, copyValue(state, member, depth + 1)]);
      state.tokens.pop();
    }
    copy = Object.fromEntries(entries);
  }
  state.ancestors.delete(value);
  return copy;
}

/** A closed `{data, filename}` record whose data is a genuine Blob, replaced
 * by a canonical native Blob so no caller-defined accessor of a Blob subclass
 * runs during encoding. */
function copyFilePart(state: GuardState, value: unknown): FilePart {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !plainPrototype(value)) fail(state, 'file-part');
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('data') || !keys.includes('filename')) fail(state, 'file-part');
  const data = dataValue(state, value, 'data');
  const filename = dataValue(state, value, 'filename');
  let size: unknown;
  let canonical: Blob;
  try {
    // The intrinsic getters throw on anything that is not a genuine Blob.
    size = Reflect.apply(blobSizeGetter!, data, []);
    const type: unknown = Reflect.apply(blobTypeGetter!, data, []);
    if (typeof type !== 'string') return fail(state, 'file-part');
    canonical = new Blob([data as Blob], { type: type });
  } catch (error) {
    if (error instanceof FilestorValidationError) throw error;
    return fail(state, 'file-part');
  }
  // Node's Blob constructor reads a source part's `size` through the
  // overridable accessor. A subclass that misreports it would give the
  // canonical Blob a length that differs from its bytes, so require the
  // canonical length to equal the source's intrinsic length.
  if (Reflect.apply(blobSizeGetter!, canonical, []) !== size) fail(state, 'file-part');
  state.tokens.push('filename');
  if (typeof filename !== 'string' || filename.length === 0 || !filename.isWellFormed() || unsafeFilename.test(filename)) fail(state, 'filename');
  state.tokens.pop();
  return { data: canonical, filename };
}

function copyBody(state: GuardState, value: unknown, files: readonly string[]): unknown {
  if (!files.length) return copyValue(state, value, 0);
  // Multipart: binary fields are FilePart records at top-level properties.
  const members = recordEntries(state, value);
  state.ancestors.add(value as object);
  const entries: (readonly [string, unknown])[] = [];
  for (const [key, member] of members) {
    state.tokens.push(key);
    entries.push([key, files.includes(key) ? copyFilePart(state, member) : copyValue(state, member, 1)]);
    state.tokens.pop();
  }
  return Object.fromEntries(entries);
}

/** Copies and guards operation input against the operation's shape. */
export function snapshotInput(shape: InputShape, input: unknown): InputSnapshot {
  if (!initIntrinsics()) throw new FilestorConfigError('INVALID_CONFIG', shape.operationId);
  const state: GuardState = { operationId: shape.operationId, location: 'input', names: new Set(inputKeys), tokens: [], ancestors: new Set() };
  try {
    // A missing required body is reported by validation, as `/body`, beside
    // the namespaces' own missing members (FIX-59).
    if (input === undefined) return {};
    const top = new Map(recordEntries(state, input));
    for (const key of top.keys()) {
      state.tokens.push(key);
      const declared = key === 'body' || key === 'mediaType' ? shape.bodies.size > 0
        : (key === 'path' || key === 'query' || key === 'headers') && shape.namespaces.has(key);
      if (!declared) fail(state, 'additionalProperties');
      state.tokens.pop();
    }
    // Body representation: chosen explicitly only when several are declared.
    let mediaType: string | undefined;
    if (top.has('mediaType')) {
      state.tokens.push('mediaType');
      if (shape.bodies.size < 2) fail(state, 'additionalProperties');
      const chosen = top.get('mediaType');
      // The declared media types are contract constants (FIX-59).
      if (typeof chosen !== 'string' || !shape.bodies.has(chosen)) fail(state, 'enum', [...shape.bodies.keys()]);
      mediaType = chosen;
      state.tokens.pop();
    } else if (shape.bodies.size === 1) {
      mediaType = [...shape.bodies.keys()][0];
    } else if (shape.bodies.size > 1 && top.has('body')) {
      // A missing envelope member is named, like a missing property (FIX-59).
      state.tokens.push('mediaType');
      fail(state, 'required');
    }
    if (!top.has('body') && top.has('mediaType')) {
      state.tokens.push('body');
      fail(state, 'required');
    }
    const snapshot: { path?: Record<string, unknown>; query?: Record<string, unknown>; headers?: Record<string, unknown>; body?: unknown; mediaType?: string } = {};
    for (const namespace of ['path', 'query', 'headers'] as const) {
      if (!top.has(namespace)) continue;
      state.location = namespace;
      state.names = shape.namespaces.get(namespace) ?? noNames;
      const copied = copyValue(state, top.get(namespace), 0);
      if (copied === null || typeof copied !== 'object' || Array.isArray(copied)) fail(state, 'type');
      if (namespace === 'path') snapshot.path = copied as Record<string, unknown>;
      else if (namespace === 'query') snapshot.query = copied as Record<string, unknown>;
      else snapshot.headers = copied as Record<string, unknown>;
    }
    if (top.has('body') && mediaType !== undefined) {
      const body = shape.bodies.get(mediaType);
      state.location = 'body';
      state.names = body?.names ?? noNames;
      snapshot.body = copyBody(state, top.get('body'), body?.files ?? []);
      snapshot.mediaType = mediaType;
    }
    return snapshot;
  } catch (error) {
    if (error instanceof FilestorValidationError) throw error;
    // A throwing Proxy trap or a revoked Proxy: report where, never what.
    throw new FilestorValidationError(shape.operationId, [{ location: state.location, pointer: truncatedPointer(state.tokens, state.names), keyword: 'host-value' }]);
  }
}

/** Whether a snapshotted caller signal is already aborted, read through the
 * intrinsic `aborted` getter so no caller-defined accessor runs. */
export function signalAborted(signal: AbortSignal): boolean {
  if (!initIntrinsics()) return false;
  const value: unknown = Reflect.apply(abortedGetter!, signal, []);
  return value === true;
}

/** The own enumerable data properties of a plain configuration record
 * (prototype `Object.prototype` or `null`), or undefined when the value is
 * not such a record, has an accessor or a Proxy trap throws. No getter runs;
 * inherited properties are never read. */
export function configRecord(value: unknown): Map<string, unknown> | undefined {
  const state: GuardState = { operationId: null, location: 'input', names: noNames, tokens: [], ancestors: new Set() };
  try {
    return new Map(recordEntries(state, value));
  } catch {
    return undefined;
  }
}

const integerIn = (value: unknown, minimum: number, maximum: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;

type MutableRetry = { -readonly [Key in keyof RetrySettings]: RetrySettings[Key] };

/** Applies one retry policy field (section 9) to a policy under
 * construction. Returns the issue keyword for an unknown or out-of-range
 * field. */
function retryField(policy: MutableRetry, name: string, limit: unknown): 'range' | 'additionalProperties' | undefined {
  if (name === 'maxAttempts' && integerIn(limit, 2, 5)) policy.maxAttempts = limit;
  else if (name === 'baseDelayMs' && integerIn(limit, 1, 60_000)) policy.baseDelayMs = limit;
  else if (name === 'maxDelayMs' && integerIn(limit, 1, 300_000)) policy.maxDelayMs = limit;
  else if (name === 'maxRetryAfterMs' && integerIn(limit, 0, 300_000)) policy.maxRetryAfterMs = limit;
  else return retryKeys.includes(name) ? 'range' : 'additionalProperties';
  return undefined;
}

/** A client-level retry policy (sections 2.1 and 9): `false`, or a closed
 * plain own-property record with the per-call limits, whose missing fields
 * take their defaults. Undefined when invalid; no getter runs. */
export function clientRetryPolicy(value: unknown): RetrySettings | false | undefined {
  if (value === false) return false;
  const record = configRecord(value);
  if (record === undefined) return undefined;
  const retry = { ...retryDefaults };
  for (const [name, limit] of record) if (retryField(retry, name, limit) !== undefined) return undefined;
  return retry.maxDelayMs < retry.baseDelayMs ? undefined : Object.freeze(retry);
}

/** Copies and validates call options (section 2.2). The signal is
 * brand-checked with the intrinsic `aborted` getter; `instanceof` is not used. */
export function snapshotOptions(operationId: string | null, options: unknown): OptionsSnapshot {
  if (!initIntrinsics()) throw new FilestorConfigError('INVALID_CONFIG', operationId);
  const state: GuardState = { operationId, location: 'options', names: new Set([...optionKeys, ...retryKeys]), tokens: [], ancestors: new Set() };
  try {
    if (options === undefined) return {};
    const snapshot: { contextRevision?: string; signal?: AbortSignal; timeoutMs?: number; retry?: RetrySettings | false } = {};
    for (const [key, value] of recordEntries(state, options)) {
      state.tokens.push(key);
      if (!optionKeys.includes(key)) fail(state, 'additionalProperties');
      if (key === 'signal') {
        if (value === null || typeof value !== 'object') fail(state, 'type');
        const signal = value;
        try {
          Reflect.apply(abortedGetter!, signal, []);
        } catch {
          return fail(state, 'type');
        }
        snapshot.signal = signal as AbortSignal;
      } else if (key === 'contextRevision') {
        if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail(state, 'type');
        snapshot.contextRevision = value;
      } else if (key === 'timeoutMs') {
        if (!integerIn(value, 1, maxTimeoutMs)) fail(state, 'range');
        snapshot.timeoutMs = value;
      } else if (value === false) {
        snapshot.retry = false;
      } else {
        // A closed record; a missing field takes its default (section 9).
        const retry = { ...retryDefaults };
        for (const [name, limit] of recordEntries(state, value)) {
          state.tokens.push(name);
          const keyword = retryField(retry, name, limit);
          if (keyword !== undefined) fail(state, keyword);
          state.tokens.pop();
        }
        // maxDelayMs is at least baseDelayMs, after defaults are applied.
        if (retry.maxDelayMs < retry.baseDelayMs) fail(state, 'range');
        snapshot.retry = Object.freeze(retry);
      }
      state.tokens.pop();
    }
    return snapshot;
  } catch (error) {
    if (error instanceof FilestorValidationError) throw error;
    throw new FilestorValidationError(operationId, [{ location: 'options', pointer: truncatedPointer(state.tokens, state.names), keyword: 'host-value' }]);
  }
}
