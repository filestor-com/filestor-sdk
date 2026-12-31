/**
 * Shared helper snapshots (docs/design/transfer-helpers.md sections 3.2 and
 * 3.3). Helper inputs and options are closed plain own-property records,
 * checked like the client's call options: no accessors, no unknown,
 * inherited or explicitly `undefined` keys. Values are read from data
 * descriptors only, so no getter runs, and only the copied values are used
 * afterwards. A violation is a value-free `INVALID_OPTIONS` before any I/O.
 * The `CallOptions` subset is passed to `client.call`, which validates it.
 */
import { FilestorHelperError } from '../client/index.js';
import type { AuthMode, CallOptions, Client, ExecutableOperationId, OperationId, OperationInput, OperationResult } from '../client/index.js';

/** A client whose authentication mode can execute operation `Id`. Any other
 * client is a compile-time error; the client's runtime gate stays
 * authoritative for JavaScript callers. */
export type ClientFor<M extends AuthMode, Id extends OperationId> = Client<M> & ([Id] extends [ExecutableOperationId<M>] ? unknown : never);

/** The single client method a helper uses, for one operation. Helpers do not
 * brand-check the client: a caller-supplied `call` is trusted code. */
export interface Caller<Id extends OperationId> {
  call(operationId: Id, input: OperationInput<Id>, options: CallOptions): Promise<OperationResult<Id>>;
}

// Intrinsic Blob `size` getter, captured lazily and once, never when the
// module loads, so importing the helpers cannot throw on a runtime that lacks
// Blob. It is applied only with Reflect.apply, so a Blob subclass cannot
// misreport its size.
let blobSizeGetter: (() => unknown) | undefined;
let intrinsicsReady = false;

function initIntrinsics(): boolean {
  if (intrinsicsReady) return true;
  try {
    blobSizeGetter = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')?.get;
  } catch {
    return false;
  }
  intrinsicsReady = typeof blobSizeGetter === 'function';
  return intrinsicsReady;
}

/** The intrinsic size of a genuine Blob, or undefined for any other value
 * (which the client's FilePart guard then rejects before dispatch). */
export function intrinsicBlobSize(value: unknown): number | undefined {
  if (!initIntrinsics()) return undefined;
  let size: unknown;
  try {
    size = Reflect.apply(blobSizeGetter!, value, []);
  } catch {
    return undefined;
  }
  return typeof size === 'number' ? size : undefined;
}

/** The value-free option failure of one helper. */
export const invalidOptions = (operationId: OperationId | null): FilestorHelperError => new FilestorHelperError('INVALID_OPTIONS', operationId, false, false);

const plainPrototype = (value: object): boolean => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;

/** The value of an own data property, or `missing` for an accessor. */
const missing = { missing: true } as const;
function dataValue(record: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) return missing;
  return descriptor.value;
}

/** Own enumerable data properties of a plain record, or undefined. */
function plainEntries(value: unknown): Map<string, unknown> | undefined {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !plainPrototype(value)) return undefined;
    const entries = new Map<string, unknown>();
    for (const key of Object.keys(value)) {
      const member = dataValue(value, key);
      if (member === missing) return undefined;
      entries.set(key, member);
    }
    return entries;
  } catch {
    // A throwing Proxy trap or a revoked Proxy.
    return undefined;
  }
}

/** A closed record with only `keys`, none explicitly undefined. `undefined`
 * itself is admitted only when `optional`, as an empty record. */
export function closedRecord(value: unknown, keys: readonly string[], operationId: OperationId | null, optional: boolean): Map<string, unknown> {
  if (value === undefined && optional) return new Map();
  const entries = plainEntries(value);
  if (entries === undefined) throw invalidOptions(operationId);
  for (const [key, member] of entries) if (!keys.includes(key) || member === undefined) throw invalidOptions(operationId);
  return entries;
}

/** A dense array of own data elements, copied into a fresh frozen array. */
export function denseArray(value: unknown, operationId: OperationId | null): readonly unknown[] {
  try {
    if (!Array.isArray(value)) throw invalidOptions(operationId);
    const length = dataValue(value, 'length');
    const keys = Object.keys(value);
    if (typeof length !== 'number' || keys.length !== length) throw invalidOptions(operationId);
    const items: unknown[] = [];
    for (const [index, key] of keys.entries()) {
      const item = dataValue(value, key);
      if (key !== `${index}` || item === missing) throw invalidOptions(operationId);
      items.push(item);
    }
    return Object.freeze(items);
  } catch (error) {
    if (error instanceof FilestorHelperError) throw error;
    throw invalidOptions(operationId);
  }
}

/** The keys of the `CallOptions` subset every helper accepts. */
export const callOptionKeys: readonly string[] = ['signal', 'timeoutMs', 'retry', 'contextRevision'];

/** The `CallOptions` subset of a snapshotted options record. A retry policy
 * record is copied shallowly, so no caller hook runs when a later page call
 * reads it; the client validates every field. */
export function callOptions(options: ReadonlyMap<string, unknown>, operationId: OperationId | null): CallOptions {
  const copy = new Map<string, unknown>();
  for (const key of callOptionKeys) {
    if (!options.has(key)) continue;
    const value = options.get(key);
    if (key === 'retry' && value !== false) {
      const policy = plainEntries(value);
      if (policy === undefined) throw invalidOptions(operationId);
      copy.set(key, Object.freeze(Object.fromEntries(policy)));
    } else {
      copy.set(key, value);
    }
  }
  return Object.freeze(Object.fromEntries(copy)) as CallOptions;
}

/** An optional byte limit: an integer from 0 to `Number.MAX_SAFE_INTEGER`. */
export function byteLimit(options: ReadonlyMap<string, unknown>, key: string, operationId: OperationId | null): number | undefined {
  if (!options.has(key)) return undefined;
  const value = options.get(key);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalidOptions(operationId);
  return value;
}

const ignore = (): undefined => undefined;

/** Releases the body of a result the helper rejects, at most once. Only a
 * forged client can return such a result. */
export function releaseResult(result: unknown): void {
  try {
    const body: unknown = result !== null && typeof result === 'object' ? (result as { body?: unknown }).body : undefined;
    if (body !== null && typeof body === 'object' && typeof (body as ReadableStream<Uint8Array>).cancel === 'function') {
      (body as ReadableStream<Uint8Array>).cancel().then(ignore, ignore);
    }
  } catch {
    // A body that cannot be cancelled has nothing left to release.
  }
}

/** The kind and status of a client result, read without trusting its shape. */
export function resultIs(result: unknown, kind: string, status: number): boolean {
  if (result === null || typeof result !== 'object') return false;
  const value = result as { kind?: unknown; status?: unknown };
  return value.kind === kind && value.status === status;
}
