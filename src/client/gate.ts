/**
 * The pure execution gate (docs/design/typed-client.md section 3.3). `decide`
 * reads only contract metadata: it runs before input is read, before any
 * credential provider and before `fetch`. It never substitutes another
 * operation, falls back to another mode or rewrites a payload.
 */
import { FilestorActionError, FilestorConfigError, FilestorUnsupportedError } from './errors.js';
import type { ClientMode, RelatedOperation, UnsupportedReason } from './errors.js';

export type Credentials = 'none' | 'session-cookies' | 'api-token';

export interface Decision {
  readonly operationId: string;
  readonly operation: object;
  readonly mode: ClientMode;
  readonly credentials: Credentials;
}

const modes: readonly ClientMode[] = ['none', 'session', 'apiToken'];
const reasons: readonly UnsupportedReason[] = ['principal-not-accepted', 'runtime-pending', 'api-token-release-gated',
  'api-token-proof-blocked', 'session-transport-required', 'browser-only', 'infrastructure'];
// The credentials each mode may attach (section 3.2 rules 3-5).
const admitted = new Map<ClientMode, readonly Credentials[]>([['none', ['none']], ['session', ['session-cookies']], ['apiToken', ['none', 'api-token']]]);

/** Own enumerable data of a metadata record, looked up by exact key. */
function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  for (const [name, member] of Object.entries(value)) if (name === key) return member;
  return undefined;
}

const isRecord = (value: unknown): value is object => value !== null && typeof value === 'object' && !Array.isArray(value);

type ModeEntry = { readonly state: 'supported'; readonly credentials: Credentials } | { readonly state: 'unsupported'; readonly reason: UnsupportedReason };

/** The mode entry of one operation, or `runtime-pending` when this client
 * does not understand the operation's execution or proof metadata version. */
function modeEntry(operation: unknown, mode: ClientMode): ModeEntry {
  const pending = { state: 'unsupported', reason: 'runtime-pending' } as const;
  const execution = field(operation, 'x-filestor-execution');
  if (field(execution, 'version') !== 1) return pending;
  // x-filestor-proof version 1 is the only proof version this client understands.
  const proof = field(operation, 'x-filestor-proof');
  if (proof !== undefined && field(proof, 'version') !== 1) return pending;
  const entry = field(field(execution, 'modes'), mode);
  if (!isRecord(entry)) return pending;
  const state = field(entry, 'state');
  if (state === 'supported') {
    const credentials = field(entry, 'credentials');
    const allowed = admitted.get(mode) ?? [];
    for (const value of allowed) {
      // Since the token release (section 15) an apiToken client attaches
      // the provider's token for `api-token` entries.
      if (value === credentials) {
        return { state: 'supported', credentials: value };
      }
    }
    return pending;
  }
  const reason = field(entry, 'reason');
  for (const value of reasons) if (value === reason) return { state: 'unsupported', reason: value };
  return pending;
}

/** Operations whose v2 logical action names `operationId` as related legacy
 * and which are supported in `mode`. Discovery links only. */
function relatedOperations(entries: readonly (readonly [string, unknown])[], operationId: string, mode: ClientMode): RelatedOperation[] {
  const related: RelatedOperation[] = [];
  for (const [id, operation] of entries) {
    const legacy = field(field(operation, 'x-filestor-logical-action'), 'relatedLegacy');
    if (!Array.isArray(legacy) || modeEntry(operation, mode).state !== 'supported') continue;
    for (const link of legacy) {
      const relationship = field(link, 'relationship');
      if (field(link, 'operationId') === operationId && typeof relationship === 'string') {
        related.push({ operationId: id, relationship, substitutable: false });
      }
    }
  }
  return related.sort((a, b) => a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0);
}

/**
 * Decides whether `operationId` executes in `mode` against `catalog`. The ID
 * is checked with `typeof` before any lookup, so property-key coercion never
 * reaches caller code, and it is looked up as an own catalog key.
 */
export function decide(catalog: object, operationId: unknown, mode: ClientMode): Decision {
  if (typeof operationId !== 'string') throw new FilestorUnsupportedError('UNKNOWN_OPERATION', null, mode, null);
  if (!modes.includes(mode)) throw new FilestorConfigError();
  if (!Object.hasOwn(catalog, operationId)) throw new FilestorUnsupportedError('UNKNOWN_OPERATION', null, mode, null);
  const entries = Object.entries(catalog);
  let operation: unknown;
  for (const [id, value] of entries) if (id === operationId) operation = value;
  if (!isRecord(operation)) throw new FilestorUnsupportedError('UNKNOWN_OPERATION', null, mode, null);
  const entry = modeEntry(operation, mode);
  if (entry.state === 'unsupported') {
    throw new FilestorUnsupportedError('UNSUPPORTED_AUTH_MODE', operationId, mode, entry.reason, relatedOperations(entries, operationId, mode));
  }
  return { operationId, operation, mode, credentials: entry.credentials };
}


/** Separate canonical admission; it never changes generic execution metadata. */
export function decideAction(catalog: object, operationId: unknown): Decision {
  if (typeof operationId !== 'string' || !Object.hasOwn(catalog, operationId)) throw new FilestorUnsupportedError('UNKNOWN_OPERATION', null, 'apiToken', null);
  const operation = field(catalog, operationId), entry = field(operation, 'x-filestor-action-continuation');
  if (!isRecord(operation) || field(entry, 'version') !== 1 || field(entry, 'principal') !== 'apiToken'
    || field(entry, 'actionId') !== operationId || field(entry, 'proofHeader') !== 'X-Filestor-Action-Proof'
    || field(entry, 'statusOperation') !== 'apiToken.actionProof.get' || field(entry, 'cancelOperation') !== 'apiToken.actionProof.cancel'
    || field(entry, 'approvalPathTemplate') !== '/account/approvals/{id}') throw new FilestorActionError('ACTION_NOT_SUPPORTED', operationId);
  const mappings = field(field(operation, 'x-filestor-logical-action'), 'mappings');
  const mapping = Array.isArray(mappings) ? mappings.find(item => field(item, 'authentication') === 'apiToken') : undefined;
  const wire = field(mapping, 'wire');
  if (!isRecord(wire)) throw new FilestorActionError('ACTION_NOT_SUPPORTED', operationId);
  const selected = Object.fromEntries(Object.entries(operation).filter(([key]) => !['parameters', 'requestBody', 'responses'].includes(key)));
  selected.parameters = field(wire, 'parameters'); selected.responses = field(wire, 'responses');
  const body = field(wire, 'requestBody');
  if (body !== null && body !== undefined) selected.requestBody = body;
  return { operationId, operation: selected, mode: 'apiToken', credentials: 'api-token' };
}
