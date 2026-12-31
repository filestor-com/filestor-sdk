/**
 * Typed-client errors (docs/design/typed-client.md section 2.5). Every error
 * has a fixed or contract-fixed message, primitive or frozen allowlisted
 * fields and no `cause`. No error keeps caller input, values, URLs,
 * `Location`, headers, cookies, tokens or bodies, and `toJSON` returns
 * exactly the allowlisted fields.
 */

export type ActionErrorCode = 'ACTION_NOT_SUPPORTED' | 'ACTION_STATE';
export type ConfigErrorCode = 'INVALID_CONFIG' | 'COOKIE_JAR_FAILED' | 'TOKEN_PROVIDER_FAILED';
export type UnsupportedErrorCode = 'UNKNOWN_OPERATION' | 'UNSUPPORTED_AUTH_MODE';
export type TransportErrorCode = 'NETWORK' | 'COOKIE_JAR_FAILED';
export type ProtocolErrorCode = 'UNEXPECTED_STATUS' | 'UNEXPECTED_REPRESENTATION' | 'BODY_TOO_LARGE' | 'MALFORMED_BODY';
/** The only network codes ever reported; the runtime's error object is dropped. */
export type NetworkCode = 'ECONNREFUSED' | 'ECONNRESET' | 'ENOTFOUND' | 'EAI_AGAIN' | 'ETIMEDOUT' | 'CERT_INVALID';
/** Codes of the transfer and pagination helpers (docs/design/transfer-helpers.md
 * section 4), including the local-file codes of `@filestor/sdk/node`. */
export type HelperErrorCode = 'INVALID_OPTIONS' | 'PAGE_LIMIT_EXCEEDED' | 'REPEATED_CURSOR' | 'SOURCE_TOO_LARGE' | 'DOWNLOAD_TOO_LARGE'
  | 'UNEXPECTED_RESULT' | 'SOURCE_NOT_FILE' | 'SOURCE_CHANGED' | 'DESTINATION_EXISTS' | 'DESTINATION_INVALID' | 'NO_REPLACE_UNAVAILABLE'
  | 'LOCAL_IO' | 'ABORTED';
/** The codes of the client's own errors (every non-helper class). */
export type ClientErrorCode = ActionErrorCode | ConfigErrorCode | UnsupportedErrorCode | 'INVALID_INPUT' | TransportErrorCode | 'TIMEOUT' | 'ABORTED' | 'HTTP'
  | ProtocolErrorCode;
/** The only local file-system codes a `LOCAL_IO` helper error reports
 * (transfer-helpers.md Appendix A.4); the runtime's error object, which
 * carries paths, is dropped. */
export type LocalCode = 'EACCES' | 'EPERM' | 'ENOENT' | 'ENOTDIR' | 'EISDIR' | 'EEXIST' | 'ENOSPC' | 'EDQUOT' | 'EROFS' | 'EBUSY' | 'EXDEV'
  | 'ENOTSUP' | 'EMFILE' | 'ENFILE' | 'EIO';
/** Why a Node file helper refused a local path (FIX-64; transfer-helpers.md
 * section 4). A `SOURCE_NOT_FILE` is `missing` (nothing exists at the path,
 * or a component of it is not a directory or loops) or `not-regular-file` (a
 * directory, FIFO or other special file). A `DESTINATION_INVALID` is
 * `not-a-file-name` (a root, `.`, `..` or a trailing separator),
 * `parent-missing` (the parent directory does not exist or loops),
 * `parent-not-directory` (a component of the parent is a file) or
 * `not-regular-file` (the destination is a symlink, directory or special
 * file). Fixed words only; never the path. */
export type LocalPathReason = 'missing' | 'not-regular-file' | 'not-a-file-name' | 'parent-missing' | 'parent-not-directory';
export type FilestorErrorCode = ActionErrorCode | ConfigErrorCode | UnsupportedErrorCode | 'INVALID_INPUT' | TransportErrorCode | 'TIMEOUT' | 'ABORTED'
  | 'HTTP' | ProtocolErrorCode | HelperErrorCode;
export type ClientMode = 'none' | 'session' | 'apiToken';
export type UnsupportedReason = 'principal-not-accepted' | 'runtime-pending' | 'api-token-release-gated'
  | 'api-token-proof-blocked' | 'session-transport-required' | 'browser-only' | 'infrastructure';
export type IssueLocation = 'path' | 'query' | 'headers' | 'body' | 'input' | 'options';

/** One value of a schema `enum`: a JSON scalar. */
export type AllowedValue = string | number | boolean | null;

/** A value-free validation issue. `pointer` stops before the first segment
 * that is not a schema-declared property name, and `keyword` is a schema or
 * guard keyword, never a message. An input `enum` failure adds
 * `allowedValues`, the contract's own `enum` list (never input), when the
 * list is short (FIX-59, `allowedValuesOf`). An input `pattern` failure adds
 * `expected`, the reviewed description of the contract's pattern, and, when
 * that pattern is a comma-separated list of a closed set, the set as
 * `allowedValues` (FIX-70, `patternHintOf`). */
export interface ValidationIssue {
  readonly location: IssueLocation;
  readonly pointer: string;
  readonly keyword: string;
  readonly expected?: string;
  readonly allowedValues?: readonly AllowedValue[];
}

/** The most `enum` values an issue lists, and the longest string value
 * (FIX-59). The contract's input enums have at most 11 values of at most 33
 * characters, apart from the 35 social sign-in providers, which are left out. */
export const maxAllowedValues = 16;
export const maxAllowedValueLength = 64;

/** A frozen copy of a schema `enum` list for an issue, or undefined when it
 * is not a nonempty array of at most `maxAllowedValues` JSON scalars (each
 * string well-formed and at most `maxAllowedValueLength` code units, each
 * number finite). One value outside the bound omits the whole list, so a
 * list is never shown partially. */
export function allowedValuesOf(value: unknown): readonly AllowedValue[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxAllowedValues) return undefined;
  const copy: AllowedValue[] = [];
  for (const item of value as readonly unknown[]) {
    if (typeof item === 'string' ? item.length > maxAllowedValueLength || !item.isWellFormed()
      : typeof item === 'number' ? !Number.isFinite(item) : typeof item !== 'boolean' && item !== null) return undefined;
    copy.push(item as AllowedValue);
  }
  return Object.freeze(copy);
}

/** What a `pattern` issue says was expected (FIX-70, typed-client section
 * 6.2.3): a fixed description of the contract pattern and, for a
 * comma-separated closed list, its members. */
export interface PatternHint {
  readonly expected: string;
  readonly allowedValues?: readonly AllowedValue[];
}

/** The longest `expected` text. */
export const maxExpectedLength = 96;

/** The permission-name pattern: at most `units` UTF-16 code units, an astral
 * code point counting twice (NativeOrganizationPermissionRequest). Built
 * here so the table key is the contract's exact pattern. */
function utf16UnitsPattern(units: number): string {
  let branches = '';
  for (let astral = 0; astral <= units / 2; astral += 1) {
    branches += (astral === 0 ? '' : '|') + '(?=[\\s\\S]{0,' + (units - astral) + '}$)[\\u0000-\\uFFFF]*(?:[^\\u0000-\\uFFFF][\\u0000-\\uFFFF]*){' + astral + '}';
  }
  return '^(?:' + branches + ')$';
}

const base64url = 'A-Z, a-z, 0-9, - and _';
const commaList = 'one or more of allowedValues, separated by commas';
/** Every input `pattern` of the contract, by its exact text, with the
 * reviewed description of what it admits (FIX-70). The keys are compared
 * with Ajv's `pattern` parameter, which is the schema's own pattern: the
 * generator enables no `$data`, so it never comes from the instance. A test
 * keeps the keys equal to the patterns the input schemas declare, and each
 * closed list equal to what its pattern admits. */
const patternHints: ReadonlyMap<string, PatternHint> = new Map<string, PatternHint>([
  ['^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-8][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$',
    { expected: 'a UUID: 8-4-4-4-12 hexadecimal digits' }],
  ['^[A-Za-z0-9_-]{21}[AQgw]$', { expected: `a 22-character ID of ${base64url}, ending in A, Q, g or w` }],
  ['^[A-Za-z0-9_-]{43}$', { expected: `43 characters of ${base64url}` }],
  ['^[A-Za-z0-9_-]{1,128}$', { expected: `1 to 128 characters of ${base64url}` }],
  ['^[A-Za-z0-9_-]{1,64}$', { expected: `1 to 64 characters of ${base64url}` }],
  ['^[A-Za-z0-9_-]{1,64}(,[A-Za-z0-9_-]{1,64})*$', { expected: `IDs of 1 to 64 characters of ${base64url}, separated by commas` }],
  ['^(me|unassigned|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$',
    { expected: 'me, unassigned or a member ID (a UUID: 8-4-4-4-12 hexadecimal digits)' }],
  ['^[A-Za-z0-9_-]+$', { expected: `characters of ${base64url}` }],
  ['^cs_[A-Za-z0-9_]+$', { expected: 'cs_ followed by letters, digits or underscores' }],
  ['^[a-z0-9]+(?:-[a-z0-9]+)*$', { expected: 'lowercase letters and digits, in words joined by single hyphens' }],
  ['^[A-Z][A-Z0-9]{1,9}$', { expected: 'an uppercase letter, then 1 to 9 uppercase letters or digits' }],
  ['^[1-9][0-9]{0,18}$', { expected: 'a positive whole number as decimal text, with no leading zero' }],
  ['^[0-9]{1,4}$', { expected: 'a whole number as 1 to 4 decimal digits of text' }],
  ['^[0-9]{4}-[0-9]{2}-[0-9]{2}$', { expected: 'a date as YYYY-MM-DD' }],
  ['^[0-9A-Fa-f]{64}$', { expected: '64 hexadecimal digits' }],
  ['^(?!\\.)(?!.*\\.\\.)([A-Za-z0-9_\'+\\-\\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$', { expected: 'an email address' }],
  ['^(backlog|todo|in_progress|done|canceled)(,(backlog|todo|in_progress|done|canceled))*$',
    { expected: commaList, allowedValues: Object.freeze(['backlog', 'todo', 'in_progress', 'done', 'canceled']) }],
  ['^[0-4](,[0-4])*$', { expected: commaList, allowedValues: Object.freeze(['0', '1', '2', '3', '4']) }],
  ['\\S', { expected: 'text with at least one non-space character' }],
  ['^[^\\S\\r\\n]*\\S[^\\r\\n]*$', { expected: 'one line with at least one non-space character' }],
  ['^[^\\u0000]*$', { expected: 'text without a NUL character' }],
  [utf16UnitsPattern(64), { expected: 'at most 64 UTF-16 code units' }],
]);
const expectedTexts: ReadonlySet<string> = new Set([...patternHints.values()].map((hint) => hint.expected));

/** The reviewed hint for a contract pattern, or undefined for any other value. */
export function patternHintOf(pattern: unknown): PatternHint | undefined {
  return typeof pattern === 'string' ? patternHints.get(pattern) : undefined;
}

/** The patterns that have a hint, for the contract drift test. */
export const hintedPatterns: readonly string[] = Object.freeze([...patternHints.keys()]);

/** `value` when it is one of the reviewed `expected` texts, else undefined:
 * an issue never carries other text. */
export function expectedOf(value: unknown): string | undefined {
  return typeof value === 'string' && expectedTexts.has(value) ? value : undefined;
}

/** A discovery link to a related operation; the client never substitutes it. */
export interface RelatedOperation {
  readonly operationId: string;
  readonly relationship: string;
  readonly substitutable: false;
}

export const maxIssues = 20;

const messages = {
  INVALID_CONFIG: 'Invalid Filestor client configuration',
  COOKIE_JAR_FAILED: 'The configured cookie jar failed',
  TOKEN_PROVIDER_FAILED: 'The configured API token provider failed',
  UNKNOWN_OPERATION: 'Unknown Filestor operation',
  UNSUPPORTED_AUTH_MODE: 'Operation is not supported in the configured authentication mode',
  INVALID_INPUT: 'Invalid Filestor operation input',
  NETWORK: 'The Filestor request failed before a response was received',
  TIMEOUT: 'The Filestor request timed out',
  ABORTED: 'The Filestor request was aborted',
  HTTP: 'The Filestor server returned an error status',
  UNEXPECTED_STATUS: 'The Filestor server returned an undeclared status',
  UNEXPECTED_REPRESENTATION: 'The Filestor response does not match the contract',
  BODY_TOO_LARGE: 'The Filestor response body exceeds the configured limit',
  MALFORMED_BODY: 'The Filestor response body is malformed',
  INVALID_OPTIONS: 'Invalid Filestor helper options',
  PAGE_LIMIT_EXCEEDED: 'The directory listing reached its page limit',
  REPEATED_CURSOR: 'The Filestor server repeated a directory cursor',
  SOURCE_TOO_LARGE: 'The upload source exceeds the byte limit',
  DOWNLOAD_TOO_LARGE: 'The download exceeds the byte limit',
  UNEXPECTED_RESULT: 'The Filestor client returned a result the operation cannot produce',
  SOURCE_NOT_FILE: 'The upload source is not a regular file',
  SOURCE_CHANGED: 'The upload source changed before it was sent',
  DESTINATION_EXISTS: 'The download destination already exists',
  DESTINATION_INVALID: 'The download destination is not a usable file path',
  NO_REPLACE_UNAVAILABLE: 'The file system cannot commit the download without replacing',
  LOCAL_IO: 'A local file operation failed',
  LOCAL_ABORTED: 'The local file operation was aborted',
} as const;

const fixedMessage = (code: FilestorErrorCode): string => code === 'ACTION_NOT_SUPPORTED' ? 'Operation is not declared for trusted continuation'
  : code === 'ACTION_STATE' ? 'The action handle cannot perform this transition' : code === 'INVALID_CONFIG' ? messages.INVALID_CONFIG
  : code === 'COOKIE_JAR_FAILED' ? messages.COOKIE_JAR_FAILED : code === 'TOKEN_PROVIDER_FAILED' ? messages.TOKEN_PROVIDER_FAILED
  : code === 'UNKNOWN_OPERATION' ? messages.UNKNOWN_OPERATION
    : code === 'UNSUPPORTED_AUTH_MODE' ? messages.UNSUPPORTED_AUTH_MODE : code === 'INVALID_INPUT' ? messages.INVALID_INPUT
      : code === 'NETWORK' ? messages.NETWORK : code === 'TIMEOUT' ? messages.TIMEOUT : code === 'ABORTED' ? messages.ABORTED
        : code === 'HTTP' ? messages.HTTP : code === 'UNEXPECTED_STATUS' ? messages.UNEXPECTED_STATUS
          : code === 'UNEXPECTED_REPRESENTATION' ? messages.UNEXPECTED_REPRESENTATION
            : code === 'BODY_TOO_LARGE' ? messages.BODY_TOO_LARGE : code === 'MALFORMED_BODY' ? messages.MALFORMED_BODY
              : code === 'INVALID_OPTIONS' ? messages.INVALID_OPTIONS : code === 'PAGE_LIMIT_EXCEEDED' ? messages.PAGE_LIMIT_EXCEEDED
                : code === 'REPEATED_CURSOR' ? messages.REPEATED_CURSOR : code === 'SOURCE_TOO_LARGE' ? messages.SOURCE_TOO_LARGE
                  : code === 'DOWNLOAD_TOO_LARGE' ? messages.DOWNLOAD_TOO_LARGE : code === 'SOURCE_NOT_FILE' ? messages.SOURCE_NOT_FILE
                    : code === 'SOURCE_CHANGED' ? messages.SOURCE_CHANGED : code === 'DESTINATION_EXISTS' ? messages.DESTINATION_EXISTS
                      : code === 'DESTINATION_INVALID' ? messages.DESTINATION_INVALID
                        : code === 'NO_REPLACE_UNAVAILABLE' ? messages.NO_REPLACE_UNAVAILABLE : code === 'LOCAL_IO' ? messages.LOCAL_IO
                          : messages.UNEXPECTED_RESULT;

export class FilestorError extends Error {
  readonly code: FilestorErrorCode;
  readonly operationId: string | null;
  readonly outcomeUnknown: boolean;

  protected constructor(name: string, code: FilestorErrorCode, operationId: string | null, outcomeUnknown: boolean, message?: string) {
    super(message ?? fixedMessage(code));
    this.name = name;
    this.code = code;
    this.operationId = operationId;
    this.outcomeUnknown = outcomeUnknown;
  }

  toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message, operationId: this.operationId, outcomeUnknown: this.outcomeUnknown };
  }
}

/** Local action admission or lifecycle refusal; no dispatch occurred. */
export class FilestorActionError extends FilestorError {
  declare readonly code: ActionErrorCode;
  constructor(code: ActionErrorCode, operationId: string) {
    super('FilestorActionError', code, operationId, false);
  }
}

/** Invalid client configuration, a missing runtime capability or (session
 * mode, PR 4) a custom cookie jar or (apiToken mode, section 15) the token
 * provider failing before dispatch. Never after I/O. */
export class FilestorConfigError extends FilestorError {
  declare readonly code: ConfigErrorCode;

  constructor(code: ConfigErrorCode = 'INVALID_CONFIG', operationId: string | null = null) {
    super('FilestorConfigError', code, operationId, false);
  }
}

/** An unknown operation, or one the configured mode cannot execute. */
export class FilestorUnsupportedError extends FilestorError {
  readonly mode: ClientMode | null;
  readonly reason: UnsupportedReason | null;
  readonly related: readonly RelatedOperation[];

  declare readonly code: UnsupportedErrorCode;

  constructor(code: UnsupportedErrorCode, operationId: string | null, mode: ClientMode | null,
    reason: UnsupportedReason | null, related: readonly RelatedOperation[] = []) {
    // A caller-supplied unknown ID is never kept: it could be a credential
    // passed in the wrong position.
    super('FilestorUnsupportedError', code, code === 'UNKNOWN_OPERATION' ? null : operationId, false);
    this.mode = mode;
    this.reason = code === 'UNKNOWN_OPERATION' ? null : reason;
    this.related = Object.freeze(related.map((entry) => Object.freeze({
      operationId: entry.operationId, relationship: entry.relationship, substitutable: false as const,
    })));
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), mode: this.mode, reason: this.reason, related: this.related };
  }
}

/** Input or call options rejected before credentials or network access. */
export class FilestorValidationError extends FilestorError {
  declare readonly code: 'INVALID_INPUT';
  readonly issues: readonly ValidationIssue[];

  constructor(operationId: string | null, issues: readonly ValidationIssue[]) {
    super('FilestorValidationError', 'INVALID_INPUT', operationId, false);
    this.issues = Object.freeze(issues.slice(0, maxIssues).map((issue) => {
      const expected = issue.keyword === 'pattern' ? expectedOf(issue.expected) : undefined;
      const allowedValues = issue.keyword === 'enum' || expected !== undefined ? allowedValuesOf(issue.allowedValues) : undefined;
      return Object.freeze({ location: issue.location, pointer: issue.pointer, keyword: issue.keyword, ...(expected === undefined ? {} : { expected }),
        ...(allowedValues === undefined ? {} : { allowedValues }) });
    }));
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), issues: this.issues };
  }
}

const networkCodes: readonly NetworkCode[] = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'CERT_INVALID'];

/** `fetch` rejected, the body stream failed or (session mode) a cookie jar
 * failed after dispatch. `outcomeUnknown` is true when the request was
 * dispatched and the operation is not retry-safe. */
export class FilestorTransportError extends FilestorError {
  declare readonly code: TransportErrorCode;
  readonly networkCode: NetworkCode | null;

  constructor(code: TransportErrorCode, operationId: string, outcomeUnknown: boolean, networkCode: string | null = null) {
    super('FilestorTransportError', code, operationId, outcomeUnknown);
    let known: NetworkCode | null = null;
    for (const value of networkCodes) if (value === networkCode) known = value;
    this.networkCode = known;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), networkCode: this.networkCode };
  }
}

/** The per-attempt deadline was reached. */
export class FilestorTimeoutError extends FilestorError {
  declare readonly code: 'TIMEOUT';

  constructor(operationId: string, outcomeUnknown: boolean) {
    super('FilestorTimeoutError', 'TIMEOUT', operationId, outcomeUnknown);
  }
}

/** The caller's signal aborted the request. */
export class FilestorAbortError extends FilestorError {
  declare readonly code: 'ABORTED';

  constructor(operationId: string, outcomeUnknown: boolean) {
    super('FilestorAbortError', 'ABORTED', operationId, outcomeUnknown);
  }
}

/**
 * The value-free part of a Board error body (typed-client section 2.5): for a
 * 409 revision conflict, the conflicting field names, as the contract
 * declares them, with each field's current revision for
 * `BOARD_FIELD_CONFLICT`, or the current `settingsRev` for
 * `BOARD_SETTINGS_CONFLICT`; for a Board image refusal that names its upload
 * (FIX-50), the UUID `assetId`; for a 409 `BOARD_QUESTION_CHANGED` (FIX-55),
 * the open question's UUID `openQuestionCommentId`. Field values are never kept.
 */
export type HttpConflict =
  | { readonly fields: Readonly<Record<string, { readonly revision: string }>> }
  | { readonly settingsRev: string }
  | { readonly assetId: string }
  | { readonly openQuestionCommentId: string };

/** Private user guidance. Only the response decoder records validated challenges.
 * A regular error projection, serialization or forged HTTP error has no contents. */
export interface AgentContext {
  /** Present on labelled guidance, including an empty invalidation. */
  readonly precedence?: 'team';
  readonly revision: string;
  readonly items: readonly {
    readonly source?: 'team' | 'personal';
    readonly type: 'notes' | 'files' | 'issues' | 'boards';
    readonly priority: number;
    readonly instruction: string;
  }[];
}
export const agentContexts = new WeakMap<FilestorHttpError, AgentContext>();

/** A declared error status or `default`. `message` is the contract-fixed text
 * for that status when the decoded body matches it, else `HTTP <status>`;
 * free-form server text is never copied. `conflict` is the schema-checked,
 * value-free revision conflict of a Board 409, the asset a Board image
 * refusal names or the open question a stale Mark answered names, else null. */
export class FilestorHttpError extends FilestorError {
  static agentContextFor(error: unknown): AgentContext | undefined {
    return agentContexts.get(error as FilestorHttpError);
  }

  declare readonly code: 'HTTP';
  readonly status: number;
  readonly serverCode: string | null;
  readonly retryAfterMs: number | null;
  readonly conflict: HttpConflict | null;

  constructor(operationId: string, outcomeUnknown: boolean, status: number, serverCode: string | null, message: string | null, retryAfterMs: number | null,
    conflict: HttpConflict | null = null) {
    super('FilestorHttpError', 'HTTP', operationId, outcomeUnknown, message ?? 'HTTP ' + status);
    this.status = status;
    this.serverCode = serverCode;
    this.retryAfterMs = retryAfterMs;
    this.conflict = conflict;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), status: this.status, serverCode: this.serverCode, retryAfterMs: this.retryAfterMs, conflict: this.conflict };
  }
}

/** A response the contract does not admit. `status` is the received status;
 * `issues` are value-free validation issues for a schema mismatch. */
export class FilestorProtocolError extends FilestorError {
  declare readonly code: ProtocolErrorCode;
  readonly status: number | null;
  readonly issues: readonly ValidationIssue[];

  constructor(code: ProtocolErrorCode, operationId: string, outcomeUnknown: boolean, status: number | null, issues: readonly ValidationIssue[] = []) {
    super('FilestorProtocolError', code, operationId, outcomeUnknown);
    this.status = status;
    this.issues = Object.freeze(issues.slice(0, maxIssues).map((issue) => Object.freeze({
      location: issue.location, pointer: issue.pointer, keyword: issue.keyword,
    })));
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), status: this.status, issues: this.issues };
  }
}

const helperCodes: readonly HelperErrorCode[] = ['INVALID_OPTIONS', 'PAGE_LIMIT_EXCEEDED', 'REPEATED_CURSOR', 'SOURCE_TOO_LARGE',
  'DOWNLOAD_TOO_LARGE', 'UNEXPECTED_RESULT', 'SOURCE_NOT_FILE', 'SOURCE_CHANGED', 'DESTINATION_EXISTS', 'DESTINATION_INVALID',
  'NO_REPLACE_UNAVAILABLE', 'LOCAL_IO', 'ABORTED'];
const clientCodes: readonly ClientErrorCode[] = ['INVALID_CONFIG', 'COOKIE_JAR_FAILED', 'TOKEN_PROVIDER_FAILED', 'UNKNOWN_OPERATION', 'UNSUPPORTED_AUTH_MODE',
  'INVALID_INPUT', 'NETWORK', 'TIMEOUT', 'ABORTED', 'HTTP', 'UNEXPECTED_STATUS', 'UNEXPECTED_REPRESENTATION', 'BODY_TOO_LARGE', 'MALFORMED_BODY'];
const localCodes: readonly LocalCode[] = ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'ENOSPC', 'EDQUOT', 'EROFS', 'EBUSY',
  'EXDEV', 'ENOTSUP', 'EMFILE', 'ENFILE', 'EIO'];
/** The `reason` each helper code admits (FIX-64); every other code has none. */
const pathReasons: ReadonlyMap<HelperErrorCode, readonly LocalPathReason[]> = new Map<HelperErrorCode, readonly LocalPathReason[]>([
  ['SOURCE_NOT_FILE', ['missing', 'not-regular-file']],
  ['DESTINATION_INVALID', ['not-a-file-name', 'parent-missing', 'parent-not-directory', 'not-regular-file']],
]);

/** A transfer or pagination helper failure (docs/design/transfer-helpers.md
 * section 4). Client errors raised inside a helper pass through unchanged;
 * this class reports only the helper's own failures. It carries no value,
 * path, cursor, URL, `Location` or bytes. `performed` is true when the
 * failure happened after a dispatched operation had already succeeded at the
 * server (for example a capped download body), and false for option and
 * preflight failures before dispatch. `operationId` is the catalog key of the
 * helper's operation, or null when the helper is not bound to one.
 * `localCode` is an allowlisted file-system code of a `LOCAL_IO` failure,
 * and null for every other code. `temporaryRemains` is true when a Node
 * file helper could not remove its temporary file before the commit point
 * (the file is left in the destination directory), and false otherwise.
 * `clientCode` is the code of a client error that `downloadToFile` replaced
 * with `LOCAL_IO` because its temporary file could not be removed, and null
 * otherwise. `reason` says why a `SOURCE_NOT_FILE` or `DESTINATION_INVALID`
 * refused its path (`LocalPathReason`), and is null for every other code. */
export class FilestorHelperError extends FilestorError {
  declare readonly code: HelperErrorCode;
  readonly performed: boolean;
  readonly localCode: LocalCode | null;
  readonly temporaryRemains: boolean;
  readonly clientCode: ClientErrorCode | null;
  readonly reason: LocalPathReason | null;

  constructor(code: HelperErrorCode, operationId: string | null, outcomeUnknown: boolean, performed: boolean, localCode: string | null = null,
    temporaryRemains = false, clientCode: string | null = null, reason: string | null = null) {
    // An unknown code is never kept: the vocabulary is closed.
    let known: HelperErrorCode = 'UNEXPECTED_RESULT';
    for (const value of helperCodes) if (value === code) known = value;
    // A local abort is not a request abort, so it has its own fixed message.
    super('FilestorHelperError', known, operationId, outcomeUnknown === true, known === 'ABORTED' ? messages.LOCAL_ABORTED : undefined);
    this.performed = performed === true;
    let local: LocalCode | null = null;
    if (known === 'LOCAL_IO') for (const value of localCodes) if (value === localCode) local = value;
    this.localCode = local;
    this.temporaryRemains = temporaryRemains === true;
    let client: ClientErrorCode | null = null;
    if (known === 'LOCAL_IO') for (const value of clientCodes) if (value === clientCode) client = value;
    this.clientCode = client;
    let why: LocalPathReason | null = null;
    for (const value of pathReasons.get(known) ?? []) if (value === reason) why = value;
    this.reason = why;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), performed: this.performed, localCode: this.localCode, temporaryRemains: this.temporaryRemains, clientCode: this.clientCode,
      reason: this.reason };
  }
}

const escapeToken = (token: string): string => token.replaceAll('~', '~0').replaceAll('/', '~1');

/** Projects decoded instance-path tokens to a JSON Pointer that keeps only the
 * leading run of schema-declared property names. Array indexes and
 * caller-chosen keys end the pointer, so no caller-chosen key is disclosed. */
export function truncatedPointer(tokens: readonly string[], names: ReadonlySet<string>): string {
  let pointer = '';
  for (const token of tokens) {
    if (!names.has(token)) break;
    pointer += '/' + escapeToken(token);
  }
  return pointer;
}

/** Decodes an RFC 6901 instance pointer into its tokens. */
export function pointerTokens(pointer: string): string[] {
  if (pointer === '') return [];
  return pointer.slice(1).split('/').map((token) => token.replaceAll('~1', '/').replaceAll('~0', '~'));
}
