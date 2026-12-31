/**
 * The client and its transport (docs/design/typed-client.md sections 2.2,
 * 3.3, 4 and 7). `call` checks the operation ID with `typeof`, snapshots
 * call options, gates on the frozen catalog, snapshots and validates input,
 * prepares the request and dispatches it through the captured fetch with
 * `redirect: 'manual'`. The URL is captured once as a string. Each attempt
 * has a cancellable deadline that is cleared in `finally` on every exit; for
 * a stream it covers only the headers.
 *
 * A multipart plan (section 5.7) is opened for each attempt as a streamed
 * body with a fresh boundary. It is dispatched with `duplex: 'half'` and
 * `redirect: 'error'`, the one mode in which Node's fetch does not clone and
 * retain the body, and which also never follows a redirect; the transport
 * sets its Content-Type and exact Content-Length. The encoder is released in
 * the attempt's `finally` on every exit. A source failure is `NETWORK` with
 * no network code, after the deadline and caller-signal checks.
 *
 * Credentials: `none` and `apiToken` clients send no `Cookie` and ignore
 * `Set-Cookie`. An `apiToken` client calls its token provider once per
 * attempt of an operation whose `apiToken` entry has `credentials:"api-token"`
 * and sends exactly `Authorization: Bearer <token>` (section 15); a public
 * operation sends no credential. The provider runs under the attempt's
 * deadline and caller signal, before dispatch. A `session` client asks its
 * jar for the `Cookie` header before dispatch and hands every `Set-Cookie`
 * line of every response, including redirects and error statuses, to the jar
 * before the result or error is produced. Jar callbacks are untrusted: each
 * runs inside a guard, receives a fresh copy of the request URL and must be
 * synchronous. Only the bearer token of an `apiToken` client is ever sent as
 * `Authorization`. A configured `Filestor-Client` label is sent on exactly
 * the attempts that carry that bearer token, and on no other request.
 *
 * Retry (section 9) is opt-in and applies only to operations whose
 * `x-filestor-retry-safe` is true; any other operation is dispatched once
 * whatever the policy. Every attempt is dispatched from the same captured
 * URL string, asks the jar afresh (so cookies set by a failed attempt apply
 * to the next), has its own deadline and checks the caller signal first.
 */
import { operationCatalog } from '../contract.js';
import { actionHandle } from './action.js';
import { actionClientSettings, clientSettings, resolvedClientLabel } from './config.js';
import type { ClientSettings, JarCallbacks } from './config.js';
import { cookieStringValid, systemNow } from './cookies.js';
import {
  FilestorAbortError, FilestorConfigError, FilestorTimeoutError, FilestorTransportError, FilestorUnsupportedError, FilestorValidationError,
} from './errors.js';
import type { FilestorError } from './errors.js';
import { decide, decideAction } from './gate.js';
import { openMultipart, systemMultipartSources } from './multipart.js';
import type { MultipartPlan, MultipartSources, OpenedMultipart } from './multipart.js';
import { decodeResponse, discardBody } from './response.js';
import type { ActionResponseContext, ClientResult, WireResponse } from './response.js';
import { retryDelay, systemRetrySources } from './retry.js';
import type { RetrySources } from './retry.js';
import { prepare } from './serialize.js';
import { pinnedTokenProvider, providerToken } from './token.js';
import type { PreparedRequest } from './serialize.js';
import { signalAborted, snapshotInput, snapshotOptions } from './snapshot.js';
import type { OptionsSnapshot } from './snapshot.js';
import type { ActionClient, ActionClientConfig, ActionOperationId, ApiTokenClientConfig, AuthMode, Client, ClientConfig, NoneClientConfig, SessionClientConfig } from './types.js';
import { inputShape, refuseForeignCapabilityHeaders, validateInput } from './validate.js';

// TLS certificate failures are reported as one allowlisted code.
const certificateCodes: readonly string[] = ['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID'];
// Methods that never carry Origin, as in a browser.
const originFreeMethods: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];

function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  for (const [name, member] of Object.entries(value)) if (name === key) return member;
  return undefined;
}

/** The code of a fetch rejection's cause, mapped onto the allowlist by the
 * error class. The rejection itself, which can carry the request URL, is
 * never kept. */
function networkCode(error: unknown): string | null {
  try {
    const cause: unknown = error !== null && typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined;
    const code: unknown = cause !== null && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
    if (typeof code !== 'string') return null;
    if (certificateCodes.includes(code)) return 'CERT_INVALID';
    return code === 'UND_ERR_CONNECT_TIMEOUT' ? 'ETIMEDOUT' : code;
  } catch {
    return null;
  }
}

/** The status, a copied Headers and the body of whatever fetch returned, or
 * undefined when it is not response-shaped. */
function wireOf(response: unknown): WireResponse | undefined {
  try {
    if (response === null || typeof response !== 'object') return undefined;
    const value = response as Response;
    const status: unknown = value.status;
    const body: unknown = value.body;
    const headers = new Headers(value.headers);
    if (typeof status !== 'number') return undefined;
    if (body !== null && (typeof body !== 'object' || typeof (body as ReadableStream<Uint8Array>).getReader !== 'function')) return undefined;
    return { status, headers, body: body as ReadableStream<Uint8Array> | null };
  } catch {
    return undefined;
  }
}

/** A returned object or function, which includes every promise and thenable.
 * It is dropped without being touched: observing a caller promise would run
 * caller hooks. */
const objectLike = (value: unknown): boolean => (typeof value === 'object' && value !== null) || typeof value === 'function';

/** The jar's Cookie header for one attempt, before dispatch. A throw, a
 * returned promise, or a value that is not undefined or a valid cookie-string
 * of at most 8 KiB is `COOKIE_JAR_FAILED` with `outcomeUnknown:false`. An
 * empty string sends no header. */
function jarCookieHeader(jar: JarCallbacks, href: string, operationId: string): string | undefined {
  const read = jar.cookieHeader;
  let value: unknown;
  try {
    value = read(new URL(href), systemNow());
  } catch {
    throw new FilestorConfigError('COOKIE_JAR_FAILED', operationId);
  }
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !cookieStringValid(value)) throw new FilestorConfigError('COOKIE_JAR_FAILED', operationId);
  return value;
}

/** Hands a response's Set-Cookie lines to the jar, after dispatch. A throw
 * or a returned object (including a promise) is `COOKIE_JAR_FAILED`, raised
 * after the body is released. */
function applyJarCookies(jar: JarCallbacks, href: string, wire: WireResponse, operationId: string, retrySafe: boolean): void {
  const lines = wire.headers.getSetCookie();
  if (lines.length === 0) return;
  const apply = jar.applySetCookie;
  let failed: boolean;
  try {
    failed = objectLike(apply(new URL(href), lines, systemNow()));
  } catch {
    failed = true;
  }
  if (failed) {
    discardBody(wire);
    throw new FilestorTransportError('COOKIE_JAR_FAILED', operationId, !retrySafe);
  }
}

/** True when an `apiToken` client must attach its bearer token: the
 * operation's `apiToken` entry is supported with `credentials:"api-token"`.
 * Any other shape attaches nothing. */
function bearerRequired(settings: ClientSettings, operation: object): boolean {
  if (settings.mode !== 'apiToken' || settings.token === undefined) return false;
  const entry = field(field(field(operation, 'x-filestor-execution'), 'modes'), 'apiToken');
  return field(entry, 'state') === 'supported' && field(entry, 'credentials') === 'api-token';
}

/** What one attempt observed about its own failure. */
interface AttemptTrace {
  /** fetch itself rejected: a network error with no response. */
  unanswered: boolean;
}

/**
 * Dispatches one attempt and decodes its response. In session mode the jar
 * supplies `Cookie` and receives `Set-Cookie`; no other mode attaches
 * credentials. `Origin` is sent on requests other than GET, HEAD and OPTIONS
 * whenever a trusted frontend Origin is configured: always in session mode,
 * optionally in none mode, never in apiToken mode.
 */
async function attempt(settings: ClientSettings, operationId: string, operation: object, retrySafe: boolean, href: string,
  prepared: PreparedRequest, options: OptionsSnapshot, sources: RetrySources, multipartSources: MultipartSources,
  trace: AttemptTrace, action?: ActionResponseContext): Promise<ClientResult> {
  // A pre-aborted caller signal fails before any timer, credential, jar
  // callback or fetch: nothing was dispatched by this attempt (section 7.3).
  if (options.signal !== undefined && signalAborted(options.signal)) throw new FilestorAbortError(operationId, false);
  const jar = settings.jar;
  const headers = new Headers();
  for (const [name, value] of Object.entries(prepared.headers)) headers.set(name, value);
  if (settings.frontendOrigin !== undefined && !originFreeMethods.includes(prepared.method)) headers.set('Origin', settings.frontendOrigin);
  if (jar !== undefined) {
    const cookie = jarCookieHeader(jar, href, operationId);
    if (cookie !== undefined) headers.set('Cookie', cookie);
  }
  // A multipart plan is opened for this attempt only, after every other
  // pre-dispatch step that can fail: a boundary that collides five times is
  // INVALID_INPUT before any timer or dispatch. Nothing is read before fetch
  // pulls the body.
  const plan: MultipartPlan | undefined = prepared.body !== null && typeof prepared.body === 'object' ? prepared.body : undefined;
  const opened: OpenedMultipart | undefined = plan === undefined ? undefined : openMultipart(operationId, plan, multipartSources);
  if (opened !== undefined) {
    // Transport-owned (section 4.5): never taken from input.
    headers.set('Content-Type', opened.contentType);
    headers.set('Content-Length', `${opened.contentLength}`);
  }
  const controller = new AbortController();
  const deadline = Object.freeze({ deadline: true });
  const timer = setTimeout(() => { controller.abort(deadline); }, options.timeoutMs ?? settings.timeoutMs);
  let dispatched = false;
  try {
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal]);
    // Which signal fired decides timeout versus caller abort. Only then is a
    // source failure of a streamed body reported, as NETWORK with no code.
    const failure = (error: unknown): FilestorError => {
      const outcomeUnknown = dispatched && !retrySafe;
      if (signal.aborted) {
        return signal.reason === deadline ? new FilestorTimeoutError(operationId, outcomeUnknown) : new FilestorAbortError(operationId, outcomeUnknown);
      }
      return new FilestorTransportError('NETWORK', operationId, outcomeUnknown, opened?.sourceFailed() === true ? null : networkCode(error));
    };
    // The caller may abort between the check above and this point only
    // through its own synchronous code, such as a jar callback; nothing has
    // been dispatched yet.
    if (signal.aborted) throw failure(null);
    // Section 15.3: the provider runs once per attempt, under this attempt's
    // deadline and the caller signal, before dispatch. Its token lives only in
    // this attempt's headers.
    const provider = settings.token;
    const contextEligible = action === undefined && bearerRequired(settings, operation)
      && field(field(operation, 'responses'), '428') !== undefined;
    if (provider !== undefined && (action !== undefined || bearerRequired(settings, operation))) {
      // The Filestor-Client label goes exactly where the bearer token goes
      // (board-agent-workflow.md section 2). A getter is resolved first, so
      // an invalid label is INVALID_CONFIG before the provider or dispatch.
      const label = settings.clientLabel === undefined ? undefined : resolvedClientLabel(settings.clientLabel, operationId);
      const token = await providerToken(provider, settings.origin, signal, operationId);
      if (token === undefined || signal.aborted) throw failure(null);
      headers.set('Authorization', `Bearer ${token}`);
      if (contextEligible && options.contextRevision !== undefined) headers.set('Filestor-Context-Revision', options.contextRevision);
      if (label !== undefined) headers.set('Filestor-Client', label);
    }
    let init: RequestInit;
    if (opened !== undefined) {
      // A redirect answer becomes a fetch rejection (NETWORK); no redirect is
      // ever followed (section 5.7, decision D9).
      const streamed: RequestInit & { readonly duplex: 'half' } = {
        method: prepared.method, headers, body: opened.body, redirect: 'error', duplex: 'half', signal,
      };
      init = streamed;
    } else {
      init = typeof prepared.body === 'string'
        ? { method: prepared.method, headers, body: prepared.body, redirect: 'manual', signal }
        : { method: prepared.method, headers, redirect: 'manual', signal };
    }
    const dispatch = settings.fetch;
    let response: unknown;
    try {
      dispatched = true;
      response = await dispatch(href, init);
    } catch (error) {
      trace.unanswered = true;
      throw failure(error);
    }
    const wire = wireOf(response);
    if (wire === undefined) throw new FilestorTransportError('NETWORK', operationId, !retrySafe);
    // Set-Cookie takes effect on every status, before the result or error:
    // a cookie cleared on a 402 or set on a 302 must apply, including to
    // the next attempt of a retry.
    if (jar !== undefined) applyJarCookies(jar, href, wire, operationId, retrySafe);
    return await decodeResponse({
      operationId, operation, retrySafe, contextEligible, maxJsonBytes: settings.maxJsonBytes, maxErrorBodyBytes: settings.maxErrorBodyBytes,
      failure: () => failure(null), now: sources.now, ...(action === undefined ? {} : { action }),
    }, wire);
  } finally {
    // Aborting fetch does not cancel a stream body, so the encoder releases
    // its source here on every exit, before the deadline is cleared.
    opened?.release();
    clearTimeout(timer);
  }
}

/**
 * Executes one prepared request: the internal transport seam. The per-call
 * `retry` option, `false` included, overrides the client-level policy. A
 * policy applies only when the operation is retry-safe; any other operation
 * is dispatched exactly once. Between attempts the loop sleeps for the
 * backoff or a valid `Retry-After`; the sleep ends early when the caller's
 * signal aborts, and the next attempt's pre-dispatch check then throws
 * `FilestorAbortError`. `sources` and `multipartSources` are test seams: the
 * client always uses the system clock, randomness, timers, CSPRNG boundary
 * and intrinsic Blob stream.
 */
export async function send(settings: ClientSettings, operationId: string, operation: object, prepared: PreparedRequest,
  options: OptionsSnapshot, sources: RetrySources = systemRetrySources,
  multipartSources: MultipartSources = systemMultipartSources, action?: ActionResponseContext): Promise<ClientResult> {
  const retrySafe = action === undefined && field(operation, 'x-filestor-retry-safe') === true;
  // A non-retry-safe operation is never replayed, whatever the policy.
  const policy = retrySafe ? options.retry ?? settings.retry : false;
  // Captured once; every attempt is dispatched from this string only, and
  // each jar callback receives its own copy, so a jar cannot redirect it.
  const href = prepared.url.href;
  // Sleeps listen to a signal derived from the caller's, never to the
  // caller's object, so no caller-defined listener method runs.
  let sleepSignal: AbortSignal | undefined;
  for (let count = 1; ; count += 1) {
    const trace: AttemptTrace = { unanswered: false };
    try {
      return await attempt(settings, operationId, operation, retrySafe, href, prepared, options, sources, multipartSources, trace, action);
    } catch (error) {
      const delay = policy === false ? null : retryDelay(policy, count, error, trace.unanswered, sources.random);
      if (delay === null) throw error;
      if (options.signal !== undefined) sleepSignal ??= AbortSignal.any([options.signal]);
      await sources.sleep(delay, sleepSignal);
    }
  }
}

/** Creates a client bound to one origin and one authentication mode.
 * Configuration is validated before any I/O. */
export function createClient(config: NoneClientConfig): Client<'none'>;
export function createClient(config: SessionClientConfig): Client<'session'>;
export function createClient(config: ApiTokenClientConfig): Client<'apiToken'>;
export function createClient(config: ClientConfig): Client<AuthMode>;
export function createClient(config: ClientConfig): Client<AuthMode> {
  const settings = clientSettings(config);
  async function call(operationId: unknown, input?: unknown, options?: unknown): Promise<ClientResult> {
    // typeof first, so property-key coercion never reaches caller code; an
    // unknown ID is never kept.
    if (typeof operationId !== 'string') throw new FilestorUnsupportedError('UNKNOWN_OPERATION', null, settings.mode, null);
    const known = Object.hasOwn(operationCatalog, operationId) ? operationId : null;
    const callOptions = snapshotOptions(known, options);
    // The gate admits only credentials this mode can attach: none for none
    // clients, the session jar for session clients, and none or the bearer
    // token (section 15) for apiToken clients.
    const decision = decide(operationCatalog, operationId, settings.mode);
    const snapshot = snapshotInput(inputShape(decision.operationId), input);
    validateInput(decision.operationId, snapshot);
    // L1d decision D18: a capability header outside its branch's principal is
    // refused before the cookie jar or fetch.
    refuseForeignCapabilityHeaders(decision.operationId, decision.operation, decision.mode, snapshot);
    const prepared = prepare(decision.operationId, decision.operation, snapshot, settings.origin);
    return send(settings, decision.operationId, decision.operation, prepared, callOptions);
  }
  return Object.freeze({ call }) as unknown as Client<AuthMode>;
}


/** Trusted action composition. Only canonical registry entries reach this path. */
export function createActionClient(config: ActionClientConfig): ActionClient {
  const captured = actionClientSettings(config);
  const make = (operationId: unknown, input: unknown) => {
    const decision = decideAction(operationCatalog, operationId);
    const id = decision.operationId;
    const snapshot = snapshotInput(inputShape(id, true), input);
    if (snapshot.headers !== undefined) throw new FilestorValidationError(id, [{ location: 'headers', pointer: '', keyword: 'forbidden' }]);
    validateInput(id, snapshot, true);
    const prepared = prepare(id, decision.operation, snapshot, captured.transport.origin);
    const original = captured.transport.token;
    if (original === undefined) throw new FilestorConfigError('INVALID_CONFIG', id);
    const settings = Object.freeze({ ...captured.transport, token: pinnedTokenProvider(original, id), retry: false as const });
    const lifecycle = (operationId: string, reference: string, options: unknown) => {
      const callOptions = snapshotOptions(operationId, options);
      const selected = decide(operationCatalog, operationId, 'apiToken');
      const input = snapshotInput(inputShape(operationId), { path: { id: reference } });
      validateInput(operationId, input);
      return send(settings, operationId, selected.operation, prepare(operationId, selected.operation, input, settings.origin), callOptions);
    };
    return actionHandle(id as ActionOperationId, captured.frontendOrigin, {
      request: (options, receive) => send(settings, id, decision.operation, prepared, snapshotOptions(id, options), undefined, undefined, { receive }),
      status: (reference, options) => lifecycle('apiToken.actionProof.get', reference, options),
      cancel: (reference, options) => lifecycle('apiToken.actionProof.cancel', reference, options),
      redeem: (reference, options) => send(settings, id, decision.operation,
        { ...prepared, headers: Object.freeze({ ...prepared.headers, 'X-Filestor-Action-Proof': reference }) },
        snapshotOptions(id, options), undefined, undefined, {}),
    });
  };
  return Object.freeze({ prepare: make }) as unknown as ActionClient;
}
