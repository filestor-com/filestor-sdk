/**
 * The MCP admission rule and the frozen tool table
 * (docs/design/mcp-execution.md sections 4.3 and 5, decisions D2, D4 and D5,
 * Appendix A.2). A pure function of the frozen catalog, the generated input
 * schemas and the validated operator configuration. The server evaluates it
 * once at startup; `tools/list` returns exactly the table and `tools/call`
 * dispatches only names in it, so a hidden operation has no callable name.
 * The two composite file tools (section 11) have their own gates and frozen
 * table, evaluated the same way, and so does the composite Board work-context
 * tool (docs/design/board-agent-workflow.md section 3).
 *
 * The policy is MCP process policy, not authorization: the server still
 * decides every call, and the typed client's own gate stays authoritative at
 * dispatch.
 */
import type { ExecutionMode, OperatorConfiguration } from './config.js';

type Dictionary = Readonly<Record<string, unknown>>;

/** A refusal in section 5.2 order, with value-free fields only. */
export interface Refusal {
  readonly code: string;
  /** The contract reason of an unsupported execution entry. */
  readonly reason?: string;
  /** Whether a token is configured, for the token refusals. */
  readonly tokenConfigured?: boolean;
}

/** One admitted operation tool. */
export interface ToolEntry {
  readonly name: string;
  readonly operationId: string;
  readonly operation: Dictionary;
  /** The generated input schema from `@filestor/sdk/contract` (decision D8). */
  readonly inputSchema: Dictionary;
  readonly retrySafe: boolean;
}

/** Private context is an additional result on already admitted token tools.
 * The board composite starts with boardIssues.get. */
export function allowsAgentContext(entry: ToolEntry | FileToolEntry | BoardToolEntry, configuration: OperatorConfiguration): boolean {
  if (configuration.mode !== 'apiToken' || !configuration.policy.tiers.includes('read-sensitive')) return false;
  if ('reads' in entry) return true;
  const responses = member(entry.operation, 'responses');
  return responses !== null && typeof responses === 'object' && Object.hasOwn(responses, '428');
}

/** The fixed tool names an operation tool may never take (A.2). */
export const fixedToolNames: readonly string[] = ['filestor_operations_list', 'filestor_operations_describe', 'filestor_operations_check',
  'filestor_upload_local_file', 'filestor_download_to_local_file', 'filestor_board_work_context'];
/** The three MCP exposure tiers (section 5.1), the closed vocabulary of
 * `FILESTOR_MCP_EXPOSURE`. */
export const mcpTiers: readonly string[] = ['read-safe', 'read-sensitive', 'opt-in'];
/** The six risk categories an operator may enable (section 5.1), the closed
 * vocabulary of `FILESTOR_MCP_RISKS`. Each is an independent gate. */
export const enableableRisks: readonly string[] = ['write', 'destructive', 'public-sharing', 'access-control', 'billing', 'administration'];
/** Never enableable for operation tools in the initial release (section
 * 5.1): naming one in the environment refuses startup, and an operation in
 * such a tier or with such a risk is never admitted. */
export const restrictedTiers: readonly string[] = ['trusted-sdk', 'browser-only', 'infrastructure'];
export const restrictedRisks: readonly string[] = ['credential-input', 'secret-output', 'infrastructure'];

const record = (value: unknown): value is Dictionary => value !== null && typeof value === 'object' && !Array.isArray(value);
const object = (value: unknown): Dictionary => {
  if (!record(value)) throw new Error('INVALID_METADATA');
  return value;
};
// Read own enumerable data through entries; no runtime-computed member access.
export const member = (value: Dictionary, key: string): unknown => Object.entries(value).find(([name]) => name === key)?.[1];
const strings = (value: unknown): readonly string[] => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) throw new Error('INVALID_METADATA');
  return value as readonly string[];
};
const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('INVALID_METADATA');
  return value;
};

/** `filestor_` and the operation ID with each `.` replaced by `_` (A.2). */
export const toolName = (operationId: string): string => 'filestor_' + operationId.split('.').join('_');
const namePattern = /^[A-Za-z0-9_]{1,64}$/u;

export const exposureOf = (operation: Dictionary): string => text(member(operation, 'x-filestor-exposure'));
export const risksOf = (operation: Dictionary): readonly string[] => strings(member(operation, 'x-filestor-risk'));
export const domainOf = (operation: Dictionary): string => text(member(operation, 'x-filestor-domain'));
export const retrySafe = (operation: Dictionary): boolean => member(operation, 'x-filestor-retry-safe') === true;

const success = (status: string): boolean => status.startsWith('2') || status.startsWith('3');

/** True when any success status may answer with bytes, or carries no inline
 * response kind to decide from: such an operation has no JSON result. */
export function binaryOutput(operation: Dictionary): boolean {
  for (const [status, value] of Object.entries(object(member(operation, 'responses')))) {
    if (!success(status)) continue;
    const kind = member(object(value), 'x-filestor-response-kind');
    if (kind === 'binary' || kind === undefined || (Array.isArray(kind) && kind.includes('binary'))) return true;
  }
  return false;
}

/** True when the request body is multipart: a `FilePart` has no JSON form. */
export function multipartInput(operation: Dictionary): boolean {
  const body = member(operation, 'requestBody');
  if (body === undefined) return false;
  return Object.keys(object(member(object(body), 'content'))).some((media) => media.startsWith('multipart/'));
}

/** The operation's `x-filestor-execution` entry for a client mode. */
export function executionEntry(operation: Dictionary, mode: ExecutionMode): Dictionary {
  const execution = object(member(operation, 'x-filestor-execution'));
  if (member(execution, 'version') !== 1) throw new Error('INVALID_METADATA');
  return object(member(object(member(execution, 'modes')), mode));
}

/** True when the `apiToken` entry waits for the token release. */
export function tokenReleaseGated(operation: Dictionary): boolean {
  const token = executionEntry(operation, 'apiToken');
  return member(token, 'state') === 'unsupported' && member(token, 'reason') === 'api-token-release-gated';
}

/** The CLI's section 7.2 codes for an unsupported execution reason. */
export function unsupportedRefusal(reason: string, tokenConfigured: boolean): Refusal {
  if (reason === 'api-token-release-gated') return { code: 'API_TOKEN_RELEASE_GATED', tokenConfigured };
  if (reason === 'api-token-proof-blocked') return { code: 'ACTION_REAUTH_REQUIRED', reason };
  if (reason === 'session-transport-required') return { code: 'BROWSER_SESSION_REQUIRED', reason };
  if (reason === 'principal-not-accepted') return { code: 'CREDENTIAL_NOT_ACCEPTED', reason };
  if (reason === 'browser-only') return { code: 'USER_ACTION_REQUIRED', reason };
  if (reason === 'infrastructure' || reason === 'runtime-pending') return { code: 'UNSUPPORTED_AUTH_MODE', reason };
  throw new Error('INVALID_METADATA');
}

/**
 * Rule 5 (section 4.3): the release gate, exactly the CLI's. A supported
 * entry attaches no credential, or, after the token release, the API token
 * in `apiToken` mode only. A configured token never turns a token-mapped
 * operation into an unauthenticated call: an unsupported entry is named by
 * the operation's `apiToken` entry, and once released, a token-mapped
 * operation in `none` mode is `API_TOKEN_REQUIRED`.
 */
export function executability(operation: Dictionary, mode: ExecutionMode, tokenConfigured: boolean): Refusal | undefined {
  const entry = executionEntry(operation, mode);
  const state = member(entry, 'state');
  if (state === 'supported') {
    const credentials = member(entry, 'credentials');
    if (credentials === 'none' || (credentials === 'api-token' && mode === 'apiToken')) return undefined;
    throw new Error('INVALID_METADATA');
  }
  if (state !== 'unsupported') throw new Error('INVALID_METADATA');
  const token = executionEntry(operation, 'apiToken');
  if (mode === 'none' && member(token, 'state') === 'supported' && member(token, 'credentials') === 'api-token') {
    return { code: 'API_TOKEN_REQUIRED', tokenConfigured };
  }
  const reason = member(token, 'state') === 'unsupported' ? member(token, 'reason') : member(entry, 'reason');
  return unsupportedRefusal(text(reason), tokenConfigured);
}

/** Rule 4: the allowlist is unset, or names the operation or its domain. */
export function allowlisted(operationId: string, operation: Dictionary, configuration: OperatorConfiguration): boolean {
  const list = configuration.policy.operations;
  return list === undefined || list.includes(operationId) || list.includes(domainOf(operation));
}

/**
 * The section 5.2 admission rule, refusing with the first failed rule:
 * 1. execution configured (`EXECUTION_NOT_CONFIGURED`);
 * 2. an enabled tier (`EXPOSURE_RESTRICTED` for a tier that is never
 *    enableable, else `EXPOSURE_NOT_ENABLED`);
 * 3. every risk category enabled (`RISK_NOT_ENABLED`);
 * 4. the allowlist (`NOT_IN_ALLOWLIST`);
 * 5. executable in the configured mode (the CLI's codes);
 * 6. a JSON tool: no binary success (`BINARY_OUTPUT_UNSUPPORTED`) and no
 *    multipart body (`TRANSFER_TOOL_REQUIRED`).
 */
export function admission(operationId: string, operation: Dictionary, configuration: OperatorConfiguration): Refusal | undefined {
  const mode = configuration.mode;
  if (mode === null) return { code: 'EXECUTION_NOT_CONFIGURED' };
  const exposure = exposureOf(operation);
  if (!mcpTiers.includes(exposure)) return { code: 'EXPOSURE_RESTRICTED' };
  if (!configuration.policy.tiers.includes(exposure)) return { code: 'EXPOSURE_NOT_ENABLED' };
  // A never-enableable risk always refuses, whatever the enabled list holds.
  if (!risksOf(operation).every((risk) => enableableRisks.includes(risk) && configuration.policy.risks.includes(risk))) return { code: 'RISK_NOT_ENABLED' };
  if (!allowlisted(operationId, operation, configuration)) return { code: 'NOT_IN_ALLOWLIST' };
  const executable = executability(operation, mode, configuration.tokenConfigured);
  if (executable !== undefined) return executable;
  if (binaryOutput(operation)) return { code: 'BINARY_OUTPUT_UNSUPPORTED' };
  if (multipartInput(operation)) return { code: 'TRANSFER_TOOL_REQUIRED' };
  return undefined;
}

/**
 * Evaluates the admission rule over the whole catalog into the frozen tool
 * table, sorted by operation ID. Fails closed (throws, so the server does
 * not start) on a name outside `^[A-Za-z0-9_]{1,64}$`, a duplicate, a
 * collision with a fixed tool name, or an admitted operation without a
 * generated input schema.
 */
export function toolTable(catalog: Dictionary, inputSchemas: Dictionary, configuration: OperatorConfiguration): readonly ToolEntry[] {
  const names = new Set(fixedToolNames);
  const operationIds = Object.keys(catalog).sort();
  // Every catalog name is checked before any admission, so a collision
  // fails startup whatever the policy.
  for (const operationId of operationIds) {
    const name = toolName(operationId);
    if (!namePattern.test(name) || names.has(name)) throw new Error('INVALID_TOOL_NAME');
    names.add(name);
  }
  const entries: ToolEntry[] = [];
  for (const operationId of operationIds) {
    const operation = object(member(catalog, operationId));
    if (admission(operationId, operation, configuration) !== undefined) continue;
    if (!Object.hasOwn(inputSchemas, operationId)) throw new Error('INVALID_METADATA');
    entries.push(Object.freeze({ name: toolName(operationId), operationId, operation, inputSchema: object(member(inputSchemas, operationId)),
      retrySafe: retrySafe(operation) }));
  }
  return Object.freeze(entries);
}

/** A composite file tool (section 11): the direction of its transfer. */
export type Transfer = 'upload' | 'download';

/** One listed file tool. */
export interface FileToolEntry {
  readonly name: string;
  /** The operation the tool reaches through `@filestor/sdk/node`. */
  readonly operationId: string;
  readonly operation: Dictionary;
  readonly transfer: Transfer;
  readonly retrySafe: boolean;
}

/** The two composite file tools and the operations they serve (section
 * 11.1), in listing order. */
export const fileTools: readonly (readonly [name: string, operationId: string, transfer: Transfer])[] = [
  ['filestor_upload_local_file', 'files.upload', 'upload'],
  ['filestor_download_to_local_file', 'files.content', 'download'],
];

/**
 * The file-tool gates (sections 6.1 and 11.1), applied separately from
 * operation-tool admission and refusing with the first failed gate:
 * 1. execution configured (`EXECUTION_NOT_CONFIGURED`);
 * 2. operator roots configured (`ROOTS_NOT_CONFIGURED`);
 * 3. executable in the configured mode, the release gate of section 4.3
 *    (`API_TOKEN_RELEASE_GATED` for a release-gated entry, none since the
 *    token release);
 * 4. for the upload tool only, its own tier and risks, as an operation tool's
 *    (`EXPOSURE_RESTRICTED`, `EXPOSURE_NOT_ENABLED`, `RISK_NOT_ENABLED`):
 *    `opt-in` with `write` and `destructive` in the contract today;
 * 5. the allowlist, by the operation ID or its domain (`NOT_IN_ALLOWLIST`).
 * The download tool has no tier or risk gate: it is the one reviewed
 * exception to the never-enableable rule (section 5.1, decision D13), and it
 * never surfaces the signed `Location` of `files.content`.
 */
export function fileToolAdmission(transfer: Transfer, operationId: string, operation: Dictionary, configuration: OperatorConfiguration)
  : Refusal | undefined {
  const mode = configuration.mode;
  if (mode === null) return { code: 'EXECUTION_NOT_CONFIGURED' };
  if (configuration.roots.length === 0) return { code: 'ROOTS_NOT_CONFIGURED' };
  const executable = executability(operation, mode, configuration.tokenConfigured);
  if (executable !== undefined) return executable;
  if (transfer === 'upload') {
    const exposure = exposureOf(operation);
    if (!mcpTiers.includes(exposure)) return { code: 'EXPOSURE_RESTRICTED' };
    if (!configuration.policy.tiers.includes(exposure)) return { code: 'EXPOSURE_NOT_ENABLED' };
    if (!risksOf(operation).every((risk) => enableableRisks.includes(risk) && configuration.policy.risks.includes(risk))) return { code: 'RISK_NOT_ENABLED' };
  }
  if (!allowlisted(operationId, operation, configuration)) return { code: 'NOT_IN_ALLOWLIST' };
  return undefined;
}

/** The frozen file-tool table, evaluated once at startup with the operation
 * tool table. Fails closed when a served operation is missing. */
export function fileToolTable(catalog: Dictionary, configuration: OperatorConfiguration): readonly FileToolEntry[] {
  const entries: FileToolEntry[] = [];
  for (const [name, operationId, transfer] of fileTools) {
    const operation = object(member(catalog, operationId));
    if (fileToolAdmission(transfer, operationId, operation, configuration) !== undefined) continue;
    entries.push(Object.freeze({ name, operationId, operation, transfer, retrySafe: retrySafe(operation) }));
  }
  return Object.freeze(entries);
}

/** The composite Board work-context tool (board-agent-workflow.md section 3). */
export const boardToolName = 'filestor_board_work_context';
/** Every operation the work context reads, in dispatch order. */
export const boardToolOperations: readonly string[] = ['boardIssues.get', 'boardComments.list', 'boardComments.get', 'boardPullRequests.list'];

/** The listed Board work-context tool. */
export interface BoardToolEntry {
  readonly name: string;
  /** The context's first read, which names its envelope. */
  readonly operationId: string;
  /** Every operation the tool reads. */
  readonly reads: readonly string[];
  readonly retrySafe: false;
}

/**
 * The Board work-context tool's admission: the section 5.2 rule of every
 * operation it reads, in dispatch order, so the tool is listed only when the
 * operator policy would list each read as an operation tool (same tier,
 * risk, allowlist and executability gates). The first refusal is returned
 * with the read it names; otherwise the tool is absent, never partial.
 */
export function boardToolAdmission(catalog: Dictionary, configuration: OperatorConfiguration)
  : { readonly operationId: string; readonly refusal: Refusal } | undefined {
  for (const operationId of boardToolOperations) {
    const refusal = admission(operationId, object(member(catalog, operationId)), configuration);
    if (refusal !== undefined) return { operationId, refusal };
  }
  return undefined;
}

/** The frozen Board tool table: the one tool, or nothing. */
export function boardToolTable(catalog: Dictionary, configuration: OperatorConfiguration): readonly BoardToolEntry[] {
  if (boardToolAdmission(catalog, configuration) !== undefined) return Object.freeze([]);
  return Object.freeze([Object.freeze({ name: boardToolName, operationId: 'boardIssues.get', reads: boardToolOperations, retrySafe: false as const })]);
}
