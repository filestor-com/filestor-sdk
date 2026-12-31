/**
 * The `@filestor/sdk` root entry (docs/design/typed-client.md section 2.1):
 * public exports only. Clients execute in the `none`, `session` and
 * `apiToken` modes, with opt-in retry for retry-safe operations; an
 * `apiToken` client attaches its provider's bearer token to token-mapped
 * operations (section 15). The helper error class is
 * part of the client's closed error hierarchy (docs/design/transfer-helpers.md
 * section 4).
 */
import { createMemoryCookieJar } from './cookies.js';
import {
  FilestorAbortError, FilestorActionError, FilestorConfigError, FilestorError, FilestorHelperError, FilestorHttpError, FilestorProtocolError, FilestorTimeoutError,
  FilestorTransportError, FilestorUnsupportedError, FilestorValidationError,
} from './errors.js';
import { createActionClient, createClient } from './transport.js';

/** Get private guidance for a genuine server challenge. Never log the result. */
export const agentContextFor = FilestorHttpError.agentContextFor;

export {
  createActionClient, createClient, createMemoryCookieJar, FilestorAbortError, FilestorActionError, FilestorConfigError, FilestorError, FilestorHelperError, FilestorHttpError,
  FilestorProtocolError, FilestorTimeoutError, FilestorTransportError, FilestorUnsupportedError, FilestorValidationError,
};
export type { CookieJar, MemoryCookieJar, MemoryCookieJarOptions } from './cookies.js';
export type {
  ActionErrorCode, AgentContext, AllowedValue, ClientErrorCode, ClientMode, ConfigErrorCode, FilestorErrorCode, HelperErrorCode, HttpConflict, IssueLocation, LocalCode, LocalPathReason, NetworkCode, ProtocolErrorCode, RelatedOperation, TransportErrorCode,
  UnsupportedErrorCode, UnsupportedReason, ValidationIssue,
} from './errors.js';
export type {
  ActionClient, ActionClientConfig, ActionHandle, ActionInput, ActionObservation, ActionOperationId, ActionRequestResult, ActionState, ApiTokenClientConfig, ApiTokenProvider, AuthMode, CallOptions, Client, ClientConfig, DataResult, EmptyResult, ExecutableOperationId,
  FetchFunction, FilePart, NoneClientConfig, OperationInput, OperationResult, Outcome, RedirectResult, RetryPolicy, SessionClientConfig,
  StreamResult,
} from './types.js';
export type { OperationId } from '../contract.js';
