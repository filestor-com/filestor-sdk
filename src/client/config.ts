/**
 * Client configuration (docs/design/typed-client.md sections 2.1, 4 and 8).
 * `clientSettings` checks the runtime, then validates a closed own-property
 * configuration record before any I/O. Violations throw `INVALID_CONFIG`
 * with no echoed values. Captured values cannot change after construction.
 *
 * `auth` is a closed discriminated union: `none`; `session` with a cookie
 * jar and a required `frontendOrigin`; or `apiToken` with a token provider
 * whose own data-property `getToken` function is captured once (section
 * 15.3); the provider object itself is not kept. A field of
 * another mode is `INVALID_CONFIG`. `retry` is `false` (the default) or a
 * closed retry policy (section 9) whose missing fields take their defaults.
 *
 * `clientLabel` (docs/design/board-agent-workflow.md section 2) is the
 * `Filestor-Client` label, `name[/version]` in the server's grammar, or a
 * synchronous getter returning one. A string is validated here; a getter is
 * captured once and called per attempt by `resolvedClientLabel`, as a plain
 * function with no receiver. An invalid label is `INVALID_CONFIG`, never
 * truncated or rewritten.
 */
import { bindMemoryJar } from './cookies.js';
import { FilestorConfigError } from './errors.js';
import type { ClientMode } from './errors.js';
import { normalizedOrigin } from './serialize.js';
import { clientRetryPolicy, configRecord, initIntrinsics } from './snapshot.js';
import type { RetrySettings } from './snapshot.js';
import type { TokenProvider } from './token.js';
import type { FetchFunction } from './types.js';

/** The two callbacks of a session-mode cookie jar, captured once. They are
 * called as plain functions, never with the jar as receiver. */
export interface JarCallbacks {
  readonly cookieHeader: (url: URL, now: number) => unknown;
  readonly applySetCookie: (url: URL, setCookieLines: readonly string[], now: number) => unknown;
}

export interface ClientSettings {
  readonly mode: ClientMode;
  /** The normalized API origin, with no path. */
  readonly origin: string;
  /** The trusted frontend Origin, sent on requests other than GET, HEAD and
   * OPTIONS when set. Required in session mode, absent in apiToken mode. */
  readonly frontendOrigin: string | undefined;
  /** The session cookie jar; set exactly in session mode. */
  readonly jar: JarCallbacks | undefined;
  /** The token provider's `getToken`; set exactly in apiToken mode. */
  readonly token: TokenProvider | undefined;
  readonly fetch: FetchFunction;
  readonly timeoutMs: number;
  readonly maxJsonBytes: number;
  readonly maxErrorBodyBytes: number;
  /** The client-level retry policy, used when a call sets none. It applies
   * only to retry-safe operations. */
  readonly retry: RetrySettings | false;
  /** The validated `Filestor-Client` label, or its captured getter. Sent only
   * where the bearer token is (transport). */
  readonly clientLabel: string | ClientLabelGetter | undefined;
}

/** A synchronous `Filestor-Client` label getter, called with no receiver. */
export type ClientLabelGetter = () => unknown;

const configKeys: readonly string[] = ['baseUrl', 'frontendOrigin', 'auth', 'allowLocalhostHttp', 'fetch', 'timeoutMs', 'maxJsonBytes',
  'maxErrorBodyBytes', 'retry', 'clientLabel'];
const defaults = { timeoutMs: 60_000, maxJsonBytes: 16 * 1024 * 1024, maxErrorBodyBytes: 64 * 1024 } as const;

const invalid = (): never => { throw new FilestorConfigError('INVALID_CONFIG'); };

const integerIn = (value: unknown, minimum: number, maximum: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;

/** The server's `Filestor-Client` grammar, `name[/version]`: name
 * `^[a-z][a-z0-9-]{0,31}$`, version `^[0-9A-Za-z.+-]{1,32}$` (filestor-web
 * 2e38e8d, middleware/board-work-attribution.ts:10-11). */
const clientLabelGrammar = /^[a-z][a-z0-9-]{0,31}(?:\/[0-9A-Za-z.+-]{1,32})?$/;
const clientLabelValid = (value: unknown): value is string => typeof value === 'string' && clientLabelGrammar.test(value);

/** The label for one attempt that sends the bearer token. A getter's throw,
 * non-string result (a promise included, which is never observed) or value
 * outside the grammar is `INVALID_CONFIG`, before dispatch. */
export function resolvedClientLabel(label: string | ClientLabelGetter, operationId: string): string {
  if (typeof label === 'string') return label;
  let value: unknown;
  try {
    value = label();
  } catch {
    throw new FilestorConfigError('INVALID_CONFIG', operationId);
  }
  if (!clientLabelValid(value)) throw new FilestorConfigError('INVALID_CONFIG', operationId);
  return value;
}

/** Node 22 and 24 provide every global the client needs; any other runtime
 * lacking one fails closed with INVALID_CONFIG instead of failing later. The
 * streamed multipart encoder (section 5.7) needs TextEncoder and
 * crypto.getRandomValues; FormData is no longer used (decision D11). */
function runtimeReady(): boolean {
  try {
    return typeof fetch === 'function' && typeof Headers === 'function' && typeof Headers.prototype.getSetCookie === 'function'
      && typeof Blob === 'function' && typeof AbortSignal === 'function'
      && typeof AbortSignal.any === 'function' && typeof AbortController === 'function' && typeof ReadableStream === 'function'
      && typeof URL === 'function' && typeof URLSearchParams === 'function' && typeof TextDecoder === 'function'
      && typeof TextEncoder === 'function' && typeof crypto.getRandomValues === 'function'
      && typeof String === 'function' && typeof String.prototype.isWellFormed === 'function';
  } catch {
    return false;
  }
}

interface AuthSettings {
  readonly mode: ClientMode;
  readonly jar: JarCallbacks | undefined;
  readonly token: TokenProvider | undefined;
  /** The jar object, bound to the origin once everything else is valid. */
  readonly jarObject: object | undefined;
}

/** A cookie jar: a plain own-property record whose `cookieHeader` and
 * `applySetCookie` are own data-property functions. No getter runs. */
function jarCallbacks(value: unknown): { readonly callbacks: JarCallbacks; readonly object: object } {
  const jar = configRecord(value);
  const cookieHeader = jar?.get('cookieHeader'), applySetCookie = jar?.get('applySetCookie');
  if (typeof cookieHeader !== 'function' || typeof applySetCookie !== 'function') return invalid();
  return {
    callbacks: Object.freeze({ cookieHeader: cookieHeader as JarCallbacks['cookieHeader'], applySetCookie: applySetCookie as JarCallbacks['applySetCookie'] }),
    object: value as object,
  };
}

/** The `auth` member: a closed record per mode. */
function authSettings(value: unknown): AuthSettings {
  const auth = configRecord(value);
  if (auth === undefined) return invalid();
  const mode = auth.get('mode');
  const keys = [...auth.keys()].sort();
  if (mode === 'none' && keys.length === 1) return { mode, jar: undefined, token: undefined, jarObject: undefined };
  if (mode === 'session' && keys.length === 2 && keys[0] === 'cookies') {
    const { callbacks, object } = jarCallbacks(auth.get('cookies'));
    return { mode, jar: callbacks, token: undefined, jarObject: object };
  }
  if (mode === 'apiToken' && keys.length === 2 && keys[1] === 'token') {
    // Only the own data-property function is captured; it is called later as
    // a plain function, never with the provider as receiver.
    const provider = configRecord(auth.get('token'));
    const getToken = provider?.get('getToken');
    if (typeof getToken !== 'function') return invalid();
    return { mode, jar: undefined, token: getToken as TokenProvider, jarObject: undefined };
  }
  return invalid();
}

/** Validates a configuration and captures everything the client needs. */
export function clientSettings(config: unknown): ClientSettings {
  if (!runtimeReady() || !initIntrinsics()) return invalid();
  const record = configRecord(config);
  if (record === undefined) return invalid();
  // Closed keys; an explicit `undefined` is not an omission.
  for (const [key, value] of record) if (!configKeys.includes(key) || value === undefined) invalid();
  const auth = authSettings(record.get('auth'));
  const allowLocalhostHttp = record.get('allowLocalhostHttp') ?? false;
  if (typeof allowLocalhostHttp !== 'boolean') return invalid();
  const baseUrl = record.get('baseUrl');
  const origin = typeof baseUrl === 'string' ? normalizedOrigin(baseUrl, allowLocalhostHttp) : undefined;
  if (origin === undefined) return invalid();
  let frontendOrigin: string | undefined;
  if (record.has('frontendOrigin')) {
    // apiToken clients send no Origin.
    if (auth.mode === 'apiToken') return invalid();
    const raw = record.get('frontendOrigin');
    frontendOrigin = typeof raw === 'string' ? normalizedOrigin(raw, allowLocalhostHttp) : undefined;
    if (frontendOrigin === undefined) return invalid();
  } else if (auth.mode === 'session') {
    return invalid();
  }
  // The default fetch is captured once, here, and never reread.
  const fetchFunction = record.has('fetch') ? record.get('fetch') : globalThis.fetch;
  if (typeof fetchFunction !== 'function') return invalid();
  const timeoutMs = record.get('timeoutMs') ?? defaults.timeoutMs;
  const maxJsonBytes = record.get('maxJsonBytes') ?? defaults.maxJsonBytes;
  const maxErrorBodyBytes = record.get('maxErrorBodyBytes') ?? defaults.maxErrorBodyBytes;
  if (!integerIn(timeoutMs, 1, 600_000) || !integerIn(maxJsonBytes, 1024, 256 * 1024 * 1024)
    || !integerIn(maxErrorBodyBytes, 0, 1024 * 1024)) return invalid();
  const retry = record.has('retry') ? clientRetryPolicy(record.get('retry')) : false;
  if (retry === undefined) return invalid();
  // A string is checked now; a getter is captured and checked per attempt.
  const label = record.get('clientLabel');
  if (label !== undefined && typeof label !== 'function' && !clientLabelValid(label)) return invalid();
  const clientLabel = label as string | ClientLabelGetter | undefined;
  // A memory jar binds to this origin last, so an invalid configuration never
  // binds it; one already bound to another origin is refused.
  if (auth.jarObject !== undefined && bindMemoryJar(auth.jarObject, origin) === 'conflict') return invalid();
  return Object.freeze({
    mode: auth.mode, origin, frontendOrigin, jar: auth.jar, token: auth.token, fetch: fetchFunction as FetchFunction, timeoutMs, maxJsonBytes,
    maxErrorBodyBytes, retry, clientLabel,
  });
}

/** The explicit action API owns a handoff origin, never an HTTP Origin header. */
export function actionClientSettings(config: unknown): { readonly transport: ClientSettings; readonly frontendOrigin: string } {
  if (!runtimeReady() || !initIntrinsics()) return invalid();
  const record = configRecord(config);
  if (record === undefined) return invalid();
  const raw = record.get('frontendOrigin');
  const frontendOrigin = typeof raw === 'string' ? normalizedOrigin(raw, record.get('allowLocalhostHttp') === true) : undefined;
  if (frontendOrigin === undefined) return invalid();
  const transport = clientSettings(Object.fromEntries([...record].filter(([key]) => key !== 'frontendOrigin')));
  if (transport.mode !== 'apiToken') return invalid();
  return Object.freeze({ transport, frontendOrigin });
}
