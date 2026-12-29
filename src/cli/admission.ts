/**
 * Pure admission for `filestor call` and `filestor operations check`
 * (docs/design/cli-execution.md sections 2.4, 4.2–4.4, 6.1 and 7.2), decided
 * from contract metadata only. No I/O.
 *
 * Scope after the transfer-helpers CLI PR: operation resolution (step 2),
 * the browser-continuation table (step 4), the executability pre-check
 * (step 5), the refusals no flag can cure (step 5a, FIX-62: the
 * transfer-command refusal and capture unavailable for a capture-required
 * operation), `--confirm` (step 6), the platform and capture requirement
 * (step 7), the output requirement (step 8; steps 4 to 8 are shared with
 * the `upload`, `download` and `list` commands), the
 * `--retry` refusal (step 9), the
 * inline sensitive-input refusal (start of step 10), the capture recovery
 * table and the `operations check` report. The capture preflight itself
 * (step 11) is infrastructure (`node/capture.ts`); this module only reports
 * its result. The CLI has no exposure policy (decisions D3/D4): server
 * authorization decides, and none of these safeguards is authorization. The
 * typed client's own gate stays authoritative at dispatch.
 */
import type { CliMode, OperatorConfig } from './config.js';

type Dictionary = Readonly<Record<string, unknown>>;

/** A refusal before dispatch. `reason` is the contract reason or the
 * browser-continuation category that named it. */
export interface Refusal {
  readonly code: string;
  readonly exitCode: 2 | 3 | 4 | 8;
  readonly reason: string | undefined;
  readonly tokenConfigured: boolean | undefined;
  /** The normalized operator frontend origin, only on a browser-continuation
   * refusal and only when configured (section 4.4). */
  readonly continuationOrigin?: string | undefined;
  /** Fixed CLI guidance text, never a value (section 6.5). */
  readonly message?: string | undefined;
  /** The fixed capture-directory rule a `directory-refused` refusal failed (FIX-43). */
  readonly check?: string | undefined;
}

const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);
const object = (value: unknown): Dictionary => {
  if (!record(value)) throw new Error('Invalid catalog');
  return value;
};
// Read own enumerable data through entries; no runtime-computed member access.
const member = (value: Dictionary, key: string): unknown => Object.entries(value).find(([name]) => name === key)?.[1];
const list = (value: unknown): readonly unknown[] => {
  if (!Array.isArray(value)) throw new Error('Invalid catalog');
  return value;
};
const strings = (value: unknown): readonly string[] => {
  const items = list(value);
  if (!items.every((item) => typeof item === 'string')) throw new Error('Invalid catalog');
  return items as readonly string[];
};
const refusal = (code: string, exitCode: Refusal['exitCode'], reason?: string, tokenConfigured?: boolean): Refusal =>
  ({ code, exitCode, reason, tokenConfigured });

/** Step 2: the operation as an own key of the bundled frozen catalog. */
export function resolveOperation(catalog: Dictionary, operationId: string): Dictionary | undefined {
  return Object.hasOwn(catalog, operationId) ? object(member(catalog, operationId)) : undefined;
}

/** The section 4.4 categories (decision D8). */
export type BrowserContinuation = 'oauth-browser-owned' | 'elements-checkout' | 'session-establishment';

/**
 * The CLI-owned browser-continuation table (section 4.4, A.4), keyed by
 * operation ID. Tests check every entry against the catalog: each ID exists
 * and carries the expected risk or cookie dependence, and the contract's
 * `browser-only` operations are exactly the `oauth-browser-owned` entries
 * that the contract marks browser-only. The token-release PR re-verifies it.
 */
export const browserContinuations: ReadonlyMap<string, BrowserContinuation> = new Map<string, BrowserContinuation>([
  ['auth.signInSocial', 'oauth-browser-owned'],
  ['auth.linkSocialAccount', 'oauth-browser-owned'],
  ['invitation.startGoogle', 'oauth-browser-owned'],
  ['signup.startGoogle', 'oauth-browser-owned'],
  ['stripe.createSignupCheckout', 'elements-checkout'],
  ['stripe.createCheckout', 'elements-checkout'],
  ['auth.signInEmail', 'session-establishment'],
  ['auth.signInUsername', 'session-establishment'],
  ['auth.signUpEmail', 'session-establishment'],
  ['auth.verifyTotp', 'session-establishment'],
  ['auth.verifyOtp', 'session-establishment'],
  ['auth.verifyBackupCode', 'session-establishment'],
  ['admin.impersonateUser', 'session-establishment'],
  ['admin.stopImpersonating', 'session-establishment'],
  ['invitation.acceptWithPassword', 'session-establishment'],
  ['setup.finalize', 'session-establishment'],
  ['signup.completePaidIntent', 'session-establishment'],
]);

/** Step 4: the browser-continuation refusal, exit 8, with the fixed category
 * as its reason and the configured frontend origin, never a page path. */
export function continuationRefusal(operationId: string, frontendOrigin: string | undefined): Refusal | undefined {
  const category = browserContinuations.get(operationId);
  if (category === undefined) return undefined;
  return { code: 'USER_ACTION_REQUIRED', exitCode: 8, reason: category, tokenConfigured: undefined, continuationOrigin: frontendOrigin };
}

/** The section 7.2 mapping of an unsupported execution reason. A
 * release-gated entry (none since the token release, typed-client section
 * 15) reports `API_TOKEN_RELEASE_GATED`, with `tokenConfigured` saying
 * whether a token is set. */
export function unsupportedRefusal(reason: string, tokenConfigured: boolean): Refusal {
  if (reason === 'api-token-release-gated') return refusal('API_TOKEN_RELEASE_GATED', 3, undefined, tokenConfigured);
  if (reason === 'api-token-proof-blocked') return refusal('ACTION_REAUTH_REQUIRED', 8, reason);
  if (reason === 'session-transport-required') return refusal('BROWSER_SESSION_REQUIRED', 8, reason);
  if (reason === 'principal-not-accepted') return refusal('CREDENTIAL_NOT_ACCEPTED', 4, reason);
  // Every browser-only operation is an OAuth start in the step 4 table,
  // which runs first and adds the origin; this row maps a client error.
  if (reason === 'browser-only') return refusal('USER_ACTION_REQUIRED', 8, reason);
  if (reason === 'infrastructure' || reason === 'runtime-pending') return refusal('UNSUPPORTED_AUTH_MODE', 4, reason);
  throw new Error('Unknown execution reason');
}

function executionEntry(operation: Dictionary, mode: CliMode): Dictionary {
  const execution = object(member(operation, 'x-filestor-execution'));
  if (member(execution, 'version') !== 1) throw new Error('Unknown execution annotation');
  return object(member(object(member(execution, 'modes')), mode));
}

/** Step 5: contract executability for the configured mode. An unsupported
 * entry is named by the operation's `apiToken` entry, so the refusal is the
 * same whether or not a token is configured.
 *
 * A supported entry attaches no credential (`none`, either mode) or, since
 * the token release, the API token (`api-token`, `apiToken` mode only), so
 * the release needed no CLI change (section 3.3). Once an operation is
 * supported with `api-token`, a client without a token is refused with
 * exit 3, `API_TOKEN_REQUIRED`, never an unauthenticated call. */
export function executability(operation: Dictionary, mode: CliMode, tokenConfigured: boolean): Refusal | undefined {
  const entry = executionEntry(operation, mode);
  const state = member(entry, 'state');
  if (state === 'supported') {
    const credentials = member(entry, 'credentials');
    if (credentials === 'none' || (credentials === 'api-token' && mode === 'apiToken')) return undefined;
    throw new Error('Unknown credential attachment');
  }
  if (state !== 'unsupported') throw new Error('Unknown execution state');
  const token = executionEntry(operation, 'apiToken');
  if (mode === 'none' && member(token, 'state') === 'supported' && member(token, 'credentials') === 'api-token') {
    return refusal('API_TOKEN_REQUIRED', 3, undefined, tokenConfigured);
  }
  const reason = member(token, 'state') === 'unsupported' ? member(token, 'reason') : member(entry, 'reason');
  if (typeof reason !== 'string') throw new Error('Invalid execution reason');
  return unsupportedRefusal(reason, tokenConfigured);
}

/** The credential mode a supported call actually used (FIX-65), for the
 * result envelope's `mode`: `apiToken` only when a token is configured and
 * the operation's `apiToken` entry attaches it (`credentials:"api-token"`).
 * A public operation (`credentials:"none"`) sends no credential and never
 * reads the token, so it reports `none` whatever is configured. */
export function sentMode(operation: Dictionary, mode: CliMode): CliMode {
  return mode === 'apiToken' && member(executionEntry(operation, 'apiToken'), 'credentials') === 'api-token' ? 'apiToken' : 'none';
}

const risk = (operation: Dictionary): readonly string[] => strings(member(operation, 'x-filestor-risk'));

/** Section 4.3: `--confirm` is required exactly for `write` risk. */
export function requiresConfirm(operation: Dictionary): boolean {
  return risk(operation).includes('write');
}

/** Section 6.1 (decision D5): `secret-output` together with `write`. */
export function requiresCapture(operation: Dictionary): boolean {
  const risks = risk(operation);
  return risks.includes('secret-output') && risks.includes('write');
}

const success = (status: string): boolean => status.startsWith('2') || status.startsWith('3');

/** Section 6.1: `--capture` is admitted for an operation that requires it,
 * or that has a sensitive output entry on a success status (2xx or 3xx; an
 * entry without a status applies to every status) that is neither
 * transport-owned (`handling:"transport"`, such as `Set-Cookie`) nor an
 * input echo. Error-status entries never qualify: the client discards error
 * bodies. */
export function admitsCapture(operation: Dictionary): boolean {
  if (requiresCapture(operation)) return true;
  return list(member(object(member(operation, 'x-filestor-sensitive')), 'output')).some((value) => {
    const entry = object(value);
    const status = member(entry, 'status');
    const handling = member(entry, 'handling');
    return (status === undefined || (typeof status === 'string' && success(status))) && handling !== 'transport' && handling !== 'input-echo';
  });
}

/** The fixed guidance of a Windows capture refusal (section 6.5). */
export const capturePlatformMessage = 'Secure capture is unavailable on this platform. Use the browser flow or a trusted SDK consumer.';

/** The fixed rule names of the capture preflight and reservation
 * (`node/capture.ts`, section 6.2 and A.6), in check order. A refusal names
 * the first rule that failed, never the path or the component (FIX-43). */
export const captureDirectoryChecks: readonly string[] = ['path', 'ancestor-type', 'ancestor-owner', 'ancestor-mode', 'type', 'owner', 'mode',
  'realpath', 'unavailable', 'create', 'verify', 'identity'];

/** The step 11 refusal when the capture preflight or file reservation fails
 * (section 6.2): exit 4, `reason:"directory-refused"` and the failed rule's
 * fixed name as `check`. A name outside the list is dropped. */
export const captureDirectoryRefusal = (check: string | undefined): Refusal => ({
  code: 'CAPTURE_UNAVAILABLE', exitCode: 4, reason: 'directory-refused', tokenConfigured: undefined,
  check: check !== undefined && captureDirectoryChecks.includes(check) ? check : undefined,
});

/** A recovery operation for a capture failure after server success
 * (section 6.4, A.6). `revoke` invalidates the uncaptured result;
 * `replacement` obtains a new one through a different operation. */
export interface CaptureRecovery {
  readonly operationId: string;
  readonly relationship: 'revoke' | 'replacement';
}

/**
 * The starting recovery table (A.6), keyed by a capture-required operation
 * the CLI can reach now or after the token release. Tests check that each
 * key requires capture and each target is a different catalog key with
 * `write` risk; every other operation gets generic guidance. No entry names
 * the failed operation itself, so a non-retry-safe operation is never
 * suggested for repetition.
 */
export const captureRecoveries: ReadonlyMap<string, CaptureRecovery> = new Map<string, CaptureRecovery>([
  ['shares.create', { operationId: 'shares.revoke', relationship: 'revoke' }],
  ['signup.verifyCode', { operationId: 'signup.sendVerification', relationship: 'replacement' }],
  ['stripe.changePlan', { operationId: 'stripe.createPortalSession', relationship: 'replacement' }],
]);

/** True when any success status may answer with a byte stream, or carries
 * no inline response kind to decide from (section 5.6). */
export function streamCapable(operation: Dictionary): boolean {
  for (const [status, value] of Object.entries(object(member(operation, 'responses')))) {
    if (!success(status)) continue;
    const kind = member(object(value), 'x-filestor-response-kind');
    if (kind === 'binary' || kind === undefined || (Array.isArray(kind) && kind.includes('binary'))) return true;
  }
  return false;
}

/** True when the request body is multipart: JSON input cannot express a
 * `FilePart`, so the upload command of step 6 owns it (section 5.6, D10). */
export function transferInput(operation: Dictionary): boolean {
  const body = member(operation, 'requestBody');
  if (body === undefined) return false;
  return Object.keys(object(member(object(body), 'content'))).some((media) => media.startsWith('multipart/'));
}

/** True when the operation declares any sensitive input entry, credential or
 * personal data (section 2.3, decision D7). */
export function sensitiveInput(operation: Dictionary): boolean {
  return list(member(object(member(operation, 'x-filestor-sensitive')), 'input')).length > 0;
}

/** `x-filestor-retry-safe: true` exactly. */
export function retrySafe(operation: Dictionary): boolean {
  return member(operation, 'x-filestor-retry-safe') === true;
}

/** Step 9: `--retry` is admitted only for retry-safe operations, so an agent
 * is never told that a mutation might be replayed (section 7.4). */
export function retryRefusal(operation: Dictionary, retry: boolean): Refusal | undefined {
  return retry && !retrySafe(operation) ? refusal('RETRY_NOT_ADMITTED', 2) : undefined;
}

/** The fixed hint of `INLINE_INPUT_REFUSED` (FIX-60), a literal that names
 * no input. */
export const inlineInputHint = 'This operation takes sensitive input, which is never accepted inline on the command line. '
  + 'Pass the same JSON with --input @<file> or on stdin with --input -.';
/** Start of step 10: inline input is refused for any sensitive input entry,
 * before it is measured or parsed. */
export function inlineInputRefusal(operation: Dictionary, inline: boolean): Refusal | undefined {
  return inline && sensitiveInput(operation) ? { ...refusal('INLINE_INPUT_REFUSED', 2), message: inlineInputHint } : undefined;
}

/** The per-invocation acknowledgements and command context that admission reads. */
export interface AdmissionFlags {
  readonly confirm: boolean;
  readonly capture: boolean;
  /** A local destination for a stream result was given (`--output`, or the
   * `download` command). */
  readonly output: boolean;
  /** The command builds a multipart request from a local file (`upload`). */
  readonly transfer: boolean;
}

/**
 * Steps 4 to 8 for one operation and configuration. `flags` are the
 * caller's `--confirm` and `--capture`; `operations check` passes the values
 * the operation requires, so its report and `call` with the required flags
 * share one decision. `captureSupported` is false exactly on Windows.
 *
 * - Step 5a (FIX-62): what no flag of this command can cure comes first, so
 *   `call` without flags and `operations check` name the same refusal. A
 *   multipart request body is `TRANSFER_COMMAND_REQUIRED` (exit 2) unless
 *   the `upload` command builds it from a local file. A capture-required
 *   operation is `CAPTURE_UNAVAILABLE` (exit 4) on Windows (reason
 *   `platform-unsupported`, with fixed guidance) and where no capture
 *   directory is configured (reason `directory-not-configured`).
 * - Step 6: missing `--confirm` on `write` risk is `CONFIRMATION_REQUIRED`
 *   (exit 4); `--confirm` without `write` risk is a usage error,
 *   `CONFIRM_NOT_ADMITTED` (exit 2).
 * - Step 7: `--capture` on an operation that admits no capture is a usage
 *   error, `CAPTURE_NOT_ADMITTED` (exit 2). On Windows any other `--capture`
 *   is the step 5a platform refusal. Elsewhere a capture-required operation
 *   without `--capture` is `CAPTURE_REQUIRED` (exit 4), and an optional
 *   `--capture` without a configured directory is `CAPTURE_UNAVAILABLE`
 *   (reason `directory-not-configured`).
 * - Step 8: a stream-capable operation requires a local destination
 *   (`OUTPUT_REQUIRED`, exit 2), and a destination for any other operation
 *   is a usage error (`OUTPUT_NOT_ADMITTED`, exit 2).
 */
export function admit(operationId: string, operation: Dictionary, config: OperatorConfig, flags: AdmissionFlags,
  captureSupported: boolean): Refusal | undefined {
  const continuation = continuationRefusal(operationId, config.frontendOrigin);
  if (continuation !== undefined) return continuation;
  const executable = executability(operation, config.mode, config.tokenConfigured);
  if (executable !== undefined) return executable;
  // Step 5a (FIX-62): what no flag of this command can cure, before the
  // flags that acknowledge or route a call that can run.
  if (transferInput(operation) && !flags.transfer) return refusal('TRANSFER_COMMAND_REQUIRED', 2);
  const required = requiresCapture(operation);
  const platformRefusal: Refusal = { code: 'CAPTURE_UNAVAILABLE', exitCode: 4, reason: 'platform-unsupported', tokenConfigured: undefined,
    message: capturePlatformMessage };
  if (required && !captureSupported) return platformRefusal;
  if (required && config.captureDirectory === undefined) return refusal('CAPTURE_UNAVAILABLE', 4, 'directory-not-configured');
  const write = requiresConfirm(operation);
  if (write && !flags.confirm) return refusal('CONFIRMATION_REQUIRED', 4);
  if (!write && flags.confirm) return refusal('CONFIRM_NOT_ADMITTED', 2);
  if (flags.capture && !admitsCapture(operation)) return refusal('CAPTURE_NOT_ADMITTED', 2);
  if (flags.capture && !captureSupported) return platformRefusal;
  if (required && !flags.capture) return refusal('CAPTURE_REQUIRED', 4);
  if (flags.capture && config.captureDirectory === undefined) return refusal('CAPTURE_UNAVAILABLE', 4, 'directory-not-configured');
  const stream = streamCapable(operation);
  if (stream && !flags.output) return refusal('OUTPUT_REQUIRED', 2);
  if (!stream && flags.output) return refusal('OUTPUT_NOT_ADMITTED', 2);
  return undefined;
}

/** The value-free refusal fields an envelope or report carries. */
export function refusalFields(value: Refusal): Dictionary {
  return Object.fromEntries(Object.entries({
    code: value.code, exitCode: value.exitCode, message: value.message, reason: value.reason, check: value.check,
    tokenConfigured: value.tokenConfigured, continuationOrigin: value.continuationOrigin,
  }).filter(([, item]) => item !== undefined));
}

/** The non-mutating capture preflight result that `operations check`
 * reports: null when it does not apply (the operation admits no capture, or
 * the platform has no sink), otherwise whether a directory is configured
 * and passed the directory and ancestor-chain checks. */
export type CaptureDirectoryState = 'not-configured' | 'passed' | 'refused' | null;

/** The fixed explanation an `admitted-pending-capture` report carries
 * (FIX-54): what is still pending and what makes the admission final. */
export const pendingCaptureNote = 'Every check that can run without calling passed, including the capture directory preflight. '
  + 'Still pending is what only the call does: reserving a new capture file, reading the input and, after the server succeeds, '
  + 'writing the full result to that file. Any of these can still fail, so only the call result is final.';

/** The fixed note every `operations check` report carries beside
 * `requiredScopes` (FIX-60): check reads no token scopes and sends no
 * request, so `admitted` is not a promise that the server allows the call. */
export const scopeNote = 'operations check makes no request and does not read the token\'s scopes. requiredScopes lists the API token scopes '
  + 'the operation needs (null when no API token is accepted); the server checks them, and the caller\'s permissions, only when the operation '
  + 'is called. So admitted is not a promise: a token without these scopes gets 403 INSUFFICIENT_SCOPE.';

/** The API token scopes an operation needs, every one of them
 * (`x-filestor-auth.apiTokenScopesAll`), or null when it accepts no API
 * token. Catalog constants only (FIX-60). */
export function requiredScopes(operation: Dictionary): readonly string[] | null {
  const auth = member(operation, 'x-filestor-auth');
  if (auth === undefined) return null;
  const scopes = member(object(auth), 'apiTokenScopesAll');
  return scopes === undefined ? null : [...strings(scopes)];
}

/**
 * The `operations check` report (section 2.4): steps 4 to 8 for the current
 * configuration plus, for an operation that admits capture, the result of
 * the non-mutating capture preflight (`directory`, run by the caller). No
 * network call, input or file. `admission` is `admitted`, `refused` (with
 * the code `call` would give with the flags the report names) or, for a
 * capture-required operation whose directory passed the preflight,
 * `admitted-pending-capture`, with the fixed `admissionNote` (FIX-54;
 * otherwise null): file reservation and input acquisition can still fail at
 * call time. A stream-capable operation is reported for a
 * call with `--output`, and a multipart one for `call`, which the `upload`
 * command replaces. An operation with optional capture is reported
 * for a call without `--capture`. Configuration values never appear, apart
 * from the operator frontend origin inside a browser-continuation refusal.
 * A refused directory also reports the failed rule's fixed name
 * (`directoryCheck`, FIX-43), never the path.
 */
export function checkReport(operationId: string, operation: Dictionary, config: OperatorConfig, captureSupported: boolean,
  directory: CaptureDirectoryState, directoryCheck?: string): Dictionary {
  const refusedDirectory = directory === 'refused' ? captureDirectoryRefusal(directoryCheck) : undefined;
  const confirmRequired = requiresConfirm(operation);
  const captureRequired = requiresCapture(operation);
  const outputRequired = streamCapable(operation);
  const refused = admit(operationId, operation, config, { confirm: confirmRequired, capture: captureRequired, output: outputRequired, transfer: false },
    captureSupported)
    ?? (captureRequired && directory !== 'passed' ? captureDirectoryRefusal(refusedDirectory?.check) : undefined);
  const token = executionEntry(operation, 'apiToken');
  const execution = config.mode === 'apiToken' ? { apiToken: token } : { none: executionEntry(operation, 'none'), apiToken: token };
  return {
    version: 1,
    operationId,
    mode: config.mode,
    tokenConfigured: config.tokenConfigured,
    admission: refused !== undefined ? 'refused' : captureRequired ? 'admitted-pending-capture' : 'admitted',
    admissionNote: refused === undefined && captureRequired ? pendingCaptureNote : null,
    requiredScopes: requiredScopes(operation),
    scopeNote,
    refusal: refused === undefined ? null : refusalFields(refused),
    execution,
    tokenReleaseGated: member(token, 'state') === 'unsupported' && member(token, 'reason') === 'api-token-release-gated',
    browserContinuation: browserContinuations.get(operationId) ?? null,
    confirmRequired,
    captureRequired,
    captureAdmitted: admitsCapture(operation),
    captureAvailable: captureSupported,
    captureDirectory: directory,
    captureDirectoryCheck: refusedDirectory?.check ?? null,
    outputRequired,
    inlineInputRefused: sensitiveInput(operation),
    retrySafe: retrySafe(operation),
  };
}
